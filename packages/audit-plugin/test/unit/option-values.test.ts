import { describe, expect, it, vi } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { CAPABILITIES, httpStatusHintOf, SecretNotFoundError } from '@setu-ts/common';
import type { IFileSystem, ILogger, IPlugin } from '@setu-ts/common';
import { refusedValues } from '../../../common/test/fixtures/odd-values.ts';
import {
  AuditPlugin,
  AuditService,
  DatabaseAuditStorage,
  FileAuditStorage,
  LogAuditStorage,
  verifyAuditEntries,
} from '../../src/index.ts';
import type {
  AuditIntegrityOptions,
  AuditPluginIntegrityOptions,
  AuditPluginOptions,
  AuditRecordOptions,
  AuditSecretKey,
  AuditStorageOptions,
  StoredAuditEntry,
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
const record = { kind: 'record', accept: ['undefined'], control: {} } as const;
const object = { kind: 'object', accept: ['undefined'], control: {} } as const;
const client = { skip: 'Injected database client.' };
const logger = { skip: 'Injected logger instance.' };
const literal = 'one-test-key-long-enough-to-sign-audit-entries';
const keys = { primary: literal };
const integrity = { current: 'primary', keys };

cases<AuditPluginOptions>(
  'Audit options',
  {
    storage: { ...word, accept: ['undefined', 'function'], control: 'memory' },
    options: object,
    redaction: { ...object, accept: ['undefined'], control: { fields: {} } },
    integrity: { ...object, control: integrity },
    record: object,
    requestId: boolean,
  },
  (key, value) => AuditPlugin({ [key]: value }),
);

cases<AuditStorageOptions>(
  'Audit storage options',
  {
    logger,
    level: { ...word, control: 'warn' },
    client,
    table: text,
    path: text,
  },
  (key, value) => AuditPlugin({ options: { [key]: value } }),
);

cases<NonNullable<ConstructorParameters<typeof LogAuditStorage>[0]>>(
  'Log storage options',
  {
    logger,
    level: { ...word, control: 'warn' },
  },
  (key, value) => new LogAuditStorage({ [key]: value }),
);

const dbClient = { insert: vi.fn(), select: vi.fn() };
cases<ConstructorParameters<typeof DatabaseAuditStorage>[0]>(
  'Database storage options',
  {
    client,
    table: text,
  },
  (key, value) => new DatabaseAuditStorage({ client: dbClient, [key]: value }),
);

cases<ConstructorParameters<typeof FileAuditStorage>[0]>(
  'File storage options',
  {
    fs: { skip: 'Injected runtime filesystem.' },
    path: text,
  },
  (key, value) => new FileAuditStorage({ fs: fakeFileSystem(), [key]: value }),
);

const integrityCases = {
  keys: { ...record, accept: [], control: keys },
  current: { ...text, accept: [], control: 'primary' },
} satisfies Record<keyof Required<AuditIntegrityOptions>, Case>;
cases<AuditIntegrityOptions>(
  'AuditService integrity options',
  integrityCases,
  (key, value) =>
    new AuditService({} as never, {} as never, undefined, { ...integrity, [key]: value }),
);
cases<AuditPluginIntegrityOptions>('AuditPlugin integrity options', integrityCases, (key, value) =>
  AuditPlugin({ integrity: { ...integrity, [key]: value } }),
);
cases<AuditSecretKey>(
  'Named key options',
  {
    secretName: { ...text, accept: [], control: 'AUDIT_KEY' },
  },
  (key, value) =>
    AuditPlugin({
      integrity: {
        current: 'primary',
        keys: { primary: { [key]: value } as unknown as AuditSecretKey },
      },
    }),
);

cases<AuditRecordOptions>(
  'Automatic recording options',
  {
    authentication: { kind: 'boolean', accept: ['undefined'], control: true },
    dataChanges: { ...object, control: { entities: ['users'] } },
  },
  (key, value) => AuditPlugin({ record: { [key]: value } }),
);
cases<NonNullable<AuditRecordOptions['dataChanges']>>(
  'Data-change recording options',
  {
    entities: { kind: 'textList', accept: [], control: ['users'] },
    before: boolean,
    connection: text,
    attribute: { kind: 'func', accept: ['undefined'], control: () => ({}) },
  },
  (key, value) => AuditPlugin({ record: { dataChanges: { entities: ['users'], [key]: value } } }),
);

const missingFile = Object.assign(new Error('missing'), { code: 'ENOENT' });
const entry = {
  id: 'first',
  timestamp: 1,
  action: 'read',
  resource: 'records',
  result: 'success',
} satisfies StoredAuditEntry;

function fakeFileSystem() {
  const files = new Map<string, Uint8Array>();
  return {
    files,
    readFile: vi.fn((path: string) => {
      const contents = files.get(path);
      return contents === undefined ? Promise.reject(missingFile) : Promise.resolve(contents);
    }),
    writeFile: vi.fn((path: string, data: Uint8Array) => {
      files.set(path, data);
      return Promise.resolve();
    }),
    rm: vi.fn((path: string) => {
      files.delete(path);
      return Promise.resolve();
    }),
    mkdir: vi.fn(() => Promise.resolve()),
    readdir: vi.fn(() => Promise.resolve([])),
    stat: vi.fn(() => Promise.resolve({ isDirectory: true, isFile: false, size: 0 })),
  } satisfies IFileSystem & { files: Map<string, Uint8Array> };
}

it('reads a missing audit file as empty and starts it again when it disappears', async () => {
  const fs = fakeFileSystem();
  const writer = new FileAuditStorage({ fs });
  const reader = new FileAuditStorage({ fs });
  await expect(reader.query()).resolves.toEqual([]);
  await writer.append(entry);
  expect(await reader.query()).toEqual([entry]);
  fs.files.delete('./audit.log');
  await expect(reader.query()).resolves.toEqual([]);
  await writer.append(entry);
  expect(await reader.query()).toEqual([entry]);
});

it('rejects every other file read failure before opening a write', async () => {
  const fs = fakeFileSystem();
  const storage = new FileAuditStorage({ fs, path: 'logs/audit' });
  const error = Object.assign(new Error('denied'), { code: 'EACCES' });
  fs.readFile.mockRejectedValue(error);
  await expect(storage.query()).rejects.toBe(error);
  await expect(storage.append(entry)).rejects.toBe(error);
  expect(fs.mkdir).not.toHaveBeenCalled();
  expect(fs.writeFile).not.toHaveBeenCalled();
  fs.readFile.mockReset();
  fs.readFile.mockRejectedValue(missingFile);
  await expect(storage.append(entry)).resolves.toBeUndefined();
});

function nativeFileSystem() {
  const fs = fakeFileSystem();
  const appendFile = vi.fn((path: string, data: Uint8Array) => {
    const previous = fs.files.get(path) ?? new Uint8Array();
    const next = new Uint8Array(previous.length + data.length);
    next.set(previous);
    next.set(data, previous.length);
    fs.files.set(path, next);
    return Promise.resolve();
  });
  return { ...fs, appendFile };
}

const decoder = new TextDecoder();
const encoder = new TextEncoder();
const trail = './audit.log';

it('starts a new JSONL line after a cut-off line and appends each entry in order', async () => {
  const fs = nativeFileSystem();
  fs.files.set(trail, encoder.encode('{"cut":'));
  const first = new FileAuditStorage({ fs });
  const second = new FileAuditStorage({ fs });
  await Promise.all([
    first.append(entry),
    second.append({ ...entry, id: 'second' }),
    first.append({ ...entry, id: 'third' }),
  ]);
  expect(fs.appendFile).toHaveBeenCalledTimes(3);
  expect(decoder.decode(fs.appendFile.mock.calls[0]?.[1])).toBe(
    '\n' + JSON.stringify(entry) + '\n',
  );
  expect(decoder.decode(fs.appendFile.mock.calls[1]?.[1]).startsWith('{')).toBe(true);
  expect(fs.writeFile).not.toHaveBeenCalled();
  expect((await first.query()).map(({ id }) => id)).toEqual(['', 'first', 'second', 'third']);
});

it('checks the file end again after an append fails and keeps the next entry readable', async () => {
  const fs = nativeFileSystem();
  const storage = new FileAuditStorage({ fs });
  await storage.append(entry);
  const error = new Error('append failed after writing some bytes');
  fs.appendFile.mockImplementationOnce(async (path) => {
    await fs.writeFile(path, encoder.encode(JSON.stringify(entry) + '\n{"cut":'));
    throw error;
  });
  await expect(storage.append({ ...entry, id: 'failed' })).rejects.toBe(error);
  await storage.append({ ...entry, id: 'recovered' });
  expect(decoder.decode(fs.appendFile.mock.calls[2]?.[1]).startsWith('\n')).toBe(true);
  expect((await storage.query()).map(({ id }) => id)).toEqual(['first', '', 'recovered']);
});

it('starts a new line after an append that failed in another store of the same file', async () => {
  const fs = nativeFileSystem();
  const first = new FileAuditStorage({ fs });
  const second = new FileAuditStorage({ fs });
  await first.append(entry);
  await second.append({ ...entry, id: 'second' });
  fs.appendFile.mockImplementationOnce(async (path) => {
    const before = decoder.decode(fs.files.get(path));
    await fs.writeFile(path, encoder.encode(before + '{"cut":'));
    throw new Error('append failed after writing some bytes');
  });
  await expect(first.append({ ...entry, id: 'failed' })).rejects.toThrow('append failed');
  await second.append({ ...entry, id: 'recovered' });
  expect((await second.query()).map(({ id }) => id)).toEqual(['first', 'second', '', 'recovered']);
});

it('adds a separator when the file end is unreadable and rejects unreadable queries', async () => {
  const fs = nativeFileSystem();
  const storage = new FileAuditStorage({ fs });
  const error = Object.assign(new Error('read denied'), { code: 'EACCES' });
  fs.readFile.mockRejectedValueOnce(error);
  await storage.append(entry);
  expect(decoder.decode(fs.appendFile.mock.calls[0]?.[1]).startsWith('\n')).toBe(true);
  fs.readFile.mockRejectedValueOnce(error);
  await expect(storage.query()).rejects.toBe(error);
  expect(await storage.query()).toEqual([entry]);
});

it('recreates a rotated file on the next native append and queries missing files as empty', async () => {
  const fs = nativeFileSystem();
  const storage = new FileAuditStorage({ fs });
  await storage.append(entry);
  expect(decoder.decode(fs.appendFile.mock.calls[0]?.[1]).startsWith('{')).toBe(true);
  fs.files.delete(trail);
  await expect(storage.query()).resolves.toEqual([]);
  const next = { ...entry, id: 'rotated' };
  await storage.append(next);
  expect(await storage.query()).toEqual([next]);
  expect(fs.writeFile).not.toHaveBeenCalled();
});

it('recreates a rotated file without a native append too', async () => {
  const native = nativeFileSystem();
  const { appendFile: _appendFile, ...fs } = native;
  const storage = new FileAuditStorage({ fs });
  await storage.append(entry);
  native.files.delete(trail);
  await expect(storage.query()).resolves.toEqual([]);
  const next = { ...entry, id: 'rotated' };
  await storage.append(next);
  expect(await storage.query()).toEqual([next]);
});

it('rejects invalid query limits and timestamps before selecting rows', async () => {
  const select = vi.fn(() => Promise.resolve([]));
  const storage = new DatabaseAuditStorage({ client: { insert: vi.fn(), select } });
  for (const query of [
    { limit: 0 },
    { limit: 1.5 },
    { limit: '1' },
    { from: NaN },
    { to: Infinity },
    { to: new Date() },
    { from: null },
  ]) {
    const refused = await storage.query(query as never).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(TypeError);
    expect((refused as Error).message).toMatch(/query.*from and to.*limit/);
    expect(httpStatusHintOf(refused)?.status).toBe(400);
  }
  expect(select).not.toHaveBeenCalled();
  await expect(storage.query({ from: 0, to: 1, limit: 1 })).resolves.toEqual([]);
  await expect(storage.query({ to: Number.MAX_SAFE_INTEGER })).resolves.toEqual([]);
  expect(select).toHaveBeenCalledTimes(2);
});

function application(
  options: AuditPluginOptions,
  level?: ILogger['level'],
  get?: () => Promise<string>,
  fs?: IFileSystem,
) {
  const warn = vi.fn();
  const info = vi.fn();
  const reported = vi.fn();
  const logger = { level, warn, info, child: () => logger };
  const sources: IPlugin = {
    name: 'audit-test-sources',
    version: '0.0.0',
    provides: [
      CAPABILITIES.LOGGER,
      CAPABILITIES.CONFIG,
      ...(get === undefined ? [] : [CAPABILITIES.SECRETS]),
    ],
    register(ctx) {
      if (fs !== undefined) Object.defineProperty(ctx.runtime, 'fs', { value: fs });
      Object.defineProperty(ctx.runtime, 'reportError', { value: reported });
      ctx.services.register(CAPABILITIES.LOGGER, logger as never);
      ctx.services.register(CAPABILITIES.CONFIG, { get: () => literal } as never);
      if (get !== undefined) ctx.services.register(CAPABILITIES.SECRETS, { get } as never);
    },
  };
  const app = createApplication({ plugins: [RuntimePlugin(), sources, AuditPlugin(options)] });
  return { app, warn, info, reported };
}

it.each(['warn', 'info', undefined] as const)(
  'does not lose entries to a registered logger at level %s',
  async (level) => {
    const { app, warn, info } = application({ storage: 'log' }, level);
    try {
      await app.start();
      await app.services.get(CAPABILITIES.AUDIT).log(entry);
      const written = (level === 'warn' ? warn : info).mock.calls.filter(([m]) => m === 'audit');
      expect(written).toHaveLength(1);
    } finally {
      await app.stop();
    }
  },
);

it.each(['warn', 'error'] as const)(
  'a start warning reaches the operator with the logger at %s',
  async (level) => {
    const { app, warn, reported } = application({ storage: 'file' }, level, undefined, {
      ...fakeFileSystem(),
    });
    try {
      await app.start();
      const about = (messages: unknown[]) =>
        messages.filter((message) => String(message).includes('fs.appendFile'));
      expect(about(warn.mock.calls.flat())).toHaveLength(level === 'warn' ? 1 : 0);
      const records = reported.mock.calls.map(([record]) => record as { msg?: unknown });
      expect(about(records.map(({ msg }) => msg))).toHaveLength(level === 'warn' ? 0 : 1);
    } finally {
      await app.stop();
    }
  },
);

it('warns once and rewrites when the filesystem has no appendFile', async () => {
  const fs = fakeFileSystem();
  const { app, warn } = application({ storage: 'file' }, 'info', undefined, fs);
  try {
    await app.start();
    await app.services.get(CAPABILITIES.AUDIT).log(entry);
    expect(fs.writeFile).toHaveBeenCalledWith('./audit.log', expect.any(Uint8Array));
    const messages = warn.mock.calls
      .flat()
      .filter(
        (message: unknown) => typeof message === 'string' && message.includes('fs.appendFile'),
      );
    expect(messages).toHaveLength(1);
  } finally {
    await app.stop();
  }
});

const named: AuditPluginOptions = {
  storage: 'log',
  integrity: { current: 'primary', keys: { primary: { secretName: 'AUDIT_KEY' } } },
};

it('warns once and signs with configuration when the named audit secret is missing', async () => {
  const { app, warn, info } = application(named, 'info', () =>
    Promise.reject(new SecretNotFoundError('AUDIT_KEY')),
  );
  try {
    await app.start();
    await app.services.get(CAPABILITIES.AUDIT).log(entry);
    expect(info).toHaveBeenCalledWith(
      'audit',
      expect.objectContaining({ integrity: expect.objectContaining({ keyId: 'primary' }) }),
    );
    const messages = warn.mock.calls
      .flat()
      .filter((message: unknown) => typeof message === 'string' && message.includes('AUDIT_KEY'));
    expect(messages).toEqual([expect.stringMatching(/AUDIT_KEY.*configuration/)]);
    expect(messages[0]).not.toContain(literal);
    const signed = info.mock.calls.find(
      ([message]) => message === 'audit',
    )?.[1] as StoredAuditEntry;
    await expect(verifyAuditEntries([signed], { primary: literal })).resolves.toMatchObject({
      valid: true,
    });
  } finally {
    await app.stop();
  }
});

it('names only the class of a managed store failure when auditing cannot start', async () => {
  const failure = new RangeError('access denied');
  const { app, warn } = application(named, 'info', () => Promise.reject(failure));
  try {
    const error = await app.start().catch((refused: unknown) => refused);
    expect(error).toMatchObject({
      message: expect.stringMatching(
        /store did not answer.*AUDIT_KEY' \(RangeError\)\. .*secret.*env/,
      ),
    });
    expect(error).not.toHaveProperty('cause');
    expect(app.services.has(CAPABILITIES.AUDIT)).toBe(false);
    expect(warn.mock.calls.flat()).not.toContainEqual(expect.stringMatching(/Using configuration/));
  } finally {
    await app.stop();
  }
});

it.each(['', null, 42])('stops the start when the store gives %j for the key', async (value) => {
  const { app } = application(named, 'info', () => Promise.resolve(value as string));
  try {
    await expect(app.start()).rejects.toThrow("gave no text for audit secret 'AUDIT_KEY'");
  } finally {
    await app.stop();
  }
});

it('calls the redaction rules on the options objects that own them', async () => {
  const field = {
    classification: 'one',
    redactor() {
      expect(this).toBe(field);
      return 'field';
    },
  };
  const redactors = {
    two() {
      expect(this).toBe(redactors);
      return 'class';
    },
  };
  const policy = {
    fields: { first: field, second: 'two', third: 'three' },
    redactors,
    defaultRedactor() {
      expect(this).toBe(policy);
      return 'fallback';
    },
  };
  const { app, info } = application({ storage: 'log', redaction: policy }, 'info');
  try {
    await app.start();
    await app.services.get(CAPABILITIES.AUDIT).log({
      action: 'read',
      resource: 'record',
      result: 'success',
      metadata: { first: 1, second: 2, third: 3 },
    });
    expect(info).toHaveBeenCalledWith(
      'audit',
      expect.objectContaining({
        metadata: { first: 'field', second: 'class', third: 'fallback' },
      }),
    );
  } finally {
    await app.stop();
  }
});
