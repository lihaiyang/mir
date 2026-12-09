/**
 * Helper for detecting document previewable file formats (.pdf, .docx, .doc).
 */
export type PreviewDocKind = 'pdf' | 'docx' | 'doc'

export function getPreviewDocKind(filePath: string): PreviewDocKind | null {
  if (!filePath) return null
  const lower = filePath.trim().toLowerCase()
  if (lower.endsWith('.pdf')) return 'pdf'
  if (lower.endsWith('.docx')) return 'docx'
  if (lower.endsWith('.doc')) return 'doc'
  return null
}

export function isPreviewableDocument(filePath: string): boolean {
  return getPreviewDocKind(filePath) !== null
}
