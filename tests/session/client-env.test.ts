import { describe, expect, test } from 'bun:test'
import {
  BEHAVIOUR_ENV,
  TOOL_ENV,
  collectClientEnv,
  isSecretEnvName,
  parseClientEnvPassthrough,
  readConfiguredClientEnvPassthrough,
} from '../../src/session/client-env.js'

const linuxDeps = {
  homedir: () => '/home/tester',
  platform: 'linux' as const,
  existsSync: () => false,
}

describe('parseClientEnvPassthrough', () => {
  test('parses standard indented block sequence with Rex variables', () => {
    const yaml = [
      'model:',
      '  default: claude-sonnet-4',
      'terminal:',
      '  backend: local',
      '  client_env_passthrough:',
      '    - REX_SESSION',
      '    - REX_BLOCK',
      '    - REX_SERVER',
      '    - REX_BIN_DIR',
      'gateway:',
      '  service_install_choice: install',
    ].join('\n')

    expect(parseClientEnvPassthrough(yaml)).toEqual([
      'REX_SESSION',
      'REX_BLOCK',
      'REX_SERVER',
      'REX_BIN_DIR',
    ])
  })

  test('parses PyYAML same-indent block sequence under client_env_passthrough', () => {
    const yaml = [
      'terminal:',
      '  client_env_passthrough:',
      '  - REX_SESSION',
      '  - REX_BLOCK',
      '  backend: local',
    ].join('\n')

    expect(parseClientEnvPassthrough(yaml)).toEqual(['REX_SESSION', 'REX_BLOCK'])
  })

  test('parses single-line and multi-line flow sequences with comments and quotes', () => {
    const singleLine = [
      'terminal:',
      '  client_env_passthrough: [REX_SESSION, "REX_BLOCK", \'REX_SERVER\'] # rex vars',
    ].join('\n')
    expect(parseClientEnvPassthrough(singleLine)).toEqual([
      'REX_SESSION',
      'REX_BLOCK',
      'REX_SERVER',
    ])

    const multiLine = [
      'terminal:',
      '  client_env_passthrough: [',
      '    REX_SESSION, # active session',
      '    "REX_BLOCK",',
      "    'REX_BIN_DIR',",
      '  ]',
    ].join('\n')
    expect(parseClientEnvPassthrough(multiLine)).toEqual([
      'REX_SESSION',
      'REX_BLOCK',
      'REX_BIN_DIR',
    ])
  })

  test('parses inline flow mapping on terminal key', () => {
    const yaml = 'terminal: { backend: local, client_env_passthrough: [REX_SESSION, "REX_SERVER"] }\n'
    expect(parseClientEnvPassthrough(yaml)).toEqual(['REX_SESSION', 'REX_SERVER'])
  })

  test('handles inline comments, blank lines, BOM, CRLF, and trimmed quotes', () => {
    const yaml = '\uFEFFterminal: # terminal settings\r\n'
      + '\r\n'
      + '  # allowlisted vars\r\n'
      + '  client_env_passthrough: # passthrough list\r\n'
      + '    - REX_SESSION # pane session\r\n'
      + '    - "  REX_BLOCK  " # padded\r\n'
      + "    - 'REX_SERVER'\r\n"
      + '    - "   "\r\n'

    expect(parseClientEnvPassthrough(yaml)).toEqual(['REX_SESSION', 'REX_BLOCK', 'REX_SERVER'])
  })

  test('ignores nested client_env_passthrough under other sections or sub-mappings and block scalars', () => {
    const yaml = [
      'other:',
      '  terminal:',
      '    client_env_passthrough:',
      '      - WRONG_TOP_LEVEL',
      'system_prompt: |',
      '  terminal:',
      '    client_env_passthrough:',
      '      - WRONG_IN_PROMPT',
      'terminal:',
      '  init_script: |',
      '    client_env_passthrough:',
      '      - WRONG_IN_TERMINAL_SCALAR',
      '  docker:',
      '    client_env_passthrough:',
      '      - WRONG_NESTED',
      '  client_env_passthrough:',
      '    - REX_SESSION',
    ].join('\n')

    expect(parseClientEnvPassthrough(yaml)).toEqual(['REX_SESSION'])
  })

  test('skips non-string items and handles empty or null definitions safely', () => {
    const nonStrings = [
      'terminal:',
      '  client_env_passthrough:',
      '    - REX_SESSION',
      '    - 123',
      '    - true',
      '    - false',
      '    - null',
      '    - ~',
      '    - { nested: true }',
      '    - key: value',
      '    - REX_BLOCK',
    ].join('\n')
    expect(parseClientEnvPassthrough(nonStrings)).toEqual(['REX_SESSION', 'REX_BLOCK'])

    expect(parseClientEnvPassthrough('terminal:\n  client_env_passthrough: []\n')).toEqual([])
    expect(parseClientEnvPassthrough('terminal:\n  client_env_passthrough: null\n')).toEqual([])
    expect(parseClientEnvPassthrough('terminal:\n  client_env_passthrough:\n  backend: local\n')).toEqual([])
  })

  test.each([
    '',
    '- top-level-list\n- item',
    'terminal: [not, a, mapping]',
    'terminal:\n  client_env_passthrough: [REX_SESSION, UNTERMINATED',
    'terminal:\n  client_env_passthrough:\n    - "unterminated quote\n',
    '{{{broken: yaml:::]]]',
  ])('fails open to [] on malformed or non-mapping YAML %j', (badYaml) => {
    expect(parseClientEnvPassthrough(badYaml)).toEqual([])
  })
})

describe('isSecretEnvName', () => {
  test.each([
    'OPENAI_API_KEY',
    'NODE_AUTH_TOKEN',
    'MY_SECRET_VALUE',
    'DB_PASSWORD',
    'GOOGLE_APPLICATION_CREDENTIALS',
    'SMTP_PASSWD',
    'BASIC_AUTH_HEADER',
    'SENTRY_DSN',
    'SLACK_WEBHOOK_URL',
    'AWS_CREDS',
    'BEARER_HEADER',
    'SERVICE_APIKEY',
    'SESSION_COOKIE',
    'lowercase_token_name',
  ])('blocks secret-like name %s', (name) => {
    expect(isSecretEnvName(name)).toBe(true)
  })

  test.each([
    'PATH',
    'REX_SESSION',
    'REX_BLOCK',
    'REX_SERVER',
    'REX_BIN_DIR',
    'BYPASS_CACHE',
    'COMPASS_DIR',
    'NVM_DIR',
  ])('allows non-secret name %s', (name) => {
    expect(isSecretEnvName(name)).toBe(false)
  })
})

describe('collectClientEnv', () => {
  test('collects built-in BEHAVIOUR_ENV, TOOL_ENV, and TOOL_ENV_PREFIXES while excluding unallowlisted vars', () => {
    const env: NodeJS.ProcessEnv = {
      // BEHAVIOUR_ENV
      HERMES_EPHEMERAL_SYSTEM_PROMPT: 'be concise',
      HERMES_PREFILL_MESSAGES_FILE: '/tmp/prefill.json',
      HERMES_INFERENCE_PROVIDER: 'anthropic',
      HERMES_ENABLE_PROJECT_PLUGINS: '1',
      // TOOL_ENV
      PATH: '/usr/local/bin:/usr/bin',
      VIRTUAL_ENV: '/proj/.venv',
      GOPATH: '/home/tester/go',
      GOROOT: '/usr/local/go',
      CARGO_HOME: '/home/tester/.cargo',
      RUSTUP_HOME: '/home/tester/.rustup',
      JAVA_HOME: '/usr/lib/jvm/java-21',
      // TOOL_ENV_PREFIXES
      CONDA_DEFAULT_ENV: 'ml',
      NODE_ENV: 'development',
      NVM_DIR: '/home/tester/.nvm',
      PYENV_VERSION: '3.12.4',
      // Excluded unallowlisted shell vars
      HOME: '/home/tester',
      USER: 'tester',
      SHELL: '/bin/zsh',
      REX_SESSION: 'sess-1',
      // Excluded non-behaviour HERMES_* vars
      HERMES_HOME: '/home/tester/.hermes',
      HERMES_PROFILE: 'work',
      HERMES_BASE_URL: 'https://example.invalid',
      // Undefined entry must be ignored
      UNSET_VAR: undefined,
    }

    const collected = collectClientEnv(env, { configuredNames: [] })
    expect(Object.keys(collected).sort()).toEqual([
      ...BEHAVIOUR_ENV,
      ...TOOL_ENV,
      'CONDA_DEFAULT_ENV',
      'NODE_ENV',
      'NVM_DIR',
      'PYENV_VERSION',
    ].sort())
    expect(collected.HOME).toBeUndefined()
    expect(collected.REX_SESSION).toBeUndefined()
    expect(collected.HERMES_HOME).toBeUndefined()
    expect(collected.HERMES_BASE_URL).toBeUndefined()
  })

  test('includes terminal.client_env_passthrough variables and still blocks secrets and non-behaviour HERMES_*', () => {
    const configYaml = [
      'terminal:',
      '  client_env_passthrough:',
      '    - REX_SESSION',
      '    - REX_BLOCK',
      '    - REX_SERVER',
      '    - REX_BIN_DIR',
      '    - REX_TOKEN',
      '    - MY_API_KEY',
      '    - HERMES_KANBAN_DB',
      '    - BYPASS_CACHE',
    ].join('\n')

    const deps = {
      ...linuxDeps,
      readFileSync: (path: string) => {
        expect(path).toBe('/home/tester/.hermes/config.yaml')
        return configYaml
      },
    }

    const env: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      NODE_OPTIONS: '--max-old-space-size=4096',
      NODE_AUTH_TOKEN: 'npm_secret_token',
      REX_SESSION: 'rex-s1',
      REX_BLOCK: 'rex-b2',
      REX_SERVER: 'unix:///tmp/rex.sock',
      REX_BIN_DIR: '/opt/rex/bin',
      REX_TOKEN: 'secret-rex-token',
      MY_API_KEY: 'sk-secret',
      HERMES_KANBAN_DB: '/tmp/kanban.db',
      BYPASS_CACHE: '1',
      UNRELATED: 'nope',
    }

    expect(collectClientEnv(env, { deps })).toEqual({
      BYPASS_CACHE: '1',
      NODE_OPTIONS: '--max-old-space-size=4096',
      PATH: '/usr/bin',
      REX_BIN_DIR: '/opt/rex/bin',
      REX_BLOCK: 'rex-b2',
      REX_SERVER: 'unix:///tmp/rex.sock',
      REX_SESSION: 'rex-s1',
    })
  })

  test('normalizes Windows environment names before matching tool names and prefixes', () => {
    expect(collectClientEnv({
      Path: 'C:\\Tools',
      rex_session: 'rex-s1',
      node_env: 'production',
      node_auth_token: 'secret-token',
      ReX_SeCrEt: 'secret-value',
    }, {
      deps: { platform: 'win32' },
      configuredNames: ['REX_SESSION', 'REX_SECRET'],
    })).toEqual({
      PATH: 'C:\\Tools',
      REX_SESSION: 'rex-s1',
      NODE_ENV: 'production',
    })
  })

  test('deduplicates Windows aliases before applying the character limit', () => {
    const path = 'x'.repeat(256 * 1024 - 'PATH'.length - 'REX_SESSION'.length - 'rex-s1'.length)
    expect(collectClientEnv({
      PATH: 'old-path',
      Path: path,
      rex_session: 'old-session',
      REX_SESSION: 'rex-s1',
    }, {
      deps: { platform: 'win32' },
      configuredNames: ['REX_SESSION'],
    })).toEqual({ PATH: path, REX_SESSION: 'rex-s1' })
  })

  test('matches POSIX names case-sensitively and preserves an allowlisted __proto__ key', () => {
    const collected = collectClientEnv({
      Path: 'ignored',
      rex_session: 'ignored',
      node_env: 'ignored',
      PATH: '/usr/bin',
      ['__proto__']: 'tool-value',
    }, {
      deps: { platform: 'linux' },
      configuredNames: ['REX_SESSION', '__proto__'],
    })
    expect(collected).toEqual({ PATH: '/usr/bin', ['__proto__']: 'tool-value' })
    expect(Object.hasOwn(collected, '__proto__')).toBe(true)
  })

  test('resolves HERMES_HOME, HERMES_PROFILE, active_profile, and Windows paths for config.yaml', () => {
    const readPaths: string[] = []
    const makeDeps = (files: Record<string, string>, platform: NodeJS.Platform = 'linux') => ({
      homedir: () => (platform === 'win32' ? 'C:\\Users\\tester' : '/home/tester'),
      platform,
      existsSync: (p: string) => p in files,
      readFileSync: (p: string) => {
        readPaths.push(p)
        if (!(p in files)) throw new Error(`ENOENT: ${p}`)
        return files[p]!
      },
    })

    // 1. Explicit HERMES_HOME with tilde
    expect(readConfiguredClientEnvPassthrough(
      { HERMES_HOME: '~/custom-hermes' },
      makeDeps({ '/home/tester/custom-hermes/config.yaml': 'terminal:\n  client_env_passthrough: [REX_SESSION]\n' }),
    )).toEqual(['REX_SESSION'])

    // 2. Named profile via active_profile
    expect(readConfiguredClientEnvPassthrough(
      {},
      makeDeps({
        '/home/tester/.hermes/active_profile': 'work\n',
        '/home/tester/.hermes/profiles/work/config.yaml': 'terminal:\n  client_env_passthrough:\n    - REX_BLOCK\n',
      }),
    )).toEqual(['REX_BLOCK'])

    // 3. Windows path join
    expect(readConfiguredClientEnvPassthrough(
      { LOCALAPPDATA: 'D:\\AppData' },
      makeDeps(
        { 'D:\\AppData\\hermes\\config.yaml': 'terminal:\n  client_env_passthrough: [REX_SERVER]\n' },
        'win32',
      ),
    )).toEqual(['REX_SERVER'])

    expect(readPaths).toContain('/home/tester/custom-hermes/config.yaml')
    expect(readPaths).toContain('/home/tester/.hermes/profiles/work/config.yaml')
    expect(readPaths).toContain('D:\\AppData\\hermes\\config.yaml')
  })

  test('fails open gracefully when config.yaml is missing, unreadable, or bypass flags are active', () => {
    const missingDeps = {
      ...linuxDeps,
      readFileSync: () => {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      },
    }

    expect(collectClientEnv({ PATH: '/usr/bin', REX_SESSION: 's1' }, { deps: missingDeps })).toEqual({
      PATH: '/usr/bin',
    })

    let readCalled = false
    const spyDeps = {
      ...linuxDeps,
      readFileSync: () => {
        readCalled = true
        return 'terminal:\n  client_env_passthrough: [REX_SESSION]\n'
      },
    }
    expect(collectClientEnv(
      { PATH: '/usr/bin', REX_SESSION: 's1', HERMES_SAFE_MODE: '1' },
      { deps: spyDeps },
    )).toEqual({ PATH: '/usr/bin' })
    expect(readCalled).toBe(false)

    expect(collectClientEnv(
      { PATH: '/usr/bin', REX_SESSION: 's1', HERMES_IGNORE_USER_CONFIG: 'true' },
      { deps: spyDeps },
    )).toEqual({ PATH: '/usr/bin' })
    expect(readCalled).toBe(false)
  })

  test('preserves empty string values and enforces Hermes entry and character limits', () => {
    expect(collectClientEnv({ PATH: '', REX_SESSION: '' }, { configuredNames: ['REX_SESSION'] })).toEqual({
      PATH: '',
      REX_SESSION: '',
    })

    // 270 NODE_* vars + explicit REX_SESSION -> capped at 256 entries, keeping explicit REX_SESSION
    const manyVars: NodeJS.ProcessEnv = { REX_SESSION: 'keep-me' }
    for (let i = 0; i < 270; i += 1) {
      manyVars[`NODE_VAR_${String(i).padStart(3, '0')}`] = 'v'
    }
    const cappedCount = collectClientEnv(manyVars, { configuredNames: ['REX_SESSION'] })
    expect(Object.keys(cappedCount)).toHaveLength(256)
    expect(cappedCount.REX_SESSION).toBe('keep-me')

    // A single oversized value is skipped while normal vars remain within budget.
    const oversized = collectClientEnv({
      PATH: '/usr/bin',
      REX_SESSION: 'ok',
      NODE_HUGE: 'x'.repeat(256 * 1024 + 10),
    }, { configuredNames: ['REX_SESSION'] })
    expect(oversized).toEqual({ PATH: '/usr/bin', REX_SESSION: 'ok' })
  })
})
