# dsh-ria 深度技术解析报告

> **分析对象**：`https://github.com/gekailin/dsh-ria`（本地克隆 `~/a/dsh-ria-ref`，分支 `main`，commit `318875d`）
> **代码规模**：`lib/` 下共 28 个源码文件、约 25,980 行 JS/ESM 代码；`test/` 下 60 余个独立测试脚本。

---

## 1. 整体架构与进程/运行时模型

### 1.1 目录结构与模块职责

`dsh-ria` 是运行在 **DeepSeek Harness (DSH)** 宿主中的 **Cordis 插件**（`package.json:2,45-54`），采用「Host 插件 + Web Client 插件」双端架构：

| 文件路径 | 行数 | 职责 |
|---|---:|---|
| `lib/index.js` | 8,971 | Host 端核心：`RiaStore`（持久化与工单业务）、`RiaService`（服务编排、15 个 `ria_*` 工具、6 个 `ria_reflect_*` 工具、HTTP API、SSE `/board/events`、生命周期协调）、`managerPrompt()`、`apply()` 插件入口 |
| `lib/tickets.mjs` | 694 | 纯函数工单状态机、8 状态转换表、22 条不变量校验 `assertTicketInvariants()`、Checklist 门禁 `checklistCloseCheck()`、DAG 依赖检验 `validateDependencyInput()` / `assessDependencies()` / `applyDependencyState()`、v1→v5 迁移 |
| `lib/outbox.mjs` | 373 | 持久化副作用投递队列 `Outbox`（`outbox.json`）：至少一次投递、SHA-256 幂等键去重、指数退避（10s/1m/5m/15m/1h，上限 6 次）、因果序 `eventAt` 重放 `resumeChannelBacklog()` |
| `lib/worker-idle.mjs` | 195 | Worker 空闲监听器 `WorkerIdleWatcher`：订阅 `agent/status`，Worker turn 结束时带 30s 节流唤醒 Ria，识别 `aborted(user)` 并自动阻塞工单 |
| `lib/turn-end.mjs` | 52 | 解析会话最后一条 `turn/end` 事件的结束原因（`completed` / `blocked` / `max-tokens` / `error` / `aborted(user|parent|hook|disposed)`） |
| `lib/approvals.mjs` | 585 | 审批自动化观察器 `ApprovalObserver`：以 `{ prepend: true }` 拦截 `tools/pre-execute` 缓存参数并抢先拦截 `approval/request` |
| `lib/approval-policy.mjs` | 369 | 保守风险分类器 `classifyApproval()`（low/medium/high/deny）、参数脱敏摘要 `approvalArgsPreview()` 与唤醒提示词构造 |
| `lib/grants.mjs` | 309 | 临时权限授予服务 `GrantService`：显式 `userConfirmed=true` 后临时放宽 `sandboxMode` / `approvalPolicy`，写 `audit.jsonl`，到期/关单/重启自动保守恢复 |
| `lib/topics.mjs` | 394 | 看板主题模型、纯确定性中英文 2-gram+token 匹配算法 `topicSuggestions()`、一票单 `primary` 约束 |
| `lib/memory.mjs` | 272 | 核心记忆预算校验（`2400 chars / 12 entries / 300 char/entry`，按 Unicode code point）与 `memory-archive/<slug>.md` 归档管理 |
| `lib/text-size.mjs` | 14 | `measureText()`：同时计算 Unicode code point 长度与 UTF-8 字节数 |
| `lib/dispatch-guard.mjs` | 82 | 全局 `DispatchGuard`：向所有 Agent 注入 `dsh-ria:dispatch-guard` system prompt section，防误投递 |
| `lib/reflection.mjs` | 1,715 | 定期反思引擎：zstd 分帧会话日志读取 `readArchiveSession()`、锁管理、报告校验与统计覆盖 |
| `lib/channels/inbound-delivery.mjs` | 63 | 统一入站消息投递策略 `deliverInboundPrompt()`：Ria 忙时用 `steer`，空闲用 `queue`，`steer` 失败按同 `requestId` 幂等回退 `queue` |
| `lib/channels/wechat-claw.mjs` | 1,510 | 微信 Claw（iLink bot 长轮询协议）通道、自动暂停/恢复、typing 状态、文件/图片收发 |
| `lib/channels/qq-bot.mjs` | 876 | QQ 开放平台 WebSocket 通道与 AES-256-GCM 扫码绑定 |
| `lib/wechat/service.mjs` | 1,060 | 微信「文件传输助手」网页版通道、`InboundBridge` 串行入站队列、长 Markdown 转文件 |
| `lib/client.js` | 6,125 | DSH Web 端插件：侧栏 Ria 入口、回合末尾派发卡片渲染、只读全屏任务看板浮层（SSE 自动刷新）、设置面板、通道扫码弹窗 |

### 1.2 进程与依赖注入模型

- **单进程事件总线（Cordis Fiber）**：`dsh-ria` 运行在 DSH 主服务进程内，**不启动子进程，也不新开 loopback 端口**（`lib/index.js:24,8955-8969`）。
- 声明强依赖服务：`export const inject = ['webServer', 'sessionController', 'workspaceRegistry', 'sandboxPolicy', 'approval', 'agents']`（`lib/index.js:25`）；可选注入 `schedule` 服务（`lib/index.js:2481-2492`）。
- **全局唯一顶层 Session**：Ria 自己是一个普通的顶层 DSH Session（使用 `ptc` preset，`lib/index.js:27,8181-8203`），由 `RiaService.ensure()` 懒创建并持久化 `riaSessionId` 至 `ria.json`。

---

## 2. 核心原理：持续跟进工作与任务分发（事件驱动 + 状态账本 + Outbox）

`dsh-ria` 的设计精髓在于**彻底杜绝轮询（Zero Polling）**。它既不让大模型在工具里 `sleep/while` 等待，也不在后台轮询 worker 进度，而是依靠 **5 条核心事件驱动链路 + 1 个持久化状态机 + 1 个独立 Outbox** 协同闭环。

### 2.1 入站强制登记与防遗漏机制（Intake Enforcement）

为保证“每一条真实用户消息必有归宿，不能静默消失”，Host 在 `RiaService.subscribeIntake()`（`lib/index.js:2996-3004`）挂载了两个关键钩子：

1. **前置捕获（`agent/pre-step`）**：`onPreStep()`（`lib/index.js:3025-3056`）在模型真正看到消息前截获 `source.kind === 'user'` 且非 `host_` 前缀的真实消息，调用 `store.captureIntake()`（`lib/index.js:1188-1222`）生成 `status='intake'` 的根工单，通过 `message.id` 与 `(turn, rpcId, text)` 双重去重；同时在同一步 `decision.messages` 末尾注入一条 `[Task intake]` 合成通知（`source.kind = 'ria-task-host'`），要求 Ria 在本轮内为每条 intake 调用 `ria_resolve` 定性。
2. **回合结束兜底（`agent/turn-stopping` + `turn/end`）**：
   - `onTurnStopping()`（`lib/index.js:3073-3123`）：若模型试图结束回合时仍有未解决的 intake：
     - 第 1 次（`nudgeCount === 0`）：记录 `bumpNudge()` 并调用 `agent.steer()` 注入 `[Task intake reminder]` 强迫模型处理；
     - 第 2 次（仍未处理）：系统自动将 intake 转为 `status='blocked'`（`waitingOn='user'`），生成 `intake_unresolved` 反馈卡片与微信通知。
   - `closeIntakesForTurn()`（`lib/index.js:3132-3160`）：监听 `turn/end`，若用户主动中止 `aborted(user)` 则自动标 `cancelled`；若本轮异常 `error` 则标 `blocked`。

### 2.2 任务分发机制（`ria_request` 与三段式保护）

任务派发入口为 `RiaService.toolRequest()`（`lib/index.js:6628-6793`）：

1. **派发前零副作用预检（Preflight）**：
   - 工单校验：不可为终态、不可为 `blocked`（返回 `ticket_blocked`）；若含 `dependsOn`，必须处于 `waitingOn='ria'` 且携带与 `ticketId:readyAt:revision` 匹配的 `queueToken`（`lib/index.js:886-889,6663-6680`），防止一次就绪被重复派发。
   - 会话校验 `sessionProblem()`（`lib/index.js:4289-4313`）：目标必须存在、非 Ria 本身、非 `subagent`、未归档（`ctx.workspaceRegistry.archivedSessionIds`）、`cwd` 存在且具备 `R_OK | X_OK` 权限。
   - 忙碌防线 `workerBusy()`（`lib/index.js:6592-6604`）：
     - `mode='queue'` 时，若目标 worker `state.running === true` 或 `state.queue.length > 0`，**直接拒绝返回 `worker_busy`**，防止新任务悄悄堆在他人队列后面；要求改用 `dependsOn` 表达顺序。
     - `mode='steer'` 时，若目标 `running === false`，**直接拒绝返回 `steer_requires_running`**（因为宿主 `steer` 对空闲会话会静默丢弃），且规范约束 `steer` 仅用于信息同步，绝不下发新任务。
   - 附件与模态校验：检查图片绝对路径、magic bytes（png/jpeg/webp/gif）、大小上限及目标模型 `inputModalities.includes('image')`（`lib/index.js:4110-4187,4387-4405`）。
2. **双阶段投递与 60 秒首帧确认（Dispatch Confirmation）**：
   - 投递前先向 `ria.json` 写入 `deliveries` 持久化待投递记录，并调用 `registerDispatch(delivery)` 注册内存追踪（`lib/index.js:2691-2703,6752-6754`）。
   - 调用 `sessionController.prompt({ requestId, sessionId: target, mode, content })`；被接受后删除 `delivery`，并将工单转为 `working`，写入 `attempt: { lastRequestId, startedAt, confirmedAt? }`。
   - 监听目标会话的 `turn/start` 事件调用 `confirmWorkerTurnStart()` 回填 `attempt.confirmedAt`（`lib/index.js:2720-2735`）。
   - 若 60 秒（`DISPATCH_CONFIRM_TIMEOUT_MS`，`lib/index.js:46`）内 worker 仍未开启 turn，30 秒周期的 `reconcileDispatchConfirmations()`（`lib/index.js:2743-2782`）自动将工单转为 `blocked (waitingOn='environment', failure.code='dispatch_unconfirmed')` 并发出告警卡片。
3. **强制用户回执与立即收尾**：
   - `ria_request` 必填 `note`（≤500 字），分别以 `dispatch_note`（本地 turn 尾卡片）和 `wechat_dispatch_note`（手机通道镜像）写入 `Outbox`（`lib/index.js:6776-6835`）。
   - 所有目标成功后立即调用 `exec.concludeTurn()` 强制结束本轮，禁止模型在回合内轮询或 sleep。

### 2.3 Worker 空闲唤醒与持续跟进（`WorkerIdleWatcher`）

持续跟进的核心不在于轮询，而在于**基于 `agent/status` 边沿事件 + `ria_read` 事后核查**（`lib/worker-idle.mjs:75-194`）：

1. `WorkerIdleWatcher` 订阅 `ctx.on('agent/status', ...)`，仅响应 `status === 'idle'` 且非 Ria 自身的会话（`lib/worker-idle.mjs:105-119`）。
2. 查找 `store.tickets()` 中所有 `status === 'working' && executor === sessionId` 的工单（`lib/worker-idle.mjs:121-123`）。
3. **30 秒节流 + 用户取消特判**（`lib/worker-idle.mjs:125-153`）：
   - 正常情况下同一 `(sessionId, ticketId)` 30 秒内最多唤醒一次 Ria；
   - 通过 `lastTurnEnd(agent.session)` 读取最后一条 `turn/end` 事件，若判定为 `aborted(user)`（用户手动叫停），**穿透节流窗**并立即把对应工单直接转为 `blocked (waitingOn='user')`，禁止 Ria 自行续派或换方案。
4. 通过 `sessionController.prompt({ requestId: 'host_...', sessionId: riaSessionId, mode: 'queue', content })` 唤醒 Ria，附带 `[Worker idle]` 提示、结束原因和相关工单列表（`lib/worker-idle.mjs:44-73,155-166`）。
5. Ria 醒来后必须先调 `ria_read` 读 worker 最近消息（不唤醒冷会话），再决定关单 `done`、挂起 `blocked` 或发送下一轮 `ria_request`。

---

## 3. 任务（Ticket）完整生命周期与 DAG 调度

### 3.1 八状态机与转移矩阵

定义于 `lib/tickets.mjs:8-53`：

```text
                ┌──────────────────────────────────────┐
                ▼                                      │ (reopen: T_terminal -> open)
  [用户消息] ──▶ intake ──ria_resolve──▶ open ──ria_request──▶ working
                   │                      │   ▲                  │
                   │                      │   │ (approval/user)  ├──▶ done
                   ▼                      ▼   │                  ├──▶ failed
                blocked ◀─────────────────┴───┘                  ├──▶ cancelled
                   │                                             │
                   └──────────────(reopen / cancel)──────────────┘
  (注：forked 为 P1 分叉容器预留状态，children 全部终态后 aggregateParent() 自动收敛)
```

- **唯一状态写入口**：`RiaStore.transitionTicket(ticketId, to, options)`（`lib/index.js:1754-1848`），每次变更递增 `revision`、追加 `history` 审计条目、校验 22 条不变量 `assertTicketInvariants()`（`lib/tickets.mjs:402-498`），支持 `expectedRevision` 乐观并发锁。
- **Checklist 关闭门禁**：`checklistCloseCheck()`（`lib/tickets.mjs:204-224`）强制任何转为 `done` / `cancelled` 的路径（含 `ria_ticket`、`ria_resolve`、`mergeTicket`、`cascadeCancel`、`aggregateParent`）检查未完成步骤，未完成则拒绝并返回 `checklist_pending`，除非显式提供 `waiver` 豁免理由。

### 3.2 跨执行者 DAG 依赖与队列唤醒（`dependsOn`）

当任务存在前后依赖（如先 A 后 B，或跨 worker 接力）时，不使用 worker 消息队列，而是使用工单级 DAG：

1. **结构校验**：`validateDependencyInput()`（`lib/tickets.mjs:319-352`）校验最多 8 个上游、禁止自指/重复/缺失/指向 `intake`，并用三色 DFS 检环，任一异常整次拒写。
2. **状态门控**：`applyDependencyState()`（`lib/tickets.mjs:375-396`）在上游未全部 `done` 时将工单锁定在 `open + waitingOn='dependency'`；若上游进入 `failed` / `cancelled`，写入 `dependencyAlerts` 并通过 `Outbox` 发送 `[Queue blocked]` 通知用户决策。
3. **就绪令牌与双保险补发**：
   - 当上游最后一个工单收敛为 `done` 时，`syncDependents()` 触发 `applyDependencyState()`，写入 `readyAt`、将 `waitingOn` 改为 `'ria'`，并通过 `handleQueueEvent()` 向 `Outbox` 入队 `queue_wake`（`dedupeKey = queue_wake:<ticketId>:<readyAt>`，`lib/index.js:61-64,2896-2913`）。
   - **状态驱动补发**：每次 store 提交（`onTicketsCommitted`）、Ria `turn/end` 与服务 `startup()` 都会调用 `publishReadyNotices()`（`lib/index.js:2806-2844`），扫描所有 `open + waitingOn='ria' + readyAt != null + readyNotifiedAt == null` 的工单，如果唤醒消息丢了就从持久化状态重建入队，并设 2s/10s 两枚短检查定时器 `scheduleReadyCheck()` 防止信号丢失。
   - **回合边界隔离**：`queue_wake` / `queue_blocked` 属于会开启新 turn 的系统 prompt，因此在 `doPumpOutbox()` 中**必须等待 `currentRiaTurn === undefined`** 才投递（`lib/index.js:7663-7687`），而 `dispatch_note` / `approval_note` 则恰恰相反，**必须等待 `currentRiaTurn` 存在**才挂到当前回合末尾卡片。

### 3.3 副作用队列（`Outbox`）与重启恢复（`startup`）

- **`Outbox`（`lib/outbox.mjs:89-373`）**：独立持久化于 `outbox.json`（原子写 `openSync(0o600) + writeSync + fsyncSync + renameSync`），支持 `pending` / `failed` / `delivered` 三态。退避策略为 `[10s, 1m, 5m, 15m, 1h]`，最多 6 次；每 30 秒由 `outboxTimer` pump 一次，且在 `turn-start`、`turn-end`、`request`、`approval` 等关键节点立即触发序列化 pump（`pumpOutbox` + `pumpAgain` 合并并发，避免重复投递，`lib/index.js:7619-7646`）。
- **重启恢复 `RiaService.startup()`（`lib/index.js:8327-8486`）**：
  1. 归档超期终态工单至 `tickets.log.jsonl` 与按月分片 `tickets-YYYY-MM.jsonl`（热存保留全部活跃单 + 最近 24h 或最新 50 条终态，`lib/index.js:2093-2127`）；
  2. 恢复或清理过期的临时授权 `grants.reconcile()`；
  3. `reconcileApprovalTickets()`（`lib/index.js:8262-8290`）：由于审批队列在内存中，重启后将卡在 `blocked + waitingOn='approval'` 的工单恢复为 `working`；
  4. `reconcileWorkspaceSessions()` 重新关联孤儿 worker 到对应 Workspace；
  5. `reconcileDependencies()` + `reconcileDispatchConfirmations('startup')`；
  6. `retryDeliveries()` 按原 `requestId` 重试未送达的 `deliveries`；
  7. 对所有非 `reflection-watch` 的活跃恢复单元（`intake` / `open(non-dependency)` / `working`），若 `recovery.count >= 3`（`MAX_RECOVERY_ATTEMPTS`）则自动阻塞为 `recovery_exhausted`；其余递增 `recovery.count` 并汇总成**单条启动恢复消息**发给 Ria。

---

## 4. 权限治理：分层审批自动化与临时授权

`dsh-ria` 把 worker 权限控制拆成两个正交机制：

1. **单次调用审批拦截（`ApprovalObserver`，`lib/approvals.mjs:75-584`）**：
   - 使用 `{ prepend: true }` 抢在宿主原生 UI 转发器之前订阅 `tools/pre-execute`（缓存真实工具参数 `arguments`，TTL 10 分钟，上限 500 条）和 `approval/request`（`lib/approvals.mjs:80-127`）。
   - 对归属 active 工单的 worker 请求，经 `classifyApproval()`（`lib/approval-policy.mjs:193-273`）做保守风控：
     - `low`（工作区内只读命令/工具、`npm test/lint/build` 等）：直接返回 `allowed-once` 并写 `audit.jsonl`；
     - `deny`（`sudo`、`rm -rf /`、`git push --force`、访问 `~/.ssh` 或 `ria.json` 等）：直接返回 `rejected`；
     - `medium`（工作区内 `write/edit` 等）或 `high`（工作区外路径、网络命令、敏感凭据文件、参数缺失）：立即将工单转为 `blocked + waitingOn='approval'`，写入 `attention`，发本地卡片 + 微信提醒，并以 `source.kind='ria-approval'` 的 `agent.followup` 唤醒 Ria；Ria 需在 **2 分钟（`APPROVAL_DECISION_TTL_MS`）** 内调 `ria_approval_decision(allow|deny|ask-user)`（`high` 风险禁止 `allow`），超时/唤醒失败/审计失败一律 **fail-closed 拒绝**；决定后工单经 `blocked -> open -> working` 自动恢复（`lib/approvals.mjs:520-559`）。
2. **临时权限放宽（`GrantService`，`lib/grants.mjs:55-308`）**：
   - 仅在用户明确授权且 `userConfirmed=true` 时允许调用 `ria_grant(action='set')` 修改 worker 的 `sandboxMode` 或 `approvalPolicy`，默认 30 分钟（60s–24h）。
   - 记录原始 override 值并写 `audit.jsonl`；在工单完成/取消、到期、显式 `reset` 或下次启动时保守恢复（若期间用户手动改过该字段则跳过覆盖）。

---

## 5. 记忆预算、提示词工程与定期反思

### 5.1 记忆体系（`lib/memory.mjs`）

- **Core 注入（`memory.md`）**：全局一份（0600），默认严格预算 **`2400` 字符 / `12` 条顶格 `- ` 列表项 / 单条 `300` 字符**（按 `measureText()` 的 Unicode code point 计，`lib/memory.mjs:7-11`）。写入超出任一项即原子拒绝（`memory_over_budget`），返回完整诊断报告供模型自行压缩或转移；达到 90% 仅给警告。手工修改超限时，注入 prompt 时只装入完整条目并在末尾附截断告警（`memoryPromptPayload()`，`lib/memory.mjs:201-244`）。
- **Archive 外置（`memory-archive/<slug>.md`）**：单文件软上限 16 KB，分页读取（4000 字符/页），**绝不注入 system prompt**。

### 5.2 系统提示词组织（`managerPrompt()`，`lib/index.js:2356-2429`）

结构清晰地分为四段：
1. **Identity & Role**：确立唯一管理者（Ria / 阿汐）定位——澄清、建单、派发、盯单、汇报，不代写代码。
2. **How you work（行为契约）**：涵盖禁止自行重启宿主、禁止调用阻塞型 `ask_user_question`、intake 必归宿、派发前必挂主题（`ria_topic suggest`）、长任务先建 `checklist`、选人只从 `scope='recent'` 或长期记忆路由偏好、禁用 `queue` 排队忙碌 worker（改用 `dependsOn`）、`ria_request` 成功即 `concludeTurn()`、收到 `[Worker idle]` 必先 `ria_read` 再决断、遇 `aborted(user)` 或 worker 拒绝必须停下问用户等硬规则。
3. **Tools**：声明通过 `ptc`（Programmatic Tool Calling，`run_code` SDK）调用的 15 个 `ria_*` 工具（注：实际注册了含 `ria_reflect` 在内的 15 个主工具，`lib/index.js:3219-3619`）。
4. **Dynamic Sections**：`## Identity` → 可选 `## Voice`（`voicePrompt()` 说话风格开关与边界）→ `## User memory`。

### 5.3 定期反思流水线（`lib/reflection.mjs` + `lib/index.js:5045-6435`）

- 支持按 `Asia/Shanghai` 每日/每周调度（接入 `ctx.schedule` + 启动补跑 `reflectionStartupCheck()`）。
- 编排五步法：`status` → `begin`（三重幂等：已完成日期 + `O_CREAT|O_EXCL` `.lock` + `run.json`）→ `ria_spawn(reflectionRunId, agentPreset='minimal')` → `dispatch`（同时在固定主题「记忆与反思」下建监控工单 `watchTicketId`）→ `finish`（服务端用真实时间戳与字节统计覆盖模型写的 `durationMs / compressedBytesRead / decompressedBytesRead`）。
- **绝对只读隔离**：`installReflectionTools()`（`lib/index.js:6295-6435`）给反思 worker 注册 6 个只读 `ria_reflect_*` 工具，并立即执行 `agent.ctx.tools.restrict({ allow: [] })` 剥离所有全局工具（无 shell/写文件/网络/MCP）。读取历史会优先走 live snapshot / `events()`，不足时直接解压 `session.v4.jsonl.zstd`（先检查文件 `mtimeMs < windowStart` 跳过冷日志，再用 `zstdDecompressSync` 按 zstd magic 帧读取），默认返回 `summary` 与 `e<index>` ref，按需再用 `mode=full` 定点展开。

---

## 6. 外部系统与多端通道集成

- **三通道进程内集成**：微信 Claw（`ilinkai.weixin.qq.com` 长轮询 + CDN AES-128-ECB 文件/图片）、QQ 机器人（`@tencent-connect/qqbot-nodejs` WS 网关 + `q.qq.com` 绑定）、微信文件传输助手（WebWx 协议）。
- **多端互斥与自动暂停/因果序重放**：
  - 任一通道收到非本通道 `rpcId`（如用户在桌面端、QQ 或微信发消息）且开启 `wechatAutoPause` 时，其它通道自动进入 `pausedBy='channel'`，并通过 `Outbox` 在原通道发一条防失联提醒（`channel_pause_notice`）。
  - 所有真实人类消息都会推进单调递增的全局锚点 `store.lastHumanMessageAt`。当某微信通道恢复时，`outbox.resumeChannelBacklog(anchor)` 将 `eventAt <= anchor` 的积压通知静默标记为已送达（用户已在其它端接续对话），将 `eventAt > anchor` 的未读回复（尤其是 `wechat_assistant_note`）按**真实因果发生时间 `eventAt` 升序**精准重放（`lib/outbox.mjs:238-281`）。
- **只读任务看板与 SSE**：`lib/client.js` 提供项目→主题→工单全屏看板，通过 `GET /plugins/dsh-ria/api/board/events`（`text/event-stream`，25s 心跳）实时刷新，并通过 `POST /ask` 把看板输入转成带来源标注的普通 `queue` 消息发给 Ria，严格坚持“看板只读、决策归 Ria”的边界。
