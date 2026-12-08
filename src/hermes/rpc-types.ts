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

export interface MutationFenceHint {
  readonly reason: 'revision_conflict' | 'stale_generation'
  readonly revision?: number
  readonly executionGeneration?: number
}

export function extractMutationFence(error: unknown): MutationFenceHint | undefined {
  if (!(error instanceof JsonRpcGatewayError)) return undefined
  if (error.data === null || typeof error.data !== 'object') return undefined
  const data = error.data as {
    readonly reason?: unknown
    readonly revision?: unknown
    readonly execution_generation?: unknown
  }
  if (data.reason !== 'revision_conflict' && data.reason !== 'stale_generation') return undefined
  return {
    reason: data.reason,
    ...(typeof data.revision === 'number' && Number.isFinite(data.revision) ? { revision: data.revision } : {}),
    ...(typeof data.execution_generation === 'number' && Number.isFinite(data.execution_generation)
      ? { executionGeneration: data.execution_generation }
      : {}),
  }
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
  readonly model?: string | null
  readonly provider?: string | null
  readonly reasoning_effort?: string | null
  readonly reasoning_effort_wire?: string | null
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
  readonly question?: string | null
  readonly multi_select?: boolean | null
  readonly timeout_s?: number | null
}

export interface CanonicalClarifyPrompt {
  readonly kind?: 'clarify'
  readonly prompt_id: string
  readonly execution_generation?: number
  readonly question?: string | null
  readonly choices?: readonly string[] | null
  readonly multi_select?: boolean | null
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
  readonly client_env?: Readonly<Record<string, string>>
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

export interface PromptAttachment {
  readonly path: string
  readonly mime: string
}

export interface PromptSubmitParams {
  readonly session_id: string
  readonly text: string
  readonly input_id?: string
  readonly submission_id?: string
  readonly queued?: boolean
  readonly attachments?: readonly PromptAttachment[]
  readonly clarify_batch?: boolean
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
  readonly cache_hit_pct?: number | null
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
  readonly inline_diff?: string | null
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

// ── Phase 3: Catalog, Projects & History ───────────────────────────────────

export interface ProjectFolderInfo {
  readonly path: string
  readonly label?: string | null
  readonly is_primary?: boolean | null
  readonly added_at?: number | null
}

export interface ProjectInfo {
  readonly id: string
  readonly slug: string
  readonly name: string
  readonly created_at: number
  readonly description?: string | null
  readonly icon?: string | null
  readonly color?: string | null
  readonly board_slug?: string | null
  readonly primary_path?: string | null
  readonly archived?: boolean | null
  readonly folders?: readonly ProjectFolderInfo[] | null
}

export interface ProjectsForCwdResult {
  readonly project?: ProjectInfo | null
  readonly cwd: string
  readonly branch?: string | null
}

export interface ProjectSessionRow {
  readonly id: string
  readonly title?: string | null
  readonly preview?: string | null
  readonly source?: string | null
  readonly model?: string | null
  readonly cwd?: string | null
  readonly git_branch?: string | null
  readonly git_repo_root?: string | null
  readonly parent_session_id?: string | null
  readonly _lineage_root_id?: string | null
  readonly _reset_from?: string | null
  readonly _branched_from?: string | null
  readonly _lineage_ids?: readonly string[] | null
  readonly profile?: string | null
  readonly started_at?: number | null
  readonly last_active?: number | null
  readonly ended_at?: number | null
  readonly message_count?: number | null
  readonly tool_call_count?: number | null
  readonly input_tokens?: number | null
  readonly output_tokens?: number | null
  readonly archived?: boolean | null
  readonly is_active?: boolean | null
}

export interface ProjectTreeGroup {
  readonly id: string
  readonly label: string
  readonly path?: string | null
  readonly isMain?: boolean | null
  readonly isKanban?: boolean | null
  readonly isGit?: boolean | null
  readonly sessions?: readonly ProjectSessionRow[] | null
}

export interface ProjectTreeRepo {
  readonly id: string
  readonly label: string
  readonly path?: string | null
  readonly groups?: readonly ProjectTreeGroup[] | null
  readonly sessionCount?: number | null
}

export interface ProjectTreeNode {
  readonly id: string
  readonly label: string
  readonly path?: string | null
  readonly repos?: readonly ProjectTreeRepo[] | null
  readonly previewSessions?: readonly ProjectSessionRow[] | null
  readonly sessionIds?: readonly string[] | null
  readonly sessionCount?: number | null
  readonly lastActive?: number | null
}

export interface ProjectsProjectSessionsResult {
  readonly project?: ProjectTreeNode | null
}

export interface LegacySessionListRow {
  readonly id: string
  readonly title?: string | null
  readonly preview?: string | null
  readonly started_at?: number | null
  readonly message_count?: number | null
  readonly source?: string | null
  readonly resolved_id?: string | null
  readonly live_message_count?: number | null
  readonly _lineage_root_id?: string | null
  readonly cwd?: string | null
  readonly model?: string | null
  readonly archived?: boolean | null
}

export interface CanonicalSessionListRow {
  readonly session_id: string
  readonly id: string
  readonly title: string
  readonly source?: string | null
  readonly started_at?: number | null
  readonly message_count: number
  readonly running: boolean
  readonly model?: string | null
  readonly resolved_id?: string | null
  readonly root_title?: string | null
  readonly preview?: string | null
  readonly last_reply?: string | null
  readonly cwd?: string | null
  readonly git_branch?: string | null
  readonly workspace?: string | null
  readonly last_active_at?: number | null
  readonly pinned?: boolean | null
  readonly archived?: boolean | null
  readonly parent_session_id?: string | null
  readonly _branched_from?: string | null
}

export interface SessionListResult {
  readonly scope?: 'live' | 'stored'
  readonly sessions: readonly (CanonicalSessionListRow | LegacySessionListRow)[]
  readonly next_cursor?: string | null
}

export interface TranscriptToolLabel {
  readonly kind: 'connector' | 'mcp' | 'tool' | string
  readonly app?: string
  readonly action?: string
  readonly emoji?: string
  readonly text?: string
  readonly name?: string
  readonly preview?: string
}

export interface TranscriptToolCall {
  readonly id?: string
  readonly type?: string
  readonly name?: string
  readonly arguments?: unknown
  readonly function?: {
    readonly name?: string
    readonly arguments?: unknown
  }
}

export interface TranscriptMessage {
  readonly role: string
  readonly text?: string | null
  readonly content?: unknown
  readonly reasoning?: string | null
  readonly tool_call_id?: string | null
  readonly tool_calls?: readonly TranscriptToolCall[] | null
  readonly display_kind?: string | null
  readonly name?: string | null
  readonly context?: string | null
  readonly timestamp?: number | null
  readonly row_id?: number | null
  readonly display_metadata?: Record<string, unknown> | null
  readonly args?: Record<string, unknown> | null
  readonly labels?: readonly TranscriptToolLabel[] | null
  readonly is_error?: boolean | null
  readonly error?: string | null
  readonly row_kind?: 'message' | 'compaction' | string | null
  readonly compacted_messages?: number | null
  readonly truncated?: boolean | null
  readonly [key: string]: unknown
}

export function transcriptNotificationKind(displayKind: string | null | undefined, text: string) {
  if (/^\[ASYNC DELEGATION(?:\s+BATCH)?\s+COMPLETE\b/u.test(text.trimStart())) {
    return 'async_delegation_complete'
  }
  switch (displayKind) {
    case 'async_delegation_complete':
    case 'process_complete':
    case 'auto_continue':
    case 'model_switch':
    case 'personality_switch':
    case 'internal_notification':
      return displayKind
  }
  return undefined
}

export interface SessionHistoryResult {
  readonly count?: number
  readonly messages: readonly TranscriptMessage[]
}

export interface StoredTranscriptParams {
  readonly session_id: string
  readonly subagent_id?: string
  readonly cursor?: string
  readonly limit?: number
  readonly order?: 'oldest' | 'latest'
}

export interface StoredTranscriptResult {
  readonly session_id: string
  readonly rows: readonly TranscriptMessage[]
  readonly next_cursor?: string | null
  readonly reset?: boolean
  readonly subagent_id?: string | null
  readonly available?: boolean | null
  readonly running?: boolean | null
  readonly child_session_id?: string | null
}

// ── Phase 3: Clarify / Questions ───────────────────────────────────────────

export interface ClarifyRespondParams {
  readonly session_id: string
  readonly execution_generation: number
  readonly prompt_id: string
  readonly answer: string
}

export interface ClarifyRespondResult {
  readonly status?: 'resolved' | 'already_resolved' | string
  readonly prompt_id?: string
}

export interface ClarifySettledPayload {
  readonly prompt_id: string
  readonly execution_generation?: number
}

export interface ClarifyQuestionSpec {
  readonly qid: string
  readonly question: string
  readonly choices?: readonly string[] | null
  readonly multi_select?: boolean | null
}

export interface ClarifyServerRequestParams extends ServerRequestParams {
  readonly session_id?: string
  readonly questions: readonly ClarifyQuestionSpec[]
  readonly answers?: Readonly<Record<string, string | null>> | null
}

export interface ClarifyLockParams {
  readonly request_id: string
  readonly question_id: string
  readonly answer?: unknown
  readonly profile?: string
}

export interface ClarifyLockResult {
  readonly status?: 'ok' | 'expired' | string
  readonly remaining?: readonly string[] | null
}

// ── Phase 3: Canonical Mutations & Session Ops ─────────────────────────────

export interface SessionMutateParams {
  readonly session_id: string
  readonly request_id: string
  readonly expected_revision: number
  readonly operation: string
  readonly payload: Record<string, unknown>
  readonly expected_generation?: number
}

export interface CompressionSummary {
  readonly noop?: boolean | null
  readonly aborted?: boolean | null
  readonly refused_would_grow?: boolean | null
  readonly fallback_used?: boolean | null
  readonly headline?: string | null
  readonly token_line?: string | null
  readonly note?: string | null
  readonly before_tokens?: number | null
  readonly after_tokens?: number | null
}

export interface SessionMutateResult {
  readonly session_id?: string
  readonly operation?: string
  readonly revision?: number | null
  readonly execution_generation?: number | null
  readonly status?: string | null
  readonly title?: string | null
  readonly archived?: boolean | null
  readonly model?: string | null
  readonly provider?: string | null
  readonly effort?: string | null
  readonly confirm_required?: boolean | null
  readonly confirm?: string | null
  readonly confirm_message?: string | null
  readonly target_model?: string | null
  readonly target_provider?: string | null
  readonly target_session_id?: string | null
  readonly previous_target_session_id?: string | null
  readonly branched_session_id?: string | null
  readonly copied_messages?: number | null
  readonly message_count?: number | null
  readonly summary?: CompressionSummary | null
  readonly before_tokens?: number | null
  readonly after_tokens?: number | null
  readonly lines?: readonly string[] | null
}

export interface SessionCompressResult {
  readonly status?: 'compressed' | 'aborted' | 'pending' | string | null
  readonly removed?: number | null
  readonly before_messages?: number | null
  readonly after_messages?: number | null
  readonly before_tokens?: number | null
  readonly after_tokens?: number | null
  readonly summary?: CompressionSummary | null
  readonly compressed?: boolean | null
  readonly message?: string | null
}

export interface SessionBranchResult {
  readonly session_id: string
  readonly stored_session_id?: string | null
  readonly title?: string | null
  readonly parent?: string | null
  readonly message_count?: number | null
}

export interface SessionTitleResult {
  readonly title?: string | null
  readonly session_key?: string | null
  readonly pending?: boolean | null
}

export interface SessionArchiveResult {
  readonly archived?: boolean
  readonly session_key?: string
}

export interface PromptBtwResult {
  readonly task_id: string
}

export interface BtwCompletePayload {
  readonly task_id: string
  readonly question?: string
  readonly text: string
}

// ── Phase 3: Models, Effort & Commands ─────────────────────────────────────

export interface ModelPricing {
  readonly input?: string | null
  readonly output?: string | null
  readonly free?: boolean | null
  readonly cache?: string | null
}

export interface ModelCapabilities {
  readonly fast?: boolean | null
  readonly reasoning?: boolean | null
  readonly ultrafast?: boolean | null
  readonly daybreak?: boolean | null
  readonly can_disable_reasoning?: boolean | null
}

export interface ModelOptionProvider {
  readonly slug: string
  readonly name: string
  readonly models?: readonly string[] | null
  readonly is_current?: boolean | null
  readonly authenticated?: boolean | null
  readonly featured_models?: readonly string[] | null
  readonly unavailable_models?: readonly string[] | null
  readonly pricing?: Readonly<Record<string, ModelPricing>> | null
  readonly capabilities?: Readonly<Record<string, ModelCapabilities>> | null
}

export interface ModelOptionsResult {
  readonly providers: readonly ModelOptionProvider[]
  readonly model?: string | null
  readonly provider?: string | null
}

export interface ConfigGetResult {
  readonly key?: string
  readonly value?: unknown
  readonly display?: string | null
}

export interface ConfigSetResult {
  readonly key?: string
  readonly value?: unknown
  readonly warning?: string | null
  readonly confirm_required?: boolean | null
  readonly confirm_message?: string | null
  readonly scope?: string | null
  readonly deferred?: boolean | null
  readonly info?: SessionLiveInfo | null
}

export interface CommandMetadata {
  readonly argument_mode?: 'options' | 'text' | 'mixed' | null
  readonly desktop?: string | null
  readonly desktop_subcommands?: readonly string[] | null
}

export interface CommandCategory {
  readonly name: string
  readonly pairs?: readonly (readonly string[])[] | null
}

export interface CommandsCatalogResult {
  readonly pairs?: readonly (readonly string[])[] | null
  readonly sub?: Readonly<Record<string, readonly string[]>> | null
  readonly canon?: Readonly<Record<string, string>> | null
  readonly commands?: Readonly<Record<string, CommandMetadata>> | null
  readonly categories?: readonly CommandCategory[] | null
  readonly plugin_commands?: Readonly<Record<string, string>> | null
  readonly skill_count?: number | null
}

export interface CommandDispatchResult {
  readonly type: 'exec' | 'alias' | 'plugin' | 'send' | 'skill' | 'prefill' | string
  readonly output?: string | null
  readonly target?: string | null
  readonly message?: string | null
  readonly notice?: string | null
  readonly display?: string | null
  readonly name?: string | null
  readonly status?: string | null
}

export interface SlashExecResult {
  readonly output?: string | null
  readonly warning?: string | null
  readonly type?: string | null
  readonly target?: string | null
  readonly message?: string | null
  readonly notice?: string | null
  readonly display?: string | null
  readonly name?: string | null
  readonly status?: string | null
}

// ── Phase 3: Subagents, Context, MCP & Images ──────────────────────────────

export type SubagentStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed'
  | 'error'
  | 'timeout'
  | 'interrupted'
  | string

export interface SubagentSnapshot {
  readonly subagent_id: string
  readonly parent_id?: string | null
  readonly goal?: string | null
  readonly delegation_id?: string | null
  readonly model?: string | null
  readonly last_tool?: string | null
  readonly child_session_id?: string | null
  readonly depth?: number | null
  readonly tool_count?: number | null
  readonly started_at?: number | null
  readonly status?: SubagentStatus | null
  readonly accepting_steer?: boolean | null
}

export interface FailedDelegation {
  readonly delegation_id: string
  readonly task_index: number
  readonly status: string
  readonly goal: string
  readonly error?: string | null
  readonly dispatched_at?: number | null
  readonly completed_at?: number | null
}

export interface SubagentListResult {
  readonly subagents?: readonly SubagentSnapshot[] | null
  readonly delegations?: readonly FailedDelegation[] | null
}

export interface SubagentInterruptResult {
  readonly found: boolean
  readonly subagent_id: string
}

export interface SubagentTailResult {
  readonly subagent_id: string
  readonly available?: boolean | null
  readonly text?: string | null
  readonly truncated?: boolean | null
}

export interface SubagentEventPayload {
  readonly goal?: string | null
  readonly task_count?: number | null
  readonly task_index?: number | null
  readonly subagent_id?: string | null
  readonly parent_id?: string | null
  readonly child_session_id?: string | null
  readonly delegation_id?: string | null
  readonly model?: string | null
  readonly tool_name?: string | null
  readonly text?: string | null
  readonly summary?: string | null
  readonly tool_preview?: string | null
  readonly output_tail?: readonly { readonly tool: string; readonly preview: string; readonly is_error: boolean }[] | null
  readonly depth?: number | null
  readonly tool_count?: number | null
  readonly input_tokens?: number | null
  readonly output_tokens?: number | null
  readonly reasoning_tokens?: number | null
  readonly api_calls?: number | null
  readonly status?: SubagentStatus | null
  readonly duration_seconds?: number | null
}

export interface SessionStatsResult {
  readonly input_tokens?: number | null
  readonly output_tokens?: number | null
  readonly cache_read_tokens?: number | null
  readonly cache_write_tokens?: number | null
  readonly prompt_tokens?: number | null
  readonly completion_tokens?: number | null
  readonly total_tokens?: number | null
  readonly reasoning_tokens?: number | null
  readonly api_calls?: number | null
  readonly last_prompt_tokens?: number | null
  readonly context_tokens?: number | null
  readonly context_length?: number | null
  readonly config_context_length?: number | null
  readonly context_used?: number | null
  readonly context_max?: number | null
  readonly context_window?: number | null
  readonly model?: string | null
  readonly provider?: string | null
  readonly compression_count?: number | null
  readonly active_subagents?: number | null
}

export interface ContextBreakdownCategory {
  readonly id: string
  readonly label: string
  readonly color?: string | null
  readonly tokens: number
}

export interface ContextFileSource {
  readonly label?: string | null
  readonly path: string
  readonly chars?: number | null
  readonly est_tokens: number
  readonly loaded?: boolean | null
  readonly status?: string | null
}

export interface SessionContextBreakdownResult {
  readonly categories?: readonly ContextBreakdownCategory[] | null
  readonly context_max?: number | null
  readonly context_percent?: number | null
  readonly context_used?: number | null
  readonly estimated_total?: number | null
  readonly context_estimated?: boolean | null
  readonly context_source?: string | null
  readonly model?: string | null
  readonly context_files?: readonly ContextFileSource[] | null
}

export interface McpServerRuntimeRow {
  readonly name: string
  readonly transport?: string | null
  readonly tools?: number | null
  readonly connected?: boolean | null
  readonly disabled?: boolean | null
  readonly status: 'connected' | 'disabled' | 'connecting' | 'failed' | 'lazy' | 'configured' | string
  readonly source?: 'config' | 'plugin' | string | null
  readonly plugin?: string | null
  readonly needs_auth?: boolean | null
}

export interface McpServersStatusResult {
  readonly servers?: readonly McpServerRuntimeRow[] | null
  readonly checked_at?: number | null
}

export interface ImageAttachBytesParams {
  readonly session_id: string
  readonly content_base64: string
  readonly filename?: string
  readonly ext?: string
}

export interface ImageAttachBytesResult {
  readonly attached: boolean
  readonly path: string
  readonly mime?: string | null
  readonly count?: number | null
  readonly remainder?: string | null
  readonly text?: string | null
  readonly bytes?: number | null
  readonly name?: string | null
  readonly width?: number | null
  readonly height?: number | null
}
