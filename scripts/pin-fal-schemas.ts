/**
 * Re-pin Fal OpenAPI docs for every already-pinned schema endpoint.
 * Live pricing no longer uses a hand rate card — pin targets = schemas on disk.
 *
 *   npx tsx scripts/pin-fal-schemas.ts
 */

import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const dir = path.join(import.meta.dirname, '..', 'src', 'lib', 'fal', 'schemas');
mkdirSync(dir, { recursive: true });

const ids = readdirSync(dir)
  .filter((f) => f.endsWith('.json'))
  .map((f) => f.replace(/\.json$/, '').replaceAll('__', '/'));

for (const id of ids) {
  const source = `https://fal.ai/api/openapi/queue/openapi.json?endpoint_id=${id}`;
  const res = await fetch(source);
  if (!res.ok) throw new Error(`${id}: HTTP ${res.status}`);
  const openapi = await res.json();
  const pinned = { endpoint_id: id, source, fetched_at: new Date().toISOString(), openapi };
  writeFileSync(path.join(dir, `${id.replaceAll('/', '__')}.json`), `${JSON.stringify(pinned, null, 2)}\n`);
  console.log(`pinned ${id}`);
}
