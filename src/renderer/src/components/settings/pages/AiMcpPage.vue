<template>
  <SettingPage
    :title="t('settingsV2.nav.aiMcp')"
    :subtitle="t('settingsV2.ai.mcp.subtitle')"
    :breadcrumbs="breadcrumbs"
    width="standard"
    :compact="compact"
    setting-id="ai.mcp"
  >
    <template #actions>
      <SettingStatusPill
        v-if="saved"
        status="online"
        :label="t('settingsV2.ai.common.saved')"
        size="sm"
      />
      <button class="ai-btn" type="button" @click="addServer">
        {{ t('settingsV2.ai.mcp.add') }}
      </button>
      <button class="ai-btn ai-btn-primary" type="button" :disabled="saving" @click="saveMcpServers">
        {{ saving ? t('settingsV2.ai.common.saving') : t('settingsV2.ai.common.save') }}
      </button>
    </template>

    <div v-if="errorMsg" class="ai-error">{{ errorMsg }}</div>
    <div v-if="saved" class="ai-success">{{ t('settingsV2.ai.mcp.savedHint') }}</div>
    <div v-else-if="upToDate" class="ai-success">{{ t('settingsV2.ai.common.upToDate') }}</div>
    <div v-if="importNotice" class="ai-error" :class="{ 'is-warning': importNoticeWarning }">
      {{ importNotice }}
    </div>

    <!-- MCP 服务（点条目就地展开编辑） ------------------------------------------ -->
    <SettingSection
      setting-id="ai.mcp.list"
      :title="t('settingsV2.ai.mcp.listSection')"
      :subtitle="t('settingsV2.ai.mcp.listHint')"
    >
      <template #actions>
        <span class="ai-meta-text">
          {{ t('settingsV2.ai.mcp.countLabel', { count: draft.mcpServers.length }) }}
        </span>
      </template>

      <!-- 空列表态：给明确的新建 / 粘贴导入 CTA -->
      <div v-if="draft.mcpServers.length === 0" class="ai-empty-block">
        <p class="ai-empty-text">{{ t('settingsV2.ai.mcp.empty') }}</p>
        <div class="ai-empty-actions">
          <button class="ai-btn" type="button" @click="addServer">
            {{ t('settingsV2.ai.mcp.add') }}
          </button>
          <button class="ai-btn" type="button" @click="openImport">
            {{ t('settingsV2.ai.mcp.importOpen') }}
          </button>
        </div>
      </div>

      <div v-else class="ai-list">
        <SettingAccordionItem
          v-for="server in draft.mcpServers"
          :key="server.id"
          :expanded="expandedId === server.id"
          :active="expandedId === server.id"
          :muted="server.enabled === false"
          @toggle="toggleServerRow(server)"
        >
          <template #summary>
            <span class="ai-list-main">
              <span class="ai-list-title">{{ server.name.trim() || server.id }}</span>
              <span class="ai-list-sub">
                {{ transportLabel(server) }} ·
                {{ server.command.trim() || t('settingsV2.ai.mcp.commandEmpty') }}
              </span>
            </span>
            <span v-if="server.enabled === false" class="ai-badge-muted">
              {{ t('settingsV2.ai.mcp.summaryDisabled') }}
            </span>
            <SettingStatusPill
              v-if="probeOf(server.id).status === 'probing'"
              status="connecting"
              :label="t('settingsV2.ai.mcp.statusRunning')"
              size="sm"
            />
            <SettingStatusPill
              v-else-if="probeOf(server.id).status === 'ok'"
              status="online"
              :label="t('settingsV2.ai.mcp.probeOk', { count: probeOf(server.id).result?.toolCount ?? 0 })"
              size="sm"
            />
            <SettingStatusPill
              v-else-if="probeOf(server.id).status === 'error'"
              status="error"
              :label="t('settingsV2.ai.mcp.statusError')"
              size="sm"
            />
            <SettingSwitch
              :model-value="server.enabled !== false"
              :aria-label="t('settingsV2.ai.mcp.enabled')"
              @click.stop
              @update:model-value="(value) => toggleServer(server, value)"
            />
          </template>

          <!-- 就地展开：原右列全部字段，一个不少 -->
          <SettingRow
            setting-id="ai.mcp.name"
            :label="t('settingsV2.ai.mcp.name')"
            :description="t('settingsV2.ai.mcp.nameHint')"
            vertical
            :max-control-width="420"
          >
            <input
              v-model="server.name"
              class="ai-input"
              type="text"
              :placeholder="t('settingsV2.ai.mcp.namePlaceholder')"
            />
          </SettingRow>

          <SettingRow
            setting-id="ai.mcp.enabled"
            :label="t('settingsV2.ai.mcp.enabled')"
            :description="t('settingsV2.ai.mcp.enabledHint')"
            hug
          >
            <SettingSwitch
              :model-value="server.enabled !== false"
              :aria-label="t('settingsV2.ai.mcp.enabled')"
              @update:model-value="(value) => toggleServer(server, value)"
            />
          </SettingRow>

          <SettingRow
            setting-id="ai.mcp.command"
            :label="t('settingsV2.ai.mcp.command')"
            :description="t('settingsV2.ai.mcp.commandHint')"
            vertical
          >
            <input
              v-model="server.command"
              class="ai-input ai-mono"
              type="text"
              spellcheck="false"
              placeholder="npx"
            />
          </SettingRow>

          <SettingRow
            setting-id="ai.mcp.args"
            :label="t('settingsV2.ai.mcp.args')"
            :description="t('settingsV2.ai.mcp.argsHint')"
            vertical
          >
            <textarea
              v-model="server.argsText"
              class="ai-input ai-textarea ai-textarea-sm"
              rows="3"
              spellcheck="false"
              placeholder="-y&#10;@modelcontextprotocol/server-filesystem"
            />
          </SettingRow>

          <SettingRow
            setting-id="ai.mcp.env"
            :label="t('settingsV2.ai.mcp.env')"
            :description="t('settingsV2.ai.mcp.envHint')"
            vertical
          >
            <textarea
              v-model="server.envText"
              class="ai-input ai-textarea ai-textarea-sm"
              rows="3"
              spellcheck="false"
              placeholder="KEY=VALUE"
            />
          </SettingRow>

          <SettingRow
            setting-id="ai.mcp.cwd"
            :label="t('settingsV2.ai.mcp.cwd')"
            :description="t('settingsV2.ai.mcp.cwdHint')"
            hug
          >
            <code class="ai-path">{{ t('settingsV2.ai.mcp.cwdValue') }}</code>
          </SettingRow>

          <SettingRow
            setting-id="ai.mcp.probe"
            :label="t('settingsV2.ai.mcp.probe')"
            :description="t('settingsV2.ai.mcp.probeHint')"
            vertical
          >
            <div class="ai-probe">
              <div class="ai-probe-head">
                <SettingStatusPill
                  v-if="probeOf(server.id).status === 'probing'"
                  status="connecting"
                  :label="t('settingsV2.ai.mcp.statusRunning')"
                  size="sm"
                />
                <SettingStatusPill
                  v-else-if="probeOf(server.id).status === 'ok'"
                  status="online"
                  :label="t('settingsV2.ai.mcp.probeOk', { count: probeOf(server.id).result?.toolCount ?? 0 })"
                  size="sm"
                />
                <SettingStatusPill
                  v-else-if="probeOf(server.id).status === 'error'"
                  status="error"
                  :label="t('settingsV2.ai.mcp.statusError')"
                  size="sm"
                />
                <SettingStatusPill
                  v-else
                  status="idle"
                  :label="t('settingsV2.ai.mcp.statusUnknown')"
                  size="sm"
                />
                <span v-if="probeDurationOf(server.id) !== undefined" class="ai-meta-text">
                  {{ t('settingsV2.ai.mcp.probeDuration', { ms: probeDurationOf(server.id) }) }}
                </span>
                <button
                  class="ai-btn ai-btn-sm"
                  type="button"
                  :disabled="probeOf(server.id).status === 'probing' || !server.command.trim()"
                  @click="probe(server)"
                >
                  {{ probeOf(server.id).status === 'probing' ? t('settingsV2.ai.mcp.probing') : t('settingsV2.ai.mcp.probeRun') }}
                </button>
              </div>

              <div v-if="probeErrorOf(server.id)" class="ai-error">
                {{ t('settingsV2.ai.mcp.probeFailed', { error: probeErrorOf(server.id) }) }}
              </div>

              <div v-if="toolsOf(server.id).length > 0" class="ai-tools">
                <span class="ai-hint">
                  {{ t('settingsV2.ai.mcp.probeTools', { count: toolsOf(server.id).length }) }}
                </span>
                <div class="ai-chips">
                  <code v-for="name in toolsOf(server.id)" :key="name" class="ai-tag">{{ name }}</code>
                </div>
                <span v-if="toolTotalOf(server.id) > toolsOf(server.id).length" class="ai-hint">
                  {{ t('settingsV2.ai.mcp.probeToolsTruncated', { count: toolsOf(server.id).length }) }}
                </span>
              </div>
            </div>
          </SettingRow>

          <SettingRow
            setting-id="ai.mcp.removeServer"
            :label="t('settingsV2.ai.mcp.removeServer')"
            :description="t('settingsV2.ai.mcp.removeHint')"
            hug
          >
            <button
              class="ai-btn ai-btn-sm"
              :class="pendingRemoveId === server.id ? 'ai-btn-danger-solid' : 'ai-btn-danger'"
              type="button"
              @click="removeServer(server)"
            >
              {{ pendingRemoveId === server.id ? t('settingsV2.ai.mcp.removeConfirm') : t('common.remove') }}
            </button>
          </SettingRow>
        </SettingAccordionItem>
      </div>

      <SettingRow
        setting-id="ai.mcp.import"
        :label="t('settingsV2.ai.mcp.import')"
        :description="t('settingsV2.ai.mcp.importHint')"
        hug
      >
        <button class="ai-btn ai-btn-sm" type="button" @click="openImport">
          {{ t('settingsV2.ai.mcp.importOpen') }}
        </button>
      </SettingRow>
    </SettingSection>

    <SettingDirtyBar
      :visible="dirty"
      :saving="saving"
      :message="t('settingsV2.ai.mcp.unsaved')"
      @save="saveMcpServers"
      @discard="discard"
    />

    <!-- 粘贴 mcpServers JSON 导入 ---------------------------------------------- -->
    <div v-if="importOpen" class="ai-modal-backdrop" @click.self="closeImport">
      <div class="ai-modal" role="dialog" aria-modal="true" :aria-label="t('settingsV2.ai.mcp.importTitle')">
        <header class="ai-modal-head">
          <h3 class="ai-modal-title">{{ t('settingsV2.ai.mcp.importTitle') }}</h3>
          <button class="ai-modal-close" type="button" :aria-label="t('common.close')" @click="closeImport">
            <Icon name="x" :size="13" />
          </button>
        </header>
        <p class="ai-hint">{{ t('settingsV2.ai.mcp.importHint') }}</p>
        <textarea
          v-model="importText"
          class="ai-input ai-textarea ai-import-text"
          rows="10"
          spellcheck="false"
          :placeholder="importPlaceholder"
        />
        <div v-if="importError" class="ai-error">{{ importError }}</div>
        <footer class="ai-modal-foot">
          <button class="ai-btn" type="button" @click="closeImport">
            {{ t('settingsV2.ai.mcp.importCancel') }}
          </button>
          <button
            class="ai-btn ai-btn-primary"
            type="button"
            :disabled="!importText.trim()"
            @click="runImport"
          >
            {{ t('settingsV2.ai.mcp.importConfirm') }}
          </button>
        </footer>
      </div>
    </div>
  </SettingPage>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { AcpMcpServerConfig } from '@shared/acp'
import type { McpServerProbeResult } from '@shared/mcpProbe'
import { useUIStore } from '../../../stores/ui'
import { useAcpStore } from '../../../stores/acp'
import SettingPage from '../ui/SettingPage.vue'
import SettingSection from '../ui/SettingSection.vue'
import SettingRow from '../ui/SettingRow.vue'
import SettingSwitch from '../ui/SettingSwitch.vue'
import SettingStatusPill from '../ui/SettingStatusPill.vue'
import SettingDirtyBar from '../ui/SettingDirtyBar.vue'
import SettingAccordionItem from '../ui/SettingAccordionItem.vue'
import Icon from '../../ui/Icon.vue'

/** 草稿行：持久化配置 + textarea 友好的文本形态。 */
interface McpServerDraft extends AcpMcpServerConfig {
  argsText: string
  envText: string
}

interface ProbeState {
  status: 'idle' | 'probing' | 'ok' | 'error'
  result?: McpServerProbeResult
}

const { t } = useI18n()
const uiStore = useUIStore()
const acpStore = useAcpStore()

const compact = computed(() => uiStore.settingsLivePreview)
const breadcrumbs = computed(() => [
  { label: t('settingsV2.groups.aiEngine') },
  { label: t('settingsV2.nav.aiMcp') }
])

const saving = ref(false)
const saved = ref(false)
const errorMsg = ref('')
const activeId = ref('')
/**
 * 就地展开的服务 id：`null` = 还没初始化，`''` = 用户主动全部收起。
 *
 * 单列 + accordion 后右侧详情面板不存在了，点哪一条就在它正下方展开编辑区，
 * 同一时刻只展开一个；`activeId` 仍是当前条目的真源（探测 / 导入后自动跟随）。
 */
const expandedId = ref<string | null>(null)
const pendingRemoveId = ref<string | null>(null)
const probes = ref<Record<string, ProbeState>>({})

const importOpen = ref(false)
const importText = ref('')
const importError = ref('')
const importNotice = ref('')
const importNoticeWarning = ref(false)

let savedTimer: ReturnType<typeof setTimeout> | null = null
let removeTimer: ReturnType<typeof setTimeout> | null = null
let upToDateTimer: ReturnType<typeof setTimeout> | null = null
/**
 * 上一次落盘的配置签名（脏检测 / 保存短路基准）。
 *
 * 必须是 `ref`：`dirty` 是 computed，基准若是普通变量，computed 会在
 * `savedSignature` 刷新前把 true 缓存住，「勾选即保存 / 删除即保存」之后就再也算不回 false。
 */
const savedSignature = ref('')
/** 无改动点「保存」时的轻量反馈（避免静默无响应）。 */
const upToDate = ref(false)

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

function toDraft(servers: AcpMcpServerConfig[]): McpServerDraft[] {
  return servers.map((server) => ({
    ...server,
    args: [...(server.args ?? [])],
    env: { ...(server.env ?? {}) },
    argsText: (server.args ?? []).join('\n'),
    envText: Object.entries(server.env ?? {})
      .map(([key, value]) => `${key}=${value}`)
      .join('\n')
  }))
}

function normalizeServer(server: McpServerDraft): AcpMcpServerConfig {
  const command = server.command.trim() || 'npx'
  const config: AcpMcpServerConfig = {
    id: server.id,
    name: server.name.trim() || command || server.id,
    command,
    enabled: server.enabled !== false
  }
  const args = argsFromText(server.argsText)
  if (args.length > 0) config.args = args
  const env = envFromText(server.envText)
  if (env) config.env = env
  return config
}

function toConfig(servers: McpServerDraft[]): AcpMcpServerConfig[] {
  return servers.map(normalizeServer)
}

function signatureOf(servers: AcpMcpServerConfig[]): string {
  return JSON.stringify(servers)
}

const draft = ref<{ mcpServers: McpServerDraft[] }>({ mcpServers: [] })
savedSignature.value = signatureOf(toConfig(draft.value.mcpServers))

const dirty = computed(
  () => signatureOf(toConfig(draft.value.mcpServers)) !== savedSignature.value
)

/** 当前条目 id（摘要 / 探测都按 id 取，避免依赖「右侧详情」的选中态）。 */
const activeServerId = computed(() => {
  const servers = draft.value.mcpServers
  return servers.some((server) => server.id === activeId.value)
    ? activeId.value
    : (servers[0]?.id ?? '')
})

/** 展开区里按 id 取探测结果（同时展开多条时互不干扰）。 */
function toolsOf(id: string): string[] {
  return probeOf(id).result?.tools ?? []
}

function toolTotalOf(id: string): number {
  return probeOf(id).result?.toolCount ?? 0
}

function probeDurationOf(id: string): number | undefined {
  return probeOf(id).result?.durationMs
}

function probeErrorOf(id: string): string | undefined {
  return probeOf(id).result?.error
}

/** 摘要行的传输类型：当前配置模型只支持 stdio（远程 url / sse 在导入时被跳过）。 */
function transportLabel(server: McpServerDraft): string {
  return server.command.trim() ? 'stdio' : t('settingsV2.ai.mcp.commandEmpty')
}

/** 点条目：展开并设为当前项；再点一次收起（同一时刻只展开一个）。 */
function toggleServerRow(server: McpServerDraft): void {
  if (expandedId.value === server.id) {
    expandedId.value = ''
    return
  }
  expandedId.value = server.id
  activeId.value = server.id
  pendingRemoveId.value = null
}

const importPlaceholder = computed(() =>
  [
    '{',
    '  "mcpServers": {',
    '    "filesystem": {',
    '      "command": "npx",',
    '      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"]',
    '    }',
    '  }',
    '}'
  ].join('\n')
)

/* ------------------------------- helpers -------------------------------- */

function errorText(e: unknown): string {
  if (e instanceof Error) return e.message || e.name
  return typeof e === 'string' ? e : String(e)
}

function probeOf(id: string): ProbeState {
  return probes.value[id] ?? { status: 'idle' }
}

function flashSaved(): void {
  saved.value = true
  upToDate.value = false
  if (savedTimer) clearTimeout(savedTimer)
  savedTimer = setTimeout(() => {
    saved.value = false
    savedTimer = null
  }, 3000)
}

/** 无改动点「保存」时的轻量反馈。 */
function flashUpToDate(): void {
  upToDate.value = true
  if (upToDateTimer) clearTimeout(upToDateTimer)
  upToDateTimer = setTimeout(() => {
    upToDate.value = false
    upToDateTimer = null
  }, 2000)
}

/** 配置变了才写盘（保存短路：无改动时不发 IPC、不闪「已保存」）。 */
function seedFromConfig(): void {
  const servers = acpStore.config.mcpServers ?? []
  draft.value = { mcpServers: toDraft(servers) }
  savedSignature.value = signatureOf(toConfig(draft.value.mcpServers))
  if (!draft.value.mcpServers.some((server) => server.id === activeId.value)) {
    activeId.value = draft.value.mcpServers[0]?.id ?? ''
  }
  // 首次初始化时默认展开当前项；展开项被删掉时回落到当前项；用户主动收起（''）不覆盖。
  const expanded = expandedId.value
  if (
    expanded === null ||
    (expanded !== '' && !draft.value.mcpServers.some((server) => server.id === expanded))
  ) {
    expandedId.value = activeId.value
  }
}

async function persist(flash: boolean): Promise<void> {
  const servers = toConfig(draft.value.mcpServers)
  if (signatureOf(servers) === savedSignature.value) {
    // 保存短路：无改动不发 IPC；显式点「保存」时给一次轻量提示，不要静默无响应。
    if (flash) flashUpToDate()
    return
  }
  saving.value = true
  errorMsg.value = ''
  upToDate.value = false
  try {
    await acpStore.saveConfig({ mcpServers: servers })
    savedSignature.value = signatureOf(toConfig(toDraft(acpStore.config.mcpServers ?? [])))
    if (flash) flashSaved()
  } catch (e) {
    errorMsg.value = errorText(e)
  } finally {
    saving.value = false
  }
}

async function saveMcpServers(): Promise<void> {
  await persist(true)
}

function discard(): void {
  seedFromConfig()
}

/* ------------------------------- CRUD ---------------------------------- */

function uniqueId(base: string): string {
  const used = new Set(draft.value.mcpServers.map((server) => server.id))
  if (!used.has(base)) return base
  let suffix = 2
  while (used.has(`${base}-${suffix}`)) suffix += 1
  return `${base}-${suffix}`
}

function slugify(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return slug || 'mcp'
}

function addServer(): void {
  const id = uniqueId(`mcp-${Date.now().toString(36)}`)
  draft.value.mcpServers.push({
    id,
    name: 'New MCP',
    command: 'npx',
    args: [],
    env: {},
    enabled: true,
    argsText: '',
    envText: ''
  })
  activeId.value = id
  // 新建后自动展开（旧布局靠右侧详情面板展示新条目）。
  expandedId.value = id
}

function toggleServer(server: McpServerDraft | undefined, value: boolean): void {
  if (!server) return
  server.enabled = value
  // 开关是即时生效的语义（旧实现 @change 直接调 saveMcpServers：落盘 + 刷基准 + 闪已保存）。
  void persist(true)
}

function removeServer(server: McpServerDraft): void {
  if (pendingRemoveId.value !== server.id) {
    pendingRemoveId.value = server.id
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
  const index = draft.value.mcpServers.findIndex((item) => item.id === server.id)
  draft.value.mcpServers = draft.value.mcpServers.filter((item) => item.id !== server.id)
  const next = draft.value.mcpServers[Math.min(Math.max(index, 0), Math.max(0, draft.value.mcpServers.length - 1))]
  activeId.value = next?.id ?? ''
  expandedId.value = activeId.value
  void persist(true)
}

/* ------------------------------- 探测 ---------------------------------- */

async function probe(server: McpServerDraft): Promise<void> {
  const id = server.id
  probes.value = { ...probes.value, [id]: { status: 'probing' } }
  try {
    const result = await window.electronAPI.acpProbeMcpServer({ server: normalizeServer(server) })
    probes.value = {
      ...probes.value,
      [id]: { status: result.ok ? 'ok' : 'error', result }
    }
  } catch (e) {
    probes.value = {
      ...probes.value,
      [id]: { status: 'error', result: { ok: false, error: errorText(e) } }
    }
  }
}

/* ---------------------------- 粘贴 JSON 导入 ---------------------------- */

interface ParsedImport {
  servers: Array<{ name: string; command: string; args: string[]; env?: Record<string, string> }>
  skipped: string[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string')
}

function asEnvRecord(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined
  const env: Record<string, string> = {}
  for (const [key, raw] of Object.entries(value)) {
    if (typeof raw === 'string') env[key] = raw
    else if (typeof raw === 'number' || typeof raw === 'boolean') env[key] = String(raw)
  }
  return Object.keys(env).length > 0 ? env : undefined
}

/**
 * 解析粘贴的 mcpServers JSON（兼容 Cursor / Claude Desktop 的 `{ "mcpServers": { ... } }`）。
 *
 * 只导入 **stdio** 形态（`command` + `args` + `env`）；`url` / `type: "sse" | "http"` 这类
 * 远程形态明确跳过并在界面上提示 —— 这里**不扩 `AcpMcpServerConfig` 协议**。
 */
function parseImport(text: string): ParsedImport | { error: string } {
  let payload: unknown
  try {
    payload = JSON.parse(text)
  } catch (e) {
    return { error: t('settingsV2.ai.mcp.importInvalidJson', { error: errorText(e) }) }
  }
  if (!isRecord(payload)) return { error: t('settingsV2.ai.mcp.importInvalidShape') }

  const container = isRecord(payload.mcpServers) ? payload.mcpServers : payload
  if (!isRecord(container)) return { error: t('settingsV2.ai.mcp.importInvalidShape') }

  const servers: ParsedImport['servers'] = []
  const skipped: string[] = []
  for (const [name, raw] of Object.entries(container)) {
    if (!isRecord(raw)) continue
    const type = typeof raw.type === 'string' ? raw.type.toLowerCase() : ''
    const isRemote =
      typeof raw.url === 'string' ||
      typeof raw.serverUrl === 'string' ||
      type === 'sse' ||
      type === 'http' ||
      type === 'streamable-http' ||
      // 注意：raw.type 已在上面 toLowerCase()，这里必须用小写（曾写成 'streamableHttp' 恒假）
      type === 'streamablehttp'
    const command = typeof raw.command === 'string' ? raw.command.trim() : ''
    if (isRemote || !command) {
      skipped.push(name)
      continue
    }
    servers.push({
      name,
      command,
      args: asStringArray(raw.args),
      env: asEnvRecord(raw.env)
    })
  }

  if (servers.length === 0 && skipped.length === 0) {
    return { error: t('settingsV2.ai.mcp.importInvalidShape') }
  }
  return { servers, skipped }
}

function openImport(): void {
  importOpen.value = true
  importError.value = ''
}

function closeImport(): void {
  importOpen.value = false
}

function runImport(): void {
  importError.value = ''
  importNotice.value = ''
  const parsed = parseImport(importText.value)
  if ('error' in parsed) {
    importError.value = parsed.error
    return
  }
  if (parsed.servers.length === 0) {
    importError.value =
      parsed.skipped.length > 0
        ? t('settingsV2.ai.mcp.importSkipped', { names: parsed.skipped.join(', ') })
        : t('settingsV2.ai.mcp.importEmpty')
    return
  }

  for (const server of parsed.servers) {
    const id = uniqueId(slugify(server.name))
    draft.value.mcpServers.push({
      id,
      name: server.name,
      command: server.command,
      args: [...server.args],
      env: { ...(server.env ?? {}) },
      enabled: true,
      argsText: server.args.join('\n'),
      envText: Object.entries(server.env ?? {})
        .map(([key, value]) => `${key}=${value}`)
        .join('\n')
    })
    activeId.value = id
    expandedId.value = id
  }

  const imported = t('settingsV2.ai.mcp.importSuccess', { count: parsed.servers.length })
  if (parsed.skipped.length > 0) {
    importNoticeWarning.value = true
    importNotice.value = `${imported} · ${t('settingsV2.ai.mcp.importSkipped', {
      names: parsed.skipped.join(', ')
    })}`
  } else {
    importNoticeWarning.value = false
    importNotice.value = imported
  }
  importText.value = ''
  importOpen.value = false
}

/* ------------------------------- 生命周期 ------------------------------- */

// 配置来自 store（SettingsShell 打开设置时已 init）；只在草稿无未保存改动时跟随 store 刷新。
seedFromConfig()

watch(
  () => acpStore.config,
  () => {
    if (!dirty.value) seedFromConfig()
  },
  { deep: true }
)

/* ------------------------- 深链高亮（搜索面板跳转） ---------------------- */

/** 只存在于展开区里的锚点：命中时先展开当前条目。 */
const BODY_ANCHORS = new Set([
  'ai.mcp.name',
  'ai.mcp.enabled',
  'ai.mcp.command',
  'ai.mcp.args',
  'ai.mcp.env',
  'ai.mcp.cwd',
  'ai.mcp.probe',
  'ai.mcp.removeServer'
])

// `flush: 'sync'` + `immediate`：必须早于 `useSettingHighlight` 的 scrollIntoView。
watch(
  () => uiStore.settingsHighlightId,
  (id) => {
    if (!id || !BODY_ANCHORS.has(id)) return
    if (!expandedId.value) expandedId.value = activeServerId.value
  },
  { flush: 'sync', immediate: true }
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
  if (upToDateTimer) {
    clearTimeout(upToDateTimer)
    upToDateTimer = null
  }
})
</script>

<style scoped>
.ai-input {
  width: 100%;
  min-width: 0;
  padding: 5px 9px;
  font-size: var(--text-sm);
  background: var(--bg-tertiary);
  border: 1px solid var(--border-color);
  color: var(--text-primary);
  border-radius: var(--radius-sm);
}

.ai-input:focus {
  border-color: var(--accent);
  box-shadow: 0 0 0 2px var(--accent-soft);
  outline: none;
}

.ai-mono {
  font-family: var(--font-mono);
}

.ai-textarea {
  resize: vertical;
  font-family: var(--font-mono);
  font-size: var(--text-sm);
  line-height: 1.5;
}

.ai-textarea-sm {
  min-height: 64px;
}

.ai-import-text {
  min-height: 180px;
}

.ai-path {
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  color: var(--text-secondary);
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

.ai-btn-danger-solid {
  background: var(--danger-soft);
  border-color: transparent;
  color: var(--text-danger);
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

.ai-probe {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}

.ai-probe-head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.ai-tools {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}

.ai-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  min-width: 0;
  max-height: 120px;
  overflow-y: auto;
}

.ai-tag {
  padding: 1px 6px;
  border-radius: var(--radius-xs);
  background: var(--bg-tertiary);
  color: var(--text-secondary);
  font-size: var(--text-3xs);
  font-family: var(--font-mono);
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

/* 空列表态：给明确的新建 / 粘贴导入 CTA */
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

/* 摘要行的「已停用」轻量标签 */
.ai-badge-muted {
  flex-shrink: 0;
  padding: 1px 6px;
  border-radius: var(--radius-pill);
  background: var(--bg-tertiary);
  color: var(--text-faint);
  font-size: var(--text-3xs);
  font-weight: 600;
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

.ai-error.is-warning {
  color: var(--text-warning);
  background: var(--warning-soft);
}

.ai-success {
  font-size: var(--text-xs);
  color: var(--text-success);
}

.ai-modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 60;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: rgba(0, 0, 0, 0.42);
}

.ai-modal {
  display: flex;
  flex-direction: column;
  gap: 10px;
  width: min(620px, 100%);
  max-height: 100%;
  overflow-y: auto;
  padding: 16px 18px 14px;
  background: var(--bg-elevated);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-2);
}

.ai-modal-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.ai-modal-title {
  font-size: var(--text-md);
  font-weight: 600;
  color: var(--text-primary);
}

.ai-modal-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border-radius: var(--radius-xs);
  color: var(--text-secondary);
}

.ai-modal-close:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.ai-modal-foot {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding-top: 4px;
}
</style>
