/**
 * 内嵌浏览器（<webview>）的 preload。
 *
 * 两件事：
 *  1. 修补 navigator.serviceWorker.register 在 Electron webview 里的
 *     "document is in an invalid state" 竞态（原有逻辑）。
 *  2. 用户脚本（油猴脚本）引擎：preload 在页面任何脚本之前运行，
 *     用同步 IPC 向主进程要「这个 URL 该注入哪些脚本」，然后通过
 *     webFrame.executeJavaScript 把脚本注入页面主世界。
 *
 * GM_* API 需要跨 world 调用：preload 用 contextBridge 把 __mirUserscriptBridge
 * 暴露到主世界，脚本里的 GM_* 只是桥的薄封装；键值走同步快照 + 异步落盘，
 * GM_xmlhttpRequest 走主进程代理（与内嵌浏览器共享 Cookie）。
 */

import { contextBridge, ipcRenderer, webFrame } from 'electron'
import {
  USERSCRIPT_CHANNELS,
  USERSCRIPT_HOST_CHANNEL,
  type GmXhrRequest,
  type UserScriptInjection,
  type UserScriptMenuCommand,
  type UserScriptsForUrlPayload
} from '../shared/userscripts'
import { WEBVIEW_SLEEP_CHANNEL, WEBVIEW_SLEEP_STATE_CHANNEL } from '../shared/webviewThrottle'

/* --------------------------------------------------- service worker 竞态修补 */

// Patch navigator.serviceWorker.register in the page's main world to handle
// Electron webview's transient "document is in an invalid state" race.
// Injected via webFrame so it runs in the page's main world even with
// contextIsolation enabled, and executes before any page script.
const patchCode = `(function () {
  if (window.__mirSwPatched) return
  window.__mirSwPatched = true
  if (!('serviceWorker' in navigator)) return

  var sw = navigator.serviceWorker
  var origRegister = sw.register.bind(sw)

  function isInvalidState(err) {
    if (!err) return false
    if (err.name === 'InvalidStateError') return true
    var m = err.message || ''
    return m.toLowerCase().indexOf('invalid state') !== -1
  }

  function waitForActive() {
    return new Promise(function (resolve) {
      function settle() { requestAnimationFrame(function () { resolve() }) }
      if (document.readyState === 'complete') return settle()
      window.addEventListener('load', settle, { once: true })
    })
  }

  sw.register = function (url, opts) {
    var attempt = 0
    var delays = [100, 300, 800, 1500]
    function tryOnce() {
      return origRegister(url, opts).catch(function (err) {
        if (!isInvalidState(err) || attempt >= delays.length) throw err
        var delay = delays[attempt++]
        return waitForActive()
          .then(function () { return new Promise(function (r) { setTimeout(r, delay) }) })
          .then(tryOnce)
      })
    }
    return tryOnce()
  }
})()`

webFrame.executeJavaScript(patchCode).catch(() => {})

/* ------------------------------------------------------------ 计时器休眠垫片 */

/**
 * 隐藏标签页的降耗垫片（详见 src/shared/webviewThrottle.ts 顶部实测结论）。
 *
 * 为什么必须挂在页面主世界、而且必须最早执行：Electron 会接管 webview guest 的
 * Page Visibility（`document.hidden` 恒为 false，CSS `visibility:hidden` 不会让 guest 变 hidden），
 * `setBackgroundThrottling(true)` 与 CDP 冻结对内部可见的页面都**无效**；
 * 所以只能从页面内部把定时器挂起：休眠时**取消原生定时器**（CPU 0%、wakeups 0），
 * 唤醒时**按原周期重新挂上**（不补跑休眠期间错过的 tick，避免唤醒瞬间的 CPU 尖峰）。
 *
 * 不重载、不销毁 guest，DOM/滚动/表单/登录态全部保留。垫片是主世界的一个内部函数，
 * 页面即使自己改写 window.setTimeout 也只是让自己失去休眠能力，不影响主进程。
 *
 * 两个硬要求（都是踩过的坑）：
 *   1. token 必须与 Blink 原生 timer id 命名空间隔离（TOKEN_BASE = 2^30），
 *      且 timeout/interval 共用一张表 + 两个 clear 可互换（DOM 语义）：否则
 *      `clearTimeout(已触发过的 token)` 会落回原生 clear，碰掉同页另一个 timer 的 nativeId。
 *   2. 休眠期间挂起的 timer 数量封顶（MAX_SUSPENDED），超出后放弃挂起、直接原生创建：
 *      保证内存有界且不丢回调（代价：极端页面里溢出的那部分 timer 会真的跑）。
 */
const timerSleepCode = `(function () {
  if (window.__mirWebviewSleepCtl) return
  var nativeSetTimeout = window.setTimeout
  var nativeClearTimeout = window.clearTimeout
  var nativeSetInterval = window.setInterval
  var nativeClearInterval = window.clearInterval
  // token 命名空间与 Blink 原生 timer id 隔离：原生 id 从 1 递增，永远碰不到 2^30。
  // 没有这层隔离，token 会和别的 timer 的 nativeId 撞号，clear 时就会误杀同页其它定时器。
  var TOKEN_BASE = 1073741824
  // 休眠期间最多挂起多少个未触发 timer（详见 __mirWebviewSleepCtl 注释）
  var MAX_SUSPENDED = 5000
  var st = { asleep: false, timers: new Map(), seq: TOKEN_BASE }

  function runGuarded(fn, args) {
    try { fn.apply(window, args) } catch (e) { nativeSetTimeout(function () { throw e }, 0) }
  }
  function now() { return Date.now() }

  function armTimeout(token, rec) {
    rec.dueAt = now() + rec.remaining
    rec.nativeId = nativeSetTimeout(function () {
      if (!rec.alive) return
      rec.alive = false
      st.timers.delete(token)
      runGuarded(rec.fn, rec.args)
    }, rec.remaining)
  }
  function armInterval(token, rec) {
    rec.nativeId = nativeSetInterval(function () {
      if (!rec.alive) return
      runGuarded(rec.fn, rec.args)
    }, rec.delay)
  }
  function disarm(rec) {
    if (rec.interval) nativeClearInterval(rec.nativeId)
    else nativeClearTimeout(rec.nativeId)
  }

  window.setTimeout = function (fn, delay) {
    var args = Array.prototype.slice.call(arguments, 2)
    if (typeof fn !== 'function') return nativeSetTimeout.apply(window, arguments)
    // 休眠中且挂起表已满 → 放弃挂起，直接原生创建（不丢回调、内存有界；返回原生 id，clear 走透传）
    if (st.asleep && st.timers.size >= MAX_SUSPENDED) return nativeSetTimeout.apply(window, arguments)
    var token = ++st.seq
    var rec = { interval: false, fn: fn, args: args, delay: delay || 0, remaining: delay || 0, nativeId: 0, alive: true, paused: false, dueAt: 0 }
    st.timers.set(token, rec)
    if (st.asleep) { rec.paused = true; return token }
    armTimeout(token, rec)
    return token
  }
  window.setInterval = function (fn, delay) {
    var args = Array.prototype.slice.call(arguments, 2)
    if (typeof fn !== 'function') return nativeSetInterval.apply(window, arguments)
    if (st.asleep && st.timers.size >= MAX_SUSPENDED) return nativeSetInterval.apply(window, arguments)
    var token = ++st.seq
    var rec = { interval: true, fn: fn, args: args, delay: delay || 0, remaining: delay || 0, nativeId: 0, alive: true, paused: false, dueAt: 0 }
    st.timers.set(token, rec)
    if (st.asleep) { rec.paused = true; return token }
    armInterval(token, rec)
    return token
  }

  // DOM 语义：timeout 与 interval 共用同一个 id 空间，clearTimeout / clearInterval 可互换
  function clearAny(id) {
    var rec = st.timers.get(id)
    if (rec) {
      rec.alive = false
      if (!rec.paused) disarm(rec)
      st.timers.delete(id)
      return
    }
    // 自己命名空间的 token（已触发 / 已清过 / 从未存在）→ 直接返回，
    // 绝不落原生 clear：那会命中同页别的 timer 的 nativeId，把活的定时器静默杀掉。
    if (typeof id === 'number' && id >= TOKEN_BASE) return
    // 明显不属于自己命名空间的 id（原生 id / 非法值）→ 透传原生语义
    nativeClearTimeout(id)
    nativeClearInterval(id)
  }
  window.clearTimeout = clearAny
  window.clearInterval = clearAny

  window.__mirWebviewSleepCtl = function (asleep) {
    asleep = !!asleep
    if (asleep === st.asleep) return { asleep: st.asleep, changed: false }
    st.asleep = asleep
    st.timers.forEach(function (rec, token) {
      if (!rec.alive) return
      if (asleep) {
        if (rec.paused) return
        // timeout 记剩余时间（唤醒后只等剩下的），interval 只停掉、唤醒后按原周期重挂
        if (!rec.interval) rec.remaining = Math.max(0, rec.dueAt - now())
        disarm(rec)
        rec.paused = true
      } else {
        if (!rec.paused) return
        rec.paused = false
        // token 全程不变（Map key），页面拿着休眠前的老 token 去 clear 依然能命中
        if (rec.interval) armInterval(token, rec)
        else armTimeout(token, rec)
      }
    })
    return { asleep: st.asleep, changed: true }
  }
})()`

function applySleepState(asleep: boolean): void {
  try {
    webFrame
      .executeJavaScript(`window.__mirWebviewSleepCtl && window.__mirWebviewSleepCtl(${asleep ? 'true' : 'false'})`)
      .catch(() => {})
  } catch {
    /* 页面正在卸载 / 主世界不可用：忽略，下一次导航会重新下发 */
  }
}

function installTimerSleep(): void {
  try {
    webFrame.executeJavaScript(timerSleepCode).catch(() => {})
  } catch {
    return
  }
  // 页面脚本跑起来之前就同步问主进程「我这个 guest 该不该休眠」
  let initial = false
  try {
    initial = ipcRenderer.sendSync(WEBVIEW_SLEEP_STATE_CHANNEL) === true
  } catch {
    initial = false
  }
  applySleepState(initial)
  ipcRenderer.on(WEBVIEW_SLEEP_CHANNEL, (_e, asleep: unknown) => applySleepState(asleep === true))
}

installTimerSleep()

/* ------------------------------------------------------------ 用户脚本引擎 */

/** 每份脚本的 GM 值本地镜像：脚本是同步 API，只能靠快照 + 回写 */
const valuesByScript: Record<string, Record<string, unknown>> = {}

/** 当前页面已注册的脚本菜单项，随脚本注册/注销整体刷新给宿主 */
const menuCommands: UserScriptMenuCommand[] = []

/** preload 运行在页面上下文，但 tsconfig 用 node lib 检查，这里取最小形状避免引入 DOM 类型 */
function currentHref(): string {
  const loc = (globalThis as { location?: { href?: string } }).location
  return typeof loc?.href === 'string' ? loc.href : ''
}

function readPayload(): UserScriptsForUrlPayload | null {
  try {
    const payload = ipcRenderer.sendSync(USERSCRIPT_CHANNELS.forUrl, currentHref()) as UserScriptsForUrlPayload
    if (!payload || !Array.isArray(payload.scripts)) return null
    return payload
  } catch (err) {
    console.error('[userscripts] 读取注入列表失败', err)
    return null
  }
}

function exposeBridge(): void {
  contextBridge.exposeInMainWorld('__mirUserscriptBridge', {
    getValue: (scriptId: string, key: string, fallback: unknown) => {
      const bucket = valuesByScript[scriptId]
      if (bucket && Object.prototype.hasOwnProperty.call(bucket, key)) return bucket[key]
      return fallback
    },
    setValue: (scriptId: string, key: string, value: unknown) => {
      const bucket = (valuesByScript[scriptId] ||= {})
      bucket[key] = value
      try {
        ipcRenderer.send(USERSCRIPT_CHANNELS.gmSet, { scriptId, key, value })
      } catch {
        /* 主进程不可用时静默 */
      }
    },
    deleteValue: (scriptId: string, key: string) => {
      const bucket = valuesByScript[scriptId]
      if (bucket) delete bucket[key]
      try {
        ipcRenderer.send(USERSCRIPT_CHANNELS.gmDelete, { scriptId, key })
      } catch {
        /* ignore */
      }
    },
    listValues: (scriptId: string) => Object.keys(valuesByScript[scriptId] ?? {}),
    xhr: (scriptId: string, request: GmXhrRequest) => {
      void scriptId
      return ipcRenderer.invoke(USERSCRIPT_CHANNELS.xhr, request)
    },
    registerMenu: (scriptId: string, scriptName: string, commands: { id: string | number; title: string }[]) => {
      for (let i = menuCommands.length - 1; i >= 0; i -= 1) {
        if (menuCommands[i].scriptId === scriptId) menuCommands.splice(i, 1)
      }
      for (const cmd of commands) {
        menuCommands.push({ id: cmd.id, title: cmd.title, scriptId, scriptName })
      }
      try {
        ipcRenderer.sendToHost(USERSCRIPT_HOST_CHANNEL, {
          type: 'menu',
          commands: menuCommands.slice()
        })
      } catch {
        /* 宿主已关闭 */
      }
    },
    openInTab: (url: string, active: boolean) => {
      try {
        ipcRenderer.send(USERSCRIPT_CHANNELS.openInTab, { url, active })
      } catch {
        /* ignore */
      }
    },
    notify: (title: string, text: string) => {
      try {
        ipcRenderer.send(USERSCRIPT_CHANNELS.notify, { title, text })
      } catch {
        /* ignore */
      }
    },
    log: (scriptId: string, message: string) => {
      console.log(`[userscript:${scriptId}]`, message)
    }
  })
}

/** GM_xmlhttpRequest 的返回值解析（responseType=json / arraybuffer 需要额外处理） */
function buildWrapper(script: UserScriptInjection): string {
  const metaJson = JSON.stringify(script.info)
  const grantsJson = JSON.stringify(script.grants)
  const resourcesJson = JSON.stringify(script.resources)
  const idJson = JSON.stringify(script.id)
  const runAtJson = JSON.stringify(script.runAt)

  const head = `(function () {
  var __bridge = window.__mirUserscriptBridge
  if (!__bridge) return
  var __id = ${idJson}
  var __info = ${metaJson}
  var __resources = ${resourcesJson}
  var __grants = ${grantsJson}
  // 没有声明 @grant 时按「全部开放」处理：轻量运行器宁可多给能力，
  // 也不要让常见的 <code>@grant none</code> 脚本静默失效。
  var __allow = function (name) {
    if (__grants.length === 0) return true
    return __grants.indexOf(name) !== -1 || __grants.indexOf('*') !== -1
  }
  var __menuItems = []
  var __menuSeq = 0
  var __menuRegistry = window.__mirUserScriptMenu || (window.__mirUserScriptMenu = {})
  var __syncMenu = function () {
    var list = []
    for (var i = 0; i < __menuItems.length; i += 1) list.push({ id: __menuItems[i].id, title: __menuItems[i].title })
    try { __bridge.registerMenu(__id, __info.script.name, list) } catch (err) {}
  }
  var __toDataUrl = function (text) {
    return 'data:text/plain;charset=utf-8,' + encodeURIComponent(text)
  }
  var __b64ToBuffer = function (b64) {
    var bin = atob(b64)
    var bytes = new Uint8Array(bin.length)
    for (var i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i)
    return bytes.buffer
  }
  var __copy = function (text) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) { navigator.clipboard.writeText(text); return }
    } catch (err) {}
    var ta = document.createElement('textarea')
    ta.value = text
    document.body.appendChild(ta)
    ta.select()
    try { document.execCommand('copy') } catch (err) {}
    ta.remove()
  }
  var unsafeWindow = window
  var GM_info = __info
  if (__allow('GM_getValue')) var GM_getValue = function (key, fallback) { return __bridge.getValue(__id, String(key), fallback) }
  if (__allow('GM_setValue')) var GM_setValue = function (key, value) { __bridge.setValue(__id, String(key), value) }
  if (__allow('GM_deleteValue')) var GM_deleteValue = function (key) { __bridge.deleteValue(__id, String(key)) }
  if (__allow('GM_listValues')) var GM_listValues = function () { return __bridge.listValues(__id) }
  var __valueListeners = {}
  var __valueListenerSeq = 0
  if (__allow('GM_addValueChangeListener')) var GM_addValueChangeListener = function (key, fn) {
    var lid = 'vl' + (++__valueListenerSeq)
    __valueListeners[lid] = { key: String(key), fn: fn }
    return lid
  }
  if (__allow('GM_removeValueChangeListener')) var GM_removeValueChangeListener = function (lid) { delete __valueListeners[lid] }
  if (__allow('GM_addStyle')) var GM_addStyle = function (css) {
    var el = document.createElement('style')
    el.textContent = css
    ;(document.head || document.documentElement).appendChild(el)
    return el
  }
  if (__allow('GM_addElement')) var GM_addElement = function (tag, attrs) {
    var el = document.createElement(tag)
    if (attrs && typeof attrs === 'object') {
      for (var k in attrs) {
        if (k === 'textContent') el.textContent = attrs[k]
        else if (k === 'style' && typeof attrs[k] === 'object') { for (var sk in attrs[k]) el.style[sk] = attrs[k][sk] }
        else el.setAttribute(k, attrs[k])
      }
    }
    ;(document.head || document.documentElement).appendChild(el)
    return el
  }
  if (__allow('GM_xmlhttpRequest')) var GM_xmlhttpRequest = function (details) {
    var aborted = false
    var request = {
      method: details && details.method,
      url: details && details.url,
      headers: details && details.headers,
      data: details && details.data,
      timeout: details && details.timeout,
      responseType: details && details.responseType === 'arraybuffer' ? 'arraybuffer' : 'text',
      anonymous: Boolean(details && details.anonymous)
    }
    __bridge.xhr(__id, request).then(function (res) {
      if (aborted) return
      var response = {
        readyState: 4,
        status: res.status,
        statusText: res.statusText,
        responseHeaders: res.responseHeaders,
        finalUrl: res.finalUrl,
        responseText: res.responseText
      }
      if (details && details.responseType === 'json') {
        try { response.response = JSON.parse(res.responseText) } catch (err) { response.response = null }
      } else if (details && details.responseType === 'arraybuffer') {
        try { response.response = __b64ToBuffer(res.responseText) } catch (err) { response.response = null }
      } else {
        response.response = res.responseText
      }
      if (res.error) response.error = res.error
      if (res.error) { if (details && details.onerror) details.onerror(response) }
      else if (details && details.onload) details.onload(response)
      if (details && details.onloadend) details.onloadend(response)
    }, function (err) {
      if (aborted) return
      var response = { readyState: 4, status: 0, statusText: '', responseText: '', response: null, error: String(err) }
      if (details && details.onerror) details.onerror(response)
      if (details && details.onloadend) details.onloadend(response)
    })
    return { abort: function () { aborted = true } }
  }
  if (__allow('GM_registerMenuCommand')) var GM_registerMenuCommand = function (title, fn, options) {
    var id = options && options.id != null ? options.id : 'mir-menu-' + (++__menuSeq)
    __menuItems.push({ id: id, title: String(title) })
    __menuRegistry[__id + '::' + id] = fn
    __syncMenu()
    return id
  }
  if (__allow('GM_unregisterMenuCommand')) var GM_unregisterMenuCommand = function (id) {
    for (var i = __menuItems.length - 1; i >= 0; i -= 1) if (__menuItems[i].id === id) __menuItems.splice(i, 1)
    delete __menuRegistry[__id + '::' + id]
    __syncMenu()
  }
  if (__allow('GM_getResourceText')) var GM_getResourceText = function (name) {
    var text = __resources[String(name)]
    return typeof text === 'string' ? text : null
  }
  if (__allow('GM_getResourceURL')) var GM_getResourceURL = function (name) {
    var text = __resources[String(name)]
    return typeof text === 'string' ? __toDataUrl(text) : null
  }
  if (__allow('GM_notification')) var GM_notification = function (details) {
    var title = typeof details === 'string' ? details : (details && details.title) || '用户脚本'
    var text = typeof details === 'string' ? '' : (details && details.text) || ''
    __bridge.notify(String(title), String(text))
  }
  if (__allow('GM_openInTab')) var GM_openInTab = function (url, options) {
    __bridge.openInTab(String(url), Boolean(options && options.active))
  }
  if (__allow('GM_setClipboard')) var GM_setClipboard = function (text) { __copy(String(text)) }
  var GM_log = function (message) { __bridge.log(__id, String(message)) }

  function __mirRunScript() {
    try {
`

  const tail = `
    } catch (err) {
      console.error('[userscript] ' + __info.script.name + ' 执行失败', err)
    }
  }
  var __mirRunAt = ${runAtJson}
  if (__mirRunAt === 'document-start') {
    __mirRunScript()
  } else if (__mirRunAt === 'document-end') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', __mirRunScript, { once: true })
    else __mirRunScript()
  } else {
    if (document.readyState === 'complete') setTimeout(__mirRunScript, 0)
    else window.addEventListener('load', function () { setTimeout(__mirRunScript, 0) }, { once: true })
  }
})()`

  const requires = script.requireCode.length > 0 ? `${script.requireCode}\n;\n` : ''
  return head + requires + script.code + tail
}

function injectScript(script: UserScriptInjection): void {
  try {
    webFrame.executeJavaScript(buildWrapper(script)).catch((err: unknown) => {
      console.error(`[userscript] ${script.name} 注入失败`, err)
    })
  } catch (err) {
    console.error(`[userscript] ${script.name} 注入异常`, err)
  }
}

function installUserscripts(): void {
  const payload = readPayload()
  if (!payload || payload.scripts.length === 0) {
    // 即使没有脚本也要暴露桥：页面里可能残留上一次注入的菜单回调
    return
  }
  for (const scriptId of Object.keys(payload.values)) {
    valuesByScript[scriptId] = { ...payload.values[scriptId] }
  }
  exposeBridge()
  for (const script of payload.scripts) injectScript(script)
}

installUserscripts()
