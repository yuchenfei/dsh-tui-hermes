/**
 * Entry module for the Hermes external backend plugin (`dsh-tui-hermes`).
 * Must have zero side effects at import time.
 */

export async function closeHermesGateway(): Promise<void> {
  // Phase 2 wires shared WebSocket pool teardown here.
}

export const backend = {
  id: 'hermes',
  descriptor: { label: 'Hermes' },
} as const

export default function hermesBackendBundle(): void {
  // No-op Cordis bundle export; backend registration happens via dsh-plugin.json.
}
