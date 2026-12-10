import { describe, expect, test } from 'bun:test'
import { NO_EVENTS } from '../../src/contracts/dsh-tui.js'
import type { AgentEvent } from '../../src/contracts/dsh-tui.js'
import { createHermesEventTranslator } from '../../src/session/event-translator.js'
import type { EventTranslatorOptions, TranslatedBatch } from '../../src/session/event-translator.js'

const TIME = 1000
const noBatch: TranslatedBatch = { events: NO_EVENTS, wake: 'none' }
const stepOne = { turn: 1, step: 1 }
const stepTwo = { turn: 1, step: 2 }
const attemptOne = { attemptId: 'attempt-1-1', ...stepOne }
const attemptTwo = { attemptId: 'attempt-1-2', ...stepTwo }
const running = { type: 'session.status', status: 'running' } as const
const idle = { type: 'session.status', status: 'idle' } as const

function setup(options: Partial<EventTranslatorOptions> = {}) {
  const translator = createHermesEventTranslator({ sessionId: 'session-1', now: () => TIME, ...options })
  const send = (type: string, payload?: unknown) => translator.translate({ type, payload })
  return { translator, send }
}

function batch(wake: TranslatedBatch['wake'], ...events: AgentEvent[]): TranslatedBatch {
  return { wake, events }
}

describe('Hermes event translator', () => {
  test.each([
    [{ result: { status: 'queued', subagent_id: 'child' } }, 'queued'],
    [{ result_text: '{"status":"delivered","subagent_id":"child"}' }, 'delivered'],
    [{ result: { error: 'Child finished' } }, 'refused'],
    [{ is_error: true }, 'refused'],
  ] as const)('observes delegate_task steering through the parent (%j)', (completion, state) => {
    const { send } = setup()
    const args = { action: 'steer', subagent_id: 'child', message: 'Check the tests' }
    const message = {
      messageId: 'steer-1', via: 'parent-mediated', to: 'child', text: 'Check the tests',
      sourceRef: 'steer-1', parentSessionId: 'session-1', observedAt: TIME,
    } as const
    expect(send('tool.start', { tool_id: 'steer-1', name: 'delegate_task', args_text: JSON.stringify(args) }).events)
      .toContainEqual({ type: 'agent.message', message: { ...message, state: 'issued' } })
    expect(send('tool.complete', { tool_id: 'steer-1', ...completion }).events)
      .toContainEqual({ type: 'agent.message', message: { ...message, state } })
  })

  test('leaves steering at issued when no outcome is reported and ignores other tool actions', () => {
    const { send } = setup()
    const args = { action: 'steer', subagent_id: 'child', message: 'Check the tests' }
    send('tool.start', { tool_id: 'steer-unknown', name: 'delegate_task', args })
    expect(send('tool.complete', { tool_id: 'steer-unknown', result: {} }).events.some(e => e.type === 'agent.message')).toBe(false)
    const stop = send('tool.start', { tool_id: 'stop', name: 'delegate_task', args: { ...args, action: 'stop' } })
    expect(stop.events.some(e => e.type === 'agent.message')).toBe(false)
  })

  test('applies live todo snapshots without opening a turn', () => {
    const { send, translator } = setup()
    expect(send('todo.updated', { revision: 1, todos: [{ content: 'Review', status: 'pending' }] })).toEqual(
      batch('frame', { type: 'todo.write', items: [{ content: 'Review', status: 'pending' }] }),
    )
    expect(send('todo.updated', { revision: 2, todos: [] })).toEqual(batch('frame', { type: 'todo.write', items: [] }))
    expect(send('todo.updated', { revision: 3 })).toEqual(noBatch)
    expect(translator.isTurnOpen()).toBe(false)
  })

  test('applies successful todo completions from result, result text, or the wire snapshot', () => {
    const { send } = setup()
    const todos = [{ content: 'Review', status: 'completed' }] as const
    expect(send('tool.start', { tool_id: 'todos', name: 'todo_list' }).events.find(e => e.type === 'tool.call')).toMatchObject({
      presentation: { card: 'todo' },
    })
    expect(send('tool.complete', { tool_id: 'todos', result: { todos } }).events).toContainEqual({ type: 'todo.write', items: todos })
    for (const fields of [{ result_text: '{"todos":[]}' }, { todos: [] }]) {
      expect(send('tool.complete', { tool_id: 'todos', name: 'todo_list', ...fields }).events).toContainEqual({
        type: 'todo.write', items: [],
      })
    }
  })

  test('leaves the todo panel alone when a completion fails or has no snapshot', () => {
    const { send } = setup()
    const complete = (fields: object) => send('tool.complete', { tool_id: 'todos', name: 'todo_list', ...fields }).events
    const failed = complete({ result: { error: 'Invalid status', todos: [] } })
    expect(failed.find(e => e.type === 'tool.result')).toMatchObject({ isError: true, errorText: 'Invalid status' })
    expect(failed.some(e => e.type === 'todo.write')).toBe(false)
    expect(complete({ result: {} }).some(e => e.type === 'todo.write')).toBe(false)
  })

  test.each([
    { is_error: true, error: 'No model configured' },
    { result: { error: 'No model configured' } },
  ])('reports errors from a suppressed live delegation spawn (%j)', fields => {
    const { send } = setup()
    send('tool.start', { tool_id: 'delegate', name: 'delegate_task', args: { tasks: [{ goal: 'Review' }] } })
    expect(send('tool.complete', { tool_id: 'delegate', ...fields }).events).toContainEqual({
      type: 'notice', level: 'error', text: 'No model configured', callId: 'delegate',
    })
  })

  test('preserves the streamed assistant rows around a tool call and wakes at the source cadence', () => {
    let time = TIME
    const { send, translator } = setup({ now: () => time })
    expect(send('message.start')).toEqual(batch('sync',
      { type: 'turn.start', turn: 1, origin: 'user', time: TIME },
      { type: 'step.start', ...stepOne },
      { type: 'session.status', status: 'running' },
    ))
    expect(send('message.start')).toEqual(batch('sync'))
    expect(send('reasoning.delta', { text: 'Inspect first' })).toEqual(batch('frame',
      { type: 'assistant.attempt.start', ...attemptOne },
      { type: 'assistant.delta', attemptId: attemptOne.attemptId, index: 0, time: TIME, delta: { kind: 'reasoning', text: 'Inspect first' } },
    ))
    expect(send('message.delta', { text: 'Checking…' })).toEqual(batch('frame',
      { type: 'assistant.delta', attemptId: attemptOne.attemptId, index: 1, time: TIME, delta: { kind: 'text', text: 'Checking…' } },
    ))
    expect(send('tool.generating', { name: 'read' })).toEqual(batch('frame',
      { type: 'assistant.delta', attemptId: attemptOne.attemptId, index: 2, time: TIME, delta: { kind: 'other' } },
    ))
    expect(send('tool.start', { tool_id: 'call-1', name: 'read', args: { path: 'notes' } })).toEqual(batch('sync',
      { type: 'tool.call', seq: 1, anchor: 'tool-call-1', ...stepOne, callId: 'call-1', name: 'read', argsJson: '{"path":"notes"}', time: TIME },
    ))
    time += 50
    expect(send('tool.progress', { tool_id: 'call-1', message: 'Reading' })).toEqual(batch('frame',
      { type: 'tool.progress', callId: 'call-1', elapsedMs: 50 },
      { type: 'tool.output', callId: 'call-1', text: 'Reading\n', time },
    ))
    expect(send('tool.complete', { tool_id: 'call-1', result_text: 'contents', summary: 'ignored' })).toEqual(batch('sync',
      { type: 'tool.result', seq: 2, ...stepOne, callId: 'call-1', isError: false, time, content: [{ type: 'text', text: 'contents' }], text: 'contents' },
      { type: 'assistant.message', seq: 3, anchor: 'assistant-1-1', ...attemptOne, time, canonical: true, blocks: [{ type: 'reasoning', text: 'Inspect first' }, { type: 'text', text: 'Checking…' }] },
      { type: 'assistant.attempt.end', outcome: 'committed', ...attemptOne },
    ))
    expect(send('message.delta', { text: null })).toEqual(noBatch)
    expect(send('message.delta', { text: 'Found it.' })).toEqual(batch('frame',
      { type: 'step.end', ...stepOne },
      { type: 'step.start', ...stepTwo },
      { type: 'assistant.attempt.start', ...attemptTwo },
      { type: 'assistant.delta', attemptId: attemptTwo.attemptId, index: 1, time, delta: { kind: 'text', text: 'Found it.' } },
    ))
    expect(send('message.complete', { text: 'Found it.' })).toEqual(batch('sync',
      { type: 'assistant.message', seq: 4, anchor: 'assistant-1-2', ...attemptTwo, time, blocks: [{ type: 'text', text: 'Found it.' }], canonical: true },
      { type: 'assistant.attempt.end', outcome: 'committed', ...attemptTwo },
      { type: 'step.end', ...stepTwo },
      { type: 'turn.end', turn: 1, reason: { kind: 'completed' }, time },
      { type: 'session.status', status: 'idle' },
    ))
    expect(translator.isTurnOpen()).toBe(false)
    expect(translator.currentTurn()).toBe(1)
    expect(translator.nextSeq()).toBe(5)
  })

  test('deduplicates text and reasoning by turn ID, segment and offset', () => {
    const { send } = setup()
    expect(send('message.delta', { text: null, offset: 100 })).toEqual(noBatch)
    expect(send('message.delta', { text: 'A', offset: 0 }).wake).toBe('frame')
    expect(send('message.delta', { text: 'duplicate', offset: 0 })).toEqual(noBatch)
    expect(send('message.delta', { text: 'B', turn_id: 'wire-1', segment: 2, offset: 3 }).wake).toBe('frame')
    expect(send('message.delta', { text: 'older', turn_id: 'wire-1', segment: 2, offset: 2 })).toEqual(noBatch)
    expect(send('message.delta', { text: 'C', turn_id: 'wire-1', segment: 3, offset: 0 }).wake).toBe('frame')
    expect(send('message.delta', { text: 'D', turn_id: 'wire-2', segment: 2, offset: 3 }).wake).toBe('frame')
    expect(send('thinking.delta', { text: '(=^･ω･^=) kneading the problem...' })).toEqual(noBatch)
    expect(send('reasoning.delta', { delta: 'thought', turn_id: 'wire-2', segment: 2, offset: 3 }).wake).toBe('frame')
    expect(send('reasoning.available', { text: 'duplicate', turn_id: 'wire-2', segment: 2, offset: 3 })).toEqual(noBatch)
    expect(send('message.interim', { text: 'duplicate', already_streamed: true })).toEqual(noBatch)
    expect(send('message.interim', { text: 'E' }).wake).toBe('frame')
    expect(send('message.complete').events[0]).toMatchObject({ blocks: [{ type: 'reasoning', text: 'thought' }, { type: 'text', text: 'ABCDE' }] })
    expect(send('message.delta', { text: 'new turn', turn_id: 'wire-1', segment: 2, offset: 3 }).wake).toBe('frame')
  })

  test('retains partial output and maps usage and finite cost on an interrupted completion', () => {
    const { send } = setup({ initialModel: 'model-a' })
    send('message.delta', { text: 'Partial reply' })
    send('reasoning.delta', { text: 'Interim reasoning' })
    const usage = { input: 5, output: 7, cacheRead: 0, cacheWrite: 2 }
    expect(send('message.complete', {
      partial: true, status: 'cancelled', error: 'ignored', warning: 'Turn stopped early',
      reasoning: 'Final reasoning', usage: { input_tokens: 5, prompt_tokens: 50, completion_tokens: 7, cache_read_tokens: 0, cache_creation_tokens: 2, cost_usd: 0.25 },
    })).toEqual(batch('sync',
      { type: 'assistant.message', seq: 1, anchor: 'assistant-1-1', ...attemptOne, time: TIME, model: 'model-a', blocks: [{ type: 'reasoning', text: 'Final reasoning' }, { type: 'text', text: 'Partial reply' }], usage, interrupted: true, canonical: true },
      { type: 'assistant.attempt.end', ...attemptOne, outcome: 'aborted' },
      { type: 'notice', level: 'warning', text: 'Turn stopped early' },
      { type: 'step.end', ...stepOne },
      { type: 'turn.end', turn: 1, reason: { kind: 'interrupted' }, time: TIME, usage, cost: { amount: 0.25, currency: 'USD', source: 'backend' } },
      { type: 'session.status', status: 'idle' },
    ))
  })

  test('opens and closes a turn for an error-only completion', () => {
    const { send } = setup()
    expect(send('message.complete', { status: 'failed', failure_reason: 'Unavailable', usage: { cost_usd: Infinity } })).toEqual(batch('sync',
      { type: 'turn.start', turn: 1, origin: 'user', time: TIME },
      { type: 'step.start', ...stepOne },
      { type: 'session.status', status: 'running' },
      { type: 'step.end', ...stepOne },
      { type: 'turn.end', turn: 1, reason: { kind: 'error', message: 'Unavailable' }, time: TIME },
      { type: 'session.status', status: 'idle' },
    ))
    expect(send('message.complete', { error: 'Explicit error' }).events).toContainEqual({
      type: 'turn.end', turn: 2, reason: { kind: 'error', message: 'Explicit error' }, time: TIME,
    })
  })

  test('diffs snapshot fields and shares its cache with live settings updates', () => {
    const { send, translator } = setup({ initialModel: 'current-model', initialTitle: 'Current title', initialContextWindow: 100 })
    expect(translator.syncInfo(undefined)).toBe(NO_EVENTS)
    expect(send('session.info', { title: 'Current title', model: 'current-model', context_max: 100, running: false })).toEqual({ wake: 'sync', events: [idle] })
    expect(send('session.info', { title: '', model: '', context_window: -1, running: false })).toEqual(noBatch)
    expect(translator.syncInfo({ title: 'New title', model: 'new-model', provider: 'provider-a', context_max: 200, running: true })).toEqual([
      { type: 'session.title', title: 'New title', source: 'auto' },
      { type: 'model.changed', model: 'new-model', provider: 'provider-a', source: 'settings' },
      { type: 'context.capacity', contextWindow: 200 },
      running,
    ])
    expect(send('session.title', { title: 'New title' })).toEqual(noBatch)
    expect(send('session.title', { title: 'Renamed' })).toEqual(batch('sync', { type: 'session.title', title: 'Renamed', source: 'auto' }))
    expect(send('session.info', { model: 'new-model', title: 'Renamed', context_window: 200, running: true })).toEqual(noBatch)
    expect(send('session.info', { model: 'final-model' })).toEqual(batch('sync', { type: 'model.changed', model: 'final-model', provider: 'provider-a', source: 'settings' }))
  })

  test('updates status when a recognized value changes', () => {
    const { send } = setup()
    expect(send('status.update', { kind: 'lifecycle', text: 'Ready' })).toEqual({ wake: 'sync', events: [idle] })
    expect(send('status.update', { status: 'thinking' })).toEqual({ wake: 'sync', events: [running] })
    expect(send('status.update', { kind: 'streaming' })).toEqual(noBatch)
    expect(send('status.update', { status: 'waiting' })).toEqual(batch('sync', { type: 'session.status', status: 'requires-action' }))
    expect(send('status.update', { kind: 'heartbeat', text: 'still connected' })).toEqual(noBatch)
  })

  test('brackets automatic compaction once despite repeated gateway status updates', () => {
    const { send } = setup()
    expect(send('status.update', { kind: 'compacted', text: 'Complete' })).toEqual(noBatch)
    expect(send('status.update', { kind: 'compacting', text: 'Compacting context' })).toEqual(batch('sync',
      { type: 'compaction.start', trigger: 'auto', cancellable: false, time: TIME },
    ))
    expect(send('status.update', { kind: 'compacting', text: 'Still compacting' })).toEqual(noBatch)
    expect(send('status.update', { kind: 'compacted', text: 'Complete' })).toEqual(batch('sync',
      { type: 'compaction.end', ok: true, time: TIME },
    ))
    expect(send('status.update', { kind: 'compacted', text: 'Complete' })).toEqual(noBatch)
  })

  test('clears automatic compaction when the turn ends without a completion status', () => {
    const { send } = setup()
    send('message.start')
    send('status.update', { kind: 'compacting', text: 'Compacting context' })
    expect(send('message.complete', { status: 'interrupted' }).events).toContainEqual({
      type: 'compaction.end', ok: false, time: TIME,
    })
    expect(send('status.update', { kind: 'compacted', text: 'Late completion' })).toEqual(noBatch)
  })

  test('clears automatic compaction in forceCloseTurn when no turn is open', () => {
    const { send, translator } = setup()
    send('status.update', { kind: 'compacting', text: 'Compacting context' })
    expect(translator.forceCloseTurn({ kind: 'completed' })).toEqual([
      { type: 'compaction.end', ok: false, time: TIME },
    ])
    expect(translator.forceCloseTurn({ kind: 'completed' })).toBe(NO_EVENTS)
    expect(send('status.update', { kind: 'compacted', text: 'Late' })).toEqual(noBatch)
  })

  test('clears automatic compaction before closing an open turn in forceCloseTurn', () => {
    const { send, translator } = setup()
    const reason = { kind: 'error', message: 'disconnected' } as const
    send('message.start')
    send('status.update', { kind: 'compacting' })
    expect(translator.forceCloseTurn(reason)).toEqual([
      { type: 'compaction.end', ok: false, time: TIME },
      { type: 'step.end', ...stepOne },
      { type: 'turn.end', turn: 1, reason, time: TIME },
      idle,
    ])
  })

  test('localizes reclaim warnings', () => {
    expect(setup().send('session.reclaimed')).toEqual(batch('sync', { type: 'notice', level: 'warning', text: 'Hermes reclaimed this session. Resume it to continue.' }))
    expect(setup({ locale: () => 'zh' }).send('session.reclaimed')).toEqual(batch('sync', { type: 'notice', level: 'warning', text: 'Hermes 已回收此会话。请恢复会话以继续。' }))
  })

  test('forwards notices and logs only the type of an unknown event', () => {
    const debug: string[] = []
    const { send } = setup({ debug: (message) => debug.push(message) })
    expect(send('error', { message: 'Offline' })).toEqual(batch('sync', { type: 'notice', level: 'error', text: 'Offline' }))
    expect(send('notice', { message: 'Connected' })).toEqual(batch('sync', { type: 'notice', level: 'notice', text: 'Connected' }))
    expect(send('gateway.unknown', { ticket: 'private-value' })).toEqual(noBatch)
    expect(debug).toEqual(['gateway.unknown'])
  })

  test('subtracts cumulative usage across completed turns', () => {
    const { send } = setup()
    send('message.start')
    send('message.complete', { text: 'First', usage: { input_tokens: 80, output_tokens: 8 } })
    send('message.start')
    const reply = send('message.complete', { text: 'Second', usage: { input_tokens: 110, output_tokens: 11 } })
    expect(reply.events.find(e => e.type === 'assistant.message')?.usage).toEqual({ input: 30, output: 3 })
  })

  test('books a fresh baseline after cumulative token counters reset', () => {
    const { send } = setup()
    send('message.start')
    send('message.complete', { text: 'First', usage: { input: 30, output: 10, prompt: 100, cache_read: 70 } })
    send('message.start')
    const reset = send('message.complete', { text: 'Reset', usage: { input: 35, output: 12, prompt: 40, cache_read: 5 } })
    expect(reset.events.find(e => e.type === 'assistant.message')?.usage)
      .toEqual({ input: 35, output: 12, cacheRead: 5 })
    send('message.start')
    const next = send('message.complete', { text: 'Next', usage: { input: 40, output: 14, prompt: 50, cache_read: 10 } })
    expect(next.events.find(e => e.type === 'assistant.message')?.usage)
      .toEqual({ input: 5, output: 2, cacheRead: 5 })
  })

  test('detects a counter reset in snapshots without explicit prompt totals', () => {
    const { send } = setup()
    send('message.start')
    send('message.complete', { text: 'First', usage: { input_tokens: 100, output_tokens: 5 } })
    send('message.start')
    const reset = send('message.complete', { text: 'Reset', usage: { input_tokens: 10, output_tokens: 7 } })
    expect(reset.events.find(e => e.type === 'assistant.message')?.usage).toEqual({ input: 10, output: 7 })
  })

  test('clamps negative component deltas from embedded cache percentage rounding', () => {
    const { send } = setup()
    send('message.start')
    send('message.complete', { text: 'First', usage: { input: 10000, output: 10, prompt: 10000, cache_hit_pct: 50 } })
    send('message.start')
    const reply = send('message.complete', {
      text: 'Second', usage: { input: 10001, output: 12, prompt: 10001, cache_hit_pct: 49.98 },
    })
    expect(reply.events.find(e => e.type === 'assistant.message')?.usage).toEqual({ input: 3, output: 2, cacheRead: 0 })
  })

  test('seeds the resume baseline from the first idle usage snapshot', () => {
    const { send } = setup()
    expect(send('session.usage', {
      input_tokens: 0, output_tokens: 5, prompt_tokens: 100, cache_read_tokens: 100, cache_write_tokens: 0,
      usage: { input: 100, output: 5, prompt: 100, context_used: 50, context_max: 1000, cache_hit_pct: 100 },
    })).toEqual(batch('frame', { type: 'context.usage', used: 50, max: 1000 }))
    send('session.usage', { input_tokens: 8, output_tokens: 7, prompt_tokens: 108, cache_read_tokens: 100 })
    send('message.start')
    const reply = send('message.complete', {
      text: 'Resumed', usage: { input: 10, output: 8, prompt: 110, cache_read: 100, cache_write: 0 },
    })
    expect(reply.events.find(e => e.type === 'assistant.message')?.usage)
      .toEqual({ input: 10, output: 3, cacheRead: 0, cacheWrite: 0 })
  })

  test('preserves last request usage when completion repeats the cumulative snapshot', () => {
    const { send } = setup()
    const usage = { input: 10, output: 3, prompt: 10 }
    send('message.start')
    send('message.complete', { text: 'First', usage })
    send('message.start')
    const reply = send('message.complete', { text: 'Reused', response_reused: true, usage })
    expect(reply.events.find(e => e.type === 'assistant.message')?.usage).toBeUndefined()
    expect(reply.events.find(e => e.type === 'turn.end')?.usage).toBeUndefined()
  })

  test('suppresses all-zero usage after a backend reset', () => {
    const { send } = setup()
    send('message.start')
    const first = send('message.complete', { text: 'First', usage: { input: 0, output: 0 } })
    expect(first.events.find(e => e.type === 'assistant.message')?.usage).toEqual({ input: 0, output: 0 })
    send('message.start')
    send('message.complete', { text: 'Billed', usage: { input: 10, output: 3 } })
    send('message.start')
    const reset = send('message.complete', { text: 'Reset', usage: { input: 0, output: 0 } })
    expect(reset.events.find(e => e.type === 'assistant.message')?.usage).toBeUndefined()
  })

  test('books cumulative usage on the commentary for the completed parallel tool batch', () => {
    const { send } = setup()
    send('message.start')
    send('message.delta', { text: 'Checking files' })
    send('tool.start', { tool_id: 'a', name: 'read' })
    send('tool.start', { tool_id: 'b', name: 'read' })
    send('session.usage', { input_tokens: 20, output_tokens: 4 })
    send('session.usage', { input_tokens: 30, output_tokens: 6 })
    const first = send('tool.complete', { tool_id: 'a' })
    expect(first.events.map(e => e.type)).toEqual(['tool.result'])
    const tools = send('tool.complete', { tool_id: 'b' })
    expect(tools.events.find(e => e.type === 'assistant.message'))
      .toMatchObject({ step: 1, usage: { input: 30, output: 6 } })
    send('message.delta', { text: 'Done' })
    const reply = send('message.complete', { usage: { input_tokens: 50, output_tokens: 8 } })
    expect(reply.events.find(e => e.type === 'assistant.message'))
      .toMatchObject({ step: 2, usage: { input: 20, output: 2 } })
  })

  test('books a tool-only step separately from the following text step', () => {
    const { send } = setup({ initialModel: 'model-a' })
    send('message.start')
    send('tool.start', { tool_id: 'a', name: 'read' })
    send('session.usage', { input_tokens: 30, output_tokens: 6 })
    const tools = send('tool.complete', { tool_id: 'a' })
    expect(tools.events.find(e => e.type === 'usage')).toEqual({
      type: 'usage', seq: 3, ...stepOne, time: TIME, model: 'model-a', usage: { input: 30, output: 6 },
    })
    send('message.delta', { text: 'Done' })
    const reply = send('message.complete', { usage: { input_tokens: 50, output_tokens: 7 } })
    expect(reply.events.find(e => e.type === 'assistant.message'))
      .toMatchObject({ step: 2, usage: { input: 20, output: 1 } })
  })

  test('counts cache growth after a tool step in a fully cached turn', () => {
    const { send } = setup()
    send('message.start')
    send('tool.start', { tool_id: 'a', name: 'read' })
    send('session.usage', {
      input_tokens: 0, output_tokens: 5, prompt_tokens: 100, cache_read_tokens: 100, cache_write_tokens: 0,
      usage: { input: 100, output: 5, prompt: 100, cache_hit_pct: 100 },
    })
    const tools = send('tool.complete', { tool_id: 'a' })
    expect(tools.events.find(e => e.type === 'usage')?.usage).toEqual({ input: 0, output: 5, cacheRead: 100, cacheWrite: 0 })
    const reply = send('message.complete', {
      text: 'Done', usage: { input: 160, output: 7, prompt: 160, cache_hit_pct: 100 },
    })
    expect(reply.events.find(e => e.type === 'assistant.message')?.usage)
      .toMatchObject({ input: 0, output: 2, cacheRead: 60 })
  })

  test('normalizes embedded prompt and cache counters before booking step deltas', () => {
    const { send } = setup()
    send('message.start')
    send('tool.start', { tool_id: 'a', name: 'read' })
    send('session.usage', { usage: { input: 30, output: 5, prompt: 100, cache_hit_pct: 60 } })
    const tools = send('tool.complete', { tool_id: 'a' })
    expect(tools.events.find(e => e.type === 'usage')?.usage)
      .toEqual({ input: 30, output: 5, cacheRead: 60, cacheWrite: 10 })
    const reply = send('message.complete', {
      text: 'Done', usage: { input: 40, output: 7, prompt: 200, cache_hit_pct: 70 },
    })
    expect(reply.events.find(e => e.type === 'assistant.message')?.usage)
      .toEqual({ input: 10, output: 2, cacheRead: 80, cacheWrite: 10 })
  })

  test('keeps known cumulative cache counters across sparse usage snapshots', () => {
    const { send } = setup()
    send('message.start')
    send('message.complete', { text: 'First', usage: { input: 30, output: 5, prompt: 100, cache_read: 70 } })
    send('message.start')
    const sparse = send('message.complete', { text: 'Sparse', usage: { input: 40, output: 7 } })
    expect(sparse.events.find(e => e.type === 'assistant.message')?.usage).toEqual({ input: 10, output: 2 })
    send('message.start')
    const reply = send('message.complete', { text: 'Next', usage: { input: 50, output: 10, prompt: 150, cache_read: 100 } })
    expect(reply.events.find(e => e.type === 'assistant.message')?.usage).toEqual({ input: 10, output: 3, cacheRead: 30 })
  })

  test('books the latest turn snapshot when completion has no usage payload', () => {
    const { send } = setup()
    send('message.start')
    send('session.usage', { input_tokens: 20, output_tokens: 5 })
    const reply = send('message.complete', { text: 'Done' })
    expect(reply.events.find(e => e.type === 'assistant.message')?.usage).toEqual({ input: 20, output: 5 })
  })

  test('reports context.usage on mid-turn session.usage without double-counting incremental usage', () => {
    const { send } = setup({ initialModel: 'model-a' })
    expect(send('session.usage', { total_tokens: 0, context_window: 100 })).toEqual(batch('frame', { type: 'context.usage', used: 0, max: 100 }))
    expect(send('session.usage', { input_tokens: 2 })).toEqual(noBatch)
    send('message.start')
    expect(send('session.usage', { context_window: 100, usage: { prompt_tokens: 5, completion_tokens: 4, cache_write_tokens: 1 } })).toEqual(batch('frame',
      { type: 'context.usage', used: 9, max: 100 },
    ))
  })

  test('reads the Hermes status-bar usage payload and books final usage once on message.complete', () => {
    const { send } = setup()
    send('message.start')
    expect(send('session.usage', {
      usage: { input: 10, output: 2, prompt: 11, completion: 3, total: 12, context_used: 8, context_max: 100, cache_read: 1 },
    })).toEqual(batch('frame',
      { type: 'context.usage', used: 8, max: 100 },
    ))
    expect(send('message.complete', { text: 'Done', usage: { prompt: 4, completion: 2, cache_write: 0 } }).events[0])
      .toMatchObject({ type: 'assistant.message', usage: { input: 4, output: 2, cacheWrite: 0 } })
  })

  test('carries canonical session.usage cache counters onto message.complete and fixes zero-input fallback', () => {
    const { send } = setup()
    send('message.start')
    send('session.usage', {
      input_tokens: 1200,
      output_tokens: 500,
      cache_read_tokens: 10200,
      cache_write_tokens: 600,
      prompt_tokens: 12000,
      usage: { input: 1200, output: 500, prompt: 12000, context_used: 6000, context_max: 200000, cache_hit_pct: 85 },
    })
    expect(send('message.complete', {
      text: 'Cached reply',
      usage: { input: 1200, output: 500, prompt: 12000, cache_hit_pct: 85 },
    }).events[0]).toMatchObject({
      type: 'assistant.message',
      usage: { input: 1200, output: 500, cacheRead: 10200, cacheWrite: 600 },
    })

    // 100% cache hit in a fresh session: tui_usage falls back to prompt_tokens.
    const fullHit = setup().send
    fullHit('message.start')
    fullHit('session.usage', {
      input_tokens: 0,
      output_tokens: 300,
      cache_read_tokens: 12000,
      cache_write_tokens: 0,
      prompt_tokens: 12000,
      usage: { input: 12000, output: 300, prompt: 12000, cache_hit_pct: 100 },
    })
    expect(fullHit('message.complete', {
      text: 'Full cache hit',
      usage: { input: 12000, output: 300, prompt: 12000, cache_hit_pct: 100 },
    }).events[0]).toMatchObject({
      type: 'assistant.message',
      usage: { input: 0, output: 300, cacheRead: 12000, cacheWrite: 0 },
    })

    // The next turn without session.usage does not inherit stale cache counters.
    fullHit('message.start')
    const uncached = fullHit('message.complete', {
      text: 'No cache',
      usage: { input: 500, output: 400, prompt: 12500 },
    }).events[0]
    expect(uncached).toMatchObject({ type: 'assistant.message', usage: { input: 500, output: 100 } })
    expect(uncached?.type === 'assistant.message' ? uncached.usage?.cacheRead : undefined).toBeUndefined()
  })

  test('derives cacheRead and cacheWrite from cache_hit_pct when raw cache counters are absent', () => {
    const { send } = setup()
    send('message.start')
    expect(send('message.complete', {
      text: 'Embedded gateway reply',
      usage: { input: 1200, output: 500, prompt: 12000, cache_hit_pct: 85 },
    }).events[0]).toMatchObject({
      type: 'assistant.message',
      usage: { input: 1200, output: 500, cacheRead: 10200, cacheWrite: 600 },
    })

    // A fresh embedded session with 100% cache hit has input === prompt on the wire.
    const fullHit = setup().send
    fullHit('message.start')
    expect(fullHit('message.complete', {
      text: 'Embedded full hit',
      usage: { input: 10000, output: 200, prompt: 10000, cache_hit_pct: 100 },
    }).events[0]).toMatchObject({
      type: 'assistant.message',
      usage: { input: 0, output: 200, cacheRead: 10000 },
    })
  })

  test('suppresses duplicate assistant.message on response_reused, books tool-only usage, and advances step for second tool batch', () => {
    const { send } = setup({ initialModel: 'model-a' })
    send('message.start')
    send('message.delta', { text: 'Running tools' })
    send('tool.start', { tool_id: 't1', name: 'read' })
    send('tool.complete', { tool_id: 't1', result_text: 'ok' })
    // Second tool batch without intervening text advances to step 2
    const secondTool = send('tool.start', { tool_id: 't2', name: 'write' })
    expect(secondTool.events.map(e => e.type)).toEqual(['step.end', 'step.start', 'tool.call'])
    expect(secondTool.events[2]).toMatchObject({ type: 'tool.call', step: 2, callId: 't2' })
    send('tool.complete', { tool_id: 't2', result_text: 'written' })
    // response_reused: true skips duplicate assistant.message but books turn-end usage via usage event
    const complete = send('message.complete', {
      text: 'Running tools',
      response_reused: true,
      usage: { input_tokens: 50, output_tokens: 10 },
    })
    expect(complete.events.some(e => e.type === 'assistant.message')).toBe(false)
    expect(complete.events.some(e => e.type === 'usage' && e.usage.input === 50 && e.usage.output === 10)).toBe(true)
  })

  test('commits streamed text when forceCloseTurn closes with reason completed', () => {
    const { send, translator } = setup()
    send('message.delta', { text: 'Partial answer' })
    const closed = translator.forceCloseTurn({ kind: 'completed' })
    expect(closed.some(e => e.type === 'assistant.message' && e.blocks[0]?.text === 'Partial answer')).toBe(true)
    expect(closed.some(e => e.type === 'assistant.attempt.end' && e.outcome === 'committed')).toBe(true)
    expect(closed.some(e => e.type === 'turn.end' && e.reason.kind === 'completed')).toBe(true)
  })

  test('keeps parallel tool results on the same step before a completion-only reply', () => {
    const { send } = setup()
    send('tool.generating')
    expect(send('tool.start', { tool_id: 'a', name: 'read', args_text: '[]', args: {} }).events[0])
      .toMatchObject({ type: 'tool.call', step: 1, argsJson: '[]' })
    expect(send('tool.start', { tool_id: 'b', name: 'read' }).events[0])
      .toMatchObject({ type: 'tool.call', step: 1, argsJson: '{}' })
    expect(send('tool.complete', { tool_id: 'b', result: { value: 123 } })).toEqual(batch('sync',
      { type: 'tool.result', seq: 3, ...stepOne, callId: 'b', isError: false, time: TIME, content: [{ type: 'text', text: '{"value":123}' }], text: '{"value":123}' },
    ))
    expect(send('tool.complete', { tool_id: 'a', is_error: true })).toEqual(batch('sync',
      { type: 'tool.result', seq: 4, ...stepOne, callId: 'a', isError: true, time: TIME, content: [], text: '', errorText: 'Tool execution failed' },
      { type: 'assistant.attempt.end', ...attemptOne, outcome: 'committed' },
    ))
    expect(send('message.complete', { text: 'Done' }).events.slice(0, 3)).toEqual([
      { type: 'step.end', ...stepOne },
      { type: 'step.start', ...stepTwo },
      { type: 'assistant.message', seq: 5, anchor: 'assistant-1-2', ...attemptTwo, canonical: true, time: TIME, blocks: [{ type: 'text', text: 'Done' }] },
    ])
  })

  test('force-closes an open turn and clears the tool and replay state', () => {
    const { send, translator } = setup()
    const reason = { kind: 'interrupted' } as const
    expect(translator.forceCloseTurn(reason)).toBe(NO_EVENTS)
    send('message.delta', { text: 'before', turn_id: 'wire', offset: 0 })
    send('tool.start', { tool_id: 'call-1', name: 'read' })
    expect(translator.forceCloseTurn(reason)).toEqual([
      { type: 'assistant.attempt.end', ...attemptOne, outcome: 'aborted' },
      { type: 'step.end', ...stepOne },
      { type: 'turn.end', turn: 1, reason, time: TIME },
      idle,
    ])
    expect(translator.forceCloseTurn(reason)).toBe(NO_EVENTS)
    expect(send('tool.progress', { tool_id: 'call-1', message: ' ' })).toEqual(batch('frame', { type: 'tool.progress', callId: 'call-1', elapsedMs: 0 }))
    expect(send('message.delta', { text: 'after', turn_id: 'wire', offset: 0 }).wake).toBe('frame')
    expect(translator.currentTurn()).toBe(2)
    translator.resetStreaming()
    expect(translator.isTurnOpen()).toBe(false)
    expect(translator.nextSeq()).toBe(2)
  })
})
