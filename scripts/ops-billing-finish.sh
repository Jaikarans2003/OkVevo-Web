#!/usr/bin/env bash
# Ops billing finish — run AFTER: firebase login --reauth && gcloud auth login --update-adc
# Usage (from OkVevo-Web/):
#   ./scripts/ops-billing-finish.sh
#   ./scripts/ops-billing-finish.sh --project okvevo-testing --origin https://okvevo-web--okvevo-testing.us-central1.hosted.app
#   ./scripts/ops-billing-finish.sh --project text2video-16cbf --origin https://www.okvevo.com --infra-only
#   --infra-only: timers + capture job only (no App Hosting deploy, no secrets file). Production needs it.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SECRETS="$ROOT/.ops-billing-secrets.env"
cd "$ROOT"

PROJECT="okvevo-testing"
ORIGIN="https://okvevo-web--okvevo-testing.us-central1.hosted.app"
LOCATION="us-central1"
BACKEND="okvevo-web"
INFRA_ONLY=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --project)
      PROJECT="${2:?--project needs a value}"
      shift 2
      ;;
    --origin)
      ORIGIN="${2:?--origin needs a value}"
      shift 2
      ;;
    --location)
      LOCATION="${2:?--location needs a value}"
      shift 2
      ;;
    --backend)
      BACKEND="${2:?--backend needs a value}"
      shift 2
      ;;
    --infra-only)
      INFRA_ONLY=1
      shift
      ;;
    -h|--help)
      sed -n '2,8p' "$0"
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 1
      ;;
  esac
done

# apphosting.yaml here is the staging copy: a full run anywhere else would put staging's settings live.
if [[ "$PROJECT" != okvevo-testing ]] && (( ! INFRA_ONLY )); then
  echo "Refused: a full run deploys the staging website. For $PROJECT add --infra-only; its website is deployed by GitHub Actions." >&2
  exit 1
fi
# The timers carry the project's own secret: they must call the project's own website, spelled exactly like this.
case "$PROJECT $ORIGIN" in
  "okvevo-testing https://okvevo-web--okvevo-testing.us-central1.hosted.app") ;;
  "text2video-16cbf https://www.okvevo.com") ;;
  *)
    echo "Refused: '$ORIGIN' is not the exact address of the website of '$PROJECT'. Set --project and --origin as in --help." >&2
    exit 1
    ;;
esac

if (( ! INFRA_ONLY )); then
  if [[ ! -f "$SECRETS" ]]; then
    echo "Missing $SECRETS — abort"
    exit 1
  fi
  # shellcheck disable=SC1090
  source "$SECRETS"
  : "${CRON_SECRET:?}"
  : "${RAZORPAY_WEBHOOK_SECRET:?}"
fi
# Never xtrace Authorization headers (prior leak came from echoed gcloud argv).
set +x
# After Secret Manager upsert, reload for scheduler headers; never print the value.
reload_cron_secret() {
  local from_sm
  from_sm="$(gcloud secrets versions access latest --secret=CRON_SECRET --project="$PROJECT" 2>/dev/null || true)"
  if [[ -n "$from_sm" ]]; then
    CRON_SECRET="$from_sm"
  fi
}

gcloud config set project "$PROJECT"

if (( INFRA_ONLY )); then
  CRON_SECRET=""
  reload_cron_secret
  : "${CRON_SECRET:?CRON_SECRET missing in Secret Manager}"
else
  echo "==> App Hosting backend ($BACKEND on $PROJECT)"
  firebase apphosting:backends:get "$BACKEND" --project "$PROJECT"

  echo "==> Firestore rules + indexes"
  firebase deploy --only firestore:rules,firestore:indexes --project "$PROJECT" --non-interactive

  echo "==> Secret Manager: CRON_SECRET + RAZORPAY_WEBHOOK_SECRET (--force = non-interactive)"
  printf '%s' "$CRON_SECRET" | firebase apphosting:secrets:set CRON_SECRET --project "$PROJECT" --data-file - --force --non-interactive
  printf '%s' "$RAZORPAY_WEBHOOK_SECRET" | firebase apphosting:secrets:set RAZORPAY_WEBHOOK_SECRET --project "$PROJECT" --data-file - --force --non-interactive
  reload_cron_secret

  echo "==> Grant App Hosting backend access to secrets (idempotent)"
  firebase apphosting:secrets:grantaccess CRON_SECRET,RAZORPAY_WEBHOOK_SECRET --backend "$BACKEND" --project "$PROJECT" --non-interactive || true

  # Ops alerts: HIGH conditions write an opsAlerts record plus a structured
  # log line. Cloud Monitoring emails that line. No chat integration to provision.

  echo "==> Local-source App Hosting deploy (backend has no connected GitHub repo)"
  firebase deploy --only apphosting --project "$PROJECT" --force --non-interactive
fi

echo "==> Enable Cloud Scheduler API"
gcloud services enable cloudscheduler.googleapis.com --project="$PROJECT"

# Every HTTP timer: same retry policy, Authorization from CRON_SECRET.
# Scheduler has no rename: a legacy name is paused, the new job created and
# then the legacy deleted, so both are never enabled. Failure resumes legacy.
upsert_cron() {
  local name=$1 schedule=$2 path=$3 deadline=$4 legacy=${5:-}
  local where=(--project="$PROJECT" --location="$LOCATION")
  local args=("${where[@]}" --schedule="$schedule" --time-zone="Etc/UTC"
    --uri="${ORIGIN}/api/cron/${path}" --http-method=POST --attempt-deadline="$deadline"
    --min-backoff=5s --max-backoff=3600s --max-doublings=5 --max-retry-duration=0s)
  local had_legacy=0
  if [[ -n "$legacy" ]] && gcloud scheduler jobs describe "$legacy" "${where[@]}" >/dev/null 2>&1; then
    had_legacy=1
    echo "==> Pause legacy scheduler job $legacy"
    gcloud scheduler jobs pause "$legacy" "${where[@]}" --quiet
  fi
  local ok=1
  if gcloud scheduler jobs describe "$name" "${where[@]}" >/dev/null 2>&1; then
    echo "==> Update scheduler job $name"
    gcloud scheduler jobs update http "$name" "${args[@]}" \
      --update-headers="Authorization=Bearer ${CRON_SECRET}" >/dev/null || ok=0
  else
    echo "==> Create scheduler job $name"
    gcloud scheduler jobs create http "$name" "${args[@]}" \
      --headers="Authorization=Bearer ${CRON_SECRET}" >/dev/null || ok=0
  fi
  if (( ! ok )); then
    (( had_legacy )) && gcloud scheduler jobs resume "$legacy" "${where[@]}" --quiet
    echo "STOP: $name failed; legacy $legacy resumed" >&2
    exit 1
  fi
  if (( had_legacy )); then
    echo "==> Delete legacy scheduler job $legacy"
    gcloud scheduler jobs delete "$legacy" "${where[@]}" --quiet
  fi
}

upsert_cron okvevo-allocation-refresh "10 0 * * *" allocation-refresh 180s nia-allocation-refresh
upsert_cron okvevo-release-expired-holds "*/5 * * * *" release-expired-holds 180s
upsert_cron okvevo-fx-drift "0 9 * * 1" fx-drift 180s nia-fx-drift
# Schema drift + abandoned holds + ledger check, every 12h. A daily cron
# cannot be absence-alerted: Cloud Monitoring rejects windows over 23h30m, and
# a 24h series false-alarms inside that cap. 00:20 and 12:20 UTC. Margin is
# estimated from the rate card (deterministic mode, ADR-001): the Fal key has
# no billing read access, so there is no FAL_BILLING_KEY anywhere.
upsert_cron okvevo-media-cost-drift "20 */12 * * *" fal-drift 180s nia-fal-drift
# Backup dispatcher: settle/fail/cancel dispatch in the request; this only
# starts holds those events missed.
upsert_cron okvevo-media-dispatch "* * * * *" fal-dispatch 180s nia-fal-dispatch
# What the vendors charge now, for the admin page. It changes no price.
upsert_cron okvevo-media-vendor-costs "40 */6 * * *" media-vendor-costs 320s
# Media timer: finishes jobs whether or not the app is open; the route stops at 45 s.
upsert_cron okvevo-media-sweeper "* * * * *" media-sweeper 60s
upsert_cron okvevo-media-reconcile "30 1 * * *" media-reconcile 320s

# Timers of routes that are gone: they would only get 404.
RETIRED=(okvevo-media-catalog-sync okvevo-media-price-sync)
for old in "${RETIRED[@]}"; do
  if gcloud scheduler jobs describe "$old" --project="$PROJECT" --location="$LOCATION" >/dev/null 2>&1; then
    echo "==> Delete retired scheduler job $old"
    gcloud scheduler jobs delete "$old" --project="$PROJECT" --location="$LOCATION" --quiet
  fi
done

# Capture job + its timer (okvevo-media-capture), bucket lifecycle, storage
# rules and monitoring live in media-infra.sh.
"$ROOT/scripts/media-infra.sh" --project "$PROJECT" --origin "$ORIGIN" --location "$LOCATION" --apply

if (( INFRA_ONLY )); then
  echo "==> Done (--infra-only). Check: python3 scripts/ops-parity-check.py"
  exit 0
fi

URI="${ORIGIN}/api/cron/allocation-refresh"

echo "==> Wait for users planStatus + nextAllocationDate composite index READY"
for i in $(seq 1 90); do
  STATE=$(gcloud firestore indexes composite list --project="$PROJECT" --format=json 2>/dev/null | python3 -c '
import json,sys
try:
  data=json.load(sys.stdin)
except Exception:
  print("UNKNOWN"); raise SystemExit
items=data if isinstance(data,list) else data.get("indexes",data.get("compositeIndexes",[]))
for x in items:
  fields=x.get("fields") or []
  names=[f.get("fieldPath") for f in fields]
  if "planStatus" in names and "nextAllocationDate" in names:
    print(x.get("state") or x.get("indexState") or "UNKNOWN")
    raise SystemExit
print("MISSING")
' || echo UNKNOWN)
  echo "  [$i] index=$STATE"
  case "$STATE" in READY|ENABLED) break ;; esac
  sleep 10
done

echo "==> Curl cron (expect 200 + refreshed/scanned)"
curl -sS -w "\nHTTP:%{http_code}\n" -X POST "$URI" -H "Authorization: Bearer ${CRON_SECRET}"
echo
echo "==> Negative check (expect 401)"
curl -sS -w "\nHTTP:%{http_code}\n" -X POST "$URI" || true
echo

echo ""
echo "======== FINAL HANDOFF (paste into Razorpay → Webhooks) ========"
echo "Project: $PROJECT"
echo "Webhook URL: ${ORIGIN}/api/razorpay/webhook"
echo "RAZORPAY_WEBHOOK_SECRET: $RAZORPAY_WEBHOOK_SECRET"
echo "Events: subscription.activated, subscription.charged, subscription.cancelled, subscription.paused, subscription.halted, subscription.updated, payment.captured"
echo "=========================================================================="
