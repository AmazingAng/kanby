/** How an attachment opens in the page, shared by the server and the board. */
export type AttachmentPreviewKind =
  | 'image'
  | 'pdf'
  | 'html'
  | 'markdown'
  | 'text';

const TYPE_PREVIEWS: Record<string, AttachmentPreviewKind> = {
  'image/jpeg': 'image',
  'image/png': 'image',
  'image/gif': 'image',
  'image/webp': 'image',
  'image/avif': 'image',
  'image/svg+xml': 'image',
  'application/pdf': 'pdf',
  'text/html': 'html',
  'text/markdown': 'markdown',
  'text/plain': 'text',
  'text/csv': 'text',
  'application/json': 'text',
};

const EXTENSION_PREVIEWS: Record<string, AttachmentPreviewKind> = {
  png: 'image',
  jpg: 'image',
  jpeg: 'image',
  gif: 'image',
  webp: 'image',
  avif: 'image',
  svg: 'image',
  pdf: 'pdf',
  html: 'html',
  htm: 'html',
  md: 'markdown',
  markdown: 'markdown',
  txt: 'text',
  log: 'text',
  csv: 'text',
  json: 'text',
};

/** Null when the attachment can only be downloaded. */
export function attachmentPreviewKind(
  name: string,
  contentType: string,
): AttachmentPreviewKind | null {
  const byType = TYPE_PREVIEWS[contentType.toLowerCase()];
  if (byType) return byType;
  const extension = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? '';
  return EXTENSION_PREVIEWS[extension] ?? null;
}

const ATTACHMENT_REFERENCE =
  /\battachment:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/gi;

/** Attachment IDs named as `attachment:<id>` in evidence text. */
export function attachmentReferences(values: Iterable<string>): string[] {
  const ids = new Set<string>();
  for (const value of values)
    for (const match of value.matchAll(ATTACHMENT_REFERENCE))
      ids.add(match[1]!.toLowerCase());
  return [...ids];
}

/** Splits evidence text into plain text, links and attachment references. */
export function evidenceParts(
  text: string,
): Array<
  | { kind: 'text'; value: string }
  | { kind: 'link'; value: string }
  | { kind: 'attachment'; id: string }
> {
  const pattern =
    /(attachment:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|https?:\/\/[^\s]+)/gi;
  const parts: ReturnType<typeof evidenceParts> = [];
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    const index = match.index ?? 0;
    if (index > last)
      parts.push({ kind: 'text', value: text.slice(last, index) });
    const value = match[0];
    parts.push(
      value.toLowerCase().startsWith('attachment:')
        ? { kind: 'attachment', id: value.slice(11).toLowerCase() }
        : { kind: 'link', value },
    );
    last = index + value.length;
  }
  if (last < text.length) parts.push({ kind: 'text', value: text.slice(last) });
  return parts;
}

/**
 * Self-contained reports (inline scripts, styles, data: images) run, but in an
 * opaque origin: no cookies, no requests, no navigation of the page around it.
 * Only Kanby itself may frame them.
 */
export const SANDBOXED_PREVIEW_POLICY = [
  'sandbox allow-scripts',
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  'img-src data: blob:',
  'font-src data:',
  'media-src data: blob:',
  "form-action 'none'",
  "base-uri 'none'",
  "frame-ancestors 'self'",
].join('; ');

/** PDF viewers do not run under a sandbox; they may still only be framed by Kanby. */
export const PDF_PREVIEW_POLICY = "frame-ancestors 'self'";

/** Preview requests set their own framing headers instead of the site-wide ones. */
export function isAttachmentPreviewRequest(url: URL) {
  return (
    (url.pathname === '/api/attachments' ||
      url.pathname === '/api/v1/attachments') &&
    url.searchParams.get('preview') === '1'
  );
}
