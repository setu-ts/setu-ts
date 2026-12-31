# @setu-ts/validation-plugin

Zod-compatible request validation. Registers a validation service under `CAPABILITIES.VALIDATION`
(`'validation'`) and a response schema compiler under `CAPABILITIES.RESPONSE_SCHEMA`. It ships
middleware helpers for body, query, params, headers, and cookies.

Schemas are duck-typed through the public `safeParse` method. The supported Zod range is
**`>=4.6.6 <5`**, and validation is tested with Zod 4 only. The main entry does not import Zod;
applications install their own supported version. The optional `/zod` subpath imports Zod.
`pnpm run check:compat` exercises validation and OpenAPI generation with Zod 4.

## Installation

```bash
npm install @setu-ts/validation-plugin zod
```

```typescript
import { validatedStateKey } from '@setu-ts/common';
import { validateBody, ValidationPlugin } from '@setu-ts/validation-plugin';
```

## Usage

```typescript
import { z } from 'zod';
import { validatedStateKey } from '@setu-ts/common';
import { validateBody, ValidationPlugin } from '@setu-ts/validation-plugin';

const CreateUser = z.object({ email: z.string().email(), age: z.number().int() });

app.register(ValidationPlugin({ errorFormat: 'rfc9457' }));

app.router.post('/users', {
  middleware: [validateBody(CreateUser)],
  handler: async (ctx) => {
    const body = ctx.state.get(validatedStateKey('body'));
    return ctx.response.json(body);
  },
});
```

## Reading the validated value

The five `validateXxx` helpers and `createValidationMiddleware` return
`ValidatorMiddleware<ValidatedOutput<S>>` — a `MiddlewareFunction` (so every existing call site
type-checks unchanged) with one added member, `value(ctx)`:

```typescript
import { z } from 'zod';
import { validateBody, ValidationPlugin } from '@setu-ts/validation-plugin';

const CreateUser = z.object({ email: z.string().email(), age: z.number().int() });
const createBody = validateBody(CreateUser);

app.register(ValidationPlugin());

app.router.post('/users', {
  middleware: [createBody],
  handler: (ctx) => ctx.response.json(createBody.value(ctx)), // typed ValidatedOutput<typeof CreateUser>
});
```

`ValidatedOutput<S>` is the schema's parsed output type — coercions and defaults included — and it
is inferred from the schema you pass, so the type follows the schema instead of being restated in
the handler. `value(ctx)` returns the stored value only when that validator ran on the request; it
throws a `TypeError` naming the target otherwise — when the validator is not in the route's chain,
or a later validator for the same target overwrote it — a programming error that `errorHandler`
masks to a 500. The old read still works and is unchanged:
`ctx.state.get(validatedStateKey('body'))` keeps carrying the parsed value, and the
`@ValidateBody`/`@ValidateQuery`/`@ValidateParams` resolvers read through it.

Asynchronous rules (a Zod `refine` with an `async` callback) run on routes: the middleware calls the
service's `validateAsync` (the plugin's service has it), so a rule that fails answers `400` with its
issue and a passing body reaches the handler. A custom `IValidationService` without `validateAsync`
passed to `createValidationMiddleware` is called through `validate` only for a schema without
`safeParseAsync`; a Zod schema is parsed asynchronously by the middleware itself, so that service's
`validate` logic does not run for it. Add `validateAsync` to keep it: the middleware calls it first.
A `ValidationService` subclass that overrides `validate` must also override `validateAsync`: the
middleware calls the inherited `validateAsync`, which never calls `this.validate`. The synchronous
`validate()` refuses a schema with an asynchronous rule with a `TypeError` naming `validateAsync`;
Zod has already started those rules by then and does not watch their promises, so never pass such a
schema to `validate()`.

## Form bodies

`validateBody(schema, { forms: true })` and `@ValidateBody(schema, { forms: true })` also validate
`application/x-www-form-urlencoded` and `multipart/form-data` bodies with the same schema they
validate a JSON body with. Off by default: a cross-site HTML `<form>` reaches a route that accepts
forms with no CORS preflight, so pair an opted-in route with form CSRF protection
(`csrfFormMiddleware` from `@setu-ts/session-plugin`). Without the option a form body answers `415`
"Unsupported Media Type". With the option, a server-rendered `<form>` post validates against the
schema a JSON client passes, and reads back through `value(ctx)`.

The first-party validation service accepts `application/json` and any `application/*+json` media
type (case-insensitive, parameters ignored). Unsupported types, including `text/plain` and an absent
`Content-Type`, answer `415`, in the application's configured error format. Send
`Content-Type: application/json` when posting JSON. A request without a body and without a
`Content-Type` also answers `415`, unless the schema is optional or has a default: with
`.optional()`, `.default()`, `.prefault()` or `.catch()` as its outermost part, it validates
`undefined`. Routes that call `ctx.request.json()` themselves are unchanged, and replacement
`IValidationService` implementations own their media-type handling. Cookie-authenticated routes
still need `csrfMiddleware` or `csrfFormMiddleware`. The 415 takes the error responder's format,
while a `400` validation failure takes `ValidationPlugin({ errorFormat })`, so set both to the same
format; the CLI templates set both to `'rfc9457'`.

A JSON body or `formJson` part nested too deeply for its schema answers `400`.

The form is converted to a record before validation:

- a field sent once is a single value, or a list of one when the schema declares a
  [list](#lists-in-a-query-or-a-form); a repeated field becomes an array of its values in wire
  order;
- a name ending `[]` is always an array, kept under the name as written;
- values are strings or the framework's `FormFile` — NOT a web `File`, so `z.instanceof(File)`
  refuses a file part and a schema checks the `FormFile` shape instead;
- numbers and booleans arrive as strings — use `z.coerce` in the schema for them.

The document lists form media types only when every body validator on the route has `forms: true`.

### Lists in a query or a form

A field that the schema declares as an array or a tuple gets a list, also when it is sent once:
`?tag=a` gives `['a']` to `z.object({ tag: z.array(z.string()) })`. A union of a list and something
else, such as `z.union([z.string(), z.array(z.string())])`, gets the list when the field is
repeated. The options of a top-level union of objects are read too. This holds for Zod 4 and Zod
Mini schemas, also through `.optional()`, `.default()` and similar wrappers, and for a JSON Schema
marked with `withJsonSchema`.

`z.preprocess(…, z.array(…))` hides the list, so its function gets what was sent: one text, or the
last value of a query. Declare the array directly. `ctx.query` does not change; it holds the last
value of each name, and `ctx.queries?.(name)` returns all of them.

### File fields

Install `zod` (`^4.6.6`) in applications that import `@setu-ts/validation-plugin/zod`. It is an
optional peer of validation-plugin, needed only by this subpath; the main entry still accepts
schemas through `safeParse` without importing Zod.

```typescript
import { z } from 'zod';
import { validateBody } from '@setu-ts/validation-plugin';
import { formFile } from '@setu-ts/validation-plugin/zod';

const body = validateBody(
  z.object({
    file: formFile({ mimeTypes: ['image/png', 'image/jpeg'], maxBytes: 1_000_000 }),
  }),
  { forms: true },
);

app.router.post('/uploads', {
  middleware: [body],
  handler: (ctx) => ctx.response.json({ filename: body.value(ctx).file.filename }),
});
```

`formFile(options?)` returns a Zod schema for one `FormFile` field. `mimeTypes`, when supplied, must
be non-empty and contain only `type/subtype` or `type/*` entries; entries are lower-cased.
`maxBytes` must be a positive safe integer. Invalid options throw `TypeError` when `formFile` is
called. Request validation reports these issues through the route's configured 400 error format:

- `Expected a file` when the value lacks the `FormFile` shape;
- `File type is not accepted` when the part's type is not a single valid media type or its essence
  matches no accepted entry — the client's type is not echoed;
- `File exceeds <maxBytes> bytes` when its parsed byte length exceeds the bound.

The checked media type is the part's `Content-Type` essence, trimmed and lower-cased with parameters
removed; a value with a comma or any character outside printable ASCII, or whose essence (as sent,
before lower-casing) is not one `type/subtype`, is refused rather than matched. It is
**client-supplied, never sniffed**, and the handler receives it as sent: never serve `file.mimeType`
back as a `Content-Type`. The `filename` is client-supplied too: never use it as a path or trust the
claimed type for a security decision. `maxBytes` runs after the whole body is parsed, so it is not a
DoS control; use the request-size bound `RuntimePlugin({ maxBodyBytes })`.

For several files, declare a list: `files: z.array(formFile())`. One file arrives as a list of one.

Stated limits: the session plugin's `_csrf` field reaches the schema, where a Zod object strips the
unknown key by default and `forbidNonWhitelisted` (or the schema's own `.strict()`) refuses it; and
an over-limit body answers `413` when `RuntimePlugin({ maxBodyBytes })` is set — previously such a
body answered `400` on a validated route.

### JSON fields

`formJson(schema)` from `@setu-ts/validation-plugin/zod` parses and documents a JSON part of a form
body. A string part (a multipart or urlencoded part) is parsed with `JSON.parse` and the result
validated with `schema`. A file part — a value with the parsed `FormFile` shape (`filename`,
`mimeType`, `data`) — is a JSON part only when its MIME essence, lower-cased with parameters dropped
and checked with the same rules `formFile` uses, is `application/json` or ends in `+json`; its bytes
are then decoded as UTF-8 with a fatal decoder (invalid bytes fail instead of becoming U+FFFD inside
the text) and parsed like a string part. A file part of any other MIME type fails the same way,
before its bytes are read. Any other non-string part (the same route's `application/json` arm, which
`forms: true` also accepts) is validated with `schema` directly. A parse failure is a single
`custom` issue on that field, `Expected a JSON value`, reported through the route's configured 400
error format. The handler receives the parsed object.

```typescript
import { z } from 'zod';
import { validateBody } from '@setu-ts/validation-plugin';
import { formJson } from '@setu-ts/validation-plugin/zod';

const body = validateBody(
  z.object({
    meta: formJson(z.object({ id: z.string() })),
  }),
  { forms: true },
);

app.router.post('/items', {
  middleware: [body],
  handler: (ctx) => ctx.response.json(body.value(ctx).meta.id),
});
```

The schema is branded with `withFormJsonMetadata` from `@setu-ts/common`; `@setu-ts/openapi-plugin`
reads the brand to document the part as the inner schema (not the wrapper's string input) and to add
`encoding: { [field]: { contentType: 'application/json' } }` to the multipart and urlencoded arms
(OpenAPI 3.1.1: `encoding` applies to both), so the wire and the document agree. A non-Zod argument
throws `TypeError` when `formJson` is called. A route that parses the string by hand keeps working.

## Headers

`validateHeaders` compares header names without regard to case: a schema key such as `X-Trace` gets
the value of `x-trace`, under the name you wrote.

## Options

| Option                 | Type                                                            | Default     | Description                                                     |
| ---------------------- | --------------------------------------------------------------- | ----------- | --------------------------------------------------------------- |
| `errorFormat`          | `'default' \| 'rfc9457' \| 'rfc7807' \| 'nestjs'` or a function | `'default'` | Shape of the error response. A formatter may return a promise.  |
| `maxErrors`            | `number`                                                        | `100`       | How many errors one answer lists; a whole number from 1.        |
| `whitelist`            | `boolean`                                                       | `false`     | Strip properties the schema does not declare (`.strip()`).      |
| `forbidNonWhitelisted` | `boolean`                                                       | `false`     | Reject unknown properties (`.strict()`); wins over `whitelist`. |

Whitelisting and strictness are applied **once per middleware at registration time**, not per
request.

## Error formats

`rfc9457Formatter` emits [RFC 9457](https://www.rfc-editor.org/rfc/rfc9457.html) Problem Details
(carrying `detail`, never `message`); `nestjsFormatter` emits the `'nestjs'` shape
(`{ statusCode, message: string[], error, errors }`, where `errors` lists each issue as
`{ field, message, code?, location }`). The middleware helpers and the service both honour the
plugin's configured `errorFormat` — there is one implementation behind both entry points. A custom
formatter may return a promise; the middleware awaits it. `BuiltInErrorFormatter` names a formatter
that answers at once.

Every entry of `errors` in the built-in formats carries `location`, the part of the request it is
about: `body`, `query`, `params`, `headers` or `cookies`. An answer lists the first 100 errors, or
`maxErrors`; the count in its text is the total, and `omittedErrors` says how many it leaves out. A
`field` longer than 1,000 characters is cut. A formatter of your own gets the same list, and both
values as its third argument, `ValidationErrorInfo` (`{ location, omitted }`). `service.validate()`
returns every error.

A validation failure carries an `errors` extension member, so it is a distinct problem type with a
concrete `type` URI rather than the `about:blank` that `@setu-ts/exceptions` emits for status-only
problems. Both packages spell that URI `https://setu-ts.dev/errors/validation`.

> **`'rfc7807'` is deprecated.** RFC 7807 was obsoleted by RFC 9457 in July 2023. Here the alias is
> bound to the **same formatter**, so the emitted body is byte-identical and migrating changes
> nothing on the wire. Removal is scheduled for v1.0.0.

## The schema also documents the route

Every middleware this package produces — the five `validateXxx` helpers and
`IValidationService.middleware(schema, target)` alike — is branded with `RouteValidationMetadata`
from `@setu-ts/common`, carrying its target and the schema itself.

`@setu-ts/openapi-plugin` reads that brand, so a route carrying `validateBody(schema)` is documented
with a matching `requestBody` and needs no second declaration in `schema.body`. Neither package
imports the other; the `Symbol.for`-keyed brand in `common` is the whole channel.

The brand is a description, not a mechanism: it is symbol-keyed and non-enumerable, the middleware's
identity and behaviour are unchanged, and removing it would change nothing this package does.

## Enforcing declared JSON responses

This plugin also provides `CAPABILITIES.RESPONSE_SCHEMA`. The kernel refuses a parseable response
declaration without a provider. The plugin uses the parsed value for JSON at the declared status. A
schema mismatch becomes a server error. When the route declares a 2xx status and has an enforced
schema, declare every 2xx status the route serves with `json()`.

Top-level objects with a supported strip operation lose extra fields. Nested schemas keep their own
policy, and a top-level union or transform can retain extra fields. Framework error JSON bypasses
the shaper. For documentation alone use a branded JSON Schema or documentation metadata.

## Exports

### `@setu-ts/validation-plugin`

| Export                       | Kind      |
| ---------------------------- | --------- |
| `createSanitizer`            | function  |
| `createValidationMiddleware` | function  |
| `defaultFormatter`           | function  |
| `nestjsFormatter`            | function  |
| `resolveFormatter`           | function  |
| `rfc9457Formatter`           | function  |
| `sanitize`                   | function  |
| `validateBody`               | function  |
| `validateCookies`            | function  |
| `validateHeaders`            | function  |
| `validateParams`             | function  |
| `validateQuery`              | function  |
| `ValidationPlugin`           | function  |
| `ValidationService`          | class     |
| `rfc7807Formatter`           | const     |
| `FormattedError`             | interface |
| `FormatValidationErrors`     | interface |
| `SanitizationRules`          | interface |
| `ValidationErrorInfo`        | interface |
| `ValidationPluginOptions`    | interface |
| `BuiltInErrorFormatter`      | type      |
| `ErrorFormat`                | type      |
| `ValidatedOutput`            | type      |
| `ValidationErrorFormatter`   | type      |
| `ValidatorMiddleware`        | type      |

### `@setu-ts/validation-plugin/zod`

| Export            | Kind      |
| ----------------- | --------- |
| `formFile`        | function  |
| `formJson`        | function  |
| `FormFileOptions` | interface |

Generated from the package barrel by `pnpm run docs:exports`; `pnpm run check:docs` fails when it
drifts.

## Full API

Every export and option is documented in
[PUBLIC_API.md](https://github.com/setu-ts/setu-ts/blob/main/PUBLIC_API.md#validationplugin-setu-tsvalidation-plugin).
