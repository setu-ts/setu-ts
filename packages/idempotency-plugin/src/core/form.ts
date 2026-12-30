/**
 * Shared form-body reading for request fingerprinting and the `bodyField` key
 * source. Internal.
 *
 * @module
 */
import type { FormBody, IRequestContext } from '@setu-ts/common';
import { parseFormBody } from '@setu-ts/common';

/** Per-context slot key for the parsed request form. */
const FORM_SLOT_KEY: object = Object.freeze({});

/**
 * Reads the request's form body, using `request.formData()` when present and
 * the shared parser otherwise. With `ctx.slot` available, the parse runs once
 * per request.
 *
 * @param ctx - The request context
 * @param contentType - The raw `content-type` header
 * @returns The parsed form
 */
export function readRequestForm(
  ctx: IRequestContext,
  contentType: string | null,
): Promise<FormBody> {
  const read = (): Promise<FormBody> => {
    const formData = ctx.request.formData;
    if (typeof formData === 'function') return formData.call(ctx.request);
    return ctx.request.bytes().then((body) => parseFormBody(body, contentType));
  };
  if (typeof ctx.slot === 'function') return ctx.slot(FORM_SLOT_KEY, read);
  return read();
}
