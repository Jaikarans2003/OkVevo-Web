/**
 * Catalog coverage snapshot (no secrets).
 * Run: DATABASE_URL=… OKVEVO_ENV=local npx tsx scripts/catalog-coverage-report.ts
 */
import postgres from 'postgres'

const dbUrl = process.env.DATABASE_URL
if (!dbUrl) throw new Error('DATABASE_URL required')
const sql = postgres(dbUrl, { max: 1, connect_timeout: 30, prepare: false })

try {
  const models = await sql`
    select status, type, kind, count(*)::int as n
    from public.media_models
    group by 1,2,3 order by 1,2,3
  `
  console.log('models_by_status_type_kind', JSON.stringify(models))

  const routes = await sql`
    select vendor, available, count(*)::int as n
    from public.media_model_routes
    group by 1,2 order by 1,2
  `
  console.log('routes_by_vendor_available', JSON.stringify(routes))

  const hidden = await sql`
    select coalesce(hidden_reason, '(null)') as reason, count(*)::int as n
    from public.media_models
    where status = 'hidden'
    group by 1 order by n desc
  `
  console.log('hidden_reasons', JSON.stringify(hidden))

  const routeErrors = await sql`
    select coalesce(last_error, '(null)') as reason, vendor, count(*)::int as n
    from public.media_model_routes
    where available = false
    group by 1,2 order by n desc
  `
  console.log('unavailable_route_errors', JSON.stringify(routeErrors))

  const activeByVendor = await sql`
    select r.vendor, m.type, count(distinct m.id)::int as n
    from public.media_models m
    join public.media_model_routes r on r.model_id = m.id
    where m.status = 'active' and r.available = true
    group by 1,2 order by 1,2
  `
  console.log('active_models_by_vendor_type', JSON.stringify(activeByVendor))

  const pricingUnits = await sql`
    select coalesce(pricing->>'unit', '(null)') as unit, vendor, count(*)::int as n
    from public.media_model_routes
    group by 1,2 order by n desc
  `
  console.log('pricing_units', JSON.stringify(pricingUnits))

  const sync = await sql`
    select
      id,
      locked_until,
      updated_at,
      cursor_checkpoint->>'phase' as phase,
      cursor_checkpoint->>'i' as i,
      jsonb_array_length(coalesce(cursor_checkpoint->'endpoints', '[]'::jsonb)) as endpoint_count
    from public.media_sync_runs
  `
  console.log('sync_lease', JSON.stringify(sync))
} finally {
  await sql.end({ timeout: 2 })
}
