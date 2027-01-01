# Durable agent runs

Use durable runs when a model/tool conversation must survive a restart, a human approval or a
browser reconnect. Setu persists one SDK model call at a time and executes tools after its model
entry commits. Applications continue to choose their own model providers and budget middleware. For
model access and tenant quota recipes, see [AI SDK recipes](./ai.md).

The [durable agent example](../apps/durable-agent) runs all of it: a support agent whose refund
waits for a person's approval, a page that resumes the stream after a reload, and a run that a
restarted server finishes. [Examples](./examples.md#durable-agent) walks through it.

## Install and register

`setu add database agent-runs` sets up the packages and one example run in `src/agent-runs.ts`;
choose its model there. The whole composition by hand:

```sh
pnpm add @setu-ts/agent-runs-plugin @setu-ts/database-plugin @setu-ts/idempotency-plugin @setu-ts/auth-plugin @setu-ts/messaging-plugin @ai-sdk/openai-compatible ai@^7.0.159 zod
```

This complete route composition accepts a model chosen by the application. Replace the memory
database with a persistent database and provision the four run entities before production use.
Authenticate and resolve the tenant before these routes; identity comes from the server context. The
example disables scheduled idempotency purging. In production, register `SchedulerPlugin()` and omit
`purge: { schedule: false }`, or call `purgeTransactional()` on `IIdempotencyService`
(`CAPABILITIES.IDEMPOTENCY`) periodically from one maintenance runner.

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
  app.router.get('/runs',async ctx => ctx.response.json(await runs(ctx).list(ctx,{limit: 20})));
  app.router.get('/approvals',async ctx => ctx.response.json(await runs(ctx).listApprovals(ctx)));
  app.router.post('/runs/:id/retry',async ctx => {
    await runs(ctx).retry(ctx,ctx.params['id']!);
    return ctx.response.status(202).json({accepted: true});
  });
  app.router.post('/runs/:id/cancel',async ctx => {
    await runs(ctx).cancel(ctx,ctx.params['id']!);
    return ctx.response.status(202).json({accepted: true});
  });
  return app;
}
```

The service installs no routes; your middleware decides who may start a run.

- **Who sees a run.** The user who started it, or the whole tenant for a run started without a user.
  A definition's `canAccess(principal, run)` replaces this rule, for example so a support role sees
  every run of the tenant. Any other caller gets the 404 of a missing run. While authentication
  itself fails, both are a 503, or a 500 when a callback returned a user without a usable id.
- **Page reload.** `get()` returns the status, the stored model messages, the same conversation as
  `uiMessages` for the chat component, and the open approvals.
- **Lists.** `list()` returns the runs the caller may see, newest first. `listApprovals()` returns
  the open approvals the caller may see or decide. Pass the returned `cursor` to read on; a page can
  be empty and still have one. A cursor is a time and an id, and gives no access.
- **Input.** Send model messages. For a chat's messages, call the SDK's `convertToModelMessages()`
  first. Anything else is a 400 and stores no run.
- **What is kept.** Messages are `user` or `assistant`; the system prompt belongs in the
  definition's `system`. Tool parts and `role: 'tool'` messages are removed. Images and files must
  be base64 text or a URL. Input over `maxInputBytes` (default 262144) is a 413.
- **Tool results** reach the model as JSON or as an error text, so a tool cannot return an image as
  an image.

### A chat page

Each question is one run. The page sends the new text and the id of the run before it; the server
adds that run's stored messages, so the browser cannot change the history. A run starts from texts
only: the model does not see the tool calls of earlier questions, and the page no longer shows them
once it has read the run again.

```ts
import { CAPABILITIES } from '@setu-ts/common';
import type { AgentRunJson, IAgentRunService, IRouterApi } from '@setu-ts/common';
import { z } from 'zod';

const question = z.object({ text: z.string().min(1).max(4000), after: z.string().optional() });

export function addChatRoute(router: IRouterApi): void {
  router.post('/chat', async (ctx) => {
    const { text, after } = question.parse(await ctx.request.json());
    const runs = ctx.services.get<IAgentRunService>(CAPABILITIES.AGENT_RUNS);
    // `get` answers 404 for a run this caller may not see.
    const earlier: readonly AgentRunJson[] = after === undefined ? [] : (await runs.get(ctx, after)).messages;
    const messages = [...earlier, { role: 'user', content: text }];
    const { runId } = await runs.start(ctx, 'assistant', { messages });
    return runs.respond(ctx, runId);
  });
}
```

In the browser, this transport remembers the run and reopens its stream:

```ts
import { DefaultChatTransport } from 'ai';

/** `runId` is the last run of a saved conversation; leave it out for a new one. */
export function runTransport(runId?: string) {
  let current = runId;
  return new DefaultChatTransport({
    api: '/chat',
    prepareSendMessagesRequest: ({ messages }) => ({
      body: {
        text: messages.at(-1)?.parts.map((part) => (part.type === 'text' ? part.text : '')).join(''),
        after: current,
      },
    }),
    prepareReconnectToStreamRequest: () => ({ api: `/runs/${current}/stream` }),
    fetch: async (url, init) => {
      const response = await fetch(url, init);
      current = response.headers.get('x-setu-run-id') ?? current;
      return response;
    },
  });
}
```

Then use the SDK's `useChat({ transport, messages })`. Create the transport once, not in every
render.

- **After a reload:** read `/runs/:id`, pass its `uiMessages` as `messages`, and follow the run.
- **Approval:** a tool part with the state `approval-requested` has `approval.id`, and the message's
  id is the run's id. Post the decision to `/runs/:id/approvals/:approval`, then follow the run.
- **Follow a run:** call `resumeStream()`. When it is done, read `/runs/:id` again and pass its
  `uiMessages` to `setMessages`. Do not skip this: a run that ended meanwhile has no stream (204).

## Tools and approvals

Definitions take SDK tools with `execute`.

- `toolsContext(run, call)` returns a record by tool name. Each tool gets only its own entry,
  checked by its `contextSchema`. `run` has the stored tenant and user, the services and the abort
  signal; `call` has the `idempotencyKey`, and the `unitOfWork` for a tool named in
  `transactionalTools`.
- A tool gets the value its `inputSchema` produces, with defaults and conversions. For a date, use
  `z.iso.datetime().transform((text) => new Date(text))`. Schemas without a JSON Schema, such as
  `z.date()`, stop the start.
- `model(run)` is called for every model call. Wrap a tenant's budget there, with the identity from
  `run`: the request is long over.

Both callbacks may be asynchronous, for example to read a tenant's settings first.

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

`approval.tools` maps a tool name to `true` or `(input, run) => boolean | Promise<boolean>`. A tool
without an entry uses its own `needsApproval`, as a value or a function. The answer is stored before
the tool runs, so it is asked once. When the function throws, the run fails and the tool does not
run. The tool runs only with the value that a person or such a function saw. If its schema later
produces another one, the call fails and the tool does not run. A call that needs a decision fails
as a tool error, without asking anybody, when its value is not plain data: a BigInt, `Map`, `Set`,
class instance, `NaN` or `Infinity`. Dates and `undefined` properties are allowed. Convert to such a
type inside `execute`.

- **Who decides.** The user who started the run, or whoever `canDecide(principal, run)` allows. Such
  a person finds the approval in `listApprovals()` with the tool's name and input, even without
  `canAccess`. They do not get the run or its messages.
- **Deadline.** A day, or `timeoutMs`, at most 30 days. After it, the model gets an SDK
  `execution-denied` result with `timed out`.
- **Refusals.** A decision that is not well formed, or a `reason` over 1,024 characters, is a 400.
  Someone who may see the run but not decide gets a 403. An approval that is already decided, past
  its deadline or not of this run is a 409, and the text says which. Once the run has ended, every
  decision is a 409 with one general text.
- **Notice.** The plugin option `onApprovalPending(approval, run)` is called for each approval a run
  waits for, for example to send a mail. It is not repeated after a crash, so show people
  `listApprovals()`. A stop waits for it up to the application's `hookTimeoutMs`. The approval is
  stored either way, and `listApprovals()` still shows it. For slow mail, put the message on a queue
  inside the callback.

## Recovery and stream resume

Claim versions fence writes from old workers.

- **Clean stop.** `app.stop()` hands every active run back, and another instance continues it at its
  next sweep. Only a run inside a tool named in `transactionalTools` waits for its lease to run out.
- **Crash.** A sweep takes the run over after the lease and the clock-skew margin. After five such
  takeovers without a finished step (`maxCrashes`) the run fails with `crash-limit`, so a run that
  kills its process does not start for ever.
- **Failure.** `retry()` continues a failed run after its last finished step. A finished tool does
  not run again, and an unfinished one gets the same key. Of two retries at the same moment one
  wins, and the other gets a 409.

The model reply commits before tools: restarting between them executes the stored calls without
another provider call. An interrupted provider call is retried with a `reset-step` chunk so the SDK
client removes that attempt's partial message parts. Definition versions must match, or be
explicitly listed in `compatibleVersions`; otherwise the run fails with `version-incompatible`
before model/tool execution.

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

A stored tool result is used again, not asked for again. A tool whose result was not stored can run
twice, and the second result can differ. What that means depends on the tool:

| The tool is                   | Database writes                                          | Runs again                                                                  |
| ----------------------------- | -------------------------------------------------------- | --------------------------------------------------------------------------- |
| named in `transactionalTools` | commit with the tool's result, through `call.unitOfWork` | not after it committed                                                      |
| any other tool                | are its own                                              | when its result was not stored: after a crash, an `app.stop()` or a timeout |

- Pass `call.idempotencyKey` to every outside service a tool calls. The key is the same in every
  attempt, so the service can tell a repeat. This is needed for a named tool too: a transaction does
  not cover an outside call.
- The result of a named tool is kept for `retentionMs` plus one day, at most 30 days. If the process
  stops between the tool's commit and the next step, and no instance runs for longer than that, the
  tool runs again.
- A named tool holds a database connection while it runs. Name only the tools that need it, and do
  not wait for slow services in them.
- Named tools need `IdempotencyPlugin` with the `transactional` option, as above. Without it the
  application does not start. With no named tool you can leave that plugin out.
- An error in a tool rolls a named tool's writes back and goes to the model as a tool error.

**Timeouts.** The check of a tool's input and each function that decides on an approval get
`timeouts.toolMs` too. A check that takes longer is a tool error. Such a function that takes longer
fails the run with `execution-failed`, and `retry()` asks it again.

`timeouts.toolMs` gives up on a call. A sweep tries again once the lease has run out, up to
`toolAttempts` times (default 3); then the run fails with `tool-timeout`. If a named tool's
transaction is still open then, the attempt counts and the tool does not start. Such a transaction
can still commit after the run failed, and it holds a connection until it ends. Set a bound in the
database: on PostgreSQL `idle_in_transaction_session_timeout` for a tool that hangs, and
`statement_timeout` for a slow query. A model call over `timeouts.modelMs` fails the run with
`execution-failed`.

## Workers, bounds and storage

On Workers use `sweepIntervalMs: 0` and call `sweep()` from a Cron Trigger. Supply
`background: (ctx, work) => ctx.services.get<ICloudflareBindings>(CAPABILITIES.CLOUDFLARE).waitUntil(work)`
in application code, importing that interface from the Cloudflare plugin. A host may cut off work
after its background lifetime; the sweep resumes from stored state. Runs do not execute in
`ctx.defer`. Node, Deno and Bun keep the detached promise in process. To start a run outside a
request, for example from a queue job, call `startAs({ tenantId, principalId }, definition, input)`
with an identity from your own data; it calls no background hook, so on Workers a run cut off by
eviction resumes at the next sweep. `getAs`, `cancelAs` and `retryAs` do the same for a run of
exactly that tenant and user.

Await `sweep()` or pass its promise to the Cron Trigger's execution context. It claims its whole
batch and purges retention first, then waits for the work it recovered to finish or park, keeping
that invocation's lifetime attached to its recovered runs. A sweep started while another is still
running on the same instance returns at once with zero counts. Called from a request, a sweep
finishes after the response when its promise is handed to `runtime.waitUntil`. Where that is absent,
as on Node, Deno and Bun by default, await the sweep.

A run that fails is logged at `warn` (`Agent run failed.`) with its definition name, the error's
original class name and any HTTP status hint, never its message, inputs or ids. One hint is the
exception: it names a tool that needs `transactionalTools`. A failed model call preserves the error
passed to the UI stream's `onError` callback; an error chunk with no captured error keeps the
generic `Error` fallback. A tool that fails is logged the same way (`Agent tool failed.`) with the
tool's name. Supply a logger plugin to see both; the SDK's own provider-error log is switched off.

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
