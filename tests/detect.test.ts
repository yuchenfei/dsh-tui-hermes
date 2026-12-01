import { describe, expect, test } from 'bun:test'
import type { BackendHost } from '../src/contracts/dsh-tui.js'
import { detectHermes, detectHermesAuth, parseHermesVersion, resolveHermesExecutable, resolveHermesHome } from '../src/detect.js'
import type { DetectDeps } from '../src/detect.js'

describe('parseHermesVersion', () => {
  test.each([
    ['Hermes Agent v0.23.4 (2026.9.24) · stable · local 8fc037444731', '0.23.4'],
    ['v0.23.4', '0.23.4'],
    ['0.23.4', '0.23.4'],
    ['hermes 0.23.4-rc.1', '0.23.4-rc.1'],
    ['Hermes Agent v0.23.4-rc.1+local.2', '0.23.4-rc.1+local.2'],
    ['hermes v0.23.4-rc-', '0.23.4-rc-'],
    ['', undefined],
    ['unknown version 0.23', undefined],
    ['10.0.0.1', undefined],
    ['Listening on 127.0.0.1 — Hermes Agent v0.23.4', '0.23.4'],
  ])('parses %j', (output, version) => {
    expect(parseHermesVersion(output)).toBe(version)
  })
})

const homeDeps = { homedir: () => '/home/test', platform: 'linux' as const, existsSync: () => false }

describe('resolveHermesHome', () => {
  test.each([
    [' /opt/hermes ', '/opt/hermes'],
    ['~/work', '/home/test/work'],
    ['~\\work', '/home/test/work'],
    ['~\\team\\work', '/home/test/team/work'],
    ['~', '/home/test'],
  ])('expands the explicit home %j', (home, expected) => {
    expect(resolveHermesHome({ HERMES_HOME: home, HERMES_PROFILE: 'ignored' }, homeDeps)).toBe(expected)
  })

  test('uses the default home', () => {
    expect(resolveHermesHome({}, homeDeps)).toBe('/home/test/.hermes')
  })

  test('applies the data directory suffix to the profile root', () => {
    expect(resolveHermesHome({ HERMES_DATA_DIR_SUFFIX: '-test', HERMES_PROFILE: ' work ' }, homeDeps))
      .toBe('/home/test/.hermes-test/profiles/work')
  })

  test('uses Local AppData on Windows', () => {
    const windowsDeps = { ...homeDeps, platform: 'win32' as const, homedir: () => 'C:\\Users\\test' }
    expect(resolveHermesHome({ LOCALAPPDATA: ' D:\\appdata ', HERMES_DATA_DIR_SUFFIX: '-test' }, windowsDeps))
      .toBe('D:\\appdata\\hermes-test')
    expect(resolveHermesHome({}, windowsDeps)).toBe('C:\\Users\\test\\AppData\\Local\\hermes')
  })

  test('uses the active profile file when no profile is specified', () => {
    const deps = {
      ...homeDeps,
      existsSync: (path: string) => path === '/home/test/.hermes/active_profile',
      readFileSync: (path: string, encoding: BufferEncoding) => {
        expect(path).toBe('/home/test/.hermes/active_profile')
        expect(encoding).toBe('utf8')
        return ' work\n'
      },
    }
    expect(resolveHermesHome({}, deps)).toBe('/home/test/.hermes/profiles/work')
  })

  test.each(['default', '../escape', 'team/ops', 'team\\ops', '..', '.', 'C:relative'])(
    'uses the default home for explicit profile %j', (profile) => {
      expect(resolveHermesHome({ HERMES_PROFILE: profile }, {
        ...homeDeps,
        existsSync: () => true,
        readFileSync: () => 'work',
      })).toBe('/home/test/.hermes')
    },
  )

  test('rejects a traversal from the active profile file', () => {
    expect(resolveHermesHome({}, {
      ...homeDeps,
      existsSync: () => true,
      readFileSync: () => '..\\escape',
    })).toBe('/home/test/.hermes')
  })

  test('ignores active profile read errors', () => {
    expect(resolveHermesHome({}, {
      ...homeDeps,
      existsSync: () => true,
      readFileSync: () => { throw new Error('unreadable') },
    })).toBe('/home/test/.hermes')
  })
})

describe('resolveHermesExecutable', () => {
  test('runs the explicit executable with the version flag', async () => {
    const result = await resolveHermesExecutable({ ...process.env, HERMES_EXECUTABLE: ` ${process.execPath} ` })
    expect(result).toEqual({ path: process.execPath, source: 'env', version: Bun.version })
  })

  test('returns undefined for an invalid executable path', async () => {
    expect(await resolveHermesExecutable({ HERMES_EXECUTABLE: 'hermes\0invalid' })).toBeUndefined()
  })

  test('accepts a working executable with unparseable output', async () => {
    expect(await resolveHermesExecutable({ HERMES_EXECUTABLE: 'hermes-test' }, {
      runCommand: async () => 'development build',
    })).toEqual({ path: 'hermes-test', source: 'env' })
  })

  test('stops when the explicit executable fails', async () => {
    const commands: string[] = []
    const runCommand: NonNullable<DetectDeps['runCommand']> = async (command) => {
      commands.push(command)
      return undefined
    }
    expect(await resolveHermesExecutable({ HERMES_EXECUTABLE: '/broken/hermes' }, { runCommand })).toBeUndefined()
    expect(commands).toEqual(['/broken/hermes'])
  })

  test('tries existing PATH candidates in discovery order', async () => {
    const commands: [string, readonly string[]][] = []
    const env = { PATH: '/stale:/dead:/working' }
    const runCommand: NonNullable<DetectDeps['runCommand']> = async (command, args, options) => {
      commands.push([command, args])
      expect(options).toMatchObject({ env, timeout: 12_000, windowsHide: true })
      if (command === 'which') return '/stale/hermes\n/dead/hermes\n/working/hermes\n'
      if (command === '/working/hermes') return 'Hermes Agent v0.23.4'
      return undefined
    }
    const result = await resolveHermesExecutable(env, {
      ...homeDeps,
      runCommand,
      existsSync: path => path !== '/stale/hermes',
    })
    expect(result).toEqual({ path: '/working/hermes', source: 'path', version: '0.23.4' })
    expect(commands).toEqual([
      ['which', ['-a', 'hermes']],
      ['/dead/hermes', ['--version']],
      ['/working/hermes', ['--version']],
    ])
  })

  test('uses where on Windows', async () => {
    const result = await resolveHermesExecutable({}, {
      platform: 'win32',
      existsSync: () => true,
      runCommand: async (command, args) => {
        if (command === 'where') {
          expect(args).toEqual(['hermes'])
          return 'C:\\tools\\hermes.exe\r\n'
        }
        expect(command).toBe('C:\\tools\\hermes.exe')
        return 'hermes 0.23.4-rc.1'
      },
    })
    expect(result).toEqual({ path: 'C:\\tools\\hermes.exe', source: 'path', version: '0.23.4-rc.1' })
  })

  test('executes Windows .cmd/.bat shims via ComSpec and rejects quoted paths', async () => {
    const calls: [string, readonly string[]][] = []
    const result = await resolveHermesExecutable({ ComSpec: 'C:\\Windows\\System32\\cmd.exe' }, {
      platform: 'win32',
      existsSync: () => true,
      runCommand: async (command, args) => {
        calls.push([command, args])
        if (command === 'where') return 'C:\\Program Files\\Hermes\\hermes.cmd\r\n'
        return 'Hermes Agent v0.23.4'
      },
    })
    expect(result).toEqual({ path: 'C:\\Program Files\\Hermes\\hermes.cmd', source: 'path', version: '0.23.4' })
    expect(calls).toEqual([
      ['where', ['hermes']],
      ['C:\\Windows\\System32\\cmd.exe', ['/d', '/s', '/c', '"C:\\Program Files\\Hermes\\hermes.cmd" --version']],
    ])

    let invoked = false
    expect(await resolveHermesExecutable({ HERMES_EXECUTABLE: 'C:\\bad"quote\\hermes.cmd' }, {
      platform: 'win32',
      runCommand: async () => { invoked = true; return '0.23.4' },
    })).toBeUndefined()
    expect(invoked).toBe(false)
  })

  test('returns undefined when discovery finds no executable', async () => {
    expect(await resolveHermesExecutable({}, {
      ...homeDeps,
      runCommand: async () => undefined,
    })).toBeUndefined()
  })

  test('skips --version probe when probeVersion is false', async () => {
    const calls: [string, readonly string[]][] = []
    const result = await resolveHermesExecutable({}, {
      ...homeDeps,
      existsSync: path => path === '/usr/local/bin/hermes',
      runCommand: async (command, args) => {
        calls.push([command, args])
        if (command === 'which') return '/usr/local/bin/hermes\n'
        throw new Error('unexpected --version probe')
      },
      probeVersion: false,
    })
    expect(result).toEqual({ path: '/usr/local/bin/hermes', source: 'path' })
    expect(calls).toEqual([['which', ['-a', 'hermes']]])
  })

  test('falls back to well-known POSIX install paths when which finds nothing', async () => {
    const result = await resolveHermesExecutable({}, {
      ...homeDeps,
      homedir: () => '/Users/alice',
      existsSync: path => path === '/Users/alice/.local/bin/hermes',
      runCommand: async (command) => {
        if (command === 'which') return undefined
        return 'Hermes Agent v0.23.4'
      },
    })
    expect(result).toEqual({
      path: '/Users/alice/.local/bin/hermes',
      source: 'path',
      version: '0.23.4',
    })
  })
})

describe('detectHermesAuth', () => {
  test.each([
    'OPENROUTER_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'NOUS_API_KEY',
    'HERMES_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'DEEPSEEK_API_KEY',
    'XAI_API_KEY', 'MISTRAL_API_KEY', 'GROQ_API_KEY', 'TOGETHER_API_KEY', 'FIREWORKS_API_KEY',
  ])('recognizes %s without probing files', (name) => {
    expect(detectHermesAuth({ [name]: 'placeholder' }, {
      ...homeDeps,
      existsSync: () => { throw new Error('unexpected filesystem probe') },
    })).toBe('ok')
  })

  test.each([
    ['auth.json', 'ok'],
    ['.env', 'ok'],
    ['config.yaml', 'unknown'],
    ['gateway.sock', 'unknown'],
    ['gateway_state.json', 'unknown'],
  ] as const)('classifies %s based on existence alone', (file, state) => {
    expect(detectHermesAuth({ HERMES_PROFILE: 'work' }, {
      ...homeDeps,
      existsSync: path => path === `/home/test/.hermes/profiles/work/${file}`,
      readFileSync: () => { throw new Error('unexpected file read') },
    })).toBe(state)
  })

  test('reports missing auth for an empty home with no nonblank key', () => {
    expect(detectHermesAuth({ OPENAI_API_KEY: ' ', NOUS_API_KEY: '' }, homeDeps)).toBe('missing')
  })
})

function makeHost(overrides: Partial<BackendHost> = {}): BackendHost {
  return { cwd: '/work', locale: () => 'en', debug: () => {}, warn: () => {}, ...overrides }
}

const workingDeps = { ...homeDeps, runCommand: async () => 'Hermes Agent v0.23.4' }
const missingDeps = { ...homeDeps, runCommand: async () => undefined }

describe('detectHermes', () => {
  test('reports installation, version, and offline auth', async () => {
    expect(await detectHermes(makeHost(), { HERMES_EXECUTABLE: 'hermes', OPENAI_API_KEY: 'placeholder' }, workingDeps))
      .toEqual({ installed: true, auth: 'ok', version: '0.23.4' })
  })

  test('gives an auth setup hint when auth is missing', async () => {
    const result = await detectHermes(makeHost(), { HERMES_EXECUTABLE: 'hermes' }, workingDeps)
    expect(result).toMatchObject({ installed: true, auth: 'missing', version: '0.23.4' })
    expect(result.hint).toContain('hermes setup')
  })

  test('leaves the hint absent for unknown auth', async () => {
    const result = await detectHermes(makeHost(), { HERMES_EXECUTABLE: 'hermes' }, {
      ...workingDeps,
      existsSync: path => path.endsWith('/gateway.sock'),
    })
    expect(result).toEqual({ installed: true, auth: 'unknown', version: '0.23.4' })
  })

  test.each([['en', 'Install'], ['zh', '安装']] as const)('shows the install hint in %s', async (locale, text) => {
    const result = await detectHermes(makeHost({ locale: () => locale }), {}, missingDeps)
    expect(result.installed).toBe(false)
    expect(result.hint).toContain(text)
    expect(result.hint).toContain('https://hermes-agent.nousresearch.com/docs')
  })

  test('points to the override variable without echoing its value', async () => {
    const override = '/private/override/hermes'
    const result = await detectHermes(makeHost(), { HERMES_EXECUTABLE: override }, missingDeps)
    expect(result.installed).toBe(false)
    expect(result.hint).toContain('HERMES_EXECUTABLE')
    expect(result.hint).toContain('hermes')
    expect(result.hint).not.toContain(override)
  })

  test('uses English when the locale hook throws', async () => {
    const result = await detectHermes(makeHost({ locale: () => { throw new Error('locale unavailable') } }), {}, missingDeps)
    expect(result).toMatchObject({ installed: false })
    expect(result.hint).toContain('Install')
  })

  test('returns a sanitized failure when a dependency throws', async () => {
    const privateDetail = 'private error detail'
    const messages: string[] = []
    const result = await detectHermes(makeHost({ debug: message => messages.push(message) }), { HERMES_EXECUTABLE: 'hermes' }, {
      ...workingDeps,
      existsSync: () => { throw new Error(privateDetail) },
    })
    expect(result.installed).toBe(false)
    expect(typeof result.hint).toBe('string')
    expect(messages).toHaveLength(1)
    expect(messages[0]).not.toContain(privateDetail)
    expect(result.hint).not.toContain(privateDetail)
  })

  test('still resolves when debug itself throws', async () => {
    const result = await detectHermes(makeHost({ debug: () => { throw new Error('debug unavailable') } }), {}, {
      runCommand: async () => { throw new Error('probe unavailable') },
    })
    expect(result).toMatchObject({ installed: false, hint: expect.any(String) })
  })
})
