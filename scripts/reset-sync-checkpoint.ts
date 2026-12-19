import postgres from 'postgres'

const dbUrl = process.env.DATABASE_URL
if (!dbUrl) throw new Error('DATABASE_URL required')
const sql = postgres(dbUrl, { max: 1, prepare: false })
try {
  await sql`
    update public.media_sync_runs
       set cursor_checkpoint = ${sql.json({ phase: 'fal', i: 0 })},
           locked_until = 'epoch'::timestamptz,
           updated_at = now()
     where id = 'global'
  `
  console.log('checkpoint_reset_ok')
} finally {
  await sql.end({ timeout: 2 })
}
