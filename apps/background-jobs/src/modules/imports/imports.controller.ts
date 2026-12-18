/**
 * Import routes: a streamed upload that enqueues the import job, and the job's
 * status.
 *
 * @module
 */
import { CAPABILITIES, StorageOperationUnsupportedError } from '@setu-ts/common';
import type { IRouterApi, IServiceRegistry } from '@setu-ts/common';
import { badRequest, notFound } from '@setu-ts/exceptions';
import { requireOwner } from '../../identity.ts';
import { IMPORT_JOB } from './imports.job.ts';
import type { ImportJobData } from './imports.job.ts';
import { IMPORT_KEY_HEADER, importKeyOf, importObjectKey, limitUpload } from './imports.upload.ts';

/** Work time an upload gets when it names none. */
const DEFAULT_WORK_MS = 0;

/** The most work time one upload may ask for, in milliseconds. */
const MAX_WORK_MS = 60_000;

/** The queue's highest job priority. */
const MAX_PRIORITY = 9;

/** The largest `timeoutMs` the queue accepts. */
const MAX_TIMEOUT_MS = 2_147_483_647;

/**
 * Reads a whole-number query parameter.
 *
 * @param value - The raw parameter, or `undefined` when absent
 * @param name - The parameter's name, for the refusal
 * @param fallback - Returned when the parameter is absent
 * @param min - The smallest accepted value
 * @param max - The largest accepted value
 * @returns The parsed value
 * @throws {HttpError} 400 when the value is not a whole number in range
 */
function wholeNumber(
  value: string | undefined,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw badRequest(`${name} must be a whole number from ${min} to ${max}.`);
  }
  return parsed;
}

/**
 * Registers the import routes over storage and the import queue.
 *
 * The upload is a raw body, so `text`, `json` and `formData` readers are not
 * involved: the undisturbed request stream is handed to `putStream`, which is
 * what makes the upload streamed rather than buffered by the framework.
 *
 * @param router - The application router
 * @param services - The service registry
 */
export function registerImportsRoutes(router: IRouterApi, services?: IServiceRegistry): void {
  if (services === undefined) throw new Error('imports routes need the service registry');

  router.post('/imports', async (ctx) => {
    const owner = requireOwner(ctx);
    const storage = services.get(CAPABILITIES.STORAGE);
    const queue = services.get(CAPABILITIES.QUEUE);
    const runtime = services.get(CAPABILITIES.RUNTIME);

    // Every control is read and validated BEFORE the body is touched, so a
    // refusal leaves storage unchanged.
    const importKey = importKeyOf(ctx.request.headers.get(IMPORT_KEY_HEADER), runtime);
    const workMs = wholeNumber(ctx.query['workMs'], 'workMs', DEFAULT_WORK_MS, 0, MAX_WORK_MS);
    const priority = wholeNumber(ctx.query['priority'], 'priority', 0, 0, MAX_PRIORITY);
    const timeoutMs =
      ctx.query['timeoutMs'] === undefined
        ? undefined
        : wholeNumber(ctx.query['timeoutMs'], 'timeoutMs', 1, 1, MAX_TIMEOUT_MS);

    const body = ctx.request.raw?.body;
    if (body === null || body === undefined) {
      throw badRequest('POST /imports needs a request body.');
    }
    const putStream = storage.putStream;
    if (putStream === undefined) {
      throw new StorageOperationUnsupportedError('configured provider', 'putStream');
    }

    // The raw stream has no framework bound and the memory provider buffers
    // it whole, so it is counted and cut off here.
    const upload = limitUpload(body);
    const objectKey = importObjectKey(owner, importKey);
    await putStream.call(storage, objectKey, upload.stream);

    const data: ImportJobData = { objectKey, owner, workMs };
    const id = await queue.add(IMPORT_JOB, data, {
      priority,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    });
    return ctx.response.status(202).json({ id, objectKey, bytes: upload.bytes() });
  });

  router.get('/jobs/:id', async (ctx) => {
    const queue = services.get(CAPABILITIES.QUEUE);
    const record = await queue.getJob(IMPORT_JOB, ctx.params['id']);
    if (record === null) throw notFound(`Job ${ctx.params['id']} was not found.`);
    return ctx.response.json(record);
  });
}
