import { describe, expect, test } from 'bun:test'
import { backend, closeHermesGateway } from '../src/index.ts'

describe('phase 0 entry smoke', () => {
  test('exports backend id and idempotent unload hook', async () => {
    expect(backend.id).toBe('hermes')
    expect(backend.descriptor.label).toBe('Hermes')
    await expect(closeHermesGateway()).resolves.toBeUndefined()
    await expect(closeHermesGateway()).resolves.toBeUndefined()
  })
})
