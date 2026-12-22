#!/usr/bin/env node
/**
 * Mir 控制桥「主会话工具白名单（默认拒绝）」防回归自测。
 *
 * 背景：主会话（assistant-main）的工具过滤最初是黑名单制（MAIN_DISALLOWED_TOOLS），
 * 新增桥工具忘记登记会让主会话立刻获得该能力 —— 结构性回归风险。
 * 现已反转为白名单制（MAIN_ALLOWED_TOOLS + MAIN_ALLOWED_TOOL_ACTIONS + MAIN_ARG_OVERRIDES），
 * 默认拒绝。本自测锁死三件事：
 *
 * 1. 主会话只能看到 / 调用白名单内工具（含 action 细粒度收窄与参数强制收口）；
 * 2. 白名单外工具对主会话既不可见也不可调用（哪怕模型幻觉出工具名）；
 * 3. Worker / 分支会话能力完全不受影响（最关键的回归项）。
 *
 * 另含「新增工具必须显式分类」审计：新增桥工具若忘记分类，本自测直接失败。
 *
 * 做法：esbuild 把 src/main/assistant/bridge.ts 打包成 CJS（electron 用内置 stub），
 * 调 ensureAssistantBridge() 起真实本地 HTTP 控制桥，再用真实 x-mir-token / x-mir-role
 * 打 /tools 与 /call，逐条断言并打印原始响应。
 *
 * 运行：node scripts/assistant-bridge-tools-selftest.mjs（无需先 build）
 * 退出码：全部通过 0，否则 1。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const work = mkdtempSync(join(tmpdir(), 'mir-bridge-tools-selftest-'))
const require = createRequire(import.meta.url)

/*
 * 隔离 HOME：记忆分层额度配置（~/.mir-harness/config.json）与记忆文件都按 homedir() 落地，
 * 必须在 require bundle **之前**改，否则自测会读写用户真实记忆。
 */
const fakeHome = join(work, 'home')
mkdirSync(fakeHome, { recursive: true })
process.env.HOME = fakeHome
process.env.USERPROFILE = fakeHome
const memoryConfigPath = join(fakeHome, '.mir-harness', 'config.json')
const archiveDir = join(fakeHome, '.mir', 'assistant-memory-archive')
const coreMemoryFile = join(fakeHome, '.mir', 'assistant-memory.md')

/* ------------------------------ 最小 electron stub ------------------------------ */
const stubPath = join(work, 'stub-electron.cjs')
writeFileSync(
  stubPath,
  `const { mkdirSync } = require('node:fs')
const { join } = require('node:path')
// 固定路径（不能用 mkdtempSync）：stub 会被 esbuild 内联进 bundle 再执行一次，
// 测试侧与 bundle 内必须是同一个 userData 目录。
const userData = ${JSON.stringify(join(work, 'stub-user-data'))}
mkdirSync(userData, { recursive: true })
const app = {
  getName: () => 'mir-selftest',
  getVersion: () => '0.0.0-selftest',
  getAppPath: () => process.cwd(),
  getPath: (n) => (n === 'userData' ? userData : join(userData, n)),
  isDefaultProtocolClient: () => false,
  setAsDefaultProtocolClient: () => true,
  on: () => {},
  whenReady: () => Promise.resolve()
}
const noop = () => {}
module.exports = {
  app,
  BrowserWindow: { getFocusedWindow: () => null, getAllWindows: () => [] },
  clipboard: { readText: () => '', writeText: noop },
  ipcMain: { handle: noop, on: noop, removeHandler: noop },
  ipcRenderer: { on: noop, sendSync: () => ({}), invoke: async () => ({}) },
  shell: { openPath: async () => '', showItemInFolder: noop },
  webContents: { getAllWebContents: () => [] },
  protocol: { handle: noop, registerSchemesAsPrivileged: noop },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
  screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 1, height: 1 } }) },
  net: { fetch: async () => ({ ok: false, status: 0, json: async () => ({}) }) },
  Notification: class { constructor() {} show() {} on() {} static isSupported() { return false } },
  session: {
    defaultSession: { webRequest: { onBeforeRequest: noop } },
    fromPartition: () => ({ webRequest: { onBeforeRequest: noop }, cookies: { get: async () => [] } })
  },
  Menu: { setApplicationMenu: noop, buildFromTemplate: () => ({ popup: noop }) },
  nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
  powerMonitor: { on: noop },
  globalShortcut: { register: () => true, unregisterAll: noop }
}
`
)

const bundlePath = join(work, 'bridge.cjs')
execFileSync(
  join(root, 'node_modules/.bin/esbuild'),
  [
    join(root, 'src/main/assistant/bridge.ts'),
    '--bundle',
    '--format=cjs',
    '--platform=node',
    '--target=node20',
    `--alias:electron=${stubPath}`,
    `--alias:@shared=${join(root, 'src/shared')}`,
    `--outfile=${bundlePath}`,
    '--log-level=warning'
  ],
  { stdio: 'inherit' }
)

const mod = require(bundlePath)
const audit = mod.auditMainToolClassification()

/* 交叉校验：直接从源码扫出全部已注册工具名，避免自测与实现脱节 */
const src = readFileSync(join(root, 'src/main/assistant/bridge.ts'), 'utf8')
const declared = [...src.matchAll(/name: '(mir_[a-z_]+)'/g)].map((m) => m[1])

await mod.ensureAssistantBridge()
const server = await mod.getMirControlMcpServer('assistant-main')
const env = Object.fromEntries(server.env.map((e) => [e.name, e.value]))
const base = env.MIR_CONTROL_URL
const token = env.MIR_CONTROL_TOKEN

let pass = 0
let fail = 0
function check(name, cond, detail) {
  if (cond) {
    pass++
    console.log(`PASS  ${name}`)
  } else {
    fail++
    console.log(`FAIL  ${name}${detail ? `\n      ${detail}` : ''}`)
  }
}
async function getTools(role) {
  const res = await fetch(`${base}/tools`, { headers: { 'x-mir-token': token, 'x-mir-role': role } })
  return (await res.json()).data
}
async function callTool(role, name, args = {}) {
  const res = await fetch(`${base}/call`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-mir-token': token, 'x-mir-role': role },
    body: JSON.stringify({ name, arguments: args })
  })
  return (await res.json()).data
}
const POLICY_MARK = '未对 Mirai 主会话开放'

console.log('================ 0. 防回归审计（新增工具必须显式分类） ================')
console.log(JSON.stringify(audit, null, 2))
check('审计：无未分类工具', audit.unclassified.length === 0, JSON.stringify(audit.unclassified))
check('审计：无失效工具名', audit.staleTools.length === 0, JSON.stringify(audit.staleTools))
check('审计：action 白名单与 schema 一致', audit.unknownActions.length === 0, JSON.stringify(audit.unknownActions))

console.log('\n================ 1. 清单规模 ================')
const mainTools = await getTools('assistant-main')
const workerTools = await getTools('worker')
const branchTools = await getTools('assistant-branch')
const fullTools = await getTools('')
const mainNames = mainTools.map((t) => t.name)
const workerNames = workerTools.map((t) => t.name)
console.log(`已注册桥工具: ${declared.length}`)
console.log(`主会话可见: ${mainNames.length}\n  ${mainNames.join('\n  ')}`)
console.log(`Worker 可见: ${workerNames.length} / 分支可见: ${branchTools.length} / 无角色: ${fullTools.length}`)
check('主会话可见数 < 已注册总数（默认拒绝生效）', mainNames.length < declared.length)
check('主会话清单无重复', new Set(mainNames).size === mainNames.length)
check('可见 + 隐藏 = 已注册', mainNames.length + declared.filter((n) => !mainNames.includes(n)).length === declared.length)

console.log('\n================ 2. 主会话：白名单外工具不可见 ================')
const mustBeInvisible = [
  'mir_plugins', 'mir_userscripts', 'mir_settings_set', 'mir_clipboard', 'mir_browser_eval',
  'mir_browser_open', 'mir_browser_cookies', 'mir_browser_set_headers', 'mir_browser_attach',
  'mir_browser_network_list', 'mir_browser_network_detail', 'mir_browser_ws_frames',
  'mir_browser_screenshot', 'mir_browser_close', 'mir_browser_tabs',
  'mir_git', 'mir_terminal_exec', 'mir_terminal_close', 'mir_spawn_agent', 'mir_ask_agent',
  'mir_acp_config', 'mir_acp_session_control', 'mir_capture_screenshot', 'mir_open_external',
  'mir_default_browser', 'mir_add_project', 'mir_manage_project', 'mir_switch_project',
  'mir_tab_manage', 'mir_set_layout', 'mir_ui', 'mir_webpage_list', 'mir_webpage_open'
]
for (const n of mustBeInvisible) check(`/tools 主会话不出现 ${n}`, !mainNames.includes(n))
console.log(`主会话被隐藏（共 ${declared.length - mainNames.length} 个）:\n  ${declared.filter((n) => !mainNames.includes(n)).join('\n  ')}`)

console.log('\n================ 3. 主会话：白名单内可见且可调用 ================')
const mustBeVisible = [
  'mir_app_info', 'mir_architecture', 'mir_docs', 'mir_settings_get', 'mir_get_state',
  'mir_get_editor_context', 'mir_open_file', 'mir_open_diff', 'mir_open_web', 'mir_terminal_list',
  'mir_list_agents', 'mir_acp_history', 'mir_history_search', 'mir_history_read', 'mir_agent_monitor', 'mir_read_agent',
  'mir_task', 'mir_task_dispatch', 'mir_remember', 'mir_recall', 'mir_forget',
  'mir_memory_archive', 'mir_notify', 'mir_browser_targets', 'mir_browser_read',
  'mir_worktree', 'mir_acp_permissions', 'mir_schedule', 'mir_updater', 'mir_remote_control', 'mir_window'
]
for (const n of mustBeVisible) check(`/tools 主会话可见 ${n}`, mainNames.includes(n))

for (const [n, args] of [
  ['mir_app_info', {}],
  ['mir_architecture', { topic: 'overview' }],
  ['mir_list_agents', {}],
  ['mir_agent_monitor', { action: 'list' }],
  ['mir_acp_history', { query: 'x' }],
  ['mir_task', { action: 'list' }],
  ['mir_recall', {}],
  ['mir_remote_control', { action: 'status' }],
  ['mir_updater', { action: 'status' }],
  ['mir_schedule', { action: 'list' }],
  ['mir_acp_permissions', { action: 'list' }],
  ['mir_browser_targets', {}]
]) {
  const r = await callTool('assistant-main', n, args)
  check(`主会话 /call ${n} ${JSON.stringify(args)} 成功`, !r.isError, String(r.text).slice(0, 200))
  console.log(`      -> ${String(r.text).slice(0, 110).replace(/\n/g, ' ')}`)
}
/* 需要渲染进程主窗口的只读工具：stub 环境必然报「MIR 主窗口未打开」，
   关键是错误文案不含策略拒绝标记，证明已通过白名单准入 */
for (const n of ['mir_settings_get', 'mir_get_state', 'mir_get_editor_context', 'mir_terminal_list']) {
  const r = await callTool('assistant-main', n, {})
  check(`主会话 /call ${n} 通过白名单准入（未被策略拦截）`, !String(r.text).includes(POLICY_MARK), String(r.text).slice(0, 200))
  console.log(`      -> ${String(r.text).slice(0, 110).replace(/\n/g, ' ')}`)
}
{
  const r = await callTool('assistant-main', 'mir_window', { action: 'status' })
  check('主会话 /call mir_window action=status 通过白名单准入（未被策略拦截）', !String(r.text).includes(POLICY_MARK), String(r.text).slice(0, 200))
  console.log(`      -> ${String(r.text).slice(0, 110).replace(/\n/g, ' ')}`)
}
/* 历史检索工具：无索引/无会话时也必须「通过白名单准入且不报策略拒绝」 */
for (const [n, args] of [
  ['mir_history_search', { query: 'x', scope: 'all' }],
  ['mir_history_read', { sessionId: 'selftest-nonexistent-session' }]
]) {
  const r = await callTool('assistant-main', n, args)
  check(
    `主会话 /call ${n} 通过白名单准入并正常执行`,
    !r.isError && !String(r.text).includes(POLICY_MARK),
    String(r.text).slice(0, 200)
  )
  console.log(`      -> ${String(r.text).slice(0, 110).replace(/\n/g, ' ')}`)
}

/* mir_history_read 输出预算：最终序列化 JSON 必须 ≤ MCP 垫片 20k 硬截断线（否则被腰斩成非法 JSON） */
{
  const stubChatsDir = join(work, 'stub-user-data', 'acp-chats')
  mkdirSync(stubChatsDir, { recursive: true })
  const budgetSessionId = 'selftest-budget-session'
  const hugeText = `BUDGET_HEAD_${'x'.repeat(40000)}_BUDGET_TAIL`
  const budgetItems = Array.from({ length: 8 }, (_, i) => ({
    kind: i % 2 === 0 ? 'user' : 'agent',
    id: `b${i + 1}`,
    at: i + 1,
    text: hugeText
  }))
  const budgetLines = budgetItems.map((item) => JSON.stringify(item))
  const budgetItemsBytes = budgetLines.reduce((sum, line) => sum + Buffer.byteLength(line) + 1, 0)
  const budgetWidth = 2048
  const budgetMeta = JSON.stringify({
    $mir: 'acp-chat',
    v: 1,
    sessionId: budgetSessionId,
    agentId: 'mir-harness',
    agentName: 'MIR Harness',
    createdAt: 1,
    updatedAt: 1,
    itemCount: budgetItems.length,
    sizeAtMeta: budgetWidth + budgetItemsBytes,
    completeness: { messageCount: 8, toolCount: 0, totalChars: hugeText.length * 8 },
    instanceId: 'selftest',
    instancePid: 1
  })
  const budgetHead = Buffer.alloc(budgetWidth, 0x20)
  budgetHead.write(budgetMeta, 0, Buffer.byteLength(budgetMeta), 'utf8')
  budgetHead[budgetWidth - 1] = 0x0a
  writeFileSync(
    join(stubChatsDir, `${budgetSessionId}.jsonl`),
    Buffer.concat([budgetHead, Buffer.from(budgetLines.map((line) => `${line}\n`).join(''), 'utf8')])
  )
  const r = await callTool('assistant-main', 'mir_history_read', {
    sessionId: budgetSessionId,
    limit: 8,
    maxChars: 20000
  })
  const text = String(r.text ?? '')
  check('mir_history_read 序列化结果 ≤ 20k（不被 MCP 垫片腰斩）', !r.isError && text.length <= 20_000, `len=${text.length}`)
  let parsed = null
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = null
  }
  check(
    'mir_history_read 结果仍是合法 JSON 且 pagination 完整',
    Boolean(parsed && parsed.pagination && Array.isArray(parsed.messages)),
    `head=${text.slice(0, 120)}`
  )
  check(
    'mir_history_read 超大正文被收敛并标记截断（budgetClipped + truncated + originalChars）',
    Boolean(
      parsed &&
        parsed.budgetClipped === true &&
        parsed.messages?.length === 8 &&
        parsed.messages.every((m) => m.truncated === true && typeof m.originalChars === 'number' && m.originalChars > 40_000)
    ),
    `clipped=${parsed?.budgetClipped} msgs=${parsed?.messages?.length} original=${parsed?.messages?.[0]?.originalChars}`
  )
  console.log(`      -> len=${text.length} clipped=${Boolean(parsed?.budgetClipped)}`)
}

/* mir_history_read 区间读取（fromIndex/toIndex）也必须在输出预算内：
   toIndex 会覆盖 limit，若预算循环只缩 limit 则区间读取永远不收敛（200 条区间 → 74k 字符 → 被 MCP 垫片腰斩成非法 JSON） */
{
  const stubChatsDir = join(work, 'stub-user-data', 'acp-chats')
  mkdirSync(stubChatsDir, { recursive: true })
  const rangeSessionId = 'selftest-range-session'
  const rangeText = 'R'.repeat(1200)
  const rangeItems = Array.from({ length: 200 }, (_, i) => ({
    kind: i % 2 === 0 ? 'user' : 'agent',
    id: `r${i + 1}`,
    at: i + 1,
    text: `${rangeText}#${i}`
  }))
  const rangeLines = rangeItems.map((item) => JSON.stringify(item))
  const rangeItemsBytes = rangeLines.reduce((sum, line) => sum + Buffer.byteLength(line) + 1, 0)
  const rangeWidth = 2048
  const rangeMeta = JSON.stringify({
    $mir: 'acp-chat',
    v: 1,
    sessionId: rangeSessionId,
    agentId: 'mir-harness',
    agentName: 'MIR Harness',
    createdAt: 1,
    updatedAt: 1,
    itemCount: rangeItems.length,
    sizeAtMeta: rangeWidth + rangeItemsBytes,
    completeness: { messageCount: rangeItems.length, toolCount: 0, totalChars: rangeText.length * rangeItems.length },
    instanceId: 'selftest',
    instancePid: 1
  })
  const rangeHead = Buffer.alloc(rangeWidth, 0x20)
  rangeHead.write(rangeMeta, 0, Buffer.byteLength(rangeMeta), 'utf8')
  rangeHead[rangeWidth - 1] = 0x0a
  writeFileSync(
    join(stubChatsDir, `${rangeSessionId}.jsonl`),
    Buffer.concat([rangeHead, Buffer.from(rangeLines.map((line) => `${line}\n`).join(''), 'utf8')])
  )
  for (const toIndex of [80, 200]) {
    const r = await callTool('assistant-main', 'mir_history_read', {
      sessionId: rangeSessionId,
      fromIndex: 0,
      toIndex
    })
    const text = String(r.text ?? '')
    let parsedRange = null
    try {
      parsedRange = JSON.parse(text)
    } catch {
      parsedRange = null
    }
    const pg = parsedRange?.pagination
    check(
      `mir_history_read 区间 fromIndex=0,toIndex=${toIndex} 序列化结果 ≤ 20k（不被 MCP 垫片腰斩）`,
      !r.isError && text.length <= 20_000,
      `len=${text.length}`
    )
    check(
      `mir_history_read 区间 fromIndex=0,toIndex=${toIndex} 仍是合法 JSON 且 pagination 完整（含 nextFromIndex）`,
      Boolean(
        parsedRange &&
          pg &&
          pg.totalMessages === 200 &&
          pg.startIndex === 0 &&
          typeof pg.endIndex === 'number' &&
          pg.endIndex > 0 &&
          pg.hasMoreOlder === false &&
          pg.nextBeforeIndex === null &&
          typeof pg.nextFromIndex === 'number' &&
          Array.isArray(parsedRange.messages) &&
          parsedRange.messages.length === pg.endIndex - pg.startIndex
      ),
      `pg=${JSON.stringify(pg)} msgs=${parsedRange?.messages?.length} head=${text.slice(0, 120)}`
    )
    check(
      `mir_history_read 区间 fromIndex=0,toIndex=${toIndex} 被预算收敛并标记 budgetClipped`,
      Boolean(parsedRange && parsedRange.budgetClipped === true && pg.endIndex < toIndex),
      `clipped=${parsedRange?.budgetClipped} endIndex=${pg?.endIndex} toIndex=${toIndex} len=${text.length}`
    )
    console.log(`      -> toIndex=${toIndex} len=${text.length} endIndex=${pg?.endIndex} nextFromIndex=${pg?.nextFromIndex}`)
  }
}

console.log('\n================ 4. 主会话：action 细粒度收窄 ================')
const mainByName = new Map(mainTools.map((t) => [t.name, t]))
/* mir_worktree 的 action 三个全部保留（编排必需），其风险由 MAIN_ARG_OVERRIDES 的 force=false 收口 */
const enumNarrowedTools = ['mir_schedule', 'mir_updater', 'mir_remote_control', 'mir_acp_permissions', 'mir_window']
const narrowedTools = [...enumNarrowedTools, 'mir_worktree']
for (const name of enumNarrowedTools) {
  const m = mainByName.get(name)
  const f = fullTools.find((t) => t.name === name)
  console.log(`${name}: 全量=${JSON.stringify(f.inputSchema.properties.action.enum)} 主会话=${JSON.stringify(m.inputSchema.properties.action.enum)}`)
  check(`${name} 主会话 action enum 已被收窄`, m.inputSchema.properties.action.enum.length < f.inputSchema.properties.action.enum.length)
  check(`${name} 描述含主会话可用 action 说明`, m.description.includes('【主会话可用 action】'))
}
check(
  'mir_updater 主会话 action enum 精确收窄为 [status, list_releases, check, apply]',
  JSON.stringify(mainByName.get('mir_updater').inputSchema.properties.action.enum) ===
    JSON.stringify(['status', 'list_releases', 'check', 'apply'])
)
check(
  '全量 mir_updater 保留 6 个 action',
  JSON.stringify(fullTools.find((t) => t.name === 'mir_updater').inputSchema.properties.action.enum) ===
    JSON.stringify(['status', 'list_releases', 'check', 'apply', 'set_auto_update', 'open_releases'])
)
check(
  'mir_window 主会话 action enum 精确收窄为 [status, restart]',
  JSON.stringify(mainByName.get('mir_window').inputSchema.properties.action.enum) === JSON.stringify(['status', 'restart'])
)
check(
  '全量 mir_window 保留 8 个 action',
  JSON.stringify(fullTools.find((t) => t.name === 'mir_window').inputSchema.properties.action.enum) ===
    JSON.stringify(['status', 'focus', 'minimize', 'maximize', 'unmaximize', 'toggle_fullscreen', 'reload', 'restart'])
)
const fWt = fullTools.find((t) => t.name === 'mir_worktree')
console.log(`mir_worktree: 全量=${JSON.stringify(fWt.inputSchema.properties.action.enum)} 主会话=${JSON.stringify(mainByName.get('mir_worktree').inputSchema.properties.action.enum)}`)
check('mir_worktree 保留 create/list/remove（release 收口编排必需）', JSON.stringify(mainByName.get('mir_worktree').inputSchema.properties.action.enum) === JSON.stringify(['create', 'list', 'remove']))
check('mir_worktree 描述含主会话可用 action 说明', mainByName.get('mir_worktree').description.includes('【主会话可用 action】'))
check('mir_worktree 描述含 force=false 强制收口说明', mainByName.get('mir_worktree').description.includes('force=false'))

for (const [n, args] of [
  ['mir_schedule', { action: 'delete', id: 'x' }],
  ['mir_schedule', { action: 'create', name: 'x', kind: 'interval', intervalMs: 1000, prompt: 'x' }],
  ['mir_schedule', { action: 'update', id: 'x' }],
  ['mir_schedule', { action: 'trigger', id: 'x' }],
  ['mir_updater', { action: 'set_auto_update', enabled: false }],
  ['mir_updater', { action: 'open_releases' }],
  ['mir_remote_control', { action: 'start_web' }],
  ['mir_remote_control', { action: 'stop_feishu' }],
  ['mir_remote_control', { action: 'start_wechat' }],
  ['mir_acp_permissions', { action: 'resolve', requestId: 'x', optionId: 'y' }],
  ['mir_window', { action: 'focus' }],
  ['mir_window', { action: 'minimize' }],
  ['mir_window', { action: 'maximize' }],
  ['mir_window', { action: 'unmaximize' }],
  ['mir_window', { action: 'toggle_fullscreen' }],
  ['mir_window', { action: 'reload' }],
  ['mir_worktree', { action: 'purge', repoPath: tmpdir() }]
]) {
  const r = await callTool('assistant-main', n, args)
  check(`主会话 /call ${n} action=${args.action} 被拒绝`, r.isError === true && String(r.text).includes(POLICY_MARK))
  console.log(`      -> ${String(r.text).slice(0, 150)}`)
}

console.log('\n================ 5. 主会话：幻觉调用白名单外工具一律拒绝 ================')
for (const n of [...mustBeInvisible, 'mir_not_exist_tool']) {
  const r = await callTool('assistant-main', n, {})
  check(`主会话 /call ${n} 被拒绝`, r.isError === true && String(r.text).includes(POLICY_MARK))
  console.log(`      -> ${String(r.text).slice(0, 130)}`)
}

console.log('\n================ 6. 回归：Worker / 分支会话能力不受影响 ================')
check('Worker 可见数 = 已注册 - 2', workerNames.length === declared.length - 2, `实际 ${workerNames.length}`)
check('分支会话可见数 = 已注册 - 2', branchTools.length === declared.length - 2, `实际 ${branchTools.length}`)
for (const n of [...mustBeInvisible, 'mir_schedule', 'mir_updater', 'mir_remote_control', 'mir_acp_permissions', 'mir_window']) {
  check(`Worker 仍可见 ${n}`, workerNames.includes(n))
}
check('Worker 不可见 mir_task_dispatch（编排工具仅主会话）', !workerNames.includes('mir_task_dispatch'))
check('Worker 不可见 mir_worktree（编排工具仅主会话）', !workerNames.includes('mir_worktree'))

/* Worker 侧 schema / 描述必须与全量逐字一致（收窄绝不能外溢） */
const narrowedSet = new Set(narrowedTools)
const workerDiff = workerTools.filter((t) => {
  const f = fullTools.find((x) => x.name === t.name)
  return !f || JSON.stringify(f) !== JSON.stringify(t)
})
check('Worker 清单与全量逐字一致（收窄未外溢）', workerDiff.length === 0, JSON.stringify(workerDiff.map((t) => t.name)))
for (const name of narrowedTools.filter((n) => workerNames.includes(n))) {
  const w = workerTools.find((t) => t.name === name)
  const f = fullTools.find((t) => t.name === name)
  check(`Worker ${name} action enum 未收窄`, JSON.stringify(w.inputSchema.properties.action.enum) === JSON.stringify(f.inputSchema.properties.action.enum))
  check(`Worker ${name} description 未被追加主会话限制`, w.description === f.description)
}
check('全量 mir_worktree 保持 3 个 action 且无主会话限制说明', fWt.inputSchema.properties.action.enum.length === 3 && !fWt.description.includes('【主会话可用 action】'))

/* 真实 git 验证 force 收口：worktree 内有未提交改动时 remove 必须被 git 拒绝，成果不丢 */
console.log('\n— worktree remove 参数收口实测（真实 git） —')
const repo = join(work, 'repo')
const wtSlug = `selftest-${process.pid}`
execFileSync('git', ['init', '-q', repo])
for (const [k, v] of [['user.email', 'selftest@local'], ['user.name', 'selftest']]) {
  execFileSync('git', ['-C', repo, 'config', k, v])
}
writeFileSync(join(repo, 'a.txt'), 'a\n')
execFileSync('git', ['-C', repo, 'add', '-A'])
execFileSync('git', ['-C', repo, 'commit', '-qm', 'init'])
const created = await callTool('assistant-main', 'mir_worktree', { action: 'create', repoPath: repo, slug: wtSlug })
let wtPath = ''
try {
  wtPath = JSON.parse(created.text).worktreePath
} catch {
  fail++
  console.log(`FAIL  创建 worktree 失败\n      ${String(created.text).slice(0, 200)}`)
}
if (wtPath) {
  writeFileSync(join(wtPath, 'dirty.txt'), 'dirty\n')
  const removed = await callTool('assistant-main', 'mir_worktree', {
    action: 'remove', repoPath: repo, worktreePath: wtPath, force: true, deleteBranch: true
  })
  console.log(`remove(传入 force=true) -> ${String(removed.text).replace(/\n/g, ' ').slice(0, 200)}`)
  check('worktree 含未提交改动时 remove 被拒绝（force 已被服务端收口为 false）', removed.isError === true)
  check('worktree 目录未被删除（Worker 成果未静默丢失）', existsSync(wtPath))
}

for (const [n, args] of [
  ['mir_app_info', {}],
  ['mir_recall', {}],
  ['mir_task', { action: 'list' }],
  ['mir_list_agents', {}],
  ['mir_acp_config', {}],
  ['mir_remote_control', { action: 'status' }],
  ['mir_updater', { action: 'status' }],
  ['mir_plugins', { action: 'list' }],
  ['mir_userscripts', { action: 'list' }],
  ['mir_schedule', { action: 'list' }]
]) {
  const r = await callTool('worker', n, args)
  check(`Worker /call ${n} 未被策略拦截`, !String(r.text).includes(POLICY_MARK) && !String(r.text).includes('仅限 Mirai 主会话'), String(r.text).slice(0, 200))
}
const wd = await callTool('worker', 'mir_task_dispatch', { prompt: 'x' })
check('Worker /call mir_task_dispatch 仍被拒绝（原有编排隔离保持）', wd.isError === true)
console.log(`      -> ${String(wd.text).slice(0, 120)}`)
const ww = await callTool('worker', 'mir_worktree', { action: 'list', repoPath: tmpdir() })
check('Worker /call mir_worktree 仍被拒绝（原有编排隔离保持）', ww.isError === true)

console.log('\n================ 7. 无角色（历史宽松行为保持） ================')
check('无 x-mir-role 时 /tools 返回全量', fullTools.length === declared.length, `实际 ${fullTools.length}`)

console.log('\n================ 8. mir-workspace 角色参数路由覆写（assistant-main / assistant-branch） ================')
for (const tool of ['mir_open_file', 'mir_open_diff', 'mir_open_web', 'mir_tab_manage', 'mir_terminal_exec']) {
  const mainOverridden = mod.applyRoleArgOverrides(tool, { projectId: 'other-proj', filePath: '/a.ts' }, 'assistant-main')
  check(`assistant-main ${tool} projectId 强制覆写为 mir-workspace`, mainOverridden.projectId === 'mir-workspace')
  const branchOverridden = mod.applyRoleArgOverrides(tool, { projectId: 'other-proj', filePath: '/a.ts' }, 'assistant-branch')
  check(`assistant-branch ${tool} projectId 强制覆写为 mir-workspace`, branchOverridden.projectId === 'mir-workspace')
  const branchDefault = mod.applyRoleArgOverrides(tool, { filePath: '/a.ts' }, 'assistant-branch')
  check(`assistant-branch ${tool} 未传 projectId 时也补全为 mir-workspace`, branchDefault.projectId === 'mir-workspace')
  const workerPreserved = mod.applyRoleArgOverrides(tool, { projectId: 'user-proj', filePath: '/a.ts' }, 'worker')
  check(`worker ${tool} 保留原始 projectId`, workerPreserved.projectId === 'user-proj')
}
const mainWtOverridden = mod.applyRoleArgOverrides('mir_worktree', { action: 'remove', force: true }, 'assistant-main')
check('assistant-main mir_worktree 仍强制 force=false', mainWtOverridden.force === false)

console.log('\n================ 9. mir_open_web URL 协议白名单校验 ================')
for (const [label, badUrl] of [
  ['空字符串', ''],
  ['空白字符串', '   '],
  ['非法格式', 'not-a-valid-url'],
  ['javascript 协议', 'javascript:alert(1)'],
  ['file 协议', 'file:///etc/passwd'],
  ['data 协议', 'data:text/html,<script>alert(1)</script>']
]) {
  const r = await callTool('assistant-main', 'mir_open_web', { url: badUrl })
  check(`mir_open_web 拒绝 ${label}`, r.isError === true, String(r.text))
}
for (const goodUrl of ['https://example.com/docs', 'http://127.0.0.1:3000/test']) {
  const r = await callTool('assistant-main', 'mir_open_web', { url: goodUrl })
  check(
    `mir_open_web 放行合法协议 ${goodUrl}（进入渲染进程调用）`,
    !String(r.text).includes('仅允许 http://') && !String(r.text).includes('非法 URL') && !String(r.text).includes('URL 不能为空'),
    String(r.text)
  )
}

console.log('\n================ 10. 工作区默认后台打开（focus 默认 false 不抢占前台，显式 focus=true 才切前台） ================')
/* 10a. 主进程 bridge schema 检查：mir_open_file / mir_open_diff / mir_open_web / mir_tab_manage / mir_terminal_exec 均暴露 focus:boolean */
for (const toolName of ['mir_open_file', 'mir_open_diff', 'mir_open_web', 'mir_tab_manage', 'mir_terminal_exec']) {
  const toolDef = fullTools.find((t) => t.name === toolName)
  check(`${toolName} schema 包含 focus: boolean`, toolDef?.inputSchema?.properties?.focus?.type === 'boolean')
}

/* 10b. 打包真实渲染进程 src/renderer/src/utils/assistantBridge.ts（stub stores 与 viewNavigation），验证 activateView 调用 */
const rendererStubDir = join(work, 'renderer-stubs')
execFileSync('mkdir', ['-p', rendererStubDir])
const rendererStateFile = join(work, 'renderer-state.json')
writeFileSync(
  join(rendererStubDir, 'shared.cjs'),
  `let listener = null
const results = []
globalThis.__MIR_RENDERER_TEST__ = {
  activateViewCalls: [],
  addTabCalls: [],
  setActiveTabCalls: [],
  closeTabCalls: [],
  markConsumedCalls: [],
  ptyWriteCalls: [],
  lastResult: null,
  tabs: [{ id: 'tab-existing', type: 'file', filePath: '/existing.ts' }],
  // close_web_tabs_for_task 直接遍历 tabGroups（跨项目 / 跨分屏组）
  tabGroups: {},
  dispatch(req) {
    if (!listener) throw new Error('listener not registered')
    listener(req)
    return results.shift()
  },
  reset() {
    this.activateViewCalls.length = 0
    this.addTabCalls.length = 0
    this.setActiveTabCalls.length = 0
    this.closeTabCalls.length = 0
    this.markConsumedCalls.length = 0
    this.ptyWriteCalls.length = 0
    this.tabGroups = {}
    this.lastResult = null
  }
}
globalThis.window = {
  electronAPI: {
    onAssistantCommand(fn) { listener = fn; return () => { listener = null } },
    sendAssistantResult(res) {
      results.push(res)
      globalThis.__MIR_RENDERER_TEST__.lastResult = res
    },
    onAssistantToast() {},
    ptyWrite(id, data) { globalThis.__MIR_RENDERER_TEST__.ptyWriteCalls.push({ id, data }) }
  },
  dispatchEvent() {},
  getComputedStyle() { return { display: 'none', visibility: 'hidden' } }
}
globalThis.document = { querySelectorAll: () => [] }
globalThis.CustomEvent = class { constructor(type, init) { this.type = type; this.detail = init?.detail } }
module.exports = {}
`
)

const rendererEntry = join(work, 'renderer-entry.ts')
writeFileSync(
  rendererEntry,
  `import '${join(rendererStubDir, 'shared.cjs').replace(/\\/g, '\\\\')}'
import { initAssistantBridge, disposeAssistantBridge } from '${join(root, 'src/renderer/src/utils/assistantBridge.ts').replace(/\\/g, '\\\\')}'
export { initAssistantBridge, disposeAssistantBridge }
`
)

const rendererBundlePath = join(work, 'renderer-bridge.cjs')
const rendererBuildRunner = join(work, 'build-renderer-bundle.mjs')
writeFileSync(
  rendererBuildRunner,
  `import { build } from '${join(root, 'node_modules/esbuild/lib/main.js').replace(/\\/g, '\\\\')}'
const stubNs = 'mir-test-stub'
const stubs = {
  'monaco-editor': 'export const editor = { getEditors: () => [] };',
  '../composables/useCommandPalette': 'export const getRegistry = () => ({});',
  '../composables/useGlobalActions': 'export const openPluginManager = () => {}; export const openSettings = () => {};',
  '../stores/browser': 'export const PINNED_BROWSER_PROJECT_ID = "__browser__"; export const useBrowserStore = () => ({ activeProjectId: "__browser__", openTab: (u) => ({ id: "b1", url: u }) });',
  '../stores/layout': 'export const useLayoutStore = () => ({ leftCollapsed: false, rightCollapsed: false, rightActivePanel: "files" });',
  '../stores/projects': 'export const MIR_WORKSPACE_PROJECT_ID = "mir-workspace"; export const useProjectStore = () => ({ activeProject: { id: "user-proj", name: "User", path: "/user" }, projects: [{ id: "user-proj", name: "User", path: "/user" }, { id: "mir-workspace", name: "Mir", path: "/mir" }], ensureMirWorkspace: async () => ({ id: "mir-workspace", name: "Mir", path: "/mir" }), isPinned: () => false });',
  '../stores/remote': 'export const useRemoteStore = () => ({ active: false });',
  '../stores/settings': 'export const useSettingsStore = () => ({ settings: {} });',
  '../stores/tabs': \`export const useTabStore = () => ({
    get tabGroups() { return globalThis.__MIR_RENDERER_TEST__.tabGroups },
    getAllTabs: () => globalThis.__MIR_RENDERER_TEST__.tabs,
    getActiveTabId: () => "tab-existing",
    updateTab: async () => {},
    setActiveTab: async (pid, tid) => { globalThis.__MIR_RENDERER_TEST__.setActiveTabCalls.push({ pid, tid }) },
    addTab: async (pid, type, opts) => {
      const id = "tab-" + (globalThis.__MIR_RENDERER_TEST__.addTabCalls.length + 1);
      const tabNo = 7;
      globalThis.__MIR_RENDERER_TEST__.addTabCalls.push({ pid, type, opts, id, tabNo });
      return { id, tabNo };
    },
    closeTab: async (pid, tid) => { globalThis.__MIR_RENDERER_TEST__.closeTabCalls.push({ pid, tid }) },
    markWebTabConsumed: async (pid, tid) => { globalThis.__MIR_RENDERER_TEST__.markConsumedCalls.push({ pid, tid }) },
    findTabByNo: (no) => {
      const hit = globalThis.__MIR_RENDERER_TEST__.tabs.find((t) => t.tabNo === no);
      return hit ? { projectId: hit.projectId || "mir-workspace", groupId: "g1", tabId: hit.id, tab: hit } : null;
    },
    findTabGroup: (pid, tid) => {
      const hit = globalThis.__MIR_RENDERER_TEST__.tabs.find((t) => t.id === tid);
      return hit ? { groupId: "g1", group: { id: "g1", tabs: [hit], activeTabId: hit.id } } : null;
    },
    renameTab: async () => {},
    splitPane: async () => "g2"
  });\`,
  '../stores/ui': 'export const useUIStore = () => ({});',
  '../stores/webPages': 'export const useWebPageStore = () => ({ selectedWebPageId: null });',
  './viewNavigation': 'export const activateView = (target) => { globalThis.__MIR_RENDERER_TEST__.activateViewCalls.push(target) };'
}
await build({
  entryPoints: [${JSON.stringify(rendererEntry)}],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node20',
  outfile: ${JSON.stringify(rendererBundlePath)},
  logLevel: 'warning',
  plugins: [{
    name: 'stub-renderer-deps',
    setup(build) {
      build.onResolve({ filter: /.*/ }, (args) => {
        if (args.path in stubs) return { path: args.path, namespace: stubNs }
      })
      build.onLoad({ filter: /.*/, namespace: stubNs }, (args) => ({
        contents: stubs[args.path],
        loader: 'js'
      }))
    }
  }]
})
`
)
execFileSync('node', [rendererBuildRunner], { stdio: 'inherit' })
const rendererMod = require(rendererBundlePath)
rendererMod.initAssistantBridge()
const rt = globalThis.__MIR_RENDERER_TEST__
async function runRendererAction(action, params) {
  rt.reset()
  rt.dispatch({ requestId: `r-${Math.random()}`, action, params })
  await new Promise((r) => setTimeout(r, 10))
}

for (const [label, action, defaultParams, focusParams] of [
  ['mir_open_file', 'open_file', { filePath: '/tmp/a.ts', projectId: 'mir-workspace' }, { filePath: '/tmp/a.ts', projectId: 'mir-workspace', focus: true }],
  ['mir_open_diff', 'open_diff', { filePath: '/tmp/a.ts', projectId: 'mir-workspace' }, { filePath: '/tmp/a.ts', projectId: 'mir-workspace', focus: true }],
  ['mir_open_web', 'open_web', { url: 'https://example.com', projectId: 'mir-workspace' }, { url: 'https://example.com', projectId: 'mir-workspace', focus: true }],
  ['mir_tab_manage(activate)', 'tab_manage', { op: 'activate', tabId: 'tab-existing', projectId: 'mir-workspace' }, { op: 'activate', tabId: 'tab-existing', projectId: 'mir-workspace', focus: true }]
]) {
  await runRendererAction(action, defaultParams)
  check(`${label} 默认（未传 focus）不触发 activateView`, rt.activateViewCalls.length === 0, JSON.stringify(rt.activateViewCalls))
  check(`${label} 默认仍完成后台标签页就绪（addTab/setActiveTab）`, rt.addTabCalls.length > 0 || rt.setActiveTabCalls.length > 0)

  await runRendererAction(action, { ...defaultParams, focus: false })
  check(`${label} focus=false 不触发 activateView`, rt.activateViewCalls.length === 0, JSON.stringify(rt.activateViewCalls))

  await runRendererAction(action, focusParams)
  check(`${label} focus=true 触发 activateView({ kind: 'project', id: 'mir-workspace' })`, rt.activateViewCalls.length === 1 && rt.activateViewCalls[0]?.id === 'mir-workspace', JSON.stringify(rt.activateViewCalls))
}
console.log('\n================ 11. Mirai 打开网页的唯一通道：mir-workspace 标签页（后台静默窗口池已下线） ================')
/* 11a. 后台池专属工具 mir_browser_show 已彻底下线（定义、禁止清单、分类审计都不再出现） */
check('mir_browser_show 已从桥工具清单移除', !declared.includes('mir_browser_show'), JSON.stringify(declared.filter((n) => n.includes('show'))))
check('mir_browser_show 不再出现在 /tools 全量清单', !fullTools.some((t) => t.name === 'mir_browser_show'))
check('mir_browser_show 不再出现在 Worker 清单', !workerNames.includes('mir_browser_show'))
check('mir_open_web 描述不再引导用 mir_browser_open 静默后台池', !mainByName.get('mir_open_web').description.includes('优先使用 mir_browser_open'))
check(
  'mir_open_web 描述说明返回 #N 并配合 mir_browser_read target="#N"',
  mainByName.get('mir_open_web').description.includes('#N') && mainByName.get('mir_open_web').description.includes('mir_browser_read')
)
check(
  'mir_browser_open 描述改为「在 mir-workspace 打开网页标签页（返回 #N）」',
  fullTools.find((t) => t.name === 'mir_browser_open').description.includes('mir-workspace') &&
    fullTools.find((t) => t.name === 'mir_browser_open').description.includes('#N')
)

/* 11b. open_web 返回值补 tabNo，且 focus=false 时不再 setActiveTab 抢焦点 */
await runRendererAction('open_web', { url: 'https://background-open.example/docs', projectId: 'mir-workspace' })
check(
  'open_web 新建标签返回 { tabId, projectId, url, tabNo }',
  rt.lastResult?.ok === true && rt.lastResult?.data?.tabNo === 7 && rt.lastResult?.data?.projectId === 'mir-workspace',
  JSON.stringify(rt.lastResult)
)
check('open_web 默认 focus=false 在后台打开（不 setActiveTab 抢焦点）', rt.setActiveTabCalls.length === 0, JSON.stringify(rt.setActiveTabCalls))

/* 同 URL 复用只对「Mirai 自己开的标签」（webOrigin='assistant'）生效：
   用户自己开的同 URL 标签绝不被接管（硬隔离），所以这里必须带 webOrigin。 */
rt.tabs.push({
  id: 'tab-browser',
  type: 'browser',
  browserUrl: 'https://already-open.example/p',
  tabNo: 8,
  webOrigin: 'assistant'
})
await runRendererAction('open_web', { url: 'https://already-open.example/p', projectId: 'mir-workspace', focus: false })
check(
  'open_web 命中已有标签时同样返回 tabNo',
  rt.lastResult?.ok === true && rt.lastResult?.data?.tabNo === 8 && rt.lastResult?.data?.tabId === 'tab-browser',
  JSON.stringify(rt.lastResult)
)
check('open_web 命中已有标签且 focus=false 时不 setActiveTab', rt.setActiveTabCalls.length === 0, JSON.stringify(rt.setActiveTabCalls))
await runRendererAction('open_web', { url: 'https://already-open.example/p', projectId: 'mir-workspace', focus: true })
check(
  'open_web 命中已有标签且 focus=true 时才 setActiveTab 抢焦点',
  rt.setActiveTabCalls.length === 1 && rt.setActiveTabCalls[0]?.tid === 'tab-browser',
  JSON.stringify(rt.setActiveTabCalls)
)
rt.tabs.pop()

/* 归属硬隔离（渲染侧）：用户自己开的同 URL 标签绝不被 Mirai 复用 / 接管 */
rt.tabs.push({
  id: 'tab-user-browser',
  type: 'browser',
  browserUrl: 'https://user-opened.example/q',
  tabNo: 9,
  webOrigin: 'user'
})
await runRendererAction('open_web', { url: 'https://user-opened.example/q', projectId: 'mir-workspace', focus: false })
check(
  'open_web 不复用用户自己开的同 URL 标签（新开一个 assistant 标签）',
  rt.lastResult?.ok === true &&
    rt.lastResult?.data?.reused === false &&
    rt.lastResult?.data?.origin === 'assistant' &&
    rt.lastResult?.data?.tabId !== 'tab-user-browser',
  JSON.stringify(rt.lastResult)
)
check(
  'open_web 新建标签时把归属落为 assistant（addTab opts 带 webOrigin=assistant）',
  rt.addTabCalls.length === 1 && rt.addTabCalls[0]?.opts?.webOrigin === 'assistant',
  JSON.stringify(rt.addTabCalls)
)
check(
  'open_web 默认 keep=false：不往标签写 webKeep',
  rt.addTabCalls[0]?.opts?.webKeep === undefined,
  JSON.stringify(rt.addTabCalls[0]?.opts)
)
rt.tabs.pop()

/* keep=true → 落到标签字段（读完不自动关闭） */
await runRendererAction('open_web', {
  url: 'https://keep.example/k',
  projectId: 'mir-workspace',
  keep: true,
  ownerTaskId: 'task-123'
})
check(
  'open_web keep=true 时把 webKeep / webOwnerTaskId 落到标签上',
  rt.addTabCalls.length === 1 &&
    rt.addTabCalls[0]?.opts?.webKeep === true &&
    rt.addTabCalls[0]?.opts?.webOwnerTaskId === 'task-123',
  JSON.stringify(rt.addTabCalls[0]?.opts)
)

/* close_web_tab：只关 assistant 归属的标签（读完即弃），用户标签一律拒绝 */
rt.tabs.push({ id: 'tab-ai-close', type: 'browser', browserUrl: 'https://ai-close.example/z', tabNo: 11, projectId: 'mir-workspace', webOrigin: 'assistant' })
await runRendererAction('close_web_tab', { tabNo: 11, tabId: 'tab-ai-close' })
check(
  'close_web_tab 对 assistant 标签先标已读再关闭（走 closeTab，URL 进最近关闭记录）',
  rt.lastResult?.ok === true &&
    rt.lastResult?.data?.closed === true &&
    rt.markConsumedCalls.length === 1 &&
    rt.markConsumedCalls[0]?.tid === 'tab-ai-close' &&
    rt.closeTabCalls.length === 1 &&
    rt.closeTabCalls[0]?.tid === 'tab-ai-close',
  JSON.stringify({ res: rt.lastResult, mark: rt.markConsumedCalls, close: rt.closeTabCalls })
)
rt.tabs.pop()

rt.tabs.push({ id: 'tab-user-close', type: 'browser', browserUrl: 'https://user-close.example/z', tabNo: 12, projectId: 'mir-workspace', webOrigin: 'user' })
await runRendererAction('close_web_tab', { tabNo: 12, tabId: 'tab-user-close' })
check(
  'close_web_tab 拒绝关闭用户自己的标签（不 closeTab、不标已读）',
  rt.lastResult?.ok === true &&
    rt.lastResult?.data?.closed === false &&
    rt.lastResult?.data?.reason === 'not-assistant-owned' &&
    rt.closeTabCalls.length === 0 &&
    rt.markConsumedCalls.length === 0,
  JSON.stringify({ res: rt.lastResult, close: rt.closeTabCalls })
)
rt.tabs.pop()

/* -------------------------------------------------------------------------- */
/* 11c. close_web_tabs_for_task 的过滤条件（任务链托管回收，破坏性最强的一条路径）
/*                                                                              */
/* 反证：把三行过滤整体换成「关掉所有 browser 标签」，本组必须变红。                */
/* -------------------------------------------------------------------------- */
{
  const mkGroup = (tabs) => ({ g1: { id: 'g1', tabs, activeTabId: tabs[0]?.id ?? null } })
  const groups = {
    'mir-workspace': mkGroup([
      // ① 同 ownerTaskId 的 assistant 标签 → 应被关闭
      { id: 'tab-own', type: 'browser', browserUrl: 'https://own.example/1', tabNo: 21, projectId: 'mir-workspace', webOrigin: 'assistant', webOwnerTaskId: 'task-A', webKeep: true },
      // ② 同 ownerTaskId 但用户已点开过（webTouchedByUser）→ 应保留
      { id: 'tab-own-touched', type: 'browser', browserUrl: 'https://own.example/2', tabNo: 22, projectId: 'mir-workspace', webOrigin: 'assistant', webOwnerTaskId: 'task-A', webTouchedByUser: true },
      // ③ 不同 ownerTaskId 的 assistant 标签 → 应保留
      { id: 'tab-other-task', type: 'browser', browserUrl: 'https://own.example/3', tabNo: 23, projectId: 'mir-workspace', webOrigin: 'assistant', webOwnerTaskId: 'task-B' },
      // ④ 同 ownerTaskId 但归属是用户（webOrigin=user）→ 应保留（硬隔离）
      { id: 'tab-own-user', type: 'browser', browserUrl: 'https://user.example/4', tabNo: 24, projectId: 'mir-workspace', webOrigin: 'user', webOwnerTaskId: 'task-A' },
      // ⑤ 无 ownerTaskId 的 assistant 标签 → 应保留（保守：不自动回收）
      { id: 'tab-no-owner', type: 'browser', browserUrl: 'https://own.example/5', tabNo: 25, projectId: 'mir-workspace', webOrigin: 'assistant' },
      // ⑥ 非 browser 标签（文件）→ 绝不关
      { id: 'tab-file', type: 'file', title: 'a.ts', filePath: '/a.ts', tabNo: 26, projectId: 'mir-workspace' }
    ]),
    'user-proj': mkGroup([
      // ⑦ 另一个项目里同 ownerTaskId 的 assistant 标签 → 应被关闭（跨项目回收）
      { id: 'tab-own-p2', type: 'browser', browserUrl: 'https://own.example/7', tabNo: 27, projectId: 'user-proj', webOrigin: 'assistant', webOwnerTaskId: 'task-A' }
    ])
  }
  // rt.reset() 会清空 tabGroups，所以这里 reset 之后再挂夹具
  rt.reset()
  rt.tabGroups = groups
  rt.dispatch({ requestId: `r-${Math.random()}`, action: 'close_web_tabs_for_task', params: { taskId: 'task-A' } })
  await new Promise((r) => setTimeout(r, 10))
  const closedIds = rt.closeTabCalls.map((c) => c.tid)
  const consumedIds = rt.markConsumedCalls.map((c) => c.tid)
  check(
    '11c-1 close_web_tabs_for_task 只关闭同 ownerTaskId 的 assistant 标签（跨项目）',
    JSON.stringify(closedIds) === JSON.stringify(['tab-own', 'tab-own-p2']),
    JSON.stringify(closedIds)
  )
  check(
    '11c-2 被回收的标签都先标了「已读」（markWebTabConsumed）',
    JSON.stringify(consumedIds) === JSON.stringify(['tab-own', 'tab-own-p2']),
    JSON.stringify(consumedIds)
  )
  check(
    '11c-3 用户已点开过的标签（webTouchedByUser）不被回收',
    !closedIds.includes('tab-own-touched'),
    JSON.stringify(closedIds)
  )
  check(
    '11c-4 不同 ownerTaskId 的标签不被回收',
    !closedIds.includes('tab-other-task'),
    JSON.stringify(closedIds)
  )
  check(
    '11c-5 用户归属标签（webOrigin=user）不被回收（硬隔离）',
    !closedIds.includes('tab-own-user'),
    JSON.stringify(closedIds)
  )
  check(
    '11c-6 无 ownerTaskId 的 assistant 标签不被回收（保守降级）',
    !closedIds.includes('tab-no-owner'),
    JSON.stringify(closedIds)
  )
  check(
    '11c-7 非 browser 标签（文件）不被回收',
    !closedIds.includes('tab-file'),
    JSON.stringify(closedIds)
  )
  check(
    '11c-8 返回体列出被关闭的 tabId',
    JSON.stringify(rt.lastResult?.data?.closed) === JSON.stringify(['tab-own', 'tab-own-p2']) &&
      rt.lastResult?.data?.taskId === 'task-A',
    JSON.stringify(rt.lastResult)
  )

  // ownerTaskId 为空 / 缺失时不关闭任何标签
  const oneTaskGroup = {
    'mir-workspace': mkGroup([
      { id: 'tab-own-2', type: 'browser', browserUrl: 'https://own.example/8', tabNo: 31, projectId: 'mir-workspace', webOrigin: 'assistant', webOwnerTaskId: 'task-A' }
    ])
  }
  rt.reset()
  rt.tabGroups = oneTaskGroup
  rt.dispatch({ requestId: `r-${Math.random()}`, action: 'close_web_tabs_for_task', params: { taskId: '   ' } })
  await new Promise((r) => setTimeout(r, 10))
  check(
    '11c-9 ownerTaskId 为空时不关闭任何标签（reason=missing-task-id）',
    rt.closeTabCalls.length === 0 && rt.lastResult?.data?.reason === 'missing-task-id',
    JSON.stringify({ close: rt.closeTabCalls, res: rt.lastResult })
  )
  rt.reset()
  rt.tabGroups = oneTaskGroup
  rt.dispatch({ requestId: `r-${Math.random()}`, action: 'close_web_tabs_for_task', params: {} })
  await new Promise((r) => setTimeout(r, 10))
  check(
    '11c-10 ownerTaskId 缺失时不关闭任何标签',
    rt.closeTabCalls.length === 0 && rt.lastResult?.data?.reason === 'missing-task-id',
    JSON.stringify({ close: rt.closeTabCalls, res: rt.lastResult })
  )
}

console.log('\n================ 12. 记忆分层：mir_memory_compact / 额度热读 / 结构化溢出 ================')
{
  const writeMemoryCfg = (memory) => {
    mkdirSync(dirname(memoryConfigPath), { recursive: true })
    writeFileSync(memoryConfigPath, `${JSON.stringify({ memory })}\n`, 'utf8')
  }
  const clearMemoryCfg = () => rmSync(memoryConfigPath, { force: true })

  // 12.1 新工具已注册 + 主会话可见（白名单分类由 audit 兜底，这里锁死显式分类）
  check('/tools 主会话可见 mir_memory_compact', mainNames.includes('mir_memory_compact'))
  check('Worker 也可见 mir_memory_compact（记忆压缩不属于编排专用）', workerNames.includes('mir_memory_compact'))
  const compactDesc = mainByName.get('mir_memory_compact')?.description ?? ''
  check('mir_memory_compact 描述写明「先备份 → 再原子写回」的顺序与 memory-superseded 归档',
    compactDesc.includes('先把将被合并') && compactDesc.includes('memory-superseded') && compactDesc.includes('回滚'),
    compactDesc.slice(0, 200))

  // 12.2 默认额度下的动态描述（6000/40/400 与 3000/25/350，不再写死 3600/25/350）
  clearMemoryCfg()
  const toolsDefault = await getTools('assistant-main')
  const rememberDefault = toolsDefault.find((t) => t.name === 'mir_remember')?.description ?? ''
  check('mir_remember 描述含当前核心记忆默认额度 6000 / 40 / 单条 ≤400',
    rememberDefault.includes('6000 字 / 40 条 / 单条 ≤400 字'), rememberDefault)
  check('mir_remember 描述含当前项目记忆默认额度 3000 / 25 / 单条 ≤350',
    rememberDefault.includes('3000 字 / 25 条 / 单条 ≤350 字'), rememberDefault)
  check('mir_remember 描述不再出现写死的 3600 / 2000',
    !rememberDefault.includes('3600') && !rememberDefault.includes('2000'), rememberDefault)
  check('mir_remember 描述指引超限时用 mir_memory_compact',
    rememberDefault.includes('mir_memory_compact'), rememberDefault)

  // 12.3 额度热读：改配置后 /tools 描述立刻跟着变（不需要重启进程）
  writeMemoryCfg({ global: { maxChars: 7777, maxEntries: 77, maxEntryChars: 777 } })
  const toolsHot = await getTools('assistant-main')
  const rememberHot = toolsHot.find((t) => t.name === 'mir_remember')?.description ?? ''
  check('改配置后 mir_remember 描述立刻反映新额度（热读，7777 / 77 / 777）',
    rememberHot.includes('7777 字 / 77 条 / 单条 ≤777 字'), rememberHot.slice(0, 260))
  check('额度为非默认值时项目记忆描述仍取默认（未被全局额度串味）',
    rememberHot.includes('3000 字 / 25 条 / 单条 ≤350 字'), rememberHot.slice(0, 400))
  writeMemoryCfg({ global: { maxChars: 0, maxEntries: 0, maxEntryChars: 0 } })
  const toolsUnlimited = await getTools('assistant-main')
  const rememberUnlimited = toolsUnlimited.find((t) => t.name === 'mir_remember')?.description ?? ''
  check('三项填 0 → 描述里渲染成「不限」（不是 0 字 / 0 条）',
    rememberUnlimited.includes('不限 / 不限 / 单条 ≤不限'), rememberUnlimited.slice(0, 260))
  clearMemoryCfg()

  // 12.4 通过 /call 走真实链路：mir_remember 溢出返回结构化信息（不写盘）
  writeMemoryCfg({ global: { maxChars: 120, maxEntries: 40, maxEntryChars: 400 } })
  mkdirSync(dirname(coreMemoryFile), { recursive: true })
  writeFileSync(coreMemoryFile, '# Mirai Memory\n\n## 用户偏好\n\n- 偏好甲\n\n## 项目约定\n\n- 约定甲\n', 'utf8')
  const beforeCore = readFileSync(coreMemoryFile, 'utf8')
  const overRes = await callTool('assistant-main', 'mir_remember', { note: `- 新增一条很长的记忆 ${'x'.repeat(140)}` })
  check('mir_remember 超限返回 isError', overRes.isError === true, String(overRes.text).slice(0, 200))
  check('溢出文案含当前字数/上限、各章节占用、候选条目与结构化明细',
    /超出预算/.test(overRes.text) && /各章节占用/.test(overRes.text) && /候选条目/.test(overRes.text) &&
      /结构化明细：\{"code":"memory-over-budget"/.test(overRes.text) && /用户偏好：1 条/.test(overRes.text),
    String(overRes.text).slice(0, 400))
  check('溢出后核心记忆文件未被改动', readFileSync(coreMemoryFile, 'utf8') === beforeCore)

  // 12.5 通过 /call 走真实链路：mir_memory_compact 先备份进归档再写回
  clearMemoryCfg()
  const compactRes = await callTool('assistant-main', 'mir_memory_compact', {
    content: '# Mirai Memory\n\n## 用户偏好\n\n- 偏好甲与约定甲合并成的一条更高层结论\n',
    superseded: ['偏好甲', '约定甲'],
    note: '桥自测：合并两条'
  })
  check('mir_memory_compact 调用成功', compactRes.isError !== true, String(compactRes.text).slice(0, 200))
  const compactPayload = JSON.parse(compactRes.text)
  check('返回备份去向（slug=memory-superseded + path）与新旧字数/条数',
    compactPayload.backupSlug === 'memory-superseded' && compactPayload.backupPath === join(archiveDir, 'memory-superseded.md') &&
      typeof compactPayload.before?.chars === 'number' && typeof compactPayload.after?.chars === 'number',
    JSON.stringify(compactPayload).slice(0, 300))
  const backupText = existsSync(compactPayload.backupPath) ? readFileSync(compactPayload.backupPath, 'utf8') : ''
  check('归档里确实有被合并掉的原文（带时间戳分隔块）',
    backupText.includes('- 偏好甲') && backupText.includes('- 约定甲') && /· 被合并 \/ 下沉的原文/.test(backupText),
    backupText.slice(0, 240))
  const coreAfterCompact = readFileSync(coreMemoryFile, 'utf8')
  check('核心记忆已写回合并后的内容（旧条目作为独立行已消失）',
    coreAfterCompact.includes('合并成的一条更高层结论') &&
      !coreAfterCompact.split('\n').includes('- 偏好甲') &&
      !coreAfterCompact.split('\n').includes('- 约定甲'),
    coreAfterCompact)
  check('compact 错误路径：缺 content 被拒',
    (await callTool('assistant-main', 'mir_memory_compact', {})).isError === true)
}

console.log('\n================ 13. mir_agent_monitor retry_now：账本恢复联动 ================')
{
  /* 13.1 主会话必须保留 retry_now（它是对 402 / Worker 异常等卡点的人工干预入口） */
  const monitorMain = mainByName.get('mir_agent_monitor')
  const monitorEnum = monitorMain.inputSchema.properties.action.enum
  console.log(`mir_agent_monitor 主会话 action enum = ${JSON.stringify(monitorEnum)}`)
  check(
    'mir_agent_monitor 主会话保留 list / retry_now / cancel',
    monitorEnum.includes('list') && monitorEnum.includes('retry_now') && monitorEnum.includes('cancel'),
    JSON.stringify(monitorEnum)
  )

  /* 13.2 缺 sessionId → 参数守卫报错（不是策略拒绝） */
  const noSid = (await callTool('assistant-main', 'mir_agent_monitor', { action: 'retry_now' })) ?? {}
  const noSidText = String(noSid.text ?? '')
  console.log(`      -> ${noSidText.slice(0, 160).replace(/\n/g, ' ')}`)
  check('retry_now 缺 sessionId 返回参数错误', noSidText.includes('需要传 sessionId'), noSidText.slice(0, 200))
  check('retry_now 未被主会话策略拦截', !noSidText.includes(POLICY_MARK), noSidText.slice(0, 200))

  /* 13.3 不存在的会话：走到 retrySessionNow 并被拒（不得谎报 restarted） */
  const missing = (await callTool('assistant-main', 'mir_agent_monitor', {
    action: 'retry_now',
    sessionId: 'selftest-no-such-session'
  })) ?? {}
  const missingText = String(missing.text ?? missing.error ?? '')
  console.log(`      -> ${missingText.slice(0, 180).replace(/\n/g, ' ')}`)
  check(
    'retry_now 对不存在的会话不得返回 restarted / 不得被策略拦截',
    !/restarted/.test(missingText) && !missingText.includes(POLICY_MARK),
    missingText.slice(0, 240)
  )
  check(
    'retry_now 对不存在的会话报会话不存在（走到了 retrySessionNow）',
    /会话不存在|未处于等待重试或异常状态/.test(missingText),
    missingText.slice(0, 240)
  )

  /* 13.4 静态守卫：retry_now 分支复用 taskCoordinator 的共享 helper，并在返回体里追回任务信息 */
  const retryIdx = src.indexOf("if (action === 'retry_now')")
  const retryBlock = src.slice(retryIdx, retryIdx + 1_400)
  check('retry_now 分支复用 restoreSystemBlockedTaskOnTurnStart（不复制恢复逻辑）',
    retryIdx > 0 && retryBlock.includes('restoreSystemBlockedTaskOnTurnStart('))
  check('retry_now 返回体含 taskId / taskRestored',
    retryBlock.includes('taskId: restored') && retryBlock.includes('taskRestored'))
  check('retry_now 分支不自己写任务状态（无 transitionTask 调用）', !/transitionTask\(/.test(retryBlock))
  check('retry_now 只在 restarted / skipped_wait 时才去恢复任务',
    retryBlock.includes("res.action === 'restarted'") && retryBlock.includes("res.action === 'skipped_wait'"))
}

rendererMod.disposeAssistantBridge()

console.log(`\n================ 结果: ${pass} PASS / ${fail} FAIL ================`)
mod.shutdownAssistantBridge()
/* 自清理：worktree 落在 /tmp/mir-wt-*，不属于 mkdtemp 目录，需单独移除 */
if (wtPath && existsSync(wtPath)) {
  execFileSync('git', ['-C', repo, 'worktree', 'remove', '--force', wtPath], { stdio: 'ignore' })
  try {
    execFileSync('git', ['-C', repo, 'branch', '-D', `feat/${wtSlug}`], { stdio: 'ignore' })
  } catch {
    // 分支可能已随 worktree 清理
  }
}
rmSync(work, { recursive: true, force: true })
process.exit(fail === 0 ? 0 : 1)
