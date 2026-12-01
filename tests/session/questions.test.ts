import { describe, expect, test } from 'bun:test'
import type { AgentEvent } from '../../src/contracts/dsh-tui.js'
import type {
  ClarifyLockParams,
  ClarifyLockResult,
  ClarifyRespondParams,
  ClarifyRespondResult,
  ClarifyServerRequestParams,
  ServerRequest,
} from '../../src/hermes/rpc-types.js'
import { createHermesQuestionBridge } from '../../src/session/questions.js'

function setup(options: {
  canonical?: (params: ClarifyRespondParams) => Promise<ClarifyRespondResult>
  lock?: (params: ClarifyLockParams) => Promise<ClarifyLockResult>
  generation?: number
} = {}) {
  const events: AgentEvent[] = []
  const canonical: ClarifyRespondParams[] = []
  const locks: ClarifyLockParams[] = []
  const debug: string[] = []
  const bridge = createHermesQuestionBridge({
    sessionId: 'session-id',
    storedSessionId: 'stored-id',
    debug: message => { debug.push(message) },
    emit: batch => { events.push(...batch) },
    getExecutionGeneration: () => options.generation,
    respondCanonical: async params => {
      canonical.push(params)
      return options.canonical ? options.canonical(params) : { status: 'resolved' }
    },
    lockQuestion: async params => {
      locks.push(params)
      return options.lock ? options.lock(params) : { status: 'ok' }
    },
  })
  return { bridge, events, canonical, locks, debug }
}

const settled = (requestId: string) => ({ type: 'question.settled', requestId } as const)
const flush = () => new Promise<void>(resolve => setImmediate(resolve))

function serverRequest(id: string, params: ClarifyServerRequestParams) {
  const responses: Record<string, unknown>[] = []
  const request: ServerRequest<'clarify', ClarifyServerRequestParams> = {
    id, method: 'clarify', params,
    respond: result => { responses.push(result) },
    fail: () => { throw new Error('Unexpected server request failure') },
  }
  return { request, responses }
}

const singleQuestion = [{ qid: 'color', question: 'Pick a color', choices: ['Red', 'Blue'] }] as const
const batchQuestions = [
  ...singleQuestion,
  { qid: 'flavors', question: 'Pick flavors', choices: ['Lime', 'Berry'], multi_select: true },
  { qid: 'notes', question: 'Anything else?' },
] as const

describe('Hermes canonical questions', () => {
  test('maps and answers a canonical single-select prompt', async () => {
    const { bridge, events, canonical } = setup({ generation: 9 })
    bridge.handleCanonicalRequest({
      kind: 'clarify', prompt_id: 'prompt', execution_generation: 2,
      question: 'Pick a color', choices: ['Red', 'Blue'],
    })
    expect(events).toEqual([{
      type: 'question.request',
      request: { requestId: 'prompt', questions: [{ question: 'Pick a color', options: [{ label: 'Red' }, { label: 'Blue' }] }] },
    }])
    bridge.capability.respond('prompt', { answers: [{ selected: ['Red'], custom: ' Green ' }] })
    await flush()
    expect(canonical).toEqual([{ session_id: 'session-id', execution_generation: 2, prompt_id: 'prompt', answer: 'Green' }])
    expect(events.slice(1)).toEqual([settled('prompt')])
    expect(bridge.hasPending()).toBe(false)
  })

  test.each([
    ['adds trimmed custom text', ['Lime'], ' Berry ', '["Lime","Berry"]'],
    ['does not repeat a selected custom value', ['Lime'], ' Lime ', '["Lime"]'],
    ['encodes an empty selection as a skip', [], ' ', ''],
  ] as const)('%s for a multi-select prompt', async (_label, selected, custom, answer) => {
    const { bridge, events, canonical } = setup({ generation: 9 })
    bridge.handleCanonicalRequest({ prompt_id: 'prompt', question: null, choices: null, multi_select: true })
    expect(events).toEqual([{
      type: 'question.request',
      request: { requestId: 'prompt', questions: [{ question: '', options: [], multiSelect: true }] },
    }])
    bridge.capability.respond('prompt', { answers: [{ selected, custom }] })
    await flush()
    expect(canonical).toEqual([{ session_id: 'session-id', execution_generation: 9, prompt_id: 'prompt', answer }])
  })

  test('uses an empty answer for cancel', async () => {
    const { bridge, events, canonical } = setup()
    bridge.handleCanonicalRequest({ kind: 'clarify', prompt_id: 'prompt', execution_generation: 3 })
    bridge.capability.cancel('prompt')
    await flush()
    expect(canonical).toEqual([{ session_id: 'session-id', execution_generation: 3, prompt_id: 'prompt', answer: '' }])
    expect(events.slice(1)).toEqual([settled('prompt')])
  })

  test('settles once when the notification arrives before the response returns', async () => {
    const response = Promise.withResolvers<ClarifyRespondResult>()
    const { bridge, events, canonical } = setup({ canonical: () => response.promise })
    bridge.handleCanonicalRequest({ prompt_id: 'prompt', execution_generation: 3 })
    bridge.handleCanonicalRequest({ prompt_id: 'prompt', execution_generation: 4 })
    bridge.capability.respond('prompt', { answers: [{ selected: ['Red', 'Blue'], custom: ' ' }] })
    bridge.capability.cancel('prompt')
    bridge.handleClarifySettled({ prompt_id: 'prompt', execution_generation: 4 })
    response.resolve({ status: 'resolved' })
    await flush()
    expect(canonical).toEqual([{ session_id: 'session-id', execution_generation: 4, prompt_id: 'prompt', answer: 'Red' }])
    expect(events.map(event => event.type)).toEqual(['question.request', 'question.settled'])
    expect(bridge.hasPending()).toBe(false)
  })

  test('settles locally if the canonical response fails', async () => {
    const { bridge, events, debug } = setup({ canonical: async () => { throw new Error('socket closed') } })
    bridge.handleCanonicalRequest({ prompt_id: 'prompt', execution_generation: 3 })
    bridge.capability.cancel('prompt')
    await flush()
    expect(events.slice(1)).toEqual([settled('prompt')])
    expect(debug).toEqual(['Hermes clarify response failed'])
  })
})

describe('Hermes clarify server requests', () => {
  test('replies directly to a live single-question request for the stored session', () => {
    const { bridge, events, locks } = setup()
    const { request, responses } = serverRequest('request', { session_id: 'stored-id', questions: singleQuestion })
    expect(bridge.handleServerRequest(request)).toBe(true)
    bridge.capability.respond('request', { answers: [{ selected: ['Blue'] }] })
    expect(responses).toEqual([{ answers: { color: 'Blue' }, outcome: 'submitted' }])
    expect(locks).toEqual([])
    expect(events.slice(1)).toEqual([settled('request')])
  })

  test('ignores requests for another session', () => {
    const { bridge, events } = setup()
    const { request } = serverRequest('request', { session_id: 'other-id', questions: singleQuestion })
    expect(bridge.handleServerRequest(request)).toBe(false)
    expect(events).toEqual([])
  })

  test('locks batch answers in qid order and submits the complete map with skips', async () => {
    const { bridge, events, locks } = setup()
    const { request, responses } = serverRequest('batch', { session_id: 'session-id', questions: batchQuestions })
    bridge.handleServerRequest(request)
    expect(events).toEqual([{
      type: 'question.request',
      request: { requestId: 'batch', questions: [
        { question: 'Pick a color', options: [{ label: 'Red' }, { label: 'Blue' }] },
        { question: 'Pick flavors', options: [{ label: 'Lime' }, { label: 'Berry' }], multiSelect: true },
        { question: 'Anything else?', options: [] },
      ] },
    }])
    bridge.capability.respond('batch', { answers: [{ selected: ['Red'] }, { selected: ['Lime'], custom: ' Berry ' }] })
    await flush()
    expect(locks).toEqual([
      { request_id: 'batch', question_id: 'color', answer: 'Red' },
      { request_id: 'batch', question_id: 'flavors', answer: '["Lime","Berry"]' },
      { request_id: 'batch', question_id: 'notes', answer: null },
    ])
    expect(responses).toEqual([{ answers: { color: 'Red', flavors: '["Lime","Berry"]', notes: null }, outcome: 'submitted' }])
    expect(events.slice(1)).toEqual([settled('batch')])
  })

  test.each([
    ['expired', { status: 'expired' }],
    ['already fully locked', { status: 'ok', remaining: [] }],
  ] as const)('stops locking when the batch is %s', async (_label, result) => {
    const { bridge, events, locks } = setup({ lock: async () => result })
    const { request, responses } = serverRequest('batch', { questions: batchQuestions })
    bridge.handleServerRequest(request)
    bridge.capability.respond('batch', { answers: [{ selected: ['Blue'] }, { selected: ['Berry'] }] })
    await flush()
    expect(locks).toEqual([{ request_id: 'batch', question_id: 'color', answer: 'Blue' }])
    expect(responses).toEqual([])
    expect(events.slice(1)).toEqual([settled('batch')])
  })

  test.each([-32601, -32000])('submits through the response frame after lock fails with %i', async code => {
    const { bridge, events, locks } = setup({ lock: async () => { throw Object.assign(new Error('Lock failed'), { code }) } })
    const { request, responses } = serverRequest('batch', { questions: batchQuestions })
    bridge.handleServerRequest(request)
    bridge.capability.respond('batch', { answers: [{ selected: ['Red'] }, { selected: [] }, { selected: [], custom: ' done ' }] })
    await flush()
    expect(locks).toEqual([{ request_id: 'batch', question_id: 'color', answer: 'Red' }])
    expect(responses).toEqual([{ answers: { color: 'Red', flavors: null, notes: 'done' }, outcome: 'submitted' }])
    expect(events.slice(1)).toEqual([settled('batch')])
  })

  test('cancels a live request with an empty answer map', () => {
    const { bridge, events, locks } = setup()
    const { request, responses } = serverRequest('batch', { questions: batchQuestions })
    bridge.handleServerRequest(request)
    bridge.capability.cancel('batch')
    expect(responses).toEqual([{ answers: {}, outcome: 'cancelled' }])
    expect(locks).toEqual([])
    expect(events.slice(1)).toEqual([settled('batch')])
  })

  test('withdraws on request.cancel for clarify or an omitted method', async () => {
    const lock = Promise.withResolvers<ClarifyLockResult>()
    const { bridge, events, locks } = setup({ lock: () => lock.promise })
    const first = serverRequest('batch', { questions: batchQuestions })
    const second = serverRequest('single', { questions: singleQuestion })
    bridge.handleServerRequest(first.request)
    bridge.handleServerRequest(second.request)
    bridge.capability.respond('batch', { answers: [{ selected: ['Red'] }, { selected: ['Berry'] }] })
    bridge.handleRequestCancel({ id: 'batch', method: 'approval' })
    expect(bridge.size()).toBe(2)
    bridge.handleRequestCancel({ id: 'batch', method: 'clarify', reason: 'timeout' })
    bridge.handleRequestCancel({ id: 'single' })
    lock.resolve({ remaining: ['flavors', 'notes'] })
    await flush()
    expect(locks).toEqual([{ request_id: 'batch', question_id: 'color', answer: 'Red' }])
    expect(first.responses).toEqual([])
    expect(second.responses).toEqual([])
    expect(events.slice(2)).toEqual([settled('batch'), settled('single')])
  })
})

describe('Hermes question snapshots', () => {
  test('hydrates clarify entries, preserves live handles, and prunes stale requests', () => {
    const { bridge, events } = setup()
    const live = serverRequest('live', { questions: singleQuestion })
    bridge.handleServerRequest(live.request)
    bridge.handleCanonicalRequest({ prompt_id: 'stale' })
    const snapshot = {
      prompts: [{ kind: 'clarify', prompt_id: 'prompt' }, { kind: 'approval', prompt_id: 'approval' }],
      open_requests: [
        { id: 'open', method: 'clarify', params: { session_id: 'stored-id', questions: singleQuestion } },
        { id: 'live', method: 'clarify', params: { questions: singleQuestion } },
        { id: 'foreign', method: 'clarify', params: { session_id: 'elsewhere', questions: singleQuestion } },
        { id: 'approval', method: 'approval' },
        { id: 'incomplete', method: 'clarify' },
      ],
    }
    bridge.hydrateSnapshot(snapshot)
    expect(bridge.size()).toBe(3)
    expect(events.map(event => event.type === 'question.request' ? event.request.requestId : event)).toEqual([
      'live', 'stale', 'prompt', 'open', settled('stale'),
    ])
    bridge.hydrateSnapshot(snapshot)
    expect(events).toHaveLength(5)
    bridge.capability.respond('live', { answers: [{ selected: ['Blue'] }] })
    expect(live.responses).toEqual([{ answers: { color: 'Blue' }, outcome: 'submitted' }])
    bridge.hydrateSnapshot({ prompts: null, open_requests: null })
    expect(events.slice(5)).toEqual([settled('live'), settled('prompt'), settled('open')])
    expect(bridge.hasPending()).toBe(false)
  })

  test('locks a rehydrated single question without a response handle', async () => {
    const { bridge, events, locks } = setup({ lock: async () => ({ remaining: [] }) })
    bridge.hydrateSnapshot({ open_requests: [{ id: 'open', method: 'clarify', params: { questions: singleQuestion } }] })
    bridge.capability.respond('open', { answers: [{ selected: ['Red'] }] })
    await flush()
    expect(locks).toEqual([{ request_id: 'open', question_id: 'color', answer: 'Red' }])
    expect(events.slice(1)).toEqual([settled('open')])
  })

  test('uses a response handle delivered after snapshot hydration', () => {
    const { bridge, events, locks } = setup()
    const { request, responses } = serverRequest('open', { questions: singleQuestion })
    bridge.hydrateSnapshot({ open_requests: [{ id: request.id, method: request.method, params: request.params }] })
    bridge.handleServerRequest(request)
    bridge.capability.respond('open', { answers: [{ selected: [] }] })
    expect(locks).toEqual([])
    expect(responses).toEqual([{ answers: { color: null }, outcome: 'submitted' }])
    expect(events.slice(1)).toEqual([settled('open')])
  })

  test('cancels a rehydrated request locally when it lacks a response handle', () => {
    const { bridge, events, locks } = setup()
    bridge.hydrateSnapshot({ open_requests: [{ id: 'open', method: 'clarify', params: { questions: singleQuestion } }] })
    bridge.capability.cancel('open')
    expect(locks).toEqual([])
    expect(events.slice(1)).toEqual([settled('open')])
  })

  test('withdraws every request locally on dispose', () => {
    const { bridge, events, canonical, locks } = setup()
    const { request, responses } = serverRequest('live', { questions: batchQuestions })
    bridge.handleCanonicalRequest({ prompt_id: 'prompt', execution_generation: 2 })
    bridge.handleServerRequest(request)
    bridge.withdrawAll()
    bridge.withdrawAll()
    bridge.capability.cancel('live')
    bridge.handleClarifySettled({ prompt_id: 'prompt' })
    expect(events.slice(2)).toEqual([settled('prompt'), settled('live')])
    expect(canonical).toEqual([])
    expect(locks).toEqual([])
    expect(responses).toEqual([])
    expect(bridge.hasPending()).toBe(false)
  })
})
