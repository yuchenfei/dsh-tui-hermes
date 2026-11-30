import { randomUUID } from 'node:crypto'
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { BackendHost, BackendSessionPrefs } from './contracts/dsh-tui.js'

export interface HermesPrefsData {
  readonly lastSession?: string
  readonly lastUsed?: Readonly<Record<string, number>>
}

const LAST_USED_LIMIT = 200

export function hermesResumeCommand(sessionId: string): string {
  return `dsh-tui --backend hermes --resume ${sessionId}`
}

function mostRecent(entries: [string, number][]): Record<string, number> {
  return Object.fromEntries(entries.sort((a, b) => b[1] - a[1]).slice(0, LAST_USED_LIMIT))
}

function sessionPrefs(
  read: () => HermesPrefsData,
  save: (data: HermesPrefsData) => void,
  now: () => number,
): BackendSessionPrefs {
  return {
    lastSession: () => read().lastSession,
    setLastSession(sessionId) {
      const lastSession = sessionId.trim()
      if (lastSession !== '') save({ ...read(), lastSession })
    },
    touch(sessionId) {
      const data = read()
      const lastUsed = mostRecent(Object.entries({ ...data.lastUsed, [sessionId]: now() }))
      save({ ...data, lastUsed })
    },
    forget(sessionId) {
      const data = read()
      const lastUsed = { ...data.lastUsed }
      delete lastUsed[sessionId]
      const next: { lastSession?: string; lastUsed?: Record<string, number> } = {}
      if (data.lastSession !== undefined && data.lastSession !== sessionId) next.lastSession = data.lastSession
      if (Object.keys(lastUsed).length > 0) next.lastUsed = lastUsed
      save(next)
    },
  }
}

export function memoryHermesSessionPrefs(initial: HermesPrefsData = {}, now = Date.now): BackendSessionPrefs {
  let data = parsePrefs(initial)
  return sessionPrefs(() => data, next => { data = next }, now)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parsePrefs(value: unknown): HermesPrefsData {
  if (!isRecord(value)) return {}
  const data: { lastSession?: string; lastUsed?: Record<string, number> } = {}
  if (typeof value.lastSession === 'string') {
    const lastSession = value.lastSession.trim()
    if (lastSession !== '') data.lastSession = lastSession
  }
  if (isRecord(value.lastUsed)) {
    const entries = Object.entries(value.lastUsed).filter(
      (entry): entry is [string, number] => typeof entry[1] === 'number' && Number.isFinite(entry[1]),
    )
    if (entries.length > 0) data.lastUsed = mostRecent(entries)
  }
  return data
}

function renameIntoPlace(temporary: string, path: string): void {
  let waitCell: Int32Array | undefined
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(temporary, path)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      // Windows may briefly deny replacing a file another process has open.
      if (process.platform !== 'win32' || attempt >= 7 || (code !== 'EPERM' && code !== 'EBUSY')) throw error
      waitCell ??= new Int32Array(new SharedArrayBuffer(4))
      Atomics.wait(waitCell, 0, 0, 2 ** attempt)
    }
  }
}

function writePrefs(dir: string, path: string, data: HermesPrefsData): void {
  const text = `${JSON.stringify(data, null, 2)}\n`
  mkdirSync(dir, { recursive: true })
  const temporary = join(dir, `prefs.${randomUUID()}.tmp`)
  const fd = openSync(temporary, 'wx', 0o600)
  try {
    try {
      writeFileSync(fd, text, 'utf8')
    } finally {
      closeSync(fd)
    }
    renameIntoPlace(temporary, path)
  } catch (error) {
    try {
      rmSync(temporary, { force: true })
    } catch {
      // Preserve the write error for diagnostics if cleanup also fails.
    }
    throw error
  }
}

export function fileHermesSessionPrefs(
  dir: string,
  debug?: (message: string) => void,
  now = Date.now,
): BackendSessionPrefs {
  const directory = resolve(dir)
  const path = join(directory, 'prefs.json')
  const read = (): HermesPrefsData => {
    try {
      return parsePrefs(JSON.parse(readFileSync(path, 'utf8')))
    } catch {
      return {}
    }
  }
  const save = (data: HermesPrefsData): void => {
    try {
      writePrefs(directory, path, data)
    } catch (error) {
      try {
        debug?.(`hermes: prefs write failed (${error instanceof Error ? error.message : String(error)})`)
      } catch {
        // Debug reporting is best-effort too.
      }
    }
  }
  return sessionPrefs(read, save, now)
}

export function createHermesSessionPrefs(host: BackendHost, now?: () => number): BackendSessionPrefs {
  const dir = host.dataDir?.trim()
  if (!dir) return memoryHermesSessionPrefs({}, now)
  return fileHermesSessionPrefs(dir, message => {
    try {
      host.debug(message)
    } catch {
      // Host diagnostics must not interrupt preference updates.
    }
  }, now)
}
