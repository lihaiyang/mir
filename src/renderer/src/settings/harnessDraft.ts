/**
 * MIR Harness 配置「草稿层」——v0.3.64 `HarnessSettingsSection.vue` 的表单语义原样抽出。
 *
 * 为什么单独成文件：
 * 1. Phase 2 的「模型与接口」页是 Master-Detail，同一个草稿要同时驱动左侧列表、
 *    右侧详情与底部保存栏，逻辑必须集中，不能散在模板里；
 * 2. 这些转换语义（数值钳制 / 去重 / 空列表回落 defaults / 拉取后整表替换 vs 只补新）
 *    是**用户配置不被静默改写**的唯一保障，抽成纯函数后可以逐条对照旧实现审阅。
 *
 * 逐项对应关系（旧文件 `components/HarnessSettingsSection.vue`）：
 * - `toDraft`               → {@link toHarnessDraft}
 * - `toConfig`               → {@link toHarnessConfig}（含「模型列表为空时回落 defaults」）
 * - `clampNumeric/clampField`→ {@link clampMaxTurns}
 * - `clampModelNumber`       → {@link clampModelNumber}
 * - `normalizeNumbers`       → {@link normalizeDraftNumbers}
 * - `modelOptions`           → {@link modelSelectOptions}
 * - `rowsLookPristine`       → {@link rowsLookPristine}
 * - `rowsMatchLastFetch`     → {@link rowsMatchLastFetch}
 * - `mergeFetchedModels`     → {@link mergeFetchedModels}
 *
 * 纯数据 + 纯函数，不碰 Vue / IPC，读写仍走 `acpGetHarnessConfig` / `acpSetHarnessConfig`
 * （存储位置 `~/.mir-harness/config.json` 不变，零数据迁移）。
 */
import {
  DEFAULT_HARNESS_MEMORY_CONFIG,
  DEFAULT_HARNESS_REASONING_EFFORT,
  DEFAULT_MODEL_CONTEXT_WINDOW,
  DEFAULT_MODEL_MAX_TOKENS,
  DEFAULT_MODEL_SUPPORTS_IMAGES,
  normalizeHarnessMemoryConfig
} from '@shared/harness'
import type {
  HarnessApprovalMode,
  HarnessConfig,
  HarnessMemoryConfig,
  HarnessModelConfig,
  HarnessReasoningEffort
} from '@shared/harness'
import type { DiscoveredHarnessModel } from '@shared/harnessModels'

/* -------------------------------------------------------------------------- */
/* 草稿类型                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * 单条模型草稿行：文本类字段保持 string，空输入就保持空（不要偷偷变成 0 / NaN）。
 */
export interface ModelRowDraft {
  /** 仅前端使用的稳定 key（列表渲染 / 选中态），不写进配置。 */
  uid: string
  /** 上一次提交的 id：改名时用它判断「默认模型是不是这一条」。 */
  previousId: string
  id: string
  name: string
  apiBase: string
  apiKey: string
  reasoningEffort: HarnessReasoningEffort
  supportsImages: boolean
  contextWindow: string
  maxTokens: string
}

export interface HarnessDraft {
  apiBase: string
  apiKey: string
  /** 默认模型 id（持久化字段） */
  model: string
  models: ModelRowDraft[]
  maxTurns: number | null
  systemPrompt: string
  approvalMode: HarnessApprovalMode
  /**
   * 记忆分层额度（`~/.mir-harness/config.json` 的 `memory` 字段）。
   *
   * 本页没有对应输入框，但**必须原样带着它往返**：不带上就会被保存成默认值，
   * 用户在前者在「设置 → 记忆」里调过的额度会被「保存模型与接口」静默抹平。
   */
  memory: HarnessMemoryConfig
}

/* -------------------------------------------------------------------------- */
/* 数值钳制                                                                    */
/* -------------------------------------------------------------------------- */

export type NumericKey = 'maxTurns'
export type ModelNumericKey = 'contextWindow' | 'maxTokens'

export const NUMERIC_LIMITS: Record<NumericKey, { min: number; max: number; integer: boolean }> = {
  maxTurns: { min: 1, max: 100, integer: true }
}

export const MODEL_NUMERIC_LIMITS: Record<
  ModelNumericKey,
  { min: number; max: number; fallback: number }
> = {
  contextWindow: { min: 1_000, max: 10_000_000, fallback: DEFAULT_MODEL_CONTEXT_WINDOW },
  maxTokens: { min: 1, max: 1_000_000, fallback: DEFAULT_MODEL_MAX_TOKENS }
}

/** `maxTurns` 钳制到 1–100；空 / 非法值回落 `fallback`（默认取快照里的 defaults）。 */
export function clampMaxTurns(raw: unknown, fallback: number): number {
  const limits = NUMERIC_LIMITS.maxTurns
  const value =
    typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw) : Number.NaN
  if (!Number.isFinite(value)) return fallback
  const clamped = Math.min(limits.max, Math.max(limits.min, value))
  return limits.integer ? Math.round(clamped) : Math.round(clamped * 10) / 10
}

/** 模型数字项钳制：contextWindow 1e3–1e7、maxTokens 1–1e6；空 / 非法值回落默认值。 */
export function clampModelNumber(key: ModelNumericKey, raw: unknown): number {
  const limits = MODEL_NUMERIC_LIMITS[key]
  const value =
    typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw) : Number.NaN
  if (!Number.isFinite(value)) return limits.fallback
  return Math.round(Math.min(limits.max, Math.max(limits.min, value)))
}

/* -------------------------------------------------------------------------- */
/* 行 / 草稿构造                                                               */
/* -------------------------------------------------------------------------- */

let rowSeq = 0

/** 生成列表渲染用的稳定 key（不参与序列化）。 */
export function nextModelRowUid(): string {
  rowSeq += 1
  return `mrow-${rowSeq}`
}

export function newModelRow(model: { id?: string; name?: string } = {}): ModelRowDraft {
  const id = model.id ?? ''
  return {
    uid: nextModelRowUid(),
    previousId: id,
    id,
    name: model.name ?? '',
    apiBase: '',
    apiKey: '',
    reasoningEffort: DEFAULT_HARNESS_REASONING_EFFORT,
    supportsImages: DEFAULT_MODEL_SUPPORTS_IMAGES,
    contextWindow: String(DEFAULT_MODEL_CONTEXT_WINDOW),
    maxTokens: String(DEFAULT_MODEL_MAX_TOKENS)
  }
}

/** `HarnessConfig` → 草稿（对应旧 `toDraft`）。 */
export function toHarnessDraft(config: HarnessConfig): HarnessDraft {
  return {
    apiBase: config.apiBase,
    apiKey: config.apiKey,
    model: config.model,
    models: config.models.map((model) => ({
      uid: nextModelRowUid(),
      previousId: model.id,
      id: model.id,
      name: model.name ?? '',
      apiBase: model.apiBase ?? '',
      apiKey: model.apiKey ?? '',
      reasoningEffort: model.reasoningEffort ?? DEFAULT_HARNESS_REASONING_EFFORT,
      supportsImages:
        typeof model.supportsImages === 'boolean'
          ? model.supportsImages
          : DEFAULT_MODEL_SUPPORTS_IMAGES,
      contextWindow: String(model.contextWindow ?? DEFAULT_MODEL_CONTEXT_WINDOW),
      maxTokens: String(model.maxTokens ?? DEFAULT_MODEL_MAX_TOKENS)
    })),
    maxTurns: config.maxTurns,
    systemPrompt: config.systemPrompt,
    approvalMode: config.approvalMode,
    memory: normalizeHarnessMemoryConfig(config.memory, DEFAULT_HARNESS_MEMORY_CONFIG)
  }
}

/**
 * 草稿 → `HarnessConfig`（对应旧 `toConfig`）。
 *
 * 关键语义（少一条都会静默改用户配置）：
 * 1. 模型按 trim 后的 id 去重，空 id 丢弃；
 * 2. name / apiBase / apiKey 只有非空才写入，避免写出空串覆盖「继承默认」的语义；
 * 3. **模型列表为空时回落 `defaults.models`** —— 主进程在列表为空时会插入默认值，
 *    如果这里直接写空数组，用户看到的模型会被悄悄换掉；
 * 4. 默认模型必须存在于列表里，否则取第一条（再退到 `defaults.model`）。
 */
export function toHarnessConfig(source: HarnessDraft, defaults: HarnessConfig): HarnessConfig {
  const models: HarnessModelConfig[] = []
  const seen = new Set<string>()
  for (const row of source.models) {
    const id = row.id.trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    const model: HarnessModelConfig = {
      id,
      reasoningEffort: row.reasoningEffort === 'high' ? 'high' : 'max',
      supportsImages: row.supportsImages,
      contextWindow: clampModelNumber('contextWindow', row.contextWindow),
      maxTokens: clampModelNumber('maxTokens', row.maxTokens)
    }
    const name = row.name.trim()
    if (name) model.name = name
    const apiBase = row.apiBase.trim()
    if (apiBase) model.apiBase = apiBase
    const apiKey = row.apiKey.trim()
    if (apiKey) model.apiKey = apiKey
    models.push(model)
  }

  if (models.length === 0) {
    for (const model of defaults.models) models.push({ ...model })
  }

  const selected = source.model.trim()
  const model = models.some((item) => item.id === selected)
    ? selected
    : (models[0]?.id ?? defaults.model)

  return {
    apiBase: source.apiBase.trim(),
    apiKey: source.apiKey.trim(),
    model,
    models,
    maxTurns: clampMaxTurns(source.maxTurns, defaults.maxTurns),
    systemPrompt: source.systemPrompt,
    approvalMode: source.approvalMode,
    memory: normalizeHarnessMemoryConfig(source.memory, defaults.memory)
  }
}

/** 保存前把草稿里的数字项就地归一（对应旧 `normalizeNumbers`）。 */
export function normalizeDraftNumbers(draft: HarnessDraft, defaults: HarnessConfig): void {
  draft.maxTurns = clampMaxTurns(draft.maxTurns, defaults.maxTurns)
  for (const row of draft.models) {
    row.contextWindow = String(clampModelNumber('contextWindow', row.contextWindow))
    row.maxTokens = String(clampModelNumber('maxTokens', row.maxTokens))
  }
}

/* -------------------------------------------------------------------------- */
/* 默认模型下拉                                                                */
/* -------------------------------------------------------------------------- */

/**
 * 默认模型下拉选项：去重、展示 `名字 — id`，并保证「当前选中项」永远在列表里
 * （列表正在编辑、选中项刚被改名时也不会变成空白）。
 */
export function modelSelectOptions(
  rows: ModelRowDraft[],
  selected: string
): Array<{ id: string; label: string }> {
  const options: Array<{ id: string; label: string }> = []
  const seen = new Set<string>()
  for (const row of rows) {
    const id = row.id.trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    const name = row.name.trim()
    options.push({ id, label: name && name !== id ? `${name} — ${id}` : id })
  }
  const current = selected.trim()
  if (current && !seen.has(current)) options.unshift({ id: current, label: current })
  return options
}

/* -------------------------------------------------------------------------- */
/* 拉取模型后的合并策略                                                        */
/* -------------------------------------------------------------------------- */

function rowsWithId(rows: ModelRowDraft[]): ModelRowDraft[] {
  return rows.filter((row) => row.id.trim())
}

/**
 * 模型列表还是「默认那两条」时，可以放心用接口结果整表替换
 * （对应旧 `rowsLookPristine`）。
 */
export function rowsLookPristine(rows: ModelRowDraft[], defaults: HarnessConfig): boolean {
  const current = rowsWithId(rows)
  const base = defaults.models
  if (current.length !== base.length) return false
  return base.every((model, index) => {
    const row = current[index]
    if (!row) return false
    return (
      row.id.trim() === model.id &&
      row.name.trim() === (model.name ?? '') &&
      !row.apiBase.trim() &&
      !row.apiKey.trim() &&
      row.reasoningEffort === (model.reasoningEffort ?? DEFAULT_HARNESS_REASONING_EFFORT) &&
      row.supportsImages ===
        (typeof model.supportsImages === 'boolean'
          ? model.supportsImages
          : DEFAULT_MODEL_SUPPORTS_IMAGES) &&
      clampModelNumber('contextWindow', row.contextWindow) ===
        (model.contextWindow ?? DEFAULT_MODEL_CONTEXT_WINDOW) &&
      clampModelNumber('maxTokens', row.maxTokens) === (model.maxTokens ?? DEFAULT_MODEL_MAX_TOKENS)
    )
  })
}

/**
 * 列表与上次自动拉取的结果一致时，换地址重拉可以直接替换
 * （对应旧 `rowsMatchLastFetch`）。
 */
export function rowsMatchLastFetch(rows: ModelRowDraft[], lastFetchedIds: string[]): boolean {
  if (lastFetchedIds.length === 0) return false
  const ids = rows.map((row) => row.id.trim()).filter(Boolean)
  return (
    ids.length === lastFetchedIds.length && ids.every((id, index) => id === lastFetchedIds[index])
  )
}

export interface MergeFetchedInput {
  rows: ModelRowDraft[]
  /** 当前详情面板选中的行 uid（纯 UI 状态） */
  selectedUid: string
  /** 当前默认模型 id（持久化字段） */
  model: string
  fetched: DiscoveredHarnessModel[]
  defaults: HarnessConfig
  /** 上一次自动拉取写入的 id 序列 */
  lastFetchedIds: string[]
}

export interface MergeFetchedResult {
  rows: ModelRowDraft[]
  selectedUid: string
  model: string
  /** 本次拉取后的 id 序列，供下一次 `rowsMatchLastFetch` 使用 */
  fetchedIds: string[]
  /** true = 整表替换；false = 只补了新模型 */
  replaced: boolean
}

/**
 * 合并「从接口拉到的模型列表」（对应旧 `mergeFetchedModels`）。
 *
 * 策略：
 * - 列表仍是默认值 / 仍是上次拉取的结果 / 全是空行 → **整表替换**；
 * - 用户自己维护过列表 → **只补新出现的 id**，不动已有条目
 *   （保留自定义显示名、独立 apiBase / apiKey 等覆盖项）；
 * - 默认模型若已不在列表里 → 回落到第一条。
 */
export function mergeFetchedModels(input: MergeFetchedInput): MergeFetchedResult {
  const { rows, fetched, defaults, lastFetchedIds } = input
  const replace =
    rowsLookPristine(rows, defaults) ||
    rowsMatchLastFetch(rows, lastFetchedIds) ||
    rows.every((row) => !row.id.trim())

  let nextRows: ModelRowDraft[]
  if (replace) {
    nextRows = fetched.map((model) => newModelRow({ id: model.id, name: model.name ?? '' }))
  } else {
    nextRows = [...rows]
    const existing = new Set(nextRows.map((row) => row.id.trim()).filter(Boolean))
    for (const model of fetched) {
      if (existing.has(model.id)) continue
      nextRows.push(newModelRow({ id: model.id, name: model.name ?? '' }))
    }
  }

  const ids = nextRows.map((row) => row.id.trim()).filter(Boolean)
  const selected = input.model.trim()
  const model = selected && ids.includes(selected) ? selected : (ids[0] ?? '')
  const selectedUid = nextRows.some((row) => row.uid === input.selectedUid)
    ? input.selectedUid
    : (nextRows[0]?.uid ?? '')

  return { rows: nextRows, selectedUid, model, fetchedIds: ids, replaced: replace }
}

/* -------------------------------------------------------------------------- */
/* 脏检测                                                                      */
/* -------------------------------------------------------------------------- */

/** 用「即将写盘的配置」做签名，判断草稿是否与快照不同（脏检测）。 */
export function draftSignature(draft: HarnessDraft, defaults: HarnessConfig): string {
  return JSON.stringify(toHarnessConfig(draft, defaults))
}
