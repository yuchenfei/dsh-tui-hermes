/**
 * Build `dist/backend.js` as a zero-dependency Node ESM bundle and enforce
 * Node >= 24.9.0 runtime hygiene (no `Bun.*` globals, no non-`node:` bare imports).
 */
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'

const rootDir = resolve(import.meta.dir, '..')
const entrypoint = resolve(rootDir, 'src/index.ts')
const outdir = resolve(rootDir, 'dist')
const outfile = resolve(outdir, 'backend.js')

const result = await Bun.build({
  entrypoints: [entrypoint],
  outdir,
  naming: 'backend.js',
  target: 'node',
  format: 'esm',
  minify: false,
  sourcemap: 'linked',
})

if (!result.success) {
  for (const log of result.logs) {
    console.error(log)
  }
  process.exit(1)
}

const bundle = await readFile(outfile, 'utf8')

// 1. Disallow Bun-only globals in runtime output
if (/\bBun\./.test(bundle)) {
  console.error('Build check failed: dist/backend.js references Bun.* APIs (must run on Node >= 24.9.0).')
  process.exit(1)
}

// 2. Disallow external non-node:* module imports (bundle must be self-contained)
const importPattern = /(?:^|\n)\s*(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g
const badImports: string[] = []
for (const match of bundle.matchAll(importPattern)) {
  const spec = match[1]
  if (spec && !spec.startsWith('node:') && !spec.startsWith('./') && !spec.startsWith('../')) {
    badImports.push(spec)
  }
}
if (badImports.length > 0) {
  console.error(`Build check failed: unexpected external imports in dist/backend.js: ${badImports.join(', ')}`)
  process.exit(1)
}

console.log(`Built ${outfile} (${bundle.length} bytes) — Node ESM checks passed.`)
