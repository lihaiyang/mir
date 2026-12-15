/**
 * 缓存清理（「进程与存储管理器」主进程侧）。
 *
 * 四条铁律（selftest S2 / G4 栅逐条断言）：
 *
 * 1. **Chromium 管理的缓存绝不 rm 目录** —— 只调 session API
 *    （`clearCache()` / `clearCodeCaches()` / `clearStorageData({ storages })`）。
 *    浏览器进程对磁盘缓存有句柄与索引，直接 rm 会让它把索引当成损坏数据。
 *    ⚠️ Electron 44 的 `clearStorageData({ storages })` 只支持
 *    `cookies / filesystem / indexdb / localstorage / shadercache / serviceworkers / cachestorage`
 *    —— **没有** shareddictionary，所以 Shared Dictionary 走 fs（纯解压字典，删了会自动重下）。
 *    同样，Dawn 三个 shader 缓存没有任何 session API，也只能走 fs。
 *
 * 2. **fs 只删白名单路径** —— 每条路径都必须过 `unsafeDeleteReason()`：
 *    在 roots 之内、不是 roots 本身、不是受保护数据（或其祖先 / 内部）。
 *    `cleanCache(ids)` 的 id 白名单校验在 shared 的 `normalizeCleanIds()` 里，
 *    未知 id / 路径穿越 / 长度超限一律**整单拒绝**（不做部分执行）。
 *    第一道栅 shared 的 `isProtectedCleanPath()` 自己就拦住 roots 本身与含 `..` 的路径，
 *    不依赖 cleaner 里的第二道。
 *
 * 3. **占用保护优先于「清干净」** —— mtime < 60s 跳过（可能正在原子写 / 正在下载）、
 *    updater 正在下载整项跳过、热更新保留 active + previous 两版（回滚链）、
 *    插件历史版本每插件保留最新 1 份、worktree 只删「已失效且无活跃 cwd 命中」的。
 *
 * 4. **「读盘失败」不等于「不存在」** —— 靠扫描结果决定「谁不能删」的两个策略
 *    （`hot-versions` 的 active.json / `plugin-versions` 的已装插件集）把读盘失败
 *    （EMFILE / EACCES …）一律当作 **blocked**，blocked 就是不删任何东西。
 *
 * 同一时刻只允许一个 clean 在执行（并发请求返回 `busy: true`，不改任何文件）。
 */
import { session, type Session } from 'electron'
import * as fs from 'node:fs'
import { basename, dirname, join, resolve as resolvePath } from 'node:path'
import {
  WORKTREE_NAME_PREFIX,
  isPathWithinRoots,
  isProtectedCleanPath,
  joinPath,
  normalizeCleanIds,
  normalizeStoragePath,
  type CacheCleanItemResult,
  type CacheCleanResult,
  type CacheCleanSkip,
  type CacheCleanTarget,
  type CacheCleanTargetsResult,
  type StorageCleanMechanism,
  type StorageCleanTier,
  type StorageRoots,
  type StorageSpec
} from '../../shared/resources'
import { invalidateStorageCache, measureStorageSpec, resolveStorageRoots } from './storage'
import { getTabLabelWorkingDirs } from './monitor'
import { getState } from '../acp/sessionManager'
import { getUpdaterInfo } from '../updater'
import { BROWSER_PARTITION } from '../browserDownloads'

/* ------------------------------- 阈值 / 常量 ------------------------------- */

/** 占用保护：最近 60s 内被写过的文件/目录一律跳过（可能正在原子写或正在下载） */
const RECENT_WRITE_GUARD_MS = 60_000
/** 安装 / 解压残留：只清 1 小时前的（正在跑的 git clone / 解压可能刚建目录） */
const INSTALL_TMP_GUARD_MS = 60 * 60 * 1000
/** ingress 缓存：只清 24h 之前的（与 ingress.ts 的 30min 定时清理互补，这里补手工入口） */
const INGRESS_CACHE_GUARD_MS = 24 * 60 * 60 * 1000
/**
 * 清理侧的体积测量时限：比存储表的 3s 宽松 ——
 * 清理是用户主动动作，宁可多等几秒也要把 800MB 级的 Chromium 缓存算准（否则 freedBytes 会偏小）。
 */
const CLEAN_MEASURE_DEADLINE_MS = 15_000
/** 可清理项列表的缓存（避免每次进页面都全量走盘） */
const TARGET_CACHE_TTL_MS = 60_000
/** 同时在算的目标数（measureStorageSpec 内部还有全局闸，这里只是别一次排 21 个队） */
const PLAN_CONCURRENCY = 4

/** Chromium 允许真删的 storages（**白名单**：绝不含 cookies / localstorage / indexdb / filesystem） */
const SAFE_CLEAR_STORAGES = {
  cacheStorage: ['cachestorage', 'serviceworkers'] as Array<'cachestorage' | 'serviceworkers'>,
  shaderCache: ['shadercache'] as Array<'shadercache'>
}

/** Dawn 的三个 WebGPU shader 缓存目录（没有 session API，只能 fs） */
const DAWN_DIR_NAMES = ['DawnCache', 'DawnGraphiteCache', 'DawnWebGPUCache']
/** Chromium 分区里可清理的子目录（只清这些，站点数据一个都不碰） */
const PARTITION_CACHE_DIRS = ['Cache', 'Code Cache', 'Service Worker', 'GPUCache', 'Shared Dictionary']
/** 安装 / 解压临时目录前缀（pluginMarket.ts / plugins.ts / builtinMarketThemes.ts / updater.ts） */
const INSTALL_TMP_PREFIXES = [
  'mir-plugin-git-',
  'mir-market-git-',
  'mir-builtin-theme-',
  'mir-update-'
]
/** 更新缓存的安装包形态（updater.ts: MIR-<version>.zip / .zip.blockmap）；updater.log 永不删 */
const UPDATE_CACHE_FILE_RE = /^MIR-.+\.(zip|zip\.blockmap)$/

/* --------------------------------- 目标表 --------------------------------- */

type CleanStrategy =
  | 'chromium-dir'
  | 'dir'
  | 'dir-children'
  | 'state-tmp'
  | 'update-cache'
  | 'hot-cache'
  | 'install-tmp'
  | 'ingress-cache'
  | 'plugin-versions'
  | 'hot-versions'
  | 'stale-worktrees'

type ChromiumOp = 'clearCache' | 'clearCodeCaches' | 'cacheStorage' | 'shaderCache'

interface CleanTargetDef {
  id: string
  tier: StorageCleanTier
  mechanism: StorageCleanMechanism
  strategy: CleanStrategy
  /**
   * 目标目录：
   * - chromium-dir / dir / dir-children → **整体要清（或要测）的路径**；
   * - 其它策略（enumerates: true）→ **枚举根**，具体删哪些由 plan 逐条算出。
   * chromium 类只用于体积估算，绝不 rm。
   */
  paths?: (roots: StorageRoots) => string[]
  /** true = `paths` 只是枚举根（绝不整体删除），`listCleanTargetPaths()` 会跳过它 */
  enumerates?: true
  /** chromium 类：默认会话还是内嵌浏览器分区 */
  scope?: 'default' | 'browser'
  op?: ChromiumOp
}

/**
 * 可清理项目录表（**唯一真相来源**）。
 *
 * 与 `shared/resources.ts` 的 `buildStorageSpecs()` 的关系：
 * - 表里有同名 spec 的 id（httpCache / codeCache / gpuCache / serviceWorker / sharedDictionary /
 *   mirStateTmp / updateCache / screenshots），路径必须与 spec 一致（selftest G4 断言）；
 * - 表里没有 spec 的 id，是因为它们在磁盘上和别的条目**重叠**（`Partitions/browser/*` 已在
 *   `browserPartitions` 里、`plugins/.versions` 已在 `plugins` 里）——把它们再列进存储表会让
 *   「合计」重复计一遍，所以只在清理表里出现，不进体积表。
 */
export const CLEAN_TARGETS: CleanTargetDef[] = [
  /* ── 安全 · Chromium 默认会话 ─────────────────────────────────────── */
  {
    id: 'httpCache',
    tier: 'safe',
    mechanism: 'chromium',
    strategy: 'chromium-dir',
    scope: 'default',
    op: 'clearCache',
    paths: (r) => [joinPath(r.userData, 'Cache')]
  },
  {
    id: 'codeCache',
    tier: 'safe',
    mechanism: 'chromium',
    strategy: 'chromium-dir',
    scope: 'default',
    op: 'clearCodeCaches',
    paths: (r) => [joinPath(r.userData, 'Code Cache')]
  },
  {
    id: 'gpuCache',
    tier: 'safe',
    mechanism: 'chromium',
    strategy: 'chromium-dir',
    scope: 'default',
    op: 'shaderCache',
    paths: (r) => [joinPath(r.userData, 'GPUCache')]
  },
  {
    id: 'serviceWorker',
    tier: 'safe',
    mechanism: 'chromium',
    strategy: 'chromium-dir',
    scope: 'default',
    op: 'cacheStorage',
    paths: (r) => [joinPath(r.userData, 'Service Worker')]
  },
  {
    id: 'dawnCache',
    tier: 'safe',
    mechanism: 'fs',
    strategy: 'dir',
    paths: (r) => DAWN_DIR_NAMES.map((name) => joinPath(r.userData, name))
  },
  {
    // Electron 44 的 clearStorageData 不支持 shareddictionary → 走 fs
    id: 'sharedDictionary',
    tier: 'safe',
    mechanism: 'fs',
    strategy: 'dir',
    paths: (r) => [joinPath(r.userData, 'Shared Dictionary')]
  },

  /* ── 安全 · 内嵌浏览器分区 persist:browser（最大头，必须走 session API） ── */
  {
    id: 'webviewHttpCache',
    tier: 'safe',
    mechanism: 'chromium',
    strategy: 'chromium-dir',
    scope: 'browser',
    op: 'clearCache',
    paths: (r) => [joinPath(r.userData, 'Partitions', 'browser', 'Cache')]
  },
  {
    id: 'webviewCodeCache',
    tier: 'safe',
    mechanism: 'chromium',
    strategy: 'chromium-dir',
    scope: 'browser',
    op: 'clearCodeCaches',
    paths: (r) => [joinPath(r.userData, 'Partitions', 'browser', 'Code Cache')]
  },
  {
    id: 'webviewServiceWorker',
    tier: 'safe',
    mechanism: 'chromium',
    strategy: 'chromium-dir',
    scope: 'browser',
    op: 'cacheStorage',
    paths: (r) => [joinPath(r.userData, 'Partitions', 'browser', 'Service Worker')]
  },
  {
    id: 'webviewGpuCache',
    tier: 'safe',
    mechanism: 'chromium',
    strategy: 'chromium-dir',
    scope: 'browser',
    op: 'shaderCache',
    paths: (r) => [joinPath(r.userData, 'Partitions', 'browser', 'GPUCache')]
  },
  {
    id: 'webviewDawnCache',
    tier: 'safe',
    mechanism: 'fs',
    strategy: 'dir',
    paths: (r) => DAWN_DIR_NAMES.map((name) => joinPath(r.userData, 'Partitions', 'browser', name))
  },
  {
    id: 'webviewSharedDictionary',
    tier: 'safe',
    mechanism: 'fs',
    strategy: 'dir',
    paths: (r) => [joinPath(r.userData, 'Partitions', 'browser', 'Shared Dictionary')]
  },

  /* ── 安全 · fs ───────────────────────────────────────────────────── */
  {
    // 原子写残留：mtime < 60s 的跳过（可能正在写）
    id: 'mirStateTmp',
    tier: 'safe',
    mechanism: 'fs',
    strategy: 'state-tmp'
  },
  {
    // 只删 MIR-*.zip(.blockmap)，updater.log 等一律保留；updater 正在下载时整项跳过
    id: 'updateCache',
    tier: 'safe',
    mechanism: 'fs',
    strategy: 'update-cache',
    enumerates: true,
    paths: (r) => [joinPath(r.userData, 'update-cache')]
  },
  {
    // core-cache / vendor-cache：每组按版本号保留最新 1 个
    id: 'hotCoreVendorCache',
    tier: 'safe',
    mechanism: 'fs',
    strategy: 'hot-cache',
    enumerates: true,
    paths: (r) => [
      joinPath(r.userData, 'hot-updates', 'core-cache'),
      joinPath(r.userData, 'hot-updates', 'vendor-cache')
    ]
  },
  {
    // 安装 / 解压残留：只删 mtime > 1 小时的
    id: 'installTmp',
    tier: 'safe',
    mechanism: 'fs',
    strategy: 'install-tmp'
  },
  {
    // ingress 缓存：只删超过 24h 的（30min 定时清理的补手工入口）
    id: 'ingressCacheExpired',
    tier: 'safe',
    mechanism: 'fs',
    strategy: 'ingress-cache',
    enumerates: true,
    paths: (r) => [joinPath(r.home, '.mir', 'assistant-workspace', '.ingress-cache')]
  },

  /* ── 谨慎 · confirm（可再生但会丢可感知数据） ─────────────────────── */
  {
    id: 'screenshots',
    tier: 'confirm',
    mechanism: 'fs',
    strategy: 'dir-children',
    paths: (r) => [joinPath(r.home, '.mir', 'screenshots')]
  },
  {
    // 每插件保留最新 1 份；已卸载插件的孤儿目录全删；plugins/<pluginId> 本体永不碰
    id: 'pluginOldVersions',
    tier: 'confirm',
    mechanism: 'fs',
    strategy: 'plugin-versions',
    enumerates: true,
    paths: (r) => [joinPath(r.userData, 'plugins', '.versions')]
  },
  {
    // 必须保留 active.json 的 outRoot 与 previousOutRoot（回滚链），只删更老的版本目录
    id: 'hotOldVersions',
    tier: 'confirm',
    mechanism: 'fs',
    strategy: 'hot-versions',
    enumerates: true,
    paths: (r) => [joinPath(r.userData, 'hot-updates')]
  },
  {
    // 只删「已失效且无活跃 cwd 命中」的 /tmp/mir-wt-*；注册中的 worktree 一律跳过
    id: 'staleWorktrees',
    tier: 'confirm',
    mechanism: 'fs',
    strategy: 'stale-worktrees',
    enumerates: true,
    paths: (r) => [r.worktreeParent]
  }
]

/** 白名单 id 清单（`cleanCache(ids)` 只接受这里面的 id）。 */
export const CLEAN_TARGET_IDS: string[] = CLEAN_TARGETS.map((t) => t.id)

/* ------------------------------- 计划（plan） ------------------------------ */

interface PlannedDeletion {
  path: string
  bytes: number
}

interface TargetPlan {
  id: string
  tier: StorageCleanTier
  mechanism: StorageCleanMechanism
  /** fs 机制：真正会被 rm 的路径 */
  deletions: PlannedDeletion[]
  /** chromium 机制：仅用于体积估算 / 清后复测的目录（**绝不 rm**） */
  measureDirs: string[]
  skips: CacheCleanSkip[]
  estBytes: number
  itemCount: number
  blocked: boolean
  blockedReasonKey?: string
}

function emptyPlan(def: CleanTargetDef): TargetPlan {
  return {
    id: def.id,
    tier: def.tier,
    mechanism: def.mechanism,
    deletions: [],
    measureDirs: [],
    skips: [],
    estBytes: 0,
    itemCount: 0,
    blocked: false
  }
}

async function statSafe(p: string): Promise<fs.Stats | null> {
  try {
    return await fs.promises.lstat(p)
  } catch {
    return null
  }
}

async function readdirSafe(dir: string): Promise<string[]> {
  try {
    return await fs.promises.readdir(dir)
  } catch {
    return []
  }
}

/* -------------------- 「不存在」 vs 「读取失败」的严格探测 ------------------- */

/**
 * 为什么需要这一套：`statSafe` / `readdirSafe` 把**所有**错误都当成「没有」
 * （`null` / `[]`）。对大多数策略这个方向是安全的（读不到就少删，不会多删），
 * 但**两个「靠扫描结果决定谁不能删」的策略不成立**：
 *
 * - `plugin-versions`：`installed = readdir(plugins)`；EMFILE 下 `installed` 空集
 *   → 所有历史归档都被当成「已卸载插件的孤儿」删掉；
 * - `hot-versions`：`keep` 集合来自 `active.json`；lstat 读失败当成「没有 active.json」
 *   → keep 空集 → **active 与 previous 版本目录一起被删**（回滚链当场碎掉）。
 *
 * 所以这两个策略改用 `probeStat` / `probeReaddir`，把三态分清楚：
 * `ok` / `absent`（ENOENT、ENOTDIR：真的不存在，等价于空）/ `error`（读盘失败）。
 * `error` 一律 **blocked** —— 不给 reasonKey 的「猜」比不删危险得多。
 */
type FsProbe<T> =
  | { kind: 'ok'; value: T }
  | { kind: 'absent' }
  | { kind: 'error'; code: string }

/** 等价于「没有这个东西」的 errno（不存在 / 中间层不是目录），不是读取失败。 */
const FS_ABSENT_CODES = new Set(['ENOENT', 'ENOTDIR'])

function errnoCode(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | undefined)?.code
  return typeof code === 'string' && code.length > 0 ? code : 'UNKNOWN'
}

async function probeStat(p: string): Promise<FsProbe<fs.Stats>> {
  try {
    return { kind: 'ok', value: await fs.promises.lstat(p) }
  } catch (err) {
    const code = errnoCode(err)
    return FS_ABSENT_CODES.has(code) ? { kind: 'absent' } : { kind: 'error', code }
  }
}

async function probeReaddir(dir: string): Promise<FsProbe<string[]>> {
  try {
    return { kind: 'ok', value: await fs.promises.readdir(dir) }
  } catch (err) {
    const code = errnoCode(err)
    return FS_ABSENT_CODES.has(code) ? { kind: 'absent' } : { kind: 'error', code }
  }
}

/** probes 读盘失败 → 整项 blocked（后面汇总会清空 deletions，一条都不会删）。 */
function blockOnReadFailure(plan: TargetPlan, reasonKey: string): void {
  plan.blocked = true
  plan.blockedReasonKey = reasonKey
}

/** 复用 storage.ts 的测量（同一套全局并发闸 + 时限），不写第二套走盘逻辑。 */
async function measureDir(dir: string): Promise<{ bytes: number; files: number }> {
  const spec: StorageSpec = {
    id: 'cleanMeasure',
    group: 'other',
    ownership: 'cache',
    root: 'userData',
    match: 'path',
    path: dir
  }
  const entry = await measureStorageSpec(spec, CLEAN_MEASURE_DEADLINE_MS)
  return { bytes: entry.bytes, files: entry.files }
}

/**
 * 这条路径绝对不能删吗？（返回原因码，`null` = 可删）
 *
 * 与 shared 的 `isProtectedCleanPath()` 是一对：那边是「受保护数据」，这边再加
 * 「必须落在 roots 之内 / 不能是 root 本身 / 不能有 `..`」——三层都过才允许删。
 */
function unsafeDeleteReason(p: string, roots: StorageRoots): string | null {
  if (!p || p.includes('\0')) return 'invalid-path'
  if (/(^|[\\/])\.\.([\\/]|$)/.test(p)) return 'traversal'
  if (!isPathWithinRoots(p, roots)) return 'outside-roots'
  const norm = normalizeStoragePath(p)
  const rootList = [roots.userData, roots.home, roots.worktreeParent, roots.temp ?? '']
    .filter((r) => typeof r === 'string' && r.length > 0)
    .map(normalizeStoragePath)
  if (rootList.includes(norm)) return 'root-itself'
  if (isProtectedCleanPath(p, roots)) return 'protected'
  return null
}

/** 把一条待删路径加进计划；不安全的路径只记 skip，绝不进 deletions。 */
function addDeletion(plan: TargetPlan, path: string, bytes: number, roots: StorageRoots): void {
  const reason = unsafeDeleteReason(path, roots)
  if (reason) {
    plan.skips.push({ id: plan.id, reasonKey: 'unsafe-path', path, count: 1 })
    return
  }
  plan.deletions.push({ path, bytes })
}

/** 版本号比较（`0.3.121` vs `0.3.124`；非数字段按 0 处理，缺失段按 0 处理）。 */
function compareVersions(a: string, b: string): number {
  const pa = (a || '').split(/[.\-+_]/).map((s) => Number.parseInt(s, 10))
  const pb = (b || '').split(/[.\-+_]/).map((s) => Number.parseInt(s, 10))
  const len = Math.max(pa.length, pb.length)
  for (let i = 0; i < len; i++) {
    const x = Number.isFinite(pa[i]) ? pa[i] : 0
    const y = Number.isFinite(pb[i]) ? pb[i] : 0
    if (x !== y) return x - y
  }
  return 0
}

/** 从文件名里抠出版本号（`core-0.3.122.tar` → `0.3.122`）。 */
function versionOfName(name: string): string {
  const m = /(\d+(?:\.\d+)+(?:[-.][0-9A-Za-z.]+)?)/.exec(name || '')
  return m ? m[1] : ''
}

/** 插件历史版本的归档时间戳（`<version>-<timestamp>[-n]`）。 */
function stampOfVersionKey(key: string, fallbackMtime: number): number {
  const parts = (key || '').split('-')
  for (let i = parts.length - 1; i >= 0; i--) {
    const n = Number(parts[i])
    if (Number.isFinite(n) && n > 1_000_000_000_000) return n
  }
  return fallbackMtime
}

function updaterBusy(): boolean {
  try {
    return getUpdaterInfo().busy === true
  } catch {
    // 拿不到 updater 状态时按「不忙」处理（否则这个目标永远清不动）；不会因此误删正在写的文件 ——
    // update-cache 里每个文件还有 60s mtime 保护兜底。
    return false
  }
}

/** 活跃会话 / 终端的工作目录（worktree 占用保护用）。 */
function activeWorkingDirs(): string[] {
  const out: string[] = []
  try {
    for (const s of getState().sessions ?? []) {
      if (s?.cwd) out.push(s.cwd)
    }
  } catch {
    /* ACP 状态不可用时降级为「只有终端 cwd」 */
  }
  try {
    for (const dir of getTabLabelWorkingDirs()) if (dir) out.push(dir)
  } catch {
    /* ignore */
  }
  return out
}

/** 某条活跃 cwd 是否命中（或落在）这个目录。 */
function isDirInUse(dir: string, activeDirs: string[]): boolean {
  // 大小写不敏感：macOS 卷默认不区分大小写，渲染进程上报的终端 cwd 可能是 /Users/... 而
  // readdir 拿到的是另一个大小写；不统一小写就会漏判「正在用」而删掉活跃 worktree。
  const d = normalizeStoragePath(dir).toLowerCase()
  for (const raw of activeDirs) {
    const cwd = normalizeStoragePath(raw).toLowerCase()
    if (!cwd) continue
    if (cwd === d || cwd.startsWith(`${d}/`)) return true
  }
  return false
}

/**
 * 这个 `mir-wt-*` 目录还是「活着的」git worktree 吗？
 *
 * 判据（等价于「还在 `git worktree list` 里」且不需要 spawn git）：
 * 1. `<dir>/.git` 是文件，内容为 `gitdir: <mainRepo>/.git/worktrees/<name>`；
 * 2. 该 gitdir 目录存在（main repo 没 prune 掉它）；
 * 3. `<gitdir>/gitdir` 反向指针指向本目录（git 自己写的绑定关系）。
 *
 * 任何一步拿不准都返回 `true`（保守：宁可不清）。
 */
async function isRegisteredWorktree(dir: string): Promise<boolean> {
  const dotGit = join(dir, '.git')
  const st = await statSafe(dotGit)
  if (!st) return false // 连 .git 都没有 → 残留目录，不是注册中的 worktree
  if (st.isDirectory()) return true // 独立仓库（不是 managed worktree）→ 保守跳过
  let text = ''
  try {
    text = await fs.promises.readFile(dotGit, 'utf8')
  } catch {
    return true
  }
  const m = /^gitdir:\s*(.+)$/m.exec(text)
  if (!m) return true
  const gitdir = resolvePath(dir, m[1].trim())
  const gst = await statSafe(gitdir)
  if (!gst) return false // main repo 已 prune → 失效 worktree，可清
  let back = ''
  try {
    back = await fs.promises.readFile(join(gitdir, 'gitdir'), 'utf8')
  } catch {
    return true
  }
  const backPath = normalizeStoragePath(resolvePath(dir, back.trim())).toLowerCase()
  return backPath.startsWith(normalizeStoragePath(dir).toLowerCase())
}

/* ------------------------------ 各策略的 plan ----------------------------- */

async function planFor(def: CleanTargetDef, roots: StorageRoots, now: number): Promise<TargetPlan> {
  const plan = emptyPlan(def)
  const userData = roots.userData

  switch (def.strategy) {
    /* ── Chromium：只测量，绝不 rm ─────────────────────────────────── */
    case 'chromium-dir': {
      for (const dir of def.paths?.(roots) ?? []) {
        const st = await statSafe(dir)
        if (!st) continue
        plan.measureDirs.push(dir)
        const m = st.isDirectory() ? await measureDir(dir) : { bytes: st.size, files: 1 }
        plan.estBytes += m.bytes
        plan.itemCount += m.files
      }
      break
    }

    /* ── 整目录删除（Dawn / Shared Dictionary） ────────────────────── */
    case 'dir': {
      for (const p of def.paths?.(roots) ?? []) {
        const st = await statSafe(p)
        if (!st) continue
        const m = st.isDirectory() ? await measureDir(p) : { bytes: st.size, files: 1 }
        addDeletion(plan, p, m.bytes, roots)
      }
      break
    }

    /* ── 只删目录里的子项（screenshots：保留目录本身，避免 mkdir 竞态） ── */
    case 'dir-children': {
      for (const dir of def.paths?.(roots) ?? []) {
        for (const name of await readdirSafe(dir)) {
          const p = join(dir, name)
          const st = await statSafe(p)
          if (!st) continue
          const m = st.isDirectory() ? await measureDir(p) : { bytes: st.size, files: 1 }
          addDeletion(plan, p, m.bytes, roots)
        }
      }
      break
    }

    /* ── mir-state.json.tmp-*：mtime < 60s 跳过（可能正在原子写） ───── */
    case 'state-tmp': {
      for (const name of await readdirSafe(userData)) {
        if (!name.startsWith('mir-state.json.tmp-')) continue
        const p = join(userData, name)
        const st = await statSafe(p)
        if (!st || st.isDirectory()) continue
        if (now - st.mtimeMs < RECENT_WRITE_GUARD_MS) {
          plan.skips.push({ id: plan.id, reasonKey: 'recent-write', path: p, count: 1 })
          continue
        }
        addDeletion(plan, p, st.size, roots)
      }
      break
    }

    /* ── update-cache：只删 MIR-*.zip(.blockmap)，保留 updater.log ──── */
    case 'update-cache': {
      if (updaterBusy()) {
        plan.blocked = true
        plan.blockedReasonKey = 'download-in-progress'
        break
      }
      const dir = def.paths?.(roots)?.[0] ?? ''
      for (const name of await readdirSafe(dir)) {
        if (!UPDATE_CACHE_FILE_RE.test(name)) continue
        const p = join(dir, name)
        const st = await statSafe(p)
        if (!st || st.isDirectory()) continue
        if (now - st.mtimeMs < RECENT_WRITE_GUARD_MS) {
          plan.skips.push({ id: plan.id, reasonKey: 'recent-write', path: p, count: 1 })
          continue
        }
        addDeletion(plan, p, st.size, roots)
      }
      break
    }

    /* ── hot-updates/{core-cache,vendor-cache}：每组保留最新 1 个 ──── */
    case 'hot-cache': {
      for (const dir of def.paths?.(roots) ?? []) {
        const items: Array<{ path: string; bytes: number; version: string; mtime: number }> = []
        for (const name of await readdirSafe(dir)) {
          const p = join(dir, name)
          const st = await statSafe(p)
          if (!st) continue
          const m = st.isDirectory() ? await measureDir(p) : { bytes: st.size, files: 1 }
          items.push({
            path: p,
            bytes: m.bytes,
            version: versionOfName(name),
            mtime: st.mtimeMs
          })
        }
        // 版本号降序（同版本按 mtime 降序）→ 第 1 个保留
        items.sort((a, b) => {
          const v = compareVersions(b.version, a.version)
          return v !== 0 ? v : b.mtime - a.mtime
        })
        for (const item of items.slice(1)) addDeletion(plan, item.path, item.bytes, roots)
      }
      break
    }

    /* ── 安装 / 解压残留：只删 mtime > 1h 的 ───────────────────────── */
    case 'install-tmp': {
      const tempDir = roots.temp
      if (!tempDir) break // 没有注入 temp root → 该项无事可做
      for (const name of await readdirSafe(tempDir)) {
        if (!INSTALL_TMP_PREFIXES.some((prefix) => name.startsWith(prefix))) continue
        const p = join(tempDir, name)
        const st = await statSafe(p)
        if (!st) continue
        // updater 正在下载时，mir-update-* 可能正被写
        if (name.startsWith('mir-update-') && updaterBusy()) {
          plan.skips.push({ id: plan.id, reasonKey: 'download-in-progress', path: p, count: 1 })
          continue
        }
        if (now - st.mtimeMs < INSTALL_TMP_GUARD_MS) {
          plan.skips.push({ id: plan.id, reasonKey: 'not-expired', path: p, count: 1 })
          continue
        }
        const m = st.isDirectory() ? await measureDir(p) : { bytes: st.size, files: 1 }
        addDeletion(plan, p, m.bytes, roots)
      }
      break
    }

    /* ── ingress 缓存：只删超过 24h 的 ─────────────────────────────── */
    case 'ingress-cache': {
      const dir = def.paths?.(roots)?.[0] ?? ''
      for (const name of await readdirSafe(dir)) {
        if (!name.endsWith('.json')) continue
        const p = join(dir, name)
        const st = await statSafe(p)
        if (!st || st.isDirectory()) continue
        if (now - st.mtimeMs < INGRESS_CACHE_GUARD_MS) {
          plan.skips.push({ id: plan.id, reasonKey: 'not-expired', path: p, count: 1 })
          continue
        }
        addDeletion(plan, p, st.size, roots)
      }
      break
    }

    /* ── 插件历史版本：每插件保留最新 1 份 + 已卸载插件的孤儿目录全清 ── */
    case 'plugin-versions': {
      const pluginsDir = joinPath(userData, 'plugins')
      const versionsRoot = join(pluginsDir, '.versions')
      // ⚠️ 读盘失败 ≠「插件全卸载了」：installed 空集会让**所有**历史归档变孤儿。
      // 所以先探两棵目录，任何 error 直接整项 blocked（不删任何东西）。
      const installedProbe = await probeReaddir(pluginsDir)
      if (installedProbe.kind === 'error') {
        blockOnReadFailure(plan, 'plugin-scan-failed')
        break
      }
      const versionsProbe = await probeReaddir(versionsRoot)
      if (versionsProbe.kind === 'error') {
        blockOnReadFailure(plan, 'plugin-scan-failed')
        break
      }
      // 真正的「不存在 / 为空」→ 正常空集（没装插件 = 归档都是孤儿；没归档 = 无事可做）
      const installed = new Set(
        (installedProbe.kind === 'ok' ? installedProbe.value : []).filter((name) => !name.startsWith('.'))
      )
      const pluginIds = versionsProbe.kind === 'ok' ? versionsProbe.value : []
      for (const pluginId of pluginIds) {
        if (plan.blocked) break
        if (pluginId.startsWith('.')) continue
        const pluginVersionsDir = join(versionsRoot, pluginId)
        const stProbe = await probeStat(pluginVersionsDir)
        if (stProbe.kind === 'error') {
          blockOnReadFailure(plan, 'plugin-scan-failed')
          break
        }
        if (stProbe.kind === 'absent' || !stProbe.value.isDirectory()) continue
        const keysProbe = await probeReaddir(pluginVersionsDir)
        if (keysProbe.kind === 'error') {
          blockOnReadFailure(plan, 'plugin-scan-failed')
          break
        }
        const keys: Array<{ key: string; path: string; bytes: number; stamp: number }> = []
        for (const key of keysProbe.kind === 'ok' ? keysProbe.value : []) {
          if (key.startsWith('.')) continue
          const p = join(pluginVersionsDir, key)
          const kProbe = await probeStat(p)
          if (kProbe.kind === 'error') {
            blockOnReadFailure(plan, 'plugin-scan-failed')
            break
          }
          if (kProbe.kind === 'absent' || !kProbe.value.isDirectory()) continue
          const m = await measureDir(p)
          keys.push({
            key,
            path: p,
            bytes: m.bytes,
            stamp: stampOfVersionKey(key, kProbe.value.mtimeMs)
          })
        }
        if (plan.blocked) break
        // 插件已卸载 → 整个插件的历史版本都是孤儿；仍在用 → 保留最新 1 份
        const orphans = !installed.has(pluginId)
        keys.sort((a, b) => b.stamp - a.stamp)
        for (const item of orphans ? keys : keys.slice(1)) {
          addDeletion(plan, item.path, item.bytes, roots)
        }
      }
      break
    }

    /* ── 热更新历史版本：保留 active.outRoot + previousOutRoot ──────── */
    case 'hot-versions': {
      const hotDir = def.paths?.(roots)?.[0] ?? ''
      const activePath = join(hotDir, 'active.json')
      // ⚠️ lstat 读盘失败（EMFILE / EACCES …）绝不能当成「没有 active.json」：
      // keep 会变空集 → active + previous 两个版本目录一起被删，回滚链当场碎掉。
      const activeProbe = await probeStat(activePath)
      if (activeProbe.kind === 'error') {
        blockOnReadFailure(plan, 'hot-scan-failed')
        break
      }
      const hotDirProbe = await probeReaddir(hotDir)
      if (hotDirProbe.kind === 'error') {
        blockOnReadFailure(plan, 'hot-scan-failed')
        break
      }
      const keep = new Set<string>()
      if (activeProbe.kind === 'ok') {
        let parsed: { outRoot?: string; previousOutRoot?: string } | null = null
        try {
          parsed = JSON.parse(await fs.promises.readFile(activePath, 'utf8')) as {
            outRoot?: string
            previousOutRoot?: string
          }
        } catch {
          parsed = null
        }
        if (!parsed) {
          // active.json 存在但读不出来 → 判断不了回滚链，整项跳过
          plan.blocked = true
          plan.blockedReasonKey = 'hot-active-unreadable'
          break
        }
        /**
         * 用「父目录 == 本 hot-updates（大小写不敏感）+ 目录名」比对，**不能直接比整条路径**：
         * macOS 卷大小写不敏感，active.json 里写的可能是 `.../mir/hot-updates/0.3.124`，
         * 而 `app.getPath('userData')` 这边是 `.../MIR/hot-updates/0.3.124` ——
         * 直接比字符串会把**正在生效的版本当成「更老的」删掉**（回滚链当场碎掉）。
         */
        const hotDirLower = normalizeStoragePath(hotDir).toLowerCase()
        const unresolved: string[] = []
        // outRoot 是 active.json 的必需字段（updater.ts 自己就要求它非空）；
        // previousOutRoot 可缺省（第一次热更就没有上一版）—— 但给了就必须能解析。
        const candidates: Array<{ raw: unknown; required: boolean }> = [
          { raw: parsed.outRoot, required: true },
          { raw: parsed.previousOutRoot, required: false }
        ]
        for (const { raw, required } of candidates) {
          if (raw === undefined || raw === null || raw === '') {
            if (required) unresolved.push('<missing>')
            continue
          }
          if (typeof raw !== 'string') {
            unresolved.push(String(raw))
            continue
          }
          const norm = normalizeStoragePath(raw)
          const parent = normalizeStoragePath(dirname(norm)).toLowerCase()
          const name = basename(norm)
          if (name && parent === hotDirLower) {
            keep.add(name.toLowerCase())
          } else {
            // 例如 `hot-updates/0.3.124/main`（多了/少了层级）：解析不出目录名
            unresolved.push(raw)
          }
        }
        // ⚠️ 解析不出目录名 → 过去会退化成「无保护」（keep 空集 = 所有版本目录可删）
        if (unresolved.length > 0) {
          plan.blocked = true
          plan.blockedReasonKey = 'hot-outroot-unresolved'
          break
        }
      }
      // active.json 不存在（ENOENT）= 当前没有生效的增量包 → 没有回滚链需要保护
      for (const name of hotDirProbe.kind === 'ok' ? hotDirProbe.value : []) {
        const p = join(hotDir, name)
        const stProbe = await probeStat(p)
        if (stProbe.kind === 'error') {
          blockOnReadFailure(plan, 'hot-scan-failed')
          break
        }
        if (stProbe.kind === 'absent' || !stProbe.value.isDirectory()) continue
        if (!/^\d+\.\d+/.test(name)) continue // 只认版本目录（core-cache / vendor-cache 走另一项）
        if (keep.has(name.toLowerCase())) continue
        const m = await measureDir(p)
        addDeletion(plan, p, m.bytes, roots)
      }
      break
    }

    /* ── 失效 worktree：排除「git 注册中」与「活跃 cwd 命中」 ───────── */
    case 'stale-worktrees': {
      const parent = roots.worktreeParent
      const activeDirs = activeWorkingDirs()
      for (const name of await readdirSafe(parent)) {
        if (!name.startsWith(WORKTREE_NAME_PREFIX)) continue
        const dir = join(parent, name)
        const st = await statSafe(dir)
        if (!st?.isDirectory()) continue
        if (isDirInUse(dir, activeDirs)) {
          plan.skips.push({ id: plan.id, reasonKey: 'worktree-in-use', path: dir, count: 1 })
          continue
        }
        if (await isRegisteredWorktree(dir)) {
          plan.skips.push({ id: plan.id, reasonKey: 'worktree-registered', path: dir, count: 1 })
          continue
        }
        const m = await measureDir(dir)
        addDeletion(plan, dir, m.bytes, roots)
      }
      break
    }
  }

  /* ── 汇总（deletions 与 measureDirs 已在各策略里分别填好） ─────────── */
  if (def.mechanism === 'fs') {
    plan.estBytes = plan.deletions.reduce((sum, d) => sum + d.bytes, 0)
    plan.itemCount = plan.deletions.length
  }
  if (plan.blocked) {
    // 铁律：blocked ⇒ 一条都不删（结构上也保证：plan 里不留任何待删路径）
    plan.deletions = []
    plan.measureDirs = []
    plan.estBytes = 0
    plan.itemCount = 0
  }
  return plan
}

/* --------------------------------- 执行 ---------------------------------- */

function sessionFor(scope: 'default' | 'browser'): Session {
  if (scope === 'browser') return session.fromPartition(BROWSER_PARTITION, { cache: true })
  return session.defaultSession
}

interface ExecOutcome {
  freedBytes: number
  removedCount: number
  errors: string[]
}

/**
 * Chromium 类：只调 session API，**绝不 rm**。
 *
 * `storages` 只允许 `SAFE_CLEAR_STORAGES` 里的值 —— 没有 cookies / localstorage /
 * indexdb / filesystem，删了会掉登录态与站点数据。
 */
async function executeChromium(plan: TargetPlan, def: CleanTargetDef): Promise<ExecOutcome> {
  const before = plan.estBytes
  const sess = sessionFor(def.scope ?? 'default')
  switch (def.op) {
    case 'clearCache':
      await sess.clearCache()
      break
    case 'clearCodeCaches':
      await sess.clearCodeCaches({})
      break
    case 'cacheStorage':
      await sess.clearStorageData({ storages: [...SAFE_CLEAR_STORAGES.cacheStorage] })
      break
    case 'shaderCache':
      await sess.clearStorageData({ storages: [...SAFE_CLEAR_STORAGES.shaderCache] })
      break
    default:
      throw new Error(`unknown chromium op: ${String(def.op)}`)
  }
  // 释放量 = 清理前后体积差（Chromium 可能仍持有部分文件句柄，差值比「估算值」更诚实）
  let after = 0
  for (const dir of plan.measureDirs) after += (await measureDir(dir)).bytes
  return {
    freedBytes: Math.max(0, before - after),
    removedCount: plan.itemCount,
    errors: []
  }
}

async function executeFs(plan: TargetPlan): Promise<ExecOutcome> {
  let freed = 0
  let removed = 0
  const errors: string[] = []
  for (const item of plan.deletions) {
    try {
      await fs.promises.rm(item.path, { recursive: true, force: true })
      freed += item.bytes
      removed += 1
    } catch (err) {
      errors.push(`${item.path}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  return { freedBytes: freed, removedCount: removed, errors }
}

/* ------------------------------- 对外入口 -------------------------------- */

let cleaning = false
let targetCache: { at: number; result: CacheCleanTargetsResult } | null = null

/** 清理后必须让「可清理项」缓存失效，否则页面拿到的还是旧体积。 */
export function invalidateCleanTargetCache(): void {
  targetCache = null
}

/** 测试用：清掉「正在清理」标志（正常流程由 finally 复位）。 */
export function __resetCleanerForTest(): void {
  cleaning = false
  targetCache = null
}

async function mapLimit<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let cursor = 0
  const size = Math.max(1, Math.min(limit, items.length))
  const runners: Promise<void>[] = []
  for (let i = 0; i < size; i++) {
    runners.push(
      (async () => {
        for (;;) {
          const index = cursor++
          if (index >= items.length) return
          results[index] = await worker(items[index], index)
        }
      })()
    )
  }
  await Promise.all(runners)
  return results
}

/**
 * 扫描每个可清理项的「预计可释放字节数」。
 *
 * 与 `cleanCache()` 共用同一套 plan（同一份占用保护判断），所以
 * 「UI 说清 12 项、实际清 11 项」这种漂移不会发生：清完立刻复扫即可对齐。
 */
export async function scanCleanTargets(
  options: { roots?: StorageRoots; now?: number } = {}
): Promise<CacheCleanTargetsResult> {
  const startedAt = Date.now()
  if (!options.roots && targetCache && startedAt - targetCache.at < TARGET_CACHE_TTL_MS) {
    return { ...targetCache.result, scannedAt: targetCache.result.scannedAt }
  }
  const roots = options.roots ?? resolveStorageRoots()
  const now = options.now ?? Date.now()

  const plans = await mapLimit(CLEAN_TARGETS, PLAN_CONCURRENCY, (def) => planFor(def, roots, now))
  const targets: CacheCleanTarget[] = plans.map((plan) => {
    const target: CacheCleanTarget = {
      id: plan.id,
      tier: plan.tier,
      mechanism: plan.mechanism,
      estBytes: plan.estBytes,
      itemCount: plan.itemCount,
      noteKey: `settingsV2.resources.storage.clean.note.${plan.id}`
    }
    if (plan.blocked) {
      target.blocked = true
      target.blockedReasonKey = plan.blockedReasonKey ?? 'blocked'
    }
    return target
  })

  const result: CacheCleanTargetsResult = {
    targets,
    scannedAt: startedAt,
    scanMs: Date.now() - startedAt
  }
  if (!options.roots) targetCache = { at: Date.now(), result }
  return result
}

/**
 * 执行清理。
 *
 * 入参 `ids` 会被白名单校验：任何未知 id / 路径穿越字符都会让**整单**被拒绝
 * （`ok: false` + `error`，一个文件都不动）。
 */
export async function cleanCache(
  ids: unknown,
  options: { roots?: StorageRoots; now?: number } = {}
): Promise<CacheCleanResult> {
  const startedAt = Date.now()
  const empty = (extra: Partial<CacheCleanResult>): CacheCleanResult => ({
    ok: false,
    freedBytes: 0,
    items: [],
    skipped: [],
    ranAt: startedAt,
    durationMs: Date.now() - startedAt,
    ...extra
  })

  if (cleaning) return empty({ busy: true, error: 'busy' })

  const { ids: cleanIds, rejected } = normalizeCleanIds(ids, CLEAN_TARGET_IDS)
  if (rejected.length > 0) {
    return empty({ error: `rejected ids: ${rejected.join(', ')}` })
  }
  if (cleanIds.length === 0) return empty({ error: 'empty ids' })

  cleaning = true
  const roots = options.roots ?? resolveStorageRoots()
  const now = options.now ?? Date.now()
  const result: CacheCleanResult = {
    ok: true,
    freedBytes: 0,
    items: [],
    skipped: [],
    ranAt: startedAt,
    durationMs: 0
  }

  try {
    for (const id of cleanIds) {
      const def = CLEAN_TARGETS.find((t) => t.id === id)
      if (!def) continue
      try {
        const plan = await planFor(def, roots, now)
        result.skipped.push(...plan.skips)
        const item: CacheCleanItemResult = {
          id,
          ok: true,
          freedBytes: 0,
          removedCount: 0,
          skippedCount: plan.skips.length
        }
        if (plan.blocked) {
          item.skippedCount = Math.max(1, plan.skips.length)
          result.skipped.push({
            id,
            reasonKey: plan.blockedReasonKey ?? 'blocked',
            count: 1
          })
          result.items.push(item)
          continue
        }
        const outcome =
          def.mechanism === 'chromium' ? await executeChromium(plan, def) : await executeFs(plan)
        item.freedBytes = outcome.freedBytes
        item.removedCount = outcome.removedCount
        if (outcome.errors.length > 0) {
          item.ok = false
          item.error = outcome.errors.join('; ')
          result.ok = false
        }
        result.freedBytes += outcome.freedBytes
        result.items.push(item)
      } catch (err) {
        result.ok = false
        result.items.push({
          id,
          ok: false,
          freedBytes: 0,
          removedCount: 0,
          skippedCount: 0,
          error: err instanceof Error ? err.message : String(err)
        })
      }
    }
  } finally {
    cleaning = false
    // 让页面重扫时拿到新的体积（体积表 + 可清理项两处缓存都要失效）
    invalidateStorageCache()
    invalidateCleanTargetCache()
    result.durationMs = Date.now() - startedAt
  }

  return result
}

/**
 * 供 selftest / 审计用：把所有可清理项**整体会被清掉**的路径列出来（G4/S2 栅逐条过保护检查）。
 *
 * `enumerates: true` 的项（如 hot-updates / plugins/.versions / /tmp）不在此列 ——
 * 它们是枚举根，具体删除项由 plan 逐条算出，每条都会再过一次 `unsafeDeleteReason()`。
 */
export function listCleanTargetPaths(roots: StorageRoots): Array<{ id: string; path: string }> {
  const out: Array<{ id: string; path: string }> = []
  for (const def of CLEAN_TARGETS) {
    if (def.enumerates) continue
    for (const p of def.paths?.(roots) ?? []) out.push({ id: def.id, path: p })
  }
  return out
}

/** 供 selftest 断言：Chromium 类允许传的 storages 全集（不含 cookies / localstorage / indexdb / filesystem）。 */
export const __CLEAR_STORAGES_FOR_TEST = SAFE_CLEAR_STORAGES
/** 供 selftest 断言：Chromium 分区里被清理的子目录白名单。 */
export const __PARTITION_CACHE_DIRS_FOR_TEST = PARTITION_CACHE_DIRS
