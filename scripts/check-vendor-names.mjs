#!/usr/bin/env node
/**
 * Fails when code outside src/lib/media/vendors/ branches on a media vendor name
 * (`vendor === 'fal'`, `case 'higgsfield':`). Vendor behaviour belongs on the
 * vendor interface. Job categories (`provider: 'fal'`) and SQL are not branches.
 * Run: node scripts/check-vendor-names.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const NAME = `['"](?:fal|higgsfield)['"]`;
const BRANCH = [
  new RegExp(`\\b\\w*vendor\\w*(?:\\([^)]*\\))?(?:\\??\\.\\w+)*\\s*[!=]==?\\s*${NAME}`, 'i'),
  new RegExp(`${NAME}\\s*[!=]==?\\s*[\\w.?]*vendor`, 'i'),
  new RegExp(`\\bcase\\s+${NAME}\\s*:`),
];

/** 1-based line numbers that branch on a vendor name. */
export function vendorBranchLines(source) {
  return source
    .split('\n')
    .flatMap((line, i) => (BRANCH.some((re) => re.test(line)) ? [i + 1] : []));
}

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, out);
    else if (/\.tsx?$/.test(e.name) && !/\.(selfcheck|ledgercheck)\.ts$/.test(e.name)) out.push(full);
  }
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const allowed = path.join(root, 'src/lib/media/vendors') + path.sep;
  const hits = walk(path.join(root, 'src'))
    .filter((f) => !f.startsWith(allowed))
    .flatMap((f) =>
      vendorBranchLines(fs.readFileSync(f, 'utf8')).map((n) => `${path.relative(root, f)}:${n}`)
    );
  if (hits.length) {
    console.error('Vendor-name branches outside src/lib/media/vendors/ (move them onto the vendor interface):');
    for (const h of hits) console.error(`  ${h}`);
    process.exit(1);
  }
  console.log('check-vendor-names ok');
}
