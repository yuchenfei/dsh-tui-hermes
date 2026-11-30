/**
 * Per-session event sequence tracking, reconnect hole-filling via
 * `session.events.since`, and resnapshot detection when `truncated` is set
 * or the gateway replay epoch / authority epoch changes.
 */
import type {
  GatewayEventEnvelope,
  LiveSessionSnapshot,
  OpenRequestEntry,
  SessionEventsSinceParams,
  SessionEventsSinceResult,
} from './rpc-types.js'

export interface ReplayRpcClient {
  readonly isCanonical: boolean
  request<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    options?: { readonly timeoutMs?: number },
  ): Promise<T>
}

export interface ObservedEventVerdict {
  /** True when the event's `seq` was already seen in the current epoch and should be skipped. */
  readonly duplicate: boolean
  /** True when `replay_epoch` or `authority_epoch` changed relative to the session watermark. */
  readonly epochChanged: boolean
  /** True when the gateway emitted `session.replay_gap` (fanout overflow) requiring resnapshot. */
  readonly gapDetected: boolean
}

export type ReplayRecoveryOutcome =
  | {
      readonly kind: 'replayed'
      readonly events: readonly GatewayEventEnvelope[]
      readonly openRequests: readonly OpenRequestEntry[]
      readonly latestSeq: number
      readonly epoch?: string
    }
  | {
      readonly kind: 'resnapshot'
      readonly reason: 'truncated' | 'epoch_changed' | 'rpc_error'
      readonly epoch?: string
      readonly error?: Error
    }

export class SessionReplayTracker {
  private _lastSeenSeq = 0
  private _hasObservedSeq = false
  private _replayEpoch: string | undefined
  private _authorityEpoch: number | undefined

  get lastSeenSeq(): number {
    return this._lastSeenSeq
  }

  get replayEpoch(): string | undefined {
    return this._replayEpoch
  }

  get authorityEpoch(): number | undefined {
    return this._authorityEpoch
  }

  /** Seed or reset watermarks from a `session.create` / `session.resume` snapshot. */
  syncFromSnapshot(
    snapshot: Pick<LiveSessionSnapshot, 'last_sequence' | 'replay_epoch' | 'authority_epoch'>,
    fallback?: { readonly replayEpoch?: string; readonly authorityEpoch?: number },
  ): void {
    const nextReplayEpoch = (typeof snapshot.replay_epoch === 'string' && snapshot.replay_epoch !== '')
      ? snapshot.replay_epoch
      : (typeof fallback?.replayEpoch === 'string' && fallback.replayEpoch !== '' ? fallback.replayEpoch : undefined)
    if (nextReplayEpoch !== undefined) {
      this._replayEpoch = nextReplayEpoch
    }

    const nextAuthorityEpoch = (typeof snapshot.authority_epoch === 'number' && Number.isFinite(snapshot.authority_epoch))
      ? snapshot.authority_epoch
      : (typeof fallback?.authorityEpoch === 'number' && Number.isFinite(fallback.authorityEpoch)
          ? fallback.authorityEpoch
          : undefined)
    if (nextAuthorityEpoch !== undefined) {
      this._authorityEpoch = nextAuthorityEpoch
    }

    if (typeof snapshot.last_sequence === 'number' && Number.isFinite(snapshot.last_sequence) && snapshot.last_sequence >= 0) {
      this._lastSeenSeq = snapshot.last_sequence
      this._hasObservedSeq = true
    } else {
      this._lastSeenSeq = 0
      this._hasObservedSeq = false
    }
  }

  /** Seed initial gateway epoch before the first event arrives (e.g., from `gateway.ready`). */
  seedEpoch(replayEpoch?: string, authorityEpoch?: number): void {
    if (this._replayEpoch === undefined && typeof replayEpoch === 'string' && replayEpoch !== '') {
      this._replayEpoch = replayEpoch
    }
    if (this._authorityEpoch === undefined && typeof authorityEpoch === 'number' && Number.isFinite(authorityEpoch)) {
      this._authorityEpoch = authorityEpoch
    }
  }

  /**
   * Observe one incoming live or replayed event for this session.
   * Deduplicates already-seen `seq` values within the same epoch and flags
   * epoch transitions or explicit `session.replay_gap` frames.
   */
  observe(event: GatewayEventEnvelope): ObservedEventVerdict {
    if (event.type === 'session.replay_gap') {
      return { duplicate: false, epochChanged: true, gapDetected: true }
    }

    let epochChanged = false
    if (typeof event.replay_epoch === 'string' && event.replay_epoch !== '') {
      if (this._replayEpoch !== undefined && event.replay_epoch !== this._replayEpoch) {
        epochChanged = true
      } else if (this._replayEpoch === undefined) {
        this._replayEpoch = event.replay_epoch
      }
    }

    if (typeof event.authority_epoch === 'number' && Number.isFinite(event.authority_epoch)) {
      if (this._authorityEpoch !== undefined && event.authority_epoch !== this._authorityEpoch) {
        epochChanged = true
      } else if (this._authorityEpoch === undefined) {
        this._authorityEpoch = event.authority_epoch
      }
    }

    if (epochChanged) {
      return { duplicate: false, epochChanged: true, gapDetected: false }
    }

    if (typeof event.seq === 'number' && Number.isFinite(event.seq)) {
      if (this._hasObservedSeq && event.seq <= this._lastSeenSeq) {
        return { duplicate: true, epochChanged: false, gapDetected: false }
      }
      this._lastSeenSeq = event.seq
      this._hasObservedSeq = true
    }

    return { duplicate: false, epochChanged: false, gapDetected: false }
  }

  /**
   * Ask the reconnected gateway for missed events since `lastSeenSeq`.
   * Returns `'replayed'` when events can be applied incrementally, or
   * `'resnapshot'` when the ring truncated, the epoch changed, or the RPC failed.
   */
  async recover(client: ReplayRpcClient, sessionId: string): Promise<ReplayRecoveryOutcome> {
    const params: SessionEventsSinceParams = {
      session_id: sessionId,
      last_seen: this._lastSeenSeq,
      ...(client.isCanonical ? { last_sequence: this._lastSeenSeq } : {}),
      ...(this._replayEpoch !== undefined ? { replay_epoch: this._replayEpoch } : {}),
    }

    let result: SessionEventsSinceResult
    try {
      result = await client.request<SessionEventsSinceResult>(
        'session.events.since',
        params as unknown as Record<string, unknown>,
      )
    } catch (error) {
      return {
        kind: 'resnapshot',
        reason: 'rpc_error',
        error: error instanceof Error ? error : new Error(String(error)),
      }
    }

    const nextEpoch = (typeof result.replay_epoch === 'string' && result.replay_epoch !== '')
      ? result.replay_epoch
      : (typeof result.epoch === 'string' && result.epoch !== '' ? result.epoch : undefined)

    if (result.truncated === true || result.snapshot_required === true) {
      return {
        kind: 'resnapshot',
        reason: 'truncated',
        ...(nextEpoch !== undefined ? { epoch: nextEpoch } : {}),
      }
    }

    if (this._replayEpoch !== undefined && nextEpoch !== undefined && nextEpoch !== this._replayEpoch) {
      return {
        kind: 'resnapshot',
        reason: 'epoch_changed',
        epoch: nextEpoch,
      }
    }

    if (nextEpoch !== undefined) {
      this._replayEpoch = nextEpoch
    }

    const rawEvents = Array.isArray(result.events) ? result.events : []
    const freshEvents: GatewayEventEnvelope[] = []
    for (const ev of rawEvents) {
      if (typeof ev.seq === 'number' && Number.isFinite(ev.seq)) {
        if (this._hasObservedSeq && ev.seq <= this._lastSeenSeq) continue
        this._lastSeenSeq = ev.seq
        this._hasObservedSeq = true
      }
      freshEvents.push({ ...ev, replayed: true })
    }

    const latestSeq = typeof result.last_sequence === 'number' && Number.isFinite(result.last_sequence)
      ? result.last_sequence
      : (typeof result.latest_seq === 'number' && Number.isFinite(result.latest_seq) ? result.latest_seq : this._lastSeenSeq)
    if (latestSeq > this._lastSeenSeq) {
      this._lastSeenSeq = latestSeq
      this._hasObservedSeq = true
    }

    return {
      kind: 'replayed',
      events: freshEvents,
      openRequests: Array.isArray(result.open_requests) ? result.open_requests : [],
      latestSeq: this._lastSeenSeq,
      ...(this._replayEpoch !== undefined ? { epoch: this._replayEpoch } : {}),
    }
  }
}

export function createSessionReplayTracker(): SessionReplayTracker {
  return new SessionReplayTracker()
}
