import { describe, expect, it } from 'vitest';

import {
  isRetryableFailure,
  lastJson,
  migrationName,
  parseArgs,
  pendingUpload,
  preflightProblems,
  recordReceipts,
  remainingMigrations,
  resumeConfigs,
  retryDelayMs,
  reviewSchedules,
  summarizeMigrations,
} from '../tools/xapi-release.mjs';

describe('xapi release tooling', () => {
  it('parses commands and rejects unsafe combinations', () => {
    expect(parseArgs(['migrate', '--env', 'preview'])).toMatchObject({
      command: 'migrate',
      env: 'preview',
    });
    expect(parseArgs(['check', '--env=production']).env).toBe('production');
    expect(parseArgs(['deploy', '--production'])).toMatchObject({
      command: 'deploy',
      production: true,
      skipGauntlet: false,
    });
    expect(() => parseArgs(['migrate'])).toThrow(/--env/);
    expect(() => parseArgs(['migrate', '--env', 'staging'])).toThrow(/--env/);
    // Production is reached only through preview.
    expect(() => parseArgs(['deploy', '--env', 'production'])).toThrow(
      /--production/,
    );
    expect(() => parseArgs(['deploy', '--force'])).toThrow(/Unknown flag/);
    expect(() => parseArgs(['deploy', 'now'])).toThrow(/Unexpected/);
    expect(() => parseArgs(['ship'])).toThrow(/Usage/);
  });

  it('reads the last JSON value after build output', () => {
    expect(lastJson('vite build\n{ not json\n{"status":"ACTIVE"}\n')).toEqual({
      status: 'ACTIVE',
    });
    expect(lastJson('[{"id":"a"}]')).toEqual([{ id: 'a' }]);
    expect(() => lastJson('Build complete.')).toThrow(/no JSON/);
  });

  it('accepts only remote receipts for applied migrations', () => {
    expect(
      summarizeMigrations({
        completed: [
          { name: '0045.sql', status: 'ALREADY_APPLIED', remote: true },
          { name: '0046.sql', status: 'APPLIED', remote: true },
        ],
      }),
    ).toEqual({ applied: ['0046.sql'], already: ['0045.sql'] });
    expect(() =>
      summarizeMigrations({
        completed: [{ name: '0046.sql', status: 'APPLIED', remote: false }],
      }),
    ).toThrow(/remote receipt/);
    expect(() =>
      summarizeMigrations({
        completed: [{ name: '0046.sql', status: 'FAILED', remote: true }],
      }),
    ).toThrow(/Unexpected status/);
    expect(() => summarizeMigrations({})).toThrow(/receipts/);
  });

  it('matches receipts by bare file name and counts each file once', () => {
    expect(
      migrationName('../xapi-resume-migrations/0020_weixin_mini.sql'),
    ).toBe('0020_weixin_mini.sql');
    expect(migrationName('drizzle\\0021_pilot')).toBe('0021_pilot.sql');
    expect(
      summarizeMigrations({
        completed: [
          { name: 'drizzle/0045.sql', status: 'ALREADY_APPLIED', remote: true },
        ],
      }).already,
    ).toEqual(['0045.sql']);
    const files = ['0001.sql', '0002.sql', '0003.sql'];
    const state = { applied: new Set<string>(), already: new Set<string>() };
    expect(
      recordReceipts(files, state, {
        applied: ['0002.sql'],
        already: ['0001.sql', '0001.sql', 'other.sql'],
      }),
    ).toBe(2);
    // A resumed run that repeats confirmed files makes no progress.
    expect(
      recordReceipts(files, state, {
        applied: [],
        already: ['0001.sql', '0002.sql'],
      }),
    ).toBe(0);
    expect(state.applied.size + state.already.size).toBe(2);
    expect(
      remainingMigrations(files, [...state.applied, ...state.already]),
    ).toEqual(['0003.sql']);
  });

  it('waits only for an unresolved artifact confirmation', () => {
    expect(
      pendingUpload({
        error: 'Worker Artifact confirmation is unresolved',
        detail: {
          errorCode: 'worker_artifact_confirmation_pending',
          uploadId: 'u1',
        },
      }),
    ).toBe('u1');
    expect(
      pendingUpload({
        detail: { errorCode: 'worker_build_failed', uploadId: 'u1' },
      }),
    ).toBeNull();
    expect(pendingUpload({ error: 'fetch failed' })).toBeNull();
  });

  it('retries transport failures but never SQL errors', () => {
    expect(isRetryableFailure({ error: 'fetch failed' })).toBe(true);
    expect(isRetryableFailure({ error: 'Request timed out' })).toBe(true);
    expect(
      isRetryableFailure({ error: 'D1_ERROR: table tasks already exists' }),
    ).toBe(false);
    expect(isRetryableFailure(undefined)).toBe(false);
  });

  it('pauses preview schedules and requires one production schedule per cron', () => {
    const crons = ['*/10 * * * *', '* * * * *'];
    const schedule = (
      id: string,
      environment: string,
      cron: string,
      enabled: boolean,
      handler = 'scheduled',
    ) => ({ id, environment, cron, enabled, handler });
    const healthy = [
      schedule('p10', 'PRODUCTION', '*/10 * * * *', true),
      schedule('p1', 'PRODUCTION', '* * * * *', true),
      schedule('legacy', 'PRODUCTION', '*/10 * * * *', false, 'http'),
      schedule('v10', 'PREVIEW', '*/10 * * * *', true),
      schedule('v1', 'PREVIEW', '* * * * *', false),
    ];
    expect(reviewSchedules(healthy, crons)).toEqual({
      pause: ['v10'],
      problems: [],
    });

    const broken = [
      schedule('p10', 'PRODUCTION', '*/10 * * * *', true),
      schedule('p10b', 'PRODUCTION', '*/10 * * * *', true),
      schedule('legacy', 'PRODUCTION', '*/10 * * * *', true, 'http'),
    ];
    expect(reviewSchedules(broken, crons).problems).toEqual([
      'production has 2 enabled schedules for "*/10 * * * *"',
      'production has 0 enabled schedules for "* * * * *"',
      'unexpected enabled production schedule legacy',
    ]);
  });

  it('releases only a clean origin/main without local env files', () => {
    const clean = {
      status: '',
      head: 'abc',
      originMain: 'abc',
      envFiles: [] as string[],
    };
    expect(preflightProblems(clean)).toEqual([]);
    expect(
      preflightProblems({
        status: ' M README.md\n',
        head: 'abc',
        originMain: 'def',
        envFiles: ['.env'],
      }),
    ).toEqual([
      'working tree has uncommitted changes',
      'HEAD is not origin/main',
      'remove local env files before building: .env',
    ]);
  });
});

describe('resumable xapi migrations', () => {
  it('resumes after the last file with a remote receipt', () => {
    const files = ['0002.sql', '0000.sql', '0001.sql', '0003.sql'];
    expect(remainingMigrations(files, [])).toEqual([
      '0000.sql',
      '0001.sql',
      '0002.sql',
      '0003.sql',
    ]);
    expect(remainingMigrations(files, ['0000.sql', '0001.sql'])).toEqual([
      '0002.sql',
      '0003.sql',
    ]);
    expect(remainingMigrations(files, files)).toEqual([]);
  });

  it('backs off between attempts up to thirty seconds', () => {
    expect([1, 2, 3, 4, 5, 6].map(retryDelayMs)).toEqual([
      2000, 4000, 8000, 16000, 30000, 30000,
    ]);
  });

  it('points apply at the remaining files without moving the project root', () => {
    const { project, wrangler } = resumeConfigs(
      { workerId: 'w', wrangler: 'dist/server/wrangler.json', build: {} },
      {
        main: 'index.js',
        d1_databases: [{ binding: 'DB', migrations_dir: '../../drizzle' }],
        triggers: { crons: ['* * * * *'] },
      },
    );
    expect(project).toEqual({
      workerId: 'w',
      wrangler: 'dist/server/wrangler.resume.json',
      build: {},
    });
    expect(wrangler).toEqual({
      main: 'index.js',
      d1_databases: [
        { binding: 'DB', migrations_dir: '../xapi-resume-migrations' },
      ],
      triggers: { crons: ['* * * * *'] },
    });
    expect(resumeConfigs({}, {}).wrangler.d1_databases).toEqual([]);
  });
});
