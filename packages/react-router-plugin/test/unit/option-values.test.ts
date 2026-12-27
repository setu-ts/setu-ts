import { describe, expect, it, vi } from 'vitest';
import { oddValues, refusedValues } from '../../../common/test/fixtures/odd-values.ts';
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import type { IFileSystem } from '@setu-ts/common';
import { createRuntimeServices, RuntimePlugin } from '@setu-ts/runtime';
import {
  ReactRouterPlugin,
  SsrService,
  createPublicFileHandler,
  createStaticAssetHandler,
  viteDevExternals,
} from '../../src/index.ts';
import type {
  PagePolicy,
  ReactRouterCommonOptions,
  ReactRouterPathOptions,
  ReactRouterModuleOptions,
  ReactRouterPublicFilesOptions,
} from '../../src/interfaces/index.ts';
import { createFakeLoadContextFactory } from '../fixtures/fake-handler.ts';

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

const optionalPath = { kind: 'path', accept: optional, control: '/files' } as const;
const fn = { kind: 'func', accept: optional, control: () => undefined } as const;
const common = {
  pagePolicies: { kind: 'record', accept: optional, control: {} },
  loadRequestHandler: fn,
  assetsDir: { kind: 'text', accept: optional, control: '/build/client/assets' },
  assetUrlPrefix: optionalPath,
  publicFiles: { kind: 'object', accept: [...optional, 'true', 'false'], control: {} },
  dotfiles: { kind: 'boolean', accept: optional, control: true },
  basename: { ...optionalPath, accept: [...optional, 'empty text'] },
  populateLoadContext: fn,
  mode: { kind: 'oneOf', accept: optional, control: 'development' },
} satisfies Record<keyof Required<ReactRouterCommonOptions>, Case>;
const path = {
  ...common,
  serverBuildPath: { kind: 'text', control: '/build/server.js' },
  serverBuild: { skip: 'Exclusive marker for the injected module arm.' },
} satisfies Record<keyof Required<ReactRouterPathOptions>, Case>;
const module = {
  ...common,
  serverBuildPath: { skip: 'Exclusive marker for the path arm.' },
  serverBuild: { skip: 'Injected module, checked by the loader.' },
} satisfies Record<keyof Required<ReactRouterModuleOptions>, Case>;
const publicFiles = {
  cacheControl: { kind: 'text', accept: ['function', ...optional], control: 'no-cache' },
} satisfies Record<keyof Required<ReactRouterPublicFilesOptions>, Case>;
const policyCases = {
  middleware: { kind: 'functionList', refuse: ['empty list'], control: [() => Promise.resolve()] },
  on: { kind: 'oneOf', accept: optional, control: 'action' },
  intent: {
    kind: 'textList',
    accept: [
      'numeric text',
      'true text',
      'false text',
      'marked text',
      'path with control character',
      ...optional,
    ],
    refuse: ['empty list'],
    control: 'save',
  },
} satisfies Record<keyof Required<PagePolicy>, Case>;

const assetHandler = {
  assetsDir: { kind: 'text', control: '/build/client/assets' },
  fs: { skip: 'Injected filesystem.' },
  assetUrlPrefix: { kind: 'path', accept: optional, control: '/files' },
  dotfiles: common.dotfiles,
  logger: { skip: 'Injected logger.' },
} satisfies Record<keyof Required<Parameters<typeof createStaticAssetHandler>[0]>, Case>;
const publicHandler = {
  assetsDir: assetHandler.assetsDir,
  fs: assetHandler.fs,
  logger: assetHandler.logger,
  dotfiles: common.dotfiles,
  ...publicFiles,
} satisfies Record<keyof Required<Parameters<typeof createPublicFileHandler>[0]>, Case>;
const vite = {
  packages: { kind: 'textList', control: [] },
  resolve: { kind: 'func', control: (name: string) => name },
} satisfies Record<keyof Required<Parameters<typeof viteDevExternals>[0]>, Case>;

const createLoadContext = createFakeLoadContextFactory();

describe('React Router options object', () => {
  it.each(refusedValues('object'))('requires an object ($label)', ({ make }) => {
    const value = make() as never;
    void Promise.resolve(value).catch(() => {});
    expect(() => ReactRouterPlugin(value)).toThrow(/must be/);
    expect(() => createStaticAssetHandler(value)).toThrow(/must be/);
    expect(() => createPublicFileHandler(value)).toThrow(/must be/);
    expect(() => viteDevExternals(value)).toThrow(/must be/);
  });
});

describe('React Router option values', () => {
  describe('path build', () =>
    checkOptions(path, (key, value) =>
      ReactRouterPlugin({
        serverBuildPath: '/build/server.js',
        [key]: value,
      }),
    ));
  describe('module build', () =>
    checkOptions(module, (key, value) =>
      ReactRouterPlugin({
        serverBuild: {},
        [key]: value,
      }),
    ));
  describe('public files', () =>
    checkOptions(publicFiles, (key, value) =>
      ReactRouterPlugin({
        serverBuild: {},
        publicFiles: { [key]: value },
      }),
    ));
  describe('page policy', () =>
    checkOptions(policyCases, (key, value) =>
      ReactRouterPlugin({
        serverBuild: {},
        pagePolicies: { root: { middleware: [() => Promise.resolve()], [key]: value } },
      }),
    ));
  describe('asset handler', () =>
    checkOptions(assetHandler, (key, value) =>
      createStaticAssetHandler({
        fs: {} as IFileSystem,
        assetsDir: '/build/client/assets',
        assetUrlPrefix: '/files',
        [key]: value,
      }),
    ));
  describe('public file handler', () =>
    checkOptions(publicHandler, (key, value) =>
      createPublicFileHandler({
        fs: {} as IFileSystem,
        assetsDir: '/build/client',
        [key]: value,
      }),
    ));
  describe('Vite externals', () =>
    checkOptions(vite, (key, value) =>
      viteDevExternals({
        packages: [],
        resolve: (name) => name,
        [key]: value,
      }),
    ));
  describe('SSR service', () =>
    checkOptions(
      {
        handler: { ...fn, accept: [] },
        createLoadContext: { ...fn, accept: [] },
        populateLoadContext: fn,
      },
      (key, value) => {
        const values = {
          handler: () => Promise.resolve(new Response('page')),
          createLoadContext,
          populateLoadContext: undefined,
          [key]: value,
        };
        return new SsrService(values.handler, values.createLoadContext, values.populateLoadContext);
      },
    ));
});

/** Reads a rendered page, whose body is a stream. */
async function page(app: IKernelApplication, url: string): Promise<string> {
  const response = await app.fetch(new Request(`http://localhost${url}`));
  expect(response.status).toBe(200);
  return response.text();
}

it('awaits populateLoadContext before rendering the page', async () => {
  let ready = false;
  const handler = vi.fn(() => Promise.resolve(new Response(ready ? 'ready' : 'pending')));
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      ReactRouterPlugin({
        serverBuild: {},
        loadRequestHandler: () => Promise.resolve({ handler, createLoadContext }),
        publicFiles: false,
        populateLoadContext: async () => {
          await Promise.resolve();
          ready = true;
        },
      }),
    ],
  });
  await app.start();
  try {
    expect(await page(app, '/')).toBe('ready');
    expect(handler).toHaveBeenCalledTimes(1);
  } finally {
    await app.stop();
  }
});

it('serves normalized asset prefixes and only renders the page for unreachable files', async () => {
  const file = new TextEncoder().encode('asset');
  let failure: Error | undefined;
  const stat = vi.fn((path: string) => {
    if (failure !== undefined) return Promise.reject(failure);
    return path === '/build/client/assets/app.js'
      ? Promise.resolve({ isFile: true, isDirectory: false, size: file.length })
      : Promise.reject(Object.assign(new Error('missing'), { code: 'ENOENT' }));
  });
  const fs = { stat, readFile: () => Promise.resolve(file) } as unknown as IFileSystem;
  const handler = vi.fn(() => Promise.resolve(new Response('page')));
  const runtime = createRuntimeServices({ platform: 'node' });
  const app = createApplication({
    plugins: [
      RuntimePlugin({ platform: 'node', adapters: { node: () => ({ ...runtime, fs }) } }),
      ReactRouterPlugin({
        serverBuild: {},
        assetsDir: '/build/client/assets',
        assetUrlPrefix: '/files',
        loadRequestHandler: () => Promise.resolve({ handler, createLoadContext }),
      }),
    ],
  });
  await app.start();
  try {
    expect((await app.inject({ method: 'GET', url: '/files/app.js' })).body).toBe('asset');
    stat.mockClear();
    expect(await page(app, '/')).toBe('page');
    expect((await app.inject({ method: 'GET', url: '/files/' })).statusCode).toBe(404);
    expect(stat).not.toHaveBeenCalled();
    handler.mockClear();
    for (const method of ['GET', 'HEAD'] as const) {
      expect((await app.inject({ method, url: '/blocked%00path' })).statusCode).toBe(404);
    }
    expect(stat).not.toHaveBeenCalled();
    failure = new Error('private filesystem detail');
    for (const method of ['GET', 'HEAD'] as const) {
      for (const url of ['/files/app.js', '/robots.txt']) {
        const result = await app.inject({ method, url });
        expect(result.statusCode).toBe(500);
        expect(result.body ?? '').not.toContain(failure.message);
      }
    }
    expect(handler).not.toHaveBeenCalled();
    failure = undefined;
    expect(await page(app, '/missing-page')).toBe('page');
    expect(handler).toHaveBeenCalledTimes(1);
  } finally {
    await app.stop();
  }
});

it('calls the SSR loader and context hook on the supplied options', async () => {
  let ready = false;
  class Options {
    readonly serverBuild = {};
    readonly publicFiles = false;
    readonly #value = 'page';
    loadRequestHandler() {
      const value = this.#value;
      return Promise.resolve({
        handler: () => Promise.resolve(new Response(ready ? value : 'pending')),
        createLoadContext,
      });
    }
    async populateLoadContext(): Promise<void> {
      await Promise.resolve();
      ready = this.#value === 'page';
    }
  }
  const app = createApplication({ plugins: [RuntimePlugin(), ReactRouterPlugin(new Options())] });
  await app.start();
  try {
    expect(await page(app, '/')).toBe('page');
  } finally {
    await app.stop();
  }
});

it('calls the Vite resolver on the supplied options', () => {
  class Options {
    readonly packages = ['example'];
    readonly #root = 'file:///packages/';
    resolve(name: string): string {
      return this.#root + name;
    }
  }
  const plugin = viteDevExternals(new Options());
  expect(plugin.resolveId.call({ environment: { name: 'ssr' } }, 'example')).toEqual({
    external: true,
    id: 'file:///packages/example',
  });
});
