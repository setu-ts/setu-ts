# Outbound requests to user-supplied URLs

An application that calls a URL a user or tenant supplied — a webhook endpoint, a callback, a link
preview — has one framework-owned way to do it safely: `IRuntimeServices.createGuardedFetch`. It
returns a `fetch`-compatible function that refuses internal addresses at the moment the socket picks
its address, refuses IP-literal targets before connecting, refuses redirects, and bounds every call
in time, request size and response size.

## A check before the request is not a guard

The obvious approach — resolve the name, check the addresses, then fetch by name — fails two ways:

- **DNS rebinding.** The fetch's own lookup can return a different address than the one that was
  checked, so a name that was public at check time connects to an internal address.
- **IP literals never reach a lookup.** A host written as an IP literal — in any spelling the URL
  parser accepts (`127.1`, octal `0177.0.0.1`, `[::ffff:127.0.0.1]`) — is canonicalised and
  connected to without any lookup running.

The check therefore has to hold inside the connection's own lookup, on the address the socket uses,
and IP-literal targets have to be classified before connecting. `createGuardedFetch` does both: it
opens a fresh connection per call through a validating lookup, and classifies a hostname that is an
IP literal before any socket exists. Address classification runs on `ipaddr.js`, never on a
hand-written parser.

## Creating one

`createGuardedFetch` is an optional member of `IRuntimeServices`, like `dns` and
`createDnsResolver`: call it as `runtime.createGuardedFetch?.(options)` and handle its absence (the
Cloudflare Workers section below).

```typescript
import { CAPABILITIES, OutboundRequestRefusedError } from '@setu-ts/common';
import type { GuardedFetch, IRequestContext, IRuntimeServices } from '@setu-ts/common';

export async function deliver(ctx: IRequestContext, url: string, payload: string): Promise<void> {
  const runtime = ctx.services.get<IRuntimeServices>(CAPABILITIES.RUNTIME);
  const guarded: GuardedFetch | undefined = runtime.createGuardedFetch?.({
    trustedOrigins: ['https://hooks.example.com'],
    timeoutMs: 15_000,
  });
  if (guarded === undefined) {
    // Cloudflare Workers: the platform refuses private targets itself.
    await fetch(url, { method: 'POST', body: payload });
    return;
  }
  try {
    await guarded(url, { method: 'POST', body: payload });
  } catch (error) {
    if (error instanceof OutboundRequestRefusedError && error.reason === 'address') {
      // Permanent: the endpoint points inside the network. Disable it.
      return;
    }
    throw error;
  }
}
```

## The options

| Option             | Default             | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------ | ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `trustedOrigins`   | —                   | Exact origins (`new URL(x).origin === x`, checked at creation) the guard may reach without the address check. Skipping covers the address rule only: the protocol, redirect, size and time rules still apply. An origin covers every path on it.                                                                                                                                                                                                                                                                                                                                               |
| `timeoutMs`        | `30_000`            | The whole-request bound: connection, request, response headers and the full body read. A FormData body is encoded before the bound starts.                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `maxResponseBytes` | `1_048_576` (1 MiB) | The largest response body. A declared `Content-Length` above the cap refuses before reading; a streamed body errors once it passes the cap.                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `maxRequestBytes`  | `1_048_576` (1 MiB) | The largest request body. A body whose length is known up front (a string, ArrayBuffer, typed array, Blob, URLSearchParams or FormData) refuses before anything is sent; a stream body is counted while it is buffered and refused the moment it passes the cap — a body exactly at the cap is sent whole.                                                                                                                                                                                                                                                                                     |
| (FormData bodies)  | —                   | A FormData body is sized up front (entry names, string values, filenames and content types as UTF-8 bytes, File/Blob parts by their `size`, plus the fewest framing bytes any runtime adds per part — never more than the encoded size, so a form that fits is never refused here), converted once into a single buffered multipart body, and the exact encoded size is checked before anything is sent — a refused FormData call is never constructed. The generated multipart content type wins over a caller-set one, because a caller-supplied boundary would not match the encoded parts. |
| `resolver`         | —                   | An `IDnsResolver` answering the hostname lookup — for example one from `runtime.createDnsResolver`. Absent, the runtime's own lookup answers.                                                                                                                                                                                                                                                                                                                                                                                                                                                  |

A guarded call is never unbounded: `0` is refused for all three bounds, and an invalid value throws
`RangeError` at creation, like `createDnsResolver`.

## What is refused

Every refusal rejects with `OutboundRequestRefusedError`, whose `reason` names the rule:

| `reason`               | Refusal                                                                                                                                                                                                                                            |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `'protocol'`           | The URL's scheme is not `http:` or `https:`.                                                                                                                                                                                                       |
| `'address'`            | The target is, or resolves to, an address the guard does not reach. The message names the address and its range; the `address` field carries the literal.                                                                                          |
| `'redirect'`           | The response was a 301, 302, 303, 307 or 308. The guard never follows redirects, whatever `init.redirect` says; the `status` field carries the status.                                                                                             |
| `'response-too-large'` | The declared `Content-Length`, or the streamed body, passed `maxResponseBytes`. On the declared length, `status` carries the status the server answered with.                                                                                      |
| `'request-too-large'`  | The request body passed `maxRequestBytes` — a body whose length is known up front (a string, ArrayBuffer, typed array, Blob, URLSearchParams or FormData) refuses before anything is sent, and a stream body is counted while it is buffered.      |
| `'credentials'`        | The URL carried credentials (a username or password before the host). The guard refuses before any lookup or socket — Node's own fetch refuses such a URL, while Bun and Deno would send the credentials as Basic auth — trusted origins included. |

The error's `origin` carries the scheme, host and port only — never the path or query, which
routinely carry tokens — so logging the error never leaks a secret.

A timeout is NOT this class: the call rejects with the same `DOMException('…', 'TimeoutError')` a
plain `fetch` produces, and a caller abort with `init.signal.reason`, so caller code handles both
fetches alike. A network failure — a refused connection, a reset, a name that does not resolve, a
failed TLS handshake — rejects like plain `fetch` too: a `TypeError('fetch failed')` whose `cause`
is the runtime's error, carrying its `code` (`ECONNREFUSED`, `ENOTFOUND`).

A refused call does not cancel the body of a `Request` passed as `input` — undici derives that
stream, and cancelling the stream it builds for a FormData crashes Node — the call rejects and the
caller's body stays theirs to close. A ReadableStream or async-iterable `init.body` IS cancelled
when the refusal comes while it is being read (the size cap, the time bound or an abort), so the
caller's own stream learns the call was refused; a refusal made before reading starts
(`credentials`, `protocol`, an IP-literal `address`) leaves the stream to the caller. A stream body
must yield `Uint8Array` chunks: any other chunk rejects the call with a `TypeError` (not an
`OutboundRequestRefusedError`) and cancels the stream. Enqueue a fresh buffer for each chunk: the
guard keeps chunks until the body is complete, as native `fetch` keeps them until they are written,
so a producer that refills the same buffer sends the wrong bytes. Pass a FormData as `init.body`
rather than inside a `Request`: the guard sizes it before reading it, while on Node and Bun a
`Request` built from a FormData has its file parts read into memory as soon as it is constructed.

## Which addresses are refused

The rule: IPv4 passes only as public unicast; IPv6 only as public unicast inside `2000::/3`, the
global-unicast prefix; an IPv4-mapped IPv6 address is unmapped and judged as IPv4, so
`::ffff:127.0.0.1` is refused as the loopback it is while `::ffff:8.8.8.8` passes. Everything else
is refused — loopback, private, link-local (including the cloud metadata address `169.254.169.254`),
unique-local (including `fd00:ec2::254`), carrier-grade NAT, NAT64, 6to4, Teredo, multicast,
broadcast, the unspecified address, reserved and benchmarking blocks, and documentation space.
Unparseable input is refused: the guard cannot tell where it would connect, so it must not connect.

A name whose DNS answer mixes public and refused addresses is refused whole, naming the first
refused address: an internal address inside a public answer is a misconfiguration or an attack, and
the lookup pins what the socket may connect to.

## The SDK client

A `GuardedFetch` is assignable to the SDK client's `fetch` option —
`ClientOptions.fetch?: (input: RequestInfo, init?: RequestInit) => Promise<Response>` — so it drops
into a client built against a user-supplied base URL:

```typescript
import { createClient } from '@setu-ts/sdk';
import type { GuardedFetch } from '@setu-ts/common';

declare const guarded: GuardedFetch;

const client = createClient({
  baseUrl: 'https://hooks.example.com',
  fetch: guarded,
});
```

## Runtimes

| Runtime            | `createGuardedFetch`         |
| ------------------ | ---------------------------- |
| Node               | ✅                           |
| Deno               | ✅ (`--allow-net` is enough) |
| Bun                | ✅                           |
| Cloudflare Workers | ❌                           |

On Cloudflare Workers the member is absent: the platform resolves names inside its own `fetch` and
exposes no socket lookup, and its edge already refuses private, loopback and link-local targets —
see
[Outbound `fetch()` IP protections](https://developers.cloudflare.com/workers/runtime-apis/fetch/).
Use plain `fetch` there.

## A second layer: an egress proxy

The guard checks every address in-process, but a deployment that fetches untrusted URLs often wants
a second layer outside the application: an egress proxy the network enforces, so a bug in the
application cannot open a path inward even in principle. Setu does not ship one; it is a deployment
concern, configured beside the guard rather than instead of it.

The guard connects directly: it ignores `HTTP_PROXY`, `HTTPS_PROXY` and `NODE_USE_ENV_PROXY` on
every runtime, so a proxy set only through those variables never sees a guarded call. Make the proxy
a property of the network instead — the only route out of the application's host or pod — so it
applies whatever the process does.
