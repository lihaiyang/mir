/**
 * Renderer-side wrapper around the shared document-preview whitelist
 * (`.pdf`, `.docx`, `.doc`, `.html`, `.htm`, `.svg`).
 *
 * The authoritative list lives in `src/shared/docPreview.ts` so the main
 * process, the renderer and the IPC typings cannot drift apart. This module
 * only re-exports it under the names the renderer already imports.
 */
export type { PreviewDocumentKind } from '@shared/docPreview'
export {
  PREVIEW_DOC_KIND_MAP,
  getDocumentPreviewKind,
  isHtmlDocument,
  isSvgDocument,
  isSourceWithPreviewDocument,
  isPreviewableDocument,
  isFramePreviewKind
} from '@shared/docPreview'
