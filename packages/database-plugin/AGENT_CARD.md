# @setu-ts/database-plugin — repositories and transactions

**Add it:** `setu add database`; register `DatabasePlugin({ type: 'memory' })`, or set a starter's
`database` option. Provides `CAPABILITIES.DATABASE` (`IDatabaseService`).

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

## Update in a transaction

```ts
import { CAPABILITIES } from '@setu-ts/common';
import type { IDatabaseService } from '@setu-ts/database-plugin';

const db = ctx.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
await db.transaction(async (uow) => {
  const users = uow.getRepository<{ id: string; active: boolean }>('User');
  await users.update('user-1', { active: false });
});
```

## Behaviour the types do not show

- The memory adapter loses data at exit.
- `findById`/`findOne` return `null` if absent.
- Only unit-of-work repositories write in it; a nested `db.transaction` on the same
  `DatabaseService` joins the caller, and an inner throw fails the outer commit with
  `TransactionRollbackOnlyError`. A watched `db.getRepository()` write opens its own transaction, or
  throws `OuterWriteInTransactionError` inside one. An ended unit of work or unsupported isolation
  level rejects.
- Watched writes emit via `CAPABILITIES.DATA_CHANGES`; a listener rejection rolls back.
- `query` rejects on memory; `migrate` on every adapter.
- DynamoDB/Cosmos/Bigtable calls end at `requestTimeoutMs` (15000, `0` off): 504.
- `/ready`: DynamoDB/Bigtable read `readinessEntity`; Cosmos `database.read()`.
- Saturated pg pool, no clean release in 10 s: not ready.

## Other options

- `type` also: `'prisma'`, `'drizzle'`, `'mongodb'`, `'dynamodb'`, `'cosmos'`, `'bigtable'`,
  `'custom'`.
- `name` names a token; `readiness` checks migrations.
- `createDatabaseTenantRegistry()` feeds multi-tenancy `tenants`.
- `findAll` filters and orders; `findPage` pages by cursor.
- `encryption` encrypts fields; only `blindIndex` equality finds them; change events show
  `'[encrypted]'`.
