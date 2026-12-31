/**
 * What every provider answers when it is called directly with a key it cannot
 * store, and what each makes of a backend answer that leaves fields out.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import {
  httpStatusHintOf,
  type IFileSystem,
  StorageObjectNotFoundError,
  StorageOperationUnsupportedError,
} from '@setu-ts/common';
import type { IAzureBlobClient, IGcsClient } from '../../src/index.ts';
import type { StorageProvider } from '../../src/interfaces/index.ts';
import { AzureBlobProvider } from '../../src/providers/azure-provider.ts';
import { GcsProvider } from '../../src/providers/gcs-provider.ts';
import { LocalStorageProvider } from '../../src/providers/local-provider.ts';
import { MemoryProvider } from '../../src/providers/memory-provider.ts';
import { StorageService } from '../../src/services/storage-service.ts';

const now = (): number => 1_000;
const bytes = new Uint8Array([1, 2, 3]);

const localFiles = (over: Partial<IFileSystem> = {}): LocalStorageProvider =>
  new LocalStorageProvider(
    {
      stat: () => Promise.resolve({ isFile: true, isDirectory: false, size: 3 }),
      readFile: () => Promise.resolve(bytes),
      writeFile: () => Promise.resolve(),
      rm: () => Promise.resolve(),
      mkdir: () => Promise.resolve(),
      rename: () => Promise.resolve(),
      readdir: () => Promise.resolve([]),
      ...over,
    } as unknown as IFileSystem,
    { rootDir: '/root' },
  );

const gcs = (file: object, bucket: object = {}): GcsProvider =>
  new GcsProvider(
    {
      bucket: 'b',
      client: { bucket: () => ({ file: () => file, ...bucket }) } as unknown as IGcsClient,
    },
    now,
  );

const azure = (blob: object, container: object = {}): AzureBlobProvider =>
  new AzureBlobProvider(
    {
      containerName: 'c',
      client: {
        getContainerClient: () => ({ getBlockBlobClient: () => blob, ...container }),
      } as unknown as IAzureBlobClient,
    },
    now,
  );

const REFUSED_KEY_CALLS: ReadonlyArray<
  readonly [string, (provider: StorageProvider, key: string) => Promise<unknown>]
> = [
  ['stat', (provider, key) => provider.stat!(key)],
  ['getRange', (provider, key) => provider.getRange!(key, { start: 0 })],
  ['copy from', (provider, key) => provider.copy!(key, 'to')],
  ['copy to', (provider, key) => provider.copy!('from', key)],
  ['move from', (provider, key) => provider.move!(key, 'to')],
  ['move to', (provider, key) => provider.move!('from', key)],
];

describe.each([
  ['local', 'a/../b', () => localFiles()],
  ['local', 'a//b', () => localFiles()],
  ['gcs', 'a/../b', () => gcs({ copy: () => Promise.resolve() })],
  ['azure', 'a/../b', () => azure({ url: 'https://x' })],
] as const)('%s given the key %s', (_name, key, build) => {
  it.each(REFUSED_KEY_CALLS)('%s is refused with a 400', async (_call, run) => {
    const provider = build();
    await provider.connect();
    const error = await run(provider, key).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(httpStatusHintOf(error)?.status).toBe(400);
  });
});

describe.each([
  ['gcs', 'a/../b', () => gcs({})],
  ['azure', 'a/../b', () => azure({})],
] as const)('%s signing the key %s', (_name, key, build) => {
  it('is refused with a 400', async () => {
    const provider = build();
    await provider.connect();
    const error = await provider.getSignedUrl(key, { expiresIn: 60 }).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(httpStatusHintOf(error)?.status).toBe(400);
  });
});

describe('a cursor the provider did not make', () => {
  const encode = (key: string): string => btoa(key).replace(/=+$/, '');

  it.each([
    ['another provider', 'other:YQ'],
    ['nothing after the mark', ':'],
    ['characters outside the alphabet', ':a b'],
    ['a length no encoding has', ':a'],
  ])('is refused with a 400 by memory and local: %s', async (_label, tail) => {
    for (const [name, provider] of [
      ['memory', new MemoryProvider()],
      ['local', localFiles()],
    ] as const) {
      await provider.connect();
      const cursor = tail.startsWith(':') ? `${name}${tail}` : tail;
      const error = await provider.list({ cursor }).then(
        () => undefined,
        (caught: unknown) => caught,
      );
      expect(httpStatusHintOf(error)?.status, name).toBe(400);
      expect(await provider.list({ cursor: `${name}:${encode('a')}` })).toEqual({ objects: [] });
    }
  });
});

describe('memory objects stored without a content type', () => {
  it('keep none through stat, copy and move', async () => {
    const provider = new MemoryProvider();
    await provider.connect();
    await provider.put('a', bytes);
    expect(await provider.copy('a', 'b')).toBe(true);
    expect(await provider.move('b', 'c')).toBe(true);
    for (const key of ['a', 'c']) {
      expect(await provider.stat(key)).not.toHaveProperty('contentType');
    }
    for (const call of [provider.copy('a', 'a'), provider.move('a', 'a')]) {
      expect(await call).toBe(true);
    }
    for (const call of [provider.copy('x', 'x'), provider.move('x', 'x')]) {
      expect(await call).toBe(false);
    }
  });
});

describe('local answers of the file system', () => {
  const missing = (): Promise<never> =>
    Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
  const unreadable = (): Promise<never> =>
    Promise.reject(Object.assign(new Error('EACCES'), { code: 'EACCES' }));
  const calls = [
    ['stat', (provider: LocalStorageProvider) => provider.stat('a'), null],
    ['getRange', (provider: LocalStorageProvider) => provider.getRange('a', { start: 0 }), null],
    ['copy', (provider: LocalStorageProvider) => provider.copy('a', 'b'), false],
    ['move', (provider: LocalStorageProvider) => provider.move('a', 'b'), false],
  ] as const;

  it.each(calls)('%s tells an absent file and a folder from a fault', async (_n, run, absent) => {
    for (const stat of [
      missing,
      () => Promise.resolve({ isFile: false, isDirectory: true, size: 0 }),
    ]) {
      const provider = localFiles({ stat } as unknown as Partial<IFileSystem>);
      await provider.connect();
      expect(await run(provider)).toBe(absent);
    }
    const provider = localFiles({ stat: unreadable });
    await provider.connect();
    await expect(run(provider)).rejects.toThrow('EACCES');
  });

  it('leaves out a time the file system does not give', async () => {
    const provider = localFiles();
    await provider.connect();
    expect(await provider.stat('a.txt')).not.toHaveProperty('lastModified');
  });

  it('refuses a prefix that starts with a slash', async () => {
    const provider = localFiles();
    await provider.connect();
    const error = await provider.list({ prefix: '/a' }).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(httpStatusHintOf(error)?.status).toBe(400);
  });
});

describe('a cloud answer that leaves fields out', () => {
  it.each([
    ['no fields', {}, { size: 0, metadata: {} }],
    [
      'values of the wrong kind',
      { size: 'many', updated: 'never', contentType: 7, metadata: { A: 'x', b: 1 } },
      { size: 0, metadata: { a: 'x' } },
    ],
    [
      'every field',
      { size: '3', updated: '2026-01-02T03:04:05.000Z', contentType: 'a/b' },
      {
        size: 3,
        lastModified: new Date('2026-01-02T03:04:05.000Z'),
        contentType: 'a/b',
        metadata: {},
      },
    ],
  ])('gcs stat: %s', async (_label, resource, expected) => {
    const provider = gcs({ getMetadata: () => Promise.resolve([resource]) });
    await provider.connect();
    expect(await provider.stat('k')).toEqual({ key: 'k', ...expected });
  });

  it('gcs list: an entry without a resource', async () => {
    const provider = gcs(
      {},
      {
        getFiles: () =>
          Promise.resolve([[{ name: 'a' }, { name: 'b', metadata: { size: 2 } }], null]),
      },
    );
    await provider.connect();
    expect(await provider.list()).toEqual({
      objects: [
        { key: 'a', size: 0 },
        { key: 'b', size: 2 },
      ],
    });
  });

  it('azure stat: no fields', async () => {
    const provider = azure({ getProperties: () => Promise.resolve({}) });
    await provider.connect();
    expect(await provider.stat('k')).toEqual({ key: 'k', size: 0, metadata: {} });
  });

  it.each([
    ['no page at all', [], []],
    ['a page without a segment', [{}], []],
    [
      'an entry without properties',
      [{ segment: { blobItems: [{ name: 'a' }] } }],
      [{ key: 'a', size: 0 }],
    ],
  ])('azure list: %s', async (_label, pages, objects) => {
    const provider = azure(
      {},
      {
        listBlobsFlat: () => ({
          byPage: async function* () {
            yield* pages;
            await Promise.resolve();
          },
        }),
      },
    );
    await provider.connect();
    expect(await provider.list()).toEqual({ objects });
  });

  it.each(['copy', 'move'] as const)('azure %s: a copy that did not succeed', async (method) => {
    let deleted = 0;
    const provider = azure({
      url: 'https://x',
      delete: () => {
        deleted += 1;
        return Promise.resolve();
      },
      beginCopyFromURL: () => Promise.resolve({ pollUntilDone: () => Promise.resolve({}) }),
    });
    await provider.connect();
    await expect(provider[method]('a', 'b')).rejects.toThrow(/azure/);
    expect(deleted).toBe(0);
  });
});

describe('the service over a provider without the optional calls', () => {
  const bare = (over: Partial<StorageProvider> = {}): StorageService =>
    new StorageService({
      connect: () => Promise.resolve(),
      disconnect: () => Promise.resolve(),
      isReady: () => true,
      put: () => Promise.resolve(),
      get: () => Promise.resolve(null),
      delete: () => Promise.resolve(false),
      exists: () => Promise.resolve(false),
      getSignedUrl: () => Promise.resolve(''),
      ...over,
    } as unknown as StorageProvider);

  it.each([
    ['stat', (service: StorageService) => service.stat('a')],
    ['list', (service: StorageService) => service.list()],
    ['getRange', (service: StorageService) => service.getRange('a', { start: 0 })],
    ['copy', (service: StorageService) => service.copy('a', 'b')],
    ['move', (service: StorageService) => service.move('a', 'b')],
  ] as const)('%s is refused by name', async (_name, run) => {
    await expect(run(bare())).rejects.toBeInstanceOf(StorageOperationUnsupportedError);
  });

  it('copying or moving an absent object onto itself is a 404', async () => {
    const service = bare({ copy: () => Promise.resolve(true) });
    await expect(service.copy('a', 'a')).rejects.toBeInstanceOf(StorageObjectNotFoundError);
    await expect(service.move('a', 'a')).rejects.toBeInstanceOf(StorageObjectNotFoundError);
  });

  it('details without metadata, time or type are passed on without them', async () => {
    const service = bare({
      stat: () => Promise.resolve({ key: 'a', size: 1 } as never),
    });
    expect(await service.stat('a')).toEqual({ key: 'a', size: 1, metadata: {} });
  });
});
