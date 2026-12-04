<template>
  <div class="remote-section">
    <!-- 公网 Web 控制台（Cloudflare Quick Tunnel） -->
    <div class="remote-card">
      <div class="remote-header">
        <div class="remote-title-wrap">
          <h3 class="remote-title">手机 Web 控制台（Cloudflare Quick Tunnel）</h3>
          <p class="remote-desc">
            无需自建中转服务器与域名：本机启动轻量 WebSocket 控制台并通过
            <code>cloudflared</code> 映射临时 HTTPS 地址，手机浏览器扫码即可实时控制 <code>mir-harness</code>。
          </p>
        </div>
        <span class="remote-badge" :class="webBadgeClass">{{ webBadgeText }}</span>
      </div>

      <div v-if="web.running" class="remote-connected">
        <div v-if="web.qr" class="qr-wrap" style="margin-bottom: 12px">
          <img :src="web.qr" alt="Web 控制台二维码" class="qr-image" />
          <p class="qr-tip">手机相机或浏览器扫码直达（已内置一次性安全 Token）</p>
        </div>

        <div class="remote-info-grid">
          <div class="remote-info-item">
            <span class="info-label">公网隧道地址</span>
            <code class="info-value">{{ web.publicUrl || '等待 cloudflared 分配…' }}</code>
          </div>
          <div class="remote-info-item">
            <span class="info-label">局域网直连地址</span>
            <code class="info-value">{{ web.localUrl }}</code>
          </div>
          <div class="remote-info-item">
            <span class="info-label">已连接手机端</span>
            <code class="info-value">{{ web.connectedClients }} 台</code>
          </div>
          <div class="remote-info-item">
            <span class="info-label">cloudflared 状态</span>
            <code class="info-value">{{ cloudflaredStatusText }}</code>
          </div>
        </div>

        <p v-if="web.installingCloudflared && web.installProgress" class="qr-status-msg" style="text-align: left; margin-bottom: 10px">
          {{ web.installProgress }}
        </p>

        <p v-if="web.error" class="qr-status-msg is-error" style="text-align: left; margin-bottom: 10px">
          {{ web.error }}
        </p>

        <div class="remote-actions">
          <button
            v-if="!web.cloudflaredInstalled"
            type="button"
            class="btn-primary"
            :disabled="busy || web.installingCloudflared"
            @click="installCloudflared"
          >
            {{ web.installingCloudflared ? '正在安装 cloudflared…' : '一键安装 cloudflared' }}
          </button>
          <button type="button" class="btn-primary" @click="copyWebUrl">
            {{ copiedWeb ? '已复制链接' : '复制带 Token 链接' }}
          </button>
          <button type="button" class="btn-secondary" :disabled="busy" @click="rotateToken">
            重置访问令牌
          </button>
          <button type="button" class="btn-danger" :disabled="busy" @click="stopWeb">
            停止隧道
          </button>
        </div>
      </div>

      <div v-else class="remote-bind-box">
        <p class="qr-status-msg">
          <template v-if="web.installingCloudflared">
            {{ web.installProgress || '正在安装 cloudflared…' }}
          </template>
          <template v-else-if="web.cloudflaredInstalled">
            {{ web.cloudflaredSource === 'mir' ? '已内置托管 cloudflared，可一键开启外网临时隧道。' : '已检测到系统 cloudflared，可一键开启外网临时隧道。' }}
          </template>
          <template v-else>
            未检测到 cloudflared。点击“一键安装 cloudflared”或直接开启控制台（将自动下载到 ~/.mir/bin）。
          </template>
        </p>
        <p v-if="web.error" class="qr-status-msg is-error" style="margin-bottom: 8px">
          {{ web.error }}
        </p>
        <div class="remote-actions">
          <button
            v-if="!web.cloudflaredInstalled"
            type="button"
            class="btn-secondary"
            :disabled="busy || web.installingCloudflared"
            @click="installCloudflared"
          >
            {{ web.installingCloudflared ? '正在安装…' : '一键安装 cloudflared' }}
          </button>
          <button
            type="button"
            class="btn-primary"
            :disabled="busy || web.phase === 'starting' || web.installingCloudflared"
            @click="startWeb"
          >
            {{ web.installingCloudflared ? '正在安装依赖…' : web.phase === 'starting' ? '正在启动…' : '开启 Web 控制台并生成二维码' }}
          </button>
        </div>
      </div>
    </div>

    <div class="remote-card">
      <div class="remote-header">
        <div class="remote-title-wrap">
          <h3 class="remote-title">手机远程控制（QQ 机器人）</h3>
          <p class="remote-desc">
            使用手机 QQ 扫码即可在开放平台自动创建并绑定机器人，默认通过
            <code>mir-harness</code> 与当前工作区对话，支持远程权限审批与指令控制。
          </p>
        </div>
        <span class="remote-badge" :class="badgeClass">{{ badgeText }}</span>
      </div>

      <!-- 已连接状态 -->
      <div v-if="qq.loggedIn" class="remote-connected">
        <div class="remote-info-grid">
          <div class="remote-info-item">
            <span class="info-label">机器人 AppID</span>
            <code class="info-value">{{ qq.appId }}</code>
          </div>
          <div class="remote-info-item">
            <span class="info-label">绑定主人 OpenID</span>
            <code class="info-value">{{ qq.userOpenid || '未返回（将仅响应当前私聊）' }}</code>
          </div>
          <div class="remote-info-item">
            <span class="info-label">当前默认 Agent</span>
            <code class="info-value">{{ qq.activeAgentId || config.defaultAgentId }}</code>
          </div>
          <div class="remote-info-item">
            <span class="info-label">活跃会话</span>
            <code class="info-value">{{ qq.activeSessionId ? qq.activeSessionId.slice(0, 16) : '发消息时自动创建' }}</code>
          </div>
        </div>

        <div class="remote-actions">
          <button type="button" class="btn-danger" :disabled="busy" @click="logout">
            解绑并退出
          </button>
        </div>
      </div>

      <!-- 扫码绑定状态 -->
      <div v-else class="remote-bind-box">
        <div v-if="qq.login.qr" class="qr-wrap">
          <img :src="qq.login.qr" alt="QQ 机器人绑定二维码" class="qr-image" />
          <p class="qr-tip">{{ qq.login.message }}</p>
        </div>
        <div v-else class="qr-placeholder">
          <p class="qr-status-msg" :class="{ 'is-error': qq.login.phase === 'error' }">
            {{ qq.login.message || '尚未绑定 QQ 机器人' }}
          </p>
        </div>

        <div class="remote-actions">
          <button
            type="button"
            class="btn-primary"
            :disabled="busy || qq.login.phase === 'connecting' || qq.login.phase === 'starting'"
            @click="startLogin"
          >
            {{ qq.login.qr ? '刷新二维码' : '扫码创建并绑定 QQ 机器人' }}
          </button>
        </div>
      </div>
    </div>

    <!-- 对话与安全策略 -->
    <div class="remote-card">
      <h3 class="remote-subtitle">会话与安全策略</h3>

      <div class="remote-row">
        <div class="row-info">
          <div class="row-label">默认对话 Agent</div>
          <div class="row-hint">手机发来消息时自动创建/复用的 Agent（默认 mir-harness）</div>
        </div>
        <select
          class="remote-select"
          :value="config.defaultAgentId"
          @change="updateConfig({ defaultAgentId: ($event.target as HTMLSelectElement).value })"
        >
          <option v-for="agent in agentChoices" :key="agent.id" :value="agent.id">
            {{ agent.name }} ({{ agent.id }})
          </option>
        </select>
      </div>

      <div class="remote-row">
        <div class="row-info">
          <div class="row-label">启动 MIR 时默认进入 Mir 助理</div>
          <div class="row-hint">开启后每次启动应用自动打开左侧顶部的 Mir 助理界面</div>
        </div>
        <input
          type="checkbox"
          :checked="config.launchIntoMir"
          @change="updateConfig({ launchIntoMir: ($event.target as HTMLInputElement).checked })"
        />
      </div>

      <div class="remote-row">
        <div class="row-info">
          <div class="row-label">进入 Mir 助理时的默认会话</div>
          <div class="row-hint">选择默认恢复最近一个历史会话，还是每次开启全新会话</div>
        </div>
        <select
          class="remote-select"
          :value="config.sessionStartPolicy"
          @change="updateConfig({ sessionStartPolicy: ($event.target as HTMLSelectElement).value as 'latest' | 'new' })"
        >
          <option value="latest">继续最近一个会话</option>
          <option value="new">每次开启新会话</option>
        </select>
      </div>

      <div class="remote-row">
        <div class="row-info">
          <div class="row-label">仅允许扫码主人控制</div>
          <div class="row-hint">开启后自动拦截非绑定 userOpenid 发来的任何消息</div>
        </div>
        <input
          type="checkbox"
          :checked="config.ownerOnly"
          @change="updateConfig({ ownerOnly: ($event.target as HTMLInputElement).checked })"
        />
      </div>

      <div class="remote-row">
        <div class="row-info">
          <div class="row-label">启动 MIR 时自动重连</div>
          <div class="row-hint">应用启动后自动恢复上次已绑定的 QQ 机器人网关</div>
        </div>
        <input
          type="checkbox"
          :checked="config.autoConnect"
          @change="updateConfig({ autoConnect: ($event.target as HTMLInputElement).checked })"
        />
      </div>
    </div>

    <!-- 指令说明 -->
    <div class="remote-card">
      <h3 class="remote-subtitle">手机端常用指令</h3>
      <ul class="remote-cmds">
        <li><code>直接发文字</code>：发送给当前 <code>mir-harness</code> 会话并实时显示输入状态</li>
        <li><code>/status</code>：查看当前绑定 Agent、工作区路径与待确认权限数</li>
        <li><code>/new</code>：在当前工作区新建一个会话</li>
        <li><code>/stop</code>：立即中止正在运行的轮次</li>
        <li><code>/cd &lt;路径&gt;</code>：切换工作区目录并创建新会话</li>
        <li><code>/agent &lt;id&gt;</code>：切换 Agent（如 <code>mir-harness</code> / <code>pi</code>）</li>
        <li><code>1</code> / <code>2</code> / <code>3</code>（或 <code>y</code> / <code>n</code>）：快速响应权限审批请求</li>
      </ul>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import type { AcpAgentConfig } from '@shared/acp'
import { DEFAULT_ACP_AGENTS } from '@shared/acp'
import {
  DEFAULT_REMOTE_CONFIG,
  type QqBotStatusView,
  type RemoteConfig,
  type WebTunnelStatusView
} from '@shared/remote'

const busy = ref(false)
const copiedWeb = ref(false)
const config = ref<RemoteConfig>({ ...DEFAULT_REMOTE_CONFIG })
const agentChoices = ref<AcpAgentConfig[]>([...DEFAULT_ACP_AGENTS])
const web = ref<WebTunnelStatusView>({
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
})
const qq = ref<QqBotStatusView>({
  loggedIn: false,
  ready: false,
  appId: '',
  userOpenid: '',
  startedAt: '',
  error: '',
  activeSessionId: '',
  activeAgentId: 'mir-harness',
  activeCwd: '',
  login: { phase: 'idle', message: '未连接 QQ 机器人' }
})

let disposeEvent: (() => void) | null = null

const badgeText = computed(() => {
  if (qq.value.loggedIn && qq.value.ready) return '在线'
  if (qq.value.loggedIn) return '连接中'
  if (qq.value.login.phase === 'waiting') return '等待扫码'
  if (qq.value.login.phase === 'error') return '异常'
  return '未连接'
})

const badgeClass = computed(() => {
  if (qq.value.loggedIn && qq.value.ready) return 'is-online'
  if (qq.value.login.phase === 'waiting' || qq.value.loggedIn) return 'is-pending'
  if (qq.value.login.phase === 'error') return 'is-error'
  return 'is-idle'
})

const webBadgeText = computed(() => {
  if (web.value.running && web.value.publicUrl) return '公网在线'
  if (web.value.running) return '局域网在线'
  if (web.value.phase === 'starting') return '启动中'
  if (web.value.phase === 'error') return '异常'
  return '未启动'
})

const webBadgeClass = computed(() => {
  if (web.value.running) return 'is-online'
  if (web.value.phase === 'starting' || web.value.installingCloudflared) return 'is-pending'
  if (web.value.phase === 'error') return 'is-error'
  return 'is-idle'
})

const cloudflaredStatusText = computed(() => {
  if (web.value.installingCloudflared) {
    return web.value.installProgress || '正在安装 cloudflared…'
  }
  if (web.value.cloudflaredInstalled) {
    return web.value.cloudflaredSource === 'mir' ? '已安装（Mir 托管）' : '已安装（系统）'
  }
  return '未安装（支持一键自动安装）'
})

async function loadState(): Promise<void> {
  const [remoteSnap, acpCfg] = await Promise.all([
    window.electronAPI.remoteGetState(),
    window.electronAPI.acpGetConfig()
  ])
  config.value = remoteSnap.config
  qq.value = remoteSnap.qq
  web.value = remoteSnap.web
  if (acpCfg.agents?.length) {
    agentChoices.value = acpCfg.agents.filter((a) => a.enabled !== false)
  }
}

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
  copiedWeb.value = true
  setTimeout(() => {
    copiedWeb.value = false
  }, 1500)
}

async function startLogin(): Promise<void> {
  busy.value = true
  try {
    qq.value = await window.electronAPI.remoteQqLogin()
  } finally {
    busy.value = false
  }
}

async function logout(): Promise<void> {
  busy.value = true
  try {
    qq.value = await window.electronAPI.remoteQqLogout()
  } finally {
    busy.value = false
  }
}

async function updateConfig(patch: Partial<RemoteConfig>): Promise<void> {
  const snap = await window.electronAPI.remoteSetConfig(patch)
  config.value = snap.config
  qq.value = snap.qq
}

onMounted(() => {
  void loadState()
  disposeEvent = window.electronAPI.onRemoteEvent((event) => {
    if (event.type === 'qq-status') qq.value = event.status
    else if (event.type === 'web-status') web.value = event.status
    else if (event.type === 'config-updated') config.value = event.config
  })
})

onUnmounted(() => {
  disposeEvent?.()
  disposeEvent = null
})
</script>

<style scoped>
.remote-section {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.remote-card {
  background: var(--bg-surface, rgba(255, 255, 255, 0.03));
  border: 1px solid var(--border-subtle, rgba(255, 255, 255, 0.08));
  border-radius: 10px;
  padding: 16px 18px;
}

.remote-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 14px;
}

.remote-title {
  margin: 0 0 4px;
  font-size: 14px;
  font-weight: 600;
  color: var(--text-primary);
}

.remote-subtitle {
  margin: 0 0 12px;
  font-size: 13px;
  font-weight: 600;
  color: var(--text-primary);
}

.remote-desc {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-secondary);
}

.remote-badge {
  flex-shrink: 0;
  font-size: 11px;
  font-weight: 500;
  padding: 3px 9px;
  border-radius: 999px;
  border: 1px solid transparent;
}

.remote-badge.is-online {
  color: #10b981;
  background: rgba(16, 185, 129, 0.12);
  border-color: rgba(16, 185, 129, 0.3);
}

.remote-badge.is-pending {
  color: #f59e0b;
  background: rgba(245, 158, 11, 0.12);
  border-color: rgba(245, 158, 11, 0.3);
}

.remote-badge.is-error {
  color: #ef4444;
  background: rgba(239, 68, 68, 0.12);
  border-color: rgba(239, 68, 68, 0.3);
}

.remote-badge.is-idle {
  color: var(--text-secondary);
  background: rgba(128, 128, 128, 0.12);
}

.remote-bind-box {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
  padding: 12px 0 4px;
}

.qr-wrap {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
}

.qr-image {
  width: 196px;
  height: 196px;
  border-radius: 8px;
  background: #fff;
  padding: 8px;
  border: 1px solid var(--border-subtle, rgba(255, 255, 255, 0.12));
}

.qr-tip,
.qr-status-msg {
  margin: 0;
  font-size: 12px;
  color: var(--text-secondary);
  text-align: center;
}

.qr-status-msg.is-error {
  color: #ef4444;
}

.remote-info-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px 14px;
  margin-bottom: 14px;
}

.remote-info-item {
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.info-label {
  font-size: 11px;
  color: var(--text-secondary);
}

.info-value {
  font-size: 12px;
  color: var(--text-primary);
  word-break: break-all;
}

.remote-actions {
  display: flex;
  gap: 8px;
}

.btn-primary,
.btn-secondary,
.btn-danger {
  border: none;
  border-radius: 6px;
  padding: 7px 14px;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
}

.btn-secondary {
  background: transparent;
  color: var(--text-primary);
  border: 1px solid var(--border-subtle, rgba(255, 255, 255, 0.18));
}

.btn-primary {
  background: var(--accent-primary, #0b6da9);
  color: #fff;
}

.btn-primary:disabled,
.btn-danger:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.btn-danger {
  background: rgba(239, 68, 68, 0.14);
  color: #ef4444;
  border: 1px solid rgba(239, 68, 68, 0.35);
}

.remote-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 10px 0;
  border-top: 1px solid var(--border-subtle, rgba(255, 255, 255, 0.06));
}

.remote-row:first-of-type {
  border-top: none;
  padding-top: 2px;
}

.row-label {
  font-size: 13px;
  color: var(--text-primary);
}

.row-hint {
  font-size: 11px;
  color: var(--text-secondary);
  margin-top: 2px;
}

.remote-select {
  min-width: 190px;
  padding: 5px 8px;
  border-radius: 6px;
  border: 1px solid var(--border-subtle, rgba(255, 255, 255, 0.15));
  background: var(--bg-input, transparent);
  color: var(--text-primary);
  font-size: 12px;
}

.remote-cmds {
  margin: 0;
  padding-left: 18px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 12px;
  color: var(--text-secondary);
}

.remote-cmds code {
  color: var(--text-primary);
}
</style>
