<template>
  <SettingPage
    :title="t('settingsV2.nav.aiModels')"
    :subtitle="t('settingsV2.ai.models.subtitle')"
    :breadcrumbs="breadcrumbs"
    width="standard"
    :compact="compact"
    setting-id="ai.models"
  >
    <template #actions>
      <SettingStatusPill
        v-if="saved"
        status="online"
        :label="t('settingsV2.ai.common.saved')"
        size="sm"
      />
      <button
        class="ai-btn"
        type="button"
        :disabled="loading || saving"
        @click="reload"
      >
        {{ t('settingsV2.ai.common.reload') }}
      </button>
      <button
        class="ai-btn ai-btn-primary"
        type="button"
        :disabled="loading || saving || !snapshot"
        @click="save"
      >
        {{ saving ? t('settingsV2.ai.common.saving') : t('settingsV2.ai.common.save') }}
      </button>
    </template>

    <p v-if="loading && !snapshot" class="ai-hint">{{ t('settingsV2.ai.models.loading') }}</p>
    <div v-if="loadError" class="ai-error">{{ loadError }}</div>
    <div v-if="saveError" class="ai-error">{{ saveError }}</div>
    <div v-if="saved" class="ai-success">{{ t('settingsV2.ai.models.savedHint') }}</div>

    <template v-if="snapshot">
      <!-- 配置文件位置 / 环境变量覆盖 / 解析错误 ------------------------------ -->
      <SettingSection :title="t('settingsV2.ai.models.metaSection')">
        <SettingRow
          setting-id="ai.models.configPath"
          :label="t('settingsV2.ai.models.configPath')"
          :description="t('settingsV2.ai.models.configPathHint')"
          vertical
        >
          <div class="ai-inline">
            <code class="ai-path" :title="configPath">
              {{ configPath || t('settingsV2.ai.models.configPathUnknown') }}
            </code>
            <span class="ai-tag" :class="{ 'is-warning': !snapshot.exists }">
              {{ snapshot.exists ? t('settingsV2.ai.models.configExists') : t('settingsV2.ai.models.configMissing') }}
            </span>
          </div>
        </SettingRow>

        <SettingRow
          v-if="envOverrides.length > 0"
          :label="t('settingsV2.ai.models.envOverrides')"
          :description="t('settingsV2.ai.models.envOverridesHint')"
          vertical
        >
          <div class="ai-chips">
            <code v-for="name in envOverrides" :key="name" class="ai-tag is-warning">{{ name }}</code>
          </div>
        </SettingRow>

        <SettingRow
          v-if="configError"
          :label="t('settingsV2.ai.models.parseError')"
          vertical
        >
          <div class="ai-error">{{ configError }}</div>
        </SettingRow>
      </SettingSection>

      <!-- 接口与默认模型 -------------------------------------------------------- -->
      <SettingSection :title="t('settingsV2.ai.models.endpointSection')">
        <SettingRow
          setting-id="ai.models.apiBase"
          :label="t('settingsV2.ai.models.apiBase')"
          :description="t('settingsV2.ai.models.apiBaseHint')"
          vertical
        >
          <input
            ref="apiBaseInput"
            v-model="draft.apiBase"
            class="ai-input ai-mono"
            type="text"
            spellcheck="false"
            :placeholder="t('settingsV2.ai.models.apiBasePlaceholder')"
            @blur="onEndpointBlur"
          />
        </SettingRow>

        <SettingRow
          setting-id="ai.models.preset"
          :label="t('settingsV2.ai.models.preset')"
          :description="t('settingsV2.ai.models.presetHint')"
          vertical
        >
          <div class="ai-chips">
            <button
              v-for="preset in PROVIDER_PRESETS"
              :key="preset.id"
              type="button"
              class="ai-chip"
              :class="{ 'is-active': activePresetId === preset.id }"
              @click="applyPreset(preset)"
            >
              {{ t(preset.labelKey) }}
            </button>
            <button
              v-if="activePreset?.consoleUrl"
              type="button"
              class="ai-link"
              @click="openConsole(activePreset.consoleUrl)"
            >
              {{ t('settingsV2.ai.models.presetConsole') }}
            </button>
          </div>
          <p v-if="activePreset?.hintKey" class="ai-hint">{{ t(activePreset.hintKey) }}</p>
        </SettingRow>

        <SettingRow
          setting-id="ai.models.apiKey"
          :label="t('settingsV2.ai.models.apiKey')"
          :description="t('settingsV2.ai.models.apiKeyHint')"
          vertical
        >
          <SettingSecretInput
            v-model="draft.apiKey"
            :placeholder="activePreset?.keyPlaceholder ?? 'sk-...'"
            @blur="onEndpointBlur"
          />
        </SettingRow>

        <SettingRow
          setting-id="ai.models.defaultModel"
          :label="t('settingsV2.ai.models.defaultModel')"
          :description="t('settingsV2.ai.models.defaultModelHint')"
          hug
          :vertical="compact"
        >
          <select v-model="draft.model" class="ai-select">
            <option v-for="option in selectOptions" :key="option.id" :value="option.id">
              {{ option.label }}
            </option>
          </select>
        </SettingRow>
      </SettingSection>

      <!-- 模型列表（点条目就地展开编辑） ----------------------------------------- -->
      <SettingSection
        setting-id="ai.models.list"
        :title="t('settingsV2.ai.models.listSection')"
        :subtitle="t('settingsV2.ai.models.listHint')"
      >
        <template #actions>
          <button
            class="ai-btn ai-btn-sm"
            type="button"
            :disabled="fetchingModels || loading || saving || !draft.apiBase.trim()"
            :title="t('settingsV2.ai.models.fetchHint')"
            @click="fetchModels()"
          >
            {{ fetchingModels ? t('settingsV2.ai.models.fetching') : t('settingsV2.ai.models.fetch') }}
          </button>
          <button class="ai-btn ai-btn-sm" type="button" @click="addModel">
            {{ t('settingsV2.ai.models.add') }}
          </button>
        </template>

        <!-- 空列表态：给明确的新建 / 拉取 CTA，而不是一行灰字 -->
        <div v-if="draft.models.length === 0 && !loading" class="ai-empty-block">
          <p class="ai-empty-text">{{ t('settingsV2.ai.models.empty') }}</p>
          <div class="ai-empty-actions">
            <button class="ai-btn" type="button" @click="addModel">
              {{ t('settingsV2.ai.models.add') }}
            </button>
            <button
              class="ai-btn"
              type="button"
              :disabled="fetchingModels || loading || saving || !draft.apiBase.trim()"
              @click="fetchModels()"
            >
              {{ fetchingModels ? t('settingsV2.ai.models.fetching') : t('settingsV2.ai.models.fetch') }}
            </button>
          </div>
        </div>

        <div v-else class="ai-list">
          <SettingAccordionItem
            v-for="row in draft.models"
            :key="row.uid"
            :expanded="expandedUid === row.uid"
            :active="expandedUid === row.uid"
            @toggle="toggleRow(row)"
          >
            <template #summary>
              <span class="ai-list-main">
                <span class="ai-list-title">
                  {{ row.name.trim() || row.id.trim() || t('settingsV2.ai.models.untitled') }}
                </span>
                <span class="ai-list-sub">
                  {{ providerLabel(row) }} · {{ row.id.trim() || t('settingsV2.ai.models.idEmpty') }}
                </span>
              </span>
              <span class="ai-list-badges">
                <span v-if="isDefaultModel(row)" class="ai-badge is-accent">
                  {{ t('settingsV2.ai.models.badgeDefault') }}
                </span>
                <span v-if="row.supportsImages" class="ai-badge">
                  {{ t('settingsV2.ai.models.badgeImages') }}
                </span>
                <span v-if="row.apiBase.trim()" class="ai-badge">
                  {{ t('settingsV2.ai.models.badgeOverride') }}
                </span>
              </span>
            </template>

            <!-- 就地展开的模型参数（原右列全部字段，一个不少） -->
            <SettingRow
              setting-id="ai.models.modelId"
              :label="t('settingsV2.ai.models.id')"
              :description="t('settingsV2.ai.models.idHint')"
              vertical
            >
              <input
                v-model="row.id"
                class="ai-input ai-mono"
                type="text"
                spellcheck="false"
                :placeholder="t('settingsV2.ai.models.idPlaceholder')"
                @change="onModelIdChange(row)"
              />
            </SettingRow>

            <SettingRow
              setting-id="ai.models.modelName"
              :label="t('settingsV2.ai.models.name')"
              :description="t('settingsV2.ai.models.nameHint')"
              vertical
            >
              <input
                v-model="row.name"
                class="ai-input"
                type="text"
                :placeholder="t('settingsV2.ai.models.namePlaceholder')"
              />
            </SettingRow>

            <SettingRow
              setting-id="ai.models.reasoningEffort"
              :label="t('settingsV2.ai.models.reasoningEffort')"
              :description="t('settingsV2.ai.models.reasoningEffortHint')"
              hug
            >
              <SettingSegmented
                v-model="row.reasoningEffort"
                :options="reasoningOptions"
                :aria-label="t('settingsV2.ai.models.reasoningEffort')"
              />
            </SettingRow>

            <SettingRow
              setting-id="ai.models.contextWindow"
              :label="t('settingsV2.ai.models.contextWindow')"
              :description="t('settingsV2.ai.models.contextWindowHint')"
              hug
            >
              <input
                v-model="row.contextWindow"
                class="ai-input ai-num"
                type="number"
                min="1000"
                max="10000000"
                step="1000"
                @blur="clampRowField(row, 'contextWindow')"
              />
            </SettingRow>

            <SettingRow
              setting-id="ai.models.maxTokens"
              :label="t('settingsV2.ai.models.maxTokens')"
              :description="t('settingsV2.ai.models.maxTokensHint')"
              hug
            >
              <input
                v-model="row.maxTokens"
                class="ai-input ai-num"
                type="number"
                min="1"
                max="1000000"
                step="1"
                @blur="clampRowField(row, 'maxTokens')"
              />
            </SettingRow>

            <SettingRow
              setting-id="ai.models.supportsImages"
              :label="t('settingsV2.ai.models.supportsImages')"
              :description="t('settingsV2.ai.models.supportsImagesHint')"
              hug
            >
              <SettingSwitch v-model="row.supportsImages" :aria-label="t('settingsV2.ai.models.supportsImages')" />
            </SettingRow>

            <SettingRow
              setting-id="ai.models.overrideApiBase"
              :label="t('settingsV2.ai.models.overrideApiBase')"
              :description="t('settingsV2.ai.models.overrideHint')"
              vertical
            >
              <input
                v-model="row.apiBase"
                class="ai-input ai-mono"
                type="text"
                spellcheck="false"
                :placeholder="draft.apiBase || t('settingsV2.ai.models.overrideInherit')"
              />
            </SettingRow>

            <SettingRow
              setting-id="ai.models.overrideApiKey"
              :label="t('settingsV2.ai.models.overrideApiKey')"
              :description="t('settingsV2.ai.models.overrideHint')"
              vertical
            >
              <SettingSecretInput
                v-model="row.apiKey"
                :placeholder="t('settingsV2.ai.models.overrideInherit')"
              />
            </SettingRow>

            <SettingRow
              setting-id="ai.models.removeModel"
              :label="t('settingsV2.ai.models.removeModel')"
              :description="t('settingsV2.ai.models.keepOne')"
              hug
            >
              <button
                class="ai-btn ai-btn-sm ai-btn-danger"
                type="button"
                :disabled="draft.models.length <= 1"
                @click="removeModel(row)"
              >
                {{ t('common.remove') }}
              </button>
            </SettingRow>
          </SettingAccordionItem>
        </div>

        <div v-if="fetchMessage || fetchError" class="ai-list-foot">
          <span v-if="fetchMessage" class="ai-success">{{ fetchMessage }}</span>
          <span v-if="fetchError" class="ai-error-inline">{{ fetchError }}</span>
        </div>
      </SettingSection>

      <!-- 连接测试 ------------------------------------------------------------ -->
      <SettingSection
        :title="t('settingsV2.ai.models.testSection')"
        :subtitle="t('settingsV2.ai.models.testHint')"
      >
        <SettingRow
          setting-id="ai.models.test"
          :label="t('settingsV2.ai.models.testConnection')"
          :description="t('settingsV2.ai.models.testDesc')"
          hug
          :max-control-width="620"
        >
          <div class="ai-test">
            <SettingStatusPill
              v-if="testing"
              status="connecting"
              :label="t('settingsV2.ai.models.testing')"
              size="sm"
            />
            <template v-else-if="testResult">
              <SettingStatusPill
                :status="testResult.ok ? 'online' : 'error'"
                :label="testResult.ok ? t('settingsV2.ai.models.testOk') : t('settingsV2.ai.models.testFail')"
                size="sm"
              />
              <span v-if="typeof testResult.latencyMs === 'number'" class="ai-meta-text">
                {{ t('settingsV2.ai.models.testLatency', { ms: testResult.latencyMs }) }}
              </span>
              <span v-if="typeof testResult.status === 'number'" class="ai-meta-text">
                HTTP {{ testResult.status }}
              </span>
              <span v-if="testResult.error" class="ai-error-inline">{{ testResult.error }}</span>
            </template>
            <span v-else class="ai-hint">{{ t('settingsV2.ai.models.testNotRun') }}</span>
            <button
              class="ai-btn"
              type="button"
              :disabled="testing || !draft.apiBase.trim()"
              @click="testConnection"
            >
              {{ testing ? t('settingsV2.ai.models.testing') : t('settingsV2.ai.models.test') }}
            </button>
          </div>
        </SettingRow>
        <div v-if="testError" class="ai-error ai-row-error">{{ testError }}</div>
      </SettingSection>

      <!-- 运行行为 ------------------------------------------------------------ -->
      <SettingSection :title="t('settingsV2.ai.models.behaviourSection')">
        <SettingRow
          setting-id="ai.models.maxTurns"
          :label="t('settingsV2.ai.models.maxTurns')"
          :description="t('settingsV2.ai.models.maxTurnsHint')"
          :modified="draft.maxTurns !== defaults.maxTurns"
          resettable
          hug
          @reset="draft.maxTurns = defaults.maxTurns"
        >
          <input
            v-model.number="draft.maxTurns"
            class="ai-input ai-num"
            type="number"
            min="1"
            max="100"
            step="1"
            @blur="draft.maxTurns = clampMaxTurns(draft.maxTurns, defaults.maxTurns)"
          />
        </SettingRow>

        <SettingRow
          setting-id="ai.models.approvalMode"
          :label="t('settingsV2.ai.models.approvalMode')"
          :description="t('settingsV2.ai.models.approvalModeHint')"
          :modified="draft.approvalMode !== defaults.approvalMode"
          resettable
          hug
          @reset="draft.approvalMode = defaults.approvalMode"
        >
          <SettingSegmented
            v-model="draft.approvalMode"
            :options="approvalOptions"
            :aria-label="t('settingsV2.ai.models.approvalMode')"
          />
        </SettingRow>

        <SettingRow
          setting-id="ai.models.systemPrompt"
          :label="t('settingsV2.ai.models.systemPrompt')"
          :description="t('settingsV2.ai.models.systemPromptHint')"
          :modified="draft.systemPrompt !== defaults.systemPrompt"
          resettable
          vertical
          @reset="draft.systemPrompt = defaults.systemPrompt"
        >
          <textarea
            v-model="draft.systemPrompt"
            class="ai-input ai-textarea"
            rows="8"
            spellcheck="false"
          />
        </SettingRow>
      </SettingSection>

      <SettingDirtyBar
        :visible="dirty"
        :saving="saving"
        :message="t('settingsV2.ai.models.unsaved')"
        @save="save"
        @discard="discard"
      />
    </template>
  </SettingPage>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { DEFAULT_HARNESS_CONFIG } from '@shared/harness'
import type { HarnessConfig, HarnessConfigSnapshot, HarnessReasoningEffort } from '@shared/harness'
import type { HarnessEndpointTestResult } from '@shared/mcpProbe'
import type { HarnessModelFormat } from '@shared/harnessModels'
import { useUIStore } from '../../../stores/ui'
import {
  clampMaxTurns,
  clampModelNumber,
  draftSignature,
  mergeFetchedModels,
  modelSelectOptions,
  newModelRow,
  normalizeDraftNumbers,
  rowsLookPristine,
  rowsMatchLastFetch,
  toHarnessConfig,
  toHarnessDraft,
  type HarnessDraft,
  type ModelNumericKey,
  type ModelRowDraft
} from '../../../settings/harnessDraft'
import {
  PROVIDER_PRESETS,
  matchProviderPreset,
  type ProviderPreset
} from '../../../settings/providerPresets'
import SettingPage from '../ui/SettingPage.vue'
import SettingSection from '../ui/SettingSection.vue'
import SettingRow from '../ui/SettingRow.vue'
import SettingSwitch from '../ui/SettingSwitch.vue'
import SettingSegmented from '../ui/SettingSegmented.vue'
import SettingSecretInput from '../ui/SettingSecretInput.vue'
import SettingStatusPill from '../ui/SettingStatusPill.vue'
import SettingDirtyBar from '../ui/SettingDirtyBar.vue'
import SettingAccordionItem from '../ui/SettingAccordionItem.vue'
import Icon from '../../ui/Icon.vue'

/** 接口返回的「模型列表格式」→ i18n key（拉取成功提示里展示）。 */
const MODEL_FORMAT_LABEL_KEYS: Record<HarnessModelFormat, string> = {
  openai: 'settingsV2.ai.models.format.openai',
  anthropic: 'settingsV2.ai.models.format.anthropic',
  google: 'settingsV2.ai.models.format.google',
  ollama: 'settingsV2.ai.models.format.ollama',
  generic: 'settingsV2.ai.models.format.generic'
}

const { t } = useI18n()
const uiStore = useUIStore()

const compact = computed(() => uiStore.settingsLivePreview)
const breadcrumbs = computed(() => [
  { label: t('settingsV2.groups.aiEngine') },
  { label: t('settingsV2.nav.aiModels') }
])

const snapshot = ref<HarnessConfigSnapshot | null>(null)
const draft = ref<HarnessDraft>(toHarnessDraft(DEFAULT_HARNESS_CONFIG))
const selectedUid = ref('')
/**
 * 就地展开的模型行 uid（`''` = 全部收起）。
 *
 * 单列 + accordion 后右侧详情面板不存在了：点哪一条就在那一条**正下方**展开它的参数，
 * 同一时刻只展开一个。`selectedUid` 仍是保存 / 合并逻辑的唯一真源，展开态只影响渲染。
 */
const expandedUid = ref('')
const loading = ref(false)
const saving = ref(false)
const saved = ref(false)
const loadError = ref('')
const saveError = ref('')
const fetchingModels = ref(false)
const fetchMessage = ref('')
const fetchError = ref('')
const testing = ref(false)
const testResult = ref<HarnessEndpointTestResult | null>(null)
const testError = ref('')
const apiBaseInput = ref<HTMLInputElement | null>(null)

/** 上一次成功拉取时的 apiBase + apiKey，避免同一配置重复请求。 */
let lastFetchSignature = ''
/** 上一次拉取写入的模型 id，用于判断「列表是不是自动拉出来的」。 */
let lastFetchedIds: string[] = []
/**
 * 上一次载入 / 保存时的配置签名（脏检测基准）。
 *
 * 必须是 `ref`：`dirty` 是 computed，基准若是普通变量，computed 会把旧的 `true`
 * 缓存住，直到草稿再次变化才重算（同一模式在 MCP / Agents 页曾引起误报）。
 */
const savedSignature = ref(
  draftSignature(toHarnessDraft(DEFAULT_HARNESS_CONFIG), DEFAULT_HARNESS_CONFIG)
)

let savedTimer: ReturnType<typeof setTimeout> | null = null

const defaults = computed<HarnessConfig>(() => snapshot.value?.defaults ?? DEFAULT_HARNESS_CONFIG)
const configPath = computed(() => snapshot.value?.path ?? '')
const envOverrides = computed(() => snapshot.value?.envOverrides ?? [])
const configError = computed(() => snapshot.value?.error ?? '')

const dirty = computed(
  () =>
    Boolean(snapshot.value) &&
    draftSignature(draft.value, defaults.value) !== savedSignature.value
)

const selectOptions = computed(() => modelSelectOptions(draft.value.models, draft.value.model))

/** 详情/展开区对应的行；列表为空时为 undefined。 */
const detailRow = computed<ModelRowDraft | undefined>(() => {
  const rows = draft.value.models
  return rows.find((row) => row.uid === selectedUid.value) ?? rows[0]
})
/** 实际生效的行 uid（selectedUid 失效时回落到第一行）。 */
const detailUid = computed(() => detailRow.value?.uid ?? '')

/** 点条目：展开它并把它变成当前行；再点一次收起。 */
function toggleRow(row: ModelRowDraft): void {
  if (expandedUid.value === row.uid) {
    expandedUid.value = ''
    return
  }
  expandedUid.value = row.uid
  selectedUid.value = row.uid
}

/** 摘要行里的服务商：优先看该行的独立接口地址，回落全局地址。 */
function providerLabel(row: ModelRowDraft): string {
  const preset = matchProviderPreset(row.apiBase.trim() || draft.value.apiBase.trim())
  return preset ? t(preset.labelKey) : t('settingsV2.ai.presets.custom')
}

const activePreset = computed<ProviderPreset | undefined>(() =>
  matchProviderPreset(draft.value.apiBase)
)
const activePresetId = computed(() => activePreset.value?.id ?? '')

const reasoningOptions: Array<{ value: HarnessReasoningEffort; label: string }> = [
  { value: 'max', label: 'Max' },
  { value: 'high', label: 'High' }
]

const approvalOptions = computed(() => [
  { value: 'ask' as const, label: t('settingsV2.ai.models.approvalAsk') },
  { value: 'auto' as const, label: t('settingsV2.ai.models.approvalAuto') }
])

/* ------------------------------- helpers -------------------------------- */

function errorText(e: unknown): string {
  if (e instanceof Error) return e.message || e.name
  return typeof e === 'string' ? e : String(e)
}

function signatureOf(config: HarnessConfig): string {
  return draftSignature(toHarnessDraft(config), defaults.value)
}

function isDefaultModel(row: ModelRowDraft): boolean {
  const id = row.id.trim()
  return Boolean(id) && id === draft.value.model.trim()
}

function clampRowField(row: ModelRowDraft, key: ModelNumericKey): void {
  row[key] = String(clampModelNumber(key, row[key]))
}

function flashSaved(): void {
  saved.value = true
  if (savedTimer) clearTimeout(savedTimer)
  savedTimer = setTimeout(() => {
    saved.value = false
    savedTimer = null
  }, 4000)
}

/* ------------------------------- persistence ---------------------------- */

function applySnapshot(result: HarnessConfigSnapshot): void {
  snapshot.value = result
  draft.value = toHarnessDraft(result.config)
  selectedUid.value = draft.value.models[0]?.uid ?? ''
  expandedUid.value = selectedUid.value
  savedSignature.value = signatureOf(result.config)
  testResult.value = null
  testError.value = ''
  fetchMessage.value = ''
  fetchError.value = ''
}

async function load(): Promise<void> {
  loading.value = true
  loadError.value = ''
  saveError.value = ''
  saved.value = false
  if (savedTimer) {
    clearTimeout(savedTimer)
    savedTimer = null
  }
  try {
    const result = await window.electronAPI.acpGetHarnessConfig()
    applySnapshot(result)
    lastFetchSignature = ''
    lastFetchedIds = []
    // 深链高亮可能在数据到位前就发出去了（首次拉配置是异步的），这里补发一次。
    repulseIfHighlighted()
  } catch (e) {
    loadError.value = errorText(e)
  } finally {
    loading.value = false
  }
}

async function save(): Promise<void> {
  if (saving.value || !snapshot.value) return
  const currentIndex = Math.max(
    0,
    draft.value.models.findIndex((row) => row.uid === detailUid.value)
  )
  normalizeDraftNumbers(draft.value, defaults.value)
  const config = toHarnessConfig(draft.value, defaults.value)
  // 保存前把「默认模型」同步成实际要写盘的值，避免下拉与列表短暂不一致。
  draft.value.model = config.model
  saving.value = true
  saveError.value = ''
  saved.value = false
  try {
    const result = await window.electronAPI.acpSetHarnessConfig(config)
    snapshot.value = result
    const next = toHarnessDraft(result.config)
    const index = Math.min(currentIndex, Math.max(0, next.models.length - 1))
    draft.value = next
    selectedUid.value = next.models[index]?.uid ?? ''
    savedSignature.value = signatureOf(result.config)
    flashSaved()
  } catch (e) {
    saveError.value = errorText(e)
  } finally {
    saving.value = false
  }
}

async function reload(): Promise<void> {
  await load()
}

function discard(): void {
  if (!snapshot.value) return
  applySnapshot(snapshot.value)
}

/* ------------------------------- model list ----------------------------- */

function addModel(): void {
  const row = newModelRow()
  draft.value.models.push(row)
  selectedUid.value = row.uid
  // 新建后自动展开，光标能直接落到参数上（旧布局靠右侧详情面板实现同样效果）。
  expandedUid.value = row.uid
}

function removeModel(row: ModelRowDraft): void {
  if (draft.value.models.length <= 1) return
  const index = draft.value.models.findIndex((item) => item.uid === row.uid)
  if (index < 0) return
  draft.value.models.splice(index, 1)
  // 删掉的正好是默认模型时，回落到第一条（与旧实现一致）。
  const stillListed = draft.value.models.some(
    (item) => item.id.trim() === draft.value.model.trim()
  )
  if (!stillListed) draft.value.model = draft.value.models[0]?.id.trim() ?? ''
  selectedUid.value =
    draft.value.models[Math.min(index, draft.value.models.length - 1)]?.uid ?? ''
  // 删掉的正是展开项时，把展开态交给相邻条目（否则会整块收起，看不到参数）。
  if (!draft.value.models.some((item) => item.uid === expandedUid.value)) {
    expandedUid.value = selectedUid.value
  }
}

function onModelIdChange(row: ModelRowDraft): void {
  const next = row.id.trim()
  if (next && next !== row.previousId && draft.value.model === row.previousId) {
    draft.value.model = next
  }
  row.previousId = next
}

/* ------------------------- 从接口拉取模型列表 -------------------------- */

function currentModelSignature(): string {
  return `${draft.value.apiBase.trim()}\u0000${draft.value.apiKey.trim()}`
}

async function fetchModels(options: { auto?: boolean } = {}): Promise<void> {
  if (fetchingModels.value) return
  const apiBase = draft.value.apiBase.trim()
  if (!apiBase) {
    if (!options.auto) fetchError.value = t('settingsV2.ai.models.fetchNoBase')
    return
  }

  fetchingModels.value = true
  fetchError.value = ''
  fetchMessage.value = ''
  try {
    const result = await window.electronAPI.acpDiscoverHarnessModels({
      apiBase,
      apiKey: draft.value.apiKey.trim() || undefined
    })
    if (!result.ok || result.models.length === 0) {
      fetchError.value = t('settingsV2.ai.models.fetchFailed', {
        error: result.error || t('settingsV2.ai.models.fetchEmpty')
      })
      return
    }
    const merged = mergeFetchedModels({
      rows: draft.value.models,
      selectedUid: detailUid.value,
      model: draft.value.model,
      fetched: result.models,
      defaults: defaults.value,
      lastFetchedIds
    })
    draft.value.models = merged.rows
    draft.value.model = merged.model
    selectedUid.value = merged.selectedUid
    lastFetchedIds = merged.fetchedIds
    lastFetchSignature = currentModelSignature()
    const formatKey = MODEL_FORMAT_LABEL_KEYS[result.format ?? 'generic'] ?? MODEL_FORMAT_LABEL_KEYS.generic
    fetchMessage.value = t('settingsV2.ai.models.fetchSuccess', {
      count: result.models.length,
      format: t(formatKey)
    })
  } catch (e) {
    fetchError.value = t('settingsV2.ai.models.fetchFailed', { error: errorText(e) })
  } finally {
    fetchingModels.value = false
  }
}

/** 地址 / 密钥失焦时自动拉一次；用户手改过模型列表后不再自动覆盖。 */
function onEndpointBlur(): void {
  const apiBase = draft.value.apiBase.trim()
  if (!apiBase) return
  if (currentModelSignature() === lastFetchSignature) return
  if (
    !rowsLookPristine(draft.value.models, defaults.value) &&
    !rowsMatchLastFetch(draft.value.models, lastFetchedIds) &&
    draft.value.models.some((row) => row.id.trim())
  ) {
    return
  }
  void fetchModels({ auto: true })
}

/* ------------------------------- 预设 / 测试 ---------------------------- */

function applyPreset(preset: ProviderPreset): void {
  if (preset.custom) {
    apiBaseInput.value?.focus()
    return
  }
  if (draft.value.apiBase.trim() === preset.apiBase) return
  draft.value.apiBase = preset.apiBase
  testResult.value = null
  testError.value = ''
  void fetchModels({ auto: true })
}

function openConsole(url: string): void {
  void window.electronAPI.openExternal(url)
}

async function testConnection(): Promise<void> {
  if (testing.value) return
  const baseUrl = draft.value.apiBase.trim()
  if (!baseUrl) {
    testError.value = t('settingsV2.ai.models.fetchNoBase')
    return
  }
  testing.value = true
  testError.value = ''
  testResult.value = null
  try {
    const result = await window.electronAPI.acpTestHarnessEndpoint({
      baseUrl,
      apiKey: draft.value.apiKey.trim() || undefined
    })
    testResult.value = result
  } catch (e) {
    testError.value = errorText(e)
  } finally {
    testing.value = false
  }
}

onMounted(() => {
  void (async () => {
    await load()
    // 首次打开设置（模型列表还是默认值）时自动拉一次，省掉手动点按钮。
    if (snapshot.value && draft.value.apiBase.trim() && rowsLookPristine(draft.value.models, defaults.value)) {
      void fetchModels({ auto: true })
    }
  })()
})

/* ------------------------- 深链高亮（搜索面板跳转） ---------------------- */

/** 只存在于展开区里的错点：命中时先把对应行展开，否则 scrollIntoView 会落在空节点上。 */
const BODY_ANCHORS = new Set([
  'ai.models.modelId',
  'ai.models.modelName',
  'ai.models.reasoningEffort',
  'ai.models.contextWindow',
  'ai.models.maxTokens',
  'ai.models.supportsImages',
  'ai.models.overrideApiBase',
  'ai.models.overrideApiKey',
  'ai.models.removeModel'
])

// `flush: 'sync'` + `immediate`：必须早于 `useSettingHighlight` 的 scrollIntoView
// 把展开态切好；否则淡冲到收起条目的字段时，锚点元素根本不在 DOM 里。
watch(
  () => uiStore.settingsHighlightId,
  (id) => {
    if (!id || !BODY_ANCHORS.has(id)) return
    if (!expandedUid.value) expandedUid.value = detailUid.value
  },
  { flush: 'sync', immediate: true }
)

/** 数据（模型列表）到位后重新请求同一个 id，让高亮重新跑一次滚动 + 脉冲。 */
function repulseIfHighlighted(): void {
  const id = uiStore.settingsHighlightId
  if (!id || !id.startsWith('ai.models.')) return
  uiStore.setSettingsHighlight(id)
}

onBeforeUnmount(() => {
  if (savedTimer) {
    clearTimeout(savedTimer)
    savedTimer = null
  }
})
</script>

<style scoped>
.ai-inline {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex-wrap: wrap;
}

.ai-path {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  color: var(--text-secondary);
}

.ai-input,
.ai-select {
  width: 100%;
  min-width: 0;
  padding: 5px 9px;
  font-size: var(--text-sm);
  background: var(--bg-tertiary);
  border: 1px solid var(--border-color);
  color: var(--text-primary);
  border-radius: var(--radius-sm);
}

.ai-input:focus,
.ai-select:focus {
  border-color: var(--accent);
  box-shadow: 0 0 0 2px var(--accent-soft);
  outline: none;
}

.ai-select {
  min-width: min(220px, 100%);
  max-width: 100%;
}

.ai-mono {
  font-family: var(--font-mono);
}

.ai-num {
  /* 数字输入框固定一个可用宽度：靠 max-width 撑不住时会被 flex 压到 min-content（62px）。 */
  width: 120px;
  min-width: 120px;
  max-width: 180px;
  text-align: right;
}

.ai-textarea {
  resize: vertical;
  min-height: 120px;
  font-family: var(--font-mono);
  font-size: var(--text-sm);
  line-height: 1.5;
}

.ai-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
  padding: 4px 11px;
  border: 1px solid var(--border-color);
  border-radius: var(--radius-sm);
  background: var(--bg-tertiary);
  color: var(--text-primary);
  font-size: var(--text-xs);
  font-weight: 500;
  white-space: nowrap;
  transition: background var(--transition-fast) ease, border-color var(--transition-fast) ease;
}

.ai-btn:not(:disabled):hover {
  background: var(--bg-hover);
  border-color: var(--border-strong);
}

.ai-btn:disabled {
  opacity: 0.5;
  cursor: default;
}

.ai-btn-primary {
  background: var(--accent);
  border-color: transparent;
  color: var(--text-on-accent);
}

.ai-btn-primary:not(:disabled):hover {
  background: var(--accent);
  filter: brightness(1.08);
}

.ai-btn-sm {
  padding: 2px 8px;
  font-size: var(--text-2xs);
}

.ai-btn-danger {
  color: var(--text-danger);
}

.ai-btn-danger:not(:disabled):hover {
  background: var(--danger-soft);
}

.ai-chips {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.ai-chip {
  padding: 3px 9px;
  border: 1px solid var(--border-color);
  border-radius: var(--radius-pill);
  background: var(--bg-tertiary);
  color: var(--text-secondary);
  font-size: var(--text-xs);
  white-space: nowrap;
}

.ai-chip:hover {
  color: var(--text-primary);
  border-color: var(--border-strong);
}

.ai-chip.is-active {
  background: var(--accent-soft);
  border-color: transparent;
  color: var(--text-accent);
  font-weight: 600;
}

.ai-link {
  padding: 0;
  font-size: var(--text-xs);
  color: var(--text-accent);
  background: none;
}

.ai-link:hover {
  text-decoration: underline;
}

.ai-list {
  display: flex;
  flex-direction: column;
}

.ai-list-main {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
  flex: 1;
}

.ai-list-title {
  font-size: var(--text-sm);
  font-weight: 500;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ai-list-sub {
  font-family: var(--font-mono);
  font-size: var(--text-2xs);
  color: var(--text-faint);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ai-list-badges {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
  margin-left: auto;
}

.ai-badge {
  padding: 1px 6px;
  border-radius: var(--radius-pill);
  background: var(--bg-tertiary);
  color: var(--text-secondary);
  font-size: var(--text-3xs);
  font-weight: 600;
  white-space: nowrap;
}

.ai-badge.is-accent {
  background: var(--accent-soft);
  color: var(--text-accent);
}

.ai-tag {
  padding: 1px 6px;
  border-radius: var(--radius-xs);
  background: var(--bg-tertiary);
  color: var(--text-faint);
  font-size: var(--text-3xs);
  font-family: var(--font-mono);
}

.ai-tag.is-warning {
  background: var(--warning-soft);
  color: var(--text-warning);
}

.ai-list-foot {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 6px 14px 10px;
}

.ai-test {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  justify-content: flex-start;
}

.ai-meta-text {
  font-size: var(--text-xs);
  color: var(--text-secondary);
  font-family: var(--font-mono);
}

.ai-hint {
  font-size: var(--text-xs);
  line-height: 1.5;
  color: var(--text-faint);
}

/* 空列表态：给明确的新建 / 拉取 CTA，而不是一行居中灰字 */
.ai-empty-block {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  padding: 26px 16px;
  text-align: center;
}

.ai-empty-text {
  max-width: 380px;
  font-size: var(--text-xs);
  line-height: 1.6;
  color: var(--text-faint);
}

.ai-empty-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  justify-content: center;
}

.ai-error {
  padding: 5px 8px;
  font-size: var(--text-xs);
  color: var(--text-danger);
  background: var(--danger-soft);
  border-radius: var(--radius-sm);
  word-break: break-word;
  white-space: pre-wrap;
}

.ai-error-inline {
  font-size: var(--text-xs);
  color: var(--text-danger);
  word-break: break-word;
}

.ai-row-error {
  margin: 0 18px 12px;
}

.ai-success {
  font-size: var(--text-xs);
  color: var(--text-success);
}
</style>
