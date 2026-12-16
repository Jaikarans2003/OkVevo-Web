/** Hold high = HOLD_MULTIPLIER × low for variable/token Fal quotes (Decision 3). */
export const HOLD_MULTIPLIER = 3

export const FAL_TAGGED_BILLING_ENABLED =
  process.env.FAL_TAGGED_BILLING_ENABLED === '1' ||
  process.env.FAL_TAGGED_BILLING_ENABLED === 'true'
