# App Hosting + GitHub Actions (OkVevo-Web)

Do **not** connect this repo to Firebase App Hosting GitHub auto-rollout. Actions runs the same CLI deploy the agent uses locally.

## Branches

| Branch | Firebase project | GitHub Environment | When it deploys |
|--------|------------------|--------------------|-----------------|
| `staging` | `okvevo-testing` | `staging` | Every push |
| `production` | `text2video-16cbf` (OkVevo-Production) | `production` (required reviewer) | Push, then Karan approves the Environment gate |

Keep GitHub default as `main` until the first green staging deploy, then rename default → `staging`.

## Required GitHub setup (once)

Repo: [Jaikarans2003/OkVevo-Web](https://github.com/Jaikarans2003/OkVevo-Web). This repo stays **public** so Environments work on the Free plan.

### Environments

1. Settings → Environments → **New environment** → name exactly `staging` → Configure environment. Do **not** add required reviewers (staging auto-deploys).
2. **New environment** → name exactly `production`.
3. On `production`: **Required reviewers** → add Karan (`Jaikarans2003`). Wait timer 0. Do not skip this — it is the customer-portal ship gate.
4. Each environment → **Environment secrets** → `FIREBASE_SERVICE_ACCOUNT` = the Firebase CI service-account JSON for that project (testing SA on staging, `text2video-16cbf` SA on production).
5. Public Firebase web keys, live Razorpay key id, and plan IDs live in `apphosting.production.yaml`. GitHub Environment **variables** on `production` still overlay the same `variable:` names if set. `CHANGE_ME` / empty public values fail the production render (see `scripts/render-apphosting.mjs`).

Create these Environments **before** the first push to `production`. If Actions references a missing Environment, GitHub creates an unprotected one.

### Branch ruleset on `production`

Settings → Rules → Rulesets → **New branch ruleset**:

- Name: `production`
- Enforcement: Active
- Target branches: include `production`
- Block force pushes; restrict deletions
- Require a pull request before merging
- Required approvals: **0** until a second reviewer exists (solo founder must be able to merge). The Environment required-reviewer is the real production approval.

Do **not** add GitHub Environments on OkVevo-Nia.

IAM for the CI service account (each Firebase project): Service Usage Consumer, Firebase App Hosting Admin, Cloud Run Admin, Service Account User, Firebase Rules Admin, Storage Admin, Artifact Registry Writer (Cloud Build’s runtime). Without Service Usage Consumer, `firebase deploy` dies with 403 on `serviceusage.googleapis.com` while checking Storage.

## Workflow

`.github/workflows/deploy.yml` copies `apphosting.{staging|production}.yaml` → `apphosting.yaml` (with env overlays), then:

```text
firebase deploy --only apphosting,firestore:rules,firestore:indexes,storage --project <alias> --force --non-interactive
```

`firestore.rules` is **deny-all** after the Supabase cutover (`allow read, write: if false`). Deleting the file would leave the last live rules in place, so keep it in `firebase.json` and let this deploy push the lock-down: staging (`okvevo-testing`) when PR 1 lands on `staging`, production (`text2video-16cbf`) on promotion after Karan approves.

Cloud Build still runs `npm run build`. This workflow does **not** run `next build` first.

## Local / agent deploys

Default stays **testing**. From `OkVevo-Web/`:

```bash
firebase deploy --only apphosting --project okvevo-testing --force --non-interactive
```

`apphosting.yaml` is the staging copy for those deploys. Production is Actions-only.

## Ops billing (Cloud Scheduler)

```bash
./scripts/ops-billing-finish.sh --project okvevo-testing --origin https://okvevo-web--okvevo-testing.us-central1.hosted.app
./scripts/ops-billing-finish.sh --project text2video-16cbf --origin https://www.okvevo.com --infra-only
```

Without `--infra-only` the script deploys the website from `apphosting.yaml`, the staging copy, so it refuses that for production. It also refuses an `--origin` that belongs to the other project.

Requires `.ops-billing-secrets.env` on the machine that runs it (never commit). Production cron must exist before yearly INR/USD subscribers go live.

The script owns every timer. `Authorization: Bearer CRON_SECRET` on all HTTP timers, Etc/UTC, retry 5s–3600s:

| Timer | Schedule | Target |
|---|---|---|
| `okvevo-allocation-refresh` | `10 0 * * *` | `/api/cron/allocation-refresh` |
| `okvevo-release-expired-holds` | `*/5 * * * *` | `/api/cron/release-expired-holds` |
| `okvevo-fx-drift` | `0 9 * * 1` | `/api/cron/fx-drift` (alert only) |
| `okvevo-media-cost-drift` | `20 */12 * * *` | `/api/cron/fal-drift` |
| `okvevo-media-dispatch` | `* * * * *` | `/api/cron/fal-dispatch` |
| `okvevo-media-vendor-costs` | `40 */6 * * *` | `/api/cron/media-vendor-costs` (320s) |
| `okvevo-media-sweeper` | `*/10 * * * *` | `/api/cron/media-sweeper` (320s) |
| `okvevo-media-reconcile` | `30 1 * * *` | `/api/cron/media-reconcile` (320s) |
| `okvevo-media-capture` | `*/10 * * * *` | Cloud Run job `nia-fal-capture` (OAuth, via `media-infra.sh`) |

Old `nia-*` timer names are paused, replaced, then deleted on the next run. Timers of removed routes (`RETIRED` in the script) are deleted too. Rotating `CRON_SECRET` means re-running the script, or every timer it did not touch keeps the old header and gets 401.

Rebuild production timers and the capture job without the laptop App Hosting deploy (run from a `production` checkout, since `media-infra.sh` deploys the capture job and `storage.rules` from it):

```bash
./scripts/ops-billing-finish.sh --project text2video-16cbf --origin https://www.okvevo.com --infra-only
```

Parity check (read-only; run before and after every production release; exit 1 on any difference or failing timer):

```bash
python3 scripts/ops-parity-check.py
```

## Rollback an App Hosting rollout

1. Firebase console → App Hosting → the backend → Rollouts → previous healthy rollout → Rollback.
2. Revert the PR and push that revert to the branch that deploys (`staging` or `production`), so the next push does not put the bad commit back. Production deploys only from Actions.

## Two vendor keys

| Secret | Who can read it | Used for |
|---|---|---|
| `FAL_KEY` | App Hosting | Making pictures and videos only |
| `FAL_BILLING_KEY` | The capture job's own service account only | Reading bills only |

App Hosting must never get `FAL_BILLING_KEY`.

## Download buttons

`/okvevo-download` (permanent redirects from `/nia`) uses `NEXT_PUBLIC_NIA_RELEASES_BASE` (staging yaml → `/okvevo/staging`, production → bucket root). Both staging and production buttons use `OkVevo-mac-arm64.dmg` / `OkVevo-win-x64.exe`. Staging pack writes those under `okvevo/staging/`; production root names are written by OkVevo-Nia **Publish release**. Legacy `Nia-*` root objects may still exist — prefer Cloudflare 302s to `OkVevo-*` for old bookmarks.
