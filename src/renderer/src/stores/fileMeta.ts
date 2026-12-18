import { defineStore } from 'pinia'
import { ref } from 'vue'
import { toPlainObject } from '../utils'
import { isMarkdownViewMode, type MarkdownViewMode } from '../composables/useMarkdownViewMode'

export interface FileMetadata {
  path: string
  languageOverride?: string
  encoding?: string
  lineEnding?: 'lf' | 'crlf'
  /**
   * 该 Markdown 文件上次使用的视图模式（纯编辑 / 分栏 / 纯预览）。
   * per-file 记忆：同一个 md 文件再次打开时恢复上次模式。
   * 非法/脏值由 `getMarkdownViewMode()` 归一为 undefined（回退全局设置）。
   */
  markdownViewMode?: MarkdownViewMode
}

export const useFileMetaStore = defineStore('fileMeta', () => {
  const meta = ref<Record<string, FileMetadata>>({})

  async function load() {
    const stored = await window.electronAPI.storeGet('fileMetadata')
    if (stored && typeof stored === 'object') {
      meta.value = stored as Record<string, FileMetadata>
    }
  }

  async function persist() {
    await window.electronAPI.storeSet('fileMetadata', toPlainObject(meta.value))
  }

  function get(path: string): FileMetadata | undefined {
    return meta.value[path]
  }

  function set(path: string, patch: Partial<FileMetadata>) {
    const existing = meta.value[path] || { path }
    meta.value[path] = { ...existing, ...patch, path }
    persist()
  }

  /** 读取该文件记住的 Markdown 视图模式（未记住 / 脏值返回 undefined）。 */
  function getMarkdownViewMode(path: string): MarkdownViewMode | undefined {
    const raw = meta.value[path]?.markdownViewMode
    return isMarkdownViewMode(raw) ? raw : undefined
  }

  /** 记住该文件的 Markdown 视图模式（写进 `fileMetadata` 存档，重开文件恢复）。 */
  function setMarkdownViewMode(path: string, mode: MarkdownViewMode) {
    if (!path) return
    if (!isMarkdownViewMode(mode)) return
    set(path, { markdownViewMode: mode })
  }

  return { meta, load, persist, get, set, getMarkdownViewMode, setMarkdownViewMode }
})
