<template>
  <div class="terminal-wrap" @contextmenu.prevent="showTerminalMenu">
    <div ref="terminalEl" class="terminal-container" />
    <!-- 远程项目按需连接中：一行纯文字（不要胶囊/边框） -->
    <div v-if="remoteConnecting" class="terminal-exited remote-connect-hint">
      <span>{{ $t('terminal.remoteConnecting') }}</span>
    </div>
    <!-- 远程项目连接失败：沿用 terminal-failed 纯文字块 + 一个纯文字操作入口 -->
    <div v-else-if="remoteConnectError" class="terminal-exited terminal-failed">
      <div class="terminal-failed-body">
        <span class="terminal-failed-summary">{{ $t('terminal.remoteConnectFailed') }}</span>
        <code class="terminal-failed-text is-folded" :title="remoteConnectError">{{ remoteConnectError }}</code>
      </div>
      <button class="terminal-remote-action" type="button" @click="retryRemoteConnect">
        {{ remoteNeedsConfirm ? $t('terminal.remoteConfirmAndConnect') : $t('terminal.remoteRetryConnect') }}
      </button>
    </div>
    <div v-if="createError" class="terminal-exited terminal-failed">
      <div class="terminal-failed-body">
        <span class="terminal-failed-summary">{{ $t('terminal.createFailed', { message: '' }) }}</span>
        <!-- 折叠展示：只能看到前 3 行，而 message= 已被主进程提到最前，
             所以“posix_spawnp failed”这类根因不展开也一定可见。点一下展开全文。 -->
        <code
          class="terminal-failed-text"
          :class="{ 'is-folded': errorFolded }"
          :title="createError"
          @click="errorFolded = !errorFolded"
        >{{ createError }}</code>
      </div>
      <button class="btn-primary" style="margin-left:12px;flex:none" @click="restartTerminal">{{ $t('terminal.restart') }}</button>
    </div>
    <div v-else-if="exited" class="terminal-exited">
      <span>{{ $t('terminal.processExited') }}</span>
      <button class="btn-primary" style="margin-left:12px" @click="restartTerminal">{{ $t('terminal.restart') }}</button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, onMounted, onBeforeUnmount, onActivated, nextTick, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { SearchAddon } from '@xterm/addon-search'
import '@xterm/xterm/css/xterm.css'
import { useSettingsStore } from '../../stores/settings'
import { useTabStore } from '../../stores/tabs'
import { useProjectStore } from '../../stores/projects'
import { useTerminalStore } from '../../stores/terminal'
import { useRemoteProjectStore } from '../../stores/remoteProject'
import { toRemotePath } from '@shared/pathMap'

import { useContextMenu } from '../../composables/useContextMenu'
import type { Tab } from '../../stores/tabs'

const { t } = useI18n()

const props = defineProps<{ tab: Tab }>()

const settingsStore = useSettingsStore()
const tabStore = useTabStore()
const projectStore = useProjectStore()
const terminalStore = useTerminalStore()
const remoteStore = useRemoteProjectStore()

const { show: showMenu } = useContextMenu()

const terminalEl = ref<HTMLDivElement | null>(null)
const exited = ref(false)
// PTY spawn failure (e.g. node-pty spawn-helper missing). Must never be silent:
// without this the tab shows a blinking cursor and swallows every keystroke.
const createError = ref('')
// 远程项目按需连接的状态（纯文字提示，与 terminal-failed 同口径）
const remoteConnecting = ref(false)
const remoteConnectError = ref('')
// 连接失败是因为主机指纹待确认（首次 / 指纹变化）→ 操作入口改成「确认主机指纹并连接」
const remoteNeedsConfirm = ref(false)
/** 下一次 initTerminal 的连接意图：默认自动，用户点了「确认/重试」后走手动路径（可弹指纹确认） */
let nextConnectReason: 'auto' | 'manual' = 'auto'
// 详情默认折叠到 3 行（点一下展开），但根因字段排在最前，折叠状态下也看得到。
const errorFolded = ref(true)
// 主进程已经把 message= 放到最前，这里不再用 400 字截断（会砍掉 errno/路径），
// 上限提高到 1200 字，配合折叠显示保证关键信息完整。
const CREATE_ERROR_MAX = 1200
let term: Terminal | null = null
let fitAddon: FitAddon | null = null
let searchAddon: SearchAddon | null = null
let unsubData: (() => void) | null = null
let unsubExit: (() => void) | null = null
let resizeObserver: ResizeObserver | null = null
let isUnmounting = false
const cleanupRef: { current: (() => void) | null } = { current: null }

// Scrollback + cwd tracking for session restore.
const MAX_SCROLLBACK_CHARS = 256 * 1024
let scrollback = ''
let trackedCwd = ''

// Best-effort cwd tracking via OSC 7 (iTerm2/kitty prompt integration).
// Returns the decoded path when a `OSC 7 ; file://host/path ST` sequence is present.
function parseOsc7Cwd(data: string): string | null {
  const re = /\x1b\]7;file:\/\/[^/]*([^\x07\x1b\\]+)(?:\x07|\x1b\\)/g
  let m: RegExpExecArray | null
  let last: string | null = null
  while ((m = re.exec(data))) {
    try { last = decodeURIComponent(m[1]) } catch { /* ignore malformed */ }
  }
  return last
}

onMounted(async () => {
  await initTerminal()
})

onActivated(() => {
  nextTick(() => {
    fitAddon?.fit()
    term?.focus()
  })
})

async function initTerminal() {
  if (!terminalEl.value) return
  exited.value = false
  createError.value = ''
  remoteConnectError.value = ''
  remoteNeedsConfirm.value = false
  remoteConnecting.value = false
  isUnmounting = false

  term = new Terminal({
    theme: terminalTheme(),
    fontFamily: 'Menlo, Monaco, "Courier New", monospace',
    fontSize: settingsStore.settings.terminalFontSize,
    cursorStyle: 'bar',
    cursorBlink: true,
    scrollback: 5000,
    allowProposedApi: true
  })

  fitAddon = new FitAddon()
  searchAddon = new SearchAddon()
  term.loadAddon(fitAddon)
  term.loadAddon(searchAddon)
  // Cmd/Ctrl+click a URL opens it in a new browser tab; a plain click is a no-op
  // (so the terminal doesn't accidentally navigate away).
  term.loadAddon(new WebLinksAddon((event, uri) => {
    if (event.metaKey || event.ctrlKey) {
      openBrowserTab(uri)
    }
  }))
  term.open(terminalEl.value)

  // Wire pty — create before fit so ptyResize has a target
  const homeDir = await window.electronAPI.getPath('home')
  const saved = terminalStore.getSession(props.tab.id)
  const cwd = saved?.cwd || props.tab.terminalCwd || projectStore.activeProject?.path || homeDir || '/'
  trackedCwd = cwd
  scrollback = saved?.scrollback || ''

  // Restore previous session scrollback as read-only history above the fresh shell.
  if (saved?.scrollback) {
    term.write(saved.scrollback)
    term.write(`\r\n──── ${t('terminal.previousSession')} ────\r\n`)
  }

  unsubData = window.electronAPI.onPtyData(props.tab.id, (data) => {
    term?.write(data)
    scrollback = (scrollback + data).slice(-MAX_SCROLLBACK_CHARS)
    const c = parseOsc7Cwd(data)
    if (c) trackedCwd = c
    terminalStore.saveSession(props.tab.id, scrollback, trackedCwd)
  })
  unsubExit = window.electronAPI.onPtyExit(props.tab.id, () => {
    tabStore.markTerminalInactive(props.tab.id)
    terminalStore.saveSession(props.tab.id, scrollback, trackedCwd)
    terminalStore.persistNow()
    if (!isUnmounting) {
      exited.value = true
      window.dispatchEvent(new CustomEvent('mir-notification', {
        detail: { type: 'warning', text: 'Terminal process exited' }
      }))
    }
  })

  term.onData((data) => {
    window.electronAPI.ptyWrite(props.tab.id, data)
  })

  // Register before initial fit so PTY gets the correct size
  let resizeTimer: ReturnType<typeof setTimeout> | null = null
  term.onResize(({ cols, rows }) => {
    if (resizeTimer) clearTimeout(resizeTimer)
    resizeTimer = setTimeout(() => {
      window.electronAPI.ptyResize(props.tab.id, cols, rows)
    }, 50)
  })

  let ptyReady = false
  try {
    // 远程项目：创建走 ssh2 shell 通道，但数据流仍是同一套 pty:data / pty:write / pty:resize
    // （见 src/main/remote/remoteTerminal.ts）—— 渲染层不另起协议。
    const remoteBinding = await remoteBindingForCwd(cwd)
    if (remoteBinding) {
      // 按需自动连接：未连接就先自己连一次（不弹指纹确认）。连不上就停在这里，
      // 绝不带着「未连接」去调 pty:create-remote（那只会拿到一句误导性的报错）。
      const reason = nextConnectReason
      nextConnectReason = 'auto'
      const ready = await ensureRemoteReady(remoteBinding, reason)
      if (ready) {
        await window.electronAPI.ptyCreateRemote(props.tab.id, {
          poolKey: remoteBinding.poolKey,
          remotePath: remoteBinding.remotePath,
          anchorPath: remoteBinding.anchorPath
        })
        ptyReady = true
      }
    } else {
      await window.electronAPI.ptyCreate(props.tab.id, cwd, settingsStore.settings.terminalShell || undefined)
      ptyReady = true
    }
    if (ptyReady) tabStore.markTerminalActive(props.tab.id)
  } catch (err) {
    // The main process now reports shell / node-pty / spawn-helper / errno in the
    // message; surface it so the user sees why instead of an unresponsive cursor.
    const raw = err instanceof Error ? err.message : String(err)
    console.error('[TerminalTab] pty:create failed:', raw, err)
    errorFolded.value = true
    createError.value = raw.length > CREATE_ERROR_MAX ? `${raw.slice(0, CREATE_ERROR_MAX)}…` : raw
    window.dispatchEvent(new CustomEvent('mir-notification', {
      detail: { type: 'error', text: t('terminal.createFailed', { message: createError.value }) }
    }))
  }

  if (ptyReady) {
    // Fit after PTY created + layout settled
    await nextTick()
    await new Promise(r => requestAnimationFrame(r))
    fitAddon.fit()
  }

  // Respond to container resize (throttled to avoid jitter during drag)
  let rafPending = false
  resizeObserver = new ResizeObserver(() => {
    if (!rafPending) {
      rafPending = true
      requestAnimationFrame(() => {
        rafPending = false
        fitAddon?.fit()
      })
    }
  })
  if (terminalEl.value) resizeObserver.observe(terminalEl.value)

  cleanupRef.current = () => {
    isUnmounting = true
    exited.value = false
    unsubData?.()
    unsubExit?.()
    window.electronAPI.ptyClose(props.tab.id).catch(() => {})
    resizeObserver?.disconnect()
    term?.dispose()
    term = null
  }
}

/**
 * 判断某个 cwd 是否属于某个远程项目的锚点：是则返回它的远程绑定与映射后的远程路径。
 * 注意映射用 `toRemotePath`（与文件树 / 编辑器同一口径）。
 */
async function remoteBindingForCwd(
  dirPath: string
): Promise<
  | { project: import('../../stores/projects').Project; poolKey: string; remotePath: string; anchorPath: string }
  | null
> {
  for (const project of projectStore.projects) {
    const remote = project.remote
    if (remote) {
      if (dirPath === remote.anchorPath || dirPath.startsWith(remote.anchorPath + '/')) {
        return {
          project,
          poolKey: remote.poolKey,
          remotePath: toRemotePath(remote.anchorPath, remote.remotePath, dirPath),
          anchorPath: remote.anchorPath
        }
      }
      continue
    }
    // 兜底：项目记录里没有 `remote`（运行期登记的旧锚点 / 启动迁移没跑到）时，
    // 若 cwd 落在这个项目目录内，先向主进程现算一次远程身份（负缓存，只问一次）。
    // 不这样做就会出现「Agent 在远程跑、终端却起在本地」的分裂态。
    if (project.virtual || !project.path) continue
    if (dirPath !== project.path && !dirPath.startsWith(project.path + '/')) continue
    const binding = await projectStore.ensureAnchorRemote(project)
    if (!binding) continue
    return {
      project,
      poolKey: binding.poolKey,
      remotePath: toRemotePath(binding.anchorPath, binding.remotePath, dirPath),
      anchorPath: binding.anchorPath
    }
  }
  return null
}

function terminalTheme() {
  const css = getComputedStyle(document.querySelector('.app') ?? document.documentElement)
  const v = (name: string) => css.getPropertyValue(name).trim()
  return {
    background: v('--terminal-bg'),
    foreground: v('--terminal-fg'),
    cursor: v('--terminal-cursor'),
    cursorAccent: v('--terminal-bg'),
    selectionBackground: v('--terminal-selection'),
    selectionForeground: v('--terminal-selection-fg'),
    black: v('--ansi-black'),
    red: v('--ansi-red'),
    green: v('--ansi-green'),
    yellow: v('--ansi-yellow'),
    blue: v('--ansi-blue'),
    magenta: v('--ansi-magenta'),
    cyan: v('--ansi-cyan'),
    white: v('--ansi-white'),
    brightBlack: v('--ansi-bright-black'),
    brightRed: v('--ansi-bright-red'),
    brightGreen: v('--ansi-bright-green'),
    brightYellow: v('--ansi-bright-yellow'),
    brightBlue: v('--ansi-bright-blue'),
    brightMagenta: v('--ansi-bright-magenta'),
    brightCyan: v('--ansi-bright-cyan'),
    brightWhite: v('--ansi-bright-white')
  }
}

function clearTerminal() {
  term?.clear()
}

// Cmd/Ctrl+click a URL in the terminal → open it in a new browser tab.
function openBrowserTab(url: string) {
  tabStore.addTab(props.tab.projectId, 'browser', { title: url, browserUrl: url })
}

async function restartTerminal() {
  cleanupRef.current?.()
  if (terminalEl.value) terminalEl.value.innerHTML = ''
  await initTerminal()
}

/**
 * 让远程项目「连接就绪」：已连接直接放行，未连接就按需连一次。
 *
 * 失败时把原因 + 「是否需要指纹确认」落到本组件的失败态（纯文字提示 + 一个纯文字操作入口），
 * 调用方据此**不创建 PTY**（而不是继续调 pty:create-remote 拿一句「尚未连接」）。
 */
async function ensureRemoteReady(
  binding: {
    project: import('../../stores/projects').Project
    poolKey: string
    remotePath: string
    anchorPath: string
  },
  reason: 'auto' | 'manual'
): Promise<boolean> {
  if (remoteStore.isConnected(binding.poolKey)) return true
  remoteConnecting.value = true
  remoteConnectError.value = ''
  remoteNeedsConfirm.value = false
  try {
    const result = await remoteStore.connect(binding.project, { reason })
    if (result.ok) return true
    remoteConnectError.value = result.error || t('terminal.remoteConnectFailed')
    remoteNeedsConfirm.value = result.needsConfirm === true
    return false
  } finally {
    remoteConnecting.value = false
  }
}

/** 失败态里的纯文字操作入口：用户主动点击 → 走手动路径（需要时弹主机指纹确认）。 */
async function retryRemoteConnect() {
  nextConnectReason = 'manual'
  await restartTerminal()
}

function showTerminalMenu(e: MouseEvent) {
  showMenu(e, [
    { label: t('terminal.copy'), action: () => term?.getSelection() && navigator.clipboard.writeText(term.getSelection()) },
    { label: t('terminal.paste'), action: async () => { const c = await navigator.clipboard.readText(); window.electronAPI.ptyWrite(props.tab.id, c) } },
    { separator: true },
    { label: t('terminal.clear'), action: clearTerminal },
    { label: t('terminal.restart'), action: restartTerminal }
  ])
}

watch(
  () => [settingsStore.settings.theme, settingsStore.settings.themePreset, settingsStore.settings.accentColor],
  () => {
    nextTick(() => {
      requestAnimationFrame(() => {
        if (term) term.options.theme = terminalTheme()
      })
    })
  }
)

watch(() => settingsStore.settings.terminalFontSize, (size) => {
  if (term) term.options.fontSize = size
  fitAddon?.fit()
})

onBeforeUnmount(() => {
  console.log('[TerminalTab] onBeforeUnmount: tabId=' + props.tab.id.slice(0,8))
  tabStore.markTerminalInactive(props.tab.id)
  cleanupRef.current?.()
})
</script>

<style scoped>
.terminal-wrap {
  display: flex;
  flex-direction: column;
  height: 100%;
  background: var(--terminal-bg);
}
.terminal-container {
  flex: 1;
  min-height: 0;
  overflow: hidden;
}
/* xterm forces a black viewport; keep its surface in the theme. */
.terminal-wrap :deep(.xterm-viewport),
.terminal-wrap :deep(.xterm-screen),
.terminal-wrap :deep(.xterm-scrollable-element) {
  background-color: var(--terminal-bg) !important;
}
.terminal-wrap :deep(.xterm-viewport)::-webkit-scrollbar-thumb {
  background: var(--scrollbar-thumb);
  border-radius: var(--radius-pill);
}
.terminal-exited {
  padding: 8px 12px;
  background: var(--bg-tertiary);
  font-size: var(--text-xs);
  color: var(--text-secondary);
  display: flex;
  align-items: center;
}
.terminal-failed {
  background: var(--danger-bg, var(--bg-tertiary));
  color: var(--danger, var(--text-primary));
  align-items: flex-start;
  gap: 8px;
}
.terminal-failed-body {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.terminal-failed-summary {
  font-size: var(--text-xs);
  opacity: 0.85;
}
.terminal-failed-text {
  min-width: 0;
  white-space: pre-wrap;
  word-break: break-word;
  font-family: Menlo, Monaco, "Courier New", monospace;
  font-size: var(--text-2xs, var(--text-xs));
  line-height: 1.4;
  cursor: pointer;
  /* 折叠：只露前 3 行（message=/errno= 就在第一行） */
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 3;
  overflow: hidden;
}
.terminal-failed-text:not(.is-folded) {
  -webkit-line-clamp: unset;
  display: block;
  max-height: 40vh;
  overflow: auto;
  cursor: text;
}
/* 远程连接状态：纯文字（无胶囊、无边框、无背景按钮） */
.remote-connect-hint {
  color: var(--text-secondary);
}
.terminal-remote-action {
  flex: none;
  margin-left: 12px;
  background: none;
  border: none;
  padding: 0;
  font-size: var(--text-xs);
  color: var(--text-accent);
  cursor: pointer;
}
.terminal-remote-action:hover {
  text-decoration: underline;
}
</style>
