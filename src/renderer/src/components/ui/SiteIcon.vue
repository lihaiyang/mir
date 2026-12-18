<template>
  <span class="site-icon" :class="variantClass" :style="boxStyle" :title="tooltip">
    <img
      v-if="imgSrc"
      class="site-icon-img"
      :src="imgSrc"
      referrerpolicy="no-referrer"
      alt=""
      draggable="false"
      @error="onImgError"
    />
    <span v-else-if="mono" class="site-icon-mono">{{ mono }}</span>
    <Icon v-else name="globe" :size="size" />
  </span>
</template>

<script setup lang="ts">
/**
 * 站点图标统一组件（左栏网页/浏览器行、browser 标签共用）。
 *
 * 固定三级回退链（唯一实现，别在调用方另写一套）：
 *   1. `favicon` 有值 → <img referrerpolicy="no-referrer">（加载失败自动降级）；
 *   2. 否则字母底板（主机名首字母 → 标题首字母，配色按域名 hash 稳定取色）；
 *   3. 再否则 → `<Icon name="globe">`。
 *
 * 设置 → 外观 → 网页标签图标 = `monogram` 时整条链跳过第 1 级，也绝不发任何网络请求。
 * 取图标只走主进程 IPC（site:fetchFavicon），主进程只访问站点自身 origin 的
 * `/favicon.ico`；本组件与工具模块都不含任何第三方 favicon 服务地址。
 */
import { computed, ref, watch } from 'vue'
import Icon from './Icon.vue'
import { useSettingsStore } from '../../stores/settings'
import { normalizeSiteIconMode } from '@shared/iconStyle'
import {
  isRenderableFavicon,
  monogramColor,
  originOf,
  requestSiteFavicon,
  siteMonogram
} from '../../utils/siteIcon'

const props = withDefaults(defineProps<{
  /** 站点地址（用于取首字母、配色、以及向主进程要 favicon） */
  url?: string
  /** 标题（主机名取不到首字母时的兜底） */
  title?: string
  /** 页面已上报的 favicon（只接受 http(s) 或 data:image，由 isPersistableFavicon 把关落盘） */
  favicon?: string
  size?: number
}>(), {
  url: '',
  title: '',
  favicon: '',
  size: 16
})

const settingsStore = useSettingsStore()
const mode = computed(() => normalizeSiteIconMode(settingsStore.settings.siteIconMode))

const imgFailed = ref(false)
const fetched = ref<string | null>(null)
let seq = 0

const propFavicon = computed(() => (isRenderableFavicon(props.favicon) ? props.favicon.trim() : ''))

const imgSrc = computed(() => {
  if (mode.value !== 'favicon') return ''
  if (imgFailed.value) return ''
  return propFavicon.value || fetched.value || ''
})

const mono = computed(() => {
  if (imgSrc.value) return ''
  return siteMonogram(props.url || '', props.title || '')
})

const seed = computed(() => {
  if (props.url) {
    try {
      return new URL(props.url).hostname || props.url
    } catch {
      /* fall through */
    }
  }
  return props.title || ''
})

const boxStyle = computed<Record<string, string>>(() => {
  const box: Record<string, string> = {
    width: `${props.size}px`,
    height: `${props.size}px`
  }
  if (!imgSrc.value && mono.value) {
    box.background = monogramColor(seed.value)
    box.fontSize = `${Math.max(9, Math.round(props.size * 0.62))}px`
  }
  return box
})

const variantClass = computed(() => {
  if (imgSrc.value) return 'site-icon--img'
  if (mono.value) return 'site-icon--mono'
  return 'site-icon--glyph'
})

const tooltip = computed(() => props.title || props.url || '')

function onImgError() {
  imgFailed.value = true
}

async function loadFavicon() {
  const mine = ++seq
  if (mode.value !== 'favicon') return
  if (propFavicon.value) return
  const url = props.url || ''
  if (!originOf(url)) return
  const value = await requestSiteFavicon(url)
  if (mine !== seq) return
  fetched.value = value
}

watch(
  () => [props.url, props.favicon, mode.value] as const,
  () => {
    imgFailed.value = false
    fetched.value = null
    void loadFavicon()
  },
  { immediate: true }
)
</script>

<style scoped>
.site-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  position: relative;
  line-height: 1;
  border-radius: 22%;
  overflow: hidden;
  box-sizing: border-box;
  vertical-align: -0.125em;
}
/* 真实 favicon：暗色主题下透明底深色 logo 会糊掉，套一层极浅的圆角底板兜对比度，
   但只留 1px 内边距 + 微描边，避免变成笨重卡片。 */
.site-icon--img {
  background: var(--bg-tertiary);
  box-shadow: inset 0 0 0 1px var(--border-subtle);
  padding: 1px;
}
.site-icon-img {
  width: 100%;
  height: 100%;
  object-fit: contain;
  display: block;
}
.site-icon--mono {
  color: #fff;
  font-weight: 600;
  letter-spacing: 0;
  user-select: none;
}
.site-icon-mono {
  display: block;
  transform: translateY(-0.02em);
}
.site-icon--glyph {
  color: inherit;
}
</style>
