# Progress & Session Handoff

## Current State

- **Active Phase**: **v0.1 已收口**（Phase 0–4 与后续回归项的离线单测、宿主准入及真实 TTY 使用验证均已完成）
- **Next Action**:
  1. 推送 GitHub 并打 `v0.1.0` tag（可选配发版脚本或 `release-please`）；
  2. 按 [SPEC.md](../SPEC.md) 启动 v0.2（`rewind`：`rollback.list` / `rollback.restore` / `session.undo`）。
- **Local Host (`DSH_TUI_DIR`)**: `../dsh-TUI`（`@deepseek-harness-tui/dsh-tui@0.20.2`，含 `vendor/dsh-std` 子模块与完整 `pnpm install` 构建产物）
- **Blockers**: 无

---

## Verification Snapshot

- `bun run check`、`bun run verify:admission`、`git diff --check` 通过；`dist/backend.js` 已重建。
