/**
 * Single source of truth for "which file formats can be previewed in a tab",
 * which preview strategy each format uses, and which MIME type the preview
 * protocol (`mir-doc://`) must serve it with.
 *
 * Why this file exists: the whitelist used to be duplicated in three places
 * (main/docPreview.ts, renderer/src/utils/docPreview.ts and renderer/env.d.ts)
 * which silently drifted apart whenever a format was added. It now lives here
 * and is consumed by all three.
 *
 * IMPORTANT: keep this module dependency-free (no `node:` imports, no
 * `electron`, no DOM APIs) — it is bundled into the Node main process, the
 * preload bridge and the sandboxed renderer.
 */

export type PreviewDocumentKind = 'pdf' | 'docx' | 'doc' | 'html' | 'svg'

/** Lowercase extension (including the leading dot) → preview strategy. */
export const PREVIEW_DOC_KIND_MAP: Readonly<Record<string, PreviewDocumentKind>> = {
  '.pdf': 'pdf',
  '.docx': 'docx',
  '.doc': 'doc',
  '.html': 'html',
  '.htm': 'html',
  '.svg': 'svg'
}

/**
 * Explicit content-type table for everything the protocol may serve.
 *
 * Chromium's sniffing of `file:` URLs is not reliable (it was the root cause of
 * the v0.3.38 → v0.3.63 PDF preview regression), so every type a preview can
 * reference is pinned here. Extensions not listed fall through to the upstream
 * `net.fetch` response untouched.
 */
export const PREVIEW_MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  '.pdf': 'application/pdf',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.wasm': 'application/wasm'
}

/** Types that must render in place instead of triggering a download. */
export const PREVIEW_INLINE_DISPOSITION_EXTENSIONS: ReadonlySet<string> = new Set([
  '.pdf',
  '.html',
  '.htm',
  '.svg'
])

/**
 * Extract the lowercase extension of a path without pulling in `node:path`
 * (this module also runs in the renderer). Handles both `/` and `\` separators
 * and ignores leading-dot-only names.
 */
export function getPreviewExtension(filePath: string): string {
  if (typeof filePath !== 'string') return ''
  const trimmed = filePath.trim()
  if (!trimmed) return ''
  const lastSlash = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  const lastDot = trimmed.lastIndexOf('.')
  // No dot at all, or the dot belongs to the directory part (e.g. `a.b/file`).
  if (lastDot <= lastSlash + 1) return ''
  return trimmed.slice(lastDot).toLowerCase()
}

export function getDocumentPreviewKind(filePath: string): PreviewDocumentKind | null {
  const ext = getPreviewExtension(filePath)
  if (!ext) return null
  return PREVIEW_DOC_KIND_MAP[ext] ?? null
}

export function isPreviewableDocument(filePath: string): boolean {
  return getDocumentPreviewKind(filePath) !== null
}

/**
 * Formats that are *also* edited as text source alongside a live split preview
 * in FileTab / EditorTab (HTML & SVG).
 */
export function isHtmlDocument(filePath: string): boolean {
  return getDocumentPreviewKind(filePath || '') === 'html'
}

export function isSvgDocument(filePath: string): boolean {
  return getDocumentPreviewKind(filePath || '') === 'svg'
}

export function isSourceWithPreviewDocument(filePath: string): boolean {
  const kind = getDocumentPreviewKind(filePath || '')
  return kind === 'html' || kind === 'svg'
}

/**
 * Result of the `fs:previewDocument` IPC call.
 *
 * Declared here (not duplicated in `renderer/env.d.ts` and `main/docPreview.ts`)
 * so the main process, the preload bridge and the renderer cannot drift apart.
 */
export interface DocumentPreviewResult {
  /** Absent only when the format is not previewable at all (error branch). */
  kind?: PreviewDocumentKind
  filePath: string
  /**
   * Frame-served URL for `kind: 'pdf'` — kept for backwards compatibility with
   * older renderer builds / restored tabs. Mirrors `previewUrl`.
   */
  pdfUrl?: string
  /** Frame-served URL for previews rendered inside an <iframe> (pdf / html). */
  previewUrl?: string
  /** Converted HTML for docx / doc — never used for html (would be XSS) */
  html?: string
  /** Non-fatal conversion messages (e.g. mammoth warnings) */
  warnings?: string[]
  /** When preview generation fails or platform is unsupported */
  error?: string
}

/** MIME type the preview protocol handler must pin for this path (null = passthrough). */
export function getPreviewMimeType(filePath: string): string | null {
  const ext = getPreviewExtension(filePath)
  if (!ext) return null
  return PREVIEW_MIME_BY_EXTENSION[ext] ?? null
}

/** Whether the response should force `content-disposition: inline`. */
export function shouldServeInline(filePath: string): boolean {
  const ext = getPreviewExtension(filePath)
  return ext ? PREVIEW_INLINE_DISPOSITION_EXTENSIONS.has(ext) : false
}

/**
 * Formats that are rendered as a live document inside an <iframe> served over
 * the preview protocol, as opposed to being converted to an HTML string and
 * injected with `v-html`. Used by `loadDocumentPreview()` to decide whether to
 * mint a root token and hand back a frame URL.
 */
export function isFramePreviewKind(kind: PreviewDocumentKind | null): boolean {
  return kind === 'pdf' || kind === 'html' || kind === 'svg'
}
