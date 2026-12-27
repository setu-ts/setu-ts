/**
 * Signs any payload text with HS256, for tokens `JwtService.sign()` refuses to make.
 *
 * @param secret - The shared secret
 * @param payload - The payload, as JSON text
 * @param header - Extra header members
 * @returns The compact token
 */
export async function hs256Token(
  secret: string,
  payload: string,
  header: object = {},
): Promise<string> {
  const encode = (text: string) => Buffer.from(text).toString('base64url');
  const head = encode(JSON.stringify({ alg: 'HS256', typ: 'JWT', ...header }));
  const input = `${head}.${encode(payload)}`;
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(input));
  return `${input}.${Buffer.from(mac).toString('base64url')}`;
}
