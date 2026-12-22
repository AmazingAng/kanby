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
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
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

/**
 * A receipt names its file relative to whichever directory ran it (the
 * drizzle folder or the resume copy), sometimes without the extension.
 * Compare by bare file name so a resumed run never re-sends confirmed files.
 */
export function migrationName(name) {
  const base =
    String(name ?? '')
      .split(/[\\/]/)
      .pop() ?? '';
  return base.endsWith('.sql') ? base : `${base}.sql`;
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
    if (item.status === 'APPLIED') applied.push(migrationName(item.name));
    else if (item.status === 'ALREADY_APPLIED')
      already.push(migrationName(item.name));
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
 * Preview declares no crons, so `push` keeps its schedules paused; any enabled
 * by hand are paused here. Production needs exactly one enabled
 * scheduled-handler schedule per Wrangler cron.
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
    env: options.env ? { ...process.env, ...options.env } : process.env,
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
  let json;
  try {
    json = lastJson(output);
  } catch {
    // Network failures can print plain text; keep it for the retry decision.
    json = { error: output.trim().slice(-500) || `exit ${status}` };
  }
  if (status !== 0 && !allowFailure)
    throw new Error(
      `xapi-to workers ${args[0]} failed: ${JSON.stringify(json).slice(0, 800)}`,
    );
  return { ok: status === 0 && !json.error, json };
}

const RESUME_CONFIG = '.xapi-migrate-resume.json';
const RESUME_WRANGLER = 'dist/server/wrangler.resume.json';
const RESUME_DIR = 'dist/xapi-resume-migrations';

/** Files still without a remote receipt, in apply order. */
export function remainingMigrations(files, confirmed) {
  const done = new Set(confirmed);
  return files.filter((file) => !done.has(file)).sort();
}

/**
 * Record one run's receipts. Returns how many local files were confirmed for
 * the first time, so a run that made progress resets the stall count.
 */
export function recordReceipts(files, state, progress) {
  const known = new Set(files);
  let fresh = 0;
  for (const [names, target] of [
    [progress.applied, state.applied],
    [progress.already, state.already],
  ])
    for (const name of names) {
      if (
        !known.has(name) ||
        state.applied.has(name) ||
        state.already.has(name)
      )
        continue;
      target.add(name);
      fresh++;
    }
  return fresh;
}

/** The upload a push left pending, when xAPI reports exactly that. */
export function pendingUpload(json) {
  const detail = json?.detail ?? {};
  return detail.errorCode === 'worker_artifact_confirmation_pending' &&
    typeof detail.uploadId === 'string'
    ? detail.uploadId
    : null;
}

/** Wait before retry `attempt` (1-based): 2s, 4s, 8s … capped at 30s. */
export function retryDelayMs(attempt) {
  return Math.min(2000 * 2 ** (attempt - 1), 30000);
}

/**
 * Configs that point `d1 migrations apply` at a directory holding only the
 * remaining files. xapi-to treats the config's directory as the project root
 * and resolves migrations next to the Wrangler file, so both stay in place.
 */
export function resumeConfigs(project, wrangler) {
  return {
    project: { ...project, wrangler: RESUME_WRANGLER },
    wrangler: {
      ...wrangler,
      d1_databases: (wrangler.d1_databases ?? []).map((database) => ({
        ...database,
        migrations_dir: '../xapi-resume-migrations',
      })),
    },
  };
}

function ensureBuild() {
  if (existsSync(join(process.cwd(), 'dist/server/wrangler.json'))) return;
  log('building once to read the Wrangler migration settings');
  run('npm', ['run', 'build'], {
    inherit: true,
    env: { KANBY_XAPI: '1', KANBY_PUBLIC_ORIGIN: HOSTS.production },
  });
}

export function writeResume(files) {
  const root = process.cwd();
  const { project, wrangler } = resumeConfigs(
    JSON.parse(readFileSync(join(root, 'xapi.worker.json'), 'utf8')),
    JSON.parse(readFileSync(join(root, 'dist/server/wrangler.json'), 'utf8')),
  );
  rmSync(join(root, RESUME_DIR), { recursive: true, force: true });
  mkdirSync(join(root, RESUME_DIR), { recursive: true });
  for (const file of files)
    copyFileSync(join(root, 'drizzle', file), join(root, RESUME_DIR, file));
  writeFileSync(join(root, RESUME_WRANGLER), JSON.stringify(wrangler));
  writeFileSync(join(root, RESUME_CONFIG), JSON.stringify(project));
}

export function clearResume() {
  const root = process.cwd();
  for (const path of [RESUME_CONFIG, RESUME_WRANGLER, RESUME_DIR])
    rmSync(join(root, path), { recursive: true, force: true });
}

/**
 * `wrangler d1 migrations apply --remote` for xAPI. A transport error resumes
 * after the last file with a remote receipt instead of starting over. It
 * keeps resuming while runs confirm new files and stops only after
 * `stalls` consecutive runs confirm nothing.
 */
export async function migrate(env, { stalls: maxStalls = 6 } = {}) {
  ensureBuild();
  const files = readdirSync(join(process.cwd(), 'drizzle'))
    .filter((file) => file.endsWith('.sql'))
    .sort();
  const state = { applied: new Set(), already: new Set() };
  try {
    for (let stalls = 0; ;) {
      const remaining = remainingMigrations(files, [
        ...state.applied,
        ...state.already,
      ]);
      if (!remaining.length) break;
      const resuming = remaining.length < files.length;
      if (resuming) writeResume(remaining);
      const { ok, json } = xapi(
        [
          'd1',
          'migrations',
          'apply',
          '--binding',
          'DB',
          '--env',
          env,
          ...(resuming ? ['--config', RESUME_CONFIG] : []),
        ],
        { allowFailure: true },
      );
      const result = ok ? json : { ...json.detail, error: json.error };
      // Receipts already returned stay valid whether or not the run finished.
      const fresh = recordReceipts(
        files,
        state,
        summarizeMigrations({ completed: result.completed ?? [] }),
      );
      if (ok) break;
      stalls = fresh ? 0 : stalls + 1;
      if (!isRetryableFailure(result) || stalls >= maxStalls)
        throw new Error(
          `${env} migration stopped at ${result.failedMigration}: ${result.error}. Inspect before retrying.`,
        );
      const wait = retryDelayMs(Math.max(stalls, 1));
      const confirmed = state.applied.size + state.already.size;
      log(
        `${env}: transport error at ${result.failedMigration}; resuming in ${wait / 1000}s (${confirmed}/${files.length} confirmed${fresh ? '' : `, no progress ${stalls}/${maxStalls}`})`,
      );
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  } finally {
    clearResume();
  }
  const applied = [...state.applied].sort((a, b) => a.localeCompare(b));
  log(
    `${env}: ${applied.length ? `applied ${applied.join(', ')}` : 'no pending migrations'} (${state.already.size} already applied)`,
  );
  return applied;
}

/**
 * `workers push`, waiting out an unresolved artifact confirmation: poll the
 * upload until READY, then push again, which reuses the immutable artifact.
 */
async function push(env, { polls = 40 } = {}) {
  for (let round = 0; ; round++) {
    const { ok, json } = xapi(['push', '--env', env, '--non-interactive'], {
      allowFailure: true,
    });
    if (ok) return json;
    const upload = pendingUpload(json);
    if (!upload || round >= 2)
      throw new Error(
        `xapi-to workers push failed: ${JSON.stringify(json).slice(0, 800)}`,
      );
    log(
      `${env}: artifact upload ${upload} still confirming; waiting for READY`,
    );
    for (let poll = 1; ; poll++) {
      const status = xapi(['upload-status', WORKER_ID, '--upload', upload], {
        allowFailure: true,
      }).json;
      if (status?.status === 'READY') break;
      if (status?.status === 'FAILED' || poll >= polls)
        throw new Error(
          `artifact upload ${upload} did not become READY: ${JSON.stringify(status).slice(0, 400)}`,
        );
      await new Promise((resolve) => setTimeout(resolve, 15000));
    }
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
  return head;
}

/**
 * Tell Kanby which commit production now runs, so cards mark their merged
 * delivery PRs as live. Only with an explicit KANBY_TOKEN (the Kanby
 * project's agent), never a stored CLI login that may belong to another
 * project. A failure here never fails the release.
 */
function recordRelease(commit) {
  if (!process.env.KANBY_TOKEN) {
    log('kanby: KANBY_TOKEN not set; release not recorded on cards');
    return;
  }
  const result = run(process.execPath, [
    'packages/cli/bin/kanby.js',
    'deploy',
    'record',
    '--env',
    'production',
    '--commit',
    commit,
  ]);
  log(
    result.status === 0
      ? `kanby: ${result.output.trim()}`
      : `warning: kanby deploy record failed (${result.output.trim().slice(-300)}); rerun it by hand`,
  );
}

async function deploy({ production, skipGauntlet }) {
  const head = preflight();
  const source = head.slice(0, 7);
  log(`releasing ${source}`);
  if (!skipGauntlet) run('npm', ['run', 'gauntlet'], { inherit: true });
  await migrate('preview');
  const pushed = await push('preview');
  const artifact = pushed.artifact?.id;
  if (!artifact) throw new Error('push returned no artifact');
  log(`preview: artifact ${artifact}, deployment ${pushed.deployment?.id}`);
  fixSchedules({ requireProduction: false });
  await smoke('preview');
  if (!production) {
    log(`preview verified. Promote with: npm run deploy:xapi -- --production`);
    return;
  }
  await migrate('production');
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
  recordRelease(head);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.command === 'migrate') await migrate(args.env);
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
