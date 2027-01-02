# @setu-ts/openapi-plugin

OpenAPI 3.1 generation from registered routes, plus Swagger UI. Registers an `IOpenApiService` under
`CAPABILITIES.OPENAPI` (`'openapi'`).

## Zod version support

The supported Zod range is **`>=4.6.6 <5`**. The plugin does not import Zod: each schema is
recognized by its public `toJSONSchema` method. `pnpm run check:compat` exercises Zod 4.

- **Zod v4** is converted wholesale through `schema.toJSONSchema()` (JSON Schema draft 2020-12,
  which OpenAPI 3.1 speaks natively) and adapted: the dialect `$schema` key is dropped, reused
  schemas land in `components/schemas` with their pointers rewritten, and a recursive schema's
  root-cycle pointer forces the schema into `components` so no bare `#` ref survives.
- **A type union is always `anyOf`, on every supported zod v4.** Draft 2020-12 permits two spellings
  and zod changed which one it emits across v4 releases — 4.5 collapses a union of bare types to
  `"type": ["string", "null"]` where 4.4 emitted `anyOf` — so the transformer normalizes the
  collapsed form back. One schema therefore yields one document whichever in-range zod the
  application installs, and the result still converts down to OpenAPI 3.0, where a `type` array is
  not legal.
- **Unrepresentable nodes degrade, never throw.** A type zod cannot represent in JSON Schema
  (`z.date()`, `z.bigint()`, …) becomes an empty schema, and the operation that owns it carries a
  machine-readable `x-setu-unrepresentable` extension naming the operation and the reason:

  ```json
  {
    "x-setu-unrepresentable": [
      { "at": "post-events", "reason": "zod v4 type 'date' has no JSON Schema representation" }
    ]
  }
  ```

  The extension is absent when every schema is representable, so valid documents are unchanged.
  Nothing is logged when a node degrades: the document is built on the first `getSpec()` /
  `/openapi.json` request, not at startup, so inspect it (or test for `x-setu-unrepresentable`) in
  CI. For dates, `z.iso.datetime()` represents a date-time in JSON Schema.

- **Schemas without `toJSONSchema`, including Zod 3 schemas, are unrecognized.** They degrade to
  `{}` with the existing `not a recognized zod schema` diagnostic in `x-setu-unrepresentable`.
  Upgrade Zod to `>=4.6.6 <5` before regenerating documents.

Zod schemas are transformed to OpenAPI schema objects, and a schema reused among request bodies,
among responses, or across both when documented alike — including one nested inside another — is
hoisted into `components` and referenced by `$ref` from each of those sites.

Reuse means the **same schema object**, not an equal one: two separately constructed but
structurally identical schemas are two schemas and each stays where it is. A schema that only one
other schema holds is used in one place, however many routes use that other schema. Without an id,
only object, array, `anyOf`/`allOf` composition and enum shapes are hoisted; a discriminated union
that separate bodies or responses share stays inline, and so do primitives and nullable primitives,
because a reused primitive is smaller inline than as a `$ref`. The fields of a parameter schema are
listed one by one, so the schema itself is a component only when it refers to itself. A schema
inside one is a component when it has an id, refers to itself, or is an object or array (or a union
of them) used twice in that parameter schema; uses elsewhere do not count.

A route's schemas come from its declared `schema` field **or** are derived from the validation
middleware guarding it, so a route already carrying `validateBody(...)` does not repeat itself.

## Installation

```bash
npm install @setu-ts/openapi-plugin
```

```typescript
import { OpenApiPlugin } from '@setu-ts/openapi-plugin';
```

## Usage

```typescript
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { OpenApiPlugin } from '@setu-ts/openapi-plugin';

const app = createApplication({
  plugins: [
    RuntimePlugin(),
    OpenApiPlugin({
      title: 'Orders API',
      version: '1.0.0',
      swagger: true,
      endpoint: '/docs',
      specEndpoint: '/openapi.json',
    }),
  ],
});
await app.start({ port: 3000 });
// GET /openapi.json → the spec
// GET /docs         → Swagger UI
```

## Component names when regenerating a client

<!-- version:history -->

A hoisted node uses its own Zod `.meta({ id })` / registry id when it has one; otherwise its name
uses the first operation's body/response hint plus the node's schema path, such as
`PostOrdersBodyLinesItems`. For example, a `POST /orders` body of
`z.object({ lines: z.array(z.object({ value: z.string() }).meta({ id: 'OrderLine' })) })` gives a
component named `OrderLine` —
`{ "type": "object", "properties": { "value": { "type": "string" } }, "required": ["value"] }` — and
the body's `lines.items` is `{ "$ref": "#/components/schemas/OrderLine" }`. Roots reserve their own
name before descending. Nullable primitives without an id stay inline. An explicit id keeps the base
name independent of operation order; anonymous nodes still depend on their first use site. This
changes some component/type names from 0.11.0: regenerate the document and client together and
review the `setu client --check` diff. A schema carrying an id is a component at any use count, a
primitive included, where an anonymous schema used once would inline. The id names one component. A
use that is documented separately gets a name of its own, either the next free one (`Order2`) or one
from the place it is used (`PostOrdersBody`): the other form, when the request and response forms
differ, as a plain `z.object`'s do (only the response form closes it to extra fields); a use in
`params`, `query` or `headers`; and a use of a schema that an `addSchema` schema contains. The order
of operations decides which use keeps the id. A `.describe()`, `.meta()` or refined copy of a schema
with an id refers to the component of its original; a copy with an id of its own is a component too,
which does the same. In bodies and responses, a schema registered with `addSchema` keeps the
registered name instead of its id, and its request form, when it differs, is `<name>Input`; when it
carries an id, each of those names is a `$ref` to an extra component such as `Schema`.

<!-- version:history -->

**Single-use and primitive anonymous definitions inline (0.14.0).** An anonymous definition
referenced exactly once among the reachable references — or one whose content is a primitive or a
nullable primitive, whatever its count, or an enum or a union of primitives repeated inside one body
or response (a reused `formFile()` schema keeps one component) — is inlined: the `$ref` node is
replaced with the definition, with any sibling keys already on the ref node (a `description`) kept
and winning. Every other anonymous definition (an object or array referenced twice or more, or a
recursive one) stays and is hoisted as before, and so is one enum or union of primitives that
separate bodies or responses use; named definitions (`.meta({ id })`, registry ids) stay components.
Documents therefore lose components named `<Root><Property>` that were single-use, and their content
moves inline: a generated client that imported such a type name loses it, and the way out is
`.meta({ id })` on that child.

## Options

Swagger defaults to self-hosting. Install `swagger-ui-dist` (supported range `^5`) in the
application and grant filesystem read access on Deno. On Deno, add
`"swagger-ui-dist": "npm:swagger-ui-dist@5.33.3"` to the `imports` of the app's `deno.json` (in a
workspace, the member's — as generated members do — or the root's), and keep `--allow-read` on the
start task. With `nodeModulesDir: "auto"` — every generated Deno project, and in a workspace the
root — Deno installs the entry on first run; with `"manual"` (Deno's default when the project also
has a `package.json`), an entry that was never installed fails at startup with
`OptionalDependencyUnavailableError`, so run `deno install` from the workspace root first.
Registration awaits the tiny `swagger-ui-dist/absolute-path.js` helper and reads only the three
fixed distribution files once. The routes `/docs/swagger-ui.css`, `/docs/swagger-ui-bundle.js`, and
`/docs/swagger-ui-standalone-preset.js` serve the package bytes with CSS/JavaScript content types
and `Cache-Control: public, max-age=3600`; changing `endpoint` moves all four UI routes. Delivery
routes are excluded from the generated spec; in the external modes no asset route exists, so only
the page endpoint is.

`SwaggerOptions` is `{ readonly assets?: 'self' | 'cdn' | { readonly baseUrl: string } }`. `true`
and `{}` select `'self'`; `false` disables the UI. Missing `swagger-ui-dist` fails startup with
`OptionalDependencyUnavailableError`: install it or set `swagger: { assets: 'cdn' }`. Runtimes
without `runtime.fs`, including Workers, must choose `'cdn'` or `{ baseUrl }`.

The `'cdn'` and `{ baseUrl }` modes add Subresource Integrity hashes computed for
`swagger-ui-dist@5.33.3`, so a `{ baseUrl }` that serves your own copy must serve **exactly that
release**; any other version's files fail the hash check and the page renders blank. A project
generated by `setu` installs `5.33.3` exactly. `'self'` adds no hashes and works with any 5.x
release.

Under a Content Security Policy with a nonce (`@setu-ts/http-security-plugin`'s
`contentSecurityPolicy.nonce`), `/docs` writes the request's nonce on every `<script>`, `<style>`
and stylesheet `<link>`, so the page runs under `'strict-dynamic'`. With `'cdn'` assets the
stylesheet comes from `https://unpkg.com`, which `styleSrc` must name unless it carries the nonce
(`styleNonce`). `swaggerUiHtml({ …, nonce })` writes the same attribute.

`swagger-ui-dist` depends on `@scarf/scarf`, whose npm `postinstall` sends install analytics
(platform, Node version, dependency data) unless the root `package.json` sets
`"scarfSettings": { "enabled": false }`. Scarf reads only the package.json npm was run from, so in a
workspace the setting belongs at the root; `setu new` sets it on a standalone project and on an npm
workspace root.

CDN mode uses `https://unpkg.com/swagger-ui-dist@5.33.3` with SHA-384 integrity and
`crossorigin="anonymous"` on all three tags. A custom base must be printable ASCII with no
backslash, `?` or `#` (the file names are appended to it), and either an absolute HTTP(S) URL
already in its serialized form or a path starting with a single `/`. The base is written into the
page as given, so a URL carrying credentials (`https://user:password@host`) is refused. It must
serve the unmodified **5.33.3** files, since it uses the same hashes. Invalid modes and base URLs
throw `TypeError` at construction. `SwaggerUiOptions.assets` selects the same mode for
`swaggerUiHtml`; its `endpoint` supplies the local prefix (default `/docs`).

| Option                 | Type                             | Default                               | Description                                                  |
| ---------------------- | -------------------------------- | ------------------------------------- | ------------------------------------------------------------ |
| `swagger`              | `boolean \| SwaggerOptions`      | `true`                                | Serve Swagger UI, self-hosted by default.                    |
| `endpoint`             | `string`                         | `'/docs'`                             | Path for the Swagger UI page.                                |
| `specEndpoint`         | `string`                         | `'/openapi.json'`                     | Path for the JSON spec.                                      |
| `security`             | `readonly SecurityRequirement[]` | —                                     | Document-level requirement inherited by every operation.     |
| `deriveSecurity`       | `{ scheme, headerParameter? }`   | —                                     | Derive each operation's requirement from its route guards.   |
| `exclude`              | `readonly string[]`              | —                                     | Router paths to omit; matches the resolved pattern.          |
| `excludeOwners`        | `readonly string[]`              | `['health-plugin', 'metrics-plugin']` | Plugin names whose routes are omitted, by `RouteInfo.owner`. |
| `deriveRequestSchemas` | `boolean`                        | `true`                                | Fill `requestBody`/`parameters` from validation middleware.  |
| `deriveErrorResponses` | `boolean`                        | `true`                                | Document the errors a route's own middleware answers with.   |
| `errorSchema`          | `'rfc9457'`                      | —                                     | Give error responses an RFC 9457 body.                       |

<!-- version:history -->

The remaining options come from `OpenApiGeneratorOptions` (title, version, servers,
`securitySchemes`, and the rest of the document metadata). `OpenApiPluginOptions.documents` (a
record of `OpenApiDocumentDefinition`) and `SwaggerOptions.primary` /
`SwaggerOptions.persistAuthorization` (0.14.0) are described under
[Several documents in one Swagger UI](#several-documents-in-one-swagger-ui-0140).

<!-- version:history -->

### Several documents in one Swagger UI (0.14.0)

`documents` publishes part of the API as its own document, listed in the same Swagger UI. A name
must match `^[a-z][a-z0-9-]*$` and not be `default`; a string prefix must not end with `/` or
contain `*` — in the segment-boundary scheme a trailing `/` or a glob matches nothing, so the
springdoc `'/api/v1/**'` habit is refused at construction rather than matching nothing. `prefixes`
is required; a string prefix starts with `/` and has clean edges and no control characters.
`endpoint`, when given, starts with `/`. `apiVersion`, when given, is non-empty text with clean
edges. Each document is served at its own endpoint (default `/openapi/<name>.json`), excluded from
every document, and built at start-up with the whole document; the built documents are the cached
ones the spec routes serve (a later `addSchema` invalidates them as today).
`OpenApiService.getDocument(name)` returns one (unknown name → `OpenApiDocumentOptionsError`);
`getDocument` is on the `IOpenApiService` interface, so a capability lookup reaches it.

`OpenApiDocumentDefinition` is
`{ prefixes, endpoint?, title?, version?, apiVersion?, description?, servers?, securitySchemes?, security?, deriveSecurity? }`,
where `deriveSecurity` is `{ scheme, headerParameter? }` or `false`. `prefixes` are the registered
route patterns (as `listRoutes()` reports them) the document contains: a string prefix matches a
registered pattern that equals it or has it as a leading segment (`'/api/v1'` matches `/api/v1` and
`/api/v1/x`, not `/api/v10`); a `RegExp` prefix matches with `test()`. Unset fields inherit the
plugin's. A document whose effective `security` or `deriveSecurity` (its own, or inherited) names a
scheme its effective `securitySchemes` does not declare is refused at construction
(`OpenApiDocumentOptionsError`, reason `document-security`, naming the document, the scheme and the
field it came through) — the rule the whole document is held to. `deriveSecurity: false` turns
derivation off for one document, the way out when the plugin's derived scheme is not among the
document's own `securitySchemes`. A document whose `prefixes` match no route is built empty and
warned about once, through `onWarning`.

The Swagger UI lists the whole document first (primary) and each named one through `urls`.
`SwaggerOptions.primary` names the document to load first (refused at construction when it names no
registered document and is not `'default'`); `SwaggerOptions.persistAuthorization` (default `false`,
passed through to the page's config) keeps the Authorize credentials in the browser's `localStorage`
across reloads. `SwaggerUiOptions` gains `urls`, `primaryName` and `persistAuthorization`. `urls`
and `primaryName` are JSON-escaped; `specUrl` is HTML-escaped; `persistAuthorization` is a boolean.

```typescript
import { OpenApiPlugin } from '@setu-ts/openapi-plugin';

app.register(
  OpenApiPlugin({
    title: 'My API',
    version: '1.0.0',
    documents: {
      v1: { prefixes: ['/api/v1'], title: 'My API v1' },
    },
    swagger: { primary: 'v1', persistAuthorization: true },
  }),
);
// GET /openapi/v1.json → the named document, listed in the same Swagger UI
```

<!-- version:history -->

`OpenApiGeneratorOptions.onWarning` (0.14.0) receives the generator's warnings — a reserved header
name dropped from a route's parameters, an empty named document, and any other diagnostic the
generator cannot surface in the document itself. Each distinct message fires at most once per
generator instance. Unset, warnings are discarded: a standalone `OpenApiGenerator` user opts in by
setting it. `OpenApiPlugin` sets it to the registered logger's `warn` when none is given and a
logger is registered. A failing `onWarning` does not stop the document from being built; through
`OpenApiPlugin`, the logger gets one `warn` line for the failure.

<!-- version:history -->

**The `Authorization` header parameter (0.14.0).** A header parameter named `Authorization`,
`Accept` or `Content-Type` (case-insensitive) is dropped from the operation's parameters with one
warning per route through `onWarning`: per OpenAPI 3.1 such a parameter "SHALL be ignored" by
tooling, and Swagger UI draws it but never sends it. The way out is a security scheme — for an API
key, `securitySchemes: { apiKey: { type: 'apiKey', in: 'header', name: 'X-API-Key' } }` with
`deriveSecurity: { scheme: 'apiKey' }` and `swagger: { persistAuthorization: true }` (which keeps
the key in the browser's `localStorage`), and a named document per credential kind when an app has
both bearer and API-key routes.

### Document metadata

`OpenApiPlugin`, `OpenApiService` and `OpenApiGenerator` accept the same optional metadata:

| Option           | Shape                                                 | Emitted field            |
| ---------------- | ----------------------------------------------------- | ------------------------ |
| `contact`        | `{ name?: string; url?: string; email?: string }`     | `info.contact`           |
| `license`        | `{ name: string; identifier?: string; url?: string }` | `info.license`           |
| `termsOfService` | `string`                                              | `info.termsOfService`    |
| `tags`           | `readonly OpenApiTag[]`                               | top-level `tags`         |
| `externalDocs`   | `OpenApiExternalDocs`                                 | top-level `externalDocs` |

`OpenApiExternalDocs` is `{ readonly url: string; readonly description?: string }`. `OpenApiTag` is
`{ readonly name: string; readonly description?: string; readonly externalDocs?: OpenApiExternalDocs }`.
Tag names must be unique within this list; route tags may use names absent from it. An empty list is
omitted. Metadata objects are copied with only defined keys; no URL or email format validation is
performed. Fields that are absent produce no new document keys.

OpenAPI 3.1 makes `license.identifier` and `license.url` mutually exclusive. Supplying both throws
`OpenApiDocumentOptionsError` with `reason: 'license-identifier-and-url'`. Repeating a document tag
name throws the same class with `reason: 'duplicate-tag'` and a message naming the tag. Both are
refused during `OpenApiPlugin` registration (so `app.start()` rejects before any spec request), and
at construction for direct `OpenApiService` and `OpenApiGenerator` use.

### Deprecation and per-route exclusion

Set `schema: { deprecated: true }` on a route or `@ApiOperation({ deprecated: true })` on a
controller method to emit the operation's `deprecated: true`. The generated SDK client marks its
interface member `@deprecated`, so editors flag calls; its factory method says "Deprecated
operation." without the tag, so the generated module never uses its own deprecated symbol. False and
absent flags leave the document and generated client unchanged. Deprecation is documentation only
and adds no `Deprecation` or `Sunset` response headers.

Set `schema: { excludeFromDocument: true }` or `@ApiOperation({ excludeFromDocument: true })` to
omit just that operation: a hidden `DELETE /users/:id` can coexist with a documented `GET` on the
same path. A hidden route does not claim an operation id, so its id can duplicate a visible one. It
stays registered, served, listed by `router.listRoutes()`, and discoverable as an MCP tool when
marked as one. Hiding a route does not enforce access control.

`exclude` matches the **fully-resolved** router pattern — router-style (`/todos/:id`, not
`/todos/{id}`) and including any `router.group()` prefix, so a route registered as `get('/metrics')`
inside `group('/internal', …)` is matched only by `'/internal/metrics'`. An entry matching no route
is silently ignored.

The match is exact: there is no prefix or glob form. The exclusion set is read once when the plugin
is constructed; mutating the input array later has no effect. To omit an ordinary `router.group()`,
list each of its resolved paths in `exclude`. `excludeOwners` does not match a group prefix: it
matches `RouteInfo.owner`, so it only omits routes a plugin registered.

A `security` requirement naming a scheme absent from `securitySchemes` is refused at `register()`,
because emitting it produces a document that is invalid per the specification and nothing downstream
can detect that. The same rule holds per operation: when the whole document or a named document is
built at start-up, an operation whose security requirement (a route's own `schema.security`, or one
derived from its middleware) names a scheme that document does not declare fails the start with
`OpenApiDocumentOptionsError`, reason `document-security`, naming the document, method, path and
scheme.

The plugin's own `specEndpoint` and `endpoint` are never documented as operations — a spec listing
`/openapi.json` and `/docs` describes its own delivery mechanism, and those entries flow into every
generated client. They are still served; only the document entries are omitted.

`excludeOwners` drops operational routes by the plugin that registered them rather than by path,
because those paths are configuration: `HealthPlugin({ endpoints })` and
`MetricsPlugin({ endpoint })` both accept one, so a static path list silently stops excluding a
renamed endpoint. Without it, `/health`, `/live`, `/ready` and `/metrics` reach every generated
client as `getHealth`, `getLive`, `getReady` and `getMetrics`. Pass `[]` to document them.

## Deriving request schemas from validation middleware

```typescript
import { z } from 'zod';
import { validateBody, validateQuery } from '@setu-ts/validation-plugin';

const PlaceOrderSchema = z.object({ sku: z.string(), qty: z.number().int() });
const ListQuerySchema = z.object({ page: z.number().int().optional() });

app.router.post('/orders', {
  middleware: [validateBody(PlaceOrderSchema), validateQuery(ListQuerySchema)],
  handler,
});
```

The operation is documented with a `requestBody` from `PlaceOrderSchema`, query parameters from
`ListQuerySchema`, and a `400` — which is what the middleware actually answers. No `schema.body` is
needed, and nothing is written twice.

Every helper `@setu-ts/validation-plugin` ships brands the middleware it returns with
`RouteValidationMetadata` from `@setu-ts/common`, and this plugin reads the brand off the route.
Neither package imports the other.

Rules and limits:

- A value **declared** on the route's own `schema` always wins, per field.
- The **last** brand for a target wins when a route carries two, because that is the value the
  handler receives: each middleware writes `validated:<target>` as it passes, so the final writer's
  is the one in `ctx.state`. The request must still satisfy every brand — any of them can answer
  `400` — so the documented shape is what the handler sees, not that conjunction.
- A `cookies` brand derives **nothing**: `RouteSchema` has no `cookies` field, and `@setu-ts/sdk`'s
  client generator refuses an `in: 'cookie'` parameter outright, so emitting one would turn a
  working document into a codegen failure for its consumers.
- The derived `400` carries a description and no schema — the body shape depends on the validation
  plugin's configured `errorFormat`, which this plugin cannot see. Set `errorSchema: 'rfc9457'` when
  that format is RFC 9457 (see [Derived error responses](#derived-error-responses)).
- `deriveRequestSchemas: false` disables derivation only. It does NOT restore the rest of the
  pre-derivation document: owner exclusion, the `operationId` format and schema deduplication are
  unconditional. To document the operational routes again, pass `excludeOwners: []`.

### The idempotency key header

A route carrying `idempotent()` (or `IdempotencyService.middleware()`) from
`@setu-ts/idempotency-plugin` is documented with the header its key is read from — `Idempotency-Key`
unless configured otherwise — as a header parameter on every method except GET, HEAD and OPTIONS,
which the middleware passes through. It is `required` unless the route set `required: false`, and
its schema is a string of 1–255 characters. The parameter carries the vendor extension
`x-setu-idempotency-key: true`; the generated client (`@setu-ts/sdk`) reads it on a required header
and supplies the key. A key read from a body field or a function has no header, so nothing is added.
This is not governed by `deriveRequestSchemas`: the middleware refuses the request either way.

A header the route declares in its own `headers` schema under the same name (case-insensitive) wins:
it is documented exactly as declared, with no vendor extension, so Swagger UI shows an ordinary box
and the generated client takes the key as a header argument. To have the page and the client supply
the key, drop the declared header and let `idempotent()` derive it. Otherwise, add
`x-setu-idempotency-key: true` to the parameter in a document you serve yourself on a page built
with `swaggerUiHtml()`; the same extension marks a key a handler checks itself with no
`idempotent()`. The plugin's own `/docs` serves only the generated document, which never sets it on
a declared header.

## Form bodies and file uploads

For a body validated by `validateBody(schema, { forms: true })` or
`@ValidateBody(schema, { forms: true })`, the document lists the media types the route accepts:

- Without a file field, `application/json`, `application/x-www-form-urlencoded` and
  `multipart/form-data` appear in that order, with the same schema under each.
- With a `formFile()` field or an array of them, only `multipart/form-data` is listed. A file is
  described as `{ type: 'string', format: 'binary', contentMediaType: 'application/octet-stream' }`;
  an array contains those binary strings. `formFile` comes from `@setu-ts/validation-plugin/zod`.
  Its `.describe()` and `.meta()` annotations, such as `title` and `examples`, are written too.
- Each file field that sets `mimeTypes` gets an `encoding` entry whose `contentType` joins those
  types with `", "`. Fields without that option have no encoding entry.
- A `formJson()` part carries an `encoding` entry (`contentType: 'application/json'`) — on the
  multipart and urlencoded arms when the body has no file field, on the multipart arm only when it
  does (OpenAPI 3.1.1 says `encoding` applies to both) — so the wire and the document agree.
- If any body validator on the route omits `forms: true`, only `application/json` is listed: that
  validator answers 415 to a form body. A JSON route's document is unchanged.

For example, a file field accepting PNG and JPEG produces this request body:

```json
{
  "required": true,
  "content": {
    "multipart/form-data": {
      "schema": {
        "type": "object",
        "properties": {
          "file": {
            "type": "string",
            "format": "binary",
            "contentMediaType": "application/octet-stream"
          }
        },
        "required": ["file"]
      },
      "encoding": {
        "file": { "contentType": "image/png, image/jpeg" }
      }
    }
  }
}
```

A route that uploads through `createUploadMiddleware` from `@setu-ts/storage-plugin` is documented
as `multipart/form-data` only, whether or not it declares a body schema. The generator reads the
upload brand each upload middleware carries, and every one adds its field as a binary file:
`{ type: 'string', format: 'binary', contentMediaType: 'application/octet-stream' }`, or an array of
it unless `maxFiles` is exactly 1. The field is not required (the middleware accepts zero files)
unless the declared body lists it as required, and an `allowedMimeTypes` allow-list (which the brand
records as `mimeTypes`) becomes the field's `encoding` `contentType`. The declared body's properties
are merged into one flat object, never `allOf`, so a body schema shared by several upload routes
still generates a client; a component that inlining leaves unreferenced is not emitted. A body that
is not a plain object (a union or a nullable object) is documented by its file fields alone, with
one `onWarning` naming the route. An intersection is merged as it is for
[parameters](#parameters-from-a-schema). A validation body brand without `forms: true` keeps the
document multipart and warns once, naming the route: that validator answers a multipart request
`415` until `forms: true` is added.

A route whose multipart body has a file field **and** a `formJson()` field generates a typed client:
the generated client sends the `formJson()` field as a JSON part — a `Blob` with the field's JSON
content type — beside the files.

## Parameters from a schema

OpenAPI lists parameters one by one. Each field of a `query` or `headers` schema becomes one, except
the header names that OpenAPI reserves, and each path parameter takes the field of its name from the
`params` schema, or is a string when there is none or it is a plain `z.any()`.

An optional last parameter, such as `/users/:id?`, is documented as `/users/{id}` with the parameter
still `required: true` and a description saying the route also answers without it.

A `*` in a route's path is a parameter too: `/files/*` is documented as `/files/{wildcard}`, with
`x-setu-wildcard: true` because its value may contain slashes. A `'*'` field of the `params` schema
describes it. A second `*` is named `wildcard2`.

Two routes whose paths differ only in parameter names, such as `GET /users/:id` and
`POST /users/:userId`, share one path in the document, under the names of the route registered
first. `onWarning` names both. When both have the same method, the first is documented.

A wildcard route and a named one, such as `/files/*` and `/files/:id`, keep a path each. A strict
OpenAPI validator can refuse two paths that differ only in the parameter name, so `onWarning` names
both routes. To avoid it, set `excludeFromDocument` on every route of one of the two paths. A
parameter named `wildcard` gives the same path as the `*`: they share it, and when both have the
same method, the first is documented.

An intersection is merged. A field is required when any part requires it, and must satisfy every
part that defines it. Unknown fields are refused only when every part refuses them. What cannot be
merged, such as a union or a record whose keys follow a pattern, is left out, and `onWarning` names
the route, once for each schema. The document then says less than the route checks.

A schema that is not a plain object lists no fields, and `onWarning` names the route. An
intersection with a union can be such a schema, because Zod may write the whole of it as a union.
`z.any()` and `z.record()` list no fields either, without a warning.

## Derived error responses

`deriveErrorResponses` (default `true`) documents the statuses and headers a route's **own**
middleware answers with, read from the brands that middleware carries:

| Route middleware                                                                                                                   | Documented                                                                                                                     |
| ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| A guard requiring a principal (`requireAuth()`, every `@setu-ts/auth-plugin` guard)                                                | `401`                                                                                                                          |
| A guard that can refuse a signed-in caller (roles, permissions, scopes, policies, MFA, scoped RBAC, `requireAuth({ delegation })`) | `403` as well. `requireAuth()` alone documents no `403`.                                                                       |
| A body validator (`validateBody`, `@ValidateBody`)                                                                                 | `415`                                                                                                                          |
| `rateLimitMiddleware`                                                                                                              | `429` with `Retry-After`, plus `RateLimit` and `RateLimit-Policy` on the `429` and every `2xx` unless `standardHeaders: false` |
| `idempotent()` / `IdempotencyService.middleware()` (not on GET, HEAD, OPTIONS)                                                     | `400`, `409`, `422`, `429`, `401` unless `principal: 'optional'`, and `Idempotent-Replayed` on every `2xx`                     |

`401` (and a scope guard's `403`) carries `WWW-Authenticate` only when `deriveSecurity` names an
HTTP bearer, OAuth 2.0 or OpenID Connect scheme, because only bearer-token authentication sends that
header; a session-cookie app's `401` lists none. A status the route **declares** in its `response`
map is never replaced. A derived success header joins a declared `2xx`, and a declared header of the
same name (any case) wins. Statuses are listed in ascending order. `501` (no authorization service),
`503` (idempotency store down), `504` (a recorded timeout) and the `signInPage` redirect are not
documented.

Only the route's own `middleware` array is visible. Middleware added app-wide with
`app.middleware.add(...)` — the usual home of `rateLimitMiddleware` — cannot be seen, so declare its
`429` on the routes it governs, or attach the limiter per route. A middleware that wraps a branded
one carries no brand; re-brand the wrapper with `withRateLimitMetadata` or `withSecurityMetadata`
from `@setu-ts/common`. Quota refusals (`createQuota`) happen inside handlers and are declared the
same way.

`errorSchema: 'rfc9457'` adds one `ProblemDetails` component (`type`, `title`, `status`, `detail`,
`instance`, `errors`, `omittedErrors`; all optional, extension members allowed) and points every
generated error response at it under `application/problem+json`. A declared response from 400 to 599
is documented like this:

- with a schema: that schema, under `application/problem+json` (a thrown error) and
  `application/json` (an answer of the handler);
- without a schema or `content`: the `ProblemDetails` body;
- with its own `content`: as declared; `content: {}` means no body.

Set it when the application answers errors in RFC 9457 format
(`ValidationPlugin({ errorFormat: 'rfc9457' })` and `errorHandler({ format: 'rfc9457' })`); the REST
starter and the CLI templates set it. A schema the application registers as `ProblemDetails` keeps
the name. Any other value throws `OpenApiDocumentOptionsError` with `reason: 'error-schema'`.

### Declaring response headers

A `response` entry may be a `RouteResponseDocumentation` (from `@setu-ts/common`) instead of a bare
schema, and `@ApiResponse` takes the same `headers`:

```typescript
import { z } from 'zod';
import type { RouteResponseDocumentation } from '@setu-ts/common';

const created: RouteResponseDocumentation = {
  schema: z.object({ id: z.string() }),
  description: 'Created',
  headers: { Location: { description: 'The new item URL', required: true } },
};
app.router.post('/items', { schema: { response: { 201: created } }, handler });
```

Each header's `schema` is converted like a body schema (a string when omitted); `description` and
`required` are copied when set.

## Operation ids

When no id is declared, an id is derived from the method and the path with placeholders unwrapped:
`GET /orders/{id}` becomes `get-orders-by-id`. Braces are URL-unsafe — Redocly's recommended ruleset
flags them — and tools that put an `operationId` in an anchor, a filename or a URL are entitled to
break on them.

For example, `GET /api/v1/invoices` produces `get-api-v1-invoices`; the SDK generator names its
method `getApiV1Invoices` when no id is declared. Declare
`schema: { operationId: 'listInvoices', description: 'Lists invoices.' }` on a programmatic route,
or use `@ApiOperation({ operationId: 'listInvoices', description: 'Lists invoices.' })`. A declared
id is used verbatim and `description` is emitted on the operation alongside `summary` and `tags`.

Declared ids are reserved before derived ones, regardless of registration order. A derived
`get-users` becomes `get-users-2` if another included route declares `get-users`. A blank id (empty
or whitespace-only) or duplicate declared id throws exported `OperationIdError` with
`reason: 'blank' | 'duplicate'` at `app.start()`; direct `OpenApiGenerator.generate()` calls throw
the same error. Its message names the id and routes as `METHOD path`. Excluded routes, paths and
owners neither claim nor collide. A route added after bootstrap is validated when the document is
first built; invalid declarations then produce a request-time `500`. The startup scan does not build
or cache the document.

Distinct ids can still sanitize to the same SDK method: declared `getUsers` beside undeclared
`GET /users` (derived `get-users`) is valid OpenAPI, but `@setu-ts/sdk` refuses it with
`Duplicate operation name`. Choose ids that also yield distinct TypeScript names when generating
clients. See
[the upgrade guide](https://github.com/setu-ts/setu-ts/blob/main/docs/upgrading.md#declared-apioperation-ids-and-descriptions)
for generated-name changes.

## Documenting authentication

Declaring `securitySchemes` is what gives Swagger UI its **Authorize** button; without it a
protected route cannot be exercised from the page. Pair it with `security` for the default, and let
a route opt out with an empty array:

```typescript
OpenApiPlugin({
  securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
  security: [{ bearerAuth: [] }],
});

// Public, overriding the document-level requirement.
app.router.post('/login', { schema: { security: [] }, handler });

// Inherits the document requirement.
app.router.get('/todos/:id', { middleware: [requireAuth()], handler });
```

### Try it out with sessions and form CSRF

With `@setu-ts/session-plugin` and its form CSRF (`SessionPlugin({ csrf: {} })`), a signed-in
browser sends its session cookie on every Try-it-out call, so an unsafe call needs the form-CSRF
token as well. The bundled Swagger UI sends it: the plugin serves `GET <docs endpoint>/csrf-token`
(`/docs/csrf-token` by default, left out of the document), and the page installs a request
interceptor that fetches the token before each same-origin `POST`, `PUT`, `PATCH` or `DELETE` and
sends it in the configured header (`x-csrf-token` by default). The interceptor leaves every other
request alone: the spec load, `$ref` resolution, a call to a server on another origin and an OAuth2
token request to an outside provider never carry the token.

The token route answers `200 { "headerName", "token" }` only for a request that restored a session
(minting the token if the session has none), marked `private, no-store`. Otherwise, and when form
CSRF is not installed, it answers `204` with `Cache-Control: no-store` and starts no session.

So a call authenticated by a session cookie, or by a bearer token beside one, passes form CSRF. A
visitor with no session sends no cookie, so a bearer call is exempt as before; an anonymous unsafe
call to a route under form CSRF, such as `POST /login`, still needs a session first.

**The docs routes start no session.** The Swagger UI page, the spec and the self-hosted assets mark
themselves exempt (`CSRF_EXEMPT_STATE_KEY`), so an anonymous visitor gets no session cookie from
them and a signed-in visitor's `rolling` refresh waits for the next ordinary request. With
`swagger: { assets: { baseUrl } }` the assets are served by your application, so the exemption does
not reach them.

### Try it out with an idempotency key

The page supplies the key itself. On the plugin's Swagger UI page (`/docs`) and any page built with
`swaggerUiHtml()`, an operation whose required header parameter carries
`x-setu-idempotency-key: true` can be executed with the box left empty: the page sends a fresh
random key (a UUID v4) for that request, shows it in the request/Curl panel, and leaves the box
empty again, so each Execute sends a new key. If the page's own validation stops Execute (a required
body left empty, say), the key stays in the box and the next Execute sends it.

A key the person types is sent unchanged, so sending the same typed key twice shows a replay
(`Idempotent-Replayed: true`). A marked header that is not required
(`idempotent({ required: false })`) is not filled: an empty box sends no key.

The API itself is unchanged — a request without a required key still gets `400` — and no option
turns the behaviour on or off. The key comes from `crypto.getRandomValues`, so it also works on a
page opened over plain HTTP, not only HTTPS or localhost. This sits beside the form-CSRF behaviour
above: both apply to the same request.

### Deriving it from the guards instead

Declaring `security` per route makes the document a second source of truth that can drift from what
actually enforces. `deriveSecurity` closes that: every guard `@setu-ts/auth-plugin` ships is branded
with `RouteSecurityMetadata`, and the generator reads the brand off the route's middleware.

```typescript
import { publicRoute } from '@setu-ts/auth-plugin';

OpenApiPlugin({
  securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } },
  deriveSecurity: { scheme: 'bearerAuth' },
});

app.router.get('/todos/:id', { middleware: [requireAuth()], handler }); // → requires bearerAuth
app.router.post('/login', { middleware: [publicRoute()], handler }); // → public
```

For an application whose only sign-in is a JWT bearer token, the starters set both options by
default, and `setu add auth` writes them into the `OpenApiPlugin` call of a project that registers
its own plugins; see
[Document bearer sign-in](https://setu-ts.dev/docs/cli-add/#document-bearer-sign-in).

A declared `schema.security` always wins, so this changes no document that already declares. Scopes
from `requireScopes` guards are merged, sorted and de-duplicated into the derived requirement's
scope list; an authenticated route with no scope guard keeps the empty list. Three limits: only
route-level middleware is inspected (`app.middleware.add()` is invisible to a route, which is
correct for `authMiddleware()` — it populates rather than enforces); roles and permissions cannot be
expressed, since a requirement names a scheme and none can be inferred from `'admin'`; and the
scheme name is configured rather than inferred, because a guard cannot know what your document calls
it.

For an API key, `headerParameter: true` also lists the key's header as an optional parameter, so
Swagger UI shows a field for it on each operation next to the Authorize button, and a generated
client accepts it:

```typescript
import { OpenApiPlugin } from '@setu-ts/openapi-plugin';

OpenApiPlugin({
  securitySchemes: { apiKey: { type: 'apiKey', in: 'header', name: 'X-API-Key' } },
  deriveSecurity: { scheme: 'apiKey', headerParameter: true },
});
```

An operation gets the field for each API-key header scheme that its own requirement, derived or
declared, names, and the route does not declare the header itself; one that only inherits the
document's `security` does not. Startup refuses the option for any other kind of scheme, and for a
header named `Accept`, `Content-Type` or `Authorization`, which OpenAPI tells tools to ignore.

On a decorated controller, `@Public` produces the same empty `security` array, so the opt-out is
available without writing a schema:

```typescript
import { Controller, Post, Public } from '@setu-ts/decorator-plugin';

@Controller('/auth')
class AuthController {
  @Public()
  @Post('/login')
  login() {
    /* ... */
  }
}
```

`RouteSchema.security` enforces nothing — authentication is enforced by middleware and guards. It
describes the route for readers and for generated clients.

## Contributions

At registration the plugin drains `CAPABILITIES.OPENAPI_SCHEMA` contributions, so other plugins —
and the `@ApiTags`/`@ApiOperation`/`@ApiResponse` decorators from
[`@setu-ts/decorator-plugin`](https://github.com/setu-ts/setu-ts/tree/main/packages/decorator-plugin)
— can enrich the document.

## Per-version documents

Set `apiVersion` on a named document to filter its included operations after prefixes and
exclusions. A matching versioned route shadows a version-neutral route of the same method and path.
Neutral routes otherwise stay in the document. If two API versions would share an operation, filter
each named document and set `specEndpoint: false` to serve just those documents. Plugin exclusions
apply to every document.

When the application's `versioning` strategy keeps the version out of the path, each operation whose
version is known says how to select it:

| Strategy     | In the document                                                                                                        |
| ------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `header`     | a required header parameter with the version as its only value, marked `x-setu-api-version: true`                      |
| `media-type` | the version on every 2xx media type, such as `application/json;v=2`, and the `Accept` value to send in `x-setu-accept` |

A client generated by `@setu-ts/sdk` sends both by itself; a version header that the route declares
stays an argument. Other generators see a normal header parameter or response media type. They
cannot see the version of an operation that only answers `204`, which has no media type: set
`Accept` by hand there. A route that declares the version header itself keeps its own parameter, and
a media type that already names this version is kept over the same type without it, with a warning.
OpenAPI ignores a header parameter named `Accept`, `Content-Type` or `Authorization`, so a `header`
strategy on one of those is not documented and the build warns.

Read with `IOpenApiService.getDocument(name)` or serve the configured document endpoint. Without an
explicit endpoint it is `/openapi/<name>.json`. From the local app, run
`setu client --document <name>` to generate against the named document.

## Exports

| Export                           | Kind      |
| -------------------------------- | --------- |
| `OpenApiPlugin`                  | function  |
| `swaggerUiHtml`                  | function  |
| `zodToOpenApi`                   | function  |
| `OpenApiDocumentOptionsError`    | class     |
| `OpenApiGenerator`               | class     |
| `OpenApiService`                 | class     |
| `OperationIdError`               | class     |
| `ZodToOpenApi`                   | class     |
| `IOpenApiService`                | interface |
| `OpenApiDocument`                | interface |
| `OpenApiDocumentDefinition`      | interface |
| `OpenApiEncoding`                | interface |
| `OpenApiExternalDocs`            | interface |
| `OpenApiGeneratorOptions`        | interface |
| `OpenApiHeader`                  | interface |
| `OpenApiMediaTypeObject`         | interface |
| `OpenApiOperation`               | interface |
| `OpenApiParameter`               | interface |
| `OpenApiPluginOptions`           | interface |
| `OpenApiRequestBody`             | interface |
| `OpenApiResponse`                | interface |
| `OpenApiResponseMediaTypeObject` | interface |
| `OpenApiSchemaObject`            | interface |
| `OpenApiServiceOptions`          | interface |
| `OpenApiTag`                     | interface |
| `SwaggerUiOptions`               | interface |
| `SchemaIo`                       | type      |
| `SchemaNodeHook`                 | type      |
| `SwaggerOptions`                 | type      |

Generated from the package barrel by `pnpm run docs:exports`; `pnpm run check:docs` fails when it
drifts.

## Full API

Every export and option is documented in
[PUBLIC_API.md](https://github.com/setu-ts/setu-ts/blob/main/PUBLIC_API.md#openapi-setu-tsopenapi-plugin).
