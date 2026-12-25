/**
 * The host rule on each runtime's own server, over raw sockets and HTTP/2: a
 * request with a bad, empty or repeated host is answered 400 with a document
 * that quotes nothing, and never reaches the application. Each arm runs only
 * where its binary is installed.
 *
 * @module
 */
import { connect as h2connect } from 'node:http2';
import { connect } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { RUNTIMES, startServer } from '../fixtures/child-server.ts';
import type { ChildServer } from '../fixtures/child-server.ts';

const FIXTURE = new URL('../fixtures/host-server.ts', import.meta.url);

/** Writes one raw request and returns the whole reply. */
function send(port: number, request: string): Promise<{ status: number; reply: string }> {
  return new Promise((done, failed) => {
    let reply = '';
    const socket = connect(port, '127.0.0.1', () => socket.write(request));
    socket.setTimeout(5_000, () => socket.destroy(new Error('no reply in 5 s')));
    socket.on('data', (chunk) => (reply += chunk.toString('latin1')));
    socket.on('error', failed);
    socket.on('close', () => done({ status: Number(reply.split(' ')[1]), reply }));
  });
}

/** Sends one HTTP/2 request; a reset stream is status 0. */
async function send2(
  port: number,
  headers: Record<string, string>,
): Promise<{ status: number; reply: string }> {
  const session = h2connect(`http://127.0.0.1:${port}`);
  session.on('error', () => {});
  try {
    return await new Promise((done) => {
      let status = 0;
      let reply = '';
      const stream = session.request({ ':path': '/seen', ...headers });
      stream.on('response', (answer) => (status = Number(answer[':status'])));
      stream.setEncoding('utf8').on('data', (chunk: string) => (reply += chunk));
      stream.on('error', () => {});
      stream.on('close', () => done({ status, reply }));
    });
  } finally {
    session.destroy();
  }
}

/** An HTTP/1.1 request with these `Host` lines. */
function get(hosts: readonly string[], target = '/seen', version = '1.1'): string {
  const lines = hosts.map((host) => `Host: ${host}\r\n`).join('');
  return `GET ${target} HTTP/${version}\r\n${lines}Connection: close\r\n\r\n`;
}

/** Refused everywhere. */
const REFUSED: readonly [string, string][] = [
  ['a path', get(['canary.test/admin'])],
  ['a query', get(['canary.test?x'])],
  ['userinfo', get(['canary@a.test'])],
  ['a space', get(['canary a'])],
  ['nothing', get([''])],
  ['two lines', get(['canary.test', 'a.test'])],
  ['two hosts in one line', get(['canary.test,a.test'])],
  ['an unreadable IPv4 address', get(['canary.0x1'])],
  ['a port out of range', get(['canary:99999'])],
  ['an encoded slash', get(['canary%2Fb.test'])],
  ['a quote', get(['canary"'])],
  ['a brace', get(['canary{}'])],
  ['a bad host with a good target', get(['canary/x'], 'http://a.test/seen')],
];

/** Served everywhere, with the host the application then sees. */
const SERVED: readonly [string, string, string][] = [
  ['a name', get(['a.test']), 'a.test'],
  ['upper case', get(['A.TEST:8080']), 'a.test:8080'],
  ['an IPv4 address', get(['127.0.0.1:81']), '127.0.0.1:81'],
  ['an IPv6 address', get(['[::1]:81']), '[::1]:81'],
  ['an absolute target', get(['a.test'], 'http://b.test/seen'), 'b.test'],
];

describe.each(RUNTIMES)('the host rule on $name', (runtime) => {
  let server: ChildServer;
  let server2: ChildServer;
  beforeAll(async () => {
    [server, server2] = await Promise.all([
      startServer(runtime, FIXTURE),
      startServer(runtime, FIXTURE, 'http2'),
    ]);
  }, 60_000);
  afterAll(() => {
    server?.child.kill();
    server2?.child.kill();
  });

  /** Checks one refusal, and that exactly one line about it was logged. */
  async function refused(
    { lines }: ChildServer,
    answer: Promise<{ status: number; reply: string }>,
  ): Promise<void> {
    lines.length = 0;
    const { status, reply } = await answer;
    expect(status).toBe(400);
    expect(reply).toContain('"title":"Bad Request"');
    expect(reply).not.toContain('canary');
    await expect.poll(() => lines.length).toBe(1);
    expect(lines[0]).toMatchObject({ level: 'warn', msg: 'Request refused before routing' });
    expect(JSON.stringify(lines)).not.toContain('canary');
  }

  it.each(REFUSED)('refuses a Host with %s', async (name, request) => {
    if (runtime.name === 'deno' && name === 'two lines') {
      // Deno refuses this one itself, with no body.
      expect((await send(server.port, request)).status).toBe(400);
      return;
    }
    await refused(server, send(server.port, request));
  });

  it.each(SERVED)('serves %s', async (_name, request, host) => {
    const { status, reply } = await send(server.port, request);
    expect(status).toBe(200);
    // Bun ignores the host of an absolute target.
    const seen = runtime.name === 'bun' && host === 'b.test' ? 'a.test' : host;
    expect(reply).toContain(JSON.stringify({ host: seen, user: '', path: '/seen' }));
  });

  // Bun drops the target's authority and serves the Host. A backslash would start
  // the path in `URL`, so a guard and a router could read two paths.
  it
    .runIf(runtime.name !== 'bun')
    .each(['http://canary@b.test/seen', 'http://canary.test\\y/seen'])(
    'refuses the target %s',
    async (target) => {
      const answer = send(server.port, get(['a.test'], target));
      if (runtime.name === 'node' && target.includes('\\')) {
        // Node's own parser refuses this one, with no body.
        expect(await answer).toMatchObject({
          status: 400,
          reply: expect.not.stringContaining('canary'),
        });
        return;
      }
      await refused(server, answer);
    },
  );

  it.runIf(runtime.name === 'bun')('refuses a request that has no URL', async () => {
    await refused(server, send(server.port, get([], '/seen', '1.0')));
    await refused(
      server,
      send(server.port, 'CONNECT 1.2.3.4:80 HTTP/1.1\r\nHost: a.test\r\nConnection: close\r\n\r\n'),
    );
  });

  it('applies to HTTP/2', async () => {
    const good = await send2(server2.port, { ':authority': 'a.test' });
    expect(good).toEqual({
      status: 200,
      reply: JSON.stringify({ host: 'a.test', user: '', path: '/seen' }),
    });
    await refused(server2, send2(server2.port, { ':authority': 'canary.1' }));
    await refused(server2, send2(server2.port, { ':authority': 'a.test', host: 'canary,b' }));
    await refused(server2, send2(server2.port, { ':authority': 'a.test', host: 'canary:99999' }));
  });
});
