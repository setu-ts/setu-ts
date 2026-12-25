/**
 * A malformed WebSocket upgrade on the real Node server: a `Host` that adds a
 * path or does not parse, a port out of range, and a method other than GET are
 * refused with 400 before the pipeline runs, the process keeps running, and the
 * plain HTTP path and the upgrade path accept and refuse the same `Host`
 * values.
 *
 * @module
 */
import { connect as netConnect } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { IRequest, IResponse } from '@setu-ts/common';

import { NodeHttpAdapter } from '../../src/index.ts';
import type { ServerHandle } from '@setu-ts/common';
import { unusedPort } from '../../../../test/node-helpers.ts';

/** Sends raw bytes and collects the reply until the server closes. */
function raw(port: number, request: string, waitMs = 1_500): Promise<string> {
  return new Promise((resolve) => {
    const socket = netConnect(port, '127.0.0.1', () => socket.write(request));
    let reply = '';
    socket.on('data', (chunk) => {
      reply += chunk.toString('latin1');
    });
    const done = (): void => resolve(reply);
    socket.on('close', done);
    socket.on('error', done);
    setTimeout(() => {
      socket.destroy();
    }, waitMs);
  });
}

/** An upgrade request with the given method, target and `Host` line. */
function upgrade(host: string | null, target = '/public', method = 'GET'): string {
  return (
    `${method} ${target} HTTP/1.1\r\n${host === null ? '' : `Host: ${host}\r\n`}` +
    'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
    'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'
  );
}

/** A plain request with the given `Host` line. */
function plain(host: string | null, target = '/public'): string {
  return `GET ${target} HTTP/1.1\r\n${host === null ? '' : `Host: ${host}\r\n`}Connection: close\r\n\r\n`;
}

/** The status code of a raw reply, or `undefined` when nothing came back. */
function statusOf(reply: string): number | undefined {
  const match = /^HTTP\/1\.1 (\d{3})/.exec(reply);
  return match === null ? undefined : Number(match[1]);
}

let adapter: NodeHttpAdapter;
let handle: ServerHandle;
let port: number;
/** The path of every request the framework handler saw. */
let seen: string[];
/** The URL of every request the framework handler saw. */
let urls: string[];
let crashes: unknown[];
const onCrash = (error: unknown): void => {
  crashes.push(error);
};

beforeEach(async () => {
  seen = [];
  urls = [];
  crashes = [];
  process.on('uncaughtException', onCrash);
  port = await unusedPort();
  adapter = new NodeHttpAdapter();
  // An installed router is what attaches Node's raw `upgrade` listener.
  adapter.setUpgradeRouter(() => Promise.resolve(null));
  adapter.setHandler((request: IRequest): IResponse => {
    seen.push(request.path);
    urls.push(request.url);
    const headers = new Headers({ 'content-type': 'text/plain' });
    return {
      snapshot: () => ({ streaming: false, status: 200, headers, body: `path=${request.path}` }),
    } as unknown as IResponse;
  });
  handle = await adapter.listen(port, '127.0.0.1');
});

afterEach(async () => {
  process.off('uncaughtException', onCrash);
  await adapter.close(handle);
});

/** Asserts the server still answers an ordinary upgrade on its own path. */
async function stillServes(): Promise<void> {
  const reply = await raw(port, upgrade('localhost'));
  expect(statusOf(reply)).toBe(200);
  expect(reply.endsWith('path=/public')).toBe(true);
  expect(seen).toEqual(['/public']);
}

describe('a malformed upgrade on Node', () => {
  const refused: readonly { name: string; request: string }[] = [
    { name: 'a Host that adds a path and fragment', request: upgrade('x/admin#') },
    { name: 'a Host that does not parse', request: upgrade('a b') },
    { name: 'a Host with a port out of range', request: upgrade('h:99999') },
    { name: 'a TRACE upgrade', request: upgrade('localhost', '/public', 'TRACE') },
    { name: 'a POST upgrade', request: upgrade('localhost', '/public', 'POST') },
    { name: 'a backslash in the path', request: upgrade('localhost', '/a\\b') },
  ];

  for (const { name, request } of refused) {
    it(`refuses ${name} with 400, opens nothing, and keeps serving`, async () => {
      const reply = await raw(port, request);
      expect(statusOf(reply)).toBe(400);
      expect(seen).toEqual([]);
      expect(crashes).toEqual([]);
      await stillServes();
      expect(crashes).toEqual([]);
    });
  }
});

describe('an upgrade to another protocol on Node', () => {
  it('keeps its method: a POST asking for h2c reaches the handler', async () => {
    const reply = await raw(
      port,
      'POST /public HTTP/1.1\r\nHost: localhost\r\nUpgrade: h2c\r\nConnection: Upgrade\r\n' +
        'Content-Length: 0\r\n\r\n',
    );
    expect(statusOf(reply)).toBe(200);
    expect(seen).toEqual(['/public']);
    expect(crashes).toEqual([]);
  });

  const withBody: readonly { name: string; framing: string }[] = [
    { name: 'a Content-Length', framing: 'Content-Length: 5\r\n\r\nhello' },
    { name: 'a zero-padded Content-Length', framing: 'Content-Length: 05\r\n\r\nhello' },
    {
      name: 'chunked framing',
      framing: 'Transfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\n\r\n',
    },
  ];
  for (const { name, framing } of withBody) {
    it(`refuses one with a body sent with ${name}, which it would drop, and keeps serving`, async () => {
      const reply = await raw(
        port,
        'POST /public HTTP/1.1\r\nHost: localhost\r\nUpgrade: h2c\r\nConnection: Upgrade\r\n' +
          framing,
      );
      expect(statusOf(reply)).toBe(400);
      expect(seen).toEqual([]);
      await stillServes();
      expect(crashes).toEqual([]);
    });
  }

  it('refuses a method no request can carry with 400 and keeps serving', async () => {
    const reply = await raw(
      port,
      'TRACE /public HTTP/1.1\r\nHost: localhost\r\nUpgrade: h2c\r\nConnection: Upgrade\r\n\r\n',
    );
    expect(statusOf(reply)).toBe(400);
    expect(seen).toEqual([]);
    await stillServes();
    expect(crashes).toEqual([]);
  });
});

describe('an upgrade with a zero Content-Length on Node', () => {
  it('reads a zero-padded 00 as no body and hands the upgrade to the pipeline', async () => {
    const reply = await raw(
      port,
      'POST /public HTTP/1.1\r\nHost: localhost\r\nUpgrade: h2c\r\nConnection: Upgrade\r\n' +
        'Content-Length: 00\r\n\r\n',
    );
    expect(statusOf(reply)).toBe(200);
    expect(seen).toEqual(['/public']);
    expect(crashes).toEqual([]);
  });
});

describe('the plain HTTP path and the upgrade path agree on Host', () => {
  const hosts: readonly { host: string; accepted: boolean }[] = [
    { host: 'localhost', accepted: true },
    { host: 'LOCALHOST', accepted: true },
    { host: 'example.com:8080', accepted: true },
    { host: 'h:80', accepted: true },
    { host: '[::1]', accepted: true },
    { host: '[::1]:8080', accepted: true },
    { host: '127.0.0.1:3000', accepted: true },
    { host: 'x/admin#', accepted: false },
    // Hostnames URL rewrites to a string of the same length as the Host
    // (`1` → `0.0.0.1`): a length comparison let these change the path.
    { host: '1/admin', accepted: false },
    { host: '10/admi#', accepted: false },
    { host: '1?admin', accepted: false },
    { host: 'x?y', accepted: false },
    { host: 'a b', accepted: false },
    { host: 'h:99999', accepted: false },
    { host: 'user@h', accepted: false },
    // What the one rule adds: Node itself served these.
    { host: 'a.test,b.test', accepted: false },
    { host: 'web.1', accepted: false },
    { host: 'a"b', accepted: false },
    { host: '', accepted: false },
  ];

  for (const { host, accepted } of hosts) {
    it(`${accepted ? 'accepts' : 'refuses'} Host ${JSON.stringify(host)} on both`, async () => {
      const viaPlain = await raw(port, plain(host));
      const viaUpgrade = await raw(port, upgrade(host));
      expect(statusOf(viaPlain)).toBe(accepted ? 200 : 400);
      expect(statusOf(viaUpgrade)).toBe(accepted ? 200 : 400);
      expect(seen).toEqual(accepted ? ['/public', '/public'] : []);
      expect(crashes).toEqual([]);
    });
  }

  it('keeps answering an upgrade with no Host as localhost, where Node refuses plain HTTP', async () => {
    // Node's parser refuses an HTTP/1.1 request with no Host (`requireHostHeader`)
    // but does not apply that to the `upgrade` event; the upgrade path reads it
    // as `localhost`, as it did before, and as `@hono/node-server`'s own upgrade
    // handler does.
    const viaPlain = await raw(port, plain(null));
    const viaUpgrade = await raw(port, upgrade(null));
    expect(statusOf(viaPlain)).toBe(400);
    expect(statusOf(viaUpgrade)).toBe(200);
    expect(seen).toEqual(['/public']);
    expect(crashes).toEqual([]);
  });

  it('refuses two Host lines on both, and answers the same document', async () => {
    const two = (request: string): string => request.replace('\r\n', '\r\nHost: other\r\n');
    const replies = [
      await raw(port, two(plain('localhost'))),
      await raw(port, two(upgrade('localhost'))),
    ];
    for (const reply of replies) {
      expect(statusOf(reply)).toBe(400);
      expect(reply.toLowerCase()).toContain('content-type: application/problem+json');
      expect(reply).toContain('"title":"Bad Request"');
    }
    expect(seen).toEqual([]);
    expect(crashes).toEqual([]);
  });

  it('refuses a bad Host beside a good absolute target on both', async () => {
    const target = 'http://localhost/public';
    expect(statusOf(await raw(port, plain('x/y', target)))).toBe(400);
    expect(statusOf(await raw(port, upgrade('x/y', target)))).toBe(400);
    expect(seen).toEqual([]);
  });
});

describe('the plain HTTP path and the upgrade path agree on the target', () => {
  const targets: readonly { target: string; path: string | null }[] = [
    { target: '/public/../x', path: '/x' },
    { target: '/public?a\\b', path: '/public' },
    { target: '/public/%2e%2e/admin', path: null },
    { target: '/public/.%2e/admin', path: null },
    { target: '/public/%2E/admin', path: null },
    { target: 'http://localhost/public/%2e%2e/admin', path: null },
    { target: '/a\\b', path: null },
  ];

  for (const { target, path } of targets) {
    it(`${path === null ? 'refuses' : 'accepts'} ${JSON.stringify(target)} on both`, async () => {
      const viaPlain = await raw(port, plain('localhost', target));
      const viaUpgrade = await raw(port, upgrade('localhost', target));
      expect(statusOf(viaPlain)).toBe(path === null ? 400 : 200);
      expect(statusOf(viaUpgrade)).toBe(path === null ? 400 : 200);
      expect(seen).toEqual(path === null ? [] : [path, path]);
      expect(crashes).toEqual([]);
    });
  }
});

describe('the URL the pipeline sees for an upgrade', () => {
  const withOrigin = (target: string): string =>
    `GET ${target} HTTP/1.1\r\nHost: victim\r\nOrigin: http://other\r\n` +
    'Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\n' +
    'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n';

  it('keeps a target that starts with // under the Host, so a cross-site Origin stays cross-site', async () => {
    await raw(port, withOrigin('//other/x'));
    expect(urls.map((url) => new URL(url).origin)).toEqual(['http://victim']);
    expect(crashes).toEqual([]);
  });

  it('takes an absolute-form target as the URL instead of a valid Host (RFC 9112 §3.2.2)', async () => {
    await raw(port, withOrigin('http://other/x'));
    expect(urls).toEqual(['http://other/x']);
    expect(crashes).toEqual([]);
  });
});
