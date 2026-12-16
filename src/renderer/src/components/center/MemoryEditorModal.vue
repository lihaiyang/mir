<template>
  <div v-if="open" class="memory-modal-backdrop" @click.self="emit('close')">
    <div class="memory-modal" role="dialog" :aria-label="title">
      <div class="memory-modal-head">
        <div class="memory-modal-head-main">
          <div class="memory-modal-title">{{ title }}</div>
          <div class="memory-modal-path" :title="path">{{ path || fallbackPath }}</div>
        </div>
        <div class="memory-modal-head-actions">
          <button type="button" class="mir-tool-btn" @click="emit('open-file')">{{ t('acp.projectMemory.openFile', '打开文件') }}</button>
          <button type="button" class="memory-close-btn" :title="t('acp.close', '关闭')" @click="emit('close')">✕</button>
        </div>
      </div>

      <div class="memory-quick-add">
        <input
          v-model="quickNote"
          type="text"
          class="memory-quick-input"
          :placeholder="quickPlaceholder"
          @keydown.enter.prevent="appendQuickNote"
        />
        <button
          type="button"
          class="mir-tool-btn mir-tool-btn--primary"
          :disabled="!quickNote.trim()"
          @click="appendQuickNote"
        >
          {{ t('acp.projectMemory.add', '添加') }}
        </button>
      </div>

      <textarea
        class="memory-textarea"
        spellcheck="false"
        :value="draft"
        :placeholder="placeholderText"
        @input="emit('update:draft', ($event.target as HTMLTextAreaElement).value)"
        @keydown.meta.s.prevent="emit('save')"
        @keydown.ctrl.s.prevent="emit('save')"
      />

      <div class="memory-modal-foot">
        <span class="memory-foot-hint">
          {{ statusMessage || hint }}
        </span>
        <div class="memory-foot-actions">
          <button type="button" class="mir-tool-btn" @click="emit('close')">{{ t('acp.cancel', '取消') }}</button>
          <button
            type="button"
            class="mir-tool-btn mir-tool-btn--primary"
            :disabled="saving"
            @click="emit('save')"
          >
            {{ saving ? t('acp.projectMemory.saving', '保存中…') : t('acp.projectMemory.save', '保存记忆') }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * 记忆编辑弹窗（Mirai 全局长期记忆 与 工作区项目记忆 共用）。
 *
 * 弹窗只负责「展示 + 本地草稿编辑 + 快捷追加」；真正的读取 / 保存 / 打开文件由父组件通过
 * props（open / title / path / draft / saving / statusMessage / header）与事件
 * （save / open-file / close）驱动，这样两个调用方各自的 IPC
 * （assistant:memory-* / assistant:project-memory-*）互不干扰。
 *
 * `header` 决定「空草稿快速追加」时写进草稿的标题：全局记忆是 `# Mirai Memory`，
 * 项目记忆由调用方传入 `PROJECT_MEMORY_DOC_HEADER`（`# Mirai Project Memory`）。
 *
 * 原样来自 RemotePanel.vue 的内联弹窗（含样式），抽出来是为了让工作区 Agent 会话页的
 * 「记忆 (N)」按钮复用同一套 UI。
 */
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'

const props = defineProps<{
  open: boolean
  title: string
  /** 记忆文件绝对路径（展示用） */
  path?: string
  /** 路径为空时的占位展示 */
  fallbackPath?: string
  /** 当前草稿内容（受控，由父组件持有） */
  draft: string
  saving?: boolean
  /** 保存后的状态提示；为空时展示 hint */
  statusMessage?: string
  hint?: string
  quickPlaceholder?: string
  placeholder?: string
  /** 空草稿快速追加时写入的文档标题（含换行）；缺省为全局记忆的 `# Mirai Memory` */
  header?: string
}>()

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'update:draft', value: string): void
  (e: 'save'): void
  (e: 'open-file'): void
}>()

const { t } = useI18n()

const quickNote = ref('')

const fallbackPath = computed(() => props.fallbackPath || '~/.mir/assistant-memory.md')
const hint = computed(
  () =>
    props.hint ||
    t(
      'acp.projectMemory.hint',
      '新会话启动时自动加载；对话中也可通过「记住…」指令或由助理主动写入。'
    )
)
const placeholderText = computed(
  () =>
    props.placeholder ||
    t(
      'acp.projectMemory.placeholder',
      '# Mirai Memory\n\n- 在这里直接编辑或增删记忆条目（支持 Markdown，Cmd/Ctrl+S 保存）'
    )
)
const quickPlaceholder = computed(
  () =>
    props.quickPlaceholder ||
    t(
      'acp.projectMemory.quickPlaceholder',
      '快速添加一条记忆（回车加入列表，例如：默认使用中文回复、我的常用仓库在 ~/code）'
    )
)
/** 空草稿快速追加时写进草稿的标题（全局 / 项目记忆不同，由调用方通过 header 传入） */
const docHeader = computed(() => props.header || '# Mirai Memory\n\n')

function appendQuickNote(): void {
  const note = quickNote.value.trim()
  if (!note) return
  const bullet = /^[-*+]\s+/.test(note) ? note : `- ${note}`
  const current = props.draft.trimEnd()
  const header = props.draft.trim() ? '' : docHeader.value
  emit('update:draft', current ? `${current}\n${bullet}\n` : `${header}${bullet}\n`)
  quickNote.value = ''
}
</script>

<style scoped>
.memory-modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 80;
  background: var(--overlay);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
}

.memory-modal {
  width: 100%;
  max-width: 680px;
  height: min(560px, 82vh);
  background: var(--bg-elevated, var(--bg-primary));
  border: 1px solid var(--border-color);
  border-radius: 12px;
  box-shadow: var(--shadow-3);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.memory-modal-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 16px;
  border-bottom: 1px solid var(--border-subtle);
}

.memory-modal-head-main {
  min-width: 0;
}

.memory-modal-title {
  font-size: 14px;
  font-weight: 600;
  color: var(--text-primary);
}

.memory-modal-path {
  font-size: 11px;
  color: var(--text-secondary);
  margin-top: 2px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.memory-modal-head-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.memory-close-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border: none;
  border-radius: var(--radius-xs);
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
  transition: background var(--transition-fast) ease, border-color var(--transition-fast) ease, color var(--transition-fast) ease;
}

.memory-close-btn:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.memory-quick-add {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 16px 0;
}

.memory-quick-input {
  flex: 1;
  min-width: 0;
  padding: 6px 10px;
  font-size: 12px;
  border-radius: 6px;
  border: 1px solid var(--border-subtle);
  background: var(--bg-input);
  color: var(--text-primary);
  outline: none;
}

.memory-quick-input:focus {
  border-color: var(--accent);
}

.memory-textarea {
  flex: 1;
  min-height: 0;
  margin: 10px 16px;
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--border-subtle);
  background: var(--bg-secondary);
  color: var(--text-primary);
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12px;
  line-height: 1.6;
  resize: none;
  outline: none;
}

.memory-textarea:focus {
  border-color: var(--accent);
}

.memory-modal-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 16px 12px;
  border-top: 1px solid var(--border-subtle);
}

.memory-foot-hint {
  font-size: 11px;
  color: var(--text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.memory-foot-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}
</style>
