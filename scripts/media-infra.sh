#!/usr/bin/env bash
# Idempotent storage, capture job and monitoring setup. Never prints secret values.
#
#   ./scripts/media-infra.sh --project okvevo-testing --dry-run
#   ./scripts/media-infra.sh --project okvevo-testing --apply
#   ./scripts/media-infra.sh --project okvevo-testing --rollback
#
# Optional: --origin <url> (scheduler HTTP target)
#           --location us-central1
#           --monitoring-email <addr>  (default jaikaran.pesce@gmail.com)
# Apply always creates the HIGH-log email and the missing-heartbeat email.
# Heartbeat absence is 23h. Cloud Monitoring rejects longer than 23h30m, and a
# once-a-day series false-alarms inside that cap. fal-drift runs every 12h
# (ops-billing-finish.sh), so a healthy gap stays quiet and a missed run emails.
#
# Read-before-write:
#   Bucket lifecycle is merged (drama-inputs/ 7d, media-outputs/ 90d Delete via matchesPrefix).
#   Storage rules: repo is source. If deployed has match paths the repo does
#   not, STOP. Otherwise dry-run shows the diff; apply deploys the repo file.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

PROJECT=""
ORIGIN=""
LOCATION="us-central1"
MODE=""
MONITORING_EMAIL=""
DEFAULT_MONITORING_EMAIL="jaikaran.pesce@gmail.com"
RETENTION_DAYS="${RETENTION_DAYS:-7}"
LOG="$ROOT/docs/ops-log/media-infra.md"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --project) PROJECT="${2:?}"; shift 2 ;;
    --origin) ORIGIN="${2:?}"; ORIGIN="${ORIGIN%/}"; shift 2 ;;
    --location) LOCATION="${2:?}"; shift 2 ;;
    --monitoring-email) MONITORING_EMAIL="${2:?}"; shift 2 ;;
    --dry-run) MODE="dry-run"; shift ;;
    --apply) MODE="apply"; shift ;;
    --rollback) MODE="rollback"; shift ;;
    -h|--help) sed -n '2,16p' "$0"; exit 0 ;;
    *) echo "Unknown argument: $1" >&2; exit 1 ;;
  esac
done

if [[ -z "$PROJECT" || -z "$MODE" ]]; then
  echo "Usage: $0 --project <id> --dry-run|--apply|--rollback" >&2
  exit 1
fi
if [[ -z "$MONITORING_EMAIL" ]]; then
  MONITORING_EMAIL="$DEFAULT_MONITORING_EMAIL"
fi
if [[ "$PROJECT" != "okvevo-testing" && "$PROJECT" != "text2video-16cbf" ]]; then
  echo "STOP: unexpected project '$PROJECT' (want okvevo-testing or text2video-16cbf)" >&2
  exit 1
fi

mkdir -p "$(dirname "$LOG")"
if [[ ! -f "$LOG" ]]; then
  printf '# Media infra ops log\n\nSecrets redacted. Append-only.\n\n' >"$LOG"
fi

log() {
  local ts
  ts="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  printf '%s %s\n' "$ts" "$*" | tee -a "$LOG"
}

run() {
  log "+ $*"
  if [[ "$MODE" == "dry-run" ]]; then
    log "  (dry-run, not executed)"
    return 0
  fi
  if "$@"; then
    log "  ok"
  else
    local st=$?
    log "  FAIL exit=$st"
    return "$st"
  fi
}

need() { command -v "$1" >/dev/null || { echo "missing $1" >&2; exit 1; }; }
need gcloud
need python3
need firebase
need gsutil

gcloud config set project "$PROJECT" >/dev/null
TOKEN="$(gcloud auth print-access-token)"
[[ -n "$TOKEN" ]] || { echo "gcloud auth print-access-token empty — sign in" >&2; exit 1; }

# True when it is there, false when Google says it is not. Any other answer stops.
exists() {
  local err
  err="$("$@" 2>&1 >/dev/null)" && return 0
  grep -qE 'NOT_FOUND|Cannot find' <<<"$err" && return 1
  echo "STOP: could not be read, so it is not known whether it is there: $*" >&2
  tail -1 <<<"$err" >&2
  exit 1
}

# Reads through gsutil or stops: deletion rules must never be written on a guess.
read_gsutil() {
  local out err st=0
  err="$(mktemp)"
  out="$(gsutil "$@" 2>"$err")" || st=1
  if (( st )) && ! grep -q BucketNotFoundException "$err"; then
    st=2
    echo "STOP: gsutil $* could not be read, so nothing is written to any storage. gsutil has its own sign-in: run 'gsutil ls' in a terminal, answer its question, then run this script again." >&2
    tail -1 "$err" >&2
  fi
  rm -f "$err"
  printf '%s\n' "$out"
  return "$st"
}

discover_bucket() {
  local b st
  for b in "${PROJECT}.firebasestorage.app" "${PROJECT}.appspot.com"; do
    st=0
    read_gsutil ls -b "gs://${b}" >/dev/null || st=$?
    (( st == 0 )) && { echo "$b"; return 0; }
    (( st == 1 )) || return 1
  done
  echo "STOP: no media storage found: neither ${PROJECT}.firebasestorage.app nor ${PROJECT}.appspot.com exists in $PROJECT" >&2
  return 1
}

# The deletion rules of today as JSON.
current_rules() {
  local out
  out="$(read_gsutil lifecycle get "gs://${BUCKET}")" || return 1
  [[ "$out" == *"has no lifecycle configuration"* ]] && out='{}'
  if ! python3 -c 'import json,sys; assert isinstance(json.load(sys.stdin), dict)' <<<"$out" 2>/dev/null; then
    echo "STOP: the deletion rules of gs://${BUCKET} were not understood, so nothing is written: $out" >&2
    return 1
  fi
  printf '%s\n' "$out"
}

BUCKET="$(discover_bucket)" || exit 1
log "mode=$MODE project=$PROJECT location=$LOCATION bucket=$BUCKET origin=${ORIGIN:-unset}"

APIS=(
  secretmanager.googleapis.com
  run.googleapis.com
  cloudscheduler.googleapis.com
  storage.googleapis.com
  iamcredentials.googleapis.com
  firebaserules.googleapis.com
)

if [[ "$MODE" != "rollback" ]]; then
  for api in "${APIS[@]}"; do
    if gcloud services list --enabled --project="$PROJECT" --filter="name:$api" --format='value(name)' 2>/dev/null | grep -q .; then
      log "api enabled: $api"
    else
      log "api missing: $api"
      run gcloud services enable "$api" --project="$PROJECT"
    fi
  done
fi

# --- lifecycle merge ---
lifecycle_plan() {
  RETENTION_DAYS="$RETENTION_DAYS" python3 -c '
import json, os, sys
age = int(os.environ["RETENTION_DAYS"])
raw = sys.stdin.read().strip() or "{}"
try:
    data = json.loads(raw)
except Exception:
    data = {}
if not isinstance(data, dict):
    data = {}
rules = list(data.get("rule") or data.get("lifecycle", {}).get("rule") or [])
ages = {"drama-inputs/": age, "media-outputs/": 90}
def is_ours(r):
    cond = r.get("condition") or {}
    prefs = cond.get("matchesPrefix") or []
    return any(p in prefs for p in ages) and (r.get("action") or {}).get("type") == "Delete"
ours = [{"action": {"type": "Delete"}, "condition": {"age": a, "matchesPrefix": [p]}} for p, a in ages.items()]
kept = [r for r in rules if not is_ours(r)]
out = {"rule": kept + ours}
print(json.dumps({
    "before": {"rule": rules},
    "after": out,
    "changed": json.dumps({"rule": rules}, sort_keys=True) != json.dumps(out, sort_keys=True),
}))
'
}

lifecycle_merge() {
  local current merged
  current="$(current_rules)" || exit 1
  merged="$(printf '%s' "$current" | lifecycle_plan)"
  python3 -c 'import json,sys; d=json.loads(sys.stdin.read()); print("lifecycle BEFORE:", json.dumps(d["before"], indent=2)); print("lifecycle AFTER:", json.dumps(d["after"], indent=2)); print("lifecycle changed:", d["changed"])' <<<"$merged"
  if [[ "$MODE" == "dry-run" ]]; then
    log "lifecycle dry-run shown (not written)"
    return 0
  fi
  local changed
  changed="$(python3 -c 'import json,sys; print(json.loads(sys.stdin.read())["changed"])' <<<"$merged")"
  if [[ "$changed" != "True" ]]; then
    log "lifecycle already merged"
    return 0
  fi
  local tmp
  tmp="$(mktemp)"
  python3 -c 'import json,sys; print(json.dumps(json.loads(sys.stdin.read())["after"]))' <<<"$merged" >"$tmp"
  gsutil lifecycle set "$tmp" "gs://${BUCKET}"
  rm -f "$tmp"
  log "lifecycle merged drama-inputs/ ${RETENTION_DAYS}d, media-outputs/ 90d"
}

lifecycle_rollback() {
  local current tmp
  current="$(current_rules)" || exit 1
  tmp="$(mktemp)"
  python3 -c '
import json, sys
raw = sys.stdin.read().strip() or "{}"
try:
    data = json.loads(raw)
except Exception:
    data = {}
rules = [r for r in (data.get("rule") or [])
         if not (((r.get("condition") or {}).get("matchesPrefix") or []) == ["drama-inputs/"]
                 and (r.get("action") or {}).get("type") == "Delete")]
open(sys.argv[1], "w").write(json.dumps({"rule": rules}))
print(json.dumps({"rule": rules}, indent=2))
' "$tmp" <<<"$current"
  if [[ "$MODE" == "dry-run" ]]; then
    log "lifecycle rollback dry-run (not written)"
    rm -f "$tmp"
    return 0
  fi
  gsutil lifecycle set "$tmp" "gs://${BUCKET}"
  rm -f "$tmp"
  log "lifecycle rollback: removed drama-inputs/ rule only"
}

# --- storage rules: repo vs deployed ---
# Prints the live rules, nothing when this storage has none, and fails when Google does not answer.
fetch_deployed_storage_rules() {
  # Firebase names the Storage release `firebase.storage/<bucket>`, not
  # `cloud.storage`. Fall back to cloud.storage for older projects.
  local list ruleset
  list="$(curl -fsS -H "Authorization: Bearer ${TOKEN}" \
    -H "x-goog-user-project: ${PROJECT}" \
    "https://firebaserules.googleapis.com/v1/projects/${PROJECT}/releases")" || return 1
  ruleset="$(python3 -c '
import json, sys
project, bucket = sys.argv[1:]
by_name = {r["name"]: r["rulesetName"] for r in json.load(sys.stdin).get("releases") or []}
base = "projects/" + project + "/releases/"
print(by_name.get(base + "firebase.storage/" + bucket) or by_name.get(base + "cloud.storage") or "")
' "$PROJECT" "$BUCKET" <<<"$list")" || return 1
  if [[ -z "$ruleset" ]]; then
    return 0
  fi
  echo "storage release ruleset=$ruleset" >&2
  curl -fsS -H "Authorization: Bearer ${TOKEN}" \
    -H "x-goog-user-project: ${PROJECT}" \
    "https://firebaserules.googleapis.com/v1/${ruleset}" \
    | python3 -c 'import json,sys; print(json.load(sys.stdin)["source"]["files"][0]["content"])'
}

# Match paths of the live rules that the repo does not have.
extra_rules_paths() {
  python3 -c '
import re, sys
paths = lambda text: set(re.findall(r"match\s+((?:/(?:\{[^}\s]*\}|[^\s{/])+)+)", text))
print("\n".join(sorted(paths(sys.argv[2]) - paths(sys.argv[1]))))
' "$1" "$2"
}

storage_rules_step() {
  local repo deployed
  repo="$(cat "$ROOT/storage.rules")"
  if ! deployed="$(fetch_deployed_storage_rules)"; then
    echo "STOP: the live Storage rules of gs://${BUCKET} could not be read, so they are not overwritten" >&2
    exit 1
  fi
  if [[ -z "$deployed" ]]; then
    log "deployed storage rules: NONE (no cloud.storage release)"
  fi
  if [[ "$repo" == "$deployed" ]]; then
    log "storage.rules identical to deployed — skip"
    return 0
  fi
  echo "----- storage.rules diff (deployed → repo) -----"
  diff -u <(printf '%s\n' "$deployed") <(printf '%s\n' "$repo") || true
  echo "----- end diff -----"
  local extra
  extra="$(extra_rules_paths "$repo" "$deployed")" || exit 1
  if [[ -n "$extra" ]]; then
    echo "STOP: deployed Storage rules have match paths not in the repo:" >&2
    echo "$extra" >&2
    log "STOP storage-rules unexpected paths"
    exit 1
  fi
  if [[ "$MODE" == "dry-run" ]]; then
    log "storage.rules would deploy (repo is a superset of deployed paths)"
    return 0
  fi
  firebase deploy --only storage --project "$PROJECT" --non-interactive
  log "storage.rules deployed"
}

# --- required monitoring: HIGH log email + missed 12h heartbeat (23h absence) ---
# ponytail: conditionAbsent max is 23h30m (GCP). 26h is not representable.
# Upgrade path: if GCP allows >=26h, set duration back and the cron can be daily.
HIGH_LOG_FILTER='(jsonPayload.opsAlert=true AND jsonPayload.severity="HIGH") OR (textPayload:"\"opsAlert\":true" AND textPayload:"\"severity\":\"HIGH\"")'
HEARTBEAT_LOG_FILTER='jsonPayload.condition="heartbeat" OR textPayload:"\"condition\":\"heartbeat\""'

ensure_log_metric() {
  local name="$1" desc="$2" filter="$3"
  if gcloud logging metrics describe "$name" --project="$PROJECT" >/dev/null 2>&1; then
    gcloud logging metrics update "$name" --project="$PROJECT" --description="$desc" --log-filter="$filter"
  else
    gcloud logging metrics create "$name" --project="$PROJECT" --description="$desc" --log-filter="$filter"
  fi
}

ensure_email_channel() {
  # Notification channels are stable in the Monitoring REST API. This gcloud
  # install has no beta component, so do not depend on `gcloud beta`.
  local token existing body
  token="$(gcloud auth print-access-token)"
  existing="$(curl -fsS -H "Authorization: Bearer ${token}" \
    "https://monitoring.googleapis.com/v3/projects/${PROJECT}/notificationChannels?pageSize=500" \
    | python3 -c '
import json, sys
email = sys.argv[1]
data = json.load(sys.stdin)
for ch in data.get("notificationChannels") or []:
    labels = ch.get("labels") or {}
    if ch.get("type") == "email" and labels.get("email_address") == email:
        print(ch.get("name", ""))
        break
' "$MONITORING_EMAIL")" || { echo "STOP: the alert email addresses could not be read, so none is added" >&2; return 1; }
  if [[ -n "$existing" ]]; then
    printf '%s' "$existing"
    return 0
  fi
  body="$(python3 -c 'import json,sys; print(json.dumps({"type":"email","displayName":"Drama ops "+sys.argv[1],"labels":{"email_address":sys.argv[1]}}))' "$MONITORING_EMAIL")"
  curl -fsS -X POST \
    -H "Authorization: Bearer ${token}" \
    -H "Content-Type: application/json" \
    "https://monitoring.googleapis.com/v3/projects/${PROJECT}/notificationChannels" \
    -d "$body" \
    | python3 -c 'import json,sys; print(json.load(sys.stdin).get("name",""))'
}

policy_name() {
  local title="$1"
  gcloud monitoring policies list --project="$PROJECT" --format=json \
    | python3 -c '
import json, sys
title = sys.argv[1]
for policy in json.load(sys.stdin):
    if policy.get("displayName") == title:
        print(policy.get("name", ""))
        break
' "$title"
}

write_policy() {
  local file="$1" title="$2" channel="$3" kind="$4"
  python3 - "$file" "$title" "$channel" "$kind" "$PROJECT" <<'PY'
import json, sys
path, title, channel, kind, project = sys.argv[1:]
metric = "logging.googleapis.com/user/nia_ops_high" if kind == "high" else "logging.googleapis.com/user/nia_fal_heartbeat"
base = f'metric.type="{metric}" AND resource.type="cloud_run_revision"'
if kind == "high":
    condition = {
        "displayName": "HIGH opsAlert log line",
        "conditionThreshold": {
            "filter": base,
            "comparison": "COMPARISON_GT",
            "thresholdValue": 0,
            "duration": "0s",
            "aggregations": [{
                "alignmentPeriod": "300s",
                "perSeriesAligner": "ALIGN_SUM",
                "crossSeriesReducer": "REDUCE_SUM",
            }],
        },
    }
else:
    condition = {
        "displayName": "fal-drift heartbeat missing for 23h",
        "conditionAbsent": {
            "filter": base,
            "duration": "82800s",
            "aggregations": [{
                "alignmentPeriod": "3600s",
                "perSeriesAligner": "ALIGN_SUM",
                "crossSeriesReducer": "REDUCE_SUM",
            }],
        },
    }
policy = {
    "displayName": title,
    "combiner": "OR",
    "enabled": True,
    "notificationChannels": [channel],
    "conditions": [condition],
}
open(path, "w", encoding="utf-8").write(json.dumps(policy))
PY
}

ensure_policy() {
  local title="$1" kind="$2" channel="$3"
  local file existing
  file="$(mktemp)"
  write_policy "$file" "$title" "$channel" "$kind"
  existing="$(policy_name "$title")" || { echo "STOP: the alerts could not be read, so none is added: $title" >&2; exit 1; }
  if [[ -n "$existing" ]]; then
    gcloud monitoring policies update "$existing" --project="$PROJECT" --policy-from-file="$file"
  else
    gcloud monitoring policies create --project="$PROJECT" --policy-from-file="$file"
  fi
  rm -f "$file"
}

monitoring_step() {
  if [[ -z "$MONITORING_EMAIL" ]]; then
    echo "STOP: monitoring email is required" >&2
    exit 1
  fi
  log "monitoring required: HIGH logs + heartbeat absent 23h -> ${MONITORING_EMAIL}"
  if [[ "$MODE" == "dry-run" ]]; then
    log "  (dry-run, not executed)"
    return 0
  fi
  gcloud services enable monitoring.googleapis.com logging.googleapis.com --project="$PROJECT"
  ensure_log_metric nia_ops_high "Drama/Fal HIGH ops alert" "$HIGH_LOG_FILTER"
  ensure_log_metric nia_fal_heartbeat "fal-drift heartbeat" "$HEARTBEAT_LOG_FILTER"
  local channel
  channel="$(ensure_email_channel)"
  if [[ -z "$channel" ]]; then
    echo "STOP: email notification channel was not created for ${MONITORING_EMAIL}" >&2
    exit 1
  fi
  log "monitoring channel ${channel}"
  ensure_policy "Drama HIGH ops alert" high "$channel"
  ensure_policy "Drama fal-drift heartbeat missing" heartbeat "$channel"
  log "monitoring policies ensured"
}

# --- capture job (FAL_BILLING_KEY; App Hosting never gets this secret) ---
CAPTURE_SA_NAME="nia-fal-capture"
CAPTURE_SA="${CAPTURE_SA_NAME}@${PROJECT}.iam.gserviceaccount.com"
CAPTURE_JOB="nia-fal-capture"
CAPTURE_SCHEDULER="okvevo-media-capture"
# Scheduler has no rename; apply pauses then deletes the old timer name.
CAPTURE_LEGACY_SCHEDULER="nia-fal-capture"
CAPTURE_CRON="*/10 * * * *"

capture_step() {
  if ! gcloud secrets describe FAL_BILLING_KEY --project="$PROJECT" >/dev/null 2>&1; then
    log "FAL_BILLING_KEY: MISSING — store via pbpaste before apply"
    if [[ "$MODE" == "apply" ]]; then
      echo "STOP: FAL_BILLING_KEY does not exist in $PROJECT" >&2
      exit 1
    fi
  else
    log "FAL_BILLING_KEY: present (value not printed)"
  fi

  if gcloud iam service-accounts describe "$CAPTURE_SA" --project="$PROJECT" >/dev/null 2>&1; then
    log "sa exists: $CAPTURE_SA"
  else
    run gcloud iam service-accounts create "$CAPTURE_SA_NAME" --project="$PROJECT" \
      --display-name="Nia Fal billing capture"
  fi

  run gcloud projects add-iam-policy-binding "$PROJECT" \
    --member="serviceAccount:$CAPTURE_SA" \
    --role="roles/logging.logWriter" \
    --condition=None
  if ! gcloud secrets describe DATABASE_URL --project="$PROJECT" >/dev/null 2>&1; then
    log "DATABASE_URL secret: MISSING — capture job reads Postgres"
    if [[ "$MODE" == "apply" ]]; then
      echo "STOP: DATABASE_URL does not exist in $PROJECT" >&2
      exit 1
    fi
  else
    run gcloud secrets add-iam-policy-binding DATABASE_URL --project="$PROJECT" \
      --member="serviceAccount:$CAPTURE_SA" \
      --role="roles/secretmanager.secretAccessor"
  fi

  if gcloud secrets describe FAL_BILLING_KEY --project="$PROJECT" >/dev/null 2>&1; then
    run gcloud secrets add-iam-policy-binding FAL_BILLING_KEY --project="$PROJECT" \
      --member="serviceAccount:$CAPTURE_SA" \
      --role="roles/secretmanager.secretAccessor"
    local members
    local expect="serviceAccount:$CAPTURE_SA"
    local got
    got="$(gcloud secrets get-iam-policy FAL_BILLING_KEY --project="$PROJECT" --format=json \
      | python3 -c '
import json, sys
policy = json.load(sys.stdin)
accessors = set()
for binding in policy.get("bindings") or []:
    if binding.get("role") == "roles/secretmanager.secretAccessor":
        accessors.update(binding.get("members") or [])
print("\n".join(sorted(accessors)))
')"
    if [[ "$got" != "$expect" ]]; then
      echo "STOP: FAL_BILLING_KEY accessors must be exactly $expect" >&2
      echo "got: ${got:-<none>}" >&2
      log "STOP FAL_BILLING_KEY accessors are not exactly $CAPTURE_SA"
      exit 1
    fi
    log "FAL_BILLING_KEY accessor: $CAPTURE_SA only (exact)"
  fi

  # --source wants a Dockerfile in the context root. Stage only the capture
  # graph so Cloud Build never sees .env or the Next app.
  log "+ gcloud run jobs deploy $CAPTURE_JOB --source=<staged capture context>"
  if [[ "$MODE" == "dry-run" ]]; then
    log "  (dry-run, not executed)"
  else
    local ctx
    ctx="$(mktemp -d)"
    cp "$ROOT/jobs/fal-capture/Dockerfile" "$ctx/Dockerfile"
    cp "$ROOT/.dockerignore" "$ctx/.dockerignore"
    cp "$ROOT/package.json" "$ROOT/package-lock.json" "$ctx/"
    mkdir -p "$ctx/src" "$ctx/scripts"
    cp -R "$ROOT/src/lib" "$ROOT/src/config" "$ROOT/src/types" "$ctx/src/"
    cp "$ROOT/scripts/fal-capture-job.ts" "$ctx/scripts/"
    gcloud run jobs deploy "$CAPTURE_JOB" \
      --project="$PROJECT" \
      --region="$LOCATION" \
      --source="$ctx" \
      --service-account="$CAPTURE_SA" \
      --set-secrets="FAL_BILLING_KEY=FAL_BILLING_KEY:latest,DATABASE_URL=DATABASE_URL:latest" \
      --memory=512Mi \
      --task-timeout=10m \
      --max-retries=1 \
      --cpu=1
    rm -rf "$ctx"
    log "  ok"
  fi

  run gcloud run jobs add-iam-policy-binding "$CAPTURE_JOB" \
    --project="$PROJECT" \
    --region="$LOCATION" \
    --member="serviceAccount:$CAPTURE_SA" \
    --role="roles/run.invoker"

  local uri
  uri="https://${LOCATION}-run.googleapis.com/apis/run.googleapis.com/v1/namespaces/${PROJECT}/jobs/${CAPTURE_JOB}:run"
  local legacy=0
  if exists gcloud scheduler jobs describe "$CAPTURE_LEGACY_SCHEDULER" --project="$PROJECT" --location="$LOCATION"; then
    legacy=1
    run gcloud scheduler jobs pause "$CAPTURE_LEGACY_SCHEDULER" --project="$PROJECT" --location="$LOCATION" --quiet
  fi
  if gcloud scheduler jobs describe "$CAPTURE_SCHEDULER" --project="$PROJECT" --location="$LOCATION" >/dev/null 2>&1; then
    run gcloud scheduler jobs update http "$CAPTURE_SCHEDULER" \
      --project="$PROJECT" --location="$LOCATION" \
      --schedule="$CAPTURE_CRON" --time-zone=Etc/UTC \
      --uri="$uri" --http-method=POST \
      --oauth-service-account-email="$CAPTURE_SA" --clear-headers
  else
    run gcloud scheduler jobs create http "$CAPTURE_SCHEDULER" \
      --project="$PROJECT" --location="$LOCATION" \
      --schedule="$CAPTURE_CRON" --time-zone=Etc/UTC \
      --uri="$uri" --http-method=POST \
      --oauth-service-account-email="$CAPTURE_SA"
  fi
  if (( legacy )); then
    run gcloud scheduler jobs delete "$CAPTURE_LEGACY_SCHEDULER" --project="$PROJECT" --location="$LOCATION" --quiet
  fi
  log "capture interval $CAPTURE_CRON (poll 10m; media gives up at 60m; G3 lag p95≈25m)"
}

# --- signing IAM note (App Hosting uses FIREBASE_SERVICE_ACCOUNT_KEY → local sign) ---
signing_note() {
  cat <<EOF
# V4 signed URLs: App Hosting already has FIREBASE_SERVICE_ACCOUNT_KEY, so
# getSignedUrl signs locally. No IAM grant needed on that path.
# ADC fallback only (if the cert secret is ever removed):
# Console: IAM → grant "Service Account Token Creator" on the App Hosting
# runtime service account, to itself.
# Cloud Shell:
#   SA=\$(gcloud iam service-accounts list --project=$PROJECT --format='value(email)' | grep -E 'apphosting|firebase' | head -1)
#   gcloud iam service-accounts add-iam-policy-binding "\$SA" --project=$PROJECT \\
#     --member="serviceAccount:\$SA" --role=roles/iam.serviceAccountTokenCreator
EOF
}

if [[ "$MODE" == "rollback" ]]; then
  lifecycle_rollback
  log "rollback does not revert storage.rules (deny-all on drama-inputs/ is safer to keep)"
  log "rollback does not delete okvevo-media-cost-drift (owned by ops-billing-finish.sh)"
  log "rollback does not delete FAL_BILLING_KEY"
  if exists gcloud scheduler jobs describe "$CAPTURE_SCHEDULER" --project="$PROJECT" --location="$LOCATION"; then
    run gcloud scheduler jobs delete "$CAPTURE_SCHEDULER" --project="$PROJECT" --location="$LOCATION" --quiet
  fi
  if exists gcloud run jobs describe "$CAPTURE_JOB" --project="$PROJECT" --region="$LOCATION"; then
    run gcloud run jobs delete "$CAPTURE_JOB" --project="$PROJECT" --region="$LOCATION" --quiet
  fi
  log "done rollback"
  exit 0
fi

lifecycle_merge
storage_rules_step
capture_step
signing_note
monitoring_step

if [[ -n "$ORIGIN" ]]; then
  log "scheduler okvevo-media-cost-drift is owned by scripts/ops-billing-finish.sh --origin $ORIGIN"
else
  log "scheduler: pass --origin to document the target; job itself is created by ops-billing-finish.sh"
fi

log "done $MODE"
echo
echo "IAM / lifecycle console paths:"
echo "  Lifecycle: Cloud Storage → bucket ${BUCKET:-?} → Protection → Lifecycle → confirm drama-inputs/ age=$RETENTION_DAYS"
echo "  Storage rules: Firebase Console → Storage → Rules (must match repo storage.rules)"
echo "  Signing IAM (ADC fallback only): IAM & Admin → the App Hosting runtime SA → Service Account Token Creator"
