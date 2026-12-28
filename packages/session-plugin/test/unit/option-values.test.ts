import { describe, expect, it, vi } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { CAPABILITIES, describeValueKind, SecretNotFoundError } from '@setu-ts/common';
import type { IPlugin, TimerHandle } from '@setu-ts/common';
import { resolveSessionConfig } from '../../src/options.ts';
import type { ResolvedSessionConfig } from '../../src/options.ts';
import { deriveKeyRing } from '../../src/codec/crypto.ts';
import type { KeyRing } from '../../src/codec/crypto.ts';
import { makeContext } from '../fixtures/context.ts';
import { refusedValues } from '../../../common/test/fixtures/odd-values.ts';
import {
  CacheSessionStore,
  csrfFormMiddleware,
  getSession,
  MemorySessionStore,
  SessionPlugin,
  SessionService,
  sessionMiddleware,
} from '../../src/index.ts';
import type {
  CacheSessionStoreOptions,
  CsrfFormOptions,
  MemorySessionStoreDeps,
  SessionCookieOptions,
  SessionPluginOptions,
  SessionServiceDeps,
} from '../../src/index.ts';

type Case =
  | { kind: Parameters<typeof refusedValues>[0]; accept: readonly string[]; control: unknown }
  | { skip: string };

function cases<T>(
  name: string,
  table: Record<keyof Required<T>, Case>,
  build: (key: string, value: unknown) => unknown,
): void {
  describe(name, () => {
    for (const [key, row] of Object.entries<Case>(table)) {
      if ('skip' in row) continue;
      it(`${key} accepts its declared values`, () => {
        for (const input of refusedValues(row.kind, row.accept)) {
          const value = input.make();
          if (value instanceof Promise) void value.catch(() => undefined);
          expect(() => build(key, value), input.label).toThrow(key);
        }
        expect(() => build(key, row.control)).not.toThrow();
      });
    }
  });
}

const text = { kind: 'text', accept: ['undefined'], control: 'example' } as const;
const boolean = { kind: 'boolean', accept: ['undefined'], control: false } as const;
const word = { kind: 'oneOf', accept: ['undefined'] } as const;
const object = { kind: 'object', accept: ['undefined'], control: {} } as const;
const number = { kind: 'number', accept: ['undefined'], control: 50 } as const;
const secret = 'test-secret-with-at-least-thirty-two-characters';

cases<SessionPluginOptions>(
  'Session options',
  {
    secret: { kind: 'textList', accept: ['undefined'], control: secret },
    secretName: text,
    mode: { ...word, control: 'sign' },
    store: { ...word, control: 'memory' },
    maxAge: number,
    rememberMaxAge: { ...number, control: 8000 },
    rolling: boolean,
    idleTimeoutMs: number,
    maxCookieBytes: number,
    cookie: object,
    csrf: object,
    tenantBinding: boolean,
    storeCommit: { ...word, control: 'snapshot' },
    restoreRevocationCheck: boolean,
  },
  (key, value) => SessionPlugin({ ...(key !== 'store' && { store: 'memory' }), [key]: value }),
);

cases<SessionCookieOptions>(
  'Session cookie options',
  {
    name: text,
    domain: text,
    path: { kind: 'path', accept: ['undefined'], control: '/app' },
    sameSite: { ...word, control: 'strict' },
    secure: { ...boolean, control: 'auto' },
    httpOnly: boolean,
  },
  (key, value) => SessionPlugin({ cookie: { [key]: value } }),
);

const csrf = {
  fieldName: text,
  headerName: text,
  ignoreMethods: { kind: 'textList', accept: ['undefined'], control: [] },
  exclude: { kind: 'pathPatterns', accept: ['undefined'], control: ['/health', /^\/api/] },
  exemptBearer: boolean,
  signInPage: { kind: 'path', accept: ['undefined'], control: '/login' },
} satisfies Record<keyof Required<CsrfFormOptions>, Case>;
cases<CsrfFormOptions>('Standalone CSRF options', csrf, (key, value) =>
  csrfFormMiddleware({ [key]: value }),
);
cases<CsrfFormOptions>('Plugin CSRF options', csrf, (key, value) =>
  SessionPlugin({ csrf: { [key]: value } }),
);

const timers = {
  now: () => 0,
  setInterval: () => 1 as unknown as TimerHandle,
  clearInterval: () => undefined,
};
const func = { kind: 'func', accept: [], control: () => undefined } as const;
cases<MemorySessionStoreDeps>(
  'Memory store options',
  {
    now: func,
    setInterval: func,
    clearInterval: func,
    sweepIntervalMs: { kind: 'timerMs', accept: ['undefined'], control: 23 },
  },
  (key, value) => new MemorySessionStore({ ...timers, [key]: value }),
);
cases<CacheSessionStoreOptions>(
  'Cache store options',
  { keyPrefix: { ...text, accept: ['undefined', 'empty text'] } },
  (key, value) => new CacheSessionStore({} as never, { [key]: value }),
);

it('stores sessions under their bare ids when keyPrefix is empty', async () => {
  const get = vi.fn(() => Promise.resolve(null));
  await new CacheSessionStore({ get } as never, { keyPrefix: '' }).read('id-1');
  expect(get).toHaveBeenCalledWith('id-1');
});

const serviceConfig = resolveSessionConfig();
const serviceDeps = {
  subtle: crypto.subtle,
  randomBytes: () => new Uint8Array(),
  now: () => 0,
  uuid: () => 'id',
};
const ring = {} as KeyRing;
const requiredNumber = { ...number, accept: [] };
const requiredBoolean = { ...boolean, accept: [] };
cases<ResolvedSessionConfig>(
  'Direct service configuration',
  {
    mode: { ...word, accept: [], control: 'sign' },
    cookieName: { ...text, accept: [] },
    cookieDomain: text,
    cookiePath: { kind: 'path', accept: [], control: '/app' },
    cookieSameSite: { ...word, accept: [], control: 'strict' },
    cookieSecure: { ...boolean, control: 'auto' },
    cookieHttpOnly: requiredBoolean,
    maxAgeSeconds: requiredNumber,
    maxAgeMs: requiredNumber,
    longestLifetimeMs: requiredNumber,
    rememberMaxAgeMs: number,
    idleTimeoutMs: number,
    maxCookieBytes: requiredNumber,
    rolling: requiredBoolean,
    tenantBinding: requiredBoolean,
    storeCommit: { ...word, accept: [], control: 'snapshot' },
    restoreRevocationCheck: requiredBoolean,
  },
  (key, value) => new SessionService({ ...serviceConfig, [key]: value }, ring, serviceDeps),
);

cases<SessionServiceDeps>(
  'Service runtime dependencies',
  {
    subtle: { skip: 'Injected Web Crypto implementation.' },
    randomBytes: func,
    now: func,
    uuid: func,
  },
  (key, value) => new SessionService(serviceConfig, ring, { ...serviceDeps, [key]: value }),
);

it.each([null, 42, 'memory'])('refuses %j as the store of a service', (store) => {
  expect(() => new SessionService(serviceConfig, ring, serviceDeps, store as never)).toThrow(
    `session-plugin: 'store' must be an object; received ${describeValueKind(store)}`,
  );
});

it('accepts a store that is another object with the three methods', () => {
  const store = Object.assign(new Map(), memoryRows());
  expect(() => new SessionService(serviceConfig, ring, serviceDeps, store as never)).not.toThrow();
});

it('starts and stops with a store whose close and isHealthy are null', async () => {
  const store = { ...memoryRows(), close: null, isHealthy: null };
  const app = createApplication({
    plugins: [RuntimePlugin(), SessionPlugin({ secret, store: store as never })],
  });
  await app.start();
  await expect(app.stop()).resolves.toBeUndefined();
});

it('requires positive durations and whole cookie budgets', () => {
  for (const key of ['maxAge', 'rememberMaxAge', 'idleTimeoutMs', 'maxCookieBytes']) {
    for (const value of [0, -1]) expect(() => SessionPlugin({ [key]: value })).toThrow(key);
  }
  expect(() => SessionPlugin({ maxCookieBytes: 1.5 })).toThrow('maxCookieBytes');
  expect(() =>
    SessionPlugin({ maxAge: 10, rememberMaxAge: 20, idleTimeoutMs: 0.5, maxCookieBytes: 2000 }),
  ).not.toThrow();
});

it('arms the sweep with a timer-sized whole number', () => {
  const setInterval = vi.fn(timers.setInterval);
  expect(
    () => new MemorySessionStore({ ...timers, setInterval, sweepIntervalMs: 2147483648 }),
  ).toThrow('sweepIntervalMs');
  expect(setInterval).not.toHaveBeenCalled();
  new MemorySessionStore({ ...timers, setInterval, sweepIntervalMs: 23 });
  expect(setInterval).toHaveBeenCalledWith(expect.any(Function), 23);
});

it('requires a boolean tenantBinding for standalone middleware', () => {
  const service = {} as SessionService;
  expect(() => sessionMiddleware(service, 'false' as never)).toThrow('tenantBinding');
  expect(() => sessionMiddleware(service, false)).not.toThrow();
});

/** The three methods every store needs, over a map. */
function memoryRows() {
  const rows = new Map<string, unknown>();
  return {
    read: (id: string) => Promise.resolve(rows.get(id) ?? null),
    write: (id: string, data: unknown) => Promise.resolve(void rows.set(id, data)),
    destroy: (id: string) => Promise.resolve(rows.delete(id)),
  };
}

function setup(get: () => Promise<string>, explicit = false) {
  const warn = vi.fn();
  const logger = { level: 'warn', warn, child: () => logger };
  const sources: IPlugin = {
    name: 'session-test-sources',
    version: '0.0.0',
    provides: [CAPABILITIES.LOGGER, CAPABILITIES.SECRETS, CAPABILITIES.CONFIG],
    register(ctx) {
      ctx.services.register(CAPABILITIES.LOGGER, logger as never);
      ctx.services.register(CAPABILITIES.SECRETS, { get } as never);
      ctx.services.register(CAPABILITIES.CONFIG, { get: () => secret } as never);
    },
  };
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      sources,
      SessionPlugin({
        secretName: 'SESSION_TEST_KEY',
        ...(explicit && { secret }),
        mode: 'sign',
        tenantBinding: false,
        rolling: false,
        cookie: {
          name: 'app_session',
          path: '/app',
          domain: 'example.test',
          sameSite: 'strict',
          secure: false,
          httpOnly: false,
        },
        csrf: { exclude: ['/app/write'] },
      }),
    ],
  });
  app.router.post('/app/write', (ctx) => {
    getSession(ctx).set('key', 'value');
    return ctx.response.json({ ok: true });
  });
  return { app, warn };
}

it('uses explicit session secret and applies cookie options and CSRF path exclusions', async () => {
  const get = vi.fn(() => Promise.reject(new Error('store unavailable')));
  const { app, warn } = setup(get, true);
  try {
    await app.start();
    const result = await app.inject({ method: 'POST', url: '/app/write' });
    expect(result.statusCode).toBe(200);
    const cookie = result.headers.get('set-cookie');
    expect(cookie).toContain('app_session=');
    expect(cookie).toMatch(/path=\/app/i);
    expect(cookie).toMatch(/domain=example\.test/i);
    expect(cookie).toMatch(/samesite=strict/i);
    expect(cookie).not.toMatch(/secure|httponly/i);
    expect(get).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  } finally {
    await app.stop();
  }
});

it('warns once and uses configuration only when the session secret is missing', async () => {
  const { app, warn } = setup(() => Promise.reject(new SecretNotFoundError('SESSION_TEST_KEY')));
  try {
    await app.start();
    expect((await app.inject({ method: 'POST', url: '/app/write' })).statusCode).toBe(200);
    const warnings = warn.mock.calls
      .flat()
      .filter(
        (message: unknown) => typeof message === 'string' && message.includes('SESSION_TEST_KEY'),
      );
    expect(warnings).toEqual([expect.stringMatching(/SESSION_TEST_KEY.*configuration/)]);
    expect(warnings[0]).not.toContain(secret);
  } finally {
    await app.stop();
  }
});

it('names only the class of a managed store failure when the session cannot start', async () => {
  const failure = new RangeError('access denied');
  const { app, warn } = setup(() => Promise.reject(failure));
  try {
    const error = await app.start().catch((refused: unknown) => refused);
    expect(error).toMatchObject({
      message: expect.stringMatching(
        /store did not answer.*SESSION_TEST_KEY' \(RangeError\)\. .*secret.*env/,
      ),
    });
    expect(error).not.toHaveProperty('cause');
    expect(app.services.has(CAPABILITIES.SESSION)).toBe(false);
    expect(warn.mock.calls.flat()).not.toContainEqual(expect.stringMatching(/Using configuration/));
  } finally {
    await app.stop();
  }
});

it.each(['', null, 42])('stops the start when the store gives %j for the secret', async (value) => {
  const { app } = setup(() => Promise.resolve(value as string));
  try {
    await expect(app.start()).rejects.toThrow("gave no text for session secret 'SESSION_TEST_KEY'");
  } finally {
    await app.stop();
  }
});

it('calls memory-store clock and timers on the supplied dependencies', async () => {
  class Dependencies implements MemorySessionStoreDeps {
    #time = 0;
    #duration = 0;
    #handle = 1 as unknown as TimerHandle;
    now(): number {
      return this.#time;
    }
    setInterval(_fn: () => void, duration: number): TimerHandle {
      this.#duration = duration;
      return this.#handle;
    }
    clearInterval(handle: TimerHandle): void {
      expect(handle).toBe(this.#handle);
      this.#duration = 0;
    }
    get duration(): number {
      return this.#duration;
    }
  }
  const deps = new Dependencies();
  const store = new MemorySessionStore(deps);
  expect(deps.duration).toBe(60_000);
  await store.write('example', { ok: true }, 1);
  await expect(store.read('example')).resolves.toEqual({ ok: true });
  await store.close();
  expect(deps.duration).toBe(0);
});

it('calls session-service clock, uuid and random bytes on the supplied dependencies', async () => {
  class Dependencies implements SessionServiceDeps {
    readonly subtle = crypto.subtle;
    #calls: string[] = [];
    get calls(): readonly string[] {
      return this.#calls;
    }
    now(): number {
      this.#calls.push('now');
      return 1_000;
    }
    uuid(): string {
      this.#calls.push('uuid');
      return 'example-id';
    }
    randomBytes(size: number): Uint8Array {
      this.#calls.push('randomBytes');
      return new Uint8Array(size);
    }
  }
  const deps = new Dependencies();
  const { ctx } = makeContext();
  const keys = await deriveKeyRing(crypto.subtle, [secret], 'encrypt');
  const service = new SessionService(serviceConfig, keys, deps);
  const session = await service.load(ctx);
  expect(session.id).toBe('example-id');
  session.set('key', 'value');
  await expect(service.commit(ctx, session)).resolves.toBe('written');
  expect(deps.calls).toEqual(expect.arrayContaining(['now', 'uuid', 'randomBytes']));
});
