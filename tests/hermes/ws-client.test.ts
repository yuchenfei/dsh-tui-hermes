import { describe, expect, test } from 'bun:test'
import { GatewayAttachError, JsonRpcGatewayError, type GatewayEventEnvelope } from '../../src/hermes/rpc-types.js'
import { createHermesGatewayClient } from '../../src/hermes/ws-client.js'
import { createMockGateway } from '../helpers/mock-gateway.js'

async function waitFor(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

describe('HermesGatewayClient', () => {
  test('connects with single-use ticket, negotiates canonical runtime.describe, and never logs ticket/protocols', async () => {
    const gateway = createMockGateway({ canonical: true, url: 'ws://127.0.0.1:8642/api/ws?token=leakme' })
    const debugLogs: string[] = []
    gateway.onRpc('echo', params => ({ echoed: params.value }))

    const client = createHermesGatewayClient({
      attach: gateway.attach,
      WebSocketCtor: gateway.WebSocketCtor,
      debug: line => debugLogs.push(line),
      heartbeatIntervalMs: 0,
    })

    try {
      const result = await client.request<{ echoed: string }>('echo', { value: 'hello' })
      expect(result).toEqual({ echoed: 'hello' })
      expect(client.connected).toBe(true)
      expect(client.isCanonical).toBe(true)
      expect(client.authorityEpoch).toBe(1)
      expect(client.creationContract?.sources).toContain('tui')
      expect(gateway.attachCalls).toEqual(['start'])
      expect(gateway.rpcCalls.some(c => c.method === 'client.capabilities' && c.params.server_requests === true)).toBe(true)

      const combinedLogs = debugLogs.join('\n')
      expect(combinedLogs).not.toContain('secret-ticket')
      expect(combinedLogs).not.toContain('hermes-ticket.')
      expect(combinedLogs).not.toContain('leakme')
    } finally {
      await client.close()
    }
  })

  test('falls back cleanly to legacy mode when runtime.describe returns -32601', async () => {
    const gateway = createMockGateway({ canonical: false })
    gateway.onRpc('ping', () => ({ pong: true }))

    const client = createHermesGatewayClient({
      attach: gateway.attach,
      WebSocketCtor: gateway.WebSocketCtor,
      heartbeatIntervalMs: 0,
    })

    try {
      const res = await client.request<{ pong: boolean }>('ping', {})
      expect(res).toEqual({ pong: true })
      expect(client.isCanonical).toBe(false)
      expect(client.creationContract).toBeUndefined()
    } finally {
      await client.close()
    }
  })

  test('dispatches event notifications and idempotent ServerRequest responses', async () => {
    const gateway = createMockGateway({ canonical: true })
    const client = createHermesGatewayClient({
      attach: gateway.attach,
      WebSocketCtor: gateway.WebSocketCtor,
      heartbeatIntervalMs: 0,
    })

    const receivedEvents: GatewayEventEnvelope[] = []
    client.onEvent(ev => receivedEvents.push(ev))
    client.onRequest(req => {
      if (req.method !== 'approval') return false
      // Calling respond twice must only transmit once.
      req.respond({ choice: 'once' })
      req.respond({ choice: 'deny' })
      return true
    })

    try {
      await client.connect()
      gateway.pushEvent({ type: 'status.update', session_id: 's1', seq: 1, payload: { kind: 'status', text: 'running' } })
      const reply = await gateway.sendServerRequest('srq-1', 'approval', { session_id: 's1', request_id: 'req-1' })

      expect(reply).toEqual({ id: 'srq-1', result: { choice: 'once' } })
      expect(gateway.serverResponses).toHaveLength(1)
      expect(receivedEvents.some(ev => ev.type === 'status.update')).toBe(true)

      // Unhandled server request receives -32601
      const unsupported = await gateway.sendServerRequest('srq-2', 'unknown.prompt', {})
      expect(unsupported.error).toMatchObject({ code: -32601 })
    } finally {
      await client.close()
    }
  })

  test('does not lock out a ServerRequest id when respond() fails on a disconnected socket', async () => {
    const gateway = createMockGateway({ canonical: true })
    const client = createHermesGatewayClient({
      attach: gateway.attach,
      WebSocketCtor: gateway.WebSocketCtor,
      heartbeatIntervalMs: 0,
      reconnectBaseMs: 10,
      reconnectMaxMs: 20,
    })

    const captured: Array<{ respond: (r: Record<string, unknown>) => void }> = []
    client.onRequest(req => {
      if (req.method !== 'approval') return false
      captured.push(req)
      return true
    })

    try {
      await client.connect()
      void gateway.sendServerRequest('srq-retry', 'approval', { session_id: 's1', request_id: 'req-retry' })
      await waitFor(() => captured.length === 1)

      // Drop socket before answering -> respond() must throw and NOT lock out 'srq-retry'
      gateway.dropCurrentConnection(1006)
      expect(() => captured[0]!.respond({ choice: 'once' })).toThrow(/not connected/i)

      await waitFor(() => client.reconnectCount === 1 && client.connected)
      // Re-deliver same request id after reconnect -> respond() succeeds now!
      const replyPromise = gateway.sendServerRequest('srq-retry', 'approval', { session_id: 's1', request_id: 'req-retry' })
      await waitFor(() => captured.length === 2)
      captured[1]!.respond({ choice: 'once' })
      expect(await replyPromise).toEqual({ id: 'srq-retry', result: { choice: 'once' } })
    } finally {
      await client.close()
    }
  })

  test('reconnects with fresh ticket (--recover) after unexpected drop and rejects in-flight RPCs', async () => {
    const gateway = createMockGateway({ canonical: true })
    gateway.onRpc('slow.call', () => new Promise(() => {
      // never resolves — should reject on socket drop
    }))

    const client = createHermesGatewayClient({
      attach: gateway.attach,
      WebSocketCtor: gateway.WebSocketCtor,
      heartbeatIntervalMs: 0,
      reconnectBaseMs: 15,
      reconnectMaxMs: 60,
    })

    let reconnectedCount = 0
    client.onReconnected(info => {
      reconnectedCount = info.reconnectCount
    })

    try {
      await client.connect()
      const inflight = client.request('slow.call', {})
      await waitFor(() => gateway.rpcCalls.some(c => c.method === 'slow.call'))

      gateway.dropCurrentConnection(1006, 'daemon restarted')
      await expect(inflight).rejects.toThrow(/closed/i)

      await waitFor(() => reconnectedCount === 1 && client.connected)
      expect(gateway.attachCalls).toEqual(['start', 'recover'])
      expect(gateway.sockets).toHaveLength(2)
      const capCalls = gateway.rpcCalls.filter(c => c.method === 'client.capabilities' && c.params.server_requests === true)
      expect(capCalls).toHaveLength(2)
      expect(capCalls.map(c => c.connectionIndex)).toEqual([0, 1])
    } finally {
      await client.close()
    }
  })

  test('detects dead socket via gateway.ping heartbeat timeout and triggers reconnect', async () => {
    let fakeNow = 10_000
    const gateway = createMockGateway({ canonical: true, answerHeartbeat: false })
    const client = createHermesGatewayClient({
      attach: gateway.attach,
      WebSocketCtor: gateway.WebSocketCtor,
      heartbeatIntervalMs: 15,
      heartbeatDeadlineMs: 25,
      reconnectBaseMs: 15,
      reconnectMaxMs: 30,
      now: () => fakeNow,
    })

    let reconnected = false
    client.onReconnected(() => {
      reconnected = true
    })

    try {
      await client.connect()
      // Advance fake clock past heartbeat deadline once first ping goes out
      await waitFor(() => gateway.heartbeatPings.length >= 1)
      fakeNow += 50
      gateway.answerHeartbeat = true

      await waitFor(() => reconnected && client.connected)
      expect(client.reconnectCount).toBe(1)
    } finally {
      await client.close()
    }
  })

  test('stops retrying immediately on non-recoverable GatewayAttachError and calls warn', async () => {
    const gateway = createMockGateway({ canonical: true })
    const warnings: string[] = []
    let permanentDisconnect = false

    const client = createHermesGatewayClient({
      attach: gateway.attach,
      WebSocketCtor: gateway.WebSocketCtor,
      warn: msg => warnings.push(msg),
      heartbeatIntervalMs: 0,
      reconnectBaseMs: 10,
      reconnectMaxMs: 20,
    })
    client.onDisconnected(info => {
      if (info.permanent) permanentDisconnect = true
    })

    try {
      await client.connect()
      gateway.nextAttachError = new GatewayAttachError('profile mismatch', {
        recoverable: false,
        exitCode: 4,
        reasonCode: 'profile_mismatch',
      })
      gateway.dropCurrentConnection(1006)

      await waitFor(() => permanentDisconnect)
      await new Promise(resolve => setTimeout(resolve, 40))

      // Exactly 1 initial start + 1 failed recover; no further retries.
      expect(gateway.attachCalls).toEqual(['start', 'recover'])
      expect(client.isPermanentlyFailed).toBe(true)
      expect(warnings.some(w => w.includes('profile mismatch'))).toBe(true)
    } finally {
      await client.close()
    }
  })

  test('enforces owner recovery budget (switches from recover to discover after limit)', async () => {
    const gateway = createMockGateway({ canonical: true })
    const client = createHermesGatewayClient({
      attach: gateway.attach,
      WebSocketCtor: gateway.WebSocketCtor,
      heartbeatIntervalMs: 0,
      reconnectBaseMs: 10,
      reconnectMaxMs: 20,
      ownerRecoveryLimit: 2,
      ownerRecoveryWindowMs: 60_000,
    })

    try {
      await client.connect()
      for (let i = 1; i <= 3; i++) {
        gateway.dropCurrentConnection(1006)
        await waitFor(() => client.reconnectCount === i && client.connected)
      }
      expect(gateway.attachCalls).toEqual(['start', 'recover', 'recover', 'discover'])
    } finally {
      await client.close()
    }
  })

  test('close() is idempotent and suppresses further reconnects', async () => {
    const gateway = createMockGateway({ canonical: true })
    const client = createHermesGatewayClient({
      attach: gateway.attach,
      WebSocketCtor: gateway.WebSocketCtor,
      heartbeatIntervalMs: 15,
      reconnectBaseMs: 10,
    })

    await client.connect()
    await client.close()
    await client.close()

    await new Promise(resolve => setTimeout(resolve, 40))
    expect(client.closed).toBe(true)
    expect(gateway.attachCalls).toEqual(['start'])
    await expect(client.request('ping', {})).rejects.toThrow(/closed/i)
  })

  test('maps JSON-RPC error frames into JsonRpcGatewayError with code and data', async () => {
    const gateway = createMockGateway({ canonical: true })
    gateway.onRpc('session.resume', () => {
      throw Object.assign(new Error('not_found'), { code: 4001, data: { reason: 'not_found' } })
    })

    const client = createHermesGatewayClient({
      attach: gateway.attach,
      WebSocketCtor: gateway.WebSocketCtor,
      heartbeatIntervalMs: 0,
    })

    try {
      let caught: unknown
      try {
        await client.request('session.resume', { session_id: 'missing' })
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(JsonRpcGatewayError)
      expect((caught as JsonRpcGatewayError).code).toBe(4001)
      expect((caught as JsonRpcGatewayError).data).toEqual({ reason: 'not_found' })
    } finally {
      await client.close()
    }
  })

  test('tolerates -32601 on client.capabilities but fails canonical connect on non--32601 errors or mid-handshake drop', async () => {
    const gateway1 = createMockGateway({ canonical: true })
    gateway1.onRpc('client.capabilities', () => {
      throw Object.assign(new Error('Method not found: client.capabilities'), { code: -32601 })
    })
    const client1 = createHermesGatewayClient({
      attach: gateway1.attach,
      WebSocketCtor: gateway1.WebSocketCtor,
      heartbeatIntervalMs: 0,
    })
    try {
      await client1.connect()
      expect(client1.connected).toBe(true)
      expect(client1.isCanonical).toBe(true)
    } finally {
      await client1.close()
    }

    const gateway2 = createMockGateway({ canonical: true })
    gateway2.onRpc('client.capabilities', () => {
      throw Object.assign(new Error('internal error'), { code: -32603 })
    })
    const client2 = createHermesGatewayClient({
      attach: gateway2.attach,
      WebSocketCtor: gateway2.WebSocketCtor,
      heartbeatIntervalMs: 0,
    })
    try {
      await expect(client2.connect()).rejects.toThrow(/internal error/i)
    } finally {
      await client2.close()
    }

    const gateway3 = createMockGateway({ canonical: true })
    gateway3.onRpc('client.capabilities', () => {
      gateway3.dropCurrentConnection(1006, 'dropped during capability handshake')
      return new Promise(() => {})
    })
    const client3 = createHermesGatewayClient({
      attach: gateway3.attach,
      WebSocketCtor: gateway3.WebSocketCtor,
      heartbeatIntervalMs: 0,
    })
    try {
      await expect(client3.connect()).rejects.toThrow(/closed/i)
    } finally {
      await client3.close()
    }
  })
})
