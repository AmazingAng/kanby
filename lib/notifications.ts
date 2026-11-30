import { env } from 'cloudflare:workers';

import { database, ensureSchema } from '@/lib/db';
import { recoverySnapshot } from '@/lib/recovery';
import {
  meowProvider,
  wechatProvider,
} from '@/lib/integrations/notifications/personal';

export type NotificationKind = 'feishu' | 'wecom';
export type NotificationEventKind =
  | 'turn.changed'
  | 'turn.rejected'
  | 'submission.stale'
  | 'mention';

export type NotificationChannelRecord = {
  id: string;
  scope: 'project' | 'member';
  userId: string | null;
  kind: NotificationKind;
  target: string;
  signed: boolean;
  enabled: boolean;
  updatedAt: number;
};

type ChannelRow = {
  id: string;
  project_id: string;
  user_id: string | null;
  kind: NotificationKind;
  webhook_url: string;
  secret: string | null;
  enabled: number;
  updated_at: number;
};

const WEBHOOK_TIMEOUT_MS = 4_000;
const ALLOWED_HOSTS: Record<NotificationKind, string[]> = {
  feishu: ['open.feishu.cn', 'open.larksuite.com'],
  wecom: ['qyapi.weixin.qq.com'],
};
const ALLOWED_PATHS: Record<NotificationKind, RegExp> = {
  feishu: /^\/open-apis\/bot\/v2\/hook\/[A-Za-z0-9-]{8,128}$/,
  wecom: /^\/cgi-bin\/webhook\/send$/,
};

export function isNotificationKind(value: unknown): value is NotificationKind {
  return value === 'feishu' || value === 'wecom';
}

/** Only official bot endpoints are accepted, so a webhook cannot be used for SSRF. */
export function validateWebhookUrl(kind: NotificationKind, value: string) {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.port ||
    url.hash ||
    !ALLOWED_HOSTS[kind].includes(url.hostname) ||
    !ALLOWED_PATHS[kind].test(url.pathname)
  )
    return null;
  if (kind === 'wecom') {
    const key = url.searchParams.get('key') ?? '';
    if (
      !/^[A-Za-z0-9-]{8,128}$/.test(key) ||
      [...url.searchParams].length !== 1
    )
      return null;
  } else if (url.search) return null;
  return url.toString();
}

/** A recognizable but non-secret description of a webhook. */
export function maskWebhookUrl(value: string) {
  try {
    const url = new URL(value);
    const secretPart =
      url.searchParams.get('key') ?? url.pathname.split('/').at(-1) ?? '';
    return `${url.hostname} …${secretPart.slice(-4)}`;
  } catch {
    return 'invalid webhook';
  }
}

function mapChannel(row: ChannelRow): NotificationChannelRecord {
  return {
    id: row.id,
    scope: row.user_id ? 'member' : 'project',
    userId: row.user_id,
    kind: row.kind,
    target: maskWebhookUrl(row.webhook_url),
    signed: Boolean(row.secret),
    enabled: Boolean(row.enabled),
    updatedAt: Number(row.updated_at),
  };
}

export async function listNotificationChannels(
  projectId: string,
  viewerUserId: string,
) {
  await ensureSchema();
  const result = await database()
    .prepare(
      `SELECT id, project_id, user_id, kind, webhook_url, secret, enabled, updated_at
       FROM notification_channels
       WHERE project_id = ? AND (user_id IS NULL OR user_id = ?)
       ORDER BY user_id IS NOT NULL, created_at`,
    )
    .bind(projectId, viewerUserId)
    .all<ChannelRow>();
  return result.results.map(mapChannel);
}

const MAX_CHANNELS_PER_SCOPE = 3;

export async function createNotificationChannel(input: {
  projectId: string;
  userId: string | null;
  kind: NotificationKind;
  webhookUrl: string;
  secret: string | null;
  createdBy: string;
}) {
  await ensureSchema();
  const id = crypto.randomUUID();
  const now = Date.now();
  const inserted = await database()
    .prepare(
      `INSERT INTO notification_channels (id, project_id, user_id, kind, webhook_url, secret, enabled, created_by, created_at, updated_at)
       SELECT ?, ?, ?, ?, ?, ?, 1, ?, ?, ?
       WHERE (SELECT COUNT(*) FROM notification_channels WHERE project_id = ? AND user_id IS ?) < ?`,
    )
    .bind(
      id,
      input.projectId,
      input.userId,
      input.kind,
      input.webhookUrl,
      input.secret,
      input.createdBy,
      now,
      now,
      input.projectId,
      input.userId,
      MAX_CHANNELS_PER_SCOPE,
    )
    .run();
  if (Number(inserted.meta.changes ?? 0) === 0) return null;
  return mapChannel({
    id,
    project_id: input.projectId,
    user_id: input.userId,
    kind: input.kind,
    webhook_url: input.webhookUrl,
    secret: input.secret,
    enabled: 1,
    updated_at: now,
  });
}

/** Members delete their own channel; project owners also delete project channels. */
export async function deleteNotificationChannel(input: {
  projectId: string;
  channelId: string;
  userId: string;
  isOwner: boolean;
}) {
  await ensureSchema();
  const result = await database()
    .prepare(
      `DELETE FROM notification_channels
       WHERE id = ? AND project_id = ? AND (user_id = ? OR (user_id IS NULL AND ? = 1))`,
    )
    .bind(input.channelId, input.projectId, input.userId, input.isOwner ? 1 : 0)
    .run();
  return Number(result.meta.changes ?? 0) > 0;
}

// --- Message formatting ------------------------------------------------------

export type TaskNotification = {
  projectId: string;
  projectSlug: string | null;
  taskId: string;
  taskRef: string;
  taskTitle: string;
  kind: NotificationEventKind;
  actorName: string;
  recipients: { userId: string; name: string }[];
  reasonLabel: string | null;
  note: string | null;
};

export function publicOrigin() {
  const runtime = env as unknown as { PUBLIC_APP_ORIGIN?: string };
  const value = (
    runtime.PUBLIC_APP_ORIGIN ??
    process.env.KANBY_PUBLIC_ORIGIN ??
    ''
  ).trim();
  try {
    return value ? new URL(value).origin : 'https://kanby.dev';
  } catch {
    return 'https://kanby.dev';
  }
}

export function taskLink(
  event: Pick<TaskNotification, 'projectSlug' | 'taskRef'>,
) {
  if (!event.projectSlug) return publicOrigin();
  return `${publicOrigin()}/${encodeURIComponent(event.projectSlug)}/board?task=${encodeURIComponent(event.taskRef)}`;
}

function clip(value: string, max: number) {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function notificationHeadline(
  event: TaskNotification,
  recipientNames: string[],
) {
  const who = recipientNames.join('、');
  return event.kind === 'submission.stale'
    ? `${event.taskRef} 交付已变化，请重新提交验收`
    : event.kind === 'mention'
      ? `${event.actorName} 在 ${event.taskRef} 提到了 ${who}`
      : event.kind === 'turn.rejected'
        ? `${event.taskRef} 验收被 ${event.actorName} 打回，轮到 ${who}`
        : `${event.taskRef} 轮到 ${who}${event.reasonLabel ? `（${event.reasonLabel}）` : ''}`;
}

export function notificationText(
  event: TaskNotification,
  recipientNames: string[],
) {
  const headline = notificationHeadline(event, recipientNames);
  return [
    `[Kanby] ${headline}`,
    `任务：${clip(event.taskTitle, 120)}`,
    event.kind !== 'mention' ? `来自：${event.actorName}` : '',
    event.note ? `说明：${clip(event.note, 300)}` : '',
    `打开：${taskLink(event)}`,
  ]
    .filter(Boolean)
    .join('\n');
}

function wechatSections(
  headline: string,
  fields: [label: string, value: string][],
) {
  return [
    `[Kanby] ${headline}`,
    ...fields
      .filter(([, value]) => value)
      .map(([label, value]) => `【${label}】 ${value}`),
  ].join('\n');
}

function wechatPreview(value: string, limit: number) {
  const characters = Array.from(value.replace(/\s+/gu, ' ').trim());
  return characters.length <= limit
    ? characters.join('')
    : `${characters.slice(0, limit - 1).join('')}…`;
}

export function wechatNotificationText(
  event: TaskNotification,
  recipientNames: string[],
) {
  const summary = (event.note ?? '')
    .replace(/\[([^\n\]]+)\]\(https?:\/\/[^\s)]+\)/giu, '$1')
    .replace(/https?:\/\/[^\s<>"'、，。；！？）》）]+/giu, '');
  return wechatSections(notificationHeadline(event, recipientNames), [
    ['任务', wechatPreview(event.taskTitle, 96)],
    [
      '来自',
      event.kind === 'mention' ? '' : wechatPreview(event.actorName, 48),
    ],
    ['摘要', wechatPreview(summary, 72)],
    ['打开卡片', taskLink(event)],
  ]);
}

export function wechatNotificationTestText() {
  return wechatSections('微信通知测试', [
    ['任务', '通知排版预览'],
    ['摘要', '检查任务、摘要和链接是否清晰。'],
    ['打开 Kanby', publicOrigin()],
  ]);
}

async function feishuSignature(secret: string, timestamp: number) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(`${timestamp}\n${secret}`),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, new Uint8Array());
  let binary = '';
  for (const byte of new Uint8Array(signature))
    binary += String.fromCharCode(byte);
  return btoa(binary);
}

export async function webhookPayload(
  kind: NotificationKind,
  text: string,
  secret: string | null,
  now = Date.now(),
) {
  if (kind === 'wecom') return { msgtype: 'text', text: { content: text } };
  const payload: Record<string, unknown> = {
    msg_type: 'text',
    content: { text },
  };
  if (secret) {
    const timestamp = Math.floor(now / 1000);
    payload.timestamp = String(timestamp);
    payload.sign = await feishuSignature(secret, timestamp);
  }
  return payload;
}

function deliveryError(kind: NotificationKind, status: number, body: unknown) {
  if (status < 200 || status >= 300) return `HTTP ${status}`;
  if (body && typeof body === 'object') {
    const record = body as Record<string, unknown>;
    const code =
      kind === 'wecom' ? record.errcode : (record.code ?? record.StatusCode);
    if (code !== undefined && Number(code) !== 0) {
      const message = record.errmsg ?? record.msg;
      return `code ${Number(code)}: ${typeof message === 'string' ? message.slice(0, 120) : ''}`;
    }
  }
  return null;
}

async function deliver(channel: ChannelRow, text: string) {
  try {
    const response = await fetch(channel.webhook_url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(
        await webhookPayload(channel.kind, text, channel.secret),
      ),
      // Workers rejects redirect:error; deliveryError rejects manual 3xx.
      redirect: 'manual',
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    });
    const body = (await response.json().catch(() => null)) as unknown;
    return deliveryError(channel.kind, response.status, body);
  } catch (error) {
    return error instanceof Error ? error.name : 'fetch failed';
  }
}

async function recordDelivery(
  channel: { id: string; kind: string },
  event: TaskNotification,
  error: string | null,
  deliveryId: string = crypto.randomUUID(),
) {
  if (error)
    // Never log the webhook URL: it embeds the bot key.
    console.error(
      `Kanby notification ${channel.kind} channel ${channel.id} failed: ${error}`,
    );
  await database()
    .prepare(
      `INSERT INTO notification_deliveries (id, project_id, channel_id, task_id, event_kind, status, error, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET status = excluded.status, error = excluded.error, created_at = excluded.created_at`,
    )
    .bind(
      deliveryId,
      event.projectId,
      channel.id,
      event.taskId,
      event.kind,
      error ? 'failed' : channel.kind === 'meow' ? 'accepted' : 'sent',
      error,
      Date.now(),
    )
    .run();
}

export async function sendTaskNotification(
  event: TaskNotification,
  outboxId?: string,
) {
  const deliveryId = (channel: string) =>
    outboxId ? `submission:${outboxId}:${channel}` : undefined;
  async function alreadySent(channel: string) {
    const id = deliveryId(channel);
    return Boolean(
      id &&
      (await database()
        .prepare(
          "SELECT 1 FROM notification_deliveries WHERE id = ? AND status IN ('sent', 'accepted')",
        )
        .bind(id)
        .first()),
    );
  }
  if (recoverySnapshot() || event.recipients.length === 0) return true;
  await ensureSchema();
  const recipientIds = [
    ...new Set(event.recipients.map((item) => item.userId)),
  ];
  const activeMeow = await meowProvider.activeUsers(recipientIds);
  const configuredMeow = new Set(activeMeow);
  if (outboxId) {
    const previous = await database()
      .prepare(`SELECT channel_id FROM notification_deliveries
      WHERE id IN (SELECT value FROM json_each(?))`)
      .bind(
        JSON.stringify(
          recipientIds.map((userId) => deliveryId(`meow:${userId}`)),
        ),
      )
      .all<{ channel_id: string }>();
    for (const row of previous.results)
      configuredMeow.add(row.channel_id.slice('meow:'.length));
  }
  const meowResults = await Promise.all(
    [...activeMeow].map(async (userId) => {
      const channel = `meow:${userId}`;
      if (await alreadySent(channel)) return true;
      const names = event.recipients
        .filter((r) => r.userId === userId)
        .map((r) => r.name);
      const id = deliveryId(channel);
      if (id) {
        await database()
          .prepare(`INSERT INTO notification_deliveries
          (id, project_id, channel_id, task_id, event_kind, status, error, created_at)
          VALUES (?, ?, ?, ?, ?, 'sending', NULL, ?) ON CONFLICT(id) DO NOTHING`)
          .bind(
            id,
            event.projectId,
            channel,
            event.taskId,
            event.kind,
            Date.now(),
          )
          .run();
      }
      const error = await meowProvider.send(
        userId,
        notificationText(event, names),
        {
          workspace: event.projectSlug ?? event.projectId,
          workspace_id: event.projectId,
          session: `${event.taskRef} ${event.taskTitle}`.slice(0, 200),
          session_id: event.taskId,
        },
        'attention',
        id,
      );
      await recordDelivery({ id: channel, kind: 'meow' }, event, error, id);
      return !error;
    }),
  );
  // Members configured for Meow never fall back after an ambiguous send.
  // WeChat (hosted iLink binding) is each member's preferred channel; their
  // personal Feishu/WeCom bots are only a fallback when WeChat cannot deliver.
  const weixinUsers = await wechatProvider.activeUsers(
    recipientIds.filter((id) => !configuredMeow.has(id)),
  );
  const deliveredByWeixin = new Set<string>();
  await Promise.all(
    [...weixinUsers].map(async (userId) => {
      const channel = `weixin:${userId}`;
      if (await alreadySent(channel)) {
        deliveredByWeixin.add(userId);
        return;
      }
      const names = event.recipients
        .filter((recipient) => recipient.userId === userId)
        .map((recipient) => recipient.name);
      const error = await wechatProvider.send(
        userId,
        wechatNotificationText(event, names),
      );
      if (!error) deliveredByWeixin.add(userId);
      await recordDelivery(
        { id: channel, kind: 'weixin' },
        event,
        error,
        deliveryId(channel),
      ).catch((logError: unknown) =>
        console.error('Kanby notification log failed', logError),
      );
    }),
  );
  const channels = await database()
    .prepare(
      `SELECT id, project_id, user_id, kind, webhook_url, secret, enabled, updated_at
       FROM notification_channels
       WHERE project_id = ? AND enabled = 1
         AND (user_id IS NULL OR user_id IN (SELECT value FROM json_each(?)))`,
    )
    .bind(event.projectId, JSON.stringify(recipientIds))
    .all<ChannelRow>();
  const results = await Promise.all(
    channels.results
      .filter(
        (channel) =>
          !channel.user_id ||
          (!configuredMeow.has(channel.user_id) &&
            !deliveredByWeixin.has(channel.user_id)),
      )
      .map(async (channel) => {
        const userId = channel.user_id;
        if (await alreadySent(channel.id)) return { userId, sent: true };
        const names = userId
          ? event.recipients
              .filter((recipient) => recipient.userId === userId)
              .map((recipient) => recipient.name)
          : event.recipients.map((recipient) => recipient.name);
        const error = await deliver(channel, notificationText(event, names));
        await recordDelivery(
          channel,
          event,
          error,
          deliveryId(channel.id),
        ).catch((logError: unknown) =>
          console.error('Kanby notification log failed', logError),
        );
        return { userId, sent: !error };
      }),
  );
  const fallbackRecipients = new Set(
    results.filter((result) => result.sent).map((result) => result.userId),
  );
  return (
    meowResults.every(Boolean) &&
    results.every((result) => result.sent) &&
    [...weixinUsers].every(
      (userId) =>
        deliveredByWeixin.has(userId) || fallbackRecipients.has(userId),
    )
  );
}
