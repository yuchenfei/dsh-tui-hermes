/**
 * Wire types and helpers for the Hermes shared gateway (`hermes-gateway-v1`).
 *
 * Verified against local `hermes-agent`:
 * - `apps/shared/src/gateway-contract.openrpc.json`
 * - `apps/shared/src/gateway-contract.generated.ts`
 * - `tui_gateway/contracts/canonical_sessions.py`
 * - `gateway/session_controls.py` & `gateway/session_pending_controls.py`
 *
 * Covers the Phase 2 core chat loop subset (attach, JSON-RPC 2.0 transport,
 * session lifecycle, streaming events, replay, and approval flows) for both
 * canonical (`/api/ws`) and legacy (`tui_gateway`) gateways.
 */

// ── Attach Grant & Errors ──────────────────────────────────────────────────

export type AttachMode = 'start' | 'recover' | 'discover'

export interface GatewayAttachEndpoint {
  readonly profile_id: string
  readonly instance_id: string
  readonly capabilities?: readonly string[]
}

/**
 * Result of `hermes gateway attach --json [--start | --recover]`.
 *
 * SECURITY: `ticket` and `protocols` carry a single-use bearer credential and
 * must NEVER be logged, serialized into errors, or passed to `host.debug`/`warn`.
 */
export interface GatewayAttachGrant {
  readonly url: string
  readonly protocol: string
  readonly protocols: readonly string[]
  readonly ticket: string
  readonly endpoint: GatewayAttachEndpoint
  readonly state?: string
  readonly client_code_sha?: string
}

export interface GatewayAttachErrorOptions {
  readonly recoverable: boolean
  readonly exitCode?: number
  readonly state?: string
  readonly reasonCode?: string
  readonly cause?: unknown
}

/**
 * Sanitized failure from `hermes gateway attach`. Never contains raw stdout,
 * tickets, or WebSocket subprotocol lists.
 */
export class GatewayAttachError extends Error {
  readonly recoverable: boolean
  readonly exitCode: number | undefined
  readonly state: string | undefined
  readonly reasonCode: string | undefined

  constructor(message: string, options: GatewayAttachErrorOptions) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'GatewayAttachError'
    this.recoverable = options.recoverable
    this.exitCode = options.exitCode
    this.state = options.state
    this.reasonCode = options.reasonCode
  }
}

// ── JSON-RPC 2.0 Transport Primitives ──────────────────────────────────────

export type JsonRpcId = number | string

export interface JsonRpcErrorPayload {
  readonly code?: number
  readonly message?: string
  readonly data?: unknown
}

export interface JsonRpcFrame {
  readonly jsonrpc?: string
  readonly id?: JsonRpcId | null
  readonly method?: string
  readonly params?: unknown
  readonly result?: unknown
  readonly error?: JsonRpcErrorPayload
}

export const JSON_RPC_METHOD_NOT_FOUND = -32601
export const JSON_RPC_INTERNAL_ERROR = -32603

export class JsonRpcGatewayError extends Error {
  readonly code: number | undefined
  readonly data: unknown

  constructor(message: string, options?: { readonly code?: number; readonly data?: unknown }) {
    super(message)
    this.name = 'JsonRpcGatewayError'
    this.code = options?.code
    this.data = options?.data
  }
}

export function jsonRpcErrorFromFrame(raw: unknown, fallbackMessage = 'Hermes RPC failed'): JsonRpcGatewayError {
  if (raw !== null && typeof raw === 'object') {
    const rec = raw as JsonRpcErrorPayload
    const message = typeof rec.message === 'string' && rec.message.trim() !== ''
      ? rec.message
      : fallbackMessage
    return new JsonRpcGatewayError(message, {
      ...(typeof rec.code === 'number' ? { code: rec.code } : {}),
      ...(rec.data !== undefined ? { data: rec.data } : {}),
    })
  }
  return new JsonRpcGatewayError(fallbackMessage)
}

export function jsonRpcErrorReason(error: unknown): string | undefined {
  if (!(error instanceof JsonRpcGatewayError)) return undefined
  if (error.data === null || typeof error.data !== 'object') return undefined
  const reason = (error.data as { readonly reason?: unknown }).reason
  return typeof reason === 'string' ? reason : undefined
}

const UNDELIVERED_CORRECTION_REASONS = new Set([
  'execution_not_ready',
  'stale_generation',
  'unsupported_control',
])

export function isUndeliveredCorrectionRefusal(error: unknown): boolean {
  const reason = jsonRpcErrorReason(error)
  return reason !== undefined && UNDELIVERED_CORRECTION_REASONS.has(reason)
}

export function isMethodNotFoundError(error: unknown): boolean {
  return error instanceof JsonRpcGatewayError && error.code === JSON_RPC_METHOD_NOT_FOUND
}

export function isNotFoundError(error: unknown): boolean {
  if (!(error instanceof JsonRpcGatewayError)) return false
  const reason = jsonRpcErrorReason(error)
  if (reason === 'not_found' || reason === 'session_not_found') return true
  return /not[\s_-]?found/iu.test(error.message)
}

// ── Secret / URL Redaction ─────────────────────────────────────────────────

const USERINFO_FALLBACK_RE = /^([a-z][a-z0-9+.-]*:\/\/)[^/?#@]*@/iu

/** Strip credentials and query parameters before logging any gateway URL. */
export function redactUrl(raw: string): string {
  if (!raw) return raw
  try {
    const url = new URL(raw)
    const userInfo = url.username || url.password ? '***@' : ''
    const query = url.search ? '?***' : ''
    return `${url.protocol}//${userInfo}${url.host}${url.pathname}${query}`
  } catch {
    const noUserInfo = raw.replace(USERINFO_FALLBACK_RE, '$1***@')
    const queryIdx = noUserInfo.indexOf('?')
    return queryIdx >= 0 ? `${noUserInfo.slice(0, queryIdx)}?***` : noUserInfo
  }
}

// ── Server → Client Requests ───────────────────────────────────────────────

export interface ServerRequestParams {
  readonly session_id?: string
  readonly [key: string]: unknown
}

export interface ServerRequest<
  M extends string = string,
  P extends ServerRequestParams = ServerRequestParams,
> {
  readonly id: string
  readonly method: M
  readonly params: P
  /** Send a JSON-RPC result response. Idempotent: first call wins. */
  readonly respond: (result: Record<string, unknown>) => void
  /** Send a JSON-RPC error response. Idempotent: first call wins. */
  readonly fail: (code: number, message: string) => void
  /** True when re-delivered from `open_requests` on reconnect/resume. */
  readonly replayed?: boolean
}

export interface OpenRequestEntry {
  readonly id: string
  readonly method: string
  readonly params?: Record<string, unknown> | null
}

// ── Runtime Discovery & Gateway Ready ──────────────────────────────────────

export interface SessionCreateContract {
  readonly sources: readonly string[]
  readonly parameters: readonly string[]
}

export interface RuntimeDescribeResult {
  readonly instance_id?: string
  readonly profile_id?: string
  readonly authority_epoch?: number
  readonly capabilities?: readonly string[]
  readonly session_create?: SessionCreateContract
}

export interface GatewayReadyPayload {
  readonly change_events?: boolean
  readonly replay_epoch?: string
  readonly heartbeat?: boolean | null
  readonly session_authority?: boolean | null
}

// ── Session Lifecycle RPCs ─────────────────────────────────────────────────

export interface SessionLiveInfo {
  readonly model?: string
  readonly provider?: string
  readonly reasoning_effort?: string
  readonly reasoning_effort_wire?: string
  readonly service_tier?: string
  readonly fast?: boolean
  readonly yolo?: boolean
  readonly approval_mode?: string
  readonly cwd?: string
  readonly branch?: string | null
  readonly running?: boolean
  readonly turn_started_at?: number | null
  readonly title?: string | null
  readonly stored_session_id?: string | null
  readonly context_window?: number | null
  readonly context_max?: number | null
  readonly execution_epoch?: string
  readonly execution_generation?: number
  readonly execution_state?: string
  readonly pending_submissions?: readonly CanonicalPendingAdmission[]
  readonly pending?: readonly CanonicalPendingAdmission[]
}

export interface CanonicalPendingAdmission {
  readonly admission_id?: string
  readonly input_id?: string
  readonly text?: string
  readonly user?: string
  readonly status?: string
  readonly steering?: boolean | null
  readonly outcome?: string | null
}

export type ApprovalChoice = 'once' | 'session' | 'always' | 'deny'

export interface CanonicalApprovalPrompt {
  readonly kind?: 'approval' | 'clarify'
  readonly prompt_id: string
  readonly execution_generation?: number
  readonly execution_epoch?: string
  readonly command?: string | null
  readonly description?: string | null
  readonly choices?: readonly string[]
  readonly allow_permanent?: boolean | null
  readonly allow_session?: boolean | null
  readonly smart_denied?: boolean | null
  readonly edit?: unknown
  readonly timeout_s?: number | null
}

export interface PendingApproval {
  readonly request_id: string
  readonly command?: string | null
  readonly description?: string | null
  readonly choices?: readonly string[] | null
  readonly allow_permanent?: boolean | null
  readonly allow_session?: boolean | null
  readonly smart_denied?: boolean | null
  readonly tool_name?: string | null
  readonly kind?: string | null
  readonly path?: string | null
  readonly access?: string | null
  readonly host?: string | null
  readonly label?: string | null
  readonly risk?: string | null
}

export interface LiveSessionSnapshot {
  readonly session_id: string
  readonly stored_session_id?: string | null
  readonly message_count?: number
  readonly messages?: readonly Record<string, unknown>[]
  readonly display_messages?: readonly Record<string, unknown>[]
  readonly info?: SessionLiveInfo | null
  readonly running?: boolean | null
  readonly status?: string | null
  readonly authority_epoch?: number | null
  readonly replay_epoch?: string | null
  readonly last_sequence?: number | null
  readonly subscription_id?: string | null
  readonly revision?: number | null
  readonly execution_generation?: number | null
  readonly pending?: readonly CanonicalPendingAdmission[] | null
  readonly prompts?: readonly CanonicalApprovalPrompt[] | null
  readonly pending_approval?: PendingApproval | null
  readonly open_requests?: readonly OpenRequestEntry[] | null
}

export interface SessionCreateParams {
  readonly request_id?: string
  readonly source?: 'cli' | 'tui' | 'gui' | 'acp' | 'tool' | 'oneshot'
  readonly cwd?: string
  readonly cwd_explicit?: boolean
  readonly close_on_disconnect?: boolean
  readonly client?: { readonly name: string; readonly version?: string }
}

export interface SessionResumeParams {
  readonly session_id: string
  readonly close_on_disconnect?: boolean
  readonly display_projection?: boolean
}

export interface SessionDetachParams {
  readonly session_id: string
  readonly subscription_id: string
}

// ── Replay RPC (`session.events.since`) ────────────────────────────────────

export interface SessionEventsSinceParams {
  readonly session_id: string
  readonly last_seen?: number
  readonly last_sequence?: number
  readonly replay_epoch?: string
}

export interface SessionEventsSinceResult {
  readonly events: readonly GatewayEventEnvelope[]
  readonly latest_seq: number
  readonly last_sequence?: number
  readonly truncated: boolean
  readonly snapshot_required?: boolean
  readonly count: number
  readonly epoch: string
  readonly replay_epoch?: string
  readonly open_requests?: readonly OpenRequestEntry[] | null
}

// ── Prompt / Steer / Interrupt RPCs ────────────────────────────────────────

export interface PromptSubmitParams {
  readonly session_id: string
  readonly text: string
  readonly input_id?: string
  readonly queued?: boolean
}

export interface PromptSubmitResult {
  readonly status?: string | null
  readonly admission_id?: string | null
  readonly input_id?: string | null
  readonly execution_generation?: number | null
  readonly authority_epoch?: number | null
  readonly voice_stopped?: boolean | null
}

export interface SessionSteerParams {
  readonly session_id: string
  readonly text: string
  readonly execution_generation?: number
}

export interface SessionSteerResult {
  readonly status?: 'queued' | 'redirected' | 'rejected' | string
  readonly text?: string
  readonly execution_generation?: number
  readonly authority_epoch?: number
  readonly delivered?: boolean | null
  readonly voice_stopped?: boolean | null
}

export interface SessionInterruptParams {
  readonly session_id: string
  readonly execution_generation?: number
}

export interface SessionInterruptResult {
  readonly status?: string
  readonly interrupted?: boolean | null
  readonly execution_generation?: number | null
  readonly execution_state?: string | null
}

// ── Approval RPCs ──────────────────────────────────────────────────────────

export interface ApprovalPendingParams {
  readonly session_id: string
}

export interface ApprovalPendingResult {
  readonly approvals: readonly PendingApproval[]
}

export interface CanonicalApprovalRespondParams {
  readonly session_id: string
  readonly execution_generation: number
  readonly prompt_id: string
  readonly choice: ApprovalChoice
}

export interface LegacyApprovalRespondParams {
  readonly session_id: string
  readonly request_id?: string
  readonly choice: ApprovalChoice
  readonly reason?: string
}

export interface ApprovalRespondResult {
  readonly status?: 'resolved' | 'already_resolved' | string
  readonly prompt_id?: string
  readonly resolved?: number
}

// ── Gateway Event Envelope & Payloads ──────────────────────────────────────

export interface HermesUsage {
  readonly prompt_tokens?: number | null
  readonly completion_tokens?: number | null
  readonly input_tokens?: number | null
  readonly output_tokens?: number | null
  readonly total_tokens?: number | null
  readonly cache_read_tokens?: number | null
  readonly cache_write_tokens?: number | null
  readonly cache_creation_tokens?: number | null
  readonly context_window?: number | null
  readonly cost_usd?: number | null
}

export interface MessageStartPayload {
  readonly display_kind?: string | null
  readonly display_text?: string | null
  readonly notification_category?: string | null
  readonly text?: string | null
  readonly turn_id?: string | null
}

export interface MessageDeltaPayload {
  readonly text: string | null
  readonly rendered?: string | null
  readonly verbose?: boolean | null
  readonly turn_id?: string | null
  readonly segment?: number | null
  readonly offset?: number | null
}

export interface MessageInterimPayload {
  readonly text: string
  readonly already_streamed?: boolean
  readonly turn_id?: string | null
  readonly segment?: number | null
}

export interface MessageCompletePayload {
  readonly text?: unknown
  readonly usage?: HermesUsage | null
  readonly status?: string | null
  readonly reasoning?: string | null
  readonly warning?: string | null
  readonly response_reused?: boolean | null
  readonly failure_reason?: string | null
  readonly error?: string | null
  readonly partial?: boolean | null
  readonly paused?: boolean | null
  readonly interrupted?: boolean | null
}

export interface StreamDeltaPayload {
  readonly text?: string | null
  readonly delta?: string | null
  readonly turn_id?: string | null
  readonly segment?: number | null
  readonly offset?: number | null
}

export interface ToolStartPayload {
  readonly tool_id: string
  readonly name: string
  readonly context?: string | null
  readonly args?: Record<string, unknown> | null
  readonly args_text?: string | null
  readonly preview?: string | null
}

export interface ToolGeneratingPayload {
  readonly name: string
  readonly tool_id?: string | null
}

export interface ToolProgressPayload {
  readonly tool_id: string
  readonly name?: string
  readonly progress?: number
  readonly total?: number | null
  readonly percent?: number | null
  readonly message?: string | null
}

export interface ToolCompletePayload {
  readonly tool_id: string
  readonly name?: string
  readonly args?: Record<string, unknown> | null
  readonly duration_s?: number | null
  readonly result?: unknown
  readonly summary?: string | null
  readonly result_text?: string | null
  readonly is_error?: boolean | null
  readonly error?: string | null
}

export interface StatusUpdatePayload {
  readonly kind?: string
  readonly text?: string
  readonly status?: string
}

export interface SessionTitlePayload {
  readonly title?: string
  readonly session_id?: string
}

export interface SessionUsagePayload {
  readonly usage?: HermesUsage | null
  readonly prompt_tokens?: number | null
  readonly completion_tokens?: number | null
  readonly input_tokens?: number | null
  readonly output_tokens?: number | null
  readonly total_tokens?: number | null
  readonly cache_read_tokens?: number | null
  readonly cache_write_tokens?: number | null
  readonly context_window?: number | null
}

export interface SessionReclaimedPayload {
  readonly session_id?: string
  readonly stored_session_id?: string
  readonly reason?: string
}

export interface SessionReplayGapPayload {
  readonly latest_seq?: number
  readonly replay_epoch?: string
}

export interface ApprovalRequestParams extends ServerRequestParams {
  readonly session_id?: string
  readonly request_id: string
  readonly command?: string
  readonly description?: string
  readonly choices?: readonly string[]
  readonly allow_permanent?: boolean | null
  readonly allow_session?: boolean | null
  readonly smart_denied?: boolean | null
  readonly tool_name?: string | null
  readonly kind?: string | null
  readonly path?: string | null
  readonly access?: string | null
  readonly host?: string | null
  readonly label?: string | null
  readonly risk?: string | null
  readonly edit?: unknown
}

export interface ApprovalCancelledPayload {
  readonly session_id?: string
  readonly stored_session_id?: string
  readonly reason?: string
  readonly cancelled_count?: number
  readonly request_ids?: readonly string[]
}

export interface ApprovalSettledPayload {
  readonly prompt_id: string
  readonly execution_generation?: number
  readonly outcome?: string
}

export interface RequestCancelPayload {
  readonly id: string
  readonly method?: string
  readonly reason?: string
}

export interface ErrorPayload {
  readonly message?: string
}

export interface NoticePayload {
  readonly message?: string
}

export interface GatewayEventEnvelope {
  readonly type: string
  readonly payload?: unknown
  readonly seq?: number
  readonly session_id?: string
  readonly replay_epoch?: string
  readonly authority_epoch?: number
  readonly execution_generation?: number
  readonly admission_id?: string
  readonly replayed?: boolean
}
