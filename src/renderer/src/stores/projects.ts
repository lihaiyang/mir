import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import { v4 as uuidv4 } from 'uuid'
import { toPlainObject } from '../utils'
import { unwrapReactiveDeep } from '../utils/reactivePlain'
import i18n from '../i18n'
import { useTabStore } from './tabs'
import { BROWSER_PANEL_ORDER_KEY } from './browser'
import {
  normalizePinnedPluginIds,
  prunePinnedIds,
  appendPinnedOrderKey,
  migratePinnedSidebarOrder,
  normalizePinnedSidebarOrder,
  pluginIdsFromOrder,
  pluginOrderKey,
  prunePinnedOrderKeys,
  removePinnedOrderKey,
  reorderPinnedOrder
} from '../components/left/sidebarModel'
import {
  normalizeRemoteBinding,
  remotePoolKey,
  type RemoteJumpHop,
  type RemoteProjectBinding
} from '../../../shared/remoteProject'

export interface Project {
  id: string
  name: string
  path: string
  /**
   * 内置「虚拟项目」标记。带此字段的条目不是真实目录项目：不可重命名/移除，
   * 图标与副标题也不同。之所以做成 projects 里的登记项（而不是新的 view kind），
   * 是为了让它天然获得 PaneGroup 常驻 DOM + Teleport 目标 + webview 保活
   * （新 view kind 会卸载 PaneGroup → 杀 PTY / webview 全量重载）。
   */
  virtual?: 'mir-workspace'
  /**
   * 真·远程项目绑定（SSH 远程主机 / 容器内的目录）。
   *
   * 铁律：`path` 永远是**本地锚点目录**（真实存在的空目录），远程根只存在
   * `remote.remotePath`。把远程路径写进 `path` 会让 fs.existsSync / chokidar / git /
   * path.resolve 全部误判成本地命中。
   *
   * 注意：远程项目**不设** `virtual`（那是 mir-workspace 专用，设了用户无法移除项目）。
   */
  remote?: RemoteProjectBinding
}

/** Mir 工作区（常驻虚拟项目）的固定 id，跨会话稳定，便于工具与自测引用。 */
export const MIR_WORKSPACE_PROJECT_ID = 'mir-workspace'

/**
 * 磁盘上的老项目数据可能还是老的远程绑定结构（没有 `poolKey`）：
 * 读取时统一走 `normalizeRemoteBinding` 转成当前结构（缺 `poolKey` 就现算，来源字段收进 `source`）。
 * 转换失败（数据损坏）时原样保留，交给连接时的校验去报错。
 */
function normalizeStoredProject(project: Project): Project {
  if (!project || typeof project !== 'object' || !project.remote) return project
  try {
    return { ...project, remote: normalizeRemoteBinding(project.remote) }
  } catch {
    return project
  }
}

export const useProjectStore = defineStore('projects', () => {
  const projects = ref<Project[]>([])
  const activeProjectId = ref<string | null>(null)
  const itemOrder = ref<string[]>([])
  // Keys pinned to the top of the left pane, in their own display order.
  // **统一顺序**：项目/网页/浏览器 key（project: / webpage: / browser:）与插件 key
  // （plugin:<id>）混排在同一份列表里 —— 固定区可跨类型拖拽排序。
  // `itemOrder` stays the full flat order (used for the unpinned list and for
  // workspace snapshots); pinned keys simply get rendered in a group above.
  const pinnedOrder = ref<string[]>([])
  // 已固定的插件（global view id）。插件行不参与 itemOrder，所以单独存一份；
  // 它是 pinnedOrder 的插件切片（派生镜像，由 syncPinnedPluginsFromOrder 回写），
  // 仍单独落盘 `pinnedPlugins` 以兼容旧版本读到的数据。
  const pinnedPlugins = ref<string[]>([])

  const activeProject = computed(() =>
    projects.value.find(p => p.id === activeProjectId.value) ?? null
  )

  /**
   * 锚点兜底解析的记账（**负缓存**）：每个项目只向主进程问一次。
   *
   * 为什么要它：主进程的启动迁移只在开机跑一次，而旧版插件是在 MIR **运行中**写
   * `.mir/rules.md` 再登记项目的 —— 不重启就一直是「本地空目录」，会出现
   * 「Agent 在远程 / 终端在本地」的分裂态。这里在需要判定远程身份时补一次现算。
   *
   * 为什么要有负缓存：文件树每 3 秒轮询一次，没有记账就会退化成 IPC 风暴。
   */
  const anchorResolveAttempted = new Set<string>()
  const anchorResolveInflight = new Map<string, Promise<RemoteProjectBinding | null>>()

  /**
   * 确保项目的远程身份被判定过：已有 `remote` 直接返回；否则向主进程现算**一次**
   * （`remote:resolve-anchor`，与启动迁移共用同一实现），命中就写回 store 并持久化，
   * 后续所有判定（文件树 / 终端 / 编辑器）都走 `project.remote` 快路径。
   *
   * 解析不到返回 `null`，调用方按本地项目处理（保持现状）。
   */
  async function ensureAnchorRemote(project: Project | null): Promise<RemoteProjectBinding | null> {
    if (!project) return null
    // 返回值会直接进 IPC（remoteConnect / remoteStatus）：必须是纯对象，
    // 不能把 store 里的响应式代理交出去（与 addRemoteProject 口径保持一致）。
    if (project.remote) return unwrapReactiveDeep(project.remote)
    if (project.virtual || !project.path) return null
    const inflight = anchorResolveInflight.get(project.id)
    if (inflight) return inflight
    if (anchorResolveAttempted.has(project.id)) return null
    anchorResolveAttempted.add(project.id)
    const task = (async (): Promise<RemoteProjectBinding | null> => {
      try {
        const binding = await window.electronAPI.remoteResolveAnchor(project.path)
        if (!binding) return null
        let normalized: RemoteProjectBinding
        try {
          normalized = normalizeRemoteBinding(binding)
        } catch {
          return null
        }
        const target = projects.value.find(p => p.id === project.id)
        if (target && !target.remote) {
          target.remote = normalized
          await persist()
        }
        return normalized
      } catch {
        return null
      } finally {
        anchorResolveInflight.delete(project.id)
      }
    })()
    anchorResolveInflight.set(project.id, task)
    return task
  }

  /**
   * 存量项目的锚点兜底（后台跑，不阻塞启动）：
   * 覆盖「启动迁移没跑到 / 同 poolKey 去重被跳过 / 用户刚恢复 `.mir` 目录」这些情况。
   * 每个项目只解析一次（负缓存）。
   */
  async function resolveAnchorProjects(): Promise<void> {
    for (const project of [...projects.value]) {
      if (project.remote || project.virtual) continue
      await ensureAnchorRemote(project).catch(() => null)
    }
  }

  async function load() {
    const stored = await window.electronAPI.storeGet('projects')
    if (Array.isArray(stored)) projects.value = (stored as Project[]).map(normalizeStoredProject)
    const aid = await window.electronAPI.storeGet('activeProjectId')
    if (typeof aid === 'string') activeProjectId.value = aid
    const order = await window.electronAPI.storeGet('itemOrder')
    if (Array.isArray(order) && order.length > 0) {
      itemOrder.value = order as string[]
    } else {
      // Migrate: populate itemOrder from existing projects
      itemOrder.value = projects.value.map(p => 'project:' + p.id)
    }
    // 固定区顺序：统一列表（项目/网页/浏览器 key + plugin:<id>）。
    // 老版本把插件单独存在 pinnedPlugins —— migratePinnedSidebarOrder 会把它们
    // 按原顺序追加到末尾（与老版本的「项目段 → 插件段」视觉顺序一致），幂等。
    const rawPinned = await window.electronAPI.storeGet('pinnedOrder')
    const legacyPinnedPlugins = normalizePinnedPluginIds(await window.electronAPI.storeGet('pinnedPlugins'))
    const unifiedPinned = migratePinnedSidebarOrder(rawPinned, legacyPinnedPlugins)
    pinnedOrder.value = unifiedPinned
    pinnedPlugins.value = pluginIdsFromOrder(unifiedPinned)
    // 迁移发生了（归一化 / 追加了老插件 key）才写回，避免每次启动都落盘
    if (JSON.stringify(normalizePinnedSidebarOrder(rawPinned)) !== JSON.stringify(unifiedPinned)) {
      await persistPinned()
    }
    // The built-in browser panel used to sit in a fixed entry outside
    // itemOrder. It is a normal sortable row now: seed it once so existing
    // users still find it at the top. The flag keeps a later user-chosen
    // unpin from being undone on the next launch.
    const panelMigrated = await window.electronAPI.storeGet('browserPanelPinnedMigrated')
    if (panelMigrated !== true) {
      if (!itemOrder.value.includes(BROWSER_PANEL_ORDER_KEY)) {
        itemOrder.value.unshift(BROWSER_PANEL_ORDER_KEY)
      }
      if (!pinnedOrder.value.includes(BROWSER_PANEL_ORDER_KEY)) {
        pinnedOrder.value.unshift(BROWSER_PANEL_ORDER_KEY)
      }
      await persistOrder()
      await persistPinned()
      await window.electronAPI.storeSet('browserPanelPinnedMigrated', true)
    } else if (!itemOrder.value.includes(BROWSER_PANEL_ORDER_KEY)) {
      // Safety net: the panel must always have an order slot, otherwise it
      // would vanish from the left pane.
      itemOrder.value.unshift(BROWSER_PANEL_ORDER_KEY)
      await persistOrder()
    }
    // 存量项目的锚点兜底解析（后台跑，不阻塞首屏；每个项目只解析一次）。
    void resolveAnchorProjects().catch(() => {})
  }

  async function persist() {
    await window.electronAPI.storeSet('projects', toPlainObject(projects.value))
    await window.electronAPI.storeSet('activeProjectId', activeProjectId.value)
  }

  async function persistOrder() {
    await window.electronAPI.storeSet('itemOrder', toPlainObject(itemOrder.value))
  }

  async function persistPinned() {
    await window.electronAPI.storeSet('pinnedOrder', toPlainObject(pinnedOrder.value))
  }

  async function persistPinnedPlugins() {
    await window.electronAPI.storeSet('pinnedPlugins', toPlainObject(pinnedPlugins.value))
  }

  /** 统一顺序 → pinnedPlugins 派生镜像（只取 plugin: key，保持顺序）。 */
  function syncPinnedPluginsFromOrder(): void {
    pinnedPlugins.value = pluginIdsFromOrder(pinnedOrder.value)
  }

  function isPluginPinned(id: string): boolean {
    return pinnedPlugins.value.includes(id)
  }

  // 新固定一项：追加到固定区末尾（Mirai 之后、最后一个固定项之后）。
  async function pinPlugin(id: string) {
    if (!id || isPluginPinned(id)) return
    pinnedOrder.value = appendPinnedOrderKey(pinnedOrder.value, pluginOrderKey(id))
    syncPinnedPluginsFromOrder()
    await persistPinned()
    await persistPinnedPlugins()
  }

  async function unpinPlugin(id: string) {
    if (!isPluginPinned(id)) return
    pinnedOrder.value = removePinnedOrderKey(pinnedOrder.value, pluginOrderKey(id))
    syncPinnedPluginsFromOrder()
    await persistPinned()
    await persistPinnedPlugins()
  }

  async function togglePluginPin(id: string) {
    if (isPluginPinned(id)) await unpinPlugin(id)
    else await pinPlugin(id)
  }

  /**
   * 清理失效的插件固定 id（插件被卸载 / 禁用后残留在 mir-state.json 的脏数据）。
   * `knownIds` = 当前插件注册表里真实存在的 global view id。
   *
   * ⚠️ 调用方必须在**插件异步加载完成之后**（areRendererPluginsInitialized() === true）
   * 才调用，否则空注册表会把用户已固定的插件全清掉。有变化才落盘。
   */
  async function prunePinnedPlugins(knownIds: readonly string[]): Promise<boolean> {
    const next = prunePinnedIds(pinnedPlugins.value, knownIds)
    if (next.length === pinnedPlugins.value.length) return false
    pinnedPlugins.value = next
    // 同步清掉统一顺序里的失效 plugin: key（其余 key 的相对顺序原样保留）
    pinnedOrder.value = prunePinnedOrderKeys(pinnedOrder.value, knownIds)
    await persistPinned()
    await persistPinnedPlugins()
    return true
  }

  function isPinned(key: string): boolean {
    return pinnedOrder.value.includes(key)
  }

  // Pin an existing item to the end of the pinned group（Mirai 之后、最后一个
  // 固定项之后）。The item keeps its itemOrder slot, so unpinning restores its
  // old position in the normal list.
  async function pinItem(key: string) {
    if (!itemOrder.value.includes(key) || pinnedOrder.value.includes(key)) return
    pinnedOrder.value = appendPinnedOrderKey(pinnedOrder.value, key)
    await persistPinned()
  }

  async function unpinItem(key: string) {
    if (!pinnedOrder.value.includes(key)) return
    pinnedOrder.value = removePinnedOrderKey(pinnedOrder.value, key)
    await persistPinned()
  }

  async function togglePin(key: string) {
    if (isPinned(key)) await unpinItem(key)
    else await pinItem(key)
  }

  // Reorder inside the pinned group（项目与插件混排的统一顺序）。Both keys must be pinned.
  async function reorderPinnedByKey(fromKey: string, toKey: string) {
    const next = reorderPinnedOrder(pinnedOrder.value, fromKey, toKey)
    if (next.length === pinnedOrder.value.length && next.every((k, i) => k === pinnedOrder.value[i])) return
    pinnedOrder.value = next
    // pinnedPlugins 是统一顺序的插件切片（派生镜像）：重排后必须同步 + 落盘，
    // 否则镜像里插件顺序还是旧的（回退旧版本 / 其他读 pinnedPlugins 的地方会拿错顺序）。
    syncPinnedPluginsFromOrder()
    await persistPinned()
    await persistPinnedPlugins()
  }

  async function addProject(folderPath: string) {
    const name = folderPath.split('/').pop() || folderPath
    const project: Project = { id: uuidv4(), name, path: folderPath }
    projects.value.push(project)
    useTabStore().ensureProject(project.id)
    activeProjectId.value = project.id
    itemOrder.value.push('project:' + project.id)
    await persist()
    await persistOrder()
    // 运行期登记的锚点目录：立刻解析一次远程身份，用户不用重启就能拿到远程文件树/终端/Agent。
    await ensureAnchorRemote(project).catch(() => null)
    // 同上：返回给调用方的 project 必须是纯对象（而不是 projects 深 ref 里的代理）。
    return unwrapReactiveDeep(projects.value.find(p => p.id === project.id) ?? project)
  }

  /**
   * 跳板机链的「连接字段」签名（**不包括 label**）：空数组与 `undefined` 等价。
   *
   * 用途：同一 poolKey（host:port:user:remotePath）以不同跳板机链重复添加时，
   * 判断链接参数是否真的变了（变了就必须写回，否则新的 hops 被静默丢弃）。
   */
  function hopsSignature(hops?: RemoteJumpHop[]): string {
    const list = Array.isArray(hops) ? hops : []
    return list
      .map((hop) => {
        const port = Number(hop?.port ?? 22) || 22
        const user = String(hop?.user ?? '').trim()
        const keyPath = String(hop?.keyPath ?? '').trim()
        return `${String(hop?.host ?? '').trim()}:${port}:${user}:${keyPath}:${hop?.useAgent === true ? '1' : '0'}`
      })
      .join('|')
  }

  /**
   * 登记一个「真·远程项目」：本地只建一个锚点目录，远程根存在 `remote.remotePath`。
   *
   * - 锚点目录由**主进程**创建（渲染层不直接碰 fs），路径规则见 src/main/remote/anchor.ts；
   * - 同一 `(host, port, user, remotePath)`（= poolKey）已存在则**复用并激活**，不重复建；
   *   但若新的 `hops` 与既有不同（poolKey 不含 hops），**写回** `remote.hops`，
   *   不静默丢弃用户新填的跳板机链；
   * - **不设** `virtual`（否则用户无法移除项目）。
   */
  async function addRemoteProject(
    binding: Omit<RemoteProjectBinding, 'anchorPath'> & { anchorPath?: string }
  ): Promise<Project> {
    const existing = projects.value.find(
      (p) => p.remote && (p.remote.poolKey || remotePoolKey(p.remote)) === binding.poolKey
    )
    if (existing) {
      // 同一 poolKey 可能以**不同的跳板机链**重复添加（poolKey 不含 hops）：
      // 旧实现直接返回既有项目，导致新的 hops 被静默丢弃（连接仍走旧链路）。
      // 这里按连接字段比对，变了就写回 `remote.hops` 并落盘；主进程的 transportKey
      // 含 hops，会自动重连，语义安全。
      const nextHops = binding.hops && binding.hops.length > 0 ? unwrapReactiveDeep(binding.hops) : undefined
      const currentHops = existing.remote?.hops
      if (existing.remote && hopsSignature(nextHops) !== hopsSignature(currentHops)) {
        const nextRemote: RemoteProjectBinding = unwrapReactiveDeep(existing.remote)
        if (nextHops) nextRemote.hops = nextHops
        else delete nextRemote.hops
        existing.remote = nextRemote
      }
      useTabStore().ensureProject(existing.id)
      activeProjectId.value = existing.id
      await persist()
      // 同口径：返回纯对象，不把 store 里的响应式代理交给调用方。
      return unwrapReactiveDeep(existing)
    }

    let anchorPath = binding.anchorPath || ''
    if (!anchorPath) {
      const created = await window.electronAPI.remoteProjectAdd({
        host: binding.host,
        port: binding.port,
        user: binding.user,
        remotePath: binding.remotePath
      })
      anchorPath = created.anchorPath
    }
    const remote: RemoteProjectBinding = { ...binding, anchorPath }
    const name = binding.remotePath.split('/').filter(Boolean).pop() || binding.host
    const project: Project = { id: uuidv4(), name, path: anchorPath, remote }
    projects.value.push(project)
    useTabStore().ensureProject(project.id)
    activeProjectId.value = project.id
    itemOrder.value.push('project:' + project.id)
    await persist()
    await persistOrder()
    return project
  }

  async function removeProject(id: string) {
    const idx = projects.value.findIndex(p => p.id === id)
    if (idx === -1) return
    // 虚拟项目不可移除（左栏 UI 已禁用入口，这里是最后一道守卫）
    if (projects.value[idx].virtual) return
    const removed = projects.value[idx]
    projects.value.splice(idx, 1)
    if (activeProjectId.value === id) {
      activeProjectId.value = projects.value[0]?.id ?? null
    }
    itemOrder.value = itemOrder.value.filter(o => o !== 'project:' + id)
    const pinIdx = pinnedOrder.value.indexOf('project:' + id)
    if (pinIdx !== -1) pinnedOrder.value.splice(pinIdx, 1)
    // Cascade: drop the project's pane tree / tab groups so they don't linger
    // in memory (and in the persisted state) after the project is gone.
    // Terminal scrollback sessions are pruned reactively by App.vue's watcher.
    await useTabStore().purgeProject(id)
    // 远程项目：删项目必须同步断开 SSH（intentional=true 停掉自动重连）。
    // 否则连接池里那条连接会活到应用退出，而且意外断开后 supervisor 还会
    // 无限退避重连（后台永生）—— 项目已经不在列表里了。
    // 同一 poolKey 可能被多个项目共用同一条连接，所以只在没有任何剩余项目
    // 再用这个 poolKey 时才断开。
    if (removed.remote) {
      const stillUsed = projects.value.some((p) => p.remote?.poolKey === removed.remote!.poolKey)
      if (!stillUsed) {
        try {
          await window.electronAPI.remoteDisconnect(removed.remote.poolKey)
        } catch {
          // 断开失败不该阻断移除流程（应用退出时 pool.disposeAll 还会再收一次尾）
        }
      }
    }
    await persist()
    await persistOrder()
    await persistPinned()
  }

  async function renameProject(id: string, newName: string) {
    const p = projects.value.find(p => p.id === id)
    // 虚拟项目的显示名由 i18n 决定，不参与重命名
    if (p && !p.virtual) { p.name = newName; await persist() }
  }

  /**
   * 幂等创建左栏常驻的「Mir 工作区」虚拟项目。
   *
   * 刻意不复用 addProject：addProject 会抢焦点（设 activeProjectId）、按目录名
   * 生成 name、并要求真实目录。这里只登记一个空工作区，让 PaneGroup 有一个稳定
   * 的宿主项目 id（标签栏/分屏/webview 保活全部复用现有项目级机制）。
   */
  async function ensureMirWorkspace(): Promise<Project> {
    const existing = projects.value.find(
      p => p.virtual === 'mir-workspace' || p.id === MIR_WORKSPACE_PROJECT_ID
    )
    if (existing) {
      // 老数据可能只有 id 没有 virtual 标记，补上，否则左栏会当成真实目录项目
      if (!existing.virtual) {
        existing.virtual = 'mir-workspace'
        await persist()
      }
      useTabStore().ensureProject(existing.id)
      if (!itemOrder.value.includes('project:' + existing.id)) {
        itemOrder.value.push('project:' + existing.id)
        await persistOrder()
      }
      return existing
    }

    let home = ''
    try {
      home = (await window.electronAPI.getPath('home')) || ''
    } catch {
      /* ignore：虚拟项目不需要真实目录，拿不到 home 也不影响 */
    }

    const project: Project = {
      id: MIR_WORKSPACE_PROJECT_ID,
      name: i18n.global.t('leftPane.mirWorkspace'),
      path: home,
      virtual: 'mir-workspace'
    }
    projects.value.push(project)
    useTabStore().ensureProject(project.id)
    // 追加到列表末尾：常驻但不抢首屏，也不打乱用户已有排序
    if (!itemOrder.value.includes('project:' + project.id)) {
      itemOrder.value.push('project:' + project.id)
    }
    await persist()
    await persistOrder()
    return project
  }

  async function reorderItems(from: number, to: number) {
    const [item] = itemOrder.value.splice(from, 1)
    itemOrder.value.splice(to, 0, item)
    await persistOrder()
  }

  // Key-based reorder: safer than index-based reorder when the rendered list
  // is a filtered view of itemOrder (e.g. browser projects / web pages).
  async function reorderItemsByKey(fromKey: string, toKey: string) {
    if (fromKey === toKey) return
    const from = itemOrder.value.indexOf(fromKey)
    const to = itemOrder.value.indexOf(toKey)
    if (from === -1 || to === -1) return
    const [item] = itemOrder.value.splice(from, 1)
    itemOrder.value.splice(to, 0, item)
    await persistOrder()
  }

  // Key-based move: finds the item's actual position in itemOrder and moves it
  // direction: -1 (up) or +1 (down)
  async function moveItem(key: string, direction: -1 | 1) {
    const idx = itemOrder.value.indexOf(key)
    if (idx === -1) return
    const targetIdx = idx + direction
    if (targetIdx < 0 || targetIdx >= itemOrder.value.length) return
    const [item] = itemOrder.value.splice(idx, 1)
    itemOrder.value.splice(targetIdx, 0, item)
    await persistOrder()
  }

  function addToOrder(key: string) {
    if (!itemOrder.value.includes(key)) {
      itemOrder.value.push(key)
      persistOrder()
    }
  }

  function removeFromOrder(key: string) {
    itemOrder.value = itemOrder.value.filter(o => o !== key)
    const pinIdx = pinnedOrder.value.indexOf(key)
    if (pinIdx !== -1) {
      pinnedOrder.value.splice(pinIdx, 1)
      persistPinned()
    }
    persistOrder()
  }

  async function setActiveProject(id: string | null) {
    activeProjectId.value = id
    await persist()
  }

  return {
    projects, activeProjectId, activeProject, itemOrder, pinnedOrder, pinnedPlugins,
    load, persist, persistOrder, persistPinned, persistPinnedPlugins, addProject, addRemoteProject, removeProject,
    renameProject, ensureMirWorkspace, reorderItems, reorderItemsByKey, moveItem, addToOrder, removeFromOrder,
    isPinned, pinItem, unpinItem, togglePin, reorderPinnedByKey,
    isPluginPinned, pinPlugin, unpinPlugin, togglePluginPin, prunePinnedPlugins,
    syncPinnedPluginsFromOrder,
    ensureAnchorRemote, resolveAnchorProjects,
    setActiveProject
  }
})
