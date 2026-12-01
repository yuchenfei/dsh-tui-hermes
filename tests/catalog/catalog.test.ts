import { afterEach, expect, test } from 'bun:test'
import { createHermesSessionCatalog } from '../../src/catalog/catalog.js'
import type { BackendHost } from '../../src/contracts/dsh-tui.js'
import { activeGatewayPoolSize, closeHermesGatewayPool } from '../../src/hermes/pool.js'
import { createMockGateway, type MockGateway } from '../helpers/mock-gateway.js'

const host: BackendHost = {
  cwd: '/workspace/app',
  locale: () => 'en',
  debug: () => undefined,
  warn: () => undefined,
}

function setup(canonical = true) {
  const gateway = createMockGateway({ canonical })
  const catalog = createHermesSessionCatalog({
    host,
    env: { HERMES_HOME: '/mock/hermes' },
    poolOptions: {
      poolKey: 'catalog-test',
      clientOptions: { WebSocketCtor: gateway.WebSocketCtor, heartbeatIntervalMs: 0 },
      attachOptions: {
        resolveExecutable: async () => ({ path: 'hermes', source: 'env' }),
        execCommand: async () => ({
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify(await gateway.attach('start')),
        }),
      },
    },
  })
  return { catalog, gateway }
}

function calls(gateway: MockGateway) {
  return gateway.rpcCalls.filter(call => call.method !== 'runtime.describe' && call.method !== 'client.capabilities')
    .map(({ method, params }) => ({ method, params }))
}

afterEach(closeHermesGatewayPool)

test('catalog connects lazily and lists the host project and its worktrees', async () => {
  const { catalog, gateway } = setup()
  expect(catalog.snapshotKey?.()).toBe('hermes:/mock/hermes')
  expect(catalog.deleteAction).toBe('archive')
  expect(activeGatewayPoolSize()).toBe(0)
  expect(gateway.attachCalls).toEqual([])

  gateway.onRpc('projects.for_cwd', () => ({ project: { id: 'app' }, cwd: host.cwd }))
  const root = { id: 'root', cwd: host.cwd, started_at: 1, message_count: 0 }
  const fork = {
    id: 'fork', cwd: '/workspace/worktree', title: 'Saved title', _branched_from: 'root',
    model: 'model', git_branch: 'feature', archived: true, started_at: 1.2345, last_active: 3.125,
  }
  gateway.onRpc('projects.project_sessions', () => ({ project: { repos: [
    { groups: [{ sessions: [root] }, { sessions: null }] },
    { groups: [{ sessions: [fork, root] }] },
    {},
  ] } }))
  const partial: unknown[] = []
  const rows = await catalog.list(undefined, value => partial.push(value))
  expect(rows).toEqual([
    {
      id: 'fork', backendId: 'hermes', cwd: '/workspace/worktree', title: { text: 'Saved title', source: 'renamed' },
      kind: { kind: 'fork', parent: 'root' }, model: 'model', branch: 'feature', archived: true,
      createdAt: 1235, updatedAt: 3125, hasPrompt: true, bytes: undefined, agentPreset: undefined,
      label: undefined, childCount: 0,
    },
    {
      id: 'root', backendId: 'hermes', cwd: host.cwd, title: { text: 'app', source: 'fallback' },
      kind: { kind: 'root' }, model: undefined, branch: undefined, createdAt: 1000, updatedAt: 1000,
      hasPrompt: false, bytes: undefined, agentPreset: undefined, label: undefined, childCount: 0,
    },
  ])
  expect(partial).toEqual([rows])
  expect(calls(gateway)).toEqual([
    { method: 'projects.for_cwd', params: { cwd: host.cwd } },
    { method: 'projects.project_sessions', params: { project_id: 'app' } },
  ])
})

const storedPicker = { scope: 'stored', picker: true, limit: 200 }

function rpcError(message: string, code: number, data?: unknown) {
  return Object.assign(new Error(message), { code, data })
}

test('global listing follows at most five cursors and sorts across pages', async () => {
  const { catalog, gateway } = setup()
  let page = 0
  gateway.onRpc('session.list', () => {
    page += 1
    return {
      scope: 'stored', next_cursor: `cursor-${page}`,
      sessions: [{ id: `row-${page}`, started_at: page }],
    }
  })
  const rows = await catalog.list({ allProjects: true, cwd: '/ignored' })
  expect(rows.map(row => row.id)).toEqual(['row-5', 'row-4', 'row-3', 'row-2', 'row-1'])
  expect(calls(gateway)).toEqual([
    { method: 'session.list', params: storedPicker },
    ...[1, 2, 3, 4].map(n => ({ method: 'session.list', params: { ...storedPicker, cursor: `cursor-${n}` } })),
  ])
})

test.each(['missing method', 'lookup error', 'no project'])(
  'canonical scoped listing uses the workspace picker after %s', async (outcome) => {
    const { catalog, gateway } = setup()
    const cwd = '/other/app'
    gateway.onRpc('projects.for_cwd', () => {
      if (outcome === 'missing method') throw rpcError('Not implemented', -32601)
      if (outcome === 'lookup error') throw rpcError('Lookup failed', 4001)
      return { project: null, cwd }
    })
    gateway.onRpc('session.list', params => params.cursor
      ? { scope: 'stored', sessions: [{ id: 'fork', parent_session_id: 'root' }], next_cursor: null }
      : { scope: 'stored', sessions: [
        { id: 'child', source: 'subagent', preview: 'A prompt', parent_session_id: 'root', archived: false,
          message_count: 2, started_at: 1_800_000_000_000, last_active_at: 1_800_000_000_100 },
        { id: 'orphan', source: 'subagent' },
      ], next_cursor: 'page-2' })
    const [child, orphan, fork] = await catalog.list({ cwd })
    expect(child).toMatchObject({
      kind: { kind: 'subagent', parent: 'root', depth: 1 }, title: { text: 'A prompt', source: 'prompt' },
      createdAt: 1_800_000_000_000, updatedAt: 1_800_000_000_100, hasPrompt: true,
    })
    expect(child).not.toHaveProperty('archived')
    expect(orphan).toMatchObject({ kind: { kind: 'subagent', parent: undefined, depth: 1 } })
    expect(fork).toMatchObject({ kind: { kind: 'fork', parent: 'root' } })
    expect(calls(gateway)).toEqual([
      { method: 'projects.for_cwd', params: { cwd } },
      { method: 'session.list', params: { ...storedPicker, workspace: cwd } },
      { method: 'session.list', params: { ...storedPicker, workspace: cwd, cursor: 'page-2' } },
    ])
  },
)

test('legacy listing uses the bare request and preserves unknown prompt state', async () => {
  const { catalog, gateway } = setup(false)
  gateway.onRpc('session.list', () => ({ sessions: [{ id: 'legacy', started_at: 5, message_count: null }] }))
  const [row] = await catalog.list({ cwd: '' })
  expect(row).toMatchObject({ id: 'legacy', cwd: '', hasPrompt: true, updatedAt: 5000,
    title: { text: 'legacy', source: 'fallback' }, kind: { kind: 'root' } })
  await catalog.list({ allProjects: true })
  expect(calls(gateway)).toEqual([
    { method: 'projects.for_cwd', params: { cwd: host.cwd } },
    { method: 'session.list', params: { limit: 200 } },
    { method: 'session.list', params: { limit: 200 } },
  ])
})

test('info checks the scoped project before consulting the global picker', async () => {
  const { catalog, gateway } = setup()
  gateway.onRpc('projects.for_cwd', () => ({ project: { id: 'app' }, cwd: host.cwd }))
  gateway.onRpc('projects.project_sessions', () => ({ project: { repos: [
    { groups: [{ sessions: [{ id: 'local' }] }] },
  ] } }))
  gateway.onRpc('session.list', () => ({ sessions: [{ id: 'remote' }], next_cursor: null }))
  expect(await catalog.info?.('local', host.cwd)).toMatchObject({ id: 'local' })
  expect(calls(gateway).map(call => call.method)).toEqual(['projects.for_cwd', 'projects.project_sessions'])
  expect(await catalog.info?.('remote', host.cwd)).toMatchObject({ id: 'remote' })
  expect(await catalog.info?.('missing')).toBeUndefined()
  expect(calls(gateway).slice(2)).toEqual([
    { method: 'projects.for_cwd', params: { cwd: host.cwd } },
    { method: 'projects.project_sessions', params: { project_id: 'app' } },
    { method: 'session.list', params: storedPicker },
    { method: 'session.list', params: storedPicker },
  ])
  expect(gateway.attachCalls).toEqual(['start'])
})

test('a failed listing leaves the partial callback untouched', async () => {
  const { catalog, gateway } = setup()
  gateway.onRpc('session.list', () => { throw rpcError('Store unavailable', 4001) })
  const partial: unknown[] = []
  await expect(catalog.list({ allProjects: true }, rows => partial.push(rows))).rejects.toThrow('Store unavailable')
  expect(partial).toEqual([])
})

test('canonical preview reads through skipped rows and returns the latest visible entries newest last', async () => {
  const { catalog, gateway } = setup()
  gateway.onRpc('session.transcript', params => params.cursor ? {
    session_id: 'chat', next_cursor: 'older', rows: [
      { role: 'user', content: 'earlier' },
      { role: 'user', content: [{ type: 'image_url' }], timestamp: 2.5 },
    ],
  } : {
    session_id: 'chat', next_cursor: 'older', rows: [
      { role: 'system', content: 'hidden' },
      { role: 'user', row_kind: 'compaction', content: 'hidden' },
      { role: 'assistant', content: [{ type: 'text', text: 'answer' }], timestamp: 1_800_000_000_100 },
      { role: 'tool', content: 'hidden' },
    ],
  })
  expect(await catalog.preview?.('chat', { limit: 2, cwd: host.cwd })).toEqual([
    { role: 'user', text: '[image]', at: 2500 },
    { role: 'assistant', text: 'answer', at: 1_800_000_000_100 },
  ])
  expect(calls(gateway)).toEqual([
    { method: 'session.transcript', params: { session_id: 'chat', order: 'latest', limit: 2 } },
    { method: 'session.transcript', params: { session_id: 'chat', order: 'latest', limit: 2, cursor: 'older' } },
  ])
})

test.each([true, false])('preview skips synthetic notifications (canonical=%s)', async canonical => {
  const { catalog, gateway } = setup(canonical)
  const rows = [
    { role: 'user', text: 'Please review this' },
    { role: 'assistant', text: 'Review started' },
    { role: 'user', display_kind: 'async_delegation_complete', text: '[ASYNC DELEGATION BATCH COMPLETE — deleg_e15a8990]' },
    { role: 'user', display_kind: 'process_complete', text: 'Process completed with raw output' },
    ...['auto_continue', 'model_switch', 'personality_switch', 'internal_notification'].map(display_kind => ({
      role: 'user', display_kind, text: `Raw ${display_kind}`,
    })),
    { role: 'user', content: [{ type: 'text', text: '  [ASYNC DELEGATION COMPLETE - old-id]\nLegacy notice' }] },
  ]
  if (canonical) gateway.onRpc('session.transcript', () => ({ session_id: 'chat', rows }))
  else gateway.onRpc('session.history', () => ({ messages: rows }))
  expect(await catalog.preview?.('chat', { limit: 2 })).toEqual([
    { role: 'user', text: 'Please review this', at: undefined },
    { role: 'assistant', text: 'Review started', at: undefined },
  ])
})

test('preview discards stale rows when the transcript cursor resets', async () => {
  const { catalog, gateway } = setup()
  gateway.onRpc('session.transcript', ({ cursor }) => ({
    session_id: 'chat', reset: true, next_cursor: cursor ? null : 'old-cursor',
    rows: [{ role: 'user', text: cursor ? 'current transcript' : 'stale transcript' }],
  }))
  expect(await catalog.preview?.('chat', { limit: 2 })).toEqual([
    { role: 'user', text: 'current transcript', at: undefined },
  ])
})

test('a nonpositive preview limit leaves the gateway disconnected', async () => {
  const { catalog, gateway } = setup()
  expect(await catalog.preview?.('chat', { limit: -1 })).toEqual([])
  expect(gateway.attachCalls).toEqual([])
})

test('canonical preview caps the wire limit at twenty', async () => {
  const { catalog, gateway } = setup()
  gateway.onRpc('session.transcript', () => ({ session_id: 'chat', rows: [] }))
  expect(await catalog.preview?.('chat', { limit: 50 })).toEqual([])
  expect(calls(gateway)).toEqual([
    { method: 'session.transcript', params: { session_id: 'chat', order: 'latest', limit: 20 } },
  ])
})

test.each([true, false])('history serves the trailing preview when transcript is unavailable (canonical=%s)', async canonical => {
  const { catalog, gateway } = setup(canonical)
  gateway.onRpc('session.history', () => ({ count: 9, messages: [
    { role: 'compaction', text: 'hidden' },
    ...Array.from({ length: 8 }, (_, index) => ({ role: 'user', text: `message ${index}` })),
  ] }))
  expect(await catalog.preview?.('chat')).toEqual(Array.from({ length: 6 }, (_, index) => ({
    role: 'user', text: `message ${index + 2}`, at: undefined,
  })))
  expect(calls(gateway)).toEqual([
    ...(canonical ? [{ method: 'session.transcript', params: { session_id: 'chat', order: 'latest', limit: 6 } }] : []),
    { method: 'session.history', params: { session_id: 'chat' } },
  ])
})

test('preview propagates transcript errors other than method not found', async () => {
  const { catalog, gateway } = setup()
  gateway.onRpc('session.transcript', () => { throw rpcError('Transcript unavailable', 4001) })
  await expect(catalog.preview!('chat')).rejects.toThrow('Transcript unavailable')
  expect(calls(gateway).map(call => call.method)).toEqual(['session.transcript'])
})

test('blank rename fails before opening a gateway connection', async () => {
  const { catalog, gateway } = setup()
  await expect(catalog.rename!('chat', ' \t ')).rejects.toThrow(/title/i)
  expect(gateway.attachCalls).toEqual([])
})

test('canonical rename trims the title and begins at revision zero', async () => {
  const { catalog, gateway } = setup()
  gateway.onRpc('session.mutate', () => ({ revision: 1, title: 'Saved name' }))
  await catalog.rename?.('chat', '  Saved name  ', host.cwd)
  expect(calls(gateway)).toEqual([{ method: 'session.mutate', params: {
    session_id: 'chat', operation: 'rename', payload: { title: 'Saved name' },
    expected_revision: 0, request_id: expect.stringMatching(/^[\da-f-]{36}$/u),
  } }])
})

test.each(['revision_conflict', 'stale_generation'])('canonical archive retries once after %s', async reason => {
  const { catalog, gateway } = setup()
  gateway.onRpc('session.mutate', params => {
    if (params.expected_revision === 0) {
      throw rpcError('Stale mutation', 4001, { reason, revision: 7, execution_generation: 3 })
    }
    return { archived: true, revision: 8 }
  })
  await catalog.delete?.('chat', host.cwd)
  const requests = calls(gateway)
  expect(requests).toEqual([
    { method: 'session.mutate', params: {
      session_id: 'chat', operation: 'archive', payload: { archived: true },
      expected_revision: 0, request_id: expect.any(String),
    } },
    { method: 'session.mutate', params: {
      session_id: 'chat', operation: 'archive', payload: { archived: true },
      expected_revision: 7, expected_generation: 3, request_id: expect.any(String),
    } },
  ])
  expect(requests[0]?.params.request_id).not.toBe(requests[1]?.params.request_id)
})

test('a second mutation conflict is returned to the caller', async () => {
  const { catalog, gateway } = setup()
  gateway.onRpc('session.mutate', () => {
    throw rpcError('Still stale', 4001, { reason: 'revision_conflict', revision: 2 })
  })
  await expect(catalog.rename!('chat', 'new title')).rejects.toThrow('Still stale')
  expect(calls(gateway).map(call => call.params.expected_revision)).toEqual([0, 2])
})

test.each([true, false])('uses legacy mutations when session.mutate is unavailable (canonical=%s)', async canonical => {
  const { catalog, gateway } = setup(canonical)
  gateway.onRpc('session.title', () => ({ title: 'name' }))
  gateway.onRpc('session.archive', () => ({ archived: true }))
  await catalog.rename?.('chat', ' name ')
  await catalog.delete?.('chat')
  const requests = calls(gateway)
  expect(requests.map(call => call.method)).toEqual([
    ...(canonical ? ['session.mutate'] : []), 'session.title',
    ...(canonical ? ['session.mutate'] : []), 'session.archive',
  ])
  expect(requests.filter(call => call.method !== 'session.mutate')).toEqual([
    { method: 'session.title', params: { session_id: 'chat', title: 'name' } },
    { method: 'session.archive', params: { session_id: 'chat', archived: true } },
  ])
})

test('canonical mutation propagates refusal errors instead of invoking a legacy write', async () => {
  const { catalog, gateway } = setup()
  gateway.onRpc('session.mutate', () => { throw rpcError('Session is read-only', 4001) })
  await expect(catalog.delete!('chat')).rejects.toThrow('Session is read-only')
  expect(calls(gateway).map(call => call.method)).toEqual(['session.mutate'])
})
