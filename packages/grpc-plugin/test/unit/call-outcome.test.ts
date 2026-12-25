import { expect, it } from 'vitest';
import {
  findTrailerError,
  setTrailerStatus,
  validateTrailer,
} from '@connectrpc/connect/protocol-grpc';
import { Code, ConnectError } from '@connectrpc/connect';
import {
  codeFromHttpStatus,
  errorFromJson,
  errorToJson,
} from '@connectrpc/connect/protocol-connect';
import { loadConnectModule } from '../../src/transports/connect-loader.ts';
import {
  callOutcome,
  GRPC_CODE,
  isConnectFailure,
  isExcessiveLoadReset,
  isRefusedStream,
  retryableGrpcCode,
} from '../../src/client/call-outcome.ts';
import { PeerHeaderListLimitError } from '../../src/client/header-list-guard.ts';
import {
  GrpcExcessiveLoadError,
  GrpcHeaderListTooLargeError,
} from '../../src/errors/grpc-errors.ts';

it('counts an undersized advertised limit as a refused instance fault, but exempts oversized caller headers', async () => {
  const runtime = await loadConnectModule();
  for (const [error, refused, outcome] of [
    [new PeerHeaderListLimitError(8192, 1024), true, 'failure'],
    [new GrpcHeaderListTooLargeError(8193, 1024), false, undefined],
  ] as const) {
    for (const wrapped of [error, ConnectError.from(error)]) {
      expect(isRefusedStream(wrapped)).toBe(refused);
      expect(callOutcome(wrapped, undefined, runtime.isWireError)).toBe(outcome);
    }
  }
});

it('does not resend a server message or an error name imitating the local header-limit refusal', () => {
  const local = new PeerHeaderListLimitError(8192, 1024);
  const server = new ConnectError(local.message, Code.Internal, {
    'content-type': 'application/grpc',
  });
  server.isWireError = true;
  const imitation = Object.assign(new Error(local.message), { name: local.name });
  expect(isRefusedStream(server)).toBe(false);
  expect(isRefusedStream(imitation)).toBe(false);
  expect(callOutcome(server, undefined, () => true)).toBe('success');
  let deep: Error = local;
  for (let n = 0; n < 4; n++) deep = new Error('wrapper', { cause: deep });
  expect(isRefusedStream(deep)).toBe(true);
  expect(isRefusedStream(new Error('too deep', { cause: deep }))).toBe(false);
});

it('keeps the frozen canonical code table equal to the real Connect enum', () => {
  expect(Object.isFrozen(GRPC_CODE)).toBe(true);
  for (const [name, code] of Object.entries(GRPC_CODE)) {
    expect(code, name).toBe(Code[name as keyof typeof GRPC_CODE]);
  }
});

const rows = [
  [Code.Canceled, 'failure'],
  [Code.Unknown, 'success'],
  [Code.InvalidArgument, 'success'],
  [Code.DeadlineExceeded, 'failure'],
  [Code.NotFound, 'success'],
  [Code.AlreadyExists, 'success'],
  [Code.PermissionDenied, 'success'],
  [Code.ResourceExhausted, 'success'],
  [Code.FailedPrecondition, 'success'],
  [Code.Aborted, 'success'],
  [Code.OutOfRange, 'success'],
  [Code.Unimplemented, 'failure'],
  [Code.Internal, 'success'],
  [Code.Unavailable, 'failure'],
  [Code.DataLoss, 'success'],
  [Code.Unauthenticated, 'success'],
] as const;

it('has exactly one row for every code in the real Connect enum', () => {
  expect(rows.map(([code]) => code).sort((a, b) => a - b)).toEqual(
    Object.values(Code)
      .filter((code) => typeof code === 'number')
      .sort((a, b) => a - b),
  );
});
for (const [code, wireOutcome] of rows) {
  for (const wire of [false, true]) {
    it(`classifies ${Code[code]} with isWireError=${wire}`, async () => {
      const runtime = await loadConnectModule();
      const fallback = new ConnectError(
        'answer',
        code,
        new Headers({ 'content-type': 'application/grpc' }),
      );
      const jsonFallback = wire && (code === Code.Unimplemented || code === Code.Unavailable);
      const error = jsonFallback ? errorFromJson({}, undefined, fallback) : fallback;
      if (jsonFallback) expect(error.isWireError).toBe(true);
      else error.isWireError = wire;
      expect(callOutcome(error, undefined, runtime.isWireError)).toBe(
        wire ? wireOutcome : 'failure',
      );
    });
  }
}

/**
 * The expected retry table as literal data — one row per code in the real
 * Connect enum, the source table's own keying. The rows are the connect-es
 * code→HTTP table read through the default HTTP rule (a 4xx is retried only
 * for 408, 425 and 429, a 5xx always); `Internal` stays retryable because
 * Connect raises it for a status it could not decode, which is a transport
 * fault, not a server answer.
 */
const retryRows = [
  [Code.Canceled, false],
  [Code.Unknown, true],
  [Code.InvalidArgument, false],
  [Code.DeadlineExceeded, true],
  [Code.NotFound, false],
  [Code.AlreadyExists, false],
  [Code.PermissionDenied, false],
  [Code.ResourceExhausted, true],
  [Code.FailedPrecondition, false],
  [Code.Aborted, false],
  [Code.OutOfRange, false],
  [Code.Unimplemented, true],
  [Code.Internal, true],
  [Code.Unavailable, true],
  [Code.DataLoss, true],
  [Code.Unauthenticated, false],
] as const;

it('has exactly one retry row for every code in the real Connect enum', () => {
  expect(retryRows.map(([code]) => code).sort((a, b) => a - b)).toEqual(
    Object.values(Code)
      .filter((code) => typeof code === 'number')
      .sort((a, b) => a - b),
  );
});

for (const [code, retryable] of retryRows) {
  it(`answers ${Code[code]} as ${retryable ? 'retryable' : 'not retryable'}`, () => {
    expect(retryableGrpcCode(code)).toBe(retryable);
  });
}

it('has no opinion for a number outside the sixteen codes', () => {
  // "No opinion" reads as retryable — the answer an unmarked error gets today,
  // so an unknown code keeps the pre-existing behaviour rather than inventing
  // a refusal.
  for (const code of [0, 17, 99, -1]) {
    expect(retryableGrpcCode(code), String(code)).toBe(true);
  }
});
it('counts Internal "internal error" as success only when it is a server answer', async () => {
  const runtime = await loadConnectModule();
  const error = new ConnectError('internal error', Code.Internal);
  error.isWireError = true;
  expect(callOutcome(error, undefined, runtime.isWireError)).toBe('success');
  error.isWireError = false;
  expect(callOutcome(error, undefined, runtime.isWireError)).toBe('failure');
});

it('gives caller abort first priority, refused streams second, and defaults unknown errors to failure', () => {
  const abort = new AbortController();
  abort.abort();
  const refused = Object.assign(new Error('NGHTTP2_REFUSED_STREAM'), {
    code: 'ERR_HTTP2_STREAM_ERROR',
  });
  expect(callOutcome(refused, abort.signal, () => true)).toBeUndefined();
  expect(callOutcome(refused, undefined, () => true)).toBe('failure');
  for (const error of [null, 'bad', {}, { code: 0 }, { code: 999 }]) {
    expect(callOutcome(error, undefined, () => true)).toBe('failure');
    expect(callOutcome(error, undefined, () => false)).toBe('failure');
  }
});

it('does not attribute local serialization or write-limit faults to the instance', async () => {
  const runtime = await loadConnectModule();
  const serialization = new ConnectError('serialize binary: cannot encode request', Code.Internal);
  const writeLimit = new ConnectError(
    'message size 10 is larger than configured writeMaxBytes 1',
    Code.ResourceExhausted,
  );
  for (const error of [serialization, writeLimit]) {
    expect(error.metadata.keys().next().done).toBe(true);
    expect(callOutcome(error, undefined, runtime.isWireError)).toBeUndefined();
  }
});

it('reports unclassified non-wire errors as failures regardless of metadata or system causes', async () => {
  const runtime = await loadConnectModule();
  for (const code of ['ECONNRESET', 'ECONNREFUSED', 'ERR_HTTP2_STREAM_ERROR']) {
    const system = Object.assign(new Error('system fault'), { code });
    const error = new ConnectError(
      'transport',
      Code.Internal,
      undefined,
      undefined,
      new Error('wrapper', { cause: system }),
    );
    expect(callOutcome(error, undefined, runtime.isWireError)).toBe('failure');
  }
  const headers = new ConnectError('HTTP 404', Code.Unimplemented, {
    'content-type': 'text/plain',
  });
  expect(callOutcome(headers, undefined, runtime.isWireError)).toBe('failure');
  let cause: Error = Object.assign(new Error('deep'), { code: 'ECONNRESET' });
  for (let n = 0; n < 5; n++) cause = new Error('wrapper', { cause });
  expect(callOutcome(cause, undefined, runtime.isWireError)).toBe('failure');
  expect(
    callOutcome(Object.assign(new Error(), { cause: null }), undefined, runtime.isWireError),
  ).toBe('failure');
});

for (const [message, code] of [
  ['unsupported content type text/plain', Code.Unknown],
  ['protocol error: missing output message for unary method', Code.Unknown],
  ['protocol error: missing output message for unary method', Code.Unimplemented],
  ['protocol error: received output message for unary method with error status', Code.Unknown],
  [
    'http/2 stream closed with error code NO_ERROR (0x0) before the response was received',
    Code.Internal,
  ],
  ['connection establishment timed out', Code.Unavailable],
  ['PING timed out', Code.Unavailable],
] as const) {
  it(`reports Connect's metadata-free peer error: ${message} (${code})`, async () => {
    const runtime = await loadConnectModule();
    const error = new ConnectError(message, code);
    expect(error.metadata.keys().next().done).toBe(true);
    expect(callOutcome(error, undefined, runtime.isWireError)).toBe('failure');
  });
}

it('limits the serialization/write-limit exclusions to their message, code and absent metadata', async () => {
  const runtime = await loadConnectModule();
  const serialization = 'serialize binary: invalid request';
  const limit = 'message size 10 is larger than configured writeMaxBytes 1';
  for (const error of [
    new ConnectError(serialization, Code.Internal),
    new ConnectError(limit, Code.ResourceExhausted),
  ])
    expect(callOutcome(error, undefined, runtime.isWireError)).toBeUndefined();
  for (const error of [
    new ConnectError('parse binary: bad response', Code.Internal),
    new ConnectError('serialize binary:invalid request', Code.Internal),
    // The JSON format is never sent by the client, so its shape is not excluded.
    ConnectError.from(new TypeError('invalid JSON request'), Code.Internal),
    new ConnectError(serialization, Code.Unknown),
    new ConnectError(serialization, Code.Internal, { 'content-type': 'application/grpc' }),
    new ConnectError(limit, Code.Internal),
    new ConnectError(limit, Code.ResourceExhausted, { 'grpc-status': '8' }),
    new ConnectError(
      'message size is larger than configured readMaxBytes 1',
      Code.ResourceExhausted,
    ),
    new ConnectError('generic internal', Code.Internal),
    new ConnectError(
      'different message',
      Code.Internal,
      undefined,
      undefined,
      new Error('cause message'),
    ),
    Object.assign(new Error('not a Connect error'), { code: Code.Internal, metadata: {} }),
  ])
    expect(callOutcome(error, undefined, runtime.isWireError)).toBe('failure');
});

it('does not attribute a request header Node refuses before sending to the instance', async () => {
  const runtime = await loadConnectModule();
  const http2 = await import('node:http2');
  const http = await import('node:http');
  const refusals: unknown[] = [];
  const server = http2.createServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  const session = http2.connect(`http://localhost:${port}`);
  for (const name of [
    'connection',
    'keep-alive',
    'proxy-connection',
    'upgrade',
    'transfer-encoding',
    'http2-settings',
    'te',
  ]) {
    try {
      session.request({ ':path': '/', [name]: 'x' });
    } catch (error) {
      refusals.push(error);
    }
  }
  session.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  try {
    http.request({ host: 'localhost', port: 1, headers: { 'x-a': 'a\u0001b' } });
  } catch (error) {
    refusals.push(error);
  }
  expect(refusals.map((error) => (error as { code?: unknown }).code)).toEqual([
    ...Array<string>(7).fill('ERR_HTTP2_INVALID_CONNECTION_HEADERS'),
    'ERR_INVALID_CHAR',
  ]);
  for (const cause of refusals) {
    const wrapped = new ConnectError('request failed', Code.Internal, undefined, undefined, cause);
    expect(callOutcome(wrapped, undefined, runtime.isWireError)).toBeUndefined();
    const deep = new ConnectError(
      'request failed',
      Code.Unknown,
      { 'x-response': '1' },
      undefined,
      new Error('wrapper', { cause }),
    );
    expect(callOutcome(deep, undefined, runtime.isWireError)).toBeUndefined();
  }
  for (const code of ['ERR_INVALID_HTTP_TOKEN', 'ERR_HTTP2_HEADER_SINGLE_VALUE', 'ECONNRESET']) {
    const other = new ConnectError(
      'request failed',
      Code.Internal,
      undefined,
      undefined,
      Object.assign(new Error('fault'), { code }),
    );
    expect(callOutcome(other, undefined, runtime.isWireError)).toBe('failure');
  }
});

const CALM_NODE = 'Stream closed with error code NGHTTP2_ENHANCE_YOUR_CALM';
const CALM_CONNECT = 'http/2 stream closed with error code ENHANCE_YOUR_CALM (0xb)';
const calmNode = (): Error =>
  Object.assign(new Error(CALM_NODE), { code: 'ERR_HTTP2_STREAM_ERROR' });

// [label, error, isWireError, the matcher's answer, callOutcome]
for (const [label, build, wire, matches, expected] of [
  ["Node's stream error", () => calmNode(), false, true, undefined],
  [
    "Node's stream error under connect's wrapper",
    () =>
      new ConnectError(`[internal] ${CALM_NODE}`, Code.Internal, undefined, undefined, calmNode()),
    false,
    true,
    undefined,
  ],
  [
    "connect-node's reading of the reset code",
    () => new ConnectError(CALM_CONNECT, Code.ResourceExhausted),
    false,
    true,
    undefined,
  ],
  ['the client error itself', () => new GrpcExcessiveLoadError(calmNode()), false, true, undefined],
  [
    'a ConnectError wrapping the client error',
    () =>
      new ConnectError(
        'calm',
        Code.ResourceExhausted,
        undefined,
        undefined,
        new GrpcExcessiveLoadError(),
      ),
    false,
    true,
    undefined,
  ],
  [
    "connect-node's text with response metadata (a server sent it)",
    () =>
      new ConnectError(CALM_CONNECT, Code.ResourceExhausted, {
        'content-type': 'application/grpc',
      }),
    false,
    false,
    'failure',
  ],
  ['the text without the stream-error code', () => new Error(CALM_NODE), false, false, 'failure'],
  [
    'another stream error',
    () => Object.assign(new Error('NGHTTP2_CANCEL'), { code: 'ERR_HTTP2_STREAM_ERROR' }),
    false,
    false,
    'failure',
  ],
  // callOutcome consults the matcher only for errors that are not a server answer.
  ['a wire error copying the text', () => calmNode(), true, true, 'failure'],
  [
    "a wire ResourceExhausted copying connect-node's text",
    () => new ConnectError(CALM_CONNECT, Code.ResourceExhausted),
    true,
    true,
    'success',
  ],
] as const) {
  it(`classifies an ENHANCE_YOUR_CALM shape: ${label} → ${String(expected)}`, () => {
    const error = build();
    expect(isExcessiveLoadReset(error)).toBe(matches);
    expect(callOutcome(error, undefined, () => wire)).toBe(expected);
    expect(isRefusedStream(error)).toBe(false);
  });
}

// The README's rule for a JSON object body on a non-200 unary answer (default `connect`
// protocol), as data: connect reads it as a server answer, its code from the body's `code`
// field or else from the HTTP status, and only Unavailable, Unimplemented,
// DeadlineExceeded and Canceled fail.
for (const [status, body, expected] of [
  [400, {}, 'success'],
  [401, {}, 'success'],
  [403, {}, 'success'],
  [408, {}, 'success'],
  [409, {}, 'success'],
  [500, {}, 'success'],
  [501, {}, 'success'],
  [404, {}, 'failure'],
  [429, {}, 'failure'],
  [502, {}, 'failure'],
  [503, {}, 'failure'],
  [504, {}, 'failure'],
  [500, { code: 'unavailable' }, 'failure'],
  [503, { code: 'not_found' }, 'success'],
  [500, { code: 'canceled' }, 'failure'],
] as const) {
  it(`reads a JSON object on HTTP ${status} ${JSON.stringify(body)} as a server answer → ${expected}`, async () => {
    const runtime = await loadConnectModule();
    const fallback = new ConnectError(`HTTP ${status}`, codeFromHttpStatus(status));
    const error = errorFromJson(body, undefined, fallback);
    expect(error.isWireError).toBe(true);
    expect(callOutcome(error, undefined, runtime.isWireError)).toBe(expected);
  });
}

const decodedStatuses = [
  ['00', Code.Internal, true],
  ['013', Code.Internal, false],
  ['13x', Code.Internal, false],
  ['13.1', Code.Internal, false],
  ['16', Code.Unauthenticated, false],
  ['17', Code.Internal, true],
  ['-1', Code.Internal, true],
  [' 1', Code.Canceled, false],
  ['1 ', Code.Canceled, false],
  ['', Code.Internal, true],
  ['99', Code.Internal, true],
  ['nope', Code.Internal, true],
  ['13', Code.Internal, false],
  ['+13', Code.Internal, false],
] as const;

it.each(decodedStatuses)(
  'agrees with real Connect decoding grpc-status %j',
  async (status, code, invalid) => {
    const runtime = await loadConnectModule();
    const metadata = new Headers({ 'grpc-status': status, 'grpc-message': 'same message' });
    const error = findTrailerError(metadata);
    expect(error?.code).toBe(code);
    if (error === undefined) throw new Error('Expected a decoded status error');
    expect(runtime.isWireError(error)).toBe(true);
    const rejectedByDecoder =
      error.rawMessage === `invalid grpc-status: ${metadata.get('grpc-status')}`;
    expect(rejectedByDecoder).toBe(invalid);
    const decodedOutcome = rejectedByDecoder
      ? 'failure'
      : rows.find(([value]) => value === error.code)![1];
    expect(callOutcome(error, undefined, runtime.isWireError)).toBe(decodedOutcome);
  },
);

it('decodes exact grpc-status zero as success without an error', () => {
  expect(findTrailerError(new Headers({ 'grpc-status': '0' }))).toBeUndefined();
});

it('prefers real status details over a garbage grpc-status header', async () => {
  const runtime = await loadConnectModule();
  const application = new ConnectError('application answer', Code.Internal);
  application.details.push({ type: 'example.Detail', value: new Uint8Array([8, 1]) });
  const metadata = setTrailerStatus(new Headers(), application);
  expect(metadata.has('grpc-status-details-bin')).toBe(true);
  metadata.set('grpc-status', 'garbage');
  const decoded = findTrailerError(metadata);
  expect(decoded).toBeInstanceOf(ConnectError);
  expect(decoded?.code).toBe(Code.Internal);
  expect(decoded?.rawMessage).toBe(application.rawMessage);
  expect(runtime.isWireError(decoded)).toBe(true);
  expect(callOutcome(decoded, undefined, runtime.isWireError)).toBe('success');
});

/** Runs Connect's trailer validation, which merges response headers into the error metadata. */
function trailerError(trailer: Headers, header: Headers): unknown {
  try {
    validateTrailer(trailer, header);
  } catch (error) {
    return error;
  }
  throw new Error('Expected validateTrailer to throw');
}

it('fails an undecodable trailer status even when the headers carry status details', async () => {
  const runtime = await loadConnectModule();
  const answer = new ConnectError('header answer', Code.Internal);
  answer.details.push({ type: 'example.Detail', value: new Uint8Array([8, 1]) });
  const header = setTrailerStatus(new Headers(), answer);
  expect(header.has('grpc-status-details-bin')).toBe(true);
  const error = trailerError(new Headers({ 'grpc-status': '99' }), header);
  expect(error).toBeInstanceOf(ConnectError);
  expect((error as ConnectError).rawMessage).toBe('invalid grpc-status: 99');
  expect((error as ConnectError).metadata.has('grpc-status-details-bin')).toBe(true);
  expect(callOutcome(error, undefined, runtime.isWireError)).toBe('failure');
});

it('keeps trailer status details without detail entries as an application answer', async () => {
  const runtime = await loadConnectModule();
  // A google.rpc.Status of code 13 and message "answer" with no details: field 1 = 13, field 2 = "answer".
  const status = btoa(String.fromCharCode(0x08, 13, 0x12, 6) + 'answer');
  const trailer = new Headers({ 'grpc-status-details-bin': status, 'grpc-status': 'garbage' });
  const error = trailerError(trailer, new Headers({ 'grpc-status': '99' }));
  expect((error as ConnectError).code).toBe(Code.Internal);
  expect((error as ConnectError).details).toEqual([]);
  expect(callOutcome(error, undefined, runtime.isWireError)).toBe('success');
});

it('keeps a valid status whose message imitates the invalid-status text as an answer', async () => {
  const runtime = await loadConnectModule();
  const error = trailerError(
    new Headers({ 'grpc-status': '13', 'grpc-message': 'invalid grpc-status: 13' }),
    new Headers(),
  );
  expect((error as ConnectError).code).toBe(Code.Internal);
  expect(callOutcome(error, undefined, runtime.isWireError)).toBe('success');
});

it('keeps decoded status details whose message imitates the invalid-status text as an answer', async () => {
  const runtime = await loadConnectModule();
  const answer = new ConnectError('invalid grpc-status: 99', Code.Internal);
  answer.details.push({ type: 'example.Detail', value: new Uint8Array([8, 1]) });
  const error = trailerError(setTrailerStatus(new Headers(), answer), new Headers());
  expect((error as ConnectError).rawMessage).toBe('invalid grpc-status: 99');
  expect((error as ConnectError).details).toHaveLength(1);
  expect(callOutcome(error, undefined, runtime.isWireError)).toBe('success');
});

it('keeps a peer relaying a downstream invalid-status error over gRPC as an answer', async () => {
  const runtime = await loadConnectModule();
  const downstream = trailerError(new Headers({ 'grpc-status': '99' }), new Headers());
  const relayed = setTrailerStatus(new Headers(), ConnectError.from(downstream));
  expect(relayed.get('grpc-status')).toBe('13');
  const error = trailerError(relayed, new Headers());
  expect((error as ConnectError).rawMessage).toBe('invalid grpc-status: 99');
  expect(callOutcome(error, undefined, runtime.isWireError)).toBe('success');
});

it('keeps a peer relaying a downstream invalid-status error over Connect as an answer', async () => {
  const runtime = await loadConnectModule();
  const downstream = ConnectError.from(
    trailerError(new Headers({ 'grpc-status': '99' }), new Headers()),
  );
  const fallback = new ConnectError('HTTP 500', codeFromHttpStatus(500));
  const error = errorFromJson(errorToJson(downstream, undefined), undefined, fallback);
  error.isWireError = true;
  expect(error.rawMessage).toBe('invalid grpc-status: 99');
  expect(callOutcome(error, undefined, runtime.isWireError)).toBe('success');
});

it('retains the HTTP fallback for unknown real Connect JSON error codes', () => {
  // The real JSON decoder erases an unknown code string and retains only the HTTP fallback.
  // With Internal as fallback this is indistinguishable from a valid wire Internal.
  const fallback = () => new ConnectError('HTTP 400', codeFromHttpStatus(400));
  const unknown = errorFromJson({ code: 'not_a_code', message: 'same' }, undefined, fallback());
  const valid = errorFromJson({ code: 'internal', message: 'same' }, undefined, fallback());
  expect({
    code: unknown.code,
    metadata: [...unknown.metadata],
    wire: unknown.isWireError,
    raw: unknown.rawMessage,
  }).toEqual({
    code: valid.code,
    metadata: [...valid.metadata],
    wire: valid.isWireError,
    raw: valid.rawMessage,
  });
});

const system = (syscall: string, code = 'ECONNREFUSED'): Error =>
  Object.assign(new Error(`${syscall} ${code}`), { syscall, code });

it.each([
  ['a refused connect', system('connect'), true],
  ['a connect that timed out', system('connect', 'ETIMEDOUT'), true],
  ['a failed lookup', system('getaddrinfo', 'ENOTFOUND'), true],
  ['one inside a Connect error', ConnectError.from(system('connect')), true],
  ['one as the cause', new Error('outer', { cause: system('connect') }), true],
  ['several refused addresses', new AggregateError([system('connect'), system('connect')]), true],
  [
    'several addresses, one lost later',
    new AggregateError([system('connect'), system('read')]),
    false,
  ],
  ['several addresses, one unknown', new AggregateError([system('connect'), null]), false],
  ['no address', new AggregateError([]), false],
  ['a connection lost while reading', system('read', 'ECONNRESET'), false],
  ['a connection lost while writing', system('write', 'EPIPE'), false],
  ['the code alone', Object.assign(new Error('x'), { code: 'ECONNREFUSED' }), false],
  ['a text', 'connect ECONNREFUSED', false],
  ['nothing', undefined, false],
])('reads %s as a connection that was never made: %#', (_name, error, expected) => {
  expect(isConnectFailure(error)).toBe(expected);
});

it('stops looking for a refused connection five causes deep', () => {
  const wrap = (depth: number): unknown =>
    depth === 0 ? system('connect') : new Error('outer', { cause: wrap(depth - 1) });
  expect([isConnectFailure(wrap(4)), isConnectFailure(wrap(5))]).toEqual([true, false]);
});
