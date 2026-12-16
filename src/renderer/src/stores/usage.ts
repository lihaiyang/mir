/**
 * 成本与用量看板（渲染侧 store）。
 *
 * 数据全部来自主进程 `acp:usage-dashboard`（`src/main/acp/usageLedger.ts` 聚合），
 * 本 store 只负责：查询参数（时间窗 / 维度 / 聚焦）、结果缓存、刷新与清空。
 *
 * 口径唯一来源是 `src/shared/usage.ts` 的 `foldUsageRecords()`（纯函数，主进程侧调用），
 * 渲染侧**不做任何二次折叠** —— 避免出现「主进程算一套、界面算另一套」的漂移。
 *
 * 聚焦（focus）走**两次查询**：`summary` 永远是不带 focus 的完整结果（侧栏列表 / 排行 /
 * 总趋势都用它，点一行不会把列表塌成 1 行），`focusSummary` 才是按 focus 过滤后的结果
 * （只喂给详情面板）。主进程的 focus 语义是「过滤掉不命中的记录」（见 shared/usage.ts 的
 * `UsageDashboardQuery.focus` JSDoc），所以两者必须分开存。
 */
import { computed, ref } from 'vue'
import { defineStore } from 'pinia'
import type {
  UsageDashboardQuery,
  UsageDashboardSummary,
  UsageDimension,
  UsageDimensionRow
} from '@shared/usage'
import { USAGE_DEFAULT_DAYS } from '@shared/usage'

const DIMENSION_STORAGE_KEY = 'mir:usage-dimension'
const DAYS_STORAGE_KEY = 'mir:usage-days'
/** 时间窗选项（纯文字 tab：近 7 / 30 / 90 天） */
export const USAGE_WINDOW_OPTIONS = [7, 30, 90] as const

function readDimension(): UsageDimension {
  try {
    const raw = localStorage.getItem(DIMENSION_STORAGE_KEY)
    if (raw === 'session' || raw === 'task' || raw === 'agent' || raw === 'model') return raw
  } catch {
    // localStorage 不可用：用默认维度
  }
  return 'session'
}

function readDays(): number {
  try {
    const raw = Number(localStorage.getItem(DAYS_STORAGE_KEY))
    if (USAGE_WINDOW_OPTIONS.includes(raw as (typeof USAGE_WINDOW_OPTIONS)[number])) return raw
  } catch {
    // ignore
  }
  return USAGE_DEFAULT_DAYS
}

function emptySummary(days: number): UsageDashboardSummary {
  return {
    totals: {
      turns: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      thinkingTokens: 0,
      durationMs: 0,
      toolCount: 0,
      toolDurationMs: 0
    },
    byDay: [],
    bySession: [],
    byTask: [],
    byAgent: [],
    byModel: [],
    recordCount: 0,
    days,
    from: '',
    to: '',
    generatedAt: 0,
    costAvailable: false,
    costTotal: null,
    hasReportedTokens: false,
    unreportedAgents: []
  }
}

export const useUsageStore = defineStore('usage', () => {
  const days = ref<number>(readDays())
  const dimension = ref<UsageDimension>(readDimension())
  /** 聚焦的维度行（详情面板用）：null = 全部 */
  const focus = ref<{ dimension: UsageDimension; key: string } | null>(null)
  /** 完整结果（**不带** focus）：侧栏列表 / 排行 / 总趋势都读它 */
  const summary = ref<UsageDashboardSummary>(emptySummary(days.value))
  /** 聚焦结果（带 focus 过滤）：只喂给详情面板；无 focus 时为 null */
  const focusSummary = ref<UsageDashboardSummary | null>(null)
  const loading = ref(false)
  const loaded = ref(false)

  let inflight: Promise<void> | null = null
  /**
   * 「还有新的意图没查」标记（pending 合并）。
   *
   * 早先的实现是 `if (inflight) return inflight` —— 直接把第二次调用吞掉，于是
   * 「聚焦查询在飞时改点另一行 / 在飞时切时间窗」的**最后一次意图永远不会被查**：
   * focus 已经改成 s2，但 focusSummary 还是 null（UI 显示「该范围内暂无记录」），
   * 直到用户再点一次。改成：已有 inflight 时只置 `pending = true`，在飞的那一轮
   * 收尾后由 do/while 再补跑一轮，最终状态必然等于用户最后一次意图。
   */
  let pending = false

  function buildQuery(): UsageDashboardQuery {
    return { days: days.value, topN: 100 }
  }

  /** 当前「意图」指纹：base 只含 days；focus 再叠上 focus 的维度与 key */
  function currentBaseKey(): string {
    return String(days.value)
  }
  function currentFocusKey(): string {
    const f = focus.value
    return f ? `${days.value}|${f.dimension}:${f.key}` : ''
  }

  async function refresh(): Promise<void> {
    if (inflight) {
      // 已有在飞请求：不重复发，只登记「还有新意图」——在飞那轮收尾后补跑
      pending = true
      return inflight
    }
    loading.value = true
    inflight = (async () => {
      try {
        do {
          pending = false
          const baseKey = currentBaseKey()
          const base = await window.electronAPI.acpUsageDashboard(buildQuery())
          // 在飞期间 days 变了 → 这份结果已过期：不写脏，交给下一轮补查
          if (currentBaseKey() === baseKey) {
            summary.value = base ?? emptySummary(days.value)
          } else {
            pending = true
          }

          const focusNow = focus.value
          if (focusNow) {
            const focusKey = currentFocusKey()
            const focused = await window.electronAPI.acpUsageDashboard({
              ...buildQuery(),
              focus: focusNow
            })
            // 在飞期间用户换了 focus / 取消了聚焦 / 切了时间窗 → 丢弃过期结果并补查
            if (currentFocusKey() === focusKey) {
              focusSummary.value = focused ?? null
            } else {
              focusSummary.value = null
              pending = true
            }
          } else {
            focusSummary.value = null
          }
          loaded.value = true
        } while (pending)
      } catch (e) {
        console.warn('[usage] load failed', e)
      } finally {
        loading.value = false
        inflight = null
      }
    })()
    return inflight
  }

  async function clearAll(): Promise<void> {
    loading.value = true
    try {
      await window.electronAPI.acpUsageClear()
      focus.value = null
      await refresh()
    } finally {
      loading.value = false
    }
  }

  function setDays(next: number): void {
    days.value = next
    try {
      localStorage.setItem(DAYS_STORAGE_KEY, String(next))
    } catch {
      // ignore
    }
    void refresh()
  }

  function setDimension(next: UsageDimension): void {
    dimension.value = next
    try {
      localStorage.setItem(DIMENSION_STORAGE_KEY, next)
    } catch {
      // ignore
    }
  }

  /** 当前维度对应的排行行（**未过滤**全量结果；点行聚焦不会让列表塌成 1 行） */
  const rows = computed<UsageDimensionRow[]>(() => {
    const s = summary.value
    if (dimension.value === 'task') return s.byTask
    if (dimension.value === 'agent') return s.byAgent
    if (dimension.value === 'model') return s.byModel
    return s.bySession
  })

  /** 聚焦中的行（用于详情标题） */
  const focusedRow = computed<UsageDimensionRow | null>(() => {
    if (!focus.value) return null
    const list =
      focus.value.dimension === 'task'
        ? summary.value.byTask
        : focus.value.dimension === 'agent'
          ? summary.value.byAgent
          : focus.value.dimension === 'model'
            ? summary.value.byModel
            : summary.value.bySession
    return list.find((r) => r.key === focus.value?.key) ?? null
  })

  function focusRow(dim: UsageDimension, key: string): void {
    if (focus.value && focus.value.dimension === dim && focus.value.key === key) {
      focus.value = null
    } else {
      focus.value = { dimension: dim, key }
    }
    void refresh()
  }

  function clearFocus(): void {
    if (!focus.value) return
    focus.value = null
    void refresh()
  }

  return {
    days,
    dimension,
    focus,
    summary,
    focusSummary,
    loading,
    loaded,
    rows,
    focusedRow,
    refresh,
    clearAll,
    setDays,
    setDimension,
    focusRow,
    clearFocus
  }
})
