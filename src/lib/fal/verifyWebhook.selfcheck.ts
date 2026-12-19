/**
 * Fal webhook ED25519 + fail-closed negatives (CI glob: src/lib/fal/*.selfcheck.ts).
 * Run: npx tsx src/lib/fal/verifyWebhook.selfcheck.ts
 */
import { selfcheck, selfcheckNegative } from './verifyWebhook.ts'

selfcheck()
await selfcheckNegative()
console.log('verifyWebhook.selfcheck: ok')
