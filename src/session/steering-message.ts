import type { AgentEventOf } from '../contracts/dsh-tui.js'
import { nonEmptyStr, parseJsonObject, parseToolResult } from './tool-presentation.js'

interface SteeringCompletion {
  readonly isError: boolean
  readonly result: unknown
  readonly resultText?: string | null | undefined
}

export function observeSteeringMessage(
  callId: string, rawArgs: unknown, observedAt: number, parentSessionId?: string, completion?: SteeringCompletion,
): AgentEventOf<'agent.message'> | undefined {
  const args = parseJsonObject(rawArgs)
  if (args?.action !== 'steer') return undefined
  const text = nonEmptyStr(args.message)?.trim()
  if (!text) return undefined
  let state: 'issued' | 'queued' | 'delivered' | 'refused' = 'issued'
  const result = completion === undefined ? undefined
    : parseToolResult('delegate_task', completion.result) ?? parseToolResult('delegate_task', completion.resultText)
  if (completion !== undefined) {
    if (completion.isError || result?.status === 'refused' || result?.status === 'rejected' || result?.status === 'failed') {
      state = 'refused'
    } else if (result?.status === 'delivered' || result?.delivered === true) {
      state = 'delivered'
    } else if (result?.status === 'queued') {
      state = 'queued'
    } else {
      return undefined
    }
  }
  const to = nonEmptyStr(result?.subagent_id ?? args.subagent_id)?.trim()
  return {
    type: 'agent.message',
    message: {
      messageId: callId, via: 'parent-mediated', text, state, observedAt, sourceRef: callId,
      ...(to ? { to } : {}),
      ...(parentSessionId === undefined ? {} : { parentSessionId }),
    },
  }
}
