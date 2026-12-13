#!/usr/bin/env node
/**
 * task-pause:selftest — 任务系统「暂停 / 恢复」能力自动化自测。
 *
 * 使用 esbuild 将 TypeScript 模块打包到临时目录运行，验证：
 * 1. TASK_STATUS_TONE 对 paused 的语义映射及 statusColors 导出完整性
 * 2. TaskStore 状态机：open/working/blocked → paused 合法性；paused → open/working/done/failed/cancelled 合法性
 * 3. paused 状态保留 executorSessionId / executorCwd 等上下文，且 queueTokenFor 为 null
 * 4. 父子联动（reconcileParentRequirement）：子任务无 working/blocked 但存在 paused 时，父任务同步为 paused(waitingOn: 'user')；rollup.pausedCount 统计正确；子任务恢复后父任务随之恢复
 * 5. cascadeCancel 对处于 paused 的下游依赖任务同样级联取消
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const workDir = mkdtempSync(join(tmpdir(), 'mir-task-pause-test-'))

function bundle(relSrc, outName) {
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
      '--log-level=warning'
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
  const statusColorsMod = await import(pathToFileURL(bundle('src/shared/statusColors.ts', 'statusColors.mjs')).href)

  const {
    TaskStore,
    TASK_STATUSES,
    ACTIVE_STATUSES,
    WAITING_ON_BY_STATUS,
    canTransitionTask
  } = taskStoreMod
  const { TASK_STATUS_TONE, taskStatusTone, taskStatusColorVars } = statusColorsMod

  // 1. TASK_STATUS_TONE & 状态枚举覆盖
  assert(TASK_STATUSES.includes('paused'), 'TASK_STATUSES should include paused')
  assert(ACTIVE_STATUSES.includes('paused'), 'ACTIVE_STATUSES should include paused')
  assert(WAITING_ON_BY_STATUS.paused === 'user', 'WAITING_ON_BY_STATUS.paused should be user')
  assert(TASK_STATUS_TONE.paused === 'inactive', 'TASK_STATUS_TONE.paused should be inactive')
  assert(taskStatusTone('paused') === 'inactive', 'taskStatusTone(paused) should return inactive')
  const vars = taskStatusColorVars('paused')
  assert(vars['--status-color'] === 'var(--text-faint)', 'paused --status-color should use --text-faint')

  // 2. 状态转移矩阵验证
  for (const from of ['open', 'working', 'blocked']) {
    assert(canTransitionTask(from, 'paused'), `${from} -> paused should be allowed`)
  }
  for (const to of ['open', 'working', 'done', 'failed', 'cancelled']) {
    assert(canTransitionTask('paused', to), `paused -> ${to} should be allowed`)
  }

  const store = new TaskStore(join(workDir, 'tasks-state'))

  // 3. 单任务暂停保留 executorSessionId & executorCwd，恢复为 open
  const single = store.createTask({
    goal: '单任务暂停恢复测试',
    executorAgentId: 'mir-harness',
    executorSessionId: 'ses_worker_123',
    executorCwd: '/tmp/mir-wt-demo'
  })
  store.transitionTask(single.taskId, 'working', {
    actor: 'assistant',
    waitingOn: 'worker'
  })
  const pausedSingle = store.transitionTask(single.taskId, 'paused', {
    actor: 'user',
    waitingOn: 'user',
    reason: '用户手动暂停'
  })
  assert(pausedSingle.status === 'paused', 'single task should transition to paused')
  assert(pausedSingle.waitingOn === 'user', 'paused task should wait on user')
  assert(pausedSingle.executorSessionId === 'ses_worker_123', 'paused task must preserve executorSessionId')
  assert(pausedSingle.executorCwd === '/tmp/mir-wt-demo', 'paused task must preserve executorCwd')
  assert(store.queueTokenFor(pausedSingle) === null, 'paused task queueToken should be null')
  assert(store.activeTasks().some((t) => t.taskId === single.taskId), 'paused task should remain in activeTasks')

  const resumedSingle = store.transitionTask(single.taskId, 'open', {
    actor: 'user',
    waitingOn: 'assistant',
    reason: '用户恢复执行'
  })
  assert(resumedSingle.status === 'open', 'resumed task should transition to open')
  assert(resumedSingle.waitingOn === 'assistant', 'resumed task should wait on assistant')
  assert(resumedSingle.executorSessionId === 'ses_worker_123', 'resumed task should preserve executorSessionId')

  // 4. 父子联动 & rollup.pausedCount
  const parent = store.createTask({
    goal: '父需求单',
    kind: 'requirement'
  })
  const c1 = store.createTask({
    goal: '子任务 1',
    kind: 'step',
    parentTaskId: parent.taskId,
    executorSessionId: 'ses_child_1'
  })
  const c2 = store.createTask({
    goal: '子任务 2',
    kind: 'step',
    parentTaskId: parent.taskId,
    executorSessionId: 'ses_child_2'
  })
  store.transitionTask(c1.taskId, 'working', { actor: 'assistant', waitingOn: 'worker' })
  store.transitionTask(c2.taskId, 'working', { actor: 'assistant', waitingOn: 'worker' })
  assert(store.getTask(parent.taskId).status === 'working', 'parent should be working while children are working')

  // 暂停 c1，c2 仍在 working -> 父任务保持 working
  store.transitionTask(c1.taskId, 'paused', { actor: 'user', waitingOn: 'user', reason: '暂停 c1' })
  assert(store.getTask(parent.taskId).status === 'working', 'parent should remain working when c2 is still working')

  // 暂停 c2 -> 无 working/blocked，存在 paused -> 父任务同步为 paused(waitingOn: 'user')
  store.transitionTask(c2.taskId, 'paused', { actor: 'user', waitingOn: 'user', reason: '暂停 c2' })
  const pausedParent = store.getTask(parent.taskId)
  assert(pausedParent.status === 'paused', 'parent should reconcile to paused when all active children are paused')
  assert(pausedParent.waitingOn === 'user', 'paused parent should wait on user')

  const parentView = store.toView(pausedParent)
  assert(parentView.rollup?.pausedCount === 2, `rollup.pausedCount should be 2, got ${parentView.rollup?.pausedCount}`)

  // 恢复 c1 为 working -> 父任务自动从 paused 恢复为 working
  store.transitionTask(c1.taskId, 'open', { actor: 'user', waitingOn: 'assistant', reason: '恢复 c1' })
  store.transitionTask(c1.taskId, 'working', { actor: 'assistant', waitingOn: 'worker', reason: '继续执行 c1' })
  assert(store.getTask(parent.taskId).status === 'working', 'parent should reconcile back to working when child resumes working')

  // 5. cascadeCancel 对处于 paused 的下游任务同样级联取消
  const up = store.createTask({ goal: '上游任务' })
  const downPaused = store.createTask({ goal: '下游已暂停任务', dependsOn: [up.taskId] })
  store.transitionTask(downPaused.taskId, 'paused', { actor: 'user', waitingOn: 'user', reason: '先暂停' })

  const cascadeRes = store.cascadeCancel(up.taskId, '上游需求取消', '测试级联取消')
  assert(cascadeRes.cancelled.includes(up.taskId), 'cascadeCancel should cancel upstream task')
  assert(cascadeRes.cancelled.includes(downPaused.taskId), 'cascadeCancel should also cancel paused downstream task')
  assert(store.getTask(downPaused.taskId).status === 'cancelled', 'paused downstream task should become cancelled')

  console.log('task-pause:selftest passed')
}

run()
  .catch((err) => {
    console.error('task-pause:selftest failed:', err)
    process.exitCode = 1
  })
  .finally(() => {
    rmSync(workDir, { recursive: true, force: true })
  })
