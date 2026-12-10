import { NO_EVENTS } from '../contracts/dsh-tui.js'
import type {
  AgentEvent, AgentEventMeta, AgentEventOf, AssistantBlock, BackendLocale, CostReport, TurnEndReason, UsageDelta,
} from '../contracts/dsh-tui.js'
import type {
  ErrorPayload, GatewayEventEnvelope, HermesUsage, MessageCompletePayload, MessageDeltaPayload, MessageInterimPayload,
  NoticePayload, SessionLiveInfo, SessionTitlePayload, SessionUsagePayload, StatusUpdatePayload,
  StreamDeltaPayload, ToolCompletePayload, ToolProgressPayload, ToolStartPayload,
} from '../hermes/rpc-types.js'
import { observeSteeringMessage } from './steering-message.js'
import { extractHermesTodoItems, presentHermesToolCall, presentHermesToolResult } from './tool-presentation.js'

export interface EventTranslatorOptions {
  readonly sessionId: string
  readonly cwd?: string
  readonly locale?: () => BackendLocale
  readonly debug?: (message: string) => void
  readonly now?: () => number
  readonly initialModel?: string
  readonly initialProvider?: string
  readonly initialEffort?: string
  readonly initialTitle?: string
  readonly initialContextWindow?: number
}

export interface TranslatedBatch {
  readonly events: readonly AgentEvent[]
  readonly wake: NonNullable<AgentEventMeta['wake']>
}

export interface HermesEventTranslator {
  translate(envelope: GatewayEventEnvelope): TranslatedBatch
  forceCloseTurn(reason: TurnEndReason): readonly AgentEvent[]
  nextSeq(): number
  seedCounters(minSeq: number, minTurn: number): void
  syncLocalMetadata(patch: {
    readonly model?: string
    readonly provider?: string
    readonly effort?: string | null
    readonly title?: string
  }): void
  isTurnOpen(): boolean
  currentTurn(): number
  syncInfo(info: SessionLiveInfo | null | undefined): readonly AgentEvent[]
  resetStreaming(): void
}

interface Attempt {
  readonly attemptId: string
  streamedText: string
  streamedReasoning: string
  segmentIndex: number
}

type SessionStatus = Extract<AgentEventOf<'session.status'>['status'], 'idle' | 'running' | 'requires-action'>

function assistantBlocks(reasoning: string, text: string): AssistantBlock[] {
  const blocks: AssistantBlock[] = []
  if (reasoning !== '') blocks.push({ type: 'reasoning', text: reasoning })
  if (text !== '') blocks.push({ type: 'text', text })
  return blocks
}

function endReason(payload: MessageCompletePayload): TurnEndReason {
  if (payload.interrupted === true || payload.status === 'interrupted' || payload.status === 'cancelled') {
    return { kind: 'interrupted' }
  }
  if ((typeof payload.error === 'string' && payload.error !== '') || payload.status === 'error' || payload.status === 'failed') {
    return { kind: 'error', message: payload.error || payload.failure_reason || 'Turn failed' }
  }
  return { kind: 'completed' }
}

// The gateway's nested Usage object also uses the TUI status-bar field names.
interface UsageFields extends HermesUsage {
  readonly input?: number | null
  readonly output?: number | null
  readonly prompt?: number | null
  readonly completion?: number | null
  readonly total?: number | null
  readonly cache_read?: number | null
  readonly cache_write?: number | null
  readonly context_used?: number | null
  readonly context_max?: number | null
}

interface CumulativeUsage {
  readonly tokens: UsageDelta
  readonly prompt?: number
}

interface TurnCacheSnapshot {
  readonly input?: number
  readonly prompt?: number
  readonly cacheRead?: number
  readonly cacheWrite?: number
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function readCumulativeUsage(payload: UsageFields | null | undefined, snapshot?: TurnCacheSnapshot): CumulativeUsage | undefined {
  if (payload == null) return undefined
  let input = finiteNumber(payload.input_tokens ?? payload.input ?? payload.prompt_tokens ?? payload.prompt)
  const output = finiteNumber(payload.output_tokens ?? payload.completion_tokens ?? payload.output ?? payload.completion)
  let cacheRead = finiteNumber(payload.cache_read_tokens ?? payload.cache_read)
  let cacheWrite = finiteNumber(payload.cache_write_tokens ?? payload.cache_creation_tokens ?? payload.cache_write)
  const promptTotal = finiteNumber(payload.prompt_tokens ?? payload.prompt)

  const hitPct = finiteNumber(payload.cache_hit_pct)
  const validHitPct = hitPct !== undefined && hitPct >= 0 && hitPct <= 100

  // Hermes `message.complete.usage` (tui_usage / _get_usage) omits raw cache token counts and
  // only carries `cache_hit_pct`; canonical `session.usage` frames in the same turn carry the
  // exact `cache_read_tokens` / `cache_write_tokens` / `input_tokens` counters.
  // A changed prompt total makes the last tick's cache counts stale.
  const promptChanged = snapshot?.prompt !== undefined && promptTotal !== undefined && snapshot.prompt !== promptTotal
  if (snapshot !== undefined && !(promptChanged && validHitPct)) {
    if (cacheRead === undefined && snapshot.cacheRead !== undefined) cacheRead = snapshot.cacheRead
    if (cacheWrite === undefined && snapshot.cacheWrite !== undefined) cacheWrite = snapshot.cacheWrite
    if (snapshot.input !== undefined && payload.input_tokens == null) {
      if (snapshot.prompt !== undefined && promptTotal !== undefined && snapshot.prompt === promptTotal) {
        input = snapshot.input
      } else if (
        snapshot.input === 0 && input !== undefined && promptTotal !== undefined
        && input === promptTotal && (cacheRead ?? 0) + (cacheWrite ?? 0) > 0
      ) {
        input = 0
      }
    }
  }

  // Fallback for embedded gateway / ticker-only mode where only `cache_hit_pct` is emitted.
  if (cacheRead === undefined && validHitPct) {
    const totalPrompt = promptTotal ?? input
    if (totalPrompt !== undefined && totalPrompt > 0) {
      cacheRead = Math.round((hitPct / 100) * totalPrompt)
      if (input !== undefined) {
        if (input === totalPrompt || input + cacheRead + (cacheWrite ?? 0) > totalPrompt) {
          input = Math.max(0, totalPrompt - cacheRead - (cacheWrite ?? 0))
        } else if (cacheWrite === undefined && totalPrompt > input + cacheRead) {
          cacheWrite = totalPrompt - input - cacheRead
        }
      }
    }
  }

  if (input === undefined && output === undefined && cacheRead === undefined && cacheWrite === undefined) return undefined
  return {
    tokens: {
      ...(input !== undefined ? { input } : {}),
      ...(output !== undefined ? { output } : {}),
      ...(cacheRead !== undefined ? { cacheRead } : {}),
      ...(cacheWrite !== undefined ? { cacheWrite } : {}),
    },
    ...(promptTotal !== undefined ? { prompt: promptTotal } : {}),
  }
}

function usageRegressed(snapshot: CumulativeUsage, previous: CumulativeUsage): boolean {
  const { tokens, prompt } = snapshot
  const comparableDifference = (key: keyof UsageDelta) => {
    const current = tokens[key]
    const prior = previous.tokens[key]
    return current !== undefined && prior !== undefined ? current - prior : 0
  }
  const promptDifference = prompt !== undefined && previous.prompt !== undefined
    ? prompt - previous.prompt
    : comparableDifference('input') + comparableDifference('cacheRead') + comparableDifference('cacheWrite')
  return promptDifference + comparableDifference('output') < 0
}

function positiveFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

function readStatus(payload: StatusUpdatePayload): SessionStatus | undefined {
  for (const value of [payload.status, payload.kind, payload.text]) {
    if (typeof value !== 'string') continue
    switch (value.trim().toLowerCase()) {
      case 'idle':
      case 'ready':
        return 'idle'
      case 'running':
      case 'thinking':
      case 'working':
      case 'streaming':
        return 'running'
      case 'waiting':
      case 'approval':
      case 'requires-action':
        return 'requires-action'
    }
  }
  return undefined
}

export function createHermesEventTranslator(options: EventTranslatorOptions): HermesEventTranslator {
  const now = options.now ?? Date.now
  let seq = 0
  let turn = 0
  // A nonzero step also marks an open turn.
  let step = 0
  let toolBatchFinished = false
  let settledAssistantInTurn = false
  let attempt: Attempt | undefined
  let turnCache: TurnCacheSnapshot | undefined
  let turnUsage: CumulativeUsage | undefined
  let committedUsage: CumulativeUsage | undefined
  const openTools = new Map<string, { callId: string; name: string; args: unknown; startedAt: number; subagent: boolean }>()
  const deltaDedup = new Map<string, number>()
  let model = options.initialModel
  let title = options.initialTitle
  let contextWindow = options.initialContextWindow
  let provider = options.initialProvider
  let effort = options.initialEffort
  let lastStatus: SessionStatus | undefined
  let autoCompacting = false

  const nextSeq = () => ++seq

  function seedCounters(minSeq: number, minTurn: number): void {
    if (Number.isFinite(minSeq) && minSeq > seq) seq = Math.trunc(minSeq)
    if (Number.isFinite(minTurn) && minTurn > turn) turn = Math.trunc(minTurn)
  }

  function syncLocalMetadata(patch: {
    readonly model?: string
    readonly provider?: string
    readonly effort?: string | null
    readonly title?: string
  }): void {
    if (patch.model !== undefined) model = patch.model
    if (patch.provider !== undefined) provider = patch.provider
    if (patch.effort !== undefined) effort = patch.effort ?? undefined
    if (patch.title !== undefined) title = patch.title
  }

  function setStatus(events: AgentEvent[], status: SessionStatus): void {
    if (lastStatus === status) return
    lastStatus = status
    events.push({ type: 'session.status', status })
  }

  function ensureTurn(events: AgentEvent[], time: number): void {
    if (step !== 0) return
    turn += 1
    step = 1
    events.push({ type: 'turn.start', turn, origin: 'user', time }, { type: 'step.start', turn, step })
    setStatus(events, 'running')
  }

  function advanceStep(events: AgentEvent[]): void {
    if (!toolBatchFinished) return
    events.push({ type: 'step.end', turn, step })
    step += 1
    events.push({ type: 'step.start', turn, step })
    toolBatchFinished = false
  }

  function startAttempt(events: AgentEvent[], time: number): Attempt {
    ensureTurn(events, time)
    advanceStep(events)
    if (attempt === undefined) {
      attempt = { attemptId: `attempt-${turn}-${step}`, streamedText: '', streamedReasoning: '', segmentIndex: 0 }
      events.push({ type: 'assistant.attempt.start', attemptId: attempt.attemptId, turn, step })
    }
    return attempt
  }

  function emitDelta(
    events: AgentEvent[], time: number, delta: AgentEventOf<'assistant.delta'>['delta'], index: number, segment?: number | null,
  ): void {
    const current = startAttempt(events, time)
    current.segmentIndex = segment ?? current.segmentIndex
    if (delta.kind === 'text') current.streamedText += delta.text
    if (delta.kind === 'reasoning') current.streamedReasoning += delta.text
    events.push({ type: 'assistant.delta', attemptId: current.attemptId, index, time, delta })
  }

  function rememberDelta(payload: StreamDeltaPayload, prefix: string): boolean {
    if (typeof payload.offset !== 'number') return true
    const key = `${prefix}${payload.turn_id ?? (step === 0 ? turn + 1 : turn)}:${payload.segment ?? 0}`
    const seenOffset = deltaDedup.get(key)
    if (seenOffset !== undefined && payload.offset <= seenOffset) return false
    deltaDedup.set(key, payload.offset)
    return true
  }

  function settleAssistant(
    events: AgentEvent[], blocks: readonly AssistantBlock[], time: number, reason: TurnEndReason, usage?: UsageDelta,
  ): void {
    const attemptId = attempt?.attemptId ?? `attempt-${turn}-${step}`
    events.push({
      type: 'assistant.message', seq: nextSeq(), anchor: `assistant-${turn}-${step}`, turn, step, attemptId, time,
      ...(model ? { model } : {}), blocks, ...(usage ? { usage } : {}),
      ...(reason.kind === 'interrupted' ? { interrupted: true } : {}), canonical: true,
    })
    events.push({ type: 'assistant.attempt.end', attemptId, turn, step, outcome: reason.kind === 'completed' ? 'committed' : 'aborted' })
    attempt = undefined
    settledAssistantInTurn = true
  }

  function emitUsage(events: AgentEvent[], usage: UsageDelta, time: number): void {
    events.push({ type: 'usage', seq: nextSeq(), turn, step, usage, time, ...(model ? { model } : {}) })
  }

  function commitUsage(snapshot: CumulativeUsage | undefined, allowInitialZero = false): UsageDelta | undefined {
    if (snapshot === undefined) return undefined
    const previous = committedUsage
    const { tokens } = snapshot
    if (previous === undefined && !allowInitialZero && !Object.values(tokens).some(value => value > 0)) return undefined
    const previousTokens = previous !== undefined && !usageRegressed(snapshot, previous) ? previous.tokens : {}
    committedUsage = { ...snapshot, tokens: { ...previousTokens, ...tokens } }
    if (previous === undefined) return tokens
    const { input, output, cacheRead, cacheWrite } = tokens
    const delta: UsageDelta = {
      ...(input === undefined ? {} : { input: Math.max(0, input - (previousTokens.input ?? 0)) }),
      ...(output === undefined ? {} : { output: Math.max(0, output - (previousTokens.output ?? 0)) }),
      ...(cacheRead === undefined ? {} : { cacheRead: Math.max(0, cacheRead - (previousTokens.cacheRead ?? 0)) }),
      ...(cacheWrite === undefined ? {} : { cacheWrite: Math.max(0, cacheWrite - (previousTokens.cacheWrite ?? 0)) }),
    }
    return Object.values(delta).some(value => value > 0) ? delta : undefined
  }

  function resetStreaming(): void {
    step = 0
    toolBatchFinished = false
    settledAssistantInTurn = false
    attempt = undefined
    turnCache = undefined
    turnUsage = undefined
    openTools.clear()
    deltaDedup.clear()
  }

  function closeTurn(events: AgentEvent[], reason: TurnEndReason, time: number, usage?: UsageDelta, cost?: CostReport): void {
    events.push(
      { type: 'step.end', turn, step },
      { type: 'turn.end', turn, reason, time, ...(usage ? { usage } : {}), ...(cost ? { cost } : {}) },
      { type: 'session.status', status: 'idle' },
    )
    lastStatus = 'idle'
    resetStreaming()
  }

  function endAutoCompaction(events: AgentEvent[], ok: boolean, time: number): void {
    if (!autoCompacting) return
    autoCompacting = false
    events.push({ type: 'compaction.end', ok, time })
  }

  function forceCloseTurn(reason: TurnEndReason): readonly AgentEvent[] {
    if (step === 0 && !autoCompacting) return NO_EVENTS
    const events: AgentEvent[] = []
    const time = now()
    endAutoCompaction(events, false, time)
    if (step === 0) return events
    if (attempt !== undefined) {
      const blocks = assistantBlocks(attempt.streamedReasoning, attempt.streamedText)
      if (reason.kind === 'completed' && blocks.length > 0) {
        settleAssistant(events, blocks, time, reason)
      } else {
        events.push({ type: 'assistant.attempt.end', attemptId: attempt.attemptId, outcome: 'aborted', turn, step })
        attempt = undefined
      }
    }
    closeTurn(events, reason, time)
    return events
  }

  function setTitle(events: AgentEvent[], updated: SessionLiveInfo['title']): void {
    if (typeof updated !== 'string' || updated.trim() === '' || updated === title) return
    title = updated
    events.push({ type: 'session.title', title, source: 'auto' })
  }

  function syncInfo(info: SessionLiveInfo | null | undefined): readonly AgentEvent[] {
    if (info == null) return NO_EVENTS
    const events: AgentEvent[] = []
    setTitle(events, info.title)
    if (typeof info.provider === 'string') provider = info.provider
    if (typeof info.model === 'string' && info.model.trim() !== '' && info.model !== model) {
      model = info.model
      events.push({ type: 'model.changed', model, ...(provider ? { provider } : {}), source: 'settings' })
    }
    const capacity = info.context_window ?? info.context_max
    if (positiveFinite(capacity) && capacity !== contextWindow) {
      contextWindow = capacity
      events.push({ type: 'context.capacity', contextWindow })
    }
    if (typeof info.reasoning_effort === 'string' && info.reasoning_effort.trim() !== '') {
      const nextEffort = info.reasoning_effort.trim()
      if (nextEffort !== effort) {
        effort = nextEffort
        events.push({ type: 'effort.changed', effort: nextEffort })
      }
    } else if ('reasoning_effort' in info && (info.reasoning_effort === null || info.reasoning_effort === '')) {
      if (effort !== undefined) {
        effort = undefined
        events.push({ type: 'effort.changed', effort: null })
      }
    }
    if (typeof info.running === 'boolean' && (info.running || step === 0)) {
      setStatus(events, info.running ? 'running' : 'idle')
    }
    return events.length > 0 ? events : NO_EVENTS
  }

  function translate(envelope: GatewayEventEnvelope): TranslatedBatch {
    const events: AgentEvent[] = []
    const batch = (wake: TranslatedBatch['wake']): TranslatedBatch => ({ events: events.length > 0 ? events : NO_EVENTS, wake })
    const payload = envelope.payload ?? {}
    switch (envelope.type) {
      case 'message.start':
        ensureTurn(events, now())
        return batch('sync')
      case 'message.delta': {
        const delta = payload as MessageDeltaPayload
        if (typeof delta.text !== 'string' || delta.text === '' || !rememberDelta(delta, '')) return batch('none')
        emitDelta(events, now(), { kind: 'text', text: delta.text }, 1, delta.segment)
        return batch('frame')
      }
      case 'reasoning.delta':
      case 'reasoning.available': {
        const delta = payload as StreamDeltaPayload
        const text = delta.text ?? delta.delta
        if (typeof text !== 'string' || text === '' || !rememberDelta(delta, 'r:')) return batch('none')
        emitDelta(events, now(), { kind: 'reasoning', text }, 0, delta.segment)
        return batch('frame')
      }
      case 'thinking.delta':
        // Hermes `thinking.delta` carries quiet-mode skin spinner frames
        // (e.g. `(=^･ω･^=) kneading the problem...`) and provider-wait notices,
        // not model reasoning. Keep them out of transcript reasoning blocks.
        return batch('none')
      case 'message.interim': {
        const interim = payload as MessageInterimPayload
        if (typeof interim.text !== 'string' || interim.text === '' || interim.already_streamed) return batch('none')
        emitDelta(events, now(), { kind: 'text', text: interim.text }, 1, interim.segment)
        return batch('frame')
      }
      case 'tool.generating':
        emitDelta(events, now(), { kind: 'other' }, 2)
        return batch('frame')
      case 'tool.start': {
        const tool = payload as ToolStartPayload
        const time = now()
        ensureTurn(events, time)
        advanceStep(events)
        const { tool_id: callId, name } = tool
        const rawArgs = tool.args ?? tool.args_text
        const argsJson = typeof tool.args_text === 'string' ? tool.args_text : JSON.stringify(tool.args ?? {})
        const presentation = presentHermesToolCall(name, rawArgs, {
          ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
          context: tool.context,
        })
        openTools.set(callId, { callId, name, args: rawArgs, startedAt: time, subagent: presentation?.card === 'subagent' })
        events.push({
          type: 'tool.call', seq: nextSeq(), anchor: `tool-${callId}`, turn, step, callId, name, argsJson, time,
          ...(presentation === undefined ? {} : { presentation }),
        })
        if (name === 'delegate_task') {
          const message = observeSteeringMessage(callId, rawArgs, time, options.sessionId)
          if (message) events.push(message)
        }
        return batch('sync')
      }
      case 'tool.progress': {
        const { tool_id: callId, message } = payload as ToolProgressPayload
        const time = now()
        const tool = openTools.get(callId)
        const elapsedMs = tool === undefined ? 0 : Math.max(0, time - tool.startedAt)
        events.push({ type: 'tool.progress', callId, elapsedMs })
        if (typeof message === 'string' && message.trim() !== '') {
          events.push({ type: 'tool.output', callId, text: message.endsWith('\n') ? message : `${message}\n`, time })
        }
        return batch('frame')
      }
      case 'todo.updated': {
        const items = extractHermesTodoItems(payload)
        if (items === undefined) return batch('none')
        events.push({ type: 'todo.write', items })
        return batch('frame')
      }
      case 'tool.complete': {
        const tool = payload as ToolCompletePayload
        const time = now()
        const callId = tool.tool_id
        const open = openTools.get(callId)
        openTools.delete(callId)
        const name = tool.name ?? open?.name ?? ''
        const presented = presentHermesToolResult(
          name,
          tool.args ?? open?.args,
          tool.result,
          {
            ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
            isError: tool.is_error === true,
            error: tool.error,
            summary: tool.summary,
            resultText: tool.result_text,
            inlineDiff: tool.inline_diff,
          },
        )
        ensureTurn(events, time)
        events.push({
          type: 'tool.result', seq: nextSeq(), turn, step, callId, isError: presented.isError, time,
          content: presented.text ? [{ type: 'text', text: presented.text }] : [], text: presented.text,
          ...(presented.isError && presented.errorText !== undefined ? { errorText: presented.errorText } : {}),
          ...(presented.presentation === undefined ? {} : { presentation: presented.presentation }),
        })
        if (name === 'todo_list' && !presented.isError) {
          const items = extractHermesTodoItems(tool.result) ?? extractHermesTodoItems(tool.result_text)
            ?? extractHermesTodoItems(payload)
          if (items !== undefined) events.push({ type: 'todo.write', items })
        }
        if (name === 'delegate_task') {
          const message = observeSteeringMessage(callId, open?.args ?? tool.args, time, options.sessionId, {
            isError: presented.isError, result: tool.result, resultText: tool.result_text,
          })
          if (message) events.push(message)
        }
        if (open?.subagent && presented.errorText !== undefined) {
          events.push({ type: 'notice', level: 'error', text: presented.errorText, callId })
        }
        if (openTools.size === 0) {
          const usage = commitUsage(turnUsage)
          const blocks = assistantBlocks(attempt?.streamedReasoning ?? '', attempt?.streamedText ?? '')
          // Keep commentary visible when the projector drops provisional rows at attempt end.
          if (blocks.length > 0) {
            settleAssistant(events, blocks, time, { kind: 'completed' }, usage)
          } else {
            if (attempt !== undefined) {
              events.push({ type: 'assistant.attempt.end', attemptId: attempt.attemptId, turn, step, outcome: 'committed' })
              attempt = undefined
            }
            if (usage !== undefined) emitUsage(events, usage, time)
          }
          toolBatchFinished = true
        }
        return batch('sync')
      }
      case 'message.complete': {
        const message = payload as MessageCompletePayload
        const time = now()
        endAutoCompaction(events, false, time)
        const reason = endReason(message)
        const text = typeof message.text === 'string' ? message.text : attempt?.streamedText ?? ''
        const reasoning = typeof message.reasoning === 'string' && message.reasoning !== ''
          ? message.reasoning : attempt?.streamedReasoning ?? ''
        const blocks = assistantBlocks(reasoning, text)
        const reuseSuppressed = message.response_reused === true && settledAssistantInTurn && attempt === undefined
        const shouldSettle = !reuseSuppressed && (blocks.length > 0 || attempt !== undefined)
        if (shouldSettle || reason.kind !== 'completed') ensureTurn(events, time)
        if (shouldSettle && blocks.length > 0) advanceStep(events)
        const usage = commitUsage(readCumulativeUsage(message.usage, turnCache) ?? turnUsage, true)
        const amount = message.usage?.cost_usd
        const cost: CostReport | undefined = typeof amount === 'number' && Number.isFinite(amount)
          ? { amount, currency: 'USD', source: 'backend' } : undefined
        if (shouldSettle) {
          settleAssistant(events, blocks, time, reason, usage)
        } else if (usage !== undefined && step !== 0) {
          emitUsage(events, usage, time)
        }
        if (typeof message.warning === 'string' && message.warning.trim() !== '') {
          events.push({ type: 'notice', level: 'warning', text: message.warning })
        }
        if (step !== 0) closeTurn(events, reason, time, usage, cost)
        return batch('sync')
      }
      case 'status.update': {
        const update = payload as StatusUpdatePayload
        if (update.kind === 'compacting') {
          if (autoCompacting) return batch('none')
          autoCompacting = true
          events.push({ type: 'compaction.start', trigger: 'auto', cancellable: false, time: now() })
          return batch('sync')
        }
        if (update.kind === 'compacted') {
          if (!autoCompacting) return batch('none')
          // Hermes also sends this edge when a compaction is abandoned.
          endAutoCompaction(events, true, now())
          return batch('sync')
        }
        const status = readStatus(update)
        if (status !== undefined) setStatus(events, status)
        return batch(events.length > 0 ? 'sync' : 'none')
      }
      case 'session.info': {
        const infoEvents = syncInfo(payload as SessionLiveInfo)
        return { events: infoEvents, wake: infoEvents.length > 0 ? 'sync' : 'none' }
      }
      case 'session.title':
        setTitle(events, (payload as SessionTitlePayload).title)
        return batch(events.length > 0 ? 'sync' : 'none')
      case 'session.usage': {
        // Show context usage immediately. Book cumulative token snapshots at step boundaries.
        const report = payload as SessionUsagePayload
        const nested: UsageFields | undefined = report.usage ?? undefined
        const tokens: UsageFields = nested ?? report
        const rawInput = finiteNumber(report.input_tokens)
        const rawPrompt = finiteNumber(report.prompt_tokens ?? nested?.prompt_tokens ?? nested?.prompt)
        const rawCacheRead = finiteNumber(report.cache_read_tokens ?? nested?.cache_read_tokens ?? nested?.cache_read)
        const rawCacheWrite = finiteNumber(
          report.cache_write_tokens ?? nested?.cache_write_tokens ?? nested?.cache_creation_tokens ?? nested?.cache_write,
        )
        const snapshot = readCumulativeUsage({
          ...nested, ...report,
          input_tokens: report.input_tokens ?? nested?.input_tokens ?? null,
          output_tokens: report.output_tokens ?? report.completion_tokens ?? nested?.output_tokens ?? nested?.completion_tokens ?? null,
          prompt_tokens: rawPrompt ?? null,
          cache_read_tokens: rawCacheRead ?? null,
          cache_write_tokens: rawCacheWrite ?? null,
        })
        if (step === 0) committedUsage ??= snapshot
        else if (snapshot !== undefined) turnUsage = snapshot
        if (step !== 0 && (rawCacheRead !== undefined || rawCacheWrite !== undefined)) {
          turnCache = {
            ...(rawInput !== undefined ? { input: rawInput } : {}),
            ...(rawPrompt !== undefined ? { prompt: rawPrompt } : {}),
            ...(rawCacheRead !== undefined ? { cacheRead: rawCacheRead } : {}),
            ...(rawCacheWrite !== undefined ? { cacheWrite: rawCacheWrite } : {}),
          }
        }
        const usage = (readCumulativeUsage(tokens) ?? readCumulativeUsage(report))?.tokens
        const max = tokens.context_window ?? report.context_window ?? tokens.context_max
        const used = tokens.context_used ?? tokens.total_tokens ?? report.total_tokens ?? tokens.total
          ?? (usage?.input !== undefined && usage.output !== undefined ? usage.input + usage.output : undefined)
        if (positiveFinite(max) && typeof used === 'number' && Number.isFinite(used)) {
          events.push({ type: 'context.usage', used, max })
        }
        return batch(events.length > 0 ? 'frame' : 'none')
      }
      case 'session.reclaimed': {
        const text = options.locale?.() === 'zh'
          ? 'Hermes 已回收此会话。请恢复会话以继续。'
          : 'Hermes reclaimed this session. Resume it to continue.'
        events.push({ type: 'notice', level: 'warning', text })
        return batch('sync')
      }
      case 'error':
      case 'notice': {
        const { message } = payload as ErrorPayload | NoticePayload
        if (typeof message === 'string') events.push({ type: 'notice', level: envelope.type, text: message })
        return batch('sync')
      }
      default:
        options.debug?.(envelope.type)
        return batch('none')
    }
  }

  return {
    translate, forceCloseTurn, nextSeq, seedCounters, syncLocalMetadata,
    isTurnOpen: () => step !== 0, currentTurn: () => turn, resetStreaming,
    syncInfo,
  }
}
