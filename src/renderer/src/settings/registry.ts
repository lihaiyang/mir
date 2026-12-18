import { ACCENT_SWATCHES } from '../stores/settings'
import type { Settings } from '../stores/settings'
import type { SettingsRoute } from '../stores/ui'
import { APP_ICON_SETTINGS, appIconLabelKey } from '@shared/appIcon'

export type SettingControlKind = 'switch' | 'select' | 'number' | 'text' | 'link'

export interface SettingSelectOption {
  value: string
  labelKey?: string
  label?: string
}

export interface SettingRegistryItem {
  /** Unique setting id, used for highlight pulse & scroll-into-view */
  id: string
  /** Target SettingsShell route */
  route: SettingsRoute
  /** Group i18n key for breadcrumb display */
  groupKey: string
  /** Route i18n key for breadcrumb display */
  routeTitleKey: string
  /** Setting display title i18n key */
  titleKey: string
  /** Optional description i18n key */
  descKey?: string
  /** Optional key inside Settings store when inline-editable */
  settingKey?: keyof Settings
  /** Control type when rendered inside search results */
  control: SettingControlKind
  /** Options for select control */
  options?: SettingSelectOption[]
  /** Number bounds for number control */
  min?: number
  max?: number
  step?: number
  /** Placeholder for text control */
  placeholder?: string
  /** Search keywords: Chinese, English, pinyin initials & synonyms */
  keywords: string[]
}

const RESET_DOMAIN_IDS = [
  'appearance',
  'workspace',
  'browser',
  'shortcuts',
  'general',
  'all'
] as const

const RESET_DOMAIN_TITLE_KEYS: Record<(typeof RESET_DOMAIN_IDS)[number], string> = {
  appearance: 'settingsV2.system.resetAppearance',
  workspace: 'settingsV2.system.resetWorkspace',
  browser: 'settingsV2.system.resetBrowser',
  shortcuts: 'settingsV2.system.resetShortcuts',
  general: 'settingsV2.system.resetGeneral',
  all: 'settingsV2.system.resetAll'
}

const RESET_DOMAIN_DESC_KEYS: Record<(typeof RESET_DOMAIN_IDS)[number], string> = {
  appearance: 'settingsV2.system.resetAppearanceDesc',
  workspace: 'settingsV2.system.resetWorkspaceDesc',
  browser: 'settingsV2.system.resetBrowserDesc',
  shortcuts: 'settingsV2.system.resetShortcutsDesc',
  general: 'settingsV2.system.resetGeneralDesc',
  all: 'settingsV2.system.resetAllDesc'
}

/** One entry per reset domain so each search hit scrolls to its own row. */
const RESET_DOMAIN_ITEMS: SettingRegistryItem[] = RESET_DOMAIN_IDS.map((domain) => ({
  id: `system.reset.${domain}`,
  route: 'system' as SettingsRoute,
  groupKey: 'settingsV2.groups.system',
  routeTitleKey: 'settingsV2.nav.system',
  titleKey: RESET_DOMAIN_TITLE_KEYS[domain],
  descKey: RESET_DOMAIN_DESC_KEYS[domain],
  control: 'link' as const,
  keywords: [
    'reset',
    'default',
    'restore',
    'chongzhi',
    'cz',
    'huifu',
    '重置',
    '恢复默认',
    domain
  ]
}))

export const SETTINGS_REGISTRY: SettingRegistryItem[] = [
  // ── Overview & health ──
  {
    id: 'overview.aiEngine',
    route: 'overview',
    groupKey: 'settingsV2.groups.overview',
    routeTitleKey: 'settingsV2.nav.overview',
    titleKey: 'settingsV2.overview.aiEngine',
    descKey: 'settingsV2.registry.aiModelsDesc',
    control: 'link',
    keywords: ['overview', 'health', 'gailan', 'gl', 'jiankang', 'jk', '概览', '健康', 'ai', 'engine', 'model', 'moxing']
  },
  {
    id: 'overview.mcpServers',
    route: 'overview',
    groupKey: 'settingsV2.groups.overview',
    routeTitleKey: 'settingsV2.nav.overview',
    titleKey: 'settingsV2.overview.mcpServers',
    descKey: 'settingsV2.registry.aiMcpDesc',
    control: 'link',
    keywords: ['overview', 'health', 'gailan', 'gl', 'jiankang', 'jk', '概览', '健康', 'mcp', 'server', 'fuwu']
  },
  {
    id: 'overview.remoteChannels',
    route: 'overview',
    groupKey: 'settingsV2.groups.overview',
    routeTitleKey: 'settingsV2.nav.overview',
    titleKey: 'settingsV2.overview.remoteChannels',
    descKey: 'settingsV2.overview.remoteChannelsDesc',
    control: 'link',
    keywords: ['overview', 'health', 'gailan', 'gl', 'jiankang', 'jk', '概览', '健康', 'remote', 'channel', 'qq', 'feishu', 'wechat', 'yuancheng', '远程', '通道', '在线']
  },
  {
    id: 'overview.extensions',
    route: 'overview',
    groupKey: 'settingsV2.groups.overview',
    routeTitleKey: 'settingsV2.nav.overview',
    titleKey: 'settingsV2.overview.extensions',
    descKey: 'settingsV2.registry.pluginsDesc',
    control: 'link',
    keywords: ['overview', 'health', 'gailan', 'gl', 'jiankang', 'jk', '概览', '健康', 'plugin', 'extension', 'chajian', '插件', '扩展']
  },
  {
    id: 'overview.appUpdate',
    route: 'overview',
    groupKey: 'settingsV2.groups.overview',
    routeTitleKey: 'settingsV2.nav.overview',
    titleKey: 'settingsV2.overview.appUpdate',
    descKey: 'settingsV2.system.hotUpdateDesc',
    control: 'link',
    keywords: ['overview', 'health', 'gailan', 'gl', 'jiankang', 'jk', '概览', '健康', 'update', 'version', 'gengxin', 'gx', 'banben', '更新', '版本', '热更新']
  },
  {
    id: 'overview.theme',
    route: 'overview',
    groupKey: 'settingsV2.groups.overview',
    routeTitleKey: 'settingsV2.nav.overview',
    titleKey: 'settingsV2.overview.quickTogglesTitle',
    descKey: 'settingsV2.overview.quickThemeDesc',
    settingKey: 'theme',
    control: 'select',
    options: [
      { value: 'dark', labelKey: 'settings.dark' },
      { value: 'light', labelKey: 'settings.light' }
    ],
    keywords: ['overview', 'quick', 'gailan', 'gl', 'changyong', '概览', '常用', 'theme', 'zhuti', 'zt', '主题', '深色', '浅色']
  },
  {
    id: 'overview.language',
    route: 'overview',
    groupKey: 'settingsV2.groups.overview',
    routeTitleKey: 'settingsV2.nav.overview',
    titleKey: 'settings.language',
    descKey: 'settingsV2.general.languageDesc',
    settingKey: 'language',
    control: 'select',
    options: [
      { value: 'zh-CN', labelKey: 'settingsV2.language.zhCN' },
      { value: 'en', labelKey: 'settingsV2.language.en' }
    ],
    keywords: ['overview', 'quick', 'gailan', 'gl', 'changyong', '概览', '常用', 'language', 'yuyan', 'yy', '语言']
  },
  {
    id: 'overview.autoUpdate',
    route: 'overview',
    groupKey: 'settingsV2.groups.overview',
    routeTitleKey: 'settingsV2.nav.overview',
    titleKey: 'settings.autoUpdate',
    descKey: 'settingsV2.system.autoUpdateDesc',
    settingKey: 'autoUpdate',
    control: 'switch',
    keywords: ['overview', 'quick', 'gailan', 'gl', 'changyong', '概览', '常用', 'update', 'autoupdate', 'gengxin', 'gx', '自动更新']
  },
  {
    id: 'overview.toasts',
    route: 'overview',
    groupKey: 'settingsV2.groups.overview',
    routeTitleKey: 'settingsV2.nav.overview',
    titleKey: 'settings.showNotificationToasts',
    descKey: 'settings.showNotificationToastsDesc',
    settingKey: 'showNotificationToasts',
    control: 'switch',
    keywords: ['overview', 'quick', 'gailan', 'gl', 'changyong', '概览', '常用', 'toast', 'notification', 'tongzhi', 'tz', '通知', '弹窗']
  },

  // ── General ──
  {
    id: 'general.language',
    route: 'general',
    groupKey: 'settingsV2.groups.generalAppearance',
    routeTitleKey: 'settingsV2.nav.general',
    titleKey: 'settings.language',
    descKey: 'settingsV2.general.languageDesc',
    settingKey: 'language',
    control: 'select',
    options: [
      { value: 'zh-CN', labelKey: 'settingsV2.language.zhCN' },
      { value: 'en', labelKey: 'settingsV2.language.en' }
    ],
    keywords: ['language', 'locale', 'yuyan', 'yy', '中文', '英文', 'english', 'lang', '语言']
  },
  {
    id: 'general.startupPage',
    route: 'general',
    groupKey: 'settingsV2.groups.generalAppearance',
    routeTitleKey: 'settingsV2.nav.general',
    titleKey: 'settings.startupPage',
    descKey: 'settings.startupPageDesc',
    control: 'link',
    keywords: ['startup', 'launch', 'qidong', 'qd', '启动', '开机', '默认页面', '首页', 'restore', 'welcome']
  },
  {
    id: 'general.showNotificationToasts',
    route: 'general',
    groupKey: 'settingsV2.groups.generalAppearance',
    routeTitleKey: 'settingsV2.nav.general',
    titleKey: 'settings.showNotificationToasts',
    descKey: 'settings.showNotificationToastsDesc',
    settingKey: 'showNotificationToasts',
    control: 'switch',
    keywords: ['toast', 'notification', 'tongzhi', 'tz', 'tanchuang', '气泡', '通知', '弹窗', '消息']
  },
  {
    id: 'general.defaultBrowser',
    route: 'general',
    groupKey: 'settingsV2.groups.generalAppearance',
    routeTitleKey: 'settingsV2.nav.general',
    titleKey: 'settings.defaultBrowser',
    descKey: 'settings.defaultBrowserDesc',
    control: 'link',
    keywords: ['default', 'browser', 'morenliulanqi', 'mrllq', '默认浏览器', 'http', 'https']
  },

  // ── Appearance ──
  {
    id: 'appearance.theme',
    route: 'appearance',
    groupKey: 'settingsV2.groups.generalAppearance',
    routeTitleKey: 'settingsV2.nav.appearance',
    titleKey: 'settings.theme',
    descKey: 'settings.themeDesc',
    control: 'link',
    keywords: ['theme', 'dark', 'light', 'zhuti', 'zt', 'pifu', '主题', '皮肤', '深色', '浅色', '暗黑', '配色', 'obsidian', 'tokyo', 'everforest', 'catppuccin']
  },
  {
    id: 'appearance.accentColor',
    route: 'appearance',
    groupKey: 'settingsV2.groups.generalAppearance',
    routeTitleKey: 'settingsV2.nav.appearance',
    titleKey: 'settings.accentColor',
    descKey: 'settingsV2.appearance.accentDesc',
    settingKey: 'accentColor',
    control: 'select',
    options: [
      { value: 'default', labelKey: 'settings.accentDefault' },
      ...ACCENT_SWATCHES.map((sw) => ({ value: sw.id as string, labelKey: sw.labelKey }))
    ],
    keywords: ['accent', 'color', 'qiangdiaose', 'qds', 'yanse', '强调色', '主题色', '颜色']
  },
  {
    id: 'appearance.fontSize',
    route: 'appearance',
    groupKey: 'settingsV2.groups.generalAppearance',
    routeTitleKey: 'settingsV2.nav.appearance',
    titleKey: 'settings.uiFontSize',
    descKey: 'settingsV2.appearance.fontSizeDesc',
    settingKey: 'fontSize',
    control: 'number',
    min: 10,
    max: 24,
    keywords: ['font', 'fontsize', 'ziti', 'zihao', 'zh', 'zt', '字体', '字号', '缩放', '大小']
  },
  {
    id: 'appearance.showPanelIcons',
    route: 'appearance',
    groupKey: 'settingsV2.groups.generalAppearance',
    routeTitleKey: 'settingsV2.nav.appearance',
    titleKey: 'settings.showPanelIcons',
    descKey: 'settingsV2.appearance.panelIconsDesc',
    settingKey: 'showPanelIcons',
    control: 'switch',
    keywords: ['icon', 'panel', 'tubiao', 'tb', 'mianban', '图标', '面板', '侧边栏']
  },
  {
    id: 'appearance.showMessageTimestamps',
    route: 'appearance',
    groupKey: 'settingsV2.groups.generalAppearance',
    routeTitleKey: 'settingsV2.nav.appearance',
    titleKey: 'settings.showMessageTimestamps',
    descKey: 'settingsV2.appearance.messageTimestampsDesc',
    settingKey: 'showMessageTimestamps',
    control: 'switch',
    keywords: [
      'timestamp',
      'time',
      'message',
      'clock',
      'shijian',
      'shijianchuo',
      'xiaoxi',
      '时间',
      '时间戳',
      '消息时间',
      '时间显示'
    ]
  },
  {
    id: 'appearance.statusStyle',
    route: 'appearance',
    groupKey: 'settingsV2.groups.generalAppearance',
    routeTitleKey: 'settingsV2.nav.appearance',
    titleKey: 'settings.statusStyle',
    descKey: 'settingsV2.appearance.statusStyleDesc',
    settingKey: 'statusStyle',
    control: 'select',
    options: [
      { value: 'capsule', labelKey: 'settingsV2.appearance.statusStyleCapsule' },
      { value: 'dotText', labelKey: 'settingsV2.appearance.statusStyleDotText' },
      { value: 'bar', labelKey: 'settingsV2.appearance.statusStyleBar' }
    ],
    keywords: [
      'status',
      'style',
      'dot',
      'badge',
      'capsule',
      'bar',
      'zhuangtai',
      'ztyangshi',
      'yangshi',
      'ys',
      'xiaoyuandian',
      'ks',
      '状态',
      '状态样式',
      '圆点',
      '胶囊',
      '色条',
      '列表'
    ]
  },
  {
    id: 'appearance.appIcon',
    route: 'appearance',
    groupKey: 'settingsV2.groups.generalAppearance',
    routeTitleKey: 'settingsV2.nav.appearance',
    titleKey: 'settings.appIcon',
    descKey: 'settingsV2.appearance.appIconDesc',
    settingKey: 'appIcon',
    control: 'select',
    // 原版 + 11 个色彩变体；选项顺序与 AppearancePage 缩略图一致
    options: APP_ICON_SETTINGS.map((id) => ({ value: id, labelKey: appIconLabelKey(id) })),
    keywords: [
      'icon',
      'app icon',
      'dock',
      'logo',
      'color',
      'colour',
      'tubiao',
      'tb',
      'gitubiao',
      'yingyongtubiao',
      'yanse',
      'peise',
      '图标',
      '应用图标',
      '配色',
      '颜色',
      'logo 颜色',
      'logo color'
    ]
  },

  // ── Shortcuts ──
  {
    id: 'shortcuts.all',
    route: 'shortcuts',
    groupKey: 'settingsV2.groups.generalAppearance',
    routeTitleKey: 'settingsV2.nav.shortcuts',
    titleKey: 'settings.shortcuts',
    descKey: 'settingsV2.shortcuts.subtitle',
    control: 'link',
    keywords: ['shortcut', 'keybinding', 'hotkey', 'kuaijiejian', 'kjj', 'anjian', '快捷键', '热键', '键盘', 'command', 'ctrl']
  },

  // ── Editor & Git ──
  {
    id: 'editor.autoSaveInterval',
    route: 'editor-git',
    groupKey: 'settingsV2.groups.workspaceTools',
    routeTitleKey: 'settingsV2.nav.editorGit',
    titleKey: 'settings.autoSave',
    descKey: 'settingsV2.editorGit.autoSaveDesc',
    settingKey: 'autoSaveInterval',
    control: 'number',
    min: 0,
    max: 60,
    keywords: ['autosave', 'save', 'zidongbaocun', 'zdbc', '自动保存', '保存', '编辑器']
  },
  {
    id: 'editor.wordWrap',
    route: 'editor-git',
    groupKey: 'settingsV2.groups.workspaceTools',
    routeTitleKey: 'settingsV2.nav.editorGit',
    titleKey: 'settings.wordWrap',
    descKey: 'settingsV2.editorGit.wordWrapDesc',
    settingKey: 'editorWordWrap',
    control: 'select',
    options: [
      { value: 'off', labelKey: 'settings.wordWrapOff' },
      { value: 'on', labelKey: 'settings.wordWrapOn' },
      { value: 'wordWrapColumn', labelKey: 'settings.wordWrapColumn' },
      { value: 'bounded', labelKey: 'settings.wordWrapBounded' }
    ],
    keywords: ['wrap', 'wordwrap', 'huanhang', 'hh', 'zhehang', '自动换行', '折行', '换行']
  },
  {
    id: 'editor.wordWrapColumn',
    route: 'editor-git',
    groupKey: 'settingsV2.groups.workspaceTools',
    routeTitleKey: 'settingsV2.nav.editorGit',
    titleKey: 'settings.wordWrapColumn',
    descKey: 'settingsV2.editorGit.wordWrapColumnDesc',
    settingKey: 'editorWordWrapColumn',
    control: 'number',
    min: 20,
    max: 500,
    keywords: ['column', 'wrap', 'liekuan', 'huanhangkuan', '列宽', '换行宽']
  },
  {
    id: 'editor.markdownViewMode',
    route: 'editor-git',
    groupKey: 'settingsV2.groups.workspaceTools',
    routeTitleKey: 'settingsV2.nav.editorGit',
    titleKey: 'settings.markdownViewMode',
    descKey: 'settingsV2.editorGit.markdownViewModeDesc',
    settingKey: 'markdownViewMode',
    control: 'select',
    options: [
      { value: 'edit', labelKey: 'editor.viewModeEdit' },
      { value: 'split', labelKey: 'editor.viewModeSplit' },
      { value: 'preview', labelKey: 'editor.viewModePreview' }
    ],
    keywords: [
      'markdown',
      'md',
      'preview',
      'split',
      'view mode',
      'yulan',
      'yl',
      'fenlan',
      'bianji',
      '预览',
      '分栏',
      '编辑',
      '视图模式',
      '文档'
    ]
  },
  {
    id: 'git.executable',
    route: 'editor-git',
    groupKey: 'settingsV2.groups.workspaceTools',
    routeTitleKey: 'settingsV2.nav.editorGit',
    titleKey: 'settings.gitExecutablePath',
    descKey: 'settingsV2.editorGit.gitPathDesc',
    settingKey: 'gitExecutable',
    control: 'text',
    placeholder: 'git',
    keywords: ['git', 'path', 'lujing', 'lj', '版本控制', '路径', '可执行文件']
  },

  // ── Terminal ──
  {
    id: 'terminal.shell',
    route: 'terminal',
    groupKey: 'settingsV2.groups.workspaceTools',
    routeTitleKey: 'settingsV2.nav.terminal',
    titleKey: 'settings.shellPath',
    descKey: 'settingsV2.terminal.shellDesc',
    settingKey: 'terminalShell',
    control: 'text',
    placeholder: '/bin/zsh',
    keywords: ['shell', 'zsh', 'bash', 'fish', 'zhongduan', 'zd', '终端', '命令行', '路径']
  },
  {
    id: 'terminal.fontSize',
    route: 'terminal',
    groupKey: 'settingsV2.groups.workspaceTools',
    routeTitleKey: 'settingsV2.nav.terminal',
    titleKey: 'settings.terminalFontSize',
    descKey: 'settingsV2.terminal.fontSizeDesc',
    settingKey: 'terminalFontSize',
    control: 'number',
    min: 8,
    max: 24,
    keywords: ['terminal', 'font', 'ziti', 'zihao', 'zhongduanzihao', '终端字号', '字体', '字号']
  },

  // ── Browser ──
  {
    id: 'browser.homeUrl',
    route: 'browser',
    groupKey: 'settingsV2.groups.workspaceTools',
    routeTitleKey: 'settingsV2.nav.browser',
    titleKey: 'settings.browserHomeUrl',
    descKey: 'settingsV2.browser.homeDesc',
    settingKey: 'browserHomeUrl',
    control: 'text',
    placeholder: 'https://...',
    keywords: ['browser', 'home', 'homepage', 'zhuye', 'shouye', 'liulanqi', 'llq', '主页', '首页', '浏览器']
  },
  {
    id: 'browser.searchEngine',
    route: 'browser',
    groupKey: 'settingsV2.groups.workspaceTools',
    routeTitleKey: 'settingsV2.nav.browser',
    titleKey: 'settings.searchEngine',
    descKey: 'settingsV2.browser.searchEngineDesc',
    settingKey: 'defaultSearchEngine',
    control: 'text',
    placeholder: 'https://www.google.com/search?q=',
    keywords: ['search', 'engine', 'google', 'baidu', 'bing', 'sousuo', 'yinqing', 'ssyq', '搜索引擎', '百度', '谷歌']
  },
  {
    id: 'browser.showBookmarksBar',
    route: 'browser',
    groupKey: 'settingsV2.groups.workspaceTools',
    routeTitleKey: 'settingsV2.nav.browser',
    titleKey: 'settings.showBookmarksBar',
    settingKey: 'showBookmarksBar',
    control: 'switch',
    keywords: ['bookmark', 'shuqian', 'sq', '书签栏', '书签']
  },
  {
    id: 'browser.openBookmarksInNewTab',
    route: 'browser',
    groupKey: 'settingsV2.groups.workspaceTools',
    routeTitleKey: 'settingsV2.nav.browser',
    titleKey: 'settings.openBookmarksInNewTab',
    settingKey: 'openBookmarksInNewTab',
    control: 'switch',
    keywords: ['bookmark', 'newtab', 'shuqian', 'xinbiaoqian', '新标签页', '书签']
  },
  {
    id: 'browser.verticalTabs',
    route: 'browser',
    groupKey: 'settingsV2.groups.workspaceTools',
    routeTitleKey: 'settingsV2.nav.browser',
    titleKey: 'settings.browserVerticalTabs',
    settingKey: 'browserVerticalTabs',
    control: 'switch',
    keywords: ['vertical', 'tabs', 'chuizhi', 'czbq', '垂直标签', '标签页', '侧边标签']
  },
  {
    id: 'browser.mirWorkspaceMaxTabs',
    route: 'browser',
    groupKey: 'settingsV2.groups.workspaceTools',
    routeTitleKey: 'settingsV2.nav.browser',
    titleKey: 'settingsV2.browser.mirWorkspaceMaxTabs',
    descKey: 'settingsV2.browser.mirWorkspaceMaxTabsDesc',
    settingKey: 'mirWorkspaceMaxTabs',
    control: 'number',
    min: 0,
    max: 50,
    step: 1,
    keywords: ['mir', 'workspace', 'tab', 'limit', 'max', 'lru', 'gongzuoqu', 'biaoqian', 'shangxian', '工作区', '标签上限', '淘汰']
  },

  // ── AI & Engine (heavy modules) ──
  {
    id: 'ai.models',
    route: 'ai.models',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiModels',
    titleKey: 'settingsV2.nav.aiModels',
    descKey: 'settingsV2.registry.aiModelsDesc',
    control: 'link',
    keywords: ['model', 'harness', 'api', 'key', 'apikey', 'deepseek', 'openai', 'claude', 'llm', 'moxing', 'mx', 'miyao', '模型', '密钥', '接口']
  },
  {
    id: 'ai.agents',
    route: 'ai.agents',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiAgents',
    titleKey: 'settingsV2.nav.aiAgents',
    descKey: 'settingsV2.registry.aiAgentsDesc',
    control: 'link',
    keywords: ['acp', 'agent', 'pi', 'codex', 'claude', 'zhinengti', 'znt', 'daili', '智能体', '代理', '权限', 'permission']
  },
  {
    id: 'ai.mcp',
    route: 'ai.mcp',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiMcp',
    titleKey: 'settingsV2.nav.aiMcp',
    descKey: 'settingsV2.registry.aiMcpDesc',
    control: 'link',
    keywords: ['mcp', 'server', 'tool', 'gongju', 'fuwu', '工具', '服务', '协议']
  },
  {
    id: 'ai.usage',
    route: 'ai.usage',
    groupKey: 'settingsV2.groups.system',
    routeTitleKey: 'settingsV2.nav.aiUsage',
    titleKey: 'settingsV2.nav.aiUsage',
    descKey: 'settingsV2.registry.aiUsageDesc',
    control: 'link',
    keywords: ['token', 'stats', 'usage', 'cost', 'tongji', 'tj', 'yongliang', '统计', '用量', '消耗', '费用', '成本', '成本与用量']
  },
  {
    id: 'ai.memory',
    route: 'ai.memory',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.memory',
    titleKey: 'settingsV2.nav.memory',
    descKey: 'settingsV2.registry.memoryDesc',
    control: 'link',
    keywords: [
      'memory',
      'knowledge',
      'kb',
      'archive',
      'project-memory',
      'assistant-memory',
      'jiyi',
      'jy',
      'zhishiku',
      'zsk',
      'guidang',
      'gd',
      '记忆',
      '长期记忆',
      '知识库',
      '归档',
      '项目记忆'
    ]
  },
  // [Phase2-A] append below
  //
  // 以下条目对应工作流 A 新页面里真实存在的 `data-setting-id`（严格一一对应，
  // 搜索结果点击后能 scrollIntoView + 脉冲高亮）。id 命名规则：`<route>.<锚点>`。
  // 注意：这些锚点只在 phase2 flag（mir.settings.phase2.ai）开启时存在；
  // flag 关闭回退旧组件时，页面里没有同名锚点，点击只会跳到对应 route 首页。

  // ── AI 模型与接口（ai.models，Master-Detail）──
  {
    id: 'ai.models.configPath',
    route: 'ai.models',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiModels',
    titleKey: 'settingsV2.ai.models.configPath',
    descKey: 'settingsV2.ai.models.configPathHint',
    control: 'link',
    keywords: ['config', 'path', 'file', 'harness', 'peizhi', 'pz', 'wenjian', '配置', '路径', '配置文件', '存储']
  },
  {
    id: 'ai.models.apiBase',
    route: 'ai.models',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiModels',
    titleKey: 'settingsV2.ai.models.apiBase',
    descKey: 'settingsV2.ai.models.apiBaseHint',
    control: 'link',
    keywords: ['endpoint', 'baseurl', 'base', 'url', 'api', 'jiekou', 'jk', 'dizhi', '接口', '地址', '端点']
  },
  {
    id: 'ai.models.preset',
    route: 'ai.models',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiModels',
    titleKey: 'settingsV2.ai.models.preset',
    descKey: 'settingsV2.ai.models.presetHint',
    control: 'link',
    keywords: ['preset', 'provider', 'deepseek', 'openai', 'moonshot', 'kimi', 'zhipu', 'glm', 'dashscope', 'siliconflow', 'openrouter', 'ollama', 'yushe', 'ys', 'fuwushang', '预设', '服务商', '厂商']
  },
  {
    id: 'ai.models.apiKey',
    route: 'ai.models',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiModels',
    titleKey: 'settingsV2.ai.models.apiKey',
    descKey: 'settingsV2.ai.models.apiKeyHint',
    control: 'link',
    keywords: ['key', 'apikey', 'token', 'secret', 'miyao', 'my', 'lingpai', '密钥', '令牌', '鉴权']
  },
  {
    id: 'ai.models.defaultModel',
    route: 'ai.models',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiModels',
    titleKey: 'settingsV2.ai.models.defaultModel',
    descKey: 'settingsV2.ai.models.defaultModelHint',
    control: 'link',
    keywords: ['default', 'model', 'moxing', 'mx', 'moren', 'mr', '默认', '模型', '默认模型']
  },
  {
    id: 'ai.models.list',
    route: 'ai.models',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiModels',
    titleKey: 'settingsV2.ai.models.listSection',
    descKey: 'settingsV2.ai.models.listHint',
    control: 'link',
    keywords: ['models', 'list', 'fetch', 'discover', 'moxing', 'lb', 'liebiao', '模型列表', '拉取', '发现模型']
  },
  {
    id: 'ai.models.modelId',
    route: 'ai.models',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiModels',
    titleKey: 'settingsV2.ai.models.id',
    descKey: 'settingsV2.ai.models.idHint',
    control: 'link',
    keywords: ['model', 'id', 'name', 'moxing', 'mx', 'biaoshi', '模型', '标识', '名称']
  },
  {
    id: 'ai.models.reasoningEffort',
    route: 'ai.models',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiModels',
    titleKey: 'settingsV2.ai.models.reasoningEffort',
    descKey: 'settingsV2.ai.models.reasoningEffortHint',
    control: 'link',
    keywords: ['reasoning', 'effort', 'thinking', 'max', 'high', 'tuili', 'tl', '推理', '思考', '强度']
  },
  {
    id: 'ai.models.contextWindow',
    route: 'ai.models',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiModels',
    titleKey: 'settingsV2.ai.models.contextWindow',
    descKey: 'settingsV2.ai.models.contextWindowHint',
    control: 'link',
    keywords: ['context', 'window', 'tokens', 'shangxiawen', 'sxw', 'chuangkou', '上下文', '窗口', '上下文长度']
  },
  {
    id: 'ai.models.maxTokens',
    route: 'ai.models',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiModels',
    titleKey: 'settingsV2.ai.models.maxTokens',
    descKey: 'settingsV2.ai.models.maxTokensHint',
    control: 'link',
    keywords: ['max', 'tokens', 'output', 'shuchu', 'sc', '最大输出', '输出长度']
  },
  {
    id: 'ai.models.supportsImages',
    route: 'ai.models',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiModels',
    titleKey: 'settingsV2.ai.models.supportsImages',
    descKey: 'settingsV2.ai.models.supportsImagesHint',
    control: 'link',
    keywords: ['image', 'vision', 'multimodal', 'tupian', 'tp', 'shijue', '图片', '视觉', '多模态']
  },
  {
    id: 'ai.models.overrideApiBase',
    route: 'ai.models',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiModels',
    titleKey: 'settingsV2.ai.models.overrideApiBase',
    descKey: 'settingsV2.ai.models.overrideHint',
    control: 'link',
    keywords: ['override', 'endpoint', 'per-model', 'duli', 'dl', '独立接口', '覆盖', '单独配置']
  },
  {
    id: 'ai.models.test',
    route: 'ai.models',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiModels',
    titleKey: 'settingsV2.ai.models.testConnection',
    descKey: 'settingsV2.ai.models.testHint',
    control: 'link',
    keywords: ['test', 'ping', 'latency', 'connect', 'ceshi', 'cs', 'yanshi', '延迟', '测试', '连通性', '测延迟']
  },
  {
    id: 'ai.models.maxTurns',
    route: 'ai.models',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiModels',
    titleKey: 'settingsV2.ai.models.maxTurns',
    descKey: 'settingsV2.ai.models.maxTurnsHint',
    control: 'link',
    keywords: ['turns', 'loop', 'tools', 'xunhuan', 'xh', 'lunci', '循环', '轮次', '工具调用']
  },
  {
    id: 'ai.models.approvalMode',
    route: 'ai.models',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiModels',
    titleKey: 'settingsV2.ai.models.approvalMode',
    descKey: 'settingsV2.ai.models.approvalModeHint',
    control: 'link',
    keywords: ['approval', 'permission', 'auto', 'ask', 'shenpi', 'sp', 'quanxian', '确认', '审批', '权限']
  },
  {
    id: 'ai.models.systemPrompt',
    route: 'ai.models',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiModels',
    titleKey: 'settingsV2.ai.models.systemPrompt',
    descKey: 'settingsV2.ai.models.systemPromptHint',
    control: 'link',
    keywords: ['system', 'prompt', 'persona', 'xitong', 'tishi', '系统', '提示词', '人设']
  },

  // ── MCP 服务（ai.mcp，Master-Detail）──
  {
    id: 'ai.mcp.list',
    route: 'ai.mcp',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiMcp',
    titleKey: 'settingsV2.ai.mcp.listSection',
    descKey: 'settingsV2.ai.mcp.listHint',
    control: 'link',
    keywords: ['mcp', 'server', 'servers', 'list', 'fuwu', 'lb', '服务', '服务列表']
  },
  {
    id: 'ai.mcp.import',
    route: 'ai.mcp',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiMcp',
    titleKey: 'settingsV2.ai.mcp.import',
    descKey: 'settingsV2.ai.mcp.importHint',
    control: 'link',
    keywords: ['import', 'paste', 'json', 'mcpServers', 'cursor', 'claude', 'desktop', 'daoru', 'dr', 'zhanntie', 'zt', '导入', '粘贴', '批量']
  },
  {
    id: 'ai.mcp.name',
    route: 'ai.mcp',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiMcp',
    titleKey: 'settingsV2.ai.mcp.name',
    descKey: 'settingsV2.ai.mcp.nameHint',
    control: 'link',
    keywords: ['name', 'mcp', 'mingcheng', 'mc', '名称', '服务名']
  },
  {
    id: 'ai.mcp.enabled',
    route: 'ai.mcp',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiMcp',
    titleKey: 'settingsV2.ai.mcp.enabled',
    descKey: 'settingsV2.ai.mcp.enabledHint',
    control: 'link',
    keywords: ['enable', 'disable', 'toggle', 'qiyong', 'qy', 'tngyong', '启用', '停用', '开关']
  },
  {
    id: 'ai.mcp.command',
    route: 'ai.mcp',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiMcp',
    titleKey: 'settingsV2.ai.mcp.command',
    descKey: 'settingsV2.ai.mcp.commandHint',
    control: 'link',
    keywords: ['command', 'cmd', 'npx', 'uvx', 'node', 'mingling', 'ml', '命令', '启动命令']
  },
  {
    id: 'ai.mcp.args',
    route: 'ai.mcp',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiMcp',
    titleKey: 'settingsV2.ai.mcp.args',
    descKey: 'settingsV2.ai.mcp.argsHint',
    control: 'link',
    keywords: ['args', 'arguments', 'parameters', 'canshu', 'cs', '参数', '启动参数']
  },
  {
    id: 'ai.mcp.env',
    route: 'ai.mcp',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiMcp',
    titleKey: 'settingsV2.ai.mcp.env',
    descKey: 'settingsV2.ai.mcp.envHint',
    control: 'link',
    keywords: ['env', 'environment', 'variable', 'huanjing', 'hj', 'bianliang', '环境变量', '变量']
  },
  {
    id: 'ai.mcp.cwd',
    route: 'ai.mcp',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiMcp',
    titleKey: 'settingsV2.ai.mcp.cwd',
    descKey: 'settingsV2.ai.mcp.cwdHint',
    control: 'link',
    keywords: ['cwd', 'directory', 'working', 'mulu', 'ml', 'gongzuomulu', '目录', '工作目录']
  },
  {
    id: 'ai.mcp.probe',
    route: 'ai.mcp',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiMcp',
    titleKey: 'settingsV2.ai.mcp.probe',
    descKey: 'settingsV2.ai.mcp.probeHint',
    control: 'link',
    keywords: ['probe', 'test', 'tools', 'status', 'tance', 'tc', 'ceshi', 'cs', '探测', '工具数', '连通性', '测活']
  },

  // ── 智能体（ai.agents：内置引擎卡 + 外部 ACP Agent 列表 + 权限与行为）──
  {
    id: 'ai.agents.builtin',
    route: 'ai.agents',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiAgents',
    titleKey: 'settingsV2.ai.agents.builtinSection',
    descKey: 'settingsV2.ai.agents.builtinDesc',
    control: 'link',
    keywords: ['builtin', 'harness', 'mir', 'engine', 'core', 'neizhi', 'nzyq', 'yinqing', '内置引擎', '内核', '不可关闭']
  },
  {
    id: 'ai.agents.builtinModel',
    route: 'ai.agents',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiAgents',
    titleKey: 'settingsV2.ai.agents.builtinModel',
    descKey: 'settingsV2.ai.agents.builtinModelHint',
    control: 'link',
    keywords: ['model', 'harness', 'builtin', 'moxing', 'mx', '模型', '内置引擎']
  },
  {
    id: 'ai.agents.builtinEffort',
    route: 'ai.agents',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiAgents',
    titleKey: 'settingsV2.ai.agents.builtinEffort',
    descKey: 'settingsV2.ai.agents.builtinEffortHint',
    control: 'link',
    keywords: ['effort', 'reasoning', 'high', 'max', 'tuili', 'tlqd', '推理强度', '思考']
  },
  {
    id: 'ai.agents.builtinMode',
    route: 'ai.agents',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiAgents',
    titleKey: 'settingsV2.ai.agents.builtinMode',
    descKey: 'settingsV2.ai.agents.builtinModeHint',
    control: 'link',
    keywords: ['mode', 'approval', 'ask', 'auto', 'moshi', 'ms', '模式', '确认']
  },
  {
    id: 'ai.agents.builtinContext',
    route: 'ai.agents',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiAgents',
    titleKey: 'settingsV2.ai.agents.builtinContext',
    descKey: 'settingsV2.ai.agents.builtinContextHint',
    control: 'link',
    keywords: ['context', 'window', 'token', 'shangxiawen', 'sxwck', '上下文', '窗口', '上下文窗口']
  },
  {
    id: 'ai.agents.builtinMcp',
    route: 'ai.agents',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiAgents',
    titleKey: 'settingsV2.ai.agents.builtinMcp',
    descKey: 'settingsV2.ai.agents.builtinMcpHint',
    control: 'link',
    keywords: ['mcp', 'server', 'tool', 'fuwu', 'fw', '工具', '服务', 'MCP 服务器']
  },
  {
    id: 'ai.agents.id',
    route: 'ai.agents',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiAgents',
    titleKey: 'settingsV2.ai.agents.id',
    descKey: 'settingsV2.ai.agents.idHint',
    control: 'link',
    keywords: ['id', 'identifier', 'biaoshi', 'bs', '标识', 'ID', '智能体 ID']
  },
  {
    id: 'ai.agents.list',
    route: 'ai.agents',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiAgents',
    titleKey: 'settingsV2.ai.agents.listSection',
    descKey: 'settingsV2.ai.agents.listHint',
    control: 'link',
    keywords: ['agent', 'agents', 'list', 'acp', 'zhinengti', 'znt', 'lb', '智能体', '列表']
  },
  {
    id: 'ai.agents.runtime',
    route: 'ai.agents',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiAgents',
    titleKey: 'settingsV2.ai.agents.runtime',
    descKey: 'settingsV2.ai.agents.runtimeHint',
    control: 'link',
    keywords: ['runtime', 'status', 'pid', 'sessions', 'yunxing', 'yx', 'zhuangtai', 'zt', '运行状态', '进程', '会话数']
  },
  {
    id: 'ai.agents.name',
    route: 'ai.agents',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiAgents',
    titleKey: 'settingsV2.ai.agents.name',
    descKey: 'settingsV2.ai.agents.nameHint',
    control: 'link',
    keywords: ['agent', 'name', 'zhinengti', 'znt', 'mingcheng', 'mc', '名称', '显示名']
  },
  {
    id: 'ai.agents.enabled',
    route: 'ai.agents',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiAgents',
    titleKey: 'settingsV2.ai.agents.enabled',
    descKey: 'settingsV2.ai.agents.enabledHint',
    control: 'link',
    keywords: ['agent', 'enable', 'disable', 'qiyong', 'qy', 'tingyong', '启用', '停用', '开关']
  },
  {
    id: 'ai.agents.command',
    route: 'ai.agents',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiAgents',
    titleKey: 'settingsV2.ai.agents.command',
    descKey: 'settingsV2.ai.agents.commandHint',
    control: 'link',
    keywords: ['agent', 'command', 'cmd', 'npx', 'uvx', 'mingling', 'ml', '命令', '启动命令']
  },
  {
    id: 'ai.agents.args',
    route: 'ai.agents',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiAgents',
    titleKey: 'settingsV2.ai.agents.args',
    descKey: 'settingsV2.ai.agents.argsHint',
    control: 'link',
    keywords: ['agent', 'args', 'arguments', 'canshu', 'cs', '参数', '启动参数']
  },
  {
    id: 'ai.agents.env',
    route: 'ai.agents',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiAgents',
    titleKey: 'settingsV2.ai.agents.env',
    descKey: 'settingsV2.ai.agents.envHint',
    control: 'link',
    keywords: ['agent', 'env', 'environment', 'huanjing', 'hj', 'bianliang', '环境变量', '变量']
  },

  {
    id: 'ai.agents.permissionMode',
    route: 'ai.agents',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiAgents',
    titleKey: 'settingsV2.ai.agents.permissionMode',
    descKey: 'settingsV2.ai.agents.permissionModeHint',
    control: 'link',
    keywords: ['permission', 'approval', 'auto', 'ask', 'allowall', 'quanxian', 'qx', 'shouquan', '授权', '权限', '审批', '自动批准']
  },
  {
    id: 'ai.agents.restrictFs',
    route: 'ai.agents',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiAgents',
    titleKey: 'settingsV2.ai.agents.restrictFs',
    descKey: 'settingsV2.ai.agents.restrictFsHint',
    control: 'link',
    keywords: ['workspace', 'restrict', 'fs', 'write', 'sandbox', 'xieru', 'xr', 'gongzuoqu', 'gzo', '写入', '工作区', '沙箱', '限制']
  },
  {
    id: 'ai.agents.autoOpenModified',
    route: 'ai.agents',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiAgents',
    titleKey: 'settingsV2.ai.agents.autoOpenModified',
    descKey: 'settingsV2.ai.agents.autoOpenModifiedHint',
    control: 'link',
    keywords: ['auto', 'open', 'modified', 'file', 'zidong', 'zd', 'dakai', '自动打开', '修改的文件', '文件树']
  },
  {
    id: 'ai.agents.smoothStreaming',
    route: 'ai.agents',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiAgents',
    titleKey: 'settingsV2.ai.agents.smoothStreaming',
    descKey: 'settingsV2.ai.agents.smoothStreamingHint',
    control: 'link',
    keywords: ['smooth', 'streaming', 'typewriter', 'daziji', 'dzj', 'liushi', '打字机', '流式', '渐进显示']
  },
  {
    id: 'ai.agents.defaultCwd',
    route: 'ai.agents',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiAgents',
    titleKey: 'settingsV2.ai.agents.defaultCwd',
    descKey: 'settingsV2.ai.agents.defaultCwdHint',
    control: 'link',
    keywords: ['cwd', 'default', 'directory', 'mulu', 'ml', 'moren', '默认目录', '工作目录', '目录']
  },

  // ── 补充锚点：补齐搜索覆盖，保证**所有**页面 data-setting-id 都能被搜索命中──
  // （清单由 `scripts/` 对拍脚本生成：registry ∩ 页面锚点 = 页面锚点全集）
  {
    id: 'ai.models.modelName',
    route: 'ai.models',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiModels',
    titleKey: 'settingsV2.ai.models.name',
    descKey: 'settingsV2.ai.models.nameHint',
    control: 'link',
    keywords: ['name', 'display', 'alias', 'mingzi', 'mz', 'xianshiming', '名字', '名称', '显示名']
  },
  {
    id: 'ai.models.overrideApiKey',
    route: 'ai.models',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiModels',
    titleKey: 'settingsV2.ai.models.overrideApiKey',
    descKey: 'settingsV2.ai.models.overrideHint',
    control: 'link',
    keywords: ['key', 'apikey', 'override', 'per-model', 'duli', 'dl', '独立', '覆盖', '密钥']
  },
  {
    id: 'ai.models.removeModel',
    route: 'ai.models',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiModels',
    titleKey: 'settingsV2.ai.models.removeModel',
    descKey: 'settingsV2.ai.models.keepOne',
    control: 'link',
    keywords: ['remove', 'delete', 'model', 'shanchu', 'sc', '删除', '移除', '模型']
  },
  {
    id: 'ai.mcp.removeServer',
    route: 'ai.mcp',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiMcp',
    titleKey: 'settingsV2.ai.mcp.removeServer',
    descKey: 'settingsV2.ai.mcp.removeHint',
    control: 'link',
    keywords: ['remove', 'delete', 'server', 'shanchu', 'sc', '删除', '移除', '服务']
  },
  {
    id: 'ai.agents.description',
    route: 'ai.agents',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiAgents',
    titleKey: 'settingsV2.ai.agents.description',
    descKey: 'settingsV2.ai.agents.descriptionHint',
    control: 'link',
    keywords: ['description', 'desc', 'note', 'shuoming', 'sm', '说明', '描述']
  },
  {
    id: 'ai.agents.remove',
    route: 'ai.agents',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiAgents',
    titleKey: 'settingsV2.ai.agents.remove',
    descKey: 'settingsV2.ai.agents.removeHint',
    control: 'link',
    keywords: ['remove', 'delete', 'agent', 'shanchu', 'sc', '删除', '移除', '智能体']
  },
  {
    id: 'ai.agents.general',
    route: 'ai.agents',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiAgents',
    titleKey: 'settingsV2.ai.agents.generalSection',
    descKey: 'settingsV2.ai.agents.generalHint',
    control: 'link',
    keywords: [
      'general',
      'permission',
      'global',
      'quanju',
      'qj',
      '权限',
      '全局',
      '授权',
      '快捷设置',
      'acp'
    ]
  },
  {
    id: 'ai.agents.logTraffic',
    route: 'ai.agents',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiAgents',
    titleKey: 'settingsV2.ai.agents.logTraffic',
    descKey: 'settingsV2.ai.agents.logTrafficHint',
    control: 'link',
    keywords: ['log', 'traffic', 'jsonrpc', 'debug', 'baowen', 'bw', 'rizhi', '报文', '日志', '调试']
  },

  // ── Extensions ──
  {
    id: 'extensions.plugins',
    route: 'extensions.plugins',
    groupKey: 'settingsV2.groups.extensions',
    routeTitleKey: 'settingsV2.nav.plugins',
    titleKey: 'settingsV2.nav.plugins',
    descKey: 'settingsV2.registry.pluginsDesc',
    control: 'link',
    keywords: ['plugin', 'extension', 'market', 'chajian', 'cj', 'shichang', '插件', '扩展', '市场', '主题市场']
  },
  {
    id: 'extensions.userscripts',
    route: 'extensions.userscripts',
    groupKey: 'settingsV2.groups.extensions',
    routeTitleKey: 'settingsV2.nav.userscripts',
    titleKey: 'settingsV2.nav.userscripts',
    descKey: 'settingsV2.registry.userscriptsDesc',
    control: 'link',
    keywords: ['userscript', 'tampermonkey', 'youhou', 'yh', 'jiaoben', 'jb', '油猴', '脚本']
  },
  // [Phase2-B] append below
  // 油猴脚本页（layout:'page'，UserscriptsPage.vue）内部锚点：id 与该组件里的
  // `data-setting-id` / SettingPage 的 setting-id 严格一一对应，保证搜索跳转能定位 + 脉冲。
  {
    id: 'extensions.userscripts.install',
    route: 'extensions.userscripts',
    groupKey: 'settingsV2.groups.extensions',
    routeTitleKey: 'settingsV2.nav.userscripts',
    titleKey: 'settingsV2.ext.item.install',
    descKey: 'settingsV2.ext.item.installDesc',
    control: 'link',
    keywords: [
      'userscript',
      'install',
      'import',
      'paste',
      'url',
      'anzhuang',
      'az',
      'daoru',
      'niantie',
      'youhou',
      'jiaoben',
      '油猴',
      '脚本',
      '安装',
      '导入',
      '粘贴',
      '链接安装'
    ]
  },
  {
    id: 'extensions.userscripts.list',
    route: 'extensions.userscripts',
    groupKey: 'settingsV2.groups.extensions',
    routeTitleKey: 'settingsV2.nav.userscripts',
    titleKey: 'settingsV2.ext.item.list',
    descKey: 'settingsV2.ext.item.listDesc',
    control: 'link',
    keywords: [
      'userscript',
      'list',
      'enable',
      'disable',
      'uninstall',
      'delete',
      'cache',
      'require',
      'liebiao',
      'lb',
      'qiyong',
      'tingyong',
      'xiezai',
      'shanchua',
      'huancun',
      '油猴',
      '脚本列表',
      '启用',
      '停用',
      '禁用',
      '卸载',
      '删除',
      '缓存',
      '依赖'
    ]
  },
  {
    id: 'extensions.userscripts.editor',
    route: 'extensions.userscripts',
    groupKey: 'settingsV2.groups.extensions',
    routeTitleKey: 'settingsV2.nav.userscripts',
    titleKey: 'settingsV2.ext.item.editor',
    descKey: 'settingsV2.ext.item.editorDesc',
    control: 'link',
    keywords: [
      'userscript',
      'editor',
      'monaco',
      'code',
      'source',
      'bianji',
      'bj',
      'daima',
      'yuanma',
      '油猴',
      '脚本',
      '编辑器',
      '源码',
      '代码'
    ]
  },
  {
    id: 'extensions.userscripts.save',
    route: 'extensions.userscripts',
    groupKey: 'settingsV2.groups.extensions',
    routeTitleKey: 'settingsV2.nav.userscripts',
    titleKey: 'settingsV2.ext.item.save',
    descKey: 'settingsV2.ext.item.saveDesc',
    control: 'link',
    keywords: [
      'userscript',
      'save',
      'shortcut',
      'cmds',
      'ctrl+s',
      'baocun',
      'bc',
      'kuaijiejian',
      '油猴',
      '脚本',
      '保存',
      '快捷键'
    ]
  },
  {
    id: 'extensions.userscripts.history',
    route: 'extensions.userscripts',
    groupKey: 'settingsV2.groups.extensions',
    routeTitleKey: 'settingsV2.nav.userscripts',
    titleKey: 'settingsV2.ext.item.history',
    descKey: 'settingsV2.ext.item.historyDesc',
    control: 'link',
    keywords: [
      'userscript',
      'history',
      'backup',
      'snapshot',
      'version',
      'rollback',
      'lishi',
      'ls',
      'beifen',
      'bf',
      'banben',
      'bb',
      'huigun',
      '油猴',
      '脚本',
      '历史版本',
      '备份',
      '快照',
      '回滚'
    ]
  },
  {
    id: 'extensions.userscripts.snapshot',
    route: 'extensions.userscripts',
    groupKey: 'settingsV2.groups.extensions',
    routeTitleKey: 'settingsV2.nav.userscripts',
    titleKey: 'settingsV2.ext.item.snapshot',
    descKey: 'settingsV2.ext.item.snapshotDesc',
    control: 'link',
    keywords: [
      'userscript',
      'snapshot',
      'backup',
      'create',
      'kuaizhao',
      'kz',
      'chuangjian',
      'beifen',
      '油猴',
      '脚本',
      '创建快照',
      '手动备份'
    ]
  },
  {
    id: 'extensions.userscripts.restore',
    route: 'extensions.userscripts',
    groupKey: 'settingsV2.groups.extensions',
    routeTitleKey: 'settingsV2.nav.userscripts',
    titleKey: 'settingsV2.ext.item.restore',
    descKey: 'settingsV2.ext.item.restoreDesc',
    control: 'link',
    keywords: [
      'userscript',
      'restore',
      'revert',
      'rollback',
      'preview',
      'delete',
      'huifu',
      'hf',
      'qiehuan',
      'yulan',
      'shanchu',
      '油猴',
      '脚本',
      '恢复',
      '回滚',
      '预览',
      '删除版本'
    ]
  },
  {
    id: 'extensions.userscripts.directory',
    route: 'extensions.userscripts',
    groupKey: 'settingsV2.groups.extensions',
    routeTitleKey: 'settingsV2.nav.userscripts',
    titleKey: 'settingsV2.ext.item.directory',
    descKey: 'settingsV2.ext.item.directoryDesc',
    control: 'link',
    keywords: [
      'userscript',
      'directory',
      'folder',
      'rescan',
      'reload',
      'mulu',
      'ml',
      'wenjianjia',
      'chongsao',
      'saomiao',
      '油猴',
      '脚本',
      '目录',
      '文件夹',
      '重新扫描'
    ]
  },

  // ── Connect & Automation ──
  {
    id: 'connect.remote',
    route: 'connect.remote',
    groupKey: 'settingsV2.groups.connect',
    routeTitleKey: 'settingsV2.nav.remote',
    titleKey: 'settingsV2.nav.remote',
    descKey: 'settingsV2.registry.remoteDesc',
    control: 'link',
    keywords: ['remote', 'qq', 'feishu', 'lark', 'wechat', 'weixin', 'web', 'tunnel', 'bot', 'yuancheng', 'yc', 'fs', 'wx', '飞书', '微信', '远程', '机器人', '隧道']
  },
  // [Phase2-C] append below

  // ── 远程控制：4 通道状态矩阵 + 策略 + 指令（id 与页面 data-setting-id 一一对应） ──
  {
    id: 'connect.remote.web',
    route: 'connect.remote',
    groupKey: 'settingsV2.groups.connect',
    routeTitleKey: 'settingsV2.nav.remote',
    titleKey: 'remote.webTitle',
    descKey: 'remote.webDesc',
    control: 'link',
    keywords: ['web', 'tunnel', 'cloudflared', 'console', 'public', 'url', 'token', 'qrcode', 'wangye', 'suidao', '手机', '网页', '隧道', '公网', '令牌', '二维码']
  },
  {
    id: 'connect.remote.qq',
    route: 'connect.remote',
    groupKey: 'settingsV2.groups.connect',
    routeTitleKey: 'settingsV2.nav.remote',
    titleKey: 'remote.qqTitle',
    descKey: 'remote.qqDesc',
    control: 'link',
    keywords: ['qq', 'qqbot', 'openid', 'appid', 'scan', 'robot', 'jiqiren', 'saoma', '机器人', '扫码', '绑定']
  },
  {
    id: 'connect.remote.feishu',
    route: 'connect.remote',
    groupKey: 'settingsV2.groups.connect',
    routeTitleKey: 'settingsV2.nav.remote',
    titleKey: 'remote.feishuTitle',
    descKey: 'remote.feishuDesc',
    control: 'link',
    keywords: ['feishu', 'lark', 'appsecret', 'openid', 'webhook', 'fs', '飞书', '白名单', '凭证']
  },
  {
    id: 'connect.remote.wechat',
    route: 'connect.remote',
    groupKey: 'settingsV2.groups.connect',
    routeTitleKey: 'settingsV2.nav.remote',
    titleKey: 'remote.wechatTitle',
    descKey: 'remote.wechatDesc',
    control: 'link',
    keywords: ['wechat', 'weixin', 'claw', 'ilink', 'bot', 'token', 'wx', '微信', '扫码', '机器人']
  },
  {
    id: 'connect.remote.telegram',
    route: 'connect.remote',
    groupKey: 'settingsV2.groups.connect',
    routeTitleKey: 'settingsV2.nav.remote',
    titleKey: 'remote.telegramTitle',
    descKey: 'remote.telegramDesc',
    control: 'link',
    keywords: ['telegram', 'tg', 'bot', 'botfather', 'token', 'qrcode', 'deeplink', '电报', '纸飞机', '扫码', '机器人']
  },
  {
    id: 'connect.remote.policy',
    route: 'connect.remote',
    groupKey: 'settingsV2.groups.connect',
    routeTitleKey: 'settingsV2.nav.remote',
    titleKey: 'remote.policyTitle',
    descKey: 'settingsV2.remote.policyDesc',
    control: 'link',
    keywords: ['policy', 'security', 'session', 'celve', 'anquan', '会话', '策略', '安全']
  },
  {
    id: 'connect.remote.policy.sessionStart',
    route: 'connect.remote',
    groupKey: 'settingsV2.groups.connect',
    routeTitleKey: 'settingsV2.nav.remote',
    titleKey: 'settingsV2.remote.policySessionLabel',
    descKey: 'settingsV2.remote.policySessionHint',
    control: 'link',
    keywords: ['session', 'start', 'latest', 'new', 'huihua', '会话', '启动', '继续']
  },
  {
    id: 'connect.remote.policy.ownerOnly',
    route: 'connect.remote',
    groupKey: 'settingsV2.groups.connect',
    routeTitleKey: 'settingsV2.nav.remote',
    titleKey: 'settingsV2.remote.policyOwnerOnlyLabel',
    descKey: 'settingsV2.remote.policyOwnerOnlyHint',
    control: 'link',
    keywords: ['owner', 'owneronly', 'permission', 'quanxian', 'zhuren', '主人', '权限', '拦截']
  },
  {
    id: 'connect.remote.policy.autoConnect',
    route: 'connect.remote',
    groupKey: 'settingsV2.groups.connect',
    routeTitleKey: 'settingsV2.nav.remote',
    titleKey: 'settingsV2.remote.policyAutoConnectLabel',
    descKey: 'settingsV2.remote.policyAutoConnectHint',
    control: 'link',
    keywords: ['autoconnect', 'reconnect', 'startup', 'chonglian', 'qidong', '自动重连', '启动']
  },
  {
    id: 'connect.remote.policy.quote',
    route: 'connect.remote',
    groupKey: 'settingsV2.groups.connect',
    routeTitleKey: 'settingsV2.nav.remote',
    titleKey: 'remote.quoteDesktopPromptLabel',
    descKey: 'remote.quoteDesktopPromptHint',
    control: 'link',
    keywords: ['quote', 'reply', 'im', 'yinyong', 'huifu', '引用', '回复']
  },
  {
    id: 'connect.remote.policy.launchIntoMir',
    route: 'connect.remote',
    groupKey: 'settingsV2.groups.connect',
    routeTitleKey: 'settingsV2.nav.remote',
    titleKey: 'remote.launchIntoMirMovedTitle',
    descKey: 'remote.launchIntoMirMovedHint',
    control: 'link',
    keywords: ['startup', 'launch', 'qidongye', 'qidong', '启动页', '启动', '迁移']
  },
  {
    id: 'connect.remote.commands',
    route: 'connect.remote',
    groupKey: 'settingsV2.groups.connect',
    routeTitleKey: 'settingsV2.nav.remote',
    titleKey: 'remote.cmdsTitle',
    descKey: 'settingsV2.remote.commandsDesc',
    control: 'link',
    keywords: ['command', 'slash', 'cmd', 'zhiling', '指令', '命令', 'status', 'clear', 'stop']
  },

  // ── System & Data ──
  {
    id: 'system.autoUpdate',
    route: 'system',
    groupKey: 'settingsV2.groups.system',
    routeTitleKey: 'settingsV2.nav.system',
    titleKey: 'settings.autoUpdate',
    descKey: 'settingsV2.system.autoUpdateDesc',
    settingKey: 'autoUpdate',
    control: 'switch',
    keywords: ['update', 'autoupdate', 'hotupdate', 'gengxin', 'gx', 'banben', '更新', '热更新', '自动更新', '版本']
  },
  {
    id: 'system.networkProxy',
    route: 'system',
    groupKey: 'settingsV2.groups.system',
    routeTitleKey: 'settingsV2.nav.system',
    titleKey: 'settingsV2.system.proxyTitle',
    descKey: 'settingsV2.system.proxySubtitle',
    control: 'link',
    keywords: [
      'proxy', 'network', 'http', 'https', 'socks', 'socks5', 'socks4', 'bypass',
      'noproxy', 'bypasslist', 'cidr',
      'daili', 'wangluo', 'dl', '代理', '网络代理', '翻墙', '梯子', '直连',
      '绕过', '每行', '不使用代理'
    ]
  },
  {
    id: 'system.backup',
    route: 'system',
    groupKey: 'settingsV2.groups.system',
    routeTitleKey: 'settingsV2.nav.system',
    titleKey: 'settingsV2.system.backupTitle',
    descKey: 'settingsV2.system.backupSubtitle',
    control: 'link',
    keywords: ['export', 'import', 'backup', 'json', 'daochu', 'daoru', 'beifen', 'dc', 'dr', '导出', '导入', '备份', '迁移']
  },
  {
    id: 'system.resources',
    route: 'system.resources',
    groupKey: 'settingsV2.groups.system',
    routeTitleKey: 'settingsV2.nav.resources',
    titleKey: 'settingsV2.resources.title',
    descKey: 'settingsV2.registry.resourcesDesc',
    control: 'link',
    keywords: [
      'resources',
      'process',
      'memory',
      'cpu',
      'storage',
      'disk',
      'cache',
      'userdata',
      'jincheng',
      'jc',
      'cunchu',
      'cc',
      'neicun',
      '进程',
      '内存',
      '存储',
      '落盘',
      '占用',
      '体积',
      '清理'
    ]
  },
  ...RESET_DOMAIN_ITEMS
]

export function searchSettingsRegistry(
  query: string,
  t: (key: string) => string
): SettingRegistryItem[] {
  const q = query.trim().toLowerCase()
  if (!q) return []
  const tokens = q.split(/\s+/).filter(Boolean)

  const scored: Array<{ item: SettingRegistryItem; score: number }> = []

  for (const item of SETTINGS_REGISTRY) {
    const title = t(item.titleKey).toLowerCase()
    const desc = item.descKey ? t(item.descKey).toLowerCase() : ''
    const routeTitle = t(item.routeTitleKey).toLowerCase()
    const groupTitle = t(item.groupKey).toLowerCase()
    const keywords = item.keywords.map((k) => k.toLowerCase())
    const haystack = [title, desc, routeTitle, groupTitle, item.id.toLowerCase(), ...keywords].join(' ')

    let allMatch = true
    let score = 0

    for (const tok of tokens) {
      if (!haystack.includes(tok)) {
        allMatch = false
        break
      }
      if (title === tok) score += 100
      else if (title.startsWith(tok)) score += 60
      else if (title.includes(tok)) score += 40
      else if (keywords.some((k) => k === tok)) score += 50
      else if (keywords.some((k) => k.startsWith(tok))) score += 30
      else if (keywords.some((k) => k.includes(tok))) score += 20
      else if (routeTitle.includes(tok)) score += 15
      else score += 8
    }

    if (allMatch) {
      // Slightly prefer inline-editable controls over pure links on ties
      if (item.control !== 'link') score += 3
      scored.push({ item, score })
    }
  }

  scored.sort((a, b) => b.score - a.score)
  return scored.map((s) => s.item)
}
