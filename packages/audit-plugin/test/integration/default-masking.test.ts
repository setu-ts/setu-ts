/**
 * Fields that hold credentials are masked without any configuration, however
 * the name is spelled and wherever it sits, in log lines and audit entries.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { LoggerPlugin } from '@setu-ts/logger-plugin';
import { CAPABILITIES } from '@setu-ts/common';
import type { ILogger } from '@setu-ts/common';
import { AuditPlugin } from '../../src/index.ts';
import type { AuditPluginOptions, StoredAuditEntry } from '../../src/index.ts';

afterEach(() => vi.restoreAllMocks());

const SECRET = 'hunter2-value';
const NAMES = [
  'password',
  'newPassword',
  'new_password',
  'access_token',
  'refresh-token',
  'apiKey',
  'Authorization',
  'set-cookie',
  'clientSecret',
  'otp',
];

/** Each place a value can sit in what an application hands over. */
const PLACES: Record<string, (name: string) => Record<string, unknown>> = {
  'at the top': (name) => ({ [name]: SECRET }),
  nested: (name) => ({ body: { user: { [name]: SECRET } } }),
  'in a list': (name) => ({ items: [{ [name]: SECRET }] }),
  'in a Map': (name) => ({ headers: new Map([[name, SECRET]]) }),
  'in a list in a Set': (name) => ({ all: new Set([{ [name]: SECRET }]) }),
};

async function start(options: AuditPluginOptions) {
  const lines: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((line: string) => void lines.push(line));
  const app = createApplication({
    plugins: [RuntimePlugin(), LoggerPlugin({ transport: 'console' }), AuditPlugin(options)],
  });
  await app.start();
  return {
    app,
    lines,
    logger: app.services.get(CAPABILITIES.LOGGER),
    audit: app.services.get(CAPABILITIES.AUDIT),
  };
}

describe('masking without configuration', () => {
  for (const [place, build] of Object.entries(PLACES)) {
    it(`covers every spelling ${place}, in log lines and audit entries`, async () => {
      const { app, lines, logger, audit } = await start({ storage: 'log' });
      try {
        for (const name of NAMES) {
          const before = lines.length;
          logger.info('line', build(name));
          await audit.log({
            action: 'user.update',
            resource: 'user',
            result: 'success',
            before: build(name),
            after: build(name),
            metadata: build(name),
          });
          expect(lines.length, name).toBe(before + 2);
          expect(lines.slice(before).join('\n'), name).not.toContain(SECRET);
        }
        // The control: the same places with a harmless name keep the value.
        await audit.log({
          action: 'user.update',
          resource: 'user',
          result: 'success',
          metadata: build('city'),
        });
        expect(lines.at(-1)).toContain(SECRET);
      } finally {
        await app.stop();
      }
    });
  }

  it('is replaced by a policy of the application', async () => {
    const entries: unknown[] = [];
    const info = (_message: string, entry: unknown) => void entries.push(entry);
    const { app, audit } = await start({
      storage: 'log',
      options: { logger: { info } as unknown as ILogger },
      redaction: { fields: {} },
    });
    try {
      await audit.log({
        action: 'a',
        resource: 'r',
        result: 'success',
        metadata: { password: SECRET },
      });
      expect(entries).toMatchObject([{ metadata: { password: SECRET } }]);
    } finally {
      await app.stop();
    }
  });
});

describe('an audit trail that keeps nothing', () => {
  const warned = (lines: string[]): boolean =>
    lines.some((line) => line.includes('"warn"') && /memory/i.test(line) && /audit/i.test(line));

  it('says so at the start when no storage was chosen', async () => {
    const { app, lines } = await start({});
    await app.stop();
    expect(warned(lines)).toBe(true);
  });

  it('stays quiet for a storage the application chose', async () => {
    for (const storage of ['memory', 'log'] as const) {
      const { app, lines } = await start({ storage });
      await app.stop();
      expect(warned(lines), storage).toBe(false);
    }
  });
});

describe('the request id of an entry', () => {
  it('is the one of the request that wrote it, unless the caller gave one', async () => {
    const { app, lines, audit } = await start({ storage: 'log' });
    app.router.get('/write/:own', async (ctx) => {
      await Promise.resolve();
      await audit.log({
        action: ctx.params.own!,
        resource: 'r',
        result: 'success',
        ...(ctx.params.own === 'own' ? { metadata: { requestId: 'mine' } } : {}),
      });
      return ctx.response.text(ctx.id);
    });
    try {
      const [a, b] = await Promise.all(
        ['a', 'b'].map((name) =>
          app.inject({ method: 'GET', url: `http://localhost/write/${name}` }),
        ),
      );
      await app.inject({ method: 'GET', url: 'http://localhost/write/own' });
      await audit.log({ action: 'outside', resource: 'r', result: 'success' });
      const of = (action: string): unknown =>
        lines
          .map((line) => JSON.parse(line) as StoredAuditEntry)
          .find((line) => line.action === action)?.metadata?.requestId;
      expect(of('a')).toBe(a!.body);
      expect(of('b')).toBe(b!.body);
      expect(of('own')).toBe('mine');
      expect(of('outside')).toBeUndefined();
    } finally {
      await app.stop();
    }
  });
});
