/**
 * 左侧栏「项目 / 插件 Tab + 固定区」的纯函数模型。
 *
 * 这里只放**无 store、无 DOM、无 window 依赖**的逻辑，方便
 * scripts/sidebar-tabs-selftest.mjs 直接 esbuild 打包后断言。
 * 真实状态（pinnedPlugins / 当前 Tab / 搜索词）由 stores/projects.ts 与
 * LeftPane.vue 持有，本模块只做归一化、过滤与分组。
 */

export type SidebarTab = 'projects' | 'plugins'

/** Tab 的展示顺序（Tab 栏按此顺序渲染）。 */
export const SIDEBAR_TABS: readonly SidebarTab[] = ['projects', 'plugins']

export interface GlobalViewLike {
  id: string
  label: string
  subtitle?: string
}

/**
 * 「项目 / 网页 / 浏览器」行渲染所需的全部展示数据。
 * 由 LeftPane 的 rowView() 组装（那里能拿到 store / i18n），
 * LeftItemRow.vue 只负责画，不直接读 store。
 */
export interface LeftItemRowView {
  key: string
  title: string
  icon: string
  isSite: boolean
  siteUrl: string
  siteFavicon: string
  remoteTag: string
  /** 仅功能状态（远程认证 / 超时…）；普通路径与 URL 不再进副标题 */
  subtitle: string
  subtitleTitle: string
  tabCount: number
  tabCountTitle: string
  unread: number
  unreadLabel: string
  unreadTitle: string
  active: boolean
  needsAuth: boolean
  pinned: boolean
  pinTitle: string
  canAgent: boolean
  agentTitle: string
}

/** 「插件（全局视图）」行渲染所需的展示数据（LeftPluginRow.vue）。 */
export interface LeftPluginRowView {
  id: string
  label: string
  icon: string
  isEmoji: boolean
  badge: string
  /** 徽标样式：'' | 'is-danger' | 'is-accent' */
  badgeClass: string
  hasSettings: boolean
  settingsTitle: string
  pinned: boolean
  pinTitle: string
  active: boolean
}

/**
 * 归一化持久化的 `pinnedPlugins`（与 pinnedOrder 同口径）：
 * 只收字符串、去首尾空白、去空串、去重、可选按已知插件 id 过滤失效项。
 */
export function normalizePinnedPluginIds(raw: unknown, knownIds?: Iterable<string>): string[] {
  if (!Array.isArray(raw)) return []
  const known = knownIds ? new Set(knownIds) : null
  const seen = new Set<string>()
  const out: string[] = []
  for (const entry of raw) {
    if (typeof entry !== 'string') continue
    const id = entry.trim()
    if (!id || seen.has(id)) continue
    if (known && !known.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

/**
 * 清理失效的插件固定 id（插件被卸载 / 禁用 / 未安装）：保留原固定顺序。
 * 由 projects store 的 prunePinnedPlugins() 在「插件注册表就绪」之后调用。
 */
export function prunePinnedIds(pinnedIds: readonly string[], knownIds: Iterable<string>): string[] {
  const known = new Set(knownIds)
  return pinnedIds.filter((id) => known.has(id))
}

/**
 * 插件 Tab 搜索过滤：范围 = label + subtitle + id，大小写不敏感的子串匹配。
 * 空查询原样返回（拷贝，避免调用方改到源数组）。
 */
export function filterGlobalViews<T extends GlobalViewLike>(views: readonly T[], query: string): T[] {
  const q = String(query ?? '').trim().toLowerCase()
  if (!q) return [...views]
  return views.filter((v) => `${v.label} ${v.subtitle ?? ''} ${v.id}`.toLowerCase().includes(q))
}

/**
 * 固定区里的插件（按 pinnedIds 的固定顺序渲染，新固定的在前）。
 * 已卸载插件留下的失效 id 静默跳过，不打断整个固定区。
 */
export function pinnedGlobalViews<T extends GlobalViewLike>(
  views: readonly T[],
  pinnedIds: readonly string[]
): T[] {
  const byId = new Map(views.map((v) => [v.id, v]))
  const out: T[] = []
  for (const id of pinnedIds) {
    const view = byId.get(id)
    if (view) out.push(view)
  }
  return out
}

/** 未固定的插件（保持注册顺序 = order 升序），可选叠加搜索过滤。 */
export function unpinnedGlobalViews<T extends GlobalViewLike>(
  views: readonly T[],
  pinnedIds: readonly string[],
  query = ''
): T[] {
  const pinned = new Set(pinnedIds)
  return filterGlobalViews(
    views.filter((v) => !pinned.has(v.id)),
    query
  )
}

/**
 * 固定 / 取消固定后的新数组（新固定的放到最前，与 projectStore.pinItem 的
 * `unshift` 语义一致；取消固定回到原位置）。返回新数组，不原地改入参。
 */
export function togglePinnedId(pinnedIds: readonly string[], id: string): string[] {
  const idx = pinnedIds.indexOf(id)
  if (idx === -1) return [id, ...pinnedIds]
  const next = [...pinnedIds]
  next.splice(idx, 1)
  return next
}

/* ───────────── 固定区统一顺序（项目 / 网页 / 浏览器 / 插件混排） ─────────────
   固定区的顺序只有一份持久化状态：projectStore.pinnedOrder（统一 key 列表）。
   项目侧的 key 沿用既有前缀（project: / webpage: / browser:），插件用 `plugin:<id>`。
   Mirai 不在这个列表里 —— 它恒在固定区第一位，因此天然不可拖、不可被挤出。 */

/** 统一顺序里插件 key 的前缀。 */
export const PLUGIN_ORDER_PREFIX = 'plugin:'

export function pluginOrderKey(id: string): string {
  return PLUGIN_ORDER_PREFIX + id
}

export function isPluginOrderKey(key: string): boolean {
  return typeof key === 'string' && key.startsWith(PLUGIN_ORDER_PREFIX)
}

/** `plugin:<id>` → `<id>`；非插件 key 或空 id 返回 null。 */
export function pluginIdFromKey(key: string): string | null {
  if (!isPluginOrderKey(key)) return null
  const id = key.slice(PLUGIN_ORDER_PREFIX.length).trim()
  return id || null
}

/** 归一化统一固定顺序：只收非空字符串、去首尾空白、去重、保序。 */
export function normalizePinnedSidebarOrder(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const entry of raw) {
    if (typeof entry !== 'string') continue
    const key = entry.trim()
    if (!key || seen.has(key)) continue
    seen.add(key)
    out.push(key)
  }
  return out
}

/**
 * 老数据迁移（v0.3.160 及更早）：
 * 老版本把固定项拆成两份 —— `pinnedOrder`（项目/网页/浏览器 key）与
 * `pinnedPlugins`（插件 id），渲染顺序固定是「项目段 → 插件段」。
 * 所以当 rawOrder 里还没有任何 `plugin:` key 时，把老插件固定 id 按原顺序
 * 追加到末尾，得到的统一顺序与老版本看到的视觉顺序完全一致；已经统一过的
 * 数据（含 plugin: key）原样返回 —— 迁移幂等。
 */
export function migratePinnedSidebarOrder(rawOrder: unknown, legacyPluginIds: unknown): string[] {
  const base = normalizePinnedSidebarOrder(rawOrder)
  if (base.some(isPluginOrderKey)) return base
  const out = [...base]
  for (const id of normalizePinnedPluginIds(legacyPluginIds)) {
    const key = pluginOrderKey(id)
    if (!out.includes(key)) out.push(key)
  }
  return out
}

/** 从统一顺序里按顺序取出插件 id（pinnedPlugins 派生镜像用）。 */
export function pluginIdsFromOrder(order: readonly string[]): string[] {
  const out: string[] = []
  for (const key of order) {
    const id = pluginIdFromKey(key)
    if (id) out.push(id)
  }
  return out
}

/**
 * 新固定一项：追加到固定区末尾（Mirai 之后、最后一个固定项之后）。
 * 已在列表里 → 原样返回（拷贝，不原地改入参）。
 */
export function appendPinnedOrderKey(order: readonly string[], key: string): string[] {
  if (!key || order.includes(key)) return [...order]
  return [...order, key]
}

/** 取消固定：从顺序里移除该项，其余条目的相对顺序不变。 */
export function removePinnedOrderKey(order: readonly string[], key: string): string[] {
  return order.filter((k) => k !== key)
}

/**
 * 拖拽重排：把 fromKey 移到 toKey 所在位置。
 * 语义与既有 reorderPinnedByKey 完全一致（先摘出 fromKey，再插到 toKey 原下标处）：
 * 向下拖 → 落在目标下方；向上拖 → 落在目标上方。
 * 任一 key 不存在 / 两者相同 → 原样返回（拷贝）。
 */
export function reorderPinnedOrder(order: readonly string[], fromKey: string, toKey: string): string[] {
  const next = [...order]
  if (fromKey === toKey) return next
  const from = next.indexOf(fromKey)
  const to = next.indexOf(toKey)
  if (from === -1 || to === -1) return next
  const [item] = next.splice(from, 1)
  next.splice(to, 0, item)
  return next
}

/**
 * 清理失效插件 key（插件被卸载 / 禁用 / 未安装）：只动 `plugin:` key，
 * 项目 / 网页 / 浏览器条目与存活插件的相对顺序完全不变。
 * ⚠️ 调用方必须等插件注册表就绪后再调用（否则空注册表会清掉全部插件 key）。
 */
export function prunePinnedOrderKeys(order: readonly string[], knownPluginIds: Iterable<string>): string[] {
  const known = new Set(knownPluginIds)
  return order.filter((key) => {
    const id = pluginIdFromKey(key)
    return id === null || known.has(id)
  })
}
