/**
 * End-to-end redirects of a key-protected request against real local servers.
 *
 * A request whose API key `createApiKeyAuthInterceptor` set follows redirects
 * manually. The refusal case runs two servers on 127.0.0.1 with different
 * ports and proves the redirect target receives NO request at all; the
 * follow cases run one server and prove a same-origin chain is followed, and
 * that the per-attempt deadline covers the whole chain.
 */

import { describe, expect, it } from 'vitest';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createApiKeyAuthInterceptor, createClient, HttpClientError } from '../../src/index.ts';

/** Starts a server on an ephemeral port and resolves with its port. */
function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') reject(new Error('no port'));
      else resolve(address.port);
    });
  });
}

function stop(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => (error === undefined ? resolve() : reject(error)));
  });
}

function reply(res: ServerResponse, status: number, headers: Record<string, string>): void {
  res.writeHead(status, headers);
  res.end();
}

/** Delays each answer by `ms`, for deadline assertions over real sockets. */
function slowReply(
  res: ServerResponse,
  ms: number,
  status: number,
  headers: Record<string, string>,
): void {
  setTimeout(() => reply(res, status, headers), ms);
}

function urlOf(req: IncomingMessage): string {
  return req.url ?? '';
}

describe('key-protected redirects over real sockets', () => {
  it('refuses a cross-origin redirect and never asks the redirect target', async () => {
    const targetHits: string[] = [];
    const origin = createServer((req, res) => {
      if (urlOf(req) === '/redirect') {
        reply(res, 302, { Location: `http://127.0.0.1:${targetPort}/target` });
      } else {
        reply(res, 404, {});
      }
    });
    const target = createServer((req, res) => {
      targetHits.push(urlOf(req));
      reply(res, 204, {});
    });
    const originPort = await listen(origin);
    const targetPort = await listen(target);
    try {
      const client = createClient({
        baseUrl: `http://127.0.0.1:${originPort}`,
        requestInterceptors: [createApiKeyAuthInterceptor('secret')],
      });
      const error = await client.request({ method: 'GET', path: 'redirect' }).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(HttpClientError);
      const refusal = error as HttpClientError;
      expect(refusal.message).toBe(
        'The request carries an API key and was redirected to another address. ' +
          'Call the final address directly.',
      );
      expect(refusal.status).toBe(302);
      expect(refusal.headers.get('location')).toBe(`http://127.0.0.1:${targetPort}/target`);
      expect(refusal.body).toBeUndefined();
      // The redirect target received no request at all.
      expect(targetHits).toEqual([]);
    } finally {
      await stop(origin);
      await stop(target);
    }
  });

  it('still lets a request without a key follow the same redirect automatically', async () => {
    let targetHits = 0;
    const origin = createServer((req, res) => {
      if (urlOf(req) === '/redirect') {
        reply(res, 302, { Location: `http://127.0.0.1:${targetPort}/target` });
      } else {
        reply(res, 404, {});
      }
    });
    const target = createServer((_req, res) => {
      targetHits += 1;
      reply(res, 204, {});
    });
    const originPort = await listen(origin);
    const targetPort = await listen(target);
    try {
      const client = createClient({ baseUrl: `http://127.0.0.1:${originPort}` });
      const response = await client.request({ method: 'GET', path: 'redirect' });
      expect(response.status).toBe(204);
      expect(targetHits).toBe(1);
    } finally {
      await stop(origin);
      await stop(target);
    }
  });

  it('follows a same-origin chain on the keyed request and returns the target answer', async () => {
    const origin = createServer((req, res) => {
      if (urlOf(req) === '/redirect') reply(res, 307, { Location: '/target' });
      else if (urlOf(req) === '/target') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"followed":true}');
      } else reply(res, 404, {});
    });
    const originPort = await listen(origin);
    try {
      const client = createClient({
        baseUrl: `http://127.0.0.1:${originPort}`,
        requestInterceptors: [createApiKeyAuthInterceptor('secret')],
      });
      const response = await client.request<{ followed: boolean }>({
        method: 'GET',
        path: 'redirect',
      });
      expect(response.status).toBe(200);
      expect(response.data).toEqual({ followed: true });
    } finally {
      await stop(origin);
    }
  });

  it('runs one deadline across the redirect hops of an attempt', async () => {
    // Each hop answers in time on its own (300 ms against a 500 ms deadline), so
    // a per-hop deadline would succeed; the attempt as a whole runs past it.
    const seen: string[] = [];
    const origin = createServer((req, res) => {
      seen.push(urlOf(req));
      if (urlOf(req) === '/redirect') slowReply(res, 300, 307, { Location: '/target' });
      else if (urlOf(req) === '/target') slowReply(res, 300, 204, {});
      else reply(res, 404, {});
    });
    const originPort = await listen(origin);
    try {
      const client = createClient({
        baseUrl: `http://127.0.0.1:${originPort}`,
        timeoutMs: 500,
        requestInterceptors: [createApiKeyAuthInterceptor('secret')],
      });
      await expect(client.request({ method: 'GET', path: 'redirect' })).rejects.toMatchObject({
        name: 'TimeoutError',
        message: 'No answer within 500 ms.',
      });
      expect(seen).toEqual(['/redirect', '/target']);
    } finally {
      await stop(origin);
    }
  });
});
