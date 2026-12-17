/**
 * 「进程与存储管理器」的纯数据契约 + 纯函数（主进程 / 渲染进程 / 离线自测共用）。
 *
 * ⚠️ 本文件**不导入 electron、不导入 node:path**（渲染进程也会 import 它）。
 * 所有环境相关输入（ProcessMetric 数组、ps 文本、路径根）都由调用方注入，
 * 这样 scripts/system-resources-selftest.mjs 可以直接断言归并 / 分组 / 格式化逻辑，
 * 不需要起 Electron、也不碰真实 userData。
 */

/* -------------------------------------------------------------------------- */
/* 字节 / 百分比格式化                                                          */
/* -------------------------------------------------------------------------- */

/**
 * 人类可读字节数（`0 B` / `1.2 KB` / `347.45 MB` / `3.3 GB`）。
 *
 * 口径与 `BrowserDownloadPopover.vue` 的既有实现保持一致（单位自适应、
 * `>=100` 取 0 位小数、`>=10` 取 1 位、否则 2 位 → 宽度稳定不跳动），
 * 这里抽成共享纯函数，供进程/存储两处统一复用。
 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let idx = 0
  let val = bytes
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024
    idx++
  }
  const fixed = idx === 0 ? 0 : val >= 100 ? 0 : val >= 10 ? 1 : 2
  return `${val.toFixed(fixed)} ${units[idx]}`
}

const exactBytesFormatter = new Intl.NumberFormat()

/** 精确字节数（千分位），用于 tooltip 悬停时给出可核对的原始值。 */
export function formatExactBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  return `${exactBytesFormatter.format(Math.round(bytes))} B`
}

/** CPU 百分比文本：`0.0%` / `12.5%`；非法值按 0 处理。 */
export function formatPercent(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0.0%'
  return `${value.toFixed(1)}%`
}

/* -------------------------------------------------------------------------- */
/* 进程                                                                        */
/* -------------------------------------------------------------------------- */

export type ProcessKind =
  | 'browser'
  | 'gpu'
  | 'utility'
  | 'renderer'
  | 'agent'
  | 'terminal'
  | 'child'
  | 'other'

export const PROCESS_KINDS: ProcessKind[] = [
  'browser',
  'gpu',
  'utility',
  'renderer',
  'agent',
  'terminal',
  'child',
  'other'
]

/** `app.getAppMetrics()` 返回项的**纯数据子集**（字段名与 Electron 一致，便于直接透传）。 */
export interface RawProcessMetric {
  pid: number
  /** 'Browser' | 'Tab' | 'Utility' | 'GPU' | 'Zygote' | 'Sandbox helper' | 'Pepper Plugin' | ... */
  type: string
  name?: string
  serviceName?: string
  creationTime?: number
  cpu: {
    percentCPUUsage: number
    idleWakeupsPerSecond?: number
    cumulativeCPUUsage?: number
  }
  memory: {
    /** 工作集（KB）—— Electron 的 MemoryInfo 以 KB 为单位 */
    workingSetSize: number
    peakWorkingSetSize?: number
    /** 仅 Windows 有 */
    privateBytes?: number
  }
}

/**
 * 一个 OS pid 关联到的 webContents。
 *
 * ⚠️ Chromium 会让多个 webContents 复用同一个 renderer 进程（同 site / 同 partition），
 * 所以索引的值是**数组**，绝不做 pid → wc 的 1:1 假设。
 */
export interface WebContentsRef {
  webContentsId: number
  /** wc.getType()：'window' | 'webview' | 'browserView' | 'backgroundPage' | ... */
  type: string
  url?: string
  title?: string
  /** 全局标签编号 `#N`（仅登记过的 webview 有） */
  tabNo?: number | null
  tabId?: string
  /** 该 wc 是否就是主窗口 renderer */
  isMainWindow?: boolean
}

/** 渲染进程上报的标签可读名（tabId → 元数据）。缺失时必须能优雅回退。 */
export interface TabLabelEntry {
  tabId: string
  type?: string
  title?: string
  acpSessionId?: string
  terminalCwd?: string
}

/** ACP Agent 登记（来自 AcpAgentRuntimeInfo）。1 个 agent 进程可承载多个会话。 */
export interface AgentRef {
  agentId: string
  agentName?: string
  pid: number
  sessionCount?: number
}

/** 终端登记：内置终端（node-pty）与 ACP 反向终端。 */
export interface TerminalRef {
  /** 内置终端 = tab.id；ACP 反向终端 = terminalId */
  id: string
  pid: number
  cwd?: string
  kind: 'terminal' | 'acp-terminal'
}

/** ps 输出的单行（纯数据）。`command` 已脱敏 + 归一成可展示的短名。 */
export interface ProcessTreeEntry {
  pid: number
  ppid: number
  cpuPercent: number
  rssKb: number
  command: string
}

/** 行内「关联对象」，UI 展开后逐条渲染。 */
export interface ProcessAssociation {
  kind: 'main-window' | 'webview' | 'window' | 'session' | 'terminal'
  webContentsId?: number
  tabNo?: number | null
  tabId?: string
  tabType?: string
  title?: string
  url?: string
  cwd?: string
  sessionCount?: number
}

export interface ProcessRow {
  pid: number
  kind: ProcessKind
  /**
   * 可读名（真实来源：标签标题 / agent 名 / 终端目录名 / serviceName）。
   * 空串表示「拿不到任何可读名」→ UI 用「… pid N」兜底，绝不显示空白行。
   */
  nameHint: string
  /** 内存（KB） */
  memoryKb: number
  /** 内存口径：Chromium 工作集 / ps 常驻 / 主进程私有内存 */
  memorySource: 'workingSet' | 'rss' | 'private'
  cpuPercent: number
  cumulativeCpuSec?: number
  idleWakeupsPerSecond?: number
  peakMemoryKb?: number
  associations: ProcessAssociation[]
  /** 直接父 pid（仅 ps 补扫出来的子进程行有） */
  parentPid?: number
  /** 归属的根进程 pid（agent / 终端），用于「归属于 X」的展示 */
  ownerPid?: number
}

export interface BuildProcessRowsInput {
  metrics: RawProcessMetric[]
  /** pid → 该 pid 上的 webContents 列表 */
  webContentsIndex: Record<number, WebContentsRef[]>
  /** tabId → 渲染进程上报的可读名 */
  tabLabels?: Record<string, TabLabelEntry>
  agents?: AgentRef[]
  terminals?: TerminalRef[]
  /** ps 全量输出；空数组 = 无法枚举（Windows / 缺 ps），此时不产出 child 行也不报错 */
  processTree?: ProcessTreeEntry[]
  /** Electron 主进程 pid */
  mainPid?: number
  /** 主进程私有内存（KB，来自 app.getProcessMemoryInfo().private） */
  mainPrivateKb?: number
  /** 主进程常驻内存（KB，来自 app.getProcessMemoryInfo().residentSet，仅 Linux/Windows） */
  mainResidentKb?: number
}

function metricKind(type: string): ProcessKind {
  switch (type) {
    case 'Browser':
      return 'browser'
    case 'GPU':
      return 'gpu'
    case 'Utility':
      return 'utility'
    case 'Tab':
      return 'renderer'
    default:
      return 'other'
  }
}

function pickText(...candidates: Array<string | undefined | null>): string {
  for (const c of candidates) {
    if (typeof c === 'string') {
      const t = c.trim()
      if (t) return t
    }
  }
  return ''
}

/** 取路径最后一段（兼容 `/` 与 `\`，且不依赖 node:path）。 */
export function baseName(p: string): string {
  const cleaned = (p || '').replace(/[\\/]+$/, '')
  const idx = Math.max(cleaned.lastIndexOf('/'), cleaned.lastIndexOf('\\'))
  return idx >= 0 ? cleaned.slice(idx + 1) : cleaned
}

/**
 * 命令行脱敏：把形如 `TOKEN=xxx` / `--api-key xxx` / `Authorization: Bearer xxx`
 * 的凭证片段抹成 `<redacted>`，其余 token 不动，长度做截断。
 *
 * 跳过几个 token 的规则（曾经在这里杵过坑：`Authorization: Bearer x` 只跳了 `Bearer`，
 * 真正的密钥 `x` 反而被放行）：
 * - `TOKEN=xxx`（值在同一个 token 内）→ 只抹本 token，**不跳**；
 * - `--api-key xxx`（值在下一个 token）→ 跳 1 个；
 * - `Authorization: Bearer xxx` / `-H "Authorization: Bearer xxx"`（带认证方案）
 *   → 跳 **2** 个（方案 + 值）。
 */
export function redactCommandLine(raw: string, maxLen = 240): string {
  const tokens = (raw || '').split(/\s+/).filter(Boolean)
  const out: string[] = []
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]
    if (!SECRET_HINT_RE.test(tok) && !SECRET_FLAG_RE.test(tok)) {
      out.push(tok)
      continue
    }
    out.push('<redacted>')
    // KEY=value 形态：值就在本 token 里，后面没有需要吞的 token
    if (tok.includes('=')) continue
    const next = tokens[i + 1]
    if (next === undefined) continue
    if (AUTH_SCHEME_RE.test(stripQuotes(next))) {
      // Authorization: Bearer <token> → 方案 + 值一起吞
      i += 2
    } else {
      i += 1
    }
  }
  const joined = out.join(' ')
  return joined.length > maxLen ? `${joined.slice(0, maxLen)}…` : joined
}

/** 认证方案名：命中时需要多跳一个 token（值在方案之后） */
const AUTH_SCHEME_RE = /^(bearer|basic|token|digest|negotiate|ntlm|apikey|api-key)$/i
/**
 * 本身不含敏感词、但**下一个 token 一定是凭证**的参数（curl/wget 的 basic-auth）。
 * 这类旗标字面上看不出是密钥（`-u`），必须单独列出来。
 */
const SECRET_FLAG_RE = /^(-u|--user|--proxy-user)$/i
const SECRET_HINT_RE = /(token|secret|passw(or)?d|api[-_]?key|authorization|bearer|credential)/i
const SCRIPT_ENTRY_RE = /\.(m|c)?js$|\.ts$|\.py$|\.sh$|\.rb$|\.jar$/i

/** 去掉包裹 token 的引号（`"Authorization:` / `abc123"` 这种会带引号） */
function stripQuotes(tok: string): string {
  return (tok || '').replace(/^[\s"']+|[\s"']+$/g, '')
}

/**
 * 把一条命令行归一成**短可读名**（用于 ps 补扫出来的子进程行）：
 * 1) 有脚本入口（`agent/index.js`、`assistant-mcp/index.js`）→ 取最后两段；
 * 2) 否则取可执行文件 basename。
 *
 * 先脱敏再取名，保证 `command` 字段可以安全地进 UI。
 */
export function describeCommandLine(raw: string): string {
  const tokens = redactCommandLine(raw).split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return ''
  for (let i = tokens.length - 1; i >= 0; i--) {
    const tok = tokens[i].replace(/^['"]|['"]$/g, '')
    if (!SCRIPT_ENTRY_RE.test(tok)) continue
    const segs = tok.split(/[\\/]/).filter(Boolean)
    return segs.length >= 2 ? `${segs[segs.length - 2]}/${segs[segs.length - 1]}` : segs[segs.length - 1]
  }
  return baseName(tokens[0].replace(/^['"]|['"]$/g, ''))
}

/**
 * 解析 `ps -ax -o pid=,ppid=,%cpu=,rss=,args=` 的输出。
 *
 * 容错：任何解析不出 4 个数值字段的行都直接跳过（ps 输出会混入告警/表头）。
 */
export function parsePsOutput(stdout: string): ProcessTreeEntry[] {
  const out: ProcessTreeEntry[] = []
  if (!stdout) return out
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)\s+([\d.]+)\s+(\d+)\s+(.*)$/.exec(line)
    if (!m) continue
    const pid = Number(m[1])
    const ppid = Number(m[2])
    if (!Number.isFinite(pid) || !Number.isFinite(ppid)) continue
    const cpuPercent = Number(m[3])
    const rssKb = Number(m[4])
    out.push({
      pid,
      ppid,
      cpuPercent: Number.isFinite(cpuPercent) ? cpuPercent : 0,
      rssKb: Number.isFinite(rssKb) ? rssKb : 0,
      command: describeCommandLine(m[5])
    })
  }
  return out
}

/**
 * 从根 pid 集合出发做**向下闭包**，返回所有后代进程（不含根自身）。
 *
 * - 去重：同一个 pid 若同时挂在两个根下面（不太可能，但要防重复行）只归给第一个根；
 * - `roots` 为空 / `tree` 为空 → 返回空数组（Windows 兜底路径，绝不抛错）。
 */
export function collectDescendants(
  tree: ProcessTreeEntry[],
  roots: number[]
): Array<ProcessTreeEntry & { ownerPid: number }> {
  const out: Array<ProcessTreeEntry & { ownerPid: number }> = []
  if (!Array.isArray(tree) || tree.length === 0 || !Array.isArray(roots) || roots.length === 0) return out

  const childrenOf = new Map<number, ProcessTreeEntry[]>()
  for (const entry of tree) {
    const list = childrenOf.get(entry.ppid)
    if (list) list.push(entry)
    else childrenOf.set(entry.ppid, [entry])
  }

  const rootSet = new Set(roots)
  const seen = new Set<number>(roots)

  for (const root of roots) {
    const queue: number[] = [root]
    while (queue.length > 0) {
      const pid = queue.shift() as number
      for (const child of childrenOf.get(pid) ?? []) {
        if (seen.has(child.pid)) continue
        // 根进程之间互相是父子时（例如 shell 包了一层），不要把另一个根降级成 child
        if (rootSet.has(child.pid)) continue
        seen.add(child.pid)
        out.push({ ...child, ownerPid: root })
        queue.push(child.pid)
      }
    }
  }
  return out
}

/**
 * 把三路数据（Chromium metrics + webContents 索引 + 各种 pid 登记表 + ps 后代）
 * 归并成一张扁平的进程表。
 *
 * 归并规则（都可被 selftest 断言）：
 * - Chromium 行：内存口径 = `workingSetSize`；主进程行在有 private 值时改用 `private` 并标记 `memorySource: 'private'`；
 * - renderer 行：把同一个 pid 上的**所有** webContents 都塞进 `associations`，绝不丢；
 * - 可读名优先级：标签上报标题 → webContents 标题 → 空（交给 UI 兜底）；
 * - agent / terminal 行的内存来自 ps RSS（`memorySource: 'rss'`）；
 * - ps 后代 → `kind: 'child'`，`ownerPid` 指向根，`parentPid` 指向直接父；
 * - pid 冲突时**先出现的优先**（Chromium > agent/terminal > child），避免同一 pid 出现两行。
 */
export function buildProcessRows(input: BuildProcessRowsInput): ProcessRow[] {
  const rows: ProcessRow[] = []
  const takenPids = new Set<number>()
  const labels = input.tabLabels ?? {}
  const wcIndex = input.webContentsIndex ?? {}

  /* ── 1) Chromium 进程 ─────────────────────────────────────────────── */
  for (const metric of input.metrics ?? []) {
    if (takenPids.has(metric.pid)) continue
    takenPids.add(metric.pid)

    const kind = metricKind(metric.type)
    const associations: ProcessAssociation[] = []
    let nameHint = ''

    for (const wc of wcIndex[metric.pid] ?? []) {
      const label = wc.tabId ? labels[wc.tabId] : undefined
      const title = pickText(label?.title, wc.title)

      if (wc.isMainWindow) {
        associations.push({
          kind: 'main-window',
          webContentsId: wc.webContentsId,
          title: pickText(wc.title)
        })
      } else if (wc.tabId || wc.tabNo != null || wc.type === 'webview') {
        associations.push({
          kind: 'webview',
          webContentsId: wc.webContentsId,
          tabNo: wc.tabNo ?? null,
          tabId: wc.tabId ?? label?.tabId,
          tabType: label?.type,
          title,
          url: wc.url
        })
      } else {
        associations.push({
          kind: 'window',
          webContentsId: wc.webContentsId,
          title: pickText(wc.title),
          url: wc.url
        })
      }
      if (!nameHint && title) nameHint = title
    }

    // 多个 webContents 共用同一个 renderer 进程时，`associations` 里会同时列出多个对象
    // （UI 展开行可见），这里不额外改写 nameHint，保持首个可读名稳定。
    const isMain = input.mainPid !== undefined && metric.pid === input.mainPid
    let memoryKb = metric.memory?.workingSetSize ?? 0
    let memorySource: ProcessRow['memorySource'] = 'workingSet'
    if (isMain) {
      if (typeof input.mainPrivateKb === 'number' && input.mainPrivateKb > 0) {
        memoryKb = input.mainPrivateKb
        memorySource = 'private'
      } else if (typeof input.mainResidentKb === 'number' && input.mainResidentKb > 0) {
        memoryKb = input.mainResidentKb
        memorySource = 'rss'
      }
    }

    // 没有任何可读名时回退到 serviceName（Utility 进程一般有）
    if (!nameHint) nameHint = pickText(metric.serviceName, metric.name)

    rows.push({
      pid: metric.pid,
      kind,
      nameHint,
      memoryKb,
      memorySource,
      cpuPercent: metric.cpu?.percentCPUUsage ?? 0,
      cumulativeCpuSec: metric.cpu?.cumulativeCPUUsage,
      idleWakeupsPerSecond: metric.cpu?.idleWakeupsPerSecond,
      peakMemoryKb: metric.memory?.peakWorkingSetSize,
      associations
    })
  }

  /* ── 2) 非 Chromium 根进程（ACP agent / 终端）──────────────────────── */
  const tree = input.processTree ?? []
  const psByPid = new Map<number, ProcessTreeEntry>()
  for (const entry of tree) psByPid.set(entry.pid, entry)

  for (const agent of input.agents ?? []) {
    if (!agent.pid || takenPids.has(agent.pid)) continue
    takenPids.add(agent.pid)
    const ps = psByPid.get(agent.pid)
    rows.push({
      pid: agent.pid,
      kind: 'agent',
      nameHint: pickText(agent.agentName, agent.agentId),
      memoryKb: ps?.rssKb ?? 0,
      memorySource: 'rss',
      cpuPercent: ps?.cpuPercent ?? 0,
      associations: [
        {
          kind: 'session',
          sessionCount: agent.sessionCount,
          title: pickText(agent.agentName, agent.agentId)
        }
      ]
    })
  }

  for (const terminal of input.terminals ?? []) {
    if (!terminal.pid || takenPids.has(terminal.pid)) continue
    takenPids.add(terminal.pid)
    const ps = psByPid.get(terminal.pid)
    rows.push({
      pid: terminal.pid,
      kind: 'terminal',
      nameHint: pickText(terminal.cwd ? baseName(terminal.cwd) : '', terminal.id),
      memoryKb: ps?.rssKb ?? 0,
      memorySource: 'rss',
      cpuPercent: ps?.cpuPercent ?? 0,
      associations: [
        {
          kind: 'terminal',
          title: terminal.id,
          cwd: terminal.cwd
        }
      ]
    })
  }

  /* ── 3) ps 后代闭包（MCP 垫片 / 用户命令）──────────────────────────── */
  const roots = [
    ...(input.agents ?? []).map((a) => a.pid),
    ...(input.terminals ?? []).map((t) => t.pid)
  ].filter((pid) => Number.isFinite(pid) && pid > 0)

  for (const child of collectDescendants(tree, roots)) {
    if (takenPids.has(child.pid)) continue
    takenPids.add(child.pid)
    rows.push({
      pid: child.pid,
      kind: 'child',
      nameHint: child.command,
      memoryKb: child.rssKb,
      memorySource: 'rss',
      cpuPercent: child.cpuPercent,
      associations: [],
      parentPid: child.ppid,
      ownerPid: child.ownerPid
    })
  }

  return sortProcessRows(rows, 'cpu', 'desc')
}

export type ProcessSortKey = 'cpu' | 'memory' | 'name' | 'kind' | 'pid'

/** 稳定排序：主键相同时按内存、再按 pid 兜底，保证两次采样之间的行顺序不乱跳。 */
export function sortProcessRows(
  rows: ProcessRow[],
  key: ProcessSortKey,
  dir: 'asc' | 'desc'
): ProcessRow[] {
  const sign = dir === 'asc' ? 1 : -1
  const list = [...rows]
  list.sort((a, b) => {
    let cmp = 0
    switch (key) {
      case 'cpu':
        cmp = a.cpuPercent - b.cpuPercent
        break
      case 'memory':
        cmp = a.memoryKb - b.memoryKb
        break
      case 'name':
        cmp = a.nameHint.localeCompare(b.nameHint)
        break
      case 'kind':
        cmp = PROCESS_KINDS.indexOf(a.kind) - PROCESS_KINDS.indexOf(b.kind)
        break
      case 'pid':
      default:
        cmp = a.pid - b.pid
        break
    }
    if (cmp === 0) {
      if (key !== 'memory') cmp = a.memoryKb - b.memoryKb
      if (cmp === 0) cmp = a.pid - b.pid
    }
    return cmp * sign
  })
  return list
}

export interface ProcessKindSummary {
  count: number
  memoryKb: number
  cpuPercent: number
}

export interface ProcessTotals {
  count: number
  memoryKb: number
  cpuPercent: number
  byKind: Record<ProcessKind, ProcessKindSummary>
}

/** 一次进程采样的完整结果（主进程产出 → 渲染进程消费）。 */
export interface ResourcesSnapshot {
  rows: ProcessRow[]
  totals: ProcessTotals
  /** 采样完成时间（ms epoch） */
  sampledAt: number
  /** 本次采样耗时（ms） */
  sampleMs: number
  /** 平台无法枚举子进程树时为 false（Windows 兜底） */
  descendantsSupported: boolean
  platform: string
}

/** 顶部 KPI 与「按类型小计」的统一计算（空表也返回 0 值，不返回 undefined）。 */
export function summarizeProcessRows(rows: ProcessRow[]): ProcessTotals {
  const byKind = {} as Record<ProcessKind, ProcessKindSummary>
  for (const kind of PROCESS_KINDS) {
    byKind[kind] = { count: 0, memoryKb: 0, cpuPercent: 0 }
  }
  let memoryKb = 0
  let cpuPercent = 0
  for (const row of rows ?? []) {
    const target = byKind[row.kind] ?? byKind.other
    target.count += 1
    target.memoryKb += row.memoryKb
    target.cpuPercent += row.cpuPercent
    memoryKb += row.memoryKb
    cpuPercent += row.cpuPercent
  }
  return { count: (rows ?? []).length, memoryKb, cpuPercent, byKind }
}

/* -------------------------------------------------------------------------- */
/* 存储                                                                        */
/* -------------------------------------------------------------------------- */

export type StorageGroup = 'app' | 'assistant' | 'chromium' | 'other'
export const STORAGE_GROUPS: StorageGroup[] = ['app', 'assistant', 'chromium', 'other']

/** 归属提示：用户数据 / 纯缓存 / 运行依赖 / 插件写入的未识别目录 */
export type StorageOwnership = 'userData' | 'cache' | 'runtime' | 'pluginUnknown'

/** 条目落在哪个根目录下（顶部「按根总计」用） */
export type StorageRootTag = 'userData' | 'mir' | 'harness' | 'pi' | 'tmp'
export const STORAGE_ROOT_TAGS: StorageRootTag[] = ['userData', 'mir', 'harness', 'pi', 'tmp']

/**
 * worktree 根目录前缀（任务隔离工作树）。
 *
 * ⚠️ **单一真相来源**：`src/main/assistant/worktree.ts` 从本文件 import 这两个常量，
 * 存储清单也用它们拼 worktree 条目 —— 两边不可能再漂。
 *
 * ⚠️ 这里显式用 `/tmp` 而**不是** `os.tmpdir()`：macOS 的 `os.tmpdir()` 是
 * `/var/folders/<...>/T`（与 `/tmp` 不是同一个目录），而 worktree 实际落在 `/tmp` 下；
 * 曾经用 `os.tmpdir()` 做前缀聚合，导致在 macOS 上永远命中 0 个目录。
 */
export const WORKTREE_PARENT_DIR = '/tmp'
/** worktree 目录名前缀：`mir-wt`（根）与 `mir-wt-<repo>-<slug>`（每个任务树） */
export const WORKTREE_NAME_PREFIX = 'mir-wt'

export interface StorageRoots {
  userData: string
  home: string
  /**
   * worktree 聚合扫描的父目录（= {@link WORKTREE_PARENT_DIR}）。
   * 单独作为字段注入，一方面保证与 worktree.ts 同源，另一方面让自测可以指向临时目录而不是真 `/tmp`。
   */
  worktreeParent: string
  /**
   * 系统临时目录（`app.getPath('temp')`）。
   *
   * 只有**缓存清理**会用到它（安装/解压残留 `mir-plugin-git-*` / `mir-market-git-*` /
   * `mir-builtin-theme-*` / `mir-update-*`）；存储体积表本身不基于它取条目，
   * 因此可选缺省（自测注入假 roots 时不必强制给出）。
   */
  temp?: string
}

/** 可清理等级：`safe` = 可再生、随时可一键清理；`confirm` = 可再生但会丢可感知数据，必须逐项确认 */
export type StorageCleanTier = 'safe' | 'confirm'
export const STORAGE_CLEAN_TIERS: StorageCleanTier[] = ['safe', 'confirm']

/**
 * 清理机制：
 * - `chromium` = **只能**走 session API（`clearCache` / `clearCodeCaches` / `clearStorageData`），绝不 rm 目录；
 * - `fs` = 白名单路径的 fs 删除（每项都带占用保护）。
 */
export type StorageCleanMechanism = 'chromium' | 'fs'

export interface StorageSpec {
  /** i18n key 后缀 + 稳定标识 */
  id: string
  group: StorageGroup
  ownership: StorageOwnership
  /** 落在哪个根下（顶部按根总计） */
  root: StorageRootTag
  /** 'path' = 单个文件/目录；'prefix' = 聚合 `path` 目录下所有以 `prefix` 开头的顶层项 */
  match: 'path' | 'prefix'
  /** 绝对路径（运行时由 StorageRoots 拼出；match==='prefix' 时是父目录） */
  path: string
  prefix?: string
  /**
   * 可清理等级（**缺省 = 不可清理**）。
   *
   * ⚠️ 只允许出现在 `ownership === 'cache'` 的条目上（selftest G4 栅断言），
   * 因为 `userData` / `runtime` / `pluginUnknown` 一律是用户数据、运行依赖或未识别内容。
   */
  clean?: StorageCleanTier
  /** 清理机制（仅有 `clean` 时有意义） */
  mechanism?: StorageCleanMechanism
}

export interface StorageEntry extends StorageSpec {
  exists: boolean
  bytes: number
  files: number
  /** true = 触发单目录时限，数字是「已统计到的部分结果」 */
  partial: boolean
  error?: string
}

/** 不依赖 node:path 的路径拼接（Windows 根自动用 `\`，保证跨平台测试可断言）。 */
export function joinPath(base: string, ...parts: string[]): string {
  const sep = base.includes('\\') && !base.includes('/') ? '\\' : '/'
  let out = base.replace(/[\\/]+$/, '')
  for (const part of parts) {
    const seg = part.replace(/^[\\/]+/, '').replace(/[\\/]+$/, '')
    if (!seg) continue
    out = out ? `${out}${sep}${seg}` : seg
  }
  return out
}

/**
 * `~/.mir` 下的**已知**顶层项（其余一律按「未识别（可能来自插件）」处理）。
 * 与 §2 的路径表一一对应；新增路径时请同步这里 + i18n 文案。
 */
export const KNOWN_MIR_TOP_LEVEL = [
  'assistant-memory.md',
  'assistant-memory-archive',
  'assistant-workspace',
  'workspaces',
  'screenshots',
  'ingress.json',
  'bin'
]

/**
 * 存储清单（**唯一的路径真相来源**）。
 *
 * 所有绝对路径都在这里由 `roots` 拼出来 —— 运行时 roots 来自
 * `app.getPath('userData')` / `app.getPath('home')` / `WORKTREE_PARENT_DIR`，
 * 仓库里不写死任何绝对路径，也不引入任何域名。
 */
export function buildStorageSpecs(roots: StorageRoots): StorageSpec[] {
  const ud = roots.userData
  const home = roots.home
  const mir = joinPath(home, '.mir')
  const harness = joinPath(home, '.mir-harness')
  const pi = joinPath(home, '.pi', 'agent')

  const specs: StorageSpec[] = [
    /* ── 应用数据（userData 下 MIR 自有） ─────────────────────────── */
    { id: 'mirState', group: 'app', ownership: 'userData', root: 'userData', match: 'path', path: joinPath(ud, 'mir-state.json') },
    { id: 'mirStateTmp', group: 'app', ownership: 'cache', root: 'userData', match: 'prefix', path: ud, prefix: 'mir-state.json.tmp-', clean: 'safe', mechanism: 'fs' },
    { id: 'acpChats', group: 'app', ownership: 'userData', root: 'userData', match: 'path', path: joinPath(ud, 'acp-chats') },
    { id: 'acpTokenStats', group: 'app', ownership: 'userData', root: 'userData', match: 'path', path: joinPath(ud, 'acp-token-stats.json') },
    { id: 'acpUsageLedger', group: 'app', ownership: 'userData', root: 'userData', match: 'path', path: joinPath(ud, 'acp-usage-ledger.json') },
    { id: 'plugins', group: 'app', ownership: 'userData', root: 'userData', match: 'path', path: joinPath(ud, 'plugins') },
    { id: 'pluginData', group: 'app', ownership: 'userData', root: 'userData', match: 'path', path: joinPath(ud, 'plugin-data') },
    { id: 'userscripts', group: 'app', ownership: 'userData', root: 'userData', match: 'path', path: joinPath(ud, 'userscripts') },
    { id: 'updateCache', group: 'app', ownership: 'cache', root: 'userData', match: 'path', path: joinPath(ud, 'update-cache'), clean: 'safe', mechanism: 'fs' },
    { id: 'hotUpdates', group: 'app', ownership: 'runtime', root: 'userData', match: 'path', path: joinPath(ud, 'hot-updates') },
    { id: 'remoteGatewayLog', group: 'app', ownership: 'cache', root: 'userData', match: 'path', path: joinPath(ud, 'remote-gateway.log') },
    { id: 'harnessConfig', group: 'app', ownership: 'userData', root: 'harness', match: 'path', path: joinPath(harness, 'config.json') },

    /* ── 助手数据 ─────────────────────────────────────────────────── */
    { id: 'assistantTasks', group: 'assistant', ownership: 'userData', root: 'userData', match: 'path', path: joinPath(ud, 'assistant-tasks') },
    { id: 'assistantSchedules', group: 'assistant', ownership: 'userData', root: 'userData', match: 'path', path: joinPath(ud, 'assistant-schedules') },
    { id: 'assistantMemory', group: 'assistant', ownership: 'userData', root: 'mir', match: 'path', path: joinPath(mir, 'assistant-memory.md') },
    { id: 'assistantMemoryArchive', group: 'assistant', ownership: 'userData', root: 'mir', match: 'path', path: joinPath(mir, 'assistant-memory-archive') },
    { id: 'assistantWorkspace', group: 'assistant', ownership: 'userData', root: 'mir', match: 'path', path: joinPath(mir, 'assistant-workspace') },
    { id: 'mirWorkspaces', group: 'assistant', ownership: 'userData', root: 'mir', match: 'path', path: joinPath(mir, 'workspaces') },
    { id: 'screenshots', group: 'assistant', ownership: 'cache', root: 'mir', match: 'path', path: joinPath(mir, 'screenshots'), clean: 'confirm', mechanism: 'fs' },
    { id: 'ingressConfig', group: 'assistant', ownership: 'userData', root: 'mir', match: 'path', path: joinPath(mir, 'ingress.json') },
    { id: 'harnessSessions', group: 'assistant', ownership: 'userData', root: 'harness', match: 'path', path: joinPath(harness, 'sessions') },

    /* ── 浏览器缓存（Chromium 自管，落在 userData 下） ─────────────── */
    { id: 'browserPartitions', group: 'chromium', ownership: 'runtime', root: 'userData', match: 'path', path: joinPath(ud, 'Partitions') },
    { id: 'httpCache', group: 'chromium', ownership: 'cache', root: 'userData', match: 'path', path: joinPath(ud, 'Cache'), clean: 'safe', mechanism: 'chromium' },
    { id: 'codeCache', group: 'chromium', ownership: 'cache', root: 'userData', match: 'path', path: joinPath(ud, 'Code Cache'), clean: 'safe', mechanism: 'chromium' },
    { id: 'serviceWorker', group: 'chromium', ownership: 'cache', root: 'userData', match: 'path', path: joinPath(ud, 'Service Worker'), clean: 'safe', mechanism: 'chromium' },
    { id: 'indexedDb', group: 'chromium', ownership: 'userData', root: 'userData', match: 'path', path: joinPath(ud, 'IndexedDB') },
    { id: 'localStorage', group: 'chromium', ownership: 'userData', root: 'userData', match: 'path', path: joinPath(ud, 'Local Storage') },
    { id: 'sessionStorage', group: 'chromium', ownership: 'userData', root: 'userData', match: 'path', path: joinPath(ud, 'Session Storage') },
    { id: 'webStorage', group: 'chromium', ownership: 'userData', root: 'userData', match: 'path', path: joinPath(ud, 'WebStorage') },
    { id: 'gpuCache', group: 'chromium', ownership: 'cache', root: 'userData', match: 'path', path: joinPath(ud, 'GPUCache'), clean: 'safe', mechanism: 'chromium' },
    { id: 'sharedDictionary', group: 'chromium', ownership: 'cache', root: 'userData', match: 'path', path: joinPath(ud, 'Shared Dictionary'), clean: 'safe', mechanism: 'fs' },

    /* ── 其它根 ───────────────────────────────────────────────────── */
    { id: 'cloudflaredBin', group: 'other', ownership: 'cache', root: 'mir', match: 'path', path: joinPath(mir, 'bin') },
    { id: 'piAgentData', group: 'other', ownership: 'runtime', root: 'pi', match: 'path', path: pi },
    { id: 'worktrees', group: 'other', ownership: 'cache', root: 'tmp', match: 'prefix', path: roots.worktreeParent, prefix: WORKTREE_NAME_PREFIX }
  ]
  return specs
}

/**
 * `~/.mir` 下未被识别的顶层项 → 「未识别（可能来自插件）」条目。
 * 排序稳定（按名字），避免两次扫描之间表格顺序抖动。
 */
export function buildUnknownMirSpecs(topLevelNames: string[], mirRoot: string): StorageSpec[] {
  const known = new Set(KNOWN_MIR_TOP_LEVEL)
  return (topLevelNames ?? [])
    .filter((name) => !known.has(name) && !name.startsWith('.'))
    .sort()
    .map((name) => ({
      id: `mirUnknown:${name}`,
      group: 'other' as StorageGroup,
      ownership: 'pluginUnknown' as StorageOwnership,
      root: 'mir' as StorageRootTag,
      match: 'path' as const,
      path: joinPath(mirRoot, name)
    }))
}

export interface StorageGroupSummary {
  bytes: number
  files: number
  count: number
}

export interface StorageTotals {
  totalBytes: number
  totalFiles: number
  byGroup: Record<StorageGroup, StorageGroupSummary>
  /** 按根目录聚合（userData / ~/.mir / ~/.mir-harness / ~/.pi / tmp） */
  byRoot: Record<StorageRootTag, StorageGroupSummary>
  /** 前 N 大条目（按 bytes 降序，0 字节不入选） */
  topEntries: StorageEntry[]
}

/** 存储统计进度（逐条目上报）。 */
export interface StorageProgress {
  /** 已完成的条目数 / 总条目数 */
  done: number
  total: number
  entry: StorageEntry
}

/** 一次全量存储统计的结果。 */
export interface StorageScanResult {
  entries: StorageEntry[]
  totals: StorageTotals
  scannedAt: number
  scanMs: number
  /** 是否直接复用了缓存（true 时 scanMs 为 0） */
  cached: boolean
  /** 有任意条目超时（UI 据此提示「部分目录仍在统计」） */
  partial: boolean
  roots: StorageRoots
}

/**
 * 分组 + 总计 + Top-N。返回的 entries 已按「分组顺序 → 体积降序 → id」排好，
 * 保证 UI 不用自己排序，也保证 selftest 结果确定。
 */
export function buildStorageGroups(
  entries: StorageEntry[],
  topN = 5
): { entries: StorageEntry[]; totals: StorageTotals } {
  const byGroup = {} as Record<StorageGroup, StorageGroupSummary>
  for (const group of STORAGE_GROUPS) byGroup[group] = { bytes: 0, files: 0, count: 0 }
  const byRoot = {} as Record<StorageRootTag, StorageGroupSummary>
  for (const root of STORAGE_ROOT_TAGS) byRoot[root] = { bytes: 0, files: 0, count: 0 }
  let totalBytes = 0
  let totalFiles = 0

  for (const entry of entries ?? []) {
    const target = byGroup[entry.group] ?? byGroup.other
    target.bytes += entry.bytes
    target.files += entry.files
    target.count += 1
    const rootTarget = byRoot[entry.root] ?? byRoot.userData
    rootTarget.bytes += entry.bytes
    rootTarget.files += entry.files
    rootTarget.count += 1
    totalBytes += entry.bytes
    totalFiles += entry.files
  }

  const ordered = [...(entries ?? [])].sort((a, b) => {
    const ga = STORAGE_GROUPS.indexOf(a.group)
    const gb = STORAGE_GROUPS.indexOf(b.group)
    if (ga !== gb) return (ga < 0 ? 99 : ga) - (gb < 0 ? 99 : gb)
    if (b.bytes !== a.bytes) return b.bytes - a.bytes
    return a.id.localeCompare(b.id)
  })

  const topEntries = [...(entries ?? [])]
    .filter((e) => e.bytes > 0)
    .sort((a, b) => (b.bytes !== a.bytes ? b.bytes - a.bytes : a.id.localeCompare(b.id)))
    .slice(0, Math.max(0, topN))

  return { entries: ordered, totals: { totalBytes, totalFiles, byGroup, byRoot, topEntries } }
}

/* -------------------------------------------------------------------------- */
/* 缓存清理（纯契约 + 纯函数；主进程执行逻辑在 main/resources/cleaner.ts）        */
/* -------------------------------------------------------------------------- */

/**
 * 一个**可清理项**（由主进程 `scanCleanTargets()` 产出 → 渲染进程消费）。
 *
 * ⚠️ 本类型的 `id` 就是白名单：`cleanCache(ids)` 只接受本表（主进程侧 `CLEAN_TARGETS`）里的
 * id，未知 id 直接整单拒绝 —— 没有任何「按路径拼字符串」的入口。
 */
export interface CacheCleanTarget {
  id: string
  tier: StorageCleanTier
  mechanism: StorageCleanMechanism
  /** 预计可释放字节数（= 真正会被删掉 / 清掉的那部分，不是目录总大小） */
  estBytes: number
  /** 预计涉及的条目数（目录类 = 文件数；会话类 = 子项数） */
  itemCount: number
  /** 说明文案的 i18n key（`settingsV2.resources.storage.clean.note.<id>`） */
  noteKey: string
  /** true = 占用保护命中，当前整项都不宜清理（例如更新正在下载） */
  blocked?: boolean
  /** 整项被阻塞时的原因码（对应 `settingsV2.resources.storage.clean.skip.<reason>`） */
  blockedReasonKey?: string
}

/** `resources:cache-targets` 的返回体。 */
export interface CacheCleanTargetsResult {
  targets: CacheCleanTarget[]
  scannedAt: number
  scanMs: number
}

/** 单项清理结果。 */
export interface CacheCleanItemResult {
  id: string
  ok: boolean
  /** 本项实际释放的字节数（fs = 删除前测得的字节；chromium = 清理前后体积差） */
  freedBytes: number
  removedCount: number
  skippedCount: number
  error?: string
}

/** 被占用保护跳过的明细（用户能看到「为什么没清」）。 */
export interface CacheCleanSkip {
  id: string
  /** 原因码：recent-write / download-in-progress / worktree-in-use / ... */
  reasonKey: string
  path?: string
  count?: number
}

/** `resources:cache-clean` 的返回体。同一时刻只允许一个 clean 在执行。 */
export interface CacheCleanResult {
  ok: boolean
  /** true = 已有一次清理在跑，本次请求被直接拒绝（不改任何文件） */
  busy?: boolean
  /** 整单失败原因（白名单校验失败 / 空请求 / 内部异常） */
  error?: string
  freedBytes: number
  items: CacheCleanItemResult[]
  skipped: CacheCleanSkip[]
  ranAt: number
  durationMs: number
}

/** 缺省（不写 clean）= 不可清理。 */
export function isCleanableSpec(spec: StorageSpec): boolean {
  return (
    (spec.clean === 'safe' || spec.clean === 'confirm') &&
    (spec.mechanism === 'chromium' || spec.mechanism === 'fs')
  )
}

/** 把「可清理项」筛出来（渲染层 / selftest 离线可测的纯函数）。 */
export function collectCleanableSpecs(specs: StorageSpec[]): StorageSpec[] {
  return (specs ?? []).filter(isCleanableSpec)
}

/** 按等级拆分。渲染层的「安全项合计」与「高级清理」两栏都基于它。 */
export function splitCacheCleanTargets(targets: CacheCleanTarget[]): {
  safe: CacheCleanTarget[]
  confirm: CacheCleanTarget[]
} {
  const safe: CacheCleanTarget[] = []
  const confirm: CacheCleanTarget[] = []
  for (const target of targets ?? []) {
    if (target.tier === 'confirm') confirm.push(target)
    else safe.push(target)
  }
  return { safe, confirm }
}

/** 可清理项汇总（空表也返回 0 值，不返回 undefined）。 */
export function summarizeCacheCleanTargets(targets: CacheCleanTarget[]): {
  totalCount: number
  totalBytes: number
  safeCount: number
  safeBytes: number
  confirmCount: number
  confirmBytes: number
  /** true = 所有项都 0 字节 / 被占用保护阻塞 → UI 显示「无缓存可清理」并禁用按钮 */
  empty: boolean
} {
  let safeCount = 0
  let safeBytes = 0
  let confirmCount = 0
  let confirmBytes = 0
  for (const target of targets ?? []) {
    const bytes = Number.isFinite(target.estBytes) && target.estBytes > 0 ? target.estBytes : 0
    if (target.tier === 'confirm') {
      confirmCount += 1
      confirmBytes += bytes
    } else {
      safeCount += 1
      safeBytes += bytes
    }
  }
  const totalBytes = safeBytes + confirmBytes
  return {
    totalCount: safeCount + confirmCount,
    totalBytes,
    safeCount,
    safeBytes,
    confirmCount,
    confirmBytes,
    empty: totalBytes <= 0
  }
}

/** id 里绝不允许出现的字符（路径分隔符 / 穿越 / 空白 / NUL） */
const CLEAN_ID_FORBIDDEN_RE = /[\\/]|\.\.|\s|\0/

/**
 * 一次清理请求最多允许带多少个 id（渲染层最多 21 项，这里给 3 倍余量）。
 * 超限**整单拒绝**：宁可让请求失败，也不能静默丢掉尾部的 id（那等于「用户以为清了、其实没清」）。
 */
const CLEAN_IDS_MAX_LENGTH = 64

/**
 * 清理请求的**白名单 + 防路径穿越**校验（纯函数，主进程与 selftest 共用）。
 *
 * - 非数组 / 空数组 → 全部拒绝；
 * - 长度 > 64 → **整单拒绝**（不做 `slice`，slice 会静默丢掉第 65 项之后的 id 且不计入 rejected）；
 * - 非字符串 / 空串 / 含 `/` `\` `..` 空白 → 拒绝；
 * - 不在 `allowedIds` 白名单内 → 拒绝；
 * - 重复 id 去重（保持入参顺序）。
 *
 * 返回 `rejected` 非空时，调用方必须**整单拒绝**（不做部分执行），
 * 否则「拒绝了一个 id 但把其它 id 删了」会让用户以为整单被拒。
 */
export function normalizeCleanIds(
  input: unknown,
  allowedIds: string[]
): { ids: string[]; rejected: string[] } {
  const allowed = new Set(allowedIds ?? [])
  const ids: string[] = []
  const rejected: string[] = []
  if (!Array.isArray(input)) {
    return { ids: [], rejected: ['<not-an-array>'] }
  }
  if (input.length > CLEAN_IDS_MAX_LENGTH) {
    return { ids: [], rejected: [`<too-many:${input.length}>`] }
  }
  for (const raw of input) {
    if (typeof raw !== 'string' || !raw) {
      rejected.push(`<invalid:${typeof raw}>`)
      continue
    }
    if (CLEAN_ID_FORBIDDEN_RE.test(raw) || !allowed.has(raw)) {
      rejected.push(raw)
      continue
    }
    if (!ids.includes(raw)) ids.push(raw)
  }
  return { ids, rejected }
}

/** 归一化路径（Windows 分隔符 / 重复斜杠 / 末尾斜杠），不依赖 node:path。 */
export function normalizeStoragePath(p: string): string {
  return (p || '')
    .replace(/\\/g, '/')
    .replace(/\/{2,}/g, '/')
    .replace(/\/+$/, '')
}

/**
 * 硬禁名单：**绝不清理**的路径段（相对各 root 的尾段）。
 *
 * 覆盖用户数据 / 凭据 / 会话历史 / 插件本体 / Chromium 站点数据。
 * selftest G4 栅会逐条断言：没有任何可清理项等于、包含或**位于**这些路径之内
 * （例外见 {@link buildCleanAllowedPaths} 的白名单内嵌路径）。
 */
export const CLEAN_PROTECTED_SUFFIXES = [
  // 应用状态与用户数据
  'mir-state.json',
  'acp-chats',
  'acp-token-stats.json',
  'acp-usage-ledger.json',
  'assistant-tasks',
  'assistant-schedules',
  'plugin-data',
  'userscripts',
  'plugins',
  'remote-gateway.log',
  // ~/.mir 下的一切「用户/助手数据」
  '.mir/assistant-memory.md',
  '.mir/assistant-memory-archive',
  '.mir/assistant-workspace',
  '.mir/workspaces',
  '.mir/ingress.json',
  '.mir/mir-wiki',
  '.mir/remote-projects',
  '.mir/skills',
  // 内置智能体
  '.mir-harness/config.json',
  '.mir-harness/sessions',
  // pi
  '.pi/agent/sessions',
  '.pi/agent/auth.json',
  '.pi/agent/mcp-auth.json',
  // 热更新：生效链（active / previous）与状态文件
  'hot-updates/active.json',
  'hot-updates/boot-state.json',
  // Chromium 站点数据（删了会掉登录态 / IndexedDB / 本地存储）
  'Partitions/browser',
  'IndexedDB',
  'Local Storage',
  'Session Storage',
  'WebStorage',
  'Cookies',
  'Cookies-journal',
  'DIPS',
  'DIPS-wal',
  'Trust Tokens',
  'Trust Tokens-journal',
  'Preferences',
  'Local State',
  'shared_proto_db',
  'Network Persistent State',
  'File System',
  'blob_storage'
]

/**
 * 白名单例外：这些路径**位于某个受保护目录之内**，但本身是纯缓存，允许清理。
 *
 * - `plugins/.versions`：插件历史版本归档（插件本体在 `plugins/<pluginId>`，绝不碰）；
 * - `.mir/assistant-workspace/.ingress-cache`：ingress 发现缓存（30min 定时清理的同一目录）；
 * - `Partitions/browser/` 下的 5 个纯缓存子目录 + Dawn 三个 shader 缓存。
 */
export const CLEAN_ALLOWED_INSIDE_SUFFIXES = [
  'plugins/.versions',
  '.mir/assistant-workspace/.ingress-cache',
  // `.mir` 整棵树受保护（见 isProtectedCleanPath 的规则 5），这里把唯一的缓存目录放行
  '.mir/screenshots',
  'Partitions/browser/Cache',
  'Partitions/browser/Code Cache',
  'Partitions/browser/Service Worker',
  'Partitions/browser/GPUCache',
  'Partitions/browser/Shared Dictionary',
  'Partitions/browser/DawnCache',
  'Partitions/browser/DawnGraphiteCache',
  'Partitions/browser/DawnWebGPUCache'
]

/** 把「后缀」拼成绝对路径（`.mir/xxx` 落在 home 下，其余落在 userData 下）。 */
function resolveProtectedSuffix(suffix: string, roots: StorageRoots): string {
  const segs = suffix.split('/')
  if (segs[0] === '.mir') return joinPath(roots.home, ...segs)
  if (segs[0] === '.mir-harness') return joinPath(roots.home, ...segs)
  if (segs[0] === '.pi') return joinPath(roots.home, ...segs)
  return joinPath(roots.userData, ...segs)
}

/** 硬禁路径的绝对路径清单。 */
export function buildCleanProtectedPaths(roots: StorageRoots): string[] {
  return CLEAN_PROTECTED_SUFFIXES.map((suffix) => resolveProtectedSuffix(suffix, roots))
}

/** 受保护目录内允许清理的绝对路径清单。 */
export function buildCleanAllowedPaths(roots: StorageRoots): string[] {
  return CLEAN_ALLOWED_INSIDE_SUFFIXES.map((suffix) => resolveProtectedSuffix(suffix, roots))
}

/** 相对路径里出现 `..` 段（`/a/../b`、`..`、`a/..` 都算）。 */
const TRAVERSAL_SEGMENT_RE = /(^|\/)\.\.(\/|$)/

/**
 * 「这条路径绝对不能删吗？」
 *
 * 这是**第一道栅**（第二道是 cleaner 的 `unsafeDeleteReason()`）：凡是这里判 false 的，
 * 才有可能被删。所以「不依赖第二层也该拦住」的东西必须在这里就拦住：
 *
 * 0. **含 `..` 段的路径一律受保护** —— 归一化（分隔符 / 重复斜杠）之后再查，
 *    `plugins/.versions/../some-plugin` 这种「绕一圈落进受保护目录」的写法直接拦掉；
 * 1. **roots 本身与其祖先**（`userData` / `home` / `~/.mir` 所在根 / `worktreeParent` / `temp`）——
 *    删它就是删掉整个用户数据（`~/.mir` 是受保护后缀里的祖先关系，`/tmp` 这类
 *    root 本身没有对应后缀，过去只靠第二层的 root-itself 守卫兜着）；
 * 2. 就是受保护数据本身（`p === q`）；
 * 3. 是受保护数据的**祖先**（`q` 以 `p + '/'` 开头 → 删 p 会连带删掉受保护数据，
 *    典型翻车：把 `userData` / `~/.mir` 当成可清理目录）；
 * 4. 落在受保护数据**内部**（`p` 以 `q + '/'` 开头）且不在白名单例外内；
 * 5. 落在 `~/.mir` 之内（白名单例外已在上面放行）—— 整棵树当作用户/助手数据保护。
 *
 * ⚠️ 白名单例外只在「不在受保护根之内」时生效：roots 本身永远不受例外放行。
 */
export function isProtectedCleanPath(target: string, roots: StorageRoots): boolean {
  const p = normalizeStoragePath(target)
  if (!p) return true
  // 0. 含 `..` 段 → 直接受保护（先归一化再查，避免 `//` / `\` 混进来说不清）
  if (TRAVERSAL_SEGMENT_RE.test(p)) return true
  // 1. roots 本身与它们的祖先（只判「等于 / 是 root 的祖先」，不判「在 root 之内」——
  //    否则所有可清理路径都在 root 之内，会把整张清理表判成受保护）
  for (const root of [roots.userData, roots.home, roots.worktreeParent, roots.temp ?? '']) {
    if (typeof root !== 'string' || root.length === 0) continue
    const q = normalizeStoragePath(root)
    if (!q) continue
    if (p === q) return true
    if (q.startsWith(`${p}/`)) return true
  }
  for (const allowed of buildCleanAllowedPaths(roots)) {
    const a = normalizeStoragePath(allowed)
    if (p === a || p.startsWith(`${a}/`)) return false
  }
  // 5. `~/.mir` 下的**任何**路径一律受保护（白名单例外已在上面放行）。
  //    按「整个 .mir 都是应用/用户数据」的规则保护，而不是逐个后缀点名：
  //    历史上出现过、后来改名的目录（旧版本留下的项目锚点目录等）也因此自动在保护范围内，
  //    不会因为改名而从保护名单里掉出去（点名式清单需要逐个跟进，容易漏）。
  const mirRoot = normalizeStoragePath(joinPath(roots.home, '.mir'))
  if (mirRoot && (p === mirRoot || p.startsWith(`${mirRoot}/`))) return true
  for (const prot of buildCleanProtectedPaths(roots)) {
    const q = normalizeStoragePath(prot)
    if (p === q) return true
    if (q.startsWith(`${p}/`)) return true
    if (p.startsWith(`${q}/`)) return true
  }
  return false
}

/** 路径是否在某个 root 之内（含等于）。 */
export function isPathWithinRoots(target: string, roots: StorageRoots): boolean {
  const p = normalizeStoragePath(target)
  const list = [roots.userData, roots.home, roots.worktreeParent, roots.temp ?? '']
    .filter((r) => typeof r === 'string' && r.length > 0)
    .map(normalizeStoragePath)
  return list.some((r) => p === r || p.startsWith(`${r}/`))
}
