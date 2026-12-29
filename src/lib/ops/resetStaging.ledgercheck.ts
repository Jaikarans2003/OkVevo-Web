// scripts/reset-staging.ts: empties the user data, keeps prices, models, settings and the test admin, and
// refuses a table it does not know. Everything runs in a transaction that is rolled back.
import assert from 'node:assert/strict'

const { sql } = await import('../db/client')
const { clearUserData } = await import('../../../scripts/reset-staging')

const undo = new Error('undo')
const inUndone = (f: (tx: import('postgres').TransactionSql) => Promise<void>) =>
  sql.begin(async (tx) => { await f(tx); throw undo }).catch((e) => { if (e !== undo) throw e })
const stamp = Date.now()

await inUndone(async (tx) => {
  await tx`delete from users where lower(email) = 'l2-admin@okvevo.com' and not exists (select 1 from billing_accounts b where b.owner_user_id = users.id)`
  await tx`insert into users ${tx([{ id: `reset-admin-${stamp}`, email: 'L2-admin@okvevo.com' }, { id: `reset-other-${stamp}`, email: 'other@okvevo.test' }])}`
  const [acc] = await tx`insert into billing_accounts (owner_user_id) values (${`reset-other-${stamp}`}) returning id`
  await tx`insert into payments (id, billing_account_id, status, amount_minor, currency, paid_at) values (${`pay-${stamp}`}, ${acc.id}, 'paid', 100, 'INR', now())`
  await tx`insert into media_models ${tx({ id: `reset-model-${stamp}`, display_name: 'x', type: 'image', kind: 'model' })}`
  const [{ models }] = await tx`select count(*)::int as models from media_models`

  const kept = await clearUserData(tx)

  assert.ok(kept.media_models.startsWith(`${models} rows `), 'the models stay')
  assert.ok((await tx`select id from users`).some((u) => u.id === `reset-admin-${stamp}`), 'the test admin stays')
  assert.equal((await tx`select 1 from users where email = 'other@okvevo.test'`).length, 0, 'other people go')
  assert.equal((await tx`select 1 from payments`).length, 0, 'payments go')
})

// A table in neither list stops it before anything is emptied.
await inUndone(async (tx) => {
  await tx`create table public.reset_unknown (id int)`
  await assert.rejects(clearUserData(tx), /neither list: reset_unknown/)
})

await sql.end()
console.log('resetStaging.ledgercheck: ok')
