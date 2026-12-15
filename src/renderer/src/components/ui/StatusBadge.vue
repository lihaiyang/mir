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
 * `::before` + `--status-bar`（`taskStatusColorVars` / `agentRunStateColorVars` /
 * `scheduleBadgeColorVars` 一起产出；竖条色与圆点色刻意分开，见 `STATUS_TONE_BAR_VAR`）绘制。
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
  paused: 'remote.status.taskPaused',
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
      case 'paused':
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
    case 'paused':
      return 'dash'
    default:
      return 'ring'
  }
})

const text = computed(() => props.liveText?.trim() || label.value)

const showDot = computed(
  () =>
    statusStyle.value === 'capsule' ||
    statusStyle.value === 'dotText' ||
    statusStyle.value === 'bar'
)
/**
 * capsule 档改用**圆点**而不是形状图标：
 * 1. 圆点占位 8px 比 10px 图标窄，胶囊宽度基本不变（见 StatusBadge 提交说明实测），
 *    窄侧栏的降级余量不会被吃掉；
 * 2. 「进行中 = 实心圆 / 空闲 = 空心环」落在**同一个位置**上，是最省眼的一眼区分
 *    （此前只有 10px 三角 vs 1.4px 圆环 + 一次呼吸动画，动画还会把对比度压到 2.07）；
 * 3. 圆点形状（实心 / 空环 / 方块 / 三角 / 菱形 / 短横）比图标覆盖的状态更全，
 *    「待你回答 / 确认 / 拍板」三种 kind 靠圆点就能分开，不依赖图标。
 *
 * dotText / bar 档保留形状图标（窄行会隐去图标，那时圆点形状仍能区分全部状态）。
 * inactive 在带圆点的档位一律不显示图标（否则「○ ○ 空闲」两个环互相打架）。
 */
const showIcon = computed(() => statusStyle.value !== 'capsule' && tone.value !== 'inactive')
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

/* ---- 方案 A：胶囊（进行中 = 实心色块，其余 = 无块 / 极浅语义底）---- */
.sb--capsule {
  /* capsule 档色块 / 描边的混合比例，由 selftest 解析并逐格断言 */
  --sb-capsule-mix: 40%;
  --sb-capsule-ring-mix: 85%;
  padding: 0 5px;
  border-radius: 6px;
  background: var(--status-soft, var(--bg-hover));
  font-weight: 500;
}

/*
 * capsule 档「有块 vs 无块」二元化。
 *
 * 旧实现：进行中 = --accent-soft（alpha 0.13/0.18 的极浅底），空闲 = --bg-hover，
 * 两者填充 ΔE 只有 **2.48–8.18**（20 变体实测），ΔL* 1.79–4.23；文字两态都是
 * --text-primary 500（色差恒为 0），唯一的差是一个 10px 图标 —— 所以「完全区分不开」。
 *
 * 现在：进行中是不透明色块（--text-accent 40% 混 --bg-primary）+ 语义色描边，空闲是
 * 透明 + 中性发丝描边。40% / 85% 两个比例不是拍脑袋，是 20 变体 × 3 种行背景
 * （常态 --bg-secondary、hover --bg-hover、选中 --accent-soft over --bg-secondary）
 * 的交集上界：
 *   - 40% 时 ΔE(块, 常态/hover/选中) = 18.48 / 12.36 / 13.13，ΔL* ≥ 22.44；
 *   - 再深（42%）文字 --text-primary 在块上会掉到 4.49（sand/dark）破 4.5，
 *     所以色块锁 ≤40%，文字不能再用 --text-accent（40% 底上只有 3.25–3.98）；
 *   - 描边 85% 保证 1px 线对**外侧行底** ≥3.66、对块内 ≥2.79（内侧接缝属装饰）。
 * 数值由 scripts/status-badge-contrast-selftest.mjs 逐格断言（3 档 × 20 主题 × 5 项）。
 */
.sb--capsule.sb--tone-active {
  background: color-mix(in srgb, var(--text-accent) var(--sb-capsule-mix), var(--bg-primary));
  box-shadow: inset 0 0 0 1px
    color-mix(in srgb, var(--text-accent) var(--sb-capsule-ring-mix), transparent);
  /* 文字与圆点都跟随 --text-primary：accent 在 40% 底上只有 3.25，破 4.5 */
  color: var(--text-primary);
  font-weight: 600;
}

/* 空闲 / 未开始：无块 + 中性发丝描边（与行内的分割线同色，不抢视线） */
.sb--capsule.sb--tone-inactive {
  background: transparent;
  box-shadow: inset 0 0 0 1px var(--border-color);
}

/*
 * 完成 / 需注意 / 异常：保留极浅语义底（用于和「进行中色块」错开），并把此前
 * `statusColors.ts` **生成了却零消费**的 `--status-border` 用上，补一圈可辨边界。
 * 若照 `:not(.sb--tone-active)` 一刀切成透明，这三种语义的底色 ΔE 会直接掉到 0，
 * 只剩图标可辨 —— 那是把「进行中」的问题复制到另外三档上。
 */
.sb--capsule.sb--tone-done,
.sb--capsule.sb--tone-attention,
.sb--capsule.sb--tone-error {
  background: var(--status-soft);
  box-shadow: inset 0 0 0 1px var(--status-border, var(--border-color));
}

/* capsule 档的圆点 8px（比 dotText 的 9px 略小一档，胶囊内边距只有 5px） */
.sb--capsule .sb-dot {
  width: 8px;
  height: 8px;
}

.sb--capsule.sb--xs .sb-dot {
  width: 7px;
  height: 7px;
}

.sb--capsule.sb--md .sb-dot {
  width: 9px;
  height: 9px;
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

/*
 * P3：光环不被 `.sb` 的 `overflow: hidden` 剪成半环。
 *
 * dotText / bar 档的圆点**贴徽章左缘**（这两档没有内边距），而 `.sb` 必须保留
 * `overflow: hidden`（收缩时图标/文字不能溢到标题上）。于是 `.sb-dot::after`
 * 那个外扩光环（`inset: -1px` + `scale()`）左半边会撞上裁剪盒，渲染成不对称的半环。
 * capsule 档不受影响 —— 它本来就有 5px 内边距。
 *
 * 修法：给徽章左侧留出光环的最大外扩量，再用等量负 margin 抵消回去
 * （`padding-left: 5px` + `margin-left: -5px`）：
 *   - 圆点 / 图标的**视觉位置**不变（负 margin 把边框盒整体左移同样距离）；
 *   - 徽章占的**总宽度**不变（左移的距离正好被新增的内边距吃掉）；
 *   - 只是边框盒向左多占了 5px 空 padding（落在 `.session-item` 的 8px 行内边距里，
 *     那里本来就空着），供光环伸展。
 * 数值由 scripts/status-badge-contrast-selftest.mjs 按圆点尺寸 × 光环最大缩放
 * 反解后断言（`padding-left ≥ (光环外径 − 圆点) / 2`），删掉这条余量断言立刻红。
 */
.sb--dotText,
.sb--bar {
  padding-left: 5px;
  margin-left: -5px;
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
  /* 随容器收缩：徽章文字最多只占行内约 20%（cqw 由父级 .session-item-top 提供），
     避免固定 88px 上限把标题挤到换行。
     18% → 20% 的根据（headless 实测，容器 236/237/238 = 侧栏 267/268/269）：
     18% 时上限只有 42.48/42.66/42.84，而四个汉字的「待你拍板 / 待你回答 /
     待你确认」项宽 44.42，会被省略号吃掉最后一个字；英文「Needs decision」
     （83.63）在容器 448/449（侧栏 479/480）也差 3px。括到 20% 后这三类标签
     全部完整显示，而 216 格宽度矩阵（6 侧栏宽 × 3 档 × 6 行型 × zh/en）
     里行高 / 溢出 Δ 全为 0（上限只在文字真的超过上限时才生效，短标签不受影响）。 */
  max-width: min(88px, 20cqw);
  font-size: var(--text-2xs);
  font-variant-numeric: tabular-nums;
  letter-spacing: 0.01em;
  /*
   * 语义色只留给圆点 / 图标 / 左侧色条；文字默认用中性色。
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

/*
 * P0：文字层区分 —— 只对「文字直接压在行背景上」的档位生效。
 *
 * dotText 档没有底色，--text-accent 压在 --bg-secondary / --bg-hover / 选中底上
 * 实测 7.17 / 5.20 / 5.99（20 变体最小），ΔE(accent 文字, idle 的 primary 文字)
 * = 15.16–26.61，字重再抬到 600 —— 文字层从此**不再**是零差异。
 *
 * capsule 档不能这么做：它的文字压在 40% accent 色块上，--text-accent 只有
 * 3.25–3.98（破 4.5），所以那一档靠色块 + 描边 + 实心点 + 600 字重区分。
 */
.sb--dotText.sb--tone-active .sb-txt {
  color: var(--text-accent);
  font-weight: 600;
}

.sb--xs .sb-txt {
  font-size: var(--text-3xs);
}

.sb--md .sb-txt {
  font-size: var(--text-xs);
}

/*
 * ---- 动效：进行中外扩光环、需你处理缩放脉冲 ----
 *
 * 旧实现用 `sb-breath`（opacity 1→0.45）呼吸，把进行中图标的对比度压到
 * 2.07–2.58（低于图形线索 3:1 的下限），而且 prefers-reduced-motion 用户
 * 连这点动效线索都拿不到。
 *
 * 现在动效只作用在**附加的**光环/缩放上：
 *   - 光环是 .sb-dot::after 的一个 2px 描边，靠 transform + opacity 淡出
 *     （compositor 友好，不动 box-shadow / layout），实心圆点本身恒定满对比度；
 *   - 需你处理的脉冲只缩放、不再改 opacity，任意时刻墨量对比恒定。
 * 两条动画都只是「第二重提示」：静态色块 / 描边 / 圆点形状 / 字重已足够区分，
 * reduced-motion 下关掉动画不会丢任何一条静态线索。
 *
 * 光环最大缩放取 1.4 而不是 1.5：外径 = (圆点 + 2 × 1px) × 1.4，在 sm/md/xs
 * 三档都要**装得进徽章固定高度**（15/16/18px），否则上下会被 `overflow: hidden`
 * 剪平。9px（dotText/sm）×1.4 = 15.4 ≤ 16、10px（dotText/md）×1.4 = 16.8 ≤ 18；
 * 1.5 则会到 16.5 / 18.0 顶格
 * （横向也要多留 1px）。两侧余量见 `.sb--dotText / .sb--bar` 的 padding-left。
 * 数值由 scripts/status-badge-contrast-selftest.mjs 逐档反解后断言。
 */
@keyframes sb-halo {
  0% {
    transform: scale(0.82);
    opacity: 0.9;
  }
  70%,
  100% {
    transform: scale(1.4);
    opacity: 0;
  }
}

@keyframes sb-pulse {
  0%,
  100% {
    transform: scale(1);
  }
  50% {
    transform: scale(0.84);
  }
}

.sb--tone-active .sb-dot {
  position: relative;
}

.sb--tone-active .sb-dot::after {
  content: '';
  position: absolute;
  inset: -1px;
  border-radius: 50%;
  /* 外扩环用 2px 描边：1px 在 8px 圆点旁太细，看不清；颜色默认跟随圆点语义色，
     capsule 档内改成 --text-primary（语义色压在 accent 色块上只有 3.25，环会 “隐形”） */
  border: 2px solid currentColor;
  opacity: 0;
  pointer-events: none;
  animation: sb-halo 2.4s var(--ease-out, ease-out) infinite;
}

.sb--capsule.sb--tone-active .sb-dot::after {
  border-color: var(--text-primary);
}

.sb--tone-attention .sb-ico,
.sb--tone-attention .sb-dot {
  animation: sb-pulse 1.7s ease-in-out infinite;
}

@media (prefers-reduced-motion: reduce) {
  .sb--tone-active .sb-dot::after,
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
/* 3. 本规则是**唯一**的隐文字入口，对会话 / 定时 / 任务行一视同仁。带「阶段」  */
/*    标签的任务行曾由 RemotePanel.vue 末尾的 `@container (max-width: 460px)     */
/*    .session-item-top:has(.task-stage-tag)` 规则额外抹掉文字（理由：目标+阶段+ */
/*    进度+队列文案本就没余量）—— 但那条判据把**所有 step 行**都盖住了         */
/*    （`normalizeStage` 缺省 implement），只留需求单的字，而需求单更挤；已删除。  */
/*    RemotePanel.vue 的同选择器规则现在只剩 `min-width: min-content`（去 4px 虚高）。*/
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

  /*
   * 胶囊这一档去掉内边距与色块后只剩 8px 圆点，已是它的下限。
   * 选择器写到 0,3,0 特异性：`.sb--capsule.sb--tone-active` 也是 0,3,0，
   * 靠本块在文件末尾（容器查询不提升特异性）覆盖它，否则窄行里
   * 进行中的色块与描边会漏到 200px 以下。
   */
  .sb.sb.sb--capsule {
    padding: 0;
    background: transparent;
    box-shadow: none;
  }

  /* 同一档连形状图标也去掉：这一档下行内只剩约 150px 给标题，连「圆点 + 图标」的 */
  /* 18–23px 都会把长标题从 1 行顶成 2 行（实测）。此时语义靠圆点形状（实心圆 /   */
  /* 空心环 / 圆角方块 / 三角 / 菱形 / 短横）+ 原生 title 传达，三种「待你处理」仍  */
  /* 可区分。                                                                   */
  /* 只有 dotText / bar 两档需要这条：capsule 档现在是「无图标 + 有圆点」，本来就   */
  /* 没有图标可隐，圆点（8px）就是它的宽度下限。                                 */
  .sb.sb--dotText .sb-ico,
  .sb.sb--bar .sb-ico {
    display: none;
  }

  /* 光环在这一档已关闭（见本块末尾），左侧为光环预留的 5px 余量还回去给标题 */
  .sb.sb--dotText,
  .sb.sb--bar {
    padding-left: 0;
    margin-left: 0;
  }

  /* 胶囊档此时只有圆点：宽度 8px，比原来的 10px 图标更省 */
  .sb.sb.sb--capsule .sb-dot {
    width: 8px;
    height: 8px;
  }

  /*
   * 这一档徽章宽度就只剩圆点本身（无内边距），继续外扩的光环连预留余量也放不下
   * （上一条已把它清零），会被 `.sb` 的 `overflow: hidden` 裁成方块（实测
   * scrollWidth 超过 clientWidth）。这里直接关掉动效：静态的「实心圆 vs 空心环」
   * 差异仍在，徽章也不会被裁。
   */
  .sb.sb--tone-active .sb-dot::after {
    display: none;
  }
}
</style>
