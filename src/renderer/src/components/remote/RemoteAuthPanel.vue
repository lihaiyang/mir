<template>
  <!-- 交互式认证面板：纯文字极简（步骤列表 + 一个输入 + 倒计时 + 取消/确定）。
       全局只显示一个（由 store 的 activeAuth 单活驱动），挂在左栏里。
       可见条件：有挂起请求（指纹/输入/等手机），或链上有跳板机（展示逐跳进度）。
       单跳直连且无需人工时**不闪一下面板**。
       Teleport 到 body：左栏折叠（v-show）时面板不能跟着消失。 -->
  <Teleport to="body">
    <div
      v-if="state && visible"
      ref="panelRef"
      class="remote-auth-panel"
      role="dialog"
      aria-modal="false"
      tabindex="-1"
      @keydown.esc.stop="onCancel"
      @keydown.enter.self.prevent="onConfirm"
    >
      <div class="remote-auth-title">
        {{ t('remoteAuth.title', { name: projectName }) }}
      </div>

      <!-- 链上步骤：纯文字符号 ✓ / · / ○ -->
      <div class="remote-auth-steps">
        <div v-for="step in steps" :key="step.index" class="remote-auth-step">
          <span class="remote-auth-step-mark">{{ stepMark(step) }}</span>
          <span class="remote-auth-step-text">{{ stepText(step) }}</span>
        </div>
      </div>

      <!-- 等待态（等手机推送确认）：只有 hint + 取消 -->
      <template v-if="pending?.kind === 'waiting'">
        <div class="remote-auth-hint">
          {{ t('leftPane.remoteAuthWaitingPush', { label: activeLabel }) }}
        </div>
        <!-- 主进程的 banner / 推断提示：与步骤行重复时不再重复显示 -->
        <div v-if="waitingHint" class="remote-auth-hint">
          {{ waitingHint }}
        </div>
      </template>

      <!-- 指纹确认：必须显示归属（这是跳板机的指纹，不是目标机的） -->
      <template v-else-if="pending?.kind === 'host-key'">
        <div class="remote-auth-hint">{{ fingerprintTitle }}</div>
        <div class="remote-auth-hop">
          {{ hopOwnership }}
        </div>
        <div class="remote-auth-fp">{{ pending.fingerprint || '' }}</div>
        <div v-if="pending.previous" class="remote-auth-fp remote-auth-fp-old">
          {{ t('remoteAuth.previous') }} {{ pending.previous }}
        </div>
        <div class="remote-auth-warn">{{ ownershipWarning }}</div>
      </template>

      <!-- 键盘交互：每个 prompt 一行文案 + 一个输入 -->
      <template v-else-if="pending?.kind === 'prompts'">
        <div v-if="state.promptRound > 0" class="remote-auth-round">
          {{ t('leftPane.remoteAuthRound', { label: activeLabel, round: state.promptRound }) }}
        </div>
        <div v-for="(prompt, i) in prompts" :key="i" class="modal-field remote-auth-field">
          <label class="modal-label">{{ prompt.text || t('remoteAuth.promptFallback') }}</label>
          <input
            v-model="answers[i]"
            class="modal-input"
            :type="prompt.echo ? 'text' : 'password'"
            :inputmode="prompt.echo && isNumericPrompt(prompt.text) ? 'numeric' : undefined"
            autocomplete="off"
            spellcheck="false"
            @keydown.enter.prevent.stop="onConfirm"
          />
        </div>
      </template>

      <div v-if="remainingText" class="remote-auth-remaining">
        {{ t('leftPane.remoteAuthRemaining', { time: remainingText }) }}
      </div>
      <div v-if="errorText" class="remote-form-error">{{ errorText }}</div>

      <div class="remote-auth-actions">
        <button class="btn-secondary btn-small" type="button" :disabled="submitting" @click="onCancel">
          {{ t('leftPane.remoteAuthCancel') }}
        </button>
        <button
          v-if="pending && pending.kind !== 'waiting'"
          class="btn-primary btn-small"
          type="button"
          :disabled="submitting"
          @click="onConfirm"
        >
          {{ confirmLabel }}
        </button>
      </div>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
/**
 * 交互式认证面板（`remote:auth-event` 驱动）。
 *
 * 三个态共用同一块面板（同一会话原地升级，**绝不弹第二个框**）：
 *   - `prompts`：键盘交互逐轮输入（`echo === false` → password 输入框）；
 *   - `waiting`：推断态（等手机推送确认），只有 hint + 取消；
 *   - `host-key`：指纹确认，**强制显示归属**（这是「跳板机A」的指纹，不是目标机B 的）。
 *
 * 硬红线：答案只从本组件流向主进程（`remote:auth-answer`），永不落盘、永不回显、不进日志。
 */
import { computed, ref, watch, onUnmounted, nextTick } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRemoteProjectStore, chainStepsOf, type RemoteAuthChainStep } from '../../stores/remoteProject'
import { useProjectStore } from '../../stores/projects'

const { t } = useI18n()
const remoteProjectStore = useRemoteProjectStore()
const projectStore = useProjectStore()

const state = computed(() => remoteProjectStore.activeAuth)
const pending = computed(() => state.value?.pending ?? null)

/** 当前会话对应的项目名（找不到就用 poolKey 的 host 兜底，绝不显示空标题）。 */
const projectName = computed(() => {
  const poolKey = state.value?.poolKey ?? ''
  const project = projectStore.projects.find((p) => p.remote?.poolKey === poolKey)
  if (project?.name) return project.name
  const host = state.value?.pending?.hop?.host ?? ''
  return host || poolKey
})

const steps = computed<RemoteAuthChainStep[]>(() => chainStepsOf(state.value))

/** 面板是否可见：有挂起请求，或链上有跳板机（逐跳进度值得展示）。 */
const visible = computed(() => {
  if (!state.value) return false
  if (pending.value) return true
  return steps.value.length > 1
})

const activeHop = computed(() => {
  const index = pending.value?.hop?.index ?? state.value?.active
  if (index === undefined) return undefined
  return state.value?.hops[index] ?? pending.value?.hop
})

const activeIndex = computed(() => activeHop.value?.index ?? 0)

/** 当前跳的展示名（跳板机 label 或 host；都未知时用序号兑底）。 */
const activeLabel = computed(
  () => activeHop.value?.label || activeHop.value?.host || t('remoteAuth.hopFallback', { index: activeIndex.value + 1 })
)

/** 链上节点总数（跳板机数 + 1）。 */
const totalHops = computed(() => {
  const total = state.value?.total ?? 0
  if (total > 0) return total
  return steps.value.length
})

const targetLabel = computed(() => {
  const total = totalHops.value
  if (total <= 0) return ''
  const hop = state.value?.hops[total - 1]
  return hop?.label || hop?.host || ''
})

/** 目标机展示名（未知时用「目标机」兑底，绝不把当前跳的名字当成目标机）。 */
const targetName = computed(() => targetLabel.value)

/** 目标机未知时的兑底文案（中文「目标机」/ 英文「the target host」）。 */
const targetFallbackName = computed(() => t('remoteAuth.targetFallback'))

/** 指纹确认的标题：指纹变化（带 `previous`）时不能再说「首次连接」。 */
const fingerprintTitle = computed(() =>
  pending.value?.previous
    ? t('leftPane.remoteAuthFingerprintChanged')
    : t('leftPane.remoteAuthFingerprint')
)

/** 当前跳对应的步骤文案（用于判重）。 */
const activeStepText = computed(() => {
  const step = steps.value.find((s) => s.index === activeIndex.value)
  return step ? stepText(step) : ''
})

/** 等待态的第二行 hint：与步骤行完全重复时不再显示。 */
const waitingHint = computed(() => {
  const hint = pending.value?.hint ?? ''
  if (!hint) return ''
  return activeStepText.value.includes(hint) ? '' : hint
})

/** 归属行：`跳板机A（链上第 1 跳，共 2 跳）A.example:22` */
const hopOwnership = computed(() => {
  const hop = activeHop.value
  if (!hop) return ''
  const position = t('remoteAuth.hopPosition', { index: activeIndex.value + 1, total: totalHops.value })
  const endpoint = `${hop.user ? hop.user + '@' : ''}${hop.host}:${hop.port}`
  return `${activeLabel.value}（${position}）${endpoint}`
})

/** 强制归属文案：跳板机的指纹 ≠ 目标机的指纹。 */
const ownershipWarning = computed(() => {
  const hop = activeHop.value
  if (!hop) return ''
  const role = hop.role === 'jump' ? 'jump' : 'target'
  if (role === 'target') {
    return t('remoteAuth.targetOwnershipHint', {
      target: targetName.value || targetFallbackName.value
    })
  }
  // 跳板机的指纹：目标机展示名未知时用不带名字的句式，避免「不是目标机 目标机 的」这种重复。
  return targetName.value
    ? t('leftPane.remoteAuthFingerprintJumpHint', {
        jump: activeLabel.value,
        target: targetName.value
      })
    : t('remoteAuth.jumpOwnershipHintNoTarget', { jump: activeLabel.value })
})

const prompts = computed(() => pending.value?.prompts ?? [])
const answers = ref<string[]>([])
const panelRef = ref<HTMLElement | null>(null)

const submitting = ref(false)
const errorText = ref('')

const confirmLabel = computed(() =>
  pending.value?.kind === 'host-key' ? t('leftPane.remoteAuthTrust') : t('leftPane.remoteAuthConfirm')
)

/** 提示文案匹配验证码类关键词时用数字键盘（只对明文输入，密码框不加）。 */
function isNumericPrompt(text: string): boolean {
  return /code|verification|otp|pin|验证码/i.test(text || '')
}

function stepMark(step: RemoteAuthChainStep): string {
  if (step.status === 'done') return '✓'
  if (step.status === 'active') return '·'
  return '○'
}

function stepText(step: RemoteAuthChainStep): string {
  // 只知部分跳时（快照恢复）label 可能为空：目标机用「目标机」兑底，其余用序号
  const label =
    step.label ||
    (step.role === 'target' ? targetFallbackName.value : t('remoteAuth.hopFallback', { index: step.index + 1 }))
  if (step.status === 'done') return t('remoteAuth.hopConnected', { label })
  if (step.status === 'active') {
    if (step.round && step.round > 0) return t('leftPane.remoteAuthRound', { label, round: step.round })
    if (pending.value?.kind === 'waiting') {
      return t('leftPane.remoteAuthWaitingPush', { label })
    }
    return t('remoteAuth.hopAuthenticating', { label })
  }
  return t('remoteAuth.hopPending', { label })
}

/* ------------------------------- 本地倒计时 ------------------------------- */

const now = ref(Date.now())
let timer: ReturnType<typeof setInterval> | null = null

function stopTimer(): void {
  if (timer) {
    clearInterval(timer)
    timer = null
  }
}

watch(
  () => state.value?.pendingDeadlineAt,
  (deadlineAt) => {
    stopTimer()
    if (!deadlineAt) return
    now.value = Date.now()
    timer = setInterval(() => {
      now.value = Date.now()
    }, 1000)
  },
  { immediate: true }
)

onUnmounted(stopTimer)

const remainingText = computed(() => {
  const deadlineAt = state.value?.pendingDeadlineAt
  if (!deadlineAt) return ''
  const ms = deadlineAt - now.value
  if (ms <= 0) return '0:00'
  const totalSeconds = Math.floor(ms / 1000)
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return `${minutes}:${String(seconds).padStart(2, '0')}`
})

/* --------------------------------- 输入同步 --------------------------------- */

watch(
  () => pending.value?.promptId,
  () => {
    answers.value = prompts.value.map(() => '')
    errorText.value = ''
    // 需要应答时把焦点移到面板上（Enter 提交 / Esc 取消才能生效）。
    // 用 nextTick 等 v-if 渲染完；不主动聚焦输入框（避免抢输入法焦点）。
    void nextTick(() => panelRef.value?.focus())
  },
  { immediate: true }
)

/* ---------------------------------- 提交 ---------------------------------- */

/** 异步按钮 in-flight 防重入。 */
async function onConfirm(): Promise<void> {
  const event = pending.value
  const sessionId = state.value?.sessionId
  if (!event || !sessionId || !event.promptId || submitting.value) return
  submitting.value = true
  errorText.value = ''
  try {
    if (event.kind === 'host-key') {
      const result = await remoteProjectStore.answerAuth(sessionId, event.promptId, { accept: true })
      // `stale` = 已过期 / 另一处已应答：静默等下一个事件，不弹窗。
      if (result === 'error') errorText.value = t('remoteAuth.submitFailed')
      return
    }
    const values = prompts.value.map((_, i) => answers.value[i] ?? '')
    const result = await remoteProjectStore.answerAuth(sessionId, event.promptId, { answers: values })
    // 凭据安全：交出去后立刻清空本地引用（JS 字符串不可变，只承诺缩短存活期）。
    answers.value = answers.value.map(() => '')
    if (result === 'error') errorText.value = t('remoteAuth.submitFailed')
  } finally {
    submitting.value = false
  }
}

async function onCancel(): Promise<void> {
  const sessionId = state.value?.sessionId
  if (!sessionId || submitting.value) return
  submitting.value = true
  answers.value = answers.value.map(() => '')
  try {
    await remoteProjectStore.cancelAuth(sessionId)
  } finally {
    submitting.value = false
  }
}
</script>

<style scoped>
.remote-auth-panel {
  /* 可交互浮层必须有显式 z-index：左栏内绝对定位容器会盖住它。
     Teleport 到 body 后位置相对视窗：底部居中（不遮住左栏底部设置按钮）。 */
  position: fixed;
  left: 50%;
  bottom: 16px;
  transform: translateX(-50%);
  z-index: 400;
  width: 360px;
  max-width: calc(100vw - 24px);
  padding: 12px 14px;
  background: var(--bg-secondary);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-md, 8px);
  box-shadow: var(--shadow-3);
  font-size: var(--text-sm);
  color: var(--text-primary);
  outline: none;
}
.remote-auth-title {
  font-size: var(--text-sm);
  font-weight: 600;
  margin-bottom: 8px;
  word-break: break-word;
}
.remote-auth-steps {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin-bottom: 8px;
}
.remote-auth-step {
  display: flex;
  gap: 6px;
  font-size: var(--text-xs);
  color: var(--text-secondary);
  line-height: 1.5;
}
.remote-auth-step-mark {
  flex-shrink: 0;
  width: 10px;
  text-align: center;
  color: var(--text-faint);
}
.remote-auth-step-text {
  min-width: 0;
  word-break: break-word;
}
.remote-auth-hint {
  font-size: var(--text-xs);
  color: var(--text-secondary);
  margin-bottom: 6px;
  word-break: break-word;
}
.remote-auth-hop {
  font-size: var(--text-xs);
  color: var(--text-primary);
  margin-bottom: 4px;
  word-break: break-all;
}
.remote-auth-fp {
  font-size: var(--text-xs);
  font-family: var(--font-mono, ui-monospace, monospace);
  color: var(--text-primary);
  word-break: break-all;
  margin-bottom: 4px;
}
.remote-auth-fp-old {
  color: var(--text-secondary);
  text-decoration: line-through;
}
.remote-auth-warn {
  font-size: var(--text-xs);
  color: var(--text-secondary);
  margin-bottom: 6px;
  word-break: break-word;
}
.remote-auth-round {
  font-size: var(--text-xs);
  color: var(--text-secondary);
  margin-bottom: 6px;
}
.remote-auth-field {
  margin-bottom: 8px;
}
.remote-auth-remaining {
  font-size: var(--text-xs);
  color: var(--text-faint);
  font-variant-numeric: tabular-nums;
  margin-bottom: 6px;
}
.remote-auth-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 8px;
}
</style>
