/**
 * In-memory Mock WebSocket Gateway for offline Phase 2+ tests.
 *
 * Simulates both canonical shared Hermes gateway (`/api/ws`) and legacy
 * `tui_gateway` wire behavior: single-use ticket attach, JSON-RPC 2.0 RPCs,
 * `gateway.ping` heartbeat, streaming events, ServerRequest approvals,
 * canonical approval events, `session.events.since` replay / truncation /
 * epoch changes, and forced socket drops.
 */
import type {
  AttachMode,
  GatewayAttachGrant,
  GatewayEventEnvelope,
  JsonRpcFrame,
  JsonRpcId,
  StoredTranscriptResult,
} from '../../src/hermes/rpc-types.js'
import type { WebSocketConstructorLike, WebSocketLike } from '../../src/hermes/ws-client.js'

export interface RecordedRpcCall {
  readonly method: string
  readonly params: Record<string, unknown>
  readonly id: JsonRpcId
  readonly connectionIndex: number
}

export interface RecordedServerResponse {
  readonly id: string
  readonly result?: unknown
  readonly error?: unknown
}

export type MockRpcHandler = (
  params: Record<string, unknown>,
  ctx: {
    readonly method: string
    readonly id: JsonRpcId
    readonly socket: MockServerSocket
    readonly connectionIndex: number
  },
) => unknown | Promise<unknown>

export interface MockGatewayOptions {
  readonly canonical?: boolean
  readonly sendReadyOnOpen?: boolean
  readonly answerHeartbeat?: boolean
  readonly replayEpoch?: string
  readonly authorityEpoch?: number
  readonly createParameters?: readonly string[]
  readonly url?: string
  readonly profileId?: string
  readonly instanceId?: string
}

const DEFAULT_CANONICAL_CREATE_PARAMS = [
  'request_id',
  'source',
  'cwd',
  'cwd_explicit',
  'model',
  'provider',
  'client',
] as const

export class MockServerSocket implements WebSocketLike {
  readyState = 0 // CONNECTING
  readonly url: string
  readonly protocols: readonly string[]
  readonly connectionIndex: number
  readonly sentFrames: string[] = []
  private readonly listeners = new Map<string, Set<{ fn: (ev: unknown) => void; once: boolean }>>()
  private readonly onClientFrame: (raw: string, socket: MockServerSocket) => void

  constructor(
    url: string,
    protocols: string | string[] | undefined,
    connectionIndex: number,
    onClientFrame: (raw: string, socket: MockServerSocket) => void,
  ) {
    this.url = url
    this.protocols = Array.isArray(protocols) ? [...protocols] : (protocols ? [protocols] : [])
    this.connectionIndex = connectionIndex
    this.onClientFrame = onClientFrame
  }

  addEventListener(type: string, listener: (event: unknown) => void, options?: { once?: boolean }): void {
    let set = this.listeners.get(type)
    if (!set) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add({ fn: listener, once: options?.once === true })
  }

  send(data: string): void {
    if (this.readyState !== 1) {
      throw new Error('MockServerSocket is not open')
    }
    this.sentFrames.push(data)
    queueMicrotask(() => {
      this.onClientFrame(data, this)
    })
  }

  close(code = 1000, reason = ''): void {
    if (this.readyState === 3) return
    this.readyState = 3
    queueMicrotask(() => {
      this.dispatch('close', { code, reason })
    })
  }

  /** Server-side helper: complete handshake and emit 'open'. */
  serverOpen(): void {
    if (this.readyState !== 0) return
    this.readyState = 1
    this.dispatch('open', {})
  }

  /** Server-side helper: fail handshake before open. */
  serverFailConnect(code = 1006): void {
    if (this.readyState === 3) return
    this.readyState = 3
    this.dispatch('error', {})
    this.dispatch('close', { code, reason: 'connect failed' })
  }

  /** Server-side helper: push a JSON frame to the client. */
  serverSend(frame: Record<string, unknown>): void {
    if (this.readyState !== 1) return
    this.dispatch('message', { data: JSON.stringify(frame) })
  }

  /** Server-side helper: force drop the socket (simulating network loss / daemon restart). */
  serverDrop(code = 1006, reason = 'transport dropped'): void {
    if (this.readyState === 3) return
    this.readyState = 3
    this.dispatch('close', { code, reason })
  }

  private dispatch(type: string, event: unknown): void {
    const set = this.listeners.get(type)
    if (!set) return
    for (const entry of [...set]) {
      if (entry.once) set.delete(entry)
      entry.fn(event)
    }
  }
}

export class MockGateway {
  readonly canonical: boolean
  readonly sendReadyOnOpen: boolean
  answerHeartbeat: boolean
  replayEpoch: string
  authorityEpoch: number
  readonly createParameters: readonly string[]
  readonly url: string
  readonly profileId: string
  readonly instanceId: string

  readonly attachCalls: AttachMode[] = []
  readonly rpcCalls: RecordedRpcCall[] = []
  readonly serverResponses: RecordedServerResponse[] = []
  readonly heartbeatPings: JsonRpcId[] = []
  readonly sockets: MockServerSocket[] = []

  nextAttachError: Error | null = null
  failNextConnect = false

  private readonly rpcHandlers = new Map<string, MockRpcHandler>()
  private ticketCounter = 0
  private readonly activeTickets = new Set<string>()
  private readonly serverResponseWaiters = new Map<string, (resp: RecordedServerResponse) => void>()

  constructor(options: MockGatewayOptions = {}) {
    this.canonical = options.canonical ?? true
    this.sendReadyOnOpen = options.sendReadyOnOpen ?? true
    this.answerHeartbeat = options.answerHeartbeat ?? true
    this.replayEpoch = options.replayEpoch ?? 'epoch-1'
    this.authorityEpoch = options.authorityEpoch ?? 1
    this.createParameters = options.createParameters ?? DEFAULT_CANONICAL_CREATE_PARAMS
    this.url = options.url ?? 'ws://127.0.0.1:8642/api/ws'
    this.profileId = options.profileId ?? 'default'
    this.instanceId = options.instanceId ?? 'gw-test-1'

    this.onRpc('runtime.describe', () => {
      if (!this.canonical) {
        const err = Object.assign(new Error('Method not found: runtime.describe'), { code: -32601 })
        throw err
      }
      return {
        instance_id: this.instanceId,
        profile_id: this.profileId,
        authority_epoch: this.authorityEpoch,
        capabilities: ['durable-admission-v1', 'event-replay-v1', 'session-client-v1'],
        session_create: {
          sources: ['cli', 'tui', 'gui', 'acp'],
          parameters: [...this.createParameters],
        },
      }
    })

    this.onRpc('client.capabilities', () => {
      if (!this.canonical) {
        const err = Object.assign(new Error('Method not found: client.capabilities'), { code: -32601 })
        throw err
      }
      return {
        server_requests: ['approval', 'clarify'],
        declines_not_shown: true,
        canonical_clarify_batch: true,
        client_activity: false,
      }
    })
  }

  get latestSocket(): MockServerSocket | undefined {
    return this.sockets.at(-1)
  }

  onRpc(method: string, handler: MockRpcHandler): void {
    this.rpcHandlers.set(method, handler)
  }

  onSubagentTranscript(handler: (params: Record<string, unknown>) => StoredTranscriptResult): void {
    this.onRpc('session.transcript', params => {
      if (!this.canonical) throw Object.assign(new Error('Method not found: session.transcript'), { code: -32601 })
      if (typeof params.subagent_id !== 'string' || Object.hasOwn(params, 'child_session_id')) {
        throw Object.assign(new Error('Expected subagent_id on session.transcript'), { code: -32602 })
      }
      return handler(params)
    })
  }

  /** Simulates `attachHermesGateway(mode)` returning a single-use ticket grant. */
  attach = async (mode: AttachMode): Promise<GatewayAttachGrant> => {
    this.attachCalls.push(mode)
    if (this.nextAttachError !== null) {
      const err = this.nextAttachError
      this.nextAttachError = null
      throw err
    }
    const ticket = `secret-ticket-${++this.ticketCounter}`
    this.activeTickets.add(ticket)
    return {
      url: this.url,
      protocol: 'hermes-gateway-v1',
      protocols: ['hermes-gateway-v1', `hermes-ticket.${ticket}`],
      ticket,
      endpoint: {
        profile_id: this.profileId,
        instance_id: this.instanceId,
      },
      state: 'ready',
    }
  }

  /** WebSocket constructor compatible with `HermesGatewayClientOptions.WebSocketCtor`. */
  get WebSocketCtor(): WebSocketConstructorLike {
    const gateway = this
    return class extends MockServerSocket {
      constructor(url: string, protocols?: string | string[]) {
        const index = gateway.sockets.length
        super(url, protocols, index, (raw, sock) => {
          void gateway.handleClientFrame(raw, sock)
        })
        gateway.sockets.push(this)

        queueMicrotask(() => {
          if (gateway.failNextConnect) {
            gateway.failNextConnect = false
            this.serverFailConnect(1006)
            return
          }
          // Enforce single-use ticket consumption when a ticket subprotocol is supplied.
          const ticketProto = this.protocols.find(p => p.startsWith('hermes-ticket.'))
          if (ticketProto) {
            const ticket = ticketProto.slice('hermes-ticket.'.length)
            if (!gateway.activeTickets.delete(ticket)) {
              this.serverFailConnect(4401)
              return
            }
          }
          this.serverOpen()
          if (gateway.sendReadyOnOpen) {
            this.serverSend({
              jsonrpc: '2.0',
              method: 'event',
              params: {
                type: 'gateway.ready',
                payload: {
                  change_events: true,
                  heartbeat: true,
                  replay_epoch: gateway.replayEpoch,
                  ...(gateway.canonical ? { session_authority: true } : {}),
                },
              },
            })
          }
        })
      }
    }
  }

  /** Push an event notification on the latest active socket. */
  pushEvent(envelope: GatewayEventEnvelope, socket: MockServerSocket | undefined = this.latestSocket): void {
    socket?.serverSend({
      jsonrpc: '2.0',
      method: 'event',
      params: envelope,
    })
  }

  /** Push a JSON-RPC ServerRequest (e.g. `approval`) and resolve when client responds. */
  sendServerRequest(
    id: string,
    method: string,
    params: Record<string, unknown>,
    socket: MockServerSocket | undefined = this.latestSocket,
  ): Promise<RecordedServerResponse> {
    return new Promise<RecordedServerResponse>(resolve => {
      this.serverResponseWaiters.set(id, resolve)
      socket?.serverSend({
        jsonrpc: '2.0',
        id,
        method,
        params,
      })
    })
  }

  /** Drop the latest socket to simulate disconnect / restart. */
  dropCurrentConnection(code = 1006, reason = 'simulated drop'): void {
    this.latestSocket?.serverDrop(code, reason)
  }

  private async handleClientFrame(raw: string, socket: MockServerSocket): Promise<void> {
    let frame: JsonRpcFrame
    try {
      frame = JSON.parse(raw) as JsonRpcFrame
    } catch {
      return
    }

    // Response to a ServerRequest
    if (frame.method === undefined && typeof frame.id === 'string') {
      const record: RecordedServerResponse = {
        id: frame.id,
        ...(frame.result !== undefined ? { result: frame.result } : {}),
        ...(frame.error !== undefined ? { error: frame.error } : {}),
      }
      this.serverResponses.push(record)
      const waiter = this.serverResponseWaiters.get(frame.id)
      if (waiter) {
        this.serverResponseWaiters.delete(frame.id)
        waiter(record)
      }
      return
    }

    if (typeof frame.method !== 'string' || frame.id === undefined || frame.id === null) {
      return
    }

    if (frame.method === 'gateway.ping') {
      this.heartbeatPings.push(frame.id)
      if (this.answerHeartbeat) {
        socket.serverSend({ jsonrpc: '2.0', id: frame.id, result: { ok: true } })
      }
      return
    }

    const params = (frame.params && typeof frame.params === 'object' ? frame.params : {}) as Record<string, unknown>
    this.rpcCalls.push({
      method: frame.method,
      params,
      id: frame.id,
      connectionIndex: socket.connectionIndex,
    })

    const handler = this.rpcHandlers.get(frame.method)
    if (!handler) {
      socket.serverSend({
        jsonrpc: '2.0',
        id: frame.id,
        error: { code: -32601, message: `Method not found: ${frame.method}` },
      })
      return
    }

    try {
      const result = await handler(params, {
        method: frame.method,
        id: frame.id,
        socket,
        connectionIndex: socket.connectionIndex,
      })
      socket.serverSend({ jsonrpc: '2.0', id: frame.id, result })
    } catch (error) {
      const errObj = error as { readonly code?: number; readonly message?: string; readonly data?: unknown }
      socket.serverSend({
        jsonrpc: '2.0',
        id: frame.id,
        error: {
          code: typeof errObj.code === 'number' ? errObj.code : 4001,
          message: errObj.message ?? String(error),
          ...(errObj.data !== undefined ? { data: errObj.data } : {}),
        },
      })
    }
  }
}

export function createMockGateway(options?: MockGatewayOptions): MockGateway {
  return new MockGateway(options)
}
