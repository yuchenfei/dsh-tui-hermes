import type { AgentEvent, AssistantBlock, SessionCapabilities } from '../contracts/dsh-tui.js'
import { transcriptNotificationKind, type TranscriptMessage } from '../hermes/rpc-types.js'
import { observeSteeringMessage } from './steering-message.js'
import {
  asRecord, extractHermesTodoItems, nonEmptyStr, parseJsonObject, presentHermesToolCall, presentHermesToolResult,
  type PresentedToolResult,
} from './tool-presentation.js'

const ASYNC_DELEGATION_ID = /^\[ASYNC DELEGATION(?:\s+BATCH)?\s+COMPLETE\s*[—–-]\s*([^\]]+)\]/u
const SYNTHETIC_NOTICES = {
  process_complete: 'Background process finished',
  auto_continue: 'Resumed interrupted turn',
  model_switch: 'Model changed',
  personality_switch: 'Personality changed',
  internal_notification: undefined,
}

type SubagentEnd = Extract<AgentEvent, { type: 'subagent.end' }>

function subagentOutcome(status: unknown, summary: unknown, seconds: unknown): Pick<SubagentEnd, 'status' | 'summary' | 'usage'> {
  const text = nonEmptyStr(summary)?.trim()
  const durationMs = typeof seconds === 'number' ? Math.round(seconds * 1000) : NaN
  let mapped: SubagentEnd['status'] = 'unknown'
  switch (typeof status === 'string' ? status.trim() : status) {
    case 'completed': case 'done': mapped = 'completed'; break
    case 'interrupted': case 'stopped': case 'cancelled': mapped = 'cancelled'; break
    case 'failed': case 'error': case 'timeout': mapped = 'failed'; break
  }
  return {
    status: mapped,
    ...(text === undefined ? {} : { summary: text }),
    ...(Number.isFinite(durationMs) ? { usage: { durationMs } } : {}),
  }
}

function completionSummary(text: string): string {
  const footer = /^[\t ]*(?:Full live transcript \(complete tool\/assistant trace\):|\[INTERNAL NOTIFICATION\s*[—–-])/mu.exec(text)
  return text.slice(0, footer?.index).trim()
}

function completionTasks(text: string) {
  const headers = [...text.matchAll(/^--- [✓✗⚠] TASK (\d+)\/\d+(?:: ([\s\S]*?))?  \(status=([^,)\n]+)([^\n]*)\) ---\r?\n/gmu)]
  if (headers.length > 0) {
    return headers.map((header, index) => ({
      index: Number(header[1]),
      goal: header[2]?.trim(),
      status: header[3],
      seconds: Number(/,\s*(\d+(?:\.\d+)?(?:e[+-]?\d+)?)s\b/iu.exec(header[4] ?? '')?.[1]),
      summary: completionSummary(text.slice(header.index + header[0].length, headers[index + 1]?.index)),
    }))
  }

  // Hermes also emits a standalone result section for single-task notifications.
  const info = /^Status: (\S+)[^\n]*?\bDuration: (\S+)s[^\n]*\r?\n--- RESULT ---\r?\n/mu.exec(text)
  if (info === null) return []
  return [{
    index: 1,
    goal: /^Original goal: ([^\r\n]*)/mu.exec(text)?.[1]?.trim(),
    status: info[1],
    seconds: Number(info[2]),
    summary: completionSummary(text.slice(info.index + info[0].length)),
  }]
}

export interface HistoryTranslationResult {
  readonly events: readonly AgentEvent[]
  readonly anchorToRowId: ReadonlyMap<string, number>
  readonly anchorToCount: ReadonlyMap<string, number>
  readonly settledDelegationTasks: ReadonlySet<string>
  readonly maxSeq: number
  readonly maxTurn: number
}

export function messageText({ text, content }: Pick<TranscriptMessage, 'text' | 'content'>): string {
  if (typeof text === 'string') return text
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''

  const parts: string[] = []
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

function toolCallId(row: TranscriptMessage): string | undefined {
  return (row.role === 'tool' || row.display_kind === 'tool')
    && typeof row.tool_call_id === 'string'
    && row.tool_call_id !== ''
    ? row.tool_call_id
    : undefined
}

export function insertStoredCompactions(
  messages: readonly TranscriptMessage[],
  stored: readonly TranscriptMessage[],
): readonly TranscriptMessage[] {
  const indexes = new Map<number, number>()
  const toolIndexes = new Map<string, number[]>()
  const existing = new Set<number>()
  messages.forEach((message, index) => {
    if (message.row_kind === 'compaction') {
      if (message.row_id != null) existing.add(message.row_id)
      return
    }
    if (message.row_id != null) {
      indexes.set(message.row_id, index)
      return
    }
    const callId = toolCallId(message)
    if (callId === undefined) return
    const queue = toolIndexes.get(callId)
    if (queue) queue.push(index)
    else toolIndexes.set(callId, [index])
  })

  const insertions = new Map<number, TranscriptMessage[]>()
  function insertAt(pos: number, rows: TranscriptMessage[]): void {
    const bucket = insertions.get(pos)
    if (bucket) bucket.push(...rows)
    else insertions.set(pos, rows)
  }

  let pending: TranscriptMessage[] = []
  let lastMatch: number | undefined
  for (const row of stored) {
    if (row.row_kind === 'compaction') {
      if (row.row_id == null || !existing.has(row.row_id)) pending.push(row)
      continue
    }
    let index = row.row_id == null ? undefined : indexes.get(row.row_id)
    if (index === undefined) {
      const callId = toolCallId(row)
      if (callId !== undefined) index = toolIndexes.get(callId)?.shift()
    }
    if (index === undefined) continue
    if (pending.length > 0) {
      insertAt(index, pending)
      pending = []
    }
    lastMatch = index
  }
  // The gateway can surface a handoff whose carrier has no display row.
  if (lastMatch !== undefined && pending.length > 0) insertAt(lastMatch + 1, pending)
  if (insertions.size === 0) return messages
  const merged = messages.flatMap((message, index) => [...(insertions.get(index) ?? []), message])
  return merged.concat(insertions.get(messages.length) ?? [])
}

export function translateHermesHistory(
  messages: readonly TranscriptMessage[],
  options?: {
    readonly sessionId?: string
    readonly cwd?: string
    readonly now?: () => number
    readonly rawMessages?: readonly TranscriptMessage[] | undefined
  },
): HistoryTranslationResult {
  const now = options?.now ?? Date.now
  const events: AgentEvent[] = []
  const anchorToRowId = new Map<string, number>()
  const anchorToCount = new Map<string, number>()
  const toolCalls = new Map<string, { readonly name: string; readonly args: unknown }>()
  const delegationsById = new Map<string, string[]>()
  const settledDelegationTasks = new Set<string>()
  const openSubagents = new Set<string>()
  const rawToolText = new Map<string, string>()
  for (const message of options?.rawMessages ?? []) {
    const callId = message.tool_call_id
    if (message.role !== 'tool' || typeof callId !== 'string' || callId === '') continue
    const text = messageText(message)
    if (text !== '') rawToolText.set(callId, text)
  }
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

  function startTurn(
    time: number,
    userMessageId?: string,
    origin: 'user' | 'system' | 'notification' = userMessageId === undefined ? 'system' : 'user',
  ): void {
    turn += 1
    turnOpen = true
    events.push({
      type: 'turn.start', turn, origin, time,
      ...(userMessageId === undefined ? {} : { userMessageId }),
    })
  }

  function startStep(): void {
    step += 1
    events.push({ type: 'step.start', turn, step })
  }

  function emitToolCall(callId: string, name: string, args: unknown, time: number, context?: string | null): void {
    toolCalls.set(callId, { name, args })
    const argsJson = typeof args === 'string' ? args : JSON.stringify(args ?? {}) ?? '{}'
    const presentation = presentHermesToolCall(name, args, {
      ...(options?.cwd === undefined ? {} : { cwd: options.cwd }),
      context,
    })
    events.push({
      type: 'tool.call', seq: ++seq, anchor: `tool-${callId}`, turn, step, callId, name, argsJson, time,
      ...(presentation === undefined ? {} : { presentation }),
    })
    if (name === 'delegate_task') {
      const message = observeSteeringMessage(callId, args, time, options?.sessionId)
      if (message) events.push(message)
    }
  }

  function emitDelegationResult(callId: string, rawArgs: unknown, text: string, presented: PresentedToolResult, time: number): void {
    const args = parseJsonObject(rawArgs)
    if ((nonEmptyStr(args?.action) ?? 'spawn') !== 'spawn') return
    const parsed = parseJsonObject(text)
    if (presented.isError || parsed?.error) {
      events.push({ type: 'notice', level: 'error', text: presented.errorText ?? String(parsed?.error), callId })
      return
    }
    if (parsed === undefined) return
    const tasks = Array.isArray(args?.tasks) ? args.tasks.map(asRecord) : []

    if (parsed.status === 'dispatched' || parsed.mode === 'background') {
      const subagentIds = Array.isArray(parsed.subagent_ids) ? parsed.subagent_ids : []
      const goals = Array.isArray(parsed.goals) ? parsed.goals : []
      const delegationId = nonEmptyStr(parsed.delegation_id)
      const count = typeof parsed.count === 'number' && Number.isSafeInteger(parsed.count) && parsed.count > 0
        ? parsed.count : subagentIds.length || goals.length || tasks.length
      const spawnedIds: string[] = []
      for (let index = 0; index < count; index += 1) {
        const agentId = nonEmptyStr(subagentIds[index]) ?? `${delegationId ?? callId}-task-${index + 1}`
        const description = nonEmptyStr(goals[index]) ?? nonEmptyStr(tasks[index]?.goal) ?? agentId
        const kind = nonEmptyStr(tasks[index]?.option)
        events.push({
          type: 'subagent.start', agentId, description, background: true, depth: 1, time,
          ...(count === 1 ? { parentCallId: callId } : {}),
          ...(kind === undefined ? {} : { kind }),
        })
        spawnedIds.push(agentId)
        openSubagents.add(agentId)
      }
      if (delegationId !== undefined) delegationsById.set(delegationId, spawnedIds)
    } else if (Array.isArray(parsed.results)) {
      const results: readonly unknown[] = parsed.results
      results.forEach((item, index) => {
        const result = asRecord(item)
        if (result === undefined) return
        const task = tasks[typeof result.task_index === 'number' ? result.task_index : index]
        const agentId = nonEmptyStr(result.subagent_id) ?? `${callId}-task-${index + 1}`
        const description = nonEmptyStr(result.goal) ?? nonEmptyStr(task?.goal) ?? agentId
        const kind = nonEmptyStr(task?.option)
        events.push({
          type: 'subagent.start', agentId, description, background: false, depth: 1, time,
          ...(results.length === 1 ? { parentCallId: callId } : {}),
          ...(kind === undefined ? {} : { kind }),
        }, {
          type: 'subagent.end', agentId, time, ...subagentOutcome(result.status, result.summary, result.duration_seconds),
        })
      })
    }
  }

  function settleDelegation(text: string, rowKey: number, time: number): number {
    const delegationId = ASYNC_DELEGATION_ID.exec(text)?.[1]?.trim()
    const spawnedIds = delegationId ? delegationsById.get(delegationId) : undefined
    const tasks = completionTasks(text)
    for (const task of tasks) {
      const agentId = spawnedIds?.[task.index - 1] ?? `${delegationId || `hermes-delegation-${rowKey}`}-task-${task.index}`
      if (!openSubagents.delete(agentId)) {
        events.push({ type: 'subagent.start', agentId, description: task.goal || agentId, background: true, depth: 1, time })
      }
      const outcome = subagentOutcome(task.status, task.summary, task.seconds)
      if (delegationId && outcome.status !== 'unknown') settledDelegationTasks.add(`${delegationId}-task-${task.index}`)
      events.push({ type: 'subagent.end', agentId, time, ...outcome })
    }
    return tasks.length
  }

  messages.forEach((message, index) => {
    const { role, row_id: rowId, timestamp } = message
    if (message.display_kind === 'hidden') return
    const isCompaction = message.row_kind === 'compaction'
    const isTool = role === 'tool' || message.display_kind === 'tool'
    if (!isCompaction && (role === 'system' || (!isTool && role !== 'user' && role !== 'assistant'))) return

    const stableRowId = typeof rowId === 'number' && Number.isInteger(rowId) && rowId > 0 ? rowId : undefined
    const anchor = isCompaction
      ? `hermes-compaction-${stableRowId ?? `index-${index}`}`
      : stableRowId === undefined ? `hermes-msg-${index}` : `hermes-row-${stableRowId}`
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
      const fallbackName = message.name || message.labels?.[0]?.name || 'tool'
      if (!toolCalls.has(callId)) {
        emitToolCall(callId, fallbackName, message.args, time, message.context)
      }
      const recorded = toolCalls.get(callId)
      const inlineDiff = typeof message.display_metadata?.inline_diff === 'string'
        ? message.display_metadata.inline_diff
        : undefined
      const toolText = text || (message.tool_call_id ? rawToolText.get(message.tool_call_id) ?? '' : '')
      const name = recorded?.name ?? fallbackName
      const args = recorded?.args ?? message.args
      const presented = presentHermesToolResult(
        name,
        args,
        toolText,
        {
          ...(options?.cwd === undefined ? {} : { cwd: options.cwd }),
          isError: message.is_error === true,
          error: message.error,
          inlineDiff,
        },
      )
      events.push({
        type: 'tool.result', seq: ++seq, turn, step, callId, isError: presented.isError, time,
        text: presented.text, content: [{ type: 'text', text: presented.text }],
        ...(presented.isError && presented.errorText !== undefined ? { errorText: presented.errorText } : {}),
        ...(presented.presentation === undefined ? {} : { presentation: presented.presentation }),
      })
      if (name === 'todo_list' && !presented.isError) {
        const items = extractHermesTodoItems(toolText)
        if (items !== undefined) events.push({ type: 'todo.write', items })
      }
      if (name === 'delegate_task') {
        const steering = observeSteeringMessage(callId, args, time, options?.sessionId, {
          isError: presented.isError, result: toolText,
        })
        if (steering) events.push(steering)
        emitDelegationResult(callId, args, toolText, presented, time)
      }
    } else if (role === 'user') {
      const kind = transcriptNotificationKind(message.display_kind, text)
      const displayText = nonEmptyStr(message.display_metadata?.display_text)?.trim()
      if (kind === 'async_delegation_complete') {
        const count = settleDelegation(text.trimStart(), rowId ?? index, time)
        closeTurn()
        startTurn(time, undefined, 'notification')
        events.push({
          type: 'notice', level: 'info',
          text: displayText ?? (count > 1 ? `${count} background agents finished` : 'Background agent finished'),
        })
        lastTime = time
        return
      }
      if (kind !== undefined) {
        const notice = displayText ?? SYNTHETIC_NOTICES[kind]
        if (kind === 'process_complete') {
          closeTurn()
          startTurn(time, undefined, 'notification')
        }
        if (notice !== undefined) {
          events.push({ type: 'notice', level: 'info', text: notice })
          lastTime = time
        }
        return
      }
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
  for (const agentId of openSubagents) {
    events.push({ type: 'subagent.end', agentId, status: 'unknown', time: lastTime })
  }
  return { events, anchorToRowId, anchorToCount, settledDelegationTasks, maxSeq: seq, maxTurn: turn }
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
