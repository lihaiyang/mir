/**
 * 旧组件（v0.3.64 过渡挂载）的注册表 fallback 包装。
 *
 * P0 只做「挂载方式重构」：把 SettingsShell 里原先内联的 SettingPage / flush 容器
 * 包装成一个个自包含的模块组件，行为（标题、副标题、面包屑、宽度、compact、
 * 旧组件 props）与重构前逐字一致。
 *
 * 工作流 A / B / C 落地新页面后，只需在 modules/{ai,userscripts,remote}.ts
 * 注册新组件，index.ts 会按 phase2 flag 切换；这里保持不动作为永久回退路径。
 */
import { defineComponent, h, type Component, type VNode } from 'vue'
import { useI18n } from 'vue-i18n'
import { useUIStore, type SettingsRoute } from '../../../stores/ui'
import SettingPage from '../ui/SettingPage.vue'
import AcpSettingsSection from '../../AcpSettingsSection.vue'
import TokenStatsSection from '../../TokenStatsSection.vue'
import PluginManager from '../../PluginManager.vue'
import UserscriptsSettingsSection from '../../UserscriptsSettingsSection.vue'
import RemoteSettingsSection from '../../RemoteSettingsSection.vue'
import SystemResourcesPage from '../pages/SystemResourcesPage.vue'

interface LegacyPageModuleOptions {
  /** 同时作为 SettingPage 的 setting-id（搜索跳转高亮锚点） */
  route: SettingsRoute
  titleKey: string
  subtitleKey: string
  groupKey: string
  routeTitleKey: string
  /** 页面主体（旧组件） */
  render: () => VNode
}

/** 包装一个「page 布局」的旧模块：SettingPage 外壳 + 旧组件主体。 */
function legacyPageModule(opts: LegacyPageModuleOptions): Component {
  return defineComponent({
    name: `LegacySettingsModule_${opts.route}`,
    setup() {
      const { t } = useI18n()
      const uiStore = useUIStore()
      return () =>
        h(
          SettingPage,
          {
            settingId: opts.route,
            title: t(opts.titleKey),
            subtitle: t(opts.subtitleKey),
            breadcrumbs: [{ label: t(opts.groupKey) }, { label: t(opts.routeTitleKey) }],
            width: 'wide',
            compact: uiStore.settingsLivePreview
          },
          { default: () => opts.render() }
        )
    }
  })
}

/* ── AI & Engine ─────────────────────────────────────────────────────────── */

export const LegacyAiModelsModule = legacyPageModule({
  route: 'ai.models',
  titleKey: 'settingsV2.nav.aiModels',
  subtitleKey: 'settingsV2.registry.aiModelsDesc',
  groupKey: 'settingsV2.groups.aiEngine',
  routeTitleKey: 'settingsV2.nav.aiModels',
  render: () => h(AcpSettingsSection, { initialSubTab: 'harness' })
})

export const LegacyAiAgentsModule = legacyPageModule({
  route: 'ai.agents',
  titleKey: 'settingsV2.nav.aiAgents',
  subtitleKey: 'settingsV2.registry.aiAgentsDesc',
  groupKey: 'settingsV2.groups.aiEngine',
  routeTitleKey: 'settingsV2.nav.aiAgents',
  render: () => h(AcpSettingsSection, { initialSubTab: 'agents' })
})

export const LegacyAiMcpModule = legacyPageModule({
  route: 'ai.mcp',
  titleKey: 'settingsV2.nav.aiMcp',
  subtitleKey: 'settingsV2.registry.aiMcpDesc',
  groupKey: 'settingsV2.groups.aiEngine',
  routeTitleKey: 'settingsV2.nav.aiMcp',
  render: () => h(AcpSettingsSection, { initialSubTab: 'mcp' })
})

export const LegacyAiUsageModule = legacyPageModule({
  route: 'ai.usage',
  titleKey: 'settingsV2.nav.aiUsage',
  subtitleKey: 'settingsV2.registry.aiUsageDesc',
  groupKey: 'settingsV2.groups.aiEngine',
  routeTitleKey: 'settingsV2.nav.aiUsage',
  render: () => h(TokenStatsSection)
})

/* ── Extensions ──────────────────────────────────────────────────────────── */

/**
 * flush 布局模块的主体：外壳（ref / data-setting-id / shell-flush 容器 / 面包屑）
 * 由 SettingsShell 统一提供，这里只负责内容区，保持与重构前一致。
 */
export const LegacyPluginsModule = defineComponent({
  name: 'LegacySettingsModule_extensions.plugins',
  setup() {
    const uiStore = useUIStore()
    return () =>
      h(PluginManager, {
        initialTab: uiStore.pluginManagerTab,
        initialMarketCategory: uiStore.pluginMarketCategory
      })
  }
})

export const LegacyUserscriptsModule = legacyPageModule({
  route: 'extensions.userscripts',
  titleKey: 'settingsV2.nav.userscripts',
  subtitleKey: 'settingsV2.registry.userscriptsDesc',
  groupKey: 'settingsV2.groups.extensions',
  routeTitleKey: 'settingsV2.nav.userscripts',
  render: () => h(UserscriptsSettingsSection)
})

/* ── Connect & Automation ────────────────────────────────────────────────── */

export const LegacyRemoteModule = legacyPageModule({
  route: 'connect.remote',
  titleKey: 'settingsV2.nav.remote',
  subtitleKey: 'settingsV2.registry.remoteDesc',
  groupKey: 'settingsV2.groups.connect',
  routeTitleKey: 'settingsV2.nav.remote',
  render: () => h(RemoteSettingsSection)
})

/* ── System & Data ─────────────────────────────────────────────────────── */

/**
 * 进程与存储管理器。
 *
 * 与其它 legacy 模块不同：这个页面**本身就带 SettingPage 外壳**（标题/副标题/面包屑/
 * width="wide"/setting-id），所以这里直接渲染它，**不能**再套 legacyPageModule，
 * 否则会出现双标题 + 双面包屑（见 modules/index.ts 文件头的 layout 契约）。
 */
export const LegacySystemResourcesModule = defineComponent({
  name: 'LegacySettingsModule_system.resources',
  setup() {
    const uiStore = useUIStore()
    return () => h(SystemResourcesPage, { compact: uiStore.settingsLivePreview })
  }
})
