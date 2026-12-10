<template>
  <div
    class="shell-backdrop"
    :class="{ 'is-live': livePreview, 'is-fullscreen': fullscreen }"
    @click.self="onBackdropClick"
  >
    <div
      class="shell-panel"
      :class="{ 'is-live': livePreview, 'is-fullscreen': fullscreen }"
      role="dialog"
      aria-modal="true"
      :aria-label="t('common.settings')"
    >
      <!-- Top bar -->
      <header class="shell-topbar">
        <div class="shell-topbar-left">
          <span class="shell-logo"><Icon name="sliders" :size="14" /></span>
          <span class="shell-title">{{ t('common.settings') }}</span>
          <span v-if="livePreview" class="shell-live-tag">
            <Icon name="eye" :size="11" />
            <span>{{ t('settingsV2.livePreview.active') }}</span>
          </span>
        </div>
        <div class="shell-topbar-actions">
          <button
            type="button"
            class="shell-icon-btn"
            :class="{ active: livePreview }"
            :title="t('settingsV2.livePreview.toggle')"
            :aria-label="t('settingsV2.livePreview.toggle')"
            @click="toggleLivePreview"
          >
            <Icon name="eye" :size="14" />
          </button>
          <button
            type="button"
            class="shell-icon-btn"
            :title="fullscreen ? t('common.restore', 'Restore') : t('common.maximize', 'Maximize')"
            :aria-label="fullscreen ? t('common.restore', 'Restore') : t('common.maximize', 'Maximize')"
            @click="fullscreen = !fullscreen"
          >
            <Icon :name="fullscreen ? 'minimize' : 'maximize'" :size="13" />
          </button>
          <button
            type="button"
            class="shell-icon-btn shell-close"
            :title="t('common.close')"
            :aria-label="t('common.close')"
            @click="close"
          >
            <Icon name="x" :size="14" />
          </button>
        </div>
      </header>

      <div class="shell-body">
        <!-- Left navigation -->
        <aside v-if="!livePreview" class="shell-nav">
          <div class="shell-search">
            <Icon name="search" :size="13" class="shell-search-icon" />
            <input
              ref="searchInputEl"
              v-model="query"
              type="text"
              class="shell-search-input"
              :placeholder="t('settingsV2.search.placeholder')"
              :aria-label="t('settingsV2.search.placeholder')"
              @keydown.esc.stop="query = ''"
            />
            <button
              v-if="query"
              type="button"
              class="shell-search-clear"
              :aria-label="t('settings.clearSearch')"
              @click="query = ''"
            >
              <Icon name="x" :size="11" />
            </button>
            <kbd v-else class="shell-search-kbd">{{ isMac ? '⌘K' : 'Ctrl+K' }}</kbd>
          </div>

          <nav class="shell-nav-scroll" :aria-label="t('common.settings')">
            <button
              type="button"
              class="shell-nav-item shell-nav-overview"
              :class="{ active: route === 'overview' && !query }"
              @click="go('overview')"
            >
              <Icon name="sparkles" :size="15" class="shell-nav-icon" />
              <span class="shell-nav-label">{{ t('settingsV2.nav.overview') }}</span>
            </button>

            <div v-for="group in navGroups" :key="group.titleKey" class="shell-nav-group">
              <div class="shell-nav-group-title">{{ t(group.titleKey) }}</div>
              <button
                v-for="item in group.items"
                :key="item.route"
                type="button"
                class="shell-nav-item"
                :class="{ active: route === item.route && !query }"
                @click="go(item.route)"
              >
                <Icon :name="item.icon" :size="15" class="shell-nav-icon" />
                <span class="shell-nav-label">{{ t(item.labelKey) }}</span>
                <span v-if="item.badge" class="shell-nav-badge">{{ item.badge }}</span>
                <span
                  v-else-if="item.dot"
                  class="shell-nav-dot"
                  :class="`is-${item.dot}`"
                  aria-hidden="true"
                />
              </button>
            </div>
          </nav>
        </aside>

        <!-- Right content -->
        <main class="shell-content" :class="{ 'is-flush': isFlushRoute && !searching }">
          <!-- Search results -->
          <div v-if="searching" class="shell-results">
            <div class="shell-results-head">
              <span class="shell-results-title">
                {{ t('settingsV2.search.resultsTitle', { count: results.length }) }}
              </span>
              <button type="button" class="shell-results-clear" @click="query = ''">
                {{ t('settingsV2.search.clear') }}
              </button>
            </div>

            <div v-if="results.length === 0" class="shell-results-empty">
              <Icon name="search" :size="18" />
              <span>{{ t('settingsV2.search.noResults') }}</span>
            </div>

            <div v-else class="shell-results-list">
              <div v-for="item in results" :key="item.id" class="shell-result-card">
                <div class="shell-result-crumb">
                  <button
                    type="button"
                    class="shell-crumb-btn"
                    @click="jumpTo(item.route, item.id)"
                  >
                    <span>{{ t(item.groupKey) }}</span>
                    <span class="shell-crumb-sep">/</span>
                    <span class="shell-crumb-route">{{ t(item.routeTitleKey) }}</span>
                    <Icon name="chevron-right" :size="11" />
                  </button>
                </div>

                <SettingRow
                  :label="t(item.titleKey)"
                  :description="item.descKey ? t(item.descKey) : ''"
                  :setting-id="item.id"
                >
                  <!-- switch -->
                  <SettingSwitch
                    v-if="item.control === 'switch' && item.settingKey"
                    :model-value="Boolean(settings[item.settingKey])"
                    @update:model-value="(val) => patchSetting(item.settingKey!, val)"
                  />
                  <!-- select -->
                  <SettingSegmented
                    v-else-if="item.control === 'select' && item.settingKey && (item.options?.length ?? 0) <= 4"
                    :model-value="String(settings[item.settingKey] ?? '')"
                    :options="resolveOptions(item)"
                    @update:model-value="(val) => patchSetting(item.settingKey!, val)"
                  />
                  <select
                    v-else-if="item.control === 'select' && item.settingKey"
                    class="shell-select"
                    :value="String(settings[item.settingKey] ?? '')"
                    @change="patchSetting(item.settingKey!, ($event.target as HTMLSelectElement).value)"
                  >
                    <option v-for="opt in resolveOptions(item)" :key="opt.value" :value="opt.value">
                      {{ opt.label }}
                    </option>
                  </select>
                  <!-- number -->
                  <input
                    v-else-if="item.control === 'number' && item.settingKey"
                    type="number"
                    class="shell-input shell-input-num"
                    :value="Number(settings[item.settingKey] ?? 0)"
                    :min="item.min"
                    :max="item.max"
                    @change="onNumberChange(item, $event)"
                  />
                  <!-- text -->
                  <input
                    v-else-if="item.control === 'text' && item.settingKey"
                    type="text"
                    class="shell-input"
                    :value="String(settings[item.settingKey] ?? '')"
                    :placeholder="item.placeholder"
                    spellcheck="false"
                    @change="patchSetting(item.settingKey!, ($event.target as HTMLInputElement).value)"
                  />
                  <!-- link -->
                  <button
                    v-else
                    type="button"
                    class="shell-goto-btn"
                    @click="jumpTo(item.route, item.id)"
                  >
                    <span>{{ t('settingsV2.search.open') }}</span>
                    <Icon name="chevron-right" :size="12" />
                  </button>
                </SettingRow>
              </div>
            </div>
          </div>

          <!-- Pages -->
          <template v-else>
            <OverviewPage v-if="route === 'overview'" :compact="livePreview" />
            <GeneralPage v-else-if="route === 'general'" :compact="livePreview" />
            <AppearancePage v-else-if="route === 'appearance'" :compact="livePreview" />
            <ShortcutsPage v-else-if="route === 'shortcuts'" :compact="livePreview" />
            <EditorGitPage v-else-if="route === 'editor-git'" :compact="livePreview" />
            <TerminalPage v-else-if="route === 'terminal'" :compact="livePreview" />
            <BrowserPage v-else-if="route === 'browser'" :compact="livePreview" />
            <SystemPage v-else-if="route === 'system'" :compact="livePreview" />

            <!-- Heavy modules (Phase 1 transitional mounting) -->
            <SettingPage
              v-else-if="route === 'ai.models'"
              setting-id="ai.models"
              :title="t('settingsV2.nav.aiModels')"
              :subtitle="t('settingsV2.registry.aiModelsDesc')"
              :breadcrumbs="heavyBreadcrumbs('settingsV2.nav.aiModels')"
              width="wide"
              :compact="livePreview"
            >
              <AcpSettingsSection initial-sub-tab="harness" />
            </SettingPage>

            <SettingPage
              v-else-if="route === 'ai.agents'"
              setting-id="ai.agents"
              :title="t('settingsV2.nav.aiAgents')"
              :subtitle="t('settingsV2.registry.aiAgentsDesc')"
              :breadcrumbs="heavyBreadcrumbs('settingsV2.nav.aiAgents')"
              width="wide"
              :compact="livePreview"
            >
              <AcpSettingsSection initial-sub-tab="agents" />
            </SettingPage>

            <SettingPage
              v-else-if="route === 'ai.mcp'"
              setting-id="ai.mcp"
              :title="t('settingsV2.nav.aiMcp')"
              :subtitle="t('settingsV2.registry.aiMcpDesc')"
              :breadcrumbs="heavyBreadcrumbs('settingsV2.nav.aiMcp')"
              width="wide"
              :compact="livePreview"
            >
              <AcpSettingsSection initial-sub-tab="mcp" />
            </SettingPage>

            <SettingPage
              v-else-if="route === 'ai.usage'"
              setting-id="ai.usage"
              :title="t('settingsV2.nav.aiUsage')"
              :subtitle="t('settingsV2.registry.aiUsageDesc')"
              :breadcrumbs="heavyBreadcrumbs('settingsV2.nav.aiUsage')"
              width="wide"
              :compact="livePreview"
            >
              <TokenStatsSection />
            </SettingPage>

            <div
              v-else-if="route === 'extensions.plugins'"
              ref="flushEl"
              class="shell-flush"
              :class="{ 'shell-flush-highlight': flushHighlight }"
              data-setting-id="extensions.plugins"
            >
              <div class="shell-flush-crumb">
                <span>{{ t('settingsV2.groups.extensions') }}</span>
                <span class="shell-crumb-sep">/</span>
                <span class="shell-crumb-route">{{ t('settingsV2.nav.plugins') }}</span>
              </div>
              <div class="shell-flush-body">
                <PluginManager
                  :initial-tab="uiStore.pluginManagerTab"
                  :initial-market-category="uiStore.pluginMarketCategory"
                />
              </div>
            </div>

            <SettingPage
              v-else-if="route === 'extensions.userscripts'"
              setting-id="extensions.userscripts"
              :title="t('settingsV2.nav.userscripts')"
              :subtitle="t('settingsV2.registry.userscriptsDesc')"
              :breadcrumbs="heavyBreadcrumbs('settingsV2.nav.userscripts', 'settingsV2.groups.extensions')"
              width="wide"
              :compact="livePreview"
            >
              <UserscriptsSettingsSection />
            </SettingPage>

            <SettingPage
              v-else-if="route === 'connect.remote'"
              setting-id="connect.remote"
              :title="t('settingsV2.nav.remote')"
              :subtitle="t('settingsV2.registry.remoteDesc')"
              :breadcrumbs="heavyBreadcrumbs('settingsV2.nav.remote', 'settingsV2.groups.connect')"
              width="wide"
              :compact="livePreview"
            >
              <RemoteSettingsSection />
            </SettingPage>

            <OverviewPage v-else :compact="livePreview" />
          </template>
        </main>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useUIStore, type SettingsRoute } from '../../stores/ui'
import { useSettingsStore, type Settings } from '../../stores/settings'
import { useAcpStore } from '../../stores/acp'
import { useRemoteStore } from '../../stores/remote'
import { searchSettingsRegistry, type SettingRegistryItem } from '../../settings/registry'
import { useSettingHighlight } from '../../composables/useSettingHighlight'
import SettingPage from './ui/SettingPage.vue'
import SettingRow from './ui/SettingRow.vue'
import SettingSwitch from './ui/SettingSwitch.vue'
import SettingSegmented from './ui/SettingSegmented.vue'
import Icon from '../ui/Icon.vue'
import OverviewPage from './pages/OverviewPage.vue'
import GeneralPage from './pages/GeneralPage.vue'
import AppearancePage from './pages/AppearancePage.vue'
import ShortcutsPage from './pages/ShortcutsPage.vue'
import EditorGitPage from './pages/EditorGitPage.vue'
import TerminalPage from './pages/TerminalPage.vue'
import BrowserPage from './pages/BrowserPage.vue'
import SystemPage from './pages/SystemPage.vue'
import AcpSettingsSection from '../AcpSettingsSection.vue'
import TokenStatsSection from '../TokenStatsSection.vue'
import PluginManager from '../PluginManager.vue'
import UserscriptsSettingsSection from '../UserscriptsSettingsSection.vue'
import RemoteSettingsSection from '../RemoteSettingsSection.vue'

const emit = defineEmits<{ close: [] }>()

const { t } = useI18n()
const uiStore = useUIStore()
const settingsStore = useSettingsStore()
const acpStore = useAcpStore()
const remoteStore = useRemoteStore()

const route = computed<SettingsRoute>(() => uiStore.settingsRoute)
const livePreview = computed(() => uiStore.settingsLivePreview)
const settings = computed(() => settingsStore.settings)

const fullscreen = ref(false)
const query = ref('')
const searchInputEl = ref<HTMLInputElement | null>(null)
const hasPendingUpdate = ref(false)
const isMac =
  typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent)

const searching = computed(() => query.value.trim().length > 0)
const { el: flushEl, isHighlighted: flushHighlight } = useSettingHighlight(
  () => 'extensions.plugins'
)
const isFlushRoute = computed(() => route.value === 'extensions.plugins')

const results = computed(() => searchSettingsRegistry(query.value, (key: string) => t(key)))

/* ── Navigation ───────────────────────────────────────────────────────── */

interface NavItem {
  route: SettingsRoute
  labelKey: string
  icon: string
  badge?: string
  dot?: 'danger' | 'online'
}

const onlineChannelCount = computed(() => {
  let n = 0
  if (remoteStore.qqStatus.ready) n++
  if (remoteStore.feishuStatus.ready) n++
  if (remoteStore.wechatStatus.ready) n++
  if (remoteStore.webStatus.running) n++
  return n
})

const mcpCount = computed(() => acpStore.config?.mcpServers?.length ?? 0)

const navGroups = computed<Array<{ titleKey: string; items: NavItem[] }>>(() => [
  {
    titleKey: 'settingsV2.groups.generalAppearance',
    items: [
      { route: 'general', labelKey: 'settingsV2.nav.general', icon: 'settings' },
      { route: 'appearance', labelKey: 'settingsV2.nav.appearance', icon: 'sun' },
      { route: 'shortcuts', labelKey: 'settingsV2.nav.shortcuts', icon: 'keyboard' }
    ]
  },
  {
    titleKey: 'settingsV2.groups.workspaceTools',
    items: [
      { route: 'editor-git', labelKey: 'settingsV2.nav.editorGit', icon: 'file-text' },
      { route: 'terminal', labelKey: 'settingsV2.nav.terminal', icon: 'terminal' },
      { route: 'browser', labelKey: 'settingsV2.nav.browser', icon: 'globe' }
    ]
  },
  {
    titleKey: 'settingsV2.groups.aiEngine',
    items: [
      { route: 'ai.models', labelKey: 'settingsV2.nav.aiModels', icon: 'cpu' },
      { route: 'ai.agents', labelKey: 'settingsV2.nav.aiAgents', icon: 'robot' },
      {
        route: 'ai.mcp',
        labelKey: 'settingsV2.nav.aiMcp',
        icon: 'layers',
        badge: mcpCount.value > 0 ? String(mcpCount.value) : undefined
      },
      { route: 'ai.usage', labelKey: 'settingsV2.nav.aiUsage', icon: 'activity' }
    ]
  },
  {
    titleKey: 'settingsV2.groups.extensions',
    items: [
      { route: 'extensions.plugins', labelKey: 'settingsV2.nav.plugins', icon: 'plugin' },
      { route: 'extensions.userscripts', labelKey: 'settingsV2.nav.userscripts', icon: 'code' }
    ]
  },
  {
    titleKey: 'settingsV2.groups.connect',
    items: [
      {
        route: 'connect.remote',
        labelKey: 'settingsV2.nav.remote',
        icon: 'radio',
        badge: onlineChannelCount.value > 0 ? String(onlineChannelCount.value) : undefined,
        dot: onlineChannelCount.value > 0 ? 'online' : undefined
      }
    ]
  },
  {
    titleKey: 'settingsV2.groups.system',
    items: [
      {
        route: 'system',
        labelKey: 'settingsV2.nav.system',
        icon: 'shield',
        dot: hasPendingUpdate.value ? 'danger' : undefined
      }
    ]
  }
])

interface ShellBreadcrumb {
  label: string
  onClick?: () => void
}

function heavyBreadcrumbs(routeKey: string, groupKey = 'settingsV2.groups.aiEngine'): ShellBreadcrumb[] {
  return [{ label: t(groupKey) }, { label: t(routeKey) }]
}

function go(next: SettingsRoute) {
  query.value = ''
  if (next === 'extensions.plugins') uiStore.setPluginManagerTab('installed')
  uiStore.setSettingsRoute(next)
}

function jumpTo(next: SettingsRoute, id: string) {
  query.value = ''
  uiStore.setSettingsRoute(next, id)
}

function close() {
  emit('close')
}

function toggleLivePreview() {
  uiStore.setSettingsLivePreview(!uiStore.settingsLivePreview)
}

function onBackdropClick() {
  if (livePreview.value) return
  close()
}

/* ── Search-result inline editing ─────────────────────────────────────── */

function resolveOptions(item: SettingRegistryItem) {
  return (item.options ?? []).map((opt) => ({
    value: opt.value,
    label: opt.labelKey ? t(opt.labelKey) : opt.label ?? opt.value
  }))
}

function patchSetting(key: keyof Settings, value: unknown) {
  void settingsStore.update({ [key]: value } as Partial<Settings>)
}

function onNumberChange(item: SettingRegistryItem, e: Event) {
  if (!item.settingKey) return
  const raw = Number((e.target as HTMLInputElement).value)
  if (!Number.isFinite(raw)) return
  const min = item.min ?? Number.NEGATIVE_INFINITY
  const max = item.max ?? Number.POSITIVE_INFINITY
  patchSetting(item.settingKey, Math.max(min, Math.min(max, Math.round(raw))))
}

/* ── Keyboard ─────────────────────────────────────────────────────────── */

function onKeydown(e: KeyboardEvent) {
  const mod = e.metaKey || e.ctrlKey
  if (mod && e.key.toLowerCase() === 'k') {
    e.preventDefault()
    e.stopPropagation()
    focusSearch()
    return
  }
  const target = e.target as HTMLElement | null
  const typing =
    target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
  if (e.key === '/' && !typing && !mod) {
    e.preventDefault()
    focusSearch()
    return
  }
  if (e.key === 'Escape' && !typing) {
    if (query.value) {
      query.value = ''
      return
    }
    e.stopPropagation()
    close()
  }
}

function focusSearch() {
  if (livePreview.value) uiStore.setSettingsLivePreview(false)
  void nextTick(() => {
    searchInputEl.value?.focus()
    searchInputEl.value?.select()
  })
}

async function refreshBadges() {
  try {
    const info = await window.electronAPI.getUpdaterInfo?.()
    hasPendingUpdate.value = Boolean(info?.hasPendingUpdate)
  } catch {
    hasPendingUpdate.value = false
  }
}

let unsubUpdater: (() => void) | null = null

onMounted(() => {
  // The legacy `mir-settings-section` listener now lives in the ui store (it is
  // registered at app boot), so an event fired before this shell mounts is
  // queued there and consumed right here — no setTimeout race.
  uiStore.consumePendingSettingsSection()
  window.addEventListener('keydown', onKeydown)
  void refreshBadges()
  // Keep the nav red dot in sync with "check for updates" triggered anywhere.
  unsubUpdater = window.electronAPI.onUpdaterEvent?.(() => {
    void refreshBadges()
  }) ?? null
})

// Re-check when navigating, so the dot reflects the latest updater state.
watch(route, () => {
  void refreshBadges()
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown)
  unsubUpdater?.()
  unsubUpdater = null
})
</script>

<style scoped>
.shell-backdrop {
  position: fixed;
  inset: 0;
  z-index: 2000;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--overlay);
  backdrop-filter: blur(6px);
  animation: overlay-in var(--transition-base) ease;
}

.shell-backdrop.is-live {
  background: transparent;
  backdrop-filter: none;
  pointer-events: none;
  animation: none;
}

.shell-panel {
  display: flex;
  flex-direction: column;
  width: min(90vw, 1360px);
  height: min(88vh, 900px);
  background: var(--bg-primary);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-xl);
  box-shadow: var(--shadow-3);
  overflow: hidden;
  pointer-events: auto;
  animation: modal-in var(--transition-base) var(--ease-out);
  transition: width var(--transition-base) var(--ease-out), height var(--transition-base) var(--ease-out);
}

.shell-panel.is-fullscreen {
  width: 100vw;
  height: 100vh;
  border-radius: 0;
  border: none;
}

.shell-panel.is-live {
  position: fixed;
  top: 16px;
  right: 16px;
  bottom: 16px;
  width: 440px;
  height: auto;
  border-radius: var(--radius-lg);
}

.shell-topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  height: 44px;
  padding: 0 10px 0 16px;
  background: var(--bg-secondary);
  border-bottom: 1px solid var(--border-hairline);
  flex-shrink: 0;
  -webkit-app-region: no-drag;
}

.shell-topbar-left {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.shell-logo {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border-radius: var(--radius-xs);
  background: var(--accent-soft);
  color: var(--text-accent);
}

.shell-title {
  font-size: var(--text-md);
  font-weight: 600;
  letter-spacing: -0.01em;
  color: var(--text-primary);
}

.shell-live-tag {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: var(--radius-pill);
  background: var(--accent-soft);
  color: var(--text-accent);
  font-size: var(--text-2xs);
  font-weight: 500;
}

.shell-topbar-actions {
  display: inline-flex;
  align-items: center;
  gap: 2px;
}

.shell-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  border-radius: var(--radius-sm);
  color: var(--text-secondary);
}

.shell-icon-btn:not(:disabled):hover {
  background: var(--bg-hover);
  color: var(--text-primary);
  border-radius: var(--radius-sm);
}

.shell-icon-btn.active {
  background: var(--accent-soft);
  color: var(--text-accent);
}

.shell-icon-btn.active:not(:disabled):hover {
  background: var(--accent-soft);
  border-radius: var(--radius-sm);
}

.shell-body {
  display: flex;
  flex: 1;
  min-height: 0;
  overflow: hidden;
}

/* ── Nav ─────────────────────────────────────────────────────────────── */

.shell-nav {
  width: 228px;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  background: var(--bg-secondary);
  border-right: 1px solid var(--border-subtle);
}

.shell-search {
  position: relative;
  display: flex;
  align-items: center;
  margin: 12px 10px 4px;
}

.shell-search-icon {
  position: absolute;
  left: 9px;
  color: var(--text-faint);
  pointer-events: none;
}

.shell-search-input {
  width: 100%;
  padding: 6px 34px 6px 28px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border-color);
  background: var(--bg-tertiary);
  color: var(--text-primary);
  font-size: var(--text-xs);
}

.shell-search-input:focus {
  border-color: var(--accent);
  box-shadow: 0 0 0 2px var(--accent-soft);
}

.shell-search-clear {
  position: absolute;
  right: 6px;
  display: inline-flex;
  padding: 2px;
  color: var(--text-faint);
}

.shell-search-clear:hover {
  color: var(--text-primary);
  background: transparent;
  border-radius: var(--radius-xs);
}

.shell-search-kbd {
  position: absolute;
  right: 7px;
  padding: 1px 5px;
  border-radius: var(--radius-xs);
  border: 1px solid var(--border-color);
  background: var(--bg-secondary);
  color: var(--text-faint);
  font-family: var(--font-mono);
  font-size: var(--text-3xs);
  pointer-events: none;
}

.shell-nav-scroll {
  flex: 1;
  overflow-y: auto;
  padding: 6px 10px 14px;
}

.shell-nav-group {
  margin-top: 12px;
}

.shell-nav-group-title {
  padding: 4px 10px 5px;
  font-size: var(--text-2xs);
  font-weight: 600;
  color: var(--text-faint);
  letter-spacing: 0.04em;
}

.shell-nav-item {
  display: flex;
  align-items: center;
  gap: 9px;
  width: 100%;
  padding: 6px 10px;
  margin-bottom: 1px;
  border-radius: var(--radius-md);
  font-size: var(--text-sm);
  color: var(--text-secondary);
  text-align: left;
  transition: background var(--transition-fast) ease, color var(--transition-fast) ease;
}

.shell-nav-item:not(:disabled):hover {
  background: var(--bg-hover);
  color: var(--text-primary);
  border-radius: var(--radius-md);
}

.shell-nav-item.active {
  background: var(--accent-soft);
  color: var(--text-accent);
  font-weight: 600;
}

.shell-nav-item.active:not(:disabled):hover {
  background: var(--accent-soft);
  border-radius: var(--radius-md);
}

.shell-nav-overview {
  margin-top: 4px;
}

.shell-nav-icon {
  flex-shrink: 0;
  opacity: 0.85;
}

.shell-nav-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.shell-nav-badge {
  flex-shrink: 0;
  min-width: 18px;
  padding: 0 5px;
  border-radius: var(--radius-pill);
  background: var(--bg-tertiary);
  border: 1px solid var(--border-subtle);
  color: var(--text-secondary);
  font-size: var(--text-3xs);
  font-weight: 600;
  line-height: 16px;
  text-align: center;
}

.shell-nav-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex-shrink: 0;
}

.shell-nav-dot.is-danger {
  background: var(--text-danger);
}

.shell-nav-dot.is-online {
  background: var(--text-success);
}

/* ── Content ─────────────────────────────────────────────────────────── */

.shell-content {
  flex: 1;
  min-width: 0;
  overflow-y: auto;
  background: var(--bg-primary);
}

.shell-content.is-flush {
  overflow: hidden;
  display: flex;
  flex-direction: column;
}

.shell-flush {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}

.shell-flush-crumb {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 10px 24px;
  font-size: var(--text-xs);
  color: var(--text-faint);
  border-bottom: 1px solid var(--border-hairline);
  flex-shrink: 0;
}

.shell-flush-body {
  flex: 1;
  min-height: 0;
  overflow: hidden;
}

.shell-flush-highlight {
  animation: shell-flush-pulse 2s var(--ease-out);
}

@keyframes shell-flush-pulse {
  0% {
    box-shadow: inset 3px 0 0 var(--accent);
    background: var(--accent-soft);
  }
  70% {
    box-shadow: inset 3px 0 0 var(--accent);
    background: var(--accent-soft);
  }
  100% {
    box-shadow: inset 0 0 0 transparent;
    background: transparent;
  }
}

/* ── Search results ──────────────────────────────────────────────────── */

.shell-results {
  max-width: 780px;
  margin: 0 auto;
  padding: 24px 32px 64px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.shell-results-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.shell-results-title {
  font-size: var(--text-xs);
  color: var(--text-faint);
}

.shell-results-clear {
  font-size: var(--text-xs);
  color: var(--text-secondary);
  padding: 4px 8px;
  border-radius: var(--radius-sm);
}

.shell-results-clear:not(:disabled):hover {
  background: var(--bg-hover);
  color: var(--text-primary);
  border-radius: var(--radius-sm);
}

.shell-results-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding: 48px 0;
  color: var(--text-faint);
  font-size: var(--text-sm);
}

.shell-results-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.shell-result-card {
  background: var(--bg-secondary);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-lg);
  overflow: hidden;
  box-shadow: var(--shadow-1);
}

.shell-result-crumb {
  padding: 8px 18px 0;
}

.shell-crumb-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 6px;
  margin-left: -6px;
  border-radius: var(--radius-xs);
  font-size: var(--text-2xs);
  color: var(--text-faint);
}

.shell-crumb-btn:not(:disabled):hover {
  background: var(--bg-hover);
  color: var(--text-accent);
  border-radius: var(--radius-xs);
}

.shell-crumb-sep {
  opacity: 0.55;
}

.shell-crumb-route {
  color: var(--text-secondary);
}

.shell-input {
  min-width: 200px;
  font-size: var(--text-xs);
}

.shell-input-num {
  min-width: 88px;
  width: 96px;
  text-align: right;
}

.shell-select {
  min-width: 180px;
  font-size: var(--text-xs);
}

.shell-goto-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 5px 10px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-color);
  background: var(--bg-tertiary);
  color: var(--text-accent);
  font-size: var(--text-xs);
  font-weight: 500;
}

.shell-goto-btn:not(:disabled):hover {
  background: var(--bg-hover);
  border-color: var(--border-strong);
  border-radius: var(--radius-sm);
}
</style>
