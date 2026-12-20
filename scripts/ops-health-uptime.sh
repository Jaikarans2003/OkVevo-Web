#!/usr/bin/env bash
# Idempotent Cloud Monitoring uptime check on <origin>/api/health + an email
# alert policy. Dry-run by default (prints the plan, changes nothing).
#
#   ./scripts/ops-health-uptime.sh --project okvevo-testing --email <addr>
#   ./scripts/ops-health-uptime.sh --project okvevo-testing --email <addr> --apply
#   ./scripts/ops-health-uptime.sh --project text2video-16cbf --email <addr> --apply
#
# Optional: --origin <url> (default: staging hosted.app / https://www.okvevo.com)
# Re-running is safe: an existing check / channel / policy is reused or updated.
set -euo pipefail

PROJECT=""
ORIGIN=""
EMAIL=""
MODE="dry-run"
CHECK_NAME="okvevo-web /api/health"
POLICY_NAME="okvevo-web /api/health failing"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --project) PROJECT="${2:?--project needs a value}"; shift 2 ;;
    --origin) ORIGIN="${2:?--origin needs a value}"; ORIGIN="${ORIGIN%/}"; shift 2 ;;
    --email) EMAIL="${2:?--email needs a value}"; shift 2 ;;
    --apply) MODE="apply"; shift ;;
    --dry-run) MODE="dry-run"; shift ;;
    -h|--help) sed -n '2,10p' "$0"; exit 0 ;;
    *) echo "Unknown argument: $1" >&2; exit 1 ;;
  esac
done

case "$PROJECT" in
  okvevo-testing) ORIGIN="${ORIGIN:-https://okvevo-web--okvevo-testing.us-central1.hosted.app}" ;;
  text2video-16cbf) ORIGIN="${ORIGIN:-https://www.okvevo.com}" ;;
  *) echo "STOP: --project must be okvevo-testing or text2video-16cbf" >&2; exit 1 ;;
esac
if [[ ! "$EMAIL" =~ ^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$ ]]; then
  echo "STOP: --email <address> is required" >&2
  exit 1
fi
HOST="${ORIGIN#https://}"
HOST="${HOST%%/*}"

command -v gcloud >/dev/null || { echo "missing gcloud" >&2; exit 1; }
command -v python3 >/dev/null || { echo "missing python3" >&2; exit 1; }

echo "mode=$MODE project=$PROJECT url=https://${HOST}/api/health email=$EMAIL"
STATUS="$(curl -sS -m 15 -o /dev/null -w '%{http_code}' "https://${HOST}/api/health" || true)"
echo "==> GET /api/health now: HTTP ${STATUS:-none} (expect 200 once the route is deployed)"

if [[ "$MODE" == "dry-run" ]]; then
  cat <<EOF
==> Would ensure (dry-run, nothing changed):
  - API monitoring.googleapis.com enabled
  - Uptime check "$CHECK_NAME": GET https://${HOST}/api/health every 1 min,
    10 s timeout, pass = 2xx and body contains "ok":true, all regions
  - Email notification channel for $EMAIL
  - Alert policy "$POLICY_NAME": more than 1 region failing for 2 min -> email
Re-run with --apply to create/update.
EOF
  exit 0
fi
if [[ "$STATUS" != "200" ]]; then
  echo "STOP: /api/health is not 200 yet — deploy the route first or the alert fires at once" >&2
  exit 1
fi

gcloud services enable monitoring.googleapis.com --project="$PROJECT"

check_resource() {
  gcloud monitoring uptime list-configs --project="$PROJECT" --format=json \
    | python3 -c '
import json, sys
for c in json.load(sys.stdin):
    if c.get("displayName") == sys.argv[1]:
        print(c.get("name", ""))
        break
' "$CHECK_NAME"
}

CHECK="$(check_resource)"
if [[ -n "$CHECK" ]]; then
  echo "==> Uptime check exists: $CHECK (reused)"
else
  echo "==> Create uptime check \"$CHECK_NAME\""
  gcloud monitoring uptime create "$CHECK_NAME" --project="$PROJECT" \
    --resource-type=uptime-url --resource-labels="host=${HOST},project_id=${PROJECT}" \
    --protocol=https --port=443 --path=/api/health --request-method=get \
    --period=1 --timeout=10 --status-classes=2xx \
    --matcher-type=contains-string --matcher-content='"ok":true'
  CHECK="$(check_resource)"
fi
[[ -n "$CHECK" ]] || { echo "STOP: uptime check not found after create" >&2; exit 1; }
CHECK_ID="${CHECK##*/}"

# Notification channels are stable in the Monitoring REST API; this gcloud
# install has no beta component (same approach as scripts/drama-infra.sh).
TOKEN="$(gcloud auth print-access-token)"
CHANNEL="$(curl -fsS -H "Authorization: Bearer ${TOKEN}" \
  "https://monitoring.googleapis.com/v3/projects/${PROJECT}/notificationChannels?pageSize=500" \
  | python3 -c '
import json, sys
for ch in json.load(sys.stdin).get("notificationChannels") or []:
    if ch.get("type") == "email" and (ch.get("labels") or {}).get("email_address") == sys.argv[1]:
        print(ch.get("name", ""))
        break
' "$EMAIL")"
if [[ -z "$CHANNEL" ]]; then
  echo "==> Create email notification channel"
  CHANNEL="$(curl -fsS -X POST -H "Authorization: Bearer ${TOKEN}" -H "Content-Type: application/json" \
    "https://monitoring.googleapis.com/v3/projects/${PROJECT}/notificationChannels" \
    -d "$(python3 -c 'import json,sys; print(json.dumps({"type":"email","displayName":"OkVevo health "+sys.argv[1],"labels":{"email_address":sys.argv[1]}}))' "$EMAIL")" \
    | python3 -c 'import json,sys; print(json.load(sys.stdin).get("name",""))')"
fi
[[ -n "$CHANNEL" ]] || { echo "STOP: email channel was not created" >&2; exit 1; }
echo "==> Channel $CHANNEL"

POLICY_FILE="$(mktemp)"
trap 'rm -f "$POLICY_FILE"' EXIT
python3 - "$POLICY_FILE" "$POLICY_NAME" "$CHECK_ID" "$CHANNEL" "$HOST" <<'PY'
import json, sys
path, title, check_id, channel, host = sys.argv[1:]
policy = {
    "displayName": title,
    "combiner": "OR",
    "enabled": True,
    "notificationChannels": [channel],
    "documentation": {
        "mimeType": "text/markdown",
        "content": f"https://{host}/api/health is failing (DB unreachable or app down). "
                   "Check Cloud Run logs for CONNECT_TIMEOUT on okvevo-web.",
    },
    "conditions": [{
        "displayName": "Uptime check failing in more than 1 region",
        "conditionThreshold": {
            "filter": 'metric.type="monitoring.googleapis.com/uptime_check/check_passed" '
                      f'AND resource.type="uptime_url" AND metric.label.check_id="{check_id}"',
            "comparison": "COMPARISON_GT",
            "thresholdValue": 1,
            "duration": "120s",
            "aggregations": [{
                "alignmentPeriod": "60s",
                "perSeriesAligner": "ALIGN_NEXT_OLDER",
                "crossSeriesReducer": "REDUCE_COUNT_FALSE",
                "groupByFields": ["resource.label.project_id", "resource.label.host"],
            }],
        },
    }],
}
open(path, "w", encoding="utf-8").write(json.dumps(policy))
PY

EXISTING_POLICY="$(gcloud monitoring policies list --project="$PROJECT" --format=json \
  | python3 -c '
import json, sys
for p in json.load(sys.stdin):
    if p.get("displayName") == sys.argv[1]:
        print(p.get("name", ""))
        break
' "$POLICY_NAME")"
if [[ -n "$EXISTING_POLICY" ]]; then
  echo "==> Update alert policy $EXISTING_POLICY"
  gcloud monitoring policies update "$EXISTING_POLICY" --project="$PROJECT" --policy-from-file="$POLICY_FILE"
else
  echo "==> Create alert policy \"$POLICY_NAME\""
  gcloud monitoring policies create --project="$PROJECT" --policy-from-file="$POLICY_FILE"
fi
echo "done: uptime $CHECK_ID -> $EMAIL"
