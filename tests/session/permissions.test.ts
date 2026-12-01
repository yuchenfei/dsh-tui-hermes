import { describe, expect, test } from 'bun:test'
import type { AgentEvent, BackendLocale, PermissionRequestView } from '../../src/contracts/dsh-tui.js'
import type {
  ApprovalRespondResult,
  CanonicalApprovalRespondParams,
  LegacyApprovalRespondParams,
  ServerRequest,
  ApprovalRequestParams,
} from '../../src/hermes/rpc-types.js'
import { createHermesPermissionBridge } from '../../src/session/permissions.js'

function setup(locale: BackendLocale = 'en', options: {
  canonical?: (params: CanonicalApprovalRespondParams) => Promise<ApprovalRespondResult>
  generation?: number
} = {}) {
  const events: AgentEvent[] = []
  const canonical: CanonicalApprovalRespondParams[] = []
  const legacy: LegacyApprovalRespondParams[] = []
  const debug: string[] = []
  const bridge = createHermesPermissionBridge({
    sessionId: 'session-id',
    locale: () => locale,
    debug: message => { debug.push(message) },
    emit: batch => { events.push(...batch) },
    getExecutionGeneration: () => options.generation,
    respondCanonical: async params => {
      canonical.push(params)
      return options.canonical ? options.canonical(params) : { status: 'resolved' }
    },
    respondLegacy: async params => {
      legacy.push(params)
      return { resolved: 1 }
    },
  })
  return { bridge, events, canonical, legacy, debug }
}

const settled = (requestId: string, outcome: 'allow-once' | 'allow-always' | 'rejected' | 'cancelled' = 'cancelled') =>
  ({ type: 'permission.settled', requestId, outcome } as const)

function deferredResponse() {
  return Promise.withResolvers<ApprovalRespondResult>()
}

function serverRequest(id: string, params: ApprovalRequestParams) {
  const answers: Record<string, unknown>[] = []
  const request: ServerRequest<'approval', ApprovalRequestParams> = {
    id, method: 'approval', params,
    respond: result => { answers.push(result) },
    fail: () => { throw new Error('Unexpected server request failure') },
  }
  return { request, answers }
}

const locales = [
  ['en', 'Allow for session', 'Always allow'],
  ['zh', '本次会话允许', '始终允许'],
] as const

describe('Hermes permission views', () => {
  test.each(locales)('orders and labels all four choices in %s', (locale, sessionLabel, alwaysLabel) => {
    const { bridge, events } = setup(locale)
    bridge.handleCanonicalRequest({
      kind: 'approval',
      prompt_id: 'prompt',
      choices: ['deny', 'once', 'unexpected', 'always', 'session', 'once'],
      command: 'show status',
      description: 'Show the current state',
    })
    const request: PermissionRequestView = {
      requestId: 'prompt',
      toolName: 'terminal',
      command: 'show status',
      description: 'Show the current state',
      options: [
        { id: 'once', kind: 'allow-once' },
        { id: 'session', kind: 'allow-always', label: sessionLabel },
        { id: 'always', kind: 'allow-always', label: alwaysLabel },
        { id: 'deny', kind: 'reject' },
      ],
    }
    expect(bridge.capability.pending()).toEqual([request])
    expect(events).toEqual([{ type: 'permission.request', request }])
  })

  test('derives restricted choices and maps optional approval metadata', () => {
    const { bridge } = setup()
    bridge.reconcilePending([{
      request_id: 'smart', smart_denied: true, tool_name: 'Read', label: 'Read file',
      path: '/example/file', risk: 'Outside the workspace', command: null,
    }, {
      request_id: 'file-edit', kind: 'edit', tool_name: '', choices: [],
    }])
    bridge.handleCanonicalRequest({ prompt_id: 'diff', edit: {} })
    bridge.handleCanonicalRequest({ prompt_id: 'unknown-options', choices: ['unknown'] })
    bridge.handleCanonicalRequest({ prompt_id: 'session-only', allow_permanent: false })
    const basic = [{ id: 'once', kind: 'allow-once' }, { id: 'deny', kind: 'reject' }] as const
    expect(bridge.capability.pending()).toEqual([
      {
        requestId: 'smart', toolName: 'Read', displayName: 'Read file', blockedPath: '/example/file',
        reason: 'Outside the workspace', defaultToNo: true, suppressAlwaysAllow: true, options: basic,
      },
      { requestId: 'file-edit', toolName: 'edit', options: basic },
      { requestId: 'diff', toolName: 'edit', options: basic },
      { requestId: 'unknown-options', toolName: 'terminal', options: basic },
      { requestId: 'session-only', toolName: 'terminal', options: [
        basic[0], { id: 'session', kind: 'allow-always', label: 'Allow for session' }, basic[1],
      ] },
    ])
  })
})

describe('Hermes approval answers', () => {
  test('preserves the local answer when approval.settled arrives before the RPC returns', async () => {
    const response = deferredResponse()
    const { bridge, events, canonical } = setup('en', { canonical: () => response.promise, generation: 9 })
    bridge.handleCanonicalRequest({ prompt_id: 'prompt', execution_generation: 1 })
    bridge.handleCanonicalRequest({ prompt_id: 'prompt', execution_generation: 2 })
    bridge.capability.respond('prompt', { kind: 'allow-always', optionId: 'always' })
    bridge.capability.respond('prompt', { kind: 'reject' })
    expect(bridge.capability.pending()).toEqual([])
    expect(events.map(event => event.type)).toEqual(['permission.request'])
    expect(canonical).toEqual([{
      session_id: 'session-id', execution_generation: 2, prompt_id: 'prompt', choice: 'always',
    }])
    bridge.handleApprovalSettled({ prompt_id: 'prompt', outcome: 'unused' })
    response.resolve({ status: 'resolved' })
    await Bun.sleep(0)
    bridge.handleApprovalSettled({ prompt_id: 'prompt' })
    expect(events.slice(1)).toEqual([settled('prompt', 'allow-always')])
  })

  test('settles the prompt as cancelled after a failed approval RPC', async () => {
    const { bridge, events, canonical, debug } = setup('en', {
      canonical: async () => { throw new Error('connection lost') }, generation: 3,
    })
    bridge.handleCanonicalRequest({ prompt_id: 'prompt', choices: ['once', 'deny'] })
    bridge.capability.respond('prompt', { kind: 'allow-always', optionId: 'always' })
    await Bun.sleep(0)
    expect(canonical).toEqual([{
      session_id: 'session-id', execution_generation: 3, prompt_id: 'prompt', choice: 'once',
    }])
    expect(debug).toHaveLength(1)
    expect(events.slice(1)).toEqual([settled('prompt')])
  })

  test('uses the first offered persistent choice and sends legacy rejection feedback', async () => {
    const { bridge, events, legacy } = setup()
    bridge.reconcilePending([{ request_id: 'first' }, { request_id: 'second', choices: ['always', 'deny'] },
      { request_id: 'third' }, { request_id: 'fourth' }])
    bridge.capability.respond('first', { kind: 'allow-always' })
    bridge.capability.respond('second', { kind: 'allow-always', optionId: 'session' })
    bridge.capability.respond('third', { kind: 'reject', message: 'Please use a different approach' })
    bridge.capability.respond('fourth', { kind: 'allow-once' })
    await Bun.sleep(0)
    expect(legacy).toEqual([
      { session_id: 'session-id', request_id: 'first', choice: 'session' },
      { session_id: 'session-id', request_id: 'second', choice: 'always' },
      { session_id: 'session-id', request_id: 'third', choice: 'deny', reason: 'Please use a different approach' },
      { session_id: 'session-id', request_id: 'fourth', choice: 'once' },
    ])
    expect(events.slice(4)).toEqual([
      settled('first', 'allow-always'), settled('second', 'allow-always'),
      settled('third', 'rejected'), settled('fourth', 'allow-once'),
    ])
  })
})

describe('Hermes approval lifecycle', () => {
  test('answers through the latest server request handle and settles immediately', () => {
    const { bridge, events, canonical, legacy } = setup()
    const first = serverRequest('rpc-1', { request_id: 'approval-id' })
    const replay = serverRequest('rpc-2', { request_id: 'approval-id' })
    expect(bridge.handleServerRequest(first.request)).toBe(true)
    expect(bridge.handleServerRequest(replay.request)).toBe(true)
    bridge.handleRequestCancel({ id: 'rpc-1' })
    bridge.capability.respond('approval-id', { kind: 'reject', message: 'Skip the action' })
    bridge.handleRequestCancel({ id: 'rpc-2', method: 'approval' })
    expect(first.answers).toEqual([])
    expect(replay.answers).toEqual([{ choice: 'deny' }])
    expect(events.map(event => event.type)).toEqual(['permission.request', 'permission.settled'])
    expect(events[1]).toEqual(settled('approval-id', 'rejected'))
    expect(canonical).toEqual([])
    expect(legacy).toEqual([])
  })

  test('matches request.cancel by RPC ID or approval ID', () => {
    const { bridge, events } = setup()
    bridge.handleServerRequest(serverRequest('rpc-a', { request_id: 'a' }).request)
    bridge.handleServerRequest(serverRequest('rpc-b', { request_id: 'b' }).request)
    bridge.handleServerRequest(serverRequest('fallback', { request_id: '' }).request)
    expect(bridge.handleServerRequest(serverRequest('other-rpc', {
      request_id: 'other', session_id: 'another-session',
    }).request)).toBe(false)
    bridge.handleRequestCancel({ id: 'rpc-a', method: 'clarify' })
    expect(bridge.size()).toBe(3)
    bridge.handleRequestCancel({ id: 'rpc-a', method: 'approval' })
    bridge.handleRequestCancel({ id: 'b' })
    bridge.handleRequestCancel({ id: 'fallback' })
    expect(events.slice(3)).toEqual([settled('a'), settled('b'), settled('fallback')])
    expect(bridge.hasPending()).toBe(false)
  })

  test('withdraws specific approvals and handles empty or omitted lists as wildcards', async () => {
    const response = deferredResponse()
    const { bridge, events } = setup('en', { canonical: () => response.promise, generation: 1 })
    bridge.handleCanonicalRequest({ prompt_id: 'a' })
    bridge.handleCanonicalRequest({ prompt_id: 'b' })
    bridge.capability.respond('a', { kind: 'allow-once' })
    bridge.handleApprovalCancelled({ session_id: 'another-session' })
    expect(events).toHaveLength(2)
    bridge.handleApprovalCancelled({ session_id: 'session-id', request_ids: ['a', 'unknown', 'a'] })
    bridge.handleApprovalCancelled({ request_ids: [] })
    response.resolve({ status: 'resolved' })
    await Bun.sleep(0)
    expect(events.slice(2)).toEqual([settled('a'), settled('b')])
    bridge.handleCanonicalRequest({ prompt_id: 'c' })
    bridge.handleApprovalCancelled({})
    expect(events.at(-1)).toEqual(settled('c'))
    expect(bridge.capability.pending()).toEqual([])
  })

  test('reconciles pending approvals with the authoritative list', () => {
    const { bridge, events } = setup()
    bridge.reconcilePending([{ request_id: 'keep' }, { request_id: 'answered-elsewhere' }])
    bridge.reconcilePending([{ request_id: 'keep' }, { request_id: 'new' }])
    expect(bridge.capability.pending().map(view => view.requestId)).toEqual(['keep', 'new'])
    expect(events.filter(event => event.type === 'permission.request').map(event => event.request.requestId))
      .toEqual(['keep', 'answered-elsewhere', 'new'])
    expect(events.filter(event => event.type === 'permission.settled')).toEqual([settled('answered-elsewhere')])
  })

  test('hydrates all snapshot approval sources without re-parking duplicates', () => {
    const { bridge, events } = setup()
    bridge.handleCanonicalRequest({ prompt_id: 'stale' })
    bridge.handleCanonicalRequest({ prompt_id: 'keep' })
    const snapshot = {
      prompts: [
        { kind: 'approval', prompt_id: 'keep' },
        { kind: 'clarify', prompt_id: 'question' },
        { prompt_id: 'canonical' },
      ] as const,
      pending_approval: { request_id: 'legacy' },
      open_requests: [
        { method: 'approval', id: 'rpc-legacy', params: { request_id: 'legacy' } },
        { method: 'approval', id: 'rpc-open', params: { request_id: 'open' } },
        { method: 'clarify', id: 'rpc-question' },
      ],
    }
    bridge.hydrateSnapshot(snapshot)
    bridge.hydrateSnapshot(snapshot)
    expect(bridge.capability.pending().map(view => view.requestId)).toEqual(['keep', 'canonical', 'legacy', 'open'])
    expect(events.filter(event => event.type === 'permission.request').map(event => event.request.requestId))
      .toEqual(['stale', 'keep', 'canonical', 'legacy', 'open'])
    expect(events.filter(event => event.type === 'permission.settled')).toEqual([settled('stale')])
    bridge.handleRequestCancel({ id: 'rpc-open' })
    expect(events.at(-1)).toEqual(settled('open'))
    bridge.hydrateSnapshot({ prompts: null, pending_approval: null, open_requests: null })
    expect(bridge.size()).toBe(0)
  })

  test('withdraws all local cards without answering Hermes', () => {
    const { bridge, events, canonical, legacy } = setup('en', { generation: 1 })
    const { request, answers } = serverRequest('rpc', { request_id: 'live' })
    bridge.handleCanonicalRequest({ prompt_id: 'canonical' })
    bridge.hydrateSnapshot({ prompts: [{ prompt_id: 'canonical' }], pending_approval: { request_id: 'legacy' } })
    bridge.handleServerRequest(request)
    expect(bridge.hasPending()).toBe(true)
    bridge.withdrawAll()
    bridge.withdrawAll()
    bridge.capability.respond('live', { kind: 'reject' })
    expect(events.slice(3)).toEqual([settled('canonical'), settled('legacy'), settled('live')])
    expect(bridge.capability.pending()).toEqual([])
    expect(bridge.hasPending()).toBe(false)
    expect(bridge.size()).toBe(0)
    expect(canonical).toEqual([])
    expect(legacy).toEqual([])
    expect(answers).toEqual([])
  })
})
