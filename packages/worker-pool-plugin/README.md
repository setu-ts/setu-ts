# @setu-ts/worker-pool-plugin

Run CPU-bound work on **real worker threads**, off the event loop, behind the Setu-TS capability
model. Registers an `IWorkerPool` under `CAPABILITIES.WORKER_POOL`.

Task handlers are addressed by **module specifier**, never by closure — closures cannot cross a
thread boundary. Task inputs and outputs travel by **structured clone** (structured-clonable data,
including shared buffers).

## When to use it

The framework's request path is I/O-bound and the event loop handles it well. Reach for a worker
pool only for genuinely CPU-bound work that would otherwise block the loop: image/video processing,
PDF or report generation, cryptographic hashing at volume, large in-memory data transforms.

## Runtime support

Threads come from the runtime's `IRuntimeServices.workers` host:

| Runtime            | Backing primitive          | Supported |
| ------------------ | -------------------------- | --------- |
| Node               | `node:worker_threads`      | yes       |
| Deno               | web `Worker`               | yes       |
| Bun                | web `Worker`               | yes       |
| Cloudflare Workers | — (no threads on the edge) | no        |

On Cloudflare Workers the plugin still registers, but `run()` rejects with
`WorkerPoolUnavailableError` and the health indicator reports `available: false`. The same codebase
deploys everywhere.

## Installation

```bash
npm install @setu-ts/worker-pool-plugin
# Deno: deno add npm:@setu-ts/worker-pool-plugin
```

Import `WorkerPoolPlugin` from `@setu-ts/worker-pool-plugin`, as shown in Usage below.

No third-party dependency. Threads are provided by the runtime adapter.

## Authoring a task module

A task module is an ES module **your application owns**. It registers its handler at module top
level with `defineWorkerTask` from the runtime package's `./worker` subpath:

```typescript
// tasks/resize-image.task.ts — runs on a worker thread
import { defineWorkerTask } from '@setu-ts/runtime/worker';

// Whatever CPU-bound work belongs on a thread; your application owns it.
declare function resize(input: Uint8Array): Promise<Uint8Array>;

defineWorkerTask<Uint8Array, Uint8Array>(async (imageBytes) => {
  return await resize(imageBytes);
});
```

> On **Node**, a `.ts` task module needs a loader/build to execute. A project built with
> `setu build` and run with the generated scripts needs nothing more: `setu build` bundles each task
> and rewrites its specifier, and the generated dev tasks load the source. Only an application that
> builds or runs outside the CLI supplies its own loader or build. Deno and Bun run `.ts` workers
> directly. The plugin consumes the module specifier as given.

## Usage

```typescript
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { WorkerPoolPlugin } from '@setu-ts/worker-pool-plugin';
import { CAPABILITIES } from '@setu-ts/common';
import type { IWorkerPool } from '@setu-ts/common';

const app = createApplication({
  plugins: [RuntimePlugin(), WorkerPoolPlugin({ taskTimeoutMs: 10_000 })],
});
await app.start();

const imageBytes = new Uint8Array([137, 80, 78, 71]);

const pool = app.services.get<IWorkerPool>(CAPABILITIES.WORKER_POOL);
const thumb = await pool.run<Uint8Array, Uint8Array>(
  new URL('./tasks/resize-image.task.ts', import.meta.url).href,
  imageBytes,
);
```

## Options

| Option             | Type                              | Default                  | Description                                                                                                                                                                                                                       |
| ------------------ | --------------------------------- | ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `maxWorkers`       | `number`                          | See sizing below         | Total live worker slots across all modules; `Infinity` disables.                                                                                                                                                                  |
| `startupTimeoutMs` | `number`                          | `10000`                  | Deadline for a spawned worker to signal ready: a positive integer from 1 through 2147483647. `0` cannot disable it; an invalid value throws `RangeError`.                                                                         |
| `defaultPoolSize`  | `number`                          | `availableParallelism()` | Workers per pool. A whole number of at least 1, or `Infinity`.                                                                                                                                                                    |
| `maxQueue`         | `number`                          | `1024`                   | Tasks that may wait for a worker, per pool; one more is refused. With `0` a task runs when a worker is free. A whole number of at least 0, or `Infinity`.                                                                         |
| `maxMemoryMb`      | `number`                          | no limit                 | Memory limit of each worker in megabytes, on Node only and not with a heap size flag. A whole number of at least 16.                                                                                                              |
| `taskTimeoutMs`    | `number`                          | `30000`                  | Per-task timeout; `0` disables; at most 2147483647. Timed-out worker dies.                                                                                                                                                        |
| `pools`            | `Record<string, TaskPoolOptions>` | `{}`                     | A plain object of per-module `{ size?, maxQueue?, taskTimeoutMs?, maxMemoryMb?, label? }`; `size` is a whole number of at least 1, `maxQueue` at least 0, each or `Infinity`; `label` names the pool on `/metrics` and `/health`. |
| `host`             | `IWorkerHost`                     | `runtime.workers`        | Injected host, wins over the runtime's; for tests.                                                                                                                                                                                |

## Semantics

<!-- version:history -->

- **One pool per task-module specifier**, created lazily on first `run()`. Workers spawn on demand
  up to the pool size and shared `maxWorkers` cap; an idle worker is reused before a new one spawns;
  pending tasks wait in a bounded FIFO queue.
- **Handler error vs worker crash.** A thrown handler is a healthy worker reporting failure: the
  task rejects with `WorkerTaskError` and the worker remains eligible for reuse or budget hand-over.
  A worker-level crash rejects its in-flight task, drops the worker, and re-dispatches its queued
  work to survivors.
- **Timeout.** A task exceeding its timeout rejects with `WorkerTaskTimeoutError`; the worker is
  terminated and replaced (in-flight JavaScript cannot be cancelled).
- **A worker that ends its own thread** — `process.exit()` inside the handler — settles its
  in-flight task with `WorkerExitError` and frees the slot, independently of the task timeout, **on
  Node and Bun**. On Deno nothing is emitted, so the task is settled only by
  `WorkerTaskTimeoutError` when a timeout is configured; see the table below. This is what the
  "worker crash" line above always promised; before 0.1.0-alpha.9 the only thing that settled such a
  task was the timeout, so `taskTimeoutMs: 0` left `run()` pending forever and wedged the pool
  permanently.

  **Whether it is detected depends on the runtime, and the pool tells you which you have.** The
  `worker-pool` health payload reports `exitDetection`, and `register()` warns once when
  `taskTimeoutMs` is `0` on a runtime that cannot report an exit:

  | Runtime            | Worker host           | Exit reported? | Mechanism                        |
  | ------------------ | --------------------- | -------------- | -------------------------------- |
  | Node               | `node:worker_threads` | yes            | the `'exit'` event               |
  | Bun                | web `Worker`          | yes            | Bun's non-standard `'close'`     |
  | Deno               | web `Worker`          | **no**         | nothing is emitted at all        |
  | Cloudflare Workers | none                  | n/a            | `run()` throws; no worker spawns |

  Deno's web `Worker` emits no host-side event when a worker ends its thread — not `close`, `exit`,
  `error` or `messageerror` — and a later `postMessage` still resolves, so the death is
  undetectable. (`self.close()` is named here only because it is the web spelling; on Bun
  `self.close` is `undefined` altogether, so `process.exit()` is the portable way to do this.) Keep
  a task timeout on any Deno pool whose task module can terminate itself; it remains the only
  backstop there.

- **Overload.** `maxQueue` bounds the tasks that wait. A task that an idle, starting or startable
  worker is about to take does not count. When no worker can take a task and the queue is full,
  `run()` rejects with `WorkerQueueFullError`. A cancelled or expired call leaves the queue at once.
- **Memory limit.** With `maxMemoryMb`, a worker whose JavaScript heap grows past the limit ends,
  its task rejects with `WorkerTaskError` (`remoteCode: 'ERR_WORKER_OUT_OF_MEMORY'`) and the process
  goes on. The limit does not cover the bytes of buffers. Deno and Bun cannot limit a worker, and
  Node ignores the limit when it was started with a heap size flag such as `--max-old-space-size`,
  also in `NODE_OPTIONS`. The plugin warns at start in these cases.
  - **It is not a safety wall.** One very large allocation, such as parsing a huge JSON text, can
    still end the whole process. Check the size of outside input before you call `run()`, and use a
    separate process for work you do not trust.
- **Shutdown.** The plugin's `onClose` hook terminates every worker and rejects pending tasks.

## Cancelling a call

Pass `WorkerRunOptions.signal` to withdraw a call. A pre-aborted signal rejects with `signal.reason`
unchanged without queuing work; a queued call is removed; a running call's worker is terminated and
replaced as on a timeout. Each cancellation counts once as `aborted` in
`worker_pool_tasks_rejected_total`, without incrementing `completed` or `failed`. Aborting after
settlement does nothing. Shutdown and abort races keep whichever result settles first. If the
signal's `aborted` or `reason` getter throws, that error is the rejection reason.

```typescript
import type { IWorkerPool } from '@setu-ts/common';

export async function resizeWithDeadline(pool: IWorkerPool, bytes: Uint8Array): Promise<Uint8Array> {
  return await pool.run<Uint8Array, Uint8Array>(
    new URL('./tasks/resize-image.task.ts', import.meta.url).href,
    bytes,
    { signal: AbortSignal.timeout(5_000) },
  );
}
```

Argument validation (an invalid `timeoutMs`, or a `signal` that is not an `AbortSignal`), a
shut-down service and an unavailable worker host take precedence over cancellation; within an open
pool a pre-aborted signal takes precedence over a full queue.

## Transfer lists

`WorkerRunOptions.transfer` moves `ArrayBuffer`s when the task is posted. Include each buffer in the
task input so the worker can access it. With a built-in worker host, a successful post detaches
listed buffers in the caller even when the input omits them. An aborted or timed-out queued call
leaves the buffers attached.

```typescript
import type { IWorkerPool } from '@setu-ts/common';

declare const pool: IWorkerPool;

const input = new ArrayBuffer(1024);
// The buffer moves to the worker at dispatch and is detached in the caller
// afterwards; while the call waits in the queue it is still readable.
await pool.run<Uint8Array, Uint8Array>(
  new URL('./tasks/resize-image.task.ts', import.meta.url).href,
  new Uint8Array(input),
  { transfer: [input] },
);
```

Both sides validate the list with `assertTransferList` (`@setu-ts/common`). An open pool with a
worker host rejects an invalid list with `RangeError` before queueing or posting the task. A closed
pool or unavailable worker host rejects with `WorkerPoolUnavailableError` before transfer-list
validation. List each attached `ArrayBuffer` once. An attached zero-length buffer and an empty list
are both valid.

If posting an uncloneable input or result throws, Node and Bun leave the buffers attached. Deno can
detach them even though the post throws. On Node, a pooled `Buffer`'s `.buffer` cannot be
transferred. Copy the bytes into a fresh `ArrayBuffer` before transferring them.

```typescript
import { assertTransferList } from '@setu-ts/common';

// The pool validates WorkerRunOptions.transfer with it (label `transfer`)
// before queueing, and transferable() with it (label `transferable() buffers`)
// at wrap time — one implementation, two labels:
assertTransferList([new ArrayBuffer(4), 'nope'], 'transfer');
// Throws RangeError: transfer[1] must be an ArrayBuffer; received a string
```

On the worker side a task returns `transferable(result, buffers)` from `@setu-ts/runtime/worker` to
move its result's buffers back. The wrapper is branded (a lookalike object travels as plain data),
and the list is validated AND copied at wrap time, so a refusal is reported as the task's error with
the task's stack, never a worker crash:

```typescript
// tasks/sum-chunks.task.ts — runs on a worker thread
import { defineWorkerTask, transferable } from '@setu-ts/runtime/worker';
import type { TransferableResult } from '@setu-ts/runtime/worker';

defineWorkerTask<
  { bytes: ArrayBuffer },
  TransferableResult<{ sum: number; output: ArrayBuffer }>
>((input) => {
  const bytes = new Uint8Array(input.bytes);
  let sum = 0;
  for (const byte of bytes) sum += byte;
  const output = new Uint8Array(bytes.length);
  // The caller receives the plain `{ sum, output }`; these buffers move with it.
  return transferable({ sum, output: output.buffer }, [output.buffer]);
});
```

**Two observable edges.** A refused FIRST `run` for a module still leaves an empty pool entry for
that module — the pool is created lazily before the list is validated — so `stats()` lists it with
zero workers; nothing was spawned and nothing was posted. And a custom `IWorkerHandle` that ignores
the new `transfer` argument still works: buffers are then copied, never moved, so `transfer` does
nothing there (the upgrade guide carries the step for custom hosts).

## Sizing and shared memory

Each module has its own pool; `size` bounds that pool and `maxWorkers` bounds their sum. The
service-wide default is `max(availableParallelism(), defaultPoolSize ?? 0, sum(pools[*].size))`.
Explicit pool sizes therefore fit concurrently; modules using fallback sizes share the budget.
`maxWorkers: Infinity` restores the previous unbounded sum. Other values must be positive safe
integers; `NaN`, zero, negative and fractional values throw `RangeError` at plugin or service
construction, naming the option and refused value.

When the budget is full, a requester evicts another module's ready idle worker; otherwise it waits.
Freed capacity is reserved for waiting modules, with modules that have queued tasks and no slots
served first, then FIFO among equals. A busy module hands over a worker after a task settles if
another module has no slot. Timeouts include time waiting for this budget. Workers stay resident
between bursts; there is no timed idle reaping.

**Avoid rotation.** Evicting a worker costs a new worker start. A pool without a `size` or
`defaultPoolSize` may take as many workers as the machine has CPUs, so one busy module can use the
whole budget and the others evict each other. Give every busy module a `size`, and keep their sum
within `maxWorkers`:

```typescript
import { WorkerPoolPlugin } from '@setu-ts/worker-pool-plugin';

const task = (name: string): string => new URL(`./tasks/${name}.task.ts`, import.meta.url).href;

export const workers = WorkerPoolPlugin({
  maxWorkers: 8,
  pools: {
    [task('resize')]: { size: 4 },
    [task('hash')]: { size: 2 },
    [task('parse')]: { size: 2 },
  },
});
```

Or set one size for all of them with `defaultPoolSize`, at most `maxWorkers` divided by the number
of modules.

**Timeouts are validated.** `taskTimeoutMs` (plugin-wide and per pool) and a per-call `timeoutMs`
must be `0` (disabled) or a positive integer no greater than 2 147 483 647, the largest delay a
runtime timer honours. Anything else throws `RangeError` at construction, or rejects that `run()`
call before admission: `NaN` and negative values used to disable the timeout silently, and larger
values overflowed the timer and timed every task out after about 1 ms. Each option is read once and
the pools use exactly the validated value. `pools` must be a plain object: one with another
prototype is refused. A per-call `signal` that is not an `AbortSignal` instance of this realm (a
`null`, a signal-shaped object, or a signal another realm such as jsdom built) rejects that `run()`
call with `TypeError` before admission, uncounted in the metrics.

**Untimed tasks hold their slot.** With `taskTimeoutMs: 0`, or a per-call `run()` option of
`timeoutMs: 0`, a task that never settles keeps its worker. Once every slot is held that way, other
task modules wait (until their own timeouts, or forever if theirs are disabled too) until the
process restarts or the caller aborts its signal. Without cancellation the pool does not reclaim a
running task the application allowed to run indefinitely; `register()` warns when `taskTimeoutMs` is
`0` under a finite `maxWorkers` (a per-call `timeoutMs: 0` cannot be seen at registration, so it
gets no warning). Keep a timeout on modules that share the budget, or opt out of the bound with
`maxWorkers: Infinity`.

**Containers:** CPU limits lower `availableParallelism()` (measured on Deno and Node with
`--cpus=2`); pods without CPU limits see all node cores. Set an explicit bound for the pod's memory
budget. A trivial module measured about 12 MB per worker on Deno, 13.5 MB on Node and 1.5 MB on Bun;
imports and task data increase that cost. **The bound counts pool slots, not threads or memory.** A
worker the pool terminates (on a timeout, a startup deadline or a hand-over) leaves the budget at
once, but on Deno `Worker.terminate()` does not stop a thread that never yields: a timed-out
CPU-bound task keeps its thread, memory and CPU until its code returns. Measured on Deno with
`maxWorkers: 1`: five timed-out busy-loop tasks left 0 slots and four extra threads at about 500%
CPU. That timed-out CPU-bound-thread measurement was taken on Deno only. Treat a task timeout as a
correctness bound rather than a resource bound for CPU-bound code that can loop, and have long tasks
check a deadline and return.

**Overshoot:** a slot is released to the budget before its thread has exited, and the next waiter
spawns at once, so at a hand-over the terminated thread and its replacement can briefly be alive
together. Measured on Node 24 with 20 ms sampling and `maxWorkers: 3`: a cold first burst peaked at
6 threads in 3 of 3 runs, one burst above the bound for about 0.7 s.

<!-- version:history -->

At a hand-over, the terminated thread and its replacement can briefly be alive together: OS threads
can exceed `maxWorkers` by 1–2 for 20–60 ms on Node, Bun and Deno. This was measured on 0.9.0 with
20 ms sampling and `maxWorkers: 3`; some sampled runs showed no overshoot, so it does not happen at
every hand-over.

**Task granularity:** a measured trivial round trip takes about 7–17 µs. Batch very small work so
serialization and scheduling do not cost more than the computation.

**SharedArrayBuffer:** structured clone shares it instead of copying it. A buffer nested in the
input can be written by the worker and read by its caller after the promise settles. A task's
settlement does not mean its worker has stopped using the buffer: on Deno a task that times out
keeps running, and keeps writing, after its promise has rejected (measured: 50 of 200 bytes written
at the rejection, all 200 a second later). After a successful result the worker is done with the
buffer. After a rejection, a timeout especially, treat the buffer as still shared and do not reuse
it. While a task runs, do not touch the buffer unless coordinating access with Atomics. SAB-backed
views are refused by `BodyInit` and some `SubtleCrypto` operations: copy into an ordinary
ArrayBuffer-backed view first. An ordinary `ArrayBuffer` input is copied, so the caller's original
stays unchanged.

See [`apps/worker-pool`](../../apps/worker-pool) for a runnable off-thread, fairness and
shared-memory smoke check. A synchronous spawn failure rejects the oldest pending task as a crash,
clears its timer, and holds no worker budget. The pool continues scheduling the remaining queue;
repeated spawn failures settle one task per attempt rather than leaving queued tasks stranded.

A worker that does not signal ready within `startupTimeoutMs` (default 10 s, applied even with
`taskTimeoutMs: 0`) is terminated, its slot returns to the budget, and the oldest waiting task for
that module rejects with `WorkerTaskError` (`remoteName: 'WorkerStartupTimeout'`). When a queued
task expires while another module has work and no worker, the expiring module yields a starting
worker to it, so a module that never becomes ready cannot starve the others under steady demand.
Callbacks from removed slots are ignored. A worker error that settles no task (an idle worker
crashing, or a startup crash with nothing queued) is logged as a warning with its `taskModule`,
since it rejects nothing a caller could see. Termination throws/rejections are contained; shutdown
waits at most 1,000 ms per termination, including already-retired slots. This bounds waiting, not
physical thread exit: a failing host can leave a worker alive. Module metadata remains retained for
the service lifetime. A `NaN` size is refused. An `Infinity` size is unlimited for its pool and
contributes zero to the derived budget.

## Errors

All five are exported for `instanceof` handling: `WorkerPoolUnavailableError`, `WorkerTaskError`,
`WorkerTaskTimeoutError`, `WorkerQueueFullError`, `WorkerExitError`.

With `errorHandler()` from `@setu-ts/exceptions`, a request that does not catch them answers `503`
for `WorkerQueueFullError` and `504` for `WorkerTaskTimeoutError`, like the bulkhead and timeout of
`@setu-ts/resilience-plugin`. The others answer `500`. To answer otherwise, catch the error in the
handler.

`WorkerTaskError` keeps the `name`, `stack` and `code` of the task's error as `remoteName`,
`remoteStack` and `remoteCode`. When that error had an `Error` as its `cause`, `cause` is an `Error`
with the same name, message, stack and code; at most five errors of a chain are kept. A worker that
crashes, or whose module does not load, gives no `cause`.

`WorkerExitError` is distinct from `WorkerTaskError` on purpose: the latter carries an error the
worker managed to report, while a thread that simply stops raises nothing at all.

## Health

Registers a `worker-pool` health indicator reporting `{ available, exitDetection, pools, budget }`,
where `pools` is one `{ task, workers, busy, queued, completed, failed }` snapshot per pool. `task`
is the pool's task label, never the module specifier (see "Task labels").

`budget` is `{ maxWorkers, workers }`: the resolved bound (`null` for `Infinity`) and the sum of all
pools' worker slots. It counts slots, not threads: on Deno a timed-out CPU-bound worker can keep
running after its slot is released (see Sizing).

The status is `up` even when `data.available` is false: registering this plugin on Cloudflare
Workers is deliberate, and the absence of threads does not stop the app serving requests. Every
`run()` still rejects with `WorkerPoolUnavailableError` on that runtime, and `data.reason` explains
why. Alert on `data.available` when workers are required by your application. `/health` includes
`data` only with `HealthPlugin({ details: true })`; the default body carries each check's `status`
alone. Detailed reports expose every indicator's data, so protect the health endpoints when they
carry it
([Statuses](https://github.com/setu-ts/setu-ts/blob/main/packages/health-plugin/README.md#statuses)).

The pool counters are DATA, never a threshold. `failed` is cumulative, so any status derived from it
would need a failure rate this plugin cannot choose on an application's behalf; watch it through the
metrics instead.

`exitDetection` reports whether this runtime can tell the pool that a worker's thread ended — see
the lifecycle table above. It is `false` on Deno and on any custom `IWorkerHost` that does not
implement `reportsExit`.

## Metrics

When the application also registers `@setu-ts/metrics-plugin`, the pool publishes six Prometheus
series. Nothing is configured and nothing changes without that plugin — the instruments exist only
if `CAPABILITIES.METRICS` does.

| Metric                              | Type    | Labels                 | Meaning                           |
| ----------------------------------- | ------- | ---------------------- | --------------------------------- |
| `worker_pool_workers`               | gauge   | `task_module`          | Worker slots alive                |
| `worker_pool_busy_workers`          | gauge   | `task_module`          | Workers executing a task          |
| `worker_pool_queued_tasks`          | gauge   | `task_module`          | Tasks waiting in the queue        |
| `worker_pool_tasks_completed_total` | counter | `task_module`          | Tasks that completed successfully |
| `worker_pool_tasks_failed_total`    | counter | `task_module`,`reason` | Admitted tasks that then failed   |
| `worker_pool_tasks_rejected_total`  | counter | `task_module`,`reason` | Calls refused or caller-aborted   |

`reason` is `handler` | `timeout` | `crash` | `clone` | `shutdown` on the failure counter, and
`queue_full` | `pool_closed` | `unavailable` | `aborted` on the rejection counter. `aborted` covers
signals aborted before admission, while queued, or while running. `clone` covers task inputs only: a
result that cannot be cloned back is reported as the task's own error and counts as `handler`.

**Saturation** — the question a pool exists to raise — reads as `worker_pool_queued_tasks` rising
while `worker_pool_busy_workers` sits at `worker_pool_workers`, with
`worker_pool_tasks_rejected_total{reason="queue_full"}` marking the point where the queue
overflowed.

The two counters are deliberately separate. `..._failed_total` summed over `reason` always equals
the `failed` count in the health payload; `..._rejected_total` covers pool-state refusals and caller
cancellation, neither of which increments that count.

The gauges are written from the same snapshot the health indicator reads, on every pool state change
— no polling interval is armed, so there is no timer to leak at shutdown.

### Task labels

`task_module` on every series, and `task` in the health payload, is a task label — never the
specifier you pass to `run()`. That specifier is normally
`new URL('./tasks/resize-image.task.ts', import.meta.url).href`, a `file:` URL naming the machine's
directories and its user, and `/metrics` and `/health` leave the process. The label is
`pools[<specifier>].label` when set, otherwise the module's file name without its final extension
(`resize-image.task`, for both the source `.task.ts` and the `.task.js` that `setu build` emits). A
`data:` or `blob:` module is `inline`. If two modules share a file name, the second one used becomes
`resize-image.task_2` and the plugin warns once; give each a `label` to make the names stable. A
`label` must be 1–64 characters of letters, digits, `_`, `.` or `-` and unique across pools, or the
plugin throws `RangeError` when constructed. `stats()`, errors and warning logs keep the specifier.

```typescript
import { WorkerPoolPlugin } from '@setu-ts/worker-pool-plugin';

WorkerPoolPlugin({
  pools: { [new URL('./tasks/resize.task.ts', import.meta.url).href]: { label: 'thumbnails' } },
});
```

## Exports

| Export                       | Kind      |
| ---------------------------- | --------- |
| `WorkerPoolPlugin`           | function  |
| `WorkerExitError`            | class     |
| `WorkerPoolService`          | class     |
| `WorkerPoolUnavailableError` | class     |
| `WorkerQueueFullError`       | class     |
| `WorkerTaskError`            | class     |
| `WorkerTaskTimeoutError`     | class     |
| `TaskPoolOptions`            | interface |
| `WorkerPoolPluginOptions`    | interface |

Generated from the package barrel by `pnpm run docs:exports`; `pnpm run check:docs` fails when it
drifts.

## Full API

Every export and option is documented in
[PUBLIC_API.md](https://github.com/setu-ts/setu-ts/blob/main/PUBLIC_API.md#workerpoolplugin-setu-tsworker-pool-plugin).

## Building with `setu build`

On Node, keep task specifiers as literal `new URL('./tasks/resize-image.task.ts', import.meta.url)`
expressions. `setu build` bundles each referenced `*.task.ts` into `dist/` and rewrites the URL to
its emitted `.js` path relative to each application output, including the migration runner. A
non-literal reference that names the `.task.ts` path in the call (a template literal, a
concatenation, `import.meta.resolve`) is refused with the file and line, but a path held in a
variable (`new URL(taskPath, import.meta.url)`) cannot be detected: it builds, and the task is
missing from `dist/` at run time, so keep the literal in the call. `--dry-run` lists task outputs.
Development uses the same `.task.ts` specifier through the source loader. Deno and Bun run source
directly.
