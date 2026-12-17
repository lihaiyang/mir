/**
 * 进程采集（「进程与存储管理器」主进程侧）。
 *
 * 设计要点：
 * - **`app.getAppMetrics()` 全仓只允许本文件调用**。Electron 的 `cpu.percentCPUUsage` 是
 *   「距上次调用」的平均值，且**每次调用都会为所有进程开启一个新的测量窗口**（见
 *   node_modules/electron/electron.d.ts:1157-1166）。多点调用会互相把窗口切碎，百分比失真。
 * - **只在有人订阅时采样**：没有订阅者时不保留任何定时器（`timer` 一定为 null）。
 * - **Windows 兜底**：没有 `ps`，`scanProcessTree()` 直接返回空数组 —— agent / 终端 / 子进程行
 *   的内存与 CPU 会退化成 0，但绝不抛错、绝不阻塞采样。
 */
import { app, webContents, type WebContents } from 'electron'
import { execFile } from 'node:child_process'
import {
  getMainWindowWebContentsId,
  tabIdOfWebContents,
  tabNoOfWebContents
} from '../assistant/tabTargets'
import { listPtySessions } from '../pty'
import { listAcpTerminals } from '../acp/handlers/terminal'
import { getAgents } from '../acp/sessionManager'
import { getAcpConfig } from '../acp/config'
import { getBuiltinHarnessAgent } from '../../shared/acp'
import {
  buildProcessRows,
  parsePsOutput,
  summarizeProcessRows,
  type AgentRef,
  type ProcessRow,
  type ProcessTreeEntry,
  type ProcessTotals,
  type RawProcessMetric,
  type ResourcesSnapshot,
  type TabLabelEntry,
  type TerminalRef,
  type WebContentsRef
} from '../../shared/resources'

/** 采样间隔（仅在存在订阅者时跑） */
const SAMPLE_INTERVAL_MS = 2000
/** ps 子进程超时：超时即放弃本轮后代扫描（不阻塞采样） */
const PS_TIMEOUT_MS = 1500
const PS_MAX_BUFFER = 8 * 1024 * 1024

export type { ResourcesSnapshot, ProcessRow, ProcessTotals }

/* --------------------------------- 状态 ---------------------------------- */

/** 当前订阅者 webContents id 集合（订阅即采样，退订即停表） */
const subscribers = new Set<number>()
/** 已挂过 destroyed 监听的 webContents id，避免重复挂载 */
const watchedWcIds = new Set<number>()
let timer: ReturnType<typeof setInterval> | null = null
let sampling = false
let lastSnapshot: ResourcesSnapshot | null = null
/**
 * in-flight 采样 Promise（同一时刻最多一次采样 → 全仓 getAppMetrics 不会被连调两次）。
 * 详见 sampleCoalesced() 的注释。
 */
let inflight: Promise<ResourcesSnapshot> | null = null
/** tabId → 渲染进程上报的可读名（用于给 renderer 进程命名） */
let tabLabels: Record<string, TabLabelEntry> = {}

/** 自测 / 诊断用：当前是否持有定时器（回归闸：未订阅时必须是 false）。 */
export function isResourceMonitorRunning(): boolean {
  return timer !== null
}

/** 自测用：清空订阅与定时器（不触碰 Electron API）。 */
export function __resetResourceMonitorForTest(): void {
  subscribers.clear()
  watchedWcIds.clear()
  if (timer) {
    clearInterval(timer)
    timer = null
  }
  sampling = false
  lastSnapshot = null
  inflight = null
  tabLabels = {}
}

/* ------------------------------- 订阅管理 -------------------------------- */

export function subscribeResources(wc: WebContents): void {
  if (!wc || wc.isDestroyed()) return
  subscribers.add(wc.id)
  if (!watchedWcIds.has(wc.id)) {
    watchedWcIds.add(wc.id)
    wc.once('destroyed', () => {
      watchedWcIds.delete(wc.id)
      unsubscribeResources(wc.id)
    })
  }
  if (!timer) {
    timer = setInterval(() => {
      void tick()
    }, SAMPLE_INTERVAL_MS)
    // 不阻止进程退出：主进程的存活由窗口保证，不该被一个采样定时器拖住
    timer.unref?.()
  }
  // 首帧不等 2s，立刻给一次
  void tick()
}

export function unsubscribeResources(webContentsId: number): void {
  subscribers.delete(webContentsId)
  if (subscribers.size === 0 && timer) {
    clearInterval(timer)
    timer = null
  }
}

/** 退出时兜底（由 before-quit 调用），保证不留定时器。 */
export function stopResourceMonitor(): void {
  subscribers.clear()
  if (timer) {
    clearInterval(timer)
    timer = null
  }
}

export function setTabLabels(payload: unknown): void {
  if (!payload || typeof payload !== 'object') return
  const next: Record<string, TabLabelEntry> = {}
  for (const [tabId, raw] of Object.entries(payload as Record<string, unknown>)) {
    if (typeof tabId !== 'string' || !tabId) continue
    if (!raw || typeof raw !== 'object') continue
    const rec = raw as Record<string, unknown>
    const entry: TabLabelEntry = { tabId }
    if (typeof rec.type === 'string') entry.type = rec.type
    if (typeof rec.title === 'string') entry.title = rec.title
    if (typeof rec.acpSessionId === 'string') entry.acpSessionId = rec.acpSessionId
    if (typeof rec.terminalCwd === 'string') entry.terminalCwd = rec.terminalCwd
    next[tabId] = entry
  }
  tabLabels = next
}

/**
 * 渲染进程上报的终端 / 标签工作目录。
 *
 * 缓存清理里的「临时 worktree」占用保护要用它：一个终端 tab 的 cwd 如果就落在
 * `/tmp/mir-wt-*` 里，那个目录就不能当「失效 worktree」删掉。
 */
export function getTabLabelWorkingDirs(): string[] {
  const out: string[] = []
  for (const label of Object.values(tabLabels)) {
    if (label?.terminalCwd) out.push(label.terminalCwd)
  }
  return out
}

/* ------------------------------- webContents 索引 ------------------------------- */

/**
 * 建 `pid → webContents[]` 索引。
 *
 * 值必须是数组：Chromium 会让多个 webContents 共用一个 renderer 进程
 * （同 site / 同 partition），1:1 假设会丢归属。
 */
function buildWebContentsIndex(): Record<number, WebContentsRef[]> {
  const index: Record<number, WebContentsRef[]> = {}
  const mainWcId = getMainWindowWebContentsId()
  let all: WebContents[] = []
  try {
    all = webContents.getAllWebContents()
  } catch {
    return index
  }

  for (const wc of all) {
    if (!wc || wc.isDestroyed()) continue
    let pid = 0
    try {
      pid = wc.getOSProcessId()
    } catch {
      continue
    }
    if (!Number.isFinite(pid) || pid <= 0) continue

    let type = ''
    try {
      type = wc.getType()
    } catch {
      /* ignore */
    }
    let url = ''
    let title = ''
    try {
      url = wc.getURL()
    } catch {
      /* ignore */
    }
    try {
      title = wc.getTitle()
    } catch {
      /* ignore */
    }

    const ref: WebContentsRef = {
      webContentsId: wc.id,
      type,
      url,
      title,
      tabNo: tabNoOfWebContents(wc.id),
      tabId: tabIdOfWebContents(wc.id),
      isMainWindow: mainWcId !== null && wc.id === mainWcId
    }
    const list = index[pid]
    if (list) list.push(ref)
    else index[pid] = [ref]
  }
  return index
}

/* --------------------------------- ps 扫描 -------------------------------- */

function descendantsAvailable(): boolean {
  return process.platform !== 'win32'
}

/**
 * 一次 `ps` 拿全量进程表（实测 700 进程 ≈ 29 ms）。
 * 任何失败（超时 / 命令不存在 / 权限）一律返回空数组：采样继续，只是拿不到后代与 RSS。
 */
async function scanProcessTree(): Promise<ProcessTreeEntry[]> {
  if (!descendantsAvailable()) return []
  return new Promise<ProcessTreeEntry[]>((resolve) => {
    try {
      execFile(
        'ps',
        ['-ax', '-o', 'pid=,ppid=,%cpu=,rss=,args='],
        { timeout: PS_TIMEOUT_MS, maxBuffer: PS_MAX_BUFFER },
        (err, stdout) => {
          if (err) {
            resolve([])
            return
          }
          resolve(parsePsOutput(String(stdout ?? '')))
        }
      )
    } catch {
      resolve([])
    }
  })
}

/* --------------------------------- 采样 ---------------------------------- */

async function collectSnapshot(): Promise<ResourcesSnapshot> {
  const startedAt = Date.now()
  const t0 = performance.now()

  // ⚠️ 全仓唯一的 getAppMetrics() 调用点
  let metrics: RawProcessMetric[] = []
  try {
    metrics = app.getAppMetrics() as unknown as RawProcessMetric[]
  } catch {
    metrics = []
  }

  const webContentsIndex = buildWebContentsIndex()
  const processTree = await scanProcessTree()

  let mainPrivateKb: number | undefined
  let mainResidentKb: number | undefined
  try {
    // 注意：这是 Electron 的 `process.getProcessMemoryInfo()`（主进程自身），不是 app.*
    const info = await process.getProcessMemoryInfo()
    if (typeof info?.private === 'number' && info.private > 0) mainPrivateKb = info.private
    if (typeof info?.residentSet === 'number' && info.residentSet > 0) mainResidentKb = info.residentSet
  } catch {
    /* 部分平台/环境下不可用，忽略即可 */
  }

  const agents: AgentRef[] = []
  try {
    // AcpAgentRuntimeInfo 只有 agentId/pid/sessionCount，展示名要从 ACP 配置里查（agents[].name）；
    // 内置引擎不在 agents[] 里，用合成描述符补上它的展示名。
    const nameById = new Map<string, string>()
    const builtin = getBuiltinHarnessAgent()
    nameById.set(builtin.id, builtin.name)
    for (const cfg of getAcpConfig().agents ?? []) {
      if (cfg?.id) nameById.set(cfg.id, cfg.name)
    }
    for (const agent of getAgents()) {
      if (typeof agent.pid !== 'number' || agent.pid <= 0) continue
      agents.push({
        agentId: agent.agentId,
        agentName: nameById.get(agent.agentId),
        pid: agent.pid,
        sessionCount: agent.sessionCount
      })
    }
  } catch {
    /* ignore */
  }

  const terminals: TerminalRef[] = [
    ...listPtySessions().map((p) => ({ id: p.id, pid: p.pid, kind: 'terminal' as const })),
    ...listAcpTerminals().map((t) => ({ id: t.terminalId, pid: t.pid, kind: 'acp-terminal' as const }))
  ]

  const rows = buildProcessRows({
    metrics,
    webContentsIndex,
    tabLabels,
    agents,
    terminals,
    processTree,
    mainPid: process.pid,
    mainPrivateKb,
    mainResidentKb
  })

  const totals = summarizeProcessRows(rows)

  return {
    rows,
    totals,
    sampledAt: startedAt,
    sampleMs: Math.round(performance.now() - t0),
    descendantsSupported: descendantsAvailable(),
    platform: process.platform
  }
}

function broadcast(snapshot: ResourcesSnapshot): void {
  broadcastToSubscribers('resources:event', snapshot)
}

/**
 * 只向「已订阅且仍存活」的 webContents 推送。
 *
 * 订阅跟页面生命周期绑定（进入页 subscribe、离开页 unsubscribe），所以这里天然就是
 * 「只有正在看这个页的人收到推送」；没人订阅时一个字节也不会发出去。
 */
/**
 * 当前订阅者（webContents 快照）。
 *
 * 一次存储扫描会逐条目上报进度（最多 ~40 次），如果每次都 `webContents.getAllWebContents()`
 * 就是 40 次无谓的全量枚举 —— 调用方取一次快照后自己循环发即可。
 */
export function getSubscribedWebContents(): WebContents[] {
  if (subscribers.size === 0) return []
  let all: WebContents[] = []
  try {
    all = webContents.getAllWebContents()
  } catch {
    return []
  }
  return all.filter((wc) => wc && !wc.isDestroyed() && subscribers.has(wc.id))
}

export function broadcastToSubscribers(channel: string, payload: unknown): void {
  if (subscribers.size === 0) return
  let all: WebContents[] = []
  try {
    all = webContents.getAllWebContents()
  } catch {
    return
  }
  for (const wc of all) {
    if (!wc || wc.isDestroyed()) continue
    if (!subscribers.has(wc.id)) continue
    try {
      wc.send(channel, payload)
    } catch {
      /* 渲染进程正在销毁，丢弃本次推送 */
    }
  }
}

/**
 * in-flight 采样（**防「首帧双采样」回归的关键**）。
 *
 * 场景：渲染进程 mount 时先 subscribe（主进程立刻 `void tick()` 采样），紧接着又
 * `await resourcesSnapshot()` 拿首帧。如果两条路径各采一次，`app.getAppMetrics()`
 * 就会被连调两次 —— 第二次的测量窗口只有几十毫秒，首帧 CPU 数字立刻失真，而且这
 * 个失真值还会被缓存 2s。实测过一次：页面首帧的 getAppMetrics 调用数 = 2。
 *
 * 修法：所有采样入口都走这里，同一时刻最多只有一个 in-flight 采样，后来者复用同一个
 * Promise（不会多调一次 getAppMetrics，也不会多广播一帧）。
 */
function sampleCoalesced(): Promise<ResourcesSnapshot> {
  if (!inflight) {
    inflight = collectSnapshot().finally(() => {
      inflight = null
    })
  }
  return inflight
}

async function tick(): Promise<void> {
  if (subscribers.size === 0) return
  if (sampling) return
  sampling = true
  try {
    const snapshot = await sampleCoalesced()
    lastSnapshot = snapshot
    broadcast(snapshot)
  } catch {
    /* 采样失败绝不影响主流程：保留上一帧 */
  } finally {
    sampling = false
  }
}

/**
 * 取快照：1 个采样间隔内的缓存直接复用；否则走 in-flight 合并的那次采样
 * （若 tick 正在采，本调用直接复用它的 Promise —— 全仓仍然只有一次 getAppMetrics）。
 */
export async function getResourcesSnapshot(): Promise<ResourcesSnapshot> {
  if (lastSnapshot && Date.now() - lastSnapshot.sampledAt < SAMPLE_INTERVAL_MS) return lastSnapshot
  const snapshot = await sampleCoalesced()
  lastSnapshot = snapshot
  return snapshot
}
