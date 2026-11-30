/**
 * Entry module for the Hermes external backend plugin (`dsh-tui-hermes`).
 * Must have zero side effects at import time.
 */
export {
  backend,
  closeHermesGateway,
  HERMES_BACKEND_ID,
  HERMES_BACKEND_LABEL,
} from './backend.js'

export default function hermesBackendBundle(): void {
  // No-op Cordis bundle export; backend registration happens via dsh-plugin.json.
}
