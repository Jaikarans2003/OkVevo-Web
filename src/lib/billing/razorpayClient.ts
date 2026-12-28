/**
 * The one way to call Razorpay. When it answers "Too many requests" (429), nothing was done there,
 * so asking again is safe: after 1, 2 and 4 seconds. Any other answer or error is passed on at once.
 */
import Razorpay from 'razorpay'

import { RAZORPAY_CONFIG } from '@/config/razorpay'

const WAITS_MS = [1000, 2000, 4000]
const BUSY = 'The payment service is busy. Please try again in a minute.'

export const isRazorpayBusy = (err: unknown): boolean => (err as { statusCode?: unknown } | null)?.statusCode === 429

export function razorpayClient(keys = { key_id: RAZORPAY_CONFIG.keyId, key_secret: RAZORPAY_CONFIG.keySecret }): Razorpay {
  const client = new Razorpay(keys)
  // Every resource of the package sends through these five.
  const api = (client as unknown as { api: Record<string, (...args: unknown[]) => Promise<unknown>> }).api
  for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
    const send = api[method]!.bind(api)
    api[method] = async (...args) => {
      for (const wait of WAITS_MS) {
        try {
          return await send(...args)
        } catch (err) {
          if (!isRazorpayBusy(err)) throw err
          await new Promise((resolve) => setTimeout(resolve, wait))
        }
      }
      try {
        return await send(...args)
      } catch (err) {
        if (!isRazorpayBusy(err)) throw err
        // Shaped like the package's own errors, so every route shows this sentence.
        throw Object.assign(new Error(BUSY), { statusCode: 429, error: { code: 'BUSY', description: BUSY } })
      }
    }
  }
  return client
}
