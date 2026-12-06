/**
 * Collects the allowlisted local shell environment for `session.create`'s
 * `client_env` parameter, matching Hermes Agent's `agent/session_client_env.py`
 * and `tools/code_execution_env.py` contract.
 *
 * Hard invariants:
 * - Zero import-time side effects and pure Node >= 24.9.0 standard APIs.
 * - Never dumps all of `process.env`; enforces Hermes's allowlist, secret
 *   substring blocklist, non-behaviour `HERMES_*` exclusion, and 256-entry /
 *   256 × 1024 character ceiling.
 * - Fails open gracefully when `config.yaml` is missing, unreadable, or
 *   malformed.
 */
import { readFileSync } from 'node:fs'
import { posix, win32 } from 'node:path'
import { resolveHermesHome } from '../detect.js'

/** Hermes behaviour env vars (`agent/session_client_env.py` `BEHAVIOUR_ENV`). */
export const BEHAVIOUR_ENV: ReadonlySet<string> = new Set([
  'HERMES_EPHEMERAL_SYSTEM_PROMPT',
  'HERMES_PREFILL_MESSAGES_FILE',
  'HERMES_INFERENCE_PROVIDER',
  'HERMES_ENABLE_PROJECT_PLUGINS',
])

/** Built-in toolchain env vars (`agent/session_client_env.py` `TOOL_ENV`). */
export const TOOL_ENV: ReadonlySet<string> = new Set([
  'PATH',
  'VIRTUAL_ENV',
  'GOPATH',
  'GOROOT',
  'CARGO_HOME',
  'RUSTUP_HOME',
  'JAVA_HOME',
])

/** Built-in toolchain prefixes (`agent/session_client_env.py` `TOOL_ENV_PREFIXES`). */
export const TOOL_ENV_PREFIXES = ['CONDA_', 'NODE_', 'NVM_', 'PYENV_'] as const

/** Credential name substrings (`tools/code_execution_env.py` `_SECRET_SUBSTRINGS`). */
const SECRET_SUBSTRINGS = [
  'KEY',
  'TOKEN',
  'SECRET',
  'PASSWORD',
  'CREDENTIAL',
  'PASSWD',
  'AUTH',
  'DSN',
  'WEBHOOK',
  'CREDS',
  'BEARER',
  'APIKEY',
  'COOKIE',
] as const

const MAX_CLIENT_ENV_NAMES = 256
const MAX_CLIENT_ENV_CHARS = 256 * 1024

const YAML_NON_STRING_SCALAR = /^(?:null|~|true|false|[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|0x[0-9a-f]+|0o[0-7]+|[+-]?\.(?:inf|nan))$/iu
const YAML_BLOCK_SCALAR_HEADER = /^[|>](?:[+-]?\d*|\d*[+-]?)$/u

export interface ClientEnvDeps {
  readonly homedir?: () => string
  readonly platform?: NodeJS.Platform
  readonly existsSync?: (path: string) => boolean
  readonly readFileSync?: (path: string, encoding: BufferEncoding) => string
}

export interface CollectClientEnvOptions {
  /** Override configured `terminal.client_env_passthrough` names (skips reading `config.yaml`). */
  readonly configuredNames?: readonly string[]
  readonly deps?: ClientEnvDeps
}

/** Mirrors `tools/code_execution_env.py` `is_secret_env_name`. */
export function isSecretEnvName(name: string): boolean {
  const upper = name.toUpperCase()
  return SECRET_SUBSTRINGS.some(sub => upper.includes(sub))
}

function isTruthyEnv(value: string | undefined): boolean {
  if (typeof value !== 'string') return false
  const normalized = value.trim().toLowerCase()
  return normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on'
}

function shouldSkipUserConfig(env: NodeJS.ProcessEnv): boolean {
  return isTruthyEnv(env.HERMES_SAFE_MODE) || isTruthyEnv(env.HERMES_IGNORE_USER_CONFIG)
}

function travelsAsToolEnv(name: string): boolean {
  return !isSecretEnvName(name) && !name.startsWith('HERMES_')
}

/** Strips a YAML `# ...` comment outside quotes (must be at index 0 or preceded by whitespace). */
function stripYamlComment(text: string): string {
  let quote: '"' | "'" | null = null
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!
    if (quote === '"') {
      if (ch === '\\') {
        i += 1
      } else if (ch === '"') {
        quote = null
      }
      continue
    }
    if (quote === "'") {
      if (ch === "'") {
        if (text[i + 1] === "'") {
          i += 1
        } else {
          quote = null
        }
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === '#' && (i === 0 || /\s/u.test(text[i - 1]!))) {
      return text.slice(0, i)
    }
  }
  return text
}

/** Parses a single YAML string scalar; returns `undefined` for non-strings, empty values, or malformed syntax. */
function parseYamlStringScalar(raw: string): string | undefined {
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed.startsWith('#')) return undefined

  if (trimmed.startsWith('"')) {
    let out = ''
    let closed = false
    let endIdx = 1
    for (let i = 1; i < trimmed.length; i += 1) {
      const ch = trimmed[i]!
      if (ch === '\\') {
        if (i + 1 >= trimmed.length) return undefined
        const next = trimmed[i + 1]!
        i += 1
        if (next === 'n') out += '\n'
        else if (next === 'r') out += '\r'
        else if (next === 't') out += '\t'
        else out += next
        continue
      }
      if (ch === '"') {
        closed = true
        endIdx = i + 1
        break
      }
      out += ch
    }
    if (!closed) return undefined
    const trailing = trimmed.slice(endIdx).trim()
    if (trailing !== '' && !trailing.startsWith('#')) return undefined
    const cleaned = out.trim()
    return cleaned !== '' ? cleaned : undefined
  }

  if (trimmed.startsWith("'")) {
    let out = ''
    let closed = false
    let endIdx = 1
    for (let i = 1; i < trimmed.length; i += 1) {
      const ch = trimmed[i]!
      if (ch === "'") {
        if (trimmed[i + 1] === "'") {
          out += "'"
          i += 1
        } else {
          closed = true
          endIdx = i + 1
          break
        }
      } else {
        out += ch
      }
    }
    if (!closed) return undefined
    const trailing = trimmed.slice(endIdx).trim()
    if (trailing !== '' && !trailing.startsWith('#')) return undefined
    const cleaned = out.trim()
    return cleaned !== '' ? cleaned : undefined
  }

  const plain = stripYamlComment(trimmed).trim()
  if (plain === '') return undefined
  if (/^[{[\]&*!|>?:]/u.test(plain)) return undefined
  if (/:(?:\s|$)/u.test(plain)) return undefined
  if (YAML_NON_STRING_SCALAR.test(plain)) return undefined
  return plain
}

/** Finds the index of the closing delimiter matching `openCh` at index 0, or `-1` if incomplete. */
function findMatchingCloser(text: string, openCh: '[' | '{', closeCh: ']' | '}'): number {
  let depth = 0
  let quote: '"' | "'" | null = null
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!
    if (quote === '"') {
      if (ch === '\\') i += 1
      else if (ch === '"') quote = null
      continue
    }
    if (quote === "'") {
      if (ch === "'") {
        if (text[i + 1] === "'") i += 1
        else quote = null
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === openCh) depth += 1
    else if (ch === closeCh) {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

function splitTopLevelCommas(inner: string): string[] {
  const parts: string[] = []
  let start = 0
  let bracketDepth = 0
  let braceDepth = 0
  let quote: '"' | "'" | null = null

  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!
    if (quote === '"') {
      if (ch === '\\') i += 1
      else if (ch === '"') quote = null
      continue
    }
    if (quote === "'") {
      if (ch === "'") {
        if (inner[i + 1] === "'") i += 1
        else quote = null
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === '[') bracketDepth += 1
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1)
    else if (ch === '{') braceDepth += 1
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1)
    else if (ch === ',' && bracketDepth === 0 && braceDepth === 0) {
      parts.push(inner.slice(start, i))
      start = i + 1
    }
  }
  parts.push(inner.slice(start))
  return parts
}

function parseFlowSequence(raw: string): string[] | undefined {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('[')) return undefined
  const closeIdx = findMatchingCloser(trimmed, '[', ']')
  if (closeIdx < 0) return undefined
  const trailing = stripYamlComment(trimmed.slice(closeIdx + 1)).trim()
  if (trailing !== '') return undefined

  const inner = trimmed.slice(1, closeIdx)
  if (inner.trim() === '') return []

  const names: string[] = []
  for (const part of splitTopLevelCommas(inner)) {
    const item = parseYamlStringScalar(part)
    if (item !== undefined) names.push(item)
  }
  return names
}

function parseFlowMappingPassthrough(raw: string): string[] | undefined {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{')) return undefined
  const closeIdx = findMatchingCloser(trimmed, '{', '}')
  if (closeIdx < 0) return undefined
  const trailing = stripYamlComment(trimmed.slice(closeIdx + 1)).trim()
  if (trailing !== '') return undefined

  const inner = trimmed.slice(1, closeIdx)
  for (const entry of splitTopLevelCommas(inner)) {
    const match = /^(?:client_env_passthrough|"client_env_passthrough"|'client_env_passthrough')\s*:(.*)$/u.exec(entry.trim())
    if (!match) continue
    return parseFlowSequence(match[1] ?? '') ?? []
  }
  return []
}

function matchMappingKey(trimmedLine: string): { readonly key: string; readonly valueRaw: string } | undefined {
  const match = /^(?:([A-Za-z0-9_.-]+)|"([^"\\]+)"|'([^']+)')\s*:(?:\s+(.*)|$)/u.exec(trimmedLine)
  if (!match) return undefined
  const key = match[1] ?? match[2] ?? match[3]
  if (key === undefined) return undefined
  return { key, valueRaw: match[4] ?? '' }
}

/**
 * Extracts `terminal.client_env_passthrough` string entries from a Hermes
 * `config.yaml` document without external YAML dependencies. Invalid or
 * unsupported YAML syntax fails open and returns `[]`.
 */
export function parseClientEnvPassthrough(yaml: string): string[] {
  const content = yaml.startsWith('\uFEFF') ? yaml.slice(1) : yaml
  const lines = content.split(/\r?\n/u)

  let inTerminal = false
  let terminalChildIndent = -1
  let listKeyIndent = -1
  let listItemIndent = -1
  let blockScalarIndent = -1
  let flowBuffer: string | undefined
  let result: string[] = []

  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue

    const indent = line.length - line.trimStart().length
    // YAML forbids tab indentation; skip malformed lines safely.
    if (line.slice(0, indent).includes('\t')) continue

    if (blockScalarIndent >= 0) {
      if (indent > blockScalarIndent) continue
      blockScalarIndent = -1
    }

    if (flowBuffer !== undefined) {
      flowBuffer = `${flowBuffer} ${stripYamlComment(line).trim()}`
      if (findMatchingCloser(flowBuffer, '[', ']') >= 0) {
        result = parseFlowSequence(flowBuffer) ?? []
        flowBuffer = undefined
      }
      continue
    }

    if (indent === 0 && (trimmed === '---' || trimmed === '...')) {
      inTerminal = false
      terminalChildIndent = -1
      listKeyIndent = -1
      listItemIndent = -1
      continue
    }

    if (indent === 0) {
      inTerminal = false
      terminalChildIndent = -1
      listKeyIndent = -1
      listItemIndent = -1

      const entry = matchMappingKey(trimmed)
      if (!entry) continue
      const val = stripYamlComment(entry.valueRaw).trim()
      if (YAML_BLOCK_SCALAR_HEADER.test(val)) {
        blockScalarIndent = 0
        if (entry.key === 'terminal') result = []
        continue
      }
      if (entry.key !== 'terminal') continue

      result = []
      if (val === '') {
        inTerminal = true
      } else if (val.startsWith('{')) {
        result = parseFlowMappingPassthrough(val) ?? []
      }
      continue
    }

    if (!inTerminal) continue

    if (terminalChildIndent < 0) {
      terminalChildIndent = indent
    } else if (indent < terminalChildIndent) {
      inTerminal = false
      listKeyIndent = -1
      listItemIndent = -1
      continue
    }

    if (listKeyIndent >= 0) {
      if (indent < listKeyIndent) {
        listKeyIndent = -1
        listItemIndent = -1
      } else if (listItemIndent >= 0 && indent > listItemIndent) {
        // Nested structure inside a sequence item (non-string entry) — ignore.
        continue
      } else {
        const expectedIndentOk = listItemIndent < 0 ? indent >= listKeyIndent : indent === listItemIndent
        const seqMatch = expectedIndentOk ? /^-(?:\s+(.*)|$)/u.exec(trimmed) : null
        if (seqMatch) {
          if (listItemIndent < 0) listItemIndent = indent
          const itemRaw = seqMatch[1] ?? ''
          const itemVal = stripYamlComment(itemRaw).trim()
          if (YAML_BLOCK_SCALAR_HEADER.test(itemVal)) {
            blockScalarIndent = indent
            continue
          }
          const parsed = parseYamlStringScalar(itemRaw)
          if (parsed !== undefined) result.push(parsed)
          continue
        }
        // Non-sequence line at or below the key indent ends the block sequence.
        listKeyIndent = -1
        listItemIndent = -1
      }
    }

    if (indent !== terminalChildIndent) continue

    const entry = matchMappingKey(trimmed)
    if (!entry) continue
    const val = stripYamlComment(entry.valueRaw).trim()
    if (YAML_BLOCK_SCALAR_HEADER.test(val)) {
      blockScalarIndent = indent
      if (entry.key === 'client_env_passthrough') result = []
      continue
    }
    if (entry.key !== 'client_env_passthrough') continue

    result = []
    if (val === '') {
      listKeyIndent = indent
      listItemIndent = -1
    } else if (val.startsWith('[')) {
      if (findMatchingCloser(val, '[', ']') >= 0) {
        result = parseFlowSequence(val) ?? []
      } else {
        flowBuffer = val
      }
    }
  }

  // Unterminated multi-line flow sequence fails open safely.
  if (flowBuffer !== undefined) return []
  return result
}

/**
 * Reads `terminal.client_env_passthrough` from the active Hermes profile's
 * `config.yaml`, respecting `HERMES_HOME`, `HERMES_PROFILE`, and
 * `active_profile`. Fails open to `[]` on any read or parse issue.
 */
export function readConfiguredClientEnvPassthrough(
  env: NodeJS.ProcessEnv = process.env,
  deps: ClientEnvDeps = {},
): string[] {
  if (shouldSkipUserConfig(env)) return []
  try {
    const home = resolveHermesHome(env, deps)
    const { join } = (deps.platform ?? process.platform) === 'win32' ? win32 : posix
    const read = deps.readFileSync ?? readFileSync
    const raw = read(join(home, 'config.yaml'), 'utf8')
    return parseClientEnvPassthrough(raw)
  } catch {
    return []
  }
}

/**
 * Collects the filtered `client_env` map for `session.create`.
 *
 * Keeps:
 * - `BEHAVIOUR_ENV` exact names
 * - Non-secret, non-`HERMES_*` names in `TOOL_ENV`, `terminal.client_env_passthrough`,
 *   or matching `TOOL_ENV_PREFIXES`
 *
 * Enforces Hermes's 256-entry and 256 × 1024 character limits so `session.create`
 * is never rejected for oversized environments.
 */
export function collectClientEnv(
  env: NodeJS.ProcessEnv = process.env,
  options: CollectClientEnvOptions = {},
): Record<string, string> {
  // Like Windows os.environ, the last string value for an uppercase name wins.
  const normalizedEnv = (options.deps?.platform ?? process.platform) === 'win32'
    ? Object.fromEntries(Object.entries(env)
      .filter(([, value]) => typeof value === 'string')
      .map(([name, value]) => [name.toUpperCase(), value]))
    : env
  const configured = options.configuredNames !== undefined
    ? options.configuredNames.map(name => name.trim()).filter(Boolean)
    : readConfiguredClientEnvPassthrough(normalizedEnv, options.deps)
  const explicitToolNames = new Set<string>([...TOOL_ENV, ...configured])

  const explicitMatches: Array<readonly [string, string]> = []
  const prefixMatches: Array<readonly [string, string]> = []

  for (const [name, value] of Object.entries(normalizedEnv)) {
    if (name === '' || typeof value !== 'string') continue
    if (BEHAVIOUR_ENV.has(name)) {
      explicitMatches.push([name, value])
      continue
    }
    if (!travelsAsToolEnv(name)) continue
    if (explicitToolNames.has(name)) {
      explicitMatches.push([name, value])
    } else if (TOOL_ENV_PREFIXES.some(prefix => name.startsWith(prefix))) {
      prefixMatches.push([name, value])
    }
  }

  explicitMatches.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  prefixMatches.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))

  const selected: Array<readonly [string, string]> = []
  let totalChars = 0
  for (const entry of [...explicitMatches, ...prefixMatches]) {
    if (selected.length >= MAX_CLIENT_ENV_NAMES) break
    const entryChars = entry[0].length + entry[1].length
    if (totalChars + entryChars > MAX_CLIENT_ENV_CHARS) continue
    selected.push(entry)
    totalChars += entryChars
  }

  selected.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return Object.fromEntries(selected)
}
