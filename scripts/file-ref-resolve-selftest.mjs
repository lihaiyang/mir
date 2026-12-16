#!/usr/bin/env node
/**
 * file-ref-resolve:selftest — 「会话里的文件引用点击 / 悬停解析」行为自测。
 *
 * 背景（用户反馈，见 docs/acp-client.md 15.13）：
 *   在 Mirai 会话里点消息末尾的 `README.md`，会跳到 MIR 自己的 README —— 降级兜底做得过头了。
 *   「不存在的文件就提示不存在好了。或者改为灰色不能点也可以。」
 *
 * 覆盖（纯 Node，不启动 Electron；用假 window.electronAPI.exists / searchFiles 打桩，
 * 用 esbuild 打包真实的 openTarget.ts / markdownLink.ts + 真实 pinia store）：
 *   A1 裸文件名 `README.md`：ws 无、activeProject 有 → `resolveFileCandidates` **不产生任何候选**
 *      （candidates 为空，只给错误态用的 fallbackPath，且 fallbackPath 指向会话 cwd 而非 activeProject）。
 *   A2 `openFileForPreview`（Mir 视图）：A1 场景下**不调用** mirPreviewStore.openFile，
 *      而是恰好触发一次 `mir-notification`，且 detail.force === true（默认 toasts 关闭时也能看见）。
 *   A3 `openFileForPreview`（普通项目视图 → openFileInProjectTab）：不新增 file 标签、不调 openPath，
 *      同样只弹一次「文件不存在」。
 *   A4 裸文件名在**会话 cwd 内**全树搜索仍可命中（`gateway.ts` → `src/main/remote/gateway.ts`，
 *      保住历史修复）；且**不跨项目**去搜 activeProject 的文件树。
 *   A5 含 `/` 的相对路径仍允许跨项目降级（Mirai 会话下 `src/main/foo.ts` 命中 mir 仓库）。
 *   A6 绝对路径 / `~/` 行为不变（存在即命中，不存在则无候选 + 提示）。
 *   A7 悬停预检：未命中 → 锚点加 `md-file-ref--missing` + `aria-disabled="true"` + title「文件不存在」；
 *      命中 → 保持原样不加类。
 *   A8 点击已置灰锚点：不打开任何文件，只弹一次提示；`mir-file-written` 后缓存失效，文件创建后重新变可点。
 *   A9 右键菜单：`revealInFinder` / `copyTargetPath` 不用幽灵 fallbackPath（访达不调用，
 *      剪贴板复制的是消息原文）。
 *   A10 R4：显式 Markdown 链接 `[x](relative/path.md)` 不再静默 no-op，走同一条解析 + 提示链路。
 *   A11 阻塞缺陷 1：`./README.md` / `.\README.md` / `././README.md` / `./README.md:12` 与 `README.md`
 *      同档（只解析会话 cwd）——悬停置灰 + 点击不打开任何文件且弹恰好 1 次 force toast。
 *   A12 百分号编码伪协议 `%6aavascript:alert(1)` 在 decode 之后短路：不探测、不打开、不提示。
 *   A13 源码守卫（验收非阻塞建议 1）：三处 Markdown 渲染容器（MarkdownPreview / ChatMessage /
 *      ToolCallCard）模板上的 `@mouseover="handleMarkdownLinkHover"` 接线不得丢失——
 *      否则悬停预检置灰整条链路静默失效，而纯行为断言（直接调 handleMarkdownLinkHover）仍会全绿。
 *
 * 运行：node scripts/file-ref-resolve-selftest.mjs（或 npm run file-ref-resolve:selftest）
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
const work = mkdtempSync(join(tmpdir(), 'mir-file-ref-resolve-selftest-'))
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

/* ------------------------------ 打包真实实现 ------------------------------ */

const WS_CWD = '/Users/alice/.mir/assistant-workspace'
const MIR_REPO = '/Users/alice/Documents/GitHub/mir'
const DEMO_REPO = '/Users/alice/work/demo'

const entry = join(work, 'entry.ts')
writeFileSync(
  entry,
  [
    `export * from ${JSON.stringify(join(root, 'src/renderer/src/utils/openTarget.ts'))}`,
    `export * from ${JSON.stringify(join(root, 'src/renderer/src/utils/markdownLink.ts'))}`,
    `export { createPinia, setActivePinia } from 'pinia'`,
    `export { useProjectStore } from ${JSON.stringify(join(root, 'src/renderer/src/stores/projects.ts'))}`,
    `export { useRemoteStore } from ${JSON.stringify(join(root, 'src/renderer/src/stores/remote.ts'))}`,
    `export { useMirPreviewStore } from ${JSON.stringify(join(root, 'src/renderer/src/stores/mirPreview.ts'))}`,
    `export { useTabStore } from ${JSON.stringify(join(root, 'src/renderer/src/stores/tabs.ts'))}`
  ].join('\n'),
  'utf8'
)
const outFile = join(work, 'bundle.cjs')
execFileSync(
  esbuild,
  [
    entry,
    '--bundle',
    '--platform=node',
    '--format=cjs',
    `--outfile=${outFile}`,
    '--log-level=error',
    `--alias:pinia=${require.resolve('pinia')}`,
    `--alias:@shared=${join(root, 'src/shared')}`
  ],
  { cwd: root, stdio: 'pipe' }
)
const mod = require(outFile)

/* ------------------------------ 假 window / electronAPI ------------------------------ */

/**
 * 假文件系统：
 *   existsSet   fs:exists 返回 true 的绝对路径集合
 *   trees       root -> 相对文件列表（searchFiles 的返回；未列出的 root 返回空）
 *   afterWrite  mir-file-written 触发后新增到 existsSet / trees 的路径（模拟文件被创建）
 */
function installFakeWindow(state) {
  const kv = new Map()
  const calls = {
    exists: [],
    searchFiles: [],
    openPath: [],
    showItemInFolder: [],
    clipboard: [],
    notifications: []
  }

  const listeners = new Map()
  const windowStub = {
    electronAPI: new Proxy(
      {
        storeGet: async (k) => (kv.has(k) ? kv.get(k) : null),
        storeSet: async (k, v) => {
          kv.set(k, v)
        },
        exists: async (p) => {
          calls.exists.push(p)
          return state.existsSet.has(p)
        },
        searchFiles: async ({ rootPath }) => {
          calls.searchFiles.push(rootPath)
          return { files: state.trees?.[rootPath] ?? [] }
        },
        realpath: async (p) => p,
        openPath: async (p) => {
          calls.openPath.push(p)
          return ''
        },
        showItemInFolder: async (p) => {
          calls.showItemInFolder.push(p)
          return { ok: true }
        },
        remoteGetState: async () => ({ sessions: [], config: {}, activeSessionId: '' }),
        acpGetState: async () => ({ agents: [], sessions: [], permissions: [] }),
        acpListHistory: async () => state.history ?? [],
        onRemoteEvent: () => () => {},
        onAssistantTasksUpdated: () => () => {},
        onAcpEvent: () => () => {}
      },
      {
        get(target, prop) {
          if (prop in target) return target[prop]
          return async () => undefined
        }
      }
    ),
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(fn)
    },
    removeEventListener: (type, fn) => listeners.get(type)?.delete(fn),
    dispatchEvent: (event) => {
      if (event?.type === 'mir-notification') {
        calls.notifications.push(event.detail)
      }
      for (const fn of listeners.get(event?.type) ?? []) fn(event)
      return true
    }
  }

  globalThis.window = windowStub
  globalThis.CustomEvent =
    globalThis.CustomEvent ??
    class CustomEvent {
      constructor(type, init) {
        this.type = type
        this.detail = init?.detail
      }
    }
  if (!globalThis.navigator) {
    globalThis.navigator = { clipboard: { writeText: async (t) => calls.clipboard.push(t) } }
  } else if (!globalThis.navigator.clipboard) {
    globalThis.navigator.clipboard = { writeText: async (t) => calls.clipboard.push(t) }
  } else {
    globalThis.navigator.clipboard.writeText = async (t) => calls.clipboard.push(t)
  }
  return calls
}

/** 造一份「Mirai 会话 + mir 仓库项目 + demo 项目」的 store 状态。 */
function bootstrapStores({ mirView = true } = {}) {
  mod.setActivePinia(mod.createPinia())
  const projectStore = mod.useProjectStore()
  projectStore.projects = [
    { id: 'mir-workspace', name: 'Mirai Workspace', path: WS_CWD, virtual: 'mir-workspace' },
    { id: 'mir-repo', name: 'mir', path: MIR_REPO },
    { id: 'demo', name: 'demo', path: DEMO_REPO }
  ]
  projectStore.activeProjectId = 'mir-repo'
  const remoteStore = mod.useRemoteStore()
  remoteStore.active = mirView
  // `currentCwd` 在生产里是 computed（来自 acpStore.sessions / history）；这里直接打桩成 Mirai 会话 cwd。
  Object.defineProperty(remoteStore, 'currentCwd', { value: WS_CWD, configurable: true })
  mod.resetNotFoundToastDedupe()
  const previewStore = mod.useMirPreviewStore()
  const tabStore = mod.useTabStore()
  return { projectStore, remoteStore, previewStore, tabStore }
}

/** 记录 mirPreviewStore.openFile 调用（并保留原实现）。 */
function spyOpenFile(previewStore) {
  const opened = []
  const orig = previewStore.openFile
  previewStore.openFile = (...args) => {
    opened.push(args)
    return orig.apply(previewStore, args)
  }
  return opened
}

/** 极简 DOM 锚点桩：只要 classList / getAttribute / setAttribute / closest 够用即可。 */
function makeAnchor(attrs, classes = ['md-file-ref']) {
  const store = new Map(Object.entries(attrs))
  const classSet = new Set(classes)
  return {
    classList: {
      contains: (c) => classSet.has(c),
      add: (c) => classSet.add(c),
      remove: (c) => classSet.delete(c)
    },
    getAttribute: (k) => (store.has(k) ? store.get(k) : null),
    setAttribute: (k, v) => store.set(k, String(v)),
    removeAttribute: (k) => store.delete(k),
    closest: (sel) => (sel === 'a' ? null : null),
    _attrs: store,
    _classes: classSet
  }
}

const flush = () => new Promise((r) => setTimeout(r, 0))
const flushAll = async () => {
  for (let i = 0; i < 6; i += 1) await flush()
}

/* ================================ A1 ================================ */
console.log('\n[A1] 裸文件名 README.md：ws 无、activeProject 有 → 不产生候选（不跨项目兜底）')
{
  installFakeWindow({
    existsSet: new Set([`${MIR_REPO}/README.md`, `${DEMO_REPO}/README.md`]),
    trees: {
      [MIR_REPO]: ['README.md', 'docs/guide.md', 'src/main/foo.ts'],
      [DEMO_REPO]: ['README.md']
    }
  })
  bootstrapStores()
  const resolved = await mod.resolveFileCandidates('README.md')
  check('candidates 为空（不命中 activeProject 的 README.md）', resolved.candidates.length === 0, JSON.stringify(resolved))
  check(
    'fallbackPath 指向会话 cwd（而非 activeProject）',
    resolved.fallbackPath === `${WS_CWD}/README.md`,
    resolved.fallbackPath
  )
}

/* ================================ A2 ================================ */
console.log('\n[A2] openFileForPreview（Mir 视图）：不打开预览幕布，只弹一次 force toast')
{
  const calls = installFakeWindow({
    existsSet: new Set([`${MIR_REPO}/README.md`]),
    trees: { [MIR_REPO]: ['README.md'], [DEMO_REPO]: ['README.md'] }
  })
  const { previewStore } = bootstrapStores({ mirView: true })
  const opened = spyOpenFile(previewStore)
  mod.openFileForPreview('README.md')
  await flushAll()
  check('mirPreviewStore.openFile 未被调用', opened.length === 0, JSON.stringify(opened))
  check('触发恰好 1 次 mir-notification', calls.notifications.length === 1, JSON.stringify(calls.notifications))
  check('toast detail.force === true（默认 toasts 关闭也可见）', calls.notifications[0]?.force === true, JSON.stringify(calls.notifications[0]))
  check('toast type === error', calls.notifications[0]?.type === 'error', JSON.stringify(calls.notifications[0]))
  check(
    'toast 文案含「文件不存在」与原始路径',
    String(calls.notifications[0]?.text ?? '').includes('文件不存在') &&
      String(calls.notifications[0]?.text ?? '').includes('README.md'),
    calls.notifications[0]?.text
  )
  check('未调用 shell.openPath', calls.openPath.length === 0, JSON.stringify(calls.openPath))
}

/* ================================ A3 ================================ */
console.log('\n[A3] openFileInProjectTab：未命中 → 不开 file 标签、不调 openPath，只提示')
{
  const calls = installFakeWindow({
    existsSet: new Set([`${MIR_REPO}/README.md`]),
    trees: { [MIR_REPO]: ['README.md'] }
  })
  const { tabStore } = bootstrapStores({ mirView: false })
  await mod.openFileInProjectTab('README.md')
  await flushAll()
  check('未新增任何 file 标签', tabStore.getAllTabs('mir-repo').length === 0, JSON.stringify(tabStore.getAllTabs('mir-repo')))
  check('未调用 shell.openPath（不把不存在路径丢给系统）', calls.openPath.length === 0, JSON.stringify(calls.openPath))
  check('触发恰好 1 次 mir-notification 且 force === true', calls.notifications.length === 1 && calls.notifications[0]?.force === true, JSON.stringify(calls.notifications))
}

/* ================================ A4 ================================ */
console.log('\n[A4] 裸文件名在会话 cwd 内全树搜索仍可命中（保住历史修复），且不跨项目')
{
  const calls = installFakeWindow({
    existsSet: new Set(),
    trees: {
      // 会话 cwd（Mirai 会话下是 ~/.mir/assistant-workspace）里没有；普通项目会话 cwd = 项目根时应有
      [MIR_REPO]: ['src/main/remote/gateway.ts'],
      [DEMO_REPO]: ['src/main/remote/gateway.ts']
    }
  })
  // 场景 1：普通项目会话（cwd = 项目根），`gateway.ts` 必须能搜到 `src/main/remote/gateway.ts`
  mod.setActivePinia(mod.createPinia())
  const projectStore = mod.useProjectStore()
  projectStore.projects = [{ id: 'mir-repo', name: 'mir', path: MIR_REPO }]
  projectStore.activeProjectId = 'mir-repo'
  const remoteStore = mod.useRemoteStore()
  remoteStore.active = false
  remoteStore.sessionId = 'sess-1'
  // remoteStore.currentCwd 是 computed（来自 acpStore.sessions / history），这里直接打桩返回值
  Object.defineProperty(remoteStore, 'currentCwd', { value: MIR_REPO, configurable: true })
  const resolved = await mod.resolveFileCandidates('gateway.ts')
  check(
    'cwd=项目根时 gateway.ts 命中 src/main/remote/gateway.ts',
    resolved.candidates[0] === `${MIR_REPO}/src/main/remote/gateway.ts`,
    JSON.stringify(resolved)
  )
  check('searchFiles 只搜了会话 cwd（未跨项目搜 demo）', !calls.searchFiles.includes(DEMO_REPO), JSON.stringify(calls.searchFiles))
}

/* ================================ A5 ================================ */
console.log('\n[A5] 含 `/` 的相对路径仍允许跨项目降级（Mirai 会话下命中 mir 仓库）')
{
  const calls = installFakeWindow({
    existsSet: new Set([`${MIR_REPO}/src/main/foo.ts`]),
    trees: {}
  })
  bootstrapStores({ mirView: true })
  const resolved = await mod.resolveFileCandidates('src/main/foo.ts')
  check(
    'src/main/foo.ts 命中 mir 仓库',
    resolved.candidates.includes(`${MIR_REPO}/src/main/foo.ts`),
    JSON.stringify(resolved)
  )
  check('确实探测过 mir 仓库（跨项目降级保留）', calls.exists.includes(`${MIR_REPO}/src/main/foo.ts`), JSON.stringify(calls.exists))
}

/* ================================ A6 ================================ */
console.log('\n[A6] 绝对路径 / `~/` 行为不变')
{
  installFakeWindow({ existsSet: new Set(['/tmp/x/a.ts']), trees: {} })
  bootstrapStores({ mirView: true })
  const hit = await mod.resolveFileCandidates('/tmp/x/a.ts')
  check('存在的绝对路径直接命中', JSON.stringify(hit.candidates) === JSON.stringify(['/tmp/x/a.ts']), JSON.stringify(hit))
  const miss = await mod.resolveFileCandidates('/tmp/nope.ts')
  check('不存在的绝对路径无候选、fallbackPath 保留原路径', miss.candidates.length === 0 && miss.fallbackPath === '/tmp/nope.ts', JSON.stringify(miss))
  const home = await mod.resolveFileCandidates('~/notes/todo.md')
  check('`~/` 路径不拼项目目录（无候选）', home.candidates.length === 0 && home.fallbackPath === '~/notes/todo.md', JSON.stringify(home))
}

/* ================================ A7 ================================ */
console.log('\n[A7] 悬停预检：未命中置灰，命中保持可点')
{
  installFakeWindow({
    existsSet: new Set([`${MIR_REPO}/src/main/foo.ts`]),
    trees: {}
  })
  bootstrapStores({ mirView: true })
  mod.invalidateFileRefExistsCache()

  const missingAnchor = makeAnchor({ 'data-path': 'README.md', title: 'README.md' })
  mod.handleMarkdownLinkHover({ target: { closest: () => missingAnchor } })
  await flushAll()
  check('未命中锚点加了 md-file-ref--missing', missingAnchor.classList.contains('md-file-ref--missing'))
  check('未命中锚点 aria-disabled === "true"', missingAnchor.getAttribute('aria-disabled') === 'true')
  check('未命中锚点 title 改为「文件不存在」', missingAnchor.getAttribute('title') === '文件不存在', missingAnchor.getAttribute('title'))

  const okAnchor = makeAnchor({ 'data-path': 'src/main/foo.ts', title: 'src/main/foo.ts' })
  mod.handleMarkdownLinkHover({ target: { closest: () => okAnchor } })
  await flushAll()
  check('命中锚点未加 md-file-ref--missing', !okAnchor.classList.contains('md-file-ref--missing'))
  check('命中锚点无 aria-disabled', okAnchor.getAttribute('aria-disabled') === null)
  check('命中锚点 title 保持原样', okAnchor.getAttribute('title') === 'src/main/foo.ts', okAnchor.getAttribute('title'))
}

/* ================================ A8 ================================ */
console.log('\n[A8] 点击已置灰锚点：不打开任何文件，只弹一次；mir-file-written 后失效缓存')
{
  const state = {
    existsSet: new Set([`${MIR_REPO}/src/main/foo.ts`]),
    trees: {}
  }
  const calls = installFakeWindow(state)
  const { previewStore } = bootstrapStores({ mirView: true })
  const opened = spyOpenFile(previewStore)
  mod.invalidateFileRefExistsCache()
  mod.resetNotFoundToastDedupe()

  const anchor = makeAnchor({ 'data-path': 'README.md', href: 'README.md' })
  anchor.classList.add(mod.FILE_REF_MISSING_CLASS)
  let prevented = false
  const existsBefore = calls.exists.length
  mod.handleMarkdownLinkClick({
    target: { closest: () => anchor },
    preventDefault: () => {
      prevented = true
    }
  })
  await flushAll()
  check('preventDefault 被调用', prevented)
  check(
    '已置灰锚点点击短路：不再跑一轮解析（fs:exists 调用数为 0 增量）',
    calls.exists.length === existsBefore,
    `${existsBefore} -> ${calls.exists.length}`
  )
  check('已置灰锚点点击不打开预览幕布', opened.length === 0, JSON.stringify(opened))
  check('已置灰锚点点击弹恰好 1 次提示且 force === true', calls.notifications.length === 1 && calls.notifications[0]?.force === true, JSON.stringify(calls.notifications))

  // 文件后来被创建：mir-file-written 让缓存失效，重新探测 → 变可点（去类）
  const probeAnchor = makeAnchor({ 'data-path': 'README.md', title: 'README.md' })
  mod.handleMarkdownLinkHover({ target: { closest: () => probeAnchor } })
  await flushAll()
  check('创建前：锚点被置灰', probeAnchor.classList.contains(mod.FILE_REF_MISSING_CLASS))

  state.existsSet.add(`${WS_CWD}/README.md`)
  globalThis.window.dispatchEvent({ type: 'mir-file-written', detail: { path: `${WS_CWD}/README.md` } })
  mod.handleMarkdownLinkHover({ target: { closest: () => probeAnchor } })
  await flushAll()
  check('mir-file-written 后重新探测：去掉 md-file-ref--missing', !probeAnchor.classList.contains(mod.FILE_REF_MISSING_CLASS))
  check('mir-file-written 后重新探测：清掉 aria-disabled', probeAnchor.getAttribute('aria-disabled') === null)
}

/* ================================ A9 ================================ */
console.log('\n[A9] 右键菜单：访达不用幽灵路径，复制路径保留原文')
{
  const calls = installFakeWindow({
    existsSet: new Set([`${MIR_REPO}/README.md`]),
    trees: { [MIR_REPO]: ['README.md'] }
  })
  bootstrapStores({ mirView: true })
  mod.invalidateFileRefExistsCache()
  mod.resetNotFoundToastDedupe()
  mod.revealInFinder('README.md')
  await flushAll()
  check('revealInFinder 未命中：不调用 showItemInFolder', calls.showItemInFolder.length === 0, JSON.stringify(calls.showItemInFolder))
  check('revealInFinder 未命中：弹一次「文件不存在」', calls.notifications.length === 1, JSON.stringify(calls.notifications))

  mod.copyTargetPath('README.md')
  await flushAll()
  check('copyTargetPath 未命中：复制消息原文（不编造幽灵绝对路径）', calls.clipboard[0] === 'README.md', JSON.stringify(calls.clipboard))

  mod.revealInFinder('src/main/foo.ts')
  await flushAll()
  // 不存在（existsSet 只有 mir/README.md）→ 依然不调 showItemInFolder
  check('revealInFinder 含 `/` 也未命中：不调用 showItemInFolder', calls.showItemInFolder.length === 0, JSON.stringify(calls.showItemInFolder))
}

/* ================================ A10 ================================ */
console.log('\n[A10] R4：显式 Markdown 链接 [x](relative/path.md) 不再静默 no-op')
{
  const calls = installFakeWindow({
    existsSet: new Set([`${MIR_REPO}/docs/guide.md`]),
    trees: {}
  })
  const { previewStore } = bootstrapStores({ mirView: true })
  const opened = spyOpenFile(previewStore)
  mod.invalidateFileRefExistsCache()
  mod.resetNotFoundToastDedupe()

  // 命中：`[text](docs/guide.md)` 应打开预览幕布
  const hitAnchor = makeAnchor({ href: 'docs/guide.md' }, [])
  mod.handleMarkdownLinkClick({
    target: { closest: () => hitAnchor },
    preventDefault: () => {}
  })
  await flushAll()
  check('显式相对链接命中：打开预览幕布', opened.length === 1 && opened[0][0] === `${MIR_REPO}/docs/guide.md`, JSON.stringify(opened))

  // 未命中：应弹「文件不存在」提示而不是静默无操作
  const missAnchor = makeAnchor({ href: 'docs/nope.md' }, [])
  mod.handleMarkdownLinkClick({
    target: { closest: () => missAnchor },
    preventDefault: () => {}
  })
  await flushAll()
  check('显式相对链接未命中：弹提示而非静默无操作', calls.notifications.length === 1 && calls.notifications[0]?.force === true, JSON.stringify(calls.notifications))
  check('显式相对链接未命中：不打开任何文件', opened.length === 1, JSON.stringify(opened))
}

/* ================================ A11 ================================ */
console.log('\n[A11] 阻塞缺陷 1：`./README.md` 端到端 —— 悬停置灰 + 点击只提示不打开')
{
  // 场景与验收方复现一致：Mirai 会话 cwd 无 README.md，但 activeProject(mir) 与 demo 项目都有。
  const calls = installFakeWindow({
    existsSet: new Set([`${MIR_REPO}/README.md`, `${DEMO_REPO}/README.md`]),
    trees: { [MIR_REPO]: ['README.md'], [DEMO_REPO]: ['README.md'] }
  })
  const { previewStore, tabStore } = bootstrapStores({ mirView: true })
  const opened = spyOpenFile(previewStore)
  mod.invalidateFileRefExistsCache()
  mod.resetNotFoundToastDedupe()

  // 解析层：`./README.md` 与 `README.md` 同档，候选只可能是会话 cwd（这里不存在 → 空）
  for (const raw of ['./README.md', '.\\README.md', '././README.md', './README.md:12']) {
    const resolved = await mod.resolveFileCandidates(raw)
    check(
      `resolveFileCandidates(${JSON.stringify(raw)}) 不产生候选（不跨项目兜底）`,
      resolved.candidates.length === 0,
      JSON.stringify(resolved)
    )
    check(
      `resolveFileCandidates(${JSON.stringify(raw)}) 的 fallbackPath 指向会话 cwd`,
      resolved.fallbackPath === `${WS_CWD}/README.md`,
      resolved.fallbackPath
    )
  }

  // 悬停：`./README.md` 必须被置灰
  const hoverAnchor = makeAnchor({ 'data-path': './README.md', href: './README.md', title: './README.md' })
  mod.handleMarkdownLinkHover({ target: { closest: () => hoverAnchor } })
  await flushAll()
  check('悬停 ./README.md 后加了 md-file-ref--missing', hoverAnchor.classList.contains(mod.FILE_REF_MISSING_CLASS))
  check('悬停 ./README.md 后 aria-disabled === "true"', hoverAnchor.getAttribute('aria-disabled') === 'true')

  // 点击（未置灰的同一路径，模拟「悬停未完成就点」）：不打开任何文件 + 恰好 1 次 force toast
  const clickAnchor = makeAnchor({ 'data-path': './README.md', href: './README.md' })
  mod.handleMarkdownLinkClick({
    target: { closest: () => clickAnchor },
    preventDefault: () => {}
  })
  await flushAll()
  check('点击 ./README.md 不打开预览幕布', opened.length === 0, JSON.stringify(opened))
  check('点击 ./README.md 未调用 shell.openPath', calls.openPath.length === 0, JSON.stringify(calls.openPath))
  check('点击 ./README.md 未新增 file 标签', tabStore.getAllTabs('mir-repo').length === 0, JSON.stringify(tabStore.getAllTabs('mir-repo')))
  check(
    '点击 ./README.md 弹恰好 1 次「文件不存在」提示且 force === true',
    calls.notifications.length === 1 &&
      calls.notifications[0]?.force === true &&
      String(calls.notifications[0]?.text ?? '').includes('文件不存在'),
    JSON.stringify(calls.notifications)
  )

  // 已置灰的锚点再点：同样只提示（不跑解析，fs:exists 增量为 0）
  const existsBefore = calls.exists.length
  mod.resetNotFoundToastDedupe()
  mod.handleMarkdownLinkClick({
    target: { closest: () => hoverAnchor },
    preventDefault: () => {}
  })
  await flushAll()
  check('已置灰的 ./README.md 再点击：不再跑一轮解析', calls.exists.length === existsBefore, `${existsBefore} -> ${calls.exists.length}`)
  check('已置灰的 ./README.md 再点击：仍弹 1 次提示', calls.notifications.length === 2, JSON.stringify(calls.notifications))
}

/* ================================ A12 ================================ */
console.log('\n[A12] 非阻塞 2：百分号编码伪协议 `%6aavascript:alert(1)` 解码后短路，不进文件解析')
{
  const calls = installFakeWindow({ existsSet: new Set(), trees: {} })
  const { previewStore } = bootstrapStores({ mirView: true })
  const opened = spyOpenFile(previewStore)
  mod.invalidateFileRefExistsCache()
  mod.resetNotFoundToastDedupe()

  const existsBefore = calls.exists.length
  const pseudoAnchor = makeAnchor({ href: '%6aavascript:alert(1)' }, [])
  mod.handleMarkdownLinkClick({
    target: { closest: () => pseudoAnchor },
    preventDefault: () => {}
  })
  await flushAll()
  check('解码后的伪协议不触发任何 fs:exists 探测', calls.exists.length === existsBefore, `${existsBefore} -> ${calls.exists.length}`)
  check('解码后的伪协议不打开任何文件', opened.length === 0, JSON.stringify(opened))
  check('解码后的伪协议不弹「文件不存在」提示', calls.notifications.length === 0, JSON.stringify(calls.notifications))

  // 对照：真正的相对路径仍然照常解析（不是把所有链接都短路了）
  const realAnchor = makeAnchor({ href: 'docs/nope.md' }, [])
  mod.handleMarkdownLinkClick({
    target: { closest: () => realAnchor },
    preventDefault: () => {}
  })
  await flushAll()
  check('对照：普通相对路径仍会解析并弹提示', calls.notifications.length === 1, JSON.stringify(calls.notifications))
}

/* ================================ A13 ================================ */
console.log('\n[A13] 源码守卫：三处 Markdown 渲染容器的 @mouseover 悬停预检接线')
{
  const guards = [
    'src/renderer/src/components/center/MarkdownPreview.vue',
    'src/renderer/src/components/center/acp/ChatMessage.vue',
    'src/renderer/src/components/center/acp/ToolCallCard.vue'
  ]
  for (const rel of guards) {
    const name = rel.split('/').pop()
    const src = readFileSync(join(root, rel), 'utf8')
    // 只取 <template> 段并去掉 HTML 注释：注释里的字样不能算接线
    const tplMatch = src.match(/<template>([\s\S]*?)<\/template>/)
    const tpl = (tplMatch ? tplMatch[1] : '').replace(/<!--[\s\S]*?-->/g, '')
    const script = src.replace(tplMatch ? tplMatch[1] : '', '')
    check(
      `${name} 模板存在 v-html 渲染容器（守卫目标存在）`,
      /v-html=/.test(tpl),
      tpl.slice(0, 160)
    )
    check(
      `${name} 模板接线 @mouseover="handleMarkdownLinkHover"`,
      /@mouseover="handleMarkdownLinkHover"/.test(tpl),
      '模板缺少 @mouseover 悬停预检接线'
    )
    check(
      `${name} 脚本侧引入 handleMarkdownLinkHover`,
      /handleMarkdownLinkHover/.test(script),
      '脚本未引入 handleMarkdownLinkHover'
    )
  }
}

/* ------------------------------ 收尾 ------------------------------ */
try {
  rmSync(work, { recursive: true, force: true })
} catch {
  /* ignore */
}
console.log(`\nfile-ref-resolve 自检：${passed} 通过 / ${failed} 失败`)
if (failed > 0) process.exit(1)
