# dsh-ria 设计分析报告与 MIR 借鉴评估

> **参考仓库**：`https://github.com/gekailin/dsh-ria`
> **配套技术细节**：见 [dsh-ria-tech-report.md](./dsh-ria-tech-report.md)

---

## 1. 核心设计思想

`dsh-ria` 本质上解决了一个多 Agent 时代最容易做歪的问题：**如何让一个常驻 AI 助理像一名真正靠谱的工程主管（Tech Lead / PM），而不是一个“阻塞等结果的脚本”或“自己下场乱改代码的单体模型”。**

它的设计哲学可以浓缩为五条原则：

1. **职责边界化（Manager vs Worker）**：全局只有一个管理者（Ria），只负责澄清需求、建单定验收、选人派活、审核收口与汇报卡点；干活的是各自保留完整工作区上下文和工具配置的普通顶层会话（Worker），不把 Worker 降级成无状态的一次性 subagent。
2. **结构化账本优先于对话历史（State First, Chat Second）**：聊天记录是易逝的流，不能当任务账本。每条真实用户消息在模型看见之前就被宿主强制登记为 `intake` 工单；任何派发、阻塞、依赖、验收、豁免都必须落盘为具备严格不变量的状态机记录。
3. **纯事件驱动，零轮询（Event-Driven, Zero Polling）**：禁止在对话轮次里 `sleep`/`while` 轮询 Worker。派发即结束本轮（`concludeTurn`），后续由 `agent/status=idle`、`turn/start`、`approval/request` 和依赖完成事件反向唤醒 Ria。
4. **“先落盘状态，再异步送达副作用”（Outbox Pattern）**：主状态变更（`ria.json`）与用户可见通知/跨端镜像/延迟唤醒（`outbox.json`）解耦。就算发通知失败、通道暂停或程序崩溃重启，也能从持久状态重建并保证至少一次幂等投递。
5. **面向失败的防御性工程（Fail-Closed & Preflight）**：派发前先预检（会话存在、未归档、cwd 可用、worker 不忙、图片模态匹配）；60s 未开启 turn 自动阻塞告警；审批超时/异常一律按拒绝处理；用户手动叫停（`aborted(user)`）直接冻结工单并停下来问用户，绝不自作聪明重试或改派。

---

## 2. 架构全景图

### 2.1 分层与控制流架构

```text
+-----------------------------------------------------------------------------+
|                        多端交互入口 (Multi-Channel Ingress)                    |
|   [Web 桌面会话 / 任务看板 /ask]   [微信 Claw]   [QQ 机器人]   [微信文件助手]     |
+--------------------------------------+--------------------------------------+
                                       | (steer if busy / queue if idle)
                                       v
+-----------------------------------------------------------------------------+
|                    宿主强制门控层 (Host Enforcement Layer)                     |
|  1. agent/pre-step ──▶ 捕获真实用户消息 ──▶ 建 intake 工单 + 注入 [Task intake] |
|  2. agent/turn-stopping ──▶ 未定性则 steer 提醒一次 ──▶ 二次未定性自动 blocked   |
|  3. approval/request (prepend) ──▶ 风险分类 (low放行 / deny拒 / mid-high转Ria) |
|  4. agent/status=idle ──▶ 检查 working 工单 ──▶ 30s节流 / aborted(user) 唤醒   |
+--------------------------------------+--------------------------------------+
                                       |
                                       v
+-----------------------------------------------------------------------------+
|                 唯一常驻管家会话 (Global Ria Session, PTC Mode)               |
|  System Prompt: Identity + 行为契约 + 说话风格(Voice) + Core Memory (≤2400字)  |
|  15 Tools: ria_resolve / ria_ticket / ria_request / ria_status / ria_spawn  |
|            ria_read / ria_queue / ria_topic / ria_approval_decision / ...   |
+-----------+--------------------------------------------------+--------------+
            | ria_request (Preflight + queueToken + note)      | 副作用入队
            v                                                  v
+---------------------------------------+      +------------------------------+
|  独立顶层 Worker 会话池 (Top-Level)    |      |   持久化 Outbox (outbox.json) |
|  - 保留各自 preset/cwd/tools/MCP       |      |  - dispatch_note (转卡片)     |
|  - Worker A (前端) / Worker B (后端)   |      |  - wechat_* / channel_file   |
|  - 只读反思 Worker (6个 reflect 工具)   |      |  - queue_wake / queue_blocked|
+---------------------------------------+      +------------------------------+
            |                                                  |
            +------------------ 共享持久化账本 -----------------+
                                       |
                                       v
+-----------------------------------------------------------------------------+
|                     持久化状态层 (DSH_HOME/state/ria/)                        |
|  ria.json (热工单/主题/recentWorkers/grants) │ tickets.log.jsonl (历史归档)   |
|  memory.md + memory-archive/*.md            │ audit.jsonl + reflections/    |
+-----------------------------------------------------------------------------+
```

### 2.2 核心任务流转时序

```text
用户           Host(pre-step)        Ria(管家)         Worker(执行者)        Outbox
 │                   │                   │                   │                 │
 │── 发送需求 ───────▶│                   │                   │                 │
 │                   │── 建 intake 工单   │                   │                 │
 │                   │── 注入[Task intake]▶                   │                 │
 │                   │                   │── ria_resolve(work)▶ ria.json       │
 │                   │                   │── ria_topic(suggest/link)           │
 │                   │                   │── ria_request(note, queueToken)     │
 │                   │                   │      ├─ 预检(不忙/cwd/模型/依赖)     │
 │                   │                   │      ├─ prompt() ──▶ 开始 turn       │
 │                   │                   │      └─ enqueue ───┼────────────────▶│
 │                   │                   │◀─ concludeTurn()   │  turn/start 确认│
 │◀── 呈现派发卡片 + 微信镜像 ◀──────────┼──────────────────┼─────────────────┤
 │                                       │                   │ (自主执行工具)   │
 │                                       │                   │─ approval/req ─▶│
 │                                       │◀─ [审批请求] ─────┼─(mid/high风险)  │
 │                                       │── ria_approval_decision             │
 │                                       │                   │─ agent/status=idle
 │                                       │◀─ [Worker idle] ──┘                 │
 │                                       │── ria_read(只读最后输出)             │
 │                                       │── ria_ticket(done)                  │
 │                                       │      └─ syncDependents ──▶ queue_wake
 │◀── 汇报完整结果与下一步 ◀─────────────┤                                     │
```

---

## 3. 设计权衡、优点与不足

### 3.1 突出优点

1. **极高的可靠性与可恢复性**：
   - 把“消息是否已入队”、“派发后 Worker 是否真正开启 turn（60s confirmedAt 校验）”、“依赖就绪信号是否真正通知到 Ria（`readyNotifiedAt` + 2s/10s 二次校验）”、“重启后内存审批丢失导致工单永久卡死”等工程长尾边界全部用状态机兜住了。
2. **用“宿主强制门控”补齐“大模型不可靠”**：
   - 仅仅靠 prompt 让模型记住“每条消息都要追踪”、“不能向忙碌 worker 排队”必然会有概率漏网。`dsh-ria` 把 `intake` 捕获、`turn-stopping` 二次拦截、`worker_busy` 硬拒绝、`checklist_pending` 关单门禁、`aborted(user)` 自动阻塞全部做在宿主代码里，使规则从“软建议”变成“硬不变量”。
3. **不抢占 Worker、不破坏 Worker 上下文**：
   - Worker 依然是用户可直接打开对话的普通会话，不注入复杂代理协议前缀，只用极简 `DispatchGuard` 提示防串台。用户随时可以手动介入 Worker，Ria 也能通过 `ria_read` 同步认知。
4. **严格的上下文预算意识**：
   - `memory.md` 强制 2400 字 / 12 条上限 + 外置 archive；`ria_status` 分离热存与按月归档 JSONL；反思 worker 先读 `summary` 再按 `ref` 定点展开 `full`。

### 3.2 设计权衡与局限（不足）

1. **单文件膨胀（工程可维护性权衡）**：
   - `lib/index.js` 高达 **8,971 行**，集成了 Store、15 个工具实现、6 个反思工具、HTTP API、SSE、调度与通道协调，阅读与单测隔离门槛偏高；`lib/client.js` 也有 6,125 行手写 `React.createElement` 代码。
2. **模型交互强依赖“PTC (`run_code`)”与高质量长提示词**：
   - `managerPrompt()` 包含数十条细致行为契约（如派发前必 `suggest` 主题、禁止 `ask_user_question`、必须写 `note` 等），在中小参数模型或非 PTC 模式下遵从度可能下降。
3. **跨文件事务窗口**：
   - `ria.json` 与 `outbox.json` 是两个独立原子写文件（文档 4.2 已坦诚指出：若 `prompt` 被接受但写 `outbox` 前崩溃，仍存在极小窗口），需要靠 `startup` 校验补偿。
4. **多 Worker 并发的“单队列限制”偏严格**：
   - `workerBusy` 禁止向任何正在跑或有排队的 worker 用 `queue` 派发，虽然避免了隐式积压，但对于用户连续对同一 worker 追加独立小任务时，Ria 必须显式拆成 `dependsOn` 工单链路，交互步数略增。
5. **P1 分叉容器（`forked/split`）未完全启用**：
   - 状态机预留了父子工单聚合 `aggregateParent()`，但 `ria_resolve(kind='split')` 仍返回 `not_supported`，多步骤拆解目前更多靠 `dependsOn` 扁平 DAG 或 `checklist` 承接。

---

## 4. 哪些思路值得 MIR 借鉴，哪些不适配？

### 4.1 MIR 与 DSH 的本质架构差异

| 维度 | DSH (`dsh-ria`) | MIR (`~/Documents/GitHub/mir`) |
|---|---|---|
| 运行形态 | Web 服务端 Daemon（Cordis 插件架构） | Electron 桌面应用（主进程 + Preload + Vue 3 渲染进程 + 独立 ACP 子进程） |
| Agent 协议 | 宿主内原生 `sessionController` + `agent` 事件总线（`pre-step` / `turn-stopping` / `followup`） | **ACP（Agent Client Protocol）** JSON-RPC 2.0 stdio 连接多个异构 Agent（`mir-harness` / `pi` / `claude` / `codex` / `deepseek-harness` 等） |
| Mir 助手现状 | 全局唯一 Ria 会话 + 15 个工单/调度/通道工具 | `MirControlBridge`（HTTP + stdio MCP `mir-ide`）+ `RemoteGateway`（QQ + Web 隧道），**已有 `mir_spawn_agent`、`mir_ask_agent`、`mir_acp_permissions`、`mir_remember`**，但缺少持久化任务账本与异步跟踪 |
| `mir_ask_agent` 现存痛点 | `ria_request` 异步投递 + `concludeTurn()` 立即返回 | **`askAgentAndWait()` 同步阻塞等待 180 秒**，无法并发盯多个 Worker、无法断点续追、重启即丢、缺少任务状态机与依赖队列 |
| 权限拦截方式 | 宿主内 `{ prepend: true }` 截获所有 worker 审批 | 主进程 `src/main/acp/handlers/permission.ts` 统一接收所有 ACP Agent 的 `requestPermission`，天然拥有全局审批拦截点！ |
| 记忆管理 | 2400 字/12 条硬预算 + 外置 archive | `~/.mir/assistant-memory.md` 无预算硬约束（已截断至 8000 字符注入），无归档分层 |

### 4.2 强力推荐 MIR 采纳的思路

1. **持久化任务账本（Task/Ticket Store）+ 明确生命周期**：
   - 给 Mir 助手引入轻量、原子持久化的工单账本（`~/.mir/assistant-tasks.json` + 历史归档 JSONL），状态覆盖 `open` / `working` / `blocked` / `done` / `failed` / `cancelled`，带 `dependsOn` 依赖、`checklist`、`attention`（卡点问题/选项）、`acceptance` 与历史追溯。
2. **异步派发 + ACP 事件驱动唤醒（取代阻塞式 `mir_ask_agent`）**：
   - 保留 `mir_ask_agent` 兼容简短同步问答，同时新增**异步派发工具**（如 `mir_task_dispatch` / `mir_task_manage` / `mir_task_status` / `mir_read_agent`）。
   - 利用 MIR 主进程天然握有的 `addAcpEventListener`（监听 `prompt-end`、`session-updated`、`permission-request`）实现 **Worker 空闲自动唤醒 Mir 助手**：当受托 ACP 会话结束本轮（`prompt-end`）且关联任务处于 `working` 时，主进程自动通过 `Outbox` / 队列把结果摘要推回 Mir 助手，并支持**60 秒无响应/崩溃中断检测**与**用户中止（`cancelled`）自动标 `blocked`**。
3. **主进程 Outbox + 重启恢复（Startup Reconciliation）**：
   - 将跨端通知（桌面 Toast / 聊天卡片 / QQ / Web 控制台）与延迟唤醒（依赖就绪 `[Queue ready]`、Worker 完成 `[Worker idle]`）统一纳入持久化 `Outbox`（退避重试、幂等键去重）。
   - MIR 重启后自动扫描未收敛任务（`working` 标为待核查、`approval` 阻塞恢复、依赖就绪补唤醒），不再“一重启就全忘”。
4. **空闲/忙碌防护与会话预检（Preflight & Busy Guard）**：
   - 派发前校验目标 ACP 会话是否存在、`cwd` 是否可用、是否正在 `prompting`（忙碌时禁止盲目并发 `sendPrompt`，改用 `dependsOn` 排队或提示等待）。
5. **基于 `permission.ts` 的风险分级审批代理**：
   - MIR 的 `src/main/acp/handlers/permission.ts` 已经具备 `HIGH_RISK_CMD_RE` 和 `isSafeReadOnlyToolCall`！可以直接借鉴 `dsh-ria` 的分层思想：对受 Mir 任务托管的 Worker 会话，自动关联挂起权限到对应 Ticket（标记 `blocked + waitingOn='approval'`），并在桌面/QQ/Web 同步展示，Mir 助手也可通过增强的 `mir_acp_permissions` 查看上下文与裁决（高风险仍强制交由用户确认）。
6. **核心记忆预算与 Archive 分层**：
   - 升级 `src/main/assistant/memory.ts`，增加 Unicode code point 级预算保护（如 3000 字符 / 20 条上限预警与超限保护）与 `~/.mir/assistant-memory-archive/` 按需读取，避免长期记忆无限膨胀挤占每轮上下文。
7. **只读任务看板浮层 / 面板**：
   - 在 MIR 的 `RemotePanel.vue`（即左栏「Mir」入口视图）顶部或侧边增加任务看板入口/抽屉，可视化展示当前 `working` / `blocked` / `open` / `done` 工单、Checklist 进度、卡点提问与一键打开对应 Worker 会话标签页。

### 4.3 不适配 MIR（需裁剪或替换）的思路

1. **不照搬 Cordis 插件体系与 `run_code` (PTC) 强绑定**：
   - MIR 已经是 Electron + `mir-ide` stdio MCP 架构，外部 Agent（如 `pi`、`claude`）也通过标准 MCP Tool Calling 交互，应直接暴露清晰的 `mir_task_*` MCP 工具，而不是强制所有助手模型写 JS 调 PTC SDK。
2. **不照搬 `agent/pre-step` 强迫每句闲聊建 `intake` 工单**：
   - MIR 是桌面 IDE，用户经常在「Mir」里随口问句代码解释、查个网页、执行个命令或调 UI（`mir_open_file` / `mir_browser_read`）。如果强制**每一句**对话都建 `intake` 并用 `turn-stopping` 二次拦截强迫调 `ria_resolve`，会给日常轻量 IDE 操作带来极大延迟和 Token 浪费。
   - **更优适配**：采用**“按需建单 + 派发强制建单”**——普通单轮问答直接回答；**一旦要把工作委派给外部/子 Agent（或用户明确要求跟踪多步任务）时，才创建/关联 Ticket**，既保证委派工作“有始有终”，又不拖慢日常交互。
3. **不照搬网页版微信（`wxweb.mjs`）与微信 Claw 通道**：
   - MIR 已有成熟且轻量的 **QQ 机器人 + Cloudflare Quick Tunnel Web 控制台**（`src/main/remote/`），无需引入高维护成本的逆向网页版微信协议；只需把任务状态卡片、卡点提醒、Outbox 通知接入现有 `RemoteGateway`（QQ + Web + 桌面通知）即可。
4. **不在第一阶段强行引入定时 zstd 日志反思（`ria_reflect`）**：
   - MIR 的历史会话本身存储在轻量 JSON（`~/.mir/acp-chat/` + `~/.mir-harness/sessions/`），而非 zstd 压缩流；第一阶段应聚焦**核心任务派发、持续跟进、依赖调度、Outbox 可靠性与桌面看板**，反思流程可作为后续演进方向。
