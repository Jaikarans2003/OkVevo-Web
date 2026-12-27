/**
 * Honest 402: inactive plan is not a balance failure.
 * Run: npx tsx src/lib/gateway/debit.selfcheck.ts
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const srcRoot = path.join(import.meta.dirname, '../..');

function src(rel: string): string {
  return readFileSync(path.join(srcRoot, rel), 'utf8');
}

const debit = src('lib/gateway/debit.ts');
assert.match(debit, /export class PlanNotActiveError/);
assert.match(debit, /super\('plan not active'\)/);
const reserveFn = debit.slice(
  debit.indexOf('export async function reserveCredits'),
  debit.indexOf('export async function rebindGatewayJob')
);
const planGate = reserveFn.match(
  /if \(billing\.accessMode !== 'prepaid' && !isEntitled\(billing\)\) \{[^}]+\}/
);
assert.ok(planGate, 'reserveCredits entitlement gate missing');
assert.match(planGate[0], /throw new PlanNotActiveError\(\)/);
assert.doesNotMatch(planGate[0], /InsufficientCreditsError/);
assert.match(reserveFn, /if \(!result\.ok\) \{[\s\S]*?throw new InsufficientCreditsError\(shortfall\)/);

const fal = src('lib/fal/handleQueue.ts');
assert.match(fal, /PlanNotActiveError/);
assert.match(fal, /err instanceof PlanNotActiveError\) \{\s+return mediaErrorResponse\('plan_inactive'\)/);
assert.match(fal, /mediaErrorResponse\('insufficient_credits'\)/);
assert.match(fal, /status: 502, message: FAL_NOT_ACCEPTED_MESSAGE/);
assert.doesNotMatch(fal, /jsonError\(402/);
assert.doesNotMatch(fal, /(jsonError\(|status: )402, (message: )?FAL_NOT_ACCEPTED_MESSAGE/);

const chat = src('app/api/gateway/chat/completions/route.ts');
assert.match(chat, /PlanNotActiveError/);
assert.match(chat, /openaiError\(403, 'plan not active'/);
assert.match(chat, /insufficientCreditsResponse\(err\.shortfall\?\.message\)/);
assert.match(chat, /inFlightBudgetResponse\(undefined, err\.shortfall\?\.message\)/);
assert.match(chat, /planConcurrencyResponse\(\)/);
assert.doesNotMatch(chat, /openaiError\(\s*402/);

const tavily = src('lib/tavily/handleRequest.ts');
assert.match(tavily, /PlanNotActiveError/);
assert.match(tavily, /jsonError\(403, 'plan not active'\)/);
assert.match(tavily, /insufficientCreditsResponse\(err\.shortfall\?\.message\)/);
assert.match(tavily, /inFlightBudgetResponse\(undefined, err\.shortfall\?\.message\)/);
assert.doesNotMatch(tavily, /jsonError\(402/);

console.log('debit.selfcheck: ok');
