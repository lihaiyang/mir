/**
 * Renderer-side wrapper around the shared document-preview whitelist
 * (`.pdf`, `.docx`, `.doc`, `.html`, `.htm`).
 *
 * The authoritative list lives in `src/shared/docPreview.ts` so the main
 * process, the renderer and the IPC typings cannot drift apart. This module
 * only re-exports it under the names the renderer already imports.
 */
export type { PreviewDocumentKind } from '@shared/docPreview'
export {
  PREVIEW_DOC_KIND_MAP,
  getDocumentPreviewKind,
  isPreviewableDocument,
  isFramePreviewKind
} from '@shared/docPreview'

/** @deprecated Use `getDocumentPreviewKind` from `@shared/docPreview`. */
export { getDocumentPreviewKind as getPreviewDocKind } from '@shared/docPreview'
