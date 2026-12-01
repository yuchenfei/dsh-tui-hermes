import { randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import type {
  BackendHost,
  PreviewEntry,
  SessionCatalog,
  SessionKind,
  SessionListScope,
  SessionSummary,
  SessionTitle,
} from '../contracts/dsh-tui.js'
import { resolveHermesHome } from '../detect.js'
import { acquireHermesGateway, type AcquireGatewayOptions } from '../hermes/pool.js'
import {
  extractMutationFence,
  isMethodNotFoundError,
  transcriptNotificationKind,
  type CanonicalSessionListRow,
  type LegacySessionListRow,
  type ProjectSessionRow,
  type ProjectsForCwdResult,
  type ProjectsProjectSessionsResult,
  type SessionHistoryResult,
  type SessionListResult,
  type SessionMutateParams,
  type SessionMutateResult,
  type StoredTranscriptResult,
  type TranscriptMessage,
} from '../hermes/rpc-types.js'
import type { HermesGatewayClient } from '../hermes/ws-client.js'

export interface HermesCatalogOptions {
  readonly host?: BackendHost
  readonly env?: NodeJS.ProcessEnv
  readonly poolOptions?: AcquireGatewayOptions
}

const defaultHost: BackendHost = {
  get cwd() { return process.cwd() },
  locale: () => 'en',
  debug: () => undefined,
  warn: () => undefined,
}

const LIST_LIMIT = 200
const MAX_LIST_PAGES = 5

type CatalogRow = ProjectSessionRow | CanonicalSessionListRow | LegacySessionListRow

function epochMs(timestamp: number): number {
  return Math.round(timestamp < 1e12 ? timestamp * 1000 : timestamp)
}

function sessionKind(row: CatalogRow): SessionKind {
  const branchParent = '_branched_from' in row ? row._branched_from : undefined
  const storedParent = 'parent_session_id' in row ? row.parent_session_id : undefined
  const parent = branchParent || storedParent || undefined
  if (row.source === 'subagent') return { kind: 'subagent', parent, depth: 1 }
  return parent ? { kind: 'fork', parent } : { kind: 'root' }
}

function sessionTitle(row: CatalogRow, cwd: string): SessionTitle {
  if (row.title?.trim()) return { text: row.title, source: 'renamed' }
  if (row.preview?.trim()) return { text: row.preview, source: 'prompt' }
  return { text: basename(cwd) || row.id, source: 'fallback' }
}

function summarize(row: CatalogRow): SessionSummary {
  const cwd = row.cwd ?? ''
  const lastActive = 'last_active_at' in row ? row.last_active_at
    : 'last_active' in row ? row.last_active : undefined
  const createdAt = epochMs(row.started_at ?? 0)
  const updatedAt = Math.max(createdAt, epochMs(lastActive ?? row.started_at ?? 0))
  return {
    id: row.id,
    backendId: 'hermes',
    ...(row.archived === true ? { archived: true } : {}),
    kind: sessionKind(row),
    title: sessionTitle(row, cwd),
    cwd,
    createdAt,
    updatedAt,
    bytes: undefined,
    hasPrompt: typeof row.message_count === 'number' ? row.message_count > 0 : true,
    agentPreset: undefined,
    model: row.model ?? undefined,
    label: undefined,
    branch: 'git_branch' in row ? row.git_branch ?? undefined : undefined,
    childCount: 0,
  }
}

async function findProjectId(client: HermesGatewayClient, cwd: string): Promise<string | undefined> {
  try {
    const { project } = await client.request<ProjectsForCwdResult>('projects.for_cwd', { cwd })
    return project?.id
  } catch {
    return undefined
  }
}

function matchesWorkspaceCwd(rowCwd: string, workspace: string): boolean {
  const normRow = rowCwd.replace(/[/\\]+$/u, '')
  const normWorkspace = workspace.replace(/[/\\]+$/u, '')
  if (!normRow || !normWorkspace) return true
  return normRow === normWorkspace
    || normRow.startsWith(`${normWorkspace}/`)
    || normRow.startsWith(`${normWorkspace}\\`)
}

async function listStored(client: HermesGatewayClient, workspace?: string): Promise<CatalogRow[]> {
  if (!client.isCanonical) {
    const { sessions } = await client.request<SessionListResult>('session.list', { limit: LIST_LIMIT })
    if (!workspace) return [...sessions]
    return sessions.filter(row => !row.cwd || matchesWorkspaceCwd(row.cwd, workspace))
  }

  const rows: CatalogRow[] = []
  const seenCursors = new Set<string>()
  let cursor: string | null | undefined
  for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
    const result = await client.request<SessionListResult>('session.list', {
      scope: 'stored', picker: true, limit: LIST_LIMIT,
      ...(workspace ? { workspace } : {}),
      ...(cursor ? { cursor } : {}),
    })
    rows.push(...result.sessions)
    cursor = result.next_cursor
    if (!cursor || seenCursors.has(cursor)) break
    seenCursors.add(cursor)
  }
  return rows
}

async function listRows(client: HermesGatewayClient, cwd?: string): Promise<SessionSummary[]> {
  const projectId = cwd ? await findProjectId(client, cwd) : undefined
  let rows: CatalogRow[] | undefined
  if (projectId) {
    try {
      const { project } = await client.request<ProjectsProjectSessionsResult>('projects.project_sessions', { project_id: projectId })
      if (project) {
        rows = (project.repos ?? []).flatMap(repo =>
          (repo.groups ?? []).flatMap(group => group.sessions ?? []))
      }
    } catch {
      // Fall back to stored session listing if project session lookup fails.
    }
  }
  if (rows === undefined) {
    rows = await listStored(client, cwd)
  }

  const summaries = new Map<string, SessionSummary>()
  for (const row of rows) {
    if (!summaries.has(row.id)) summaries.set(row.id, summarize(row))
  }
  return [...summaries.values()].sort((a, b) => b.updatedAt - a.updatedAt)
}

function previewEntry(row: TranscriptMessage): PreviewEntry | undefined {
  const { role, content, timestamp } = row
  if (row.display_kind === 'hidden' || row.row_kind === 'compaction' || (role !== 'user' && role !== 'assistant')) return undefined

  let text = row.text?.trim() ? row.text : ''
  if (!text && typeof content === 'string') text = content
  if (!text && Array.isArray(content)) {
    const parts: string[] = []
    let hasImage = false
    for (const block of content as unknown[]) {
      if (block === null || typeof block !== 'object') continue
      const { type, text: part } = block as { type?: unknown; text?: unknown }
      if (type === 'text' && typeof part === 'string') parts.push(part)
      if (type === 'image_url' || type === 'image' || type === 'input_image') hasImage = true
    }
    text = parts.join('\n')
    if (!text.trim() && role === 'user' && hasImage) text = '[image]'
  }
  if (!text.trim() || transcriptNotificationKind(row.display_kind, role === 'user' ? text : '') !== undefined) return undefined
  return { role, text, at: timestamp == null ? undefined : epochMs(timestamp) }
}

function collectNewest(entries: PreviewEntry[], rows: readonly TranscriptMessage[], limit: number): void {
  for (let index = rows.length - 1; index >= 0 && entries.length < limit; index -= 1) {
    const entry = previewEntry(rows[index]!)
    if (entry) entries.push(entry)
  }
}

async function readPreview(client: HermesGatewayClient, sessionId: string, limit: number): Promise<PreviewEntry[]> {
  const entries: PreviewEntry[] = []
  if (client.isCanonical) {
    try {
      const seen = new Set<string>()
      let cursor: string | null | undefined
      do {
        const result: StoredTranscriptResult = await client.request('session.transcript', {
          session_id: sessionId, order: 'latest', limit,
          ...(cursor ? { cursor } : {}),
        })
        if (result.reset) entries.length = 0
        collectNewest(entries, result.rows, limit)
        cursor = result.next_cursor
        if (!cursor || seen.has(cursor)) break
        seen.add(cursor)
      } while (entries.length < limit)
      return entries.reverse()
    } catch (error) {
      if (!isMethodNotFoundError(error)) throw error
      entries.length = 0
    }
  }
  const { messages } = await client.request<SessionHistoryResult>('session.history', { session_id: sessionId })
  collectNewest(entries, messages, limit)
  return entries.reverse()
}

type CatalogMutation =
  | { operation: 'rename'; payload: { title: string } }
  | { operation: 'archive'; payload: { archived: true } }

async function mutateSession(client: HermesGatewayClient, sessionId: string, mutation: CatalogMutation): Promise<void> {
  if (client.isCanonical) {
    const request = (revision: number, generation?: number) => {
      const params: SessionMutateParams = {
        session_id: sessionId,
        request_id: randomUUID(),
        expected_revision: revision,
        ...(generation === undefined ? {} : { expected_generation: generation }),
        ...mutation,
      }
      return client.request<SessionMutateResult>('session.mutate', { ...params })
    }

    try {
      try {
        await request(0)
      } catch (error) {
        const fence = extractMutationFence(error)
        if (fence?.revision === undefined) throw error
        await request(fence.revision, fence.executionGeneration)
      }
      return
    } catch (error) {
      if (!isMethodNotFoundError(error)) throw error
    }
  }

  const method = mutation.operation === 'rename' ? 'session.title' : 'session.archive'
  await client.request(method, { session_id: sessionId, ...mutation.payload })
}

export function createHermesSessionCatalog(options: HermesCatalogOptions = {}): SessionCatalog {
  const host = options.host ?? defaultHost
  const env = options.env ?? options.poolOptions?.env ?? process.env

  async function withGateway<T>(run: (client: HermesGatewayClient) => Promise<T>): Promise<T> {
    const lease = acquireHermesGateway(host, { ...options.poolOptions, env })
    try {
      await lease.client.connect()
      return await run(lease.client)
    } finally {
      lease.release()
    }
  }

  return {
    deleteAction: 'archive',
    snapshotKey: () => `hermes:${resolveHermesHome(env)}`,
    async list(scope?: SessionListScope, onPartial?) {
      const cwd = scope?.allProjects ? undefined : scope?.cwd || host.cwd
      const rows = await withGateway(client => listRows(client, cwd))
      onPartial?.(rows)
      return rows
    },
    info(sessionId, cwd) {
      return withGateway(async client => {
        if (cwd) {
          const scoped = (await listRows(client, cwd)).find(row => row.id === sessionId)
          if (scoped) return scoped
        }
        return (await listRows(client)).find(row => row.id === sessionId)
      })
    },
    async preview(sessionId, { limit = 6 } = {}) {
      const size = Math.min(20, Math.max(0, Math.trunc(limit)))
      if (!size) return []
      return withGateway(client => readPreview(client, sessionId, size))
    },
    async rename(sessionId, title) {
      const trimmed = title.trim()
      if (!trimmed) throw new Error('Session title cannot be blank')
      await withGateway(client => mutateSession(client, sessionId, { operation: 'rename', payload: { title: trimmed } }))
    },
    delete(sessionId) {
      return withGateway(client => mutateSession(client, sessionId, { operation: 'archive', payload: { archived: true } }))
    },
  }
}
