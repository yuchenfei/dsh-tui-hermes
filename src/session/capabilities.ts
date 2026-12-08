import { Buffer } from 'node:buffer'
import { extname } from 'node:path'
import type {
  AgentEvent, AgentEventMeta, AgentInput, BackendLocale, CommandInfo, ImageLimitsView,
  ImageRef, ModelOption, PendingItem, SessionCapabilities, SubagentTranscriptPage, SubagentTranscriptWindow, SubagentUsage,
} from '../contracts/dsh-tui.js'
import {
  isMethodNotFoundError,
  type BtwCompletePayload,
  type CommandDispatchResult,
  type CommandsCatalogResult,
  type ConfigSetResult,
  type ImageAttachBytesResult,
  type McpServersStatusResult,
  type ModelOptionsResult,
  type PromptAttachment,
  type PromptBtwResult,
  type SessionBranchResult,
  type SessionCompressResult,
  type SessionContextBreakdownResult,
  type SessionMutateResult,
  type SessionStatsResult,
  type SlashExecResult,
  type StoredTranscriptParams,
  type StoredTranscriptResult,
  type SubagentEventPayload,
  type SubagentListResult,
  type SubagentSnapshot,
  type SubagentInterruptResult,
  type SubagentTailResult,
} from '../hermes/rpc-types.js'
import type { HermesGatewayClient } from '../hermes/ws-client.js'
import { translateHermesHistory } from './history-translator.js'
import { rewindHermesSession, type RewindHistory } from './rewind.js'
import { presentHermesToolCall } from './tool-presentation.js'

const subagentLane = (agentId: string): string => `hermes-subagent-${agentId}`

export const HERMES_IMAGE_LIMITS: ImageLimitsView = {
  mediaTypes: ['image/png', 'image/jpeg', 'image/gif', 'image/webp'],
  maxImageBytes: 20 * 1024 * 1024,
  maxImagesPerMessage: 10,
  maxMessageImageBytes: 50 * 1024 * 1024,
  maxImageDimension: 2048,
  maxImagePixels: 2048 * 2048,
}

export const DSH_TUI_CONFLICT_COMMANDS: ReadonlySet<string> = new Set([
  'new', 'clear', 'compact', 'resume', 'rename', 'recap', 'rewind', 'tree', 'fork', 'export',
  'btw', 'trace', 'agentview', 'bg', 'background', 'context', 'status', 'cost', 'config',
  'reload', 'settings', 'setup', 'star', 'doctor', 'migrate', 'init', 'agents', 'team', 'jobs',
  'panel', 'activity', 'preset', 'theme', 'color', 'lang', 'model', 'effort', 'thinking',
  'tokens', 'balance', 'provider', 'login', 'logout', 'add-dir', 'hooks', 'mcp', 'skills',
  'plugin', 'update', 'vim', 'terminal-setup', 'connect', 'workspace', 'home', 'help', 'tips',
  'kernel', 'dsh', 'codex', 'claude', 'restart', 'exit', 'quit', 'q', 'permission', 'channel',
  'goal', 'deepseek',
])

export interface HermesCapabilitiesDeps {
  readonly client: HermesGatewayClient
  readonly sessionId: string
  readonly storedSessionId: string
  readonly cwd: string
  readonly locale: () => BackendLocale
  readonly debug: (message: string) => void
  readonly emit: (events: readonly AgentEvent[], wake?: AgentEventMeta['wake']) => void
  readonly now: () => number
  readonly nextSeq: () => number
  readonly isDisposed: () => boolean
  readonly getModel: () => string
  readonly setModel: (model: string, provider?: string) => void
  readonly getProvider: () => string | undefined
  readonly getEffort: () => string | undefined
  readonly setEffort: (effort: string | undefined) => void
  readonly getTitle: () => string | undefined
  readonly setTitle: (title: string) => void
  readonly getContextWindow: () => number | undefined
  readonly getRevision: () => number
  readonly getExecutionGeneration: () => number | undefined
  readonly getAnchorRowId: (anchor: string) => number | undefined
  readonly getAnchorCount: (anchor: string) => number | undefined
  readonly getRewindHistory: () => RewindHistory
  readonly getCurrentPendingItems: () => readonly PendingItem[]
  readonly isDelegationSettledInHistory: (taskId: string) => boolean
  readonly mutate: (
    operation: string,
    payload: Record<string, unknown>,
    options?: { readonly withGeneration?: boolean },
  ) => Promise<SessionMutateResult>
  readonly getDiagnosticsInfo: () => {
    readonly profileId?: string
    readonly instanceId?: string
    readonly replayEpoch?: string
    readonly authorityEpoch?: number
    readonly reconnectCount?: number
  }
}

type HermesCapabilitySurface = Required<Pick<SessionCapabilities,
  'models' | 'effort' | 'commands' | 'compact' | 'fork' | 'rewind' | 'rename' | 'sideQuery'
  | 'subagents' | 'context' | 'mcp' | 'images' | 'diagnostics'
>>

type SlashDispatch =
  | { readonly handled: false; readonly rewrittenText?: string }
  | { readonly handled: true; readonly result: { readonly accepted: true } }

export interface HermesCapabilitiesController {
  readonly capability: HermesCapabilitySurface
  tryDispatchSlashCommand(input: AgentInput, text: string): Promise<SlashDispatch>
  handleSkillsChanged(): Promise<void>
  handleBtwComplete(payload: unknown): void
  handleSubagentEvent(type: string, payload: unknown): void
  hydrateSubagents(): Promise<void>
  readSubagentTail(agentId: string): Promise<SubagentTailResult>
  uploadInputImages(images?: readonly ImageRef[]): Promise<PromptAttachment[]>
  dispose(): void
}

const MAX_EARLY_COMPLETIONS = 64
const EARLY_COMPLETION_WINDOW_MS = 30_000

const EFFORT_LABELS = [
  ['minimal', 'Minimal', '极低'], ['low', 'Low', '低'], ['medium', 'Medium', '中'],
  ['high', 'High', '高'], ['xhigh', 'Very high', '极高'], ['max', 'Maximum', '最高'],
] as const

async function unlessUnsupported<T, U>(primary: () => Promise<T>, fallback: () => Promise<U>): Promise<T | U> {
  try {
    return await primary()
  } catch (error) {
    if (!isMethodNotFoundError(error)) throw error
    return fallback()
  }
}

const IMAGE_MIME_BY_EXT: Readonly<Record<string, string>> = {
  png: 'image/png', jpeg: 'image/jpeg', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
}

function imageFormat(data: Buffer, filename: string, mediaType: string | undefined) {
  const suffix = extname(filename).slice(1).toLowerCase()
  const mimeFromName = Object.hasOwn(IMAGE_MIME_BY_EXT, suffix) ? IMAGE_MIME_BY_EXT[suffix] : undefined
  let detected: string | undefined
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) detected = 'image/jpeg'
  else if (data.toString('ascii', 0, 6) === 'GIF87a' || data.toString('ascii', 0, 6) === 'GIF89a') detected = 'image/gif'
  else if (data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP') detected = 'image/webp'
  else if (data.length >= 8 && data.readBigUInt64BE() === 0x89504e470d0a1a0an) detected = 'image/png'
  const declared = mediaType?.toLowerCase()
  const mime = detected || (declared && HERMES_IMAGE_LIMITS.mediaTypes.includes(declared) ? declared : mimeFromName) || 'image/png'
  const ext = mime === mimeFromName ? suffix : mime.slice('image/'.length)
  return { mime, ext }
}

export function createHermesCapabilities(deps: HermesCapabilitiesDeps): HermesCapabilitiesController {
  const { client } = deps
  const session = { session_id: deps.sessionId }
  const withGeneration = { withGeneration: true }
  const refusal = (reason: string | null | undefined) => ({
    kind: 'refused' as const,
    reason: reason || 'Model switch requires confirmation',
  })

  const models: HermesCapabilitySurface['models'] = {
    async list() {
      const result = await client.request<ModelOptionsResult>('model.options', session)
      const options: ModelOption[] = []
      const seen = new Set<string>()
      for (const provider of result.providers) {
        for (const id of provider.models ?? []) {
          const key = JSON.stringify([provider.slug, id])
          if (seen.has(key)) continue
          seen.add(key)
          const pricing = provider.pricing?.[id]
          const features = provider.capabilities?.[id]
          const description = [
            pricing?.free && 'Free',
            pricing?.input && `Input ${pricing.input}`,
            pricing?.output && `Output ${pricing.output}`,
            pricing?.cache && `Cache ${pricing.cache}`,
            features?.fast && 'Fast',
            features?.reasoning && 'Reasoning',
          ].filter(Boolean).join(' · ')
          options.push({ id, label: id, provider: provider.slug, ...(description ? { description } : {}) })
        }
      }
      return options
    },
    current() {
      const provider = deps.getProvider()
      return { model: deps.getModel(), ...(provider ? { provider } : {}) }
    },
    async set(ref) {
      let model = ref.model
      let provider = ref.provider
      if (client.isCanonical) {
        const result = await deps.mutate('model', { model, ...(provider ? { provider } : {}) }, withGeneration)
        if (result.status === 'confirmation_required' || result.confirm_required === true) return refusal(result.confirm_message)
        model = result.model || model
        provider = result.provider || provider
      } else {
        const value = provider ? `${model} --provider ${provider} --session` : `${model} --session`
        const result = await client.request<ConfigSetResult>('config.set', { ...session, key: 'model', value })
        if (result.confirm_required) return refusal(result.confirm_message)
        model = result.info?.model || (typeof result.value === 'string' && result.value) || model
        provider = result.info?.provider || provider
      }
      deps.setModel(model, provider)
      deps.emit([{ type: 'model.changed', model, ...(provider ? { provider } : {}), source: 'user' }])
      return { kind: 'switched' }
    },
  }

  const effort: HermesCapabilitySurface['effort'] = {
    levelsAvailable: true,
    levelsFallback: true,
    levels() {
      const zh = deps.locale() === 'zh'
      return EFFORT_LABELS.map(([id, en, cn]) => ({ id, label: zh ? cn : en }))
    },
    current: deps.getEffort,
    async set(id) {
      const legacy = () => client.request('config.set', { ...session, key: 'reasoning', value: id ?? 'reset' })
      if (client.isCanonical) {
        await unlessUnsupported(() => deps.mutate('reasoning', { effort: id }, withGeneration), legacy)
      } else {
        await legacy()
      }
      deps.setEffort(id ?? undefined)
      deps.emit([{ type: 'effort.changed', effort: id }])
    },
  }

  const knownCommands = new Set<string>()
  let catalogAttempted = false
  let catalogFlight: Promise<readonly CommandInfo[]> | undefined

  async function fetchCommands(): Promise<readonly CommandInfo[]> {
    const result = await client.request<CommandsCatalogResult>('commands.catalog', session)
    const entries = new Map<string, CommandInfo>()
    function add(raw: string | undefined, description?: string): void {
      const name = raw?.replace(/^\//, '').toLowerCase()
      if (!name || !/^[a-z][a-z0-9_-]*$/.test(name) || DSH_TUI_CONFLICT_COMMANDS.has(name)) return
      const previous = entries.get(name)
      if (!previous || (!previous.description && description)) {
        entries.set(name, { name, ...(description ? { description } : {}) })
      }
    }
    for (const [name, description] of result.pairs ?? []) add(name, description)
    for (const category of result.categories ?? []) {
      for (const [name, description] of category.pairs ?? []) add(name, description)
    }
    for (const name of Object.keys(result.commands ?? {})) add(name)
    for (const [name, description] of Object.entries(result.plugin_commands ?? {})) add(name, description)

    knownCommands.clear()
    for (const name of entries.keys()) knownCommands.add(name)
    return [...entries.values()].sort((a, b) => a.name.localeCompare(b.name))
  }

  const commands: HermesCapabilitySurface['commands'] = {
    list() {
      if (!catalogFlight) {
        catalogAttempted = true
        catalogFlight = fetchCommands().finally(() => { catalogFlight = undefined })
      }
      return catalogFlight
    },
  }

  async function tryDispatchSlashCommand(input: AgentInput, text: string): Promise<SlashDispatch> {
    const command = text.trim()
    const match = /^\/([a-z][a-z0-9_-]*)(?:\s+([\s\S]*))?$/i.exec(command)
    const name = match?.[1]?.toLowerCase()
    if (!name || DSH_TUI_CONFLICT_COMMANDS.has(name)) return { handled: false }
    try {
      await (catalogFlight ?? (catalogAttempted ? undefined : commands.list()))
    } catch {
      // Keep any previous catalog when a refresh fails.
    }
    if (!knownCommands.has(name) || deps.isDisposed()) return { handled: false }

    const arg = match?.[2]
    const execute = (target: string) => client.request<SlashExecResult>('slash.exec', { ...session, command: target })
    const dispatched = await unlessUnsupported(
      () => client.request<CommandDispatchResult>('command.dispatch', { ...session, name, ...(arg ? { arg } : {}) }),
      () => execute(command),
    )
    if ((dispatched.type === 'send' || dispatched.type === 'skill') && dispatched.message?.trim()) {
      if (dispatched.notice?.trim()) {
        deps.emit([{ type: 'notice', level: 'info', text: dispatched.notice.trim() }], 'sync')
      }
      return { handled: false, rewrittenText: dispatched.message }
    }
    const result = dispatched.type === 'alias' && dispatched.target?.trim() ? await execute(dispatched.target) : dispatched
    const output = result.output || result.notice || result.message || result.display || ''
    const id = input.clientMessageId
    const events: AgentEvent[] = []
    if (output) {
      events.push({
        type: 'user.message', id, anchor: id, seq: deps.nextSeq(), time: deps.now(),
        source: 'command-output', displayLive: true, label: `/${name}`, text: output,
        blocks: [{ type: 'text', text: output }],
      })
    }
    events.push({ type: 'pending.changed', items: deps.getCurrentPendingItems(), claimed: [id] })
    deps.emit(events, 'sync')
    return { handled: true, result: { accepted: true } }
  }

  async function handleSkillsChanged(): Promise<void> {
    if (deps.isDisposed()) return
    try {
      const updated = await commands.list()
      if (!deps.isDisposed()) deps.emit([{ type: 'commands.changed', commands: updated }])
    } catch {
      deps.debug('hermes: failed to refresh the command catalog')
    }
  }

  const compact: HermesCapabilitySurface['compact'] = {
    async run() {
      deps.emit([{ type: 'compaction.start', trigger: 'manual', cancellable: false, time: deps.now() }])
      let result: SessionMutateResult | SessionCompressResult
      const canonical = client.isCanonical
      try {
        result = canonical
          ? await deps.mutate('compress', {}, withGeneration)
          : await client.request<SessionCompressResult>('session.compress', session)
      } catch (error) {
        deps.emit([{ type: 'compaction.end', ok: false, error: error instanceof Error ? error.message : String(error), time: deps.now() }])
        throw error
      }
      const preTokens = result.before_tokens
      const postTokens = result.after_tokens
      const summaryParts = [
        result.summary?.headline?.trim(),
        result.summary?.token_line?.trim(),
        result.summary?.note?.trim(),
      ].filter((part): part is string => Boolean(part))
      const summary = summaryParts.length > 0
        ? summaryParts.join('\n')
        : ('message' in result && typeof result.message === 'string' && result.message.trim() ? result.message.trim() : undefined)
      const contextReplaced = result.summary?.noop !== true
        && result.summary?.refused_would_grow !== true
        && result.summary?.aborted !== true
        && (canonical
          ? result.status !== 'noop' && result.status !== 'preview'
          : (result as SessionCompressResult).compressed !== false && result.status !== 'aborted')
      const events: AgentEvent[] = [{
        type: 'compaction.end', ok: true, contextReplaced, time: deps.now(),
        ...(summary ? { summary } : {}),
        ...(preTokens != null ? { preTokens } : {}),
        ...(postTokens != null ? { postTokens } : {}),
      }]
      const max = deps.getContextWindow()
      if (postTokens != null && postTokens > 0 && max != null && max > 0) {
        events.push({ type: 'context.usage', used: postTokens, max })
      }
      deps.emit(events)
    },
  }

  const fork: HermesCapabilitySurface['fork'] = {
    async fork(anchor, title) {
      if (client.isCanonical) {
        const throughRowId = anchor ? deps.getAnchorRowId(anchor) : undefined
        const result = await deps.mutate('branch', {
          ...(title ? { title } : {}),
          ...(throughRowId ? { through_message_id: throughRowId } : {}),
        }, withGeneration)
        if (typeof result.branched_session_id !== 'string' || !result.branched_session_id.trim()) {
          throw new Error('Hermes branch result is missing branched_session_id')
        }
        return { backendId: 'hermes', sessionId: result.branched_session_id }
      }
      const count = anchor ? deps.getAnchorCount(anchor) : undefined
      const result = await client.request<SessionBranchResult>('session.branch', {
        ...session, ...(title ? { name: title } : {}), ...(count ? { count } : {}),
      })
      return { backendId: 'hermes', sessionId: result.stored_session_id || result.session_id }
    },
  }

  const rename: HermesCapabilitySurface['rename'] = {
    async rename(title) {
      title = title.trim()
      if (!title) throw new Error('Session title cannot be blank')
      if (client.isCanonical) await deps.mutate('rename', { title })
      else await client.request('session.title', { ...session, title })
      deps.setTitle(title)
      deps.emit([{ type: 'session.title', title, source: 'user' }])
    },
  }

  let disposed = false
  const cancelQueries = new Set<() => void>()
  const awaitingReceipt = new Set<() => void>()
  const sideWaiters = new Map<string, (text: string) => void>()
  const earlyCompletions = new Map<string, { text: string; expires: number }>()

  const sideQuery: HermesCapabilitySurface['sideQuery'] = {
    ask(prompt, options) {
      const signal = options?.signal
      if (disposed || deps.isDisposed() || signal?.aborted) return Promise.resolve({ answer: null })
      return new Promise((resolve, reject) => {
        let taskId: string | undefined
        function cleanup(): boolean {
          if (!cancelQueries.delete(cancel)) return false
          awaitingReceipt.delete(cancel)
          if (awaitingReceipt.size === 0) earlyCompletions.clear()
          if (taskId !== undefined) sideWaiters.delete(taskId)
          signal?.removeEventListener('abort', cancel)
          return true
        }
        function cancel(): void {
          if (cleanup()) resolve({ answer: null })
        }
        function complete(text: string): void {
          if (!cleanup()) return
          if (text.startsWith('error:')) {
            resolve({ answer: null, error: text.slice(6).trim() || text })
            return
          }
          try {
            options?.onText?.(text)
            resolve({ answer: text })
          } catch (error) {
            reject(error)
          }
        }

        cancelQueries.add(cancel)
        awaitingReceipt.add(cancel)
        signal?.addEventListener('abort', cancel, { once: true })
        void client.request<PromptBtwResult>('prompt.btw', { ...session, text: prompt }).then(result => {
          if (!cancelQueries.has(cancel)) return
          if (typeof result?.task_id !== 'string' || !result.task_id || sideWaiters.has(result.task_id)) {
            cleanup()
            reject(new Error('Hermes returned an invalid side query task_id'))
            return
          }
          taskId = result.task_id
          const early = earlyCompletions.get(taskId)
          earlyCompletions.delete(taskId)
          awaitingReceipt.delete(cancel)
          if (awaitingReceipt.size === 0) earlyCompletions.clear()
          if (early && early.expires >= deps.now()) complete(early.text)
          else sideWaiters.set(taskId, complete)
        }, error => {
          if (cleanup()) reject(error)
        })
      })
    },
  }

  function handleBtwComplete(raw: unknown): void {
    if (disposed || deps.isDisposed() || !raw || typeof raw !== 'object') return
    const payload = raw as BtwCompletePayload
    if (typeof payload.task_id !== 'string' || !payload.task_id || typeof payload.text !== 'string') return
    const complete = sideWaiters.get(payload.task_id)
    if (complete) {
      complete(payload.text)
      return
    }
    if (awaitingReceipt.size === 0) return
    earlyCompletions.set(payload.task_id, { text: payload.text, expires: deps.now() + EARLY_COMPLETION_WINDOW_MS })
    if (earlyCompletions.size > MAX_EARLY_COMPLETIONS) {
      const oldest = earlyCompletions.keys().next().value
      if (oldest !== undefined) earlyCompletions.delete(oldest)
    }
  }

  const activeSubagents = new Set<string>()
  const settledSubagents = new Set<string>()
  const subagentParents = new Map<string, string>()
  const delegationAgents = new Map<string, string>()
  const liveSubagentTools = new Map<string, { readonly callId: string; readonly name: string }[]>()
  let completedDuringHydration: Set<string> | undefined
  let hydrationFlight: Promise<void> | undefined

  const subagents: HermesCapabilitySurface['subagents'] = {
    messaging: 'parent-mediated',
    messagingTool: 'delegate_task',
    async interrupt(agentId) {
      const result = await client.request<SubagentInterruptResult>('subagent.interrupt', { ...session, subagent_id: agentId })
      return result.found === true
    },
    ...(client.isCanonical ? { history: readSubagentHistory } : {}),
  }

  /** Align stored tool callIds with synthetic live `subagent.tool` callIds so
   *  dsh-TUI's `mergeLiveWindow` pairs them instead of appending duplicates. */
  function alignLiveToolCallIds(agentId: string, leafEvents: readonly AgentEvent[]): AgentEvent[] {
    const live = liveSubagentTools.get(agentId)
    if (!live || live.length === 0) return [...leafEvents]
    const remap = new Map<string, string>()
    let cursor = 0
    for (const event of leafEvents) {
      if (event.type !== 'tool.call') continue
      for (let i = cursor; i < live.length; i += 1) {
        if (live[i]!.name === event.name) {
          remap.set(event.callId, live[i]!.callId)
          cursor = i + 1
          break
        }
      }
    }
    if (remap.size === 0) return [...leafEvents]
    return leafEvents.map(event => {
      if (event.type === 'tool.call' || event.type === 'tool.result') {
        const mapped = remap.get(event.callId)
        if (mapped !== undefined) return { ...event, callId: mapped }
      }
      return event
    })
  }

  async function readSubagentHistory(agentId: string, window?: SubagentTranscriptWindow): Promise<SubagentTranscriptPage> {
    const params = {
      ...session, subagent_id: agentId, order: 'latest', limit: Math.min(window?.count ?? 400, 500),
      ...(window?.sourceCursor ? { cursor: window.sourceCursor } : {}),
    } satisfies StoredTranscriptParams
    const page = await client.request<StoredTranscriptResult>('session.transcript', params)
    if (page.available === false) throw new Error('Hermes subagent transcript is unavailable')
    const { events } = translateHermesHistory(page.rows, { cwd: deps.cwd, now: deps.now })
    const leafEvents = events.filter(event => event.type === 'assistant.message' || event.type === 'tool.call' || event.type === 'tool.result')
    const cursor = page.next_cursor || undefined
    return {
      events: window?.sourceCursor ? leafEvents : alignLiveToolCallIds(agentId, leafEvents),
      parentAgentId: subagentParents.get(agentId) ?? null,
      uuids: page.rows.flatMap(row => row.row_id == null ? [] : [`hermes-row-${row.row_id}`]),
      hasOlder: cursor !== undefined,
      skippedFromStart: 0,
      ...(cursor === undefined ? {} : { sourceCursor: cursor }),
    }
  }

  function readSubagentTail(agentId: string): Promise<SubagentTailResult> {
    return client.request<SubagentTailResult>('subagent.tail', { ...session, subagent_id: agentId })
  }

  function recordSubagentStart(agentId: string, details: SubagentEventPayload | SubagentSnapshot, time: number): AgentEvent | undefined {
    if (details.parent_id) subagentParents.set(agentId, details.parent_id)
    if (activeSubagents.has(agentId)) return undefined
    activeSubagents.add(agentId)
    return {
      type: 'subagent.start', agentId, parentCallId: subagentLane(agentId),
      description: details.goal || agentId, background: false, time, depth: (details.depth ?? 0) + 1,
      ...(details.parent_id ? { parentAgentId: details.parent_id } : {}),
      ...(details.model ? { model: details.model } : {}),
    }
  }

  function mapTerminalSubagentStatus(
    status: SubagentSnapshot['status'] | SubagentEventPayload['status'],
  ): 'completed' | 'failed' | 'cancelled' | 'unknown' {
    if (status === 'completed') return 'completed'
    if (status === 'interrupted') return 'cancelled'
    if (status === 'failed' || status === 'error' || status === 'timeout') return 'failed'
    return 'unknown'
  }

  function hydrateSubagents(): Promise<void> {
    if (disposed || deps.isDisposed()) return Promise.resolve()
    if (hydrationFlight) return hydrationFlight
    const completed = new Set<string>()
    completedDuringHydration = completed
    hydrationFlight = client.request<SubagentListResult>('subagent.list', session).then(result => {
      if (disposed || deps.isDisposed()) return
      const events: AgentEvent[] = []
      const nowTime = deps.now()
      const listed = result.subagents ?? []
      const byId = new Map<string, SubagentSnapshot>()
      const liveIds = new Set<string>()

      for (const agent of listed) {
        if (!agent.subagent_id) continue
        byId.set(agent.subagent_id, agent)
        if ((agent.status !== 'queued' && agent.status !== 'running') || completed.has(agent.subagent_id)) continue
        liveIds.add(agent.subagent_id)
        const time = agent.started_at != null ? agent.started_at * 1000 : nowTime
        const event = recordSubagentStart(agent.subagent_id, agent, time)
        if (event) events.push(event)
      }

      for (const failure of result.delegations ?? []) {
        const taskId = `${failure.delegation_id}-task-${failure.task_index + 1}`
        const agentId = delegationAgents.get(taskId) ?? taskId
        if (settledSubagents.has(agentId) || liveIds.has(agentId) || deps.isDelegationSettledInHistory(taskId)) continue
        settledSubagents.add(agentId)
        if (!activeSubagents.delete(agentId)) {
          events.push({
            type: 'subagent.start', agentId, parentCallId: subagentLane(agentId), background: true, depth: 1,
            description: failure.goal || agentId,
            time: failure.dispatched_at != null ? failure.dispatched_at * 1000 : nowTime,
          })
        }
        events.push({
          type: 'subagent.end', agentId, status: 'failed', summary: failure.error || failure.status,
          time: failure.completed_at != null ? failure.completed_at * 1000 : nowTime,
        })
      }

      for (const agentId of [...activeSubagents]) {
        if (liveIds.has(agentId) || completed.has(agentId)) continue
        activeSubagents.delete(agentId)
        const snapshot = byId.get(agentId)
        const status = mapTerminalSubagentStatus(snapshot?.status)
        if (status !== 'unknown') settledSubagents.add(agentId)
        events.push({ type: 'subagent.end', agentId, status, time: nowTime })
      }

      if (events.length) deps.emit(events)
    }).finally(() => {
      completedDuringHydration = undefined
      hydrationFlight = undefined
    })
    return hydrationFlight
  }

  function handleSubagentEvent(type: string, raw: unknown): void {
    if (disposed || deps.isDisposed() || !raw || typeof raw !== 'object') return
    const payload = raw as SubagentEventPayload
    const agentId = payload.subagent_id
    if (typeof agentId !== 'string' || !agentId) return
    if (payload.delegation_id && payload.task_index != null) {
      const taskId = `${payload.delegation_id}-task-${payload.task_index + 1}`
      delegationAgents.set(taskId, agentId)
    }
    if (type === 'subagent.spawn_requested' || type === 'subagent.start') {
      const event = recordSubagentStart(agentId, payload, deps.now())
      if (event) deps.emit([event])
      return
    }

    const summary = payload.summary || payload.tool_preview || payload.text
    const usage: SubagentUsage = {
      ...(payload.input_tokens != null ? { input: payload.input_tokens } : {}),
      ...(payload.output_tokens != null ? { output: payload.output_tokens } : {}),
      ...(payload.tool_count != null ? { toolUses: payload.tool_count } : {}),
      ...(payload.duration_seconds != null ? { durationMs: Math.round(payload.duration_seconds * 1000) } : {}),
    }
    const reportedUsage = Object.keys(usage).length ? { usage } : {}

    if (type === 'subagent.complete') {
      activeSubagents.delete(agentId)
      settledSubagents.add(agentId)
      completedDuringHydration?.add(agentId)
      const status = mapTerminalSubagentStatus(payload.status)
      deps.emit([{ type: 'subagent.end', agentId, status, ...(summary ? { summary } : {}), ...reportedUsage, time: deps.now() }])
      return
    }
    if (type === 'subagent.thinking' && !reportedUsage.usage) return
    if (type === 'subagent.progress' || type === 'subagent.thinking' || type === 'subagent.tool') {
      const time = deps.now()
      const start = recordSubagentStart(agentId, payload, time)
      const events = start ? [start] : []
      const name = type === 'subagent.thinking' ? undefined : payload.tool_name
      if (type === 'subagent.tool' && name) {
        const context = payload.tool_preview || payload.text
        const presentation = presentHermesToolCall(name, undefined, { cwd: deps.cwd, context })
        const parentCallId = subagentLane(agentId)
        const seq = deps.nextSeq()
        const callId = `${parentCallId}-tool-${seq}`
        const recorded = liveSubagentTools.get(agentId)
        if (recorded) recorded.push({ callId, name })
        else liveSubagentTools.set(agentId, [{ callId, name }])
        const tool = { turn: 0, step: 0, callId, parentCallId, time }
        // The live frame reports a tool start and preview. The result body is in the stored transcript.
        events.push({
          ...tool, type: 'tool.call', seq, name, argsJson: '{}',
          ...(presentation === undefined ? {} : { presentation }),
        }, {
          ...tool, type: 'tool.result', seq: deps.nextSeq(), isError: false, text: '', content: [],
        })
      }
      if (type === 'subagent.progress' && !reportedUsage.usage && !name && !start) return
      events.push({
        type: 'subagent.progress', agentId, ...reportedUsage,
        ...(name ? { lastTool: name } : {}),
      })
      deps.emit(events, start ? 'sync' : 'frame')
    }
  }

  const context: HermesCapabilitySurface['context'] = {
    async usage(detail) {
      const legacy = () => client.request<SessionStatsResult>('session.usage', session)
      const stats = client.isCanonical
        ? await unlessUnsupported(() => client.request<SessionStatsResult>('session.stats', session), legacy)
        : await legacy()
      const used = stats.context_tokens ?? stats.context_used ?? stats.last_prompt_tokens ?? stats.total_tokens ?? 0
      const max = stats.context_length ?? stats.context_max ?? stats.context_window ?? stats.config_context_length ?? deps.getContextWindow()
      const usage = { used, ...(max ? { max } : {}), categories: [] }
      if (detail === 'summary') return usage
      let breakdown: SessionContextBreakdownResult
      try {
        breakdown = await client.request<SessionContextBreakdownResult>('session.context_breakdown', session)
      } catch {
        return usage
      }
      return {
        ...usage,
        categories: (breakdown.categories ?? []).map(category => ({
          name: category.label, tokens: category.tokens, kind: category.id === 'free' ? 'free' : 'used',
        })),
        ...(breakdown.context_files ? {
          files: breakdown.context_files.map(file => ({ path: file.path, tokens: file.est_tokens })),
        } : {}),
      }
    },
  }

  const mcp: HermesCapabilitySurface['mcp'] = {
    async status() {
      // Omit `profile` so the gateway uses the authenticated connection's active profile;
      // `endpoint.profile_id` is an opaque profile identifier, not a named profile slug.
      const result = await client.request<McpServersStatusResult>('mcp.servers.status', {})
      return (result.servers ?? []).map(row => ({
        name: row.name, status: row.needs_auth ? 'needs-auth' : row.status,
        ...(typeof row.tools === 'number' ? { toolCount: row.tools } : {}),
      }))
    },
  }

  const images: HermesCapabilitySurface['images'] = { limits: HERMES_IMAGE_LIMITS }

  async function uploadInputImages(input: readonly ImageRef[] = []): Promise<PromptAttachment[]> {
    const { maxImagesPerMessage, maxImageBytes, maxMessageImageBytes } = HERMES_IMAGE_LIMITS
    if (input.length > maxImagesPerMessage) throw new Error(`A message can include up to ${maxImagesPerMessage} images`)
    const staged: { data: Buffer; filename: string; ext: string; mime: string }[] = []
    let total = 0
    // Validate the complete batch before RPCs, especially on legacy gateways that queue each upload.
    for (const img of input) {
      const bytes = await img.read()
      if (bytes.byteLength === 0) throw new Error('Image is empty')
      if (bytes.byteLength > maxImageBytes) throw new Error(`An image can be up to ${maxImageBytes / (1024 * 1024)} MiB`)
      total += bytes.byteLength
      if (total > maxMessageImageBytes) throw new Error(`Images in one message can total up to ${maxMessageImageBytes / (1024 * 1024)} MiB`)
      const data = Buffer.from(bytes)
      const name = img.name || 'image'
      const { mime, ext } = imageFormat(data, name, img.mediaType)
      const suffix = extname(name)
      const filename = suffix.toLowerCase() === `.${ext}` ? name : `${name.slice(0, name.length - suffix.length)}.${ext}`
      staged.push({ data, filename, ext, mime })
    }
    const attachments: PromptAttachment[] = []
    for (const { data, filename, ext, mime } of staged) {
      const result = await client.request<ImageAttachBytesResult>('image.attach_bytes', {
        ...session, content_base64: data.toString('base64'), filename, ext,
      })
      if (result.attached === false || !result.path) throw new Error('Hermes did not attach the image')
      attachments.push({ path: result.path, mime: result.mime || mime })
    }
    return attachments
  }

  const diagnostics: HermesCapabilitySurface['diagnostics'] = {
    lines() {
      let zh = false
      try {
        zh = deps.locale() === 'zh'
        const info = deps.getDiagnosticsInfo()
        const line = (en: string, cn: string, value: string | number | undefined) => `${zh ? cn : en} · ${value ?? '—'}`
        return [
          line('Hermes Gateway', 'Hermes 网关', client.isCanonical ? 'canonical' : 'legacy'),
          line('Connection', '连接', client.connected ? (zh ? '已连接' : 'connected') : (zh ? '已断开' : 'disconnected')),
          line('Reconnects', '重连次数', info.reconnectCount ?? client.reconnectCount),
          line('Profile ID', '配置 ID', info.profileId ?? client.endpoint?.profile_id),
          line('Instance ID', '实例 ID', info.instanceId ?? client.endpoint?.instance_id),
          line('Session ID', '会话 ID', deps.sessionId),
          line('Stored session ID', '存储会话 ID', deps.storedSessionId),
          line('Model', '模型', deps.getModel()),
          line('Provider', '服务商', deps.getProvider()),
          line('Reasoning effort', '推理强度', deps.getEffort()),
          line('Context window', '上下文窗口', deps.getContextWindow()),
          line('Replay epoch', '重放纪元', info.replayEpoch ?? client.replayEpoch),
          line('Authority epoch', '权威纪元', info.authorityEpoch ?? client.authorityEpoch),
          line('Revision', '修订版本', deps.getRevision()),
          line('Execution generation', '执行代次', deps.getExecutionGeneration()),
        ]
      } catch {
        return [zh ? 'Hermes 诊断信息不可用' : 'Hermes diagnostics unavailable']
      }
    },
  }

  function dispose(): void {
    disposed = true
    for (const cancel of cancelQueries) cancel()
    activeSubagents.clear()
    settledSubagents.clear()
    subagentParents.clear()
    delegationAgents.clear()
    liveSubagentTools.clear()
  }

  return {
    capability: {
      models, effort, commands, compact, fork, rename, sideQuery, subagents, context, mcp, images, diagnostics,
      rewind: { rewind: (anchor, mode) => rewindHermesSession(deps, anchor, mode) },
    },
    tryDispatchSlashCommand, handleSkillsChanged, handleBtwComplete,
    handleSubagentEvent, hydrateSubagents, readSubagentTail, uploadInputImages, dispose,
  }
}
