/** Web Request adaptation for in-process dispatch. @module */
import { installRequestIdentityGuard, parseFormBody, parseJsonBody } from '@setu-ts/common';
import {
  bodyTakenError,
  boundedBodyStream,
  isInProcessFormData,
} from '@setu-ts/common/body-stream';
import type {
  DispatchOptions,
  FormBody,
  HttpMethod,
  IPrincipal,
  IRequest,
  ITenant,
} from '@setu-ts/common';

/** Lazy body reader using the same identity guard as adapter-served requests. */
export class DispatchedRequest implements IRequest {
  readonly method: HttpMethod;
  readonly url: string;
  readonly headers: Headers;
  readonly signal: AbortSignal;
  readonly raw: Request;
  /** Internal route pin, checked after matching and before the route's middleware. */
  readonly expectedRoute: string | undefined;
  declare readonly ip?: string;
  declare user?: IPrincipal;
  declare tenant?: ITenant;
  declare locale?: string;
  #bytes: Promise<Uint8Array> | undefined;
  #form: Promise<FormBody> | undefined;
  #streamed = false;
  // The route's body limit; a dispatched request has no server bound, so the
  // effective bound is the route's alone and a later assignment only lowers it.
  #routeLimit: number | undefined;
  #effective: number | undefined;
  #assigned = false;

  /** @param request - Native request to adapt
   * @param options - Reported peer and expected route supplied by the caller
   */
  constructor(request: Request, options?: DispatchOptions) {
    installRequestIdentityGuard(DispatchedRequest.prototype);
    this.raw = request;
    this.expectedRoute = options?.route;
    this.method = request.method as HttpMethod;
    this.url = request.url;
    this.headers = new Headers(request.headers);
    this.signal = request.signal;
    if (options?.ip !== undefined) (this as { ip?: string }).ip = options.ip;
  }

  get path(): string {
    return new URL(this.url).pathname;
  }

  /** The matched route's body limit, or `undefined` when none was assigned. */
  get routeMaxBodyBytes(): number | undefined {
    return this.#routeLimit;
  }

  /** Records the route's limit; the first assignment sets it, a later one only lowers. */
  set routeMaxBodyBytes(value: number | undefined) {
    const current = this.#effective;
    this.#effective = !this.#assigned
      ? value
      : current === undefined
        ? value
        : value === undefined
          ? current
          : Math.min(current, value);
    this.#assigned = true;
    this.#routeLimit = value;
  }

  async bytes(): Promise<Uint8Array> {
    if (this.#streamed) throw bodyTakenError();
    this.#bytes ??= this.#readBody();
    return await this.#bytes;
  }

  /** Reads the whole body under the route's bound, unbounded when it has none. */
  async #readBody(): Promise<Uint8Array> {
    const bound = this.#effective;
    if (bound === undefined) {
      return new Uint8Array(await this.raw.arrayBuffer());
    }
    const stream = boundedBodyStream(this.raw.body, {
      maxBytes: bound,
      release: isInProcessFormData(this.raw.headers.get('content-type')),
    });
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
    }
    if (chunks.length === 1) return chunks[0] as Uint8Array;
    const body = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      body.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return body;
  }
  /**
   * The body as a stream (see `IRequest.bodyStream`); the route's bound applies
   * without `maxBytes`, and a dispatched request has no server bound.
   */
  bodyStream(options?: { readonly maxBytes?: number }): ReadableStream<Uint8Array> {
    if (this.#streamed) throw bodyTakenError();
    const bound =
      options?.maxBytes !== undefined
        ? { maxBytes: options.maxBytes, limitName: 'maxBytes' }
        : this.#effective === undefined
          ? {}
          : { maxBytes: this.#effective };
    if (this.#bytes !== undefined) return boundedBodyStream(this.#bytes, bound);
    const stream = boundedBodyStream(this.raw.body, {
      ...bound,
      release: isInProcessFormData(this.raw.headers.get('content-type')),
    });
    this.#streamed = true;
    return stream;
  }
  async text(): Promise<string> {
    return new TextDecoder().decode(await this.bytes());
  }
  async json<T>(): Promise<T> {
    return parseJsonBody(await this.text()) as T;
  }
  formData(): Promise<FormBody> {
    this.#form ??= this.bytes().then((bytes) =>
      parseFormBody(bytes, this.headers.get('content-type')),
    );
    return this.#form;
  }
}
