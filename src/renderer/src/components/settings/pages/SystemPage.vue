<template>
  <SettingPage
    :title="t('settingsV2.nav.system')"
    :subtitle="t('settingsV2.system.subtitle')"
    :breadcrumbs="[
      { label: t('settingsV2.groups.system') },
      { label: t('settingsV2.nav.system') }
    ]"
    :compact="compact"
  >
    <SettingSection :title="t('settingsV2.system.appSection')">
      <SettingRow :label="t('updater.versionLabel')" :description="t('settingsV2.system.versionDesc')">
        <div class="sy-version">
          <span class="sy-version-num">v{{ appVersion || '—' }}</span>
          <SettingStatusPill
            :status="updaterInfo?.channel === 'dev' ? 'connecting' : 'online'"
            :label="updaterInfo?.channel === 'dev' ? t('settingsV2.system.channelDev') : t('settingsV2.system.channelRelease')"
            size="sm"
          />
        </div>
      </SettingRow>

      <SettingRow :label="t('settingsV2.system.hotUpdateTitle')" :description="t('settingsV2.system.hotUpdateDesc')">
        <div class="sy-hot-col">
          <div class="sy-hot">
            <SettingStatusPill :status="hotStatus" :label="hotStatusLabel" size="sm" />
            <button type="button" class="sy-btn" :disabled="checking || updateInProgress" @click="checkNow">
              <Icon name="refresh" :size="13" />
              <span>{{ checking ? t('settingsV2.system.checking') : t('updater.checkNow') }}</span>
            </button>
            <button
              v-if="updaterInfo?.hasPendingUpdate || updateFeedback?.status === 'ready'"
              type="button"
              class="sy-btn sy-btn-primary"
              @click="applyUpdate"
            >
              <Icon name="download" :size="13" />
              <span>{{ t('settingsV2.system.installUpdate') }}</span>
            </button>
          </div>
          <div
            v-if="updateFeedbackText"
            class="sy-update-feedback"
            :class="`is-${updateFeedbackTone}`"
            :title="updateFeedbackTitle"
          >
            <Icon :name="updateFeedbackIcon" :size="12" />
            <span>{{ updateFeedbackText }}</span>
          </div>
        </div>
      </SettingRow>

      <SettingRow
        setting-id="system.autoUpdate"
        :label="t('settings.autoUpdate')"
        :description="t('settingsV2.system.autoUpdateDesc')"
        :modified="settings.autoUpdate !== defaults.autoUpdate"
        resettable
        @reset="onAutoUpdateChange(defaults.autoUpdate)"
      >
        <SettingSwitch
          :model-value="settings.autoUpdate"
          @update:model-value="onAutoUpdateChange"
        />
      </SettingRow>
    </SettingSection>

    <SettingSection
      setting-id="system.networkProxy"
      :title="t('settingsV2.system.proxyTitle')"
      :subtitle="t('settingsV2.system.proxySubtitle')"
    >
      <SettingRow
        :label="t('settingsV2.system.proxyMode')"
        :description="t('settingsV2.system.proxyModeDesc')"
        :modified="isProxyModified"
        resettable
        @reset="resetProxy"
      >
        <SettingSegmented
          :model-value="proxyDraft.mode"
          :options="proxyModeOptions"
          :aria-label="t('settingsV2.system.proxyMode')"
          @update:model-value="onProxyModeChange"
        />
      </SettingRow>

      <template v-if="proxyDraft.mode === 'custom'">
        <SettingRow
          :label="t('settingsV2.system.proxyProtocol')"
          :description="t('settingsV2.system.proxyProtocolDesc')"
        >
          <SettingSegmented
            :model-value="proxyDraft.protocol"
            :options="proxyProtocolOptions"
            :aria-label="t('settingsV2.system.proxyProtocol')"
            @update:model-value="onProxyProtocolChange"
          />
        </SettingRow>

        <SettingRow
          :label="t('settingsV2.system.proxyHost')"
          :description="t('settingsV2.system.proxyHostDesc')"
          :max-control-width="340"
        >
          <input
            v-model="proxyDraft.host"
            type="text"
            class="sy-input"
            :placeholder="t('settingsV2.system.proxyHostPlaceholder')"
            @input="onProxyHostInput"
            @blur="commitProxyDraft"
            @keydown.enter="commitProxyDraft"
          />
        </SettingRow>

        <SettingRow
          :label="t('settingsV2.system.proxyBypass')"
          :description="t('settingsV2.system.proxyBypassDesc')"
          :max-control-width="560"
          vertical
        >
          <SettingBypassList
            :model-value="proxyDraft.bypass"
            :placeholder="t('settingsV2.system.proxyBypassPlaceholder')"
            :default-value="DEFAULT_PROXY_BYPASS"
            @update:model-value="onProxyBypassChange"
            @commit="flushProxyBypass"
          />
        </SettingRow>
      </template>

      <SettingRow
        :label="t('settingsV2.system.proxyTestLabel')"
        :description="t('settingsV2.system.proxyTestDesc')"
      >
        <div class="sy-hot-col">
          <button
            type="button"
            class="sy-btn"
            :disabled="proxyTesting || (proxyDraft.mode === 'custom' && !proxyDraft.host.trim())"
            @click="runProxyTest"
          >
            <Icon name="refresh" :size="13" />
            <span>{{ proxyTesting ? t('settingsV2.system.proxyTesting') : t('settingsV2.system.proxyTestBtn') }}</span>
          </button>
          <div
            v-if="proxyTestMessage"
            class="sy-update-feedback"
            :class="proxyTestOk ? 'is-success' : 'is-error'"
          >
            <Icon :name="proxyTestOk ? 'check-circle' : 'alert-triangle'" :size="12" />
            <span>{{ proxyTestMessage }}</span>
          </div>
        </div>
      </SettingRow>
    </SettingSection>

    <SettingSection
      :title="t('settingsV2.system.backupTitle')"
      :subtitle="t('settingsV2.system.backupSubtitle')"
    >
      <SettingRow
        setting-id="system.backup"
        :label="t('settingsV2.system.exportTitle')"
        :description="t('settingsV2.system.exportDesc')"
      >
        <button type="button" class="sy-btn" :disabled="busy" @click="exportConfig">
          <Icon name="download" :size="13" />
          <span>{{ t('settingsV2.system.exportAction') }}</span>
        </button>
      </SettingRow>

      <SettingRow
        :label="t('settingsV2.system.importTitle')"
        :description="t('settingsV2.system.importDesc')"
      >
        <button type="button" class="sy-btn" :disabled="busy" @click="pickImportFile">
          <Icon name="upload" :size="13" />
          <span>{{ t('settingsV2.system.importAction') }}</span>
        </button>
        <input
          ref="fileInputEl"
          type="file"
          accept="application/json,.json"
          class="sy-hidden-input"
          @change="onFilePicked"
        />
      </SettingRow>

      <div v-if="message" class="sy-message" :class="{ 'is-error': messageIsError }">
        <Icon :name="messageIsError ? 'alert-triangle' : 'check-circle'" :size="13" />
        <span>{{ message }}</span>
      </div>
    </SettingSection>

    <SettingSection
      :title="t('settingsV2.system.resetTitle')"
      :subtitle="t('settingsV2.system.resetSubtitle')"
    >
      <SettingRow
        v-for="domain in resetDomains"
        :key="domain.id"
        :setting-id="`system.reset.${domain.id}`"
        :label="t(domain.labelKey)"
        :description="t(domain.descKey)"
      >
        <div v-if="confirmingId === domain.id" class="sy-confirm">
          <span class="sy-confirm-text">{{ t('settingsV2.system.resetConfirm') }}</span>
          <button type="button" class="sy-btn sy-btn-danger" @click="runReset(domain)">
            {{ t('common.confirm') }}
          </button>
          <button type="button" class="sy-btn" @click="confirmingId = null">
            {{ t('common.cancel') }}
          </button>
        </div>
        <button v-else type="button" class="sy-btn" @click="confirmingId = domain.id">
          <Icon name="rotate" :size="13" />
          <span>{{ t('settingsV2.system.resetAction') }}</span>
        </button>
      </SettingRow>
    </SettingSection>

    <SettingDirtyBar
      :visible="pendingImport !== null"
      :change-count="pendingImportCount"
      :saving="busy"
      :message="t('settingsV2.system.importPending', { count: pendingImportCount })"
      @save="applyPendingImport"
      @discard="pendingImport = null"
    />
  </SettingPage>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  DEFAULT_NETWORK_PROXY_CONFIG,
  DEFAULT_PROXY_BYPASS,
  normalizeProxyConfig,
  parseProxyInput,
  type NetworkProxyConfig,
  type ProxyMode,
  type ProxyProtocol
} from '@shared/proxy'
import { useSettingsStore, type Settings } from '../../../stores/settings'
import SettingPage from '../ui/SettingPage.vue'
import SettingSection from '../ui/SettingSection.vue'
import SettingRow from '../ui/SettingRow.vue'
import SettingSegmented, { type SegmentedOption } from '../ui/SettingSegmented.vue'
import SettingBypassList from '../ui/SettingBypassList.vue'
import SettingSwitch from '../ui/SettingSwitch.vue'
import SettingStatusPill, { type StatusPillKind } from '../ui/SettingStatusPill.vue'
import SettingDirtyBar from '../ui/SettingDirtyBar.vue'
import Icon from '../../ui/Icon.vue'

defineProps<{ compact?: boolean }>()

const { t, locale } = useI18n()
const settingsStore = useSettingsStore()

const settings = computed(() => settingsStore.settings)
const defaults = settingsStore.defaults

const appVersion = ref('')
const checking = ref(false)
const busy = ref(false)
const message = ref('')
const messageIsError = ref(false)
const confirmingId = ref<string | null>(null)
const fileInputEl = ref<HTMLInputElement | null>(null)

type UpdaterInfo = Awaited<ReturnType<typeof window.electronAPI.getUpdaterInfo>>
type UpdaterEventPayload = Parameters<Parameters<typeof window.electronAPI.onUpdaterEvent>[0]>[0]
const updaterInfo = ref<UpdaterInfo | null>(null)
const hotRuntime = ref<import('@shared/hotUpdate').HotRuntimeInfo | null>(null)
const updateFeedback = ref<UpdaterEventPayload | null>(null)
let offUpdaterEvent: (() => void) | null = null

/* ── Backup / restore ─────────────────────────────────────────────────── */

const REDACTED = '***REDACTED***'
const SECRET_KEY_RE = /(key|token|secret|password|passwd|credential|authorization)/i

interface BackupPayload {
  mirSettingsBackup: number
  exportedAt: string
  app?: { version?: string }
  settings?: Partial<Settings>
  acp?: import('@shared/acp').AcpConfig
  remote?: import('@shared/remote').RemoteConfig
}

function redactDeep<T>(value: T): T {
  if (Array.isArray(value)) return value.map((v) => redactDeep(v)) as unknown as T
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (typeof v === 'string' && v.trim() && SECRET_KEY_RE.test(k)) out[k] = REDACTED
      else out[k] = redactDeep(v)
    }
    return out as T
  }
  return value
}

/** Drop redacted placeholders so importing never overwrites a real secret. */
function stripRedacted<T>(value: T): T {
  if (Array.isArray(value)) return value.map((v) => stripRedacted(v)) as unknown as T
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === REDACTED) continue
      out[k] = stripRedacted(v)
    }
    return out as T
  }
  return value
}

const KNOWN_SETTING_KEYS = Object.keys(defaults) as Array<keyof Settings>

function sanitizeSettings(raw: unknown): Partial<Settings> {
  if (!raw || typeof raw !== 'object') return {}
  const src = raw as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const key of KNOWN_SETTING_KEYS) {
    if (key in src) out[key] = src[key]
  }
  return out as Partial<Settings>
}

async function exportConfig() {
  busy.value = true
  message.value = ''
  messageIsError.value = false
  try {
    const [acp, remote] = await Promise.all([
      window.electronAPI.acpGetConfig().catch(() => null),
      window.electronAPI.remoteGetState().then((s) => s.config).catch(() => null)
    ])
    const payload: BackupPayload = {
      mirSettingsBackup: 1,
      exportedAt: new Date().toISOString(),
      app: { version: appVersion.value },
      settings: JSON.parse(JSON.stringify(settings.value)),
      acp: acp ? redactDeep(acp) : undefined,
      remote: remote ? redactDeep(remote) : undefined
    }
    const target = await window.electronAPI.showSaveDialog()
    if (!target) return
    await window.electronAPI.writeFile(target, JSON.stringify(payload, null, 2), 'utf-8')
    message.value = t('settingsV2.system.exportDone')
  } catch {
    messageIsError.value = true
    message.value = t('settingsV2.system.exportFailed')
  } finally {
    busy.value = false
  }
}

function pickImportFile() {
  message.value = ''
  messageIsError.value = false
  fileInputEl.value?.click()
}

const pendingImport = ref<BackupPayload | null>(null)

const pendingImportCount = computed(() => {
  const payload = pendingImport.value
  if (!payload) return 0
  let count = 0
  const incoming = sanitizeSettings(payload.settings)
  for (const key of KNOWN_SETTING_KEYS) {
    if (JSON.stringify(incoming[key]) !== JSON.stringify(settings.value[key])) count++
  }
  if (payload.acp) count++
  if (payload.remote) count++
  return count
})

async function onFilePicked(e: Event) {
  const input = e.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  try {
    const text = await file.text()
    const parsed = JSON.parse(text) as BackupPayload
    if (!parsed || typeof parsed !== 'object' || !parsed.mirSettingsBackup) {
      messageIsError.value = true
      message.value = t('settingsV2.system.importInvalid')
      return
    }
    pendingImport.value = parsed
  } catch {
    messageIsError.value = true
    message.value = t('settingsV2.system.importInvalid')
  }
}

async function applyPendingImport() {
  const payload = pendingImport.value
  if (!payload) return
  busy.value = true
  message.value = ''
  messageIsError.value = false
  try {
    const patch = sanitizeSettings(payload.settings)
    if (Object.keys(patch).length > 0) {
      await settingsStore.update(patch)
      if (patch.language) locale.value = patch.language
      if (typeof patch.autoUpdate === 'boolean') {
        void window.electronAPI.setAutoUpdate(patch.autoUpdate).catch(() => {})
      }
    }
    if (payload.acp) {
      await window.electronAPI.acpSetConfig(stripRedacted(payload.acp))
    }
    if (payload.remote) {
      await window.electronAPI.remoteSetConfig(stripRedacted(payload.remote))
    }
    pendingImport.value = null
    message.value = t('settingsV2.system.importDone')
    await refreshInfo()
  } catch {
    messageIsError.value = true
    message.value = t('settingsV2.system.importFailed')
  } finally {
    busy.value = false
  }
}

/* ── Reset by domain ──────────────────────────────────────────────────── */

interface ResetDomain {
  id: string
  labelKey: string
  descKey: string
  keys: Array<keyof Settings>
}

const resetDomains = computed<ResetDomain[]>(() => [
  {
    id: 'appearance',
    labelKey: 'settingsV2.system.resetAppearance',
    descKey: 'settingsV2.system.resetAppearanceDesc',
    keys: ['theme', 'themePreset', 'accentColor', 'fontSize', 'showPanelIcons', 'showMessageTimestamps', 'statusStyle', 'appIcon']
  },
  {
    id: 'workspace',
    labelKey: 'settingsV2.system.resetWorkspace',
    descKey: 'settingsV2.system.resetWorkspaceDesc',
    keys: [
      'autoSaveInterval',
      'editorWordWrap',
      'editorWordWrapColumn',
      'markdownPreview',
      'markdownViewMode',
      'terminalShell',
      'terminalFontSize',
      'gitExecutable'
    ]
  },
  {
    id: 'browser',
    labelKey: 'settingsV2.system.resetBrowser',
    descKey: 'settingsV2.system.resetBrowserDesc',
    keys: [
      'browserHomeUrl',
      'defaultSearchEngine',
      'showBookmarksBar',
      'openBookmarksInNewTab',
      'browserVerticalTabs',
      'browserVerticalTabWidth'
    ]
  },
  {
    id: 'shortcuts',
    labelKey: 'settingsV2.system.resetShortcuts',
    descKey: 'settingsV2.system.resetShortcutsDesc',
    keys: ['shortcuts']
  },
  {
    id: 'general',
    labelKey: 'settingsV2.system.resetGeneral',
    descKey: 'settingsV2.system.resetGeneralDesc',
    keys: ['language', 'startupPage', 'showNotificationToasts', 'autoUpdate', 'networkProxy']
  },
  {
    id: 'all',
    labelKey: 'settingsV2.system.resetAll',
    descKey: 'settingsV2.system.resetAllDesc',
    keys: KNOWN_SETTING_KEYS
  }
])

async function runReset(domain: ResetDomain) {
  const patch: Record<string, unknown> = {}
  for (const key of domain.keys) {
    patch[key] = JSON.parse(JSON.stringify(defaults[key]))
  }
  await settingsStore.update(patch as Partial<Settings>)
  if (domain.keys.includes('language')) locale.value = defaults.language
  if (domain.keys.includes('autoUpdate')) {
    void window.electronAPI.setAutoUpdate(defaults.autoUpdate).catch(() => {})
  }
  confirmingId.value = null
  messageIsError.value = false
  message.value = t('settingsV2.system.resetDone')
}

/* ── Network Proxy ────────────────────────────────────────────────────── */

const proxyDraft = reactive<NetworkProxyConfig>({
  ...normalizeProxyConfig(settings.value.networkProxy)
})

watch(
  () => settings.value.networkProxy,
  (val) => {
    const normalized = normalizeProxyConfig(val)
    proxyDraft.mode = normalized.mode
    proxyDraft.protocol = normalized.protocol
    proxyDraft.host = normalized.host
    proxyDraft.bypass = normalized.bypass
  },
  { deep: true }
)

const isProxyModified = computed(() => {
  const cur = normalizeProxyConfig(settings.value.networkProxy)
  return (
    cur.mode !== DEFAULT_NETWORK_PROXY_CONFIG.mode ||
    cur.protocol !== DEFAULT_NETWORK_PROXY_CONFIG.protocol ||
    cur.host !== DEFAULT_NETWORK_PROXY_CONFIG.host ||
    cur.bypass !== DEFAULT_NETWORK_PROXY_CONFIG.bypass
  )
})

const proxyModeOptions = computed<Array<SegmentedOption<ProxyMode>>>(() => [
  { value: 'direct', label: t('settingsV2.system.proxyModeDirect') },
  { value: 'system', label: t('settingsV2.system.proxyModeSystem') },
  { value: 'custom', label: t('settingsV2.system.proxyModeCustom') }
])

const proxyProtocolOptions: Array<SegmentedOption<ProxyProtocol>> = [
  { value: 'http', label: 'HTTP' },
  { value: 'https', label: 'HTTPS' },
  { value: 'socks5', label: 'SOCKS5' },
  { value: 'socks4', label: 'SOCKS4' }
]

const proxyTesting = ref(false)
const proxyTestOk = ref(false)
const proxyTestMessage = ref('')

function clearProxyTestStatus() {
  proxyTestMessage.value = ''
  proxyTestOk.value = false
}

function commitProxyDraft() {
  const normalized = normalizeProxyConfig(proxyDraft)
  proxyDraft.mode = normalized.mode
  proxyDraft.protocol = normalized.protocol
  proxyDraft.host = normalized.host
  proxyDraft.bypass = normalized.bypass
  void settingsStore.update({ networkProxy: normalized })
}

function onProxyModeChange(mode: ProxyMode) {
  proxyDraft.mode = mode
  clearProxyTestStatus()
  commitProxyDraft()
}

function onProxyProtocolChange(protocol: ProxyProtocol) {
  proxyDraft.protocol = protocol
  clearProxyTestStatus()
  commitProxyDraft()
}

function onProxyHostInput() {
  clearProxyTestStatus()
  const parsed = parseProxyInput(proxyDraft.host, proxyDraft.protocol)
  if (parsed.protocolDetected) {
    proxyDraft.protocol = parsed.protocol
    proxyDraft.host = parsed.host
  }
}

/*
 * 绕过地址是「按行编辑」的列表：组件内部持草稿，只在结构变更 / 失焦 /
 * Escape / 离开页面时把 canonical 字符串抛上来。父侧再抖 400ms 再写库，
 * 避免击键级 settingsStore.update → 主进程 applyGlobalProxy 的写放大。
 */
const PROXY_BYPASS_DEBOUNCE_MS = 400
let proxyBypassTimer: ReturnType<typeof setTimeout> | null = null

function clearProxyBypassTimer() {
  if (proxyBypassTimer) {
    clearTimeout(proxyBypassTimer)
    proxyBypassTimer = null
  }
}

function onProxyBypassChange(value: string) {
  proxyDraft.bypass = value
  clearProxyTestStatus()
  clearProxyBypassTimer()
  proxyBypassTimer = setTimeout(() => {
    proxyBypassTimer = null
    flushProxyBypass()
  }, PROXY_BYPASS_DEBOUNCE_MS)
}

/** 落库：无变化不写；写了就顺手清掉旧的连通性测试结果。 */
function flushProxyBypass() {
  clearProxyBypassTimer()
  const next = normalizeProxyConfig(proxyDraft)
  const current = normalizeProxyConfig(settings.value.networkProxy)
  proxyDraft.mode = next.mode
  proxyDraft.protocol = next.protocol
  proxyDraft.host = next.host
  proxyDraft.bypass = next.bypass
  if (
    next.mode === current.mode &&
    next.protocol === current.protocol &&
    next.host === current.host &&
    next.bypass === current.bypass
  ) {
    return
  }
  clearProxyTestStatus()
  void settingsStore.update({ networkProxy: next })
}

function resetProxy() {
  clearProxyTestStatus()
  const next = { ...DEFAULT_NETWORK_PROXY_CONFIG }
  proxyDraft.mode = next.mode
  proxyDraft.protocol = next.protocol
  proxyDraft.host = next.host
  proxyDraft.bypass = next.bypass
  void settingsStore.update({ networkProxy: next })
}

async function runProxyTest() {
  const normalized = normalizeProxyConfig(proxyDraft)
  proxyDraft.mode = normalized.mode
  proxyDraft.protocol = normalized.protocol
  proxyDraft.host = normalized.host
  proxyDraft.bypass = normalized.bypass
  await settingsStore.update({ networkProxy: normalized })

  proxyTesting.value = true
  clearProxyTestStatus()
  try {
    const res = await window.electronAPI.testNetworkProxy(normalized)
    if (res.ok) {
      proxyTestOk.value = true
      proxyTestMessage.value = t('settingsV2.system.proxyTestSuccess', {
        latency: res.latencyMs ?? 0,
        status: res.status ?? 204
      })
    } else {
      proxyTestOk.value = false
      proxyTestMessage.value = t('settingsV2.system.proxyTestFail', {
        error: res.error || 'Unknown error'
      })
    }
  } catch (err) {
    proxyTestOk.value = false
    proxyTestMessage.value = t('settingsV2.system.proxyTestFail', {
      error: err instanceof Error ? err.message : String(err)
    })
  } finally {
    proxyTesting.value = false
  }
}

/* ── Updater ──────────────────────────────────────────────────────────── */

const updateInProgress = computed(() => {
  const s = updateFeedback.value?.status
  return s === 'checking' || s === 'available' || s === 'downloading' || s === 'extracting'
})

const hotStatus = computed<StatusPillKind>(() => {
  if (updaterInfo.value?.hasPendingUpdate || updateFeedback.value?.status === 'ready') return 'warning'
  if (updateFeedback.value?.status === 'checking' || updateFeedback.value?.status === 'downloading' || updateFeedback.value?.status === 'extracting') {
    return 'connecting'
  }
  if (updateFeedback.value?.status === 'error') return 'error'
  if (hotRuntime.value?.isHotUpdated) return 'online'
  return 'idle'
})

const hotStatusLabel = computed(() => {
  if (updaterInfo.value?.hasPendingUpdate || updateFeedback.value?.status === 'ready') {
    return t('settingsV2.system.updateReady', {
      version:
        updateFeedback.value?.version ||
        updaterInfo.value?.downloadedVersion ||
        updaterInfo.value?.version ||
        ''
    })
  }
  if (updateFeedback.value?.status === 'checking') {
    return t('settingsV2.system.checking')
  }
  if (updateFeedback.value?.status === 'downloading' || updateFeedback.value?.status === 'extracting') {
    const pct = typeof updateFeedback.value.progress === 'number' ? Math.round(updateFeedback.value.progress) : null
    return pct !== null
      ? t('updater.pillDownloading', { progress: pct })
      : t('settingsV2.system.updateDownloading')
  }
  if (updateFeedback.value?.status === 'error') {
    return t('updater.pillError')
  }
  if (hotRuntime.value?.isHotUpdated) {
    return t('updater.hotActiveTag', { shellVersion: hotRuntime.value.shellVersion })
  }
  return t('settingsV2.system.upToDate')
})

function compactUpdaterError(raw?: string): string {
  const cleaned = (raw ?? '').replace(/\s+/g, ' ').trim()
  if (!cleaned) return t('updater.pillError')
  return cleaned.length > 90 ? `${cleaned.slice(0, 89)}…` : cleaned
}

const updateFeedbackText = computed(() => {
  const ev = updateFeedback.value
  if (!ev || ev.status === 'idle') return ''
  switch (ev.status) {
    case 'checking':
      return t('settingsV2.system.updateStatusChecking')
    case 'not-available':
      return t('settingsV2.system.updateStatusUpToDate')
    case 'available':
      return t('settingsV2.system.updateStatusAvailable', { version: ev.version || '' })
    case 'downloading':
    case 'extracting': {
      const pct = typeof ev.progress === 'number' ? Math.round(ev.progress) : null
      return pct !== null
        ? t('settingsV2.system.updateStatusDownloadingPct', { version: ev.version || '', progress: pct })
        : t('settingsV2.system.updateStatusDownloading', { version: ev.version || '' })
    }
    case 'ready':
      return t('settingsV2.system.updateStatusReady', { version: ev.version || updaterInfo.value?.downloadedVersion || '' })
    case 'error':
      return t('updater.checkError', { message: compactUpdaterError(ev.message) })
    default:
      return ''
  }
})

const updateFeedbackTitle = computed(() => {
  const ev = updateFeedback.value
  if (ev?.status === 'error' && ev.message) return ev.message
  return updateFeedbackText.value
})

const updateFeedbackTone = computed<'info' | 'success' | 'warning' | 'error'>(() => {
  switch (updateFeedback.value?.status) {
    case 'not-available':
      return 'success'
    case 'error':
      return 'error'
    case 'available':
    case 'downloading':
    case 'extracting':
    case 'ready':
      return 'warning'
    default:
      return 'info'
  }
})

const updateFeedbackIcon = computed(() => {
  switch (updateFeedback.value?.status) {
    case 'not-available':
    case 'ready':
      return 'check-circle'
    case 'error':
      return 'alert-triangle'
    case 'available':
    case 'downloading':
    case 'extracting':
      return 'download'
    default:
      return 'refresh'
  }
})

function onAutoUpdateChange(val: boolean) {
  void settingsStore.update({ autoUpdate: val })
  void window.electronAPI.setAutoUpdate?.(val).catch(() => {})
}

async function checkNow() {
  checking.value = true
  updateFeedback.value = { status: 'checking', manual: true }
  try {
    await window.electronAPI.checkForUpdates()
    await refreshInfo()
    // Fallback for non-macOS / non-packaged environments where main process returns without emitting
    if (updateFeedback.value?.status === 'checking') {
      if (updaterInfo.value?.hasPendingUpdate) {
        updateFeedback.value = {
          status: 'ready',
          version: updaterInfo.value.downloadedVersion || undefined,
          manual: true
        }
      } else if (!updaterInfo.value?.busy) {
        updateFeedback.value = { status: 'not-available', manual: true }
      }
    }
  } catch (err) {
    updateFeedback.value = {
      status: 'error',
      message: err instanceof Error ? err.message : String(err),
      manual: true
    }
  } finally {
    checking.value = false
  }
}

function applyUpdate() {
  void window.electronAPI.applyUpdate().catch(() => {})
}

async function refreshInfo() {
  const [ver, hot, upd] = await Promise.allSettled([
    window.electronAPI.getVersion(),
    window.electronAPI.getHotRuntimeInfo?.(),
    window.electronAPI.getUpdaterInfo?.()
  ])
  if (ver.status === 'fulfilled' && ver.value) appVersion.value = ver.value
  if (hot.status === 'fulfilled' && hot.value) hotRuntime.value = hot.value
  if (upd.status === 'fulfilled' && upd.value) {
    updaterInfo.value = upd.value
    if (upd.value.busy && !updateFeedback.value) {
      updateFeedback.value = { status: 'checking' }
    }
  }
}

onMounted(() => {
  void refreshInfo()
  offUpdaterEvent =
    window.electronAPI.onUpdaterEvent?.((event) => {
      updateFeedback.value = event
      if (event.status === 'checking') {
        checking.value = true
      } else if (event.status === 'not-available' || event.status === 'error' || event.status === 'ready') {
        checking.value = false
        void refreshInfo()
      }
    }) ?? null
})

onUnmounted(() => {
  offUpdaterEvent?.()
  offUpdaterEvent = null
  flushProxyBypass()
})
</script>

<style scoped>
.sy-version {
  display: inline-flex;
  align-items: center;
  gap: 10px;
}

.sy-version-num {
  font-family: var(--font-mono);
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--text-primary);
}

.sy-hot-col {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 6px;
  max-width: 100%;
}

.sy-hot {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  justify-content: flex-end;
}

.sy-update-feedback {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: var(--text-2xs);
  line-height: 1.4;
  color: var(--text-secondary);
  text-align: right;
  max-width: 360px;
}

.sy-update-feedback.is-success {
  color: var(--text-success);
}

.sy-update-feedback.is-warning {
  color: var(--text-accent);
}

.sy-update-feedback.is-error {
  color: var(--text-danger);
}

.sy-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-color);
  background: var(--bg-secondary);
  color: var(--text-secondary);
  font-size: var(--text-xs);
  font-weight: 500;
}

.sy-btn:not(:disabled):hover {
  background: var(--bg-hover);
  color: var(--text-primary);
  border-radius: var(--radius-sm);
}

.sy-btn-primary {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--text-on-accent);
}

.sy-btn-primary:not(:disabled):hover {
  background: var(--accent);
  color: var(--text-on-accent);
  border-radius: var(--radius-sm);
  filter: brightness(1.08);
}

.sy-btn-danger {
  background: var(--text-danger);
  border-color: var(--text-danger);
  color: var(--text-on-accent);
}

.sy-btn-danger:not(:disabled):hover {
  background: var(--text-danger);
  color: var(--text-on-accent);
  border-radius: var(--radius-sm);
  filter: brightness(1.08);
}

.sy-input {
  width: 100%;
  padding: 6px 10px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-color);
  background: var(--bg-primary);
  color: var(--text-primary);
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  outline: none;
  transition: border-color var(--duration-fast);
}

.sy-input:focus {
  border-color: var(--accent);
}

.sy-input::placeholder {
  color: var(--text-faint);
}

.sy-confirm {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}

.sy-confirm-text {
  font-size: var(--text-xs);
  color: var(--text-warning);
}

.sy-hidden-input {
  display: none;
}

.sy-message {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 18px;
  font-size: var(--text-xs);
  color: var(--text-success);
  border-top: 1px solid var(--border-subtle);
}

.sy-message.is-error {
  color: var(--text-danger);
}
</style>
