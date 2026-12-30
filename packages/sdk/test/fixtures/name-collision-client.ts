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

export type GetItemsResponse200 = {
  'total'?: number;
};

export type GetItemsResponse200Body = {
  'id'?: string;
};

export interface OptsArgs {
  filter?: string;
}

export interface Api {
  _client(_client: string, request?: OperationRequestOptions): Promise<ClientResponse<unknown>>;
  opts(
    _opts: string,
    opts?: OptsArgs,
    request?: OperationRequestOptions,
  ): Promise<ClientResponse<unknown>>;
  _encodeURIComponent(
    _encodeURIComponent: string,
    request?: OperationRequestOptions,
  ): Promise<ClientResponse<unknown>>;
  request(_request: string, request?: OperationRequestOptions): Promise<ClientResponse<unknown>>;
  getItems(request?: OperationRequestOptions): Promise<ClientResponse<GetItemsResponse200Body>>;
}

export function createApi(client: IHttpClient): Api {
  /** client */
  async function _client(
    _client: string,
    request?: OperationRequestOptions,
  ): Promise<ClientResponse<unknown>> {
    return await client.request<unknown>({
      method: 'GET',
      path: `clients/${encodePathArgument(_client, 'client')}`,
      ...(request?.idempotencyKey === undefined ? {} : { idempotencyKey: request.idempotencyKey }),
      ...(request?.signal === undefined ? {} : { signal: request.signal }),
      ...(request?.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
    });
  }

  /** opts */
  async function opts(
    _opts: string,
    opts?: OptsArgs,
    request?: OperationRequestOptions,
  ): Promise<ClientResponse<unknown>> {
    return await client.request<unknown>({
      method: 'GET',
      path: `options/${encodePathArgument(_opts, 'opts')}`,
      query: { 'filter': opts?.filter },
      ...(request?.idempotencyKey === undefined ? {} : { idempotencyKey: request.idempotencyKey }),
      ...(request?.signal === undefined ? {} : { signal: request.signal }),
      ...(request?.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
    });
  }

  /** encodeURIComponent */
  async function _encodeURIComponent(
    _encodeURIComponent: string,
    request?: OperationRequestOptions,
  ): Promise<ClientResponse<unknown>> {
    return await client.request<unknown>({
      method: 'GET',
      path: `encoded/${encodePathArgument(_encodeURIComponent, 'encodeURIComponent')}`,
      ...(request?.idempotencyKey === undefined ? {} : { idempotencyKey: request.idempotencyKey }),
      ...(request?.signal === undefined ? {} : { signal: request.signal }),
      ...(request?.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
    });
  }

  /** request */
  async function request(
    _request: string,
    request?: OperationRequestOptions,
  ): Promise<ClientResponse<unknown>> {
    return await client.request<unknown>({
      method: 'GET',
      path: `requests/${encodePathArgument(_request, 'request')}`,
      ...(request?.idempotencyKey === undefined ? {} : { idempotencyKey: request.idempotencyKey }),
      ...(request?.signal === undefined ? {} : { signal: request.signal }),
      ...(request?.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
    });
  }

  /** get-items */
  function getItems(
    request?: OperationRequestOptions,
  ): Promise<ClientResponse<GetItemsResponse200Body>> {
    return client.request<GetItemsResponse200Body>({
      method: 'GET',
      path: 'items',
      ...(request?.idempotencyKey === undefined ? {} : { idempotencyKey: request.idempotencyKey }),
      ...(request?.signal === undefined ? {} : { signal: request.signal }),
      ...(request?.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
    });
  }

  return {
    _client,
    opts,
    _encodeURIComponent,
    request,
    getItems,
  };
}
