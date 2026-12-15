/**
 * 存储体积采集（「进程与存储管理器」主进程侧）。
 *
 * 性能约束（上一轮性能优化不能被吃回去）：
 * - **全异步**：只用 `fs.promises`，绝不 `readdirSync` / `statSync` 递归阻塞主线程；
 * - **有界并发**：目录层级按 DIR_CONCURRENCY、文件 stat 按 FILE_CONCURRENCY、条目按
 *   ENTRY_CONCURRENCY 限流，避免 EMFILE 与 IO 抖动；
 * - **可取消/可超时**：单个条目有 ENTRY_DEADLINE_MS 的时限，超时先给「已统计到的部分结果」
 *   并标记 `partial: true`，UI 显示「统计中」而不是卡住整页；
 * - **结果缓存**：CACHE_TTL_MS 内复用上次结果，手动刷新才强制重算；有 partial 条目时用更短的 TTL；
 * - **不跟随符号链接**：递归时跳过 symlink，既避免环也避免把同一份数据算两遍。
 *
 * 路径全部运行时从 `app.getPath(...)` + `shared/resources.ts` 的共享常量推导
 * （见 `buildStorageSpecs`），本文件不写死任何绝对路径。
 * 特别注意：worktree 的父目录用 `WORKTREE_PARENT_DIR`（= /tmp，与 worktree.ts 同源），
 * **不能**用 `os.tmpdir()` —— macOS 上那是 /var/folders/<...>/T，永远命中不到 worktree。
 */
import { app } from 'electron'
import * as fs from 'node:fs'
import { join } from 'node:path'
import {
  WORKTREE_PARENT_DIR,
  buildStorageGroups,
  buildStorageSpecs,
  buildUnknownMirSpecs,
  joinPath,
  type StorageEntry,
  type StorageProgress,
  type StorageRoots,
  type StorageScanResult,
  type StorageSpec,
  type StorageTotals
} from '../../shared/resources'

/** 单个条目（目录）的统计时限：超时先给部分结果 */
const ENTRY_DEADLINE_MS = 3000
const DIR_CONCURRENCY = 8
const FILE_CONCURRENCY = 48
const ENTRY_CONCURRENCY = 3
/** 完整结果的缓存时长 */
const CACHE_TTL_MS = 60_000
/** 含 partial 条目的结果缓存时长（短一些，尽快自愈） */
const PARTIAL_CACHE_TTL_MS = 10_000

export type { StorageProgress, StorageScanResult }

interface CacheState {
  at: number
  ttl: number
  result: StorageScanResult
}

let cache: CacheState | null = null

/** 自测 / 手动刷新用：清掉缓存。 */
export function invalidateStorageCache(): void {
  cache = null
}

function resolveRoots(): StorageRoots {
  const userData = app.getPath('userData')
  const home = app.getPath('home')
  // worktree 的父目录用共享常量（与 worktree.ts 同源），**不能用 os.tmpdir()**：
  // macOS 上 os.tmpdir() 是 /var/folders/<...>/T，而 worktree 实际落在 /tmp 下。
  // temp 只被「缓存清理」用于扫安装/解压残留（例如 mir-plugin-git-*），体积表不用它。
  return { userData, home, worktreeParent: WORKTREE_PARENT_DIR, temp: app.getPath('temp') }
}

/**
 * 对外暴露 roots 推导（缓存清理与体积表**必须用同一套根**，否则
 * 体积表说 0 B、清理却说有东西，或反之）。
 */
export function resolveStorageRoots(): StorageRoots {
  return resolveRoots()
}

/* --------------------------- 并发受控的 mapLimit --------------------------- */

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

/* ------------------------------- 目录递归统计 ------------------------------- */

/**
 * 全局信号量闸。
 *
 * 为什么不能用「每个 walk 各自限流」就完事：ENTRY_CONCURRENCY(3) 个条目同时在扫时，
 * 各自的 FILE_CONCURRENCY(48) 会叠加成 144 个并发 lstat（实测峰值 51+），
 * 「有界并发」就名存实亡了。所以 readdir / lstat 各有一把**全局**闸，
 * 无论同时扫几个条目，在飞的 fs 调用数都不会超过上限。
 *
 * 实现要点：名额在 release 时**直接移交**给下一个等待者（active 不变），
 * 避免「先减再唤醒」被插队导致瞬时超限。
 */
function createGate(limit: number): () => Promise<() => void> {
  let active = 0
  const waiters: Array<() => void> = []
  const release = (): void => {
    const next = waiters.shift()
    if (next) next()
    else active -= 1
  }
  return async function enter(): Promise<() => void> {
    if (active < limit) {
      active += 1
      return release
    }
    await new Promise<void>((resolve) => waiters.push(resolve))
    return release
  }
}

/** readdir 全局闸：最多 DIR_CONCURRENCY 个目录同时在读 */
const dirGate = createGate(DIR_CONCURRENCY)
/** lstat 全局闸：最多 FILE_CONCURRENCY 个文件同时在 stat */
const fileGate = createGate(FILE_CONCURRENCY)

interface WalkResult {
  bytes: number
  files: number
  partial: boolean
}

/**
 * 广度优先递归统计一个目录。
 *
 * 层级推进（每一层内的目录 readdir 并发、文件 lstat 并发），任一处越过 deadline
 * 就把 `partial` 置真并停止继续下钻，已统计到的字节数照常返回。
 */
async function walkDirectory(root: string, deadline: number): Promise<WalkResult> {
  const state: WalkResult = { bytes: 0, files: 0, partial: false }
  let frontier: string[] = [root]

  while (frontier.length > 0) {
    if (Date.now() > deadline) {
      state.partial = true
      break
    }
    const dirs = frontier
    frontier = []

    const listings = await mapLimit<string, fs.Dirent[]>(dirs, DIR_CONCURRENCY, async (dir) => {
      const release = await dirGate()
      try {
        return await fs.promises.readdir(dir, { withFileTypes: true })
      } catch {
        // EACCES / ENOENT / ENOTDIR：跳过这个目录，不影响整体
        return [] as fs.Dirent[]
      } finally {
        release()
      }
    })

    const files: string[] = []
    for (let i = 0; i < listings.length; i++) {
      const dir = dirs[i]
      for (const entry of listings[i]) {
        // 符号链接一律跳过：既不跟随（防环），也不把它当普通文件计数
        if (entry.isSymbolicLink()) continue
        const full = join(dir, entry.name)
        if (entry.isDirectory()) frontier.push(full)
        else if (entry.isFile()) files.push(full)
      }
    }

    if (files.length === 0) continue

    await mapLimit<string, void>(files, FILE_CONCURRENCY, async (file) => {
      if (Date.now() > deadline) {
        state.partial = true
        return
      }
      const release = await fileGate()
      try {
        const st = await fs.promises.lstat(file)
        if (st.isFile()) {
          state.bytes += st.size
          state.files += 1
        }
      } catch {
        // 并发删除（acp-chats 会不断写/删）/ 权限不足：忽略
      } finally {
        release()
      }
    })
  }

  return state
}

/* --------------------------------- 条目测量 -------------------------------- */

function emptyEntry(spec: StorageSpec): StorageEntry {
  return { ...spec, exists: false, bytes: 0, files: 0, partial: false }
}

async function measureSpec(spec: StorageSpec, deadline: number): Promise<StorageEntry> {
  const base = emptyEntry(spec)
  if (!spec.path) return { ...base, error: 'no-path' }

  try {
    /* ── 前缀聚合（mir-state.json.tmp-* / /tmp/mir-wt*） ── */
    if (spec.match === 'prefix') {
      let names: string[] = []
      try {
        names = await fs.promises.readdir(spec.path)
      } catch {
        return base
      }
      const prefix = spec.prefix ?? ''
      const hits = names.filter((name) => name.startsWith(prefix))
      if (hits.length === 0) return base
      let bytes = 0
      let files = 0
      let partial = false
      for (const name of hits) {
        const full = join(spec.path, name)
        let st: fs.Stats
        const releaseHit = await fileGate()
        try {
          st = await fs.promises.lstat(full)
        } catch {
          continue
        } finally {
          releaseHit()
        }
        if (st.isSymbolicLink()) continue
        if (st.isDirectory()) {
          const r = await walkDirectory(full, deadline)
          bytes += r.bytes
          files += r.files
          partial = partial || r.partial
        } else if (st.isFile()) {
          bytes += st.size
          files += 1
        }
      }
      return { ...base, exists: true, bytes, files, partial }
    }

    /* ── 单一路径 ── */
    let st: fs.Stats
    const releaseRoot = await fileGate()
    try {
      st = await fs.promises.lstat(spec.path)
    } catch {
      return base
    } finally {
      releaseRoot()
    }
    if (st.isSymbolicLink()) return { ...base, exists: true }
    if (st.isFile()) return { ...base, exists: true, bytes: st.size, files: 1 }
    if (st.isDirectory()) {
      const r = await walkDirectory(spec.path, deadline)
      return { ...base, exists: true, bytes: r.bytes, files: r.files, partial: r.partial }
    }
    return { ...base, exists: true }
  } catch (err) {
    return { ...base, error: err instanceof Error ? err.message : String(err) }
  }
}

async function listTopLevel(dir: string): Promise<string[]> {
  try {
    return await fs.promises.readdir(dir)
  } catch {
    return []
  }
}

/**
 * 对外暴露单条目测量（缓存清理复用它，避免第二套走盘逻辑）：
 * 同样走全局 dirGate / fileGate 与 ENTRY_DEADLINE_MS 时限，不会把 IO 打满。
 */
export async function measureStorageSpec(
  spec: StorageSpec,
  deadlineMs: number = ENTRY_DEADLINE_MS
): Promise<StorageEntry> {
  return measureSpec(spec, Date.now() + deadlineMs)
}

/* --------------------------------- 对外入口 -------------------------------- */

export async function scanStorage(
  options: {
    force?: boolean
    onProgress?: (progress: StorageProgress) => void
    /**
     * 可选的路径根覆盖（自测用）。不传时运行时从 `app.getPath()` + `WORKTREE_PARENT_DIR` 推导；
     * 传了就用传进来的 —— 让「假目录树」自测不必碰真实 userData。
     */
    roots?: StorageRoots
  } = {}
): Promise<StorageScanResult> {
  const startedAt = Date.now()

  if (!options.force && cache && startedAt - cache.at < cache.ttl) {
    return { ...cache.result, cached: true, scanMs: 0 }
  }

  const roots = options.roots ?? resolveRoots()
  const mirRoot = joinPath(roots.home, '.mir')
  const mirTopLevel = await listTopLevel(mirRoot)

  const specs: StorageSpec[] = [
    ...buildStorageSpecs(roots),
    ...buildUnknownMirSpecs(mirTopLevel, mirRoot)
  ]
  const total = specs.length
  const entries: StorageEntry[] = new Array(total).fill(null)
  let done = 0

  // 条目级并发（3）：既能让大目录尽快出结果，又不会同时开十几个递归把 IO 打满
  await mapLimit<StorageSpec, void>(specs, ENTRY_CONCURRENCY, async (spec, index) => {
    const entry = await measureSpec(spec, Date.now() + ENTRY_DEADLINE_MS)
    entries[index] = entry
    done += 1
    try {
      options.onProgress?.({ done, total, entry })
    } catch {
      /* 进度回调失败不影响统计 */
    }
  })

  const filled = entries.filter((e): e is StorageEntry => Boolean(e))
  const { entries: ordered, totals } = buildStorageGroups(filled)
  const partial = filled.some((e) => e.partial)

  const result: StorageScanResult = {
    entries: ordered,
    totals,
    scannedAt: startedAt,
    scanMs: Date.now() - startedAt,
    cached: false,
    partial,
    roots
  }

  cache = { at: Date.now(), ttl: partial ? PARTIAL_CACHE_TTL_MS : CACHE_TTL_MS, result }
  return result
}
