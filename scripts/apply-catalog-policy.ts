/** Apply media_catalog_policy on the database in DATABASE_URL. Idempotent. */
import { readFileSync } from 'node:fs'

import postgres from 'postgres'

const dbUrl = process.env.DATABASE_URL
if (!dbUrl) throw new Error('DATABASE_URL required')
const sql = postgres(dbUrl, { max: 1, prepare: false })
const file = new URL('../supabase/migrations/20261217120000_media_catalog_policy.sql', import.meta.url)
const body = readFileSync(file, 'utf8')
try {
  await sql.unsafe(body)
  const rows = await sql`select id, cardinality(makers) as makers, new_release_days, max_models from public.media_catalog_policy`
  console.log(JSON.stringify(rows))
} finally {
  await sql.end({ timeout: 2 })
}
