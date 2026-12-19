<template>
  <div
    ref="rootEl"
    class="sbl"
    :class="{ 'is-focused': focused, 'is-invalid': invalidCount > 0 }"
    @focusout="onFocusOut"
    @focusin="focused = true"
  >
    <div class="sbl-list" role="list" :aria-label="ariaLabel">
      <div v-if="rows.length === 0" class="sbl-empty" role="listitem">
        <Icon name="info" :size="11" />
        <span>{{ t('settingsV2.bypass.emptyHint') }}</span>
      </div>

      <div
        v-for="(row, index) in rows"
        :key="row.id"
        class="sbl-row"
        :class="{ 'is-row-invalid': isInvalidRow(row) }"
        role="listitem"
      >
        <input
          :ref="(el) => setInputRef(row.id, el)"
          class="sbl-input"
          type="text"
          :value="row.value"
          :placeholder="placeholder || t('settingsV2.system.proxyBypassPlaceholder')"
          spellcheck="false"
          autocomplete="off"
          autocapitalize="off"
          :aria-label="t('settingsV2.bypass.rowLabel', { index: index + 1 })"
          :aria-invalid="isInvalidRow(row) ? 'true' : undefined"
          @input="onRowInput(index, $event)"
          @keydown="onRowKeydown(index, $event)"
          @paste="onRowPaste(index, $event)"
        />
        <button
          type="button"
          class="sbl-row-btn"
          :title="t('settingsV2.bypass.removeRow')"
          :aria-label="t('settingsV2.bypass.removeRow')"
          @click="removeRow(index)"
        >
          <Icon name="x" :size="12" />
        </button>
      </div>

      <button
        v-if="showAddRow"
        type="button"
        class="sbl-add"
        :aria-label="t('settingsV2.bypass.addRow')"
        @click="insertRowAt(rows.length)"
      >
        <Icon name="plus" :size="12" />
        <span>{{ t('settingsV2.bypass.addRow') }}</span>
      </button>
    </div>

    <div v-if="showRestore || invalidCount > 0 || ignoredCount > 0" class="sbl-foot">
      <div class="sbl-hints">
        <span v-if="invalidCount > 0" class="sbl-hint is-warn">
          <Icon name="alert-triangle" :size="11" />
          <span>{{ t('settingsV2.bypass.invalidHint', { count: invalidCount }) }}</span>
        </span>
        <span v-if="ignoredCount > 0" class="sbl-hint">
          {{ t('settingsV2.bypass.duplicateHint', { count: ignoredCount }) }}
        </span>
      </div>
      <button
        v-if="showRestore"
        type="button"
        class="sbl-restore"
        :title="t('settingsV2.bypass.restoreDefaultTitle', { value: defaultCanonical })"
        @click="restoreDefault"
      >
        <Icon name="rotate" :size="11" />
        <span>{{ t('settingsV2.bypass.restoreDefault') }}</span>
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import type { ComponentPublicInstance } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  formatBypassList,
  isValidBypassEntry,
  parseBypassList
} from '@shared/proxy'
import Icon from '../../ui/Icon.vue'

interface BypassRow {
  id: number
  value: string
}

const props = withDefaults(
  defineProps<{
    /** canonical「绕过地址」字符串（英文逗号分隔） */
    modelValue: string
    /** 单行输入框占位符（默认走 settingsV2.system.proxyBypassPlaceholder） */
    placeholder?: string
    /** 「恢复默认」的目标值，传了才显示恢复按钮 */
    defaultValue?: string
  }>(),
  {
    placeholder: '',
    defaultValue: undefined
  }
)

const emit = defineEmits<{
  /** 结构变更 / 失焦提交时的 canonical 字符串 */
  'update:modelValue': [value: string]
  /** 需要立刻落库（失焦、Escape、离开页面） */
  commit: []
}>()

const { t } = useI18n()

const rootEl = ref<HTMLElement | null>(null)
const focused = ref(false)
const dirty = ref(false)
const ignoredCount = ref(0)
const rows = ref<BypassRow[]>([])

let rowSeq = 0
const inputEls = new Map<number, HTMLInputElement>()

function makeRow(value = ''): BypassRow {
  rowSeq += 1
  return { id: rowSeq, value }
}

function currentValues(): string[] {
  return parseBypassList(rows.value.map((r) => r.value).join(','))
}

const canonical = computed(() => formatBypassList(currentValues()))
const defaultCanonical = computed(() =>
  props.defaultValue === undefined ? '' : formatBypassList(parseBypassList(props.defaultValue))
)

function sameList(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false
  return a.every((item, i) => item === b[i])
}

function rebuild(list: string[]) {
  rows.value = list.map((v) => makeRow(v))
}

/**
 * 外部值回填：绝不覆盖正在编辑的草稿。
 *
 * 注意顺序：`sameList` 判定必须排在 `dirty` 之前。父侧把本组件刚抛上去的
 * canonical 值 400ms 防抖后 echo 回来时，就是「草稿已经落库」的信号，
 * 此时必须把 dirty 收回来 —— 否则一旦某次结构变更后焦点落到 body
 * （容器再也收不到 focusout），dirty 会永久卡在 true，后续所有外部写入
 * （重置 / 备份导入 / 其它入口回填）都会被 dirty 分支静默挡掉。
 */
watch(
  () => props.modelValue,
  (val) => {
    const next = parseBypassList(val)
    if (sameList(next, currentValues())) {
      dirty.value = false
      return
    }
    if (dirty.value) return
    rebuild(next)
    ignoredCount.value = 0
  },
  { immediate: true }
)

const invalidCount = computed(() => rows.value.filter(isInvalidRow).length)

/**
 * 行内带分隔符（逗号 / 分号 / 换行）不算非法：失焦时会被自动拆成多条，
 * 所以不报红，避免「按旧习惯输逗号」时满屏红字。
 */
function isInvalidRow(row: BypassRow): boolean {
  const value = row.value.trim()
  if (!value) return false
  if (/[,\n;]/.test(value)) return false
  return !isValidBypassEntry(value)
}

const showAddRow = computed(() => {
  const last = rows.value[rows.value.length - 1]
  return !last || last.value.trim().length > 0
})

const showRestore = computed(
  () => props.defaultValue !== undefined && canonical.value !== defaultCanonical.value
)

const ariaLabel = computed(() => t('settingsV2.bypass.listLabel'))

/* ── 焦点管理 ─────────────────────────────────────────────────────────── */

function setInputRef(id: number, el: Element | ComponentPublicInstance | null) {
  if (el instanceof HTMLInputElement) inputEls.set(id, el)
  else inputEls.delete(id)
}

async function focusRow(index: number, at: 'end' | 'start' = 'end') {
  await nextTick()
  const row = rows.value[index] ?? rows.value[rows.value.length - 1]
  if (!row) return
  if (import.meta.env.DEV && !rows.value[index]) {
    // 越界兜底会把「本该聚焦的新行被吃掉」这类失败藏起来，开发期点名提醒
    console.warn(
      `[SettingBypassList] focusRow(${index}) 越界（当前 ${rows.value.length} 行），已兜底聚焦最后一行`
    )
  }
  const el = inputEls.get(row.id)
  if (!el) return
  el.focus()
  const pos = at === 'end' ? el.value.length : 0
  try {
    el.setSelectionRange(pos, pos)
  } catch {
    // 某些输入类型不支持选区，忽略
  }
}

/* ── 提交 ─────────────────────────────────────────────────────────────── */

/** 向上抛当前草稿的 canonical 字符串（拆行/去重是 finalize 的事）。 */
function emitValue() {
  emit('update:modelValue', canonical.value)
}

/**
 * 把草稿行摊平成 canonical 条目：拆开同行内的多值、丢弃空行、保序去重。
 */
function collectDraft(): { items: string[]; duplicates: number } {
  const seen = new Set<string>()
  const items: string[] = []
  let duplicates = 0
  for (const row of rows.value) {
    for (const part of parseBypassList(row.value)) {
      const key = part.toLowerCase()
      if (seen.has(key)) {
        duplicates += 1
        continue
      }
      seen.add(key)
      items.push(part)
    }
  }
  return { items, duplicates }
}

/**
 * 收起草稿：折叠重复项（给出提示）、丢弃空行、把同行多值拆成多行，然后提交。
 * 非法项不阻塞保存，只在行内标红。
 */
function finalize() {
  const { items, duplicates } = collectDraft()
  ignoredCount.value = duplicates
  const current = rows.value.map((row) => row.value)
  const needsRebuild =
    items.length !== current.length || items.some((item, i) => item !== current[i])
  // 结构没变就不重建行，避开无谓的 DOM 重建（否则长列表会丢失滚动位置）
  if (needsRebuild) rows.value = items.map((v) => makeRow(v))
  dirty.value = false
  emitValue()
  emit('commit')
}

/* ── 行编辑 ───────────────────────────────────────────────────────────── */

function onRowInput(index: number, e: Event) {
  const row = rows.value[index]
  if (!row) return
  row.value = (e.target as HTMLInputElement).value
  dirty.value = true
  ignoredCount.value = 0
  // 这里不 emit：避免每次击键都触发 settingsStore 写放大
}

function insertRowAt(index: number) {
  // 必须先主动 blur 掉「添加一条规则」按钮（这是本次点击的焦点持有者）：
  // 插入空行后 showAddRow 变 false，按钮会被 v-if 从 DOM 移除，Chromium 因此派发一次
  // relatedTarget === null 的 focusout → 冒泡到根节点 onFocusOut 判定「焦点离开容器」→
  // dirty 为真触发 finalize() 丢掉空行，刚插的行会被立刻吃掉（表现为点新增只聚焦到最后一行）。
  // 提前 blur 让这次 focusout 落在插行之前：finalize 只收敛旧草稿，不会吃掉新行。
  const active = document.activeElement
  if (active instanceof HTMLElement && active.classList.contains('sbl-add')) active.blur()
  const row = makeRow('')
  rows.value.splice(index, 0, row)
  dirty.value = true
  void focusRow(index, 'end')
}

function removeRow(index: number) {
  if (index < 0 || index >= rows.value.length) return
  const removing = rows.value[index]
  rows.value.splice(index, 1)
  inputEls.delete(removing.id)
  // 删除是一次完整的结构变更：立刻抛出当前草稿并落库，同时把 dirty 收回来。
  // （被点掉的 × 会带着焦点一起消失 → 焦点落到 body，容器再也收不到 focusout，
  //   不能再指望 blur 去 finalize。）行内容不做重建，避免打断其它行正在进行的输入。
  emitValue()
  dirty.value = false
  emit('commit')
}

function onRowKeydown(index: number, e: KeyboardEvent) {
  if (e.isComposing) return
  if (e.key === 'Enter') {
    e.preventDefault()
    insertRowAt(index + 1)
    return
  }
  if (e.key === 'Backspace') {
    const row = rows.value[index]
    if (row && row.value === '') {
      e.preventDefault()
      const removing = rows.value[index]
      rows.value.splice(index, 1)
      inputEls.delete(removing.id)
      // 删掉空行同样是一次完整的结构变更：立刻抛出并收回 dirty。
      // 此时焦点还在容器内（下一行 / 新增空行），本来就收不到 focusout，
      // 只在 emitValue 时置 dirty 会让它永久卡住。
      emitValue()
      dirty.value = false
      emit('commit')
      if (rows.value.length === 0) {
        // 留一行空输入，避免焦点无处可去
        rows.value = [makeRow('')]
        void focusRow(0, 'end')
        return
      }
      if (index > 0) void focusRow(index - 1, 'end')
      else void focusRow(0, 'start')
    }
    return
  }
  if (e.key === 'Escape') {
    e.preventDefault()
    // blur 会触发 focusout → finalize + 立即落库
    ;(e.target as HTMLInputElement).blur()
  }
}

/** 粘贴多行 / 多值文本时自动拆成多条规则插入；单行粘贴保持默认行为。 */
function onRowPaste(index: number, e: ClipboardEvent) {
  const text = e.clipboardData?.getData('text/plain') ?? ''
  if (!text || !/[,\n;]/.test(text)) return
  const items = parseBypassList(text)
  if (items.length === 0) return
  e.preventDefault()

  // 与失焦提交保持同一套口径：已在列表里的条目不再重复插入，只计数提示。
  const seen = new Set(
    rows.value.flatMap((row) => parseBypassList(row.value)).map((v) => v.toLowerCase())
  )
  const fresh: string[] = []
  let duplicates = 0
  for (const item of items) {
    const key = item.toLowerCase()
    if (seen.has(key)) {
      duplicates += 1
      continue
    }
    seen.add(key)
    fresh.push(item)
  }
  ignoredCount.value = duplicates
  if (fresh.length === 0) return

  const current = rows.value[index]
  const keepCurrent = !!current && current.value.trim().length > 0
  const insertAt = keepCurrent ? index + 1 : index
  if (!keepCurrent && current) {
    rows.value.splice(index, 1)
    inputEls.delete(current.id)
  }
  rows.value.splice(insertAt, 0, ...fresh.map((v) => makeRow(v)))
  dirty.value = true
  emitValue()
  void focusRow(insertAt + fresh.length - 1, 'end')
}

function onFocusOut(e: FocusEvent) {
  const next = e.relatedTarget as Node | null
  if (next && rootEl.value?.contains(next)) {
    // 容器内换行（Tab / 点下一行 / 点「添加一条」）：把已有内容抖上去，
    // 但不收起草稿（不收空行、不去重），交给父侧 400ms 防抖。
    if (dirty.value) emitValue()
    return
  }
  focused.value = false
  if (dirty.value) finalize()
}

function restoreDefault() {
  const list = parseBypassList(props.defaultValue ?? '')
  rebuild(list)
  ignoredCount.value = 0
  dirty.value = false
  emitValue()
  emit('commit')
}

onBeforeUnmount(() => {
  // 页面离开：把未提交的草稿冲出去，避免用户输入丢失
  if (!dirty.value) return
  emit('update:modelValue', formatBypassList(collectDraft().items))
  emit('commit')
})
</script>

<style scoped>
.sbl {
  display: flex;
  flex-direction: column;
  gap: 6px;
  width: 100%;
  min-width: 0;
}

.sbl-list {
  display: flex;
  flex-direction: column;
  width: 100%;
  min-width: 0;
  /* 7 行规则（7×31px）+ 「添加一条规则」按钮（29px）刚好完整显示，不用滚动就能点到；
     再多就滚动，按钮 sticky 吸底，永远不会落在滚动区外。 */
  max-height: 252px;
  overflow-y: auto;
  overflow-x: hidden;
  background: var(--bg-tertiary);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-sm);
  transition: border-color var(--transition-fast) ease, box-shadow var(--transition-fast) ease;
}

.sbl.is-focused .sbl-list {
  border-color: var(--accent);
  box-shadow: 0 0 0 2px var(--accent-soft);
}

.sbl-row {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  flex-shrink: 0;
  padding: 0 4px 0 10px;
  border-bottom: 1px solid var(--border-subtle);
  transition: background var(--transition-fast) ease;
}

.sbl-row:hover {
  background: var(--bg-hover);
}

.sbl-row:focus-within {
  background: var(--bg-hover);
}

.sbl-row:last-child {
  border-bottom: none;
}

.sbl-row.is-row-invalid {
  box-shadow: inset 2px 0 0 var(--text-danger);
}

.sbl-input {
  flex: 1;
  min-width: 0;
  height: 30px;
  padding: 0;
  margin: 0;
  border: none;
  border-radius: 0;
  background: transparent;
  outline: none;
  box-shadow: none;
  color: var(--text-primary);
  font-family: var(--font-mono);
  font-size: var(--text-sm);
  line-height: 30px;
}

.sbl-input::placeholder {
  color: var(--text-faint);
}

.sbl-row.is-row-invalid .sbl-input {
  color: var(--text-danger);
}

.sbl-row-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  width: 20px;
  height: 20px;
  border-radius: var(--radius-xs);
  color: var(--text-faint);
  opacity: 0;
  transition: opacity var(--transition-fast) ease, background var(--transition-fast) ease,
    color var(--transition-fast) ease;
}

.sbl-row:hover .sbl-row-btn,
.sbl-row:focus-within .sbl-row-btn,
.sbl-row-btn:focus-visible {
  opacity: 1;
}

.sbl-row-btn:hover {
  background: var(--danger-soft);
  color: var(--text-danger);
}

.sbl-empty {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 10px;
  border-bottom: 1px solid var(--border-subtle);
  color: var(--text-faint);
  font-size: var(--text-xs);
}

.sbl-add {
  display: flex;
  align-items: center;
  gap: 6px;
  position: sticky;
  bottom: 0;
  flex-shrink: 0;
  height: 30px;
  /* 负 margin 让 sticky 后的上边框与上一行的下边框重叠，避免出现 2px 双边 */
  margin: -1px 0 0;
  padding: 0 10px;
  border-top: 1px solid var(--border-subtle);
  border-radius: 0;
  background: var(--bg-tertiary);
  color: var(--text-faint);
  font-size: var(--text-xs);
  transition: color var(--transition-fast) ease, background var(--transition-fast) ease;
}

.sbl-add:hover {
  background: var(--bg-hover);
  color: var(--text-accent);
}

.sbl-foot {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  min-width: 0;
}

.sbl-hints {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  font-size: var(--text-2xs);
  line-height: var(--leading-xs);
  color: var(--text-faint);
}

.sbl-hint {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
}

.sbl-hint.is-warn {
  color: var(--text-warning);
}

.sbl-restore {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex-shrink: 0;
  height: 22px;
  padding: 0 7px;
  border: 1px solid var(--border-color);
  border-radius: var(--radius-xs);
  color: var(--text-secondary);
  font-size: var(--text-2xs);
  transition: color var(--transition-fast) ease, border-color var(--transition-fast) ease,
    background var(--transition-fast) ease;
}

.sbl-restore:hover {
  background: var(--bg-hover);
  border-color: var(--border-strong);
  color: var(--text-primary);
}
</style>
