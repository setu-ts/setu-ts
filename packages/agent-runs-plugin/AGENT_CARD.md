# @setu-ts/agent-runs-plugin — durable agent runs

**Add it:** `setu add database agent-runs` writes `src/agent-runs.ts` with one example run and
provides `CAPABILITIES.AGENT_RUNS` (`IAgentRunService`). Choose its model there.

## Register

```ts
import type { LanguageModel } from 'ai';
import { AgentRunsPlugin, defineAgentRun } from '@setu-ts/agent-runs-plugin';
import { createDatabaseAgentRunStore } from '@setu-ts/database-plugin';
export function runs(model: LanguageModel) {
  return AgentRunsPlugin({
    store: createDatabaseAgentRunStore(),
    definitions: [defineAgentRun({name: 'assistant',version: '1',model: () => model,maxOutputTokens: 1024})],
  });
}
```

Register the database first, and `IdempotencyPlugin` with a `transactional` store when a tool is
named in `transactionalTools`. Handlers call `start`, `respond`, `get`, `list`, `listApprovals`,
`decide`, `cancel`, `retry`; Workers cron calls `sweep`. Jobs call `startAs`, `getAs`, `cancelAs`,
`retryAs` with `{ tenantId, principalId }` from your own data, never from a request body.

- `start` takes model messages (`convertToModelMessages()`); anything else is a 400.
- A tool gets the value its `inputSchema` produces. A schema without a JSON Schema, such as
  `z.date()`, stops the start: use `z.iso.datetime().transform(...)`.
- A tool can run again after a crash, stop or timeout, with the same `call.idempotencyKey` from
  `toolsContext`: pass it to the service it calls. Only a tool in `transactionalTools` has
  `call.unitOfWork`; its writes commit with its result, and it holds a database connection while it
  runs.
- `approval.tools` decides which calls wait, else the tool's own `needsApproval`. `canDecide` says
  who decides; the default is the user who started the run.
- `canAccess` widens who sees a run; the default is the same user. Any other caller gets a 404.
- `decide` answers 400 for a bad decision, 403 for a viewer who may not decide, 409 when it is
  decided or expired.
- Lists return a `cursor`; a page can be empty while there is one.
- `retry` continues a failed run after its last finished step. `error` says why it failed,
  `finishReason` why it completed.
- Definitions are versioned; list the older versions they may continue in `compatibleVersions`.
- The stream resumes from `Last-Event-ID`; an ended run without one answers 204.

Example: `setu new my-agent --example durable-agent`. See README for tables, limits and options.
Edit loop: `pnpm test:coverage agent-runs-plugin --no-tooling`.

<!-- card-allow: IdempotencyPlugin convertToModelMessages Last -->
