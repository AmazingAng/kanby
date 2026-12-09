import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

import fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vitest';

const cli = join(process.cwd(), 'packages/cli/bin/kanby.js');
const cliPackage = JSON.parse(
  readFileSync(join(process.cwd(), 'packages/cli/package.json'), 'utf8'),
) as { version: string };
const temporaryDirectories: string[] = [];

function runCli(arguments_: string[], environment: NodeJS.ProcessEnv) {
  return new Promise<{ status: number | null; stdout: string; stderr: string }>(
    (resolve, reject) => {
      const child = spawn(process.execPath, [cli, ...arguments_], {
        env: environment,
      });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8').on('data', (chunk) => {
        stdout += chunk;
      });
      child.stderr.setEncoding('utf8').on('data', (chunk) => {
        stderr += chunk;
      });
      child.on('error', reject);
      child.on('close', (status) => resolve({ status, stdout, stderr }));
    },
  );
}

function temporaryConfigRoot() {
  const path = mkdtempSync(join(tmpdir(), 'kanby-cli-test-'));
  temporaryDirectories.push(path);
  return path;
}

afterEach(() => {
  for (const path of temporaryDirectories.splice(0))
    rmSync(path, { recursive: true, force: true });
});

describe('Kanby CLI credential contract', () => {
  it('prints the release version', () => {
    const result = spawnSync(process.execPath, [cli, '--version'], {
      encoding: 'utf8',
    });

    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe(cliPackage.version);
  });

  it('warns once on stderr when the server documents a newer CLI', async () => {
    const seen: string[] = [];
    let server: Server | undefined;
    let latest = '99.0.0';
    const port = await new Promise<number>((resolve) => {
      server = createServer((request, response) => {
        seen.push(request.url ?? '');
        response.writeHead(200, {
          'Content-Type': 'application/json',
          'Kanby-Cli-Version': latest,
        });
        response.end(JSON.stringify({ ok: true, data: [] }));
      }).listen(0, '127.0.0.1', () => {
        const address = server!.address();
        resolve(typeof address === 'object' && address ? address.port : 0);
      });
    });
    const environment = {
      ...process.env,
      XDG_CONFIG_HOME: temporaryConfigRoot(),
      KANBY_TOKEN: `kby_${'v'.repeat(48)}`,
      KANBY_URL: `http://127.0.0.1:${port}`,
    };
    try {
      const outdated = await runCli(['task', 'list', '--json'], environment);
      expect(outdated.status).toBe(0);
      expect(JSON.parse(outdated.stdout)).toEqual([]);
      expect(outdated.stderr.match(/server documents 99\.0\.0/g)).toHaveLength(
        1,
      );
      expect(outdated.stderr).toContain('npm install --global ./packages/cli');

      for (const value of [cliPackage.version, '0.1.0', 'not-a-version']) {
        latest = value;
        const quiet = await runCli(['task', 'list', '--json'], environment);
        expect(quiet.status).toBe(0);
        expect(quiet.stderr).toBe('');
      }
    } finally {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    expect(seen.length).toBeGreaterThan(0);
  });

  it('documents the accepted task tags', () => {
    const result = spawnSync(process.execPath, [cli, '--help'], {
      encoding: 'utf8',
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('--tag 产品|设计|代码|增长');
  });

  it('uses exit code 2 when no credential is configured', () => {
    const result = spawnSync(
      process.execPath,
      [cli, 'task', 'list', '--json'],
      {
        env: {
          ...process.env,
          XDG_CONFIG_HOME: temporaryConfigRoot(),
          KANBY_TOKEN: '',
        },
        encoding: 'utf8',
      },
    );

    expect(result.status).toBe(2);
    expect(JSON.parse(result.stderr)).toMatchObject({
      ok: false,
      error: { status: 401 },
    });
  });

  it('does not replace a working credential when login validation fails', async () => {
    const configRoot = temporaryConfigRoot();
    const configDirectory = join(configRoot, 'kanby');
    const configPath = join(configDirectory, 'config.json');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(configDirectory, { recursive: true });
    writeFileSync(
      configPath,
      JSON.stringify({
        token: 'kby_working_token',
        url: 'https://existing.test',
      }),
      { mode: 0o600 },
    );

    let server: Server | undefined;
    const port = await new Promise<number>((resolve) => {
      server = createServer((_request, response) => {
        response.writeHead(401, { 'Content-Type': 'application/json' });
        response.end(
          JSON.stringify({ ok: false, error: { message: 'Rejected' } }),
        );
      }).listen(0, '127.0.0.1', () => {
        const address = server!.address();
        resolve(typeof address === 'object' && address ? address.port : 0);
      });
    });

    const result = await runCli(
      [
        'auth',
        'login',
        '--token',
        `kby_${'x'.repeat(48)}`,
        '--url',
        `http://127.0.0.1:${port}`,
      ],
      { ...process.env, XDG_CONFIG_HOME: configRoot },
    );
    await new Promise<void>((resolve, reject) =>
      server!.close((error) => (error ? reject(error) : resolve())),
    );

    expect(result.status).toBe(2);
    expect(JSON.parse(readFileSync(configPath, 'utf8'))).toEqual({
      token: 'kby_working_token',
      url: 'https://existing.test',
    });
  });

  it('reads the login token from stdin, stores it per origin and never sends it elsewhere', async () => {
    const authorizations: (string | undefined)[] = [];
    let server: Server | undefined;
    const port = await new Promise<number>((resolve) => {
      server = createServer((request, response) => {
        authorizations.push(request.headers.authorization);
        response.writeHead(request.headers.authorization ? 200 : 401, {
          'Content-Type': 'application/json',
        });
        response.end(
          JSON.stringify(
            request.headers.authorization
              ? { ok: true, data: [{ name: 'P', slug: 'p' }] }
              : { ok: false, error: { message: 'Unauthorized' } },
          ),
        );
      }).listen(0, '127.0.0.1', () => {
        const address = server!.address();
        resolve(typeof address === 'object' && address ? address.port : 0);
      });
    });
    const configRoot = temporaryConfigRoot();
    const token = `kby_${'p'.repeat(48)}`;
    const environment = {
      ...process.env,
      XDG_CONFIG_HOME: configRoot,
      KANBY_TOKEN: '',
    };
    const login = spawn(
      process.execPath,
      [
        cli,
        'auth',
        'login',
        '--token-stdin',
        '--url',
        `http://127.0.0.1:${port}`,
      ],
      { env: environment },
    );
    let loginError = '';
    login.stderr.setEncoding('utf8').on('data', (chunk) => {
      loginError += chunk;
    });
    login.stdin.end(`${token}\n`);
    const loginStatus = await new Promise<number | null>((resolve) =>
      login.on('close', resolve),
    );
    expect(loginStatus).toBe(0);
    expect(loginError).not.toContain('Warning');
    const saved = JSON.parse(
      readFileSync(join(configRoot, 'kanby', 'config.json'), 'utf8'),
    ) as { url: string; servers: Record<string, { token: string }> };
    expect(saved.servers[`http://127.0.0.1:${port}`]?.token).toBe(token);

    // Pointing KANBY_URL at another origin must not reuse the saved token.
    const other = await runCli(['auth', 'status', '--json'], {
      ...environment,
      KANBY_URL: 'http://localhost:1',
    });
    expect(other.status).toBe(2);
    const same = await runCli(['auth', 'status', '--json'], environment);
    expect(same.status).toBe(0);

    const flagged = await runCli(
      ['auth', 'login', '--token', token, '--url', `http://127.0.0.1:${port}`],
      environment,
    );
    expect(flagged.stderr).toContain('Warning: --token');
    await new Promise<void>((resolve, reject) =>
      server!.close((error) => (error ? reject(error) : resolve())),
    );
    expect(authorizations.filter(Boolean).length).toBe(3);
  });

  it('does not wait on a pipe unless --token-stdin is given', async () => {
    const child = spawn(process.execPath, [cli, 'auth', 'login'], {
      env: {
        ...process.env,
        XDG_CONFIG_HOME: temporaryConfigRoot(),
        KANBY_TOKEN: '',
      },
    });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      stderr += chunk;
    });
    // stdin stays open and silent; the CLI must exit by itself.
    const status = await new Promise<number | null>((resolve) =>
      child.on('close', resolve),
    );
    child.stdin.destroy();
    expect(status).not.toBe(0);
    expect(stderr).toContain('--token-stdin');
  });

  it('reads a legacy single-token config only for its own URL', async () => {
    const configRoot = temporaryConfigRoot();
    const { mkdirSync } = await import('node:fs');
    mkdirSync(join(configRoot, 'kanby'), { recursive: true });
    writeFileSync(
      join(configRoot, 'kanby', 'config.json'),
      JSON.stringify({ token: 'kby_legacy', url: 'https://legacy.test' }),
    );
    const result = await runCli(['task', 'list', '--json'], {
      ...process.env,
      XDG_CONFIG_HOME: configRoot,
      KANBY_TOKEN: '',
      KANBY_URL: 'http://127.0.0.1:9',
    });
    expect(result.status).toBe(2);
    expect(JSON.parse(result.stderr)).toMatchObject({
      error: { status: 401 },
    });
  });

  it('does not send an Agent Token to an insecure non-loopback origin', () => {
    const token = `kby_${'s'.repeat(48)}`;
    const result = spawnSync(
      process.execPath,
      [cli, 'task', 'list', '--json'],
      {
        env: {
          ...process.env,
          XDG_CONFIG_HOME: temporaryConfigRoot(),
          KANBY_TOKEN: token,
          KANBY_URL: 'http://kanby.example',
        },
        encoding: 'utf8',
      },
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('HTTPS origin');
    expect(result.stderr).not.toContain(token);
  });

  it('does not follow an authenticated API redirect', async () => {
    let requests = 0;
    let server: Server | undefined;
    const port = await new Promise<number>((resolve) => {
      server = createServer((_request, response) => {
        requests += 1;
        response.writeHead(302, { Location: '/redirected' });
        response.end();
      }).listen(0, '127.0.0.1', () => {
        const address = server!.address();
        resolve(typeof address === 'object' && address ? address.port : 0);
      });
    });
    const token = `kby_${'s'.repeat(48)}`;
    const result = await runCli(['task', 'list'], {
      ...process.env,
      XDG_CONFIG_HOME: temporaryConfigRoot(),
      KANBY_TOKEN: token,
      KANBY_URL: `http://127.0.0.1:${port}`,
    });
    await new Promise<void>((resolve, reject) =>
      server!.close((error) => (error ? reject(error) : resolve())),
    );

    expect(result.status).toBe(1);
    expect(requests).toBe(1);
    expect(result.stderr).not.toContain(token);
  });

  it('rejects an invalid task tag before sending the Agent Token', async () => {
    let requests = 0;
    let server: Server | undefined;
    const port = await new Promise<number>((resolve) => {
      server = createServer((_request, response) => {
        requests += 1;
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ ok: true, data: {} }));
      }).listen(0, '127.0.0.1', () => {
        const address = server!.address();
        resolve(typeof address === 'object' && address ? address.port : 0);
      });
    });
    const token = `kby_${'s'.repeat(48)}`;

    const result = await runCli(
      ['task', 'update', 'task-ref', '--tag', 'cli-smoke'],
      {
        ...process.env,
        XDG_CONFIG_HOME: temporaryConfigRoot(),
        KANBY_TOKEN: token,
        KANBY_URL: `http://127.0.0.1:${port}`,
      },
    );
    await new Promise<void>((resolve, reject) =>
      server!.close((error) => (error ? reject(error) : resolve())),
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      'Tag must be one of: 产品, 设计, 代码, 增长',
    );
    expect(result.stderr).not.toContain(token);
    expect(requests).toBe(0);
  });

  it('rejects arbitrary non-enum task tags locally', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc
          .string({ minLength: 1, maxLength: 24 })
          .filter((tag) => !['产品', '设计', '代码', '增长'].includes(tag)),
        async (tag) => {
          const token = `kby_${'s'.repeat(48)}`;
          const result = await runCli(
            ['task', 'update', 'task-ref', '--tag', tag],
            {
              ...process.env,
              XDG_CONFIG_HOME: temporaryConfigRoot(),
              KANBY_TOKEN: token,
              KANBY_URL: 'http://127.0.0.1:9',
            },
          );
          expect(result.status).toBe(1);
          expect(result.stderr).toContain(
            'Tag must be one of: 产品, 设计, 代码, 增长',
          );
          expect(result.stderr).not.toContain(token);
        },
      ),
      { numRuns: 20 },
    );
  });

  it('sends a valid task tag in an update', async () => {
    let receivedBody: unknown;
    let server: Server | undefined;
    const port = await new Promise<number>((resolve) => {
      server = createServer((request, response) => {
        let body = '';
        request.setEncoding('utf8');
        request.on('data', (chunk) => (body += chunk));
        request.on('end', () => {
          receivedBody = JSON.parse(body);
          response.writeHead(200, { 'Content-Type': 'application/json' });
          response.end(
            JSON.stringify({
              ok: true,
              data: {
                ref: 'KANBY-1',
                status: 'ideas',
                owner: { login: 'alice' },
                title: 'Tagged task',
                tag: '代码',
              },
            }),
          );
        });
      }).listen(0, '127.0.0.1', () => {
        const address = server!.address();
        resolve(typeof address === 'object' && address ? address.port : 0);
      });
    });

    const result = await runCli(
      ['task', 'update', 'KANBY-1', '--tag', '代码'],
      {
        ...process.env,
        XDG_CONFIG_HOME: temporaryConfigRoot(),
        KANBY_TOKEN: `kby_${'s'.repeat(48)}`,
        KANBY_URL: `http://127.0.0.1:${port}`,
      },
    );
    await new Promise<void>((resolve, reject) =>
      server!.close((error) => (error ? reject(error) : resolve())),
    );

    expect(result.status).toBe(0);
    expect(receivedBody).toEqual({
      id: 'KANBY-1',
      action: 'update',
      tag: '代码',
    });
  });

  it('prints an archive confirmation link and only reads from the Agent API', async () => {
    const calls: { url?: string; method?: string }[] = [];
    const server = createServer((request, response) => {
      calls.push({ url: request.url, method: request.method });
      const data =
        request.url === '/api/v1/projects'
          ? [{ id: 'project-1', slug: 'xapi', role: 'agent' }]
          : { id: 'task-00000001', ref: 'KANBY-1', status: 'shipped' };
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ ok: true, data }));
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    try {
      const address = server.address();
      if (!address || typeof address === 'string')
        throw new Error('No listener');
      const url = `http://127.0.0.1:${address.port}`;
      const config = {
        ...process.env,
        XDG_CONFIG_HOME: temporaryConfigRoot(),
        KANBY_TOKEN: `kby_${'s'.repeat(48)}`,
        KANBY_URL: url,
      };
      const explicit = await runCli(
        ['task', 'archive', 'KANBY-1', '--reason', 'duplicate', '--json'],
        config,
      );
      expect(explicit.status).toBe(0);
      expect(JSON.parse(explicit.stdout)).toEqual({
        state: 'requires_confirmation',
        ref: 'KANBY-1',
        reason: 'duplicate',
        url: `${url}/xapi/board?task=task-00000001&archive=1&reason=duplicate`,
      });
      const defaults = await runCli(
        ['task', 'archive', 'KANBY-1', '--json'],
        config,
      );
      expect(defaults.status).toBe(0);
      expect(JSON.parse(defaults.stdout)).toMatchObject({ reason: 'accepted' });
      const invalid = await runCli(
        ['task', 'archive', 'KANBY-1', '--reason', 'unknown', '--json'],
        config,
      );
      expect(invalid.status).not.toBe(0);
      expect(calls).toHaveLength(4);
      expect(
        calls.filter(({ url }) => url?.startsWith('/api/v1/tasks')),
      ).toEqual(
        Array(2).fill({
          url: '/api/v1/tasks?id=KANBY-1&markRead=0',
          method: 'GET',
        }),
      );
      expect(calls.every(({ method }) => method === 'GET')).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('sends one quoted positional argument per child for task split', async () => {
    let receivedBody: unknown;
    let server: Server | undefined;
    const port = await new Promise<number>((resolve) => {
      server = createServer((request, response) => {
        let body = '';
        request.setEncoding('utf8');
        request.on('data', (chunk) => (body += chunk));
        request.on('end', () => {
          receivedBody = JSON.parse(body);
          response.writeHead(200, { 'Content-Type': 'application/json' });
          response.end(
            JSON.stringify({
              ok: true,
              data: {
                parentUpdatedAt: 2,
                tasks: [
                  {
                    ref: 'child-1',
                    status: 'ideas',
                    owner: { login: 'alice' },
                    title: 'Write tests',
                  },
                  {
                    ref: 'child-2',
                    status: 'ideas',
                    owner: { login: 'alice' },
                    title: 'Ship code',
                  },
                ],
              },
            }),
          );
        });
      }).listen(0, '127.0.0.1', () => {
        const address = server!.address();
        resolve(typeof address === 'object' && address ? address.port : 0);
      });
    });

    const result = await runCli(
      ['task', 'split', 'parent-ref', 'Write tests', 'Ship code'],
      {
        ...process.env,
        XDG_CONFIG_HOME: temporaryConfigRoot(),
        KANBY_TOKEN: `kby_${'s'.repeat(48)}`,
        KANBY_URL: `http://127.0.0.1:${port}`,
      },
    );
    await new Promise<void>((resolve, reject) =>
      server!.close((error) => (error ? reject(error) : resolve())),
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Created 2 subtasks');
    expect(receivedBody).toEqual({
      id: 'parent-ref',
      action: 'split',
      titles: ['Write tests', 'Ship code'],
    });
  });

  it('sends a versioned split plan from a file without silently refreshing the parent', async () => {
    const root = temporaryConfigRoot();
    const plan = {
      updatedAt: 1234,
      children: [
        {
          title: 'Batch C',
          acceptanceIds: ['check-c'],
          reviewerId: 'reviewer',
          pullRequests: [
            {
              url: 'https://github.com/acme/repo/pull/1',
              deliveryRole: 'required',
            },
          ],
        },
      ],
    };
    const file = join(root, 'plan.json');
    writeFileSync(file, JSON.stringify(plan));
    let body: unknown;
    const server = createServer((request, response) => {
      let text = '';
      request.on('data', (chunk) => (text += chunk));
      request.on('end', () => {
        body = JSON.parse(text);
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ ok: true, data: { tasks: [] } }));
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const address = server.address();
    try {
      const result = await runCli(
        ['task', 'split', 'parent-ref', '--plan', file, '--json'],
        {
          ...process.env,
          XDG_CONFIG_HOME: root,
          KANBY_TOKEN: `kby_${'s'.repeat(48)}`,
          KANBY_URL: `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`,
        },
      );
      expect(result.status).toBe(0);
      expect(body).toEqual({ id: 'parent-ref', action: 'split', ...plan });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('renders acceptance criteria in human-readable task detail', async () => {
    let server: Server | undefined;
    const port = await new Promise<number>((resolve) => {
      server = createServer((_request, response) => {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(
          JSON.stringify({
            ok: true,
            data: {
              ref: 'task-123',
              status: 'building',
              owner: { login: 'alice' },
              owners: [{ login: 'alice' }, { login: 'bob' }],
              title: 'Ship checklist',
              note: 'Ready for review',
              acceptanceCriteria: [
                { body: 'Tests pass', completed: true },
                { body: 'Docs updated', completed: false },
              ],
            },
          }),
        );
      }).listen(0, '127.0.0.1', () => {
        const address = server!.address();
        resolve(typeof address === 'object' && address ? address.port : 0);
      });
    });

    const result = await runCli(['task', 'get', 'task-123'], {
      ...process.env,
      XDG_CONFIG_HOME: temporaryConfigRoot(),
      KANBY_TOKEN: `kby_${'s'.repeat(48)}`,
      KANBY_URL: `http://127.0.0.1:${port}`,
    });
    await new Promise<void>((resolve, reject) =>
      server!.close((error) => (error ? reject(error) : resolve())),
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Acceptance criteria:');
    expect(result.stdout).toContain('@alice, @bob');
    expect(result.stdout).toContain('- [x] Tests pass');
    expect(result.stdout).toContain('- [ ] Docs updated');
  });

  it('adds a structured acceptance criterion', async () => {
    let receivedBody: unknown;
    let server: Server | undefined;
    const port = await new Promise<number>((resolve) => {
      server = createServer((request, response) => {
        let body = '';
        request.setEncoding('utf8');
        request.on('data', (chunk) => (body += chunk));
        request.on('end', () => {
          receivedBody = JSON.parse(body);
          response.writeHead(200, { 'Content-Type': 'application/json' });
          response.end(
            JSON.stringify({
              ok: true,
              data: {
                acceptanceCriteria: [
                  { id: 'criterion-abc', body: 'Tests pass', completed: false },
                ],
              },
            }),
          );
        });
      }).listen(0, '127.0.0.1', () => {
        const address = server!.address();
        resolve(typeof address === 'object' && address ? address.port : 0);
      });
    });

    const result = await runCli(
      ['task', 'checklist', 'add', 'task-ref', 'Tests pass'],
      {
        ...process.env,
        XDG_CONFIG_HOME: temporaryConfigRoot(),
        KANBY_TOKEN: `kby_${'s'.repeat(48)}`,
        KANBY_URL: `http://127.0.0.1:${port}`,
      },
    );
    await new Promise<void>((resolve, reject) =>
      server!.close((error) => (error ? reject(error) : resolve())),
    );

    expect(result.status).toBe(0);
    expect(receivedBody).toEqual({
      id: 'task-ref',
      action: 'checklist.add',
      body: 'Tests pass',
    });
    expect(result.stdout).toContain('1. [ ] Tests pass');
  });

  it('resolves a one-based checklist number before checking it', async () => {
    const received: Array<{ method?: string; body?: unknown }> = [];
    let server: Server | undefined;
    const port = await new Promise<number>((resolve) => {
      server = createServer((request, response) => {
        let body = '';
        request.setEncoding('utf8');
        request.on('data', (chunk) => (body += chunk));
        request.on('end', () => {
          received.push({
            method: request.method,
            body: body ? JSON.parse(body) : undefined,
          });
          response.writeHead(200, { 'Content-Type': 'application/json' });
          response.end(
            JSON.stringify({
              ok: true,
              data:
                request.method === 'GET'
                  ? {
                      acceptanceCriteria: [
                        {
                          id: 'criterion-first',
                          body: 'First',
                          completed: false,
                        },
                        {
                          id: 'criterion-second',
                          body: 'Second',
                          completed: false,
                        },
                      ],
                    }
                  : {
                      acceptanceCriteria: [
                        {
                          id: 'criterion-second',
                          body: 'Second',
                          completed: true,
                        },
                      ],
                    },
            }),
          );
        });
      }).listen(0, '127.0.0.1', () => {
        const address = server!.address();
        resolve(typeof address === 'object' && address ? address.port : 0);
      });
    });

    const result = await runCli(
      ['task', 'checklist', 'check', 'task-ref', '2'],
      {
        ...process.env,
        XDG_CONFIG_HOME: temporaryConfigRoot(),
        KANBY_TOKEN: `kby_${'s'.repeat(48)}`,
        KANBY_URL: `http://127.0.0.1:${port}`,
      },
    );
    await new Promise<void>((resolve, reject) =>
      server!.close((error) => (error ? reject(error) : resolve())),
    );

    expect(result.status).toBe(0);
    expect(received).toEqual([
      { method: 'GET', body: undefined },
      {
        method: 'PATCH',
        body: {
          id: 'task-ref',
          action: 'checklist.check',
          criterionId: 'criterion-second',
        },
      },
    ]);
  });
});

describe('delivery reporting CLI', () => {
  it('runs the real report and activity commands against a local HTTP service', async () => {
    const requests: string[] = [];
    const report = {
      period: {
        from: '2026-09-07',
        to: '2026-09-13',
        timeZone: 'Asia/Shanghai',
        provisional: false,
      },
      coverage: { complete: true },
      team: {
        throughput: 2,
        planned: 4,
        plannedCompleted: 2,
        completionRate: 0.5,
        memberEquivalents: 2,
        perMemberThroughput: 1,
      },
      people: [{ name: 'Alice', completionCredit: 1.5, memberEquivalent: 1 }],
    };
    const server = createServer((request, response) => {
      requests.push(request.url ?? '');
      response.setHeader('Content-Type', 'application/json');
      response.end(
        JSON.stringify({
          ok: true,
          data: request.url?.startsWith('/api/v1/metrics')
            ? report
            : {
                events: [
                  {
                    createdAt: 100,
                    taskId: 'task-one',
                    source: 'user',
                    summary: 'Moved',
                    body: 'Verified',
                  },
                ],
                nextCursor: '100:event-one',
              },
        }),
      );
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const address = server.address();
    if (!address || typeof address === 'string')
      throw new Error('No local server address');
    const environment = {
      ...process.env,
      XDG_CONFIG_HOME: temporaryConfigRoot(),
      KANBY_URL: `http://127.0.0.1:${address.port}`,
      KANBY_TOKEN: 'test-report-token',
    };
    try {
      const args = [
        'report',
        '--from',
        '2026-09-07',
        '--to',
        '2026-09-13',
        '--timezone',
        'Asia/Shanghai',
      ];
      const json = await runCli([...args, '--json'], environment);
      expect(json.status).toBe(0);
      expect(JSON.parse(json.stdout)).toEqual(report);
      const human = await runCli(args, environment);
      expect(human.status).toBe(0);
      expect(human.stdout).toContain('2/4 (50.0%)');
      expect(human.stdout).toContain('Alice');
      const page = await runCli(
        [
          'activity',
          '--task',
          'KANBY-1',
          '--cursor',
          '200:event-two',
          '--limit',
          '20',
          '--json',
        ],
        environment,
      );
      expect(page.status).toBe(0);
      expect(JSON.parse(page.stdout).nextCursor).toBe('100:event-one');
      const humanActivity = await runCli(['activity'], environment);
      expect(humanActivity.stdout).toContain('Next cursor: 100:event-one');
      const url = new URL(requests[0]!, environment.KANBY_URL);
      expect(url.searchParams.get('timezone')).toBe('Asia/Shanghai');
      expect(
        new URL(requests[2]!, environment.KANBY_URL).searchParams.get('cursor'),
      ).toBe('200:event-two');
      expect((await runCli(['report', '--from'], environment)).status).toBe(1);
      expect((await runCli(['activity', '--cursor'], environment)).status).toBe(
        1,
      );
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });
});
