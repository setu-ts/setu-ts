import { describe, expect, it } from 'vitest';

import type { ILogger, IRequestContext, ITenant, MessageCatalogue } from '@setu-ts/common';
import { CAPABILITIES, describeValueKind } from '@setu-ts/common';
import { createTestContext } from '@setu-ts/testing';

import { refusedValues } from '../../../common/test/fixtures/odd-values.ts';
import type {
  IMessageSource,
  LocaleMiddlewareOptions,
  LocalizationPluginOptions,
} from '../../src/index.ts';
import { LocalizationPlugin, localeMiddleware } from '../../src/index.ts';
import { CATALOGUES, EN } from '../fixtures/catalogues.ts';
import { createFakeContext } from '../fixtures/fake-context.ts';

type Case =
  | { kind: Parameters<typeof refusedValues>[0]; accept: readonly string[]; control: unknown }
  | { skip: string };

function cases<T>(
  name: string,
  table: Record<keyof Required<T>, Case>,
  build: (key: string, value: unknown) => unknown,
  display: (key: string) => string = (key) => key,
): void {
  describe(name, () => {
    for (const [key, row] of Object.entries<Case>(table)) {
      if ('skip' in row) continue;
      it(`${key} accepts its declared values`, () => {
        for (const input of refusedValues(row.kind, row.accept)) {
          const value = input.make();
          if (value instanceof Promise) void value.catch(() => undefined);
          expect(() => build(key, value), input.label).toThrow(display(key));
        }
        expect(() => build(key, row.control)).not.toThrow();
      });
    }
  });
}

const boolean = { kind: 'boolean', accept: ['undefined'], control: false } as const;
const object = { kind: 'object', accept: ['undefined'], control: {} } as const;
const text = { kind: 'text', accept: ['undefined'], control: 'name' } as const;
const sourceName = { kind: 'text', accept: ['undefined', 'false'], control: 'lang' } as const;
const func = { kind: 'func', accept: ['undefined'], control: () => 'de' } as const;

cases<LocaleMiddlewareOptions>(
  'Locale middleware options',
  {
    supportedLocales: {
      skip: 'Supported locales are covered by locale-middleware.test.ts.',
    },
    query: sourceName,
    cookie: sourceName,
    exclude: { kind: 'pathPatterns', accept: ['undefined'], control: ['/private'] },
    tenantLocale: func,
  },
  (key, value) =>
    localeMiddleware({
      supportedLocales: ['en', 'de'],
      [key]: value,
    } as unknown as LocaleMiddlewareOptions),
);

cases<LocalizationPluginOptions>(
  'Localization plugin options',
  {
    supportedLocales: {
      skip: 'Supported locales are covered by localization-plugin.test.ts.',
    },
    allowPartialCatalogues: boolean,
    onMissing: { kind: 'oneOf', accept: ['undefined'], control: 'key' },
    timeZone: { skip: 'The time zone is covered by localization-plugin.test.ts.' },
    tenantLocale: func,
    middleware: object,
    exposeCatalogues: {
      kind: 'object',
      accept: ['undefined'],
      control: { basePath: '/i18n' },
    },
    catalogues: {
      skip: 'Catalogues are covered by localization-plugin.test.ts and catalogue-validation.test.ts.',
    },
    source: { skip: 'Source members are covered by the message source options table.' },
  },
  (key, value) =>
    LocalizationPlugin({
      supportedLocales: ['en', 'de', 'fr'],
      catalogues: CATALOGUES,
      [key]: value,
    } as unknown as LocalizationPluginOptions),
);

cases<NonNullable<LocalizationPluginOptions['middleware']>>(
  'Middleware options',
  {
    enabled: boolean,
    priority: { skip: 'Middleware priority is covered by localization-plugin.test.ts.' },
    query: sourceName,
    cookie: sourceName,
    exclude: { kind: 'pathPatterns', accept: ['undefined'], control: ['/private'] },
  },
  (key, value) =>
    LocalizationPlugin({
      supportedLocales: ['en'],
      catalogues: { en: EN },
      middleware: { [key]: value } as unknown as NonNullable<
        LocalizationPluginOptions['middleware']
      >,
    }),
  (key) => `middleware.${key}`,
);

cases<IMessageSource>(
  'Message source options',
  {
    name: text,
    load: {
      kind: 'func',
      accept: [],
      control: () => Promise.resolve({ en: EN }),
    },
  },
  (key, value) =>
    LocalizationPlugin({
      supportedLocales: ['en'],
      source: {
        load: () => Promise.resolve({ en: EN }),
        [key]: value,
      } as unknown as IMessageSource,
    }),
  (key) => `source.${key}`,
);

describe('localization options objects', () => {
  it.each(refusedValues('object', ['undefined']))(
    'refuses a non-object options value ($label)',
    ({ make }) => {
      const value = make();
      if (value instanceof Promise) void value.catch(() => undefined);
      expect(() => localeMiddleware(value as never)).toThrow('options');
      expect(() => LocalizationPlugin(value as never)).toThrow('options');
    },
  );
});

const TENANT: ITenant = { id: 'acme' };

function tenantContext(warnings?: string[]): IRequestContext {
  const ctx = createTestContext({
    request: { url: 'http://localhost/page', tenant: TENANT },
  });
  if (warnings !== undefined) {
    const logger = {
      warn: (message: string) => {
        warnings.push(message);
      },
    } as unknown as ILogger;
    ctx.services.register(CAPABILITIES.LOGGER, logger);
  }
  return ctx;
}

async function runWithAnswer(answer: unknown, warnings?: string[]): Promise<IRequestContext> {
  const ctx = tenantContext(warnings);
  await localeMiddleware({
    supportedLocales: ['en', 'de'],
    tenantLocale: () => answer as never,
  })(ctx, () => Promise.resolve());
  return ctx;
}

describe('tenantLocale answers', () => {
  it('selects a locale from a promise answer', async () => {
    expect((await runWithAnswer(Promise.resolve('de'))).request.locale).toBe('de');
  });

  it('selects a locale from a synchronous answer', async () => {
    expect((await runWithAnswer('de')).request.locale).toBe('de');
  });

  it.each([null, undefined])('selects the default and logs nothing for %s', async (answer) => {
    const warnings: string[] = [];
    expect((await runWithAnswer(answer, warnings)).request.locale).toBe('en');
    expect(warnings).toEqual([]);
  });

  it('keeps a received object out of the warning', async () => {
    const warnings: string[] = [];
    await runWithAnswer({ locale: 'kept-out' }, warnings);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).not.toContain('kept-out');
  });

  it('warns once for a number or blank string answer and selects the default', async () => {
    for (const answer of [5, ' ']) {
      const warnings: string[] = [];
      const middleware = localeMiddleware({
        supportedLocales: ['en', 'de'],
        tenantLocale: () => answer as never,
      });
      for (let request = 0; request < 3; request++) {
        const ctx = tenantContext(warnings);
        await middleware(ctx, () => Promise.resolve());
        expect(ctx.request.locale).toBe('en');
      }
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('tenantLocale');
      expect(warnings[0]).toContain(describeValueKind(answer));
    }
  });

  it('propagates a throw from tenantLocale', async () => {
    const middleware = localeMiddleware({
      supportedLocales: ['en', 'de'],
      tenantLocale: () => {
        throw new Error('callback failed');
      },
    });
    await expect(middleware(tenantContext(), () => Promise.resolve())).rejects.toThrow(
      'callback failed',
    );
  });

  it('propagates a rejection from tenantLocale', async () => {
    const middleware = localeMiddleware({
      supportedLocales: ['en', 'de'],
      tenantLocale: () => Promise.reject(new Error('callback rejected')),
    });
    await expect(middleware(tenantContext(), () => Promise.resolve())).rejects.toThrow(
      'callback rejected',
    );
  });

  it('calls next in the same turn when no tenantLocale is set', async () => {
    const ctx = tenantContext();
    let called = false;
    const pending = localeMiddleware({ supportedLocales: ['en', 'de'] })(ctx, () => {
      called = true;
      return Promise.resolve();
    });
    expect(called).toBe(true);
    await pending;
    expect(ctx.request.locale).toBe('en');
  });
});

it('refuses middleware.query when the middleware is disabled', () => {
  expect(() =>
    LocalizationPlugin({
      supportedLocales: ['en'],
      catalogues: { en: EN },
      middleware: { enabled: false, query: 5 as unknown as string },
    }),
  ).toThrow('middleware.query');
});

it('loads a source whose load uses its receiver', async () => {
  class KvSource implements IMessageSource {
    readonly name = 'kv';
    readonly #catalogues: Readonly<Record<string, MessageCatalogue>> = { en: EN };
    load(): Promise<Readonly<Record<string, MessageCatalogue>>> {
      return Promise.resolve(this.#catalogues);
    }
  }
  const fake = createFakeContext();
  await LocalizationPlugin({ supportedLocales: ['en'], source: new KvSource() }).register(fake.ctx);
  expect((await fake.health.get('localization')?.())?.data).toEqual({
    locales: 1,
    default: 'en',
    source: 'injected:kv',
  });
  expect(fake.services.has(CAPABILITIES.LOCALIZATION)).toBe(true);
});
