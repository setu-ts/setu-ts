import { describe, expect, it } from 'vitest';
import { createCookieJar } from '../../src/index.ts';

const answer = (...cookies: string[]) => {
  const headers = new Headers();
  for (const cookie of cookies) headers.append('set-cookie', cookie);
  return { headers };
};

describe('createCookieJar', () => {
  it('sends back what the answers set, without attributes, and reads a value decoded', () => {
    const jar = createCookieJar();
    expect(jar.header()).toBe('');
    jar.store(answer('sid=abc=1; Path=/; HttpOnly', 'csrf=a%20b; SameSite=Lax'));
    jar.store(answer('sid=def; Max-Age=60'));
    expect(jar.header()).toBe('sid=def; csrf=a%20b');
    expect(jar.get('csrf')).toBe('a b');
    expect(jar.get('missing')).toBeUndefined();
  });

  it.each([
    ['sid=; Max-Age=0', ''],
    ['sid=x; max-age=-1', ''],
    ['sid=; Expires=Thu, 01 Jan 1970 00:00:00 GMT', ''],
    ['sid=; Path=/; Expires=Thu, 02 Jan 2025 00:00:00 GMT', ''],
    ['sid=x; Max-Age =0', ''],
    ['sid=x; Max-Age= 0 ', ''],
    ['sid=x; Max-Age=0; Max-Age=soon', ''],
    ['sid=x; Max-Age=', 'sid=x'],
    ['sid=x; Max-Age', 'sid=x'],
    ['sid=x; Max-Age=0.5', 'sid=x'],
    ['sid=x; Max-Age=0=1', 'sid=x'],
    ['sid=x; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Expires=soon', ''],
    ['sid=x; Max-Age=soon; Expires=Thu, 01 Jan 1970 00:00:00 GMT', ''],
    ['sid=; Expires=soon', 'sid='],
    ['sid=x; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=60', 'sid=x'],
    ['sid=x; Expires=Fri, 01 Jan 2100 00:00:00 GMT', 'sid=x'],
  ])('after %s it sends "%s"', (cookie, header) => {
    const jar = createCookieJar();
    jar.store(answer('sid=old'));
    jar.store(answer(cookie));
    expect(jar.header()).toBe(header);
  });
});
