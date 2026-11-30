/**
 * Local mirror of the dsh-TUI Agent Domain contract at bf8a23c7.
 * Sources: src/agent, the referenced src/adapter/ports declarations, and
 * src/adapter/spec/backend-capabilities.ts in dsh-TUI.
 */

// Backend registry and offline catalog

/** What `detect()` found. Detection never throws: failures land here. */
export interface BackendDetection {
  readonly installed: boolean
  /**
   * Whether a credential the backend can use was found without a network
   * call: `unknown` when the backend cannot tell (a platform keychain).
   */
  readonly auth?: 'ok' | 'missing' | 'unknown'
  readonly version?: string
  /**
   * Not installed, yet a version was read: the CLI is there but older than
   * this backend supports (codex's "too old"). The picker then says "upgrade"
   * instead of "not installed", which is what the detection hint explains.
   * Replaces the host's `id === 'codex'` branch (P0 D5-2).
   */
  readonly stale?: true
  /** A version outside the validated range (warn, never block). */
  readonly drift?: string
  /** How to install or sign in when unavailable. */
  readonly hint?: string
  /**
   * A missing credential can be supplied after the session opened (the
   * backend's own `/login`): the kernel picker keeps the row selectable and
   * says to sign in after start, instead of dimming it.
   */
  readonly loginInSession?: true
}

/**
 * One-click install surface for an optional backend's SDK peer (the Claude
 * backend's wizard is the first consumer). These types live here so the UI
 * layer can read them without importing a backend package; the install
 * implementation itself stays inside the backend.
 */
export type SdkInstallTarget =
  | { readonly kind: 'profile'; readonly dir: string }
  | { readonly kind: 'standalone' }
  | { readonly kind: 'no-profile' }

/**
 * Result of `pnpm add`. `tail` carries the last lines of captured output.
 * `rebuiltStore` marks a successful retry after rebuilding `node_modules`
 * under the pinned store in response to `ERR_PNPM_UNEXPECTED_STORE`.
 */
export type SdkInstallResult =
  | { readonly kind: 'ok'; readonly rebuiltStore?: boolean }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'pnpm-missing' }
  | { readonly kind: 'failed'; readonly exitCode: number; readonly tail: readonly string[] }

/** A running install: `result` settles once, `cancel` kills the child. */
export interface SdkInstaller {
  readonly result: Promise<SdkInstallResult>
  readonly cancel: () => void
}

/**
 * The **data** half of an install surface: which of the host's install executors
 * to run, and what to hand it. A backend's manifest declares it
 * (`BackendManifest.install`) so the picker's wizard reads the target from the
 * registry entry instead of a host constant — the manifest describes, it does
 * not act.
 *
 * `executor` names a value of the host's table (`src/dsh-adapter/install/`), not
 * a backend: a recipe naming an executor this host does not implement is read as
 * "no install surface" (§6 item 12), which is what lets the set of values widen
 * without changing this shape.
 */
export interface BackendInstallRecipe {
  /** The host-side executor to run (`pnpm-profile-add`). */
  readonly executor: string
  /** `@scope/name@<version>`, as handed to `pnpm add`. */
  readonly specifier: string
  /** The validated version, shown in the confirm panel. */
  readonly version: string
}

/** The host's install wizard: the recipe above with its executor bound — the
 *  actions this surface carries are the ones its recipe's executor value means. */
export interface SdkInstallSurface extends BackendInstallRecipe {
  readonly resolveTarget: () => SdkInstallTarget
  readonly start: (dir: string) => SdkInstaller
  readonly preflight: () => Promise<boolean>
}

/** Which session to open. */
export type OpenTarget =
  | { readonly kind: 'create'; readonly cwd: string }
  /** A persisted session of this backend. `cwd` narrows where the backend
   *  looks for it (absent = the session's own recorded directory, else
   *  every project the backend knows). */
  | { readonly kind: 'resume'; readonly sessionId: string; readonly cwd?: string }

/** A usable OAuth access token and its expiry (epoch ms). Token material:
 *  only ever handed to the backend's child process, never logged. */
export interface OAuthAccess {
  readonly access: string
  readonly expires: number
}

/** The host's stored OAuth login for one provider (dsh-auth on DSH hosts). */
export interface OAuthCredentialSource {
  /**
   * The stored credential, refreshed first when it is about to expire;
   * undefined when none is stored. Rejects when a needed refresh fails.
   *
   * `rejected` is the access token the backend just refused: it is refreshed
   * only while the store still holds that very token (compare-and-swap). A
   * credential rotated meanwhile (a fresh `/login`, another process's
   * refresh) is returned as is, never force-refreshed.
   */
  fresh(options?: { readonly rejected?: string; readonly signal?: AbortSignal }): Promise<OAuthAccess | undefined>
  /** Whether a credential is stored, without touching the network. */
  stored(): Promise<boolean>
}

/** Host-owned credential refs; token material never enters events or logs. */
export interface BackendTokenStore {
  read(ref: string): string | undefined
  write(ref: string, value: string): void
  erase(ref: string): void
  declared(ref: string): boolean
}

/** The languages the TUI ships (`src/i18n.ts`'s `Lang`, restated here so the
 *  domain contract does not depend on the host dictionary module). */
export type BackendLocale = 'zh' | 'en'

/** Host services a backend may use while detecting or opening. */
export interface BackendHost {
  readonly cwd: string
  /**
   * A directory of this backend's own, under the TUI's data directory
   * (`~/.dsh-tui/backends/<id>`): where its prefs, stores and caches belong.
   * Optional, like the other host facilities (D-3): a backend MUST
   * feature-detect it. A host without one keeps nothing for this backend, and
   * a backend MUST NOT guess a location of its own under the host's data
   * directory (D2) — degrade to memory instead. Created on the first write,
   * not here.
   */
  readonly dataDir?: string
  /** The language the TUI is showing, read live (a `/lang` switch applies to
   *  the next string a backend writes). A backend's own copy is written in it
   *  — plugin text never goes through the host dictionary (D2). */
  locale(): BackendLocale
  /** The running TUI's version, when it can be read from `package.json`. */
  readonly appVersion?: string
  /** Stored channel tokens, when the host provides its credential service. */
  readonly tokenStore?: BackendTokenStore
  /** Opt-in diagnostics; never stdout while the TUI renders. */
  debug(message: string): void
  /** User-visible warning (localized by the caller). */
  warn(message: string): void
  /** One line a backend child process wrote to stderr (never the terminal:
   *  the host logs it and folds repeats into notices). */
  stderr?(line: string): void
  /** The host's stored OAuth login for a provider id (`anthropic`), when the
   *  host keeps one. */
  oauthCredential?(provider: string): OAuthCredentialSource | undefined
}

/** Where an offline listing looks. */
export interface SessionListScope {
  /** The project directory (and its worktrees, where the backend groups
   *  them); absent = the host's working directory. */
  readonly cwd?: string
  /** Every project the backend knows (`cwd` is then ignored). */
  readonly allProjects?: boolean
}

/**
 * A backend's offline session catalog: no session needs to be open. Rows
 * are the browser's own `SessionSummary` shape with `backendId` set. The
 * backend's own store stays authoritative; completed listings may be retained
 * solely for the browser's first paint while the catalog refreshes.
 */
export interface SessionCatalog {
  /** Partial callbacks contain cumulative rows for this scope; only resolution
   *  of the promise represents a complete, successful listing. */
  list(scope?: SessionListScope, onPartial?: (rows: readonly SessionSummary[]) => void): Promise<readonly SessionSummary[]>
  /** Stable backend/store identity for a first-paint snapshot, never transcript
   *  authority. Undefined declines disk caching (for example a relative root). */
  snapshotKey?(): string | undefined
  /** One session's row, or undefined when the backend has no such session. */
  info?(sessionId: string, cwd?: string): Promise<SessionSummary | undefined>
  /** The trailing exchanges of a session (browser preview), newest last. */
  preview?(sessionId: string, options?: { readonly cwd?: string; readonly limit?: number }): Promise<readonly PreviewEntry[]>
  rename?(sessionId: string, title: string, cwd?: string): Promise<void>
  delete?(sessionId: string, cwd?: string): Promise<void>
  /** Omitted means deletion; archive keeps the backend's durable transcript. */
  readonly deleteAction?: 'archive'
}

/** Backend-scoped launcher marker and session browser usage notes. */
export interface BackendSessionPrefs {
  lastSession(): string | undefined
  setLastSession(sessionId: string): void
  touch(sessionId: string): void
  forget(sessionId: string): void
}

/** One agent backend. */
export interface AgentBackend {
  /** `dsh` | `claude` | `acp:<agent>`. */
  readonly id: string
  readonly descriptor: { readonly label: string }
  detect(host: BackendHost): Promise<BackendDetection>
  open(target: OpenTarget, host: BackendHost): Promise<AgentSession>
  readonly catalog?: SessionCatalog
  readonly launch?: {
    /** This backend's remembered-session store. It takes the host because the
     *  store lives under `host.dataDir` (B-3): the launcher asks before any
     *  session is open, so `open()` cannot be the one to hand the directory
     *  over. Absent `dataDir` = nothing is remembered, never a guessed path. */
    sessionPrefs(host: BackendHost): BackendSessionPrefs
    resumeCommand(sessionId: string): string
  }
}

// Session identity

/** One session of one backend. */
export interface AgentSessionRef {
  /**
   * Backend id: `dsh`, `claude`, `acp:<agent>`.
   *
   * A plain string on purpose (P0 R11): branding it would force every backend,
   * every fixture and this whole neutral layer through the app-level validator,
   * for no gain here — what a ref and a `~/.dsh-tui/backends/<id>/` path need is
   * the **id syntax** gate (`agent/backend-manifest.ts`), and that is applied
   * wherever an untrusted value enters (`kernelPrefs.parseBackendId`, the
   * registry's parse, the launcher's mirror). Backends build their own refs from
   * their own constant id.
   */
  readonly backendId: string
  /** The backend's own session id (DSH session id, Claude session uuid). */
  readonly sessionId: string
}

/** Backend assumed when a persisted reference carries no prefix. */
export const DEFAULT_BACKEND_ID = 'dsh'

/**
 * Serialize a reference as `<backendId>:<sessionId>`. DSH references
 * serialize without a prefix, so DSH ids persisted by older builds (MRU
 * lists, `--resume <id>`) stay valid as-is.
 */
export function formatSessionRef(ref: AgentSessionRef): string {
  return ref.backendId === DEFAULT_BACKEND_ID ? ref.sessionId : `${ref.backendId}:${ref.sessionId}`
}

/**
 * Parse {@link formatSessionRef} output. Backend ids may themselves contain
 * a colon (`acp:gemini`), so the prefix is the longest known backend id the
 * text starts with (followed by `:` and a non-empty session id); any other
 * string is a bare DSH session id (DSH ids never need escaping this way).
 */
export function parseSessionRef(text: string, knownBackends: readonly string[]): AgentSessionRef {
  let match: string | undefined
  for (const backendId of knownBackends) {
    if (backendId === '' || backendId === DEFAULT_BACKEND_ID) continue
    if (text.length <= backendId.length + 1 || !text.startsWith(`${backendId}:`)) continue
    if (match === undefined || backendId.length > match.length) match = backendId
  }
  return match === undefined
    ? { backendId: DEFAULT_BACKEND_ID, sessionId: text }
    : { backendId: match, sessionId: text.slice(match.length + 1) }
}

/** Value equality of two references. */
export function sameSessionRef(a: AgentSessionRef, b: AgentSessionRef): boolean {
  return a.backendId === b.backendId && a.sessionId === b.sessionId
}

// Live session

/** One user input as the channel hands it to the backend. */
export interface AgentInput {
  /** The typed text (the transcript bubble). */
  readonly text: string
  /** Model-facing blocks already expanded by the channel (`@` mentions,
   *  IDE selection); absent = just `text`. */
  readonly blocks?: readonly ContentBlockView[]
  readonly images?: readonly ImageRef[]
  /** Channel-generated id; the backend echoes it on pending/turn attribution. */
  readonly clientMessageId: string
  /**
   * A backend-native message the backend's own input pipeline already built
   * for this input (DSH: the `UserMessage` whose id is `clientMessageId`);
   * opaque to everyone else, ignored by backends that do not recognize it.
   */
  readonly native?: unknown
}

/**
 * Where an input lands: `turn` — start a turn when idle; `steer` — join the
 * running turn at its next step boundary; `followup` — run after the current
 * turn; `now` — interrupt the current turn and deliver immediately.
 */
export type SubmitPlacement = 'turn' | 'steer' | 'followup' | 'now'

/** Lifecycle state of a session handle. */
export type AgentSessionStatus = 'starting' | 'idle' | 'running' | 'requires-action' | 'disposed'

/**
 * Why a cancellation was requested: `user` keeps queued inputs for the next
 * turn; `interrupt` drops them, and the channel parks the dropped copies as
 * a dock and re-delivers nothing until the user asks (as Claude Code does);
 * `switch`/`dispose` leave the session.
 */
export type CancelCause = 'user' | 'interrupt' | 'switch' | 'dispose'

/** How definite a cancel receipt's `stillQueued` list is. The channel's
 * dock only allows edit/resend once the backend's copies are gone, so only
 * a `confirmed` answer may read as "the queue is empty". `unknown` (no
 * receipt came back, e.g. an older CLI) and `failed` (the cancel request
 * itself failed) carry the conservative request-time snapshot of what the
 * cancel covered instead. */
export type CancelOutcome = 'confirmed' | 'unknown' | 'failed'

/** The receipt of a cancel: `stillQueued` names the inputs (channel
 * clientMessageIds) whose backend copies were not confirmed withdrawn. A
 * `confirmed` answer is the backend's live queue snapshot (the copies that
 * will still run); anything else is the request-time snapshot of the
 * covered inputs, never a definite empty queue. */
export interface CancelReceipt {
  readonly stillQueued: readonly string[]
  readonly outcome: CancelOutcome
}

/** One live backend session. */
export interface AgentSession {
  readonly ref: AgentSessionRef
  readonly cwd: string
  readonly status: AgentSessionStatus
  readonly capabilities: SessionCapabilities
  /** The durable replay seed, in the same vocabulary as live events. */
  history(): Promise<readonly AgentEvent[]>
  /** Follow live events; returns the unsubscriber. */
  subscribe(listener: (batch: readonly AgentEvent[], meta: AgentEventMeta) => void): () => void
  /** A refusal may also say `dropped`: the backend is certain it never ran
   *  the input, so the channel keeps the text as a held row instead of losing
   *  it (#1651). Absent means the usual refusal handling (a preview retired
   *  with a notice). */
  submit(input: AgentInput, placement: SubmitPlacement): Promise<{ readonly accepted: boolean; readonly reason?: string; readonly dropped?: boolean }>
  /** Cancel the running turn. An `interrupt` also asks the backend to drop
   *  its queued inputs; the receipt says which copies are still live. A
   *  receipt whose `outcome` is not `confirmed` must never be read as an
   *  empty queue: the backend may still hold every copy. */
  cancel(cause: CancelCause): Promise<CancelReceipt>
  dispose(): Promise<void>
}

// Events

/**
 * Neutral view of one content block. Only `text` blocks carry text the
 * channel reads; every other kind passes through opaque (a translator may
 * hand its native block array over by reference; the projector only reads
 * `type` and `text`).
 */
export interface ContentBlockView {
  readonly type: string
  readonly text?: string
}

/** Assistant message block; `reasoning` blocks carry the thinking text. */
export type AssistantBlock = ContentBlockView

/** UI-safe lazy image facade (the attachment bytes load on demand). */
export type ImageRef = TranscriptImage

/**
 * Token usage of one model call. Fields stay optional and are copied
 * verbatim: durable history may lack a count, and "unknown" must stay
 * distinguishable from 0 (throughput falls back to a character estimate).
 */
export interface UsageDelta {
  readonly input?: number
  readonly output?: number
  readonly cacheRead?: number
  readonly cacheWrite?: number
}

/** A backend-reported session cost (Claude `total_cost_usd`). */
export interface CostReport {
  readonly amount: number
  readonly currency: string
  /** `backend` = reported by the backend; `estimate` = computed locally. */
  readonly source: 'backend' | 'estimate'
}

/**
 * Why a turn closed. `other` keeps a backend-native close reason the shared
 * vocabulary has no name for (DSH `max-tokens`, `forked`) so it still renders
 * as `turn <label>`.
 */
export type TurnEndReason =
  | { readonly kind: 'completed' }
  | { readonly kind: 'aborted'; readonly cause?: 'disposed' }
  | { readonly kind: 'interrupted' }
  | { readonly kind: 'error'; readonly message: string; readonly category?: string }
  | { readonly kind: 'blocked'; readonly detail?: string }
  | { readonly kind: 'other'; readonly label: string }

/** One queued user input the backend has not yet claimed. */
export interface PendingItem {
  /** The channel-generated `clientMessageId` of the submission. */
  readonly id: string
  readonly text: string
  readonly placement: 'steer' | 'followup'
}

/** One option of a permission prompt, in the backend's own vocabulary. */
export interface PermissionOptionView {
  readonly id: string
  readonly kind: 'allow-once' | 'allow-always' | 'reject'
  /**
   * The backend's own wording (an allow-always option names what it would
   * remember); absent = the generic localized label of its `kind`, resolved
   * at render time so a language switch repaints it.
   */
  readonly label?: string
}

/**
 * One parked permission prompt. Everything but `requestId`,
 * `toolName` and `options` is optional presentation the backend may know;
 * the panel shows what is present.
 */
export interface PermissionRequestView {
  readonly requestId: string
  readonly toolName: string
  /** The gated tool call (pairs the prompt with its card). */
  readonly callId?: string
  /** The tool input as the model sent it (opaque to the UI). */
  readonly input?: Readonly<Record<string, unknown>>
  /** Short noun phrase for the action ("Write", "Read file"). */
  readonly displayName?: string
  /** Full prompt sentence when the backend renders one. */
  readonly title?: string
  /** Secondary explanation (what granting would allow). */
  readonly description?: string
  /** Why the backend asks (its decision reason). */
  readonly reason?: string
  /** One-line rendering of the gated action (command, file, URL). */
  readonly command?: string
  /** The path outside the allowed directories that triggered the ask. */
  readonly blockedPath?: string
  /** The asking subagent, when the call runs inside one. */
  readonly agentId?: string
  /** A stray keystroke must not approve: reject comes first, no one-key approve. */
  readonly defaultToNo?: boolean
  /** No persistent "don't ask again" choice may be offered. */
  readonly suppressAlwaysAllow?: boolean
  /** A user-configured ask rule forced this prompt (no allow-always either). */
  readonly matchedAskRule?: { readonly source: string; readonly toolName: string; readonly ruleContent?: string }
  /** The MCP server serving an `mcp__*` tool (untrusted display text). */
  readonly mcpServer?: { readonly name: string; readonly source: string }
  /** A rejection may carry the user's free-text reason back to the model. */
  readonly feedback?: boolean
  readonly options: readonly PermissionOptionView[]
}

/** How a permission prompt settled. */
export type PermissionOutcome = 'allow-once' | 'allow-always' | 'rejected' | 'cancelled'

/**
 * A plan-review presentation of one question (the decision-card panel):
 * `approve` and every `approveAlso` label approve (a clean answer, never with
 * feedback); `decline` names the keep-planning option a feedback answer
 * selects (absent = the first option that does not approve).
 */
export interface PlanReviewIntentView {
  readonly kind: 'plan-review'
  readonly approve: string
  readonly approveAlso?: readonly string[]
  readonly decline?: string
}

/** One question of a structured ask (`ask_user_question` / `AskUserQuestion`). */
export interface QuestionItemView {
  readonly question: string
  /** Explicit authentication purpose; independent of secret input or presentation. */
  readonly purpose?: 'auth'
  readonly header?: string
  /** Long-form body (a plan under review). */
  readonly detail?: string
  readonly options: readonly { readonly label: string; readonly description?: string }[]
  readonly multiSelect?: boolean
  readonly intent?: PlanReviewIntentView
  /** Only the options answer it (no free-text row). */
  readonly hideCustomInput?: boolean
  /** Option labels selected / focused when the question first shows. */
  readonly defaultSelected?: readonly string[]
  /** A URL the question is about (rendered as a link where supported). */
  readonly link?: string
  /**
   * The answer is a secret (a token, a password): the panel masks the
   * free-text row with `•` while typing and the answered record shows
   * `••••` instead of the answer. The answer itself reaches the backend
   * unchanged. Absent = an ordinary question.
   */
  readonly secret?: true
}

/** One parked structured ask. */
export interface QuestionRequestView {
  readonly requestId: string
  readonly callId?: string
  readonly agentId?: string
  readonly questions: readonly QuestionItemView[]
}

/** Token usage a subagent reported. */
export interface SubagentUsage {
  readonly input?: number
  readonly output?: number
  /** All tokens the subagent consumed so far (when only a total is known). */
  readonly total?: number
  readonly toolUses?: number
  readonly durationMs?: number
}

/** Background task lifecycle state. */
export type TaskStatus = 'pending' | 'running' | 'completed' | 'failed' | 'stopped'

/** One backend command (slash-menu entry). */
export interface CommandInfo {
  readonly name: string
  readonly description?: string
  readonly argumentHint?: string
}

/** Subscription / rate-limit utilisation windows. */
export interface RateLimitView {
  readonly windows: readonly { readonly name: string; readonly utilization: number; readonly resetsAt?: number }[]
}

/** A goal snapshot as a backend records it (the channel owns `roundsStarted`). */
export type GoalSnapshot = Omit<ChannelGoal, 'roundsStarted'>

/** Every Agent Domain event. */
export type AgentEvent =
  // ── session ──────────────────────────────────────────────────────────
  /** The session is open: identity, cwd and the starting configuration. */
  | { readonly type: 'session.ready'; readonly sessionId: string; readonly cwd: string; readonly model: string; readonly provider?: string; readonly title?: string; readonly permissionMode?: string; readonly effort?: string; readonly contextWindow?: number; readonly backendVersion?: string }
  /** The session title changed (`user` = renamed by the user; `auto` = generated). */
  | { readonly type: 'session.title'; readonly title: string; readonly source: 'user' | 'auto' }
  /** The session accent colour changed; `''` clears to the default. */
  | { readonly type: 'session.color'; readonly color: string }
  /** The session's effective working directory changed; the project it was
   *  opened in (`session.ready.cwd`) stays its identity. */
  | { readonly type: 'session.cwd'; readonly cwd: string }
  /** The backend reset the conversation in place (Claude `conversation_reset`). */
  | { readonly type: 'session.reset'; readonly trigger: string }
  /** The backend's session status changed. */
  | { readonly type: 'session.status'; readonly status: 'idle' | 'running' | 'requires-action' | 'disposed' }
  // ── turns and steps ─────────────────────────────────────────────────
  /** A turn opened. */
  | { readonly type: 'turn.start'; readonly turn: number; readonly origin: 'user' | 'system' | 'notification'; readonly userMessageId?: string; readonly time: number }
  /** A turn closed. */
  | { readonly type: 'turn.end'; readonly turn: number; readonly reason: TurnEndReason; readonly time: number; readonly usage?: UsageDelta; readonly cost?: CostReport }
  /** A step (one model call plus its tools) opened. */
  | { readonly type: 'step.start'; readonly turn: number; readonly step: number }
  /** A step closed. */
  | { readonly type: 'step.end'; readonly turn: number; readonly step: number }
  // ── user side ───────────────────────────────────────────────────────
  /**
   * A user-role message reached the durable record. `text` is the
   * transcript-facing text (the first text block for `user`, the summary for
   * `compaction`); `blocks` is everything the model saw. `injected` messages
   * (plugin/skill context) never render as bubbles.
   *
   * `command-output` has two sources: output the backend recorded as an input
   * (a `!`/`!!` command the channel already drew live) and a backend command's
   * own answer (`/usage`, `/diff`), which has no channel-side echo and sets
   * `displayLive`.
   */
  | { readonly type: 'user.message'; readonly id: string; readonly anchor: string; readonly seq: number; readonly turn?: number; readonly time: number; readonly source: 'user' | 'injected' | 'goal' | 'compaction' | 'command-output' | 'notification' | 'team-message'; readonly text: string; readonly blocks: readonly ContentBlockView[]; readonly images?: readonly ImageRef[]; /** `compaction` only: partial replacement; omitted means the whole context surface. */ readonly compactionScope?: 'partial'; /** Optional summary-only fold preview; text and blocks remain complete. */ readonly compactPreview?: string; /** Optional provenance label: `injected` uses `'hook'`; `command-output` + `displayLive` uses the report title (e.g. `/usage`). */ readonly label?: string; /** `team-message`: the sending member's name. */ readonly sender?: string; /** `command-output` only: draw the row on the live pass too (the backend answered itself; there is no channel-side echo to rely on). The report's `label` becomes its `local` title; without one the projector falls back to the generic `command-output-title`. */ readonly displayLive?: boolean }
  /**
   * Snapshot of the backend's queue of unclaimed user inputs (replaces the
   * previous one). `claimed`/`discarded` name the ids that left the queue in
   * this change: a claimed input became part of a turn, a discarded one never
   * will (its channel-side companions must be dropped too). `dropped` is a
   * discard the backend made on its own (the session ended, a hook or parent
   * cancelled the turn), not one this client asked for: the input never ran,
   * so the channel keeps it for the user to send again. An input whose
   * delivery is unknown (sent before a connection dropped) stays `discarded`:
   * holding it as undelivered could prompt a second run (#1651).
   */
  | { readonly type: 'pending.changed'; readonly items: readonly PendingItem[]; readonly claimed?: readonly string[]; readonly discarded?: readonly string[]; readonly dropped?: readonly string[] }
  // ── assistant stream ────────────────────────────────────────────────
  /** A streamed attempt opened at (turn, step); a still-open earlier attempt
   *  is superseded. `firstTokenTime`, when known, timestamps the backend's
   *  first output signal (including hidden reasoning), not request submission.
   *  Without it, throughput starts at the first content delta. */
  | { readonly type: 'assistant.attempt.start'; readonly attemptId: string; readonly turn: number; readonly step: number; readonly model?: string; readonly parentCallId?: string; readonly firstTokenTime?: number }
  /**
   * One stream delta. Live deltas route by `attemptId` (a delta of an attempt
   * the projector never saw open adopts the open step: the reattach case);
   * positioned deltas (`seq` + `turn`/`step`, legacy durable chunks) apply to
   * that step directly and are deduplicated by `seq`. `other` marks a
   * non-content stream record (block boundary, usage, finish).
   */
  | { readonly type: 'assistant.delta'; readonly attemptId: string; readonly index: number; readonly time: number; readonly parentCallId?: string; readonly turn?: number; readonly step?: number; readonly seq?: number
      readonly delta:
        | { readonly kind: 'text'; readonly text: string }
        | { readonly kind: 'reasoning'; readonly text: string }
        | { readonly kind: 'reasoning-tokens'; readonly estimated: number }
        | { readonly kind: 'tool-args'; readonly callId: string; readonly partialJson: string; readonly name?: string }
        | { readonly kind: 'other' } }
  /**
   * A streamed attempt closed. `abandoned`/`aborted` drop its provisional
   * rows. With `turn`/`step` the end is a durable record located by position
   * (DSH `assistant/attempt`): it discards that step even when no live attempt
   * matched; without them it settles the matching live attempt only.
   */
  | { readonly type: 'assistant.attempt.end'; readonly attemptId: string; readonly outcome: 'committed' | 'abandoned' | 'aborted'; readonly turn?: number; readonly step?: number }
  /**
   * A settled assistant message. `canonical` = the blocks are the complete
   * record of the attempt (provisional content they omit is removed);
   * `turn`/`step` are absent only on legacy history that predates them.
   */
  | { readonly type: 'assistant.message'; readonly seq: number; readonly anchor: string; readonly turn?: number; readonly step?: number; readonly attemptId: string; readonly time: number; readonly model?: string; readonly blocks: readonly AssistantBlock[]; readonly images?: readonly ImageRef[]; readonly usage?: UsageDelta; readonly interrupted?: true; readonly canonical: boolean; readonly parentCallId?: string }
  /** One model call's usage, reported separately from its reply. Books tokens
   *  and cost by seq without creating or changing transcript rows. */
  | { readonly type: 'usage'; readonly seq: number; readonly turn: number; readonly step?: number; readonly usage: UsageDelta; readonly time: number; readonly model?: string }
  // ── tools ───────────────────────────────────────────────────────────
  /** A tool call was issued. */
  | { readonly type: 'tool.call'; readonly seq: number; readonly anchor?: string; readonly turn: number; readonly step: number; readonly callId: string; readonly name: string; readonly argsJson: string; readonly parentCallId?: string; readonly agentId?: string; readonly presentation?: ToolCallPresentation; readonly time: number }
  /**
   * A tool call settled. `text` is the result's text blocks joined (the body
   * a card shows); `errorText` is set exactly when `isError`.
   */
  | { readonly type: 'tool.result'; readonly seq: number; readonly turn: number; readonly step: number; readonly callId: string; readonly isError: boolean; readonly time: number; readonly content: readonly ContentBlockView[]; readonly text: string; readonly errorText?: string; readonly images?: readonly ImageRef[]; readonly structured?: unknown; readonly meta?: unknown; readonly presentation?: ToolResultPresentation; readonly parentCallId?: string }
  /** A running tool reported progress. */
  | { readonly type: 'tool.progress'; readonly callId: string; readonly elapsedMs: number; readonly parentCallId?: string }
  /**
   * Live output of a running tool: one appended chunk of what it printed so
   * far (a command's stdout/stderr as it arrives; raw, ANSI and carriage
   * returns included). Display-only and transient: the projector keeps a
   * bounded tail on the running card and drops it when `tool.result`
   * settles the call (the result carries the output of record), so it is
   * never part of durable history. A chunk for a call the projector does
   * not know (never opened, already settled) is ignored. A backend sends it
   * frame-coalesced (`wake: 'frame'`) and at a bounded rate.
   */
  | { readonly type: 'tool.output'; readonly callId: string; readonly text: string; readonly time: number; readonly parentCallId?: string }
  // ── human in the loop ───────────────────────────────────────────────
  /** A permission prompt is waiting for the user. */
  | { readonly type: 'permission.request'; readonly request: PermissionRequestView }
  /** A permission prompt settled. */
  | { readonly type: 'permission.settled'; readonly requestId: string; readonly outcome: PermissionOutcome }
  /** A structured ask is waiting for the user. */
  | { readonly type: 'question.request'; readonly request: QuestionRequestView }
  /** A structured ask settled (answered or cancelled). */
  | { readonly type: 'question.settled'; readonly requestId: string }
  // ── subagents and background tasks ──────────────────────────────────
  /**
   * A subagent started. `parentCallId` names the delegating tool call (its
   * lane: child-lane events carry it as their `parentCallId`). A second start
   * for the same lane completes the first: a backend that learns the
   * subagent's own id after the call (Claude: `task_started` follows the
   * `Agent` tool call) re-keys the lane's subagent to the new `agentId`.
   * `depth` = spawn nesting (1 = spawned by the main loop).
   * `parentAgentId` = the agent that spawned this child, when the backend
   * can state it as a fact (Claude resume: `parent_agent_id` from the disk
   * transcript, or the transcript the delegating call sits in). Absent =
   * the parent is not known yet. Depth 1 still means a main-loop child, but
   * nothing infers a parent from depth alone: the agent tree is built only
   * from parents the backend actually reported.
   */
  | { readonly type: 'subagent.start'; readonly agentId: string; readonly parentCallId?: string; readonly parentAgentId?: string; readonly description: string; readonly kind?: string; readonly model?: string; readonly background: boolean; readonly depth?: number; readonly time: number }
  /** A subagent reported progress. */
  | { readonly type: 'subagent.progress'; readonly agentId: string; readonly summary?: string; readonly lastTool?: string; readonly usage?: SubagentUsage }
  /** A subagent finished. */
  | { readonly type: 'subagent.end'; readonly agentId: string; readonly status: 'completed' | 'failed' | 'cancelled' | 'unknown'; readonly summary?: string; readonly usage?: SubagentUsage; readonly time: number }
  /**
   * A background task started. `callId` names the tool call whose result
   * acknowledged it; `command` is the full invocation when known. `hidden`
   * = housekeeping work the backend says is not activity (no card, no
   * activity chip, no settlement toast).
   */
  | { readonly type: 'task.start'; readonly taskId: string; readonly kind: string; readonly description: string; readonly command?: string; readonly callId?: string; readonly background: boolean; readonly outputFile?: string; readonly hidden?: boolean; readonly time: number }
  /**
   * A background task changed. `outputFile` = where the task writes its
   * output (as the backend reported it; readers validate it); `progress` = a
   * one-line live status.
   */
  | { readonly type: 'task.update'; readonly taskId: string; readonly patch: { readonly status?: TaskStatus; readonly description?: string; readonly error?: string; readonly background?: boolean; readonly outputFile?: string; readonly progress?: string } }
  /** Output of a background task was observed (`callId` = the tool call that read it). */
  | { readonly type: 'task.output'; readonly taskId: string; readonly text: string; readonly time: number; readonly callId?: string }
  /** A background task finished. */
  | { readonly type: 'task.end'; readonly taskId: string; readonly status: 'completed' | 'failed' | 'stopped'; readonly summary?: string; readonly outputFile?: string; readonly time: number }
  /** The complete set of live background tasks (replaces the previous set). */
  | { readonly type: 'tasks.snapshot'; readonly taskIds: readonly string[] }
  // ── context and modes ───────────────────────────────────────────────
  /** A context compaction started (`cancellable` only for one this process may abort). */
  | { readonly type: 'compaction.start'; readonly trigger: 'manual' | 'auto'; readonly cancellable: boolean; readonly time: number }
  /** The compaction model call produced `outputChars` more characters. */
  | { readonly type: 'compaction.progress'; readonly outputChars: number }
  /** A compaction closed (committed or abandoned). `contextReplaced` confirms
   *  replacement, unlike a host's outcome-less compaction bracket. */
  | { readonly type: 'compaction.end'; readonly ok: boolean; readonly contextReplaced?: boolean; readonly summary?: string; readonly preTokens?: number; readonly postTokens?: number; readonly error?: string; readonly time: number }
  /** The model's context window is known. */
  | { readonly type: 'context.capacity'; readonly contextWindow: number }
  /** Backend-measured context usage. */
  | { readonly type: 'context.usage'; readonly used: number; readonly max?: number; readonly categories?: readonly { readonly name: string; readonly tokens: number; readonly kind: string }[] }
  /** The session's model changed. */
  | { readonly type: 'model.changed'; readonly model: string; readonly provider?: string; readonly source: 'user' | 'fallback' | 'resume' | 'settings' }
  /** The reasoning effort changed (`null` = backend default). */
  | { readonly type: 'effort.changed'; readonly effort: string | null }
  /** The backend-native mode (permission mode) changed. */
  | { readonly type: 'mode.changed'; readonly modeId: string }
  /** The backend's command list changed. */
  | { readonly type: 'commands.changed'; readonly commands: readonly CommandInfo[] }
  /**
   * A goal mutation (DSH native). `operation: 'round'` only advances the
   * admitted-round counter to `round`; `clear` drops the goal; any other
   * operation with a `goal` replaces the snapshot (`roundsStarted` absent =
   * keep the current count).
   */
  | { readonly type: 'goal.change'; readonly goal?: GoalSnapshot; readonly operation: string; readonly roundsStarted?: number; readonly round?: number }
  /** The latest todo-list snapshot. */
  | { readonly type: 'todo.write'; readonly items: readonly TodoPanelItem[] }
  /**
   * An agent preset was selected (DSH native). `aliases` are names that denote
   * the same preset, so a transcript recorded under an older name shows the
   * user's current spelling.
   */
  | { readonly type: 'preset.selected'; readonly preset: string; readonly aliases?: readonly string[] }
  /** The active system prompt text (an empty text clears it). */
  | { readonly type: 'system.prompt'; readonly text: string }
  /**
   * The request configuration of the next model call (DSH `request/header`):
   * the model usage is attributed to (absent = unknown, fall back to the
   * session model) and the reasoning effort when stated.
   */
  | { readonly type: 'request.header'; readonly model?: string; readonly effort?: string }
  // ── agent-to-agent messages ─────────────────────────────────────────
  /**
   * An observed agent↔agent relay: a Claude parent's SendMessage tool
   * call/result, emitted by the backend translator as the call streams and
   * again when its result settles (same `message.messageId`; the state only
   * advances, and an unrecognized result is 'unknown' rather than a guessed
   * delivery). DSH relay sources fold adapter-side straight from the durable
   * session events, so they emit no event here.
   */
  | { readonly type: 'agent.message'; readonly message: AgentMessageView }
  // ── notices ─────────────────────────────────────────────────────────
  /** A backend notice for the user. */
  | { readonly type: 'notice'; readonly level: 'info' | 'notice' | 'warning' | 'error'; readonly text: string; readonly key?: string; readonly callId?: string }
  /** Subscription / rate-limit utilisation changed. */
  | { readonly type: 'rate-limit'; readonly info: RateLimitView }
  /** A backend-native event the vocabulary has no name for (plugin renderer seam). */
  | { readonly type: 'custom'; readonly nativeType: string; readonly data: unknown }

/** The `type` tag of every event. */
export type AgentEventType = AgentEvent['type']

/** Narrow the union to one variant. */
export type AgentEventOf<T extends AgentEventType> = Extract<AgentEvent, { readonly type: T }>

/** Batch metadata: `replay` = settled history being repainted, not live. */
export interface AgentEventMeta {
  readonly replay: boolean
  /**
   * How urgently the channel should publish the batch: `sync` (a durable
   * change, the default), `frame` (high-frequency stream data, coalesced to
   * the next render frame), `none` (nothing renderer-visible by itself). A
   * backend knows which of its inputs are token-rate; an empty batch still
   * carries its source's wake.
   */
  readonly wake?: 'sync' | 'frame' | 'none'
}

/** Shared empty batch (translators return it when an input maps to nothing). */
export const NO_EVENTS: readonly AgentEvent[] = Object.freeze([])

// Capabilities

/** DSH escape hatch; augmented by `src/dsh-adapter/backend/session.ts`. */
export interface DshNative {
  readonly kind: 'dsh'
}

/** A user decision on one permission prompt. */
export type PermissionDecision =
  | { readonly kind: 'allow-once' }
  /** `optionId` picks one allow-always option when the prompt offers several. */
  | { readonly kind: 'allow-always'; readonly optionId?: string }
  /** `message` is the user's own reason, relayed to the model. */
  | { readonly kind: 'reject'; readonly message?: string }

/** Answers to one structured ask, by question order. */
export interface QuestionAnswers {
  readonly answers: readonly { readonly selected: readonly string[]; readonly custom?: string }[]
}

/** A selectable model. */
export interface ModelOption {
  readonly provider?: string
  readonly id: string
  readonly label: string
  readonly description?: string
}

/** A model reference. */
export interface ModelRef {
  readonly provider?: string
  readonly model: string
}

/** What a model switch did. */
export type ModelSwitchOutcome =
  | { readonly kind: 'switched' }
  | { readonly kind: 'refused'; readonly reason: string }

/** A selectable reasoning-effort level. */
export interface EffortOption {
  readonly id: string
  readonly label: string
}

/** A selectable backend-native mode. */
export interface ModeOption {
  readonly id: string
  readonly label: string
  /** One line saying what the mode does (the picker's second row); absent
   *  when the backend has nothing to add. */
  readonly description?: string
}

/** Read-only mapping and connection details for a backend channel. */
export interface ChannelProfileView {
  readonly id: string
  readonly name: string
  /** Exact requested-id → actual model, in file order. */
  readonly models: readonly { readonly from: string; readonly to: string }[]
  /** Tier keyword → actual model, in file order (`default` = any-model rule). */
  readonly tiers: readonly { readonly tier: string; readonly to: string }[]
  /** The connection: endpoint, whether a token is stored, and the
   *  channel-private env keys (never a token literal); absent on
   *  mapping-only channels. `fingerprint` names the whole connection
   *  (endpoint + token + env) without exposing any secret: equal
   *  fingerprints are the same connection, so switching between them needs
   *  no restart. */
  readonly connection?: {
    readonly baseUrl?: string
    readonly hasToken: boolean
    readonly envKeys: readonly string[]
    readonly fingerprint: string
  }
}

/**
 * The limits a backend takes images under (the composer's limit model:
 * the media types it accepts, per-image and per-message bytes, images per
 * message, and the per-side / total pixel caps the ingress gate resamples
 * into).
 */
export interface ImageLimitsView {
  readonly mediaTypes: readonly string[]
  readonly maxImageBytes: number
  readonly maxImagesPerMessage: number
  readonly maxMessageImageBytes: number
  readonly maxImageDimension: number
  readonly maxImagePixels: number
}

/** What a rewind would change. */
export interface RewindPreview {
  readonly filesChanged: readonly string[]
  readonly insertions?: number
  readonly deletions?: number
}

/**
 * What a rewind did. `session` is the conversation to continue in: a new
 * session (the backend's fork cut before the picked message) when the
 * conversation was rewound — the channel opens and adopts it — or the bound
 * session itself after a files-only rewind. `files` is what the file restore
 * changed, when files were restored.
 */
export type RewindOutcome =
  /** `conversationError`: the files were restored but the conversation
   *  rewind then failed (`session` is the bound one) — a partial outcome the
   *  user must hear about, never one reported as nothing done. */
  | { readonly kind: 'rewound'; readonly session: AgentSessionRef; readonly files?: RewindPreview; readonly conversationError?: string }
  | { readonly kind: 'refused'; readonly reason: string }

/** One MCP server's status. */
export interface McpServerView {
  readonly name: string
  readonly status: string
  readonly toolCount?: number
}

/** One named context contributor and its token cost. */
export interface ContextItemView {
  readonly name: string
  readonly tokens: number
}

/** Backend-measured context usage. */
export interface ContextUsageView {
  readonly used: number
  readonly max?: number
  readonly categories: readonly { readonly name: string; readonly tokens: number; readonly kind: string }[]
  /** System prompt sections. */
  readonly sections?: readonly ContextItemView[]
  /** Instruction / memory files loaded for the cwd. */
  readonly files?: readonly { readonly path: string; readonly tokens: number }[]
  /** Skills whose descriptions are in context. */
  readonly skills?: readonly ContextItemView[]
  /** Tools in context (`server` for MCP tools). */
  readonly tools?: readonly (ContextItemView & { readonly server?: string })[]
}

/** Signed-in account summary (never an email address). */
export interface AccountView {
  readonly organization?: string
  readonly subscription?: string
  readonly provider?: string
  /** Where the credential the backend uses comes from (backend vocabulary). */
  readonly tokenSource?: string
  readonly apiKeySource?: string
}

/** The credential a session runs on and how to renew it. */
export interface SessionAuthView {
  /** Localized lines for `/login` (source, account; never token material). */
  readonly lines: readonly string[]
}

/** Every optional capability of one live session. */
export interface SessionCapabilities {
  readonly pendingRetraction?: { remove(clientMessageId: string): boolean }
  readonly permissions?: {
    respond(requestId: string, decision: PermissionDecision): void
    pending(): readonly PermissionRequestView[]
  }
  readonly questions?: {
    respond(requestId: string, answers: QuestionAnswers): void
    cancel(requestId: string): void
  }
  readonly models?: {
    list(): Promise<readonly ModelOption[]>
    current(): ModelRef
    set(ref: ModelRef): Promise<ModelSwitchOutcome>
    /** The model name that serves the session when the live id is an alias.
     *  Presenters use it for display; data surfaces keep the requested id. */
    display?(): string | undefined
  }
  readonly effort?: {
    /** Set when `levels()` serves the CLI-standard tiers (low → max)
     *  because the current model row declares no levels of its own (a
     *  relay channel's custom row). The CLI accepts any effortLevel flag
     *  anyway, so the standard ladder is offered and flagged here so the
     *  picker can say so. Undefined = the list is the model's own (or there
     *  is no list). */
    readonly levelsFallback?: true
    /** False until the backend has a reliable catalog, including a valid empty ladder. */
    readonly levelsAvailable?: boolean
    levels(): readonly EffortOption[]
    /** Preview a catalog model without switching the session or its effort. */
    forModel?(ref: ModelRef): {
      readonly levels: readonly EffortOption[]
      readonly defaultEffort?: string
      readonly levelsFallback?: true
    }
    current(): string | undefined
    set(id: string | null): Promise<void>
  }
  readonly modes?: {
    list(): readonly ModeOption[]
    /**
     * The modes the Shift+Tab cycle may walk. Absent = the cycle walks
     * `list()` unchanged. A backend may declare a narrower cycle: a mode
     * that should only be entered by an explicit pick (Claude's
     * `bypassPermissions` in the /permission picker) stays out of it, so a
     * reflexive keypress never lands there. The narrowing is declared here
     * so the UI never hardcodes mode names to shape the cycle.
     */
    cycle?(): readonly ModeOption[]
    current(): string
    set(id: string): Promise<void>
  }
  /**
   * The backend's relay channel profiles (the Claude backend's channels.json):
   * the /channel picker's roster, the active pick (whose mapping the model
   * display resolves through), and the settings import. Synchronous: the
   * store is a small best-effort file, like prefs.ts.
   */
  readonly channels?: {
    list(): readonly ChannelProfileView[]
    /** The active channel's id; undefined when none is active. */
    activeId(): string | undefined
    /** Switch the active channel (persists; a no-op for an unknown id). */
    setActive(id: string): void
    /** Import/refresh the channel profile implied by the CLI settings env;
     *  undefined when the env holds nothing importable. The connection
     *  (base URL + auth token) is imported too: the token moves into the
     *  credential store and the profile keeps only its ref. */
    importFromSettings(): ChannelProfileView | undefined
    /** Upsert one profile with connection fields (the /channel wizard): a
     *  given token goes to the credential seam, the profile keeps only its
     *  ref. */
    save(input: {
      readonly id: string
      readonly name: string
      /** Undefined = keep the stored field; '' clears it. */
      readonly baseUrl?: string
      /** Undefined = keep the stored token; '' removes it (and its ref). */
      readonly token?: string
      /** Undefined = keep; a provided record replaces the whole map. */
      readonly env?: Readonly<Record<string, string>>
      readonly models?: Readonly<Record<string, string>>
      readonly tiers?: Readonly<Record<string, string>>
    }): ChannelProfileView
    /** Drop one profile (and its stored token); false for an unknown id. */
    remove(id: string): boolean
    /** What the CLI settings env holds for an import (the wizard's offer): the
     *  base URL and the absorbable tier rules, without creating anything. */
    peekSettingsImport(): { readonly baseUrl?: string; readonly tiers: Readonly<Record<string, string>> } | undefined
  }
  readonly compact?: { run(): Promise<void> }
  /** Run the backend's own project-instructions initialization. */
  readonly init?: { run(): Promise<void> }
  /**
   * Rewind to a user message (`anchor` = its `user.message.anchor`):
   * `preview` reports what restoring the files would change (throws when
   * they cannot be restored); `rewind` restores files, the conversation, or
   * both (files first).
   */
  readonly rewind?: {
    preview?(anchor: string): Promise<RewindPreview>
    rewind(anchor: string, mode: 'conversation' | 'files' | 'both'): Promise<RewindOutcome>
  }
  /** A persisted copy of the session (through `anchor`, inclusive, when
   *  given); the live session is untouched. */
  readonly fork?: { fork(anchor?: string, title?: string): Promise<AgentSessionRef> }

  /** Subagents: stop one by the id the channel knows it by, or read one
   *  child's own transcript from the durable store. */
  readonly subagents?: {
    interrupt(agentId: string): Promise<boolean>
    /** The child's own full transcript from the backend's durable store
     *  (Claude: getSubagentMessages through the replay translator into
     *  AgentEvents). Absent = the backend has no transcript data source;
     *  rejects when the read fails. */
    history?(agentId: string, window?: SubagentTranscriptWindow): Promise<SubagentTranscriptPage>
    /** How subagent messages reach this session. */
    messaging?: 'parent-mediated'
    /** Native model tool used by the parent to relay messages. */
    readonly messagingTool?: string
  }
  /**
   * Background tasks: `stop` asks the backend to stop one; `readOutput`
   * reads the tail of its output (bounded by the backend; rejects when the
   * task has no readable output).
   */
  readonly tasks?: { stop(taskId: string): Promise<boolean>; readOutput?(taskId: string): Promise<string> }
  /**
   * The durable record behind "load earlier": read-only, synchronous and
   * bounded (a user click waits for it). `record()` replays everything the
   * backend persisted for the bound session; folded rows are restored from
   * it, matched by their stable anchors (user / assistant `anchor`, tool
   * `callId`). Undefined when it cannot be read now. `older()` returns the
   * next slice older than what `history()` replayed (history a compaction
   * cut off), oldest first, and advances past it; the slice is empty when
   * nothing older remains. `hasOlder()` says whether one may still exist.
   */
  readonly transcript?: {
    record(): readonly AgentEvent[] | undefined
    hasOlder(): boolean
    older(): readonly AgentEvent[]
  }
  readonly mcp?: {
    status(): Promise<readonly McpServerView[]>
    reconnect?(name: string): Promise<void>
    toggle?(name: string, enabled: boolean): Promise<void>
  }
  /**
   * One tool-less, single-answer side call over the current conversation
   * (`/btw`, `/recap`): nothing it does enters the session's record. The
   * answer streams to `onText`; `answer: null` without an `error` = the
   * caller aborted.
   */
  readonly sideQuery?: {
    ask(prompt: string, options?: { readonly signal?: AbortSignal; readonly onText?: (delta: string) => void }): Promise<{ readonly answer: string | null; readonly error?: string }>
  }
  /** Rename the session (persisted by the backend; reported as a
   *  `session.title{source:'user'}` event). */
  readonly rename?: { rename(title: string): Promise<void> }
  /** The session's accent colour (`/color`), kept per session; reported as
   *  a `session.color` event ('' = the theme default). */
  readonly color?: { current(): string; set(color: string): void }
  /**
   * The backend takes images in the message itself (Claude: base64 blocks):
   * the channel stages pasted and `@`-mentioned images in memory under these
   * limits instead of the DSH attachments service, and hands their facades
   * to `submit` as `AgentInput.images`, in block order.
   */
  readonly images?: { readonly limits: ImageLimitsView }
  readonly commands?: {
    list(): Promise<readonly CommandInfo[]>
  }
  readonly context?: { usage(detail: 'summary' | 'full'): Promise<ContextUsageView> }
  readonly account?: { info(): Promise<AccountView> }
  /**
   * The session's sign-in: `/login` shows `status()`, then offers the host's
   * OAuth sign-in for `oauthProvider` and `reconnect()`s so the next turn
   * runs on the fresh credential.
   */
  readonly auth?: {
    readonly oauthProvider?: string
    status(): Promise<SessionAuthView>
    /** A backend-owned login flow; the optional callback offers host OAuth
     * sign-in and reports whether a credential was saved. */
    login?(loginOAuth?: () => Promise<boolean>): Promise<void>
    reconnect(): Promise<void>
  }
  /**
   * The backend's own working-activity line, when it folds one itself (the
   * Claude backend does; a DSH session publishes through the
   * `dsh-working-activity` plugin's session projection instead and serves
   * no capability here). One `WorkingActivityView` per phase or line change
   * while the session works; a late subscriber gets the latest value once on
   * subscribe. Absent (or silent) → the UI keeps its classic spinner.
   */
  readonly workingActivity?: { subscribe(listener: (view: WorkingActivityView) => void): () => void }
  /** Backend-specific `/doctor` lines (version drift, executable, …), already
   *  localized by the backend. */
  readonly diagnostics?: { lines(): readonly string[] }
  /**
   * The session's goal (`/goal` on a non-DSH session; DSH keeps its own
   * command registry row): set or replace the objective, optionally under a
   * token budget; pause, resume, or clear it. The backend reports the
   * resulting goal as `goal.change` events (with `budget` when it measures
   * one); these calls only ask for the change.
   */
  readonly goals?: {
    set(objective: string, options?: { readonly tokenBudget?: number }): Promise<void>
    pause(): Promise<void>
    resume(): Promise<void>
    clear(): Promise<void>
  }
  /** DSH specialists not yet covered by a typed capability. */
  readonly native: { readonly dsh?: DshNative }
}

/**
 * One page of a subagent's own transcript, read from the backend's durable
 * store. The events are the child-lane leaf events (assistant.message /
 * tool.call / tool.result, oldest first) in the same vocabulary live lane
 * traffic uses; parentAgentId is the parent_agent_id of the child's
 * messages: null = a depth-1 child (spawned by the main loop) or old-format
 * metadata that never recorded it.
 */
export interface SubagentTranscriptPage {
  readonly events: readonly AgentEvent[]
  readonly parentAgentId: string | null
  /** The SessionMessage uuids the events cover (dedup keys: the live tail
   *  and an overlapping reload drop what these already account for). */
  readonly uuids: readonly string[]
  /** Older messages exist on disk before this page's first message. */
  readonly hasOlder: boolean
  /** Messages the disk transcript holds before this page's first message
   *  (the next older window asks for skipFromStart - count). */
  readonly skippedFromStart: number
  /** Opaque cursor when the native source has no absolute record count. */
  readonly sourceCursor?: string
}

/** An older slice request: `count` messages ending just before
 *  `skipFromStart` (the pagination bookkeeping of the page already shown). */
export interface SubagentTranscriptWindow {
  readonly count: number
  readonly skipFromStart: number
  readonly sourceCursor?: string
}

// Tool presentation

/** Optional decoration a backend may attach to a structured card (the
 *  host-plane `ToolViewMeta`: display-name key and colour family). */
export type ToolPresentationMeta = ToolViewMeta

/**
 * The call renders through another surface, never as a tool card:
 * `question` — the interactive questionnaire panel (the answered record is
 * projected from the paired result); `subagent` — the live subagent row;
 * `todo` — the todo panel (the backend emits `todo.write` for it).
 */
export interface SuppressedToolPresentation {
  readonly card: 'question' | 'subagent' | 'todo'
}

/** How one tool call renders: a structured card shape, or suppression. */
export type ToolCallPresentation = (ToolCallView & ToolPresentationMeta) | SuppressedToolPresentation

/** How one settled tool result renders (wins over the call view once set). */
export type ToolResultPresentation = ToolResultView & ToolPresentationMeta

/** Either half of a tool's presentation. */
export type ToolPresentation = ToolCallPresentation | ToolResultPresentation

/** Whether a call presentation suppresses the tool card. */
export function isSuppressedPresentation(
  presentation: ToolCallPresentation | undefined,
): presentation is SuppressedToolPresentation {
  return presentation !== undefined && (presentation.card === 'question' || presentation.card === 'subagent' || presentation.card === 'todo')
}

// Channel view types

/**
 * One working-activity line value a backend publishes for its own session.
 * Same shape as the DSH `dsh-working-activity` plugin's session projection,
 * so a backend without that plugin (Claude folds its own) can serve the same
 * working line. Consumers narrow with `asActivityView` before rendering, so
 * a malformed value is dropped rather than shown half-formed.
 */
export interface WorkingActivityView {
  /** Which phase the line is in; `idle` means "render nothing". */
  readonly phase: 'idle' | 'waiting' | 'thinking' | 'tool' | 'done'
  /** The line as the backend rendered it at `updatedAt`. */
  readonly line: string
  /** Whether `line` counts elapsed time (this port publishes settled copy,
   *  so a backend-authored value is `false` unless it re-renders the line). */
  readonly live: boolean
  /** Tool action verb, when the line describes a running tool. */
  readonly label?: string
  /** Tool detail fragment (path / command / pattern), when there is one. */
  readonly detail?: string
  /** The playful phrase or `⏵` self-narration currently shown, when any. */
  readonly phrase?: string
  /** Tools completed in the current turn. */
  readonly toolCount: number
  /** Wall clock the current phase began. */
  readonly phaseStartedAt: number
  /** Wall clock the current turn began (0 when no turn has started). */
  readonly turnStartedAt: number
  /** Timestamp of the last folded event (how fresh the value is). */
  readonly updatedAt: number
  /** Language the line was rendered in. */
  readonly lang: 'zh' | 'en'
}

/**
 * One file an agent declared as a final deliverable (`present`). `path` is
 * the path as the model wrote it and is what the card displays; `target`, when
 * present, is the absolute path the result resolved it to (the click target
 * and metadata source, so a later working-directory change cannot redirect
 * it). `description` is the optional note the model attached for the user.
 */
export interface ToolPresentedFile {
  readonly path: string
  /** Absolute path resolved by the producing tool, when it reported one. */
  readonly target?: string
  readonly description?: string
  /** Size in bytes when the presenter could stat the file. */
  readonly size?: number
  /** Last-modified time (Unix epoch ms) when the presenter could stat it. */
  readonly mtimeMs?: number
}

/** Pending-call render intent (structural subset of dsh-tools ToolCallView;
 *  `files` is this app's own card for explicit deliveries, see
 *  {@link ToolPresentedFile}). */
export type ToolCallView = ToolViewMeta & (
  | { readonly card: 'generic'; readonly title: string; readonly kind?: string }
  | { readonly card: 'terminal'; readonly title: string; readonly description?: string; readonly cwd?: string }
  | { readonly card: 'diff'; readonly title: string; readonly diffs: readonly ToolFileDiff[] }
  | { readonly card: 'files'; readonly files: readonly ToolPresentedFile[] }
)

/**
 * Optional backend decoration of a tool view: the i18n key of the tool's
 * display name (`tool-name-*`; absent = the card localizes the raw tool id)
 * and its colour family (absent = derived from the tool id).
 */
export interface ToolViewMeta {
  readonly displayKey?: string
  readonly category?: 'mutate' | 'exec' | 'other'
}

/**
 * One file change in a tool presentation: the before/after texts
 * (dsh-tools FileDiff; the diff is computed for display), or — for a
 * backend that only has the patch — one file's unified diff hunks, whose
 * real line numbers the card shows (`@@ -1,3 +1,3 @@\n one\n-two\n+TWO\n three\n`;
 * file headers optional). `change` marks an added / deleted file;
 * `movePath` the destination of a moved one.
 */
export type ToolFileDiff =
  | {
      readonly path: string
      /** Prior content. `null` means no before-image was available (a new
       *  file, or a call-time overwrite whose prior content the presenter
       *  cannot read) — it does not imply the old file was empty. */
      readonly oldText: string | null
      readonly newText: string
      /** 1-based file line the text's first line sits on, set only when the
       *  producer knows the text is a whole-file image (or a known slice).
       *  Absent means the position is unknown: the unified card renders the
       *  hunks but prints no file line numbers rather than inventing them
       *  (#250 P2-3, #1777). */
      readonly oldStart?: number
      readonly newStart?: number
    }
  | {
      readonly path: string
      readonly patch: string
      readonly change?: 'add' | 'delete' | 'update'
      readonly movePath?: string
    }

/** Completed-call render intent (structural subset of dsh-tools
 *  ToolResultView, plus this app's `files` delivery card). `web` results and
 *  unknown shapes fall back to raw text. */
export type ToolResultView = ToolViewMeta & (
  | { readonly card: 'generic'; readonly title?: string; readonly content?: ReadonlyArray<{ readonly type: string; readonly text?: string }> }
  | { readonly card: 'terminal'; readonly title?: string; readonly output?: string; readonly exitCode?: number; readonly signal?: string }
  | { readonly card: 'diff'; readonly title?: string; readonly diffs: readonly ToolFileDiff[] }
  | { readonly card: 'read'; readonly title?: string; readonly path?: string; readonly content?: ReadonlyArray<{ readonly type: string; readonly text?: string }> }
  | { readonly card: 'files'; readonly files: readonly ToolPresentedFile[] }
  | {
      readonly card: 'search'
      readonly shape: 'matches'
      readonly title?: string
      readonly files: ReadonlyArray<{ readonly path: string; readonly matches: ReadonlyArray<{ readonly lineNumber: number; readonly line: string }> }>
      readonly truncated: boolean
      readonly total: number
    }
  | { readonly card: 'search'; readonly shape: 'paths'; readonly title?: string; readonly paths: readonly string[]; readonly truncated: boolean; readonly total: number }
)

/**
 * Durable same-session goal projection surfaced on the channel.
 */
export interface ChannelGoal {
  id: string
  revision: number
  objective: string
  phase: 'active' | 'paused' | 'blocked' | 'complete'
  /** Total admitted goal-round cap. */
  maxGoalRounds: number
  /** Highest admitted continuation round so far. */
  roundsStarted: number
  /** Present exactly while `phase` is `blocked`. */
  blockedReason?: { code: string; message: string }
  /**
   * A backend that budgets its goals by tokens and time (Codex) reports
   * the spend here; the goal panel and status line then show it instead of
   * the round count. DSH goals carry no budget (rounds stay the readout).
   * `tokenBudget: null` = no cap.
   */
  budget?: { tokensUsed: number; tokenBudget: number | null; timeUsedSeconds: number }
}

/** One entry of the latest todo-list snapshot (mirrors dsh-tool-todo's
 *  `TodoItem`; declared locally so the adapter needn't depend on that plugin). */
export interface TodoPanelItem {
  content: string
  status: 'pending' | 'in_progress' | 'completed'
}

/** How one message to an agent travelled. The backend states the
 *  transport; it is never guessed:
 *  'parent-mediated' — the parent model relays through its own SendMessage tool;
 *  'direct-continuable' — the human prompt control plane sends to a
 *  continuable child's inbox;
 *  'agent-relay' — a model-authored relay between adjacent agents. */
export type AgentMessageVia = 'parent-mediated' | 'direct-continuable' | 'agent-relay'

/** Delivery state of one message. The fold is monotone: a view only ever
 *  advances, 'unknown' is a valid final state (no delivery fact was ever
 *  observable), and nothing goes past 'queued' without an explicit backend
 *  fact. An accepted inbox is 'queued', not read or executed. */
export type AgentMessageState = 'issued' | 'queued' | 'delivered' | 'held' | 'refused' | 'expired' | 'unknown'

/** One observed or submitted message to an agent. */
export interface AgentMessageView {
  /** The durable inbox/session message id of the accepted message, never
   *  the local submission id (that is intentId; keep the two apart).
   *  Claude's SendMessage observation has no child inbox id: the parent tool
   *  call id (durable in the parent transcript) names it. */
  readonly messageId: string
  /** The channel-minted submission id, present when this view originated
   *  from a local composer submit. */
  readonly intentId?: string
  /** Sender: an agent id / session id, the reserved 'user', or absent when
   *  only the lane is known (a parent-lane observation renders as the
   *  parent). */
  readonly from?: string
  /** Target: an agent id / session id, or the name the parent was asked to
   *  address (Claude parent-mediated, before resolution). */
  readonly to?: string
  readonly via: AgentMessageVia
  readonly text: string
  readonly state: AgentMessageState
  /** Back-reference to the fact this view came from: a parent tool call id,
   *  a durable session seq, or a prompt receipt's message id. */
  readonly sourceRef?: string
  readonly observedAt: number
  /** The parent session the observation rode; absent when unknown. */
  readonly parentSessionId?: string
}

/** UI-safe facade for one durable image block in the session transcript. */
export interface TranscriptImage {
  readonly id: string
  readonly width: number
  readonly height: number
  readonly name?: string
  /** Verified media type, when the durable reference carries one. */
  readonly mediaType?: string
  /** Stored byte size, when the durable reference carries one. */
  readonly bytes?: number
  /**
   * Absolute local path the bytes were staged from in THIS process: a pasted
   * or dropped file, or the clipboard bitmap's temp export. Display-only and
   * never persisted — the durable event carries a content hash, so images
   * restored from the session log have none.
   */
  readonly path?: string
  /**
   * True when `path` holds exactly the bytes `read()` returns — a file-backed
   * image such as a `present` deliverable. The preview's "open original"
   * action then opens that file in place instead of exporting a temp copy
   * under a content hash. Staged attachments leave this unset: their stored
   * bytes may differ from the source file, so the copy is the honest one.
   */
  readonly pathIsOriginal?: boolean
  read(signal?: AbortSignal): Promise<Uint8Array>
}

// Session catalog rows and previews

/**
 * Everything the browser shows for one session, and nothing that costs an
 * unbounded read to learn.
 *
 * That second half is an invariant, not an accident: every field here comes
 * from the persistence header, one `stat`, or a bounded window at one end of
 * the log. A session's full statistics (turn counts, tool totals, token spend)
 * require folding the entire event log, which is what the trajectory scene is
 * for — the browser stays responsive on a 4 MB log because it never asks a
 * question that big.
 */
export interface SessionSummary {
  /** Public backend archive state; archived rows remain available for lineage. */
  readonly archived?: boolean
  readonly id: string
  /**
   * The backend whose catalog lists this session (`claude`, `acp:<agent>`);
   * absent for a DSH session.
   */
  readonly backendId?: string
  readonly kind: SessionKind
  readonly title: SessionTitle
  /** Working directory recorded in the header; '' when it recorded none. */
  readonly cwd: string
  readonly createdAt: number
  /**
   * Last activity: the later of the log's own mtime and this install's
   * last-used note. Both are lower bounds on "when this session was last
   * touched" — the mtime catches writes by another client (dsh web appends to
   * the same store), the note catches a resume this install performed. The
   * later of two lower bounds is the best available answer, and unlike a
   * composite value there is no risk of stitching halves from different
   * origins: this is one scalar with two witnesses.
   */
  readonly updatedAt: number
  /** Log size in bytes; undefined when the backend owns no per-session file. */
  readonly bytes: number | undefined
  /**
   * Whether the log holds a human message (including image-only input), or
   * the read was inconclusive. False requires a complete successful scan;
   * unknown logs must stay visible and out of empty-session cleanup.
   *
   * `list()` reports *materialized* sessions, not conversations: a session
   * that only ever recorded its own boot policy is a real stored session with
   * nothing to resume. Answering this is the consumer's job — the header does
   * not promise it — and getting it wrong is why one empty row per launch used
   * to accumulate in the picker.
   */
  readonly hasPrompt: boolean
  /** Agent preset the session was composed from, when the deployment records one. */
  readonly agentPreset: string | undefined
  /** Model last seen in the log's trailing window, when one is recorded. */
  readonly model: string | undefined
  /** Sub-agent label from the run's descriptor (`subagent` kind only). */
  readonly label: string | undefined
  /** Git branch noted when this install last used the session. */
  readonly branch: string | undefined
  /** How many sub-agent runs name this session as their parent. */
  readonly childCount: number
}

/**
 * What a persisted session *is*, decided once from its immutable header.
 *
 * A closed sum rather than a pair of booleans: `isSubagent`/`isFork` would
 * admit a fourth, meaningless combination, and every reader would have to
 * re-derive the precedence between them. Deciding once, here, is also the fix
 * for the defect that started this work — `origin` and `parentSession` reached
 * the picker and were dropped on the floor.
 *
 * The discriminator is `origin`, never `parentSession`. A `/rewind` fork
 * carries `parentSession` and no `origin`, so filtering on lineage alone would
 * silently hide the user's own rewound branches along with the sub-agents.
 */
export type SessionKind =
  /** A conversation the user started. */
  | { readonly kind: 'root' }
  /**
   * A `/rewind` fork: a real conversation that inherited a prefix of its
   * parent's log. `parent` is what defines it, so it is never absent.
   */
  | { readonly kind: 'fork'; readonly parent: string }
  /**
   * A delegated sub-agent run. `origin: 'subagent'` is the authority, so the
   * lineage link is reported as it is found — a run whose header records no
   * parent is still a sub-agent run.
   */
  | {
    readonly kind: 'subagent'
    readonly parent: string | undefined
    readonly depth: number
  }

/**
 * A display title and the evidence behind it.
 *
 * The source travels with the text because the UI consumes it: a `fallback`
 * title is dimmed rather than presented as if the session were named that, and
 * a reader who wonders why a row carries a fallback label can be told. A source that
 * nothing consumed would be decoration; this one changes what is rendered.
 */
export interface SessionTitle {
  readonly text: string
  readonly source: TitleSource
}

/** Which evidence produced a session's display title. */
export type TitleSource =
  /** A `session/title` event appended after the session's own opening — a rename. */
  | 'renamed'
  /** The session's first `session/title`, written for it automatically. */
  | 'auto'
  /** No title event; the opening user prompt stands in. */
  | 'prompt'
  /** Nothing readable; the working directory's basename stands in. */
  | 'fallback'

/** One exchange in the preview pane, newest last. */
export interface PreviewEntry {
  readonly role: 'user' | 'assistant'
  readonly text: string
  readonly at: number | undefined
}

/** Capability names accepted by the host contribution spec. */
export const BACKEND_CAPABILITY_NAMES: readonly string[] = Object.freeze([
  'pendingRetraction',
  'permissions',
  'questions',
  'models',
  'effort',
  'modes',
  'channels',
  'compact',
  'init',
  'rewind',
  'fork',
  'subagents',
  'tasks',
  'transcript',
  'mcp',
  'sideQuery',
  'rename',
  'color',
  'images',
  'commands',
  'context',
  'account',
  'auth',
  'workingActivity',
  'diagnostics',
  'goals',
  'native',
])
