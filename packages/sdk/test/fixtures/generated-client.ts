/**
 * Auto-generated SDK client. Do not edit manually.
 */

import type { ClientResponse, IHttpClient, OperationRequestOptions } from '../../src/index.ts';
import { HttpClientError } from '../../src/index.ts';

function encodePathArgument(value: unknown, name: string): string {
  const { Date, String } = globalThis;
  const text = value instanceof Date ? value.toISOString() : String(value ?? '');
  if (text === '' || text === '.' || text === '..') {
    throw new globalThis.TypeError(`Path argument '${name}' must not be empty, '.' or '..'.`);
  }
  return globalThis.encodeURIComponent(text);
}

function toJsonPart(value: unknown, type: string): globalThis.Blob {
  return value instanceof globalThis.Blob
    ? value
    : new globalThis.Blob([globalThis.JSON.stringify(value)], { type });
}

export type Upload = {
  'metadata'?: {
    'name': string;
  };
  'file': globalThis.Blob;
};
export type User = {
  'id': string;
  'name': string;
  'email'?: string;
};
export type NotFound = {
  'code': string;
  'detail'?: string;
};

export type GetUserByIdError409Body = {
  'conflictingId': string;
};
export type CreateOrderBody = {
  'item': string;
};
export type UploadBody = {
  'metadata'?: {
    'name': string;
  } | globalThis.Blob;
  'file': globalThis.Blob;
};

export interface ListUsersArgs {
  page?: number;
  limit?: number;
  xAPIKey?: string;
}

export interface CreateOrderArgs {
  body: CreateOrderBody;
}

export interface UploadArgs {
  body?: UploadBody | globalThis.FormData;
}

export type GetUserByIdError =
  | (HttpClientError<NotFound> & { readonly status: 404 })
  | (HttpClientError<GetUserByIdError409Body> & { readonly status: 409 });
export function isGetUserByIdError(e: unknown): e is GetUserByIdError {
  return e instanceof HttpClientError && (e.status === 404 || e.status === 409);
}

export interface Api {
  listUsers(
    opts?: ListUsersArgs,
    request?: OperationRequestOptions,
  ): Promise<ClientResponse<User[]>>;
  getUserById(id: string, request?: OperationRequestOptions): Promise<ClientResponse<User>>;
  createOrder(
    opts: CreateOrderArgs,
    request?: OperationRequestOptions,
  ): Promise<ClientResponse<void>>;
  download(request?: OperationRequestOptions): Promise<ClientResponse<globalThis.Blob>>;
  upload(opts?: UploadArgs, request?: OperationRequestOptions): Promise<ClientResponse<void>>;
}

export function createApi(client: IHttpClient): Api {
  /** listUsers */
  function listUsers(
    opts?: ListUsersArgs,
    request?: OperationRequestOptions,
  ): Promise<ClientResponse<User[]>> {
    return client.request<User[]>({
      method: 'GET',
      path: 'users',
      query: { 'page': opts?.page, 'limit': opts?.limit },
      headers: (() => {
        const headers: Record<string, string> = {};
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

  /** createOrder */
  function createOrder(
    opts: CreateOrderArgs,
    request?: OperationRequestOptions,
  ): Promise<ClientResponse<void>> {
    return client.request<void>({
      method: 'POST',
      path: 'orders',
      idempotencyHeader: 'X-Order-Key',
      json: opts.body,
      ...(request?.idempotencyKey === undefined ? {} : { idempotencyKey: request.idempotencyKey }),
      ...(request?.signal === undefined ? {} : { signal: request.signal }),
      ...(request?.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
    });
  }

  /** download */
  function download(request?: OperationRequestOptions): Promise<ClientResponse<globalThis.Blob>> {
    return client.request<globalThis.Blob>({
      method: 'GET',
      path: 'download',
      binaryResponse: true,
      ...(request?.idempotencyKey === undefined ? {} : { idempotencyKey: request.idempotencyKey }),
      ...(request?.signal === undefined ? {} : { signal: request.signal }),
      ...(request?.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
    });
  }

  /** upload */
  function upload(
    opts?: UploadArgs,
    request?: OperationRequestOptions,
  ): Promise<ClientResponse<void>> {
    return client.request<void>({
      method: 'POST',
      path: 'uploads',
      ...(opts?.body === undefined ? {} : {
        multipart: opts.body instanceof globalThis.FormData ? opts.body : {
          ...opts.body,
          metadata: opts.body.metadata === undefined
            ? undefined
            : toJsonPart(opts.body.metadata, 'application/json'),
        },
      }),
      ...(request?.idempotencyKey === undefined ? {} : { idempotencyKey: request.idempotencyKey }),
      ...(request?.signal === undefined ? {} : { signal: request.signal }),
      ...(request?.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
    });
  }

  return {
    listUsers,
    getUserById,
    createOrder,
    download,
    upload,
  };
}
