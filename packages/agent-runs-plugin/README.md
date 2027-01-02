# @setu-ts/agent-runs-plugin

Durable agent runs over AI SDK 7. A run persists model responses before tools execute, uses fenced
leases across instances, stores approvals with deadlines, and replays retained UI-message chunks.
The application supplies its model and database. This package owns persistence and recovery.

`setu add database agent-runs` installs the packages, writes `src/agent-runs.ts` with one example
run and registers it. Choose the run's model there. With `--type drizzle` it prints the two
registrations for you to add, the database first; on PostgreSQL it also writes the four
[tables](#tables).

By hand, install `@setu-ts/agent-runs-plugin`, `ai@^7.0.159`, `@setu-ts/database-plugin` and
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

Register `RuntimePlugin` and `DatabasePlugin` before this plugin. A definition that names a tool in
`transactionalTools` also needs
`IdempotencyPlugin({ transactional: { store: createDatabaseIdempotencyStore(), purge: { schedule: false } } })`;
without it the application does not start and the error names the option. To purge expired keys,
either register `SchedulerPlugin()` and omit `purge: { schedule: false }`, or call
`purgeTransactional()` on `IIdempotencyService` (`CAPABILITIES.IDEMPOTENCY`) periodically from one
maintenance runner. The plugin provides `CAPABILITIES.AGENT_RUNS` (`IAgentRunService`) and installs
no routes. See the
[complete route guide](https://github.com/setu-ts/setu-ts/blob/main/docs/durable-runs.md) and
[public API](https://github.com/setu-ts/setu-ts/blob/main/PUBLIC_API.md#durable-agent-runs-setu-tscommon--setu-tsagent-runs-plugin--setu-tsdatabase-plugin).

## The service

| Method                                   | What it does                                                            |
| ---------------------------------------- | ----------------------------------------------------------------------- |
| `start(ctx, definition, { messages })`   | Store a run and work on it in the background; returns `{ runId }`       |
| `respond(ctx, runId)`                    | Stream the run to the AI SDK's chat client, from `Last-Event-ID` on     |
| `get(ctx, runId)`                        | Status, messages, `uiMessages` for the chat, and open approvals         |
| `list(ctx, options?)`                    | The runs of the tenant that the caller may see, newest first            |
| `listApprovals(ctx, options?)`           | The open approvals the caller may see or decide, soonest deadline first |
| `decide(ctx, runId, approvalId, answer)` | Approve or refuse one tool call                                         |
| `cancel(ctx, runId)`                     | Stop a run                                                              |
| `retry(ctx, runId)`                      | Continue a failed run after its last finished step                      |
| `sweep()`                                | Expire approvals, take over abandoned runs, delete old ones             |

`start()` takes model messages. Convert a chat's messages first, with the SDK's
`convertToModelMessages()`. Anything else is refused with a 400 and no run is stored.

### Who may see a run

- Every method stays within the request's tenant.
- By default a run belongs to the user who started it. A run started without a user is open to its
  tenant. A definition's `canAccess(principal, run)` replaces this rule for `get`, `respond`,
  `cancel`, `retry` and `list`.
- A run the caller may not see is a 404, like one that does not exist. While authentication itself
  fails, both are a 503, or a 500 when a callback returned a user without a usable id.
- `approval.canDecide(principal, run)` says who may decide. The default is the user who started the
  run. Such a person finds the approval in `listApprovals()` even without `canAccess`, with the
  tool's name and input, but not the run or its messages.

### Lists

`list()` takes `status`, `principalId`, `limit` (1 to 100, default 25) and `cursor`;
`listApprovals()` takes `limit` and `cursor`. Pass the returned `cursor` to read on. A page can be
short or empty and still have a `cursor`, because runs the caller may not see are left out. The list
is finished when there is no `cursor`.

### From a job or a scheduler

`startAs`, `getAs`, `cancelAs` and `retryAs` take `{ tenantId, principalId }` instead of a request.
Take both values from your own data, never from a request body. `tenantId` is a string, empty for no
tenant; `principalId` is a non-empty string or `null`. `getAs`, `cancelAs` and `retryAs` find only a
run with exactly this tenant and user, and do not ask `canAccess`. None of them calls `background`:
on Workers the next sweep continues a run that was cut off.

## Configuration

| Option              | Default  | Meaning                                                                                        |
| ------------------- | -------- | ---------------------------------------------------------------------------------------------- |
| `store`             | required | `IAgentRunStore` or registry factory; verified at registration                                 |
| `definitions`       | required | Nonempty definitions with unique names                                                         |
| `leaseMs`           | 30000    | Renew every third of the lease and before each model/tool call; must exceed three skew margins |
| `maxClockSkewMs`    | 5000     | Takeover grace, at most 60000                                                                  |
| `maxCrashes`        | 5        | Fail a run whose process died this often without finishing a step (1 to 1000)                  |
| `sweepIntervalMs`   | 5000     | Zero disables the interval; call `sweep()` from Workers cron                                   |
| `sweepBatch`        | 25       | Limit for each sweep query                                                                     |
| `retentionMs`       | 86400000 | Retain terminal runs and child rows                                                            |
| `flushIntervalMs`   | 100      | Chunk batch timer                                                                              |
| `flushChunks`       | 64       | Chunk batch count                                                                              |
| `maxLogBytes`       | 8388608  | Stop retaining text/reasoning deltas beyond this bound; keep structural chunks                 |
| `pollIntervalMs`    | 250      | Cross-instance stream polling                                                                  |
| `maxInputBytes`     | 262144   | UTF-8 JSON input bound; refusal carries 413                                                    |
| `background`        | absent   | Receives `(ctx, work)` for hosts requiring explicit background lifetime                        |
| `onApprovalPending` | absent   | Called with `(approval, run)` for each approval a run waits for, for example to send a mail    |

`onApprovalPending` does not hold up the run, and an error in it is one warning in the log. It is
not called again after a crash, so use `listApprovals()` as the list of open work. A stop waits for
it up to the application's `hookTimeoutMs`. The approval is stored either way, and `listApprovals()`
still shows it. For slow mail, put the message on a queue inside the callback.

### A definition

`name`, `version`, `model(run)` and `maxOutputTokens` are required. Optional:

| Setting                                       | Meaning                                                                              |
| --------------------------------------------- | ------------------------------------------------------------------------------------ |
| `system`                                      | The system prompt; a `system` message in the input is refused                        |
| `tools`                                       | AI SDK tools with `execute`                                                          |
| `transactionalTools`                          | Names of the tools that run inside a database transaction                            |
| `toolsContext(run, call)`                     | A record by tool name; each tool gets only its own entry, checked by `contextSchema` |
| `maxSteps`                                    | Model calls per run, 1 to 1000, default 20                                           |
| `approval`                                    | `tools`, `timeoutMs` (default a day, at most 30 days) and `canDecide`                |
| `canAccess(principal, run)`                   | Who may see a run                                                                    |
| `timeouts: { modelMs, toolMs, toolAttempts }` | Bounds for one model call and one tool call                                          |
| `compatibleVersions`                          | Older versions whose stored runs this definition may continue                        |

`model` and `toolsContext` may be asynchronous; the time they take counts against `modelMs` and
`toolMs`. The model is chosen for each call, so budgets can wrap it with the stored identity of the
run; see
[Budgeting a run](https://github.com/setu-ts/setu-ts/blob/main/docs/durable-runs.md#budgeting-a-run).

Input messages are `user` or `assistant`. Tool parts and `role: 'tool'` messages are removed. Images
and files must be text already: base64 or a URL. A tool's result reaches the model as JSON or as an
error text, so a tool cannot return an image as an image.

## Tools

- **Input.** A tool's `inputSchema` is checked before the tool runs. The tool, `needsApproval` and a
  function in `approval.tools` get the checked value, with its defaults and conversions, such as a
  `Date` from `z.iso.datetime().transform((text) => new Date(text))`. A call that fails the check is
  a failed tool, and the model sees that.
- **Schema.** Every `inputSchema` must have a JSON Schema. `z.date()`, `z.bigint()`, `z.map()` and
  `z.set()` have none, and the application does not start with them.
- **Approval.** `approval.tools` maps a tool name to `true` or to `(input, run) => boolean`. A tool
  without an entry uses its own `needsApproval`. When such a function throws, the run fails and the
  tool does not run. The tool runs only with the value that a person or such a function saw. If the
  schema later produces another one, the call fails and the tool does not run. A call that needs a
  decision fails as a tool error, without asking anybody, when its value is not plain data: a
  BigInt, `Map`, `Set`, class instance, `NaN` or `Infinity`. Dates and `undefined` properties are
  allowed. Convert to such a type inside `execute`.
- **Errors.** An error in a tool goes to the model as `Agent tool failed.` and the run goes on.

### A tool can run twice

| The tool is                   | Database writes                                       | Runs again                                                                  |
| ----------------------------- | ----------------------------------------------------- | --------------------------------------------------------------------------- |
| named in `transactionalTools` | commit together with the tool's result, or not at all | not after it committed                                                      |
| any other tool                | are its own                                           | when its result was not stored: after a crash, an `app.stop()` or a timeout |

Both get the same `call.idempotencyKey` in `toolsContext` each time. Pass it to the service the tool
calls, so that service can tell a repeat. A named tool writes through `call.unitOfWork`; reading
that in another tool is an error that names the setting. A named tool's own `needsApproval` function
is asked before the transaction starts: it gets no context when `toolsContext` reads
`call.unitOfWork`.

A tool that ignores its abort signal can still be working on the old instance while the new one
starts it again.

A named tool holds a database connection for as long as it runs. Name only tools that need it, and
do not wait for slow services in them.

### Tool timeouts

The check of a tool's input and each function that decides on an approval get `timeouts.toolMs` too.
A check that takes longer is a tool error. Such a function that takes longer fails the run with
`execution-failed`, and `retry()` asks it again.

`timeouts.toolMs` aborts the signal a tool gets and gives up on the call. A sweep tries again once
the lease has run out, up to `toolAttempts` times (default 3); then the run fails with
`tool-timeout`. A tool that ignores its signal may still be working when the next attempt starts.

A named tool's transaction that is still open can commit after the run failed, and it holds a
connection until it ends. Set a bound in the database: on PostgreSQL
`idle_in_transaction_session_timeout` for a tool that hangs, and `statement_timeout` for a slow
query.

## How a run ends

| `status`    | `error` or `finishReason`                                                                              |
| ----------- | ------------------------------------------------------------------------------------------------------ |
| `completed` | `finishReason`: usually `stop`, `length`, `content-filter`, or `max-steps` when the steps were used up |
| `failed`    | `error`: `execution-failed`, `tool-timeout`, `crash-limit`, `version-incompatible` or `invalid-row`    |
| `cancelled` | none                                                                                                   |

- **Retry.** `retry()` continues a failed run after its last finished step. A finished tool does not
  run again, and an unfinished one gets the same key. The result of a named tool is kept a day
  longer than `retentionMs`, at most 30 days; a run that no instance continues for longer than that
  can run the tool again. Of two retries at the same moment one wins; the other gets a 409. A run
  whose retention time is over cannot be retried.
- **Clean stop.** `app.stop()` hands every active run back, and another instance continues it at its
  next sweep. Only a run inside a named tool waits until its lease has run out.
- **Crash.** Another instance takes the run over after `leaseMs` plus `maxClockSkewMs`. After
  `maxCrashes` such takeovers without a finished step the run fails with `crash-limit`. A clean stop
  does not count.

A failed run and a failed tool are each one warning in the log, with the definition, the tool and
the class of the error, and its HTTP status if it has one. A call whose input is refused while the
model still answers is not logged; the model gets the reason. The message and the input are not
logged, except the hint to name a tool in `transactionalTools`, which holds no values.

## Storage

`createDatabaseAgentRunStore({ entities?, database? })` uses the entities `AgentRun`,
`AgentRunEntry`, `AgentRunChunks` and `AgentRunApproval`. Create their tables before the start.
Drizzle needs all four in `drizzleTables`, Prisma needs a model for each.

The database must support conditional updates and deletes and sorting by two fields; the plugin
checks this at the start and refuses with `conditional-writes-unsupported` or `query-unsupported`.
DynamoDB and Bigtable cannot do it.

A run row that cannot be read is marked `failed` (`invalid-row`) by the sweep and deleted after its
retention time.

Refusals carry a status and a fixed text without values: 400 for input, a decision or list options
that are not valid, 403 for a decision by someone who may see the run but not decide, 404 for a run
that is not there, 409 for an action the run's state does not allow or a wrong identity in a method
that ends in `As`, 413 for input that is too long, 503 for a store that does not answer.

Cancelling a stream, or a client that disconnects, waits for the store read already under way. Set a
bound on the store, such as `query_timeout` of pg, so the response can finish.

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
  crashes integer NOT NULL,
  cancel_requested boolean NOT NULL,
  error            text,
  created_at       bigint  NOT NULL,
  updated_at       bigint  NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_runs_status ON agent_runs (status, lease_until, updated_at);
CREATE INDEX IF NOT EXISTS agent_runs_tenant_created ON agent_runs (tenant_id, created_at, id);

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
CREATE INDEX IF NOT EXISTS agent_run_approvals_tenant_pending
  ON agent_run_approvals (tenant_id, status, deadline, id);
CREATE INDEX IF NOT EXISTS agent_run_approvals_run ON agent_run_approvals (run_id, seq);
```

- `agent_runs` holds the run row: identity, input, version, lease, committed counters, approval ids,
  tool-timeout key and count, and the crashes since the last finished step. The first index serves
  the sweep, the second `list()`.
- `agent_run_entries` holds one row per committed model entry (its rebuilt messages, finish reason
  and usage), ordered by `seq`.
- `agent_run_chunks` holds retained UI-message chunks per batch (`seq`), including the
  `data-setu-log-truncated` marker.
- `agent_run_approvals` holds pending and decided tool approvals with their deadline, decider and
  reason. The first index serves the sweep, the second `listApprovals()`.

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
