# Progress & Session Handoff

## Current State

- **Active Phase**: **v0.1.1 开发中**（Task 1 工具卡片与 `todo.write` 已完成；待做 Task 2 `subagents` 对齐补全）
- **Next Action**:
  1. **v0.1.1 — Task 2 `subagents` 对齐补全**：接入 `subagents.history`（`child_session_id` + `session.transcript`）、补齐 `subagent.text`、`background`/`parentAgentId`/`parentCallId`/`model`/`depth` 透传、`subagents.messaging`（`delegate_task`）与 `delegations` 失败记录；
  2. **v0.2.0 — `rewind`**：按 [SPEC.md](../SPEC.md) 对接 `rollback.list` / `rollback.diff` / `rollback.session_diff` / `rollback.restore` / `session.undo`。
- **Local Host (`DSH_TUI_DIR`)**: `../dsh-TUI`（`@deepseek-harness-tui/dsh-tui@0.20.2`，含 `vendor/dsh-std` 子模块与完整 `pnpm install` 构建产物）
- **Blockers**: 无

---

## Verification Snapshot

- `bun run check`、`bun run verify:admission`、`git diff --check` 通过；`dist/backend.js` 已重建。
