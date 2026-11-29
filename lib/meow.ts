import { env } from 'cloudflare:workers';
import { database, ensureSchema } from '@/lib/db';

type Row = {
  user_id: string;
  connection_id: string;
  key_enc: string | null;
  key_hint: string;
  server_url: string;
  last_error: string | null;
};
const encoder = new TextEncoder();
function server() {
  const value =
    (env as unknown as { MEOW_SERVER_URL?: string }).MEOW_SERVER_URL ??
    'https://api.meow.blue';
  const u = new URL(value);
  if (
    u.protocol !== 'https:' ||
    u.username ||
    u.password ||
    u.search ||
    u.hash ||
    u.pathname !== '/'
  )
    throw new Error('Invalid Meow server configuration');
  return u.origin;
}
async function cryptoKey() {
  const raw =
    (env as unknown as { MEOW_CREDENTIAL_KEY?: string }).MEOW_CREDENTIAL_KEY ??
    '';
  const bytes = Uint8Array.from(atob(raw), (c) => c.charCodeAt(0));
  if (bytes.length !== 32)
    throw new Error('Meow credential encryption is not configured');
  return crypto.subtle.importKey('raw', bytes, { name: 'AES-GCM' }, false, [
    'encrypt',
    'decrypt',
  ]);
}
export function meowEnabled() {
  try {
    const raw =
      (env as unknown as { MEOW_CREDENTIAL_KEY?: string })
        .MEOW_CREDENTIAL_KEY ?? '';
    server();
    return atob(raw).length === 32;
  } catch {
    return false;
  }
}
async function seal(user: string, value: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv,
      additionalData: encoder.encode('kanby-meow:' + user),
    },
    await cryptoKey(),
    encoder.encode(value),
  );
  return (
    btoa(String.fromCharCode(...iv)) +
    '.' +
    btoa(String.fromCharCode(...new Uint8Array(data)))
  );
}
async function open(row: Row) {
  const [iv, data] = row
    .key_enc!.split('.')
    .map((s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0)));
  if (!iv || !data) throw new Error('Invalid saved credential');
  const plain = await crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv,
      additionalData: encoder.encode('kanby-meow:' + row.user_id),
    },
    await cryptoKey(),
    data,
  );
  return new TextDecoder().decode(plain);
}
async function account(user: string) {
  await ensureSchema();
  return database()
    .prepare(
      'SELECT user_id,connection_id,key_enc,key_hint,server_url,last_error FROM meow_accounts WHERE user_id=? AND key_enc IS NOT NULL',
    )
    .bind(user)
    .first<Row>();
}
export async function getMeowAccount(user: string) {
  const row = await account(user);
  return row
    ? { hint: row.key_hint, server: row.server_url, lastError: row.last_error }
    : null;
}
export async function meowUsers(users: string[]) {
  if (!users.length) return new Set<string>();
  await ensureSchema();
  const rows = await database()
    .prepare(
      'SELECT user_id FROM meow_accounts WHERE key_enc IS NOT NULL AND user_id IN (SELECT value FROM json_each(?))',
    )
    .bind(JSON.stringify(users))
    .all<{ user_id: string }>();
  return new Set(rows.results.map((r) => r.user_id));
}
async function responseJSON(
  response: Response,
): Promise<Record<string, unknown>> {
  if (response.status < 200 || response.status >= 300)
    throw new Error('Meow request rejected');
  if (!response.body) throw new Error('Missing Meow response');
  const reader = response.body.getReader();
  let size = 0;
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 65536) throw new Error('Meow response too large');
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  const body: unknown = JSON.parse(new TextDecoder().decode(bytes));
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new Error('Invalid Meow response');
  return body as Record<string, unknown>;
}
export async function saveMeowAccount(user: string, key: string) {
  if (!/^meow_[A-Za-z0-9_-]{16,256}$/.test(key))
    throw new Error('Use a Meow send-only Device Key');
  if (!meowEnabled()) throw new Error('Meow is not configured on this server');
  await ensureSchema();
  const origin = server();
  const pending = crypto.randomUUID();
  await database()
    .prepare(
      `INSERT INTO meow_accounts(user_id,connection_id,pending_id,server_url,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET pending_id=excluded.pending_id`,
    )
    .bind(user, crypto.randomUUID(), pending, origin, Date.now())
    .run();
  const body = await responseJSON(
    await fetch(origin + '/v1/whoami', {
      headers: { Authorization: 'Bearer ' + key },
      redirect: 'manual',
      signal: AbortSignal.timeout(4000),
    }),
  );
  const info = body.key as { scopes?: unknown } | undefined;
  const device = body.device as { id?: unknown } | undefined;
  if (
    !Array.isArray(info?.scopes) ||
    !info.scopes.includes('notify') ||
    typeof device?.id !== 'string' ||
    !device.id
  )
    throw new Error('Invalid Meow sender');
  const encrypted = await seal(user, key);
  const result = await database()
    .prepare(
      `UPDATE meow_accounts SET key_enc=?,key_hint=?,server_url=?,connection_id=?,pending_id=NULL,last_error=NULL,updated_at=? WHERE user_id=? AND pending_id=?`,
    )
    .bind(
      encrypted,
      key.slice(-4),
      origin,
      crypto.randomUUID(),
      Date.now(),
      user,
      pending,
    )
    .run();
  if (!result.meta.changes)
    throw new Error('Connection was cancelled or replaced');
}
export async function unlinkMeow(user: string) {
  await ensureSchema();
  await database()
    .prepare('DELETE FROM meow_accounts WHERE user_id=?')
    .bind(user)
    .run();
}
export async function sendMeowText(
  user: string,
  body: string,
  context?: Record<string, string>,
  event: 'attention' | 'result' = 'result',
  id = crypto.randomUUID(),
): Promise<string | null> {
  const row = await account(user);
  if (!row) return 'Meow is not connected';
  let error: string | null = null;
  try {
    if (!meowEnabled() || row.server_url !== server())
      throw new Error('Meow server configuration changed');
    const key = await open(row);
    const current = await account(user);
    if (current?.connection_id !== row.connection_id)
      throw new Error('Connection changed');
    const response = await responseJSON(
      await fetch(row.server_url + '/v1/notifications', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + key,
          'Content-Type': 'application/json',
          'Idempotency-Key': id,
        },
        body: JSON.stringify({
          title: event === 'attention' ? 'Kanby 需要你处理' : 'Kanby 新结果',
          source: 'Kanby',
          event,
          type: event === 'attention' ? 'alert' : 'info',
          priority: event === 'attention' ? 'high' : 'normal',
          body: Array.from(body).slice(0, 4000).join(''),
          context,
        }),
        redirect: 'manual',
        signal: AbortSignal.timeout(4000),
      }),
    );
    if (typeof response.id !== 'string' || !response.id.startsWith('ntf_'))
      throw new Error('Invalid Meow acknowledgement');
  } catch {
    error = 'Meow acceptance could not be confirmed; check your connection';
  }
  await database()
    .prepare(
      'UPDATE meow_accounts SET last_error=?,updated_at=? WHERE user_id=? AND connection_id=?',
    )
    .bind(error, Date.now(), user, row.connection_id)
    .run();
  return error;
}
