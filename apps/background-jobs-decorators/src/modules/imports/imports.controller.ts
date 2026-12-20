/**
 * Import routes: a streamed upload that enqueues the import job, and the job's
 * status for the caller who enqueued it.
 *
 * @module
 */
import { CAPABILITIES, StorageOperationUnsupportedError } from '@setu-ts/common';
import type {
  HandlerResult,
  IRequestContext,
  IQueue,
  IRuntimeServices,
  IStorage,
} from '@setu-ts/common';
import { Controller, Ctx, Get, Inject, Param, Params, Post } from '@setu-ts/decorator-plugin';
import { badRequest, notFound } from '@setu-ts/exceptions';
import { requireOwner } from '../../identity.ts';
import { wholeNumber } from '../../query.ts';
import { IMPORT_JOB } from './imports.job.ts';
import type { ImportJobData } from './imports.job.ts';
import { ownsJob, recordJobOwner } from './imports.owners.ts';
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
 * The import feature's HTTP surface over storage and the import queue.
 *
 * The upload is a raw body, so `text`, `json` and `formData` readers are not
 * involved: the undisturbed request stream is handed to `putStream`, which is
 * what makes the upload streamed rather than buffered by the framework.
 *
 * `@Inject` names the constructor dependencies in argument order; the
 * decorator plugin resolves them from the service registry when the controller
 * is registered.
 */
@Controller('/')
@Inject(CAPABILITIES.STORAGE, CAPABILITIES.QUEUE, CAPABILITIES.RUNTIME)
export class ImportsController {
  constructor(
    private readonly storage: IStorage,
    private readonly queue: IQueue,
    private readonly runtime: IRuntimeServices,
  ) {}

  /**
   * Streams one upload into storage and enqueues its import job, answering 202.
   *
   * @param ctx - Request context
   * @returns 202 with the job id, the storage key and the stored byte count
   */
  @Post('/imports')
  @Params(Ctx())
  async upload(ctx: IRequestContext): Promise<HandlerResult> {
    const owner = requireOwner(ctx);

    // Every control is read and validated BEFORE the body is touched, so a
    // refusal leaves storage unchanged.
    const importKey = importKeyOf(ctx.request.headers.get(IMPORT_KEY_HEADER), this.runtime);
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
    const putStream = this.storage.putStream;
    if (putStream === undefined) {
      throw new StorageOperationUnsupportedError('configured provider', 'putStream');
    }

    // The raw stream has no framework bound and the memory provider buffers
    // it whole, so it is counted and cut off here.
    const upload = limitUpload(body);
    const objectKey = importObjectKey(owner, importKey);
    await putStream.call(this.storage, objectKey, upload.stream);

    const data: ImportJobData = { objectKey, owner, workMs };
    const id = await this.queue.add(IMPORT_JOB, data, {
      priority,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    });
    // IQueue assigns the id and has no remove, so the marker can only follow
    // the add: should this write fail, the job still runs but no caller can
    // read it, and the upload request fails. The memory storage here cannot fail.
    await recordJobOwner(this.storage, owner, id);
    return ctx.response.status(202).json({ id, objectKey, bytes: upload.bytes() });
  }

  /**
   * Reads one job's record from `getJob`, for the caller who enqueued it.
   *
   * @param id - The job id from the path
   * @param ctx - Request context
   * @returns 200 with the job record
   * @throws A `404 Not Found` when the job is unknown or another owner's
   */
  @Get('/jobs/:id')
  @Params(Param('id'), Ctx())
  async show(id: string, ctx: IRequestContext): Promise<HandlerResult> {
    const owner = requireOwner(ctx);
    // Another owner's job answers the same 404 as an unknown one: this route
    // never confirms or serves a job its caller did not enqueue.
    const record = (await ownsJob(this.storage, owner, id))
      ? await this.queue.getJob(IMPORT_JOB, id)
      : null;
    if (record === null) throw notFound(`Job ${id} was not found.`);
    return ctx.response.json(record);
  }
}
