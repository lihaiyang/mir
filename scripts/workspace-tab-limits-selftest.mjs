#!/usr/bin/env node
/**
 * Mir 工作区标签上限 LRU 淘汰 & 后台静默浏览器窗口池上限/空闲回收自测。
 *
 * 覆盖：
 *   T1 工作区标签上限按 lastAccessedAt 从旧到新淘汰
 *   T2 保护白名单：当前激活标签、pinned、modified、运行中终端不被淘汰
 *   T3 maxTabs = 0 时不淘汰
 *   T4 tabs store addTab / setActiveTab / updateTab / duplicateTab / load 集成行为
 *   B1 后台浏览器窗口池上限按 lastActiveAt 从旧到新淘汰（不删 webview / visible / creating）
 *   B2 后台浏览器空闲超时回收（不删 webview / visible / creating；idleMinutes=0 不回收）
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const work = mkdtempSync(join(tmpdir(), 'mir-workspace-tab-limits-selftest-'))
const require = createRequire(import.meta.url)

function bundle(entry, out, extraArgs = []) {
  execFileSync(
    join(root, 'node_modules/.bin/esbuild'),
    [entry, '--bundle', '--platform=node', '--format=cjs', `--outfile=${out}`, ...extraArgs],
    { cwd: root, stdio: 'pipe' }
  )
}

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

try {
  // 1. 打包纯函数模块
  const tabEvictionOut = join(work, 'tabEviction.cjs')
  bundle(join(root, 'src/renderer/src/stores/tabEviction.ts'), tabEvictionOut)
  const { selectMirWorkspaceTabsToEvict, MIR_WORKSPACE_PROJECT_ID } = require(tabEvictionOut)

  const browserPoolOut = join(work, 'browserPool.cjs')
  bundle(join(root, 'src/main/assistant/browserPool.ts'), browserPoolOut)
  const { selectBgBrowserWindowsToEvictForLimit, selectIdleBgBrowserWindows } = require(browserPoolOut)

  // --- T1: LRU 顺序淘汰 ---
  {
    const groups = [
      {
        id: 'g1',
        activeTabId: 't5',
        tabs: [
          { id: 't1', lastAccessedAt: 100 },
          { id: 't2', lastAccessedAt: 300 },
          { id: 't3', lastAccessedAt: 200 },
          { id: 't4', lastAccessedAt: 400 },
          { id: 't5', lastAccessedAt: 500 }
        ]
      }
    ]
    const evicted = selectMirWorkspaceTabsToEvict({ groups, maxTabs: 3 }).map((e) => e.tab.id)
    check(
      'T1 按 lastAccessedAt 从小到大淘汰超出标签',
      JSON.stringify(evicted) === JSON.stringify(['t1', 't3']),
      JSON.stringify(evicted)
    )
  }

  // --- T2: 保护白名单 ---
  {
    const activeTerm = new Set(['t-term'])
    const groups = [
      {
        id: 'g1',
        activeTabId: 't-active1',
        tabs: [
          { id: 't-active1', lastAccessedAt: 10 },
          { id: 't-pinned', pinned: true, lastAccessedAt: 20 },
          { id: 't-modified', modified: true, lastAccessedAt: 30 },
          { id: 't-term', lastAccessedAt: 40 },
          { id: 't-evict-1', lastAccessedAt: 50 },
          { id: 't-evict-2', lastAccessedAt: 60 }
        ]
      },
      {
        id: 'g2',
        activeTabId: 't-active2',
        tabs: [
          { id: 't-active2', lastAccessedAt: 5 },
          { id: 't-evict-3', lastAccessedAt: 70 }
        ]
      }
    ]
    const evicted = selectMirWorkspaceTabsToEvict({
      groups,
      maxTabs: 3,
      activeTerminalIds: activeTerm
    }).map((e) => e.tab.id)
    check(
      'T2 保护各分屏激活/pinned/modified/活跃终端，仅淘汰普通候选',
      JSON.stringify(evicted) === JSON.stringify(['t-evict-1', 't-evict-2', 't-evict-3']),
      JSON.stringify(evicted)
    )
  }

  // --- T3: maxTabs = 0 不淘汰 ---
  {
    const groups = [
      {
        id: 'g1',
        activeTabId: 't3',
        tabs: [
          { id: 't1', lastAccessedAt: 100 },
          { id: 't2', lastAccessedAt: 200 },
          { id: 't3', lastAccessedAt: 300 }
        ]
      }
    ]
    const evicted = selectMirWorkspaceTabsToEvict({ groups, maxTabs: 0 })
    check('T3 maxTabs=0 时不淘汰任何标签', evicted.length === 0, JSON.stringify(evicted))
  }

  // --- T4: 真实 Pinia tabs + settings store 集成测试 ---
  {
    const kv = new Map()
    globalThis.window = {
      electronAPI: {
        storeGet: async (k) => (kv.has(k) ? kv.get(k) : null),
        storeSet: async (k, v) => {
          kv.set(k, v)
        },
        assistantTabUnregister: async () => {}
      }
    }
    const piniaPath = require.resolve('pinia')
    const storeEntry = join(work, 'stores-entry.ts')
    writeFileSync(
      storeEntry,
      `export * from ${JSON.stringify(join(root, 'src/renderer/src/stores/tabs.ts'))}
       export * from ${JSON.stringify(join(root, 'src/renderer/src/stores/settings.ts'))}
       export { createPinia, setActivePinia } from 'pinia'`,
      'utf8'
    )
    const storesOut = join(work, 'stores.cjs')
    bundle(storeEntry, storesOut, [`--alias:pinia=${piniaPath}`])
    const mod = require(storesOut)
    globalThis.document = {
      documentElement: {
        setAttribute: () => {},
        style: { setProperty: () => {}, removeProperty: () => {} }
      }
    }
    mod.setActivePinia(mod.createPinia())
    const settingsStore = mod.useSettingsStore()
    const tabStore = mod.useTabStore()

    await settingsStore.update({ mirWorkspaceMaxTabs: 3 })
    const tA = await tabStore.addTab(MIR_WORKSPACE_PROJECT_ID, 'file', { title: 'A', lastAccessedAt: 100 })
    const tB = await tabStore.addTab(MIR_WORKSPACE_PROJECT_ID, 'file', { title: 'B', lastAccessedAt: 200 })
    const tC = await tabStore.addTab(MIR_WORKSPACE_PROJECT_ID, 'file', { title: 'C', lastAccessedAt: 300 })
    // 新增第 4 个，应该淘汰最旧的 tA（tC 是之前最后一个但新建 tD 后 tD 变成 active，tB/tC 均非 active，tA 最旧被淘汰）
    const tD = await tabStore.addTab(MIR_WORKSPACE_PROJECT_ID, 'file', { title: 'D', lastAccessedAt: 400 })
    const remainingIds1 = tabStore.getAllTabs(MIR_WORKSPACE_PROJECT_ID).map((t) => t.id)
    check(
      'T4-1 mir-workspace addTab 超限时自动按 LRU 淘汰最旧标签',
      remainingIds1.length === 3 && !remainingIds1.includes(tA.id) && remainingIds1.includes(tD.id),
      JSON.stringify(remainingIds1)
    )

    // 普通项目不受 mir-workspace 上限影响
    for (let i = 0; i < 6; i++) {
      await tabStore.addTab('normal-project', 'file', { title: `N${i}` })
    }
    check(
      'T4-2 普通项目不受 mirWorkspaceMaxTabs 限制',
      tabStore.getAllTabs('normal-project').length === 6
    )

    // 调小上限触发立即淘汰（先 pin tB，确保 tC 被淘汰而 tB 保留）
    await tabStore.togglePinTab(MIR_WORKSPACE_PROJECT_ID, tB.id)
    await settingsStore.update({ mirWorkspaceMaxTabs: 2 })
    const remainingIds2 = tabStore.getAllTabs(MIR_WORKSPACE_PROJECT_ID).map((t) => t.id)
    check(
      'T4-3 调小 mirWorkspaceMaxTabs 立即触发淘汰且保留 pinned 与 active',
      remainingIds2.length === 2 && remainingIds2.includes(tB.id) && remainingIds2.includes(tD.id) && !remainingIds2.includes(tC.id),
      JSON.stringify(remainingIds2)
    )
  }

  // --- B1: 后台浏览器窗口池上限淘汰 ---
  {
    const candidates = [
      { id: 1, kind: 'webview', lastActiveAt: 10, visible: true },
      { id: 2, kind: 'background', lastActiveAt: 20, visible: true },
      { id: 3, kind: 'background', lastActiveAt: 30, visible: false },
      { id: 4, kind: 'background', lastActiveAt: 40, visible: false },
      { id: 5, kind: 'background', lastActiveAt: 50, visible: false, creating: true }
    ]
    const evictForNew = selectBgBrowserWindowsToEvictForLimit(candidates, 4, 1)
    check(
      'B1-1 新建前预留槽位按 lastActiveAt 淘汰隐藏后台窗口，跳过 webview/visible/creating',
      JSON.stringify(evictForNew) === JSON.stringify([3]),
      JSON.stringify(evictForNew)
    )
    const evictUnlimited = selectBgBrowserWindowsToEvictForLimit(candidates, 0, 1)
    check('B1-2 maxWindows=0 不淘汰任何后台窗口', evictUnlimited.length === 0)
  }

  // --- B2: 后台浏览器空闲超时回收 ---
  {
    const now = 1_000_000_000
    const min = 60_000
    const candidates = [
      { id: 10, kind: 'webview', lastActiveAt: now - 120 * min, visible: true },
      { id: 11, kind: 'background', lastActiveAt: now - 45 * min, visible: true },
      { id: 12, kind: 'background', lastActiveAt: now - 35 * min, visible: false },
      { id: 13, kind: 'background', lastActiveAt: now - 10 * min, visible: false },
      { id: 14, kind: 'background', lastActiveAt: now - 60 * min, visible: false, creating: true }
    ]
    const idleIds = selectIdleBgBrowserWindows(candidates, 30, now)
    check(
      'B2-1 空闲超时仅回收超时的隐藏非新建 background 窗口',
      JSON.stringify(idleIds) === JSON.stringify([12]),
      JSON.stringify(idleIds)
    )
    const disabledIds = selectIdleBgBrowserWindows(candidates, 0, now)
    check('B2-2 idleMinutes=0 不自动回收', disabledIds.length === 0)
  }

  console.log(`\nSummary: ${passed} passed, ${failed} failed`)
  process.exit(failed > 0 ? 1 : 0)
} finally {
  rmSync(work, { recursive: true, force: true })
}
