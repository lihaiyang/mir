#!/usr/bin/env node
/**
 * project-memory:selftest — 项目级记忆（线 B）回归自测。
 *
 * 覆盖（全部纯 Node + 临时 HOME，绝不碰真实 ~/.mir，也不启动 Electron）：
 *   P1 key 计算：`<slug>-<sha1(absPath).slice(0,8)>`；同目录名不同路径互不覆盖；
 *      尾斜杠归一；非法字符过滤（过滤后为空 → `project`）；**拒绝相对路径与 `..`**。
 *   P2 存储位置：永远落在 `~/.mir/project-memory/` 下（**绝不写进项目目录**，隐私硬规则）。
 *   P3 独立预算（默认 3000 字 / 25 条 / 单条 350 字，数字由默认常量推导）：超条数 / 超单条报错不写入；
 *      promptSlice 超总长时截断并带提示；write / read / remember 去重 / forget 正常。
 *   P4 注入：`buildProjectContext(cwd)` 末尾带「项目记忆 (Mirai project memory)」段，
 *      且只在非主会话路径（agent.ts systemMessage else 分支）被调用。
 *   P5 桥接：`registerAssistantIpc()` 注册 assistant:project-memory-get/save/open-file；
 *      工具 mir_remember / mir_recall / mir_forget 增加 scope + projectPath 入参（工具数不增）；
 *      /call 走 scope="project" 真正落到项目记忆文件，默认 scope 仍写全局记忆。
 *
 * 运行：node scripts/project-memory-selftest.mjs
 *
 * 自清理：控制桥的本地 HTTP server / fetch keep-alive 会持有事件循环，
 * 必须在 finally 里 shutdownAssistantBridge() 并显式 process.exit()，
 * 否则脚本跑完会挂起不退出（曾导致 Worker 被卡死）。
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const work = mkdtempSync(join(tmpdir(), 'mir-project-memory-selftest-'))
const require = createRequire(import.meta.url)
const esbuild = join(root, 'node_modules/.bin/esbuild')

// 隔离 HOME：项目记忆 / 全局记忆都按 homedir() 落地，必须在 require bundle 之前改
const fakeHome = join(work, 'home')
mkdirSync(fakeHome, { recursive: true })
process.env.HOME = fakeHome
process.env.USERPROFILE = fakeHome

let passed = 0
let failed = 0
/** @type {null | (() => void)} 控制桥关闭钩子（供 finally 兜底清理） */
let shutdownBridge = null
function check(name, cond, detail = '') {
  if (cond) {
    passed++
    console.log(`  PASS  ${name}`)
  } else {
    failed++
    console.error(`  FAIL  ${name}${detail ? ` -> ${detail}` : ''}`)
  }
}
function throws(fn) {
  try {
    fn()
    return null
  } catch (e) {
    return e instanceof Error ? e.message : String(e)
  }
}
/* 硬超时兵兵：万一将来又出现未关闭句柄 / await 不 resolve，也绝不会挂死（旧版挂起无输出） */
const HARD_TIMEOUT_MS = 120_000
const watchdog = setTimeout(() => {
  console.error(`[project-memory:selftest] TIMEOUT after ${HARD_TIMEOUT_MS}ms（检测到挂起）`)
  shutdownBridge?.()
  process.exit(1)
}, HARD_TIMEOUT_MS)
watchdog.unref?.()
process.on('unhandledRejection', (e) => {
  console.error('[project-memory:selftest] unhandledRejection', e)
  shutdownBridge?.()
  process.exit(1)
})

function bundle(entry, outFile, extra = []) {
  execFileSync(
    esbuild,
    [entry, '--bundle', '--platform=node', '--format=cjs', `--outfile=${outFile}`, '--log-level=error', ...extra],
    { cwd: root, stdio: 'pipe' }
  )
  return require(outFile)
}

/* ------------------------------ 打包被测模块 ------------------------------ */

const pm = bundle(join(root, 'src/main/assistant/projectMemory.ts'), join(work, 'projectMemory.cjs'))
const mem = bundle(join(root, 'src/main/assistant/memory.ts'), join(work, 'memory.cjs'))
const ctx = bundle(join(root, 'src/agent/projectContext.ts'), join(work, 'projectContext.cjs'))

const expectedHome = join(fakeHome, '.mir', 'project-memory')

/* ============================== P1 key 计算 ============================== */
console.log('\n[P1] projectMemoryKey / 路径校验')
{
  const cwd = '/Users/alice/code/app'
  const h8 = createHash('sha1').update(cwd).digest('hex').slice(0, 8)
  check('P1-1 key = <basename>-<sha1(abs).slice(0,8)>', pm.projectMemoryKey(cwd) === `app-${h8}`, pm.projectMemoryKey(cwd))
  check('P1-2 尾斜杠归一后 key 不变', pm.projectMemoryKey(`${cwd}/`) === pm.projectMemoryKey(cwd))
  check('P1-3 反斜杠归一后 key 不变', pm.projectMemoryKey('/Users/alice/code/app') === pm.projectMemoryKey('/Users/alice/code/app'))

  const other = '/Users/bob/work/app'
  check(
    'P1-4 同名目录不同路径 → 不同 key（不会互相覆盖）',
    pm.projectMemoryKey(other) !== pm.projectMemoryKey(cwd)
  )
  check(
    'P1-5 非 [A-Za-z0-9._-] 字符被过滤',
    pm.projectMemoryKey('/tmp/my project!').startsWith('myproject-'),
    pm.projectMemoryKey('/tmp/my project!')
  )
  check(
    'P1-6 过滤后为空 → project 前缀',
    pm.projectMemoryKey('/tmp/中文目录').startsWith('project-'),
    pm.projectMemoryKey('/tmp/中文目录')
  )
  check('P1-7 相对路径被拒绝', Boolean(throws(() => pm.projectMemoryPath('relative/dir'))))
  check('P1-8 含 .. 段被拒绝', Boolean(throws(() => pm.projectMemoryPath('/tmp/a/../b'))))
  check('P1-9 空路径被拒绝', Boolean(throws(() => pm.projectMemoryPath(''))))
  check(
    'P1-10 文件路径位于 ~/.mir/project-memory/ 下',
    pm.projectMemoryPath(cwd) === join(expectedHome, `${pm.projectMemoryKey(cwd)}.md`),
    pm.projectMemoryPath(cwd)
  )
}

/* ============================== P2 不写进项目仓库 ============================== */
console.log('\n[P2] 存储位置：绝不写进项目目录')
{
  const projectDir = join(work, 'repo')
  mkdirSync(projectDir, { recursive: true })
  writeFileSync(join(projectDir, 'package.json'), '{"name":"demo"}', 'utf8')
  const before = readdirSync(projectDir).sort().join(',')
  pm.rememberProjectMemory(projectDir, '这个项目用 pnpm，不要用 npm install')
  const after = readdirSync(projectDir).sort().join(',')
  check('P2-1 项目目录内没有新增任何文件（含 .mir）', before === after, `${before} -> ${after}`)
  const file = pm.projectMemoryPath(projectDir)
  check('P2-2 记忆文件确实落在 ~/.mir/project-memory/', existsSync(file) && file.startsWith(expectedHome))
  check('P2-3 文件内容含写入条目', readFileSync(file, 'utf8').includes('pnpm'))
  check(
    'P2-4 路径不在项目目录内',
    !file.startsWith(projectDir)
  )
}

/* ============================== P3 预算 / 读写 / 遗忘 ============================== */
const P_BUDGET = pm.PROJECT_MEMORY_BUDGET
console.log(`\n[P3] 独立预算（默认 ${P_BUDGET.maxChars} 字 / ${P_BUDGET.maxEntries} 条 / 单条 ${P_BUDGET.maxEntryChars} 字，读默认常量）与读写遗忘`)
{
  // 默认值的显式断言（刻意保留：改默认值必须是有意识的改动）
  check(
    'P3-1 项目记忆默认额度 = 3000 字 / 25 条 / 单条 350 字',
    P_BUDGET.maxChars === 3000 && P_BUDGET.maxEntries === 25 && P_BUDGET.maxEntryChars === 350,
    JSON.stringify(P_BUDGET)
  )

  // 单条超长（> maxEntryChars）→ 拒绝
  const projA = join(work, 'budget-a')
  mkdirSync(projA, { recursive: true })
  const tooLong = '长'.repeat(P_BUDGET.maxEntryChars + 20)
  const errLong = throws(() => pm.rememberProjectMemory(projA, tooLong))
  check(`P3-2 单条超 ${P_BUDGET.maxEntryChars} 字被拒绝`, Boolean(errLong) && /超出预算/.test(errLong), String(errLong))
  check('P3-3 被拒绝时不写盘', !existsSync(pm.projectMemoryPath(projA)))

  // 超条数（> maxEntries）→ 拒绝（入口边界由默认常量推导）
  const projB = join(work, 'budget-b')
  mkdirSync(projB, { recursive: true })
  let rejectedAt = -1
  for (let i = 0; i < P_BUDGET.maxEntries + 2; i += 1) {
    try {
      pm.rememberProjectMemory(projB, `第 ${i} 条项目约定`)
    } catch {
      rejectedAt = i
      break
    }
  }
  check(`P3-4 第 ${P_BUDGET.maxEntries + 1} 条起被预算拒绝`, rejectedAt === P_BUDGET.maxEntries, `rejectedAt=${rejectedAt}`)
  const snapB = pm.readProjectMemory(projB)
  check(`P3-5 被拒后仍是 ${P_BUDGET.maxEntries} 条`, snapB.count === P_BUDGET.maxEntries, String(snapB.count))

  // 去重
  const dup = pm.rememberProjectMemory(projB, '第 0 条项目约定')
  check('P3-6 重复条目 added=false', dup.added === false && dup.count === P_BUDGET.maxEntries)

  // 总长超 maxChars → promptSlice 截断 + notice
  // 条目数取「不超过 maxEntries」且每条取「不超过 maxEntryChars」的组合，保证只触发总长超限
  const projC = join(work, 'budget-c')
  mkdirSync(projC, { recursive: true })
  const entryCount = Math.max(2, Math.min(P_BUDGET.maxEntries, 12))
  const entryLen = Math.min(P_BUDGET.maxEntryChars - 10, Math.ceil((P_BUDGET.maxChars * 1.4) / entryCount))
  const longish = '字'.repeat(entryLen)
  pm.writeProjectMemory(
    projC,
    ['# Mirai Project Memory', ...Array.from({ length: entryCount }, (_, k) => `- 条目${k}${longish}`)].join('\n')
  )
  const sliced = pm.projectMemoryPromptSlice(projC)
  check(`P3-7 超 ${P_BUDGET.maxChars} 字时 promptSlice 截断并给出 notice`, Boolean(sliced.notice) && sliced.text.length > 0, sliced.notice)
  check('P3-8 notice 指向项目记忆预算', /项目记忆/.test(sliced.notice), sliced.notice)
  check('P3-9 截断后长度不超过预算', [...sliced.text].length <= P_BUDGET.maxChars, String([...sliced.text].length))

  // write → read → forget
  const projD = join(work, 'rw')
  mkdirSync(projD, { recursive: true })
  const written = pm.writeProjectMemory(projD, '# Mirai Project Memory\n\n- 使用 pnpm\n- 测试命令 npm run selftest\n')
  check('P3-10 write 返回 count=2', written.count === 2, String(written.count))
  check('P3-11 read 读回同样内容', pm.readProjectMemory(projD).content.includes('pnpm'))
  const forgotten = pm.forgetProjectMemory(projD, 'pnpm')
  check('P3-12 forget 删除 1 条', forgotten.removed === 1 && forgotten.count === 1, JSON.stringify({ removed: forgotten.removed, count: forgotten.count }))
  check('P3-13 forget 后剩余条目仍在', pm.readProjectMemory(projD).content.includes('selftest'))
  check('P3-14 全局记忆未被项目记忆污染', !mem.readAssistantMemory().content.includes('pnpm'))
}

/* ============================== P4 注入段 ============================== */
console.log('\n[P4] buildProjectContext 注入「项目记忆」段')
{
  const projectDir = join(work, 'inject')
  mkdirSync(projectDir, { recursive: true })
  writeFileSync(join(projectDir, 'package.json'), '{"name":"inject-demo"}', 'utf8')
  const before = ctx.buildProjectContext(projectDir)
  check('P4-1 无项目记忆时不出现项目记忆段', !/项目记忆 \(Mirai project memory/.test(before))

  pm.rememberProjectMemory(projectDir, '部署前必须跑 npm run selftest')
  const after = ctx.buildProjectContext(projectDir)
  check('P4-2 写入后注入段含标题', /项目记忆 \(Mirai project memory/.test(after), after.slice(-160))
  check('P4-3 注入段含条目内容', after.includes('部署前必须跑 npm run selftest'))
  check('P4-4 注入段含记忆文件路径', after.includes(pm.projectMemoryPath(projectDir)))
  check('P4-5 原有 package.json 摘要仍在', after.includes('inject-demo'))

  // 主会话不注入（agent.ts 的 systemMessage 只在非主会话调用 buildProjectContext）
  const agentSrc = readFileSync(join(root, 'src/agent/agent.ts'), 'utf8')
  check(
    'P4-6 buildProjectContext 只在非主会话分支调用',
    /if \(isMainAssistant\) \{[\s\S]*?\} else \{[\s\S]*?buildProjectContext\(session\.cwd\)/.test(agentSrc)
  )
  check('P4-7 agent.ts 用 ASSISTANT_MEMORY_FILE 常量（不再硬编码 ~/.mir 路径）', /const memoryPath = ASSISTANT_MEMORY_FILE/.test(agentSrc) && !/join\(homedir\(\), '\.mir', 'assistant-memory\.md'\)/.test(agentSrc))
}

/* ============================== P5 IPC + 工具分发 ============================== */
console.log('\n[P5] IPC 注册 + mir_remember/mir_recall/mir_forget 的 scope 分发')
{
  const stubPath = join(work, 'stub-electron.cjs')
  writeFileSync(
    stubPath,
    `const { mkdtempSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const userData = mkdtempSync(join(tmpdir(), 'mir-pm-stub-'))
globalThis.__mirIpcChannels = []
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
  ipcMain: { handle: (ch) => { globalThis.__mirIpcChannels.push(ch) }, on: noop, removeHandler: noop },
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
`,
    'utf8'
  )

  const bridgePath = join(work, 'bridge.cjs')
  execFileSync(
    esbuild,
    [
      join(root, 'src/main/assistant/bridge.ts'),
      '--bundle',
      '--format=cjs',
      '--platform=node',
      '--target=node20',
      `--alias:electron=${stubPath}`,
      `--alias:@shared=${join(root, 'src/shared')}`,
      `--outfile=${bridgePath}`,
      '--log-level=warning'
    ],
    { cwd: root, stdio: 'pipe' }
  )
  const mod = require(bridgePath)
  shutdownBridge = () => {
    try {
      mod.shutdownAssistantBridge?.()
    } catch {
      // 已关闭或未启动，忽略
    }
  }
  mod.registerAssistantIpc()
  const channels = globalThis.__mirIpcChannels ?? []
  check('P5-1 注册 assistant:project-memory-get', channels.includes('assistant:project-memory-get'))
  check('P5-2 注册 assistant:project-memory-save', channels.includes('assistant:project-memory-save'))
  check('P5-3 注册 assistant:project-memory-open-file', channels.includes('assistant:project-memory-open-file'))
  check('P5-4 全局记忆 IPC 仍注册', channels.includes('assistant:memory-get') && channels.includes('assistant:memory-save'))

  const preloadSrc = readFileSync(join(root, 'src/preload/index.ts'), 'utf8')
  check(
    'P5-5 preload 暴露 3 个 projectMemory 方法',
    /assistantProjectMemoryGet/.test(preloadSrc) &&
      /assistantProjectMemorySave/.test(preloadSrc) &&
      /assistantProjectMemoryOpenFile/.test(preloadSrc)
  )

  await mod.ensureAssistantBridge()
  const server = await mod.getMirControlMcpServer('assistant-main')
  const env = Object.fromEntries(server.env.map((e) => [e.name, e.value]))
  const base = env.MIR_CONTROL_URL
  const token = env.MIR_CONTROL_TOKEN
  const getTools = async (role) =>
    (await (await fetch(`${base}/tools`, { headers: { 'x-mir-token': token, 'x-mir-role': role } })).json()).data
  const callTool = async (name, args, role = 'worker') =>
    (
      await (
        await fetch(`${base}/call`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-mir-token': token, 'x-mir-role': role },
          body: JSON.stringify({ name, arguments: args })
        })
      ).json()
    ).data

  const tools = await getTools('worker')
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]))
  check('P5-6 mir_remember schema 增加 scope 枚举', /"enum":\s*\[\s*"global",\s*"project"\s*\]/.test(JSON.stringify(byName.mir_remember.inputSchema)))
  check('P5-7 mir_remember schema 增加 projectPath', Boolean(byName.mir_remember.inputSchema.properties.projectPath))
  check('P5-8 mir_recall schema 增加 scope/projectPath', Boolean(byName.mir_recall.inputSchema.properties.scope) && Boolean(byName.mir_recall.inputSchema.properties.projectPath))
  check('P5-9 mir_forget schema 增加 scope/projectPath', Boolean(byName.mir_forget.inputSchema.properties.scope) && Boolean(byName.mir_forget.inputSchema.properties.projectPath))
  check(
    'P5-10 工具数不增（仍未出现 mir_project_remember 等新工具）',
    !tools.some((t) => /project_memory|project_remember/.test(t.name))
  )

  const projTool = join(work, 'tool-project')
  mkdirSync(projTool, { recursive: true })
  const r1 = await callTool('mir_remember', { note: '项目级偏好：这个仓库用 vitest', scope: 'project', projectPath: projTool })
  check('P5-11 mir_remember scope=project 写入项目记忆', !r1.isError && /项目记忆/.test(r1.text), r1.text.slice(0, 160))
  check('P5-12 确实落到项目记忆文件', pm.readProjectMemory(projTool).content.includes('vitest'))
  check('P5-13 没有写进全局记忆', !mem.readAssistantMemory().content.includes('vitest'))

  const r2 = await callTool('mir_recall', { scope: 'project', projectPath: projTool })
  check('P5-14 mir_recall scope=project 读到项目记忆', !r2.isError && r2.text.includes('vitest'), r2.text.slice(0, 160))

  const r3 = await callTool('mir_recall', {})
  check('P5-15 mir_recall 默认仍读全局记忆', !r3.isError && /暂无长期记忆|content/.test(r3.text), r3.text.slice(0, 120))

  const r4 = await callTool('mir_remember', { note: '全局偏好：中文回复' })
  check('P5-16 mir_remember 默认写全局记忆', !r4.isError && mem.readAssistantMemory().content.includes('中文回复'), r4.text.slice(0, 120))

  const r5 = await callTool('mir_forget', { query: 'vitest', scope: 'project', projectPath: projTool })
  check('P5-17 mir_forget scope=project 删除项目记忆', !r5.isError && /已删除 1 条项目记忆/.test(r5.text), r5.text.slice(0, 160))
  check('P5-18 全局记忆里的「中文回复」未被误删', mem.readAssistantMemory().content.includes('中文回复'))

  const r6 = await callTool('mir_recall', { scope: 'project' })
  check(
    'P5-19 scope=project 缺 projectPath 且无渲染进程时给出可读错误（不崩）',
    r6.isError === true && /projectPath/.test(r6.text),
    r6.text.slice(0, 160)
  )

  const r7 = await callTool('mir_remember', { note: 'x', scope: 'project', projectPath: '/tmp/a/../b' })
  check('P5-20 非法 projectPath（含 ..）被拒绝', r7.isError === true, r7.text.slice(0, 160))

  // scope 严格校验：只接受 global|project，其它值直接报错（不静默降级成 global）
  for (const [label, args] of [
    ['mir_recall', { scope: 'projects' }],
    ['mir_remember', { note: '不应被写入', scope: 'PROJECT' }],
    ['mir_forget', { query: 'x', scope: 123 }]
  ]) {
    const bad = await callTool(label, args)
    check(
      `P5-21 ${label} 非法 scope 返回 isError（不静默落 global）`,
      bad.isError === true && /scope/.test(bad.text),
      bad.text.slice(0, 160)
    )
  }
  check('P5-22 非法 scope 的 mir_remember 没有污染全局记忆', !mem.readAssistantMemory().content.includes('不应被写入'))
  const okGlobal = await callTool('mir_recall', { scope: 'global' })
  check('P5-23 显式 scope="global" 仍正常读全局记忆', !okGlobal.isError, okGlobal.text.slice(0, 120))
}

/* ============================== P6 UI 结构 + 行为守卫 ============================== */
console.log('\n[P6] 工作区 Agent 会话页顶栏工具栏 / 会话侧栏 / 入口迁移 / i18n')
{
  const read = (rel) => readFileSync(join(root, rel), 'utf8')
  /** 去掉 // 与 /* *\/ 注释（源码守卫只看真代码，不看注释） */
  const code = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

  /* --- 6.1 工具栏组件：五个按钮 + 右端 Agent 名/状态 --- */
  const toolbarSrc = read('src/renderer/src/components/acp/WorkspaceChatToolbar.vue')
  check(
    'P6-1 工具栏含「会话 (N)」按钮',
    /acp\.workspaceToolbar\.sessions'[\s\S]{0,60}sessionCount\s*\}\}\)/.test(toolbarSrc),
    '未匹配到「会话 (N)」按钮'
  )
  check(
    'P6-2 工具栏含「＋ 新会话」「打开目录·项目名」「记忆 (N)」「预览」四个按钮',
    /workspaceToolbar\.newSession/.test(toolbarSrc) &&
      /workspaceToolbar\.openDir/.test(toolbarSrc) &&
      /\{\{\s*projectName\s*\}\}/.test(toolbarSrc) &&
      /workspaceToolbar\.memory/.test(toolbarSrc) &&
      /mirPreview\.toolbarBtn/.test(toolbarSrc) &&
      /mirPreviewStore\.open/.test(toolbarSrc)
  )
  check(
    'P6-3 工具栏右端显示 ● Agent 名 + 状态',
    /ws-toolbar-right/.test(toolbarSrc) &&
      /ws-agent-dot/.test(toolbarSrc) &&
      /\{\{\s*agentName\s*\}\}/.test(toolbarSrc) &&
      /\{\{\s*statusLabel\s*\}\}/.test(toolbarSrc)
  )
  check(
    'P6-4 工具栏内置项目记忆弹窗（MemoryEditorModal，可查看/编辑）',
    /import MemoryEditorModal from/.test(toolbarSrc) &&
      /<MemoryEditorModal/.test(toolbarSrc) &&
      /@save="saveMemory"/.test(toolbarSrc) &&
      /assistantProjectMemorySave/.test(toolbarSrc)
  )

  /* --- 6.2 Mirai 内嵌实例不出现工具栏（行为 + 源码） --- */
  const pick = bundle(join(root, 'src/renderer/src/utils/sessionPick.ts'), join(work, 'sessionPick.cjs'))
  check(
    'P6-5 shouldShowWorkspaceToolbar：普通项目 true',
    pick.shouldShowWorkspaceToolbar(false, 'proj-1', '__remote__') === true
  )
  check(
    'P6-6 shouldShowWorkspaceToolbar：Mirai 内嵌（hideHeaderActions）false',
    pick.shouldShowWorkspaceToolbar(true, 'proj-1', '__remote__') === false
  )
  check(
    'P6-7 shouldShowWorkspaceToolbar：__remote__ 项目 false',
    pick.shouldShowWorkspaceToolbar(false, '__remote__', '__remote__') === false
  )
  const chatTabSrc = read('src/renderer/src/components/center/AcpChatTab.vue')
  check(
    'P6-8 AcpChatTab 用 shouldShowWorkspaceToolbar 守卫工具栏',
    /shouldShowWorkspaceToolbar\(Boolean\(props\.hideHeaderActions\), props\.tab\.projectId, REMOTE_PROJECT_ID\)/.test(
      chatTabSrc
    ) && /v-if="showWorkspaceToolbar"/.test(chatTabSrc)
  )
  const remotePanelSrc = read('src/renderer/src/components/center/RemotePanel.vue')
  check(
    'P6-9 Mirai 页内嵌 AcpChatTab 带 hide-header-actions',
    /<AcpChatTab[\s\S]{0,200}hide-header-actions/.test(remotePanelSrc)
  )

  /* --- 6.3 会话侧栏：列表复用 AcpSessionList + 三分支点选 --- */
  check(
    'P6-10 顶栏「会话 (N)」改为开合左侧会话侧栏（不再有 .ws-popover / togglePopover）',
    /useWorkspaceSessionSidebar/.test(toolbarSrc) &&
      /wsSidebar\.toggle\(\)/.test(toolbarSrc) &&
      /:class="\{ 'mir-tool-btn--primary': wsSidebar\.state\.open \}"/.test(toolbarSrc) &&
      /sidebarHideTitle/.test(toolbarSrc) &&
      /sidebarShowTitle/.test(toolbarSrc) &&
      !/ws-popover/.test(toolbarSrc) &&
      !/togglePopover/.test(toolbarSrc) &&
      !/popoverOpen/.test(toolbarSrc) &&
      !/<AcpSessionList/.test(toolbarSrc) &&
      !/pick-session/.test(toolbarSrc)
  )
  const listSrc = read('src/renderer/src/components/acp/AcpSessionList.vue')
  check(
    'P6-11 AcpSessionList 支持切换全部/当前项目 与 搜索（无 Mirai 档）',
    /historyFilter\.all/.test(listSrc) &&
      /historyFilter\.project/.test(listSrc) &&
      /acpStore\.searchChats\(/.test(listSrc) &&
      /acpStore\.historyForScope\(/.test(listSrc)
  )
  const tabA = { projectId: 'p1', tabId: 't1' }
  const tabB = { projectId: 'p2', tabId: 't2' }
  check(
    'P6-12 点选分支①：已有 tab → 切过去（同项目优先）',
    JSON.stringify(pick.decideSessionPick({ openTabs: [tabB, tabA], currentProjectId: 'p1', hasSession: true })) ===
      JSON.stringify({ kind: 'activate', projectId: 'p1', tabId: 't1' })
  )
  check(
    'P6-13 点选分支①：跨项目已有 tab → 也切过去（取第一个）',
    JSON.stringify(pick.decideSessionPick({ openTabs: [tabB], currentProjectId: 'p1', hasSession: true })) ===
      JSON.stringify({ kind: 'activate', projectId: 'p2', tabId: 't2' })
  )
  check(
    'P6-14 点选分支②：当前 tab 空会话 → 就地恢复',
    JSON.stringify(pick.decideSessionPick({ openTabs: [], currentProjectId: 'p1', hasSession: false })) ===
      JSON.stringify({ kind: 'restore-here' })
  )
  check(
    'P6-15 点选分支③：当前 tab 已有会话 + reuseCurrentTab 缺省/false → 新开 tab（守卫退回 / 逃生舱通道）',
    JSON.stringify(pick.decideSessionPick({ openTabs: [], currentProjectId: 'p1', hasSession: true })) ===
      JSON.stringify({ kind: 'open-new-tab' })
  )
  check(
    "P6-15b 点选分支③'：当前 tab 已有会话 + reuseCurrentTab:true → rebind-here（就地改绑，所有项目除 __remote__）",
    JSON.stringify(
      pick.decideSessionPick({ openTabs: [], currentProjectId: 'p1', hasSession: true, reuseCurrentTab: true })
    ) === JSON.stringify({ kind: 'rebind-here' })
  )
  check(
    'P6-16 AcpChatTab 三分支均已接线（activate / restore-here / rebind-here + open-new-tab 回退）',
    /decideSessionPick\(\{/.test(chatTabSrc) &&
      /action\.kind === 'activate'/.test(chatTabSrc) &&
      /action\.kind === 'restore-here'/.test(chatTabSrc) &&
      /tabStore\.setActiveTab\(action\.projectId, action\.tabId\)/.test(chatTabSrc) &&
      /tabStore\s*\n?\s*\.updateTab\(props\.tab\.projectId, props\.tab\.id, \{\s*\n?\s*acpSessionId: entry\.sessionId/.test(chatTabSrc)
  )

  /* --- 6.4 入口迁移：右栏 acp-agents 撤销 / layout 回落 / 左栏右键导航 + 置开侧栏 --- */
  const builtinSrc = read('src/renderer/src/plugins/builtin.ts')
  check(
    'P6-17 builtin.ts 不再注册 acp-agents 右栏面板',
    !/id:\s*'acp-agents'/.test(builtinSrc) && !/AcpAgentsPanel/.test(builtinSrc)
  )
  const layoutSrc = read('src/renderer/src/stores/layout.ts')
  check(
    "P6-18 layout.ts 把老 'acp-agents' 持久化值回落 files",
    /l\.rightActivePanel === 'acp-agents' \? 'files' : l\.rightActivePanel/.test(layoutSrc)
  )
  const leftPaneSrc = read('src/renderer/src/components/left/LeftPane.vue')
  check(
    'P6-19 左栏「历史会话」入口与侧栏导航已删除（不再改 rightActivePanel / 不再用全局浮层）',
    !/wsSessionSidebar\.openFor\(/.test(leftPaneSrc) &&
      !/useWorkspaceSessionSidebar/.test(leftPaneSrc) &&
      !/useSessionHistoryPopover/.test(leftPaneSrc) &&
      !/sessionHistoryPopover/.test(leftPaneSrc) &&
      !/rightActivePanel\s*=\s*'acp-agents'/.test(code(leftPaneSrc)) &&
      !/useLayoutStore\(\)/.test(code(leftPaneSrc))
  )
  const appSrc = read('src/renderer/src/App.vue')
  check(
    'P6-20 App.vue 不再挂载全局会话浮层（侧栏由 AcpChatTab 自己渲染）',
    !/<AcpSessionHistoryOverlay/.test(appSrc) &&
      !/import AcpSessionHistoryOverlay from/.test(appSrc) &&
      !/useSessionHistoryPopover/.test(appSrc)
  )

  /* --- 6.5 i18n / 样式 / 文档 --- */
  const zh = JSON.parse(read('src/renderer/src/i18n/locales/zh-CN.json'))
  const en = JSON.parse(read('src/renderer/src/i18n/locales/en.json'))
  const keys = [
    'acp.workspaceToolbar.sessions',
    'acp.workspaceToolbar.sessionsTitle',
    'acp.workspaceToolbar.sidebarShowTitle',
    'acp.workspaceToolbar.sidebarHideTitle',
    'acp.workspaceToolbar.newSession',
    'acp.workspaceToolbar.openDir',
    'acp.workspaceToolbar.memory',
    'acp.projectMemory.projectTitle',
    'acp.projectMemory.projectHint',
    'acp.projectMemory.saved',
    'acp.sessionPopover.archive'
  ]
  const missing = keys.filter((k) => {
    const dig = (o) => k.split('.').reduce((a, p) => (a && a[p] !== undefined ? a[p] : undefined), o)
    return dig(zh) === undefined || dig(en) === undefined
  })
  check('P6-21 新增 i18n key 在 zh-CN / en 两边齐平', missing.length === 0, missing.join(', '))

  const cssSrc = read('src/renderer/src/assets/main.css')
  check(
    'P6-22 main.css 提供全局 .mir-tool-btn 样式（Mirai 顶栏与工作区顶栏共用）',
    /\.mir-tool-btn \{/.test(cssSrc) && /\.mir-tool-btn--primary \{/.test(cssSrc)
  )

  const docsSrc = read('docs/acp-client.md')
  check(
    'P6-23 docs/acp-client.md 记录顶栏工具栏 / 会话侧栏 / 项目记忆',
    /WorkspaceChatToolbar/.test(docsSrc) &&
      /AcpSessionList/.test(docsSrc) &&
      /useWorkspaceSessionSidebar/.test(docsSrc) &&
      !/AcpSessionHistoryOverlay|useSessionHistoryPopover/.test(docsSrc) &&
      /project-memory/.test(docsSrc)
  )

  /* --- 6.6 验收补丁：虚拟项目跳过项目记忆 / 标题常量 / 计数刷新 / 未使用 prop --- */
  check(
    'P6-24 虚拟项目（mir-workspace）不启用项目记忆（path=home 不得当成项目目录）',
    pick.shouldShowProjectMemory({ path: '/Users/alice', virtual: 'mir-workspace' }, '/Users/alice') === false &&
      pick.shouldShowProjectMemory({ path: '/Users/alice/code/app' }, '/Users/alice/code/app') === true &&
      pick.shouldShowProjectMemory(null, '') === false
  )
  check(
    'P6-25 工具栏记忆按钮按 showProjectMemory 隐藏，且读写入口都有同一个守卫',
    /const showProjectMemory = computed\(\(\) => shouldShowProjectMemory\(project\.value, projectPath\.value\)\)/.test(
      toolbarSrc
    ) &&
      /v-if="showProjectMemory"/.test(toolbarSrc) &&
      (toolbarSrc.match(/if \(!showProjectMemory\.value\)/g) ?? []).length >= 4
  )
  check(
    'P6-26 虚拟项目注释与实现一致（不再声称 path 是 ~/.mir/workspaces）',
    !/~\/\.mir\/workspaces/.test(toolbarSrc) && /path 是用户 home|path 是 home/.test(toolbarSrc)
  )

  const sharedPm = bundle(join(root, 'src/shared/projectMemory.ts'), join(work, 'sharedProjectMemory.cjs'))
  check(
    'P6-27 共享标题常量：PROJECT_MEMORY_DOC_HEADER = "# Mirai Project Memory\\n\\n"',
    sharedPm.PROJECT_MEMORY_DOC_HEADER === '# Mirai Project Memory\n\n',
    JSON.stringify(sharedPm.PROJECT_MEMORY_DOC_HEADER)
  )
  const freshDir = join(work, 'header-check')
  mkdirSync(freshDir, { recursive: true })
  pm.ensureProjectMemoryFile(freshDir)
  check(
    'P6-28 主进程写出的项目记忆首行与共享常量一致',
    readFileSync(pm.projectMemoryPath(freshDir), 'utf8').startsWith('# Mirai Project Memory\n')
  )
  check(
    'P6-29 工具栏把项目记忆标题传给弹窗（不再用全局 # Mirai Memory）',
    /import \{ PROJECT_MEMORY_DOC_HEADER \} from '@shared\/projectMemory'/.test(toolbarSrc) &&
      /:header="PROJECT_MEMORY_DOC_HEADER"/.test(toolbarSrc) &&
      /memoryDraft\.value = snap\.content \|\| PROJECT_MEMORY_DOC_HEADER/.test(toolbarSrc)
  )

  const modalSrc = read('src/renderer/src/components/center/MemoryEditorModal.vue')
  check(
    'P6-30 MemoryEditorModal 快速追加用 header prop（空草稿时），不再硬编码 # Mirai Memory',
    /header\?: string/.test(modalSrc) &&
      /const docHeader = computed\(\(\) => props\.header \|\| '# Mirai Memory\\n\\n'\)/.test(modalSrc) &&
      /const header = props\.draft\.trim\(\) \? '' : docHeader\.value/.test(modalSrc) &&
      !/props\.draft\.trim\(\) \? '' : '# Mirai Memory/.test(modalSrc)
  )
  check(
    'P6-31 MemoryEditorModal 注释不再提到不存在的 count prop',
    !/props（open \/ path \/ draft \/ count/.test(modalSrc) && /props（open \/ title \/ path \/ draft/.test(modalSrc)
  )
  check(
    'P6-32 记忆 (N) 计数实时刷新：prompt-end（busy true→false）+ 窗口 focus + 保存后',
    /watch\(\s*\n\s*\(\) => props\.busy,[\s\S]{0,200}before && !now\) void refreshMemoryCount\(\)/.test(toolbarSrc) &&
      /window\.addEventListener\('focus', onWindowFocus\)/.test(toolbarSrc) &&
      /memoryCount\.value = snap\.count/.test(toolbarSrc)
  )
  check(
    'P6-33 AcpSessionList 不再声明未使用的 projectId prop（工具栏与侧栏调用同步清理）',
    !/projectId\?: string/.test(listSrc) && !/:project-id=/.test(toolbarSrc)
  )

  /* --- 6.7 工作区会话侧栏（v0.3.133：顶栏「会话 (N)」不再下拉，改为左侧栏） --- */
  const sidebarComposablePath = 'src/renderer/src/composables/useWorkspaceSessionSidebar.ts'
  const sidebarComposableSrc = read(sidebarComposablePath)
  check(
    'P6-34 AcpChatTab 渲染会话侧栏（受 showWorkspaceToolbar 守卫）且聊天列有 min-width:0',
    /<aside\s+v-if="showWorkspaceToolbar && wsSidebar\.state\.open"\s+class="ws-session-sidebar mir-session-sidebar"/.test(
      chatTabSrc
    ) &&
      /<AcpSessionList[\s\S]{0,260}:project-path="toolbarProjectPath"/.test(chatTabSrc) &&
      /:scope-default="wsSidebarScopeDefault"/.test(chatTabSrc) &&
      /@pick="onSidebarPick"/.test(chatTabSrc) &&
      /\.acp-chat-main\s*\{[^}]*min-width:\s*0/.test(chatTabSrc) &&
      /\.acp-chat-body\s*\{[^}]*flex-direction:\s*row/.test(chatTabSrc)
  )
  check(
    'P6-35 AcpChatTab 侧栏分栏条走 startDragShield + 宽度 clamp 200–480 + doPersist 落盘',
    /ws-sidebar-splitter mir-session-splitter/.test(chatTabSrc) &&
      /startDragShield\(\{ cursor: 'col-resize', onEnd: stopWsSidebarResize \}\)/.test(chatTabSrc) &&
      /Math\.max\(200, Math\.min\(480, Math\.round\(wsSidebarResizeStartWidth \+ delta\)\)\)/.test(chatTabSrc) &&
      /void layout\.doPersist\(\)/.test(chatTabSrc) &&
      /layout\.workspaceSessionSidebarWidth \+ 'px'/.test(chatTabSrc)
  )
  check(
    'P6-36 侧栏点选复用 decideSessionPick 三分支（onSidebarPick 接线，含 ⌘⌃⌥ 点击逃生舱参数）',
    /async function onSidebarPick\(entry: AcpHistoryEntry, ev\?: MouseEvent\)/.test(chatTabSrc) &&
      /decideSessionPick\(\{/.test(chatTabSrc) &&
      /action\.kind === 'restore-here'/.test(chatTabSrc) &&
      !/onToolbarPickSession/.test(chatTabSrc)
  )
  // 行为自测：模块级单例的默认值 / toggle 落盘 / openFor 递增 requestId
  const sidebarStorageKey = 'mir:workspace-session-sidebar-open'
  const makeFakeStorage = (initial) => {
    const map = new Map(Object.entries(initial ?? {}))
    const storage = {
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => {
        map.set(k, String(v))
      },
      removeItem: (k) => {
        map.delete(k)
      }
    }
    return storage
  }
  globalThis.localStorage = makeFakeStorage()
  const wsSidebarMod = bundle(join(root, sidebarComposablePath), join(work, 'wsSidebarOpen.cjs'))
  const wsSidebar = wsSidebarMod.useWorkspaceSessionSidebar()
  check(
    'P6-37 侧栏默认展开 + localStorage key 与 Mirai 侧栏区分（mir:workspace-session-sidebar-open）',
    wsSidebar.state.open === true &&
      wsSidebarMod.WORKSPACE_SESSION_SIDEBAR_STORAGE_KEY === sidebarStorageKey &&
      /localStorage\.getItem\(WORKSPACE_SESSION_SIDEBAR_STORAGE_KEY\) !== 'false'/.test(sidebarComposableSrc)
  )
  wsSidebar.toggle()
  const afterToggleOff = globalThis.localStorage.getItem(sidebarStorageKey)
  wsSidebar.toggle()
  const afterToggleOn = globalThis.localStorage.getItem(sidebarStorageKey)
  wsSidebar.setOpen(false)
  wsSidebar.openFor({ scope: 'all', projectPath: '' })
  const firstOpenFor = { ...wsSidebar.state }
  wsSidebar.openFor({ scope: 'project', projectPath: '/tmp/demo' })
  const secondOpenFor = { ...wsSidebar.state }
  check(
    'P6-38 toggle 取反并落盘 localStorage（false/true），openFor 置开 + 记 scope/projectPath + 递增 requestId',
    afterToggleOff === 'false' &&
      afterToggleOn === 'true' &&
      firstOpenFor.open === true &&
      firstOpenFor.scope === 'all' &&
      firstOpenFor.projectPath === '' &&
      firstOpenFor.requestId === 1 &&
      secondOpenFor.scope === 'project' &&
      secondOpenFor.projectPath === '/tmp/demo' &&
      secondOpenFor.requestId === 2 &&
      globalThis.localStorage.getItem(sidebarStorageKey) === 'true'
  )
  globalThis.localStorage = makeFakeStorage({ [sidebarStorageKey]: 'false' })
  const wsSidebarClosedMod = bundle(join(root, sidebarComposablePath), join(work, 'wsSidebarClosed.cjs'))
  check(
    'P6-39 只有显式存过 \'false\' 时侧栏默认收起（与 Mirai 侧栏一致）',
    wsSidebarClosedMod.useWorkspaceSessionSidebar().state.open === false
  )
  check(
    'P6-40 layoutStore 新增 workspaceSessionSidebarWidth（默认 268 / clamp 200–480 / doPersist 落盘）',
    /const workspaceSessionSidebarWidth = ref\(268\)/.test(layoutSrc) &&
      /if \(typeof l\.workspaceSessionSidebarWidth === 'number' && Number\.isFinite\(l\.workspaceSessionSidebarWidth\)\) \{\s*\n\s*workspaceSessionSidebarWidth\.value = Math\.max\(200, Math\.min\(480, Math\.round\(l\.workspaceSessionSidebarWidth\)\)\)/.test(
        layoutSrc
      ) &&
      /workspaceSessionSidebarWidth: workspaceSessionSidebarWidth\.value,/.test(layoutSrc) &&
      /leftWidth, rightWidth, remoteSidebarWidth, workspaceSessionSidebarWidth,/.test(layoutSrc)
  )
  check(
    'P6-41 左栏「历史会话（N）」「AI Agent 命令」菜单项与死代码已删除（弹窗文件不存在，其它菜单项保留）',
    !existsSync(join(root, 'src/renderer/src/components/left/AgentCommandsModal.vue')) &&
      !/AgentCommandsModal/.test(leftPaneSrc) &&
      !/agentCommands/.test(leftPaneSrc) &&
      !/sessionHistoryWithCount/.test(leftPaneSrc) &&
      !/openHistoryPanel/.test(leftPaneSrc) &&
      !/function resolveProjectIdByPath/.test(leftPaneSrc) &&
      !/wsSessionSidebar/.test(leftPaneSrc) &&
      !/useWorkspaceSessionSidebar/.test(leftPaneSrc) &&
      !/agentProject/.test(leftPaneSrc) &&
      /leftPane\.newAgentSession/.test(leftPaneSrc) &&
      /contextMenu\.markAllAsRead/.test(leftPaneSrc) &&
      /t\('common\.rename'\)/.test(leftPaneSrc) &&
      /contextMenu\.removeFromList/.test(leftPaneSrc) &&
      /startAgentForProject\(/.test(leftPaneSrc)
  )
  check(
    'P6-42 AcpSessionHistoryOverlay / useSessionHistoryPopover 已删除且全仓无残留引用',
    !existsSync(join(root, 'src/renderer/src/components/acp/AcpSessionHistoryOverlay.vue')) &&
      !existsSync(join(root, 'src/renderer/src/composables/useSessionHistoryPopover.ts')) &&
      !/AcpSessionHistoryOverlay|useSessionHistoryPopover/.test(appSrc) &&
      !/AcpSessionHistoryOverlay|useSessionHistoryPopover/.test(leftPaneSrc) &&
      !/AcpSessionHistoryOverlay|useSessionHistoryPopover/.test(toolbarSrc) &&
      !/AcpSessionHistoryOverlay|useSessionHistoryPopover/.test(docsSrc) &&
      !/AcpSessionHistoryOverlay|useSessionHistoryPopover/.test(read('src/renderer/src/plugins/builtin.ts')) &&
      !/AcpSessionHistoryOverlay|useSessionHistoryPopover/.test(listSrc)
  )
  check(
    'P6-43 main.css 提供共用会话侧栏 / 分栏条骨架（.mir-session-sidebar / .mir-session-splitter）',
    /\.mir-session-sidebar \{[^}]*border-right: 1px solid var\(--border-subtle\)[^}]*background: var\(--bg-secondary\)/.test(
      cssSrc
    ) &&
      /\.mir-session-splitter \{[^}]*width: 6px[^}]*margin-left: -3px/.test(cssSrc) &&
      /\.mir-session-splitter::after \{/.test(cssSrc) &&
      /\.mir-session-splitter\.dragging::after \{/.test(cssSrc) &&
      /class="session-sidebar mir-session-sidebar"/.test(remotePanelSrc) &&
      /class="sidebar-splitter mir-session-splitter"/.test(remotePanelSrc)
  )

  /* --- 6.8 删除会话筛选的「Mirai」档（assistant scope） --- */
  const dig = (o, k) => k.split('.').reduce((a, p) => (a && a[p] !== undefined ? a[p] : undefined), o)
  check(
    'P6-44 i18n 已删除 acp.historyFilter.assistant（zh-CN / en 两边都不再存在，all / project 仍在）',
    dig(zh, 'acp.historyFilter.assistant') === undefined &&
      dig(en, 'acp.historyFilter.assistant') === undefined &&
      dig(zh, 'acp.historyFilter.all') !== undefined &&
      dig(zh, 'acp.historyFilter.project') !== undefined &&
      dig(en, 'acp.historyFilter.all') !== undefined &&
      dig(en, 'acp.historyFilter.project') !== undefined &&
      !/historyFilter\.assistant/.test(listSrc)
  )
  const scopeOptionsBlock = (listSrc.match(/const scopeOptions[\s\S]*?\n\]\)/) ?? [''])[0]
  check(
    "P6-45 AcpSessionList 的 scopeOptions 只剩两项（all / project），ScopeMode 收窄为 'all' | 'project'",
    (scopeOptionsBlock.match(/mode: '/g) ?? []).length === 2 &&
      /mode: 'all'/.test(scopeOptionsBlock) &&
      /mode: 'project'/.test(scopeOptionsBlock) &&
      !/mode: 'assistant'/.test(scopeOptionsBlock) &&
      /type ScopeMode = 'all' \| 'project'\n/.test(listSrc) &&
      !/type ScopeMode = 'all' \| 'project' \| 'assistant'/.test(listSrc)
  )
  // 全仓扫描：任何源码文件都不得再把 'assistant' 当 scope 值 / 不得引用已删的 historyFilter.assistant
  const srcFiles = []
  ;(function walk(dir) {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, ent.name)
      if (ent.isDirectory()) walk(full)
      else if (/\.(ts|vue|mjs|js)$/.test(ent.name)) srcFiles.push(full)
    }
  })(join(root, 'src'))
  const scopeLeaks = srcFiles.filter((f) => {
    const src = readFileSync(f, 'utf8')
    return (
      /historyFilter\.assistant/.test(src) ||
      /'all' \| 'project' \| 'assistant'/.test(src) ||
      /mode === 'assistant'/.test(src) ||
      /mode: 'assistant'/.test(src) ||
      /scope:\s*'assistant'/.test(src) ||
      /openHistoryPanel\('assistant'\)/.test(src) ||
      /historyScope/.test(src)
    )
  })
  check(
    "P6-46 全仓源码不再出现作为 scope 值的 'assistant'（及已删的 historyScope / historyFilter.assistant）",
    scopeLeaks.length === 0,
    scopeLeaks.map((f) => f.slice(root.length + 1)).join(', ')
  )
  const acpStoreSrc = read('src/renderer/src/stores/acp.ts')
  check(
    'P6-47 收窄后无死代码：historyScope / setHistoryScope / scopedHistory 已清除，AcpAgentsPanel 不再读 historyScope.mode',
    /type HistoryScopeMode = 'all' \| 'project'\n/.test(acpStoreSrc) &&
      !/const historyScope = ref/.test(acpStoreSrc) &&
      !/function setHistoryScope/.test(acpStoreSrc) &&
      !/const scopedHistory = computed/.test(acpStoreSrc) &&
      /if \(mode === 'project'\)/.test(acpStoreSrc) &&
      /WorkspaceSessionSidebarScope = 'all' \| 'project'\n/.test(sidebarComposableSrc) &&
      /scope-default="all"/.test(read('src/renderer/src/components/right/AcpAgentsPanel.vue'))
  )
  check(
    'P6-48 保留 Mirai 专属口径（不能误删）：isGlobalAssistantWorkspace / isAssistantGlobalSession + role / origin 判定',
    /function isGlobalAssistantWorkspace\(cwd: string \| undefined\): boolean/.test(acpStoreSrc) &&
      /function isAssistantGlobalSession\(s: \{ role\?: string; cwd\?: string \}\): boolean/.test(acpStoreSrc) &&
      /if \(s\.role === 'assistant-main'\) return true/.test(acpStoreSrc) &&
      /s\.role === 'assistant-branch'/.test(acpStoreSrc) &&
      /history\.value\.filter\(\(h\) => !isAssistantGlobalSession\(h\)\)/.test(acpStoreSrc) &&
      /if \(isAssistantGlobalSession\(entry\)\) return false/.test(acpStoreSrc) &&
      acpStoreSrc.includes('historyCountForMirai')
  )
  check(
    'P6-49 左栏右键菜单不再有「历史会话（N）」与「AI Agent 命令」（项目行 / Mirai 行皆无），Mirai 入口行本身仍在',
    (leftPaneSrc.match(/sessionHistoryWithCount/g) ?? []).length === 0 &&
      (leftPaneSrc.match(/agentCommands/g) ?? []).length === 0 &&
      /function showMiraiMenu\(e: MouseEvent\)/.test(leftPaneSrc) &&
      !/function showMiraiMenu[\s\S]{0,500}(sessionHistoryWithCount|agentCommands)/.test(leftPaneSrc) &&
      !/acpStore\.historyCountForProject\(/.test(leftPaneSrc) &&
      !/historyCountForMirai\(\)/.test(leftPaneSrc) &&
      /leftPane\.mirWorkspace/.test(leftPaneSrc) &&
      /openRemoteSession\(\)/.test(leftPaneSrc) &&
      /acpUnreadStore\.totalForMirai\(\)/.test(leftPaneSrc)
  )
  check(
    'P6-50 docs 同步：不再宣传「全部 / 当前项目 / Mirai」三档（已改为两档）+ 15.10 / 15.11 / 15.14 记录删除与复用口径',
    !/可切「全部 \/ 当前项目 \/ Mirai」/.test(docsSrc) &&
      !/范围芯片（全部 \/ 当前项目 \/ Mirai）/.test(docsSrc) &&
      /可切「全部 \/ 当前项目」/.test(docsSrc) &&
      /范围芯片（全部 \/ 当前项目）/.test(docsSrc) &&
      /### 15\.10 删除会话筛选的「Mirai」档/.test(docsSrc) &&
      /### 15\.11 左栏菜单精简 \+ Mir 工作区复用 Agent 标签/.test(docsSrc) &&
      /### 15\.14 切换已有会话复用当前 agent 标签/.test(docsSrc) &&
      !/openHistoryPanel/.test(docsSrc) &&
      /左栏项目行右键「历史会话（N）」入口已于 v0\.3\.135 删除/.test(docsSrc) &&
      /新建也新开标签（v0\.3\.135 的复用已回退，见 15\.14）/.test(docsSrc) &&
      !/scope: mode, projectPath/.test(docsSrc)
  )

  /* --- 6.9 左栏菜单精简残留守卫 + Mir 工作区复用 Agent 标签 --- */
  const projectsSrc = read('src/renderer/src/stores/projects.ts')
  const terminalTabSrc = read('src/renderer/src/components/center/TerminalTab.vue')
  check(
    'P6-51 左栏菜单删项同步清理：弹窗文件不存在 / projects store 无命令字段与 action / TerminalTab 无启动事件 / i18n 两语言 key 均为 undefined',
    !existsSync(join(root, 'src/renderer/src/components/left/AgentCommandsModal.vue')) &&
      !/agentCommands|AgentCommand\b|updateProjectAgentCommands/.test(projectsSrc) &&
      !/agent-launch|_agentHandler_/.test(terminalTabSrc) &&
      dig(zh, 'leftPane.sessionHistoryWithCount') === undefined &&
      dig(en, 'leftPane.sessionHistoryWithCount') === undefined &&
      dig(zh, 'leftPane.agentCommands') === undefined &&
      dig(en, 'leftPane.agentCommands') === undefined &&
      dig(zh, 'agentCommands.title') === undefined &&
      dig(en, 'agentCommands.title') === undefined
  )
  check(
    'P6-52 新建一律新开标签：createSession 不再复用已有标签（reuseMirWorkspaceChatTab / reuseTab 已删除），改走 openChatTab',
    !/reuseMirWorkspaceChatTab/.test(acpStoreSrc) &&
      !/reuseTab/.test(acpStoreSrc) &&
      /async function createSession\([\s\S]{0,600}await openChatTab\(detail\.sessionId, targetGroupId, targetProjectId\)/.test(
        acpStoreSrc
      )
  )
  check(
    'P6-53 切换已有会话 = 复用当前 agent 标签：shouldReuseChatTab 所有项目为真（仅 __remote__ 假），reuseCurrentTab → rebind-here',
    pick.shouldReuseChatTab('mir-workspace') === true &&
      pick.shouldReuseChatTab('p2') === true &&
      pick.shouldReuseChatTab('proj-002') === true &&
      pick.shouldReuseChatTab('__remote__') === false &&
      JSON.stringify(
        pick.decideSessionPick({
          openTabs: [],
          currentProjectId: 'mir-workspace',
          hasSession: true,
          reuseCurrentTab: true
        })
      ) === JSON.stringify({ kind: 'rebind-here' }) &&
      JSON.stringify(
        pick.decideSessionPick({ openTabs: [], currentProjectId: 'p2', hasSession: true, reuseCurrentTab: true })
      ) === JSON.stringify({ kind: 'rebind-here' }) &&
      JSON.stringify(pick.decideSessionPick({ openTabs: [], currentProjectId: 'p2', hasSession: true })) ===
        JSON.stringify({ kind: 'open-new-tab' })
  )
  check(
    'P6-54 抽取 resolveChatProject 不改变 openChatTab：sessionId 去重仍在；onSidebarPick 改绑接线（守卫 + 改绑先于 loadSession）',
    /function resolveChatProject\(sessionId: string, targetProjectId\?: string\): Project \| null/.test(acpStoreSrc) &&
      /async function openChatTab\([\s\S]{0,900}resolveChatProject\(sessionId, targetProjectId\)[\s\S]{0,500}if \(tab\.type === 'acp-chat' && tab\.acpSessionId === sessionId\)/.test(
        acpStoreSrc
      ) &&
      /export function decideSessionPick\(/.test(read('src/renderer/src/utils/sessionPick.ts')) &&
      /export function shouldReuseChatTab\(projectId: string\): boolean/.test(
        read('src/renderer/src/utils/sessionPick.ts')
      ) &&
      /async function onSidebarPick\(entry: AcpHistoryEntry, ev\?: MouseEvent\)/.test(chatTabSrc) &&
      /decideSessionPick\(\{/.test(chatTabSrc) &&
      /reuseCurrentTab: shouldReuseChatTab\(props\.tab\.projectId\)/.test(chatTabSrc) &&
      /if \(forceNewTab && action\.kind === 'rebind-here'\) action = \{ kind: 'open-new-tab' \}/.test(
        chatTabSrc
      ) &&
      /action\.kind === 'restore-here' \|\| action\.kind === 'rebind-here'/.test(chatTabSrc) &&
      /if \(pendingPermissions\.length > 0\) return false/.test(chatTabSrc) &&
      (() => {
        const fn = chatTabSrc.slice(chatTabSrc.indexOf('async function openIntoCurrentTab'))
        const upd = fn.indexOf('.updateTab(')
        const load = fn.indexOf('acpStore.loadSession(')
        return upd > 0 && load > upd && /acpSessionId: entry\.sessionId/.test(fn.slice(upd, load))
      })()
  )
  const composerSrc = read('src/renderer/src/components/center/acp/ChatComposer.vue')
  check(
    'P6-55 AcpChatTab 空壳标签自关守卫 + sessionId watch 复位 createError + forkSession 不带 reuseTab + ChatComposer 改绑清草稿',
    /if \(emptyTab && props\.tab\.acpSessionId !== detail\.sessionId\)/.test(chatTabSrc) &&
      /if \(props\.tab\.acpSessionId !== detail\.sessionId\) \{[\s\S]{0,160}tabStore\.closeTab/.test(chatTabSrc) &&
      /watch\(\s*sessionId,\s*\n\s*\(_nextId, prevId\) => \{[\s\S]{0,200}createError\.value = ''/.test(chatTabSrc) &&
      /async function forkSession\([\s\S]{0,400}const detail = await createSession\(source\.session\.agentId, source\.session\.cwd \|\| defaultCwd\(\)\)/.test(
        acpStoreSrc
      ) &&
      /watch\(\s*\n\s*\(\) => props\.sessionId,[\s\S]{0,900}?text\.value = ''[\s\S]{0,200}?images\.value = \[\]/.test(
        composerSrc
      )
  )
  const livenessSrc = read('src/renderer/src/utils/acpSessionLiveness.ts')
  check(
    'P6-56 会话存活判定共用一处：utils/acpSessionLiveness（planChatRebind）→ restoreTabSession 与 openIntoCurrentTab 均引用它',
    /export function isAcpSessionStatusAlive\(/.test(livenessSrc) &&
      /export function planChatRebind\(/.test(livenessSrc) &&
      /import \{ isAcpSessionStatusAlive \} from '\.\.\/utils\/acpSessionLiveness'/.test(acpStoreSrc) &&
      /if \(existing && isAcpSessionStatusAlive\(existing\.session\.status\)\)/.test(acpStoreSrc) &&
      !/existing\.session\.status !== 'loading' && existing\.session\.status !== 'closed'/.test(acpStoreSrc) &&
      /import \{ planChatRebind \} from '\.\.\/\.\.\/utils\/acpSessionLiveness'/.test(chatTabSrc) &&
      /const plan = planChatRebind\(acpStore\.sessions\[entry\.sessionId\]\)/.test(chatTabSrc) &&
      /if \(plan === 'rebind-only'\)/.test(chatTabSrc)
  )
}

shutdownBridge?.()
rmSync(work, { recursive: true, force: true })

console.log(`\n[project-memory:selftest] passed=${passed} failed=${failed}`)
if (failed > 0) {
  console.error('[project-memory:selftest] FAILED')
  process.exit(1)
}
console.log('[project-memory:selftest] OK')
// 控制桥 HTTP server / fetch keep-alive 会一直持有事件循环：必须显式退出
process.exit(0)
