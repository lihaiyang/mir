/**
 * 设置面板重构 Phase 2 的功能开关。
 *
 * 每条工作流（AI & Engine / Extensions / Connect）各占一个 flag：
 * 注册表在 flag 开启且「新页面组件已存在」时使用新页面，否则回退到 v0.3.64 的旧组件，
 * 保证 P0 阶段 0 行为变化。
 *
 * 默认值：常量全部为 true（Phase 2 落地后即为默认路径）。
 * 回退方式：在 DevTools / 任意脚本里执行
 *   localStorage.setItem('mir.settings.phase2.<flag>', '0')
 * 即可让对应分组回退到旧组件；删除该 key 或设为其他值即恢复默认。
 *
 * ⚠️ 生效时机：`SETTINGS_MODULES`（settings/modules/index.ts）在**模块导入时一次性求值**，
 * 所以修改 localStorage 后**必须刷新渲染进程（Cmd/Ctrl+R / 重新打开设置）才生效**，
 * 不是即时热切。若后续需要运行时热切，应把注册表改为惰性求值
 * （例如 `moduleForRoute()` 内部按需 resolve 并缓存到 computed / 监听 storage 事件）。
 */
export type Phase2Flag = 'ai' | 'userscripts' | 'remote'

/** 各 flag 的编译期默认值（P0 阶段仍为 true，但新组件尚未注册 → 实际仍走旧组件）。 */
const PHASE2_DEFAULTS: Record<Phase2Flag, boolean> = {
  ai: true,
  userscripts: true,
  remote: true
}

/** localStorage 键：mir.settings.phase2.<flag> */
export function phase2StorageKey(flag: Phase2Flag): string {
  return `mir.settings.phase2.${flag}`
}

/**
 * 某个 Phase 2 分组是否启用新页面。
 *
 * 仅当 localStorage 显式写入 `'0'` 时回退到旧组件；
 * 其余情况（无 key / 读取失败 / 其他值）都返回常量默认值。
 */
export function isPhase2Enabled(flag: Phase2Flag): boolean {
  try {
    if (typeof localStorage !== 'undefined' && localStorage.getItem(phase2StorageKey(flag)) === '0') {
      return false
    }
  } catch {
    // 隐私模式等场景下 localStorage 可能抛错，忽略并走默认值
  }
  return PHASE2_DEFAULTS[flag]
}
