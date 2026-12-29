#!/usr/bin/env node
/**
 * npm run local: the whole website on this computer. Website, timers, a test person with credits,
 * pretend sign-in and pretend vendors. No real key is read and no outside address is called.
 * Needs a local database with all migrations: DATABASE_URL=postgresql://…@127.0.0.1:…  Ctrl-C stops everything.
 */
import { spawn, spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { PROJECT, pretendToken } from './token.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const PORT = process.env.PORT ?? '3102'
const SITE = `http://localhost:${PORT}`
const FAKES = 'http://127.0.0.1:55399'
const EMAIL = 'test@okvevo.local'

const db = process.env.DATABASE_URL
if (!db || !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(db).hostname)) {
  console.error('Set DATABASE_URL to a database on this computer. Any other one is refused.')
  process.exit(1)
}

/** Set here, these win over every .env file. */
const env = {
  ...process.env,
  OKVEVO_ENV: 'local', NEXT_TELEMETRY_DISABLED: '1',
  FIREBASE_AUTH_EMULATOR_HOST: new URL(FAKES).host, FIRESTORE_EMULATOR_HOST: '127.0.0.1:1', GCLOUD_PROJECT: PROJECT,
  FIREBASE_SERVICE_ACCOUNT_KEY: '', FB_SERVICE_ACCOUNT_KEY: '',
  NEXT_PUBLIC_FIREBASE_API_KEY: 'demo', NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN: 'demo.invalid', NEXT_PUBLIC_FIREBASE_PROJECT_ID: PROJECT,
  NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET: 'demo', NEXT_PUBLIC_FIREBASE_APP_ID: 'demo',
  NEXT_PUBLIC_SITE_URL: SITE, NEXT_PUBLIC_LOCAL_SIGN_IN: FAKES,
  ADMIN_EMAILS: 'admin@demo.test', NEXT_PUBLIC_LOCAL_ADMIN_TOKEN: pretendToken('demo-admin', 'admin@demo.test', { name: 'Demo admin', hours: 7 * 24 }),
  CRON_SECRET: 'pretend', FAL_KEY: 'pretend', HF_API_KEY_ID: 'pretend', HF_API_KEY_SECRET: 'pretend', HF_WEBHOOK_SECRET: 'whsec_cHJldGVuZA==',
  OPENROUTER_API_KEY: 'pretend', TAVILY_API_KEY: 'pretend',
  RAZORPAY_KEY_ID: 'rzp_test_pretend', RAZORPAY_KEY_SECRET: 'pretend', RAZORPAY_WEBHOOK_SECRET: 'pretend',
}

const children = []
let stopping = false
function stop(code = 0) {
  if (stopping) return
  stopping = true
  for (const c of children) try { process.kill(-c.pid) } catch { /* gone already */ }
  process.exit(code)
}
for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => stop())
function start(name, args, extra = {}) {
  const child = spawn(path.join(ROOT, 'node_modules/.bin', name), args, { cwd: ROOT, env: { ...env, ...extra }, stdio: 'inherit', detached: true })
  child.on('exit', (code) => { if (!stopping) { console.error(`${name} ${args[0]} stopped (${code}).`); stop(1) } })
  children.push(child)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function ready(url, ok, seconds) {
  for (let i = 0; i < seconds * 2; i++, await sleep(500)) {
    const status = await fetch(url).then((r) => r.status, () => 0)
    if (ok(status)) return
  }
  console.error(`${url} did not start.`)
  stop(1)
}

for (const url of [SITE, FAKES]) {
  if (await fetch(url).then(() => true, () => false)) {
    console.error(`Something is already running on ${url}. Stop it first.`)
    process.exit(1)
  }
}
start('tsx', ['scripts/local/fakes.ts'])
const uid = `local-${Buffer.from(EMAIL).toString('hex')}`
const credits = spawnSync(path.join(ROOT, 'node_modules/.bin/tsx'), ['scripts/local/credits.ts', uid, EMAIL], { cwd: ROOT, env, stdio: 'inherit' })
if (credits.status !== 0) stop(1)
start('next', ['dev', '--webpack', '-H', 'localhost', '-p', PORT], { NODE_OPTIONS: `--import=${path.join(ROOT, 'scripts/local/fake-fetch.mjs')}` })
await ready(FAKES, (s) => s > 0, 30)
await ready(SITE, (s) => s === 200, 120)
console.log(`
Website:  ${SITE}/login   sign in with ${EMAIL} and any password (Pro plan with test credits; not the Google button)
Admin:    ${SITE}/admin
Pretend sign-in and vendors, only on this computer. Payments and picture or video jobs do not go through. Ctrl-C stops it.
`)

/** The timers of scripts/ops-billing-finish.sh, in minutes. Left out: fx-drift and fal-drift compare with the real world and would only send false alerts. */
const TIMERS = {
  'fal-dispatch': 1, 'media-sweeper': 1, 'release-expired-holds': 5, 'media-vendor-costs': 360,
  'media-reconcile': 1440, 'allocation-refresh': 1440,
}
for (let minute = 0; ; minute++) {
  const next = Date.now() + 60_000
  for (const [name, every] of Object.entries(TIMERS)) {
    if (minute % every) continue
    const res = await fetch(`${SITE}/api/cron/${name}`, { method: 'POST', headers: { authorization: 'Bearer pretend' } }).catch((e) => ({ ok: false, status: e.message }))
    if (!res.ok) console.error(`timer ${name}: ${res.status}`)
  }
  if (!minute) console.log('Timers: all have run once and now keep running.')
  await sleep(Math.max(0, next - Date.now()))
}
