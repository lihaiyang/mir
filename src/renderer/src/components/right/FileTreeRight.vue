<template>
  <div class="file-tree-right">
    <div v-if="!activeProject" class="no-project">{{ $t('fileTree.noProject') }}</div>
    <template v-else>
      <div class="tree-header">
        <span class="tree-root-name" :title="remoteMode ? activeProject.remote!.remotePath : activeProject.path">{{ rootName }}</span>
        <label class="show-hidden-toggle" :title="$t('fileTree.showHidden')">
          <input
            type="checkbox"
            v-model="showHidden"
            :aria-label="$t('fileTree.showHidden')"
            @change="loadTree"
          />
          <span class="toggle-label">.</span>
        </label>
        <button
          v-if="hasModifiedFiles"
          class="icon-btn"
          :title="$t('acp.clearModified', 'Clear agent modified markers')"
          :aria-label="$t('acp.clearModified', 'Clear agent modified markers')"
          @click="acpStore.clearModifiedFiles()"
        ><Icon name="check-circle" :size="16" /></button>
        <button
          class="icon-btn"
          :title="$t('fileTree.refresh')"
          :aria-label="$t('fileTree.refresh')"
          @click="loadTree"
        ><Icon name="refresh" :size="16" /></button>
      </div>
      <div
        class="tree-scroll"
        role="tree"
        :aria-label="rootName"
        @contextmenu.prevent="showRootMenu"
      >
        <!-- 远程项目未连接：空树 + 一行纯文字提示 + 「连接」纯文字操作（不要胶囊/大按钮） -->
        <div v-if="remoteDisconnected" class="remote-hint">
          <span class="remote-hint-text">{{ remoteError || t('fileTree.remoteDisconnected', '未连接到远程容器') }}</span>
          <button
            class="remote-hint-action"
            type="button"
            :disabled="remoteConnecting"
            @click="connectRemote"
          >{{ remoteConnecting ? t('fileTree.remoteConnecting', '连接中…') : t('fileTree.remoteConnect', '连接') }}</button>
        </div>
        <!-- 连上了但 remotePath 不可用（路径填错/目录被删）：一行纯文字，不能只给空树 -->
        <div v-else-if="remoteDirError" class="remote-hint">
          <span class="remote-hint-text">{{ t('fileTree.remoteDirInvalid', '远程项目路径不可用（不存在或不是目录）') }}：{{ remoteDirError }}</span>
          <button
            class="remote-hint-action"
            type="button"
            :disabled="remoteConnecting"
            @click="connectRemote"
          >{{ t('common.retry', '重试') }}</button>
        </div>
        <RightTreeNode
          v-for="node in nodes"
          :key="node.path"
          :node="node"
          :project-id="activeProject.id"
          :depth="0"
          :show-hidden="showHidden"
          :refresh-nonce="refreshNonce"
          @open-in-editor="openInEditor"
          @refresh="loadTree"
        />
      </div>
    </template>

    <!-- New item dialog (shared implementation) -->
    <PromptDialog
      :open="newItemDialog !== null"
      :title="newItemDialog?.isDir ? $t('fileTree.newFolder') : $t('fileTree.newFile')"
      :placeholder="newItemDialog?.isDir ? 'folder-name' : 'filename.ts'"
      :confirm-text="$t('fileTree.create')"
      @confirm="confirmNewItem"
      @cancel="newItemDialog = null"
    />
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, onMounted, onUnmounted, provide } from 'vue'
import { useI18n } from 'vue-i18n'
import { useProjectStore, type Project } from '../../stores/projects'
import { useTabStore } from '../../stores/tabs'
import { useAcpStore } from '../../stores/acp'
import { useFileTree, type FileNode } from '../../composables/useFileTree'
import { useRemoteProjectStore } from '../../stores/remoteProject'
import {
  createFileAware,
  mkdirAware
} from '../../utils/remoteProjectIo'
import { useContextMenu } from '../../composables/useContextMenu'
import RightTreeNode from './RightTreeNode.vue'
import Icon from '../ui/Icon.vue'
import PromptDialog from '../ui/PromptDialog.vue'

const { t } = useI18n()
const projectStore = useProjectStore()
const tabStore = useTabStore()
const acpStore = useAcpStore()
const hasModifiedFiles = computed(() => Object.keys(acpStore.agentModifiedFiles).length > 0)
const { readDir, joinPath } = useFileTree()
const { show: showMenu } = useContextMenu()
const remoteStore = useRemoteProjectStore()

const activeProject = computed(() => projectStore.activeProject)
const rootName = computed(() => activeProject.value?.path.split('/').pop() || '')
/** 远程项目：文件树内容在容器里，未连接时只能显示提示 + 「连接」 */
const remoteMode = computed(() => Boolean(activeProject.value?.remote))
const remoteConnecting = computed(() =>
  remoteMode.value ? remoteStore.connecting[activeProject.value!.remote!.poolKey] === true : false
)
const remoteDisconnected = computed(() =>
  remoteMode.value ? !remoteStore.isConnected(activeProject.value!.remote!.poolKey) : false
)
const remoteError = computed(() =>
  remoteMode.value ? remoteStore.errorOf(activeProject.value!.remote!.poolKey) : ''
)
/** 连上了但 remotePath 不可用（主进程在 connect 成功后 stat 一次的结果） */
const remoteDirError = computed(() =>
  remoteMode.value ? remoteStore.dirErrorOf(activeProject.value!.remote!.poolKey) : ''
)

async function connectRemote() {
  if (!activeProject.value) return
  // 用户主动点「连接」：走手动路径（首次 / 指纹变化会弹一次确认）
  await remoteStore.connect(activeProject.value)
  await loadTree()
}

/**
 * 远程项目激活时按需自动连接一次（`reason: 'auto'`：绝不弹指纹确认框）。
 * 失败落到现有「一行纯文字 + 连接」提示，用户再点「连接」时走手动路径。
 */
async function autoConnectRemote(project: Project | null): Promise<void> {
  if (!project?.remote) return
  if (remoteStore.isConnected(project.remote.poolKey)) return
  await remoteStore.connect(project, { reason: 'auto' })
}

const nodes = ref<FileNode[]>([])
const showHidden = ref(false)
const refreshNonce = ref(0)

// Roving tabindex for the tree: one tab stop, arrow keys move within.
const focusedPath = ref('')
provide('fileTreeFocus', {
  focusedPath,
  setFocus: (p: string) => {
    focusedPath.value = p
  }
})

async function loadTree() {
  if (!activeProject.value) return
  try {
    nodes.value = await readDir(activeProject.value.path, showHidden.value, activeProject.value)
  } catch {
    // 远程未连接（或连接已断）：保留空树，提示区由 remoteDisconnected 控制。
    nodes.value = []
  }
  refreshNonce.value++
}

watch(
  // 同时观察 remote.poolKey：旧锚点项目初始没有 `remote`，自动连接会早退；随后 readDir 通过
  // `ensureAnchorRemote` 把绑定写回 store，但 id 没变 —— 只 watch id 就永远不会再触发连接，
  // 界面卡在「未连接到远程容器」。用特征串保证仅在 id 或绑定真的变了时才重跑。
  () => `${activeProject.value?.id ?? ''}\u0000${activeProject.value?.remote?.poolKey ?? ''}`,
  async () => {
    // 远程项目：激活时按需自动连一次（有预算、不绕指纹确认）；3 秒轮询里的
    // isConnected 守卫仍然保留，所以自动连接不会退化成「每 3 秒拨号」。
    await autoConnectRemote(activeProject.value)
    await loadTree()
  },
  { immediate: true }
)

let pollTimer: ReturnType<typeof setInterval> | null = null
function onExternalFileWritten() {
  void loadTree()
}
onMounted(() => {
  pollTimer = setInterval(() => {
    if (!document.hidden) void loadTree()
  }, 3000)
  window.addEventListener('mir-file-written', onExternalFileWritten)
})
onUnmounted(() => {
  if (pollTimer) clearInterval(pollTimer)
  window.removeEventListener('mir-file-written', onExternalFileWritten)
})

function showRootMenu(e: MouseEvent) {
  showMenu(e, [
    { label: t('fileTree.newFile'), icon: 'file-plus', action: () => createItem(false) },
    { label: t('fileTree.newFolder'), icon: 'folder-plus', action: () => createItem(true) }
  ])
}

const newItemDialog = ref<{ isDir: boolean } | null>(null)

function createItem(isDir: boolean) {
  newItemDialog.value = { isDir }
}

async function confirmNewItem(name: string) {
  if (!activeProject.value || !newItemDialog.value || !name.trim()) return
  const p = joinPath(activeProject.value.path, name.trim())
  if (newItemDialog.value.isDir) await mkdirAware(p, projectStore.projects, activeProject.value)
  else await createFileAware(p, projectStore.projects, activeProject.value)
  newItemDialog.value = null
  await loadTree()
}

async function openInEditor(fp: string) {
  if (!activeProject.value) return
  const pid = activeProject.value.id
  const fileName = fp.split('/').pop() || fp
  // Reuse existing file tab for same path, or create new one
  const existing = tabStore.getProjectTabs(pid).find(t => t.type === 'file' && t.filePath === fp)
  if (existing) {
    tabStore.setActiveTab(pid, existing.id)
  } else {
    await tabStore.addTab(pid, 'file', { title: fileName, filePath: fp })
  }
}
</script>

<style scoped>
.file-tree-right {
  display: flex;
  flex-direction: column;
  height: 100%;
  overflow: hidden;
}
.no-project {
  padding: 16px;
  font-size: var(--text-xs);
  color: var(--text-secondary);
  text-align: center;
}
.tree-header {
  display: flex;
  align-items: center;
  min-height: var(--pane-header-height);
  padding: 8px 8px 4px 14px;
  gap: 4px;
  flex-shrink: 0;
}
.tree-root-name {
  flex: 1;
  font-size: var(--text-xs);
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.show-hidden-toggle {
  display: flex;
  align-items: center;
  cursor: pointer;
  padding: 4px 6px;
  border-radius: var(--radius-xs);
  flex-shrink: 0;
}
.show-hidden-toggle:hover { background: var(--bg-hover); }
.show-hidden-toggle input {
  position: absolute;
  width: 1px;
  height: 1px;
  opacity: 0;
  pointer-events: none;
}
.show-hidden-toggle input:focus-visible + .toggle-label {
  box-shadow: var(--focus-ring);
  border-radius: 3px;
}
.toggle-label {
  font-size: var(--text-xs);
  font-weight: 700;
  color: var(--text-secondary);
  width: 16px;
  text-align: center;
  line-height: 1;
}
.show-hidden-toggle:has(input:checked) .toggle-label {
  color: var(--text-accent);
}
.tree-scroll {
  flex: 1;
  overflow-y: auto;
  overflow-x: hidden;
}
.remote-hint {
  padding: 8px 14px;
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: var(--text-xs);
  color: var(--text-secondary);
}
.remote-hint-text {
  line-height: 1.5;
  word-break: break-word;
}
.remote-hint-action {
  align-self: flex-start;
  background: none;
  border: none;
  padding: 0;
  font-size: var(--text-xs);
  color: var(--text-accent);
  cursor: pointer;
}
.remote-hint-action:hover { text-decoration: underline; }
.remote-hint-action:disabled { opacity: 0.6; cursor: default; text-decoration: none; }
</style>
