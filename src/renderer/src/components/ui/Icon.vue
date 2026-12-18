<template>
  <!-- 1) lucide-vue-next 具名组件（按需引入，见 lucideIcons.ts） -->
  <component
    :is="lucideComp"
    v-if="lucideComp"
    class="mir-icon"
    :class="className"
    :style="hueStyle"
    :size="sizePx"
    :stroke-width="strokeWidth"
    aria-hidden="true"
  />
  <!-- 2) lucide 没有对应物的自定义/品牌图标：保留原内联 SVG -->
  <svg
    v-else-if="isSvg"
    class="mir-icon"
    :class="className"
    :style="hueStyle"
    :width="size"
    :height="size"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    :stroke-width="strokeWidth"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
    v-html="iconHtml"
  />
  <!-- 3) 都不认识：当 emoji 渲染（第三方插件兼容） -->
  <span v-else class="mir-icon-emoji" :class="className" :style="{ fontSize: size + 'px' }">{{ name }}</span>
</template>

<script setup lang="ts">
/**
 * 全站唯一线性图标入口（Lucide 适配层）。
 *
 * - `name` 语义与调用方式完全不变（全仓 400+ 处 `<Icon name="...">` 不用改）。
 * - 具体图标来自 `lucideIcons.ts` 的 name→组件映射（具名 import，按需打包）；
 *   映射表里没有、但 `icons.ts` 里有的 name 走内联 SVG 兜底；都不认识就当 emoji。
 * - stroke-width 由「设置 → 外观 → 图标风格」驱动（line/framed = 1.75，bold = 2.25），
 *   通过 lucide 的 `stroke-width` prop 传下去 —— lucide 默认是 2，不压会让全站变粗一档。
 * - 「图标配色」= 柔和彩色 时，按语义分组给每个图标挂一个色相变量（`--icon-hue`），
 *   由 main.css 用 `color-mix(currentColor, hue)` 调出柔和色，选中态 accent 不会被盖掉。
 */
import { computed } from 'vue'
import { iconDefs, isIconName } from './icons'
import { lucideIcons } from './lucideIcons'
import { iconHueVarOf } from './iconTint'
import { normalizeIconStyle, normalizeIconTint } from '@shared/iconStyle'
import { useSettingsStore } from '../../stores/settings'

const props = withDefaults(defineProps<{
  name: string
  size?: number | string
  className?: string
}>(), {
  size: 16,
  className: '',
  name: ''
})

// 图标被 400+ 处引用：settings store 不可用时（如脱离 pinia 的渲染上下文）静默退回默认风格，
// 绝不能让 useSettingsStore() 抛错把整块界面打白。
let settingsStore: ReturnType<typeof useSettingsStore> | null = null
try {
  settingsStore = useSettingsStore()
} catch {
  settingsStore = null
}

const lucideComp = computed(() => lucideIcons[props.name] ?? null)
const isSvg = computed(() => isIconName(props.name))
const iconHtml = computed(() => (isIconName(props.name) ? iconDefs[props.name as keyof typeof iconDefs] : ''))

const sizePx = computed(() => {
  if (typeof props.size === 'number') return props.size
  const n = Number(props.size)
  return Number.isFinite(n) && n > 0 ? n : 16
})

const iconStyle = computed(() => normalizeIconStyle(settingsStore?.settings.iconStyle))
const iconTint = computed(() => normalizeIconTint(settingsStore?.settings.iconTint))

/** line / framed 都是 1.75，只有 bold 加粗到 2.25（lucide 默认 2 太粗，压回来） */
const strokeWidth = computed(() => (iconStyle.value === 'bold' ? 2.25 : 1.75))

/** 柔和彩色：给图标挂语义色相变量；中性模式不挂（只吃全局的 --icon-lift 微调） */
const hueStyle = computed<Record<string, string>>(() => {
  const style: Record<string, string> = {}
  if (iconTint.value === 'soft') {
    const hue = iconHueVarOf(props.name)
    if (hue) style['--icon-hue'] = hue
  }
  return style
})
</script>

<style scoped>
.mir-icon {
  display: inline-block;
  vertical-align: -0.125em;
  flex-shrink: 0;
}
.mir-icon-emoji {
  display: inline-block;
  line-height: 1;
  flex-shrink: 0;
}
</style>
