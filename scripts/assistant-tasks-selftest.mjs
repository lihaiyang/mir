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
  const {
    isSilentBackgroundPlaceholderText,
    isExplicitSilentMarkerText,
    stripExplicitSilentMarkerLines
  } = silentTurnMod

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

  // 8.3.6 显式静默标记（__SILENT__ / silent）三层防御单测
  const explicitSilentMarkers = [
    '__SILENT__',
    '__silent__',
    'silent',
    'SILENT',
    '  `__SILENT__`  ',
    '(__SILENT__)',
    '（silent）。',
    '[__SILENT__]',
    '【SILENT】！',
    '__SILENT__\n__SILENT__',
    '\n  silent  \n  `__SILENT__`  \n'
  ]
  for (const marker of explicitSilentMarkers) {
    assert(
      isExplicitSilentMarkerText(marker) === true,
      `expected explicit silent marker to be detected: ${JSON.stringify(marker)}`
    )
    assert(
      isSilentBackgroundPlaceholderText(marker) === true,
      `expected isSilentBackgroundPlaceholderText to catch explicit silent marker: ${JSON.stringify(marker)}`
    )
    assert(
      stripExplicitSilentMarkerLines(marker) === '',
      `expected stripExplicitSilentMarkerLines to empty marker: ${JSON.stringify(marker)}`
    )
  }

  // 绝不误杀包含 silent 的正常句子，且能剥离夹带的独立 __SILENT__ 行
  const nonExplicitSilentSamples = [
    'the mode is silent now',
    '静默模式已开启',
    'This __SILENT__ token is only mentioned inline',
    '请回复 silent 来确认'
  ]
  for (const sample of nonExplicitSilentSamples) {
    assert(
      isExplicitSilentMarkerText(sample) === false,
      `normal sentence with silent must NOT be treated as explicit marker: ${JSON.stringify(sample)}`
    )
    assert(
      isSilentBackgroundPlaceholderText(sample) === false,
      `normal sentence with silent must NOT be treated as placeholder: ${JSON.stringify(sample)}`
    )
    assert(
      stripExplicitSilentMarkerLines(sample) === sample,
      `normal sentence must remain unchanged after stripExplicitSilentMarkerLines: ${JSON.stringify(sample)}`
    )
  }

  assert(
    stripExplicitSilentMarkerLines('第一行正文\n__SILENT__\n第二行正文\n  silent  ') ===
      '第一行正文\n第二行正文',
    'stripExplicitSilentMarkerLines should remove standalone marker lines and keep clean body'
  )

  // 验证 gateway.ts 在 schedule_trigger / hasRemoteInput=true 场景下仍会先剥离 __SILENT__ 并跳过 IM 发送，且三个 IM Bot 均有 sendText 守卫
  const gatewaySrc = readFileSync(join(root, 'src/main/remote/gateway.ts'), 'utf8')
  assert(
    gatewaySrc.includes('stripExplicitSilentMarkerLines(reply)') &&
      gatewaySrc.includes('if (!cleanedReply.trim())'),
    'gateway.ts must strip explicit silent marker lines and skip IM send when empty (including schedule_trigger / hasRemoteInput=true)'
  )
  for (const botFile of [
    'src/main/remote/qqBot.ts',
    'src/main/remote/feishuBot.ts',
    'src/main/remote/wechatClaw.ts'
  ]) {
    const botSrc = readFileSync(join(root, botFile), 'utf8')
    assert(
      botSrc.includes('if (isExplicitSilentMarkerText(text)) return'),
      `${botFile} must guard sendText with isExplicitSilentMarkerText(text)`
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
        // taskCoordinator → browserInspector → main/webviewThrottle → @shared/webviewThrottle
        `--alias:@shared=${join(root, 'src/shared')}`,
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

  // 9b. 同一个会话换成新格式 .jsonl（v0.3.136 起 acp-chats 的持久化格式）：
  //     readAgentConversation 的读路径必须与 legacy .json 完全一致（双读兼容回归网）
  const testSessionIdJsonl = 'selftest-read-agent-limit-jsonl'
  const jsonlItems = [
    { id: 'm1', kind: 'agent', at: 1001, text: midText },
    { id: 'm2', kind: 'agent', at: 1002, text: longText }
  ]
  {
    // 自建 JSONL：定宽 meta 首行 + 一行一 item（不依赖被测实现）
    const lines = jsonlItems.map((item) => JSON.stringify(item))
    const itemsBytes = lines.reduce((sum, line) => sum + Buffer.byteLength(line) + 1, 0)
    const width = 2048
    const meta = {
      $mir: 'acp-chat',
      v: 1,
      sessionId: testSessionIdJsonl,
      agentId: 'mir-harness',
      agentName: 'MIR Harness',
      cwd: workDir,
      createdAt: 1000,
      updatedAt: Date.now(),
      itemCount: jsonlItems.length,
      sizeAtMeta: width + itemsBytes,
      completeness: { messageCount: 2, toolCount: 0, totalChars: midText.length + longText.length },
      instanceId: 'selftest-writer',
      instancePid: 1111
    }
    const head = Buffer.alloc(width, 0x20)
    const metaJson = JSON.stringify(meta)
    head.write(metaJson, 0, Buffer.byteLength(metaJson), 'utf8')
    head[width - 1] = 0x0a
    writeFileSync(
      join(chatsDir, `${testSessionIdJsonl}.jsonl`),
      Buffer.concat([head, Buffer.from(lines.map((l) => l + '\n').join(''), 'utf8')])
    )
  }
  const jsonlRead = readAgentConversation(testSessionIdJsonl, 20)
  assert(jsonlRead.messages.length === 2, 'jsonl: readAgentConversation should return 2 messages')
  assert(
    jsonlRead.messages[0].text === midText &&
      jsonlRead.messages[0].text.length === 4200 &&
      !jsonlRead.messages[0].truncated &&
      jsonlRead.messages[0].totalChars === undefined,
    'jsonl: message >1500 and <=8000 should be returned completely without truncation'
  )
  assert(
    jsonlRead.messages[1].text === longText.slice(0, 8000) &&
      jsonlRead.messages[1].text.length === 8000 &&
      jsonlRead.messages[1].truncated === true &&
      jsonlRead.messages[1].totalChars === 9500,
    'jsonl: message >8000 should be truncated at 8000 with truncated=true and totalChars=9500'
  )
  assert(
    jsonlRead.messages[0].text === defaultRead.messages[0].text &&
      jsonlRead.messages[1].text === defaultRead.messages[1].text &&
      jsonlRead.messages[1].truncated === defaultRead.messages[1].truncated &&
      jsonlRead.messages[1].totalChars === defaultRead.messages[1].totalChars,
    'jsonl 与 legacy 的 readAgentConversation 结果应完全一致'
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

  // 11. P0：Outbox 唤醒批合并（单条原样、多条合并 1 次投递且全 markDelivered、高优排序、上限 8 条、繁忙/失败整批退避）
  const outboxBatchMod = await import(pathToFileURL(bundle('src/main/assistant/outboxBatch.ts', 'outboxBatch.mjs')).href)
  const {
    buildBatchedWakePrompt,
    buildBatchedWakeMeta,
    resolveWakeEntry,
    sortResolvedWakeEntries,
    pumpOutboxEntries,
    getWakePriority,
    isUrgentWakeKind,
    OUTBOX_WAKE_BATCH_MAX_SIZE
  } = outboxBatchMod

  assert(OUTBOX_WAKE_BATCH_MAX_SIZE === 8, 'OUTBOX_WAKE_BATCH_MAX_SIZE should be 8')

  let batchNow = 1_750_000_000_000
  const batchDir = join(workDir, 'batch-state')
  const batchStore = new TaskStore(batchDir)
  const batchOutbox = new AssistantOutbox(batchDir, () => batchNow)

  const bt1 = batchStore.createTask({ goal: '实现登录模块', stage: 'implement', executorSessionId: 'w-login' })
  const bt2 = batchStore.createTask({ goal: '调研缓存方案', stage: 'research', executorSessionId: 'w-cache' })

  // 11.1 单条到期保持原样
  const singleText = `[Worker 空闲通知]\ntaskId=${bt1.taskId} | stage=implement | workerSessionId=w-login\n任务目标：实现登录模块`
  batchOutbox.enqueue({
    kind: 'assistant_wake',
    dedupeKey: 'single-1',
    payload: { kind: 'worker_idle', taskId: bt1.taskId, workerSessionId: 'w-login', text: singleText }
  })
  const sentPrompts = []
  const singleRes = await pumpOutboxEntries({
    outbox: batchOutbox,
    store: batchStore,
    resolvePrimarySession: async () => 'primary-1',
    isSessionPrompting: () => false,
    sendPrompt: async (sid, prompt, meta) => {
      sentPrompts.push({ sid, text: prompt[0].text, meta })
    },
    deliverNonWake: async () => 'ok'
  })
  assert(singleRes.promptCalls === 1 && singleRes.deliveredCount === 1, 'single wake should call sendPrompt once and deliver 1')
  assert(sentPrompts[0].text === singleText, 'single due wake must preserve exact original prompt text')
  assert(sentPrompts[0].meta.wakeKind === 'worker_idle', 'single wake should keep original wakeKind')

  // 11.2 多条到期合并为 1 次 sendPrompt，按高优排序（permission_request > watchdog_alert > worker_idle），且全部 markDelivered
  sentPrompts.length = 0
  batchNow += 1000
  batchOutbox.enqueue({
    kind: 'assistant_wake',
    dedupeKey: 'multi-idle-1',
    payload: { kind: 'worker_idle', taskId: bt1.taskId, stage: 'implement', workerSessionId: 'w-login', text: 'login worker finished' }
  })
  batchOutbox.enqueue({
    kind: 'watchdog_alert',
    dedupeKey: 'multi-wd-1',
    payload: { kind: 'watchdog_alert', taskId: bt2.taskId, stage: 'research', workerSessionId: 'w-cache', anomalyKind: 'looping', text: '[Watchdog 巡检告警] looping detected' }
  })
  batchOutbox.enqueue({
    kind: 'assistant_wake',
    dedupeKey: 'multi-perm-1',
    payload: { kind: 'permission_request', taskId: bt1.taskId, workerSessionId: 'w-login', text: '[权限审批] 需要执行 git push' }
  })
  const multiRes = await pumpOutboxEntries({
    outbox: batchOutbox,
    store: batchStore,
    resolvePrimarySession: async () => 'primary-1',
    isSessionPrompting: () => false,
    sendPrompt: async (sid, prompt, meta) => {
      sentPrompts.push({ sid, text: prompt[0].text, meta })
    },
    deliverNonWake: async () => 'ok'
  })
  assert(multiRes.promptCalls === 1 && multiRes.deliveredCount === 3, `expected 1 prompt call & 3 delivered, got ${JSON.stringify(multiRes)}`)
  assert(batchOutbox.summary().pending === 0 && batchOutbox.summary().delivered === 4, 'all 3 batched entries should be marked delivered')
  const batchedText = sentPrompts[0].text
  assert(batchedText.includes('[批量后台唤醒]') && batchedText.includes(bt1.taskId) && batchedText.includes(bt2.taskId), 'batched prompt should include header and all taskIds')
  assert(
    batchedText.indexOf('permission_request') < batchedText.indexOf('watchdog_alert') &&
      batchedText.indexOf('watchdog_alert') < batchedText.indexOf('worker_idle'),
    'batched prompt must order urgent alerts (permission_request -> watchdog_alert) before worker_idle'
  )

  // 纯函数单条直通验证
  const rawEntry = batchOutbox.all()[0]
  assert(buildBatchedWakePrompt([rawEntry]) === singleText, 'buildBatchedWakePrompt with 1 entry should return original text')

  // 11.3 主会话繁忙时整批 defer；投递抛错时整批 markFailed 指数退避，绝不丢消息
  batchNow += 5000
  const failDir = join(workDir, 'batch-fail-state')
  const failOutbox = new AssistantOutbox(failDir, () => batchNow)
  failOutbox.enqueue({ kind: 'assistant_wake', dedupeKey: 'f1', payload: { kind: 'worker_idle', taskId: bt1.taskId, text: 'msg 1' } })
  failOutbox.enqueue({ kind: 'assistant_wake', dedupeKey: 'f2', payload: { kind: 'worker_idle', taskId: bt2.taskId, text: 'msg 2' } })

  // 繁忙 defer
  const busyRes = await pumpOutboxEntries({
    outbox: failOutbox,
    store: batchStore,
    resolvePrimarySession: async () => 'primary-1',
    isSessionPrompting: () => true,
    sendPrompt: async () => {
      throw new Error('should not call sendPrompt when busy')
    },
    deliverNonWake: async () => 'ok'
  })
  assert(busyRes.promptCalls === 0 && busyRes.deferredCount === 2, 'busy primary session should defer whole batch')
  assert(failOutbox.due(batchNow).length === 0, 'deferred entries should not be due immediately')

  // 到期后投递失败 -> 全部 attempts=1 且指数退避（+5000ms）
  batchNow += 4000
  const errRes = await pumpOutboxEntries({
    outbox: failOutbox,
    store: batchStore,
    resolvePrimarySession: async () => 'primary-1',
    isSessionPrompting: () => false,
    sendPrompt: async () => {
      throw new Error('primary session transport error')
    },
    deliverNonWake: async () => 'ok'
  })
  assert(errRes.promptCalls === 1 && errRes.failedCount === 2, 'failed batch send should mark all entries failed for retry')
  const afterFailEntries = failOutbox.all()
  assert(
    afterFailEntries.every((e) => e.status === 'pending' && e.attempts === 1 && e.due > batchNow && e.lastError?.includes('transport error')),
    'all entries in failed batch should be pending with attempts=1 and backoff due'
  )

  // 11.4 超过单批上限 8 条时，只发前 8 条、其余延后
  batchNow += 10_000
  const capDir = join(workDir, 'batch-cap-state')
  const capOutbox = new AssistantOutbox(capDir, () => batchNow)
  for (let i = 0; i < 10; i += 1) {
    capOutbox.enqueue({
      kind: 'assistant_wake',
      dedupeKey: `cap-${i}`,
      payload: { kind: 'worker_idle', taskId: bt1.taskId, text: `item-${i}` }
    })
  }
  const capRes = await pumpOutboxEntries({
    outbox: capOutbox,
    store: batchStore,
    resolvePrimarySession: async () => 'primary-1',
    isSessionPrompting: () => false,
    sendPrompt: async () => {},
    deliverNonWake: async () => 'ok'
  })
  assert(capRes.promptCalls === 1 && capRes.deliveredCount === 8 && capRes.deferredCount === 2, `expected 8 delivered and 2 deferred, got ${JSON.stringify(capRes)}`)

  // 11.5 回归：buildBatchedWakeMeta([permission_request, queue_blocked]) 联动 turnFilter / backgroundTurn 不被误静音
  const permBlockedDir = join(workDir, 'batch-perm-blocked-state')
  const permBlockedOutbox = new AssistantOutbox(permBlockedDir, () => batchNow)
  const permEntry = permBlockedOutbox.enqueue({
    kind: 'assistant_wake',
    dedupeKey: 'perm-1',
    payload: { kind: 'permission_request', taskId: bt1.taskId, text: '需要权限确认' }
  }).entry
  const blockedEntry = permBlockedOutbox.enqueue({
    kind: 'queue_blocked',
    dedupeKey: 'blocked-1',
    payload: { taskId: bt2.taskId, alerts: [{ ticketId: bt1.taskId, status: 'failed' }] }
  }).entry
  const resolvedPermAndBlocked = sortResolvedWakeEntries(
    [resolveWakeEntry(permEntry, batchStore), resolveWakeEntry(blockedEntry, batchStore)].filter(Boolean)
  )
  const permBlockedMeta = buildBatchedWakeMeta(resolvedPermAndBlocked)
  assert(permBlockedMeta.wakeKind === 'permission_request', `expected permission_request wakeKind, got ${permBlockedMeta.wakeKind}`)
  assert(
    isInternalWorkerCoordinationTurn(
      { source: permBlockedMeta.source, wakeKind: permBlockedMeta.wakeKind },
      { calledTaskDispatch: true }
    ) === false,
    'batched permission_request + queue_blocked must never be muted by turnFilter'
  )
  const permBlockedTrigger = {
    ...normalTrigger,
    wakeMeta: { kind: permBlockedMeta.wakeKind, summary: permBlockedMeta.wakeLabel }
  }
  assert(
    isSilentBackgroundOrchestrationTurn(permBlockedTrigger, [permBlockedTrigger, dispatchTool, placeholderAgent]) === false,
    'batched permission_request + queue_blocked must never be silently folded in desktop UI'
  )

  // 11.6 回归：sendPrompt 成功后若 markReadyNotified 抛错，不得误触发 markFailedBatch 导致整批重投
  const postSendDir = join(workDir, 'batch-post-send-state')
  const postSendStore = new TaskStore(postSendDir)
  const postSendOutbox = new AssistantOutbox(postSendDir, () => batchNow)
  const upTask = postSendStore.createTask({ goal: '上游任务' })
  const downTask = postSendStore.createTask({ goal: '下游任务', dependsOn: [upTask.taskId] })
  postSendStore.transitionTask(upTask.taskId, 'done')
  const readyTask = postSendStore.getTask(downTask.taskId)
  postSendOutbox.enqueue({
    kind: 'queue_wake',
    dedupeKey: `post-send-${readyTask.taskId}`,
    payload: { taskId: readyTask.taskId, readyAt: readyTask.readyAt }
  })
  let postSendPromptCalls = 0
  const postSendRes = await pumpOutboxEntries({
    outbox: postSendOutbox,
    store: {
      getTask: (id) => postSendStore.getTask(id),
      queueTokenFor: (t) => postSendStore.queueTokenFor(t),
      markReadyNotified: () => {
        throw new Error('simulated markReadyNotified disk error')
      }
    },
    resolvePrimarySession: async () => 'primary-1',
    isSessionPrompting: () => false,
    sendPrompt: async () => {
      postSendPromptCalls += 1
    },
    deliverNonWake: async () => 'ok'
  })
  assert(
    postSendPromptCalls === 1 && postSendRes.deliveredCount === 1 && postSendRes.failedCount === 0,
    `markReadyNotified error after sendPrompt must not mark batch failed: ${JSON.stringify(postSendRes)}`
  )
  assert(postSendOutbox.summary().delivered === 1 && postSendOutbox.summary().pending === 0, 'entry must remain delivered after sendPrompt succeeds')

  // 12. P1：轻量语义 Watchdog（Fast Path stalled / looping / repeated_failures / long_running，正常不误报，冷却防刷屏，Outbox 告警入队）
  const watchdogMod = await import(pathToFileURL(bundle('src/main/assistant/watchdog.ts', 'watchdog.mjs')).href)
  const {
    diagnoseWorkerHealth,
    AssistantWatchdog,
    WATCHDOG_STALLED_THRESHOLD_MS,
    WATCHDOG_LONG_RUNNING_THRESHOLD_MS,
    WATCHDOG_COOLDOWN_MS
  } = watchdogMod

  const wdNow = 1_760_000_000_000

  // 12.1 stalled：超过 4 分钟无新事件
  const stalledDiag = diagnoseWorkerHealth({
    taskId: 'task_stalled',
    goal: '实现支付接口',
    stage: 'implement',
    workerSessionId: 'w-stalled',
    now: wdNow,
    workingStartedAt: wdNow - WATCHDOG_STALLED_THRESHOLD_MS - 30_000,
    taskUpdatedAt: wdNow - WATCHDOG_STALLED_THRESHOLD_MS - 30_000,
    prompting: true,
    live: true,
    items: [
      { id: 'u1', kind: 'user', at: wdNow - WATCHDOG_STALLED_THRESHOLD_MS - 20_000, text: 'start' }
    ]
  })
  assert(!stalledDiag.healthy && stalledDiag.anomalyKind === 'stalled' && stalledDiag.severity !== 'ok', `expected stalled diagnosis, got ${JSON.stringify(stalledDiag)}`)

  // 12.2 looping：最近 12 条中相同工具+相同目标参数重复执行 >= 4 次
  const loopItems = Array.from({ length: 4 }, (_, idx) => ({
    id: `t-loop-${idx}`,
    kind: 'tool',
    at: wdNow - (4 - idx) * 10_000,
    toolCall: {
      toolCallId: `tc-${idx}`,
      title: 'read',
      kind: 'read',
      status: 'completed',
      rawInput: { path: 'src/main/assistant/taskCoordinator.ts' }
    }
  }))
  const loopDiag = diagnoseWorkerHealth({
    taskId: 'task_loop',
    goal: '分析任务协调器',
    stage: 'research',
    workerSessionId: 'w-loop',
    now: wdNow,
    workingStartedAt: wdNow - 60_000,
    taskUpdatedAt: wdNow - 10_000,
    prompting: true,
    live: true,
    items: loopItems
  })
  assert(!loopDiag.healthy && loopDiag.anomalyKind === 'looping' && loopDiag.severity !== 'ok', `expected looping diagnosis, got ${JSON.stringify(loopDiag)}`)

  // 12.3 repeated_failures：连续同类工具高频失败 >= 4 次
  const failItems = Array.from({ length: 4 }, (_, idx) => ({
    id: `t-fail-${idx}`,
    kind: 'tool',
    at: wdNow - (4 - idx) * 8_000,
    toolCall: {
      toolCallId: `tf-${idx}`,
      title: 'bash',
      kind: 'execute',
      status: 'failed',
      rawInput: { command: `npm test -- case-${idx}` }
    }
  }))
  const failDiag = diagnoseWorkerHealth({
    taskId: 'task_fail',
    goal: '修复单元测试',
    stage: 'implement',
    workerSessionId: 'w-fail',
    now: wdNow,
    workingStartedAt: wdNow - 60_000,
    taskUpdatedAt: wdNow - 8_000,
    prompting: true,
    live: true,
    items: failItems
  })
  assert(!failDiag.healthy && failDiag.anomalyKind === 'repeated_failures', `expected repeated_failures diagnosis, got ${JSON.stringify(failDiag)}`)

  // 12.4 long_running：持续 working > 12 分钟且最近 6 条工具无编辑/测试等有效收口
  const longItems = Array.from({ length: 6 }, (_, idx) => ({
    id: `t-long-${idx}`,
    kind: 'tool',
    at: wdNow - (6 - idx) * 15_000,
    toolCall: {
      toolCallId: `tl-${idx}`,
      title: 'read',
      kind: 'read',
      status: 'completed',
      rawInput: { path: `src/file-${idx}.ts` }
    }
  }))
  const longDiag = diagnoseWorkerHealth({
    taskId: 'task_long',
    goal: '重构主流程',
    stage: 'implement',
    workerSessionId: 'w-long',
    now: wdNow,
    workingStartedAt: wdNow - WATCHDOG_LONG_RUNNING_THRESHOLD_MS - 60_000,
    taskUpdatedAt: wdNow - 15_000,
    prompting: true,
    live: true,
    items: longItems
  })
  assert(!longDiag.healthy && longDiag.anomalyKind === 'long_running', `expected long_running diagnosis, got ${JSON.stringify(longDiag)}`)

  // 12.5 正常推进的 Worker 不误报（近期有不同文件 read + edit + 成功测试）
  const healthyItems = [
    { id: 'h1', kind: 'tool', at: wdNow - 50_000, toolCall: { toolCallId: 'hc1', title: 'read', kind: 'read', status: 'completed', rawInput: { path: 'src/a.ts' } } },
    { id: 'h2', kind: 'tool', at: wdNow - 35_000, toolCall: { toolCallId: 'hc2', title: 'edit', kind: 'edit', status: 'completed', rawInput: { path: 'src/a.ts' } } },
    { id: 'h3', kind: 'tool', at: wdNow - 15_000, toolCall: { toolCallId: 'hc3', title: 'bash', kind: 'execute', status: 'completed', rawInput: { command: 'npm run typecheck' } } }
  ]
  const healthyDiag = diagnoseWorkerHealth({
    taskId: 'task_ok',
    goal: '正常推进任务',
    stage: 'implement',
    workerSessionId: 'w-ok',
    now: wdNow,
    workingStartedAt: wdNow - 100_000,
    taskUpdatedAt: wdNow - 15_000,
    prompting: true,
    live: true,
    items: healthyItems
  })
  assert(healthyDiag.healthy === true && healthyDiag.severity === 'ok', `healthy worker should not trigger alert: ${JSON.stringify(healthyDiag)}`)

  // 12.5.1 回归：waiting_permission 不误报 stalled；长耗时命令工具放宽至 2x stalledMs 并在超 2x 后注明工具名
  const waitPermDiag = diagnoseWorkerHealth({
    taskId: 'task_wait_perm',
    goal: '等待审批任务',
    stage: 'implement',
    workerSessionId: 'w-perm',
    now: wdNow,
    workingStartedAt: wdNow - WATCHDOG_STALLED_THRESHOLD_MS * 3,
    taskUpdatedAt: wdNow - WATCHDOG_STALLED_THRESHOLD_MS * 3,
    prompting: true,
    live: true,
    monitorEntry: {
      runState: 'waiting_permission',
      currentTool: 'bash',
      lastActivityAt: wdNow - WATCHDOG_STALLED_THRESHOLD_MS * 3
    },
    items: []
  })
  assert(
    waitPermDiag.anomalyKind !== 'stalled',
    `waiting_permission worker must not be flagged as stalled: ${JSON.stringify(waitPermDiag)}`
  )

  const longCmdWithin2x = diagnoseWorkerHealth({
    taskId: 'task_cmd_ok',
    goal: '执行全量构建',
    stage: 'verify',
    workerSessionId: 'w-cmd',
    now: wdNow,
    workingStartedAt: wdNow - WATCHDOG_STALLED_THRESHOLD_MS - 60_000,
    taskUpdatedAt: wdNow - WATCHDOG_STALLED_THRESHOLD_MS - 60_000,
    prompting: true,
    live: true,
    monitorEntry: {
      runState: 'prompting',
      currentTool: 'bash',
      lastActivityAt: wdNow - WATCHDOG_STALLED_THRESHOLD_MS - 60_000
    },
    items: []
  })
  assert(
    longCmdWithin2x.healthy === true,
    `long-running command tool within 2x stalledMs should not trigger stalled: ${JSON.stringify(longCmdWithin2x)}`
  )

  const longCmdOver2x = diagnoseWorkerHealth({
    taskId: 'task_cmd_stalled',
    goal: '执行卡死命令',
    stage: 'verify',
    workerSessionId: 'w-cmd-2',
    now: wdNow,
    workingStartedAt: wdNow - WATCHDOG_STALLED_THRESHOLD_MS * 2 - 30_000,
    taskUpdatedAt: wdNow - WATCHDOG_STALLED_THRESHOLD_MS * 2 - 30_000,
    prompting: true,
    live: true,
    monitorEntry: {
      runState: 'prompting',
      currentTool: 'bash',
      lastActivityAt: wdNow - WATCHDOG_STALLED_THRESHOLD_MS * 2 - 30_000
    },
    items: []
  })
  assert(
    !longCmdOver2x.healthy && longCmdOver2x.anomalyKind === 'stalled' && longCmdOver2x.summary.includes('bash'),
    `long-running command tool over 2x stalledMs should trigger stalled and mention currentTool: ${JSON.stringify(longCmdOver2x)}`
  )

  // 12.5.2 回归：分页 read 同一大文件不误报 looping；多次正常 edit 同一文件不同内容不误报 looping
  const pagedReadItems = Array.from({ length: 5 }, (_, idx) => ({
    id: `pr-${idx}`,
    kind: 'tool',
    at: wdNow - (5 - idx) * 8_000,
    toolCall: {
      toolCallId: `prc-${idx}`,
      title: 'read',
      kind: 'read',
      status: 'completed',
      rawInput: { path: 'src/largeFile.ts', offset: idx * 200 + 1, limit: 200 }
    }
  }))
  const pagedReadDiag = diagnoseWorkerHealth({
    taskId: 'task_paged_read',
    goal: '分页阅读大文件',
    stage: 'research',
    workerSessionId: 'w-paged',
    now: wdNow,
    workingStartedAt: wdNow - 60_000,
    taskUpdatedAt: wdNow - 8_000,
    prompting: true,
    live: true,
    items: pagedReadItems
  })
  assert(
    pagedReadDiag.healthy === true,
    `paged read of same large file must not trigger looping: ${JSON.stringify(pagedReadDiag)}`
  )

  const multiEditItems = Array.from({ length: 5 }, (_, idx) => ({
    id: `me-${idx}`,
    kind: 'tool',
    at: wdNow - (5 - idx) * 8_000,
    toolCall: {
      toolCallId: `mec-${idx}`,
      title: 'edit',
      kind: 'edit',
      status: 'completed',
      rawInput: {
        path: 'src/main/assistant/taskCoordinator.ts',
        edits: [{ oldText: `old_${idx}`, newText: `new_${idx}` }]
      }
    }
  }))
  const multiEditDiag = diagnoseWorkerHealth({
    taskId: 'task_multi_edit',
    goal: '多处修改同一文件',
    stage: 'implement',
    workerSessionId: 'w-edit',
    now: wdNow,
    workingStartedAt: wdNow - 60_000,
    taskUpdatedAt: wdNow - 8_000,
    prompting: true,
    live: true,
    items: multiEditItems
  })
  assert(
    multiEditDiag.healthy === true,
    `multiple distinct edits on same file must not trigger looping: ${JSON.stringify(multiEditDiag)}`
  )

  // 12.6 AssistantWatchdog 冷却防刷屏 + Outbox 入队 + 退出 working 自动清理冷却
  let wdClock = wdNow
  const wdDir = join(workDir, 'watchdog-state')
  const wdStore = new TaskStore(wdDir)
  const wdOutbox = new AssistantOutbox(wdDir, () => wdClock)
  const wdTask = wdStore.createTask({ goal: '后台数据处理', stage: 'implement', executorSessionId: 'w-data' })
  wdStore.transitionTask(wdTask.taskId, 'working', {
    executorSessionId: 'w-data',
    attempt: { count: 1, lastRequestId: 'r-wd', startedAt: wdClock - WATCHDOG_STALLED_THRESHOLD_MS - 60_000 }
  })

  let alertCallbackCount = 0
  const wdInstance = new AssistantWatchdog({
    getWorkingTasks: () => wdStore.activeTasks().filter((t) => t.status === 'working'),
    readSessionSnapshot: (task, now) => ({
      taskId: task.taskId,
      goal: task.goal,
      stage: task.stage,
      workerSessionId: task.executorSessionId,
      now,
      workingStartedAt: wdNow - WATCHDOG_STALLED_THRESHOLD_MS - 60_000,
      taskUpdatedAt: wdNow - WATCHDOG_STALLED_THRESHOLD_MS - 60_000,
      prompting: true,
      live: true,
      items: []
    }),
    outbox: wdOutbox,
    onAlertEnqueued: () => {
      alertCallbackCount += 1
    },
    now: () => wdClock,
    cooldownMs: WATCHDOG_COOLDOWN_MS
  })

  // 第 1 次巡检：检出 stalled 并入队 watchdog_alert
  const tick1 = await wdInstance.tick()
  assert(tick1.checked === 1 && tick1.anomalies === 1 && tick1.enqueued === 1, `tick1 expected 1 enqueued, got ${JSON.stringify(tick1)}`)
  assert(alertCallbackCount === 1, 'onAlertEnqueued should fire once')
  const wdEntries = wdOutbox.all()
  assert(
    wdEntries.length === 1 &&
      wdEntries[0].kind === 'watchdog_alert' &&
      String(wdEntries[0].payload.text).includes('[Watchdog 巡检告警]') &&
      String(wdEntries[0].payload.text).includes('mir_read_agent'),
    'watchdog should enqueue watchdog_alert into outbox with structured text'
  )

  // 冷却期内（+2 分钟）再次巡检：必须抑制，不重复入队
  wdClock += 2 * 60 * 1000
  const tick2 = await wdInstance.tick()
  assert(tick2.anomalies === 1 && tick2.enqueued === 0 && tick2.suppressedByCooldown === 1, `tick2 should be suppressed by cooldown, got ${JSON.stringify(tick2)}`)
  assert(wdOutbox.all().length === 1, 'no duplicate watchdog_alert during cooldown')

  // 超过冷却期（+8 分钟）后再次巡检：允许再次告警
  wdClock += WATCHDOG_COOLDOWN_MS + 1000
  const tick3 = await wdInstance.tick()
  assert(tick3.enqueued === 1 && wdOutbox.all().length === 2, `tick3 after cooldown should enqueue again, got ${JSON.stringify(tick3)}`)

  // 任务退出 working 后再次巡检：自动清理冷却记录
  wdStore.transitionTask(wdTask.taskId, 'done', { summary: 'completed' })
  const tick4 = await wdInstance.tick()
  assert(tick4.checked === 0 && wdInstance.getCooldownCount() === 0, 'cooldown records should be cleaned after task exits working')
  wdInstance.dispose()

  // 13. 分支会话自动归档宽限期 + 查看态保护 + trimPerAgent 优先淘汰已归档条目
  // 13.1 验证 src/main/acp/history.ts 的 trimPerAgent 优先淘汰 archived === true
  const historyMod = await import(
    pathToFileURL(
      bundle('src/main/acp/history.ts', 'history.mjs', [
        `--alias:electron=${electronStubPath}`,
        '--banner:js=import { createRequire as __mirCreateRequire } from "node:module"; const require = __mirCreateRequire(import.meta.url);'
      ])
    ).href
  )
  const { trimPerAgent } = historyMod

  const trimNow = 1_700_000_000_000
  const syntheticEntries = []
  // 插入 495 条已归档旧会话与 20 条未归档会话（总计 515 条 > MAX_PER_AGENT=500）
  for (let i = 0; i < 495; i += 1) {
    syntheticEntries.push({
      agentId: 'mir-harness',
      sessionId: `arch-${i}`,
      cwd: '/tmp/a',
      role: 'assistant-branch',
      createdAt: trimNow - 10_000 - i,
      lastActiveAt: trimNow - 1000 - i,
      archived: true
    })
  }
  for (let i = 0; i < 20; i += 1) {
    syntheticEntries.push({
      agentId: 'mir-harness',
      sessionId: `active-${i}`,
      cwd: '/tmp/b',
      role: 'assistant-branch',
      createdAt: trimNow - 500_000 - i,
      lastActiveAt: trimNow - 200_000 - i, // 故意让未归档条目 lastActiveAt 更旧，验证不会被已归档条目挤出
      archived: false
    })
  }
  const trimmed = trimPerAgent(syntheticEntries)
  assert(trimmed.length === 500, `trimPerAgent should keep 500 entries, got ${trimmed.length}`)
  const keptActiveCount = trimmed.filter((e) => !e.archived).length
  assert(keptActiveCount === 20, `trimPerAgent should preserve all 20 unarchived entries, got ${keptActiveCount}`)

  // 13.2 验证 runBranchAutoArchiveSweep 宽限期、viewing 保护与 BRANCH_KEEP_RECENT 保底
  const { runBranchAutoArchiveSweep, BRANCH_AUTO_ARCHIVE_GRACE_MS, BRANCH_KEEP_RECENT } = coordinatorMod

  const sweepNow = 1_700_100_000_000
  const makeBranch = (idx, opts = {}) => {
    const sid = `branch-${idx}`
    const closedAt = opts.closedAt ?? sweepNow - BRANCH_AUTO_ARCHIVE_GRACE_MS - 60_000 - idx * 1000
    const lastActiveAt = opts.lastActiveAt ?? closedAt
    return {
      task: {
        status: opts.status ?? 'done',
        executorSessionId: sid,
        executorAgentId: 'mir-harness',
        closedAt,
        updatedAt: closedAt
      },
      hist: {
        agentId: 'mir-harness',
        sessionId: sid,
        role: opts.role ?? 'assistant-branch',
        lastActiveAt,
        archived: false
      }
    }
  }

  // 场景 A：任务刚标 done（宽限期内）不归档
  const justDone = makeBranch(1, { closedAt: sweepNow - 10_000 })
  const extraBranchesA = Array.from({ length: BRANCH_KEEP_RECENT }, (_, i) =>
    makeBranch(10 + i, { closedAt: sweepNow - 1000 - i })
  )
  const archivedA = []
  runBranchAutoArchiveSweep({
    tasks: [justDone.task, ...extraBranchesA.map((b) => b.task)],
    history: [justDone.hist, ...extraBranchesA.map((b) => b.hist)],
    now: sweepNow,
    archiveSession: (_a, sid) => archivedA.push(sid)
  })
  assert(!archivedA.includes('branch-1'), 'branch just marked done within grace period must not be archived')

  // 场景 B：超过宽限期但用户正在查看（currentViewingSessionId）不归档
  const viewingOld = makeBranch(2)
  const extraBranchesB = Array.from({ length: BRANCH_KEEP_RECENT }, (_, i) =>
    makeBranch(20 + i, { closedAt: sweepNow - 1000 - i })
  )
  const archivedB = []
  runBranchAutoArchiveSweep({
    tasks: [viewingOld.task, ...extraBranchesB.map((b) => b.task)],
    history: [viewingOld.hist, ...extraBranchesB.map((b) => b.hist)],
    now: sweepNow,
    currentViewingSessionId: 'branch-2',
    archiveSession: (_a, sid) => archivedB.push(sid)
  })
  assert(!archivedB.includes('branch-2'), 'branch currently being viewed must not be archived even past grace period')

  // 场景 C：超过宽限期、不在查看、且超出 BRANCH_KEEP_RECENT（5 条）时自动归档；前 5 条保底保留
  const oldPool = Array.from({ length: BRANCH_KEEP_RECENT + 2 }, (_, i) =>
    makeBranch(30 + i, {
      closedAt: sweepNow - BRANCH_AUTO_ARCHIVE_GRACE_MS - (i + 1) * 60_000
    })
  )
  const archivedC = []
  runBranchAutoArchiveSweep({
    tasks: oldPool.map((b) => b.task),
    history: oldPool.map((b) => b.hist),
    now: sweepNow,
    archiveSession: (_a, sid) => archivedC.push(sid)
  })
  assert(
    archivedC.length === 2 && archivedC.includes(`branch-${30 + BRANCH_KEEP_RECENT}`) && archivedC.includes(`branch-${30 + BRANCH_KEEP_RECENT + 1}`),
    `expected oldest 2 branches beyond BRANCH_KEEP_RECENT=${BRANCH_KEEP_RECENT} to be archived, got ${JSON.stringify(archivedC)}`
  )

  // 11. 顶层需求单 + 任务树 rollup 汇总 + 子任务联动父任务 updatedAt + 向后兼容 + relatedTaskIds
  const treeDir = join(workDir, 'task-tree-state')
  mkdirSync(treeDir, { recursive: true })
  // 11.1 向后兼容：旧版无 kind / relatedTaskIds 字段的 tasks.json（version: 1）应正常加载
  writeFileSync(
    join(treeDir, 'tasks.json'),
    JSON.stringify({
      version: 1,
      tasks: [
        {
          taskId: 'task_legacy_1',
          goal: '旧版任务',
          acceptance: '',
          stage: 'implement',
          parentTaskId: null,
          status: 'open',
          waitingOn: 'assistant',
          executorAgentId: 'mir-harness',
          executorSessionId: null,
          executorCwd: null,
          dependsOn: [],
          dependencyAlerts: [],
          readyAt: null,
          readyNotifiedAt: null,
          checklist: [],
          blockedReason: '',
          attention: null,
          attempt: { count: 0, lastRequestId: null, startedAt: null, confirmedAt: null },
          lastTurn: null,
          resolution: null,
          failure: null,
          recoveryCount: 0,
          revision: 1,
          history: [],
          createdAt: 1000,
          updatedAt: 1000,
          closedAt: null
        }
      ]
    })
  )
  const treeStore = new TaskStore(treeDir)
  const legacyTask = treeStore.getTask('task_legacy_1')
  assert(legacyTask && legacyTask.kind === undefined && legacyTask.relatedTaskIds === undefined, 'legacy task without kind/relatedTaskIds should load cleanly')
  assert(treeStore.toView(legacyTask).rollup === undefined, 'legacy task without children or requirement kind should have undefined rollup')

  // 11.2 顶层需求单（requirement）即使暂无子任务也应生成空 rollup
  const reqA = treeStore.createTask({
    goal: '需求 A：登录重构',
    acceptance: '单测与集成验证通过',
    kind: 'requirement'
  })
  const reqB = treeStore.createTask({
    goal: '需求 B：权限重构',
    kind: 'requirement'
  })
  const reqAViewEmpty = treeStore.toView(reqA)
  assert(reqA.kind === 'requirement', 'reqA should preserve kind=requirement')
  assert(reqAViewEmpty.rollup && reqAViewEmpty.rollup.totalSteps === 0 && reqAViewEmpty.rollup.stages.length === 5, 'requirement task should always have rollup with 5 stages')

  // 11.3 子任务创建与状态流转应联动更新父任务 updatedAt，并正确汇总 rollup 与 worktreePath
  // 故意把 reqA.updatedAt 设为较早时间，验证子任务创建/流转会推高父任务 updatedAt
  const oldParentUpdatedAt = reqA.updatedAt - 5000
  const reqARaw = treeStore.getTask(reqA.taskId)
  // 通过直接写入再重载确保时间戳差异可测
  const stepResearch = treeStore.createTask({
    goal: '调研登录模块',
    kind: 'step',
    stage: 'research',
    parentTaskId: reqA.taskId,
    executorSessionId: 'sess-res-1',
    executorCwd: '/repo/main'
  })
  const stepImpl = treeStore.createTask({
    goal: '实现登录改造',
    kind: 'step',
    stage: 'implement',
    parentTaskId: reqA.taskId,
    executorSessionId: 'sess-impl-1',
    executorCwd: '/tmp/mir-wt-demo-login'
  })
  const stepVerify = treeStore.createTask({
    goal: '独立验收',
    kind: 'step',
    stage: 'verify',
    parentTaskId: reqA.taskId
  })
  assert(
    treeStore.getTask(reqA.taskId).updatedAt >= stepVerify.createdAt && reqARaw.updatedAt > oldParentUpdatedAt,
    'creating child tasks should bump parent updatedAt'
  )

  treeStore.transitionTask(stepResearch.taskId, 'done', { summary: '调研完成' })
  treeStore.transitionTask(stepImpl.taskId, 'working', { waitingOn: 'worker' })
  treeStore.transitionTask(stepVerify.taskId, 'blocked', { blockedReason: '等待实现完成' })
  const parentAfterTransition = treeStore.getTask(reqA.taskId)
  assert(parentAfterTransition.updatedAt >= treeStore.getTask(stepVerify.taskId).updatedAt, 'transitioning child should bump parent updatedAt')

  const reqAView = treeStore.toView(parentAfterTransition)
  assert(reqAView.rollup, 'reqAView should have rollup')
  assert(reqAView.rollup.totalSteps === 3, `expected totalSteps=3, got ${reqAView.rollup.totalSteps}`)
  assert(reqAView.rollup.doneCount === 1 && reqAView.rollup.workingCount === 1 && reqAView.rollup.blockedCount === 1, 'rollup status counts should match')
  assert(reqAView.rollup.openCount === 0 && reqAView.rollup.failedCount === 0 && reqAView.rollup.cancelledCount === 0, 'rollup zero counts should match')
  assert(reqAView.rollup.activeSessions.length === 3, 'rollup activeSessions should include child steps')
  const implSess = reqAView.rollup.activeSessions.find((s) => s.taskId === stepImpl.taskId)
  assert(implSess && implSess.worktreePath === '/tmp/mir-wt-demo-login' && implSess.sessionId === 'sess-impl-1', 'rollup activeSession should extract worktreePath')
  const researchStage = reqAView.rollup.stages.find((st) => st.stage === 'research')
  const implStage = reqAView.rollup.stages.find((st) => st.stage === 'implement')
  const verifyStage = reqAView.rollup.stages.find((st) => st.stage === 'verify')
  assert(researchStage?.total === 1 && researchStage?.done === 1, 'research stage rollup should match')
  assert(implStage?.total === 1 && implStage?.working === 1, 'implement stage rollup should match')
  assert(verifyStage?.total === 1 && verifyStage?.blocked === 1, 'verify stage rollup should match')

  // 11.4 relatedTaskIds 创建、更新与持久化
  const releaseTask = treeStore.createTask({
    goal: '合并发版 A+B',
    kind: 'step',
    stage: 'release',
    relatedTaskIds: [reqA.taskId, reqB.taskId, reqA.taskId]
  })
  assert(
    Array.isArray(releaseTask.relatedTaskIds) &&
      releaseTask.relatedTaskIds.length === 2 &&
      releaseTask.relatedTaskIds.includes(reqA.taskId) &&
      releaseTask.relatedTaskIds.includes(reqB.taskId),
    'relatedTaskIds should deduplicate and persist on create'
  )
  const updatedRelease = treeStore.updateTask(releaseTask.taskId, { relatedTaskIds: [reqB.taskId] })
  assert(
    updatedRelease.relatedTaskIds?.length === 1 && updatedRelease.relatedTaskIds[0] === reqB.taskId,
    'relatedTaskIds should update cleanly'
  )
  const reloadedTreeStore = new TaskStore(treeDir)
  assert(
    reloadedTreeStore.getTask(releaseTask.taskId)?.relatedTaskIds?.[0] === reqB.taskId,
    'reloaded store should preserve relatedTaskIds'
  )

  // 12. 顶层需求 Task（kind: 'requirement'）状态父子联动 & 重启恢复豁免
  const syncDir = join(workDir, 'req-sync-state')
  const syncStore = new TaskStore(syncDir)
  const topReq = syncStore.createTask({
    goal: '顶层需求：状态父子联动',
    kind: 'requirement',
    stage: 'research',
    acceptance: '所有子步骤完成后人工验收关单'
  })
  assert(topReq.status === 'open' && topReq.waitingOn === 'assistant', 'topReq should start open/assistant')

  const child1 = syncStore.createTask({
    goal: '子步骤 1：调研',
    kind: 'step',
    stage: 'research',
    parentTaskId: topReq.taskId
  })
  const child2 = syncStore.createTask({
    goal: '子步骤 2：实现',
    kind: 'step',
    stage: 'implement',
    parentTaskId: topReq.taskId
  })
  assert(syncStore.getTask(topReq.taskId).status === 'open', 'topReq should stay open before children start working')

  // 12.1 派发子步骤 working -> 父需求自动联动为 working
  syncStore.transitionTask(child1.taskId, 'working', {
    executorSessionId: 'worker-c1',
    waitingOn: 'worker',
    attempt: { count: 1, lastRequestId: 'req_c1', startedAt: Date.now() }
  })
  const parentWorking = syncStore.getTask(topReq.taskId)
  assert(
    parentWorking.status === 'working' && parentWorking.waitingOn === 'worker',
    `topReq should auto-transition to working/worker, got ${parentWorking.status}/${parentWorking.waitingOn}`
  )
  const revAfterFirstWorking = parentWorking.revision
  const historyLenAfterFirstWorking = parentWorking.history.length

  // 12.2 另一个子步骤也进入 working -> 幂等防刷屏，不重复写 history
  syncStore.transitionTask(child2.taskId, 'working', {
    executorSessionId: 'worker-c2',
    waitingOn: 'worker',
    attempt: { count: 1, lastRequestId: 'req_c2', startedAt: Date.now() }
  })
  const parentStillWorking = syncStore.getTask(topReq.taskId)
  assert(
    parentStillWorking.revision === revAfterFirstWorking &&
      parentStillWorking.history.length === historyLenAfterFirstWorking,
    'reconcileParentRequirement should be idempotent when status/waitingOn unchanged'
  )

  // 12.3 重启恢复豁免：子步骤因进程退出回退 open（或模拟重启恢复后重新汇总），编排型父需求不计入 recoveryCount 且可正确回到 open
  // 模拟重启：child1 / child2 先回到 open，再重新 reconcileParentRequirement
  syncStore.bumpRecovery(child1.taskId)
  syncStore.transitionTask(child1.taskId, 'open', { actor: 'system', reason: '模拟重启恢复' })
  syncStore.bumpRecovery(child2.taskId)
  syncStore.transitionTask(child2.taskId, 'open', { actor: 'system', reason: '模拟重启恢复' })
  syncStore.reconcileParentRequirement(topReq.taskId)
  const parentAfterRestart = syncStore.getTask(topReq.taskId)
  assert(
    parentAfterRestart.recoveryCount === 0,
    `orchestrator requirement should not increment recoveryCount on restart, got ${parentAfterRestart.recoveryCount}`
  )
  // 子步骤处于 open（非 working、非 blocked、非全部终态），父需求保持当前状态或继续推进；再次派发后仍可正常联动
  syncStore.transitionTask(child1.taskId, 'working', { executorSessionId: 'worker-c1', waitingOn: 'worker' })
  assert(syncStore.getTask(topReq.taskId).status === 'working', 'topReq should be working when child1 resumes')

  // 12.4 子步骤阻塞（且无其他 working 子步骤）-> 父需求联动 blocked；子步骤恢复 working -> 父需求自动恢复 working
  syncStore.transitionTask(child1.taskId, 'blocked', { waitingOn: 'user', blockedReason: '等待用户确认' })
  const parentBlocked = syncStore.getTask(topReq.taskId)
  assert(
    parentBlocked.status === 'blocked' && parentBlocked.waitingOn === 'user',
    `topReq should become blocked/user, got ${parentBlocked.status}/${parentBlocked.waitingOn}`
  )
  syncStore.transitionTask(child1.taskId, 'open', { actor: 'user', reason: '用户已确认' })
  syncStore.transitionTask(child1.taskId, 'working', { executorSessionId: 'worker-c1', waitingOn: 'worker' })
  const parentResumed = syncStore.getTask(topReq.taskId)
  assert(
    parentResumed.status === 'working' && parentResumed.waitingOn === 'worker',
    `topReq should recover from blocked to working/worker, got ${parentResumed.status}/${parentResumed.waitingOn}`
  )

  // 12.5 所有子步骤全部 done -> 父需求不自动关单，而是回到 open（waitingOn='assistant'）等待验收关单
  syncStore.transitionTask(child1.taskId, 'done', { summary: '调研完成' })
  assert(syncStore.getTask(topReq.taskId).status === 'working', 'topReq should stay working while child2 is open')
  syncStore.transitionTask(child2.taskId, 'working', { executorSessionId: 'worker-c2', waitingOn: 'worker' })
  syncStore.transitionTask(child2.taskId, 'done', { summary: '实现完成' })
  const parentReadyToClose = syncStore.getTask(topReq.taskId)
  assert(
    parentReadyToClose.status === 'open' && parentReadyToClose.waitingOn === 'assistant',
    `topReq should return to open/assistant when all children are terminal, got ${parentReadyToClose.status}/${parentReadyToClose.waitingOn}`
  )

  // 13. buildDispatchParentHint & buildWorkerIdleText 父子归口软检测与引导校验
  const { buildDispatchParentHint, buildWorkerIdleText } = coordinatorMod

  // 13.1 单点任务不误触发（仅有当前 1 个无 parent 的非 requirement 任务，且无未终态 requirement）
  const hintSingle = buildDispatchParentHint({
    isNewTask: true,
    taskId: 'task_single_1',
    kind: 'step',
    parentTaskId: null,
    activeTasks: [
      { taskId: 'task_single_1', goal: '修改单行文案', kind: 'step', status: 'working', parentTaskId: null, updatedAt: 100 },
      { taskId: 'req_done_1', goal: '已完成旧需求', kind: 'requirement', status: 'done', parentTaskId: null, updatedAt: 50 }
    ]
  })
  assert(hintSingle === undefined, `single standalone task should not trigger parentHint, got: ${hintSingle}`)

  // 13.2 已传 parentTaskId 不触发（即使热存存在多个 requirement 与孤儿任务）
  const hintWithParent = buildDispatchParentHint({
    isNewTask: true,
    taskId: 'task_child_1',
    kind: 'step',
    parentTaskId: 'req_open_1',
    activeTasks: [
      { taskId: 'req_open_1', goal: '核心需求', kind: 'requirement', status: 'open', parentTaskId: null, updatedAt: 200 },
      { taskId: 'task_orphan_1', goal: '孤儿任务1', kind: 'step', status: 'working', parentTaskId: null, updatedAt: 150 },
      { taskId: 'task_orphan_2', goal: '孤儿任务2', kind: 'step', status: 'working', parentTaskId: null, updatedAt: 160 }
    ]
  })
  assert(hintWithParent === undefined, `task with parentTaskId should not trigger parentHint, got: ${hintWithParent}`)

  // 13.3 信号 A 触发：热存中存在未终态 requirement
  const hintSignalA = buildDispatchParentHint({
    isNewTask: true,
    taskId: 'task_unlinked_a',
    kind: 'step',
    parentTaskId: null,
    activeTasks: [
      { taskId: 'req_open_1', goal: '用户中心改版需求', kind: 'requirement', status: 'open', parentTaskId: null, updatedAt: 300 },
      { taskId: 'task_unlinked_a', goal: '修改头像组件', kind: 'step', status: 'working', parentTaskId: null, updatedAt: 310 }
    ]
  })
  assert(
    typeof hintSignalA === 'string' && hintSignalA.includes('req_open_1') && hintSignalA.includes('mir_task(action="update"'),
    `signal A should trigger parentHint with req_open_1, got: ${hintSignalA}`
  )

  // 13.4 信号 B 触发：热存中存在 >= 2 个未终态、无 parentTaskId 且非 requirement 的平级活跃任务（含本次）
  const hintSignalB = buildDispatchParentHint({
    isNewTask: true,
    taskId: 'task_peer_2',
    kind: 'step',
    parentTaskId: null,
    activeTasks: [
      { taskId: 'task_peer_1', goal: '后端接口改造', kind: 'step', status: 'working', parentTaskId: null, updatedAt: 400 },
      { taskId: 'task_peer_2', goal: '前端联调改造', kind: 'step', status: 'working', parentTaskId: null, updatedAt: 410 }
    ]
  })
  assert(
    typeof hintSignalB === 'string' && hintSignalB.includes('2 个未终态且无 parentTaskId'),
    `signal B should trigger parentHint with >=2 orphan peers, got: ${hintSignalB}`
  )

  // 13.5 非新建任务（续派已有 taskId）或 requirement 本身不触发
  assert(
    buildDispatchParentHint({
      isNewTask: false,
      taskId: 'task_peer_2',
      kind: 'step',
      parentTaskId: null,
      activeTasks: [
        { taskId: 'req_open_1', goal: '需求', kind: 'requirement', status: 'open', parentTaskId: null, updatedAt: 300 }
      ]
    }) === undefined,
    'existing taskId dispatch should not trigger parentHint'
  )
  assert(
    buildDispatchParentHint({
      isNewTask: true,
      taskId: 'req_open_2',
      kind: 'requirement',
      parentTaskId: null,
      activeTasks: [
        { taskId: 'req_open_1', goal: '需求', kind: 'requirement', status: 'open', parentTaskId: null, updatedAt: 300 }
      ]
    }) === undefined,
    'requirement kind should not trigger parentHint'
  )

  // 13.6 buildWorkerIdleText：有 parentTaskId 提示续派透传；无 parentTaskId 的 research/design 提示补建 requirement
  const idleWithParent = buildWorkerIdleText(
    { taskId: 't_r1', goal: '调研', stage: 'research', parentTaskId: 'req_123', targetFiles: [] },
    'sess_1',
    'end_turn',
    undefined,
    'ok'
  )
  assert(
    idleWithParent.includes('续派下游阶段请继续传 parentTaskId=req_123'),
    `idle text with parentTaskId should remind carrying parentTaskId, got: ${idleWithParent}`
  )

  const idleResearchNoParent = buildWorkerIdleText(
    { taskId: 't_r2', goal: '调研', stage: 'research', parentTaskId: null, targetFiles: [] },
    'sess_2',
    'end_turn',
    undefined,
    'ok'
  )
  assert(
    idleResearchNoParent.includes('mir_task(action="create", kind="requirement")'),
    `idle research text without parentTaskId should remind creating requirement, got: ${idleResearchNoParent}`
  )

  // 14. mir_task_dispatch 预检前移 + 失败回滚（缺 cwd 不得留下孤儿 open 任务记录）
  const { dispatchAssistantTask } = coordinatorMod
  const dispatchStateDir = join(mockUserData, 'assistant-tasks')
  const readPersistedTasks = () => new TaskStore(dispatchStateDir).allTasks()
  const persistedTaskIds = () => readPersistedTasks().map((t) => t.taskId)
  const persistedGetTask = (taskId) => new TaskStore(dispatchStateDir).getTask(taskId)
  const addedTaskIds = (before) => persistedTaskIds().filter((id) => !before.includes(id))

  // 14.1 不传 taskId / cwd / sessionId -> 立即 workspace_missing，任务库不新增任何记录
  const idsBefore141 = persistedTaskIds()
  const res141 = await dispatchAssistantTask({ goal: '14.1 缺 cwd 的任务', prompt: '14.1 派发指令' })
  assert(
    res141.ok === false &&
      res141.code === 'workspace_missing' &&
      res141.message.includes('未指定工作目录 cwd'),
    `14.1 missing cwd should return workspace_missing/未指定工作目录 cwd, got: ${JSON.stringify(res141)}`
  )
  assert(addedTaskIds(idsBefore141).length === 0, '14.1 missing cwd must not persist any new task record')

  // 14.2 cwd 指向不存在的目录 -> workspace_missing（含「目录不存在」），且无新增记录
  const idsBefore142 = persistedTaskIds()
  const res142 = await dispatchAssistantTask({
    goal: '14.2 cwd 不存在',
    cwd: join(workDir, 'no-such-workspace-dir'),
    prompt: '14.2 派发指令'
  })
  assert(
    res142.ok === false &&
      res142.code === 'workspace_missing' &&
      res142.message.includes('目录不存在'),
    `14.2 non-existent cwd should return workspace_missing/目录不存在, got: ${JSON.stringify(res142)}`
  )
  assert(addedTaskIds(idsBefore142).length === 0, '14.2 non-existent cwd must not persist any new task record')

  // 14.3 cwd 指向普通文件 -> workspace_missing（含「路径不是目录」）
  const notADirPath = join(workDir, 'selftest-not-a-directory.txt')
  writeFileSync(notADirPath, 'x', 'utf8')
  const idsBefore143 = persistedTaskIds()
  const res143 = await dispatchAssistantTask({
    goal: '14.3 cwd 指向文件',
    cwd: notADirPath,
    prompt: '14.3 派发指令'
  })
  assert(
    res143.ok === false &&
      res143.code === 'workspace_missing' &&
      res143.message.includes('路径不是目录'),
    `14.3 file cwd should return workspace_missing/路径不是目录, got: ${JSON.stringify(res143)}`
  )
  assert(addedTaskIds(idsBefore143).length === 0, '14.3 file cwd must not persist any new task record')

  // 14.4 传已有 taskId（无 executorSessionId）且无 cwd -> workspace_missing，
  //      且原任务必须保持 open、history 不变（绝不能回滚/写 history）
  const liveTaskStore = coordinatorMod.ensureTaskCoordinator().store
  const preExistingTask = liveTaskStore.createTask({
    goal: '14.4 既有任务（未绑定会话）',
    stage: 'implement'
  })
  const historyLenBefore144 = preExistingTask.history.length
  const res144 = await dispatchAssistantTask({ taskId: preExistingTask.taskId, prompt: '14.4 派发指令' })
  assert(
    res144.ok === false && res144.code === 'workspace_missing',
    `14.4 existing taskId without cwd should return workspace_missing, got: ${JSON.stringify(res144)}`
  )
  const after144 = persistedGetTask(preExistingTask.taskId)
  assert(
    after144 && after144.status === 'open' && after144.history.length === historyLenBefore144,
    `14.4 existing task must stay open with unchanged history, got status=${after144?.status}, history=${after144?.history?.length}`
  )

  // 14.5 有效 cwd + 不存在的 sessionId -> session_missing，且本次新建的任务已回滚 cancelled
  const idsBefore145 = persistedTaskIds()
  const res145 = await dispatchAssistantTask({
    goal: '14.5 sessionId 不存在回滚',
    cwd: workDir,
    sessionId: 'selftest-no-such-session',
    prompt: '14.5 派发指令'
  })
  assert(
    res145.ok === false && res145.code === 'session_missing',
    `14.5 unknown sessionId should return session_missing, got: ${JSON.stringify(res145)}`
  )
  const created145 = addedTaskIds(idsBefore145)
  assert(
    created145.length === 1,
    `14.5 should create exactly 1 task record (then roll it back), got ${created145.length}`
  )
  const rolled145 = persistedGetTask(created145[0])
  const lastHistory145 = rolled145.history[rolled145.history.length - 1]
  assert(
    rolled145.status === 'cancelled' && lastHistory145.to === 'cancelled',
    `14.5 new task should be rolled back to cancelled, got status=${rolled145.status}, lastHistory=${JSON.stringify(lastHistory145)}`
  )
  assert(
    rolled145.resolution && rolled145.resolution.kind === 'dispatch_rollback',
    `14.5 rolled back task should carry resolution.kind=dispatch_rollback, got: ${JSON.stringify(rolled145.resolution)}`
  )
  // 回滚不得伪造 attempt 前值语义（未真正派发过，attempt 必须保持归零）
  assert(
    rolled145.attempt.count === 0 && rolled145.attempt.lastRequestId === null,
    `14.5 rolled back task must keep attempt pristine, got ${JSON.stringify(rolled145.attempt)}`
  )

  // 14.6 有效 cwd + 不存在的 agentId -> createAcpSession 抛错，新建任务同样已回滚
  const idsBefore146 = persistedTaskIds()
  let err146 = null
  try {
    await dispatchAssistantTask({
      goal: '14.6 agentId 不存在回滚',
      cwd: workDir,
      agentId: 'selftest-no-such-agent',
      prompt: '14.6 派发指令'
    })
  } catch (err) {
    err146 = err
  }
  assert(err146, '14.6 unknown agentId should throw from createAcpSession')
  const created146 = addedTaskIds(idsBefore146)
  assert(
    created146.length === 1,
    `14.6 should create exactly 1 task record (then roll it back), got ${created146.length}`
  )
  const rolled146 = persistedGetTask(created146[0])
  assert(
    rolled146.status === 'cancelled' &&
      rolled146.resolution &&
      rolled146.resolution.kind === 'dispatch_rollback' &&
      rolled146.history[rolled146.history.length - 1].to === 'cancelled',
    `14.6 new task should be rolled back to cancelled on thrown error, got status=${rolled146.status}, resolution=${JSON.stringify(rolled146.resolution)}`
  )
  assert(
    rolled146.attempt.count === 0 && rolled146.attempt.lastRequestId === null,
    `14.6 rolled back task must keep attempt pristine, got ${JSON.stringify(rolled146.attempt)}`
  )

  // 14.7 静态顺序守卫：dispatchAssistantTask 内 verifyDirectory( 必须在 s.createTask( 之前
  const guardSrc = readFileSync(join(root, 'src/main/assistant/taskCoordinator.ts'), 'utf8')
  const guardStart = guardSrc.indexOf('export async function dispatchAssistantTask')
  const guardEnd = guardSrc.indexOf('export function readAgentConversation')
  assert(guardStart > 0 && guardEnd > guardStart, '14.7 should locate dispatchAssistantTask body')
  const guardBody = guardSrc.slice(guardStart, guardEnd)
  const verifyIdx = guardBody.indexOf('verifyDirectory(')
  const createIdx = guardBody.indexOf('s.createTask(')
  assert(
    verifyIdx > 0 && createIdx > 0 && verifyIdx < createIdx,
    `14.7 verifyDirectory( precheck must appear before s.createTask(, got verify=${verifyIdx}, create=${createIdx}`
  )
  assert(
    guardBody.includes('rollbackNewTask(') && guardSrc.includes("kind: 'dispatch_rollback'"),
    '14.7 dispatch failure paths must roll back new tasks via rollbackNewTask + resolution.kind=dispatch_rollback'
  )
  assert(
    !guardBody.includes('cascadeCancel'),
    '14.7 rollback must not use cascadeCancel (would cancel downstream dependents)'
  )
  // 14.7b 错误码优先级静态守卫：状态门禁（taskStatusGate）必须先于 cwd 预检
  const gateIdx = guardBody.indexOf('taskStatusGate(')
  assert(
    gateIdx > 0 && gateIdx < verifyIdx,
    `14.7b taskStatusGate( must appear before verifyDirectory( precheck, got gate=${gateIdx}, verify=${verifyIdx}`
  )
  // 14.7c try 覆盖面静态守卫：transitionTask('working') 与 toView( 必须在 catch 之前（catch 内 rethrow）
  const workingIdx = guardBody.indexOf("transitionTask(taskId, 'working'")
  const toViewIdx = guardBody.indexOf('s.toView(')
  const catchIdx = guardBody.indexOf('} catch (err) {')
  assert(
    workingIdx > 0 && toViewIdx > 0 && catchIdx > workingIdx && catchIdx > toViewIdx,
    `14.7c transitionTask('working') and toView() must sit inside the try block (before catch), got working=${workingIdx}, toView=${toViewIdx}, catch=${catchIdx}`
  )
  const catchTail = guardBody.slice(catchIdx)
  assert(
    catchTail.includes('throw err') && catchTail.includes('rollbackNewTask('),
    '14.7c catch block must roll back new tasks and rethrow the original error'
  )

  // 14.8 既有任务：状态门禁必须先于 cwd 预检（错误码优先级不得被 workspace_missing 掩盖）
  const makeExistingTaskInState = (goal, to, options) => {
    const created = liveTaskStore.createTask({ goal, stage: 'implement' })
    liveTaskStore.transitionTask(created.taskId, to, options)
    const before = persistedGetTask(created.taskId)
    return { taskId: created.taskId, status: before.status, historyLen: before.history.length }
  }
  const pausedCase = makeExistingTaskInState('14.8 已暂停任务', 'paused', {
    actor: 'user',
    reason: '14.8 模拟用户暂停'
  })
  const cancelledCase = makeExistingTaskInState('14.8 已取消任务', 'cancelled', {
    actor: 'user',
    reason: '14.8 模拟已取消'
  })
  const blockedCase = makeExistingTaskInState('14.8 已阻塞任务', 'blocked', {
    actor: 'system',
    waitingOn: 'user',
    blockedReason: '14.8 等待确认'
  })
  const statusGateCases = [
    { label: 'paused', entry: pausedCase, code: 'task_paused', keyword: '已暂停' },
    { label: 'cancelled', entry: cancelledCase, code: 'task_closed', keyword: '已处于终态' },
    { label: 'blocked', entry: blockedCase, code: 'task_blocked', keyword: '处于阻塞态' }
  ]
  for (const item of statusGateCases) {
    const res = await dispatchAssistantTask({ taskId: item.entry.taskId, prompt: `14.8 ${item.label} 派发指令` })
    assert(
      res.ok === false && res.code === item.code && res.message.includes(item.keyword),
      `14.8 ${item.label} task must fail with ${item.code} (not workspace_missing), got: ${JSON.stringify(res)}`
    )
    const after = persistedGetTask(item.entry.taskId)
    assert(
      after && after.status === item.entry.status && after.history.length === item.entry.historyLen,
      `14.8 ${item.label} task must stay ${item.entry.status} with unchanged history, got status=${after?.status}, history=${after?.history?.length}`
    )
  }
  // 传了不存在的 taskId 仍优先返回 task_missing（不得被 cwd 预检抢先）
  const resMissing = await dispatchAssistantTask({ taskId: 'selftest-no-such-task-id', prompt: '14.8 缺任务派发指令' })
  assert(
    resMissing.ok === false && resMissing.code === 'task_missing',
    `14.8 unknown taskId must still return task_missing first, got: ${JSON.stringify(resMissing)}`
  )


  // ------------------------------------------------------------------
  // 15. 任务自动恢复：分类器 / 退出不写 blocked / recoveryCount 上限 / 退避重试 / 兄弟步骤收敛
  // ------------------------------------------------------------------
  const recoveryMod = await import(
    pathToFileURL(bundle('src/main/assistant/recovery.ts', 'recovery.mjs')).href
  )
  const {
    classifyDispatchFailure,
    decideBlockedRecovery,
    retryBackoffMs,
    RECOVERY_BACKOFF_MS,
    RECOVERY_MAX_ATTEMPTS,
    isSupersedableBlockedTask,
    isSystemAutoBlockedTask,
    SYSTEM_ENV_BLOCK_CODES
  } = recoveryMod
  const shutdownStateMod = await import(
    pathToFileURL(bundle('src/main/assistant/shutdownState.ts', 'shutdownState.mjs')).href
  )
  const {
    handleDispatchFailure,
    handleWorkerSessionRemoved,
    reconcileWorkingTasksOnStartup,
    sweepRecoverableBlocked,
    supersedeBlockedSiblings
  } = coordinatorMod

  // 15.1 可重试失败分类器判定表（纯函数，仅读账本字段）
  const retryableCases = [
    {
      label: 'ACP connection closed（本次事故根因）',
      input: {
        status: 'blocked',
        waitingOn: 'environment',
        failure: { code: 'dispatch_failed', message: '派发执行异常：ACP connection closed', at: 1000 },
        attempt: { count: 1 },
        recoveryCount: 0
      }
    },
    {
      label: 'session_removed',
      input: {
        status: 'blocked',
        waitingOn: 'environment',
        failure: { code: 'session_removed', message: 'worker session closed', at: 1000 }
      }
    },
    {
      label: 'dispatch_unconfirmed（60s 无确认）',
      input: {
        status: 'blocked',
        waitingOn: 'environment',
        failure: { code: 'dispatch_unconfirmed', message: '派发后 60 秒内未收到执行确认', at: 1000 }
      }
    },
    {
      label: 'agent 进程异常退出（exit code）',
      input: {
        status: 'blocked',
        waitingOn: 'environment',
        failure: { code: 'dispatch_failed', message: 'agent process exited with code 1', at: 1000 }
      }
    },
    {
      label: 'ECONNRESET',
      input: {
        status: 'blocked',
        waitingOn: 'environment',
        failure: { code: 'dispatch_failed', message: 'write ECONNRESET', at: 1000 }
      }
    },
    {
      label: 'EPIPE',
      input: {
        status: 'blocked',
        waitingOn: 'environment',
        failure: { code: 'dispatch_failed', message: 'write EPIPE', at: 1000 }
      }
    },
    {
      label: 'agent did not respond to initialize',
      input: {
        status: 'blocked',
        waitingOn: 'environment',
        failure: { code: 'dispatch_failed', message: 'spawn failed', at: 1000 },
        lastTurn: { error: 'agent did not respond to initialize' }
      }
    }
  ]
  for (const item of retryableCases) {
    const out = classifyDispatchFailure(item.input)
    assert(
      out.cls === 'retryable' && out.maxAttempts === RECOVERY_MAX_ATTEMPTS,
      `15.1 retryable case [${item.label}] should classify retryable, got ${JSON.stringify(out)}`
    )
    // 重启后仍可判：只依赖账本字段，JSON 往返后结论不变
    const roundTripped = classifyDispatchFailure(JSON.parse(JSON.stringify(item.input)))
    assert(
      roundTripped.cls === out.cls && roundTripped.reason === out.reason,
      `15.1 retryable case [${item.label}] must classify identically after JSON round-trip`
    )
  }

  const needsHumanCases = [
    { label: 'waitingOn=approval', input: { status: 'blocked', waitingOn: 'approval', blockedReason: '等待权限审批' } },
    {
      label: 'stopReason=cancelled（用户中止）',
      input: {
        status: 'blocked',
        waitingOn: 'environment',
        failure: { code: 'dispatch_failed', message: 'ACP connection closed', at: 1000 },
        lastTurn: { stopReason: 'cancelled' }
      }
    },
    { label: 'waitingOn=user', input: { status: 'blocked', waitingOn: 'user', blockedReason: '等待用户确认' } },
    {
      label: '未识别的环境阻塞（保守转人工）',
      input: {
        status: 'blocked',
        waitingOn: 'environment',
        failure: { code: 'dispatch_failed', message: '未知的神秘错误 xyz', at: 1000 }
      }
    }
  ]
  for (const item of needsHumanCases) {
    const out = classifyDispatchFailure(item.input)
    assert(
      out.cls === 'needs_human' && out.maxAttempts === 0 && out.backoffMs === 0,
      `15.1 needs_human case [${item.label}] should classify needs_human with maxAttempts=0, got ${JSON.stringify(out)}`
    )
  }

  const fatalCases = [
    { label: 'session_missing', code: 'session_missing' },
    { label: 'workspace_missing', code: 'workspace_missing' },
    { label: 'task_blocked', code: 'task_blocked' },
    { label: 'invalid_transition', code: 'invalid_transition' },
    { label: 'recovery_exhausted', code: 'recovery_exhausted' }
  ]
  for (const item of fatalCases) {
    const out = classifyDispatchFailure({
      status: 'blocked',
      waitingOn: 'environment',
      failure: { code: item.code, message: 'ACP connection closed', at: 1000 }
    })
    assert(
      out.cls === 'fatal' && out.maxAttempts === 0,
      `15.1 fatal case [${item.label}] should classify fatal (even when message looks retryable), got ${JSON.stringify(out)}`
    )
  }

  // 15.1b waitingOn 必要条件对抗用例：`waitingOn === 'environment'` 是 retryable 的必要条件
  // （变异 `if (waitingOn === 'environment')` → `if (true)` 必须被这里抓红）
  const nonEnvironmentCases = ['dependency', 'worker', 'assistant', 'none', '']
  for (const waitingOn of nonEnvironmentCases) {
    const out = classifyDispatchFailure({
      status: 'blocked',
      waitingOn,
      failure: { code: 'dispatch_failed', message: 'ACP connection closed', at: 1000 },
      lastTurn: { error: 'agent process exited with code 1' },
      recoveryCount: 0
    })
    assert(
      out.cls !== 'retryable' && out.maxAttempts === 0 && out.backoffMs === 0,
      `15.1b waitingOn='${waitingOn}' must never be classified retryable even with retryable failure codes/messages, got ${JSON.stringify(out)}`
    )
    // 同样不得被 decideBlockedRecovery 选为重试/升级
    const decision = decideBlockedRecovery(
      {
        status: 'blocked',
        waitingOn,
        failure: { code: 'dispatch_failed', message: 'ACP connection closed', at: 1000 },
        recoveryCount: 0
      },
      10_000_000
    )
    assert(
      decision.action === 'skip' && decision.cls !== 'retryable',
      `15.1b waitingOn='${waitingOn}' must be skipped by decideBlockedRecovery, got ${JSON.stringify(decision)}`
    )
  }
  // 同样：`failure.code` 在非 environment 阻塞下不能触发 retryable（审批 / 用户确认优先）
  const needsHumanWithRetryableCode = [
    {
      label: 'waitingOn=approval + dispatch_unconfirmed',
      input: {
        status: 'blocked',
        waitingOn: 'approval',
        failure: { code: 'dispatch_unconfirmed', message: 'ACP connection closed', at: 1000 },
        recoveryCount: 0
      },
      keyword: '权限审批'
    },
    {
      label: 'waitingOn=user + session_removed',
      input: {
        status: 'blocked',
        waitingOn: 'user',
        failure: { code: 'session_removed', message: 'agent process exited with code 1', at: 1000 },
        recoveryCount: 0
      },
      keyword: '用户'
    },
    {
      label: 'stopReason=cancelled + ACP connection closed',
      input: {
        status: 'blocked',
        waitingOn: 'environment',
        failure: { code: 'dispatch_failed', message: 'ACP connection closed', at: 1000 },
        lastTurn: { stopReason: 'cancelled', error: 'ACP connection closed' },
        recoveryCount: 0
      },
      keyword: '中止'
    }
  ]
  for (const item of needsHumanWithRetryableCode) {
    const out = classifyDispatchFailure(item.input)
    assert(
      out.cls === 'needs_human' && out.maxAttempts === 0 && out.reason.includes(item.keyword),
      `15.1b adversarial case [${item.label}] must stay needs_human (not retryable), got ${JSON.stringify(out)}`
    )
  }

  // 退避序列 30s → 2min → 8min，按 recoveryCount 取
  assert(
    RECOVERY_BACKOFF_MS.length === 3 &&
      RECOVERY_BACKOFF_MS[0] === 30_000 &&
      RECOVERY_BACKOFF_MS[1] === 120_000 &&
      RECOVERY_BACKOFF_MS[2] === 480_000,
    `15.1 backoff sequence must be 30s/2min/8min, got ${JSON.stringify(RECOVERY_BACKOFF_MS)}`
  )
  assert(
    retryBackoffMs(0) === 30_000 && retryBackoffMs(1) === 120_000 && retryBackoffMs(2) === 480_000 && retryBackoffMs(9) === 480_000,
    '15.1 retryBackoffMs should clamp to the last backoff step'
  )

  // 15.2 计划内退出（isShuttingDown）时不得把任务写成 blocked
  assert(shutdownStateMod.isShuttingDown() === false, '15.2 shutdown state should start as not shutting down')
  shutdownStateMod.markShuttingDown('apply-update')
  assert(
    shutdownStateMod.isShuttingDown() === true && shutdownStateMod.getShutdownReason() === 'apply-update',
    '15.2 markShuttingDown should flip isShuttingDown and record the reason'
  )
  shutdownStateMod.resetShutdownState()
  assert(shutdownStateMod.isShuttingDown() === false, '15.2 resetShutdownState should clear the flag')

  const exitDir = join(workDir, 'shutdown-exit-state')
  const exitStore = new TaskStore(exitDir)
  const exitOutbox = new AssistantOutbox(exitDir, () => 1_000_000)
  const makeWorkingTask = (store, goal, sessionId, requestId) => {
    const created = store.createTask({ goal, stage: 'implement', executorCwd: '/Users/x/proj' })
    store.transitionTask(created.taskId, 'working', {
      actor: 'assistant',
      waitingOn: 'worker',
      executorSessionId: sessionId,
      executorCwd: '/Users/x/proj',
      attempt: { count: 1, lastRequestId: requestId, startedAt: 1_000, confirmedAt: null }
    })
    return created.taskId
  }

  const exitTaskId = makeWorkingTask(exitStore, '15.2 退出中不应写 blocked', 'sess-exit-1', 'req_exit_1')
  const keptOutcome = handleDispatchFailure({
    store: exitStore,
    outbox: exitOutbox,
    taskId: exitTaskId,
    requestId: 'req_exit_1',
    sessionId: 'sess-exit-1',
    message: 'ACP connection closed',
    now: 2_000,
    shuttingDown: true,
    shutdownReason: 'apply-update',
    pump: () => {}
  })
  const exitTask = exitStore.getTask(exitTaskId)
  assert(keptOutcome === 'kept_working', `15.2 shutting down should keep working, got ${keptOutcome}`)
  assert(
    exitTask.status === 'working' && exitTask.failure === null && exitTask.waitingOn === 'worker',
    `15.2 shutting down must not write blocked, got status=${exitTask.status} waitingOn=${exitTask.waitingOn} failure=${JSON.stringify(exitTask.failure)}`
  )
  assert(
    exitTask.lastTurn && exitTask.lastTurn.stopReason === 'process_exit' && exitTask.lastTurn.error.includes('ACP connection closed'),
    `15.2 shutting down should leave a process_exit trace in lastTurn, got ${JSON.stringify(exitTask.lastTurn)}`
  )
  assert(
    exitOutbox.all().every((e) => e.payload.kind !== 'dispatch_failed'),
    '15.2 shutting down must not enqueue a dispatch_failed wake'
  )

  // 重启后由 startupReconcile 接管：working → open + recoveryCount+1（而不是沉底在 blocked）
  const exitRestart = reconcileWorkingTasksOnStartup(exitStore, 3_000)
  const exitAfterRestart = exitStore.getTask(exitTaskId)
  assert(
    exitAfterRestart.status === 'open' && exitAfterRestart.recoveryCount === 1 && exitRestart.recoverLines.length === 1,
    `15.2 restarted reconcile should reopen the kept-working task with recoveryCount=1, got status=${exitAfterRestart.status} recoveryCount=${exitAfterRestart.recoveryCount} lines=${exitRestart.recoverLines.length}`
  )

  // 非计划内退出：同样的异常必须写成 blocked(environment) + dispatch_failed 唤醒
  const failTaskId = makeWorkingTask(exitStore, '15.2 真实派发失败应写 blocked', 'sess-fail-1', 'req_fail_1')
  const blockedOutcome = handleDispatchFailure({
    store: exitStore,
    outbox: exitOutbox,
    taskId: failTaskId,
    requestId: 'req_fail_1',
    sessionId: 'sess-fail-1',
    message: 'ACP connection closed',
    now: 4_000,
    shuttingDown: false,
    pump: () => {}
  })
  const failedTask = exitStore.getTask(failTaskId)
  assert(blockedOutcome === 'blocked', `15.2 non-shutdown failure should write blocked, got ${blockedOutcome}`)
  assert(
    failedTask.status === 'blocked' && failedTask.waitingOn === 'environment' && failedTask.failure?.code === 'dispatch_failed',
    `15.2 non-shutdown failure should be blocked(environment, dispatch_failed), got ${JSON.stringify({ status: failedTask.status, waitingOn: failedTask.waitingOn, failure: failedTask.failure })}`
  )
  assert(
    exitOutbox.all().some((e) => e.kind === 'assistant_wake' && e.payload.kind === 'dispatch_failed'),
    '15.2 non-shutdown failure should enqueue a dispatch_failed wake'
  )

  // session-removed：计划内退出跳过，非退出时写 blocked + session_removed 失败码
  const removedTaskId = makeWorkingTask(exitStore, '15.2 会话关闭（退出中）', 'sess-rm-1', 'req_rm_1')
  const removedDuringExit = handleWorkerSessionRemoved({
    store: exitStore,
    outbox: exitOutbox,
    sessionId: 'sess-rm-1',
    shuttingDown: true
  })
  assert(
    removedDuringExit.length === 0 && exitStore.getTask(removedTaskId).status === 'working',
    `15.2 session-removed during shutdown must keep working, got ${JSON.stringify(removedDuringExit)} / ${exitStore.getTask(removedTaskId).status}`
  )
  const removedTaskId2 = makeWorkingTask(exitStore, '15.2 会话关闭（正常）', 'sess-rm-2', 'req_rm_2')
  const removedNormal = handleWorkerSessionRemoved({
    store: exitStore,
    outbox: exitOutbox,
    sessionId: 'sess-rm-2',
    shuttingDown: false
  })
  const rmTask = exitStore.getTask(removedTaskId2)
  assert(
    removedNormal.length === 1 && rmTask.status === 'blocked' && rmTask.failure?.code === 'session_removed',
    `15.2 normal session-removed should block with code=session_removed, got ${JSON.stringify({ ids: removedNormal, status: rmTask.status, failure: rmTask.failure })}`
  )
  assert(
    classifyDispatchFailure(rmTask).cls === 'retryable',
    '15.2 session_removed block must be classified retryable'
  )

  // 15.2b 静态守卫：taskCoordinator 的 catch 分支必须传 isShuttingDown()，不得无条件写 blocked
  const exitGuardSrc = readFileSync(join(root, 'src/main/assistant/taskCoordinator.ts'), 'utf8')
  assert(
    exitGuardSrc.includes('shuttingDown: isShuttingDown()'),
    '15.2b dispatch failure handler must pass isShuttingDown()'
  )
  const sessionRemovedIdx = exitGuardSrc.indexOf("if (event.type === 'session-removed')")
  const sessionRemovedHead = exitGuardSrc.slice(sessionRemovedIdx, sessionRemovedIdx + 400)
  assert(
    sessionRemovedIdx > 0 && sessionRemovedHead.includes('if (isShuttingDown()) return'),
    '15.2b session-removed branch must bail out while shutting down'
  )
  const beforeQuitSrc = readFileSync(join(root, 'src/main/index.ts'), 'utf8')
  const beforeQuitIdx = beforeQuitSrc.indexOf("app.on('before-quit'")
  const shutdownAcpIdx = beforeQuitSrc.indexOf('\n  shutdownAcp()', beforeQuitIdx)
  const markIdx = beforeQuitSrc.indexOf('\n    markShuttingDown(', beforeQuitIdx)
  assert(
    beforeQuitIdx > 0 && markIdx > 0 && shutdownAcpIdx > 0 && markIdx < shutdownAcpIdx,
    `15.2b markShuttingDown() must be called before shutdownAcp() in before-quit, got mark=${markIdx} shutdownAcp=${shutdownAcpIdx}`
  )

  // 15.3 recoveryCount 不再被无条件清零，MAX_RECOVERY_ATTEMPTS 上限真正生效
  const countDir = join(workDir, 'recovery-count-state')
  const countStore = new TaskStore(countDir)
  const countTask = countStore.createTask({ goal: '15.3 recoveryCount 语义', stage: 'implement', executorCwd: '/Users/x/proj' })
  countStore.transitionTask(countTask.taskId, 'working', {
    actor: 'assistant',
    executorSessionId: 'sess-count',
    waitingOn: 'worker',
    attempt: { count: 1, lastRequestId: 'req_count', startedAt: 1_000 }
  })
  countStore.bumpRecovery(countTask.taskId)
  assert(countStore.getTask(countTask.taskId).recoveryCount === 1, '15.3 bumpRecovery should reach 1')
  countStore.transitionTask(countTask.taskId, 'open', { actor: 'system', reason: '重启恢复' })
  assert(
    countStore.getTask(countTask.taskId).recoveryCount === 1,
    `15.3 system transition must preserve recoveryCount, got ${countStore.getTask(countTask.taskId).recoveryCount}`
  )
  countStore.updateTask(countTask.taskId, { executorSessionId: null })
  assert(
    countStore.getTask(countTask.taskId).recoveryCount === 1,
    `15.3 updateTask must not reset recoveryCount, got ${countStore.getTask(countTask.taskId).recoveryCount}`
  )
  countStore.transitionTask(countTask.taskId, 'blocked', {
    actor: 'system',
    waitingOn: 'environment',
    blockedReason: '派发执行异常：ACP connection closed',
    failure: { code: 'dispatch_failed', message: 'ACP connection closed', at: 1_000 }
  })
  assert(
    countStore.getTask(countTask.taskId).recoveryCount === 1,
    `15.3 blocked transition must preserve recoveryCount, got ${countStore.getTask(countTask.taskId).recoveryCount}`
  )
  // 用户显式操作与终态才清零
  countStore.transitionTask(countTask.taskId, 'open', { actor: 'user', reason: '用户手动重开' })
  assert(
    countStore.getTask(countTask.taskId).recoveryCount === 0,
    `15.3 user actor must reset recoveryCount, got ${countStore.getTask(countTask.taskId).recoveryCount}`
  )
  countStore.bumpRecovery(countTask.taskId)
  countStore.transitionTask(countTask.taskId, 'cancelled', { actor: 'system', reason: '终态清零验证' })
  assert(
    countStore.getTask(countTask.taskId).recoveryCount === 0,
    `15.3 terminal transition must reset recoveryCount, got ${countStore.getTask(countTask.taskId).recoveryCount}`
  )

  // 第 4 次重启触发上限（前 3 次：working → open，第 4 次：blocked(waitingOn='user')）
  const limitDir = join(workDir, 'recovery-limit-state')
  const limitStore = new TaskStore(limitDir)
  const limitTask = limitStore.createTask({ goal: '15.3 第 4 次重启触发上限', stage: 'implement', executorCwd: '/Users/x/proj' })
  const restartTrace = []
  let lastExhausted = []
  for (let i = 1; i <= 4; i += 1) {
    limitStore.transitionTask(limitTask.taskId, 'working', {
      actor: 'assistant',
      executorSessionId: `sess-restart-${i}`,
      waitingOn: 'worker',
      attempt: { count: i, lastRequestId: `req_restart_${i}`, startedAt: 1_000 * i, confirmedAt: null }
    })
    const outcome = reconcileWorkingTasksOnStartup(limitStore, 1_000 * i + 500)
    lastExhausted = outcome.exhausted
    const snap = limitStore.getTask(limitTask.taskId)
    restartTrace.push({
      i,
      status: snap.status,
      waitingOn: snap.waitingOn,
      recoveryCount: snap.recoveryCount,
      failureCode: snap.failure?.code ?? null,
      recoverLines: outcome.recoverLines.length,
      exhausted: outcome.exhausted.length
    })
  }
  for (let i = 0; i < 3; i += 1) {
    assert(
      restartTrace[i].status === 'open' && restartTrace[i].recoveryCount === i + 1 && restartTrace[i].exhausted === 0,
      `15.3 restart #${i + 1} should reopen with recoveryCount=${i + 1}, got ${JSON.stringify(restartTrace[i])}`
    )
  }
  assert(
    restartTrace[3].status === 'blocked' &&
      restartTrace[3].waitingOn === 'user' &&
      restartTrace[3].failureCode === 'recovery_exhausted' &&
      restartTrace[3].exhausted === 1 &&
      restartTrace[3].recoverLines === 0,
    `15.3 restart #4 must hit MAX_RECOVERY_ATTEMPTS and block for human, got ${JSON.stringify(restartTrace[3])}`
  )

  // 15.3b 重启路径耗尽必须唤醒主会话（N2）：与 sweep 升级路径共用 dispatch_failed 通道
  const exhaustedOutbox = new AssistantOutbox(limitDir, () => 9_999_999)
  const exhaustedEnqueued = coordinatorMod.enqueueStartupExhaustedWake({
    store: limitStore,
    outbox: exhaustedOutbox,
    exhausted: lastExhausted,
    now: 9_999_999
  })
  const exhaustedEntries = exhaustedOutbox.all()
  assert(
    lastExhausted.length === 1 && exhaustedEnqueued === 1 && exhaustedEntries.length === 1,
    `15.3b startup exhausted wake should enqueue exactly 1 entry, got exhausted=${JSON.stringify(lastExhausted)} enqueued=${exhaustedEnqueued} entries=${exhaustedEntries.length}`
  )
  const exhaustedEntry = exhaustedEntries[0]
  assert(
    exhaustedEntry.kind === 'assistant_wake' &&
      exhaustedEntry.payload.kind === 'dispatch_failed' &&
      exhaustedEntry.payload.taskId === limitTask.taskId,
    `15.3b startup exhausted wake must use the dispatch_failed channel, got ${JSON.stringify(exhaustedEntry.payload)}`
  )
  assert(
    exhaustedEntry.payload.text.includes('[自动恢复失败]') &&
      exhaustedEntry.payload.text.includes('15.3 第 4 次重启触发上限') &&
      exhaustedEntry.payload.text.includes('上限') &&
      exhaustedEntry.payload.text.includes('waitingOn=user'),
    `15.3b startup exhausted wake text must report the exhausted task, got ${exhaustedEntry.payload.text}`
  )
  // 幂等：同一时间桶去重、空列表不入队
  assert(
    coordinatorMod.enqueueStartupExhaustedWake({
      store: limitStore,
      outbox: exhaustedOutbox,
      exhausted: lastExhausted,
      now: 9_999_999
    }) === 0 && exhaustedOutbox.all().length === 1,
    '15.3b startup exhausted wake should be deduped within the same time bucket'
  )
  assert(
    coordinatorMod.enqueueStartupExhaustedWake({ store: limitStore, outbox: exhaustedOutbox, exhausted: [] }) === 0,
    '15.3b empty exhausted list must not enqueue anything'
  )
  // 静态守卫：startupReconcile 必须解构 exhausted 并调用唤醒
  assert(
    exitGuardSrc.includes('const { recoverLines, orchestratorParentIds, exhausted } = reconcileWorkingTasksOnStartup(s)') &&
      exitGuardSrc.includes('enqueueStartupExhaustedWake({ store: s, outbox: o, exhausted })'),
    '15.3b startupReconcile must destructure exhausted and enqueue the startup exhausted wake'
  )

  // 15.3c 离开 blocked 必须清掉 failure（N1）：避免已完成/已重派任务仍显示红色失败卡片
  const clearDir = join(workDir, 'failure-clear-state')
  const clearStore = new TaskStore(clearDir)
  const clearTask = clearStore.createTask({ goal: '15.3c 离开 blocked 清 failure', stage: 'implement', executorCwd: '/Users/x/proj' })
  clearStore.transitionTask(clearTask.taskId, 'working', {
    actor: 'assistant',
    waitingOn: 'worker',
    executorSessionId: 'sess-clear',
    attempt: { count: 1, lastRequestId: 'req_clear', startedAt: 1_000, confirmedAt: null }
  })
  const blockClear = () =>
    clearStore.transitionTask(clearTask.taskId, 'blocked', {
      actor: 'system',
      waitingOn: 'environment',
      blockedReason: '派发执行异常：ACP connection closed',
      failure: { code: 'dispatch_failed', message: 'ACP connection closed', at: 2_000 }
    })
  assert(blockClear().failure?.code === 'dispatch_failed', '15.3c blocked must persist failure.code')
  // blocked → open：failure 必须清掉（否则自动重试后仍挂红色失败卡片）
  const clearedOnOpen = clearStore.transitionTask(clearTask.taskId, 'open', { actor: 'system', reason: '自动重试' })
  assert(
    clearedOnOpen.failure === null,
    `15.3c blocked→open must clear failure, got ${JSON.stringify(clearedOnOpen.failure)}`
  )
  // open → working → blocked → open → working → done：全程不得再出现 failure
  clearStore.transitionTask(clearTask.taskId, 'working', {
    actor: 'assistant',
    waitingOn: 'worker',
    attempt: { count: 2, lastRequestId: 'req_clear_2', startedAt: 3_000, confirmedAt: null }
  })
  assert(blockClear().failure?.code === 'dispatch_failed', '15.3c re-block must persist failure.code again')
  clearStore.transitionTask(clearTask.taskId, 'open', { actor: 'system', reason: '自动重试' })
  clearStore.transitionTask(clearTask.taskId, 'working', {
    actor: 'assistant',
    waitingOn: 'worker',
    attempt: { count: 3, lastRequestId: 'req_clear_3', startedAt: 4_000, confirmedAt: null }
  })
  const doneTask = clearStore.transitionTask(clearTask.taskId, 'done', { actor: 'assistant', summary: '自动重试后成功' })
  assert(
    doneTask.status === 'done' && doneTask.failure === null && doneTask.resolution?.kind === 'done',
    `15.3c auto-retried then completed task must not carry failure, got status=${doneTask.status} failure=${JSON.stringify(doneTask.failure)}`
  )
  // blocked → done / cancelled / paused 同样不得残留 failure
  const clearTask2 = clearStore.createTask({ goal: '15.3c blocked 直接关单', stage: 'implement', executorCwd: '/Users/x/proj' })
  clearStore.transitionTask(clearTask2.taskId, 'working', {
    actor: 'assistant',
    waitingOn: 'worker',
    executorSessionId: 'sess-clear-2',
    attempt: { count: 1, lastRequestId: 'req_clear_2b', startedAt: 1_000, confirmedAt: null }
  })
  clearStore.transitionTask(clearTask2.taskId, 'blocked', {
    actor: 'system',
    waitingOn: 'environment',
    blockedReason: '派发执行异常：ACP connection closed',
    failure: { code: 'dispatch_failed', message: 'ACP connection closed', at: 2_000 }
  })
  const pausedFromBlocked = clearStore.transitionTask(clearTask2.taskId, 'paused', {
    actor: 'user',
    waitingOn: 'user',
    reason: '用户暂停'
  })
  assert(
    pausedFromBlocked.failure === null,
    `15.3c blocked→paused must clear failure, got ${JSON.stringify(pausedFromBlocked.failure)}`
  )
  clearStore.transitionTask(clearTask2.taskId, 'open', { actor: 'user', reason: '用户恢复' })
  clearStore.transitionTask(clearTask2.taskId, 'blocked', {
    actor: 'system',
    waitingOn: 'environment',
    blockedReason: '派发执行异常：ACP connection closed',
    failure: { code: 'dispatch_failed', message: 'ACP connection closed', at: 3_000 }
  })
  const cancelledFromBlocked = clearStore.transitionTask(clearTask2.taskId, 'cancelled', {
    actor: 'user',
    reason: '用户取消',
    waiver: '用户取消无需 checklist'
  })
  assert(
    cancelledFromBlocked.failure === null,
    `15.3c blocked→cancelled must clear failure, got ${JSON.stringify(cancelledFromBlocked.failure)}`
  )
  // blocked → failed 必须保留/重写 failure（不得被上面的一行误清）
  const failedTask2 = clearStore.createTask({ goal: '15.3c blocked → failed', stage: 'implement', executorCwd: '/Users/x/proj' })
  clearStore.transitionTask(failedTask2.taskId, 'working', {
    actor: 'assistant',
    waitingOn: 'worker',
    executorSessionId: 'sess-clear-3',
    attempt: { count: 1, lastRequestId: 'req_clear_3b', startedAt: 1_000, confirmedAt: null }
  })
  clearStore.transitionTask(failedTask2.taskId, 'blocked', {
    actor: 'system',
    waitingOn: 'environment',
    blockedReason: '派发执行异常：ACP connection closed',
    failure: { code: 'dispatch_failed', message: 'ACP connection closed', at: 2_000 }
  })
  const failedFromBlocked = clearStore.transitionTask(failedTask2.taskId, 'failed', {
    actor: 'user',
    reason: '用户标为失败',
    failure: { code: 'user_marked_failed', message: '用户标为失败', at: 5_000 }
  })
  assert(
    failedFromBlocked.failure?.code === 'user_marked_failed',
    `15.3c blocked→failed must keep/rewrite failure, got ${JSON.stringify(failedFromBlocked.failure)}`
  )

  // 15.4 sweepRecoverableBlocked：退避（30s/2min/8min）与耗尽升级（假时间注入）
  const sweepStateDir = join(workDir, 'recovery-sweep-state')
  const sweepStore = new TaskStore(sweepStateDir)
  const sweepOutbox = new AssistantOutbox(sweepStateDir, () => 1_000_000)
  const dispatchCalls = []
  const sessionAtDispatch = []
  const fakeDispatch = async (params) => {
    const cur = sweepStore.getTask(params.taskId)
    sessionAtDispatch.push(cur?.executorSessionId ?? null)
    dispatchCalls.push(params)
    sweepStore.transitionTask(params.taskId, 'working', {
      actor: 'assistant',
      waitingOn: 'worker',
      executorSessionId: 'sess-auto-new',
      executorCwd: '/Users/x/proj',
      attempt: { count: (cur?.attempt.count ?? 0) + 1, lastRequestId: `req_auto_${dispatchCalls.length}`, startedAt: 0, confirmedAt: null }
    })
    return { ok: true, dispatched: true, sessionId: 'sess-auto-new', requestId: `req_auto_${dispatchCalls.length}`, message: 'ok' }
  }
  const sweepDeps = (now) => ({
    store: sweepStore,
    outbox: sweepOutbox,
    now,
    force: true,
    isSessionLive: () => false,
    dispatch: fakeDispatch,
    pump: () => {}
  })

  const sweepTask = sweepStore.createTask({ goal: '15.4 自动重试退避与上限', stage: 'implement', executorCwd: '/Users/x/proj' })
  const blockAt = (at) => {
    sweepStore.transitionTask(sweepTask.taskId, 'blocked', {
      actor: 'system',
      waitingOn: 'environment',
      blockedReason: '派发执行异常：ACP connection closed',
      failure: { code: 'dispatch_failed', message: 'ACP connection closed', at }
    })
  }
  const goWorking = () => {
    sweepStore.transitionTask(sweepTask.taskId, 'working', {
      actor: 'assistant',
      waitingOn: 'worker',
      executorSessionId: 'sess-dead',
      attempt: { count: 1, lastRequestId: 'req_manual', startedAt: 0, confirmedAt: null }
    })
  }

  // 第 1 次：退避 30s
  const T0 = 5_000_000
  goWorking()
  blockAt(T0)
  const skip1 = await sweepRecoverableBlocked(sweepDeps(T0 + 10_000))
  assert(
    skip1.retried.length === 0 && skip1.skipped === 1 && dispatchCalls.length === 0,
    `15.4 retry must wait for the 30s backoff, got ${JSON.stringify(skip1)} calls=${dispatchCalls.length}`
  )
  const retry1 = await sweepRecoverableBlocked(sweepDeps(T0 + 30_001))
  assert(
    retry1.retried.length === 1 && retry1.retried[0] === sweepTask.taskId && dispatchCalls.length === 1,
    `15.4 first retry should fire after 30s backoff, got ${JSON.stringify(retry1)} calls=${dispatchCalls.length}`
  )
  const afterRetry1 = sweepStore.getTask(sweepTask.taskId)
  assert(
    afterRetry1.status === 'working' && afterRetry1.recoveryCount === 1,
    `15.4 first retry should bump recoveryCount to 1 and go working, got ${afterRetry1.status}/${afterRetry1.recoveryCount}`
  )
  assert(
    sessionAtDispatch[0] === null,
    `15.4 dead executorSessionId must be cleared before re-dispatch (otherwise session_missing), got ${sessionAtDispatch[0]}`
  )
  assert(
    dispatchCalls[0].cwd === '/Users/x/proj' && dispatchCalls[0].prompt.includes('自动重试 1/3'),
    `15.4 re-dispatch must pass cwd and a 1/3 retry prompt, got ${JSON.stringify(dispatchCalls[0])}`
  )
  assert(
    sweepOutbox.all().some((e) => e.kind === 'assistant_wake' && e.payload.kind === 'auto_retry'),
    '15.4 auto retry must enqueue an auto_retry wake for the main session'
  )

  // 第 2 次：退避 2min
  const T1 = T0 + 40_000
  blockAt(T1)
  const skip2 = await sweepRecoverableBlocked(sweepDeps(T1 + 119_000))
  assert(
    skip2.retried.length === 0 && dispatchCalls.length === 1,
    `15.4 second retry must wait for the 2min backoff, got ${JSON.stringify(skip2)} calls=${dispatchCalls.length}`
  )
  const retry2 = await sweepRecoverableBlocked(sweepDeps(T1 + 120_001))
  assert(
    retry2.retried.length === 1 && sweepStore.getTask(sweepTask.taskId).recoveryCount === 2,
    `15.4 second retry should fire after 2min backoff, got ${JSON.stringify(retry2)} count=${sweepStore.getTask(sweepTask.taskId).recoveryCount}`
  )

  // 第 3 次：退避 8min
  const T2 = T1 + 130_000
  blockAt(T2)
  const skip3 = await sweepRecoverableBlocked(sweepDeps(T2 + 479_000))
  assert(
    skip3.retried.length === 0 && dispatchCalls.length === 2,
    `15.4 third retry must wait for the 8min backoff, got ${JSON.stringify(skip3)} calls=${dispatchCalls.length}`
  )
  const retry3 = await sweepRecoverableBlocked(sweepDeps(T2 + 480_001))
  assert(
    retry3.retried.length === 1 && sweepStore.getTask(sweepTask.taskId).recoveryCount === 3,
    `15.4 third retry should fire after 8min backoff, got ${JSON.stringify(retry3)} count=${sweepStore.getTask(sweepTask.taskId).recoveryCount}`
  )

  // 第 4 次：次数耗尽 → 升级为 waitingOn='user' 并不再自动重试
  const T3 = T2 + 500_000
  blockAt(T3)
  const escalate = await sweepRecoverableBlocked(sweepDeps(T3 + 600_000))
  const escalatedTask = sweepStore.getTask(sweepTask.taskId)
  assert(
    escalate.escalated.length === 1 && escalate.retried.length === 0 && dispatchCalls.length === 3,
    `15.4 exhausted retries must escalate instead of dispatching again, got ${JSON.stringify(escalate)} calls=${dispatchCalls.length}`
  )
  assert(
    escalatedTask.status === 'blocked' &&
      escalatedTask.waitingOn === 'user' &&
      escalatedTask.failure?.code === 'recovery_exhausted' &&
      escalatedTask.blockedReason.includes('自动重试 3 次仍失败'),
    `15.4 escalated task must be blocked(waitingOn=user, recovery_exhausted), got ${JSON.stringify({ status: escalatedTask.status, waitingOn: escalatedTask.waitingOn, failure: escalatedTask.failure, blockedReason: escalatedTask.blockedReason })}`
  )
  assert(
    sweepOutbox.all().filter((e) => e.payload.kind === 'dispatch_failed').length >= 1,
    '15.4 escalation must wake the main session via the dispatch_failed channel'
  )
  // 已升级的任务不再被重复巡检
  const afterEscalate = await sweepRecoverableBlocked(sweepDeps(T3 + 900_000))
  assert(
    afterEscalate.escalated.length === 0 && afterEscalate.retried.length === 0 && dispatchCalls.length === 3,
    `15.4 escalated task must not be swept again, got ${JSON.stringify(afterEscalate)}`
  )

  // needs_human / fatal 的 blocked 任务不得被自动重试
  const humanTask = sweepStore.createTask({ goal: '15.4 等待用户确认', stage: 'implement', executorCwd: '/Users/x/proj' })
  sweepStore.transitionTask(humanTask.taskId, 'blocked', {
    actor: 'user',
    waitingOn: 'user',
    blockedReason: '等待用户拍板'
  })
  const fatalTask = sweepStore.createTask({ goal: '15.4 结构性失败', stage: 'implement', executorCwd: '/Users/x/proj' })
  sweepStore.transitionTask(fatalTask.taskId, 'blocked', {
    actor: 'system',
    waitingOn: 'environment',
    blockedReason: '目标会话不存在',
    failure: { code: 'session_missing', message: 'ACP connection closed', at: T3 + 900_000 }
  })
  const nonRetryable = await sweepRecoverableBlocked(sweepDeps(T3 + 2_000_000))
  assert(
    nonRetryable.retried.length === 0 && dispatchCalls.length === 3,
    `15.4 needs_human/fatal blocked tasks must never be auto retried, got ${JSON.stringify(nonRetryable)}`
  )

  // 重派时遇到不可重试的失败（如 workspace_missing）→ 直接转人工并唤醒，不静默沉底
  const failingStateDir = join(workDir, 'recovery-failing-dispatch-state')
  const failingStore = new TaskStore(failingStateDir)
  const failingOutbox = new AssistantOutbox(failingStateDir, () => 1_000_000)
  const failingTask = failingStore.createTask({
    goal: '15.4 重派遇不可重试失败',
    stage: 'implement',
    executorCwd: '/Users/x/proj'
  })
  failingStore.transitionTask(failingTask.taskId, 'working', {
    actor: 'assistant',
    waitingOn: 'worker',
    executorSessionId: 'sess-fatal',
    attempt: { count: 1, lastRequestId: 'req_fatal', startedAt: 0, confirmedAt: null }
  })
  failingStore.transitionTask(failingTask.taskId, 'blocked', {
    actor: 'system',
    waitingOn: 'environment',
    blockedReason: '派发执行异常：ACP connection closed',
    failure: { code: 'dispatch_failed', message: 'ACP connection closed', at: 6_000_000 }
  })
  const fatalSweep = await sweepRecoverableBlocked({
    store: failingStore,
    outbox: failingOutbox,
    now: 6_100_000,
    force: true,
    isSessionLive: () => false,
    dispatch: async () => ({ ok: false, code: 'workspace_missing', message: '目录不存在：/Users/x/proj' }),
    pump: () => {}
  })
  const fatalAfter = failingStore.getTask(failingTask.taskId)
  assert(
    fatalSweep.escalated.length === 1 &&
      fatalAfter.status === 'blocked' &&
      fatalAfter.waitingOn === 'user' &&
      fatalAfter.failure?.code === 'recovery_exhausted' &&
      fatalAfter.blockedReason.includes('不可重试'),
    `15.4 non-retryable re-dispatch failure must escalate to human, got ${JSON.stringify({ sweep: fatalSweep, status: fatalAfter.status, waitingOn: fatalAfter.waitingOn, failure: fatalAfter.failure, blockedReason: fatalAfter.blockedReason })}`
  )
  assert(
    failingOutbox.all().some((e) => e.payload.kind === 'dispatch_failed'),
    '15.4 non-retryable re-dispatch failure must wake the main session'
  )

  // 退出中（isShuttingDown）不得自动重试
  const exitBlockedTask = sweepStore.createTask({ goal: '15.4 退出中不重试', stage: 'implement', executorCwd: '/Users/x/proj' })
  sweepStore.transitionTask(exitBlockedTask.taskId, 'blocked', {
    actor: 'system',
    waitingOn: 'environment',
    blockedReason: '派发执行异常：ACP connection closed',
    failure: { code: 'dispatch_failed', message: 'ACP connection closed', at: T3 + 3_000_000 }
  })
  coordinatorMod.markShuttingDown('user-quit')
  const duringExit = await sweepRecoverableBlocked(sweepDeps(T3 + 4_000_000))
  coordinatorMod.resetShutdownState()
  assert(
    duringExit.retried.length === 0 && dispatchCalls.length === 3 &&
      sweepStore.getTask(exitBlockedTask.taskId).status === 'blocked',
    `15.4 sweep must be a no-op while shutting down, got ${JSON.stringify(duringExit)} calls=${dispatchCalls.length}`
  )

  // 15.4b sweep 顶层 try/catch（N3）：store 抛错不得变成未处理 rejection
  // （tick 以 `void sweepRecoverableBlocked()` 调用，仓库无全局 unhandledRejection 处理）
  const throwingStore = {
    allTasks: () => sweepStore.allTasks(),
    getTask: (id) => sweepStore.getTask(id),
    transitionTask: (...args) => sweepStore.transitionTask(...args),
    updateTask: (...args) => sweepStore.updateTask(...args),
    queueTokenFor: (task) => sweepStore.queueTokenFor(task),
    bumpRecovery: () => {
      throw new Error('simulated bumpRecovery disk error')
    }
  }
  const dispatchCallsBeforeThrow = dispatchCalls.length
  let throwOutcome = null
  let throwRejected = null
  try {
    throwOutcome = await sweepRecoverableBlocked({
      store: throwingStore,
      outbox: sweepOutbox,
      now: T3 + 5_000_000,
      force: true,
      isSessionLive: () => false,
      dispatch: fakeDispatch,
      pump: () => {}
    })
  } catch (err) {
    throwRejected = err
  }
  assert(
    throwRejected === null,
    `15.4b sweepRecoverableBlocked must swallow store errors instead of rejecting, got ${throwRejected}`
  )
  assert(
    throwOutcome &&
      throwOutcome.retried.length === 0 &&
      throwOutcome.escalated.length === 0 &&
      throwOutcome.skipped === 0 &&
      dispatchCalls.length === dispatchCallsBeforeThrow,
    `15.4b errored sweep must return an empty result and skip dispatching, got ${JSON.stringify(throwOutcome)} calls=${dispatchCalls.length}`
  )
  // 抛错后单飞锁必须释放（下一次巡检仍可正常执行）
  coordinatorMod.resetShutdownState()
  const afterThrowSweep = await sweepRecoverableBlocked(sweepDeps(T3 + 6_000_000))
  assert(
    afterThrowSweep && Array.isArray(afterThrowSweep.retried),
    '15.4b sweep single-flight lock must be released after an errored run'
  )
  // 静态守卫：sweepRecoverableBlocked 必须有顶层 try/catch + console.warn
  const sweepSrcStart = exitGuardSrc.indexOf('export async function sweepRecoverableBlocked')
  const sweepSrcEnd = exitGuardSrc.indexOf('/** 重试次数耗尽', sweepSrcStart)
  const sweepSrc = exitGuardSrc.slice(sweepSrcStart, sweepSrcEnd)
  assert(
    sweepSrcStart > 0 &&
      sweepSrcEnd > sweepSrcStart &&
      sweepSrc.includes('} catch (err) {') &&
      sweepSrc.includes("console.warn('[taskCoordinator] sweepRecoverableBlocked failed:'"),
    '15.4b sweepRecoverableBlocked must wrap its body in a top-level try/catch with console.warn'
  )

  // 15.5 同父任务下被等价新步骤取代的 blocked 兄弟步骤自动 cancelled
  const supDir = join(workDir, 'supersede-state')
  const supStore = new TaskStore(supDir)
  const supParent = supStore.createTask({ goal: '15.5 需求父任务', kind: 'requirement' })
  const makeBlockedSibling = (goal, failureCode, sessionId, checklist) => {
    const created = supStore.createTask({
      goal,
      kind: 'step',
      stage: 'implement',
      parentTaskId: supParent.taskId,
      executorCwd: '/Users/x/proj',
      ...(checklist ? { checklist } : {})
    })
    supStore.transitionTask(created.taskId, 'working', {
      actor: 'assistant',
      waitingOn: 'worker',
      executorSessionId: sessionId,
      attempt: { count: 1, lastRequestId: `req_${created.taskId}`, startedAt: 1_000, confirmedAt: null }
    })
    supStore.transitionTask(created.taskId, 'blocked', {
      actor: 'system',
      waitingOn: 'environment',
      blockedReason: `派发执行异常：${failureCode}`,
      failure: { code: failureCode, message: failureCode, at: 2_000 }
    })
    return created.taskId
  }
  const deadSibling = makeBlockedSibling('15.5 旧步骤（会话已失效）', 'dispatch_failed', 'sess-dead-9')
  const unconfirmedSibling = makeBlockedSibling('15.5 旧步骤（未确认）', 'dispatch_unconfirmed', 'sess-dead-10', ['待办一', '待办二'])
  const liveSibling = makeBlockedSibling('15.5 兄弟步骤（会话仍存活）', 'dispatch_failed', 'sess-live-9')
  const otherFailureSibling = makeBlockedSibling('15.5 兄弟步骤（结构性失败）', 'task_blocked', 'sess-dead-11')
  assert(
    supStore.toView(supParent).rollup.blockedCount === 4,
    `15.5 rollup should start with 4 blocked children, got ${supStore.toView(supParent).rollup.blockedCount}`
  )
  const newStep = supStore.createTask({
    goal: '15.5 等价新步骤',
    kind: 'step',
    stage: 'implement',
    parentTaskId: supParent.taskId,
    executorCwd: '/Users/x/proj'
  })
  const superseded = supersedeBlockedSiblings({
    store: supStore,
    newTaskId: newStep.taskId,
    parentTaskId: supParent.taskId,
    isSessionLive: (sid) => sid === 'sess-live-9'
  })
  assert(
    superseded.length === 2 && superseded.includes(deadSibling) && superseded.includes(unconfirmedSibling),
    `15.5 only dead-session retryable blocked siblings should be superseded, got ${JSON.stringify(superseded)}`
  )
  for (const id of [deadSibling, unconfirmedSibling]) {
    const t = supStore.getTask(id)
    assert(t.status === 'cancelled', `15.5 superseded sibling ${id} should be cancelled, got ${t.status}`)
    assert(
      t.resolution?.supersededBy === newStep.taskId &&
        typeof t.resolution.reason === 'string' &&
        t.resolution.reason.includes(`被等价新步骤 ${newStep.taskId} 取代`),
      `15.5 superseded sibling should record supersededBy + reason, got ${JSON.stringify(t.resolution)}`
    )
  }
  assert(
    supStore.getTask(liveSibling).status === 'blocked' && supStore.getTask(otherFailureSibling).status === 'blocked',
    `15.5 live-session / non-dispatch-failure siblings must stay blocked, got live=${supStore.getTask(liveSibling).status} other=${supStore.getTask(otherFailureSibling).status}`
  )
  assert(
    supStore.toView(supParent).rollup.blockedCount === 2 && supStore.toView(supParent).rollup.cancelledCount === 2,
    `15.5 rollup should drop superseded blocked steps, got blocked=${supStore.toView(supParent).rollup.blockedCount} cancelled=${supStore.toView(supParent).rollup.cancelledCount}`
  )
  // 新步骤不在收敛集合内（自已被排除）
  assert(!superseded.includes(newStep.taskId), '15.5 the new step itself must never be superseded')
  // 非可收敛失败码 / 无 parentTaskId 的判定
  assert(
    isSupersedableBlockedTask({ status: 'blocked', failure: { code: 'session_removed' }, executorSessionId: null }, () => true) === true,
    '15.5 session_removed with no session should be supersedable'
  )
  assert(
    isSupersedableBlockedTask({ status: 'working', failure: { code: 'dispatch_failed' }, executorSessionId: null }, () => false) === false,
    '15.5 non-blocked task must never be supersedable'
  )
  assert(
    supersedeBlockedSiblings({ store: supStore, newTaskId: newStep.taskId, parentTaskId: null }).length === 0,
    '15.5 supersede should be a no-op without parentTaskId'
  )
  // 静态守卫：派发成功路径必须调用 supersedeBlockedSiblings
  assert(
    exitGuardSrc.includes('supersedeBlockedSiblings({ newTaskId: updated.taskId, parentTaskId: updated.parentTaskId })'),
    '15.5 dispatchAssistantTask must converge superseded blocked siblings after a successful dispatch'
  )

  // 15.6 auto_retry 唤醒优先级：低于 dispatch_failed(30) 高于 watchdog_alert(20)
  assert(
    getWakePriority({ kind: 'assistant_wake', payload: { kind: 'auto_retry' } }) === 26,
    '15.6 auto_retry wake priority should be 26 (between dispatch_failed=30 and watchdog_alert=20)'
  )
  // 15.6b 系统环境阻塞自动解除的唤醒：与 worker_idle(60) 同级偏上（58，< worker_idle），且不是紧急告警
  assert(
    getWakePriority({ kind: 'assistant_wake', payload: { kind: 'system_unblocked' } }) === 58,
    `15.6b system_unblocked wake priority should be 58, got ${getWakePriority({ kind: 'assistant_wake', payload: { kind: 'system_unblocked' } })}`
  )
  assert(
    isUrgentWakeKind('system_unblocked') === false,
    '15.6b system_unblocked must not be treated as an urgent wake kind'
  )

  // ------------------------------------------------------------------
  // 15.7 系统自动写入的环境阻塞，随 Worker 恢复执行自动解除
  //   （方案 B：prompt-start 自动恢复；方案 A：mir_agent_monitor retry_now 复用同一 helper）
  // ------------------------------------------------------------------
  const { restoreSystemBlockedTaskOnTurnStart, SYSTEM_UNBLOCK_REASON } = coordinatorMod
  const { canTransitionTask } = taskStoreMod

  // 15.7a 契约锁定：blocked → working 直接转仍然非法（既定约定，恢复必须走两步）
  assert(
    canTransitionTask('blocked', 'working') === false,
    '15.7a blocked→working must stay illegal — restore must go blocked→open→working'
  )
  assert(
    SYSTEM_ENV_BLOCK_CODES.includes('dispatch_failed') &&
      SYSTEM_ENV_BLOCK_CODES.includes('dispatch_unconfirmed') &&
      SYSTEM_ENV_BLOCK_CODES.includes('session_removed') &&
      !SYSTEM_ENV_BLOCK_CODES.includes('recovery_exhausted'),
    `15.7a SYSTEM_ENV_BLOCK_CODES must whitelist system codes and never include recovery_exhausted, got ${JSON.stringify(SYSTEM_ENV_BLOCK_CODES)}`
  )

  // 15.7b 纯函数判定：正例 + 负例集（一件不改）
  const autoBlockedFixture = (over = {}) => ({
    status: 'blocked',
    waitingOn: 'environment',
    attention: null,
    failure: { code: 'dispatch_failed', message: '派发执行异常：模型调用失败：402 Payment Required', at: 1_000 },
    history: [
      { at: 900, from: 'open', to: 'working', actor: 'assistant', reason: 'dispatched to worker' },
      { at: 1_000, from: 'working', to: 'blocked', actor: 'system', reason: '派发执行异常' }
    ],
    dependsOn: [],
    readyAt: null,
    ...over
  })
  assert(
    isSystemAutoBlockedTask(autoBlockedFixture()) === true,
    '15.7b system auto-blocked fixture must be recognized as system auto-blocked'
  )
  const autoBlockedNegatives = [
    { label: "waitingOn='user'", fixture: autoBlockedFixture({ waitingOn: 'user' }) },
    {
      label: "waitingOn='approval' + attention",
      fixture: autoBlockedFixture({
        waitingOn: 'approval',
        attention: { kind: 'approval', question: '请求操作权限：bash', askedAt: 1_000 }
      })
    },
    {
      label: 'attention !== null',
      fixture: autoBlockedFixture({
        attention: { kind: 'question', question: '要不要继续？', askedAt: 1_000 }
      })
    },
    { label: 'failure === null', fixture: autoBlockedFixture({ failure: null }) },
    {
      label: "failure.code='recovery_exhausted'",
      fixture: autoBlockedFixture({
        waitingOn: 'user',
        failure: { code: 'recovery_exhausted', message: 'automatic recovery limit reached', at: 1_000 }
      })
    },
    {
      label: 'history 末条 actor=assistant',
      fixture: autoBlockedFixture({
        history: [
          { at: 900, from: 'open', to: 'working', actor: 'assistant' },
          { at: 1_000, from: 'working', to: 'blocked', actor: 'assistant', reason: 'mir_task 手动置阻塞' }
        ]
      })
    },
    {
      label: 'history 末条 actor=user',
      fixture: autoBlockedFixture({
        history: [
          { at: 900, from: 'open', to: 'working', actor: 'assistant' },
          { at: 1_000, from: 'working', to: 'blocked', actor: 'user', reason: '用户手动置阻塞' }
        ]
      })
    },
    { label: "status='paused'", fixture: autoBlockedFixture({ status: 'paused' }) },
    { label: "status='working'", fixture: autoBlockedFixture({ status: 'working' }) },
    { label: '带未就绪 dependsOn', fixture: autoBlockedFixture({ dependsOn: ['task-upstream'] }) }
  ]
  for (const item of autoBlockedNegatives) {
    assert(
      isSystemAutoBlockedTask(item.fixture) === false,
      `15.7b ${item.label} must NOT be treated as system auto-blocked`
    )
  }

  // 15.7c 真实路径：handleDispatchFailure 写出的 402 blocked → 恢复后字段全对齐
  const unblockDir = join(workDir, 'system-unblock-state')
  const unblockStore = new TaskStore(unblockDir)
  const unblockOutbox = new AssistantOutbox(unblockDir, () => 10_000)
  const unblockTask = unblockStore.createTask({
    goal: '15.7 系统环境阻塞随 Worker 恢复自动解除',
    stage: 'implement',
    executorCwd: '/Users/x/proj'
  })
  unblockStore.transitionTask(unblockTask.taskId, 'working', {
    actor: 'assistant',
    waitingOn: 'worker',
    executorSessionId: 'sess-unblock',
    attempt: { count: 1, lastRequestId: 'req_unblock', startedAt: 1_000, confirmedAt: null }
  })
  const blockedVerdict = handleDispatchFailure({
    taskId: unblockTask.taskId,
    requestId: 'req_unblock',
    sessionId: 'sess-unblock',
    message: '模型调用失败：402 Payment Required',
    store: unblockStore,
    outbox: unblockOutbox,
    pump: () => {},
    now: 2_000,
    shuttingDown: false
  })
  assert(blockedVerdict === 'blocked', `15.7c dispatch failure must block the task, got ${blockedVerdict}`)
  const blockedBefore = unblockStore.getTask(unblockTask.taskId)
  assert(
    blockedBefore.status === 'blocked' &&
      blockedBefore.waitingOn === 'environment' &&
      blockedBefore.failure?.code === 'dispatch_failed' &&
      blockedBefore.blockedReason.includes('派发执行异常'),
    `15.7c dispatch_failed blocked shape mismatch: ${JSON.stringify({ status: blockedBefore.status, waitingOn: blockedBefore.waitingOn, failure: blockedBefore.failure })}
`
  )
  assert(
    isSystemAutoBlockedTask(blockedBefore) === true,
    '15.7c handleDispatchFailure output must be recognized as system auto-blocked'
  )
  // recoveryCount 预设为 1，恢复后必须保持（不得被自动恢复洗白重试预算）
  unblockStore.bumpRecovery(unblockTask.taskId)
  const restoreDeps = { store: unblockStore, outbox: unblockOutbox, pump: () => {} }
  const restoreOutcome = restoreSystemBlockedTaskOnTurnStart('sess-unblock', undefined, restoreDeps)
  assert(
    restoreOutcome && restoreOutcome.restored === true && restoreOutcome.taskId === unblockTask.taskId && restoreOutcome.status === 'working',
    `15.7c restore outcome must report restored working, got ${JSON.stringify(restoreOutcome)}`
  )
  const restoredTask = unblockStore.getTask(unblockTask.taskId)
  assert(restoredTask.status === 'working', `15.7c restored status must be working, got ${restoredTask.status}`)
  assert(restoredTask.waitingOn === 'worker', `15.7c restored waitingOn must be worker, got ${restoredTask.waitingOn}`)
  assert(restoredTask.failure === null, `15.7c restored failure must be null, got ${JSON.stringify(restoredTask.failure)}`)
  assert(restoredTask.blockedReason === '', `15.7c restored blockedReason must be '', got ${restoredTask.blockedReason}`)
  assert(restoredTask.attention === null, `15.7c restored attention must be null, got ${JSON.stringify(restoredTask.attention)}`)
  assert(
    restoredTask.recoveryCount === 1,
    `15.7c recoveryCount must be preserved across auto-unblock, got ${restoredTask.recoveryCount}`
  )
  const unblockTail = restoredTask.history.slice(-2)
  assert(
    unblockTail[0].from === 'blocked' &&
      unblockTail[0].to === 'open' &&
      unblockTail[0].actor === 'system' &&
      unblockTail[0].reason === SYSTEM_UNBLOCK_REASON,
    `15.7c history[-2] must be blocked→open (system), got ${JSON.stringify(unblockTail[0])}`
  )
  assert(
    unblockTail[1].from === 'open' &&
      unblockTail[1].to === 'working' &&
      unblockTail[1].actor === 'system' &&
      unblockTail[1].reason === SYSTEM_UNBLOCK_REASON,
    `15.7c history[-1] must be open→working (system), got ${JSON.stringify(unblockTail[1])}`
  )
  const unblockWakes = unblockOutbox.all().filter((e) => e.payload?.kind === 'system_unblocked')
  assert(
    unblockWakes.length === 1 &&
      unblockWakes[0].payload.taskId === unblockTask.taskId &&
      String(unblockWakes[0].payload.text).includes('自动解除'),
    `15.7c auto-unblock must enqueue exactly one system_unblocked wake, got ${JSON.stringify(unblockWakes)}`
  )
  // 幂等：prompt-start 与 retry_now 两个入口先后命中同一任务，第二次不得再改历史
  const historyLenAfterRestore = restoredTask.history.length
  const secondOutcome = restoreSystemBlockedTaskOnTurnStart('sess-unblock', unblockTask.taskId, restoreDeps)
  assert(
    secondOutcome && secondOutcome.restored === true && secondOutcome.status === 'working',
    `15.7c second call must report already-restored working (idempotent), got ${JSON.stringify(secondOutcome)}`
  )
  assert(
    unblockStore.getTask(unblockTask.taskId).history.length === historyLenAfterRestore,
    '15.7c second call must not add history entries'
  )
  assert(
    unblockOutbox.all().filter((e) => e.payload?.kind === 'system_unblocked').length === 1,
    '15.7c second call must not enqueue another system_unblocked wake'
  )

  // 15.7d 负例：人工 blocked / 待用户拍板（attention）走同一 helper → revision 不变
  const keepStore = new TaskStore(join(workDir, 'system-unblock-negative'))
  const keepOutbox = new AssistantOutbox(join(workDir, 'system-unblock-negative'), () => 10_000)
  const keepDeps = { store: keepStore, outbox: keepOutbox, pump: () => {} }
  const manualTask = keepStore.createTask({
    goal: '15.7d 人工阻塞不得被自动恢复',
    stage: 'implement',
    executorCwd: '/Users/x/proj'
  })
  keepStore.transitionTask(manualTask.taskId, 'working', {
    actor: 'assistant',
    waitingOn: 'worker',
    executorSessionId: 'sess-manual-block',
    attempt: { count: 1, lastRequestId: 'req_manual', startedAt: 1_000, confirmedAt: null }
  })
  keepStore.transitionTask(manualTask.taskId, 'blocked', {
    actor: 'assistant',
    waitingOn: 'user',
    blockedReason: '需要用户拍板是否继续',
    attention: { kind: 'decision', question: '是否继续？', askedAt: 2_000 }
  })
  const manualRevision = keepStore.getTask(manualTask.taskId).revision
  const manualOutcome = restoreSystemBlockedTaskOnTurnStart('sess-manual-block', manualTask.taskId, keepDeps)
  assert(
    manualOutcome && manualOutcome.restored === false && manualOutcome.status === 'blocked',
    `15.7d manual/attention blocked task must not be restored, got ${JSON.stringify(manualOutcome)}`
  )
  assert(
    keepStore.getTask(manualTask.taskId).revision === manualRevision,
    `15.7d manual blocked task revision must stay ${manualRevision}, got ${keepStore.getTask(manualTask.taskId).revision}`
  )
  assert(
    keepOutbox.all().filter((e) => e.payload?.kind === 'system_unblocked').length === 0,
    '15.7d manual blocked task must not enqueue a system_unblocked wake'
  )

  // 15.7e 负例：等待审批（approval + attention）同样不是系统环境阻塞
  const approvalTask = keepStore.createTask({
    goal: '15.7e 等待审批不得被自动恢复',
    stage: 'implement',
    executorCwd: '/Users/x/proj'
  })
  keepStore.transitionTask(approvalTask.taskId, 'working', {
    actor: 'assistant',
    waitingOn: 'worker',
    executorSessionId: 'sess-approval-block',
    attempt: { count: 1, lastRequestId: 'req_approval', startedAt: 1_000, confirmedAt: null }
  })
  keepStore.transitionTask(approvalTask.taskId, 'blocked', {
    actor: 'system',
    waitingOn: 'approval',
    blockedReason: 'Worker 请求操作权限：bash',
    attention: { kind: 'approval', question: 'Worker 请求操作权限：bash', askedAt: 2_000, ref: 'req_perm_1' }
  })
  const approvalRevision = keepStore.getTask(approvalTask.taskId).revision
  const approvalOutcome = restoreSystemBlockedTaskOnTurnStart('sess-approval-block', approvalTask.taskId, keepDeps)
  assert(
    approvalOutcome && approvalOutcome.restored === false && approvalOutcome.status === 'blocked',
    `15.7e approval-blocked task must not be restored, got ${JSON.stringify(approvalOutcome)}`
  )
  assert(
    keepStore.getTask(approvalTask.taskId).revision === approvalRevision,
    '15.7e approval-blocked task revision must stay unchanged'
  )

  // 15.7f 无绑定会话 / 空 sessionId：安全返回 null，不抛错
  assert(
    restoreSystemBlockedTaskOnTurnStart('sess-not-bound-anywhere', undefined, keepDeps) === null,
    '15.7f unknown session must return null'
  )
  assert(
    restoreSystemBlockedTaskOnTurnStart('', undefined, keepDeps) === null,
    '15.7f empty sessionId must return null'
  )

  // 15.7g 源码静态守卫：prompt-start 分支确实调了恢复 helper；bridge 的 retry_now 复用同一 helper（不复制逻辑）
  const promptStartIdx = exitGuardSrc.indexOf("if (event.type === 'prompt-start')")
  const promptEndIdx = exitGuardSrc.indexOf("if (event.type === 'prompt-end')")
  const promptStartBlock = exitGuardSrc.slice(promptStartIdx, promptEndIdx)
  assert(
    promptStartIdx > 0 &&
      promptStartBlock.includes('restoreSystemBlockedTaskOnTurnStart(event.sessionId, event.taskId)'),
    '15.7g prompt-start branch must call restoreSystemBlockedTaskOnTurnStart(sessionId, taskId)'
  )
  const confirmIdx = promptStartBlock.indexOf('s.confirmDispatchTurnStart(event.sessionId)')
  const restoreCallIdx = promptStartBlock.indexOf('restoreSystemBlockedTaskOnTurnStart(')
  assert(
    confirmIdx >= 0 && restoreCallIdx > confirmIdx,
    '15.7g restore must run after confirmDispatchTurnStart inside prompt-start'
  )
  const bridgeSrcForRetry = readFileSync(join(root, 'src/main/assistant/bridge.ts'), 'utf8')
  const retryNowIdx = bridgeSrcForRetry.indexOf("if (action === 'retry_now')")
  const retryNowBlock = bridgeSrcForRetry.slice(retryNowIdx, retryNowIdx + 1_400)
  assert(
    retryNowIdx > 0 && retryNowBlock.includes('restoreSystemBlockedTaskOnTurnStart('),
    '15.7g bridge retry_now branch must reuse restoreSystemBlockedTaskOnTurnStart (shared helper)'
  )
  assert(
    retryNowBlock.includes('taskRestored') && retryNowBlock.includes('taskId:'),
    '15.7g bridge retry_now result must expose taskId / taskRestored'
  )
  assert(
    !/transitionTask\(/.test(retryNowBlock),
    '15.7g bridge must not duplicate task state transitions (no transitionTask in retry_now branch)'
  )

  // 16. 子步骤排序（shared/assistantTasks.ts 纯函数）+ rollup.activeSessions 排序断言
  const sharedTasksMod = await import(
    pathToFileURL(bundle('src/shared/assistantTasks.ts', 'assistantTasks.mjs')).href
  )
  const {
    ASSISTANT_TASK_STAGE_ORDER,
    ASSISTANT_TASK_STATUS_WEIGHT,
    ASSISTANT_TASK_ATTENTION_WEIGHT,
    taskStageRank,
    taskStatusWeight,
    taskAttentionWeight,
    compareTaskSteps,
    sortTaskSteps,
    isStepTaskRow,
    taskStageTagOf
  } = sharedTasksMod

  // 16.1 阶段固定序 + 未知阶段沉底
  assert(
    ASSISTANT_TASK_STAGE_ORDER.join(',') === 'research,design,implement,verify,release',
    `16.1 stage order must be research→design→implement→verify→release, got ${ASSISTANT_TASK_STAGE_ORDER.join(',')}`
  )
  assert(
    taskStageRank('research') === 0 && taskStageRank('release') === 4,
    '16.1 known stages must rank 0..4'
  )
  assert(
    taskStageRank('unknown_stage') === 5 && taskStageRank(undefined) === 5 && taskStageRank(null) === 5,
    '16.1 unknown/missing stage must rank last'
  )
  // 16.2 状态权重表（唯一口径）：working > blocked > open > paused > done > failed > cancelled
  assert(
    ['working', 'blocked', 'open', 'paused', 'done', 'failed', 'cancelled']
      .map((s) => ASSISTANT_TASK_STATUS_WEIGHT[s])
      .join(',') === '0,1,2,3,4,5,6',
    `16.2 status weight table mismatch: ${JSON.stringify(ASSISTANT_TASK_STATUS_WEIGHT)}`
  )
  assert(
    taskStatusWeight('cancelled') === 6 && taskStatusWeight('unknown_status') === 7,
    '16.2 unknown status must sort after every known status'
  )

  // 16.2b 顶层任务列表权重（需用户干预程度）：blocked 置顶，不得被步骤列表权重覆盖
  assert(
    ASSISTANT_TASK_ATTENTION_WEIGHT && typeof ASSISTANT_TASK_ATTENTION_WEIGHT === 'object',
    '16.2b ASSISTANT_TASK_ATTENTION_WEIGHT must be exported as a named constant from shared/assistantTasks.ts'
  )
  assert(
    ['blocked', 'working', 'open', 'paused', 'done', 'failed', 'cancelled']
      .map((s) => ASSISTANT_TASK_ATTENTION_WEIGHT[s])
      .join(',') === '0,1,2,3,4,5,6',
    `16.2b attention weight table mismatch: ${JSON.stringify(ASSISTANT_TASK_ATTENTION_WEIGHT)}`
  )
  assert(
    taskAttentionWeight('blocked') === 0 && taskAttentionWeight('working') === 1,
    '16.2b top-level list must rank blocked above working'
  )
  assert(
    taskAttentionWeight('blocked') < taskAttentionWeight('working') &&
      taskAttentionWeight('unknown_status') === 7,
    '16.2b blocked must sort before working in the attention table; unknown status last'
  )
  // 两套权重语义不得互梱：步骤列表 working 优先，顶层列表 blocked 优先
  assert(
    taskStatusWeight('working') < taskStatusWeight('blocked') &&
      taskAttentionWeight('blocked') < taskAttentionWeight('working'),
    '16.2b step weights and attention weights must stay two distinct semantics'
  )
  // 静态守卫：顶层权重只能来自 shared 的具名常量，前端不得再写一份内联数组/对象
  const rpSource = readFileSync(join(root, 'src/renderer/src/components/center/RemotePanel.vue'), 'utf8')
  assert(
    rpSource.includes('taskAttentionWeight('),
    '16.2b RemotePanel must consume shared taskAttentionWeight'
  )
  assert(
    !/const\s+TASK_STATUS_PRIORITY\b/.test(rpSource) && !/\bworking:\s*0\b/.test(rpSource),
    '16.2b RemotePanel must not inline its own status priority table (single source of truth lives in shared/assistantTasks.ts)'
  )

  // 16.3 乱序输入 → 严格等于预期顺序（含未知 stage、cancelled、同阶段状态分组、createdAt 正序）
  const shuffledSteps = [
    // 用户实测回放：三个 updatedAt 严格递减，修复前 cancelled 的 implement 排第一
    { taskId: 'task_impl_cancelled', stage: 'implement', status: 'cancelled', createdAt: 100, updatedAt: 1797607767463 },
    { taskId: 'task_impl_working', stage: 'implement', status: 'working', createdAt: 200, updatedAt: 1797607763947 },
    { taskId: 'task_research_done', stage: 'research', status: 'done', createdAt: 300, updatedAt: 1797607460352 },
    // 同阶段同状态：createdAt 正序
    { taskId: 'task_impl_open_late', stage: 'implement', status: 'open', createdAt: 500, updatedAt: 9 },
    { taskId: 'task_impl_open_early', stage: 'implement', status: 'open', createdAt: 400, updatedAt: 999999 },
    // 同阶段：blocked 必须在 working 之下、open 之上
    { taskId: 'task_impl_blocked', stage: 'implement', status: 'blocked', createdAt: 1, updatedAt: 5 },
    // 后期阶段 + 未知阶段
    { taskId: 'task_verify_open', stage: 'verify', status: 'open', createdAt: 50, updatedAt: 50 },
    { taskId: 'task_design_failed', stage: 'design', status: 'failed', createdAt: 20, updatedAt: 20 },
    { taskId: 'task_unknown_stage', stage: 'mystery', status: 'working', createdAt: 1, updatedAt: 2 },
    { taskId: 'task_no_stage', status: 'working', createdAt: 1, updatedAt: 3 }
  ]
  const sortedIds = sortTaskSteps(shuffledSteps).map((s) => s.taskId)
  const expectedIds = [
    'task_research_done', // research / done
    'task_design_failed', // design / failed
    'task_impl_working', // implement / working(0)
    'task_impl_blocked', // implement / blocked(1)
    'task_impl_open_early', // implement / open(2) 且 createdAt 更早
    'task_impl_open_late',
    'task_impl_cancelled', // implement / cancelled(6) 沉底
    'task_verify_open', // verify
    // 未知 / 缺失 stage 沉底，同秩内按 taskId 字典序兑底（task_no_stage < task_unknown_stage）
    'task_no_stage',
    'task_unknown_stage'
  ]
  assert(
    sortedIds.join('|') === expectedIds.join('|'),
    `16.3 step order mismatch:\n  got      ${sortedIds.join(' | ')}\n  expected ${expectedIds.join(' | ')}`
  )
  // 纯函数：不得改动入参
  assert(
    shuffledSteps[0].taskId === 'task_impl_cancelled',
    '16.3 sortTaskSteps must not mutate the input array'
  )
  // 空列表 / 单元素
  assert(sortTaskSteps([]).length === 0, '16.3 empty list should sort to empty list')
  assert(sortTaskSteps([shuffledSteps[0]])[0].taskId === 'task_impl_cancelled', '16.3 single item should be preserved')
  // 比较器自反/反对称
  assert(compareTaskSteps(shuffledSteps[0], shuffledSteps[0]) === 0, '16.3 comparator must be reflexive')

  // 16.4 cancelled 不再排最前：即使它 updatedAt 最新，也必须沉到同阶段末尾
  const cancelledFirst = sortTaskSteps([
    { taskId: 'a_cancelled', stage: 'implement', status: 'cancelled', createdAt: 1, updatedAt: Number.MAX_SAFE_INTEGER },
    { taskId: 'b_working', stage: 'implement', status: 'working', createdAt: 2, updatedAt: 1 }
  ])
  assert(cancelledFirst[0].taskId === 'b_working' && cancelledFirst[1].taskId === 'a_cancelled', '16.4 cancelled step must sink even with the newest updatedAt')

  // 16.5 需求单行不展示阶段标签（只有 step 才有 stage 标签）
  assert(
    isStepTaskRow({ kind: 'requirement', parentTaskId: null }) === false &&
      isStepTaskRow({ kind: undefined, parentTaskId: null }) === false &&
      isStepTaskRow({ kind: 'step', parentTaskId: null }) === true &&
      isStepTaskRow({ kind: undefined, parentTaskId: 'task_req' }) === true,
    '16.5 isStepTaskRow must classify requirements (incl. kind-less top-level tasks) as non-step'
  )
  assert(
    taskStageTagOf({ kind: 'requirement', parentTaskId: null, stage: 'implement' }) === null &&
      taskStageTagOf({ kind: 'requirement', parentTaskId: 'task_x', stage: 'implement' }) === null &&
      taskStageTagOf({ kind: undefined, parentTaskId: null, stage: 'implement' }) === null &&
      taskStageTagOf({ kind: 'step', parentTaskId: 'task_req', stage: 'verify' }) === 'verify' &&
      taskStageTagOf({ kind: 'step', parentTaskId: 'task_req', stage: null }) === null,
    '16.5 requirement rows must never expose a stage tag'
  )

  // 16.6 数据层：TaskStore.buildRollup().activeSessions 已按新口径排序（不再按 updatedAt 倒序）
  const orderDir = join(workDir, 'step-order-state')
  const orderStore = new TaskStore(orderDir)
  const orderReq = orderStore.createTask({ goal: '16.6 需求：看板排序', kind: 'requirement', acceptance: '顺序可控' })
  const sResearch = orderStore.createTask({
    goal: '16.6 research step',
    kind: 'step',
    stage: 'research',
    parentTaskId: orderReq.taskId,
    executorSessionId: 'sess-r'
  })
  const sImplWorking = orderStore.createTask({
    goal: '16.6 implement working',
    kind: 'step',
    stage: 'implement',
    parentTaskId: orderReq.taskId,
    executorSessionId: 'sess-w'
  })
  const sImplCancelled = orderStore.createTask({
    goal: '16.6 implement cancelled',
    kind: 'step',
    stage: 'implement',
    parentTaskId: orderReq.taskId,
    executorSessionId: 'sess-c'
  })
  orderStore.transitionTask(sResearch.taskId, 'done', { summary: '调研完成' })
  orderStore.transitionTask(sImplWorking.taskId, 'working', { waitingOn: 'worker' })
  orderStore.transitionTask(sImplCancelled.taskId, 'cancelled', { reason: '用户取消' })
  const orderRollup = orderStore.toView(orderStore.getTask(orderReq.taskId)).rollup
  assert(orderRollup && orderRollup.activeSessions.length === 3, '16.6 rollup should list all 3 steps')
  const orderIds = orderRollup.activeSessions.map((s) => s.taskId)
  const expectedOrderIds = [sResearch.taskId, sImplWorking.taskId, sImplCancelled.taskId]
  assert(
    orderIds.join('|') === expectedOrderIds.join('|'),
    `16.6 rollup.activeSessions must be stage-ordered (research → implement; cancelled 沉底):\n  got      ${orderIds.join(' | ')}\n  expected ${expectedOrderIds.join(' | ')}`
  )
  // 同一需求单下，cancelled 步骤的 updatedAt 最新，但必须排在同阶段 working 之后
  assert(
    orderRollup.activeSessions[2].status === 'cancelled' && orderRollup.activeSessions[1].status === 'working',
    `16.6 cancelled step must sink below working, got ${orderRollup.activeSessions.map((s) => s.status).join(',')}`
  )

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
