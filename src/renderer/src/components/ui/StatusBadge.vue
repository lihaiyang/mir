<template>
  <span
    v-if="showDot || showIcon || showText"
    class="sb"
    :class="[`sb--${statusStyle}`, `sb--${size}`, `sb--tone-${tone}`]"
    :style="vars"
    :title="tooltip"
    :data-status="status"
    :data-glyph="glyph"
    :data-dot="showDot ? dotShape : null"
  >
    <span v-if="showDot" class="sb-dot" :class="`sb-dot--${dotShape}`" aria-hidden="true" />

    <svg
      v-if="showIcon"
      class="sb-ico"
      :width="iconSize"
      :height="iconSize"
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <!-- 进行中：实心播放三角（形状与其余状态天然可区分） -->
      <path v-if="glyph === 'play'" d="M3.2 2.4 10 6 3.2 9.6Z" fill="currentColor" stroke="none" />
      <!-- 已完成：对勾 -->
      <path v-else-if="glyph === 'check'" d="M2.6 6.4 5 8.9 9.6 3.3" stroke-width="1.9" />
      <!-- 需注意：圆环 + 感叹号 -->
      <g v-else-if="glyph === 'warn'">
        <circle cx="6" cy="6" r="4.5" stroke-width="1.4" />
        <path d="M6 3.5v3" stroke-width="1.6" />
        <circle cx="6" cy="8.5" r="0.75" fill="currentColor" stroke="none" />
      </g>
      <!-- 异常：叉 -->
      <path v-else-if="glyph === 'cross'" d="M3.4 3.4 8.6 8.6M8.6 3.4 3.4 8.6" stroke-width="1.8" />
      <!-- 未激活：空心圆环 -->
      <circle v-else-if="glyph === 'ring'" cx="6" cy="6" r="3.5" stroke-width="1.4" />
      <!-- 已取消：横杠 -->
      <path v-else-if="glyph === 'dash'" d="M2.8 6h6.4" stroke-width="1.8" />
      <!-- 重试中：回转箭头 -->
      <g v-else-if="glyph === 'retry'">
        <path d="M9.1 4.5A3.6 3.6 0 1 0 9.6 6.3" stroke-width="1.4" />
        <path d="M9.5 2.5v2.2H7.3" stroke-width="1.4" />
      </g>
      <!-- 定时已启用：时钟 -->
      <g v-else-if="glyph === 'clock'">
        <circle cx="6" cy="6" r="4.4" stroke-width="1.4" />
        <path d="M6 3.6V6l1.9 1.2" stroke-width="1.4" />
      </g>
      <!-- 待你回答：问号 -->
      <g v-else-if="glyph === 'question'">
        <circle cx="6" cy="6" r="4.5" stroke-width="1.4" />
        <path d="M4.7 4.9a1.35 1.35 0 1 1 2.2 1.05c-.5.4-.85.7-.85 1.35" stroke-width="1.4" />
        <circle cx="6" cy="8.7" r="0.7" fill="currentColor" stroke="none" />
      </g>
      <!-- 待你拍板：三角形感叹号（与圆环-! / 盾牌都不同形） -->
      <g v-else-if="glyph === 'triangle'">
        <path d="M6 1.9 10.8 10.1H1.2Z" stroke-width="1.35" stroke-linejoin="round" />
        <path d="M6 5v2.1" stroke-width="1.4" />
        <circle cx="6" cy="8.6" r="0.7" fill="currentColor" stroke="none" />
      </g>
      <!-- 待你确认：盾牌 + 对勾 -->
      <g v-else-if="glyph === 'shield'">
        <path d="M6 1.7 9.6 3.05v3.2c0 2.1-1.55 3.35-3.6 4.05-2.05-.7-3.6-1.95-3.6-4.05v-3.2Z" stroke-width="1.35" />
        <path d="M4.3 6.05 5.5 7.3 7.9 4.75" stroke-width="1.4" />
      </g>
      <!-- 兜底：实心小圆 -->
      <circle v-else cx="6" cy="6" r="2.6" fill="currentColor" stroke="none" />
    </svg>

    <span v-if="showText" class="sb-txt">{{ text }}</span>
  </span>
</template>

<script setup lang="ts">
/**
 * 列表行状态徽章（会话 / 任务 / 定时）。
 *
 * 三档样式由设置项 `statusStyle` 决定（capsule / dotText / bar），全部颜色只经
 * `shared/statusColors.ts` 产出的 `--status-*` 变量，深浅主题自动跟随；没有任何
 * 硬编码色值。
 *
 * 可访问性：每个状态都有**形状/图标**差异（不只换颜色）＋ i18n 文字 + title 提示，
 * 因此在色弱、纯色模式下依然可区分。
 *
 * `bar` 档不是行内元素：它只渲染一个兜底小圆点，整行的 3px 竖向色条由父级用
 * `::before` + `--status-color`（`taskStatusColorVars` / `agentRunStateColorVars` /
 * `scheduleBadgeColorVars`）绘制。
 */
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import type { AgentRunState } from '@shared/acp'
import type { AssistantTaskStatus } from '@shared/assistantTasks'
import {
  agentRunStateTone,
  scheduleBadgeTone,
  taskStatusTone,
  toneBorderColor,
  toneColor,
  toneSoftColor,
  type StatusTone
} from '@shared/statusColors'
import { useSettingsStore } from '../../stores/settings'

const props = withDefaults(
  defineProps<{
    /** 状态所属的列表类型 */
    kind: 'task' | 'session' | 'schedule'
    /** 原始状态值（task: AssistantTaskStatus / session: AgentRunState / schedule: ScheduleBadgeStatus） */
    status: string
    /** 尺寸档：xs 最紧凑（10px 文字）、sm 默认（11px 文字）、md 放大一档（12px 文字） */
    size?: 'xs' | 'sm' | 'md'
    /** 是否显示文字标签；`bar` 档无论传什么都只显示兜底圆点 */
    withText?: boolean
    /** 覆盖文字标签（如「重试 3/4」），不影响颜色与图标 */
    liveText?: string
    /** 原生 tooltip；不传时回落到状态文案 */
    title?: string
    /** 任务 blocked 且有 attention 时，用它区分 提问 / 审批 / 决策 */
    attentionKind?: 'question' | 'approval' | 'decision'
  }>(),
  { size: 'sm', withText: true }
)

const { t } = useI18n()
const settingsStore = useSettingsStore()

const statusStyle = computed(() => settingsStore.settings.statusStyle)

const TASK_LABEL_KEYS: Record<string, string> = {
  open: 'remote.status.taskOpen',
  working: 'remote.status.taskWorking',
  blocked: 'remote.status.taskBlocked',
  done: 'remote.status.taskDone',
  failed: 'remote.status.taskFailed',
  cancelled: 'remote.status.taskCancelled'
}

const SESSION_LABEL_KEYS: Record<string, string> = {
  idle: 'remote.status.sessionIdle',
  running: 'remote.status.sessionRunning',
  retrying: 'remote.status.sessionRetrying',
  waiting_permission: 'remote.status.sessionWaitingPermission',
  error: 'remote.status.sessionError'
}

const SCHEDULE_LABEL_KEYS: Record<string, string> = {
  enabled: 'remote.status.scheduleEnabled',
  running: 'remote.status.scheduleRunning',
  paused: 'remote.status.schedulePaused',
  error: 'remote.status.scheduleError'
}

const ATTENTION_LABEL_KEYS: Record<string, string> = {
  question: 'remote.status.attentionQuestion',
  approval: 'remote.status.attentionApproval',
  decision: 'remote.status.attentionDecision'
}

const label = computed(() => {
  if (props.kind === 'task') {
    // blocked + attention：状态升级为「待你处理」，并按 attention.kind 细分
    if (props.status === 'blocked' && props.attentionKind) {
      const key = ATTENTION_LABEL_KEYS[props.attentionKind]
      if (key) return t(key)
    }
    const key = TASK_LABEL_KEYS[props.status]
    return key ? t(key) : props.status
  }
  if (props.kind === 'session') {
    const key = SESSION_LABEL_KEYS[props.status]
    return key ? t(key) : props.status
  }
  const key = SCHEDULE_LABEL_KEYS[props.status]
  return key ? t(key) : props.status
})

const tone = computed<StatusTone>(() => {
  if (props.kind === 'task') return taskStatusTone(props.status as AssistantTaskStatus)
  if (props.kind === 'session') return agentRunStateTone(props.status as AgentRunState)
  return scheduleBadgeTone(props.status)
})

const vars = computed<Record<string, string>>(() => {
  const out: Record<string, string> = {}
  const color = toneColor(tone.value)
  const soft = toneSoftColor(tone.value)
  const border = toneBorderColor(tone.value)
  if (color) out['--status-color'] = color
  if (soft) out['--status-soft'] = soft
  if (border) out['--status-border'] = border
  return out
})

const glyph = computed(() => {
  if (props.kind === 'task') {
    if (props.status === 'blocked') {
      if (props.attentionKind === 'question') return 'question'
      if (props.attentionKind === 'approval') return 'shield'
      if (props.attentionKind === 'decision') return 'triangle'
      return 'warn'
    }
    switch (props.status) {
      case 'working':
        return 'play'
      case 'done':
        return 'check'
      case 'failed':
        return 'cross'
      case 'cancelled':
        return 'dash'
      case 'open':
        return 'ring'
      default:
        return 'dot'
    }
  }
  if (props.kind === 'session') {
    switch (props.status) {
      case 'running':
        return 'play'
      case 'retrying':
        return 'retry'
      case 'waiting_permission':
        return 'warn'
      case 'error':
        return 'cross'
      case 'idle':
        return 'ring'
      default:
        return 'dot'
    }
  }
  switch (props.status) {
    case 'running':
      return 'play'
    case 'enabled':
      return 'clock'
    case 'paused':
      return 'dash'
    case 'error':
      return 'cross'
    default:
      return 'dot'
  }
})

/**
 * 圆点形状按**具体状态**区分（不只按语义色），保证同一语义色下的子状态也能区分：
 * 实心圆 = 进行中 / 已完成，空心环 = 空闲 / 未开始 / 重试中，
 * 圆角方块 = 待你确认（审批），实心三角 = 待你拍板（决策），
 * 菱形 = 异常，短横 = 已取消。
 *
 * 「待你处理」三种 kind 必须**只靠圆点就能分开**：窄行（≤200px）会隐去形状图标，
 * 那时 question / approval / decision 分别退化为 环 / 方块 / 三角。
 */
const dotShape = computed(() => {
  // 「待你处理」三种 kind 必须在**只有圆点时**也能区分（窄侧栏会隐去图标）
  if (props.kind === 'task' && props.status === 'blocked') {
    switch (props.attentionKind) {
      case 'question':
        return 'ring'
      case 'approval':
        return 'square'
      case 'decision':
        return 'triangle'
      default:
        return 'square'
    }
  }
  switch (props.status) {
    case 'running':
    case 'working':
    case 'done':
      return 'solid'
    case 'retrying':
      return 'ring'
    case 'waiting_permission':
      return 'square'
    case 'error':
    case 'failed':
      return 'diamond'
    case 'cancelled':
      return 'dash'
    default:
      return 'ring'
  }
})

const text = computed(() => props.liveText?.trim() || label.value)

const showDot = computed(() => statusStyle.value === 'dotText' || statusStyle.value === 'bar')
/**
 * 三档都带形状图标：bar 档行内也是「小圆点 + 形状图标」，这样
 * retrying / waiting_permission / 提问 / 审批 / 决策 不靠 tooltip 也能区分。
 * dotText / bar 档的 inactive 只留空心圆点（否则「○ ○ 空闲」两个环互相打架）。
 */
const showIcon = computed(
  () =>
    !(
      (statusStyle.value === 'dotText' || statusStyle.value === 'bar') &&
      tone.value === 'inactive'
    )
)
const showText = computed(() => statusStyle.value !== 'bar' && props.withText && Boolean(text.value))

const iconSize = computed(() => (props.size === 'xs' ? 9 : props.size === 'md' ? 12 : 10))

const tooltip = computed(() => props.title?.trim() || label.value || undefined)
</script>

<style scoped>
.sb {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  /* 与 .session-title 的单行行高（12px × 1.35 ≈ 16.2px）对齐：
     徽章自身固定 16px，行高不会被状态徽章撑高 */
  height: 16px;
  /*
   * 标题优先：徽章可收缩（flex-shrink 权重远大于标题），空间不足时先压缩/
   * 省略徽章文字，绝不把标题压到换行。min-width 下限 = 圆点 + 图标，
   * 极窄时自动退化成「形状 + 圆点」（语义靠形状/颜色/原生 title 传达）。
   */
  flex: 0 100 auto;
  min-width: 22px;
  max-width: 100%;
  /* 图标 / 圆点 / 竖条用语义色（文字色单独覆盖，见 .sb-txt） */
  color: var(--status-color, var(--text-faint));
  line-height: 1;
  white-space: nowrap;
  vertical-align: middle;
  /* 收缩超出部分必须裁掉，否则图标/文字会溢出到标题上 */
  overflow: hidden;
}

.sb--xs {
  height: 15px;
}

.sb--md {
  height: 18px;
}

/* ---- 方案 A：胶囊（极浅语义底 + 中性可读文字 + 语义色形状图标）---- */
.sb--capsule {
  padding: 0 5px;
  border-radius: 6px;
  background: var(--status-soft, var(--bg-hover));
  font-weight: 500;
}

.sb--capsule.sb--xs {
  padding: 0 4px;
}

.sb--capsule.sb--md {
  padding: 0 6px;
}

/* ---- 方案 B：大圆点 + 图标 + 文字，无底色 ---- */
.sb--dotText {
  gap: 4px;
}

.sb--dotText .sb-txt {
  font-weight: 500;
}

/* ---- 方案 C：行内留小圆点 + 形状图标，色条由父级 ::before 画 ---- */
.sb--bar {
  gap: 3px;
  min-width: 16px;
}

.sb--bar .sb-ico {
  width: 9px;
  height: 9px;
}

/* ---- 圆点（形状随语义变化，不只换颜色）---- */
.sb-dot {
  flex: none;
  display: inline-block;
  box-sizing: border-box;
  color: var(--status-color, var(--text-faint));
}

.sb--dotText .sb-dot {
  width: 9px;
  height: 9px;
}

.sb--dotText.sb--xs .sb-dot {
  width: 8px;
  height: 8px;
}

.sb--dotText.sb--md .sb-dot {
  width: 10px;
  height: 10px;
}

.sb--bar .sb-dot {
  width: 6px;
  height: 6px;
}

.sb-dot--solid {
  background: currentColor;
  border-radius: 50%;
}

.sb-dot--ring {
  border: 1.5px solid currentColor;
  border-radius: 50%;
  background: transparent;
}

.sb-dot--diamond {
  background: currentColor;
  border-radius: 1.5px;
  transform: rotate(45deg);
}

/* 等你处理：圆角方块（与「重试中」的空心环明显不同形） */
.sb-dot--square {
  background: currentColor;
  border-radius: 2px;
}

/* 待你拍板：实心三角（与「异常」的菱形、审批的方块在 9px 下也能分辨） */
.sb-dot--triangle {
  background: currentColor;
  clip-path: polygon(50% 6%, 97% 94%, 3% 94%);
}

/* 已取消：短横条 */
.sb-dot--dash {
  background: currentColor;
  border-radius: 1px;
  height: 2px !important;
  align-self: center;
}

.sb-ico {
  flex: none;
  display: block;
}

.sb-txt {
  /* 英文长文案（如 Needs action）不撑破 200px 侧栏；空间不足时先省略文字 */
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  /* 随容器收缩：徽章最多只占行内约 18%（cqw 由父级 .session-item-top 提供），
     避免固定 88px 上限把标题挤到换行 */
  max-width: min(88px, 18cqw);
  font-size: var(--text-2xs);
  letter-spacing: 0.01em;
  /*
   * 语义色只留给圆点 / 图标 / 左侧色条；文字用中性色。
   * 本分支首次把 --text-danger/--text-warning 当文字色用，亮色下对比度只有
   * 3.0–3.9（AA 正文需 4.5）。改用 --text-primary 后，6 套预设 × 2 档 × 5 语义
   * 共 60 格渲染实测最小 6.08（见提交说明）。
   */
  color: var(--text-primary);
}

/*
 * dotText 档文字直接压在行背景上，同样用 --text-primary：
 * 曾试过 --text-secondary（层次更柔和），但 everforest 这类低对比预设在
 * hover 行背景上只有 4.23（<4.5）；换 primary 后该档 6 预设实测最小 7.41。
 */
.sb--dotText .sb-txt {
  color: var(--text-primary);
}

.sb--xs .sb-txt {
  font-size: var(--text-3xs);
}

.sb--md .sb-txt {
  font-size: var(--text-xs);
}

/* ---- 动效：进行中呼吸、需你处理脉冲（形状差异之外的第二重提示）---- */
@keyframes sb-breath {
  0%,
  100% {
    opacity: 1;
  }
  50% {
    opacity: 0.45;
  }
}

@keyframes sb-pulse {
  0%,
  100% {
    opacity: 1;
    transform: scale(1);
  }
  50% {
    opacity: 0.5;
    transform: scale(0.86);
  }
}

.sb--tone-active .sb-ico,
.sb--tone-active .sb-dot {
  animation: sb-breath 2.6s ease-in-out infinite;
}

.sb--tone-attention .sb-ico,
.sb--tone-attention .sb-dot {
  animation: sb-pulse 1.7s ease-in-out infinite;
}

@media (prefers-reduced-motion: reduce) {
  .sb--tone-active .sb-ico,
  .sb--tone-active .sb-dot,
  .sb--tone-attention .sb-ico,
  .sb--tone-attention .sb-dot {
    animation: none;
  }
}
/* -------------------------------------------------------------------------- */
/* 窄行优雅降级                                                                */
/*                                                                             */
/* 容器由父级 `.session-item-top`（container-type: inline-size）提供。目标是     */
/* 「标题永远优先」：空间不够时状态先让位，绝不把标题压到换行。                  */
/*                                                                             */
/* 阈值 260 → 200 的原因（本机实测：隔离 profile + CDP 逐 px 扫描）：            */
/* 1. 260 太高：268px **开箱默认侧栏** 的容器宽只有 237px（= 侧栏 − 31，其中行内  */
/*    padding 16 + 滚动条 15），被 260 划进「隐文字」区间，会话/定时行只剩        */
/*    「圆点 + 图标」。但实测这两类行并不缺宽：268 下显文字后 Δ行高 = 0.00、      */
/*    标题仍 1 行、scrollWidth == clientWidth（徽章宽 35.21/45.21，标题宽          */
/*    155.79/145.79 仍有余量），属于「白白丢掉语义」的损失。                    */
/* 2. 与图标档合并到同一条 200：`.ss--narrow`（侧栏 ≤220，见 RemotePanel.vue）把   */
/*    行内 padding 8→4，容器宽在「侧栏 220 → 221」处反向跳变 7px（实测 197→190）；*/
/*    只要阈值不落在该跳变区间 [190, 197] 内就不会出现「侧栏拉宽反而隐文字」，    */
/*    200 与 208 都安全；取 200 使「隐文字」与「隐图标」共用一条断点，语义最好懂。*/
/*    实测文字穿点：容器 ≥201（= 侧栏 ≥232）显文字，侧栏 220 窄档容器 197 则隐。  */
/* 3. 只管会话/定时这类单标签行：带「阶段」标签的任务行由 RemotePanel.vue 末尾的  */
/*    `@container (max-width: 460px) .session-item-top:has(.task-stage-tag)` 规则   */
/*    **独立接管**（任务行目标+阶段+进度+队列文案本就无余量），那条规则是 ≤460 的  */
/*    超集，与本规则的 ≤200 无重叠冲突：201–460 由它生效，≤200 两条结论一致。     */
/* 4. 显文字并非零代价：容器 201–221（胶囊档）/ 201–211（dotText 档）这段里，    */
/*    13 字符左右的中英混排标题（如「旧 Webhook 回调」）会多占一行（+16.19）；    */
/*    容器 ≥222（= 侧栏 ≥253）两档实测 Δ = 0，268/480（容器 237/449）也在其中，   */
/*    所以默认宽与宽屏都是「显文字免费」，代价只落在极窄档的一小段宽度里。         */
@container (max-width: 200px) {
  .sb-txt {
    display: none;
  }

  /* 没有文字后不再需要 22px 保底（那是给文字预留的下限），否则白占宽度 */
  .sb.sb {
    min-width: 0;
  }

  /* 胶囊没有圆点元素，去掉底色与内边距后只剩 10px 形状图标，已是它的下限 */
  .sb.sb--capsule {
    padding: 0;
    background: transparent;
  }

  /* 同一档连形状图标也去掉：这一档下行内只剩约 150px 给标题，连「圆点 + 图标」的 */
  /* 18–23px 都会把长标题从 1 行顶成 2 行（实测）。此时语义靠圆点形状（实心圆 /   */
  /* 空心环 / 圆角方块 / 三角 / 菱形 / 短横）+ 原生 title 传达，三种「待你处理」仍  */
  /* 可区分；胶囊档没有圆点元素，图标就是它的下限，所以保留。                     */
  .sb.sb--dotText .sb-ico,
  .sb.sb--bar .sb-ico {
    display: none;
  }
}
</style>
