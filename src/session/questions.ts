import type {
  AgentEvent,
  AgentEventMeta,
  QuestionAnswers,
  QuestionItemView,
  QuestionRequestView,
  SessionCapabilities,
} from '../contracts/dsh-tui.js'
import type {
  CanonicalClarifyPrompt,
  ClarifyLockParams,
  ClarifyLockResult,
  ClarifyQuestionSpec,
  ClarifyRespondParams,
  ClarifyRespondResult,
  ClarifyServerRequestParams,
  ClarifySettledPayload,
  OpenRequestEntry,
  RequestCancelPayload,
  ServerRequest,
} from '../hermes/rpc-types.js'

export interface QuestionBridgeDeps {
  readonly sessionId: string
  readonly storedSessionId?: string
  readonly debug: (message: string) => void
  readonly emit: (events: readonly AgentEvent[], wake?: AgentEventMeta['wake']) => void
  readonly respondCanonical: (params: ClarifyRespondParams) => Promise<ClarifyRespondResult>
  readonly lockQuestion: (params: ClarifyLockParams) => Promise<ClarifyLockResult>
  readonly getExecutionGeneration: () => number | undefined
}

export interface QuestionSnapshot {
  readonly prompts?: readonly (Omit<CanonicalClarifyPrompt, 'kind'> & { readonly kind?: string })[] | null
  readonly open_requests?: readonly OpenRequestEntry[] | null
}

type ClarifyServerRequest = ServerRequest<'clarify', ClarifyServerRequestParams>

export interface HermesQuestionBridge {
  readonly capability: NonNullable<SessionCapabilities['questions']>
  handleCanonicalRequest(prompt: CanonicalClarifyPrompt): void
  handleServerRequest(request: ClarifyServerRequest): boolean
  handleClarifySettled(payload: ClarifySettledPayload): void
  handleRequestCancel(payload: RequestCancelPayload): void
  hydrateSnapshot(snapshot: QuestionSnapshot): void
  withdrawAll(): void
  hasPending(): boolean
  size(): number
}

type QuestionDetails = Pick<CanonicalClarifyPrompt, 'question' | 'choices' | 'multi_select'>

function questionView(details: QuestionDetails): QuestionItemView {
  return {
    question: details.question ?? '',
    options: (details.choices ?? []).map(label => ({ label })),
    ...(details.multi_select ? { multiSelect: true } : {}),
  }
}

type QuestionTransport =
  | { readonly kind: 'canonical'; generation: number | undefined }
  | { readonly kind: 'rpc'; readonly questions: readonly ClarifyQuestionSpec[]; request?: ClarifyServerRequest }

interface ParkedQuestion {
  readonly view: QuestionRequestView
  readonly transport: QuestionTransport
  answering?: boolean
}

function formatAnswer(answer: QuestionAnswers['answers'][number] | undefined, multiSelect?: boolean | null): string | null {
  const custom = answer?.custom?.trim()
  const selected = answer?.selected ?? []
  if (!multiSelect) return custom || selected[0] || null
  const items = custom && !selected.includes(custom) ? [...selected, custom] : selected
  return items.length > 0 ? JSON.stringify(items) : null
}

export function createHermesQuestionBridge(deps: QuestionBridgeDeps): HermesQuestionBridge {
  const parked = new Map<string, ParkedQuestion>()

  function park(requestId: string, questions: readonly QuestionDetails[], transport: QuestionTransport): void {
    const existing = parked.get(requestId)
    if (existing) {
      if (existing.transport.kind === 'canonical' && transport.kind === 'canonical' && transport.generation !== undefined) {
        existing.transport.generation = transport.generation
      }
      // A snapshot has no callback. A live or replayed delivery can supply one later.
      if (existing.transport.kind === 'rpc' && transport.kind === 'rpc' && transport.request) {
        existing.transport.request = transport.request
      }
      return
    }
    const view: QuestionRequestView = { requestId, questions: questions.map(questionView) }
    parked.set(requestId, { view, transport })
    deps.emit([{ type: 'question.request', request: view }])
  }

  function parkCanonical(prompt: Omit<CanonicalClarifyPrompt, 'kind'>): void {
    park(prompt.prompt_id, [prompt], { kind: 'canonical', generation: prompt.execution_generation })
  }

  function settle(entry: ParkedQuestion): void {
    const { requestId } = entry.view
    // A notification may settle this entry while its RPC is in flight.
    if (parked.get(requestId) !== entry) return
    parked.delete(requestId)
    deps.emit([{ type: 'question.settled', requestId }])
  }

  function prune(keep: ReadonlySet<string>): void {
    for (const [id, entry] of [...parked]) {
      if (!keep.has(id)) settle(entry)
    }
  }

  async function lockAnswers(entry: ParkedQuestion, answers: readonly (readonly [string, string | null])[]): Promise<boolean> {
    const { requestId } = entry.view
    for (const [questionId, answer] of answers) {
      try {
        const result = await deps.lockQuestion({ request_id: requestId, question_id: questionId, answer })
        if (parked.get(requestId) !== entry || result.status === 'expired' || result.remaining?.length === 0) return true
      } catch {
        deps.debug('Hermes clarify lock failed')
        break
      }
    }
    return false
  }

  async function respond(requestId: string, answers?: QuestionAnswers): Promise<void> {
    const entry = parked.get(requestId)
    if (!entry || entry.answering) return
    entry.answering = true
    const { transport } = entry
    try {
      if (transport.kind === 'canonical') {
        const generation = transport.generation ?? deps.getExecutionGeneration()
        if (generation === undefined) {
          deps.debug('Hermes clarify response has no execution generation')
        } else {
          await deps.respondCanonical({
            session_id: deps.sessionId, execution_generation: generation, prompt_id: requestId,
            answer: formatAnswer(answers?.answers[0], entry.view.questions[0]?.multiSelect) ?? '',
          })
        }
      } else if (!answers) {
        transport.request?.respond({ answers: {}, outcome: 'cancelled' })
      } else {
        const byQuestion = transport.questions.map((question, index) =>
          [question.qid, formatAnswer(answers.answers[index], question.multi_select)] as const)
        const closed = byQuestion.length > 1 || !transport.request ? await lockAnswers(entry, byQuestion) : false
        if (!closed && parked.get(requestId) === entry) {
          transport.request?.respond({ answers: Object.fromEntries(byQuestion), outcome: 'submitted' })
        }
      }
    } catch {
      deps.debug('Hermes clarify response failed')
    }
    settle(entry)
  }

  const matchesSession = (sessionId: unknown): boolean => {
    if (typeof sessionId !== 'string' || sessionId === '') return true
    return sessionId === deps.sessionId || sessionId === deps.storedSessionId
  }

  return {
    capability: {
      respond(requestId, answers) { void respond(requestId, answers) },
      cancel(requestId) { void respond(requestId) },
    },
    handleCanonicalRequest(prompt) {
      if (prompt.kind === undefined || prompt.kind === 'clarify') parkCanonical(prompt)
    },
    handleServerRequest(request) {
      const { id, params } = request
      if (request.method !== 'clarify' || !matchesSession(params.session_id)) return false
      const { questions } = params
      park(id, questions, { kind: 'rpc', questions, request })
      return true
    },
    handleClarifySettled(payload) {
      const entry = parked.get(payload.prompt_id)
      if (entry?.transport.kind === 'canonical') settle(entry)
    },
    handleRequestCancel(payload) {
      if (payload.method && payload.method !== 'clarify') return
      const entry = parked.get(payload.id)
      if (entry) settle(entry)
    },
    hydrateSnapshot(snapshot) {
      const keep = new Set<string>()
      for (const prompt of snapshot.prompts ?? []) {
        if (prompt.kind !== 'clarify') continue
        keep.add(prompt.prompt_id)
        parkCanonical(prompt)
      }
      for (const open of snapshot.open_requests ?? []) {
        if (open.method !== 'clarify' || !matchesSession(open.params?.session_id)) continue
        const questions = open.params?.questions
        if (!Array.isArray(questions) || questions.length === 0) continue
        keep.add(open.id)
        park(open.id, questions, { kind: 'rpc', questions })
      }
      prune(keep)
    },
    withdrawAll() {
      for (const entry of [...parked.values()]) settle(entry)
    },
    hasPending: () => parked.size > 0,
    size: () => parked.size,
  }
}
