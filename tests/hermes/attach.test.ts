import { describe, expect, test } from 'bun:test'
import type { BackendHost } from '../../src/contracts/dsh-tui.js'
import { attachHermesGateway, classifyAttachFailure, parseAttachGrant } from '../../src/hermes/attach.js'
import { GatewayAttachError } from '../../src/hermes/rpc-types.js'

const grant = {
  url: 'wss://user:password-secret@localhost:4321/api/ws?access=query-secret',
  protocol: 'hermes-gateway-v1',
  protocols: ['hermes-gateway-v1', 'hermes-gateway-ticket.protocol-secret'],
  ticket: 'attach-secret',
  endpoint: { profile_id: 'default', instance_id: 'instance-1', capabilities: ['session_authority'] },
  state: 'ready',
  client_code_sha: 'abc1234',
}
const rawGrant = JSON.stringify(grant)

function expectRedacted(text: string, raw: string): void {
  for (const secret of [...grant.protocols, grant.ticket, 'password-secret', 'query-secret', raw]) {
    expect(text).not.toContain(secret)
  }
}

function makeHost(messages: string[]): BackendHost {
  return { cwd: '/project', locale: () => 'en', debug: message => messages.push(message), warn: () => {} }
}

describe('parseAttachGrant', () => {
  test('keeps the validated grant, endpoint capabilities, and client code identity', () => {
    expect(parseAttachGrant(rawGrant)).toEqual(grant)
  })

  test('defaults an omitted protocol', () => {
    const { protocol, ...remaining } = grant
    expect(parseAttachGrant(JSON.stringify(remaining)).protocol).toBe(protocol)
  })

  test.each([
    `truncated: ${rawGrant}`,
    JSON.stringify({ ...grant, url: 'https://example.com' }),
    JSON.stringify({ ...grant, url: 'ws://' }),
    JSON.stringify({ ...grant, protocol: null }),
    JSON.stringify({ ...grant, ticket: '' }),
    JSON.stringify({ ...grant, protocols: [] }),
    JSON.stringify({ ...grant, protocols: ['a', 2] }),
    JSON.stringify({ ...grant, endpoint: { ...grant.endpoint, profile_id: null } }),
    JSON.stringify({ ...grant, endpoint: { ...grant.endpoint, instance_id: null } }),
    JSON.stringify({ ...grant, endpoint: { ...grant.endpoint, capabilities: [true] } }),
  ])('rejects malformed output %# with a sanitized error', raw => {
    expect(() => parseAttachGrant(raw)).toThrow(GatewayAttachError)
    try {
      parseAttachGrant(raw)
    } catch (error) {
      expect(error).toMatchObject({ reasonCode: 'invalid_response', recoverable: true })
      expectRedacted((error as Error).message, raw)
      expect((error as Error).cause).toBeUndefined()
    }
  })
})

describe('classifyAttachFailure', () => {
  test.each([2, 3, 4, 5, 6, 7])('classifies exit code %i without a structured verdict', exitCode => {
    expect(classifyAttachFailure('', '', exitCode)).toMatchObject({ exitCode, recoverable: exitCode >= 5 })
  })

  test.each([
    'invalid_invocation', 'incompatible', 'authorization', 'profile_mismatch',
    'gateway_elevated', 'gateway_other_session', 'not_installed',
  ])('classifies %s as non-recoverable', reasonCode => {
    const raw = JSON.stringify({ state: 'inaccessible', reason_code: reasonCode })
    expect(classifyAttachFailure(raw, '', null)).toMatchObject({ state: 'inaccessible', reasonCode, recoverable: false })
  })

  test.each([
    'absent', 'starting', 'deadline', 'draining', 'ticket_unavailable', 'conflict', 'inaccessible',
  ])('classifies %s as recoverable', reasonCode => {
    const raw = JSON.stringify({ reason_code: reasonCode })
    expect(classifyAttachFailure(raw, '', null)).toMatchObject({ reasonCode, recoverable: true })
  })

  test('classifies a missing executable as non-recoverable', () => {
    expect(classifyAttachFailure('', '', null, 'ENOENT')).toMatchObject({ reasonCode: 'not_installed', recoverable: false })
  })

  test('classifies a process timeout as recoverable', () => {
    expect(classifyAttachFailure('', '', null, 'ETIMEDOUT')).toMatchObject({ reasonCode: 'deadline', recoverable: true })
  })

  test('keeps safe message and detail from the verdict', () => {
    const raw = JSON.stringify({ message: 'Gateway is still starting.', detail: 'Wait for runtime readiness.' })
    const error = classifyAttachFailure(raw, 'ignore stderr-private-value', 5)
    expect(error.message).toContain('Gateway is still starting.')
    expect(error.message).toContain('Wait for runtime readiness.')
    expect(error.message).not.toContain('stderr-private-value')
    expect(error.message).not.toContain(raw)
  })

  test('scrubs credentials repeated in diagnostic fields', () => {
    const raw = JSON.stringify({
      ...grant,
      state: grant.ticket,
      reason_code: 'ticket_unavailable',
      message: `Failed using ${grant.protocols.join(', ')} and ${grant.ticket}`,
      detail: `Dial ${grant.url}; token: alternate-token-secret`,
    })
    const error = classifyAttachFailure(raw, rawGrant, 7)
    expect(error).toMatchObject({ reasonCode: 'ticket_unavailable', recoverable: true })
    expect(error.state).toBeUndefined()
    expectRedacted(error.message, raw)
    expect(error.message).not.toContain('alternate-token-secret')
    expect(error.cause).toBeUndefined()
  })

  test('scrubs an inline subprotocol list without an accompanying grant', () => {
    const raw = JSON.stringify({ message: 'protocols: ["first-secret", "second-secret"]' })
    const error = classifyAttachFailure(raw, '', 7)
    expect(error.message).not.toContain('first-secret')
    expect(error.message).not.toContain('second-secret')
  })

  test('removes query parameters from URLs in safe diagnostic text', () => {
    const raw = JSON.stringify({ message: `Dial ${grant.url}` })
    const error = classifyAttachFailure(raw, '', 7)
    expect(error.message).toContain('wss://***@localhost:4321/api/ws?***')
    expectRedacted(error.message, raw)
  })

  test('suppresses an unlabelled Hermes ticket in a failure description', () => {
    const ticket = 'A'.repeat(43)
    const raw = JSON.stringify({ detail: `Gateway refused ${ticket}` })
    expect(classifyAttachFailure(raw, '', 7).message).not.toContain(ticket)
  })

  test('redacts an inline URL query containing an apostrophe', () => {
    const raw = JSON.stringify({ detail: "Dial wss://localhost/api/ws?access=before'after-secret" })
    expect(classifyAttachFailure(raw, '', 7).message).not.toContain('after-secret')
  })

  test('ignores malformed stdout and stderr', () => {
    const raw = `truncated: ${rawGrant}`
    const error = classifyAttachFailure(raw, rawGrant, null)
    expect(error.recoverable).toBe(true)
    expectRedacted(error.message, raw)
  })
})

const executable = { path: '/bin/hermes', source: 'path' } as const
const resolveExecutable = async () => executable

async function expectAttachError(action: Promise<unknown>, raw: string, properties: object): Promise<void> {
  try {
    await action
  } catch (error) {
    expect(error).toBeInstanceOf(GatewayAttachError)
    expect(error).toMatchObject(properties)
    expectRedacted((error as Error).message, raw)
    expect((error as Error).cause).toBeUndefined()
    return
  }
  throw new Error('Expected attach to fail')
}

describe('attachHermesGateway', () => {
  test.each([
    [undefined, undefined, ['--start']],
    ['start', 30, ['--start']],
    ['recover', 30, ['--recover']],
    ['discover', 30, []],
  ] as const)('builds the command for mode %s', async (mode, timeoutSeconds, flags) => {
    const env = { HERMES_PROFILE: 'test' }
    const seconds = timeoutSeconds ?? 60
    const result = await attachHermesGateway({
      ...(mode === undefined ? {} : { mode }),
      ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }),
      env,
      resolveExecutable: async suppliedEnv => {
        expect(suppliedEnv).toBe(env)
        return executable
      },
      execCommand: async (command, args, options) => {
        expect(command).toBe(executable.path)
        expect(args).toEqual(['gateway', 'attach', '--json', ...flags, '--timeout', String(seconds)])
        expect(options).toEqual({ env, timeoutMs: (seconds + 10) * 1_000 })
        return { exitCode: 0, stdout: rawGrant, stderr: '' }
      },
    })
    expect(result).toEqual(grant)
  })

  test('logs the redacted endpoint on success', async () => {
    const messages: string[] = []
    await attachHermesGateway({
      host: makeHost(messages), resolveExecutable,
      execCommand: async () => ({ exitCode: 0, stdout: rawGrant, stderr: rawGrant }),
    })
    const debug = messages.join('\n')
    expect(debug).toContain('wss://***@localhost:4321/api/ws?***')
    expect(debug).toContain(grant.endpoint.profile_id)
    expect(debug).toContain(grant.endpoint.instance_id)
    expectRedacted(debug, rawGrant)
  })

  test.each([0, 7])('sanitizes errors and debug output for malformed stdout with exit %i', async exitCode => {
    const messages: string[] = []
    const stdout = `truncated: ${rawGrant}`
    const action = attachHermesGateway({
      host: makeHost(messages), resolveExecutable,
      execCommand: async () => ({ exitCode, stdout, stderr: rawGrant, errorMessage: rawGrant }),
    })
    await expectAttachError(action, stdout, exitCode === 0
      ? { reasonCode: 'invalid_response', recoverable: true }
      : { exitCode, recoverable: true })
    expectRedacted(messages.join('\n'), stdout)
  })

  test('sanitizes errors and debug output for a structured refusal', async () => {
    const messages: string[] = []
    const stdout = JSON.stringify({ ...grant, reason_code: 'profile_mismatch', message: rawGrant })
    const action = attachHermesGateway({
      host: makeHost(messages), resolveExecutable,
      execCommand: async () => ({ exitCode: 4, stdout, stderr: rawGrant, errorMessage: rawGrant }),
    })
    await expectAttachError(action, stdout, { reasonCode: 'profile_mismatch', exitCode: 4, recoverable: false })
    expectRedacted(messages.join('\n'), stdout)
  })

  test('returns not_installed when executable resolution finds no CLI', async () => {
    const action = attachHermesGateway({
      resolveExecutable: async () => undefined,
      execCommand: async () => { throw new Error('Unexpected subprocess launch') },
    })
    await expectAttachError(action, rawGrant, { reasonCode: 'not_installed', recoverable: false })
  })

  test('sanitizes a rejected injected executor', async () => {
    const action = attachHermesGateway({
      resolveExecutable, execCommand: async () => { throw new Error(rawGrant) },
    })
    await expectAttachError(action, rawGrant, { recoverable: true })
  })

  test('classifies a spawn failure from the default subprocess executor', async () => {
    const action = attachHermesGateway({
      resolveExecutable: async () => ({ ...executable, path: 'missing-hermes-attach-test-executable' }),
      env: { PATH: '' },
    })
    await expectAttachError(action, rawGrant, { reasonCode: 'not_installed', recoverable: false })
  })

  test.each([
    ['cmd', ' C:\\Windows\\System32\\cmd.exe ', 'C:\\Windows\\System32\\cmd.exe'],
    ['BAT', undefined, 'cmd.exe'],
  ] as const)('launches .%s wrappers through ComSpec', async (extension, ComSpec, expectedCommand) => {
    const path = `C:\\Program Files\\Hermes & Co\\hermes.${extension}`
    await attachHermesGateway({
      platform: 'win32', env: { ComSpec }, mode: 'recover',
      resolveExecutable: async () => ({ ...executable, path }),
      execCommand: async (command, args) => {
        expect(command).toBe(expectedCommand)
        expect(args).toEqual(['/d', '/s', '/c', `"${path}" gateway attach --json --recover --timeout 60`])
        return { exitCode: 0, stdout: rawGrant, stderr: '' }
      },
    })
  })

  test.each(['"', '\r', '\n', '%', '!'])('rejects unsafe batch paths %# before spawning', async character => {
    let spawned = false
    const action = attachHermesGateway({
      platform: 'win32',
      resolveExecutable: async () => ({ ...executable, path: `C:\\Hermes${character}\\hermes.cmd` }),
      execCommand: async () => {
        spawned = true
        return { exitCode: 0, stdout: rawGrant, stderr: '' }
      },
    })
    await expectAttachError(action, rawGrant, { reasonCode: 'invalid_invocation', recoverable: false })
    expect(spawned).toBe(false)
  })
})
