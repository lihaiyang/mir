/**
 * 设置面板模块注册表（Phase 2 P0）。
 *
 * SettingsShell 不再为每个重型模块写一段 v-else-if 过渡挂载，而是统一按 route
 * 查注册表渲染 `<component :is="moduleFor(route).component" />`。
 *
 * ───────────────────────── 契约（A / B / C 实现依据） ─────────────────────────
 *
 * 1) route 解析范围 = `LEGACY_MODULES ∪ 各 phase2 注册表` 的 route 并集。
 *    - 有 legacy 锚的 route：phase2 条目按 `{ ...legacy, ...override }` 合并，
 *      **override 的字段优先**，未提供的字段继承 legacy。
 *    - 只有 phase2 注册、无 legacy 锚的 route：视为「全新 route」，只要 flag 开启就渲染；
 *      开发期（`import.meta.env.DEV`）会 `console.warn` 明确提示，避免静默失效。
 *      注意：route 必须同时存在于 `stores/ui.ts` 的 `SettingsRoute` / `VALID_SETTINGS_ROUTES`，
 *      否则导航永远解析不到它（Phase 2 约定不新增 route，新增需另行走 ui.ts 变更）。
 *
 * 2) layout 决定「谁提供外壳」，**新组件必须按自己条目的 layout 实现**：
 *    - `layout: 'page'`（legacy 的 ai.* / extensions.userscripts / connect.remote 都是这种）
 *      → 模块组件**自包含** `SettingPage`（标题 / 副标题 / 面包屑 / width / compact / setting-id）。
 *      SettingsShell 只负责 `<component :is>` 直接渲染它，不再套任何容器。
 *    - `layout: 'flush'`（legacy 的 `extensions.plugins` 是这种）
 *      → 模块组件**只能渲染内容区**，外壳（`shell-flush` 容器、面包屑、`ref`、
 *      `data-setting-id`、高亮脉冲、`main.is-flush`）全部由 SettingsShell 提供。
 *      若在这种模式下自包含 `SettingPage`，会出现**双层面包屑 / 双标题**。
 *
 * 3) override 可以覆盖的不只是 `component`：`layout` / `groupKey` / `routeTitleKey` /
 *    `settingId` 均可覆盖（例如工作流 B 把 `extensions.plugins` 从 flush 改成 page）。
 *
 * 4) flag 关闭（`mir.settings.phase2.<flag> === '0'`）时：
 *    有 legacy 锚 → 完全回退 legacy 条目；无 legacy 锚 → 该 route 不渲染。
 *
 * 5) P0 阶段三个 phase2 注册表均为空对象 → 所有 route 都命中 legacy，行为与 v0.3.64 一致。
 */
import type { Component } from 'vue'
import type { SettingsRoute } from '../../../stores/ui'
import { isPhase2Enabled, type Phase2Flag } from '../../../settings/phase2'
import { aiPhase2Modules } from './ai'
import { userscriptsPhase2Modules } from './userscripts'
import { remotePhase2Modules } from './remote'
import MemoryLibraryPage from '../pages/MemoryLibraryPage.vue'
import {
  LegacyAiAgentsModule,
  LegacyAiMcpModule,
  LegacyAiModelsModule,
  LegacyAiUsageModule,
  LegacyPluginsModule,
  LegacyRemoteModule,
  LegacySystemResourcesModule,
  LegacyUserscriptsModule
} from './legacy'

export interface SettingsModuleEntry {
  /** 挂载到哪个 SettingsRoute */
  route: SettingsRoute
  /**
   * 该 route 的模块组件。
   * layout === 'page'  → 自包含 SettingPage 外壳；
   * layout === 'flush' → 只渲染内容区，外壳由 SettingsShell 提供。
   */
  component: Component
  /** 外壳布局：page = 模块自带 SettingPage；flush = SettingsShell 提供 flush 容器 */
  layout: 'page' | 'flush'
  /** 面包屑第一级（分组标题 i18n key） */
  groupKey: string
  /** 面包屑第二级（route 标题 i18n key） */
  routeTitleKey: string
  /** 高亮 / data-setting-id 锚点（flush 布局由 SettingsShell 绑定） */
  settingId?: string
}

/**
 * phase2 注册表条目：**只需给出要覆盖的字段**，其余继承 legacy 锚点
 * （合并语义 `{ ...legacy, ...override }`，override 优先）。
 * `route` 由注册表的键决定，因此这里排除。
 */
export type Phase2ModuleOverride = Partial<Omit<SettingsModuleEntry, 'route'>>

/** v0.3.64 的旧组件（永久 fallback，P0 阶段的实际渲染路径）。 */
const LEGACY_MODULES: SettingsModuleEntry[] = [
  {
    route: 'ai.models',
    component: LegacyAiModelsModule,
    layout: 'page',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiModels',
    settingId: 'ai.models'
  },
  {
    route: 'ai.agents',
    component: LegacyAiAgentsModule,
    layout: 'page',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiAgents',
    settingId: 'ai.agents'
  },
  {
    route: 'ai.mcp',
    component: LegacyAiMcpModule,
    layout: 'page',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiMcp',
    settingId: 'ai.mcp'
  },
  {
    route: 'ai.usage',
    component: LegacyAiUsageModule,
    layout: 'page',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.aiUsage',
    settingId: 'ai.usage'
  },
  {
    route: 'extensions.plugins',
    component: LegacyPluginsModule,
    layout: 'flush',
    groupKey: 'settingsV2.groups.extensions',
    routeTitleKey: 'settingsV2.nav.plugins',
    settingId: 'extensions.plugins'
  },
  {
    route: 'extensions.userscripts',
    component: LegacyUserscriptsModule,
    layout: 'page',
    groupKey: 'settingsV2.groups.extensions',
    routeTitleKey: 'settingsV2.nav.userscripts',
    settingId: 'extensions.userscripts'
  },
  {
    // 跨会话长期知识库（全局记忆 / 归档主题 / 项目记忆）。
    // 与 `system.resources` 同构：**新增 route**，按文件头契约已同步修改
    // src/renderer/src/stores/ui.ts 的 SettingsRoute / VALID_SETTINGS_ROUTES。
    // 组件自包含 SettingPage（layout: 'page'），因此不走 legacyPageModule 包装。
    route: 'ai.memory',
    component: MemoryLibraryPage,
    layout: 'page',
    groupKey: 'settingsV2.groups.aiEngine',
    routeTitleKey: 'settingsV2.nav.memory',
    settingId: 'ai.memory'
  },
  {
    route: 'connect.remote',
    component: LegacyRemoteModule,
    layout: 'page',
    groupKey: 'settingsV2.groups.connect',
    routeTitleKey: 'settingsV2.nav.remote',
    settingId: 'connect.remote'
  },
  {
    // 进程与存储管理器（只读视图）。
    // 注意：本 route 是 **新增**的 route，按文件头契约需要同步修改
    // src/renderer/src/stores/ui.ts 的 SettingsRoute / VALID_SETTINGS_ROUTES，
    // 否则导航永远解析不到它。
    route: 'system.resources',
    component: LegacySystemResourcesModule,
    layout: 'page',
    groupKey: 'settingsV2.groups.system',
    routeTitleKey: 'settingsV2.nav.resources',
    settingId: 'system.resources'
  }
]

const LEGACY_BY_ROUTE = new Map<SettingsRoute, SettingsModuleEntry>(
  LEGACY_MODULES.map((m) => [m.route, m])
)

/** flag 顺序固定，保证同一 route 被重复注册时解析结果确定（并在 DEV 下告警）。 */
const PHASE2_FLAGS: Phase2Flag[] = ['ai', 'userscripts', 'remote']

const PHASE2_MODULES: Record<Phase2Flag, Partial<Record<SettingsRoute, Phase2ModuleOverride>>> = {
  ai: aiPhase2Modules,
  userscripts: userscriptsPhase2Modules,
  remote: remotePhase2Modules
}

/** 找出某个 route 在哪个 flag 的 phase2 注册表里（支持 phase2 全新 route）。 */
function findPhase2Override(
  route: SettingsRoute
): { flag: Phase2Flag; override: Phase2ModuleOverride } | undefined {
  let hit: { flag: Phase2Flag; override: Phase2ModuleOverride } | undefined
  for (const flag of PHASE2_FLAGS) {
    const override = PHASE2_MODULES[flag][route]
    if (!override) continue
    if (hit && import.meta.env.DEV) {
      console.warn(
        `[settings/modules] route "${route}" 同时注册在 phase2 flag "${hit.flag}" 与 "${flag}"，` +
          '只采用前者；请只在一个 phase2 注册表里登记同一个 route。'
      )
    }
    if (!hit) hit = { flag, override }
  }
  return hit
}

/** LEGACY ∪ PHASE2 的 route 并集（legacy 顺序在前，phase2 全新 route 追加在后）。 */
function collectRoutes(): SettingsRoute[] {
  const routes: SettingsRoute[] = LEGACY_MODULES.map((m) => m.route)
  const seen = new Set<SettingsRoute>(routes)
  for (const flag of PHASE2_FLAGS) {
    for (const key of Object.keys(PHASE2_MODULES[flag]) as SettingsRoute[]) {
      if (seen.has(key)) continue
      seen.add(key)
      routes.push(key)
    }
  }
  return routes
}

function resolveModule(route: SettingsRoute): SettingsModuleEntry | undefined {
  const legacy = LEGACY_BY_ROUTE.get(route)
  const found = findPhase2Override(route)

  // 只有 phase2 注册、无 legacy 锚：开发期明确告警，避免静默失效。
  if (!legacy && found && import.meta.env.DEV) {
    console.warn(
      `[settings/modules] route "${route}" 仅在 phase2 注册表（flag="${found.flag}"）中注册，没有 legacy 锚点；` +
        (isPhase2Enabled(found.flag)
          ? '将渲染 phase2 组件。'
          : '当前 flag 被关闭（mir.settings.phase2.<flag> === "0"），该 route 不会渲染。') +
        '请确认该 route 已存在于 stores/ui.ts 的 SettingsRoute / VALID_SETTINGS_ROUTES，否则导航解析不到它。'
    )
  }

  // P0 / flag 关闭 / 未注册 phase2 条目 → legacy（0 行为变化）
  if (!found || !isPhase2Enabled(found.flag)) return legacy

  const override = found.override
  if (!override.component) {
    if (import.meta.env.DEV) {
      console.warn(
        `[settings/modules] phase2 条目 "${route}"（flag="${found.flag}"）缺少 component，已回退 legacy 组件。`
      )
    }
    return legacy
  }

  if (!legacy) {
    // 全新 route：必须自备 layout / groupKey / routeTitleKey，否则无法渲染。
    if (!override.layout || !override.groupKey || !override.routeTitleKey) {
      if (import.meta.env.DEV) {
        console.warn(
          `[settings/modules] phase2 全新 route "${route}"（flag="${found.flag}"）缺少 ` +
            'layout / groupKey / routeTitleKey，无法渲染，已跳过。'
        )
      }
      return undefined
    }
  }

  const base: SettingsModuleEntry = legacy ?? {
    route,
    component: override.component,
    layout: override.layout as SettingsModuleEntry['layout'],
    groupKey: override.groupKey as string,
    routeTitleKey: override.routeTitleKey as string
  }

  // `{ ...legacy, ...override }`：override 字段优先（layout/groupKey/routeTitleKey/settingId 均可覆盖）
  return { ...base, ...override, route }
}

export const SETTINGS_MODULES: SettingsModuleEntry[] = collectRoutes()
  .map(resolveModule)
  .filter((m): m is SettingsModuleEntry => Boolean(m))

/** 按 route 取模块条目；正式页面（overview/general/... 等 8 个）不在注册表内，返回 undefined。 */
export function moduleForRoute(route: SettingsRoute): SettingsModuleEntry | undefined {
  return SETTINGS_MODULES.find((m) => m.route === route)
}
