/**
 * [Phase2-C] 远程控制页（`connect.remote`）的共享状态 / 动作 / 事件订阅。
 *
 * 为什么抽成 composable 而不是每个通道面板各写一份：
 *   1. `onRemoteEvent` 是**全局单通道**事件流（`remote:event`），旧 `RemoteSettingsSection`
 *      只订阅一次并把 `qq-status` / `feishu-status` / `feishu-oauth-result` / `wechat-status` /
 *      `web-status` / `config-updated` 分发到本地 ref。拆成 4 个面板后如果各订阅一次，
 *      同一个事件会被处理 4 遍，且任一面板被 `v-if` 卸载都会留下难对齐的订阅缺口。
 *      这里只在 `RemoteSettingsPage` 里 `provideRemoteControl()` 一次，子面板 inject 只读消费。
 *   2. 四个通道共享一份 `busy` 与同一份状态快照（与旧组件语义一致：任一动作进行中，
 *      其余动作按钮同时禁用，避免并发启动/停止造成后端状态竞争）。
 *   3. 订阅与清理成对出现在同一处（`onMounted` / `onUnmounted`），便于审计「无监听泄漏」。
 *
 * 清理点（`onUnmounted`）：
 *   - `remoteFeishuOAuthQrCancel()`：取消挂起中的 OAuth 扫码，避免主进程里遗留回调定时器；
 *   - `disposeRemoteEvent()`：解绑 `remote:event` 监听；
 *   - 清空所有「已复制」反馈的 setTimeout，避免组件卸载后仍写已释放的 ref。
 */
import {
  computed,
  inject,
  onMounted,
  onUnmounted,
  provide,
  reactive,
  ref,
  type InjectionKey,
  type Ref
} from 'vue'
import { useI18n } from 'vue-i18n'
import type { AcpAgentConfig } from '@shared/acp'
import { DEFAULT_ACP_AGENTS } from '@shared/acp'
import {
  DEFAULT_REMOTE_CONFIG,
  type FeishuBotStatusView,
  type FeishuDomain,
  type FeishuOAuthQrStartResult,
  type QqBotStatusView,
  type RemoteConfig,
  type RemoteSessionStartPolicy,
  type TelegramBotStatusView,
  type WebTunnelStatusView,
  type WechatClawStatusView
} from '@shared/remote'
import type { StatusPillKind } from '../ui/SettingStatusPill.vue'

export type RemoteChannelKey = 'web' | 'qq' | 'feishu' | 'wechat' | 'telegram'

/** 会话启动策略（与 @shared/remote 的 `RemoteSessionStartPolicy` 等价，供策略卡分段控件使用）。 */
export type RemoteSessionPolicy = RemoteSessionStartPolicy

export const REMOTE_CHANNEL_KEYS: RemoteChannelKey[] = ['web', 'qq', 'feishu', 'wechat', 'telegram']

/** 通道卡片上「主操作」的语义（决定点击后调用哪个动作）。 */
export type RemoteCardAction = 'start' | 'stop' | 'login' | 'logout' | 'scan' | 'configure'

export interface RemoteChannelCardView {
  key: RemoteChannelKey
  icon: string
  name: string
  status: StatusPillKind
  statusLabel: string
  /** 卡片上展示的关键指标（label/value 已 i18n 化） */
  metrics: Array<{ label: string; value: string }>
  action: RemoteCardAction
  actionLabel: string
  actionDisabled: boolean
}

/** 旧组件里的 4 个状态默认值，抽出来避免 4 处重复字面量。 */
function emptyWebStatus(): WebTunnelStatusView {
  return {
    running: false,
    phase: 'idle',
    port: 0,
    localUrl: '',
    publicUrl: '',
    qr: '',
    token: '',
    error: '',
    cloudflaredInstalled: false,
    cloudflaredSource: 'none',
    installingCloudflared: false,
    installProgress: '',
    connectedClients: 0
  }
}

function emptyQqStatus(): QqBotStatusView {
  return {
    loggedIn: false,
    ready: false,
    appId: '',
    userOpenid: '',
    startedAt: '',
    error: '',
    activeSessionId: '',
    activeAgentId: 'mir-harness',
    activeCwd: '',
    login: { phase: 'idle', message: '' }
  }
}

function emptyFeishuStatus(): FeishuBotStatusView {
  return {
    enabled: false,
    configured: false,
    running: false,
    ready: false,
    phase: 'idle',
    domain: 'feishu',
    appId: '',
    hasSecret: false,
    botName: '',
    botOpenId: '',
    allowFrom: [],
    requireMentionInGroup: true,
    startedAt: '',
    error: '',
    message: ''
  }
}

function emptyWechatStatus(): WechatClawStatusView {
  return {
    enabled: false,
    loggedIn: false,
    ready: false,
    phase: 'idle',
    baseUrl: 'https://ilinkai.weixin.qq.com',
    botType: '3',
    accountId: '',
    userId: '',
    allowFrom: [],
    startedAt: '',
    error: '',
    message: '',
    qr: '',
    qrUrl: ''
  }
}

function emptyTelegramStatus(): TelegramBotStatusView {
  return {
    enabled: false,
    configured: false,
    loggedIn: false,
    ready: false,
    phase: 'idle',
    botUsername: '',
    botName: '',
    boundChatId: '',
    boundUserId: '',
    boundUsername: '',
    allowFrom: [],
    ownerOnly: true,
    qrDataUrl: '',
    deepLink: '',
    pairingExpiresAt: 0,
    startedAt: '',
    lastError: '',
    lastMessageAt: 0,
    message: ''
  }
}

function parseAllowFrom(raw: string): string[] {
  return raw
    .split(/[\n,，]+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export function useRemoteControl() {
  const { t } = useI18n()

  /* ── 状态快照（与旧 RemoteSettingsSection 逐字段一致） ───────────────── */

  const config = ref<RemoteConfig>({ ...DEFAULT_REMOTE_CONFIG })
  const web = ref<WebTunnelStatusView>(emptyWebStatus())
  const qq = ref<QqBotStatusView>(emptyQqStatus())
  const feishu = ref<FeishuBotStatusView>(emptyFeishuStatus())
  const wechat = ref<WechatClawStatusView>(emptyWechatStatus())
  const telegram = ref<TelegramBotStatusView>(emptyTelegramStatus())
  const agentChoices = ref<AcpAgentConfig[]>([...DEFAULT_ACP_AGENTS])

  /** 首次 `remoteGetState()` 已返回（页面据此自动选中第一个在线通道）。 */
  const loaded = ref(false)
  /** 首次 `remoteGetState()` / `acpGetConfig()` 失败的原始错误信息（页面顶部可见提示 + 重试）。 */
  const loadError = ref('')
  /** `remoteSetConfig` 失败的原始错误信息（页面顶部可见提示）。 */
  const configError = ref('')
  /** 任一通道动作进行中（旧组件语义：全局互斥）。 */
  const busy = ref(false)

  /* ── 交互态 ──────────────────────────────────────────────────────────── */

  const copiedWeb = ref(false)
  const feishuWizardOpen = ref(false)
  const feishuPermsCopied = ref(false)
  const feishuRedirectCopied = ref(false)
  const feishuOAuthLoading = ref(false)
  const feishuOAuthQr = ref<FeishuOAuthQrStartResult | null>(null)
  const feishuOAuthSuccessMsg = ref('')
  const feishuLocalError = ref('')
  const wechatManualOpen = ref(false)
  const wechatFormError = ref('')
  const telegramFormError = ref('')
  const telegramLinkCopied = ref(false)
  const telegramCmdCopied = ref(false)

  const feishuForm = reactive<{
    domain: FeishuDomain
    appId: string
    appSecret: string
    allowFromText: string
    requireMentionInGroup: boolean
  }>({
    domain: 'feishu',
    appId: '',
    appSecret: '',
    allowFromText: '',
    requireMentionInGroup: true
  })

  const wechatForm = reactive({
    token: '',
    baseUrl: 'https://ilinkai.weixin.qq.com',
    botType: '3',
    allowFromText: ''
  })

  const telegramForm = reactive({
    token: '',
    allowFromText: '',
    ownerOnly: true
  })

  /* ── 定时器（已复制反馈）与事件订阅句柄 ──────────────────────────────── */

  /**
   * 每个「已复制」flag 单独一个 timer：同一按钮连点时先取消上一个 timer 再重设，
   * 否则先排的 timer 会提前把 flag 置回 false（「已复制」闪现即消失）。
   */
  const flashTimers = new Map<Ref<boolean>, ReturnType<typeof setTimeout>>()
  let disposeRemoteEvent: (() => void) | null = null

  function flash(flag: Ref<boolean>, ms = 1600): void {
    const pending = flashTimers.get(flag)
    if (pending) clearTimeout(pending)
    flag.value = true
    const timer = setTimeout(() => {
      flag.value = false
      flashTimers.delete(flag)
    }, ms)
    flashTimers.set(flag, timer)
  }

  /* ── 表单同步 ────────────────────────────────────────────────────────── */

  function syncFeishuForm(status: FeishuBotStatusView): void {
    feishuForm.domain = status.domain
    feishuForm.appId = status.appId
    feishuForm.allowFromText = status.allowFrom.join(', ')
    feishuForm.requireMentionInGroup = status.requireMentionInGroup
  }

  function syncWechatForm(status: WechatClawStatusView): void {
    wechatForm.baseUrl = status.baseUrl || 'https://ilinkai.weixin.qq.com'
    wechatForm.botType = status.botType || '3'
    wechatForm.allowFromText = status.allowFrom.join(', ')
  }

  function syncTelegramForm(status: TelegramBotStatusView): void {
    telegramForm.allowFromText = status.allowFrom.join(', ')
    telegramForm.ownerOnly = status.ownerOnly
  }

  function applySnapshot(snap: {
    config: RemoteConfig
    qq: QqBotStatusView
    feishu: FeishuBotStatusView
    wechat: WechatClawStatusView
    telegram: TelegramBotStatusView
    web: WebTunnelStatusView
  }): void {
    config.value = snap.config
    qq.value = snap.qq
    feishu.value = snap.feishu
    wechat.value = snap.wechat
    telegram.value = snap.telegram
    web.value = snap.web
  }

  /* ── 状态 → 状态灯（SettingStatusPill） ──────────────────────────────── */

  const webState = computed<{ status: StatusPillKind; label: string }>(() => {
    if (web.value.running && web.value.publicUrl) {
      return { status: 'online', label: t('settingsV2.remote.webBadgePublic') }
    }
    if (web.value.running) {
      return { status: 'online', label: t('settingsV2.remote.webBadgeLocal') }
    }
    if (web.value.phase === 'starting' || web.value.installingCloudflared) {
      return { status: 'connecting', label: t('settingsV2.remote.webBadgeStarting') }
    }
    if (web.value.phase === 'error') {
      return { status: 'error', label: t('remote.statusError') }
    }
    return { status: 'idle', label: t('settingsV2.remote.webBadgeIdle') }
  })

  const qqState = computed<{ status: StatusPillKind; label: string }>(() => {
    if (qq.value.loggedIn && qq.value.ready) return { status: 'online', label: t('remote.statusOnline') }
    if (qq.value.loggedIn) return { status: 'connecting', label: t('remote.statusConnecting') }
    if (qq.value.login.phase === 'waiting') {
      return { status: 'warning', label: t('remote.statusWaitingScan') }
    }
    if (qq.value.login.phase === 'error') return { status: 'error', label: t('remote.statusError') }
    return { status: 'idle', label: t('remote.statusIdle') }
  })

  const feishuState = computed<{ status: StatusPillKind; label: string }>(() => {
    if (feishu.value.ready) return { status: 'online', label: t('remote.statusOnline') }
    if (feishu.value.phase === 'connecting') {
      return { status: 'connecting', label: t('remote.statusConnecting') }
    }
    if (feishu.value.phase === 'reconnecting') {
      return { status: 'warning', label: t('remote.statusReconnecting') }
    }
    if (feishu.value.phase === 'error') return { status: 'error', label: t('remote.statusError') }
    if (feishu.value.configured && !feishu.value.enabled) {
      return { status: 'idle', label: t('remote.statusPaused') }
    }
    return { status: 'idle', label: t('remote.statusIdle') }
  })

  const wechatState = computed<{ status: StatusPillKind; label: string }>(() => {
    if (wechat.value.ready) return { status: 'online', label: t('remote.statusOnline') }
    if (wechat.value.phase === 'qr_waiting' || wechat.value.phase === 'qr_loading') {
      return { status: 'warning', label: t('remote.statusWaitingScan') }
    }
    if (wechat.value.phase === 'qr_scanned') {
      return { status: 'warning', label: t('remote.statusScanned') }
    }
    if (wechat.value.phase === 'connecting') {
      return { status: 'connecting', label: t('remote.statusConnecting') }
    }
    if (wechat.value.phase === 'error') return { status: 'error', label: t('remote.statusError') }
    if (wechat.value.loggedIn && !wechat.value.enabled) {
      return { status: 'idle', label: t('remote.statusPaused') }
    }
    return { status: 'idle', label: t('remote.statusIdle') }
  })

  const telegramState = computed<{ status: StatusPillKind; label: string }>(() => {
    if (telegram.value.ready) return { status: 'online', label: t('remote.statusOnline') }
    if (telegram.value.phase === 'qr_waiting' || telegram.value.phase === 'qr_loading') {
      return { status: 'warning', label: t('remote.statusWaitingScan') }
    }
    if (telegram.value.phase === 'connecting') {
      return { status: 'connecting', label: t('remote.statusConnecting') }
    }
    if (telegram.value.phase === 'reconnecting') {
      return { status: 'warning', label: t('remote.statusReconnecting') }
    }
    if (telegram.value.phase === 'error') return { status: 'error', label: t('remote.statusError') }
    if (telegram.value.loggedIn && !telegram.value.enabled) {
      return { status: 'idle', label: t('remote.statusPaused') }
    }
    return { status: 'idle', label: t('remote.statusIdle') }
  })

  const cloudflaredStatusText = computed(() => {
    if (web.value.installingCloudflared) {
      return web.value.installProgress || t('settingsV2.remote.webInstalling')
    }
    if (web.value.cloudflaredInstalled) {
      return web.value.cloudflaredSource === 'mir'
        ? t('settingsV2.remote.webCloudflaredMir')
        : t('settingsV2.remote.webCloudflaredSystem')
    }
    return t('settingsV2.remote.webCloudflaredNone')
  })

  /* ── 动作：Web 隧道 ──────────────────────────────────────────────────── */

  async function startWeb(): Promise<void> {
    busy.value = true
    try {
      web.value = await window.electronAPI.remoteWebStart()
    } finally {
      busy.value = false
    }
  }

  async function stopWeb(): Promise<void> {
    busy.value = true
    try {
      web.value = await window.electronAPI.remoteWebStop()
    } finally {
      busy.value = false
    }
  }

  async function rotateToken(): Promise<void> {
    busy.value = true
    try {
      web.value = await window.electronAPI.remoteWebRotateToken()
    } finally {
      busy.value = false
    }
  }

  async function installCloudflared(): Promise<void> {
    busy.value = true
    try {
      web.value = await window.electronAPI.remoteInstallCloudflared()
    } finally {
      busy.value = false
    }
  }

  async function copyWebUrl(): Promise<void> {
    const base = web.value.publicUrl || web.value.localUrl
    if (!base) return
    await navigator.clipboard.writeText(`${base}/?token=${encodeURIComponent(web.value.token)}`)
    flash(copiedWeb, 1500)
  }

  /* ── 动作：QQ ────────────────────────────────────────────────────────── */

  async function startQqLogin(): Promise<void> {
    busy.value = true
    try {
      qq.value = await window.electronAPI.remoteQqLogin()
    } finally {
      busy.value = false
    }
  }

  async function logoutQq(): Promise<void> {
    busy.value = true
    try {
      qq.value = await window.electronAPI.remoteQqLogout()
    } finally {
      busy.value = false
    }
  }

  /* ── 动作：飞书 ──────────────────────────────────────────────────────── */

  async function saveFeishu(): Promise<void> {
    busy.value = true
    feishuLocalError.value = ''
    try {
      feishu.value = await window.electronAPI.remoteFeishuSave({
        enabled: true,
        domain: feishuForm.domain,
        appId: feishuForm.appId.trim(),
        appSecret: feishuForm.appSecret.trim(),
        allowFrom: parseAllowFrom(feishuForm.allowFromText),
        requireMentionInGroup: feishuForm.requireMentionInGroup
      })
      feishuForm.appSecret = ''
    } catch (err) {
      feishuLocalError.value = errorMessage(err)
    } finally {
      busy.value = false
    }
  }

  async function startFeishu(): Promise<void> {
    busy.value = true
    feishuLocalError.value = ''
    try {
      feishu.value = await window.electronAPI.remoteFeishuStart()
    } catch (err) {
      feishuLocalError.value = errorMessage(err)
    } finally {
      busy.value = false
    }
  }

  async function stopFeishu(): Promise<void> {
    busy.value = true
    feishuLocalError.value = ''
    try {
      feishu.value = await window.electronAPI.remoteFeishuStop()
    } finally {
      busy.value = false
    }
  }

  async function clearFeishu(): Promise<void> {
    busy.value = true
    feishuLocalError.value = ''
    feishuOAuthSuccessMsg.value = ''
    try {
      await cancelFeishuOAuthQr()
      feishu.value = await window.electronAPI.remoteFeishuClear()
      feishuForm.appSecret = ''
      syncFeishuForm(feishu.value)
    } finally {
      busy.value = false
    }
  }

  const FEISHU_MIN_PERMISSIONS_JSON = JSON.stringify(
    {
      scopes: {
        tenant: [
          'im:message',
          'im:message:send_as_bot',
          'im:message.p2p_msg:readonly',
          'im:message.group_at_msg:readonly',
          'im:chat:readonly',
          'contact:user.base:readonly'
        ],
        user: []
      }
    },
    null,
    2
  )

  function openFeishuConsole(): void {
    const url =
      feishuForm.domain === 'lark'
        ? 'https://open.larksuite.com/app'
        : 'https://open.feishu.cn/app'
    void window.electronAPI.openExternal(url)
  }

  async function copyFeishuPermissions(): Promise<void> {
    await navigator.clipboard.writeText(FEISHU_MIN_PERMISSIONS_JSON)
    flash(feishuPermsCopied, 1800)
  }

  async function copyFeishuRedirectUri(): Promise<void> {
    if (!feishuOAuthQr.value) return
    await navigator.clipboard.writeText(feishuOAuthQr.value.redirectUri)
    flash(feishuRedirectCopied, 1800)
  }

  async function startFeishuOAuthQr(): Promise<void> {
    feishuLocalError.value = ''
    feishuOAuthSuccessMsg.value = ''
    const appId = feishuForm.appId.trim()
    const appSecret = feishuForm.appSecret.trim()
    if ((!appId || (!appSecret && !feishu.value.hasSecret)) && !feishu.value.configured) {
      feishuLocalError.value = t('remote.feishuOAuthNeedCreds')
      return
    }
    feishuOAuthLoading.value = true
    try {
      feishuOAuthQr.value = await window.electronAPI.remoteFeishuOAuthQrStart({
        domain: feishuForm.domain,
        appId: appId || undefined,
        appSecret: appSecret || undefined
      })
    } catch (err) {
      feishuLocalError.value = errorMessage(err)
    } finally {
      feishuOAuthLoading.value = false
    }
  }

  async function cancelFeishuOAuthQr(): Promise<void> {
    feishuOAuthQr.value = null
    await window.electronAPI.remoteFeishuOAuthQrCancel().catch(() => {})
  }

  function appendFeishuAllowFrom(openId: string): void {
    const list = parseAllowFrom(feishuForm.allowFromText)
    if (!list.includes(openId)) {
      list.push(openId)
      feishuForm.allowFromText = list.join(', ')
    }
  }

  /* ── 动作：微信 Claw ─────────────────────────────────────────────────── */

  async function startWechatQr(): Promise<void> {
    busy.value = true
    wechatFormError.value = ''
    try {
      wechat.value = await window.electronAPI.remoteWechatQrLogin({
        baseUrl: wechatForm.baseUrl.trim() || undefined,
        botType: wechatForm.botType.trim() || undefined
      })
    } finally {
      busy.value = false
    }
  }

  async function saveWechatManual(): Promise<void> {
    busy.value = true
    wechatFormError.value = ''
    try {
      wechat.value = await window.electronAPI.remoteWechatSave({
        token: wechatForm.token.trim(),
        baseUrl: wechatForm.baseUrl.trim() || undefined,
        botType: wechatForm.botType.trim() || undefined,
        allowFrom: parseAllowFrom(wechatForm.allowFromText)
      })
      wechatForm.token = ''
      wechatManualOpen.value = false
    } catch (err) {
      wechatFormError.value = errorMessage(err)
    } finally {
      busy.value = false
    }
  }

  async function startWechat(): Promise<void> {
    busy.value = true
    wechatFormError.value = ''
    try {
      wechat.value = await window.electronAPI.remoteWechatStart()
    } catch (err) {
      wechatFormError.value = errorMessage(err)
    } finally {
      busy.value = false
    }
  }

  async function stopWechat(): Promise<void> {
    busy.value = true
    try {
      wechat.value = await window.electronAPI.remoteWechatStop()
    } finally {
      busy.value = false
    }
  }

  async function logoutWechat(): Promise<void> {
    busy.value = true
    wechatFormError.value = ''
    try {
      wechat.value = await window.electronAPI.remoteWechatLogout()
      wechatForm.token = ''
      syncWechatForm(wechat.value)
    } finally {
      busy.value = false
    }
  }

  /* ── 动作：Telegram ──────────────────────────────────────────────────── */

  async function startTelegramQr(): Promise<void> {
    busy.value = true
    telegramFormError.value = ''
    try {
      const token = telegramForm.token.trim()
      telegram.value = await window.electronAPI.remoteTelegramQrPair(token || undefined)
    } catch (err) {
      telegramFormError.value = errorMessage(err)
    } finally {
      busy.value = false
    }
  }

  async function saveTelegramConfig(): Promise<void> {
    busy.value = true
    telegramFormError.value = ''
    try {
      const token = telegramForm.token.trim()
      telegram.value = await window.electronAPI.remoteTelegramSave({
        token: token || undefined,
        allowFrom: parseAllowFrom(telegramForm.allowFromText),
        ownerOnly: telegramForm.ownerOnly
      })
      telegramForm.token = ''
      syncTelegramForm(telegram.value)
    } catch (err) {
      telegramFormError.value = errorMessage(err)
    } finally {
      busy.value = false
    }
  }

  async function startTelegram(): Promise<void> {
    busy.value = true
    telegramFormError.value = ''
    try {
      telegram.value = await window.electronAPI.remoteTelegramStart()
    } catch (err) {
      telegramFormError.value = errorMessage(err)
    } finally {
      busy.value = false
    }
  }

  async function stopTelegram(): Promise<void> {
    busy.value = true
    telegramFormError.value = ''
    try {
      telegram.value = await window.electronAPI.remoteTelegramStop()
    } finally {
      busy.value = false
    }
  }

  async function logoutTelegram(): Promise<void> {
    busy.value = true
    telegramFormError.value = ''
    try {
      telegram.value = await window.electronAPI.remoteTelegramLogout()
      telegramForm.token = ''
      syncTelegramForm(telegram.value)
    } finally {
      busy.value = false
    }
  }

  async function copyTelegramLink(): Promise<void> {
    if (!telegram.value.deepLink) return
    await navigator.clipboard.writeText(telegram.value.deepLink)
    flash(telegramLinkCopied, 1600)
  }

  function openTelegramDeepLink(): void {
    if (!telegram.value.deepLink) return
    void window.electronAPI.openExternal(telegram.value.deepLink)
  }

  function openBotFather(): void {
    void window.electronAPI.openExternal('https://t.me/BotFather')
  }

  async function copyNewBotCommand(): Promise<void> {
    await navigator.clipboard.writeText('/newbot')
    flash(telegramCmdCopied, 1600)
  }

  function openProxySettings(): void {
    window.dispatchEvent(new CustomEvent('mir-settings-section', { detail: 'system' }))
  }

  /* ── 动作：策略 ──────────────────────────────────────────────────────── */

  function openStartupPageSettings(): void {
    // 启动页设置已迁移到「常规与启动」页（GeneralPage），不能再落到外观页。
    window.dispatchEvent(new CustomEvent('mir-settings-section', { detail: 'general' }))
  }

  async function updateConfig(patch: Partial<RemoteConfig>): Promise<void> {
    try {
      applySnapshot(await window.electronAPI.remoteSetConfig(patch))
      configError.value = ''
    } catch (err) {
      // 主进程写盘/校验失败：保留旧快照，把原始错误交给页面顶部提示，避免 unhandled rejection
      configError.value = errorMessage(err)
    }
  }

  /* ── 通道卡片视图（状态矩阵） ────────────────────────────────────────── */

  const webOnline = computed(() => web.value.running)
  const qqOnline = computed(() => qq.value.loggedIn && qq.value.ready)
  const feishuOnline = computed(() => feishu.value.ready)
  const wechatOnline = computed(() => wechat.value.ready)
  const telegramOnline = computed(() => telegram.value.ready)

  function cardActionLabel(action: RemoteCardAction): string {
    switch (action) {
      case 'stop':
        return t('settingsV2.remote.cardActionStop')
      case 'login':
        return t('settingsV2.remote.cardActionLogin')
      case 'logout':
        return t('settingsV2.remote.cardActionLogout')
      case 'scan':
        return t('settingsV2.remote.cardActionScan')
      case 'configure':
        return t('settingsV2.remote.cardActionConfigure')
      default:
        return t('settingsV2.remote.cardActionStart')
    }
  }

  async function runCardAction(action: RemoteCardAction, key: RemoteChannelKey): Promise<void> {
    if (action === 'configure') return
    if (key === 'web') {
      if (action === 'start') await startWeb()
      else await stopWeb()
      return
    }
    if (key === 'qq') {
      if (action === 'logout') await logoutQq()
      else await startQqLogin()
      return
    }
    if (key === 'feishu') {
      if (action === 'start') await startFeishu()
      else await stopFeishu()
      return
    }
    if (key === 'telegram') {
      if (action === 'stop') await stopTelegram()
      else if (action === 'start') await startTelegram()
      else if (action === 'scan' && (telegramForm.token.trim() || telegram.value.configured)) {
        await startTelegramQr()
      }
      return
    }
    if (action === 'stop') await stopWechat()
    else if (action === 'start') await startWechat()
    else await startWechatQr()
  }

  const channelCards = computed<RemoteChannelCardView[]>(() => {
    const onlineCount = (on: boolean): string => String(on ? 1 : 0)

    const webAction: RemoteCardAction = web.value.running ? 'stop' : 'start'
    const qqAction: RemoteCardAction = qq.value.loggedIn ? 'logout' : 'login'
    const feishuAction: RemoteCardAction = feishu.value.running
      ? 'stop'
      : feishu.value.configured
        ? 'start'
        : 'configure'
    const wechatAction: RemoteCardAction =
      wechat.value.ready || wechat.value.phase === 'connecting'
        ? 'stop'
        : wechat.value.loggedIn
          ? 'start'
          : 'scan'
    const telegramAction: RemoteCardAction =
      telegram.value.ready || telegram.value.phase === 'connecting'
        ? 'stop'
        : telegram.value.loggedIn
          ? 'start'
          : telegram.value.configured
            ? 'scan'
            : 'configure'

    const cards: RemoteChannelCardView[] = [
      {
        key: 'web',
        icon: 'globe',
        name: t('remote.webTitle'),
        status: webState.value.status,
        statusLabel: webState.value.label,
        metrics: [
          {
            label: t('settingsV2.remote.metricPublicUrl'),
            value: web.value.publicUrl || web.value.localUrl || '—'
          },
          {
            label: t('settingsV2.remote.metricClients'),
            value: t('settingsV2.remote.webClientsValue', { count: web.value.connectedClients })
          }
        ],
        action: webAction,
        actionLabel: cardActionLabel(webAction),
        actionDisabled:
          busy.value || web.value.phase === 'starting' || web.value.installingCloudflared
      },
      {
        key: 'qq',
        icon: 'send',
        name: t('remote.qqTitle'),
        status: qqState.value.status,
        statusLabel: qqState.value.label,
        metrics: [
          { label: t('settingsV2.remote.metricAccount'), value: qq.value.appId || '—' },
          { label: t('settingsV2.remote.metricOnline'), value: onlineCount(qqOnline.value) }
        ],
        action: qqAction,
        actionLabel: cardActionLabel(qqAction),
        actionDisabled: busy.value
      },
      {
        key: 'feishu',
        icon: 'layers',
        name: t('remote.feishuTitle'),
        status: feishuState.value.status,
        statusLabel: feishuState.value.label,
        metrics: [
          { label: t('remote.feishuAppId'), value: feishu.value.appId || '—' },
          { label: t('settingsV2.remote.metricOnline'), value: onlineCount(feishuOnline.value) }
        ],
        action: feishuAction,
        actionLabel: cardActionLabel(feishuAction),
        actionDisabled: busy.value
      },
      {
        key: 'wechat',
        icon: 'zap',
        name: t('remote.wechatTitle'),
        status: wechatState.value.status,
        statusLabel: wechatState.value.label,
        metrics: [
          {
            label: t('settingsV2.remote.metricAccount'),
            value: wechat.value.accountId || t('settingsV2.remote.wechatAccountAuthorized')
          },
          { label: t('settingsV2.remote.metricOnline'), value: onlineCount(wechatOnline.value) }
        ],
        action: wechatAction,
        actionLabel: cardActionLabel(wechatAction),
        actionDisabled: busy.value || wechat.value.phase === 'qr_loading'
      },
      {
        key: 'telegram',
        icon: 'send',
        name: t('remote.telegramTitle'),
        status: telegramState.value.status,
        statusLabel: telegramState.value.label,
        metrics: [
          {
            label: t('settingsV2.remote.metricAccount'),
            value: telegram.value.botUsername ? `@${telegram.value.botUsername}` : '—'
          },
          { label: t('settingsV2.remote.metricOnline'), value: onlineCount(telegramOnline.value) }
        ],
        action: telegramAction,
        actionLabel: cardActionLabel(telegramAction),
        actionDisabled: busy.value || telegram.value.phase === 'qr_loading'
      }
    ]
    return cards
  })

  function firstOnlineChannel(): RemoteChannelKey | null {
    if (webOnline.value) return 'web'
    if (qqOnline.value) return 'qq'
    if (feishuOnline.value) return 'feishu'
    if (wechatOnline.value) return 'wechat'
    if (telegramOnline.value) return 'telegram'
    return null
  }

  /* ── 加载与事件订阅 ──────────────────────────────────────────────────── */

  async function loadState(): Promise<void> {
    try {
      const [remoteSnap, acpCfg] = await Promise.all([
        window.electronAPI.remoteGetState(),
        window.electronAPI.acpGetConfig()
      ])
      applySnapshot(remoteSnap)
      syncFeishuForm(remoteSnap.feishu)
      syncWechatForm(remoteSnap.wechat)
      syncTelegramForm(remoteSnap.telegram)
      if (acpCfg.agents?.length) {
        agentChoices.value = acpCfg.agents.filter((a) => a.enabled !== false)
      }
      loaded.value = true
      loadError.value = ''
    } catch (err) {
      // IPC 失败时不要让 Promise 悬空：记下错误，页面顶部渲染提示 + 「重试」按钮
      loadError.value = errorMessage(err)
    }
  }

  function retryLoad(): void {
    loadError.value = ''
    void loadState()
  }

  onMounted(() => {
    void loadState()
    disposeRemoteEvent = window.electronAPI.onRemoteEvent((event) => {
      if (event.type === 'qq-status') {
        qq.value = event.status
      } else if (event.type === 'feishu-status') {
        feishu.value = event.status
      } else if (event.type === 'feishu-oauth-result') {
        feishuOAuthQr.value = null
        if (event.result.ok && event.result.openId) {
          appendFeishuAllowFrom(event.result.openId)
          feishuLocalError.value = ''
          feishuOAuthSuccessMsg.value = t('remote.feishuOAuthSuccess', { id: event.result.openId })
        } else if (event.result.error) {
          feishuLocalError.value = event.result.error
        }
      } else if (event.type === 'wechat-status') {
        wechat.value = event.status
      } else if (event.type === 'telegram-status') {
        telegram.value = event.status
      } else if (event.type === 'web-status') {
        web.value = event.status
      } else if (event.type === 'config-updated') {
        config.value = event.config
      }
    })
  })

  onUnmounted(() => {
    // 取消挂起中的飞书 OAuth 扫码（主进程侧会停止轮询/回调等待）
    void window.electronAPI.remoteFeishuOAuthQrCancel().catch(() => {})
    disposeRemoteEvent?.()
    disposeRemoteEvent = null
    for (const timer of flashTimers.values()) clearTimeout(timer)
    flashTimers.clear()
  })

  return {
    // 状态
    config,
    web,
    qq,
    feishu,
    wechat,
    telegram,
    agentChoices,
    loaded,
    busy,
    loadError,
    configError,
    // 交互态
    copiedWeb,
    feishuWizardOpen,
    feishuPermsCopied,
    feishuRedirectCopied,
    feishuOAuthLoading,
    feishuOAuthQr,
    feishuOAuthSuccessMsg,
    feishuLocalError,
    wechatManualOpen,
    wechatFormError,
    telegramFormError,
    telegramLinkCopied,
    telegramCmdCopied,
    feishuForm,
    wechatForm,
    telegramForm,
    // 派生状态
    webState,
    qqState,
    feishuState,
    wechatState,
    telegramState,
    cloudflaredStatusText,
    channelCards,
    firstOnlineChannel,
    // 动作
    runCardAction,
    retryLoad,
    startWeb,
    stopWeb,
    rotateToken,
    installCloudflared,
    copyWebUrl,
    startQqLogin,
    logoutQq,
    saveFeishu,
    startFeishu,
    stopFeishu,
    clearFeishu,
    openFeishuConsole,
    copyFeishuPermissions,
    copyFeishuRedirectUri,
    startFeishuOAuthQr,
    cancelFeishuOAuthQr,
    startWechatQr,
    saveWechatManual,
    startWechat,
    stopWechat,
    logoutWechat,
    startTelegramQr,
    saveTelegramConfig,
    startTelegram,
    stopTelegram,
    logoutTelegram,
    copyTelegramLink,
    openTelegramDeepLink,
    openBotFather,
    copyNewBotCommand,
    openProxySettings,
    openStartupPageSettings,
    updateConfig
  }
}

export type RemoteControl = ReturnType<typeof useRemoteControl>

const REMOTE_CONTROL_KEY: InjectionKey<RemoteControl> = Symbol('mir.settings.remote.control')

/**
 * 在页面根组件调用一次：创建状态、挂上 `onRemoteEvent` 订阅（onMounted 订阅 /
 * onUnmounted 解绑），并把句柄 provide 给 4 个通道面板 + 策略卡 + 指令卡。
 */
export function provideRemoteControl(): RemoteControl {
  const control = useRemoteControl()
  provide(REMOTE_CONTROL_KEY, control)
  return control
}

/** 子面板只读消费（不新建订阅，不重复拉取状态）。 */
export function injectRemoteControl(): RemoteControl {
  const control = inject(REMOTE_CONTROL_KEY)
  if (!control) {
    throw new Error(
      '[settings/remote] injectRemoteControl() 必须在 RemoteSettingsPage 内使用（由它 provideRemoteControl()）'
    )
  }
  return control
}

/** 供页面按 registry id 反查通道（搜索跳转时自动切到对应面板）。 */
export function channelFromSettingId(id: string | null | undefined): RemoteChannelKey | null {
  if (!id || !id.startsWith('connect.remote.')) return null
  const rest = id.slice('connect.remote.'.length)
  const head = rest.split('.')[0]
  return (REMOTE_CHANNEL_KEYS as string[]).includes(head) ? (head as RemoteChannelKey) : null
}
