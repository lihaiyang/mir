import { ACCENT_SWATCHES } from '../stores/settings'
import type { Settings } from '../stores/settings'
import type { SettingsRoute } from '../stores/ui'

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
    id: 'editor.markdownPreview',
    route: 'editor-git',
    groupKey: 'settingsV2.groups.workspaceTools',
    routeTitleKey: 'settingsV2.nav.editorGit',
    titleKey: 'settings.markdownPreview',
    descKey: 'settingsV2.editorGit.markdownDesc',
    settingKey: 'markdownPreview',
    control: 'switch',
    keywords: ['markdown', 'md', 'preview', 'yulan', 'yl', '预览', '文档']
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
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiUsage',
    titleKey: 'settingsV2.nav.aiUsage',
    descKey: 'settingsV2.registry.aiUsageDesc',
    control: 'link',
    keywords: ['token', 'stats', 'usage', 'cost', 'tongji', 'tj', 'yongliang', '统计', '用量', '消耗', '费用']
  },
  // [Phase2-A] append below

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
    id: 'connect.remote.policy.defaultAgent',
    route: 'connect.remote',
    groupKey: 'settingsV2.groups.connect',
    routeTitleKey: 'settingsV2.nav.remote',
    titleKey: 'settingsV2.remote.policyDefaultAgentLabel',
    descKey: 'settingsV2.remote.policyDefaultAgentHint',
    control: 'link',
    keywords: ['agent', 'default', 'moliao', 'zhinengti', '默认', '智能体', '对话']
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
    id: 'system.backup',
    route: 'system',
    groupKey: 'settingsV2.groups.system',
    routeTitleKey: 'settingsV2.nav.system',
    titleKey: 'settingsV2.system.backupTitle',
    descKey: 'settingsV2.system.backupSubtitle',
    control: 'link',
    keywords: ['export', 'import', 'backup', 'json', 'daochu', 'daoru', 'beifen', 'dc', 'dr', '导出', '导入', '备份', '迁移']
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
