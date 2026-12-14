import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { GET, POST } from '@/app/api/v1/attachments/route';
import { PATCH } from '@/app/api/v1/tasks/route';
import { NextRequest } from 'next/server';

import { proxy } from '@/proxy';
import {
  attachmentPreviewKind,
  attachmentReferences,
  evidenceParts,
} from '@/lib/attachment-preview';
import {
  createTaskAttachment,
  getTask,
  MAX_ATTACHMENTS_PER_TASK,
  MAX_REPORT_BYTES_PER_TASK,
} from '@/lib/db';

import { createMigratedDatabase, type TestD1Database } from './support/d1';
import {
  agentRequest,
  configureEnvironment,
  origin,
  seedAgentToken,
  seedProject,
  seedTask,
} from './support/fixtures';

const tokenId = '11111111-1111-4111-8111-111111111111';
const tokenSecret = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMN';
const taskId = 'task-00000001';

class MemoryBucket {
  objects = new Map<string, ArrayBuffer>();

  async put(key: string, value: ReadableStream) {
    const bytes = await new Response(value).arrayBuffer();
    this.objects.set(key, bytes);
    return { key, size: bytes.byteLength };
  }

  async get(key: string) {
    const bytes = this.objects.get(key);
    return bytes
      ? { body: new Response(bytes).body, size: bytes.byteLength }
      : null;
  }

  async delete(key: string) {
    this.objects.delete(key);
  }
}

async function upload(
  token: string,
  file: File,
  purpose?: string,
  key?: string,
) {
  const form = new FormData();
  form.append('task', taskId);
  form.append('file', file);
  if (purpose !== undefined) form.append('purpose', purpose);
  const encoded = new Request(`${origin}/api/v1/attachments`, {
    method: 'POST',
    body: form,
  });
  const body = await encoded.arrayBuffer();
  return POST(
    new Request(`${origin}/api/v1/attachments`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': encoded.headers.get('content-type') ?? '',
        'Content-Length': String(body.byteLength),
        ...(key ? { 'Idempotency-Key': key } : {}),
      },
      body,
    }),
  );
}

type Uploaded = {
  id: string;
  name: string;
  purpose: string;
  version?: number;
  latest?: boolean;
  ref: string;
};

async function uploaded(response: Response) {
  expect(response.status).toBe(201);
  return ((await response.json()) as { data: Uploaded }).data;
}

describe('Acceptance reports', () => {
  let database: TestD1Database;
  let bucket: MemoryBucket;
  let token: string;

  beforeEach(() => {
    database = createMigratedDatabase();
    configureEnvironment(database);
    bucket = new MemoryBucket();
    Object.assign(env, { ATTACHMENTS: bucket });
    seedProject(database);
    seedTask(database, { id: taskId });
    token = seedAgentToken(database, tokenId, tokenSecret, 'agent-one');
  });

  afterEach(() => {
    database.close();
    delete (env as Record<string, unknown>).ATTACHMENTS;
  });

  it('versions reports by name outside the ten-file limit', async () => {
    for (let index = 0; index < MAX_ATTACHMENTS_PER_TASK; index += 1)
      await createTaskAttachment({
        projectId: 'project-1',
        taskId,
        objectKey: `file-${index}`,
        fileName: `file-${index}.txt`,
        contentType: 'text/plain',
        size: 1,
        createdBy: 'user-1',
      });
    expect((await upload(token, new File(['x'], 'one-more.txt'))).status).toBe(
      409,
    );

    const first = await uploaded(
      await upload(
        token,
        new File(['<p>v1</p>'], 'e2e.html', { type: 'text/html' }),
        'report',
      ),
    );
    expect(first).toMatchObject({
      name: 'e2e.html',
      purpose: 'report',
      version: 1,
      latest: true,
      ref: `attachment:${first.id}`,
    });
    const second = await uploaded(
      await upload(
        token,
        new File(['<p>v2</p>'], 'e2e.html', { type: 'text/html' }),
        'report',
      ),
    );
    expect(second).toMatchObject({ version: 2, latest: true });

    const listed = await GET(
      new Request(`${origin}/api/v1/attachments?task=${taskId}`, {
        headers: { Authorization: `Bearer ${token}` },
      }),
    );
    const { data } = (await listed.json()) as { data: Uploaded[] };
    expect(data.filter((item) => item.purpose === 'file')).toHaveLength(10);
    expect(data.find((item) => item.id === first.id)).toMatchObject({
      version: 1,
      latest: false,
    });

    const activity = database.sqlite
      .prepare(
        "SELECT metadata FROM task_events WHERE task_id = ? AND kind = 'agent.attached' ORDER BY created_at",
      )
      .all(taskId) as Array<{ metadata: string }>;
    expect(
      activity.map((event) => JSON.parse(event.metadata) as object),
    ).toEqual([
      expect.objectContaining({ purpose: 'report', name: 'e2e.html' }),
      expect.objectContaining({ purpose: 'report', version: 2 }),
    ]);
  });

  it('caps every report version of a card at 50 MB together', async () => {
    await createTaskAttachment({
      projectId: 'project-1',
      taskId,
      objectKey: 'big-report',
      fileName: 'big.html',
      contentType: 'text/html',
      size: MAX_REPORT_BYTES_PER_TASK - 4,
      createdBy: 'user-1',
      purpose: 'report',
    });
    const full = await upload(token, new File(['12345'], 'r.md'), 'report');
    expect(full.status).toBe(409);
    expect(
      ((await full.json()) as { error: { code: string } }).error.code,
    ).toBe('report_limit');
    expect(bucket.objects.size).toBe(0);
    expect(
      (await upload(token, new File(['1234'], 'r.md'), 'report')).status,
    ).toBe(201);
    expect(
      (await upload(token, new File(['x'], 'x.md'), 'summary')).status,
    ).toBe(400);
  });

  it('previews HTML sandboxed and Markdown as text, and downloads the rest', async () => {
    const html = await uploaded(
      await upload(
        token,
        new File(['<script>1</script>'], 'r.html', { type: 'text/html' }),
        'report',
      ),
    );
    const markdown = await uploaded(
      await upload(
        token,
        new File(['# ok'], 'r.md', { type: 'application/octet-stream' }),
        'report',
      ),
    );
    const archive = await uploaded(
      await upload(
        token,
        new File(['zip'], 'r.zip', { type: 'application/zip' }),
        'report',
      ),
    );
    const view = (id: string, preview = true) =>
      GET(
        new Request(
          `${origin}/api/v1/attachments?id=${id}${preview ? '&preview=1' : ''}`,
          { headers: { Authorization: `Bearer ${token}` } },
        ),
      );

    const htmlView = await view(html.id);
    expect(htmlView.headers.get('content-type')).toBe(
      'text/html; charset=utf-8',
    );
    expect(htmlView.headers.get('content-disposition')).toMatch(/^inline;/);
    const policy = htmlView.headers.get('content-security-policy') ?? '';
    expect(policy).toContain('sandbox allow-scripts');
    expect(policy).not.toContain('allow-same-origin');
    expect(policy).toContain("default-src 'none'");
    expect(policy).toContain("frame-ancestors 'self'");
    expect(htmlView.headers.get('x-frame-options')).toBe('SAMEORIGIN');
    expect(await htmlView.text()).toBe('<script>1</script>');

    const htmlDownload = await view(html.id, false);
    expect(htmlDownload.headers.get('content-disposition')).toMatch(
      /^attachment;/,
    );
    expect(htmlDownload.headers.get('x-frame-options')).toBe('DENY');

    const markdownView = await view(markdown.id);
    expect(markdownView.headers.get('content-type')).toBe(
      'text/plain; charset=utf-8',
    );
    expect(await markdownView.text()).toBe('# ok');

    const archiveView = await view(archive.id);
    expect(archiveView.headers.get('content-disposition')).toMatch(
      /^attachment;/,
    );
  });

  it('links reports as evidence without making the delivery stale', async () => {
    const report = await uploaded(
      await upload(token, new File(['# ok'], 'e2e.md'), 'report'),
    );
    const missing = await PATCH(
      agentRequest(
        token,
        {
          id: taskId,
          action: 'evidence.add',
          evidence: 'attachment:99999999-9999-4999-8999-999999999999',
        },
        'evidence-missing-1',
      ),
    );
    expect(missing.status).toBe(400);
    expect(
      ((await missing.json()) as { error: { code: string } }).error.code,
    ).toBe('unknown_attachment');

    const submitted = await PATCH(
      agentRequest(
        token,
        {
          id: taskId,
          action: 'submit',
          to: 'owner',
          evidence: [`E2E ${report.ref}`],
        },
        'submit-report-1',
      ),
    );
    expect(submitted.status).toBe(200);
    expect((await getTask('project-1', taskId))?.submission).toMatchObject({
      state: 'pending',
      evidence: [`E2E ${report.ref}`],
    });

    await uploaded(await upload(token, new File(['# v2'], 'e2e.md'), 'report'));
    expect((await getTask('project-1', taskId))?.submission?.state).toBe(
      'pending',
    );
    await uploaded(await upload(token, new File(['log'], 'run.log')));
    expect((await getTask('project-1', taskId))?.submission?.state).toBe(
      'stale',
    );
  });

  it('leaves framing headers of attachment previews to the route', () => {
    const preview = proxy(
      new NextRequest(`${origin}/api/attachments?id=x&preview=1`),
    );
    expect(preview.headers.get('content-security-policy')).toBeNull();
    expect(preview.headers.get('x-frame-options')).toBeNull();
    for (const path of [
      '/api/attachments?id=x',
      '/api/v1/attachments?id=x&preview=0',
      '/api/tasks?preview=1',
    ]) {
      const response = proxy(new NextRequest(`${origin}${path}`));
      expect(response.headers.get('content-security-policy')).toContain(
        "frame-ancestors 'none'",
      );
      expect(response.headers.get('x-frame-options')).toBe('DENY');
    }
  });

  it('splits evidence into text, links and attachment references', () => {
    const id = '0f0e0d0c-0b0a-4908-8706-050403020100';
    expect(evidenceParts(`E2E attachment:${id} see https://ci.test/1`)).toEqual(
      [
        { kind: 'text', value: 'E2E ' },
        { kind: 'attachment', id },
        { kind: 'text', value: ' see ' },
        { kind: 'link', value: 'https://ci.test/1' },
      ],
    );
    expect(attachmentPreviewKind('notes.MD', 'application/octet-stream')).toBe(
      'markdown',
    );
    expect(attachmentPreviewKind('a.zip', 'application/zip')).toBeNull();
  });

  it('finds attachment references inside evidence text', () => {
    const id = '0f0e0d0c-0b0a-4908-8706-050403020100';
    expect(
      attachmentReferences([`see attachment:${id}.`, 'attachment:nope', id]),
    ).toEqual([id]);
  });

  it('uploads --report files and links them when submitting through the CLI', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'kanby-report-cli-'));
    let server: Server | undefined;
    const port = await new Promise<number>((resolve) => {
      server = createServer((incoming, outgoing) => {
        const chunks: Buffer[] = [];
        incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
        incoming.on('end', async () => {
          const headers = new Headers();
          for (const [name, value] of Object.entries(incoming.headers))
            if (typeof value === 'string') headers.set(name, value);
          const request = new Request(`${origin}${incoming.url}`, {
            method: incoming.method,
            headers,
            body: incoming.method === 'GET' ? undefined : Buffer.concat(chunks),
          });
          const handler = incoming.url?.startsWith('/api/v1/tasks')
            ? PATCH
            : incoming.method === 'POST'
              ? POST
              : GET;
          const response = await handler(request);
          outgoing.writeHead(
            response.status,
            Object.fromEntries(response.headers.entries()),
          );
          outgoing.end(Buffer.from(await response.arrayBuffer()));
        });
      }).listen(0, '127.0.0.1', () => {
        const address = server!.address();
        resolve(typeof address === 'object' && address ? address.port : 0);
      });
    });
    const environment = {
      ...process.env,
      XDG_CONFIG_HOME: workspace,
      KANBY_TOKEN: token,
      KANBY_URL: `http://127.0.0.1:${port}`,
    };
    try {
      const source = join(workspace, 'e2e.html');
      writeFileSync(source, '<h1>pass</h1>');
      const result = await runCli(
        [
          'task',
          'submit',
          taskId,
          '--to',
          'owner',
          '--evidence',
          'CI green',
          '--report',
          source,
        ],
        environment,
        workspace,
      );
      expect(result.status).toBe(0);
      expect(result.stderr).toMatch(
        /^Uploaded report e2e\.html v1 \(attachment:[0-9a-f-]{36}\)/,
      );
      const submission = (await getTask('project-1', taskId))?.submission;
      expect(submission?.state).toBe('pending');
      const ref = submission?.evidence.find((entry) =>
        entry.startsWith('attachment:'),
      );
      expect(submission?.evidence).toContain('CI green');
      const row = database.sqlite
        .prepare(
          'SELECT file_name, purpose, content_type FROM task_attachments',
        )
        .get() as { file_name: string; purpose: string; content_type: string };
      expect(row).toEqual({
        file_name: 'e2e.html',
        purpose: 'report',
        content_type: 'text/html',
      });
      expect(ref).toBeDefined();

      const unknown = await runCli(
        [
          'task',
          'evidence',
          'add',
          taskId,
          'attachment:99999999-9999-4999-8999-999999999999',
          '--report',
          source,
        ],
        environment,
        workspace,
      );
      expect(unknown.status).not.toBe(0);
      expect(unknown.stderr).toContain('retry with --evidence attachment:');
    } finally {
      await new Promise<void>((resolve, reject) =>
        server!.close((error) => (error ? reject(error) : resolve())),
      );
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});

function runCli(
  arguments_: string[],
  environment: NodeJS.ProcessEnv,
  cwd: string,
) {
  const cli = join(process.cwd(), 'packages/cli/bin/kanby.js');
  return new Promise<{ status: number | null; stdout: string; stderr: string }>(
    (resolve, reject) => {
      const child = spawn(process.execPath, [cli, ...arguments_], {
        env: environment,
        cwd,
      });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
      child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));
      child.on('error', reject);
      child.on('close', (status) => resolve({ status, stdout, stderr }));
    },
  );
}
