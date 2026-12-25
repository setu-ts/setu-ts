/**
 * Write stamps — the opt-in `createdAt`/`updatedAt`/`createdBy`/`updatedBy`
 * layer `DatabasePlugin({ stamps })` configures and every write path applies:
 * create overwrites caller-supplied stamp fields, update stamps the update
 * fields and strips caller-supplied creation attribution at the enabled
 * fields' names (a disabled field passes through on update exactly as on
 * create), a watched entity's redirected outer write is stamped once, the
 * value forms write a `Date`, an ISO string or epoch milliseconds from ONE
 * clock read, the data-change event carries the stamped row, the caller's
 * object is never mutated, per-tenant services stamp when their
 * `databases(tenant)` options carry `stamps`, and the README's async-context
 * `actor` recipe stamps the signed-in user inside a request and leaves the
 * `*By` fields unset outside one.
 *
 * The memory adapter drives every case; the guarded PostgreSQL file carries
 * the real-driver cases. The service is constructed directly (the plugin's
 * construction path is exercised by the refusal and recipe cases), with the
 * clock and the actor as spies, so "read once per write" is countable. The
 * create/update cases advance the injected clock between the two writes, so
 * "updatedAt is fresh" and "createdAt unchanged" fail if update stops
 * stamping or re-stamps `createdAt`. The malformed-option refusals are driven
 * through untyped input — the shape a JavaScript deployment can pass.
 *
 * @module
 */
import { describe, expect, it, vi } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type {
  DataChangeEvent,
  IAsyncContext,
  IPlugin,
  IPluginContext,
  IRuntimeServices,
  RuntimePlatform,
  TimerHandle,
} from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { DatabasePlugin } from '../../src/plugin/database-plugin.ts';
import { MemoryAdapter } from '../../src/adapters/memory/memory-adapter.ts';
import { PrismaAdapter } from '../../src/adapters/prisma/prisma-adapter.ts';
import { DataChangeHooks } from '../../src/services/data-change-hooks.ts';
import { DatabaseService, entityKeyFunctionOf } from '../../src/services/database-service.ts';
import {
  compileWriteStamps,
  stampWriteData,
  WriteStampConfigError,
} from '../../src/services/write-stamps.ts';
import { updateVersioned } from '../../src/repositories/versioned-write.ts';
import { TenantDatabases } from '../../src/tenancy/tenant-databases.ts';
import type { WriteStampOptions } from '../../src/interfaces/index.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';
import { createFakePrismaClient } from '../fixtures/fake-prisma-client.ts';
import type { IDatabaseService } from '../../src/index.ts';
import { createAsyncContext } from '../../../runtime/src/services/async-context.ts';

/** An adapter key that matches names exactly, for layers built without an adapter. */
const exactKey = (entity: string): string => entity;

/** The fixed epoch milliseconds the stamp clock reads. */
const FIXED_NOW = 1_800_000_000_000;

/**
 * The milliseconds the injected clock advances between a create and the
 * update that follows it: with a frozen clock, "the update timestamp is
 * fresh" cannot be told from "the create's stamp survived", and "the
 * creation timestamp is unchanged" cannot be told from "the update
 * re-stamped it with the same reading".
 */
const CLOCK_STEP_MS = 60_000;

/** The entity shape the stamp cases write. */
interface StampRow {
  id: string;
  title: string;
  createdAt?: Date | string | number;
  updatedAt?: Date | string | number;
  createdBy?: string;
  updatedBy?: string;
}

/**
 * Builds a memory-adapter service stamped with `stamps`, the way the plugin
 * builds it: the compiled layer over the injected clock. `hooks` wires the
 * data-change registry; `now` is the wall-clock arm the stamps read.
 */
async function buildStampService(
  stamps: WriteStampOptions | undefined,
  options: { readonly hooks?: DataChangeHooks; readonly now?: () => number } = {},
): Promise<{ service: DatabaseService; adapter: MemoryAdapter }> {
  const adapter = new MemoryAdapter();
  await adapter.connect();
  const service = new DatabaseService(
    adapter,
    (entity) => adapter.createDataSource(entity),
    'memory',
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    options.hooks,
    compileWriteStamps(
      stamps,
      options.now ?? ((): number => FIXED_NOW),
      entityKeyFunctionOf(adapter),
    ),
  );
  return { service, adapter };
}

describe('write stamps', () => {
  it('create stamps createdAt and updatedAt, overwriting caller-supplied values', async () => {
    const { service } = await buildStampService({ entities: ['Post'] });
    const repo = service.getRepository<StampRow>('Post');
    await repo.create({
      id: 'p1',
      title: 'a',
      createdAt: new Date(0),
      updatedAt: new Date(0),
    });
    const row = await repo.findById('p1');
    expect(row?.createdAt).toEqual(new Date(FIXED_NOW));
    expect(row?.updatedAt).toEqual(new Date(FIXED_NOW));
  });

  it('update stamps updatedAt and removes caller-supplied createdAt and createdBy', async () => {
    // An actor enables the `*By` fields, so the forged `createdBy` is
    // creation attribution the stamp layer manages — and strips on update.
    // The clock ADVANCES between the two writes, so the freshness and
    // unchanged assertions below have teeth.
    let now = FIXED_NOW;
    const { service } = await buildStampService(
      { entities: ['Post'], actor: (): string => 'user-1' },
      { now: (): number => now },
    );
    const repo = service.getRepository<StampRow>('Post');
    await repo.create({ id: 'p1', title: 'a' });
    const created = await repo.findById('p1');
    expect(created?.createdAt).toEqual(new Date(FIXED_NOW));

    now += CLOCK_STEP_MS;

    await repo.update('p1', {
      title: 'b',
      createdAt: new Date(0),
      createdBy: 'forged',
    });
    const row = await repo.findById('p1');
    // The stored creation timestamp is unchanged — the forged value was
    // stripped, not written, and the update did not re-stamp it ...
    expect(row?.createdAt).toEqual(created?.createdAt);
    // ... the update timestamp is fresh: the advanced clock, not create's ...
    expect(row?.updatedAt).toEqual(new Date(FIXED_NOW + CLOCK_STEP_MS));
    // ... and the forged creation attribution never reached storage: what the
    // create wrote (the actor) is what the row still carries.
    expect(row?.createdBy).toBe('user-1');
  });

  it('updateWhere and the versioned update path stamp like update', async () => {
    // As in the plain update case: an actor enables the `*By` fields, and
    // the clock advances before each write, so every freshness and unchanged
    // assertion below fails if the path stops stamping or re-stamps
    // `createdAt`.
    let now = FIXED_NOW;
    const { service } = await buildStampService(
      { entities: ['Post'], actor: (): string => 'user-1' },
      { now: (): number => now },
    );
    const repo = service.getRepository<StampRow & { version: number }>('Post');
    await repo.create({ id: 'p1', title: 'a', version: 1 });
    const created = await repo.findById('p1');

    now += CLOCK_STEP_MS;
    // The memory adapter always provides updateWhere; the member is optional
    // on the repository type for adapters that do not.
    const updated = await repo.updateWhere!(
      'p1',
      { title: 'a' },
      { title: 'b', createdAt: new Date(0), createdBy: 'forged' },
    );
    expect(updated?.updatedAt).toEqual(new Date(FIXED_NOW + CLOCK_STEP_MS));
    const afterConditional = await repo.findById('p1');
    expect(afterConditional?.createdAt).toEqual(created?.createdAt);
    expect(afterConditional?.createdBy).toBe('user-1');

    now += CLOCK_STEP_MS;
    // The versioned path runs through `updateWhere` — it stamps too.
    const versioned = await updateVersioned(repo, 'p1', 1, { title: 'c' });
    expect(versioned.updatedAt).toEqual(new Date(FIXED_NOW + 2 * CLOCK_STEP_MS));
    const afterVersioned = await repo.findById('p1');
    expect(afterVersioned?.createdAt).toEqual(created?.createdAt);
    expect(afterVersioned?.version).toBe(2);
  });

  it('stamps writes inside a unit of work', async () => {
    const { service } = await buildStampService({ entities: ['Post'] });
    await service.transaction(async (uow) => {
      const repo = uow.getRepository<StampRow>('Post');
      await repo.create({ id: 'p1', title: 'a', createdAt: new Date(0) });
      await repo.update('p1', { title: 'b' });
    });
    const row = await service.getRepository<StampRow>('Post').findById('p1');
    expect(row?.createdAt).toEqual(new Date(FIXED_NOW));
    expect(row?.updatedAt).toEqual(new Date(FIXED_NOW));
  });

  it("stamps a watched entity's outer write exactly once", async () => {
    const hooks = new DataChangeHooks();
    const events: DataChangeEvent[] = [];
    hooks.subscribe({ entities: ['Post'] }, (event) => {
      events.push(event);
      return Promise.resolve();
    });
    const actor = vi.fn((): string => 'user-1');
    const now = vi.fn((): number => FIXED_NOW);
    const { service } = await buildStampService({ entities: ['Post'], actor }, { hooks, now });
    // The outer write on a WATCHED entity runs through its own transaction —
    // the redirect — and the scoped re-entry is where the stamp runs.
    await service.getRepository<StampRow>('Post').create({ id: 'p1', title: 'a' });
    expect(actor).toHaveBeenCalledTimes(1);
    expect(now).toHaveBeenCalledTimes(1);
    const row = await service.getRepository<StampRow>('Post').findById('p1');
    expect(row?.createdBy).toBe('user-1');
    expect(row?.createdAt).toEqual(new Date(FIXED_NOW));
    expect(events).toHaveLength(1);
    expect(events[0]?.after).toMatchObject({ createdBy: 'user-1' });
  });

  it('leaves an entity outside the stamp list untouched', async () => {
    const now = vi.fn((): number => FIXED_NOW);
    const { service } = await buildStampService({ entities: ['Post'] }, { now });
    const repo = service.getRepository<StampRow>('Page');
    await repo.create({ id: 'x1', title: 'a', createdAt: new Date(0) });
    const created = await repo.findById('x1');
    expect(created?.createdAt).toEqual(new Date(0));
    expect(Object.hasOwn(created ?? {}, 'updatedAt')).toBe(false);
    await repo.update('x1', { title: 'b', createdAt: new Date(0) });
    const row = await repo.findById('x1');
    expect(row?.createdAt).toEqual(new Date(0));
    expect(row?.updatedAt).toBeUndefined();
    // An unstamped write reads no clock at all.
    expect(now).not.toHaveBeenCalled();
  });

  it('writes a renamed field under its new name and never writes a disabled one', async () => {
    const { service } = await buildStampService({
      entities: ['Post'],
      fields: { createdAt: 'created_on', updatedAt: false },
    });
    interface RenamedRow {
      id: string;
      title: string;
      created_on?: Date;
      updatedAt?: Date;
    }
    const repo = service.getRepository<RenamedRow>('Post');
    await repo.create({ id: 'p1', title: 'a' });
    let row = await repo.findById('p1');
    expect(row?.created_on).toEqual(new Date(FIXED_NOW));
    expect(Object.hasOwn(row ?? {}, 'updatedAt')).toBe(false);

    await repo.update('p1', { title: 'b' });
    row = await repo.findById('p1');
    // The disabled field is never written; the renamed one is untouched by
    // the update (creation attribution is stripped, not rewritten).
    expect(Object.hasOwn(row ?? {}, 'updatedAt')).toBe(false);
    expect(row?.created_on).toEqual(new Date(FIXED_NOW));
  });

  it('lets an update pass a disabled createdBy through, as create does', async () => {
    // One stripping rule: a disabled `createdBy` is not a stamp field, so
    // the application owns the column — the caller's value passes through on
    // update exactly as it does on create.
    const { service } = await buildStampService({
      entities: ['Post'],
      fields: { createdBy: false },
      actor: (): string => 'user-1',
    });
    const repo = service.getRepository<StampRow>('Post');
    await repo.create({ id: 'p1', title: 'a', createdBy: 'app-1' });
    let row = await repo.findById('p1');
    // Create let the application's value through: the stamp never writes a
    // disabled field.
    expect(row?.createdBy).toBe('app-1');

    await repo.update('p1', { title: 'b', createdBy: 'app-2' });
    row = await repo.findById('p1');
    // The update lets it through too — the app-managed value is updated.
    expect(row?.createdBy).toBe('app-2');
    // The enabled update fields still stamp, and the actor still lands.
    expect(row?.updatedAt).toEqual(new Date(FIXED_NOW));
    expect(row?.updatedBy).toBe('user-1');

    // The same without an actor: a `*By` field with no actor is not a stamp
    // field either, so its value passes through on update as well.
    const plain = await buildStampService({ entities: ['Post'] });
    const plainRepo = plain.service.getRepository<StampRow>('Post');
    await plainRepo.create({ id: 'p2', title: 'a', createdBy: 'app-1' });
    await plainRepo.update('p2', { title: 'b', createdBy: 'app-2' });
    const plainRow = await plainRepo.findById('p2');
    expect(plainRow?.createdBy).toBe('app-2');
  });

  it('strips a forged creation field under its renamed name on update', async () => {
    // The stripping rule names the CONFIGURED column: with `createdAt`
    // renamed to `created_on`, a forged value under the renamed name is
    // removed from the update payload, and the stored attribution stays.
    const { service } = await buildStampService({
      entities: ['Post'],
      fields: { createdAt: 'created_on' },
    });
    interface RenamedRow {
      id: string;
      title: string;
      created_on?: Date;
    }
    const repo = service.getRepository<RenamedRow>('Post');
    await repo.create({ id: 'p1', title: 'a' });
    const created = await repo.findById('p1');
    expect(created?.created_on).toEqual(new Date(FIXED_NOW));

    await repo.update('p1', { title: 'b', created_on: new Date(0) });
    const row = await repo.findById('p1');
    expect(row?.created_on).toEqual(created?.created_on);
  });

  it('refuses "__proto__" as a stamp column name at DatabasePlugin construction', () => {
    expect(() =>
      DatabasePlugin({ stamps: { entities: ['Post'], fields: { createdAt: '__proto__' } } }),
    ).toThrow(/stamps\.fields\.createdAt cannot be "__proto__"/);
    expect(() =>
      DatabasePlugin({ stamps: { entities: ['Post'], fields: { createdAt: 'proto' } } }),
    ).not.toThrow();
  });

  it.each([
    ['built-in', 'Post', 'post'],
    ['built-in', 'post', 'Post'],
    ['custom', 'Post', 'post'],
    // U+212A KELVIN SIGN lowercases to ASCII 'k', so Prisma reaches `kpi`.
    ['built-in', 'Kpi', '\u212Api'],
    ['custom', 'Kpi', '\u212Api'],
  ] as const)(
    'stamps every spelling of a stamped Prisma model (%s adapter, listed %s, written through %s)',
    async (arm, listed, written) => {
      const client = createFakePrismaClient();
      // The fake client models user/post/comment; a `kpi` model reuses the
      // post delegate so the Kelvin-sign spelling has a model to reach.
      Object.assign(client, { kpi: client.post });
      const stamps = { entities: [listed], actor: () => 'alice' };
      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          arm === 'built-in'
            ? DatabasePlugin({ type: 'prisma', options: { prismaClient: client }, stamps })
            : DatabasePlugin({
                type: 'custom',
                adapter: new PrismaAdapter({ prismaClient: client }),
                stamps,
              }),
        ],
      });
      await app.start();
      try {
        const db = app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
        await db.getRepository<StampRow>(written).create({
          id: 'p1',
          title: 'x',
          createdBy: 'forged',
        });
        const row = await db.getRepository<StampRow>(listed).findById('p1');
        expect(row?.createdBy).toBe('alice');
        expect(row?.updatedBy).toBe('alice');
      } finally {
        await app.stop();
      }
    },
  );

  it.each([
    ['Post', 'own-stamped'],
    ['post', 'own'],
    ['Posts', 'own'],
  ] as const)(
    'on the memory adapter, whose key is the exact name, stamps %s only when it is the listed name',
    async (written, expected) => {
      const { service } = await buildStampService({ entities: ['Post'], actor: () => 'alice' });
      const row = await service
        .getRepository<StampRow>(written)
        .create({ id: 'm1', title: 'x', createdBy: 'own' });
      expect(row.createdBy).toBe(expected === 'own-stamped' ? 'alice' : 'own');
    },
  );

  it.each(['Post', 'posts'])(
    'stamps a write through %s when the adapter keys both names to one table',
    async (written) => {
      // An adapter whose mapping sends `Post` to the `posts` table, as the
      // D1, Bigtable, DynamoDB, MongoDB and Cosmos adapters key a mapped name.
      class MappedMemoryAdapter extends MemoryAdapter {
        override entityKey(entity: string): string {
          return entity === 'Post' ? 'posts' : entity;
        }
      }
      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          DatabasePlugin({
            type: 'custom',
            adapter: new MappedMemoryAdapter(),
            stamps: { entities: ['Post'], actor: () => 'alice' },
          }),
        ],
      });
      await app.start();
      try {
        const db = app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
        const row = await db
          .getRepository<StampRow>(written)
          .create({ id: 'm1', title: 'x', createdBy: 'forged' });
        expect(row.createdBy).toBe('alice');
      } finally {
        await app.stop();
      }
    },
  );

  it('refuses a *By field enabled without an actor at DatabasePlugin construction', () => {
    expect(() =>
      DatabasePlugin({ stamps: { entities: ['Post'], fields: { createdBy: 'by' } } }),
    ).toThrow(WriteStampConfigError);
    expect(() =>
      DatabasePlugin({ stamps: { entities: ['Post'], fields: { updatedBy: 'updated_by' } } }),
    ).toThrow(/stamps\.fields\.updatedBy/);
    expect(() =>
      DatabasePlugin({ stamps: { entities: ['Post'], fields: { createdBy: 'by' } } }),
    ).toThrow(/set an actor function or disable the field with false/);
    // Positive controls: an actor satisfies the field, and disabling it
    // needs none.
    expect(() =>
      DatabasePlugin({
        stamps: { entities: ['Post'], fields: { createdBy: 'by' }, actor: () => 'u' },
      }),
    ).not.toThrow();
    expect(() =>
      DatabasePlugin({ stamps: { entities: ['Post'], fields: { createdBy: false } } }),
    ).not.toThrow();
    expect(() => DatabasePlugin({ stamps: { entities: ['Post'] } })).not.toThrow();
  });

  it('carries the actor value in createdBy and updatedBy', async () => {
    const actor = vi.fn((): string => 'user-7');
    const { service } = await buildStampService({ entities: ['Post'], actor });
    const repo = service.getRepository<StampRow>('Post');
    await repo.create({ id: 'p1', title: 'a' });
    let row = await repo.findById('p1');
    expect(row?.createdBy).toBe('user-7');
    expect(row?.updatedBy).toBe('user-7');
    expect(actor).toHaveBeenCalledTimes(1);

    await repo.update('p1', { title: 'b', updatedBy: 'forged' });
    row = await repo.findById('p1');
    expect(row?.updatedBy).toBe('user-7');
    // Creation attribution stays what the create wrote — the update never
    // changes it.
    expect(row?.createdBy).toBe('user-7');
    expect(actor).toHaveBeenCalledTimes(2);
  });

  it('removes a caller-supplied *By when actor() returns undefined', async () => {
    const actor = vi.fn((): string | undefined => undefined);
    const { service } = await buildStampService({ entities: ['Post'], actor });
    const repo = service.getRepository<StampRow>('Post');
    await repo.create({ id: 'p1', title: 'a', createdBy: 'forged', updatedBy: 'forged' });
    let row = await repo.findById('p1');
    expect(row?.createdBy).toBeUndefined();
    expect(Object.hasOwn(row ?? {}, 'createdBy')).toBe(false);
    expect(Object.hasOwn(row ?? {}, 'updatedBy')).toBe(false);

    await repo.update('p1', { title: 'b', updatedBy: 'forged' });
    row = await repo.findById('p1');
    expect(Object.hasOwn(row ?? {}, 'updatedBy')).toBe(false);
    expect(row?.updatedAt).toEqual(new Date(FIXED_NOW));
  });

  it('writes the configured value form, reading the clock once per write', async () => {
    // The default form: a Date.
    const dateNow = vi.fn((): number => FIXED_NOW);
    const dateService = await buildStampService({ entities: ['Post'] }, { now: dateNow });
    await dateService.service.getRepository<StampRow>('Post').create({ id: 'p1', title: 'a' });
    let row = await dateService.service.getRepository<StampRow>('Post').findById('p1');
    expect(row?.createdAt).toEqual(new Date(FIXED_NOW));
    expect(row?.updatedAt).toEqual(new Date(FIXED_NOW));
    expect(dateNow).toHaveBeenCalledTimes(1);

    // ISO strings.
    const isoNow = vi.fn((): number => FIXED_NOW);
    const isoService = await buildStampService(
      { entities: ['Post'], value: 'iso-string' },
      { now: isoNow },
    );
    await isoService.service.getRepository<StampRow>('Post').create({ id: 'p1', title: 'a' });
    row = await isoService.service.getRepository<StampRow>('Post').findById('p1');
    expect(row?.createdAt).toBe(new Date(FIXED_NOW).toISOString());
    expect(row?.updatedAt).toBe(new Date(FIXED_NOW).toISOString());
    expect(isoNow).toHaveBeenCalledTimes(1);

    // Epoch milliseconds — what D1's `bind()` takes.
    const msNow = vi.fn((): number => FIXED_NOW);
    const msService = await buildStampService(
      { entities: ['Post'], value: 'epoch-ms' },
      { now: msNow },
    );
    await msService.service.getRepository<StampRow>('Post').create({ id: 'p1', title: 'a' });
    row = await msService.service.getRepository<StampRow>('Post').findById('p1');
    expect(row?.createdAt).toBe(FIXED_NOW);
    expect(row?.updatedAt).toBe(FIXED_NOW);
    expect(msNow).toHaveBeenCalledTimes(1);
  });

  it("carries the stamped values in the data-change event's after", async () => {
    const hooks = new DataChangeHooks();
    const events: DataChangeEvent[] = [];
    hooks.subscribe({ entities: ['Post'] }, (event) => {
      events.push(event);
      return Promise.resolve();
    });
    const { service } = await buildStampService(
      { entities: ['Post'], actor: (): string => 'user-1' },
      { hooks },
    );
    const repo = service.getRepository<StampRow>('Post');
    await repo.create({ id: 'p1', title: 'a' });
    expect(events[0]?.after).toMatchObject({
      id: 'p1',
      createdAt: new Date(FIXED_NOW),
      updatedAt: new Date(FIXED_NOW),
      createdBy: 'user-1',
      updatedBy: 'user-1',
    });
    await repo.update('p1', { title: 'b' });
    expect(events[1]?.after).toMatchObject({
      id: 'p1',
      title: 'b',
      updatedAt: new Date(FIXED_NOW),
      updatedBy: 'user-1',
    });
  });

  it('does not mutate the caller data object', async () => {
    const { service } = await buildStampService({
      entities: ['Post'],
      actor: (): string => 'user-1',
    });
    const repo = service.getRepository<StampRow>('Post');
    const createData = { id: 'p1', title: 'a', createdAt: new Date(0), createdBy: 'forged' };
    const createSnapshot = { ...createData };
    const created = await repo.create(createData);
    expect(createData).toEqual(createSnapshot);
    expect(created.createdAt).toEqual(new Date(FIXED_NOW));

    const updateData = { title: 'b', createdAt: new Date(0), updatedBy: 'forged' };
    const updateSnapshot = { ...updateData };
    await repo.update('p1', updateData);
    expect(updateData).toEqual(updateSnapshot);
  });

  it('stamps a per-tenant service from databases(tenant)', async () => {
    const pool = new TenantDatabases({
      databases: (tenantId) => ({
        type: 'memory',
        stamps: { entities: ['Note'], actor: (): string => `actor-${tenantId}` },
      }),
      maxOpen: 4,
      acquireTimeoutMs: 1000,
      minOpenMs: 0,
      runtime: createFakeRuntime(),
      logger: undefined,
      hooks: undefined,
      onClose: undefined,
    });
    try {
      const lease = await pool.acquire('tenant-a');
      try {
        const repo = lease.service.getRepository<StampRow>('Note');
        await repo.create({ id: 'n1', title: 'a' });
        const row = await repo.findById('n1');
        expect(row?.createdAt).toBeInstanceOf(Date);
        expect(row?.createdBy).toBe('actor-tenant-a');
        expect(row?.updatedBy).toBe('actor-tenant-a');
      } finally {
        lease.release();
      }
    } finally {
      await pool.close();
    }
  });

  it('stamps the signed-in user through an async-context actor, and leaves *By unset outside a request', async () => {
    // ── The recipe, exactly as the README shows it ─────────────────────────
    /**
     * The application's current-actor seam: an async context filled by a
     * global middleware, read by `stamps.actor`. The framework never finds
     * the current user — this plugin does, and the database plugin never
     * learns how.
     */
    function createRequestActor(): { plugin: IPlugin; currentActor: () => string | undefined } {
      let context: IAsyncContext<string | undefined> | undefined;
      return {
        currentActor: (): string | undefined => context?.get(),
        plugin: {
          name: 'request-actor',
          version: '1.0.0',
          register(ctx: IPluginContext): void {
            if (ctx.runtime.createAsyncContext === undefined) {
              throw new Error('request-actor needs a runtime with createAsyncContext');
            }
            context = ctx.runtime.createAsyncContext<string | undefined>();
            const installed = context;
            // After the auth band (300): the principal is resolved by then.
            ctx.middleware.add(
              async (requestContext, next): Promise<void> => {
                await installed.run(requestContext.request.user?.id, () => next());
              },
              { name: 'request-actor', priority: 400 },
            );
          },
        },
      };
    }
    // ── End of the recipe ───────────────────────────────────────────────────

    const requestActor = createRequestActor();
    // A runtime with the real async-context seam: the fixture fake's `subtle`
    // getter throws on access, and its spread would evaluate it — so the
    // members the kernel and the plugins read are spelled out here, with the
    // real Web Crypto and the real `createAsyncContext`.
    const runtime: IRuntimeServices = {
      platform: (): RuntimePlatform => 'node',
      version: (): string => 'test',
      hostname: (): string => 'localhost',
      uuid: (): string => crypto.randomUUID(),
      randomBytes: (length: number): Uint8Array => crypto.getRandomValues(new Uint8Array(length)),
      now: (): number => FIXED_NOW,
      hrtime: (): number => performance.now(),
      setTimeout: (fn: () => void, ms: number): TimerHandle => setTimeout(fn, ms),
      clearTimeout: (handle: TimerHandle): void =>
        clearTimeout(handle as ReturnType<typeof setTimeout>),
      setInterval: (fn: () => void, ms: number): TimerHandle => setInterval(fn, ms),
      clearInterval: (handle: TimerHandle): void =>
        clearInterval(handle as ReturnType<typeof setInterval>),
      exit: (): never => {
        throw new Error('exit called');
      },
      subtle: globalThis.crypto.subtle,
      env: {},
      createAsyncContext: <T>(): IAsyncContext<T> => createAsyncContext<T>(),
    };
    // Stands in for the application's authentication: it resolves the
    // principal (priority 350 — before request-actor's 400).
    const fakeAuth: IPlugin = {
      name: 'fake-auth',
      version: '1.0.0',
      register(ctx: IPluginContext): void {
        ctx.middleware.add(
          async (requestContext, next): Promise<void> => {
            requestContext.request.user = { id: 'user-1' };
            await next();
          },
          { name: 'fake-auth', priority: 350 },
        );
      },
    };
    const app = createApplication({
      plugins: [
        RuntimePlugin({ platform: 'node', adapters: { node: () => runtime } }),
        fakeAuth,
        requestActor.plugin,
        DatabasePlugin({
          stamps: { entities: ['Post'], actor: requestActor.currentActor },
        }),
      ],
    });
    let written = 0;
    app.router.post('/posts', async (ctx) => {
      const db = ctx.services.get(CAPABILITIES.DATABASE);
      const id = `p-${String(written++)}`;
      await db.getRepository('Post').create({ id, title: 'a', createdBy: 'forged' });
      return ctx.response.json({ id });
    });
    await app.start();
    try {
      const response = await app.fetch(new Request('http://test/posts', { method: 'POST' }));
      expect(response.status).toBe(200);

      const db = app.services.get(CAPABILITIES.DATABASE);
      // Inside the request: the actor read the signed-in user's id, and the
      // forged `createdBy` was overwritten by it.
      const inRequest = await db.getRepository<StampRow>('Post').findById('p-0');
      expect(inRequest?.createdBy).toBe('user-1');
      expect(inRequest?.updatedBy).toBe('user-1');
      expect(inRequest?.createdAt).toBeInstanceOf(Date);

      // Outside any request: no context is running, so the actor reads
      // `undefined` — the `*By` fields stay unset, forged or not.
      await db.getRepository('Post').create({ id: 'p-outside', title: 'b', createdBy: 'forged' });
      const outside = await db.getRepository<StampRow>('Post').findById('p-outside');
      expect(outside?.createdBy).toBeUndefined();
      expect(Object.hasOwn(outside ?? {}, 'createdBy')).toBe(false);
      expect(outside?.createdAt).toBeInstanceOf(Date);
    } finally {
      await app.stop();
    }
  });
});

describe('write-stamp option refusals (untyped input)', () => {
  /**
   * Builds the `DatabasePlugin` factory call with an UNTYPED `stamps` option
   * — the shape a JavaScript deployment can actually pass. The checks under
   * test are runtime checks: the declared types cannot express these inputs,
   * so the option crosses the boundary as `unknown` and is cast once, here.
   */
  function pluginWith(stamps: unknown): IPlugin {
    return DatabasePlugin({ stamps: stamps as WriteStampOptions });
  }

  it('refuses entities that is not an array of non-empty entity names', () => {
    // The review probe: `{ entities: 'Post' }` compiled the STRING to the
    // character set {'P','o','s','t'} — every `Post` write stayed unstamped
    // and a forged `createdAt` was stored. Now it fails construction.
    expect(() => pluginWith({ entities: 'Post' })).toThrow(WriteStampConfigError);
    expect(() => pluginWith({ entities: 'Post' })).toThrow(/stamps\.entities/);
    expect(() => pluginWith({})).toThrow(/stamps\.entities/);
    expect(() => pluginWith({ entities: ['Post', ''] })).toThrow(/stamps\.entities/);
    expect(() => pluginWith({ entities: ['Post', 42] })).toThrow(/stamps\.entities/);
    // Positive control: a list of non-empty names constructs.
    expect(() => pluginWith({ entities: ['Post'] })).not.toThrow();
  });

  it('refuses a value outside the three forms', () => {
    expect(() => pluginWith({ entities: ['Post'], value: 'timestamp' })).toThrow(
      WriteStampConfigError,
    );
    expect(() => pluginWith({ entities: ['Post'], value: 'timestamp' })).toThrow(/stamps\.value/);
    expect(() => pluginWith({ entities: ['Post'], value: 'date' })).not.toThrow();
  });

  it('refuses an actor that is present but not a function', () => {
    expect(() => pluginWith({ entities: ['Post'], actor: 'user-1' })).toThrow(
      WriteStampConfigError,
    );
    expect(() => pluginWith({ entities: ['Post'], actor: 'user-1' })).toThrow(/stamps\.actor/);
    expect(() => pluginWith({ entities: ['Post'], actor: (): string => 'u' })).not.toThrow();
  });

  it('refuses a fields entry that is neither false nor a non-empty string', () => {
    expect(() => pluginWith({ entities: ['Post'], fields: { createdAt: '' } })).toThrow(
      WriteStampConfigError,
    );
    expect(() => pluginWith({ entities: ['Post'], fields: { createdAt: '' } })).toThrow(
      /stamps\.fields\.createdAt/,
    );
    expect(() => pluginWith({ entities: ['Post'], fields: { updatedAt: 0 } })).toThrow(
      /stamps\.fields\.updatedAt/,
    );
    expect(() =>
      pluginWith({ entities: ['Post'], actor: (): string => 'u', fields: { createdBy: true } }),
    ).toThrow(/stamps\.fields\.createdBy/);
    // Positive controls: false disables, a non-empty string renames.
    expect(() =>
      pluginWith({ entities: ['Post'], fields: { createdAt: false, updatedAt: 'stamp' } }),
    ).not.toThrow();
  });

  it('refuses a fields member that is not a stamp field, naming it', () => {
    // A JavaScript typo: without the refusal `createdAt` stays on and
    // overwrites the application's own value on every create.
    const typo = {
      entities: ['Post'],
      fields: { createAt: false },
    } as unknown as WriteStampOptions;
    expect(() => pluginWith(typo)).toThrow(WriteStampConfigError);
    expect(() => pluginWith(typo)).toThrow(/stamps\.fields\.createAt is not a stamp field/);
    // The per-tenant build path refuses it too.
    expect(() => compileWriteStamps(typo, (): number => FIXED_NOW, exactKey)).toThrow(
      /stamps\.fields\.createAt/,
    );
    // Positive control: all four real members are accepted.
    expect(() =>
      pluginWith({
        entities: ['Post'],
        actor: (): string => 'u',
        fields: { createdAt: 'c', updatedAt: 'u', createdBy: 'cb', updatedBy: 'ub' },
      }),
    ).not.toThrow();
  });

  it('refuses a stamps value that is not a plain object, naming it', () => {
    for (const stamps of [null, 'Post', ['Post'], new Map([['entities', ['Post']]])]) {
      expect(() => pluginWith(stamps)).toThrow(WriteStampConfigError);
      expect(() => pluginWith(stamps)).toThrow(/stamps must be an object/);
    }
  });

  it('refuses a fields value that is not a plain object', () => {
    for (const fields of [null, 'createdAt', 7, ['createdAt'], new Map(), new Date(0)]) {
      const options = { entities: ['Post'], fields } as unknown as WriteStampOptions;
      // A named WriteStampConfigError, never a TypeError from Object.entries.
      expect(() => pluginWith(options)).toThrow(WriteStampConfigError);
      expect(() => pluginWith(options)).toThrow(/stamps\.fields must be an object/);
    }
  });

  it('refuses two enabled fields mapped to the same column', () => {
    expect(() =>
      pluginWith({ entities: ['Post'], fields: { createdAt: 'stamp', updatedAt: 'stamp' } }),
    ).toThrow(WriteStampConfigError);
    expect(() =>
      pluginWith({ entities: ['Post'], fields: { createdAt: 'stamp', updatedAt: 'stamp' } }),
    ).toThrow(/both map to the column "stamp"/);
    // A rename onto another field's default name collides too ...
    expect(() => pluginWith({ entities: ['Post'], fields: { createdAt: 'updatedAt' } })).toThrow(
      /stamps\.fields\.createdAt/,
    );
    // ... as do two *By fields sharing a column, with an actor enabling them.
    expect(() =>
      pluginWith({
        entities: ['Post'],
        actor: (): string => 'u',
        fields: { createdBy: 'by', updatedBy: 'by' },
      }),
    ).toThrow(/both map to the column "by"/);
    // Positive controls: distinct names, and a DISABLED field — not enabled,
    // so it shares no column with anything.
    expect(() =>
      pluginWith({
        entities: ['Post'],
        fields: { createdAt: 'created_on', updatedAt: 'updated_on' },
      }),
    ).not.toThrow();
    expect(() =>
      pluginWith({ entities: ['Post'], fields: { createdAt: 'updatedAt', updatedAt: false } }),
    ).not.toThrow();
  });

  it('refuses the same malformed shapes on the per-tenant build path', () => {
    // `compileWriteStamps` is the per-tenant entry — `constructDatabaseService`
    // recompiles what `databases(tenant)` returns — so a malformed option is
    // refused there too, never at the first write.
    expect(() =>
      compileWriteStamps(
        { entities: 'Post' } as unknown as WriteStampOptions,
        (): number => FIXED_NOW,
        exactKey,
      ),
    ).toThrow(WriteStampConfigError);
    expect(() =>
      compileWriteStamps(
        { entities: ['Post'], value: 'timestamp' } as unknown as WriteStampOptions,
        (): number => FIXED_NOW,
        exactKey,
      ),
    ).toThrow(/stamps\.value/);
    expect(() =>
      compileWriteStamps(
        { entities: ['Post'], fields: { createdAt: 'updatedAt' } } as unknown as WriteStampOptions,
        (): number => FIXED_NOW,
        exactKey,
      ),
    ).toThrow(/both map to the column/);
  });
});

describe('write-stamp layer compilation (internal)', () => {
  it('resolves renamed, disabled and default *By fields', () => {
    // Without an actor the `*By` fields stay off, and a named one is refused.
    const noActor = compileWriteStamps({ entities: ['Post'] }, (): number => FIXED_NOW, exactKey);
    expect(noActor?.createdBy).toBe(false);
    expect(noActor?.updatedBy).toBe(false);
    expect(
      compileWriteStamps(
        { entities: ['Post'], fields: { createdBy: false } },
        (): number => FIXED_NOW,
        exactKey,
      )?.createdBy,
    ).toBe(false);
    expect(() =>
      compileWriteStamps(
        { entities: ['Post'], fields: { createdBy: 'by' } },
        (): number => FIXED_NOW,
        exactKey,
      ),
    ).toThrow(WriteStampConfigError);

    // With an actor: default names, renamed names, and disabled.
    const withActor = compileWriteStamps(
      { entities: ['Post'], actor: (): string => 'u' },
      (): number => FIXED_NOW,
      exactKey,
    );
    expect(withActor?.createdBy).toBe('createdBy');
    expect(withActor?.updatedBy).toBe('updatedBy');
    const renamed = compileWriteStamps(
      {
        entities: ['Post'],
        fields: { createdBy: 'by', updatedBy: 'editor' },
        actor: (): string => 'u',
      },
      (): number => FIXED_NOW,
      exactKey,
    );
    expect(renamed?.createdBy).toBe('by');
    expect(renamed?.updatedBy).toBe('editor');
    const disabled = compileWriteStamps(
      {
        entities: ['Post'],
        fields: { createdBy: false, updatedBy: false },
        actor: (): string => 'u',
      },
      (): number => FIXED_NOW,
      exactKey,
    );
    expect(disabled?.createdBy).toBe(false);
    expect(disabled?.updatedBy).toBe(false);
  });

  it('writes only the enabled fields when a timestamp is disabled or both are off', () => {
    // createdAt disabled, updatedAt enabled: create writes updatedAt only,
    // and an update lets the disabled field's caller-supplied value through —
    // one stripping rule: a disabled field is not a stamp field, so the
    // application owns its column exactly as on create.
    const layer = compileWriteStamps(
      { entities: ['Post'], fields: { createdAt: false } },
      (): number => FIXED_NOW,
      exactKey,
    );
    const created = stampWriteData(layer, 'Post', 'create', { id: 'p1', title: 'a' });
    expect(created['updatedAt']).toEqual(new Date(FIXED_NOW));
    expect(Object.hasOwn(created, 'createdAt')).toBe(false);
    const updated = stampWriteData(layer, 'Post', 'update', { createdAt: new Date(0) });
    expect(updated['createdAt']).toEqual(new Date(0));
    expect(updated['updatedAt']).toEqual(new Date(FIXED_NOW));

    // Both timestamps off: no clock read, no stamp written.
    const now = vi.fn((): number => FIXED_NOW);
    const bare = compileWriteStamps(
      { entities: ['Post'], fields: { createdAt: false, updatedAt: false } },
      now,
      exactKey,
    );
    expect(stampWriteData(bare, 'Post', 'create', { id: 'p1' })).toEqual({ id: 'p1' });
    expect(stampWriteData(bare, 'Post', 'update', { title: 'b' })).toEqual({ title: 'b' });
    expect(now).not.toHaveBeenCalled();
  });

  it('stamps each *By field independently', () => {
    // createdBy on, updatedBy off: create writes createdBy only.
    const onlyCreated = compileWriteStamps(
      { entities: ['Post'], fields: { updatedBy: false }, actor: (): string => 'u' },
      (): number => FIXED_NOW,
      exactKey,
    );
    const createdOnly = stampWriteData(onlyCreated, 'Post', 'create', { id: 'p1' });
    expect(createdOnly['createdBy']).toBe('u');
    expect(Object.hasOwn(createdOnly, 'updatedBy')).toBe(false);

    // An update strips the creation-actor key at its configured name.
    const renamed = compileWriteStamps(
      { entities: ['Post'], fields: { createdBy: 'by' }, actor: (): string => 'u' },
      (): number => FIXED_NOW,
      exactKey,
    );
    const stripped = stampWriteData(renamed, 'Post', 'update', { by: 'forged' });
    expect(Object.hasOwn(stripped, 'by')).toBe(false);

    // createdBy off, updatedBy on: create writes updatedBy only.
    const onlyUpdated = compileWriteStamps(
      { entities: ['Post'], fields: { createdBy: false }, actor: (): string => 'u' },
      (): number => FIXED_NOW,
      exactKey,
    );
    const updatedOnly = stampWriteData(onlyUpdated, 'Post', 'create', { id: 'p1' });
    expect(Object.hasOwn(updatedOnly, 'createdBy')).toBe(false);
    expect(updatedOnly['updatedBy']).toBe('u');
  });
});
