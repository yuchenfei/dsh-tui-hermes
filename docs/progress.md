# Progress & Session Handoff

## Current State

- **Active Phase**: Phase 4（三层验证与发布收敛）已完成 — **v0.1 全部 Phase 0–4 验收收口**
- **Next Action**: 可进入 v0.1 发布/打包，或按 `docs/implementation-plan.md` 启动 v0.2（`rewind`：`rollback.restore` / `session.undo` 工作区回滚能力）。
- **Local Host (`DSH_TUI_DIR`)**: `../dsh-TUI`（`@deepseek-harness-tui/dsh-tui@0.20.2`，含 `vendor/dsh-std` 子模块与完整 `pnpm install` 构建产物）
- **Blockers**: 无

---

## Verification Checklist

> 仅在对应命令实际运行通过后勾选 `[x]`。

### Phase 0 — 仓库初始化与工具链脚手架
- [x] `git init` 与 `.gitignore`、`README.md`、`AGENTS.md`、`docs/progress.md` 就位
- [x] `package.json`（Bun 管理、零运行依赖、Node ≥ 24.9.0、`dsh.bundle.patch`）与 `tsconfig.json` / `tsconfig.scripts.json` 就位
- [x] `scripts/build.ts` 可产出纯 Node ESM `dist/backend.js` 并通过静态检查（零 `Bun.*` / 零非 `node:*` 裸 import）
- [x] `bun run typecheck`、`bun run build`、`bun test` 与 `node -e "import('./dist/backend.js')"` 全部通过
- [x] 本地 clone `ccch1mneyyy/dsh-TUI` 至 `../dsh-TUI`（含 `git submodule update --init --recursive`）并完成 `pnpm install` & `prepare` 构建

### Phase 1 — 插件骨架、Manifest 与宿主准入
- [x] `src/contracts/dsh-tui.ts` 对齐 `dsh-TUI` 公开类型（零 `@deepseek-ai/*` 依赖）
- [x] `dsh-plugin.json` 与 `cordis.patch.yml` 就位
- [x] `src/detect.ts`（永不抛错）与 `src/backend.ts` / `src/index.ts`（零 import 副作用、`closeHermesGateway` 幂等）
- [x] `bun run verify:admission` 通过：`validateBackendSpec` 零错误、`backendAdmission` 为 `compatible`、`verify-backend-assembly` 通过

### Phase 2 — Core Chat Loop (MVP)
- [x] `src/hermes/attach.ts`（`--start` / `--recover` / discover、ticket 脱敏与可恢复/不可恢复错误分级）
- [x] `src/hermes/ws-client.ts`、`pool.ts`、`replay.ts`（`runtime.describe` 协议协商、`gateway.ping` 心跳、指数退避重连、`session.events.since` 补洞与 `epoch`/`truncated` 重快照）
- [x] `src/session/event-translator.ts`（流式 text/thinking/tool/turn/status、`response_reused` 去重、单次 usage 记账与 `wake` 节奏）
- [x] `src/session/permissions.ts`（canonical 事件 + legacy ServerRequest 审批四档映射、`approval.pending` 对账、`approval.cancelled`/`approval.settled` 自动撤回、dispose 仅本地撤回）
- [x] `src/session/session.ts`（`create`/`resume`、`submit` 4 种 placement、`cancel` 诚实 receipt、`dispose` 仅 detach 不调 `session.close`）与 `src/prefs.ts`（`backend.launch.sessionPrefs` 严格限定 `host.dataDir` 并支持内存降级）
- [x] 离线 Mock WS 单测全绿（192 tests / 716 assertions）+ `bun run verify:admission` 通过 + Node v26 实机本地 Hermes v0.23.4 Gateway 无头联调通过（`create` / `dispose` / `resume` / 缺失会话严格报错 / `closeHermesGateway` 零残留退出）；交互式 TTY 审批弹窗实机冒烟留待 Phase 4 Layer 3 统一验证

### Phase 3 — 历史、离线目录与 Hermes 原生能力对齐
- [x] `src/catalog/catalog.ts`（懒连 WS、`projects.for_cwd`+`projects.project_sessions` / `session.list`、`session.transcript`/`session.history` 预览、`session.mutate`/`session.title` 重命名、`session.mutate`/`session.archive` 归档 + `deleteAction: 'archive'`）与 `src/prefs.ts`（`host.dataDir` 降级）
- [x] `src/session/history-translator.ts` 与 `transcript` 窗口分页（`session.history` / `display_messages` → `AgentEvent[]`、稳定 `anchor` 与 live `seq`/`turn` 计数续接）
- [x] `src/session/questions.ts`（canonical `clarify.request`/`clarify.respond`/`clarify.settled` + ServerRequest batch `clarify` + `clarify.lock` 全题锁答含 `null` 跳过 + `request.cancel` + dispose 本地撤回）
- [x] `models` + `effort` + `commands`（`model.options`、`session.mutate`/`config.set`、68 项 `dsh-TUI` 冲突过滤、`command.dispatch`/`slash.exec` 拦截 `turn`/`followup`/`now`、`skills.changed` → `commands.changed`）
- [x] `compact`、`fork`、`rename`、`sideQuery`（`session.mutate` revision/generation fence 自动重试、`prompt.btw` + `btw.complete` 含早到缓冲与 `AbortSignal`）
- [x] `subagents`（`subagent.list`/`interrupt`/`tail` + 断连重连终态回收，不伪造 `history`）、`context`（`session.stats`/`session.usage` + `session.context_breakdown`）、`mcp`（只读 `mcp.servers.status`）、`images`（`image.attach_bytes` + canonical `prompt.submit.attachments`）、`diagnostics`（中英本地化 `/doctor` 行）
- [x] `dsh-plugin.json` 更新至完整 15 项 `capabilities`，离线单测（283 tests / 1099 assertions）、`bun run verify:admission` 与 Node v26 实机本地 Hermes Gateway 无头联调全绿（交互式 TTY 端到端冒烟留待 Phase 4 Layer 3）

### Phase 4 — 三层验证与发布收敛
- [x] Layer 1：完整离线 `bun test` 套件通过（320 pass / 0 fail / 1205 assertions）
- [x] Layer 2：`bun run verify:admission` + Node ≥ 24.9.0 零副作用/零依赖检查通过
- [x] Layer 3：真实 TTY + 本地 Hermes Gateway 8 项冒烟清单全部通过（见 `docs/implementation-plan.md` §5 Phase 4）

---

## Session Log

### Session 1 (2026-12-01)
- 完成 `ccch1mneyyy/dsh-TUI@main` Seam XIV 与本地 `hermes-agent` OpenRPC（265 方法）源码调研。
- 通过两轮 `/grill-me` 敲定全部 12 项架构与工程决策，落盘 `docs/implementation-plan.md` 并同步勘误 `docs/design-brief.md`。
- 建立 `AGENTS.md`、`docs/progress.md`、`README.md` 与 Phase 0 脚手架。

### Session 2 (2026-12-01)
- 完成 Phase 1：从 `../dsh-TUI` 提取 95 项公开契约类型与 27 项能力名至 `src/contracts/dsh-tui.ts`（零外部依赖）；落盘 `dsh-plugin.json`（`capabilities: []`）与 `cordis.patch.yml`（`[]`）；实现 `src/detect.ts`、`src/backend.ts`、`src/index.ts`、`scripts/verify-admission.ts` 与 `tests/{detect,smoke}.test.ts`（67 项离线单测）。
- 通过 `agy` 独立代码审查（0 Blocker / 0 Major），修复 6 项 Minor 与 1 项 Suggestion（Windows `.cmd`/`.bat` ComSpec 探测、POSIX `~\` 路径归一化、4 段数字版本正则边界、`verify-admission.ts` 精确 realpath 懒加载校验、外层 `HERMES_*` env 沙箱隔离与子进程报错格式、`backend.ts` locale 归一化）。
- 全量通过 `bun run check`（`typecheck`、`build`、67 tests）与 `bun run verify:admission`（Node ≥ 24.9.0 零副作用导入、`projectManifest`、`validateBackendSpec`、`backendAdmission === compatible`、真实 Cordis + Loader 装配与懒加载校验、`probeKernels` + `buildKernelCatalog`、宿主 `verify-backend-assembly.ts`）。

### Session 3 (2026-12-01)
- 完成 Phase 2（Core Chat Loop / MVP）：核对本地 `hermes-agent` canonical 契约（`tui_gateway/contracts/canonical_sessions.py`、`gateway/session_controls.py`、`session_pending_controls.py`、`session_busy_controls.py`）与 `dsh-TUI` `projection.ts`/`interaction.ts`/`backends.ts`，实现 `src/hermes/{rpc-types,attach,ws-client,pool,replay}.ts`、`src/session/{event-translator,permissions,session}.ts`、`src/prefs.ts`，更新 `src/backend.ts`（接入 `open`、`launch`、`closeHermesGateway`）与 `dsh-plugin.json`（启用 `capabilities: ["permissions"]`），补齐 `tests/helpers/mock-gateway.ts` 及全套离线单测。
- 经本地 `agy --mode plan --effort high` 独立代码审查（0 Blocker / 8 Major / 6 Minor / 3 Suggestion），逐条核实并修复确认成立的问题：断连时 ServerRequest 响应不锁死 ID、重连 `session.events.since` 期间缓冲实时事件防漏序、`subscribe()` backlog 严格 FIFO 与异常隔离、`session.usage` 仅发 `context.usage` 避免 `bookUsage()` 重复计数与无正文回合 usage 补记、`session.steer` 仅在 `delivered === false`（或 legacy）时置 `dropped: true`、canonical `followup` 立即启动/认领与 `user.message` 发射、legacy resnapshot 同步 epoch 及 `forceCloseTurn(completed)` 提交已流式内容、`response_reused` 去重与二次工具批次步进、`runtime.describe` 瞬时错误防误降级、`connect()` 失败恢复重连调度、`resnapshotSession` dispose 保护、pool 刷新最新 host/env、以及 `permissions.ts` `storedSessionId` 与 `network`/`access` 视图对齐。
- 全量验证通过：`bun run check`（`typecheck`、`build`、192 tests / 716 assertions 全绿）、`bun run verify:admission` 全绿，以及 Node v26 下 `dist/backend.js` 对接本机真实 Hermes v0.23.4 Gateway 联调（`attach` → `session.create` → `dispose` → `session.resume` → 缺失会话拒绝 → `closeHermesGateway` 零残留退出）。

### Session 4 (2026-12-01)
- 完成 Phase 3（历史、离线目录与 Hermes 原生能力对齐）：先核对本地 `hermes-agent` canonical/legacy 真实源码与 `../dsh-TUI` Seam XIV 消费行为，扩展 `src/hermes/rpc-types.ts`，实现 `src/catalog/catalog.ts`、`src/session/history-translator.ts`、`src/session/questions.ts`、`src/session/capabilities.ts`，接入 `src/session/session.ts`、`src/session/event-translator.ts`、`src/backend.ts` 并将 `dsh-plugin.json` 升级至全部 15 项 `capabilities`。
- 经本地 `agy --mode plan --effort high` 独立代码审查（1 Blocker / 4 Major / 4 Minor / 2 Suggestion），逐条核实并修复所有确认问题：将斜杠命令拦截放开至 `placement !== 'steer'`（修复 `dsh-TUI` 默认 `'followup'` 提交路径无法触发 Hermes 斜杠命令的 Blocker）、`clarify.lock` 显式锁答跳过题（`null`）防止多题卡死、`hydrateSubagents` 回收断连期间终结/消失的子代理、增量 replay 遇挂起问题自动回退 `resnapshotSession`、`session.info` 清空 `reasoning_effort`/`provider` 复位、`catalog.list` 跨页分页（含 cursor 环路保护）与 legacy `cwd` 过滤、`compact` 合并 `headline`/`token_line`/`note` 并校验 `refused_would_grow`、改写型斜杠命令透传 `notice`、过滤 `display_kind === 'hidden'` 历史/预览行以及避免 `history()` 重复覆盖 `snapshot.display_messages`。
- 实机 Node v26.13.1 无头联调本地真实 Hermes Gateway 时捕获并修复 `mcp.servers.status` 误传不透明 `endpoint.profile_id` 导致 `profile_mismatch` 的真实契约缺陷（改为省略 `profile` 由认证连接自动绑定活动 profile）。
- 全部验证通过：`bun run check`（`typecheck`、`build` 产出 164 KB 纯 Node ESM、283 tests / 1099 assertions 全绿）、`bun run verify:admission` 全绿，以及 Node v26.13.1 下 `dist/backend.js` 对接本机真实 Hermes Gateway 无头联调（`catalog.list(cwd)`/`(all)`/`preview`、15/15 capabilities、`models.list`、`commands.list`、`context.usage('full')`、`mcp.status`、`diagnostics.lines`、`dispose` + `closeHermesGateway` 干净退出）。

### Session 5 (2026-12-01)
- 新增 `src/session/tool-presentation.ts`，将 Hermes 内置工具（`read_file`、`terminal`、`execute_code`、`search_files`、`patch`、`write_file`、`web_search`、`web_extract`、`skill_view`/`skills_list`、`memory`、`mcp__*` 及带 `context` 的扩展工具）的调用参数与 JSON 返回值映射为 `dsh-TUI` `ToolCallPresentation` / `ToolResultPresentation` 结构化卡片（含非 terminal 卡片前置类型动词、`Grep`/`Glob <path> (<pattern>)` 标题格式及 `cwd` 相对路径 / 家目录 `~/` 缩短），并接入 `event-translator.ts`（实时事件）与 `history-translator.ts`（历史回放）及 `session.ts`（透传 `cwd`）。
- 补齐 `tests/session/tool-presentation.test.ts`；全量验证通过：`bun run typecheck`、`bun run build`（`dist/backend.js` 189.0 KB，Node ESM 门禁通过）、`bun test`（290 pass / 0 fail / 1138 assertions）、`bun run verify:admission` 全绿。

### Session 6 (2026-12-01)
- **历史工具输出回填**：`translateHermesHistory` 支持传入 `rawMessages`，在 `session.resume` 与 `session.history` 回退路径均按 `tool_call_id` 从 `snapshot.messages` 回填 `display_messages` 省略的非编辑类工具（`read_file`、`terminal`、`search_files` 等）输出，同时保留 `display_messages` 时间线与已有工具内容。
- **历史子代理卡片与合成通知**：`tool-presentation.ts` 将 `delegate_task` 派发映射为 `{ card: 'subagent' }`（管理类 `list`/`steer`/`stop`/`continue` 保留简洁通用卡片）；`history-translator.ts` 回放后台/同步 `delegate_task` 为 `subagent.start` / `subagent.end`，解析 `[ASYNC DELEGATION BATCH COMPLETE — ...]` 及旧版单任务通知结算子代理并转为 `notification` 回合与精简 `notice`，同时处理 `process_complete`/`auto_continue`/`model_switch`/`personality_switch`/`internal_notification` 等合成 `display_kind` 行；`event-translator.ts` 补齐实时派发失败的 `error` notice；`catalog.ts` 预览过滤合成通知行。
- **CLI 探测与 attach 启动防误报**：`attach.ts` 连接 Gateway 时传入 `probeVersion: false` 跳过每次 `hermes --version` 探测（避免同步更新检查超时触发误报 `ENOENT`）；`detect.ts` 将 `--version` 超时由 5s 提至 12s、保留超时前已打印版本号，并在 `which` 未命中时回退检查 `~/.local/bin/hermes` 与 `~/.hermes/hermes-agent/.hermes/bin/hermes`。
- **全量验证通过**：`bun run check`（`typecheck`、`dist/backend.js` 198.9 KB Node ESM 门禁、`bun test` 318 pass / 0 fail / 1187 assertions）与 `bun run verify:admission` 全绿；下一步按 `docs/implementation-plan.md` §5 Phase 4 执行 Layer 3 真实 TTY + 本地 Hermes Gateway 冒烟清单。

### Session 7 (2026-12-01) — Phase 4（三层验证与发布收敛）
- **Layer 3 真实 TTY + 本地 Hermes Gateway 8 项冒烟全通**：通过真实 120×36 PTY 驱动 `dsh-tui v0.20.2`（`~/.dsh/profiles/dsh-tui` 链接本包）并配合 Node v26.13.1 实机网关验证完成全部 8 项验收：
  1. `/kernel` picker 显示 `Hermes ✓` 与 `hermes v0.23.4` 且状态准确；
  2. 新建会话流式文本、thinking 折叠块与 `read_file` 结构化工具卡正常渲染；
  3. 危险命令审批（`osascript /dev/null` 的 `Esc` 拒绝与 `Enter` Allow once）及 `clarify` 单选面板（`Question 1/1` 选择 `Beta`）完整交互；
  4. Turn 进行中 `followup` 入队、`steer` 转向与 `Esc` 中断取消（保留 held 队列与诚实 receipt）；
  5. `/model`、`/compact`、`/btw`、`/doctor`、`/mcp` 与真实 1×1 PNG `image.attach_bytes` 附件提交；
  6. 退出后以 `dsh-tui --backend hermes --resume <id>` 恢复同一会话，完整回放 thinking、`read_file` 输出与回复；
  7. 模拟真实网关 WS 意外断连，验证自动 `hermes gateway attach --json --recover` 换票重连（`Reconnects · 1`）与会话/RPC 状态恢复；
  8. `/quit` 约 300ms 干净退出（exit code 0，无残留句柄），原生 `hermes sessions list` 确认共享会话完好保留。
- **Layer 3 捕获并修复 3 项真实契约问题**：
  - `src/hermes/ws-client.ts`：每次连接/重连握手在 `runtime.describe` 后主动声明 `client.capabilities({ server_requests: true })`（兼容 `-32601`，canonical 下非 `-32601` 失败抛出以触发重试），并在 `request()` 中等待在途 `connectFlight` 避免并发竞态；修复 Hermes Gateway 将客户端视作旧版从而拒绝投递 `approval`/`clarify` ServerRequest 的真实阻塞问题。
  - `src/session/permissions.ts`：canonical `approval` 提示缺失 `tool_name` 时不再把 `kind === 'approval'` 当作工具名，回退至 `'terminal'`。
  - `src/session/session.ts`：在 `submit()` 入口用 `genId()` 统一归一化缺失/空白 `clientMessageId`，使 `prompt.submit` `input_id`、`user.message`、`trackedQueue` 与 `CancelReceipt` 始终一致。
- **独立审查与发布收敛**：完善 `README.md`（安装、使用、15 项能力与验证命令）；经本地 `agy --mode plan --effort high` 独立审查（0 Blocker / 1 Major / 3 Minor / 2 Suggestion），修复全部确认项并补齐 `client.capabilities` 与空白 `clientMessageId` 单测。
- **最终门禁全绿**：`bun run check`（`typecheck`、`dist/backend.js` 200.1 KB 纯 Node ESM 门禁、`bun test` 320 pass / 0 fail / 1205 assertions）与 `bun run verify:admission` 全绿。
