import {
  abortIdempotentRequest,
  authenticateAgent,
  beginIdempotentRequest,
  completeIdempotentRequest,
  recordAgentUpdate,
  resolveAgentTask,
} from '@/lib/agent';
import {
  attachmentDownloadResponse,
  attachmentFile,
  attachmentPreviewResponse,
  attachmentPurpose,
  MAX_ATTACHMENT_FILE_SIZE,
  MAX_ATTACHMENTS_PER_TASK,
  MAX_REPORT_BYTES_PER_TASK,
  readAttachmentForm,
  storeTaskAttachment,
} from '@/lib/attachments';
import {
  getTaskAttachment,
  listTaskAttachments,
  taskBelongsToProject,
  type TaskAttachmentRecord,
} from '@/lib/db';

export const dynamic = 'force-dynamic';

const noStore = { 'Cache-Control': 'no-store' };

function fail(code: string, message: string, status: number) {
  return Response.json(
    { ok: false, error: { code, message } },
    { status, headers: noStore },
  );
}

const formErrors = {
  form_required: [
    'form_data_required',
    'Content-Type must be multipart/form-data',
    415,
  ],
  length_required: [
    'content_length_required',
    'Content-Length is required',
    411,
  ],
  too_large: [
    'file_too_large',
    `Attachments must be at most ${MAX_ATTACHMENT_FILE_SIZE / 1024 / 1024} MB`,
    413,
  ],
  invalid: ['invalid_form', 'Request body must be valid form data', 400],
} as const;

function formFailure(reason: keyof typeof formErrors) {
  const [code, message, status] = formErrors[reason];
  return fail(code, message, status);
}

/** Agent-facing attachment shape: downloads go through the token-authenticated route. */
function agentAttachment(attachment: TaskAttachmentRecord) {
  return {
    id: attachment.id,
    name: attachment.name,
    contentType: attachment.contentType,
    size: attachment.size,
    createdAt: attachment.createdAt,
    url: `/api/v1/attachments?id=${encodeURIComponent(attachment.id)}`,
    purpose: attachment.purpose,
    ...(attachment.purpose === 'report'
      ? { version: attachment.version, latest: attachment.latest }
      : {}),
    /** Put this in evidence to link the attachment. */
    ref: `attachment:${attachment.id}`,
  };
}

function idempotencyKey(request: Request) {
  const value = request.headers.get('idempotency-key')?.trim() ?? '';
  return value.length >= 8 && value.length <= 128 ? value : null;
}

async function fileDigest(file: File) {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    await file.arrayBuffer(),
  );
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

export async function GET(request: Request) {
  const auth = await authenticateAgent(request, 'task:read');
  if (!auth)
    return fail(
      'unauthorized',
      'Invalid, expired, or insufficiently scoped Agent Token',
      401,
    );
  const params = new URL(request.url).searchParams;
  const attachmentId = params.get('id')?.trim() ?? '';
  if (attachmentId) {
    const attachment = await getTaskAttachment(attachmentId);
    if (!attachment || attachment.projectId !== auth.projectId)
      return fail('not_found', 'Attachment was not found', 404);
    if (params.get('preview') === '1') {
      const preview = await attachmentPreviewResponse(attachment);
      if (preview) return preview;
    }
    return (
      (await attachmentDownloadResponse(attachment)) ??
      fail('not_found', 'Attachment content was not found', 404)
    );
  }
  const reference = params.get('task')?.trim() ?? '';
  if (!reference)
    return fail('invalid_request', 'Pass task=<ref> or id=<attachment>', 400);
  const taskId = await resolveAgentTask(auth.projectId, reference);
  if (!taskId)
    return fail(
      'not_found',
      'Task reference was not found or is ambiguous',
      404,
    );
  const attachments = await listTaskAttachments(taskId, auth.projectId);
  return Response.json(
    { ok: true, data: attachments.map(agentAttachment) },
    { headers: noStore },
  );
}

export async function POST(request: Request) {
  const auth = await authenticateAgent(request, 'task:write');
  if (!auth)
    return fail(
      'unauthorized',
      'Invalid, expired, or insufficiently scoped Agent Token',
      401,
    );
  const parsed = await readAttachmentForm(request);
  if (!parsed.ok) return formFailure(parsed.reason);
  const taskValue = parsed.form.get('task');
  const reference = typeof taskValue === 'string' ? taskValue.trim() : '';
  if (!reference) return fail('invalid_task', 'Task ref is required', 400);
  const purpose = attachmentPurpose(parsed.form.get('purpose'));
  if (!purpose)
    return fail('invalid_purpose', 'Purpose must be file or report', 400);
  const file = attachmentFile(parsed.form.get('file'));
  if (!file.ok)
    return file.reason === 'too_large'
      ? formFailure('too_large')
      : fail(
          'invalid_attachment',
          'A non-empty file with a name of at most 240 characters is required',
          400,
        );
  const taskId = await resolveAgentTask(auth.projectId, reference);
  if (!taskId || !(await taskBelongsToProject(taskId, auth.projectId)))
    return fail(
      'not_found',
      'Task reference was not found, is ambiguous, or is archived',
      404,
    );
  // Evidence is not code work: reviewers may attach files while another
  // Agent Token holds the claim.

  const key = idempotencyKey(request);
  const idempotency = key
    ? await beginIdempotentRequest(
        auth.tokenId,
        key,
        'attachment:upload',
        JSON.stringify({
          taskId,
          name: file.file.name,
          type: file.file.type,
          purpose,
          size: file.file.size,
          sha256: await fileDigest(file.file),
        }),
      )
    : ({ kind: 'none' } as const);
  if (idempotency.kind === 'cached')
    return Response.json(idempotency.response, {
      status: idempotency.status,
      headers: noStore,
    });
  if (idempotency.kind === 'conflict')
    return fail(
      'idempotency_conflict',
      'Idempotency key was used for another operation or payload',
      409,
    );
  if (idempotency.kind === 'outcome_unknown')
    return fail(
      'idempotency_outcome_unknown',
      'Check whether the original attachment exists before issuing another upload',
      409,
    );
  if (idempotency.kind === 'in_progress')
    return fail(
      'idempotency_in_progress',
      'A request with this idempotency key is still in progress',
      409,
    );

  const attachment = await storeTaskAttachment({
    projectId: auth.projectId,
    taskId,
    file: file.file,
    createdBy: auth.userId,
    purpose,
    metadata: { agentTokenId: auth.tokenId },
  });
  if (!attachment) {
    if (idempotency.kind === 'acquired')
      await abortIdempotentRequest(idempotency.reservation);
    return purpose === 'report'
      ? fail(
          'report_limit',
          `Reports on a task can total at most ${MAX_REPORT_BYTES_PER_TASK / 1024 / 1024} MB, including earlier versions; delete old versions to make room`,
          409,
        )
      : fail(
          'attachment_limit',
          `A task can have at most ${MAX_ATTACHMENTS_PER_TASK} attachments; reports (--report) do not count`,
          409,
        );
  }
  const response = { ok: true, data: agentAttachment(attachment) };
  if (idempotency.kind === 'acquired')
    await completeIdempotentRequest(idempotency.reservation, response, 201);
  await recordAgentUpdate(
    auth,
    taskId,
    'attached',
    `上传附件 ${attachment.name}`,
    {
      attachmentId: attachment.id,
      name: attachment.name,
      size: attachment.size,
      contentType: attachment.contentType,
      purpose: attachment.purpose,
      ...(attachment.version ? { version: attachment.version } : {}),
    },
  );
  return Response.json(response, { status: 201, headers: noStore });
}
