/**
 * Auto-generated SDK client. Do not edit manually.
 */

import type { ClientResponse, IHttpClient, OperationRequestOptions } from '../../src/index.ts';

function encodePathArgument(value: unknown, name: string): string {
  const { Date, String } = globalThis;
  const text = value instanceof Date ? value.toISOString() : String(value ?? '');
  if (text === '' || text === '.' || text === '..') {
    throw new globalThis.TypeError(`Path argument '${name}' must not be empty, '.' or '..'.`);
  }
  return globalThis.encodeURIComponent(text);
}

export type User = {
  'id': string;
  'age'?: number;
  'nickname'?: string | null;
};

export interface PingServiceArgs {
  xRetryCount?: number;
  xAPIKey?: string;
}

export interface SearchEverythingArgs {
  q?: string;
  xCustom?: string;
}

export interface CreateReportArgs {
  format: 'pdf' | 'csv';
  body: User;
}

export interface UpdateNoteArgs {
  body?: Record<string, unknown>;
}

export interface Api {
  pingService(
    opts?: PingServiceArgs,
    request?: OperationRequestOptions,
  ): Promise<ClientResponse<void>>;
  getUserById(id: string, request?: OperationRequestOptions): Promise<ClientResponse<User>>;
  searchEverything(
    opts?: SearchEverythingArgs,
    request?: OperationRequestOptions,
  ): Promise<ClientResponse<string[]>>;
  downloadFileMetadata(
    tenantId: string,
    fileId: string,
    request?: OperationRequestOptions,
  ): Promise<ClientResponse<Record<string, unknown>>>;
  createReport(
    opts: CreateReportArgs,
    request?: OperationRequestOptions,
  ): Promise<ClientResponse<User>>;
  updateNote(
    opts?: UpdateNoteArgs,
    request?: OperationRequestOptions,
  ): Promise<ClientResponse<unknown>>;
}

export function createApi(client: IHttpClient): Api {
  /** pingService */
  function pingService(
    opts?: PingServiceArgs,
    request?: OperationRequestOptions,
  ): Promise<ClientResponse<void>> {
    return client.request<void>({
      method: 'GET',
      path: 'ping',
      headers: (() => {
        const headers: Record<string, string> = {};
        if (opts?.xRetryCount !== undefined) {
          headers['X-Retry-Count'] = String(opts?.xRetryCount);
        }
        if (opts?.xAPIKey !== undefined) {
          headers['X-API-Key'] = String(opts?.xAPIKey);
        }
        return headers;
      })(),
      ...(request?.idempotencyKey === undefined ? {} : { idempotencyKey: request.idempotencyKey }),
      ...(request?.signal === undefined ? {} : { signal: request.signal }),
      ...(request?.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
    });
  }

  /** getUserById */
  async function getUserById(
    id: string,
    request?: OperationRequestOptions,
  ): Promise<ClientResponse<User>> {
    return await client.request<User>({
      method: 'GET',
      path: `users/${encodePathArgument(id, 'id')}`,
      ...(request?.idempotencyKey === undefined ? {} : { idempotencyKey: request.idempotencyKey }),
      ...(request?.signal === undefined ? {} : { signal: request.signal }),
      ...(request?.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
    });
  }

  /** searchEverything */
  function searchEverything(
    opts?: SearchEverythingArgs,
    request?: OperationRequestOptions,
  ): Promise<ClientResponse<string[]>> {
    return client.request<string[]>({
      method: 'GET',
      path: 'search',
      query: { 'q': opts?.q },
      headers: (() => {
        const headers: Record<string, string> = {};
        if (opts?.xCustom !== undefined) {
          headers['X-Custom'] = String(opts?.xCustom);
        }
        return headers;
      })(),
      ...(request?.idempotencyKey === undefined ? {} : { idempotencyKey: request.idempotencyKey }),
      ...(request?.signal === undefined ? {} : { signal: request.signal }),
      ...(request?.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
    });
  }

  /** downloadFileMetadata */
  async function downloadFileMetadata(
    tenantId: string,
    fileId: string,
    request?: OperationRequestOptions,
  ): Promise<ClientResponse<Record<string, unknown>>> {
    return await client.request<Record<string, unknown>>({
      method: 'GET',
      path: [
        'tenants/',
        encodePathArgument(tenantId, 'tenantId'),
        '/files/',
        encodePathArgument(fileId, 'fileId'),
        '.json',
      ].join(''),
      ...(request?.idempotencyKey === undefined ? {} : { idempotencyKey: request.idempotencyKey }),
      ...(request?.signal === undefined ? {} : { signal: request.signal }),
      ...(request?.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
    });
  }

  /** createReport */
  function createReport(
    opts: CreateReportArgs,
    request?: OperationRequestOptions,
  ): Promise<ClientResponse<User>> {
    return client.request<User>({
      method: 'POST',
      path: 'reports',
      query: { 'format': opts.format },
      json: opts.body,
      ...(request?.idempotencyKey === undefined ? {} : { idempotencyKey: request.idempotencyKey }),
      ...(request?.signal === undefined ? {} : { signal: request.signal }),
      ...(request?.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
    });
  }

  /** updateNote */
  function updateNote(
    opts?: UpdateNoteArgs,
    request?: OperationRequestOptions,
  ): Promise<ClientResponse<unknown>> {
    return client.request<unknown>({
      method: 'PATCH',
      path: 'notes',
      json: opts?.body,
      ...(request?.idempotencyKey === undefined ? {} : { idempotencyKey: request.idempotencyKey }),
      ...(request?.signal === undefined ? {} : { signal: request.signal }),
      ...(request?.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
    });
  }

  return {
    pingService,
    getUserById,
    searchEverything,
    downloadFileMetadata,
    createReport,
    updateNote,
  };
}
