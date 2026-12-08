# MIR 助手（Assistant）改造技术方案：借鉴 dsh-ria 任务派发与持续跟进机制

> **目标分支**：`feat/assistant-task-dispatch`
> **参考基础**：[dsh-ria 技术报告](../reference/dsh-ria-tech-report.md) 与 [设计分析报告](../reference/dsh-ria-design-report.md)

---

## 1. 现状分析与核心痛点

### 1.1 MIR 助手当前架构

目前 MIR 助手由三层协同组成：
1. **入口与会话绑定层**（`src/main/remote/gateway.ts` + `src/renderer/src/stores/remote.ts` + `RemotePanel.vue`）：
   - 将桌面「Mir」入口、QQ 机器人（`qqBot.ts`）与 Web 控制台（`webConsole.ts`）统一路由到默认 ACP 会话（`mir-harness`），并在独立目录 `~/.mir/workspaces/mir-*` 中运行。
2. **控制桥与 MCP 注入层**（`src/main/assistant/bridge.ts` + `src/assistant-mcp/index.ts`）：
   - 会话创建/加载时自动挂载 `mir-ide` stdio MCP server，将工具调用经回环 HTTP 转发至主进程 `bridge.ts`，提供项目/编辑器/终端/Git/浏览器逆向/插件/油猴脚本/ACP 调度/长期记忆等 40+ 工具。
3. **Agent 内核与权限层**（`src/agent/agent.ts` + `src/agent/piEngine.ts` + `src/main/acp/sessionManager.ts` + `src/main/acp/handlers/permission.ts`）：
   - 主进程通过 ACP 协议驱动多个子进程 Agent（`mir-harness`、`pi`、`deepseek-harness` 等）；权限请求由 `permission.ts` 汇聚，再广播给桌面和 `RemoteGateway`。

### 1.2 与 dsh-ria 相比存在的关键短板

1. **同步阻塞派发，无法并发持续跟进**：
   - 现有 `mir_ask_agent`（`src/main/assistant/bridge.ts:690-733`）调用 `askAgentAndWait()`，同步等待 180 秒直到目标 Agent 的 `prompt-end` 才返回。
   - 缺陷：Mir 助手同一时间只能卡在一个子 Agent 上；超时即丢结果；无法实现“派发后先向用户汇报并继续响应新对话，等子 Agent 完成后自动唤醒 Mir 助手验收”。
2. **缺少持久化任务账本（Task/Ticket Ledger）**：
   - 委派给其他 Agent 的工作只存在于聊天上下文中，没有结构化状态（`open / working / blocked / done / failed / cancelled`）、没有 `acceptance` 验收标准、没有 `checklist`、没有跨任务依赖 `dependsOn`、也没有“卡在谁（`waitingOn`）”的明确标记。
   - 应用重启后，Mir 助手完全忘记之前派出去的任务做到哪一步。
3. **缺少 Worker 生命周期与忙碌防护**：
   - 直接调用 `sendAcpPrompt` 时，如果目标会话正在 `prompting`，会直接报错；如果子 Agent 进程崩溃（`agent process exited`）、用户手动取消（`cancelled`）或卡在权限审批（`permission-request`），Mir 助手无法感知并跟进处理。
4. **缺少持久化 Outbox 与多端通知协调**：
   - `RemoteGateway` 的 QQ/Web 推送是即时内存缓冲发送；没有退避重试，也没有任务派发/完成/阻塞卡片。
5. **记忆文件缺少预算护栏与 Archive 分层**：
   - `src/main/assistant/memory.ts` 直接读写 `~/.mir/assistant-memory.md`，无字符/条目预算限制（仅在 `agent.ts` 硬截断至 8000 字符），长期运行易挤占上下文窗口。
6. **缺乏桌面可视化追踪界面**：
   - 用户在「Mir」面板（`RemotePanel.vue`）只能看到聊天流，无法一眼俯瞰当前有哪些任务正在执行、卡在哪个权限或问题、以及各 Worker 的状态。

---

## 2. 改造目标与设计取舍

### 2.1 改造目标

将 Mir 助手升级为**“事件驱动、任务账本化、可并发派发与断点恢复”的 IDE 工程主管**：
1. **引入轻量持久化任务账本（TaskStore）与严格状态机**，存盘于 `<userData>/assistant-tasks/tasks.json` + `tasks.log.jsonl` 归档。
2. **实现异步派发 + ACP 事件驱动唤醒机制**：
   - 新增 `mir_task_create` / `mir_task_update` / `mir_task_dispatch` / `mir_task_status` / `mir_task_checklist` / `mir_task_dependency` 等能力（精简整合为高内聚的 MCP 工具族：`mir_task`、`mir_task_dispatch`、`mir_read_agent`），同时**保留 `mir_ask_agent` 向后兼容**。
   - 监听 `addAcpEventListener` 的 `prompt-end`、`session-updated`、`session-removed`、`permission-request` 事件，实现 Worker 完成/报错/取消/崩溃/等审批时**自动唤醒 Mir 助手**。
3. **实现派发前预检、忙碌防护、DAG 依赖唤醒与 Outbox 投递**：
   - 复用 `dsh-ria` 的 Preflight 思想：检查会话存在性、非助手自身、工作目录可用、`!session.prompting`、依赖就绪 `queueToken`。
   - 引入持久化 `Outbox`（`<userData>/assistant-tasks/outbox.json`），负责任务唤醒队列（`wake_assistant`）、派发/完成/卡点通知（QQ/Web/桌面 Toast），支持指数退避重试与幂等去重。
   - 支持**启动恢复协调（Startup Reconciliation）**：重启后自动把遗留的 `working` 任务标记为需核查并生成恢复摘要（或按需推送到新激活的 Mir 会话）。
4. **增强权限联动（基于 `permission.ts`）**：
   - 当关联了活跃任务的 Worker 触发 `permission-request` 时，自动将任务标为 `blocked (waitingOn='approval')` 并写 `attention`，审批结束后自动恢复 `working`，并允许 Mir 助手通过 `mir_acp_permissions` 结合风险分类安全代批或转呈用户。
5. **升级长期记忆预算与 Archive**（`memory.ts`）+ **新增任务看板抽屉 UI**（`RemotePanel.vue`）。

### 2.2 明确不采纳的设计（MIR 架构适配原则）

| dsh-ria 机制 | 不采纳原因 | MIR 适配方案 |
|---|---|---|
| `agent/pre-step` 强制每条消息建 `intake` + `turn-stopping` 二次拦截 | MIR 是桌面 IDE，大量对话是单轮代码问答、浏览器逆向或 UI 操作，强制每句建单会严重增加延迟和 Token 消耗 | **按需建单 + 派发强制建单**：日常问答直接回答；需要委派给 Worker 或用户要求多步跟踪时创建 Task，未关联 Task 的异步派发默认新建或要求传入 `taskId` |
| PTC (`run_code`) SDK 封装 | MIR 通过标准 stdio MCP 对接多类外部 ACP Agent，直接暴露 JSON Schema 工具兼容性最好 | 保持标准 MCP 工具定义，精简工具数量与清晰参数枚举 |
| 微信网页版 (`wxweb.mjs`) / 微信 Claw 协议 | MIR 已有成熟的 QQ Bot + Cloudflare Web Console 远程通道 | 任务通知与状态同步直接接入 `RemoteGateway`（QQ + Web + 桌面通知） |
| 独立反思 Worker + zstd 日志解压 (`ria_reflect`) | MIR 会话存储在轻量化 JSON，且首期应聚焦核心派发追踪闭环 | 留作二期演进，首期不引入复杂反思调度器 |

---

## 3. 核心架构与模块改动设计

### 3.1 总体数据流（改造后）

```text
用户 (Desktop Mir / QQ / Web)
  │
  ▼
Mir 助手 (mir-harness + mir-ide MCP)
  ├─ 简单 IDE 操作 / 问答 ──▶ 直接执行 mir_open_file / mir_browser_* 等并回复
  └─ 委派 / 复杂任务:
       1. mir_task(action="create", goal, acceptance, checklist?, dependsOn?)
       2. mir_task_dispatch(taskId, sessionId?, agentId?, cwd?, prompt, note)
            ├─ Preflight: 校验 session 存在 / cwd 可用 / 非忙 / 依赖 queueToken
            ├─ 写 tasks.json (status='working', attempt.startedAt)
            ├─ 异步启动 sendAcpPrompt() (不阻塞 MCP 工具返回!)
            ├─ Outbox 入队通知 (桌面 Toast + QQ/Web 镜像)
            └─ 立即返回 { dispatched: true, taskId, sessionId } ──▶ Mir 助手立即向用户简报并结束本轮
                                  │
                                  ▼ (后台运行，并发可多 Worker)
                           Worker ACP Session
                                  │
       ┌──────────────────────────┼──────────────────────────┐
       ▼                          ▼                          ▼
  permission-request          prompt-end                 Agent 退出/崩溃
       │                          │                          │
       ▼                          ▼                          ▼
  任务 -> blocked(approval)   记录 lastTurnOutcome       任务 -> blocked(env)
  通知用户/Mir                Outbox 排队 wake_assistant
                                  │
                                  ▼
                       Mir 助手被唤醒 (排队在空闲时注入)
                       ├─ 调 mir_read_agent 查看 Worker 实际输出与修改
                       ├─ 更新 checklist / 关单 done (含未完成门禁校验)
                       ├─ 若有下游 dependsOn 全部 done ──▶ 触发下游 queue_wake
                       └─ 向用户汇报最终结果 (桌面 + QQ + Web)
```

### 3.2 新增与修改模块清单（精确到文件与接口）

#### A. 共享契约层：`src/shared/assistantTasks.ts`（新增）
定义主进程、MCP、渲染进程共享的任务模型与事件 DTO：
- `AssistantTaskStatus`: `'open' | 'working' | 'blocked' | 'done' | 'failed' | 'cancelled'`
- `AssistantWaitingOn`: `'assistant' | 'worker' | 'user' | 'approval' | 'environment' | 'dependency' | 'none'`
- `AssistantChecklistItem`: `{ text: string; done: boolean }`
- `AssistantAttention`: `{ kind: 'question' | 'approval' | 'decision'; question: string; options?: string[]; ref?: string; askedAt: number }`
- `AssistantTask`: 含 `taskId`, `goal`, `acceptance`, `status`, `waitingOn`, `executorSessionId`, `executorAgentId`, `executorCwd`, `dependsOn`, `checklist`, `attention`, `blockedReason`, `resolution`, `failure`, `lastTurn`, `recoveryCount`, `readyAt`, `readyNotifiedAt`, `revision`, `history`, `createdAt`, `updatedAt`, `closedAt`
- `AssistantOutboxEntry` / `AssistantTasksSnapshot` / `AssistantTaskEvent`

#### B. 任务状态机与持久化：`src/main/assistant/taskStore.ts`（新增）
借鉴 `dsh-ria/lib/tickets.mjs` 与 `RiaStore`：
- **状态转换表 `TASK_TRANSITIONS`**：严格校验合法边，禁止跳过状态；提供 `transitionTask()` 唯一写入口，递增 `revision`，校验不变量。
- **DAG 依赖管理**：`validateDependencies()` 三色 DFS 检环（最多 8 个上游）、`syncDependencies()` 计算就绪态并生成 `queueToken = ${taskId}:${readyAt}:${revision}`、上游失败/取消自动写 `dependencyAlerts`。
- **Checklist 关闭门禁**：`checklistCloseCheck()`，当 `checklist` 有未勾项时默认拒绝置 `done/cancelled`（返回 `checklist_pending`），需传 `waiver` 豁免理由才放行并记入 `resolution`。
- **持久化与归档**：原子写（写临时文件 + `renameSync`）至 `<userData>/assistant-tasks/tasks.json`；超过 50 条或 24 小时前的终态任务自动归档至 `tasks.log.jsonl`，保证热存轻快。

#### C. 持久化 Outbox：`src/main/assistant/outbox.ts`（新增）
借鉴 `dsh-ria/lib/outbox.mjs`：
- 持久化至 `<userData>/assistant-tasks/outbox.json`。
- 支持消息类型：`assistant_wake`（Worker 空闲/中断/依赖就绪唤醒 Mir 助手）、`remote_notice`（推送至 QQ / Web）、`desktop_toast`（推送至桌面渲染进程）。
- **幂等键去重** + **指数退避**（5s / 15s / 60s / 5m / 15m，最多 6 次）+ 30 秒定时 tick。

#### D. 任务调度与事件协调器：`src/main/assistant/taskCoordinator.ts`（新增）
借鉴 `dsh-ria` 的 `WorkerIdleWatcher`、`ApprovalObserver` 与 `startup()` 协调逻辑：
- **ACP 事件订阅（`addAcpEventListener`）**：
  - `prompt-start`：确认受托 Worker 已开启轮次（回填 `attempt.confirmedAt`）。
  - `prompt-end`：
    - 读取并保存 `lastTurn`（`stopReason`、`error`、最后回复摘要）；
    - 若 `stopReason === 'cancelled'`（用户叫停），立即将关联任务转为 `blocked (waitingOn='user')`，禁止自动续跑；
    - 否则向 Outbox 入队 `assistant_wake`（带 15 秒节流合并同一 Worker 的连续触发），唤醒当前绑定或最新的 Mir 助手会话。
  - `session-removed`：若 `working` 任务的 Worker 会话被意外关闭，将其标为 `blocked (waitingOn='environment')` 并唤醒 Mir 助手。
  - `permission-request` / `permission-resolved`：
    - 当发生权限请求且该 `sessionId` 是某个 `working` 任务的执行者时，自动将该任务转入 `blocked (waitingOn='approval', attention.ref=requestId)`；
    - 权限解决后若任务仍在等待该 `requestId`，自动从 `blocked -> open -> working`。
- **唤醒投递策略（`wakeAssistant`）**：
  - 获取当前绑定的 Mir 助手会话（来自 `RemoteGateway` 的活跃会话，若会话不存在则按 `ensureRemoteSession` 唤醒）；
  - **关键防冲突**：如果 Mir 助手当前正在 `prompting`（与用户对话中），不硬插，由 Outbox 等待 `prompt-end` 后再投递，确保不打断用户当前轮次！
- **60s 启动确认超时检查 + 启动恢复（`startupReconcileTasks`）**：
  - 应用启动后扫描未终态任务，清理重启丢失的内存审批阻塞、重新评估依赖就绪状态，并将未完结任务通过 Outbox 触发一次简洁的重启恢复核查。
- **跨进程广播**：任务状态变化时向主窗口发送 `assistant:tasks-updated` IPC 事件，驱动前端看板实时刷新。

#### E. 会话管理与远程网关接口小幅增强
1. `src/main/acp/sessionManager.ts`：
   - 导出轻量只读查询：`isSessionPrompting(sessionId): boolean`、`getSessionDetail(sessionId): AcpSessionDetail | undefined`。
   - 允许 `sendPrompt` 之前由协调器或 `bridge.ts` 检测会话忙碌状态，避免竞态报错。
2. `src/main/acp/handlers/permission.ts`：
   - 导出 `classifyPermissionRisk(toolCall): 'low' | 'medium' | 'high'`（复用并增强已有的 `isSafeReadOnlyToolCall` 与 `HIGH_RISK_CMD_RE`），供 `mir_acp_permissions` 和任务关联展示使用。
3. `src/main/remote/gateway.ts`：
   - 暴露 `getActiveAssistantSessionId()`、`isAssistantBusy()`、`sendRemoteNotification(text)` 供 `TaskCoordinator` 在唤醒 Mir 助手与同步手机端通知时调用。
   - 当 `RemoteGateway` 触发 `prompt-end` 时通知 `TaskCoordinator` 立即 pump Outbox。

#### F. MCP 工具与提示词升级：`src/main/assistant/bridge.ts` & `src/agent/agent.ts`
1. 在 `src/main/assistant/bridge.ts` 新增/增强以下工具：
   - `mir_task`：创建/更新/查询/关单/取消/检查清单（`create | update | check | transition | list | get | history`），支持 `dependsOn`、`checklist`、`waiver`、`attention`、`cascade`。
   - `mir_task_dispatch`：**异步派发**工具。支持传入已有 `taskId`（或自动创建关联任务），支持复用 `sessionId` 或按 `agentId + cwd` 自动创建新 Worker 会话；执行 Preflight 校验；立即异步触发 `sendAcpPrompt` 并在 Outbox 入队回执后立刻返回 `{ ok: true, dispatched: true, taskId, sessionId }`，无需阻塞等待。
   - `mir_read_agent`：只读读取任意 ACP 会话（含冷会话，从 `chatStore.ts` 读取持久化消息）最近 N 条消息与运行状态（`prompting` / `pendingPermissions`），不唤醒冷会话。
   - `mir_acp_permissions` 增强：列出待批请求时附带关联 `taskId` 与保守风险等级（`low | medium | high`），并在高风险请求上给出安全提示。
2. 在 `src/agent/agent.ts` 的 `buildMirAssistantGuidance()` 中（仅当检测到挂载了 `mir-ide` 控制工具时注入）：
   - 告知 Mir 助手异步任务编排契约：委派任务优先使用 `mir_task` + `mir_task_dispatch`（派发后立即向用户汇报并结束本轮，等待系统在 Worker 完成后自动唤醒），不要用 `mir_ask_agent` 死等长任务；遇到 `[Worker 完成]` / `[Worker 中断]` / `[依赖就绪]` 系统消息时，先用 `mir_read_agent` 核查结果再决定关单、续派或阻塞询问用户。

#### G. 长期记忆预算增强：`src/main/assistant/memory.ts`
- 引入基于 Unicode code point 的预算统计（默认 `maxChars: 3600`, `maxEntries: 25`, `maxEntryChars: 350`）与 90% 预警，以及 `~/.mir/assistant-memory-archive/<slug>.md` 分层读取；超限返回清晰提示（保留用户手动编辑器整体保存的兼容性，但在 `mir_remember` 写入时实施预算守卫，并在注入 prompt 时按完整条目截断并附提示）。

#### H. 渲染进程看板抽屉：`src/renderer/src/` & `src/preload/index.ts`
- `src/main/ipc.ts` & `src/preload/index.ts`：新增 `assistantTasksList`、`assistantTaskAction`（用户可在 UI 手动取消/重开/标记完成/跳转对应 Worker 会话）与 `onAssistantTasksUpdated` 订阅。
- `src/renderer/src/components/center/RemotePanel.vue` + 新增轻量组件 `src/renderer/src/components/center/AssistantTaskBoard.vue`：
  - 在 Mir 助理顶部工具栏新增「任务 (N)」按钮（含进行中/阻塞角标），点击展开只读+轻控制的任务看板抽屉（分栏展示 `进行中 / 待处理 / 卡点阻塞 / 已完成`、Checklist 进度条、阻塞原因/选项、`dependsOn` 徽章，支持点击打开对应 Worker 会话或一键取消/重开）。

---

## 4. 分步骤实施计划

1. **Step 1 — 共享契约与核心存储**：创建 `src/shared/assistantTasks.ts`、`src/main/assistant/taskStore.ts`、`src/main/assistant/outbox.ts`。
2. **Step 2 — 记忆预算与归档升级**：改造 `src/main/assistant/memory.ts`，保持旧 API 兼容的同时新增预算校验与 Archive 读写。
3. **Step 3 — 协调器与主进程生命周期接入**：创建 `src/main/assistant/taskCoordinator.ts`，改造 `src/main/acp/sessionManager.ts`、`src/main/acp/handlers/permission.ts`、`src/main/remote/gateway.ts`、`src/main/index.ts`、`src/main/ipc.ts`、`src/preload/index.ts`。
4. **Step 4 — MCP 工具与 Agent 引导词**：更新 `src/main/assistant/bridge.ts` 与 `src/agent/agent.ts`、`src/main/assistant/selfDocs.ts`。
5. **Step 5 — UI 任务看板**：实现 `AssistantTaskBoard.vue` 并集成至 `RemotePanel.vue`，同步更新中英文 i18n 文案（`zh-CN.json` / `en.json`）。
6. **Step 6 — 自测与脚本验证**：编写 `scripts/assistant-tasks-selftest.mjs` 覆盖状态机/DAG/Checklist 门禁/Outbox 退避/记忆预算/异步派发协调逻辑，并运行 `npm run typecheck`、`npm run i18n:check`、`npm run build`、`npm run harness:selftest`、`npm run acp:selftest` 等全部测试。

---

## 5. 风险与回滚策略

- **风险 1：异步唤醒与用户主动输入并发竞态**
  - *缓解*：Wake 投递严格检查 `isAssistantBusy()`，若助手正忙则留在 Outbox，等待 `prompt-end` 再投递；`wakeAssistant` 通过 `sendAcpPrompt` 异常捕获确保失败回退为 Outbox 退避重试。
- **风险 2：启动恢复在未配置 API Key 时报错弹出**
  - *缓解*：`startupReconcileTasks` 只更新磁盘状态与入队 Outbox；仅在 Mir 助手已有活跃/已加载会话或用户打开 Mir 面板时才触发真实 LLM 唤醒，未配置 Key 时静默保留待恢复通知，待用户就绪后呈现。
- **风险 3：dev 版本打包通道混淆**
  - *缓解*：在基于 `feat/assistant-task-dispatch` 切出或同步到 dev 发布配置时，严格确保 `package.json` 的 `version`（`-dev.0`）、`appId`（`com.mir.ide.dev`）、`productName`（`MIR Dev`）、`artifactName` 与 `icon-dev.icns` 正确设置，并通过 `scripts/verify-package.sh` 校验。
- **回滚策略**：所有新功能均在独立分支 `feat/assistant-task-dispatch` 推进，数据文件独立存放在 `<userData>/assistant-tasks/`，不破坏现有 `mir-state.json`、`acp-history` 或 `acp-chats` 格式；回滚只需切回 `main` 分支即可。

---

## 6. 验收标准

1. `npm run typecheck`、`npm run i18n:check`、`npm run build` 零错误通过。
2. 新增自动化测试脚本 `scripts/assistant-tasks-selftest.mjs` 全部通过（涵盖状态机转换、Checklist 门禁、DAG 环检测与 `queueToken` 校验、Outbox 去重退避、记忆预算守卫、异步唤醒模拟）。
3. 现有自测（`harness:selftest`、`acp:selftest`、`userscripts:selftest`、`harness:models-test`）保持全绿。
4. 在 Mir 面板中可见「任务」看板抽屉，实时反映主进程任务状态变化。
