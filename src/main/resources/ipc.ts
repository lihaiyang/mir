/**
 * 「进程与存储管理器」IPC。
 *
 * 通道命名沿用仓库既有的 `<域>:<动作>` 约定（`resources:` 域）：
 * - 只读视图：`resources:snapshot` / `resources:storage-scan` / `resources:cache-targets`；
 * - 唯一的写通道：`resources:cache-clean`（清理缓存，见 resources/cleaner.ts）。
 *
 * 安全边界：
 * - `resources:tab-labels` / `resources:cache-clean` / `resources:cache-targets` 的 sender
 *   必须是主窗口 renderer（复用 tabTargets 的闸），否则任何 webview / 插件窗口都能
 *   往标签名表里塞内容，或触发磁盘清理；
 * - `resources:cache-clean` 的入参**只接受白名单 id**（校验在 cleaner.ts 里，未知 id 与
 *   路径穿越字符会让整单被拒绝），IPC 层不做任何路径拼接；
 * - `resources:subscribe` / `unsubscribe` 按 sender 的 webContents id 记账，
 *   主进程只向「已订阅且仍存活」的 webContents 推送，渲染进程销毁时自动退订。
 */
import { ipcMain } from 'electron'
import { isTrustedTabRegisterSender } from '../assistant/tabTargets'
import { cleanCache, scanCleanTargets } from './cleaner'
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

  /** 可清理项清单（含预计可释放体积 + 占用保护状态）。只读。 */
  ipcMain.handle('resources:cache-targets', async (event) => {
    if (!isTrustedTabRegisterSender(event.sender)) {
      return { targets: [], scannedAt: Date.now(), scanMs: 0 }
    }
    return scanCleanTargets()
  })

  /**
   * 清理缓存。入参 ids 在 cleaner 里做白名单 + 路径穿越校验；
   * 同一时刻只允许一个 clean 在执行（并发请求返回 `busy: true`）。
   */
  ipcMain.handle('resources:cache-clean', async (event, ids: unknown) => {
    if (!isTrustedTabRegisterSender(event.sender)) {
      return {
        ok: false,
        error: 'untrusted-sender',
        freedBytes: 0,
        items: [],
        skipped: [],
        ranAt: Date.now(),
        durationMs: 0
      }
    }
    return cleanCache(ids)
  })
}
