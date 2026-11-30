import { describe, expect, test } from 'bun:test'
import type { BackendHost } from '../../src/contracts/dsh-tui.js'
import { acquireHermesGateway, activeGatewayPoolSize, closeHermesGatewayPool } from '../../src/hermes/pool.js'
import { createMockGateway } from '../helpers/mock-gateway.js'

function makeHost(): BackendHost {
  return {
    cwd: '/workspace/app',
    locale: () => 'en',
    debug: () => undefined,
    warn: () => undefined,
  }
}

describe('Hermes gateway pool', () => {
  test('reuses one GatewayClient per profile home and closes idempotently', async () => {
    await closeHermesGatewayPool()
    const gateway = createMockGateway({ canonical: true })
    const host = makeHost()

    const lease1 = acquireHermesGateway(host, {
      poolKey: 'pool-test-reuse',
      clientOptions: { WebSocketCtor: gateway.WebSocketCtor, heartbeatIntervalMs: 0 },
      attachOptions: {
        resolveExecutable: async () => ({ path: 'hermes', source: 'env' }),
        execCommand: async () => ({
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify(await gateway.attach('start')),
        }),
      },
    })
    const lease2 = acquireHermesGateway(host, { poolKey: 'pool-test-reuse' })

    expect(lease1.client).toBe(lease2.client)
    expect(activeGatewayPoolSize()).toBe(1)

    await lease1.client.connect()
    expect(lease1.client.connected).toBe(true)

    lease1.release()
    lease1.release() // idempotent release
    lease2.release()
    expect(lease1.client.connected).toBe(true)

    await closeHermesGatewayPool()
    await closeHermesGatewayPool() // idempotent teardown
    expect(activeGatewayPoolSize()).toBe(0)
    expect(lease1.client.closed).toBe(true)
  })

  test('evicts a permanently failed client so a later acquire creates a fresh client', async () => {
    await closeHermesGatewayPool()
    const host = makeHost()
    let failAttach = true

    const lease1 = acquireHermesGateway(host, {
      poolKey: 'pool-test-evict',
      clientOptions: {
        heartbeatIntervalMs: 0,
      },
      attachOptions: {
        resolveExecutable: async () => (failAttach ? undefined : { path: 'hermes', source: 'env' }),
      },
    })

    await expect(lease1.client.connect()).rejects.toThrow(/not found|not installed/i)
    lease1.release()
    expect(activeGatewayPoolSize()).toBe(0)

    failAttach = false
    const gateway = createMockGateway({ canonical: true })
    const lease2 = acquireHermesGateway(host, {
      poolKey: 'pool-test-evict',
      clientOptions: { WebSocketCtor: gateway.WebSocketCtor, heartbeatIntervalMs: 0 },
      attachOptions: {
        resolveExecutable: async () => ({ path: 'hermes', source: 'env' }),
        execCommand: async () => ({
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify(await gateway.attach('start')),
        }),
      },
    })

    expect(lease2.client).not.toBe(lease1.client)
    await lease2.client.connect()
    expect(lease2.client.connected).toBe(true)

    lease2.release()
    await closeHermesGatewayPool()
  })
})
