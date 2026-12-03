# Progress & Session Handoff

## Current State

- **Active Phase**: Phase 4（三层验证与发布收敛）已完成 — **v0.1 全部 Phase 0–4 验收收口**
- **Next Action**: 重启已打开的 dsh-TUI 加载重建插件；恢复一条已有压缩记录的会话，在真实 TTY 中展开「会话已压缩」摘要，再确认自动压缩期间出现「压缩中」并在结束后消退。在恢复会话中检查 WebFetch 404 卡片、followup 消息顺序与 pending 队列消退；然后进入 v0.1 发布/打包，或按 `docs/implementation-plan.md` 启动 v0.2（`rewind`：`rollback.restore` / `session.undo`）。
- **Local Host (`DSH_TUI_DIR`)**: `../dsh-TUI`（`@deepseek-harness-tui/dsh-tui@0.20.2`，含 `vendor/dsh-std` 子模块与完整 `pnpm install` 构建产物）
- **Blockers**: 无

---

## Phase Status

> 逐项验证清单与 Session 1–7 详细记录见 [`progress-archive.md`](progress-archive.md)。仅在对应命令实际运行通过后才标记完成。

| Phase | 内容 | 状态 |
|---|---|---|
| 0 | 仓库初始化与工具链脚手架 | ✅ |
| 1 | 插件骨架、Manifest 与宿主准入 | ✅ |
| 2 | Core Chat Loop (MVP) | ✅ |
| 3 | 历史、离线目录与 Hermes 原生能力对齐（15 项 capabilities） | ✅ |
| 4 | 三层验证（离线测试 / `verify:admission` / 真实 TTY 冒烟 8 项） | ✅ |

---

## v0.1 收尾回归修复（Phase 4 之后）

- **Terminal 卡片**：canonical `tool.complete` 的 `is_error` 不再让带退出码的 `terminal` 结果落入通用错误文本；区分审批挂起、拒绝、执行器故障与实际命令退出；`execute_code` 保留部分输出，末尾已有的超时提示和 traceback 末行只展示一次。
- **输入与回答的消息顺序**：同一批 WebSocket 帧中的 `message.start` / `session.info` 先于 `prompt.submit` 返回处理，导致首轮问题滞留队列。`session.ts` 现在在提交期间暂存会话事件，登记输入后按原顺序处理（`turn` / `followup` / `now` / `steer`）。
- **WebFetch 错误卡片**：支持解析与工具名匹配的 `<untrusted_tool_result>` 包装（仅用于展示）；逐页展示结构化错误，整批失败映射为错误卡片，混合批次保留成功正文；实时与历史共用同一路径。
- **事件暂存加固（审查后）**：
  - 暂存时长由 `client.request()` 的 120s RPC 超时约束，超时/拒绝均在 `finally` 释放暂存事件。
  - 回放逐条捕获异常并 `safeDebug` 记录，不覆盖提交结果或原始 RPC 错误。
  - 区分提交期间暂存的旧快照与新快照：旧快照须观察到入队或 started 才认领；新快照及恢复快照可清理缺失条目，避免 canonical 队列残留。
- **最终门禁**：`bun run check`（349 pass / 0 fail / 1275 assertions）、`bun run verify:admission`、`git diff --check` 通过；`dist/backend.js` 已重建。真实 dsh-TUI + Hermes Gateway 已验证 Terminal 卡片与消息顺序；WebFetch 与事件暂存加固**未**重新执行交互式 TTY 验证。
- **自动压缩**：将 Hermes `status.update` 的 `compacting` / `compacted` 转成 dsh-TUI 的压缩状态事件，忽略重复心跳，回合结束或连接确认失效时清理遗留状态。`bun run check`（351 通过）、`bun run verify:admission` 和宿主状态投影冒烟通过，已重建 `dist/backend.js`。真实 Hermes 自动触发的 TTY 显示待验证。
- **历史压缩节点**：恢复会话时分页读取 `session.transcript`，将已保存的节点插入原有历史，保留恢复快照的工具输出。网关不支持存档接口或分页失败时使用原有历史。跨页节点与实时回复序号冲突均已先复现失败再修复；审查后补齐无 `row_id` 的 `tool` 行按 `tool_call_id` 顺序锚定、同槽位追加合并、`heldHistoryEvents` 排空时机与并发恢复/提交边界、`session.transcript` 页数上限（40 页）与响应校验，并重建 `dist/backend.js`；`bun run check`（367 pass / 0 fail / 1325 assertions）、`bun run verify:admission`、`git diff --check` 全部通过。
