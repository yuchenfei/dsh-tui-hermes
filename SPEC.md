# dsh-tui-hermes 技术规格说明书（SPEC）

> 本文档为 `dsh-tui-hermes` 的现态（As-Built）规格与契约真源，面向人类开发者与编码 Agent。
> 外部协议精确 schema 以本地 `~/.hermes/hermes-agent/apps/shared/src/gateway-contract.openrpc.json`、`tui_gateway/contracts/` 及 `${DSH_TUI_DIR:-../dsh-TUI}` 源码为准。

---

## 1. 目标与架构选型

**目标**：以零核心改动的外部 `dsh-TUI` 后端插件（Seam XIV，`tui.dsh/v1alpha1#Backend`）形式驱动本地 **Hermes Agent**，使其可作为 `/kernel` 选择器中的一等后端运行并共享会话。

**选定传输协议：`hermes-gateway-v1`（共享 WebSocket JSON-RPC 2.0）**

- **为何不选 `hermes acp`**：`hermes-gateway-v1` 是 Hermes 原生 TUI 与桌面端使用的协议，完整保留原生工具集（含 cron/messaging）、斜杠命令目录与分发（`commands.catalog` / `command.dispatch` / `slash.exec`）、`clarify` 交互表单、`session.steer`、`prompt.btw`、`subagent.*`、`session.transcript` / `session.history`、`model.options`、`mcp.servers.status`、`session.stats` / `session.context_breakdown`、`image.attach_bytes` 及多客户端共享附着。
- **版本边界**：
  - **v0.1（当前）**：15 项核心与 Hermes 原生能力、Canonical + Legacy 双模协议适配、离线目录、历史压缩节点回放与结构化工具卡片。
  - **v0.2（规划）**：`rewind`（`rollback.list` / `rollback.restore` / `session.undo`，涉及工作区文件改写，单独作为里程碑验证）。

---

## 2. 打包与宿主准入契约（Seam XIV）

| 契约项 | 要求与当前实现 |
| --- | --- |
| **包形态** | ESM 包（`"type": "module"`），`exports["."]` 指向 `./dist/backend.js`，`dsh.bundle.patch` 指向 `./cordis.patch.yml`（`[]`）。`package.json` 保留零运行时 `dependencies`。 |
| **运行时与构建** | 使用 Bun 管理依赖、单测与打包（`bun build --target=node --format=esm`）；运行时严格面向 **Node ≥ 24.9.0**，仅允许 `node:*` 标准模块与 `globalThis.WebSocket`，禁止任何 `Bun.*` API。 |
| **Manifest (`dsh-plugin.json`)** | 插件 ID：`dev.yuchenfei.dsh-tui-hermes`；后端 `spec.id`：`"hermes"`；`label`：`{ "text": "Hermes" }`；`shortLabel`：`"Hermes"`；`unloadExport`：`"closeHermesGateway"`；`confirmation.policy`：`"confirm"`；`grants`：`[]`；省略 `install`（依赖本机已安装的 `hermes` CLI）。 |
| **入口导出 (`src/index.ts`)** | 命名导出 `backend`（`AgentBackend`）、`closeHermesGateway`（异步幂等 teardown），以及默认导出空 Cordis bundle 函数。**严禁在模块 import 时产生任何副作用**（不启进程、不建连、不写盘）。 |
| **Manifest 能力一致性** | `dsh-plugin.json` 中 `spec.capabilities` 必须始终是运行时 `AgentSession.capabilities` 返回键集的超集，且全部属于 `dsh-TUI` 的 `BACKEND_CAPABILITY_NAMES`。 |
| **`--resume` 严格绑定** | `open({ kind: 'resume', sessionId })` 必须明确失败报错（CLI 非零退出），严禁静默降级为新建会话或切换后端。 |
| **宿主存储隔离** | `launch.sessionPrefs(host)` 仅允许写入 `host.dataDir`；当 `host.dataDir` 缺失时自动降级为内存状态，不猜测外部路径。 |
| **共享会话隔离** | `session.create` / `session.resume` 必须传 `cwd` + `cwd_explicit: true` 与 `close_on_disconnect: false`；`dispose()` 仅在本地清理或发送 `session.detach`，**绝不调用 `session.close`**。 |

---

## 3. 仓库与模块结构

```text
dsh-tui-hermes/
├── README.md                         # 对外安装、使用与验证入口
├── AGENTS.md                         # Agent 硬不变量、常用命令与交接规程
├── SPEC.md                           # 本文档（技术规格与现态契约）
├── package.json                      # 包配置、脚本（typecheck/build/test/verify:admission/check）
├── tsconfig.json                     # src/ 严格 Node TS 类型检查（noEmit）
├── tsconfig.scripts.json             # scripts/ 与 tests/ 的 TS 类型检查（noEmit）
├── dsh-plugin.json                   # Seam XIV Backend 清单
├── cordis.patch.yml                  # 空数组 []，使包可作为 dsh.profile.bundles 图层加载
├── dist/                             # gitignore 产物：bun build 输出的纯 Node ESM bundle
├── scripts/
│   ├── build.ts                      # 打包 dist/backend.js 并静态扫描禁用 Bun.* 与非 node:* 外部导入
│   └── verify-admission.ts           # 基于 DSH_TUI_DIR 执行 manifest/admission/Cordis 装配门禁
├── docs/
│   ├── progress.md                   # 当前热状态、待验证清单与 Next Action
│   ├── progress-archive.md           # Phase 0–4 逐项验收记录与历史 Session 日志
│   └── plans/
│       └── v0.1-bootstrap.md         # v0.1 Phase 0–4 实施计划（已归档）
├── src/
│   ├── index.ts                      # 零副作用入口（backend, closeHermesGateway, default no-op）
│   ├── backend.ts                    # AgentBackend 装配（detect / open / catalog / launch）
│   ├── detect.ts                     # 永不抛错的 CLI 探测（which + 常见路径回退 + --version）
│   ├── prefs.ts                      # BackendSessionPrefs（host.dataDir 持久化 + 内存降级）
│   ├── contracts/
│   │   └── dsh-tui.ts                # 从 dsh-TUI 提取的公开契约类型（零 @deepseek-ai/* 依赖）
│   ├── hermes/
│   │   ├── attach.ts                 # hermes gateway attach --json [--start|--recover] 与凭证脱敏
│   │   ├── rpc-types.ts              # Canonical 与 Legacy 协议帧、RPC 参数/响应与事件类型
│   │   ├── ws-client.ts              # JSON-RPC 2.0 双向 WS 客户端、握手、gateway.ping 心跳、退避重连
│   │   ├── pool.ts                   # 进程级共享 GatewayClient 连接池与 closeHermesGateway 清理
│   │   └── replay.ts                 # 每会话 seq/epoch 追踪、session.events.since 补洞与重快照判定
│   ├── session/
│   │   ├── session.ts                # AgentSession 状态机、submit 4 种 placement、cancel、事件暂存、dispose
│   │   ├── client-env.ts             # session.create client_env 白名单采集、密钥过滤与 config.yaml passthrough 解析
│   │   ├── event-translator.ts       # Hermes 实时事件 → dsh-TUI AgentEvent[] 与 wake 节奏
│   │   ├── history-translator.ts     # session.resume / session.history / session.transcript 回放与压缩节点拼接
│   │   ├── tool-presentation.ts      # 内置工具、WebFetch/Terminal/Patch/Delegate 等结构化展示卡片
│   │   ├── permissions.ts            # Canonical approval.request 与 Legacy approval ServerRequest 桥接
│   │   ├── questions.ts              # Canonical clarify.request 与 Legacy clarify / clarify.lock 桥接
│   │   └── capabilities.ts           # 12 项交互型 SessionCapabilities 实现与斜杠命令分发
│   └── catalog/
│       └── catalog.ts                # SessionCatalog（项目/全量列表、预览、session.mutate 重命名与归档）
└── tests/
    ├── helpers/mock-gateway.ts       # 内存 Mock WebSocket Gateway
    ├── detect.test.ts                # detect() 路径回退与异常隔离单测
    ├── prefs.test.ts                 # prefs 持久化与内存降级单测
    ├── smoke.test.ts                 # 入口零副作用与装配冒烟单测
    ├── hermes/                       # attach、ws-client、pool、replay 单测
    ├── session/                      # session、event/history translator、tool-presentation、permissions、questions、capabilities 单测
    └── catalog/                      # SessionCatalog 过滤、分页、预览、mutate/archive 单测
```

---

## 4. 27 项 Capability 矩阵

`AgentSession.capabilities` 与 `dsh-plugin.json` 在 v0.1 对齐以下 15 项能力（外加 1 项 v0.2 规划与 11 项故意缺省项）：

| # | Capability | 状态 | Hermes 协议映射（Canonical / Legacy） | 说明 |
| --- | --- | --- | --- | --- |
| 1 | `permissions` | **v0.1** | Canonical：`approval.request` / `approval.respond` / `approval.settled` / `approval.pending`；Legacy：ServerRequest `approval` / `approval.cancelled` | 四档映射：`once`→`allow-once`，`session`/`always`→`allow-always`，`deny`→`reject`；`dispose()` 仅本地撤回 |
| 2 | `questions` | **v0.1** | Canonical：`clarify.request` / `clarify.respond` / `clarify.settled`；Legacy：ServerRequest `clarify` + `clarify.lock` + `request.cancel` | 支持单题直接响应、多题 `clarify.lock`（含 `null` 跳过）与 cancel |
| 3 | `models` | **v0.1** | `model.options` + `session.mutate('model')` / `config.set('model')` | 展开 `providers`，切换后发射 `model.changed` |
| 4 | `effort` | **v0.1** | `session.create(reasoning_effort)` + `session.mutate('reasoning')` / `config.set('reasoning')` | 暴露支持档位（支持中英本地化），发射 `effort.changed` |
| 5 | `compact` | **v0.1** | `session.mutate('compress')` / `session.compress` | 发射 `compaction.start` / `compaction.end`，处理 `noop` / `refused_would_grow` / `aborted` 并同步 `context.usage` |
| 6 | `fork` | **v0.1** | `session.mutate('branch')` / `session.branch` | 支持按锚点分叉，返回新 `AgentSessionRef` |
| 7 | `subagents` | **v0.1** | `subagent.list` / `subagent.interrupt` / `subagent.tail` + `subagent.*` 事件 | 断连重连后 `hydrateSubagents` 回收终态；不伪造结构化 `subagents.history` |
| 8 | `transcript` | **v0.1** | `session.resume` 快照 + `session.transcript`（分页） / `session.history` | 客户端提供 `record()` / `hasOlder()` / `older()` 窗口分页与历史压缩节点拼接 |
| 9 | `mcp` | **v0.1** | `mcp.servers.status({})` | 只读展示各 Server 状态（不传不透明 `profile_id`，由认证连接自动绑定当前 profile） |
| 10 | `sideQuery` | **v0.1** | `prompt.btw` + 事件 `btw.complete` | 关联 `task_id`（含早到缓冲）并支持 `AbortSignal`，不污染主 transcript |
| 11 | `rename` | **v0.1** | `session.mutate('rename')` / `session.title` | 持久化并广播 `session.title{ source: 'user' }` |
| 12 | `images` | **v0.1** | `image.attach_bytes` + `prompt.submit` 附件 | 声明 `ImageLimitsView`，提交前按序上传 |
| 13 | `commands` | **v0.1** | `commands.catalog` + `command.dispatch` / `slash.exec` + `skills.changed` | 过滤与 `dsh-TUI` 本地冲突的 68 项命令；`send`/`skill` 改写文本或直接回显 `command-output` |
| 14 | `context` | **v0.1** | `session.stats` / `session.usage` + `session.context_breakdown` | `summary` 走 stats/usage，`full` 叠加 breakdown |
| 15 | `diagnostics` | **v0.1** | `detect()` 缓存 + WS 连接池状态 | 为 `/doctor` 提供 Hermes 版本、profile、endpoint、epoch 与重连次数（中英本地化） |
| 16 | `rewind` | **v0.2** | `rollback.list` / `rollback.restore` / `session.undo` | 涉及工作区文件回滚，延后至 v0.2 单独验证 |
| 17–27 | `pendingRetraction`, `modes`, `channels`, `init`, `tasks`, `color`, `account`, `auth`, `workingActivity`, `goals`, `native` | **不声明** | — | `native` 仅返回 `{}`；其余缺省由宿主优雅降级 |

---

## 5. 核心协议与运行时状态机

### 5.1 Gateway 建连、握手与重连补洞

1. **Ticket 获取（[src/hermes/attach.ts](file:///Users/yuchenfei/Projects/dsh-tui-hermes/src/hermes/attach.ts)）**：
   - 首次连接执行 `hermes gateway attach --json --start`；断线重连执行 `--recover`；`probeVersion: false` 跳过建连时的额外 `--version` 检查。
   - 失败时分级为可恢复与不可恢复错误（如 CLI 未安装、配置损坏时停止指数退避）。
   - **安全不变量**：`ticket`、`protocols` 与 `attach --json` 原始 stdout **绝不**写入任何日志、错误消息或 `host.debug`/`host.warn`。
2. **WS 握手与心跳（[src/hermes/ws-client.ts](file:///Users/yuchenfei/Projects/dsh-tui-hermes/src/hermes/ws-client.ts)）**：
   - 使用 `new globalThis.WebSocket(url, protocols)` 建连；建连后先调用 `runtime.describe` 识别 Canonical 能力（`-32601` 降级 Legacy），随后发送 `client.capabilities({ server_requests: true })` 声明支持接收服务端请求（兼容 `-32601`）。
   - 每 15s 发送 `gateway.ping`（45s 死连接超时）；断线后按指数退避重连并重新 `--recover` 换取新 ticket。
3. **补洞与重快照（[src/hermes/replay.ts](file:///Users/yuchenfei/Projects/dsh-tui-hermes/src/hermes/replay.ts)）**：
   - 按会话维护 `lastSeenSeq` 与 `epoch`；重连后调用 `session.events.since` 补齐缺失事件，期间暂存实时到达的事件防止乱序漏帧。
   - 若遇到 `truncated: true`、`epoch` 变化、`session.replay_gap` 或挂起 `clarify` 需对齐，回退调用 `session.resume` 拉取全量快照并同步 pending 请求与子代理状态。
4. **连接池清理（[src/hermes/pool.ts](file:///Users/yuchenfei/Projects/dsh-tui-hermes/src/hermes/pool.ts)）**：
   - `catalog` 与所有活动 `session` 复用同一连接池；`closeHermesGateway()` 为幂等异步清理，仅关闭本客户端 WS 连接与定时器。

### 5.2 会话生命周期、`submit` 排序与事件翻译

1. **打开与释放（[src/session/session.ts](file:///Users/yuchenfei/Projects/dsh-tui-hermes/src/session/session.ts)）**：
   - `open` 支持 `create`（`session.create`）与 `resume`（`session.resume`）；在 `client.isCanonical` 下，历史恢复会分页读取 `session.transcript`（上限 40 页）并按锚点把历史压缩节点插回快照时间线，同时保留 `snapshot.messages` 中的工具输出。
   - 仅当 Canonical 网关在创建契约中声明 `client_env` 时，才随 `session.create` 发送该字段。`session.resume` 沿用创建时冻结的策略。`terminal.client_env_passthrough` 只读取用户的 `config.yaml`，不合并托管配置、不展开 `${VAR}`、不回退到备份。配置目录和 profile 按 `resolveHermesHome` 解析。
   - Canonical 写操作通过 `session.mutate` 携带 `expected_revision` / `expected_generation` 并自动处理 fence 冲突重试。
   - `dispose()` 撤销本地监听器与挂起的审批/提问，Canonical 下尽最大努力发送 `session.detach`（不传 `end_reason`），**绝不调用 `session.close`**。
2. **输入提交（4 种 Placement）与事件暂存**：
   - 在 `submit()` 入口统一归一化 `clientMessageId`。非 `'steer'` 路径先经 `tryDispatchSlashCommand` 检查是否为非冲突 Hermes 原生斜杠命令。
   - `'turn'` / `'followup'` 走 `prompt.submit`（后者设 `queued: true`）；`'steer'` 走 `session.steer`（`delivered === false` 返回 `{ accepted: false, dropped: true }`）；`'now'` 先 `session.interrupt` 再 `prompt.submit`。
   - **提交期事件暂存**：在 `prompt.submit` / `session.steer` RPC 往返期间暂存同批到达的会话事件（受 RPC 超时约束，异常在 `finally` 中安全释放），待本地输入登记后再按原序回放，确保首轮提问与 `followup` 不会滞留或乱序。
   - `cancel('interrupt')` 调用 `session.interrupt` 后按本地 `trackedQueue` 诚实返回 `CancelReceipt`（`confirmed` / `unknown` / `failed`）。
3. **事件与工具卡片映射**：
   - [src/session/event-translator.ts](file:///Users/yuchenfei/Projects/dsh-tui-hermes/src/session/event-translator.ts)：将流式文本（含 `response_reused` 去重）、`reasoning`、`thinking.delta`、`tool.*`、`status.update`（含自动压缩 `compacting` / `compacted` 状态转换与回合结束清理）、`session.info`、`session.usage` 等转为 `AgentEvent` 并控制 `wake`（`'sync'` / `'frame'` / `'none'`）。
   - [src/session/tool-presentation.ts](file:///Users/yuchenfei/Projects/dsh-tui-hermes/src/session/tool-presentation.ts)：为 `read_file`、`terminal`、`execute_code`、`search_files`、`patch`、`write_file`、`web_search`、`web_extract`（含 `<untrusted_tool_result>` 包装与逐页结构化错误）、`skill_*`、`memory`、`delegate_task`、`mcp__*` 生成统一卡片，实时流与历史回放共用同一渲染路径。

### 5.3 离线目录（[src/catalog/catalog.ts](file:///Users/yuchenfei/Projects/dsh-tui-hermes/src/catalog/catalog.ts)）

- `list(scope)`：按 `scope.cwd` 优先查询 `projects.for_cwd` + `projects.project_sessions`，失败或无匹配项目时回退 `session.list`（Canonical 分页，含 cursor 环路保护）；`allProjects: true` 返回全量。
- `preview(id)`：优先分页拉取 `session.transcript`（`-32601` 回退 `session.history`），过滤 `hidden`、压缩行及内部合成通知。
- `rename` / `delete`：声明 `deleteAction: 'archive'`，Canonical 走 `session.mutate('rename' | 'archive')`（含 fence 重试），Legacy 走 `session.title` / `session.archive`。

---

## 6. 关键风险与防护策略

| 风险 | 防护机制 |
| --- | --- |
| 产物混入 Bun 专有 API | `scripts/build.ts` 以 `--target=node --format=esm` 构建并扫描禁用 `Bun.` 与非 `node:*` 裸导入；`verify-admission.ts` 在 Node ≥ 24.9.0 下实测无副作用导入 |
| 共享 Gateway 多客户端审批/提问竞态 | 监听 `approval.cancelled` / `approval.settled` / `clarify.settled` / `request.cancel` 同步撤回；重连后通过 `approval.pending` 与 `session.resume` 对账 |
| Replay Ring 截断（上限 64 会话） | 检出 `truncated: true`、`epoch` 变化或 `session.replay_gap` 时强制全量 `session.resume` 重同步 |
| Ticket 凭证泄露 | `attach.ts` 与 `ws-client.ts` 严格脱敏，永不输出 `ticket`、`protocols` 与原始 attach JSON |
| 外部协议演进漂移 | 所有 wire 编解码隔离在 `src/hermes/`、`src/session/*-translator.ts` 与 `src/catalog/`；未知事件安全忽略 |
