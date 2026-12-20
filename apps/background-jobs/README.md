# Background jobs example

An import pipeline over in-memory backends. An upload is streamed into storage, a queue job reads it
back with progress, a timeout and a start-rate limit, and its completion publishes events and lands
in the owner's notification inbox. Nothing here needs an external service: storage, the queue, the
message broker and the notification store are all in-process.

## Routes

| Route              | What it does                                                                                         |
| ------------------ | ---------------------------------------------------------------------------------------------------- |
| `POST /imports`    | Streams the request body into memory storage with `putStream` and enqueues an `import` job.          |
| `GET /jobs/:id`    | The caller's own job record from `getJob`: state, progress, result or failure. Others' jobs are 404. |
| `GET /digests`     | What the digest worker has seen: settled batches, delivered reminders and forwarded progress values. |
| `GET /inbox`       | One page of the caller's notifications, newest first, the unread count and `nextCursor` if more.     |
| `POST /inbox/read` | Marks the given notification ids read for the caller, as `{ "ids": ["…"] }`.                         |

`POST /imports` accepts three demo controls in the query string: `workMs` (how long the import
takes), `priority` (0-9, larger runs first) and `timeoutMs` (the attempt's time limit). An optional
`x-import-key` header names the stored object (1-64 lowercase letters, digits or dashes, starting
with a letter or digit), so a retry overwrites the same object instead of adding another; without
one the app mints an id.

## What it shows

- **Streamed uploads.** The handler hands the undisturbed request stream to `IStorage.putStream`;
  nothing buffers the body before it reaches the storage provider (the memory provider is the one
  that buffers, because memory is a byte store). The stream is bounded at 1 MiB by a counting
  transform, and an upload past it answers `413` Problem Details with nothing stored: the raw
  request stream is not covered by `RuntimePlugin`'s `maxBodyBytes`, and the memory provider would
  otherwise buffer an unbounded body whole. The three query controls are validated before the body
  is touched, so a refusal stores nothing either.
- **Queue job controls.** `QueuePlugin({ adapter: 'memory' })` runs an `import` processor with
  `priority` and a per-job `timeoutMs`, a `limiter`, `onProgress` and `onCompleted`. The processor
  calls `job.updateProgress`, passes `job.signal` to its awaited work and returns `{ imported }`.
- **Job records.** `GET /jobs/:id` reads `IQueue.getJob`, so a job is observable as `waiting`,
  `active` with progress, then `completed` with its result - or `failed` with `JobTimeoutError`. A
  job record carries no owner, so the upload stores a marker under `jobs/<owner>/<id>` and the route
  answers only the caller who enqueued the job; any other caller with a valid `x-user` gets the same
  404 as an unknown id, and a request without one gets 400.
- **Completion events.** A finished import publishes `imports.completed` and a reminder with
  `delayMs` on the memory broker. The digest worker consumes completions with `subscribeBatch`
  (`maxSize: 5`, `maxWaitMs: 60_000`) and writes one digest per batch: up to five completions, or
  what arrived within a minute, whichever comes first.
- **Notification inbox.** A finished import sends a notification through a `store` channel, so
  `GET /inbox` lists it for its owner and `POST /inbox/read` marks it read. The store is scoped by
  recipient: marking another user's id changes nothing.

The owner is the plain `x-user` request header. This example has no authentication, so the caller
names itself; a real application takes the user from its authenticated principal and never from
request input.

## Run it

```bash
pnpm --dir apps/background-jobs run start
pnpm --dir apps/background-jobs run smoke
```

The smoke starts a fresh application per case, so each behaviour is proved without state from the
one before it.

Read the [example deep dive](../../docs/examples.md#background-jobs) for the concept and source
walkthrough.
