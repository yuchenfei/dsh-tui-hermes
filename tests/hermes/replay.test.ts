import { describe, expect, test } from 'bun:test'
import { createSessionReplayTracker, type ReplayRpcClient } from '../../src/hermes/replay.js'
import type { SessionEventsSinceResult } from '../../src/hermes/rpc-types.js'

function mockClient(
  handler: (method: string, params: Record<string, unknown>) => Promise<unknown>,
  isCanonical = true,
): ReplayRpcClient {
  return {
    isCanonical,
    request: <T = unknown>(method: string, params: Record<string, unknown> = {}) =>
      handler(method, params) as Promise<T>,
  }
}

describe('SessionReplayTracker', () => {
  test('tracks monotonic seq, deduplicates replayed frames, and flags epoch changes or replay gaps', () => {
    const tracker = createSessionReplayTracker()
    tracker.syncFromSnapshot({ last_sequence: 5, replay_epoch: 'ep-a', authority_epoch: 1 })

    expect(tracker.observe({ type: 'message.delta', seq: 5, replay_epoch: 'ep-a', authority_epoch: 1 })).toEqual({
      duplicate: true,
      epochChanged: false,
      gapDetected: false,
    })
    expect(tracker.observe({ type: 'message.delta', seq: 6, replay_epoch: 'ep-a', authority_epoch: 1 })).toEqual({
      duplicate: false,
      epochChanged: false,
      gapDetected: false,
    })
    expect(tracker.lastSeenSeq).toBe(6)

    // Epoch changed -> signals resnapshot instead of silently dropping
    expect(tracker.observe({ type: 'message.delta', seq: 1, replay_epoch: 'ep-b', authority_epoch: 2 })).toEqual({
      duplicate: false,
      epochChanged: true,
      gapDetected: false,
    })

    // Fanout overflow gap event
    expect(tracker.observe({ type: 'session.replay_gap', payload: { latest_seq: 99, replay_epoch: 'ep-a' } })).toEqual({
      duplicate: false,
      epochChanged: true,
      gapDetected: true,
    })
  })

  test('recovers missed events incrementally via session.events.since and returns open_requests', async () => {
    const tracker = createSessionReplayTracker()
    tracker.syncFromSnapshot({ last_sequence: 10, replay_epoch: 'ep-1', authority_epoch: 3 })

    let sentParams: Record<string, unknown> | undefined
    const client = mockClient(async (method, params) => {
      expect(method).toBe('session.events.since')
      sentParams = params
      const res: SessionEventsSinceResult = {
        events: [
          { type: 'message.delta', seq: 10, payload: { text: 'dup' } },
          { type: 'message.delta', seq: 11, payload: { text: 'hello' } },
          { type: 'message.complete', seq: 12, payload: { text: 'hello' } },
        ],
        latest_seq: 12,
        last_sequence: 12,
        truncated: false,
        snapshot_required: false,
        count: 3,
        epoch: 'ep-1',
        replay_epoch: 'ep-1',
        open_requests: [{ id: 'srq-9', method: 'approval', params: { request_id: 'req-9' } }],
      }
      return res
    })

    const outcome = await tracker.recover(client, 'sess-1')
    expect(sentParams).toEqual({
      session_id: 'sess-1',
      last_seen: 10,
      last_sequence: 10,
      replay_epoch: 'ep-1',
    })
    expect(outcome.kind).toBe('replayed')
    if (outcome.kind === 'replayed') {
      expect(outcome.events.map(e => e.seq)).toEqual([11, 12])
      expect(outcome.events.every(e => e.replayed === true)).toBe(true)
      expect(outcome.openRequests).toHaveLength(1)
      expect(outcome.latestSeq).toBe(12)
      expect(tracker.lastSeenSeq).toBe(12)
    }
  })

  test('triggers resnapshot when truncated=true or snapshot_required=true (64-session replay ring overflow)', async () => {
    const tracker = createSessionReplayTracker()
    tracker.syncFromSnapshot({ last_sequence: 10, replay_epoch: 'ep-1' })

    const client = mockClient(async () => ({
      events: [],
      latest_seq: 150,
      truncated: true,
      snapshot_required: true,
      count: 0,
      epoch: 'ep-1',
      replay_epoch: 'ep-1',
    }))

    const outcome = await tracker.recover(client, 'sess-1')
    expect(outcome).toEqual({
      kind: 'resnapshot',
      reason: 'truncated',
      epoch: 'ep-1',
    })
  })

  test('triggers resnapshot when gateway replay epoch changes (daemon restart)', async () => {
    const tracker = createSessionReplayTracker()
    tracker.syncFromSnapshot({ last_sequence: 10, replay_epoch: 'ep-old' })

    const client = mockClient(async () => ({
      events: [],
      latest_seq: 0,
      truncated: false,
      snapshot_required: false,
      count: 0,
      epoch: 'ep-new',
      replay_epoch: 'ep-new',
    }))

    const outcome = await tracker.recover(client, 'sess-1')
    expect(outcome).toEqual({
      kind: 'resnapshot',
      reason: 'epoch_changed',
      epoch: 'ep-new',
    })
  })

  test('triggers resnapshot when session.events.since rejects', async () => {
    const tracker = createSessionReplayTracker()
    tracker.syncFromSnapshot({ last_sequence: 4, replay_epoch: 'ep-1' })

    const client = mockClient(async () => {
      throw new Error('session not found')
    })

    const outcome = await tracker.recover(client, 'sess-1')
    expect(outcome.kind).toBe('resnapshot')
    if (outcome.kind === 'resnapshot') {
      expect(outcome.reason).toBe('rpc_error')
      expect(outcome.error?.message).toContain('session not found')
    }
  })
})
