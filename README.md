# dsh-tui-hermes

External [dsh-TUI](https://github.com/ccch1mneyyy/dsh-TUI) backend plugin (`tui.dsh/v1alpha1#Backend`) that drives a local [Hermes Agent](https://github.com/NousResearch/hermes-agent) instance over `hermes-gateway-v1` (shared WebSocket JSON-RPC).

## Prerequisites

- **Node.js ≥ 24.9.0** (runtime host for `dsh-TUI`)
- **Hermes Agent** installed locally (`hermes` on `PATH` or `~/.local/bin/hermes` / `~/.hermes/hermes-agent/.hermes/bin/hermes`)
- **`dsh-TUI` host with Seam XIV third-party backend support** (`@deepseek-harness-tui/dsh-tui` ≥ `0.20.2`; local checkout defaults to `../dsh-TUI`, override via `DSH_TUI_DIR`)
- **Bun** (development toolchain only — `dist/backend.js` is a zero-dependency pure Node ESM bundle)

## Installation & Usage

### From GitHub Release (recommended)

No Bun required — release tarballs ship the prebuilt pure-Node `dist/backend.js` bundle:

```bash
VERSION="0.3.1" # x-release-please-version
PROFILE_DIR="${DSH_HOME:-$HOME/.dsh}/profiles/dsh-tui"

pnpm --dir "$PROFILE_DIR" add "https://github.com/yuchenfei/dsh-tui-hermes/releases/download/v${VERSION}/dsh-tui-hermes-${VERSION}.tgz"
node -e '
  const fs = require("node:fs");
  const file = process.argv[1];
  const pkg = JSON.parse(fs.readFileSync(file, "utf8"));
  const bundles = (((pkg.dsh ??= {}).profile ??= {}).bundles ??= []);
  if (!bundles.includes("dsh-tui-hermes")) bundles.push("dsh-tui-hermes");
  fs.writeFileSync(file, JSON.stringify(pkg, null, 2) + "\n");
' "$PROFILE_DIR/package.json"
```

### From source (development)

```bash
bun install
bun run build

PLUGIN_DIR="$(pwd)"
PROFILE_DIR="${DSH_HOME:-$HOME/.dsh}/profiles/dsh-tui"

pnpm --dir "$PROFILE_DIR" add "link:$PLUGIN_DIR"
node -e '
  const fs = require("node:fs");
  const file = process.argv[1];
  const pkg = JSON.parse(fs.readFileSync(file, "utf8"));
  const bundles = (((pkg.dsh ??= {}).profile ??= {}).bundles ??= []);
  if (!bundles.includes("dsh-tui-hermes")) bundles.push("dsh-tui-hermes");
  fs.writeFileSync(file, JSON.stringify(pkg, null, 2) + "\n");
' "$PROFILE_DIR/package.json"
```

### Usage

Restart `dsh-tui` after installation:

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

- [SPEC.md](SPEC.md) — Architecture decisions, 27-capability matrix, and as-built protocol caveats
- [AGENTS.md](AGENTS.md) — Guardrails, pointers, and session handoff for coding agents
- [docs/progress.md](docs/progress.md) — Current release state, pending checks, and session handoff
