/**
 * 「状态 → 语义色」集中映射（渲染进程使用）。
 *
 * 会话侧枚举与任务侧 `status` 过去各抄一份硬编码色值，同语义不同色、
 * 紫色撞车、`cancelled`/`failed` 同色等问题都源于此。这里把两套状态收敛到
 * **五个语义分类**，每个分类只对应一个已存在的 CSS 语义变量（不新建 token）：
 *
 * | 语义   | 变量              | 任务侧 status        | 会话侧状态                                   |
 * | ------ | ----------------- | -------------------- | -------------------------------------------- |
 * | 进行中 | `--text-accent`   | `working`            | `starting` / `running` / `active` / `loading` |
 * | 已完成 | `--text-success`  | `done`               | `ready`                                      |
 * | 需注意 | `--text-warning`  | `blocked`            | `retrying` / `waiting_permission` / `interrupted` |
 * | 异常   | `--text-danger`   | `failed`             | `error`                                      |
 * | 未激活 | `--text-faint`    | `open` / `paused` / `cancelled` | `idle` / `closed` |
 *
 * 组件用法：
 *   - CSS class 体系：`:style="statusColorVars(task.status)"` 配合 `color: var(--status-color)`
 *   - 需要 class 切换的：保留现有 `is-<status>` class，但颜色统一写 `var(--text-*)`
 *
 * 这里只产出 CSS 变量名/引用，**不含任何具体色值**，因此深浅主题自动跟随
 * `main.css` 里的变量定义。
 */
import type { ToolCallStatus } from '@agentclientprotocol/sdk'
import type { AcpAgentStatus, AcpSessionStatus, AgentRunState } from './acp'
import type { AssistantQueueState, AssistantTaskStatus } from './assistantTasks'

/* -------------------------------------------------------------------------- */
/* 语义分类                                                                    */
/* -------------------------------------------------------------------------- */

export type StatusTone = 'active' | 'done' | 'attention' | 'error' | 'inactive'

/** 语义分类 → 前景色 CSS 变量 */
export const STATUS_TONE_VAR: Record<StatusTone, string> = {
  active: '--text-accent',
  done: '--text-success',
  attention: '--text-warning',
  error: '--text-danger',
  inactive: '--text-faint'
}

/** 语义分类 → 柔和背景 CSS 变量（`*-soft`） */
export const STATUS_TONE_SOFT_VAR: Record<StatusTone, string> = {
  active: '--accent-soft',
  done: '--success-soft',
  attention: '--warning-soft',
  error: '--danger-soft',
  inactive: '--bg-hover'
}

/**
 * 语义分类 → `bar` 档行级 3px 竖条的 CSS 变量。
 *
 * 与 {@link STATUS_TONE_VAR} 分开的原因：竖条是「有 vs 无状态」的**面积信号**，与
 * 文字/圆点要的「可读前景色」不是同一件事。
 *   - 「进行中」竖条取 `--text-accent`：它是对行底可读的那一档，对 --bg-secondary /
 *     --bg-hover 的对比度 8.05–7.17 / 5.20（≥3:1 图形下限），ΔE 49–61；
 *     若按直觉换成饱和的 `--accent`，sand/dark 上只有 2.85（<3），反而更弱。
 *   - 「空闲」竖条退成中性发丝线 `--border-strong`：一整列空闲行不再排一列彩色条，
 *     与进行中的条形成「有状态 / 无状态」的二元差，而不是只差一个色相。
 *
 * 实测（20 变体）：两种竖条的 ΔE 从改前的 17.47–26.02 提到 33.03–48.52
 * （最小值在 mist/dark；33.87 是 verdigris/dark 那一行，此前误引为最小值），
 * ΔL* 32.69–45.04（灰度/色盲下同样可辨）。
 */
export const STATUS_TONE_BAR_VAR: Record<StatusTone, string> = {
  active: '--text-accent',
  done: '--text-success',
  attention: '--text-warning',
  error: '--text-danger',
  inactive: '--border-strong'
}

/* -------------------------------------------------------------------------- */
/* 状态 → 语义分类                                                             */
/* -------------------------------------------------------------------------- */

/** 任务侧 `AssistantTaskStatus`（七值） */
export const TASK_STATUS_TONE: Record<AssistantTaskStatus, StatusTone> = {
  working: 'active',
  done: 'done',
  blocked: 'attention',
  failed: 'error',
  // 刚创建未开始：既非进行中也非异常
  open: 'inactive',
  // 用户主动暂停，等待恢复，不是异常
  paused: 'inactive',
  // 取消是人主动收尾，不是异常（历史上与 failed 同为红色）
  cancelled: 'inactive'
}

/** 会话侧 `AcpAgentStatus`（Agent 进程生命周期） */
export const ACP_AGENT_STATUS_TONE: Record<AcpAgentStatus, StatusTone> = {
  starting: 'active',
  ready: 'done',
  error: 'error',
  idle: 'inactive',
  closed: 'inactive'
}

/** 会话侧 `AcpSessionStatus` */
export const ACP_SESSION_STATUS_TONE: Record<AcpSessionStatus, StatusTone> = {
  active: 'active',
  // 加载/回放历史属于进行中，历史上被当成灰色
  loading: 'active',
  interrupted: 'attention',
  closed: 'inactive'
}

/** 会话侧 `AgentRunState`（全局运行态监控） */
export const AGENT_RUN_STATE_TONE: Record<AgentRunState, StatusTone> = {
  running: 'active',
  retrying: 'attention',
  // 等待用户确认授权：需注意（历史上是硬编码紫色，与任务 open 撞车）
  waiting_permission: 'attention',
  error: 'error',
  idle: 'inactive'
}

/**
 * 工具调用状态（ACP `ToolCall.status`），语义与会话侧一致。
 * 历史上的 `.dot-starting/.dot-ready/.dot-error` 三分支就是它的简化版。
 *
 * 类型直接 `import type` 自 SDK 的 `ToolCallStatus`（`types.gen.ts` 导出的
 * 具名联合），**不再手写快照**：SDK 升级增删协议状态时 `Record` 会报
 * TS2741/TS2353，避免 UI 侧静默失配。
 */
export type { ToolCallStatus }

export const TOOL_CALL_STATUS_TONE: Record<ToolCallStatus, StatusTone> = {
  pending: 'inactive',
  in_progress: 'active',
  completed: 'done',
  failed: 'error'
}

/* -------------------------------------------------------------------------- */
/* 列表徽章展示态（会话 / 任务 / 定时）                                          */
/* -------------------------------------------------------------------------- */

/**
 * 定时任务在侧栏列表里的 4 个展示态。
 * 与 `ScheduleRunStatus` 的区别：这里额外区分「已启用但还没跑」与「已暂停」，
 * 而 `running` / `error` 直接复用运行结果的语义。
 */
export type ScheduleBadgeStatus = 'enabled' | 'running' | 'paused' | 'error'

export const SCHEDULE_BADGE_TONE: Record<ScheduleBadgeStatus, StatusTone> = {
  // 已启用 = 正常待命（历史上是绿色圆点）
  enabled: 'done',
  running: 'active',
  // 暂停是人主动收尾，不是异常
  paused: 'inactive',
  error: 'error'
}

/* -------------------------------------------------------------------------- */
/* 队列态                                                                      */
/* -------------------------------------------------------------------------- */

/**
 * `queueState` 六值里只有两个是「卡住」的异常语义：
 * - `dependency_alert`：上游任务 failed / cancelled，本任务被连带卡住，需要人介入 → 红
 * - `blocked`：任务自身进入阻塞，等待外部处理 → 黄（与任务 status `blocked` 一致）
 * 其余值（`waiting_dependency` / `ready` / `dispatched` / `none`）是正常流转，
 * 不加色（保持中性色）。
 *
 * 类型 `import type` 自 `assistantTasks.ts` 的 `AssistantQueueState`（而非在此
 * 手写一份），上游增删值时下面的 `Record` 会报 TS2741/TS2353。
 */
export type { AssistantQueueState }

/**
 * 中性（正常流转）队列态对应的前景色变量。
 *
 * 必须**显式**给出而不是返回 `{}`：队列文案在任务卡内是 `.task-card` 的后代，
 * 而 `.task-card` 自身用 `:style="taskStatusColorVars(task.status)"` 写了
 * `--status-color`。CSS 自定义属性**默认继承**，所以子元素必然继承到任务状态色，
 * 且 `var(--status-color, <fallback>)` 的 fallback **永远不会生效**（Chrome 实测：
 * working 任务下的中性队列文案渲染成 `rgb(122,170,255)` 蓝色）。只有在子元素上
 * 显式写 `--status-color` 才能断开继承。
 */
export const QUEUE_NEUTRAL_COLOR_VAR = '--text-secondary'

export const QUEUE_STATE_TONE: Record<AssistantQueueState, StatusTone | null> = {
  waiting_dependency: null,
  ready: null,
  dependency_alert: 'error',
  dispatched: null,
  blocked: 'attention',
  none: null
}

/* -------------------------------------------------------------------------- */
/* 取值函数                                                                    */
/* -------------------------------------------------------------------------- */

function varRef(name: string): string {
  return `var(${name})`
}

/** 语义分类 → `var(--text-*)` */
export function toneColor(tone: StatusTone | null | undefined): string | undefined {
  if (!tone) return undefined
  return varRef(STATUS_TONE_VAR[tone])
}

/** 语义分类 → `var(--*-soft)` */
export function toneSoftColor(tone: StatusTone | null | undefined): string | undefined {
  if (!tone) return undefined
  return varRef(STATUS_TONE_SOFT_VAR[tone])
}

/** 语义分类 → `bar` 档竖条色 `var(...)` */
export function toneBarColor(tone: StatusTone | null | undefined): string | undefined {
  if (!tone) return undefined
  return varRef(STATUS_TONE_BAR_VAR[tone])
}

/**
 * 语义分类 → 描边色：`color-mix()` 现有前景变量，避免再引入硬编码 rgba。
 * 与既有 `color-mix(in srgb, var(--text-warning) 45%, transparent)` 写法一致。
 */
export function toneBorderColor(tone: StatusTone | null | undefined, ratio = 40): string | undefined {
  if (!tone) return undefined
  return `color-mix(in srgb, var(${STATUS_TONE_VAR[tone]}) ${ratio}%, transparent)`
}

/** 任务 status → 语义分类 */
export function taskStatusTone(status: AssistantTaskStatus): StatusTone {
  return TASK_STATUS_TONE[status] ?? 'inactive'
}

/** Agent 进程状态 → 语义分类 */
export function agentStatusTone(status: AcpAgentStatus): StatusTone {
  return ACP_AGENT_STATUS_TONE[status] ?? 'inactive'
}

/** Agent 进程状态 → `:style` 变量对象 */
export function agentStatusColorVars(status: AcpAgentStatus): Record<string, string> {
  const tone = agentStatusTone(status)
  return {
    '--status-color': toneColor(tone)!,
    '--status-soft': toneSoftColor(tone)!,
    '--status-border': toneBorderColor(tone)!,
    '--status-bar': toneBarColor(tone)!
  }
}

/** 会话状态 → 语义分类 */
export function sessionStatusTone(status: AcpSessionStatus): StatusTone {
  return ACP_SESSION_STATUS_TONE[status] ?? 'inactive'
}

/** 会话状态 → `:style` 变量对象 */
export function sessionStatusColorVars(status: AcpSessionStatus): Record<string, string> {
  const tone = sessionStatusTone(status)
  return {
    '--status-color': toneColor(tone)!,
    '--status-soft': toneSoftColor(tone)!,
    '--status-border': toneBorderColor(tone)!,
    '--status-bar': toneBarColor(tone)!
  }
}

/** Agent 运行态 → 语义分类 */
export function agentRunStateTone(state: AgentRunState): StatusTone {
  return AGENT_RUN_STATE_TONE[state] ?? 'inactive'
}

/** Agent 运行态 → `:style` 变量对象 */
export function agentRunStateColorVars(state: AgentRunState): Record<string, string> {
  const tone = agentRunStateTone(state)
  return {
    '--status-color': toneColor(tone)!,
    '--status-soft': toneSoftColor(tone)!,
    '--status-border': toneBorderColor(tone)!,
    '--status-bar': toneBarColor(tone)!
  }
}

/** 定时任务展示态 → 语义分类 */
export function scheduleBadgeTone(status: string | null | undefined): StatusTone {
  if (!status) return 'inactive'
  return SCHEDULE_BADGE_TONE[status as ScheduleBadgeStatus] ?? 'inactive'
}

/** 定时任务展示态 → `:style` 变量对象 */
export function scheduleBadgeColorVars(status: string | null | undefined): Record<string, string> {
  const tone = scheduleBadgeTone(status)
  return {
    '--status-color': toneColor(tone)!,
    '--status-soft': toneSoftColor(tone)!,
    '--status-border': toneBorderColor(tone)!,
    '--status-bar': toneBarColor(tone)!
  }
}

/**
 * 工具调用状态 → 语义分类。
 *
 * 未知值（SDK 升级带来的协议外状态）与 `taskStatusTone` / `agentStatusTone` /
 * `sessionStatusTone` / `agentRunStateTone` / `queueStateTone` 一致地降级为
 * `inactive`：未知≠进行中，不能给它蓝色与脉动而误报为活跃工作。
 */
export function toolCallStatusTone(status: string | null | undefined): StatusTone {
  if (!status) return 'inactive'
  return TOOL_CALL_STATUS_TONE[status as ToolCallStatus] ?? 'inactive'
}

/** 工具调用状态 → `:style` 变量对象 */
export function toolCallStatusColorVars(status: string | null | undefined): Record<string, string> {
  const tone = toolCallStatusTone(status)
  return {
    '--status-color': toneColor(tone)!,
    '--status-soft': toneSoftColor(tone)!,
    '--status-border': toneBorderColor(tone)!,
    '--status-bar': toneBarColor(tone)!
  }
}

/** 队列态 → 语义分类（正常流转返回 null，表示不加色） */
export function queueStateTone(state: AssistantQueueState | null | undefined): StatusTone | null {
  if (!state) return null
  return QUEUE_STATE_TONE[state] ?? null
}

/**
 * 任务 status → 可直接绑到 `:style` 的 CSS 变量对象。
 * 组件 CSS 里写 `color: var(--status-color)` / `background: var(--status-soft)`
 * / `border-color: var(--status-border)` 即可，class 不用再为每个状态写一条规则。
 */
export function taskStatusColorVars(status: AssistantTaskStatus): Record<string, string> {
  const tone = taskStatusTone(status)
  return {
    '--status-color': toneColor(tone)!,
    '--status-soft': toneSoftColor(tone)!,
    '--status-border': toneBorderColor(tone)!,
    '--status-bar': toneBarColor(tone)!
  }
}

/**
 * 队列态 → `:style` 变量对象。
 *
 * 中性值（正常流转）也**显式**写入 `--status-color`，不返回 `{}`：
 * 队列文案是 `.task-card`（自身带 `--status-color`）的后代，而自定义属性默认
 * 继承，`var()` 的 fallback 不会被触发，返回 `{}` 会把任务状态色带到中性文案上。
 * 详见 `QUEUE_NEUTRAL_COLOR_VAR` 的注释。
 */
export function queueStateColorVars(state: AssistantQueueState | null | undefined): Record<string, string> {
  const tone = queueStateTone(state)
  if (!tone) {
    return {
      '--status-color': varRef(QUEUE_NEUTRAL_COLOR_VAR),
      '--status-bar': varRef(QUEUE_NEUTRAL_COLOR_VAR)
    }
  }
  return {
    '--status-color': toneColor(tone)!,
    '--status-soft': toneSoftColor(tone)!,
    '--status-border': toneBorderColor(tone)!,
    '--status-bar': toneBarColor(tone)!
  }
}
