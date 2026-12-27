/** A write through Prisma names columns of its own model only, on every way to write. */
import { describe, expect, it, vi } from 'vitest';
import { httpStatusHintOf, UnknownPayloadFieldError } from '@setu-ts/common';
import { createPrismaDataSource, PrismaAdapter } from '../../src/adapters/prisma/prisma-adapter.ts';
import { updateVersioned } from '../../src/repositories/versioned-write.ts';
import { DatabaseService } from '../../src/services/database-service.ts';
import { DatabaseTenantDataStore } from '../../src/tenancy/database-tenant-data-store.ts';
import type { IRepository, IUnitOfWork } from '../../src/interfaces/index.ts';

const TYPES = {
  id: 'Int',
  tenant_id: 'String',
  version: 'Int',
  score: 'Int',
  amount: 'Decimal',
  at: 'DateTime',
  bytes: 'Bytes',
  tags: 'String',
  js: 'Json',
};
/** As Prisma has it: every name is an own property, and one that is no column has no value. */
const FIELDS = new Proxy(
  Object.fromEntries(Object.entries(TYPES).map(([name, typeName]) => [name, { typeName }])),
  { getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true, writable: true }) },
);

type Row = Record<string, unknown>;

/** A database whose Prisma client records the data of the writes it receives. */
async function database(fields: object | null = FIELDS) {
  const written: Row[] = [];
  const row = { id: 1, tenant_id: 'a', version: 1 };
  const write = ({ data }: { data: Row }) => {
    written.push(data);
    return Promise.resolve(row);
  };
  const client: Row = {
    _activeProvider: 'postgresql',
    doc: {
      ...(fields === null ? {} : { fields }),
      create: write,
      update: write,
      findUnique: () => Promise.resolve(row),
      findMany: () => Promise.resolve([row]),
      count: () => Promise.resolve(1),
    },
  };
  client['$connect'] = client['$disconnect'] = () => Promise.resolve();
  client['$transaction'] = (work: (tx: unknown) => unknown) => Promise.resolve(work(client));
  const adapter = new PrismaAdapter({ prismaClient: client as never });
  await adapter.connect();
  const service = new DatabaseService(
    adapter,
    (entity) => adapter.createDataSource(entity),
    'prisma',
  );
  return { written, service, client };
}

type Service = Awaited<ReturnType<typeof database>>['service'];

const inRepository = (run: (docs: IRepository<Row, number>) => Promise<unknown>) => ({
  direct: (service: Service) => run(service.getRepository<Row, number>('Doc')),
  transaction: (service: Service) =>
    service.transaction((uow: IUnitOfWork) => run(uow.getRepository<Row, number>('Doc'))),
});
const inStore = (
  run: (store: ReturnType<DatabaseTenantDataStore['withUnitOfWork']>) => Promise<unknown>,
) => ({
  direct: (service: Service) => run(new DatabaseTenantDataStore(service, 'tenant_id')),
  transaction: (service: Service) =>
    service.transaction((uow: IUnitOfWork) =>
      run(new DatabaseTenantDataStore(service, 'tenant_id').withUnitOfWork(uow)),
    ),
});

/** Every way to write data. */
const WRITES = (data: Row) =>
  Object.entries({
    create: inRepository((docs) => docs.create(data)),
    update: inRepository((docs) => docs.update(1, data)),
    updateWhere: inRepository((docs) => docs.updateWhere!(1, { score: 1 }, data)),
    updateVersioned: inRepository((docs) => updateVersioned(docs, 1, 1, data)),
    'create of a tenant store': inStore((store) => store.create('a', 'Doc', data)),
    'update of a tenant store': inStore((store) => store.update('a', 'Doc', 1, data)),
    'updateWhere of a tenant store': inStore((store) =>
      store.updateWhere!('a', 'Doc', 1, { score: 1 }, data),
    ),
  }).flatMap(([name, { direct, transaction }]) => [
    [name, direct] as const,
    [`${name} in a transaction`, transaction] as const,
  ]);

/** What Prisma's own client takes for a relation. */
const RELATED: readonly (readonly [string, Row])[] = [
  ['create', { lines: { create: { title: 'x' } } }],
  ['connect', { lines: { connect: { id: 1 } } }],
  ['connectOrCreate', { lines: { connectOrCreate: { where: { id: 1 }, create: {} } } }],
  ['update', { lines: { update: { where: { id: 1 }, data: { h: { delete: true } } } } }],
  ['updateMany', { lines: { updateMany: { where: {}, data: { score: 1 } } } }],
  ['upsert', { lines: { upsert: { where: { id: 1 }, update: {}, create: {} } } }],
  ['set', { lines: { set: [] } }],
  ['disconnect', { lines: { disconnect: [] } }],
  ['delete', { lines: { delete: [{ id: 1 }] } }],
  ['deleteMany', { lines: { deleteMany: [{ id: 1 }] } }],
  ['a relation below another', { lines: { create: { h: { connect: { id: 1 } } } } }],
  ['no operation', { lines: {} }],
];

/** Values of the columns themselves, and what the client is sent where that differs. */
class Skip {
  ifUndefined(): unknown {
    return this;
  }
}
const decimal = { s: 1, e: 0, d: [1], toFixed: () => '1' };
class DbNull {
  _getName(): string {
    return 'DbNull';
  }
}
const dbNull = new DbNull();
const skip = new Skip();
const OWN: readonly { label: string; data: Row; sent?: Row }[] = [
  { label: 'key columns', data: { id: 1, score: 2 } },
  { label: 'increment', data: { score: { increment: 1 } } },
  { label: 'decrement', data: { score: { decrement: 1 } } },
  { label: 'multiply', data: { score: { multiply: 2 } } },
  { label: 'divide', data: { score: { divide: 2 } } },
  { label: 'set', data: { score: { set: 1 }, tags: { set: ['a'] } } },
  { label: 'a list', data: { tags: ['a', 'b'] }, sent: { tags: { set: ['a', 'b'] } } },
  { label: 'push', data: { tags: { push: ['a', 'b'] } } },
  { label: 'a JSON object', data: { js: { create: { deep: [{ connect: { id: 1 } }] } } } },
  { label: 'a JSON list', data: { js: [{ deleteMany: {} }] } },
  { label: 'Prisma.DbNull', data: { js: dbNull } },
  { label: 'Prisma.skip', data: { score: skip, js: 1 }, sent: { js: 1 } },
  { label: 'a time', data: { at: new Date(0) } },
  { label: 'a decimal', data: { amount: decimal } },
  { label: 'bytes', data: { bytes: new Uint8Array([1]) } },
  { label: 'null', data: { score: null } },
];

describe('the data of a write through Prisma names columns of the model only', () => {
  it.each(RELATED)('refuses a relation on every way to write: %s', async (_label, data) => {
    for (const fields of [FIELDS, null]) {
      const { written, service } = await database(fields);
      for (const [way, run] of WRITES(data)) {
        const error = await run(service).then(
          () => undefined,
          (reason: unknown) => reason,
        );
        expect(error, way).toBeInstanceOf(UnknownPayloadFieldError);
        expect(httpStatusHintOf(error)?.status).toBe(400);
        expect(String(error)).toContain(Object.keys(data)[0]);
      }
      expect(written).toEqual([]);
    }
  });

  it.each(OWN)(
    'takes the forms of a column on every way to write: $label',
    async ({ data, sent = data }) => {
      const { written, service } = await database();
      const ways = WRITES(data);
      for (const [, run] of ways) await run(service);
      expect(written).toHaveLength(ways.length);
      // An unchanged key column is left out of an update.
      const { id: _id, ...rest } = sent;
      for (const one of written) expect(one).toMatchObject(rest);
    },
  );

  it.each([
    ['undefined', undefined],
    ['Prisma.skip', skip],
  ])('takes a relation set to %s, which Prisma leaves out', async (_label, lines) => {
    for (const fields of [FIELDS, null]) {
      const { written, service } = await database(fields);
      const ways = WRITES({ score: 1, lines });
      for (const [, run] of ways) await run(service);
      expect(written).toHaveLength(ways.length);
      for (const one of written) expect(one['lines']).toBeUndefined();
    }
  });

  it('sends nothing for a field it takes for Prisma.skip', async () => {
    const hidden = Object.defineProperty(new Skip(), 'create', { value: { title: 'x' } });
    // Has fields from its second or a later reading on.
    const changing = (from: number) => {
      let reads = 0;
      return new Proxy(new Skip(), {
        ownKeys: () => (reads++ >= from ? ['create'] : []),
        getOwnPropertyDescriptor: () => ({ value: {}, enumerable: true, configurable: true }),
      });
    };
    for (const fields of [FIELDS, null]) {
      const { written, service } = await database(fields);
      for (const lines of [() => hidden, ...[1, 2, 3, 4].map((from) => () => changing(from))]) {
        for (const at of WRITES({}).keys()) {
          await WRITES({ score: 1, lines: lines() })
            .at(at)![1](service)
            .catch((error: unknown) => {
              expect(error).toBeInstanceOf(UnknownPayloadFieldError);
            });
        }
      }
      expect(written).not.toEqual([]);
      for (const one of written) expect(one['lines']).toBeUndefined();
    }
  });

  it('sends the data it checked', async () => {
    // A getter that names a relation on one of its reads, whichever that is.
    const changing = (at: number) => {
      let reads = 0;
      return Object.defineProperty({ score: 1 }, 'lines', {
        enumerable: true,
        get: () => (reads++ === at ? { create: {} } : undefined),
      }) as Row;
    };
    const { written, service } = await database();
    const { client } = await database();
    const source = createPrismaDataSource(client as never, 'Doc', 'postgresql');
    const sent = vi.spyOn(client['doc'] as { create(args: { data: Row }): unknown }, 'create');
    for (let at = 0; at < 8; at += 1) {
      for (const run of [
        ...WRITES({}).map((_, way) => () => WRITES(changing(at)).at(way)![1](service)),
        () => source.create(changing(at)),
      ]) {
        await run().catch((error: unknown) => {
          expect(error).toBeInstanceOf(UnknownPayloadFieldError);
        });
      }
    }
    expect(sent).toHaveBeenCalled();
    const all = [...written, ...sent.mock.calls.map(([args]) => args.data)];
    for (const data of all) expect(data['lines']).toBeUndefined();
  });

  it('refuses a Prisma.skip or Prisma.DbNull that has a field or a toJSON()', async () => {
    const related = { create: { title: 'x' } };
    for (const fields of [FIELDS, null]) {
      const { written, service } = await database(fields);
      for (const lines of [
        Object.assign(new Skip(), related),
        Object.assign(new DbNull(), related),
        new (class extends Skip {
          toJSON = () => related;
        })(),
        new (class extends DbNull {
          toJSON(): unknown {
            return related;
          }
        })(),
      ]) {
        for (const [way, run] of WRITES({ lines })) {
          await expect(run(service), way).rejects.toBeInstanceOf(UnknownPayloadFieldError);
        }
      }
      expect(written).toEqual([]);
    }
  });

  it('refuses a function from a client that lists no fields', async () => {
    const { written, service } = await database(null);
    for (const [, run] of WRITES({ score: 1, toJSON: () => ({ lines: { create: {} } }) })) {
      await expect(run(service)).rejects.toBeInstanceOf(UnknownPayloadFieldError);
    }
    expect(written).toEqual([]);
  });

  it('takes plain values and lists from a client that lists no fields', async () => {
    const { written, service } = await database(null);
    const docs = service.getRepository<Row, number>('Doc');
    const data = {
      score: 1,
      at: new Date(0),
      amount: decimal,
      js: dbNull,
      tags: ['a'],
      none: null,
    };
    await docs.create({ ...data, left: skip });
    expect(written).toEqual([data]);
    for (const object of [{ js: { a: 1 } }, { score: { increment: 1 } }]) {
      await expect(docs.update(1, object)).rejects.toBeInstanceOf(UnknownPayloadFieldError);
    }
  });
});
