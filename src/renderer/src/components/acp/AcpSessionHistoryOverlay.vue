<template>
  <div
    v-if="state.visible"
    class="session-history-backdrop"
    @click.self="close"
    @keydown.esc="close"
  >
    <div class="session-history-panel" role="dialog" :aria-label="t('acp.history', '历史会话')">
      <div class="session-history-head">
        <span class="session-history-title">{{ t('acp.history', '历史会话') }}</span>
        <span v-if="state.projectPath" class="session-history-sub" :title="state.projectPath">
          {{ state.projectPath }}
        </span>
      </div>
      <AcpSessionList
        class="session-history-list"
        :project-path="state.projectPath || undefined"
        :scope-default="state.scope"
        @pick="onPick"
        @close="close"
      />
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * 「历史会话」全局浮层（App.vue 全局挂载，模块级单例状态见 useSessionHistoryPopover）。
 *
 * 取代 v0.3.130 里「打开右栏 acp-agents 面板」的错误入口：右栏只留 files/git/search，
 * 会话历史统一由这个浮层 + 工作区顶栏「会话 (N)」下拉提供。
 */
import { onMounted, onUnmounted } from 'vue'
import { useI18n } from 'vue-i18n'
import AcpSessionList from './AcpSessionList.vue'
import { useSessionHistoryPopover } from '../../composables/useSessionHistoryPopover'
import { useAcpStore } from '../../stores/acp'
import { useProjectStore } from '../../stores/projects'
import type { AcpHistoryEntry } from '@shared/acp'

const { t } = useI18n()
const acpStore = useAcpStore()
const projectStore = useProjectStore()
const { state, close } = useSessionHistoryPopover()

/** 历史条目 cwd 所属的项目（最长前缀优先，避免嵌套项目命中父目录） */
function ownerProjectIdOf(entry: AcpHistoryEntry): string | null {
  const cwd = (entry.cwd || '').replace(/\\/g, '/').replace(/\/+$/, '')
  if (!cwd) return null
  const matched = [...projectStore.projects]
    .sort((a, b) => b.path.length - a.path.length)
    .find((p) => {
      const base = (p.path || '').replace(/\\/g, '/').replace(/\/+$/, '')
      return base && (cwd === base || cwd.startsWith(`${base}/`))
    })
  return matched?.id ?? null
}

async function onPick(entry: AcpHistoryEntry): Promise<void> {
  close()
  const owner = ownerProjectIdOf(entry)
  if (owner && owner !== projectStore.activeProjectId) {
    await projectStore.setActiveProject(owner)
  }
  try {
    await acpStore.loadSession(entry.agentId, entry.sessionId, entry.cwd, {
      projectId: owner ?? undefined
    })
  } catch {
    // 恢复失败不关 tab、不删历史，回落本地持久化快照只读浏览
    await acpStore.openLocalHistory({ ...entry, projectId: owner ?? undefined }).catch(() => false)
  }
}

function onKeydown(e: KeyboardEvent): void {
  if (e.key === 'Escape' && state.visible) close()
}

onMounted(() => window.addEventListener('keydown', onKeydown))
onUnmounted(() => window.removeEventListener('keydown', onKeydown))
</script>

<style scoped>
.session-history-backdrop {
  position: fixed;
  inset: 0;
  z-index: 70;
  background: var(--overlay);
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding: 72px 20px 20px;
}

.session-history-panel {
  width: 100%;
  max-width: 460px;
  max-height: min(620px, 80vh);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border: 1px solid var(--border-color);
  border-radius: 12px;
  background: var(--bg-elevated, var(--bg-primary));
  box-shadow: var(--shadow-3);
}

.session-history-head {
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding: 10px 12px 0;
  min-width: 0;
}

.session-history-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--text-primary);
  flex-shrink: 0;
}

.session-history-sub {
  font-size: 11px;
  color: var(--text-faint);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.session-history-list {
  flex: 1;
  min-height: 0;
}
</style>
