/**
 * Why a reserve was refused. Credit amounts are not changed here.
 * `in_flight_budget_exhausted`: spendable balance is short only because open
 * holds still have the credits. `plan_concurrency`: this plan's slot count
 * is already full of in-flight chat holds.
 */

export function chatConcurrencyBlocked(openChat: number, slots: number): boolean {
  return Number.isInteger(openChat) && Number.isInteger(slots) && slots > 0 && openChat >= slots;
}

export function denialForFailedReserve(input: {
  spendable: number;
  estimated: number;
  inFlightHeld: number;
}): 'insufficient' | 'in_flight_budget_exhausted' {
  const { spendable, estimated, inFlightHeld } = input;
  if (
    inFlightHeld > 0 &&
    spendable + inFlightHeld >= estimated
  ) {
    return 'in_flight_budget_exhausted';
  }
  return 'insufficient';
}

export type CreditShortfall = {
  kind: 'refund_pending' | 'credits_held' | 'insufficient' | 'out'
  needed: number
  available: number
  held: number
  refund: number
  message: string
}

const n = (v: number) => v.toLocaleString('en-US')

/**
 * Section E: the sentence the app shows unchanged, with the paying wallet's amounts.
 * `held` = credits on running jobs; `refund` = credits on their way back (an
 * unconfirmed submit waiting for release). The first two only when that money
 * would cover the request.
 */
export function creditShortfall(o: { needed: number; available: number; held: number; refund: number; reference?: string }): CreditShortfall {
  const amounts = { needed: o.needed, available: o.available, held: o.held, refund: o.refund }
  const heldLine = `${n(o.held)} credits are held for chats and generations that are still running or were just stopped. Please try again shortly.`
  const waiting = denialForFailedReserve({ spendable: Math.max(o.available, 0), estimated: o.needed, inFlightHeld: o.held + o.refund })
  if (waiting === 'in_flight_budget_exhausted' && o.refund > 0) {
    const refundLine = `Your refund of ${n(o.refund)} credits is being processed. Please check back in a few minutes. If it hasn't arrived within an hour, email help@okvevo.com with reference ${o.reference ?? 'unknown'}.`
    return { kind: 'refund_pending', ...amounts, message: o.held > 0 ? `${refundLine} ${heldLine}` : refundLine }
  }
  if (waiting === 'in_flight_budget_exhausted') return { kind: 'credits_held', ...amounts, message: heldLine }
  if (o.available > 0) {
    return {
      kind: 'insufficient',
      ...amounts,
      message: `This needs ${n(o.needed)} credits and you have ${n(o.available)} available. Choose a cheaper option, top up or upgrade.`,
    }
  }
  return { kind: 'out', ...amounts, message: "You're out of credits. Top up or upgrade to continue." }
}

export type OpenHoldDoc = {
  provider?: unknown;
  status?: unknown;
  heldAllocation?: unknown;
  heldTopUp?: unknown;
  estimatedCredits?: unknown;
  /** The reply is over (or its server died); only its bill is still open. */
  replyEnded?: unknown;
};

function readInt(n: unknown): number {
  return typeof n === 'number' && Number.isInteger(n) && n >= 0 ? n : 0;
}

const OPEN_STATUS = new Set(['reserved', 'queued', 'dispatching', 'submitted', 'unknown']);

/** Sum credits still held, and count running chat replies (openrouter + reserved, not ended). */
export function summarizeOpenHolds(docs: OpenHoldDoc[]): { held: number; openChat: number } {
  let held = 0;
  let openChat = 0;
  for (const data of docs) {
    if (typeof data.status !== 'string' || !OPEN_STATUS.has(data.status)) continue;
    const split = data.heldAllocation !== undefined || data.heldTopUp !== undefined;
    held += split
      ? readInt(data.heldAllocation) + readInt(data.heldTopUp)
      : readInt(data.estimatedCredits);
    if (data.provider === 'openrouter' && data.status === 'reserved' && data.replyEnded !== true) openChat += 1;
  }
  return { held, openChat };
}
