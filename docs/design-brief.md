# Hermes Backend Plugin for dsh-TUI — Handoff Brief

## 1. Goal & Primary Architecture

Build an external **dsh-TUI backend plugin** (pure ESM bundle, zero changes to `dsh-TUI` core) that lets `dsh-TUI` drive a local **Hermes Agent** instance as a selectable kernel in the kernel picker.

**Chosen transport: Direct `hermes-gateway-v1` (TUI Gateway JSON-RPC over WebSocket).**
- **Why over ACP (`hermes acp`)**: `hermes-gateway-v1` is the native protocol behind Hermes's own Ink TUI and Desktop app. It preserves Hermes's full toolset (including cron/messaging), native slash commands (`commands.catalog` / `command.dispatch` / `slash.exec`), `clarify` interactive questions, `session.steer`, `prompt.btw` side queries, `subagent.*`, durable `session.history` replay, `model.options`, `mcp.servers.status`, `session.usage` / `session.context_breakdown`, `image.attach_bytes`, and multi-client attachment to live sessions.
- **Alternative (only if multi-agent portability is required later)**: ACP (`hermes acp` via `@agentclientprotocol/sdk`). Trade-off: loses cron/messaging by default (`hermes-acp` curated toolset), native slash panels, `clarify` forms, `session.steer`, and subagent inspection.
- **Detailed execution plan**: See [implementation-plan.md](./implementation-plan.md) for the locked decisions, module breakdown, full 27-capability matrix, and phased verification gates.

---

## 2. Source-of-Truth Pointers (Read Before Planning)

### dsh-TUI (`ccch1mneyyy/dsh-TUI`)
- **Backend plugin spec & admission rules (Seam XIV)**: `tui-profile/docs/plugin-admission-and-development.md` (section `接缝十四：后端`) and `tui-profile/notes/0009-backend-contribution.md` — read for `dsh-plugin.json` schema, `tui.dsh/v1alpha1#Backend` fields, reserved IDs (`dsh`/`claude`/`codex`), admission 5-state rules, and resume binding semantics.
- **Minimal runnable third-party bundle layout**: `scripts/fixtures/third-party-backend/` (`package.json`, `cordis.patch.yml`, `dsh-plugin.json`, `backend.js`) — copy this packaging structure.
- **Runtime capability & event contract**: `src/agent/capabilities.ts` (`SessionCapabilities`, 27 optional capabilities) and `src/agent/events.ts` (`AgentEvent`, `PermissionRequestView`, `CommandInfo`) — map Hermes events and capabilities against these types.
- **Reference in-tree implementation**: Codex backend (`src/backends/codex/`) — closest structural match (external CLI/daemon + JSON-RPC + `unloadExport` pool cleanup, rewritten onto the public `BackendHost` / `AgentSession` / `SessionCatalog` surface with zero `native.*`).

### Hermes Agent (`NousResearch/hermes-agent`)
- **Protocol overview & RPC catalog**: https://hermes-agent.nousresearch.com/docs/developer-guide/programmatic-integration — read for `hermes-gateway-v1` methods, events, server→client requests, and in-flight turn recovery (`session.events.since`).
- **Existing Node/TS gateway client**: `apps/shared` (`@hermes/shared/gateway-client`, `@hermes/shared/gateway-canonical`, `@hermes/shared/gateway-types`) — inspect before writing transport/reconnect code; reuse or vendor the wire types and ticket handshake logic.
- **Local gateway discovery / tickets**: `hermes gateway attach --json --start` (initial) and `hermes gateway attach --json --recover` (reconnect) returning `{ url, protocols, profile_id, instance_id }` with single-use WebSocket tickets for `/api/ws`.

---

## 3. Packaging & Contract Summary

### Bundle requirements (`dsh-TUI` side)
1. **Package root**: ESM package (`"type": "module"`) declaring `dsh.bundle` in `package.json`; include `dsh-plugin.json` and `cordis.patch.yml` in `files`.
2. **Manifest (`dsh-plugin.json`)**: Declare one `tui.dsh/v1alpha1` `Backend` contribution under `contributes["x-dsh-tui"]`:
   - `id`: e.g. `"hermes"` (lowercase alphanumeric + `-`, ≤32 chars, must match `backend.id`).
   - `label`: literal `{ "text": "Hermes" }` (no host i18n keys); `shortLabel`: `"Hermes"`.
   - `capabilities`: must be a superset of every key returned by `AgentSession.capabilities` at runtime.
   - `install`: omit (system-CLI form; relies on user's installed `hermes`).
   - `unloadExport`: named cleanup export (e.g. `"closeHermesGateway"`) to close WebSocket/process handles on exit.
3. **Entry exports**:
   - `export const backend`: implements `id`, `detect()` (never throws; probe `hermes` / gateway availability), `descriptor`, `catalog` (`SessionCatalog`), `open(host, ...)` (`AgentSession`), and optional `launch`.
   - `export async function <unloadExport>()`: idempotent teardown; module must have zero side effects at import time (lazy-imported only when selected).
   - Default export: no-op Cordis bundle function if contributing no UI rows.

### Protocol mapping (`hermes-gateway-v1` ↔ `dsh-TUI`)
| dsh-TUI surface | Hermes Gateway RPC / mechanism |
| --- | --- |
| Connection & reconnect | `hermes gateway attach --json --start` / `--recover` → WS `/api/ws` (single-use ticket in subprotocols) + `session.events.since` |
| Session lifecycle | `session.create` (`close_on_disconnect: false`), `session.resume`; detach by unsubscribing / closing WS (do not call `session.close` on shared gateway) |
| `SessionCatalog` / `--resume` | `projects.for_cwd` + `projects.project_sessions` / `session.list` + `session.archive` + per-backend `lastSession` under `host.dataDir` |
| `transcript` (`record` / `older`) | `session.history({ session_id })` with client-side windowed paging |
| Turn & mid-turn control | `prompt.submit` (`turn` / `followup`), `session.steer` (`steer`), `session.interrupt` (`now` / `cancel`) |
| Permissions & `clarify` | Gateway server→client `approval` (+ `approval.respond` / `approval.cancelled`) & `clarify` (+ `clarify.lock`) → `permissions` / `questions` |
| `models` / `effort` | `model.options`, `reasoning_effort`, session override / `command.dispatch` |
| `commands` | `commands.catalog` + `command.dispatch` / `slash.exec` (local dsh-TUI command names win on collision) |
| `compact` / `fork` / `rename` / `sideQuery` | `session.compress`, `session.branch`, `session.title`, `prompt.btw` (+ `btw.complete`) |
| `subagents` | `subagent.list` / `subagent.tail` / `subagent.interrupt` (no fabricated structured `subagents.history`) |
| `context` / `mcp` / `images` | `session.usage` + `session.context_breakdown`, `mcp.servers.status` (read-only), `image.attach_bytes` |

---

## 4. Hard Boundaries & Known Gaps

- **One backend per process**: Switching backend restarts `dsh-TUI`; `--resume` is strictly bound to the selected backend and must fail non-zero if unavailable or missing (no fallback to another backend).
- **Capabilities deferred or intentionally absent (do not declare in v0.1)**:
  - `rewind`: Hermes exposes `rollback.list` / `rollback.restore` and `session.undo`, deferred to v0.2 because file-checkpoint restoration mutates the working tree.
  - `native.dsh`: first-party DSH-only surface (always return `{}`).
  - Unsupported optional capabilities (`modes`, `channels`, `init`, `tasks`, `color`, `account`, `auth`, `workingActivity`, `goals`, `pendingRetraction`): omit cleanly instead of faking events or no-ops.
- **API stability**: Both `tui.dsh/v1alpha1#Backend` and `hermes-gateway-v1` are evolving surfaces; verify wire schemas against `apps/shared/src/gateway-contract.openrpc.json` and isolate wire translation behind `src/hermes/` + `src/session/*-translator.ts`.
- **Installation & Host**: Install via `/plugin install <path|spec>` or `dsh plugin add`, then restart `dsh-TUI` (no hot-add into kernel picker). Requires a `dsh-TUI` host with Seam XIV third-party backend assembly (`ccch1mneyyy/dsh-TUI@main`, Node ≥ 24.9.0).

---

## 5. Planning Breakdown

Detailed module tree, full 27-capability matrix, event mapping, and Phase 0–4 verification checklists live in [implementation-plan.md](./implementation-plan.md).
