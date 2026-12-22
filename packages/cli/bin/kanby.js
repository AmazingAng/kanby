#!/usr/bin/env node

import { chmod, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, extname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { deployCommand } from './deploy.js';
import { runnerCommand } from './runner.js';
import { sessionCommand } from './session.js';
import {
  archiveReasons,
  checklistActions,
  criterionVerifiers,
  githubDeliveryRoles,
  maxDeliveryEvidence,
  maxDeliveryEvidenceLength,
  taskTags,
  turnReasons,
} from './task-protocol.js';

function githubLinksText(task) {
  const links = task.githubLinks ?? (task.githubLink ? [task.githubLink] : []);
  if (!links.length) return '';
  return [
    'GitHub:',
    ...links.map((link) => {
      const label =
        link.kind === 'pull_request'
          ? `PR (${link.deliveryRole ?? 'required'})`
          : link.primaryIssue
            ? 'Main Issue'
            : 'Issue';
      const details = [
        link.repository && link.number
          ? `${link.repository}#${link.number}`
          : link.url,
        link.state,
        link.release
          ? `live ${link.release.commit.slice(0, 7)}`
          : link.state === 'merged' && link.releaseTracked
            ? 'not live yet'
            : null,
        link.ciStatus ? `CI ${link.ciStatus}` : null,
      ].filter(Boolean);
      return `- ${label}: ${details.join(' · ')}${details[0] !== link.url ? ` — ${link.url}` : ''}`;
    }),
  ].join('\n');
}

const DEFAULT_URL = 'https://kanby.dev';
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const CONTENT_TYPES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.log': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.html': 'text/html',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.tar': 'application/x-tar',
};
const VERSION = JSON.parse(
  await readFile(new URL('../package.json', import.meta.url), 'utf8'),
).version;
const configPath = join(
  process.env.XDG_CONFIG_HOME || join(homedir(), '.config'),
  'kanby',
  'config.json',
);
const args = process.argv.slice(2);

function normalizeServerUrl(value) {
  let url;
  try {
    url = new URL(String(value));
  } catch {
    throw new Error('Kanby URL must be an absolute HTTPS origin');
  }
  const loopback =
    url.hostname === 'localhost' ||
    url.hostname === '127.0.0.1' ||
    url.hostname === '[::1]';
  if (
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) ||
    url.username ||
    url.password ||
    (url.pathname !== '/' && url.pathname !== '') ||
    url.search ||
    url.hash
  )
    throw new Error(
      'Kanby URL must be an HTTPS origin (HTTP is allowed only on loopback)',
    );
  return url.origin;
}

function option(name, fallback) {
  const index = args.indexOf(`--${name}`);
  if (index === -1) return fallback;
  const value = args[index + 1];
  return value !== undefined && !value.startsWith('--') ? value : true;
}

function options(name) {
  return args.flatMap((flag, index) =>
    flag === `--${name}`
      ? [
          args[index + 1] && !args[index + 1].startsWith('--')
            ? args[index + 1]
            : true,
        ]
      : [],
  );
}

function has(name) {
  return args.includes(`--${name}`);
}

function positional() {
  const values = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index].startsWith('--')) {
      if (args[index + 1] !== undefined && !args[index + 1].startsWith('--'))
        index += 1;
      continue;
    }
    values.push(args[index]);
  }
  return values;
}

async function readConfig() {
  let config;
  try {
    config = JSON.parse(await readFile(configPath, 'utf8'));
  } catch {
    return { servers: {} };
  }
  if (!config || typeof config !== 'object') return { servers: {} };
  // Tokens are stored per server origin. Older configs kept one token next to
  // one URL; read them as a token for that URL only.
  const servers =
    config.servers && typeof config.servers === 'object' ? config.servers : {};
  if (typeof config.token === 'string' && config.token) {
    try {
      const legacyUrl = normalizeServerUrl(config.url || DEFAULT_URL);
      servers[legacyUrl] ??= { token: config.token };
    } catch {
      // An invalid legacy URL never receives the legacy token.
    }
  }
  return { url: config.url, servers };
}

async function saveConfig(config) {
  await mkdir(dirname(configPath), { recursive: true, mode: 0o700 });
  await writeFile(
    configPath,
    `${JSON.stringify({ version: 2, url: config.url, servers: config.servers }, null, 2)}\n`,
    { mode: 0o600 },
  );
  await chmod(configPath, 0o600);
}

async function credentials() {
  const config = await readConfig();
  const url = normalizeServerUrl(
    process.env.KANBY_URL || config.url || DEFAULT_URL,
  );
  return {
    url,
    // A saved token is only ever sent to the origin it was saved for, so a
    // KANBY_URL override cannot leak another server's token.
    token: process.env.KANBY_TOKEN || config.servers[url]?.token || '',
  };
}

/**
 * Reads the token from stdin up to the first newline or EOF. A pipe that never
 * sends anything fails after a timeout instead of hanging.
 */
function readStdinToken(timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    let value = '';
    const input = process.stdin;
    const finish = (error) => {
      clearTimeout(timer);
      input.removeListener('data', onData);
      input.removeListener('end', onEnd);
      input.pause();
      if (error) reject(error);
      else resolve(value.split(/\r?\n/)[0].trim());
    };
    const onData = (chunk) => {
      value += chunk;
      if (value.includes('\n') || value.length > 4096) finish();
    };
    const onEnd = () => finish();
    const timer = setTimeout(
      () => finish(new Error('Timed out waiting for the token on stdin')),
      timeoutMs,
    );
    input.setEncoding('utf8');
    input.on('data', onData);
    input.on('end', onEnd);
    input.resume();
  });
}

function promptHidden(question) {
  return new Promise((resolve, reject) => {
    const input = process.stdin;
    let value = '';
    process.stderr.write(question);
    input.setRawMode(true);
    input.resume();
    input.setEncoding('utf8');
    const finish = (error) => {
      input.setRawMode(false);
      input.pause();
      input.removeListener('data', onData);
      process.stderr.write('\n');
      if (error) reject(error);
      else resolve(value.trim());
    };
    const onData = (chunk) => {
      for (const character of chunk) {
        if (character === '\u0003') return finish(new Error('Cancelled'));
        if (character === '\r' || character === '\n') return finish();
        if (character === '\u007f' || character === '\b')
          value = value.slice(0, -1);
        else value += character;
      }
    };
    input.on('data', onData);
  });
}

/** --token-stdin, the hidden prompt, KANBY_TOKEN, or --token (discouraged). */
async function loginToken() {
  const flag = option('token', undefined);
  if (flag !== undefined) {
    console.error(
      'Warning: --token exposes the token in shell history and process lists. Prefer --token-stdin or the prompt.',
    );
    return String(flag);
  }
  if (has('token-stdin')) return readStdinToken();
  if (process.env.KANBY_TOKEN) return process.env.KANBY_TOKEN;
  if (process.stdin.isTTY) return promptHidden('Kanby Agent Token: ');
  throw new Error(
    'No terminal for the token prompt: pipe it with --token-stdin or set KANBY_TOKEN',
  );
}

function apiError(status, payload) {
  const message =
    payload?.error?.message || payload?.error || `Kanby API returned ${status}`;
  const error = new Error(message);
  error.status = status;
  return error;
}

async function request(path, init = {}, credentialOverride) {
  const { url, token } = credentialOverride ?? (await credentials());
  if (!token) {
    const error = new Error(
      'Not authenticated. Set KANBY_TOKEN or run: kanby auth login',
    );
    error.status = 401;
    throw error;
  }
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${token}`);
  if (typeof init.body === 'string')
    headers.set('Content-Type', 'application/json');
  const response = await fetch(`${url}${path}`, {
    ...init,
    headers,
    redirect: 'error',
  });
  warnIfOutdated(response.headers.get('kanby-cli-version'));
  return response;
}

/** Compares dotted release numbers; returns >0 when `a` is newer. */
function compareVersions(a, b) {
  const left = String(a).split('.').map(Number);
  const right = String(b).split('.').map(Number);
  for (let index = 0; index < 3; index += 1) {
    const difference = (left[index] || 0) - (right[index] || 0);
    if (difference) return difference;
  }
  return 0;
}

let outdatedWarned = false;
function warnIfOutdated(latest) {
  if (
    outdatedWarned ||
    !latest ||
    !/^\d+\.\d+\.\d+$/.test(latest) ||
    compareVersions(latest, VERSION) <= 0
  )
    return;
  outdatedWarned = true;
  console.error(
    `kanby: this CLI is ${VERSION}; the server documents ${latest}. Update it from a Kanby checkout: npm install --global ./packages/cli`,
  );
}

async function api(path, init = {}, credentialOverride) {
  const response = await request(path, init, credentialOverride);
  const payload = await response.json().catch(() => null);
  if (!response.ok || payload?.ok === false)
    throw apiError(response.status, payload);
  return payload?.data;
}

function size(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function attachmentLine(attachment) {
  const report =
    attachment.purpose === 'report'
      ? `\treport v${attachment.version ?? 1}${attachment.latest === false ? ' (superseded)' : ''}`
      : '';
  return `${attachment.id}\t${size(attachment.size).padStart(9)}\t${attachment.contentType}\t${attachment.name}${report}`;
}

async function uploadFile(reference, path, { purpose, name, type, key }) {
  const info = await stat(path).catch(() => null);
  if (!info?.isFile()) throw new Error(`${path} is not a readable file`);
  if (info.size === 0) throw new Error(`${path} is empty`);
  if (info.size > MAX_ATTACHMENT_BYTES)
    throw new Error(`${path} exceeds the 10 MB attachment limit`);
  const form = new FormData();
  form.set('task', reference);
  form.set('purpose', purpose);
  form.set(
    'file',
    new File([await readFile(path)], name ?? basename(path), {
      type:
        type ??
        CONTENT_TYPES[extname(path).toLowerCase()] ??
        'application/octet-stream',
    }),
  );
  return api('/api/v1/attachments', {
    method: 'POST',
    headers: { 'Idempotency-Key': key },
    body: form,
  });
}

/**
 * Uploads every `--report <file>` as a report of the card. Their
 * `attachment:<id>` references become evidence of the command that follows.
 */
async function uploadReports(reference) {
  const paths = options('report');
  if (paths.some((path) => path === true))
    throw new Error('--report requires a file path');
  const base = option('idempotency-key', undefined);
  const reports = [];
  for (const [index, path] of paths.entries()) {
    const report = await uploadFile(reference, path, {
      purpose: 'report',
      key:
        typeof base === 'string'
          ? `${base}-report-${index + 1}`
          : `report-${randomUUID()}`,
    });
    if (!has('json'))
      console.error(
        `Uploaded report ${report.name} v${report.version ?? 1} (${report.ref})`,
      );
    reports.push(report);
  }
  return reports;
}

/** Runs a command after its reports were uploaded; on failure, says how to reuse them. */
async function withReports(reports, run) {
  try {
    return await run();
  } catch (error) {
    if (reports.length && error instanceof Error)
      error.message += `\nThe reports were uploaded; retry with ${reports.map((report) => `--evidence ${report.ref}`).join(' ')} instead of uploading them again.`;
    throw error;
  }
}

function dispositionFileName(header) {
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(header ?? '')?.[1];
  if (encoded) {
    try {
      return decodeURIComponent(encoded);
    } catch {
      // Fall through to the ASCII filename.
    }
  }
  return /filename="([^"]*)"/i.exec(header ?? '')?.[1] ?? '';
}

function safeLocalName(name) {
  const cleaned = basename(String(name).replace(/\\/g, '/'))
    .replace(/\p{Cc}/gu, '_')
    .trim();
  return cleaned && cleaned !== '.' && cleaned !== '..'
    ? cleaned
    : 'attachment';
}

function out(data, formatter) {
  if (has('json')) console.log(JSON.stringify(data, null, 2));
  else console.log(formatter(data));
}

function date(value) {
  return value ? new Date(value).toLocaleString() : 'never';
}

function workOptions() {
  const workType = option('type', undefined);
  const priority = option('priority', undefined);
  if (
    workType !== undefined &&
    !['feature', 'bug', 'improvement', 'task'].includes(workType)
  )
    throw new Error('--type must be feature, bug, improvement or task');
  if (
    priority !== undefined &&
    !['P0', 'P1', 'P2', 'P3', 'none'].includes(priority)
  )
    throw new Error('--priority must be P0, P1, P2, P3 or none');
  return { workType, priority: priority === 'none' ? null : priority };
}
function relationOption() {
  const flags = args.filter(
    (flag) => flag === '--fixes' || flag === '--related',
  );
  if (!flags.length) return undefined;
  const kind = flags[0].slice(2);
  const target = option(kind);
  if (flags.length !== 1 || typeof target !== 'string' || !target.trim())
    throw new Error('Use exactly one --fixes <ref> or --related <ref>');
  return { kind, target };
}

function taskLine(task) {
  const ownerLogins = (task.owners?.length ? task.owners : [task.owner])
    .filter((owner) => owner?.login)
    .map((owner) => `@${owner.login}`);
  const owner = ownerLogins.length ? ownerLogins.join(', ') : 'unassigned';
  return `${task.ref}\t${task.status.padEnd(8)}\t${owner.padEnd(18)}\t${[task.priority, task.workType !== 'task' && task.workType, task.title].filter(Boolean).join(' ')}`;
}

function waited(ms) {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

function turnLine(turn) {
  if (!turn) return 'Turn: nobody';
  return `Turn: ${turn.label} · ${turn.reasonLabel} (${turn.reason}) since ${date(turn.since)}${turn.note ? `\n  ${turn.note}` : ''}`;
}

function deliveryLines(submission) {
  const lines = [
    `Delivery: ${submission.state}`,
    ...submission.evidence.map((entry) => `- ${entry}`),
  ];
  if (submission.state === 'stale') {
    lines.push(
      'Changed since it was submitted:',
      ...(submission.changes ?? []).map((change) => `- ${change}`),
    );
    if (submission.currentVersion)
      lines.push(
        `Check the changes, then accept it as it is now with --current-version ${submission.currentVersion}, or ask the submitter to submit again.`,
      );
    else lines.push('Ask the submitter to submit again before approval.');
  }
  return lines.join('\n');
}

function briefLine(brief) {
  return brief
    ? `Current state (${brief.updatedBy}, ${date(brief.updatedAt)}):\n  ${brief.text.replace(/\n/g, '\n  ')}`
    : '';
}

function agentOwnerLine(agent) {
  if (!agent) return 'Agent: nobody (claiming makes you responsible)';
  const state =
    agent.status === 'paused'
      ? ' · paused'
      : agent.available
        ? ''
        : ' · unavailable';
  return `Agent: ${agent.label}${state}`;
}

function eventLine(event) {
  const who =
    event.source === 'agent' && event.actor?.login
      ? `${event.actor.login}/${event.actor.name}`
      : event.actor?.name || event.source;
  const body = event.body ? `\n    ${event.body.replace(/\n/g, '\n    ')}` : '';
  return `- ${new Date(event.createdAt).toISOString()} ${who}: ${event.summary}${body}`;
}

function nextLines(data) {
  const lines = [`${data.agent.label}`];
  if ('recommendation' in data) {
    const describe = (item) => `${item.ref}  ${item.title}
  ${item.reason}。${item.nextAction}
  ${item.command}`;
    lines.push(
      data.recommendation
        ? '\n推荐\n' + describe(data.recommendation)
        : data.emptyReason,
    );
    if (data.alternatives.length)
      lines.push('\n备选', ...data.alternatives.map(describe));
    if (data.turns.length || data.reviews?.length || data.mentions.length)
      lines.push(
        `\n收件箱 · 轮次 ${data.turns.length} · 阶段验收 ${data.reviews?.length ?? 0} · @ ${data.mentions.length}（kanby next --json 查看详情）`,
      );
    return lines.join('\n');
  }
  lines.push(
    data.turns.length ? '\nYour turn:' : '\nYour turn: nothing waiting',
  );
  for (const item of data.turns)
    lines.push(
      `${item.ref}\t${item.turn?.reasonLabel ?? ''}\t${item.turn?.label ?? ''}\twaiting ${waited(item.waitingMs)}\t${item.unreadCount ? `${item.unreadCount} new` : ''}\t${item.title}${item.turn?.note ? `\n  ${item.turn.note}` : ''}`,
    );
  for (const item of data.reviews ?? [])
    lines.push(
      `${item.ref}\t阶段验收 ${item.review.title}\t等待验收，开发可以继续`,
    );
  lines.push(data.mentions.length ? '\nMentions:' : '\nMentions: none open');
  for (const item of data.mentions)
    lines.push(
      `${item.ref}\t@ by ${item.mention.by}\twaiting ${waited(item.waitingMs)}\t${item.title}${item.mention.body ? `\n  ${item.mention.body}` : ''}`,
    );
  if (data.turns.length || data.mentions.length)
    lines.push(
      '\nRead each card with: kanby task get <ref> (repeat while it says more unread remain)',
    );
  return lines.join('\n');
}

function checklistLines(criteria = []) {
  return criteria.length
    ? criteria
        .map(
          (criterion, index) =>
            `${index + 1}. [${criterion.completed ? 'x' : ' '}] ${criterion.body}${criterion.requiresScreenshot ? ' [needs screenshot]' : ''}\t${criterion.id.slice(0, 8)}`,
        )
        .join('\n')
    : 'No acceptance criteria';
}

function resolveCriterion(criteria, reference) {
  if (/^[1-9]\d*$/.test(reference)) {
    const criterion = criteria[Number(reference) - 1];
    if (!criterion)
      throw new Error(`Checklist item ${reference} is out of range`);
    return criterion;
  }
  const matches = criteria.filter(
    (criterion) =>
      criterion.id === reference || criterion.id.startsWith(reference),
  );
  if (matches.length !== 1)
    throw new Error(
      matches.length
        ? `Checklist item prefix ${reference} is ambiguous`
        : `Checklist item ${reference} was not found`,
    );
  return matches[0];
}

function usage() {
  return `Kanby CLI

Usage:
  kanby auth login [--url <URL>] [--token-stdin]   (token from the prompt, stdin or KANBY_TOKEN)
  kanby auth status [--json]
  kanby project list [--json]
  kanby report --from YYYY-MM-DD --to YYYY-MM-DD [--timezone Asia/Shanghai] [--json]
  kanby activity [--task <ref>] [--cursor <cursor>] [--limit 1..50] [--json]
  kanby deploy record --env <name> [--commit <rev>] [--repo owner/name] [--json]
                     (run in the repository after a release: marks the merged PRs it contains as live)
  kanby deploy pending [--env <name>] [--json]   (merged PRs on cards not yet live there)
  kanby session start --client <name> [--id <uuid>] [--task <ref>] [--context <label>] [--json]
  kanby session get|events <session-id> [--json]
  kanby session list [--task <ref>] [--member <id>] [--cursor <cursor>] [--json]
  kanby session prompt|note|heartbeat|pause|resume <session-id> [--event-id <uuid>] [--json]
  kanby session wait <session-id> --reason input|review|approval|acceptance|external [--json]
  kanby session reply <session-id> --request <wait-id> --decision continue|accept|changes|defer [--json]
  kanby session unblock <session-id> --request <wait-id> [--json]
  kanby session end <session-id> --outcome completed|handed-off|cancelled|failed [--json]
  kanby session report --from YYYY-MM-DD --to YYYY-MM-DD [--timezone Asia/Shanghai] [--json]
  kanby session run --client <name> [--task <ref>] -- <command> [args...]
  kanby session hooks --client claude-code --json
  kanby next [--json]
  kanby runner <project-slug>/KANBY-<number> [--watch] -- <local-program> [args...]
  kanby task list [--status ideas|building|shipped] [--json]
  kanby task context <ref> [--json]
  kanby task get <ref> [--no-mark-read] [--unread-limit 1..50] [--after <cursor>]
                 [--thread-cursor <cursor>] [--thread-limit 1..50] [--json]
  kanby task comment <ref> <text>            (@login or @login/agent mentions notify)
  kanby task mention <ref> @login[/agent] [<text>]
  kanby task handoff <ref> --to @login|@login/agent|@login/<agent>|owner|self
                     [--reason developing|awaiting_acceptance|awaiting_decision|blocked|awaiting_review]
                     [--note <what to check>] [--keep-claim]
  kanby task ask <ref> <question> [--option <choice> ...] [--to @login]
                 (hands the card to a person for a decision; their answer hands it back)
  kanby task checklist <ref> [--json]
  kanby task checklist add <ref> <criterion> [--verifier human|agent|ci] [--workflow <id>]
                         [--require screenshot]   (a human check that needs a screenshot)
  kanby task checklist edit <ref> <item-number-or-id> <criterion> [--require screenshot|any]
  kanby task checklist check|uncheck|remove <ref> <item-number-or-id> [--evidence <text>] [--report <file> ...]
  kanby task create <title> [--status <status>] [--note <text>] [--due YYYY-MM-DD]
                         [--ownerId <member-id>] [--turnUserId <member-id>]
                         [--type task|feature|bug|improvement] [--priority P0|P1|P2|P3]
                         [--fixes <ref> | --related <ref>]
  kanby task classify <ref> [--type <type>] [--priority P0|P1|P2|P3|none]
  kanby task relate <ref> (--fixes <ref> | --related <ref>) [--remove]
  kanby task update <ref> [--title <title>] [--note <text>] [--status <status>] [--due <date>] [--tag 产品|设计|代码|增长]
  kanby task approve <ref> --note <result> [--evidence <proof> ...] [--report <file> ...] [--revision <n>] [--submission <id>]
                     [--current-version <v>]   (accept a changed delivery as it is now)
  kanby task approve <ref> --review <stage-id> --note <result> [--revision <n>]
  kanby task review <ref> [--plan <stage.json>] [--json]
  kanby task split <ref> <title> [<title> ...]
  kanby task split <ref> --plan <plan.json> [--json]
  kanby task claim <ref> [--lease 15]
  kanby task issue <ref> --repo <owner/repo> [--json]
  kanby task heartbeat <ref> [--lease 15]
  kanby task progress <ref> <conclusion> [--next <next step>] [--needs <who, e.g. @login>]
  kanby task brief <ref> <current state> | --clear   (rewrites the card's current state as a whole)
  kanby task link <ref> <github-issue-or-pr-url> [--role required|reference]
  kanby task attach <ref> <file> [--name <name>] [--type <mime>]  (10 MB/file, 10 per task)
  kanby task attach <ref> --report <file> [--name <name>]  (a report: same name = new version, 50 MB/task, not in the 10)
  kanby task attachments <ref> [--json]
  kanby task download <attachment-id> [--output <path>] [--force]
  kanby task submit <ref> [--to owner|@login] [--note <text>] [--evidence <link-or-description> ...] [--report <file> ...]
  kanby task evidence add <ref> [<link-or-description>] [--report <file> ...]
      (--report uploads the file as a report of the card and links it as attachment:<id> evidence)
  kanby task archive <ref> [--reason accepted|cancelled|duplicate]
  kanby task release <ref>
  kanby task depend <ref> --on <ref> [--remove]   (wait for another card; its completion hands the turn back)

Environment: KANBY_TOKEN, KANBY_URL (default: https://kanby.dev)`;
}

async function mutate(id, action, extra = {}, operation = action) {
  return api('/api/v1/tasks', {
    method: 'PATCH',
    headers: {
      'Idempotency-Key': String(
        option('idempotency-key', `${operation}-${randomUUID()}`),
      ),
    },
    body: JSON.stringify({ id, action, ...extra }),
  });
}

async function main() {
  const [group, command, first, ...rest] = positional();
  const separator = args.indexOf('--');
  const ownArgs = separator < 0 ? args : args.slice(0, separator);
  if (group === 'runner' && !ownArgs.includes('--help')) {
    await runnerCommand(args.slice(1), api, await credentials());
    return;
  }
  if (group === 'session' && !ownArgs.includes('--help')) {
    await sessionCommand(args.slice(1), api);
    return;
  }
  if (group === 'deploy' && !ownArgs.includes('--help')) {
    await deployCommand(args.slice(args.indexOf('deploy') + 1), api);
    return;
  }
  if (has('version')) {
    console.log(VERSION);
    return;
  }
  if (!group || has('help') || group === 'help') {
    console.log(usage());
    return;
  }

  if (group === 'report') {
    const from = option('from', ''),
      to = option('to', ''),
      timezone = option('timezone', 'UTC');
    if (
      typeof from !== 'string' ||
      typeof to !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}$/.test(from) ||
      !/^\d{4}-\d{2}-\d{2}$/.test(to) ||
      typeof timezone !== 'string'
    )
      throw new Error(
        'report requires --from YYYY-MM-DD --to YYYY-MM-DD and an optional --timezone',
      );
    const data = await api(
      `/api/v1/metrics?${new URLSearchParams({ from, to, timezone })}`,
    );
    out(data, (r) =>
      [
        `${r.period.from} – ${r.period.to} (${r.period.timeZone})`,
        `History: ${r.coverage.complete ? 'complete' : 'incomplete'}${r.period.provisional ? ' · provisional' : ''}`,
        `Observed top-level throughput: ${r.team.throughput}`,
        `Planned completion: ${r.team.plannedCompleted}/${r.team.planned} (${r.team.completionRate === null ? 'unavailable' : (100 * r.team.completionRate).toFixed(1) + '%'})`,
        `Member equivalents: ${r.team.memberEquivalents.toFixed(2)}`,
        `Tasks per member equivalent: ${r.team.perMemberThroughput === null ? 'unavailable' : r.team.perMemberThroughput.toFixed(2)}`,
        ...(r.team.medianAcceptanceHours == null
          ? []
          : [
              `Median delivery-to-acceptance: ${r.team.medianAcceptanceHours.toFixed(1)} h (${r.team.acceptanceSampleSize} samples)`,
            ]),
        'Task counts are not a productivity ranking or proof of deployment.',
        ...r.people.map(
          (p) =>
            `${p.name}\tcredit ${p.completionCredit.toFixed(2)}\tmember equivalent ${p.memberEquivalent.toFixed(2)}`,
        ),
      ].join('\n'),
    );
    return;
  }
  if (group === 'activity') {
    const params = new URLSearchParams();
    for (const key of ['task', 'cursor', 'limit']) {
      const value = option(key, undefined);
      if (value === true) throw new Error(`--${key} requires a value`);
      if (value !== undefined) params.set(key, value);
    }
    const data = await api(`/api/v1/activity?${params}`);
    out(data, (page) =>
      [
        ...page.events.map(
          (e) =>
            `${new Date(e.createdAt).toISOString()}\t${e.taskId}\t${e.source}\t${e.summary}${e.body ? '\n' + e.body : ''}`,
        ),
        page.nextCursor ? `Next cursor: ${page.nextCursor}` : 'End of history',
      ].join('\n'),
    );
    return;
  }
  if (group === 'next') {
    const data = await api('/api/v1/next');
    out(data, nextLines);
    return;
  }
  if (group === 'auth' && command === 'login') {
    const url = normalizeServerUrl(
      option('url', process.env.KANBY_URL || DEFAULT_URL),
    );
    const token = await loginToken();
    if (!token.startsWith('kby_'))
      throw new Error(
        'Pass a Kanby Agent Token at the prompt, with --token-stdin, or with KANBY_TOKEN',
      );
    const project = (await api('/api/v1/projects', {}, { token, url }))[0];
    if (!project) throw new Error('The Agent Token does not have a project');
    const current = await readConfig();
    await saveConfig({
      url,
      servers: { ...current.servers, [url]: { token } },
    });
    console.log(`Authenticated for ${project.name} (${project.slug})`);
    return;
  }
  if (group === 'auth' && command === 'status') {
    const project = (await api('/api/v1/projects'))[0];
    const { url } = await credentials();
    out(
      { authenticated: true, url, project },
      (value) =>
        `Authenticated\nProject: ${value.project.name}\nURL: ${value.url}`,
    );
    return;
  }
  if (group === 'project' && command === 'list') {
    const projects = await api('/api/v1/projects');
    out(projects, (items) =>
      items
        .map((project) => `${project.id}\t${project.slug}\t${project.name}`)
        .join('\n'),
    );
    return;
  }
  if (group !== 'task')
    throw new Error(`Unknown command: ${group} ${command || ''}`.trim());

  if (command === 'list') {
    const status = option('status', '');
    const tasks = await api(
      `/api/v1/tasks${status ? `?status=${encodeURIComponent(status)}` : ''}`,
    );
    out(tasks, (items) =>
      items.length ? items.map(taskLine).join('\n') : 'No tasks',
    );
    return;
  }
  if (command === 'context') {
    if (!first) throw new Error('Task ref is required');
    const auth = await credentials();
    const params = new URLSearchParams({
      id: first,
      markRead: '0',
      threadLimit: '10',
    });
    const [details, projects] = await Promise.all([
      api(`/api/v1/tasks?${params}`, {}, auth),
      api('/api/v1/projects', {}, auth),
    ]);
    const {
      claim,
      githubIssue,
      thread,
      threadNextCursor,
      unread,
      unreadHasMore,
      unreadNextCursor,
      lastRead,
      lastReadAt,
      updates: _updates,
      ...task
    } = details;
    const context = {
      project: projects[0],
      task,
      claim,
      githubIssue,
      conversation: {
        thread,
        threadNextCursor,
        unread,
        unreadHasMore,
        unreadNextCursor,
        lastRead,
        lastReadAt,
      },
    };
    out(context, (item) =>
      [
        item.project?.name,
        taskLine(task),
        turnLine(task.turn),
        agentOwnerLine(task.agent),
        task.blockedBy?.length
          ? `Waiting for: ${task.blockedBy.map((blocker) => `${blocker.ref}${blocker.done ? ' (done)' : ''}`).join(', ')}`
          : '',
        task.relatedQuality && task.relatedContext?.length
          ? `Open bugs: ${task.relatedQuality.bugs} · Improvements: ${task.relatedQuality.improvements} · ${Object.entries(
              task.relatedQuality.priorities,
            )
              .map(([p, n]) => p + ' ' + n)
              .join(' · ')}`
          : '',
        ...(task.relatedContext ?? []).map((card) =>
          [
            `${card.kind} ${card.ref} · ${card.status} · ${card.title}`,
            card.via
              ?.map((origin) => origin.ref + ' ' + origin.kind)
              .join(', '),
            card.summary,
            ...card.pullRequests.map((pr) =>
              [pr.role, pr.url, pr.state, pr.head].filter(Boolean).join(' '),
            ),
          ]
            .filter(Boolean)
            .join('\n  '),
        ),
        briefLine(task.brief),
        task.note,
        task.submission ? `\n${deliveryLines(task.submission)}` : '',
        task.stageReviews?.length
          ? `\nStage reviews:\n${task.stageReviews.map((r) => `- ${r.title}: ${r.state} (v${r.revision})`).join('\n')}`
          : '',
        task.acceptanceCriteria?.length
          ? `\nAcceptance criteria:\n${checklistLines(task.acceptanceCriteria)}`
          : '',
        claim
          ? `Claimed by ${claim.agentName} until ${date(claim.leaseExpiresAt)}`
          : '',
        githubLinksText(task),
        githubIssue?.repositories?.length
          ? `Issue repositories: ${githubIssue.repositories.map((repository) => repository.repository).join(', ')}`
          : '',
        thread?.length
          ? `\nConversation:\n${thread.map(eventLine).join('\n')}`
          : '',
        unread?.length
          ? `\nUnread: ${unread.length}${unreadHasMore ? '+' : ''} · kanby task get ${first} to acknowledge`
          : '',
      ]
        .filter(Boolean)
        .join('\n'),
    );
    return;
  }
  if (command === 'get') {
    if (!first) throw new Error('Task ref is required');
    const params = new URLSearchParams({ id: first });
    if (has('no-mark-read')) params.set('markRead', '0');
    for (const [flag, key] of [
      ['unread-limit', 'unreadLimit'],
      ['after', 'after'],
      ['thread-cursor', 'threadCursor'],
      ['thread-limit', 'threadLimit'],
    ]) {
      const value = option(flag, undefined);
      if (value === true) throw new Error(`--${flag} requires a value`);
      if (value !== undefined) params.set(key, value);
    }
    const task = await api(`/api/v1/tasks?${params}`);
    out(task, (item) =>
      [
        taskLine(item),
        turnLine(item.turn),
        agentOwnerLine(item.agent),
        briefLine(item.brief),
        item.unread?.length
          ? `\nNew since your last read (${item.unread.length}${item.unreadHasMore ? ', more remain' : ''}):\n${item.unread.map(eventLine).join('\n')}`
          : '\nNo new conversation since your last read',
        item.unreadHasMore
          ? has('no-mark-read')
            ? `More unread: kanby task get ${first} --no-mark-read --after ${item.unreadNextCursor}`
            : `More unread: run kanby task get ${first} again (only shown entries were marked read)`
          : '',
        item.threadNextCursor
          ? `Older thread: kanby task get ${first} --no-mark-read --thread-cursor ${item.threadNextCursor}`
          : '',
        '',
        item.note || '(no notes)',
        item.acceptanceCriteria?.length
          ? `\nAcceptance criteria:\n${item.acceptanceCriteria
              .map(
                (criterion) =>
                  `- [${criterion.completed ? 'x' : ' '}] ${criterion.body}`,
              )
              .join('\n')}`
          : '',
        item.claim
          ? `\nClaimed by ${item.claim.agentName} until ${date(item.claim.leaseExpiresAt)}`
          : '',
        githubLinksText(item),
        item.updates?.length
          ? `\nActivity:\n${item.updates.map((update) => `- ${update.agentName}: ${update.message}`).join('\n')}`
          : '',
      ].join('\n'),
    );
    return;
  }
  if (
    ['create', 'update'].includes(command) &&
    option('due', undefined) === true
  )
    throw new Error(
      '--due requires a date (YYYY-MM-DD); use --due "" to leave it unset or clear it',
    );

  if (command === 'relate') {
    const relation = relationOption();
    if (!first || !relation)
      throw new Error(
        'Usage: kanby task relate <ref> (--fixes <ref> | --related <ref>) [--remove]',
      );
    const data = await mutate(first, 'relate', {
      relation,
      remove: has('remove'),
    });
    out(data, (item) =>
      item.changed ? 'Relation updated' : 'Relation unchanged',
    );
    return;
  }
  if (command === 'classify') {
    const { workType, priority } = workOptions();
    if (!first || (workType === undefined && priority === undefined))
      throw new Error('Provide a card and --priority or --type');
    const data = await mutate(first, 'classify', {
      changes: { workType, priority },
    });
    out(data, () => `Updated classification for ${first}`);
    return;
  }
  if (command === 'create') {
    if (!first) throw new Error('Task title is required');
    const ownerId = option('ownerId', undefined);
    const turnUserId = option('turnUserId', undefined);
    if (ownerId === true || turnUserId === true)
      throw new Error('--ownerId and --turnUserId require a member ID');
    const relation = relationOption();
    const classification = workOptions();
    const data = await api('/api/v1/tasks', {
      method: 'POST',
      headers: {
        'Idempotency-Key': String(
          option('idempotency-key', `create-${randomUUID()}`),
        ),
      },
      body: JSON.stringify({
        ...classification,
        relation,
        title: [first, ...rest].join(' '),
        status: option('status', 'ideas'),
        note: option('note', ''),
        due: option('due', undefined),
        ownerId,
        turnUserId,
      }),
    });
    if (
      (relation && !data.relations?.some((l) => l.kind === relation.kind)) ||
      (classification.workType !== undefined &&
        classification.workType !== data.workType) ||
      (classification.priority !== undefined &&
        classification.priority !== data.priority)
    ) {
      throw new Error(
        `Created ${data.ref}, but the server did not confirm its classification or relation. Inspect the existing card before retrying.`,
      );
    }
    out(data, (item) => `Created ${taskLine(item)}`);
    return;
  }
  if (command === 'checklist') {
    if (!first) throw new Error('Task ref is required');
    if (!Object.hasOwn(checklistActions, first)) {
      const task = await api(`/api/v1/tasks?id=${encodeURIComponent(first)}`);
      out(task.acceptanceCriteria ?? [], checklistLines);
      return;
    }
    const verifier = option('verifier', undefined);
    const workflow = option('workflow', undefined);
    const evidence = option('evidence', undefined);
    const requires = option('require', undefined);
    if (
      verifier === true ||
      workflow === true ||
      evidence === true ||
      requires === true
    )
      throw new Error(
        '--verifier, --workflow, --evidence and --require require a value',
      );
    if (requires !== undefined && !['screenshot', 'any'].includes(requires))
      throw new Error('--require must be screenshot or any');
    if (requires !== undefined && first !== 'add' && first !== 'edit')
      throw new Error('--require only applies to checklist add and edit');
    if (verifier !== undefined && !criterionVerifiers.includes(verifier))
      throw new Error(
        `Verifier must be one of: ${criterionVerifiers.join(', ')}`,
      );
    const reference = rest[0];
    if (!reference) throw new Error('Task ref is required');
    if (first === 'add') {
      const body = rest.slice(1).join(' ').trim();
      if (!body) throw new Error('Acceptance criterion is required');
      const data = await mutate(reference, checklistActions.add, {
        body,
        // Only a person can attach a screenshot.
        verifier: verifier ?? (requires === 'screenshot' ? 'human' : undefined),
        workflow,
        requires,
      });
      out(data.acceptanceCriteria ?? [], checklistLines);
      return;
    }
    const itemReference = rest[1];
    if (!itemReference)
      throw new Error('Checklist item number or id is required');
    const task = await api(`/api/v1/tasks?id=${encodeURIComponent(reference)}`);
    const criterion = resolveCriterion(
      task.acceptanceCriteria ?? [],
      itemReference,
    );
    const extra = { criterionId: criterion.id };
    const reports = first === 'check' ? await uploadReports(reference) : [];
    if (first !== 'check' && options('report').length)
      throw new Error('--report only applies to checklist check');
    const checkEvidence = [
      ...(evidence === undefined ? [] : [evidence]),
      ...reports.map((report) => report.ref),
    ].join(' ');
    if (first === 'check' && checkEvidence) extra.evidence = checkEvidence;
    if (first === 'edit') {
      const body = rest.slice(2).join(' ').trim();
      if (!body) throw new Error('Acceptance criterion is required');
      extra.body = body;
      extra.verifier =
        verifier ?? (requires !== undefined ? criterion.verifier : undefined);
      extra.workflow =
        workflow ??
        (requires !== undefined && !verifier ? criterion.workflow : undefined);
      extra.requires = requires;
    }
    const data = await withReports(reports, () =>
      mutate(reference, checklistActions[first], extra),
    );
    out(data.acceptanceCriteria ?? [], checklistLines);
    return;
  }
  if (command === 'download') {
    if (!first) throw new Error('Attachment id is required');
    const response = await request(
      `/api/v1/attachments?id=${encodeURIComponent(first)}`,
    );
    if (!response.ok)
      throw apiError(response.status, await response.json().catch(() => null));
    const output = option('output', undefined);
    if (output === true) throw new Error('--output requires a path');
    const target =
      output ??
      safeLocalName(
        dispositionFileName(response.headers.get('content-disposition')),
      );
    const bytes = Buffer.from(await response.arrayBuffer());
    try {
      await writeFile(target, bytes, { flag: has('force') ? 'w' : 'wx' });
    } catch (error) {
      if (error?.code === 'EEXIST')
        throw new Error(`${target} already exists; pass --force to overwrite`);
      throw error;
    }
    out(
      { path: target, size: bytes.byteLength },
      (item) => `Saved ${item.path} (${size(item.size)})`,
    );
    return;
  }
  if (!first) throw new Error('Task ref is required');

  if (command === 'attachments') {
    const attachments = await api(
      `/api/v1/attachments?task=${encodeURIComponent(first)}`,
    );
    out(attachments, (items) =>
      items.length ? items.map(attachmentLine).join('\n') : 'No attachments',
    );
    return;
  }
  if (command === 'attach') {
    const report = option('report', undefined);
    if (report === true) throw new Error('--report requires a file path');
    const path = report ?? rest[0];
    if (!path) throw new Error('File path is required');
    if (report !== undefined && rest[0])
      throw new Error('Pass the file either as <file> or as --report <file>');
    const name = option('name', undefined);
    const type = option('type', undefined);
    if (name === true || type === true)
      throw new Error('--name and --type require a value');
    const data = await uploadFile(first, path, {
      purpose: report === undefined ? 'file' : 'report',
      name,
      type,
      key: String(option('idempotency-key', `attach-${randomUUID()}`)),
    });
    out(
      data,
      (item) =>
        `Attached ${attachmentLine(item)}${item.purpose === 'report' ? `\nLink it as evidence: ${item.ref}` : ''}`,
    );
    return;
  }
  if (command === 'update') {
    const fields = {};
    for (const name of ['title', 'note', 'status', 'due', 'tag', 'ownerId']) {
      const value = option(name, undefined);
      if (value !== undefined) fields[name] = value;
    }
    if (!Object.keys(fields).length)
      throw new Error('Pass at least one field to update');
    if (fields.tag !== undefined && !taskTags.includes(fields.tag))
      throw new Error(`Tag must be one of: ${taskTags.join(', ')}`);
    const data = await mutate(first, 'update', fields);
    out(data, (item) => `Updated ${taskLine(item)}`);
    return;
  }
  if (command === 'claim' || command === 'heartbeat') {
    const data = await mutate(first, command, {
      leaseMinutes: Number(option('lease', 15)),
    });
    out(
      data,
      (item) =>
        `${command === 'claim' ? 'Claimed' : 'Renewed'} ${item.task.ref} until ${date(item.claim.leaseExpiresAt)}${item.claim.owned ? '\nYou are now the responsible agent for this card.' : ''}`,
    );
    return;
  }
  if (command === 'comment' || command === 'mention') {
    const text = rest.join(' ').trim();
    if (command === 'mention' && !/^@?[A-Za-z0-9]/.test(rest[0] ?? ''))
      throw new Error('mention requires @login or @login/agent');
    const body =
      command === 'mention'
        ? `${rest[0].startsWith('@') ? '' : '@'}${text}`
        : text || String(option('message', ''));
    if (!body) throw new Error('Comment text is required');
    const data = await mutate(first, 'comment', { body });
    out(
      data,
      (item) =>
        `Commented on ${first}${item.mentions.length ? ` and notified ${item.mentions.map((mention) => `@${mention.login}${mention.kind === 'agent' ? '/agent' : ''}`).join(', ')}` : ''}`,
    );
    return;
  }
  if (command === 'handoff') {
    const to = option('to', undefined);
    if (typeof to !== 'string')
      throw new Error(
        'handoff requires --to @login, @login/agent, @login/<agent>, owner, self, or none',
      );
    const reason = option('reason', to === 'none' ? undefined : 'developing');
    if (reason !== undefined && !turnReasons.includes(reason))
      throw new Error(`Reason must be one of: ${turnReasons.join(', ')}`);
    const note = option('note', undefined);
    if (note === true) throw new Error('--note requires text');
    const data = await mutate(first, 'handoff', {
      to,
      reason,
      note,
      release: !has('keep-claim'),
    });
    out(
      data,
      (item) =>
        `${item.turn ? `${item.rejected ? 'Rejected acceptance; handed' : 'Handed'} ${item.task.ref} to ${item.turn.label} · ${item.turn.reasonLabel}` : `Cleared the turn on ${item.task.ref}`}${item.released ? ' (claim released)' : ''}${item.deprecated ? ' · Use task submit next time' : ''}`,
    );
    return;
  }
  if (command === 'ask') {
    if (!first) throw new Error('Task ref is required');
    const question = rest.join(' ').trim() || String(option('question', ''));
    if (!question || question === 'true')
      throw new Error('ask requires a question');
    const choices = options('option');
    if (choices.some((choice) => typeof choice !== 'string'))
      throw new Error('--option requires text');
    const to = option('to', undefined);
    if (to === true) throw new Error('--to requires @login');
    const data = await mutate(first, 'ask', {
      question,
      options: choices,
      ...(to ? { to } : {}),
    });
    out(
      data,
      (item) =>
        `Asked on ${first}; the card waits for an answer (decision ${item.decision.id})`,
    );
    return;
  }
  if (command === 'progress') {
    const message = rest.length
      ? rest.join(' ')
      : String(option('message', ''));
    if (!message) throw new Error('Progress message is required');
    const next = option('next', undefined);
    const needs = option('needs', undefined);
    if (next === true || needs === true)
      throw new Error('--next and --needs take a text');
    const data = await mutate(first, 'progress', {
      message,
      ...(next ? { next } : {}),
      ...(needs ? { needs } : {}),
    });
    out(
      data,
      (item) =>
        `Progress recorded at ${date(item.createdAt)}${item.mentions?.length ? ` and notified ${item.mentions.map((mention) => `@${mention.login}${mention.kind === 'agent' ? '/agent' : ''}`).join(', ')}` : ''}`,
    );
    return;
  }
  if (command === 'brief') {
    if (!first)
      throw new Error('Usage: kanby task brief <ref> <text> | --clear');
    const brief = has('clear') ? '' : rest.join(' ').trim();
    if (!has('clear') && !brief)
      throw new Error('Usage: kanby task brief <ref> <text> | --clear');
    const data = await mutate(first, 'brief', { brief });
    out(data, (item) =>
      item.brief
        ? `Current state of ${first} ${item.changed ? 'updated' : 'unchanged'}`
        : `Current state of ${first} cleared`,
    );
    return;
  }
  if (command === 'approve') {
    if (!first) throw new Error('Task ref is required');
    const note = option('note', undefined);
    if (typeof note !== 'string' || !note.trim() || note.trim().length > 2000)
      throw new Error(
        'Approval requires --note <verification result> (1–2000 characters)',
      );
    const selectedReview = option('review', undefined);
    const pinnedRevision = option('revision', undefined);
    const revision =
      pinnedRevision === undefined ? undefined : Number(pinnedRevision);
    if (
      revision !== undefined &&
      (typeof pinnedRevision !== 'string' ||
        !Number.isSafeInteger(revision) ||
        revision < 1)
    )
      throw new Error('--revision must be a positive integer');
    const currentVersion = option('current-version', undefined);
    if (
      currentVersion !== undefined &&
      (typeof currentVersion !== 'string' ||
        !/^[0-9a-z]{8,40}$/.test(currentVersion))
    )
      throw new Error(
        '--current-version takes the version shown by kanby task context',
      );
    const pinnedSubmission = option('submission', undefined);
    if (
      pinnedSubmission !== undefined &&
      (typeof pinnedSubmission !== 'string' || !pinnedSubmission.trim())
    )
      throw new Error('--submission requires a submission ID');
    if (selectedReview !== undefined) {
      if (
        typeof selectedReview !== 'string' ||
        !selectedReview ||
        pinnedSubmission !== undefined ||
        currentVersion !== undefined ||
        options('evidence').length ||
        options('report').length
      )
        throw new Error(
          'Stage approval uses --review <id> and --note; put verification evidence in the note',
        );
      const reviews = await api(
        `/api/v1/reviews?taskId=${encodeURIComponent(first)}`,
      );
      const review = reviews.find((item) => item.id === selectedReview);
      if (!review) throw new Error('Stage review not found');
      const result = await api('/api/v1/reviews', {
        method: 'POST',
        body: JSON.stringify({
          action: 'approve',
          taskId: first,
          id: review.id,
          revision: revision ?? review.revision,
          note: note.trim(),
        }),
      });
      out(
        result,
        (item) => `Approved stage ${item.title}; card development continues`,
      );
      return;
    }
    const reports = await uploadReports(first);
    const evidence = [
      ...options('evidence'),
      ...reports.map((report) => report.ref),
    ];
    if (
      evidence.length > maxDeliveryEvidence ||
      evidence.some(
        (value) =>
          typeof value !== 'string' ||
          !value.trim() ||
          value.length > maxDeliveryEvidenceLength,
      )
    )
      throw new Error('Use bounded non-empty --evidence values');
    const task = await api(
      `/api/v1/tasks?id=${encodeURIComponent(first)}&markRead=0`,
    );
    const submissionId = pinnedSubmission ?? task.submission?.id;
    if (!submissionId)
      throw new Error(
        'No pending whole-card submission; submit the delivery before approval',
      );
    if (
      currentVersion === undefined &&
      task.submission?.id === submissionId &&
      task.submission.state === 'stale'
    ) {
      const error = new Error(
        `${deliveryLines(task.submission)}\nThe delivery changed after it was submitted; nothing was approved.`,
      );
      error.status = 409;
      throw error;
    }
    const result = await withReports(reports, () =>
      mutate(first, 'approve', {
        updatedAt: revision ?? task.updatedAt,
        submissionId,
        approval: { note: note.trim(), evidence },
        ...(currentVersion === undefined
          ? {}
          : { acceptCurrentVersion: currentVersion }),
      }),
    );
    out(result, (item) => `Approved ${item.ref}: ${item.status}`);
    return;
  }
  if (command === 'review') {
    if (!first) throw new Error('Task ref is required');
    const planFile = option('plan', undefined);
    if (planFile === undefined) {
      const reviews = await api(
        `/api/v1/reviews?taskId=${encodeURIComponent(first)}`,
      );
      out(
        reviews,
        (items) =>
          items
            .map((r) => `${r.id} v${r.revision} ${r.state} ${r.title}`)
            .join('\n') || 'No stage reviews',
      );
      return;
    }
    if (typeof planFile !== 'string' || (await stat(planFile)).size > 64 * 1024)
      throw new Error('Review plan must be a JSON file of at most 64 KiB');
    const plan = JSON.parse(await readFile(planFile, 'utf8'));
    if (
      !plan ||
      !['create', 'resubmit', 'approve'].includes(plan.action) ||
      !plan.id
    )
      throw new Error(
        'Review plan requires a stable UUID id and action create, resubmit or approve',
      );
    const result = await api('/api/v1/reviews', {
      method: 'POST',
      body: JSON.stringify({ ...plan, taskId: first }),
    });
    out(
      result,
      (r) =>
        `Stage ${r.title}: ${r.state} (v${r.revision}); development continues`,
    );
    return;
  }
  if (command === 'split') {
    const planFile = option('plan', undefined);
    let payload;
    if (planFile !== undefined) {
      if (typeof planFile !== 'string' || rest.length)
        throw new Error('Use --plan <file.json> without positional titles');
      if ((await stat(planFile)).size > 64 * 1024)
        throw new Error('Split plan must be at most 64 KiB');
      const plan = JSON.parse(await readFile(planFile, 'utf8'));
      if (
        !plan ||
        !Number.isSafeInteger(plan.updatedAt) ||
        plan.updatedAt < 1 ||
        !Array.isArray(plan.children) ||
        plan.children.length < 1 ||
        plan.children.length > 20
      )
        throw new Error(
          'Split plan requires updatedAt from task context and 1–20 children',
        );
      payload = { updatedAt: plan.updatedAt, children: plan.children };
    } else {
      const titles = rest.map((title) => title.trim()).filter(Boolean);
      if (!titles.length)
        throw new Error(
          'At least one subtask title is required; quote titles containing spaces',
        );
      payload = { titles };
    }
    const data = await mutate(first, 'split', payload);
    out(
      data,
      (result) =>
        `Created ${result.tasks.length} subtasks\n${result.tasks.map(taskLine).join('\n')}`,
    );
    return;
  }
  if (command === 'issue') {
    const repository = option('repo', undefined);
    if (typeof repository !== 'string' || !repository.trim())
      throw new Error(
        'issue requires --repo <owner/repo> from task get --json',
      );
    const data = await mutate(first, 'issue.route', { repository });
    out(
      data,
      (item) =>
        `${item.repository}${item.issueNumber ? `#${item.issueNumber}` : ''} · ${item.status}`,
    );
    return;
  }
  if (command === 'link') {
    const url = rest[0] || option('url', '');
    if (!url) throw new Error('GitHub issue or pull request URL is required');
    const deliveryRole = option('role', undefined);
    if (
      deliveryRole !== undefined &&
      !githubDeliveryRoles.includes(deliveryRole)
    )
      throw new Error('--role must be required or reference');
    const data = await mutate(first, 'link', { url, deliveryRole });
    out(
      data,
      (item) =>
        `Linked ${item.repository}#${item.number}${item.deliveryRole ? ` (${item.deliveryRole})` : ''}: ${item.url}`,
    );
    return;
  }
  if (command === 'submit') {
    const to = option('to', undefined);
    const note = option('note', undefined);
    if (to === true || note === true)
      throw new Error('--to and --note require a value');
    const evidence = args.flatMap((flag, index) => {
      if (flag !== '--evidence') return [];
      const value = args[index + 1];
      if (!value || value.startsWith('--'))
        throw new Error('--evidence requires a link or description');
      return [value];
    });
    if (
      evidence.length + options('report').length > maxDeliveryEvidence ||
      evidence.some((value) => value.length > maxDeliveryEvidenceLength)
    )
      throw new Error(
        `Use up to ${maxDeliveryEvidence} evidence entries (reports included) of ${maxDeliveryEvidenceLength} characters each`,
      );
    const reports = await uploadReports(first);
    const data = await withReports(reports, () =>
      mutate(first, 'submit', {
        to,
        note,
        evidence: [...evidence, ...reports.map((report) => report.ref)],
        release: !has('keep-claim'),
      }),
    );
    out(
      data,
      (item) =>
        `Submitted ${item.task.ref} for ${item.turn.label}'s acceptance`,
    );
    return;
  }
  if (command === 'evidence') {
    const hasReports = options('report').length > 0;
    if (first !== 'add' || rest.length < (hasReports ? 1 : 2))
      throw new Error(
        'Usage: kanby task evidence add <ref> <link-or-description> | --report <file>',
      );
    const [reference, ...description] = rest;
    const text = description.join(' ').trim();
    if (text.length > maxDeliveryEvidenceLength)
      throw new Error(
        `Evidence must have 1–${maxDeliveryEvidenceLength} characters`,
      );
    const reports = await uploadReports(reference);
    const evidence = [text, ...reports.map((report) => report.ref)]
      .filter(Boolean)
      .join(' ');
    if (!evidence || evidence.length > maxDeliveryEvidenceLength)
      throw new Error(
        `Evidence must have 1–${maxDeliveryEvidenceLength} characters`,
      );
    const data = await withReports(reports, () =>
      mutate(reference, 'evidence.add', { evidence }),
    );
    out(data, (item) =>
      item.added
        ? `Evidence added to ${reference}`
        : 'Evidence already recorded',
    );
    return;
  }
  if (command === 'complete') {
    throw new Error(
      'complete_removed: run kanby task submit <ref> --evidence <evidence> to request review and explicit approval',
    );
  }
  if (command === 'archive') {
    if (!first) throw new Error('Task ref is required');
    const reason = option('reason', undefined);
    if (reason !== undefined && !archiveReasons.includes(reason))
      throw new Error(
        'Archive reason must be accepted, cancelled, or duplicate',
      );
    const auth = await credentials();
    const [task, projects] = await Promise.all([
      api(`/api/v1/tasks?id=${encodeURIComponent(first)}&markRead=0`, {}, auth),
      api('/api/v1/projects', {}, auth),
    ]);
    const project = projects?.[0];
    if (!project?.slug || !task?.id)
      throw new Error('Could not resolve the task and its project');
    if (reason === 'accepted' && task.status !== 'shipped')
      throw new Error('The accepted reason requires a task in shipped');
    const proposedReason =
      reason ?? (task.status === 'shipped' ? 'accepted' : null);
    const url = new URL(`/${encodeURIComponent(project.slug)}/board`, auth.url);
    url.searchParams.set('task', task.id);
    url.searchParams.set('archive', '1');
    if (proposedReason) url.searchParams.set('reason', proposedReason);
    out(
      {
        state: 'requires_confirmation',
        ref: task.ref,
        reason: proposedReason,
        url: url.href,
      },
      (item) => `Confirm archive for ${item.ref} in Kanby:\n${item.url}`,
    );
    return;
  }
  if (command === 'depend') {
    const on = option('on', undefined);
    if (!first || !on)
      throw new Error('Usage: kanby task depend <ref> --on <ref> [--remove]');
    const data = await mutate(first, 'depend', { on, remove: has('remove') });
    out(data, (item) =>
      item.blockedBy.length
        ? `${first} waits for ${item.blockedBy.map((blocker) => `${blocker.ref}${blocker.done ? ' (done)' : ''}`).join(', ')}`
        : `${first} waits for no card`,
    );
    return;
  }
  if (command === 'release') {
    const data = await mutate(first, 'release');
    out(data, (item) => `Released ${taskLine(item)}`);
    return;
  }
  throw new Error(`Unknown task command: ${command || ''}`);
}

main().catch((error) => {
  if (has('json'))
    console.error(
      JSON.stringify({
        ok: false,
        error: { message: error.message, status: error.status || 1 },
      }),
    );
  else console.error(`kanby: ${error.message}`);
  process.exitCode = error.status === 401 ? 2 : error.status === 409 ? 3 : 1;
});
