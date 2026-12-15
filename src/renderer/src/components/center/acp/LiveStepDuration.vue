<template>
  <span class="live-duration">{{ formatDuration(durationMs) }}</span>
</template>

<script setup lang="ts">
/**
 * 「正在运行的步骤/等待间隙」耗时展示。
 *
 * 存在意义：这是聊天表格里唯一一个每 100ms 级别变化的高频数据点。把它单独抽成组件后，
 * 心跳只驱动这个 span 自身重渲染，父组件（AcpChatTab）不再持有 liveNow，也就不再整表重渲染。
 *
 * - `active` 为 false（步骤已结束），或没有可用起点时：完全退订心跳，只渲染 `baseMs`；
 * - `active` 为 true 且 `startedAt > 0`：按全局 500ms 心跳推进，显示
 *   `max(baseMs, now - startedAt)`，与改造前 `stepBlockDurationMs` / `stepGapDurationMs` 的
 *   取值公式完全一致。
 */
import { computed } from 'vue'
import { useLiveNow } from '../../../composables/useLiveClock'
import { formatDuration } from '../../../utils/duration'

const props = withDefaults(
  defineProps<{
    /** 计时起点（ms）。<=0 表示没有可推进的起点，此时不会有心跳 */
    startedAt?: number
    /** 已知的基准耗时（ms）：非活跃态直接显示它；活跃态不小于它 */
    baseMs?: number
    /** 是否仍在进行中（只有进行中才会让耗时继续增长） */
    active?: boolean
  }>(),
  { startedAt: 0, baseMs: 0, active: false }
)

/** 是否需要让耗时继续增长：与改造前 liveNow 分支的判定条件一致。 */
const ticking = computed(() => props.active && props.startedAt > 0)

const liveNow = useLiveNow(() => ticking.value)

const durationMs = computed(() => {
  if (!ticking.value) return props.baseMs
  return Math.max(props.baseMs, liveNow.value - props.startedAt)
})
</script>

<style scoped>
.live-duration {
  font-variant-numeric: tabular-nums;
}
</style>
