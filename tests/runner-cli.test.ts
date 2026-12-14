import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, expect, it } from 'vitest';

import { runnerCommand } from '@/packages/cli/bin/runner.js';

const timing = { renewMs: 40, graceMs: 400, pollMs: 10 };
const auth = { url: 'http://kanby.test', token: 'kby_test' };
let workspace: string;

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), 'kanby-runner-'));
});
afterEach(() => rmSync(workspace, { recursive: true, force: true }));

type Reply = Record<string, unknown> | Error;

/** A runner API that answers each action from its own script. */
function fakeApi(script: Record<string, Reply[]>) {
  const calls: string[] = [];
  const api = async (_path: string, init: { body: string }) => {
    const { action } = JSON.parse(init.body) as { action: string };
    calls.push(action);
    const queue = script[action] ?? [];
    const reply = queue.length > 1 ? queue.shift()! : queue[0];
    if (reply instanceof Error) throw reply;
    return reply;
  };
  return { api, calls };
}

function lostLease() {
  return Object.assign(new Error('run_lost'), { status: 409 });
}

/** A program that keeps working for `ms` after it starts, then leaves a marker. */
function program(ms: number, marker: string) {
  return [
    process.execPath,
    '-e',
    `setTimeout(() => require('fs').writeFileSync(${JSON.stringify(marker)}, 'done'), ${ms})`,
  ];
}

it('lets a program finish after it hands off, and keeps watching', async () => {
  const marker = join(workspace, 'finished');
  const { api, calls } = fakeApi({
    take: [{ state: 'claimed', runId: 'run-1' }, { state: 'done' }],
    // The program asked or submitted: its turn ended before it exited.
    renew: [lostLease()],
    finish: [lostLease()],
  });
  await runnerCommand(
    ['project-one/KANBY-7', '--watch', '--', ...program(200, marker)],
    api,
    auth,
    timing,
  );
  expect(existsSync(marker)).toBe(true);
  expect(calls).toEqual(['take', 'renew', 'finish', 'take']);
});

it('stops a program that keeps running after its turn ended', async () => {
  const marker = join(workspace, 'finished');
  const { api, calls } = fakeApi({
    take: [{ state: 'claimed', runId: 'run-1' }],
    renew: [lostLease()],
    finish: [{ state: 'finished' }],
  });
  await expect(
    runnerCommand(
      ['project-one/KANBY-7', '--', ...program(5000, marker)],
      api,
      auth,
      timing,
    ),
  ).rejects.toThrow('kept running after its turn ended');
  expect(existsSync(marker)).toBe(false);
  expect(calls.at(-1)).toBe('finish');
});

it('rides out a transient renewal failure', async () => {
  const marker = join(workspace, 'finished');
  const { api, calls } = fakeApi({
    take: [{ state: 'claimed', runId: 'run-1' }],
    renew: [new Error('network'), { state: 'active' }],
    finish: [{ state: 'finished' }],
  });
  await runnerCommand(
    ['project-one/KANBY-7', '--', ...program(200, marker)],
    api,
    auth,
    timing,
  );
  expect(existsSync(marker)).toBe(true);
  expect(calls.filter((call) => call === 'renew').length).toBeGreaterThan(1);
});
