#!/usr/bin/env node
/**
 * Super-agent P3（统一对象引用图 + Inline & Spill + Chain of Recall）专项自测。
 *
 * 验证：
 * 1. TaskStore 多层父子任务 + DAG 依赖场景下 `toView().refs`
 *    （parentTaskId / childTaskIds / dependsOn / blockedBy / dependents / executorSessionId / worktreePath）
 *    的正确性与状态变更后的实时刷新；
 * 2. 会话消息分页截取、默认末尾截取、beforeIndex 向前翻页、messageIndex 精确放大与
 *    truncated / originalChars spill 元信息；
 * 3. Session ↔ Task 双向反查（executorSessionId -> linkedTaskIds）。
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const workDir = mkdtempSync(join(tmpdir(), 'mir-chain-of-recall-test-'))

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

function assertDeepEqual(actual, expected, msg) {
  const a = JSON.stringify(actual)
  const b = JSON.stringify(expected)
  if (a !== b) {
    throw new Error(`${msg}\n  actual:   ${a}\n  expected: ${b}`)
  }
}

async function testTaskRefsGraph(TaskStore) {
  const stateDir = join(workDir, 'tasks-graph')
  const store = new TaskStore(stateDir)

  // 根任务（调研）
  const rootTask = store.createTask({
    goal: '总需求：改造链式召回',
    stage: 'research',
    executorCwd: '/Users/dev/mir'
  })

  // 子任务 A（实现，位于 worktree，绑定 worker-a）
  const childA = store.createTask({
    goal: '子任务 A：实现 TaskStore refs',
    stage: 'implement',
    parentTaskId: rootTask.taskId,
    executorSessionId: 'worker-a',
    executorCwd: '/tmp/mir-wt-mir-p3-refs'
  })

  // 子任务 B（实现，依赖 A，位于普通目录）
  const childB = store.createTask({
    goal: '子任务 B：实现 Inline & Spill',
    stage: 'implement',
    parentTaskId: rootTask.taskId,
    dependsOn: [childA.taskId],
    executorSessionId: 'worker-b',
    executorCwd: '/Users/dev/mir'
  })

  // 孙任务 C（验收，父任务为 B，同时依赖 A 和 B，位于 worktree）
  const grandChildC = store.createTask({
    goal: '孙任务 C：独立只读验收',
    stage: 'verify',
    parentTaskId: childB.taskId,
    dependsOn: [childA.taskId, childB.taskId],
    executorSessionId: 'worker-a',
    executorCwd: '/tmp/mir-wt-mir-p3-verify'
  })

  // 1) 初始态校验
  const rootView = store.toView(store.getTask(rootTask.taskId))
  assertDeepEqual(
    rootView.refs,
    {
      parentTaskId: null,
      childTaskIds: [childA.taskId, childB.taskId],
      dependsOn: [],
      blockedBy: [],
      dependents: [],
      executorSessionId: null,
      worktreePath: null
    },
    'rootTask.refs should list direct children and null worktreePath for normal cwd'
  )

  const aView = store.toView(store.getTask(childA.taskId))
  assertDeepEqual(
    aView.refs,
    {
      parentTaskId: rootTask.taskId,
      childTaskIds: [],
      dependsOn: [],
      blockedBy: [],
      dependents: [childB.taskId, grandChildC.taskId],
      executorSessionId: 'worker-a',
      worktreePath: '/tmp/mir-wt-mir-p3-refs'
    },
    'childA.refs should include worktreePath, executorSessionId, and both downstream dependents'
  )

  const bView = store.toView(store.getTask(childB.taskId))
  assertDeepEqual(
    bView.refs,
    {
      parentTaskId: rootTask.taskId,
      childTaskIds: [grandChildC.taskId],
      dependsOn: [childA.taskId],
      blockedBy: [childA.taskId],
      dependents: [grandChildC.taskId],
      executorSessionId: 'worker-b',
      worktreePath: null
    },
    'childB.refs should show blockedBy=[childA], childTaskIds=[grandChildC], dependents=[grandChildC]'
  )

  const cView = store.toView(store.getTask(grandChildC.taskId))
  assertDeepEqual(
    cView.refs,
    {
      parentTaskId: childB.taskId,
      childTaskIds: [],
      dependsOn: [childA.taskId, childB.taskId],
      blockedBy: [childA.taskId, childB.taskId],
      dependents: [],
      executorSessionId: 'worker-a',
      worktreePath: '/tmp/mir-wt-mir-p3-verify'
    },
    'grandChildC.refs should show both A and B in blockedBy'
  )

  // 2) 状态变更实时刷新：childA 置为 done 后，B 与 C 的 blockedBy 应实时移除 childA
  store.transitionTask(childA.taskId, 'done')

  const bViewAfterA = store.toView(store.getTask(childB.taskId))
  assertDeepEqual(bViewAfterA.refs.blockedBy, [], 'childB.refs.blockedBy should become empty once childA is done')
  assertDeepEqual(bViewAfterA.refs.dependsOn, [childA.taskId], 'childB.refs.dependsOn should remain intact')

  const cViewAfterA = store.toView(store.getTask(grandChildC.taskId))
  assertDeepEqual(
    cViewAfterA.refs.blockedBy,
    [childB.taskId],
    'grandChildC.refs.blockedBy should only contain childB after childA is done'
  )

  // 3) childB 置为 done 后，grandChildC.refs.blockedBy 变为空
  store.transitionTask(childB.taskId, 'done')
  const cViewAfterB = store.toView(store.getTask(grandChildC.taskId))
  assertDeepEqual(cViewAfterB.refs.blockedBy, [], 'grandChildC.refs.blockedBy should become empty after childB is done')

  // 4) 更新 executorSessionId / executorCwd 后 refs 实时同步
  store.updateTask(childB.taskId, {
    executorSessionId: 'worker-b-2',
    executorCwd: '/tmp/mir-wt-mir-p3-b2'
  })
  const bViewUpdated = store.toView(store.getTask(childB.taskId))
  assert(bViewUpdated.refs.executorSessionId === 'worker-b-2', 'refs.executorSessionId should update immediately')
  assert(bViewUpdated.refs.worktreePath === '/tmp/mir-wt-mir-p3-b2', 'refs.worktreePath should update immediately')

  // 5) 反向查询 Session -> linkedTaskIds
  const linkedToWorkerA = store
    .allTasks()
    .filter((t) => t.executorSessionId === 'worker-a')
    .map((t) => t.taskId)
  assertDeepEqual(
    linkedToWorkerA,
    [childA.taskId, grandChildC.taskId],
    'worker-a should link to both childA and grandChildC'
  )

  console.log('✓ [1/2] TaskStore bidirectional refs & real-time refresh passed')
}

function testReadAgentSpill(sliceAgentConversationMessages) {
  const longText = 'X'.repeat(1200)
  const rawItems = [
    { kind: 'thought', at: 1, text: 'internal thought should be filtered out' },
    { kind: 'user', at: 10, text: 'msg-0' },
    { kind: 'agent', at: 20, text: 'msg-1' },
    { kind: 'tool', at: 30, text: 'tool-2', toolCall: { title: 'read_file', status: 'completed' } },
    { kind: 'agent', at: 40, text: longText }, // filtered index 3
    { kind: 'user', at: 50, text: 'msg-4' },
    { kind: 'agent', at: 60, text: 'msg-5' }
  ]

  // 1) 默认从末尾取最近 limit=3 条（向后兼容）
  const latest = sliceAgentConversationMessages(rawItems, { limit: 3, maxChars: 300 })
  assertDeepEqual(
    latest.pagination,
    {
      totalMessages: 6,
      startIndex: 3,
      endIndex: 6,
      hasMoreOlder: true,
      nextBeforeIndex: 3,
      nextFromIndex: null
    },
    'default slice should take last 3 messages with pagination meta'
  )
  assertDeepEqual(
    latest.messages.map((m) => m.index),
    [3, 4, 5],
    'returned messages should carry 0-based indices'
  )
  assert(latest.messages[0].truncated === true, 'long message should be marked truncated')
  assert(latest.messages[0].originalChars === 1200, 'truncated message should include originalChars=1200')
  assert(latest.messages[0].text.length === 300, 'truncated message text should be clipped to maxChars=300')
  assert(latest.messages[1].truncated === undefined, 'short message should not be marked truncated')

  // 2) 使用 nextBeforeIndex 向前翻页
  const older = sliceAgentConversationMessages(rawItems, {
    limit: 2,
    beforeIndex: latest.pagination.nextBeforeIndex,
    maxChars: 300
  })
  assertDeepEqual(
    older.pagination,
    {
      totalMessages: 6,
      startIndex: 1,
      endIndex: 3,
      hasMoreOlder: true,
      nextBeforeIndex: 1,
      nextFromIndex: 3
    },
    'beforeIndex=3 with limit=2 should return [1, 3)'
  )
  assertDeepEqual(
    older.messages.map((m) => m.index),
    [1, 2],
    'older page should have indices [1, 2]'
  )
  assert(older.messages[1].toolTitle === 'read_file' && older.messages[1].toolStatus === 'completed', 'tool metadata should be preserved')

  // 3) 继续向前翻页到头
  const oldest = sliceAgentConversationMessages(rawItems, {
    limit: 5,
    beforeIndex: older.pagination.nextBeforeIndex
  })
  assertDeepEqual(
    oldest.pagination,
    {
      totalMessages: 6,
      startIndex: 0,
      endIndex: 1,
      hasMoreOlder: false,
      nextBeforeIndex: null,
      nextFromIndex: 1
    },
    'oldest page should clamp startIndex=0 and set hasMoreOlder=false, nextBeforeIndex=null'
  )
  assertDeepEqual(
    oldest.messages.map((m) => m.index),
    [0],
    'oldest page should contain only index 0'
  )

  // 4) 使用 messageIndex 精确放大读取被截断的单条消息
  const zoomed = sliceAgentConversationMessages(rawItems, {
    messageIndex: 3,
    maxChars: 5000
  })
  assertDeepEqual(
    zoomed.pagination,
    {
      totalMessages: 6,
      startIndex: 3,
      endIndex: 4,
      hasMoreOlder: true,
      nextBeforeIndex: 3,
      nextFromIndex: 4
    },
    'messageIndex=3 should return exact single-item slice [3, 4)'
  )
  assert(zoomed.messages.length === 1 && zoomed.messages[0].index === 3, 'zoomed slice should contain only index 3')
  assert(zoomed.messages[0].truncated === undefined, 'zoomed message with larger maxChars should not be truncated')
  assert(zoomed.messages[0].text.length === 1200, 'zoomed message should return full 1200 chars')

  // 5) 区间读取 fromIndex/toIndex + nextFromIndex 向后续读
  const range = sliceAgentConversationMessages(rawItems, { fromIndex: 1, toIndex: 3, maxChars: 300 })
  assertDeepEqual(
    range.pagination,
    {
      totalMessages: 6,
      startIndex: 1,
      endIndex: 3,
      hasMoreOlder: true,
      nextBeforeIndex: 1,
      nextFromIndex: 3
    },
    'fromIndex=1,toIndex=3 should return [1, 3) with nextFromIndex=3'
  )
  assertDeepEqual(
    range.messages.map((m) => m.index),
    [1, 2],
    'range slice should carry indices [1, 2]'
  )
  const rangeTail = sliceAgentConversationMessages(rawItems, { fromIndex: 1, toIndex: 6, maxChars: 300 })
  assert(rangeTail.pagination.nextFromIndex === null, 'range reaching the end should set nextFromIndex=null')

  // 6) 越界 messageIndex 返回空数组且不崩溃
  const outOfRange = sliceAgentConversationMessages(rawItems, { messageIndex: 99 })
  assert(outOfRange.messages.length === 0, 'out-of-range messageIndex should return empty messages')
  assert(outOfRange.pagination.totalMessages === 6, 'out-of-range pagination should still report totalMessages')

  console.log('✓ [2/2] Inline & Spill pagination, beforeIndex, messageIndex & truncation meta passed')
}

async function run() {
  const taskStoreMod = await import(pathToFileURL(bundle('src/main/assistant/taskStore.ts', 'taskStore.mjs')).href)
  const spillMod = await import(pathToFileURL(bundle('src/main/assistant/readAgentSpill.ts', 'readAgentSpill.mjs')).href)

  await testTaskRefsGraph(taskStoreMod.TaskStore)
  testReadAgentSpill(spillMod.sliceAgentConversationMessages)

  console.log('ALL chain-of-recall selftests PASSED')
}

try {
  await run()
} finally {
  rmSync(workDir, { recursive: true, force: true })
}
