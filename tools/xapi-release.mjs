#!/usr/bin/env node
// One-command database migration and release on xAPI Workers, the managed
// counterpart of `wrangler d1 migrations apply --remote` and `wrangler deploy`.
//
//   npm run db:migrate:xapi -- --env preview|production
//   npm run deploy:xapi                      # gauntlet, migrate + push preview, verify
//   npm run deploy:xapi -- --production      # ...then migrate + promote the same artifact
//
// Migrations run before code (expand first). Keep each migration additive so
// the code that is still live keeps working while it runs; see docs/XAPI_DEPLOY.md.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const XAPI_CLI = 'xapi-to@0.3.5';
export const WORKER_ID = '3ef2459b-f47d-4a59-a46f-8dc132346df4';
export const HOSTS = {
  preview: 'https://kanby-3ef2459bf47d-preview.xapi.men',
  production: 'https://kanby.dev',
};
// Anonymous requests a healthy normal build answers this way.
export const SMOKE = [
  ['GET', '/demo', 200],
  ['GET', '/api/v1/tasks', 401],
  ['GET', '/api/weixin', 401],
  ['POST', '/__kanby_migration', 404],
];

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  const flags = new Set();
  let env;
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index];
    if (arg === '--env') env = rest[++index];
    else if (arg.startsWith('--env=')) env = arg.slice(6);
    else if (arg.startsWith('--')) flags.add(arg.slice(2));
    else throw new Error(`Unexpected argument: ${arg}`);
  }
  if (command === 'migrate' || command === 'check') {
    if (env !== 'preview' && env !== 'production')
      throw new Error(`${command} requires --env preview|production`);
  } else if (command === 'deploy') {
    if (env !== undefined)
      throw new Error('deploy always starts with preview; use --production');
  } else {
    throw new Error('Usage: xapi-release.mjs migrate|check --env ENV | deploy');
  }
  const known = new Set(['production', 'skip-gauntlet']);
  for (const flag of flags)
    if (!known.has(flag)) throw new Error(`Unknown flag: --${flag}`);
  return {
    command,
    env,
    production: flags.has('production'),
    skipGauntlet: flags.has('skip-gauntlet'),
  };
}

/** The last JSON value an xapi-to command printed, after any build output. */
export function lastJson(output) {
  const lines = output.trim().split('\n');
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index].trim();
    if (!line.startsWith('{') && !line.startsWith('[')) continue;
    try {
      return JSON.parse(line);
    } catch {
      // Keep looking: a build log line may start with a brace.
    }
  }
  throw new Error('xapi-to printed no JSON result');
}

/** Split a migration result into applied and already-applied names. */
export function summarizeMigrations(result) {
  const completed = result?.completed;
  if (!Array.isArray(completed)) throw new Error('Missing migration receipts');
  const applied = [];
  const already = [];
  for (const item of completed) {
    if (item?.remote !== true)
      throw new Error(`No remote receipt: ${item?.name}`);
    if (item.status === 'APPLIED') applied.push(item.name);
    else if (item.status === 'ALREADY_APPLIED') already.push(item.name);
    else throw new Error(`Unexpected status ${item.status} for ${item.name}`);
  }
  return { applied, already };
}

/**
 * Transport failures before a receipt are safe to retry: the remote ledger
 * answers ALREADY_APPLIED for a file that did commit. SQL errors are not.
 */
export function isRetryableFailure(result) {
  const message = String(result?.error ?? '');
  return /fetch failed|ECONNRESET|ETIMEDOUT|socket hang up|timed? ?out/i.test(
    message,
  );
}

/**
 * Preview schedules stay paused (`push` re-enables them). Production needs
 * exactly one enabled scheduled-handler schedule per Wrangler cron.
 */
export function reviewSchedules(schedules, crons) {
  const pause = [];
  const problems = [];
  for (const schedule of schedules)
    if (schedule.environment === 'PREVIEW' && schedule.enabled)
      pause.push(schedule.id);
  for (const cron of crons) {
    const enabled = schedules.filter(
      (schedule) =>
        schedule.environment === 'PRODUCTION' &&
        schedule.handler === 'scheduled' &&
        schedule.cron === cron &&
        schedule.enabled,
    );
    if (enabled.length !== 1)
      problems.push(
        `production has ${enabled.length} enabled schedules for "${cron}"`,
      );
  }
  for (const schedule of schedules)
    if (
      schedule.environment === 'PRODUCTION' &&
      schedule.enabled &&
      (schedule.handler !== 'scheduled' || !crons.includes(schedule.cron))
    )
      problems.push(`unexpected enabled production schedule ${schedule.id}`);
  return { pause, problems };
}

/** Releases come from a clean checkout of origin/main with no local env files. */
export function preflightProblems({ status, head, originMain, envFiles }) {
  const problems = [];
  if (status.trim()) problems.push('working tree has uncommitted changes');
  if (head !== originMain) problems.push('HEAD is not origin/main');
  if (envFiles.length)
    problems.push(
      `remove local env files before building: ${envFiles.join(', ')}`,
    );
  return problems;
}

// ---- execution -----------------------------------------------------------

function log(message) {
  console.log(`[xapi-release] ${message}`);
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: options.inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    input: options.input,
  });
  if (options.inherit) {
    if (result.status !== 0)
      throw new Error(`${command} ${args.join(' ')} failed`);
    return '';
  }
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

function xapi(args, { allowFailure = false } = {}) {
  const { status, output } = run('npx', ['-y', XAPI_CLI, 'workers', ...args]);
  const json = lastJson(output);
  if (status !== 0 && !allowFailure)
    throw new Error(
      `xapi-to workers ${args[0]} failed: ${JSON.stringify(json).slice(0, 800)}`,
    );
  return { ok: status === 0, json };
}

export function migrate(env) {
  for (let attempt = 1; ; attempt++) {
    const { ok, json } = xapi(
      ['d1', 'migrations', 'apply', '--binding', 'DB', '--env', env],
      { allowFailure: true },
    );
    const result = ok ? json : { ...json.detail, error: json.error };
    if (ok) {
      const { applied, already } = summarizeMigrations(result);
      log(
        `${env}: ${applied.length ? `applied ${applied.join(', ')}` : 'no pending migrations'} (${already.length} already applied)`,
      );
      return applied;
    }
    if (!isRetryableFailure(result) || attempt >= 4)
      throw new Error(
        `${env} migration stopped at ${result.failedMigration}: ${result.error}. Inspect before retrying.`,
      );
    log(`${env}: transport error at ${result.failedMigration}; retrying`);
  }
}

function workerCrons() {
  const config = JSON.parse(
    readFileSync(join(process.cwd(), 'dist/server/wrangler.json'), 'utf8'),
  );
  return config.triggers?.crons ?? [];
}

export function fixSchedules({ requireProduction = true } = {}) {
  const schedules = xapi(['schedules', 'list', WORKER_ID]).json;
  const list = Array.isArray(schedules) ? schedules : (schedules.items ?? []);
  const { pause, problems } = reviewSchedules(list, workerCrons());
  for (const id of pause) {
    xapi(['schedules', 'pause', WORKER_ID, id]);
    log(`paused preview schedule ${id}`);
  }
  if (problems.length && requireProduction)
    throw new Error(problems.join('; '));
  for (const problem of problems) log(`warning: ${problem}`);
  if (!problems.length)
    log(
      'schedules: production has one enabled schedule per cron; preview paused',
    );
}

export async function smoke(env, { attempts = 12 } = {}) {
  const host = HOSTS[env];
  for (let attempt = 1; ; attempt++) {
    const failures = [];
    for (const [method, path, expected] of SMOKE) {
      const response = await fetch(`${host}${path}`, { method }).catch(
        () => null,
      );
      if (response?.status !== expected)
        failures.push(
          `${method} ${path} → ${response?.status ?? 'error'} (want ${expected})`,
        );
    }
    if (!failures.length) {
      log(`${env}: smoke checks passed`);
      return;
    }
    // A new deployment can take a few seconds to reach every edge.
    if (attempt >= attempts)
      throw new Error(`${env} smoke failed: ${failures.join('; ')}`);
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
}

function preflight() {
  run('git', ['fetch', '--quiet', 'origin', 'main'], { inherit: true });
  const status = run('git', ['status', '--porcelain']).output;
  const head = run('git', ['rev-parse', 'HEAD']).output.trim();
  const originMain = run('git', ['rev-parse', 'origin/main']).output.trim();
  const envFiles = [
    '.env',
    '.env.local',
    '.env.production',
    '.dev.vars',
  ].filter((file) => existsSync(join(process.cwd(), file)));
  const problems = preflightProblems({ status, head, originMain, envFiles });
  if (problems.length) throw new Error(`Preflight: ${problems.join('; ')}`);
  return head.slice(0, 7);
}

async function deploy({ production, skipGauntlet }) {
  const source = preflight();
  log(`releasing ${source}`);
  if (!skipGauntlet) run('npm', ['run', 'gauntlet'], { inherit: true });
  migrate('preview');
  const pushed = xapi(['push', '--env', 'preview', '--non-interactive']).json;
  const artifact = pushed.artifact?.id;
  if (!artifact) throw new Error('push returned no artifact');
  log(`preview: artifact ${artifact}, deployment ${pushed.deployment?.id}`);
  fixSchedules({ requireProduction: false });
  await smoke('preview');
  if (!production) {
    log(`preview verified. Promote with: npm run deploy:xapi -- --production`);
    return;
  }
  migrate('production');
  const promoted = xapi([
    'promote',
    '--to',
    'production',
    '--artifact',
    artifact,
    '--non-interactive',
  ]).json;
  log(
    `production: artifact ${artifact}, deployment ${promoted.deployment?.id}`,
  );
  fixSchedules();
  await smoke('production');
  log(`released ${source} as ${artifact}`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.command === 'migrate') migrate(args.env);
  else if (args.command === 'check') {
    fixSchedules();
    await smoke(args.env, { attempts: 1 });
  } else await deploy(args);
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  main().catch((error) => {
    console.error(`[xapi-release] ${error.message}`);
    process.exit(1);
  });
