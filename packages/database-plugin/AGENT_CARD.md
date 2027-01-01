# @setu-ts/database-plugin — repositories and transactions

**Add it:** `setu add database`; register `DatabasePlugin({ type: 'memory' })` or a starter's
`database` option. Provides `CAPABILITIES.DATABASE`.

## Create an entity

```ts
import { CAPABILITIES, type IRouterApi } from '@setu-ts/common';
import type { IDatabaseService } from '@setu-ts/database-plugin';

type User = { id: string; email: string; active: boolean };
export function registerUserRoutes(router: IRouterApi): void {
  router.post('/users', {
    handler: async (ctx) => {
      const db = ctx.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
      const user = await db.getRepository<User>('User').create({
        id: (await ctx.request.json<User>()).id, email: 'a@x.io', active: true,
      });
      return ctx.response.status(201).json(user);
    },
  });
}
```

## Transactions

`db` is the `IDatabaseService` resolved above.

```ts
await db.transaction((uow) =>
  uow.getRepository<{ id: string; active: boolean }>('User').update('user-1', { active: false }),
);
```

## Behaviour

- `findById`/`findOne` return `null` if absent. Type `getRepository` to check field names.
- `where` takes `null`, text, finite numbers, bigints, booleans and instances such as `Date`;
  `undefined`, arrays, objects, Maps, Sets and promises reject with `InvalidQueryError` (400).
- Only unit-of-work repositories join the transaction; nested `db.transaction` joins it too. An
  inner throw, a failed PostgreSQL or CockroachDB statement, or a MySQL deadlock or full lock table
  (`1206`) that the work catches ends it with `TransactionRollbackOnlyError`; an uncaught error is
  rethrown. A watched outer write inside one throws `OuterWriteInTransactionError`.
- Watched writes: `CAPABILITIES.DATA_CHANGES` (`IDataChangeSource`, @setu-ts/common); a listener
  error rolls back. `CAPABILITIES.TRANSACTION_SCOPE` exposes settlement.
- `query` rejects on memory; `migrate` everywhere.
- `updateVersioned`/`deleteVersioned` reject a stale version with `VersionConflictError`; a
  conditional write in a transaction can reject, also at commit, with `SerializationConflictError`.

## Other options

- `createDatabaseNotificationStore` backs a notification inbox; `createDatabaseTenantRegistry` feeds
  multi-tenancy. Named instances suffix their capability tokens.
- Other types: prisma, drizzle, mongodb, dynamodb, cosmos, bigtable, custom. Drizzle takes
  `onClose`, called once after the adapter disconnects, and an empty `drizzleTables` starts; a
  project `setu add database --type drizzle` wrote has both. `stamps` sets `createdAt`/`updatedAt`;
  `encryption` encrypts fields; only `blindIndex` finds them.
- `findPage` cursor-pages, nulls included. Without `orderBy` it follows keys, so order by a field
  you set (DynamoDB: sort key; Bigtable: row key).
