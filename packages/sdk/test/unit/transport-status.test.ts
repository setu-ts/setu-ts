/**
 * The status an uncaught transport error stands for, and its agreement with
 * the classifier of `@setu-ts/common`, of which the SDK keeps a local copy.
 */
import { describe, expect, it } from 'vitest';
import { httpStatusHintOf, toBackendFault, withHttpStatusHint } from '@setu-ts/common';
import { markFetchFailure, markTransportError } from '../../src/http/transport-status.ts';

const failed = (cause: unknown): TypeError => new TypeError('fetch failed', { cause });
const coded = (code: string, syscall?: string): Error =>
  Object.assign(new Error('private address'), {
    code,
    ...(syscall === undefined ? {} : { syscall }),
  });

/** What `fetch` rejects with on Node, Bun and Deno, and the status it stands for. */
const FAILURES: readonly (readonly [string, Error, 503 | 504 | undefined])[] = [
  ...['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN'].map(
    (code) => [`${code} under a cause`, failed(coded(code, 'connect')), 503] as const,
  ),
  ['a connect timeout', failed(coded('UND_ERR_CONNECT_TIMEOUT')), 503],
  [
    'a code on the error itself (Bun)',
    Object.assign(failed(undefined), { code: 'ECONNREFUSED' }),
    503,
  ],
  ...[
    'ECONNRESET',
    'EPIPE',
    'ETIMEDOUT',
    'UND_ERR_SOCKET',
    'UND_ERR_HEADERS_TIMEOUT',
    'UND_ERR_BODY_TIMEOUT',
  ].map((code) => [`${code} under a cause`, failed(coded(code)), 504] as const),
  ['an unreachable host while reading', failed(coded('EHOSTUNREACH', 'read')), 504],
  ['an unreachable network while writing', failed(coded('ENETUNREACH', 'write')), 504],
  [
    'a refused connection (Deno)',
    failed(
      new Error(
        'error sending request for url (http://127.0.0.1:1/): client error (Connect): tcp connect error: Connection refused (os error 111)',
      ),
    ),
    503,
  ],
  [
    'a dropped connection (Deno)',
    failed(
      new Error(
        'error sending request from 127.0.0.1:2 for http://127.0.0.1:1/ (127.0.0.1:1): client error (SendRequest): connection closed before message completed',
      ),
    ),
    504,
  ],
  ['a reset connection (Deno)', failed(new Error('Connection reset by peer (os error 104)')), 504],
  ['a cut body (Deno)', new TypeError('error reading a body from connection'), 504],
  ['an unknown failure', failed(new Error('bad port')), undefined],
  ['no cause', new TypeError('Failed to fetch'), undefined],
];

describe('markFetchFailure', () => {
  it.each(FAILURES)('answers %s as the shared classifier does', (_name, error, status) => {
    const shared = toBackendFault(error, 'test');
    expect(shared === undefined ? undefined : httpStatusHintOf(shared)?.status).toBe(status);
    const { message } = error;
    markFetchFailure(error);
    expect(httpStatusHintOf(error)?.status).toBe(status);
    expect(error.message).toBe(message);
    expect(httpStatusHintOf(error)?.detail ?? '').not.toContain('private');
  });

  it('leaves a call the caller aborted, and a value that is no error, unmarked', () => {
    const error = failed(coded('ECONNRESET'));
    markFetchFailure(error, AbortSignal.abort());
    expect(httpStatusHintOf(error)).toBeUndefined();
    const value = { code: 'ECONNRESET' };
    markFetchFailure(value);
    expect(httpStatusHintOf(value)).toBeUndefined();
  });

  it('survives a cause chain that loops or throws', () => {
    const loop = new Error('loop');
    loop.cause = loop;
    markFetchFailure(loop);
    expect(httpStatusHintOf(loop)).toBeUndefined();
    const hostile = failed({
      get code(): string {
        throw new Error('no');
      },
    });
    markFetchFailure(hostile);
    expect(httpStatusHintOf(hostile)).toBeUndefined();
  });
});

describe('markTransportError', () => {
  it('serves a fixed text for each status', () => {
    expect(httpStatusHintOf(markTransportError(new Error('x'), 503))).toEqual({
      status: 503,
      title: 'Service Unavailable',
      detail: 'The upstream service could not be reached.',
    });
    expect(httpStatusHintOf(markTransportError(new Error('x'), 504))).toEqual({
      status: 504,
      title: 'Gateway Timeout',
      detail: 'The upstream service did not complete its answer.',
    });
  });

  it('keeps an existing hint and returns a frozen error as it is', () => {
    const hinted = withHttpStatusHint(new Error('x'), {
      status: 502,
      title: 'Bad Gateway',
      detail: 'Failed.',
    });
    expect(httpStatusHintOf(markTransportError(hinted, 504))?.status).toBe(502);
    const frozen = Object.freeze(new Error('x'));
    expect(markTransportError(frozen, 504)).toBe(frozen);
    expect(httpStatusHintOf(frozen)).toBeUndefined();
  });
});
