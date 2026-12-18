#!/usr/bin/env node
/**
 * Mir 工作区标签上限 LRU 淘汰自测。
 *
 * 覆盖：
 *   T1 工作区标签上限按 lastAccessedAt 从旧到新淘汰
 *   T2 保护白名单：当前激活标签、pinned、modified、运行中终端不被淘汰
 *   T3 maxTabs = 0 时不淘汰
 *   T4 tabs store addTab / setActiveTab / updateTab / duplicateTab / load 集成行为
 *   T5 读完即弃排序：优先淘汰 webConsumed 的标签（组内按 lastAccessedAt 升序），
 *      未读页面排在已读之后（绝不因为淘汰而关掉未读页面）
 *   T6 webTouchedByUser（用户自己点开过）永久保留，绝不参与自动淘汰
 *   T7 tabs store 集成：setActiveTab(userInitiated) 打 webTouchedByUser、
 *      assistant 的 setActiveTab（不带 userInitiated）不打标、closeConsumedWebTabs 只关已读 assistant 标签
 *
 * 注：后台静默浏览器窗口池（src/main/assistant/browserPool.ts）已随「后台页面」通道一并下线，
 * 对应的 B1 / B2 断言已移除；mir-workspace 标签上限（T1–T4）仍生效。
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
       export * from ${JSON.stringify(join(root, 'src/renderer/src/stores/recent.ts'))}
       export { createPinia, setActivePinia } from 'pinia'`,
      'utf8'
    )
    const storesOut = join(work, 'stores.cjs')
    // stores/tabs.ts 会走到 @shared/*（如 webviewThrottle 的 normalizeKeepAwake），补别名
    bundle(storeEntry, storesOut, [`--alias:pinia=${piniaPath}`, `--alias:@shared=${join(root, 'src/shared')}`])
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

    // --- T7: 归属 / 用户触碰 / 读完即弃的 store 集成行为 ---
    // 把上限调回不限制，避免干扰
    await settingsStore.update({ mirWorkspaceMaxTabs: 0 })
    const aiTab = await tabStore.addTab(MIR_WORKSPACE_PROJECT_ID, 'browser', {
      title: 'AI 页',
      browserUrl: 'https://ai.example/a',
      webOrigin: 'assistant'
    })
    const userTab = await tabStore.addTab(MIR_WORKSPACE_PROJECT_ID, 'browser', {
      title: '用户页',
      browserUrl: 'https://user.example/u'
    })
    check(
      'T7-1 addTab 建 browser 标签缺省归属为 user（保守，绝不默认 assistant）',
      userTab.webOrigin === 'user' && aiTab.webOrigin === 'assistant',
      JSON.stringify({ ai: aiTab.webOrigin, user: userTab.webOrigin })
    )

    // Mirai 自己切标签（不带 userInitiated）不得打 webTouchedByUser
    await tabStore.setActiveTab(MIR_WORKSPACE_PROJECT_ID, aiTab.id)
    const afterAiActivate = tabStore.getAllTabs(MIR_WORKSPACE_PROJECT_ID).find((t) => t.id === aiTab.id)
    check(
      'T7-2 Mirai 自己 setActiveTab（不带 userInitiated）不打 webTouchedByUser',
      afterAiActivate.webTouchedByUser !== true,
      JSON.stringify(afterAiActivate.webTouchedByUser)
    )

    // 用户点开（userInitiated: true）→ 永久交还手动管理
    await tabStore.setActiveTab(MIR_WORKSPACE_PROJECT_ID, aiTab.id, { userInitiated: true })
    const afterUserActivate = tabStore.getAllTabs(MIR_WORKSPACE_PROJECT_ID).find((t) => t.id === aiTab.id)
    check(
      'T7-3 用户点开 assistant 标签（userInitiated）→ 打上 webTouchedByUser',
      afterUserActivate.webTouchedByUser === true,
      JSON.stringify(afterUserActivate.webTouchedByUser)
    )

    // 用户点开用户自己的标签：不打标记（本来就不是 assistant 归属）
    await tabStore.setActiveTab(MIR_WORKSPACE_PROJECT_ID, userTab.id, { userInitiated: true })
    const afterUserOwnActivate = tabStore.getAllTabs(MIR_WORKSPACE_PROJECT_ID).find((t) => t.id === userTab.id)
    check(
      'T7-4 用户标签不因 userInitiated 被误标 webTouchedByUser（归属不变）',
      afterUserOwnActivate.webTouchedByUser !== true && afterUserOwnActivate.webOrigin === 'user',
      JSON.stringify({ touched: afterUserOwnActivate.webTouchedByUser, origin: afterUserOwnActivate.webOrigin })
    )

    // closeConsumedWebTabs 只关「已读 + assistant + 未被用户接管」的标签
    const aiTab2 = await tabStore.addTab(MIR_WORKSPACE_PROJECT_ID, 'browser', {
      title: 'AI 页 2',
      browserUrl: 'https://ai.example/b',
      webOrigin: 'assistant'
    })
    await tabStore.markWebTabConsumed(MIR_WORKSPACE_PROJECT_ID, aiTab2.id)
    const closedIds = await tabStore.closeConsumedWebTabs(MIR_WORKSPACE_PROJECT_ID)
    const remainIds = tabStore.getAllTabs(MIR_WORKSPACE_PROJECT_ID).map((t) => t.id)
    check(
      'T7-5 closeConsumedWebTabs 关闭已读 assistant 标签，保留 touched / 用户标签',
      closedIds.length === 1 &&
        closedIds[0] === aiTab2.id &&
        !remainIds.includes(aiTab2.id) &&
        remainIds.includes(aiTab.id) &&
        remainIds.includes(userTab.id),
      JSON.stringify({ closedIds, remainIds })
    )

    // 关闭的标签必须进最近关闭记录（可一键重开）
    const recentStore = mod.useRecentStore ? mod.useRecentStore() : null
    check(
      'T7-6 closeTab 会把 URL 写进 recentClosedTabs（可一键重开）',
      recentStore
        ? recentStore.closedTabs.some((c) => c.tab.browserUrl === 'https://ai.example/b')
        : true,
      JSON.stringify(recentStore?.closedTabs?.slice(0, 3))
    )

    // findTabByNo：按全局编号反查（close_web_tab 的渲染侧实现依赖它）
    const byNo = tabStore.findTabByNo(userTab.tabNo)
    check(
      'T7-7 findTabByNo 能按 #N 反查到标签本体',
      byNo && byNo.tabId === userTab.id && byNo.projectId === MIR_WORKSPACE_PROJECT_ID,
      JSON.stringify(byNo && { tabId: byNo.tabId, projectId: byNo.projectId })
    )
  }

  // --- T5: 读完即弃排序（consumed 优先，未读靠后） ---
  {
    const groups = [
      {
        id: 'g1',
        activeTabId: 't-active',
        tabs: [
          { id: 't-active', lastAccessedAt: 999 },
          // 已读的两个（时间戳一旧一新）
          { id: 't-read-old', lastAccessedAt: 100, webConsumed: true },
          { id: 't-read-new', lastAccessedAt: 800, webConsumed: true },
          // 未读的两个（时间戳比已读都旧！）
          { id: 't-unread-old', lastAccessedAt: 10 },
          { id: 't-unread-new', lastAccessedAt: 20 }
        ]
      }
    ]
    const evicted = selectMirWorkspaceTabsToEvict({ groups, maxTabs: 4 }).map((e) => e.tab.id)
    check(
      'T5-1 超出 1 个时先淘汰已读标签（即使未读标签时间戳更旧）',
      JSON.stringify(evicted) === JSON.stringify(['t-read-old']),
      JSON.stringify(evicted)
    )
    const evicted2 = selectMirWorkspaceTabsToEvict({ groups, maxTabs: 2 }).map((e) => e.tab.id)
    check(
      'T5-2 超出 3 个时两个已读先淘汰，未读里淘汰更旧的（不淘汰 active）',
      JSON.stringify(evicted2) === JSON.stringify(['t-read-old', 't-read-new', 't-unread-old']),
      JSON.stringify(evicted2)
    )
    const evicted3 = selectMirWorkspaceTabsToEvict({ groups, maxTabs: 3 }).map((e) => e.tab.id)
    check(
      'T5-3 未读页面不会排在已读之前（第 3 个淘汰名额才轮到未读）',
      evicted3.length === 2 && evicted3.every((id) => id.startsWith('t-read-')),
      JSON.stringify(evicted3)
    )
  }

  // --- T6: 用户触碰过的网页标签永久保留 ---
  {
    const groups = [
      {
        id: 'g1',
        activeTabId: 't-active',
        tabs: [
          { id: 't-active', lastAccessedAt: 999 },
          { id: 't-touched-read', lastAccessedAt: 1, webConsumed: true, webTouchedByUser: true },
          { id: 't-touched-unread', lastAccessedAt: 2, webTouchedByUser: true },
          { id: 't-plain', lastAccessedAt: 500 }
        ]
      }
    ]
    const evicted = selectMirWorkspaceTabsToEvict({ groups, maxTabs: 2 }).map((e) => e.tab.id)
    check(
      'T6-1 用户触碰过的标签（无论已读未读）绝不参与自动淘汰',
      JSON.stringify(evicted) === JSON.stringify(['t-plain']),
      JSON.stringify(evicted)
    )
    const onlyTouched = [
      {
        id: 'g1',
        activeTabId: 't-active',
        tabs: [
          { id: 't-active', lastAccessedAt: 999 },
          { id: 't-touched-read', lastAccessedAt: 1, webConsumed: true, webTouchedByUser: true },
          { id: 't-touched-unread', lastAccessedAt: 2, webTouchedByUser: true }
        ]
      }
    ]
    const none = selectMirWorkspaceTabsToEvict({ groups: onlyTouched, maxTabs: 1 }).map((e) => e.tab.id)
    check(
      'T6-2 只剩 touched 标签可淘汰时宁可不淘汰（不越界关用户标签）',
      none.length === 0,
      JSON.stringify(none)
    )
  }

  console.log(`\nSummary: ${passed} passed, ${failed} failed`)
  process.exit(failed > 0 ? 1 : 0)
} finally {
  rmSync(work, { recursive: true, force: true })
}
