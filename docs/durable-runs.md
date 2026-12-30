# Durable agent runs

Use durable runs when a model/tool conversation must survive a restart, a human approval or a
browser reconnect. Setu persists one SDK model call at a time and executes tools after its model
entry commits. Applications continue to choose their own model providers and budget middleware. For
model access and tenant quota recipes, see [AI SDK recipes](./ai.md).

The [durable agent example](../apps/durable-agent) runs all of it: a support agent whose refund
waits for a person's approval, a page that resumes the stream after a reload, and a run that a
restarted server finishes. [Examples](./examples.md#durable-agent) walks through it.

## Install and register

```sh
pnpm add @setu-ts/agent-runs-plugin @setu-ts/database-plugin @setu-ts/idempotency-plugin @setu-ts/auth-plugin @setu-ts/messaging-plugin @ai-sdk/openai-compatible ai@^7.0.159 zod
```

This complete route composition accepts a model chosen by the application. Replace the memory
database with a persistent database and provision the four run entities before production use.
Authenticate and resolve the tenant before these routes; identity comes from the server context.

```ts
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { DatabasePlugin, createDatabaseAgentRunStore, createDatabaseIdempotencyStore } from '@setu-ts/database-plugin';
import { IdempotencyPlugin } from '@setu-ts/idempotency-plugin';
import { AgentRunsPlugin, defineAgentRun } from '@setu-ts/agent-runs-plugin';
import { CAPABILITIES } from '@setu-ts/common';
import type { IAgentRunService, IRequestContext } from '@setu-ts/common';
import type { LanguageModel } from 'ai';
import { z } from 'zod';

export function createRunsApp(model: LanguageModel) {
  const app = createApplication({plugins: [
    RuntimePlugin(),
    DatabasePlugin({type: 'memory'}),
    IdempotencyPlugin({transactional: {store: createDatabaseIdempotencyStore(),purge: {schedule: false}}}),
    AgentRunsPlugin({store: createDatabaseAgentRunStore(),definitions: [defineAgentRun({
      name: 'assistant',version: '1',model: () => model,maxOutputTokens: 1024,
    })]}),
  ]});
  const runs = (ctx: IRequestContext) => ctx.services.get<IAgentRunService>(CAPABILITIES.AGENT_RUNS);
  const input = z.object({messages: z.array(z.object({role: z.literal('user'),content: z.string()}))});
  app.router.post('/runs',async ctx => {
    const started = await runs(ctx).start(ctx,'assistant',input.parse(await ctx.request.json()));
    return ctx.response.status(202).json(started);
  });
  app.router.get('/runs/:id',async ctx => ctx.response.json(await runs(ctx).get(ctx,ctx.params['id']!)));
  app.router.get('/runs/:id/stream',ctx => runs(ctx).respond(ctx,ctx.params['id']!));
  app.router.post('/runs/:id/approvals/:approval',async ctx => {
    const decision = z.object({approved: z.boolean(),reason: z.string().max(1024).optional()}).parse(await ctx.request.json());
    await runs(ctx).decide(ctx,ctx.params['id']!,ctx.params['approval']!,{approved: decision.approved,...(decision.reason === undefined ? {} : {reason: decision.reason})});
    return runs(ctx).respond(ctx,ctx.params['id']!);
  });
  app.router.post('/runs/:id/cancel',async ctx => {
    await runs(ctx).cancel(ctx,ctx.params['id']!);
    return ctx.response.status(202).json({accepted: true});
  });
  return app;
}
```

The run service installs no routes; your middleware decides who may start runs. Reading, streaming
and cancelling a run is limited to the principal that started it, or to anyone in the tenant for a
run started without a principal. A definition's `canAccess(principal, run)` replaces that rule, for
example to let a support role read every run in the tenant. Every refusal, like another tenant's
run, is the same 404 as a missing id; while authentication itself is failing, both are 503 (or 500
when a callback answered with an unusable user). `get` supplies status, rebuilt messages and pending
approvals for a page reload. Input messages may be `user` or `assistant`; the system prompt belongs
to the definition's `system`, and a `system` message is refused at `start`. Their parts pass through
except tool parts (`tool-call`, `tool-result`, `tool-approval-*`), and `role: 'tool'` messages are
dropped. `image` and `file` parts survive a JSON round trip, so an image part's `image` field and a
file part's `data` field must already be JSON values: a base64 string or a URL. A `Uint8Array`
becomes an index-keyed object, not bytes. The whole encoded input counts against `maxInputBytes`
(default 262144; over it, `start` is refused with 413). A tool's result reaches the model as
`{ type: 'json' }` or `{ type: 'error-text' }`, so a tool cannot return an image to the model as an
image.

## Tools and approvals

Definitions accept SDK tools with `execute`. `toolsContext(run, call)` returns a record keyed by
tool name, and each tool receives only its own entry, validated by its `contextSchema`. The call
includes `idempotencyKey` and `unitOfWork`; the run includes the persisted tenant/principal
identity, services and abort signal. The `model(run)` callback is evaluated per model call, so wrap
tenant budgeting there using that identity rather than a request that no longer exists. Both
callbacks may be asynchronous, for example to read a tenant's settings first.

### Budgeting a run

A run has no request, but `AgentRunContext` carries the tenant, principal, abort signal and services
required by `BudgetScope`. Save the **Budget middleware** and **Usage delivery** fences from
[the AI guide](ai.md) as `./chat.budget.ts` and `./usage.ts`. Register the database and outbox
services (`CAPABILITIES.DATABASE` and `CAPABILITIES.OUTBOX`) in the application. Build the quota
once at composition and pass that same quota to the chat route's budget middleware, so HTTP calls
and durable runs share one budget. The application's own runtime exists only after `app.start()`, so
pass `createRuntimeServices()` from `@setu-ts/runtime`, created once beside the plugin list.

```ts
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { wrapLanguageModel } from 'ai';
import { defineAgentRun } from '@setu-ts/agent-runs-plugin';
import { createQuota, MemoryQuotaStore } from '@setu-ts/auth-plugin';
import type { IQuota } from '@setu-ts/auth-plugin';
import { CAPABILITIES } from '@setu-ts/common';
import type { IRuntimeServices } from '@setu-ts/common';
import type { IDatabaseService } from '@setu-ts/database-plugin';
import type { IOutbox } from '@setu-ts/messaging-plugin';
import { budgetMiddleware } from './chat.budget.ts';
import type { BudgetPrices } from './chat.budget.ts';
import { writeUsage } from './usage.ts';

function memoryQuota(runtime: IRuntimeServices): IQuota {
  return createQuota({ name: 'ai-spend', store: new MemoryQuotaStore(runtime), runtime,
    limit: 1_000_000, window: 'utc-month' });
}

// Call once beside the plugin list, then share the returned quota with the chat route.
export function createBudgetedAssistant(runtime: IRuntimeServices) {
  const quota = memoryQuota(runtime);
  const provider = createOpenAICompatible({ name: 'provider',
    baseURL: runtime.env['MODEL_BASE_URL'] ?? 'http://localhost:8000/v1',
    ...(runtime.env['MODEL_API_KEY'] === undefined ? {} : { apiKey: runtime.env['MODEL_API_KEY'] }), includeUsage: true });
  const model = provider.chatModel(runtime.env['MODEL_ID'] ?? 'model');
  // Example integer billing units; use conservative prices and media bounds for your model.
  const prices: BudgetPrices = { inputPrice: 1, outputPrice: 4, perMessage: 128, perFile: 4096 };
  const assistant = defineAgentRun({
    name: 'assistant', version: '1', maxOutputTokens: 1024,
    model: (run) => {
      const db = run.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
      const outbox = run.services.get<IOutbox>(CAPABILITIES.OUTBOX);
      return wrapLanguageModel({ model, middleware: budgetMiddleware(run, quota, runtime, prices,
        (record) => writeUsage(db, outbox, record)) });
    },
  });
  return { assistant, quota };
}
```

A run started without a tenant (`tenantId: ''`) is still accepted by `start`, but its first model
call throws the middleware's `A server-resolved tenant is required`, so the run ends
`execution-failed`: start budgeted definitions only with a tenant. The quota returned by
`createBudgetedAssistant(runtime)` is the one captured by every model call; use the same object for
the HTTP chat route's budget middleware.

### Approvals

Set `approval.tools` to a map of tool names to `true` or
`(input, run) => boolean | Promise<boolean>`. The policy outcome is stored before execution.
Approval deadlines default to a day, with a 30-day maximum. Default authorization requires a defined
original principal equal to the decider; `canDecide(principal, run)` can apply your reviewer policy.
A decision's optional `reason` must be a string of at most 1,024 characters. A second decision
receives 409. A decider who may see the run (`canAccess`) but not decide it receives 403; anyone who
may neither see nor decide it receives the same 404 as a missing run. Expired calls produce an SDK
`execution-denied` result with `timed out`.

## Recovery and stream resume

Claim versions fence writes from old workers. A sweep takes abandoned runs only after the lease and
clock-skew margin. The model reply commits before tools: restarting between them executes the stored
calls without another provider call. An interrupted provider call is retried with a `reset-step`
chunk so the SDK client removes that attempt's partial message parts. Definition versions must
match, or be explicitly listed in `compatibleVersions`; otherwise the run fails with
`version-incompatible` before model/tool execution.

The UI message id is the run id. Responses carry the SDK UI-message SSE headers and `x-setu-run-id`.
Event ids are `<batch>.<index>.<epoch>`, the epoch being the lease version of the instance that
wrote the chunk. `Last-Event-ID` resumes after that exact chunk while the log agrees with it.
Without a header, the SDK replays from the start; its transport's default `resumeStreamIsReplay`
applies that replay to the same message. A waiting response ends after the approval request without
a finish chunk; the guide's sample decide route streams the continued run from the decide request,
while the example app answers `202` and its client reopens `GET /runs/:id/stream` with
`Last-Event-ID` and backoff. A terminal run without an event id returns 204, the SDK's
nothing-to-resume signal. A terminal run with an event id serves the retained remainder.

An id the log cannot honour means the client's view has diverged: it names a position past the
committed log, or one a different instance wrote, which happens when an instance dies with chunks it
had streamed but not yet stored and another takes the run over. The stream then sends a
`data-setu-replay` chunk followed by the whole stored log from the start. A client that handles the
stream itself must discard the message it has built when it sees that chunk and rebuild it from what
follows. AI SDK clients replay from the start by default and are unaffected. An id that does not
parse is ignored, and the stream replays from the start without the marker.

Same-instance clients subscribe before replay and receive unflushed chunks. Other instances poll
committed batches. Cancellation aborts a local in-flight call immediately, or a remote holder on its
next renewal. Client disconnection ends its tail, leaving the detached run available to resume.

Replay cancellation waits for its pump's store read already in flight. No further read starts after
cancellation. This wait has no separate bound; configure the store's own call bound (for example pg
`query_timeout`) so response cleanup can finish.

## What exactly-once means here

Tool database writes through the supplied unit of work commit with their idempotency result. A
replay returns that result without executing the tool. An outside API call can repeat if a process
dies, or the call times out, before that transaction commits: pass the stable `call.idempotencyKey`
to the outside API's own idempotency mechanism. Tool exceptions leave `within`, roll back database
writes and become safe tool-error entries. A tool timeout (`timeouts.toolMs`) leaves the run
`running` and stops lease renewal without releasing the lease. After lease expiry plus
`maxClockSkewMs`, the sweep resumes the call: `within` replays its recorded result if the
transaction committed, or re-runs it if it rolled back. If the timed-out transaction is still open,
the resumed call either gets a 409 (the holder stops for a later sweep) or, on PostgreSQL, waits on
the open claim until `toolMs` passes, holding a second connection meanwhile. Either way it counts as
another timed-out attempt, so a transaction that never settles still reaches the limit.
`timeouts.toolAttempts` bounds timed-out attempts per call (positive integer, default 3, used only
with `toolMs`); reaching the limit fails the run with `tool-timeout`. A timed-out transaction that
is still open can commit after the run fails, and because a conflict can use up the last attempt
without running the tool, it may belong to an earlier attempt. An abandoned-call marker that refuses
such a commit is not implemented. Each timed-out transaction that is still open keeps a database
connection, and a resumed call waiting on its claim keeps another, so recovery needs connections to
be free: set a server-side bound so a stuck transaction is ended and releases its connection. On
PostgreSQL, `idle_in_transaction_session_timeout` ends a transaction left idle while the tool waits
on something else, and `statement_timeout` bounds a single SQL statement that is still running; the
first covers a hung tool, the second only a slow query. Model deadlines (`timeouts.modelMs`) still
fail with `execution-failed`. Configuration, store and oversized-result errors fail the run.
Configure a transactional idempotency store as above. Without the `transactional` option the plugin
refuses to start: `register` throws a `TypeError` naming the option, because every tool call runs
inside `idempotency.within`.

## Workers, bounds and storage

On Workers use `sweepIntervalMs: 0` and call `sweep()` from a Cron Trigger. Supply
`background: (ctx, work) => ctx.services.get<ICloudflareBindings>(CAPABILITIES.CLOUDFLARE).waitUntil(work)`
in application code, importing that interface from the Cloudflare plugin. A host may cut off work
after its background lifetime; the sweep resumes from stored state. Runs do not execute in
`ctx.defer`. Node, Deno and Bun keep the detached promise in process. To start a run outside a
request, for example from a queue job, call `startAs({ tenantId, principalId }, definition, input)`
with a server-owned identity; it calls no background hook, so on Workers a run cut off by eviction
resumes at the next sweep.

Await `sweep()` or pass its promise to the Cron Trigger's execution context. It claims its whole
batch and purges retention first, then waits for the work it recovered to finish or park, keeping
that invocation's lifetime attached to its recovered runs. A sweep started while another is still
running on the same instance returns at once with zero counts. Called from a request, a sweep
finishes after the response when its promise is handed to `runtime.waitUntil`. Where that is absent,
as on Node, Deno and Bun by default, await the sweep.

A run that fails is logged at `warn` (`Agent run failed.`) with its definition name, the error's
original class name and any HTTP status hint, never its message, inputs or ids. A failed model call
preserves the error passed to the UI stream's `onError` callback; an error chunk with no captured
error keeps the generic `Error` fallback. Supply a logger plugin to see it; the SDK's own
provider-error log is switched off.

Defaults: 30-second lease, 5-second skew and sweep, 25 rows per sweep query, one-day retention,
100-ms/64-chunk flushes, 250-ms polling, 256-KiB input and 8-MiB retained deltas. All numeric bounds
are validated. Structural chunks continue beyond the delta bound, with one `data-setu-log-truncated`
marker; connected clients still receive deltas. Tool input deltas are not stored. Large structural
tool payloads still consume database space; configure idempotency result bounds and application tool
schemas accordingly. See the [package README](../packages/agent-runs-plugin/README.md) for options
and per-backend schema/index requirements. Purging terminal runs also deletes children.

## Using a workflow engine instead

Choose an engine when the application also coordinates general workflows, long waits, fan-out or
external events. This package ships no engine adapter.

- Vercel's [WorkflowAgent](https://github.com/vercel/workflow/blob/main/skills/workflow/SKILL.md)
  integrates the AI SDK with durable steps. It requires Workflow's compiler integration and a
  supported World/storage deployment; its Node hosting setup is separate from a portable Setu
  request handler.
- [Temporal's AI SDK integration](https://docs.temporal.io/develop/typescript) runs in a TypeScript
  Worker with a Temporal service, either managed or self-hosted. Deploy that Worker separately from
  edge request handlers and keep tool effects idempotent across retries.
- [Inngest](https://www.inngest.com/docs/durable-execution) coordinates application steps and waits
  through Inngest Cloud or a self-hosted server. The application exposes SDK functions on its
  supported HTTP host; use its durable execution when it already owns workflow coordination.
