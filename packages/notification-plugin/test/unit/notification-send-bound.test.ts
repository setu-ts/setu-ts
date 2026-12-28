/**
 * The time bound and the failure classes of the three HTTP providers, over one
 * table: what a caller is told, whether the message can still go out, and that
 * no error carries the URL the runtime wrote into it.
 *
 * @module
 */
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BackendOutcomeUnknownError,
  BackendUnavailableError,
  CAPABILITIES,
  httpStatusHintOf,
} from '@setu-ts/common';
import type { IPluginContext } from '@setu-ts/common';
import {
  createDefaultNotificationHttp,
  createProvider,
  FcmProvider,
  SlackProvider,
  TwilioProvider,
} from '../../src/index.ts';
import type { INotificationHttp } from '../../src/index.ts';

const SECRET = 'hooks-canary';

interface Options {
  readonly http?: INotificationHttp;
  readonly requestTimeoutMs?: number;
}
const providers: Record<string, { ok: string; send: (options: Options) => Promise<void> }> = {
  slack: {
    ok: 'ok',
    send: (options) =>
      new SlackProvider({ webhookUrl: `http://${SECRET}.invalid/x`, ...options }).send({
        text: 'hi',
      }),
  },
  twilio: {
    ok: '{}',
    send: (options) =>
      new TwilioProvider({ accountSid: SECRET, authToken: 't', from: '+1', ...options }).send({
        to: '+2',
        body: 'hi',
      }),
  },
  fcm: {
    ok: '{}',
    send: (options) =>
      new FcmProvider({
        projectId: SECRET,
        tokenSource: { getAccessToken: () => Promise.resolve('token') },
        ...options,
      }).send({ to: 'device', body: 'hi' }),
  },
};
const names = Object.keys(providers);

const failing = (error: unknown): INotificationHttp => ({ post: () => Promise.reject(error) });
const withCause = (message: string, cause: object): Error =>
  new TypeError(message, { cause: Object.assign(new Error('cause'), cause) });

/** Every string an error, its causes and their fields can put in a log. */
function everythingIn(error: unknown): string {
  const parts: string[] = [];
  for (let at = error; at instanceof Error; at = at.cause) {
    parts.push(at.name, at.message, at.stack ?? '', JSON.stringify(at));
  }
  return parts.join('\n');
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe.each(names)('%s', (name) => {
  const { ok, send } = providers[name]!;
  const label = `notification-plugin (${name}): send`;
  const silent: INotificationHttp = { post: () => new Promise(() => {}) };

  it.each([
    [undefined, 15_000],
    [250, 250],
  ])('with requestTimeoutMs %s ends a silent send after %i ms', async (value, after) => {
    let settled: unknown;
    void send({ http: silent, ...(value === undefined ? {} : { requestTimeoutMs: value }) }).catch(
      (error: unknown) => {
        settled = error;
      },
    );
    await vi.advanceTimersByTimeAsync(after - 1);
    expect(settled).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBeInstanceOf(BackendOutcomeUnknownError);
    expect((settled as BackendOutcomeUnknownError).source).toBe(label);
    expect(httpStatusHintOf(settled)?.status).toBe(504);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('with 0 waits as long as the request takes', async () => {
    const answer = Promise.withResolvers<{ ok: boolean; status: number; text: string }>();
    const sent = send({ http: { post: () => answer.promise }, requestTimeoutMs: 0 });
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(vi.getTimerCount()).toBe(0);
    answer.resolve({ ok: true, status: 200, text: ok });
    await expect(sent).resolves.toBeUndefined();
  });

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648])(
    'refuses requestTimeoutMs %s',
    async (requestTimeoutMs) => {
      await expect(Promise.resolve().then(() => send({ requestTimeoutMs }))).rejects.toThrow(
        /requestTimeoutMs must be a finite number/,
      );
    },
  );

  it('hands the request a signal that the bound aborts', async () => {
    let signal: AbortSignal | undefined;
    const sent = send({
      requestTimeoutMs: 10,
      http: {
        post: (_url, _body, _headers, options) => {
          signal = options?.signal;
          return new Promise(() => {});
        },
      },
    }).catch(() => {});
    await vi.advanceTimersByTimeAsync(9);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await sent;
    expect(signal?.aborted).toBe(true);
  });

  // The shapes Node, Deno and Bun give a failed `fetch`, URL included.
  it.each<[string, unknown, 503 | 504 | undefined, string | undefined]>([
    ['Node refused', withCause('fetch failed', { code: 'ECONNREFUSED' }), 503, 'ECONNREFUSED'],
    ['Node unresolved', withCause('fetch failed', { code: 'ENOTFOUND' }), 503, 'ENOTFOUND'],
    ['Node lost', withCause('fetch failed', { code: 'UND_ERR_SOCKET' }), 504, 'UND_ERR_SOCKET'],
    [
      'Deno refused',
      withCause('fetch failed', {
        message: `error sending request for url (http://${SECRET}/): client error (Connect): tcp`,
      }),
      503,
      'ECONNREFUSED',
    ],
    [
      'Deno lost',
      withCause('fetch failed', {
        message: `error sending request for http://${SECRET}/: client error (SendRequest): closed`,
      }),
      504,
      'ECONNRESET',
    ],
    [
      'Bun refused',
      Object.assign(new TypeError(`Unable to connect to http://${SECRET}/`), {
        code: 'ECONNREFUSED',
        path: `http://${SECRET}/`,
      }),
      503,
      'ECONNREFUSED',
    ],
    ['anything else', new TypeError(`Invalid URL: http://${SECRET}/`), undefined, undefined],
    ['a string', `http://${SECRET}/`, undefined, undefined],
  ])('names %s without its URL', async (_title, thrown, status, code) => {
    const error = await send({ http: failing(thrown) }).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(httpStatusHintOf(error)?.status).toBe(status);
    const kept = status === undefined ? error : (error as Error).cause;
    expect(kept).toMatchObject({
      message: `${label}: request failed`,
      name: thrown instanceof Error ? 'TypeError' : 'Error',
    });
    expect((kept as { code?: string }).code).toBe(code);
    expect(everythingIn(error)).not.toContain(SECRET);
  });
});

describe('FCM and its access token', () => {
  const gated = () => {
    const token = Promise.withResolvers<string>();
    const post = vi.fn(() => Promise.resolve({ ok: true, status: 200, text: '{}' }));
    const provider = new FcmProvider({
      projectId: 'p',
      requestTimeoutMs: 100,
      http: { post },
      tokenSource: { getAccessToken: () => token.promise },
    });
    return { token, post, provider };
  };

  it('is unavailable, not unknown, when the bound ends before the message was posted', async () => {
    const { token, post, provider } = gated();
    const refused = expect(provider.send({ to: 'd', body: 'b' })).rejects.toBeInstanceOf(
      BackendUnavailableError,
    );
    await vi.advanceTimersByTimeAsync(100);
    await refused;
    // The caller was told nothing went out, so a late token sends nothing.
    token.resolve('late');
    await vi.advanceTimersByTimeAsync(1000);
    expect(post).not.toHaveBeenCalled();
  });

  it("gives each sender the bound of its own send, whoever started the token's request", async () => {
    const { token, post, provider } = gated();
    const first = expect(provider.send({ to: 'a', body: 'b' })).rejects.toBeInstanceOf(
      BackendUnavailableError,
    );
    await vi.advanceTimersByTimeAsync(60);
    const second = provider.send({ to: 'b', body: 'b' });
    await vi.advanceTimersByTimeAsync(40);
    await first;
    token.resolve('token');
    await expect(second).resolves.toBeUndefined();
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("passes a token source's own failure through", async () => {
    const { token, provider } = gated();
    const failure = new Error('no key');
    token.reject(failure);
    await expect(provider.send({ to: 'a', body: 'b' })).rejects.toBe(failure);
  });
});

describe('the default HTTP and the plugin', () => {
  it('ends a real request that is never answered', async () => {
    vi.useRealTimers();
    const server = createServer((socket) => void socket.on('error', () => {}).resume());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const closed = new Promise<void>((resolve) =>
      server.once('connection', (socket) => socket.once('close', () => resolve())),
    );
    try {
      const { port } = server.address() as AddressInfo;
      const provider = new SlackProvider({
        webhookUrl: `http://127.0.0.1:${port}/${SECRET}`,
        requestTimeoutMs: 100,
      });
      const error = await provider.send({ text: 'hi' }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(BackendOutcomeUnknownError);
      expect(everythingIn(error)).not.toContain(SECRET);
      await closed;
    } finally {
      server.close();
    }
  });

  it('calls fetch as before when it is given no signal', async () => {
    const fetchImpl = vi.fn((_url: unknown, _init?: RequestInit) =>
      Promise.resolve(new Response('ok')),
    );
    await createDefaultNotificationHttp(fetchImpl as typeof fetch).post('http://h/', 'b', {});
    expect(fetchImpl.mock.calls[0]![1]).toEqual({ method: 'POST', body: 'b', headers: {} });
  });

  it.each(['slack', 'twilio', 'fcm'] as const)(
    'runs the %s bound on the runtime timers',
    async (provider) => {
      const setTimer = vi.fn(() => 1);
      const runtime = {
        platform: () => 'node',
        hrtime: () => 0,
        setTimeout: setTimer,
        clearTimeout: vi.fn(),
      };
      const ctx = {
        runtime,
        services: { has: (token: string) => token === CAPABILITIES.RUNTIME, get: () => runtime },
      } as unknown as IPluginContext;
      const post = () => Promise.resolve({ ok: true, status: 200, text: 'ok' });
      const http = { post };
      if (provider === 'slack')
        await createProvider({ provider, options: { webhookUrl: 'x', http } }, ctx).send({
          text: 'hi',
        });
      else if (provider === 'twilio')
        await createProvider(
          { provider, options: { accountSid: 'a', authToken: 'b', from: 'c', http } },
          ctx,
        ).send({ to: 'd', body: 'hi' });
      else
        await createProvider(
          {
            provider,
            options: {
              projectId: 'p',
              tokenSource: { getAccessToken: () => Promise.resolve('t') },
              http,
            },
          },
          ctx,
        ).send({ to: 'd', body: 'hi' });
      expect(setTimer).toHaveBeenCalledExactlyOnceWith(expect.any(Function), 15_000);
    },
  );
});
