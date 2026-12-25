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

```ts
import { CAPABILITIES } from '@setu-ts/common';
import type { IDatabaseService } from '@setu-ts/database-plugin';

const db = ctx.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
await db.transaction((uow) =>
  uow.getRepository<{ id: string; active: boolean }>('User').update('user-1', { active: false }),
);
```

## Behaviour

- `findById`/`findOne` return `null` if absent.
- Only unit-of-work repositories join the transaction. Nested `db.transaction` joins it too; an
  inner throw marks it rollback-only. Watched outer writes open a transaction or throw
  `OuterWriteInTransactionError` inside one. Ended units and unsupported isolation reject.
- Subscribe to watched writes through `CAPABILITIES.DATA_CHANGES` (`IDataChangeSource` from
  @setu-ts/common). Listener failure rolls back. `CAPABILITIES.TRANSACTION_SCOPE` exposes
  settlement.
- `query` rejects on memory; `migrate` everywhere.
- `updateVersioned` and `deleteVersioned` reject a stale version with `VersionConflictError`.
  Conditional writes in DynamoDB, Cosmos and Bigtable transactions can reject with
  `SerializationConflictError`.

## Other options

- `createDatabaseNotificationStore` backs a durable notification inbox.
- Other types: prisma, drizzle, mongodb, dynamodb, cosmos, bigtable, custom.
- Named instances suffix their capability tokens.
- `createDatabaseTenantRegistry` feeds multi-tenancy.
- `findPage` cursor-pages. Without `orderBy` it follows the key columns, so generated ids come back
  in no useful order: order by a field you set, such as `createdAt`. DynamoDB and Bigtable follow
  their own key order.
- `encryption` encrypts fields; only `blindIndex` equality finds them; change events show
  `'[encrypted]'`.
- `stamps` stamps `createdAt`/`updatedAt` (+`*By` with `actor`) per listed entity; create overwrites
  and update strips creation stamps.
