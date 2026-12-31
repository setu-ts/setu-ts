import { describe, expect, it, vi } from 'vitest';
import { oddValues, refusedValues } from '../../../common/test/fixtures/odd-values.ts';
import { createApplication } from '@setu-ts/kernel';
import { createRuntimeServices, RuntimePlugin } from '@setu-ts/runtime';
import type { IFileSystem, ILogger, IPlugin } from '@setu-ts/common';
import { CAPABILITIES } from '@setu-ts/common';
import { StaticPlugin, StaticFilesService, createStaticHandler } from '../../src/index.ts';
import type { StaticPluginOptions } from '../../src/index.ts';

type Case =
  | {
      kind: Parameters<typeof refusedValues>[0];
      accept?: readonly string[];
      refuse?: readonly string[];
      control: unknown;
      message?: string;
    }
  | { skip: string };

function checkOptions(
  cases: Record<string, Case>,
  build: (key: string, value: unknown) => unknown,
) {
  for (const [key, row] of Object.entries(cases)) {
    if ('skip' in row) continue;
    const refused = [
      ...refusedValues(row.kind, row.accept),
      ...oddValues.filter(({ label }) => row.refuse?.includes(label)),
    ];
    it.each(refused)(`requires an allowed ${key} ($label)`, ({ make }) => {
      const value = make();
      if (value instanceof Promise) void value.catch(() => {});
      expect(() => build(key, value)).toThrow(row.message ?? key);
    });
    it(`accepts ${key}`, () => {
      expect(() => build(key, row.control)).not.toThrow();
    });
  }
}

const optional = ['undefined'];

const base = { root: '/assets' };
const bool = { kind: 'boolean', accept: optional, control: false } as const;
const cases = {
  root: { kind: 'text', control: '/assets' },
  fs: { skip: 'Injected filesystem.' },
  urlPrefix: {
    kind: 'text',
    accept: [...optional, 'empty text'],
    refuse: ['path with control character'],
    control: '/files',
  },
  index: { kind: 'text', accept: [...optional, 'empty text'], control: '' },
  fallback: { kind: 'text', accept: optional, control: 'index.html' },
  cacheControl: { kind: 'text', accept: [...optional, 'function'], control: 'no-cache' },
  contentTypes: {
    skip: 'Custom validation in readContentTypes; see content-types-option.test.ts.',
  },
  etag: bool,
  ranges: bool,
  compressed: bool,
  dotfiles: bool,
  maxBufferBytes: { kind: 'number', accept: optional, refuse: ['negative'], control: 0 },
} satisfies Record<keyof Required<StaticPluginOptions>, Case>;

describe('static options object', () => {
  it.each(refusedValues('object'))('requires an object ($label)', ({ make }) => {
    const value = make() as never;
    void Promise.resolve(value).catch(() => {});
    expect(() => StaticPlugin(value)).toThrow(/must be/);
    expect(() => new StaticFilesService(value)).toThrow(/must be/);
    expect(() => createStaticHandler(value)).toThrow(/must be/);
  });
});

describe('StaticPlugin option values', () => {
  checkOptions(cases, (key, value) => StaticPlugin({ ...base, [key]: value }));
});

describe('StaticFilesService option values', () => {
  checkOptions(cases, (key, value) => new StaticFilesService({ ...base, [key]: value }));
});

describe('static handler option values', () => {
  const handlerCases = { ...cases } satisfies Record<
    keyof Required<Parameters<typeof createStaticHandler>[0]>,
    Case
  >;
  checkOptions(handlerCases, (key, value) =>
    createStaticHandler({
      fs: {} as IFileSystem,
      root: base.root,
      urlPrefix: '/',
      index: 'index.html',
      [key]: value,
    }),
  );
});

it('answers 404 for decoded controls and reports filesystem failures until a file is served', async () => {
  const body = new TextEncoder().encode('file');
  const missing = Object.assign(new Error('missing'), { code: 'ENOENT' });
  let failure: Error | undefined;
  const stat = vi.fn((path: string) => {
    if (failure !== undefined) return Promise.reject(failure);
    if (!path.endsWith('/ok.txt') && !path.endsWith('/index.html')) return Promise.reject(missing);
    return Promise.resolve({ isFile: true, isDirectory: false, size: body.length });
  });
  const readFile = vi.fn(() => Promise.resolve(body));
  const fs = { stat, readFile } as unknown as IFileSystem;
  const logger = {
    warn: vi.fn(),
    info: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    trace: vi.fn(),
    fatal: vi.fn(),
  } as unknown as ILogger & { warn: ReturnType<typeof vi.fn>; info: ReturnType<typeof vi.fn> };
  const logPlugin: IPlugin = {
    name: 'logger',
    version: '0.0.0',
    provides: [CAPABILITIES.LOGGER],
    register: (ctx) => {
      ctx.services.register<ILogger>(CAPABILITIES.LOGGER, logger);
    },
  };
  class Options {
    readonly root = base.root;
    readonly fallback = 'index.html';
    readonly #policy = 'no-cache';
    cacheControl(): Promise<string> {
      return Promise.resolve(this.#policy);
    }
  }
  const runtime = createRuntimeServices({ platform: 'node' });
  const app = createApplication({
    plugins: [
      RuntimePlugin({ platform: 'node', adapters: { node: () => ({ ...runtime, fs }) } }),
      logPlugin,
      StaticPlugin(new Options()),
    ],
  });
  await app.start();
  try {
    stat.mockClear();
    for (const method of ['GET', 'HEAD'] as const) {
      const response = await app.inject({ method, url: '/ok%00.txt' });
      expect(response.statusCode).toBe(404);
      if (method === 'GET') expect(response.json()).toEqual({ error: 'Not Found' });
    }
    expect(stat).not.toHaveBeenCalled();
    failure = Object.assign(new Error('internal read detail'), { code: 'EACCES' });
    for (const method of ['GET', 'HEAD'] as const) {
      const response = await app.inject({
        method,
        url: '/ok.txt',
        headers: { Accept: 'text/html' },
      });
      expect(response.statusCode).toBe(500);
      expect(response.headers.get('Cache-Control')).toBeNull();
      if (method === 'GET') expect(response.json()).toEqual({ error: 'Internal Server Error' });
    }
    expect(readFile).not.toHaveBeenCalled();
    expect(
      logger.warn.mock.calls.filter(
        ([message]) => message === 'Static file serving failed (EACCES).',
      ),
    ).toHaveLength(1);
    failure = undefined;
    const recovered = await app.inject({ method: 'GET', url: '/ok.txt' });
    expect(recovered.body).toBe('file');
    expect(recovered.headers.get('Cache-Control')).toBe('no-cache');
    expect((await app.inject({ method: 'HEAD', url: '/ok.txt' })).statusCode).toBe(200);
    expect(
      logger.info.mock.calls.filter(([message]) => message === 'Static file serving recovered.'),
    ).toHaveLength(1);
    expect(
      (await app.inject({ method: 'GET', url: '/missing', headers: { Accept: 'text/html' } })).body,
    ).toBe('file');
  } finally {
    await app.stop();
  }
});
