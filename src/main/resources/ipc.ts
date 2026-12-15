/**
 * 「进程与存储管理器」IPC。
 *
 * 通道命名沿用仓库既有的 `<域>:<动作>` 约定（`resources:` 域）；
 * 第一版是**只读视图**：没有任何删除/清理通道。
 *
 * 安全边界：
 * - `resources:tab-labels` 的 sender 必须是主窗口 renderer（复用 tabTargets 的闸），
 *   否则任何 webview / 插件页都能往标签名表里塞内容；
 * - `resources:subscribe` / `unsubscribe` 按 sender 的 webContents id 记账，
 *   主进程只向「已订阅且仍存活」的 webContents 推送，渲染进程销毁时自动退订。
 */
import { ipcMain } from 'electron'
import { isTrustedTabRegisterSender } from '../assistant/tabTargets'
import {
  getResourcesSnapshot,
  getSubscribedWebContents,
  setTabLabels,
  subscribeResources,
  unsubscribeResources
} from './monitor'
import { invalidateStorageCache, scanStorage, type StorageProgress } from './storage'

export function registerResourcesIpc(): void {
  ipcMain.handle('resources:snapshot', () => getResourcesSnapshot())

  ipcMain.handle('resources:subscribe', (event) => {
    subscribeResources(event.sender)
    return { ok: true }
  })

  ipcMain.handle('resources:unsubscribe', (event) => {
    unsubscribeResources(event.sender.id)
    return { ok: true }
  })

  ipcMain.handle('resources:tab-labels', (event, payload: unknown) => {
    if (!isTrustedTabRegisterSender(event.sender)) return { ok: false }
    setTabLabels(payload)
    return { ok: true }
  })

  ipcMain.handle('resources:storage-scan', async (_event, force?: boolean) => {
    if (force) invalidateStorageCache()
    // 一次扫描会逐条目上报进度（最多 ~40 条），这里只取一次订阅者快照，
    // 不然每次进度都要 getAllWebContents() 全量枚举一遍。
    const targets = getSubscribedWebContents()
    const onProgress = (progress: StorageProgress): void => {
      for (const wc of targets) {
        if (wc.isDestroyed()) continue
        try {
          wc.send('resources:storage-progress', progress)
        } catch {
          /* 渲染进程正在销毁，丢弃 */
        }
      }
    }
    return scanStorage({ force: Boolean(force), onProgress })
  })
}
