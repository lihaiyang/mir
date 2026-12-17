#!/usr/bin/env node
/**
 * acp-tab-restore:selftest — 「重启后恢复 ACP 会话」回归自测。
 *
 * 背景（用户反馈）：「之前在 002 工作区有个 mir harness 的会话，重启之后会话就没了，也无法找到历史。」
 * 根因是重启后主进程 sessionManager.sessions 为空，渲染器只剩一个「带着 sessionId 的 acp-chat Tab」，
 * 却没有任何重新挂载的链路；同时历史列表组件被摘掉注册 → 桌面端零入口。
 *
 * 覆盖（全部纯 Node，不启动 Electron）：
 *   R1 重启场景（acpGetState().sessions === []）下 restoreTabs() 能按 tab.acpSessionId + acp-history
 *      反查 agentId / cwd 并调用 acpLoadSession；**只挂载当前可见的那个 Tab**（懒挂载），
 *      其余 Tab 只秒开本地快照、不拉起 Agent 进程；重复调用不重复挂载（防重入）。
 *   R2 session-removed 带 reason:'load-failed' / 'agent-disconnected' 不得关闭 Tab，
 *      只有 reason:'closed' 才关。
 *   R3 loadSession 失败但本地 acp-chats 快照存在时：Tab 保留、items 非空、状态回落 closed。
 *   R4 recentClosedTabs 记录 acpSessionId，凭它重开被关掉的 ACP 聊天 Tab（loadSession 被调用）。
 *   R4b 嵌套项目（Tab 属于父项目、会话 cwd 在子项目目录）不得另建重复 Tab（projectId 透传）。
 *   R4c 非激活项目重开（placeholder cwd 为空）不得回落 activeProject 另建重复 Tab。
 *   R4d 内置引擎 MIR Harness 永远可用（不可禁用、不在 config.agents 里）：即使 config.agents
 *       为空（外部 agent 全删 / 全禁用），占位也不会永停 loading —— resolveDefaultAgentId()
 *       仍返回 mir-harness，占位收敛为「已加载 / 可恢复」而非 loading 转圈。
 *   R5 trimPerAgent 新上限（500）生效，且不裁掉「未归档 + 最近」条目。
 *   R6 源码结构守卫：App.vue 调用 restoreTabs / builtin.ts 不再注册 acp-agents 面板 /
 *      LeftPane 右键菜单不再有「历史会话（N）」（已于 v0.3.135 删除）/ layout.ts 强制把老 'acp-agents' 值回落 files。
 *   R7 新建 Agent 会话一律新开 acp-chat 标签（含 mir-workspace）/ forkSession 新开分支标签。
 *   R8 切换已有会话 = 复用当前 agent 标签（就地改绑）：decideSessionPick 的 rebind-here 分支 /
 *      shouldReuseChatTab 所有项目为真（仅排除 __remote__，v0.3.139 放宽） / 源码守卫（onSidebarPick 接线、
 *      改绑先于 loadSession、pendingPermissions 守卫、createSession 不再复用、ChatComposer 清草稿）/
 *      逃生舱（⌘/Ctrl/Alt + 点击 → 强制新开标签）/ 共用存活判定
 *      （planChatRebind：改绑到仍存活的会话只 updateTab + setActiveTab、不重发 session/load；
 *      loading / closed / 未知仍调 1 次 loadSession）/ store 层反事实对照 + loadSession 并发去重。
 *
 * 运行：node scripts/acp-tab-restore-selftest.mjs（或 npm run acp-tab-restore:selftest）
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import Module, { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

process.env.NODE_PATH = join(resolve(dirname(fileURLToPath(import.meta.url)), '..'), 'node_modules')
Module._initPaths?.()

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const work = mkdtempSync(join(tmpdir(), 'mir-acp-tab-restore-selftest-'))
const require = createRequire(import.meta.url)
const esbuild = join(root, 'node_modules/.bin/esbuild')

let passed = 0
let failed = 0

function check(name, cond, detail = '') {
  if (cond) {
    passed++
    console.log(`  PASS  ${name}`)
  } else {
    failed++
    console.error(`  FAIL  ${name}${detail ? ` -> ${detail}` : ''}`)
  }
}

/* ------------------------------ 打包助手 ------------------------------ */

function bundle(entry, outFile, extraArgs = []) {
  execFileSync(
    esbuild,
    [entry, '--bundle', '--platform=node', '--format=cjs', `--outfile=${outFile}`, '--log-level=error', ...extraArgs],
    { cwd: root, stdio: 'pipe' }
  )
  return require(outFile)
}

/* --------------------- 渲染器 store bundle（pinia 外置） --------------------- */

const piniaPath = require.resolve('pinia')
const storesEntry = join(work, 'stores-entry.ts')
writeFileSync(
  storesEntry,
  [
    `export * from ${JSON.stringify(join(root, 'src/renderer/src/stores/acp.ts'))}`,
    `export { useTabStore } from ${JSON.stringify(join(root, 'src/renderer/src/stores/tabs.ts'))}`,
    `export { useProjectStore } from ${JSON.stringify(join(root, 'src/renderer/src/stores/projects.ts'))}`,
    `export { useRecentStore } from ${JSON.stringify(join(root, 'src/renderer/src/stores/recent.ts'))}`,
    `export { createPinia, setActivePinia } from 'pinia'`
  ].join('\n'),
  'utf8'
)
const storesMod = bundle(storesEntry, join(work, 'stores.cjs'), [
  `--alias:pinia=${piniaPath}`,
  `--alias:@shared=${join(root, 'src/shared')}`
])

const { useAcpStore, useTabStore, useProjectStore, useRecentStore, createPinia, setActivePinia } = storesMod

/* ------------------------------ 假 electronAPI ------------------------------ */

const DEFAULT_AGENTS = [
  { id: 'mir-harness', name: 'MIR Harness', command: 'mir-harness', args: [], enabled: true },
  { id: 'pi', name: 'pi', command: 'pi', args: [], enabled: true }
]

function makeSessionDetail(sessionId, agentId, cwd) {
  return {
    sessionId,
    agentId,
    agentName: agentId === 'mir-harness' ? 'MIR Harness' : agentId,
    cwd,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_100_000,
    status: 'active',
    supportsLoad: true,
    supportsResume: false
  }
}

function makeSnapshot(sessionId, agentId, cwd, count = 3) {
  const items = []
  for (let i = 0; i < count; i += 1) {
    items.push({ kind: 'user', id: `${sessionId}-u${i}`, at: 1_700_000_000_000 + i, text: `历史消息 ${i}` })
    items.push({
      kind: 'agent',
      id: `${sessionId}-a${i}`,
      at: 1_700_000_000_100 + i,
      text: `历史回复 ${i}`,
      streaming: false
    })
  }
  return {
    sessionId,
    agentId,
    agentName: agentId,
    cwd,
    updatedAt: 1_700_000_100_000,
    items,
    total: items.length,
    from: 0,
    completeness: 'full'
  }
}

/**
 * 造一份 window.electronAPI stub。
 * state 字段：
 *   sessions         acpGetState() 带回的内存会话（重启场景 = []）
 *   history          acpListHistory() 的历史条目
 *   snapshots        sessionId -> acp-chats 本地快照（模拟磁盘上的 acp-chats/*.jsonl）
 *   loadSessionFails true 时 acpLoadSession 抛错（模拟 Agent 起不来）
 */
function installApi(state) {
  const kv = new Map()
  const calls = { loadSession: [], createSession: [], chatWindows: [] }
  const base = {
    storeGet: async (k) => (kv.has(k) ? kv.get(k) : null),
    storeSet: async (k, v) => {
      kv.set(k, v)
    },
    acpGetConfig: async () => ({
      agents: state.agents ?? DEFAULT_AGENTS,
      defaultWorkingDirectory: '',
      mcpServers: [],
      logTraffic: false,
      smoothStreaming: false,
      autoOpenModifiedFiles: true
    }),
    acpGetState: async () => ({ agents: [], sessions: state.sessions ?? [], permissions: [] }),
    acpListHistory: async () => state.history ?? [],
    acpAgentMonitorList: async () => [],
    acpGetAgents: async () => [],
    onAcpEvent: () => () => {},
    onAcpAgentMonitor: () => () => {},
    acpLoadChatItemsWindow: async (sessionId, opts) => {
      calls.chatWindows.push({ sessionId, opts })
      return state.snapshots?.[sessionId] ?? null
    },
    acpLoadSession: async (agentId, sessionId, cwd) => {
      calls.loadSession.push({ agentId, sessionId, cwd })
      if (state.loadSessionFails) throw new Error('agent failed to start')
      return makeSessionDetail(sessionId, agentId, cwd)
    },
    acpCreateSession: async (agentId, cwd) => {
      calls.createSession.push({ agentId, cwd })
      return makeSessionDetail(`created-${calls.createSession.length}`, agentId, cwd)
    },
    acpListSessions: async () => [],
    acpReadChatItems: async () => null,
    acpSaveChatItems: async () => {},
    acpCloseSession: async () => {},
    acpDisconnectAgent: async () => {}
  }
  globalThis.window = {
    electronAPI: new Proxy(base, {
      get(target, prop) {
        if (prop in target) return target[prop]
        // 未显式 stub 的通道一律 async 空操作，避免无关分支把测试带崩
        return async () => undefined
      }
    })
  }
  return calls
}

/** 起一套干净的 pinia + 两个项目（p2 激活） */
function bootstrapStores() {
  setActivePinia(createPinia())
  const projectStore = useProjectStore()
  projectStore.projects = [
    { id: 'p2', name: 'proj-002', path: '/tmp/proj-002' },
    { id: 'p3', name: 'proj-003', path: '/tmp/proj-003' }
  ]
  projectStore.activeProjectId = 'p2'
  const tabStore = useTabStore()
  const acpStore = useAcpStore()
  const recentStore = useRecentStore()
  return { projectStore, tabStore, acpStore, recentStore }
}

const flush = () => new Promise((r) => setTimeout(r, 0))

async function run() {
  /* ============================ R1 重启后恢复 ============================ */
  console.log('\n[R1] 重启场景：restoreTabs() 按 tab.acpSessionId + 历史反查 agentId/cwd 并懒挂载')
  {
    const calls = installApi({
      sessions: [], // 主进程重启后 sessions 为空
      history: [
        {
          agentId: 'mir-harness',
          sessionId: 's-002',
          cwd: '/tmp/proj-002',
          role: 'worker',
          title: '002 工作区会话',
          firstPrompt: '002 的历史提问',
          createdAt: 1_700_000_000_000,
          lastActiveAt: 1_700_000_900_000
        },
        {
          agentId: 'pi',
          sessionId: 's-003',
          cwd: '/tmp/proj-003',
          role: 'worker',
          title: '003 工作区会话',
          firstPrompt: '003 的历史提问',
          createdAt: 1_700_000_000_000,
          lastActiveAt: 1_700_000_800_000
        }
      ],
      snapshots: {
        's-002': makeSnapshot('s-002', 'mir-harness', '/tmp/proj-002'),
        's-003': makeSnapshot('s-003', 'pi', '/tmp/proj-003')
      }
    })
    const { tabStore, acpStore } = bootstrapStores()
    // 两个历史 Tab：p2 的可见（active project + 分屏激活），p3 的不可见
    const tabVisible = await tabStore.addTab('p2', 'acp-chat', { acpSessionId: 's-002', title: '002 工作区会话' })
    await tabStore.addTab('p3', 'acp-chat', { acpSessionId: 's-003', title: '003 工作区会话' })
    await tabStore.setActiveTab('p2', tabVisible.id)

    // 抢焦点探针：openChatTab 只在 activate !== false 时才调 setActiveTab。
    // 注意不能靠「当前激活 Tab 还是谁」来判断——对同一个 Tab 调 setActiveTab 是 no-op，
    // 那种断言在变异（去掉 activate:false）下不会变红。
    const activeTabCalls = []
    const origSetActiveTab = tabStore.setActiveTab
    tabStore.setActiveTab = (...args) => {
      activeTabCalls.push(args)
      return origSetActiveTab(...args)
    }

    await acpStore.init()
    check('R1-0 init 后 sessions 为空（重启现场）', Object.keys(acpStore.sessions).length === 0, JSON.stringify(Object.keys(acpStore.sessions)))

    const res = await acpStore.restoreTabs()
    await flush()

    check(
      'R1-1 restoreTabs 统计到 2 个待恢复 Tab、只立即挂载 1 个',
      res.total === 2 && res.restored === 1,
      JSON.stringify(res)
    )
    check(
      'R1-2 可见 Tab 用 acp-history 反查到的 agentId/cwd 调用了 acpLoadSession',
      calls.loadSession.length === 1 &&
        calls.loadSession[0].sessionId === 's-002' &&
        calls.loadSession[0].agentId === 'mir-harness' &&
        calls.loadSession[0].cwd === '/tmp/proj-002',
      JSON.stringify(calls.loadSession)
    )
    check(
      'R1-3 不可见 Tab 只秒开本地快照（sessions 有占位、items 非空），不拉起 Agent',
      Boolean(acpStore.sessions['s-003']) &&
        acpStore.sessions['s-003'].items.length > 0 &&
        !calls.loadSession.some((c) => c.sessionId === 's-003'),
      JSON.stringify({
        has: Boolean(acpStore.sessions['s-003']),
        items: acpStore.sessions['s-003']?.items?.length,
        calls: calls.loadSession.map((c) => c.sessionId)
      })
    )
    check(
      'R1-4 恢复中的 Tab 不抢焦点（setActiveTab 调用计数为 0）',
      activeTabCalls.length === 0 &&
        tabStore.getGroupActiveTabId('p2', tabStore.getFocusedGroupId('p2')) === tabVisible.id,
      `setActiveTab calls=${JSON.stringify(activeTabCalls)}`
    )
    tabStore.setActiveTab = origSetActiveTab

    // 防重入：再跑一次不得重复 loadSession
    const before = calls.loadSession.length
    await acpStore.restoreTabs()
    await flush()
    check('R1-5 restoreTabs 幂等（重复调用不重复挂载）', calls.loadSession.length === before, `before=${before} after=${calls.loadSession.length}`)

    // 懒挂载：s-003 的 Tab 变成可见后由 restoreTabSession 挂上
    await tabStore.setActiveTab('p3', tabStore.getAllTabs('p3')[0].id)
    acpStore.restoreTabSession('s-003', { projectId: 'p3', activate: false })
    await flush()
    await flush()
    check(
      'R1-6 不可见 Tab 在变为可见后按需挂载（用历史里的 pi + /tmp/proj-003）',
      calls.loadSession.some((c) => c.sessionId === 's-003' && c.agentId === 'pi' && c.cwd === '/tmp/proj-003'),
      JSON.stringify(calls.loadSession)
    )
  }

  /* ==================== R1b 历史缺失时兜底项目目录 + 默认 Agent ==================== */
  console.log('\n[R1b] acp-history 查不到该会话时，兜底用 Tab 所属项目目录 + 默认 Agent')
  {
    const calls = installApi({ sessions: [], history: [], snapshots: {} })
    const { tabStore, acpStore } = bootstrapStores()
    await tabStore.addTab('p2', 'acp-chat', { acpSessionId: 's-orphan', title: '孤儿会话' })
    await acpStore.init()
    await acpStore.restoreTabs()
    await flush()
    check(
      'R1b-1 兜底 cwd = 项目目录、agentId = 默认启用 Agent',
      calls.loadSession.length === 1 &&
        calls.loadSession[0].sessionId === 's-orphan' &&
        calls.loadSession[0].cwd === '/tmp/proj-002' &&
        calls.loadSession[0].agentId === 'mir-harness',
      JSON.stringify(calls.loadSession)
    )
  }

  /* ==================== R2 session-removed 按 reason 分流 ==================== */
  console.log('\n[R2] session-removed：只有 closed 才关 Tab，load-failed / agent-disconnected 保留 Tab')
  {
    const calls = installApi({ sessions: [], history: [], snapshots: {} })
    const { tabStore, acpStore } = bootstrapStores()
    await tabStore.addTab('p2', 'acp-chat', { acpSessionId: 's-keep', title: '要被保留的会话' })
    const detail = makeSessionDetail('s-keep', 'mir-harness', '/tmp/proj-002')
    const hasTab = () => tabStore.getAllTabs('p2').some((t) => t.acpSessionId === 's-keep')

    acpStore.handleEvent({ type: 'session-created', session: detail })
    acpStore.handleEvent({ type: 'session-removed', sessionId: 's-keep', reason: 'load-failed' })
    await flush()
    check('R2-1 reason=load-failed：会话被丢弃但 Tab 保留', !acpStore.sessions['s-keep'] && hasTab())

    acpStore.handleEvent({ type: 'session-created', session: detail })
    acpStore.handleEvent({ type: 'session-removed', sessionId: 's-keep', reason: 'agent-disconnected' })
    await flush()
    check('R2-2 reason=agent-disconnected：会话被丢弃但 Tab 保留', !acpStore.sessions['s-keep'] && hasTab())

    acpStore.handleEvent({ type: 'session-created', session: detail })
    acpStore.handleEvent({ type: 'session-removed', sessionId: 's-keep', reason: 'closed' })
    await flush()
    check('R2-3 reason=closed：会话与 Tab 一起关闭', !acpStore.sessions['s-keep'] && !hasTab())

    // disconnectAgent 也不得关 Tab
    await tabStore.addTab('p2', 'acp-chat', { acpSessionId: 's-keep2', title: '断连也要保留' })
    acpStore.handleEvent({ type: 'session-created', session: makeSessionDetail('s-keep2', 'mir-harness', '/tmp/proj-002') })
    await acpStore.disconnectAgent('mir-harness')
    await flush()
    check(
      'R2-4 disconnectAgent：丢弃内存会话但不关 Tab',
      !acpStore.sessions['s-keep2'] && tabStore.getAllTabs('p2').some((t) => t.acpSessionId === 's-keep2')
    )
    check('R2-5 未产生任何 acpCreateSession 副作用', calls.createSession.length === 0, JSON.stringify(calls.createSession))
  }

  /* ==================== R3 恢复失败：Tab 保留 + 本地快照兜底 ==================== */
  // 注：磁盘格式（acp-chats/*.jsonl）对渲染进程完全不透明 —— 本脚本只通过
  // acpLoadChatItemsWindow / acpSaveChatItems 这两个 IPC 打交道，不感知 JSONL 内部结构
  console.log('\n[R3] loadSession 失败但本地 acp-chats 存在：Tab 保留、items 非空')
  {
    const calls = installApi({
      sessions: [],
      history: [
        {
          agentId: 'mir-harness',
          sessionId: 's-fail',
          cwd: '/tmp/proj-002',
          role: 'worker',
          title: '恢复会失败的会话',
          createdAt: 1_700_000_000_000,
          lastActiveAt: 1_700_000_500_000
        }
      ],
      snapshots: { 's-fail': makeSnapshot('s-fail', 'mir-harness', '/tmp/proj-002', 4) },
      loadSessionFails: true
    })
    const { tabStore, acpStore } = bootstrapStores()
    await tabStore.addTab('p2', 'acp-chat', { acpSessionId: 's-fail', title: '恢复会失败的会话' })
    await acpStore.init()
    await acpStore.restoreTabs()
    await flush()
    const state = acpStore.sessions['s-fail']
    check('R3-1 确实尝试过 acpLoadSession', calls.loadSession.length === 1, JSON.stringify(calls.loadSession))
    check(
      'R3-2 恢复失败后 Tab 仍在（没有 closeSessionTabs）',
      tabStore.getAllTabs('p2').some((t) => t.acpSessionId === 's-fail')
    )
    check('R3-3 本地快照兜底：items 非空', Boolean(state) && state.items.length > 0, String(state?.items?.length))
    check('R3-4 会话状态回落 closed（不再无限 loading）', state?.session?.status === 'closed', String(state?.session?.status))
  }

  /* ==================== R4 recentClosedTabs 带 acpSessionId 可重开 ==================== */
  console.log('\n[R4] 关闭的 ACP Tab 记下 acpSessionId，可凭它重开')
  {
    const calls = installApi({
      sessions: [],
      history: [
        {
          agentId: 'mir-harness',
          sessionId: 's-reopen',
          cwd: '/tmp/proj-002',
          role: 'worker',
          title: '被关掉的会话',
          createdAt: 1_700_000_000_000,
          lastActiveAt: 1_700_000_700_000
        }
      ],
      snapshots: { 's-reopen': makeSnapshot('s-reopen', 'mir-harness', '/tmp/proj-002') }
    })
    const { tabStore, acpStore, recentStore } = bootstrapStores()
    const tab = await tabStore.addTab('p2', 'acp-chat', { acpSessionId: 's-reopen', title: '被关掉的会话' })
    await tabStore.closeTab('p2', tab.id)
    await flush()

    const closed = recentStore.popClosedTab()
    check(
      'R4-1 recentClosedTabs 保留了 acpSessionId（而不是只记 type/title）',
      Boolean(closed) && closed.tab.acpSessionId === 's-reopen' && closed.tab.type === 'acp-chat',
      JSON.stringify(closed?.tab)
    )
    check('R4-2 关闭后 Tab 确实不在了', !tabStore.getAllTabs('p2').some((t) => t.acpSessionId === 's-reopen'))

    // 复刻 App.vue reopenLastClosedTab 的 acp-chat 分支
    await acpStore.init()
    await tabStore.addTab(closed.projectId, 'acp-chat', { acpSessionId: closed.tab.acpSessionId, title: closed.tab.title })
    const meta = acpStore.restoreMetaFor(closed.tab.acpSessionId, closed.projectId)
    await acpStore.loadSession(meta.agentId, closed.tab.acpSessionId, meta.cwd, { projectId: closed.projectId })
    await flush()
    check(
      'R4-3 重开后 Tab 挂回原 sessionId 且用历史反查到的 agentId/cwd 调用了 acpLoadSession',
      tabStore.getAllTabs('p2').some((t) => t.acpSessionId === 's-reopen') &&
        calls.loadSession.some((c) => c.sessionId === 's-reopen' && c.agentId === 'mir-harness' && c.cwd === '/tmp/proj-002'),
      JSON.stringify(calls.loadSession)
    )
  }

  /* ==================== R4b 嵌套项目不产生重复 Tab ==================== */
  console.log('\n[R4b] 嵌套项目：Tab 属于父项目、会话 cwd 在子项目目录 → 不另建重复 Tab')
  {
    const calls = installApi({
      sessions: [],
      history: [
        {
          agentId: 'mir-harness',
          sessionId: 's-nest',
          cwd: '/tmp/proj-003/sub', // 会话实际跑在嵌套子项目目录
          role: 'worker',
          title: '嵌套项目会话',
          createdAt: 1_700_000_000_000,
          lastActiveAt: 1_700_000_600_000
        }
      ],
      snapshots: { 's-nest': makeSnapshot('s-nest', 'mir-harness', '/tmp/proj-003/sub') }
    })
    const { projectStore, tabStore, acpStore } = bootstrapStores()
    // 父项目 p3 = /tmp/proj-003，嵌套子项目 p3sub = /tmp/proj-003/sub（最长前缀会命中它）
    projectStore.projects = [
      { id: 'p2', name: 'proj-002', path: '/tmp/proj-002' },
      { id: 'p3', name: 'proj-003', path: '/tmp/proj-003' },
      { id: 'p3sub', name: 'proj-003-sub', path: '/tmp/proj-003/sub' }
    ]
    projectStore.activeProjectId = 'p3'
    const tab = await tabStore.addTab('p3', 'acp-chat', { acpSessionId: 's-nest', title: '嵌套项目会话' })
    await tabStore.setActiveTab('p3', tab.id)
    await acpStore.init()
    await acpStore.restoreTabs()
    await flush()
    await flush()
    const allNestTabs = projectStore.projects.flatMap((p) =>
      tabStore.getAllTabs(p.id).filter((t) => t.type === 'acp-chat' && t.acpSessionId === 's-nest')
    )
    check(
      'R4b-1 嵌套项目下 restoreTabs 仍只挂回原 Tab（全项目只 1 个同 sessionId Tab）',
      calls.loadSession.length === 1 && allNestTabs.length === 1 && allNestTabs[0].projectId === 'p3',
      JSON.stringify({ calls: calls.loadSession.length, tabs: allNestTabs.map((t) => t.projectId) })
    )
    check(
      'R4b-2 嵌套子项目 p3sub 没有被凭空塞入重复 Tab',
      tabStore.getAllTabs('p3sub').length === 0,
      JSON.stringify(tabStore.getAllTabs('p3sub').map((t) => t.type))
    )
  }

  /* ==================== R4c 非激活项目重开不产生重复 Tab ==================== */
  console.log('\n[R4c] ⌘⇧T 重开非激活项目的 ACP Tab：placeholder cwd 为空也不得回落 activeProject 另建')
  {
    const calls = installApi({
      sessions: [],
      history: [
        {
          agentId: 'mir-harness',
          sessionId: 's-inactive',
          cwd: '/tmp/proj-003',
          role: 'worker',
          title: '非激活项目的会话',
          createdAt: 1_700_000_000_000,
          lastActiveAt: 1_700_000_650_000
        }
      ],
      snapshots: { 's-inactive': makeSnapshot('s-inactive', 'mir-harness', '/tmp/proj-003') }
    })
    const { projectStore, tabStore, acpStore } = bootstrapStores() // activeProjectId = p2
    await acpStore.init()
    // 复刻 App.vue reopenAcpChatTab：先 addTab(projectId=p3)，再 loadSession 透传 projectId
    await tabStore.addTab('p3', 'acp-chat', { acpSessionId: 's-inactive', title: '非激活项目的会话' })
    const meta = acpStore.restoreMetaFor('s-inactive', 'p3')
    await acpStore.loadSession(meta.agentId, 's-inactive', meta.cwd, { projectId: 'p3' })
    await flush()
    const allTabs = projectStore.projects.flatMap((p) =>
      tabStore.getAllTabs(p.id).filter((t) => t.type === 'acp-chat' && t.acpSessionId === 's-inactive')
    )
    check(
      'R4c-1 重开后全局仍只 1 个 Tab，且就在 p3',
      allTabs.length === 1 && allTabs[0].projectId === 'p3',
      JSON.stringify(allTabs.map((t) => t.projectId))
    )
    check(
      'R4c-2 激活项目 p2 没有被塞入重复 Tab',
      !tabStore.getAllTabs('p2').some((t) => t.acpSessionId === 's-inactive'),
      JSON.stringify(tabStore.getAllTabs('p2').map((t) => t.acpSessionId))
    )
    check('R4c-3 确实用历史里的 agentId/cwd 做了 loadSession', calls.loadSession.length === 1)
  }

  /* ==================== R4d 内置引擎永远可用：占位不永停 loading ==================== */
  console.log('\n[R4d] 内置引擎永远可用（agents=[] 也不会永停 loading）')
  {
    // 场景 A：外部 agent 一个都没有（config.agents = []）→ 默认 agent 仍是内置引擎 mir-harness，
    // 因此占位一定会被真正 load 掉，不会停在 loading 转圈。
    const calls = installApi({ sessions: [], history: [], snapshots: {}, agents: [] })
    const { tabStore, acpStore } = bootstrapStores()
    const tab = await tabStore.addTab('p2', 'acp-chat', { acpSessionId: 's-noagent', title: '外部 Agent 全删' })
    await tabStore.setActiveTab('p2', tab.id)
    await acpStore.init()
    const res = await acpStore.restoreTabs()
    await flush()
    await flush()
    const stateA = acpStore.sessions['s-noagent']
    check(
      'R4d-1 config.agents 为空时仍用内置引擎恢复（占位不停在 loading）',
      res.total === 1 && res.restored === 1 && Boolean(stateA) && stateA.loading === false,
      JSON.stringify({ res, loading: stateA?.loading, status: stateA?.session?.status })
    )
    check(
      'R4d-1b 恢复用的 agentId 是内置引擎 mir-harness（不是空串 / 不是外部 agent）',
      calls.loadSession.length === 1 && calls.loadSession[0].agentId === 'mir-harness',
      JSON.stringify(calls.loadSession)
    )
    check(
      'R4d-2 Tab 保留（可手动重试，不被静默关掉）',
      tabStore.getAllTabs('p2').some((t) => t.acpSessionId === 's-noagent')
    )
    // restoreAttempted 生效：再触发也不会反复 load
    const probe = {
      session: {
        sessionId: 's-noagent',
        agentId: '',
        agentName: '',
        cwd: '',
        createdAt: 1,
        updatedAt: 1,
        status: 'loading',
        supportsLoad: false,
        supportsResume: false
      },
      items: [],
      historyHeadCount: 0,
      pendingPermissions: [],
      promptInFlight: false,
      queuedInputs: 0,
      queuedItems: [],
      loading: true,
      metrics: { totalInputTokens: 0, totalOutputTokens: 0 }
    }
    const loadsBeforeProbe = calls.loadSession.length
    acpStore.sessions['s-noagent'] = probe
    await acpStore.restoreTabSession('s-noagent', { projectId: 'p2', activate: false })
    await flush()
    const afterProbe = acpStore.sessions['s-noagent']
    check(
      'R4d-3 同一会话只尝试一次（restoreAttempted 已记录，不再重复 load）',
      Boolean(afterProbe) && afterProbe.loading === true && calls.loadSession.length === loadsBeforeProbe,
      JSON.stringify({ loading: afterProbe?.loading, loads: calls.loadSession.length })
    )

    // 场景 B：有本地快照 → 秒开只读浏览，且仍会拉起内置引擎恢复
    installApi({
      sessions: [],
      history: [],
      snapshots: { 's-noagent2': makeSnapshot('s-noagent2', 'mir-harness', '/tmp/proj-002', 2) },
      agents: []
    })
    const b = bootstrapStores()
    const tabB = await b.tabStore.addTab('p2', 'acp-chat', { acpSessionId: 's-noagent2', title: '外部 Agent 全删但有快照' })
    await b.tabStore.setActiveTab('p2', tabB.id)
    await b.acpStore.init()
    await b.acpStore.restoreTabs()
    await flush()
    await flush()
    const stateB = b.acpStore.sessions['s-noagent2']
    check(
      'R4d-4 有本地快照：loading 收敛为 false 且 items 仍可浏览',
      Boolean(stateB) && stateB.loading === false && stateB.items.length > 0,
      JSON.stringify({ loading: stateB?.loading, status: stateB?.session?.status, items: stateB?.items?.length })
    )
  }

  /* ==================== R5 trimPerAgent 新上限 500 ==================== */
  console.log('\n[R5] trimPerAgent：上限 500 生效且不裁「未归档 + 最近」条目')
  {
    const electronStub = join(work, 'electron-stub.mjs')
    writeFileSync(
      electronStub,
      `export const app = { getPath: () => ${JSON.stringify(join(work, 'user-data'))}, isPackaged: false, getVersion: () => '0.0.0' };\n` +
        `export const ipcMain = { handle: () => {}, on: () => {} };\n` +
        `export default { app, ipcMain };\n`,
      'utf8'
    )
    const historyOut = join(work, 'history.cjs')
    execFileSync(
      esbuild,
      [
        join(root, 'src/main/acp/history.ts'),
        '--bundle',
        '--platform=node',
        '--format=cjs',
        `--outfile=${historyOut}`,
        `--alias:electron=${electronStub}`,
        '--log-level=error'
      ],
      { cwd: root, stdio: 'pipe' }
    )
    const { trimPerAgent } = require(historyOut)

    const now = 1_700_000_000_000
    const entries = []
    // 495 条已归档旧会话（lastActiveAt 反而更新）+ 20 条未归档（lastActiveAt 更旧）= 515 > 500
    for (let i = 0; i < 495; i += 1) {
      entries.push({
        agentId: 'mir-harness',
        sessionId: `arch-${i}`,
        cwd: '/tmp/a',
        role: 'assistant-branch',
        createdAt: now - 10_000 - i,
        lastActiveAt: now - 1_000 - i,
        archived: true
      })
    }
    for (let i = 0; i < 20; i += 1) {
      entries.push({
        agentId: 'mir-harness',
        sessionId: `active-${i}`,
        cwd: '/tmp/b',
        role: 'assistant-branch',
        createdAt: now - 500_000 - i,
        lastActiveAt: now - 200_000 - i,
        archived: false
      })
    }
    const trimmed = trimPerAgent(entries)
    check('R5-1 上限是 500（515 条裁到 500）', trimmed.length === 500, String(trimmed.length))
    const keptActive = trimmed.filter((e) => !e.archived).length
    check('R5-2 20 条未归档条目全部保留（即使 lastActiveAt 更旧）', keptActive === 20, String(keptActive))
    check(
      'R5-3 最近的未归档条目（active-0）不被裁掉',
      trimmed.some((e) => e.sessionId === 'active-0')
    )
    // 上限确实不是老的 100
    const underOldLimit = trimPerAgent(
      Array.from({ length: 150 }, (_, i) => ({
        agentId: 'mir-harness',
        sessionId: `keep-${i}`,
        cwd: '/tmp/c',
        role: 'assistant-branch',
        createdAt: now - i,
        lastActiveAt: now - i,
        archived: false
      }))
    )
    check('R5-4 150 条未归档条目不再被老的 100 上限裁掉', underOldLimit.length === 150, String(underOldLimit.length))
  }

  /* ==================== R6 源码结构守卫 ==================== */
  console.log('\n[R6] 源码结构守卫：启动链路 / 历史列表入口 / 左栏菜单 / 布局不再屏蔽面板')
  {
    const appSrc = readFileSync(join(root, 'src/renderer/src/App.vue'), 'utf8')
    check(
      'R6-1 App.vue 在 acpStore.init() 之后调用 restoreTabs()',
      /acpStore\s*\n?\s*\.init\(\)\s*\n?\s*\.then\(\(\)\s*=>\s*acpStore\.restoreTabs\(\)\)/.test(appSrc)
    )
    check(
      'R6-2 App.vue reopenLastClosedTab 带 acp-chat 分支',
      /tab\.type === 'acp-chat' && tab\.acpSessionId/.test(appSrc) && /reopenAcpChatTab/.test(appSrc)
    )

    const builtinSrc = readFileSync(join(root, 'src/renderer/src/plugins/builtin.ts'), 'utf8')
    check(
      'R6-3 builtin.ts 不再注册 acp-agents 右栏面板（历史入口改全局浮层 + 工作区顶栏）',
      !/id:\s*'acp-agents'/.test(builtinSrc) && !/AcpAgentsPanel/.test(builtinSrc)
    )

    const leftPaneSrc = readFileSync(join(root, 'src/renderer/src/components/left/LeftPane.vue'), 'utf8')
    const historyMenuCount = (leftPaneSrc.match(/sessionHistoryWithCount/g) ?? []).length
    check(
      'R6-4 LeftPane 右键菜单不再有「历史会话（N）」（已于 v0.3.135 删除；Mirai 行菜单本身仍在）',
      historyMenuCount === 0 &&
        !/openHistoryPanel/.test(leftPaneSrc) &&
        !/agentCommands/.test(leftPaneSrc) &&
        !/AgentCommandsModal/.test(leftPaneSrc) &&
        !/historyCountForMirai\(\)/.test(leftPaneSrc) &&
        /function showMiraiMenu\(e: MouseEvent\)/.test(leftPaneSrc),
      `occurrences=${historyMenuCount}`
    )

    const layoutSrc = readFileSync(join(root, 'src/renderer/src/stores/layout.ts'), 'utf8')
    check(
      "R6-5 layout.ts 强制把老的 'acp-agents' 持久化值回落 files（面板已撤销，否则右栏空白）",
      /l\.rightActivePanel === 'acp-agents' \? 'files' : l\.rightActivePanel/.test(layoutSrc)
    )

    const chatTabSrc = readFileSync(join(root, 'src/renderer/src/components/center/AcpChatTab.vue'), 'utf8')
    check(
      'R6-6 AcpChatTab 空态带「恢复此会话」主按钮 + 懒挂载 watch',
      /restoreSessionFromTab/.test(chatTabSrc) && /restoreTabSession\(sid, \{ projectId: props\.tab\.projectId, activate: false \}\)/.test(chatTabSrc)
    )

    const panelSrc = readFileSync(join(root, 'src/renderer/src/components/right/AcpAgentsPanel.vue'), 'utf8')
    check(
      'R6-7 AcpAgentsPanel 历史区改为复用 AcpSessionList（不再自建 scope/搜索逻辑）',
      /<AcpSessionList/.test(panelSrc) &&
        /import AcpSessionList from/.test(panelSrc) &&
        !/historyScopeOptions/.test(panelSrc)
    )
  }

  /* ==================== R7 新建会话一律新开标签 ==================== */
  console.log('\n[R7] 新建 Agent 会话一律新开 acp-chat 标签（含 mir-workspace，普通项目同样）/ fork 新开')
  {
    installApi({ sessions: [], history: [], snapshots: {} })
    const { projectStore, tabStore, acpStore } = bootstrapStores()
    projectStore.projects = [
      { id: 'p2', name: 'proj-002', path: '/tmp/proj-002' },
      { id: 'p3', name: 'proj-003', path: '/tmp/proj-003' },
      { id: 'mir-workspace', name: 'Mirai Workspace', path: '/tmp/home', virtual: 'mir-workspace' }
    ]
    projectStore.activeProjectId = 'mir-workspace'
    await acpStore.init()

    const first = await acpStore.startQuickSession('/tmp/home', undefined, 'mir-workspace')
    let wsTabs = tabStore.getAllTabs('mir-workspace').filter((t) => t.type === 'acp-chat')
    check(
      'R7-1 mir-workspace 首次新建会话创建 1 个 acp-chat 标签',
      Boolean(first) && wsTabs.length === 1 && wsTabs[0].acpSessionId === first.sessionId,
      JSON.stringify({ tabs: wsTabs.map((t) => t.acpSessionId), first: first?.sessionId })
    )
    const firstTabId = wsTabs[0]?.id

    const second = await acpStore.startQuickSession('/tmp/home', undefined, 'mir-workspace')
    wsTabs = tabStore.getAllTabs('mir-workspace').filter((t) => t.type === 'acp-chat')
    const active = tabStore.getActiveTab('mir-workspace')
    check(
      'R7-2 mir-workspace 再次新建会话新开一个标签（不再复用已有标签，v0.3.135 的复用已回退）',
      Boolean(second) &&
        second.sessionId !== first.sessionId &&
        wsTabs.length === 2 &&
        wsTabs.some((t) => t.id === firstTabId && t.acpSessionId === first.sessionId) &&
        wsTabs.some((t) => t.acpSessionId === second.sessionId) &&
        active?.acpSessionId === second.sessionId,
      JSON.stringify({
        tabs: wsTabs.map((t) => ({ id: t.id, sid: t.acpSessionId, title: t.title })),
        first: first?.sessionId,
        second: second?.sessionId,
        active: active?.id
      })
    )

    projectStore.activeProjectId = 'p2'
    const p2a = await acpStore.startQuickSession('/tmp/proj-002', undefined, 'p2')
    const p2b = await acpStore.startQuickSession('/tmp/proj-002', undefined, 'p2')
    const p2Tabs = tabStore.getAllTabs('p2').filter((t) => t.type === 'acp-chat')
    check(
      'R7-3 新建仍每次新开标签（两次新建产生 2 个标签，sessionId 互不相同）',
      p2Tabs.length === 2 &&
        new Set(p2Tabs.map((t) => t.acpSessionId)).size === 2 &&
        p2Tabs.some((t) => t.acpSessionId === p2a.sessionId) &&
        p2Tabs.some((t) => t.acpSessionId === p2b.sessionId),
      JSON.stringify(p2Tabs.map((t) => t.acpSessionId))
    )

    const beforeForkCount = wsTabs.length
    const forked = await acpStore.forkSession(second.sessionId)
    await flush()
    wsTabs = tabStore.getAllTabs('mir-workspace').filter((t) => t.type === 'acp-chat')
    const sourceTab = wsTabs.find((t) => t.id === firstTabId)
    check(
      'R7-4 forkSession 新开分支标签，源标签仍绑定源会话（不抢源会话的视图）',
      Boolean(forked) &&
        forked.sessionId !== second.sessionId &&
        wsTabs.length === beforeForkCount + 1 &&
        sourceTab?.acpSessionId === first.sessionId &&
        wsTabs.some((t) => t.acpSessionId === forked.sessionId),
      JSON.stringify({
        before: beforeForkCount,
        after: wsTabs.length,
        source: sourceTab?.acpSessionId,
        first: first.sessionId,
        forked: forked?.sessionId,
        all: wsTabs.map((t) => t.acpSessionId)
      })
    )
  }

  /* ============ R8 切换已有会话 = 复用当前 agent 标签（就地改绑） ============ */
  console.log('\n[R8] 切换已有会话复用当前 agent 标签（就地改绑，所有项目除 __remote__）/ 逃生舱 ⌘⌃⌥ 点击 / loadSession 并发去重')
  {
    /* --- R8.1 纯函数：decideSessionPick / shouldReuseChatTab / planChatRebind --- */
    const pick = bundle(join(root, 'src/renderer/src/utils/sessionPick.ts'), join(work, 'sessionPick.cjs'))
    const liveness = bundle(
      join(root, 'src/renderer/src/utils/acpSessionLiveness.ts'),
      join(work, 'acpSessionLiveness.cjs')
    )
    check(
      'R8-1 shouldReuseChatTab：所有项目为 true（含普通项目 / 随机 projectId），仅 __remote__ 为 false',
      pick.shouldReuseChatTab('mir-workspace') === true &&
        pick.shouldReuseChatTab('p2') === true &&
        pick.shouldReuseChatTab('proj-002') === true &&
        pick.shouldReuseChatTab('random-' + Date.now()) === true &&
        pick.shouldReuseChatTab('__remote__') === false,
      JSON.stringify({
        ws: pick.shouldReuseChatTab('mir-workspace'),
        p2: pick.shouldReuseChatTab('p2'),
        remote: pick.shouldReuseChatTab('__remote__')
      })
    )
    const rebindAction = JSON.stringify(
      pick.decideSessionPick({
        openTabs: [],
        currentProjectId: 'mir-workspace',
        hasSession: true,
        reuseCurrentTab: true
      })
    )
    check(
      "R8-2 点选分支③'：hasSession + reuseCurrentTab → rebind-here（就地改绑当前标签）",
      rebindAction === JSON.stringify({ kind: 'rebind-here' }),
      rebindAction
    )
    const defaultAction = JSON.stringify(
      pick.decideSessionPick({ openTabs: [], currentProjectId: 'p2', hasSession: true })
    )
    const explicitFalse = JSON.stringify(
      pick.decideSessionPick({ openTabs: [], currentProjectId: 'p2', hasSession: true, reuseCurrentTab: false })
    )
    check(
      'R8-3 reuseCurrentTab 缺省 / false → 仍是 open-new-tab（守卫退回 / 逃生舱通道不变）',
      defaultAction === JSON.stringify({ kind: 'open-new-tab' }) &&
        explicitFalse === JSON.stringify({ kind: 'open-new-tab' }),
      JSON.stringify({ defaultAction, explicitFalse })
    )
    const emptyTabAction = JSON.stringify(
      pick.decideSessionPick({
        openTabs: [],
        currentProjectId: 'mir-workspace',
        hasSession: false,
        reuseCurrentTab: true
      })
    )
    check(
      'R8-4 hasSession:false → restore-here（空 tab 就地恢复，不受 reuseCurrentTab 影响）',
      emptyTabAction === JSON.stringify({ kind: 'restore-here' }),
      emptyTabAction
    )
    const activateAction = JSON.stringify(
      pick.decideSessionPick({
        openTabs: [{ projectId: 'mir-workspace', tabId: 't9' }],
        currentProjectId: 'mir-workspace',
        hasSession: true,
        reuseCurrentTab: true
      })
    )
    check(
      'R8-5 分支①（activate）优先于 rebind：已在某个 tab 打开的会话仍然切过去',
      activateAction === JSON.stringify({ kind: 'activate', projectId: 'mir-workspace', tabId: 't9' }),
      activateAction
    )

    /* --- R8.2 源码守卫（组件层在 Node 里跑不了） --- */
    const chatTabSrc = readFileSync(join(root, 'src/renderer/src/components/center/AcpChatTab.vue'), 'utf8')
    check(
      'R8-6 onSidebarPick 用 shouldReuseChatTab(props.tab.projectId) 决定 reuseCurrentTab，并处理 rebind-here',
      /reuseCurrentTab: shouldReuseChatTab\(props\.tab\.projectId\)/.test(chatTabSrc) &&
        /action\.kind === 'restore-here' \|\| action\.kind === 'rebind-here'/.test(chatTabSrc),
      ''
    )

    /* --- R8.2a 逃生舱：⌘/Ctrl/Alt + 点击 → 强制新开标签（成本最低，不做右键菜单） --- */
    const listSrc = readFileSync(join(root, 'src/renderer/src/components/acp/AcpSessionList.vue'), 'utf8')
    check(
      'R8-6b AcpSessionList 把原生点击事件透传给 pick（emit 签名 ev 可选，其它调用路径兼容）',
      /@click="emit\('pick', entry, \$event\)"/.test(listSrc) &&
        /\(e: 'pick', entry: AcpHistoryEntry, ev\?: MouseEvent\): void/.test(listSrc) &&
        /@click\.stop="toggleArchive\(entry\)"/.test(listSrc) &&
        /@click\.stop="forget\(entry\)"/.test(listSrc),
      ''
    )
    check(
      'R8-6c 逃生舱接线：onSidebarPick 识别 ⌘/Ctrl/Alt + 点击，把 rebind-here 降级为 open-new-tab（其余分支不变）',
      /async function onSidebarPick\(entry: AcpHistoryEntry, ev\?: MouseEvent\)/.test(chatTabSrc) &&
        /ev\.metaKey \|\| ev\.ctrlKey \|\| ev\.altKey/.test(chatTabSrc) &&
        /if \(forceNewTab && action\.kind === 'rebind-here'\) action = \{ kind: 'open-new-tab' \}/.test(
          chatTabSrc
        ),
      ''
    )
    const escapeAction = JSON.stringify(
      pick.decideSessionPick({
        openTabs: [],
        currentProjectId: 'p2',
        hasSession: true,
        reuseCurrentTab: false
      })
    )
    check(
      'R8-6d 逃生舱纯函数路径：forceNewTab 把 reuseCurrentTab 置 false → open-new-tab',
      escapeAction === JSON.stringify({ kind: 'open-new-tab' }),
      escapeAction
    )

    const rebindBody = chatTabSrc.slice(chatTabSrc.indexOf('async function openIntoCurrentTab'))
    const updateIdx = rebindBody.indexOf('.updateTab(')
    const loadIdx = rebindBody.indexOf('acpStore.loadSession(')
    check(
      'R8-7 改绑分支：updateTab(acpSessionId: entry.sessionId) 在 loadSession 之前（openChatTab 才能找回本 tab）',
      updateIdx > 0 &&
        loadIdx > updateIdx &&
        /acpSessionId: entry\.sessionId/.test(rebindBody.slice(updateIdx, loadIdx)),
      JSON.stringify({ updateIdx, loadIdx })
    )
    check(
      'R8-8 改绑前守卫 pendingPermissions.length > 0（挂起权限时不改绑，避免权限卡片消失旧会话静默卡死）',
      /pendingPermissions = [^\n]*\n\s*if \(pendingPermissions\.length > 0\) return false/.test(rebindBody),
      ''
    )
    check(
      'R8-9 改绑目标固定为点击发生所在的当前 tab（props.tab，而非「激活的 / lastAccessedAt 最大的」标签）',
      /\.updateTab\(props\.tab\.projectId, props\.tab\.id, \{[\s\S]{0,120}acpSessionId: entry\.sessionId/.test(rebindBody) &&
        !/lastAccessedAt/.test(rebindBody),
      ''
    )
    const acpStoreSrc = readFileSync(join(root, 'src/renderer/src/stores/acp.ts'), 'utf8')
    check(
      'R8-10 createSession 不再复用已有标签（reuseMirWorkspaceChatTab / reuseTab 已删除，新建一律 openChatTab）',
      !/reuseMirWorkspaceChatTab/.test(acpStoreSrc) &&
        !/reuseTab/.test(acpStoreSrc) &&
        /async function createSession\([\s\S]{0,600}await openChatTab\(detail\.sessionId, targetGroupId, targetProjectId\)/.test(
          acpStoreSrc
        ),
      ''
    )
    check(
      'R8-11 loadSession 并发去重（loadInFlight Map 按 sessionId 复用同一个 Promise）',
      /const loadInFlight = new Map<string, Promise<AcpSessionDetail>>\(\)/.test(acpStoreSrc) &&
        /const inflight = loadInFlight\.get\(sessionId\)/.test(acpStoreSrc) &&
        /loadInFlight\.set\(sessionId, task\)/.test(acpStoreSrc),
      ''
    )
    const composerSrc = readFileSync(join(root, 'src/renderer/src/components/center/acp/ChatComposer.vue'), 'utf8')
    check(
      'R8-12 ChatComposer 的 sessionId watch 清空草稿与附图（改绑后 A 会话草稿不带到 B 会话）',
      /watch\(\s*\n\s*\(\) => props\.sessionId,[\s\S]{0,900}?text\.value = ''[\s\S]{0,200}?images\.value = \[\]/.test(
        composerSrc
      ),
      ''
    )

    /* --- R8.2b 共用存活判定（改绑到仍存活的会话不得重发 session/load） --- */
    check(
      'R8-13 纯函数 planChatRebind：存活（active / interrupted）→ rebind-only；loading / closed / 未知 → load',
      liveness.planChatRebind({ session: { status: 'active' } }) === 'rebind-only' &&
        liveness.planChatRebind({ session: { status: 'interrupted' } }) === 'rebind-only' &&
        liveness.planChatRebind({ session: { status: 'loading' } }) === 'load' &&
        liveness.planChatRebind({ session: { status: 'closed' } }) === 'load' &&
        liveness.planChatRebind(undefined) === 'load' &&
        liveness.planChatRebind({}) === 'load' &&
        liveness.isAcpSessionStatusAlive('active') === true &&
        liveness.isAcpSessionStatusAlive('interrupted') === true &&
        liveness.isAcpSessionStatusAlive('loading') === false &&
        liveness.isAcpSessionStatusAlive('closed') === false &&
        liveness.isAcpSessionStatusAlive(undefined) === false,
      JSON.stringify({
        active: liveness.planChatRebind({ session: { status: 'active' } }),
        loading: liveness.planChatRebind({ session: { status: 'loading' } }),
        closed: liveness.planChatRebind({ session: { status: 'closed' } }),
        unknown: liveness.planChatRebind(undefined)
      })
    )
    const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
    const rebindFnSrc = chatTabSrc.slice(
      chatTabSrc.indexOf('async function openIntoCurrentTab'),
      chatTabSrc.indexOf('async function onSidebarPick')
    )
    const planIdx = rebindFnSrc.indexOf('planChatRebind(acpStore.sessions[entry.sessionId])')
    const branchIdx = rebindFnSrc.indexOf("=== 'rebind-only'")
    const branchReturnIdx = rebindFnSrc.indexOf('return true', branchIdx)
    const loadCallIdx = rebindFnSrc.indexOf('acpStore.loadSession(')
    const branchCode = stripComments(rebindFnSrc.slice(branchIdx, branchReturnIdx))
    check(
      'R8-14 组件改绑走共用存活判定：planChatRebind → rebind-only 分支只 setActiveTab（无 loadSession），loadSession 只在分支之后',
      planIdx > 0 &&
        branchIdx > planIdx &&
        branchReturnIdx > branchIdx &&
        loadCallIdx > branchReturnIdx &&
        /setActiveTab\(/.test(branchCode) &&
        !/loadSession/.test(branchCode),
      JSON.stringify({ planIdx, branchIdx, branchReturnIdx, loadCallIdx })
    )
    check(
      'R8-15 restoreTabSession 复用同一份存活判定（不再内联 loading/closed 双条件，避免两处判定分叉）',
      /if \(existing && isAcpSessionStatusAlive\(existing\.session\.status\)\) \{\s*\n\s*return existing\.session/.test(
        acpStoreSrc
      ) &&
        !/existing\.session\.status !== 'loading' && existing\.session\.status !== 'closed'/.test(acpStoreSrc) &&
        /import \{ isAcpSessionStatusAlive \} from '\.\.\/utils\/acpSessionLiveness'/.test(acpStoreSrc),
      ''
    )

    /* --- R8.3 行为对照：改绑不新开（mir-workspace / 普通项目）/ 不改绑仍新开（反事实）/ fork 新开 / 并发去重 --- */
    const calls = installApi({ sessions: [], history: [], snapshots: {} })
    const b = bootstrapStores()
    b.projectStore.projects = [
      { id: 'p2', name: 'proj-002', path: '/tmp/proj-002' },
      { id: 'mir-workspace', name: 'Mirai Workspace', path: '/tmp/home', virtual: 'mir-workspace' }
    ]
    b.projectStore.activeProjectId = 'mir-workspace'
    await b.acpStore.init()

    const tabA = await b.tabStore.addTab('mir-workspace', 'acp-chat', { acpSessionId: 'ws-a', title: 'A 会话' })
    await b.tabStore.setActiveTab('mir-workspace', tabA.id)
    const wsCountBefore = b.tabStore.getAllTabs('mir-workspace').filter((t) => t.type === 'acp-chat').length
    // 复刻组件 openIntoCurrentTab 的顺序：先把本 tab 改绑到目标会话，再 loadSession
    await b.tabStore.updateTab('mir-workspace', tabA.id, { acpSessionId: 'ws-b', title: 'B 会话' })
    await b.acpStore.loadSession('mir-harness', 'ws-b', '/tmp/home', { projectId: 'mir-workspace' })
    let wsTabs = b.tabStore.getAllTabs('mir-workspace').filter((t) => t.type === 'acp-chat')
    check(
      'R8-16 mir-workspace 切另一会话：acp-chat 标签数不变（就地改绑到同一个标签）',
      wsCountBefore === 1 &&
        wsTabs.length === 1 &&
        wsTabs[0].id === tabA.id &&
        wsTabs[0].acpSessionId === 'ws-b',
      JSON.stringify({ before: wsCountBefore, tabs: wsTabs.map((t) => ({ id: t.id, sid: t.acpSessionId })) })
    )

    // 反事实对照：同一项目不做改绑直接 loadSession → 仍会新开一个标签（证明上一条断言不是空转）
    await b.acpStore.loadSession('mir-harness', 'ws-c', '/tmp/home', { projectId: 'mir-workspace' })
    wsTabs = b.tabStore.getAllTabs('mir-workspace').filter((t) => t.type === 'acp-chat')
    check(
      'R8-17 反事实：不改绑直接 loadSession 仍新开标签（标签数 1 → 2）',
      wsTabs.length === 2 && wsTabs.some((t) => t.acpSessionId === 'ws-c'),
      JSON.stringify(wsTabs.map((t) => t.acpSessionId))
    )

    // 普通项目（v0.3.139 起与 mir-workspace 同口径）：复刻组件改绑流程 → 标签数不变
    const p2Tab = await b.tabStore.addTab('p2', 'acp-chat', { acpSessionId: 'p2-a', title: 'P2 A' })
    await b.tabStore.setActiveTab('p2', p2Tab.id)
    const p2CountBefore = b.tabStore.getAllTabs('p2').filter((t) => t.type === 'acp-chat').length
    // 复刻组件 openIntoCurrentTab 的顺序：先把本 tab 改绑到目标会话，再 loadSession
    await b.tabStore.updateTab('p2', p2Tab.id, { acpSessionId: 'p2-b', title: 'P2 B' })
    await b.acpStore.loadSession('mir-harness', 'p2-b', '/tmp/proj-002', { projectId: 'p2' })
    let p2Tabs = b.tabStore.getAllTabs('p2').filter((t) => t.type === 'acp-chat')
    check(
      'R8-18 普通项目（002 口径）复刻组件改绑流程：acp-chat 标签数不变（就地改绑到同一个标签）',
      p2CountBefore === 1 &&
        p2Tabs.length === 1 &&
        p2Tabs[0].id === p2Tab.id &&
        p2Tabs[0].acpSessionId === 'p2-b',
      JSON.stringify({ before: p2CountBefore, tabs: p2Tabs.map((t) => ({ id: t.id, sid: t.acpSessionId })) })
    )

    // 反事实对照：store 层直接 loadSession（不做改绑）→ 仍新开标签
    await b.acpStore.loadSession('mir-harness', 'p2-c', '/tmp/proj-002', { projectId: 'p2' })
    p2Tabs = b.tabStore.getAllTabs('p2').filter((t) => t.type === 'acp-chat')
    check(
      'R8-18b 反事实：普通项目不改绑直接 loadSession 仍新开标签（标签数 1 → 2）',
      p2Tabs.length === 2 &&
        p2Tabs.some((t) => t.id === p2Tab.id && t.acpSessionId === 'p2-b') &&
        p2Tabs.some((t) => t.acpSessionId === 'p2-c'),
      JSON.stringify(p2Tabs.map((t) => t.acpSessionId))
    )

    // fork：新开分支标签，源标签不动
    const wsBeforeFork = b.tabStore.getAllTabs('mir-workspace').filter((t) => t.type === 'acp-chat').length
    const forked = await b.acpStore.forkSession('ws-b')
    await flush()
    wsTabs = b.tabStore.getAllTabs('mir-workspace').filter((t) => t.type === 'acp-chat')
    check(
      'R8-19 fork 新开标签（源标签仍绑定源会话）',
      Boolean(forked) &&
        wsTabs.length === wsBeforeFork + 1 &&
        wsTabs.some((t) => t.id === tabA.id && t.acpSessionId === 'ws-b') &&
        wsTabs.some((t) => t.acpSessionId === forked.sessionId),
      JSON.stringify({ before: wsBeforeFork, after: wsTabs.length, all: wsTabs.map((t) => t.acpSessionId) })
    )

    // 并发去重：同一 sessionId 的两次 loadSession 只向主进程发一次 session/load（否则历史重复回放）
    const [dup1, dup2] = await Promise.all([
      b.acpStore.loadSession('mir-harness', 'dup-s', '/tmp/home', { projectId: 'mir-workspace' }),
      b.acpStore.loadSession('mir-harness', 'dup-s', '/tmp/home', { projectId: 'mir-workspace' })
    ])
    const dupCalls = calls.loadSession.filter((c) => c.sessionId === 'dup-s')
    check(
      'R8-20 同一 sessionId 并发 loadSession 只发一次 session/load，且两次调用共享同一份结果',
      dupCalls.length === 1 && Boolean(dup1) && dup1 === dup2,
      JSON.stringify({ calls: dupCalls.length, same: dup1 === dup2 })
    )

    /* --- R8.4 行为：改绑到仍存活的会话不重发 session/load；不存活 / 未知才 load --- */
    const calls2 = installApi({ sessions: [], history: [], snapshots: {} })
    const c = bootstrapStores()
    c.projectStore.projects = [
      { id: 'p2', name: 'proj-002', path: '/tmp/proj-002' },
      { id: 'mir-workspace', name: 'Mirai Workspace', path: '/tmp/home', virtual: 'mir-workspace' }
    ]
    c.projectStore.activeProjectId = 'mir-workspace'
    await c.acpStore.init()

    const entryOf = (sessionId) => ({
      agentId: 'mir-harness',
      sessionId,
      cwd: '/tmp/home',
      title: sessionId
    })
    // 复刻 AcpChatTab.openIntoCurrentTab 的流程（组件层在 Node 里跑不了），存活判定用同一份 planChatRebind
    const rebindCurrentTab = async (tabId, entry) => {
      const plan = liveness.planChatRebind(c.acpStore.sessions[entry.sessionId])
      await c.tabStore.updateTab('mir-workspace', tabId, {
        acpSessionId: entry.sessionId,
        title: entry.title || entry.agentId
      })
      if (plan === 'rebind-only') {
        await c.tabStore.setActiveTab('mir-workspace', tabId)
        return 'rebind-only'
      }
      await c.acpStore.loadSession(entry.agentId, entry.sessionId, entry.cwd, {
        projectId: 'mir-workspace'
      })
      return 'load'
    }
    const countLoads = (sid) => calls2.loadSession.filter((x) => x.sessionId === sid).length
    const wsChatTabs = () => c.tabStore.getAllTabs('mir-workspace').filter((t) => t.type === 'acp-chat')

    // 场景准备：s-a 已挂在活着的 Agent 上（status active），标签 tab1 绑它
    await c.acpStore.loadSession('mir-harness', 's-a', '/tmp/home', { projectId: 'mir-workspace' })
    const tab1 = wsChatTabs()[0]
    check(
      'R8-21 场景准备：s-a 存活（status active）、标签数 1、已 load 过 1 次',
      Boolean(tab1) &&
        c.acpStore.sessions['s-a']?.session?.status === 'active' &&
        countLoads('s-a') === 1 &&
        wsChatTabs().length === 1,
      JSON.stringify({ status: c.acpStore.sessions['s-a']?.session?.status, loads: countLoads('s-a') })
    )

    // B：改绑到未知（不存活）会话 s-b → 仍调 1 次 loadSession
    const planB = await rebindCurrentTab(tab1.id, entryOf('s-b'))
    check(
      'R8-22 改绑到未知（不存活）会话 → 仍调 1 次 loadSession，标签数不变',
      planB === 'load' && countLoads('s-b') === 1 && wsChatTabs().length === 1,
      JSON.stringify({ plan: planB, loads: countLoads('s-b'), tabs: wsChatTabs().length })
    )

    // C：A→B→A，回到仍存活的 s-a → 只 updateTab + setActiveTab，loadSession 增量 0
    const beforeAlive = calls2.loadSession.length
    const planA = await rebindCurrentTab(tab1.id, entryOf('s-a'))
    const tabsAfterAlive = wsChatTabs()
    check(
      'R8-23 改绑到仍存活的会话：loadSession 调用增量 0（只 updateTab + setActiveTab），标签数与绑定不变',
      planA === 'rebind-only' &&
        calls2.loadSession.length === beforeAlive &&
        countLoads('s-a') === 1 &&
        tabsAfterAlive.length === 1 &&
        tabsAfterAlive[0].id === tab1.id &&
        tabsAfterAlive[0].acpSessionId === 's-a' &&
        c.tabStore.getActiveTab('mir-workspace')?.id === tab1.id,
      JSON.stringify({
        plan: planA,
        before: beforeAlive,
        after: calls2.loadSession.length,
        tabs: tabsAfterAlive.map((t) => t.acpSessionId),
        active: c.tabStore.getActiveTab('mir-workspace')?.id
      })
    )

    // D：closed / loading 都不算存活 → 各再调 1 次 loadSession
    c.acpStore.sessions['s-a'].session.status = 'closed'
    const beforeClosed = countLoads('s-a')
    const planClosed = await rebindCurrentTab(tab1.id, entryOf('s-a'))
    check(
      'R8-24 改绑到 closed 会话 → 仍调 1 次 loadSession（增量 1）',
      planClosed === 'load' && countLoads('s-a') === beforeClosed + 1,
      JSON.stringify({ plan: planClosed, before: beforeClosed, after: countLoads('s-a') })
    )
    c.acpStore.sessions['s-a'].session.status = 'loading'
    const beforeLoading = countLoads('s-a')
    const planLoading = await rebindCurrentTab(tab1.id, entryOf('s-a'))
    check(
      'R8-25 改绑到 loading 占位会话 → 仍调 1 次 loadSession（增量 1）',
      planLoading === 'load' && countLoads('s-a') === beforeLoading + 1,
      JSON.stringify({ plan: planLoading, before: beforeLoading, after: countLoads('s-a') })
    )
  }
}

try {
  await run()
} catch (err) {
  failed++
  console.error('\n[acp-tab-restore:selftest] 运行期异常：', err)
} finally {
  rmSync(work, { recursive: true, force: true })
}

console.log(`\n[acp-tab-restore:selftest] passed=${passed} failed=${failed}`)
if (failed > 0) {
  console.error('[acp-tab-restore:selftest] FAILED')
  process.exit(1)
}
console.log('[acp-tab-restore:selftest] OK')
