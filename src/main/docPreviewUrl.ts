/**
 * Pure (Electron-free) URL helpers for the `mir-file://` preview protocol.
 *
 * Split out from `docPreview.ts` on purpose: this module only depends on
 * `node:path` + `Buffer`, so `scripts/doc-preview-selftest.mjs` can import it
 * directly and exercise the URL formatting and the path-traversal guard without
 * booting Electron.
 *
 * URL shape: `mir-file://local/__vdoc/<base64url(dir)>/<relative...>`
 *
 * Why not the old `?path=<abs>` query form: relative references inside the
 * document (`<link href="style.css">`, `<img src="img/pic.png">`) are resolved
 * by the URL parser *against the pathname* and the query string is dropped — so
 * `/style.css` arrived with no way to know which directory it came from and
 * every asset 404'd. Encoding the containing directory as the first path segment
 * keeps the whole relative tree reachable.
 */

import { basename, dirname, isAbsolute, relative, resolve } from 'path'

export const DOC_PREVIEW_SCHEME = {
  scheme: 'mir-file',
  privileges: {
    standard: true,
    secure: true,
    supportFetchAPI: true,
    corsEnabled: true,
    stream: true
  }
} as const

/** First path segment that marks a virtual-document URL. */
export const VDOC_URL_PREFIX = '/__vdoc/'

export function toBase64Url(value: string): string {
  return Buffer.from(value, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
}

export function fromBase64Url(value: string): string {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/')
  const padding = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4))
  return Buffer.from(normalized + padding, 'base64').toString('utf8')
}

/**
 * Build the frame-served URL for a previewable document. PDF and HTML share this
 * so relative asset resolution behaves identically for both.
 */
export function buildFilePreviewUrl(filePath: string): string {
  const encodedDir = toBase64Url(dirname(filePath))
  const fileName = encodeURIComponent(basename(filePath) || 'document')
  return `${DOC_PREVIEW_SCHEME.scheme}://local${VDOC_URL_PREFIX}${encodedDir}/${fileName}`
}

export type VirtualDocResolution =
  | { ok: true; filePath: string }
  | { ok: false; status: number; message: string }

/**
 * Decode `/__vdoc/<base64url(dir)>/<relative...>` back to an absolute path and
 * enforce that the result stays inside the decoded directory.
 *
 * Note: Chromium/WHATWG URL parsing already collapses *plain* `..` segments
 * before the handler sees them, so a plain `../../etc/passwd` never reaches here
 * (it leaves the prefix and is rejected as an unknown path). Percent-encoded
 * dots (`..%2f`) are NOT collapsed and land here — that is the case this guard
 * exists for.
 */
export function resolveVirtualDocTarget(pathname: string): VirtualDocResolution {
  if (!pathname.startsWith(VDOC_URL_PREFIX)) {
    return { ok: false, status: 400, message: 'Malformed preview URL' }
  }
  const rest = pathname.slice(VDOC_URL_PREFIX.length)
  const separator = rest.indexOf('/')
  if (separator <= 0) {
    return { ok: false, status: 400, message: 'Malformed preview URL' }
  }

  let rootDir: string
  let relativePath: string
  try {
    rootDir = fromBase64Url(rest.slice(0, separator))
    relativePath = decodeURIComponent(rest.slice(separator + 1))
  } catch {
    return { ok: false, status: 400, message: 'Malformed preview URL' }
  }

  if (!rootDir || !relativePath) {
    return { ok: false, status: 400, message: 'Malformed preview URL' }
  }
  // NUL bytes would truncate the path at the OS layer.
  if (rootDir.includes('\0') || relativePath.includes('\0')) {
    return { ok: false, status: 400, message: 'Malformed preview URL' }
  }

  const baseDir = resolve(rootDir)
  const target = resolve(baseDir, relativePath)
  // Traversal guard: `../../../../etc/passwd` resolves outside baseDir and
  // `relative()` then hands back a `..`-prefixed (or absolute) path.
  const rel = relative(baseDir, target)
  if (rel.startsWith('..') || isAbsolute(rel)) {
    return { ok: false, status: 403, message: 'Forbidden' }
  }

  return { ok: true, filePath: target }
}
