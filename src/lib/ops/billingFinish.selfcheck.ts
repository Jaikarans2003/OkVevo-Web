// scripts/ops-billing-finish.sh must never put the staging website, or staging's address, on production.
// Runs the real script in a throwaway folder; firebase, gcloud and curl are stubs that only write down their arguments.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const root = path.join(import.meta.dirname, '..', '..', '..');
const PROD = 'text2video-16cbf';
const LIVE = 'https://www.okvevo.com';
const TESTING = 'https://okvevo-web--okvevo-testing.us-central1.hosted.app';

function run(...args: string[]) {
  const dir = mkdtempSync(path.join(tmpdir(), 'billing-finish-'));
  try {
    const calls = path.join(dir, 'calls.log');
    const stub = (file: string, body: string) => {
      writeFileSync(file, `#!/bin/bash\n${body}\n`);
      chmodSync(file, 0o755);
    };
    mkdirSync(path.join(dir, 'scripts'));
    mkdirSync(path.join(dir, 'bin'));
    cpSync(path.join(root, 'scripts', 'ops-billing-finish.sh'), path.join(dir, 'scripts', 'ops-billing-finish.sh'));
    writeFileSync(path.join(dir, '.ops-billing-secrets.env'), 'CRON_SECRET=x\nRAZORPAY_WEBHOOK_SECRET=x\n');
    const note = `echo "$(basename "$0") $*" >> "${calls}"`;
    stub(path.join(dir, 'scripts', 'media-infra.sh'), note);
    for (const name of ['firebase', 'curl', 'sleep']) stub(path.join(dir, 'bin', name), note);
    stub(path.join(dir, 'bin', 'gcloud'), `${note}
case "$*" in
  "secrets versions access"*) echo x ;;
  "firestore indexes"*) echo '[{"state":"READY","fields":[{"fieldPath":"planStatus"},{"fieldPath":"nextAllocationDate"}]}]' ;;
esac`);
    const out = spawnSync('/bin/bash', [path.join(dir, 'scripts', 'ops-billing-finish.sh'), ...args], {
      env: { PATH: `${path.join(dir, 'bin')}:/usr/bin:/bin` } as unknown as NodeJS.ProcessEnv,
      encoding: 'utf8',
    });
    return { status: out.status, text: out.stdout + out.stderr, calls: existsSync(calls) ? readFileSync(calls, 'utf8') : '' };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function refused(why: string, ...args: string[]) {
  const r = run(...args);
  assert.notEqual(r.status, 0, `${why}: must refuse`);
  assert.equal(r.calls, '', `${why}: nothing may be called, got\n${r.calls}`);
  assert.match(r.text, /^Refused:/m, `${why}: says why`);
}

refused('production without --infra-only', '--project', PROD, '--origin', LIVE);
refused('production timers aimed at the default address (staging)', '--project', PROD, '--infra-only');
refused('production timers aimed at staging', '--project', PROD, '--origin', TESTING, '--infra-only');
refused('staging timers aimed at the live website', '--project', 'okvevo-testing', '--origin', LIVE, '--infra-only');
// Only the exact address of each project: every other spelling of the live website still reaches the live website.
for (const other of [
  'https://okvevo.com',
  'https://WWW.okvevo.com',
  'https://www.okvevo.com:443',
  'https://www.okvevo.com/',
  'http://www.okvevo.com',
  'https://okvevo-web--text2video-16cbf.us-central1.hosted.app',
  'https://example.com',
]) {
  refused(`staging timers aimed at ${other}`, '--project', 'okvevo-testing', '--origin', other, '--infra-only');
  refused(`production timers aimed at ${other}`, '--project', PROD, '--origin', other, '--infra-only');
}
refused('staging, full run, aimed at the live website', '--origin', 'https://okvevo.com');
refused('a project we do not know', '--project', 'okvevo-other', '--infra-only');
refused('a project we do not know, live website', '--project', 'okvevo-other', '--origin', LIVE, '--infra-only');

const prod = run('--project', PROD, '--origin', LIVE, '--infra-only');
assert.equal(prod.status, 0, prod.text);
assert.ok(!prod.calls.includes('firebase'), 'production: no website, rules or secrets are deployed');
assert.ok(prod.calls.includes(`--uri=${LIVE}/api/cron/media-sweeper`), 'production: timers call the live website');
assert.ok(!prod.calls.includes('hosted.app'), 'production: staging is not named anywhere');

const staging = run();
assert.equal(staging.status, 0, staging.text);
assert.ok(staging.calls.includes('firebase deploy --only apphosting --project okvevo-testing'), 'staging works as before');
assert.ok(!staging.calls.includes(PROD) && !staging.calls.includes(LIVE), 'staging: production is not named anywhere');

console.log('billingFinish.selfcheck: ok');
