// Hash the authorized representation: presence expiry and stage reviews can change
// without a write to the project row. Keep all cached payloads in the open tab.
export async function pollResponse(request: Request, payload: unknown) {
  const headers = new Headers({ 'Cache-Control': 'no-store' });
  if (request.headers.get('X-Kanby-Poll') !== '1')
    return Response.json(payload, { headers });
  const json = JSON.stringify(payload);
  const hash = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(json),
  );
  const tag =
    '"' +
    Array.from(new Uint8Array(hash), (byte) =>
      byte.toString(16).padStart(2, '0'),
    ).join('') +
    '"';
  headers.set('ETag', tag);
  if (request.headers.get('If-None-Match') === tag)
    return new Response(null, { status: 304, headers });
  headers.set('Content-Type', 'application/json');
  return new Response(json, { headers });
}
