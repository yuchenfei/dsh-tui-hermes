/**
 * Hermes Agent external backend assembly (`tui.dsh/v1alpha1#Backend`).
 *
 * Phase 1 provides detection, manifest/registry identity, idempotent unload
 * teardown, and explicit placeholder `open()` semantics (Phase 2 wires the
 * shared `hermes-gateway-v1` WebSocket pool and live `AgentSession`).
 *
 * Zero import-time side effects: importing this module never spawns processes,
 * opens sockets, or touches disk.
 */
import type { AgentBackend, AgentSession, BackendDetection, BackendHost, OpenTarget } from './contracts/dsh-tui.js'
import { detectHermes } from './detect.js'

export const HERMES_BACKEND_ID = 'hermes'
export const HERMES_BACKEND_LABEL = 'Hermes'

/**
 * Idempotent process-wide teardown hook named by `dsh-plugin.json`'s
 * `spec.unloadExport`.
 *
 * Phase 1 has no open gateway pool yet; Phase 2 wires closing this client's
 * shared WebSocket connection pool here without closing remote Hermes sessions.
 */
export async function closeHermesGateway(): Promise<void> {
  // Intentionally a safe, idempotent no-op until Phase 2 introduces the WS pool.
}

function unimplementedOpenError(target: OpenTarget, host: BackendHost): Error {
  let locale: 'zh' | 'en' = 'en'
  try {
    locale = host.locale() === 'zh' ? 'zh' : 'en'
  } catch {
    locale = 'en'
  }
  if (target.kind === 'resume') {
    const message = locale === 'zh'
      ? `Hermes 后端尚未实现会话恢复（Phase 2 接入共享 Gateway 后支持）；未为会话 "${target.sessionId}" 新建替代会话。`
      : `Hermes backend session resume is not implemented yet (planned for Phase 2); refused to start a fresh session instead of "${target.sessionId}".`
    return new Error(message)
  }
  const message = locale === 'zh'
    ? 'Hermes 后端尚未实现会话创建（Phase 1 仅完成探测与宿主准入，Phase 2 接入共享 Gateway）。'
    : 'Hermes backend session creation is not implemented yet (Phase 1 covers detection and host admission; Phase 2 wires the shared gateway).'
  return new Error(message)
}

export const backend: AgentBackend = {
  id: HERMES_BACKEND_ID,
  descriptor: {
    label: HERMES_BACKEND_LABEL,
  },
  detect(host: BackendHost): Promise<BackendDetection> {
    return detectHermes(host)
  },
  async open(target: OpenTarget, host: BackendHost): Promise<AgentSession> {
    throw unimplementedOpenError(target, host)
  },
}
