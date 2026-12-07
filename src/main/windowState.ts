import { BrowserWindow, screen } from 'electron'
import { getStore } from './store'

/**
 * Persists the main window's geometry (position, size, maximized, full screen)
 * into mir-state.json so the next launch restores exactly the state the user
 * left the app in.
 *
 * Notes:
 * - We always persist `getNormalBounds()` — i.e. the *restored* rectangle. When
 *   the window is maximized / full screen, Electron keeps the pre-maximize
 *   rectangle there, so un-maximizing after a restart lands where the user had
 *   the window before maximizing.
 * - Writes are debounced (dragging a window fires a flood of `move` events), but
 *   a `close` always flushes synchronously so the last state is never lost.
 * - Restoring is defensive: a saved rectangle that no longer intersects any
 *   connected display (external monitor unplugged, resolution changed) is
 *   dropped and only the size is reused, so the window can never open
 *   off-screen where the user cannot grab it.
 */

const STORE_KEY = 'windowState'

export const DEFAULT_WINDOW_WIDTH = 1400
export const DEFAULT_WINDOW_HEIGHT = 900
export const MIN_WINDOW_WIDTH = 800
export const MIN_WINDOW_HEIGHT = 600

export interface WindowState {
  x?: number
  y?: number
  width: number
  height: number
  maximized: boolean
  fullScreen: boolean
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v)
}

function clampSize(value: unknown, min: number, fallback: number): number {
  if (!isFiniteNumber(value)) return fallback
  return Math.max(min, Math.round(value))
}

/** Read + sanitize the persisted state. Returns null when nothing usable exists. */
function readState(): WindowState | null {
  let raw: Partial<WindowState> | undefined
  try {
    raw = getStore().get(STORE_KEY) as Partial<WindowState> | undefined
  } catch {
    return null
  }
  if (!raw || typeof raw !== 'object') return null

  const state: WindowState = {
    width: clampSize(raw.width, MIN_WINDOW_WIDTH, DEFAULT_WINDOW_WIDTH),
    height: clampSize(raw.height, MIN_WINDOW_HEIGHT, DEFAULT_WINDOW_HEIGHT),
    maximized: raw.maximized === true,
    fullScreen: raw.fullScreen === true
  }
  if (isFiniteNumber(raw.x) && isFiniteNumber(raw.y)) {
    state.x = Math.round(raw.x)
    state.y = Math.round(raw.y)
  }
  return state
}

/**
 * A saved rectangle is only reusable if its top-left corner is still inside a
 * connected display's work area (otherwise the window would open off-screen,
 * e.g. after unplugging the external monitor it was dragged to).
 */
function isReachable(x: number, y: number, width: number, height: number): boolean {
  const probeX = x + Math.min(40, Math.floor(width / 2))
  const probeY = y + Math.min(20, Math.floor(height / 2))
  return screen.getAllDisplays().some((display) => {
    const area = display.workArea
    const inside =
      probeX >= area.x &&
      probeX <= area.x + area.width &&
      probeY >= area.y &&
      probeY <= area.y + area.height
    if (!inside) return false
    // Also require a meaningful overlap so a window that only grazes the
    // screen edge is treated as unreachable.
    const overlapX = Math.min(x + width, area.x + area.width) - Math.max(x, area.x)
    const overlapY = Math.min(y + height, area.y + area.height) - Math.max(y, area.y)
    return overlapX > 80 && overlapY > 80
  })
}

export interface RestoredBounds {
  x?: number
  y?: number
  width: number
  height: number
}

/** Geometry to pass to the BrowserWindow constructor (before maximize/fullscreen). */
export function getRestoredWindowBounds(): RestoredBounds {
  const state = readState()
  if (!state) return { width: DEFAULT_WINDOW_WIDTH, height: DEFAULT_WINDOW_HEIGHT }

  if (state.x !== undefined && state.y !== undefined && isReachable(state.x, state.y, state.width, state.height)) {
    return { x: state.x, y: state.y, width: state.width, height: state.height }
  }
  // Position is unusable — keep the size and let Electron place the window.
  return { width: state.width, height: state.height }
}

/** Re-apply maximized / full screen. Call right after the window is created. */
export function applyWindowState(win: BrowserWindow): void {
  const state = readState()
  if (!state) return
  try {
    if (state.fullScreen) {
      win.setFullScreen(true)
    } else if (state.maximized) {
      win.maximize()
    }
  } catch {
    // Never let a restore failure prevent the window from opening.
  }
}

function captureState(win: BrowserWindow): WindowState | null {
  if (win.isDestroyed()) return null
  // getNormalBounds() == current bounds when not maximized/fullscreen, and the
  // restored rectangle otherwise — exactly what we want to persist.
  const bounds = win.getNormalBounds()
  const state: WindowState = {
    x: Math.round(bounds.x),
    y: Math.round(bounds.y),
    width: clampSize(bounds.width, MIN_WINDOW_WIDTH, DEFAULT_WINDOW_WIDTH),
    height: clampSize(bounds.height, MIN_WINDOW_HEIGHT, DEFAULT_WINDOW_HEIGHT),
    maximized: win.isMaximized(),
    fullScreen: win.isFullScreen()
  }
  return state
}

function saveState(win: BrowserWindow): void {
  const state = captureState(win)
  if (!state) return
  try {
    getStore().set(STORE_KEY, state)
  } catch {
    // Persisting is best-effort; a failed write must not break shutdown.
  }
}

let trackedFlush: (() => void) | null = null

/**
 * Synchronously persist the current window state. Called from `before-quit` so
 * a quit path that skips the window `close` event (app.quit(), system logout)
 * still records the last geometry.
 */
export function flushWindowState(): void {
  try {
    trackedFlush?.()
  } catch {
    // Best-effort only.
  }
}

/** Start persisting every geometry change of the given window. */
export function trackWindowState(win: BrowserWindow): void {
  let timer: NodeJS.Timeout | null = null

  const flush = (): void => {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    saveState(win)
  }
  trackedFlush = flush

  const schedule = (): void => {
    if (win.isDestroyed()) return
    if (timer) clearTimeout(timer)
    timer = setTimeout(flush, 400)
  }

  // Registered one by one: a union of event names does not resolve against
  // Electron's per-event `on()` overloads.
  win.on('resize', schedule)
  win.on('move', schedule)
  win.on('maximize', schedule)
  win.on('unmaximize', schedule)
  win.on('enter-full-screen', schedule)
  win.on('leave-full-screen', schedule)

  // Closing (window close, Cmd+Q, app.quit()) always writes synchronously so
  // the state at shutdown is the state restored on next launch.
  win.on('close', flush)
  win.on('closed', () => {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    if (trackedFlush === flush) trackedFlush = null
  })
}
