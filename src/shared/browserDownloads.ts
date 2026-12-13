export type DownloadState =
  | 'progressing'
  | 'paused'
  | 'completed'
  | 'cancelled'
  | 'interrupted'

export interface BrowserDownloadItem {
  id: string
  url: string
  filename: string
  savePath: string
  mimeType: string
  totalBytes: number
  receivedBytes: number
  speedBytesPerSec: number
  state: DownloadState
  canResume: boolean
  startedAt: number
  completedAt?: number
  error?: string
  fromWebContentsId?: number
}

export interface BrowserDownloadEvent {
  type: 'created' | 'updated' | 'removed' | 'cleared'
  item?: BrowserDownloadItem
  id?: string
}
