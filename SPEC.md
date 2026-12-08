# dsh-tui-hermes 技术规格说明书（SPEC）

> 本文档为 `dsh-tui-hermes` 的现态（As-Built）规格与契约真源，面向人类开发者与编码 Agent。
> 外部协议精确 schema 以本地 `~/.hermes/hermes-agent/apps/shared/src/gateway-contract.openrpc.json`、`tui_gateway/contracts/` 及 `${DSH_TUI_DIR:-../dsh-TUI}` 源码为准。

---

## 1. 目标与架构选型

**目标**：以零核心改动的外部 `dsh-TUI` 后端插件（Seam XIV，`tui.dsh/v1alpha1#Backend`）形式驱动本地 **Hermes Agent**，使其可作为 `/kernel` 选择器中的一等后端运行并共享会话。

**选定传输协议：`hermes-gateway-v1`（共享 WebSocket JSON-RPC 2.0）**

- **为何不选 `hermes acp`**：`hermes-gateway-v1` 是 Hermes 原生 TUI 与桌面端使用的协议，完整保留原生工具集（含 cron/messaging）、斜杠命令目录与分发（`commands.catalog` / `command.dispatch` / `slash.exec`）、`clarify` 交互表单、`session.steer`、`prompt.btw`、`subagent.*`、`session.transcript` / `session.history`、`model.options`、`mcp.servers.status`、`session.stats` / `session.context_breakdown`、`image.attach_bytes` 及多客户端共享附着。
- **版本边界**：
  - **v0.1–v0.2**：15 项核心与 Hermes 原生能力、Canonical + Legacy 双模协议适配、离线目录、历史压缩节点回放、结构化工具卡片、`todo.write` 与子代理 `history` / 子通道工具对齐。
  - **v0.3（当前）**：新增 `rewind` 对话回退能力（`session.mutate('branch')` / `session.branch` 在目标消息前非破坏性分叉；目录级文件快照回滚引导使用 Hermes 原生 `/rollback`）。

---

## 2. 27 项 Capability 矩阵

`AgentSession.capabilities` 与 `dsh-plugin.json` 当前对齐以下 16 项能力（外加 11 项故意缺省项）：

| # | Capability | 状态 | Hermes 协议映射（Canonical / Legacy） | 说明 |
| --- | --- | --- | --- | --- |
| 1 | `permissions` | **v0.1** | Canonical：`approval.request` / `approval.respond` / `approval.settled` / `approval.pending`；Legacy：ServerRequest `approval` / `approval.cancelled` | 四档映射：`once`→`allow-once`，`session`/`always`→`allow-always`，`deny`→`reject`；`dispose()` 仅本地撤回 |
| 2 | `questions` | **v0.1** | Canonical：`clarify.request` / `clarify.respond` / `clarify.settled`；Legacy：ServerRequest `clarify` + `clarify.lock` + `request.cancel` | 支持单题直接响应、多题 `clarify.lock`（含 `null` 跳过）与 cancel |
| 3 | `models` | **v0.1** | `model.options` + `session.mutate('model')` / `config.set('model')` | 展开 `providers`，切换后发射 `model.changed` |
| 4 | `effort` | **v0.1** | `session.create(reasoning_effort)` + `session.mutate('reasoning')` / `config.set('reasoning')` | 暴露支持档位（支持中英本地化），发射 `effort.changed` |
| 5 | `compact` | **v0.1** | `session.mutate('compress')` / `session.compress` | 发射 `compaction.start` / `compaction.end`，处理 `noop` / `refused_would_grow` / `aborted` 并同步 `context.usage` |
| 6 | `fork` | **v0.1** | `session.mutate('branch')` / `session.branch` | 支持按锚点分叉，返回新 `AgentSessionRef` |
| 7 | `subagents` | **v0.1** | `subagent.list` / `subagent.interrupt` / `session.transcript(subagent_id)` + `subagent.*` 事件 | Canonical 暴露 `subagents.history`（游标分页读取子代理持久会话）；每子代理独立 `parentCallId` 通道发射子 lane `tool.call`/`tool.result`；过滤 `subagent.thinking` spinner 文本；支持 `messaging: 'parent-mediated'`（`delegate_task`）与 `delegations` 失败记录补录 |
| 8 | `transcript` | **v0.1** | `session.resume` 快照 + `session.transcript`（分页） / `session.history` | 客户端提供 `record()` / `hasOlder()` / `older()` 窗口分页与历史压缩节点拼接 |
| 9 | `mcp` | **v0.1** | `mcp.servers.status({})` | 只读展示各 Server 状态（不传不透明 `profile_id`，由认证连接自动绑定当前 profile） |
| 10 | `sideQuery` | **v0.1** | `prompt.btw` + 事件 `btw.complete` | 关联 `task_id`（含早到缓冲）并支持 `AbortSignal`，不污染主 transcript |
| 11 | `rename` | **v0.1** | `session.mutate('rename')` / `session.title` | 持久化并广播 `session.title{ source: 'user' }` |
| 12 | `images` | **v0.1** | `image.attach_bytes` + `prompt.submit` 附件 | 声明 `ImageLimitsView`，提交前按序上传 |
| 13 | `commands` | **v0.1** | `commands.catalog` + `command.dispatch` / `slash.exec` + `skills.changed` | 过滤与 `dsh-TUI` 本地冲突的 68 项命令；`send`/`skill` 改写文本或直接回显 `command-output` |
| 14 | `context` | **v0.1** | `session.stats` / `session.usage` + `session.context_breakdown` | `summary` 走 stats/usage，`full` 叠加 breakdown |
| 15 | `diagnostics` | **v0.1** | `detect()` 缓存 + WS 连接池状态 | 为 `/doctor` 提供 Hermes 版本、profile、endpoint、epoch 与重连次数（中英本地化） |
| 16 | `rewind` | **v0.3** | `session.transcript` / `session.history` + `session.mutate('branch')` / `session.branch` | 省略 `preview`，`conversation` 模式在所选用户消息前非破坏性分叉（支持历史与实时/排队消息，含首条消息、中断工具轮、压缩/重快照与 Legacy 计数校验）；`files` / `both` 返回本地化拒绝并引导使用 `/rollback` |
| 17–27 | `pendingRetraction`, `modes`, `channels`, `init`, `tasks`, `color`, `account`, `auth`, `workingActivity`, `goals`, `native` | **不声明** | — | `native` 仅返回 `{}`；其余缺省由宿主优雅降级 |

---

## 3. 工具卡片与非 Capability 事件对齐

除 27 项顶层 Capability 外，`dsh-TUI` 通过 `ToolPresentation`（6 种结果卡：`terminal` / `diff` / `read` / `search` / `files` / `generic`，3 种抑制卡：`question` / `subagent` / `todo`）与非 Capability 事件提供富展示：

| 展示面 / 工具 | 当前状态 | 映射与缺口 |
| --- | --- | --- |
| `terminal` / `execute_code` | **已支持** | 调用与结果均走 `terminal` 卡片；运行中实时流式 `tool.output` 暂未接入 |
| `read_file` / `search_files` / `patch` / `write_file` | **已支持** | 对应 `read` / `search` / `diff` 卡片 |
| `web_search` / `web_extract` / `skill_view` / `skills_list` | **已支持** | `generic` 结构化文本卡片（含 `<untrusted_tool_result>` 解包与逐页错误） |
| `delegate_task`（`spawn`） | **已支持** | 调用侧返回 `{ card: 'subagent' }` 抑制卡，交由子代理视图承载 |
| `skill_manage` / `memory` / `delegate_task`（非 `spawn`） | **已支持** | 含批量/单操作标题与可读结果/审批暂存/错误格式化，不回退原始 JSON |
| `todo_list` → `todo.write` | **已支持** | 调用返回 `{ card: 'todo' }` 抑制卡；实时（`todo.updated` 与 `tool.complete` 回退）与历史回放均发射 `todo.write`（过滤 `cancelled`，空列表清空面板） |
| `delegate_task(steer)` → `agent.message` | **已支持** | 实时流与历史回放均将父→子引导映射为 `agent.message`（`issued` → `queued` / `delivered` / `refused`） |
| 其余工具（`cronjob_manage`、`process_manage`、`session_search`、`browser_*`、`mcp__*`） | **通用兜底** | `generic` 标题 + 原始文本/JSON 输出 |

---

## 4. 核心协议与运行时约定

### 4.1 Gateway 建连、握手与重连补洞

- **Ticket 获取（[src/hermes/attach.ts](src/hermes/attach.ts)）**：首连用 `hermes gateway attach --json --start`，断线重连用 `--recover`；按可恢复/不可恢复错误分级（CLI 缺失或配置损坏时停止指数退避）。`ticket`、`protocols` 与原始 attach JSON 严格脱敏，不得出现在日志、错误或诊断信息中。
- **WS 握手与心跳（[src/hermes/ws-client.ts](src/hermes/ws-client.ts)）**：建连后以 `runtime.describe` 协商 Canonical 能力（`-32601` 降级 Legacy），再声明 `client.capabilities({ server_requests: true })`；每 15s `gateway.ping`（45s 死连接超时），断线后指数退避并通过 `--recover` 换取新 ticket。
- **补洞与重快照（[src/hermes/replay.ts](src/hermes/replay.ts)）**：按会话追踪 `lastSeenSeq` 与 `epoch`；重连后走 `session.events.since` 补齐缺失事件（期间暂存实时帧防乱序）。遇到 `truncated: true`（Replay Ring 上限 64 会话）、`epoch` 变化、`session.replay_gap` 或挂起 `clarify` 需对齐时，回退全量 `session.resume` 并对账 `approval.pending` 与子代理状态。
- **连接池清理（[src/hermes/pool.ts](src/hermes/pool.ts)）**：`catalog` 与所有活动 `session` 复用同一连接池；`closeHermesGateway()` 幂等关闭本客户端 WS 连接与定时器。

### 4.2 会话生命周期、`submit` 排序与事件翻译

- **创建、恢复与释放（[src/session/session.ts](src/session/session.ts)）**：
  - `session.create` / `session.resume` 始终传 `cwd` + `cwd_explicit: true`；`close_on_disconnect: false` 仅在 Legacy 网关或 Canonical 网关 `session_create.parameters` 显式声明时发送（Canonical 网关默认跨断连保活且会拒绝未声明的 `close_on_disconnect`）。
  - 仅当 Canonical 网关在创建契约中声明 `client_env` 时，才随 `session.create` 发送该字段；`session.resume` 沿用创建时冻结的策略。`terminal.client_env_passthrough` 只读用户 `config.yaml`，不合并托管配置、不展开 `${VAR}`、不回退到备份，配置目录与 profile 按 `resolveHermesHome` 解析。
  - Canonical 下历史恢复分页读取 `session.transcript`（上限 40 页）并按锚点将历史压缩节点插回快照时间线，同时保留 `snapshot.messages` 中的工具输出。
  - Canonical 写操作通过 `session.mutate` 携带 `expected_revision` / `expected_generation` 并自动处理 fence 冲突重试。
  - `dispose()` 撤回本地监听器与挂起审批/提问，Canonical 下尽最大努力发 `session.detach`（不传 `end_reason`），保持远端共享会话存活。
- **输入提交与事件暂存**：
  - 非 `'steer'` 路径先经 `tryDispatchSlashCommand` 拦截非冲突 Hermes 原生斜杠命令；`'turn'` / `'followup'` 走 `prompt.submit`（后者 `queued: true`），`'steer'` 走 `session.steer`（`delivered === false` 返回 `{ accepted: false, dropped: true }`），`'now'` 先 `session.interrupt` 再 `prompt.submit`。
  - `prompt.submit` / `session.steer` RPC 往返期间暂存同批到达的会话事件（异常在 `finally` 安全释放），待本地输入登记后按原序回放，防止首轮提问与 `followup` 乱序或滞留。
- **事件、工具卡片与目录**：
  - 实时流（[src/session/event-translator.ts](src/session/event-translator.ts)）与历史回放共用 [src/session/tool-presentation.ts](src/session/tool-presentation.ts) 渲染路径，含 `<untrusted_tool_result>` 包装与逐页结构化错误；未知 wire 事件安全忽略。
  - 离线目录（[src/catalog/catalog.ts](src/catalog/catalog.ts)）按 `scope.cwd` 优先查 `projects.for_cwd` + `projects.project_sessions`，失败或无匹配回退 `session.list`（含 cursor 环路保护）；`deleteAction: 'archive'`。
