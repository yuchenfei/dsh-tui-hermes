# AGENTS.md — dsh-tui-hermes

External `dsh-TUI` backend plugin (Seam XIV, `tui.dsh/v1alpha1#Backend`) that drives local **Hermes Agent** over `hermes-gateway-v1` (shared WebSocket).

## Session Handoff

- **Start of session**: Read `docs/progress.md` and run `git status -sb && git log -n 5 --oneline`. Work on one scoped subtask at a time.
- **End of session**: Run the verification commands below, update `docs/progress.md` (check off only verified items; state the exact next action), and keep the working tree merge-ready.

## Context Pointers

- **Technical spec, module layout, 27-capability matrix & as-built protocol contract**: read `SPEC.md`.
- **Current status, pending verification & next action**: read `docs/progress.md` (historical logs in `docs/progress-archive.md`; archived v0.1 plan in `docs/plans/v0.1-bootstrap.md`).
- **Exact Hermes RPC / event schemas**: verify against `~/.hermes/hermes-agent/apps/shared/src/gateway-contract.openrpc.json` and `tui_gateway/contracts/` before coding wire calls (prose docs drift).
- **Exact `dsh-TUI` Seam XIV contracts & fixtures**: inspect `${DSH_TUI_DIR:-../dsh-TUI}` (`src/agent/`, `scripts/fixtures/third-party-backend/`, `tui-profile/notes/0009-backend-contribution.md`).

## Hard Invariants

- **Bun toolchain, pure Node runtime**: Manage deps, tests, and bundling with `bun`, while targeting **Node ≥ 24.9.0** (`dsh-TUI`'s runtime). In `src/`, use only standard `node:*` modules and `globalThis.WebSocket` — never `Bun.*` or runtime npm dependencies (`package.json` keeps zero `dependencies`).
- **Zero import-time side effects**: `dist/backend.js` is lazy-imported only when selected; importing it must never spawn processes, open sockets, or write disk.
- **Shared gateway discipline**: Pass `cwd` + `cwd_explicit: true` and `close_on_disconnect: false` on `session.create`/`session.resume`. `session.dispose()` unsubscribes locally and **never calls `session.close`**. `closeHermesGateway()` is idempotent and closes only this client's WebSocket pool.
- **Secret redaction**: Never log `ticket`, `protocols`, or raw `hermes gateway attach --json` stdout.
- **Strict `--resume` & manifest parity**: `--resume` fails non-zero when unavailable or missing (never falls back to creating a session). `dsh-plugin.json` `spec.capabilities` must always be a superset of runtime `AgentSession.capabilities` keys and stay within `dsh-TUI`'s `BACKEND_CAPABILITY_NAMES`.
- **Host storage**: `launch.sessionPrefs(host)` writes only under `host.dataDir`; when absent, degrade to memory without guessing paths.

## Commands

```bash
bun run typecheck          # tsc --noEmit (src/ typed strictly against Node, no Bun globals)
bun run build              # bun build --target=node --format=esm + Node compatibility gate
bun test                   # offline unit tests
bun run verify:admission   # dsh-TUI validateBackendSpec / backendAdmission / assembly check
bun run check              # typecheck + build + test
```

Local `dsh-TUI` host defaults to `../dsh-TUI` (override with `DSH_TUI_DIR`). `dsh-TUI` itself uses `pnpm`.
