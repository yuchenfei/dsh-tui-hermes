import { execFile } from 'node:child_process'
import type { BackendHost } from '../contracts/dsh-tui.js'
import { resolveHermesExecutable } from '../detect.js'
import type { DetectDeps, HermesExecutable } from '../detect.js'
import { GatewayAttachError, redactUrl } from './rpc-types.js'
import type { AttachMode, GatewayAttachGrant } from './rpc-types.js'

export interface AttachCommandResult {
  readonly exitCode: number | null
  readonly stdout: string
  readonly stderr: string
  readonly errorCode?: string
  readonly errorMessage?: string
}

export type AttachExec = (
  command: string,
  args: readonly string[],
  options: { readonly env: NodeJS.ProcessEnv; readonly timeoutMs: number },
) => Promise<AttachCommandResult>

export interface AttachHermesOptions {
  readonly mode?: AttachMode
  readonly timeoutSeconds?: number
  readonly env?: NodeJS.ProcessEnv
  readonly host?: BackendHost
  readonly platform?: NodeJS.Platform
  readonly resolveExecutable?: (env: NodeJS.ProcessEnv) => Promise<HermesExecutable | undefined>
  readonly execCommand?: AttachExec
}

function parseObject(stdout: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(stdout)
    return isObject(value) ? value : undefined
  } catch {
    return undefined
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string')
}

function isWebSocketUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const url = URL.parse(value)
  return url?.protocol === 'ws:' || url?.protocol === 'wss:'
}

export function parseAttachGrant(rawStdout: string): GatewayAttachGrant {
  const payload = parseObject(rawStdout)
  const { url, protocol = 'hermes-gateway-v1', protocols, ticket, endpoint, state, client_code_sha } = payload ?? {}
  if (!isWebSocketUrl(url) || typeof protocol !== 'string' ||
      !isStringArray(protocols) || protocols.length === 0 ||
      typeof ticket !== 'string' || ticket.trim() === '' || !isObject(endpoint) ||
      typeof endpoint.profile_id !== 'string' || typeof endpoint.instance_id !== 'string' ||
      (endpoint.capabilities !== undefined && !isStringArray(endpoint.capabilities))) {
    throw new GatewayAttachError('Hermes gateway attach returned an invalid response.', {
      reasonCode: 'invalid_response', recoverable: true,
    })
  }

  const { profile_id, instance_id, capabilities } = endpoint
  return {
    url, protocol, protocols, ticket,
    endpoint: { profile_id, instance_id, ...(capabilities === undefined ? {} : { capabilities }) },
    ...(typeof state === 'string' ? { state } : {}),
    ...(typeof client_code_sha === 'string' ? { client_code_sha } : {}),
  }
}

const nonRecoverableReasons = new Set([
  'invalid_invocation', 'incompatible', 'authorization', 'profile_mismatch',
  'gateway_elevated', 'gateway_other_session', 'not_installed',
])
const nonRecoverableExitCodes = new Set([2, 3, 4])

function diagnosticSecrets(payload: Record<string, unknown>): string[] {
  const { ticket, token, protocols, url } = payload
  const secrets: unknown[] = Array.isArray(protocols) ? [...protocols] : []
  secrets.push(ticket, token)
  const parsedUrl = typeof url === 'string' ? URL.parse(url) : null
  if (parsedUrl) {
    secrets.push(parsedUrl.username, parsedUrl.password)
    for (const value of parsedUrl.searchParams.values()) secrets.push(value)
  }
  return secrets.filter((secret): secret is string => typeof secret === 'string' && secret !== '')
}

function safeDiagnostic(value: unknown, secrets: readonly string[]): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.replace(/\b(?:https?|wss?):\/\/\S+/giu, url => URL.canParse(url) ? redactUrl(url) : '[redacted]')
  // Hermes bootstrap tickets are 32 bytes encoded as 43 base64url characters.
  // Credential assignments can contain quoted strings or a list, so suppress
  // the field when the extent of the credential is ambiguous.
  const credentialAssignment = /(?:^|[^a-z\d])(?:ticket|token|protocols?|sec-websocket-protocol)["']?\s*[:=]/iu
  if (/(?<![\w-])[\w-]{43}(?![\w-])/u.test(text) ||
      /\b(?:hermes-gateway-ticket\.|hermes-gateway-v1\b|bearer\s+)/iu.test(text) ||
      credentialAssignment.test(text) || secrets.some(secret => text.includes(secret))) return undefined
  return text.replace(/[\u0000-\u001f\u007f-\u009f]+/gu, ' ').trim() || undefined
}

function safeVerdictCode(value: unknown, secrets: readonly string[]): string | undefined {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9_-]{0,79}$/u.test(value)) return undefined
  return safeDiagnostic(value, secrets)
}

export function classifyAttachFailure(
  stdout: string,
  _stderr: string,
  exitCode: number | null,
  errorCode?: string,
): GatewayAttachError {
  const verdict = parseObject(stdout) ?? {}
  const secrets = diagnosticSecrets(verdict)
  const { state: rawState, reason_code, message, detail } = verdict
  const state = safeVerdictCode(rawState, secrets)
  const reasonCode = errorCode === 'ENOENT' ? 'not_installed' :
    safeVerdictCode(reason_code, secrets) ?? (errorCode === 'ETIMEDOUT' ? 'deadline' : undefined)
  const recoverable = errorCode !== 'ENOENT' &&
    (exitCode === null || !nonRecoverableExitCodes.has(exitCode)) &&
    (typeof reason_code !== 'string' || !nonRecoverableReasons.has(reason_code))
  const diagnostics = new Set([safeDiagnostic(message, secrets), safeDiagnostic(detail, secrets)])
  diagnostics.delete(undefined)
  const summary = errorCode === 'ENOENT' ? 'Hermes CLI was not found.' :
    errorCode === 'ETIMEDOUT' ? 'Hermes gateway attach timed out.' : 'Hermes gateway attach failed.'

  return new GatewayAttachError([summary, ...diagnostics].join(' '), {
    recoverable,
    ...(exitCode === null ? {} : { exitCode }),
    ...(state === undefined ? {} : { state }),
    ...(reasonCode === undefined ? {} : { reasonCode }),
  })
}

function processErrorCode(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined
  const { code, killed, signal } = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string }
  if (typeof code === 'string') return code
  if (killed && signal === 'SIGKILL') return 'ETIMEDOUT'
  return undefined
}

function execAttach(
  command: string,
  args: readonly string[],
  { env, timeoutMs }: Parameters<AttachExec>[2],
  isWinBatch: boolean,
): Promise<AttachCommandResult> {
  return new Promise(resolve => {
    try {
      // /s strips the outer quote pair. Pass them verbatim so cmd.exe can
      // interpret the inner pair around the executable path.
      const commandArgs = isWinBatch ? ['/d', '/s', '/c', `"${args[3]}"`] : args
      execFile(command, commandArgs, {
        env,
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
        windowsVerbatimArguments: isWinBatch,
        encoding: 'utf8',
        killSignal: 'SIGKILL',
      }, (error, stdout, stderr) => {
        const exitCode = error === null ? 0 : typeof error.code === 'number' ? error.code : null
        const errorCode = processErrorCode(error)
        resolve({ exitCode, stdout, stderr, ...(errorCode === undefined ? {} : { errorCode }) })
      })
    } catch (error) {
      const errorCode = processErrorCode(error)
      resolve({ exitCode: null, stdout: '', stderr: '', ...(errorCode === undefined ? {} : { errorCode }) })
    }
  })
}

function isUnsafeWindowsBatchPath(path: string): boolean {
  // cmd.exe expands percent variables even inside double quotes. Delayed
  // expansion can also interpret exclamation marks in quoted paths.
  return /["\r\n%!\0]/u.test(path)
}

const runWindowsProbe: NonNullable<DetectDeps['runCommand']> = async (command, args, options) => {
  // The resolver probes wrappers using the same ComSpec argv layout as attach.
  const isWinBatch = args[0] === '/d'
  if (isWinBatch) {
    const path = /^"([^"]*)" --version$/u.exec(args[3] ?? '')?.[1]
    if (path === undefined || isUnsafeWindowsBatchPath(path)) return undefined
  }
  const { exitCode, errorCode, stdout } = await execAttach(command, args, {
    env: options.env ?? process.env, timeoutMs: options.timeout ?? 5_000,
  }, isWinBatch)
  return exitCode === 0 && errorCode === undefined ? stdout : undefined
}

function debug(host: BackendHost | undefined, message: string): void {
  try {
    host?.debug(message)
  } catch {
    // Host diagnostics are best effort.
  }
}

export async function attachHermesGateway(options: AttachHermesOptions = {}): Promise<GatewayAttachGrant> {
  const { mode = 'start', timeoutSeconds = 60, env = process.env, host } = options
  const windows = (options.platform ?? process.platform) === 'win32'
  const resolveExecutable = options.resolveExecutable ?? (e => resolveHermesExecutable(e, {
    ...(options.platform === undefined ? {} : { platform: options.platform }),
    ...(windows ? { runCommand: runWindowsProbe } : {}),
    probeVersion: false,
  }))

  let executable: HermesExecutable | undefined
  try {
    executable = await resolveExecutable(env)
  } catch (error) {
    if (error instanceof GatewayAttachError) throw error
    throw classifyAttachFailure('', '', null, processErrorCode(error))
  }
  if (!executable) throw classifyAttachFailure('', '', null, 'ENOENT')

  // Only a number may enter the cmd.exe command string.
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) {
    throw new GatewayAttachError('Hermes gateway attach requires a positive, finite timeout.', {
      reasonCode: 'invalid_invocation', recoverable: false,
    })
  }
  const args = ['gateway', 'attach', '--json',
    ...(mode === 'start' ? ['--start'] : mode === 'recover' ? ['--recover'] : []), '--timeout', String(timeoutSeconds)]
  const { path } = executable
  const isWinBatch = windows && /\.(?:cmd|bat)$/iu.test(path)
  if (isWinBatch && isUnsafeWindowsBatchPath(path)) {
    throw new GatewayAttachError('Hermes gateway attach cannot launch the configured Windows batch path.', {
      reasonCode: 'invalid_invocation', recoverable: false,
    })
  }

  const command = isWinBatch ? env.ComSpec?.trim() || 'cmd.exe' : path
  const commandArgs = isWinBatch ? ['/d', '/s', '/c', `"${path}" ${args.join(' ')}`] : args
  const commandOptions = { env, timeoutMs: (timeoutSeconds + 10) * 1000 }
  const execCommand: AttachExec = options.execCommand ?? ((file, argv, execOptions) =>
    execAttach(file, argv, execOptions, isWinBatch))

  let result: AttachCommandResult
  try {
    result = await execCommand(command, commandArgs, commandOptions)
  } catch (error) {
    if (error instanceof GatewayAttachError) throw error
    throw classifyAttachFailure('', '', null, processErrorCode(error))
  }

  let grant: GatewayAttachGrant
  try {
    if (result.exitCode !== 0 || result.errorCode !== undefined) {
      throw classifyAttachFailure(result.stdout, result.stderr, result.exitCode, result.errorCode)
    }
    grant = parseAttachGrant(result.stdout)
  } catch (error) {
    debug(host, 'Hermes gateway attach failed.')
    throw error
  }

  if (host) {
    const secrets = diagnosticSecrets({ ...grant })
    const url = safeDiagnostic(redactUrl(grant.url), secrets) ?? '[redacted]'
    const profile = safeDiagnostic(grant.endpoint.profile_id, secrets) ?? '[redacted]'
    const instance = safeDiagnostic(grant.endpoint.instance_id, secrets) ?? '[redacted]'
    debug(host, `Hermes gateway attached at ${url} (profile ${profile}, instance ${instance}).`)
  }
  return grant
}
