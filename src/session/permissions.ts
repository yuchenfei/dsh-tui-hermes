import type {
  AgentEvent,
  AgentEventMeta,
  BackendLocale,
  PermissionDecision,
  PermissionOptionView,
  PermissionOutcome,
  PermissionRequestView,
  SessionCapabilities,
} from '../contracts/dsh-tui.js'
import type {
  ApprovalCancelledPayload,
  ApprovalChoice,
  ApprovalRequestParams,
  ApprovalRespondResult,
  ApprovalSettledPayload,
  CanonicalApprovalPrompt,
  CanonicalApprovalRespondParams,
  LegacyApprovalRespondParams,
  OpenRequestEntry,
  PendingApproval,
  RequestCancelPayload,
  ServerRequest,
} from '../hermes/rpc-types.js'

export interface PermissionBridgeDeps {
  readonly sessionId: string
  readonly storedSessionId?: string
  readonly locale: () => BackendLocale
  readonly debug: (message: string) => void
  readonly emit: (events: readonly AgentEvent[], wake?: AgentEventMeta['wake']) => void
  readonly respondCanonical: (params: CanonicalApprovalRespondParams) => Promise<ApprovalRespondResult>
  readonly respondLegacy: (params: LegacyApprovalRespondParams) => Promise<ApprovalRespondResult>
  readonly getExecutionGeneration: () => number | undefined
}

interface ApprovalSnapshot {
  readonly prompts?: readonly CanonicalApprovalPrompt[] | null
  readonly pending_approval?: PendingApproval | null
  readonly open_requests?: readonly OpenRequestEntry[] | null
}

type ApprovalServerRequest = ServerRequest<'approval', ApprovalRequestParams>

export interface HermesPermissionBridge {
  readonly capability: NonNullable<SessionCapabilities['permissions']>
  handleCanonicalRequest(prompt: CanonicalApprovalPrompt): void
  handleServerRequest(request: ApprovalServerRequest): boolean
  handleApprovalCancelled(payload: ApprovalCancelledPayload): void
  handleApprovalSettled(payload: ApprovalSettledPayload): void
  handleRequestCancel(payload: RequestCancelPayload): void
  hydrateSnapshot(snapshot: ApprovalSnapshot): void
  reconcilePending(approvals: readonly PendingApproval[]): void
  withdrawAll(): void
  hasPending(): boolean
  size(): number
}

type ApprovalDetails = Omit<PendingApproval, 'request_id'> & { readonly edit?: unknown }

const choiceOrder: readonly ApprovalChoice[] = ['once', 'session', 'always', 'deny']

function approvalView(requestId: string, details: ApprovalDetails, locale: BackendLocale): PermissionRequestView {
  const { tool_name, command, description, risk, path, label, host, kind } = details
  const isEdit = kind === 'edit' || details.edit != null
  const smartDenied = details.smart_denied === true
  const allowSession = details.allow_session ?? (!smartDenied && !isEdit)
  const allowPermanent = details.allow_permanent ?? (!smartDenied && !isEdit)
  const options: Record<ApprovalChoice, PermissionOptionView> = {
    once: { id: 'once', kind: 'allow-once' },
    session: { id: 'session', kind: 'allow-always', label: locale === 'zh' ? '本次会话允许' : 'Allow for session' },
    always: { id: 'always', kind: 'allow-always', label: locale === 'zh' ? '始终允许' : 'Always allow' },
    deny: { id: 'deny', kind: 'reject' },
  }
  const choices = details.choices
  const offered = Array.isArray(choices) && choices.length > 0
    ? choiceOrder.filter(choice => choices.includes(choice))
    : choiceOrder.filter(choice => (choice !== 'session' || allowSession) && (choice !== 'always' || allowPermanent))

  const defaultToolName = isEdit
    ? 'edit'
    : (typeof kind === 'string' && kind.length > 0 && kind !== 'approval' ? kind : 'terminal')
  const effectiveCommand = typeof command === 'string' && command.length > 0
    ? command
    : (typeof host === 'string' && host.length > 0 ? host : undefined)

  return {
    requestId,
    toolName: typeof tool_name === 'string' && tool_name.length > 0 ? tool_name : defaultToolName,
    ...(effectiveCommand !== undefined ? { command: effectiveCommand } : {}),
    ...(typeof description === 'string' ? { description } : {}),
    ...(typeof risk === 'string' ? { reason: risk } : {}),
    ...(typeof path === 'string' ? { blockedPath: path } : {}),
    ...(typeof label === 'string' ? { displayName: label } : {}),
    ...(smartDenied ? { defaultToNo: true, suppressAlwaysAllow: true } : {}),
    options: offered.length > 0 ? offered.map(choice => options[choice]) : [options.once, options.deny],
  }
}

interface ApprovalTransport {
  readonly canonical?: { readonly generation: number | undefined }
  readonly rpc?: { readonly id: string; readonly request?: ApprovalServerRequest }
}

interface ParkedApproval {
  readonly view: PermissionRequestView
  canonical?: ApprovalTransport['canonical']
  rpc?: ApprovalTransport['rpc']
  answeredOutcome?: PermissionOutcome
}

function resolveDecision(view: PermissionRequestView, decision: PermissionDecision): {
  choice: ApprovalChoice
  outcome: PermissionOutcome
} {
  switch (decision.kind) {
    case 'allow-once': return { choice: 'once', outcome: 'allow-once' }
    case 'reject': return { choice: 'deny', outcome: 'rejected' }
    case 'allow-always': {
      const offered = (choice: ApprovalChoice) => view.options.some(option => option.id === choice)
      const { optionId } = decision
      const choice = (optionId === 'session' || optionId === 'always') && offered(optionId)
        ? optionId
        : offered('session') ? 'session' : offered('always') ? 'always' : 'once'
      return { choice, outcome: 'allow-always' }
    }
  }
}

export function createHermesPermissionBridge(deps: PermissionBridgeDeps): HermesPermissionBridge {
  const parked = new Map<string, ParkedApproval>()
  const byRpcId = new Map<string, ParkedApproval>()

  function clearRpcIndex(entry: ParkedApproval): void {
    const id = entry.rpc?.id
    if (id !== undefined && byRpcId.get(id) === entry) byRpcId.delete(id)
  }

  function park(requestId: string, details: ApprovalDetails, transport?: ApprovalTransport): void {
    const existing = parked.get(requestId)
    const entry = existing ?? { view: approvalView(requestId, details, deps.locale()) }
    if (transport?.canonical) entry.canonical = transport.canonical
    const rpc = transport?.rpc
    // A snapshot carries the RPC ID. A live delivery supplies the response callback.
    if (rpc && (rpc.request || rpc.id !== entry.rpc?.id)) {
      clearRpcIndex(entry)
      entry.rpc = rpc
      byRpcId.set(rpc.id, entry)
    }
    if (existing) return
    parked.set(requestId, entry)
    deps.emit([{ type: 'permission.request', request: entry.view }])
  }

  function settle(entry: ParkedApproval, outcome: PermissionOutcome): void {
    const { requestId } = entry.view
    // A notification may settle this entry while its RPC is in flight.
    if (parked.get(requestId) !== entry) return
    parked.delete(requestId)
    clearRpcIndex(entry)
    deps.emit([{ type: 'permission.settled', requestId, outcome }])
  }

  function prune(keep: ReadonlySet<string>): void {
    for (const [id, entry] of [...parked]) {
      if (!keep.has(id)) settle(entry, 'cancelled')
    }
  }

  function parkCanonical(prompt: CanonicalApprovalPrompt): void {
    park(prompt.prompt_id, prompt, { canonical: { generation: prompt.execution_generation } })
  }

  async function respond(requestId: string, decision: PermissionDecision): Promise<void> {
    const entry = parked.get(requestId)
    if (!entry || entry.answeredOutcome !== undefined) return

    const { choice, outcome } = resolveDecision(entry.view, decision)
    entry.answeredOutcome = outcome
    try {
      if (entry.rpc?.request) {
        entry.rpc.request.respond({ choice })
      } else {
        const generation = entry.canonical ? entry.canonical.generation ?? deps.getExecutionGeneration() : undefined
        if (typeof generation === 'number') {
          await deps.respondCanonical({
            session_id: deps.sessionId, execution_generation: generation, prompt_id: requestId, choice,
          })
        } else {
          await deps.respondLegacy({
            session_id: deps.sessionId, request_id: requestId, choice,
            ...(decision.kind === 'reject' && decision.message ? { reason: decision.message } : {}),
          })
        }
      }
    } catch {
      deps.debug('Hermes approval response failed')
      settle(entry, 'cancelled')
      return
    }
    settle(entry, outcome)
  }

  const matchesSession = (sessionId: unknown): boolean => {
    if (typeof sessionId !== 'string' || sessionId === '') return true
    return sessionId === deps.sessionId || (deps.storedSessionId !== undefined && sessionId === deps.storedSessionId)
  }

  return {
    capability: {
      respond(requestId, decision) { void respond(requestId, decision) },
      pending: () => [...parked.values()].filter(entry => entry.answeredOutcome === undefined).map(entry => entry.view),
    },
    handleCanonicalRequest(prompt) {
      if (prompt.kind === undefined || prompt.kind === 'approval') parkCanonical(prompt)
    },
    handleServerRequest(request) {
      const { id, params } = request
      if (request.method !== 'approval' || !matchesSession(params.session_id)) return false
      park(params.request_id || id, params, { rpc: { id, request } })
      return true
    },
    handleApprovalCancelled(payload) {
      const explicitIds = [payload.session_id, payload.stored_session_id]
        .filter((id): id is string => typeof id === 'string' && id !== '')
      if (explicitIds.length > 0 && !explicitIds.some(id => id === deps.sessionId || id === deps.storedSessionId)) return
      const { request_ids } = payload
      if (Array.isArray(request_ids) && request_ids.length > 0) {
        for (const id of request_ids) {
          const entry = parked.get(id)
          if (entry) settle(entry, 'cancelled')
        }
      } else {
        for (const entry of [...parked.values()]) settle(entry, 'cancelled')
      }
    },
    handleApprovalSettled(payload) {
      const entry = parked.get(payload.prompt_id)
      if (entry) settle(entry, entry.answeredOutcome ?? 'cancelled')
    },
    handleRequestCancel(payload) {
      if (payload.method && payload.method !== 'approval') return
      const entry = byRpcId.get(payload.id) ?? parked.get(payload.id)
      if (entry) settle(entry, entry.answeredOutcome ?? 'cancelled')
    },
    hydrateSnapshot(snapshot) {
      const keep = new Set<string>()
      for (const prompt of snapshot.prompts ?? []) {
        if (prompt.kind !== undefined && prompt.kind !== 'approval') continue
        keep.add(prompt.prompt_id)
        parkCanonical(prompt)
      }
      const approval = snapshot.pending_approval
      if (approval) {
        keep.add(approval.request_id)
        park(approval.request_id, approval)
      }
      for (const open of snapshot.open_requests ?? []) {
        if (open.method !== 'approval') continue
        const params = open.params ?? {}
        if (!matchesSession(params.session_id)) continue
        const id = typeof params.request_id === 'string' && params.request_id ? params.request_id : open.id
        keep.add(id)
        park(id, params, { rpc: { id: open.id } })
      }
      prune(keep)
    },
    reconcilePending(approvals) {
      const keep = new Set<string>()
      for (const approval of approvals) {
        keep.add(approval.request_id)
        park(approval.request_id, approval)
      }
      prune(keep)
    },
    withdrawAll() {
      for (const entry of [...parked.values()]) settle(entry, 'cancelled')
    },
    hasPending: () => parked.size > 0,
    size: () => parked.size,
  }
}
