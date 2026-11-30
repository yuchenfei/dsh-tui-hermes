# dsh-tui-hermes

External [dsh-TUI](https://github.com/ccch1mneyyy/dsh-TUI) backend plugin (`tui.dsh/v1alpha1#Backend`) that drives a local [Hermes Agent](https://github.com/NousResearch/hermes-agent) instance over `hermes-gateway-v1` (WebSocket JSON-RPC).

## Prerequisites

- **Node.js ≥ 24.9.0** (runtime host for `dsh-TUI`)
- **Bun** (used in this repo for package management, testing, and Node-targeted ESM bundling)
- **Hermes Agent** installed locally (`hermes` on `PATH`)
- **`dsh-TUI` host with Seam XIV third-party backend support** (`ccch1mneyyy/dsh-TUI@main`; defaults to `../dsh-TUI`, override via `DSH_TUI_DIR`)

## Development

```bash
bun install
bun run typecheck
bun run build
bun test
```

## Documentation

- [docs/implementation-plan.md](docs/implementation-plan.md) — Architecture decisions, module layout, capability matrix, and phased plan
- [docs/design-brief.md](docs/design-brief.md) — High-level handoff brief and external references
- [docs/progress.md](docs/progress.md) — Current phase status, verification checklist, and session handoff log
- [AGENTS.md](AGENTS.md) — Concise rules and pointers for coding agents
