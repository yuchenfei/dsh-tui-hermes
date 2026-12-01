/**
 * Hermes Agent external backend assembly (`tui.dsh/v1alpha1#Backend`).
 *
 * Phase 2 wires the shared `hermes-gateway-v1` WebSocket pool, live
 * `AgentSession` (streaming chat loop, tool calls, approvals, reconnect &
 * replay), host-scoped `launch.sessionPrefs`, and idempotent teardown.
 *
 * Zero import-time side effects: importing this module never spawns processes,
 * opens sockets, or touches disk.
 */
import type { AgentBackend, AgentSession, BackendDetection, BackendHost, OpenTarget } from './contracts/dsh-tui.js'
import { createHermesSessionCatalog } from './catalog/catalog.js'
import { detectHermes } from './detect.js'
import { closeHermesGatewayPool } from './hermes/pool.js'
import { createHermesSessionPrefs, hermesResumeCommand } from './prefs.js'
import { openHermesSession } from './session/session.js'

export const HERMES_BACKEND_ID = 'hermes'
export const HERMES_BACKEND_LABEL = 'Hermes'

/**
 * Idempotent process-wide teardown hook named by `dsh-plugin.json`'s
 * `spec.unloadExport`.
 *
 * Closes only this client's pooled WebSocket connections without calling
 * `session.close` on remote shared Hermes sessions.
 */
export async function closeHermesGateway(): Promise<void> {
  await closeHermesGatewayPool()
}

export const backend: AgentBackend = {
  id: HERMES_BACKEND_ID,
  descriptor: {
    label: HERMES_BACKEND_LABEL,
  },
  detect(host: BackendHost): Promise<BackendDetection> {
    return detectHermes(host)
  },
  open(target: OpenTarget, host: BackendHost): Promise<AgentSession> {
    return openHermesSession(target, host)
  },
  catalog: createHermesSessionCatalog(),
  launch: {
    sessionPrefs(host: BackendHost) {
      return createHermesSessionPrefs(host)
    },
    resumeCommand(sessionId: string): string {
      return hermesResumeCommand(sessionId)
    },
  },
}
