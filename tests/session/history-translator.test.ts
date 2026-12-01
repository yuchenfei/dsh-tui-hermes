import { describe, expect, test } from 'bun:test'
import type { AgentEvent } from '../../src/contracts/dsh-tui.js'
import * as history from '../../src/session/history-translator.js'

const TIME = 1_750_000_000_000
const now = () => TIME

const textBlock = (text: string) => ({ type: 'text', text })

describe('Hermes history translation', () => {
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
      { type: 'user.message', id: 'hermes-row-20', anchor: 'hermes-row-20', seq: 2, time: TIME + 1000,
        source: 'compaction', text: 'Summary', blocks: [textBlock('Summary')], compactPreview: '8 messages compacted' },
      { type: 'user.message', id: 'hermes-msg-2', anchor: 'hermes-msg-2', seq: 3, time: TIME,
        source: 'compaction', text: 'Context compacted', blocks: [textBlock('Context compacted')] },
      { type: 'turn.start', turn: 2, origin: 'system', time: TIME },
      { type: 'step.start', turn: 2, step: 1 },
      { type: 'assistant.message', anchor: 'hermes-msg-3', attemptId: 'hermes-msg-3', seq: 4, turn: 2, step: 1,
        time: TIME, canonical: true, blocks: [textBlock('After')] },
      { type: 'step.end', turn: 2, step: 1 },
      { type: 'turn.end', turn: 2, reason: { kind: 'completed' }, time: TIME },
    ] satisfies AgentEvent[])
    expect([...anchorToRowId]).toEqual([['hermes-row-20', 20]])
    expect([...anchorToCount]).toEqual([['hermes-msg-0', 1], ['hermes-row-20', 2], ['hermes-msg-2', 3], ['hermes-msg-3', 4]])
    expect(maxSeq).toBe(4)
    expect(maxTurn).toBe(2)
  })

  test('reports zero counters for a transcript without translated rows and skips hidden rows', () => {
    expect(history.translateHermesHistory([
      { role: 'system', text: 'Instructions' },
      { role: 'user', display_kind: 'hidden', text: 'Internal trigger' },
    ], { now })).toEqual({
      events: [], anchorToRowId: new Map(), anchorToCount: new Map(), maxSeq: 0, maxTurn: 0,
    })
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
