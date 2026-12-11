import * as fs from 'fs'
import { execFile } from 'child_process'
import { dirname, extname } from 'path'
import { promisify } from 'util'
import { protocol, net } from 'electron'
import { pathToFileURL } from 'url'
import mammoth from 'mammoth'
import {
  getDocumentPreviewKind,
  getPreviewMimeType,
  isFramePreviewKind,
  shouldServeInline
} from '@shared/docPreview'
import type { DocumentPreviewResult, PreviewDocumentKind } from '@shared/docPreview'
import {
  DOC_PREVIEW_SCHEME,
  buildFilePreviewUrl,
  resolveVirtualDocTarget
} from './docPreviewUrl'
import { issueDocRootToken, lookupDocRootToken } from './docPreviewTokens'

const execFileAsync = promisify(execFile)

export type { DocumentPreviewResult, PreviewDocumentKind }
export { getDocumentPreviewKind, isPreviewableDocument } from '@shared/docPreview'
export { DOC_PREVIEW_SCHEME, buildFilePreviewUrl } from './docPreviewUrl'
export { clearDocRootTokens } from './docPreviewTokens'

let protocolRegistered = false

/**
 * Electron-free helper used by the selftest: turn a previewable file into the
 * frame URL that `DocumentPreview.vue` will load, minting a root token for its
 * directory (the only place a token is ever issued).
 */
export function previewUrlForFile(filePath: string): string {
  return buildFilePreviewUrl(issueDocRootToken(dirname(filePath)), filePath)
}

export function registerDocPreviewProtocol(): void {
  if (protocolRegistered) return
  protocolRegistered = true
  // The scheme itself is registered (once, app-wide) by
  // `protocol.registerSchemesAsPrivileged([PLUGIN_SCHEME, DOC_PREVIEW_SCHEME])`
  // in index.ts — calling registerSchemesAsPrivileged again here would replace
  // that array and silently drop the plugin scheme.
  protocol.handle(DOC_PREVIEW_SCHEME.scheme, async (request) => {
    try {
      const url = new URL(request.url)
      // Only `__vdoc/<token>/<relative>` is served. There is deliberately no
      // `?path=<absolute>` form: accepting a caller-supplied absolute path let
      // any document on this origin read the whole filesystem.
      const resolved = await resolveVirtualDocTarget(url.pathname, lookupDocRootToken)
      if (!resolved.ok) {
        return new Response(resolved.message, { status: resolved.status })
      }
      const filePath = resolved.filePath
      const stat = await fs.promises.stat(filePath)
      if (!stat.isFile()) {
        return new Response('Not a file', { status: 400 })
      }

      const ext = extname(filePath).toLowerCase()
      const fileUrl = pathToFileURL(filePath).href
      const rangeHeader = request.headers.get('range')
      const upstream = await net.fetch(
        fileUrl,
        rangeHeader ? { headers: { range: rangeHeader } } : undefined
      )

      const contentType = getPreviewMimeType(filePath)
      if (!contentType) {
        // Unknown extension: pass the upstream response through untouched.
        return upstream
      }
      const headers = new Headers(upstream.headers)
      headers.set('content-type', contentType)
      if (shouldServeInline(filePath)) {
        headers.set('content-disposition', 'inline')
      }
      return new Response(upstream.body, {
        status: upstream.status,
        statusText: upstream.statusText,
        headers
      })
    } catch (err) {
      return new Response(err instanceof Error ? err.message : String(err), { status: 500 })
    }
  })
}

/**
 * Extract the <body> inner HTML from a full HTML document produced by `textutil`,
 * preserving any inline `<style>` tags so formatting stays readable.
 */
function sanitizeTextutilHtml(rawHtml: string): string {
  const styleMatches = rawHtml.match(/<style[^>]*>[\s\S]*?<\/style>/gi) ?? []
  const bodyMatch = rawHtml.match(/<body[^>]*>([\s\S]*?)<\/body>/i)
  const bodyInner = bodyMatch ? bodyMatch[1] : rawHtml
  // Strip any script/meta/link tags defensively
  const cleanedBody = bodyInner
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<iframe[^>]*>[\s\S]*?<\/iframe>/gi, '')
  const cleanedStyles = styleMatches
    .map((s) =>
      // Scope generic body/html/p rules loosely or drop `body { ... }` margin overrides
      s.replace(/\b(html|body)\s*\{[^}]*\}/gi, '')
    )
    .join('\n')
  return `${cleanedStyles}\n${cleanedBody}`.trim()
}

export async function loadDocumentPreview(filePath: string): Promise<DocumentPreviewResult> {
  const kind = getDocumentPreviewKind(filePath)
  if (!kind) {
    // Unreachable from the renderer (it gates on the same shared whitelist),
    // kept for defensive parity with older IPC callers.
    return {
      filePath,
      error: 'Unsupported document format'
    }
  }

  if (!filePath || !fs.existsSync(filePath)) {
    return {
      kind,
      filePath,
      error: `File not found: ${filePath}`
    }
  }

  if (isFramePreviewKind(kind)) {
    // pdf + html are served as live documents; a root token is minted only here,
    // after the file was confirmed to exist and to be previewable.
    const previewUrl = previewUrlForFile(filePath)
    return kind === 'pdf'
      ? { kind, filePath, pdfUrl: previewUrl, previewUrl }
      : { kind, filePath, previewUrl }
  }

  if (kind === 'docx') {
    try {
      const result = await mammoth.convertToHtml(
        { path: filePath },
        {
          convertImage: mammoth.images.dataUri
        }
      )
      const warnings = (result.messages || [])
        .map((m) => m.message)
        .filter((m) => Boolean(m))
      return {
        kind: 'docx',
        filePath,
        html: result.value,
        ...(warnings.length > 0 ? { warnings } : {})
      }
    } catch (err) {
      return {
        kind: 'docx',
        filePath,
        error: err instanceof Error ? err.message : String(err)
      }
    }
  }

  // kind === 'doc'
  if (process.platform !== 'darwin') {
    return {
      kind: 'doc',
      filePath,
      error: 'LEGACY_DOC_UNSUPPORTED_PLATFORM'
    }
  }

  try {
    const { stdout } = await execFileAsync(
      'textutil',
      ['-convert', 'html', '-stdout', filePath],
      {
        maxBuffer: 32 * 1024 * 1024,
        timeout: 30_000
      }
    )
    const html = sanitizeTextutilHtml(stdout)
    return {
      kind: 'doc',
      filePath,
      html
    }
  } catch (err) {
    return {
      kind: 'doc',
      filePath,
      error: err instanceof Error ? err.message : String(err)
    }
  }
}
