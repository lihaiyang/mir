<template>
  <SettingPage
    :title="t('settingsV2.nav.aiAgents')"
    :subtitle="t('settingsV2.ai.agents.subtitle')"
    :breadcrumbs="breadcrumbs"
    width="standard"
    :compact="compact"
    setting-id="ai.agents"
  >
    <template #actions>
      <SettingStatusPill
        v-if="saved"
        status="online"
        :label="t('settingsV2.ai.common.saved')"
        size="sm"
      />
      <button class="ag-btn" type="button" :disabled="refreshing" @click="refreshRuntime">
        {{ t('settingsV2.ai.agents.refresh') }}
      </button>
      <button class="ag-btn" type="button" :disabled="restoring" @click="restoreDefaults">
        {{ t('settingsV2.ai.agents.restoreDefaults') }}
      </button>
      <button class="ag-btn" type="button" @click="addAgent">
        {{ t('settingsV2.ai.agents.addAgent') }}
      </button>
      <button class="ag-btn ag-btn-primary" type="button" :disabled="saving" @click="saveAgents">
        {{ saving ? t('settingsV2.ai.common.saving') : t('settingsV2.ai.common.save') }}
      </button>
    </template>

    <div v-if="errorMsg" class="ag-error">{{ errorMsg }}</div>
    <div v-if="saved" class="ag-success">{{ savedHintText }}</div>

    <!-- 智能体（点条目就地展开编辑） -------------------------------------------- -->
    <SettingSection
      setting-id="ai.agents.list"
      :title="t('settingsV2.ai.agents.listSection')"
      :subtitle="t('settingsV2.ai.agents.listHint')"
    >
      <template #actions>
        <button class="ag-btn ag-btn-sm" type="button" @click="toggleRegistry">
          {{ showRegistry ? t('settingsV2.ai.agents.registryHide') : t('settingsV2.ai.agents.registryShow') }}
        </button>
      </template>

      <!-- 空列表态：给明确的新建 / 浏览注册表 CTA -->
      <div v-if="draft.agents.length === 0" class="ag-empty-block">
        <p class="ag-empty-text">{{ t('settingsV2.ai.agents.empty') }}</p>
        <div class="ag-empty-actions">
          <button class="ag-btn" type="button" @click="addAgent">
            {{ t('settingsV2.ai.agents.addAgent') }}
          </button>
          <button class="ag-btn" type="button" @click="toggleRegistry">
            {{ t('settingsV2.ai.agents.registryShow') }}
          </button>
        </div>
      </div>

      <div v-else class="ag-list">
        <SettingAccordionItem
          v-for="agent in draft.agents"
          :key="agent.draftKey"
          :expanded="expandedId === agent.draftKey"
          :active="expandedId === agent.draftKey"
          :muted="agent.enabled === false"
          @toggle="toggleAgentRow(agent)"
        >
          <template #summary>
            <span
              class="ag-dot"
              :class="`ag-dot--${agentStatusTone(runtimeStatus(agent.id))}`"
              :style="agentStatusColorVars(runtimeStatus(agent.id))"
              :title="statusLabel(runtimeStatus(agent.id))"
            />
            <span class="ag-list-main">
              <span class="ag-list-title-row">
                <span class="ag-list-title">{{ agent.name.trim() || agent.id }}</span>
                <span v-if="isBuiltin(agent)" class="ag-badge-builtin">
                  {{ t('settingsV2.ai.agents.builtinBadge') }}
                </span>
              </span>
              <span class="ag-list-sub">
                {{
                  isBuiltin(agent)
                    ? t('settingsV2.ai.agents.builtinSummarySub')
                    : agent.command.trim() || t('settingsV2.ai.agents.commandEmpty')
                }}
                · {{ statusLabel(runtimeStatus(agent.id)) }}
                · {{ t('settingsV2.ai.agents.sessionCount', { count: acpStore.sessionsForAgent(agent.id).length }) }}
              </span>
            </span>
            <span v-if="agent.enabled === false" class="ag-badge-muted">
              {{ t('settingsV2.ai.agents.summaryDisabled') }}
            </span>
            <SettingSwitch
              :model-value="agent.enabled !== false"
              :aria-label="t('settingsV2.ai.agents.enabled')"
              @click.stop
              @update:model-value="(value) => toggleAgent(agent, value)"
            />
          </template>

          <!-- 就地展开：内置智能体隐藏内部启动细节，外部智能体提供完整编辑与命令探测 -->
          <SettingRow
            setting-id="ai.agents.runtime"
            :label="t('settingsV2.ai.agents.runtime')"
            :description="t('settingsV2.ai.agents.runtimeHint')"
            hug
          >
            <div class="ag-runtime">
              <span
                class="ag-dot"
                :class="`ag-dot--${agentStatusTone(runtimeStatus(agent.id))}`"
                :style="agentStatusColorVars(runtimeStatus(agent.id))"
              />
              <span class="ag-runtime-text">{{ statusLabel(runtimeStatus(agent.id)) }}</span>
              <span v-if="runtimePid(agent.id)" class="ag-meta">pid {{ runtimePid(agent.id) }}</span>
              <span class="ag-meta">
                {{ t('settingsV2.ai.agents.sessionCount', { count: acpStore.sessionsForAgent(agent.id).length }) }}
              </span>
            </div>
          </SettingRow>

          <SettingRow
            v-if="!isBuiltin(agent)"
            setting-id="ai.agents.id"
            :label="t('settingsV2.ai.agents.id')"
            :description="agent.isNew ? t('settingsV2.ai.agents.idHint') : t('settingsV2.ai.agents.idReadonlyHint')"
            vertical
            :max-control-width="420"
          >
            <input
              v-model="agent.id"
              class="ag-input ag-mono"
              type="text"
              spellcheck="false"
              :readonly="!agent.isNew"
              :disabled="!agent.isNew"
              :placeholder="t('settingsV2.ai.agents.idPlaceholder')"
            />
          </SettingRow>

          <SettingRow
            setting-id="ai.agents.name"
            :label="t('settingsV2.ai.agents.name')"
            :description="t('settingsV2.ai.agents.nameHint')"
            vertical
            :max-control-width="420"
          >
            <input v-model="agent.name" class="ag-input" type="text" :placeholder="agent.id" />
          </SettingRow>

          <SettingRow
            setting-id="ai.agents.enabled"
            :label="t('settingsV2.ai.agents.enabled')"
            :description="t('settingsV2.ai.agents.enabledHint')"
            hug
          >
            <SettingSwitch
              :model-value="agent.enabled !== false"
              :aria-label="t('settingsV2.ai.agents.enabled')"
              @update:model-value="(value) => toggleAgent(agent, value)"
            />
          </SettingRow>

          <!-- 内置 mir-harness：隐藏 {{EXEC_PATH}}/{{APP_PATH}}/ELECTRON_RUN_AS_NODE=1 等内部实现，提供快捷跳转模型配置 -->
          <SettingRow
            v-if="isBuiltin(agent)"
            setting-id="ai.agents.builtinCore"
            :label="t('settingsV2.ai.agents.builtinCoreNotice')"
            :description="t('settingsV2.ai.agents.builtinCoreHint')"
            hug
          >
            <button class="ag-btn ag-btn-sm" type="button" @click="goToModels">
              {{ t('settingsV2.ai.agents.configureModels') }}
            </button>
          </SettingRow>

          <template v-else>
            <SettingRow
              setting-id="ai.agents.command"
              :label="t('settingsV2.ai.agents.command')"
              :description="t('settingsV2.ai.agents.commandHint')"
              vertical
            >
              <div class="ag-cmd-row">
                <input
                  v-model="agent.command"
                  class="ag-input ag-mono"
                  type="text"
                  spellcheck="false"
                  placeholder="npx"
                />
                <button
                  class="ag-btn ag-btn-sm"
                  type="button"
                  :disabled="probingKey === agent.draftKey"
                  @click="probeAgent(agent)"
                >
                  {{
                    probingKey === agent.draftKey
                      ? t('settingsV2.ai.agents.testingCommand')
                      : t('settingsV2.ai.agents.testCommand')
                  }}
                </button>
              </div>
              <div
                v-if="probeResults[agent.draftKey]"
                class="ag-probe-result"
                :class="probeResults[agent.draftKey].ok ? 'ag-probe-result--ok' : 'ag-probe-result--fail'"
              >
                {{
                  probeResults[agent.draftKey].ok
                    ? t('settingsV2.ai.agents.probeOk', { path: probeResults[agent.draftKey].resolvedPath || agent.command.trim() })
                    : t('settingsV2.ai.agents.probeFail', { message: probeResults[agent.draftKey].message || '' })
                }}
              </div>
            </SettingRow>

            <SettingRow
              setting-id="ai.agents.args"
              :label="t('settingsV2.ai.agents.args')"
              :description="t('settingsV2.ai.agents.argsHint')"
              vertical
            >
              <textarea
                v-model="agent.argsText"
                class="ag-input ag-textarea"
                rows="3"
                spellcheck="false"
                placeholder="--yes&#10;@zed-industries/claude-code-acp"
              />
            </SettingRow>

            <SettingRow
              setting-id="ai.agents.env"
              :label="t('settingsV2.ai.agents.env')"
              :description="t('settingsV2.ai.agents.envHint')"
              vertical
            >
              <textarea
                v-model="agent.envText"
                class="ag-input ag-textarea"
                rows="3"
                spellcheck="false"
                placeholder="KEY=VALUE"
              />
            </SettingRow>
          </template>

          <SettingRow
            setting-id="ai.agents.description"
            :label="t('settingsV2.ai.agents.description')"
            :description="t('settingsV2.ai.agents.descriptionHint')"
            vertical
          >
            <input v-model="agent.description" class="ag-input" type="text" />
          </SettingRow>

          <SettingRow
            v-if="!isBuiltin(agent)"
            setting-id="ai.agents.remove"
            :label="t('settingsV2.ai.agents.remove')"
            :description="t('settingsV2.ai.agents.removeHint')"
            hug
          >
            <button
              class="ag-btn ag-btn-sm"
              :class="pendingRemoveId === agent.draftKey ? 'ag-btn-danger-solid' : 'ag-btn-danger'"
              type="button"
              @click="removeAgent(agent)"
            >
              {{ pendingRemoveId === agent.draftKey ? t('settingsV2.ai.agents.removeConfirm') : t('common.remove') }}
            </button>
          </SettingRow>
        </SettingAccordionItem>
      </div>

      <!-- 内联注册表 -->
      <div v-if="showRegistry" class="ag-registry">
        <div class="ag-registry-head">
          <input
            v-model="registryQuery"
            class="ag-input"
            type="text"
            :placeholder="t('settingsV2.ai.agents.registrySearch')"
          />
        </div>
        <div v-if="registryLoading" class="ag-hint">{{ t('settingsV2.ai.agents.registryLoading') }}</div>
        <div v-else-if="registryError" class="ag-error">{{ registryError }}</div>
        <div v-else-if="filteredRegistry.length === 0" class="ag-hint">
          {{ t('settingsV2.ai.agents.registryEmpty') }}
        </div>
        <div v-else class="ag-registry-list">
          <div v-for="item in filteredRegistry" :key="item.id" class="ag-registry-row">
            <span class="ag-registry-name" :title="item.description || item.name">{{ item.name }}</span>
            <span v-if="item.installed" class="ag-badge">{{ t('settingsV2.ai.agents.registryInstalled') }}</span>
            <span v-if="item.unavailableReason" class="ag-registry-unavailable">{{ item.unavailableReason }}</span>
            <button
              class="ag-btn ag-btn-sm"
              type="button"
              :disabled="Boolean(item.unavailableReason) || isRegistryAgentAdded(item)"
              @click="addFromRegistry(item)"
            >
              {{ isRegistryAgentAdded(item) ? t('settingsV2.ai.agents.registryAdded') : t('settingsV2.ai.agents.registryAdd') }}
            </button>
          </div>
        </div>
      </div>
    </SettingSection>

    <!-- 全局权限与行为（v0.3.64 的 ACP「General」子页，改动即时生效） -->
    <SettingSection
      setting-id="ai.agents.general"
      :title="t('settingsV2.ai.agents.generalSection')"
      :subtitle="t('settingsV2.ai.agents.generalHint')"
    >
      <SettingRow
        setting-id="ai.agents.permissionMode"
        :label="t('settingsV2.ai.agents.permissionMode')"
        :description="t('settingsV2.ai.agents.permissionModeHint')"
        vertical
        :max-control-width="520"
      >
        <SettingSegmented
          :model-value="general.autoApprovePermissions"
          :options="permissionOptions"
          :aria-label="t('settingsV2.ai.agents.permissionMode')"
          @update:model-value="setPermissionMode"
        />
      </SettingRow>

      <SettingRow
        setting-id="ai.agents.restrictFs"
        :label="t('settingsV2.ai.agents.restrictFs')"
        :description="t('settingsV2.ai.agents.restrictFsHint')"
      >
        <SettingSwitch
          :model-value="general.restrictFsToWorkspace"
          :aria-label="t('settingsV2.ai.agents.restrictFs')"
          @update:model-value="(value) => setGeneral({ restrictFsToWorkspace: value })"
        />
      </SettingRow>

      <SettingRow
        setting-id="ai.agents.autoOpenModified"
        :label="t('settingsV2.ai.agents.autoOpenModified')"
        :description="t('settingsV2.ai.agents.autoOpenModifiedHint')"
      >
        <SettingSwitch
          :model-value="general.autoOpenModifiedFiles"
          :aria-label="t('settingsV2.ai.agents.autoOpenModified')"
          @update:model-value="(value) => setGeneral({ autoOpenModifiedFiles: value })"
        />
      </SettingRow>

      <SettingRow
        setting-id="ai.agents.smoothStreaming"
        :label="t('settingsV2.ai.agents.smoothStreaming')"
        :description="t('settingsV2.ai.agents.smoothStreamingHint')"
      >
        <SettingSwitch
          :model-value="general.smoothStreaming"
          :aria-label="t('settingsV2.ai.agents.smoothStreaming')"
          @update:model-value="(value) => setGeneral({ smoothStreaming: value })"
        />
      </SettingRow>

      <SettingRow
        setting-id="ai.agents.logTraffic"
        :label="t('settingsV2.ai.agents.logTraffic')"
        :description="t('settingsV2.ai.agents.logTrafficHint')"
      >
        <SettingSwitch
          :model-value="general.logTraffic"
          :aria-label="t('settingsV2.ai.agents.logTraffic')"
          @update:model-value="(value) => setGeneral({ logTraffic: value })"
        />
      </SettingRow>

      <SettingRow
        setting-id="ai.agents.defaultCwd"
        :label="t('settingsV2.ai.agents.defaultCwd')"
        :description="t('settingsV2.ai.agents.defaultCwdHint')"
        vertical
      >
        <div class="ag-cwd">
          <input
            v-model="general.defaultWorkingDirectory"
            class="ag-input ag-mono"
            type="text"
            spellcheck="false"
            :placeholder="t('settingsV2.ai.agents.defaultCwdHint')"
            @blur="saveGeneral"
            @keydown.enter="saveGeneral"
          />
          <button class="ag-btn ag-btn-sm" type="button" @click="browseWorkingDirectory">
            {{ t('settingsV2.ai.agents.browse') }}
          </button>
        </div>
      </SettingRow>
    </SettingSection>

    <SettingDirtyBar
      :visible="dirty"
      :saving="saving"
      :message="t('settingsV2.ai.agents.unsaved')"
      @save="saveAgents"
      @discard="discard"
    />
  </SettingPage>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type {
  AcpAgentConfig,
  AcpAgentStatus,
  AcpAutoApprove,
  AcpRegistryAgent,
  AgentProbeResult
} from '@shared/acp'
import { agentStatusColorVars, agentStatusTone } from '@shared/statusColors'
import { useUIStore } from '../../../stores/ui'
import { useAcpStore } from '../../../stores/acp'
import SettingPage from '../ui/SettingPage.vue'
import SettingSection from '../ui/SettingSection.vue'
import SettingRow from '../ui/SettingRow.vue'
import SettingSwitch from '../ui/SettingSwitch.vue'
import SettingSegmented from '../ui/SettingSegmented.vue'
import SettingStatusPill from '../ui/SettingStatusPill.vue'
import SettingDirtyBar from '../ui/SettingDirtyBar.vue'
import SettingAccordionItem from '../ui/SettingAccordionItem.vue'

/** 草稿行：持久化配置 + textarea 友好的文本形态 + 稳定列表 key。 */
interface AgentDraft extends AcpAgentConfig {
  draftKey: string
  isNew?: boolean
  argsText: string
  envText: string
}

const STATUS_KEY: Record<AcpAgentStatus, string> = {
  idle: 'settingsV2.ai.agents.status.idle',
  starting: 'settingsV2.ai.agents.status.starting',
  ready: 'settingsV2.ai.agents.status.ready',
  error: 'settingsV2.ai.agents.status.error',
  closed: 'settingsV2.ai.agents.status.closed'
}

const { t } = useI18n()
const uiStore = useUIStore()
const acpStore = useAcpStore()

const compact = computed(() => uiStore.settingsLivePreview)
const breadcrumbs = computed(() => [
  { label: t('settingsV2.groups.aiEngine') },
  { label: t('settingsV2.nav.aiAgents') }
])

const saving = ref(false)
const saved = ref(false)
const savedHintText = ref('')
const errorMsg = ref('')
const refreshing = ref(false)
const restoring = ref(false)
const activeId = ref('')
/**
 * 就地展开的 agent draftKey：`null` = 还没初始化，`''` = 用户主动全部收起。
 */
const expandedId = ref<string | null>(null)
const pendingRemoveId = ref<string | null>(null)
const probingKey = ref<string | null>(null)
const probeResults = ref<Record<string, AgentProbeResult>>({})

const showRegistry = ref(false)
const registryQuery = ref('')
const registryLoading = ref(false)
const registryLoaded = ref(false)
const registryError = ref('')

let savedTimer: ReturnType<typeof setTimeout> | null = null
let removeTimer: ReturnType<typeof setTimeout> | null = null
let draftSeq = 0
/**
 * 上一次 seed / 保存时的 agents 签名，用于判断草稿有没有本地改动。
 */
const seedSignature = ref('')

const VALID_ID_RE = /^[a-z0-9][a-z0-9_-]*$/

function isBuiltin(agent: { id: string; builtin?: boolean }): boolean {
  return agent.builtin === true || agent.id === 'mir-harness'
}

function goToModels(): void {
  uiStore.setSettingsRoute('ai.models')
}

/* ------------------------------- 转换层 -------------------------------- */

function argsFromText(text: string): string[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
}

function envFromText(text: string): Record<string, string> | undefined {
  const env: Record<string, string> = {}
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const index = line.indexOf('=')
    if (index <= 0) continue
    const key = line.slice(0, index).trim()
    if (key) env[key] = line.slice(index + 1).trim()
  }
  return Object.keys(env).length > 0 ? env : undefined
}

function toDraft(agents: AcpAgentConfig[]): AgentDraft[] {
  return agents.map((agent) => ({
    ...agent,
    draftKey: agent.id,
    isNew: false,
    args: [...(agent.args ?? [])],
    env: { ...(agent.env ?? {}) },
    argsText: (agent.args ?? []).join('\n'),
    envText: Object.entries(agent.env ?? {})
      .map(([key, value]) => `${key}=${value}`)
      .join('\n')
  }))
}

function normalizeAgent(agent: AgentDraft): AcpAgentConfig {
  const id = agent.id.trim()
  const command = agent.command.trim()
  const description = agent.description?.trim()
  const config: AcpAgentConfig = {
    id,
    name: agent.name.trim() || command || id,
    command,
    enabled: agent.enabled !== false
  }
  if (isBuiltin(agent)) {
    config.builtin = true
  }
  const args = argsFromText(agent.argsText)
  if (args.length > 0) config.args = args
  const env = envFromText(agent.envText)
  if (env) config.env = env
  if (description) config.description = description
  return config
}

function toConfig(agents: AgentDraft[]): AcpAgentConfig[] {
  return agents.map(normalizeAgent)
}

function validateAgents(agents: AgentDraft[]): string | null {
  const seen = new Set<string>()
  for (const agent of agents) {
    const id = agent.id.trim()
    const label = agent.name.trim() || id || 'agent'
    if (!id || !VALID_ID_RE.test(id)) {
      return t('settingsV2.ai.agents.idInvalidError', { name: label })
    }
    if (seen.has(id)) {
      return t('settingsV2.ai.agents.idDuplicateError', { id })
    }
    seen.add(id)
    if (!isBuiltin(agent) && !agent.command.trim()) {
      return t('settingsV2.ai.agents.commandRequiredError', { name: label })
    }
  }
  return null
}

function agentSignature(agents: AcpAgentConfig[]): string {
  return agents
    .map((agent) =>
      [
        agent.id,
        agent.name,
        agent.command,
        (agent.args ?? []).join('\u0000'),
        JSON.stringify(agent.env ?? {}),
        agent.description ?? '',
        agent.enabled !== false ? '1' : '0'
      ].join('\u0001')
    )
    .join('\u0002')
}

interface GeneralDraft {
  autoApprovePermissions: AcpAutoApprove
  restrictFsToWorkspace: boolean
  autoOpenModifiedFiles: boolean
  smoothStreaming: boolean
  logTraffic: boolean
  defaultWorkingDirectory: string
}

/** ACP「General」子页的全局设置（改动即时生效，不走草稿保存）。 */
function seedGeneral(config: typeof acpStore.config): GeneralDraft {
  return {
    autoApprovePermissions: config.autoApprovePermissions,
    restrictFsToWorkspace: config.restrictFsToWorkspace === true,
    autoOpenModifiedFiles: config.autoOpenModifiedFiles !== false,
    smoothStreaming: config.smoothStreaming,
    logTraffic: config.logTraffic,
    defaultWorkingDirectory: config.defaultWorkingDirectory ?? ''
  }
}

const general = ref<GeneralDraft>(seedGeneral(acpStore.config))

const permissionOptions = computed(() => [
  { value: 'ask' as AcpAutoApprove, label: t('settingsV2.ai.agents.permissionAsk') },
  { value: 'safe' as AcpAutoApprove, label: t('settingsV2.ai.agents.permissionSafe') },
  { value: 'allowAll' as AcpAutoApprove, label: t('settingsV2.ai.agents.permissionAllowAll') }
])

/** 无改动时短路（旧实现 saveGeneral 的 unchanged 判断）。 */
async function saveGeneral(): Promise<void> {
  const current = acpStore.config
  const next = general.value
  const unchanged =
    current.autoApprovePermissions === next.autoApprovePermissions &&
    current.logTraffic === next.logTraffic &&
    current.smoothStreaming === next.smoothStreaming &&
    (current.autoOpenModifiedFiles !== false) === next.autoOpenModifiedFiles &&
    (current.restrictFsToWorkspace === true) === next.restrictFsToWorkspace &&
    (current.defaultWorkingDirectory ?? '') === next.defaultWorkingDirectory.trim()
  if (unchanged) return
  saving.value = true
  errorMsg.value = ''
  try {
    await acpStore.saveConfig({
      autoApprovePermissions: next.autoApprovePermissions,
      logTraffic: next.logTraffic,
      smoothStreaming: next.smoothStreaming,
      autoOpenModifiedFiles: next.autoOpenModifiedFiles,
      restrictFsToWorkspace: next.restrictFsToWorkspace,
      defaultWorkingDirectory: next.defaultWorkingDirectory.trim()
    })
  } catch (e) {
    errorMsg.value = errorText(e)
  } finally {
    saving.value = false
  }
}

function setGeneral(patch: Partial<GeneralDraft>): void {
  general.value = { ...general.value, ...patch }
  void saveGeneral()
}

function setPermissionMode(value: AcpAutoApprove): void {
  general.value = { ...general.value, autoApprovePermissions: value }
  void saveGeneral()
}

async function browseWorkingDirectory(): Promise<void> {
  try {
    const directory = await window.electronAPI.openFolder()
    if (!directory) return
    general.value = { ...general.value, defaultWorkingDirectory: directory }
    await saveGeneral()
  } catch (e) {
    errorMsg.value = errorText(e)
  }
}

const draft = ref<{ agents: AgentDraft[] }>({ agents: [] })

function seed(): void {
  draft.value = { agents: toDraft(acpStore.config.agents) }
  seedSignature.value = agentSignature(toConfig(draft.value.agents))
  if (!draft.value.agents.some((agent) => agent.draftKey === activeId.value)) {
    activeId.value = draft.value.agents[0]?.draftKey ?? ''
  }
  // 首次初始化时默认展开当前项；展开项被删掉时回落到当前项；用户主动收起（''）不覆盖。
  const expanded = expandedId.value
  if (
    expanded === null ||
    (expanded !== '' && !draft.value.agents.some((agent) => agent.draftKey === expanded))
  ) {
    expandedId.value = activeId.value
  }
}

/** 点条目：展开并设为当前项；再点一次收起（同一时刻只展开一个）。 */
function toggleAgentRow(agent: AgentDraft): void {
  if (expandedId.value === agent.draftKey) {
    expandedId.value = ''
    return
  }
  expandedId.value = agent.draftKey
  activeId.value = agent.draftKey
  pendingRemoveId.value = null
}

seed()

const dirty = computed(
  () => agentSignature(toConfig(draft.value.agents)) !== seedSignature.value
)

/* ------------------------------- helpers -------------------------------- */

function errorText(e: unknown): string {
  if (e instanceof Error) return e.message || e.name
  return typeof e === 'string' ? e : String(e)
}

function flashSaved(message?: string): void {
  savedHintText.value = message ?? t('settingsV2.ai.agents.savedHint')
  saved.value = true
  if (savedTimer) clearTimeout(savedTimer)
  savedTimer = setTimeout(() => {
    saved.value = false
    savedTimer = null
  }, 2000)
}

function statusLabel(status: AcpAgentStatus): string {
  return t(STATUS_KEY[status])
}

function runtimeStatus(agentId: string): AcpAgentStatus {
  return acpStore.runtimeFor(agentId)?.status ?? 'idle'
}

function runtimePid(agentId: string): number | undefined {
  return acpStore.runtimeFor(agentId)?.pid
}

/* ------------------------------- persistence ---------------------------- */

async function persist(patch: Partial<{ agents: AcpAgentConfig[] }>, flash: boolean): Promise<void> {
  saving.value = true
  errorMsg.value = ''
  try {
    await acpStore.saveConfig(patch)
    if (patch.agents) seedSignature.value = agentSignature(acpStore.config.agents)
    if (flash) flashSaved()
  } catch (e) {
    errorMsg.value = errorText(e)
  } finally {
    saving.value = false
  }
}

async function saveAgents(): Promise<void> {
  const validationError = validateAgents(draft.value.agents)
  if (validationError) {
    errorMsg.value = validationError
    return
  }
  await persist({ agents: toConfig(draft.value.agents) }, true)
  if (!errorMsg.value) {
    // 同步 isNew 标记与 draftKey
    seed()
  }
}

function discard(): void {
  errorMsg.value = ''
  seed()
}

/* ------------------------------- agent CRUD ----------------------------- */

function uniqueAgentId(base: string): string {
  const used = new Set([
    ...draft.value.agents.map((agent) => agent.id),
    ...acpStore.config.agents.map((agent) => agent.id)
  ])
  let id = base
  let suffix = 2
  while (used.has(id)) {
    id = `${base}-${suffix}`
    suffix += 1
  }
  return id
}

function slugify(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return slug || 'agent'
}

function nextCustomAgentId(): string {
  const used = new Set([
    ...draft.value.agents.map((agent) => agent.id),
    ...acpStore.config.agents.map((agent) => agent.id)
  ])
  let n = 1
  while (used.has(`custom-agent-${n}`)) {
    n += 1
  }
  return `custom-agent-${n}`
}

function addAgent(): void {
  const id = nextCustomAgentId()
  const draftKey = `draft-${++draftSeq}`
  draft.value.agents.push({
    draftKey,
    isNew: true,
    id,
    name: '',
    command: '',
    args: [],
    argsText: '',
    envText: '',
    enabled: true
  })
  activeId.value = draftKey
  expandedId.value = draftKey
  pendingRemoveId.value = null
}

/**
 * 解耦「立即操作」与「表单草稿」：
 * 切换启用开关时，仅对持久化配置中对应 id 的项做 enabled patch，
 * 不提交其他条目的未保存草稿。
 */
async function toggleAgent(agent: AgentDraft | undefined, value: boolean): Promise<void> {
  if (!agent) return
  const hadDirtyBefore = dirty.value
  agent.enabled = value
  const persisted = acpStore.config.agents
  const existsInPersisted = persisted.some((a) => a.id === agent.id && !agent.isNew)
  if (!existsInPersisted) {
    // 尚未保存的新建草稿：仅更新草稿态，不触发静默落盘
    return
  }
  const patchedAgents = persisted.map((a) => (a.id === agent.id ? { ...a, enabled: value } : a))
  saving.value = true
  errorMsg.value = ''
  try {
    await acpStore.saveConfig({ agents: patchedAgents })
    if (!hadDirtyBefore) {
      seedSignature.value = agentSignature(acpStore.config.agents)
    }
    flashSaved()
  } catch (e) {
    errorMsg.value = errorText(e)
  } finally {
    saving.value = false
  }
}

/**
 * 解耦「立即操作」与「表单草稿」：
 * 删除条目时，若是未保存的新草稿直接从草稿移除；
 * 若已落盘，仅从持久化配置中删除该目标项，不顺带提交其他条目的未保存草稿。
 */
async function removeAgent(agent: AgentDraft): Promise<void> {
  if (isBuiltin(agent)) return
  if (pendingRemoveId.value !== agent.draftKey) {
    pendingRemoveId.value = agent.draftKey
    if (removeTimer) clearTimeout(removeTimer)
    removeTimer = setTimeout(() => {
      pendingRemoveId.value = null
    }, 3000)
    return
  }
  pendingRemoveId.value = null
  if (removeTimer) {
    clearTimeout(removeTimer)
    removeTimer = null
  }
  const hadDirtyBefore = dirty.value
  const index = draft.value.agents.findIndex((item) => item.draftKey === agent.draftKey)
  draft.value.agents = draft.value.agents.filter((item) => item.draftKey !== agent.draftKey)
  const next = draft.value.agents[Math.min(Math.max(index, 0), Math.max(0, draft.value.agents.length - 1))]
  activeId.value = next?.draftKey ?? ''
  expandedId.value = activeId.value

  if (agent.isNew) {
    return
  }

  const persisted = acpStore.config.agents
  const filteredPersisted = persisted.filter((item) => item.id !== agent.id)
  if (filteredPersisted.length === persisted.length) {
    return
  }

  saving.value = true
  errorMsg.value = ''
  try {
    await acpStore.saveConfig({ agents: filteredPersisted })
    if (!hadDirtyBefore) {
      seedSignature.value = agentSignature(acpStore.config.agents)
    }
    flashSaved()
  } catch (e) {
    errorMsg.value = errorText(e)
  } finally {
    saving.value = false
  }
}

async function probeAgent(agent: AgentDraft): Promise<void> {
  const command = agent.command.trim()
  if (!command) {
    probeResults.value = {
      ...probeResults.value,
      [agent.draftKey]: { ok: false, message: t('settingsV2.ai.agents.commandEmpty') }
    }
    return
  }
  probingKey.value = agent.draftKey
  try {
    const res = await window.electronAPI.acpProbeAgent({
      command,
      args: argsFromText(agent.argsText),
      env: envFromText(agent.envText)
    })
    probeResults.value = { ...probeResults.value, [agent.draftKey]: res }
  } catch (e) {
    probeResults.value = {
      ...probeResults.value,
      [agent.draftKey]: { ok: false, message: errorText(e) }
    }
  } finally {
    if (probingKey.value === agent.draftKey) probingKey.value = null
  }
}

async function restoreDefaults(): Promise<void> {
  restoring.value = true
  errorMsg.value = ''
  try {
    const beforeIds = new Set(draft.value.agents.map((a) => a.id))
    await acpStore.restoreDefaultAgents()
    const restored = acpStore.config.agents.filter((a) => !beforeIds.has(a.id))
    if (restored.length > 0) {
      draft.value.agents.push(...toDraft(restored))
    }
    if (!dirty.value) {
      seedSignature.value = agentSignature(acpStore.config.agents)
    }
    flashSaved(t('settingsV2.ai.agents.restoredHint'))
  } catch (e) {
    errorMsg.value = errorText(e)
  } finally {
    restoring.value = false
  }
}

/* ------------------------------- registry ------------------------------- */

function registryCommand(agent: AcpRegistryAgent): { command: string; args: string[] } {
  return { command: agent.command ?? 'npx', args: agent.args ?? [] }
}

function isRegistryAgentAdded(agent: AcpRegistryAgent): boolean {
  const { command, args } = registryCommand(agent)
  return draft.value.agents.some((configured) => {
    if (configured.name === agent.name) return true
    return (
      configured.command === command &&
      JSON.stringify(argsFromText(configured.argsText)) === JSON.stringify(args)
    )
  })
}

const filteredRegistry = computed<AcpRegistryAgent[]>(() => {
  const query = registryQuery.value.trim().toLowerCase()
  const rank = (agent: AcpRegistryAgent): number =>
    agent.installed ? 0 : !agent.unavailableReason ? 1 : 2
  const all = [...acpStore.registry].sort((a, b) => {
    const diff = rank(a) - rank(b)
    return diff !== 0 ? diff : a.name.localeCompare(b.name)
  })
  if (!query) return all
  return all.filter((agent) => {
    const haystack = `${agent.name} ${agent.id} ${agent.description ?? ''}`.toLowerCase()
    return haystack.includes(query)
  })
})

async function toggleRegistry(): Promise<void> {
  showRegistry.value = !showRegistry.value
  if (!showRegistry.value || registryLoaded.value) return
  registryLoading.value = true
  registryError.value = ''
  try {
    await acpStore.fetchRegistry()
    registryLoaded.value = true
  } catch (e) {
    registryError.value = errorText(e)
  } finally {
    registryLoading.value = false
  }
}

function addFromRegistry(agent: AcpRegistryAgent): void {
  if (agent.unavailableReason || isRegistryAgentAdded(agent)) return
  const { command, args } = registryCommand(agent)
  const id = uniqueAgentId(slugify(agent.id || agent.name))
  const draftKey = `draft-${++draftSeq}`
  draft.value.agents.push({
    draftKey,
    isNew: true,
    id,
    name: agent.name,
    command,
    description: agent.description,
    args: [...args],
    argsText: args.join('\n'),
    env: {},
    envText: '',
    enabled: true
  })
  activeId.value = draftKey
  expandedId.value = draftKey
}

/* ------------------------- 深链高亮（搜索面板跳转） ---------------------- */

/** 只存在于展开区里的锚点：命中时先展开当前条目。 */
const BODY_ANCHORS = new Set([
  'ai.agents.runtime',
  'ai.agents.id',
  'ai.agents.name',
  'ai.agents.enabled',
  'ai.agents.builtinCore',
  'ai.agents.command',
  'ai.agents.args',
  'ai.agents.env',
  'ai.agents.description',
  'ai.agents.remove'
])

// `flush: 'sync'` + `immediate`：必须早于 `useSettingHighlight` 的 scrollIntoView。
watch(
  () => uiStore.settingsHighlightId,
  (id) => {
    if (!id || !BODY_ANCHORS.has(id)) return
    if (!expandedId.value) expandedId.value = activeId.value || (draft.value.agents[0]?.draftKey ?? '')
  },
  { flush: 'sync', immediate: true }
)

/* ------------------------------- runtime -------------------------------- */

async function refreshRuntime(): Promise<void> {
  refreshing.value = true
  errorMsg.value = ''
  try {
    await Promise.all([acpStore.refreshAgents(), acpStore.refreshHistory()])
  } catch (e) {
    errorMsg.value = errorText(e)
  } finally {
    refreshing.value = false
  }
}

watch(
  () => acpStore.config,
  (config) => {
    // 全局设置跟随 store（即时生效项，没有草稿态）。
    general.value = seedGeneral(config)
    // 草稿没有本地改动时才跟随 store 重新 seed（与旧实现一致）。
    if (agentSignature(toConfig(draft.value.agents)) === seedSignature.value) seed()
  },
  { deep: true }
)

onBeforeUnmount(() => {
  if (savedTimer) {
    clearTimeout(savedTimer)
    savedTimer = null
  }
  if (removeTimer) {
    clearTimeout(removeTimer)
    removeTimer = null
  }
})
</script>

<style scoped>
.ag-input {
  width: 100%;
  min-width: 0;
  padding: 5px 9px;
  font-size: var(--text-sm);
  background: var(--bg-tertiary);
  border: 1px solid var(--border-color);
  color: var(--text-primary);
  border-radius: var(--radius-sm);
}

.ag-input:focus {
  border-color: var(--accent);
  box-shadow: 0 0 0 2px var(--accent-soft);
  outline: none;
}

.ag-mono {
  font-family: var(--font-mono);
}

.ag-textarea {
  resize: vertical;
  min-height: 64px;
  font-family: var(--font-mono);
  font-size: var(--text-sm);
  line-height: 1.5;
}

.ag-btn {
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

.ag-btn:not(:disabled):hover {
  background: var(--bg-hover);
  border-color: var(--border-strong);
}

.ag-btn:disabled {
  opacity: 0.5;
  cursor: default;
}

.ag-btn-primary {
  background: var(--accent);
  border-color: transparent;
  color: var(--text-on-accent);
}

.ag-btn-primary:not(:disabled):hover {
  background: var(--accent);
  filter: brightness(1.08);
}

.ag-btn-sm {
  padding: 2px 8px;
  font-size: var(--text-2xs);
}

.ag-btn-danger {
  color: var(--text-danger);
}

.ag-btn-danger:not(:disabled):hover {
  background: var(--danger-soft);
}

.ag-btn-danger-solid {
  background: var(--danger-soft);
  border-color: transparent;
  color: var(--text-danger);
}

.ag-list {
  display: flex;
  flex-direction: column;
}

.ag-list-main {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
  flex: 1;
}

.ag-list-title-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.ag-list-title {
  font-size: var(--text-sm);
  font-weight: 500;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ag-badge-builtin {
  flex-shrink: 0;
  padding: 1px 6px;
  border-radius: var(--radius-pill);
  background: var(--accent-soft);
  color: var(--accent);
  font-size: var(--text-3xs);
  font-weight: 600;
}

.ag-cmd-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.ag-probe-result {
  margin-top: 6px;
  font-size: var(--text-xs);
  font-family: var(--font-mono);
  word-break: break-all;
}

.ag-probe-result--ok {
  color: var(--text-success);
}

.ag-probe-result--fail {
  color: var(--text-danger);
}

.ag-list-sub {
  font-size: var(--text-2xs);
  color: var(--text-faint);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ag-dot {
  width: 7px;
  height: 7px;
  border-radius: var(--radius-pill);
  flex-shrink: 0;
  background: var(--status-color, var(--text-faint));
}

.ag-dot--inactive {
  opacity: 0.6;
}

.ag-dot--active {
  animation: ag-pulse 1s ease-in-out infinite;
}

@keyframes ag-pulse {
  0%,
  100% {
    opacity: 0.3;
    transform: scale(0.85);
  }
  50% {
    opacity: 1;
    transform: scale(1);
  }
}

.ag-cwd {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.ag-runtime {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.ag-runtime-text {
  font-size: var(--text-xs);
  color: var(--text-secondary);
}

.ag-meta {
  font-family: var(--font-mono);
  font-size: var(--text-2xs);
  color: var(--text-faint);
}

.ag-registry {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 14px 12px;
  border-top: 1px solid var(--border-subtle);
}

.ag-registry-head {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.ag-registry-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  max-height: 220px;
  overflow-y: auto;
}

.ag-registry-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  padding: 3px 4px;
  border-radius: var(--radius-sm);
}

.ag-registry-row:hover {
  background: var(--bg-hover);
}

.ag-registry-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--text-sm);
  color: var(--text-primary);
}

.ag-registry-unavailable {
  flex-shrink: 0;
  max-width: 40%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--text-2xs);
  color: var(--text-warning);
}

.ag-badge {
  flex-shrink: 0;
  padding: 1px 6px;
  border-radius: var(--radius-pill);
  background: var(--success-soft);
  color: var(--text-success);
  font-size: var(--text-3xs);
  font-weight: 600;
}

.ag-hint {
  font-size: var(--text-xs);
  line-height: 1.5;
  color: var(--text-faint);
}

/* 空列表态：给明确的新建 / 浏览注册表 CTA，而不是一行居中灰字 */
.ag-empty-block {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  padding: 26px 16px;
  text-align: center;
}

.ag-empty-text {
  max-width: 380px;
  font-size: var(--text-xs);
  line-height: 1.6;
  color: var(--text-faint);
}

.ag-empty-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  justify-content: center;
}

/* 摘要行的「已停用」轻量标签 */
.ag-badge-muted {
  flex-shrink: 0;
  padding: 1px 6px;
  border-radius: var(--radius-pill);
  background: var(--bg-tertiary);
  color: var(--text-faint);
  font-size: var(--text-3xs);
  font-weight: 600;
}

.ag-error {
  padding: 5px 8px;
  font-size: var(--text-xs);
  color: var(--text-danger);
  background: var(--danger-soft);
  border-radius: var(--radius-sm);
  word-break: break-word;
  white-space: pre-wrap;
}

.ag-success {
  font-size: var(--text-xs);
  color: var(--text-success);
}
</style>
