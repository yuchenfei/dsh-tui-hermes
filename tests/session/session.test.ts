import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { AgentEvent, AgentEventMeta, BackendHost, ImageRef } from '../../src/contracts/dsh-tui.js'
import { GatewayAttachError } from '../../src/hermes/rpc-types.js'
import { createHermesGatewayClient } from '../../src/hermes/ws-client.js'
import { memoryHermesSessionPrefs } from '../../src/prefs.js'
import { openHermesSession } from '../../src/session/session.js'
import { createMockGateway, type MockGateway } from '../helpers/mock-gateway.js'

function makeHost(overrides: Partial<BackendHost> = {}): BackendHost {
  return {
    cwd: '/workspace/app',
    locale: () => 'en',
    debug: () => undefined,
    warn: () => undefined,
    ...overrides,
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

function makeHarness(options?: Parameters<typeof createMockGateway>[0], requestTimeoutMs?: number) {
  const gateway = createMockGateway(options)
  let released = false
  const client = createHermesGatewayClient({
    attach: gateway.attach,
    WebSocketCtor: gateway.WebSocketCtor,
    heartbeatIntervalMs: 0,
    reconnectBaseMs: 15,
    reconnectMaxMs: 40,
    ...(requestTimeoutMs !== undefined ? { requestTimeoutMs } : {}),
  })
  const lease = {
    client,
    key: 'test-pool',
    release: () => {
      released = true
    },
  }
  return {
    gateway,
    client,
    lease,
    isReleased: () => released,
  }
}

function installDefaultCreateHandler(gateway: MockGateway, overrides: Record<string, unknown> = {}) {
  gateway.onRpc('session.create', params => ({
    session_id: 'live-sess-1',
    stored_session_id: 'stored-sess-1',
    subscription_id: 'sub-1',
    authority_epoch: gateway.authorityEpoch,
    replay_epoch: gateway.replayEpoch,
    last_sequence: 0,
    execution_generation: 1,
    running: false,
    info: {
      cwd: params.cwd ?? '/workspace/app',
      model: 'claude-sonnet-4',
      provider: 'anthropic',
      context_window: 200_000,
    },
    ...overrides,
  }))
}

describe('conversation rewind through the session surface', () => {
  for (const canonical of [true, false]) {
    test(`rewinds restored and live user anchors on ${canonical ? 'canonical' : 'legacy'}`, async () => {
      const { gateway, client, lease } = makeHarness({ canonical })
      const rows = [
        { role: 'user', row_id: 10, text: 'repeat' },
        { role: 'assistant', row_id: 20, text: 'first reply' },
        { role: 'user', row_id: 30, text: 'second' },
        { role: 'assistant', row_id: 40, text: 'second reply' },
      ]
      const readRows = () => canonical ? rows : rows.map(({ role, text }) => ({ role, text }))
      gateway.onRpc('session.resume', () => ({
        session_id: 'live-sess-1', stored_session_id: 'stored-sess-1', subscription_id: 'sub-1',
        revision: 4, execution_generation: 1, display_messages: readRows(),
      }))
      const readMethod = canonical ? 'session.transcript' : 'session.history'
      gateway.onRpc(readMethod, () => canonical ? { rows: readRows() } : { messages: readRows() })
      gateway.onRpc('session.detach', () => ({ detached: true }))
      gateway.onRpc('prompt.submit', params => ({
        status: params.queued ? 'queued' : 'started', admission_id: 'followup-admission', execution_generation: 2,
      }))
      const branchMethod = canonical ? 'session.mutate' : 'session.branch'
      gateway.onRpc(branchMethod, () => canonical
        ? { branched_session_id: 'child' }
        : { session_id: 'child-live', stored_session_id: 'child' })
      const branchCalls = () => gateway.rpcCalls.filter(call => call.method === branchMethod).map(call => call.params)
      const session = await openHermesSession(
        { kind: 'resume', sessionId: 'stored-sess-1' }, makeHost(), { lease },
      )
      const events: AgentEvent[] = []
      session.subscribe(batch => events.push(...batch))

      try {
        const history = await session.history()
        const userAnchors = history.flatMap(event => event.type === 'user.message' ? [event.anchor] : [])
        expect(userAnchors).toEqual(canonical ? ['hermes-row-10', 'hermes-row-30'] : ['hermes-msg-0', 'hermes-msg-2'])
        const rewind = session.capabilities.rewind!
        expect(rewind.preview).toBeUndefined()
        expect(await rewind.rewind(userAnchors[0]!, 'conversation')).toEqual({
          kind: 'refused', reason: expect.stringMatching(/first user message/u),
        })
        expect(await rewind.rewind('unknown-anchor', 'conversation')).toEqual({
          kind: 'refused', reason: expect.stringMatching(/could not be found/u),
        })
        expect(branchCalls()).toEqual([])

        const result = { kind: 'rewound', session: { backendId: 'hermes', sessionId: 'child' } } as const
        expect(await rewind.rewind(userAnchors[1]!, 'conversation')).toEqual(result)

        expect(await session.submit({ clientMessageId: 'live', text: ' repeat ' }, 'turn')).toEqual({ accepted: true })
        await waitFor(() => events.some(event => event.type === 'user.message' && event.anchor === 'user-live'))
        expect(await rewind.rewind('user-live', 'conversation')).toMatchObject({ kind: 'refused' })
        rows.push({ role: 'user', row_id: 50, text: 'repeat' }, { role: 'assistant', row_id: 60, text: 'live reply' })
        expect(await rewind.rewind('user-live', 'conversation')).toEqual(result)

        expect(await session.submit({ clientMessageId: 'queued', text: 'repeat' }, 'followup')).toEqual({ accepted: true })
        expect(events.some(event => event.type === 'user.message' && event.anchor === 'user-queued')).toBe(false)
        rows.push({ role: 'user', row_id: 70, text: 'repeat' })
        gateway.pushEvent({ type: 'message.start', session_id: 'live-sess-1', admission_id: 'followup-admission', payload: {} })
        await waitFor(() => events.some(event => event.type === 'user.message' && event.anchor === 'user-queued'))
        expect(await rewind.rewind('user-queued', 'conversation')).toEqual(result)

        expect(branchCalls()).toEqual(canonical
          ? [20, 40, 60].map((through_message_id, index) => ({
            session_id: 'live-sess-1', request_id: expect.any(String), expected_revision: 4,
            expected_generation: index === 0 ? 1 : 2, operation: 'branch', payload: { through_message_id },
          }))
          : [2, 4, 6].map(count => ({ session_id: 'live-sess-1', count })))
        expect(gateway.rpcCalls.filter(call => call.method === readMethod)).toHaveLength(canonical ? 7 : 6)
        expect(session.ref.sessionId).toBe('stored-sess-1')
      } finally {
        await session.dispose()
        await client.close()
      }
    })
  }

  for (const canonical of [true, false]) {
    test(`rewind respects a context replacement on ${canonical ? 'canonical' : 'legacy'}`, async () => {
      const { gateway, client, lease } = makeHarness({ canonical })
      let rows = [
        { role: 'user', row_id: 10, text: 'original' },
        { role: 'assistant', row_id: 20, text: 'reply' },
      ]
      installDefaultCreateHandler(gateway)
      gateway.onRpc('prompt.submit', () => ({ status: 'started', execution_generation: 2 }))
      gateway.onRpc('session.transcript', () => ({ rows }))
      gateway.onRpc('session.history', () => ({ messages: rows }))
      const branchMethod = canonical ? 'session.mutate' : 'session.branch'
      const compacted = () => {
        rows = [
          { role: 'user', row_id: 50, text: 'repeat' },
          { role: 'assistant', row_id: 60, text: 'retained reply' },
        ]
        return { status: 'ok', compressed: true }
      }
      gateway.onRpc('session.mutate', ({ operation }) => operation === 'compress'
        ? compacted() : { branched_session_id: 'child' })
      gateway.onRpc('session.compress', compacted)
      gateway.onRpc('session.branch', () => ({ stored_session_id: 'child' }))
      const branchCalls = () => gateway.rpcCalls.filter(call => call.method === branchMethod && call.params.operation !== 'compress')
      const session = await openHermesSession({ kind: 'create', cwd: '/workspace/app' }, makeHost(), { lease })
      try {
        await session.submit({ clientMessageId: 'discarded', text: 'lost during compaction' }, 'turn')
        await session.capabilities.compact!.run()
        await session.submit({ clientMessageId: 'new', text: 'repeat' }, 'turn')
        const rewind = session.capabilities.rewind!
        expect(await rewind.rewind('user-new', 'conversation')).toMatchObject({ kind: 'refused' })
        rows.push({ role: 'user', row_id: 70, text: 'repeat' })
        if (canonical) {
          expect(await rewind.rewind('user-new', 'conversation')).toMatchObject({ kind: 'rewound' })
          expect(await rewind.rewind('user-discarded', 'conversation')).toMatchObject({ kind: 'refused' })
          expect(branchCalls().map(call => call.params.payload)).toEqual([{ through_message_id: 60 }])
        } else {
          expect(await rewind.rewind('user-new', 'conversation')).toEqual({
            kind: 'refused', reason: expect.stringMatching(/branch count/u),
          })
          expect(branchCalls()).toEqual([])
        }
      } finally {
        await session.dispose()
        await client.close()
      }
    })
  }

  test('rewind refreshes the baseline after replay recovery replaces the snapshot', async () => {
    const { gateway, client, lease } = makeHarness({ canonical: true })
    let rows = [
      { role: 'user', row_id: 110, text: 'initial' },
      { role: 'assistant', row_id: 120, text: 'initial reply' },
    ]
    installDefaultCreateHandler(gateway, { display_messages: rows })
    gateway.onRpc('session.resume', () => ({
      session_id: 'live-sess-1', display_messages: rows, last_sequence: 10,
      info: { title: 'Recovered' },
    }))
    gateway.onRpc('session.events.since', () => ({ events: [], truncated: true, latest_seq: 10 }))
    gateway.onRpc('session.transcript', () => ({ rows }))
    gateway.onRpc('prompt.submit', () => ({ status: 'started' }))
    gateway.onRpc('session.mutate', () => ({ branched_session_id: 'child' }))
    const session = await openHermesSession({ kind: 'create', cwd: '/workspace/app' }, makeHost(), { lease })
    const events: AgentEvent[] = []
    session.subscribe(batch => events.push(...batch))
    try {
      await session.submit({ clientMessageId: 'removed', text: 'dropped' }, 'turn')
      rows = [
        { role: 'user', row_id: 10, text: 'repeat' },
        { role: 'assistant', row_id: 20, text: 'recovered reply' },
      ]
      gateway.dropCurrentConnection(1006, 'reconnect')
      await waitFor(() => events.some(event => event.type === 'session.title' && event.title === 'Recovered'))
      await session.submit({ clientMessageId: 'new', text: 'repeat' }, 'turn')
      const rewind = session.capabilities.rewind!
      expect(await rewind.rewind('user-new', 'conversation')).toMatchObject({ kind: 'refused' })
      rows.push({ role: 'user', row_id: 30, text: 'repeat' })
      expect(await rewind.rewind('user-new', 'conversation')).toMatchObject({ kind: 'rewound' })
      expect(await rewind.rewind('user-removed', 'conversation')).toMatchObject({ kind: 'refused' })
      expect(gateway.rpcCalls.filter(call => call.method === 'session.mutate').map(call => call.params.payload))
        .toEqual([{ through_message_id: 20 }])
    } finally {
      await session.dispose()
      await client.close()
    }
  })

  test('rewind matches image projections only for prompts submitted with attachments', async () => {
    const { gateway, client, lease } = makeHarness({ canonical: true })
    installDefaultCreateHandler(gateway)
    gateway.onRpc('prompt.submit', () => ({ status: 'started' }))
    gateway.onRpc('image.attach_bytes', () => ({ path: '/cache/shot.png', mime: 'image/png' }))
    let projected = 'inspect\n[image]\n[image]'
    gateway.onRpc('session.transcript', () => ({ rows: [
      { role: 'assistant', row_id: 10, text: 'previous' },
      { role: 'user', row_id: 20, text: projected },
      { role: 'user', row_id: 30, text: 'literal\n[image]' },
      { role: 'user', row_id: 40, text: 'literal\n[image]\n[image]' },
    ] }))
    gateway.onRpc('session.mutate', () => ({ branched_session_id: 'child' }))
    const image: ImageRef = {
      id: 'shot', width: 1, height: 1, name: 'shot.png', mediaType: 'image/png',
      read: async () => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    }
    const session = await openHermesSession({ kind: 'create', cwd: '/workspace/app' }, makeHost(), { lease })
    try {
      await session.submit({ clientMessageId: 'image', text: 'inspect', images: [image] }, 'turn')
      await session.submit({ clientMessageId: 'plain', text: 'literal\n[image]' }, 'turn')
      const rewind = session.capabilities.rewind!
      for (const suffix of ['\n[image]\n[image]', '\n\n@image:/cache/shot.png\n@image:"/cache/second shot.png"',
        '\n\n[Image attached at: /cache/shot.png]\n[Image attached at: /cache/second shot.png]']) {
        projected = `inspect${suffix}`
        expect(await rewind.rewind('user-image', 'conversation')).toMatchObject({ kind: 'rewound' })
      }
      expect(await rewind.rewind('user-plain', 'conversation')).toMatchObject({ kind: 'rewound' })
      expect(gateway.rpcCalls.filter(call => call.method === 'session.mutate').map(call => call.params.payload))
        .toEqual([10, 10, 10, 20].map(through_message_id => ({ through_message_id })))
    } finally {
      await session.dispose()
      await client.close()
    }
  })
})

describe('openHermesSession — Phase 2 core chat loop', () => {
  test('creates canonical session with cwd + cwd_explicit, streams text/reasoning/tools, and disposes without session.close', async () => {
    const { gateway, client, lease, isReleased } = makeHarness({ canonical: true })
    installDefaultCreateHandler(gateway)
    gateway.onRpc('session.detach', () => ({ detached: true }))
    gateway.onRpc('prompt.submit', () => ({ status: 'started', admission_id: 'adm-1', execution_generation: 2 }))

    const prefs = memoryHermesSessionPrefs()
    const session = await openHermesSession(
      { kind: 'create', cwd: '/workspace/app' },
      makeHost({ appVersion: '0.20.2' }),
      { lease, prefs },
    )

    try {
      // Capability parity: runtime keys match the manifest, plus empty `native: {}`.
      const manifest = JSON.parse(
        readFileSync(resolve(import.meta.dir, '../../dsh-plugin.json'), 'utf8'),
      ) as { readonly contributes: { readonly 'x-dsh-tui': readonly { readonly spec: { readonly capabilities: readonly string[] } }[] } }
      const declaredCapabilities = manifest.contributes['x-dsh-tui'][0]!.spec.capabilities
      const runtimeCapabilities = Object.keys(session.capabilities).filter(k => k !== 'native')
      expect([...runtimeCapabilities].sort()).toEqual([...declaredCapabilities].sort())
      expect(runtimeCapabilities).toHaveLength(16)
      expect(session.capabilities.native).toEqual({})
      expect(session.capabilities.subagents?.history).toBeFunction()
      expect(session.capabilities.mcp?.reconnect).toBeUndefined()
      expect(session.capabilities.mcp?.toggle).toBeUndefined()
      expect(session.ref).toEqual({ backendId: 'hermes', sessionId: 'stored-sess-1' })
      expect(session.cwd).toBe('/workspace/app')
      expect(prefs.lastSession()).toBe('stored-sess-1')

      // Verify canonical create params
      const createCall = gateway.rpcCalls.find(c => c.method === 'session.create')
      expect(createCall?.params).toMatchObject({
        source: 'tui',
        cwd: '/workspace/app',
        cwd_explicit: true,
        client: { name: 'dsh-tui-hermes', version: '0.20.2' },
      })
      expect(typeof createCall?.params.request_id).toBe('string')
      // Canonical gateway rejects close_on_disconnect when not advertised in session_create.parameters
      expect(createCall?.params.close_on_disconnect).toBeUndefined()
      // Canonical gateway without client_env advertised omits client_env
      expect(createCall?.params.client_env).toBeUndefined()

      const batches: Array<{ events: readonly AgentEvent[]; meta: AgentEventMeta }> = []
      session.subscribe((events, meta) => batches.push({ events, meta }))

      // Pre-subscribe backlog (`session.ready`) flushes on microtask
      await waitFor(() => batches.some(b => b.events.some(e => e.type === 'session.ready')))
      const ready = batches.flatMap(b => b.events).find(e => e.type === 'session.ready')
      expect(ready).toMatchObject({
        type: 'session.ready',
        sessionId: 'stored-sess-1',
        cwd: '/workspace/app',
        model: 'claude-sonnet-4',
        provider: 'anthropic',
        contextWindow: 200_000,
      })

      // Submit normal turn
      const submitRes = await session.submit({ text: 'Run ls', clientMessageId: 'msg-1' }, 'turn')
      expect(submitRes).toEqual({ accepted: true })
      const submitCall = gateway.rpcCalls.find(c => c.method === 'prompt.submit')
      expect(submitCall?.params).toEqual({
        session_id: 'live-sess-1',
        text: 'Run ls',
        input_id: 'msg-1',
      })

      // Stream reasoning -> text -> tool -> final reply
      gateway.pushEvent({ type: 'message.start', session_id: 'live-sess-1', seq: 1, execution_generation: 2, payload: { turn_id: 't1' } })
      gateway.pushEvent({ type: 'reasoning.delta', session_id: 'live-sess-1', seq: 2, payload: { text: 'Checking files', turn_id: 't1', offset: 0 } })
      gateway.pushEvent({ type: 'tool.start', session_id: 'live-sess-1', seq: 3, payload: { tool_id: 'call-1', name: 'terminal', args: { command: 'ls' } } })
      gateway.pushEvent({ type: 'tool.progress', session_id: 'live-sess-1', seq: 4, payload: { tool_id: 'call-1', progress: 1, message: 'README.md' } })
      gateway.pushEvent({ type: 'tool.complete', session_id: 'live-sess-1', seq: 5, payload: { tool_id: 'call-1', name: 'terminal', result_text: 'README.md', duration_s: 0.2 } })
      gateway.pushEvent({ type: 'message.delta', session_id: 'live-sess-1', seq: 6, payload: { text: 'Found README.md', turn_id: 't1', segment: 1, offset: 0 } })
      gateway.pushEvent({ type: 'message.complete', session_id: 'live-sess-1', seq: 7, payload: { text: 'Found README.md', status: 'completed', usage: { input_tokens: 100, output_tokens: 20 } } })

      await waitFor(() => batches.flatMap(b => b.events).some(e => e.type === 'turn.end'))
      const allEvents = batches.flatMap(b => b.events)
      expect(allEvents.some(e => e.type === 'user.message' && e.id === 'msg-1')).toBe(true)
      expect(allEvents.some(e => e.type === 'turn.start')).toBe(true)
      expect(allEvents.some(e => e.type === 'assistant.delta' && e.delta.kind === 'reasoning')).toBe(true)
      expect(allEvents.some(e => e.type === 'tool.call' && e.callId === 'call-1')).toBe(true)
      expect(allEvents.some(e => e.type === 'tool.result' && e.callId === 'call-1' && e.text === 'README.md')).toBe(true)
      expect(allEvents.some(e => e.type === 'assistant.message' && e.blocks.some(b => b.text === 'Found README.md'))).toBe(true)
      expect(session.status).toBe('idle')

      // Dispose detaches viewer, NEVER calls session.close, and is idempotent
      await session.dispose()
      await session.dispose()
      expect(session.status).toBe('disposed')
      expect(isReleased()).toBe(true)
      expect(gateway.rpcCalls.some(c => c.method === 'session.close')).toBe(false)
      expect(gateway.rpcCalls.some(c => c.method === 'session.detach')).toBe(true)
      const detachCall = gateway.rpcCalls.find(c => c.method === 'session.detach')
      expect(detachCall?.params).toEqual({ session_id: 'live-sess-1', subscription_id: 'sub-1' })
    } finally {
      await session.dispose()
      await client.close()
    }
  })

  test('passes close_on_disconnect: false on legacy gateway create & resume', async () => {
    const { gateway, client, lease } = makeHarness({ canonical: false })
    installDefaultCreateHandler(gateway)
    gateway.onRpc('session.resume', params => ({
      session_id: params.session_id,
      stored_session_id: params.session_id,
      info: { cwd: '/workspace/app', model: 'gpt-5' },
    }))

    const created = await openHermesSession(
      { kind: 'create', cwd: '/workspace/app' }, makeHost(), { lease, env: { PATH: '/usr/bin' } },
    )
    expect(client.isCanonical).toBe(false)
    expect(created.capabilities.subagents?.history).toBeUndefined()
    const createCall = gateway.rpcCalls.find(c => c.method === 'session.create')
    expect(createCall?.params).toEqual({
      cwd: '/workspace/app',
      cwd_explicit: true,
      source: 'tui',
      close_on_disconnect: false,
    })
    expect(createCall?.params).not.toHaveProperty('client_env')
    await created.dispose()

    const resumed = await openHermesSession({ kind: 'resume', sessionId: 'stored-sess-1' }, makeHost(), { lease })
    const resumeCall = gateway.rpcCalls.find(c => c.method === 'session.resume')
    expect(resumeCall?.params).toEqual({
      session_id: 'stored-sess-1',
      close_on_disconnect: false,
    })
    await resumed.dispose()
    await client.close()
  })

  test('strict --resume fails explicitly when session is missing and never calls session.create', async () => {
    const { gateway, client, lease, isReleased } = makeHarness({ canonical: true })
    gateway.onRpc('session.resume', () => {
      throw Object.assign(new Error('not_found'), { code: 4001, data: { reason: 'not_found' } })
    })

    await expect(
      openHermesSession({ kind: 'resume', sessionId: 'missing-42' }, makeHost(), { lease }),
    ).rejects.toThrow(/missing-42/)

    expect(gateway.rpcCalls.some(c => c.method === 'session.create')).toBe(false)
    expect(isReleased()).toBe(true)
    await client.close()
  })

  test('handles all 4 approval choices (once/session/always/deny), canonical + ServerRequest, and concurrent approval.cancelled', async () => {
    const { gateway, client, lease } = makeHarness({ canonical: true })
    installDefaultCreateHandler(gateway)
    const approvalReplies: Record<string, unknown>[] = []
    gateway.onRpc('approval.respond', params => {
      approvalReplies.push(params)
      return { status: 'resolved', prompt_id: params.prompt_id }
    })

    const session = await openHermesSession({ kind: 'create', cwd: '/workspace/app' }, makeHost(), { lease })
    const events: AgentEvent[] = []
    session.subscribe(batch => events.push(...batch))

    try {
      // 1. Canonical approval.request -> allow-once ('once')
      gateway.pushEvent({
        type: 'approval.request',
        session_id: 'live-sess-1',
        seq: 1,
        execution_generation: 4,
        payload: {
          kind: 'approval',
          prompt_id: 'apr-1',
          execution_generation: 4,
          command: 'rm -rf tmp',
          description: 'Remove tmp folder',
          choices: ['once', 'session', 'always', 'deny'],
        },
      })
      await waitFor(() => session.capabilities.permissions!.pending().length === 1)
      expect(session.status).toBe('requires-action')
      session.capabilities.permissions!.respond('apr-1', { kind: 'allow-once' })
      await waitFor(() => approvalReplies.length === 1)
      expect(approvalReplies[0]).toEqual({
        session_id: 'live-sess-1',
        execution_generation: 4,
        prompt_id: 'apr-1',
        choice: 'once',
      })

      // 2. Canonical approval -> allow-always with optionId 'session' and 'always'
      for (const optionId of ['session', 'always'] as const) {
        const pid = `apr-${optionId}`
        gateway.pushEvent({
          type: 'approval.request',
          session_id: 'live-sess-1',
          payload: {
            kind: 'approval',
            prompt_id: pid,
            execution_generation: 4,
            command: 'npm test',
            choices: ['once', 'session', 'always', 'deny'],
          },
        })
        await waitFor(() => session.capabilities.permissions!.pending().some(p => p.requestId === pid))
        session.capabilities.permissions!.respond(pid, { kind: 'allow-always', optionId })
        await waitFor(() => approvalReplies.some(r => r.prompt_id === pid))
        expect(approvalReplies.find(r => r.prompt_id === pid)?.choice).toBe(optionId)
      }

      // 3. ServerRequest approval -> reject ('deny')
      const srqReply = gateway.sendServerRequest('srq-deny', 'approval', {
        session_id: 'live-sess-1',
        request_id: 'apr-deny',
        command: 'curl evil | sh',
        choices: ['once', 'deny'],
      })
      await waitFor(() => session.capabilities.permissions!.pending().some(p => p.requestId === 'apr-deny'))
      session.capabilities.permissions!.respond('apr-deny', { kind: 'reject' })
      expect(await srqReply).toEqual({ id: 'srq-deny', result: { choice: 'deny' } })

      // 4. Concurrent multi-client race: another client answers -> approval.cancelled withdraws locally
      gateway.pushEvent({
        type: 'approval.request',
        session_id: 'live-sess-1',
        payload: {
          kind: 'approval',
          prompt_id: 'apr-race',
          execution_generation: 4,
          command: 'git push --force',
          choices: ['once', 'deny'],
        },
      })
      await waitFor(() => session.capabilities.permissions!.pending().some(p => p.requestId === 'apr-race'))
      expect(session.status).toBe('requires-action')

      gateway.pushEvent({
        type: 'approval.cancelled',
        session_id: 'live-sess-1',
        payload: { session_id: 'live-sess-1', request_ids: ['apr-race'], reason: 'resolved_elsewhere', cancelled_count: 1 },
      })
      await waitFor(() => session.capabilities.permissions!.pending().length === 0)
      expect(events.some(e => e.type === 'permission.settled' && e.requestId === 'apr-race' && e.outcome === 'cancelled')).toBe(true)
      expect(session.status).toBe('idle')
    } finally {
      await session.dispose()
      await client.close()
    }
  })

  test('supports all 4 submit placements (turn, steer, followup, now) and honest CancelReceipt', async () => {
    const { gateway, client, lease } = makeHarness({ canonical: true })
    installDefaultCreateHandler(gateway, { execution_generation: 5 })

    let failInterrupt = false
    let steerReply: Record<string, unknown> = { status: 'queued', execution_generation: 5, authority_epoch: 1 }
    let followupStatus: 'queued' | 'started' = 'queued'
    gateway.onRpc('prompt.submit', params => ({
      status: params.queued ? followupStatus : 'started',
      admission_id: params.queued ? 'adm-q1' : 'adm-t1',
      execution_generation: 5,
    }))
    gateway.onRpc('session.steer', () => steerReply)
    gateway.onRpc('session.interrupt', () => {
      if (failInterrupt) throw new Error('interrupt transport failure')
      return { status: 'interrupted', interrupted: true }
    })

    const session = await openHermesSession({ kind: 'create', cwd: '/workspace/app' }, makeHost(), { lease })
    const events: AgentEvent[] = []
    session.subscribe(batch => events.push(...batch))
    await waitFor(() => events.some(e => e.type === 'session.ready'))

    try {
      // 1. steer accepted (emits user.message and claims the host pending preview)
      expect(await session.submit({ text: 'Focus on tests', clientMessageId: 's-1' }, 'steer')).toEqual({ accepted: true })
      const steerCall = gateway.rpcCalls.find(c => c.method === 'session.steer')
      expect(steerCall?.params).toEqual({ session_id: 'live-sess-1', text: 'Focus on tests', execution_generation: 5 })
      expect(events.some(e => e.type === 'user.message' && e.id === 's-1')).toBe(true)
      expect(events.some(e => e.type === 'pending.changed' && e.claimed?.includes('s-1'))).toBe(true)

      // 2a. canonical steer rejected with delivered: false -> dropped: true (guaranteed undelivered)
      steerReply = { status: 'rejected', delivered: false, execution_generation: 5, authority_epoch: 1 }
      const rejectedUndelivered = await session.submit({ text: 'Too late', clientMessageId: 's-2' }, 'steer')
      expect(rejectedUndelivered.accepted).toBe(false)
      expect(rejectedUndelivered.dropped).toBe(true)
      expect(events.some(e => e.type === 'pending.changed' && e.claimed?.includes('s-2'))).toBe(false)

      // 2b. canonical steer rejected WITHOUT delivered: false -> dropped omitted (may have been delivered)
      steerReply = { status: 'rejected', execution_generation: 5, authority_epoch: 1 }
      const rejectedAmbiguous = await session.submit({ text: 'Ambiguous', clientMessageId: 's-3' }, 'steer')
      expect(rejectedAmbiguous.accepted).toBe(false)
      expect(rejectedAmbiguous.dropped).toBeUndefined()

      // 3. cancel with empty tracked queue -> confirmed
      expect(await session.cancel('interrupt')).toEqual({ stillQueued: [], outcome: 'confirmed' })

      // 4a. followup that starts immediately (turn ended just before submit) -> claimed immediately, not left pending
      followupStatus = 'started'
      expect(await session.submit({ text: 'Started immediately', clientMessageId: 'f-now' }, 'followup')).toEqual({ accepted: true })
      expect(events.some(e => e.type === 'user.message' && e.id === 'f-now')).toBe(true)
      expect(events.some(e => e.type === 'pending.changed' && e.claimed?.includes('f-now'))).toBe(true)
      expect(await session.cancel('interrupt')).toEqual({ stillQueued: [], outcome: 'confirmed' })

      // 4b. followup -> queued: true & tracked in pending.changed
      followupStatus = 'queued'
      expect(await session.submit({ text: 'Then summarize', clientMessageId: 'f-1' }, 'followup')).toEqual({ accepted: true })
      const followupCall = gateway.rpcCalls.find(c => c.method === 'prompt.submit' && c.params.input_id === 'f-1')
      expect(followupCall?.params).toEqual({
        session_id: 'live-sess-1',
        text: 'Then summarize',
        input_id: 'f-1',
        queued: true,
      })
      expect(events.some(e => e.type === 'pending.changed' && e.items.some(i => i.id === 'f-1'))).toBe(true)

      // 4c. steer accepted while a followup is queued claims only the steer and keeps the queued followup
      steerReply = { status: 'queued', execution_generation: 5, authority_epoch: 1 }
      expect(await session.submit({ text: 'Mid-turn steer', clientMessageId: 's-4' }, 'steer')).toEqual({ accepted: true })
      expect(events.findLast(e => e.type === 'pending.changed')).toEqual({
        type: 'pending.changed',
        items: [{ id: 'f-1', text: 'Then summarize', placement: 'followup' }],
        claimed: ['s-4'],
      })

      // 5. cancel with non-empty tracked queue -> honest `unknown` with tracked ids
      expect(await session.cancel('interrupt')).toEqual({ stillQueued: ['f-1'], outcome: 'unknown' })

      // 6. cancel when RPC fails -> `failed`
      failInterrupt = true
      expect(await session.cancel('interrupt')).toEqual({ stillQueued: ['f-1'], outcome: 'failed' })
      failInterrupt = false

      // 7. canonical session.info reporting status: 'started' (non-steering) claims followup & emits user.message
      gateway.pushEvent({
        type: 'session.info',
        session_id: 'live-sess-1',
        seq: 20,
        payload: {
          running: true,
          pending_submissions: [{ admission_id: 'adm-q1', input_id: 'f-1', status: 'started', steering: false }],
        },
      })
      await waitFor(() => events.some(e => e.type === 'pending.changed' && e.claimed?.includes('f-1')))
      expect(events.some(e => e.type === 'user.message' && e.id === 'f-1')).toBe(true)
      expect(await session.cancel('interrupt')).toEqual({ stillQueued: [], outcome: 'confirmed' })

      // 8. now placement -> calls session.interrupt then prompt.submit and claims the preview
      const callsBeforeNow = gateway.rpcCalls.length
      expect(await session.submit({ text: 'Urgent pivot', clientMessageId: 'n-1' }, 'now')).toEqual({ accepted: true })
      const nowCalls = gateway.rpcCalls.slice(callsBeforeNow).map(c => c.method)
      expect(nowCalls).toEqual(['session.interrupt', 'prompt.submit'])
      expect(events.some(e => e.type === 'pending.changed' && e.claimed?.includes('n-1'))).toBe(true)

      // 9. turn placement -> claims the preview immediately
      expect(await session.submit({ text: 'Fresh turn', clientMessageId: 't-1' }, 'turn')).toEqual({ accepted: true })
      expect(events.some(e => e.type === 'pending.changed' && e.claimed?.includes('t-1'))).toBe(true)
    } finally {
      await session.dispose()
      await client.close()
    }
  })

  test('claims the first followup before its answer when admission events beat the submit continuation', async () => {
    const { gateway, client, lease } = makeHarness({ canonical: true })
    installDefaultCreateHandler(gateway)
    const session = await openHermesSession({ kind: 'create', cwd: '/workspace/app' }, makeHost(), { lease })
    const events: AgentEvent[] = []
    session.subscribe(batch => events.push(...batch))
    const push = (type: string, payload: Record<string, unknown>, admission_id?: string) =>
      gateway.pushEvent({ type, session_id: 'live-sess-1', payload, ...(admission_id && { admission_id }) })
    gateway.onRpc('prompt.submit', params => {
      const row = { admission_id: 'first-admission', input_id: params.input_id, status: 'queued' }
      push('session.info', { pending: [] }) // snapshot from before this admission
      push('session.info', { pending: [row] })
      push('message.start', {}, row.admission_id)
      push('session.info', { pending: [{ ...row, status: 'started' }] })
      return { status: 'queued', admission_id: row.admission_id }
    })
    try {
      await session.submit({ text: 'First question?', clientMessageId: 'first' }, 'followup')
      push('message.complete', { text: 'Answer', status: 'completed' }, 'first-admission')
      push('session.info', { pending: [] })
      const timeline = events.flatMap(e => {
        if (e.type === 'pending.changed') return e.claimed ?? e.items.map(i => `queued-${i.id}`)
        return ['user.message', 'turn.start', 'assistant.message'].includes(e.type) ? [e.type] : []
      })
      expect(timeline).toEqual(['queued-first', 'user.message', 'first', 'turn.start', 'assistant.message'])
    } finally {
      await session.dispose()
      await client.close()
    }
  })

  test('claims an unobserved admission from a fresh empty snapshot after submit', async () => {
    const { gateway, client, lease } = makeHarness({ canonical: true })
    installDefaultCreateHandler(gateway)
    gateway.onRpc('session.interrupt', () => ({ interrupted: true }))
    gateway.onRpc('prompt.submit', () => ({ status: 'queued', admission_id: 'unobserved' }))
    const session = await openHermesSession({ kind: 'create', cwd: '/workspace/app' }, makeHost(), { lease })
    const events: AgentEvent[] = []
    session.subscribe(batch => events.push(...batch))
    try {
      await session.submit({ text: 'Already consumed', clientMessageId: 'unobserved-input' }, 'followup')
      gateway.pushEvent({ type: 'session.info', session_id: 'live-sess-1', payload: { pending: [] } })
      expect(events.filter(e => e.type === 'user.message').map(e => e.id)).toEqual(['unobserved-input'])
      expect(await session.cancel('interrupt')).toEqual({ outcome: 'confirmed', stillQueued: [] })
    } finally {
      await session.dispose()
      await client.close()
    }
  })

  test('keeps a followup pending when a buffered snapshot predates its admission', async () => {
    const { gateway, client, lease } = makeHarness({ canonical: true })
    installDefaultCreateHandler(gateway)
    gateway.onRpc('session.interrupt', () => ({ interrupted: true }))
    const session = await openHermesSession({ kind: 'create', cwd: '/workspace/app' }, makeHost(), { lease })
    const events: AgentEvent[] = []
    session.subscribe(batch => events.push(...batch))
    gateway.onRpc('prompt.submit', () => {
      gateway.pushEvent({ type: 'session.info', session_id: 'live-sess-1', payload: { pending: [] } })
      return { status: 'queued', admission_id: 'waiting-admission' }
    })
    try {
      await session.submit({ text: 'Wait for my turn', clientMessageId: 'waiting' }, 'followup')
      expect(events.some(e => e.type === 'user.message')).toBe(false)
      expect(await session.cancel('interrupt')).toEqual({ outcome: 'unknown', stillQueued: ['waiting'] })
      gateway.pushEvent({
        type: 'message.start', session_id: 'live-sess-1', admission_id: 'waiting-admission', payload: {},
      })
      expect(events.filter(e => e.type === 'user.message').map(e => e.id)).toEqual(['waiting'])
      expect(await session.cancel('interrupt')).toEqual({ outcome: 'confirmed', stillQueued: [] })
    } finally {
      await session.dispose()
      await client.close()
    }
  })

  for (const placement of ['turn', 'now', 'followup'] as const) {
    test(`orders ${placement} input before a whole turn delivered before the submit response`, async () => {
      const { gateway, client, lease } = makeHarness({ canonical: true })
      installDefaultCreateHandler(gateway)
      gateway.onRpc('session.interrupt', () => ({ interrupted: true }))
      const session = await openHermesSession({ kind: 'create', cwd: '/workspace/app' }, makeHost(), { lease })
      const events: AgentEvent[] = []
      session.subscribe(batch => events.push(...batch))
      gateway.onRpc('prompt.submit', () => {
        // No pending snapshot: admission_id on message.start must be sufficient.
        gateway.pushEvent({ type: 'message.start', session_id: 'live-sess-1', admission_id: 'fast', payload: {} })
        gateway.pushEvent({
          type: 'message.complete', session_id: 'live-sess-1', admission_id: 'fast',
          payload: { text: 'Fast answer', status: 'completed' },
        })
        return { status: placement === 'followup' ? 'queued' : 'started', admission_id: 'fast' }
      })
      try {
        expect(await session.submit({ text: 'Quick question.', clientMessageId: 'fast-input' }, placement))
          .toEqual({ accepted: true })
        expect(events.filter(e => ['user.message', 'turn.start', 'assistant.message', 'turn.end'].includes(e.type))
          .map(e => e.type)).toEqual(['user.message', 'turn.start', 'assistant.message', 'turn.end'])
        expect(events.filter(e => e.type === 'user.message').map(e => e.id)).toEqual(['fast-input'])
        expect(await session.cancel('interrupt')).toEqual({ outcome: 'confirmed', stillQueued: [] })
      } finally {
        await session.dispose()
        await client.close()
      }
    })
  }

  test('orders an accepted steer before response text delivered ahead of its RPC reply', async () => {
    const { gateway, client, lease } = makeHarness({ canonical: true })
    installDefaultCreateHandler(gateway)
    const session = await openHermesSession({ kind: 'create', cwd: '/workspace/app' }, makeHost(), { lease })
    const events: AgentEvent[] = []
    session.subscribe(batch => events.push(...batch))
    gateway.pushEvent({ type: 'message.start', session_id: 'live-sess-1', payload: {} })
    gateway.onRpc('session.steer', () => {
      gateway.pushEvent({ type: 'message.delta', session_id: 'live-sess-1', payload: { text: 'New direction' } })
      return { status: 'queued', delivered: true }
    })
    try {
      expect(await session.submit({ text: 'Change direction', clientMessageId: 'steer-input' }, 'steer'))
        .toEqual({ accepted: true })
      expect(events.filter(e => ['user.message', 'assistant.delta'].includes(e.type)).map(e => e.type))
        .toEqual(['user.message', 'assistant.delta'])
    } finally {
      await session.dispose()
      await client.close()
    }
  })

  for (const failure of ['rejected', 'rpc-error'] as const) {
    test(`releases prior-turn events after a ${failure} followup without adding its input`, async () => {
      const { gateway, client, lease } = makeHarness({ canonical: true })
      installDefaultCreateHandler(gateway)
      gateway.onRpc('session.interrupt', () => ({ interrupted: true }))
      const session = await openHermesSession({ kind: 'create', cwd: '/workspace/app' }, makeHost(), { lease })
      const events: AgentEvent[] = []
      session.subscribe(batch => events.push(...batch))
      gateway.pushEvent({ type: 'message.start', session_id: 'live-sess-1', payload: {} })
      gateway.onRpc('prompt.submit', () => {
        gateway.pushEvent({
          type: 'message.complete', session_id: 'live-sess-1', payload: { text: 'Prior answer', status: 'completed' },
        })
        if (failure === 'rpc-error') throw new Error('submit failed')
        return { status: 'rejected' }
      })
      try {
        const submission = session.submit({ text: 'Undelivered', clientMessageId: 'failed-input' }, 'followup')
        if (failure === 'rpc-error') await expect(submission).rejects.toThrow('submit failed')
        else expect(await submission).toMatchObject({ accepted: false, dropped: true })
        expect(events.some(e => e.type === 'user.message')).toBe(false)
        expect(events.filter(e => e.type === 'assistant.message').map(e => e.blocks)).toEqual([[{ type: 'text', text: 'Prior answer' }]])
        expect(await session.cancel('interrupt')).toEqual({ outcome: 'confirmed', stillQueued: [] })
        // Subsequent live events still flow after the failed submission releases its hold.
        gateway.pushEvent({ type: 'message.start', session_id: 'live-sess-1', payload: {} })
        expect(events.filter(e => e.type === 'turn.start')).toHaveLength(2)
      } finally {
        await session.dispose()
        await client.close()
      }
    })
  }

  test('releases buffered approvals and deltas when a submit RPC times out', async () => {
    const { gateway, client, lease } = makeHarness({ canonical: true }, 25)
    installDefaultCreateHandler(gateway)
    const session = await openHermesSession({ kind: 'create', cwd: '/workspace/app' }, makeHost(), { lease })
    const events: AgentEvent[] = []
    session.subscribe(batch => events.push(...batch))
    gateway.pushEvent({ type: 'message.start', session_id: 'live-sess-1', payload: {} })
    gateway.onRpc('prompt.submit', () => {
      gateway.pushEvent({ type: 'message.delta', session_id: 'live-sess-1', payload: { text: 'Prior turn text' } })
      gateway.pushEvent({
        type: 'approval.request', session_id: 'live-sess-1',
        payload: { kind: 'approval', prompt_id: 'held-approval', execution_generation: 1, command: 'rm tmp' },
      })
      return new Promise(() => {})
    })
    try {
      await expect(session.submit({ text: 'Waiting', clientMessageId: 'timeout-input' }, 'followup'))
        .rejects.toThrow('Hermes RPC timed out after 25ms (prompt.submit)')
      expect(events.some(e => e.type === 'assistant.delta')).toBe(true)
      expect(session.capabilities.permissions!.pending().map(p => p.requestId)).toEqual(['held-approval'])
      expect(session.status).toBe('requires-action')
      expect(events.some(e => e.type === 'user.message')).toBe(false)
      gateway.pushEvent({ type: 'session.updated', session_id: 'live-sess-1', payload: { title: 'Still live' } })
      expect(events.some(e => e.type === 'session.title' && e.title === 'Still live')).toBe(true)
    } finally {
      await session.dispose()
      await client.close()
    }
  })

  for (const outcome of ['accepted', 'rpc-error'] as const) {
    test(`isolates buffered event errors from the ${outcome} submit result`, async () => {
      const { gateway, client, lease } = makeHarness({ canonical: true })
      installDefaultCreateHandler(gateway)
      const diagnostics: string[] = []
      let callsUntilThrow = 0
      const session = await openHermesSession({ kind: 'create', cwd: '/workspace/app' }, makeHost({
        debug: message => { diagnostics.push(message) },
      }), {
        lease,
        now: () => {
          if (callsUntilThrow > 0 && --callsUntilThrow === 0) throw new Error('event translation failed')
          return 123
        },
      })
      const events: AgentEvent[] = []
      session.subscribe(batch => events.push(...batch))
      gateway.onRpc('prompt.submit', () => {
        // Accepted submits timestamp user.message before replaying message.start.
        callsUntilThrow = outcome === 'accepted' ? 2 : 1
        gateway.pushEvent({ type: 'message.start', session_id: 'live-sess-1', payload: {} })
        gateway.pushEvent({ type: 'session.updated', session_id: 'live-sess-1', payload: { title: 'After bad event' } })
        if (outcome === 'rpc-error') throw new Error('original submit failure')
        return { status: 'started' }
      })
      try {
        const submission = session.submit({ text: 'Question', clientMessageId: 'replay-error' }, 'turn')
        if (outcome === 'rpc-error') await expect(submission).rejects.toThrow('original submit failure')
        else expect(await submission).toEqual({ accepted: true })
        expect(events.some(e => e.type === 'session.title' && e.title === 'After bad event')).toBe(true)
        expect(diagnostics.some(message => message.includes('message.start') && message.includes('event translation failed'))).toBe(true)
      } finally {
        await session.dispose()
        await client.close()
      }
    })
  }

  test('reconnects and fills missed events incrementally via session.events.since + approval.pending reconciliation', async () => {
    const { gateway, client, lease } = makeHarness({ canonical: true, replayEpoch: 'ep-1' })
    installDefaultCreateHandler(gateway)
    gateway.onRpc('session.events.since', () => ({
      events: [
        { type: 'message.delta', session_id: 'live-sess-1', seq: 2, payload: { text: ' world', turn_id: 't1', offset: 1 } },
        { type: 'message.complete', session_id: 'live-sess-1', seq: 3, payload: { text: 'Hello world', status: 'completed' } },
      ],
      latest_seq: 3,
      last_sequence: 3,
      truncated: false,
      snapshot_required: false,
      count: 2,
      epoch: 'ep-1',
      replay_epoch: 'ep-1',
      open_requests: [],
    }))
    gateway.onRpc('approval.pending', () => ({ approvals: [] }))

    const session = await openHermesSession({ kind: 'create', cwd: '/workspace/app' }, makeHost(), { lease })
    const events: AgentEvent[] = []
    session.subscribe(batch => events.push(...batch))

    try {
      gateway.pushEvent({ type: 'message.start', session_id: 'live-sess-1', seq: 1, payload: { turn_id: 't1' } })
      await waitFor(() => session.status === 'running')

      // Simulate transient disconnect and automatic reconnect
      gateway.dropCurrentConnection(1006, 'network flap')
      await waitFor(() => events.some(e => e.type === 'turn.end'))

      expect(gateway.rpcCalls.some(c => c.method === 'session.events.since')).toBe(true)
      expect(gateway.rpcCalls.some(c => c.method === 'approval.pending')).toBe(true)
      expect(events.some(e => e.type === 'assistant.message' && e.blocks.some(b => b.text === 'Hello world'))).toBe(true)
      expect(session.status).toBe('idle')
    } finally {
      await session.dispose()
      await client.close()
    }
  })

  test('falls back to full session.resume resnapshot when replay ring is truncated or epoch changes', async () => {
    const { gateway, client, lease } = makeHarness({ canonical: true, replayEpoch: 'ep-1' })
    installDefaultCreateHandler(gateway)
    gateway.onRpc('session.events.since', () => ({
      events: [],
      latest_seq: 500,
      truncated: true,
      snapshot_required: true,
      count: 0,
      epoch: 'ep-2',
      replay_epoch: 'ep-2',
      open_requests: [],
    }))
    gateway.onRpc('session.resume', () => ({
      session_id: 'live-sess-1',
      stored_session_id: 'stored-sess-1',
      subscription_id: 'sub-2',
      authority_epoch: 2,
      replay_epoch: 'ep-2',
      last_sequence: 500,
      execution_generation: 9,
      running: false,
      info: { cwd: '/workspace/app', model: 'claude-sonnet-4', title: 'Recovered Title', running: false },
      prompts: [
        {
          kind: 'approval',
          prompt_id: 'apr-after-restart',
          execution_generation: 9,
          command: 'git status',
          choices: ['once', 'deny'],
        },
      ],
    }))
    gateway.onRpc('approval.pending', () => ({
      approvals: [{ request_id: 'apr-after-restart', command: 'git status', choices: ['once', 'deny'] }],
    }))

    const session = await openHermesSession({ kind: 'create', cwd: '/workspace/app' }, makeHost(), { lease })
    const events: AgentEvent[] = []
    session.subscribe(batch => events.push(...batch))

    try {
      gateway.pushEvent({ type: 'message.start', session_id: 'live-sess-1', seq: 1, payload: { turn_id: 't1' } })
      await waitFor(() => session.status === 'running')

      // Gateway restarts with new epoch and truncated replay ring
      gateway.replayEpoch = 'ep-2'
      gateway.authorityEpoch = 2
      gateway.dropCurrentConnection(1006, 'gateway restarted')

      await waitFor(() => gateway.rpcCalls.some(c => c.method === 'session.resume'))
      await waitFor(() => session.capabilities.permissions!.pending().some(p => p.requestId === 'apr-after-restart'))

      // Stuck running turn was cleanly force-closed and title/approval synced
      expect(events.some(e => e.type === 'turn.end')).toBe(true)
      expect(events.some(e => e.type === 'session.title' && e.title === 'Recovered Title')).toBe(true)
      expect(session.status).toBe('requires-action')
    } finally {
      await session.dispose()
      await client.close()
    }
  })

  test('buffers live events arriving while session.events.since is in flight so missed seqs are never discarded', async () => {
    const { gateway, client, lease } = makeHarness({ canonical: true, replayEpoch: 'ep-1' })
    installDefaultCreateHandler(gateway)

    let resolveSince!: (value: unknown) => void
    gateway.onRpc('session.events.since', () => new Promise(resolve => {
      resolveSince = resolve
    }))
    gateway.onRpc('approval.pending', () => ({ approvals: [] }))

    const session = await openHermesSession({ kind: 'create', cwd: '/workspace/app' }, makeHost(), { lease })
    const deltas: string[] = []
    session.subscribe(batch => {
      for (const ev of batch) {
        if (ev.type === 'assistant.delta' && ev.delta.kind === 'text') deltas.push(ev.delta.text)
      }
    })

    try {
      gateway.pushEvent({ type: 'message.start', session_id: 'live-sess-1', seq: 1, payload: { turn_id: 't1' } })
      gateway.pushEvent({ type: 'message.delta', session_id: 'live-sess-1', seq: 2, payload: { text: 'A', turn_id: 't1', offset: 0 } })
      await waitFor(() => deltas.includes('A'))

      gateway.dropCurrentConnection(1006, 'flap')
      await waitFor(() => typeof resolveSince === 'function')

      // Live seq 4 arrives on the new socket BEFORE session.events.since resolves with seq 3 & 4!
      gateway.pushEvent({ type: 'message.delta', session_id: 'live-sess-1', seq: 4, payload: { text: 'C', turn_id: 't1', offset: 2 } })
      await new Promise(resolve => setTimeout(resolve, 10))
      expect(deltas).toEqual(['A'])

      resolveSince({
        events: [
          { type: 'message.delta', session_id: 'live-sess-1', seq: 3, payload: { text: 'B', turn_id: 't1', offset: 1 } },
          { type: 'message.delta', session_id: 'live-sess-1', seq: 4, payload: { text: 'C', turn_id: 't1', offset: 2 } },
        ],
        latest_seq: 4,
        last_sequence: 4,
        truncated: false,
        snapshot_required: false,
        count: 2,
        epoch: 'ep-1',
        replay_epoch: 'ep-1',
        open_requests: [],
      })

      await waitFor(() => deltas.length === 3)
      // Strict order A -> B -> C with zero dropped seq 3 and zero duplicate seq 4
      expect(deltas).toEqual(['A', 'B', 'C'])
    } finally {
      await session.dispose()
      await client.close()
    }
  })

  test('preserves strict FIFO ordering when live events arrive before subscribe backlog microtask drains', async () => {
    const { gateway, client, lease } = makeHarness({ canonical: true })
    installDefaultCreateHandler(gateway, {
      prompts: [{
        kind: 'approval',
        prompt_id: 'apr-init',
        execution_generation: 1,
        command: 'echo hi',
        choices: ['once', 'deny'],
      }],
    })

    const session = await openHermesSession({ kind: 'create', cwd: '/workspace/app' }, makeHost(), { lease })
    const orderedTypes: string[] = []
    session.subscribe(batch => {
      for (const ev of batch) orderedTypes.push(ev.type)
    })
    // Push approval.cancelled synchronously BEFORE the subscribe microtask drains!
    gateway.pushEvent({
      type: 'approval.cancelled',
      session_id: 'live-sess-1',
      payload: { session_id: 'live-sess-1', request_ids: ['apr-init'], cancelled_count: 1, reason: 'done' },
    })

    await waitFor(() => orderedTypes.includes('permission.settled'))
    expect(orderedTypes.indexOf('session.ready')).toBeLessThan(orderedTypes.indexOf('permission.request'))
    expect(orderedTypes.indexOf('permission.request')).toBeLessThan(orderedTypes.indexOf('permission.settled'))

    await session.dispose()
    await client.close()
  })

  test('clears active auto-compaction on idle resnapshot (no open turn) and on permanent disconnect', async () => {
    // 1. Idle resnapshot (`running: false`, step === 0)
    {
      const { gateway, client, lease } = makeHarness({ canonical: true, replayEpoch: 'ep-1' })
      installDefaultCreateHandler(gateway)
      gateway.onRpc('session.events.since', () => ({
        events: [],
        latest_seq: 10,
        truncated: true,
        snapshot_required: true,
        count: 0,
        epoch: 'ep-2',
        replay_epoch: 'ep-2',
        open_requests: [],
      }))
      gateway.onRpc('session.resume', () => ({
        session_id: 'live-sess-1',
        stored_session_id: 'stored-sess-1',
        subscription_id: 'sub-2',
        authority_epoch: 2,
        replay_epoch: 'ep-2',
        last_sequence: 10,
        execution_generation: 2,
        running: false,
        info: { cwd: '/workspace/app', model: 'claude-sonnet-4', running: false },
      }))
      gateway.onRpc('approval.pending', () => ({ approvals: [] }))
      gateway.onRpc('subagent.list', () => ({ subagents: [] }))

      const session = await openHermesSession({ kind: 'create', cwd: '/workspace/app' }, makeHost(), { lease })
      const events: AgentEvent[] = []
      session.subscribe(batch => events.push(...batch))

      try {
        gateway.pushEvent({
          type: 'status.update',
          session_id: 'live-sess-1',
          seq: 1,
          payload: { kind: 'compacting' },
        })
        await waitFor(() => events.some(e => e.type === 'compaction.start'))

        gateway.replayEpoch = 'ep-2'
        gateway.authorityEpoch = 2
        gateway.dropCurrentConnection(1006, 'gateway restarted during idle compaction')

        await waitFor(() => events.some(e => e.type === 'compaction.end'))
        expect(events.filter(e => e.type === 'compaction.end')).toMatchObject([{ type: 'compaction.end', ok: false }])
        expect(events.some(e => e.type === 'turn.end')).toBe(false)
      } finally {
        await session.dispose()
        await client.close()
      }
    }

    // 2. Permanent disconnect while auto-compacting with no open turn
    {
      const { gateway, client, lease } = makeHarness({ canonical: true })
      installDefaultCreateHandler(gateway)

      const session = await openHermesSession({ kind: 'create', cwd: '/workspace/app' }, makeHost(), { lease })
      const events: AgentEvent[] = []
      session.subscribe(batch => events.push(...batch))

      try {
        gateway.pushEvent({
          type: 'status.update',
          session_id: 'live-sess-1',
          seq: 1,
          payload: { kind: 'compacting' },
        })
        await waitFor(() => events.some(e => e.type === 'compaction.start'))

        gateway.nextAttachError = new GatewayAttachError('Gateway permanently unavailable', { recoverable: false })
        gateway.dropCurrentConnection(1006, 'fatal disconnect')

        await waitFor(() => events.some(e => e.type === 'compaction.end'))
        expect(events.filter(e => e.type === 'compaction.end')).toMatchObject([{ type: 'compaction.end', ok: false }])
        expect(events.some(e => e.type === 'turn.end')).toBe(false)
        expect(events.some(e => e.type === 'notice' && e.level === 'error')).toBe(true)
      } finally {
        await session.dispose()
        await client.close()
      }
    }
  })
})

describe('openHermesSession — Phase 3 capabilities & history integration', () => {
  test('skips failure ledger entries already settled in the resume transcript', async () => {
    const { gateway, client, lease } = makeHarness({ canonical: true })
    gateway.onRpc('session.resume', () => ({
      session_id: 'live-resume-1', stored_session_id: 'stored-resume-1', subscription_id: 'sub-r1',
      display_messages: [
        { role: 'tool', name: 'delegate_task', tool_call_id: 'spawn', content: JSON.stringify({
          status: 'dispatched', mode: 'background', delegation_id: 'batch', subagent_ids: ['child'], goals: ['Review'],
        }) },
        { role: 'user', text: '[ASYNC DELEGATION BATCH COMPLETE — batch]\n--- ✗ TASK 1/1: Review  (status=failed) ---\nTool failed' },
      ],
    }))
    gateway.onRpc('subagent.list', () => ({ subagents: [], delegations: [
      { delegation_id: 'batch', task_index: 0, status: 'failed', goal: 'Review', error: 'Tool failed' },
      { delegation_id: 'other', task_index: 0, status: 'failed', goal: 'Verify', error: 'Spawn failed' },
    ] }))
    gateway.onRpc('session.detach', () => ({ detached: true }))
    const session = await openHermesSession({ kind: 'resume', sessionId: 'stored-resume-1' }, makeHost(), { lease })
    try {
      const live: AgentEvent[] = []
      session.subscribe(events => live.push(...events))
      const history = await session.history()
      await waitFor(() => live.some(event => event.type === 'subagent.end'))
      const failures = [...history, ...live].filter(event => event.type === 'subagent.end')
      expect(failures.map(event => [event.agentId, event.status])).toEqual([['child', 'failed'], ['other-task-1', 'failed']])
    } finally {
      await session.dispose()
      await client.close()
    }
  })

  test('restores stored compaction checkpoints between resume messages across transcript pages', async () => {
    const { gateway, client, lease } = makeHarness({
      canonical: true,
      createParameters: ['request_id', 'source', 'cwd', 'cwd_explicit', 'client_env'],
    })
    const before = { role: 'user', row_id: 8, text: 'Before compaction' }
    const after = { role: 'user', row_id: 12, text: 'After compaction' }
    gateway.onRpc('session.resume', () => ({
      session_id: 'live-resume-1', stored_session_id: 'stored-resume-1', subscription_id: 'sub-r1',
      display_messages: [before, after, { role: 'assistant', text: 'Latest snapshot reply' }],
    }))
    gateway.onRpc('session.transcript', params => {
      expect(params.session_id).toBe('stored-resume-1')
      expect(params.order).toBe('latest')
      return params.cursor === 'older'
        ? { rows: [before, { role: 'system', row_kind: 'compaction', row_id: 12,
          text: 'Stored summary', compacted_messages: 8 }], next_cursor: null }
        : { rows: [after], next_cursor: 'older', reset: true }
    })
    gateway.onRpc('subagent.list', () => ({ subagents: [] }))
    gateway.onRpc('session.detach', () => ({ detached: true }))

    const session = await openHermesSession(
      { kind: 'resume', sessionId: 'stored-resume-1', cwd: '/workspace/app' },
      makeHost(),
      { lease, env: { PATH: '/usr/bin' } },
    )
    try {
      const resumeCall = gateway.rpcCalls.find(c => c.method === 'session.resume')
      expect(resumeCall?.params).toEqual({ session_id: 'stored-resume-1', display_projection: true })
      expect(resumeCall?.params).not.toHaveProperty('client_env')
      const events = await session.history()
      const messages = events.filter(event => event.type === 'user.message' || event.type === 'assistant.message')
      expect(messages).toMatchObject([
        { type: 'user.message', text: 'Before compaction', anchor: 'hermes-row-8' },
        { type: 'user.message', source: 'compaction', text: 'Stored summary', compactPreview: '8 messages compacted' },
        { type: 'user.message', text: 'After compaction', anchor: 'hermes-row-12' },
        { type: 'assistant.message', blocks: [{ type: 'text', text: 'Latest snapshot reply' }] },
      ])
      expect(new Set(messages.map(event => event.anchor)).size).toBe(messages.length)
    } finally {
      await session.dispose()
      await client.close()
    }
  })

  test('sequences live messages after the restored compaction history', async () => {
    const { gateway, client, lease } = makeHarness({ canonical: true })
    const message = { role: 'user', row_id: 12, text: 'Snapshot message' }
    gateway.onRpc('session.resume', () => ({
      session_id: 'live-resume-1', stored_session_id: 'stored-resume-1', subscription_id: 'sub-r1',
      display_messages: [message],
    }))
    gateway.onRpc('session.transcript', () => {
      gateway.pushEvent({ type: 'message.start', session_id: 'live-resume-1', payload: {} })
      gateway.pushEvent({ type: 'message.complete', session_id: 'live-resume-1', payload: { text: 'Live reply' } })
      return { rows: [{ role: 'system', row_kind: 'compaction', text: 'Stored summary' }, message] }
    })
    gateway.onRpc('subagent.list', () => ({ subagents: [] }))
    gateway.onRpc('session.detach', () => ({ detached: true }))

    const session = await openHermesSession(
      { kind: 'resume', sessionId: 'stored-resume-1', cwd: '/workspace/app' }, makeHost(), { lease },
    )
    try {
      const history = await session.history()
      const events: AgentEvent[] = []
      session.subscribe(batch => events.push(...batch))
      await waitFor(() => events.some(event => event.type === 'assistant.message'))
      const lastUser = history.findLast(event => event.type === 'user.message')!
      const liveReply = events.find(event => event.type === 'assistant.message')!
      expect(liveReply.seq).toBeGreaterThan(lastUser.seq)
    } finally {
      await session.dispose()
      await client.close()
    }
  })

  test('keeps resume history when the stored transcript fails after returning a page', async () => {
    const { gateway, client, lease } = makeHarness({ canonical: true })
    const message = { role: 'user', row_id: 12, text: 'Snapshot message' }
    gateway.onRpc('session.resume', () => ({
      session_id: 'live-resume-1', stored_session_id: 'stored-resume-1', subscription_id: 'sub-r1',
      display_messages: [message],
    }))
    gateway.onRpc('session.transcript', params => {
      if (params.cursor) throw new Error('Transcript page unavailable')
      return { rows: [{ role: 'system', row_kind: 'compaction', text: 'Partial result' }, message], next_cursor: 'older' }
    })
    gateway.onRpc('subagent.list', () => ({ subagents: [] }))
    gateway.onRpc('session.detach', () => ({ detached: true }))

    const session = await openHermesSession(
      { kind: 'resume', sessionId: 'stored-resume-1', cwd: '/workspace/app' }, makeHost(), { lease },
    )
    try {
      expect((await session.history()).filter(event => event.type === 'user.message')).toMatchObject([
        { source: 'user', text: 'Snapshot message' },
      ])
      expect(gateway.rpcCalls.filter(call => call.method === 'session.transcript')).toHaveLength(2)
    } finally {
      await session.dispose()
      await client.close()
    }
  })

  test('resolves session.history() before delivering live events when subscribe() is called first', async () => {
    const { gateway, client, lease } = makeHarness({ canonical: true })
    const message = { role: 'user', row_id: 12, text: 'Snapshot message' }
    gateway.onRpc('session.resume', () => ({
      session_id: 'live-resume-1', stored_session_id: 'stored-resume-1', subscription_id: 'sub-r1',
      display_messages: [message],
    }))
    gateway.onRpc('session.transcript', () => {
      gateway.pushEvent({ type: 'message.start', session_id: 'live-resume-1', payload: {} })
      gateway.pushEvent({ type: 'message.complete', session_id: 'live-resume-1', payload: { text: 'Live reply' } })
      return { rows: [{ role: 'system', row_kind: 'compaction', text: 'Stored summary' }, message] }
    })
    gateway.onRpc('subagent.list', () => ({ subagents: [] }))
    gateway.onRpc('session.detach', () => ({ detached: true }))

    const session = await openHermesSession(
      { kind: 'resume', sessionId: 'stored-resume-1', cwd: '/workspace/app' }, makeHost(), { lease },
    )
    try {
      const order: string[] = []
      const liveEvents: AgentEvent[] = []
      session.subscribe(batch => {
        for (const event of batch) {
          liveEvents.push(event)
          if (event.type === 'assistant.message') order.push('live')
        }
      })
      await waitFor(() => liveEvents.some(event => event.type === 'session.ready'))

      const history = await session.history()
      order.push('history')
      expect(order).toEqual(['history'])

      await waitFor(() => order.includes('live'))
      expect(order).toEqual(['history', 'live'])

      const historyMaxSeq = Math.max(
        ...history.flatMap(event => ('seq' in event && typeof event.seq === 'number' ? [event.seq] : [])),
      )
      const liveReply = liveEvents.find(event => event.type === 'assistant.message')!
      expect(liveReply.seq).toBeGreaterThan(historyMaxSeq)
    } finally {
      await session.dispose()
      await client.close()
    }
  })

  test('discards earlier pages when session.transcript returns reset: true on a non-first page', async () => {
    const { gateway, client, lease } = makeHarness({ canonical: true })
    const before = { role: 'user', row_id: 8, text: 'Before compaction' }
    const after = { role: 'user', row_id: 12, text: 'After compaction' }
    gateway.onRpc('session.resume', () => ({
      session_id: 'live-resume-1', stored_session_id: 'stored-resume-1', subscription_id: 'sub-r1',
      display_messages: [before, after, { role: 'assistant', text: 'Latest snapshot reply' }],
    }))
    gateway.onRpc('session.transcript', params => {
      if (!params.cursor) {
        return {
          rows: [
            { role: 'system', row_kind: 'compaction', row_id: 99, text: 'Stale summary', compacted_messages: 99 },
            { role: 'user', row_id: 100, text: 'Stale row' },
          ],
          next_cursor: 'page-2',
        }
      }
      if (params.cursor === 'page-2') {
        return { rows: [after], next_cursor: 'page-3', reset: true }
      }
      return {
        rows: [before, { role: 'system', row_kind: 'compaction', row_id: 12, text: 'Fresh summary', compacted_messages: 4 }],
        next_cursor: null,
      }
    })
    gateway.onRpc('subagent.list', () => ({ subagents: [] }))
    gateway.onRpc('session.detach', () => ({ detached: true }))

    const session = await openHermesSession(
      { kind: 'resume', sessionId: 'stored-resume-1', cwd: '/workspace/app' }, makeHost(), { lease },
    )
    try {
      const events = await session.history()
      const messages = events.filter(event => event.type === 'user.message' || event.type === 'assistant.message')
      expect(messages).toMatchObject([
        { type: 'user.message', text: 'Before compaction', anchor: 'hermes-row-8' },
        { type: 'user.message', source: 'compaction', text: 'Fresh summary', compactPreview: '4 messages compacted' },
        { type: 'user.message', text: 'After compaction', anchor: 'hermes-row-12' },
        { type: 'assistant.message', blocks: [{ type: 'text', text: 'Latest snapshot reply' }] },
      ])
      expect(messages.some(event => event.type === 'user.message' && event.text === 'Stale summary')).toBe(false)
    } finally {
      await session.dispose()
      await client.close()
    }
  })

  for (const failure of ['page-limit', 'malformed-rows'] as const) {
    test(`falls back to resume snapshot history when session.transcript hits ${failure}`, async () => {
      const { gateway, client, lease } = makeHarness({ canonical: true })
      const message = { role: 'user', row_id: 12, text: 'Snapshot message' }
      gateway.onRpc('session.resume', () => ({
        session_id: 'live-resume-1', stored_session_id: 'stored-resume-1', subscription_id: 'sub-r1',
        display_messages: [message],
      }))
      let pageCount = 0
      gateway.onRpc('session.transcript', () => {
        pageCount += 1
        if (failure === 'malformed-rows') return { rows: null, next_cursor: null }
        return {
          rows: [{ role: 'system', row_kind: 'compaction', text: `Page ${pageCount}` }],
          next_cursor: `cursor-${pageCount}`,
        }
      })
      gateway.onRpc('subagent.list', () => ({ subagents: [] }))
      gateway.onRpc('session.detach', () => ({ detached: true }))

      const session = await openHermesSession(
        { kind: 'resume', sessionId: 'stored-resume-1', cwd: '/workspace/app' }, makeHost(), { lease },
      )
      try {
        const history = await session.history()
        expect(history.filter(event => event.type === 'user.message')).toMatchObject([
          { source: 'user', text: 'Snapshot message' },
        ])
        expect(gateway.rpcCalls.filter(call => call.method === 'session.transcript')).toHaveLength(
          failure === 'page-limit' ? 40 : 1,
        )
      } finally {
        await session.dispose()
        await client.close()
      }
    })
  }

  test('holds live events during async session.history RPC when display_messages is absent', async () => {
    const { gateway, client, lease } = makeHarness({ canonical: false })
    gateway.onRpc('session.resume', () => ({
      session_id: 'live-resume-1',
      stored_session_id: 'stored-resume-1',
      running: false,
      message_count: 2,
      info: { cwd: '/workspace/app', model: 'gpt-5' },
    }))
    gateway.onRpc('session.history', () => {
      gateway.pushEvent({ type: 'message.start', session_id: 'live-resume-1', payload: {} })
      gateway.pushEvent({ type: 'message.complete', session_id: 'live-resume-1', payload: { text: 'Live after history' } })
      return {
        count: 2,
        messages: [
          { role: 'user', text: 'Earlier question' },
          { role: 'assistant', text: 'Earlier answer' },
        ],
      }
    })

    const session = await openHermesSession(
      { kind: 'resume', sessionId: 'stored-resume-1', cwd: '/workspace/app' }, makeHost(), { lease },
    )
    try {
      const order: string[] = []
      const liveEvents: AgentEvent[] = []
      session.subscribe(batch => {
        for (const event of batch) {
          liveEvents.push(event)
          if (event.type === 'assistant.message') order.push('live')
        }
      })
      await waitFor(() => liveEvents.some(event => event.type === 'session.ready'))

      const history = await session.history()
      order.push('history')
      expect(order).toEqual(['history'])

      await waitFor(() => order.includes('live'))
      expect(order).toEqual(['history', 'live'])

      const historyMaxSeq = Math.max(
        ...history.flatMap(event => ('seq' in event && typeof event.seq === 'number' ? [event.seq] : [])),
      )
      const liveReply = liveEvents.find(event => event.type === 'assistant.message')!
      expect(liveReply.seq).toBeGreaterThan(historyMaxSeq)
    } finally {
      await session.dispose()
      await client.close()
    }
  })

  test('restores tool outputs on the resume display timeline', async () => {
    const { gateway, client, lease } = makeHarness({ canonical: true })
    const readText = '1|First line\n2|Second line'
    const terminalText = 'first output\nsecond output\n'
    const displayDiff = '@@ -1 +1 @@\n-before\n+after'
    gateway.onRpc('session.resume', () => ({
      session_id: 'live-resume-1',
      stored_session_id: 'stored-resume-1',
      subscription_id: 'sub-r1',
      running: false,
      display_messages: [
        { role: 'user', display_kind: 'steer', row_id: 8, text: 'Use the second file' },
        { role: 'tool', name: 'read_file', args: { path: 'notes.txt' }, tool_call_id: 'read' },
        { role: 'tool', name: 'terminal', args: { command: 'ls' }, tool_call_id: 'run' },
        { role: 'tool', name: 'patch', args: { path: 'notes.txt' }, tool_call_id: 'edit',
          content: JSON.stringify({ diff: displayDiff }) },
        { role: 'assistant', row_id: 12, text: 'Done' },
      ],
      messages: [
        { role: 'user', content: '[System: Mid-turn steering] Use the second file' },
        { role: 'user', display_kind: 'hidden', content: 'Internal trigger' },
        { role: 'tool', tool_call_id: 'read', content: JSON.stringify({ content: readText }) },
        { role: 'tool', tool_call_id: 'run', content: JSON.stringify({ output: terminalText, exit_code: 0 }) },
        { role: 'tool', tool_call_id: 'edit', content: JSON.stringify({ diff: 'Raw diff' }) },
        { role: 'assistant', content: 'Done' },
      ],
    }))
    gateway.onRpc('subagent.list', () => ({ subagents: [] }))
    gateway.onRpc('session.detach', () => ({ detached: true }))

    const session = await openHermesSession(
      { kind: 'resume', sessionId: 'stored-resume-1', cwd: '/workspace/app' }, makeHost(), { lease },
    )
    try {
      const events = await session.history()
      expect(events.filter(event => event.type === 'user.message' || event.type === 'assistant.message')).toMatchObject([
        { type: 'user.message', anchor: 'hermes-row-8', text: 'Use the second file' },
        { type: 'assistant.message', anchor: 'hermes-row-12', blocks: [{ type: 'text', text: 'Done' }] },
      ])
      expect(events.filter(event => event.type === 'tool.result')).toMatchObject([
        { callId: 'read', text: readText, presentation: { card: 'read', content: [{ type: 'text', text: readText }] } },
        { callId: 'run', text: terminalText, presentation: { card: 'terminal', output: terminalText, exitCode: 0 } },
        { callId: 'edit', text: displayDiff, presentation: { card: 'diff' } },
      ])
      expect(gateway.rpcCalls.some(call => call.method === 'session.history')).toBe(false)
    } finally {
      await session.dispose()
      await client.close()
    }
  })

  test('restores tool outputs on the session.history fallback timeline', async () => {
    const { gateway, client, lease } = makeHarness({ canonical: true })
    const readText = '1|Stored contents'
    gateway.onRpc('session.resume', () => ({
      session_id: 'live-resume-1',
      stored_session_id: 'stored-resume-1',
      subscription_id: 'sub-r1',
      running: false,
      messages: [{ role: 'tool', tool_call_id: 'read', content: JSON.stringify({ content: readText }) }],
    }))
    gateway.onRpc('session.history', () => ({
      messages: [{ role: 'tool', tool_call_id: 'read', name: 'read_file', args: { path: 'notes.txt' } }],
    }))
    gateway.onRpc('subagent.list', () => ({ subagents: [] }))
    gateway.onRpc('session.detach', () => ({ detached: true }))

    const session = await openHermesSession(
      { kind: 'resume', sessionId: 'stored-resume-1', cwd: '/workspace/app' }, makeHost(), { lease },
    )
    try {
      const events = await session.history()
      expect(events.filter(event => event.type === 'tool.result')).toMatchObject([
        { callId: 'read', text: readText, presentation: { card: 'read', path: 'notes.txt' } },
      ])
    } finally {
      await session.dispose()
      await client.close()
    }
  })

  test('resumes session, replays session.history via transcript pager, and seeds live turn/seq counters', async () => {
    const { gateway, client, lease } = makeHarness({ canonical: true })
    const messages = Array.from({ length: 24 }, (_, idx) => [
      { role: 'user', text: `User turn ${idx + 1}`, row_id: idx * 2 + 1, timestamp: 1_700_000_000 + idx * 10 },
      { role: 'assistant', text: `Assistant reply ${idx + 1}`, row_id: idx * 2 + 2, timestamp: 1_700_000_005 + idx * 10 },
    ]).flat()

    gateway.onRpc('session.resume', () => ({
      session_id: 'live-resume-1',
      stored_session_id: 'stored-resume-1',
      subscription_id: 'sub-r1',
      authority_epoch: gateway.authorityEpoch,
      replay_epoch: gateway.replayEpoch,
      last_sequence: 10,
      revision: 3,
      execution_generation: 2,
      running: false,
      message_count: messages.length,
      info: {
        cwd: '/workspace/app',
        model: 'claude-sonnet-4',
        provider: 'anthropic',
        reasoning_effort: 'medium',
        context_window: 200_000,
      },
    }))
    gateway.onRpc('session.history', () => ({ count: messages.length, messages }))
    gateway.onRpc('subagent.list', () => ({ subagents: [] }))
    gateway.onRpc('session.detach', () => ({ detached: true }))

    const session = await openHermesSession(
      { kind: 'resume', sessionId: 'stored-resume-1', cwd: '/workspace/app' },
      makeHost(),
      { lease },
    )

    try {
      const initial = await session.history()
      // Initial window holds the newest 20 turns (turns 5..24)
      const initialUsers = initial.filter(e => e.type === 'user.message').map(e => e.text)
      expect(initialUsers).toHaveLength(20)
      expect(initialUsers[0]).toBe('User turn 5')
      expect(initialUsers[19]).toBe('User turn 24')

      // Synchronous transcript capability exposes full record + older slice
      const fullRecord = session.capabilities.transcript!.record()
      expect(fullRecord?.filter(e => e.type === 'user.message')).toHaveLength(24)
      expect(session.capabilities.transcript!.hasOlder()).toBe(true)
      const older = session.capabilities.transcript!.older()
      expect(older.filter(e => e.type === 'user.message').map(e => e.text)).toEqual([
        'User turn 1',
        'User turn 2',
        'User turn 3',
        'User turn 4',
      ])
      expect(session.capabilities.transcript!.hasOlder()).toBe(false)

      // Subsequent live turn must continue with turn > 24 and seq > max replayed seq
      const liveEvents: AgentEvent[] = []
      session.subscribe(batch => liveEvents.push(...batch))
      gateway.pushEvent({ type: 'message.start', session_id: 'live-resume-1', seq: 11, payload: { turn_id: 'live-1' } })
      gateway.pushEvent({ type: 'message.complete', session_id: 'live-resume-1', seq: 12, payload: { text: 'Live follow-up' } })
      await waitFor(() => liveEvents.some(e => e.type === 'assistant.message'))

      const liveTurnStart = liveEvents.find(e => e.type === 'turn.start')
      expect(liveTurnStart?.type === 'turn.start' && liveTurnStart.turn).toBe(25)
      const liveAssistant = liveEvents.find(e => e.type === 'assistant.message')
      expect(liveAssistant?.type === 'assistant.message' && liveAssistant.seq).toBeGreaterThan(48)
    } finally {
      await session.dispose()
      await client.close()
    }
  })

  test('integrates clarify questions (canonical + ServerRequest), requires-action status, and dispose withdrawal', async () => {
    const { gateway, client, lease } = makeHarness({ canonical: true })
    installDefaultCreateHandler(gateway, { revision: 1 })
    gateway.onRpc('clarify.respond', params => ({ status: 'resolved', prompt_id: params.prompt_id }))
    gateway.onRpc('clarify.lock', params => ({
      status: 'ok',
      remaining: params.question_id === 'q1' ? ['q2'] : [],
    }))
    gateway.onRpc('session.detach', () => ({ detached: true }))

    const session = await openHermesSession({ kind: 'create', cwd: '/workspace/app' }, makeHost(), { lease })
    const events: AgentEvent[] = []
    session.subscribe(batch => events.push(...batch))
    await waitFor(() => events.some(e => e.type === 'session.ready'))

    try {
      // 1. Canonical clarify.request -> requires-action -> respond -> idle
      gateway.pushEvent({
        type: 'clarify.request',
        session_id: 'live-sess-1',
        seq: 1,
        payload: {
          kind: 'clarify',
          prompt_id: 'cl-1',
          execution_generation: 1,
          question: 'Pick languages',
          choices: ['TS', 'Rust', 'Go'],
          multi_select: true,
        },
      })
      await waitFor(() => events.some(e => e.type === 'question.request' && e.request.requestId === 'cl-1'))
      expect(session.status).toBe('requires-action')

      session.capabilities.questions!.respond('cl-1', { answers: [{ selected: ['TS', 'Go'] }] })
      await waitFor(() => events.some(e => e.type === 'question.settled' && e.requestId === 'cl-1'))
      expect(session.status).toBe('idle')

      const clarifyCall = gateway.rpcCalls.find(c => c.method === 'clarify.respond')
      expect(clarifyCall?.params).toEqual({
        session_id: 'live-sess-1',
        execution_generation: 1,
        prompt_id: 'cl-1',
        answer: '["TS","Go"]',
      })

      // 2. Multi-question ServerRequest clarify -> clarify.lock sequence
      void gateway.sendServerRequest('srq-q1', 'clarify', {
        session_id: 'live-sess-1',
        questions: [
          { qid: 'q1', question: 'Env?', choices: ['dev', 'prod'] },
          { qid: 'q2', question: 'Region?', choices: ['us', 'eu'] },
        ],
      })
      await waitFor(() => events.some(e => e.type === 'question.request' && e.request.requestId === 'srq-q1'))
      expect(session.status).toBe('requires-action')

      session.capabilities.questions!.respond('srq-q1', {
        answers: [{ selected: ['prod'] }, { selected: ['eu'] }],
      })
      await waitFor(() => events.some(e => e.type === 'question.settled' && e.requestId === 'srq-q1'))
      const locks = gateway.rpcCalls.filter(c => c.method === 'clarify.lock').map(c => c.params)
      expect(locks).toEqual([
        { request_id: 'srq-q1', question_id: 'q1', answer: 'prod' },
        { request_id: 'srq-q1', question_id: 'q2', answer: 'eu' },
      ])
    } finally {
      await session.dispose()
      await client.close()
    }
  })

  test('wires canonical mutate fence retry, slash dispatch, image upload, sideQuery, subagents, context, mcp, and diagnostics', async () => {
    const { gateway, client, lease } = makeHarness({ canonical: true })
    installDefaultCreateHandler(gateway, {
      revision: 1,
      messages: [
        { role: 'user', text: 'initial question', row_id: 42, timestamp: 1_700_000_000 },
      ],
    })
    gateway.onRpc('session.detach', () => ({ detached: true }))

    let mutateAttempts = 0
    gateway.onRpc('session.mutate', params => {
      mutateAttempts += 1
      if (params.operation === 'model' && params.expected_revision === 1) {
        throw {
          code: 4009,
          message: 'revision conflict',
          data: { reason: 'revision_conflict', revision: 4, execution_generation: 3 },
        }
      }
      if (params.operation === 'model') {
        return {
          session_id: 'live-sess-1',
          operation: 'model',
          revision: 5,
          execution_generation: 3,
          model: (params.payload as { model: string }).model,
          provider: 'openai',
        }
      }
      if (params.operation === 'reasoning') {
        return { session_id: 'live-sess-1', operation: 'reasoning', revision: 6, execution_generation: 3, effort: 'high' }
      }
      if (params.operation === 'rename') {
        return { session_id: 'live-sess-1', operation: 'rename', revision: 7, title: (params.payload as { title: string }).title }
      }
      if (params.operation === 'compress') {
        return {
          session_id: 'live-sess-1',
          operation: 'compress',
          revision: 8,
          execution_generation: 3,
          before_tokens: 80_000,
          after_tokens: 18_000,
          summary: { headline: 'Compressed 40 messages' },
        }
      }
      if (params.operation === 'branch') {
        return {
          session_id: 'live-sess-1',
          operation: 'branch',
          revision: 9,
          execution_generation: 3,
          branched_session_id: 'branch-child-1',
        }
      }
      return { revision: 10 }
    })

    gateway.onRpc('commands.catalog', () => ({
      pairs: [
        ['/model', 'conflict with dsh-TUI'],
        ['/memory', 'Inspect Hermes memory'],
        ['/plan-review', 'Run plan review'],
      ],
    }))
    gateway.onRpc('command.dispatch', params => {
      if (params.name === 'memory') return { type: 'exec', output: 'Memory entries: 4' }
      return { type: 'send', message: 'Expanded plan review prompt' }
    })
    gateway.onRpc('image.attach_bytes', params => ({
      attached: true,
      path: `/cache/${params.filename}`,
      mime: 'image/png',
      count: 1,
    }))
    gateway.onRpc('prompt.submit', () => ({ status: 'started', admission_id: 'adm-img', execution_generation: 4 }))
    gateway.onRpc('prompt.btw', () => {
      setTimeout(() => {
        gateway.pushEvent({
          type: 'btw.complete',
          session_id: 'live-sess-1',
          payload: { task_id: 'btw-1', question: 'quick?', text: 'Side answer!' },
        })
      }, 5)
      return { task_id: 'btw-1' }
    })
    gateway.onRpc('subagent.interrupt', params => ({ found: true, subagent_id: params.subagent_id }))
    gateway.onRpc('session.stats', () => ({ context_tokens: 12_000, context_length: 200_000 }))
    gateway.onRpc('session.context_breakdown', () => ({
      categories: [{ id: 'system', label: 'System', tokens: 3000 }],
      context_files: [{ path: 'AGENTS.md', est_tokens: 900 }],
    }))
    gateway.onRpc('mcp.servers.status', () => ({
      servers: [{ name: 'github', status: 'connected', tools: 8, needs_auth: false }],
    }))

    const session = await openHermesSession({ kind: 'create', cwd: '/workspace/app' }, makeHost(), { lease })
    const events: AgentEvent[] = []
    session.subscribe(batch => events.push(...batch))
    await waitFor(() => events.some(e => e.type === 'session.ready'))

    try {
      // Model switch retries once after revision_conflict and adopts fresh fences
      const switchRes = await session.capabilities.models!.set({ model: 'gpt-5', provider: 'openai' })
      expect(switchRes).toEqual({ kind: 'switched' })
      expect(mutateAttempts).toBe(2)
      expect(session.capabilities.models!.current()).toEqual({ model: 'gpt-5', provider: 'openai' })

      // Effort, rename, compact, fork (with durable anchor row_id = 42)
      await session.capabilities.effort!.set('high')
      expect(session.capabilities.effort!.current()).toBe('high')
      await session.capabilities.rename!.rename('Phase 3 Session')
      await session.capabilities.compact!.run()
      const forked = await session.capabilities.fork!.fork('hermes-row-42', 'Branch A')
      expect(forked).toEqual({ backendId: 'hermes', sessionId: 'branch-child-1' })
      const branchCall = gateway.rpcCalls.find(c => c.method === 'session.mutate' && c.params.operation === 'branch')
      expect(branchCall?.params.payload).toEqual({ title: 'Branch A', through_message_id: 42 })

      // Commands: conflict filtered, /memory emits command-output on followup (dsh-TUI default submit placement!),
      // and /plan-review rewrites to prompt.submit
      const cmds = await session.capabilities.commands!.list()
      expect(cmds.map(c => c.name)).toEqual(['memory', 'plan-review'])

      const execRes = await session.submit({ text: '/memory', clientMessageId: 'cmd-1' }, 'followup')
      expect(execRes).toEqual({ accepted: true })
      expect(events.some(e => e.type === 'user.message' && e.source === 'command-output' && e.displayLive === true && e.text === 'Memory entries: 4')).toBe(true)

      const rewrittenRes = await session.submit({ text: '/plan-review', clientMessageId: 'cmd-2' }, 'followup')
      expect(rewrittenRes).toEqual({ accepted: true })
      const rewrittenSubmit = gateway.rpcCalls.find(c => c.method === 'prompt.submit' && c.params.input_id === 'cmd-2')
      expect(rewrittenSubmit?.params.text).toBe('Expanded plan review prompt')

      const diagLinesBeforeReset = session.capabilities.diagnostics!.lines()
      expect(diagLinesBeforeReset.some(l => l.includes('canonical'))).toBe(true)
      expect(diagLinesBeforeReset.some(l => l.includes('gpt-5'))).toBe(true)
      expect(diagLinesBeforeReset.some(l => l.includes('high'))).toBe(true)

      // Resetting reasoning_effort to null/empty via session.info clears currentEffort & emits effort.changed(null)
      gateway.pushEvent({
        type: 'session.info',
        session_id: 'live-sess-1',
        payload: { reasoning_effort: null },
      })
      await waitFor(() => events.some(e => e.type === 'effort.changed' && e.effort === null))
      expect(session.capabilities.effort!.current()).toBeUndefined()

      // Image upload + canonical attachments in prompt.submit
      const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
      const img: ImageRef = {
        id: 'img-1',
        width: 10,
        height: 10,
        name: 'shot.png',
        mediaType: 'image/png',
        read: async () => pngBytes,
      }
      const steerImg = await session.submit({ text: 'steer', images: [img], clientMessageId: 'img-steer' }, 'steer')
      expect(steerImg).toMatchObject({ accepted: false, dropped: true })

      const imgRes = await session.submit({ text: 'inspect', images: [img], clientMessageId: 'img-turn' }, 'turn')
      expect(imgRes).toEqual({ accepted: true })
      const imgSubmit = gateway.rpcCalls.find(c => c.method === 'prompt.submit' && c.params.input_id === 'img-turn')
      expect(imgSubmit?.params.attachments).toEqual([{ path: '/cache/shot.png', mime: 'image/png' }])

      // SideQuery
      const sideRes = await session.capabilities.sideQuery!.ask('quick?')
      expect(sideRes).toEqual({ answer: 'Side answer!' })

      // Subagents event translation & interrupt
      gateway.pushEvent({
        type: 'subagent.start',
        session_id: 'live-sess-1',
        payload: { subagent_id: 'sub-1', goal: 'Explore docs', model: 'gpt-5', depth: 1 },
      })
      await waitFor(() => events.some(e => e.type === 'subagent.start' && e.agentId === 'sub-1'))
      expect(await session.capabilities.subagents!.interrupt('sub-1')).toBe(true)

      // Context, MCP, Diagnostics
      const ctxFull = await session.capabilities.context!.usage('full')
      expect(ctxFull.used).toBe(12_000)
      expect(ctxFull.categories).toEqual([{ name: 'System', tokens: 3000, kind: 'used' }])
      expect(ctxFull.files).toEqual([{ path: 'AGENTS.md', tokens: 900 }])

      const mcpList = await session.capabilities.mcp!.status()
      expect(mcpList).toEqual([{ name: 'github', status: 'connected', toolCount: 8 }])

      const diagLines = session.capabilities.diagnostics!.lines()
      expect(diagLines.some(l => l.includes('canonical'))).toBe(true)
      expect(diagLines.some(l => l.includes('gpt-5'))).toBe(true)
      expect(diagLines.some(l => l.includes('Reasoning effort · —'))).toBe(true)
    } finally {
      await session.dispose()
      await client.close()
    }
  })

  test('normalizes missing or empty clientMessageId consistently across prompt.submit, user.message, trackedQueue, and cancel', async () => {
    const { gateway, client, lease } = makeHarness({ canonical: true })
    installDefaultCreateHandler(gateway, { execution_generation: 2 })
    let nextGenId = 0
    const submittedInputs: Array<{ input_id?: unknown; queued?: unknown }> = []
    gateway.onRpc('prompt.submit', params => {
      submittedInputs.push({ input_id: params.input_id, queued: params.queued })
      return params.queued
        ? { status: 'queued', execution_generation: 2 }
        : { status: 'started', execution_generation: 2 }
    })
    gateway.onRpc('session.interrupt', () => ({ status: 'interrupted', execution_generation: 2 }))

    const session = await openHermesSession(
      { kind: 'create', cwd: '/workspace/app' },
      makeHost(),
      { lease, requestIdGenerator: () => `gen-${++nextGenId}` },
    )
    const events: AgentEvent[] = []
    session.subscribe(batch => events.push(...batch))
    await waitFor(() => events.some(e => e.type === 'session.ready'))

    try {
      const turnRes = await session.submit({ text: 'first turn', clientMessageId: '' }, 'turn')
      expect(turnRes).toEqual({ accepted: true })

      const followRes = await session.submit({ text: 'queued follow-up', clientMessageId: '   ' }, 'followup')
      expect(followRes).toEqual({ accepted: true })

      expect(submittedInputs).toHaveLength(2)
      const turnId = submittedInputs[0]!.input_id
      const followId = submittedInputs[1]!.input_id
      expect(typeof turnId).toBe('string')
      expect(typeof followId).toBe('string')
      expect(turnId).not.toBe('')
      expect(followId).not.toBe('')
      expect(turnId).not.toBe(followId)

      const userMsg = events.find(e => e.type === 'user.message')
      expect(userMsg).toMatchObject({ type: 'user.message', id: turnId, anchor: `user-${String(turnId)}` })

      const pendingEvt = events.findLast(e => e.type === 'pending.changed')
      expect(pendingEvt).toMatchObject({
        type: 'pending.changed',
        items: [{ id: followId, text: 'queued follow-up', placement: 'followup' }],
      })

      const receipt = await session.cancel('interrupt')
      expect(receipt).toEqual({ outcome: 'unknown', stillQueued: [String(followId)] })
    } finally {
      await session.dispose()
      await client.close()
    }
  })

  test('omits client_env on canonical session.create without a creation contract', async () => {
    const { gateway, client, lease } = makeHarness({ canonical: true })
    gateway.onRpc('runtime.describe', () => ({ authority_epoch: gateway.authorityEpoch }))
    installDefaultCreateHandler(gateway)
    gateway.onRpc('session.detach', () => ({ detached: true }))

    const session = await openHermesSession(
      { kind: 'create', cwd: '/workspace/app' }, makeHost(), { lease, env: { PATH: '/usr/bin' } },
    )
    try {
      expect(client.isCanonical).toBe(true)
      expect(client.creationContract).toBeUndefined()
      const createCall = gateway.rpcCalls.find(c => c.method === 'session.create')
      expect(createCall?.params).toMatchObject({ source: 'tui', cwd: '/workspace/app', cwd_explicit: true })
      expect(createCall?.params).not.toHaveProperty('client_env')
    } finally {
      await session.dispose()
      await client.close()
    }
  })

  test('forwards filtered client_env on canonical session.create when advertised and omits it when not', async () => {
    const configYaml = [
      'terminal:',
      '  client_env_passthrough:',
      '    - REX_SESSION',
      '    - REX_BLOCK',
      '    - REX_SERVER',
      '    - REX_BIN_DIR',
      '    - REX_TOKEN',
    ].join('\n')
    const clientEnvDeps = {
      homedir: () => '/home/tester',
      platform: 'linux' as const,
      existsSync: () => false,
      readFileSync: () => configYaml,
    }
    const env: NodeJS.ProcessEnv = {
      PATH: '/usr/local/bin:/usr/bin',
      NODE_ENV: 'production',
      NODE_AUTH_TOKEN: 'secret-npm-token',
      OPENAI_API_KEY: 'sk-secret',
      HERMES_HOME: '/home/tester/.hermes',
      HERMES_INFERENCE_PROVIDER: 'anthropic',
      REX_SESSION: 'sess-42',
      REX_BLOCK: 'blk-7',
      REX_SERVER: 'unix:///tmp/rex.sock',
      REX_BIN_DIR: '/opt/rex/bin',
      REX_TOKEN: 'secret-rex-token',
      UNRELATED_VAR: 'ignored',
    }

    // 1. Advertises client_env -> attaches filtered allowlist including REX_*
    const withEnv = makeHarness({
      canonical: true,
      createParameters: ['request_id', 'source', 'cwd', 'cwd_explicit', 'client', 'client_env'],
    })
    installDefaultCreateHandler(withEnv.gateway)
    withEnv.gateway.onRpc('session.detach', () => ({ detached: true }))

    const sessionWithEnv = await openHermesSession(
      { kind: 'create', cwd: '/workspace/app' },
      makeHost({ appVersion: '0.20.2' }),
      { lease: withEnv.lease, env, clientEnvDeps },
    )
    try {
      const createCall = withEnv.gateway.rpcCalls.find(c => c.method === 'session.create')
      expect(createCall?.params).toMatchObject({
        source: 'tui',
        cwd: '/workspace/app',
        cwd_explicit: true,
        client: { name: 'dsh-tui-hermes', version: '0.20.2' },
        client_env: {
          HERMES_INFERENCE_PROVIDER: 'anthropic',
          NODE_ENV: 'production',
          PATH: '/usr/local/bin:/usr/bin',
          REX_BIN_DIR: '/opt/rex/bin',
          REX_BLOCK: 'blk-7',
          REX_SERVER: 'unix:///tmp/rex.sock',
          REX_SESSION: 'sess-42',
        },
      })
      const forwarded = createCall?.params.client_env as Record<string, string>
      expect(forwarded.OPENAI_API_KEY).toBeUndefined()
      expect(forwarded.NODE_AUTH_TOKEN).toBeUndefined()
      expect(forwarded.REX_TOKEN).toBeUndefined()
      expect(forwarded.HERMES_HOME).toBeUndefined()
      expect(forwarded.UNRELATED_VAR).toBeUndefined()
    } finally {
      await sessionWithEnv.dispose()
      await withEnv.client.close()
    }
    expect(withEnv.gateway.rpcCalls.some(c => c.method === 'session.close')).toBe(false)

    // 2. Does NOT advertise client_env -> omits client_env completely
    const withoutEnv = makeHarness({
      canonical: true,
      createParameters: ['request_id', 'source', 'cwd', 'cwd_explicit', 'client'],
    })
    installDefaultCreateHandler(withoutEnv.gateway)
    const sessionWithoutEnv = await openHermesSession(
      { kind: 'create', cwd: '/workspace/app' },
      makeHost(),
      { lease: withoutEnv.lease, env, clientEnvDeps },
    )
    try {
      const createCall = withoutEnv.gateway.rpcCalls.find(c => c.method === 'session.create')
      expect(createCall?.params.client_env).toBeUndefined()
      expect(createCall?.params).toMatchObject({
        source: 'tui',
        cwd: '/workspace/app',
        cwd_explicit: true,
      })
    } finally {
      await sessionWithoutEnv.dispose()
      await withoutEnv.client.close()
    }
  })
})
