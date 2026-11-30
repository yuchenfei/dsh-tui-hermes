import { describe, expect, test } from 'bun:test'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BackendHost } from '../src/contracts/dsh-tui.js'
import { createHermesSessionPrefs, fileHermesSessionPrefs, hermesResumeCommand, memoryHermesSessionPrefs } from '../src/prefs.js'

function withTempDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'hermes-prefs-'))
  try {
    run(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function makeHost(cwd: string, dataDir?: string): BackendHost {
  return {
    cwd,
    ...(dataDir === undefined ? {} : { dataDir }),
    locale: () => 'en',
    debug() {},
    warn() {},
  }
}

test('formats the Hermes resume command', () => {
  expect(hermesResumeCommand('session-123')).toBe('dsh-tui --backend hermes --resume session-123')
})

describe('memoryHermesSessionPrefs', () => {
  test('reads the initial session', () => {
    expect(memoryHermesSessionPrefs().lastSession()).toBeUndefined()
    expect(memoryHermesSessionPrefs({ lastSession: 'initial' }).lastSession()).toBe('initial')
  })

  test('trims session IDs and ignores blank updates', () => {
    const prefs = memoryHermesSessionPrefs()
    prefs.setLastSession('  session-123\n')
    prefs.setLastSession('')
    prefs.setLastSession(' \t ')
    expect(prefs.lastSession()).toBe('session-123')
  })

  test('touch records a timestamp without changing the last session', () => {
    let reads = 0
    const prefs = memoryHermesSessionPrefs({ lastSession: 'initial' }, () => ++reads)
    prefs.touch('other')
    expect(reads).toBe(1)
    expect(prefs.lastSession()).toBe('initial')
  })

  test('forget clears the last session only for a matching ID', () => {
    const prefs = memoryHermesSessionPrefs({ lastSession: 'initial', lastUsed: { initial: 1, other: 2 } })
    prefs.forget('other')
    expect(prefs.lastSession()).toBe('initial')
    prefs.forget('initial')
    expect(prefs.lastSession()).toBeUndefined()
  })
})

describe('fileHermesSessionPrefs', () => {
  test('creates the directory on the first write', () => withTempDir(root => {
    const dir = join(root, 'backend')
    const prefs = fileHermesSessionPrefs(dir)
    expect(existsSync(dir)).toBe(false)
    expect(prefs.lastSession()).toBeUndefined()
    prefs.setLastSession('  ')
    expect(existsSync(dir)).toBe(false)
    prefs.setLastSession('session-123')
    expect(readdirSync(dir)).toEqual(['prefs.json'])
  }))

  test('persists complete replacements across instances', () => withTempDir(dir => {
    const first = fileHermesSessionPrefs(dir, undefined, () => 123)
    const path = join(dir, 'prefs.json')
    first.setLastSession('first')
    const second = fileHermesSessionPrefs(dir)
    expect(second.lastSession()).toBe('first')
    const previous = join(dir, 'previous.json')
    linkSync(path, previous)
    second.setLastSession(' second ')
    first.touch('second')
    expect(fileHermesSessionPrefs(dir).lastSession()).toBe('second')
    expect(JSON.parse(readFileSync(previous, 'utf8'))).toEqual({ lastSession: 'first' })
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ lastSession: 'second', lastUsed: { second: 123 } })
    expect(readdirSync(dir).sort()).toEqual(['prefs.json', 'previous.json'])
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600)
  }))

  test('keeps the 200 newest touches in descending timestamp order', () => withTempDir(dir => {
    // Both stores use the same touch operation. The file makes its MRU state observable.
    let timestamp = 0
    const prefs = fileHermesSessionPrefs(dir, undefined, () => ++timestamp)
    for (let index = 0; index < 201; index++) prefs.touch(`session-${index}`)
    prefs.touch('session-1')
    timestamp = 0
    prefs.touch('backdated')
    const { lastUsed } = JSON.parse(readFileSync(join(dir, 'prefs.json'), 'utf8'))
    expect(Object.entries(lastUsed)).toEqual([
      ['session-1', 202],
      ...Array.from({ length: 199 }, (_, index): [string, number] => [`session-${200 - index}`, 201 - index]),
    ])
  }))

  test('forgets usage and clears the last session when it matches', () => withTempDir(dir => {
    const path = join(dir, 'prefs.json')
    const prefs = fileHermesSessionPrefs(dir, undefined, () => 123)
    prefs.setLastSession('current')
    prefs.touch('current')
    prefs.touch('other')
    prefs.forget('other')
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ lastSession: 'current', lastUsed: { current: 123 } })
    prefs.forget('current')
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({})
  }))

  test('recovers from corrupt JSON on the next write', () => withTempDir(dir => {
    const path = join(dir, 'prefs.json')
    writeFileSync(path, '{broken')
    const prefs = fileHermesSessionPrefs(dir)
    expect(prefs.lastSession()).toBeUndefined()
    expect(readFileSync(path, 'utf8')).toBe('{broken')
    prefs.setLastSession('recovered')
    expect(fileHermesSessionPrefs(dir).lastSession()).toBe('recovered')
  }))

  test('logs a failed replacement and cleans up its temporary file', () => withTempDir(dir => {
    mkdirSync(join(dir, 'prefs.json'))
    const messages: string[] = []
    const prefs = fileHermesSessionPrefs(dir, message => {
      messages.push(message)
      throw new Error('debug failed')
    })
    expect(() => prefs.setLastSession('session-123')).not.toThrow()
    expect(messages).toHaveLength(1)
    expect(messages[0]).toContain('prefs write failed')
    expect(readdirSync(dir)).toEqual(['prefs.json'])
  }))
})

describe('createHermesSessionPrefs', () => {
  test('persists under the trimmed host data directory', () => withTempDir(root => {
    const dir = join(root, 'backend')
    const host = makeHost(root, ` ${dir}\t`)
    const prefs = createHermesSessionPrefs(host, () => 321)
    expect(existsSync(dir)).toBe(false)
    prefs.setLastSession('session-123')
    prefs.touch('session-123')
    expect(createHermesSessionPrefs(host).lastSession()).toBe('session-123')
    expect(JSON.parse(readFileSync(join(dir, 'prefs.json'), 'utf8'))).toEqual({
      lastSession: 'session-123', lastUsed: { 'session-123': 321 },
    })
  }))

  test.each([undefined, '', ' \t '])('keeps preferences in memory with dataDir %j', dataDir => withTempDir(dir => {
    const host = makeHost(dir, dataDir)
    const prefs = createHermesSessionPrefs(host, () => 123)
    prefs.setLastSession('session-123')
    prefs.touch('other')
    prefs.forget('other')
    expect(prefs.lastSession()).toBe('session-123')
    expect(createHermesSessionPrefs(host).lastSession()).toBeUndefined()
    expect(readdirSync(dir)).toEqual([])
  }))
})
