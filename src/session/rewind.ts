import type { RewindOutcome } from '../contracts/dsh-tui.js'
import {
  JsonRpcGatewayError, transcriptNotificationKind,
  type SessionBranchResult, type SessionHistoryResult, type TranscriptMessage,
} from '../hermes/rpc-types.js'
import type { HermesCapabilitiesDeps } from './capabilities.js'
import { messageText } from './history-translator.js'
import { loadCanonicalTranscript } from './stored-transcript.js'

export interface LiveRewindPrompt {
  readonly text: string
  readonly hasImages: boolean
}

export interface RewindHistory {
  readonly livePrompts: ReadonlyMap<string, LiveRewindPrompt>
  readonly initialRowId: number
  readonly initialCount: number
  readonly restoredMessages?: readonly TranscriptMessage[]
  readonly anchorMessages?: readonly TranscriptMessage[]
  readonly compacted?: boolean
  readonly liveBaselineReady?: boolean
}

export function positiveRowId(row: TranscriptMessage): number | undefined {
  const id = row.row_id
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? id : undefined
}

function isUserMessage(row: TranscriptMessage | undefined): row is TranscriptMessage {
  return row !== undefined && row.role === 'user' && row.row_kind !== 'compaction'
    && row.active !== false && row.display_kind !== 'hidden'
    && transcriptNotificationKind(row.display_kind, messageText(row)) === undefined
}

interface LivePromptCandidate {
  readonly index: number
  readonly text: string
  readonly projected: string
}

function matchesPrompt(candidate: LivePromptCandidate, prompt: LiveRewindPrompt): boolean {
  if (candidate.text === prompt.text) return true
  if (!prompt.hasImages) return false
  const captioned = prompt.text ? candidate.projected.trimStart() : candidate.projected
  if (!captioned.startsWith(prompt.text)) return false
  const suffix = captioned.slice(prompt.text.length).trimEnd().replace(/^[\t ]+/u, '')
  // Recognize only attachment lines after the exact submitted caption.
  if (/^(?:\r?\n\[image\])+$/u.test(suffix)) return true
  const [endOfCaption, separator, ...images] = suffix.split(/\r?\n/u)
  return endOfCaption === '' && separator === '' && images.length > 0 && images.every(line =>
    /^(?:@image:(?:`[^`]+`|"[^"]+"|'[^']+'|\S+)|\[Image attached at: [^\]]+\])$/u.test(line))
}

function matchLivePrompt(
  candidates: readonly LivePromptCandidate[],
  prompts: ReadonlyMap<string, LiveRewindPrompt>,
  anchor: string,
  allowMissingPrefix: boolean,
): number {
  const entries = [...prompts]
  const target = entries.findIndex(([id]) => id === anchor)
  if (target < 0) return -1

  // A compaction may have dropped earlier submissions. Match the remaining
  // ordered sequence, and refuse when two alignments choose different rows.
  const texts = allowMissingPrefix ? new Set(candidates.map(row => row.text)) : undefined
  const first = texts === undefined ? 0 : entries.findIndex(([, prompt]) => prompt.hasImages
    ? candidates.some(row => matchesPrompt(row, prompt))
    : texts.has(prompt.text))
  if (first < 0 || first > target) return -1
  let cursor = 0
  let earliest: number | undefined
  let matched = first
  for (; matched < entries.length; matched += 1) {
    const prompt = entries[matched]![1]
    while (cursor < candidates.length && !matchesPrompt(candidates[cursor]!, prompt)) cursor += 1
    if (cursor === candidates.length) break
    if (matched === target) earliest = cursor
    cursor += 1
  }
  if (matched !== entries.length || earliest === undefined) return -1
  cursor = candidates.length - 1
  for (let index = entries.length - 1; index >= target; index -= 1) {
    const prompt = entries[index]![1]
    while (!matchesPrompt(candidates[cursor]!, prompt)) cursor -= 1
    if (index === target && cursor === earliest) return candidates[cursor]!.index
    cursor -= 1
  }
  return -1
}

function promptCandidates(rows: readonly TranscriptMessage[], keep: (row: TranscriptMessage, index: number) => boolean) {
  return rows.flatMap((row, index) => {
    if (!isUserMessage(row) || row.truncated || !keep(row, index)) return []
    const projected = messageText(row)
    return [{ index, projected, text: projected.trim() }]
  })
}

function anchorIndex(deps: HermesCapabilitiesDeps, anchor: string): number {
  const count = deps.getAnchorCount(anchor)
  return count === undefined ? Number(/^hermes-msg-(\d+)$/u.exec(anchor)?.[1]) : count - 1
}

function restoredIndex(
  rows: readonly TranscriptMessage[],
  restored: readonly TranscriptMessage[] | undefined,
  index: number,
): number {
  if (restored === undefined) return index
  const original = restored[index]
  if (!isUserMessage(original)) return -1
  const id = positiveRowId(original)
  if (id !== undefined && rows.some(row => positiveRowId(row) !== undefined)) {
    return rows.findIndex(row => row.row_id === id && isUserMessage(row))
  }

  // Index anchors refer to the restored display, which can include compaction
  // handoffs or omit durable IDs. Check the user-message prefix survives the read.
  const prefix = restored.slice(0, index + 1).filter(isUserMessage)
  let ordinal = 0
  for (const [rowIndex, row] of rows.entries()) {
    if (!isUserMessage(row)) continue
    const old = prefix[ordinal]!
    if (messageText(row).trim() !== messageText(old).trim()) return -1
    if (old.timestamp != null && row.timestamp != null && old.timestamp !== row.timestamp) return -1
    ordinal += 1
    if (ordinal === prefix.length) return rowIndex
  }
  return -1
}

function precedingRowIndex(rows: readonly TranscriptMessage[], index: number, targetId: number): number {
  for (let prev = index - 1; prev >= 0; prev -= 1) {
    const row = rows[prev]!
    const id = positiveRowId(row)
    if (id !== undefined && id < targetId && row.active !== false && row.role !== 'system'
      && row.row_kind !== 'compaction' && row.display_kind !== 'hidden'
      && (row.role !== 'user' || isUserMessage(row))) return prev
  }
  return -1
}

function userRowIndex(rows: readonly TranscriptMessage[], rowId: number): number {
  return rows.findIndex(row => row.row_id === rowId && isUserMessage(row))
}

function hasUnreliableLegacyRow(row: TranscriptMessage): boolean {
  return row.row_kind === 'compaction' || row.display_kind === 'hidden' || row.active === false
}

function isCountedByLegacyBranch(row: TranscriptMessage): boolean {
  return (row.role === 'user' || row.role === 'assistant') && messageText(row).trim() !== ''
}

export async function rewindHermesSession(
  deps: HermesCapabilitiesDeps,
  anchor: string,
  mode: 'conversation' | 'files' | 'both',
): Promise<RewindOutcome> {
  const zh = deps.locale() === 'zh'
  const refuse = (en: string, translated: string): RewindOutcome => ({ kind: 'refused', reason: zh ? translated : en })
  const disposed = () => refuse('This Hermes session has been disposed.', '此 Hermes 会话已释放。')
  const unknown = () => refuse('The selected user message could not be found in the current history.', '在当前会话历史中找不到所选用户消息。')
  const first = () => refuse('There is no earlier turn before the first user message.', '第一条用户消息之前没有更早的对话轮次。')
  const rewound = (sessionId: string): RewindOutcome => ({ kind: 'rewound', session: { backendId: 'hermes', sessionId } })
  const { client, sessionId, storedSessionId, isDisposed } = deps
  const handleReadError = (error: unknown): undefined => {
    if (!isDisposed()) throw error
  }

  if (mode !== 'conversation') {
    return refuse(
      'This rewind supports conversations only. Hermes file checkpoints are directory-scoped. Use /rollback to restore files.',
      '此回退仅支持对话。Hermes 文件检查点按目录管理，请使用 /rollback 恢复文件。',
    )
  }
  if (isDisposed()) return disposed()

  if (client.isCanonical) {
    const rowId = deps.getAnchorRowId(anchor) ?? Number(/^hermes-row-(\d+)$/u.exec(anchor)?.[1])
    const knownRowId = Number.isSafeInteger(rowId) && rowId > 0
    const rows = await loadCanonicalTranscript(client, storedSessionId, isDisposed, knownRowId
      ? rows => precedingRowIndex(rows, userRowIndex(rows, rowId), rowId) >= 0
      : undefined).catch(handleReadError)
    if (isDisposed()) return disposed()
    if (!rows) return unknown()
    const {
      livePrompts, initialRowId, initialCount, restoredMessages, anchorMessages = restoredMessages, compacted, liveBaselineReady,
    } = deps.getRewindHistory()
    let index = -1
    if (knownRowId) {
      index = userRowIndex(rows, rowId)
    } else if (livePrompts.has(anchor)) {
      if (liveBaselineReady === false) return unknown()
      const messages = rows.filter(row => row.row_kind !== 'compaction')
      const candidates = promptCandidates(messages, (row, idx) => (positiveRowId(row) ?? 0) > initialRowId
        && (initialRowId > 0 || idx >= initialCount))
      let liveIndex = matchLivePrompt(candidates, livePrompts, anchor, false)
      if (liveIndex < 0 && !compacted && initialRowId > 0 && rows.every(row => (positiveRowId(row) ?? 0) < initialRowId)) {
        const restoredIds = new Set(restoredMessages?.map(positiveRowId))
        const retained = promptCandidates(messages, row => {
          const id = positiveRowId(row)
          return id !== undefined && !restoredIds.has(id)
        })
        liveIndex = matchLivePrompt(retained, livePrompts, anchor, true)
      }
      if (liveIndex >= 0) index = rows.indexOf(messages[liveIndex]!)
    } else if (anchorMessages !== undefined) {
      index = restoredIndex(rows, anchorMessages, anchorIndex(deps, anchor))
    } else {
      const messages = rows.filter(row => row.row_kind !== 'compaction')
      const target = messages[anchorIndex(deps, anchor)]
      if (isUserMessage(target)) index = rows.indexOf(target)
    }
    const target = rows[index]
    const targetId = target && positiveRowId(target)
    if (targetId === undefined) return unknown()
    const prevIndex = precedingRowIndex(rows, index, targetId)
    if (rows.slice(prevIndex + 1, index).some(row => row.display_kind !== 'hidden'
      && (row.role === 'tool' || row.role === 'assistant') && positiveRowId(row) === undefined)) {
      return refuse(
        'The preceding assistant or tool activity has no persisted row ID and would be lost in the branch.',
        '前一轮的助手消息或工具活动缺少持久化行 ID，创建分支会丢失这些记录。',
      )
    }
    if (prevIndex < 0) return first()
    const prevRowId = positiveRowId(rows[prevIndex]!)!

    let result
    try {
      result = await deps.mutate('branch', { through_message_id: prevRowId }, { withGeneration: true })
    } catch (error) {
      // Lineage reads can include rows archived by compaction. The authority
      // checks that the boundary still belongs to the active segment.
      if (error instanceof JsonRpcGatewayError && error.message === 'invalid_params') return unknown()
      throw error
    }
    if (typeof result?.branched_session_id !== 'string' || !result.branched_session_id.trim()) {
      throw new Error('Hermes branch result is missing branched_session_id')
    }
    return rewound(result.branched_session_id)
  }

  const history = await client.request<SessionHistoryResult>('session.history', { session_id: sessionId }).catch(handleReadError)
  if (isDisposed()) return disposed()
  if (!history || !Array.isArray(history.messages)) return unknown()
  const rows = history.messages
  const {
    livePrompts, initialCount, restoredMessages, anchorMessages = restoredMessages, compacted, liveBaselineReady,
  } = deps.getRewindHistory()
  const unreliableCount = () => refuse(
    'The legacy Hermes branch count cannot be verified because the live and branch histories may differ.',
    '实时历史与分支历史可能不同，无法验证旧版 Hermes 的分支计数。',
  )
  // A raw count larger than the projection leaves the omitted rows' roles and positions unknown.
  if (compacted || (history.count !== undefined && history.count > rows.length)) return unreliableCount()
  const live = livePrompts.has(anchor)
  if (live && liveBaselineReady === false) return unreliableCount()
  const originalIndex = anchorIndex(deps, anchor)
  const index = live
    ? matchLivePrompt(promptCandidates(rows, (_row, idx) => idx >= initialCount), livePrompts, anchor, false)
    : restoredIndex(rows, anchorMessages, originalIndex)
  if (!isUserMessage(rows[index])) return unknown()

  const beforeTarget = rows.slice(0, index)
  const restoredPrefix = live ? restoredMessages : anchorMessages?.slice(0, originalIndex)
  if (beforeTarget.some(hasUnreliableLegacyRow) || restoredPrefix?.some(hasUnreliableLegacyRow)) return unreliableCount()
  // Legacy branch counts user and assistant messages with visible text, excluding tools.
  const visible = beforeTarget.filter(isCountedByLegacyBranch)
  if (restoredPrefix) {
    const original = restoredPrefix.filter(isCountedByLegacyBranch)
    if ((!live && original.length !== visible.length) || original.some((row, offset) => {
      const current = visible[offset]
      return current?.role !== row.role || messageText(current).trim() !== messageText(row).trim()
        || (row.timestamp != null && current.timestamp != null && row.timestamp !== current.timestamp)
    })) return unreliableCount()
  }
  const count = visible.length
  if (count <= 0) return first()
  const result = await client.request<SessionBranchResult>('session.branch', { session_id: sessionId, count })
  const branchId = result?.stored_session_id || result?.session_id
  if (typeof branchId !== 'string' || !branchId.trim()) {
    throw new Error('Hermes branch result is missing stored_session_id or session_id')
  }
  return rewound(branchId)
}
