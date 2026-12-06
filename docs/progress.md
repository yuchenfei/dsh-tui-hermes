# Progress & Session Handoff

## Current State

- **Active Phase**: Phase 0–4 已完成；当前处于 **v0.1 收尾回归修复 & TTY 复验** 阶段
- **Next Action**: 重启已打开的 `dsh-TUI` 加载最新构建的 `dist/backend.js`，在真实 TTY 中完成以下复验后即可收口 v0.1 发布，或按 [SPEC.md](../SPEC.md) 新建 `docs/plans/v0.2-rewind.md` 启动 v0.2（`rewind`）：
  1. 恢复一条已有压缩记录的会话，展开「会话已压缩」摘要；
  2. 确认自动压缩期间出现「压缩中」并在结束后消退；
  3. 检查恢复会话中的 WebFetch 404 卡片、`followup` 消息顺序与 pending 队列消退。
- **Local Host (`DSH_TUI_DIR`)**: `../dsh-TUI`（`@deepseek-harness-tui/dsh-tui@0.20.2`，含 `vendor/dsh-std` 子模块与完整 `pnpm install` 构建产物）
- **Blockers**: 无

---

## Verification Snapshot

- **最新门禁（HEAD）**：`bun run check`（412 pass / 0 fail / 1408 assertions）、`bun run verify:admission`、`git diff --check` 全部通过；`dist/backend.js` 已重建；已在真实 Rex pane 下验证 `client_env`（`REX_BLOCK`）成功送达 Hermes Gateway 工具子进程且无 `NOT_LOCAL_WARNING`。
- **Phase 0–4 验收**：见 [`plans/v0.1-bootstrap.md`](plans/v0.1-bootstrap.md) 与 [`progress-archive.md`](progress-archive.md)。

| 修复项（Phase 4 之后） | 离线单测 / 准入 | 真实 TTY 复验 | 详情 |
| --- | --- | --- | --- |
| Terminal 卡片 & 输入/回答消息顺序 | ✅ | ✅ | [`progress-archive.md`](progress-archive.md) |
| WebFetch 404 卡片 & 提交期事件暂存加固 | ✅ | ⏳ 待复验 | [`progress-archive.md`](progress-archive.md) |
| 自动压缩状态转换 | ✅ | ⏳ 待复验 | [`progress-archive.md`](progress-archive.md) |
| 历史压缩节点（`session.transcript` 分页拼接） | ✅ | ⏳ 待复验 | [`progress-archive.md`](progress-archive.md) |
| `session.create` `client_env` 白名单转发（含 `terminal.client_env_passthrough`） | ✅ | ✅ | [`src/session/client-env.ts`](../src/session/client-env.ts) |
