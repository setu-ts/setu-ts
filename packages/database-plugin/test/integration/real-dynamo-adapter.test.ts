/**
 * Real DynamoDB Local exercise for the public Dynamo adapter and plugin.
 *
 * The low-level AWS client below creates and removes isolated tables only;
 * every application operation is driven through the package barrel.
 *
 * @module
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { conditionalContract } from '../fixtures/conditional-contract.ts';
import {
  CreateTableCommand,
  DeleteTableCommand,
  DescribeTableCommand,
  DynamoDBClient,
} from '@aws-sdk/client-dynamodb';
import {
  CAPABILITIES,
  type EntityKey,
  type IDataSource,
  type ILogger,
  type IPlugin,
  type LogMetadata,
  type NormalizedQuery,
  type PageResult,
} from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import {
  DatabasePlugin,
  DatabaseService,
  decodeCursor,
  DynamoAdapter,
  type DynamoEntityMapping,
  type IDatabaseService,
} from '../../src/index.ts';
import { DatabaseTimeoutError, DatabaseUnavailableError } from '../../src/errors.ts';
import { DuplicateKeyError, httpStatusHintOf } from '@setu-ts/common';
import {
  readinessAcrossFreeze,
  relayTarget,
  startFrozenRelay,
  timed,
} from '../fixtures/frozen-relay.ts';
import { cleanupAll } from '../fixtures/cleanup-all.ts';

const dynamoEndpoint = process.env['DYNAMODB_ENDPOINT'];
const skipReal = dynamoEndpoint === undefined;
const endpoint = dynamoEndpoint ?? '';
// DynamoDB Local's signer rejects hyphens in these otherwise fake access keys.
const credentials = {
  accessKeyId: 'setum80fake',
  secretAccessKey: 'setum80secret',
};
const region = 'us-east-1';
const suffix = crypto.randomUUID().replaceAll('-', '');
const table = (name: string): string => `m80_${name}_${suffix}`;

const tables = {
  crud: table('crud'),
  sparse: table('sparse'),
  collection: table('collection'),
  dates: table('dates'),
  gsi: table('gsi'),
  count: table('count'),
  transaction: table('transaction'),
  logging: table('logging'),
} as const;

let admin: DynamoDBClient | undefined;

function query(partial: Partial<NormalizedQuery> = {}): NormalizedQuery {
  return {
    where: partial.where ?? {},
    orderBy: partial.orderBy ?? {},
    limit: partial.limit ?? -1,
    offset: partial.offset ?? 0,
    select: partial.select ?? [],
    ...(partial.filter === undefined ? {} : { filter: partial.filter }),
    ...(partial.cursor === undefined ? {} : { cursor: partial.cursor }),
  };
}

function mapping(
  tableName: string,
  partitionKey: string,
  sortKey?: string,
  extra: Omit<DynamoEntityMapping, 'table' | 'partitionKey' | 'sortKey'> = {},
): DynamoEntityMapping {
  return {
    table: tableName,
    partitionKey,
    ...(sortKey === undefined ? {} : { sortKey }),
    ...extra,
  };
}

function adapterFor(
  entity: string,
  entityMapping: DynamoEntityMapping,
  maxPageFetches?: number,
): DynamoAdapter {
  return new DynamoAdapter({
    endpoint,
    region,
    credentials,
    entities: { [entity]: entityMapping },
    ...(maxPageFetches === undefined ? {} : { maxPageFetches }),
  });
}

async function createTable(
  tableName: string,
  partitionKey: string,
  sortKey?: string,
  gsi?: { readonly name: string; readonly partitionKey: string; readonly sortKey: string },
): Promise<void> {
  const client = admin;
  if (client === undefined) throw new Error('DynamoDB Local admin client was not initialized.');
  const names = new Set([
    partitionKey,
    ...(sortKey === undefined ? [] : [sortKey]),
    ...(gsi === undefined ? [] : [gsi.partitionKey, gsi.sortKey]),
  ]);
  await client.send(
    new CreateTableCommand({
      TableName: tableName,
      BillingMode: 'PAY_PER_REQUEST',
      AttributeDefinitions: [...names].map((AttributeName) => ({
        AttributeName,
        AttributeType: 'S' as const,
      })),
      KeySchema: [
        { AttributeName: partitionKey, KeyType: 'HASH' as const },
        ...(sortKey === undefined ? [] : [{ AttributeName: sortKey, KeyType: 'RANGE' as const }]),
      ],
      ...(gsi === undefined
        ? {}
        : {
            GlobalSecondaryIndexes: [
              {
                IndexName: gsi.name,
                KeySchema: [
                  { AttributeName: gsi.partitionKey, KeyType: 'HASH' as const },
                  { AttributeName: gsi.sortKey, KeyType: 'RANGE' as const },
                ],
                Projection: { ProjectionType: 'ALL' as const },
              },
            ],
          }),
    }),
  );
  for (;;) {
    const described = await client.send(new DescribeTableCommand({ TableName: tableName }));
    if (described.Table?.TableStatus === 'ACTIVE') return;
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  }
}

async function connectedSource(
  entity: string,
  entityMapping: DynamoEntityMapping,
  maxPageFetches?: number,
): Promise<{
  readonly adapter: DynamoAdapter;
  readonly source: ReturnType<DynamoAdapter['createDataSource']>;
}> {
  const adapter = adapterFor(entity, entityMapping, maxPageFetches);
  await adapter.connect();
  return { adapter, source: adapter.createDataSource(entity) };
}

async function findPage(
  source: IDataSource,
  normalizedQuery: NormalizedQuery,
): Promise<PageResult> {
  if (source.findPage === undefined) {
    throw new Error('DynamoDB data source must implement cursor pagination.');
  }
  return await source.findPage(normalizedQuery);
}

class CapturingLogger implements ILogger {
  readonly level = 'trace' as const;
  readonly entries: { readonly message: string; readonly metadata?: LogMetadata }[] = [];
  fatal(message: string, metadata?: LogMetadata): void {
    this.entries.push({ message, ...(metadata === undefined ? {} : { metadata }) });
  }
  error(message: string, metadata?: LogMetadata): void {
    this.entries.push({ message, ...(metadata === undefined ? {} : { metadata }) });
  }
  warn(message: string, metadata?: LogMetadata): void {
    this.entries.push({ message, ...(metadata === undefined ? {} : { metadata }) });
  }
  info(message: string, metadata?: LogMetadata): void {
    this.entries.push({ message, ...(metadata === undefined ? {} : { metadata }) });
  }
  debug(message: string, metadata?: LogMetadata): void {
    this.entries.push({ message, ...(metadata === undefined ? {} : { metadata }) });
  }
  trace(message: string, metadata?: LogMetadata): void {
    this.entries.push({ message, ...(metadata === undefined ? {} : { metadata }) });
  }
  child(): ILogger {
    return this;
  }
}

function loggerPlugin(logger: ILogger): IPlugin {
  return {
    name: 'dynamo-real-test-logger',
    version: '0.0.0',
    provides: [CAPABILITIES.LOGGER],
    register(context): void {
      context.services.register(CAPABILITIES.LOGGER, logger);
    },
  };
}

describe('DynamoAdapter against DynamoDB Local (guarded)', () => {
  it(
    'M119e stores and returns unknown payload fields on DynamoDB',
    { skip: skipReal },
    async () => {
      const { adapter, source } = await connectedSource('Crud', mapping(tables.crud, 'id'));
      try {
        await source.create({ id: 'm119e', extra: 'created' });
        expect(await source.findById('m119e')).toMatchObject({ extra: 'created' });
        await source.update('m119e', { extra: 'updated' });
        expect(await source.findById('m119e')).toMatchObject({ extra: 'updated' });
        await source.updateWhere!('m119e', { extra: 'updated' }, { extra: 'conditional' });
        expect(await source.findById('m119e')).toMatchObject({ extra: 'conditional' });
        await source.delete('m119e');
        expect(await source.findById('m119e')).toBeNull();
      } finally {
        await adapter.disconnect();
      }
    },
  );

  it(
    'M105 conditional writes persist matches and leave misses unchanged',
    { skip: skipReal },
    async () => {
      const { adapter, source } = await connectedSource('Crud', mapping(tables.crud, 'id'));
      try {
        await conditionalContract(
          source,
          'conditional',
          'missing',
          { id: 'conditional', role: 'owner', name: 'old' },
          { role: 'owner' },
          { name: 'new' },
        );
      } finally {
        await adapter.disconnect();
      }
    },
  );
  beforeAll(async () => {
    if (skipReal) return;
    admin = new DynamoDBClient({ endpoint, region, credentials });
    await Promise.all([
      createTable(tables.crud, 'id'),
      createTable(tables.sparse, 'pk', 'sk'),
      createTable(tables.collection, 'customerId', 'itemKey'),
      createTable(tables.dates, 'id'),
      createTable(tables.gsi, 'pk', 'sk', {
        name: 'byCustomer',
        partitionKey: 'customerId',
        sortKey: 'createdAt',
      }),
      createTable(tables.count, 'pk', 'sk'),
      createTable(tables.transaction, 'id'),
      createTable(tables.logging, 'pk', 'sk'),
    ]);
  });

  afterAll(async () => {
    if (admin === undefined) return;
    await Promise.all(
      Object.values(tables).map((TableName) => admin!.send(new DeleteTableCommand({ TableName }))),
    );
    admin.destroy();
    admin = undefined;
  });

  it('creates, reads, updates, and deletes through IDataSource', { skip: skipReal }, async () => {
    const { adapter, source } = await connectedSource('Crud', mapping(tables.crud, 'id'));
    try {
      await expect(source.create({ id: 'one', name: 'first' })).resolves.toEqual({
        id: 'one',
        name: 'first',
      });
      await expect(source.findById('one')).resolves.toEqual({ id: 'one', name: 'first' });
      await expect(source.update('one', { name: 'second' })).resolves.toEqual({
        id: 'one',
        name: 'second',
      });
      await expect(source.findById('one')).resolves.toEqual({ id: 'one', name: 'second' });
      await expect(source.delete('one')).resolves.toBe(true);
      await expect(source.findById('one')).resolves.toBeNull();
    } finally {
      await adapter.disconnect();
    }
  });

  it('answers a repository key of the wrong type with a 400', { skip: skipReal }, async () => {
    const { adapter } = await connectedSource('Crud', mapping(tables.crud, 'id'));
    try {
      const repository = new DatabaseService(
        adapter,
        (e) => adapter.createDataSource(e),
        'dynamodb',
      ).getRepository<{ id: string; name: string }, EntityKey>('Crud');
      for (const key of [1, { id: 1 }]) {
        for (const run of [
          () => repository.findById(key),
          () => repository.update(key, { name: 'x' }),
          () => repository.delete(key),
          () => repository.updateWhere!(key, { name: 'a' }, { name: 'x' }),
          () => repository.deleteWhere!(key, { name: 'a' }),
        ]) {
          await expect(run()).rejects.toMatchObject({ name: 'InvalidFieldValueError' });
        }
      }
    } finally {
      await adapter.disconnect();
    }
  });

  it(
    'keeps a duplicate original and does not create a missing update',
    { skip: skipReal },
    async () => {
      const { adapter, source } = await connectedSource('Crud', mapping(tables.crud, 'id'));
      try {
        await source.create({ id: 'duplicate', name: 'original' });
        await expect(source.create({ id: 'duplicate', name: 'replacement' })).rejects.toThrow(
          /already exists/i,
        );
        await expect(source.findById('duplicate')).resolves.toEqual({
          id: 'duplicate',
          name: 'original',
        });
        await expect(source.update('missing', { name: 'ghost' })).rejects.toThrow(
          /does not exist/i,
        );
        await expect(source.findById('missing')).resolves.toBeNull();
      } finally {
        await adapter.disconnect();
      }
    },
  );

  it(
    'walks sparse filtered pages in their exact [1, 0, 1, 0] server-page shape',
    {
      skip: skipReal,
    },
    async () => {
      const { adapter, source } = await connectedSource(
        'Sparse',
        mapping(tables.sparse, 'pk', 'sk'),
        1,
      );
      try {
        for (let number = 1; number <= 10; number += 1) {
          await source.create({
            pk: 'sparse',
            sk: String(number).padStart(3, '0'),
            visible: number === 1 || number === 8,
          });
        }
        const sizes: number[] = [];
        const ids: string[] = [];
        let cursor: string | undefined;
        do {
          const page = await findPage(
            source,
            query({
              where: { pk: 'sparse' },
              limit: 3,
              ...(cursor === undefined ? {} : { cursor }),
              filter: { type: 'comparison', field: 'visible', operator: 'eq', value: true },
            }),
          );
          sizes.push(page.rows.length);
          ids.push(...page.rows.map((row) => String(row.sk)));
          cursor = page.nextCursor ?? undefined;
        } while (cursor !== undefined);
        expect(sizes).toEqual([1, 0, 1, 0]);
        expect(ids).toEqual(['001', '008']);
      } finally {
        await adapter.disconnect();
      }
    },
  );

  it(
    'keeps a stable complete order across equal GSI sort-key tie values',
    { skip: skipReal },
    async () => {
      const { adapter, source } = await connectedSource(
        'Gsi',
        mapping(tables.gsi, 'pk', 'sk', {
          indexes: { byCustomer: { partitionKey: 'customerId', sortKey: 'createdAt' } },
        }),
      );
      try {
        for (const number of [1, 2, 3]) {
          await source.create({
            pk: `tie-order-${number}`,
            sk: `tie-line-${number}`,
            customerId: 'tie-customer',
            createdAt: '2024-01-01T00:00:00.000Z',
            tie: 'same',
          });
        }
        const found = await source.findAll(
          query({ where: { customerId: 'tie-customer' }, orderBy: { createdAt: 'asc' } }),
        );
        const repeated = await source.findAll(
          query({ where: { customerId: 'tie-customer' }, orderBy: { createdAt: 'asc' } }),
        );
        expect([...found.map((row) => String(row.pk))].sort()).toEqual([
          'tie-order-1',
          'tie-order-2',
          'tie-order-3',
        ]);
        expect(repeated.map((row) => row.pk)).toEqual(found.map((row) => row.pk));
        expect(found.map((row) => row.tie)).toEqual(['same', 'same', 'same']);
      } finally {
        await adapter.disconnect();
      }
    },
  );

  it('retrieves an item collection using its mapped key columns', { skip: skipReal }, async () => {
    const { adapter, source } = await connectedSource(
      'Collection',
      mapping(tables.collection, 'customerId', 'itemKey'),
    );
    try {
      await source.create({ customerId: 'customer-1', itemKey: 'PROFILE', kind: 'profile' });
      await source.create({ customerId: 'customer-1', itemKey: 'ORDER#001', kind: 'order' });
      await source.create({ customerId: 'customer-1', itemKey: 'ORDER#002', kind: 'order' });
      const rows = await source.findAll(
        query({ where: { customerId: 'customer-1' }, orderBy: { itemKey: 'asc' } }),
      );
      expect(rows.map((row) => row.itemKey)).toEqual(['ORDER#001', 'ORDER#002', 'PROFILE']);
      await expect(
        source.findById({ customerId: 'customer-1', itemKey: 'PROFILE' }),
      ).resolves.toMatchObject({ kind: 'profile' });
    } finally {
      await adapter.disconnect();
    }
  });

  it(
    'filters nested fields and declared dates while rejecting an undeclared date',
    {
      skip: skipReal,
    },
    async () => {
      const { adapter, source } = await connectedSource(
        'Dates',
        mapping(tables.dates, 'id', undefined, { dateAttributes: { createdAt: 'iso' } }),
      );
      try {
        await source.create({
          id: 'old',
          profile: { address: { city: 'Pune' } },
          createdAt: new Date('2024-01-01T00:00:00.000Z'),
        });
        await source.create({
          id: 'new',
          profile: { address: { city: 'Pune' } },
          createdAt: new Date('2024-02-01T00:00:00.000Z'),
        });
        const rows = await source.findAll(
          query({
            filter: {
              type: 'and',
              filters: [
                {
                  type: 'comparison',
                  field: ['profile', 'address', 'city'],
                  operator: 'eq',
                  value: 'Pune',
                },
                {
                  type: 'comparison',
                  field: 'createdAt',
                  operator: 'gte',
                  value: new Date('2024-01-15T00:00:00.000Z'),
                },
              ],
            },
          }),
        );
        expect(rows.map((row) => row.id)).toEqual(['new']);
        await expect(
          source.findAll(
            query({
              filter: {
                type: 'comparison',
                field: 'undeclaredDate',
                operator: 'gte',
                value: new Date('2024-01-01T00:00:00.000Z'),
              },
            }),
          ),
        ).rejects.toThrow(/undeclaredDate/);
      } finally {
        await adapter.disconnect();
      }
    },
  );

  it(
    'carries all four GSI and table key values through a two-page cursor walk',
    {
      skip: skipReal,
    },
    async () => {
      const gsiMapping = mapping(tables.gsi, 'pk', 'sk', {
        indexes: { byCustomer: { partitionKey: 'customerId', sortKey: 'createdAt' } },
      });
      const { adapter, source } = await connectedSource('Gsi', gsiMapping, 1);
      try {
        for (let number = 1; number <= 4; number += 1) {
          await source.create({
            pk: `order-${number}`,
            sk: `line-${number}`,
            customerId: 'customer-1',
            createdAt: `2024-01-0${number}T00:00:00.000Z`,
          });
        }
        const first = await findPage(
          source,
          query({ where: { customerId: 'customer-1' }, orderBy: { createdAt: 'asc' }, limit: 3 }),
        );
        expect(first.rows).toHaveLength(3);
        expect(first.nextCursor).not.toBeNull();
        const decoded = decodeCursor(first.nextCursor!);
        expect(decoded).not.toBeNull();
        if (decoded === null) throw new Error('Expected a DynamoDB GSI cursor.');
        expect(decoded.keyValues).toHaveLength(4);
        const second = await findPage(
          source,
          query({
            where: { customerId: 'customer-1' },
            orderBy: { createdAt: 'asc' },
            limit: 3,
            cursor: first.nextCursor!,
          }),
        );
        expect(second.rows).toHaveLength(1);
        expect(second.nextCursor).toBeNull();
      } finally {
        await adapter.disconnect();
      }
    },
  );

  it('counts through DynamoDB Local pages beyond one megabyte', { skip: skipReal }, async () => {
    const { adapter, source } = await connectedSource('Count', mapping(tables.count, 'pk', 'sk'));
    try {
      const wide = 'x'.repeat(40_000);
      for (let number = 0; number < 30; number += 1) {
        await source.create({ pk: 'wide', sk: String(number).padStart(3, '0'), wide });
      }
      await expect(source.count({ pk: 'wide' })).resolves.toBe(30);
    } finally {
      await adapter.disconnect();
    }
  });

  it(
    'flushes deferred transaction writes on commit and sends none on rollback',
    {
      skip: skipReal,
    },
    async () => {
      const entityMapping = mapping(tables.transaction, 'id');
      const adapter = adapterFor('Transaction', entityMapping);
      await adapter.connect();
      try {
        const committed = await adapter.beginTransaction();
        const committedSource = committed.createDataSource('Transaction');
        await committedSource.create({ id: 'commit', value: 1 });
        await committed.commit();
        await expect(
          adapter.createDataSource('Transaction').findById('commit'),
        ).resolves.toMatchObject({ value: 1 });
        const rolledBack = await adapter.beginTransaction();
        await rolledBack.createDataSource('Transaction').create({ id: 'rollback', value: 2 });
        await rolledBack.rollback();
        await expect(
          adapter.createDataSource('Transaction').findById('rollback'),
        ).resolves.toBeNull();
      } finally {
        await adapter.disconnect();
      }
    },
  );

  it(
    'a duplicate key reaches the caller as DuplicateKeyError, directly and at commit',
    {
      skip: skipReal,
    },
    async () => {
      const entityMapping = mapping(tables.transaction, 'id');
      const adapter = adapterFor('Transaction', entityMapping);
      await adapter.connect();
      const service = new DatabaseService(adapter, (e) => adapter.createDataSource(e), 'dynamodb');
      try {
        const repo = service.getRepository('Transaction');
        await repo.create({ id: 'dup', value: 1 });

        const direct = await repo.create({ id: 'dup', value: 2 }).catch((e: unknown) => e);
        expect(direct).toBeInstanceOf(DuplicateKeyError);
        expect((direct as DuplicateKeyError).entity).toBe('Transaction');
        expect(((direct as Error).cause as Error).name).toBe('ConditionalCheckFailedException');

        // In a transaction the guard fails at TransactWriteItems, which DynamoDB
        // reports as a cancellation with one reason per write.
        const atCommit = await service
          .transaction(async (uow) => {
            const scoped = uow.getRepository('Transaction');
            await scoped.create({ id: 'dup-tx-fresh', value: 3 });
            await scoped.create({ id: 'dup', value: 4 });
          })
          .catch((e: unknown) => e);
        expect(atCommit).toBeInstanceOf(DuplicateKeyError);
        expect(((atCommit as Error).cause as Error).name).toBe('TransactionCanceledException');
        // The transaction is atomic: the fresh write did not land either.
        await expect(repo.findById('dup-tx-fresh')).resolves.toBeNull();
        await expect(repo.findById('dup')).resolves.toMatchObject({ value: 1 });
      } finally {
        await service.close();
      }
    },
  );

  it(
    'reports Query and Scan choices through the public logQueries service seam',
    {
      skip: skipReal,
    },
    async () => {
      const logger = new CapturingLogger();
      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          loggerPlugin(logger),
          DatabasePlugin({
            type: 'dynamodb',
            options: {
              endpoint,
              region,
              credentials,
              logQueries: true,
              entities: { Logged: mapping(tables.logging, 'pk', 'sk') },
            },
          }),
        ],
      });
      await app.start();
      try {
        const database = app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
        const repository = database.getRepository<
          { pk: string; sk: string; colour: string },
          { pk: string; sk: string }
        >('Logged');
        await repository.create({ pk: 'one', sk: 'a', colour: 'blue' });
        await repository.findAll({ where: { pk: 'one' } });
        await repository.findAll({
          filter: { type: 'comparison', field: 'colour', operator: 'eq', value: 'blue' },
        });
        const paths = logger.entries
          .filter((entry) => entry.message === '[Logged] findAll')
          .map((entry) => entry.metadata?.accessPath);
        expect(paths).toEqual(['Query', 'Scan']);
      } finally {
        await app.stop();
      }
    },
  );
});

// ---------------------------------------------------------------------------
// M90f (X38-1/X35-2) — the classified statuses come from REAL driver signals.
// Measured against DynamoDB Local: a connect refusal surfaces as the BARE net
// error (`name` still "Error", `code: "ECONNREFUSED"`), which is why the
// classifier reads the errno string and the `TimeoutError`/`NetworkingError`
// names are only its fallback. **`TransactionConflictException` was NOT
// reproducible against DynamoDB Local** — two concurrent deferred commits on
// one item resolved serially with no refusal — so the conflict arm for this
// backend stays documented-unverified (the M30b/M52 precedent) and is not
// asserted here.
// ---------------------------------------------------------------------------

describe('DynamoAdapter — classified statuses (X35-2)', () => {
  it('a client pointed at a CLOSED endpoint answers DatabaseUnavailableError', async () => {
    // Needs no backend: the driver's own connect refusal IS the signal.
    const closed = new DynamoAdapter({
      endpoint: 'http://127.0.0.1:1',
      region,
      credentials,
      entities: { Order: { table: table('closed'), partitionKey: 'id' } },
    });
    await closed.connect();
    const service = new DatabaseService(closed, (e) => closed.createDataSource(e), 'dynamodb');
    try {
      const error = await service
        .getRepository('Order')
        .findAll({})
        .then(
          () => undefined,
          (e: unknown) => e,
        );
      expect(error).toBeInstanceOf(DatabaseUnavailableError);
      // The SDK's own diagnostic — the errno string — survives as `cause`.
      expect((error as { cause?: { code?: string } }).cause?.code).toBe('ECONNREFUSED');
    } finally {
      await service.close();
    }
  });
});

// ---------------------------------------------------------------------------
// A frozen store: the adapter talks to DynamoDB Local through a TCP relay that
// stops forwarding while keeping every socket open, so a call hangs exactly as
// it would on a hung backend. The container itself is never touched.
// ---------------------------------------------------------------------------

/** The bound every outage cell configures, in milliseconds. */
const OUTAGE_BOUND_MS = 1000;
/** Allowed slack past the bound for the SDK to unwind the aborted request. */
const OUTAGE_SLACK_MS = 1000;

describe('DynamoAdapter behind a frozen relay (guarded)', () => {
  it(
    'SDK requestTimeout with the plugin bound disabled serves 504 with reason bound',
    { skip: skipReal, timeout: 15_000 },
    async () => {
      const relay = await startFrozenRelay(relayTarget(endpoint));
      const adapter = new DynamoAdapter({
        endpoint: `http://${relay.host}:${relay.port}`,
        region,
        credentials,
        requestTimeoutMs: 0,
        clientOptions: {
          maxAttempts: 1,
          requestHandler: { requestTimeout: 200, throwOnRequestTimeout: true },
        },
        entities: { Outage: mapping(outageTables.outage, 'id') },
      });
      const service = new DatabaseService(
        adapter,
        (entity) => adapter.createDataSource(entity),
        'dynamodb',
      );
      try {
        await adapter.connect();
        const repository = service.getRepository('Outage');
        await expect(repository.findById('absent')).resolves.toBeNull();
        relay.freeze();
        const result = await timed(() => repository.findById('absent'));
        expect(result.outcome).toBe('rejected');
        if (result.outcome === 'rejected') {
          expect(result.error).toBeInstanceOf(DatabaseTimeoutError);
          expect(result.error).toHaveProperty('reason', 'bound');
          expect(httpStatusHintOf(result.error)?.status).toBe(504);
          expect((result.error as Error).cause).toHaveProperty('name', 'TimeoutError');
          expect((result.error as Error).cause).toHaveProperty('code', 'ETIMEDOUT');
        }
        expect(result.elapsedMs).toBeLessThan(3_000);
      } finally {
        relay.thaw();
        await cleanupAll([() => service.close(), () => relay.close()]);
      }
    },
  );
  const outageTables = { outage: table('outage'), ready: table('ready') } as const;
  let outageAdmin: DynamoDBClient | undefined;

  // This block provisions its own tables, so it runs alone under a name filter.
  beforeAll(async () => {
    if (skipReal) return;
    outageAdmin = new DynamoDBClient({ endpoint, region, credentials });
    await Promise.all(
      Object.values(outageTables).map((TableName) =>
        outageAdmin!.send(
          new CreateTableCommand({
            TableName,
            BillingMode: 'PAY_PER_REQUEST',
            AttributeDefinitions: [{ AttributeName: 'id', AttributeType: 'S' }],
            KeySchema: [{ AttributeName: 'id', KeyType: 'HASH' }],
          }),
        ),
      ),
    );
  });

  afterAll(async () => {
    if (outageAdmin === undefined) return;
    await Promise.all(
      Object.values(outageTables).map((TableName) =>
        outageAdmin!.send(new DeleteTableCommand({ TableName })),
      ),
    );
    outageAdmin.destroy();
  });

  it(
    'ends a point read, a page, a write and a unit of work with 504 within requestTimeoutMs',
    { skip: skipReal, timeout: 60_000 },
    async () => {
      const relay = await startFrozenRelay(relayTarget(endpoint));
      const adapter = new DynamoAdapter({
        endpoint: `http://${relay.host}:${relay.port}`,
        region,
        credentials,
        requestTimeoutMs: OUTAGE_BOUND_MS,
        entities: { Outage: mapping(outageTables.outage, 'id') },
      });
      const service = new DatabaseService(adapter, (e) => adapter.createDataSource(e), 'dynamodb');
      try {
        await adapter.connect();
        const repository = service.getRepository<{ id: string; value: number }>('Outage');
        await repository.create({ id: 'before', value: 1 });
        await expect(adapter.isHealthy!()).resolves.toBe(true);

        relay.freeze();
        const calls: Readonly<Record<string, () => Promise<unknown>>> = {
          'point read': () => repository.findById('before'),
          page: () => repository.findPage({ limit: 2 }),
          write: () => repository.create({ id: 'during', value: 2 }),
          'unit of work': () =>
            service.transaction(async (uow) => {
              await uow.getRepository<{ id: string; value: number }>('Outage').create({
                id: 'in-unit',
                value: 3,
              });
            }),
        };
        for (const [name, call] of Object.entries(calls)) {
          const settled = await timed(call);
          expect({ name, outcome: settled.outcome }).toEqual({ name, outcome: 'rejected' });
          if (settled.outcome !== 'rejected') continue;
          expect(settled.error, name).toBeInstanceOf(DatabaseTimeoutError);
          expect(httpStatusHintOf(settled.error)?.status, name).toBe(504);
          expect(settled.elapsedMs, name).toBeLessThan(OUTAGE_BOUND_MS + OUTAGE_SLACK_MS);
        }

        // The probe's own bound is min(requestTimeoutMs, 2000): it rejects
        // (unknown) or answers false, never true, and does not outlive it.
        const probe = await timed(() => adapter.isHealthy!());
        expect(probe.outcome === 'resolved' ? probe.value : 'rejected').not.toBe(true);
        expect(probe.elapsedMs).toBeLessThan(OUTAGE_BOUND_MS + 500);

        relay.thaw();
        await expect(repository.findById('before')).resolves.toMatchObject({ value: 1 });
        await expect(adapter.isHealthy!()).resolves.toBe(true);
      } finally {
        relay.thaw();
        await cleanupAll([() => service.close(), () => relay.close()]);
      }
    },
  );

  it(
    'reports /ready as not ready within the indicator bound, and ready again once thawed',
    { skip: skipReal, timeout: 60_000 },
    async () => {
      const relay = await startFrozenRelay(relayTarget(endpoint));
      try {
        const result = await readinessAcrossFreeze(
          relay,
          DatabasePlugin({
            type: 'dynamodb',
            options: {
              endpoint: `http://${relay.host}:${relay.port}`,
              region,
              credentials,
              requestTimeoutMs: OUTAGE_BOUND_MS,
              entities: { Ready: mapping(outageTables.ready, 'id') },
            },
          }),
        );
        expect(result.baseline).toBe(200);
        expect(result.frozen.status).toBe(503);
        expect(result.frozen.elapsedMs).toBeLessThan(2000 + 500);
        expect(['down', 'degraded']).toContain(result.frozenCheck);
        expect(result.recovered).toBe(200);
      } finally {
        await relay.close();
      }
    },
  );
});
