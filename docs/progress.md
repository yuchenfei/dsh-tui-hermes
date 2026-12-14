# Progress & Session Handoff

## Current State

- **Active Phase**: 日常环境已升级至 DSH `0.3.0-rc.1` 与 dsh-TUI `0.21.2`。`doctor` 确认启动器与 profile 对齐，保留仓库链接，独立进程 `dst --backend hermes` 已进入输入界面。
- **Next Action**: 在新版 dst 中用 Hermes 实测多轮用量、恢复和 `/rollback`。
- **Local Host (`DSH_TUI_DIR`)**: `../dsh-TUI`（`@deepseek-harness-tui/dsh-tui@0.20.2`，含 `vendor/dsh-std` 子模块与完整 `pnpm install` 构建产物）
- **Blockers**: 无

---

## Verification Snapshot

- `bun run check` 通过，497 项测试通过，0 项失败。`dist/backend.js` 已重建并通过 Node ESM 检查。
- 修复 `emitUserMessage` 未同步发射 `pending.changed`（`claimed: [clientMessageId]`）导致 `steer`（以及 `turn` / `now` / 立即启动的 `followup`）在 `dsh-TUI` 底部队列栏残留的问题，并补齐单测覆盖（含队列中已有 `followup` 时仅清理 `steer`）。
- `bun run verify:admission` 与 `git diff --check` 通过。
