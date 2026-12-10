/**
 * URL + filesystem helpers for the document-preview protocol.
 *
 * Split out from `docPreview.ts` so `scripts/doc-preview-selftest.mjs` can import
 * it directly (no Electron) and exercise URL formatting, token lookup, path
 * arithmetic, `realpath` symlink containment and every rejection branch.
 *
 * URL shape: `mir-doc://local/__vdoc/<token>/<relative...>`
 *
 * The scheme is separate from `mir-file` on purpose (see DOC_PREVIEW_SCHEME)
 * and the `<token>` is a main-process-minted capability identifying the one
 * directory that may be served — the caller can no longer pick the root.
 *
 * CAPABILITY GRANULARITY (read before reusing this protocol elsewhere):
 * a token authorizes the whole **directory subtree** of the document, not a
 * single file. Anything inside `dirname(document)` is therefore reachable for a
 * holder of that token — sibling files, and dotfiles such as `.env` or
 * `.git/config`, included. This is deliberate: previews legitimately reference
 * sibling assets (`style.css`, `img/pic.png`) and users may legitimately preview
 * a project-local `.env`. Today the only consumer is the sandboxed preview
 * <iframe>, whose opaque origin is blocked by CORS (no `corsEnabled` on the
 * scheme) from reading any response body, so directory-level reachability is not
 * an exfiltration path. **If a non-sandboxed consumer (renderer fetch, webview,
 * plugin) ever reuses this protocol, re-evaluate the dotfile / directory-level
 * exposure surface first** — at that point either forbid dotfiles here or mint
 * per-file tokens (`dir` → `dir` + `allow` list).
 */

import { promises as fsp } from 'fs'
import { basename, isAbsolute, relative, resolve } from 'path'

/**
 * Dedicated scheme for document previews.
 *
 * Note there is no `corsEnabled`: `mir-file` (the plugin scheme family) had it
 * enabled, which made responses readable by `fetch()` from *any* origin — a
 * sandboxed HTML preview frame (opaque origin) could read the body. Sub-resource
 * loads (relative CSS/IMG) are same-origin and unaffected by CORS.
 */
export const DOC_PREVIEW_SCHEME = {
  scheme: 'mir-doc',
  privileges: {
    standard: true,
    secure: true,
    supportFetchAPI: true,
    stream: true
  }
} as const

/** First path segment that marks a virtual-document URL. */
export const VDOC_URL_PREFIX = '/__vdoc/'

/**
 * Build the frame-served URL for a previewable document. PDF and HTML share this
 * so relative asset resolution behaves identically for both.
 */
export function buildFilePreviewUrl(token: string, filePath: string): string {
  const fileName = encodeURIComponent(basename(filePath) || 'document')
  return `${DOC_PREVIEW_SCHEME.scheme}://local${VDOC_URL_PREFIX}${token}/${fileName}`
}

export type VirtualDocResolution =
  | { ok: true; filePath: string }
  | { ok: false; status: number; message: string }

/**
 * Parse `__vdoc/<token>/<relative...>`, resolve it against the token's directory
 * and reject anything that escapes it.
 *
 * Rejections: missing prefix / malformed token / NUL bytes → 400;
 * unknown or expired token → 403; `..`/absolute escape or a symlink whose real
 * target lands outside the root → 403; non-existent file → 404.
 *
 * Two independent checks are applied to the *filesystem* path, because the token
 * only proves the directory is allowed — not that the path below it is:
 *   1. `relative(root, resolve(root, rel))` must not start with `..`;
 *   2. `realpath(target)` must still be inside `realpath(root)` (defeats
 *      symlinks pointing at /etc, /Users, etc.).
 */
export async function resolveVirtualDocTarget(
  pathname: string,
  lookupRoot: (token: string) => string | null
): Promise<VirtualDocResolution> {
  if (!pathname.startsWith(VDOC_URL_PREFIX)) {
    return { ok: false, status: 404, message: 'File not found' }
  }
  const rest = pathname.slice(VDOC_URL_PREFIX.length)
  const separator = rest.indexOf('/')
  if (separator <= 0) {
    return { ok: false, status: 400, message: 'Malformed preview URL' }
  }

  const token = rest.slice(0, separator)
  let relativePath: string
  try {
    relativePath = decodeURIComponent(rest.slice(separator + 1))
  } catch {
    return { ok: false, status: 400, message: 'Malformed preview URL' }
  }
  if (!token || !relativePath) {
    return { ok: false, status: 400, message: 'Malformed preview URL' }
  }
  // NUL bytes would truncate the path at the OS layer.
  if (token.includes('\0') || relativePath.includes('\0')) {
    return { ok: false, status: 400, message: 'Malformed preview URL' }
  }

  const rootDir = lookupRoot(token)
  if (!rootDir) {
    // Unknown / expired token: indistinguishable from a traversal attempt.
    return { ok: false, status: 403, message: 'Forbidden' }
  }

  let realRoot: string
  try {
    realRoot = await fsp.realpath(resolve(rootDir))
  } catch {
    return { ok: false, status: 403, message: 'Forbidden' }
  }

  const target = resolve(realRoot, relativePath)
  const lexicalRel = relative(realRoot, target)
  if (lexicalRel.startsWith('..') || isAbsolute(lexicalRel)) {
    return { ok: false, status: 403, message: 'Forbidden' }
  }

  let realTarget: string
  try {
    realTarget = await fsp.realpath(target)
  } catch {
    return { ok: false, status: 404, message: 'File not found' }
  }
  const realRel = relative(realRoot, realTarget)
  if (realRel.startsWith('..') || isAbsolute(realRel)) {
    // Path is lexically inside the root but a symlink points outside it.
    return { ok: false, status: 403, message: 'Forbidden' }
  }

  return { ok: true, filePath: realTarget }
}
