/**
 * `ClientRequest.idempotencyHeader` (M143k §3.1, §3.15): a server-required key
 * header keys EVERY method, the key comes from the caller, the request's own
 * header, or a generator (never a client default), and exactly one header
 * carries it.
 *
 * @module
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HttpClient } from '../../src/http/http-client.ts';
import type { ClientOptions, IHttpClient, IClientTiming } from '../../src/http/contracts.ts';

const timing: IClientTiming = { now: () => 0, sleep: () => Promise.resolve() };

/** One dispatched request: its method and the headers that reached fetch. */
interface Call {
  readonly method: string;
  readonly headers: Headers;
}

/** A client with a fake fetch recording every dispatched request. */
function recordingClient(overrides: Partial<ClientOptions> = {}): {
  client: IHttpClient;
  calls: Call[];
} {
  const calls: Call[] = [];
  const client = new HttpClient({
    baseUrl: 'https://api.example.com',
    timing,
    fetch: (_input: RequestInfo, init?: RequestInit) => {
      calls.push({
        method: init?.method ?? 'GET',
        headers: new Headers(init?.headers),
      });
      return Promise.resolve(
        new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }),
      );
    },
    ...overrides,
  });
  return { client, calls };
}

/** Every value sent under `header`, one per dispatched request. */
function sentKeys(calls: readonly Call[], header: string): (string | null)[] {
  return calls.map((call) => call.headers.get(header));
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('ClientRequest.idempotencyHeader', () => {
  it('refuses a non-token header name before any fetch', async () => {
    for (const idempotencyHeader of ['bad header', 'bad:name', '']) {
      const { client, calls } = recordingClient();
      await expect(
        client.request({ method: 'POST', path: 'x', idempotencyHeader }),
      ).rejects.toThrow(new RangeError('ClientRequest.idempotencyHeader must be an HTTP token.'));
      expect(calls).toHaveLength(0);
    }
  });

  it('sends a caller key under the required header', async () => {
    const { client, calls } = recordingClient();
    await client.request({
      method: 'POST',
      path: 'x',
      idempotencyHeader: 'X-Key',
      idempotencyKey: 'mine',
    });
    expect(calls[0].headers.get('X-Key')).toBe('mine');
  });

  it("refuses a caller key together with the request's own key header", async () => {
    const { client, calls } = recordingClient();
    await expect(
      client.request({
        method: 'POST',
        path: 'x',
        idempotencyHeader: 'X-Key',
        idempotencyKey: 'mine',
        headers: { 'x-key': 'other' },
      }),
    ).rejects.toThrow("ClientRequest must not set both idempotencyKey and the 'X-Key' header.");
    expect(calls).toHaveLength(0);
  });

  it("uses the request's own header as the key, matching the name case-insensitively", async () => {
    const keys: (string | null)[] = [];
    let calls = 0;
    const client = new HttpClient({
      baseUrl: 'https://api.example.com',
      timing,
      retry: { limit: 2, delayMs: 1, backoff: 'fixed' },
      fetch: (_input, init) => {
        keys.push(new Headers(init?.headers).get('X-Key'));
        calls++;
        return Promise.resolve(
          new Response('{}', {
            status: calls === 1 ? 409 : 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      },
    });
    await client.request({
      method: 'POST',
      path: 'x',
      idempotencyHeader: 'X-Key',
      headers: new Headers({ 'x-KEY': 'from-header' }),
    });
    // Keyed: the POST retried its 409 with the caller's header value.
    expect(calls).toBe(2);
    expect(keys).toEqual(['from-header', 'from-header']);
  });

  it("validates the request's own header value before any fetch", async () => {
    const { client, calls } = recordingClient();
    await expect(
      client.request({
        method: 'POST',
        path: 'x',
        idempotencyHeader: 'X-Key',
        headers: { 'X-Key': 'has space' },
      }),
    ).rejects.toThrow(/ClientRequest\.headers\['X-Key'\] must be 1 to 255/);
    expect(calls).toHaveLength(0);
  });

  it('never uses a static default header as the key, and removes it', async () => {
    const { client, calls } = recordingClient({ headers: { 'X-Key': 'static' } });
    await client.request({ method: 'POST', path: 'a', idempotencyHeader: 'X-Key' });
    await client.request({ method: 'POST', path: 'b', idempotencyHeader: 'X-Key' });
    const keys = sentKeys(calls, 'X-Key');
    expect(keys[0]).toMatch(/^[0-9a-f]{32}$/);
    expect(keys[1]).toMatch(/^[0-9a-f]{32}$/);
    expect(keys[0]).not.toBe('static');
    expect(keys[1]).not.toBe('static');
    expect(keys[0]).not.toBe(keys[1]);

    // The static entry is not a conflict either: the caller key wins.
    await client.request({
      method: 'POST',
      path: 'c',
      idempotencyHeader: 'X-Key',
      idempotencyKey: 'mine',
    });
    expect(calls[2].headers.get('X-Key')).toBe('mine');
  });

  it('keys every method, even one outside a configured methods list', async () => {
    const { client, calls } = recordingClient({
      idempotency: { methods: ['POST'], generateKey: () => 'generated' },
    });
    for (const method of ['PUT', 'DELETE', 'GET']) {
      await client.request({ method, path: 'x', idempotencyHeader: 'Idempotency-Key' });
    }
    expect(sentKeys(calls, 'Idempotency-Key')).toEqual(['generated', 'generated', 'generated']);
  });

  it('mints a default key when no idempotency options are configured', async () => {
    const { client, calls } = recordingClient();
    await client.request({ method: 'OPTIONS', path: 'x', idempotencyHeader: 'Idempotency-Key' });
    expect(calls[0].headers.get('Idempotency-Key')).toMatch(/^[0-9a-f]{32}$/);
  });

  it('sends only the required header when the configured header differs', async () => {
    const { client, calls } = recordingClient({
      idempotency: { header: 'X-Configured', generateKey: () => 'generated' },
    });
    await client.request({ method: 'POST', path: 'x', idempotencyHeader: 'Idempotency-Key' });
    expect(calls[0].headers.get('Idempotency-Key')).toBe('generated');
    expect(calls[0].headers.has('X-Configured')).toBe(false);
  });

  it('sends no key without the field or client idempotency config', async () => {
    const { client, calls } = recordingClient();
    await client.request({ method: 'POST', path: 'x', json: {} });
    expect(calls[0].headers.has('Idempotency-Key')).toBe(false);
  });

  it('refuses to generate a key without crypto, before any fetch', async () => {
    const { client, calls } = recordingClient();
    vi.stubGlobal('crypto', undefined);
    await expect(
      client.request({ method: 'POST', path: 'x', idempotencyHeader: 'Idempotency-Key' }),
    ).rejects.toThrow(
      'idempotency: crypto.getRandomValues is unavailable, so a key cannot be generated',
    );
    expect(calls).toHaveLength(0);
  });

  it('still sends a caller key without crypto', async () => {
    const { client, calls } = recordingClient();
    vi.stubGlobal('crypto', undefined);
    await client.request({
      method: 'POST',
      path: 'x',
      idempotencyHeader: 'Idempotency-Key',
      idempotencyKey: 'mine',
    });
    expect(calls[0].headers.get('Idempotency-Key')).toBe('mine');
  });
});
