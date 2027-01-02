# @setu-ts/exceptions

Exception hierarchy, factory functions, error formatters, and the global error-handler middleware.

This is a **plain package, not a plugin** — it depends on `@setu-ts/common` only and registers no
capability. You wire the middleware into the application pipeline yourself.

## Installation

```bash
npm install @setu-ts/exceptions
```

```typescript
import { errorHandler, notFound } from '@setu-ts/exceptions';
```

## Usage

```typescript
import { badRequest, errorHandler, HttpError, notFound } from '@setu-ts/exceptions';

app.middleware.add(errorHandler({ format: 'rfc9457' }), {
  priority: 0,
  name: 'error-handler',
});

app.router.get('/users/:id', async (ctx) => {
  const user = await users.find(ctx.params.id);
  if (!user) throw notFound('User not found');
  return ctx.response.json(user);
});
```

## Options

Caught errors produce one diagnostic: `warn` for a served status below 500, `error` otherwise. It
has `requestId`, `method`, `path`, `status`, the error, and the trace id when there is a trace. A
`warn` line's `cause` carries no stack at any depth (its name, message and classifier fields stay);
an `error` line's keeps them. The request logger records completion rather than a second failure
diagnostic. With no registered logger, handled 5xx goes to `IRuntimeServices.reportError`, the
runtime's last-resort JSON stderr sink (Workers uses its platform log channel); handled 4xx stays
silent. `logErrors: false` disables both paths. The responder's optional, pure `statusFor(error)`
lets request logging predict this middleware's status without reporting a clamp twice. A custom
`respond` hook's different status is not reflected in request completion logs.

`errorHandler(options?)` takes:

| Option               | Type                                                                                                            | Default     | Description                                                                                                                         |
| -------------------- | --------------------------------------------------------------------------------------------------------------- | ----------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `format`             | `ErrorFormat \| ErrorHandlerFormatter`                                                                          | `'default'` | Body shape, or a formatter function.                                                                                                |
| `includeStackTrace`  | `boolean`                                                                                                       | `false`     | Add the stack to the body, with URL userinfo masked and the host visible. Development only.                                         |
| `maskInternalErrors` | `boolean`                                                                                                       | `true`      | Replace unhandled non-`HttpError` 5xx diagnostics with their status title. Other text passes through with only URL userinfo masked. |
| `logErrors`          | `boolean`                                                                                                       | `true`      | Report handled errors to the resolved `ILogger`.                                                                                    |
| `respond`            | `(error: HttpError, ctx: IRequestContext) => HandlerResult \| undefined \| Promise<HandlerResult \| undefined>` | —           | Write an application-owned caught-error response; return or resolve `undefined` to use the configured formatter instead.            |
| `respondToUnmatched` | `boolean`                                                                                                       | `false`     | Let `respond` answer an address without a route too, with a `404` error. Needs `respond`; nothing is logged.                        |

`format` accepts `'default'`, `'rfc9457'`, or a function. Passing a formatter directly is equivalent
to naming it — both paths select the same `application/problem+json` content type for Problem
Details bodies. Every served string, including custom formatter output and stacks, has URL userinfo
masked (`scheme://user:password@host` becomes `scheme://***@host`); the host stays visible.

`respond` is called after error normalization, masking, and status resolution. It can return or
resolve an HTML (or another application-owned) result through `ctx.response`; the callback owns that
result's status, headers, and body, which is not masked. The log keeps the error's own message and
cause, with URL userinfo masked as in every other sink, and records the status that result serves.
It applies to errors caught by `errorHandler`. With `respondToUnmatched: true` it also answers an
address without a route, so visitors see your own page there. A plain `404` that global middleware
answers through `respondWithError` counts as such; a page a middleware writes after `next()` stays.

The natural spelling of the hook omits the one statement that matters and serves `200` for every
branded error: `renderView(ctx, Component, props)` takes no status, and nothing else sets it. The
callback owns the status, so the example carries that line on its own:

```tsx
import { errorHandler, statusTitle } from '@setu-ts/exceptions';
import type { HandlerResult, IRequestContext } from '@setu-ts/common';
import { renderView } from '@setu-ts/view-plugin';

interface ErrorPageProps {
  readonly status: number;
  readonly title: string;
}

const ErrorPage = (props: ErrorPageProps) => (
  <main>
    <h1>{props.status}</h1>
    <p>{props.title}</p>
  </main>
);

function wantsHtml(ctx: IRequestContext): boolean {
  // Deliberately simple — the point here is that the callback owns the status,
  // not content negotiation. This does NOT honour `q` values, so a client
  // sending `text/html;q=0` (a refusal) still gets HTML; parse the media
  // ranges if your callers send them.
  return (ctx.request.headers.get('accept') ?? '').includes('text/html');
}

app.middleware.add(
  errorHandler({
    format: 'rfc9457',
    respondToUnmatched: true, // the same page for an unknown address
    async respond(error, ctx): Promise<HandlerResult | undefined> {
      if (!wantsHtml(ctx)) return undefined; // API clients keep Problem Details
      // The callback owns the result's status, and renderView takes none —
      // without this line every branded error answers 200.
      ctx.response.status(error.statusCode);
      return await renderView(ctx, ErrorPage, {
        status: error.statusCode,
        title: statusTitle(error.statusCode),
      });
    },
  }),
  { priority: 0, name: 'error-handler' },
);
```

What the hook does NOT cover is stated by the rule in
[docs/mvc.md](https://github.com/setu-ts/setu-ts/blob/main/docs/mvc.md#error-pages): every responder
terminal — a guard's `401`, the rate limiter's `429`, and an unmatched-path `404` unless
`respondToUnmatched` is `true` — is emitted outside `errorHandler`, so each keeps its formatter's
JSON no matter what this callback renders.

A plain `fetch` with `AbortSignal.timeout()` still answers 500 if the timeout escapes the route
through `errorHandler()`. To answer 504, give the error a status where you call `fetch`:

```typescript
import { withHttpStatusHint } from '@setu-ts/common';

export async function fetchRates(url: string): Promise<Response> {
  try {
    return await fetch(url, { signal: AbortSignal.timeout(2_000) });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'TimeoutError') {
      throw withHttpStatusHint(error, {
        status: 504,
        title: 'Gateway Timeout',
        detail: 'The upstream service did not answer.',
      });
    }
    throw error;
  }
}
```

## What it exports

- **`HttpError`** — the error type, carrying a status, a message and optional details. The status is
  a whole number from 400 to 599; any other value throws a `RangeError`.
- **Factories** — `badRequest`, `unauthorized`, `forbidden`, `notFound`, `conflict`,
  `payloadTooLarge`, `unsupportedMediaType`, `tooManyRequests`, `internalServerError`,
  `notImplemented`, `serviceUnavailable`, `validationError`, plus `statusTitle` / `STATUS_TITLES`.
- **Formatters** — `defaultFormatter` and `rfc9457Formatter` ([RFC 9457][rfc9457] Problem Details),
  selected by `selectFormatter`. A Problem Details body carries `detail`, never `message`.
- **Middleware** — `errorHandler(options)`.

## Problem Details and `about:blank`

The `'rfc9457'` format emits `type: "about:blank"` for any error whose only semantics are its status
code — every factory in this package except `validationError()`. [RFC 9457][rfc9457] §4.2 registers
`about:blank` for exactly that case, because a URI minted from the status code identifies nothing
the `status` member does not already carry. Read `status` for the HTTP category and `type`, when
present, for the condition and its client action. Different conditions can share 409.

`validationError()` is the exception. It builds a `400` with an `errors` extension member: the
problem type `https://setu-ts.dev/errors/validation`, titled "Validation Error", as
`@setu-ts/validation-plugin` answers it. An `HttpError` with `errors` and another status keeps the
member and has the type and title of its status.

Database errors carry thirteen distinct types under the same base: `write-conflict`, `lock-timeout`,
`version-conflict`, `duplicate-key`, `foreign-key-violation`, `not-null-violation`,
`check-violation`, `invalid-field-value`, `database-unavailable`, `database-pool-saturated`,
`database-timeout`, `database-connection-lost` and `database-unconfirmed`. Their Problem Details
titles identify the condition, not just the status. See
[Database problem types](https://github.com/setu-ts/setu-ts/blob/main/docs/problem-types.md) for
statuses and retry actions. `ERROR_TYPE_BASE` is defined in `@setu-ts/common` and re-exported here;
its value remains `https://setu-ts.dev/errors`. Each framework type has a page there that says what
it means; a type URI of your own is an identifier and need not resolve. The `default` format ignores
problem metadata and carries no `type`.

```json
{
  "type": "about:blank",
  "title": "Not Found",
  "status": 404,
  "detail": "User 42 does not exist",
  "instance": "/users/42"
}
```

A response produced through `respondWithError` (or a status hint) may carry a `ProblemTypeInit` as
`init.problem`. Under both Problem Details formats its `type` and `title` replace the status-derived
ones and its `extensions` are merged into the body. An extension named after a core member (`type`,
`title`, `status`, `detail`, `instance`, `errors`, `stack`) is dropped, even when that member is
absent from the body. The `'default'` format does not read `problem` and stays byte-identical. This
is how `rateLimitMiddleware` answers `429` as the registered `quota-exceeded` problem type with
`violated-policies`.

## HTTP negotiation and response shaping errors

Status 406 has the standard title `Not Acceptable`. With the `rfc9457` formatter, a negotiation
refusal can include Problem Details extensions. Error responses written by `errorHandler` bypass a
route's success response shaper.

## Exports

| Export                  | Kind      |
| ----------------------- | --------- |
| `badRequest`            | function  |
| `conflict`              | function  |
| `defaultFormatter`      | function  |
| `errorHandler`          | function  |
| `forbidden`             | function  |
| `internalServerError`   | function  |
| `notFound`              | function  |
| `notImplemented`        | function  |
| `payloadTooLarge`       | function  |
| `rfc9457Formatter`      | function  |
| `selectFormatter`       | function  |
| `serviceUnavailable`    | function  |
| `statusTitle`           | function  |
| `tooManyRequests`       | function  |
| `unauthorized`          | function  |
| `unsupportedMediaType`  | function  |
| `validationError`       | function  |
| `HttpError`             | class     |
| `ERROR_TYPE_BASE`       | const     |
| `STATUS_TITLES`         | const     |
| `DefaultErrorBody`      | interface |
| `ErrorHandlerOptions`   | interface |
| `HttpErrorInit`         | interface |
| `ProblemDetails`        | interface |
| `ValidationError`       | interface |
| `ErrorFormat`           | type      |
| `ErrorHandlerFormatter` | type      |

Generated from the package barrel by `pnpm run docs:exports`; `pnpm run check:docs` fails when it
drifts.

## Full API

Every export, its signature, and the exact response shapes are documented in
[PUBLIC_API.md](https://github.com/setu-ts/setu-ts/blob/main/PUBLIC_API.md#api-reference-setu-tsexceptions).

[rfc9457]: https://www.rfc-editor.org/rfc/rfc9457.html
