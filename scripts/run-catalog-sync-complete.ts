/**
 * Drive media catalog sync until checkpoint phase=done (local / ops).
 * Requires DATABASE_URL + FAL_KEY (+ HF keys for Higgsfield rows).
 *
 *   OKVEVO_ENV=local npx tsx scripts/run-catalog-sync-complete.ts
 */
import { runMediaCatalogSync } from '../src/lib/media/catalogSync'

const maxRounds = Number(process.env.SYNC_MAX_ROUNDS || 80)
let round = 0
let leaseWaits = 0
while (round < maxRounds) {
  round += 1
  const r = await runMediaCatalogSync()
  console.log(JSON.stringify({ round, ...r }))
  if (!r.claimed && r.skipped === 'lease_held') {
    leaseWaits += 1
    if (leaseWaits > 90) {
      console.error('lease_held_too_long')
      process.exit(1)
    }
    await new Promise((res) => setTimeout(res, 5000))
    continue
  }
  leaseWaits = 0
  if (r.error) process.exit(1)
  if (r.done || r.phase === 'done') {
    console.log('catalog_sync_complete')
    process.exit(0)
  }
  if (r.skipped === 'no_vendor_keys') {
    console.error('no_vendor_keys')
    process.exit(1)
  }
}
console.error('catalog_sync_incomplete_after_rounds', maxRounds)
process.exit(1)
