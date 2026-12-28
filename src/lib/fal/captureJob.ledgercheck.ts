/**
 * The late-bill job as Google Cloud builds and starts it: only the folders its Dockerfile copies, and only
 * the settings it has there (no sign-in key). Without it nobody gets the difference to a lower bill back.
 * Run: DATABASE_URL=... npx tsx src/lib/fal/captureJob.ledgercheck.ts
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

const docker = readFileSync('jobs/fal-capture/Dockerfile', 'utf8').replace(/\\\n/g, ' ')
const copied = [...docker.matchAll(/^COPY ((?:src|scripts)\/\S+) \S+$/gm)].map((m) => m[1]!)
const build = docker.match(/^RUN npx --yes esbuild (.+)$/m)![1]!.trim().split(/\s+/)
const staging = readFileSync('scripts/media-infra.sh', 'utf8')
for (const path of copied) assert.ok(staging.includes(`"$ROOT/${path}"`), `media-infra.sh does not stage ${path}`)

mkdirSync('node_modules/.cache', { recursive: true })
const dir = mkdtempSync(join(process.cwd(), 'node_modules/.cache/capture-job-'))
try {
  for (const path of copied) cpSync(path, join(dir, path), { recursive: true })
  execFileSync(join(process.cwd(), 'node_modules/.bin/esbuild'), build, { cwd: dir, stdio: 'pipe' })
  // The vendor is not asked: every bill question gets "not now".
  const noVendor = "data:text/javascript,globalThis.fetch=async()=>new Response('',{status:500})"
  const out = execFileSync('node', ['--import', noVendor, 'dist/capture.mjs'], {
    cwd: dir,
    encoding: 'utf8',
    // OKVEVO_ENV only because the test database has no encrypted connection.
    env: { NODE_ENV: 'production', OKVEVO_ENV: 'local', PATH: process.env.PATH, FAL_BILLING_KEY: 'test', DATABASE_URL: process.env.DATABASE_URL ?? 'postgresql://postgres:postgres@127.0.0.1:54322/postgres' },
  })
  assert.ok(Number.isInteger(JSON.parse(out.trim().split('\n').at(-1)!).looked), out)
} finally {
  rmSync(dir, { recursive: true, force: true })
}
console.log('captureJob.ledgercheck: ok')
