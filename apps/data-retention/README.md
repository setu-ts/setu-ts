# data-retention

A retention purge: every night at 03:00 Berlin time, delete the identity verifications older than
the retention period, together with the documents they were decided on. Records under legal hold are
kept, and each run leaves one audit entry that proves it ran without naming anything it deleted.

Purging is application code, not a plugin: what counts as expired, what is on hold and what else
must go with a record are your rules. This example is the pattern, on the memory database and memory
storage so it runs anywhere.

```bash
npx @setu-ts/cli new my-retention --example data-retention
cd my-retention
npm install
npm run smoke   # creates, holds and purges verifications, then checks the result over HTTP
npm start       # serves on http://localhost:3000/
```

| File                                                    | What it holds                                                    |
| ------------------------------------------------------- | ---------------------------------------------------------------- |
| `setu.config.ts`                                        | The composition: database, storage, audit, scheduler, decorators |
| `src/audit-db-client.ts`                                | The audit plugin's client over the example's own database        |
| `src/plugins/serializable-check.plugin.ts`              | Refuses to start without serializable transactions               |
| `src/plugins/index.ts`                                  | CLI-owned: `GENERATED_PLUGINS`, which the composition spreads    |
| `src/modules/verifications/verifications.module.ts`     | The module declaration `setu check` requires; it lists nothing   |
| `src/modules/verifications/verifications.controller.ts` | `POST /verifications`, `GET /verifications/:id`, the hold route  |
| `src/modules/verifications/verifications.service.ts`    | Writes the files, then the record that lists them                |
| `src/modules/verifications/verifications.retention.ts`  | The configuration section and the purge                          |
| `src/modules/verifications/verifications.job.ts`        | The nightly `@Cron` job                                          |
| `src/modules/verifications/verifications.test.ts`       | The purge and the hold path on a fixed clock                     |
| `test/postgres.test.ts`                                 | The hold path and the purge's claim on a real PostgreSQL         |
| `test/serializable-check.test.ts`                       | The startup refusal, and a start on the memory database          |
| `smoke.ts`                                              | The example end to end over HTTP                                 |

## The record lists its files

A verification is stored as a record (`id`, `createdAt`, `state`, `version`, `lastFailedAt`,
`files`) plus the documents uploaded for it. Object storage has no `list()`, so the record holds the
storage paths of its files: the purge can only delete what a record names. `POST /verifications`
writes the files first and the record second, so a record never points at a file that was never
written. Files whose record was not written are deleted, since no record will ever name them: after
a failed file write, and after a record write refused for pool saturation
(`DatabaseUnavailableError` with `reason: 'pool-saturated'`), which pg-pool raises before the write
is sent. Any other failed record write may have been applied: a `DatabaseTimeoutError`, or an
`'unreachable'` refusal from a connection reset after the write was sent, can leave a stored record
behind. Those files are kept. That can leave a few unlisted files, never a record naming files that
are gone.

`state` is `active`, `held` (a legal hold) or `purging` (the purge has claimed it). The routes show
`legalHold: true` for `held` only. `version` counts hold changes; each hold entry on the audit trail
carries the version its change wrote, so the entries give the order of the changes. `lastFailedAt`
is when the purge last failed to delete the record, `0` if never.

## Configuration

The retention period and the batch limits are a typed configuration section, read from `RETENTION_*`
and validated when the application starts. A bad value stops startup instead of purging on a wrong
cutoff.

| Variable                | Default | Meaning                                                                                                                                |
| ----------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `RETENTION_DAYS`        | `30`    | Records older than this many days are deleted (1 to 36500)                                                                             |
| `RETENTION_BATCH_SIZE`  | `100`   | Records read per page (at most 1000)                                                                                                   |
| `RETENTION_MAX_PER_RUN` | `5000`  | Records one run may look at (deleted, failed, or skipped because a hold or a deletion got there first); the rest wait for the next run |

```typescript
import { defineConfigSection } from '@setu-ts/config-plugin';
import { z } from 'zod';

export const RETENTION_CONFIG = defineConfigSection({
  prefix: 'RETENTION_',
  keys: ['DAYS', 'BATCH_SIZE', 'MAX_PER_RUN'],
  schema: z.object({
    DAYS: z.coerce.number().int().min(1).max(36_500).default(30),
    BATCH_SIZE: z.coerce.number().int().min(1).max(1_000).default(100),
    MAX_PER_RUN: z.coerce.number().int().min(1).default(5_000),
  }),
});
```

`setu.config.ts` passes it to `ConfigPlugin({ sections: [RETENTION_CONFIG] })`, and the purge reads
it with `getConfigSection`.

## The job and its time zone

The job is a method on a class that `DecoratorPlugin` registers as ingress. Its dependencies come
from the service registry through `@Inject`:

```typescript
import { CAPABILITIES, CRON_PRESETS } from '@setu-ts/common';
import type { IRuntimeServices } from '@setu-ts/common';
import { Cron, Inject } from '@setu-ts/decorator-plugin';

// Stands in for this example's RetentionPurge.
declare function runPurge(now: number): Promise<void>;

@Inject(CAPABILITIES.RUNTIME)
export class RetentionJob {
  readonly #runtime: IRuntimeServices;

  constructor(runtime: IRuntimeServices) {
    this.#runtime = runtime;
  }

  // 03:00 on Berlin's wall clock, all year round.
  @Cron(CRON_PRESETS.EVERY_DAY_AT_3AM, { timeZone: 'Europe/Berlin' })
  async purge(): Promise<void> {
    await runPurge(this.#runtime.now());
  }
}
```

Without the zone, the expression would be read in UTC and the purge would run at 04:00 Berlin time
in winter and 05:00 in summer. With it, the job follows Berlin's clock through both daylight-saving
changes. 03:00 exists on both days, so it runs once on each. The scheduler's rule for times that do
not exist or occur twice is in its README: a fixed-time job such as this one never misses the spring
day and never runs twice in the autumn.

A decorator argument is fixed when the class is defined, before configuration loads, so the zone
above is a literal. To read the zone from configuration, declare the job through `SchedulerPlugin`'s
`jobs` option with a factory, which runs during startup with the configuration available:

```typescript
import { CAPABILITIES, CRON_PRESETS, type IConfig, type IRuntimeServices } from '@setu-ts/common';
import { SchedulerPlugin } from '@setu-ts/scheduler-plugin';

declare function runPurge(now: number): Promise<void>;

export const scheduler = SchedulerPlugin({
  jobs: [
    (services) => {
      const runtime = services.get<IRuntimeServices>(CAPABILITIES.RUNTIME);
      return {
        trigger: 'cron',
        name: 'purge',
        expression: CRON_PRESETS.EVERY_DAY_AT_3AM,
        timeZone: services
          .get<IConfig>(CAPABILITIES.CONFIG)
          .get<string>('RETENTION_TIME_ZONE', { default: 'Europe/Berlin' }),
        handler: () => runPurge(runtime.now()),
      };
    },
  ],
});
```

## On a real database

As written the example runs on the in-memory database and storage, and its smoke run uses nothing
else. `test/postgres.test.ts` runs the hold path and the purge's claim on PostgreSQL through the
Drizzle arm when `OUTBOX_POSTGRES_URL` names a server, as the repository's CI does; without it, that
file is skipped.

To run it on PostgreSQL, register the database plugin's Drizzle arm (see its "Drizzle pool setup")
in place of `DatabasePlugin({ type: 'memory' })`, with a table for the `verifications` entity and
the audit plugin's `audit_logs` table:

```sql
CREATE TABLE verifications (
  id             text    PRIMARY KEY,
  created_at     bigint  NOT NULL,
  state          text    NOT NULL,
  version        integer NOT NULL,
  last_failed_at bigint  NOT NULL DEFAULT 0,
  files          jsonb   NOT NULL
);
-- The audit plugin's "Database row shape".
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
  metadata text
);
```

Register them as `drizzleTables: { verifications, audit_logs: auditLogs }`. `verifications` is a
Drizzle `pgTable('verifications', …)` whose properties `id`, `createdAt`, `state`, `version`,
`lastFailedAt` and `files` map to these columns: `createdAt` and `lastFailedAt` as
`bigint(…, { mode: 'number' })`, so they read back as numbers, and `files` as `jsonb('files')`.
`auditLogs` is a `pgTable('audit_logs', …)` whose property names are the column names themselves
(`resource_id`, `user_id`), as the audit plugin requires.

Every state change runs as a `serializable` transaction, so the Drizzle bridge must pass the
isolation level on to Drizzle and say so with `withIsolationSupport()`.

**The application refuses to start on a database that cannot run serializable transactions.** Once
the plugins have registered, `SerializableCheckPlugin` (`src/plugins/serializable-check.plugin.ts`)
opens one empty transaction with the options the state changes use. If the database plugin refuses
it with `UnsupportedIsolationLevelError` (a Drizzle bridge without `withIsolationSupport()`, or an
adapter that declares no `serializable`), startup fails with that error, logged by name with the
adapter and the level. Otherwise the hold route would answer every request with a 501 whose detail
names the adapter. The way out is to wrap the Drizzle bridge with `withIsolationSupport()`, as
below, or to use a database that supports `serializable`. Any other outcome of that one probe does
not stop startup: a failure such as a database not yet reachable, or no answer within one second
(`PROBE_TIMEOUT_MS`), lets startup go on, and the health endpoints report the database as before.
The refusal is raised before any network call, so the wait never hides it.

```typescript
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import type { TransactionIsolationLevel } from '@setu-ts/common';
import { createDrizzleDatabase, withIsolationSupport } from '@setu-ts/database-plugin';

const DRIZZLE_LEVEL = {
  'read-uncommitted': 'read uncommitted',
  'read-committed': 'read committed',
  'repeatable-read': 'repeatable read',
  serializable: 'serializable',
} as const satisfies Record<TransactionIsolationLevel, string>;

export const drizzleInstance = createDrizzleDatabase(
  drizzle(new Pool({ connectionString: process.env['DATABASE_URL'] })),
  withIsolationSupport((db, work, options) =>
    db.transaction(
      work,
      options?.isolation === undefined
        ? undefined
        : { isolationLevel: DRIZZLE_LEVEL[options.isolation] },
    ),
  ),
);
```

The module code (the create route, holds and the purge) does not change. It reads with `findPage`,
`count` and `findById` and writes with `create`, `update` and `delete`. A hold change and the
purge's claim each read the record and update it inside one transaction. What protects them differs
by database:

- **PostgreSQL**: serializable isolation. Of two transactions that read the same record and both
  change it, only one commits; the other fails with SQLSTATE `40001`, which the database plugin
  throws as `SerializationConflictError`. A losing hold answers **409** and applied nothing: send it
  again. A losing claim leaves the record for the next run (see Batching and keyset pagination).
- **Memory**: the memory database runs serializable transactions one at a time, in one process only.
  Hold changes and claims in that process take turns; it coordinates nothing across processes, and
  its writes outside a transaction (the purge's record delete and `lastFailedAt`) do not wait for a
  transaction in progress.

Index `(state, last_failed_at, created_at)` once the table is large, since every run filters and
sorts on them.

## Several replicas

As written the scheduler uses a process-local lock, so every replica would run the purge. With more
than one replica, give the scheduler a shared lock; then one replica runs each night's purge and the
others skip it. The Redis lock loads `ioredis`, so add it to the project, or pass your own client as
`client`:

```typescript
import { SchedulerPlugin } from '@setu-ts/scheduler-plugin';

export const scheduler = SchedulerPlugin({
  distributedLock: {
    enabled: true,
    storage: 'redis',
    keyPrefix: 'data-retention:',
    url: 'redis://redis:6379',
    // Longer than a run can take: a lock that expires mid-run lets another replica start.
    ttlMs: 15 * 60_000,
  },
});
```

`RETENTION_MAX_PER_RUN` bounds how many records a run looks at, so a backlog — after an outage, or
when the retention period is shortened — is worked off over several nights instead of holding the
lock for hours. It bounds records, not time: size it, and the lock's `ttlMs`, so that many deletes
finish well inside the lock even when storage is slow. Run every replica on the same runtime build,
so they agree on Berlin's time-zone rules and on when the job is due.

## Batching and keyset pagination

The purge reads expired records a page at a time with `findPage`, continuing from each page's
`nextCursor`. A keyset cursor continues _after the last row read_, so the records it deletes do not
shift the next page. A record whose deletion fails gets a later `lastFailedAt`, which moves it later
in the order, so the purge also remembers the records it took on and skips one it meets again in the
same run. An offset would do both wrong: deleting rows moves the offset past rows never read.

```typescript
import type { FilterExpression, IStorage } from '@setu-ts/common';
import type { IDatabaseService } from '@setu-ts/database-plugin';

interface Verification {
  readonly id: string;
  readonly createdAt: number;
  readonly state: 'active' | 'held' | 'purging';
  readonly files: string[];
}

export async function purge(
  database: IDatabaseService,
  storage: IStorage,
  cutoff: number,
  maxPerRun: number,
): Promise<number> {
  const expired: FilterExpression = {
    type: 'and',
    filters: [
      { type: 'comparison', field: 'createdAt', operator: 'lt', value: cutoff },
      { type: 'comparison', field: 'state', operator: 'in', value: ['active', 'purging'] },
    ],
  };
  const repository = database.getRepository<Verification, string>('verifications');
  let deleted = 0;
  let cursor: string | null = null;
  do {
    const page = await repository.findPage({
      filter: expired,
      orderBy: { createdAt: 'asc' },
      limit: 100,
      ...(cursor === null ? {} : { cursor }),
    });
    for (const record of page.rows) {
      if (deleted === maxPerRun) return deleted;
      // Never rely on the filter alone for held rows.
      if (record.state !== 'active' && record.state !== 'purging') continue;
      // Claim it first, reading it again: a hold may have landed since the page was read.
      if (record.state === 'active') {
        const claimed = await database.transaction(
          async (scope) => {
            const claim = scope.getRepository<Verification, string>('verifications');
            if ((await claim.findById(record.id))?.state !== 'active') return false;
            await claim.update(record.id, { state: 'purging' });
            return true;
          },
          { isolation: 'serializable' },
        );
        if (!claimed) continue;
      }
      for (const path of record.files) await storage.delete(path); // then the files
      // then the record, counted only if this run removed it
      if (await repository.delete(record.id)) deleted += 1;
    }
    cursor = page.nextCursor;
  } while (cursor !== null);
  return deleted;
}
```

The example's `RetentionPurge` is this loop plus the counts, the cap flag and a per-record `try`, so
one failing record is counted and the run continues. Its claim also checks that the record's
`version` is still the one on the page, and a claim that loses to a concurrent change on PostgreSQL
(a hold, or another run's claim: `SerializationConflictError`) is counted in `conflicts`, logged
once per run as a warning with the count and no record id, and left for the next run. Startup
already refuses a database that cannot run a serializable transaction (see On a real database); if
the purge meets `UnsupportedIsolationLevelError` anyway, it stops the run with that error, after its
audit entry, instead of failing every record. Its cap also differs: it counts every record it looks
at, deleted, failed or skipped, where this sketch counts deletions only. And it selects `purging`
records of any age, so a record claimed before `RETENTION_DAYS` was raised is still finished, and
reads rows in `lastFailedAt` order: a record whose deletion fails gets the run's time there, so
records that keep failing go behind the others instead of using up every run's cap.

## Delete order and re-runs

Each record is **claimed, then its files are deleted, then the record**. If the process dies after
the claim, the record survives as `purging`, perhaps with its files already gone, and the next run
selects it again: deleting a file that is already gone does not fail, the purge counts that as done,
and deletes the record. (`storage.delete` answers `false` for it, except on S3 or B2 when the
provider's presence check is refused with 403, for example on S3 for a credential without
`s3:ListBucket`. There it answers `true` and `filesDeleted` counts the file again; the storage
plugin's README describes the check.) The other order would be worse: a record deleted first leaves
files that nothing lists any more, and storage cannot find them. `verifications.test.ts` crashes a
run between the two deletes and checks that the next run leaves nothing behind.

## Legal hold

`PUT /verifications/:id/hold` with `{ "legalHold": true }` puts a verification on hold. The purge's
filter never selects a `held` record, so a held record and its files stay however old they are. Each
run counts the expired records it kept because of a hold, so the audit trail shows the hold is
working. Clear the hold with `{ "legalHold": false }`, and the next run deletes the record if it has
expired.

A hold and a running purge cannot both win. A hold changes `state` in a serializable transaction
that reads the record, writes the change, and writes its audit entry; the purge claims a record
(`active` → `purging`) in a serializable transaction that reads the record again first. A hold that
lands after the purge read a page but before it claimed the record makes the claim find it `held`,
and the record is kept. A hold that arrives after the claim answers **409**: the record's files may
already be gone, so the route refuses rather than answer 200 for a hold the purge then ignores. A
record that no longer exists answers 404, and so does one the purge has claimed: `GET` does not
serve a record whose files may already be deleted.

Every hold placed or cleared writes an audit entry (`verification.hold` or `verification.release`)
naming the record's id and, as `metadata.version`, the version the change wrote (or, for a hold
refused with 409, the version it found), and nothing the record contains. The entry is written
through the change's own transaction (`audit.log(entry, { scope })`), so the change and its entry
commit together or not at all:

- An entry that cannot be written rolls the change back, and the route answers 500; a retry applies
  and audits it again.
- A repeat of a change already made writes no entry. A hold refused with 409 writes one with
  `result: 'failure'` and `reason: 'purging'`.
- Two requests that change the same record at once cannot both apply. On PostgreSQL the loser
  answers **409** (`SerializationConflictError`) and applied nothing; on the memory database they
  run one after the other. So no two entries carry the same version, and the versions give the order
  of the changes.

The trail shows when a hold was lifted; the next run's own entry counts what it deleted, without
ids.

**The routes have no authentication.** The example leaves them public so it runs as written, which
means anyone who can reach it can clear a hold and let the next run delete the record. Put
authentication in front of the routes, and authorize hold changes separately (a legal or compliance
role), before the example holds real data. Record the acting user on the hold entries as `userId`.

## Tenants

With one database per tenant (multi-tenancy's database isolation), run the purge once per tenant.
The tenant list is yours: the `tenants` array you pass to `MultiTenancyPlugin`, or your own tenants
table. The tenant registry only looks a tenant up by id; it cannot list them. Prefix each tenant's
storage paths with its id, so one tenant's purge can only reach its own files.

```typescript
import type { IMultiTenancyService } from '@setu-ts/common';

declare const tenancy: IMultiTenancyService;
declare const tenantIds: readonly string[]; // from your configuration or tenants table
declare function purgeTenant(
  repository: ReturnType<IMultiTenancyService['getRepositoryFor']>,
  tenantId: string,
): Promise<void>;

for (const tenantId of tenantIds) {
  const tenant = await tenancy.lookupTenant(tenantId);
  if (!tenant.present) continue; // removed since the list was read
  await purgeTenant(tenancy.getRepositoryFor(tenant.value.id, 'verifications'), tenant.value.id);
}
```

## Other copies of the data

Other services may hold copies: a search index, a reporting store, a CRM. Tell them through the
messaging plugin's transactional outbox: delete the record and write a "verification deleted" event
in the same transaction, and the relay publishes it afterwards. The event goes out only if the
delete committed, and it is not lost if the process dies before the relay runs. This needs
`MessagingPlugin({ outbox: { store: createDatabaseOutboxStore() } })` registered with a broker,
which this example does not include; the messaging plugin's README sets one up.

```typescript
import { CAPABILITIES } from '@setu-ts/common';
import type { IDatabaseService } from '@setu-ts/database-plugin';
import { defineIntegrationEvent, type IOutbox } from '@setu-ts/messaging-plugin';
import type { IServiceRegistry } from '@setu-ts/common';

export const verificationDeleted = defineIntegrationEvent<{ id: string }>({
  type: 'verifications.deleted',
  version: 1,
  topic: 'verifications.deleted.v1',
  parse: (value) => value as { id: string },
});

export async function deleteAndAnnounce(services: IServiceRegistry, id: string): Promise<void> {
  const db = services.get<IDatabaseService>(CAPABILITIES.DATABASE);
  const outbox = services.get<IOutbox>(CAPABILITIES.OUTBOX);
  await db.transaction(async (uow) => {
    await uow.getRepository('verifications').delete(id);
    await outbox.write(uow, verificationDeleted, { id });
  });
  outbox.dispatch();
}
```

The event carries the id only: a consumer that holds a copy keyed by it deletes its own.

## Evidence: audit and metrics

Each run writes one audit entry through the audit plugin:

| Field      | Value                                                                                                                                                                                 |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `action`   | `retention.purge`                                                                                                                                                                     |
| `resource` | `verification`                                                                                                                                                                        |
| `result`   | `success`, or `failure` when any record could not be deleted or an error stopped the run                                                                                              |
| `metadata` | `cutoff`, `recordsDeleted`, `filesDeleted`, `heldKept`, `failures`, `conflicts` (claims a concurrent change won), `capped` (the cap stopped the run), `aborted` (an error stopped it) |

A run that an error stops (the database going away mid-purge) still writes its entry, with the
counts of what it did before the error, `aborted: true` and `heldKept: null`, and then fails with
the error. It never carries a record id, a path or anything a verification contained, so the trail
that proves the deletion does not keep the data it deleted. Hold changes write entries of their own,
`verification.hold` and `verification.release`, which do name the record's id and carry
`metadata.version`, plus `reason` on a failure (see Legal hold).

Two counters on `/metrics` exist from startup, at 0 before the first night:
`retention_records_purged_total` and `retention_records_failed_total`. Alert when the failed counter
keeps growing: those records are retried every night and fail every night.

The trail lives in the example's own database: `AuditPlugin({ storage: 'database' })` with the
client in `src/audit-db-client.ts`, which writes to the database's `audit_logs` entity. Holds need
that storage: a hold logs its entry with `{ scope }`, which the audit plugin's `memory`, `log` and
`file` storage refuse with `AuditScopeUnsupportedError`, so every hold would answer 500. A hold's
entry goes through the hold's transaction; the purge's run entry, written after the run, goes
through the client. On the memory database the trail lasts as long as the process; on PostgreSQL it
is the `audit_logs` table above.

## Testing

`verifications.test.ts` runs the purge and the hold path on the real composition with a fixed clock:
`run(now)` takes the time, and each record is written with the `createdAt` its case needs. Its audit
store writes the way the database storage does, through the caller's transaction when given one. It
covers expired records deleted with their files, newer records kept, held records kept, the per-run
cap, a crash between the file and record deletes followed by a re-run, a file delete that keeps
failing, a hold placed before and after the purge claims a record, a run an error stops, a failed
create, overlapping runs, an audit store that refuses a hold or a release, an entry that stays
unseen until its change commits, concurrent hold changes taking turns, a claim that loses to a hold,
the 409 for a refused transaction, a record that keeps failing, a claimed record after the retention
period grows, and the audit entry's exact shape. A negative control runs two holds through the same
code with the isolation taken away and shows both apply from one read:

```typescript
import assert from 'node:assert/strict';
import { it } from 'node:test';

declare const run: (now: number) => Promise<{ recordsDeleted: number; heldKept: number }>;
declare function seed(ageDays: number, legalHold: boolean): Promise<void>;

it('deletes expired records and keeps held ones', async () => {
  const now = Date.parse('2025-06-01T01:00:00Z');
  await seed(31, false);
  await seed(90, true);
  const report = await run(now);
  assert.equal(report.recordsDeleted, 1);
  assert.equal(report.heldKept, 1);
});
```

`test/app.test.ts` checks that the job is due at the next 03:00 on Berlin's clock, that a bad
`RETENTION_DAYS` stops startup, and that the audit plugin's own storage reads back a hold's entry
and a run's entry from the example's database.

`test/serializable-check.test.ts` boots the application on an adapter that declares no isolation
level and checks that startup fails with `UnsupportedIsolationLevelError`, logged once by name; it
also boots on the memory database, and checks that a probe failing for another reason, never
answering, or throwing at once does not stop startup, while a refusal thrown at once still does.

`test/postgres.test.ts` runs on PostgreSQL when `OUTBOX_POSTGRES_URL` is set, in a schema of its own
that it drops afterwards: two concurrent holds of which one applies and the other gets
`SerializationConflictError`; a failing audit write that rolls the change back; an entry unseen by
other connections until the change commits; the purge's claim against a concurrent hold, where
exactly one wins; and the negative control, in which both holds apply without serializable
isolation.

## What it cannot do

- **Who may change a hold.** The routes are public; see Legal hold.
- **Backups and point-in-time recovery still hold the data.** Deleting a row does not delete it from
  database backups, snapshots, write-ahead-log archives or object-store versions. Those keep it for
  their own retention period, which the operator sets. Make that period part of your retention
  statement, or shorten it to match.
- **Logs.** The purge never logs record contents, but request logs from when a verification was
  created are kept for as long as your log retention says.
- **Copies elsewhere.** The outbox event above tells other services; it cannot make them delete.
