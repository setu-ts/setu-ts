# @setu-ts/multi-tenancy-plugin

Multi-tenancy: tenant resolution, data isolation, and cache-key scoping. Registers an
`IMultiTenancyService` under `CAPABILITIES.MULTI_TENANCY` (`'multi-tenancy'`) and a tenant
middleware at priority 40.

## Installation

```bash
npm install @setu-ts/multi-tenancy-plugin
# Deno: deno add npm:@setu-ts/multi-tenancy-plugin
```

```typescript
import { MultiTenancyPlugin } from '@setu-ts/multi-tenancy-plugin';
```

## Usage

```typescript
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { MultiTenancyPlugin } from '@setu-ts/multi-tenancy-plugin';
import { CAPABILITIES, type IMultiTenancyService, type IRequestContext } from '@setu-ts/common';

// Your application's own entity — a stand-in so this compiles as written.
interface Order {
  id: string;
  total: number;
}

const app = createApplication({
  plugins: [
    RuntimePlugin(),
    MultiTenancyPlugin({
      resolver: 'subdomain',
      subdomain: { baseDomain: 'example.com' },
      database: 'column-per-tenant',
      required: true,
    }),
  ],
});

// Plugins register during `start()`, so the capability is resolvable only after it.
await app.start({ port: 3000 });

const tenancy = app.services.get<IMultiTenancyService>(CAPABILITIES.MULTI_TENANCY);

// In a route handler the middleware has resolved `ctx.request.tenant` first.
export async function listOrders(ctx: IRequestContext): Promise<readonly Order[]> {
  const orders = tenancy.getRepository<Order, string>(ctx, 'Order');
  return orders.findAll();
}
```

The resolved tenant is also available as `ctx.request.tenant`.

## Resolvers

One name string (`'subdomain'`, `'header'`, `'path'` or `'jwt'`), one custom `ITenantResolver`, or a
readonly array of `ITenantResolver` instances tried in order. Only resolver instances chain: an
array of name strings is refused by the type. At `register()`, every array element must also be an
object with a `resolve` function. An invalid element is refused with its index and the way out: pass
resolver instances, such as `new HeaderResolver()`. An unknown name string is refused with the name
in the error. A single object without a `resolve` function is refused too. These are startup errors;
the application does not start with a chain that can never resolve a tenant.

**The response names the header the tenant came from.** For each resolver it consulted, the
middleware adds the resolver's `varyHeaders` to `Vary`, so a shared cache keeps the tenants' answers
apart. The header resolver names its header, and the JWT resolver names its own unless it is
`Authorization`: a shared cache stores the answer to a request with that header only when the
response says `public`, `s-maxage` or `must-revalidate`. Send those only on responses that are the
same for every tenant, or put the tenant in the URL or host. A custom resolver that reads another
request header should set `varyHeaders: ['x-my-header']`.

**`subdomain` takes an optional `baseDomain`.** With one, it constrains resolution to that domain: a
request for an unrelated host does not resolve a tenant. Without one, the first label of any
multi-label host is the tenant id, and a single-label host such as `localhost` resolves nothing.
Behind a proxy that rewrites `Host`, turn on `trustForwardedHost` in `HttpSecurityPlugin`'s
`ipSecurity` option: the resolver then reads the public host that plugin publishes.

**`path` decodes its segment once**, so `/acme%20west/orders` names the tenant `acme west`. A
segment that cannot be decoded names no tenant.

**A resolver that throws answers `503` (`Tenant Resolver Unavailable`)**, with `required: false`
too, and later resolvers are not asked. The failure is logged. Return `none()` when the request
names no tenant, and return `null` from `jwt.decode` for a token it cannot read.

**`header.name` and `jwt.headerName` must be HTTP header names.** Any other text is refused at
start.

**`jwt` reads an UNVERIFIED claim** — the tenant id comes from a token whose signature nobody has
checked, so a client can mint a token naming any tenant. Use it only alongside authentication
middleware which separately verifies the token (e.g. `AuthPlugin`). A `register()` warning fires
whenever the resolved chain contains a `JwtResolver`. A claim that is a non-empty string names the
tenant as given; a safe whole number of at least `0`, other than `-0`, becomes its decimal text. Any
other claim value names no tenant. `jwt.decode` may return a promise; it is awaited.

## Tenant from the signed-in principal

Use a custom `ITenantResolver` when the tenant must come from a verified principal rather than the
built-in resolver's unverified JWT decode. Register it above passive authentication's priority 300,
for example 310:

```typescript
import { none, some, type ITenantResolver } from '@setu-ts/common';
import { MultiTenancyPlugin } from '@setu-ts/multi-tenancy-plugin';

const resolver: ITenantResolver = {
  resolve(request) {
    const tenantId = request.user?.claims?.tenantId;
    return Promise.resolve(typeof tenantId === 'string' ? some({ id: tenantId }): none());
  },
};
const tenancy = MultiTenancyPlugin({ resolver, middlewarePriority: 310, required: true });
```

Compose `tenancy` with `AuthPlugin` configured to verify credentials. Everything before 310 sees no
tenant: localization's `tenantLocale` at 45, and any cache, rate-limit or feature-flag lookup in the
40–310 band cannot use it. Move dependent readers after resolution or use them per route. See
[session tenant binding](https://github.com/setu-ts/setu-ts/blob/main/packages/session-plugin/README.md#tenant-binding)
for the session check that also handles late resolution.

### Identity bound to the tenant

Resolving a tenant does not by itself stop one tenant's identity acting on another tenant's host.
Bind each credential to it:

- **Bearer tokens.** Set `tenantClaim` on auth-plugin's `jwt` option and on each `issuers` entry. A
  token whose verified claim differs from the request's tenant is then refused, and so is a token
  carrying the claim on a request with no tenant. So the tenant must be resolved before
  authentication runs (priority 300); the built-in resolvers run at 40. Do not combine `tenantClaim`
  with the principal-derived resolver at priority 310 above: it resolves after authentication, so
  every bound token would be refused. See auth-plugin's
  [Binding tokens to the tenant](https://setu-ts.dev/docs/auth-tokens/#binding-tokens-to-the-tenant).
- **Password sign-in.** `local.verify(identifier, secret, request)` and
  `verifyCredentials(credentials, request)` receive the request. Pass `ctx.request` and look the
  user up by `(request.tenant.id, identifier)`. A lookup by email alone lets a user of one tenant
  sign in on another tenant's host, and the session is then sealed to that host's tenant while
  carrying the other tenant's principal.
- **API keys.** `apiKey.validate(key, request)` receives the request: look the key up within
  `request.tenant`. `tenantClaim` does not cover API keys.
- **Sessions.** The session plugin's tenant binding, on by default, seals each session to the tenant
  that created it. It compares only when both the session and the request carry a tenant, and
  `tenantBinding: false` turns it off.

<!-- version:history -->

`ITenantRepository` offers `findAll()`, `findById`, `find(filter)`, `create`, `update`, and
`delete`, plus `updateWhere(id, where, data)` and `deleteWhere(id, where)` when the configured store
supports conditional writes (the shipped memory store and `createDatabaseTenantDataStore()` both do,
since 0.12.0). Those combine your `where` with the tenant into one precondition, so
`updateVersioned(tenantRepository, id, version, data)` from `@setu-ts/database-plugin` gives
optimistic locking on the tenant path; a `where` naming the tenant column is refused. `find` on a
`createDatabaseTenantDataStore()` store takes field names and plain values to compare; an operator
or an object answers `400`, as on a plain repository. It has no paging, ordering or
expression-filter options. For those, use `IDatabaseService` repositories and scope every operation
to the verified tenant yourself:

- **Reads:** filter on the tenant column (`findOne({ where: { id, tenantId } })`), never
  `findById(id)` with a client-supplied id.
- **Writes:** use `updateWhere(id, { tenantId }, data)` and `deleteWhere(id, { tenantId })`, which
  apply only while the stored row still carries that tenant. Key-only `update(id, data)` and
  `delete(id)` select by key alone, so a client-supplied id can reach another tenant's row — putting
  the tenant column in `data` does not prevent that.
- Where a data source lacks conditional writes (the call rejects with `conditional-write`), do not
  fall back to a key-only write or to a read-then-write ownership check, which races a concurrent
  delete-and-recreate. Isolate the tenant's data physically instead (a schema or database per
  tenant).

## Isolation strategies

A strategy NAMES the isolation an `ITenantDataStore` is expected to implement — selecting one does
not by itself create schemas or databases. The shipped `MemoryTenantDataStore` partitions by the
name the strategy derives, so all three isolate correctly on it (`SchemaPerTenant` refuses an id
that cannot form a schema name with `TenantSchemaNameRefusedError`), and a store may ignore
isolation metadata entirely (see `ITenantDataStore.useIsolation`).

The shipped database bridge, `createDatabaseTenantDataStore` from `@setu-ts/database-plugin`, is the
one store told the strategy over a real backend, and it serves all three arms. A strategy the bridge
cannot serve in its current configuration throws `TenantStoreStrategyUnsupportedError` at startup,
naming the supported pair — a silent accept would be a store that claims isolation it does not
deliver.

| `database`              | Strategy names                             | What the bridge does                                                                  |
| ----------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------- |
| `'column-per-tenant'`   | a tenant column on shared tables (default) | conjoins the tenant column to every read, stamps it on every write                    |
| `'schema-per-tenant'`   | a per-tenant schema                        | runs every operation in a transaction whose first statement binds the tenant's schema |
| `'database-per-tenant'` | a per-tenant database                      | runs every operation on the tenant's own connected service                            |

You may also pass a custom `ITenantIsolationStrategy`.

A **`register()` warning** fires when a non-`'column-per-tenant'` strategy is selected and no
`dataStore` is injected: the default memory store cannot deliver physical isolation, so the
selection is flagged rather than silently logical-only.

### Schema per tenant

`new SchemaPerTenant()` names each tenant's schema by concatenating its prefix (default `'tenant_'`)
and the tenant id. The default strategy refuses a derivation it cannot use: a tenant id whose
derived name would fail the schema-name grammar `^[a-z_][a-z0-9_]{0,62}$` — a dash, a UUID — or an
empty id throws the exported `TenantSchemaNameRefusedError`, answered `404 Not Found`, before any
database call; the message names the grammar and never the id or the derived name. A prefix that
cannot start a valid name throws `TypeError` at construction: it must be empty or match
`^[a-z_][a-z0-9_]*$` and be at most 62 characters, leaving room for the id to complete a name. With
this strategy, a static `tenants` list holding such an id is refused at start. An application's own
`ITenantIsolationStrategy` that returns a bad name is still caught by the database tenant data
store's `TypeError` guard — a server fault, a masked `500` — which is why the default strategy
refuses here. The bridge runs every tenant operation inside a transaction whose FIRST statement is
`SET LOCAL search_path TO "<schema>"` on the transaction's OWN connection, and neither stamps nor
filters a tenant column: the rows live in the tenant's own schema. `SET LOCAL` ends with the
transaction, so a pooled connection never carries a tenant's search path to the next request — the
statement lives and dies with the transaction, never with the connection, which is what makes the
arm work behind a transaction-mode pooler.

The arm needs Drizzle on PostgreSQL. A store over another adapter throws
`TenantStoreStrategyUnsupportedError`
(`'schema' isolation needs Drizzle on PostgreSQL, or the databases option`) when the plugin adopts
the strategy, and a Drizzle transaction that cannot run a transaction-scoped statement — a
non-PostgreSQL dialect — is refused by name at the first statement instead. The default strategy
refuses the name first, so the database tenant store's own check guards the name an application's
OWN strategy produces: it checks it against the grammar `^[a-z_][a-z0-9_]{0,62}$` — a lowercase
letter or underscore first, then lowercase letters, digits and underscores, at most 63 characters —
BEFORE any database call, and refuses with `TypeError` before any statement runs. A name that
matches is always double-quoted into the statement: a schema name is never interpolated into SQL
raw.

**One transaction serves one tenant's schema.** The first tenant operation on a unit of work binds
it with `SET LOCAL`; a later operation for the same schema issues nothing, and one for a DIFFERENT
schema throws `TenantSchemaConflictError` and runs nothing.

```typescript
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import {
  createDatabaseTenantDataStore,
  createDrizzleDatabase,
  DatabasePlugin,
} from '@setu-ts/database-plugin';
import { MultiTenancyPlugin, SchemaPerTenant } from '@setu-ts/multi-tenancy-plugin';

const pool = new Pool({ connectionString: process.env['DATABASE_URL']! });
const app = createApplication({
  plugins: [
    RuntimePlugin(),
    DatabasePlugin({
      type: 'drizzle',
      options: {
        drizzleInstance: createDrizzleDatabase(drizzle(pool), (db, work) => db.transaction(work)),
        drizzleTables: { User: users },
      },
    }),
    MultiTenancyPlugin({
      resolver: 'header',
      database: new SchemaPerTenant(),
      dataStore: createDatabaseTenantDataStore(),
    }),
  ],
});
await app.start({ port: 3000 });
```

### Database per tenant

`new DatabasePerTenant()` names each tenant's database; its prefix also defaults to `'tenant_'`. The
bridge takes a `databases` factory — `(tenantId) => DatabasePluginOptions`, the framework never
builds a connection string — and runs every tenant operation on that tenant's own connected service,
again with no tenant column: the rows live in the tenant's own database.

Opening a tenant database has no time limit of its own. Set the driver's connection timeout (for
`pg`, `connectionTimeoutMillis`, which is off by default). A connection attempt that never answers
keeps its slot.

```typescript
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import {
  createDatabaseTenantDataStore,
  DatabasePlugin,
  type DatabasePluginOptions,
} from '@setu-ts/database-plugin';
import { DatabasePerTenant, MultiTenancyPlugin } from '@setu-ts/multi-tenancy-plugin';

// The application builds each tenant's options — from its own configuration or
// secret store. The memory arm stands in for a connection here so this compiles
// as written; every arm of DatabasePluginOptions works in this position.
const databases = (tenantId: string): DatabasePluginOptions => ({ type: 'memory' });

const app = createApplication({
  plugins: [
    RuntimePlugin(),
    DatabasePlugin({ type: 'memory' }),
    MultiTenancyPlugin({
      resolver: 'header',
      database: new DatabasePerTenant(),
      dataStore: createDatabaseTenantDataStore({ databases, maxOpen: 4 }),
    }),
  ],
});
await app.start({ port: 3000 });
```

The pool holds at most `maxOpen` per-tenant services open (default 16; not an integer >= 1 throws
`RangeError` when `createDatabaseTenantDataStore` is called, and `maxOpen` without `databases`
throws `TypeError`). The bound counts services that are building, open, and still closing. When a
tenant without a service arrives at the bound:

- It waits in line, in order of arrival; every request of one tenant shares one place and one build.
- The pool closes the least recently used idle service to make room, once that service has been open
  for `minOpenMs` (default 100; an integer from 0 to 2147483647, `0` closes at once). A service in
  use is never closed.
- When every service is in use and nothing is closing or building, the extra one is built past
  `maxOpen`; the pool returns to the bound as services become idle and old enough.
- The wait for a slot lasts at most `acquireTimeoutMs` (default 30 000; an integer from 1 to
  2147483647). Past it the request gets `DatabaseUnavailableError` with `reason: 'pool-saturated'`,
  a 503 naming `maxOpen` and `acquireTimeoutMs`, never the tenant id.
- On Cloudflare Workers, `acquireTimeoutMs` also limits the wait for a database that another request
  is opening; a wait for a slot counts too. Past it the request gets `DatabaseUnavailableError` with
  `reason: 'unreachable'`, a 503.
- A close that has run for a second no longer counts as a slot about to come free: the pool closes
  another idle service instead. So one stuck `onClose` costs one slot.
- After a close has hung, the pool closes one service at a time for new tenants until a close
  finishes. After two in a row have hung, it closes nothing for them until the older one has run for
  10 seconds or a close finishes. Once more than half of `maxOpen` (rounded up) have hung in a row,
  or hung closes hold every slot, it closes nothing more for them until a close finishes, and logs a
  warning, at most once a minute. Meanwhile tenants with an open service are served, and others wait
  until `acquireTimeoutMs`. A close counts as hung only after a second, so tenants that arrive
  together before then can still cost one open service each, and a pool of 3 or fewer can lose every
  service to one waiting tenant.

A number outside its range throws `RangeError` when `createDatabaseTenantDataStore` is called, and
each option needs `databases`.

On Cloudflare Workers, pass `waitUntil` to `RuntimePlugin`, as generated projects do, so that a
service can finish opening, and a slot can be freed, after the request that needed it.

**Size `maxOpen` for the tenants active at the same time.** With more active tenants than that, the
pool closes one service to open the next, and every switch is a new database connection. `minOpenMs`
limits how often that happens, at the price of a longer wait for tenants without a service; with
`0`, a busy process can use up its local ports and requests fail. When the pool closes more than
`maxOpen` services within a minute it logs one warning for that minute, naming the bound and the
count. A tenant in steady use can still lose its service when every other one is in use or closing,
and a tenant database that refuses connections is tried again on each request. The pool is for
long-running processes, not for Workers.

A tenant's first use builds and connects its service through the same one construction path
`DatabasePlugin` itself uses; concurrent first uses for one tenant share that ONE build, and a
failed build is retried by the next call, whose error propagates unchanged. Each open service
carries its own pool, so connections follow `maxOpen` times that arm's pool size — not a hard
ceiling, since the all-leased overshoot above builds past `maxOpen`, and only when each service's
close actually ends its pool. The Prisma and Mongo adapters close their connections on close; the
Drizzle adapter's `disconnect()` does not end the pool it was built over, so there the application
ends the pool it built in `onClose(tenantId, options)`.

`onClose` runs after a tenant's service has closed — on eviction, on `close()`, for a build
`close()` waited for, and for a build that failed after `databases(tenantId)` returned its options,
the build's own error being rethrown once the callback settles — with the tenant id and the exact
options object `databases(tenantId)` returned for that build; a throw or rejection is logged as a
warning and never propagates. An eviction's close can overlap a new build of the same tenant, so key
any per-tenant resource by that `options` object, never by the tenant id. It needs `databases` and
must be a function — each a `TypeError` when `createDatabaseTenantDataStore` is called:

```typescript
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { pgTable, text } from 'drizzle-orm/pg-core';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import {
  createDatabaseTenantDataStore,
  createDrizzleDatabase,
  DatabasePlugin,
  type DatabasePluginOptions,
} from '@setu-ts/database-plugin';
import { DatabasePerTenant, MultiTenancyPlugin } from '@setu-ts/multi-tenancy-plugin';

const users = pgTable('users', { id: text('id'), email: text('email') });

// The application builds each tenant's own pool and remembers it under the
// options object it returned, so `onClose` can end that pool once the tenant's
// service closes. Keyed by tenant id this would be wrong: an eviction's close
// can still be running when the same tenant is built again, and the late
// `onClose` would end the new build's live pool.
const pools = new WeakMap<DatabasePluginOptions, Pool>();

const databases = (tenantId: string): DatabasePluginOptions => {
  const pool = new Pool({
    connectionString: `postgres://localhost:5432/${encodeURIComponent(tenantId)}`,
  });
  const options: DatabasePluginOptions = {
    type: 'drizzle',
    options: {
      drizzleInstance: createDrizzleDatabase(drizzle(pool), (db, work) => db.transaction(work)),
      drizzleTables: { User: users },
    },
  };
  pools.set(options, pool);
  return options;
};

const app = createApplication({
  plugins: [
    RuntimePlugin(),
    DatabasePlugin({ type: 'memory' }),
    MultiTenancyPlugin({
      resolver: 'header',
      // The fixed list keeps every resolvable id inside the database arm's
      // grammar; an unlisted id is refused 404 before any handler runs.
      tenants: ['acme', 'globex'],
      database: new DatabasePerTenant(),
      dataStore: createDatabaseTenantDataStore({
        databases,
        maxOpen: 4,
        // The Drizzle adapter does not end the pool on close, so the application
        // does here — without it a closed service keeps its connections. The callback
        // receives the exact options object, so the pool is keyed by it, never by
        // tenant id; a throw is warned, never thrown.
        onClose: (_tenantId, options): void => {
          void pools.get(options)?.end();
        },
      }),
    }),
  ],
});
await app.start({ port: 3000 });
```

The database arm refuses a tenant id that is not a string matching `^[A-Za-z0-9_-]{1,128}$` —
letters, digits, underscores and hyphens, 1 to 128 characters — with the exported
`TenantIdRefusedError`, answered `404 Not Found` — the same status the registry answers
`Unknown Tenant` with by default — naming the grammar and never echoing the id, BEFORE
`databases(tenantId)` runs and before any entry, LRU slot or `onClose` call, the way the schema arm
checks its names. A registry does not map an id from outside that grammar into it:
`createDatabaseTenantRegistry` finds the row whose `idField` equals the requested id and answers
with that row's own id, so an unknown id is `404 Unknown Tenant` before the database arm ever sees
it (see [Which tenants exist](#which-tenants-exist)). An app that must accept an id outside the
grammar — an email address or a dotted name — writes its own `ITenantRegistry` answering a canonical
id inside it. The recipe's fixed list keeps every resolvable id inside the grammar, and the
connection string encodes the id (`encodeURIComponent`) rather than interpolating it raw.

A per-tenant `DatabasePluginOptions` carrying `encryption` throws `TypeError` before any build:
per-tenant keyrings are out of scope. Shutdown `close()`s every open service and refuses later use.

Per-tenant services emit data changes through the application's `CAPABILITIES.DATA_CHANGES` registry
when `DatabasePlugin` provides it, inside a transaction on the tenant's own service; without a
registered source they are built without hooks and emit nothing.

Passing `databases` also makes `'schema-per-tenant'` the DATABASE arm — one client per tenant
schema, which is how Prisma serves schemas — and leaves `'column-per-tenant'` with no meaning beside
it, so that selection is refused too. A unit of work cannot join this arm at all: `withUnitOfWork`
refuses by name, because a unit of work spans one database — use the tenant's own service.

### Provisioning a tenant

Neither arm creates schemas or databases for you: the strategy only tells the bridge how to route.
Provision each tenant before its first write:

1. Create the tenant's schema or database with the project's migration tooling — the same tooling
   that runs every other migration — and apply the entity tables to it.
2. Add the tenant to the registry (`tenants`), so requests resolve to it and an unknown id is
   refused before any handler runs (see [Which tenants exist](#which-tenants-exist)).

```sql
-- Schema arm: one schema per tenant (the strategy's prefix + the tenant id).
CREATE SCHEMA "tenant_acme";

-- Database arm: one database per tenant.
CREATE DATABASE tenant_acme;
```

## Transactions

Pass the unit of work as the third argument to `getRepository` or `getRepositoryFor`, and the tenant
repository joins that transaction:

```typescript
import { CAPABILITIES } from '@setu-ts/common';
import type { IMultiTenancyService, IRequestContext } from '@setu-ts/common';
import type { IDatabaseService } from '@setu-ts/database-plugin';

export async function placeOrder(ctx: IRequestContext): Promise<void> {
  const db = ctx.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
  const tenancy = ctx.services.get<IMultiTenancyService>(CAPABILITIES.MULTI_TENANCY);
  await db.transaction(async (uow) => {
    await tenancy.getRepository(ctx, 'Order', uow).create({ id: 'o-1', total: 40 });
    await tenancy.getRepository(ctx, 'OrderLine', uow).create({ id: 'l-1', orderId: 'o-1' });
  });
}
```

Both writes commit or roll back together, and each keeps every tenant guard: in the column arm the
tenant column is stamped on create and stripped from updates, and another tenant's row is never
read, updated or deleted; in the schema and database arms the row lives in the tenant's own schema
or database, so a plain repository call IS the isolation. Only a store with `withUnitOfWork` can
join a transaction. `createDatabaseTenantDataStore` has it — except in the
[database arm](#database-per-tenant), which refuses a unit of work because it spans one database.
`MemoryTenantDataStore` does not have it, so passing a unit of work with it throws
`TenantUnitOfWorkUnsupportedError` (status hint 500). On a deferred-write transaction (Cloudflare
D1) writes are buffered until commit, so a read or an update inside the transaction does not see a
row the same transaction created. When such a transaction's row belongs to another tenant by the
commit, the commit throws `SerializationConflictError` (`409`) and saves nothing.

## Which tenants exist

Without `tenants`, any id a resolver returns is the tenant — a typo looks like an empty site and
anyone can mint tenants. With it, the middleware checks the first resolved id before the request
carries it:

```typescript
import { MultiTenancyPlugin } from '@setu-ts/multi-tenancy-plugin';

export const tenancyPlugin = MultiTenancyPlugin({
  resolver: 'subdomain',
  required: true,
  tenants: ['acme', 'globex'],
});
```

| Check                                    | Response                                                          |
| ---------------------------------------- | ----------------------------------------------------------------- |
| listed                                   | the registry's tenant (canonical `id`, `name`, `metadata`) is set |
| not listed, or longer than 256 chars     | `unknownTenantStatus` (default `404`) `Unknown Tenant`            |
| the registry threw or answered malformed | `503` `Tenant Registry Unavailable`                               |

Neither refusal runs the handler, and no response byte names the requested id. With or without
`tenants`, a custom resolver's empty or non-string id answers `unknownTenantStatus` too, as
`lookupTenant` answers `none()` for it. The fault warning never carries a registry's error message —
which may quote the id in any form — only each error's name and driver codes, e.g.
`<- Error (code=ECONNREFUSED, errno=-111, syscall=connect)`, with URL credentials masked. A registry
you write should keep the id out of error names and codes too: only an unaltered copy of it there is
masked. A miss does not fall through to the next resolver. The session binding compare and the cache
prefix use the registry's id, so `ACME` and `acme` cannot split a tenant when the registry answers
`acme`.

`tenants` also takes an `ITenantRegistry` (`lookup(id)` returning `some(tenant)` or `none()`) or a
factory resolved at `onInit`, such as `createDatabaseTenantRegistry()` from
`@setu-ts/database-plugin`. A registry must answer `none()` for "not found" — a throw means "could
not check" and answers `503` — and must bound its own I/O. Instance and factory registries are
cached (`tenantCache`): hits whose canonical id equals the requested id only, for `ttlMs` (default
30 s), so a suspended tenant stays admitted for up to that long (`ttlMs: 0` or `tenantCache: false`
removes the window). Misses are never cached, so each request naming an unknown tenant runs one
lookup: rate-limit a public resolver. On Cloudflare Workers only finished lookups are shared, so
overlapping requests for a tenant not yet cached each run one. Tenants are handed out as frozen
copies holding only `id`, a string `name` and a plain-object `metadata` (an array, `Map` or class
instance is dropped), with `metadata` frozen at the top level; deeper objects in `metadata` are
shared between requests, so do not mutate them.

A queue job or message handler checks a payload's tenant the same way:

```typescript
import type { IMultiTenancyService } from '@setu-ts/common';

export async function saveOrder(
  tenancy: IMultiTenancyService,
  payload: { tenantId: string; total: number },
): Promise<void> {
  const tenant = await tenancy.lookupTenant(payload.tenantId);
  if (!tenant.present) return; // unknown tenant: drop the job
  await tenancy.getRepositoryFor(tenant.value.id, 'Order').create({ total: payload.total });
}
```

`lookupTenant` throws `TenantRegistryUnavailableError` on a registry fault — let the job retry. If
an HTTP handler lets it escape, `errorHandler` answers the same `503` and logs the error with its
`cause` chain, so the registry's own message — which may quote the id — reaches the error log.
Without `tenants` it answers `some({ id })` for any non-empty string id, so it is not validation
without a registry. A non-string or empty id (a malformed payload) is `none()` either way.

`unknownTenantStatus: 403` answers an unknown tenant and a forbidden one alike in the status code
only: a listed tenant served from the cache still answers faster than an unknown one.

## Options

| Option                | Type                                                                                    | Default                                                     | Description                                                                                                                                                                            |
| --------------------- | --------------------------------------------------------------------------------------- | ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `resolver`            | `ResolverConfig`                                                                        | **required**                                                | Resolver or ordered chain.                                                                                                                                                             |
| `subdomain`           | `SubdomainResolverOptions`                                                              | —                                                           | Options forwarded to `SubdomainResolver` when the chain contains one.                                                                                                                  |
| `header`              | `HeaderResolverOptions`                                                                 | —                                                           | Options forwarded to `HeaderResolver`.                                                                                                                                                 |
| `path`                | `PathResolverOptions`                                                                   | —                                                           | Options forwarded to `PathResolver`.                                                                                                                                                   |
| `jwt`                 | `JwtResolverOptions`                                                                    | —                                                           | Options forwarded to `JwtResolver`. The tenant claim is **unverified** — require authentication middleware alongside it.                                                               |
| `database`            | `DatabaseStrategyKind \| ITenantIsolationStrategy`                                      | `'column-per-tenant'`                                       | Isolation strategy.                                                                                                                                                                    |
| `dataStore`           | `ITenantDataStore \| RegistryFactory<ITenantDataStore>`                                 | `MemoryTenantDataStore`                                     | Backing store for tenant records. A factory (for example `createDatabaseTenantDataStore()`) is resolved once at `onInit`, so it may read a capability such as `CAPABILITIES.DATABASE`. |
| `cache`               | `TenantCacheOptions`                                                                    | —                                                           | Cache-prefix behaviour.                                                                                                                                                                |
| `required`            | `boolean`                                                                               | `false`                                                     | Short-circuit when no tenant resolves.                                                                                                                                                 |
| `rejectionStatus`     | `number`                                                                                | `400`                                                       | Status used when short-circuiting: a whole number from 400 to 499.                                                                                                                     |
| `middlewarePriority`  | `number`                                                                                | `40`                                                        | Priority passed to `ctx.middleware.add`.                                                                                                                                               |
| `exclude`             | `readonly PathPattern[]`                                                                | six operational paths                                       | Paths skipped entirely; a match goes straight to `next()`. `[]` exempts nothing.                                                                                                       |
| `tenants`             | `readonly (string \| ITenant)[] \| ITenantRegistry \| RegistryFactory<ITenantRegistry>` | —                                                           | Which tenants exist; see above. A list is validated at `register()`.                                                                                                                   |
| `unknownTenantStatus` | `number`                                                                                | `404`                                                       | Status of `Unknown Tenant`, 400–499; 400, 403 or 404 recommended (a 401 may prompt a browser for credentials).                                                                         |
| `tenantCache`         | `false \| TenantRegistryCacheOptions`                                                   | `{ ttlMs: 30_000, maxEntries: 1_000, maxBytes: 1_048_576 }` | Cache around an instance or factory registry; refused with a list.                                                                                                                     |

An **empty resolver chain** and a **malformed injected `dataStore`** both fail at `register()`, not
per request.

A request refused here, for a missing or unknown tenant, writes no `request completed` line: with
the default `middlewarePriority` (`40`) it is answered before request logging runs (`100`).

## Non-HTTP ingress (a tenant concern in a behaviour)

`getRepositoryFor(tenantId, entity)` is the ctx-free entry point: the `IRequestContext`-taking
members are unreachable from a non-HTTP path, which has no request to resolve a tenant from. An
ingress behaviour reads the tenant id from the work item's own payload and scopes through it. The id
is TRUSTED INPUT — nothing resolves it — so on the HTTP path keep using `getRepository(ctx, …)`,
which reads the middleware-resolved tenant.

```typescript
import type { IIngressBehavior, IngressContext, RegistryFactory } from '@setu-ts/common';
import { CAPABILITIES, type IMultiTenancyService } from '@setu-ts/common';
import { MessagingPlugin } from '@setu-ts/messaging-plugin';

// The tenant concern, expressed ONCE for this ingress kind. RegistryFactory
// entries resolve during `onInit`, so the behaviour holds the resolved service.
const tenantScopedWrite: RegistryFactory<IIngressBehavior> = (services) => {
  const tenancy = services.get<IMultiTenancyService>(CAPABILITIES.MULTI_TENANCY);
  return {
    handle: (ctx: IngressContext, next: () => Promise<void>) => {
      const payload = ctx.payload as { tenantId: string; event: { id: string } };
      const audit = tenancy.getRepositoryFor<{ id: string }>(payload.tenantId, 'Audit');
      return audit.create({ id: payload.event.id }).then(() => next());
    },
  };
};

export const messaging = MessagingPlugin({
  broker: 'memory',
  behaviors: [tenantScopedWrite],
});
```

## Cache isolation

`prefixCacheKey(tenantId, key)` scopes cache keys so one tenant cannot read another's entries. It
returns `<tenantId.length><separator><tenantId><separator><key>`: with the default separator `':'`,
`prefixCacheKey('acme', 'users:list')` is `'4:acme:users:list'`, and the middleware's stamp read by
`getTenantCachePrefix(ctx)` is `'4:acme:'` (with `cache.separator: '::'` it is `'4::acme::'`). A key
built as `getTenantCachePrefix(ctx) + key` is equally safe. The length fixes where the id ends, so a
tenant named `a:b` and a tenant named `a` never produce the same key, for any `cache.separator` that
is non-empty and does not start with a digit.

The middleware publishes the active prefix under `TENANT_CACHE_PREFIX_STATE_KEY`, readable with
`getTenantCachePrefix(ctx)`.

The response cache adds the tenant itself. Two things are left to your code:

- **Your own cache keys.** Build every key you pass to the cache service with `prefixCacheKey` or
  `getTenantCachePrefix(ctx)`.
- **Stored files.** `storage-plugin` knows no tenants. Put the tenant's id in every object key, and
  check it before you serve or sign one.

## Exports

| Export                             | Kind      |
| ---------------------------------- | --------- |
| `getTenantCachePrefix`             | function  |
| `MultiTenancyPlugin`               | function  |
| `tenantMiddleware`                 | function  |
| `ColumnPerTenant`                  | class     |
| `DatabasePerTenant`                | class     |
| `HeaderResolver`                   | class     |
| `JwtResolver`                      | class     |
| `MemoryTenantDataStore`            | class     |
| `PathResolver`                     | class     |
| `SchemaPerTenant`                  | class     |
| `SubdomainResolver`                | class     |
| `TenantDataStoreNotReadyError`     | class     |
| `TenantNotResolvedError`           | class     |
| `TenantRegistryUnavailableError`   | class     |
| `TenantSchemaNameRefusedError`     | class     |
| `TenantUnitOfWorkUnsupportedError` | class     |
| `CAPABILITIES`                     | const     |
| `TENANT_CACHE_PREFIX_STATE_KEY`    | const     |
| `HeaderResolverOptions`            | interface |
| `IMultiTenancyService`             | interface |
| `ITenant`                          | interface |
| `ITenantDataStore`                 | interface |
| `ITenantRegistry`                  | interface |
| `ITenantRepository`                | interface |
| `ITenantResolver`                  | interface |
| `JwtResolverOptions`               | interface |
| `MemoryTenantDataStoreOptions`     | interface |
| `MultiTenancyPluginOptions`        | interface |
| `PathResolverOptions`              | interface |
| `SubdomainResolverOptions`         | interface |
| `TenantCacheOptions`               | interface |
| `TenantRegistryCacheOptions`       | interface |
| `DatabaseStrategyKind`             | type      |
| `ITenantIsolationStrategy`         | type      |
| `ResolverConfig`                   | type      |

Generated from the package barrel by `pnpm run docs:exports`; `pnpm run check:docs` fails when it
drifts.

## Full API

Every export and option is documented in
[PUBLIC_API.md](https://github.com/setu-ts/setu-ts/blob/main/PUBLIC_API.md#multi-tenancy-plugin-setu-tsmulti-tenancy-plugin).
