/**
 * Capability tokens for the document-preview protocol (security boundary).
 *
 * The preview URL must never let the *caller* choose which directory is served.
 * An earlier design encoded the directory directly in the URL
 * (`__vdoc/<base64url(dir)>/<rel>`) and validated that the resolved target was
 * inside it — a soundness check, **not** an authorization check: a sandboxed
 * HTML frame could simply encode `/` and read `/etc/passwd`.
 *
 * So the root directory is now a server-side capability: the main process mints
 * an opaque random token for the directory of a document it just decided to
 * preview, and the URL only carries that token. Tokens are:
 *   - 18 random bytes → 24-char base64url, not derivable/guessable;
 *   - scoped to one directory *subtree* (no path in the URL can widen it);
 *     note the capability covers everything under that directory, including
 *     dotfiles — see the CAPABILITY GRANULARITY note in docPreviewUrl.ts;
 *   - short lived (30 min sliding TTL) and dropped when the window closes.
 *
 * This module is Electron-free on purpose so `scripts/doc-preview-selftest.mjs`
 * can unit-test issuance, reuse, expiry and forgery without booting Electron.
 */

import { randomBytes } from 'crypto'

/** Default lifetime of a preview root token (sliding on reuse). */
export const DOC_ROOT_TOKEN_TTL_MS = 30 * 60 * 1000

export interface DocRootTokenEntry {
  /** Absolute directory the token is allowed to serve files from. */
  dir: string
  expiresAt: number
}

const tokens = new Map<string, DocRootTokenEntry>()

function sweepExpired(now: number): void {
  for (const [token, entry] of tokens) {
    if (entry.expiresAt <= now) tokens.delete(token)
  }
}

/**
 * Mint (or reuse) a root token for `dir`.
 *
 * Reuse policy: a live token for the same directory is refreshed and returned
 * again. Rationale — the URL is already on screen inside an <iframe>; rotating
 * on every reload of the same document would blank the preview for no security
 * gain (the capability is identical), and it keeps the map bounded to one entry
 * per distinct directory. Rotation still happens after expiry or window close.
 */
export function issueDocRootToken(dir: string, ttlMs: number = DOC_ROOT_TOKEN_TTL_MS): string {
  const now = Date.now()
  sweepExpired(now)
  for (const [token, entry] of tokens) {
    if (entry.dir === dir) {
      entry.expiresAt = now + ttlMs
      return token
    }
  }
  const token = randomBytes(18).toString('base64url')
  tokens.set(token, { dir, expiresAt: now + ttlMs })
  return token
}

/** Resolve a token to its directory; `null` for unknown/expired tokens. */
export function lookupDocRootToken(token: string, now: number = Date.now()): string | null {
  const entry = tokens.get(token)
  if (!entry) return null
  if (entry.expiresAt <= now) {
    tokens.delete(token)
    return null
  }
  return entry.dir
}

/** Drop every token (called when the last window closes). */
export function clearDocRootTokens(): void {
  tokens.clear()
}

/** Introspection for tests. */
export function docRootTokenCount(): number {
  return tokens.size
}
