import { defineStore } from 'pinia'
import { ref } from 'vue'
import { debounce, toPlainObject } from '../utils'

export const useLayoutStore = defineStore('layout', () => {
  const leftWidth = ref(260)
  const rightWidth = ref(340)
  const remoteSidebarWidth = ref(268)
  /** 工作区 Agent 会话页左侧会话侧栏宽度（与 Mirai 主页 remoteSidebarWidth 同款） */
  const workspaceSessionSidebarWidth = ref(268)
  const leftCollapsed = ref(false)
  const rightCollapsed = ref(false)
  const rightActivePanel = ref<string>('files')
  const rightFileTreeExpanded = ref<Record<string, Record<string, boolean>>>({})

  async function load() {
    const stored = await window.electronAPI.storeGet('layout')
    if (stored && typeof stored === 'object') {
      const l = stored as Record<string, unknown>
      if (typeof l.leftWidth === 'number') leftWidth.value = l.leftWidth
      if (typeof l.rightWidth === 'number') rightWidth.value = l.rightWidth
      if (typeof l.remoteSidebarWidth === 'number' && Number.isFinite(l.remoteSidebarWidth)) {
        remoteSidebarWidth.value = Math.max(200, Math.min(480, Math.round(l.remoteSidebarWidth)))
      }
      if (typeof l.workspaceSessionSidebarWidth === 'number' && Number.isFinite(l.workspaceSessionSidebarWidth)) {
        workspaceSessionSidebarWidth.value = Math.max(200, Math.min(480, Math.round(l.workspaceSessionSidebarWidth)))
      }
      if (typeof l.leftCollapsed === 'boolean') leftCollapsed.value = l.leftCollapsed
      if (typeof l.rightCollapsed === 'boolean') rightCollapsed.value = l.rightCollapsed
      if (typeof l.rightActivePanel === 'string') {
        // 老版本曾注册过右栏 'acp-agents' 面板（v0.3.130），该面板已撤销（会话历史改为工作区会话侧栏 / 左栏入口）：
        // 持久化的老值会命中一个未注册的面板 → 右栏空白，这里强制回落 files。
        rightActivePanel.value = l.rightActivePanel === 'acp-agents' ? 'files' : l.rightActivePanel
      }
      if (l.rightFileTreeExpanded) rightFileTreeExpanded.value = l.rightFileTreeExpanded as Record<string, Record<string, boolean>>
    }
  }

  async function doPersist() {
    await window.electronAPI.storeSet('layout', toPlainObject({
      leftWidth: leftWidth.value,
      rightWidth: rightWidth.value,
      remoteSidebarWidth: remoteSidebarWidth.value,
      workspaceSessionSidebarWidth: workspaceSessionSidebarWidth.value,
      leftCollapsed: leftCollapsed.value,
      rightCollapsed: rightCollapsed.value,
      rightActivePanel: rightActivePanel.value,
      rightFileTreeExpanded: rightFileTreeExpanded.value
    }))
  }

  const persist = debounce(doPersist, 300)

  function setExpandedState(projectId: string, path: string, expanded: boolean) {
    if (!rightFileTreeExpanded.value[projectId]) {
      rightFileTreeExpanded.value[projectId] = {}
    }
    rightFileTreeExpanded.value[projectId][path] = expanded
    persist()
  }

  function getExpandedState(projectId: string, path: string): boolean {
    return rightFileTreeExpanded.value[projectId]?.[path] ?? false
  }

  return {
    leftWidth, rightWidth, remoteSidebarWidth, workspaceSessionSidebarWidth, leftCollapsed, rightCollapsed, rightActivePanel, rightFileTreeExpanded,
    load, persist, doPersist, setExpandedState, getExpandedState
  }
})
