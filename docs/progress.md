# Progress & Session Handoff

## Current State

- **Active Phase**: **v0.1.0 已发布**（GitHub Release + `release-please` 自动发版已就绪）；准备启动 **v0.1.1 体验与协议对齐补全**
- **Next Action**:
  1. **v0.1.1 — `subagents` 对齐补全**：接入 `subagents.history`（`child_session_id` + `session.transcript`）、补齐 `subagent.text`、`background`/`parentAgentId`/`parentCallId`/`model`/`depth` 透传、`subagents.messaging`（`delegate_task`）与 `delegations` 失败记录；
  2. **v0.1.1 — 工具卡片与 `todo.write`**：为 `skill_manage`、`memory`、非 `spawn` 的 `delegate_task` 补结果格式化器，接入 `todo_list` → `{ card: 'todo' }` + `todo.write`；
  3. **v0.2.0 — `rewind`**：按 [SPEC.md](../SPEC.md) 对接 `rollback.list` / `rollback.diff` / `rollback.session_diff` / `rollback.restore` / `session.undo`。
- **Local Host (`DSH_TUI_DIR`)**: `../dsh-TUI`（`@deepseek-harness-tui/dsh-tui@0.20.2`，含 `vendor/dsh-std` 子模块与完整 `pnpm install` 构建产物）
- **Blockers**: 无

---

## Verification Snapshot

- `v0.1.0` 已发布至 GitHub（含 `dsh-tui-hermes-0.1.0.tgz`）；`bun run check`、`bun run verify:admission`、`git diff --check` 通过。
