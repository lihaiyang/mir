#!/usr/bin/env node
/**
 * 「智能体设置」重构：内置引擎 MIR Harness 与外部 ACP Agent 彻底分离 的防回归自测。
 *
 * 锁住的契约（每条都必须能被变异改红，见文件末尾的 MUTATION 注释）：
 *
 * 1. `getAcpConfig().agents[]` 不含 `id === 'mir-harness'`（内置引擎不在数组里）；
 * 2. `getAgentConfig('mir-harness')` 仍能返回**合成描述符**（command / args / env 正确，
 *    enabled: true，builtin: true）—— sessionManager 的 createSession / ensureAgentConnected
 *    靠它，缺了就会抛「未知的 Agent」；
 * 3. v3 → v4 迁移：旧数据里带 mir-harness（含 enabled: false）时，
 *    迁移后 agents[] 干净、外部 agent 的 command/args/env/enabled 一个不丢、
 *    版本号写 4，且**幂等**（连跑两次结果一致）；
 * 4. `ensurePrimarySession()` 不再受 `remote.config.defaultAgentId` 影响（主会话固定内置引擎）；
 * 5. `mir_list_agents` 输出能区分内置引擎（engine=builtin / builtin=true）与外部 agent（engine=acp）。
 *
 * 另外顺带锁死：DEFAULT_ACP_AGENTS 只剩外部 agent；setAcpConfig 会剔除回灌的 mir-harness
 * （备份恢复路径）；getState() 仍然把内置引擎列进 runtime 列表（设置页要展示它的 pid）。
 *
 * 做法：esbuild 把真实源码打成 CJS（electron / electron-store 用内存 stub），
 * 然后直接调用真实函数并断言。无需先 build，无需网络。
 *
 * 运行：node scripts/agent-settings-split-selftest.mjs
 * 退出码：全部通过 0，否则 1。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const work = mkdtempSync(join(tmpdir(), 'mir-agent-settings-split-selftest-'))
const require = createRequire(import.meta.url)

let pass = 0
let fail = 0
const failures = []

function section(title) {
  console.log(`\n— ${title} —`)
}

function check(label, cond, detail) {
  if (cond) {
    pass += 1
    console.log(`PASS  ${label}`)
    return true
  }
  fail += 1
  failures.push(label)
  console.log(`FAIL  ${label}${detail === undefined ? '' : ` — ${detail}`}`)
  return false
}

/** 去掉单行与块注释，避免注释里的字样误触发静态断言 */
function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
}

function eq(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  return check(label, ok, ok ? undefined : `actual=${JSON.stringify(actual)} expected=${JSON.stringify(expected)}`)
}

/* ------------------------- electron / electron-store stub ------------------------- */

const storePath = join(work, 'store-stub.cjs')
writeFileSync(
  storePath,
  `// 用 globalThis 承载内存表：esbuild 会把本 stub 内联进被测 bundle，
  // 与脚本侧 require 到的副本是两份模块实例，只有全局对象能共享状态。
const KEY = '__MIR_SELFTEST_STORE__'
if (!globalThis[KEY]) globalThis[KEY] = new Map()
const data = globalThis[KEY]
class Store {
  get(key) { return data.has(key) ? data.get(key) : undefined }
  set(key, value) { data.set(key, value) }
  delete(key) { data.delete(key) }
}
Store.__data = data
Store.__reset = () => data.clear()
Store.__set = (key, value) => data.set(key, value)
module.exports = Store
`
)

const electronStubPath = join(work, 'electron-stub.cjs')
writeFileSync(
  electronStubPath,
  `const noop = () => {}
const userData = ${JSON.stringify(join(work, 'userData'))}
module.exports = {
  app: {
    getName: () => 'mir-selftest',
    getVersion: () => '0.0.0-selftest',
    getAppPath: () => ${JSON.stringify(root)},
    getPath: () => userData,
    isDefaultProtocolClient: () => false,
    setAsDefaultProtocolClient: () => true,
    on: noop,
    whenReady: () => Promise.resolve()
  },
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

/** 打包一个入口，electron / electron-store 用 stub，其余照常解析 */
function bundle(entry, outfile, extraAliases = []) {
  execFileSync(
    join(root, 'node_modules/.bin/esbuild'),
    [
      join(root, entry),
      '--bundle',
      '--format=cjs',
      '--platform=node',
      '--target=node20',
      `--alias:electron=${electronStubPath}`,
      `--alias:electron-store=${storePath}`,
      ...extraAliases,
      `--outfile=${outfile}`,
      '--log-level=warning'
    ],
    { stdio: 'inherit' }
  )
  return require(outfile)
}

/* --------------------------------- 1. 打包真实源码 -------------------------------- */

section('0. 打包真实源码')

const acpConfigPath = join(work, 'acp-config.cjs')
bundle('src/main/acp/config.ts', acpConfigPath)
const acpConfigMod = require(acpConfigPath)
const Store = require(storePath)

const sharedAcpPath = join(work, 'shared-acp.cjs')
bundle('src/shared/acp.ts', sharedAcpPath)
const sharedAcpMod = require(sharedAcpPath)

console.log('  acp/config.ts 与 shared/acp.ts 打包完成')

/* --------------------------------- 2. 数据模型分离 -------------------------------- */

section('1. 数据模型分离：内置引擎不在 agents[]，但有合成描述符')

const builtin = sharedAcpMod.getBuiltinHarnessAgent()
eq('getBuiltinHarnessAgent().id === mir-harness', builtin.id, 'mir-harness')
eq('合成描述符 command = {{EXEC_PATH}}', builtin.command, '{{EXEC_PATH}}')
eq('合成描述符 args = [{{APP_PATH}}/out/main/agent/index.js]', builtin.args, [
  '{{APP_PATH}}/out/main/agent/index.js'
])
eq('合成描述符 env ELECTRON_RUN_AS_NODE=1', builtin.env, { ELECTRON_RUN_AS_NODE: '1' })
check('合成描述符 enabled === true', builtin.enabled === true, `enabled=${builtin.enabled}`)
check('合成描述符 builtin === true', builtin.builtin === true, `builtin=${builtin.builtin}`)

check(
  'DEFAULT_ACP_AGENTS 不含 mir-harness',
  !sharedAcpMod.DEFAULT_ACP_AGENTS.some((a) => a.id === 'mir-harness'),
  JSON.stringify(sharedAcpMod.DEFAULT_ACP_AGENTS.map((a) => a.id))
)
check(
  'DEFAULT_ACP_AGENTS 仍保留 pi / deepseek-harness 两个外部 agent',
  sharedAcpMod.DEFAULT_ACP_AGENTS.some((a) => a.id === 'pi') &&
    sharedAcpMod.DEFAULT_ACP_AGENTS.some((a) => a.id === 'deepseek-harness')
)

const selectable = sharedAcpMod.getSelectableAgents([
  { id: 'pi', name: 'pi', command: 'npx', enabled: true },
  { id: 'off', name: 'off', command: 'x', enabled: false }
])
eq('getSelectableAgents 内置引擎在首位', selectable[0].id, 'mir-harness')
check(
  'getSelectableAgents 过滤掉已禁用的外部 agent',
  !selectable.some((a) => a.id === 'off'),
  JSON.stringify(selectable.map((a) => a.id))
)

// 全新（空 store）：getAcpConfig 播种的 agents[] 不应含内置引擎
Store.__reset()
const fresh = acpConfigMod.getAcpConfig()
check(
  '空 store：getAcpConfig().agents[] 不含 mir-harness',
  !fresh.agents.some((a) => a.id === 'mir-harness'),
  JSON.stringify(fresh.agents.map((a) => a.id))
)
check('空 store：仍播种了外部默认 agent', fresh.agents.length === 2, `len=${fresh.agents.length}`)

const viaGetAgentConfig = acpConfigMod.getAgentConfig('mir-harness')
check('getAgentConfig("mir-harness") 返回合成描述符（不抛「未知的 Agent」）', Boolean(viaGetAgentConfig))
eq('getAgentConfig("mir-harness").command', viaGetAgentConfig?.command, '{{EXEC_PATH}}')
eq('getAgentConfig("mir-harness").args', viaGetAgentConfig?.args, ['{{APP_PATH}}/out/main/agent/index.js'])
eq('getAgentConfig("mir-harness").env', viaGetAgentConfig?.env, { ELECTRON_RUN_AS_NODE: '1' })
check('getAgentConfig("mir-harness").enabled === true', viaGetAgentConfig?.enabled === true)
check('getAgentConfig("mir-harness").builtin === true', viaGetAgentConfig?.builtin === true)
check('getAgentConfig("unknown-agent") 返回 undefined', acpConfigMod.getAgentConfig('unknown-agent') === undefined)

/* --------------------------------- 3. v3 → v4 迁移 -------------------------------- */

section('2. v3 → v4 迁移：剔除内置引擎、外部 agent 无损、幂等')

/** 造一份「旧版本（v3）落盘数据」：agents[] 里有 mir-harness（且被用户禁用）+ 两个外部 agent */
function seedLegacyV3() {
  Store.__reset()
  Store.__set('acp', {
    agents: [
      {
        id: 'mir-harness',
        name: 'MIR Harness',
        command: '{{EXEC_PATH}}',
        args: ['{{APP_PATH}}/out/main/agent/index.js'],
        env: { ELECTRON_RUN_AS_NODE: '1' },
        enabled: false,
        builtin: true
      },
      {
        id: 'pi',
        name: 'Pi Coding Agent',
        command: 'npx',
        args: ['-y', 'pi-acp@latest'],
        env: { PI_LOG: 'debug' },
        enabled: true
      },
      {
        id: 'my-custom',
        name: '我的自定义 Agent',
        command: 'uvx',
        args: ['my-acp', '--flag'],
        env: { TOKEN: 'abc' },
        description: '自定义',
        enabled: false
      }
    ],
    autoApprovePermissions: 'safe',
    logTraffic: true,
    smoothStreaming: false,
    autoOpenModifiedFiles: false,
    restrictFsToWorkspace: true,
    mcpServers: [{ id: 'fs', name: 'filesystem', command: 'npx', enabled: true }],
    defaultWorkingDirectory: '/tmp/work'
  })
  Store.__set('acpSchemaVersion', 3)
}

seedLegacyV3()

// 捕获迁移日志（内置引擎曾被禁用 → 必须打一条恢复日志）
const warnings = []
const origWarn = console.warn
console.warn = (...args) => {
  warnings.push(args.map(String).join(' '))
  origWarn(...args)
}
const migrated = acpConfigMod.getAcpConfig()
console.warn = origWarn

check(
  '迁移后 agents[] 不含 mir-harness',
  !migrated.agents.some((a) => a.id === 'mir-harness'),
  JSON.stringify(migrated.agents.map((a) => a.id))
)
check(
  '迁移后外部 agent 数量无损（pi + my-custom）',
  migrated.agents.length === 2,
  `len=${migrated.agents.length} ids=${JSON.stringify(migrated.agents.map((a) => a.id))}`
)

const migratedPi = migrated.agents.find((a) => a.id === 'pi')
const migratedCustom = migrated.agents.find((a) => a.id === 'my-custom')
check('迁移后 pi 保留 command', migratedPi?.command === 'npx', JSON.stringify(migratedPi))
eq('迁移后 pi 保留 args', migratedPi?.args, ['-y', 'pi-acp@latest'])
eq('迁移后 pi 保留 env', migratedPi?.env, { PI_LOG: 'debug' })
check('迁移后 pi 保留 enabled=true', migratedPi?.enabled === true)
check('迁移后 my-custom 保留 command', migratedCustom?.command === 'uvx')
eq('迁移后 my-custom 保留 args', migratedCustom?.args, ['my-acp', '--flag'])
eq('迁移后 my-custom 保留 env', migratedCustom?.env, { TOKEN: 'abc' })
check('迁移后 my-custom 保留 description', migratedCustom?.description === '自定义')
check('迁移后 my-custom 保留 enabled=false（用户禁用状态不丢）', migratedCustom?.enabled === false)
check('迁移不碰全局设置（autoApprovePermissions=safe）', migrated.autoApprovePermissions === 'safe')
check('迁移不碰全局设置（logTraffic=true）', migrated.logTraffic === true)
check('迁移不碰全局设置（restrictFsToWorkspace=true）', migrated.restrictFsToWorkspace === true)
check('迁移不碰 MCP 服务器', migrated.mcpServers.length === 1 && migrated.mcpServers[0].id === 'fs')
check('迁移不碰默认工作目录', migrated.defaultWorkingDirectory === '/tmp/work')

check(
  '内置引擎曾被禁用 → 打一条恢复日志',
  warnings.some((w) => w.includes('mir-harness') && w.includes('不可关闭')),
  JSON.stringify(warnings)
)

const persistedVersion = Store.__data.get('acpSchemaVersion')
check('迁移后版本号写 4', persistedVersion === 4, `version=${persistedVersion}`)
check(
  '迁移后落盘的 agents[] 也不含 mir-harness',
  !(Store.__data.get('acp')?.agents ?? []).some((a) => a.id === 'mir-harness'),
  JSON.stringify((Store.__data.get('acp')?.agents ?? []).map((a) => a.id))
)

// 幂等：再读一次（此时 version 已是 4，走 v4 兜底分支）
const secondRead = acpConfigMod.getAcpConfig()
eq(
  '迁移幂等：第二次读取 agents[] 与第一次完全一致',
  secondRead.agents.map((a) => a.id).sort(),
  migrated.agents.map((a) => a.id).sort()
)
eq('迁移幂等：第二次读取外部 agent 内容一致', secondRead.agents, migrated.agents)
check('迁移幂等：第二次读取不再重复打恢复日志', (() => {
  const again = []
  const keep = console.warn
  console.warn = (...args) => again.push(args.map(String).join(' '))
  acpConfigMod.getAcpConfig()
  console.warn = keep
  return again.length === 0
})())

// 幂等（显式）：对「已迁移后的落盘数据」再跑一次迁移函数，结果必须一致
Store.__reset()
Store.__set('acp', { agents: migrated.agents })
Store.__set('acpSchemaVersion', 3)
const remigrated = acpConfigMod.getAcpConfig()
eq('幂等自证：同一份干净数据再迁一次结果一致', remigrated.agents, migrated.agents)

/* --------------------------------- 4. 备份回灌路径 -------------------------------- */

section('3. setAcpConfig 兜底：旧备份回灌 mir-harness 会被剔除')

Store.__reset()
Store.__set('acpSchemaVersion', 4)
acpConfigMod.setAcpConfig({
  agents: [
    { id: 'mir-harness', name: 'MIR Harness', command: '{{EXEC_PATH}}', enabled: false, builtin: true },
    { id: 'pi', name: 'pi', command: 'npx', enabled: true }
  ]
})
const afterPatch = acpConfigMod.getAcpConfig()
check(
  'setAcpConfig 写入含 mir-harness 的 agents[] → 落盘后被剔除',
  !afterPatch.agents.some((a) => a.id === 'mir-harness'),
  JSON.stringify(afterPatch.agents.map((a) => a.id))
)
check('setAcpConfig 保留外部 agent', afterPatch.agents.some((a) => a.id === 'pi'))

// v4 数据里被手写混入 mir-harness：读取时也要被清掉
Store.__reset()
Store.__set('acpSchemaVersion', 4)
Store.__set('acp', {
  agents: [
    { id: 'mir-harness', name: 'MIR Harness', command: '{{EXEC_PATH}}', enabled: false },
    { id: 'pi', name: 'pi', command: 'npx', enabled: true }
  ]
})
const cleaned = acpConfigMod.getAcpConfig()
check(
  'v4 数据混入 mir-harness → 读取时兜底剔除',
  !cleaned.agents.some((a) => a.id === 'mir-harness'),
  JSON.stringify(cleaned.agents.map((a) => a.id))
)

/* --------------------------------- 5. 主会话固定内置引擎 -------------------------- */

section('4. 主会话固定内置引擎（不受 remote.config.defaultAgentId 影响）')

const gatewaySrcRaw = readFileSync(join(root, 'src/main/remote/gateway.ts'), 'utf8')
const gatewaySrc = stripComments(gatewaySrcRaw)
check(
  'gateway.ts 的 ensurePrimarySession 不再读 cfg.defaultAgentId',
  (() => {
    const fn = /async function ensurePrimarySession\(\)[\s\S]*?\n}/.exec(gatewaySrc)
    if (!fn) return false
    return !fn[0].includes('defaultAgentId') && fn[0].includes('BUILTIN_HARNESS_AGENT_ID')
  })()
)
check(
  'gateway.ts 全文不再出现 defaultAgentId（字段已随 remote.config 移除）',
  !gatewaySrc.includes('defaultAgentId'),
  (gatewaySrc.match(/.*defaultAgentId.*/g) ?? []).join(' | ')
)
check(
  'gateway.ts 主会话创建固定 targetAgent = BUILTIN_HARNESS_AGENT_ID',
  /const targetAgent = BUILTIN_HARNESS_AGENT_ID/.test(gatewaySrc)
)
check(
  '/agent <id> 分支级切换仍然保留（不是主会话）',
  /if \(text\.startsWith\('\/agent '\)\)/.test(gatewaySrc) &&
    /saveBinding\(\{ \.\.\.activeBinding, agentId: nextAgent, sessionId: '' \}\)/.test(gatewaySrc)
)
check(
  '/agent 可用列表仍含内置引擎（能切回 mir-harness）',
  /const available = \[BUILTIN_HARNESS_AGENT_ID, \.\.\.getAcpConfig\(\)\.agents\.map/.test(gatewaySrc)
)

const sharedRemoteSrc = readFileSync(join(root, 'src/shared/remote.ts'), 'utf8')
check(
  'RemoteConfig 不再有 defaultAgentId 字段',
  !sharedRemoteSrc.includes('defaultAgentId')
)

const pluginsSrc = stripComments(readFileSync(join(root, 'src/main/plugins.ts'), 'utf8'))
check(
  'plugins.ts 的 getDefaultAssistantAgentId 固定返回内置引擎',
  /function getDefaultAssistantAgentId\(\): string \{\s*return BUILTIN_HARNESS_AGENT_ID/.test(pluginsSrc) &&
    !pluginsSrc.includes('defaultAgentId')
)

const remotePolicySrc = readFileSync(
  join(root, 'src/renderer/src/components/settings/remote/RemotePolicyCard.vue'),
  'utf8'
)
check(
  '远程设置页已移除「默认对话 Agent」下拉',
  !remotePolicySrc.includes('defaultAgentId') && !remotePolicySrc.includes('agentChoices')
)

const legacyRemoteSrc = readFileSync(join(root, 'src/renderer/src/components/RemoteSettingsSection.vue'), 'utf8')
check(
  '旧 RemoteSettingsSection 也已移除「默认对话 Agent」下拉',
  !legacyRemoteSrc.includes('defaultAgentId') && !legacyRemoteSrc.includes('agentChoices')
)

const storeSrc = readFileSync(join(root, 'src/renderer/src/stores/acp.ts'), 'utf8')
check(
  'stores/acp.ts resolveDefaultAgentId 优先内置引擎且改用 enabled !== false',
  (() => {
    const fn = /function resolveDefaultAgentId\(\)[\s\S]*?\n  }/.exec(storeSrc)
    if (!fn) return false
    return (
      fn[0].includes('BUILTIN_HARNESS_AGENT_ID') &&
      fn[0].includes('a.enabled !== false') &&
      !/filter\(\(a\) => a\.enabled\)/.test(fn[0])
    )
  })()
)

/* --------------------------------- 6. 工具输出区分 --------------------------------- */

section('5. mir_list_agents 区分内置引擎与外部 agent')

const bridgeSrc = readFileSync(join(root, 'src/main/assistant/bridge.ts'), 'utf8')
const listAgentsBlock = /case 'mir_list_agents': \{[\s\S]*?\n      \}/.exec(bridgeSrc)
check('bridge.ts 里能找到 mir_list_agents 实现', Boolean(listAgentsBlock))
check(
  'mir_list_agents 输出内置引擎（engine=builtin / builtin=true）',
  Boolean(listAgentsBlock) &&
    listAgentsBlock[0].includes('getBuiltinHarnessAgent()') &&
    listAgentsBlock[0].includes("engine: 'builtin'") &&
    listAgentsBlock[0].includes('builtin: true')
)
check(
  'mir_list_agents 输出外部 agent（engine=acp / builtin=false）',
  Boolean(listAgentsBlock) &&
    listAgentsBlock[0].includes("engine: 'acp'") &&
    listAgentsBlock[0].includes('builtin: false')
)
check(
  'mir_list_agents 不再用 id === mir-harness 三元判断 engine',
  !bridgeSrc.includes("engine: a.id === 'mir-harness'")
)

/* --------------------------------- 7. getState 仍含内置引擎 ----------------------- */

section('6. sessionManager.getState() 仍把内置引擎列进 runtime（设置页要展示 pid）')

const sessionManagerSrc = readFileSync(join(root, 'src/main/acp/sessionManager.ts'), 'utf8')
check(
  'getState() 把 BUILTIN_HARNESS_AGENT_ID 合成进 agents runtime 列表',
  (() => {
    const fn = /export function getState\(\): AcpStateSnapshot \{[\s\S]*?\n\}/.exec(sessionManagerSrc)
    if (!fn) return false
    return fn[0].includes('BUILTIN_HARNESS_AGENT_ID')
  })()
)

/* --------------------------------- 8. 设置页锚点与 registry 齐平 ------------------- */

section('7. 设置页锚点与 registry 齐平（含历史遗留的两个不齐平项）')

const pageSrc = readFileSync(
  join(root, 'src/renderer/src/components/settings/pages/AiAgentsPage.vue'),
  'utf8'
)
const registrySrc = readFileSync(join(root, 'src/renderer/src/settings/registry.ts'), 'utf8')

const pageAnchors = [...pageSrc.matchAll(/setting-id="([A-Za-z0-9.]+)"/g)].map((m) => m[1])
const registryIds = new Set([...registrySrc.matchAll(/id: '([A-Za-z0-9.]+)'/g)].map((m) => m[1]))
const missingInRegistry = pageAnchors.filter((id) => !registryIds.has(id))
check(
  'AiAgentsPage 的每个 setting-id 都在 registry 里',
  missingInRegistry.length === 0,
  JSON.stringify(missingInRegistry)
)
check('ai.agents.id 已补进 registry（历史不齐平项）', registryIds.has('ai.agents.id'))
check(
  'ai.agents.builtin* 内置引擎锚点全部在 registry 里',
  ['ai.agents.builtin', 'ai.agents.builtinModel', 'ai.agents.builtinEffort', 'ai.agents.builtinMode',
   'ai.agents.builtinContext', 'ai.agents.builtinMcp'].every((id) => registryIds.has(id))
)
check(
  'registry 里不再有 ai.agents.builtinCore（旧内置引擎行锚点）',
  !registryIds.has('ai.agents.builtinCore') && !pageSrc.includes('ai.agents.builtinCore')
)
check(
  'registry 里不再有 connect.remote.policy.defaultAgent（默认 Agent 下拉已移除）',
  !registryIds.has('connect.remote.policy.defaultAgent')
)

/* --------------------------------- 9. UI 契约 ------------------------------------- */

section('8. AiAgentsPage 结构契约（内置引擎不可禁用 / 目录在左侧 / 固定引擎说明）')

check(
  '内置引擎卡没有任何 enabled 开关 / 删除入口（isBuiltin 分支已删）',
  !pageSrc.includes('isBuiltin') && !pageSrc.includes('builtinCore')
)
check(
  '页面保留全局权限与行为区（ai.agents.general）',
  pageSrc.includes('setting-id="ai.agents.general"')
)
check(
  '页面有「固定内置引擎」说明文案（ai.agents.fixedEngineNote）',
  pageSrc.includes("t('settingsV2.ai.agents.fixedEngineNote')")
)
check(
  '页内目录在左侧（DOM 中 .ag-toc-rail 早于 SettingPage）',
  (() => {
    const toc = pageSrc.indexOf('class="ag-toc-rail"')
    const page = pageSrc.indexOf('<SettingPage')
    return toc > 0 && page > 0 && toc < page
  })()
)
check(
  '页内目录有 8 个锚点项',
  [...pageSrc.matchAll(/id: 'ai\.agents\.[A-Za-z]+', labelKey/g)].length === 8,
  String([...pageSrc.matchAll(/id: 'ai\.agents\.[A-Za-z]+', labelKey/g)].length)
)
check(
  '页内目录在窄视口下隐藏（@media + display: none）',
  /@media \(max-width: \d+px\) \{\s*\.ag-toc-rail \{\s*display: none/.test(pageSrc)
)
check(
  '内置引擎模型/推理强度/模式/上下文窗口在本页只读展示（跳 ai.models 编辑）',
  pageSrc.includes('goToModels') && pageSrc.includes("uiStore.setSettingsRoute('ai.models')") &&
    !/<SettingSegmented[\s\S]{0,200}harnessEffort/.test(pageSrc)
)
check(
  '外部 agent 用文字式开关（已启用 / 已禁用）',
  pageSrc.includes("settingsV2.ai.agents.enabledOn") && pageSrc.includes("settingsV2.ai.agents.enabledOff")
)

/* --------------------------------- 10. i18n 齐平 --------------------------------- */

section('9. i18n：新增 key 两语言齐平，旧 key 已清理')

const zh = JSON.parse(readFileSync(join(root, 'src/renderer/src/i18n/locales/zh-CN.json'), 'utf8'))
const en = JSON.parse(readFileSync(join(root, 'src/renderer/src/i18n/locales/en.json'), 'utf8'))
const zhAgents = zh.settingsV2.ai.agents
const enAgents = en.settingsV2.ai.agents
const flat = (obj, prefix = '') => {
  const out = []
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k
    if (v && typeof v === 'object') out.push(...flat(v, key))
    else out.push(key)
  }
  return out.sort()
}
eq('settingsV2.ai.agents.* key 两语言齐平', flat(zhAgents), flat(enAgents))

const usedAgentKeys = [...pageSrc.matchAll(/settingsV2\.ai\.agents\.([A-Za-z]+)/g)].map((m) => m[1])
const missingKeys = [...new Set(usedAgentKeys)].filter((k) => !(k in zhAgents))
check(
  '页面引用的每个 settingsV2.ai.agents.* key 都存在',
  missingKeys.length === 0,
  JSON.stringify(missingKeys)
)
check(
  '已废弃的旧 key（builtinCoreNotice / builtinCoreHint / builtinSummarySub / summaryDisabled）已清理',
  !('builtinCoreNotice' in zhAgents) &&
    !('builtinCoreHint' in zhAgents) &&
    !('builtinSummarySub' in zhAgents) &&
    !('summaryDisabled' in zhAgents)
)
check(
  'builtinBadge 仍保留（legacy AcpSettingsSection.vue 还在引用）',
  'builtinBadge' in zhAgents && 'builtinBadge' in enAgents
)
check(
  '远程设置页已删除的 policyDefaultAgent* key 也已清理',
  !('policyDefaultAgentLabel' in zh.settingsV2.remote) &&
    !('policyDefaultAgentHint' in zh.settingsV2.remote) &&
    !('policyDefaultAgentLabel' in en.settingsV2.remote)
)

/* --------------------------------- 结果 ----------------------------------------- */

console.log(`\n================ 结果：${pass} PASS / ${fail} FAIL ================`)
if (fail > 0) {
  console.log('失败项：')
  for (const f of failures) console.log(`  ✗ ${f}`)
}

try {
  rmSync(work, { recursive: true, force: true })
} catch {
  /* ignore */
}

process.exit(fail === 0 ? 0 : 1)
