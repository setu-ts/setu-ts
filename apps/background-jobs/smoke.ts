/**
 * The example end to end: uploads stream into memory storage, the import job
 * runs through the memory queue, a finished import publishes its events, and
 * the inbox reads back what the owner was sent.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CAPABILITIES } from '@setu-ts/common';
import type { IStorage } from '@setu-ts/common';
import type { IKernelApplication } from '@setu-ts/kernel';
import { createApp } from './setu.config.ts';
import { IMPORT_LIMITER, REMINDER_DELAY_MS } from './src/modules/imports/imports.job.ts';

/** The demo owner every request names in `x-user`. */
const OWNER = 'ada';

/** A job record as `GET /jobs/:id` serves it; JSON turns its Dates into strings. */
interface JobView {
  readonly id: string;
  readonly state: 'waiting' | 'delayed' | 'active' | 'completed' | 'failed';
  readonly attempts: number;
  readonly progress?: unknown;
  readonly result?: unknown;
  readonly failure?: { readonly name: string };
  readonly enqueuedAt: string;
  readonly finishedAt?: string;
}

/** One progress value an import wrote. */
interface ProgressView {
  readonly startedAt: number;
  readonly step: number;
}

/** What `GET /digests` serves. */
interface PipelineView {
  readonly digests: readonly { readonly size: number; readonly importIds: readonly string[] }[];
  readonly reminders: readonly { readonly importId: string; readonly deliveredAt: number }[];
  readonly progress: readonly {
    readonly importId: string;
    readonly progress: unknown;
    readonly at: number;
  }[];
}

/** What `GET /inbox` serves. */
interface InboxView {
  readonly unread: number;
  readonly items: readonly { readonly id: string; readonly body: string }[];
}

/** The upload response. */
interface UploadView {
  readonly id: string;
  readonly objectKey: string;
}

/** Runs one case against a fresh application, then stops it. */
async function withApp(run: (app: IKernelApplication) => Promise<void>): Promise<void> {
  const app = createApp();
  await app.start();
  try {
    await run(app);
  } finally {
    await app.stop();
  }
}

/** Encodes text as upload bytes. */
function bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/**
 * Uploads bytes and returns the enqueued job id and the storage key.
 *
 * @param app - The running application
 * @param body - The object bytes
 * @param query - Demo queue controls: `workMs`, `priority`, `timeoutMs`
 * @param owner - The `x-user` header
 * @returns The job id and where the bytes were stored
 */
async function upload(
  app: IKernelApplication,
  body: Uint8Array,
  query: Readonly<Record<string, string | number>> = {},
  owner = OWNER,
): Promise<UploadView> {
  const search = new URLSearchParams(
    Object.entries(query).map(([name, value]) => [name, String(value)]),
  ).toString();
  const response = await app.inject({
    method: 'POST',
    url: `/imports${search === '' ? '' : `?${search}`}`,
    headers: { 'x-user': owner, 'content-type': 'application/octet-stream' },
    body,
  });
  assert.equal(response.statusCode, 202, response.body ?? undefined);
  return response.json<UploadView>();
}

/** Reads one job record through its route. */
async function job(app: IKernelApplication, id: string): Promise<JobView> {
  const response = await app.inject({ method: 'GET', url: `/jobs/${id}` });
  assert.equal(response.statusCode, 200, response.body ?? undefined);
  return response.json<JobView>();
}

/** Reads what the digest worker has seen. */
async function pipeline(app: IKernelApplication): Promise<PipelineView> {
  const response = await app.inject({ method: 'GET', url: '/digests' });
  assert.equal(response.statusCode, 200, response.body ?? undefined);
  return response.json<PipelineView>();
}

/** Reads one user's inbox. */
async function inbox(app: IKernelApplication, user: string): Promise<InboxView> {
  const response = await app.inject({
    method: 'GET',
    url: '/inbox',
    headers: { 'x-user': user },
  });
  assert.equal(response.statusCode, 200, response.body ?? undefined);
  return response.json<InboxView>();
}

/** Reads a job's finished timestamp, which a terminal record always has. */
function finishedAt(view: JobView): number {
  const at = view.finishedAt;
  assert.ok(at !== undefined, `job ${view.id} has no finishedAt`);
  return Date.parse(at);
}

/** Narrows a job's progress to the object every import writes. */
function progressOf(view: JobView): ProgressView {
  const progress = view.progress;
  if (typeof progress !== 'object' || progress === null || Array.isArray(progress)) {
    throw new Error(`expected object progress, got ${JSON.stringify(progress)}`);
  }
  const record = progress as Record<string, unknown>;
  const startedAt = record['startedAt'];
  const step = record['step'];
  if (typeof startedAt !== 'number' || typeof step !== 'number') {
    throw new Error(`expected startedAt and step, got ${JSON.stringify(progress)}`);
  }
  return { startedAt, step };
}

/** Narrows a job's result to the import's `{ imported }`. */
function importedOf(view: JobView): number {
  const result = view.result;
  if (typeof result !== 'object' || result === null || !('imported' in result)) {
    throw new Error(`expected { imported }, got ${JSON.stringify(result)}`);
  }
  const imported: unknown = result.imported;
  if (typeof imported !== 'number') {
    throw new Error(`expected a numeric imported, got ${JSON.stringify(result)}`);
  }
  return imported;
}

/**
 * Polls until `done` holds, or fails at the deadline.
 *
 * Terminates: the deadline is fixed, and every pass either returns or waits a
 * fixed 10 ms before checking it again.
 */
async function eventually<T>(
  read: () => Promise<T>,
  done: (value: T) => boolean,
  what: string,
  deadlineMs = 10_000,
): Promise<T> {
  const deadline = performance.now() + deadlineMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (performance.now() >= deadline) {
      throw new Error(
        `timed out after ${deadlineMs} ms waiting for ${what}: ${JSON.stringify(value)}`,
      );
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
}

describe('background jobs example', () => {
  it('streams an upload into storage and reads it back byte-identical', async () => {
    await withApp(async (app) => {
      const body = bytes('first line\nsecond line: ünïcode\n');
      const { objectKey } = await upload(app, body);

      const storage = app.services.get<IStorage>(CAPABILITIES.STORAGE);

      assert.equal(await storage.exists(objectKey), true);
      assert.deepEqual(await storage.get(objectKey), body);
    });
  });

  it('moves a job through waiting, active with progress, then completed with its result', async () => {
    await withApp(async (app) => {
      const blocker = await upload(app, bytes('hold the worker'), { workMs: 1_000 });
      await eventually(
        () => job(app, blocker.id),
        (view) => view.state === 'active',
        'the blocker to start',
      );

      const body = bytes('observe me');
      const observed = await upload(app, body, { workMs: 200 });

      const queued = await job(app, observed.id);
      assert.equal(queued.state, 'waiting');

      const running = await eventually(
        () => job(app, observed.id),
        (view) => view.state === 'active' && view.progress !== undefined,
        'the job to run with progress',
      );
      const progress = progressOf(running);
      assert.ok(Number.isInteger(progress.step) && progress.step >= 0);

      const completed = await eventually(
        () => job(app, observed.id),
        (view) => view.state === 'completed',
        'the job to complete',
      );
      assert.equal(importedOf(completed), body.byteLength);
    });
  });

  it('completes the higher-priority job first when both wait behind a held worker', async () => {
    await withApp(async (app) => {
      const blocker = await upload(app, bytes('block'), { workMs: 1_000 });
      await eventually(
        () => job(app, blocker.id),
        (view) => view.state === 'active',
        'the blocker to start',
      );

      const low = await upload(app, bytes('low'), { workMs: 20 });
      const high = await upload(app, bytes('high'), { workMs: 20, priority: 9 });

      assert.equal((await job(app, low.id)).state, 'waiting');
      assert.equal((await job(app, high.id)).state, 'waiting');

      const doneHigh = await eventually(
        () => job(app, high.id),
        (view) => view.state === 'completed',
        'the high-priority job',
      );
      const doneLow = await eventually(
        () => job(app, low.id),
        (view) => view.state === 'completed',
        'the low-priority job',
      );

      assert.ok(
        finishedAt(doneHigh) < finishedAt(doneLow),
        `high finished ${doneHigh.finishedAt}, low finished ${doneLow.finishedAt}`,
      );
    });
  });

  it('fails a job that runs past its timeoutMs with JobTimeoutError', async () => {
    await withApp(async (app) => {
      const slow = await upload(app, bytes('slow'), { workMs: 5_000, timeoutMs: 100 });

      const failed = await eventually(
        () => job(app, slow.id),
        (view) => view.state === 'failed',
        'the job to time out',
        15_000,
      );

      assert.equal(failed.failure?.name, 'JobTimeoutError');
      assert.ok(failed.finishedAt !== undefined);
    });
  });

  it('starts no more than the limiter max in one window', async () => {
    await withApp(async (app) => {
      const uploads: UploadView[] = [];
      for (let index = 0; index < 3; index++) {
        uploads.push(await upload(app, bytes(`limited ${index}`), { workMs: 10 }));
      }

      const starts: number[] = [];
      for (const entry of uploads) {
        const view = await eventually(
          () => job(app, entry.id),
          (state) => state.state === 'completed',
          'a limited job to complete',
        );
        starts.push(progressOf(view).startedAt);
      }
      starts.sort((a, b) => a - b);

      // The first two share a window; the third waits for it to slide.
      assert.ok(
        starts[1] - starts[0] < IMPORT_LIMITER.durationMs,
        `first two starts were ${starts.join(', ')}`,
      );
      assert.ok(
        starts[2] - starts[0] >= IMPORT_LIMITER.durationMs - 50,
        `starts were ${starts.join(', ')}`,
      );
    });
  });

  it('delivers one batch of five completed imports to the batch consumer', async () => {
    await withApp(async (app) => {
      for (let index = 0; index < 5; index++) {
        await upload(app, bytes(`import ${index}`), { workMs: 1 });
      }

      const observed = await eventually(
        () => pipeline(app),
        (view) => view.digests.length > 0,
        'the batch consumer',
      );

      // maxWaitMs is a minute, so nothing flushed early: five imports are
      // exactly one batch, delivered once.
      assert.equal(observed.digests.length, 1);
      assert.equal(observed.digests[0].size, 5);
      assert.equal(observed.digests[0].importIds.length, 5);
    });
  });

  it('holds the reminder until delayMs has passed, then delivers it', async () => {
    await withApp(async (app) => {
      const uploaded = await upload(app, bytes('remind me'), { workMs: 1 });
      const completed = await eventually(
        () => job(app, uploaded.id),
        (view) => view.state === 'completed',
        'the import to complete',
      );

      const before = await pipeline(app);
      assert.deepEqual(
        before.reminders.filter((reminder) => reminder.importId === uploaded.id),
        [],
      );

      const delivered = await eventually(
        () => pipeline(app),
        (view) => view.reminders.some((reminder) => reminder.importId === uploaded.id),
        'the reminder to be delivered',
        REMINDER_DELAY_MS + 10_000,
      );
      const reminder = delivered.reminders.find((entry) => entry.importId === uploaded.id);
      assert.ok(reminder !== undefined);

      // The record was written before onCompleted published the reminder, so
      // this is a lower bound on the delay the broker actually held.
      assert.ok(
        reminder.deliveredAt - finishedAt(completed) >= REMINDER_DELAY_MS,
        `delivered at ${reminder.deliveredAt} after finishing at ${completed.finishedAt}`,
      );
    });
  });

  it('shows one unread notification and clears it when its owner reads it', async () => {
    await withApp(async (app) => {
      const uploaded = await upload(app, bytes('notify me'), { workMs: 1 });
      await eventually(
        () => job(app, uploaded.id),
        (view) => view.state === 'completed',
        'the import to complete',
      );

      const unread = await eventually(
        () => inbox(app, OWNER),
        (view) => view.unread === 1,
        'the completion notification',
      );
      assert.equal(unread.items.length, 1);
      const id = unread.items[0].id;

      const read = await app.inject({
        method: 'POST',
        url: '/inbox/read',
        headers: { 'x-user': OWNER },
        body: { ids: [id] },
      });
      assert.equal(read.statusCode, 200, read.body ?? undefined);
      assert.equal(read.json<{ unread: number }>().unread, 0);
      assert.equal((await inbox(app, OWNER)).unread, 0);
    });
  });

  it("ignores another user's notification id when marking read", async () => {
    await withApp(async (app) => {
      const uploaded = await upload(app, bytes('mine'), { workMs: 1 });
      await eventually(
        () => job(app, uploaded.id),
        (view) => view.state === 'completed',
        'the import to complete',
      );
      const ada = await eventually(
        () => inbox(app, OWNER),
        (view) => view.unread === 1,
        "ada's notification",
      );

      const other = await app.inject({
        method: 'POST',
        url: '/inbox/read',
        headers: { 'x-user': 'grace' },
        body: { ids: [ada.items[0].id] },
      });

      assert.equal(other.statusCode, 200, other.body ?? undefined);
      assert.equal(other.json<{ marked: number }>().marked, 0);
      assert.equal((await inbox(app, 'grace')).unread, 0);
      assert.equal((await inbox(app, OWNER)).unread, 1);
    });
  });
});
