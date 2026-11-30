/**
 * Process-wide shared `HermesGatewayClient` connection pool.
 *
 * Multiple live sessions (and Phase 3 catalog queries) in the same profile home
 * share one WebSocket connection. `closeHermesGatewayPool()` is idempotent and
 * closes only this client's pooled sockets — never calling `session.close`.
 *
 * Zero import-time side effects: the pool stays empty until `acquireHermesGateway`
 * is called.
 */
import type { BackendHost } from '../contracts/dsh-tui.js'
import { resolveHermesHome } from '../detect.js'
import { attachHermesGateway, type AttachHermesOptions } from './attach.js'
import type { AttachMode } from './rpc-types.js'
import {
  createHermesGatewayClient,
  type HermesGatewayClient,
  type HermesGatewayClientOptions,
} from './ws-client.js'

interface PoolEntry {
  readonly key: string
  readonly client: HermesGatewayClient
  host: BackendHost
  env: NodeJS.ProcessEnv
  refs: number
}

export interface GatewayLease {
  readonly client: HermesGatewayClient
  readonly key: string
  readonly release: () => void
}

export interface AcquireGatewayOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly attachOptions?: Omit<AttachHermesOptions, 'mode' | 'env' | 'host'>
  readonly clientOptions?: Partial<Omit<HermesGatewayClientOptions, 'attach'>>
  /** Override pool key (primarily for isolated tests). */
  readonly poolKey?: string
}

const pool = new Map<string, PoolEntry>()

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

/**
 * Acquire a reference-counted lease on the shared `HermesGatewayClient` for the
 * active Hermes profile home (`HERMES_HOME` / `HERMES_PROFILE`).
 */
export function acquireHermesGateway(
  host: BackendHost,
  options: AcquireGatewayOptions = {},
): GatewayLease {
  const env = options.env ?? process.env
  const key = options.poolKey ?? resolveHermesHome(env)
  let entry = pool.get(key)

  if (entry === undefined || entry.client.closed || entry.client.isPermanentlyFailed) {
    const state = { host, env }
    const client = createHermesGatewayClient({
      attach: (mode: AttachMode) => attachHermesGateway({
        ...options.attachOptions,
        mode,
        env: state.env,
        host: state.host,
      }),
      debug: message => safeDebug(state.host, message),
      warn: message => safeWarn(state.host, message),
      ...options.clientOptions,
    })

    entry = {
      key,
      client,
      get host() { return state.host },
      set host(next: BackendHost) { state.host = next },
      get env() { return state.env },
      set env(next: NodeJS.ProcessEnv) { state.env = next },
      refs: 0,
    }
    const createdEntry = entry
    client.onDisconnected(({ permanent }) => {
      if (permanent && pool.get(key) === createdEntry) {
        pool.delete(key)
      }
    })
    pool.set(key, entry)
  } else {
    entry.host = host
    entry.env = env
  }

  entry.refs += 1
  const leasedEntry = entry
  let released = false

  return {
    client: leasedEntry.client,
    key,
    release: () => {
      if (released) return
      released = true
      leasedEntry.refs = Math.max(0, leasedEntry.refs - 1)
    },
  }
}

/** Number of pooled gateway connections currently tracked (for diagnostics & tests). */
export function activeGatewayPoolSize(): number {
  return pool.size
}

/**
 * Idempotent process-wide teardown hook wired to `closeHermesGateway()`.
 * Closes every pooled WebSocket connection and clears the pool; safe to call
 * repeatedly or before any connection was ever opened.
 */
export async function closeHermesGatewayPool(): Promise<void> {
  if (pool.size === 0) return
  const entries = [...pool.values()]
  pool.clear()
  await Promise.all(entries.map(entry => entry.client.close().catch(() => undefined)))
}
