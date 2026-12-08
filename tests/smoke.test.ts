import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import hermesBackendBundle, {
  backend,
  closeHermesGateway,
  HERMES_BACKEND_ID,
  HERMES_BACKEND_LABEL,
} from '../src/index.ts'
import { BACKEND_CAPABILITY_NAMES, type BackendHost } from '../src/contracts/dsh-tui.ts'

const EXPECTED_PHASE3_CAPABILITIES = [
  'permissions',
  'questions',
  'models',
  'effort',
  'compact',
  'fork',
  'rewind',
  'subagents',
  'transcript',
  'mcp',
  'sideQuery',
  'rename',
  'images',
  'commands',
  'context',
  'diagnostics',
] as const

const rootDir = resolve(import.meta.dir, '..')

function makeHost(locale: 'zh' | 'en' = 'en'): BackendHost {
  return {
    cwd: rootDir,
    locale: () => locale,
    debug: () => undefined,
    warn: () => undefined,
  }
}

describe('phase 3 plugin entry, catalog, launch prefs & manifest parity', () => {
  test('exports backend identity, lazy catalog, launch surface, idempotent unload hook, and no-op Cordis bundle default', async () => {
    expect(backend.id).toBe('hermes')
    expect(backend.id).toBe(HERMES_BACKEND_ID)
    expect(backend.descriptor.label).toBe('Hermes')
    expect(backend.descriptor.label).toBe(HERMES_BACKEND_LABEL)
    expect(typeof backend.detect).toBe('function')
    expect(typeof backend.open).toBe('function')
    expect(backend.catalog?.deleteAction).toBe('archive')
    expect(typeof backend.catalog?.list).toBe('function')
    expect(typeof backend.catalog?.preview).toBe('function')
    expect(typeof backend.catalog?.rename).toBe('function')
    expect(typeof backend.catalog?.delete).toBe('function')
    expect(typeof backend.catalog?.snapshotKey?.()).toBe('string')
    expect(typeof backend.launch?.sessionPrefs).toBe('function')
    expect(backend.launch?.resumeCommand('sess-abc')).toBe('dsh-tui --backend hermes --resume sess-abc')
    expect(hermesBackendBundle()).toBeUndefined()

    const memPrefs = backend.launch!.sessionPrefs(makeHost('en'))
    expect(memPrefs.lastSession()).toBeUndefined()
    memPrefs.setLastSession('sess-mem-1')
    expect(memPrefs.lastSession()).toBe('sess-mem-1')
    memPrefs.forget('sess-mem-1')
    expect(memPrefs.lastSession()).toBeUndefined()

    await expect(closeHermesGateway()).resolves.toBeUndefined()
    await expect(closeHermesGateway()).resolves.toBeUndefined()
  })

  test('dsh-plugin.json, cordis.patch.yml, and package.json stay consistent', () => {
    const pkg = JSON.parse(readFileSync(resolve(rootDir, 'package.json'), 'utf8')) as {
      readonly name: string
      readonly version: string
      readonly dependencies?: Record<string, string>
      readonly exports?: Record<string, string>
      readonly dsh?: { readonly bundle?: { readonly patch?: string } }
      readonly files?: readonly string[]
    }
    const manifest = JSON.parse(readFileSync(resolve(rootDir, 'dsh-plugin.json'), 'utf8')) as {
      readonly manifestVersion: string
      readonly id: string
      readonly version: string
      readonly facets: { readonly host: { readonly entry: string; readonly apiVersion: string } }
      readonly contributes: {
        readonly 'x-dsh-tui': readonly {
          readonly apiVersion: string
          readonly kind: string
          readonly id: string
          readonly name: string
          readonly spec: {
            readonly id: string
            readonly label: { readonly text: string }
            readonly shortLabel: string
            readonly product?: string
            readonly capabilities: readonly string[]
            readonly grants: readonly string[]
            readonly unloadExport?: string
            readonly confirmation?: { readonly policy: string }
          }
        }[]
      }
    }
    const patchYml = readFileSync(resolve(rootDir, 'cordis.patch.yml'), 'utf8')

    expect(pkg.dependencies).toBeUndefined()
    expect(pkg.exports?.['.']).toBe('./dist/backend.js')
    expect(pkg.dsh?.bundle?.patch).toBe('./cordis.patch.yml')
    expect(pkg.files).toContain('dist')
    expect(pkg.files).toContain('dsh-plugin.json')
    expect(pkg.files).toContain('cordis.patch.yml')

    expect(manifest.manifestVersion).toBe('0.15')
    expect(manifest.id).toBe('dev.yuchenfei.dsh-tui-hermes')
    expect(manifest.version).toBe(pkg.version)
    expect(manifest.facets.host.entry).toBe('dist/backend.js')
    expect(manifest.facets.host.apiVersion).toBe('v1alpha1')

    const entries = manifest.contributes['x-dsh-tui']
    expect(entries).toHaveLength(1)
    const entry = entries[0]
    expect(entry?.apiVersion).toBe('tui.dsh/v1alpha1')
    expect(entry?.kind).toBe('Backend')
    expect(entry?.id).toBe(manifest.id)
    expect(entry?.spec.id).toBe(backend.id)
    expect(entry?.spec.label.text).toBe(backend.descriptor.label)
    expect(entry?.spec.shortLabel).toBe('Hermes')
    expect(entry?.spec.product).toBe('hermes')
    expect(entry?.spec.capabilities).toEqual([...EXPECTED_PHASE3_CAPABILITIES])
    expect(entry?.spec.capabilities.every(cap => BACKEND_CAPABILITY_NAMES.includes(cap))).toBe(true)
    expect(entry?.spec.grants).toEqual([])
    expect(entry?.spec.unloadExport).toBe('closeHermesGateway')
    expect(entry?.spec.confirmation?.policy).toBe('confirm')

    expect(patchYml.trim().endsWith('[]')).toBe(true)
  })
})
