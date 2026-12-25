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
import type { PipelineSnapshot } from './src/modules/digest/digest.service.ts';
import { IMPORT_LIMITER, REMINDER_DELAY_MS } from './src/modules/imports/imports.job.ts';
import type { ImportProgress } from './src/modules/imports/imports.job.ts';
import {
  IMPORT_KEY_HEADER,
  UPLOAD_LIMIT_BYTES,
  importObjectKey,
} from './src/modules/imports/imports.upload.ts';
import { wholeNumber } from './src/query.ts';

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

/** What `GET /inbox` serves. */
interface InboxView {
  readonly unread: number;
  readonly items: readonly { readonly id: string; readonly body: string }[];
}

/** The upload response. */
interface UploadView {
  readonly id: string;
  readonly objectKey: string;
  readonly bytes: number;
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
 * @returns The job id, where the bytes were stored and how many were stored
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

/** Reads one job record through its route, as the owner who enqueued it. */
async function job(app: IKernelApplication, id: string): Promise<JobView> {
  const response = await app.inject({
    method: 'GET',
    url: `/jobs/${id}`,
    headers: { 'x-user': OWNER },
  });
  assert.equal(response.statusCode, 200, response.body ?? undefined);
  return response.json<JobView>();
}

/** Reads what the digest worker has seen. */
async function pipeline(app: IKernelApplication): Promise<PipelineSnapshot> {
  const response = await app.inject({ method: 'GET', url: '/digests' });
  assert.equal(response.statusCode, 200, response.body ?? undefined);
  return response.json<PipelineSnapshot>();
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

/** Narrows a progress value to the object every import writes. */
function progressOf(progress: unknown): ImportProgress {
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

/** One import's forwarded progress values, in delivery order. */
function progressEvents(snapshot: PipelineSnapshot, importId: string): ImportProgress[] {
  return snapshot.progress
    .filter((event) => event.importId === importId)
    .map((event) => progressOf(event.progress));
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
  it('stores a streamed upload and reads it back byte-identical', async () => {
    await withApp(async (app) => {
      const body = bytes('first line\nsecond line: ünïcode\n');
      const { objectKey, bytes: stored } = await upload(app, body);

      // The HTTP answer reports what the handler stored...
      assert.equal(stored, body.byteLength);
      // ...and storage holds exactly those bytes.
      const storage = app.services.get<IStorage>(CAPABILITIES.STORAGE);
      assert.equal(await storage.exists(objectKey), true);
      assert.deepEqual(await storage.get(objectKey), body);
    });
  });

  it('moves a job through waiting to completed, forwarding every progress step', async () => {
    await withApp(async (app) => {
      // A blocker long enough that the pair read below lands inside its run.
      // The read decides whether it did, so the length is not the assertion.
      const blocker = await upload(app, bytes('hold the worker'), {
        workMs: 3_000,
        timeoutMs: 20_000,
      });
      await eventually(
        () => job(app, blocker.id),
        (view) => view.state === 'active',
        'the blocker to start',
      );

      const body = bytes('observe me');
      const observed = await upload(app, body, { workMs: 200 });

      // With one worker a job is `waiting` exactly while the blocker is
      // `active`. Read the observed job first, then the blocker: a blocker
      // still active after that read was active during it (its state only
      // moves active → completed), so the waiting read is conclusive and can
      // never pass falsely. The blocker's 3 s run is the window the pair must
      // land in: once it finishes, no retry can see `waiting` again.
      const queued = await eventually(
        async () => {
          const observedView = await job(app, observed.id);
          const blockerView = await job(app, blocker.id);
          return { observedView, blockerActive: blockerView.state === 'active' };
        },
        ({ observedView, blockerActive }) => blockerActive && observedView.state === 'waiting',
        'the second job to be observed waiting behind the held worker',
      );
      assert.equal(queued.observedView.state, 'waiting');

      const completed = await eventually(
        () => job(app, observed.id),
        (view) => view.state === 'completed',
        'the job to complete',
        20_000,
      );
      assert.equal(importedOf(completed), body.byteLength);

      // Progress is proved from the forwarded `imports.progress` events, not
      // by catching `active` inside the job's short run: five values, steps
      // 0..4, all carrying the one start reading.
      const logged = await eventually(
        () => pipeline(app),
        (view) => progressEvents(view, observed.id).length === 5,
        'every forwarded progress value',
      );
      const progress = progressEvents(logged, observed.id);
      assert.deepEqual(
        progress.map((value) => value.step),
        [0, 1, 2, 3, 4],
      );
      assert.equal(new Set(progress.map((value) => value.startedAt)).size, 1);
    });
  });

  it('completes the higher-priority job first when both wait behind a held worker', async () => {
    await withApp(async (app) => {
      const blocker = await upload(app, bytes('block'), {
        workMs: 3_000,
        timeoutMs: 20_000,
      });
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
        20_000,
      );
      const doneLow = await eventually(
        () => job(app, low.id),
        (view) => view.state === 'completed',
        'the low-priority job',
        20_000,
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
        starts.push(progressOf(view.progress).startedAt);
      }
      starts.sort((a, b) => a - b);

      // The first two share a window; the third waits for it to slide. Only the
      // lower bound is asserted: an upper bound on the first two would be a
      // wall-clock window a loaded machine can stretch, while "the third
      // waited" is what the limiter promises.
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
      // The onProgress forwarding reaches its subscriber too.
      assert.ok(observed.progress.length > 0);
      assert.ok(
        observed.progress.every(
          (event) => typeof event.importId === 'string' && typeof event.at === 'number',
        ),
      );
    });
  });

  it('holds the reminder until delayMs has passed, then delivers it', async () => {
    await withApp(async (app) => {
      const uploaded = await upload(app, bytes('remind me'), { workMs: 1 });
      await eventually(
        () => job(app, uploaded.id),
        (view) => view.state === 'completed',
        'the import to complete',
      );

      // The import published the reminder with its delay. The monotonic
      // readings below prove the delay, so no "not yet delivered" read is
      // needed, and one would race the 1 s window.
      const delivered = await eventually(
        () => pipeline(app),
        (view) => view.reminders.some((reminder) => reminder.importId === uploaded.id),
        'the reminder to be delivered',
        REMINDER_DELAY_MS + 10_000,
      );
      const reminder = delivered.reminders.find((entry) => entry.importId === uploaded.id);
      assert.ok(reminder !== undefined);

      // publishedAt is read before the broker arms the delay, so an earlier
      // delivery would mean the delay was not honoured. Both readings are
      // monotonic; the 1 ms allowance covers the timer firing on its own
      // millisecond-truncated loop clock.
      assert.ok(
        reminder.deliveredAt - reminder.publishedAt >= REMINDER_DELAY_MS - 1,
        `delivered at ${reminder.deliveredAt} after publishing at ${reminder.publishedAt}`,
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

  it('pages the inbox with limit and nextCursor, and refuses a bad limit or cursor', async () => {
    await withApp(async (app) => {
      for (const text of ['first', 'second']) {
        const uploaded = await upload(app, bytes(text), { workMs: 1 });
        await eventually(
          () => job(app, uploaded.id),
          (view) => view.state === 'completed',
          'the import to complete',
        );
      }
      await eventually(
        () => inbox(app, OWNER),
        (view) => view.unread === 2,
        'both completion notifications',
      );

      const read = async (query: string): Promise<InboxView & { nextCursor?: string }> => {
        const response = await app.inject({
          method: 'GET',
          url: `/inbox?${query}`,
          headers: { 'x-user': OWNER },
        });
        assert.equal(response.statusCode, 200, response.body ?? undefined);
        return response.json<InboxView & { nextCursor?: string }>();
      };
      const first = await read('limit=1');
      assert.equal(first.items.length, 1);
      assert.equal(first.unread, 2);
      assert.ok(first.nextCursor, 'a first page of one names the next page');
      const second = await read(`limit=1&cursor=${encodeURIComponent(first.nextCursor)}`);
      assert.equal(second.items.length, 1);
      assert.notEqual(second.items[0].id, first.items[0].id);
      assert.equal(second.nextCursor, undefined);

      for (const query of ['limit=0', 'limit=101', 'limit=1.5', 'cursor=not-a-cursor']) {
        const refused = await app.inject({
          method: 'GET',
          url: `/inbox?${query}`,
          headers: { 'x-user': OWNER },
        });
        assert.equal(refused.statusCode, 400, `${query}: ${refused.body ?? ''}`);
      }
      // A cursor issued to one user is refused for another.
      const other = await app.inject({
        method: 'GET',
        url: `/inbox?cursor=${encodeURIComponent(first.nextCursor)}`,
        headers: { 'x-user': 'grace' },
      });
      assert.equal(other.statusCode, 400, other.body ?? undefined);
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

  it('refuses an upload past the byte limit with 413 and stores nothing', async () => {
    await withApp(async (app) => {
      const key = 'too-big';
      const response = await app.inject({
        method: 'POST',
        url: '/imports',
        headers: {
          'x-user': OWNER,
          [IMPORT_KEY_HEADER]: key,
          'content-type': 'application/octet-stream',
        },
        body: new Uint8Array(UPLOAD_LIMIT_BYTES + 1),
      });

      assert.equal(response.statusCode, 413, response.body ?? undefined);
      assert.match(response.headers.get('content-type') ?? '', /^application\/problem\+json/);
      assert.equal(response.json<{ status: number }>().status, 413);

      const storage = app.services.get<IStorage>(CAPABILITIES.STORAGE);
      assert.equal(await storage.exists(importObjectKey(OWNER, key)), false);
    });
  });

  it('refuses an upload without a body with 400 and keeps the object under its key', async () => {
    await withApp(async (app) => {
      const key = 'kept';
      const headers = { 'x-user': OWNER, [IMPORT_KEY_HEADER]: key };
      const first = await app.inject({
        method: 'POST',
        url: '/imports',
        headers: { ...headers, 'content-type': 'application/octet-stream' },
        body: bytes('the first upload'),
      });
      assert.equal(first.statusCode, 202, first.body ?? undefined);

      for (const body of [undefined, new Uint8Array(0)]) {
        const empty = await app.inject({
          method: 'POST',
          url: '/imports',
          headers,
          ...(body === undefined ? {} : { body }),
        });
        assert.equal(empty.statusCode, 400, empty.body ?? undefined);
      }

      const storage = app.services.get<IStorage>(CAPABILITIES.STORAGE);
      const kept = await storage.get(importObjectKey(OWNER, key));
      assert.equal(new TextDecoder().decode(kept!), 'the first upload');
    });
  });

  it('refuses an invalid priority with 400 and stores nothing', async () => {
    await withApp(async (app) => {
      const storage = app.services.get<IStorage>(CAPABILITIES.STORAGE);
      // Out of range, empty, hex, exponent, padded, negative, fractional and
      // too large for a number: only plain decimal digits from 0 to 9 are a
      // priority.
      const refused = ['10', '', '0x5', '5e0', ' 5', '-1', '2.5', '9'.repeat(400)];
      for (const [index, priority] of refused.entries()) {
        const key = `bad-priority-${index}`;
        const response = await app.inject({
          method: 'POST',
          url: `/imports?priority=${encodeURIComponent(priority)}`,
          headers: {
            'x-user': OWNER,
            [IMPORT_KEY_HEADER]: key,
            'content-type': 'application/octet-stream',
          },
          body: bytes('never stored'),
        });

        assert.equal(response.statusCode, 400, `priority=${JSON.stringify(priority)}`);
        assert.equal(await storage.exists(importObjectKey(OWNER, key)), false);
      }

      // Leading zeros are still plain decimal digits, however many there are,
      // and they read as the number they spell.
      await upload(app, bytes('zero-padded'), { priority: `${'0'.repeat(20)}9`, workMs: '0001' });
      assert.equal(wholeNumber(`${'0'.repeat(20)}9`, 'priority', 0, 0, 9), 9);
      assert.equal(wholeNumber('0001', 'workMs', 50, 0, 100), 1);
    });
  });

  it('answers GET /jobs/:id only for the owner who enqueued the job', async () => {
    await withApp(async (app) => {
      const { id } = await upload(app, bytes('private'), { workMs: 1 });
      const read = (url: string, headers: Record<string, string>) =>
        app.inject({ method: 'GET', url, headers });

      assert.equal((await job(app, id)).id, id);

      // Another owner, an unknown id and a malformed id all get the same 404:
      // the route never confirms a job its caller did not enqueue.
      const unknown = '00000000-0000-4000-8000-000000000000';
      for (const [url, owner] of [
        [`/jobs/${id}`, 'grace'],
        [`/jobs/${unknown}`, OWNER],
        ['/jobs/not_a_job', OWNER],
      ] as const) {
        const response = await read(url, { 'x-user': owner });
        assert.equal(response.statusCode, 404, `${url} as ${owner}`);
        assert.doesNotMatch(response.body ?? '', /"state"/);
      }

      const anonymous = await read(`/jobs/${id}`, {});
      assert.equal(anonymous.statusCode, 400, anonymous.body ?? undefined);
    });
  });

  it('refuses a malformed x-import-key or x-user with a 400 naming the rule, and stores nothing', async () => {
    await withApp(async (app) => {
      const storage = app.services.get<IStorage>(CAPABILITIES.STORAGE);
      for (const [header, value] of [
        [IMPORT_KEY_HEADER, '-retry'],
        [IMPORT_KEY_HEADER, 'k'.repeat(65)],
        ['x-user', '-grace'],
      ] as const) {
        const response = await app.inject({
          method: 'POST',
          url: '/imports',
          headers: {
            'x-user': OWNER,
            [IMPORT_KEY_HEADER]: 'well-formed',
            'content-type': 'application/octet-stream',
            [header]: value,
          },
          body: bytes('never stored'),
        });

        assert.equal(response.statusCode, 400, `${header}: ${value}`);
        const problem = JSON.parse(response.body ?? '{}') as { detail?: string };
        assert.match(
          problem.detail ?? '',
          /starting with a letter or digit/,
          `${header}: ${value}`,
        );
        // The object this request would have written, had validation let it through.
        const owner = header === 'x-user' ? value : OWNER;
        const key = header === IMPORT_KEY_HEADER ? value : 'well-formed';
        assert.equal(
          await storage.exists(importObjectKey(owner, key)),
          false,
          `${header}: ${value}`,
        );
      }
    });
  });
});
