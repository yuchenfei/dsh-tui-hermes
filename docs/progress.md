# Progress & Session Handoff

## Current State

- **Active Phase**: Phase 2（Core Chat Loop / MVP）已完成 → 下一阶段 **Phase 3（历史、离线目录与 Hermes 原生能力对齐）**
- **Next Action**: 从 `src/catalog/catalog.ts`（懒连 WS、`projects.for_cwd`+`projects.project_sessions` / `session.list`、`history` 预览、`title`、`archive`）与 `src/session/history-translator.ts`（`session.history` → `AgentEvent[]` + `transcript` 窗口分页）开始推进 Phase 3，随后依次实现 `questions`、`models`/`effort`/`commands`、`compact`/`fork`/`rename`/`sideQuery`、`subagents`/`context`/`mcp`/`images`/`diagnostics` 并同步更新 `dsh-plugin.json` 至 15 项 `capabilities`。
- **Local Host (`DSH_TUI_DIR`)**: `../dsh-TUI`（`@deepseek-harness-tui/dsh-tui@0.20.2`，含 `vendor/dsh-std` 子模块与完整 `pnpm install` 构建产物）
- **Blockers**: 无（交互式 TTY 实机多轮对话与危险命令审批弹窗将在 Phase 4 Layer 3 实机冒烟清单中完成）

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
- [ ] `src/catalog/catalog.ts`（懒连 WS、`projects.for_cwd`+`projects.project_sessions` / `session.list`、`history` 预览、`title`、`archive`）与 `src/prefs.ts`（`host.dataDir` 降级）
- [ ] `src/session/history-translator.ts` 与 `transcript` 窗口分页
- [ ] `src/session/questions.ts`（`clarify` + `clarify.lock`）
- [ ] `models` + `effort` + `commands`（`commands.catalog` 冲突过滤 + `command.dispatch`/`slash.exec`）
- [ ] `compact`、`fork`、`rename`、`sideQuery`（`prompt.btw` + `btw.complete`）
- [ ] `subagents`（`list`/`interrupt`/`tail`，不伪造 `history`）、`context`、`mcp`、`images`（`image.attach_bytes`）、`diagnostics`
- [ ] `dsh-plugin.json` 更新至完整 15 项 `capabilities` 且通过准入一致性检查

### Phase 4 — 三层验证与发布收敛
- [ ] Layer 1：完整离线 `bun test` 套件通过
- [ ] Layer 2：`bun run verify:admission` + Node ≥ 24.9.0 零副作用/零依赖检查通过
- [ ] Layer 3：真实 TTY + 本地 Hermes Gateway 8 项冒烟清单全部通过（见 `docs/implementation-plan.md` §5 Phase 4）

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
