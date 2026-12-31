/**
 * Writes the `=` that many names of a URL-encoded form leave out.
 *
 * Internal: not exported from the package barrel.
 *
 * @module
 * @since 0.15.0
 */

/** Up to this many, a form keeps its exact bytes: an action may check a signature over them. */
const MAX_BARE_PAIRS = 1_000;

const URLENCODED = 'application/x-www-form-urlencoded';

/** The `&` byte: pairs split here. */
const AMPERSAND = 38;

/** The `=` byte: a pair holding one is not bare. */
const EQUALS = 61;

/**
 * Gives every pair after the first that has no `=` one at its end, which means
 * the same: `a=1&b&c=2` becomes `a=1&b=&c=2`. The runtime parses many such
 * pairs much faster. The first pair stays, as does a body with at most
 * {@linkcode MAX_BARE_PAIRS} of them.
 *
 * @param body - The request body bytes
 * @param contentType - The request's `content-type` header, or `null` when absent
 * @returns `body` itself, or a new array with the added signs
 */
export async function withEqualsSigns(
  body: Uint8Array,
  contentType: string | null,
): Promise<Uint8Array> {
  if (contentType === null || !contentType.toLowerCase().includes(URLENCODED)) return body;
  let barePairs = 0;
  let firstPair = true;
  let hasEquals = false;
  let pairStart = 0;
  // One virtual `&` past the end terminates the final pair.
  for (let index = 0; index <= body.length; index++) {
    const byte = index === body.length ? AMPERSAND : body[index];
    if (byte === EQUALS) {
      hasEquals = true;
    } else if (byte === AMPERSAND) {
      if (!firstPair && index > pairStart && !hasEquals) barePairs++;
      firstPair = false;
      pairStart = index + 1;
      hasEquals = false;
    }
  }
  if (barePairs <= MAX_BARE_PAIRS) {
    return body;
  }
  // A header may list several types; the runtime decides which one it reads.
  const type = (await new Response(null, { headers: { 'content-type': contentType } }).blob()).type;
  const mediaType = type.split(';')[0]!.trim().toLowerCase();
  if (mediaType !== URLENCODED) {
    return body;
  }
  const out = new Uint8Array(body.length + barePairs);
  let read = 0;
  let write = 0;
  firstPair = true;
  hasEquals = false;
  pairStart = 0;
  for (let index = 0; index <= body.length; index++) {
    const byte = index === body.length ? AMPERSAND : body[index];
    if (byte === EQUALS) {
      hasEquals = true;
    } else if (byte === AMPERSAND) {
      if (!firstPair && index > pairStart && !hasEquals) {
        out.set(body.subarray(read, index), write);
        write += index - read;
        out[write] = EQUALS;
        write++;
        read = index;
      }
      firstPair = false;
      pairStart = index + 1;
      hasEquals = false;
    }
  }
  out.set(body.subarray(read), write);
  return out;
}
