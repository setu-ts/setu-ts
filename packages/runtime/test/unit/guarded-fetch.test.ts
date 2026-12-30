/**
 * The guarded fetch, driven through `createGuardedFetchWith` with a recording
 * fake request function and fake lookup (plan M151 §3.2–§3.5, §3.7): the real
 * guard logic and the real address policy against fakes at the two seams.
 * The real-socket behaviour lives in `guarded-fetch-real.test.ts`.
 *
 * @module
 */
import { describe, expect, it, vi } from 'vitest';
import { OutboundRequestRefusedError } from '@setu-ts/common';
import type { IDnsResolver } from '@setu-ts/common';
import {
  createGuardedFetchWith,
  defaultGuardedFetchDependencies,
  formDataLowerBound,
  guardBody,
  nodeDnsLookup,
  resolveGuardedFetchOptions,
} from '../../src/adapters/shared/guarded-fetch.ts';
import type {
  IGuardedFetchDependencies,
  IGuardedLookup,
  IGuardedRequest,
  IGuardedRequestFn,
  IGuardedResponse,
  IResolvedAddress,
} from '../../src/adapters/shared/guarded-fetch.ts';
import { addressRangeOf, isPublicAddress } from '../../src/adapters/shared/address-policy.ts';

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

/** One request the guard handed the fake transport. */
function recordedRequests(): { request: IGuardedRequestFn; seen: IGuardedRequest[] } {
  const seen: IGuardedRequest[] = [];
  return {
    seen,
    request: (request) => {
      seen.push(request);
      return Promise.resolve(textResponse());
    },
  };
}

/** A fake transport that answers with a fresh response per call. */
function requestAnswering(answer: () => IGuardedResponse): {
  request: IGuardedRequestFn;
  seen: IGuardedRequest[];
} {
  const seen: IGuardedRequest[] = [];
  return {
    seen,
    request: (request) => {
      seen.push(request);
      return Promise.resolve(answer());
    },
  };
}

/** A fake transport that never settles — for timeout and abort tests. */
function requestThatHangs(): IGuardedRequestFn {
  return () => new Promise<IGuardedResponse>(() => {});
}

/** Builds a complete response head with a one-chunk body. */
function textResponse(status = 200, body = 'ok', headers?: [string, string][]): IGuardedResponse {
  const bytes = new TextEncoder().encode(body);
  const head: [string, string][] = headers ?? [];
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (body.length > 0) {
        controller.enqueue(bytes);
      }
      controller.close();
    },
  });
  return { status, statusText: 'From the fake', headers: new Headers(head), body: stream };
}

/** A body that delivers the given chunks and then ends. */
function chunkedBody(chunks: readonly Uint8Array[]): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(chunks[index]!);
        index += 1;
        return;
      }
      controller.close();
    },
  });
}

/** A body that never delivers a byte — the read hangs until an abort. */
function stalledBody(): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start() {
      // Nothing enqueued, nothing closed: the read waits for an abort.
    },
  });
}

/** A body that counts every pull, for proving a body was never read. Pulls only on demand: the queue starts empty and stays unbuffered. */
function countingBody(chunks: readonly Uint8Array[]): {
  body: ReadableStream<Uint8Array>;
  pulls: () => number;
} {
  let pulls = 0;
  let index = 0;
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        pulls += 1;
        if (index < chunks.length) {
          controller.enqueue(chunks[index]!);
          index += 1;
          return;
        }
        controller.close();
      },
    },
    { highWaterMark: 0 },
  );
  return { body, pulls: () => pulls };
}

/**
 * A body that never delivers a byte and REFUSES cancellation — every cleanup
 * that drops it must swallow the rejection.
 */
function stalledBodyWithRefusingCancel(): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start() {
      // Nothing enqueued, nothing closed: the read waits for an abort.
    },
    cancel: () => Promise.reject(new Error('cancel refused')),
  });
}

/** A body that overflows the cap and REFUSES cancellation. */
function overflowingBodyWithRefusingCancel(): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (index < 2) {
          controller.enqueue(new Uint8Array(6));
          index += 1;
          return;
        }
        controller.close();
      },
      cancel: () => Promise.reject(new Error('cancel refused')),
    },
    { highWaterMark: 0 },
  );
}

/** A body whose first chunk arrives after `delayMs`, counting cancellation. */
function delayedBody(
  bytes: Uint8Array,
  delayMs: number,
): {
  readonly body: ReadableStream<Uint8Array>;
  readonly wasCancelled: () => boolean;
} {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      if (cancelled) {
        return;
      }
      controller.enqueue(bytes);
      controller.close();
    },
    cancel: () => {
      cancelled = true;
      return Promise.reject(new Error('cancel refused'));
    },
  });
  return { body, wasCancelled: () => cancelled };
}

/** A fake lookup answering the given records in both forms. */
function lookupAnswering(addresses: readonly IResolvedAddress[]): IGuardedLookup {
  return (_hostname, options, callback) => {
    if (options.all === true) {
      callback(null, [...addresses]);
      return;
    }
    const first = addresses[0];
    callback(
      null,
      first === undefined ? '' : first.address,
      first === undefined ? 4 : first.family,
    );
  };
}

/** The dependencies under test: real policy, fakes at the two seams. */
function depsWith(overrides: {
  request?: IGuardedRequestFn;
  lookup?: IGuardedLookup;
}): IGuardedFetchDependencies {
  return {
    request: overrides.request ?? requestThatHangs(),
    lookup: overrides.lookup ?? lookupAnswering([{ address: '8.8.8.8', family: 4 }]),
    isPublicAddress,
    addressRangeOf,
  };
}

/** Waits for one lookup callback, whatever it settles with. */
function lookupOnce(
  lookup: IGuardedLookup,
  hostname: string,
  options: { readonly all?: boolean | undefined; readonly family?: number | undefined },
): Promise<{
  error: Error | null;
  address: string | IResolvedAddress[];
  family?: number | undefined;
}> {
  return new Promise((resolve) => {
    lookup(hostname, options, (error, address, family) => {
      resolve({ error, address, family });
    });
  });
}

/** Asserts a rejection is the refusal error with the given reason. */
async function expectRefused(
  promise: Promise<Response>,
  reason: string,
  check?: (error: OutboundRequestRefusedError) => void,
): Promise<OutboundRequestRefusedError> {
  let refused: unknown;
  try {
    await promise;
    refused = undefined;
  } catch (error) {
    refused = error;
  }
  expect(refused).toBeInstanceOf(OutboundRequestRefusedError);
  const refusal = refused as OutboundRequestRefusedError;
  expect(refusal.reason).toBe(reason);
  check?.(refusal);
  return refusal;
}

// ---------------------------------------------------------------------------
// Protocol
// ---------------------------------------------------------------------------

describe('guarded fetch | protocol', () => {
  it.each(['ftp://example.com/file', 'file:///etc/passwd', 'data:text/plain,hi'])(
    'refuses %s with reason protocol and never calls the request function',
    async (url) => {
      const fake = recordedRequests();
      const deps = depsWith({ request: fake.request });
      await expectRefused(createGuardedFetchWith(deps)(url), 'protocol');
      expect(fake.seen).toHaveLength(0);
    },
  );
});

// ---------------------------------------------------------------------------
// IP literals
// ---------------------------------------------------------------------------

describe('guarded fetch | literal refusals', () => {
  it.each([
    ['http://127.1/secret?token=x', '127.0.0.1'],
    ['http://0177.0.0.1/secret?token=x', '127.0.0.1'],
    ['http://0x7f.1/secret?token=x', '127.0.0.1'],
    ['http://2130706433/secret?token=x', '127.0.0.1'],
    ['http://[::1]/secret?token=x', '::1'],
    ['http://[::ffff:127.0.0.1]/secret?token=x', '::ffff:7f00:1'],
    ['http://[::7f00:1]/secret?token=x', '::7f00:1'],
    ['http://[64:ff9b::7f00:1]/secret?token=x', '64:ff9b::7f00:1'],
    ['http://169.254.169.254/secret?token=x', '169.254.169.254'],
  ])('refuses %s before the request function, naming %s', async (url, address) => {
    const fake = recordedRequests();
    const deps = depsWith({ request: fake.request });
    const refusal = await expectRefused(createGuardedFetchWith(deps)(url), 'address', (error) => {
      expect(error.address).toBe(address);
      expect(error.origin).toBe(new URL(url).origin);
      expect(error.message).toContain(address);
    });
    // The refusal carries the origin only: no path, no query, which may hold
    // tokens a user pasted.
    expect(refusal.message).not.toContain('/secret');
    expect(refusal.message).not.toContain('token=x');
    expect(fake.seen).toHaveLength(0);
  });

  it('refuses an unparseable URL like fetch does', async () => {
    const deps = depsWith({});
    await expect(createGuardedFetchWith(deps)('nope')).rejects.toThrow(TypeError);
  });
});

// ---------------------------------------------------------------------------
// Lookup refusals
// ---------------------------------------------------------------------------

describe('guarded fetch | lookup refusals', () => {
  it('answers the all form with the refusal error for an internal answer', async () => {
    const deps = depsWith({ lookup: lookupAnswering([{ address: '10.0.0.1', family: 4 }]) });
    const seen: IGuardedRequest[] = [];
    const guard = createGuardedFetchWith(
      {
        ...deps,
        request: (request) => {
          seen.push(request);
          return new Promise<IGuardedResponse>(() => {});
        },
      },
      { timeoutMs: 50 },
    )('http://internal.example/status');
    await guard.catch(() => undefined);
    const lookup = seen[0]!.lookup;
    const answer = await lookupOnce(lookup, 'internal.example', { all: true });
    expect(answer.error).toBeInstanceOf(OutboundRequestRefusedError);
    expect((answer.error as OutboundRequestRefusedError).reason).toBe('address');
    expect((answer.error as OutboundRequestRefusedError).address).toBe('10.0.0.1');
    expect(answer.address).toEqual([]);
  });

  it('refuses through the single callback form too', async () => {
    const deps = depsWith({ lookup: lookupAnswering([{ address: '10.0.0.1', family: 4 }]) });
    const seen: IGuardedRequest[] = [];
    const guard = createGuardedFetchWith(
      {
        ...deps,
        request: (request) => {
          seen.push(request);
          return new Promise<IGuardedResponse>(() => {});
        },
      },
      { timeoutMs: 50 },
    )('http://internal.example/status');
    await guard.catch(() => undefined);
    const answer = await lookupOnce(seen[0]!.lookup, 'internal.example', {});
    expect(answer.error).toBeInstanceOf(OutboundRequestRefusedError);
    expect((answer.error as OutboundRequestRefusedError).address).toBe('10.0.0.1');
  });

  it('refuses a mixed answer naming the first refused address (plan §3.4)', async () => {
    const deps = depsWith({
      lookup: lookupAnswering([
        { address: '8.8.8.8', family: 4 },
        { address: '10.0.0.1', family: 4 },
      ]),
    });
    const seen: IGuardedRequest[] = [];
    const guard = createGuardedFetchWith(
      {
        ...deps,
        request: (request) => {
          seen.push(request);
          return new Promise<IGuardedResponse>(() => {});
        },
      },
      { timeoutMs: 50 },
    )('http://mixed.example/');
    await guard.catch(() => undefined);
    const answer = await lookupOnce(seen[0]!.lookup, 'mixed.example', { all: true });
    expect((answer.error as OutboundRequestRefusedError).address).toBe('10.0.0.1');
    expect((answer.error as OutboundRequestRefusedError).message).toContain('10.0.0.1');
  });

  it('answers an all-public lookup in the form asked for', async () => {
    const deps = depsWith({
      lookup: lookupAnswering([
        { address: '8.8.8.8', family: 4 },
        { address: '2606:4700::1111', family: 6 },
      ]),
    });
    const seen: IGuardedRequest[] = [];
    const guard = createGuardedFetchWith(
      {
        ...deps,
        request: (request) => {
          seen.push(request);
          return new Promise<IGuardedResponse>(() => {});
        },
      },
      { timeoutMs: 50 },
    )('http://public.example/');
    await guard.catch(() => undefined);
    const all = await lookupOnce(seen[0]!.lookup, 'public.example', { all: true });
    expect(all.error).toBeNull();
    expect(all.address).toEqual([
      { address: '8.8.8.8', family: 4 },
      { address: '2606:4700::1111', family: 6 },
    ]);
    const single = await lookupOnce(seen[0]!.lookup, 'public.example', { family: 6 });
    expect(single.error).toBeNull();
    expect(single.address).toBe('2606:4700::1111');
    expect(single.family).toBe(6);
  });

  it('picks the first address when no requested family is present', async () => {
    const deps = depsWith({ lookup: lookupAnswering([{ address: '2606:4700::1111', family: 6 }]) });
    const seen: IGuardedRequest[] = [];
    const guard = createGuardedFetchWith(
      {
        ...deps,
        request: (request) => {
          seen.push(request);
          return new Promise<IGuardedResponse>(() => {});
        },
      },
      { timeoutMs: 50 },
    )('http://only6.example/');
    await guard.catch(() => undefined);
    const single = await lookupOnce(seen[0]!.lookup, 'only6.example', { family: 4 });
    expect(single.error).toBeNull();
    expect(single.address).toBe('2606:4700::1111');
    expect(single.family).toBe(6);
  });

  it('reports an empty answer as ENOTFOUND', async () => {
    const deps = depsWith({ lookup: lookupAnswering([]) });
    const seen: IGuardedRequest[] = [];
    const guard = createGuardedFetchWith(
      {
        ...deps,
        request: (request) => {
          seen.push(request);
          return new Promise<IGuardedResponse>(() => {});
        },
      },
      { timeoutMs: 50 },
    )('http://empty.example/');
    await guard.catch(() => undefined);
    const answer = await lookupOnce(seen[0]!.lookup, 'empty.example', { all: true });
    expect(answer.error).toBeInstanceOf(Error);
    expect((answer.error as { code?: string }).code).toBe('ENOTFOUND');
    expect(answer.address).toEqual([]);
  });

  it('reads a non-array answer in the all form as no addresses', async () => {
    const bare: IGuardedLookup = (_hostname, _options, callback) => {
      callback(null, '8.8.8.8');
    };
    const seen: IGuardedRequest[] = [];
    const guard = createGuardedFetchWith(
      {
        ...depsWith({}),
        request: (request) => {
          seen.push(request);
          return new Promise<IGuardedResponse>(() => {});
        },
        lookup: bare,
      },
      { timeoutMs: 50 },
    )('http://bare.example/');
    await guard.catch(() => undefined);
    const answer = await lookupOnce(seen[0]!.lookup, 'bare.example', { all: true });
    expect(answer.error).toBeInstanceOf(Error);
    expect((answer.error as { code?: string }).code).toBe('ENOTFOUND');
  });

  it('propagates a lookup failure, naming whatever was thrown', async () => {
    const failing: IGuardedLookup = (_hostname, _options, callback) => {
      callback(new Error('resolver down'), []);
    };
    const deps = depsWith({ lookup: failing });
    const seen: IGuardedRequest[] = [];
    const guard = createGuardedFetchWith(
      {
        ...deps,
        request: (request) => {
          seen.push(request);
          return new Promise<IGuardedResponse>(() => {});
        },
      },
      { timeoutMs: 50 },
    )('http://down.example/');
    await guard.catch(() => undefined);
    const answer = await lookupOnce(seen[0]!.lookup, 'down.example', { all: true });
    expect(answer.error).toBeInstanceOf(Error);
    expect((answer.error as Error).message).toBe('resolver down');
  });
});

// ---------------------------------------------------------------------------
// Resolver option
// ---------------------------------------------------------------------------

describe('guarded fetch | resolver option', () => {
  it('validates what the injected resolver answers, and skips the raw lookup', async () => {
    const resolvedHosts: string[] = [];
    const resolver: IDnsResolver = {
      resolveHost: (hostname: string) => {
        resolvedHosts.push(hostname);
        return Promise.resolve(['10.0.0.1']);
      },
      resolveSrv: () => Promise.resolve([]),
    };
    const rawLookups: string[] = [];
    const rawLookup: IGuardedLookup = (hostname, _options, callback) => {
      rawLookups.push(hostname);
      callback(null, [{ address: '8.8.8.8', family: 4 }]);
    };
    const seen: IGuardedRequest[] = [];
    const guard = createGuardedFetchWith(
      {
        ...depsWith({}),
        request: (request) => {
          seen.push(request);
          return new Promise<IGuardedResponse>(() => {});
        },
        lookup: rawLookup,
      },
      { resolver, timeoutMs: 50 },
    )('http://pinned.example/');
    await guard.catch(() => undefined);
    const answer = await lookupOnce(seen[0]!.lookup, 'pinned.example', { all: true });
    expect(resolvedHosts).toEqual(['pinned.example']);
    expect(rawLookups).toEqual([]);
    expect((answer.error as OutboundRequestRefusedError).address).toBe('10.0.0.1');
  });

  it.each<[string, () => unknown]>([
    ['nothing', () => Promise.resolve(undefined)],
    ['a single string', () => Promise.resolve('8.8.8.8')],
    ['a list holding something else', () => Promise.resolve([undefined])],
    ['nothing, without a promise', () => undefined],
    [
      'a synchronous throw',
      () => {
        throw new Error("the 'resolver' must answer: thrown");
      },
    ],
  ])('fails only the request when the resolver answers with %s', async (_title, resolveHost) => {
    const seen: IGuardedRequest[] = [];
    const guard = createGuardedFetchWith(
      {
        ...depsWith({}),
        request: (request) => {
          seen.push(request);
          return new Promise<IGuardedResponse>(() => {});
        },
      },
      {
        resolver: { resolveHost, resolveSrv: () => Promise.resolve([]) } as unknown as IDnsResolver,
        timeoutMs: 50,
      },
    )('http://pinned.example/');
    await guard.catch(() => undefined);
    const answer = await lookupOnce(seen[0]!.lookup, 'pinned.example', { all: true });
    expect((answer.error as Error).message).toContain("the 'resolver' must answer");
  });

  it('validates the raw node:dns-shaped lookup when no resolver is given', async () => {
    const rawLookups: { hostname: string; all: boolean | undefined }[] = [];
    const rawLookup: IGuardedLookup = (hostname, options, callback) => {
      rawLookups.push({ hostname, all: options.all });
      callback(null, [{ address: '10.0.0.1', family: 4 }]);
    };
    const seen: IGuardedRequest[] = [];
    const guard = createGuardedFetchWith(
      {
        ...depsWith({}),
        request: (request) => {
          seen.push(request);
          return new Promise<IGuardedResponse>(() => {});
        },
        lookup: rawLookup,
      },
      { timeoutMs: 50 },
    )('http://by-dns.example/');
    await guard.catch(() => undefined);
    await lookupOnce(seen[0]!.lookup, 'by-dns.example', { all: true });
    expect(rawLookups).toEqual([{ hostname: 'by-dns.example', all: true }]);
  });
});

// ---------------------------------------------------------------------------
// Trusted origins
// ---------------------------------------------------------------------------

describe('guarded fetch | trusted origins', () => {
  it('reaches a trusted loopback origin without classification', async () => {
    const fake = requestAnswering(() => textResponse(200, 'from the inside'));
    const guard = createGuardedFetchWith(depsWith({ request: fake.request }), {
      trustedOrigins: ['http://127.0.0.1:8080'],
    });
    const response = await guard('http://127.0.0.1:8080/status');
    expect(await response.text()).toBe('from the inside');
    expect(fake.seen).toHaveLength(1);
  });

  it('does NOT trust a different port of the same host', async () => {
    const fake = recordedRequests();
    const guard = createGuardedFetchWith(depsWith({ request: fake.request }), {
      trustedOrigins: ['http://127.0.0.1:8080'],
    });
    await expectRefused(guard('http://127.0.0.1:9999/status'), 'address');
    expect(fake.seen).toHaveLength(0);
  });

  it('still refuses a redirect from a trusted origin', async () => {
    const fake = requestAnswering(() =>
      textResponse(302, '', [['location', 'http://example.com/']]),
    );
    const guard = createGuardedFetchWith(depsWith({ request: fake.request }), {
      trustedOrigins: ['http://8.8.8.8'],
    });
    await expectRefused(guard('http://8.8.8.8/moved'), 'redirect', (error) => {
      expect(error.status).toBe(302);
    });
  });

  it('still refuses an oversized body from a trusted origin', async () => {
    const fake = requestAnswering(() => textResponse(200, 'x', [['content-length', '2097152']]));
    const guard = createGuardedFetchWith(depsWith({ request: fake.request }), {
      trustedOrigins: ['http://8.8.8.8'],
    });
    await expectRefused(guard('http://8.8.8.8/large'), 'response-too-large', (error) => {
      // A refusal on the declared length carries the status the server sent.
      expect(error.status).toBe(200);
    });
  });

  it.each([['http://x/path'], ['nope']])(
    'refuses to create with trustedOrigins entry %s',
    (entry) => {
      expect(() => createGuardedFetchWith(depsWith({}), { trustedOrigins: [entry] })).toThrow(
        RangeError,
      );
    },
  );
});

// ---------------------------------------------------------------------------
// Redirects
// ---------------------------------------------------------------------------

describe('guarded fetch | redirects', () => {
  it.each([301, 302, 303, 307, 308])('refuses a %i instead of following it', async (status) => {
    const fake = requestAnswering(() =>
      textResponse(status, 'moved', [['location', 'http://example.com/']]),
    );
    const guard = createGuardedFetchWith(depsWith({ request: fake.request }));
    await expectRefused(guard('http://8.8.8.8/moved'), 'redirect', (error) => {
      expect(error.status).toBe(status);
    });
  });

  it('destroys the unread body of a redirect even when cancelling it fails', async () => {
    const fake = requestAnswering(() => ({
      status: 301,
      statusText: 'moved',
      headers: new Headers([['location', 'http://example.com/']]),
      body: stalledBodyWithRefusingCancel(),
    }));
    const guard = createGuardedFetchWith(depsWith({ request: fake.request }));
    await expectRefused(guard('http://8.8.8.8/moved'), 'redirect', (error) => {
      expect(error.status).toBe(301);
    });
  });

  it('ignores init.redirect: follow', async () => {
    const fake = requestAnswering(() =>
      textResponse(302, 'moved', [['location', 'http://example.com/']]),
    );
    const guard = createGuardedFetchWith(depsWith({ request: fake.request }));
    await expectRefused(guard('http://8.8.8.8/moved', { redirect: 'follow' }), 'redirect');
  });

  it.each([300, 304])('returns a %i as a response, unrefused', async (status) => {
    const fake = requestAnswering(() => textResponse(status, 'kept'));
    const guard = createGuardedFetchWith(depsWith({ request: fake.request }));
    const response = await guard('http://8.8.8.8/kept');
    expect(response.status).toBe(status);
  });
});

// ---------------------------------------------------------------------------
// Response size
// ---------------------------------------------------------------------------

describe('guarded fetch | response size', () => {
  it('refuses a declared Content-Length above the cap before reading', async () => {
    const { body, pulls } = countingBody([new Uint8Array(4)]);
    const fake = requestAnswering(() => ({
      status: 200,
      statusText: 'ok',
      headers: new Headers([['content-length', '2097152']]),
      body,
    }));
    const guard = createGuardedFetchWith(depsWith({ request: fake.request }));
    await expectRefused(guard('http://8.8.8.8/large'), 'response-too-large');
    expect(pulls()).toBe(0);
  });

  it('errors the body stream once a streamed body passes the cap', async () => {
    const chunks = [new Uint8Array(6), new Uint8Array(6)];
    const fake = requestAnswering(() => ({
      status: 200,
      statusText: 'ok',
      headers: new Headers(),
      body: chunkedBody(chunks),
    }));
    const guard = createGuardedFetchWith(depsWith({ request: fake.request }), {
      maxResponseBytes: 8,
    });
    const response = await guard('http://8.8.8.8/streamed');
    let error: unknown;
    try {
      await response.arrayBuffer();
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(OutboundRequestRefusedError);
    expect((error as OutboundRequestRefusedError).reason).toBe('response-too-large');
    // The status the server answered with, as the declared length carries it.
    expect((error as OutboundRequestRefusedError).status).toBe(response.status);
  });

  it('errors the body with the refusal even when cancelling the source fails', async () => {
    const fake = requestAnswering(() => ({
      status: 200,
      statusText: 'ok',
      headers: new Headers(),
      body: overflowingBodyWithRefusingCancel(),
    }));
    const guard = createGuardedFetchWith(depsWith({ request: fake.request }), {
      maxResponseBytes: 8,
    });
    const response = await guard('http://8.8.8.8/streamed');
    let error: unknown;
    try {
      await response.arrayBuffer();
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(OutboundRequestRefusedError);
    expect((error as OutboundRequestRefusedError).reason).toBe('response-too-large');
  });

  it('delivers a body exactly at the cap whole', async () => {
    const chunks = [new Uint8Array(4), new Uint8Array(4)];
    const fake = requestAnswering(() => ({
      status: 200,
      statusText: 'ok',
      headers: new Headers(),
      body: chunkedBody(chunks),
    }));
    const guard = createGuardedFetchWith(depsWith({ request: fake.request }), {
      maxResponseBytes: 8,
    });
    const response = await guard('http://8.8.8.8/exact');
    const bytes = await response.arrayBuffer();
    expect(bytes.byteLength).toBe(8);
  });

  it('treats a non-numeric Content-Length as undeclared and applies the streaming cap', async () => {
    const fake = requestAnswering(() => ({
      status: 200,
      statusText: 'ok',
      headers: new Headers([['content-length', 'garbage']]),
      body: chunkedBody([new TextEncoder().encode('still delivered')]),
    }));
    const guard = createGuardedFetchWith(depsWith({ request: fake.request }));
    const response = await guard('http://8.8.8.8/garbage-length');
    expect(await response.text()).toBe('still delivered');
  });
});

// ---------------------------------------------------------------------------
// Timeout and abort
// ---------------------------------------------------------------------------

describe('guarded fetch | timeout and abort', () => {
  it('rejects with a TimeoutError DOMException when the bound fires', async () => {
    const guard = createGuardedFetchWith(depsWith({}), { timeoutMs: 20 });
    await expect(guard('http://8.8.8.8/slow')).rejects.toMatchObject({ name: 'TimeoutError' });
  });

  it('covers the body read too: a stalled body times out', async () => {
    const fake = requestAnswering(() => ({
      status: 200,
      statusText: 'ok',
      headers: new Headers(),
      body: stalledBody(),
    }));
    const guard = createGuardedFetchWith(depsWith({ request: fake.request }), { timeoutMs: 20 });
    const response = await guard('http://8.8.8.8/slow-body');
    await expect(response.text()).rejects.toMatchObject({ name: 'TimeoutError' });
  });

  it('settles a stalled body whose cancellation refuses, with the timeout', async () => {
    const fake = requestAnswering(() => ({
      status: 200,
      statusText: 'ok',
      headers: new Headers(),
      body: stalledBodyWithRefusingCancel(),
    }));
    const guard = createGuardedFetchWith(depsWith({ request: fake.request }), { timeoutMs: 20 });
    const response = await guard('http://8.8.8.8/stuck');
    await expect(response.text()).rejects.toMatchObject({ name: 'TimeoutError' });
  });

  it('rejects with the caller abort reason while the head is outstanding', async () => {
    const controller = new AbortController();
    const seen: IGuardedRequest[] = [];
    const guard = createGuardedFetchWith({
      ...depsWith({}),
      request: (request) => {
        seen.push(request);
        return new Promise<IGuardedResponse>(() => {});
      },
    })('http://8.8.8.8/hang', { signal: controller.signal });
    const reason = new Error('stop waiting');
    controller.abort(reason);
    await expect(guard).rejects.toBe(reason);
    expect(seen).toHaveLength(1);
  });

  it('rejects with the caller abort reason even when the transport rejects its own abort error', async () => {
    // Faithful to node:http: an aborted request rejects with the runtime's own
    // AbortError. That rejection is a transport failure, and must NOT surface
    // as the fetch-shaped `TypeError` nor replace what the caller passed to
    // `abort()` — which may be any value at all.
    const controller = new AbortController();
    const transport: IGuardedRequestFn = (request) =>
      new Promise<IGuardedResponse>((_resolve, reject) => {
        request.signal.addEventListener('abort', () =>
          reject(Object.assign(new Error('The operation was aborted'), { code: 'ABORT_ERR' })),
        );
      });
    const guard = createGuardedFetchWith(depsWith({ request: transport }))('http://8.8.8.8/slow', {
      signal: controller.signal,
    });
    controller.abort('caller left');
    await expect(guard).rejects.toBe('caller left');
  });

  it('errors the body with the caller abort reason after the head arrived', async () => {
    const controller = new AbortController();
    const fake = requestAnswering(() => ({
      status: 200,
      statusText: 'ok',
      headers: new Headers(),
      body: stalledBody(),
    }));
    const guard = createGuardedFetchWith(depsWith({ request: fake.request }), {
      timeoutMs: 5_000,
    });
    const response = await guard('http://8.8.8.8/abandon', { signal: controller.signal });
    const reason = new Error('caller gave up');
    controller.abort(reason);
    await expect(response.text()).rejects.toBe(reason);
  });

  it('errors an unread body with the TimeoutError and cancels the source when the bound fires', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start() {
        // Nothing enqueued, nothing closed: nobody reads this body.
      },
      cancel: () => {
        cancelled = true;
      },
    });
    const fake = requestAnswering(() => ({
      status: 200,
      statusText: 'ok',
      headers: new Headers(),
      body,
    }));
    const guard = createGuardedFetchWith(depsWith({ request: fake.request }), { timeoutMs: 20 });
    const response = await guard('http://8.8.8.8/never-read');
    // The bound stops a body nobody read: the wrapper errors with the
    // timeout and the source stream is cancelled, destroying the socket.
    await expect(response.text()).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(cancelled).toBe(true);
  });

  it('ignores a caller abort that arrives after the response completed', async () => {
    const controller = new AbortController();
    const fake = requestAnswering(() => textResponse(200, 'done'));
    const guard = createGuardedFetchWith(depsWith({ request: fake.request }));
    const original = globalThis.clearTimeout;
    const cleared: unknown[] = [];
    globalThis.clearTimeout = ((handle: Parameters<typeof clearTimeout>[0]) => {
      cleared.push(handle);
      return original(handle);
    }) as typeof clearTimeout;
    try {
      const response = await guard('http://8.8.8.8/completed', { signal: controller.signal });
      expect(await response.text()).toBe('done');
      // The bound was released when the body ended (before the abort), so the
      // late abort finds nothing: it neither throws nor leaves a timer to
      // fire, and no unhandled rejection follows.
      expect(cleared.length).toBeGreaterThan(0);
      expect(() => controller.abort(new Error('too late'))).not.toThrow();
    } finally {
      globalThis.clearTimeout = original;
    }
    // A beat for any unhandled rejection the late abort could have caused.
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  it('cancels a body while a read is in flight, forwarding to the source', async () => {
    const { body, wasCancelled } = delayedBody(new TextEncoder().encode('slow chunk'), 100);
    const fake = requestAnswering(() => ({
      status: 200,
      statusText: 'ok',
      headers: new Headers(),
      body,
    }));
    const guard = createGuardedFetchWith(depsWith({ request: fake.request }));
    const response = await guard('http://8.8.8.8/slow-first-chunk');
    const reader = response.body!.getReader();
    const pending = reader.read();
    await reader.cancel('closed while reading');
    expect(await pending).toEqual({ done: true });
    expect(wasCancelled()).toBe(true);
  });

  it('rejects an already-aborted signal without calling the request function', async () => {
    const fake = recordedRequests();
    const controller = new AbortController();
    controller.abort();
    const guard = createGuardedFetchWith(depsWith({ request: fake.request }));
    await expect(guard('http://8.8.8.8/late', { signal: controller.signal })).rejects.toBe(
      controller.signal.reason,
    );
    expect(fake.seen).toHaveLength(0);
  });

  it('rejects an already-aborted Request input by its own signal, without calling the request function', async () => {
    const fake = recordedRequests();
    const controller = new AbortController();
    const reason = new Error('the request was aborted before it was made');
    controller.abort(reason);
    const input = new Request('http://8.8.8.8/late-request', { signal: controller.signal });
    const guard = createGuardedFetchWith(depsWith({ request: fake.request }));
    await expect(guard(input)).rejects.toBe(reason);
    expect(fake.seen).toHaveLength(0);
  });

  it('honours the Request input signal aborting mid-request', async () => {
    const controller = new AbortController();
    const seen: IGuardedRequest[] = [];
    const reason = new Error('the input signal fired');
    const guard = createGuardedFetchWith({
      ...depsWith({}),
      request: (request) => {
        seen.push(request);
        return new Promise<IGuardedResponse>(() => {});
      },
    });
    const input = new Request('http://8.8.8.8/hang', { signal: controller.signal });
    const pending = guard(input);
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(seen).toHaveLength(1);
  });

  it('prefers init.signal over the signal carried by the Request input', async () => {
    const inputController = new AbortController();
    inputController.abort(new Error('from the input'));
    const initController = new AbortController();
    const fake = recordedRequests();
    const guard = createGuardedFetchWith(depsWith({ request: fake.request }));
    const input = new Request('http://8.8.8.8/both', { signal: inputController.signal });
    const response = await guard(input, { signal: initController.signal });
    // The init signal is live, so the request proceeds despite the aborted input.
    expect(response.status).toBe(200);
    expect(fake.seen).toHaveLength(1);
  });

  it('rejects with the caller reason when the abort lands during body buffering', async () => {
    const controller = new AbortController();
    const fake = recordedRequests();
    const guard = createGuardedFetchWith(depsWith({ request: fake.request }));
    // The body closes 200 ms in; the abort fires at 50 ms, mid-buffering.
    const slowBody = new ReadableStream<Uint8Array>({
      start(controller2) {
        setTimeout(() => {
          controller2.enqueue(new TextEncoder().encode('late'));
          controller2.close();
        }, 200);
      },
    });
    const reason = new Error('aborted while the body was still being read');
    // `duplex` is required by undici for a stream body; the DOM types omit it.
    const init: RequestInit & { duplex: 'half' } = {
      method: 'POST',
      body: slowBody,
      duplex: 'half',
    };
    const input = new Request('http://8.8.8.8/slow-body', init);
    const pending = guard(input, { signal: controller.signal });
    setTimeout(() => controller.abort(reason), 50);
    await expect(pending).rejects.toBe(reason);
    // Nothing was sent: the request never reached the transport.
    expect(fake.seen).toHaveLength(0);
  });

  it('rejects a body that never ends at the time bound, cancelling it and sending nothing', async () => {
    let cancelled = false;
    const neverBody = new ReadableStream<Uint8Array>({
      start() {
        // Never enqueues, never closes.
      },
      cancel: () => {
        cancelled = true;
      },
    });
    const fake = recordedRequests();
    const guard = createGuardedFetchWith(depsWith({ request: fake.request }), { timeoutMs: 300 });
    // `duplex` is required by undici for a stream body; the DOM types omit it.
    const init: RequestInit & { duplex: 'half' } = {
      method: 'POST',
      body: neverBody,
      duplex: 'half',
    };
    // A string input: the guard's normalised Request keeps this exact stream,
    // so `cancel` reaches the caller's stream (a Request-from-Request would
    // derive a new body).
    const pending = guard('http://8.8.8.8/endless', init);
    await expect(pending).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(fake.seen).toHaveLength(0);
    expect(cancelled).toBe(true);
  });

  it('drops a refusing cancellation at the bound and still rejects with the timeout', async () => {
    const neverBody = new ReadableStream<Uint8Array>({
      start() {
        // Never enqueues, never closes.
      },
      cancel: () => Promise.reject(new Error('cancel refused')),
    });
    const fake = recordedRequests();
    const guard = createGuardedFetchWith(depsWith({ request: fake.request }), { timeoutMs: 300 });
    // `duplex` is required by undici for a stream body; the DOM types omit it.
    const init: RequestInit & { duplex: 'half' } = {
      method: 'POST',
      body: neverBody,
      duplex: 'half',
    };
    await expect(guard('http://8.8.8.8/endless-refusing', init)).rejects.toMatchObject({
      name: 'TimeoutError',
    });
    expect(fake.seen).toHaveLength(0);
  });

  it('rejects a never-ending body when the caller aborts, cancelling it and sending nothing', async () => {
    let cancelled = false;
    const neverBody = new ReadableStream<Uint8Array>({
      start() {
        // Never enqueues, never closes.
      },
      cancel: () => {
        cancelled = true;
      },
    });
    const fake = recordedRequests();
    const guard = createGuardedFetchWith(depsWith({ request: fake.request }));
    const controller = new AbortController();
    const reason = new Error('the caller gave up on the endless body');
    // `duplex` is required by undici for a stream body; the DOM types omit it.
    const init: RequestInit & { duplex: 'half' } = {
      method: 'POST',
      body: neverBody,
      duplex: 'half',
    };
    const pending = guard('http://8.8.8.8/endless-abort', { ...init, signal: controller.signal });
    setTimeout(() => controller.abort(reason), 100);
    await expect(pending).rejects.toBe(reason);
    expect(fake.seen).toHaveLength(0);
    expect(cancelled).toBe(true);
  });

  it('refuses a URL with credentials before any lookup or request, without echoing them', async () => {
    const user = 'canary-user';
    const password = 'canary-pass';
    const fake = recordedRequests();
    const lookups: string[] = [];
    const lookup: IGuardedLookup = (hostname, _options, callback) => {
      lookups.push(hostname);
      callback(null, [{ address: '8.8.8.8', family: 4 }]);
    };
    const guard = createGuardedFetchWith(depsWith({ request: fake.request, lookup }));
    let refused: unknown;
    try {
      await guard(`http://${user}:${password}@8.8.8.8:8080/secret?token=hunter2`);
    } catch (error) {
      refused = error;
    }
    expect(refused).toBeInstanceOf(OutboundRequestRefusedError);
    expect((refused as OutboundRequestRefusedError).reason).toBe('credentials');
    const refusal = refused as OutboundRequestRefusedError;
    const rendered = `${refusal.message} ${JSON.stringify(refusal)} ${Object.entries(refusal)
      .map(([key, value]) => `${key}=${String(value)}`)
      .join(' ')}`;
    expect(rendered).not.toContain(user);
    expect(rendered).not.toContain(password);
    expect(rendered).not.toContain('/secret');
    expect(rendered).not.toContain('hunter2');
    expect(refusal.message).toContain('http://8.8.8.8:8080');
    // Refused up front: no lookup ran, no request was sent.
    expect(lookups).toEqual([]);
    expect(fake.seen).toHaveLength(0);
  });

  it('refuses credentials in a trusted origin too', async () => {
    const fake = recordedRequests();
    const guard = createGuardedFetchWith(depsWith({ request: fake.request }), {
      trustedOrigins: ['http://8.8.8.8'],
    });
    await expect(guard('http://canary-user:canary-pass@8.8.8.8/secret')).rejects.toMatchObject({
      name: 'OutboundRequestRefusedError',
      reason: 'credentials',
    });
    expect(fake.seen).toHaveLength(0);
  });

  it('rejects an unparseable URL with fixed text and nothing of the input', async () => {
    const fake = recordedRequests();
    const guard = createGuardedFetchWith(depsWith({ request: fake.request }));
    let refused: unknown;
    try {
      // The port is out of range, so the WHATWG parser refuses the URL.
      await guard('http://u:pw@host:99999/p?q=s');
    } catch (error) {
      refused = error;
    }
    expect(refused).toBeInstanceOf(TypeError);
    const failure = refused as TypeError;
    expect(failure.message).toBe('Invalid URL');
    // The parser's error carries the input (undici also attaches it as
    // `input`): this rejection carries none of it — message, stack's first
    // line, or any enumerable field.
    const rendered = `${failure.message} ${failure.stack?.split('\n')[0] ?? ''} ${JSON.stringify(failure)}`;
    expect(rendered).not.toContain('u:pw');
    expect(rendered).not.toContain('99999');
    expect(rendered).not.toContain('/p?q=s');
    expect(Object.hasOwn(failure, 'input')).toBe(false);
    expect(fake.seen).toHaveLength(0);
  });

  it.each([
    ['a string body', 'x'.repeat(16), 16],
    ['an ArrayBuffer body', new TextEncoder().encode('x'.repeat(16)).buffer, 16],
    ['a URLSearchParams body', new URLSearchParams({ token: 'x'.repeat(10) }), 16],
  ])(
    'refuses %s above maxRequestBytes before anything is constructed',
    async (_name, body, length) => {
      expect(length).toBeGreaterThan(8);
      const fake = recordedRequests();
      const guard = createGuardedFetchWith(depsWith({ request: fake.request }), {
        maxRequestBytes: 8,
      });
      let refused: unknown;
      try {
        await guard('http://8.8.8.8/large', { method: 'POST', body: body as BodyInit });
      } catch (error) {
        refused = error;
      }
      expect(refused).toBeInstanceOf(OutboundRequestRefusedError);
      expect((refused as OutboundRequestRefusedError).reason).toBe('request-too-large');
      expect((refused as OutboundRequestRefusedError).message).toContain(
        'the request body exceeded the maximum request size',
      );
      expect(fake.seen).toHaveLength(0);
    },
  );

  it('refuses a FormData body over maxRequestBytes up front, before construction', async () => {
    const fake = recordedRequests();
    const guard = createGuardedFetchWith(depsWith({ request: fake.request }));
    const oversized = new FormData();
    oversized.set('file', new File([new Uint8Array(1_048_577).map((_, i) => i % 255)], 'big.bin'));
    let refused: unknown;
    try {
      await guard('http://8.8.8.8/form', { method: 'POST', body: oversized });
    } catch (error) {
      refused = error;
    }
    expect(refused).toBeInstanceOf(OutboundRequestRefusedError);
    expect((refused as OutboundRequestRefusedError).reason).toBe('request-too-large');
    expect(fake.seen).toHaveLength(0);
  });

  it('refuses a FormData whose parts fit but whose encoding exceeds the cap', async () => {
    const fake = recordedRequests();
    const guard = createGuardedFetchWith(depsWith({ request: fake.request }), {
      maxRequestBytes: 1024,
    });
    // The estimate counts each `"` in the filename as one byte, so it stays
    // under 1024; every encoder escapes it to three (`%22`), which pushes the
    // encoded body past the cap and the exact check after encoding refuses.
    const borderline = new FormData();
    borderline.set('file', new File([], '"'.repeat(400)));
    expect(formDataLowerBound(borderline)).toBeLessThan(1024);
    let refused: unknown;
    try {
      await guard('http://8.8.8.8/form', { method: 'POST', body: borderline });
    } catch (error) {
      refused = error;
    }
    expect(refused).toBeInstanceOf(OutboundRequestRefusedError);
    expect((refused as OutboundRequestRefusedError).reason).toBe('request-too-large');
    expect(fake.seen).toHaveLength(0);
  });

  it('counts filenames, content types and part framing before encoding', async () => {
    // Shapes whose old estimate (names, values and file sizes only) was far
    // below the encoded size. The new one is never above it.
    const forms: Record<string, () => FormData> = {
      empty: () => new FormData(),
      emptyStrings: () => {
        const form = new FormData();
        for (let i = 0; i < 1000; i += 1) form.append('', '');
        return form;
      },
      longFilenames: () => {
        const form = new FormData();
        for (let i = 0; i < 100; i += 1) form.append('f', new Blob([]), 'n'.repeat(1024));
        return form;
      },
      untypedBlob: () => {
        const form = new FormData();
        form.append('f', new Blob(['xyz']));
        return form;
      },
      typedUtf8: () => {
        const form = new FormData();
        form.append('名前', 'é'.repeat(10));
        form.append('ü', new Blob(['z'], { type: 'text/plain' }), 'ファイル.txt');
        return form;
      },
    };
    for (const [shape, make] of Object.entries(forms)) {
      const estimate = formDataLowerBound(make());
      const encoded = (await new Response(make()).blob()).size;
      expect(estimate, shape).toBeLessThanOrEqual(encoded);
      // Within the framing the encoders differ by, not a multiple of it.
      expect(encoded - estimate, shape).toBeLessThan(encoded / 2 + 64);
    }
  });

  it('refuses many small parts with long filenames before encoding them', async () => {
    const fake = recordedRequests();
    const guard = createGuardedFetchWith(depsWith({ request: fake.request }), {
      maxRequestBytes: 64 * 1024,
    });
    // 100 empty files with 1 KiB names: zero bytes of content, about 110 KiB
    // encoded. Refused from the estimate, so the form is never encoded.
    const form = new FormData();
    for (let i = 0; i < 100; i += 1) form.append('f', new Blob([]), 'n'.repeat(1024));
    const encode = vi.spyOn(Response.prototype, 'blob');
    try {
      await expect(
        guard('http://8.8.8.8/form', { method: 'POST', body: form }),
      ).rejects.toMatchObject({
        reason: 'request-too-large',
      });
      expect(encode).not.toHaveBeenCalled();
    } finally {
      encode.mockRestore();
    }
    expect(fake.seen).toHaveLength(0);
  });

  it('sends an under-cap FormData as one buffered multipart body', async () => {
    const fake = requestAnswering(() => textResponse(200, 'served'));
    const guard = createGuardedFetchWith(depsWith({ request: fake.request }));
    const form = new FormData();
    form.set('note', 'hello');
    // A caller-set content type loses to the generated one: a caller-supplied
    // boundary would not match the parts the platform encoded.
    const response = await guard('http://8.8.8.8/form', {
      method: 'POST',
      body: form,
      headers: { 'content-type': 'text/plain' },
    });
    expect(response.status).toBe(200);
    const recorded = fake.seen[0]!;
    expect(recorded.headers.get('content-type') ?? '').toMatch(/^multipart\/form-data; boundary=/);
    expect(recorded.body!.byteLength).toBeGreaterThan(0);
  });

  it('settles Request-input FormData refusals without crashing Node', async () => {
    const unhandled: unknown[] = [];
    const uncaught: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    const onUncaught = (error: unknown): void => {
      uncaught.push(error);
    };
    process.on('unhandledRejection', onUnhandled);
    process.on('uncaughtException', onUncaught);
    try {
      const fake = recordedRequests();
      const guard = createGuardedFetchWith(depsWith({ request: fake.request }), {
        maxRequestBytes: 1024,
      });
      // (i) An over-cap FormData through a Request input: undici derives the
      // body stream, and cancelling it would crash Node — the refusal
      // releases the lock instead.
      const oversized = new FormData();
      oversized.set('file', new File([new Uint8Array(2048).map((_, i) => i % 255)], 'big.bin'));
      const input = new Request('http://8.8.8.8/form', { method: 'POST', body: oversized });
      await expect(guard(input)).rejects.toMatchObject({ reason: 'request-too-large' });
      expect(fake.seen).toHaveLength(0);
      // (ii) A 1 ms time bound on a Request input built from a 64-mebibyte
      // FormData (the size the re-audit crashed with): buffering takes longer
      // than the bound, the bound fires mid-buffering, and the lock is
      // released.
      const big = new FormData();
      big.set('file', new File([new Uint8Array(64 * 1024 * 1024).map((_, i) => i % 255)], 'b.bin'));
      const bounded = createGuardedFetchWith(depsWith({ request: fake.request }), {
        maxRequestBytes: 256 * 1024 * 1024,
        timeoutMs: 1,
      });
      const boundedInput = new Request('http://8.8.8.8/form', {
        method: 'POST',
        body: big,
      });
      await expect(bounded(boundedInput)).rejects.toMatchObject({ name: 'TimeoutError' });
      // (iii) A 1 ms caller abort on the same shape, with its own FormData so
      // the scenarios share nothing.
      const abortForm = new FormData();
      abortForm.set(
        'file',
        new File([new Uint8Array(64 * 1024 * 1024).map((_, i) => i % 255)], 'c.bin'),
      );
      const abortController = new AbortController();
      const abortReason = new Error('one millisecond is all you get');
      // A request that never answers: if buffering wins the race against the
      // 1 ms abort, the abort still settles the call, so the outcome does not
      // depend on how fast this machine buffers 64 MiB.
      const aborted = createGuardedFetchWith(depsWith({ request: requestThatHangs() }), {
        maxRequestBytes: 256 * 1024 * 1024,
      });
      const abortedInput = new Request('http://8.8.8.8/form', {
        method: 'POST',
        body: abortForm,
      });
      const pending = aborted(abortedInput, { signal: abortController.signal });
      setTimeout(() => abortController.abort(abortReason), 1);
      await expect(pending).rejects.toBe(abortReason);
      // Every scenario settled with its own error: no unhandled rejection or
      // uncaught exception reached the process.
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(unhandled).toEqual([]);
      expect(uncaught).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      process.off('uncaughtException', onUncaught);
    }
  });

  it('refuses a stream body the moment its buffered count passes maxRequestBytes', async () => {
    let cancelled = false;
    // Five chunks of six bytes: without the counting refusal the whole 30-byte
    // body would be buffered and sent.
    let produced = 0;
    const twoChunks = new ReadableStream<Uint8Array>({
      pull(controller2) {
        if (produced < 5) {
          controller2.enqueue(new Uint8Array(6));
          produced += 1;
          return;
        }
        controller2.close();
      },
      cancel: () => {
        cancelled = true;
      },
    });
    const fake = recordedRequests();
    const guard = createGuardedFetchWith(depsWith({ request: fake.request }), {
      maxRequestBytes: 8,
    });
    // `duplex` is required by undici for a stream body; the DOM types omit it.
    const init: RequestInit & { duplex: 'half' } = {
      method: 'POST',
      body: twoChunks,
      duplex: 'half',
    };
    let refused: unknown;
    try {
      await guard('http://8.8.8.8/counted', init);
    } catch (error) {
      refused = error;
    }
    expect(refused).toBeInstanceOf(OutboundRequestRefusedError);
    expect((refused as OutboundRequestRefusedError).reason).toBe('request-too-large');
    expect(fake.seen).toHaveLength(0);
    expect(cancelled).toBe(true);
  });

  it('sends a stream body exactly at maxRequestBytes whole', async () => {
    const chunks = [new Uint8Array(4), new Uint8Array(4)];
    const fake = requestAnswering(() => textResponse(200, 'served'));
    const guard = createGuardedFetchWith(depsWith({ request: fake.request }), {
      maxRequestBytes: 8,
    });
    // `duplex` is required by undici for a stream body; the DOM types omit it.
    const init: RequestInit & { duplex: 'half' } = {
      method: 'POST',
      body: chunkedBody(chunks),
      duplex: 'half',
    };
    const response = await guard('http://8.8.8.8/exact', init);
    expect(response.status).toBe(200);
    expect(fake.seen[0]!.body!.byteLength).toBe(8);
  });

  it('settles a synchronously-pulling body at the bound before it starves the timer', async () => {
    const fake = recordedRequests();
    const guard = createGuardedFetchWith(depsWith({ request: fake.request }), {
      timeoutMs: 1000,
      maxRequestBytes: 1_073_741_824,
    });
    // Every pull enqueues synchronously and never ends: the drain must keep
    // yielding to the timer queue, so the bound fires instead of the loop
    // running forever. The chunks are 64 bytes so the request cap is out of
    // reach inside the bound and the TIME rule is what settles the call.
    const endless = new ReadableStream<Uint8Array>({
      pull(controller2) {
        controller2.enqueue(new Uint8Array(64));
      },
    });
    // `duplex` is required by undici for a stream body; the DOM types omit it.
    const init: RequestInit & { duplex: 'half' } = {
      method: 'POST',
      body: endless,
      duplex: 'half',
    };
    await expect(guard('http://8.8.8.8/sync-pull', init)).rejects.toMatchObject({
      name: 'TimeoutError',
    });
    expect(fake.seen).toHaveLength(0);
  }, 10_000);

  it('buffers a one-mebibyte body of 64-byte chunks whole, well inside the bound', async () => {
    const fake = requestAnswering(() => textResponse(200, 'served'));
    const guard = createGuardedFetchWith(depsWith({ request: fake.request }));
    let produced = 0;
    const manyChunks = new ReadableStream<Uint8Array>({
      pull(controller2) {
        if (produced < 16_384) {
          controller2.enqueue(new Uint8Array(64));
          produced += 1;
          return;
        }
        controller2.close();
      },
    });
    // `duplex` is required by undici for a stream body; the DOM types omit it.
    const init: RequestInit & { duplex: 'half' } = {
      method: 'POST',
      body: manyChunks,
      duplex: 'half',
    };
    const response = await guard('http://8.8.8.8/many-chunks', init);
    expect(response.status).toBe(200);
    expect(fake.seen[0]!.body!.byteLength).toBe(1_048_576);
  }, 10_000);

  it.each([
    ['a string chunk', 'abc'],
    ['a Uint16Array chunk', new Uint16Array([0x4142, 0x4344])],
    ['a DataView chunk', new DataView(new ArrayBuffer(4))],
  ])('refuses %s in a stream body, sending nothing', async (_name, chunk) => {
    const fake = recordedRequests();
    const guard = createGuardedFetchWith(depsWith({ request: fake.request }), {
      maxRequestBytes: 8,
    });
    // An endless source of the wrong chunk type: before the check, a string
    // made the running count NaN, so the cap never fired.
    const wrong = new ReadableStream<unknown>({
      pull(controller2) {
        controller2.enqueue(chunk);
      },
    });
    // `duplex` is required by undici for a stream body; the DOM types omit it.
    const init: RequestInit & { duplex: 'half' } = {
      method: 'POST',
      body: wrong as ReadableStream<Uint8Array>,
      duplex: 'half',
    };
    await expect(guard('http://8.8.8.8/wrong-chunk', init)).rejects.toThrow(
      new TypeError('Received non-Uint8Array chunk'),
    );
    expect(fake.seen).toHaveLength(0);
  });

  it('settles an endless stream of empty chunks at the bound', async () => {
    const fake = recordedRequests();
    const guard = createGuardedFetchWith(depsWith({ request: fake.request }), {
      timeoutMs: 300,
    });
    // Every pull enqueues an empty chunk synchronously and never ends: an
    // empty chunk must still reach the yield, or the loop starves the timer.
    const empties = new ReadableStream<Uint8Array>({
      pull(controller2) {
        controller2.enqueue(new Uint8Array(0));
      },
    });
    // `duplex` is required by undici for a stream body; the DOM types omit it.
    const init: RequestInit & { duplex: 'half' } = {
      method: 'POST',
      body: empties,
      duplex: 'half',
    };
    await expect(guard('http://8.8.8.8/empties-forever', init)).rejects.toMatchObject({
      name: 'TimeoutError',
    });
    expect(fake.seen).toHaveLength(0);
  }, 10_000);

  it('skips empty chunks in a stream body and sends the bytes around them', async () => {
    const fake = requestAnswering(() => textResponse(200, 'served'));
    const guard = createGuardedFetchWith(depsWith({ request: fake.request }));
    const parts = [
      new Uint8Array(0),
      new Uint8Array([1, 2]),
      new Uint8Array(0),
      new Uint8Array([3]),
    ];
    const withEmpties = new ReadableStream<Uint8Array>({
      pull(controller2) {
        const next = parts.shift();
        if (next === undefined) {
          controller2.close();
          return;
        }
        controller2.enqueue(next);
      },
    });
    // `duplex` is required by undici for a stream body; the DOM types omit it.
    const init: RequestInit & { duplex: 'half' } = {
      method: 'POST',
      body: withEmpties,
      duplex: 'half',
    };
    const response = await guard('http://8.8.8.8/empties', init);
    expect(response.status).toBe(200);
    expect([...fake.seen[0]!.body!]).toEqual([1, 2, 3]);
  });

  it.each([
    ['an ArrayBuffer', new ArrayBuffer(9)],
    ['a Uint8Array', new Uint8Array(9)],
  ])('refuses %s body over maxRequestBytes before anything is sent', async (_name, body) => {
    const fake = recordedRequests();
    const guard = createGuardedFetchWith(depsWith({ request: fake.request }), {
      maxRequestBytes: 8,
    });
    await expect(guard('http://8.8.8.8/known', { method: 'POST', body })).rejects.toMatchObject({
      name: 'OutboundRequestRefusedError',
      reason: 'request-too-large',
    });
    expect(fake.seen).toHaveLength(0);
  });

  it('yields to the timer queue far below the chunk count', async () => {
    const original = globalThis.setTimeout;
    let timerCalls = 0;
    globalThis.setTimeout = ((callback: () => void, ms?: number) => {
      timerCalls += 1;
      return original(callback, ms);
    }) as typeof setTimeout;
    try {
      const fake = requestAnswering(() => textResponse(200, 'served'));
      const guard = createGuardedFetchWith(depsWith({ request: fake.request }));
      let produced = 0;
      const manyChunks = new ReadableStream<Uint8Array>({
        pull(controller2) {
          if (produced < 16_384) {
            controller2.enqueue(new Uint8Array(64));
            produced += 1;
            return;
          }
          controller2.close();
        },
      });
      // `duplex` is required by undici for a stream body; the DOM types omit it.
      const init: RequestInit & { duplex: 'half' } = {
        method: 'POST',
        body: manyChunks,
        duplex: 'half',
      };
      const response = await guard('http://8.8.8.8/many-chunks', init);
      expect(response.status).toBe(200);
      // 16 384 chunks with one yield per chunk would cost 16 384 timers and
      // crawl past any bound: the slice keeps the count far below the chunk
      // count. (That yields happen at all is pinned by the endless
      // synchronously-pulling test, which can only settle at its bound
      // through one.) The ceiling is relative to the chunk count, so a slow
      // machine that yields more often still passes.
      expect(timerCalls).toBeLessThan(produced / 16);
    } finally {
      globalThis.setTimeout = original;
    }
  }, 10_000);

  it('times out during body buffering with the TimeoutError', async () => {
    const fake = recordedRequests();
    const guard = createGuardedFetchWith(depsWith({ request: fake.request }), { timeoutMs: 50 });
    const slowBody = new ReadableStream<Uint8Array>({
      start(controller2) {
        setTimeout(() => {
          controller2.enqueue(new TextEncoder().encode('late'));
          controller2.close();
        }, 400);
      },
    });
    const init: RequestInit & { duplex: 'half' } = {
      method: 'POST',
      body: slowBody,
      duplex: 'half',
    };
    const input = new Request('http://8.8.8.8/slow-body-timeout', init);
    await expect(guard(input)).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(fake.seen).toHaveLength(0);
  });

  it('errors the body wrapper at once when its signal is already aborted', async () => {
    const controller = new AbortController();
    const reason = new Error('gone before the body existed');
    controller.abort(reason);
    let done = false;
    const wrapper = guardBody(
      chunkedBody([new TextEncoder().encode('never read')]),
      1_048_576,
      'http://8.8.8.8/',
      controller.signal,
      () => {
        done = true;
      },
      200,
    );
    const reader = wrapper.getReader();
    await expect(reader.read()).rejects.toBe(reason);
    expect(done).toBe(true);
  });

  it('prefers the abort over a response that arrives after the bound fired', async () => {
    const seen: IGuardedRequest[] = [];
    const guard = createGuardedFetchWith(
      {
        ...depsWith({}),
        request: (request) =>
          new Promise<IGuardedResponse>((resolve) => {
            seen.push(request);
            request.signal.addEventListener('abort', () => resolve(textResponse()));
          }),
      },
      { timeoutMs: 20 },
    );
    await expect(guard('http://8.8.8.8/race')).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(seen).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

describe('guarded fetch | options', () => {
  it.each([0, -1, -100, 1.5, Number.NaN])('refuses timeoutMs %s at creation', (timeoutMs) => {
    expect(() => createGuardedFetchWith(depsWith({}), { timeoutMs })).toThrow(RangeError);
  });

  it.each([0, -5, 2.5, Number.NaN])(
    'refuses maxResponseBytes %s at creation',
    (maxResponseBytes) => {
      expect(() => createGuardedFetchWith(depsWith({}), { maxResponseBytes })).toThrow(RangeError);
    },
  );

  it.each([0, -5, 2.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'refuses maxRequestBytes %s at creation',
    (maxRequestBytes) => {
      expect(() => createGuardedFetchWith(depsWith({}), { maxRequestBytes })).toThrow(RangeError);
    },
  );

  it('refuses a timeoutMs past the runtime timer range', () => {
    expect(() => createGuardedFetchWith(depsWith({}), { timeoutMs: 2_147_483_648 })).toThrow(
      RangeError,
    );
  });
});

describe('resolveGuardedFetchOptions', () => {
  it('defaults the bounds to 30 000 ms and 1 MiB in each direction', () => {
    const resolved = resolveGuardedFetchOptions();
    expect(resolved.timeoutMs).toBe(30_000);
    expect(resolved.maxResponseBytes).toBe(1_048_576);
    expect(resolved.maxRequestBytes).toBe(1_048_576);
    expect(resolved.trustedOrigins).toEqual([]);
    expect(resolved.resolver).toBeUndefined();
  });

  it('keeps given values and the resolver', () => {
    const resolver: IDnsResolver = {
      resolveHost: () => Promise.resolve([]),
      resolveSrv: () => Promise.resolve([]),
    };
    const resolved = resolveGuardedFetchOptions({
      timeoutMs: 15_000,
      maxResponseBytes: 2048,
      maxRequestBytes: 4096,
      trustedOrigins: ['https://hooks.example.com'],
      resolver,
    });
    expect(resolved.timeoutMs).toBe(15_000);
    expect(resolved.maxResponseBytes).toBe(2048);
    expect(resolved.maxRequestBytes).toBe(4096);
    expect(resolved.trustedOrigins).toEqual(['https://hooks.example.com']);
    expect(resolved.resolver).toBe(resolver);
  });

  it.each([
    ['a path', 'http://x/path'],
    ['not a url', 'nope'],
    ['a bare host', 'example.com'],
  ])('refuses a trustedOrigins entry that is %s', (_name, entry) => {
    expect(() => resolveGuardedFetchOptions({ trustedOrigins: [entry] })).toThrow(RangeError);
  });

  it('accepts a port-bearing origin and a zero-port origin', () => {
    const resolved = resolveGuardedFetchOptions({
      trustedOrigins: ['https://hooks.example.com:8443', 'https://example.com'],
    });
    expect(resolved.trustedOrigins).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// Request normalisation
// ---------------------------------------------------------------------------

describe('guarded fetch | request normalisation', () => {
  it('accepts a string, a URL and a Request as the input', async () => {
    const fake = recordedRequests();
    const guard = createGuardedFetchWith(depsWith({ request: fake.request }));
    await guard('http://8.8.8.8/string');
    await guard(new URL('http://8.8.8.8/url'));
    await guard(new Request('http://8.8.8.8/request'));
    expect(fake.seen.map((request) => request.url.href)).toEqual([
      'http://8.8.8.8/string',
      'http://8.8.8.8/url',
      'http://8.8.8.8/request',
    ]);
    expect(fake.seen.every((request) => request.method === 'GET')).toBe(true);
    expect(fake.seen.every((request) => request.body === undefined)).toBe(true);
  });

  it('takes method and headers from the normalised request, without host or accept-encoding', async () => {
    const fake = recordedRequests();
    const guard = createGuardedFetchWith(depsWith({ request: fake.request }));
    await guard('http://8.8.8.8/post', {
      method: 'POST',
      headers: { host: 'evil.example', 'accept-encoding': 'gzip', 'x-signature': 'mac' },
      body: 'payload',
    });
    const recorded = fake.seen[0]!;
    expect(recorded.method).toBe('POST');
    expect(recorded.headers.get('host')).toBeNull();
    expect(recorded.headers.get('accept-encoding')).toBeNull();
    expect(recorded.headers.get('x-signature')).toBe('mac');
    expect(recorded.headers.get('content-length')).toBe('7');
    expect(new TextDecoder().decode(recorded.body!)).toBe('payload');
  });

  it('takes the body bytes from a Request input', async () => {
    const fake = recordedRequests();
    const guard = createGuardedFetchWith(depsWith({ request: fake.request }));
    await guard(new Request('http://8.8.8.8/upload', { method: 'PUT', body: 'from request' }));
    const recorded = fake.seen[0]!;
    expect(recorded.method).toBe('PUT');
    expect(new TextDecoder().decode(recorded.body!)).toBe('from request');
    expect(recorded.headers.get('content-length')).toBe('12');
  });

  it('keeps repeated headers as repeats', async () => {
    const headers = new Headers();
    headers.append('x-duplicate', 'first');
    headers.append('x-duplicate', 'second');
    const fake = recordedRequests();
    const guard = createGuardedFetchWith(depsWith({ request: fake.request }));
    await guard('http://8.8.8.8/dup', { headers });
    expect(fake.seen[0]!.headers.get('x-duplicate')).toBe('first, second');
  });
});

// ---------------------------------------------------------------------------
// Response shape
// ---------------------------------------------------------------------------

describe('guarded fetch | response shape', () => {
  it('carries status, statusText and headers', async () => {
    const fake = requestAnswering(() => ({
      status: 201,
      statusText: 'Created by the fake',
      headers: new Headers([['x-tag', 'v1']]),
      body: chunkedBody([new TextEncoder().encode('made')]),
    }));
    const guard = createGuardedFetchWith(depsWith({ request: fake.request }));
    const response = await guard('http://8.8.8.8/created');
    expect(response.status).toBe(201);
    expect(response.statusText).toBe('Created by the fake');
    expect(response.headers.get('x-tag')).toBe('v1');
    expect(await response.text()).toBe('made');
  });

  it.each([204, 205, 304])('answers a %i with a null body', async (status) => {
    const fake = requestAnswering(() => ({
      status,
      statusText: 'no body',
      headers: new Headers(),
      body: null,
    }));
    const guard = createGuardedFetchWith(depsWith({ request: fake.request }));
    const response = await guard('http://8.8.8.8/empty');
    expect(response.status).toBe(status);
    expect(response.body).toBeNull();
  });

  it('answers a null body from the transport as a null body', async () => {
    const fake = requestAnswering(() => ({
      status: 200,
      statusText: 'ok',
      headers: new Headers(),
      body: null,
    }));
    const guard = createGuardedFetchWith(depsWith({ request: fake.request }));
    const response = await guard('http://8.8.8.8/null-body');
    expect(response.status).toBe(200);
    expect(response.body).toBeNull();
  });

  it('rejects a non-Error transport failure as a fetch-shaped TypeError wrapping it', async () => {
    const failing: IGuardedRequestFn = () => Promise.reject('not an error instance');
    const guard = createGuardedFetchWith(depsWith({ request: failing }));
    const rejected = await guard('http://8.8.8.8/fail').then(
      () => undefined,
      (error: unknown) => error,
    );
    // Before, the bare `Error('not an error instance')` escaped — not what a
    // `fetch` seam's caller handles.
    expect(rejected).toBeInstanceOf(TypeError);
    expect((rejected as Error).message).toBe('fetch failed');
    expect(((rejected as { cause?: { message?: string } }).cause ?? {}).message).toBe(
      'not an error instance',
    );
  });

  it('rejects an Error transport failure like fetch: TypeError "fetch failed" with it as cause', async () => {
    const failure = Object.assign(new Error('connect ECONNREFUSED 8.8.8.8:80'), {
      code: 'ECONNREFUSED',
    });
    const failing: IGuardedRequestFn = () => Promise.reject(failure);
    const guard = createGuardedFetchWith(depsWith({ request: failing }));
    const rejected = await guard('http://8.8.8.8/fail').then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(rejected).toBeInstanceOf(TypeError);
    expect((rejected as Error).message).toBe('fetch failed');
    expect(rejected).not.toBe(failure);
    // The runtime's error is kept whole one level down, so its `code` stays readable.
    expect((rejected as { cause?: unknown }).cause).toBe(failure);
  });

  it('keeps a refusal that surfaces through the transport by identity', async () => {
    // The validating lookup hands the transport its refusal through the DNS
    // callback; the transport rejects with that same object.
    const refusal = new OutboundRequestRefusedError('address', 'http://8.8.8.8', {
      address: '10.0.0.1',
    });
    const failing: IGuardedRequestFn = () => Promise.reject(refusal);
    const guard = createGuardedFetchWith(depsWith({ request: failing }));
    await expect(guard('http://8.8.8.8/fail')).rejects.toBe(refusal);
  });

  it('wraps a Response the web type refuses, dropping a refusing cancellation', async () => {
    const body = new ReadableStream<Uint8Array>({
      start() {
        // Never enqueues: the refusal happens before any read.
      },
      cancel: () => Promise.reject(new Error('cancel refused')),
    });
    const fake = requestAnswering(() => ({
      status: 600,
      statusText: 'weird',
      headers: new Headers(),
      body,
    }));
    const guard = createGuardedFetchWith(depsWith({ request: fake.request }));
    await expect(guard('http://8.8.8.8/invalid')).rejects.toMatchObject({
      message: "the response from 'http://8.8.8.8' is not a valid HTTP response (status 600)",
    });
  });

  it('keeps an address refusal that surfaces through the DNS lookup callback by identity', async () => {
    // Faithful to node:http: the lookup's error becomes the request's own
    // rejection, so a guard that wrapped every transport failure would hide
    // the refusal callers catch by `instanceof`.
    const transport: IGuardedRequestFn = (request) =>
      new Promise<IGuardedResponse>((_resolve, reject) => {
        request.lookup(request.url.hostname, { all: true }, (error) => {
          if (error !== null) reject(error);
        });
      });
    const guard = createGuardedFetchWith(
      depsWith({
        request: transport,
        lookup: lookupAnswering([{ address: '10.0.0.1', family: 4 }]),
      }),
    );
    const rejected = await guard('http://internal.example/x').then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(rejected).toBeInstanceOf(OutboundRequestRefusedError);
    expect((rejected as OutboundRequestRefusedError).reason).toBe('address');
    expect(rejected).not.toBeInstanceOf(TypeError);
  });

  it('cancels the transport body without erroring when the caller abandons it', async () => {
    let cancelled: unknown;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('partial'));
      },
      cancel(reason) {
        cancelled = reason;
      },
    });
    const fake = requestAnswering(() => ({
      status: 200,
      statusText: 'ok',
      headers: new Headers(),
      body,
    }));
    const guard = createGuardedFetchWith(depsWith({ request: fake.request }));
    const response = await guard('http://8.8.8.8/abandon');
    const reader = response.body!.getReader();
    await reader.read();
    await reader.cancel('closed early');
    expect(cancelled).toBe('closed early');
  });

  it('errors the body with the stream error when the transport body fails', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('half'));
        controller.error('mid-body failure');
      },
    });
    const fake = requestAnswering(() => ({
      status: 200,
      statusText: 'ok',
      headers: new Headers(),
      body,
    }));
    const guard = createGuardedFetchWith(depsWith({ request: fake.request }));
    const response = await guard('http://8.8.8.8/broken-body');
    await expect(response.text()).rejects.toMatchObject({ message: 'mid-body failure' });
  });

  it('answers the single form from the real node:dns lookup', async () => {
    const byFamily = await lookupOnce(nodeDnsLookup, 'localhost', { family: 4 });
    expect(byFamily.error).toBeNull();
    expect(byFamily.address).toBe('127.0.0.1');
    expect(byFamily.family).toBe(4);
    const anyFamily = await lookupOnce(nodeDnsLookup, 'localhost', {});
    expect(anyFamily.error).toBeNull();
    expect(typeof anyFamily.address).toBe('string');
    expect([4, 6]).toContain(anyFamily.family);
  });

  it('reports a name the real lookup cannot resolve', async () => {
    const all = await lookupOnce(nodeDnsLookup, 'no-such-host-4821a.invalid', { all: true });
    expect(all.error).toBeInstanceOf(Error);
    expect(all.address).toEqual([]);
  });

  it('answers the all form from the real node:dns lookup', async () => {
    const all = await lookupOnce(nodeDnsLookup, 'localhost', { all: true });
    expect(all.error).toBeNull();
    expect(Array.isArray(all.address)).toBe(true);
    expect((all.address as readonly IResolvedAddress[]).length).toBeGreaterThan(0);
  });

  it('uses the real address policy from the defaults', () => {
    const defaults = defaultGuardedFetchDependencies();
    expect(defaults.isPublicAddress).toBe(isPublicAddress);
    expect(defaults.addressRangeOf).toBe(addressRangeOf);
    expect(typeof defaults.request).toBe('function');
    expect(typeof defaults.lookup).toBe('function');
  });
});
