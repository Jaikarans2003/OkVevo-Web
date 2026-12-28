// scripts/media-infra.sh writes rules that delete files by themselves. It must know for sure which storage is
// the media one and which rules it has now; when it cannot read that, it stops and writes nothing.
// The same goes for the access rules, the alerts and the timers: "could not be read" is never "there is none".
// Runs the real script in a throwaway folder; gcloud, firebase, gsutil and curl are stubs that write down their arguments.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const root = path.join(import.meta.dirname, '..', '..', '..');
const NAMES = ['okvevo-testing.firebasestorage.app', 'okvevo-testing.appspot.com'];
const SIGNED_OUT = 'ReauthUnattendedError: Reauthentication challenge could not be answered';
const missing = (name: string) => `BucketNotFoundException: 404 gs://${name} bucket does not exist.`;

const repoRules = readFileSync(path.join(root, 'storage.rules'), 'utf8');
/** What Google answers after the deletion rules are written. Without it the test ends there. */
type Live = { releases?: object; ruleset?: object; channels?: object; gcloud?: string[] };

// One set of stubs for all runs, each reads its answers from the run's own folder: macOS checks every new program
// file, one after the other, which made this test take a minute.
const bin = mkdtempSync(path.join(tmpdir(), 'media-infra-bin-'));
process.on('exit', () => rmSync(bin, { recursive: true, force: true }));
for (const name of ['gcloud', 'firebase', 'gsutil', 'curl']) {
  writeFileSync(path.join(bin, name), `#!/bin/bash\n. "$STUBS/${name}.stub"\n`);
  chmodSync(path.join(bin, name), 0o755);
}

type Result = { status: number; text: string; calls: string };
/** The script runs that are going now: at most 8 side by side. */
const busy = new Set<Promise<Result>>();

/** `ls`: what gsutil says per storage name (null = it is there). `rules`: what it says about the rules now. */
async function run(mode: string, ls: (string | null)[], rules: { ok?: string; error?: string } = { ok: '{}' }, live?: Live) {
  while (busy.size >= 8) await Promise.race(busy);
  const mine = script(mode, ls, rules, live);
  busy.add(mine);
  try { return await mine; } finally { busy.delete(mine); }
}

async function script(mode: string, ls: (string | null)[], rules: { ok?: string; error?: string }, live?: Live): Promise<Result> {
  const dir = mkdtempSync(path.join(tmpdir(), 'media-infra-'));
  try {
    const calls = path.join(dir, 'calls.log');
    writeFileSync(calls, '');
    mkdirSync(path.join(dir, 'scripts'));
    cpSync(path.join(root, 'scripts', 'media-infra.sh'), path.join(dir, 'scripts', 'media-infra.sh'));
    const stub = (name: string, body: string) => {
      writeFileSync(path.join(dir, `${name}.stub`), `echo "${name} $*" >> "${calls}"\ncase "$*" in\n${body}\nesac\n`);
    };
    stub('firebase', '*) ;;');
    // Like curl: a refused read is an answer with exit 0, unless -f is asked for.
    const refused = '{"error":{"code":401,"status":"UNAUTHENTICATED"}}';
    const answer = (name: string, body?: object) => {
      writeFileSync(path.join(dir, name), body ? JSON.stringify(body) : refused);
      return body ? `cat "${path.join(dir, name)}"` : `[[ "$1" == *f* ]] && exit 22; cat "${path.join(dir, name)}"`;
    };
    stub('curl', [
      `*"-X POST"*) echo '{"name":"channels/new"}' ;;`,
      `*/releases) ${answer('releases', live?.releases)} ;;`,
      `*/rulesets/*) ${answer('ruleset', live?.ruleset)} ;;`,
      `*notificationChannels*) ${answer('channels', live?.channels)} ;;`,
    ].join('\n'));
    writeFileSync(path.join(dir, 'storage.rules'), repoRules);
    for (const d of ['jobs/fal-capture', 'src/lib', 'src/config', 'src/types']) mkdirSync(path.join(dir, d), { recursive: true });
    for (const f of ['jobs/fal-capture/Dockerfile', '.dockerignore', 'package.json', 'package-lock.json', 'scripts/fal-capture-job.ts']) writeFileSync(path.join(dir, f), '');
    const accessors = '{"bindings":[{"role":"roles/secretmanager.secretAccessor","members":["serviceAccount:nia-fal-capture@okvevo-testing.iam.gserviceaccount.com"]}]}';
    stub('gcloud', `${(live?.gcloud ?? []).join('\n')}\n"secrets get-iam-policy"*) echo '${accessors}' ;;\n"auth print-access-token") echo token ;;\n"services list"*) echo on ;;\n"storage buckets list"*) echo firebaseapphosting-sources-1-us-central1 ;;`);
    stub('gsutil', [
      ...NAMES.map((n, i) => `"ls -b gs://${n}") ${ls[i] === null ? `echo gs://${n}/` : `echo "${ls[i]}" >&2; exit 1`} ;;`),
      `"lifecycle get"*) ${rules.error ? `echo "${rules.error}" >&2; exit 1` : `echo '${rules.ok}'`} ;;`,
      // The rest of the script asks Google over the network: the test ends here.
      `"lifecycle set"*) ${live ? '' : 'exit 9'} ;;`,
    ].join('\n'));
    const out = await new Promise<Omit<Result, 'calls'>>((done) => execFile('/bin/bash', [path.join(dir, 'scripts', 'media-infra.sh'), '--project', 'okvevo-testing', mode], {
      env: { PATH: `${bin}:/usr/bin:/bin`, STUBS: dir } as unknown as NodeJS.ProcessEnv,
    }, (err, stdout, stderr) => done({ status: err ? Number(err.code ?? 1) || 1 : 0, text: stdout + stderr })));
    return { ...out, calls: readFileSync(calls, 'utf8') };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const checks: Promise<void>[] = [];
async function stops(why: string, running: Promise<Result>, says: RegExp) {
  const r = await running;
  assert.notEqual(r.status, 0, `${why}: must stop`);
  assert.match(r.text, /^STOP: /m, `${why}: a clear error`);
  assert.match(r.text, says, `${why}: says what to do`);
  assert.doesNotMatch(r.calls, /lifecycle set|run jobs|add-iam|scheduler jobs|services enable|firebase deploy/, `${why}: nothing is written, got\n${r.calls}`);
  assert.doesNotMatch(r.text + r.calls, /firebaseapphosting-sources/, `${why}: no other storage is taken`);
}

for (const mode of ['--dry-run', '--apply', '--rollback']) {
  checks.push(stops(`${mode}, gsutil not signed in`, run(mode, [SIGNED_OUT, SIGNED_OUT]), /gsutil ls/));
  checks.push(stops(`${mode}, the first name cannot be read, the second is there`, run(mode, [SIGNED_OUT, null]), /gsutil ls/));
  checks.push(stops(`${mode}, neither storage exists`, run(mode, NAMES.map(missing)), /no media storage/i));
  checks.push(stops(`${mode}, the rules of today cannot be read`, run(mode, [null, null], { error: SIGNED_OUT }), /gsutil ls/));
  checks.push(stops(`${mode}, the rules of today are no rules`, run(mode, [null, null], { ok: 'Something else' }), /not understood/));
}

const kept = '{"rule":[{"action":{"type":"Delete"},"condition":{"age":5,"matchesPrefix":["other/"]}}]}';
const usual = await run('--apply', [null, null], { ok: kept });
assert.match(usual.calls, /lifecycle set \S+ gs:\/\/okvevo-testing\.firebasestorage\.app\n/, usual.text);
assert.match(usual.text, /"other\/"/, 'rules of others stay');
const none = await run('--apply', [null, null], { ok: 'gs://okvevo-testing.firebasestorage.app/ has no lifecycle configuration.' });
assert.match(none.calls, /lifecycle set \S+ gs:\/\/okvevo-testing\.firebasestorage\.app\n/, none.text);
const older = await run('--apply', [missing(NAMES[0]!), null]);
assert.match(older.calls, /lifecycle set \S+ gs:\/\/okvevo-testing\.appspot\.com\n/, older.text);

// Access rules: a path that is live but not in the repo stops the script, and so does an answer it cannot read.
const media = 'projects/okvevo-testing/releases/firebase.storage/okvevo-testing.firebasestorage.app';
const releases = (name = media) => ({ releases: [{ name, rulesetName: 'projects/okvevo-testing/rulesets/1' }] });
const ruleset = (content: string) => ({ source: { files: [{ content }] } });
const plus = (match: string) => ruleset(repoRules.replace('/o {', `/o {\n    match ${match} {\n      allow read, write: if true;\n    }\n`));
const access = (mode: string, live: Live) => run(mode, [null, null], { ok: '{}' }, live);
async function stopsAccess(why: string, running: Promise<Result>, says: RegExp) {
  const r = await running;
  assert.notEqual(r.status, 0, `${why}: must stop`);
  assert.match(r.text, /^STOP: /m, `${why}: a clear error`);
  assert.match(r.text, says, `${why}: says what is wrong`);
  assert.doesNotMatch(r.calls, /firebase deploy|run jobs|add-iam|scheduler jobs/, `${why}: nothing is written after it, got\n${r.calls}`);
}
for (const mode of ['--dry-run', '--apply']) {
  for (const extra of ['/old-uploads/{file}', '/{allPaths=**}', '/users/{userId}/public/{file}']) {
    checks.push(stopsAccess(`${mode}, live has ${extra}`, access(mode, { releases: releases(), ruleset: plus(extra) }), /not in the repo:\n\/\S+\n/));
  }
  checks.push(stopsAccess(`${mode}, the list of live rules is refused`, access(mode, {}), /could not be read/));
  checks.push(stopsAccess(`${mode}, the live rules are refused`, access(mode, { releases: releases() }), /could not be read/));
  checks.push(stopsAccess(`${mode}, the live rules have no text`, access(mode, { releases: releases(), ruleset: {} }), /could not be read/));
}
const fewer = ruleset(repoRules.replace(/ {4}match \/media-outputs[^}]*\}[^}]*\}\n/, ''));
assert.notEqual(fewer.source.files[0]!.content, repoRules);
for (const [why, live] of Object.entries<Live>({
  'live has fewer paths': { releases: releases(), ruleset: fewer },
  'no live rules yet': { releases: {} },
  'only another storage has rules': { releases: releases(media.replace('okvevo-testing.f', 'other.f')), ruleset: ruleset(repoRules) },
})) {
  const r = await access('--apply', live);
  assert.match(r.calls, /firebase deploy --only storage --project okvevo-testing/, `${why}: the repo rules go live, got\n${r.text}`);
}

// Alerts: a list that cannot be read must not become a second email address or a second alert.
const same: Live = { releases: releases(), ruleset: ruleset(repoRules) };
const channels = { notificationChannels: [{ name: 'channels/1', type: 'email', labels: { email_address: 'jaikaran.pesce@gmail.com' } }] };
const DENIED = 'echo "ERROR: PERMISSION_DENIED" >&2; exit 1';
const good = await access('--apply', { ...same, channels, gcloud: ['"monitoring policies list"*) echo "[]" ;;'] });
assert.equal(good.status, 0, good.text);
assert.doesNotMatch(good.calls, /firebase deploy|-X POST/, 'same rules and a known address: nothing new');
assert.equal(good.calls.match(/monitoring policies create/g)?.length, 2, good.calls);
const noList = await access('--apply', { ...same, gcloud: ['"monitoring policies list"*) echo "[]" ;;'] });
assert.doesNotMatch(noList.calls, /-X POST|policies create/, 'addresses not readable: no second one');
assert.notEqual(noList.status, 0);
assert.match(noList.text, /^STOP: /m);
const noPolicies = await access('--apply', { ...same, channels, gcloud: [`"monitoring policies list"*) ${DENIED} ;;`] });
assert.doesNotMatch(noPolicies.calls, /policies create/, 'alerts not readable: no second one');
assert.notEqual(noPolicies.status, 0);
assert.match(noPolicies.text, /^STOP: /m);

// Removing: a timer or job that cannot be read is not "already gone". The words are Google's own.
const timerGone = '"scheduler jobs describe"*) echo "ERROR: (gcloud.scheduler.jobs.describe) NOT_FOUND: Job not found." >&2; exit 1 ;;';
const jobGone = '"run jobs describe"*) echo "ERROR: (gcloud.run.jobs.describe) Cannot find job [nia-fal-capture]." >&2; exit 1 ;;';
const gone = await access('--rollback', { gcloud: [timerGone, jobGone] });
assert.equal(gone.status, 0, gone.text);
assert.doesNotMatch(gone.calls, /jobs delete/);
assert.equal((await access('--rollback', {})).calls.match(/jobs delete/g)?.length, 2, 'both are there: both go');
for (const gcloud of [[`"scheduler jobs describe"*) ${DENIED} ;;`, jobGone], [timerGone, `"run jobs describe"*) ${DENIED} ;;`]]) {
  const r = await access('--rollback', { gcloud });
  assert.notEqual(r.status, 0, `must not say done:\n${r.text}`);
  assert.match(r.text, /^STOP: /m);
}
const oldTimer = await access('--apply', { ...same, channels, gcloud: [`"scheduler jobs describe nia-fal-capture "*) ${DENIED} ;;`, '"monitoring policies list"*) echo "[]" ;;'] });
assert.notEqual(oldTimer.status, 0, 'the old timer cannot be read: it may still run next to the new one');

await Promise.all(checks);
console.log('mediaInfra.selfcheck: ok');
