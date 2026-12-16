/**
 * 任务编排 DAG 图构建（主进程 ↔ 渲染进程共享，**纯函数、零依赖、不 import electron**）。
 *
 * 输入是渲染层 `useRemoteStore().allMergedTasks`（热存 `assistant:tasks-list` +
 * 归档 `assistant:tasks-history` 合并结果），输出可直接喂给 SVG 渲染的分层布局：
 *
 *   - **依赖边** `dep → task`（来自 `task.dependsOn`）：实线箭头，表示「必须等上游完成」；
 *   - **父子边** `parent → child`（来自 `parentTaskId`）：淡虚线，表示「需求单 → 子步骤」归属。
 *
 * 分层用 Kahn 拓扑 + longest-path（`layer(v) = max(layer(u)) + 1`），层内先按
 * (状态优先级, stage 序, createdAt) 稳定排序，再做一次重心（barycenter）排序减少交叉。
 * 同层节点数最大值即**静态并行度**（`maxWidth`）。
 *
 * **环防御**：任务写入时 `TaskStore.validateDependencies()`（taskStore.ts:570-586）已用三色
 * DFS 拒绝 `dependency_cycle`，正常数据必然无环；但归档裁剪、手工改 `tasks.json` 或
 * `normalizeTask()` 的宽松加载都可能让渲染层拿到环/自依赖。此处队列空但仍有剩余节点时
 * **不抛错、不死循环**：把它们标记进 `cycleNodeIds` 并统一放到最后一层。
 *
 * 本模块只产出「文案键 + 语义色调」，不含任何具体色值，颜色一律由
 * `src/shared/statusColors.ts` 的 `taskStatusColorVars()` 在渲染层给出。
 */
import type {
  AssistantAttentionKind,
  AssistantDependencyAlert,
  AssistantQueueState,
  AssistantTaskFailure,
  AssistantTaskKind,
  AssistantTaskStage,
  AssistantTaskStatus,
  AssistantWaitingOn
} from './assistantTasks'
import { taskStatusTone, type StatusTone } from './statusColors'

/* -------------------------------------------------------------------------- */
/* 坐标常量（与 GitGraphTab.vue 的 ROW_H/LANE_W/PAD_X 同一量级）                 */
/* -------------------------------------------------------------------------- */

/** 节点宽（两行文字：标题 13 字 + 副行 16 字，左右各 10px 内边距） */
export const NODE_W = 184
/** 节点高 */
export const NODE_H = 44
/** 层间横向间距（= 边的水平可走线宽度） */
export const GAP_X = 22
/** 层内行间距 */
export const GAP_Y = 40
/** 画布四周留白 */
export const PAD = 16
/** 规模护栏：超过该节点数按输入顺序裁剪，并置 `truncated` 提示 */
export const MAX_GRAPH_NODES = 200

/** 标题 / 副行的字符截断上限（SVG 无 text-overflow，只能手工截） */
export const TITLE_MAX_CHARS = 13
export const SUBLINE_MAX_CHARS = 16

/* -------------------------------------------------------------------------- */
/* 输入 / 输出类型                                                             */
/* -------------------------------------------------------------------------- */

/**
 * 图构建所需的最小任务投影。
 *
 * `AssistantTaskView` 在结构上直接满足本接口（`taskId` / `goal` / `status` 必填，
 * 其余可选），因此渲染层可以原样传 `allMergedTasks`；自测也能用最小对象构造夹具。
 */
export interface TaskGraphInput {
  taskId: string
  goal: string
  status: AssistantTaskStatus
  waitingOn?: AssistantWaitingOn
  kind?: AssistantTaskKind
  stage?: AssistantTaskStage
  parentTaskId?: string | null
  dependsOn?: string[]
  attention?: { kind: AssistantAttentionKind; question?: string } | null
  blockedReason?: string
  failure?: AssistantTaskFailure | null
  dependencyAlerts?: AssistantDependencyAlert[]
  queueState?: AssistantQueueState
  queueText?: string
  createdAt?: number
  updatedAt?: number
  archived?: boolean
  refs?: { parentTaskId?: string | null } | null
}

export type TaskGraphEdgeKind = 'dep' | 'parent'

export interface TaskGraphNode {
  taskId: string
  goal: string
  /** 截断后的标题（组件直接渲染，不再二次处理） */
  title: string
  status: AssistantTaskStatus
  kind?: AssistantTaskKind
  stage?: AssistantTaskStage
  /** 拓扑层号（0 起，即列） */
  layer: number
  /** 层内行号（0 起） */
  row: number
  x: number
  y: number
  w: number
  h: number
  /** 语义色调（来自 TASK_STATUS_TONE，不新造 token） */
  tone: StatusTone
  queueState: AssistantQueueState
  /** blocked + attention 时的卡点类型（提问 / 审批 / 决策） */
  attentionKind?: AssistantAttentionKind
  /** 副行文案的 i18n key（始终存在，供断言与兜底） */
  sublineKey: string
  /** 副行的具体文案（如 attention.question / blockedReason），有则优先于 key 渲染 */
  sublineText?: string
  sublineParams?: Record<string, string>
  /** 卡在依赖上（dependsOn 里存在未完成/缺失的上游） */
  waitingOnDependency: boolean
  /** 由环兜底放入最后一层 */
  isCycle: boolean
  archived: boolean
}

export interface TaskGraphEdge {
  id: string
  from: string
  to: string
  kind: TaskGraphEdgeKind
  /** 依赖边：上游尚未 done（边为「未满足」态，渲染成弱化虚线） */
  pending: boolean
}

export interface TaskGraphDanglingEdge {
  from: string
  to: string
  kind: TaskGraphEdgeKind
}

export interface TaskGraphStats {
  total: number
  /** 运行中（status === 'working'） */
  working: number
  /** 可立即派发（open 且依赖就绪、无依赖告警） */
  ready: number
  /** 阻塞（status === 'blocked'） */
  blocked: number
  /** 带卡点提问/审批/决策（blocked + attention） */
  attention: number
}

export interface TaskGraph {
  nodes: TaskGraphNode[]
  edges: TaskGraphEdge[]
  /** 每层的 taskId 列表（layers[i] = 第 i 层） */
  layers: string[][]
  layerCount: number
  /** 静态并行度 = 同层节点数最大值 */
  maxWidth: number
  cycleNodeIds: string[]
  danglingEdges: TaskGraphDanglingEdge[]
  stats: TaskGraphStats
  /** 画布尺寸（含 PAD 留白），空图时为 0 */
  width: number
  height: number
  /** 超过 MAX_GRAPH_NODES 被裁剪 */
  truncated: boolean
  omittedCount: number
}

/* -------------------------------------------------------------------------- */
/* 排序与文案派生                                                              */
/* -------------------------------------------------------------------------- */

/** 层内状态优先级：卡点/阻塞优先浮到同层最上方（对齐 RemotePanel 的 TASK_STATUS_PRIORITY） */
const STATUS_ORDER: Record<AssistantTaskStatus, number> = {
  blocked: 0,
  working: 1,
  paused: 2,
  open: 3,
  failed: 4,
  done: 5,
  cancelled: 6
}

const STAGE_ORDER: Record<AssistantTaskStage, number> = {
  research: 0,
  design: 1,
  implement: 2,
  verify: 3,
  release: 4
}

/** SVG 里没有 text-overflow：按字符数手工截断并补省略号 */
export function truncateLabel(text: string, max: number): string {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (clean.length <= max) return clean
  return `${clean.slice(0, Math.max(1, max - 1))}…`
}

/** 节点副行的 i18n key（纯函数，供断言直接比较 key 字符串） */
export function dagSublineKey(input: TaskGraphInput): string {
  const waitingOn = input.waitingOn ?? 'none'
  const alerts = input.dependencyAlerts?.length ?? 0
  switch (input.status) {
    case 'blocked':
      if (input.attention) return `remote.taskAttentionKinds.${input.attention.kind}`
      if (alerts > 0) return 'remote.taskDagDependencyAlert'
      return `remote.taskWaitingOn.${waitingOn}`
    case 'failed':
      return input.failure?.code ? 'remote.taskDagFailedCode' : 'remote.taskDagFailed'
    case 'working':
      return 'remote.taskWaitingOn.worker'
    case 'paused':
      return 'remote.taskDagPaused'
    case 'done':
      return 'remote.taskDagDone'
    case 'cancelled':
      return 'remote.taskDagCancelled'
    case 'open':
      if (alerts > 0) return 'remote.taskDagDependencyAlert'
      if (waitingOn === 'dependency' || input.queueState === 'waiting_dependency') {
        return 'remote.taskWaitingOn.dependency'
      }
      if (input.queueState === 'ready') return 'remote.taskDagReady'
      return `remote.taskWaitingOn.${waitingOn}`
    default:
      return `remote.taskWaitingOn.${waitingOn}`
  }
}

/** 副行的具体文案（有则优先于 key 渲染）：卡点问题 > 阻塞原因 > undefined */
function dagSublineText(input: TaskGraphInput): string | undefined {
  if (input.status === 'blocked' && input.attention?.question) return input.attention.question
  if (input.status === 'blocked' && input.blockedReason) return input.blockedReason
  return undefined
}

/** 可立即派发：open 且依赖就绪（无依赖告警）；给了 queueState 时以 store 的判定为准 */
function isReadyTask(input: TaskGraphInput): boolean {
  if (input.status !== 'open') return false
  if ((input.dependencyAlerts?.length ?? 0) > 0) return false
  if (input.queueState) return input.queueState === 'ready'
  return (input.waitingOn ?? 'assistant') === 'assistant'
}

function parentIdOf(input: TaskGraphInput): string | null {
  const fromRefs = input.refs?.parentTaskId ?? null
  const direct = input.parentTaskId ?? null
  return (fromRefs || direct || null) as string | null
}

/* -------------------------------------------------------------------------- */
/* 图构建                                                                      */
/* -------------------------------------------------------------------------- */

export interface BuildTaskGraphOptions {
  /** 覆盖规模护栏（自测用） */
  maxNodes?: number
}

export function buildTaskGraph(
  tasks: readonly TaskGraphInput[],
  opts: BuildTaskGraphOptions = {}
): TaskGraph {
  const limit = Math.max(1, Math.floor(opts.maxNodes ?? MAX_GRAPH_NODES))
  const truncated = tasks.length > limit
  const input = truncated ? tasks.slice(0, limit) : [...tasks]

  const byId = new Map<string, TaskGraphInput>()
  for (const t of input) {
    if (t && typeof t.taskId === 'string' && t.taskId && !byId.has(t.taskId)) byId.set(t.taskId, t)
  }
  const ids = [...byId.keys()]

  /* --- 建边（依赖边 + 父子边），端点缺失的记 danglingEdges，不丢不抛 --- */
  const edges: TaskGraphEdge[] = []
  const danglingEdges: TaskGraphDanglingEdge[] = []
  /** 分层用邻接表：dep + parent 都参与（需求单→子步骤要分层，否则整棵树挤在第 0 层） */
  const outAdj = new Map<string, string[]>()
  const inDeg = new Map<string, number>()
  for (const id of ids) {
    outAdj.set(id, [])
    inDeg.set(id, 0)
  }
  const selfLoops = new Set<string>()

  const addEdge = (from: string, to: string, kind: TaskGraphEdgeKind): void => {
    if (!byId.has(from) || !byId.has(to)) {
      danglingEdges.push({ from, to, kind })
      return
    }
    if (from === to) {
      // 自依赖：不能画成边（会渲染成零长路径），记 dangling + 标记为环节点
      selfLoops.add(to)
      danglingEdges.push({ from, to, kind })
      return
    }
    const fromTask = byId.get(from)!
    edges.push({
      id: `${from}->${to}:${kind}`,
      from,
      to,
      kind,
      pending: kind === 'dep' ? fromTask.status !== 'done' : false
    })
    outAdj.get(from)!.push(to)
    inDeg.set(to, (inDeg.get(to) ?? 0) + 1)
  }

  for (const id of ids) {
    const task = byId.get(id)!
    for (const dep of task.dependsOn ?? []) {
      if (typeof dep !== 'string' || !dep) continue
      addEdge(dep, id, 'dep')
    }
    const parent = parentIdOf(task)
    if (parent) addEdge(parent, id, 'parent')
  }

  /* --- Kahn 拓扑 + longest-path 分层 --- */
  const layerOf = new Map<string, number>()
  const queue: string[] = []
  for (const id of ids) {
    if ((inDeg.get(id) ?? 0) === 0) {
      layerOf.set(id, 0)
      queue.push(id)
    }
  }
  let head = 0
  while (head < queue.length) {
    const cur = queue[head++]
    const curLayer = layerOf.get(cur) ?? 0
    for (const next of outAdj.get(cur) ?? []) {
      const nextLayer = layerOf.get(next) ?? 0
      if (curLayer + 1 > nextLayer) layerOf.set(next, curLayer + 1)
      const deg = (inDeg.get(next) ?? 0) - 1
      inDeg.set(next, deg)
      if (deg === 0) queue.push(next)
    }
  }

  /* --- 环防御：队列空但仍有未分层节点 → 收进最后一层并标记，绝不抛错 --- */
  const resolvedMaxLayer = layerOf.size > 0 ? Math.max(...layerOf.values()) : -1
  const cycleNodeIds: string[] = []
  for (const id of ids) {
    if (layerOf.has(id)) continue
    cycleNodeIds.push(id)
  }
  for (const id of selfLoops) {
    if (!cycleNodeIds.includes(id)) cycleNodeIds.push(id)
  }
  const cycleLayer = resolvedMaxLayer + 1
  for (const id of cycleNodeIds) {
    if (!layerOf.has(id)) layerOf.set(id, cycleLayer)
  }

  const layerCount = layerOf.size > 0 ? Math.max(...layerOf.values()) + 1 : 0

  /* --- 层内排序：基础键 → 重心排序 --- */
  const baseKey = (id: string): [number, number, number, string] => {
    const t = byId.get(id)!
    return [
      STATUS_ORDER[t.status] ?? 9,
      STAGE_ORDER[t.stage ?? 'implement'] ?? 9,
      t.createdAt ?? 0,
      id
    ]
  }
  const layerBuckets: string[][] = Array.from({ length: layerCount }, () => [])
  for (const id of ids) {
    const layer = layerOf.get(id) ?? 0
    layerBuckets[layer]?.push(id)
  }
  for (const bucket of layerBuckets) {
    bucket.sort((a, b) => {
      const ka = baseKey(a)
      const kb = baseKey(b)
      for (let i = 0; i < 3; i++) {
        const d = (ka[i] as number) - (kb[i] as number)
        if (d !== 0) return d
      }
      return ka[3] < kb[3] ? -1 : ka[3] > kb[3] ? 1 : 0
    })
  }
  // 重心排序：第 i 层的节点按「上一层前驱的平均行号」重排（无前驱者保持原位）
  const rowIndex = new Map<string, number>()
  layerBuckets[0]?.forEach((id, idx) => rowIndex.set(id, idx))
  const predecessors = new Map<string, string[]>()
  for (const e of edges) {
    const list = predecessors.get(e.to)
    if (list) list.push(e.from)
    else predecessors.set(e.to, [e.from])
  }
  for (let layer = 1; layer < layerBuckets.length; layer++) {
    const bucket = layerBuckets[layer]
    const weight = new Map<string, number>()
    bucket.forEach((id, idx) => {
      const preds = (predecessors.get(id) ?? []).filter((p) => rowIndex.has(p))
      const sum = preds.reduce((acc, p) => acc + (rowIndex.get(p) ?? 0), 0)
      weight.set(id, preds.length > 0 ? sum / preds.length : idx)
    })
    const order = new Map<string, number>()
    bucket.forEach((id, idx) => order.set(id, idx))
    bucket.sort((a, b) => {
      const d = (weight.get(a) ?? 0) - (weight.get(b) ?? 0)
      if (d !== 0) return d
      return (order.get(a) ?? 0) - (order.get(b) ?? 0)
    })
    bucket.forEach((id, idx) => rowIndex.set(id, idx))
  }

  /* --- 坐标 --- */
  const nodes: TaskGraphNode[] = []
  let maxWidth = 0
  for (let layer = 0; layer < layerBuckets.length; layer++) {
    const bucket = layerBuckets[layer]
    maxWidth = Math.max(maxWidth, bucket.length)
    bucket.forEach((id, row) => {
      const t = byId.get(id)!
      const attentionKind =
        t.status === 'blocked' && t.attention ? t.attention.kind : undefined
      const sublineParams = t.status === 'failed' && t.failure?.code
        ? { code: t.failure.code }
        : undefined
      const sublineText = dagSublineText(t)
      nodes.push({
        taskId: id,
        goal: t.goal,
        title: truncateLabel(t.goal, TITLE_MAX_CHARS),
        status: t.status,
        ...(t.kind ? { kind: t.kind } : {}),
        ...(t.stage ? { stage: t.stage } : {}),
        layer,
        row,
        x: PAD + layer * (NODE_W + GAP_X),
        y: PAD + row * (NODE_H + GAP_Y),
        w: NODE_W,
        h: NODE_H,
        tone: taskStatusTone(t.status),
        queueState: t.queueState ?? 'none',
        ...(attentionKind ? { attentionKind } : {}),
        sublineKey: dagSublineKey(t),
        ...(sublineText ? { sublineText: truncateLabel(sublineText, SUBLINE_MAX_CHARS) } : {}),
        ...(sublineParams ? { sublineParams } : {}),
        waitingOnDependency: (t.dependsOn ?? []).some((dep) => byId.get(dep)?.status !== 'done'),
        isCycle: cycleNodeIds.includes(id),
        archived: Boolean(t.archived)
      })
    })
  }

  /* --- 统计（并行度三值：静态 maxWidth / 运行中 working / 可立即派发 ready） ---
   *
   * 口径必须与 `nodes` 一致：`nodes` 由 `byId` 对 `taskId` 去重后产出，因此这里
   * 统一遍历 `byId.values()`，不能用原始 `input`（入参含重复 taskId 时会出现
   * 「total=2 但 working=2」这类自相矛盾的统计）。
   */
  const uniqueTasks = [...byId.values()]
  const stats: TaskGraphStats = {
    total: nodes.length,
    working: uniqueTasks.filter((t) => t.status === 'working').length,
    ready: uniqueTasks.filter((t) => isReadyTask(t)).length,
    blocked: uniqueTasks.filter((t) => t.status === 'blocked').length,
    attention: uniqueTasks.filter((t) => t.status === 'blocked' && Boolean(t.attention)).length
  }

  return {
    nodes,
    edges,
    layers: layerBuckets,
    layerCount,
    maxWidth,
    cycleNodeIds,
    danglingEdges,
    stats,
    width: nodes.length === 0 ? 0 : PAD * 2 + layerCount * NODE_W + Math.max(0, layerCount - 1) * GAP_X,
    height: nodes.length === 0 ? 0 : PAD * 2 + maxWidth * NODE_H + Math.max(0, maxWidth - 1) * GAP_Y,
    truncated,
    omittedCount: truncated ? tasks.length - input.length : 0
  }
}

/* -------------------------------------------------------------------------- */
/* 边路径（同列直连、跨列三次贝塞尔，参照 GitGraphTab.vue 的 edgePath）           */
/* -------------------------------------------------------------------------- */

/**
 * 从 `from` 节点右缘连到 `to` 节点左缘的 SVG path。
 *
 * - 依赖边（`dep`）：同行走直线，跨行走水平三次贝塞尔；
 * - 父子边（`parent`）：**一律向下绕行**（控制点落在本行下方的行间距里），
 *   这样「需求单 → 子步骤」的长距离连线不会与依赖边抢同一条中线，
 *   视觉上也更像树形括号。
 */
export function dagEdgePath(
  from: TaskGraphNode,
  to: TaskGraphNode,
  kind: TaskGraphEdgeKind = 'dep'
): string {
  const x1 = from.x + from.w
  const y1 = from.y + from.h / 2
  const x2 = to.x
  const y2 = to.y + to.h / 2
  if (kind === 'parent') {
    // 绕行深度取行间距的一半，保证曲线留在两行之间的空白里
    const dip = Math.min(GAP_Y / 2, 20)
    return `M ${x1} ${y1} C ${x1 + dip} ${y1 + dip}, ${x2 - dip} ${y2 + dip}, ${x2} ${y2}`
  }
  if (Math.abs(y2 - y1) < 0.5) {
    return `M ${x1} ${y1} L ${x2} ${y2}`
  }
  const dx = Math.max(18, Math.abs(x2 - x1) / 2)
  return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`
}
