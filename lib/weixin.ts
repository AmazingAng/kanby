import { database, ensureSchema } from '@/lib/db';
import { recoverySnapshot } from '@/lib/recovery';
import {
  openCredential,
  sealCredential,
  weixinCredentialsConfigured,
} from '@/lib/weixin-crypto';
import {
  getUpdates,
  type ILinkInbound,
  ILINK_DEFAULT_BASE_URL,
  ILINK_SESSION_EXPIRED,
  ILinkError,
  pollLoginStatus,
  requestLoginQrcode,
  sendText,
} from '@/lib/weixin-ilink';

/**
 * Hosted WeChat (iLink) binding for one member. Life cycle:
 * QR login → `pending` (no context token yet) → member messages the bot →
 * `active` → `expired` when iLink rejects the bot token.
 */
export type WeixinStatus = 'pending' | 'active' | 'expired';

export type WeixinAccountView = {
  status: WeixinStatus;
  activatedAt: number | null;
  lastSyncedAt: number | null;
  lastInboundAt: number | null;
  lastError: string | null;
  /** When iLink stops accepting bot messages unless the member writes again. */
  sendWindowEndsAt: number | null;
  /** The latest notification WeChat could not deliver. */
  lastFailure: { at: number; error: string | null } | null;
  /** Notifications WeChat could not deliver since the member's last message. */
  missedSinceInbound: number;
};

type AccountRow = {
  user_id: string;
  ilink_bot_id: string;
  ilink_user_enc: string;
  bot_token_enc: string;
  context_token_enc: string | null;
  base_url: string;
  updates_buf: string | null;
  status: WeixinStatus;
  last_error: string | null;
  activated_at: number | null;
  last_synced_at: number | null;
  last_inbound_at: number | null;
  missed_notice_at: number | null;
};

const LOGIN_TTL_MS = 5 * 60_000;
const POLL_LEASE_MS = 45_000;
const POLL_INTERVAL_MS = 45_000;
const HOUR_MS = 60 * 60_000;
// iLink accepts bot messages only within 24 hours of the member's latest
// message. Remind them while a reminder can still be delivered.
const SEND_WINDOW_MS = 24 * HOUR_MS;
const REMINDER_AFTER_MS = SEND_WINDOW_MS - 2 * HOUR_MS;
const REPLY_WINDOW_MS = 5 * 60_000;
const REPLY_RETENTION_MS = 7 * SEND_WINDOW_MS;
const CONTEXT_REJECTED = 'sendmessage failed (-2)';

export const WEIXIN_WINDOW_REMINDER =
  '微信只允许 Kanby 在你最近一次发消息后的 24 小时内推送通知，约 2 小时后就会收不到。回复任意消息即可续期，比如回复 /next 查看待办。';

export class WeixinUnavailableError extends Error {
  constructor() {
    super('WeChat hosting is not configured on this server');
  }
}

function requireConfigured() {
  if (!weixinCredentialsConfigured()) throw new WeixinUnavailableError();
}

async function accountRow(userId: string) {
  await ensureSchema();
  return database()
    .prepare(
      `SELECT user_id, ilink_bot_id, ilink_user_enc, bot_token_enc, context_token_enc, base_url, updates_buf,
              status, last_error, activated_at, last_synced_at, last_inbound_at, missed_notice_at
       FROM weixin_accounts WHERE user_id = ?`,
    )
    .bind(userId)
    .first<AccountRow>();
}

async function view(row: AccountRow | null): Promise<WeixinAccountView | null> {
  if (!row) return null;
  // The newest failure carries the count of failures since the member's
  // latest message; with no failure at all, nothing was missed.
  const failure = await database()
    .prepare(
      `SELECT d.created_at AS at, d.error, (
         SELECT count(*) FROM notification_deliveries m
         WHERE m.recipient_key = d.recipient_key AND m.channel_id = d.channel_id
           AND m.status = 'failed' AND m.created_at > ?) AS missed
       FROM notification_deliveries d
       WHERE d.recipient_key = ? AND d.channel_id = ? AND d.status = 'failed'
       ORDER BY d.created_at DESC LIMIT 1`,
    )
    .bind(
      row.last_inbound_at ?? 0,
      `user:${row.user_id}`,
      `weixin:${row.user_id}`,
    )
    .first<{ at: number; error: string | null; missed: number }>();
  return {
    status: row.status,
    activatedAt: row.activated_at,
    lastSyncedAt: row.last_synced_at,
    lastInboundAt: row.last_inbound_at,
    lastError: row.last_error,
    sendWindowEndsAt:
      row.last_inbound_at === null
        ? null
        : row.last_inbound_at + SEND_WINDOW_MS,
    lastFailure: failure
      ? { at: Number(failure.at), error: failure.error }
      : null,
    missedSinceInbound: Number(failure?.missed ?? 0),
  };
}

export async function getWeixinAccount(userId: string) {
  return view(await accountRow(userId));
}

export function weixinEnabled() {
  return weixinCredentialsConfigured();
}

// --- Binding -----------------------------------------------------------------

export async function startWeixinLogin(userId: string) {
  requireConfigured();
  await ensureSchema();
  const { qrcode, content } = await requestLoginQrcode();
  const id = crypto.randomUUID();
  const db = database();
  await db.batch([
    db
      .prepare('DELETE FROM weixin_logins WHERE user_id = ? OR expires_at < ?')
      .bind(userId, Date.now()),
    db
      .prepare(
        'INSERT INTO weixin_logins (id, user_id, qrcode, base_url, expires_at) VALUES (?, ?, ?, ?, ?)',
      )
      .bind(
        id,
        userId,
        qrcode,
        ILINK_DEFAULT_BASE_URL,
        Date.now() + LOGIN_TTL_MS,
      ),
  ]);
  return { loginId: id, qrcodeContent: content };
}

export type LoginProgress =
  | 'wait'
  | 'scaned'
  | 'need_verifycode'
  | 'expired'
  | 'blocked'
  | 'already_bound'
  | 'confirmed';

export async function checkWeixinLogin(
  userId: string,
  loginId: string,
  verifyCode?: string,
  timeoutMs?: number,
): Promise<LoginProgress> {
  requireConfigured();
  await ensureSchema();
  const db = database();
  const login = await db
    .prepare(
      'SELECT qrcode, base_url, expires_at FROM weixin_logins WHERE id = ? AND user_id = ?',
    )
    .bind(loginId, userId)
    .first<{ qrcode: string; base_url: string; expires_at: number }>();
  if (!login || login.expires_at < Date.now()) return 'expired';
  const result = await pollLoginStatus(
    login.base_url,
    login.qrcode,
    verifyCode,
    timeoutMs,
  );
  switch (result.status) {
    case 'redirect':
      await db
        .prepare(
          'UPDATE weixin_logins SET base_url = ? WHERE id = ? AND user_id = ?',
        )
        .bind(result.baseUrl, loginId, userId)
        .run();
      return 'scaned';
    case 'verify_code_blocked':
      return 'blocked';
    case 'binded_redirect':
      return 'already_bound';
    case 'expired':
      await db
        .prepare('DELETE FROM weixin_logins WHERE id = ?')
        .bind(loginId)
        .run();
      return 'expired';
    case 'confirmed': {
      const now = Date.now();
      // The poll may have waited on iLink while the member unbound or started
      // another login. Write only if this exact login session is still
      // current, in the same transaction that consumes it; a stale confirm
      // changes nothing.
      const [written] = await db.batch([
        db
          .prepare(
            `INSERT INTO weixin_accounts (user_id, ilink_bot_id, ilink_user_enc, bot_token_enc, context_token_enc, base_url, updates_buf, status, last_error, activated_at, last_synced_at, created_at, updated_at)
             SELECT ?, ?, ?, ?, NULL, ?, NULL, 'pending', NULL, NULL, NULL, ?, ?
             WHERE EXISTS (SELECT 1 FROM weixin_logins WHERE id = ? AND user_id = ? AND expires_at >= ?)
             ON CONFLICT(user_id) DO UPDATE SET
               ilink_bot_id = excluded.ilink_bot_id, ilink_user_enc = excluded.ilink_user_enc,
               bot_token_enc = excluded.bot_token_enc, context_token_enc = NULL,
               base_url = excluded.base_url, updates_buf = NULL, status = 'pending',
               last_error = NULL, activated_at = NULL, last_synced_at = NULL,
               last_inbound_at = NULL, reminded_inbound_at = NULL, poll_after = 0, poll_lease = NULL,
               updated_at = excluded.updated_at`,
          )
          .bind(
            userId,
            result.botId,
            await sealCredential(userId, 'ilink_user', result.ilinkUserId),
            await sealCredential(userId, 'bot_token', result.botToken),
            result.baseUrl,
            now,
            now,
            loginId,
            userId,
            now,
          ),
        db
          .prepare(
            'DELETE FROM weixin_bot_replies WHERE user_id = ? AND changes() > 0',
          )
          .bind(userId),
        db
          .prepare('DELETE FROM weixin_logins WHERE id = ? AND user_id = ?')
          .bind(loginId, userId),
      ]);
      return Number(written?.meta.changes ?? 0) > 0 ? 'confirmed' : 'expired';
    }
    default:
      return result.status;
  }
}

export async function unbindWeixin(userId: string) {
  await ensureSchema();
  const db = database();
  await db.batch([
    db.prepare('DELETE FROM weixin_accounts WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM weixin_logins WHERE user_id = ?').bind(userId),
  ]);
}

// --- Sync and send -----------------------------------------------------------

function errorText(error: unknown) {
  if (error instanceof ILinkError) return error.message;
  if (error instanceof Error) return error.name;
  return 'unknown error';
}

async function markFailure(row: AccountRow, error: unknown) {
  const expired =
    error instanceof ILinkError && error.code === ILINK_SESSION_EXPIRED;
  await database()
    .prepare(
      `UPDATE weixin_accounts SET last_error = CASE WHEN last_error = ? AND ? = 0 THEN last_error ELSE ? END,
        status = CASE WHEN ? = 1 THEN 'expired' ELSE status END, updated_at = ?
       WHERE user_id = ? AND bot_token_enc = ? AND context_token_enc IS ?`,
    )
    .bind(
      CONTEXT_REJECTED,
      Number(expired),
      errorText(error).slice(0, 200),
      Number(expired),
      Date.now(),
      row.user_id,
      row.bot_token_enc,
      row.context_token_enc,
    )
    .run();
}

async function messageKey(message: ILinkInbound) {
  if (message.messageId) return message.messageId;
  if (message.createdAt === null) return null;
  const bytes = new TextEncoder().encode(
    JSON.stringify([message.createdAt, message.text, message.contextToken]),
  );
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return (
    'hash:' +
    Array.from(new Uint8Array(hash), (n) =>
      n.toString(16).padStart(2, '0'),
    ).join('')
  );
}

/** Manual sync and the scheduler single-flight against the same binding. */
export async function syncWeixin(userId: string, timeoutMs = 10_000) {
  requireConfigured();
  const row = await accountRow(userId);
  if (!row || row.status === 'expired' || recoverySnapshot()) return view(row);
  const db = database();
  const lease = crypto.randomUUID();
  const clock = Date.now();
  const acquired = await db
    .prepare(`UPDATE weixin_accounts SET poll_lease=?, poll_after=?
    WHERE user_id=? AND bot_token_enc=? AND status<>'expired'
      AND (poll_lease IS NULL OR poll_after<=?)`)
    .bind(lease, clock + POLL_LEASE_MS, userId, row.bot_token_enc, clock)
    .run();
  if (!acquired.meta.changes) return getWeixinAccount(userId);
  try {
    // Read after claiming in case another poll moved the cursor before we acquired.
    const current = await accountRow(userId);
    if (!current || current.bot_token_enc !== row.bot_token_enc)
      return view(current);
    const [token, ilinkUserId] = await Promise.all([
      openCredential(userId, 'bot_token', current.bot_token_enc),
      openCredential(userId, 'ilink_user', current.ilink_user_enc),
    ]);
    const updates = await getUpdates({
      baseUrl: current.base_url,
      token,
      cursor: current.updates_buf,
      timeoutMs,
    });
    const now = Date.now();
    const incoming = updates.messages
      .filter(
        (message) =>
          message.fromUserId === ilinkUserId &&
          (message.createdAt === null || message.createdAt <= now),
      )
      .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
    const latestAt = incoming.at(-1)?.createdAt ?? null;
    const latestContext = incoming
      .filter(
        (message) =>
          message.contextToken &&
          (message.createdAt === null ||
            message.createdAt > (current.last_inbound_at ?? 0)),
      )
      .at(-1)?.contextToken;
    const sealed = latestContext
      ? await sealCredential(userId, 'context_token', latestContext)
      : null;
    const { weixinBotCommand } = await import('@/lib/weixin-bot-content');
    const replies = (
      await Promise.all(
        incoming.map(async (message) => ({
          key: await messageKey(message),
          command: weixinBotCommand(message.text),
          at: message.createdAt ?? now,
        })),
      )
    ).filter((message) => message.key && message.at >= now - REPLY_WINDOW_MS);
    await db.batch([
      db
        .prepare(`UPDATE weixin_accounts SET updates_buf=?, last_synced_at=?, updated_at=?,
        last_inbound_at=CASE WHEN ? > COALESCE(last_inbound_at,0) THEN ? ELSE last_inbound_at END,
        context_token_enc=COALESCE(?,context_token_enc),
        last_error=CASE WHEN ? IS NOT NULL OR last_error IS NOT ? THEN NULL ELSE last_error END,
        status=CASE WHEN ? IS NOT NULL THEN 'active' ELSE status END,
        activated_at=CASE WHEN ? IS NOT NULL THEN COALESCE(activated_at,?) ELSE activated_at END
        WHERE user_id=? AND bot_token_enc=? AND poll_lease=? AND status<>'expired'`)
        .bind(
          updates.cursor,
          now,
          now,
          latestAt,
          latestAt,
          sealed,
          sealed,
          CONTEXT_REJECTED,
          sealed,
          sealed,
          now,
          userId,
          row.bot_token_enc,
          lease,
        ),
      db
        .prepare(`INSERT INTO weixin_bot_replies (user_id,message_key,command,created_at)
        SELECT ?,json_extract(value,'$.key'),json_extract(value,'$.command'),json_extract(value,'$.at')
        FROM json_each(?) WHERE changes()>0 ON CONFLICT(user_id,message_key) DO NOTHING`)
        .bind(userId, JSON.stringify(replies)),
    ]);
  } catch (error) {
    await markFailure(row, error);
  } finally {
    await db
      .prepare(
        'UPDATE weixin_accounts SET poll_lease=NULL, poll_after=? WHERE user_id=? AND poll_lease=?',
      )
      .bind(Date.now() + POLL_INTERVAL_MS, userId, lease)
      .run();
  }
  await flushWeixinBot(row);
  return getWeixinAccount(userId);
}

async function flushWeixinBot(snapshot: AccountRow) {
  const userId = snapshot.user_id;
  const row = await accountRow(userId);
  if (
    !row ||
    row.bot_token_enc !== snapshot.bot_token_enc ||
    row.status !== 'active' ||
    !row.context_token_enc
  )
    return;
  const db = database();
  const now = Date.now();
  const pending = await db
    .prepare(`SELECT message_key,command FROM weixin_bot_replies
    WHERE user_id=? AND claimed_at IS NULL AND created_at>=? ORDER BY created_at,rowid LIMIT 4`)
    .bind(userId, now - REPLY_WINDOW_MS)
    .all<{ message_key: string; command: string }>();
  const { weixinBotReply } = await import('@/lib/weixin-bot-content');
  for (const reply of pending.results) {
    const text = await weixinBotReply(userId, reply.command);
    // A send with no acknowledgement is ambiguous. Never repeat that send.
    const acquired = await db
      .prepare(`UPDATE weixin_bot_replies SET claimed_at=?
      WHERE user_id=? AND message_key=? AND claimed_at IS NULL AND EXISTS (
        SELECT 1 FROM weixin_accounts WHERE user_id=? AND bot_token_enc=? AND context_token_enc IS ? AND status='active')`)
      .bind(
        now,
        userId,
        reply.message_key,
        userId,
        row.bot_token_enc,
        row.context_token_enc,
      )
      .run();
    if (acquired.meta.changes) {
      const error = await sendWeixinText(userId, text, row);
      if (error === 'context changed' || error === 'not active')
        await db
          .prepare(`UPDATE weixin_bot_replies SET claimed_at=NULL
          WHERE user_id=? AND message_key=? AND claimed_at=? AND EXISTS
            (SELECT 1 FROM weixin_accounts WHERE user_id=? AND bot_token_enc=?)`)
          .bind(userId, reply.message_key, now, userId, row.bot_token_enc)
          .run();
      if (error) break;
    }
  }
  await sendMissedNotices(row, now);
  const reminder = await db
    .prepare(`UPDATE weixin_accounts SET reminded_inbound_at=last_inbound_at
    WHERE user_id=? AND bot_token_enc=? AND context_token_enc IS ? AND status='active'
      AND last_inbound_at=? AND last_inbound_at<=? AND reminded_inbound_at IS NOT last_inbound_at`)
    .bind(
      userId,
      row.bot_token_enc,
      row.context_token_enc,
      row.last_inbound_at,
      now - REMINDER_AFTER_MS,
    )
    .run();
  if (reminder.meta.changes)
    await sendWeixinText(userId, WEIXIN_WINDOW_REMINDER, row);
}

/**
 * Once a new message reopens the send window, summarise the notifications
 * WeChat could not deliver since the previous summary (or the member's
 * previous message), for cards the member can still see.
 */
async function sendMissedNotices(row: AccountRow, now: number) {
  if (
    row.last_inbound_at === null ||
    row.missed_notice_at === row.last_inbound_at
  )
    return;
  const db = database();
  const missed = await db
    .prepare(`SELECT t.id, t.task_number, t.title, p.slug, d.event_kind, max(d.created_at) AS at, count(*) AS failures
      FROM notification_deliveries d
      JOIN tasks t ON t.id = d.task_id AND t.archived_at IS NULL
      JOIN projects p ON p.id = t.project_id
      JOIN project_members pm ON pm.project_id = t.project_id AND pm.user_id = ?
      WHERE d.recipient_key = ? AND d.channel_id = ? AND d.status = 'failed'
        AND d.created_at > ? AND d.created_at < ?
      GROUP BY t.id ORDER BY at DESC LIMIT 20`)
    .bind(
      row.user_id,
      `user:${row.user_id}`,
      `weixin:${row.user_id}`,
      row.missed_notice_at ?? 0,
      row.last_inbound_at,
    )
    .all<MissedNotice>();
  // Advance the marker even with nothing to send; an ambiguous send is never repeated.
  const claimed = await db
    .prepare(`UPDATE weixin_accounts SET missed_notice_at=last_inbound_at, updated_at=?
    WHERE user_id=? AND bot_token_enc=? AND context_token_enc IS ? AND status='active'
      AND last_inbound_at=? AND missed_notice_at IS ?`)
    .bind(
      now,
      row.user_id,
      row.bot_token_enc,
      row.context_token_enc,
      row.last_inbound_at,
      row.missed_notice_at,
    )
    .run();
  if (!claimed.meta.changes || !missed.results.length) return;
  const { weixinMissedText } = await import('@/lib/weixin-bot-content');
  await sendWeixinText(row.user_id, weixinMissedText(missed.results), row);
}

export type MissedNotice = {
  id: string;
  task_number: number | null;
  title: string;
  slug: string;
  event_kind: string;
  at: number;
  failures: number;
};

export async function runWeixinBotTick() {
  if (recoverySnapshot() || !weixinCredentialsConfigured()) return;
  const now = Date.now();
  const db = database();
  await db
    .prepare(`DELETE FROM weixin_bot_replies WHERE rowid IN (
      SELECT rowid FROM weixin_bot_replies WHERE created_at<? ORDER BY created_at LIMIT 150)`)
    .bind(now - REPLY_RETENTION_MS)
    .run();
  const accounts = await db
    .prepare(`SELECT user_id FROM weixin_accounts
      WHERE status <> 'expired' AND poll_after<=?
      ORDER BY poll_after,user_id LIMIT 4`)
    .bind(now)
    .all<{ user_id: string }>();
  const results = await Promise.allSettled(
    accounts.results.map(({ user_id }) => syncWeixin(user_id, 4_000)),
  );
  if (results.some((result) => result.status === 'rejected'))
    throw new Error('WeChat bot tick could not process all selected accounts');
}

/** Send a text to the member's own WeChat. Returns null on success, else an error. */
export async function sendWeixinText(
  userId: string,
  text: string,
  expected?: AccountRow,
) {
  if (!weixinCredentialsConfigured()) return 'not configured';
  const row = await accountRow(userId);
  if (!row || row.status !== 'active' || !row.context_token_enc)
    return 'not active';
  if (
    expected &&
    (row.bot_token_enc !== expected.bot_token_enc ||
      row.context_token_enc !== expected.context_token_enc ||
      row.last_inbound_at !== expected.last_inbound_at)
  )
    return 'context changed';
  try {
    const [token, ilinkUserId, contextToken] = await Promise.all([
      openCredential(userId, 'bot_token', row.bot_token_enc),
      openCredential(userId, 'ilink_user', row.ilink_user_enc),
      openCredential(userId, 'context_token', row.context_token_enc),
    ]);
    await sendText({
      baseUrl: row.base_url,
      token,
      to: ilinkUserId,
      contextToken,
      text,
    });
    return null;
  } catch (error) {
    await markFailure(row, error);
    return errorText(error);
  }
}

export type WeixinReachIssue = 'expired' | 'window_closed';

/**
 * Members whose WeChat notifications are not arriving: the binding expired,
 * or iLink's send window closed because they have not written for 24 hours.
 */
export async function weixinReachIssues(userIds: string[], now = Date.now()) {
  const issues = new Map<string, WeixinReachIssue>();
  if (!weixinCredentialsConfigured() || userIds.length === 0) return issues;
  await ensureSchema();
  const result = await database()
    .prepare(
      `SELECT user_id, CASE WHEN status = 'expired' THEN 'expired' ELSE 'window_closed' END AS issue
       FROM weixin_accounts WHERE user_id IN (SELECT value FROM json_each(?))
         AND (status = 'expired' OR (status = 'active' AND last_inbound_at <= ?))`,
    )
    .bind(JSON.stringify([...new Set(userIds)]), now - SEND_WINDOW_MS)
    .all<{ user_id: string; issue: WeixinReachIssue }>();
  for (const row of result.results) issues.set(row.user_id, row.issue);
  return issues;
}

/** Members whose WeChat binding can currently receive messages. */
export async function activeWeixinUsers(userIds: string[]) {
  if (!weixinCredentialsConfigured() || userIds.length === 0)
    return new Set<string>();
  await ensureSchema();
  const result = await database()
    .prepare(
      `SELECT user_id FROM weixin_accounts WHERE status = 'active' AND context_token_enc IS NOT NULL
       AND user_id IN (SELECT value FROM json_each(?))`,
    )
    .bind(JSON.stringify([...new Set(userIds)]))
    .all<{ user_id: string }>();
  return new Set(result.results.map((row) => row.user_id));
}
