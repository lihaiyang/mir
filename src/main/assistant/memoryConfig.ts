/**
 * 记忆分层额度的**热读**层（`~/.mir-harness/config.json` 的 `memory` 字段）。
 *
 * 为什么单独抽一层：
 * - 额度现在是用户可配置项，而 `memory.ts` 的全局存储曾经在**模块加载时**把
 *   3600/25/350 写死进 store —— 改完配置必须重启进程才生效，等于没配置；
 * - 主进程（bridge / memoryLibrary / UI 索引）与 agent 进程（系统提示词、工具描述）
 *   两头都要用同一份当前值，而且必须**每次使用时才读**（热读）；
 * - 配置文件与校验规则沿用 `~/.mir-harness/config.json` 与 `normalizeHarnessMemoryConfig()`
 *   （`src/shared/harness.ts`），不引入新的配置文件。
 *
 * 读取策略：按 `(path, mtimeMs, size)` 缓存，文件一变立刻失效；读不到 / 解析失败
 * 一律回落到默认值（记忆写入不能因为配置文件损坏而整体不可用）。
 */
import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_HARNESS_MEMORY_CONFIG,
  HARNESS_CONFIG_ENV,
  HARNESS_CONFIG_FILE_NAME,
  HARNESS_DIR_NAME,
  normalizeHarnessMemoryConfig
} from '../../shared/harness'
import type {
  HarnessArchiveIndexConfig,
  HarnessMemoryBudgetConfig,
  HarnessMemoryConfig
} from '../../shared/harness'

/** 与 `src/main/acp/harnessConfig.ts` / `src/agent/config.ts` 同源同规则 */
export function memoryConfigFilePath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env[HARNESS_CONFIG_ENV]?.trim()
  if (override) return override
  return join(homedir(), HARNESS_DIR_NAME, HARNESS_CONFIG_FILE_NAME)
}

interface MemoryConfigCache {
  path: string
  mtimeMs: number
  size: number
  config: HarnessMemoryConfig
}

let cache: MemoryConfigCache | null = null

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 当前记忆额度配置（热读；文件缺失 / 损坏 → 默认值副本） */
export function currentMemoryConfig(): HarnessMemoryConfig {
  const path = memoryConfigFilePath()
  try {
    const st = statSync(path)
    if (cache && cache.path === path && cache.mtimeMs === st.mtimeMs && cache.size === st.size) {
      return cache.config
    }
    const raw: unknown = JSON.parse(readFileSync(path, 'utf8'))
    const config = normalizeHarnessMemoryConfig(isRecord(raw) ? raw.memory : undefined)
    cache = { path, mtimeMs: st.mtimeMs, size: st.size, config }
    return config
  } catch {
    // 文件不存在 / JSON 损坏 / 权限不足：清缓存并回默认值（返回新对象，防止调用方改到默认值）
    cache = null
    return normalizeHarnessMemoryConfig(undefined)
  }
}

/** 清掉缓存（仅自测用：改完配置文件立刻重读，不受 mtime 精度影响） */
export function resetMemoryConfigCache(): void {
  cache = null
}

/** 全局核心记忆当前额度（`0` = 该项不限） */
export function currentGlobalMemoryBudget(): HarnessMemoryBudgetConfig {
  return currentMemoryConfig().global
}

/** 项目记忆当前额度（`0` = 该项不限） */
export function currentProjectMemoryBudget(): HarnessMemoryBudgetConfig {
  return currentMemoryConfig().project
}

/** 归档目录注入段当前额度（`0` = 该项不限） */
export function currentArchiveIndexConfig(): HarnessArchiveIndexConfig {
  return currentMemoryConfig().archiveIndex
}

/**
 * 额度签名（用于给依赖它的缓存 —— 例如桥工具描述 —— 做失效判定）。
 * 只要任意一项额度变了，签名就变。
 */
export function memoryConfigSignature(): string {
  const config = currentMemoryConfig()
  const b = (x: HarnessMemoryBudgetConfig): string => `${x.maxChars}/${x.maxEntries}/${x.maxEntryChars}`
  const a = config.archiveIndex
  return `${b(config.global)}|${b(config.project)}|${a.maxChars}/${a.maxEntries}`
}

/** 默认值副本（给「恢复默认」与自测用，避免写坏共享常量） */
export function defaultMemoryConfig(): HarnessMemoryConfig {
  return normalizeHarnessMemoryConfig(DEFAULT_HARNESS_MEMORY_CONFIG)
}
