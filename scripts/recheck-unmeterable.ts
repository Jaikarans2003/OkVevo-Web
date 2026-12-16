/** Re-apply quantity.ts to Fal routes hidden as unit_not_meterable. */
import { recheckUnmeterableFalRoutes } from '../src/lib/media/catalogSync'

const result = await recheckUnmeterableFalRoutes()
console.log(JSON.stringify(result))
