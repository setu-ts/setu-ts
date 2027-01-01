# @setu-ts/audit-plugin

Immutable audit-trail logging for Setu-TS. Registers an `IAuditLogger` under `CAPABILITIES.AUDIT`,
backed by a pluggable storage backend. Each entry is stamped with an internally assigned `id`
(`runtime.uuid()`) and wall-clock `timestamp` (`runtime.now()`), deep-frozen for immutability, then
appended to the selected storage.

Storage backends:

| Backend                | `storage` id | Persistence                                | Dependency                                         |
| ---------------------- | ------------ | ------------------------------------------ | -------------------------------------------------- |
| `MemoryAuditStorage`   | `memory`     | in-process array for development and tests | none (every runtime, incl. Cloudflare Workers)     |
| `LogAuditStorage`      | `log`        | routed to the resolved `ILogger`           | the `logger` capability (LoggerPlugin)             |
| `DatabaseAuditStorage` | `database`   | rows via an injected `IAuditDbClient`      | an injected client facade (inject-only, no driver) |
| `FileAuditStorage`     | `file`       | JSONL via `runtime.fs`                     | writable `runtime.fs` (Node/Deno/Bun only)         |

The default backend is `memory` — zero-dependency and portable, but **non-durable**: it is lost on
restart. Select a durable store for production. No database driver is ever a hard dependency; the
`database` backend takes an injected client facade and never touches the `database` capability
token.

## Installation

`setu add audit --storage log|memory|file` installs and registers it; `log` is the default and needs
`LoggerPlugin`. By hand:

```bash
npm install @setu-ts/audit-plugin
# Deno: deno add npm:@setu-ts/audit-plugin
```

```typescript
import { AuditPlugin } from '@setu-ts/audit-plugin';
```

The `memory`, `log`, and `file` backends need nothing beyond the framework. The `database` backend
needs an injected client that adapts your driver to the `IAuditDbClient` shape (`insert(table, row)`
/ `select(table, criteria?)`).

## Usage

```typescript
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { AuditPlugin } from '@setu-ts/audit-plugin';
import { CAPABILITIES } from '@setu-ts/common';
import type { IAuditLogger } from '@setu-ts/common';

const app = createApplication({
  plugins: [
    RuntimePlugin(),
    // In-memory (default — non-durable)
    AuditPlugin(),
  ],
});
await app.start();

const audit = app.services.get<IAuditLogger>(CAPABILITIES.AUDIT);
await audit.log({
  action: 'user.delete',
  resource: 'user',
  resourceId: '123',
  userId: currentUser.id,
  result: 'success',
  before: { active: true },
  after: { active: false },
});
```

`IAuditLogger` is write-only (like `ILogger`). `AuditEntry` is the write shape and carries no
`id`/`timestamp`; those are assigned internally on the stored record, which is immutable once
written.

## Audit inside a transaction

With `storage: 'database'`, pass the caller's unit of work as `log(entry, { scope })`:

```typescript
import type { IAuditLogger } from '@setu-ts/common';
import type { IDatabaseService } from '@setu-ts/database-plugin';

export async function deactivate(db: IDatabaseService, audit: IAuditLogger): Promise<void> {
  await db.transaction(async (scope) => {
    await scope.getRepository('Account').update('account-1', { active: false });
    await audit.log({ action: 'deactivate', resource: 'account', result: 'success',
      before: { active: true }, after: { active: false } }, { scope });
  });
}
```

`AuditService.log` stamps and redacts the entry before either write path. With a scope it calls
`DatabaseAuditStorage.appendIn(scope, entry)`, which writes `toAuditRow(entry)` through
`scope.getRepository(options.table).create(...)`. Pass the unit of work, not the database service:
the service writes outside your transaction, so `log` rejects it with a `TypeError` and writes
nothing. Rollback removes the audit row too. Without a scope it keeps using the injected client's
`insert`.

Register the entity named by `options.table` (default `audit_logs`) with the database. Its property
names must be the stored snake_case names, including `resource_id` and `user_id`, rather than
camelCase aliases. The SQL adapters refuse unknown fields. The row shape below applies to both
paths, including JSON strings for `before`, `after` and `metadata`; the one extra known field is
`integrity` — written for signed entries only, holding the `{ keyId, mac }` stamp as a JSON string
exactly like the object columns — so the entity the application registered for the table (the
Drizzle table or Prisma model) declares it too (`text` / optional `String?`), or the signed write is
refused the way every unknown payload field is.

`before`, `after` and `metadata` are normalized before they are frozen and stored: a `bigint`
becomes its decimal string and an `ArrayBuffer` or any view over one becomes the standard base64 of
its bytes, so every sink — including the JSON-serializing database one — can store the record and a
signed entry still verifies after a JSON round trip. Automatic recording goes through the same
`AuditService.log`, so it is normalized too, and the integrity MAC covers this stored form.

A scope on `memory`, `log` or `file` rejects with the exported `AuditScopeUnsupportedError` and
writes nothing. Use database storage to join the transaction, or omit the scope for an independent
write. Your own storage can also join the transaction by implementing `appendIn`.

## Backend configuration

```typescript
// Route audit records through the resolved logger.
AuditPlugin({ storage: 'log', options: { level: 'info' } });

// Persist to a database via an injected client (inject-only).
AuditPlugin({ storage: 'database', options: { client: myDbClient, table: 'audit_logs' } });

// Append JSONL to a file (Node/Deno/Bun only — requires runtime.fs).
AuditPlugin({ storage: 'file', options: { path: './audit.log' } });
```

| Option           | Backend    | Default               | Notes                                                                                                                        |
| ---------------- | ---------- | --------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `storage`        | —          | `'memory'`            | `'memory'` \| `'log'` \| `'database'` \| `'file'`. Also accepts an `IAuditStorage` object or a synchronous registry factory. |
| `options.level`  | `log`      | `'info'`              | `'info'` \| `'warn'` \| `'error'`.                                                                                           |
| `options.logger` | `log`      | the registered logger | Injected `ILogger`; throws at registration when neither is present.                                                          |
| `options.client` | `database` | —                     | Injected `IAuditDbClient`; required (throws when absent).                                                                    |
| `options.table`  | `database` | `'audit_logs'`        | Table for `insert`/`select`, and the entity name for a scoped write.                                                         |
| `options.path`   | `file`     | `'./audit.log'`       | Throws at registration when `runtime.fs` is absent (Workers/edge).                                                           |

With `log`, `audit.log()` waits for the logger and rejects when it throws or rejects. With
`LoggerPlugin` it usually resolves even when the write fails, because its loggers hide the error or
write later: use `database` or `file` where a lost record matters.

## Your own storage

Pass an `IAuditStorage` object or a synchronous factory. The factory gets the service registry at
start, after the default database registers. This example keeps entries in one entity. The
application owns its table, migration, indexes and retention. Leave that entity out of
`record.dataChanges.entities`. Otherwise a plain `log()` adds one entry about the audit write.

Entries of the same millisecond have no fixed order in this example, and `limit` can then leave out
the newest one. If that matters, add an increasing column to your table and sort by it as well.

The plugin calls `close` at stop. This store shares the database service, so its `close` does
nothing.

```typescript
import { AuditPlugin } from '@setu-ts/audit-plugin';
import type {
  AuditQuery,
  IAuditStorage,
  IOutboxWriteScope,
  StoredAuditEntry,
} from '@setu-ts/audit-plugin';
import { CAPABILITIES } from '@setu-ts/common';
import type { FilterExpression, IServiceRegistry } from '@setu-ts/common';
import type { IDatabaseService } from '@setu-ts/database-plugin';

/** Stores the audit trail in the application's auditEvents entity. @since 0.15.0 */
export function createAuditStorage(services: IServiceRegistry): IAuditStorage {
  const db = services.get<IDatabaseService>(CAPABILITIES.DATABASE);
  const entity = 'auditEvents';
  const repo = db.getRepository<StoredAuditEntry>(entity);
  return {
    async append(entry: StoredAuditEntry): Promise<void> {
      await repo.create(entry);
    },
    async appendIn(scope: IOutboxWriteScope, entry: StoredAuditEntry): Promise<void> {
      await scope.getRepository(entity).create({ ...entry });
    },
    async query(criteria: AuditQuery = {}): Promise<StoredAuditEntry[]> {
      const { from, to, limit, ...where } = criteria;
      const bounds: FilterExpression[] = [];
      if (from !== undefined) {
        bounds.push({ type: 'comparison', field: 'timestamp', operator: 'gte', value: from });
      }
      if (to !== undefined) {
        bounds.push({ type: 'comparison', field: 'timestamp', operator: 'lte', value: to });
      }
      const rows = await repo.findAll({
        where: Object.fromEntries(Object.entries(where).filter(([, value]) => value !== undefined)),
        ...(bounds.length === 0 ? {} : { filter: { type: 'and', filters: bounds } }),
        orderBy: { timestamp: 'desc' },
        ...(limit === undefined ? {} : { limit }),
      });
      return rows.reverse().map(asWritten);
    },
    isReady: () => true,
    isHealthy: () => db.isHealthy(),
    close: () => Promise.resolve(),
  };
}

/** SQL returns an unset column as null and a bigint as text: undo both, or signatures fail. */
function asWritten(row: StoredAuditEntry): StoredAuditEntry {
  const set = Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null));
  return { ...(set as unknown as StoredAuditEntry), timestamp: Number(row.timestamp) };
}

/** Uses the application's store. @since 0.15.0 */
export const audit: ReturnType<typeof AuditPlugin> = AuditPlugin({ storage: createAuditStorage });
```

## Database row shape

The default table is `audit_logs`. Supply an `IAuditDbClient` that preserves this row shape;
`before`, `after`, and `metadata` are JSON **strings**, not database JSON objects. A `jsonb` column
decoded to an object is read as `undefined`. `timestamp` is epoch milliseconds:

| Column                        | PostgreSQL type    | Value                                              |
| ----------------------------- | ------------------ | -------------------------------------------------- |
| `id`                          | `text PRIMARY KEY` | Assigned UUID                                      |
| `timestamp`                   | `bigint NOT NULL`  | Epoch milliseconds                                 |
| `action`, `resource`          | `text NOT NULL`    | Entry action and resource                          |
| `resource_id`, `user_id`      | `text`             | Optional identifiers, otherwise `null`             |
| `result`                      | `text NOT NULL`    | `'success'` or `'failure'`                         |
| `before`, `after`, `metadata` | `text`             | JSON-encoded objects, otherwise `null`             |
| `integrity`                   | `text`             | JSON-encoded `{ keyId, mac }`, signed entries only |

```sql
CREATE TABLE audit_logs (
  id text PRIMARY KEY,
  timestamp bigint NOT NULL,
  action text NOT NULL,
  resource text NOT NULL,
  resource_id text,
  user_id text,
  result text NOT NULL CHECK (result IN ('success', 'failure')),
  before text,
  after text,
  metadata text,
  integrity text
);
```

## Reading the trail

`IAuditLogger` has no read method. An owner constructs the exported storage class over the same
client and table used by the plugin, then calls `query(criteria)`:

```typescript
import { AuditPlugin, DatabaseAuditStorage, type IAuditDbClient } from '@setu-ts/audit-plugin';

app.register(
  AuditPlugin({ storage: 'database', options: { client: myDbClient, table: 'audit_logs' } }),
);

export function readTrail(client: IAuditDbClient) {
  const reader = new DatabaseAuditStorage({ client, table: 'audit_logs' });
  return reader.query({ resource: 'order', result: 'success', limit: 100 });
}
```

Only equality fields (`action`, `resource`, `result`, `userId`, `resourceId`) reach `select`.
`from`/`to` are inclusive filters applied in memory over every matched row; there is no offset or
paging. `from` and `to` are finite epoch milliseconds, and `limit` is a whole number of at least 1.
Any other query rejects with `TypeError`. `limit` keeps the newest N records, returned in ascending
timestamp order. An entry with an unreadable integrity stamp is never dropped by `from`, `to` or
`limit`, and the file store keeps a damaged line under every filter. For a large trail, query the
table directly so the database can bound the scan.

## Recording data changes automatically

`record.dataChanges` records repository writes to the listed entities as audit entries — one entry
per write, inside the write's own transaction. Recording is opt-in per entity:

`AuditPlugin({ storage: 'database', options: { client: myDbClient }, record: { dataChanges: { entities: ['Order', 'OrderLine'], before: true } } })`

`entities` must be a non-empty list of non-empty strings — a `TypeError` when `AuditPlugin(...)` is
called otherwise. With `storage: 'database'`, the audit table's exact name is dropped from the watch
list, and the audit storage's own writes — always under exactly that name — are never recorded;
another NAME of the audit table listed here still records writes the application makes through that
name (a retention job deleting through it, for instance), while the plugin's own audit rows stay out
of the trail. The subscription opens at `onInit`, the first phase at which the registry holds every
capability, and the plugin then declares `CAPABILITIES.DATA_CHANGES` an optional dependency, so
`DatabasePlugin` is ordered before it whatever the registration order.

`connection` names which `DatabasePlugin` instance to record from: a named instance registers its
source under `data-changes.<name>`, and `'default'` — like omitting `connection` — is the default
instance's `CAPABILITIES.DATA_CHANGES` source. `connection` must be lowercase kebab-case — the
`createCapabilityToken` grammar — and anything else throws `TypeError` when `AuditPlugin(...)` is
called. A missing source refuses at start with `AuditRecordingUnavailableError`, the same `onInit`
refusal as no database plugin at all.

Recording refuses by name, with `AuditRecordingUnavailableError`, when either prerequisite is
missing — at `onInit`, never per request: a database plugin registering `CAPABILITIES.DATA_CHANGES`
(the
[database plugin's data-change hooks](https://setu-ts.dev/docs/database-transactions/#data-change-hooks)
are the publisher), and a storage with `appendIn`. Use `storage: 'database'` or supply your own
store with that method.

Every recorded entry is
`{ action: operation, resource: entity, resourceId, before, after, result: 'success' }`, plus the
`userId` and `metadata` an `attribute` hook returns (see "Attributing changes"), written through the
service's own logging path — redaction and integrity apply exactly as for `log()` — with the event's
scope, so the audit row commits or rolls back with the change it records: no change without its
audit row, and a storage failure rolls the change back with it. `resourceId` is the event's key when
the write carried one — a string or number stringifies, a composite key becomes its canonical
sorted-key JSON, an absent key is omitted — `before` when the event carries one, and `after` on
every write but `delete`, which carries none. An entity with field encryption arrives masked: every
encrypted field present in `before` or `after` is the fixed string `'[encrypted]'`, so the trail
never stores its plaintext while the write's own return value keeps it. `before: true` costs one
extra read per watched update and delete, never on `create` — the same read the data-change hooks
make for their subscribers.

Per-tenant database services are recorded too, but only under the DEFAULT `connection`: the tenant
data store builds them with the default instance's data-change registry, so their writes emit
through its `CAPABILITIES.DATA_CHANGES` subscription inside the tenant's own transaction — a named
`connection` records from `data-changes.<name>` and never sees a tenant write. With schema- or
database-per-tenant the audit row is written inside the tenant's schema or database, so the audit
table must exist there or be schema-qualified; otherwise the audit row's write fails and the change
rolls back with it. The DDL is under [Database row shape](#database-row-shape).

### Attributing changes

By itself the framework records no actor: a recorded entry carries no `userId`, no IP, no user
agent, no principal — only the write's `action`, `resource`, `resourceId`, `before`, `after` and
`result`. Configure `attribute` to attribute each recorded row to an actor YOUR application decides,
so whether personal data enters the trail is the application's choice, not the framework's:

```typescript
import { AuditPlugin } from '@setu-ts/audit-plugin';
import type { IRequestContext } from '@setu-ts/common';

app.register(
  AuditPlugin({
    storage: 'database',
    options: { client: myDbClient },
    record: {
      dataChanges: {
        entities: ['Order'],
        attribute: (request: IRequestContext | undefined) => {
          // `request.request.user` is the principal the authentication
          // middleware attached to the request; `request.id` is its request id.
          const userId = request?.request.user?.id;
          return {
            ...(userId === undefined ? {} : { userId }),
            metadata: { requestId: request?.id },
          };
        },
      },
    },
  }),
);
```

The hook may return a promise, and is called once per recorded row, inside the write's own
transaction, which awaits the result: with the request context object when the write happens inside
a request — a principal that authentication middleware (priority 300) attaches AFTER the attribution
middleware (priority 15) installed the context is still visible, because the context object is
carried, not a snapshot — and with `undefined` for work not started from a request (a job armed at
startup, a script). The request context travels on the runtime's async context, so work a request
schedules — a timer, a `scheduler.delay()` job, an un-awaited promise — still sees that request (and
keeps it in memory until it runs) and is attributed to its actor. Its return is merged: `userId`
when the result has a string one and `metadata` when it has a plain object; keys beside those two
are ignored, so a hook cannot set or override `action`, `resource`, `resourceId`, `before`, `after`
or `result`, which the framework derives from the write itself. A hook that throws or rejects — or
returns a non-object, a non-string `userId`, or a `metadata` that is not a plain object — fails the
write exactly like a storage failure: the rejection propagates and the data change rolls back with
its audit row. A bad return is a `TypeError` whose message names the hook and the bad field, never
the value. Redaction and integrity apply to the attributed entry exactly as for every entry.

Without `attribute`, recorded entries carry no `userId` and only the request's id as `metadata`. The
plugin adds one global `audit-request` middleware, also for that id. It installs the request context
into an async context for the middleware onion it encloses — the inner middleware and the route
handler. With `attribute` the start is refused with `AuditAttributionUnavailableError` when the
runtime exposes no `createAsyncContext` — attribution cannot silently degrade, because the
application asked for it by name. `createAsyncContext` is provided on Node, Deno and Bun, and on
Cloudflare Workers (with `nodejs_compat`). The boundary is the middleware onion at priority 15:
global middleware OUTSIDE it — the application's error handler at priority 0 (its before-`next()`
and after-`next()` halves) — and `onRequest`/`onResponse`/`onError` hooks run before the context is
installed or after it is torn down, so writes from there reach the hook with `undefined`. A request
dispatched in-process from inside another request's handler — `app.dispatch(new Request(...))` in a
route — installs its own context, so writes from its handler and its middleware above 15 are
attributed to the inner request. Writes outside the inner onion — its middleware below 15 and its
request hooks — still see the outer request's context and are attributed to the outer request's
actor.

## Tamper evidence

`integrity` signs every stored entry, so an entry edited or forged by someone without the key is
detected by anyone with the key: verification re-signs with the key and compares. The signed content
is the entry's canonical JSON — every field but the stamp, keys sorted at every object depth,
`undefined`-valued keys dropped, arrays kept in order, `toJSON` applied, and `id` and `timestamp`
included — signed with HMAC-SHA-256 through the runtime's own `subtle`, and the entry is stored with
the stamp `integrity: { keyId, mac }`, the MAC as 64 lowercase hex characters. Configure it as
`integrity: { keys, current }`: secret keys by key id, and the id new entries are signed with. An
entry is either a literal key — a string, counted as its UTF-8 bytes, or a `Uint8Array` — or
`{ secretName: 'AUDIT_SIGNING_KEY' }` naming a secret that holds the bytes, and the two forms mix
freely in one `keys` record. Every literal key must be at least 32 bytes, and `current` must name
one of the entries: an empty key set, a short literal key, a malformed entry or an unknown `current`
throws `RangeError` when `AuditPlugin(...)` is called — the same check the exported `AuditService`
constructor runs, so neither can bypass the minimum — and no message, log line or error ever
contains key bytes, only the key id, an identifier the operator chose.

A named entry's value is read once, at start, before the audit service is registered, in this order:
the secrets capability (`CAPABILITIES.SECRETS`) first — a `SecretsPlugin` provider such as
`credentials-file`, an encrypted credentials file sealed with `sealCredentials` — then configuration
(`CAPABILITIES.CONFIG`), then the runtime environment. That is the same order the auth plugin
resolves its signing secret in. The resolved value passes the same 32-byte floor: a secret that is
not set under any source, or one under 32 bytes, refuses the START with a `RangeError` naming the
key id and the secret name, never the value, so no entry is ever written unsigned or under a
placeholder key. The value is read once, at start: rotating a named secret needs a restart.
`AuditIntegrityOptions` (literal keys), the `AuditService` constructor and `verifyAuditEntries` are
unchanged — they take the bytes, never a name. Rotating a key is adding the new key to `keys` and
moving `current` to it: old entries keep verifying under their own `keyId`. The MAC signs the entry
alone — not its place in a trail, not the trail around it, not the tenant — so the key bytes are
what bind an entry: every trail needs its own key bytes, and an entry copied into a trail verified
with other bytes reports `mac-mismatch` (the stamp's key id, other bytes) or `unknown-key` (the
stamp's key id not in the verifier's set). With `storage: 'database'` the `integrity` column is
written for signed entries only, so a table created without it keeps working while integrity is off.

`verifyAuditEntries(entries, keys, subtle?)` re-signs a read-back trail and compares byte for byte
in constant time, so no prefix of a mismatch is revealed by an earlier exit. A damaged or missing
stamp is reported, never thrown: `mac-mismatch` for a body that no longer matches its MAC or a stamp
whose `mac` is missing or not a string, `unknown-key` for a stamp carrying a key id `keys` does not
hold or whose `keyId` is missing or not a string, and `missing` for no stamp at all. A database
`integrity` column that does not parse — or parses to something that is not an object — comes back
as an empty stamp the verifier reports `mac-mismatch` under every key set: one failed entry, never a
thrown error that kills the trail. The rest of the trail is still read and verified, and the
column's text never reaches a report, a log line or an error. `subtle` defaults to
`globalThis.crypto.subtle`:

```typescript
import { AuditPlugin } from '@setu-ts/audit-plugin';
import { SecretsPlugin } from '@setu-ts/secrets-plugin';

// The plugin reads AUDIT_SIGNING_KEY once, at start: the secrets manager
// first — here the credentials-file provider, an encrypted credentials file
// sealed with `sealCredentials` — then configuration, then the environment.
// A secret that is not set, or resolves under 32 bytes, refuses the start
// naming the key id and the secret name, never the value.
app.register(
  SecretsPlugin({
    provider: 'credentials-file',
    options: { credentialsFile: { path: 'credentials.json', keyName: 'SETU_CREDENTIALS_KEY' } },
  }),
);
app.register(
  AuditPlugin({
    integrity: { keys: { '2026-12': { secretName: 'AUDIT_SIGNING_KEY' } }, current: '2026-12' },
  }),
);
```

`verifyAuditEntries` takes the keys' bytes, never their names — pass the same values the secrets
capability holds under each name, read back through the same source:

```typescript
import {
  DatabaseAuditStorage,
  verifyAuditEntries,
  type IAuditDbClient,
} from '@setu-ts/audit-plugin';

export async function verifyTrail(client: IAuditDbClient, signingKey: string): Promise<void> {
  const reader = new DatabaseAuditStorage({ client, table: 'audit_logs' });
  // The whole trail: a filtered read cannot answer for the entries it left out.
  const entries = await reader.query();
  const { valid, failures } = await verifyAuditEntries(entries, { '2026-12': signingKey });
  if (!valid) {
    // failures: one per failed entry, in input order — { id, reason } with
    // reason 'mac-mismatch' (edited or forged body), 'unknown-key' (stamped
    // with a key the verifier was not given) or 'missing' (no stamp at all).
    throw new Error(`Audit trail failed verification: ${String(failures.length)} entries`);
  }
}
```

The MAC detects an edited or forged entry. It detects NEITHER the deletion of an entry NOR the
truncation of the trail: an operator who drops the newest rows leaves a trail whose remaining
entries all verify. Pair it with storage-level append-only controls when deletion must be
impossible, not merely detectable.

## Health

Registers an `audit` health indicator reporting `{ storage, reachable }`. It carries BOTH signals:
`isReady()` is lifecycle (constructed and accepting writes), and a cached, bounded probe is
reachability (the sink answers right now).

| Backend    | Probe                                                              | Reports                        |
| ---------- | ------------------------------------------------------------------ | ------------------------------ |
| `memory`   | none needed — an in-process array                                  | `reachable: true`              |
| `log`      | none needed — the sink is the resolved in-process `ILogger`        | `reachable: true`              |
| `database` | `select` on the primary key against a sentinel that matches no row | `true` / `false`               |
| `file`     | the last append's outcome, then `stat` of the target directory     | `true` / `false`               |
| `custom`   | the supplied store's `isHealthy`, when present                     | `true` / `false` / `'unknown'` |

A ready backend whose sink does not answer is `down`. A backend that cannot probe reports
`reachable: 'unknown'` — never a falsely affirmative `true`. Outcomes are cached for 5 s and each
probe is bounded at 2 s on the runtime's own clock and timers, so scraping `/health` never turns
into sink load.

The database probe READS and never writes: an `insert` would put a fabricated record into the trail
this plugin exists to keep trustworthy. The file probe does not write either, for the same reason —
which leaves one gap it is honest about: a directory that is readable but not writable reports
`true` until the first append proves otherwise, and that is why the append outcome is tracked.

## Runtime portability

- `memory` and `log` run on every target, including Cloudflare Workers.
- `file` requires a writable `runtime.fs`; it throws at registration on runtimes without one
  (Workers/edge). Concurrent appends are serialized; on shutdown the plugin's `onClose` drains any
  in-flight write. The target file's parent directory is created recursively on first write, so a
  configured `path` in a not-yet-existing directory (e.g. `./var/log/audit.log`) does not fail with
  `ENOENT`.
- `database` is inject-only — there is no canonical SQL driver to lazy-load. Equality filters
  (`action`/`resource`/`result`/`userId`/`resourceId`) are delegated to the client's `select` WHERE;
  time-range (`from`/`to`), ordering, and `limit` are applied in-process.

## Immutability

Every stored record is deep-frozen — including nested `before`/`after`/`metadata` — so it cannot be
mutated after it is written, and records reconstructed on read (database/file) are frozen too.

## Redaction

Passwords, tokens, keys and cookies in `before`, `after` and `metadata` are masked before an entry
is stored, at any depth and in any spelling: `accessToken`, `access_token`, `Access-Token`. The
names are `DEFAULT_SECRET_FIELD_PATTERNS` of `@setu-ts/common`; the logger uses the same.

Pass `redaction`, a `RedactionPolicy` or `IRedactionService`, to decide yourself. It replaces the
list, so start from it when you want to keep it:

```typescript
import { DEFAULT_SECRET_FIELD_PATTERNS } from '@setu-ts/common';

AuditPlugin({
  storage: 'log',
  redaction: {
    fields: {
      ...Object.fromEntries(DEFAULT_SECRET_FIELD_PATTERNS.map((name) => [name, 'secret'])),
      '**.iban': 'pii',
    },
  },
});
```

`{ fields: {} }` masks nothing.

## The request behind an entry

An entry written during a request has its id as `metadata.requestId`. It is the id of the request's
log lines and of the `X-Request-Id` header the client got, so one id leads from a customer's report
to the log and the trail. Entries written elsewhere, and on a runtime without `createAsyncContext`,
have none. `requestId: false` leaves it out.

## Recording authentication events

`record: { authentication: true }` subscribes at start to auth-plugin's `CAPABILITIES.AUTH_EVENTS`
and records each sign-in completion, refusal and sign-out the source delivers to it as an audit row.
Recording is best-effort: it has its own queue in auth-plugin's source, which drops an event only
when that queue is full, when its request has ended (on Workers), or at shutdown (see
[Authentication events](https://setu-ts.dev/docs/auth-limits-events/#authentication-events)). Each
row is
`{ action, resource: 'session', result, userId?, metadata: { method, occurredAt, reason?, tenantId? } }`.
`metadata.occurredAt` is when it happened, in epoch milliseconds; the entry's `timestamp`, which
`from` and `to` search, is when it was recorded, which can be later. `action` is `sign-in`,
`sign-in-failed` or `sign-out`, `result` is `failure` for a refusal and `success` otherwise. The
start refuses with `AuditRecordingUnavailableError` when nothing provides `CAPABILITIES.AUTH_EVENTS`
(an optional dependency, declared only with the flag on), and a rejecting audit sink leaves the
sign-in unchanged — one fixed warn, never the event. With `storage: 'log'` the same message also
goes to standard error (the log channel on Workers), because the logger that lost the record may
lose the warning too.

```typescript
app.register(
  AuditPlugin({
    storage: 'database',
    options: { client: myDbClient },
    record: { authentication: true },
  }),
);
```

## License

MIT

## Exports

| Export                             | Kind      |
| ---------------------------------- | --------- |
| `AuditPlugin`                      | function  |
| `verifyAuditEntries`               | function  |
| `AuditAttributionUnavailableError` | class     |
| `AuditRecordingUnavailableError`   | class     |
| `AuditScopeUnsupportedError`       | class     |
| `AuditService`                     | class     |
| `DatabaseAuditStorage`             | class     |
| `FileAuditStorage`                 | class     |
| `LogAuditStorage`                  | class     |
| `MemoryAuditStorage`               | class     |
| `AuditAttributionResult`           | interface |
| `AuditEntry`                       | interface |
| `AuditIntegrityOptions`            | interface |
| `AuditPluginIntegrityOptions`      | interface |
| `AuditPluginOptions`               | interface |
| `AuditQuery`                       | interface |
| `AuditRecordOptions`               | interface |
| `AuditSecretKey`                   | interface |
| `AuditStorageOptions`              | interface |
| `AuditVerification`                | interface |
| `IAuditDbClient`                   | interface |
| `IAuditLogger`                     | interface |
| `IAuditStorage`                    | interface |
| `IOutboxWriteScope`                | interface |
| `StoredAuditEntry`                 | interface |
| `AuditAttribution`                 | type      |
| `AuditStorageType`                 | type      |
| `RegistryFactory`                  | type      |

Generated from the package barrel by `pnpm run docs:exports`; `pnpm run check:docs` fails when it
drifts.

## Full API

Every export and option is documented in
[PUBLIC_API.md](https://github.com/setu-ts/setu-ts/blob/main/PUBLIC_API.md#auditplugin-setu-tsaudit-plugin).
