/**
 * Live `AgentSession` implementation over the shared Hermes gateway
 * (`hermes-gateway-v1`).
 *
 * Hard invariants:
 * - Passes `cwd` + `cwd_explicit: true` on `session.create`; passes
 *   `close_on_disconnect: false` on legacy gateways (canonical gateways forbid
 *   `close_on_disconnect` and keep sessions alive across disconnects by default).
 * - Strict `--resume`: `open({ kind: 'resume' })` fails explicitly when the
 *   target session is missing or unavailable — never falls back to `create`.
 * - `dispose()` is idempotent, unsubscribes locally, withdraws local approval
 *   views without denying remotely, optionally sends canonical `session.detach`
 *   (without `end_reason`), and NEVER calls `session.close`.
 * - Honest `CancelReceipt`: empty tracked queue -> `confirmed`, non-empty ->
 *   `unknown`, RPC failure -> `failed`.
 */
import { randomUUID } from 'node:crypto'
import type {
  AgentEvent,
  AgentEventMeta,
  AgentInput,
  AgentSession,
  AgentSessionStatus,
  BackendHost,
  BackendLocale,
  BackendSessionPrefs,
  CancelCause,
  CancelReceipt,
  OpenTarget,
  PendingItem,
  SessionCapabilities,
  SubmitPlacement,
} from '../contracts/dsh-tui.js'
import { acquireHermesGateway, type AcquireGatewayOptions, type GatewayLease } from '../hermes/pool.js'
import { createSessionReplayTracker } from '../hermes/replay.js'
import {
  extractMutationFence,
  isMethodNotFoundError,
  isNotFoundError,
  isUndeliveredCorrectionRefusal,
  type ApprovalCancelledPayload,
  type ApprovalPendingResult,
  type ApprovalRequestParams,
  type ApprovalRespondResult,
  type ApprovalSettledPayload,
  type CanonicalApprovalPrompt,
  type CanonicalApprovalRespondParams,
  type CanonicalClarifyPrompt,
  type CanonicalPendingAdmission,
  type ClarifyLockParams,
  type ClarifyLockResult,
  type ClarifyRespondParams,
  type ClarifyRespondResult,
  type ClarifyServerRequestParams,
  type ClarifySettledPayload,
  type GatewayEventEnvelope,
  type LegacyApprovalRespondParams,
  type LiveSessionSnapshot,
  type PromptAttachment,
  type PromptSubmitResult,
  type RequestCancelPayload,
  type ServerRequest,
  type SessionHistoryResult,
  type SessionInterruptResult,
  type SessionLiveInfo,
  type SessionMutateResult,
  type SessionSteerResult,
  type TranscriptMessage,
} from '../hermes/rpc-types.js'
import type { HermesGatewayClient } from '../hermes/ws-client.js'
import { createHermesSessionPrefs } from '../prefs.js'
import { createHermesCapabilities } from './capabilities.js'
import { collectClientEnv, type ClientEnvDeps } from './client-env.js'
import { createHermesEventTranslator } from './event-translator.js'
import { createHermesTranscriptPager, insertStoredCompactions, translateHermesHistory } from './history-translator.js'
import { createHermesPermissionBridge } from './permissions.js'
import { createHermesQuestionBridge } from './questions.js'
import { positiveRowId, type LiveRewindPrompt } from './rewind.js'
import { loadCanonicalTranscript } from './stored-transcript.js'

const HERMES_BACKEND_ID = 'hermes'
const DETACH_TIMEOUT_MS = 3_000

type LiveSessionStatus = 'idle' | 'running' | 'requires-action' | 'disposed'

type EventListener = (batch: readonly AgentEvent[], meta: AgentEventMeta) => void

interface TrackedFollowup {
  readonly id: string
  readonly text: string
  readonly submittedText: string
  readonly hasImages: boolean
  readonly placement: 'followup'
  readonly admissionId?: string
  observedQueued?: boolean
}

export interface OpenHermesSessionOptions {
  /** Override gateway pool acquisition (used by offline tests). */
  readonly lease?: GatewayLease
  readonly poolOptions?: AcquireGatewayOptions
  readonly prefs?: BackendSessionPrefs
  readonly now?: () => number
  readonly requestIdGenerator?: () => string
  readonly env?: NodeJS.ProcessEnv
  readonly clientEnvDeps?: ClientEnvDeps
}

function safeLocale(host: BackendHost): BackendLocale {
  try {
    return host.locale() === 'zh' ? 'zh' : 'en'
  } catch {
    return 'en'
  }
}

function safeDebug(host: BackendHost, message: string): void {
  try {
    host.debug(message)
  } catch {
    // Host diagnostics are best effort.
  }
}

function safeWarn(host: BackendHost, message: string): void {
  try {
    host.warn(message)
  } catch {
    // Host warnings are best effort.
  }
}

function extractInputText(input: AgentInput): string {
  if (input.text !== '') return input.text
  if (!Array.isArray(input.blocks)) return ''
  return input.blocks
    .filter(block => block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text as string)
    .join('\n')
}

function buildCreateParams(
  client: HermesGatewayClient,
  cwd: string,
  host: BackendHost,
  requestIdGenerator: () => string,
  env: NodeJS.ProcessEnv,
  clientEnvDeps?: ClientEnvDeps,
): Record<string, unknown> {
  if (!client.isCanonical) {
    return {
      cwd,
      cwd_explicit: true,
      source: 'tui',
      close_on_disconnect: false,
    }
  }

  const contract = client.creationContract
  if (contract && !contract.sources.includes('tui')) {
    throw new Error('Hermes gateway does not advertise the "tui" session.create source policy.')
  }

  const allowed = contract ? new Set(contract.parameters) : undefined
  const params: Record<string, unknown> = {
    source: 'tui',
    request_id: requestIdGenerator(),
    cwd,
    cwd_explicit: true,
  }

  if (allowed?.has('close_on_disconnect')) {
    params.close_on_disconnect = false
  }
  if (allowed?.has('client')) {
    params.client = {
      name: 'dsh-tui-hermes',
      ...(host.appVersion ? { version: host.appVersion } : {}),
    }
  }
  if (allowed?.has('client_env')) {
    params.client_env = collectClientEnv(
      env,
      clientEnvDeps === undefined ? {} : { deps: clientEnvDeps },
    )
  }

  if (allowed) {
    for (const key of Object.keys(params)) {
      if (!allowed.has(key)) {
        delete params[key]
      }
    }
  }
  return params
}

function buildResumeParams(client: HermesGatewayClient, sessionId: string): Record<string, unknown> {
  if (client.isCanonical) {
    return {
      session_id: sessionId,
      display_projection: true,
    }
  }
  return {
    session_id: sessionId,
    close_on_disconnect: false,
  }
}

function formatResumeFailure(sessionId: string, error: unknown, locale: BackendLocale): Error {
  const detail = error instanceof Error ? error.message : String(error)
  if (isNotFoundError(error)) {
    const message = locale === 'zh'
      ? `找不到 Hermes 会话 "${sessionId}"（未新建替代会话）。`
      : `Hermes session "${sessionId}" was not found (no fresh session was created).`
    return new Error(message, { cause: error })
  }
  const message = locale === 'zh'
    ? `无法恢复 Hermes 会话 "${sessionId}"：${detail}`
    : `Failed to resume Hermes session "${sessionId}": ${detail}`
  return new Error(message, { cause: error })
}

function extractExecutionGeneration(snapshot: LiveSessionSnapshot): number | undefined {
  if (typeof snapshot.execution_generation === 'number' && Number.isFinite(snapshot.execution_generation)) {
    return snapshot.execution_generation
  }
  if (typeof snapshot.info?.execution_generation === 'number' && Number.isFinite(snapshot.info.execution_generation)) {
    return snapshot.info.execution_generation
  }
  return undefined
}

export async function openHermesSession(
  target: OpenTarget,
  host: BackendHost,
  options: OpenHermesSessionOptions = {},
): Promise<AgentSession> {
  const now = options.now ?? Date.now
  const genId = options.requestIdGenerator ?? randomUUID
  const lease = options.lease ?? acquireHermesGateway(host, options.poolOptions)
  const { client } = lease
  const prefs = options.prefs ?? createHermesSessionPrefs(host, now)

  const env = options.env ?? options.poolOptions?.env ?? process.env

  let snapshot: LiveSessionSnapshot
  try {
    await client.connect()
    if (target.kind === 'create') {
      const params = buildCreateParams(client, target.cwd, host, genId, env, options.clientEnvDeps)
      snapshot = await client.request<LiveSessionSnapshot>('session.create', params)
    } else {
      try {
        const params = buildResumeParams(client, target.sessionId)
        snapshot = await client.request<LiveSessionSnapshot>('session.resume', params)
      } catch (error) {
        throw formatResumeFailure(target.sessionId, error, safeLocale(host))
      }
    }
  } catch (error) {
    lease.release()
    throw error
  }

  const sessionId = typeof snapshot?.session_id === 'string' && snapshot.session_id.trim() !== ''
    ? snapshot.session_id
    : ''
  if (sessionId === '') {
    lease.release()
    throw new Error('Hermes gateway returned an empty session_id.')
  }

  const storedSessionId = (typeof snapshot.stored_session_id === 'string' && snapshot.stored_session_id !== '')
    ? snapshot.stored_session_id
    : (typeof snapshot.info?.stored_session_id === 'string' && snapshot.info.stored_session_id !== ''
        ? snapshot.info.stored_session_id
        : sessionId)

  const cwd = (typeof snapshot.info?.cwd === 'string' && snapshot.info.cwd !== '')
    ? snapshot.info.cwd
    : (target.kind === 'create' ? target.cwd : (target.cwd ?? host.cwd))

  let currentModel = typeof snapshot.info?.model === 'string' ? snapshot.info.model : ''
  let currentProvider = typeof snapshot.info?.provider === 'string' && snapshot.info.provider !== ''
    ? snapshot.info.provider
    : undefined
  let currentEffort = typeof snapshot.info?.reasoning_effort === 'string' && snapshot.info.reasoning_effort.trim() !== ''
    ? snapshot.info.reasoning_effort.trim()
    : undefined
  let currentTitle = typeof snapshot.info?.title === 'string' && snapshot.info.title !== ''
    ? snapshot.info.title
    : undefined
  const rawContextWindow = snapshot.info?.context_window ?? snapshot.info?.context_max
  let currentContextWindow = typeof rawContextWindow === 'number' && Number.isFinite(rawContextWindow) && rawContextWindow > 0
    ? rawContextWindow
    : undefined

  // Record launch preference marker for future `--resume` (best-effort, never fails open).
  try {
    prefs.setLastSession(storedSessionId)
    prefs.touch(storedSessionId)
  } catch (error) {
    safeDebug(host, `hermes: failed to persist session preference: ${error instanceof Error ? error.message : String(error)}`)
  }

  let subscriptionId: string | undefined = typeof snapshot.subscription_id === 'string' && snapshot.subscription_id !== ''
    ? snapshot.subscription_id
    : undefined
  let revision: number = typeof snapshot.revision === 'number' && Number.isFinite(snapshot.revision)
    ? snapshot.revision
    : 0
  let executionGeneration: number | undefined = extractExecutionGeneration(snapshot)
  let baseRunning = snapshot.running === true || snapshot.info?.running === true
  let status: LiveSessionStatus = baseRunning ? 'running' : 'idle'
  let disposing = false
  let disposePromise: Promise<void> | undefined
  let recoveryFlight: Promise<void> | null = null
  let flushingBacklog = false
  let historyLoad: Promise<readonly AgentEvent[]> | undefined
  let heldHistoryEvents: Array<{
    envelope: GatewayEventEnvelope
    skipReplayObserve: boolean
    bufferedDuringSubmission: boolean
  }> | undefined
  let anchorToRowId: ReadonlyMap<string, number> = new Map()
  let anchorToCount: ReadonlyMap<string, number> = new Map()

  const listeners = new Set<EventListener>()
  const backlog: Array<{ readonly events: readonly AgentEvent[]; readonly meta: AgentEventMeta }> = []
  const heldRecoveryEvents: GatewayEventEnvelope[] = []
  const trackedQueue = new Map<string, TrackedFollowup>()
  let submissionsInFlight = 0
  const heldSubmissionEvents: Array<{ envelope: GatewayEventEnvelope; skipReplayObserve: boolean }> = []

  const emit = (
    events: readonly AgentEvent[],
    wake: AgentEventMeta['wake'] = 'sync',
    replay = false,
  ): void => {
    if (events.length === 0) return
    if (!disposing && events.some(event => event.type === 'compaction.end' && event.contextReplaced === true)) {
      refreshRewindAfterCompaction()
    }
    const meta: AgentEventMeta = { replay, ...(wake === undefined ? {} : { wake }) }
    if (listeners.size === 0 || flushingBacklog) {
      backlog.push({ events, meta })
      return
    }
    for (const listener of [...listeners]) {
      try {
        listener(events, meta)
      } catch (error) {
        safeDebug(host, `hermes: subscriber threw: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  const updateStatus = (next: LiveSessionStatus, emitChange = true): void => {
    if (status === 'disposed' || status === next) return
    status = next
    if (emitChange) {
      emit([{ type: 'session.status', status }], 'sync')
    }
  }

  const syncDerivedStatus = (): void => {
    if (disposing || status === 'disposed') return
    if (permissions.hasPending() || questions.hasPending()) {
      updateStatus('requires-action')
    } else if (baseRunning || translator.isTurnOpen()) {
      updateStatus('running')
    } else {
      updateStatus('idle')
    }
  }

  const syncLocalInfoFields = (info: SessionLiveInfo | null | undefined): void => {
    if (info == null) return
    if (typeof info.model === 'string' && info.model.trim() !== '') currentModel = info.model
    if (typeof info.provider === 'string' && info.provider.trim() !== '') {
      currentProvider = info.provider
    } else if ('provider' in info && (info.provider === null || info.provider === '')) {
      currentProvider = undefined
    }
    if (typeof info.reasoning_effort === 'string' && info.reasoning_effort.trim() !== '') {
      currentEffort = info.reasoning_effort.trim()
    } else if ('reasoning_effort' in info && (info.reasoning_effort === null || info.reasoning_effort === '')) {
      currentEffort = undefined
    }
    if (typeof info.title === 'string' && info.title.trim() !== '') currentTitle = info.title
    const cap = info.context_window ?? info.context_max
    if (typeof cap === 'number' && Number.isFinite(cap) && cap > 0) currentContextWindow = cap
  }

  const translator = createHermesEventTranslator({
    sessionId,
    cwd,
    locale: () => safeLocale(host),
    debug: message => safeDebug(host, `hermes-event: ${message}`),
    now,
    ...(currentModel !== '' ? { initialModel: currentModel } : {}),
    ...(currentProvider !== undefined ? { initialProvider: currentProvider } : {}),
    ...(currentEffort !== undefined ? { initialEffort: currentEffort } : {}),
    ...(currentTitle !== undefined ? { initialTitle: currentTitle } : {}),
    ...(currentContextWindow !== undefined ? { initialContextWindow: currentContextWindow } : {}),
  })

  const transcriptPager = createHermesTranscriptPager([])
  let settledDelegationTasks: ReadonlySet<string> = new Set()
  const livePrompts = new Map<string, LiveRewindPrompt>()
  let initialRowId = 0
  let initialCount = snapshot.message_count ?? 0
  let restoredMessages: readonly TranscriptMessage[] | undefined
  // Positional anchors still refer to the history originally displayed by the host.
  let anchorMessages: readonly TranscriptMessage[] | undefined
  let compacted = false
  let rewindBaselineVersion = 0
  let liveBaselineReady = true
  let rewindBaselineRead: Promise<void> | undefined
  const trackingInitialHistory = () => rewindBaselineVersion === 0
    && submissionsInFlight === 0 && livePrompts.size === 0 && trackedQueue.size === 0

  const recordBaselineRows = (rows: readonly TranscriptMessage[]): void => {
    for (const row of rows) initialRowId = Math.max(initialRowId, positiveRowId(row) ?? 0)
  }

  const refreshRewindAfterCompaction = (): void => {
    compacted = true
    const version = ++rewindBaselineVersion
    livePrompts.clear()
    if (!client.isCanonical) return

    // The newest page establishes a boundary after the copied rows in the replacement segment.
    liveBaselineReady = false
    rewindBaselineRead = loadCanonicalTranscript(client, storedSessionId, () => disposing, () => true)
      .then(rows => {
        if (disposing || version !== rewindBaselineVersion) return
        initialRowId = 0
        recordBaselineRows(rows)
        initialCount = rows.filter(row => row.row_kind !== 'compaction').length
        liveBaselineReady = true
      })
      .catch(error => {
        if (disposing || version !== rewindBaselineVersion) return
        safeDebug(host, `hermes: rewind baseline refresh failed: ${error instanceof Error ? error.message : String(error)}`)
      })
      .finally(() => {
        if (version === rewindBaselineVersion) rewindBaselineRead = undefined
      })
  }

  const applyTranslatedHistory = (
    messages: readonly TranscriptMessage[],
    rawMessages?: readonly TranscriptMessage[],
  ): readonly AgentEvent[] => {
    const translated = translateHermesHistory(messages, { sessionId, cwd, now, rawMessages })
    anchorMessages = messages
    if (rewindBaselineVersion === 0) restoredMessages = messages
    if (trackingInitialHistory()) {
      initialCount = messages.filter(row => row.row_kind !== 'compaction').length
      recordBaselineRows(messages)
      if (rawMessages) recordBaselineRows(rawMessages)
    }
    anchorToRowId = translated.anchorToRowId
    anchorToCount = translated.anchorToCount
    translator.seedCounters(translated.maxSeq, translated.maxTurn)
    transcriptPager.replace(translated.events)
    settledDelegationTasks = translated.settledDelegationTasks
    return transcriptPager.initialSlice()
  }

  const snapshotDisplayMessages = Array.isArray(snapshot.display_messages) && snapshot.display_messages.length > 0
    ? snapshot.display_messages as readonly TranscriptMessage[]
    : undefined
  const snapshotRawMessages = Array.isArray(snapshot.messages) && snapshot.messages.length > 0
    ? snapshot.messages as readonly TranscriptMessage[]
    : undefined
  const initialSnapshotMessages = snapshotDisplayMessages ?? snapshotRawMessages
  if (snapshotDisplayMessages) {
    applyTranslatedHistory(snapshotDisplayMessages, snapshotRawMessages)
  } else if (snapshotRawMessages) {
    applyTranslatedHistory(snapshotRawMessages)
  }

  const replayTracker = createSessionReplayTracker()
  replayTracker.syncFromSnapshot(snapshot)
  replayTracker.seedEpoch(client.replayEpoch, client.authorityEpoch)

  const permissions = createHermesPermissionBridge({
    sessionId,
    storedSessionId,
    locale: () => safeLocale(host),
    debug: message => safeDebug(host, message),
    emit: (events, wake) => {
      emit(events, wake ?? 'sync')
      // Keep session status in sync whenever permission cards appear or settle.
      syncDerivedStatus()
    },
    respondCanonical: (params: CanonicalApprovalRespondParams) =>
      client.request<ApprovalRespondResult>('approval.respond', params as unknown as Record<string, unknown>),
    respondLegacy: (params: LegacyApprovalRespondParams) =>
      client.request<ApprovalRespondResult>('approval.respond', params as unknown as Record<string, unknown>),
    getExecutionGeneration: () => executionGeneration,
  })

  const questions = createHermesQuestionBridge({
    sessionId,
    storedSessionId,
    debug: message => safeDebug(host, message),
    emit: (events, wake) => {
      emit(events, wake ?? 'sync')
      syncDerivedStatus()
    },
    respondCanonical: (params: ClarifyRespondParams) =>
      client.request<ClarifyRespondResult>('clarify.respond', params as unknown as Record<string, unknown>),
    lockQuestion: (params: ClarifyLockParams) =>
      client.request<ClarifyLockResult>('clarify.lock', params as unknown as Record<string, unknown>),
    getExecutionGeneration: () => executionGeneration,
  })

  const currentPendingItems = (): PendingItem[] =>
    [...trackedQueue.values()].map(item => ({
      id: item.id,
      text: item.text,
      placement: item.placement,
    }))

  const adoptFences = (nextRevision: unknown, nextGeneration: unknown): void => {
    if (typeof nextRevision === 'number' && Number.isFinite(nextRevision) && nextRevision > revision) {
      revision = nextRevision
    }
    if (
      typeof nextGeneration === 'number'
      && Number.isFinite(nextGeneration)
      && nextGeneration > (executionGeneration ?? -1)
    ) {
      executionGeneration = nextGeneration
    }
  }

  const mutate = async (
    operation: string,
    payload: Record<string, unknown>,
    opts: { readonly withGeneration?: boolean } = {},
  ): Promise<SessionMutateResult> => {
    const send = async (): Promise<SessionMutateResult> => {
      const params: Record<string, unknown> = {
        session_id: sessionId,
        request_id: genId(),
        expected_revision: revision,
        operation,
        payload,
        ...(opts.withGeneration && executionGeneration !== undefined
          ? { expected_generation: executionGeneration }
          : {}),
      }
      const res = await client.request<SessionMutateResult>('session.mutate', params)
      adoptFences(res?.revision, res?.execution_generation)
      return res
    }

    try {
      return await send()
    } catch (error) {
      const fence = extractMutationFence(error)
      if (!fence || (fence.revision === undefined && fence.executionGeneration === undefined)) {
        throw error
      }
      adoptFences(fence.revision, fence.executionGeneration)
      return send()
    }
  }

  const caps = createHermesCapabilities({
    client,
    sessionId,
    storedSessionId,
    cwd,
    locale: () => safeLocale(host),
    debug: message => safeDebug(host, message),
    emit: (events, wake) => emit(events, wake ?? 'sync'),
    now,
    nextSeq: () => translator.nextSeq(),
    isDisposed: () => disposing || status === 'disposed',
    getModel: () => currentModel,
    setModel: (nextModel, nextProvider) => {
      currentModel = nextModel
      if (nextProvider !== undefined) currentProvider = nextProvider
      translator.syncLocalMetadata({
        model: nextModel,
        ...(nextProvider !== undefined ? { provider: nextProvider } : {}),
      })
    },
    getProvider: () => currentProvider,
    getEffort: () => currentEffort,
    setEffort: nextEffort => {
      currentEffort = nextEffort
      translator.syncLocalMetadata({ effort: nextEffort ?? null })
    },
    getTitle: () => currentTitle,
    setTitle: nextTitle => {
      currentTitle = nextTitle
      translator.syncLocalMetadata({ title: nextTitle })
    },
    getContextWindow: () => currentContextWindow,
    getRevision: () => revision,
    getExecutionGeneration: () => executionGeneration,
    getAnchorRowId: anchor => anchorToRowId.get(anchor),
    getAnchorCount: anchor => anchorToCount.get(anchor),
    getRewindHistory: () => ({
      livePrompts, initialRowId, initialCount, compacted, liveBaselineReady,
      ...(restoredMessages && { restoredMessages }), ...(anchorMessages && { anchorMessages }),
    }),
    getCurrentPendingItems: currentPendingItems,
    isDelegationSettledInHistory: taskId => settledDelegationTasks.has(taskId),
    mutate,
    getDiagnosticsInfo: () => ({
      ...(client.endpoint?.profile_id !== undefined ? { profileId: client.endpoint.profile_id } : {}),
      ...(client.endpoint?.instance_id !== undefined ? { instanceId: client.endpoint.instance_id } : {}),
      ...(client.replayEpoch !== undefined ? { replayEpoch: client.replayEpoch } : {}),
      ...(client.authorityEpoch !== undefined ? { authorityEpoch: client.authorityEpoch } : {}),
      reconnectCount: client.reconnectCount,
    }),
  })

  const emitClaimedFollowups = (claimedEntries: readonly TrackedFollowup[]): void => {
    if (claimedEntries.length === 0) return
    const events: AgentEvent[] = []
    for (const entry of claimedEntries) {
      livePrompts.set(`user-${entry.id}`, { text: entry.submittedText.trim(), hasImages: entry.hasImages })
      events.push({
        type: 'user.message',
        id: entry.id,
        anchor: `user-${entry.id}`,
        seq: translator.nextSeq(),
        time: now(),
        source: 'user',
        text: entry.text,
        blocks: [{ type: 'text', text: entry.text }],
      })
    }
    events.push({
      type: 'pending.changed',
      items: currentPendingItems(),
      claimed: claimedEntries.map(entry => entry.id),
    })
    emit(events, 'sync')
  }

  const reconcileTrackedQueue = (
    pending: readonly CanonicalPendingAdmission[] | null | undefined,
    bufferedDuringSubmission = false,
  ): void => {
    if (!Array.isArray(pending) || trackedQueue.size === 0) return
    const claimedEntries: TrackedFollowup[] = []
    for (const [id, entry] of trackedQueue) {
      const row = pending.find(row => row.input_id === id
        || (entry.admissionId !== undefined && row.admission_id === entry.admissionId))
      if (row?.status === 'queued' || (row?.status === 'started' && row.steering === true)) {
        entry.observedQueued = true
        continue
      }
      const started = row?.status === 'started' && row.steering !== true
      // Buffered snapshots may predate this admission. Fresh snapshots (including
      // recovery) are authoritative even if its queued/start events were missed.
      if (!started && client.isCanonical && bufferedDuringSubmission && !entry.observedQueued) continue
      trackedQueue.delete(id)
      claimedEntries.push(entry)
    }
    emitClaimedFollowups(claimedEntries)
  }

  const claimFollowupOnTurnStart = (admissionId: string | undefined): void => {
    if (trackedQueue.size === 0) return
    if (typeof admissionId === 'string' && admissionId !== '') {
      for (const [id, entry] of trackedQueue) {
        if (entry.admissionId === admissionId) {
          trackedQueue.delete(id)
          emitClaimedFollowups([entry])
          return
        }
      }
    }
    if (!client.isCanonical) {
      const oldest = trackedQueue.values().next().value
      if (!oldest) return
      trackedQueue.delete(oldest.id)
      emitClaimedFollowups([oldest])
    }
  }

  const matchesSession = (eventSessionId: string | undefined): boolean => {
    if (eventSessionId === undefined || eventSessionId === '') return true
    return eventSessionId === sessionId || eventSessionId === storedSessionId
  }

  const processEvent = (
    envelope: GatewayEventEnvelope,
    skipReplayObserve: boolean,
    bufferedDuringSubmission = false,
  ): void => {
    if (disposing) return
    if (!matchesSession(envelope.session_id)) return
    if (heldHistoryEvents) {
      heldHistoryEvents.push({
        envelope,
        skipReplayObserve,
        bufferedDuringSubmission: bufferedDuringSubmission || submissionsInFlight > 0,
      })
      return
    }
    if (submissionsInFlight > 0) {
      heldSubmissionEvents.push({ envelope, skipReplayObserve })
      return
    }

    if (typeof envelope.execution_generation === 'number' && Number.isFinite(envelope.execution_generation)) {
      executionGeneration = envelope.execution_generation
    }

    if (!skipReplayObserve) {
      const verdict = replayTracker.observe(envelope)
      if (verdict.duplicate) return
      if (verdict.gapDetected || verdict.epochChanged) {
        void runRecovery(verdict.gapDetected ? 'replay_gap' : 'epoch_changed')
        return
      }
    }

    const payload = (envelope.payload && typeof envelope.payload === 'object'
      ? envelope.payload
      : {}) as Record<string, unknown>

    switch (envelope.type) {
      case 'gateway.ready':
        return
      case 'approval.request':
        permissions.handleCanonicalRequest(payload as unknown as CanonicalApprovalPrompt)
        return
      case 'approval.settled':
        permissions.handleApprovalSettled(payload as unknown as ApprovalSettledPayload)
        return
      case 'approval.cancelled':
        permissions.handleApprovalCancelled(payload as unknown as ApprovalCancelledPayload)
        return
      case 'clarify.request':
        questions.handleCanonicalRequest(payload as unknown as CanonicalClarifyPrompt)
        return
      case 'clarify.settled':
        questions.handleClarifySettled(payload as unknown as ClarifySettledPayload)
        return
      case 'request.cancel':
        permissions.handleRequestCancel(payload as unknown as RequestCancelPayload)
        questions.handleRequestCancel(payload as unknown as RequestCancelPayload)
        return
      case 'btw.complete':
        caps.handleBtwComplete(payload)
        return
      case 'skills.changed':
        void caps.handleSkillsChanged()
        return
      case 'subagent.spawn_requested':
      case 'subagent.start':
      case 'subagent.progress':
      case 'subagent.thinking':
      case 'subagent.tool':
      case 'subagent.complete':
        caps.handleSubagentEvent(envelope.type, payload)
        return
      case 'session.updated': {
        const receipt = payload as SessionMutateResult
        adoptFences(receipt.revision, receipt.execution_generation)
        if (typeof receipt.model === 'string' && receipt.model.trim() !== '' && receipt.model !== currentModel) {
          currentModel = receipt.model
          if (typeof receipt.provider === 'string' && receipt.provider.trim() !== '') {
            currentProvider = receipt.provider
          }
          translator.syncLocalMetadata({
            model: currentModel,
            ...(currentProvider !== undefined ? { provider: currentProvider } : {}),
          })
          emit([{
            type: 'model.changed',
            model: currentModel,
            ...(currentProvider !== undefined ? { provider: currentProvider } : {}),
            source: 'settings',
          }], 'sync')
        }
        if (receipt.effort !== undefined) {
          const nextEffort = typeof receipt.effort === 'string' && receipt.effort.trim() !== ''
            ? receipt.effort.trim()
            : undefined
          if (nextEffort !== currentEffort) {
            currentEffort = nextEffort
            translator.syncLocalMetadata({ effort: nextEffort ?? null })
            emit([{ type: 'effort.changed', effort: nextEffort ?? null }], 'sync')
          }
        }
        if (typeof receipt.title === 'string' && receipt.title.trim() !== '' && receipt.title !== currentTitle) {
          currentTitle = receipt.title
          translator.syncLocalMetadata({ title: currentTitle })
          emit([{ type: 'session.title', title: currentTitle, source: 'user' }], 'sync')
        }
        return
      }
      case 'session.info': {
        const info = payload as SessionLiveInfo
        if (typeof info.execution_generation === 'number' && Number.isFinite(info.execution_generation)) {
          executionGeneration = info.execution_generation
        }
        if (typeof info.running === 'boolean') {
          baseRunning = info.running
        }
        syncLocalInfoFields(info)
        reconcileTrackedQueue(info.pending_submissions ?? info.pending, bufferedDuringSubmission)
        break
      }
      case 'message.start':
        baseRunning = true
        if (!translator.isTurnOpen()) {
          claimFollowupOnTurnStart(envelope.admission_id)
        }
        break
      case 'message.complete':
        baseRunning = false
        break
      default:
        break
    }

    const translated = translator.translate(envelope)
    if (translated.events.length > 0) {
      // Reflect translator's session.status without letting it override requires-action while prompts are pending.
      const filtered = translated.events.map(ev => {
        if (ev.type === 'session.status') {
          if (ev.status === 'running') baseRunning = true
          else if (ev.status === 'idle') baseRunning = false
          const effective: LiveSessionStatus = (permissions.hasPending() || questions.hasPending())
            ? 'requires-action'
            : ev.status
          status = effective
          return effective === ev.status ? ev : { ...ev, status: effective }
        }
        return ev
      })
      emit(filtered, translated.wake)
    }
  }

  const reconcileApprovals = async (): Promise<void> => {
    if (disposing || !client.connected) return
    try {
      const res = await client.request<ApprovalPendingResult>('approval.pending', { session_id: sessionId })
      if (disposing) return
      if (res && Array.isArray(res.approvals)) {
        permissions.reconcilePending(res.approvals)
      }
    } catch (error) {
      safeDebug(host, `hermes: approval.pending reconciliation skipped: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const resnapshotSession = async (reason: string): Promise<void> => {
    if (disposing || !client.connected) return
    safeDebug(host, `hermes: resnapshotting session ${sessionId} (${reason})`)
    try {
      const fresh = await client.request<LiveSessionSnapshot>(
        'session.resume',
        buildResumeParams(client, sessionId),
      )
      if (disposing) return
      rewindBaselineVersion += 1
      rewindBaselineRead = undefined
      livePrompts.clear()
      const rawMessages = Array.isArray(fresh.messages) ? fresh.messages : undefined
      const displayMessages = Array.isArray(fresh.display_messages) ? fresh.display_messages : undefined
      restoredMessages = displayMessages?.length ? displayMessages : rawMessages ?? displayMessages
      initialRowId = 0
      if (restoredMessages) recordBaselineRows(restoredMessages)
      if (rawMessages && rawMessages !== restoredMessages) recordBaselineRows(rawMessages)
      initialCount = restoredMessages?.filter(row => row.row_kind !== 'compaction').length ?? fresh.message_count ?? 0
      liveBaselineReady = restoredMessages !== undefined || fresh.message_count === 0
      anchorMessages ??= []
      if (typeof fresh.subscription_id === 'string' && fresh.subscription_id !== '') {
        subscriptionId = fresh.subscription_id
      }
      const nextGen = extractExecutionGeneration(fresh)
      if (nextGen !== undefined) {
        executionGeneration = nextGen
      }
      if (typeof fresh.revision === 'number' && Number.isFinite(fresh.revision)) {
        revision = fresh.revision
      }
      replayTracker.syncFromSnapshot(fresh, {
        ...(client.replayEpoch !== undefined ? { replayEpoch: client.replayEpoch } : {}),
        ...(client.authorityEpoch !== undefined ? { authorityEpoch: client.authorityEpoch } : {}),
      })
      baseRunning = fresh.running === true || fresh.info?.running === true
      syncLocalInfoFields(fresh.info)

      const infoEvents = translator.syncInfo(fresh.info)
      if (infoEvents.length > 0) emit(infoEvents, 'sync')

      if (!baseRunning) {
        const closedEvents = translator.forceCloseTurn({ kind: 'completed' })
        if (closedEvents.length > 0) emit(closedEvents, 'sync')
      }

      permissions.hydrateSnapshot(fresh)
      questions.hydrateSnapshot(fresh)
      for (const openReq of fresh.open_requests ?? []) {
        if (openReq.method === 'approval' || openReq.method === 'clarify') {
          client.deliverSyntheticRequest(openReq, true)
        }
      }
      reconcileTrackedQueue(fresh.pending ?? fresh.info?.pending_submissions)
      await reconcileApprovals()
      await caps.hydrateSubagents().catch(error => {
        safeDebug(host, `hermes: subagent.list skipped: ${error instanceof Error ? error.message : String(error)}`)
      })
      syncDerivedStatus()
    } catch (error) {
      if (disposing) return
      safeDebug(host, `hermes: resnapshot failed: ${error instanceof Error ? error.message : String(error)}`)
      const closed = translator.forceCloseTurn({
        kind: 'error',
        message: error instanceof Error ? error.message : String(error),
      })
      if (closed.length > 0) emit(closed, 'sync')
      baseRunning = false
      syncDerivedStatus()
    }
  }

  const runRecovery = (trigger: string): Promise<void> => {
    if (disposing) return Promise.resolve()
    if (recoveryFlight !== null) return recoveryFlight

    const flight = (async () => {
      if (trigger === 'replay_gap' || trigger === 'epoch_changed') {
        await resnapshotSession(trigger)
        return
      }
      const outcome = await replayTracker.recover(client, sessionId)
      if (disposing) return
      if (outcome.kind === 'resnapshot') {
        await resnapshotSession(outcome.reason)
        return
      }
      for (const ev of outcome.events) {
        processEvent(ev, true)
      }
      for (const openReq of outcome.openRequests) {
        client.deliverSyntheticRequest(openReq, true)
      }
      if (questions.hasPending()) {
        await resnapshotSession('reconcile_questions')
        return
      }
      await reconcileApprovals()
      await caps.hydrateSubagents().catch(error => {
        safeDebug(host, `hermes: subagent.list skipped: ${error instanceof Error ? error.message : String(error)}`)
      })
      syncDerivedStatus()
    })()

    recoveryFlight = flight
    return flight.finally(() => {
      if (recoveryFlight === flight) {
        recoveryFlight = null
        if (!disposing && heldRecoveryEvents.length > 0) {
          const held = heldRecoveryEvents.splice(0)
          for (const ev of held) {
            processEvent(ev, false)
          }
        }
      }
    })
  }

  const offEvent = client.onEvent(envelope => {
    if (disposing) return
    if (recoveryFlight !== null) {
      if (matchesSession(envelope.session_id) && envelope.type !== 'gateway.ready') {
        heldRecoveryEvents.push(envelope)
      }
      return
    }
    processEvent(envelope, false)
  })

  const offRequest = client.onRequest(request => {
    if (disposing) return false
    if (request.method === 'approval') {
      return permissions.handleServerRequest(request as ServerRequest<'approval', ApprovalRequestParams>)
    }
    if (request.method === 'clarify') {
      return questions.handleServerRequest(request as ServerRequest<'clarify', ClarifyServerRequestParams>)
    }
    return false
  })

  const offReconnected = client.onReconnected(() => {
    if (disposing) return
    void runRecovery('reconnected')
  })

  const offDisconnected = client.onDisconnected(({ permanent, error }) => {
    if (disposing) return
    if (permanent) {
      const closed = translator.forceCloseTurn({ kind: 'error', message: error.message })
      if (closed.length > 0) emit(closed, 'sync')
      if (trackedQueue.size > 0) {
        const dropped = [...trackedQueue.keys()]
        trackedQueue.clear()
        emit([{ type: 'pending.changed', items: [], dropped }], 'sync')
      }
      permissions.withdrawAll()
      questions.withdrawAll()
      caps.dispose()
      baseRunning = false
      syncDerivedStatus()
      const locale = safeLocale(host)
      const notice = locale === 'zh'
        ? `Hermes Gateway 连接已永久断开：${error.message}`
        : `Hermes gateway connection lost permanently: ${error.message}`
      safeWarn(host, notice)
      emit([{ type: 'notice', level: 'error', text: notice }], 'sync')
    }
  })

  // Emit initial session.ready and hydrate any parked prompts from snapshot.
  emit([{
    type: 'session.ready',
    sessionId: storedSessionId,
    cwd,
    model: currentModel,
    ...(currentProvider !== undefined ? { provider: currentProvider } : {}),
    ...(currentEffort !== undefined ? { effort: currentEffort } : {}),
    ...(currentTitle !== undefined ? { title: currentTitle } : {}),
    ...(currentContextWindow !== undefined ? { contextWindow: currentContextWindow } : {}),
  }], 'sync')

  permissions.hydrateSnapshot(snapshot)
  questions.hydrateSnapshot(snapshot)
  for (const openReq of snapshot.open_requests ?? []) {
    if (openReq.method === 'approval' || openReq.method === 'clarify') {
      client.deliverSyntheticRequest(openReq, true)
    }
  }
  syncDerivedStatus()

  if (target.kind === 'resume') {
    void caps.hydrateSubagents().catch(error => {
      safeDebug(host, `hermes: initial subagent.list skipped: ${error instanceof Error ? error.message : String(error)}`)
    })
  }

  // WebSocket dispatch can deliver admission/turn events before the RPC's
  // promise continuation runs. Register the input before translating those events.
  // client.request bounds the hold with its RPC timeout (120s by default);
  // rejection and timeout both release the events through finally.
  const withSubmissionEvents = async <T>(submit: () => Promise<T>): Promise<T> => {
    submissionsInFlight += 1
    try {
      return await submit()
    } finally {
      submissionsInFlight -= 1
      while (submissionsInFlight === 0 && heldSubmissionEvents.length > 0) {
        const held = heldSubmissionEvents.shift()!
        if (disposing) {
          heldSubmissionEvents.length = 0
          break
        }
        if (recoveryFlight !== null && !held.skipReplayObserve) {
          if (matchesSession(held.envelope.session_id) && held.envelope.type !== 'gateway.ready') {
            heldRecoveryEvents.push(held.envelope)
          }
          continue
        }
        try {
          processEvent(held.envelope, held.skipReplayObserve, true)
        } catch (error) {
          safeDebug(host, `hermes: buffered event failed (${held.envelope.type}): ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }
  }

  const buildInterruptParams = (): Record<string, unknown> => ({
    session_id: sessionId,
    ...(client.isCanonical && executionGeneration !== undefined ? { execution_generation: executionGeneration } : {}),
  })

  const buildSubmitParams = (
    input: AgentInput,
    text: string,
    queued: boolean,
    attachments?: readonly PromptAttachment[],
  ): Record<string, unknown> => ({
    session_id: sessionId,
    text,
    ...(client.isCanonical ? { input_id: input.clientMessageId } : {}),
    ...(queued ? { queued: true } : {}),
    ...(client.isCanonical && attachments && attachments.length > 0 ? { attachments } : {}),
  })

  const emitUserMessage = (input: AgentInput, text: string): void => {
    livePrompts.set(`user-${input.clientMessageId}`, { text: text.trim(), hasImages: Boolean(input.images?.length) })
    emit([
      {
        type: 'user.message',
        id: input.clientMessageId,
        anchor: `user-${input.clientMessageId}`,
        seq: translator.nextSeq(),
        time: now(),
        source: 'user',
        text: input.text || text,
        blocks: input.blocks && input.blocks.length > 0 ? input.blocks : [{ type: 'text', text: input.text || text }],
        ...(input.images && input.images.length > 0 ? { images: input.images } : {}),
      },
      {
        type: 'pending.changed',
        items: currentPendingItems(),
        claimed: [input.clientMessageId],
      },
    ], 'sync')
  }

  const capabilities: SessionCapabilities = {
    permissions: permissions.capability,
    questions: questions.capability,
    models: caps.capability.models,
    effort: caps.capability.effort,
    compact: caps.capability.compact,
    fork: caps.capability.fork,
    rewind: caps.capability.rewind,
    subagents: caps.capability.subagents,
    transcript: transcriptPager.capability,
    mcp: caps.capability.mcp,
    sideQuery: caps.capability.sideQuery,
    rename: caps.capability.rename,
    images: caps.capability.images,
    commands: caps.capability.commands,
    context: caps.capability.context,
    diagnostics: caps.capability.diagnostics,
    native: {},
  }

  const hasInitialHistory = target.kind === 'resume'
    || initialSnapshotMessages !== undefined
    || (typeof snapshot.message_count === 'number' && snapshot.message_count > 0)

  async function loadHistory(): Promise<readonly AgentEvent[]> {
    let messages = initialSnapshotMessages
    if (!hasInitialHistory) return []

    if (!snapshotDisplayMessages) {
      try {
        const result = await client.request<SessionHistoryResult>('session.history', { session_id: sessionId })
        if (Array.isArray(result?.messages) && result.messages.length > 0) messages = result.messages
      } catch (error) {
        safeDebug(host, `hermes: session.history fallback to snapshot: ${error instanceof Error ? error.message : String(error)}`)
      }
    }

    if (client.isCanonical && target.kind === 'resume' && !disposing) {
      try {
        const stored = await loadCanonicalTranscript(client, storedSessionId, () => disposing)
        if (disposing) return []
        if (trackingInitialHistory()) recordBaselineRows(stored)
        messages = messages === undefined ? stored : insertStoredCompactions(messages, stored)
      } catch (error) {
        if (!isMethodNotFoundError(error)) {
          safeDebug(host, `hermes: session.transcript fallback to resume history: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }

    if (disposing) return []
    return messages !== undefined && messages !== initialSnapshotMessages
      ? applyTranslatedHistory(messages, snapshotRawMessages)
      : transcriptPager.initialSlice()
  }

  const session: AgentSession = {
    ref: { backendId: HERMES_BACKEND_ID, sessionId: storedSessionId },
    cwd,
    get status(): AgentSessionStatus {
      return status
    },
    capabilities,

    history(): Promise<readonly AgentEvent[]> {
      if (disposing || status === 'disposed') return Promise.resolve([])
      if (historyLoad === undefined) {
        const needsAsyncHistory = hasInitialHistory
          && (!snapshotDisplayMessages || (client.isCanonical && target.kind === 'resume'))
        if (needsAsyncHistory) heldHistoryEvents = []
        const load = loadHistory()
        historyLoad = load
        const drainHeldHistory = (): void => {
          const held = heldHistoryEvents
          heldHistoryEvents = undefined
          if (disposing || !held || held.length === 0) return
          for (const { envelope, skipReplayObserve, bufferedDuringSubmission } of held) {
            if (recoveryFlight !== null && !skipReplayObserve) {
              if (matchesSession(envelope.session_id) && envelope.type !== 'gateway.ready') {
                heldRecoveryEvents.push(envelope)
              }
              continue
            }
            try {
              processEvent(envelope, skipReplayObserve, bufferedDuringSubmission)
            } catch (error) {
              safeDebug(host, `hermes: event buffered during history failed (${envelope.type}): ${error instanceof Error ? error.message : String(error)}`)
            }
          }
        }
        void load.then(
          () => { queueMicrotask(drainHeldHistory) },
          () => { queueMicrotask(drainHeldHistory) },
        )
      }
      return historyLoad
    },

    subscribe(listener: EventListener): () => void {
      if (disposing) return () => undefined
      let active = true
      if (listeners.size === 0 && backlog.length > 0 && !flushingBacklog) {
        flushingBacklog = true
        queueMicrotask(() => {
          flushingBacklog = false
          if (!active || disposing) return
          listeners.add(listener)
          while (backlog.length > 0) {
            const batch = backlog.splice(0)
            for (const item of batch) {
              if (!active || disposing || !listeners.has(listener)) return
              try {
                listener(item.events, item.meta)
              } catch (error) {
                safeDebug(host, `hermes: backlog subscriber threw: ${error instanceof Error ? error.message : String(error)}`)
              }
            }
          }
        })
      } else {
        listeners.add(listener)
      }
      return () => {
        active = false
        listeners.delete(listener)
      }
    },

    async submit(
      rawInput: AgentInput,
      placement: SubmitPlacement,
    ): Promise<{ readonly accepted: boolean; readonly reason?: string; readonly dropped?: boolean }> {
      if (disposing || status === 'disposed') {
        throw new Error('Hermes session is disposed')
      }
      if (client.isPermanentlyFailed) {
        throw new Error('Hermes gateway connection is permanently unavailable')
      }

      const messageId = typeof rawInput.clientMessageId === 'string' && rawInput.clientMessageId.trim() !== ''
        ? rawInput.clientMessageId
        : genId()
      const input: AgentInput = rawInput.clientMessageId === messageId
        ? rawInput
        : { ...rawInput, clientMessageId: messageId }

      const text = extractInputText(input)
      const hasImages = Array.isArray(input.images) && input.images.length > 0

      if (placement === 'steer' && hasImages) {
        return {
          accepted: false,
          dropped: true,
          reason: 'Hermes steer does not support image attachments',
        }
      }

      let effectiveText = text
      if (!hasImages && placement !== 'steer') {
        const slash = await caps.tryDispatchSlashCommand(input, text)
        if (slash.handled) {
          return slash.result
        }
        if (slash.rewrittenText !== undefined) {
          effectiveText = slash.rewrittenText
        }
      }

      const attachments = hasImages
        ? await caps.uploadInputImages(input.images)
        : undefined

      // Keep new admissions outside the history boundary read for compaction.
      while (rewindBaselineRead) await rewindBaselineRead
      if (disposing) return { accepted: false, dropped: true, reason: 'Session disposed' }

      switch (placement) {
        case 'turn': {
          return withSubmissionEvents(async () => {
            const result = await client.request<PromptSubmitResult>(
              'prompt.submit',
              buildSubmitParams(input, effectiveText, false, attachments),
            )
            if (typeof result?.execution_generation === 'number' && Number.isFinite(result.execution_generation)) {
              executionGeneration = result.execution_generation
            }
            if (result?.status === 'rejected') {
              return { accepted: false, dropped: true, reason: 'Prompt was rejected by Hermes gateway' }
            }
            emitUserMessage(input, effectiveText)
            return { accepted: true }
          })
        }

        case 'steer': {
          if (client.isCanonical && executionGeneration === undefined) {
            return {
              accepted: false,
              dropped: true,
              reason: 'No active Hermes turn generation is available to steer',
            }
          }
          const steerParams: Record<string, unknown> = {
            session_id: sessionId,
            text: effectiveText,
            ...(client.isCanonical && executionGeneration !== undefined
              ? { execution_generation: executionGeneration }
              : {}),
          }
          return withSubmissionEvents(async () => {
            let result: SessionSteerResult
            try {
              result = await client.request<SessionSteerResult>('session.steer', steerParams)
            } catch (error) {
              if (isUndeliveredCorrectionRefusal(error)) {
                return {
                  accepted: false,
                  dropped: true,
                  reason: error instanceof Error ? error.message : String(error),
                }
              }
              throw error
            }
            if (typeof result?.execution_generation === 'number' && Number.isFinite(result.execution_generation)) {
              executionGeneration = result.execution_generation
            }
            if (result?.status === 'rejected') {
              // Canonical `session.steer` guarantees non-delivery ONLY when `delivered === false`.
              const guaranteedUndelivered = result.delivered === false
                || (!client.isCanonical && result.delivered === undefined)
              return {
                accepted: false,
                ...(guaranteedUndelivered ? { dropped: true } : {}),
                reason: 'Hermes rejected steer for the current turn',
              }
            }
            emitUserMessage(input, effectiveText)
            return { accepted: true }
          })
        }

        case 'followup': {
          return withSubmissionEvents(async () => {
            const result = await client.request<PromptSubmitResult>(
              'prompt.submit',
              buildSubmitParams(input, effectiveText, true, attachments),
            )
            if (typeof result?.execution_generation === 'number' && Number.isFinite(result.execution_generation)) {
              executionGeneration = result.execution_generation
            }
            if (result?.status === 'rejected') {
              return { accepted: false, dropped: true, reason: 'Queued follow-up was rejected by Hermes gateway' }
            }
            // If the prior turn finished just before submit arrived, Hermes starts the turn immediately.
            if (result?.status === 'started' || result?.status === 'streaming') {
              emitUserMessage(input, effectiveText)
              return { accepted: true }
            }
            trackedQueue.set(input.clientMessageId, {
              id: input.clientMessageId,
              text: input.text || effectiveText,
              submittedText: effectiveText,
              hasImages,
              placement: 'followup',
              ...(typeof result?.admission_id === 'string' && result.admission_id !== ''
                ? { admissionId: result.admission_id }
                : {}),
            })
            emit([{ type: 'pending.changed', items: currentPendingItems() }], 'sync')
            return { accepted: true }
          })
        }

        case 'now': {
          try {
            await client.request<SessionInterruptResult>('session.interrupt', buildInterruptParams())
          } catch (error) {
            safeDebug(host, `hermes: pre-submit interrupt skipped: ${error instanceof Error ? error.message : String(error)}`)
          }
          return withSubmissionEvents(async () => {
            const result = await client.request<PromptSubmitResult>(
              'prompt.submit',
              buildSubmitParams(input, effectiveText, false, attachments),
            )
            if (typeof result?.execution_generation === 'number' && Number.isFinite(result.execution_generation)) {
              executionGeneration = result.execution_generation
            }
            if (result?.status === 'rejected') {
              return { accepted: false, dropped: true, reason: 'Immediate prompt was rejected by Hermes gateway' }
            }
            emitUserMessage(input, effectiveText)
            return { accepted: true }
          })
        }
      }
    },

    async cancel(cause: CancelCause): Promise<CancelReceipt> {
      if (disposing || status === 'disposed') {
        return { stillQueued: [], outcome: 'unknown' }
      }
      if (cause === 'switch' || cause === 'dispose') {
        permissions.withdrawAll()
        questions.withdrawAll()
      }
      const trackedIds = [...trackedQueue.keys()]
      try {
        await client.request<SessionInterruptResult>('session.interrupt', buildInterruptParams())
      } catch (error) {
        safeDebug(host, `hermes: session.interrupt failed: ${error instanceof Error ? error.message : String(error)}`)
        return { stillQueued: trackedIds, outcome: 'failed' }
      }
      if (trackedIds.length === 0) {
        return { stillQueued: [], outcome: 'confirmed' }
      }
      // Honest receipt: Hermes session.interrupt does not return a confirmed
      // withdrawn-queue snapshot, so non-empty tracked queues report `unknown`.
      return { stillQueued: trackedIds, outcome: 'unknown' }
    },

    dispose(): Promise<void> {
      if (disposePromise !== undefined) return disposePromise
      disposePromise = (async () => {
        disposing = true
        offEvent()
        offRequest()
        offReconnected()
        offDisconnected()
        permissions.withdrawAll()
        questions.withdrawAll()
        caps.dispose()
        trackedQueue.clear()

        // Canonical viewer detach (omit `end_reason` -> keeps live session open for other clients).
        // Hard invariant: NEVER call `session.close`.
        if (client.isCanonical && subscriptionId !== undefined && client.connected) {
          try {
            await client.request(
              'session.detach',
              { session_id: sessionId, subscription_id: subscriptionId },
              { timeoutMs: DETACH_TIMEOUT_MS },
            )
          } catch (error) {
            safeDebug(host, `hermes: session.detach skipped: ${error instanceof Error ? error.message : String(error)}`)
          }
        }

        lease.release()
        status = 'disposed'
        emit([{ type: 'session.status', status: 'disposed' }], 'none')
        listeners.clear()
        backlog.length = 0
        heldHistoryEvents = undefined
        heldRecoveryEvents.length = 0
        heldSubmissionEvents.length = 0
      })()
      return disposePromise
    },
  }

  return session
}
