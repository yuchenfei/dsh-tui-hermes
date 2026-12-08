# AGENTS.md — dsh-tui-hermes

External `dsh-TUI` backend plugin (Seam XIV, `tui.dsh/v1alpha1#Backend`) driving local **Hermes Agent** over `hermes-gateway-v1`.

## Session Handoff

- **Start**: Read `docs/progress.md` and run `git status -sb && git log -n 5 --oneline`.
- **End**: Pass `bun run check` and `bun run verify:admission`, then update `docs/progress.md` with verified items and the exact next action.

## Context Pointers

- **Architecture rationale, capability boundaries (v0.1 vs v0.2 vs omitted), and wire caveats**: read `SPEC.md` before adding capabilities or changing session, replay, or `client_env` behavior.
- **Hermes RPC / event schemas**: verify against `~/.hermes/hermes-agent/apps/shared/src/gateway-contract.openrpc.json` and `tui_gateway/contracts/` before coding wire calls (prose drifts).
- **`dsh-TUI` Seam XIV contracts & fixtures**: inspect `${DSH_TUI_DIR:-../dsh-TUI}` (`src/agent/`, `scripts/fixtures/third-party-backend/`, `tui-profile/notes/0009-backend-contribution.md`).

## Guardrails & Toolchain

- **Tooling**: Use `bun` for deps, build, and tests (scripts in `package.json`); runtime target is pure Node ≥ 24.9.0 (`node:*` + `globalThis.WebSocket` only, enforced by `bun run check`). Local `dsh-TUI` host defaults to `../dsh-TUI` (`DSH_TUI_DIR`) and uses `pnpm`.
- **Secret redaction**: Redact `ticket`, `protocols`, and raw `hermes gateway attach --json` stdout from all logs, errors, and host diagnostics.
- **Shared gateway sessions**: `session.dispose()` detaches locally (best-effort `session.detach` on canonical) and leaves the remote session open for other clients.
