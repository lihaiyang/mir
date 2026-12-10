#!/usr/bin/env node
/**
 * Mir 助手任务账本（TaskStore）、Outbox 与核心记忆预算自动化自测。
 *
 * 使用 esbuild 将 TypeScript 模块打包到临时目录运行，验证：
 * 1. TaskStore 6 状态机与非法转移拒绝
 * 2. Checklist 关闭门禁（checklist_pending vs waiver 放行）
 * 3. DAG 依赖（成环检测、readyAt + queueToken 签发、上游失败依赖告警、级联取消）
 * 4. Outbox 去重、指数退避与失败上限
 * 5. 长期记忆预算守卫（字符/条数超限拒绝）
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const workDir = mkdtempSync(join(tmpdir(), 'mir-assistant-tasks-test-'))

function bundle(relSrc, outName, extraArgs = []) {
  const esbuild = join(root, 'node_modules', '.bin', 'esbuild')
  const out = join(workDir, outName)
  execFileSync(
    esbuild,
    [
      join(root, relSrc),
      '--bundle',
      '--format=esm',
      '--platform=node',
      '--target=node20',
      `--outfile=${out}`,
      '--log-level=warning',
      ...extraArgs
    ],
    { stdio: 'inherit' }
  )
  return out
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg)
}

async function run() {
  const taskStoreMod = await import(pathToFileURL(bundle('src/main/assistant/taskStore.ts', 'taskStore.mjs')).href)
  const outboxMod = await import(pathToFileURL(bundle('src/main/assistant/outbox.ts', 'outbox.mjs')).href)
  const memoryMod = await import(pathToFileURL(bundle('src/main/assistant/memory.ts', 'memory.mjs')).href)

  const { TaskStore, TaskStoreError } = taskStoreMod
  const { AssistantOutbox, OUTBOX_MAX_ATTEMPTS } = outboxMod
  const { inspectAssistantMemory, memoryPromptSlice } = memoryMod

  const stateDir = join(workDir, 'tasks-state')
  const store = new TaskStore(stateDir)
  const queueEvents = []
  store.onQueueEvent = (ev) => queueEvents.push(ev)

  // 1. 创建、stage/parentTaskId/targetFiles 与 checklist 门禁
  const t0 = store.createTask({
    goal: '调研登录验证链路',
    acceptance: '输出定位报告',
    stage: 'research',
    targetFiles: ['src/auth/login.ts']
  })
  assert(t0.stage === 'research' && t0.targetFiles.length === 1 && t0.parentTaskId === null, 'task should support stage and targetFiles')

  const t1 = store.createTask({
    goal: '修复登录验证',
    acceptance: '单测通过',
    stage: 'implement',
    parentTaskId: t0.taskId,
    targetFiles: ['src/auth/login.ts', 'src/auth/login.test.ts'],
    checklist: ['复现问题', '修改代码', '补充测试']
  })
  assert(t1.status === 'open', 'new task should be open')
  assert(t1.stage === 'implement' && t1.parentTaskId === t0.taskId, 'task should preserve stage and parentTaskId')
  assert(t1.checklist.length === 3, 'checklist should have 3 items')

  // 未完成 checklist 直接置 done 必须抛出 checklist_pending
  let caughtPending = false
  try {
    store.transitionTask(t1.taskId, 'done')
  } catch (err) {
    caughtPending = err instanceof TaskStoreError && err.code === 'checklist_pending'
  }
  assert(caughtPending, 'should block done when checklist has unfinished items')

  // 逐项勾选
  store.updateTask(t1.taskId, { check: { index: 0, done: true } })
  store.updateTask(t1.taskId, { check: { index: 1, done: true } })
  // 传 waiver 豁免剩余项可顺利关单
  const t1Working = store.transitionTask(t1.taskId, 'working', {
    executorSessionId: 'worker-1',
    attempt: { count: 1, lastRequestId: 'req_1', startedAt: Date.now() }
  })
  assert(t1Working.status === 'working', 'task should transition to working')

  // 2. DAG 依赖与检环
  const t2 = store.createTask({
    goal: '补充集成回归',
    dependsOn: [t1.taskId]
  })
  assert(t2.waitingOn === 'dependency', 't2 should wait on dependency')
  assert(store.queueTokenFor(t2) === null, 'unready task should have null queueToken')

  // 成环检测：让 t1 依赖 t2 必须抛 dependency_cycle
  let caughtCycle = false
  try {
    store.updateTask(t1.taskId, { dependsOn: [t2.taskId] })
  } catch (err) {
    caughtCycle = err instanceof TaskStoreError && err.code === 'dependency_cycle'
  }
  assert(caughtCycle, 'should reject dependency cycle')

  // t1 完成后 t2 自动就绪并签发 queueToken
  store.transitionTask(t1.taskId, 'done', { waiver: '测试已在集成任务覆盖' })
  const t2Ready = store.getTask(t2.taskId)
  assert(t2Ready.waitingOn === 'assistant', 't2 should become waitingOn=assistant')
  assert(Boolean(store.queueTokenFor(t2Ready)), 't2 should get queueToken')
  assert(queueEvents.some((e) => e.kind === 'ready' && e.taskId === t2.taskId), 'should emit ready queue event')

  // 3. 级联取消
  const t3 = store.createTask({ goal: '下游任务 A', dependsOn: [t2.taskId] })
  const t4 = store.createTask({ goal: '下游任务 B', dependsOn: [t3.taskId] })
  const cascade = store.cascadeCancel(t2.taskId, '需求变更')
  assert(cascade.cancelled.length === 3, `expected 3 cancelled, got ${cascade.cancelled.length}`)
  assert(store.getTask(t4.taskId).status === 'cancelled', 't4 should be cascade cancelled')

  // 4. 持久化重加载验证
  const reloaded = new TaskStore(stateDir)
  assert(reloaded.getTask(t1.taskId)?.status === 'done', 'reloaded store should preserve t1 done')
  assert(reloaded.getTask(t4.taskId)?.status === 'cancelled', 'reloaded store should preserve t4 cancelled')

  // 5. Outbox 去重与退避
  const ob = new AssistantOutbox(stateDir, () => 1000)
  const e1 = ob.enqueue({ kind: 'assistant_wake', dedupeKey: 'k1', payload: { text: 'hello' } })
  const e2 = ob.enqueue({ kind: 'assistant_wake', dedupeKey: 'k1', payload: { text: 'hello' } })
  assert(e1.created && !e2.created, 'outbox should deduplicate by key')
  for (let i = 0; i < OUTBOX_MAX_ATTEMPTS; i += 1) {
    ob.markFailed(e1.entry.id, new Error('network down'), 1000 + i * 1000)
  }
  assert(ob.summary().failed === 1, 'outbox entry should become failed after max attempts')

  // 6. 记忆预算校验与截断
  const bigLine = `- ${'测试'.repeat(250)}`
  const stats = inspectAssistantMemory(bigLine)
  assert(stats.overBudget, 'single 500-char line should exceed maxEntryChars budget')
  const sliced = memoryPromptSlice(`${bigLine}\n- 简短偏好：中文回复\n`)
  assert(!sliced.text.includes('测试测试测试') && sliced.text.includes('简短偏好') && Boolean(sliced.notice), 'memoryPromptSlice should omit over-limit entry and emit notice')

  // 7. 定时任务（cron / interval / once / webhook）与本地 HTTP Webhook 自测
  const schedMod = await import(pathToFileURL(bundle('src/main/assistant/schedulerCore.ts', 'schedulerCore.mjs')).href)
  const { computeNextCronRun, ScheduleStore, ScheduleWebhookServer } = schedMod

  // 7.1 标准 5 段 cron 下次触发计算
  const baseFri = new Date('2025-05-02T08:55:00').getTime() // 周五 08:55
  const nextWeekday9 = computeNextCronRun('0 9 * * 1-5', baseFri)
  assert(nextWeekday9 === new Date('2025-05-02T09:00:00').getTime(), 'cron 0 9 * * 1-5 should hit 09:00 same Friday')
  const afterFri9 = computeNextCronRun('0 9 * * 1-5', new Date('2025-05-02T09:00:00').getTime())
  assert(afterFri9 === new Date('2025-05-05T09:00:00').getTime(), 'cron 0 9 * * 1-5 should skip weekend to Monday')
  const every5m = computeNextCronRun('*/5 * * * *', new Date('2025-05-02T09:02:10').getTime())
  assert(every5m === new Date('2025-05-02T09:05:00').getTime(), 'cron */5 * * * * should hit :05')
  const monthly1st = computeNextCronRun('0 0 1 * *', new Date('2025-05-02T00:00:00').getTime())
  assert(monthly1st === new Date('2025-06-01T00:00:00').getTime(), 'cron 0 0 1 * * should hit June 1')

  // 7.2 ScheduleStore 持久化、once 自动禁用、recentRuns 上限 20
  let fakeNow = 1_700_000_000_000
  const schedDir = join(workDir, 'schedules-state')
  const schedStore = new ScheduleStore(schedDir, () => fakeNow)
  const cronJob = schedStore.create({
    name: '每日早报',
    kind: 'cron',
    cronExpr: '0 9 * * 1-5',
    prompt: '总结昨日提交',
    createdBy: 'assistant'
  })
  assert(cronJob.enabled && typeof cronJob.nextRunAt === 'number', 'cron job should compute nextRunAt')

  const onceJob = schedStore.create({
    name: '一次性提醒',
    kind: 'once',
    runAt: fakeNow + 5000,
    prompt: '检查发布状态'
  })
  fakeNow += 6000
  const dueOnce = schedStore.dueJobs(fakeNow)
  assert(dueOnce.some((j) => j.id === onceJob.id), 'once job should become due after runAt')
  await schedStore.executeTrigger(onceJob.id, 'schedule', async () => ({ status: 'ok' }))
  const afterOnce = schedStore.get(onceJob.id)
  assert(afterOnce && afterOnce.enabled === false && afterOnce.runCount === 1 && afterOnce.lastStatus === 'ok', 'once job should disable after schedule run')

  const webhookJob = schedStore.create({
    name: 'GitHub Push Hook',
    kind: 'webhook',
    prompt: '处理 GitHub 推送事件'
  })
  assert(webhookJob.webhookEnabled === true && Boolean(webhookJob.webhookToken), 'webhook job should auto-generate webhookToken')

  // 连续触发 25 次，验证 recentRuns 保留最近 20 条
  for (let i = 0; i < 25; i += 1) {
    fakeNow += 100
    await schedStore.executeTrigger(webhookJob.id, 'manual', async () => ({ status: 'ok' }), { seq: i })
  }
  assert(schedStore.get(webhookJob.id).recentRuns.length === 20, 'recentRuns should cap at 20')

  // 重加载验证
  const reloadedSched = new ScheduleStore(schedDir, () => fakeNow)
  assert(reloadedSched.get(webhookJob.id)?.runCount === 25, 'reloaded ScheduleStore should preserve runCount')

  // 7.3 HTTP Webhook Server（/hooks/health, 401/403 鉴权, Bearer / X-Mir-Token / ?token 触发）
  const triggeredPayloads = []
  const whServer = new ScheduleWebhookServer({
    store: reloadedSched,
    preferredPort: 0,
    onTriggerJob: async (jobId, payload) => {
      const res = await reloadedSched.executeTrigger(jobId, 'webhook', async (_job, ctx) => {
        triggeredPayloads.push({ jobId, payload, preview: ctx.payloadPreview })
        return { status: 'ok' }
      }, payload)
      return { ok: res.ok, runId: res.run?.runId, error: res.error }
    }
  })
  const whInfo = await whServer.start()
  try {
    assert(whInfo.enabled && whInfo.port > 0, 'webhook server should listen on localhost')
    const healthRes = await fetch(`${whInfo.baseUrl}/hooks/health`)
    assert(healthRes.status === 200, 'health endpoint should return 200')

    // 错误 token 应返回 401
    const badRes = await fetch(`${whInfo.baseUrl}/hooks/schedule/${webhookJob.id}`, {
      method: 'POST',
      headers: { authorization: 'Bearer wrong-token', 'content-type': 'application/json' },
      body: JSON.stringify({ event: 'push' })
    })
    assert(badRes.status === 401, `expected 401 on wrong token, got ${badRes.status}`)

    // 正确 Bearer token 应触发成功并返回 runId
    const okRes = await fetch(`${whInfo.baseUrl}/hooks/schedule/${webhookJob.id}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${webhookJob.webhookToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ ref: 'refs/heads/main', commits: 2 })
    })
    assert(okRes.status === 200, `expected 200 on valid Bearer token, got ${okRes.status}`)
    const okJson = await okRes.json()
    assert(okJson.ok === true && okJson.jobId === webhookJob.id && Boolean(okJson.runId), 'webhook response should include ok/jobId/runId')
    assert(triggeredPayloads.length === 1 && triggeredPayloads[0].payload?.ref === 'refs/heads/main', 'webhook payload should reach runner')

    // X-Mir-Token 与 ?token= 也应支持；webhookEnabled=false 返回 403
    const headerRes = await fetch(`${whInfo.baseUrl}/hooks/schedule/${webhookJob.id}?token=${encodeURIComponent(webhookJob.webhookToken)}`, {
      method: 'POST',
      body: 'plain text payload'
    })
    assert(headerRes.status === 200, 'query token with text payload should return 200')

    reloadedSched.update(webhookJob.id, { webhookEnabled: false })
    const disabledRes = await fetch(`${whInfo.baseUrl}/hooks/schedule/${webhookJob.id}`, {
      method: 'POST',
      headers: { 'x-mir-token': webhookJob.webhookToken }
    })
    assert(disabledRes.status === 403, `expected 403 when webhookEnabled=false, got ${disabledRes.status}`)
  } finally {
    whServer.stop()
  }

  // 8. 远程通道内部 Worker 协作过滤与派发回执 remote_notice 移除校验
  const turnFilterMod = await import(pathToFileURL(bundle('src/main/remote/turnFilter.ts', 'turnFilter.mjs')).href)
  const { isInternalWorkerCoordinationTurn, matchesRemoteToolName, isUserDecisionToolCall } = turnFilterMod

  // 8.0 辅助函数：matchesRemoteToolName & isUserDecisionToolCall
  assert(
    matchesRemoteToolName('mir_task_dispatch', 'mir_task_dispatch') === true &&
      matchesRemoteToolName('mcp__mir-ide__mir_task_dispatch', 'mir_task_dispatch') === true &&
      matchesRemoteToolName('mir_task_dispatch · 派发任务', 'mir_task_dispatch') === true &&
      matchesRemoteToolName('mcp__mir-ide__mir_task_dispatch · 派发实现', 'mir_task_dispatch') === true &&
      matchesRemoteToolName('mcp__mir-ide__mir_task', 'mir_task_dispatch') === false,
    'matchesRemoteToolName should match tool name variants accurately'
  )
  assert(
    isUserDecisionToolCall('mcp__mir-ide__mir_task', { status: 'blocked' }) === true &&
      isUserDecisionToolCall('mir_task', { waitingOn: 'user' }) === true &&
      isUserDecisionToolCall('mir_task · 更新状态', { waitingOn: 'approval' }) === true &&
      isUserDecisionToolCall('mir_task', { attention: { kind: 'decision', question: '选方案 A？' } }) === true &&
      isUserDecisionToolCall('mir_task', { status: 'working', waitingOn: 'worker' }) === false &&
      isUserDecisionToolCall('mir_task_dispatch', { status: 'blocked' }) === false,
    'isUserDecisionToolCall should detect user/approval/blocked/attention decisions'
  )

  // 8.1 纯后台中间调度（assistant-wake + calledTaskDispatch: true）与 worker-dispatch 应静音
  assert(
    isInternalWorkerCoordinationTurn(
      { source: 'assistant-wake', wakeKind: 'worker_idle' },
      { calledTaskDispatch: true }
    ) === true,
    'assistant-wake/worker_idle with calledTaskDispatch=true should be muted'
  )
  assert(
    isInternalWorkerCoordinationTurn(
      { source: 'assistant-wake', wakeKind: 'queue_wake' },
      { calledTaskDispatch: true }
    ) === true,
    'assistant-wake/queue_wake with calledTaskDispatch=true should be muted'
  )
  assert(
    isInternalWorkerCoordinationTurn(
      { source: 'assistant-wake', wakeKind: 'dispatch_failed' },
      { calledTaskDispatch: true }
    ) === true,
    'assistant-wake/dispatch_failed with calledTaskDispatch=true should be muted'
  )
  assert(
    isInternalWorkerCoordinationTurn({ source: 'assistant-wake' }, { calledTaskDispatch: true }) === true,
    'assistant-wake without wakeKind and calledTaskDispatch=true should be muted'
  )
  assert(
    isInternalWorkerCoordinationTurn({ source: 'worker-dispatch' }) === true,
    'worker-dispatch should be treated as internal worker coordination turn'
  )

  // 8.2 最终正式汇报（assistant-wake + calledTaskDispatch: false / 省略）、需用户决策、出错、queue_blocked 必须放行
  assert(
    isInternalWorkerCoordinationTurn(
      { source: 'assistant-wake', wakeKind: 'worker_idle' },
      { calledTaskDispatch: false }
    ) === false,
    'assistant-wake final report (calledTaskDispatch=false) must be pushed to IM channels'
  )
  assert(
    isInternalWorkerCoordinationTurn({ source: 'assistant-wake', wakeKind: 'worker_idle' }) === false,
    'assistant-wake without activity (no dispatch) must be pushed to IM channels'
  )
  assert(
    isInternalWorkerCoordinationTurn(
      { source: 'assistant-wake', wakeKind: 'worker_idle' },
      { calledTaskDispatch: true, hasUserDecision: true }
    ) === false,
    'assistant-wake with calledTaskDispatch=true and hasUserDecision=true must be pushed'
  )
  assert(
    isInternalWorkerCoordinationTurn(
      { source: 'assistant-wake', wakeKind: 'worker_idle', error: 'API timeout' },
      { calledTaskDispatch: true }
    ) === false,
    'assistant-wake with error must be pushed'
  )
  assert(
    isInternalWorkerCoordinationTurn(
      { source: 'assistant-wake', wakeKind: 'queue_blocked' },
      { calledTaskDispatch: true }
    ) === false,
    'assistant-wake with wakeKind=queue_blocked must be pushed'
  )

  // 8.3 用户直接对话、混入远程输入的轮次、定时任务/Webhook 唤醒必须放行
  assert(
    isInternalWorkerCoordinationTurn({ source: 'user' }) === false,
    'user turn should not be filtered'
  )
  assert(
    isInternalWorkerCoordinationTurn({ source: 'remote' }) === false,
    'remote turn should not be filtered'
  )
  assert(
    isInternalWorkerCoordinationTurn({}) === false,
    'turn without source should not be filtered'
  )
  assert(
    isInternalWorkerCoordinationTurn(
      { source: 'assistant-wake', wakeKind: 'worker_idle', hasRemoteInput: true },
      { calledTaskDispatch: true }
    ) === false,
    'worker wake turn with mixed-in remote input must not be filtered'
  )
  assert(
    isInternalWorkerCoordinationTurn(
      { source: 'assistant-wake', wakeKind: 'schedule_trigger' },
      { calledTaskDispatch: true }
    ) === false,
    'schedule_trigger wake turn must not be filtered'
  )
  assert(
    isInternalWorkerCoordinationTurn(
      { source: 'assistant-wake', wakeKind: 'schedule_webhook' },
      { calledTaskDispatch: true }
    ) === false,
    'schedule_webhook wake turn must not be filtered'
  )

  // 8.3.5 静默占位文本识别（isSilentBackgroundPlaceholderText）与 IM 占位句拦截
  const silentTurnMod = await import(
    pathToFileURL(bundle('src/shared/silentTurn.ts', 'silentTurn.mjs')).href
  )
  const { isSilentBackgroundPlaceholderText } = silentTurnMod

  const silentPlaceholders = [
    '（后台继续等待增量热更新实现完成）',
    '(后台验收中)',
    '【静默等待其他任务完成】',
    '（后台等待中）',
    '[并行任务进行中，暂不汇报]。',
    '（已续派 Worker 修复单测）',
    '静默等待中',
    '后台等待中...',
    '   '
  ]
  for (const sample of silentPlaceholders) {
    assert(
      isSilentBackgroundPlaceholderText(sample) === true,
      `expected silent placeholder to be detected: ${JSON.stringify(sample)}`
    )
    assert(
      isInternalWorkerCoordinationTurn(
        { source: 'assistant-wake', wakeKind: 'worker_idle' },
        { calledTaskDispatch: false, replyText: sample }
      ) === true,
      `assistant-wake with silent placeholder (${JSON.stringify(sample)}) must be muted`
    )
  }

  // 安全闸门：即使命中静默占位句，遇到 hasUserDecision / error / queue_blocked / schedule_trigger / hasRemoteInput / source='user' 也绝不静音
  const samplePlaceholder = '（后台继续等待增量热更新实现完成）'
  assert(
    isInternalWorkerCoordinationTurn(
      { source: 'assistant-wake', wakeKind: 'worker_idle' },
      { calledTaskDispatch: false, hasUserDecision: true, replyText: samplePlaceholder }
    ) === false,
    'hasUserDecision=true must never be muted even with placeholder replyText'
  )
  assert(
    isInternalWorkerCoordinationTurn(
      { source: 'assistant-wake', wakeKind: 'worker_idle', error: 'timeout' },
      { calledTaskDispatch: false, replyText: samplePlaceholder }
    ) === false,
    'error turn must never be muted even with placeholder replyText'
  )
  assert(
    isInternalWorkerCoordinationTurn(
      { source: 'assistant-wake', wakeKind: 'queue_blocked' },
      { calledTaskDispatch: false, replyText: samplePlaceholder }
    ) === false,
    'queue_blocked turn must never be muted even with placeholder replyText'
  )
  assert(
    isInternalWorkerCoordinationTurn(
      { source: 'assistant-wake', wakeKind: 'schedule_trigger' },
      { calledTaskDispatch: false, replyText: samplePlaceholder }
    ) === false,
    'schedule_trigger turn must never be muted even with placeholder replyText'
  )
  assert(
    isInternalWorkerCoordinationTurn(
      { source: 'assistant-wake', wakeKind: 'worker_idle', hasRemoteInput: true },
      { calledTaskDispatch: false, replyText: samplePlaceholder }
    ) === false,
    'hasRemoteInput=true must never be muted even with placeholder replyText'
  )
  assert(
    isInternalWorkerCoordinationTurn(
      { source: 'user' },
      { calledTaskDispatch: false, replyText: samplePlaceholder }
    ) === false,
    'source=user must never be muted even with placeholder replyText'
  )

  // 绝不误杀：正式汇报、多行汇报、前导括号说明、含问号句、超长括号句
  const nonSilentReplies = [
    '两个任务均已通过验收并合入，详情如下。',
    '第一行摘要\n（后台继续等待）',
    '(注) 下面是正式汇报：功能已完成并通过全部自测。',
    '（后台还有任务在跑，先合并吗？）',
    '（后台还有任务在跑，先合并吗?）',
    `（后台${'很长的正式汇报内容'.repeat(16)}）`
  ]
  for (const reply of nonSilentReplies) {
    assert(
      isSilentBackgroundPlaceholderText(reply) === false,
      `expected normal/question/multiline reply NOT to be treated as placeholder: ${JSON.stringify(reply)}`
    )
    assert(
      isInternalWorkerCoordinationTurn(
        { source: 'assistant-wake', wakeKind: 'worker_idle' },
        { calledTaskDispatch: false, replyText: reply }
      ) === false,
      `normal/question/multiline reply must not be muted: ${JSON.stringify(reply)}`
    )
  }

  // 8.3 taskCoordinator 不再将派发回执入队为 remote_notice，且普通派发不再弹出 desktop_toast
  const coordinatorSrc = readFileSync(join(root, 'src/main/assistant/taskCoordinator.ts'), 'utf8')
  assert(
    !/kind:\s*['"]remote_notice['"]/.test(coordinatorSrc),
    'taskCoordinator should not enqueue remote_notice for worker dispatches'
  )
  const dispatchFnIdx = coordinatorSrc.indexOf('export async function dispatchAssistantTask')
  const readAgentFnIdx = coordinatorSrc.indexOf('export function readAgentConversation')
  assert(dispatchFnIdx > 0 && readAgentFnIdx > dispatchFnIdx, 'should locate dispatchAssistantTask body')
  const dispatchFnBody = coordinatorSrc.slice(dispatchFnIdx, readAgentFnIdx)
  assert(
    !/kind:\s*['"]desktop_toast['"]/.test(dispatchFnBody),
    'dispatchAssistantTask should not enqueue desktop_toast for normal task dispatches'
  )

  // 8.4 后台中间调度轮次折叠判定（isSilentBackgroundOrchestrationTurn）
  const bgTurnMod = await import(
    pathToFileURL(bundle('src/renderer/src/utils/backgroundTurn.ts', 'backgroundTurn.mjs')).href
  )
  const { isSilentBackgroundOrchestrationTurn } = bgTurnMod

  const normalTrigger = {
    kind: 'notice',
    id: 'n1',
    at: 1000,
    level: 'info',
    text: 'Worker 空闲',
    wakeMeta: { kind: 'worker_idle', summary: 'Worker 完成' }
  }
  const dispatchTool = {
    kind: 'tool',
    id: 't1',
    at: 1010,
    toolCall: {
      toolCallId: 'tc1',
      title: 'mcp__mir-ide__mir_task_dispatch · 派发实现',
      kind: 'other',
      status: 'completed',
      rawInput: { prompt: 'implement feature' }
    }
  }
  const readTool = {
    kind: 'tool',
    id: 't0',
    at: 1005,
    toolCall: {
      toolCallId: 'tc0',
      title: 'mcp__mir-ide__mir_read_agent',
      kind: 'read',
      status: 'completed',
      rawInput: { sessionId: 'w1' }
    }
  }
  const trailingReply = {
    kind: 'agent',
    id: 'a1',
    at: 1020,
    text: '已继续派发实现任务',
    streaming: false
  }

  // 调了 mir_task_dispatch 且无 blocked/attention/error → 纯后台中间调度（整轮折叠）
  assert(
    isSilentBackgroundOrchestrationTurn(normalTrigger, [normalTrigger, readTool, dispatchTool, trailingReply]) === true,
    'turn with mir_task_dispatch and no decision/error should be silent background orchestration turn'
  )

  // 未调 mir_task_dispatch（如全部收口完成准备向用户汇报）→ 非纯后台中间轮次（trailing 正常展示）
  assert(
    isSilentBackgroundOrchestrationTurn(normalTrigger, [normalTrigger, readTool, trailingReply]) === false,
    'turn without mir_task_dispatch should keep trailing reply visible'
  )

  // 调了 mir_task_dispatch 但同时标记 mir_task(status=blocked) → 需用户介入，不能整轮静默折叠
  const blockedTool = {
    kind: 'tool',
    id: 't2',
    at: 1015,
    toolCall: {
      toolCallId: 'tc2',
      title: 'mcp__mir-ide__mir_task',
      kind: 'other',
      status: 'completed',
      rawInput: { action: 'transition', taskId: 'task_1', status: 'blocked' }
    }
  }
  assert(
    isSilentBackgroundOrchestrationTurn(normalTrigger, [normalTrigger, dispatchTool, blockedTool, trailingReply]) === false,
    'turn with mir_task status=blocked should not be silently folded'
  )

  // 调了 mir_task_dispatch 但传了 attention → 需用户拍板，不能整轮静默折叠
  const attentionTool = {
    kind: 'tool',
    id: 't3',
    at: 1016,
    toolCall: {
      toolCallId: 'tc3',
      title: 'mir_task',
      kind: 'other',
      status: 'completed',
      rawInput: { action: 'update', taskId: 'task_1', attention: { kind: 'decision', question: '选方案 A 还是 B？' } }
    }
  }
  assert(
    isSilentBackgroundOrchestrationTurn(normalTrigger, [normalTrigger, dispatchTool, attentionTool, trailingReply]) === false,
    'turn with mir_task attention should not be silently folded'
  )

  // 触发 notice 为 error 级，或轮次内有 error notice → 不能整轮静默折叠
  const errorTrigger = { ...normalTrigger, level: 'error' }
  assert(
    isSilentBackgroundOrchestrationTurn(errorTrigger, [errorTrigger, dispatchTool, trailingReply]) === false,
    'turn triggered by error notice should not be silently folded'
  )
  const innerErrorNotice = { kind: 'notice', id: 'n2', at: 1012, level: 'error', text: '执行异常' }
  assert(
    isSilentBackgroundOrchestrationTurn(normalTrigger, [normalTrigger, dispatchTool, innerErrorNotice, trailingReply]) === false,
    'turn containing error notice should not be silently folded'
  )

  // 桌面端对齐：无 dispatch 但尾部 agent 消息均为内部静默占位句 → 整轮静默折叠
  const placeholderAgent = {
    kind: 'agent',
    id: 'a2',
    at: 1025,
    text: '（后台继续等待增量热更新实现完成）',
    streaming: false
  }
  assert(
    isSilentBackgroundOrchestrationTurn(normalTrigger, [normalTrigger, readTool, placeholderAgent]) === true,
    'turn without dispatch but with silent placeholder trailing agent should be folded'
  )
  assert(
    isSilentBackgroundOrchestrationTurn(normalTrigger, [normalTrigger, placeholderAgent]) === true,
    'turn with only trigger and silent placeholder agent should be folded'
  )
  // 若尾部同时有正式汇报或含问号句，则绝不折叠
  const questionAgent = {
    kind: 'agent',
    id: 'a3',
    at: 1026,
    text: '（后台还有任务在跑，先合并吗？）',
    streaming: false
  }
  assert(
    isSilentBackgroundOrchestrationTurn(normalTrigger, [normalTrigger, readTool, questionAgent]) === false,
    'turn with question inside brackets must not be silently folded'
  )
  assert(
    isSilentBackgroundOrchestrationTurn(normalTrigger, [normalTrigger, readTool, placeholderAgent, trailingReply]) === false,
    'turn with mixed placeholder and normal reply must not be silently folded'
  )
  // 对齐主进程安全闸门：schedule_trigger / schedule_webhook / queue_blocked 绝不整轮静默折叠
  for (const wakeKind of ['schedule_trigger', 'schedule_webhook', 'queue_blocked']) {
    const guardedTrigger = {
      ...normalTrigger,
      wakeMeta: { kind: wakeKind, summary: `wake:${wakeKind}` }
    }
    assert(
      isSilentBackgroundOrchestrationTurn(guardedTrigger, [guardedTrigger, dispatchTool, placeholderAgent]) === false,
      `desktop turn with wakeMeta.kind=${wakeKind} must not be silently folded`
    )
  }

  // 9. readAgentConversation 长文本默认上限 8000 与截断标记校验
  const mockUserData = join(workDir, 'electron-user-data')
  const chatsDir = join(mockUserData, 'acp-chats')
  mkdirSync(chatsDir, { recursive: true })
  const electronStubPath = join(workDir, 'electron-stub.mjs')
  writeFileSync(
    electronStubPath,
    `export const app = { getPath: () => ${JSON.stringify(mockUserData)}, isPackaged: false, getVersion: () => '0.0.0' };\n` +
      `export const BrowserWindow = { getAllWindows: () => [] };\n` +
      `export const Notification = class {};\n` +
      `export const shell = {};\n` +
      `export const ipcMain = { handle: () => {}, on: () => {} };\n` +
      `export const protocol = {};\n` +
      `export const dialog = {};\n` +
      `export const net = {};\n` +
      `export const session = {};\n` +
      `export const webContents = { getAllWebContents: () => [] };\n` +
      `export const clipboard = { readText: () => '', writeText: () => {} };\n` +
      `export const safeStorage = { isEncryptionAvailable: () => false };\n` +
      `export default { app, BrowserWindow, Notification, shell, ipcMain, protocol, dialog, net, session, webContents, clipboard, safeStorage };\n`,
    'utf8'
  )
  const coordinatorMod = await import(
    pathToFileURL(
      bundle('src/main/assistant/taskCoordinator.ts', 'taskCoordinator.mjs', [
        `--alias:electron=${electronStubPath}`,
        '--banner:js=import { createRequire as __mirCreateRequire } from "node:module"; const require = __mirCreateRequire(import.meta.url);'
      ])
    ).href
  )
  const { readAgentConversation } = coordinatorMod

  const testSessionId = 'selftest-read-agent-limit'
  const midText = 'M'.repeat(4200) // >1500 且 <=8000，默认应完整返回
  const longText = 'L'.repeat(9500) // >8000，默认应截断并附带 truncated: true + totalChars
  writeFileSync(
    join(chatsDir, `${testSessionId}.json`),
    JSON.stringify({
      sessionId: testSessionId,
      agentId: 'mir-harness',
      agentName: 'MIR Harness',
      cwd: workDir,
      updatedAt: Date.now(),
      items: [
        { id: 'm1', kind: 'agent', at: 1001, text: midText },
        { id: 'm2', kind: 'agent', at: 1002, text: longText }
      ]
    }),
    'utf8'
  )

  const defaultRead = readAgentConversation(testSessionId, 20)
  assert(defaultRead.messages.length === 2, 'readAgentConversation should return 2 messages')
  assert(
    defaultRead.messages[0].text === midText &&
      defaultRead.messages[0].text.length === 4200 &&
      !defaultRead.messages[0].truncated &&
      defaultRead.messages[0].totalChars === undefined,
    'message >1500 and <=8000 should be returned completely without truncation'
  )
  assert(
    defaultRead.messages[1].text === longText.slice(0, 8000) &&
      defaultRead.messages[1].text.length === 8000 &&
      defaultRead.messages[1].truncated === true &&
      defaultRead.messages[1].totalChars === 9500,
    'message >8000 should be truncated at 8000 with truncated=true and totalChars=9500'
  )

  // 自定义 maxChars（含下界 200 钳制与放宽至 12000）
  const expandedRead = readAgentConversation(testSessionId, 20, 12000)
  assert(
    expandedRead.messages[1].text === longText &&
      !expandedRead.messages[1].truncated &&
      expandedRead.messages[1].totalChars === undefined,
    'maxChars=12000 should return 9500-char message completely'
  )
  const clampedMinRead = readAgentConversation(testSessionId, 20, 50)
  assert(
    clampedMinRead.messages[0].text.length === 200 &&
      clampedMinRead.messages[0].truncated === true &&
      clampedMinRead.messages[0].totalChars === 4200,
    'maxChars below 200 should be clamped to 200'
  )

  // 8. IM 回复引用桌面端用户消息格式化（formatImReplyWithDesktopQuote）
  const imFormatMod = await import(pathToFileURL(bundle('src/main/remote/imFormat.ts', 'imFormat.mjs')).href)
  const { formatImReplyWithDesktopQuote } = imFormatMod

  assert(
    formatImReplyWithDesktopQuote(
      '好的，已帮你修复。',
      { source: 'user', desktopPromptPreview: '帮我修一下登录页按钮样式' },
      true
    ) === '> [桌面端] 帮我修一下登录页按钮样式\n────────\n好的，已帮你修复。',
    'enabled + user source + desktopPromptPreview should prepend desktop quote with compact divider'
  )
  assert(
    formatImReplyWithDesktopQuote(
      '好的，已帮你修复。',
      { source: 'user', desktopPromptPreview: '帮我修一下登录页按钮样式' },
      false
    ) === '好的，已帮你修复。',
    'disabled should return body unchanged'
  )
  assert(
    formatImReplyWithDesktopQuote(
      '远程回复',
      { source: 'remote', desktopPromptPreview: '不应附加' },
      true
    ) === '远程回复',
    'source=remote should return body unchanged'
  )
  assert(
    formatImReplyWithDesktopQuote(
      '混合轮次回复',
      { source: 'user', hasRemoteInput: true, desktopPromptPreview: '桌面消息' },
      true
    ) === '混合轮次回复',
    'hasRemoteInput=true should return body unchanged'
  )
  assert(
    formatImReplyWithDesktopQuote(
      '唤醒回复',
      { source: 'assistant-wake', desktopPromptPreview: '不应附加' },
      true
    ) === '唤醒回复',
    'source=assistant-wake should return body unchanged'
  )
  assert(
    formatImReplyWithDesktopQuote(
      '派单回复',
      { source: 'worker-dispatch', desktopPromptPreview: '不应附加' },
      true
    ) === '派单回复',
    'source=worker-dispatch should return body unchanged'
  )
  assert(
    formatImReplyWithDesktopQuote('无摘要回复', { source: 'user', desktopPromptPreview: '   ' }, true) === '无摘要回复',
    'empty desktopPromptPreview should return body unchanged'
  )

  // 10. QQ 投递加固单测：URL 拦截识别、文本脱敏、被动回复过期/超限区分、5 分钟窗口（含 msgReceivedAt）
  const qqBotMod = await import(
    pathToFileURL(
      bundle('src/main/remote/qqBot.ts', 'qqBot.mjs', [
        `--alias:electron=${electronStubPath}`,
        '--banner:js=import { createRequire as __mirCreateRequire } from "node:module"; const require = __mirCreateRequire(import.meta.url);'
      ])
    ).href
  )
  const {
    PASSIVE_REPLY_TTL_MS,
    PASSIVE_REPLY_LIMIT,
    isQqUrlBlockedError,
    isQqPassiveReplyExpiredOrLimitError,
    sanitizeTextForQqUrlPolicy,
    evaluatePassiveReplyWindow,
    QqBotService
  } = qqBotMod

  assert(PASSIVE_REPLY_TTL_MS === 5 * 60 * 1000, 'PASSIVE_REPLY_TTL_MS should be 5 minutes')

  // 10.1 isQqUrlBlockedError & isQqPassiveReplyExpiredOrLimitError
  assert(isQqUrlBlockedError({ bizCode: 40054005, message: 'API Error: 不允许发送URL' }) === true, 'bizCode 40054005 should be detected as URL blocked')
  assert(isQqUrlBlockedError({ bizCode: 11254, message: 'blocked' }) === true, 'bizCode 11254 should be detected as URL blocked')
  assert(isQqUrlBlockedError(new Error('不允许发送URL链接')) === true, 'Chinese URL blocked text should be detected')
  assert(isQqUrlBlockedError(new Error('not allowed to send url in plain text')) === true, 'English URL blocked text should be detected')
  assert(isQqUrlBlockedError({ bizCode: 11253, message: '主动消息配额已用完' }) === false, 'quota error should not be treated as URL blocked')
  assert(isQqUrlBlockedError({ bizCode: 304022, message: 'passive reply limit reached' }) === false, 'passive limit should not be treated as URL blocked')

  assert(isQqPassiveReplyExpiredOrLimitError({ bizCode: 40054005, message: '不允许发送URL' }) === false, 'URL blocked error must not be classified as passive expired/limit')
  assert(isQqPassiveReplyExpiredOrLimitError({ bizCode: 304022, message: '超过回复次数' }) === true, 'bizCode 304022 should be passive expired/limit')
  assert(isQqPassiveReplyExpiredOrLimitError(new Error('msg_id expired')) === true, 'msg_id expired should be passive expired/limit')

  // 10.2 sanitizeTextForQqUrlPolicy（可读、幂等、不破坏普通非 URL 文本）
  const rawWithUrls = '请查看 https://github.com/lihaiyang/mir/pull/123?tab=files#diff-1，以及 http://127.0.0.1:8080/health。版本 v0.3.47 和文件 src/main/remote/qqBot.ts 不受影响。'
  const sanitizedOnce = sanitizeTextForQqUrlPolicy(rawWithUrls)
  assert(!/https?:\/\//i.test(sanitizedOnce), 'sanitized text should not contain http(s)://')
  assert(sanitizedOnce.includes('github．com/lihaiyang/mir/pull/123?tab=files#diff-1，'), 'should keep path/query/hash and trailing punctuation intact')
  assert(sanitizedOnce.includes('127．0．0．1:8080/health。'), 'should replace dots in IP host and keep port/path')
  assert(sanitizedOnce.includes('版本 v0.3.47 和文件 src/main/remote/qqBot.ts 不受影响。'), 'should not alter non-URL text with dots')
  assert(sanitizeTextForQqUrlPolicy(sanitizedOnce) === sanitizedOnce, 'sanitizeTextForQqUrlPolicy should be idempotent')

  // 10.3 evaluatePassiveReplyWindow & QqBotService.canUsePassiveReply（5 分钟窗口 + msgReceivedAt + 次数上限）
  const t0Ms = 1_700_000_000_000
  // 从未回复过，但入站已满 5 分钟 -> 必须拒绝，不白打一次失效被动回复
  const expiredUnreplied = evaluatePassiveReplyWindow({
    msgId: 'm-expired-unreplied',
    msgReceivedAt: t0Ms,
    now: t0Ms + PASSIVE_REPLY_TTL_MS
  })
  assert(expiredUnreplied.allowed === false, 'unreplied msgId older than 5m should be disallowed')

  // 入站 4 分 59 秒，未超次 -> 允许
  const withinWindow = evaluatePassiveReplyWindow({
    msgId: 'm-valid',
    msgReceivedAt: t0Ms,
    usage: { count: PASSIVE_REPLY_LIMIT - 1, firstUsedAt: t0Ms + 1000 },
    now: t0Ms + PASSIVE_REPLY_TTL_MS - 1000
  })
  assert(withinWindow.allowed === true, 'msgId within 5m and under count limit should be allowed')

  // 达到次数上限 -> 拒绝
  const overCount = evaluatePassiveReplyWindow({
    msgId: 'm-limit',
    msgReceivedAt: t0Ms,
    usage: { count: PASSIVE_REPLY_LIMIT, firstUsedAt: t0Ms + 1000 },
    now: t0Ms + 5000
  })
  assert(overCount.allowed === false, 'msgId reaching passive reply count limit should be disallowed')

  // 通过 QqBotService 实例直接校验 canUsePassiveReply
  const qqSvc = new QqBotService({
    loadCreds: () => null,
    saveCreds: () => {},
    isOwnerOnly: () => true,
    getSessionMeta: () => ({ sessionId: '', primarySessionId: '', agentId: 'mir-harness', cwd: '' }),
    onStatusChange: () => {},
    onInboundMessage: async () => {}
  })
  assert(qqSvc.canUsePassiveReply('m-svc-1', t0Ms, t0Ms + 60_000).allowed === true, 'service canUsePassiveReply should allow within 5m')
  assert(qqSvc.canUsePassiveReply('m-svc-1', t0Ms, t0Ms + PASSIVE_REPLY_TTL_MS + 1).allowed === false, 'service canUsePassiveReply should reject after 5m using msgReceivedAt')

  console.log('✓ assistant-tasks-selftest passed all assertions!')
}

run()
  .catch((err) => {
    console.error('FAIL:', err)
    process.exitCode = 1
  })
  .finally(() => {
    rmSync(workDir, { recursive: true, force: true })
  })
