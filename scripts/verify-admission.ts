/**
 * Phase 1+ host admission and assembly verification against a local `dsh-TUI` checkout.
 *
 * Checks:
 *  1. Node >= 24.9.0 clean-import gate on `dist/backend.js` (zero stdout/stderr,
 *     zero import-time side effects, valid exports, idempotent unload hook).
 *  2. `dsh-TUI` manifest projection (`projectManifest`), `declaredBackendsIn`,
 *     `validateBackendSpec`, capability vocabulary subset, and `backendAdmission`
 *     (`decision === 'compatible'`).
 *  3. Real throwaway Cordis + Loader profile installation using only `package.json`
 *     distributable files: `assembleBackendsFromProfile`, lazy import (not loaded
 *     until selected), picker projection (`kernelEntriesOf` / `buildKernelCatalog`),
 *     `loadBackend` + `assertBackendHandler`, `probeKernels`, and idempotent
 *     `unloadBackends`.
 *  4. Host baseline `scripts/verify-backend-assembly.ts` in `DSH_TUI_DIR`.
 *
 * Usage:
 *   bun run verify:admission
 *   DSH_TUI_DIR=/path/to/dsh-TUI bun run verify:admission
 */
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const rootDir = resolve(import.meta.dir, '..')
const dshTuiDir = resolve(process.env.DSH_TUI_DIR ?? resolve(rootDir, '../dsh-TUI'))
const distBackendPath = resolve(rootDir, 'dist/backend.js')
const skipHostSuite = process.argv.includes('--skip-host-suite')

function fail(message: string): never {
  console.error(`FAIL ${message}`)
  process.exit(1)
}

function pass(message: string): void {
  console.log(`PASS ${message}`)
}

function formatSpawnFailure(res: ReturnType<typeof spawnSync>): string {
  const parts: string[] = []
  if (res.error) parts.push(`error=${res.error.message}`)
  if (res.status !== null) parts.push(`status=${res.status}`)
  if (res.signal !== null) parts.push(`signal=${res.signal}`)
  const stdout = typeof res.stdout === 'string' ? res.stdout : ''
  const stderr = typeof res.stderr === 'string' ? res.stderr : ''
  const output = `${stdout}${stderr}`.trim()
  if (output !== '') parts.push(output)
  return parts.join('\n')
}

// ── 0. Preconditions ────────────────────────────────────────────────────────
if (!existsSync(distBackendPath)) {
  fail(`missing ${distBackendPath} — run \`bun run build\` first`)
}
if (!existsSync(join(dshTuiDir, 'package.json')) || !existsSync(join(dshTuiDir, 'src/dsh-adapter/backend-assembly.ts'))) {
  fail(`DSH_TUI_DIR (${dshTuiDir}) does not look like a built dsh-TUI checkout`)
}

// ── 1. Node >= 24.9.0 zero-side-effect import gate ──────────────────────────
const nodeVersionCheck = spawnSync('node', [
  '-e',
  `
    const [major, minor] = process.versions.node.split('.').map(Number);
    if (major < 24 || (major === 24 && minor < 9)) {
      console.error('Node >= 24.9.0 required, found ' + process.versions.node);
      process.exit(1);
    }
    const mod = await import(${JSON.stringify(pathToFileURL(distBackendPath).href)});
    if (!mod.backend || mod.backend.id !== 'hermes') {
      console.error('Invalid backend export');
      process.exit(1);
    }
    if (typeof mod.backend.detect !== 'function' || typeof mod.backend.open !== 'function') {
      console.error('Missing detect/open methods');
      process.exit(1);
    }
    if (typeof mod.closeHermesGateway !== 'function' || typeof mod.default !== 'function') {
      console.error('Missing closeHermesGateway or default export');
      process.exit(1);
    }
    await mod.closeHermesGateway();
    await mod.closeHermesGateway();
  `,
], {
  cwd: rootDir,
  encoding: 'utf8',
  timeout: 15_000,
})

if (nodeVersionCheck.status !== 0) {
  fail(`Node clean-import check failed:\n${formatSpawnFailure(nodeVersionCheck)}`)
}
if ((nodeVersionCheck.stdout ?? '') !== '' || (nodeVersionCheck.stderr ?? '') !== '') {
  fail(`dist/backend.js produced unexpected output on import:\nstdout=${JSON.stringify(nodeVersionCheck.stdout)}\nstderr=${JSON.stringify(nodeVersionCheck.stderr)}`)
}
pass('Node >= 24.9.0 clean import (zero stdout/stderr, valid exports, idempotent closeHermesGateway)')

// ── 2 & 3. Real dsh-TUI admission + Cordis/Loader assembly check ───────────
const pkgJson = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8')) as {
  readonly name?: string
  readonly version?: string
  readonly files?: readonly string[]
}
const packageName = pkgJson.name ?? 'dsh-tui-hermes'
const packageVersion = pkgJson.version ?? '0.1.0'
const packageFiles = pkgJson.files ?? ['dist', 'dsh-plugin.json', 'cordis.patch.yml', 'README.md']

const workDir = mkdtempSync(join(tmpdir(), 'dsh-tui-hermes-admission-'))
const fakeHome = join(workDir, 'home')
const profileDir = join(workDir, 'profile')
const installedPkgDir = join(profileDir, 'node_modules', ...packageName.split('/'))

try {
  mkdirSync(fakeHome, { recursive: true })
  mkdirSync(installedPkgDir, { recursive: true })

  // Copy only package.json + declared `files` to verify published tarball completeness.
  cpSync(join(rootDir, 'package.json'), join(installedPkgDir, 'package.json'))
  for (const rel of packageFiles) {
    const src = join(rootDir, rel)
    if (!existsSync(src)) {
      fail(`package.json files entry ${JSON.stringify(rel)} does not exist on disk`)
    }
    cpSync(src, join(installedPkgDir, rel), { recursive: true })
  }

  writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-verify-hermes',
    private: true,
    dependencies: {
      [packageName]: packageVersion,
    },
    dsh: {
      profile: {
        bundles: [packageName],
        patchReload: 'live',
      },
    },
  }, null, 2))

  // Write the ESM harness that runs inside dsh-TUI's Node + tsx/esm context.
  // HOME / USERPROFILE are set in child env before Node starts so dsh-TUI's
  // module-level DATA_DIR stays strictly inside `fakeHome`.
  const harnessSource = `
import assert from 'node:assert/strict'
import { readFileSync, realpathSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const DSH_TUI_DIR = process.env.VERIFY_DSH_TUI_DIR
const PROFILE_DIR = process.env.VERIFY_PROFILE_DIR
const PKG_DIR = process.env.VERIFY_PKG_DIR
const PKG_NAME = process.env.VERIFY_PKG_NAME
const PROFILE_URL = pathToFileURL(PROFILE_DIR).href + '/'

const loadedModuleUrls = []
if (typeof registerHooks === 'function') {
  registerHooks({
    load(url, context, nextLoad) {
      loadedModuleUrls.push(url)
      return nextLoad(url, context)
    },
  })
}

let failed = 0
function check(name, ok, extra = '') {
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok || extra === '' ? '' : '  (' + extra + ')'))
  if (!ok) failed += 1
}

const dshImport = (rel) => import(pathToFileURL(join(DSH_TUI_DIR, rel)).href)

const { Context } = await import('@deepseek-ai/cordis')
const { default: Loader } = await import('@deepseek-ai/cordis-plugin-loader')
const { projectManifest } = await import('@dsh-std/manifest')
const {
  BACKEND_CAPABILITY_NAMES,
  BACKEND_RESERVED_IDS,
  assertBackendHandler,
  validateBackendSpec,
} = await dshImport('src/adapter/spec/tui-contributions.ts')
const { EXPECTED_PERMISSIONS } = await dshImport('src/adapter/spec/protocol-constants.ts')
const { backendAdmission } = await dshImport('src/dsh-adapter/backend-admission.ts')
const { declaredBackendsIn } = await dshImport('src/dsh-adapter/plugin-declaration.ts')
const { assembleBackendsFromProfile } = await dshImport('src/dsh-adapter/backend-assembly.ts')
const {
  getBackend,
  listBackends,
  listOfferedBackends,
  loadBackend,
  parseBackendChoice,
  unloadBackends,
} = await dshImport('src/dsh-adapter/backend-registry.ts')
const { probeKernels } = await dshImport('src/dsh-adapter/backends.ts')
const { buildKernelCatalog, kernelEntriesOf } = await dshImport('src/components/kernelCatalog.ts')

// ── A. Manifest & spec validation ──────────────────────────────────────────
const manifestRaw = readFileSync(join(PKG_DIR, 'dsh-plugin.json'), 'utf8')
const manifestJson = JSON.parse(manifestRaw)

const projected = projectManifest(manifestJson)
const hostFacet = projected.spec.facets.find((facet) => facet.name === 'host')
const projectedBackends = (hostFacet?.extensions ?? []).filter(
  (ext) => ext.apiVersion === 'tui.dsh/v1alpha1' && ext.kind === 'Backend',
)
check(
  'canonical projectManifest keeps exactly one tui.dsh/v1alpha1#Backend contribution',
  projectedBackends.length === 1 && projectedBackends[0]?.metadata?.name === 'hermes_backend',
  JSON.stringify(projectedBackends),
)

const declared = declaredBackendsIn(manifestRaw)
check(
  'declaredBackendsIn accepts dsh-plugin.json with zero problems',
  declared.problems.length === 0 && declared.backends.length === 1,
  JSON.stringify(declared),
)

const rawSpec = declared.backends[0]?.spec
const validatedSpec = validateBackendSpec(rawSpec)
check(
  'validateBackendSpec accepts spec with zero errors',
  validatedSpec.id === 'hermes'
    && validatedSpec.label.text === 'Hermes'
    && validatedSpec.shortLabel === 'Hermes'
    && validatedSpec.product === 'hermes'
    && validatedSpec.unloadExport === 'closeHermesGateway'
    && validatedSpec.confirmation?.policy === 'confirm',
  JSON.stringify(validatedSpec),
)

const knownCaps = new Set(BACKEND_CAPABILITY_NAMES)
const unknownCaps = validatedSpec.capabilities.filter((cap) => !knownCaps.has(cap))
check(
  'spec.capabilities stays within dsh-TUI BACKEND_CAPABILITY_NAMES',
  unknownCaps.length === 0,
  JSON.stringify(unknownCaps),
)

const verdict = backendAdmission(validatedSpec, {
  reservedIds: new Set(BACKEND_RESERVED_IDS),
  capabilityNames: knownCaps,
  permissionNames: new Set(EXPECTED_PERMISSIONS),
  granted: new Set(),
})
check(
  'backendAdmission returns compatible (not degraded / waiting / rejected)',
  verdict.decision === 'compatible',
  JSON.stringify(verdict),
)

// ── B. Real Cordis + Loader assembly ───────────────────────────────────────
const root = new Context()
const warnings = []
root.logger.warn = (message) => { warnings.push(String(message)) }
root.logger.info = () => undefined
root.baseUrl = PROFILE_URL
await root.plugin(Loader, { baseUrl: PROFILE_URL })

const expectedEntryUrl = pathToFileURL(realpathSync(join(PKG_DIR, 'dist/backend.js'))).href
const wasHermesLoaded = () => loadedModuleUrls.includes(expectedEntryUrl)

try {
  check(
    'before assembly, parseBackendChoice("hermes") is undefined',
    parseBackendChoice('hermes') === undefined,
  )

  const assembled = assembleBackendsFromProfile(root)
  check(
    'assembleBackendsFromProfile registers hermes with zero refusals and zero warnings',
    assembled.scanned.includes(PKG_NAME)
      && JSON.stringify(assembled.registered) === JSON.stringify(['hermes'])
      && assembled.refused.length === 0
      && warnings.length === 0,
    JSON.stringify({ assembled, warnings }),
  )

  check(
    'after assembly, parseBackendChoice("hermes") resolves to "hermes"',
    parseBackendChoice('hermes') === 'hermes',
  )

  const registered = getBackend('hermes')
  check(
    'registry entry is out-of-tree, compatible, and carries unloadExport',
    registered !== undefined
      && registered.manifest.inTree === false
      && registered.admission.decision === 'compatible'
      && registered.manifest.unloadExport === 'closeHermesGateway',
    JSON.stringify(registered?.manifest),
  )

  const pickerEntries = kernelEntriesOf(listOfferedBackends())
  const hermesPicker = pickerEntries.find((entry) => entry.id === 'hermes')
  check(
    'hermes reaches kernel picker entries with literal label and product',
    hermesPicker !== undefined
      && hermesPicker.label.kind === 'literal'
      && hermesPicker.label.text === 'Hermes'
      && hermesPicker.shortLabel === 'Hermes'
      && hermesPicker.product === 'hermes'
      && hermesPicker.alwaysAvailable === false,
    JSON.stringify(hermesPicker),
  )

  // Lazy import gate: assembling and unloading before selection must never import dist/backend.js
  if (typeof registerHooks === 'function') {
    check(
      'assembly does not eagerly import dist/backend.js',
      !wasHermesLoaded(),
      JSON.stringify(loadedModuleUrls.filter((u) => u.includes('dsh-tui-hermes'))),
    )
    await unloadBackends()
    check(
      'unloadBackends before selection does not import dist/backend.js',
      !wasHermesLoaded(),
    )
  }

  // Selecting & loading the backend imports dist/backend.js and passes assertBackendHandler
  const handler = await loadBackend('hermes')
  let handlerValid = false
  try {
    assertBackendHandler(handler)
    handlerValid = true
  } catch {
    handlerValid = false
  }
  check(
    'loadBackend("hermes") imports dist/backend.js and passes assertBackendHandler',
    handlerValid && handler.id === 'hermes' && handler.descriptor?.label === 'Hermes'
      && (typeof registerHooks !== 'function' || wasHermesLoaded()),
    JSON.stringify(Object.keys(handler)),
  )

  // Kernel probing & catalog rendering
  const statuses = await probeKernels(root, PROFILE_DIR)
  const hermesStatus = statuses.hermes
  const catalog = buildKernelCatalog({
    current: 'dsh',
    entries: pickerEntries,
    statuses,
  })
  const hermesOption = catalog.find((opt) => opt.id === 'hermes')
  check(
    'probeKernels + buildKernelCatalog reports valid Hermes detection status',
    hermesStatus !== undefined
      && typeof hermesStatus.installed === 'boolean'
      && hermesOption !== undefined
      && hermesOption.selectable === hermesStatus.installed
      && (hermesStatus.installed
        ? (hermesStatus.version === undefined || hermesOption.version === 'hermes v' + hermesStatus.version)
        : (typeof hermesOption.hint === 'string' && hermesOption.hint.length > 0)),
    JSON.stringify({ hermesStatus, hermesOption }),
  )

  // Unload twice (idempotent)
  await unloadBackends()
  await unloadBackends()
  check('unloadBackends completes cleanly and idempotently', true)

  assert.ok(listBackends().some((entry) => entry.id === 'hermes'))
} finally {
  await root.fiber.dispose()
}

if (failed > 0) {
  console.error('verify-hermes-admission: ' + failed + ' check(s) failed')
  process.exit(1)
}
`

  // Scrub outer Hermes home/override env vars so sandbox detection stays deterministic.
  const sandboxEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    VERIFY_DSH_TUI_DIR: dshTuiDir,
    VERIFY_PROFILE_DIR: profileDir,
    VERIFY_PKG_DIR: installedPkgDir,
    VERIFY_PKG_NAME: packageName,
  }
  for (const key of ['HERMES_HOME', 'HERMES_PROFILE', 'HERMES_DATA_DIR_SUFFIX', 'HERMES_EXECUTABLE', 'LOCALAPPDATA']) {
    delete sandboxEnv[key]
  }

  // Run via --input-type=module -e with cwd=dshTuiDir so bare ESM specifiers
  // (@deepseek-ai/cordis, @dsh-std/manifest, ...) resolve from dsh-TUI's own
  // node_modules without writing any files into DSH_TUI_DIR.
  const admissionRun = spawnSync('node', ['--import', 'tsx/esm', '--input-type=module', '-e', harnessSource], {
    cwd: dshTuiDir,
    encoding: 'utf8',
    timeout: 30_000,
    env: sandboxEnv,
  })

  if (admissionRun.stdout) process.stdout.write(admissionRun.stdout)
  if (admissionRun.stderr) process.stderr.write(admissionRun.stderr)
  if (admissionRun.status !== 0) {
    const details = [
      admissionRun.error ? `error=${admissionRun.error.message}` : '',
      admissionRun.status !== null ? `status=${admissionRun.status}` : '',
      admissionRun.signal !== null ? `signal=${admissionRun.signal}` : '',
    ].filter(Boolean).join(' ')
    fail(`dsh-TUI admission & assembly harness failed (${details || 'unknown error'})`)
  }

  // ── 4. Host baseline verify-backend-assembly.ts ───────────────────────────
  if (!skipHostSuite) {
    const hostAssembly = spawnSync('node', ['--import', 'tsx/esm', 'scripts/verify-backend-assembly.ts'], {
      cwd: dshTuiDir,
      encoding: 'utf8',
      timeout: 60_000,
    })
    if (hostAssembly.status !== 0) {
      fail(`dsh-TUI verify-backend-assembly.ts failed:\n${formatSpawnFailure(hostAssembly)}`)
    }
    pass('dsh-TUI baseline scripts/verify-backend-assembly.ts passed')
  }

  console.log('\nverify:admission ALL PASS')
} finally {
  rmSync(workDir, { recursive: true, force: true })
}
