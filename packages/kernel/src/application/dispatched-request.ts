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
  async bytes(): Promise<Uint8Array> {
    if (this.#streamed) throw bodyTakenError();
    this.#bytes ??= this.raw.arrayBuffer().then((buffer) => new Uint8Array(buffer));
    return await this.#bytes;
  }
  /** The body as a stream (see `IRequest.bodyStream`); no bound without `maxBytes`. */
  bodyStream(options?: { readonly maxBytes?: number }): ReadableStream<Uint8Array> {
    if (this.#streamed) throw bodyTakenError();
    const bound =
      options?.maxBytes === undefined ? {} : { maxBytes: options.maxBytes, limitName: 'maxBytes' };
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
