# Milestone 143l — Pages, Sign-In Options and the OpenAPI Document (`openapi-plugin`, `auth-plugin`, `react-router-plugin`, `validation-plugin`, `mcp-plugin`, `full-stack-starter`)

> **Status:** Decisions recorded 2026-11-23 (§12: every recommendation accepted as revised; D10's
> `static-plugin` half done here, maintainer 2026-11-24). Branch: `feat/m143l-pages-signin-openapi`.
> Lane: Web (second letter, after M143a #609). Implementation by Zoo code from a hand-off prompt;
> this session plans and reviews. `develop` and `main` are protected; all work stays on this branch
> until it merges.

**Dependencies on other lanes, stated first.**

- **One change to an existing `common` contract** (D1): `RouteResponseDocumentation` gains an
  optional `content` field (§3.1). The lane rules give that to the Core lane, as a small pull
  request of its own, before this letter builds on it. Everything else this letter adds to `common`
  is a new file plus its export line, which any lane may do: `form/form-json-metadata.ts` (§3.3) and
  `static/conditional.ts` (§3.10).
- **V13-58 reads the upload brand that #614 (M143r) adds**
  (`packages/common/src/form/upload-metadata.ts`, `createUploadMiddleware` branded). #614 is OPEN at
  the time of writing (2026-11-23). §3.2 is built last, after this branch merges `develop` with #614
  in it; if #614 has not merged by then, §3.2 is held and the rest ships (§8).
- **Halves owned elsewhere that this letter delivers:** V13-113 (owned by M143i; React Router half,
  §3.11), V13-240 (owned by M143q; `auth-plugin` half, §3.8), V13-32 (owned by M143k; OpenAPI half,
  §3.13).
- **Halves this letter hands out** (reported in §0.2, not edited here): the SDK reading non-JSON
  responses (CLI lane) and the full-stack template's localization arm (M143j). `decorator-plugin`
  (D16) and `static-plugin`'s switch to the shared helper (D10, X4) are done in this letter.

## 0. Objective & scope

The OpenAPI document must say what a real API does: a route can declare a binary or other non-JSON
response, a route that takes an upload through `createUploadMiddleware` is documented as
`multipart/form-data`, a multipart part can be JSON on the wire and in the document, an id on a Zod
schema names one component and not one per property, an application can publish several documents in
one Swagger UI, and the MCP route documents only the operation it serves. A page policy can guard
one intent of a page action. A bearer challenge is written only where a bearer credential applies,
and names the metadata of the tenant host the request came to. A grant source that cannot answer is
an outage (`503`), not a refusal. React Router public files carry validators and answer `304` and
`HEAD`. The full-stack starter takes a `localization` option whose localizer a loader can read
already negotiated.

- **In scope:** V13-192, V13-2, V13-58, V13-59, V13-61, V13-62, V13-63, V13-64, V13-65, V13-114,
  V12-131, V13-56; the halves of V13-113, V13-240 and V13-32; the two M143i stream-cancel hand-overs
  (`request-bridge.ts`, `mcp-plugin.ts`) closed in the inventory (§3.15).
- **NOT this milestone:** the SDK's typed binary responses and its optional idempotency key (CLI
  lane: M143k owns V13-32); the template's localization and per-intent policy examples (M143j);
  tenant middleware exempting `/.well-known/oauth-protected-resource` by default
  (`multi-tenancy-plugin`, Data lane, §9); the Bigtable warm-up itself (M143q §3.12).

### 0.1 Measured on current `develop` (2026-11-23, source at `76833c6d1`)

Read from source; the four agents' reads are spot-checked by this session at the lines marked ✓.
Each row becomes a failing-first test in §6.

| Row     | What the code does today                                                                                                                                                                                                                                             |
| ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| V13-56  | `#buildResponses` (`openapi-generator.ts:1454-1497`) writes every response schema under `application/json`; `RouteResponseDocumentation` (`common/src/http.ts:1433-1440` ✓) has `schema`, `description`, `headers` and nothing naming a media type                   |
| V13-58  | multipart only when every body brand says `forms: true` (`openapi-generator.ts:984-1022` ✓ `:988`); `createUploadMiddleware` brands nothing on `develop`                                                                                                             |
| V13-59  | `encoding` only from `formFile()` parts with `mimeTypes` (`:1005-1011`); a non-file part reaches Zod as a string (`common/src/form/form-body.ts:262-276`), so a JSON part is neither parsed nor documentable                                                         |
| V13-61  | `toJSONSchema({ reused: 'ref', cycles: 'ref' })` (`zod-to-openapi.ts:523`, `:536` ✓). Probe on zod 4.6.7: `.meta({ id: 'Thing' })` on `{ id: string, at: string \| null }` yields `$defs` `Thing`, `__schema0`, `__schema1`; the same without meta yields no `$defs` |
| V13-62  | one spec route, `swaggerUiHtml` passes `url` only (`swagger-ui.ts:138` ✓); no `urls`, no `persistAuthorization`                                                                                                                                                      |
| V13-63  | `deriveSecurity: { scheme }` names one scheme for the whole document (`openapi-generator.ts:1222-1243`); `schema.headers` emits an `Authorization` header parameter verbatim (`:1375-1389`), which OpenAPI 3.1 says SHALL be ignored                                 |
| V13-64  | `bearerChallenge` writes `WWW-Authenticate: Bearer` on every `401` with no awareness of the route or the credential presented (`auth-plugin/src/resource-server/challenge.ts:113-157` ✓)                                                                             |
| V13-2   | `resource` is compiled once (`resource-server/config.ts:97-147`); `metadataUrl` is that origin's, used by the challenge (`auth-plugin.ts:559-569`)                                                                                                                   |
| V13-240 | a grant source timeout at request time is `report(); return false` → `403` (`scoped/scoped-policy.ts` ~`:121-139`, `scoped-guards.ts` ~`:133-147`); the same timeout at sign-in is `GrantResolutionError`, a `503` hint (`scoped/errors.ts:30-57`)                   |
| V13-65  | `GET`/`DELETE` `/mcp` answer `405` with `Allow: POST` (`mcp-plugin/src/plugin/mcp-plugin.ts:62-63`) and are documented `200`; `POST` has no body or response schema                                                                                                  |
| V13-192 | `PagePolicy` is `{ middleware, on?: 'action' \| 'all' }` (`react-router-plugin/src/interfaces/index.ts:93`); nothing narrower than a route and a method class                                                                                                        |
| V13-114 | public files: `Cache-Control: public, max-age=0, must-revalidate`, no `ETag`, no `Last-Modified`, no conditional handling (`assets/static-assets.ts:168-198`)                                                                                                        |
| V13-113 | `ctx.router.head(catchAllPattern, renderDefinition)` (`react-router-plugin.ts:214-239` ✓): an explicit `HEAD /*` ties with `GET /*` and wins (`kernel/src/router/router.ts:614-618`), so `HEAD /robots.txt` renders the page instead of the public file              |
| V12-131 | the starter has no `localization` option (`starters/full-stack-starter/src/options.ts:25-80`); a loader's `getService(context, CAPABILITIES.LOCALIZATION)` gets the un-negotiated service, and `localizerFor(ctx)` needs an `IRequestContext` a loader does not have |

### 0.2 Needs outside the Web lane (reported, not edited here)

| #   | Where (owner)                                                                              | What must change                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| --- | ------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| X1  | `packages/common/src/http.ts:1433` (Core lane follow-up, D1)                               | `RouteResponseDocumentation.content?: Readonly<Record<string, RouteMediaTypeDocumentation>>` and the new `RouteMediaTypeDocumentation { readonly schema?: unknown }`, JSDoc and PUBLIC_API entry. Built first as `feat/m143-core-response-content`, its own PR                                                                                                                                                                                                                                                                                            |
| X2  | `packages/sdk` codegen and `http-client.ts:334-346` (CLI lane)                             | A response documented only under a non-JSON media type is typed `Blob` and read with `response.blob()`; today it reads as `data: undefined`. And (V13-32, M143k) the `x-setu-idempotency-key` extension of §3.13 makes the header argument optional Also D20: a multipart field whose encoding is `application/json` (a `formJson` part) is sent as `new Blob([JSON.stringify(value)], { type: 'application/json' })` instead of being refused at `openapi-codegen.ts:680-692`, as openapi-generator's typescript-fetch and typescript-axios templates do |
| X3  | `decorator-plugin` `ApiResponseConfig` (`decorators/openapi.ts:39-52`; in no lane, D16)    | `@ApiResponse({ content })` passes through to `schema.response` (`decorator-plugin.ts:643-656` copies it verbatim, so a few lines). With D16 (a) this letter does it                                                                                                                                                                                                                                                                                                                                                                                      |
| X4  | `static-plugin` (Workers lane; done in THIS letter by maintainer decision 2026-11-24, D10) | See §3.10. Not a hand-over any more                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| X5  | Full-stack template (M143j)                                                                | `setu add localization` on a full-stack project writes the starter's `localization` option, and the template's loaders read `getService(context, REQUEST_LOCALIZER)` (§3.12)                                                                                                                                                                                                                                                                                                                                                                              |
| X6  | `multi-tenancy-plugin` `DEFAULT_EXCLUDED_PATHS` (Data lane, §9)                            | Not required by §3.7; recorded only because an application that publishes one resource on its base host would need it                                                                                                                                                                                                                                                                                                                                                                                                                                     |

## 1. Contracts verified from SOURCE (not names)

| Reference                                         | Source (file:line)                                                                                                                                                                         | Verified surface / fact                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `RouteSchema.response`                            | `packages/common/src/http.ts:565`                                                                                                                                                          | `Readonly<Record<number, unknown>>`: a bare schema or a `RouteResponseDocumentation`                                                                                                                                                                                                                                     |
| `RouteResponseDocumentation`                      | `packages/common/src/http.ts:1433-1440`                                                                                                                                                    | `{ schema?, description?, headers? }`; no media type (X1 adds `content`)                                                                                                                                                                                                                                                 |
| `#normalizeResponse`                              | `openapi-plugin/src/generators/openapi-generator.ts:1511-1542`                                                                                                                             | bare schema if it has `toJSONSchema` or lacks all three keys; never reads `content`                                                                                                                                                                                                                                      |
| `OpenApiResponse.content` / `OpenApiRequestBody`  | `openapi-generator.ts:327-336`, `:292-296`                                                                                                                                                 | response content typed `application/json` + problem details only; request body exactly json/urlencoded/multipart                                                                                                                                                                                                         |
| `OpenApiEncoding`                                 | `openapi-generator.ts:300-303`                                                                                                                                                             | `{ contentType? }` only                                                                                                                                                                                                                                                                                                  |
| `validationMetadataOf`, `RouteValidationMetadata` | `common/src/http.ts:931-938`, `:995`                                                                                                                                                       | `{ target, schema, forms?: true }`; validation plugin sets `forms` at `validation-middleware.ts:244`, `:399`                                                                                                                                                                                                             |
| `FORM_FILE_METADATA`, `formFileMetadataOf`        | `common/src/form/form-file-metadata.ts:2-36`                                                                                                                                               | brands a **schema** (not middleware) with `{ mimeTypes?, maxBytes? }`; `form-fields.ts` walks `_zod.parent` clones and unwraps optional/nullable/default/readonly/catch/pipe/array                                                                                                                                       |
| `formFile()`                                      | `validation-plugin/src/zod/form-file.ts:36-91`                                                                                                                                             | `z.custom<FormFile>` + `superRefine` + `withFormFileMetadata`; `zod` is an optional peer under the `/zod` subpath                                                                                                                                                                                                        |
| multipart text parts                              | `common/src/form/form-body.ts:262-276`                                                                                                                                                     | a part without `filename` is decoded to a string whatever its `Content-Type`                                                                                                                                                                                                                                             |
| `uploadMetadataOf` (#614, not on `develop`)       | m143r worktree `common/src/form/upload-metadata.ts:18-64`; `storage-plugin/src/middleware/upload-middleware.ts:303`                                                                        | `UploadMetadata { fieldname; maxBytes; maxFiles?; mimeTypes? }` on the returned middleware, non-enumerable; foreign values read as `undefined`                                                                                                                                                                           |
| generator brand source                            | `openapi-generator.ts:987`, `:1167`, `:1229`, `:1420`; `error-responses.ts:59`                                                                                                             | reads `route.definition.middleware` only, never `routeMiddlewareOf` (`common/src/route-middleware.ts:10`)                                                                                                                                                                                                                |
| `ZodToOpenApi#transformZod4`                      | `openapi-plugin/src/transformers/zod-to-openapi.ts:509-545`, comment `:500-503`                                                                                                            | `reused: 'ref'` is load-bearing: zod skips `override` on repeat occurrences (colinhacks/zod#5499)                                                                                                                                                                                                                        |
| component naming                                  | `openapi-generator.ts:751-764`, `:105-118`                                                                                                                                                 | an id is used unless it matches `^__schema\d+$`; else `<hint><Path>` through `schemaPathName`                                                                                                                                                                                                                            |
| zod 4.6.7 output                                  | probe, `node_modules/.pnpm/zod@4.6.7`                                                                                                                                                      | under `reused: 'ref'` any `.meta()`/`.describe()` clone puts each child in `$defs` as `__schemaN` referenced **once**; a child genuinely shared is referenced twice; a recursive child references itself                                                                                                                 |
| `OpenApiPluginOptions`, routes                    | `openapi-plugin/src/plugin/openapi-plugin.ts:27-49`, `:123-132`, `:207-264`                                                                                                                | `swagger`, `endpoint` (`/docs`), `specEndpoint` (`/openapi.json`); excluded paths; csrf-token route (#609)                                                                                                                                                                                                               |
| `SwaggerUiOptions`, template                      | `openapi-plugin/src/ui/swagger-ui.ts:88-103`, `:137-146`, `:194`                                                                                                                           | `{ assets?, endpoint?, specUrl, title?, csrfTokenUrl? }`; config passes `url`, `dom_id`, `deepLinking`, presets, layout, optional `requestInterceptor`                                                                                                                                                                   |
| `IOpenApiService`                                 | `common/src/services/openapi.ts:12-29`                                                                                                                                                     | `getSpec()`, `addSchema(name, schema)`; unchanged by this letter                                                                                                                                                                                                                                                         |
| `isRouteExcluded`                                 | `openapi-plugin/src/generators/declared-operation-ids.ts:17-25`                                                                                                                            | `excludeFromDocument`, exact-path `exclude`, `excludeOwners` (default health, metrics)                                                                                                                                                                                                                                   |
| `createPathMatcher`, `PathPattern`                | `common/src/path-matcher.ts:29`, `:58`                                                                                                                                                     | `string \| RegExp` patterns; the matcher the tenant and rate-limit `exclude` options use                                                                                                                                                                                                                                 |
| `RouteSecurityMetadata`                           | `common/src/http.ts:790-810`                                                                                                                                                               | `{ authenticated, scopes?, forbids? }`; no scheme, no header                                                                                                                                                                                                                                                             |
| `ApiKeyOptions.header`                            | `auth-plugin/src/interfaces/index.ts:70-83`; `strategies/api-key-strategy.ts:38`                                                                                                           | default `'X-API-Key'`; a `Cookie` name refused                                                                                                                                                                                                                                                                           |
| `bearerChallenge`                                 | `auth-plugin/src/resource-server/challenge.ts:113-157`; registered `auth-plugin.ts:555-570` at priority 300                                                                                | wraps `auth`; on a `401` without `WWW-Authenticate` writes `Bearer` (with `invalid_token` when a bearer was carried); `403` with required scopes → `insufficient_scope`                                                                                                                                                  |
| `compileResourceServer`                           | `auth-plugin/src/resource-server/config.ts:5-7`, `:97-147`                                                                                                                                 | validation rules; `metadataPath`, `metadataUrl`, document body built once; reads no `Host`                                                                                                                                                                                                                               |
| `registerMetadataRoute`                           | `auth-plugin/src/resource-server/metadata-route.ts:29-44`                                                                                                                                  | `GET metadataPath`, `excludeFromDocument`, `public, max-age=300`, `access-control-allow-origin: *`                                                                                                                                                                                                                       |
| `requestOriginOf`                                 | `common/src/request-origin.ts:27-36`                                                                                                                                                       | `{ protocol, host, origin }` from `REQUEST_ORIGIN_STATE_KEY` (ip-security, priority 120) else `new URL(request.url)`                                                                                                                                                                                                     |
| `CREDENTIAL_SOURCE_STATE_KEY`                     | `common/src/state-keys.ts:117`; `auth-middleware.ts:110-113`                                                                                                                               | records `'header' \| 'cookie'`, not the strategy                                                                                                                                                                                                                                                                         |
| grant failures                                    | `auth-plugin/src/scoped/grant-resolver.ts:378-399`; `scoped/errors.ts:30-57`; `scoped/options.ts:365`                                                                                      | `source-timeout`, `source-failed`, `grant-limit`; `sourceTimeoutMs` default 2,000; `GrantResolutionError` carries a `503` hint                                                                                                                                                                                           |
| outage precedent                                  | `auth-plugin/src/errors.ts:57-73`; `api-key-strategy.ts:57-61`                                                                                                                             | `AuthenticationUnavailableError` → `503` "Authentication is temporarily unavailable."                                                                                                                                                                                                                                    |
| `rateLimitMiddleware`, `createQuota`              | `auth-plugin/src/middleware/rate-limit-middleware.ts:33-92`, `:294-308`; `quota/quota.ts:34-59`, `:133`                                                                                    | sync `keyGenerator`; default key `user:` when auth ran, else client IP; quota has imperative `reserve`/`settle`                                                                                                                                                                                                          |
| `PagePolicy`, matcher, kernel groups              | `react-router-plugin/src/interfaces/index.ts:93`, `:142`; `policies/page-policies.ts:14-58`; `policies/page-route-matcher.ts:6`, `:214`; `kernel/src/application/application.ts:1856-1886` | route id + `on`; groups run after static route middleware                                                                                                                                                                                                                                                                |
| `IRequest.formData()` memoized                    | `common/src/http.ts:148-173`; `runtime/src/adapters/shared/fetch-mapping.ts:226-271`                                                                                                       | one parse per request; `bytes()` cached, so the React Router bridge (`request-bridge.ts:46-57`) still reads the body                                                                                                                                                                                                     |
| `pageAction(intent, work)`                        | `react-router-plugin/src/handler/service-call.ts:124`                                                                                                                                      | `intent` is a label echoed in the result; nothing reads a form field                                                                                                                                                                                                                                                     |
| public files                                      | `react-router-plugin/src/assets/static-assets.ts:65-98`, `:168-198`                                                                                                                        | `readFile` whole, no `stat`                                                                                                                                                                                                                                                                                              |
| `IFileSystem.stat`                                | `common/src/runtime.ts:56-64`, `:106`                                                                                                                                                      | required; `StatResult { isFile, isDirectory, size, mtime? }`                                                                                                                                                                                                                                                             |
| static-plugin validators                          | `static-plugin/src/http/conditional.ts:44-94`; `handler/static-handler.ts:290-330`                                                                                                         | `computeETag` and `shouldReturn304` in `conditional.ts`; `formatHttpDate` is exported from `static-handler.ts:330` (not from `conditional.ts`, and not from the package barrel); strong `"size-mtimeMs"` ETag (weak size-only without `mtime`); If-None-Match first, weak compare; If-Modified-Since at second precision |
| implicit `HEAD`                                   | `kernel/src/router/router.ts:530-539`, `:614-618`; body stripped `application.ts:1228-1234`                                                                                                | GET candidates join HEAD; at equal rank an explicit HEAD route wins                                                                                                                                                                                                                                                      |
| MCP routes and SDK                                | `mcp-plugin/src/plugin/mcp-plugin.ts:60-96`; `@modelcontextprotocol/server@2.4.0`                                                                                                          | GET/DELETE 405 `Allow: POST`; POST streams the SDK body; tool calls get `controller.signal` tied to `sdkCtx.mcpReq.signal` (`src/sdk/server-factory.ts:82-105`)                                                                                                                                                          |
| stream-cancel inventory                           | `test/response-stream-cancel-inventory.test.ts:238-254`, `:410-429`                                                                                                                        | the two M143l rows are `pass-through`, `cancelSettles: 'unknown'`; a non-Core pass-through row must name a `handOver`                                                                                                                                                                                                    |
| react-dom cancel                                  | `react-dom@19.3.1` `cjs/react-dom-server.node.production.js:7944-7947`                                                                                                                     | `cancel` is synchronous: sets `destination = null`, `abort(request, reason)`; returns `undefined`                                                                                                                                                                                                                        |
| starter composition                               | `starters/full-stack-starter/src/app.ts:110-144`, `from-config.ts:160-189`; `package.json`                                                                                                 | gated arms `...(options.x ? [XPlugin(options.x)] : [])`; 19 `@setu-ts/*` deps, no `localization-plugin`                                                                                                                                                                                                                  |
| localization API                                  | `localization-plugin/src/index.ts:29-33`; `service/localizer.ts:193-201`; `common/src/services/localization.ts:82-111`                                                                     | `LocalizationPlugin(options)`, `localizerFor(ctx)` reads `ctx.request.locale`; `ILocalizer.forLocale(tag)`; the plain service under `CAPABILITIES.LOCALIZATION`                                                                                                                                                          |
| request-bound services                            | `common/src/services/request-service.ts` (`requestServiceToken`, `requestService`, `resolveRequestService:276-279`)                                                                        | a factory per request, resolved by kernel routes and React Router loaders alike                                                                                                                                                                                                                                          |
| idempotency header                                | `openapi-generator.ts:1410-1440`                                                                                                                                                           | required unless every brand says `required: false`                                                                                                                                                                                                                                                                       |

## 2. Committed-doc conflicts — resolved here, shipped as named doc deliverables

| #   | Conflict                                                                                                                                | Resolution (picked side)                                   | Doc deliverable (same PR)                                                                                     |
| --- | --------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| C1  | `openapi-plugin` README "Nullable primitives stay inline" and "a hoisted node uses its own `.meta({ id })`" vs measured output (V13-61) | the code changes to match the README (§3.4)                | README section "Component names" states the single-use rule and the `.describe()` placement no longer matters |
| C2  | `auth-plugin` README: "a `401` gets `Bearer`" on every refused request (around lines 668-675) vs RFC 9110 "applicable to the resource"  | the code changes (§3.5); the README describes the new rule | README "Acting as a resource server" challenge paragraph                                                      |
| C3  | `docs/pages.md:119-150` names `createUploadMiddleware` as a page policy but says nothing of the document or of intents                  | the doc gains the intent example and the document note     | `docs/pages.md` "Uploads" and a new "One intent of an action" subsection                                      |
| C4  | `test/response-stream-cancel-inventory.test.ts` rows say `cancelSettles: 'unknown'` for two sites now read                              | the inventory records `'settles'` and the reading (§3.15)  | the inventory rows themselves                                                                                 |

## 3. Design decisions

Each section names its row, the mechanism, the comparison it rests on (§10 has the cited table) and
the developer impact: the upgrade-note line and the way out. The D-numbers are the decisions held in
§12; a section marked "(D*n*, recommended)" is written as if the recommendation is accepted.

### 3.1 A response with a media type of its own (V13-56; D1, D2 recommended)

- **Decision:** a response entry may carry `content: { '<media type>': { schema?: <schema> } }`
  (X1). `#normalizeResponse` treats an object with a `content` key as documentation.
  `#buildResponses` writes each media type it lists; an entry with no `schema` is written as an
  empty media type object (`'application/pdf': {}`), the OpenAPI 3.1 form for raw bytes. `schema`
  and `content` together are refused at document build with `OpenApiDocumentOptionsError` naming the
  route and status (two answers to one question would silently lose one). `OpenApiResponse.content`
  widens to `Readonly<Record<string, OpenApiMediaTypeObject>>`.
- **Why:** FastAPI (`responses={200: {"content": {"image/png": {}}}}`), Fastify and springdoc
  (`@Content(mediaType=…)`) all take a content map; none infers it. OAS 3.1 has no `format: binary`.
- **Developer impact:** none for existing routes (no `content` key, same output). Upgrade note: "A
  route response can name its media type:
  `response: { 200: { content: { 'application/pdf': {} } } }`." A consumer of the exported
  `OpenApiResponse` type that indexes `content['application/json']` under `noUncheckedIndexedAccess`
  now gets `| undefined`; the way out is a `?.`.
- **Test home:** `openapi-plugin/test/unit/response-content.test.ts`.

### 3.2 An upload route is documented as multipart (V13-58; built after #614)

- **Decision:** `#buildOperation` reads `uploadMetadataOf` from each route middleware. With a brand
  present, the request body is `multipart/form-data` only: the declared `schema.body` properties (if
  any) plus the brand's `fieldname` as `{ type: 'string', format: 'binary' }`, the shape the sibling
  `formFile()` path writes (`openapi-generator.ts:1966`) and the one the SDK codegen maps to `Blob`
  (`sdk/src/codegen/openapi-codegen.ts:423`) (corrected 2026-11-28, review round 2: the earlier
  `contentMediaType` form typed the field `string` in generated clients), an `array` of those unless
  `maxFiles` is exactly 1 (unset means any count, `upload-middleware.ts:188-200`), and **not
  required** (the middleware accepts zero files) unless `schema.body` itself lists the field as
  required; `encoding` `{ [fieldname]: { contentType: mimeTypes.join(', ') } }` when the brand lists
  `mimeTypes`, merged with the encodings `formFile()` and `formJson()` fields of the body would get.
  The body is always written as one flat inline object, never `allOf`, so two upload routes sharing
  a body schema stay accepted by the SDK codegen (which refuses `allOf` in a multipart body); a body
  that is not a plain object (a union or a nullable object) cannot be merged flat (an intersection
  of objects is already flattened by the transformer, so it is merged with no warning): the file
  field is documented alone and the generator warns once through `onWarning`, naming the route and
  saying its body fields are not in the document (never dropped silently). Every upload middleware
  on the route contributes its own field. **D19 (maintainer 2026-11-28):** a validation body brand
  on the same route without `forms: true` does not change the document (multipart, what the upload
  needs), and the generator warns once through `onWarning`: "route <METHOD path> takes an upload but
  its body validator does not accept form bodies (`forms: true`)"; that route answers a multipart
  request with `415` (`validation-middleware.ts:96-103`) until the application adds `forms: true`.
  The brand is read from `route.definition.middleware`, the same source as every other brand (page
  groups are out of scope, §9).
- **Why:** springdoc, Swashbuckle and FastAPI derive multipart from the upload parameter; NestJS and
  Fastify declare it by hand beside the interceptor. Setu's upload is middleware that knows its
  field, so deriving it is the springdoc behaviour at no cost to the app.
- **Developer impact:** a route that uploads through `createUploadMiddleware` and declares
  `schema.body` changes from `application/json` to `multipart/form-data` in the document, and the
  generated client sends `FormData`. Upgrade note: "Upload routes are documented as multipart; a
  document patched by hand for this can drop the patch." Way out: an app that wants a JSON document
  for such a route sets `schema.excludeFromDocument` and contributes its own path through the
  document it builds (`getSpec()`), as it does today; no new option.
- **Test home:** `openapi-plugin/test/unit/upload-bodies.test.ts` (brands applied with common's
  `withUploadMetadata`); live: `test/integration/upload-bodies-live.test.ts` with the real
  `createUploadMiddleware`. `@setu-ts/storage-plugin` and `@setu-ts/mcp-plugin` join
  `openapi-plugin`'s **devDependencies** at `workspace:^`, the precedent of the ten plugins already
  there for tests.

### 3.3 A JSON part in a multipart body (V13-59; D3 recommended)

- **Decision:** `formJson(schema)` in `@setu-ts/validation-plugin/zod` returns a Zod schema that,
  given a string (a multipart or urlencoded part), parses it with `JSON.parse` and validates the
  result with `schema`; given a non-string (the same route's `application/json` arm, which
  `forms: true` also accepts, `openapi-generator.ts:990-1022`), validates it with `schema` directly.
  A parse failure is a `code: 'custom'` issue on that field with the message "Expected a JSON value"
  (zod 4 has no JSON issue code). It carries a new brand, `withFormJsonMetadata(result, { schema })`
  from the new `common/src/form/form-json-metadata.ts`
  (`FORM_JSON_METADATA = Symbol.for('setu.form-json.metadata')`, `formJsonMetadataOf`). Document
  side, two places: the generator's `#hook` splices the inner schema for a branded node, as it
  splices a `formFile()` node today (`openapi-generator.ts:1730-1738`), so the part is documented as
  the object and not as the pipe's `string` input; `form-fields.ts` reads the brand with the same
  unwrap walk as `formFileFieldsOf` and adds
  `encoding: { [field]: { contentType: 'application/json' } }` to the multipart arm only.
- **Why:** springdoc and NestJS offer per-part `encoding` as a raw pass-through, which documents a
  JSON part the server still receives as a string; the OAS default for an object property is already
  `application/json`. `formJson` makes the wire and the document agree, and is the existing
  `formFile()` shape.
- **Developer impact:** additive. Upgrade note: "`formJson(schema)` parses and documents a JSON part
  of a form." A route that parses the string by hand keeps working.
- **Test home:** `validation-plugin/test/unit/form-json.test.ts`;
  `openapi-plugin/test/unit/form-fields.test.ts` (extended);
  `openapi-plugin/test/integration/form-bodies-live.test.ts` (extended).

### 3.4 An id names one component (V13-61; D4 recommended)

- **Decision:** `ZodToOpenApi#adaptDocument`, after it resolves alias definitions
  (`zod-to-openapi.ts:645-667`) and before it claims names, inlines an anonymous definition
  (`^__schema\d+$`) that does not reference itself (directly or through another definition) when it
  is referenced exactly once among the reachable references, **or** when its content is not an
  object or array schema (a primitive, a nullable primitive, an enum: the README's "stay inline"
  set), whatever its count. Every other anonymous definition (an object or array referenced twice or
  more, or a recursive one) stays and is hoisted as today. `reused: 'ref'` stays (the `override`
  reason at `:500-503`); inlining is content-safe because the definition already holds the
  override's result. Named definitions (`.meta({ id })`, registry ids) stay components. Inlining
  replaces the `$ref` node with the definition, with any sibling keys already on the ref node
  (`description`) kept and winning, as zod's own inline mode writes it (probe c).
- **Why:** zod 4 documents that an `id` extracts a `$def`; unnamed reused children stay inline by
  default; only `reused: 'ref'` hoists them. `@asteasolutions/zod-to-openapi` and samchungy
  zod-openapi make components only from names. The `__schemaN` defs here are artifacts of the
  `.meta()` clone, not reuse.
- **Developer impact:** documents lose components named `<Root><Property>` that were single-use;
  their content moves inline. A generated client that imported such a type name (`EnvelopeStatusId`)
  loses it. Upgrade note names this; the way out is `.meta({ id })` on that child.
- **Test home:** `openapi-plugin/test/unit/component-naming.test.ts` (extended); the existing
  `zod4-dedup.test.ts` and `schema-dedup.test.ts` stay unchanged and green.

### 3.5 A bearer challenge only where a bearer applies (V13-64; D5 (d))

- **Decision, two rules in `bearerChallenge`:**
  1. **The request's own credential.** On a `401` (returned or thrown), no challenge is written when
     the request presented the configured API-key header and no credential in the bearer header
     (`jwt.header`, default `Authorization`, `auth-plugin.ts:561-562`). The API-key header name
     reaches the middleware through `BearerChallengeDeps.apiKeyHeader`, set from
     `options.apiKey?.header ?? 'X-API-Key'` only when an API-key strategy is configured.
  2. **The route's accepted strategies.** `RequireAuthOptions` gains
     `strategies?: readonly string[]`, the names of the strategies whose principal the route accepts
     (built-in names: `jwt`, `issuers`, `api-key`, `session`, `auth-session`; a caller-supplied
     strategy's `name`). Unset means any, as today. An empty list is refused at `requireAuth()`
     construction (`AuthPluginConfigurationError`). `AuthService.authenticateWithSource` also
     returns the authenticating strategy's `name` (`services/auth-service.ts` ~`:46-57`);
     `authMiddleware` stores it under an internal state key `auth-plugin:authenticated-strategy`
     beside the credential source (`auth-middleware.ts:110-113`). The guard refuses (`401`
     `authentication-required`, the `credentials` mismatch path at `guards/index.ts:232`) a
     principal whose strategy is not listed, and on every refusal stores the route's list under the
     internal key `auth-plugin:route-strategies`. `bearerChallenge` writes no Bearer challenge on a
     `401` when that key holds a list naming neither `jwt` nor `issuers`.
  - `403 insufficient_scope` is unchanged. Both keys are internal to `auth-plugin` (not in `common`,
    not exported). The option is read by every `requireAuth` form, the `signInPage` arm included.
- **Why:** RFC 9110 §11.6.1 asks for a challenge applicable to the target resource; ASP.NET
  challenges with each scheme in the endpoint's authorize policy and refuses a principal from
  another scheme; FastAPI's dependencies each write their own. `requireAuth({ credentials })` is the
  existing per-route credential restriction this sits beside.
- **Developer impact:** additive. Upgrade note: "A `401` to a request that carried the API-key
  header has no Bearer challenge, and `requireAuth({ strategies: ['api-key'] })` makes a route
  accept only API keys and send no Bearer challenge." A strategy name with a typo refuses every
  request on that route with `401`, which is loud; the README lists the built-in names.
- **Test home:** `auth-plugin/test/unit/bearer-challenge.test.ts` (extended: rule 1 on both
  branches; rule 2 with `['api-key']`, with `['api-key', 'jwt']`, unset; bearer route unchanged;
  `403` scopes unchanged); `auth-plugin/test/unit/require-auth-strategies.test.ts` (new: listed
  strategy passes, unlisted refused, empty list refused, `signInPage` arm, works with
  `credentials`); `auth-plugin/test/integration/resource-server.test.ts` (extended: an anonymous
  request to an API-key-only route gets no `WWW-Authenticate`, a bearer route still does).

### 3.6 Several documents in one Swagger UI (V13-62; D6 recommended)

- **Decision:**
  `OpenApiPluginOptions.documents?: Readonly<Record<string, OpenApiDocumentDefinition>>`. A name
  matches `^[a-z][a-z0-9-]*$` and is not `default`. A definition is
  `{ prefixes: readonly (string | RegExp)[]; endpoint?: string; title?; version?; description?; servers?; securitySchemes?; security?; deriveSecurity? }`;
  unset fields inherit the plugin's. Membership: a route not excluded from the whole document whose
  **registered pattern** (`/api/v1/envelopes/:id`, as `listRoutes()` reports it) starts with one of
  the string prefixes at a segment boundary (`'/api/v1'` matches `/api/v1` and `/api/v1/x`, not
  `/api/v10`; a trailing `/` or `/*` on the prefix is refused at construction, so the springdoc
  habit `'/api/v1/**'` fails loudly instead of matching nothing), or matches a RegExp entry with
  `test()`. **Revised 2026-11-23 (trap analysis):** the option is named for what it does, so it
  cannot be read as `createPathMatcher`'s exact-match strings (`common/src/path-matcher.ts:20-25`),
  which other options use. Each is served at `endpoint` (default `/openapi/<name>.json`), excluded
  from every document, built from the same routes and components registry as the whole document.
  `OpenApiService.getDocument(name)` returns one (unknown name → `OpenApiDocumentOptionsError`); its
  consumer is the plugin's per-document spec route; `IOpenApiService` is unchanged (a token consumer
  reads the served URL). Swagger UI lists the whole document first (primary) and each named one
  through `urls`; `SwaggerOptions` gains `primary?: string` (a document name) and
  `persistAuthorization?: boolean` (default `false`, passed through). `swaggerUiHtml` gains
  `urls?: readonly { name: string; url: string }[]`, `primaryName?`, `persistAuthorization?`, each
  JSON-escaped as `specUrl` is today. A document whose `paths` match no route is built empty and
  warned about once (a typo would otherwise publish an empty document silently). **Warning channel**
  (the plugin has no logger today): a new
  `OpenApiGeneratorOptions.onWarning?: (message: string) => void`, which `OpenApiPlugin` sets to the
  `CAPABILITIES.LOGGER` service's `warn` when one is registered; a warning fires when the document
  it concerns is built (documents are built lazily on the first `getSpec()`/`getDocument()`), at
  most once per message per service instance. §3.16 uses the same channel. **Built at start-up
  (D17):** the plugin's existing `onBootstrap` hook (`openapi-plugin.ts:278`) builds the whole
  document and every named document once, after `claimDeclaredOperationIds`, so §3.1's refusal fails
  the start and the warnings are logged at start-up; the built documents are the cached ones the
  spec routes serve (an `addSchema` later invalidates them as today).
- **Why:** springdoc `GroupedOpenApi.pathsToMatch` is path membership; Swashbuckle and ASP.NET use a
  group name on the route; NestJS uses modules. Setu routes have no module or group, and the tenant
  and rate-limit options already take `PathPattern[]`. Every tool presents one Swagger UI with
  `urls` and a primary name.
- **Developer impact:** additive; the default document and its URL are unchanged. Upgrade note:
  "`documents` publishes part of the API as its own document, listed in the same Swagger UI." An app
  that hand-wrote a picker page can delete it.
- **Test home:** `openapi-plugin/test/unit/documents.test.ts`; `test/unit/swagger-ui.test.ts`
  (extended); `test/integration/documents-live.test.ts`.

### 3.7 The challenge names the tenant host's metadata (V13-2; D7 recommended)

- **Decision:** `ResourceServerOptions.resourceHosts?: (origin: RequestOrigin) => boolean`. Unset,
  behaviour is today's. Set, for a request whose `requestOriginOf(ctx).origin` differs from
  `resource`'s origin and for which the predicate returns `true`, the resource identifier is
  `resource` with its origin replaced by the request's: the metadata route answers with that
  `resource` (path unchanged, so the route registration is unchanged), and the challenge's
  `resource_metadata` names that origin. For any other request it is today's fixed value. The
  per-origin document body is built on demand and cached per origin in a bounded map (1,000 entries,
  LRU), since the predicate is app code. The predicate receives `{ protocol, host, origin }` from
  `requestOriginOf`, whose proxy trust is http-security's (`TRUSTED_PROXIES`; without http-security
  it falls back to the request URL, `common/src/request-origin.ts:27-36`); it is called before the
  per-origin cache on every challenge and metadata request for a non-base host, and on every bearer
  request to one when `issuers` is configured (D21); a throw, or a result other than `true` (D23: a
  Promise, whose rejection is swallowed, or any non-boolean), is treated as `false` and logged once
  at `warn`. The substituted URL passes the same `isAcceptableUrl` check as the configured one
  (https, or http on a localhost name, `config.ts:97-100`); one that fails uses the fixed value and
  is warned about once per origin. Assumption stated in the README: the per-host
  `public, max-age=300` document is correct in a shared cache because the cache keys on the host the
  origin was derived from, which holds for a proxy that sets `X-Forwarded-Host` from `Host`.
- **Why:** RFC 9728 §3.1 forms the metadata URL from the resource identifier and §3.3 requires the
  returned `resource` to equal it, so a per-host resource needs a per-host document. Keeping the
  host decision behind an app predicate preserves the module's rule that a spoofed `Host` cannot
  make it publish metadata for a host the app does not serve. No framework compared ships per-tenant
  resource metadata (§10 Q7).
- **Developer impact:** additive. Upgrade note: "`resourceServer.resourceHosts` serves the metadata
  and challenge for each tenant host, and accepts a token whose `aud` is that host's resource."
- **Audience follows the resource (revised 2026-11-23 after the DX analysis).** The MCP
  authorization specification (2026-07-28, "Resource Parameter Implementation" and "Token Handling")
  says clients MUST send the RFC 8707 `resource` parameter naming the server they connect to, and
  servers MUST validate that tokens were issued for them as the audience. A client on
  `acme.example.com` therefore receives `aud: https://acme.example.com/mcp`, which a fixed
  `issuers[].audience` (`interfaces/index.ts:214-220`, checked at `issuers/jwt-verifier.ts:189-195`)
  cannot list for tenants created at run time: without this, every tenant-host token is refused with
  `401` and the feature does not work for its main use. So when `resourceHosts` accepts the
  request's origin, that request's substituted resource identifier is **also** an accepted audience,
  in addition to `issuers[].audience` (exact string match, as today). The verifier gains a per-call
  `extraAudience` argument passed by the issuer strategy from the request; it is computed only for a
  request the predicate accepted, so a token for one tenant host is refused on every other host (the
  RFC 8707 binding). `jwt.audience` (the symmetric strategy) is unchanged.
- **Test home:** `auth-plugin/test/unit/resource-server-config.test.ts` (extended);
  `auth-plugin/test/integration/resource-server-hosts.test.ts` (with `MultiTenancyPlugin` subdomain
  resolver: tenant host gets its own metadata; base host unchanged; a host the predicate rejects
  gets the fixed value; a spoofed `Host` without a trusted proxy hop is the request's own URL host,
  which the predicate decides).

### 3.8 A grant source that cannot answer is an outage (V13-240 half; D8 recommended)

- **Decision:** the evaluator cannot throw (`ScopedEvaluator.allows` "never throws",
  `scoped-policy.ts:121-145`, and a throw would be caught by `AuthorizationPolicyService#evaluate`,
  `policies/policy-service.ts:190-199`), so the outage travels by a side channel. When `allows`
  reports a `source-timeout`, `source-failed` or `grant-limit` failure, it also sets an internal
  request state key, `auth-plugin:grant-outage` (not exported, not in `common`), on the evaluated
  request context. The scoped guards (`scoped-guards.ts:133-147`) and the policy guard
  (`policies/policy-guard.ts:204`, which serves `requirePolicy('scoped-rbac', …)`) check the key
  after a denial and answer **`503`** with
  `respondWithError(ctx, { status: 503, title: 'Service Unavailable', detail: 'Authorization grants could not be resolved.' })`
  instead of `403`; they answer directly, as they already do for `403`, because the kernel's
  fallback serves only 4xx hints (`common/src/errors/status-hint.ts:359-362`). The reason is still
  reported (`error` level, unchanged fields). An application's own `can()` call still returns
  `false` (its documented boolean), and the README says a caller that needs the distinction reads
  the decision explanation (M98h). `resolver-*`, `custom-roles-*` and `evaluation-failed` keep
  answering `403`: they are application code, not a backend (D8 sub-question).
  `GrantResolutionError` and its "at sign-in" message are not reused. Access is never granted on any
  of them.
- **Why:** Spring and ASP.NET propagate an authorization backend exception to a 5xx; the plugin
  already answers `503` for the same outage at sign-in and for an API-key validator that throws. A
  `403` tells the client and its retry logic the user lacks the grant.
- **Developer impact:** a client sees `503` where it saw `403` during a grant-store outage. Upgrade
  note says so; the way out for an app that wants `403` is to catch in its grant source and return
  `[]`.
- **Test home:** `auth-plugin/test/unit/scoped/fail-closed.test.ts` (extended);
  `auth-plugin/test/integration/scoped-outage.test.ts`.

### 3.9 A page policy for one intent (V13-192; D9 recommended)

- **Decision:** `PagePolicy.intent?: string | readonly string[]`. A policy with `intent` runs only
  on action requests (`on` must be `'action'` or unset, which becomes `'action'`; `on: 'all'` with
  `intent` is refused at registration, and so is an empty `intent` list). The selector (already
  `async`, `page-route-matcher.ts:213`, awaited at `application.ts:1858`) keeps its match cache
  keyed by method class and path only (`:219-248`); intent filtering runs per request on the cached
  result, never inside the cache, so one request's intent cannot decide another's. It reads `intent`
  from an `application/x-www-form-urlencoded` body through `ctx.request.formData()` (memoized; else
  `parseFormBody(await ctx.request.bytes(), ct)` when `formData` is absent,
  `common/src/http.ts:173`); from a `multipart/form-data` body **with the runtime's own parser, the
  one the React Router action uses** (D18, 2026-11-27):
  `new Response(await ctx.request.bytes(), { headers: { 'content-type': ct } }).formData()`, because
  the kernel's multipart parser and the runtime's disagree on a duplicate `name=` parameter and on
  `name*=` (review round 1, measured on Node 24, Bun 1.4.5 and Deno 2.9.6), and a policy that reads
  a different `intent` than the action can be skipped while the action runs; and from an
  `application/json` object body through the memoized `ctx.request.json()` (`fetch-mapping.ts:245`),
  the top-level `intent` property. **No size cap of its own (revised 2026-11-23, trap analysis):**
  every read goes through `bytes()`, which the runtime already bounds by `runtime.maxBodyBytes` (1
  MiB default, `fetch-mapping.ts:38-60`), the same bound the React Router action's own read meets
  (`request-bridge.ts:46-47`). An upload middleware whose own `maxBytes` is lower than the runtime's
  still refuses the body with its `413`, after the selector parsed it within the runtime bound: a
  CPU cost bounded by the same limit every action already pays. The policy runs when the field
  equals one of the listed values, and also when the body has no single string `intent` field, is
  not a form or JSON object, or fails to parse (fail safe: a guard is never skipped by omitting or
  garbling the field). It is skipped only when a read body names a different intent. When an action
  request on a route with intent policies carries no `intent` field at all, the plugin logs one
  `warn` per route id (through `ctx.logger`, when registered): "An action on route '<id>' had no
  intent field; intent policies <names> ran." That catches the forgotten `name="intent"` in
  development. A route with no intent policy reads no body. Docs show the auth half:
  `rateLimitMiddleware` as such a policy keys on `user:<id>` because page groups run after the
  global `auth` middleware; for a limit inside the action's own code, the documented tool is
  `createQuota` (`reserve`).
- **Why:** no compared framework attaches a limiter below a route or action (Rails `only:`, ASP.NET
  per endpoint, Fastify per route); Remix and React Router put intent logic in the action branch and
  Express offers `skip`. A declarative intent filter is the smallest step that lets the framework's
  own limiter and upload check be used, which 0 of 4 builders managed.
- **Developer impact:** additive. Upgrade note: "A page policy can name the action intents it
  guards." An app with a hand-written intent check in its middleware keeps it.
- **Test home:** `react-router-plugin/test/unit/page-policies.test.ts`,
  `test/unit/page-route-matcher.test.ts` (extended); `test/integration/page-policies-kernel.test.ts`
  (extended: limiter on `intent=invite` only; `intent=rename` not counted; missing intent counted;
  the action still reads the form).

### 3.10 Validators and `304` on public files (V13-114; D10 recommended)

- **Decision:** move static-plugin's `computeETag`, `shouldReturn304` and `formatHttpDate` into the
  new `common/src/static/conditional.ts`, unchanged in behaviour (strong `"size-mtimeMs"`, weak when
  `mtime` is absent; If-None-Match before If-Modified-Since; weak comparison), exported from
  `common`. React Router public files `stat` the file after containment, set `ETag` and (with
  `mtime`) `Last-Modified`, and answer `304` with `Cache-Control`, `ETag`, `Last-Modified` and no
  body when the request's validators match. Hashed assets keep `immutable` and gain the same
  validators. **`static-plugin` switches to the shared helper in this letter (X4, maintainer
  2026-11-24):** `static-handler.ts` imports `computeETag`, `shouldReturn304` and `formatHttpDate`
  from `@setu-ts/common`; `src/http/conditional.ts` and the local `formatHttpDate`
  (`static-handler.ts:330`) are deleted; `test/unit/conditional.test.ts` moves to `common` (B1) and
  is deleted from `static-plugin`. Behaviour is unchanged, so the rest of `static-plugin`'s tests
  stay as they are and must pass unchanged. `static-plugin` stays in the Workers lane; this one edit
  is the maintainer's exception. M143o already committed its `Vary` change to `static-handler.ts`
  (`a1824b75e` on `feat/m143o-…`); X4 touches the import lines and the `formatHttpDate` definition,
  other hunks, and whichever of the two merges second merges `develop` first.
- **Why:** Express `send` (and through it `react-router-serve`) and `@fastify/static` send stat
  validators and `304`; RFC 9110 §13.1.2–§13.1.3 give the order and comparison. One helper keeps the
  two first-party file servers from disagreeing again.
- **Developer impact:** none to code; revalidations get `304`. Upgrade note: "React Router public
  files answer conditional requests."
- **Test home:** `common/test/unit/static/conditional.test.ts` (the cases of static-plugin's
  `conditional.test.ts`, which X4 deletes); `react-router-plugin/test/unit/static-assets.test.ts`
  (extended); `test/integration/static-assets-real-files.test.ts` (extended with a real `304`).

### 3.11 `HEAD` on public files (V13-113 half)

- **Decision:** the catch-all registers `HEAD` with `getDefinition` (the public-file stage plus the
  render), not `renderDefinition`. The kernel strips the body.
- **Why:** RFC 9110 §9.1; M143i made every `GET` route answer `HEAD`, and the plugin's explicit
  `HEAD /*` now outranks its own public-file stage.
- **Developer impact:** none; `HEAD /robots.txt` answers the file's headers.
- **Test home:** `react-router-plugin/test/unit/react-router-plugin.test.ts` (extended).

### 3.12 Localization on the full-stack starter (V12-131; D11 recommended)

- **Decision:** `FullStackStarterOptions.localization?: LocalizationPluginOptions` registers
  `LocalizationPlugin(options.localization)` in `composeFullStackPlugins` (gated arm, the
  `featureFlags` shape). With it set, the starter also registers a request-bound service under
  `REQUEST_LOCALIZER = requestServiceToken<ILocalizer>('starter.request-localizer')`, exported from
  `@setu-ts/full-stack-starter`, whose factory is `localizerFor(ctx)`. `composeFullStackPlugins`
  returns `IPlugin[]` (`app.ts:110-144`), so the registration is a small internal plugin in
  `src/request-localizer-plugin.ts` (not exported), named `full-stack-starter:request-localizer`,
  `dependencies: ['localization']`, whose `register` does
  `ctx.services.register(REQUEST_LOCALIZER, requestService(localizerFor))`; it is added right after
  `LocalizationPlugin` in the same gated arm. A loader reads
  `getService(context, REQUEST_LOCALIZER)`. `localization-plugin` joins the starter's dependencies
  as `workspace:^`. `from-config.ts` passes options through and needs no edit.
- **Why:** Rails builds i18n in; NestJS, React Router and Next.js leave it an add-on. The starter is
  where Setu's full-stack add-ons are already gated (`featureFlags`, `notifications`,
  `multiTenancy`), and the request-bound token is the M130 seam loaders already use.
- **Developer impact:** additive. Upgrade note: "`createFullStackApp({ localization })` and
  `REQUEST_LOCALIZER`." An app that registers the plugin after the starter keeps working; it must
  not also pass the option (a duplicate plugin name throws at startup, which the note states).
- **Test home:** `full-stack-starter/test/unit/app.test.ts` (extended);
  `full-stack-starter/test/integration/localization.test.ts` (a loader-shaped
  `resolveRequestService` with `Accept-Language: de` returns the `de` localizer).

### 3.13 The idempotency header for the SDK (V13-32 OpenAPI half; D12 recommended)

- **Decision:** the derived `Idempotency-Key` parameter carries `x-setu-idempotency-key: true`.
  `required` is unchanged (the server does require it). The SDK half (M143k) reads the extension.
- **Why:** the document must keep saying the server needs the header; the generated client is what
  supplies it. A vendor extension is the OpenAPI way to tell one tool something the spec cannot say.
- **Developer impact:** none until M143k ships. Upgrade note under M143k.
- **Test home:** `openapi-plugin/test/unit/derived-error-responses.test.ts` (extended).

### 3.14 The MCP route documents what it serves (V13-65; D13 recommended)

- **Decision:** `GET` and `DELETE` on the MCP path carry `schema: { excludeFromDocument: true }`.
  `POST` carries a `schema` with a JSON-RPC 2.0 request body (`jsonrpc: '2.0'`, `method`, optional
  `id`, optional `params` object; a JSON-RPC batch of at most 100 messages is passed to the SDK,
  which answers a larger one `400`) and responses `200` with `content` `application/json` and
  `text/event-stream` (§3.1), `202` (a notification), `403` (origin refused). `mcp-plugin` has no
  Zod, and the transformer turns any non-Zod object into `{}` with `x-setu-unrepresentable`
  (`zod-to-openapi.ts:478-493`), so the schemas are plain JSON Schema objects branded with a new
  `common` helper, `withJsonSchema(schema)` / `jsonSchemaOf(value)` in
  `common/src/openapi/json-schema-brand.ts` (`JSON_SCHEMA_BRAND = Symbol.for('setu.json-schema')`,
  non-enumerable, the shape of the other brands). `ZodToOpenApi.transform` returns a branded
  object's JSON Schema verbatim (a deep-frozen copy) before its Zod check; nothing duck-types
  `toJSONSchema`.
- **Why:** MCP 2026-07-28: a server that supports only that revision SHOULD answer `GET` and
  `DELETE` with `405`, so they are not operations a client can call.
- **Developer impact:** the document stops listing `GET`/`DELETE /mcp`. Upgrade note.
- **Test home:** `mcp-plugin/test/unit/mcp-document.test.ts` (generator-free: asserts the route
  definitions); `openapi-plugin/test/integration/mcp-route-document.test.ts` (with the real
  `McpPlugin`).

### 3.15 Stream cancel hand-overs (M143i)

- **Decision:** both inventory rows record `cancelSettles: 'always'` (the legal values are
  `'always' | 'as-its-source' | 'may-hang' | 'unknown'`, inventory `:66`) and their `handOver` text
  becomes the reading: React's `cancel()` is synchronous and aborts render work without waiting,
  loaders receive `ctx.signal` through the bridge (`request-bridge.ts:53`); the MCP SDK's `cancel()`
  starts `close()` without awaiting it, and tool calls are bounded by the SDK request signal and the
  per-call timeout. Neither needs a wrapper: each settles at once, and the work it does not wait for
  has the request signal. The README of each package gains one sentence.
- **Test home:** the inventory test; `react-router-plugin/test/unit/request-bridge.test.ts` (a
  cancel that settles while a loader is pending, and the loader's signal aborted).

### 3.16 API keys per operation (V13-63; D15 recommended)

- **Decision:** no header-parameter derivation. (1) `schema.headers` naming `Authorization`,
  `Accept` or `Content-Type` (case-insensitive) is left out of the operation's parameters with a
  warning once per route through `onWarning` (§3.6) (OAS 3.1: such a parameter "SHALL be ignored",
  and Swagger UI draws it and never sends it). (2) `deriveSecurity` works with an `apiKey` scheme
  today (it emits `[{ scheme: [] }]`); the README shows
  `securitySchemes: { apiKey: { type: 'apiKey', in: 'header', name: 'X-API-Key' } }` with
  `deriveSecurity: { scheme: 'apiKey' }` and `swagger: { persistAuthorization: true }` (§3.6), and a
  named document per credential kind (§3.6) when an app has both bearer and API-key routes. (3) The
  `auth-plugin` README says the scheme's `name` must equal `apiKey.header`, and that an API key on
  `Authorization` cannot be offered in Swagger UI.
- **Why:** every compared framework documents an API key as a `securitySchemes` entry, never as a
  header parameter (§10 Q6).
- **Developer impact:** a hand-declared `Authorization` header parameter disappears from the
  document with a warning. Upgrade note names it; the way out is a security scheme. The README
  recipe states that `persistAuthorization: true` keeps the key in the browser's `localStorage`.
- **ROADMAP deliverable:** the M143l Outcome's "an API-key header as a parameter" is rewritten to
  "an API key offered per operation through its security scheme", recording D15, in this PR.
- **Test home:** `openapi-plugin/test/unit/openapi-generator.test.ts` (extended).

### 3.18 `@Subscribe` warns when the broker does not confirm fan-out (from M143p's review)

- **Decision:** `decorator-plugin/src/plugin/ingress-registration.ts` keeps the subscription
  `broker.subscribe` returns. When `entry.options?.fanOut === true` and
  `subscription.fanOut !== true`, it logs once through
  `ctx.logger?.warn('@Subscribe fanOut subscription was not confirmed by the broker', { topic, handler: '<Class>.<method>' })`.
  Once per subscription: one decorated method is one `broker.subscribe` call at registration.
  Support is read only from the committed `ISubscription.fanOut` marker
  (`common/src/services/messaging.ts`, M143p #616); nothing reads the broker's type. No refusal,
  matching M143p's declarative path (`messaging-plugin.ts` `subscribeDefinition`, same rule and
  wording).
- **Why:** one capability, every entry point honours the same rule (CLAUDE.md self-review).
- **Developer impact:** additive, a log line where there was silence. Upgrade note:
  "`@Subscribe(topic, { fanOut: true })` warns when the broker does not confirm fan-out." Way out: a
  broker that supports `fanOut`, or drop the option.
- **Test home:** `decorator-plugin/test/unit/` ingress-registration test (extended): a fake broker
  returning `{ fanOut: true }` and `{}`; warns once with the topic for the unconfirmed one; nothing
  for the confirmed one; nothing when `fanOut` was not requested.

## 4. Exported surface — every symbol names its consumer

**Breaking for implementors:** none. Behaviour changes listed in §3 (challenge, grant outage status,
document shape) ship in minor `0.14.0` with upgrade notes.

| Exported symbol                                                                                   | Kind           | Consumer / real code path that READS it                                 |
| ------------------------------------------------------------------------------------------------- | -------------- | ----------------------------------------------------------------------- |
| `RouteMediaTypeDocumentation` (`common`, X1)                                                      | type           | `#normalizeResponse` / `#buildResponses`; `mcp-plugin` POST schema      |
| `FORM_JSON_METADATA`, `withFormJsonMetadata`, `formJsonMetadataOf`, `FormJsonMetadata` (`common`) | symbol/fn/type | `formJson()` brands; `openapi-plugin` `form-fields.ts` and `#hook` read |
| `JSON_SCHEMA_BRAND`, `withJsonSchema`, `jsonSchemaOf` (`common`)                                  | symbol/fn      | `mcp-plugin` brands its POST schemas; `ZodToOpenApi.transform` reads    |
| `computeETag`, `shouldReturn304`, `formatHttpDate`, `ConditionalOptions` (`common`)               | fn/type        | `react-router-plugin` `static-assets.ts`; `static-plugin` after X4      |
| `formJson` (`validation-plugin/zod`)                                                              | fn             | application form schemas; generator via the brand                       |
| `OpenApiDocumentDefinition` (`openapi-plugin`)                                                    | type           | `OpenApiPluginOptions.documents`                                        |
| `OpenApiService.getDocument` (`openapi-plugin`)                                                   | method         | the plugin's per-document spec routes; X7                               |
| `REQUEST_LOCALIZER` (`full-stack-starter`)                                                        | token          | loaders through `getService`; registered by `composeFullStackPlugins`   |

### 4.1 Options — every option names its consumer

| Option                                                           | Consumer                                                                                             | Behavior (per implementation)                                                |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `OpenApiPluginOptions.documents` (`prefixes`, …)                 | plugin route registration, generator                                                                 | §3.6                                                                         |
| `OpenApiGeneratorOptions.onWarning`                              | generator (§3.6 empty document, §3.16 dropped header); set by `OpenApiPlugin` to the logger's `warn` | unset: warnings are discarded (a standalone `OpenApiGenerator` user opts in) |
| `SwaggerOptions.primary`, `.persistAuthorization`                | `swaggerUiHtml`                                                                                      | §3.6; unknown `primary` name refused at construction                         |
| `SwaggerUiOptions.urls`, `.primaryName`, `.persistAuthorization` | Swagger UI config template                                                                           | passed through, escaped                                                      |
| `RequireAuthOptions.strategies`                                  | `requireAuth` guard, `bearerChallenge`                                                               | §3.5                                                                         |
| `ResourceServerOptions.resourceHosts`                            | metadata route, `bearerChallenge`                                                                    | §3.7                                                                         |
| `PagePolicy.intent`                                              | page-route matcher's group selector                                                                  | §3.9                                                                         |
| `ApiResponseConfig.content` (`decorator-plugin`)                 | `buildResponseSchemas` → `schema.response`                                                           | §3.1, D16                                                                    |
| `FullStackStarterOptions.localization`                           | `composeFullStackPlugins`                                                                            | §3.12                                                                        |

## 5. Implementation files

| File                                                                                                                       | Purpose                                                                          |
| -------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `packages/common/src/http.ts` (X1, Core PR)                                                                                | `content` on `RouteResponseDocumentation`                                        |
| `packages/common/src/form/form-json-metadata.ts` (new)                                                                     | §3.3 brand                                                                       |
| `packages/common/src/static/conditional.ts` (new)                                                                          | §3.10 helpers                                                                    |
| `packages/common/src/openapi/json-schema-brand.ts` (new)                                                                   | §3.14 brand                                                                      |
| `packages/common/src/index.ts`                                                                                             | export lines for the three new files                                             |
| `packages/openapi-plugin/src/index.ts`                                                                                     | barrel exports (`OpenApiDocumentDefinition`)                                     |
| `packages/openapi-plugin/src/generators/openapi-generator.ts`                                                              | §3.1, §3.2, §3.3 (`#hook` splice), §3.6 (`onWarning`), §3.13, §3.16              |
| `packages/openapi-plugin/src/generators/form-fields.ts`                                                                    | §3.3 reader                                                                      |
| `packages/openapi-plugin/src/generators/documents.ts` (new)                                                                | §3.6 membership and per-document options                                         |
| `packages/openapi-plugin/src/transformers/zod-to-openapi.ts`                                                               | §3.4; §3.14 branded pass-through                                                 |
| `packages/openapi-plugin/src/plugin/openapi-plugin.ts`                                                                     | §3.6 routes, Swagger options                                                     |
| `packages/openapi-plugin/src/services/openapi-service.ts`                                                                  | `getDocument`, per-document cache                                                |
| `packages/openapi-plugin/src/ui/swagger-ui.ts`                                                                             | §3.6 template options                                                            |
| `packages/validation-plugin/src/zod/form-json.ts` (new) and `src/zod/index.ts`                                             | §3.3                                                                             |
| `packages/auth-plugin/src/resource-server/challenge.ts`                                                                    | §3.5, §3.7                                                                       |
| `packages/auth-plugin/src/resource-server/config.ts`                                                                       | §3.7 per-origin document                                                         |
| `packages/auth-plugin/src/resource-server/metadata-route.ts`                                                               | §3.7                                                                             |
| `packages/auth-plugin/src/interfaces/index.ts`                                                                             | `resourceHosts`; `RequireAuthOptions.strategies`                                 |
| `packages/auth-plugin/src/guards/index.ts`                                                                                 | §3.5 `strategies`                                                                |
| `packages/auth-plugin/src/services/auth-service.ts`, `src/middleware/auth-middleware.ts`                                   | §3.5 strategy name recorded                                                      |
| `packages/auth-plugin/src/issuers/jwt-verifier.ts`, `src/strategies/issuer-strategy.ts`                                    | §3.7 per-request audience                                                        |
| `packages/decorator-plugin/src/decorators/openapi.ts`                                                                      | D16 `ApiResponseConfig.content`                                                  |
| `packages/auth-plugin/src/plugin/auth-plugin.ts`                                                                           | wiring                                                                           |
| `packages/auth-plugin/src/scoped/scoped-guards.ts`, `scoped-policy.ts`, `src/policies/policy-guard.ts`                     | §3.8                                                                             |
| `packages/react-router-plugin/src/interfaces/index.ts`                                                                     | `PagePolicy.intent`                                                              |
| `packages/react-router-plugin/src/policies/page-policies.ts`, `page-route-matcher.ts`                                      | §3.9                                                                             |
| `packages/react-router-plugin/src/assets/static-assets.ts`                                                                 | §3.10                                                                            |
| `packages/static-plugin/src/handler/static-handler.ts`, `src/http/conditional.ts` (deleted)                                | X4 (§3.10)                                                                       |
| `packages/react-router-plugin/src/plugin/react-router-plugin.ts`                                                           | §3.11                                                                            |
| `packages/mcp-plugin/src/plugin/mcp-plugin.ts`, `src/plugin/document.ts` (new)                                             | §3.14                                                                            |
| `packages/starters/full-stack-starter/src/{options,app,index}.ts`, `src/request-localizer-plugin.ts` (new), `package.json` | §3.12                                                                            |
| `packages/openapi-plugin/package.json`                                                                                     | devDependencies `@setu-ts/storage-plugin`, `@setu-ts/mcp-plugin` (`workspace:^`) |
| `ROADMAP.md` M143l Outcome and lanes table                                                                                 | §3.16 wording (D15); `decorator-plugin` joins the Web lane (D16)                 |
| `test/response-stream-cancel-inventory.test.ts`                                                                            | §3.15                                                                            |
| READMEs of the six packages, `docs/pages.md`, `PUBLIC_API.md`, `CHANGELOG.md`, `docs/upgrading.md`                         | the notes in §3                                                                  |

## 6. Test plan (every `src/` file mapped; per-file 90% bar)

Every test below is written first and fails on `develop` (§0.1) except where marked additive.

| Test file                                                                                                      | src covered                                                        | Key assertions                                                                                                                                                                                                                                                                                                               |
| -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `common/test/unit/form-json-metadata.test.ts`                                                                  | `form/form-json-metadata.ts`                                       | brand round-trip; foreign and malformed values read `undefined`; non-enumerable                                                                                                                                                                                                                                              |
| `common/test/unit/static/conditional.test.ts`                                                                  | `static/conditional.ts`                                            | strong/weak ETag; `*`, list, weak compare; INM beats IMS; IMS second precision; HTTP date format                                                                                                                                                                                                                             |
| `common/test/unit/json-schema-brand.test.ts`                                                                   | `openapi/json-schema-brand.ts`                                     | brand round-trip; foreign values `undefined`; non-enumerable                                                                                                                                                                                                                                                                 |
| `openapi-plugin/test/unit/zod-to-openapi.test.ts` (ext.)                                                       | `zod-to-openapi.ts`                                                | a branded JSON Schema passes through verbatim; an unbranded plain object still reads unrepresentable                                                                                                                                                                                                                         |
| `openapi-plugin/test/unit/on-warning.test.ts`                                                                  | generator, `openapi-plugin.ts`                                     | the plugin wires the logger's `warn`; one call per message per service; unset → no throw                                                                                                                                                                                                                                     |
| `openapi-plugin/test/unit/response-content.test.ts`                                                            | `openapi-generator.ts`                                             | `application/pdf: {}`; two media types; `schema`+`content` refused; existing bare-schema output byte-identical                                                                                                                                                                                                               |
| `openapi-plugin/test/unit/upload-bodies.test.ts`                                                               | `openapi-generator.ts`                                             | brand → multipart only; field optional; array unless `maxFiles: 1`; `mimeTypes` encoding; body properties merged; no brand → unchanged                                                                                                                                                                                       |
| `openapi-plugin/test/integration/upload-bodies-live.test.ts`                                                   | generator + real `createUploadMiddleware`                          | document of a real upload route                                                                                                                                                                                                                                                                                              |
| `openapi-plugin/test/unit/form-fields.test.ts` (ext.)                                                          | `form-fields.ts`                                                   | `formJson` field read through optional/nullable/pipe; encoding `application/json`                                                                                                                                                                                                                                            |
| `openapi-plugin/test/integration/form-bodies-live.test.ts` (ext.)                                              | generator, validation middleware                                   | a multipart POST with a JSON part validates as an object; the document's part schema is the inner object                                                                                                                                                                                                                     |
| `validation-plugin/test/unit/form-json.test.ts`                                                                | `zod/form-json.ts`                                                 | string parsed + validated; object validated directly; bad JSON → one `custom` issue on the field; brand present; probe-first against installed zod                                                                                                                                                                           |
| `openapi-plugin/test/unit/form-bodies.test.ts` (ext.)                                                          | `openapi-generator.ts` `#hook`                                     | a `formJson` field is documented as the inner object in every arm; `encoding` only on multipart                                                                                                                                                                                                                              |
| `openapi-plugin/test/unit/component-naming.test.ts` (ext.)                                                     | `zod-to-openapi.ts`                                                | `.meta({ id: 'Thing' })` → one component `Thing`; `.describe()` after `.optional()` → inline; a primitive shared twice → inline; a shared object kept; recursive child kept                                                                                                                                                  |
| `openapi-plugin/test/unit/documents.test.ts`                                                                   | `documents.ts`, `openapi-service.ts`                               | membership by pattern; inheritance; name grammar refusal; unknown `getDocument`; empty-document warning once                                                                                                                                                                                                                 |
| `openapi-plugin/test/unit/swagger-ui.test.ts` (ext.)                                                           | `swagger-ui.ts`                                                    | `urls`, `urls.primaryName`, `persistAuthorization` in the config; escaping of a `</script>` name                                                                                                                                                                                                                             |
| `openapi-plugin/test/integration/documents-live.test.ts`                                                       | `openapi-plugin.ts`                                                | `GET /openapi/v1.json` lists only `/api/v1/*`; the spec routes are in no document                                                                                                                                                                                                                                            |
| `openapi-plugin/test/unit/openapi-generator.test.ts` (ext.)                                                    | generator                                                          | `Authorization` header parameter dropped with one warning                                                                                                                                                                                                                                                                    |
| `openapi-plugin/test/unit/derived-error-responses.test.ts` (ext.)                                              | generator                                                          | `x-setu-idempotency-key: true`, `required` unchanged                                                                                                                                                                                                                                                                         |
| `openapi-plugin/test/integration/mcp-route-document.test.ts`                                                   | generator + real `McpPlugin`                                       | only `POST /mcp`; request body; `200` json + SSE; `202`; `403`                                                                                                                                                                                                                                                               |
| `mcp-plugin/test/unit/mcp-document.test.ts`                                                                    | `plugin/document.ts`, `mcp-plugin.ts`                              | GET/DELETE `excludeFromDocument`; POST schema shape                                                                                                                                                                                                                                                                          |
| `auth-plugin/test/unit/bearer-challenge.test.ts` (ext.)                                                        | `challenge.ts`                                                     | API-key header present → no challenge (both branches); `exclude` path → none; bearer route unchanged; `403` scopes unchanged                                                                                                                                                                                                 |
| `auth-plugin/test/unit/resource-server-config.test.ts` (ext.)                                                  | `config.ts`                                                        | per-origin document; LRU bound; predicate throw → fixed value + one warning; `http://tenant.example` substitution refused → fixed value + one warning                                                                                                                                                                        |
| `auth-plugin/test/integration/resource-server-hosts.test.ts`                                                   | `metadata-route.ts`, `auth-plugin.ts`                              | the §3.7 matrix with `MultiTenancyPlugin` and http-security trusted proxies                                                                                                                                                                                                                                                  |
| `auth-plugin/test/unit/scoped/fail-closed.test.ts` (ext.)                                                      | `scoped-guards.ts`, `scoped-policy.ts`, `policy-guard.ts`          | `source-timeout`/`source-failed`/`grant-limit` → `503` problem body through the scoped guard and through `requirePolicy('scoped-rbac')`; app `can()` → `false`; app-code failures → `403`; a source returning `[]` → `403`; never allowed                                                                                    |
| `auth-plugin/test/integration/scoped-outage.test.ts`                                                           | scoped guard through the kernel                                    | a hanging grant source → `503` at the bound                                                                                                                                                                                                                                                                                  |
| `react-router-plugin/test/unit/page-policies.test.ts` (ext.)                                                   | `page-policies.ts`                                                 | `intent` with `on: 'all'` refused; empty list refused                                                                                                                                                                                                                                                                        |
| `react-router-plugin/test/unit/page-route-matcher.test.ts` (ext.)                                              | `page-route-matcher.ts`                                            | match; other intent skips; missing, duplicated, non-string, JSON body, unparseable, JSON object body with `intent` → decides like a form; no intent field → runs and one warning per route id; two requests to one path with different intents each decide alone (cache keyed by path only); no `formData` → `parseFormBody` |
| `react-router-plugin/test/integration/page-policies-kernel.test.ts` (ext.)                                     | kernel + real `rateLimitMiddleware`, real `createUploadMiddleware` | §3.9 counting matrix; action still reads the form; a multipart upload over the upload policy's `maxBytes` but within the runtime bound still gets the upload policy's `413`; one over the runtime bound gets the runtime's `413`                                                                                             |
| `react-router-plugin/test/unit/static-assets.test.ts` (ext.)                                                   | `static-assets.ts`                                                 | ETag/Last-Modified; `304` both validators; INM wins; no `mtime` → weak ETag, no Last-Modified                                                                                                                                                                                                                                |
| `static-plugin` existing suite (unchanged), `test/unit/conditional.test.ts` (deleted; cases moved to `common`) | `static-handler.ts`                                                | every existing `static-plugin` test passes with no edit; coverage of `static-handler.ts` stays at or above its current numbers                                                                                                                                                                                               |
| `react-router-plugin/test/integration/static-assets-real-files.test.ts` (ext.)                                 | `static-assets.ts` on the real fs                                  | a real `304`                                                                                                                                                                                                                                                                                                                 |
| `react-router-plugin/test/unit/react-router-plugin.test.ts` (ext.)                                             | `react-router-plugin.ts`                                           | `HEAD /robots.txt` → file headers, no body                                                                                                                                                                                                                                                                                   |
| `react-router-plugin/test/unit/request-bridge.test.ts` (ext.)                                                  | `request-bridge.ts`                                                | cancel settles; loader signal aborted                                                                                                                                                                                                                                                                                        |
| `full-stack-starter/test/unit/app.test.ts` (ext.)                                                              | `app.ts`, `options.ts`, `request-localizer-plugin.ts`              | arm present only with the option; both plugins in order; token registered; option plus a second `LocalizationPlugin` throws the kernel's duplicate-name error                                                                                                                                                                |
| `full-stack-starter/test/integration/localization.test.ts`                                                     | `app.ts`, `index.ts`                                               | negotiated localizer through `resolveRequestService`                                                                                                                                                                                                                                                                         |
| `auth-plugin/test/unit/require-auth-strategies.test.ts`                                                        | `guards/index.ts`, `auth-service.ts`, `auth-middleware.ts`         | §3.5 rule 2                                                                                                                                                                                                                                                                                                                  |
| `auth-plugin/test/unit/issuer-audience.test.ts`                                                                | `jwt-verifier.ts`, `issuer-strategy.ts`                            | per-host `aud` accepted on that host only; refused on another host; fixed audiences still accepted                                                                                                                                                                                                                           |
| `decorator-plugin/test/unit/openapi-decorator.test.ts` (ext.)                                                  | `decorators/openapi.ts`                                            | `@ApiResponse({ status: 200, content: { 'application/pdf': {} } })` reaches `schema.response[200].content`                                                                                                                                                                                                                   |
| `openapi-plugin/test/unit/bootstrap-build.test.ts`                                                             | `openapi-plugin.ts`                                                | D17: a `schema`+`content` conflict fails bootstrap; an empty document warns at bootstrap; the served spec is the bootstrap build                                                                                                                                                                                             |
| `test/response-stream-cancel-inventory.test.ts`                                                                | tooling                                                            | rows updated; existing rule test green                                                                                                                                                                                                                                                                                       |
| barrel tests of each package (ext.)                                                                            | `index.ts` files                                                   | new exports present                                                                                                                                                                                                                                                                                                          |

## 7. Verification gates

```bash
git branch --show-current   # MUST be feat/m143l-pages-signin-openapi
pnpm run check:plan
pnpm run fmt:check
pnpm run lint
pnpm run check
pnpm run test:tooling
pnpm test:coverage openapi-plugin auth-plugin react-router-plugin validation-plugin mcp-plugin full-stack-starter common
pnpm run ci:local            # once, on the final commit, through the suite queue
pnpm run test:deno-lane
pnpm run release:publish --dry-run
pnpm run release:verify 0.14.0
```

Security audit: required (§11 — the challenge, resource metadata, grant outage and page policies
cross a trust boundary), by a fresh agent on the committed tree.

## 8. Risks & mitigations

- #614 not merged when §3.2 is reached → §3.2 is the last item; the hand-off tells Zoo code to stop
  before it and report; this session builds it after the merge.
- The Core follow-up (X1) not merged → Zoo code builds it first on its own branch and M143l branches
  from it; the M143l PR is rebased onto `develop` once X1 merges.
- §3.4 changes component names in every document with `.meta()` children → the existing dedup suites
  run unchanged; the README states the rule (C1).
- §3.9 reads the body in the selector → only routes with an intent policy read it; `formData()` is
  memoized (§1); a test proves the action still reads the form.
- §3.7 runs app code per challenge → bounded per-origin cache, throw treated as `false`.
- Zoo code's known failure modes (skipped commits, guessed library shapes, `console.log`, empty
  tests, silent fallbacks, duplicate implementations, manifest drift) → the hand-off prompt's rules
  and the review sweep in Phase 3.

## 9. Out of scope

- Brands on page-route middleware groups in the document (the generator reads static middleware
  only; page routes are excluded from the document by the starter).
- Multi-tenancy exempting the metadata path (X6, Data lane).
- The SDK's binary and idempotency halves (X2, CLI lane); `@ApiResponse({ content })` (X3).
- Changing the ETag form: the shared helper keeps static-plugin's rule (strong `"size-mtimeMs"`,
  weak when `mtime` is absent).

## 10. Compared with (primary sources)

The full report, with every URL, is in this session's notes; the table names the deciding source.

| Decision | Majority / deciding source                                                                                                                                                                                              |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| §3.1     | FastAPI additional-responses (`content: {"image/png": {}}`); springdoc `@Content(mediaType)`; @fastify/swagger content map; OAS 3.1 (empty schema for raw bytes, no `format: binary`)                                   |
| §3.2     | springdoc FAQ (`MultipartFile` derived); Swashbuckle (`IFormFile` inferred); NestJS operations page and @fastify/multipart README (by hand)                                                                             |
| §3.3     | springdoc FAQ `@Encoding(contentType=APPLICATION_JSON)`; NestJS `api-body.decorator.ts` `encoding`; OAS 3.1 Encoding Object default `application/json` for objects                                                      |
| §3.4     | zod.dev/json-schema (`id` → `$def`; `reused` default `inline`); asteasolutions zod-to-openapi README; samchungy zod-openapi README                                                                                      |
| §3.5     | RFC 9110 §11.6.1; RFC 6750 §3; ASP.NET `AuthorizationMiddlewareResultHandler.cs` (challenge per policy scheme); FastAPI `security/http.py`, `api_key.py`                                                                |
| §3.6     | springdoc `GroupedOpenApi.pathsToMatch`; Swashbuckle `DocInclusionPredicate`/`GroupName`; ASP.NET `WithGroupName`; NestJS `include`; swagger-ui `configuration.md` (`urls`, `urls.primaryName`, `persistAuthorization`) |
| §3.7     | RFC 9728 §3.1, §3.3 ("MUST be identical"), §5.1; no framework compared ships per-host resource metadata                                                                                                                 |
| §3.8     | Spring `ExceptionTranslationFilter.java` (rethrows non-auth exceptions); ASP.NET `DefaultAuthorizationService.cs` (no catch); Casbin `Enforce` `(bool, error)`                                                          |
| §3.9     | Remix FAQ (intent in the action); Rails `rate_limit only:`; ASP.NET `[EnableRateLimiting]`; @fastify/rate-limit per route + `createRateLimit()`; express-rate-limit `skip`                                              |
| §3.10    | pillarjs `send`, jshttp `etag`/`fresh`; `react-router-serve` `cli.ts`; @fastify/static; Hono `serveStatic` (none, `hono/etag` opt-in); RFC 9110 §8.8, §13.1.2, §13.1.3                                                  |
| §3.12    | Rails i18n guide (built in); nestjs-i18n, remix-i18next (add-ons); Next.js App Router i18n guide (recipe)                                                                                                               |
| §3.14    | MCP specification 2026-07-28 Streamable HTTP (GET/DELETE SHOULD be 405); 2025-11-25 (GET: SSE or 405)                                                                                                                   |
| §3.16    | OAS 3.1 Parameter Object `name` ("SHALL be ignored"); NestJS `addApiKey`; FastAPI `APIKeyHeader`; springdoc `SecuritySchemeIn.HEADER`                                                                                   |

## 11. Design security review

**Status:** written 2026-11-23 from §3, before implementation; the committed-tree audit checks the
code against it.

- **Challenge (§3.5).** Asset: the client's discovery of the right credential. An attacker cannot
  suppress a challenge for others: the rule reads the request's own headers. A request carrying both
  an API-key header and `Authorization` still gets the challenge. Negative control: a bearer route
  with no API-key header keeps `Bearer`.
- **Resource metadata (§3.7).** Asset: the metadata document's truth. A spoofed `Host` reaches the
  predicate only as the request URL's host when no trusted proxy rewrote it; the predicate is the
  gate; the cache is bounded at 1,000 origins so a flood of hosts cannot grow it. The document stays
  `public, max-age=300`, varying by origin, so it is cached per host by URL. Negative control: a
  predicate that returns `false` publishes the fixed resource.
- **Grant outage (§3.8).** Asset: authorization. `503` never grants; the change is the status code
  only. Negative control: a source returning no grant still answers `403`.
- **Intent policy (§3.9).** Asset: the guard. Fail safe on every unreadable shape; skipped only on a
  well-formed different intent, which runs that intent's code, not the guarded one. Negative
  control: `intent=invite&intent=rename` (two values) runs the policy.
- **`304` (§3.10).** No body on a `304`; validators come from `stat` after containment, so a path
  outside the public root is still refused before any header is computed.
- **Swagger `urls` (§3.6).** Names and URLs are escaped as `specUrl` is; a `</script>` name is a
  test. `persistAuthorization` (off by default) stores entered credentials in the browser's
  `localStorage`; the README says so beside the option.
- **Grant outage side channel (§3.8).** The state key is internal and written only by the evaluator;
  a handler cannot turn a denial into a grant by setting it, only a `403` into a `503`.
- **JSON Schema brand (§3.14).** Passed through verbatim, so only first-party plain objects are
  branded; the brand carries no code.
- **`formJson` (§3.3).** `JSON.parse` on a part already bounded by the body size limit; no reviver,
  no prototype keys honoured beyond what Zod's object parse keeps.

## 12. Decisions (recorded 2026-11-23)

**Maintainer, in this session: "Accept all as revised."** Every recommendation is accepted in its
revised form.

| D   | Answer                                                                                                                                                                                                                                                                                                                                                                                                                               |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| D1  | (a) Core follow-up branch `feat/m143-core-response-content`, built first; this branch merges it                                                                                                                                                                                                                                                                                                                                      |
| D2  | (a) `content` map                                                                                                                                                                                                                                                                                                                                                                                                                    |
| D3  | (a) `formJson(schema)`                                                                                                                                                                                                                                                                                                                                                                                                               |
| D4  | (a) inline single-use and primitive anonymous definitions                                                                                                                                                                                                                                                                                                                                                                            |
| D5  | (d) the API-key rule plus `requireAuth({ strategies })`; no `challenge.exclude` (§3.5)                                                                                                                                                                                                                                                                                                                                               |
| D6  | (a) `documents` by `prefixes` (segment boundary; trailing `/` or `/*` refused)                                                                                                                                                                                                                                                                                                                                                       |
| D7  | (a) revised: `resourceHosts`, and the accepted host's resource is also an accepted audience on that host's requests                                                                                                                                                                                                                                                                                                                  |
| D8  | (a) `503` for `source-timeout`, `source-failed`, `grant-limit`; application-code failures stay `403`                                                                                                                                                                                                                                                                                                                                 |
| D9  | (a) revised: `PagePolicy.intent` from form and JSON bodies within the runtime bound, fail safe, one warning per route with no intent field                                                                                                                                                                                                                                                                                           |
| D10 | (a) for the helper; `static-plugin`'s switch (X4) done in this letter (maintainer 2026-11-24, "M143l does it"); `static-plugin` stays in the Workers lane                                                                                                                                                                                                                                                                            |
| D11 | (a) `localization` option and `REQUEST_LOCALIZER`                                                                                                                                                                                                                                                                                                                                                                                    |
| D12 | (a) `x-setu-idempotency-key: true`                                                                                                                                                                                                                                                                                                                                                                                                   |
| D13 | (a) exclude `GET`/`DELETE`, document `POST`                                                                                                                                                                                                                                                                                                                                                                                          |
| D14 | (a) V13-58 (§3.2) is built after #614 merges; Zoo code's run excludes it                                                                                                                                                                                                                                                                                                                                                             |
| D15 | (a) no header parameter; reserved names dropped with a warning; ROADMAP Outcome reworded                                                                                                                                                                                                                                                                                                                                             |
| D16 | (a) `decorator-plugin` joins the Web lane for `ApiResponseConfig.content`                                                                                                                                                                                                                                                                                                                                                            |
| D19 | (a) an upload route whose body validator lacks `forms: true` is documented multipart, with one warning naming the route (review round 2, maintainer 2026-11-28)                                                                                                                                                                                                                                                                      |
| D20 | (a) a `formJson` part beside a file field: SDK half for M143k (the codegen sends an object part as a JSON `Blob` typed `application/json`); until then the openapi README says `setu client` refuses such a document (review round 2, maintainer 2026-11-28)                                                                                                                                                                         |
| D21 | the `resourceHosts` predicate runs before the per-origin cache on every bearer request, challenge and metadata request for a non-base host, so a host the app stops accepting is refused on its next request (Spring's trusted-issuer resolver tests its predicate before its cache; IdentityModel and passport-jwt call the app's delegate per validation); the cache holds only the built document; maintainer decision 2026-11-28 |
| D22 | the `resourceHosts` warned-origin set keeps one warning per origin over a 1,000-origin LRU with no total budget (Spring, ASP.NET host filtering and Django log every rejected request); maintainer decision 2026-11-28                                                                                                                                                                                                               |
| D23 | a `resourceHosts` predicate result other than `true` (a Promise, any non-boolean) is treated as `false` and warned once, failing closed like a throw (Hono and @fastify/cors await async origin callbacks; async support is out of scope here); maintainer decision 2026-11-28                                                                                                                                                       |
| D24 | a component no operation references after upload inlining is not emitted (FastAPI collects only route-derived models; NestJS leaves unreferenced models out without `extraModels`); the pass runs once at document build; maintainer decision 2026-11-28                                                                                                                                                                             |
| D25 | an intent policy treats a `Content-Type` that lists several media types (a comma outside a quoted parameter, Fetch "get, decode, and split") as unreadable, so the D9 fail-safe runs the policy: the runtime takes the last type of a list while the reader took the first (security audit F1, High); a quoted comma such as `boundary="a,b"` (RFC 2046) is one type; 4–6 ns per normal header; maintainer decision 2026-11-28       |
| D26 | the two `common` commits (`83562bb74`, `RouteResponseDocumentation.content`; `f04abe69f`, the form-JSON and JSON-schema brands and the conditional helpers moved from `static-plugin`) ship in M143l's own pull request as a maintainer-approved out-of-lane `common` edit, not as a separate Core follow-up PR (D1 superseded); recorded in ROADMAP's Core follow-ups; maintainer decision 2026-11-28                               |
| D18 | (a) a multipart body's `intent` is read with the runtime's own `FormData` parser, the one the action uses (raised by review round 1, maintainer 2026-11-27)                                                                                                                                                                                                                                                                          |

| D17 | (a) documents built in `onBootstrap` |

**D18 (2026-11-27).** Comparison as relayed by the coordinator (not independently re-checked): Rails
`params` and Django `request.POST` parse the body once and share the result. That is the
repository's own one-implementation rule (CLAUDE.md self-review): the guard reads what the action
reads. Proof required: a test per runtime (Node, Bun, Deno) with each crafted body, asserting that
the old reader reads a different `intent` than the runtime does, that the policy now runs whenever
the action sees the guarded intent, and that a well-formed different intent still skips it (negative
control).

**D10 conflict, resolved (2026-11-24).** M143o's own D10 (a) (accepted 2026-11-23) put
`static-plugin` in the Workers lane, and M143o has committed its `Vary` change there. Asked who
switches `static-plugin` to the shared helper, the maintainer answered "M143l does it". So this
letter makes the X4 edit (§3.10) as a recorded exception to the lane rule, and the lanes table is
not changed.

## 13. Plan review

**2026-11-23, a freshly spawned agent, against the source at `76833c6d1`.** 19 findings: 3 blockers,
10 should-fix, 6 nits. All taken except where a decision is needed (marked):

- Blockers: §3.14 plain JSON Schema renders `{}` → `withJsonSchema` brand in `common`; §3.8 the
  guard cannot see the outcome and the kernel serves only 4xx hints → internal side channel, guard
  answers `503` itself, policy guard included; §3.9 intent must not enter the match cache → cache
  keyed by path, intent per request.
- Should-fix taken: §3.9 selector bypassing the upload's pre-parse bound (urlencoded, multipart ≤ 64
  KiB only); §3.3 JSON arm and `#hook` splice and `custom` issue; §3.2 optional field and array
  rule; §3.7 `isAcceptableUrl` on the substituted URL, the audience limit named, the cache
  assumption stated; §3.6 `onWarning` channel; §3.6 pattern matching against registered patterns;
  `getDocument` consumer (X7 dropped); §3.12 internal plugin named; ROADMAP Outcome edit (D15);
  §3.15 legal value `'always'`.
- Raised as decisions: `static-plugin` and `decorator-plugin` lanes (D10, D16); per-request audience
  (D7 sub-question).
- Nits taken: shared primitives inline (§3.4); `ConditionalOptions` exported; §9 ETag wording;
  `jwt.header` wording; `persistAuthorization` and `localStorage` in §11.

Checked correct by the reviewer: every §1 citation it opened, the zod probe, async `select`, §3.11,
§3.5 wiring, `OpenApiDocumentOptionsError`, every "(ext.)" file exists, §3.12's token grammar and
factory signature.
