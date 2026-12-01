/**
 * Bidirectional JSON-RPC 2.0 WebSocket client for Hermes `hermes-gateway-v1`.
 *
 * Uses only Node >= 24.9.0 standard APIs (`globalThis.WebSocket`, timers) —
 * zero runtime dependencies, zero `Bun.*`, zero import-time side effects.
 *
 * Protocol behaviors verified against local `hermes-agent`:
 * - Ticketed dial: `new WebSocket(grant.url, [...grant.protocols])` (never logs
 *   `ticket`, `protocols`, or raw URL query params).
 * - Handshake: invokes `runtime.describe` after `open` to detect canonical
 *   shared gateway capabilities & `session.create` contract; falls back
 *   gracefully to legacy mode on `-32601`. Also handles `gateway.ready`.
 * - Heartbeat: periodic `gateway.ping` (15s interval, 45s deadline; any
 *   inbound frame refreshes liveness). Timers are `.unref()`'d.
 * - Reconnect: exponential backoff 1s -> 30s cap; sliding owner-recovery budget
 *   (3 `--recover` calls / 60s, then `'discover'`) with fresh ticket per dial;
 *   stops immediately on non-recoverable `GatewayAttachError` or `close()`.
 */
import {
  GatewayAttachError,
  JSON_RPC_INTERNAL_ERROR,
  JSON_RPC_METHOD_NOT_FOUND,
  JsonRpcGatewayError,
  isMethodNotFoundError,
  jsonRpcErrorFromFrame,
  redactUrl,
  type AttachMode,
  type GatewayAttachEndpoint,
  type GatewayAttachGrant,
  type GatewayEventEnvelope,
  type GatewayReadyPayload,
  type JsonRpcFrame,
  type JsonRpcId,
  type OpenRequestEntry,
  type RuntimeDescribeResult,
  type ServerRequest,
  type ServerRequestParams,
  type SessionCreateContract,
} from './rpc-types.js'

export const DEFAULT_REQUEST_TIMEOUT_MS = 120_000
export const DEFAULT_CONNECT_TIMEOUT_MS = 15_000
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000
export const DEFAULT_HEARTBEAT_DEADLINE_MS = 45_000
export const DEFAULT_RECONNECT_BASE_MS = 1_000
export const DEFAULT_RECONNECT_MAX_MS = 30_000
export const DEFAULT_OWNER_RECOVERY_LIMIT = 3
export const DEFAULT_OWNER_RECOVERY_WINDOW_MS = 60_000

const WS_OPEN = 1
const MAX_OUTSTANDING_PINGS = 16

export type WebSocketLike = {
  readonly readyState: number
  send(data: string): void
  close(code?: number, reason?: string): void
  addEventListener(type: string, listener: (event: unknown) => void, options?: { once?: boolean }): void
}

export type WebSocketConstructorLike = new (url: string, protocols?: string | string[]) => WebSocketLike

export interface ReconnectedInfo {
  readonly replayEpoch?: string
  readonly authorityEpoch?: number
  readonly isCanonical: boolean
  readonly reconnectCount: number
}

export interface DisconnectedInfo {
  readonly permanent: boolean
  readonly error: Error
}

export type GatewayEventListener = (event: GatewayEventEnvelope) => void
export type ServerRequestListener = (request: ServerRequest) => boolean | void
export type ReconnectedListener = (info: ReconnectedInfo) => void
export type DisconnectedListener = (info: DisconnectedInfo) => void

export interface HermesGatewayClientOptions {
  readonly attach: (mode: AttachMode) => Promise<GatewayAttachGrant>
  readonly debug?: (message: string) => void
  readonly warn?: (message: string) => void
  readonly WebSocketCtor?: WebSocketConstructorLike
  readonly requestTimeoutMs?: number
  readonly connectTimeoutMs?: number
  readonly heartbeatIntervalMs?: number
  readonly heartbeatDeadlineMs?: number
  readonly reconnectBaseMs?: number
  readonly reconnectMaxMs?: number
  readonly ownerRecoveryLimit?: number
  readonly ownerRecoveryWindowMs?: number
  readonly now?: () => number
}

interface PendingRpc {
  readonly method: string
  readonly resolve: (value: unknown) => void
  readonly reject: (error: Error) => void
  readonly timer: ReturnType<typeof setTimeout> | null
}

function unrefTimer(timer: ReturnType<typeof setTimeout> | ReturnType<typeof setInterval> | null): void {
  if (timer !== null && typeof (timer as { unref?: () => void }).unref === 'function') {
    (timer as { unref: () => void }).unref()
  }
}

function wireFrameToText(raw: unknown): string | undefined {
  if (typeof raw === 'string') return raw
  if (raw instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(raw))
  if (ArrayBuffer.isView(raw)) {
    return new TextDecoder().decode(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength))
  }
  return undefined
}

function isServerRequestFrame(frame: JsonRpcFrame): frame is JsonRpcFrame & { readonly id: string; readonly method: string } {
  return typeof frame.id === 'string' && typeof frame.method === 'string' && frame.method !== 'event'
}

export class HermesGatewayClient {
  private readonly options: HermesGatewayClientOptions
  private readonly now: () => number
  private readonly requestTimeoutMs: number
  private readonly connectTimeoutMs: number
  private readonly heartbeatIntervalMs: number
  private readonly heartbeatDeadlineMs: number
  private readonly reconnectBaseMs: number
  private readonly reconnectMaxMs: number
  private readonly ownerRecoveryLimit: number
  private readonly ownerRecoveryWindowMs: number

  private ws: WebSocketLike | null = null
  private connectFlight: Promise<void> | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private lastLivenessAt = 0
  private heartbeatSeq = 0
  private readonly outstandingPings = new Set<string>()

  private nextRequestId = 1
  private readonly pending = new Map<JsonRpcId, PendingRpc>()
  private readonly answeredServerRequests = new Set<string>()

  private readonly eventListeners = new Set<GatewayEventListener>()
  private readonly requestListeners = new Set<ServerRequestListener>()
  private readonly reconnectedListeners = new Set<ReconnectedListener>()
  private readonly disconnectedListeners = new Set<DisconnectedListener>()

  private disposed = false
  private permanentlyFailed = false
  private permanentError: Error | undefined
  private hasConnectedOnce = false
  private reconnectAttempt = 0
  private totalReconnects = 0
  private recoveryTimestamps: number[] = []
  private connectGeneration = 0

  private _isCanonical = false
  private _creationContract: SessionCreateContract | undefined
  private _runtimeCapabilities: readonly string[] = []
  private _replayEpoch: string | undefined
  private _authorityEpoch: number | undefined
  private _endpoint: GatewayAttachEndpoint | undefined
  private _redactedUrl: string | undefined

  constructor(options: HermesGatewayClientOptions) {
    this.options = options
    this.now = options.now ?? Date.now
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS
    this.heartbeatDeadlineMs = options.heartbeatDeadlineMs ?? DEFAULT_HEARTBEAT_DEADLINE_MS
    this.reconnectBaseMs = options.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS
    this.reconnectMaxMs = options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS
    this.ownerRecoveryLimit = options.ownerRecoveryLimit ?? DEFAULT_OWNER_RECOVERY_LIMIT
    this.ownerRecoveryWindowMs = options.ownerRecoveryWindowMs ?? DEFAULT_OWNER_RECOVERY_WINDOW_MS
  }

  get connected(): boolean {
    return this.ws !== null && this.ws.readyState === WS_OPEN && !this.disposed
  }

  get closed(): boolean {
    return this.disposed
  }

  get isCanonical(): boolean {
    return this._isCanonical
  }

  get creationContract(): SessionCreateContract | undefined {
    return this._creationContract
  }

  get runtimeCapabilities(): readonly string[] {
    return this._runtimeCapabilities
  }

  get replayEpoch(): string | undefined {
    return this._replayEpoch
  }

  get authorityEpoch(): number | undefined {
    return this._authorityEpoch
  }

  get endpoint(): GatewayAttachEndpoint | undefined {
    return this._endpoint
  }

  get redactedUrl(): string | undefined {
    return this._redactedUrl
  }

  get reconnectCount(): number {
    return this.totalReconnects
  }

  get isPermanentlyFailed(): boolean {
    return this.permanentlyFailed
  }

  onEvent(listener: GatewayEventListener): () => void {
    this.eventListeners.add(listener)
    return () => {
      this.eventListeners.delete(listener)
    }
  }

  onRequest(listener: ServerRequestListener): () => void {
    this.requestListeners.add(listener)
    return () => {
      this.requestListeners.delete(listener)
    }
  }

  onReconnected(listener: ReconnectedListener): () => void {
    this.reconnectedListeners.add(listener)
    return () => {
      this.reconnectedListeners.delete(listener)
    }
  }

  onDisconnected(listener: DisconnectedListener): () => void {
    this.disconnectedListeners.add(listener)
    return () => {
      this.disconnectedListeners.delete(listener)
    }
  }

  /**
   * Ensure a live WebSocket connection is established and handshaked.
   * Concurrent calls coalesce onto the same in-flight connection attempt.
   */
  async connect(): Promise<void> {
    if (this.disposed) {
      throw new Error('Hermes gateway client is closed')
    }
    if (this.permanentlyFailed) {
      throw this.permanentError ?? new Error('Hermes gateway connection permanently failed')
    }
    if (this.connected && this.connectFlight === null) {
      return
    }
    if (this.connectFlight !== null) {
      return this.connectFlight
    }
    const mode: AttachMode = this.hasConnectedOnce ? this.nextReconnectAttachMode() : 'start'
    const flight = this.establish(mode)
    this.connectFlight = flight
    try {
      await flight
    } catch (error) {
      if (this.hasConnectedOnce && !this.disposed && !this.permanentlyFailed) {
        this.scheduleReconnect()
      }
      throw error
    } finally {
      if (this.connectFlight === flight) {
        this.connectFlight = null
      }
    }
  }

  /**
   * Send a JSON-RPC 2.0 request and await its result.
   * Connects lazily on first call if not yet connected.
   */
  async request<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    options: { readonly timeoutMs?: number } = {},
  ): Promise<T> {
    if (this.disposed) {
      throw new Error(`Hermes gateway client is closed (${method})`)
    }
    if (!this.connected || this.connectFlight !== null) {
      await this.connect()
    }
    return this.sendRpc<T>(method, params, options.timeoutMs ?? this.requestTimeoutMs)
  }

  /**
   * Re-deliver a server→client request recovered from `open_requests` on
   * reconnect or `session.resume`.
   */
  deliverSyntheticRequest(entry: OpenRequestEntry, replayed = true): void {
    if (this.disposed) return
    const params = (entry.params && typeof entry.params === 'object' ? entry.params : {}) as ServerRequestParams
    this.dispatchServerRequest(entry.id, entry.method, params, replayed)
  }

  /**
   * Idempotent teardown: cancels timers, rejects in-flight RPCs, closes only
   * this client's WebSocket. Never calls `session.close`.
   */
  async close(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.connectGeneration += 1
    this.clearReconnectTimer()
    this.stopHeartbeat()
    this.closeSocketOnly()
    this.rejectAllPending(new Error('Hermes gateway client closed'))
    this.eventListeners.clear()
    this.requestListeners.clear()
    this.reconnectedListeners.clear()
    this.disconnectedListeners.clear()
    this.answeredServerRequests.clear()
  }

  private safeDebug(message: string): void {
    try {
      this.options.debug?.(message)
    } catch {
      // Host diagnostics are best effort.
    }
  }

  private safeWarn(message: string): void {
    try {
      this.options.warn?.(message)
    } catch {
      // Host warnings are best effort.
    }
  }

  private resolveWebSocketCtor(): WebSocketConstructorLike {
    const ctor = this.options.WebSocketCtor ?? (globalThis.WebSocket as unknown as WebSocketConstructorLike | undefined)
    if (typeof ctor !== 'function') {
      throw new Error('globalThis.WebSocket is unavailable (Node >= 24.9.0 required)')
    }
    return ctor
  }

  private nextReconnectAttachMode(): AttachMode {
    const current = this.now()
    this.recoveryTimestamps = this.recoveryTimestamps.filter(ts => current - ts < this.ownerRecoveryWindowMs)
    if (this.recoveryTimestamps.length < this.ownerRecoveryLimit) {
      this.recoveryTimestamps.push(current)
      return 'recover'
    }
    return 'discover'
  }

  private async establish(mode: AttachMode): Promise<void> {
    const generation = ++this.connectGeneration
    this.clearReconnectTimer()

    let grant: GatewayAttachGrant
    try {
      grant = await this.options.attach(mode)
    } catch (error) {
      if (this.disposed || generation !== this.connectGeneration) {
        throw new Error('Hermes gateway client closed during attach')
      }
      const err = error instanceof Error ? error : new Error(String(error))
      if (err instanceof GatewayAttachError && !err.recoverable) {
        this.permanentlyFailed = true
        this.permanentError = err
        this.safeWarn(`Hermes gateway unavailable: ${err.message}`)
        this.emitDisconnected({ permanent: true, error: err })
      }
      throw err
    }

    if (this.disposed || generation !== this.connectGeneration) {
      throw new Error('Hermes gateway client closed after attach')
    }

    const safeUrl = redactUrl(grant.url)
    this._redactedUrl = safeUrl
    this._endpoint = grant.endpoint
    this.safeDebug(
      `hermes-ws: attaching mode=${mode} url=${safeUrl} profile=${grant.endpoint.profile_id} instance=${grant.endpoint.instance_id}`,
    )

    const ws = await this.dialWebSocket(grant, generation)
    if (this.disposed || generation !== this.connectGeneration || this.ws !== ws) {
      try {
        ws.close()
      } catch {
        // Ignore close failure on superseded socket.
      }
      throw new Error('Hermes gateway socket superseded during connect')
    }

    this.lastLivenessAt = this.now()
    this.outstandingPings.clear()

    // Negotiate canonical contract via runtime.describe (falls back cleanly to legacy on -32601).
    await this.negotiateRuntime(ws, generation)
    if (this.disposed || generation !== this.connectGeneration || this.ws !== ws) {
      throw new Error('Hermes gateway socket closed during handshake')
    }

    // Advertise server->client request support (`approval`, `clarify`, etc.) on every connection;
    // gateways without this advertisement fail-fast server requests instead of delivering them.
    await this.advertiseClientCapabilities(ws, generation)
    if (this.disposed || generation !== this.connectGeneration || this.ws !== ws) {
      throw new Error('Hermes gateway socket closed during capability advertisement')
    }

    this.startHeartbeat(ws)

    const wasConnectedBefore = this.hasConnectedOnce
    this.hasConnectedOnce = true
    this.reconnectAttempt = 0
    if (wasConnectedBefore) {
      this.totalReconnects += 1
      const info: ReconnectedInfo = {
        ...(this._replayEpoch !== undefined ? { replayEpoch: this._replayEpoch } : {}),
        ...(this._authorityEpoch !== undefined ? { authorityEpoch: this._authorityEpoch } : {}),
        isCanonical: this._isCanonical,
        reconnectCount: this.totalReconnects,
      }
      for (const listener of [...this.reconnectedListeners]) {
        try {
          listener(info)
        } catch (err) {
          this.safeDebug(`hermes-ws: reconnected listener error: ${err instanceof Error ? err.message : String(err)}`)
        }
      }
    }
  }

  private dialWebSocket(grant: GatewayAttachGrant, generation: number): Promise<WebSocketLike> {
    const WebSocketCtor = this.resolveWebSocketCtor()
    const protocols = [...grant.protocols]
    const ws = new WebSocketCtor(grant.url, protocols)
    this.ws = ws

    return new Promise<WebSocketLike>((resolve, reject) => {
      let settled = false
      const timer = this.connectTimeoutMs > 0
        ? setTimeout(() => {
            if (settled) return
            settled = true
            if (this.ws === ws) {
              this.ws = null
            }
            try {
              ws.close()
            } catch {
              // best effort
            }
            reject(new Error(`Hermes gateway WebSocket connect timed out after ${this.connectTimeoutMs}ms`))
          }, this.connectTimeoutMs)
        : null
      unrefTimer(timer)

      const finish = (cb: () => void): void => {
        if (settled) return
        settled = true
        if (timer !== null) clearTimeout(timer)
        cb()
      }

      ws.addEventListener('open', () => {
        if (this.disposed || generation !== this.connectGeneration || this.ws !== ws) {
          finish(() => reject(new Error('Hermes gateway client closed before open')))
          return
        }
        finish(() => resolve(ws))
      }, { once: true })

      ws.addEventListener('error', () => {
        if (!settled) {
          if (this.ws === ws) this.ws = null
          finish(() => reject(new Error(`Hermes gateway WebSocket connection error (${redactUrl(grant.url)})`)))
        } else if (this.ws === ws) {
          this.safeDebug('hermes-ws: transport error on active socket')
        }
      })

      ws.addEventListener('message', (event: unknown) => {
        if (this.ws !== ws || this.disposed) return
        const data = (event as { readonly data?: unknown } | null)?.data
        this.handleIncomingFrame(data)
      })

      ws.addEventListener('close', (event: unknown) => {
        const code = typeof (event as { readonly code?: unknown } | null)?.code === 'number'
          ? (event as { readonly code: number }).code
          : 0
        if (!settled) {
          if (this.ws === ws) this.ws = null
          finish(() => reject(new Error(`Hermes gateway WebSocket closed during connect (code=${code})`)))
          return
        }
        if (this.ws !== ws) {
          return
        }
        this.ws = null
        this.handleUnexpectedDrop(new Error(`Hermes gateway WebSocket closed (code=${code})`))
      })
    })
  }

  private async negotiateRuntime(ws: WebSocketLike, generation: number): Promise<void> {
    try {
      const result = await this.sendRpc<RuntimeDescribeResult>('runtime.describe', {}, Math.min(this.connectTimeoutMs, 10_000))
      if (this.disposed || generation !== this.connectGeneration || this.ws !== ws) return
      if (result && typeof result === 'object') {
        this._isCanonical = true
        if (typeof result.authority_epoch === 'number') {
          this._authorityEpoch = result.authority_epoch
        }
        if (Array.isArray(result.capabilities)) {
          this._runtimeCapabilities = result.capabilities.filter((c): c is string => typeof c === 'string')
        }
        if (result.session_create && Array.isArray(result.session_create.sources) && Array.isArray(result.session_create.parameters)) {
          this._creationContract = {
            sources: result.session_create.sources.filter((s): s is string => typeof s === 'string'),
            parameters: result.session_create.parameters.filter((p): p is string => typeof p === 'string'),
          }
        }
      }
    } catch (error) {
      if (this.disposed || generation !== this.connectGeneration || this.ws !== ws) return
      if (isMethodNotFoundError(error)) {
        // Standalone / legacy tui_gateway without canonical runtime.describe.
        this._isCanonical = false
        this._creationContract = undefined
        this._runtimeCapabilities = []
        this.safeDebug('hermes-ws: runtime.describe unsupported (-32601); using legacy wire mode')
        return
      }
      // If gateway.ready already confirmed canonical authority, keep going; otherwise
      // fail the handshake rather than misclassifying a canonical gateway as legacy.
      if (this._isCanonical) {
        this.safeDebug(`hermes-ws: runtime.describe failed after canonical ready: ${error instanceof Error ? error.message : String(error)}`)
        return
      }
      throw error
    }
  }

  private async advertiseClientCapabilities(ws: WebSocketLike, generation: number): Promise<void> {
    try {
      await this.sendRpc('client.capabilities', { server_requests: true }, Math.min(this.connectTimeoutMs, 10_000))
    } catch (error) {
      if (this.disposed || generation !== this.connectGeneration || this.ws !== ws) return
      if (isMethodNotFoundError(error)) {
        this.safeDebug('hermes-ws: client.capabilities unsupported (-32601); continuing without advertisement')
        return
      }
      if (this._isCanonical) {
        throw error
      }
      this.safeWarn(`Hermes gateway client.capabilities failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private sendRpc<T>(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<T> {
    const ws = this.ws
    if (this.disposed || ws === null || ws.readyState !== WS_OPEN) {
      return Promise.reject(new Error(`Hermes gateway not connected (${method})`))
    }

    const id = this.nextRequestId++
    const frame = JSON.stringify({ jsonrpc: '2.0', id, method, params })

    return new Promise<T>((resolve, reject) => {
      const timer = timeoutMs > 0
        ? setTimeout(() => {
            const entry = this.pending.get(id)
            if (!entry) return
            this.pending.delete(id)
            reject(new Error(`Hermes RPC timed out after ${timeoutMs}ms (${method})`))
          }, timeoutMs)
        : null
      unrefTimer(timer)

      this.pending.set(id, {
        method,
        resolve: value => resolve(value as T),
        reject,
        timer,
      })

      try {
        ws.send(frame)
      } catch (error) {
        this.clearPending(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  private handleIncomingFrame(raw: unknown): void {
    const text = wireFrameToText(raw)
    if (!text) return
    this.lastLivenessAt = this.now()
    // Any inbound frame proves transport liveness; clear unanswered ping tracking
    // only after checking if this frame itself is a pong below.

    let frame: JsonRpcFrame
    try {
      const parsed: unknown = JSON.parse(text)
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return
      frame = parsed as JsonRpcFrame
    } catch {
      this.safeDebug('hermes-ws: ignored malformed JSON frame')
      return
    }

    // 1. Server → Client request (string id + method !== 'event')
    if (isServerRequestFrame(frame)) {
      const params = (frame.params && typeof frame.params === 'object' ? frame.params : {}) as ServerRequestParams
      this.dispatchServerRequest(frame.id, frame.method, params, false)
      return
    }

    // 2. Notification (`method === 'event'`)
    if (frame.method === 'event' && frame.params && typeof frame.params === 'object') {
      const envelope = frame.params as GatewayEventEnvelope
      if (typeof envelope.type === 'string') {
        this.handleEventNotification(envelope)
      }
      return
    }

    // 3. Response to client → server request or heartbeat ping
    if (frame.id !== undefined && frame.id !== null) {
      if (typeof frame.id === 'string' && this.outstandingPings.has(frame.id)) {
        this.outstandingPings.delete(frame.id)
        return
      }
      const pending = this.pending.get(frame.id)
      if (!pending) return
      this.clearPending(frame.id)
      if (frame.error !== undefined) {
        pending.reject(jsonRpcErrorFromFrame(frame.error, `Hermes RPC failed (${pending.method})`))
      } else {
        pending.resolve(frame.result)
      }
    }
  }

  private handleEventNotification(envelope: GatewayEventEnvelope): void {
    if (envelope.type === 'gateway.ready' && envelope.payload && typeof envelope.payload === 'object') {
      const ready = envelope.payload as GatewayReadyPayload
      if (typeof ready.replay_epoch === 'string' && ready.replay_epoch !== '') {
        this._replayEpoch = ready.replay_epoch
      }
      if (ready.session_authority === true) {
        this._isCanonical = true
      }
    }
    if (typeof envelope.replay_epoch === 'string' && envelope.replay_epoch !== '') {
      this._replayEpoch = envelope.replay_epoch
    }
    if (typeof envelope.authority_epoch === 'number') {
      this._authorityEpoch = envelope.authority_epoch
    }

    for (const listener of [...this.eventListeners]) {
      try {
        listener(envelope)
      } catch (error) {
        this.safeDebug(`hermes-ws: event listener error (${envelope.type}): ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  private dispatchServerRequest(
    id: string,
    method: string,
    params: ServerRequestParams,
    replayed: boolean,
  ): void {
    const sendResponse = (payload: Record<string, unknown>): void => {
      if (this.answeredServerRequests.has(id)) return
      const ws = this.ws
      if (!ws || ws.readyState !== WS_OPEN || this.disposed) {
        throw new Error(`Hermes gateway not connected; cannot answer server request (${method})`)
      }
      ws.send(JSON.stringify(payload))
      this.answeredServerRequests.add(id)
      if (this.answeredServerRequests.size > 256) {
        const oldest = this.answeredServerRequests.values().next().value
        if (oldest !== undefined) this.answeredServerRequests.delete(oldest)
      }
    }

    const request: ServerRequest = {
      id,
      method,
      params,
      ...(replayed ? { replayed: true } : {}),
      respond: (result: Record<string, unknown>) => {
        sendResponse({ jsonrpc: '2.0', id, result })
      },
      fail: (code: number, message: string) => {
        sendResponse({ jsonrpc: '2.0', id, error: { code, message } })
      },
    }

    let claimed = false
    for (const listener of [...this.requestListeners]) {
      try {
        const result = listener(request)
        if (result !== false) {
          claimed = true
          break
        }
      } catch (error) {
        this.safeDebug(`hermes-ws: request listener threw (${method}): ${error instanceof Error ? error.message : String(error)}`)
        request.fail(JSON_RPC_INTERNAL_ERROR, 'Client request handler failed')
        return
      }
    }

    if (!claimed && !replayed) {
      request.fail(JSON_RPC_METHOD_NOT_FOUND, `Unsupported server request method: ${method}`)
    }
  }

  private startHeartbeat(ws: WebSocketLike): void {
    this.stopHeartbeat()
    if (this.heartbeatIntervalMs <= 0 || this.heartbeatDeadlineMs <= 0) return

    this.heartbeatTimer = setInterval(() => {
      if (this.disposed || this.ws !== ws || ws.readyState !== WS_OPEN) {
        this.stopHeartbeat()
        return
      }
      const current = this.now()
      const unanswered = this.outstandingPings.size > 0
      if (unanswered && current - this.lastLivenessAt >= this.heartbeatDeadlineMs) {
        this.safeDebug('hermes-ws: heartbeat deadline exceeded; forcing reconnect')
        this.stopHeartbeat()
        if (this.ws === ws) {
          this.ws = null
        }
        try {
          ws.close(4000, 'heartbeat timeout')
        } catch {
          // ignore
        }
        this.handleUnexpectedDrop(new Error('Hermes gateway WebSocket heartbeat timed out'))
        return
      }

      const pingId = `hb-${++this.heartbeatSeq}`
      this.outstandingPings.add(pingId)
      if (this.outstandingPings.size > MAX_OUTSTANDING_PINGS) {
        const oldest = this.outstandingPings.values().next().value
        if (oldest !== undefined) this.outstandingPings.delete(oldest)
      }

      try {
        ws.send(JSON.stringify({ jsonrpc: '2.0', id: pingId, method: 'gateway.ping', params: {} }))
      } catch (error) {
        this.stopHeartbeat()
        if (this.ws === ws) {
          this.ws = null
        }
        this.handleUnexpectedDrop(error instanceof Error ? error : new Error(String(error)))
      }
    }, this.heartbeatIntervalMs)
    unrefTimer(this.heartbeatTimer)
  }

  private stopHeartbeat(): void {
    this.outstandingPings.clear()
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
  }

  private handleUnexpectedDrop(error: Error): void {
    this.stopHeartbeat()
    this.rejectAllPending(error)
    if (this.disposed || this.permanentlyFailed) return
    this.emitDisconnected({ permanent: false, error })
    this.scheduleReconnect()
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.permanentlyFailed || this.reconnectTimer !== null) return

    const delay = Math.min(this.reconnectMaxMs, this.reconnectBaseMs * (2 ** this.reconnectAttempt))
    this.reconnectAttempt += 1
    this.safeDebug(`hermes-ws: scheduling reconnect attempt=${this.reconnectAttempt} delayMs=${delay}`)

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (this.disposed || this.permanentlyFailed) return
      const mode = this.nextReconnectAttachMode()
      const flight = this.establish(mode)
      this.connectFlight = flight
      flight.then(
        () => {
          if (this.connectFlight === flight) this.connectFlight = null
        },
        (error: unknown) => {
          if (this.connectFlight === flight) this.connectFlight = null
          if (this.disposed || this.permanentlyFailed) return
          const msg = error instanceof Error ? error.message : String(error)
          this.safeDebug(`hermes-ws: reconnect attempt ${this.reconnectAttempt} failed: ${msg}`)
          this.scheduleReconnect()
        },
      )
    }, delay)
    unrefTimer(this.reconnectTimer)
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
  }

  private closeSocketOnly(): void {
    const ws = this.ws
    this.ws = null
    if (!ws) return
    try {
      ws.close()
    } catch {
      // Best effort on teardown.
    }
  }

  private clearPending(id: JsonRpcId): void {
    const entry = this.pending.get(id)
    if (!entry) return
    if (entry.timer !== null) clearTimeout(entry.timer)
    this.pending.delete(id)
  }

  private rejectAllPending(error: Error): void {
    for (const [id, entry] of this.pending) {
      if (entry.timer !== null) clearTimeout(entry.timer)
      this.pending.delete(id)
      entry.reject(error)
    }
  }

  private emitDisconnected(info: DisconnectedInfo): void {
    for (const listener of [...this.disconnectedListeners]) {
      try {
        listener(info)
      } catch (err) {
        this.safeDebug(`hermes-ws: disconnected listener error: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
  }
}

export function createHermesGatewayClient(options: HermesGatewayClientOptions): HermesGatewayClient {
  return new HermesGatewayClient(options)
}
