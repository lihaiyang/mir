import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import { toPlainObject } from '../utils'
import { NEWTAB_URL } from './browser'
import { useBookmarkStore, type BookmarkItem } from './bookmarks'

export interface BrowserHistoryEntry {
  url: string
  title: string
  favicon?: string
  visitCount: number
  pickedCount: number
  lastVisitedAt: number
  hiddenFromHome?: boolean
}

export interface BrowserSuggestionItem {
  url: string
  title: string
  favicon?: string
  visitCount: number
  pickedCount: number
  lastVisitedAt: number
  isBookmarked: boolean
  hostname: string
  score: number
}

const STORAGE_KEY = 'browserHistory'
const MAX_HISTORY_ENTRIES = 500
// Throttle duplicate visit counting for the same tab + URL within 10s
// (e.g., consecutive redirects, immediate refresh, SPA title re-emits).
const VISIT_THROTTLE_MS = 10_000

export function isTrackableUrl(rawUrl: string | undefined | null): boolean {
  if (!rawUrl) return false
  const u = rawUrl.trim()
  if (!u) return false
  if (u === 'about:blank' || u.startsWith('about:') || u.startsWith('mir://') || u === NEWTAB_URL) {
    return false
  }
  return u.startsWith('http://') || u.startsWith('https://') || u.startsWith('file://')
}

export function extractHostname(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol === 'file:') return 'local'
    return parsed.hostname.replace(/^www\./i, '') || rawUrl
  } catch {
    return rawUrl
  }
}

export function getShortUrlPath(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl)
    const host = parsed.hostname.replace(/^www\./i, '')
    const path = parsed.pathname === '/' ? '' : parsed.pathname
    const suffix = (path + parsed.search).slice(0, 48)
    return suffix ? `${host}${suffix}` : host
  } catch {
    return rawUrl
  }
}

export const useBrowserHistoryStore = defineStore('browserHistory', () => {
  const entries = ref<BrowserHistoryEntry[]>([])
  const loaded = ref(false)
  const lastVisitByTab = new Map<string, { url: string; at: number }>()
  let persistTimer: ReturnType<typeof setTimeout> | null = null

  async function load() {
    if (loaded.value) return
    try {
      const stored = await window.electronAPI.storeGet(STORAGE_KEY)
      if (Array.isArray(stored)) {
        const dedup = new Map<string, BrowserHistoryEntry>()
        for (const raw of stored) {
          if (!raw || typeof raw !== 'object') continue
          const r = raw as Record<string, unknown>
          const url = typeof r.url === 'string' ? r.url.trim() : ''
          if (!isTrackableUrl(url)) continue
          const visitCount = typeof r.visitCount === 'number' && r.visitCount > 0 ? Math.floor(r.visitCount) : 1
          const pickedCount = typeof r.pickedCount === 'number' && r.pickedCount >= 0 ? Math.floor(r.pickedCount) : 0
          const lastVisitedAt = typeof r.lastVisitedAt === 'number' && r.lastVisitedAt > 0 ? r.lastVisitedAt : Date.now()
          const title = typeof r.title === 'string' && r.title.trim() ? r.title.trim() : extractHostname(url)
          const favicon = typeof r.favicon === 'string' && r.favicon.trim() ? r.favicon.trim() : undefined
          const hiddenFromHome = r.hiddenFromHome === true ? true : undefined

          const prev = dedup.get(url)
          if (prev) {
            prev.visitCount += visitCount
            prev.pickedCount += pickedCount
            if (lastVisitedAt > prev.lastVisitedAt) {
              prev.lastVisitedAt = lastVisitedAt
              if (title) prev.title = title
              if (favicon) prev.favicon = favicon
            }
            if (hiddenFromHome) prev.hiddenFromHome = true
          } else {
            dedup.set(url, {
              url,
              title,
              favicon,
              visitCount,
              pickedCount,
              lastVisitedAt,
              ...(hiddenFromHome ? { hiddenFromHome: true } : {})
            })
          }
        }
        entries.value = trimEntries(Array.from(dedup.values()))
      }
    } finally {
      loaded.value = true
    }
  }

  function trimEntries(list: BrowserHistoryEntry[]): BrowserHistoryEntry[] {
    if (list.length <= MAX_HISTORY_ENTRIES) return list
    return [...list]
      .sort((a, b) => {
        const scoreA = a.pickedCount * 4 + a.visitCount + a.lastVisitedAt / 1e13
        const scoreB = b.pickedCount * 4 + b.visitCount + b.lastVisitedAt / 1e13
        return scoreB - scoreA
      })
      .slice(0, MAX_HISTORY_ENTRIES)
  }

  async function persistNow() {
    if (persistTimer) {
      clearTimeout(persistTimer)
      persistTimer = null
    }
    await window.electronAPI.storeSet(STORAGE_KEY, toPlainObject(entries.value))
  }

  function schedulePersist() {
    if (persistTimer) clearTimeout(persistTimer)
    persistTimer = setTimeout(() => {
      persistTimer = null
      void window.electronAPI.storeSet(STORAGE_KEY, toPlainObject(entries.value))
    }, 400)
  }

  function findIndexByUrl(url: string): number {
    return entries.value.findIndex(e => e.url === url)
  }

  /**
   * Record a navigation / page visit. Throttled per tabId + url to prevent
   * consecutive redirects or quick refreshes from inflating visitCount.
   */
  function recordVisit(
    rawUrl: string,
    opts?: { tabId?: string; title?: string; favicon?: string; countVisit?: boolean }
  ) {
    if (!isTrackableUrl(rawUrl)) return
    const url = rawUrl.trim()
    const now = Date.now()
    const tabId = opts?.tabId || '__global__'
    const prevTabVisit = lastVisitByTab.get(tabId)
    const isThrottled = Boolean(prevTabVisit && prevTabVisit.url === url && now - prevTabVisit.at < VISIT_THROTTLE_MS)
    const shouldCount = opts?.countVisit !== false && !isThrottled

    if (shouldCount) {
      lastVisitByTab.set(tabId, { url, at: now })
    }

    const idx = findIndexByUrl(url)
    const cleanTitle = opts?.title?.trim()
    const cleanFavicon = opts?.favicon?.trim()

    if (idx === -1) {
      entries.value.unshift({
        url,
        title: cleanTitle || extractHostname(url),
        ...(cleanFavicon ? { favicon: cleanFavicon } : {}),
        visitCount: 1,
        pickedCount: 0,
        lastVisitedAt: now
      })
      entries.value = trimEntries(entries.value)
      schedulePersist()
      return
    }

    const existing = entries.value[idx]
    let changed = false
    if (shouldCount) {
      existing.visitCount += 1
      existing.lastVisitedAt = now
      changed = true
    } else if (now - existing.lastVisitedAt > VISIT_THROTTLE_MS) {
      existing.lastVisitedAt = now
      changed = true
    }
    if (cleanTitle && cleanTitle !== existing.title && cleanTitle !== url) {
      existing.title = cleanTitle
      changed = true
    }
    if (cleanFavicon && cleanFavicon !== existing.favicon) {
      existing.favicon = cleanFavicon
      changed = true
    }
    if (changed) schedulePersist()
  }

  function updateMetadata(rawUrl: string, patch: { title?: string; favicon?: string }) {
    if (!isTrackableUrl(rawUrl)) return
    const url = rawUrl.trim()
    const idx = findIndexByUrl(url)
    if (idx === -1) {
      // Only create if missing; countVisit=true ensures first-time metadata update seeds entry.
      recordVisit(url, { title: patch.title, favicon: patch.favicon, countVisit: true })
      return
    }
    const existing = entries.value[idx]
    let changed = false
    const cleanTitle = patch.title?.trim()
    const cleanFavicon = patch.favicon?.trim()
    if (cleanTitle && cleanTitle !== existing.title && cleanTitle !== url) {
      existing.title = cleanTitle
      changed = true
    }
    if (cleanFavicon && cleanFavicon !== existing.favicon) {
      existing.favicon = cleanFavicon
      changed = true
    }
    if (changed) schedulePersist()
  }

  /**
   * Record an explicit user pick (address bar Enter, autocomplete click,
   * homepage frequently-visited card, or bookmark click).
   */
  function recordPicked(rawUrl: string, opts?: { title?: string; favicon?: string }) {
    if (!isTrackableUrl(rawUrl)) return
    const url = rawUrl.trim()
    const now = Date.now()
    const idx = findIndexByUrl(url)
    const cleanTitle = opts?.title?.trim()
    const cleanFavicon = opts?.favicon?.trim()

    if (idx === -1) {
      entries.value.unshift({
        url,
        title: cleanTitle || extractHostname(url),
        ...(cleanFavicon ? { favicon: cleanFavicon } : {}),
        visitCount: 1,
        pickedCount: 1,
        lastVisitedAt: now
      })
      entries.value = trimEntries(entries.value)
    } else {
      const existing = entries.value[idx]
      existing.pickedCount += 1
      existing.lastVisitedAt = now
      if (cleanTitle && (!existing.title || existing.title === existing.url || existing.title === extractHostname(url))) {
        existing.title = cleanTitle
      }
      if (cleanFavicon && !existing.favicon) {
        existing.favicon = cleanFavicon
      }
    }
    schedulePersist()
  }

  function hideFromHome(rawUrl: string) {
    const url = rawUrl.trim()
    const idx = findIndexByUrl(url)
    if (idx === -1) return
    entries.value[idx].hiddenFromHome = true
    schedulePersist()
  }

  function clearTabThrottle(tabId: string) {
    lastVisitByTab.delete(tabId)
  }

  /**
   * Top frequently visited URLs for the built-in Start Page (mir://newtab).
   * Ranked by `pickedCount * 3 + visitCount` with recency tie-breaking.
   */
  const frequentlyVisited = computed<BrowserHistoryEntry[]>(() => {
    const now = Date.now()
    return entries.value
      .filter(e => !e.hiddenFromHome && isTrackableUrl(e.url))
      .map(e => {
        const ageDays = Math.max(0, (now - e.lastVisitedAt) / (1000 * 60 * 60 * 24))
        const recencyBonus = Math.max(0, 2 - ageDays * 0.08)
        const rank = e.pickedCount * 3 + e.visitCount + recencyBonus
        return { entry: e, rank }
      })
      .sort((a, b) => {
        if (b.rank !== a.rank) return b.rank - a.rank
        return b.entry.lastVisitedAt - a.entry.lastVisitedAt
      })
      .slice(0, 10)
      .map(item => item.entry)
  })

  /**
   * Aggregate history + bookmarks into deduplicated autocomplete suggestions.
   * Scoring strongly favors pickedCount > 0, then visitCount, match position/prefix,
   * and recency.
   */
  function getSuggestions(rawQuery: string, limit = 8): BrowserSuggestionItem[] {
    const bookmarkStore = useBookmarkStore()
    const q = rawQuery.trim().toLowerCase()
    const now = Date.now()

    const merged = new Map<string, Omit<BrowserSuggestionItem, 'score'>>()

    for (const h of entries.value) {
      if (!isTrackableUrl(h.url)) continue
      merged.set(h.url, {
        url: h.url,
        title: h.title || extractHostname(h.url),
        favicon: h.favicon,
        visitCount: h.visitCount,
        pickedCount: h.pickedCount,
        lastVisitedAt: h.lastVisitedAt,
        isBookmarked: false,
        hostname: extractHostname(h.url)
      })
    }

    for (const bm of bookmarkStore.bookmarks as BookmarkItem[]) {
      if (!isTrackableUrl(bm.url)) continue
      const existing = merged.get(bm.url)
      if (existing) {
        existing.isBookmarked = true
        if (bm.title && bm.title.trim()) existing.title = bm.title.trim()
        if (bm.favicon && !existing.favicon) existing.favicon = bm.favicon
      } else {
        merged.set(bm.url, {
          url: bm.url,
          title: bm.title || extractHostname(bm.url),
          favicon: bm.favicon,
          visitCount: 0,
          pickedCount: 0,
          lastVisitedAt: bm.createdAt || 0,
          isBookmarked: true,
          hostname: extractHostname(bm.url)
        })
      }
    }

    const scored: BrowserSuggestionItem[] = []

    for (const item of merged.values()) {
      const hostLower = item.hostname.toLowerCase()
      const titleLower = item.title.toLowerCase()
      const urlLower = item.url.toLowerCase()
      const urlNoScheme = urlLower.replace(/^https?:\/\/(www\.)?/i, '')

      let matchScore = 0
      if (q) {
        // Check multi-token match or substring match
        const tokens = q.split(/\s+/).filter(Boolean)
        const allMatch = tokens.every(tok =>
          urlLower.includes(tok) || titleLower.includes(tok) || hostLower.includes(tok)
        )
        if (!allMatch) continue

        if (hostLower.startsWith(q) || urlNoScheme.startsWith(q)) {
          matchScore += 120
        } else if (titleLower.startsWith(q)) {
          matchScore += 95
        } else if (hostLower.includes(q)) {
          matchScore += 70
        } else if (titleLower.includes(q)) {
          matchScore += 55
        } else if (urlNoScheme.includes(q)) {
          matchScore += 45
        } else {
          matchScore += 25
        }
      }

      // Strongly prioritize picked URLs, then visitCount, bookmark status, and recency.
      const pickedBoost = item.pickedCount > 0 ? 1000 + Math.min(item.pickedCount, 200) * 28 : 0
      const visitBoost = Math.min(item.visitCount, 300) * 6
      const bookmarkBoost = item.isBookmarked ? 40 : 0
      const ageHours = item.lastVisitedAt > 0 ? Math.max(0, (now - item.lastVisitedAt) / (1000 * 60 * 60)) : 9999
      const recencyBoost = Math.max(0, 60 - Math.log10(ageHours + 1) * 18)

      const score = pickedBoost + visitBoost + bookmarkBoost + matchScore + recencyBoost
      scored.push({ ...item, score })
    }

    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score
      if (b.pickedCount !== a.pickedCount) return b.pickedCount - a.pickedCount
      if (b.visitCount !== a.visitCount) return b.visitCount - a.visitCount
      return b.lastVisitedAt - a.lastVisitedAt
    })

    return scored.slice(0, limit)
  }

  return {
    entries,
    loaded,
    frequentlyVisited,
    load,
    persistNow,
    recordVisit,
    updateMetadata,
    recordPicked,
    hideFromHome,
    clearTabThrottle,
    getSuggestions
  }
})
