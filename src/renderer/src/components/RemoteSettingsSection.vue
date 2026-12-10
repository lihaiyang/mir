<!--
  ⚠️ DEPRECATED（Phase 2 工作流 C）：
  本组件现在是 `connect.remote` 的**回退实现**，仅在 `mir.settings.phase2.remote === '0'`
  （见 src/renderer/src/settings/phase2.ts）时由 modules/legacy.ts 渲染。
  默认路径已切到新页面：src/renderer/src/components/settings/remote/RemoteSettingsPage.vue
  （4 通道状态矩阵 + 分通道面板 + 折叠策略/指令卡，全部 i18n 化）。
  请勿在此文件继续加功能或改行为；新功能一律改到 remote/ 下的新组件。
-->
<template>
  <div class="remote-section">
    <!-- 公网 Web 控制台（Cloudflare Quick Tunnel） -->
    <div class="remote-card">
      <div class="remote-header">
        <div class="remote-title-wrap">
          <h3 class="remote-title">{{ t('remote.webTitle') }}</h3>
          <p class="remote-desc">{{ t('remote.webDesc') }}</p>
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

    <!-- QQ 机器人 -->
    <div class="remote-card">
      <div class="remote-header">
        <div class="remote-title-wrap">
          <h3 class="remote-title">{{ t('remote.qqTitle') }}</h3>
          <p class="remote-desc">{{ t('remote.qqDesc') }}</p>
        </div>
        <span class="remote-badge" :class="qqBadgeClass">{{ qqBadgeText }}</span>
      </div>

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
          <button type="button" class="btn-danger" :disabled="busy" @click="logoutQq">
            解绑并退出
          </button>
        </div>
      </div>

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
            @click="startQqLogin"
          >
            {{ qq.login.qr ? '刷新二维码' : '扫码创建并绑定 QQ 机器人' }}
          </button>
        </div>
      </div>
    </div>

    <!-- 飞书 / Lark 机器人 -->
    <div class="remote-card">
      <div class="remote-header">
        <div class="remote-title-wrap">
          <h3 class="remote-title">{{ t('remote.feishuTitle') }}</h3>
          <p class="remote-desc">{{ t('remote.feishuDesc') }}</p>
        </div>
        <div class="feishu-header-right">
          <button
            type="button"
            class="btn-secondary btn-compact"
            @click="feishuWizardOpen = !feishuWizardOpen"
          >
            {{ feishuWizardOpen ? t('remote.feishuWizardHide') : t('remote.feishuWizardToggle') }}
          </button>
          <span class="remote-badge" :class="feishuBadgeClass">{{ feishuBadgeText }}</span>
        </div>
      </div>

      <div v-if="feishuWizardOpen" class="feishu-wizard-box">
        <div class="feishu-wizard-actions">
          <button type="button" class="btn-secondary btn-compact" @click="openFeishuConsole">
            {{ t('remote.feishuWizardOpenConsole') }}
          </button>
          <button type="button" class="btn-secondary btn-compact" @click="copyFeishuPermissions">
            {{ feishuPermsCopied ? t('remote.feishuWizardCopied') : t('remote.feishuWizardCopyPerms') }}
          </button>
        </div>
        <ol class="feishu-wizard-steps">
          <li>{{ t('remote.feishuWizardStep1') }}</li>
          <li>{{ t('remote.feishuWizardStep2') }}</li>
          <li>{{ t('remote.feishuWizardStep3') }}</li>
        </ol>
      </div>

      <div class="channel-form">
        <div class="channel-grid">
          <label class="channel-field">
            <span class="info-label">{{ t('remote.feishuDomain') }}</span>
            <select v-model="feishuForm.domain" class="channel-input">
              <option value="feishu">{{ t('remote.feishuDomainFeishu') }}</option>
              <option value="lark">{{ t('remote.feishuDomainLark') }}</option>
            </select>
          </label>
          <label class="channel-field">
            <span class="info-label">{{ t('remote.feishuAppId') }}</span>
            <input
              v-model="feishuForm.appId"
              type="text"
              class="channel-input"
              placeholder="cli_xxxxxxxxxxxxxxxx"
              autocomplete="off"
            />
          </label>
          <div class="channel-field">
            <span class="info-label">{{ t('remote.feishuAppSecret') }}</span>
            <SettingSecretInput
              v-model="feishuForm.appSecret"
              :placeholder="feishu.hasSecret ? t('remote.feishuAppSecretKeep') : 'App Secret'"
            />
          </div>
          <div class="channel-field">
            <span class="info-label">{{ t('remote.feishuAllowFrom') }}</span>
            <div class="feishu-allow-row">
              <input
                v-model="feishuForm.allowFromText"
                type="text"
                class="channel-input"
                placeholder="ou_xxx, oc_xxx"
                autocomplete="off"
              />
              <button
                type="button"
                class="btn-secondary btn-compact feishu-scan-btn"
                :disabled="busy || feishuOAuthLoading"
                @click="startFeishuOAuthQr"
              >
                {{ t('remote.feishuScanOpenId') }}
              </button>
            </div>
          </div>
        </div>

        <div v-if="feishuOAuthQr" class="feishu-oauth-box">
          <img :src="feishuOAuthQr.qr" alt="Feishu OAuth QR" class="feishu-oauth-qr" />
          <div class="feishu-oauth-info">
            <div class="feishu-oauth-title">{{ t('remote.feishuOAuthTitle') }}</div>
            <p class="feishu-oauth-tip">{{ t('remote.feishuOAuthRedirectTip') }}</p>
            <div class="feishu-oauth-redirect-row">
              <code class="feishu-oauth-code">{{ feishuOAuthQr.redirectUri }}</code>
              <button type="button" class="btn-secondary btn-compact" @click="copyFeishuRedirectUri">
                {{ feishuRedirectCopied ? t('remote.feishuWizardCopied') : t('remote.feishuOAuthCopyRedirect') }}
              </button>
            </div>
            <div class="feishu-oauth-actions">
              <button type="button" class="btn-secondary btn-compact" @click="cancelFeishuOAuthQr">
                {{ t('remote.feishuOAuthCancel') }}
              </button>
            </div>
          </div>
        </div>

        <p v-if="feishuOAuthSuccessMsg" class="qr-status-msg feishu-oauth-success" style="text-align: left">
          {{ feishuOAuthSuccessMsg }}
        </p>

        <label class="channel-check">
          <input v-model="feishuForm.requireMentionInGroup" type="checkbox" />
          <span>{{ t('remote.feishuRequireMention') }}</span>
        </label>

        <div v-if="feishu.botName || feishu.botOpenId" class="remote-info-grid" style="margin-bottom: 4px">
          <div class="remote-info-item">
            <span class="info-label">机器人名称</span>
            <code class="info-value">{{ feishu.botName || '-' }}</code>
          </div>
          <div class="remote-info-item">
            <span class="info-label">Bot OpenID</span>
            <code class="info-value">{{ feishu.botOpenId || '-' }}</code>
          </div>
        </div>

        <p v-if="feishuStatusLine" class="qr-status-msg" :class="{ 'is-error': feishu.phase === 'error' }" style="text-align: left">
          {{ feishuStatusLine }}
        </p>

        <div class="remote-actions">
          <button
            type="button"
            class="btn-primary"
            :disabled="busy || !feishuForm.appId.trim() || (!feishuForm.appSecret.trim() && !feishu.hasSecret)"
            @click="saveFeishu"
          >
            {{ t('remote.feishuSaveConnect') }}
          </button>
          <button
            v-if="feishu.configured && !feishu.running"
            type="button"
            class="btn-secondary"
            :disabled="busy"
            @click="startFeishu"
          >
            {{ t('remote.feishuStart') }}
          </button>
          <button
            v-if="feishu.running"
            type="button"
            class="btn-secondary"
            :disabled="busy"
            @click="stopFeishu"
          >
            {{ t('remote.feishuStop') }}
          </button>
          <button
            v-if="feishu.configured"
            type="button"
            class="btn-danger"
            :disabled="busy"
            @click="clearFeishu"
          >
            {{ t('remote.feishuClear') }}
          </button>
        </div>
      </div>
    </div>

    <!-- 微信 Claw（OpenClaw / iLink Bot） -->
    <div class="remote-card">
      <div class="remote-header">
        <div class="remote-title-wrap">
          <h3 class="remote-title">{{ t('remote.wechatTitle') }}</h3>
          <p class="remote-desc">{{ t('remote.wechatDesc') }}</p>
        </div>
        <span class="remote-badge" :class="wechatBadgeClass">{{ wechatBadgeText }}</span>
      </div>

      <div v-if="wechat.loggedIn" class="remote-connected">
        <div class="remote-info-grid">
          <div class="remote-info-item">
            <span class="info-label">Bot Account ID</span>
            <code class="info-value">{{ wechat.accountId || '已授权' }}</code>
          </div>
          <div class="remote-info-item">
            <span class="info-label">绑定 User ID</span>
            <code class="info-value">{{ wechat.userId || '收到首条消息后自动记录' }}</code>
          </div>
          <div class="remote-info-item">
            <span class="info-label">Base URL</span>
            <code class="info-value">{{ wechat.baseUrl }}</code>
          </div>
          <div class="remote-info-item">
            <span class="info-label">状态说明</span>
            <code class="info-value" :class="{ 'is-error-text': wechat.phase === 'error' }">{{ wechat.error || wechat.message }}</code>
          </div>
        </div>

        <div v-if="wechat.qr" class="qr-wrap" style="margin-bottom: 12px">
          <img :src="wechat.qr" alt="微信 Claw 登录二维码" class="qr-image" />
          <p class="qr-tip">{{ wechat.message }}</p>
        </div>

        <div class="remote-actions" style="flex-wrap: wrap">
          <button
            v-if="!wechat.ready && wechat.phase !== 'connecting'"
            type="button"
            class="btn-primary"
            :disabled="busy"
            @click="startWechat"
          >
            {{ t('remote.wechatStart') }}
          </button>
          <button
            v-else
            type="button"
            class="btn-secondary"
            :disabled="busy"
            @click="stopWechat"
          >
            {{ t('remote.wechatStop') }}
          </button>
          <button type="button" class="btn-secondary" :disabled="busy" @click="startWechatQr">
            {{ t('remote.wechatQrRefresh') }}
          </button>
          <button type="button" class="btn-secondary" @click="wechatManualOpen = !wechatManualOpen">
            {{ wechatManualOpen ? t('remote.wechatManualHide') : t('remote.wechatManualToggle') }}
          </button>
          <button type="button" class="btn-danger" :disabled="busy" @click="logoutWechat">
            {{ t('remote.wechatLogout') }}
          </button>
        </div>
      </div>

      <div v-else class="remote-bind-box">
        <div v-if="wechat.qr" class="qr-wrap">
          <img :src="wechat.qr" alt="微信 Claw 登录二维码" class="qr-image" />
          <p class="qr-tip">{{ wechat.message }}</p>
        </div>
        <div v-else class="qr-placeholder">
          <p class="qr-status-msg" :class="{ 'is-error': wechat.phase === 'error' }">
            {{ wechat.error || wechat.message || '尚未绑定微信 Claw' }}
          </p>
        </div>

        <div class="remote-actions">
          <button
            type="button"
            class="btn-primary"
            :disabled="busy || wechat.phase === 'qr_loading' || wechat.phase === 'connecting'"
            @click="startWechatQr"
          >
            {{ wechat.qr ? t('remote.wechatQrRefresh') : t('remote.wechatQrBind') }}
          </button>
          <button type="button" class="btn-secondary" @click="wechatManualOpen = !wechatManualOpen">
            {{ wechatManualOpen ? t('remote.wechatManualHide') : t('remote.wechatManualToggle') }}
          </button>
        </div>
      </div>

      <!-- 手动 Token / BaseURL / BotType 配置 -->
      <div v-if="wechatManualOpen" class="channel-form" style="margin-top: 12px; padding-top: 12px; border-top: 1px solid var(--border-subtle, rgba(255, 255, 255, 0.08))">
        <div class="channel-grid">
          <div class="channel-field">
            <span class="info-label">{{ t('remote.wechatToken') }}</span>
            <SettingSecretInput
              v-model="wechatForm.token"
              placeholder="ilink bot_token"
            />
          </div>
          <label class="channel-field">
            <span class="info-label">{{ t('remote.wechatBaseUrl') }}</span>
            <input
              v-model="wechatForm.baseUrl"
              type="text"
              class="channel-input"
              placeholder="https://ilinkai.weixin.qq.com"
            />
          </label>
          <label class="channel-field">
            <span class="info-label">{{ t('remote.wechatBotType') }}</span>
            <input
              v-model="wechatForm.botType"
              type="text"
              class="channel-input"
              placeholder="3"
            />
          </label>
          <label class="channel-field">
            <span class="info-label">{{ t('remote.wechatAllowFrom') }}</span>
            <input
              v-model="wechatForm.allowFromText"
              type="text"
              class="channel-input"
              placeholder="user_id_1, user_id_2"
            />
          </label>
        </div>
        <p v-if="wechatFormError" class="qr-status-msg is-error" style="text-align: left">
          {{ wechatFormError }}
        </p>
        <div class="remote-actions">
          <button
            type="button"
            class="btn-primary"
            :disabled="busy || !wechatForm.token.trim()"
            @click="saveWechatManual"
          >
            {{ t('remote.wechatSaveConnect') }}
          </button>
        </div>
      </div>
    </div>

    <!-- 对话与安全策略 -->
    <div class="remote-card">
      <h3 class="remote-subtitle">{{ t('remote.policyTitle') }}</h3>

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
          <div class="row-label">{{ t('remote.launchIntoMirMovedTitle') }}</div>
          <div class="row-hint">{{ t('remote.launchIntoMirMovedHint') }}</div>
        </div>
        <button
          type="button"
          class="btn-secondary"
          @click="openStartupPageSettings"
        >{{ t('remote.launchIntoMirMovedAction') }}</button>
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
          <div class="row-hint">开启后自动拦截非绑定账号发来的任何消息（QQ / 微信 Claw）</div>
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
          <div class="row-hint">应用启动后自动恢复已启用的 QQ / 飞书 / 微信 Claw 远程通道</div>
        </div>
        <input
          type="checkbox"
          :checked="config.autoConnect"
          @change="updateConfig({ autoConnect: ($event.target as HTMLInputElement).checked })"
        />
      </div>

      <div class="remote-row">
        <div class="row-info">
          <div class="row-label">{{ t('remote.quoteDesktopPromptLabel') }}</div>
          <div class="row-hint">{{ t('remote.quoteDesktopPromptHint') }}</div>
        </div>
        <input
          type="checkbox"
          :checked="config.quoteDesktopPromptInIm"
          @change="updateConfig({ quoteDesktopPromptInIm: ($event.target as HTMLInputElement).checked })"
        />
      </div>
    </div>

    <!-- 指令说明 -->
    <div class="remote-card">
      <h3 class="remote-subtitle">{{ t('remote.cmdsTitle') }}</h3>
      <ul class="remote-cmds">
        <li><code>直接发文字</code>：发送给当前 <code>mir-harness</code> 主会话并同步到桌面端</li>
        <li><code>/status</code>：查看当前绑定 Agent、工作区路径、在线通道与待确认权限数</li>
        <li><code>/new</code>：新建一个支线会话</li>
        <li><code>/clear</code>：重置上下文并开启新的主会话</li>
        <li><code>/stop</code>：立即中止正在运行的轮次</li>
        <li><code>/cd &lt;路径&gt;</code>：切换工作区目录并创建新会话</li>
        <li><code>/agent &lt;id&gt;</code>：切换 Agent（如 <code>mir-harness</code> / <code>pi</code>）</li>
        <li><code>1</code> / <code>2</code> / <code>3</code>（或 <code>y</code> / <code>n</code>）：快速响应权限审批请求</li>
      </ul>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import SettingSecretInput from './settings/ui/SettingSecretInput.vue'
import type { AcpAgentConfig } from '@shared/acp'
import { DEFAULT_ACP_AGENTS } from '@shared/acp'
import {
  DEFAULT_REMOTE_CONFIG,
  type FeishuBotStatusView,
  type FeishuDomain,
  type FeishuOAuthQrStartResult,
  type QqBotStatusView,
  type RemoteConfig,
  type WebTunnelStatusView,
  type WechatClawStatusView
} from '@shared/remote'

const { t } = useI18n()

const busy = ref(false)
const copiedWeb = ref(false)
const wechatManualOpen = ref(false)
const feishuLocalError = ref('')
const feishuWizardOpen = ref(false)
const feishuPermsCopied = ref(false)
const feishuRedirectCopied = ref(false)
const feishuOAuthLoading = ref(false)
const feishuOAuthQr = ref<FeishuOAuthQrStartResult | null>(null)
const feishuOAuthSuccessMsg = ref('')
const wechatFormError = ref('')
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

const feishu = ref<FeishuBotStatusView>({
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
  message: '未配置飞书机器人'
})

const wechat = ref<WechatClawStatusView>({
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
  message: '未绑定微信 Claw',
  qr: '',
  qrUrl: ''
})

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

let disposeEvent: (() => void) | null = null

function parseAllowFrom(raw: string): string[] {
  return raw
    .split(/[\n,，]+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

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

const qqBadgeText = computed(() => {
  if (qq.value.loggedIn && qq.value.ready) return t('remote.statusOnline')
  if (qq.value.loggedIn) return t('remote.statusConnecting')
  if (qq.value.login.phase === 'waiting') return t('remote.statusWaitingScan')
  if (qq.value.login.phase === 'error') return t('remote.statusError')
  return t('remote.statusIdle')
})

const qqBadgeClass = computed(() => {
  if (qq.value.loggedIn && qq.value.ready) return 'is-online'
  if (qq.value.login.phase === 'waiting' || qq.value.loggedIn) return 'is-pending'
  if (qq.value.login.phase === 'error') return 'is-error'
  return 'is-idle'
})

const feishuBadgeText = computed(() => {
  if (feishu.value.ready) return t('remote.statusOnline')
  if (feishu.value.phase === 'connecting') return t('remote.statusConnecting')
  if (feishu.value.phase === 'reconnecting') return t('remote.statusReconnecting')
  if (feishu.value.phase === 'error') return t('remote.statusError')
  if (feishu.value.configured && !feishu.value.enabled) return t('remote.statusPaused')
  return t('remote.statusIdle')
})

const feishuBadgeClass = computed(() => {
  if (feishu.value.ready) return 'is-online'
  if (feishu.value.phase === 'connecting' || feishu.value.phase === 'reconnecting') return 'is-pending'
  if (feishu.value.phase === 'error') return 'is-error'
  return 'is-idle'
})

const feishuStatusLine = computed(() => feishuLocalError.value || feishu.value.error || feishu.value.message)

const wechatBadgeText = computed(() => {
  if (wechat.value.ready) return t('remote.statusOnline')
  if (wechat.value.phase === 'qr_waiting' || wechat.value.phase === 'qr_loading') return t('remote.statusWaitingScan')
  if (wechat.value.phase === 'qr_scanned') return t('remote.statusScanned')
  if (wechat.value.phase === 'connecting') return t('remote.statusConnecting')
  if (wechat.value.phase === 'error') return t('remote.statusError')
  if (wechat.value.loggedIn && !wechat.value.enabled) return t('remote.statusPaused')
  return t('remote.statusIdle')
})

const wechatBadgeClass = computed(() => {
  if (wechat.value.ready) return 'is-online'
  if (
    wechat.value.phase === 'qr_waiting' ||
    wechat.value.phase === 'qr_loading' ||
    wechat.value.phase === 'qr_scanned' ||
    wechat.value.phase === 'connecting'
  ) {
    return 'is-pending'
  }
  if (wechat.value.phase === 'error') return 'is-error'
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
  feishu.value = remoteSnap.feishu
  wechat.value = remoteSnap.wechat
  web.value = remoteSnap.web
  syncFeishuForm(remoteSnap.feishu)
  syncWechatForm(remoteSnap.wechat)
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
    feishuLocalError.value = err instanceof Error ? err.message : String(err)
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
    feishuLocalError.value = err instanceof Error ? err.message : String(err)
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
  feishuPermsCopied.value = true
  setTimeout(() => {
    feishuPermsCopied.value = false
  }, 1800)
}

async function copyFeishuRedirectUri(): Promise<void> {
  if (!feishuOAuthQr.value) return
  await navigator.clipboard.writeText(feishuOAuthQr.value.redirectUri)
  feishuRedirectCopied.value = true
  setTimeout(() => {
    feishuRedirectCopied.value = false
  }, 1800)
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
    feishuLocalError.value = err instanceof Error ? err.message : String(err)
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
    wechatFormError.value = err instanceof Error ? err.message : String(err)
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
    wechatFormError.value = err instanceof Error ? err.message : String(err)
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

function openStartupPageSettings(): void {
  // 启动页设置已迁移到「常规与启动」页（GeneralPage），不能再落到外观页。
  window.dispatchEvent(new CustomEvent('mir-settings-section', { detail: 'general' }))
}

async function updateConfig(patch: Partial<RemoteConfig>): Promise<void> {
  const snap = await window.electronAPI.remoteSetConfig(patch)
  config.value = snap.config
  qq.value = snap.qq
  feishu.value = snap.feishu
  wechat.value = snap.wechat
  web.value = snap.web
}

onMounted(() => {
  void loadState()
  disposeEvent = window.electronAPI.onRemoteEvent((event) => {
    if (event.type === 'qq-status') qq.value = event.status
    else if (event.type === 'feishu-status') feishu.value = event.status
    else if (event.type === 'feishu-oauth-result') {
      feishuOAuthQr.value = null
      if (event.result.ok && event.result.openId) {
        appendFeishuAllowFrom(event.result.openId)
        feishuLocalError.value = ''
        feishuOAuthSuccessMsg.value = t('remote.feishuOAuthSuccess', { id: event.result.openId })
      } else if (event.result.error) {
        feishuLocalError.value = event.result.error
      }
    }
    else if (event.type === 'wechat-status') wechat.value = event.status
    else if (event.type === 'web-status') web.value = event.status
    else if (event.type === 'config-updated') config.value = event.config
  })
})

onUnmounted(() => {
  void window.electronAPI.remoteFeishuOAuthQrCancel().catch(() => {})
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

.feishu-header-right {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.btn-compact {
  padding: 4px 10px;
  font-size: 11px;
  white-space: nowrap;
}

.feishu-wizard-box {
  margin-bottom: 12px;
  padding: 10px 12px;
  border-radius: 8px;
  background: rgba(128, 128, 128, 0.06);
  border: 1px solid var(--border-subtle, rgba(255, 255, 255, 0.08));
}

.feishu-wizard-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 8px;
}

.feishu-wizard-steps {
  margin: 0;
  padding-left: 16px;
  font-size: 12px;
  line-height: 1.55;
  color: var(--text-secondary);
}

.feishu-allow-row {
  display: flex;
  align-items: center;
  gap: 6px;
}

.feishu-allow-row .channel-input {
  flex: 1;
  min-width: 0;
}

.feishu-scan-btn {
  flex-shrink: 0;
}

.feishu-oauth-box {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 10px 12px;
  border-radius: 8px;
  background: rgba(128, 128, 128, 0.06);
  border: 1px solid var(--border-subtle, rgba(255, 255, 255, 0.1));
}

.feishu-oauth-qr {
  width: 132px;
  height: 132px;
  border-radius: 6px;
  background: #fff;
  padding: 6px;
  flex-shrink: 0;
}

.feishu-oauth-info {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  flex: 1;
}

.feishu-oauth-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-primary);
}

.feishu-oauth-tip {
  margin: 0;
  font-size: 11px;
  line-height: 1.45;
  color: var(--text-secondary);
}

.feishu-oauth-redirect-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.feishu-oauth-code {
  font-size: 11px;
  padding: 2px 6px;
  border-radius: 4px;
  background: rgba(128, 128, 128, 0.14);
  color: var(--text-primary);
  word-break: break-all;
}

.feishu-oauth-actions {
  display: flex;
  gap: 8px;
}

.feishu-oauth-success {
  color: var(--text-success);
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
  color: var(--text-success);
  background: var(--success-soft);
  border-color: color-mix(in srgb, var(--text-success) 30%, transparent);
}

.remote-badge.is-pending {
  color: var(--text-warning);
  background: var(--warning-soft);
  border-color: color-mix(in srgb, var(--text-warning) 30%, transparent);
}

.remote-badge.is-error {
  color: var(--text-danger);
  background: var(--danger-soft);
  border-color: color-mix(in srgb, var(--text-danger) 30%, transparent);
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

.qr-status-msg.is-error,
.is-error-text {
  color: var(--text-danger);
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

.channel-form {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.channel-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px 12px;
}

.channel-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.channel-input {
  width: 100%;
  box-sizing: border-box;
  padding: 6px 9px;
  border-radius: 6px;
  border: 1px solid var(--border-subtle, rgba(255, 255, 255, 0.15));
  background: var(--bg-input, rgba(255, 255, 255, 0.03));
  color: var(--text-primary);
  font-size: 12px;
  outline: none;
}

/* `--accent-primary` 全项目从未定义，fallback 永远生效：改成已定义的 `--accent`
   （与 main.css 的 `input:focus { border-color: var(--accent) }` 对齐），
   顺带修掉 fallback 里写死的深色蓝 #0b6da9（浅色主题下不跟随主题色）。 */
.channel-input:focus {
  border-color: var(--accent);
}

.channel-check {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--text-secondary);
  cursor: pointer;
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
  background: var(--accent);
  color: var(--text-on-accent);
}

.btn-primary:disabled,
.btn-secondary:disabled,
.btn-danger:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.btn-danger {
  background: var(--danger-soft);
  color: var(--text-danger);
  border: 1px solid color-mix(in srgb, var(--text-danger) 35%, transparent);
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
