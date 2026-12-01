import { execFile } from 'node:child_process'
import type { ExecFileOptionsWithStringEncoding } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { posix, win32 } from 'node:path'
import type { BackendDetection, BackendHost, BackendLocale } from './contracts/dsh-tui.js'

interface HomeDeps {
  readonly homedir?: () => string
  readonly platform?: NodeJS.Platform
  readonly existsSync?: (path: string) => boolean
  readonly readFileSync?: (path: string, encoding: BufferEncoding) => string
}

export function parseHermesVersion(output: string): string | undefined {
  return /(?<![\w.-])\bv?(\d+\.\d+\.\d+(?:-[\da-z-]+(?:\.[\da-z-]+)*)?(?:\+[\da-z-]+(?:\.[\da-z-]+)*)?)(?![\w+.-])/iu.exec(output)?.[1]
}

export function resolveHermesHome(env: NodeJS.ProcessEnv = process.env, deps: HomeDeps = {}): string {
  const windows = (deps.platform ?? process.platform) === 'win32'
  const { join } = windows ? win32 : posix
  const getHome = deps.homedir ?? homedir
  const explicitHome = env.HERMES_HOME?.trim()
  if (explicitHome) {
    if (explicitHome === '~') return getHome()
    if (/^~[/\\]/u.test(explicitHome)) {
      const rest = windows ? explicitHome.slice(2) : explicitHome.slice(2).replaceAll('\\', '/')
      return join(getHome(), rest)
    }
    return explicitHome
  }

  const suffix = env.HERMES_DATA_DIR_SUFFIX ?? ''
  const defaultHome = windows
    ? join(env.LOCALAPPDATA?.trim() || join(getHome(), 'AppData', 'Local'), `hermes${suffix}`)
    : join(getHome(), `.hermes${suffix}`)

  let profile = env.HERMES_PROFILE?.trim()
  if (!profile) {
    const activeProfile = join(defaultHome, 'active_profile')
    if ((deps.existsSync ?? existsSync)(activeProfile)) {
      try {
        profile = (deps.readFileSync ?? readFileSync)(activeProfile, 'utf8').trim()
      } catch {
        return defaultHome
      }
    }
  }
  if (!profile || profile === 'default' || profile === '.' || profile.includes('..') || /[/\\:\0]/u.test(profile)) {
    return defaultHome
  }
  return join(defaultHome, 'profiles', profile)
}

/** Returns stdout for a successful exit or undefined for a failed command. */
type RunCommand = (
  command: string,
  args: readonly string[],
  options: ExecFileOptionsWithStringEncoding,
) => Promise<string | undefined>

export interface DetectDeps extends HomeDeps {
  readonly runCommand?: RunCommand
  readonly probeVersion?: boolean
}

export interface HermesExecutable {
  readonly path: string
  readonly source: 'env' | 'path'
  readonly version?: string
}

const runCommand: RunCommand = (command, args, options) => new Promise(resolve => {
  try {
    execFile(command, args, options, (error, stdout) => {
      if (error === null) {
        resolve(stdout)
        return
      }
      // `hermes --version` prints the version banner immediately and then runs a
      // synchronous update check (up to 8s). Keep the already-printed version on timeout.
      const killed = (error as NodeJS.ErrnoException & { killed?: boolean; signal?: string })
      if (killed.killed && killed.signal === 'SIGKILL' && parseHermesVersion(stdout) !== undefined) {
        resolve(stdout)
        return
      }
      resolve(undefined)
    })
  } catch {
    resolve(undefined)
  }
})

export async function resolveHermesExecutable(
  env: NodeJS.ProcessEnv = process.env,
  deps: DetectDeps = {},
): Promise<HermesExecutable | undefined> {
  const run = deps.runCommand ?? runCommand
  const windows = (deps.platform ?? process.platform) === 'win32'
  const probeVersion = deps.probeVersion ?? true
  const options = { env, timeout: 12_000, windowsHide: true, encoding: 'utf8', killSignal: 'SIGKILL' } as const
  const probe = async (path: string, source: HermesExecutable['source']): Promise<HermesExecutable | undefined> => {
    const isWinBatch = windows && /\.(?:cmd|bat)$/iu.test(path)
    if (isWinBatch && /["\r\n]/u.test(path)) return undefined
    if (!probeVersion) return { path, source }
    const output = isWinBatch
      ? await run(env.ComSpec?.trim() || 'cmd.exe', ['/d', '/s', '/c', `"${path}" --version`], options)
      : await run(path, ['--version'], options)
    if (output === undefined) return undefined
    const version = parseHermesVersion(output)
    return { path, source, ...(version === undefined ? {} : { version }) }
  }

  const configured = env.HERMES_EXECUTABLE?.trim()
  if (configured) return probe(configured, 'env')

  const output = await run(windows ? 'where' : 'which', windows ? ['hermes'] : ['-a', 'hermes'], options)
  const exists = deps.existsSync ?? existsSync
  const tried = new Set<string>()
  const candidates: string[] = []
  if (output !== undefined) {
    for (const line of output.split(/\r?\n/u)) {
      const candidate = line.trim()
      if (candidate) candidates.push(candidate)
    }
  }
  if (!windows) {
    const home = (deps.homedir ?? homedir)()
    if (home) {
      candidates.push(
        posix.join(home, '.local', 'bin', 'hermes'),
        posix.join(home, '.hermes', 'hermes-agent', '.hermes', 'bin', 'hermes'),
      )
    }
  }
  for (const candidate of candidates) {
    if (tried.has(candidate)) continue
    tried.add(candidate)
    if (!exists(candidate)) continue
    const executable = await probe(candidate, 'path')
    if (executable) return executable
  }
  return undefined
}

const providerKeyNames = [
  'OPENROUTER_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'NOUS_API_KEY',
  'HERMES_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'DEEPSEEK_API_KEY',
  'XAI_API_KEY', 'MISTRAL_API_KEY', 'GROQ_API_KEY', 'TOGETHER_API_KEY', 'FIREWORKS_API_KEY',
] as const

export function detectHermesAuth(
  env: NodeJS.ProcessEnv = process.env,
  deps: DetectDeps = {},
): 'ok' | 'missing' | 'unknown' {
  if (providerKeyNames.some(name => Boolean(env[name]?.trim()))) return 'ok'

  const home = resolveHermesHome(env, deps)
  const { join } = (deps.platform ?? process.platform) === 'win32' ? win32 : posix
  const exists = deps.existsSync ?? existsSync
  if (exists(join(home, 'auth.json')) || exists(join(home, '.env'))) return 'ok'
  if (['config.yaml', 'gateway.sock', 'gateway_state.json'].some(file => exists(join(home, file)))) return 'unknown'
  return 'missing'
}

const hints = {
  en: {
    install: 'Install the hermes CLI and add it to PATH. See https://hermes-agent.nousresearch.com/docs',
    override: 'Set HERMES_EXECUTABLE to a working hermes CLI, or unset it to search PATH.',
    auth: 'Run hermes setup to configure a model provider.',
    error: 'Hermes detection failed. Run hermes --version to check the CLI and verify your Hermes configuration.',
  },
  zh: {
    install: '请安装 hermes CLI 并将其添加到 PATH。参见 https://hermes-agent.nousresearch.com/docs',
    override: '请将 HERMES_EXECUTABLE 指向可用的 hermes CLI，或取消设置以在 PATH 中查找。',
    auth: '请运行 hermes setup 配置模型提供商。',
    error: '检测 Hermes 失败。请运行 hermes --version 检查 CLI，并确认 Hermes 配置。',
  },
} as const

function safeDebug(host: BackendHost, message: string): void {
  try {
    host.debug(message)
  } catch {
    // Host diagnostics are best effort.
  }
}

function safeLocale(host: BackendHost): BackendLocale {
  try {
    return host.locale() === 'zh' ? 'zh' : 'en'
  } catch {
    safeDebug(host, 'Hermes detection could not read the host locale.')
    return 'en'
  }
}

export async function detectHermes(
  host: BackendHost,
  env: NodeJS.ProcessEnv = process.env,
  deps: DetectDeps = {},
): Promise<BackendDetection> {
  let locale: BackendLocale = 'en'
  try {
    locale = safeLocale(host)
    const executable = await resolveHermesExecutable(env, deps)
    if (!executable) {
      const hint = env.HERMES_EXECUTABLE?.trim() ? hints[locale].override : hints[locale].install
      return { installed: false, hint }
    }

    const auth = detectHermesAuth(env, deps)
    const { version } = executable
    return {
      installed: true,
      auth,
      ...(version === undefined ? {} : { version }),
      ...(auth === 'missing' ? { hint: hints[locale].auth } : {}),
    }
  } catch {
    // Probe errors can contain paths, subprocess output, or environment values.
    safeDebug(host, 'Hermes detection failed during an executable or authentication check.')
    return { installed: false, hint: hints[locale].error }
  }
}
