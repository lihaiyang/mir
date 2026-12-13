import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import type { BrowserDownloadEvent, BrowserDownloadItem } from '@shared/browserDownloads'

export type WebviewCreatedDownloadHandler = (item: BrowserDownloadItem) => void

export const useBrowserDownloadsStore = defineStore('browserDownloads', () => {
  const items = ref<BrowserDownloadItem[]>([])
  const popoverOpen = ref(false)
  const recentlyStarted = ref(false)

  let initialized = false
  let unsub: (() => void) | null = null
  let pulseTimer: ReturnType<typeof setTimeout> | null = null
  const createdListeners = new Set<WebviewCreatedDownloadHandler>()

  const activeItems = computed(() =>
    items.value.filter((i) => i.state === 'progressing' || i.state === 'paused')
  )

  const activeCount = computed(() => activeItems.value.length)

  const hasCompleted = computed(() =>
    items.value.some(
      (i) => i.state === 'completed' || i.state === 'cancelled' || i.state === 'interrupted'
    )
  )

  const totalProgress = computed(() => {
    const progressing = items.value.filter((i) => i.state === 'progressing' && i.totalBytes > 0)
    if (progressing.length === 0) return null
    let received = 0
    let total = 0
    for (const i of progressing) {
      received += i.receivedBytes
      total += i.totalBytes
    }
    if (total <= 0) return null
    return Math.min(1, Math.max(0, received / total))
  })

  function triggerStartedPulse(): void {
    recentlyStarted.value = true
    if (pulseTimer) clearTimeout(pulseTimer)
    pulseTimer = setTimeout(() => {
      recentlyStarted.value = false
      pulseTimer = null
    }, 2400)
  }

  function applyEvent(event: BrowserDownloadEvent): void {
    if (event.type === 'created' && event.item) {
      const idx = items.value.findIndex((x) => x.id === event.item!.id)
      if (idx !== -1) {
        items.value[idx] = event.item
      } else {
        items.value.unshift(event.item)
      }
      triggerStartedPulse()
      for (const listener of createdListeners) {
        try {
          listener(event.item)
        } catch {
          // Ignore listener failures
        }
      }
      return
    }

    if (event.type === 'updated' && event.item) {
      const idx = items.value.findIndex((x) => x.id === event.item!.id)
      if (idx !== -1) {
        items.value[idx] = event.item
      } else {
        items.value.unshift(event.item)
      }
      return
    }

    if (event.type === 'removed' && event.id) {
      const idx = items.value.findIndex((x) => x.id === event.id)
      if (idx !== -1) items.value.splice(idx, 1)
      return
    }

    if (event.type === 'cleared') {
      items.value = items.value.filter(
        (i) => i.state === 'progressing' || i.state === 'paused'
      )
    }
  }

  async function init(): Promise<void> {
    if (initialized) return
    initialized = true
    try {
      items.value = await window.electronAPI.browserDownloadList()
    } catch {
      items.value = []
    }
    unsub = window.electronAPI.onBrowserDownloadEvent(applyEvent)
  }

  function dispose(): void {
    if (unsub) {
      unsub()
      unsub = null
    }
    if (pulseTimer) {
      clearTimeout(pulseTimer)
      pulseTimer = null
    }
    initialized = false
  }

  function onDownloadCreated(listener: WebviewCreatedDownloadHandler): () => void {
    createdListeners.add(listener)
    return () => {
      createdListeners.delete(listener)
    }
  }

  function togglePopover(): void {
    popoverOpen.value = !popoverOpen.value
  }

  function closePopover(): void {
    popoverOpen.value = false
  }

  async function pause(id: string): Promise<void> {
    await window.electronAPI.browserDownloadPause(id)
  }

  async function resume(id: string): Promise<void> {
    await window.electronAPI.browserDownloadResume(id)
  }

  async function cancel(id: string): Promise<void> {
    await window.electronAPI.browserDownloadCancel(id)
  }

  async function retry(id: string): Promise<void> {
    await window.electronAPI.browserDownloadRetry(id)
  }

  async function open(id: string): Promise<void> {
    await window.electronAPI.browserDownloadOpen(id)
  }

  async function showInFolder(id: string): Promise<void> {
    await window.electronAPI.browserDownloadShowInFolder(id)
  }

  async function remove(id: string): Promise<void> {
    await window.electronAPI.browserDownloadRemove(id)
  }

  async function clearCompleted(): Promise<void> {
    await window.electronAPI.browserDownloadClearCompleted()
  }

  async function openFolder(): Promise<void> {
    await window.electronAPI.browserDownloadOpenFolder()
  }

  return {
    items,
    popoverOpen,
    recentlyStarted,
    activeItems,
    activeCount,
    hasCompleted,
    totalProgress,
    init,
    dispose,
    onDownloadCreated,
    togglePopover,
    closePopover,
    pause,
    resume,
    cancel,
    retry,
    open,
    showInFolder,
    remove,
    clearCompleted,
    openFolder
  }
})
