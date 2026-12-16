# 任务自动恢复（auto-recovery）设计说明

> 覆盖模块：`src/main/assistant/recovery.ts`、`src/main/assistant/shutdownState.ts`、
> `src/main/assistant/taskCoordinator.ts`、`src/main/assistant/taskStore.ts`、
> `src/main/index.ts`。自测：`scripts/assistant-tasks-selftest.mjs` 第 15 节。

## 1. 问题现象

任务卡在 `blocked` 且再也不会被自动推进（「为什么没有自动恢复」）。

## 2. 根因（四条叠加）

| # | 根因 | 位置 |
|---|------|------|
| 1 | MIR 热更新 / 退出时 `before-quit → shutdownAcp()` 杀掉 agent 子进程，挂起中的 `connection.prompt()` 以 `ACP connection closed` reject；`dispatchAssistantTask` 的 `.catch` 把它当成普通派发失败写成 `blocked(waitingOn='environment')` | `src/main/index.ts` `before-quit`、`taskCoordinator.handleDispatchFailure` |
| 2 | 全仓库没有 blocked 自动重试调度器；`startupReconcile` 只扫 `working` / `open`，`blocked` 被直接跳过；watchdog 候选集限定 `status==='working'` | `taskCoordinator.ts` |
| 3 | `MAX_RECOVERY_ATTEMPTS` 是死代码：`bumpRecovery` 后紧跟 `transitionTask('open')`，而 `transitionTask` / `updateTask` 结尾**无条件** `recoveryCount = 0`，计数永远回不到 1 | `taskStore.ts` |
| 4 | `transitionTask` 只在 `to === 'failed'` 时落账 `options.failure`，所有 `blocked(...)` 携带的 `failure.code`（`dispatch_failed` / `dispatch_unconfirmed` / `recovery_exhausted`）被静默丢弃 → 账本里根本没有失败码可供分类 | `taskStore.ts` |

结果：进程退出前 203ms 写成 `blocked`，新进程 1.5s 后跑 `startupReconcile` 时已跳过该任务 →
既没有 `startup_recovery` 唤醒，也不在 watchdog 扫描集，任务彻底沉底。

## 3. 修复方案

### A. 计划内退出不再写 blocked（消除竞态）

- 新模块 `src/main/assistant/shutdownState.ts`（零依赖）：`markShuttingDown(reason)` /
  `isShuttingDown()` / `getShutdownReason()` / `recordShutdownReason()` / `readShutdownRecord()`。
  `reason` 取值 `apply-update | user-quit | relaunch`，由 `hasPendingUpdate()` 判定。
- `src/main/index.ts` 的 `before-quit` 在 `shutdownAcp()` **之前**置位（幂等，避免更新重启的第二次
  重入把 `apply-update` 冲成 `user-quit`），并把原因落盘到 `<userData>/assistant-tasks/last-shutdown.json`。
- `taskCoordinator.handleDispatchFailure`：`isShuttingDown()` 为真时保持 `working`
  （仅写 `lastTurn = { stopReason: 'process_exit', error }`），不写 blocked、不入队告警；
  重启后由既有 `startupReconcile` 的 `working → open + startup_recovery` 路径接管。
- `taskCoordinator.onAcpEvent` 的 `session-removed` 分支：退出中直接 return（会话消失是预期行为）。
- `startupReconcile` 的唤醒文案带上「上次退出原因」。

### B. `recoveryCount` 语义修正

- `transitionTask`：仅当 **目标为终态**（`done`/`cancelled`/`failed`）或 **`actor === 'user'`** 时清零；
  系统/助手触发的 `open ↔ blocked` 流转一律保留计数。
- `updateTask`：不再清零 `recoveryCount`（只改元信息，与恢复计数无关；早期实现会把自动重试前
  清理失效 `executorSessionId` 的这次 `updateTask` 变成计数清零）。
- 上限常量单一来源：`RECOVERY_MAX_ATTEMPTS = 3`（`recovery.ts`），`taskStore` 以
  `MAX_RECOVERY_ATTEMPTS` 再导出。
- 于是 `startupReconcile` 的 `recoveryCount >= MAX_RECOVERY_ATTEMPTS` 真正生效：
  第 1/2/3 次重启 → `open`（计数 1/2/3），**第 4 次重启 → `blocked(waitingOn='user', recovery_exhausted)`**。
- 顺带修复根因 4：`transitionTask` 在 `to === 'blocked'` 时落账 `options.failure ?? null`
  （不携带则清掉陈旧失败码，避免旧码误导分类器）。

### C. 可重试失败分类器 `recovery.ts`（纯函数、无 electron 依赖）

`classifyDispatchFailure(input) → { cls, reason, maxAttempts, backoffMs }`，输入只取任务账本字段
（`waitingOn` / `failure.code` / `failure.message` / `lastTurn.stopReason` / `lastTurn.error` /
`attempt.count` / `recoveryCount`），因此**重启后仍可判**。

| 类别 | 判定条件 | maxAttempts / backoff |
|------|----------|-----------------------|
| `fatal` | `failure.code ∈ {session_missing, workspace_missing, task_blocked, invalid_transition, recovery_exhausted, checklist_pending, worker_busy, …}` | 0 / 0 |
| `needs_human` | `waitingOn==='approval'`；`lastTurn.stopReason==='cancelled'`（用户中止）；`waitingOn==='user'`；`waitingOn==='environment'` 但未命中任何连接类特征（保守转人工） | 0 / 0 |
| `retryable` | `waitingOn==='environment'` 且命中：`failure.code ∈ {dispatch_unconfirmed, session_removed, agent_disconnected, acp_connection_closed, worker_process_exit}`，或消息命中 `ACP connection closed` / agent 进程异常退出（exit code / signal）/ `ECONNRESET` / `EPIPE` / `socket hang up` / `agent did not respond to initialize` / 请求超时 | 3 / `30s → 2min → 8min` |

`decideBlockedRecovery(input, now)`：`skip | retry | escalate`。
退避参考时间取 `failure.at`（最近一次阻塞时刻），退避时长按 `recoveryCount` 取。

### D. 自动重试调度器 + 耗尽升级 + 被取代步骤收敛

- `sweepRecoverableBlocked(deps?)` 挂在 `initTaskCoordinator` 的 30s `tickTimer` 上，
  单飞（`recoverySweepInFlight`）+ 全局冷却（10s，逐任务退避由 `recovery.ts` 负责）。
  `deps` 可注入 `now / force / store / outbox / isSessionLive / dispatch / pump`（自测用假时间）。
- 候选：`status==='blocked' && waitingOn==='environment'` 且判为 retryable。
  - 退避未到 → 跳过；
  - `recoveryCount >= maxAttempts` → 升级：`blocked → open → blocked(waitingOn='user',
    failure.code='recovery_exhausted', blockedReason='自动重试 3 次仍失败（最后一次：…）')`，
    并沿用 `dispatch_failed` 唤醒通道告知主会话（状态机 `blocked` 无自环，故走两步）；
  - 否则：清理已失效的 `executorSessionId`（`updateTask({ executorSessionId: null })`，否则重派会命中
    `session_missing`）→ `blocked → open`（`actor='system'`，保留计数）→ `bumpRecovery` →
    `dispatchAssistantTask`（传 `cwd` 与 `queueToken`，不传 sessionId 时新建分支会话）→
    入队 `assistant_wake(kind='auto_retry')`。
    重试 prompt 里附「可用 `mir_read_agent(sessionId='<旧 id>')` 读回上一轮进度」。
  - 任务缺 `executorCwd` 时无法新建会话 → 直接升级转人工，不浪费重试次数。
  - **绝不调用** `retrySessionNow`（重启后必然抛「会话不存在」）。
  - 顶层 `try/catch + console.warn`（参照 `pumpOutbox`）：本函数由 30s `tickTimer` 以
    `void sweepRecoverableBlocked()` 调用，仓库无全局 `unhandledRejection` 处理，任何抛错都不得
    变成未处理 rejection；抛错时返回空结果并释放单飞锁。
- 重启路径耗尽同样唤醒：`reconcileWorkingTasksOnStartup` 返回的 `exhausted` 经
  `enqueueStartupExhaustedWake` 入队 `assistant_wake(kind='dispatch_failed')`（与 sweep 升级同渠道），
  避免第 4 次重启把任务置 `blocked(waitingOn='user')` 后无人知晓。
- `outboxBatch.ts`：`WAKE_KIND_PRIORITY.auto_retry = 26`（低于 `dispatch_failed=30`、高于
  `watchdog_alert=20`），并补 `wakeKindTitle` / `wakeLabel`。
- 被取代步骤收敛：`supersedeBlockedSiblings({ store?, newTaskId, parentTaskId, isSessionLive? })`
  在 `dispatchAssistantTask` **派发成功之后**（避免 `rollbackNewTask` 把新任务回滚却已误取消兄弟）调用：
  同 `parentTaskId` 下 `status==='blocked'` 且 `failure.code ∈ {dispatch_failed, dispatch_unconfirmed,
  session_removed}` 且 `executorSessionId` 已失效的兄弟步骤 → `transitionTask('cancelled')`，
  `reason='被等价新步骤 <newTaskId> 取代'`，`resolution = { kind: 'cancelled', reason, supersededBy: <newTaskId> }`，
  附 `waiver`（checklist 未勾选也不会被 `checklist_pending` 拦住）。
  → 旧 blocked 步骤不再永久计入父任务 `rollup.blockedCount`。

  > 说明：`resolution.kind` 是封闭枚举，UI 通过 `remote.taskResolutionKinds.<kind>` 渲染；新增
  > `superseded` 需要改 `src/renderer/**` 的 i18n 语言包，本轮改动边界不含渲染层，故退化为
  > `kind: 'cancelled'` + 新增可选字段 `resolution.supersededBy` + reason 文本（`shared/assistantTasks.ts`）。

## 4. 关键不变量

1. 退出过程（`isShuttingDown()`）中：不写 `blocked`、不入队告警、不做自动重试巡检。
2. `recoveryCount` 只在终态迁移或 `actor='user'` 时归零。
   补充：`failure` 只在 `blocked` / `failed` 态有效——`transitionTask` 在
   `from === 'blocked' && to !== 'failed'`（open / paused / done / cancelled）时清掉 `failure`，
   否则 UI 的 `v-if="task.failure"` 红色「失败」卡片会一直挂到自动重试成功、甚至已完成的任务上。
3. 分类器只读账本字段；同一条 `blocked` 记录在重启前后判定一致（自测做 JSON 往返校验）。
   `waitingOn === 'environment'` 是 retryable 的**必要**条件（`dependency` / `worker` / `assistant` /
   `none` 即使带 `dispatch_failed` + `ACP connection closed` 也不得判 retryable）。
4. 自动重试上限 3 次（`30s / 2min / 8min` 退避），耗尽后 `waitingOn='user'` + `recovery_exhausted`，
   不再自动重试，且必须唤醒主会话（sweep 升级与重启耗尽两条路径一致）。
5. 派发失败回滚（`rollbackNewTask`）不得触发兄弟步骤收敛。

## 5. 已知遗留风险

- `blocked → blocked` 不在 `TASK_TRANSITIONS` 中，升级走 `blocked → open → blocked` 两步，
  会在 history 里多一条 `open` 记录，并短暂触发 `reconcileParentRequirement` / 依赖同步。
- 自动重试总是新建分支会话（不续用旧会话），旧会话上下文只能靠 `mir_read_agent` 读回，
  Worker 需要重新读一遍现场。
- `before-quit` 只能识别 `hasPendingUpdate()`；`app.relaunch()` 路径（手动「重启应用」）当前记为
  `user-quit`（行为一致，仅记录原因不精确）。
- 若进程被强杀（SIGKILL / 崩溃），`before-quit` 不执行，任务停留在 `working` 由下次启动恢复
  （与本次修复前一致）。
