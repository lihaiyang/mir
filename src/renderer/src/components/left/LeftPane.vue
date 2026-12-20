<template>
  <!-- Sidebar content (collapse toggle lives in TitleBar) -->
  <div class="left-pane-inner" @dragover.prevent @drop="onDrop">
      <div class="left-header">
        <span class="left-title">{{ $t('titlebar.leftTitle') }}</span>
        <div class="add-wrapper" ref="addBtnRef">
          <button class="icon-btn" title="Add" @click.stop="toggleAddMenu" aria-label="Add"><Icon name="plus" :size="16" /></button>
          <div v-if="showAddMenu" class="add-dropdown" @click.stop @mouseleave="showAddMenu = false">
            <div class="add-dropdown-item" @click="addProject"><Icon name="folder" :size="16" /> {{ $t('titlebar.addProject') }}</div>
            <div class="add-dropdown-item" @click="startNewFolder"><Icon name="folder-plus" :size="16" /> {{ $t('leftPane.newFolder') }}</div>
            <div class="add-dropdown-item" @click="addBrowserProject"><Icon name="globe" :size="16" /> {{ $t('leftPane.addBrowserProject') }}</div>
            <div class="add-dropdown-item" @click="startAddWebPage"><Icon name="globe" :size="16" /> {{ $t('titlebar.addWebPage') }}</div>
            <div class="add-dropdown-item" @click="startAddRemoteProject"><Icon name="terminal" :size="16" /> {{ $t('leftPane.addRemoteProject') }}</div>
          </div>
        </div>
      </div>

    <!-- ── 固定区（置顶、不分 Tab）：Mirai 常驻 + 已固定的项目/插件 ── -->
    <div class="left-pinned">
    <!-- Mirai 永远固定、不可取消 → 这一行根本不生成图钉按钮节点（不是 CSS 隐藏） -->
    <!-- Top-pinned Mir assistant / remote entry -->
    <div
      class="left-remote-wrap"
      :class="{ active: remoteStore.active }"
      role="button"
      tabindex="0"
      :title="remoteTooltip"
      @click="openRemoteSession"
      @keydown.enter="openRemoteSession"
      @contextmenu="showMiraiMenu"
    >
      <span class="mir-avatar-wrap">
        <svg
          class="mir-avatar"
          viewBox="0 0 24 24"
          width="16"
          height="16"
          fill="none"
          stroke="currentColor"
          stroke-width="1.65"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <!-- Minimal four-point sparkle matching sidebar icon style -->
          <path d="M12 3.2c.55 4.2 3.1 6.75 7.3 7.3-4.2.55-6.75 3.1-7.3 7.3-.55-4.2-3.1-6.75-7.3-7.3 4.2-.55 6.75-3.1 7.3-7.3Z" />
          <path d="M18.6 16.4v2.6M17.3 17.7h2.6" stroke-width="1.5" />
        </svg>
      </span>
      <span class="remote-name">Mirai</span>
      <!-- 行尾图标组（layers + 齿轮）：排在未读角标左侧紧邻，不预留任何宽度。
           remote-name 的 flex:1 吃满空白，没有角标的行图标组直接顶到最右（右缘 = 行右内边距，
           与列表行 pin 同列；比 v0.3.126 只右移了 1px，来自右边框的 padding 补偿）。 -->
      <span class="left-remote-actions">
        <button
          class="left-remote-action"
          :class="{ active: projectStore.activeProjectId === MIR_WORKSPACE_PROJECT_ID }"
          type="button"
          :title="mirWorkspaceTooltip"
          :aria-label="t('leftPane.mirWorkspace')"
          @click.stop="openMirWorkspace"
        >
          <Icon name="layers" :size="12" />
          <span v-if="mirWorkspaceTabCount > 0" class="left-remote-action-badge">{{ mirWorkspaceBadgeText }}</span>
        </button>
        <button
          class="left-remote-gear"
          type="button"
          title="远程控制设置 / 扫码连接"
          aria-label="远程控制设置"
          @click.stop="openRemoteSettings"
        >
          <Icon name="settings" :size="12" />
        </button>
      </span>
      <!-- 会话未读：行的最后一个元素、贴右内边距 → 全左栏天然同列（与有没有图标组无关）。
           与「打开的 tab 数」蓝 pill 区分，一律用红色（同 .item-unread 样式）。
           无角标时零占位（v-if 不渲染节点）；位数 1/12/99+ 只向左生长，右缘不动。 -->
      <span
        v-if="miraiUnreadCount > 0"
        class="item-unread remote-unread"
        :title="t('leftPane.sessionUnread', { count: miraiUnreadCount })"
      >{{ acpUnreadStore.labelOf(miraiUnreadCount) }}</span>
    </div>

      <!-- 已固定的项目 / 网页 / 浏览器（pinnedOrder 顺序，组内仍可拖拽/右键排序） -->
      <LeftItemRow
        v-for="row in pinnedRows"
        :key="row.item.orderKey"
        :view="rowView(row.item)"
        :editing="editing && editingId === row.item.orderKey"
        :edit-value="editValue"
        @activate="onItemClick(row.item)"
        @menu="showItemMenu($event, row)"
        @agent="startAgentForProject(row.item.data as Project)"
        @pin="projectStore.togglePin(row.item.orderKey)"
        @edit-start="startEdit(row.item)"
        @edit-input="onEditInput"
        @edit-commit="commitEdit"
        @edit-cancel="cancelEdit"
        @dragstart="dragStart($event, row)"
        @dragover="dragOver($event, row)"
        @dragleave="dragLeave($event)"
        @drop="dragDrop(row)"
        @dragend="dragEnd"
      />

      <!-- 已固定的插件（pinnedPlugins 顺序；失效 id 不解析、静默跳过） -->
      <LeftPluginRow
        v-for="gv in pinnedPluginViews"
        :key="'plugin:' + gv.id"
        :view="pluginView(gv)"
        @activate="openGlobalView(gv.id)"
        @menu="showPluginMenu($event, gv)"
        @settings="gv.onSettings?.()"
        @pin="projectStore.togglePluginPin(gv.id)"
      />
    </div>

    <!-- ── 项目 / 插件 Tab：纯文字（12px），选中 = 文字提亮 + 600 + 1.5px accent 下划线 ── -->
    <div class="left-tabbar" role="tablist">
      <button
        v-for="tab in SIDEBAR_TABS"
        :key="tab"
        class="left-tab"
        :class="{ active: sidebarTab === tab }"
        type="button"
        role="tab"
        :aria-selected="sidebarTab === tab"
        @click="sidebarTab = tab"
      >{{ tab === 'projects' ? t('leftPane.tabProjects') : t('leftPane.tabPlugins') }}</button>
    </div>

    <!-- 插件 Tab 顶部搜索框：无边框 input，仅 1px 底部 hairline，聚焦变 accent -->
    <div v-if="sidebarTab === 'plugins'" class="left-plugin-search">
      <span class="left-plugin-search-icon"><Icon name="search" :size="12" /></span>
      <input
        v-model="pluginQuery"
        class="left-plugin-search-input"
        type="text"
        :placeholder="t('leftPane.pluginSearchPlaceholder')"
        :aria-label="t('leftPane.pluginSearchPlaceholder')"
        autocomplete="off"
        spellcheck="false"
      />
    </div>

    <!-- ── Tab 下方的列表（Tab 只影响这里；固定区不受 Tab 影响） ── -->
    <div v-if="sidebarTab === 'projects'" class="item-list">
      <div
        v-if="unpinnedRows.length === 0"
        class="empty-hint"
      >
        {{ orderedItems.length === 0 ? $t('leftPane.emptyHint') : $t('leftPane.allPinned') }}
      </div>
      <LeftItemRow
        v-for="row in unpinnedRows"
        :key="row.item.orderKey"
        :view="rowView(row.item)"
        :editing="editing && editingId === row.item.orderKey"
        :edit-value="editValue"
        @activate="onItemClick(row.item)"
        @menu="showItemMenu($event, row)"
        @agent="startAgentForProject(row.item.data as Project)"
        @pin="projectStore.togglePin(row.item.orderKey)"
        @edit-start="startEdit(row.item)"
        @edit-input="onEditInput"
        @edit-commit="commitEdit"
        @edit-cancel="cancelEdit"
        @dragstart="dragStart($event, row)"
        @dragover="dragOver($event, row)"
        @dragleave="dragLeave($event)"
        @drop="dragDrop(row)"
        @dragend="dragEnd"
      />
    </div>

    <div v-else class="item-list">
      <div
        v-if="unpinnedPluginViews.length === 0"
        class="empty-hint"
      >
        {{ globalViews.length === 0 ? $t('leftPane.noPlugins') : pluginQuery.trim() ? $t('leftPane.pluginSearchEmpty') : $t('leftPane.allPinned') }}
      </div>
      <LeftPluginRow
        v-for="gv in unpinnedPluginViews"
        :key="'plugin:' + gv.id"
        :view="pluginView(gv)"
        @activate="openGlobalView(gv.id)"
        @menu="showPluginMenu($event, gv)"
        @settings="gv.onSettings?.()"
        @pin="projectStore.togglePluginPin(gv.id)"
      />
    </div>

    <div class="left-footer">
      <!-- 底部动作组：插件（直达扩展管理）+ 设置，两者等宽共享剩余空间，
           文字溢出走 ellipsis，保证最窄 180px 时两个按钮都还在、也不挤掉版本 pill。 -->
      <div class="left-footer-actions">
        <button
          class="left-plugins-btn"
          type="button"
          :title="$t('plugins.title')"
          :aria-label="$t('plugins.title')"
          @click="openPluginManager()"
        >
          <span class="left-plugins-icon"><Icon name="plugin" :size="16" /></span>
          <span class="left-plugins-label">{{ $t('plugins.title') }}</span>
        </button>
        <button class="left-settings-btn" type="button" :title="$t('common.settings')" @click="openSettings()" :aria-label="$t('common.settings')">
          <span class="left-settings-icon"><Icon name="settings" :size="16" /></span>
          <span class="left-settings-label">{{ $t('common.settings') }}</span>
        </button>
      </div>
      <button
        v-if="currentVersion || updaterStatus !== 'idle'"
        class="left-version-pill"
        :class="[`is-${updaterStatus}`, { 'is-auto': updaterStatus === 'ready' && settingsStore.settings.autoUpdate }]"
        type="button"
        :title="versionPillTitle"
        :aria-label="versionPillTitle"
        :aria-busy="updaterStatus === 'checking' || updaterStatus === 'downloading'"
        @click="onVersionPillClick"
      >
        <span v-if="updaterStatus === 'checking'" class="pill-spinner" aria-hidden="true" />
        <span
          v-else-if="updaterStatus === 'available' || updaterStatus === 'ready'"
          class="pill-dot"
          aria-hidden="true"
        />
        <span class="pill-text">{{ versionPillLabel }}</span>
        <span
          v-if="updaterStatus === 'downloading' && typeof downloadProgress === 'number'"
          class="pill-progress"
          :style="{ width: `${Math.max(4, Math.min(100, downloadProgress))}%` }"
          aria-hidden="true"
        />
      </button>
    </div>

    <!-- Add remote project dialog（Phase 1 最小入口：填连接信息 → 建本地锚点 → 登记远程项目） -->
    <div v-if="showAddRemote" class="modal-overlay" @click.self="showAddRemote = false">
      <div class="modal">
        <div class="modal-title">{{ $t('leftPane.addRemoteProjectTitle') }}</div>
        <div class="modal-field">
          <label class="modal-label">{{ $t('leftPane.remotePath') }}</label>
          <input v-model="remoteForm.remotePath" class="modal-input" placeholder="/root/projects/my-app" />
        </div>
        <div class="modal-field">
          <label class="modal-label">{{ $t('leftPane.remoteHost') }}</label>
          <input v-model="remoteForm.host" class="modal-input" placeholder="host.example.com" />
        </div>
        <div class="modal-field">
          <label class="modal-label">{{ $t('leftPane.remoteUserPort') }}</label>
          <div class="path-row">
            <input v-model="remoteForm.user" class="modal-input" placeholder="root" />
            <input v-model="remoteForm.port" class="modal-input" style="max-width:90px" placeholder="22" />
          </div>
        </div>
        <div class="modal-field">
          <label class="modal-label">{{ $t('leftPane.remoteKeyPath') }}</label>
          <input v-model="remoteForm.keyPath" class="modal-input" placeholder="~/.ssh/id_ed25519" />
        </div>
        <!-- 跳板机链：默认收起（纯文字折叠标题，不用胶囊/边框卡片） -->
        <div class="modal-field">
          <button class="remote-hop-toggle" type="button" @click="remoteHopsOpen = !remoteHopsOpen">
            {{ remoteHopsOpen ? '▾' : '▸' }} {{ $t('leftPane.remoteViaJumper') }}
          </button>
          <template v-if="remoteHopsOpen">
            <div v-for="(hop, i) in remoteHops" :key="i" class="remote-hop-row">
              <div class="path-row">
                <input
                  v-model="hop.host"
                  class="modal-input"
                  :placeholder="$t('leftPane.remoteHopHost')"
                />
                <input
                  v-model="hop.user"
                  class="modal-input remote-hop-user"
                  :placeholder="$t('leftPane.remoteHopUser')"
                />
                <input
                  v-model="hop.port"
                  class="modal-input remote-hop-port"
                  :placeholder="$t('leftPane.remoteHopPort')"
                />
              </div>
              <div class="path-row remote-hop-row2">
                <input
                  v-model="hop.keyPath"
                  class="modal-input"
                  :placeholder="$t('leftPane.remoteHopKeyPath')"
                />
                <button class="remote-hop-remove" type="button" @click="removeRemoteHop(i)">
                  {{ $t('leftPane.remoteHopRemove') }}
                </button>
              </div>
            </div>
            <div class="remote-hop-add-line">
              <button
                class="remote-hop-add"
                type="button"
                :disabled="remoteHops.length >= HOP_MAX"
                @click="addRemoteHop"
              >{{ $t('leftPane.remoteAddHop') }}</button>
              <span v-if="remoteHops.length >= HOP_MAX" class="remote-hop-note">
                {{ $t('leftPane.remoteHopMaxHint') }}
              </span>
            </div>
            <div class="remote-hop-note">{{ $t('leftPane.remoteHopAuthHint') }}</div>
            <div v-if="remoteHopsError" class="remote-form-error">{{ remoteHopsError }}</div>
          </template>
        </div>
        <div v-if="remoteFormError" class="remote-form-error">{{ remoteFormError }}</div>
        <div class="modal-actions">
          <button class="btn-secondary" @click="showAddRemote = false">{{ $t('common.cancel') }}</button>
          <button class="btn-primary" :disabled="!remoteFormValid || remoteSubmitting" @click="confirmAddRemote">
            {{ remoteSubmitting ? $t('fileTree.remoteConnecting') : $t('common.add') }}
          </button>
        </div>
      </div>
    </div>

    <!-- Add web page dialog -->
    <div v-if="showAddWebPage" class="modal-overlay" @click.self="showAddWebPage = false">
      <div class="modal">
        <div class="modal-title">{{ $t('leftPane.addWebPageTitle') }}</div>
        <div class="modal-field">
          <label class="modal-label">{{ $t('common.url') }}</label>
          <input v-model="newWebPageUrl" class="modal-input" placeholder="https://..." @keydown.enter="confirmAddWebPage" />
        </div>
        <div class="modal-field">
          <label class="modal-label">{{ $t('common.title') }}</label>
          <input v-model="newWebPageTitle" class="modal-input" :placeholder="$t('leftPane.pageTitle')" @keydown.enter="confirmAddWebPage" />
        </div>
        <div class="modal-actions">
          <button class="btn-secondary" @click="showAddWebPage = false">{{ $t('common.cancel') }}</button>
          <button class="btn-primary" :disabled="!newWebPageUrl.trim()" @click="confirmAddWebPage">{{ $t('common.add') }}</button>
        </div>
      </div>
    </div>

    <!-- New folder dialog -->
    <div v-if="showNewFolderModal" class="modal-overlay" @click.self="showNewFolderModal = false">
      <div class="modal">
        <div class="modal-title">{{ $t('leftPane.newFolderTitle') }}</div>
        <div class="modal-field">
          <label class="modal-label">{{ $t('leftPane.parentDirectory') }}</label>
          <div class="path-row">
            <input v-model="newFolderParentPath" class="modal-input" @keydown.enter="confirmNewFolder" />
            <button class="btn-secondary btn-small" @click="browseParentDir">{{ $t('leftPane.browse') }}</button>
          </div>
        </div>
        <div class="modal-field">
          <label class="modal-label">{{ $t('leftPane.folderName') }}</label>
          <input ref="newFolderNameInput" v-model="newFolderName" class="modal-input" placeholder="my-project" @keydown.enter="confirmNewFolder" />
        </div>
        <div class="modal-actions">
          <button class="btn-secondary" @click="showNewFolderModal = false">{{ $t('common.cancel') }}</button>
          <button class="btn-primary" :disabled="!newFolderName.trim()" @click="confirmNewFolder">{{ $t('leftPane.create') }}</button>
        </div>
      </div>
    </div>

    <!-- Confirm remove modal -->
    <div v-if="removingItem" class="modal-overlay" @click.self="removingItem = null">
      <div class="modal">
        <div class="modal-title">{{ $t('leftPane.removeTitle', { name: removingItem.title }) }}</div>
        <p style="font-size: var(--text-sm);color:var(--text-secondary)">
          {{ removingItem.hint }}
        </p>
        <div class="modal-actions">
          <button class="btn-secondary" @click="removingItem = null">{{ $t('common.cancel') }}</button>
          <button class="btn-danger" @click="confirmRemove">{{ $t('common.remove') }}</button>
        </div>
      </div>
    </div>

    <!-- 交互式认证面板（跳板机 / 目标机指纹确认、键盘交互、等手机确认） -->
    <RemoteAuthPanel />
  </div>
</template>

<script setup lang="ts">
import { ref, computed, nextTick, onMounted, onUnmounted, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useProjectStore, type Project, MIR_WORKSPACE_PROJECT_ID } from '../../stores/projects'
import { useWebPageStore, type WebPage } from '../../stores/webPages'
import { useBrowserStore, type BrowserProject, PINNED_BROWSER_PROJECT_ID } from '../../stores/browser'
import { useRemoteStore } from '../../stores/remote'
import { useRemoteProjectStore } from '../../stores/remoteProject'
import { remoteAliasFor, remotePoolKey, HOP_MAX, type RemoteJumpHop } from '@shared/remoteProject'
import RemoteAuthPanel from '../remote/RemoteAuthPanel.vue'
import { useTabStore } from '../../stores/tabs'
import { useAcpStore } from '../../stores/acp'
import { useAcpUnreadStore } from '../../stores/acpUnread'
import { useSettingsStore } from '../../stores/settings'
import { useContextMenu, type MenuItemDef } from '../../composables/useContextMenu'
import { openSettings, openPluginManager } from '../../composables/useGlobalActions'
import {
  areRendererPluginsInitialized,
  getAllGlobalViews,
  getActiveGlobalViewId
} from '../../plugins/registries'
import { activateView } from '../../utils/viewNavigation'
import { unreadBadgeLabel } from '@shared/acpUnread'
import Icon from '../ui/Icon.vue'
import { isIconName } from '../ui/icons'
import LeftItemRow from './LeftItemRow.vue'
import LeftPluginRow from './LeftPluginRow.vue'
import {
  SIDEBAR_TABS,
  pinnedGlobalViews as pickPinnedGlobalViews,
  unpinnedGlobalViews as pickUnpinnedGlobalViews,
  type LeftItemRowView,
  type LeftPluginRowView,
  type SidebarTab
} from './sidebarModel'

const { t } = useI18n()

const projectStore = useProjectStore()
const webPageStore = useWebPageStore()
const browserStore = useBrowserStore()
const tabStore = useTabStore()
const remoteStore = useRemoteStore()
const remoteProjectStore = useRemoteProjectStore()
const acpStore = useAcpStore()
const acpUnreadStore = useAcpUnreadStore()
const settingsStore = useSettingsStore()
const { show: showMenu } = useContextMenu()

const remoteTooltip = computed(() => {
  const s = remoteStore.qqStatus
  if (s.loggedIn) {
    return `QQ 机器人 (${s.appId}) · 点击切换到远程会话`
  }
  return '点击打开远程会话 / 扫码绑定 QQ 机器人'
})

function openRemoteSettings(): void {
  openSettings()
  // The ui store registers the `mir-settings-section` listener at app boot,
  // so this can be dispatched synchronously — no setTimeout race.
  window.dispatchEvent(new CustomEvent('mir-settings-section', { detail: 'remote' }))
}

const globalViews = computed(() =>
  getAllGlobalViews().map((v) => {
    const badgeType = (typeof v.badgeType === 'function' ? v.badgeType() : v.badgeType) || 'default'
    return {
      id: v.id,
      label: typeof v.label === 'function' ? v.label() : v.label,
      subtitle: v.subtitle ? (typeof v.subtitle === 'function' ? v.subtitle() : v.subtitle) : '',
      icon: v.icon,
      badge: v.badge ? (typeof v.badge === 'function' ? v.badge() : v.badge) : '',
      badgeType,
      badgeClass: badgeType && badgeType !== 'default' ? `is-${badgeType}` : '',
      onSettings: v.onSettings
    }
  })
)

const activeGlobalViewId = computed(() => getActiveGlobalViewId())

function openGlobalView(id: string): void {
  activateView({ kind: 'plugin', id }, { userInitiated: true })
}

/* ───────────────────────── 侧栏 Tab / 搜索 / 固定区 ─────────────────────────
   固定区（.left-pinned）永远置顶、不分 Tab：Mirai（硬编码、不可取消）+
   已固定的项目/网页/浏览器（projectStore.pinnedOrder）+ 已固定的插件
   （projectStore.pinnedPlugins，持久化到 mir-state.json 的同名顶层 key）。
   Tab 只影响固定区下面的列表。 */
const sidebarTab = ref<SidebarTab>('projects')
const pluginQuery = ref('')

/** 固定区里的插件（按 pinnedPlugins 的固定顺序；失效 id 静默跳过）。 */
const pinnedPluginViews = computed(() =>
  pickPinnedGlobalViews(globalViews.value, projectStore.pinnedPlugins)
)

/** 插件 Tab 的列表：未固定 + 按 label / subtitle / id 实时过滤。 */
const unpinnedPluginViews = computed(() =>
  pickUnpinnedGlobalViews(globalViews.value, projectStore.pinnedPlugins, pluginQuery.value)
)

function pluginView(gv: (typeof globalViews.value)[number]): LeftPluginRowView {
  const pinned = projectStore.isPluginPinned(gv.id)
  return {
    id: gv.id,
    label: gv.label,
    icon: gv.icon,
    isEmoji: isEmojiIcon(gv.icon),
    badge: gv.badge,
    badgeClass: gv.badgeClass,
    hasSettings: Boolean(gv.onSettings),
    settingsTitle: t('common.settings'),
    pinned,
    pinTitle: pinned ? t('leftPane.unpin') : t('leftPane.pinToTop'),
    active: activeGlobalViewId.value === gv.id
  }
}

function showPluginMenu(e: MouseEvent, gv: (typeof globalViews.value)[number]): void {
  const pinned = projectStore.isPluginPinned(gv.id)
  const items: MenuItemDef[] = [
    { label: t('common.open'), icon: 'plugin', action: () => openGlobalView(gv.id) },
    {
      label: pinned ? t('leftPane.unpin') : t('leftPane.pinToTop'),
      icon: 'pin',
      action: () => { void projectStore.togglePluginPin(gv.id) }
    }
  ]
  if (gv.onSettings) {
    items.push({ separator: true })
    items.push({ label: t('common.settings'), icon: 'settings', action: () => gv.onSettings?.() })
  }
  showMenu(e, items)
}

const mirWorkspaceTabCount = computed(() =>
  tabStore.getProjectTabs(MIR_WORKSPACE_PROJECT_ID).length
)

/** Mirai 入口行角标：**只算 Mirai 主会话**（assistant-main）的未读；分支 / worker 会话不进这个数字 */
const miraiUnreadCount = computed(() => acpUnreadStore.totalForMirai())

function showMiraiMenu(e: MouseEvent): void {
  // 该入口行有会话未读时才给「全部已读」（清空整张未读表）
  const items: MenuItemDef[] = []
  if (miraiUnreadCount.value > 0) {
    items.push({
      label: t('contextMenu.markAllAsRead'),
      icon: 'check',
      action: () => { void acpUnreadStore.markAllRead() }
    })
    items.push({ separator: true })
  }
  items.push({ label: t('leftPane.mirWorkspace'), icon: 'layers', action: () => { void openMirWorkspace() } })
  items.push({ label: t('common.open'), icon: 'sparkles', action: () => openRemoteSession() })
  showMenu(e, items)
}

const mirWorkspaceBadgeText = computed(() =>
  mirWorkspaceTabCount.value > 99 ? '99+' : String(mirWorkspaceTabCount.value)
)

const mirWorkspaceTooltip = computed(() => {
  const base = t('leftPane.mirWorkspace')
  return mirWorkspaceTabCount.value > 0
    ? `${base} · ${t('leftPane.openTabsCount', { count: mirWorkspaceTabCount.value })}`
    : base
})

async function openMirWorkspace(): Promise<void> {
  await projectStore.ensureMirWorkspace()
  activateView({ kind: 'project', id: MIR_WORKSPACE_PROJECT_ID }, { userInitiated: true })
}

function openRemoteSession(): void {
  activateView({ kind: 'mir' }, { userInitiated: true })
}

type VersionPillStatus = 'idle' | 'checking' | 'up-to-date' | 'available' | 'downloading' | 'ready' | 'error'

const currentVersion = ref('')
const updaterStatus = ref<VersionPillStatus>('idle')
const targetVersion = ref('')
const downloadProgress = ref<number | null>(null)
const updaterErrorMsg = ref('')

let offUpdaterEvent: (() => void) | null = null
let updaterResetTimer: ReturnType<typeof setTimeout> | null = null

function clearUpdaterResetTimer(): void {
  if (updaterResetTimer) {
    clearTimeout(updaterResetTimer)
    updaterResetTimer = null
  }
}

function scheduleUpdaterReset(ms: number): void {
  clearUpdaterResetTimer()
  updaterResetTimer = setTimeout(() => {
    if (updaterStatus.value === 'up-to-date' || updaterStatus.value === 'error') {
      updaterStatus.value = 'idle'
    }
    updaterResetTimer = null
  }, ms)
}

const versionPillLabel = computed(() => {
  switch (updaterStatus.value) {
    case 'checking':
      return t('updater.pillChecking')
    case 'up-to-date':
      return t('updater.pillUpToDate')
    case 'available':
      return t('updater.pillAvailable', { version: targetVersion.value || '' })
    case 'downloading': {
      const pct = typeof downloadProgress.value === 'number' ? Math.round(downloadProgress.value) : 0
      return t('updater.pillDownloading', { progress: pct })
    }
    case 'ready':
      if (settingsStore.settings.autoUpdate) {
        return t('updater.pillRestartToUpdate')
      }
      return targetVersion.value
        ? t('updater.pillUpdateAvailable', { version: targetVersion.value })
        : t('updater.pillRestartToUpdate')
    case 'error':
      return t('updater.pillError')
    case 'idle':
    default:
      return currentVersion.value ? `v${currentVersion.value}` : ''
  }
})

const versionPillTitle = computed(() => {
  const cur = currentVersion.value ? `v${currentVersion.value}` : ''
  switch (updaterStatus.value) {
    case 'checking':
      return t('updater.pillTitleChecking')
    case 'up-to-date':
      return t('updater.pillTitleUpToDate', { version: cur })
    case 'available':
      return t('updater.pillTitleAvailable', { version: targetVersion.value || '' })
    case 'downloading': {
      const pct = typeof downloadProgress.value === 'number' ? Math.round(downloadProgress.value) : 0
      return t('updater.pillTitleDownloading', { version: targetVersion.value || '', progress: pct })
    }
    case 'ready':
      return settingsStore.settings.autoUpdate
        ? t('updater.pillTitleReadyAuto', { version: targetVersion.value || '' })
        : t('updater.pillTitleReadyManual', { version: targetVersion.value || '' })
    case 'error':
      return t('updater.pillTitleError', { message: updaterErrorMsg.value || t('updater.pillError') })
    case 'idle':
    default:
      return t('updater.pillTitleIdle', { version: cur })
  }
})

async function onVersionPillClick(): Promise<void> {
  if (updaterStatus.value === 'ready') {
    await window.electronAPI.applyUpdate()
    return
  }
  if (updaterStatus.value === 'checking' || updaterStatus.value === 'downloading') {
    return
  }
  clearUpdaterResetTimer()
  updaterErrorMsg.value = ''
  updaterStatus.value = 'checking'
  try {
    await window.electronAPI.checkForUpdates()
    // Fallback for dev / non-macOS / non-packaged environments where main process
    // may return early without emitting an updater event.
    if (updaterStatus.value === 'checking') {
      const info = await window.electronAPI.getUpdaterInfo().catch(() => null)
      if (info?.hasPendingUpdate && info.downloadedVersion) {
        targetVersion.value = info.downloadedVersion
        updaterStatus.value = 'ready'
      } else if (!info?.busy && updaterStatus.value === 'checking') {
        updaterStatus.value = 'up-to-date'
        scheduleUpdaterReset(2500)
      }
    }
  } catch (err) {
    updaterErrorMsg.value = err instanceof Error ? err.message : String(err)
    updaterStatus.value = 'error'
    scheduleUpdaterReset(6000)
  }
}

onMounted(() => {
  remoteStore.init()
  void (async () => {
    try {
      const [ver, info] = await Promise.all([
        window.electronAPI.getVersion().catch(() => ''),
        window.electronAPI.getUpdaterInfo().catch(() => null)
      ])
      if (ver) currentVersion.value = ver
      else if (info?.version) currentVersion.value = info.version
      if (info?.hasPendingUpdate && info.downloadedVersion) {
        targetVersion.value = info.downloadedVersion
        updaterStatus.value = 'ready'
      } else if (info?.busy && updaterStatus.value === 'idle') {
        updaterStatus.value = 'checking'
      }
    } catch {
      // ignore
    }
  })()
  offUpdaterEvent = window.electronAPI.onUpdaterEvent((event) => {
    switch (event.status) {
      case 'checking':
        clearUpdaterResetTimer()
        updaterStatus.value = 'checking'
        break
      case 'available':
        clearUpdaterResetTimer()
        if (event.version) targetVersion.value = event.version
        updaterStatus.value = 'available'
        break
      case 'downloading':
      case 'extracting':
        clearUpdaterResetTimer()
        if (event.version) targetVersion.value = event.version
        downloadProgress.value = typeof event.progress === 'number' ? event.progress : downloadProgress.value
        updaterStatus.value = 'downloading'
        break
      case 'ready':
        clearUpdaterResetTimer()
        if (event.version) targetVersion.value = event.version
        downloadProgress.value = null
        updaterStatus.value = 'ready'
        break
      case 'not-available':
        downloadProgress.value = null
        updaterStatus.value = 'up-to-date'
        scheduleUpdaterReset(2500)
        break
      case 'error':
        downloadProgress.value = null
        updaterErrorMsg.value = event.message || ''
        updaterStatus.value = 'error'
        scheduleUpdaterReset(6000)
        break
      case 'idle':
        if (updaterStatus.value !== 'ready') {
          updaterStatus.value = 'idle'
        }
        break
    }
  })
})

/**
 * 清理残留的插件固定 id（插件被卸载 / 禁用后 mir-state.json 里留下的脏数据）。
 *
 * 两道闸，缺一不可：
 *  1) **插件注册表就绪闸**：插件是异步加载的，就绪前 globalViews 为空 —— 此时按
 *     「当前注册 id」清理会把用户已固定的插件全清掉。所以只认
 *     areRendererPluginsInitialized() === true（loader 在首次 initRendererPlugins
 *     结束时置位）；插件还没就绪就直接返回。
 *  2) **防抖 1.5s**：插件热重载 / 禁用→启用会有一瞬间「视图先注销再注册」的空窗，
 *     立刻清理会误删 pin；等注册表稳定后再清（真被卸载/禁用的会一直缺席 → 被清掉）。
 */
const PRUNE_PINNED_PLUGINS_DEBOUNCE_MS = 1500
let prunePinnedPluginsTimer: ReturnType<typeof setTimeout> | null = null
function cancelPrunePinnedPlugins(): void {
  if (prunePinnedPluginsTimer) {
    clearTimeout(prunePinnedPluginsTimer)
    prunePinnedPluginsTimer = null
  }
}
watch(
  [
    () => globalViews.value.map((v) => v.id).join('\u0001'),
    () => areRendererPluginsInitialized()
  ],
  ([ids, pluginsReady]) => {
    cancelPrunePinnedPlugins()
    if (!pluginsReady) return
    const knownIds = ids ? ids.split('\u0001').filter(Boolean) : []
    prunePinnedPluginsTimer = setTimeout(() => {
      prunePinnedPluginsTimer = null
      void projectStore.prunePinnedPlugins(knownIds)
    }, PRUNE_PINNED_PLUGINS_DEBOUNCE_MS)
  },
  { immediate: true }
)

onUnmounted(() => {
  cancelPrunePinnedPlugins()
  remoteStore.dispose()
  offUpdaterEvent?.()
  offUpdaterEvent = null
  clearUpdaterResetTimer()
})

// Discriminated union: `type` determines what `data` is, so template guards
// like `item.type === 'webpage'` correctly narrow `item.data` to WebPage.
type OrderedItem =
  | { type: 'project'; data: Project; orderKey: string }
  | { type: 'webpage'; data: WebPage; orderKey: string }
  | { type: 'browser'; data: BrowserProject; orderKey: string }

const orderedItems = computed<OrderedItem[]>(() => {
  return projectStore.itemOrder.map(key => {
    const [type, id] = key.split(':')
    if (type === 'project') {
      const p = projectStore.projects.find(p => p.id === id)
      if (!p || p.virtual === 'mir-workspace' || p.id === MIR_WORKSPACE_PROJECT_ID) return null
      return { type: 'project', data: p, orderKey: key }
    } else if (type === 'webpage') {
      const w = webPageStore.webPages.find(w => w.id === id)
      return w ? { type: 'webpage', data: w, orderKey: key } : null
    } else if (type === 'browser') {
      // Includes the built-in browser panel: it is a normal row now, so it can
      // be pinned/unpinned and sorted against projects and web pages.
      const bp = browserStore.projects.find(b => b.id === id)
      return bp ? { type: 'browser', data: bp, orderKey: key } : null
    }
    return null
  }).filter(Boolean) as OrderedItem[]
})

type ItemGroup = 'pinned' | 'normal'

interface DisplayItem {
  item: OrderedItem
  group: ItemGroup
  /** Position within its own group (pinned / normal), not in itemOrder. */
  idx: number
}

// Pinned items, in pin order. Stale keys (item removed from another store)
// simply do not resolve and are skipped instead of breaking the list.
const pinnedItems = computed<OrderedItem[]>(() => {
  const byKey = new Map(orderedItems.value.map(item => [item.orderKey, item]))
  return projectStore.pinnedOrder
    .map(key => byKey.get(key))
    .filter((item): item is OrderedItem => Boolean(item))
})

// Everything else, keeping the flat itemOrder sorting.
const unpinnedItems = computed<OrderedItem[]>(() =>
  orderedItems.value.filter(item => !projectStore.isPinned(item.orderKey))
)

// 固定区 / Tab 列表的两份渲染列表。Drag / move-up / move-down 仍用
// `group` + `idx`，所以两个分组各自排序（固定区在 .left-pinned，普通列表在 .item-list）。
const pinnedRows = computed<DisplayItem[]>(() =>
  pinnedItems.value.map((item, idx) => ({ item, group: 'pinned' as const, idx }))
)

const unpinnedRows = computed<DisplayItem[]>(() =>
  unpinnedItems.value.map((item, idx) => ({ item, group: 'normal' as const, idx }))
)

/**
 * 行的展示数据（LeftItemRow.vue 只负责画，不读 store）。
 * 每次渲染重新组装：列表很短，比维护一堆逐字段 computed 更直白。
 */
function rowView(item: OrderedItem): LeftItemRowView {
  const subtitle = itemSubtitle(item)
  const tabCount = tabCountOf(item)
  const unread = unreadOf(item)
  const pinned = projectStore.isPinned(item.orderKey)
  return {
    key: item.orderKey,
    title: itemTitle(item),
    icon: itemIcon(item),
    isSite: isSiteRow(item),
    siteUrl: siteRowUrl(item),
    siteFavicon: siteRowFavicon(item),
    remoteTag: item.type === 'project' && (item.data as Project).remote ? t('leftPane.remoteTag') : '',
    subtitle,
    subtitleTitle: subtitle ? itemSubtitleTitle(item) : '',
    tabCount,
    tabCountTitle: t('leftPane.openTabsCount', { count: tabCount }),
    unread,
    unreadLabel: unreadBadgeLabel(unread),
    unreadTitle: item.type === 'project'
      ? t('leftPane.sessionUnread', { count: unread })
      : t('leftPane.unreadNotifications', { count: unread }),
    active: isItemActive(item),
    needsAuth: rowNeedsAuth(item),
    pinned,
    pinTitle: pinned ? t('leftPane.unpin') : t('leftPane.pinToTop'),
    canAgent: item.type === 'project',
    agentTitle: t('leftPane.newAgentSession')
  }
}

function tabCountOf(item: OrderedItem): number {
  if (item.type === 'project') {
    return tabStore.getProjectTabs((item.data as Project).id).length
  }
  if (item.type === 'browser') {
    return (item.data as BrowserProject).tabs.length
  }
  return 0
}

function isItemActive(item: OrderedItem): boolean {
  if (item.type === 'project') {
    return (item.data as Project).id === projectStore.activeProjectId
  }
  if (item.type === 'browser') {
    return (item.data as BrowserProject).id === browserStore.activeProjectId
  }
  return (item.data as WebPage).id === webPageStore.selectedWebPageId
}

function isVirtualProject(item: OrderedItem): boolean {
  return item.type === 'project' && Boolean((item.data as Project).virtual)
}

function itemTitle(item: OrderedItem): string {
  if (item.type === 'project') {
    // 虚拟项目（Mir 工作区）的显示名随语言切换，不读持久化的 name
    if ((item.data as Project).virtual === 'mir-workspace') return t('leftPane.mirWorkspace')
    return (item.data as Project).name
  }
  if (item.type === 'browser') {
    // The built-in panel's stored name is not localized, so keep showing the
    // localized label it had as the old fixed entry.
    if ((item.data as BrowserProject).id === PINNED_BROWSER_PROJECT_ID) {
      return t('leftPane.browserPanel')
    }
    return (item.data as BrowserProject).name
  }
  return (item.data as WebPage).title
}

function itemIcon(item: OrderedItem): string {
  if (item.type === 'project') {
    const p = item.data as Project
    // 虚拟项目不是目录，用 layers（工作区/堆叠）图标，避免误导成真实文件夹
    if (p.virtual) return 'layers'
    // 远程项目不是本地目录：用 globe，避免误导成真实文件夹
    return p.remote ? 'globe' : 'folder'
  }
  return 'globe'
}

/** 左栏里哪些行用 <SiteIcon>（网页 / 内置浏览器项目）而非普通线性图标。 */
function isSiteRow(item: OrderedItem): boolean {
  return item.type === 'webpage' || item.type === 'browser'
}

/** <SiteIcon> 的种子地址：独立网页用 wp.url，浏览器项目用活动标签的 URL。 */
function siteRowUrl(item: OrderedItem): string {
  if (item.type === 'webpage') return (item.data as WebPage).url || ''
  if (item.type === 'browser') return browserStore.getActiveTab((item.data as BrowserProject).id)?.url || ''
  return ''
}

/** <SiteIcon> 的 favicon：独立网页取 wp.favicon，浏览器项目取活动标签的 favicon。 */
function siteRowFavicon(item: OrderedItem): string {
  if (item.type === 'webpage') return (item.data as WebPage).favicon || ''
  if (item.type === 'browser') {
    const tab = browserStore.getActiveTab((item.data as BrowserProject).id)
    return (tab as { favicon?: string } | null)?.favicon || ''
  }
  return ''
}

/** 插件全局视图图标：不在 icons.ts 里的（emoji）要套统一圆角底板。 */
function isEmojiIcon(name: string): boolean {
  return !isIconName(name)
}

/**
 * 行副标题（紧凑版）：**只承载功能状态**。
 * 远程项目的交互式认证状态（等待手机确认 / 需认证 / 主机指纹 / 超时 / 已取消）
 * 必须保留——它是自动路径唯一告知用户的地方（绝不弹窗）；
 * 普通路径（…/GitHub/mir）、网页 URL、「N 个标签页」这类重复信息一律不再进副标题。
 */
function itemSubtitle(item: OrderedItem): string {
  if (item.type === 'project') {
    const p = item.data as Project
    if (p.remote) return remoteRowStatus(p.remote.poolKey)
  }
  return ''
}

/**
 * 远程项目行的悬浮提示：完整链路 `user@A:22 → user@B:22 → /abs/path`。
 * 待确认主机指纹时，额外带上**归属强提示**（跳板机的指纹 ≠ 目标机的指纹）。
 * 无跳板机时就是原来的 `host:remotePath`。
 */
function itemSubtitleTitle(item: OrderedItem): string {
  if (item.type === 'project') {
    const p = item.data as Project
    if (p.remote) {
      const chain = remoteChainFull(p)
      const owner = remoteHostKeyOwnership(p.remote.poolKey, p)
      return owner ? `${owner}\n${chain}` : chain
    }
  }
  return itemSubtitle(item)
}

/** 完整链路（跳板机外层 → 内层 → 目标机 → 远程路径），供 title 悬浮。 */
function remoteChainFull(p: Project): string {
  const binding = p.remote
  if (!binding) return ''
  const hops = binding.hops ?? []
  if (hops.length === 0) return binding.host + ':' + binding.remotePath
  const parts: string[] = []
  for (const hop of hops) {
    const port = hop.port ?? 22
    parts.push(`${hop.user ? hop.user + '@' : ''}${hop.host}:${port}`)
  }
  parts.push(`${binding.user ? binding.user + '@' : ''}${binding.host}:${binding.port}`)
  parts.push(binding.remotePath)
  return parts.join(' → ')
}

/**
 * 远程项目行的纯文字状态（空串 = 无状态，按常规副标题展示）。
 *
 * 优先级：正在挂起的交互认证（等待手机确认 / 需要输入）> 待确认主机指纹（带链上归属）>
 * 需要认证（点击连接）> 已取消 / 超时。
 * **自动路径绝不弹窗**：需要人工时只在这里写一行。
 */
function remoteRowStatus(poolKey: string): string {
  const session = remoteProjectStore.authSessionOfPool(poolKey)
  const pending = session?.pending
  if (pending) {
    return pending.kind === 'waiting'
      ? t('leftPane.remoteWaitingPhone')
      : t('leftPane.remoteWaitingInput')
  }
  // 自动路径遇到待确认的主机指纹：入口文案按归属区分（跳板机的指纹 ≠ 目标机的指纹）。
  const hostKey = remoteProjectStore.pendingHostKeyOf(poolKey)
  if (hostKey) {
    if (hostKey.role === 'jump') {
      const jump = hostKey.label || hostKey.host
      return t('leftPane.remoteNeedsJumpHostKey', { jump })
    }
    return t('leftPane.remoteNeedsHostKey')
  }
  if (remoteProjectStore.needsAuth(poolKey)) return t('leftPane.remoteNeedsAuth')
  const code = remoteProjectStore.failureCodeOf(poolKey)
  if (code === 'auth-cancelled') return t('leftPane.remoteAuthCancelled')
  if (code === 'auth-timeout') return t('leftPane.remoteAuthTimeout')
  // 主进程侧的挂起态（面板关掉 / 刷新后本地会话已丢，但主进程还在等人工）
  const authPending = remoteProjectStore.authPendingOf(poolKey)
  if (authPending === 'waiting') return t('leftPane.remoteWaitingPhone')
  if (authPending) return t('leftPane.remoteWaitingInput')
  return ''
}

/**
 * 待确认主机指纹的归属强提示（放进行的 title 悬浮）：
 * `注意：这是「跳板机A」的指纹，不是目标机 b.example 的。`
 */
function remoteHostKeyOwnership(poolKey: string, project?: Project): string {
  const hostKey = remoteProjectStore.pendingHostKeyOf(poolKey)
  if (!hostKey) return ''
  const target = project?.remote?.host || ''
  if (hostKey.role === 'jump') {
    const jump = hostKey.label || hostKey.host
    return target
      ? t('leftPane.remoteAuthFingerprintJumpHint', { jump, target })
      : t('remoteAuth.jumpOwnershipHintNoTarget', { jump })
  }
  return t('remoteAuth.targetOwnershipHint', {
    target: hostKey.label || target || t('remoteAuth.targetFallback')
  })
}

/** 这一行是否处于「需要认证 · 点击连接」态（点行时手动重连，interactive）。 */
function rowNeedsAuth(item: OrderedItem): boolean {
  if (item.type !== 'project') return false
  const p = item.data as Project
  if (!p.remote) return false
  return (
    remoteProjectStore.needsAuth(p.remote.poolKey) ||
    Boolean(remoteProjectStore.pendingHostKeyOf(p.remote.poolKey))
  )
}

/**
 * 面板重开 / 刷新后恢复主进程侧的挂起认证态（`remoteAuthSnapshot`）。
 *
 * 为什么用 watch 而不是 onMounted：子组件的 onMounted 早于 App 里的 `projectStore.load()`，
 * 那时项目列表还是空的；监听远程 poolKey 集合的变化才能真的拿到项目。
 * 快照只读，**不弹任何框**，仅用于步骤列表与倒计时。
 */
watch(
  () =>
    projectStore.projects
      .filter((p) => p.remote?.poolKey)
      .map((p) => p.remote!.poolKey)
      .join('\u0001'),
  (keys) => {
    if (!keys) return
    for (const poolKey of keys.split('\u0001')) {
      if (poolKey) void remoteProjectStore.restoreAuth(poolKey)
    }
  },
  { immediate: true }
)

/**
 * 左栏行的未读数字。
 * - webpage / browser：浏览器页与浏览器项目的既有未读（通知 / 标题计数）；
 * - project：该项目目录（cwd）下**符合统一口径**的 ACP 会话未读轮次之和（来自主进程
 *   未读表，经 `shared/acpUnread.ts` 的 `isUnreadCountable` 过滤：Mirai 派发的后台
 *   会话（origin='assistant'）、TTL 过期、已归档的都不算）。
 */
function unreadOf(item: OrderedItem): number {
  if (item.type === 'webpage') {
    return Math.max(0, (item.data as WebPage).unreadCount || 0)
  }
  if (item.type === 'browser') {
    const bp = item.data as BrowserProject
    let total = 0
    for (const t of bp.tabs) {
      total += browserStore.getTabUnread(t.id)
    }
    return total
  }
  if (item.type === 'project') {
    const p = item.data as Project
    // 虚拟项目（Mirai 工作区）没有真实目录，会话未读统一在 Mirai 入口行体现
    if (p.virtual) return 0
    return acpUnreadStore.totalForCwd(p.path)
  }
  return 0
}

function onItemClick(item: OrderedItem) {
  if (item.type === 'project') {
    activateView({ kind: 'project', id: (item.data as Project).id }, { userInitiated: true })
    const p = item.data as Project
    if (p.remote) {
      // 面板重开 / 刷新后恢复主进程侧的挂起认证态（不弹窗，只用于步骤列表与倒计时）。
      void remoteProjectStore.restoreAuth(p.remote.poolKey)
      // 「需要认证 · 点击连接」/「需要确认主机指纹 · 点击连接」：点行即手动重连
      // （interactive → 指纹确认/逐轮输入走认证面板），自动路径不弹任何框。
      if (rowNeedsAuth(item)) {
        void remoteProjectStore.connect(p, { reason: 'manual' })
      }
    }
  } else if (item.type === 'browser') {
    activateView({ kind: 'browser', id: (item.data as BrowserProject).id }, { userInitiated: true })
  } else {
    activateView({ kind: 'webpage', id: (item.data as WebPage).id }, { userInitiated: true })
  }
}

// Drag reorder.
// State is kept in plain locals (NOT reactive refs): mutating refs inside
// dragStart/dragOver triggers Vue re-renders mid-DnD, which in Electron can
// suppress the `drop` event so the reorder never happens.
//
// Robustness: the reorder is performed in `dragDrop` (the normal path) AND,
// as a safety net, in `dragEnd`. `dragEnd` always fires on the drag *source*
// even when `drop` never fires on the target (e.g. an embedded <webview>
// swallowing the drag). We track the last hovered target during dragOver and
// commit the move in dragEnd if no drop was handled. `dropHandled` is also set
// by the parent onDrop so that dropping on empty space does not trigger the
// fallback.
let dragFromIdx = -1
let dragFromKey = ''
let dragFromGroup: ItemGroup | '' = ''
let lastDropKey = ''
let lastDropGroup: ItemGroup | '' = ''
let lastDropTarget: HTMLElement | null = null
let dropHandled = false

function clearDropIndicator() {
  if (lastDropTarget) {
    lastDropTarget.classList.remove('drop-above', 'drop-below')
    lastDropTarget = null
  }
}

function dragStart(e: DragEvent, row: DisplayItem) {
  if (e.dataTransfer) {
    e.dataTransfer.effectAllowed = 'move'
    // Non-empty payload: some Chromium builds won't initiate a usable drag
    // session when the DataTransfer carries no data, which prevents drop.
    e.dataTransfer.setData('text/plain', 'mir-reorder')
  }
  dragFromIdx = row.idx
  dragFromKey = row.item.orderKey
  dragFromGroup = row.group
  lastDropKey = ''
  lastDropGroup = ''
  lastDropTarget = null
  dropHandled = false
  // Mark body as dragging so embedded <webview> elements become click-through,
  // preventing them from stealing the host drag session.
  document.body.classList.add('mir-dragging')
  ;(e.currentTarget as HTMLElement).classList.add('drag-source')
}

function dragOver(e: DragEvent, row: DisplayItem) {
  // Pinned and normal rows are two independent sortable groups. Pinning is an
  // explicit action (pin button / context menu), so a drag started in one
  // group never reorders or pins items in the other.
  if (dragFromGroup !== row.group) {
    lastDropKey = ''
    lastDropGroup = ''
    clearDropIndicator()
    return
  }
  // Explicit preventDefault guarantees the target accepts the drop.
  e.preventDefault()
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
  const el = e.currentTarget as HTMLElement
  lastDropKey = row.item.orderKey
  lastDropGroup = row.group
  if (lastDropTarget !== el) {
    clearDropIndicator()
    lastDropTarget = el
  }
  // Indicator mirrors the reorder semantics: dragging down (fromIdx < idx)
  // inserts below the target; dragging up inserts above it.
  const above = dragFromIdx > row.idx
  el.classList.toggle('drop-above', above)
  el.classList.toggle('drop-below', !above)
}

function dragLeave(e: DragEvent) {
  // Don't clear when merely moving onto a child element of the same item.
  const related = e.relatedTarget as Node | null
  if (related && (e.currentTarget as HTMLElement).contains(related)) return
  if (lastDropTarget === e.currentTarget) clearDropIndicator()
}

function dragDrop(row: DisplayItem) {
  if (dragFromGroup === row.group && dragFromKey && dragFromKey !== row.item.orderKey) {
    if (row.group === 'pinned') {
      projectStore.reorderPinnedByKey(dragFromKey, row.item.orderKey)
    } else {
      projectStore.reorderItemsByKey(dragFromKey, row.item.orderKey)
    }
  }
  dropHandled = true
  dragFromIdx = -1
  dragFromKey = ''
  dragFromGroup = ''
  clearDropIndicator()
}

function dragEnd() {
  // Safety net: if `drop` never fired on a target (e.g. webview interference),
  // complete the reorder here using the last hovered item in the same group.
  if (
    !dropHandled && dragFromKey && lastDropKey &&
    dragFromKey !== lastDropKey && dragFromGroup === lastDropGroup
  ) {
    if (dragFromGroup === 'pinned') {
      projectStore.reorderPinnedByKey(dragFromKey, lastDropKey)
    } else {
      projectStore.reorderItemsByKey(dragFromKey, lastDropKey)
    }
  }
  dragFromIdx = -1
  dragFromKey = ''
  dragFromGroup = ''
  lastDropKey = ''
  lastDropGroup = ''
  dropHandled = false
  clearDropIndicator()
  document.body.classList.remove('mir-dragging')
  document.querySelectorAll('.left-item.drag-source').forEach(el => el.classList.remove('drag-source'))
}

// Drop: folder from OS, or browser tab from pane
async function onDrop(e: DragEvent) {
  // A drop happened on the pane background (not on an item, whose @drop.stop
  // prevents this from firing). Mark it handled so dragEnd's fallback reorder
  // does not move the item to the last-hovered position.
  dropHandled = true
  if (!e.dataTransfer) return

  // Try parsing as tab drag data first
  const raw = e.dataTransfer.getData('text/plain')
  if (raw) {
    try {
      const data = JSON.parse(raw)
      if (data.tabType === 'browser' && data.tabUrl) {
        const title = data.tabTitle || new URL(data.tabUrl).hostname
        await webPageStore.addWebPage(data.tabUrl, title)
        return
      }
    } catch { /* not a tab drag */ }
  }

  // Fallback: folder drop
  const files = e.dataTransfer.files
  for (let i = 0; i < files.length; i++) {
    const f = files[i] as any
    const path: string = f.path
    if (path) {
      const proj = await projectStore.addProject(path)
      activateView({ kind: 'project', id: proj.id }, { userInitiated: true })
    }
  }
}

// Add menu
const showAddMenu = ref(false)
const addBtnRef = ref<HTMLElement | null>(null)
function toggleAddMenu() { showAddMenu.value = !showAddMenu.value }

async function addProject() {
  showAddMenu.value = false
  const path = await window.electronAPI.openFolder()
  if (path) {
    const proj = await projectStore.addProject(path)
    activateView({ kind: 'project', id: proj.id }, { userInitiated: true })
  }
}

function addBrowserProject() {
  showAddMenu.value = false
  const bp = browserStore.addProject()
  projectStore.addToOrder('browser:' + bp.id)
  // Activate the new browser project immediately.
  onItemClick({ type: 'browser', data: bp, orderKey: 'browser:' + bp.id })
}

// Add remote project（Phase 1 最小入口）
const showAddRemote = ref(false)
const remoteSubmitting = ref(false)
const remoteFormError = ref('')
const remoteForm = ref({
  remotePath: '',
  host: '',
  user: 'root',
  port: '22',
  keyPath: ''
})

/* ------------------------- 跳板机链（可选，默认收起） ------------------------- */

interface RemoteHopDraft {
  host: string
  user: string
  port: string
  keyPath: string
}

const remoteHopsOpen = ref(false)
const remoteHops = ref<RemoteHopDraft[]>([])

function addRemoteHop() {
  if (remoteHops.value.length >= HOP_MAX) return
  remoteHops.value = [...remoteHops.value, { host: '', user: '', port: '22', keyPath: '' }]
}

function removeRemoteHop(index: number) {
  remoteHops.value = remoteHops.value.filter((_, i) => i !== index)
}

/** 一整行都空 = 忽略（不报错、不进 IPC）。 */
function isBlankHop(hop: RemoteHopDraft): boolean {
  return !hop.host.trim() && !hop.user.trim() && !hop.keyPath.trim() && (!hop.port.trim() || hop.port.trim() === '22')
}

/**
 * 轻量校验（与 shared 的 `normalizeHops` 同一套规则，只做即时提示）：
 * host 白名单且不以 `-` 开头、端口 1–65535 的整数、跳板机之间去重、不得与目标机环路。
 * 最终仍以主进程校验为准。
 */
const remoteHopsResult = computed<{ hops: RemoteJumpHop[] | undefined; error: string }>(() => {
  const drafts = remoteHops.value.filter((hop) => !isBlankHop(hop))
  if (drafts.length === 0) return { hops: undefined, error: '' }
  if (drafts.length > HOP_MAX) {
    return { hops: undefined, error: t('leftPane.remoteHopMaxHint') }
  }
  const targetHost = remoteForm.value.host.trim()
  const targetPort = Number(remoteForm.value.port.trim() || 22) || 22
  const targetEndpoint = targetHost ? `${targetHost}:${targetPort}` : ''
  const seen = new Set<string>()
  const hops: RemoteJumpHop[] = []
  for (let i = 0; i < drafts.length; i++) {
    const draft = drafts[i]
    const host = draft.host.trim()
    const reason = (key: string): { hops: undefined; error: string } => ({
      hops: undefined,
      error: t('leftPane.remoteHopInvalid', { index: i + 1, reason: t(key) })
    })
    if (!host) return reason('leftPane.remoteHopHostRequired')
    if (!/^[a-zA-Z0-9_.:-]+$/.test(host) || host.startsWith('-')) {
      return reason('leftPane.remoteHopHostInvalid')
    }
    const portRaw = draft.port.trim() === '' ? 22 : Number(draft.port.trim())
    if (!Number.isInteger(portRaw) || portRaw < 1 || portRaw > 65535) {
      return reason('leftPane.remoteHopPortInvalid')
    }
    const user = draft.user.trim()
    if (user && (!/^[a-zA-Z0-9_.-]+$/.test(user) || user.startsWith('-'))) {
      return reason('leftPane.remoteHopUserInvalid')
    }
    const keyPath = draft.keyPath.trim()
    const endpoint = `${host}:${portRaw}`
    if (targetEndpoint && endpoint === targetEndpoint) {
      return reason('leftPane.remoteHopSameAsTarget')
    }
    if (seen.has(endpoint)) return reason('leftPane.remoteHopDuplicate')
    seen.add(endpoint)
    hops.push({
      host,
      port: portRaw,
      ...(user ? { user } : {}),
      ...(keyPath ? { keyPath } : {})
    })
  }
  return { hops: hops.length ? hops : undefined, error: '' }
})

const remoteHopsError = computed(() => remoteHopsResult.value.error)

const remoteFormValid = computed(() => {
  const f = remoteForm.value
  return (
    f.remotePath.trim().startsWith('/') &&
    Boolean(f.host.trim()) &&
    !remoteHopsResult.value.error
  )
})

function startAddRemoteProject() {
  showAddMenu.value = false
  remoteFormError.value = ''
  remoteHopsOpen.value = false
  remoteHops.value = []
  showAddRemote.value = true
}

async function confirmAddRemote() {
  if (!remoteFormValid.value || remoteSubmitting.value) return
  remoteSubmitting.value = true
  remoteFormError.value = ''
  try {
    const f = remoteForm.value
    const host = f.host.trim()
    const port = Number(f.port) || 22
    const user = f.user.trim() || 'root'
    const remotePath = f.remotePath.trim()
    const keyPath = f.keyPath.trim()
    const hops = remoteHopsResult.value.hops
    const keyInput = { host, port, user, remotePath }
    // 锚点目录由主进程建（渲染层不直接碰 fs），跳板机链一并带过去写进目录自描述文件。
    const anchor = await window.electronAPI.remoteProjectAdd({
      host,
      port,
      user,
      remotePath,
      ...(hops ? { hops } : {})
    })
    const proj = await projectStore.addRemoteProject({
      host,
      port,
      user,
      alias: remoteAliasFor(keyInput),
      ...(keyPath ? { keyPath } : {}),
      remotePath,
      anchorPath: anchor.anchorPath,
      ...(hops ? { hops } : {}),
      poolKey: remotePoolKey(keyInput)
    })
    showAddRemote.value = false
    activateView({ kind: 'project', id: proj.id }, { userInitiated: true })
    // 连一次（首次会弹主机指纹确认）；连不上不阻塞：项目已登记，文件树会显示提示 + 连接。
    const res = await remoteProjectStore.connect(proj)
    if (!res.ok && !res.rejected) remoteFormError.value = res.error || ''
    // 连上了但 remotePath 不是个存在的目录（路径填错）：必须告知，否则只会看到空文件树。
    const dirErr = remoteProjectStore.dirErrorOf(proj.remote!.poolKey)
    if (res.ok && dirErr) {
      window.dispatchEvent(new CustomEvent('mir-notification', {
        detail: {
          type: 'error',
          text: t('fileTree.remoteDirInvalid', '远程项目路径不可用（不存在或不是目录）') + '：' + dirErr,
          force: true
        }
      }))
    }
  } catch (e) {
    remoteFormError.value = e instanceof Error ? e.message : String(e)
  } finally {
    remoteSubmitting.value = false
  }
}

// Add web page
const showAddWebPage = ref(false)
const newWebPageUrl = ref('')
const newWebPageTitle = ref('')

function startAddWebPage() {
  showAddMenu.value = false
  showAddWebPage.value = true
  newWebPageUrl.value = ''
  newWebPageTitle.value = ''
}

async function confirmAddWebPage() {
  const url = newWebPageUrl.value.trim()
  if (!url) return
  let formattedUrl = url
  if (!formattedUrl.startsWith('http://') && !formattedUrl.startsWith('https://')) {
    formattedUrl = 'https://' + formattedUrl
  }
  const title = newWebPageTitle.value.trim() || new URL(formattedUrl).hostname
  await webPageStore.addWebPage(formattedUrl, title)
  showAddWebPage.value = false
}

// New folder
const showNewFolderModal = ref(false)
const newFolderParentPath = ref('')
const newFolderName = ref('')
const newFolderNameInput = ref<HTMLInputElement | null>(null)

async function startNewFolder() {
  showAddMenu.value = false
  // Load remembered parent path, fallback to home
  const lastPath = await window.electronAPI.storeGet('lastNewFolderParentPath')
  if (lastPath && typeof lastPath === 'string') {
    newFolderParentPath.value = lastPath
  } else {
    newFolderParentPath.value = await window.electronAPI.getPath('home')
  }
  newFolderName.value = ''
  showNewFolderModal.value = true
  nextTick(() => newFolderNameInput.value?.focus())
}

async function browseParentDir() {
  const path = await window.electronAPI.openFolderAt(newFolderParentPath.value)
  if (path) {
    newFolderParentPath.value = path
  }
}

async function confirmNewFolder() {
  const name = newFolderName.value.trim()
  if (!name) return
  const fullPath = `${newFolderParentPath.value}/${name}`
  await window.electronAPI.mkdir(fullPath)
  // Remember this parent path for next time
  await window.electronAPI.storeSet('lastNewFolderParentPath', newFolderParentPath.value)
  showNewFolderModal.value = false
  const proj = await projectStore.addProject(fullPath)
  activateView({ kind: 'project', id: proj.id }, { userInitiated: true })
}

// Context menu
const removingItem = ref<{ type: string; id: string; title: string; hint: string } | null>(null)

function groupList(group: ItemGroup): OrderedItem[] {
  return group === 'pinned' ? pinnedItems.value : unpinnedItems.value
}

// Move one step up/down inside the row's own group. Pinned and normal items
// use separate order arrays, so a move never crosses the pin boundary.
function moveWithinGroup(row: DisplayItem, direction: -1 | 1) {
  const target = groupList(row.group)[row.idx + direction]
  if (!target) return
  if (row.group === 'pinned') {
    projectStore.reorderPinnedByKey(row.item.orderKey, target.orderKey)
  } else {
    projectStore.reorderItemsByKey(row.item.orderKey, target.orderKey)
  }
}

function pinLabel(item: OrderedItem): string {
  return projectStore.isPinned(item.orderKey)
    ? t('leftPane.unpin')
    : t('leftPane.pinToTop')
}

async function startAgentForProject(project: Project) {
  activateView({ kind: 'project', id: project.id }, { userInitiated: true })
  // 虚拟项目没有工作目录：Agent 会话退回 home（拿不到就交给默认逻辑）
  const cwd = project.path || undefined
  try {
    const detail = await acpStore.startQuickSession(cwd, undefined, project.id)
    if (!detail) {
      openSettings()
      // The ui store registers the `mir-settings-section` listener at app boot,
      // so this can be dispatched synchronously — no setTimeout race.
      window.dispatchEvent(new CustomEvent('mir-settings-section', { detail: 'acp' }))
      window.dispatchEvent(new CustomEvent('mir-notification', {
        detail: { type: 'info', text: t('acp.noAgentConfigured') }
      }))
    }
  } catch (err) {
    window.dispatchEvent(new CustomEvent('mir-notification', {
      detail: { type: 'error', text: err instanceof Error ? err.message : String(err) }
    }))
  }
}

function showItemMenu(e: MouseEvent, row: DisplayItem) {
  const item = row.item
  onItemClick(item)
  const groupSize = groupList(row.group).length
  if (isVirtualProject(item)) {
    // Mir 工作区：可固定/排序，但不可重命名、不可移除（照抄内置浏览器面板的分支）
    showMenu(e, [
      { label: t('leftPane.newAgentSession'), icon: 'robot', action: () => { void startAgentForProject(item.data as Project) } },
      { label: pinLabel(item), icon: 'pin', action: () => projectStore.togglePin(item.orderKey) },
      { label: t('common.moveUp'), icon: 'arrow-up', disabled: row.idx === 0, action: () => moveWithinGroup(row, -1) },
      { label: t('common.moveDown'), icon: 'arrow-down', disabled: row.idx === groupSize - 1, action: () => moveWithinGroup(row, 1) }
    ])
    return
  }
  if (item.type === 'project') {
    const project = item.data as Project
    showMenu(e, [
      { label: t('leftPane.newAgentSession'), icon: 'robot', action: () => { void startAgentForProject(project) } },
      // 该行有会话未读时才出现「全部已读」（清掉该项目 cwd 下所有会话的未读）
      ...(unreadOf(item) > 0
        ? [{
            label: t('contextMenu.markAllAsRead'),
            icon: 'check',
            action: () => { void acpUnreadStore.markAllRead(project.path) }
          }]
        : []),
      // 远程项目：重命名只改显示名（不动锚点路径），但为免误解成「重命名路径」，
      // 与虚拟项目同口径——不提供重命名入口。
      ...(project.remote ? [] : [{ label: t('common.rename'), icon: 'file-text', action: () => startEdit(item) }]),
      { label: pinLabel(item), icon: 'pin', action: () => projectStore.togglePin(item.orderKey) },
      { label: t('common.moveUp'), icon: 'arrow-up', disabled: row.idx === 0, action: () => moveWithinGroup(row, -1) },
      { label: t('common.moveDown'), icon: 'arrow-down', disabled: row.idx === groupSize - 1, action: () => moveWithinGroup(row, 1) },
      { separator: true },
      { label: t('contextMenu.removeFromList'), icon: 'trash', danger: true, action: () => { removingItem.value = { type: 'project', id: project.id, title: project.name, hint: t('leftPane.removeProjectHint') } } }
    ])
  } else if (item.type === 'browser') {
    const bp = item.data as BrowserProject
    // The built-in browser panel can be pinned/unpinned and moved like any
    // other row, but it cannot be renamed or removed.
    if (bp.id === PINNED_BROWSER_PROJECT_ID) {
      showMenu(e, [
        { label: pinLabel(item), icon: 'pin', action: () => projectStore.togglePin(item.orderKey) },
        { label: t('common.moveUp'), icon: 'arrow-up', disabled: row.idx === 0, action: () => moveWithinGroup(row, -1) },
        { label: t('common.moveDown'), icon: 'arrow-down', disabled: row.idx === groupSize - 1, action: () => moveWithinGroup(row, 1) }
      ])
      return
    }
    showMenu(e, [
      { label: t('common.rename'), icon: 'file-text', action: () => startEdit(item) },
      { label: pinLabel(item), icon: 'pin', action: () => projectStore.togglePin(item.orderKey) },
      { label: t('common.moveUp'), icon: 'arrow-up', disabled: row.idx === 0, action: () => moveWithinGroup(row, -1) },
      { label: t('common.moveDown'), icon: 'arrow-down', disabled: row.idx === groupSize - 1, action: () => moveWithinGroup(row, 1) },
      { separator: true },
      { label: t('common.remove'), icon: 'trash', danger: true, action: () => { removingItem.value = { type: 'browser', id: bp.id, title: bp.name, hint: t('leftPane.removeBrowserProjectHint') } } }
    ])
  } else {
    const wp = item.data as WebPage
    showMenu(e, [
      { label: t('common.open'), icon: 'globe', action: () => onItemClick(item) },
      { label: t('contextMenu.copyUrl'), icon: 'copy', action: () => navigator.clipboard.writeText(wp.url) },
      { label: t('common.rename'), icon: 'file-text', action: () => startEdit(item) },
      { label: pinLabel(item), icon: 'pin', action: () => projectStore.togglePin(item.orderKey) },
      { label: t('contextMenu.markAsRead'), icon: 'check', disabled: !wp.hasNotification, action: () => markAsRead(wp) },
      // 「不休眠」：勾选 = 该独立网页的 webview 后台/失焦也不休眠（全速）；
      // 未勾选（默认）= 隐藏/失焦时挂起页面定时器。开关存在 webPageStore（持久化）。
      { label: t('browser.keepAwake'), checked: wp.keepAwake === true, action: () => { void webPageStore.toggleKeepAwake(wp.id) } },
      { label: t('common.moveUp'), icon: 'arrow-up', disabled: row.idx === 0, action: () => moveWithinGroup(row, -1) },
      { label: t('common.moveDown'), icon: 'arrow-down', disabled: row.idx === groupSize - 1, action: () => moveWithinGroup(row, 1) },
      { separator: true },
      { label: t('common.remove'), icon: 'trash', danger: true, action: () => { removingItem.value = { type: 'webpage', id: wp.id, title: wp.title, hint: t('leftPane.removeWebPageHint') } } }
    ])
  }
}

async function markAsRead(wp: WebPage) {
  // Update baseline from any open browser tab matching this URL
  for (const p of projectStore.projects) {
    const tabs = tabStore.getAllTabs(p.id)
    for (const tab of tabs) {
      if (tab.browserUrl === wp.url) {
        await webPageStore.updateBaselineTitle(wp.id, tab.title)
        break
      }
    }
  }
  await webPageStore.markAsRead(wp.id)
}

async function confirmRemove() {
  if (!removingItem.value) return
  if (removingItem.value.type === 'project') {
    // 守卫：虚拟项目永不删除（左栏已不提供入口，这里是最后一道防线）
    if (removingItem.value.id === MIR_WORKSPACE_PROJECT_ID) {
      removingItem.value = null
      return
    }
    await projectStore.removeProject(removingItem.value.id)
  } else if (removingItem.value.type === 'webpage') {
    await webPageStore.removeWebPage(removingItem.value.id)
  } else if (removingItem.value.type === 'browser') {
    projectStore.removeFromOrder('browser:' + removingItem.value.id)
    await browserStore.removeProject(removingItem.value.id)
  }
  removingItem.value = null
}

// Inline editing
const editing = ref(false)
const editingId = ref('')
const editValue = ref('')

function onEditInput(value: string) {
  editValue.value = value
}
function startEdit(item: OrderedItem) {
  // The built-in browser panel keeps its localized label and is not renameable.
  if (item.type === 'browser' && (item.data as BrowserProject).id === PINNED_BROWSER_PROJECT_ID) return
  // Mir 工作区（虚拟项目）同理：名称由 i18n 决定，不提供重命名
  if (isVirtualProject(item)) return
  // 远程项目的路径是本地锚点（改不了），不提供「重命名路径」入口
  if (item.type === 'project' && (item.data as Project).remote) return
  editing.value = true
  editingId.value = item.orderKey
  editValue.value = itemTitle(item)
}

async function commitEdit() {
  const val = editValue.value.trim()
  if (val && editingId.value) {
    const [type, id] = editingId.value.split(':')
    if (type === 'project') {
      await projectStore.renameProject(id, val)
    } else if (type === 'webpage') {
      await webPageStore.renameWebPage(id, val)
    } else if (type === 'browser') {
      await browserStore.renameProject(id, val)
    }
  }
  editing.value = false
}

function cancelEdit() { editing.value = false }
</script>

<style scoped>
.left-pane-inner {
  /* ── 未读角标右缘对齐（全左栏共用一条竖线，零预留）──────────────────────
     规则只有一条：**角标是行的最后一个元素**，所以
         角标右边缘 = 行右内边距（带 1px 边框的行用 padding-right 少 1px 补偿）。
     与有没有 pin / layers / gear / tab 数完全无关，也不需要任何固定宽度尾组。
     v0.3.126 用 --unread-tail-w: 49px 给每行预留尾组宽度、把角标钉在距行右边框
     68px：代价是**没有角标的行也白丢 49px**（日历 / DeepSeek 行的 URL 被提前截断）。
     现在口径是「消除空白 > 角标对齐」：无角标零占位，副标题/URL 一直撑到角标或
     动作按钮，中间只剩行内 gap（9px）。角标内部 min-width + flex 居中，
     1/2/3 位（含 99+）只向左生长，右缘不动。 */
  display: flex;
  flex-direction: column;
  height: 100%;
  background: var(--bg-secondary);
  user-select: none;
}
.left-pane-inner.collapsed {
  padding: 8px 0;
}
.icon-bar {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
}
.icon-bar-btn {
  width: 32px;
  height: 32px;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  border-radius: var(--radius-sm);
  font-size: var(--text-base);
  color: var(--text-secondary);
  position: relative;
}
.icon-bar-btn:hover { background: var(--bg-hover); color: var(--text-primary); }
.icon-bar-btn.active { background: var(--accent-soft); color: var(--accent-strong); }

.left-header {
  display: flex;
  align-items: center;
  height: var(--pane-header-height);
  padding: 8px 10px 4px 18px;
  gap: 6px;
  flex-shrink: 0;
  -webkit-app-region: no-drag;
}
.left-title {
  flex: 1;
  font-size: var(--text-xs);
  line-height: var(--leading-xs);
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--text-faint);
}

.add-wrapper { position: relative; }
.add-dropdown {
  position: absolute;
  top: 100%;
  right: 0;
  margin-top: 6px;
  min-width: 190px;
  background: var(--bg-elevated);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-panel);
  padding: 6px;
  z-index: 100;
  overflow: hidden;
}
.add-dropdown-item {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 10px;
  border-radius: var(--radius-xs);
  font-size: var(--text-sm);
  line-height: var(--leading-sm);
  cursor: pointer;
  white-space: nowrap;
  color: var(--text-primary);
}
.add-dropdown-item:hover { background: var(--bg-hover); }

/* ── 固定区（置顶、不分 Tab）：Mirai 常驻 + 已固定的项目/插件 ──
   与下方 Tab 栏之间用一条 1px var(--border-subtle) 分隔线
   （原 .left-item.section-start 的分组语义挪到这里）。
   固定项多到撑满时内部滚动，不会把下方 Tab / 列表挤没。 */
.left-pinned {
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  padding: 2px 0 3px;
  border-bottom: 1px solid var(--border-subtle);
  max-height: 45%;
  overflow-y: auto;
  scrollbar-gutter: stable;
}

/* ── 项目 / 插件 Tab：纯文字 12px，无胶囊 / 无边框 / 无底色 ── */
.left-tabbar {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 4px 12px 0 18px;
}
.left-tab {
  position: relative;
  padding: 2px 0 5px;
  background: transparent;
  border: none;
  font-family: var(--font-ui);
  font-size: var(--text-xs);
  line-height: var(--leading-xs);
  font-weight: 500;
  color: var(--text-faint);
  cursor: pointer;
  transition: color var(--transition-fast) ease;
}
.left-tab:hover { color: var(--text-secondary); }
.left-tab.active {
  color: var(--text-primary);
  font-weight: 600;
}
.left-tab.active::after {
  content: '';
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  height: 1.5px;
  border-radius: var(--radius-pill);
  background: var(--accent);
}

/* ── 插件 Tab 顶部搜索框：无边框 input，仅 1px 底部 hairline，聚焦变 accent ── */
.left-plugin-search {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px 5px 18px;
}
.left-plugin-search-icon {
  display: inline-flex;
  color: var(--text-faint);
}
.left-plugin-search-input {
  flex: 1;
  min-width: 0;
  padding: 1px 0 3px;
  background: transparent;
  border: none;
  border-bottom: 1px solid var(--border-subtle);
  outline: none;
  font-family: var(--font-ui);
  font-size: var(--text-xs);
  color: var(--text-primary);
}
.left-plugin-search-input::placeholder { color: var(--text-faint); }
.left-plugin-search-input:focus { border-bottom-color: var(--accent); }

.item-list {
  flex: 1;
  overflow-y: auto;
  /* 预留滚动条槽位（main.css 里 ::-webkit-scrollbar 宽 6px）：列表溢出时行宽
     不会再被挤窄 6px。行的右边距 2px + 槽位 6px = 原 8px，行左右缩进不变。 */
  scrollbar-gutter: stable;
  padding: 2px 0 4px;
}
.empty-hint {
  text-align: center;
  color: var(--text-faint);
  font-size: var(--text-sm);
  line-height: 1.6;
  padding: 24px 16px;
}

/* Pin badge (collapsed icon bar) */
.pin-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
  color: var(--accent-strong);
  flex-shrink: 0;
  opacity: 0.85;
}
.icon-bar-btn .pin-badge {
  position: absolute;
  top: 2px;
  right: 2px;
  width: 10px;
  height: 10px;
  color: var(--accent-strong);
}
/* Unread notification count: red pill badge with white digits (like macOS Dock / WeChat).
   尺寸/字重全左栏统一：Mirai 入口行与列表行共用这一份，高度不一会让两枚角标高低不齐。
   min-width + flex 居中；角标是行的最后一个元素（右缘 = 行右内边距），
   保证 1/2/3 位与 99+ 只向左生长，右边缘锚点不变。 */
.item-unread {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 16px;
  height: 16px;
  padding: 0 5px;
  border-radius: var(--radius-pill);
  background: var(--text-danger, #f53f3f);
  color: var(--text-on-accent);
  font-size: var(--text-3xs);
  font-weight: 700;
  line-height: 1;
  flex-shrink: 0;
  font-variant-numeric: tabular-nums;
}
.icon-bar-btn .icon-unread {
  position: absolute;
  right: 0;
  bottom: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 13px;
  height: 12px;
  padding: 0 3px;
  border: 1px solid var(--bg-secondary);
  border-radius: var(--radius-pill);
  background: var(--text-danger, #f53f3f);
  color: var(--text-on-accent);
  font-size: var(--text-4xs);
  font-weight: 700;
  line-height: 1;
  font-variant-numeric: tabular-nums;
  pointer-events: none;
}

/* Modals */
.modal-overlay {
  position: fixed;
  inset: 0;
  background: var(--overlay);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 200;
  backdrop-filter: blur(6px);
}
.modal {
  background: var(--bg-secondary);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-xl);
  padding: 24px;
  min-width: 400px;
  box-shadow: var(--shadow-3);
}
.modal-title { font-size: var(--text-lg); line-height: var(--leading-lg); font-weight: 600; margin-bottom: 16px; }
.modal-field { margin-bottom: 14px; }
.modal-label { display: block; font-size: var(--text-xs); color: var(--text-secondary); margin-bottom: 6px; }
.modal-input {
  width: 100%;
  padding: 7px 12px;
  font-size: var(--text-md);
  background: var(--bg-tertiary);
  border: 1px solid var(--border-color);
  color: var(--text-primary);
  border-radius: var(--radius-sm);
  box-sizing: border-box;
}
.modal-input:focus { border-color: var(--accent); box-shadow: 0 0 0 2px var(--accent-soft); }
.modal-actions {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
  margin-top: 20px;
}
.remote-form-error {
  font-size: var(--text-xs);
  color: var(--danger, var(--text-primary));
  margin-bottom: 8px;
  word-break: break-word;
}
/* 跳板机链：纯文字折叠标题 + 紧凑多跳行（复用 modal-input / path-row，不引入新视觉） */
.remote-hop-toggle {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 0;
  margin-bottom: 6px;
  background: none;
  border: none;
  color: var(--text-secondary);
  font-size: var(--text-xs);
  cursor: pointer;
}
.remote-hop-toggle:hover {
  color: var(--text-primary);
}
.remote-hop-row {
  margin-bottom: 6px;
}
.remote-hop-row .remote-hop-user {
  max-width: 110px;
}
.remote-hop-row .remote-hop-port {
  max-width: 70px;
}
.remote-hop-row2 {
  margin-top: 6px;
  align-items: center;
}
.remote-hop-remove,
.remote-hop-add {
  padding: 0;
  background: none;
  border: none;
  color: var(--text-secondary);
  font-size: var(--text-xs);
  cursor: pointer;
  white-space: nowrap;
}
.remote-hop-remove:hover:not(:disabled),
.remote-hop-add:hover:not(:disabled) {
  color: var(--text-primary);
}
.remote-hop-add:disabled {
  color: var(--text-faint);
  cursor: default;
}
.remote-hop-add-line {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 4px;
}
.remote-hop-note {
  font-size: var(--text-3xs, var(--text-xs));
  line-height: 1.5;
  color: var(--text-faint);
  margin-bottom: 4px;
}
.path-row {
  display: flex;
  gap: 8px;
}
.path-row .modal-input {
  flex: 1;
}
.btn-small {
  padding: 6px 12px;
  font-size: var(--text-sm);
  white-space: nowrap;
}
/* Mirai 入口行：与项目/插件行同一套紧凑规格（26px、无边框、无底色），
   常驻固定区首位。这一行不生成图钉按钮（模板里没有该节点）——Mirai 永远固定。 */
.left-remote-wrap {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 1px 2px 1px 8px;
  padding: 3px 10px;
  min-height: 26px;
  border-radius: var(--radius-sm);
  color: var(--text-primary);
  cursor: pointer;
  transition: background var(--transition-fast) ease;
}
.left-remote-wrap:hover {
  background: var(--bg-hover);
}
.left-remote-wrap.active {
  background: var(--accent-soft);
}
.mir-avatar-wrap {
  position: relative;
  width: 18px;
  height: 18px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  color: var(--accent-strong);
  transition: color var(--transition-fast) ease;
}
.left-remote-wrap.active .mir-avatar-wrap {
  color: var(--accent-strong);
}
.mir-avatar {
  display: block;
}
.remote-name {
  flex: 1;
  min-width: 0;
  font-family: var(--font-ui);
  font-size: var(--text-sm);
  font-weight: 500;
  line-height: 1.35;
  color: var(--text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.left-remote-wrap.active .remote-name {
  font-weight: 600;
}
/* 会话未读 pill：与列表行 .item-unread 同色同尺寸（红色来自 .item-unread），
   不单独压高度——压到 15px 会与列表行角标高低不齐（垂直居中也就不一致）。 */
.remote-unread {
  flex-shrink: 0;
  align-self: center;
}
/* Mirai 行尾图标组（layers + 齿轮）：**不预留宽度**，gap 恢复 9px
   （v0.3.126 为了塞进 48px 尾组把 gap 压到 4px）。flex-shrink: 0 → 角标位数
   变化挤不动图标组；没角标时 remote-name 的 flex:1 把它顶到最右
   （齿轮右缘 = 行右内边距，比 v0.3.126 只右移 1px，来自右边框 padding 补偿）。 */
.left-remote-actions {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}
.left-remote-action {
  position: relative;
  flex-shrink: 0;
  width: 18px;
  height: 18px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-xs);
  border: 1px solid transparent;
  color: var(--text-secondary);
  cursor: pointer;
  transition: background var(--transition-fast) ease, color var(--transition-fast) ease, border-color var(--transition-fast) ease;
}
.left-remote-action:hover {
  background: var(--bg-tertiary);
  color: var(--text-primary);
}
.left-remote-action.active {
  background: var(--accent-soft);
  color: var(--accent-strong);
  border-color: var(--accent);
}
.left-remote-action.active:hover {
  background: var(--accent-soft);
  color: var(--accent-strong);
  border-color: var(--accent);
}
.left-remote-action-badge {
  position: absolute;
  top: -3px;
  right: -3px;
  min-width: 13px;
  height: 13px;
  padding: 0 3px;
  border-radius: var(--radius-pill);
  background: var(--accent);
  color: var(--text-on-accent);
  font-size: var(--text-3xs);
  font-weight: 600;
  line-height: 13px;
  text-align: center;
  font-variant-numeric: tabular-nums;
  pointer-events: none;
}
.left-remote-gear {
  flex-shrink: 0;
  width: 18px;
  height: 18px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-xs);
  color: var(--text-secondary);
  cursor: pointer;
  transition: background var(--transition-fast) ease, color var(--transition-fast) ease;
}
.left-remote-gear:hover {
  background: var(--bg-tertiary);
  color: var(--text-primary);
}
.left-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  flex-shrink: 0;
  padding: 8px 8px 10px;
  border-top: 1px solid var(--border-subtle);
}
.left-footer-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 1;
  min-width: 0;
}
.left-settings-btn,
.left-plugins-btn {
  display: flex;
  align-items: center;
  gap: 9px;
  flex: 1;
  min-width: 0;
  min-height: 32px;
  padding: 5px 10px;
  border-radius: var(--radius-sm);
  color: var(--text-secondary);
  font-family: var(--font-ui);
  font-size: var(--text-sm);
  line-height: var(--leading-sm);
  font-weight: 500;
  cursor: pointer;
  overflow: hidden;
  transition: background var(--transition-fast) ease, color var(--transition-fast) ease;
}
.left-settings-icon,
.left-plugins-icon {
  width: 20px;
  height: 20px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}
.left-settings-label,
.left-plugins-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.left-settings-btn:hover,
.left-plugins-btn:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}
.left-version-pill {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex-shrink: 0;
  max-width: 118px;
  height: 28px;
  padding: 0 8px;
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-faint);
  font-family: var(--font-mono);
  font-size: var(--text-2xs);
  line-height: 1;
  cursor: pointer;
  overflow: hidden;
  transition: background var(--transition-fast) ease, color var(--transition-fast) ease, border-color var(--transition-fast) ease;
}
.left-version-pill .pill-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.left-version-pill.is-idle:hover {
  background: var(--bg-hover);
  color: var(--text-secondary);
  border-color: var(--border-subtle);
}
.left-version-pill.is-checking {
  color: var(--text-secondary);
  background: var(--bg-tertiary);
  cursor: default;
}
.left-version-pill.is-up-to-date {
  color: var(--text-success);
  background: var(--success-soft);
}
.left-version-pill.is-available {
  color: var(--text-accent);
  background: var(--accent-soft);
}
.left-version-pill.is-downloading {
  color: var(--text-accent);
  background: var(--accent-soft);
  cursor: default;
}
.left-version-pill.is-ready {
  color: var(--text-accent);
  background: var(--accent-soft);
  border-color: color-mix(in srgb, var(--text-accent) 28%, transparent);
}
.left-version-pill.is-ready:hover {
  border-color: color-mix(in srgb, var(--text-accent) 50%, transparent);
}
.left-version-pill.is-ready.is-auto {
  color: var(--text-success);
  background: var(--success-soft);
  border-color: color-mix(in srgb, var(--text-success) 28%, transparent);
}
.left-version-pill.is-ready.is-auto:hover {
  border-color: color-mix(in srgb, var(--text-success) 50%, transparent);
}
.left-version-pill.is-error {
  color: var(--text-danger);
  background: var(--danger-soft);
}
.pill-spinner {
  width: 10px;
  height: 10px;
  flex-shrink: 0;
  border-radius: 50%;
  border: 1.5px solid color-mix(in srgb, var(--text-secondary) 28%, transparent);
  border-top-color: var(--text-secondary);
  animation: pill-spin 0.8s linear infinite;
}
.pill-dot {
  width: 6px;
  height: 6px;
  flex-shrink: 0;
  border-radius: 50%;
  background: currentColor;
  animation: pill-pulse 1.8s ease-in-out infinite;
}
.pill-progress {
  position: absolute;
  left: 0;
  bottom: 0;
  height: 1.5px;
  background: var(--accent);
  transition: width 0.2s ease;
}
@keyframes pill-spin {
  to {
    transform: rotate(360deg);
  }
}
@keyframes pill-pulse {
  0%, 100% {
    opacity: 1;
    transform: scale(1);
  }
  50% {
    opacity: 0.45;
    transform: scale(0.78);
  }
}
</style>