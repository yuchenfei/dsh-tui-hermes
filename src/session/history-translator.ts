import type { AgentEvent, AssistantBlock, SessionCapabilities } from '../contracts/dsh-tui.js'
import type { TranscriptMessage } from '../hermes/rpc-types.js'

export interface HistoryTranslationResult {
  readonly events: readonly AgentEvent[]
  readonly anchorToRowId: ReadonlyMap<string, number>
  readonly anchorToCount: ReadonlyMap<string, number>
  readonly maxSeq: number
  readonly maxTurn: number
}

function messageText({ text, content }: Pick<TranscriptMessage, 'text' | 'content'>): string {
  if (typeof text === 'string') return text
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''

  const parts: string[] = []
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

export function translateHermesHistory(
  messages: readonly TranscriptMessage[],
  options?: { readonly sessionId?: string; readonly now?: () => number },
): HistoryTranslationResult {
  const now = options?.now ?? Date.now
  const events: AgentEvent[] = []
  const anchorToRowId = new Map<string, number>()
  const anchorToCount = new Map<string, number>()
  const toolCalls = new Set<string>()
  let seq = 0
  let turn = 0
  let step = 0
  let turnOpen = false
  let lastTime = 0

  function closeStep(): void {
    if (step > 0) events.push({ type: 'step.end', turn, step })
  }

  function closeTurn(): void {
    if (!turnOpen) return
    closeStep()
    events.push({ type: 'turn.end', turn, reason: { kind: 'completed' }, time: lastTime })
    step = 0
    turnOpen = false
  }

  function startTurn(time: number, userMessageId?: string): void {
    turn += 1
    turnOpen = true
    events.push(userMessageId === undefined
      ? { type: 'turn.start', turn, origin: 'system', time }
      : { type: 'turn.start', turn, origin: 'user', time, userMessageId })
  }

  function startStep(): void {
    step += 1
    events.push({ type: 'step.start', turn, step })
  }

  function emitToolCall(callId: string, name: string, args: unknown, time: number): void {
    toolCalls.add(callId)
    const argsJson = typeof args === 'string' ? args : JSON.stringify(args ?? {}) ?? '{}'
    events.push({ type: 'tool.call', seq: ++seq, anchor: `tool-${callId}`, turn, step, callId, name, argsJson, time })
  }

  messages.forEach((message, index) => {
    const { role, row_id: rowId, timestamp } = message
    if (message.display_kind === 'hidden') return
    const isCompaction = message.row_kind === 'compaction'
    const isTool = role === 'tool' || message.display_kind === 'tool'
    if (!isCompaction && (role === 'system' || (!isTool && role !== 'user' && role !== 'assistant'))) return

    const stableRowId = typeof rowId === 'number' && Number.isInteger(rowId) && rowId > 0 ? rowId : undefined
    const anchor = stableRowId === undefined ? `hermes-msg-${index}` : `hermes-row-${stableRowId}`
    const time = typeof timestamp !== 'number' || !Number.isFinite(timestamp) ? now()
      : timestamp < 1e12 ? Math.round(timestamp * 1000) : timestamp
    const text = messageText(message)

    function recordAnchor(): void {
      if (stableRowId !== undefined) anchorToRowId.set(anchor, stableRowId)
      anchorToCount.set(anchor, index + 1)
    }

    if (isCompaction) {
      closeTurn()
      const summary = text || messageText({ content: message.content }) || 'Context compacted'
      const count = message.compacted_messages
      const compactPreview = count == null ? undefined : `${count} ${count === 1 ? 'message' : 'messages'} compacted`
      events.push({
        type: 'user.message', source: 'compaction', id: anchor, anchor, seq: ++seq, time,
        text: summary, blocks: [{ type: 'text', text: summary }],
        ...(compactPreview === undefined ? {} : { compactPreview }),
      })
      recordAnchor()
      return
    }

    if (isTool) {
      if (!turnOpen) startTurn(time)
      if (step === 0) startStep()
      const callId = message.tool_call_id || `hermes-tool-${rowId ?? index}`
      if (!toolCalls.has(callId)) {
        emitToolCall(callId, message.name || message.labels?.[0]?.name || 'tool', message.args, time)
      }
      const isError = Boolean(message.is_error || message.error)
      events.push({
        type: 'tool.result', seq: ++seq, turn, step, callId, isError, time, text, content: [{ type: 'text', text }],
        ...(isError ? { errorText: message.error || text || 'Tool execution failed' } : {}),
      })
    } else if (role === 'user') {
      closeTurn()
      startTurn(time, anchor)
      events.push({
        type: 'user.message', id: anchor, anchor, seq: ++seq, turn, time, text, blocks: [{ type: 'text', text }],
        source: message.display_kind === 'command_output' ? 'command-output' : 'user',
      })
      recordAnchor()
    } else {
      if (!turnOpen) startTurn(time)
      closeStep()
      startStep()
      const blocks: AssistantBlock[] = []
      if (message.reasoning) blocks.push({ type: 'reasoning', text: message.reasoning })
      if (text) blocks.push({ type: 'text', text })
      if (blocks.length > 0) {
        events.push({ type: 'assistant.message', anchor, attemptId: anchor, seq: ++seq, turn, step, time, blocks, canonical: true })
        recordAnchor()
      }
      const calls = message.tool_calls
      if (Array.isArray(calls)) {
        calls.forEach((call, callIndex) => {
          emitToolCall(
            call.id || `hermes-tool-${rowId ?? index}-${callIndex}`,
            call.function?.name || call.name || 'tool',
            call.function?.arguments ?? call.arguments,
            time,
          )
        })
      }
    }
    lastTime = time
  })

  closeTurn()
  return { events, anchorToRowId, anchorToCount, maxSeq: seq, maxTurn: turn }
}

export interface HermesTranscriptPager {
  readonly capability: NonNullable<SessionCapabilities['transcript']>
  initialSlice(): readonly AgentEvent[]
  replace(events: readonly AgentEvent[]): void
  allEvents(): readonly AgentEvent[]
}

function transcriptChunks(events: readonly AgentEvent[]): AgentEvent[][] {
  const chunks: AgentEvent[][] = []
  let chunk: AgentEvent[] | undefined
  for (const event of events) {
    if (chunk === undefined || event.type === 'turn.start' || (event.type === 'user.message' && event.source === 'compaction')) {
      chunk = []
      chunks.push(chunk)
    }
    chunk.push(event)
  }
  return chunks
}

export function createHermesTranscriptPager(
  events: readonly AgentEvent[],
  options?: { readonly initialWindowTurns?: number; readonly pageTurns?: number },
): HermesTranscriptPager {
  const initialWindowTurns = options?.initialWindowTurns ?? 20
  const pageTurns = options?.pageTurns ?? 20
  let all = events
  let chunks = transcriptChunks(all)
  let cursor = Math.max(0, chunks.length - initialWindowTurns)

  return {
    capability: {
      record: () => all,
      hasOlder: () => cursor > 0,
      older() {
        if (cursor === 0) return []
        const nextCursor = Math.max(0, cursor - pageTurns)
        const page = chunks.slice(nextCursor, cursor).flat()
        cursor = nextCursor
        return page
      },
    },
    initialSlice: () => chunks.slice(cursor).flat(),
    replace(nextEvents) {
      all = nextEvents
      chunks = transcriptChunks(all)
      cursor = Math.max(0, chunks.length - initialWindowTurns)
    },
    allEvents: () => all,
  }
}
