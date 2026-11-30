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
  isNotFoundError,
  isUndeliveredCorrectionRefusal,
  type ApprovalCancelledPayload,
  type ApprovalPendingResult,
  type ApprovalRequestParams,
  type ApprovalRespondResult,
  type ApprovalSettledPayload,
  type CanonicalApprovalPrompt,
  type CanonicalApprovalRespondParams,
  type CanonicalPendingAdmission,
  type GatewayEventEnvelope,
  type LegacyApprovalRespondParams,
  type LiveSessionSnapshot,
  type PromptSubmitResult,
  type RequestCancelPayload,
  type ServerRequest,
  type SessionInterruptResult,
  type SessionLiveInfo,
  type SessionSteerResult,
} from '../hermes/rpc-types.js'
import type { HermesGatewayClient } from '../hermes/ws-client.js'
import { createHermesSessionPrefs } from '../prefs.js'
import { createHermesEventTranslator } from './event-translator.js'
import { createHermesPermissionBridge } from './permissions.js'

const HERMES_BACKEND_ID = 'hermes'
const DETACH_TIMEOUT_MS = 3_000

type LiveSessionStatus = 'idle' | 'running' | 'requires-action' | 'disposed'

type EventListener = (batch: readonly AgentEvent[], meta: AgentEventMeta) => void

interface TrackedFollowup {
  readonly id: string
  readonly text: string
  readonly placement: 'followup'
  readonly admissionId?: string
}

export interface OpenHermesSessionOptions {
  /** Override gateway pool acquisition (used by offline tests). */
  readonly lease?: GatewayLease
  readonly poolOptions?: AcquireGatewayOptions
  readonly prefs?: BackendSessionPrefs
  readonly now?: () => number
  readonly requestIdGenerator?: () => string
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

  let snapshot: LiveSessionSnapshot
  try {
    await client.connect()
    if (target.kind === 'create') {
      const params = buildCreateParams(client, target.cwd, host, genId)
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

  const model = typeof snapshot.info?.model === 'string' ? snapshot.info.model : ''
  const provider = typeof snapshot.info?.provider === 'string' && snapshot.info.provider !== ''
    ? snapshot.info.provider
    : undefined
  const title = typeof snapshot.info?.title === 'string' && snapshot.info.title !== ''
    ? snapshot.info.title
    : undefined
  const rawContextWindow = snapshot.info?.context_window ?? snapshot.info?.context_max
  const contextWindow = typeof rawContextWindow === 'number' && Number.isFinite(rawContextWindow) && rawContextWindow > 0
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
  let executionGeneration: number | undefined = extractExecutionGeneration(snapshot)
  let baseRunning = snapshot.running === true || snapshot.info?.running === true
  let status: LiveSessionStatus = baseRunning ? 'running' : 'idle'
  let disposing = false
  let disposePromise: Promise<void> | undefined
  let recoveryFlight: Promise<void> | null = null
  let flushingBacklog = false

  const listeners = new Set<EventListener>()
  const backlog: Array<{ readonly events: readonly AgentEvent[]; readonly meta: AgentEventMeta }> = []
  const heldRecoveryEvents: GatewayEventEnvelope[] = []
  const trackedQueue = new Map<string, TrackedFollowup>()

  const emit = (
    events: readonly AgentEvent[],
    wake: AgentEventMeta['wake'] = 'sync',
    replay = false,
  ): void => {
    if (events.length === 0) return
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
    if (permissions.hasPending()) {
      updateStatus('requires-action')
    } else if (baseRunning || translator.isTurnOpen()) {
      updateStatus('running')
    } else {
      updateStatus('idle')
    }
  }

  const translator = createHermesEventTranslator({
    sessionId,
    locale: () => safeLocale(host),
    debug: message => safeDebug(host, `hermes-event: ${message}`),
    now,
    ...(model !== '' ? { initialModel: model } : {}),
    ...(title !== undefined ? { initialTitle: title } : {}),
    ...(contextWindow !== undefined ? { initialContextWindow: contextWindow } : {}),
  })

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

  const currentPendingItems = (): PendingItem[] =>
    [...trackedQueue.values()].map(item => ({
      id: item.id,
      text: item.text,
      placement: item.placement,
    }))

  const emitClaimedFollowups = (claimedEntries: readonly TrackedFollowup[]): void => {
    if (claimedEntries.length === 0) return
    const events: AgentEvent[] = []
    for (const entry of claimedEntries) {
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

  const reconcileTrackedQueue = (pending: readonly CanonicalPendingAdmission[] | null | undefined): void => {
    if (!Array.isArray(pending) || trackedQueue.size === 0) return
    const stillQueuedInputIds = new Set<string>()
    const stillQueuedAdmissionIds = new Set<string>()
    for (const row of pending) {
      // On canonical gateways, `status === 'started'` with `steering !== true` means
      // the follow-up has already been claimed as the running turn.
      if (row.status === 'queued' || (row.status === 'started' && row.steering === true)) {
        if (typeof row.input_id === 'string' && row.input_id !== '') stillQueuedInputIds.add(row.input_id)
        if (typeof row.admission_id === 'string' && row.admission_id !== '') stillQueuedAdmissionIds.add(row.admission_id)
      }
    }
    const claimedEntries: TrackedFollowup[] = []
    for (const [id, entry] of [...trackedQueue]) {
      const stillQueued = stillQueuedInputIds.has(id)
        || (entry.admissionId !== undefined && stillQueuedAdmissionIds.has(entry.admissionId))
      if (!stillQueued) {
        trackedQueue.delete(id)
        claimedEntries.push(entry)
      }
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

  const processEvent = (envelope: GatewayEventEnvelope, skipReplayObserve: boolean): void => {
    if (disposing) return
    if (!matchesSession(envelope.session_id)) return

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
      case 'request.cancel':
        permissions.handleRequestCancel(payload as unknown as RequestCancelPayload)
        return
      case 'session.info': {
        const info = payload as SessionLiveInfo
        if (typeof info.execution_generation === 'number' && Number.isFinite(info.execution_generation)) {
          executionGeneration = info.execution_generation
        }
        if (typeof info.running === 'boolean') {
          baseRunning = info.running
        }
        reconcileTrackedQueue(info.pending_submissions ?? info.pending)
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
      // Reflect translator's session.status without letting it override requires-action while approvals are pending.
      const filtered = translated.events.map(ev => {
        if (ev.type === 'session.status') {
          if (ev.status === 'running') baseRunning = true
          else if (ev.status === 'idle') baseRunning = false
          const effective: LiveSessionStatus = permissions.hasPending() ? 'requires-action' : ev.status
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
      if (typeof fresh.subscription_id === 'string' && fresh.subscription_id !== '') {
        subscriptionId = fresh.subscription_id
      }
      const nextGen = extractExecutionGeneration(fresh)
      if (nextGen !== undefined) {
        executionGeneration = nextGen
      }
      replayTracker.syncFromSnapshot(fresh, {
        ...(client.replayEpoch !== undefined ? { replayEpoch: client.replayEpoch } : {}),
        ...(client.authorityEpoch !== undefined ? { authorityEpoch: client.authorityEpoch } : {}),
      })
      baseRunning = fresh.running === true || fresh.info?.running === true

      const infoEvents = translator.syncInfo(fresh.info)
      if (infoEvents.length > 0) emit(infoEvents, 'sync')

      if (!baseRunning && translator.isTurnOpen()) {
        const closedEvents = translator.forceCloseTurn({ kind: 'completed' })
        if (closedEvents.length > 0) emit(closedEvents, 'sync')
      }

      permissions.hydrateSnapshot(fresh)
      for (const openReq of fresh.open_requests ?? []) {
        if (openReq.method === 'approval') {
          client.deliverSyntheticRequest(openReq, true)
        }
      }
      reconcileTrackedQueue(fresh.pending ?? fresh.info?.pending_submissions)
      await reconcileApprovals()
      syncDerivedStatus()
    } catch (error) {
      if (disposing) return
      safeDebug(host, `hermes: resnapshot failed: ${error instanceof Error ? error.message : String(error)}`)
      if (translator.isTurnOpen()) {
        const closed = translator.forceCloseTurn({
          kind: 'error',
          message: error instanceof Error ? error.message : String(error),
        })
        if (closed.length > 0) emit(closed, 'sync')
      }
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
      await reconcileApprovals()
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
    return false
  })

  const offReconnected = client.onReconnected(() => {
    if (disposing) return
    void runRecovery('reconnected')
  })

  const offDisconnected = client.onDisconnected(({ permanent, error }) => {
    if (disposing) return
    if (permanent) {
      if (translator.isTurnOpen()) {
        const closed = translator.forceCloseTurn({ kind: 'error', message: error.message })
        if (closed.length > 0) emit(closed, 'sync')
      }
      if (trackedQueue.size > 0) {
        const dropped = [...trackedQueue.keys()]
        trackedQueue.clear()
        emit([{ type: 'pending.changed', items: [], dropped }], 'sync')
      }
      permissions.withdrawAll()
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

  // Emit initial session.ready and hydrate any parked approvals from snapshot.
  emit([{
    type: 'session.ready',
    sessionId: storedSessionId,
    cwd,
    model,
    ...(provider !== undefined ? { provider } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
  }], 'sync')

  permissions.hydrateSnapshot(snapshot)
  for (const openReq of snapshot.open_requests ?? []) {
    if (openReq.method === 'approval') {
      client.deliverSyntheticRequest(openReq, true)
    }
  }
  syncDerivedStatus()

  const buildInterruptParams = (): Record<string, unknown> => ({
    session_id: sessionId,
    ...(client.isCanonical && executionGeneration !== undefined ? { execution_generation: executionGeneration } : {}),
  })

  const buildSubmitParams = (input: AgentInput, text: string, queued: boolean): Record<string, unknown> => ({
    session_id: sessionId,
    text,
    ...(client.isCanonical ? { input_id: input.clientMessageId } : {}),
    ...(queued ? { queued: true } : {}),
  })

  const emitUserMessage = (input: AgentInput, text: string): void => {
    emit([{
      type: 'user.message',
      id: input.clientMessageId,
      anchor: `user-${input.clientMessageId}`,
      seq: translator.nextSeq(),
      time: now(),
      source: 'user',
      text: input.text || text,
      blocks: input.blocks && input.blocks.length > 0 ? input.blocks : [{ type: 'text', text: input.text || text }],
    }], 'sync')
  }

  const capabilities: SessionCapabilities = {
    permissions: permissions.capability,
    native: {},
  }

  const session: AgentSession = {
    ref: { backendId: HERMES_BACKEND_ID, sessionId: storedSessionId },
    cwd,
    get status(): AgentSessionStatus {
      return status
    },
    capabilities,

    history(): Promise<readonly AgentEvent[]> {
      // Phase 2: durable transcript history replay is implemented in Phase 3.
      return Promise.resolve([])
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
      input: AgentInput,
      placement: SubmitPlacement,
    ): Promise<{ readonly accepted: boolean; readonly reason?: string; readonly dropped?: boolean }> {
      if (disposing || status === 'disposed') {
        throw new Error('Hermes session is disposed')
      }
      if (client.isPermanentlyFailed) {
        throw new Error('Hermes gateway connection is permanently unavailable')
      }

      const text = extractInputText(input)

      switch (placement) {
        case 'turn': {
          const result = await client.request<PromptSubmitResult>('prompt.submit', buildSubmitParams(input, text, false))
          if (typeof result?.execution_generation === 'number' && Number.isFinite(result.execution_generation)) {
            executionGeneration = result.execution_generation
          }
          if (result?.status === 'rejected') {
            return { accepted: false, dropped: true, reason: 'Prompt was rejected by Hermes gateway' }
          }
          emitUserMessage(input, text)
          return { accepted: true }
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
            text,
            ...(client.isCanonical && executionGeneration !== undefined
              ? { execution_generation: executionGeneration }
              : {}),
          }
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
          emitUserMessage(input, text)
          return { accepted: true }
        }

        case 'followup': {
          const result = await client.request<PromptSubmitResult>('prompt.submit', buildSubmitParams(input, text, true))
          if (typeof result?.execution_generation === 'number' && Number.isFinite(result.execution_generation)) {
            executionGeneration = result.execution_generation
          }
          if (result?.status === 'rejected') {
            return { accepted: false, dropped: true, reason: 'Queued follow-up was rejected by Hermes gateway' }
          }
          // If the prior turn finished just before submit arrived, Hermes starts the turn immediately.
          if (result?.status === 'started' || result?.status === 'streaming') {
            emitUserMessage(input, text)
            return { accepted: true }
          }
          trackedQueue.set(input.clientMessageId, {
            id: input.clientMessageId,
            text: input.text || text,
            placement: 'followup',
            ...(typeof result?.admission_id === 'string' && result.admission_id !== ''
              ? { admissionId: result.admission_id }
              : {}),
          })
          emit([{ type: 'pending.changed', items: currentPendingItems() }], 'sync')
          return { accepted: true }
        }

        case 'now': {
          try {
            await client.request<SessionInterruptResult>('session.interrupt', buildInterruptParams())
          } catch (error) {
            safeDebug(host, `hermes: pre-submit interrupt skipped: ${error instanceof Error ? error.message : String(error)}`)
          }
          const result = await client.request<PromptSubmitResult>('prompt.submit', buildSubmitParams(input, text, false))
          if (typeof result?.execution_generation === 'number' && Number.isFinite(result.execution_generation)) {
            executionGeneration = result.execution_generation
          }
          if (result?.status === 'rejected') {
            return { accepted: false, dropped: true, reason: 'Immediate prompt was rejected by Hermes gateway' }
          }
          emitUserMessage(input, text)
          return { accepted: true }
        }
      }
    },

    async cancel(cause: CancelCause): Promise<CancelReceipt> {
      if (disposing || status === 'disposed') {
        return { stillQueued: [], outcome: 'unknown' }
      }
      if (cause === 'switch' || cause === 'dispose') {
        permissions.withdrawAll()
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
        heldRecoveryEvents.length = 0
      })()
      return disposePromise
    },
  }

  return session
}
