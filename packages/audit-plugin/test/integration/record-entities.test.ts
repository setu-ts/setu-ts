/**
 * What the audit plugin says at start when a trail would keep nothing, and the
 * request an entry belongs to.
 */
import { describe, expect, it } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type { ILogger, IPlugin, IRuntimeServices } from '@setu-ts/common';
import { DatabasePlugin, MemoryAdapter } from '@setu-ts/database-plugin';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import {
  AuditPlugin,
  AuditRecordingUnavailableError,
  verifyAuditEntries,
} from '../../src/index.ts';
import type { AuditPluginOptions, StoredAuditEntry } from '../../src/index.ts';
import { signAuditEntry } from '../../src/integrity/integrity.ts';

/** A database that knows its entities, as the ORM adapters do. */
class KnownEntities extends MemoryAdapter {
  hasEntity(entity: string): boolean {
    return entity === 'orders';
  }
}

function recordingLogger(warnings: string[], entries: unknown[]): IPlugin {
  const logger = {
    info: (message: string, entry: unknown) => message === 'audit' && entries.push(entry),
    warn: (message: string) => warnings.push(message),
    error: () => {},
    debug: () => {},
    child: () => logger,
  } as unknown as ILogger;
  return {
    name: 'recording-logger',
    version: '1.0.0',
    provides: [CAPABILITIES.LOGGER],
    register: (ctx) => ctx.services.register(CAPABILITIES.LOGGER, logger),
  };
}

async function start(
  options: AuditPluginOptions,
  others: IPlugin[] = [],
  runtime = RuntimePlugin(),
) {
  const warnings: string[] = [];
  const entries: StoredAuditEntry[] = [];
  const app = createApplication({
    plugins: [runtime, recordingLogger(warnings, entries), ...others, AuditPlugin(options)],
  });
  app.router.get('/', async (ctx) => {
    await ctx.services.get(CAPABILITIES.AUDIT).log({
      action: 'read',
      resource: 'page',
      result: 'success',
      ...(ctx.request.headers.get('x-own') === null ? {} : { metadata: { requestId: 'mine' } }),
    });
    return ctx.response.text('ok');
  });
  await app.start();
  return { app, warnings, entries };
}

describe('the names in record.dataChanges.entities', () => {
  const known = () => DatabasePlugin({ type: 'custom', adapter: new KnownEntities() });
  const recording = (...entities: string[]): AuditPluginOptions => ({
    storage: 'database',
    options: { client: { insert: () => Promise.resolve(), select: () => Promise.resolve([]) } },
    record: { dataChanges: { entities } },
  });

  it('refuse the start when the database knows its entities and has no such one', async () => {
    const refused = start(recording('orders', 'ordres'), [known()]);
    await expect(refused).rejects.toBeInstanceOf(AuditRecordingUnavailableError);
    await expect(refused).rejects.toThrow("'ordres'");
  });

  it('start without a warning when the database has each of them', async () => {
    const { app, warnings } = await start(recording('orders'), [known()]);
    await app.stop();
    expect(warnings).toEqual([]);
  });

  it('warn once with the names when the database has no list of its entities', async () => {
    const { app, warnings } = await start(recording('orders', 'ordres'), [
      DatabasePlugin({ type: 'memory' }),
    ]);
    await app.stop();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("'orders', 'ordres'");
  });
});

describe('a trail without a chosen storage', () => {
  it('warns at start, and not when memory was chosen on purpose', async () => {
    for (const [options, count] of [
      [{}, 1],
      [{ storage: 'memory' }, 0],
    ] as const) {
      const { app, warnings } = await start(options);
      await app.stop();
      expect(warnings).toHaveLength(count);
    }
  });
});

describe('the request of an entry', () => {
  it('is stored with its id, unless the entry has one of its own or it is switched off', async () => {
    const { app, entries } = await start({ storage: 'log' });
    const answer = await app.inject({ method: 'GET', url: '/' });
    await app.inject({ method: 'GET', url: '/', headers: { 'x-own': '1' } });
    await app.stop();
    expect(entries.map((entry) => entry.metadata?.requestId)).toEqual([
      answer.headers.get('x-request-id'),
      'mine',
    ]);
    expect(entries[0]!.metadata?.requestId).toEqual(expect.any(String));

    const off = await start({ storage: 'log', requestId: false });
    await off.app.inject({ method: 'GET', url: '/' });
    await off.app.stop();
    expect(off.entries[0]!.metadata).toBeUndefined();
  });

  it('is left out on a runtime that cannot follow a request', async () => {
    const real = RuntimePlugin();
    const plain: IPlugin = {
      ...real,
      register: async (ctx) => {
        await real.register(ctx);
        const { createAsyncContext: _none, ...rest } = ctx.services.get<IRuntimeServices>(
          CAPABILITIES.RUNTIME,
        );
        ctx.services.register(CAPABILITIES.RUNTIME, rest as IRuntimeServices, { override: true });
      },
    };
    const { app, entries } = await start({ storage: 'log' }, [], plain);
    await app.inject({ method: 'GET', url: '/' });
    await app.stop();
    expect(entries).toHaveLength(1);
    expect(entries[0]!.metadata).toBeUndefined();
  });
});

describe('the reserved link to the entry before', () => {
  it('is signed with the entry, so it cannot be added or changed afterwards', async () => {
    const key = 'a-signing-key-that-is-at-least-32-bytes-long';
    const entry: StoredAuditEntry = {
      id: 'e1',
      timestamp: 1,
      action: 'a',
      resource: 'r',
      result: 'success',
    };
    const reasons = async (integrity: StoredAuditEntry['integrity']) =>
      (await verifyAuditEntries([{ ...entry, integrity }], { k1: key })).failures.map(
        ({ reason }) => reason,
      );
    const plain = await signAuditEntry(entry, 'k1', key, crypto.subtle);
    const linked = await signAuditEntry(
      { ...entry, integrity: { keyId: 'k1', mac: '', previous: 'x' } },
      'k1',
      key,
      crypto.subtle,
    );
    expect(await reasons(plain)).toEqual([]);
    expect(await reasons({ ...linked, previous: 'x' })).toEqual([]);
    expect(await reasons({ ...plain, previous: 'x' })).toEqual(['mac-mismatch']);
    expect(await reasons({ ...linked, previous: 'y' })).toEqual(['mac-mismatch']);
    expect(await reasons(linked)).toEqual(['mac-mismatch']);
  });
});
