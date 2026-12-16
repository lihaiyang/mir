import i18n from '../i18n'
import TerminalTab from '../components/center/TerminalTab.vue'
import EditorTab from '../components/center/EditorTab.vue'
import FileTab from '../components/center/FileTab.vue'
import DiffTab from '../components/center/DiffTab.vue'
import GitGraphTab from '../components/center/GitGraphTab.vue'
import BrowserTab from '../components/center/BrowserTab.vue'
import SettingsTab from '../components/SettingsTab.vue'
import PluginManager from '../components/PluginManager.vue'
import FileTreeRight from '../components/right/FileTreeRight.vue'
import GitPanel from '../components/right/GitPanel.vue'
import SearchPanel from '../components/right/SearchPanel.vue'
import AcpChatTab from '../components/center/AcpChatTab.vue'
import WorkflowTab from '../components/center/WorkflowTab.vue'
import { registerTabType, registerRightPanel } from './registries'

let registered = false

export function registerBuiltin(): void {
  if (registered) return
  registered = true

  const t = i18n.global.t.bind(i18n.global)

  registerTabType({
    type: 'terminal',
    component: TerminalTab,
    icon: 'terminal',
    defaultTitle: () => t('tab.terminal'),
    showInToolbar: true
  })
  registerTabType({
    type: 'editor',
    component: EditorTab,
    icon: 'file-text',
    defaultTitle: () => t('tab.fileEditor'),
    showInToolbar: true
  })
  registerTabType({
    type: 'browser',
    component: BrowserTab,
    icon: 'globe',
    defaultTitle: () => t('tab.browser'),
    showInToolbar: true
  })
  registerTabType({
    type: 'file',
    component: FileTab,
    icon: 'file',
    defaultTitle: () => t('tab.file')
  })
  registerTabType({
    type: 'diff',
    component: DiffTab,
    icon: 'diff',
    defaultTitle: 'Diff'
  })
  registerTabType({
    type: 'git-graph',
    component: GitGraphTab,
    icon: 'git-branch',
    defaultTitle: () => t('git.graphTitle')
  })
  registerTabType({
    type: 'settings',
    component: SettingsTab,
    icon: 'settings',
    defaultTitle: 'Settings'
  })
  registerTabType({
    type: 'plugin-manager',
    component: PluginManager,
    icon: 'plugin',
    defaultTitle: () => t('plugins.title')
  })
  registerTabType({
    type: 'acp-chat',
    component: AcpChatTab,
    icon: 'robot',
    defaultTitle: () => t('acp.chatTab'),
    showInToolbar: true
  })
  registerTabType({
    type: 'workflow',
    component: WorkflowTab,
    icon: 'activity',
    defaultTitle: () => t('acp.workflowTab', 'Workflow'),
    showInToolbar: true
  })

  registerRightPanel({
    id: 'files',
    label: () => t('rightPane.files'),
    icon: 'folder',
    component: FileTreeRight
  })
  registerRightPanel({
    id: 'git',
    label: () => t('rightPane.git'),
    icon: 'git-branch',
    component: GitPanel
  })
  registerRightPanel({
    id: 'search',
    label: () => t('rightPane.search'),
    icon: 'search',
    component: SearchPanel
  })
  // 注意：会话历史入口已改为「全局会话浮层」（composables/useSessionHistoryPopover + AcpSessionHistoryOverlay），
  // 不再注册右栏 'acp-agents' 面板（v0.3.130 的注册是错位入口，历史列表改由左栏菜单 + 工作区顶栏「会话 (N)」打开）。
}
