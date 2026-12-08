import type { StoredTranscriptResult, TranscriptMessage } from '../hermes/rpc-types.js'
import type { HermesGatewayClient } from '../hermes/ws-client.js'

export async function loadCanonicalTranscript(
  client: HermesGatewayClient,
  storedSessionId: string,
  isDisposed: () => boolean,
  stopWhen?: (rows: readonly TranscriptMessage[]) => boolean,
): Promise<readonly TranscriptMessage[]> {
  const maxPages = 40
  const pages: (readonly TranscriptMessage[])[] = []
  const seen = new Set<string>()
  let cursor: string | null | undefined

  for (let pageNumber = 0; pageNumber < maxPages; pageNumber += 1) {
    const page: StoredTranscriptResult = await client.request('session.transcript', {
      session_id: storedSessionId, order: 'latest', limit: 500,
      ...(cursor ? { cursor } : {}),
    })
    if (isDisposed()) return []
    if (!Array.isArray(page?.rows)) throw new Error('Invalid transcript page')
    if (cursor && page.reset) {
      pages.length = 0
      seen.clear()
    }
    pages.push(page.rows)
    cursor = page.next_cursor
    if (!cursor || stopWhen) {
      const rows = pages.toReversed().flat()
      if (!cursor || stopWhen?.(rows)) return rows
    }
    if (seen.has(cursor)) throw new Error('Repeated transcript cursor')
    seen.add(cursor)
  }
  throw new Error('Transcript exceeded page limit')
}
