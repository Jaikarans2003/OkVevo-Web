// Search engines get only links that work: every one in the structured data and the sitemap has its page or file.
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

const src = path.join(import.meta.dirname, '..', '..')
for (const file of ['components/shared/StructuredData.tsx', 'app/sitemap.ts']) {
  const links = [...readFileSync(path.join(src, file), 'utf8').matchAll(/\$\{baseUrl\}\/([a-z0-9/%.-]*)[`"'?#]/gi)].map((m) => decodeURIComponent(m[1]!))
  assert.ok(links.length > 0, `${file}: links found`)
  for (const link of links) assert.ok(existsSync(path.join(src, 'app', link, 'page.tsx')) || existsSync(path.join(src, '..', 'public', link)), `${file}: /${link} has no page or file`)
}
console.log('structuredData.selfcheck: ok')
