import {
  type AttachmentPurpose,
  countTaskAttachments,
  createTaskAttachment,
  database,
  MAX_ATTACHMENTS_PER_TASK,
  MAX_REPORT_BYTES_PER_TASK,
  type StoredTaskAttachment,
  type TaskAttachmentRecord,
  taskReportBytes,
} from '@/lib/db';
import { parseContentLength } from '@/lib/request-limits';
import {
  attachmentPreviewKind,
  type AttachmentPreviewKind,
  attachmentReferences,
  PDF_PREVIEW_POLICY,
  SANDBOXED_PREVIEW_POLICY,
} from '@/lib/attachment-preview';
import { attachmentStorage } from '@/lib/storage';

export { attachmentPreviewKind, attachmentReferences };

export { MAX_ATTACHMENTS_PER_TASK, MAX_REPORT_BYTES_PER_TASK };
export const MAX_ATTACHMENT_FILE_SIZE = 10 * 1024 * 1024;
const MAX_MULTIPART_OVERHEAD = 1024 * 1024;
const MAX_FILE_NAME_LENGTH = 240;
const SAFE_INLINE_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'image/avif',
]);

export function normalizedContentType(value: string) {
  const contentType = value.trim().toLowerCase();
  return contentType.length <= 120 &&
    /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(contentType)
    ? contentType
    : 'application/octet-stream';
}

export function attachmentContentDisposition(
  fileName: string,
  contentType: string,
) {
  const fallback =
    fileName
      .replace(/[^\x20-\x7e]/g, '_')
      .replace(/["\\]/g, '_')
      .slice(0, 120) || 'attachment';
  const behavior = SAFE_INLINE_TYPES.has(contentType.toLowerCase())
    ? 'inline'
    : 'attachment';
  return `${behavior}; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}

export type AttachmentFormResult =
  | { ok: true; form: FormData }
  | {
      ok: false;
      reason: 'form_required' | 'length_required' | 'too_large' | 'invalid';
    };

/** Validates the multipart envelope shared by every attachment upload route. */
export async function readAttachmentForm(
  request: Request,
): Promise<AttachmentFormResult> {
  if (
    !/^multipart\/form-data(?:\s*;|\s*$)/i.test(
      request.headers.get('content-type') ?? '',
    )
  )
    return { ok: false, reason: 'form_required' };
  const contentLength = parseContentLength(
    request.headers.get('content-length'),
  );
  if (contentLength === null) return { ok: false, reason: 'length_required' };
  if (contentLength > MAX_ATTACHMENT_FILE_SIZE + MAX_MULTIPART_OVERHEAD)
    return { ok: false, reason: 'too_large' };
  try {
    return { ok: true, form: await request.formData() };
  } catch {
    return { ok: false, reason: 'invalid' };
  }
}

export type AttachmentFileResult =
  | { ok: true; file: File }
  | { ok: false; reason: 'invalid' | 'too_large' };

export function attachmentFile(
  value: FormDataEntryValue | null,
): AttachmentFileResult {
  if (!(value instanceof File) || value.size === 0)
    return { ok: false, reason: 'invalid' };
  if (value.size > MAX_ATTACHMENT_FILE_SIZE)
    return { ok: false, reason: 'too_large' };
  if (!value.name || value.name.length > MAX_FILE_NAME_LENGTH)
    return { ok: false, reason: 'invalid' };
  return { ok: true, file: value };
}

/** Reads the optional `purpose` form field; anything else is invalid. */
export function attachmentPurpose(
  value: FormDataEntryValue | null,
): AttachmentPurpose | null {
  if (value === null || value === '' || value === 'file') return 'file';
  return value === 'report' ? 'report' : null;
}

/**
 * Stores the object and its database row. Returns null when the task already
 * holds the maximum number of files, or its reports would exceed their byte
 * budget; the object is removed in that case. A report with the name of an
 * earlier report becomes its next version.
 */
export async function storeTaskAttachment(input: {
  projectId: string;
  taskId: string;
  file: File;
  createdBy: string;
  purpose?: AttachmentPurpose;
  metadata?: Record<string, string>;
  miniScreenshot?: boolean;
}): Promise<TaskAttachmentRecord | null> {
  const purpose = input.purpose ?? 'file';
  if (
    purpose === 'report'
      ? (await taskReportBytes(input.taskId, input.projectId)) +
          input.file.size >
        MAX_REPORT_BYTES_PER_TASK
      : (await countTaskAttachments(input.taskId, input.projectId)) >=
        MAX_ATTACHMENTS_PER_TASK
  )
    return null;
  const objectKey = `${input.miniScreenshot ? 'mini/' : ''}${input.projectId}/${input.taskId}/${crypto.randomUUID()}`;
  const contentType = normalizedContentType(input.file.type);
  const bucket = attachmentStorage();
  await bucket.put(objectKey, input.file.stream(), {
    httpMetadata: { contentType },
    customMetadata: {
      ...input.metadata,
      taskId: input.taskId,
      uploadedBy: input.createdBy,
    },
  });
  try {
    const attachment = await createTaskAttachment({
      projectId: input.projectId,
      taskId: input.taskId,
      objectKey,
      fileName: input.file.name,
      contentType,
      size: input.file.size,
      createdBy: input.createdBy,
      purpose,
    });
    if (!attachment) await bucket.delete(objectKey);
    return attachment;
  } catch (error) {
    await bucket.delete(objectKey);
    throw error;
  }
}

export async function attachmentDownloadResponse(
  attachment: StoredTaskAttachment,
): Promise<Response | null> {
  const object = await attachmentStorage().get(attachment.objectKey);
  if (!object?.body) return null;
  return new Response(object.body, {
    headers: {
      'Content-Type': attachment.contentType || 'application/octet-stream',
      'Content-Length': String(object.size),
      'Content-Disposition': attachmentContentDisposition(
        attachment.name,
        attachment.contentType,
      ),
      'Cache-Control': 'private, max-age=300',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    },
  });
}

const PREVIEW_TYPES: Record<AttachmentPreviewKind, string | null> = {
  image: null,
  pdf: 'application/pdf',
  html: 'text/html; charset=utf-8',
  markdown: 'text/plain; charset=utf-8',
  text: 'text/plain; charset=utf-8',
};

/**
 * Serves an attachment for viewing in the page. HTML runs sandboxed, Markdown
 * and text arrive as plain text for the page to render. Returns null when the
 * attachment cannot be previewed; callers fall back to a download.
 */
export async function attachmentPreviewResponse(
  attachment: StoredTaskAttachment,
): Promise<Response | null> {
  const kind = attachmentPreviewKind(attachment.name, attachment.contentType);
  if (!kind) return null;
  const object = await attachmentStorage().get(attachment.objectKey);
  if (!object?.body) return null;
  const contentType =
    PREVIEW_TYPES[kind] ??
    (attachment.contentType.startsWith('image/')
      ? attachment.contentType
      : 'application/octet-stream');
  const fallback =
    attachment.name
      .replace(/[^\x20-\x7e]/g, '_')
      .replace(/["\\]/g, '_')
      .slice(0, 120) || 'attachment';
  return new Response(object.body, {
    headers: {
      'Content-Type': contentType,
      'Content-Length': String(object.size),
      'Content-Disposition': `inline; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(attachment.name)}`,
      'Cache-Control': 'private, max-age=300',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'SAMEORIGIN',
      'Content-Security-Policy':
        kind === 'pdf' ? PDF_PREVIEW_POLICY : SANDBOXED_PREVIEW_POLICY,
    },
  });
}

/** Referenced attachment IDs that do not belong to the card. */
export async function unknownAttachmentReferences(
  projectId: string,
  taskId: string,
  values: Iterable<string>,
): Promise<string[]> {
  const ids = attachmentReferences(values);
  if (!ids.length) return [];
  const rows = await database()
    .prepare(
      `SELECT id FROM task_attachments WHERE project_id = ? AND task_id = ? AND id IN (${ids.map(() => '?').join(', ')})`,
    )
    .bind(projectId, taskId, ...ids)
    .all<{ id: string }>();
  const found = new Set(rows.results.map((row) => row.id.toLowerCase()));
  return ids.filter((id) => !found.has(id));
}
