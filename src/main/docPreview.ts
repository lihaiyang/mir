import * as fs from 'fs'
import { execFile } from 'child_process'
import { extname } from 'path'
import { promisify } from 'util'
import { protocol, net } from 'electron'
import { pathToFileURL } from 'url'
import mammoth from 'mammoth'
import {
  getDocumentPreviewKind,
  getPreviewMimeType,
  shouldServeInline
} from '@shared/docPreview'
import type { PreviewDocumentKind } from '@shared/docPreview'
import {
  DOC_PREVIEW_SCHEME,
  VDOC_URL_PREFIX,
  buildFilePreviewUrl,
  resolveVirtualDocTarget
} from './docPreviewUrl'

const execFileAsync = promisify(execFile)

export type { PreviewDocumentKind }
export { getDocumentPreviewKind, isPreviewableDocument } from '@shared/docPreview'
export { DOC_PREVIEW_SCHEME, buildFilePreviewUrl } from './docPreviewUrl'

export interface DocumentPreviewResult {
  /** Absent only when the format is not previewable at all (error branch). */
  kind?: PreviewDocumentKind
  filePath: string
  /**
   * Frame-served URL for `kind: 'pdf'` — kept for backwards compatibility with
   * older renderer builds / restored tabs. See also `previewUrl`.
   */
  pdfUrl?: string
  /** Frame-served URL for previews rendered inside an <iframe> (html). */
  previewUrl?: string
  /** For docx / doc: converted HTML string (never used for html — would be XSS) */
  html?: string
  /** Non-fatal conversion messages (e.g. mammoth warnings) */
  warnings?: string[]
  /** When preview generation fails or platform is unsupported */
  error?: string
}

let schemeRegistered = false
let protocolRegistered = false

export function registerDocPreviewScheme(): void {
  if (schemeRegistered) return
  schemeRegistered = true
  protocol.registerSchemesAsPrivileged([DOC_PREVIEW_SCHEME])
}

export function registerDocPreviewProtocol(): void {
  if (protocolRegistered) return
  protocolRegistered = true
  protocol.handle(DOC_PREVIEW_SCHEME.scheme, async (request) => {
    try {
      const url = new URL(request.url)
      let filePath: string | null = null

      if (url.pathname.startsWith(VDOC_URL_PREFIX)) {
        const resolved = resolveVirtualDocTarget(url.pathname)
        if (!resolved.ok) {
          return new Response(resolved.message, { status: resolved.status })
        }
        filePath = resolved.filePath
      } else {
        // Legacy form (`mir-file://local/<name>?path=<urlencoded abs>`) — kept
        // only so tabs restored from older builds keep working. The `path`
        // parameter is mandatory here: falling back to the raw pathname let any
        // document on this origin read arbitrary absolute paths
        // (`mir-file://local/etc/passwd`), because URL normalisation strips the
        // `/__vdoc/...` prefix from a plain `../..` traversal.
        filePath = url.searchParams.get('path')
      }

      if (!filePath || !fs.existsSync(filePath)) {
        return new Response('File not found', { status: 404 })
      }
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

  if (kind === 'pdf') {
    return {
      kind: 'pdf',
      filePath,
      pdfUrl: buildFilePreviewUrl(filePath)
    }
  }

  if (kind === 'html') {
    // Served over mir-file:// inside a sandboxed iframe — never `v-html`
    // (sanitizeTextutilHtml only strips <script>/<iframe>, so inline
    // `onclick=` handlers would survive and execute).
    return {
      kind: 'html',
      filePath,
      previewUrl: buildFilePreviewUrl(filePath)
    }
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
