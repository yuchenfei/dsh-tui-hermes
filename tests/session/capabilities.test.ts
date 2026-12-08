import { afterEach, describe, expect, test } from 'bun:test'
import type { AgentEvent, AgentEventMeta, BackendLocale, ImageRef } from '../../src/contracts/dsh-tui.js'
import { createHermesGatewayClient, type HermesGatewayClient } from '../../src/hermes/ws-client.js'
import { createHermesCapabilities, DSH_TUI_CONFLICT_COMMANDS, HERMES_IMAGE_LIMITS, type HermesCapabilitiesDeps } from '../../src/session/capabilities.js'
import { createMockGateway } from '../helpers/mock-gateway.js'

const clients: HermesGatewayClient[] = []
afterEach(async () => {
  await Promise.all(clients.splice(0).map(client => client.close()))
})

async function fixture(canonical = true, overrides: Partial<HermesCapabilitiesDeps> = {}) {
  const gateway = createMockGateway({ canonical })
  const client = createHermesGatewayClient({
    attach: gateway.attach, WebSocketCtor: gateway.WebSocketCtor, heartbeatIntervalMs: 0,
  })
  clients.push(client)
  await client.connect()
  let seq = 0
  const state = {
    model: 'initial', provider: 'original' as string | undefined, effort: 'low' as string | undefined,
    title: undefined as string | undefined, locale: 'en' as BackendLocale, disposed: false,
  }
  const batches: { events: readonly AgentEvent[]; wake: AgentEventMeta['wake'] }[] = []
  const controller = createHermesCapabilities({
    client, sessionId: 'live', storedSessionId: 'stored', cwd: '/project',
    locale: () => state.locale, debug: () => {}, emit: (events, wake) => batches.push({ events, wake }),
    now: () => 1234, nextSeq: () => ++seq, isDisposed: () => state.disposed,
    getModel: () => state.model, setModel: (model, provider) => { state.model = model; state.provider = provider },
    getProvider: () => state.provider,
    getEffort: () => state.effort, setEffort: effort => { state.effort = effort },
    getTitle: () => state.title, setTitle: title => { state.title = title },
    getContextWindow: () => 8192, getRevision: () => 7, getExecutionGeneration: () => 11,
    getAnchorRowId: anchor => anchor === 'anchor' ? 41 : undefined,
    getAnchorCount: anchor => anchor === 'anchor' ? 3 : undefined,
    getRewindHistory: () => ({ livePrompts: new Map(), initialRowId: 0, initialCount: 0 }),
    getCurrentPendingItems: () => [{ id: 'pending', text: 'later', placement: 'followup' }],
    isDelegationSettledInHistory: () => false,
    mutate: (operation, payload, options) => client.request('session.mutate', { operation, payload, ...options }),
    getDiagnosticsInfo: () => ({ profileId: 'profile-1', instanceId: 'instance-1', replayEpoch: 'replay-1', authorityEpoch: 5, reconnectCount: 2 }),
    ...overrides,
  })
  return {
    controller, cap: controller.capability, gateway, client, state, batches,
    events: () => batches.flatMap(batch => batch.events),
    calls: () => gateway.rpcCalls
      .filter(call => call.method !== 'runtime.describe' && call.method !== 'client.capabilities')
      .map(({ method, params }) => [method, params]),
  }
}

describe('model and effort capabilities', () => {
  test('lists provider-scoped model ids and summarizes available model metadata', async () => {
    const { cap, gateway, calls } = await fixture()
    gateway.onRpc('model.options', () => ({ providers: [
      { slug: 'a', models: ['m', 'm'], pricing: { m: { input: '$1' } }, capabilities: { m: { fast: true, reasoning: true } } },
      { slug: 'b', models: ['m'] }, { slug: 'empty', models: null },
    ] }))
    const models = await cap.models.list()
    expect(models).toEqual([
      { provider: 'a', id: 'm', label: 'm', description: expect.stringContaining('$1') },
      { provider: 'b', id: 'm', label: 'm' },
    ])
    expect(models[0]?.description).toMatch(/fast.*reasoning/i)
    expect(calls()).toEqual([['model.options', { session_id: 'live' }]])
  })

  for (const canonical of [true, false]) {
    test(`switches models and preserves local state on confirmation in ${canonical ? 'canonical' : 'legacy'} mode`, async () => {
      const { cap, gateway, calls, events } = await fixture(canonical)
      expect(cap.models.current()).toEqual({ model: 'initial', provider: 'original' })
      const method = canonical ? 'session.mutate' : 'config.set'
      gateway.onRpc(method, () => canonical ? { status: 'confirmation_required' } : { confirm_required: true })
      expect(await cap.models.set({ model: 'wanted', provider: 'target' })).toEqual({ kind: 'refused', reason: 'Model switch requires confirmation' })
      expect(cap.models.current()).toEqual({ model: 'initial', provider: 'original' })
      expect(events()).toEqual([])
      gateway.onRpc(method, () => canonical ? { model: 'resolved', provider: 'actual' } : { info: { model: 'resolved', provider: 'actual' } })
      expect(await cap.models.set({ model: 'wanted', provider: 'target' })).toEqual({ kind: 'switched' })
      expect(cap.models.current()).toEqual({ model: 'resolved', provider: 'actual' })
      expect(events()).toEqual([{ type: 'model.changed', model: 'resolved', provider: 'actual', source: 'user' }])
      expect(calls()).toEqual(Array.from({ length: 2 }, () => [method, canonical
        ? { operation: 'model', payload: { model: 'wanted', provider: 'target' }, withGeneration: true }
        : { key: 'model', value: 'wanted --provider target --session', session_id: 'live' }]))
    })
  }

  test('uses canonical effort mutations, falling back only for missing methods', async () => {
    const { cap, gateway, calls, events, state } = await fixture()
    expect(cap.effort.levelsAvailable).toBe(true)
    expect(cap.effort.levelsFallback).toBe(true)
    expect(cap.effort.levels()).toEqual(([
      ['minimal', 'Minimal'], ['low', 'Low'], ['medium', 'Medium'], ['high', 'High'],
      ['xhigh', 'Very high'], ['max', 'Maximum'],
    ] as const).map(([id, label]) => ({ id, label })))
    state.locale = 'zh'
    expect(cap.effort.levels()[0]?.label).toMatch(/\p{Script=Han}/u)
    gateway.onRpc('session.mutate', () => ({}))
    await cap.effort.set('max')
    expect(cap.effort.current()).toBe('max')
    gateway.onRpc('session.mutate', () => { throw Object.assign(new Error('missing'), { code: -32601 }) })
    gateway.onRpc('config.set', () => ({}))
    await cap.effort.set(null)
    expect(cap.effort.current()).toBeUndefined()
    gateway.onRpc('session.mutate', () => { throw new Error('denied') })
    await expect(cap.effort.set('high')).rejects.toThrow('denied')
    expect(events()).toEqual([{ type: 'effort.changed', effort: 'max' }, { type: 'effort.changed', effort: null }])
    expect(calls()).toEqual([
      ['session.mutate', { operation: 'reasoning', payload: { effort: 'max' }, withGeneration: true }],
      ['session.mutate', { operation: 'reasoning', payload: { effort: null }, withGeneration: true }],
      ['config.set', { key: 'reasoning', value: 'reset', session_id: 'live' }],
      ['session.mutate', { operation: 'reasoning', payload: { effort: 'high' }, withGeneration: true }],
    ])
  })

  test('uses legacy reasoning config directly', async () => {
    const { cap, gateway, calls } = await fixture(false)
    gateway.onRpc('config.set', () => ({}))
    await cap.effort.set('high')
    expect(cap.effort.current()).toBe('high')
    expect(calls()).toEqual([['config.set', { key: 'reasoning', value: 'high', session_id: 'live' }]])
  })
})

const input = { clientMessageId: 'input-1', text: '' }

describe('commands capability', () => {
  test('normalizes, deduplicates and sorts all catalog sources while filtering host commands', async () => {
    const { controller, cap, gateway, calls, events } = await fixture()
    gateway.onRpc('commands.catalog', () => ({
      pairs: [['/BETA', 'Beta'], ['/Bad name', 'Invalid'], ...[...DSH_TUI_CONFLICT_COMMANDS].map(name => [`/${name.toUpperCase()}`, 'Conflict'])],
      categories: [{ pairs: [['/Beta', 'Duplicate'], ['/Category', 'Category']] }],
      commands: { '/Meta': {}, '/q': {} }, plugin_commands: { '/alpha': 'Alpha', '/goal': 'Conflict' },
    }))
    expect(DSH_TUI_CONFLICT_COMMANDS.size).toBe(68)
    const expected = [
      { name: 'alpha', description: 'Alpha' }, { name: 'beta', description: 'Beta' },
      { name: 'category', description: 'Category' }, { name: 'meta' },
    ]
    expect(await cap.commands.list()).toEqual(expected)
    expect(await controller.tryDispatchSlashCommand(input, ' /DeEpSeEk ')).toEqual({ handled: false })
    expect(await controller.tryDispatchSlashCommand(input, '/unknown')).toEqual({ handled: false })
    expect(await controller.tryDispatchSlashCommand(input, '/???')).toEqual({ handled: false })
    expect(calls()).toEqual([['commands.catalog', { session_id: 'live' }]])
    await controller.handleSkillsChanged()
    expect(events()).toEqual([{ type: 'commands.changed', commands: expected }])
  })

  test('lazily loads a shared catalog and renders slash output with a pending claim', async () => {
    const { controller, gateway, calls, batches } = await fixture()
    gateway.onRpc('commands.catalog', () => ({ pairs: [['/report', 'Report']] }))
    gateway.onRpc('command.dispatch', () => ({ type: 'exec', output: 'report output' }))
    const [handled, unknown] = await Promise.all([
      controller.tryDispatchSlashCommand(input, ' /REPORT one\ntwo '),
      controller.tryDispatchSlashCommand(input, '/unknown'),
    ])
    expect(handled).toEqual({ handled: true, result: { accepted: true } })
    expect(unknown).toEqual({ handled: false })
    expect(calls()).toEqual([
      ['commands.catalog', { session_id: 'live' }], ['command.dispatch', { name: 'report', arg: 'one\ntwo', session_id: 'live' }],
    ])
    expect(batches).toEqual([{ wake: 'sync', events: [
      { type: 'user.message', id: 'input-1', anchor: 'input-1', seq: 1, time: 1234,
        source: 'command-output', displayLive: true, label: '/report', text: 'report output', blocks: [{ type: 'text', text: 'report output' }] },
      { type: 'pending.changed', items: [{ id: 'pending', text: 'later', placement: 'followup' }], claimed: ['input-1'] },
    ] }])
  })

  test('rewrites send and skill commands and executes aliases', async () => {
    const { controller, gateway, calls, events } = await fixture()
    gateway.onRpc('commands.catalog', () => ({ pairs: [['sendit'], ['skill-it'], ['shortcut'], ['silent']] }))
    gateway.onRpc('command.dispatch', params => ({
      sendit: { type: 'send', message: 'rewritten send' }, 'skill-it': { type: 'skill', message: 'rewritten skill' },
      shortcut: { type: 'alias', target: '/target extra' }, silent: { type: 'prefill' },
    }[String(params.name)]))
    gateway.onRpc('slash.exec', () => ({ notice: 'alias output' }))
    expect(await controller.tryDispatchSlashCommand(input, '/sendit')).toEqual({ handled: false, rewrittenText: 'rewritten send' })
    expect(await controller.tryDispatchSlashCommand(input, '/skill-it')).toEqual({ handled: false, rewrittenText: 'rewritten skill' })
    expect(events()).toEqual([])
    expect(await controller.tryDispatchSlashCommand(input, '/shortcut')).toEqual({ handled: true, result: { accepted: true } })
    expect(calls().at(-1)).toEqual(['slash.exec', { session_id: 'live', command: '/target extra' }])
    expect(events()[0]).toMatchObject({ type: 'user.message', label: '/shortcut', text: 'alias output' })
    expect(await controller.tryDispatchSlashCommand(input, '/silent')).toEqual({ handled: true, result: { accepted: true } })
    expect(events().map(event => event.type)).toEqual(['user.message', 'pending.changed', 'pending.changed'])
  })

  test('falls back to legacy slash execution only when dispatch is missing', async () => {
    const { controller, gateway, calls, events } = await fixture(false)
    gateway.onRpc('commands.catalog', () => ({ pairs: [['report']] }))
    gateway.onRpc('slash.exec', () => ({ output: 'legacy' }))
    await controller.tryDispatchSlashCommand(input, ' /report args ')
    expect(calls().slice(1)).toEqual([
      ['command.dispatch', { name: 'report', arg: 'args', session_id: 'live' }],
      ['slash.exec', { session_id: 'live', command: '/report args' }],
    ])
    expect(events()[0]).toMatchObject({ type: 'user.message', text: 'legacy' })
    gateway.onRpc('command.dispatch', () => { throw new Error('denied') })
    await expect(controller.tryDispatchSlashCommand(input, '/report')).rejects.toThrow('denied')
    expect(calls().filter(([method]) => method === 'slash.exec')).toHaveLength(1)
  })

  test('treats a failed lazy catalog lookup as unhandled until a refresh succeeds', async () => {
    const { controller, gateway, calls } = await fixture()
    expect(await controller.tryDispatchSlashCommand(input, '/report')).toEqual({ handled: false })
    expect(await controller.tryDispatchSlashCommand(input, '/report')).toEqual({ handled: false })
    expect(calls()).toEqual([['commands.catalog', { session_id: 'live' }]])
    gateway.onRpc('commands.catalog', () => ({ pairs: [['/report']] }))
    gateway.onRpc('command.dispatch', () => ({ type: 'plugin', display: 'done' }))
    await controller.handleSkillsChanged()
    expect(await controller.tryDispatchSlashCommand(input, '/report')).toEqual({ handled: true, result: { accepted: true } })
  })
})

describe('rewind capability', () => {
  test('branches through the preceding persisted row and omits file preview', async () => {
    const { cap, gateway, calls } = await fixture()
    gateway.onRpc('session.transcript', () => ({ rows: [
      { role: 'user', row_id: 17, text: 'first' },
      { role: 'assistant', row_id: 29, text: 'reply' },
      { role: 'system', row_id: 38, text: 'internal' },
      { role: 'user', row_id: 41, text: 'second' },
    ] }))
    gateway.onRpc('session.mutate', () => ({ branched_session_id: 'branch' }))

    expect(cap.rewind?.preview).toBeUndefined()
    expect(await cap.rewind?.rewind('anchor', 'conversation')).toEqual({
      kind: 'rewound', session: { backendId: 'hermes', sessionId: 'branch' },
    })
    expect(calls()).toEqual([
      ['session.transcript', { session_id: 'stored', order: 'latest', limit: 500 }],
      ['session.mutate', { operation: 'branch', payload: { through_message_id: 29 }, withGeneration: true }],
    ])
  })
  test('stops canonical pagination once the target and its predecessor are found', async () => {
    const { cap, gateway, calls } = await fixture()
    gateway.onRpc('session.transcript', ({ cursor }) => {
      if (cursor === undefined) return { rows: [
        { role: 'user', row_id: 41, text: 'target' },
        { role: 'assistant', row_id: 42, text: 'after target' },
      ], next_cursor: '1' }
      if (cursor === '1') return { rows: [
        { role: 'assistant', row_id: 39, text: 'previous' },
        { role: 'tool', name: 'hidden tool', display_kind: 'hidden' },
      ], next_cursor: '2' }
      return { rows: [], next_cursor: String(Number(cursor) + 1) }
    })
    gateway.onRpc('session.mutate', () => ({ branched_session_id: 'branch' }))
    expect(await cap.rewind.rewind('anchor', 'conversation')).toMatchObject({ kind: 'rewound' })
    expect(calls()).toEqual([
      ['session.transcript', { session_id: 'stored', order: 'latest', limit: 500 }],
      ['session.transcript', { session_id: 'stored', order: 'latest', limit: 500, cursor: '1' }],
      ['session.mutate', { operation: 'branch', payload: { through_message_id: 39 }, withGeneration: true }],
    ])
  })

  for (const canonical of [true, false]) {
    const protocol = canonical ? 'transcript' : 'history'
    for (const readFails of [false, true]) {
      test(`refuses rewind when disposed during the ${protocol} read${readFails ? ' that fails' : ''}`, async () => {
        const { cap, gateway, calls, state } = await fixture(canonical)
        const method = canonical ? 'session.transcript' : 'session.history'
        gateway.onRpc(method, () => {
          state.disposed = true
          if (readFails) throw new Error('read interrupted')
          const rows = [
            { role: 'user', row_id: 17, text: 'first' },
            { role: 'assistant', row_id: 29, text: 'reply' },
            { role: 'user', row_id: 41, text: 'target' },
          ]
          return canonical ? { rows, next_cursor: 'older' } : { messages: rows }
        })
        expect(await cap.rewind.rewind('anchor', 'conversation')).toEqual({
          kind: 'refused', reason: expect.stringMatching(/disposed/u),
        })
        expect(calls().map(([name]) => name)).toEqual([method])
      })
    }
  }

  for (const locale of ['en', 'zh'] as const) {
    test(`refuses a canonical boundary that would drop interrupted tool results in ${locale}`, async () => {
      const { cap, gateway, calls, state } = await fixture()
      state.locale = locale
      gateway.onRpc('session.transcript', () => ({ rows: [
        { role: 'user', row_id: 17, text: 'run a tool' },
        { role: 'tool', name: 'terminal', tool_call_id: 'call-1' },
        { role: 'user', row_id: 41, text: 'target' },
      ] }))
      gateway.onRpc('session.mutate', () => ({ branched_session_id: 'truncated-branch' }))
      expect(await cap.rewind.rewind('anchor', 'conversation')).toEqual({
        kind: 'refused', reason: expect.stringMatching(locale === 'zh' ? /工具/u : /tool/u),
      })
      expect(calls().map(([name]) => name)).toEqual(['session.transcript'])
    })

    for (const mode of ['files', 'both'] as const) {
      test(`refuses ${mode} rewind in ${locale} and points to /rollback`, async () => {
        const { cap, calls, state } = await fixture()
        state.locale = locale
        const result = await cap.rewind.rewind('anchor', mode)
        expect(result).toEqual({
          kind: 'refused', reason: expect.stringMatching(locale === 'zh' ? /按目录.*\/rollback/u : /directory-scoped.*\/rollback/u),
        })
        expect(calls()).toEqual([])
      })
    }

    test(`refuses rewind on a disposed session in ${locale}`, async () => {
      const { cap, calls, state } = await fixture()
      state.locale = locale
      state.disposed = true
      expect(await cap.rewind.rewind('anchor', 'conversation')).toEqual({
        kind: 'refused', reason: expect.stringMatching(locale === 'zh' ? /已释放/u : /disposed/u),
      })
      expect(calls()).toEqual([])
    })
  }

  test('uses a fresh transcript after a cursor reset and matches duplicate live prompts in order', async () => {
    const { cap, gateway, calls } = await fixture(true, {
      getRewindHistory: () => ({
        livePrompts: new Map([['user-one', { text: 'repeat', hasImages: false }], ['user-two', { text: 'repeat', hasImages: false }]]),
        initialRowId: 1000,
        initialCount: 2,
      }),
    })
    gateway.onRpc('session.transcript', ({ cursor }) => cursor ? {
      reset: true,
      rows: [
        { role: 'user', row_id: 50, text: ' repeat ' },
        { role: 'assistant', row_id: 51, text: 'reply' },
        { role: 'user', row_id: 52, display_kind: 'internal_notification', text: 'repeat' },
        { role: 'system', row_id: 53, row_kind: 'compaction', text: 'summary' },
        { role: 'user', row_id: 54, text: 'repeat' },
      ],
    } : { rows: [{ role: 'user', row_id: 1010, text: 'repeat' }], next_cursor: 'stale' })
    gateway.onRpc('session.mutate', () => ({ branched_session_id: 'after-reset' }))
    expect(await cap.rewind.rewind('user-two', 'conversation')).toEqual({
      kind: 'rewound', session: { backendId: 'hermes', sessionId: 'after-reset' },
    })
    expect(calls()).toHaveLength(3)
    expect(calls().at(-1)).toEqual([
      'session.mutate', { operation: 'branch', payload: { through_message_id: 51 }, withGeneration: true },
    ])
  })

  test('refuses the first identical live prompt when only the second was persisted', async () => {
    const { cap, gateway, calls } = await fixture(true, {
      getRewindHistory: () => ({
        livePrompts: new Map([['user-one', { text: 'repeat', hasImages: false }], ['user-two', { text: 'repeat', hasImages: false }]]), initialRowId: 12, initialCount: 1,
      }),
    })
    gateway.onRpc('session.transcript', () => ({ rows: [
      { role: 'assistant', row_id: 12, text: 'previous' },
      { role: 'user', row_id: 13, text: 'repeat' },
    ] }))
    gateway.onRpc('session.mutate', () => ({ branched_session_id: 'wrong-branch' }))
    expect(await cap.rewind.rewind('user-one', 'conversation')).toMatchObject({ kind: 'refused' })
    expect(calls().map(([method]) => method)).toEqual(['session.transcript'])
  })

  test('refuses ambiguous live prompt matches without branching', async () => {
    const { cap, gateway, calls } = await fixture(true, {
      getRewindHistory: () => ({ livePrompts: new Map([['user-live', { text: 'repeat', hasImages: false }]]), initialRowId: 12, initialCount: 1 }),
    })
    gateway.onRpc('session.transcript', () => ({ rows: [
      { role: 'assistant', row_id: 12, text: 'previous' },
      { role: 'user', row_id: 13, text: 'repeat' },
      { role: 'user', row_id: 14, text: 'repeat' },
    ] }))
    expect(await cap.rewind.rewind('user-live', 'conversation')).toMatchObject({ kind: 'refused' })
    expect(calls().map(([method]) => method)).toEqual(['session.transcript'])
  })

  test('does not mistake an earlier identical prompt for a missing live row after compaction', async () => {
    const oldRows = [
      { role: 'user', row_id: 11, text: 'before' },
      { role: 'assistant', row_id: 12, text: 'reply' },
      { role: 'user', row_id: 13, text: 'repeat' },
    ]
    const { cap, gateway, calls } = await fixture(true, {
      getRewindHistory: () => ({
        livePrompts: new Map([['user-live', { text: 'repeat', hasImages: false }]]), initialRowId: 30,
        initialCount: 4, restoredMessages: oldRows,
      }),
    })
    gateway.onRpc('session.transcript', () => ({ rows: oldRows }))
    expect(await cap.rewind.rewind('user-live', 'conversation')).toMatchObject({ kind: 'refused' })
    expect(calls().map(([method]) => method)).toEqual(['session.transcript'])
  })

  test('accepts a canonical restored index anchor and rejects a missing branch ID', async () => {
    const { cap, gateway, calls } = await fixture()
    gateway.onRpc('session.transcript', () => ({ rows: [
      { role: 'user', row_id: 31, text: 'first' },
      { role: 'assistant', row_id: 34, text: 'reply' },
      { role: 'system', row_id: 36, row_kind: 'compaction', text: 'summary' },
      { role: 'user', row_id: 40, text: 'second' },
    ] }))
    gateway.onRpc('session.mutate', () => ({ branched_session_id: ' ' }))
    await expect(cap.rewind.rewind('hermes-msg-2', 'conversation')).rejects.toThrow('missing branched_session_id')
    expect(calls().at(-1)).toEqual([
      'session.mutate', { operation: 'branch', payload: { through_message_id: 34 }, withGeneration: true },
    ])
  })

  for (const [label, marker] of [
    ['hidden', { role: 'user', display_kind: 'hidden', text: 'scaffolding' }],
    ['compaction', { role: 'system', row_kind: 'compaction', text: 'summary' }],
  ] as const) {
    test(`refuses legacy rewind when a ${label} row makes the branch count ambiguous`, async () => {
      const { cap, gateway, calls, state } = await fixture(false)
      state.locale = label === 'hidden' ? 'en' : 'zh'
      gateway.onRpc('session.history', () => ({ messages: [
        { role: 'user', text: 'previous' }, marker, { role: 'user', text: 'target' },
      ] }))
      gateway.onRpc('session.branch', () => ({ stored_session_id: 'wrong-branch' }))
      expect(await cap.rewind.rewind('hermes-msg-2', 'conversation')).toEqual({
        kind: 'refused', reason: expect.stringMatching(label === 'hidden' ? /branch count/u : /分支计数/u),
      })
      expect(calls().map(([name]) => name)).toEqual(['session.history'])
    })
  }

  test('refuses legacy rewind when the gateway reports omitted history rows', async () => {
    const { cap, gateway, calls } = await fixture(false)
    gateway.onRpc('session.history', () => ({ count: 3, messages: [
      { role: 'user', text: 'previous' }, { role: 'user', text: 'target' },
    ] }))
    gateway.onRpc('session.branch', () => ({ stored_session_id: 'wrong-branch' }))
    expect(await cap.rewind.rewind('hermes-msg-1', 'conversation')).toEqual({
      kind: 'refused', reason: expect.stringMatching(/branch count/u),
    })
    expect(calls().map(([name]) => name)).toEqual(['session.history'])
  })

  test('refuses legacy rewind when the read omits a visible message from the restored prefix', async () => {
    const previous = { role: 'user', text: 'previous' }
    const target = { role: 'user', text: 'target' }
    const { cap, gateway, calls } = await fixture(false, {
      getRewindHistory: () => ({
        livePrompts: new Map(), initialRowId: 0, initialCount: 3,
        restoredMessages: [previous, { role: 'assistant', text: 'archived reply' }, target],
      }),
    })
    gateway.onRpc('session.history', () => ({ messages: [previous, target] }))
    gateway.onRpc('session.branch', () => ({ stored_session_id: 'wrong-branch' }))
    expect(await cap.rewind.rewind('hermes-msg-2', 'conversation')).toEqual({
      kind: 'refused', reason: expect.stringMatching(/branch count/u),
    })
    expect(calls().map(([name]) => name)).toEqual(['session.history'])
  })

  test('uses the legacy branch projection when history includes a tool result', async () => {
    const { cap, gateway, calls } = await fixture(false)
    gateway.onRpc('session.history', () => ({ messages: [
      { role: 'user', text: 'first' },
      { role: 'assistant', text: 'reply' },
      { role: 'tool', text: 'result' },
      { role: 'user', text: 'second' },
    ] }))
    gateway.onRpc('session.branch', () => ({ session_id: 'legacy-child' }))
    expect(await cap.rewind.rewind('hermes-msg-3', 'conversation')).toEqual({
      kind: 'rewound', session: { backendId: 'hermes', sessionId: 'legacy-child' },
    })
    expect(calls().at(-1)).toEqual(['session.branch', { session_id: 'live', count: 2 }])
    gateway.onRpc('session.branch', () => ({}))
    await expect(cap.rewind.rewind('hermes-msg-3', 'conversation')).rejects.toThrow('missing stored_session_id or session_id')
  })
})

describe('compaction, fork, and rename capabilities', () => {
  for (const canonical of [true, false]) {
    const mode = canonical ? 'canonical' : 'legacy'
    test(`reports successful compaction and context usage in ${mode} mode`, async () => {
      const { cap, gateway, calls, events } = await fixture(canonical)
      const method = canonical ? 'session.mutate' : 'session.compress'
      gateway.onRpc(method, () => canonical
        ? { before_tokens: 800, after_tokens: 400, summary: { headline: 'Shortened', token_line: '800 -> 400' } }
        : { compressed: true, before_tokens: 800, after_tokens: 400, summary: { token_line: 'Shortened' } })
      await cap.compact.run()
      expect(calls()).toEqual([[method, canonical ? { operation: 'compress', payload: {}, withGeneration: true } : { session_id: 'live' }]])
      expect(events()).toEqual([
        { type: 'compaction.start', trigger: 'manual', cancellable: false, time: 1234 },
        {
          type: 'compaction.end',
          ok: true,
          contextReplaced: true,
          summary: canonical ? 'Shortened\n800 -> 400' : 'Shortened',
          preTokens: 800,
          postTokens: 400,
          time: 1234,
        },
        { type: 'context.usage', used: 400, max: 8192 },
      ])
    })

    test(`does not claim replacement after a preview or abort in ${mode} mode`, async () => {
      const { cap, gateway, events } = await fixture(canonical)
      const method = canonical ? 'session.mutate' : 'session.compress'
      gateway.onRpc(method, () => canonical ? { status: 'preview', summary: { note: 'Preview' } } : { status: 'aborted' })
      await cap.compact.run()
      expect(events().at(-1)).toMatchObject({ type: 'compaction.end', ok: true, contextReplaced: false })
      gateway.onRpc(method, () => { throw new Error('compaction failed') })
      await expect(cap.compact.run()).rejects.toThrow('compaction failed')
      expect(events().at(-1)).toEqual({ type: 'compaction.end', ok: false, error: 'compaction failed', time: 1234 })
    })

    test(`forks at the requested anchor and returns the stored ref in ${mode} mode`, async () => {
      const { cap, gateway, calls } = await fixture(canonical)
      const method = canonical ? 'session.mutate' : 'session.branch'
      gateway.onRpc(method, () => canonical ? { branched_session_id: 'child' } : { stored_session_id: 'child', session_id: 'child-live' })
      expect(await cap.fork.fork('anchor', 'Fork')).toEqual({ backendId: 'hermes', sessionId: 'child' })
      expect(await cap.fork.fork()).toEqual({ backendId: 'hermes', sessionId: 'child' })
      expect(calls()).toEqual([
        [method, canonical
          ? { operation: 'branch', payload: { title: 'Fork', through_message_id: 41 }, withGeneration: true }
          : { session_id: 'live', name: 'Fork', count: 3 }],
        [method, canonical ? { operation: 'branch', payload: {}, withGeneration: true } : { session_id: 'live' }],
      ])
      gateway.onRpc(method, () => ({ session_id: 'child-live' }))
      if (canonical) await expect(cap.fork.fork()).rejects.toThrow('branched_session_id')
      else expect(await cap.fork.fork()).toEqual({ backendId: 'hermes', sessionId: 'child-live' })
    })

    test(`trims titles and persists them in ${mode} mode`, async () => {
      const { cap, gateway, calls, events, state } = await fixture(canonical)
      const method = canonical ? 'session.mutate' : 'session.title'
      gateway.onRpc(method, () => ({}))
      await expect(cap.rename.rename(' \n ')).rejects.toThrow(/title/i)
      expect(calls()).toEqual([])
      await cap.rename.rename('  New title  ')
      expect(calls()).toEqual([[method, canonical ? { operation: 'rename', payload: { title: 'New title' } } : { session_id: 'live', title: 'New title' }]])
      expect(state.title).toBe('New title')
      expect(events()).toEqual([{ type: 'session.title', title: 'New title', source: 'user' }])
    })
  }
})

describe('side queries', () => {
  test('matches an early completion to its receipt without consuming another task’s answer', async () => {
    const { cap, controller, gateway, calls } = await fixture()
    const deltas: string[] = []
    gateway.onRpc('prompt.btw', () => {
      controller.handleBtwComplete({ task_id: 'unrelated', text: 'ignore' })
      controller.handleBtwComplete({ task_id: 'task', text: 'early' })
      return { task_id: 'task' }
    })
    expect(await cap.sideQuery.ask('question', { onText: delta => deltas.push(delta) })).toEqual({ answer: 'early' })
    expect(deltas).toEqual(['early'])
    expect(calls()).toEqual([['prompt.btw', { session_id: 'live', text: 'question' }]])
  })

  test('reports a completion error arriving after the receipt', async () => {
    const { cap, controller, gateway } = await fixture(false)
    gateway.onRpc('prompt.btw', () => ({ task_id: 'late' }))
    const ask = cap.sideQuery.ask('question', { onText: () => { throw new Error('should not stream an error') } })
    await new Promise<void>(resolve => setImmediate(resolve))
    controller.handleBtwComplete({ task_id: 'late', text: 'error:  timed out ' })
    expect(await ask).toEqual({ answer: null, error: 'timed out' })
  })

  test('discards expired early completions and delivers the later answer', async () => {
    let time = 0
    const { cap, controller, gateway } = await fixture(true, { now: () => time })
    const streamed: string[] = []
    gateway.onRpc('prompt.btw', () => {
      controller.handleBtwComplete({ task_id: 'task', text: 'expired' })
      time += 120_000
      return { task_id: 'task' }
    })
    const ask = cap.sideQuery.ask('question', { onText: text => streamed.push(text) })
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(streamed).toEqual([])
    controller.handleBtwComplete({ task_id: 'task', text: 'fresh' })
    expect(await ask).toEqual({ answer: 'fresh' })
    expect(streamed).toEqual(['fresh'])
  })

  test('aborts before a request, before its receipt, and while waiting for completion', async () => {
    const { cap, controller, gateway, calls } = await fixture()
    const aborted = AbortSignal.abort()
    expect(await cap.sideQuery.ask('skip', { signal: aborted })).toEqual({ answer: null })
    expect(calls()).toEqual([])

    const receipt = Promise.withResolvers<{ task_id: string }>()
    gateway.onRpc('prompt.btw', () => receipt.promise)
    const ongoing = new AbortController()
    const beforeReceipt = cap.sideQuery.ask('first', { signal: ongoing.signal })
    ongoing.abort()
    expect(await beforeReceipt).toEqual({ answer: null })
    receipt.resolve({ task_id: 'aborted' })
    await new Promise<void>(resolve => setImmediate(resolve))
    controller.handleBtwComplete({ task_id: 'aborted', text: 'late' })

    gateway.onRpc('prompt.btw', () => ({ task_id: 'waiting' }))
    const waiting = new AbortController()
    const streamed: string[] = []
    const afterReceipt = cap.sideQuery.ask('second', { signal: waiting.signal, onText: text => streamed.push(text) })
    await new Promise<void>(resolve => setImmediate(resolve))
    waiting.abort()
    controller.handleBtwComplete({ task_id: 'waiting', text: 'late' })
    expect(await afterReceipt).toEqual({ answer: null })
    expect(streamed).toEqual([])
  })

  test('disposal settles concurrent asks at both points in the receipt lifecycle', async () => {
    const { cap, controller, gateway } = await fixture()
    const receipt = Promise.withResolvers<{ task_id: string }>()
    gateway.onRpc('prompt.btw', ({ text }) => text === 'receipt pending' ? receipt.promise : { task_id: 'waiting' })
    const waiting = cap.sideQuery.ask('completion pending')
    const stillSending = cap.sideQuery.ask('receipt pending')
    await new Promise<void>(resolve => setImmediate(resolve))
    controller.dispose()
    expect(await Promise.all([waiting, stillSending])).toEqual([{ answer: null }, { answer: null }])
    expect(await cap.sideQuery.ask('disposed')).toEqual({ answer: null })
    receipt.resolve({ task_id: 'ignored' })
  })
})

describe('subagent capability', () => {
  test('pages canonical child transcripts in chronological order with the gateway cursor', async () => {
    const { controller, cap, gateway, calls } = await fixture()
    controller.handleSubagentEvent('subagent.start', { subagent_id: 'child', parent_id: 'parent' })
    gateway.onSubagentTranscript(params => ({
      session_id: 'live', subagent_id: 'child', child_session_id: 'stored-child', available: true,
      rows: params.cursor ? [{ role: 'assistant', row_id: 1, text: 'Earlier' }] : [
        { role: 'user', row_id: 2, text: 'Goal' },
        { role: 'assistant', row_id: 3, text: 'Checking', tool_calls: [{ id: 'read', name: 'read_file' }] },
        { role: 'tool', row_id: 4, tool_call_id: 'read', text: 'File contents' },
        { role: 'assistant', row_id: 5, text: 'Done' },
      ],
      running: !params.cursor, reset: !params.cursor, next_cursor: params.cursor ? null : 'older-page',
    }))
    expect(cap.subagents).toMatchObject({ messaging: 'parent-mediated', messagingTool: 'delegate_task' })
    const page = await cap.subagents.history!('child')
    expect(page).toMatchObject({ parentAgentId: 'parent', hasOlder: true, skippedFromStart: 0, sourceCursor: 'older-page' })
    expect(page.events.map(event => event.type)).toEqual(['assistant.message', 'tool.call', 'tool.result', 'assistant.message'])
    expect(page.events.map(event => 'text' in event ? event.text : 'blocks' in event ? event.blocks : null)).toEqual([
      [{ type: 'text', text: 'Checking' }], null, expect.any(String), [{ type: 'text', text: 'Done' }],
    ])
    expect(page.uuids).toEqual(['hermes-row-2', 'hermes-row-3', 'hermes-row-4', 'hermes-row-5'])
    const older = await cap.subagents.history!('child', { count: 600, skipFromStart: 0, sourceCursor: page.sourceCursor! })
    expect(older).toMatchObject({ hasOlder: false, skippedFromStart: 0, uuids: ['hermes-row-1'] })
    expect(older.sourceCursor).toBeUndefined()
    expect(calls()).toEqual([
      ['session.transcript', { session_id: 'live', subagent_id: 'child', order: 'latest', limit: 400 }],
      ['session.transcript', { session_id: 'live', subagent_id: 'child', order: 'latest', limit: 500, cursor: 'older-page' }],
    ])
  })

  test('rejects an unavailable child transcript and keeps history absent on legacy', async () => {
    const { cap, gateway } = await fixture()
    gateway.onSubagentTranscript(() => ({ session_id: 'live', rows: [], available: false }))
    await expect(cap.subagents.history!('missing')).rejects.toThrow('unavailable')
    const legacy = await fixture(false)
    expect(legacy.cap.subagents.history).toBeUndefined()
    expect(legacy.cap.subagents).toMatchObject({ messaging: 'parent-mediated', messagingTool: 'delegate_task' })
  })

  test('hydrates active agents, deduplicates starts, and exposes interrupt and tail', async () => {
    const { controller, cap, gateway, calls, events } = await fixture()
    gateway.onRpc('subagent.list', () => ({ subagents: [
      { subagent_id: 'queued', status: 'queued', goal: 'wait' },
      { subagent_id: 'running', status: 'running', goal: 'work', model: 'actual', depth: 2, parent_id: 'parent', started_at: 10 },
      { subagent_id: 'done', status: 'completed' },
    ] }))
    gateway.onRpc('subagent.interrupt', params => ({ subagent_id: params.subagent_id, found: params.subagent_id === 'running' }))
    const tail = { subagent_id: 'running', text: 'tail only', available: true }
    gateway.onRpc('subagent.tail', () => tail)
    await controller.hydrateSubagents()
    await controller.hydrateSubagents()
    controller.handleSubagentEvent('subagent.start', { subagent_id: 'running' })
    expect(events()).toEqual([
      { type: 'subagent.start', agentId: 'queued', parentCallId: 'hermes-subagent-queued', description: 'wait', background: false, depth: 1, time: 1234 },
      { type: 'subagent.start', agentId: 'running', parentCallId: 'hermes-subagent-running', description: 'work', model: 'actual', depth: 3, parentAgentId: 'parent', background: false, time: 10_000 },
    ])
    expect(await cap.subagents.interrupt('running')).toBe(true)
    expect(await cap.subagents.interrupt('missing')).toBe(false)
    expect(await controller.readSubagentTail('running')).toEqual(tail)
    expect(calls()).toEqual([
      ['subagent.list', { session_id: 'live' }], ['subagent.list', { session_id: 'live' }],
      ['subagent.interrupt', { session_id: 'live', subagent_id: 'running' }],
      ['subagent.interrupt', { session_id: 'live', subagent_id: 'missing' }],
      ['subagent.tail', { session_id: 'live', subagent_id: 'running' }],
    ])
  })

  test('synthesizes start before first progress and maps completion status and usage', async () => {
    const { controller, events } = await fixture(false)
    controller.handleSubagentEvent('subagent.spawn_requested', { subagent_id: 'spawned', goal: 'Spawn', depth: 0 })
    controller.handleSubagentEvent('subagent.start', { subagent_id: 'spawned', goal: 'Spawn', depth: 0 })
    controller.handleSubagentEvent('subagent.thinking', { subagent_id: 'child', text: '(=^‥^=) watching the birds...' })
    expect(events()).toHaveLength(1)
    controller.handleSubagentEvent('subagent.tool', {
      subagent_id: 'child', goal: 'Child', tool_name: 'read_file', tool_preview: 'README.md', tool_count: 1,
    })
    controller.handleSubagentEvent('subagent.tool', { subagent_id: 'spawned', tool_name: 'terminal', text: 'pwd', tool_count: 1 })
    controller.handleSubagentEvent('subagent.thinking', { subagent_id: 'child', text: 'spinner', input_tokens: 0, tool_count: 1 })
    controller.handleSubagentEvent('subagent.progress', { subagent_id: 'child', text: '🔀 [set 1] read_file' })
    controller.handleSubagentEvent('subagent.progress', { subagent_id: 'child', text: '🔀 [set 2] read_file', tool_count: 2 })
    controller.handleSubagentEvent('subagent.complete', {
      subagent_id: 'child', status: 'completed', summary: 'Done', input_tokens: 12, output_tokens: 8, tool_count: 4, duration_seconds: 1.25,
    })
    const [spawned, child] = events().filter(event => event.type === 'subagent.start')
    expect(spawned).toMatchObject({ agentId: 'spawned', parentCallId: 'hermes-subagent-spawned', depth: 1 })
    expect(child).toMatchObject({ agentId: 'child', parentCallId: 'hermes-subagent-child', description: 'Child', depth: 1 })
    expect(events().map(event => event.type)).toEqual([
      'subagent.start', 'subagent.start', 'tool.call', 'tool.result', 'subagent.progress',
      'tool.call', 'tool.result', 'subagent.progress', 'subagent.progress', 'subagent.progress', 'subagent.end',
    ])
    const toolCalls = events().filter(event => event.type === 'tool.call')
    const results = events().filter(event => event.type === 'tool.result')
    expect(toolCalls[0]).toMatchObject({ name: 'read_file', parentCallId: child!.parentCallId, presentation: { title: 'Read README.md' } })
    expect(toolCalls[1]).toMatchObject({ name: 'terminal', parentCallId: spawned!.parentCallId, presentation: { title: 'pwd' } })
    expect(new Set(toolCalls.map(call => call.callId)).size).toBe(2)
    expect(results.map(({ callId, parentCallId }) => [callId, parentCallId])).toEqual(toolCalls.map(({ callId, parentCallId }) => [callId, parentCallId]))
    expect(events().filter(event => event.type === 'subagent.progress' || event.type === 'subagent.end')).toEqual([
      { type: 'subagent.progress', agentId: 'child', lastTool: 'read_file', usage: { toolUses: 1 } },
      { type: 'subagent.progress', agentId: 'spawned', lastTool: 'terminal', usage: { toolUses: 1 } },
      { type: 'subagent.progress', agentId: 'child', usage: { input: 0, toolUses: 1 } },
      { type: 'subagent.progress', agentId: 'child', usage: { toolUses: 2 } },
      { type: 'subagent.end', agentId: 'child', status: 'completed', summary: 'Done', usage: { input: 12, output: 8, toolUses: 4, durationMs: 1250 }, time: 1234 },
    ])
    for (const [status, expected] of [['interrupted', 'cancelled'], ['failed', 'failed'], ['error', 'failed'], ['timeout', 'failed'], ['other', 'unknown']]) {
      controller.handleSubagentEvent('subagent.complete', { subagent_id: 'spawned', status })
      expect(events().at(-1)).toMatchObject({ type: 'subagent.end', status: expected })
    }
    controller.handleSubagentEvent('subagent.start', { subagent_id: 'child', goal: 'Restart' })
    expect(events().at(-1)).toMatchObject({ type: 'subagent.start', agentId: 'child', description: 'Restart' })
  })

  test('ignores a stale active snapshot if a live completion already arrived', async () => {
    const { controller, gateway, events } = await fixture()
    gateway.onRpc('subagent.list', () => {
      controller.handleSubagentEvent('subagent.complete', { subagent_id: 'finished', status: 'completed' })
      return { subagents: [{ subagent_id: 'finished', status: 'running' }] }
    })
    await controller.hydrateSubagents()
    expect(events().map(event => event.type)).toEqual(['subagent.end'])
  })

  test('hydrates each failed delegation task only once and skips a live settlement', async () => {
    const { controller, gateway, events } = await fixture()
    const failure = { delegation_id: 'batch', status: 'failed', goal: 'Review' }
    controller.handleSubagentEvent('subagent.start', { subagent_id: 'child', delegation_id: 'batch', task_index: 0 })
    gateway.onRpc('subagent.list', () => {
      if (!events().some(event => event.type === 'subagent.end')) {
        controller.handleSubagentEvent('subagent.complete', { subagent_id: 'child', status: 'failed' })
      }
      return { subagents: [], delegations: [
        { ...failure, task_index: 0, error: 'Already settled' },
        { ...failure, task_index: 1, error: 'Spawn rejected', dispatched_at: 10, completed_at: 11 },
        { ...failure, task_index: 2, goal: 'Verify', status: 'timeout', error: null },
      ] }
    })
    await controller.hydrateSubagents()
    await controller.hydrateSubagents()
    expect(events().slice(2)).toEqual([
      { type: 'subagent.start', agentId: 'batch-task-2', parentCallId: 'hermes-subagent-batch-task-2', description: 'Review', background: true, depth: 1, time: 10_000 },
      { type: 'subagent.end', agentId: 'batch-task-2', status: 'failed', summary: 'Spawn rejected', time: 11_000 },
      { type: 'subagent.start', agentId: 'batch-task-3', parentCallId: 'hermes-subagent-batch-task-3', description: 'Verify', background: true, depth: 1, time: 1234 },
      { type: 'subagent.end', agentId: 'batch-task-3', status: 'failed', summary: 'timeout', time: 1234 },
    ])
  })

  test('retires active subagents that became terminal or disappeared during reconnect hydration', async () => {
    const { controller, gateway, events } = await fixture()
    controller.handleSubagentEvent('subagent.start', { subagent_id: 'sub-done', goal: 'Done task' })
    controller.handleSubagentEvent('subagent.start', { subagent_id: 'sub-gone', goal: 'Vanished task' })
    controller.handleSubagentEvent('subagent.start', { subagent_id: 'sub-live', goal: 'Still running' })
    gateway.onRpc('subagent.list', () => ({
      subagents: [
        { subagent_id: 'sub-done', status: 'completed' },
        { subagent_id: 'sub-live', status: 'running' },
      ],
    }))
    await controller.hydrateSubagents()
    const ends = events().filter(ev => ev.type === 'subagent.end')
    expect(ends).toEqual([
      { type: 'subagent.end', agentId: 'sub-done', status: 'completed', time: 1234 },
      { type: 'subagent.end', agentId: 'sub-gone', status: 'unknown', time: 1234 },
    ])
  })

  test('aligns stored subagent transcript tool callIds with live subagent.tool callIds to prevent duplicates', async () => {
    const { cap, controller, gateway, events } = await fixture(true)
    controller.handleSubagentEvent('subagent.tool', { subagent_id: 'sa-1', tool_name: 'skill_view', tool_preview: 'hermes', tool_count: 1 })
    controller.handleSubagentEvent('subagent.tool', { subagent_id: 'sa-1', tool_name: 'terminal', tool_preview: 'rg foo', tool_count: 2 })
    const liveCallIds = events().filter(ev => ev.type === 'tool.call').map(ev => ev.callId)
    expect(liveCallIds).toHaveLength(2)

    gateway.onRpc('session.transcript', () => ({
      session_id: 'live',
      subagent_id: 'sa-1',
      available: true,
      next_cursor: null,
      rows: [
        {
          row_id: 1, role: 'assistant', content: '',
          tool_calls: [
            { id: 'llm-call-1', function: { name: 'skill_view', arguments: '{"name":"hermes"}' } },
            { id: 'llm-call-2', function: { name: 'terminal', arguments: '{"command":"rg foo"}' } },
          ],
        },
        { row_id: 2, role: 'tool', tool_call_id: 'llm-call-1', name: 'skill_view', content: '{"content":"ok"}' },
        { row_id: 3, role: 'tool', tool_call_id: 'llm-call-2', name: 'terminal', content: '{"output":"hit","exit_code":0}' },
      ],
    }))

    const page = await cap.subagents.history!('sa-1')
    const historyCalls = page.events.filter(ev => ev.type === 'tool.call').map(ev => ev.callId)
    const historyResults = page.events.filter(ev => ev.type === 'tool.result').map(ev => ev.callId)
    expect(historyCalls).toEqual(liveCallIds)
    expect(historyResults).toEqual(liveCallIds)
  })
})

describe('context and MCP capabilities', () => {
  test('computes summary usage with canonical stats only and keeps zero usage', async () => {
    const { cap, gateway, calls } = await fixture()
    gateway.onRpc('session.stats', () => ({ context_tokens: 0, context_used: 8, context_length: 300, context_max: 500 }))
    expect(await cap.context.usage('summary')).toEqual({ used: 0, max: 300, categories: [] })
    expect(calls()).toEqual([['session.stats', { session_id: 'live' }]])
    gateway.onRpc('session.stats', () => { throw new Error('stats denied') })
    await expect(cap.context.usage('summary')).rejects.toThrow('stats denied')
    expect(calls().filter(([method]) => method === 'session.usage')).toHaveLength(0)
  })

  for (const canonical of [true, false]) {
    test(`loads the full context breakdown and usage in ${canonical ? 'canonical fallback' : 'legacy'} mode`, async () => {
      const { cap, gateway, calls } = await fixture(canonical)
      gateway.onRpc('session.usage', () => ({ last_prompt_tokens: 70, total_tokens: 200, config_context_length: 400 }))
      gateway.onRpc('session.context_breakdown', () => ({
        categories: [{ id: 'system', label: 'System', tokens: 70 }, { id: 'free', label: 'Free', tokens: 330 }],
        context_files: [{ path: 'AGENTS.md', est_tokens: 12 }],
      }))
      expect(await cap.context.usage('full')).toEqual({
        used: 70, max: 400, categories: [{ name: 'System', tokens: 70, kind: 'used' }, { name: 'Free', tokens: 330, kind: 'free' }],
        files: [{ path: 'AGENTS.md', tokens: 12 }],
      })
      expect(calls().map(([method]) => method)).toEqual([
        ...(canonical ? ['session.stats'] : []), 'session.usage', 'session.context_breakdown',
      ])
    })
  }

  test('retains usage when the breakdown is unavailable', async () => {
    const { cap, gateway } = await fixture()
    gateway.onRpc('session.stats', () => ({ total_tokens: 22 }))
    expect(await cap.context.usage('full')).toEqual({ used: 22, max: 8192, categories: [] })
  })

  test('reports read-only MCP status without forwarding opaque profile_id', async () => {
    const { cap, gateway, calls } = await fixture(true, {
      getDiagnosticsInfo: () => ({ profileId: 'prof_opaque_123' }),
    })
    gateway.onRpc('mcp.servers.status', () => ({ servers: [
      { name: 'login-needed', status: 'failed', needs_auth: true },
      { name: 'ready', status: 'connected', tools: 0 },
      { name: 'lazy', status: 'lazy', tools: null },
    ] }))
    expect(Object.keys(cap.mcp)).toEqual(['status'])
    expect(await cap.mcp.status()).toEqual([
      { name: 'login-needed', status: 'needs-auth' }, { name: 'ready', status: 'connected', toolCount: 0 }, { name: 'lazy', status: 'lazy' },
    ])
    expect(calls()).toEqual([['mcp.servers.status', {}]])
  })
})

function image(id: string, data: Uint8Array, info: Partial<ImageRef> = {}): ImageRef {
  return { id, width: 1, height: 1, read: async () => data, ...info }
}

describe('image and diagnostic capabilities', () => {
  test('uploads images sequentially in block order with MIME and filename hints', async () => {
    const { cap, controller, gateway, calls } = await fixture()
    expect(cap.images.limits).toBe(HERMES_IMAGE_LIMITS)
    expect(HERMES_IMAGE_LIMITS).toEqual({
      mediaTypes: ['image/png', 'image/jpeg', 'image/gif', 'image/webp'], maxImageBytes: 20 * 1024 * 1024,
      maxImagesPerMessage: 10, maxMessageImageBytes: 50 * 1024 * 1024, maxImageDimension: 2048, maxImagePixels: 2048 * 2048,
    })
    const entered = Promise.withResolvers<void>()
    const first = Promise.withResolvers<{ attached: true; path: string; mime: string }>()
    gateway.onRpc('image.attach_bytes', params => {
      if (params.filename === 'one.png') { entered.resolve(); return first.promise }
      return { attached: true, path: '/uploads/two' }
    })
    const uploading = controller.uploadInputImages([
      image('one', Uint8Array.of(1, 2), { name: 'one.png' }),
      image('two', Uint8Array.of(3), { name: 'two.jpeg', mediaType: 'image/jpeg' }),
    ])
    await entered.promise
    expect(calls()).toEqual([['image.attach_bytes', { session_id: 'live', filename: 'one.png', ext: 'png', content_base64: 'AQI=' }]])
    first.resolve({ attached: true, path: '/uploads/one', mime: 'image/webp' })
    expect(await uploading).toEqual([{ path: '/uploads/one', mime: 'image/webp' }, { path: '/uploads/two', mime: 'image/jpeg' }])
    expect(calls()[1]).toEqual(['image.attach_bytes', { session_id: 'live', filename: 'two.jpeg', ext: 'jpeg', content_base64: 'Aw==' }])
  })

  test('rejects count and size violations before staging any images', async () => {
    const { controller, calls } = await fixture()
    const unreadable = image('tiny', Uint8Array.of(1), { read: () => { throw new Error('should not read') } })
    expect(await controller.uploadInputImages([])).toEqual([])
    await expect(controller.uploadInputImages(Array(11).fill(unreadable))).rejects.toThrow(/10 images/i)
    await expect(controller.uploadInputImages([image('empty', new Uint8Array())])).rejects.toThrow(/empty/i)
    await expect(controller.uploadInputImages([image('large', new Uint8Array(HERMES_IMAGE_LIMITS.maxImageBytes + 1))])).rejects.toThrow(/20 MiB/i)
    const chunk = image('chunk', new Uint8Array(HERMES_IMAGE_LIMITS.maxImageBytes))
    await expect(controller.uploadInputImages([chunk, chunk, chunk])).rejects.toThrow(/50 MiB/i)
    expect(calls()).toEqual([])
  })

  test('serves localized diagnostics from current session state without RPC calls', async () => {
    const { cap, state, calls } = await fixture()
    const en = cap.diagnostics.lines().join('\n')
    expect(en).toMatch(/Gateway.*canonical/)
    expect(en).toMatch(/Connection.*connected/)
    for (const value of ['profile-1', 'instance-1', 'live', 'stored', 'initial', 'original', 'low', '8192', 'replay-1', '5', '7', '11', '2']) {
      expect(en).toContain(value)
    }
    state.locale = 'zh'
    state.effort = 'high'
    const zh = cap.diagnostics.lines().join('\n')
    expect(zh).toMatch(/网关.*canonical/)
    expect(zh).toMatch(/推理强度.*high/)
    expect(calls()).toEqual([])
  })

  test('retains legacy and disconnected state and handles throwing diagnostics sources', async () => {
    const { cap, client } = await fixture(false)
    await client.close()
    const text = cap.diagnostics.lines().join('\n')
    expect(text).toMatch(/Gateway.*legacy/)
    expect(text).toMatch(/Connection.*disconnected/)
    const fallback = await fixture(false, { getDiagnosticsInfo: () => { throw new Error('unavailable') } })
    expect(() => fallback.cap.diagnostics.lines()).not.toThrow()
  })
})
