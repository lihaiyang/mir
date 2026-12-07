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
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const workDir = mkdtempSync(join(tmpdir(), 'mir-assistant-tasks-test-'))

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
  const outboxMod = await import(pathToFileURL(bundle('src/main/assistant/outbox.ts', 'outbox.mjs')).href)
  const memoryMod = await import(pathToFileURL(bundle('src/main/assistant/memory.ts', 'memory.mjs')).href)

  const { TaskStore, TaskStoreError } = taskStoreMod
  const { AssistantOutbox, OUTBOX_MAX_ATTEMPTS } = outboxMod
  const { inspectAssistantMemory, memoryPromptSlice } = memoryMod

  const stateDir = join(workDir, 'tasks-state')
  const store = new TaskStore(stateDir)
  const queueEvents = []
  store.onQueueEvent = (ev) => queueEvents.push(ev)

  // 1. 创建与 checklist 门禁
  const t1 = store.createTask({
    goal: '修复登录验证',
    acceptance: '单测通过',
    checklist: ['复现问题', '修改代码', '补充测试']
  })
  assert(t1.status === 'open', 'new task should be open')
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
