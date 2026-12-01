# dsh-tui-hermes 实现计划

> 基于 [design-brief.md](./design-brief.md) 及对 `ccch1mneyyy/dsh-TUI@main`（Seam XIV）与本地 `hermes-agent`（`apps/shared/src/gateway-contract.openrpc.json`，265 个 RPC 方法）的源码核查收敛而成。

---

## 1. 已敲定的架构与工程决策

| 维度 | 最终决策 | 关键约束 / 依据 |
| --- | --- | --- |
| 仓库与工具链 | 独立 TypeScript ESM 仓库，使用 **Bun** 管理依赖、单测（`bun test`）与打包（`bun build --target=node --format=esm` + `tsc --noEmit`） | 产出的运行时 bundle **零运行时外部依赖**，且仅使用标准 Node ESM API（`node:child_process`、`node:fs`、`node:path`、`globalThis.WebSocket`，禁止 `Bun.*`），以兼容 `dsh-TUI` 的 Node ≥ 24.9.0 宿主运行时；`package.json` 不含 Bun 专属字段，供 `dsh-TUI` 侧（`pnpm`）直接安装 |
| 目标宿主 | 以本地 clone 的 `ccch1mneyyy/dsh-TUI` `main` 作为开发与验收宿主（默认 `../dsh-TUI`，脚本通过 `DSH_TUI_DIR` 读取） | 本机全局 `@deepseek-ai/dsh@0.2.2-rc.5` 尚不含 Seam XIV 第三方后端准入/装配实现 |
| 包与 Manifest 标识 | npm 包名：`dsh-tui-hermes`；manifest `id`：`dev.yuchenfei.dsh-tui-hermes`；后端 `spec.id`：`hermes`；`label`：`{ "text": "Hermes" }`；`shortLabel`：`Hermes`；`unloadExport`：`closeHermesGateway` | 符合 `BACKEND_ID_PATTERN`（`/^[a-z0-9][a-z0-9-]{0,31}$/`）且避开保留 ID（`dsh`/`claude`/`codex`）；manifest `confirmation.policy` 保持默认 `"confirm"`，`grants: []`，省略 `install` |
| Gateway 客户端 | 自研轻量 `src/hermes/` 协议层（只实现约 25 个核心 RPC 与事件子集），参考 `apps/shared` 的 ticket 握手、退避重连与 `session.events.since` 补洞语义 | 不直接 vendor `apps/shared` 整包，隔离桌面端/语音/计费等无关 schema 漂移 |
| 传输与生命周期 | 仅走共享 WS Gateway（`hermes gateway attach --json --start` / `--recover` → `new WebSocket(url, protocols)`）；跟随环境 `HERMES_HOME` / `HERMES_PROFILE`；不做 stdio fallback | `session.create`/`resume` 传 `close_on_disconnect: false`；`session.dispose()` **不调用 `session.close`**，保留共享 live session；`closeHermesGateway()` 仅幂等关闭本进程持有的共享 WS 连接 |
| v0.1 vs v0.2 范围 | **Phase 1–2** 完成核心对话与审批 MVP；**Phase 3** 补齐历史/目录与 Hermes 原生能力（含 `compact`/`rename`/`sideQuery`/`fork`/`effort`/`diagnostics`）；**`rewind`（`rollback.restore`/`session.undo`）延后至 v0.2** | 先覆盖所有低风险高收益原生 RPC，把涉及工作区文件修改的 checkpoint 回滚放到 v0.2 单独验证 |
| 权限与 Clarify | 完整映射 `approval`（`once`/`session`/`always`/`deny` + `approval.cancelled` 自动撤回）与 `clarify`（单题/多题 `clarify.lock`） | 共享 gateway 下多客户端并发处理审批时必须监听 `approval.cancelled` 同步清理 pending |
| 命令与类型化能力分工 | `dsh-TUI` 已有类型化能力接口的功能全部走各自 capability + 专用 Hermes RPC；`commands` 仅暴露不与 `dsh-TUI` 冲突的 Hermes 原生斜杠命令 | 本地命令名冲突时由 `dsh-TUI` 胜出；透传命令经 `command.dispatch` / `slash.exec` 执行并回显 |
| 离线目录与删除语义 | `SessionCatalog` 懒复用共享 WS 连接（未启动自动 `--start`）；默认按 `scope.cwd` 过滤（优先 `projects.for_cwd` + `projects.project_sessions`，兜底 `session.list`），`allProjects: true` 返回全量；`delete()` 走 `session.archive`（声明 `deleteAction: 'archive'`） | `SessionListRow` 本身不含 `cwd` 字段，需配合 Hermes project RPC 做目录归属；`launch.sessionPrefs(host)` 严格落盘于 `host.dataDir`，缺失时降级内存 |

---

## 2. 包结构与源码模块拆分

遵循 `dsh-TUI` 的 `scripts/fixtures/third-party-backend/` 打包约定与 `src/backends/codex/` 分层风格，将协议层、类型边界、会话状态机与离线目录彻底解耦：

```text
dsh-tui-hermes/
├── package.json                  # "type": "module", exports -> ./dist/backend.js, dsh.bundle.patch -> ./cordis.patch.yml
├── tsconfig.json                 # strict TS, NodeNext / ESNext, noEmit（类型检查专用）
├── dsh-plugin.json               # 包根清单：tui.dsh/v1alpha1#Backend 声明
├── cordis.patch.yml              # 空数组 `[]`（使包成为 profile layer 以进入 dsh.profile.bundles）
├── dist/                         # bun build --target=node --format=esm 产物（零外部依赖）
│   └── backend.js                # 导出：backend, closeHermesGateway, default(no-op)
├── docs/
│   ├── design-brief.md           # 高层设计备忘（同步勘误）
│   └── implementation-plan.md    # 本文档
├── src/
│   ├── index.ts                  # 零副作用入口：导出 backend、closeHermesGateway、默认空导出
│   ├── backend.ts                # AgentBackend 装配（id / descriptor / detect / open / catalog / launch）
│   ├── detect.ts                 # 永不抛错的探测：which hermes、hermes --version、gateway 可达性/配置态
│   ├── prefs.ts                  # BackendSessionPrefs（严格使用 host.dataDir，无 dataDir 降级内存）
│   ├── contracts/
│   │   └── dsh-tui.ts            # 本地声明的 dsh-TUI 公开接口类型（AgentBackend/BackendHost/AgentSession/SessionCapabilities/AgentEvent/SessionCatalog，无 @deepseek-ai/* 依赖）
│   ├── hermes/
│   │   ├── attach.ts             # 调用 `hermes gateway attach --json [--start|--recover]` 解析 url/protocols/ticket/endpoint
│   │   ├── rpc-types.ts          # 约 25 个核心 RPC 入参/出参、ServerRequest（approval/clarify）与 Event 类型定义
│   │   ├── ws-client.ts          # 基于 globalThis.WebSocket 的 JSON-RPC 2.0 双向通道、心跳、指数退避重连
│   │   ├── pool.ts               # 进程级共享 GatewayClient 连接池（引用计数 + closeHermesGateway 幂等 teardown）
│   │   └── replay.ts             # 每会话事件序号追踪、`session.events.since` 补洞、epoch 变化与 truncated 重快照判定
│   ├── session/
│   │   ├── session.ts            # AgentSession 实现：生命周期、submit 4 种 placement、cancel receipt、dispose
│   │   ├── event-translator.ts   # Hermes 通知事件 → dsh-TUI AgentEvent[] + AgentEventMeta (sync/frame/none)
│   │   ├── history-translator.ts # Hermes `session.history` / `session.resume` 快照 → AgentEvent[] 回放与分页
│   │   ├── tool-presentation.ts  # Hermes 工具入参/JSON 结果 → dsh-TUI ToolCallPresentation / ToolResultPresentation 结构化卡片
│   │   ├── permissions.ts        # `approval` ServerRequest 映射、pending 队列与 `approval.cancelled` 撤回同步
│   │   ├── questions.ts          # `clarify` ServerRequest 映射、单题/多题 `clarify.lock` 与 cancel 处理
│   │   └── capabilities.ts       # 组装 SessionCapabilities（models/effort/commands/compact/fork/rename/sideQuery/subagents/context/mcp/images/diagnostics/transcript）
│   └── catalog/
│       └── catalog.ts            # SessionCatalog：projects.for_cwd + project_sessions / session.list / history preview / title / archive
├── scripts/
│   ├── build.ts                  # bun build --target=node --format=esm + 静态检查（禁止 Bun.* / 非 node:* import）
│   └── verify-admission.ts       # 调用 DSH_TUI_DIR 中的 validateBackendSpec / backendAdmission / verify-backend-assembly
└── tests/
    ├── helpers/mock-gateway.ts   # 内存 Mock WebSocket Gateway（模拟 ticket 握手、事件流、重连补洞、审批竞态）
    ├── hermes/                   # attach 解析、ws-client 重连、replay 截断重快照单测
    ├── session/                  # event-translator、history-translator、tool-presentation、submit/cancel、permissions、questions、capabilities 单测
    ├── catalog/                  # SessionCatalog cwd 过滤、archive、prefs(host.dataDir 缺失降级) 单测
    └── e2e/                      # 真实 Hermes Gateway 联调脚本（可控跳过，不污染离线 CI）
```

---

## 3. Manifest (`dsh-plugin.json`) 与 27 项能力全量映射

### 3.1 `dsh-plugin.json` 目标清单

```json
{
  "$schema": "urn:dsh-std:community-draft:dsh-plugin:0.15",
  "manifestVersion": "0.15",
  "id": "dev.yuchenfei.dsh-tui-hermes",
  "name": "Hermes Backend",
  "version": "0.1.0",
  "facets": {
    "host": {
      "entry": "dist/backend.js",
      "apiVersion": "v1alpha1"
    }
  },
  "requires": { "contracts": [] },
  "permissions": [],
  "contributes": {
    "commands": [],
    "x-dsh-tui": [
      {
        "apiVersion": "tui.dsh/v1alpha1",
        "kind": "Backend",
        "id": "dev.yuchenfei.dsh-tui-hermes",
        "name": "hermes_backend",
        "spec": {
          "id": "hermes",
          "label": { "text": "Hermes" },
          "shortLabel": "Hermes",
          "product": "hermes",
          "capabilities": [
            "permissions",
            "questions",
            "models",
            "effort",
            "compact",
            "fork",
            "subagents",
            "transcript",
            "mcp",
            "sideQuery",
            "rename",
            "images",
            "commands",
            "context",
            "diagnostics"
          ],
          "grants": [],
          "unloadExport": "closeHermesGateway",
          "confirmation": { "policy": "confirm" }
        }
      }
    ]
  },
  "subscriptions": [],
  "license": "MIT"
}
```

> **不变量门禁**：`spec.capabilities` 必须始终是 `AgentSession.capabilities` 运行时返回键集的超集（且全部属于 `dsh-TUI` 的 `BACKEND_CAPABILITY_NAMES`），否则准入将退化或被 `verify-backend-contribution` 拒绝。在 Phase 1–2 开发期，manifest 只声明已实际返回的 capability，随 Phase 3 逐项补齐并同步更新。

### 3.2 `dsh-TUI` 27 项 `SessionCapabilities` 决策总表

| # | `dsh-TUI` Capability | 阶段 | Hermes Gateway RPC / 事件 | 说明 |
| --- | --- | --- | --- | --- |
| 1 | `permissions` | **Phase 2** | ServerRequest `approval`、`approval.respond`、`approval.pending`、事件 `approval.cancelled` | 四档映射：`once`→`allow-once`，`session`/`always`→`allow-always`（通过 `optionId` 区分），`deny`→`reject` |
| 2 | `questions` | **Phase 3** | ServerRequest `clarify`、`clarify.lock` | 支持单题直接响应 `{ answers }` 及多题分步锁答与 `cancel` |
| 3 | `models` | **Phase 3** | `model.options`、`command.dispatch` / `session.create` 模型覆盖 | `list()` 展开 `providers`，`set()` 切换当前会话模型并广播 `model.changed` |
| 4 | `effort` | **Phase 3** | `session.create(reasoning_effort)` / `command.dispatch` | 暴露 Hermes 支持的推理档位并广播 `effort.changed` |
| 5 | `compact` | **Phase 3** | `session.compress({ session_id, focus_topic })` | 发出 `compaction.start` / `compaction.end`（含 `before_tokens` / `after_tokens` / `summary`） |
| 6 | `fork` | **Phase 3** | `session.branch({ session_id, name })` | 创建新存储子会话并返回新 `AgentSessionRef` |
| 7 | `subagents` | **Phase 3** | `subagent.list`、`subagent.interrupt`、`subagent.tail` + subagent 事件 | 实现 `interrupt(agentId)` 与活动状态跟踪；**不伪造**结构化 `subagents.history` |
| 8 | `transcript` | **Phase 3** | `session.history({ session_id })` | 客户端对 `messages` 做窗口化切片，提供 `record()` / `hasOlder()` / `older()` |
| 9 | `mcp` | **Phase 3** | `mcp.servers.status({ profile })` | 只读展示各 MCP Server 缓存状态（绝不主动 probe/触发 auth） |
| 10 | `sideQuery` | **Phase 3** | `prompt.btw({ session_id, text })` + 事件 `btw.complete` | 关联返回的 `task_id` 与 `btw.complete`，支持 `AbortSignal` |
| 11 | `rename` | **Phase 3** | `session.title({ session_id, title })` | 持久化标题并发出 `session.title{ source: 'user' }` |
| 12 | `images` | **Phase 3** | `image.attach_bytes({ session_id, content_base64, filename, ext })` | 声明合理 `ImageLimitsView`；在 `submit` 前按序上传 `input.images` 再发 `prompt.submit` |
| 13 | `commands` | **Phase 3** | `commands.catalog`、`command.dispatch`、`slash.exec` | 过滤与 `dsh-TUI` 本地冲突的命令；通过 `commands.changed` 通知目录更新 |
| 14 | `context` | **Phase 3** | `session.usage`、`session.context_breakdown` | `summary` 走 `session.usage`，`full` 合并 `session.context_breakdown` 分类明细 |
| 15 | `diagnostics` | **Phase 3** | 本地 `detect()` 缓存 + WS 连接池状态 | `/doctor` 输出 Hermes 版本、profile、gateway URL、重连次数与当前 epoch |
| 16 | `rewind` | **v0.2** | `rollback.list` / `rollback.restore` / `session.undo` / `prompt.submit(confirm_truncate)` | 涉及工作区文件改写，v0.1 暂不声明 |
| 17–27 | `pendingRetraction`, `modes`, `channels`, `init`, `tasks`, `color`, `account`, `auth`, `workingActivity`, `goals`, `native` | **不声明** | — | `native` 仅返回 `{}`（不含 `native.dsh`）；其余缺省由 `dsh-TUI` 优雅降级，不伪造事件或 no-op |

---

## 4. 核心协议与运行时交互细节

### 4.1 Gateway 发现、连接、重连与事件补洞

1. **Ticket 获取（`src/hermes/attach.ts`）**：
   - 首次连接执行 `hermes gateway attach --json --start`；断线重连执行 `hermes gateway attach --json --recover`。
   - 解析 stdout JSON：`{ url, protocol, protocols, ticket, endpoint: { profile_id, instance_id } }`（ticket 单次使用、30 秒过期，绝不写入任何日志或 `host.debug`）。
   - 非 0 退出码时提取 `message` / `reason_code`，若是不可恢复错误（如 `hermes` 未安装、配置损坏）停止退避重试并经 `host.warn` 报告。
2. **WebSocket 握手与心跳（`src/hermes/ws-client.ts`）**：
   - 使用 `new globalThis.WebSocket(url, protocols)` 建连（ticket 已编码在 `protocols` 子协议列表中）。
   - JSON-RPC 2.0 双向帧：
     - Client→Server：`{ jsonrpc: "2.0", id, method, params }`（默认请求超时 120s，可按方法覆盖）。
     - Server→Client 通知：`{ jsonrpc: "2.0", method: "event", params: { type, payload, seq?, session_id? } }`。
     - Server→Client 请求：`{ jsonrpc: "2.0", id, method: "approval" | "clarify", params }` → 客户端回 `{ jsonrpc: "2.0", id, result }`。
   - 定时 `ping` 心跳 + 死连接判定；断线后指数退避（1s → 30s 上限），每次重连重新调用 `attach(--recover)` 换取新 ticket。
3. **断线恢复与重放（`src/hermes/replay.ts`）**：
   - 每会话维护 `lastSeenSeq` 与 `gatewayEpoch`。
   - 重连成功后对每个已打开会话调用 `session.events.since({ session_id, last_seen })`：
     - 若返回 `truncated: true` 或 `epoch` 变化（gateway 重启 / 超出 64-session replay ring），则调用 `session.resume({ session_id })` 拉取 `LiveSessionSnapshot` 重建状态并同步 `pending_approval` / `open_requests`。
     - 否则按序重放缺失事件并恢复 `open_requests`。
4. **连接池清理（`src/hermes/pool.ts`）**：
   - 同一进程内多个 `catalog` 查询与活动 `session` 复用同一个 `GatewayClient`。
   - `closeHermesGateway()` 必须是**幂等**异步函数：取消重连定时器、拒绝在途 RPC、关闭 WebSocket、清空池引用；重复调用为安全 no-op。

### 4.2 会话生命周期、`submit` 与 `cancel` 语义

| `dsh-TUI` 方法 | Hermes RPC 与行为 |
| --- | --- |
| `open({ kind: 'create', cwd }, host)` | `session.create({ cwd, cwd_explicit: true, source: 'tui', close_on_disconnect: false })` → 发出 `session.ready`；记录 `launch.sessionPrefs(host).setLastSession(stored_session_id)` |
| `open({ kind: 'resume', sessionId }, host)` | `session.resume({ session_id: sessionId, close_on_disconnect: false })`；若目标会话不存在则**抛出明确错误**（严禁静默降级为 `session.create`，遵守 `--resume` 严格绑定规则） |
| `submit(input, 'turn')` | 若含 `input.images` 先逐张调 `image.attach_bytes`，再调 `prompt.submit({ session_id, text })` |
| `submit(input, 'steer')` | 调 `session.steer({ session_id, text })`；若返回 `status: 'rejected'` 则返回 `{ accepted: false, dropped: true, reason }` |
| `submit(input, 'followup')` | 调 `prompt.submit({ session_id, text, queued: true })`，并把 `input.clientMessageId` 记入本地待认领队列 |
| `submit(input, 'now')` | 先调 `session.interrupt({ session_id })`，再调 `prompt.submit({ session_id, text })` |
| `cancel(cause)` | 调 `session.interrupt({ session_id })`。若 `cause === 'interrupt'`：本地待认领队列为空则返回 `{ stillQueued: [], outcome: 'confirmed' }`；若非空则返回 `{ stillQueued: [...tracked], outcome: 'unknown' }`（若 RPC 失败返回 `outcome: 'failed'`） |
| `dispose()` | 注销本会话事件监听器、清理本地定时器与 pending 映射；**不调用 `session.close`**；状态转为 `disposed` |

### 4.3 核心事件翻译表（Hermes → `dsh-TUI` `AgentEvent`）

| Hermes Event `type` | `dsh-TUI` `AgentEvent` | `meta.wake` |
| --- | --- | --- |
| `message.start` | `turn.start` / `step.start`（若尚未开启） | `'sync'` |
| `message.delta` | 流式文本增量事件（按 `turn`/`segment`/`offset` 去重） | `'frame'` |
| `reasoning.delta` / `reasoning.available` | 流式/整段模型 reasoning 增量事件（`thinking.delta` 为皮肤 spinner/等待文案，不进入 reasoning 正文） | `'frame'` |
| `message.complete` | 完整 `assistant.message` + `step.end` + `turn.end({ kind: 'completed' })` | `'sync'` |
| `tool.start` / `tool.generating` | `tool.call`（按 `tool_id` → `callId` 绑定） | `'sync'` / `'frame'` |
| `tool.progress` | 工具进度更新 / `notice` | `'frame'` |
| `tool.complete` | `tool.result`（匹配 `callId`，附 `summary`/`result`/`duration_s`） | `'sync'` |
| `status.update` | `session.status`（`'idle'` / `'running'` / `'requires-action'`） | `'sync'` |
| `session.info` | `session.title` / `model.changed` / `context.capacity`（按字段变化差分发射） | `'sync'` |
| `approval.cancelled` | 通知 `permissions` 模块移除对应 `requestId`，发射权限已取消事件 | `'sync'` |
| `btw.complete` | 解析挂起的 `sideQuery.ask()` Promise（不进入主对话 transcript） | `'none'` |
| `session.reclaimed` | 发出 `notice{ level: 'warning' }` 并提示重新恢复 | `'sync'` |

> 具体到每一条流式 `assistant.*` / `tool.*` 字段名，在 Phase 2 编码前直接对照 `ccch1mneyyy/dsh-TUI/src/agent/events.ts` 精确锁定 TypeScript 类型，由 `tsc --noEmit` 强制校验。

---

## 5. 分 Phase 实施拆解与验收标准

### Phase 0 — 仓库初始化与工具链脚手架
- **任务**：
  1. 在仓库根目录 `./` 初始化 git 仓库与 `.gitignore`（忽略 `node_modules/`、`dist/` 以外的临时产物；确认是否提交 `dist/` 或发布前构建）。
  2. 初始化 `package.json`（Bun 管理，devDependencies 仅含 `typescript`、`@types/node`；`engines.node >= 24.9.0`；配置 `dsh.bundle.patch`、`exports`、`files`）。
  3. 编写 `tsconfig.json` 与 `scripts/build.ts`（`bun build src/index.ts --outfile dist/backend.js --target node --format esm`，附带静态断言：禁止产物中出现 `Bun.` 或非 `node:` 外部裸 import）。
  4. 本地 clone `ccch1mneyyy/dsh-TUI` 至 `../dsh-TUI`（并安装其 `pnpm` 依赖），核验 `DSH_TUI_DIR` 路径可用。
- **验收标准**：
  - `bun run typecheck`、`bun run build`、`bun test` 全部通过。
  - `node -e "import('./dist/backend.js')"` 在 Node v26 下零错误加载且无任何副作用输出。

### Phase 1 — 插件骨架、Manifest 与宿主准入
- **任务**：
  1. 从 `ccch1mneyyy/dsh-TUI` 提取稳定公开契约类型到 `src/contracts/dsh-tui.ts`（零 `@deepseek-ai/*` 依赖）。
  2. 创建包根 `dsh-plugin.json`（首阶段 `capabilities: []`）与 `cordis.patch.yml`（`[]`）。
  3. 实现 `src/detect.ts`（探测 `hermes` 可执行文件、读取版本、检查基本凭证/环境状态，**永不抛异常**；缺失时给出安装指引 `hint`）。
  4. 实现 `src/backend.ts` 与 `src/index.ts`（导出 `backend`、`closeHermesGateway`、`export default function () {}`；`open()` 暂抛未实现占位错误）。
  5. 编写 `scripts/verify-admission.ts`，调用 `DSH_TUI_DIR` 的 `validateBackendSpec`、`backendAdmission` 与 `verify-backend-assembly` 对本包进行真实装配测试。
- **验收标准**：
  - `validateBackendSpec` 零错误、`backendAdmission` 返回 `compatible`（非 `compatible_degraded` / `waiting_authorization` / `rejected`）。
  - 在本地 `dsh-TUI` 临时 profile 中安装本包后，重启可在 kernel picker 中看到 `Hermes` 行并正确展示 `detect()` 状态；未选中时不触发模块 import。

### Phase 2 — Core Chat Loop（MVP）
- **任务**：
  1. 实现 `src/hermes/attach.ts`（解析 `hermes gateway attach --json --start|--recover`，脱敏日志）。
  2. 实现 `src/hermes/ws-client.ts`、`src/hermes/pool.ts`、`src/hermes/replay.ts`（单次 ticket 建连、JSON-RPC 2.0 双向调度、心跳、指数退避重连、`session.events.since` 补洞与 `epoch`/`truncated` 重快照、`closeHermesGateway` 幂等清理）。
  3. 实现 `src/session/event-translator.ts`（文本流、reasoning/thinking、工具调用/进度/结果、turn/step/status、`wake` 节奏控制）。
  4. 实现 `src/session/permissions.ts`（桥接 `approval` ServerRequest、`approval.respond`、`approval.pending` 恢复、`approval.cancelled` 自动撤回）。
  5. 实现 `src/session/session.ts`（`session.create`/`resume`、`submit` 4 种 placement、`cancel` + 诚实 `CancelReceipt`、`dispose` 不调 `session.close`）。
  6. 同步在 `dsh-plugin.json` 中启用 `capabilities: ["permissions"]`。
- **验收标准**：
  - 离线 Mock WS 单测覆盖：正常流式对话、工具调用与审批（once/session/always/deny）、并发 `approval.cancelled`、4 种 placement、cancel receipt（空队列 `confirmed` vs 非空 `unknown`）、断线重连 + `session.events.since` 补洞与重快照。
  - 在 `dsh-TUI` 中选中 Hermes 后能完成多轮流式对话、触发危险命令审批弹窗并正常响应、按中断键停止生成、退出无残留句柄。

### Phase 3 — 历史、离线目录与 Hermes 原生能力对齐
- **任务**：
  1. **离线目录与启动记忆**：实现 `src/catalog/catalog.ts`（懒连共享 gateway、`projects.for_cwd` + `projects.project_sessions` 过滤当前 `cwd`、`allProjects` 走 `session.list`、`session.history` 预览、`session.title` 重命名、`session.archive` + `deleteAction: 'archive'`）和 `src/prefs.ts`（`host.dataDir` 持久化 + 缺失降级内存）。
  2. **历史回放与分页**：实现 `src/session/history-translator.ts` 与 `transcript` 能力（基于 `session.history` 转换为 `AgentEvent[]` 并做本地窗口分页）。
  3. **Clarify 提问**：实现 `src/session/questions.ts`（映射 `clarify` ServerRequest → `QuestionRequestView`，支持单题回答、多题 `clarify.lock` 与 `cancel`）。
  4. **模型与推理强度**：实现 `models`（`model.options` + 会话切换）与 `effort`（`reasoning_effort`）。
  5. **斜杠命令透传**：实现 `commands`（`commands.catalog` 过滤冲突项 + `command.dispatch`/`slash.exec` 执行并输出 `command-output`）。
  6. **会话增强能力**：接入 `compact`（`session.compress`）、`fork`（`session.branch`）、`rename`（`session.title`）、`sideQuery`（`prompt.btw` + `btw.complete`）。
  7. **子代理、上下文、MCP、图片与诊断**：接入 `subagents`（`subagent.list`/`interrupt`/`tail`，不伪造 `history`）、`context`（`session.usage` + `session.context_breakdown`）、`mcp`（`mcp.servers.status`）、`images`（`image.attach_bytes`）、`diagnostics`（`/doctor` 诊断行）。
  8. 更新 `dsh-plugin.json` 的 `capabilities` 为完整 15 项列表，验证运行时返回键集严格为声明子集。
- **验收标准**：
  - 所有 15 项已声明 capability 均具备对应离线单测且全部通过。
  - `--resume` 严格绑定 `hermes`（会话缺失或 Hermes 不可用时非零失败，绝不静默切换后端或新建会话）。
  - `/model`、`/compact`、`/btw`、图片粘贴、Hermes 专属斜杠命令、多题 `clarify`、`/doctor` 均可在真实 `dsh-TUI` 中端到端工作。

### Phase 4 — 三层验证与发布收敛
- **Layer 1：离线单测套件（`bun test`）**
  - 覆盖所有模块与异常路径（ticket 过期/拒绝、gateway 重启 `epoch` 变化、64-session replay 截断、`approval.cancelled` 竞态、`host.dataDir` 缺失、`closeHermesGateway` 重复调用、`--resume` 失败语义）。
- **Layer 2：宿主契约与准入门禁（`bun run verify:admission`）**
  - 在 `DSH_TUI_DIR` 上运行 `validateBackendSpec`、`backendAdmission`、`verify-backend-assembly` 与 capability 子集一致性检查。
  - 校验 Node ≥ 24.9.0 直接导入 `dist/backend.js` 零外部依赖、零 import-time 副作用。
- **Layer 3：真实 TTY 端到端冒烟（对着本机真实 Hermes Gateway）**
  - [ ] 安装 bundle → 重启 `dsh-TUI` → kernel picker 显示 `Hermes` 且状态准确
  - [ ] 新建会话 → 流式文本 + thinking + 工具调用正常渲染
  - [ ] 触发危险命令审批（`once`/`deny`）与 `clarify` 表单交互
  - [ ] Turn 进行中发送 `steer` / `followup` 与中断取消
  - [ ] 执行 `/model`、`/compact`、`/btw`、粘贴图片、查看 `/doctor` 与 MCP 状态
  - [ ] 退出后以 `--resume` 恢复同一 Hermes 会话，验证历史回放完整
  - [ ] 模拟 gateway 重启，验证自动 `--recover` 换票重连与状态恢复
  - [ ] 正常退出 `dsh-TUI`，验证 `closeHermesGateway` 清理完所有连接、进程干净退出无残留句柄，且共享 Hermes 会话仍可被 `hermes` 原生端继续查看

---

## 6. 关键风险与缓解

| 风险 | 影响 | 缓解策略 |
| --- | --- | --- |
| Bun 构建产物混入 Bun 专有 API | 在 Node ≥ 24.9.0 宿主中运行时报 `ReferenceError: Bun is not defined` | `scripts/build.ts` 显式 `--target=node --format=esm` + 产物静态扫描 + 在 Node 下执行导入与核心路径冒烟 |
| 共享 Gateway 多客户端审批竞态 | 另一端已处理审批后，`dsh-TUI` 仍悬挂僵尸审批框 | 监听 `approval.cancelled` 即刻撤回本地 pending，并在重连后用 `approval.pending` 对账 |
| Replay Ring 截断（上限 64 会话） | 断线期间事件丢失导致 UI 卡在 `running` | 检测 `session.events.since` 的 `truncated: true` 或 `epoch` 变更，强制降级为 `session.resume` 全量快照重同步 |
| `SessionListRow` 无 `cwd` 字段 | 会话浏览器无法按当前目录过滤 | 优先调用 `projects.for_cwd` + `projects.project_sessions` 获取项目内会话，无对应项目时回退 `session.list` 并在注释中标明行为 |
| `hermes-gateway-v1` / `tui.dsh/v1alpha1` 演进漂移 | 升级后字段不匹配导致崩溃 | 所有 wire 编解码集中在 `src/hermes/` 与 `src/session/*-translator.ts`；未知事件字段安全忽略并记 `host.debug` |
| 单次 Ticket 泄漏到日志 | 暴露本地 Gateway 认证凭据 | `attach.ts` 禁止打印 stdout 原文与 `protocols` 数组；所有调试日志统一脱敏 |
