import * as fs from 'fs'
import { execFile } from 'child_process'
import { basename, extname } from 'path'
import { promisify } from 'util'
import { protocol, net } from 'electron'
import { pathToFileURL } from 'url'
import mammoth from 'mammoth'

const execFileAsync = promisify(execFile)

export type PreviewDocumentKind = 'pdf' | 'docx' | 'doc'

export interface DocumentPreviewResult {
  kind: PreviewDocumentKind
  filePath: string
  /** For pdf: safe custom protocol URL (mir-file://local/...) */
  pdfUrl?: string
  /** For docx / doc: converted HTML string */
  html?: string
  /** Non-fatal conversion messages (e.g. mammoth warnings) */
  warnings?: string[]
  /** When preview generation fails or platform is unsupported */
  error?: string
}

export const DOC_PREVIEW_SCHEME = {
  scheme: 'mir-file',
  privileges: {
    standard: true,
    secure: true,
    supportFetchAPI: true,
    corsEnabled: true,
    stream: true
  }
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
      const rawPath = url.searchParams.get('path')
      const filePath = rawPath ?? decodeURIComponent(url.pathname)
      if (!filePath || !fs.existsSync(filePath)) {
        return new Response('File not found', { status: 404 })
      }
      const stat = await fs.promises.stat(filePath)
      if (!stat.isFile()) {
        return new Response('Not a file', { status: 400 })
      }
      const fileUrl = pathToFileURL(filePath).href
      const rangeHeader = request.headers.get('range')
      const upstream = await net.fetch(
        fileUrl,
        rangeHeader ? { headers: { range: rangeHeader } } : undefined
      )
      if (extname(filePath).toLowerCase() === '.pdf') {
        const headers = new Headers(upstream.headers)
        headers.set('content-type', 'application/pdf')
        headers.set('content-disposition', 'inline')
        return new Response(upstream.body, {
          status: upstream.status,
          statusText: upstream.statusText,
          headers
        })
      }
      return upstream
    } catch (err) {
      return new Response(err instanceof Error ? err.message : String(err), { status: 500 })
    }
  })
}

export function buildPdfPreviewUrl(filePath: string): string {
  const fileName = encodeURIComponent(basename(filePath) || 'document.pdf')
  return `${DOC_PREVIEW_SCHEME.scheme}://local/${fileName}?path=${encodeURIComponent(filePath)}`
}

export function getDocumentPreviewKind(filePath: string): PreviewDocumentKind | null {
  const ext = extname(filePath).toLowerCase()
  if (ext === '.pdf') return 'pdf'
  if (ext === '.docx') return 'docx'
  if (ext === '.doc') return 'doc'
  return null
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
    return {
      kind: 'pdf',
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
      pdfUrl: buildPdfPreviewUrl(filePath)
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
