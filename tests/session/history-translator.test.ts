import { describe, expect, test } from 'bun:test'
import type { AgentEvent } from '../../src/contracts/dsh-tui.js'
import * as history from '../../src/session/history-translator.js'

const TIME = 1_750_000_000_000
const now = () => TIME

const textBlock = (text: string) => ({ type: 'text', text })

const delegationResult = (result: object, args = {}, callId = 'call-delegate') => ({
  role: 'tool', name: 'delegate_task', tool_call_id: callId, args, content: JSON.stringify(result),
})

const backgroundDispatch = (...subagentIds: string[]) => delegationResult({
  status: 'dispatched', mode: 'background', count: subagentIds.length,
  delegation_id: 'deleg_e15a8990', subagent_ids: subagentIds, goals: ['Review the code', 'Run checks'],
}, { tasks: [{ option: 'review' }, {}] })

const batchHeader = '[ASYNC DELEGATION BATCH COMPLETE — deleg_e15a8990]'

describe('Hermes history translation', () => {
  test.each([
    [{ status: 'queued' }, 'queued'],
    [{ status: 'delivered' }, 'delivered'],
    [{ error: 'Child finished' }, 'refused'],
  ] as const)('replays steering with the original call identity (%j)', (result, state) => {
    const args = { action: 'steer', subagent_id: 'child', message: 'Check the tests' }
    const { events } = history.translateHermesHistory([
      { role: 'assistant', timestamp: 1, tool_calls: [{ id: 'steer', function: { name: 'delegate_task', arguments: JSON.stringify(args) } }] },
      { ...delegationResult(result, {}, 'steer'), timestamp: 2, content: `<untrusted_tool_result source="delegate_task">\nTool output.\n\n${JSON.stringify(result)}\n</untrusted_tool_result>` },
      { ...delegationResult(result, args, 'result-only'), timestamp: 3 },
    ], { now, sessionId: 'parent' })
    expect(events.filter(e => e.type === 'agent.message').map(e => e.message)).toEqual([
      { messageId: 'steer', via: 'parent-mediated', to: 'child', text: args.message, state: 'issued', observedAt: 1000, sourceRef: 'steer', parentSessionId: 'parent' },
      { messageId: 'steer', via: 'parent-mediated', to: 'child', text: args.message, state, observedAt: 2000, sourceRef: 'steer', parentSessionId: 'parent' },
      { messageId: 'result-only', via: 'parent-mediated', to: 'child', text: args.message, state: 'issued', observedAt: 3000, sourceRef: 'result-only', parentSessionId: 'parent' },
      { messageId: 'result-only', via: 'parent-mediated', to: 'child', text: args.message, state, observedAt: 3000, sourceRef: 'result-only', parentSessionId: 'parent' },
    ])
    expect(events.some(e => e.type === 'subagent.start')).toBe(false)
  })

  test('replays todo snapshots in order and clears the panel after cancellation', () => {
    const { events } = history.translateHermesHistory([
      { role: 'assistant', tool_calls: [{ id: 'first', function: { name: 'todo_list', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'first', content: '{"todos":[{"content":"Review","status":"in_progress"}]}' },
      { role: 'tool', name: 'todo_list', tool_call_id: 'clear' },
    ], { now, rawMessages: [
      { role: 'tool', tool_call_id: 'clear', content: '{"todos":[{"content":"Review","status":"cancelled"}]}' },
    ] })
    expect(events.find(e => e.type === 'tool.call')).toMatchObject({ presentation: { card: 'todo' } })
    expect(events.filter(e => e.type === 'todo.write')).toEqual([
      { type: 'todo.write', items: [{ content: 'Review', status: 'in_progress' }] },
      { type: 'todo.write', items: [] },
    ])
  })

  test('does not replay todo snapshots from tool errors or malformed history', () => {
    const { events } = history.translateHermesHistory([
      { role: 'tool', name: 'todo_list', content: '{"error":"Invalid status","todos":[]}' },
      { role: 'tool', name: 'todo_list', is_error: true, content: '{"todos":[]}' },
      { role: 'tool', name: 'todo_list', content: 'Not a snapshot' },
    ], { now })
    expect(events.find(e => e.type === 'tool.result')).toMatchObject({ isError: true, errorText: 'Invalid status' })
    expect(events.some(e => e.type === 'todo.write')).toBe(false)
  })

  test('settles a background agent from the Hermes batch notification', () => {
    const { events, anchorToRowId, anchorToCount } = history.translateHermesHistory([
      { role: 'user', row_id: 1, text: 'Review this change' },
      backgroundDispatch('sa-0-51242360'),
      {
        role: 'user', row_id: 3, display_kind: 'async_delegation_complete',
        display_metadata: { display_text: 'Subagent Task Completed: Review the code' },
        content: [
          batchHeader,
          'A background fan-out unit you dispatched earlier — 1 subagent(s) — has finished; its consolidated results are below.',
          '',
          '--- ✓ TASK 1/1: Review the code  (status=completed, api_calls=9, 185.39s) ---',
          '  Review passed.  ',
          'Full live transcript (complete tool/assistant trace): /path/to/trace.jsonl',
          '',
          '[INTERNAL NOTIFICATION — act on this result]',
        ].join('\n'),
      },
      { role: 'assistant', text: 'The review passed.' },
    ], { now })
    expect(events.find(event => event.type === 'tool.call')).toMatchObject({ presentation: { card: 'subagent' } })
    expect(events.filter(event => event.type === 'subagent.start' || event.type === 'subagent.end')).toEqual([
      { type: 'subagent.start', agentId: 'sa-0-51242360', parentCallId: 'call-delegate', description: 'Review the code', kind: 'review', background: true, depth: 1, time: TIME },
      { type: 'subagent.end', agentId: 'sa-0-51242360', status: 'completed', summary: 'Review passed.', usage: { durationMs: 185390 }, time: TIME },
    ])
    const notification = events.findIndex(event => event.type === 'turn.start' && event.origin === 'notification')
    expect(events[notification - 1]).toMatchObject({ type: 'turn.end', turn: 1 })
    expect(events[notification + 1]).toEqual({ type: 'notice', level: 'info', text: 'Subagent Task Completed: Review the code' })
    expect(events.find(event => event.type === 'assistant.message')).toMatchObject({ turn: 2 })
    expect(events.filter(event => event.type === 'user.message')).toHaveLength(1)
    expect(anchorToRowId.has('hermes-row-3')).toBe(false)
    expect(anchorToCount.has('hermes-row-3')).toBe(false)
  })

  test('replays legacy fan-out notifications with a distinct card for each task', () => {
    const { events } = history.translateHermesHistory([
      backgroundDispatch('sa-first', 'sa-second'),
      { role: 'user', content: [
        batchHeader,
        '--- ✓ TASK 1/2: Review the code  (status=done) ---',
        'Review passed.',
        '--- ✗ TASK 2/2: Run checks\non Node  (status=timeout, 0.0015s) ---',
        'Partial output:',
        'Checks timed out.',
        '[INTERNAL NOTIFICATION — act on this result]',
      ].join('\r\n') },
    ], { now })
    const starts = events.filter(event => event.type === 'subagent.start')
    expect(starts.map(event => event.agentId)).toEqual(['sa-first', 'sa-second'])
    for (const start of starts) expect(start).not.toHaveProperty('parentCallId')
    expect(events.filter(event => event.type === 'subagent.end')).toEqual([
      { type: 'subagent.end', agentId: 'sa-first', status: 'completed', summary: 'Review passed.', time: TIME },
      { type: 'subagent.end', agentId: 'sa-second', status: 'failed', summary: 'Partial output:\r\nChecks timed out.', usage: { durationMs: 2 }, time: TIME },
    ])
    expect(events).toContainEqual({ type: 'notice', level: 'info', text: '2 background agents finished' })
    expect(events.some(event => event.type === 'user.message')).toBe(false)
  })

  test('starts and settles a task whose dispatch predates the history window', () => {
    const { events } = history.translateHermesHistory([
      { role: 'user', content: `${batchHeader}\n--- ✗ TASK 2/2: Run checks  (status=interrupted) ---\nStopped.` },
    ], { now })
    expect(events.slice(0, 3)).toEqual([
      { type: 'subagent.start', agentId: 'deleg_e15a8990-task-2', description: 'Run checks', background: true, depth: 1, time: TIME },
      { type: 'subagent.end', agentId: 'deleg_e15a8990-task-2', status: 'cancelled', summary: 'Stopped.', time: TIME },
      { type: 'turn.start', turn: 1, origin: 'notification', time: TIME },
    ])
  })

  test('settles a legacy single completion without a task block', () => {
    const { events } = history.translateHermesHistory([
      backgroundDispatch('sa-first'),
      { role: 'user', content: '[ASYNC DELEGATION COMPLETE — deleg_e15a8990]\nOriginal goal: Review the code\nStatus: completed   API calls: 3   Duration: 2.25s\n--- RESULT ---\nReviewed.' },
    ], { now })
    expect(events.filter(event => event.type === 'subagent.end')).toEqual([
      { type: 'subagent.end', agentId: 'sa-first', status: 'completed', summary: 'Reviewed.', usage: { durationMs: 2250 }, time: TIME },
    ])
  })

  test('replays synchronous delegation as an immediate start and end', () => {
    const args = JSON.stringify({ action: 'spawn', tasks: [{ goal: 'Inspect code', option: 'review' }] })
    const { events } = history.translateHermesHistory([
      { role: 'assistant', tool_calls: [{ id: 'call-delegate', function: { name: 'delegate_task', arguments: args } }] },
      delegationResult({ results: [{ task_index: 0, subagent_id: 'sa-sync', status: 'completed', summary: '  Done.  ', duration_seconds: 1.25 }] }),
    ], { now })
    const startIndex = events.findIndex(event => event.type === 'subagent.start')
    expect(events.slice(startIndex, startIndex + 2)).toEqual([
      { type: 'subagent.start', agentId: 'sa-sync', parentCallId: 'call-delegate', description: 'Inspect code', kind: 'review', background: false, depth: 1, time: TIME },
      { type: 'subagent.end', agentId: 'sa-sync', status: 'completed', summary: 'Done.', usage: { durationMs: 1250 }, time: TIME },
    ])
  })

  test('closes a dangling background subagent after the last turn', () => {
    const { events } = history.translateHermesHistory([backgroundDispatch('sa-first')], { now })
    expect(events.at(-2)?.type).toBe('turn.end')
    expect(events.at(-1)).toEqual({ type: 'subagent.end', agentId: 'sa-first', status: 'unknown', time: TIME })
  })

  test.each([
    { content: '{"error":"No model configured"}' },
    { content: '', is_error: true, error: 'No model configured' },
  ])('shows a spawn error when its raw card is suppressed (%j)', fields => {
    const { events } = history.translateHermesHistory([{ ...delegationResult({}), ...fields }], { now })
    expect(events).toContainEqual({ type: 'notice', level: 'error', text: 'No model configured', callId: 'call-delegate' })
    expect(events.some(event => event.type === 'subagent.start')).toBe(false)
  })

  test('translates synthetic user rows into notices without creating user prompts or anchors', () => {
    const { events, anchorToCount } = history.translateHermesHistory([
      { role: 'user', text: 'Original prompt', timestamp: TIME },
      { role: 'user', display_kind: 'process_complete', content: 'Raw process output', timestamp: TIME + 1 },
      { role: 'user', display_kind: 'auto_continue', content: 'Raw continuation' },
      { role: 'user', display_kind: 'model_switch', display_metadata: { display_text: 'Switched to model A' } },
      { role: 'user', display_kind: 'personality_switch' },
      { role: 'user', display_kind: 'internal_notification', content: 'Raw internal data' },
    ], { now })
    expect(events.filter(event => event.type === 'user.message')).toHaveLength(1)
    expect([...anchorToCount.keys()]).toEqual(['hermes-msg-0'])
    expect(events.filter(event => event.type === 'notice').map(event => event.text)).toEqual([
      'Background process finished', 'Resumed interrupted turn', 'Switched to model A', 'Personality changed',
    ])
    expect(events.filter(event => event.type === 'turn.start')).toEqual([
      { type: 'turn.start', origin: 'user', turn: 1, time: TIME, userMessageId: 'hermes-msg-0' },
      { type: 'turn.start', origin: 'notification', turn: 2, time: TIME + 1 },
    ])
  })

  test('restores user and assistant rows with stable anchors and normalized timestamps', () => {
    expect(typeof history.translateHermesHistory).toBe('function')
    const result = history.translateHermesHistory([
      { role: 'system', row_id: 1, text: 'Internal instructions' },
      { role: 'user', row_id: 11, text: 'Inspect this', content: 'Ignored', timestamp: 1_750_000_000.1236 },
      { role: 'assistant', row_id: 1.5, reasoning: 'Check the record', timestamp: TIME + 500, content: [
        textBlock('Found it'), { type: 'image' }, textBlock('Here it is'),
      ] },
      { role: 'user', row_id: 0, text: null, content: 'Command output', display_kind: 'command_output', timestamp: NaN },
    ], { sessionId: 'session-1', now })

    expect(result.events).toEqual([
      { type: 'turn.start', turn: 1, origin: 'user', userMessageId: 'hermes-row-11', time: TIME + 124 },
      { type: 'user.message', id: 'hermes-row-11', anchor: 'hermes-row-11', seq: 1, turn: 1, time: TIME + 124,
        source: 'user', text: 'Inspect this', blocks: [textBlock('Inspect this')] },
      { type: 'step.start', turn: 1, step: 1 },
      { type: 'assistant.message', seq: 2, turn: 1, step: 1, time: TIME + 500, anchor: 'hermes-msg-2',
        attemptId: 'hermes-msg-2', canonical: true, blocks: [
          { type: 'reasoning', text: 'Check the record' }, textBlock('Found it\nHere it is'),
        ] },
      { type: 'step.end', turn: 1, step: 1 },
      { type: 'turn.end', turn: 1, reason: { kind: 'completed' }, time: TIME + 500 },
      { type: 'turn.start', turn: 2, origin: 'user', userMessageId: 'hermes-msg-3', time: TIME },
      { type: 'user.message', id: 'hermes-msg-3', anchor: 'hermes-msg-3', seq: 3, turn: 2, time: TIME,
        source: 'command-output', text: 'Command output', blocks: [textBlock('Command output')] },
      { type: 'turn.end', turn: 2, reason: { kind: 'completed' }, time: TIME },
    ] satisfies AgentEvent[])
    expect([...result.anchorToRowId]).toEqual([['hermes-row-11', 11]])
    expect([...result.anchorToCount]).toEqual([['hermes-row-11', 2], ['hermes-msg-2', 3], ['hermes-msg-3', 4]])
    expect(result.maxSeq).toBe(3)
    expect(result.maxTurn).toBe(2)
  })

  test('pairs stored tool results with assistant calls in the same step', () => {
    const { events, anchorToCount, anchorToRowId, maxSeq, maxTurn } = history.translateHermesHistory([
      { role: 'assistant', row_id: 29, text: '', tool_calls: [
        { id: 'inspect', function: { name: 'read', arguments: '{"path":"notes"}' } },
        { id: 'find', name: 'search', arguments: { query: 'tag' } },
        { function: { name: 'list' } },
      ] },
      { role: 'tool', tool_call_id: 'inspect', text: 'contents' },
      { role: 'tool', tool_call_id: 'find', error: 'Unavailable' },
      { role: 'assistant', row_id: 33, reasoning: 'Try another way' },
    ], { now })

    expect(events).toEqual([
      { type: 'turn.start', turn: 1, origin: 'system', time: TIME },
      { type: 'step.start', turn: 1, step: 1 },
      { type: 'tool.call', callId: 'inspect', anchor: 'tool-inspect', seq: 1, turn: 1, step: 1, time: TIME,
        name: 'read', argsJson: '{"path":"notes"}' },
      { type: 'tool.call', callId: 'find', anchor: 'tool-find', seq: 2, turn: 1, step: 1, time: TIME,
        name: 'search', argsJson: '{"query":"tag"}' },
      { type: 'tool.call', callId: 'hermes-tool-29-2', anchor: 'tool-hermes-tool-29-2', seq: 3, turn: 1, step: 1,
        time: TIME, name: 'list', argsJson: '{}' },
      { type: 'tool.result', callId: 'inspect', seq: 4, turn: 1, step: 1, time: TIME,
        isError: false, text: 'contents', content: [textBlock('contents')] },
      { type: 'tool.result', callId: 'find', seq: 5, turn: 1, step: 1, time: TIME,
        isError: true, errorText: 'Unavailable', text: '', content: [textBlock('')] },
      { type: 'step.end', turn: 1, step: 1 },
      { type: 'step.start', turn: 1, step: 2 },
      { type: 'assistant.message', anchor: 'hermes-row-33', attemptId: 'hermes-row-33', seq: 6, turn: 1, step: 2,
        time: TIME, canonical: true, blocks: [{ type: 'reasoning', text: 'Try another way' }] },
      { type: 'step.end', turn: 1, step: 2 },
      { type: 'turn.end', turn: 1, reason: { kind: 'completed' }, time: TIME },
    ] satisfies AgentEvent[])
    expect([...anchorToRowId]).toEqual([['hermes-row-33', 33]])
    expect([...anchorToCount]).toEqual([['hermes-row-33', 4]])
    expect(maxSeq).toBe(6)
    expect(maxTurn).toBe(1)
  })

  test('synthesizes calls for standalone tool rows and display rows', () => {
    const { events } = history.translateHermesHistory([
      { role: 'tool', row_id: 42, labels: [{ kind: 'connector', name: 'lookup' }], args: { key: 'value' },
        content: [textBlock('No match')], is_error: true },
      { role: 'user', display_kind: 'tool', name: 'read', labels: [{ kind: 'tool', name: 'ignored' }], text: 'Data' },
      { role: 'tool', tool_call_id: 'known' },
    ], { now })

    expect(events).toEqual([
      { type: 'turn.start', turn: 1, origin: 'system', time: TIME },
      { type: 'step.start', turn: 1, step: 1 },
      { type: 'tool.call', callId: 'hermes-tool-42', anchor: 'tool-hermes-tool-42', seq: 1, turn: 1, step: 1,
        time: TIME, name: 'lookup', argsJson: '{"key":"value"}' },
      { type: 'tool.result', callId: 'hermes-tool-42', seq: 2, turn: 1, step: 1, time: TIME,
        isError: true, errorText: 'No match', text: 'No match', content: [textBlock('No match')] },
      { type: 'tool.call', callId: 'hermes-tool-1', anchor: 'tool-hermes-tool-1', seq: 3, turn: 1, step: 1,
        time: TIME, name: 'read', argsJson: '{}' },
      { type: 'tool.result', callId: 'hermes-tool-1', seq: 4, turn: 1, step: 1, time: TIME,
        isError: false, text: 'Data', content: [textBlock('Data')] },
      { type: 'tool.call', callId: 'known', anchor: 'tool-known', seq: 5, turn: 1, step: 1,
        time: TIME, name: 'tool', argsJson: '{}' },
      { type: 'tool.result', callId: 'known', seq: 6, turn: 1, step: 1, time: TIME,
        isError: false, text: '', content: [textBlock('')] },
      { type: 'step.end', turn: 1, step: 1 },
      { type: 'turn.end', turn: 1, reason: { kind: 'completed' }, time: TIME },
    ] satisfies AgentEvent[])
  })

  test('backfills structured tool results by call ID', () => {
    const readText = '1|First line\n2|Second line'
    const terminalText = 'first output\nsecond output\n'
    const { events } = history.translateHermesHistory([
      { role: 'tool', name: 'read_file', args: { path: 'notes.txt' }, tool_call_id: 'read' },
      { role: 'assistant', display_kind: 'tool', name: 'terminal', args: { command: 'ls' }, tool_call_id: 'run', text: '' },
      { role: 'tool', name: 'search_files', args: { target: 'files', pattern: '*.txt' }, tool_call_id: 'search' },
    ], { now, rawMessages: [
      { role: 'tool', tool_call_id: 'search', content: JSON.stringify({ files: ['a.txt', 'b.txt'], total_count: 2 }) },
      { role: 'tool', tool_call_id: 'run', content: JSON.stringify({ output: terminalText, exit_code: 0 }) },
      { role: 'tool', tool_call_id: 'read', content: JSON.stringify({ content: readText }) },
    ] })

    expect(events.filter(event => event.type === 'tool.result')).toMatchObject([
      { callId: 'read', text: readText, content: [textBlock(readText)],
        presentation: { card: 'read', path: 'notes.txt', content: [textBlock(readText)] } },
      { callId: 'run', text: terminalText, content: [textBlock(terminalText)],
        presentation: { card: 'terminal', output: terminalText, exitCode: 0 } },
      { callId: 'search', text: 'a.txt\nb.txt', content: [textBlock('a.txt\nb.txt')],
        presentation: { card: 'search', shape: 'paths', paths: ['a.txt', 'b.txt'], total: 2 } },
    ])
  })

  test('preserves tool result text and content from display rows', () => {
    const { events } = history.translateHermesHistory([
      { role: 'tool', name: 'patch', tool_call_id: 'edit', content: 'Display patch' },
      { role: 'tool', name: 'write_file', tool_call_id: 'write', text: 'Display write result' },
    ], { now, rawMessages: [
      { role: 'tool', tool_call_id: 'edit', content: 'Raw patch' },
      { role: 'tool', tool_call_id: 'write', content: 'Raw write result' },
    ] })

    expect(events.filter(event => event.type === 'tool.result').map(event => event.text)).toEqual([
      'Display patch', 'Display write result',
    ])
  })

  test('extracts only text blocks from array-form raw tool content', () => {
    const { events } = history.translateHermesHistory([
      { role: 'tool', tool_call_id: 'blocks' },
    ], { now, rawMessages: [
      { role: 'tool', tool_call_id: 'blocks', content: [textBlock('First'), { type: 'image' }, textBlock('Second')] },
    ] })

    expect(events.filter(event => event.type === 'tool.result')).toMatchObject([
      { callId: 'blocks', text: 'First\nSecond', content: [textBlock('First\nSecond')] },
    ])
  })

  test('leaves tool rows empty without matching raw tool text', () => {
    const { events } = history.translateHermesHistory([
      { role: 'tool', row_id: 42 },
      { role: 'tool', tool_call_id: 'unmatched' },
      { role: 'tool', tool_call_id: 'assistant' },
      { role: 'tool', tool_call_id: 'empty-text' },
    ], { now, rawMessages: [
      { role: 'tool', content: 'Missing call ID' },
      { role: 'tool', tool_call_id: '', content: 'Empty call ID' },
      { role: 'tool', tool_call_id: 'hermes-tool-42', content: 'Synthetic call ID' },
      { role: 'tool', tool_call_id: 'unrelated', content: 'Unrelated result' },
      { role: 'assistant', display_kind: 'tool', tool_call_id: 'assistant', content: 'Non-tool raw row' },
      { role: 'tool', tool_call_id: 'empty-text', content: '' },
    ] })

    expect(events.filter(event => event.type === 'tool.result')).toMatchObject([
      { callId: 'hermes-tool-42', text: '' },
      { callId: 'unmatched', text: '' },
      { callId: 'assistant', text: '' },
      { callId: 'empty-text', text: '' },
    ])
  })

  test('translates the same history with omitted or empty raw messages', () => {
    const messages = [{ role: 'tool', tool_call_id: 'missing' }]
    expect(history.translateHermesHistory(messages, { now, rawMessages: [] })).toEqual(
      history.translateHermesHistory(messages, { now }),
    )
  })

  test('closes an open turn before emitting a compaction summary', () => {
    const { events, anchorToRowId, anchorToCount, maxSeq, maxTurn } = history.translateHermesHistory([
      { role: 'assistant', content: 'Before', timestamp: 1_750_000_000 },
      { role: 'system', row_kind: 'compaction', row_id: 20, timestamp: 1_750_000_001,
        content: [textBlock('Summary')], compacted_messages: 8 },
      { role: 'system', row_kind: 'compaction', row_id: -1, text: '' },
      { role: 'assistant', text: 'After' },
    ], { now })

    expect(events).toEqual([
      { type: 'turn.start', turn: 1, origin: 'system', time: TIME },
      { type: 'step.start', turn: 1, step: 1 },
      { type: 'assistant.message', anchor: 'hermes-msg-0', attemptId: 'hermes-msg-0', seq: 1, turn: 1, step: 1,
        time: TIME, canonical: true, blocks: [textBlock('Before')] },
      { type: 'step.end', turn: 1, step: 1 },
      { type: 'turn.end', turn: 1, reason: { kind: 'completed' }, time: TIME },
      { type: 'user.message', id: 'hermes-compaction-20', anchor: 'hermes-compaction-20', seq: 2, time: TIME + 1000,
        source: 'compaction', text: 'Summary', blocks: [textBlock('Summary')], compactPreview: '8 messages compacted' },
      { type: 'user.message', id: 'hermes-compaction-index-2', anchor: 'hermes-compaction-index-2', seq: 3, time: TIME,
        source: 'compaction', text: 'Context compacted', blocks: [textBlock('Context compacted')] },
      { type: 'turn.start', turn: 2, origin: 'system', time: TIME },
      { type: 'step.start', turn: 2, step: 1 },
      { type: 'assistant.message', anchor: 'hermes-msg-3', attemptId: 'hermes-msg-3', seq: 4, turn: 2, step: 1,
        time: TIME, canonical: true, blocks: [textBlock('After')] },
      { type: 'step.end', turn: 2, step: 1 },
      { type: 'turn.end', turn: 2, reason: { kind: 'completed' }, time: TIME },
    ] satisfies AgentEvent[])
    expect([...anchorToRowId]).toEqual([['hermes-compaction-20', 20]])
    expect([...anchorToCount]).toEqual([['hermes-msg-0', 1], ['hermes-compaction-20', 2], ['hermes-compaction-index-2', 3], ['hermes-msg-3', 4]])
    expect(maxSeq).toBe(4)
    expect(maxTurn).toBe(2)
  })

  test('reports zero counters for a transcript without translated rows and skips hidden rows', () => {
    expect(history.translateHermesHistory([
      { role: 'system', text: 'Instructions' },
      { role: 'user', display_kind: 'hidden', text: 'Internal trigger' },
    ], { now })).toEqual({
      events: [], anchorToRowId: new Map(), anchorToCount: new Map(), settledDelegationTasks: new Set(), maxSeq: 0, maxTurn: 0,
    })
  })
})

describe('insertStoredCompactions', () => {
  test('places a trailing compaction after rowless tool rows so the turn stays intact', () => {
    const user = { role: 'user', row_id: 1, text: 'Inspect notes' }
    const assistant = {
      role: 'assistant', row_id: 2, text: 'Reading notes',
      tool_calls: [{ id: 'c1', function: { name: 'read', arguments: '{"path":"notes"}' } }],
    }
    const tool = { role: 'tool', tool_call_id: 'c1', name: 'read', text: 'contents' }
    const compaction = {
      role: 'system', row_kind: 'compaction', row_id: 4, content: 'Summary after tool', compacted_messages: 3,
    }
    const messages = [user, assistant, tool]
    const stored = [
      { role: 'user', row_id: 1, content: 'Inspect notes' },
      { role: 'assistant', row_id: 2, content: 'Reading notes', tool_calls: assistant.tool_calls },
      { role: 'tool', row_id: 3, tool_call_id: 'c1', content: 'contents' },
      compaction,
    ]

    const merged = history.insertStoredCompactions(messages, stored)
    expect(merged).toEqual([user, assistant, tool, compaction])

    const { events, maxTurn } = history.translateHermesHistory(merged, { now })
    expect(maxTurn).toBe(1)
    expect(events.map(event => event.type)).toEqual([
      'turn.start',
      'user.message',
      'step.start',
      'assistant.message',
      'tool.call',
      'tool.result',
      'step.end',
      'turn.end',
      'user.message',
    ])
    expect(events.find(event => event.type === 'assistant.message')).toMatchObject({ turn: 1, step: 1 })
    expect(events.find(event => event.type === 'tool.result')).toMatchObject({ turn: 1, step: 1, callId: 'c1', text: 'contents' })
    expect(events.at(-1)).toMatchObject({
      type: 'user.message', source: 'compaction', id: 'hermes-compaction-4', text: 'Summary after tool',
      compactPreview: '3 messages compacted',
    })
  })

  test('inserts a compaction before a pure tool-call turn whose display rows omit row_id', () => {
    const user = { role: 'user', row_id: 1, text: 'First prompt' }
    const reply = { role: 'assistant', row_id: 2, text: 'First reply' }
    const toolOne = { role: 'tool', tool_call_id: 'c2', name: 'terminal', text: 'ok' }
    const toolTwo = { role: 'assistant', display_kind: 'tool', tool_call_id: 'c3', name: 'read', text: 'data' }
    const after = { role: 'assistant', row_id: 7, text: 'Done' }
    const compaction = { role: 'system', row_kind: 'compaction', row_id: 3, content: 'Compacted before tools' }

    const merged = history.insertStoredCompactions(
      [user, reply, toolOne, toolTwo, after],
      [
        { role: 'user', row_id: 1, content: 'First prompt' },
        { role: 'assistant', row_id: 2, content: 'First reply' },
        compaction,
        { role: 'assistant', row_id: 4, content: '', tool_calls: [{ id: 'c2' }, { id: 'c3' }] },
        { role: 'tool', row_id: 5, tool_call_id: 'c2', content: 'ok' },
        { role: 'tool', row_id: 6, tool_call_id: 'c3', content: 'data' },
        { role: 'assistant', row_id: 7, content: 'Done' },
      ],
    )

    expect(merged).toEqual([user, reply, compaction, toolOne, toolTwo, after])
  })

  test('matches repeated tool_call_id values across turns in chronological order', () => {
    const user = { role: 'user', row_id: 1, text: 'Run repeatedly' }
    const firstTool = { role: 'tool', tool_call_id: 'dup', text: 'first result' }
    const secondTool = { role: 'tool', tool_call_id: 'dup', text: 'second result' }
    const thirdTool = { role: 'tool', tool_call_id: 'dup', text: 'third result' }
    const firstCompaction = { role: 'system', row_kind: 'compaction', row_id: 3, content: 'Between 1 and 2' }
    const secondCompaction = { role: 'system', row_kind: 'compaction', row_id: 5, content: 'Between 2 and 3' }
    const trailingCompaction = { role: 'system', row_kind: 'compaction', row_id: 7, content: 'After 3' }

    const merged = history.insertStoredCompactions(
      [user, firstTool, secondTool, thirdTool],
      [
        { role: 'user', row_id: 1, content: 'Run repeatedly' },
        { role: 'tool', row_id: 2, tool_call_id: 'dup', content: 'first result' },
        firstCompaction,
        { role: 'tool', tool_call_id: 'dup', content: 'second result' },
        secondCompaction,
        { role: 'tool', row_id: 6, tool_call_id: 'dup', content: 'third result' },
        trailingCompaction,
      ],
    )

    expect(merged).toEqual([
      user, firstTool, firstCompaction, secondTool, secondCompaction, thirdTool, trailingCompaction,
    ])
  })

  test('deduplicates existing compaction rows by row_id while inserting new ones', () => {
    const userOne = { role: 'user', row_id: 1, text: 'One' }
    const existingCompaction = { role: 'system', row_kind: 'compaction', row_id: 2, text: 'Existing' }
    const newCompaction = { role: 'system', row_kind: 'compaction', row_id: 3, text: 'New' }
    const userTwo = { role: 'user', row_id: 4, text: 'Two' }
    const messages = [userOne, existingCompaction, userTwo]

    expect(history.insertStoredCompactions(messages, [
      { role: 'user', row_id: 1 },
      { role: 'system', row_kind: 'compaction', row_id: 2, content: 'Existing' },
      { role: 'user', row_id: 4 },
    ])).toBe(messages)

    expect(history.insertStoredCompactions(messages, [
      { role: 'user', row_id: 1 },
      { role: 'system', row_kind: 'compaction', row_id: 2, content: 'Existing' },
      newCompaction,
      { role: 'user', row_id: 4 },
    ])).toEqual([userOne, existingCompaction, newCompaction, userTwo])
  })

  test('preserves consecutive compactions and appends when insertion slots collide', () => {
    const userOne = { role: 'user', row_id: 1, text: 'First' }
    const userTwo = { role: 'user', row_id: 2, text: 'Second' }
    const c1 = { role: 'system', row_kind: 'compaction', row_id: 10, text: 'Compaction 1' }
    const c2 = { role: 'system', row_kind: 'compaction', row_id: 11, text: 'Compaction 2' }

    expect(history.insertStoredCompactions(
      [userOne, userTwo],
      [{ role: 'user', row_id: 1 }, c1, c2, { role: 'user', row_id: 2 }],
    )).toEqual([userOne, c1, c2, userTwo])

    expect(history.insertStoredCompactions(
      [userOne, userTwo],
      [c1, { role: 'user', row_id: 2 }, { role: 'user', row_id: 1 }, c2],
    )).toEqual([userOne, c1, c2, userTwo])

    expect(history.insertStoredCompactions(
      [userOne],
      [c1, { role: 'user', row_id: 1 }, c2, { role: 'user', row_id: 1 }],
    )).toEqual([c1, c2, userOne])
  })
})

function storedTurn(turn: number): readonly AgentEvent[] {
  return [
    { type: 'turn.start', turn, origin: 'user', time: TIME },
    { type: 'step.start', turn, step: 1 },
    { type: 'step.end', turn, step: 1 },
    { type: 'turn.end', turn, reason: { kind: 'completed' }, time: TIME },
  ]
}

describe('Hermes transcript pager', () => {
  test('returns whole chunks with older pages in chronological order', () => {
    expect(typeof history.createHermesTranscriptPager).toBe('function')
    const leading: AgentEvent = { type: 'session.title', title: 'Transcript', source: 'user' }
    const compaction: AgentEvent = {
      type: 'user.message', source: 'compaction', id: 'summary', anchor: 'summary', seq: 1, time: TIME,
      text: 'Summary', blocks: [textBlock('Summary')],
    }
    const first = storedTurn(1)
    const second = storedTurn(2)
    const third = storedTurn(3)
    const events = [leading, ...first, compaction, ...second, ...third]
    const pager = history.createHermesTranscriptPager(events, { initialWindowTurns: 1, pageTurns: 2 })

    expect(pager.initialSlice()).toEqual(third)
    expect(pager.allEvents()).toBe(events)
    expect(pager.capability.record()).toBe(events)
    expect(pager.capability.hasOlder()).toBe(true)
    expect(pager.capability.older()).toEqual([compaction, ...second])
    expect(pager.capability.hasOlder()).toBe(true)
    expect(pager.capability.older()).toEqual([leading, ...first])
    expect(pager.capability.hasOlder()).toBe(false)
    expect(pager.capability.older()).toEqual([])
    expect(pager.initialSlice()).toEqual(events)
    expect(pager.capability.record()).toBe(events)
  })

  test('uses twenty turns for the default initial window and older page size', () => {
    const turns = Array.from({ length: 43 }, (_, index) => storedTurn(index + 1))
    const pager = history.createHermesTranscriptPager(turns.flat())

    expect(pager.initialSlice()).toEqual(turns.slice(23).flat())
    expect(pager.capability.older()).toEqual(turns.slice(3, 23).flat())
    expect(pager.capability.older()).toEqual(turns.slice(0, 3).flat())
    expect(pager.capability.hasOlder()).toBe(false)
  })

  test('resets the paging cursor on replacement', () => {
    const pager = history.createHermesTranscriptPager(storedTurn(1), { initialWindowTurns: 1, pageTurns: 1 })
    expect(pager.capability.hasOlder()).toBe(false)
    const replacement = [...storedTurn(2), ...storedTurn(3)]
    const { record, hasOlder, older } = pager.capability

    pager.replace(replacement)
    expect(pager.initialSlice()).toEqual(storedTurn(3))
    expect(pager.allEvents()).toBe(replacement)
    expect(record()).toBe(replacement)
    expect(hasOlder()).toBe(true)
    expect(older()).toEqual(storedTurn(2))
    expect(hasOlder()).toBe(false)

    pager.replace([])
    expect(pager.initialSlice()).toEqual([])
    expect(pager.allEvents()).toEqual([])
    expect(record()).toEqual([])
    expect(hasOlder()).toBe(false)
    expect(older()).toEqual([])
  })
})
