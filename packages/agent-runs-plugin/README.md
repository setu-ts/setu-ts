# @setu-ts/agent-runs-plugin

Durable agent runs over AI SDK 7. A run persists model responses before tools execute, uses fenced
leases across instances, stores approvals with deadlines, and replays retained UI-message chunks.
The application supplies its model and database. This package owns persistence and recovery.

Install `@setu-ts/agent-runs-plugin`, `ai@^7.0.159`, `@setu-ts/database-plugin` and
`@setu-ts/idempotency-plugin` beside your other Setu packages. The SDK is a required peer, loaded
once at registration with a guarded dynamic import. The supported SDK range is `^7.0.159`.

## Registration

```ts
import type { LanguageModel } from 'ai';
import { AgentRunsPlugin, defineAgentRun } from '@setu-ts/agent-runs-plugin';
import { createDatabaseAgentRunStore } from '@setu-ts/database-plugin';

export function runs(model: LanguageModel) {
  return AgentRunsPlugin({
    store: createDatabaseAgentRunStore(),
    definitions: [defineAgentRun({
      name: 'assistant', version: '1', model: () => model, maxOutputTokens: 1024,
    })],
  });
}
```

Register `RuntimePlugin`, `DatabasePlugin` and
`IdempotencyPlugin({ transactional: { store: createDatabaseIdempotencyStore(), purge: { schedule: false } } })`
before this plugin. Without the `transactional` option the plugin refuses to start: `register`
throws a `TypeError` naming the option, because every tool call runs inside `idempotency.within`.
Scheduled idempotency purging instead needs a scheduler. The run plugin provides
`CAPABILITIES.AGENT_RUNS` (`IAgentRunService`); no routes are installed automatically. See the
[complete route guide](https://github.com/setu-ts/setu-ts/blob/main/docs/durable-runs.md) and
[public API](https://github.com/setu-ts/setu-ts/blob/main/PUBLIC_API.md#durable-agent-runs-setu-tscommon--setu-tsagent-runs-plugin--setu-tsdatabase-plugin).

## Starting from a job or scheduler

<!-- version:history -->

Since 0.13.0, `runs.startAs({ tenantId: 't1', principalId: 'u1' }, 'assistant', { messages: [] })`
creates a run without retaining a request context. Resolve `runs` from `CAPABILITIES.AGENT_RUNS`.
The tenant must be a string (empty means no tenant), and the principal must be a non-empty string or
`null`; invalid identity fails with `AgentRunStateError` before storage. Request reads, streams and
decisions retain the same tenant and principal access rules. `startAs` does not invoke
`background(ctx, work)`: on a runtime that ends work with a request, such as Workers, execution
continues in that process or is picked up by the next sweep. Custom implementations of
`IAgentRunService` must add this required member when upgrading.

## Configuration

| Option            | Default  | Meaning                                                                                        |
| ----------------- | -------- | ---------------------------------------------------------------------------------------------- |
| `store`           | required | `IAgentRunStore` or registry factory; verified at registration                                 |
| `definitions`     | required | Nonempty definitions with unique names                                                         |
| `leaseMs`         | 30000    | Renew every third of the lease and before each model/tool call; must exceed three skew margins |
| `maxClockSkewMs`  | 5000     | Takeover grace, at most 60000                                                                  |
| `sweepIntervalMs` | 5000     | Zero disables the interval; call `sweep()` from Workers cron                                   |
| `sweepBatch`      | 25       | Limit for each sweep query                                                                     |
| `retentionMs`     | 86400000 | Retain terminal runs and child rows                                                            |
| `flushIntervalMs` | 100      | Chunk batch timer                                                                              |
| `flushChunks`     | 64       | Chunk batch count                                                                              |
| `maxLogBytes`     | 8388608  | Stop retaining text/reasoning deltas beyond this bound; keep structural chunks                 |
| `pollIntervalMs`  | 250      | Cross-instance stream polling                                                                  |
| `maxInputBytes`   | 262144   | UTF-8 JSON input bound; refusal carries 413                                                    |
| `background`      | absent   | Receives `(ctx, work)` for hosts requiring explicit background lifetime                        |

Input messages may be `user` or `assistant`; their parts pass through except tool parts
(`tool-call`, `tool-result`, `tool-approval-*`), and `role: 'tool'` messages are dropped. `image`
and `file` parts survive a JSON round trip, so an image part's `image` field and a file part's
`data` field must already be JSON values: a base64 string or a URL. A `Uint8Array` becomes an
index-keyed object, not bytes. The whole encoded input counts against `maxInputBytes` (default
262144; over it, `start` is refused with 413). A tool's result reaches the model as
`{ type: 'json' }` or `{ type: 'error-text' }`, so a tool cannot return an image to the model as an
image.

Definitions require `name`, `version`, `model(run)` and `maxOutputTokens`; `maxSteps` defaults to 20
(1–1000). Optional `system`, `tools`, `toolsContext`, `compatibleVersions`, `approval`,
`canAccess(principal, run)` and `timeouts: { modelMs?, toolMs?, toolAttempts? }` are consumed on the
execution and access paths. `model` and `toolsContext` may be asynchronous; the time they take
counts against `modelMs` and `toolMs`. Another key in `timeouts` is refused. Model timeouts fail
with `execution-failed`. A timed-out tool call stays `running` and stops renewing its lease; after
lease expiry plus `maxClockSkewMs`, the sweep resumes it. Transactional idempotency replays a
committed result or re-runs a rolled-back call; if the timed-out transaction is still open, the
resumed call gets a 409 and defers to a later sweep (on PostgreSQL it may instead wait on the open
claim until `toolMs`, holding a second connection), and either counts as another attempt. After
`toolAttempts` timed-out attempts of the same call (default 3, positive integer, used only with
`toolMs`), the run fails with `tool-timeout`. A timed-out transaction that is still open can commit
after the run fails, and it may belong to an earlier attempt, since a conflict can use up the last
one without running the tool; there is no abandoned-call commit marker. Each timed-out transaction
that is still open keeps a database connection, and a resumed call waiting on its claim keeps
another, so recovery needs connections to be free: set a server-side bound so a stuck transaction is
ended and releases its connection. On PostgreSQL, `idle_in_transaction_session_timeout` ends a
transaction left idle while the tool waits on something else, and `statement_timeout` bounds a
single SQL statement that is still running; the first covers a hung tool, the second only a slow
query. Bound outside calls inside the tool itself. `canAccess` governs `get`, `respond` and
`cancel`; by default only the starting principal (or, for a run started without one, anyone in the
tenant) passes, and a refusal is a 404. When nobody could tell who the caller is, because
authentication itself failed, starting a run, deciding an approval and every refusal answer 503 (or
500 when a callback answered with an unusable user), the same for a run that exists and one that
does not; a run anyone in the tenant may read stays readable. Starting a run or deciding an approval
on a run the caller may see, with a request user whose `id` is not non-empty text throws
`TypeError`, and nothing is stored. Models are supplied per call, so tenant quotas and budget
middleware can wrap them using the persisted run identity; see
[Budgeting a run](https://github.com/setu-ts/setu-ts/blob/main/docs/durable-runs.md#budgeting-a-run).
Approval policies map tool names to `true` or an async predicate, with `timeoutMs` default 86400000,
maximum 2592000000, and optional `canDecide(principal, run)`. The default requires matching, defined
principal ids. Custom tool context comes only from that tool's entry in `toolsContext(run, call)`.

## Storage and guarantees

`createDatabaseAgentRunStore({ entities?, database? })` defaults to entities `AgentRun`,
`AgentRunEntry`, `AgentRunChunks`, `AgentRunApproval`. The run row contains identity, input,
version, lease, committed counters, approval ids, tool timeout key/count and status; child rows
contain `runId`, `tenantId` and `seq`. Provision tables/models before starting SQL adapters. Drizzle
needs all four in `drizzleTables`; Prisma needs corresponding models. Use JSON columns for input,
messages, chunks and tool input, a JSON approvalIds column on runs, string toolTimeoutKey and
integer toolTimeouts columns on runs (initially empty and zero), a numeric stepChunkStart column on
entries, 64-bit numeric timestamps, primary keys on `id`, and indexes on run
status/leaseUntil/updatedAt, approval status/deadline and child runId/seq. Child rows also store the
writer's `leaseVersion`; a custom `IAgentRunStore` must return it on each `AgentRunChunkBatch`,
since it is the event-id epoch. A run row the store cannot decode is marked `failed` (`invalid-row`)
by the sweep, and deleted with its children once past retention, so ill-formed rows cannot fill a
sweep batch. `verify()` refuses missing native conditional update/delete support, and runs each
sweep query once: an adapter that cannot serve one is refused at startup with `query-unsupported`.
DynamoDB and Bigtable are refused that way, since they order by one sort key only and the sweep
orders overdue approvals by deadline, then id. Backend query support and the idempotency
transactional store's requirements both apply; this is not a claim that every backend can execute
every query.

Tool database writes through `call.unitOfWork` commit with their idempotency result. Outside API
effects may repeat after a crash or a tool timeout before commit: pass `call.idempotencyKey` to the
outside API. `within` conflicts leave the run for recovery; other idempotency failures fail it. A
tool exception rolls back and becomes a value-free tool error. SDK tool input deltas are not
retained. Truncated logs retain one `data-setu-log-truncated` marker, while connected clients still
receive deltas.

Errors are shared from common: missing/cross-tenant 404, conflicting state 409, forbidden approval
403, repeated decision 409, input bound 413 and unavailable store 503. Served details contain no
provider messages or request values. Definition and lease errors are internal.

A failed model call logs the original error's class and HTTP status hint at `warn` (for example,
`QuotaExceededError` and 429). It never logs the provider message or inputs. An error chunk with no
captured cause keeps the generic `Error` fallback.

Cancelling a replay stream aborts its pump and waits for the store read already in flight. It starts
no new read after cancellation. A client disconnect does the same: the stream stays open until that
read settles, so the request's cleanups run after it, and a request that is already aborted starts
no read. The wait has no separate bound: configure a bound on the store, such as pg `query_timeout`,
so response cleanup can finish.

## Tables

The example schema is PostgreSQL, and it is the exact DDL the
[durable agent example](https://github.com/setu-ts/setu-ts/blob/main/apps/durable-agent/schema.sql)
applies with `npm run db:setup`:

```sql
CREATE TABLE IF NOT EXISTS agent_runs (
  id               text    PRIMARY KEY,
  tenant_id        text    NOT NULL,
  principal_id     text,
  definition       text    NOT NULL,
  version          text    NOT NULL,
  status           text    NOT NULL,
  input            jsonb   NOT NULL,
  lease_owner      text    NOT NULL,
  lease_version    bigint  NOT NULL,
  lease_until      bigint  NOT NULL,
  entry_count      integer NOT NULL,
  approval_ids     jsonb   NOT NULL,
  chunk_count      integer NOT NULL,
  step_chunk_start integer NOT NULL,
  tool_timeout_key text NOT NULL,
  tool_timeouts integer NOT NULL,
  cancel_requested boolean NOT NULL,
  error            text,
  created_at       bigint  NOT NULL,
  updated_at       bigint  NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_runs_status ON agent_runs (status, lease_until, updated_at);

CREATE TABLE IF NOT EXISTS agent_run_entries (
  id               text    PRIMARY KEY,
  run_id           text    NOT NULL,
  tenant_id        text    NOT NULL,
  seq              integer NOT NULL,
  kind             text    NOT NULL,
  messages         jsonb   NOT NULL,
  finish_reason    text,
  usage            jsonb,
  tool_call_id     text,
  step_chunk_start integer,
  lease_version    bigint  NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_run_entries_run ON agent_run_entries (run_id, seq);

CREATE TABLE IF NOT EXISTS agent_run_chunks (
  id            text    PRIMARY KEY,
  run_id        text    NOT NULL,
  tenant_id     text    NOT NULL,
  seq           integer NOT NULL,
  chunks        jsonb   NOT NULL,
  lease_version bigint  NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_run_chunks_run ON agent_run_chunks (run_id, seq);

CREATE TABLE IF NOT EXISTS agent_run_approvals (
  id            text    PRIMARY KEY,
  run_id        text    NOT NULL,
  tenant_id     text    NOT NULL,
  seq           integer NOT NULL,
  tool_call_id  text    NOT NULL,
  tool_name     text    NOT NULL,
  input         jsonb,
  status        text    NOT NULL,
  deadline      bigint  NOT NULL,
  decided_by    text,
  decided_at    bigint,
  reason        text,
  lease_version bigint  NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_run_approvals_status ON agent_run_approvals (status, deadline);
CREATE INDEX IF NOT EXISTS agent_run_approvals_run ON agent_run_approvals (run_id, seq);
```

- `agent_runs` holds the run row: identity, input, version, lease, committed counters, approval ids
  and tool-timeout key/count, beside its status — the columns the sweep's status index orders.
- `agent_run_entries` holds one row per committed model entry (its rebuilt messages, finish reason
  and usage), ordered by `seq`.
- `agent_run_chunks` holds retained UI-message chunks per batch (`seq`), including the
  `data-setu-log-truncated` marker.
- `agent_run_approvals` holds pending and decided tool approvals with their deadline, decider and
  reason — the deadline/status pair its first index orders for the sweep.

The three child tables and the run row all carry `lease_version`; a custom `IAgentRunStore` must
return it, since it is the event-id epoch.

## Development

Use `pnpm test:coverage agent-runs-plugin --no-tooling` for the edit loop. Real PostgreSQL store and
process-kill tests are guarded by `AGENT_RUNS_PG_URL`; absent configuration leaves them unexercised.

## Exports

| Export                    | Kind      |
| ------------------------- | --------- |
| `AgentRunsPlugin`         | function  |
| `defineAgentRun`          | function  |
| `VERSION`                 | const     |
| `AgentRunApprovalOptions` | interface |
| `AgentRunContext`         | interface |
| `AgentRunDefinition`      | interface |
| `AgentRunsPluginOptions`  | interface |
| `AgentRunToolCall`        | interface |

Generated from the package barrel by `pnpm run docs:exports`; `pnpm run check:docs` fails when it
drifts.
