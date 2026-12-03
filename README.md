# dsh-tui-hermes

External [dsh-TUI](https://github.com/ccch1mneyyy/dsh-TUI) backend plugin (`tui.dsh/v1alpha1#Backend`) that drives a local [Hermes Agent](https://github.com/NousResearch/hermes-agent) instance over `hermes-gateway-v1` (shared WebSocket JSON-RPC).

## Prerequisites

- **Node.js ≥ 24.9.0** (runtime host for `dsh-TUI`)
- **Hermes Agent** installed locally (`hermes` on `PATH` or `~/.local/bin/hermes` / `~/.hermes/hermes-agent/.hermes/bin/hermes`)
- **`dsh-TUI` host with Seam XIV third-party backend support** (`@deepseek-harness-tui/dsh-tui` ≥ `0.20.2`; local checkout defaults to `../dsh-TUI`, override via `DSH_TUI_DIR`)
- **Bun** (development toolchain only — `dist/backend.js` is a zero-dependency pure Node ESM bundle)

## Installation & Usage

Build the Node ESM bundle:

```bash
bun install
bun run build
```

Link or install into your `dsh-TUI` profile (`~/.dsh/profiles/dsh-tui/package.json`), adding `"dsh-tui-hermes"` to both `dependencies` and `dsh.profile.bundles`, then restart `dsh-tui`:

```bash
# Start directly with the Hermes backend
dsh-tui --backend hermes

# Resume a specific Hermes session (strict: fails non-zero if missing)
dsh-tui --backend hermes --resume <session-id>

# Or switch interactively inside dsh-TUI via /kernel -> Hermes
```

The backend attaches to the local Hermes Gateway via `hermes gateway attach --json --start` / `--recover` (respecting `HERMES_HOME`, `HERMES_PROFILE`, and `HERMES_EXECUTABLE`). Closing `dsh-TUI` detaches locally without closing shared Hermes sessions, so sessions remain accessible from native Hermes clients.

## Capabilities (v0.1)

Declares and implements 15 `dsh-TUI` capabilities:

`permissions`, `questions`, `models`, `effort`, `commands`, `compact`, `fork`, `rename`, `sideQuery`, `subagents`, `context`, `mcp`, `images`, `transcript`, `diagnostics`.

## Verification

```bash
bun run typecheck         # strict tsc against Node (no Bun globals in src/)
bun run build             # build pure Node ESM dist/backend.js + static gate
bun test                  # Layer 1: offline unit test suite
bun run verify:admission  # Layer 2: Node >= 24.9.0 clean import + dsh-TUI admission/assembly
bun run check             # typecheck + build + test
```

## Documentation

- [SPEC.md](SPEC.md) — Architecture decisions, module layout, 27-capability matrix, and as-built protocol contract
- [AGENTS.md](AGENTS.md) — Hard invariants, verification commands, and pointers for coding agents
- [docs/progress.md](docs/progress.md) — Current release state, pending checks, and session handoff
- [docs/progress-archive.md](docs/progress-archive.md) — Phase 0–4 verification checklist and historical session logs
- [docs/plans/v0.1-bootstrap.md](docs/plans/v0.1-bootstrap.md) — Archived v0.1 phased bootstrap plan
