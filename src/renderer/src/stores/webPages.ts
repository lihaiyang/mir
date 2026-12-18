import { defineStore } from 'pinia'
import { ref, reactive } from 'vue'
import { v4 as uuidv4 } from 'uuid'
import { toPlainObject } from '../utils'
import { normalizeKeepAwake } from '@shared/webviewThrottle'
import { isPersistableFavicon } from '../utils/siteIcon'
import { useProjectStore } from './projects'

export interface WebPage {
  id: string
  title: string
  url: string
  /**
   * 站点 favicon（只存 `http(s)://` 形态；`data:` 内联图标不落盘，
   * 避免 config.json 随网页列表膨胀）。写入前过 isPersistableFavicon。
   */
  favicon?: string
  baselineTitle: string
  hasNotification: boolean
  // Unread notification count shown as a badge on the left-pane row. Kept in
  // sync with `hasNotification` (hasNotification === unreadCount > 0) so older
  // code paths and persisted data keep working.
  unreadCount: number
  // Last document title observed for this page. Used to count notification
  // events on sites that do not put a number in the tab title, and to avoid
  // re-counting the same title on every title-updated event.
  lastObservedTitle: string
  /**
   * 「不休眠」开关（持久化）。true = 该独立网页的 webview 永远全速（后台/失焦也不休眠）；
   * 缺省/false = 隐藏时挂起页面定时器（休眠）。真值表见 src/shared/webviewThrottle.ts。
   */
  keepAwake?: boolean
}

export const MAX_UNREAD = 999

// Sites that expose unread counts put them at the start ("(3) 微信", "（3）微信",
// "[12] Slack", "(3条消息) 知乎"), at the end ("WhatsApp (3)"), or in the
// middle ("收件箱(3) - QQ邮箱", "Inbox (12) - Gmail").
// Only 1-3 digit counts (1..999) are matched so 4-digit years like "(2026)"
// or bare numbers like "2024 年终总结" are not mistaken for unread counts.
const COUNT_PATTERNS: RegExp[] = [
  // Leading bracketed count (ASCII or full-width), optional bullet/asterisk, optional "+/条消息/unread"
  /^\s*(?:[*•●]\s*)?[(\[{（【［]\s*(\d{1,3})\s*(?:\+|条(?:新?消息|未读)?|封未读|unread|new)?\s*[)\]}）】］]/i,
  // Trailing bracketed count
  /[(\[{（【［]\s*(\d{1,3})\s*(?:\+|条(?:新?消息|未读)?|封未读|unread|new)?\s*[)\]}）】］]\s*$/i,
  // Mid-title bracketed count (1-3 digits, e.g. "收件箱(3) - QQ邮箱", "Inbox (120) - Gmail")
  /[(\[{（【［]\s*(\d{1,3})\s*(?:\+|条(?:新?消息|未读)?|封未读|unread|new)?\s*[)\]}）】］]/i,
  // Leading unbracketed Chinese/English notification phrase ("3条新消息", "您有2条未读", "5 unread")
  /^\s*(?:您有\s*)?(\d{1,3})\s*(?:条新?消息|条未读|封未读|\bunread\b|\bnew\s+(?:messages?|notifications?)\b)/i
]

function findCountMatch(title: string): RegExpExecArray | null {
  for (const pattern of COUNT_PATTERNS) {
    const match = pattern.exec(title)
    if (match) return match
  }
  return null
}

export function parseUnreadCount(title: string): number | null {
  const match = findCountMatch(title)
  if (!match) return null
  const digits = match[1] ?? match[0].match(/\d+/)?.[0]
  if (!digits) return null
  return Math.min(MAX_UNREAD, Number(digits))
}

// Title with the unread count removed, so a page that cleared its own counter
// ("(3) 微信" → "微信") can be compared against the read baseline.
export function stripUnreadCount(title: string): string {
  const match = findCountMatch(title)
  if (!match) return title.trim()
  // Replace the count (which may include one leading space) with a space, so
  // "收件箱 (3) - mail" normalizes to "收件箱 - mail" and compares equal to the
  // read baseline instead of collapsing into "收件箱- mail".
  const stripped = title.slice(0, match.index) + ' ' + title.slice(match.index + match[0].length)
  return stripped.replace(/\s+/g, ' ').trim()
}

// Navigation bus: TitleBar writes commands, BrowserTab reads state
export interface NavBus {
  // BrowserTab → TitleBar (current state)
  url: string
  canGoBack: boolean
  canGoForward: boolean
  isLoading: boolean
  // TitleBar → BrowserTab (command to execute, cleared after read)
  cmd: 'back' | 'forward' | 'reload' | 'navigate' | 'devtools' | null
  cmdUrl: string  // used when cmd === 'navigate'
}

export const standaloneNavBus = reactive<NavBus>({
  url: '',
  canGoBack: false,
  canGoForward: false,
  isLoading: false,
  cmd: null,
  cmdUrl: ''
})

export const useWebPageStore = defineStore('webPages', () => {
  const webPages = ref<WebPage[]>([])
  const selectedWebPageId = ref<string | null>(null)

  function getProjectStore() {
    return useProjectStore()
  }

  async function load() {
    const stored = await window.electronAPI.storeGet('webPages')
    if (Array.isArray(stored)) {
      // Normalize: pages saved before unread counts existed only carry the
      // boolean, so turn it into a badge count of 1.
      webPages.value = (stored as WebPage[]).map(p => {
        const count = typeof p.unreadCount === 'number' && p.unreadCount > 0
          ? Math.floor(p.unreadCount)
          : (p.hasNotification ? 1 : 0)
        return {
          ...p,
          unreadCount: count,
          hasNotification: count > 0,
          lastObservedTitle: typeof p.lastObservedTitle === 'string' ? p.lastObservedTitle : p.baselineTitle,
          // 「不休眠」字段归一：只有严格 true 才是勾选
          ...(normalizeKeepAwake(p.keepAwake) ? { keepAwake: true } : { keepAwake: undefined })
        }
      })
    }
    const sid = await window.electronAPI.storeGet('selectedWebPageId')
    if (typeof sid === 'string') selectedWebPageId.value = sid
    // Ensure all web pages are in itemOrder
    const ps = getProjectStore()
    for (const wp of webPages.value) {
      const key = 'webpage:' + wp.id
      if (!ps.itemOrder.includes(key)) {
        ps.addToOrder(key)
      }
    }
  }

  async function persist() {
    await window.electronAPI.storeSet('webPages', toPlainObject(webPages.value))
    await window.electronAPI.storeSet('selectedWebPageId', selectedWebPageId.value)
  }

  async function addWebPage(url: string, title: string) {
    const wp: WebPage = {
      id: uuidv4(),
      title,
      url,
      baselineTitle: title,
      hasNotification: false,
      unreadCount: 0,
      lastObservedTitle: title
    }
    webPages.value.push(wp)
    getProjectStore().addToOrder('webpage:' + wp.id)
    await persist()
    return wp
  }

  async function removeWebPage(id: string) {
    const idx = webPages.value.findIndex(w => w.id === id)
    if (idx === -1) return
    webPages.value.splice(idx, 1)
    if (selectedWebPageId.value === id) {
      selectedWebPageId.value = null
    }
    getProjectStore().removeFromOrder('webpage:' + id)
    await persist()
  }

  async function renameWebPage(id: string, newTitle: string) {
    const w = webPages.value.find(w => w.id === id)
    if (w) { w.title = newTitle; await persist() }
  }

  /**
   * 记录页面自报的 favicon。只接受 `http(s)://` 形态（isPersistableFavicon），
   * 其余（data: / blob: / 空串）直接忽略——宁可不存，也不让存档膨胀。
   * 传空串可清除已有图标。
   */
  async function setFavicon(id: string, favicon: string) {
    const w = webPages.value.find(w => w.id === id)
    if (!w) return
    const next = isPersistableFavicon(favicon) ? favicon.trim() : ''
    if ((w.favicon || '') === next) return
    if (next) w.favicon = next
    else delete w.favicon
    await persist()
  }

  /** 「不休眠」开关（持久化；切换即时生效） */
  async function setKeepAwake(id: string, keepAwake: boolean) {
    const w = webPages.value.find(w => w.id === id)
    if (!w) return
    const next = normalizeKeepAwake(keepAwake)
    if (normalizeKeepAwake(w.keepAwake) === next) return
    w.keepAwake = next
    await persist()
  }

  async function toggleKeepAwake(id: string) {
    const w = webPages.value.find(w => w.id === id)
    if (!w) return
    await setKeepAwake(id, !normalizeKeepAwake(w.keepAwake))
  }

  async function selectWebPage(id: string | null) {
    selectedWebPageId.value = id
    await persist()
  }

  async function setUnread(id: string, count: number) {
    const w = webPages.value.find(w => w.id === id)
    if (!w) return
    const next = Math.max(0, Math.min(MAX_UNREAD, Math.round(count)))
    const changed = w.unreadCount !== next || w.hasNotification !== (next > 0)
    w.unreadCount = next
    w.hasNotification = next > 0
    if (changed) await persist()
  }

  async function markAsRead(id: string) {
    const w = webPages.value.find(w => w.id === id)
    if (!w) return
    // Align the read baseline with the last title we actually saw, so a page
    // that is not open (no tab to read the current title from) does not
    // re-arm the badge with the title the user just acknowledged.
    w.baselineTitle = w.lastObservedTitle || w.baselineTitle
    w.unreadCount = 0
    w.hasNotification = false
    await persist()
  }

  // Kept for callers that only know whether a page is notifying.
  async function setNotification(id: string, active: boolean) {
    const w = webPages.value.find(w => w.id === id)
    if (!w) return
    await setUnread(id, active ? Math.max(1, w.unreadCount) : 0)
  }

  // A browser tab reported a new document title. Unread state is driven solely
  // by explicit unread counts in the page title (e.g. "(3) 微信", "收件箱 (3) - mail"):
  // when a count is present, show it; when it disappears, clear unread.
  async function noteTitle(id: string, title: string, _isVisibleActive = false) {
    const w = webPages.value.find(w => w.id === id)
    if (!w || !title) return
    if (w.lastObservedTitle === title) return
    w.lastObservedTitle = title
    const parsed = parseUnreadCount(title)
    if (parsed !== null && parsed > 0) {
      await setUnread(id, parsed)
      return
    }
    w.baselineTitle = title
    await setUnread(id, 0)
  }

  async function updateBaselineTitle(id: string, newBaseline: string) {
    const w = webPages.value.find(w => w.id === id)
    if (!w) return
    w.baselineTitle = newBaseline
    w.lastObservedTitle = newBaseline
    await persist()
  }

  async function bumpNotification(id: string) {
    const w = webPages.value.find(w => w.id === id)
    if (!w) return
    await setUnread(id, Math.max(1, (w.unreadCount || 0) + 1))
  }

  return {
    webPages, selectedWebPageId,
    load, persist, addWebPage, removeWebPage,
    renameWebPage, selectWebPage, markAsRead, setKeepAwake, toggleKeepAwake, setFavicon,
    setNotification, setUnread, noteTitle, updateBaselineTitle, bumpNotification
  }
})
