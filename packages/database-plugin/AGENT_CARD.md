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

- SQL outboxes need nullable text `baggage` in table and entity.
- Memory data is lost at exit.
- `findById`/`findOne` return `null` if absent.
- Only unit-of-work repositories join the transaction. Nested `db.transaction` joins it too; an
  inner throw marks it rollback-only. Watched outer writes open a transaction or throw
  `OuterWriteInTransactionError` inside one. Ended units and unsupported isolation reject.
- Watched writes emit via `CAPABILITIES.DATA_CHANGES`; a listener rejection rolls back.
- `query` rejects on memory; `migrate` everywhere.
- DynamoDB/Cosmos/Bigtable calls end at `requestTimeoutMs` (15000, `0` off): 504.
- `/ready`: DynamoDB/Bigtable read `readinessEntity`; Cosmos `database.read()`.
- Saturated pg pool, no clean release in 10 s: not ready.

## Other options

- Other types: prisma, drizzle, mongodb, dynamodb, cosmos, bigtable, custom.
- `name` names a token; `readiness`: migrations.
- `createDatabaseTenantRegistry()` feeds multi-tenancy `tenants`.
- `findAll` filters, orders; `findPage` cursor-pages; no `orderBy`: key order (memory: UUIDs;
  DynamoDB scan: none).
- `encryption` encrypts fields; only `blindIndex` equality finds them; change events show
  `'[encrypted]'`.
- `stamps` stamps `createdAt`/`updatedAt` (+`*By` with `actor`) per listed entity; create overwrites
  and update strips creation stamps.
