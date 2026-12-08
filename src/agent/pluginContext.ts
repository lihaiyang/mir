/**
 * MIR Agent 侧读取已启用插件贡献的 Skills 与 Rules（纯 Node 实现，不依赖 electron）。
 *
 * 读取 `<MIR_USER_DATA_DIR>/mir-state.json`（回退检测 `mir-dev` / `mir`）中插件启停状态，
 * 扫描 `<userData>/plugins/<dir>/plugin.json` 里声明的 `skills` 与 `rules`。
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import type { PluginManifest } from '../shared/plugins'

export interface PluginRuleEntry {
  pluginId: string
  pluginName: string
  relPath: string
  content: string
}

const MAX_PLUGIN_RULE_CHARS = 4000

function defaultUserDataDir(): string {
  const override = process.env.MIR_USER_DATA_DIR?.trim()
  if (override) return override
  const appData =
    process.platform === 'darwin'
      ? join(homedir(), 'Library', 'Application Support')
      : process.platform === 'win32'
        ? process.env.APPDATA || join(homedir(), 'AppData', 'Roaming')
        : process.env.XDG_CONFIG_HOME || join(homedir(), '.config')
  const mirDir = join(appData, 'mir')
  if (existsSync(join(mirDir, 'plugins'))) return mirDir
  const devDir = join(appData, 'mir-dev')
  if (existsSync(join(devDir, 'plugins'))) return devDir
  return mirDir
}

function readPluginEnabledMap(userDataDir: string): Record<string, { enabled?: boolean }> {
  const statePath = join(userDataDir, 'mir-state.json')
  if (!existsSync(statePath)) return {}
  try {
    const parsed = JSON.parse(readFileSync(statePath, 'utf-8')) as {
      plugins?: Record<string, { enabled?: boolean }>
    }
    return parsed?.plugins && typeof parsed.plugins === 'object' ? parsed.plugins : {}
  } catch {
    return {}
  }
}

function discoverEnabledPlugins(userDataDir = defaultUserDataDir()): Array<{ manifest: PluginManifest; dir: string }> {
  const pluginsDir = join(userDataDir, 'plugins')
  if (!existsSync(pluginsDir)) return []
  const state = readPluginEnabledMap(userDataDir)
  const records: Array<{ manifest: PluginManifest; dir: string }> = []
  let entries: string[] = []
  try {
    entries = readdirSync(pluginsDir)
  } catch {
    return []
  }
  for (const entry of entries) {
    const pluginDir = join(pluginsDir, entry)
    try {
      if (!statSync(pluginDir).isDirectory()) continue
    } catch {
      continue
    }
    const manifestPath = join(pluginDir, 'plugin.json')
    if (!existsSync(manifestPath)) continue
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8')) as PluginManifest
      if (!manifest?.id) continue
      if (state[manifest.id]?.enabled === false) continue
      records.push({ manifest, dir: pluginDir })
    } catch {
      // ignore invalid manifest
    }
  }
  return records
}

function resolveInsidePluginDir(pluginDir: string, rel: string): string | null {
  const trimmed = rel.trim()
  if (!trimmed) return null
  const root = resolve(pluginDir)
  const target = isAbsolute(trimmed) ? resolve(trimmed) : resolve(root, trimmed)
  if (target !== root && !target.startsWith(`${root}/`) && !target.startsWith(`${root}\\`)) {
    return null
  }
  return target
}

/** 收集已启用插件声明的 skill 路径（目录或 SKILL.md 文件） */
export function loadPluginSkillPaths(): string[] {
  // 若通过测试等未设置 MIR_USER_DATA_DIR，且不存在任何 plugins 目录，直接返回空
  if (!process.env.MIR_USER_DATA_DIR?.trim()) {
    const def = defaultUserDataDir()
    if (!existsSync(join(def, 'plugins'))) return []
  }
  const paths: string[] = []
  const seen = new Set<string>()
  for (const { manifest, dir } of discoverEnabledPlugins()) {
    if (!Array.isArray(manifest.skills)) continue
    for (const rel of manifest.skills) {
      if (typeof rel !== 'string') continue
      const target = resolveInsidePluginDir(dir, rel)
      if (!target || !existsSync(target) || seen.has(target)) continue
      seen.add(target)
      paths.push(target)
    }
  }
  return paths
}

/** 读取已启用插件声明的 rules 文档内容 */
export function loadPluginRules(): PluginRuleEntry[] {
  if (!process.env.MIR_USER_DATA_DIR?.trim()) {
    const def = defaultUserDataDir()
    if (!existsSync(join(def, 'plugins'))) return []
  }
  const rules: PluginRuleEntry[] = []
  for (const { manifest, dir } of discoverEnabledPlugins()) {
    if (!Array.isArray(manifest.rules)) continue
    for (const rel of manifest.rules) {
      if (typeof rel !== 'string') continue
      const target = resolveInsidePluginDir(dir, rel)
      if (!target || !existsSync(target)) continue
      try {
        if (!statSync(target).isFile()) continue
        const raw = readFileSync(target, 'utf-8').trim()
        if (!raw) continue
        const content =
          raw.length > MAX_PLUGIN_RULE_CHARS
            ? `${raw.slice(0, MAX_PLUGIN_RULE_CHARS)}\n…（插件规则已截断）`
            : raw
        rules.push({
          pluginId: manifest.id,
          pluginName: manifest.name || manifest.id,
          relPath: rel.trim(),
          content
        })
      } catch {
        // ignore unreadable rule file
      }
    }
  }
  return rules
}
