import { describe, expect, it } from 'vitest';

import {
  isRetryableFailure,
  lastJson,
  parseArgs,
  preflightProblems,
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
