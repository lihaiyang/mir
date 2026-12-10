/**
 * 构造 macOS / 跨平台「关于 MIR」面板（app.setAboutPanelOptions）配置。
 *
 * 热更新运行时，Electron 的 `app.getVersion()` 仍返回外壳（app.asar / Info.plist）版本；
 * 若不显式设置 `applicationVersion`，macOS 菜单栏「关于 MIR」会继续显示旧壳版本号。
 * 本模块保持零 Electron 运行时依赖，便于主进程与自测脚本直接复用。
 */

export interface AboutPanelVersionInput {
  /** 应用显示名称（如 app.name） */
  applicationName?: string
  /** 当前实际生效版本（热更生效时为热更版本，否则为壳版本） */
  version: string
  /** 外壳版本（app.getVersion()） */
  shellVersion: string
  /** 当前是否处于热更新运行态 */
  isHotUpdated: boolean
}

export interface MirAboutPanelOptions {
  applicationName?: string
  applicationVersion: string
  version: string
}

/**
 * 根据热更新运行时信息构造传给 `app.setAboutPanelOptions(...)` 的选项：
 * - `applicationVersion` 始终为当前生效版本（热更后即新版本）；
 * - 若处于热更新运行态（且壳版本与热更版本不同），在 macOS 副版本字段 `version` 中标注
 *   `hot · shell <shellVersion>`，面板将展示为 `Version <version> (hot · shell <shellVersion>)`；
 * - 普通态下 `version` 置空字符串，避免覆盖/重复显示为 `Version 0.3.50 (0.3.50)`。
 */
export function buildAboutPanelOptions(input: AboutPanelVersionInput): MirAboutPanelOptions {
  const effectiveVersion = (input.version || input.shellVersion || '').trim()
  const shellVersion = (input.shellVersion || effectiveVersion).trim()
  const showHotMeta = Boolean(input.isHotUpdated && shellVersion && shellVersion !== effectiveVersion)

  const options: MirAboutPanelOptions = {
    applicationVersion: effectiveVersion,
    version: showHotMeta ? `hot · shell ${shellVersion}` : ''
  }

  if (input.applicationName) {
    options.applicationName = input.applicationName
  }

  return options
}
