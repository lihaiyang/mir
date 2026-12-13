import { app, ipcMain, session, shell, type BrowserWindow, type DownloadItem } from 'electron'
import * as fs from 'fs'
import * as path from 'path'
import { v4 as uuidv4 } from 'uuid'
import { getStore } from './store'
import type {
  BrowserDownloadEvent,
  BrowserDownloadItem,
  DownloadState
} from '../shared/browserDownloads'

export const BROWSER_PARTITION = 'persist:browser'
export const MAX_PERSISTED_DOWNLOADS = 100
const BROADCAST_THROTTLE_MS = 200
const STORE_KEY = 'browserDownloads'

export interface PopupWindowMeta {
  window: BrowserWindow
  createdAt: number
  hasCommittedNavigation: boolean
}

export type PopupTracker = Map<number, PopupWindowMeta>

interface ActiveDownloadEntry {
  item: DownloadItem
  record: BrowserDownloadItem
  lastBytes: number
  lastSampleAt: number
  lastBroadcastAt: number
  broadcastTimer: ReturnType<typeof setTimeout> | null
}

let initialized = false
let ipcRegistered = false
let getMainWin: () => BrowserWindow | null = () => null
let popupTrackerRef: PopupTracker | undefined

const historyItems: BrowserDownloadItem[] = []
const activeDownloads = new Map<string, ActiveDownloadEntry>()

/**
 * Pure helper: resolve a non-conflicting save path in `dir` for `rawFilename`.
 * If `rawFilename` already exists in `dir`, appends ` (1)`, ` (2)`, ... before the extension.
 */
export function resolveUniqueDownloadPath(
  dir: string,
  rawFilename: string,
  existsFn: (p: string) => boolean = fs.existsSync
): string {
  const sanitizedBase = path.basename((rawFilename || '').trim()) || 'download'
  const ext = path.extname(sanitizedBase)
  const stem = ext ? sanitizedBase.slice(0, -ext.length) : sanitizedBase

  let candidate = path.join(dir, sanitizedBase)
  if (!existsFn(candidate)) return candidate

  let idx = 1
  while (idx < 10000) {
    candidate = path.join(dir, `${stem} (${idx})${ext}`)
    if (!existsFn(candidate)) return candidate
    idx++
  }
  return path.join(dir, `${stem} (${Date.now()})${ext}`)
}

/**
 * Pure helper: normalize persisted download records loaded from store on startup.
 * Any leftover `progressing` / `paused` records are corrected to `interrupted`
 * and capped at `MAX_PERSISTED_DOWNLOADS`.
 */
export function normalizePersistedDownloads(raw: unknown): BrowserDownloadItem[] {
  if (!Array.isArray(raw)) return []
  const result: BrowserDownloadItem[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue
    const rec = entry as Partial<BrowserDownloadItem>
    if (typeof rec.id !== 'string' || typeof rec.url !== 'string') continue
    let state: DownloadState = rec.state ?? 'interrupted'
    if (state === 'progressing' || state === 'paused') {
      state = 'interrupted'
    }
    result.push({
      id: rec.id,
      url: rec.url,
      filename: typeof rec.filename === 'string' && rec.filename ? rec.filename : 'download',
      savePath: typeof rec.savePath === 'string' ? rec.savePath : '',
      mimeType: typeof rec.mimeType === 'string' ? rec.mimeType : '',
      totalBytes: typeof rec.totalBytes === 'number' && Number.isFinite(rec.totalBytes) ? rec.totalBytes : 0,
      receivedBytes: typeof rec.receivedBytes === 'number' && Number.isFinite(rec.receivedBytes) ? rec.receivedBytes : 0,
      speedBytesPerSec: 0,
      state,
      canResume: false,
      startedAt: typeof rec.startedAt === 'number' ? rec.startedAt : Date.now(),
      completedAt: typeof rec.completedAt === 'number' ? rec.completedAt : undefined,
      error: typeof rec.error === 'string' ? rec.error : undefined
    })
    if (result.length >= MAX_PERSISTED_DOWNLOADS) break
  }
  return result
}

/**
 * Pure helper: determine whether a popup window is a blank download popup
 * (never committed a non-blank navigation, or current URL is empty / about:blank)
 * and should be auto-closed when `will-download` fires from it.
 */
export function isBlankDownloadPopup(
  meta: Pick<PopupWindowMeta, 'hasCommittedNavigation'> | undefined,
  currentUrl: string
): boolean {
  if (!meta) return false
  const trimmed = (currentUrl || '').trim()
  if (!meta.hasCommittedNavigation) return true
  if (!trimmed || trimmed === 'about:blank') return true
  return false
}

function loadFromStore(): void {
  historyItems.length = 0
  try {
    const raw = getStore().get(STORE_KEY)
    const normalized = normalizePersistedDownloads(raw)
    historyItems.push(...normalized)
    // Persist back if any in-flight status was corrected
    if (Array.isArray(raw) && raw.some((r: any) => r?.state === 'progressing' || r?.state === 'paused')) {
      persistToStore()
    }
  } catch (err) {
    console.warn('[browserDownloads] failed to load from store:', err)
  }
}

function persistToStore(): void {
  try {
    const snapshot = historyItems
      .slice(0, MAX_PERSISTED_DOWNLOADS)
      .map((item) => ({
        ...item,
        speedBytesPerSec: 0
      }))
    getStore().set(STORE_KEY, snapshot)
  } catch (err) {
    console.warn('[browserDownloads] failed to persist to store:', err)
  }
}

function emitEvent(event: BrowserDownloadEvent): void {
  const win = getMainWin()
  if (!win || win.isDestroyed()) return
  win.webContents.send('browser-download:event', event)
}

function upsertHistory(record: BrowserDownloadItem): void {
  const idx = historyItems.findIndex((x) => x.id === record.id)
  if (idx !== -1) {
    historyItems[idx] = { ...record }
  } else {
    historyItems.unshift({ ...record })
    if (historyItems.length > MAX_PERSISTED_DOWNLOADS) {
      historyItems.length = MAX_PERSISTED_DOWNLOADS
    }
  }
}

function clearEntryTimer(entry: ActiveDownloadEntry): void {
  if (entry.broadcastTimer) {
    clearTimeout(entry.broadcastTimer)
    entry.broadcastTimer = null
  }
}

function scheduleUpdatedBroadcast(entry: ActiveDownloadEntry): void {
  const now = Date.now()
  const elapsed = now - entry.lastBroadcastAt
  if (elapsed >= BROADCAST_THROTTLE_MS) {
    clearEntryTimer(entry)
    entry.lastBroadcastAt = now
    emitEvent({ type: 'updated', item: { ...entry.record } })
    return
  }
  if (!entry.broadcastTimer) {
    entry.broadcastTimer = setTimeout(() => {
      entry.broadcastTimer = null
      entry.lastBroadcastAt = Date.now()
      emitEvent({ type: 'updated', item: { ...entry.record } })
    }, Math.max(20, BROADCAST_THROTTLE_MS - elapsed))
  }
}

function maybeCloseBlankPopup(webContents: Electron.WebContents | undefined): void {
  if (!webContents || !popupTrackerRef) return
  const wcId = webContents.id
  const meta = popupTrackerRef.get(wcId)
  if (!meta) return
  let currentUrl = ''
  try {
    if (!webContents.isDestroyed()) {
      currentUrl = webContents.getURL() || ''
    }
  } catch {
    currentUrl = ''
  }
  if (!isBlankDownloadPopup(meta, currentUrl)) return

  setTimeout(() => {
    try {
      if (!meta.window.isDestroyed()) {
        meta.window.close()
      }
    } catch {
      // Ignore close failures on already-disposed windows
    }
  }, 80)
}

export function listBrowserDownloads(): BrowserDownloadItem[] {
  return historyItems.map((item) => ({ ...item }))
}

export function initBrowserDownloads(
  getMainWindow: () => BrowserWindow | null,
  popupTracker?: PopupTracker
): void {
  getMainWin = getMainWindow
  popupTrackerRef = popupTracker

  if (initialized) return
  initialized = true

  loadFromStore()

  const ses = session.fromPartition(BROWSER_PARTITION, { cache: true })
  ses.on('will-download', (_event, item, webContents) => {
    const downloadsDir = app.getPath('downloads')
    try {
      fs.mkdirSync(downloadsDir, { recursive: true })
    } catch {
      // Ignore if already exists or cannot create
    }

    const rawFilename = item.getFilename() || 'download'
    const savePath = resolveUniqueDownloadPath(downloadsDir, rawFilename)
    item.setSavePath(savePath)

    const now = Date.now()
    const id = uuidv4()
    const fromWebContentsId = webContents && !webContents.isDestroyed() ? webContents.id : undefined

    const record: BrowserDownloadItem = {
      id,
      url: item.getURL() || '',
      filename: path.basename(savePath),
      savePath,
      mimeType: item.getMimeType() || '',
      totalBytes: item.getTotalBytes() || 0,
      receivedBytes: item.getReceivedBytes() || 0,
      speedBytesPerSec: 0,
      state: 'progressing',
      canResume: item.canResume(),
      startedAt: now,
      fromWebContentsId
    }

    const entry: ActiveDownloadEntry = {
      item,
      record,
      lastBytes: record.receivedBytes,
      lastSampleAt: now,
      lastBroadcastAt: now,
      broadcastTimer: null
    }
    activeDownloads.set(id, entry)
    upsertHistory(record)
    emitEvent({ type: 'created', item: { ...record } })

    maybeCloseBlankPopup(webContents)

    item.on('updated', (_e, state) => {
      const t = Date.now()
      const received = item.getReceivedBytes() || 0
      const total = item.getTotalBytes() || record.totalBytes
      const dtSec = Math.max(0.05, (t - entry.lastSampleAt) / 1000)
      const dBytes = Math.max(0, received - entry.lastBytes)

      record.receivedBytes = received
      record.totalBytes = total
      record.canResume = item.canResume()

      if (state === 'interrupted') {
        record.state = 'interrupted'
        record.speedBytesPerSec = 0
      } else if (item.isPaused()) {
        record.state = 'paused'
        record.speedBytesPerSec = 0
      } else {
        record.state = 'progressing'
        record.speedBytesPerSec = Math.round(dBytes / dtSec)
      }

      if (t - entry.lastSampleAt >= 250) {
        entry.lastBytes = received
        entry.lastSampleAt = t
      }

      upsertHistory(record)
      scheduleUpdatedBroadcast(entry)
    })

    item.once('done', (_e, state) => {
      clearEntryTimer(entry)
      activeDownloads.delete(id)

      record.receivedBytes = item.getReceivedBytes() || record.receivedBytes
      record.totalBytes = item.getTotalBytes() || record.totalBytes
      record.speedBytesPerSec = 0
      record.canResume = false

      if (state === 'completed') {
        record.state = 'completed'
        record.completedAt = Date.now()
      } else if (state === 'cancelled') {
        record.state = 'cancelled'
      } else {
        record.state = 'interrupted'
        record.error = state
      }

      upsertHistory(record)
      persistToStore()
      emitEvent({ type: 'updated', item: { ...record } })
    })
  })
}

export function registerBrowserDownloadIpc(): void {
  if (ipcRegistered) return
  ipcRegistered = true

  ipcMain.handle('browser-download:list', () => listBrowserDownloads())

  ipcMain.handle('browser-download:pause', (_e, id: string) => {
    const entry = activeDownloads.get(id)
    if (!entry) return false
    try {
      if (!entry.item.isPaused()) {
        entry.item.pause()
      }
      entry.record.state = 'paused'
      entry.record.speedBytesPerSec = 0
      entry.record.canResume = entry.item.canResume()
      upsertHistory(entry.record)
      emitEvent({ type: 'updated', item: { ...entry.record } })
      return true
    } catch {
      return false
    }
  })

  ipcMain.handle('browser-download:resume', (_e, id: string) => {
    const entry = activeDownloads.get(id)
    if (!entry) return false
    try {
      if (entry.item.canResume()) {
        entry.item.resume()
        entry.record.state = 'progressing'
        upsertHistory(entry.record)
        emitEvent({ type: 'updated', item: { ...entry.record } })
        return true
      }
      return false
    } catch {
      return false
    }
  })

  ipcMain.handle('browser-download:cancel', (_e, id: string) => {
    const entry = activeDownloads.get(id)
    if (!entry) return false
    try {
      entry.item.cancel()
      return true
    } catch {
      return false
    }
  })

  ipcMain.handle('browser-download:retry', (_e, id: string) => {
    const entry = activeDownloads.get(id)
    if (entry && entry.item.canResume()) {
      try {
        entry.item.resume()
        entry.record.state = 'progressing'
        upsertHistory(entry.record)
        emitEvent({ type: 'updated', item: { ...entry.record } })
        return true
      } catch {
        // Fall through to fresh downloadURL
      }
    }
    const existing = historyItems.find((x) => x.id === id)
    if (!existing?.url) return false
    try {
      const ses = session.fromPartition(BROWSER_PARTITION, { cache: true })
      ses.downloadURL(existing.url)
      return true
    } catch {
      return false
    }
  })

  ipcMain.handle('browser-download:open', async (_e, id: string) => {
    const existing = historyItems.find((x) => x.id === id)
    if (!existing?.savePath || !fs.existsSync(existing.savePath)) return false
    const errMsg = await shell.openPath(existing.savePath)
    return !errMsg
  })

  ipcMain.handle('browser-download:show-in-folder', (_e, id: string) => {
    const existing = historyItems.find((x) => x.id === id)
    if (!existing?.savePath || !fs.existsSync(existing.savePath)) return false
    shell.showItemInFolder(existing.savePath)
    return true
  })

  ipcMain.handle('browser-download:remove', (_e, id: string) => {
    const entry = activeDownloads.get(id)
    if (entry) {
      clearEntryTimer(entry)
      try {
        entry.item.cancel()
      } catch {
        // Ignore cancel errors
      }
      activeDownloads.delete(id)
    }
    const idx = historyItems.findIndex((x) => x.id === id)
    if (idx === -1) return false
    historyItems.splice(idx, 1)
    persistToStore()
    emitEvent({ type: 'removed', id })
    return true
  })

  ipcMain.handle('browser-download:clear-completed', () => {
    let removedAny = false
    for (let i = historyItems.length - 1; i >= 0; i--) {
      const st = historyItems[i].state
      if (st === 'completed' || st === 'cancelled' || st === 'interrupted') {
        historyItems.splice(i, 1)
        removedAny = true
      }
    }
    if (removedAny) {
      persistToStore()
      emitEvent({ type: 'cleared' })
    }
    return removedAny
  })

  ipcMain.handle('browser-download:open-folder', async () => {
    const dir = app.getPath('downloads')
    try {
      fs.mkdirSync(dir, { recursive: true })
    } catch {
      // Ignore
    }
    const errMsg = await shell.openPath(dir)
    return !errMsg
  })
}
