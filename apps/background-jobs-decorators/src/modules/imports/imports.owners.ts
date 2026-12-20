/**
 * Who enqueued each import job.
 *
 * A job record from `getJob` carries no payload and no owner, so the upload
 * route records the owner beside the job when it enqueues it, and
 * `GET /jobs/:id` answers only the caller who enqueued that job.
 *
 * @module
 */
import type { IStorage } from '@setu-ts/common';

/** The shape of a queue job id: the queue service mints UUIDs. */
const JOB_ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;

/** An empty marker body: only the object's existence is read. */
const MARKER = new Uint8Array(0);

/**
 * The storage key of one owner's job marker.
 *
 * @param owner - The validated owner id
 * @param id - A job id
 * @returns The marker key, or `undefined` when `id` is not job-shaped
 */
export function jobOwnerKey(owner: string, id: string): string | undefined {
  return JOB_ID.test(id) ? `jobs/${owner}/${id}` : undefined;
}

/**
 * Records that `owner` enqueued job `id`.
 *
 * @param storage - The storage service
 * @param owner - The validated owner id
 * @param id - The id `IQueue.add` returned
 * @throws {Error} when the queue returned an id that is not job-shaped
 */
export async function recordJobOwner(storage: IStorage, owner: string, id: string): Promise<void> {
  const key = jobOwnerKey(owner, id);
  if (key === undefined) throw new Error(`The queue returned an unexpected job id: ${id}`);
  await storage.put(key, MARKER);
}

/**
 * Whether `owner` enqueued job `id`.
 *
 * A malformed id and another owner's job both answer `false`, so the caller
 * can refuse them with the same 404 as an unknown job.
 *
 * @param storage - The storage service
 * @param owner - The validated owner id
 * @param id - The job id from the request
 * @returns `true` only for the owner's own job
 */
export async function ownsJob(storage: IStorage, owner: string, id: string): Promise<boolean> {
  const key = jobOwnerKey(owner, id);
  return key !== undefined && (await storage.exists(key));
}
