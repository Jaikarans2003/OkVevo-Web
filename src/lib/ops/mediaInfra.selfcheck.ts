// scripts/media-infra.sh writes rules that delete files by themselves. It must know for sure which storage is
// the media one and which rules it has now; when it cannot read that, it stops and writes nothing.
// Runs the real script in a throwaway folder; gcloud, firebase and gsutil are stubs that write down their arguments.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const root = path.join(import.meta.dirname, '..', '..', '..');
const NAMES = ['okvevo-testing.firebasestorage.app', 'okvevo-testing.appspot.com'];
const SIGNED_OUT = 'ReauthUnattendedError: Reauthentication challenge could not be answered';
const missing = (name: string) => `BucketNotFoundException: 404 gs://${name} bucket does not exist.`;

/** `ls`: what gsutil says per storage name (null = it is there). `rules`: what it says about the rules now. */
function run(mode: string, ls: (string | null)[], rules: { ok?: string; error?: string } = { ok: '{}' }) {
  const dir = mkdtempSync(path.join(tmpdir(), 'media-infra-'));
  try {
    const calls = path.join(dir, 'calls.log');
    writeFileSync(calls, '');
    mkdirSync(path.join(dir, 'scripts'));
    mkdirSync(path.join(dir, 'bin'));
    cpSync(path.join(root, 'scripts', 'media-infra.sh'), path.join(dir, 'scripts', 'media-infra.sh'));
    const stub = (name: string, body: string) => {
      const file = path.join(dir, 'bin', name);
      writeFileSync(file, `#!/bin/bash\necho "${name} $*" >> "${calls}"\ncase "$*" in\n${body}\nesac\n`);
      chmodSync(file, 0o755);
    };
    stub('firebase', '*) ;;');
    stub('gcloud', `"auth print-access-token") echo token ;;\n"services list"*) echo on ;;\n"storage buckets list"*) echo firebaseapphosting-sources-1-us-central1 ;;`);
    stub('gsutil', [
      ...NAMES.map((n, i) => `"ls -b gs://${n}") ${ls[i] === null ? `echo gs://${n}/` : `echo "${ls[i]}" >&2; exit 1`} ;;`),
      `"lifecycle get"*) ${rules.error ? `echo "${rules.error}" >&2; exit 1` : `echo '${rules.ok}'`} ;;`,
      // The rest of the script asks Google over the network: the test ends here.
      `"lifecycle set"*) exit 9 ;;`,
    ].join('\n'));
    const out = spawnSync('/bin/bash', [path.join(dir, 'scripts', 'media-infra.sh'), '--project', 'okvevo-testing', mode], {
      env: { PATH: `${path.join(dir, 'bin')}:/usr/bin:/bin` } as unknown as NodeJS.ProcessEnv,
      encoding: 'utf8',
    });
    return { status: out.status, text: out.stdout + out.stderr, calls: readFileSync(calls, 'utf8') };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function stops(why: string, r: ReturnType<typeof run>, says: RegExp) {
  assert.notEqual(r.status, 0, `${why}: must stop`);
  assert.match(r.text, /^STOP: /m, `${why}: a clear error`);
  assert.match(r.text, says, `${why}: says what to do`);
  assert.doesNotMatch(r.calls, /lifecycle set|run jobs|add-iam|scheduler jobs|services enable|firebase deploy/, `${why}: nothing is written, got\n${r.calls}`);
  assert.doesNotMatch(r.text + r.calls, /firebaseapphosting-sources/, `${why}: no other storage is taken`);
}

for (const mode of ['--dry-run', '--apply', '--rollback']) {
  stops(`${mode}, gsutil not signed in`, run(mode, [SIGNED_OUT, SIGNED_OUT]), /gsutil ls/);
  stops(`${mode}, the first name cannot be read, the second is there`, run(mode, [SIGNED_OUT, null]), /gsutil ls/);
  stops(`${mode}, neither storage exists`, run(mode, NAMES.map(missing)), /no media storage/i);
  stops(`${mode}, the rules of today cannot be read`, run(mode, [null, null], { error: SIGNED_OUT }), /gsutil ls/);
  stops(`${mode}, the rules of today are no rules`, run(mode, [null, null], { ok: 'Something else' }), /not understood/);
}

const kept = '{"rule":[{"action":{"type":"Delete"},"condition":{"age":5,"matchesPrefix":["other/"]}}]}';
const usual = run('--apply', [null, null], { ok: kept });
assert.match(usual.calls, /lifecycle set \S+ gs:\/\/okvevo-testing\.firebasestorage\.app\n/, usual.text);
assert.match(usual.text, /"other\/"/, 'rules of others stay');
const none = run('--apply', [null, null], { ok: 'gs://okvevo-testing.firebasestorage.app/ has no lifecycle configuration.' });
assert.match(none.calls, /lifecycle set \S+ gs:\/\/okvevo-testing\.firebasestorage\.app\n/, none.text);
const older = run('--apply', [missing(NAMES[0]!), null]);
assert.match(older.calls, /lifecycle set \S+ gs:\/\/okvevo-testing\.appspot\.com\n/, older.text);

console.log('mediaInfra.selfcheck: ok');
