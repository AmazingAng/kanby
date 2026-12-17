import { TaskSubmissionError } from '@/lib/task-submissions';
import { attachmentStorage } from '@/lib/storage';
import {
  deleteTaskAttachment,
  getProjectRole,
  taskBelongsToProject,
} from '@/lib/db';
import {
  attachmentFile,
  readAttachmentForm,
  storeTaskAttachment,
} from '@/lib/attachments';
import {
  MiniError,
  miniBoundary,
  miniBody,
  miniJson,
  miniRateLimit,
  miniString,
  miniUser,
} from '@/lib/weixin-mini';

export const dynamic = 'force-dynamic';

// wx.uploadFile does not send a reliable content type: read the image type
// from the file's first bytes instead.
const signatures: Array<[string, string, (bytes: Uint8Array) => boolean]> = [
  ['image/png', 'png', (b) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e],
  ['image/jpeg', 'jpg', (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff],
  [
    'image/webp',
    'webp',
    (b) =>
      String.fromCharCode(...b.slice(0, 4)) === 'RIFF' &&
      String.fromCharCode(...b.slice(8, 12)) === 'WEBP',
  ],
  ['image/gif', 'gif', (b) => String.fromCharCode(...b.slice(0, 4)) === 'GIF8'],
];

function stamp(now: Date) {
  // Beijing time, matching the mini program's users.
  const local = new Date(now.getTime() + 8 * 3600 * 1000).toISOString();
  return local.slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
}

/** A screenshot from the mini program, stored as a report of the card. */
export async function POST(request: Request) {
  return miniBoundary(async () => {
    const user = await miniUser(request);
    await miniRateLimit(`write:${user.id}`, 60);
    const parsed = await readAttachmentForm(request);
    if (!parsed.ok)
      throw new MiniError(
        parsed.reason === 'too_large' ? 413 : 400,
        parsed.reason === 'too_large' ? '截图不能超过 10 MB' : '无效的上传内容',
      );
    const projectId = miniString(parsed.form.get('projectId'));
    const taskId = miniString(parsed.form.get('taskId'));
    if (
      !(await getProjectRole(projectId, user.id)) ||
      !(await taskBelongsToProject(taskId, projectId))
    )
      throw new MiniError(403, '没有此卡片的访问权限');
    const upload = attachmentFile(parsed.form.get('file'));
    if (!upload.ok)
      throw new MiniError(
        upload.reason === 'too_large' ? 413 : 400,
        upload.reason === 'too_large' ? '截图不能超过 10 MB' : '请选择截图',
      );
    const head = new Uint8Array(await upload.file.slice(0, 12).arrayBuffer());
    const kind = signatures.find(([, , matches]) => matches(head));
    if (!kind) throw new MiniError(415, '只能上传 PNG、JPEG、WebP 或 GIF 图片');
    const [type, extension] = kind;
    const suffix = crypto.randomUUID().slice(0, 4);
    const file = new File(
      [upload.file],
      `截图-${stamp(new Date())}-${suffix}.${extension}`,
      { type },
    );
    const attachment = await storeTaskAttachment({
      projectId,
      taskId,
      file,
      createdBy: user.id,
      purpose: 'report',
      miniScreenshot: true,
    });
    if (!attachment)
      throw new MiniError(409, '这张卡的验收报告和截图已超过 50 MB');
    return miniJson(
      { id: attachment.id, ref: `attachment:${attachment.id}` },
      201,
    );
  });
}

/** Compensate for a failed upload batch or check. The delete statement
 * restricts rollback to recent, unreferenced mini uploads by this user. */
export async function DELETE(request: Request) {
  return miniBoundary(async () => {
    const user = await miniUser(request);
    await miniRateLimit('rollback:' + user.id, 60);
    const body = await miniBody(request);
    const projectId = miniString(body.projectId);
    const taskId = miniString(body.taskId);
    const id = miniString(body.id);
    if (!(await getProjectRole(projectId, user.id)))
      throw new MiniError(403, '没有此项目的访问权限');
    try {
      const removed = await deleteTaskAttachment(id, projectId, {
        userId: user.id,
        taskId,
      });
      if (!removed) throw new MiniError(404, '截图不存在');
      await attachmentStorage().delete(removed.objectKey);
      return miniJson({ ok: true });
    } catch (error) {
      if (error instanceof TaskSubmissionError)
        throw new MiniError(error.status, error.message);
      throw error;
    }
  });
}
