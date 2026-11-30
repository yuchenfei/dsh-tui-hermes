# Progress & Session Handoff

## Current State

- **Active Phase**: Phase 0 已完成 → 下一阶段 **Phase 1（插件骨架、Manifest 与宿主准入）**
- **Next Action**: 从 `../dsh-TUI/src/agent/` 提取公开契约类型至 `src/contracts/dsh-tui.ts`，编写 `dsh-plugin.json`、`cordis.patch.yml`、`src/detect.ts`、`src/backend.ts` 与 `scripts/verify-admission.ts`，并跑通宿主准入验证。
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
- [ ] `src/contracts/dsh-tui.ts` 对齐 `dsh-TUI` 公开类型（零 `@deepseek-ai/*` 依赖）
- [ ] `dsh-plugin.json` 与 `cordis.patch.yml` 就位
- [ ] `src/detect.ts`（永不抛错）与 `src/backend.ts` / `src/index.ts`（零 import 副作用、`closeHermesGateway` 幂等）
- [ ] `bun run verify:admission` 通过：`validateBackendSpec` 零错误、`backendAdmission` 为 `compatible`、`verify-backend-assembly` 通过

### Phase 2 — Core Chat Loop (MVP)
- [ ] `src/hermes/attach.ts`（`--start` / `--recover`、ticket 脱敏）
- [ ] `src/hermes/ws-client.ts`、`pool.ts`、`replay.ts`（心跳、指数退避重连、`session.events.since` 补洞与 `epoch`/`truncated` 重快照）
- [ ] `src/session/event-translator.ts`（流式 text/thinking/tool/turn/status 与 `wake` 节奏）
- [ ] `src/session/permissions.ts`（`approval` 四档映射、`approval.pending`、`approval.cancelled` 撤回）
- [ ] `src/session/session.ts`（`create`/`resume`、`submit` 4 种 placement、`cancel` receipt、`dispose` 不调 `session.close`）
- [ ] 离线 Mock WS 单测全绿 + `dsh-TUI` 实机多轮对话与审批跑通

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
