# Milestone 146 — Cached public files, a nonce-based CSP, and field-level encryption

> **Status:** Planning. Branch: `feat/146-assets-csp-field-encryption`. `develop` and `main` are
> protected — all work (implementation + fixes) stays on this one branch until it merges via a
> single PR. Ships in `0.14.0`.

## 0. Objective & scope

An assessment of a browser-heavy identity-verification application (React, OCR and ONNX models,
about 52 MB of self-hosted WASM and model files, camera capture, no CDN) on the full-stack template
found three gaps, each checked against the source. **Part A:** React Router's public files carry no
validators, ranges, precompressed sidecars or streaming, so every visit re-downloads the models and
a 15 MB file passes through memory per request. **Part B:** the security-headers CSP has no
per-request nonce and too few directives, so a strict CSP cannot be combined with React Router's
inline SSR scripts — on exactly the kind of page where an auditor expects one. **Part C:** there is
no field-level encryption for personal data stored through a repository. The three parts share one
branch at the maintainer's direction (2026-12-03) and are built in the order A, B, C.

- **In scope:**
  - **A.** Static-file serving moves into `common` (`sendStaticFile`). `static-plugin` and both
    React Router file handlers serve through it: ETag and `Last-Modified`, 304, single ranges,
    precompressed `.br`/`.gz` sidecars and streaming above 1 MiB. Public files get a configurable
    `Cache-Control`.
  - **B.** A per-request CSP nonce, new CSP directives, report-only mode and cross-origin isolation
    headers in `http-security-plugin`. `cspNonceOf(ctx)` in `common`, and `cspNonceContext` in
    `react-router-plugin`. The nonce is carried through the full-stack template (`entry.server.tsx`,
    `root.tsx`, `setu.config.ts`), the `setu add view` layout, Swagger UI and GraphiQL.
  - **C.** `IFieldKeyring` and `createFieldKeyring` in `common`, with a new `field-keyring`
    capability. An encrypting data-source layer in `database-plugin`: AES-256-GCM per field, a key
    id stored in each value, blind-index equality lookups, and refusals for every query it cannot
    answer. `SecretsPlugin({ fieldKeys })` registers the keyring from named secrets.
- **NOT this milestone:**
  - Writing precompressed sidecars at build in the generated full-stack project. The serving side
    lands here; the build step and its choice of tool is a separate CLI change. The README recipe
    shows how to produce sidecars with the application's own tooling.
  - KMS envelope encryption (a data key wrapped by AWS KMS, GCP KMS or Azure Key Vault). Part C
    takes key material from secrets; a provider port for wrapped keys is a follow-up once a client
    asks.
  - Bulk re-encryption after a key rotation. Old values keep decrypting, and a value is re-encrypted
    under the current key whenever that field is written. A sweep is application-owned; the README
    shows one.
  - Data-retention purging stays application-owned (maintainer decision, 2026-12-03).
  - Scheduler time zones are M145, built in a parallel session.

## 1. Contracts verified from SOURCE (not names)

| Reference                                            | Source (file:line)                                                                                                     | Verified surface / fact                                                                                                                                                                                                                                                                                                                                                            |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `IFileSystem`, `StatResult`                          | `packages/common/src/runtime.ts:56`, `:73`                                                                             | `readFile`, `stat` (`isFile`, `isDirectory`, `size`, optional `mtime`), optional `realPath`, optional `readStream(path, { start, end })` with an inclusive `end`. `readStream` is implemented on Node, Deno and Bun (`packages/runtime/src/adapters/{node,deno,bun}/*-runtime.ts`).                                                                                                |
| `IRuntimeServices.randomBytes`, `.subtle`            | `packages/common/src/runtime.ts:364`, `:366`                                                                           | `randomBytes(length): Uint8Array`; `readonly subtle: SubtleCrypto`. Reached as `ctx.runtime` in a plugin's `register` (`packages/database-plugin/src/plugin/database-plugin.ts:177`).                                                                                                                                                                                              |
| static-plugin serving core                           | `packages/static-plugin/src/handler/static-handler.ts:233`, `:346`                                                     | Internal `serveFile` selects a sidecar, evaluates `If-None-Match`/`If-Modified-Since` against the selected representation, then `serveCompressedFile` answers 206/416/200 with streaming above `maxBufferBytes` (1 MiB default) and no stream opened for `HEAD`. Neither is exported.                                                                                              |
| static-plugin http helpers                           | `packages/static-plugin/src/http/{cache-control,conditional,range,precompressed}.ts`                                   | Pure helpers (`resolveCacheControl`, `computeETag`, `shouldReturn304`, `parseRange`, `isRangeUnsatisfiable`, `shouldHonourRange`, `formatContentRange`, `findPrecompressedSidecar`, `contentEncodingFor`). Not exported from `static-plugin`'s barrel (`packages/static-plugin/src/index.ts`).                                                                                     |
| React Router file handlers                           | `packages/react-router-plugin/src/assets/static-assets.ts:65`, `:111`, `:168`                                          | `createContainedReader` reads whole files with `readFile`. The asset handler sends `immutable` and the public-file handler sends `public, max-age=0, must-revalidate`; neither sends a validator or honours `Range`. Both are exported from the barrel.                                                                                                                            |
| React Router wiring                                  | `packages/react-router-plugin/src/plugin/react-router-plugin.ts:168`–`256`                                             | Public files only on the `GET` catch-all; the explicit `HEAD` catch-all uses the render definition. The asset route is registered for `GET`; the kernel router answers `HEAD` from any `GET` route, ranking a specific `GET /assets/*` above the `HEAD /*` catch-all (`packages/kernel/src/router/router.ts:530`–`:538`). `publicFiles?: boolean` (`src/interfaces/index.ts:192`). |
| React Router nonce                                   | `node_modules/.pnpm/react-router@8.5.1…/dist/development/lib/dom/ssr/server.d.ts`                                      | `ServerRouterProps.nonce` is "used as the default for nonce-aware components such as `<Links>`, `<Scripts>`, and `<ScrollRestoration>`" (`components.js:133`, `:194`, `:477` read `contextNonce` from the framework context). No public `useNonce` hook exists.                                                                                                                    |
| `handleRequest` signature                            | `…/react-router/dist/development/lib/server-runtime/build.d.ts:51`                                                     | `(request, responseStatusCode, responseHeaders, context: EntryContext, loadContext: RouterContextProvider)`.                                                                                                                                                                                                                                                                       |
| Load context                                         | `packages/react-router-plugin/src/handler/load-context.ts:37`; `handler/context-keys.ts`                               | `applyDefaultLoadContext` sets `servicesContext`, the service resolver and `userContext`. Keys are `{ defaultValue }` objects; `servicesContext`/`userContext` are exported by value.                                                                                                                                                                                              |
| `securityHeadersMiddleware`                          | `packages/http-security-plugin/src/middleware/security-headers-middleware.ts:12`, `:96`, `:192`                        | CSP options: `default/script/style/img/connect/font/object/media/frame-src` and `reportUri`. Headers are built once into one frozen record applied with `setHeaders`. No COOP/COEP/CORP.                                                                                                                                                                                           |
| Request origin pattern                               | `packages/common/src/request-origin.ts`; `packages/common/src/state-keys.ts:53`–`60`                                   | `http-security-plugin` publishes `REQUEST_ORIGIN_STATE_KEY`; consumers read it through `requestOriginOf(ctx)` in `common`. Keys follow `<owner-package>:<kebab-key>`.                                                                                                                                                                                                              |
| Per-visitor signal                                   | `packages/common/src/services/per-visitor-response.ts`; `packages/cache-plugin/src/middleware/cache-middleware.ts:186` | `cacheMiddleware` (and `cloudflare-plugin`'s Cache API middleware) never stores a response with `PER_VISITOR_RESPONSE_STATE_KEY === true`.                                                                                                                                                                                                                                         |
| `IRequestContext.services`                           | `packages/common/src/http.ts:424`                                                                                      | `readonly services: IServiceRegistry` on every request context. Resolving `CAPABILITIES.RUNTIME` from it at request time has a precedent: `auth-plugin`'s `rateLimitMiddleware` (`src/middleware/rate-limit-middleware.ts:206`).                                                                                                                                                   |
| Swagger UI page                                      | `packages/openapi-plugin/src/ui/swagger-ui.ts:110`, `:194`; `src/plugin/openapi-plugin.ts:246`                         | One inline `<style>`, two asset `<script>`s and one inline `<script>`. The HTML is built once at registration and sent as-is per request.                                                                                                                                                                                                                                          |
| GraphiQL page                                        | `packages/graphql-plugin/src/ui/graphiql.ts:33`; `src/http/graphql-handler.ts:367`                                     | Built per GraphiQL request; one inline `<style>`, three CDN `<script src>`s and one inline `<script>`.                                                                                                                                                                                                                                                                             |
| Full-stack template                                  | `packages/cli/src/templates/full-stack-app-files.ts:40`, `:106`; `templates/full-stack.ts:176`                         | `root.tsx` renders an inline theme `<script dangerouslySetInnerHTML>`, `<ScrollRestoration />`, `<Scripts />`. `entry.server.tsx` renders `<ServerRouter context url />` through `renderToReadableStream` and ignores `loadContext`. `setu.config.ts` sets only `httpSecurity.headers.referrerPolicy`.                                                                             |
| `setu add view` layout                               | `packages/cli/src/commands/add-view.ts:309`, `:327`–`:402`                                                             | Two inline `<script>`s (theme, toggle) in the generated `Layout`; the controller calls `renderView(ctx, Home, {})`.                                                                                                                                                                                                                                                                |
| `IDataSource`, `NormalizedQuery`, `FilterExpression` | `packages/common/src/services/database.ts:76`–`:311`                                                                   | `findAll(query)`, `findById`, `create`, `update`, `delete`, optional `updateWhere(id, data, where)`, `deleteWhere(id, where)`, `findPage(query)`, `count(where, filter?)`. `NormalizedQuery` = `where`, `filter?`, `orderBy`, `limit`, `offset`, `cursor?`, `select`. A comparison's `field` is a name or a path array.                                                            |
| `WritePrecondition`                                  | `packages/common/src/services/write-precondition.ts:16`                                                                | `Readonly<Record<string, string \| number>>`.                                                                                                                                                                                                                                                                                                                                      |
| Data-source seam in `DatabaseService`                | `packages/database-plugin/src/services/database-service.ts:326`, `:370`, `:537`                                        | Both `getRepository` and the unit-of-work factory pass every data source through the private `wrapDataSource(entity, ds)`; this is the single place that sees every repository call on every backend.                                                                                                                                                                              |
| `DatabaseConnectionOptions`                          | `packages/database-plugin/src/interfaces/index.ts:327`                                                                 | Shared by every built-in arm and `'custom'` (`readiness`, `name`, …).                                                                                                                                                                                                                                                                                                              |
| AES-GCM precedent                                    | `packages/session-plugin/src/codec/crypto.ts`                                                                          | HKDF-derived AES-GCM and HMAC keys from secret strings over `runtime.subtle`, a random IV from `runtime.randomBytes`, key ids in the envelope.                                                                                                                                                                                                                                     |
| `ISecretManager`                                     | `packages/common/src/services/secrets.ts:22`                                                                           | `get(name)`, `has(name)`, `rotate(name, value)` — strings only; no encrypt/decrypt.                                                                                                                                                                                                                                                                                                |
| Capability grammar and typed map                     | `packages/common/src/tokens.ts:159`; `packages/common/src/capability-services.ts:78`, `:116`                           | Tokens are lowercase kebab-case branded constants; `CapabilityServices` maps each token to its interface (`secrets: ISecretManager`).                                                                                                                                                                                                                                              |
| Plugin dependencies                                  | `packages/kernel/src/registry/plugin-resolver.ts:38`–`:42`, `:126`                                                     | A `dependencies` entry is a capability token; a missing provider throws `Plugin '<name>' depends on capability '<token>', but no registered plugin provides it.` and orders the provider first.                                                                                                                                                                                    |

## 2. Committed-doc conflicts — resolved here, shipped as named doc deliverables

| #   | Conflict                                                                                                                                                                                                                                        | Resolution (picked side)                                                                                                                                                                             | Doc deliverable (same PR)                                                                                   |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| C1  | AI_GUIDELINES §2.1 says `common` holds "no runtime behavior" beyond pure type utilities, while `common` already ships `contentTypeFor`, `isLexicallyContained`, the multipart parser and the breaker window.                                    | The code is the precedent: shared request-handling helpers that two plugins need live in `common` (the M70n content-type precedent). Part A adds `sendStaticFile`, Part C adds `createFieldKeyring`. | AI_GUIDELINES §2.1 gains one sentence naming shared, dependency-free helpers that two or more plugins call. |
| C2  | The full-stack generated README says "If adding a CSP, allow the inline theme script by hash or nonce" (`full-stack-app-files.ts:932`), and the `add view` layout comment says the same. After Part B the template ships the CSP and the nonce. | The generated text describes the shipped CSP.                                                                                                                                                        | The two generated sentences, `docs/mvc.md` (which names CSP), and the http-security README.                 |

## 3. Design decisions

### 3.1 A — one serving function in `common`

- **Decision:** `packages/common/src/static/` gains `cache-control.ts`, `conditional.ts`, `range.ts`
  and `precompressed.ts`, moved from `static-plugin` with one edit: their `@setu-ts/common` imports
  (`StatResult`, `IFileSystem`, `contentTypeFor`) become relative imports. It also gets
  `serve-file.ts` holding `sendStaticFile(ctx, options)`: the body of today's `serveFile` +
  `serveCompressedFile` + `formatHttpDate`. Only `sendStaticFile` and its options type are exported
  from the barrel; the moved helpers stay internal to `common`. `static-plugin`'s
  `createStaticHandler` keeps its path resolution, fallback and index handling and calls
  `sendStaticFile` where it called `serveFile`. The `static-plugin/src/http/` folder is deleted.
- **Why:** one implementation for both plugins (CLAUDE.md "one capability, one implementation"). A
  plugin cannot import another, and `static-plugin` cannot share `GET /*` with React Router.
- **Test home:**
  - `common/test/unit/static/{cache-control,conditional,range,precompressed}.test.ts`, moved from
    `static-plugin/test/unit/` with their import paths changed;
  - `common/test/unit/static/serve-file.test.ts`;
  - `static-plugin/test/unit/static-handler.test.ts`, which stays as it is;
  - `static-plugin/test/unit/review-regressions.test.ts`, which imports `isEncodingAcceptable` and
    `parseRange` from the deleted `src/http/` (`:15`–`:16`). `common` exports only `.` and
    `./breaker-window`, so those two assertions move to the `common` helper tests with their
    assertions unchanged. The handler assertions in the file stay where they are.

### 3.2 A — React Router handlers serve through `sendStaticFile`

- **Decision:** `createContainedReader` becomes `createContainedResolver(fs, baseDir)`, keeping the
  same lexical and `realPath` checks, and answers `{ path, stat }` for a regular file or
  `undefined`. Both handlers call `sendStaticFile`.
- **Sidecar containment:** `SendStaticFileOptions` takes an optional
  `contains(path): Promise<boolean>`. `sendStaticFile` runs it on the selected sidecar before
  serving it, and a sidecar that fails it is ignored, so the original file is served.
  `findPrecompressedSidecar` stats `${path}.br` with no `realPath` check
  (`static-plugin/src/http/precompressed.ts:125`–`:140`), so without this a symlinked `app.js.br`
  pointing outside the build root would be served. React Router passes the resolver's `realPath`
  check. `static-plugin` passes its own root check, which closes the same hole there. Assets get
  `Cache-Control: public, max-age=31536000, immutable`; public files get `publicFiles.cacheControl`,
  or `public, max-age=0, must-revalidate` by default. A directory is a miss: public files fall
  through to SSR, and assets answer 404.
- **Who sees what:** every response carries `ETag` and `Last-Modified`, and answers 304, a single
  `Range`, 416, and `.br`/`.gz` sidecars with `Vary: Accept-Encoding`. Files above 1 MiB stream.
- **`HEAD` requests:** the kernel router already answers `HEAD /assets/*` from the `GET` asset
  route. Only the explicit `HEAD` catch-all changes: it uses the `GET` definition, so
  `HEAD /robots.txt` answers the file's headers with no body.
- **`publicFiles`:** widens to `boolean | ReactRouterPublicFilesOptions`, with
  `{ cacheControl?: string | ((requestPath: string) => string) }`.
- **Why:** the KYC models re-download on every visit today. With validators a revisit costs a 304;
  with a long `cacheControl` on versioned file names it costs nothing.
- **Test home:** `react-router-plugin/test/unit/static-assets.test.ts` (extended) and
  `test/integration/public-files-caching.test.ts`: 304 on a matching `If-None-Match`, a 206 for
  `bytes=0-9`, a `.br` sidecar chosen under `Accept-Encoding: br`, the configured `cacheControl`,
  `HEAD` without a body, and streaming above 1 MiB through a fake `readStream` that records the
  call. A symlinked `.br` sidecar whose real path leaves the root is not served, on both plugins
  (`common/test/unit/static/serve-file.test.ts` and the React Router integration test).

### 3.3 B — the nonce and the CSP header

- **Decision:**
  - `ContentSecurityPolicyOptions` gains `workerSrc`, `manifestSrc`, `frameAncestors`, `baseUri`,
    `formAction`, `upgradeInsecureRequests: boolean`, `nonce: boolean`, `styleNonce: boolean` and
    `reportOnly: boolean`.
  - With `nonce: true`, each request gets 16 bytes from `runtime.randomBytes`, base64-encoded.
    `'nonce-<value>'` is appended to `script-src`, and to `style-src` when `styleNonce` is true.
  - `nonce: true` without `scriptSrc`, or `styleNonce: true` without `nonce` or without `styleSrc`,
    throws a `RangeError` naming the missing option when the middleware is constructed. A nonce that
    no directive names protects nothing.
  - The header string is precomputed as literal segments with the nonce between them: twice with
    `styleNonce`, once without. Per-request work is one `randomBytes` call and one join.
  - `reportOnly: true` sends `Content-Security-Policy-Report-Only` instead. Browsers ignore
    `upgrade-insecure-requests` in a report-only policy, so the README and the option's JSDoc say it
    takes effect only when enforced.
  - The nonce is published under `CSP_NONCE_STATE_KEY` (`'http-security-plugin:csp-nonce'`).
- **Where the random bytes come from:** the middleware resolves `CAPABILITIES.RUNTIME` from
  `ctx.services` on its first nonce request and keeps it, so `HttpSecurityPlugin()` and a directly
  constructed `securityHeadersMiddleware()` share one mechanism and need no extra parameter.
- **Why:** this is CSP Level 3's nonce plus `'strict-dynamic'` model, the strict CSP that Google's
  CSP guidance and auditors expect. `styleNonce` stays separate because a nonce in `style-src`
  disables `'unsafe-inline'` for style attributes, which React components emit.
- **Test home:** `http-security-plugin/test/unit/security-headers-csp.test.ts` asserts:
  - each new directive's text, and their order;
  - a different nonce on two requests, and the nonce in the header equals `cspNonceOf(ctx)`;
  - the report-only header name, and each `RangeError`;
  - both entry points under the same non-default options, with identical headers.

### 3.4 B — reading the nonce, and caches

- **Decision (maintainer, 2026-12-03):** a response that embeds the nonce is never shared.
  - The middleware publishes a `CspNonceSlot { readonly value: string; read: boolean }` under
    `CSP_NONCE_STATE_KEY`.
  - `cspNonceOf(ctx): string | undefined` in `common/src/csp-nonce.ts` returns `slot.value`, sets
    `slot.read = true`, and calls `markPerVisitorResponse(ctx)`.
  - `markPerVisitorResponse(ctx)` is a new `common` helper in
    `src/services/per-visitor-response.ts`. It sets `PER_VISITOR_RESPONSE_STATE_KEY` to `true` and
    `Cache-Control: private, no-store`, so `cacheMiddleware` and the Workers Cache API middleware
    never store the body, and neither does a CDN.
  - After `await next()`, the security-headers middleware sets `Cache-Control: private, no-store`
    again when `slot.read` is true. A route that set `public, max-age` after reading the nonce, such
    as a React Router `headers` export, still ends `private, no-store`. Unlike the session plugin,
    which keeps an explicit `public` with a warning, a reused nonce defeats the CSP, so nothing
    keeps it.
  - One shape for both plugins: the `'private, no-store'` value moves to `common` as
    `PRIVATE_NO_STORE`, and `session-plugin`'s `PRIVATE_DIRECTIVE`
    (`src/services/cache-marking.ts:33`) re-exports it.
  - A response that never reads the nonce (JSON, a file) stays cacheable.
- **Why:** a stored page would hand every later visitor the same nonce, which defeats it. Marking at
  the read keeps the cost on the responses that embed the nonce.
- **Test home:**
  - `common/test/unit/csp-nonce.test.ts`: absent → `undefined` and no mark; present → value, state
    mark and header.
  - `http-security-plugin/test/unit/security-headers-csp.test.ts`: a handler that reads the nonce
    and then sets `public, max-age=600` ends `private, no-store`; one that does not read it keeps
    `public, max-age=600`.
  - `cache-plugin/test/integration/csp-nonce-cache.test.ts`: a handler that reads the nonce is not
    stored, and one that does not is stored.

### 3.5 B — consumers of the nonce

- **React Router.** `applyDefaultLoadContext` sets a new exported `cspNonceContext`
  (`RouterContextKey<string | null>`, default `null`) from `cspNonceOf(ctx)`. It reads the nonce
  only when the middleware published one, so a request without CSP marks nothing. With a nonce
  configured, every React Router response is therefore per-visitor, single-fetch `.data` responses
  included, and is never stored by an in-app cache. That is accepted: a document embeds the nonce,
  and a `.data` request is not an in-app caching target.
- **Full-stack template, `app/entry.server.tsx`.**
  - Takes `loadContext`, reads `loadContext.get(cspNonceContext) ?? undefined`, and passes `nonce`
    to `renderToReadableStream`, to `<ServerRouter nonce>`, and to a `NonceContext` provider.
  - `NonceContext` lives in a new client-safe `app/lib/nonce.ts`.
- **Full-stack template, `root.tsx`.** The theme script reads `useContext(NonceContext)` and carries
  `nonce` and `suppressHydrationWarning`. The client renders no provider, and the browser hides the
  attribute's value, so the element needs no hydration patch. `<Scripts>` and `<ScrollRestoration>`
  inherit `ServerRouter`'s nonce.
- **Full-stack template, `setu.config.ts`** generates:
  - `contentSecurityPolicy: { nonce: true, defaultSrc: "'self'", scriptSrc: "'self' 'strict-dynamic'", styleSrc: "'self' 'unsafe-inline'", imgSrc: "'self' data:", connectSrc: "'self'", objectSrc: "'none'", baseUri: "'self'", frameAncestors: "'none'", formAction: "'self'", reportOnly: ssr !== undefined && 'mode' in ssr && ssr.mode === 'development' }`.
  - Report-only only under the Vite development server (the only caller passing
    `mode: 'development'`), because it injects inline styles and an HMR websocket on a per-member
    port. The generated README tells developers to read the CSP reports in the browser console
    before deploying, since production enforces the same policy.
  - **WebAssembly and workers.** That policy blocks WebAssembly compilation, which needs
    `'wasm-unsafe-eval'` in `script-src`. Workers fall back to `script-src`; the browser gate
    measured that Chromium starts a worker a nonced script creates under `'strict-dynamic'`, and the
    recipe sets `worker-src` to name the sources for every browser. The generated policy stays
    without both, since most pages run neither. The http-security README and the generated README
    carry a recipe that adds `'wasm-unsafe-eval'` to `scriptSrc` and sets
    `workerSrc: "'self' blob:"`, plus `crossOriginOpenerPolicy: 'same-origin'` and
    `crossOriginEmbedderPolicy: 'require-corp'` for threaded WASM, for the WASM/model use case this
    milestone came from.
- **`setu add view`.** `Layout` takes `nonce?: string` and puts it on both scripts. The page
  forwards it, and the controller passes `{ nonce: cspNonceOf(ctx) }`.
- **Swagger UI and GraphiQL.**
  - `swaggerUiHtml` and `graphiqlHtml` take an optional `nonce`, and write `nonce="…"` on every
    `<script>`, `<style>` and `<link rel="stylesheet">` they emit.
  - That includes the CDN stylesheets: Swagger UI under `swagger.assets: 'cdn'`
    (`openapi-plugin/src/ui/swagger-ui.ts:116`, `:205`), which the template can generate, and
    GraphiQL's unpkg stylesheet (`graphql-plugin/src/ui/graphiql.ts:49`).
  - Nonce-matching for stylesheets applies only where `style-src` carries the nonce. So the
    generated full-stack config names the Swagger CDN origin in `styleSrc` and `scriptSrc` for the
    `cdn` arm, which the CLI already knows when it writes `openapi: { swagger: { assets: 'cdn' } }`.
    GraphiQL is not part of the template, and its README names the unpkg origin an application must
    allow.
  - Both plugins build the page once with a marker nonce, split it at the marker at registration,
    and join the parts with `cspNonceOf(ctx)` per request (attribute omitted when there is none).
  - GraphiQL's CDN scripts load under `'strict-dynamic'` because they carry the nonce.
  - GraphiQL's four unpkg files are pinned (`graphiql@4.1.2`, `react`/`react-dom@18.3.1`) with
    SHA-384 `integrity` and `crossorigin="anonymous"` (§10.4 F9).
- **Full-stack starter.** No source change: `httpSecurity.headers` already passes through
  `fullStackHttpSecurityOptions`. A test proves the CSP, nonce included, reaches a page rendered
  through the starter.
- **Test home:**
  - `react-router-plugin/test/unit/load-context.test.ts`;
  - `cli/test/unit/full-stack-template.test.ts` and `add-view.test.ts` for the generated text;
  - `cli/test/e2e/scaffold-runs-e2e.test.ts` (a booted full-stack project answers a page whose
    script tags carry the nonce in its CSP header, and `/docs` under the template CSP carries the
    nonce on every script, style and stylesheet link);
  - `openapi-plugin/test/unit/swagger-ui.test.ts`, `graphql-plugin/test/unit/graphiql.test.ts`;
  - `full-stack-starter/test/integration/csp.test.ts`.

### 3.6 B — cross-origin isolation headers

- **Decision (maintainer, 2026-12-03):**
  - `SecurityHeadersOptions` gains `crossOriginOpenerPolicy`, `crossOriginEmbedderPolicy` and
    `crossOriginResourcePolicy`, each `string | false`.
  - `Cross-Origin-Opener-Policy: same-origin-allow-popups` becomes a default. It cuts a cross-origin
    opener's handle on the app's window, while popups the app itself opens keep their
    `window.opener`. `false` omits it.
  - COEP and CORP have no default.
  - An application that needs `crossOriginIsolated` (ONNX Runtime Web's threaded WASM) sets
    `crossOriginOpenerPolicy: 'same-origin'` and `crossOriginEmbedderPolicy: 'require-corp'`
    explicitly. The WASM recipe (§3.5) says so.
- **Why:** frameworks disagree on defaults:

  | Framework              | COOP default  | CORP default  | COEP default |
  | ---------------------- | ------------- | ------------- | ------------ |
  | Helmet 8               | `same-origin` | `same-origin` | none         |
  | Django 5               | `same-origin` | none          | none         |
  | Rails, Spring, Laravel | none          | none          | none         |

  `same-origin-allow-popups` keeps the protection against a hostile opener without breaking an
  application's own popups. CORP `same-origin` would break any other origin embedding the app's
  images or fonts, so it stays opt-in.

- **Test home:** `security-headers-csp.test.ts`: the COOP default value, `false` omitting it, each
  header when set, and the isolation pair together.

### 3.7 C — the key port and keyring

- **Decision:** `common/src/services/field-keys.ts` exports:
  - `IFieldKeyring { readonly currentKeyId: string; encryptionKey(keyId): Promise<CryptoKey | undefined>; blindIndexKey(): Promise<CryptoKey | undefined> }`;
  - `FieldKeyMaterial { current: string; keys: Record<string, string>; blindIndex?: string }`;
  - `createFieldKeyring(subtle, material): IFieldKeyring`.
- **How `createFieldKeyring` derives keys:** HKDF-SHA256 from each secret string, with salt
  `setu-ts-field-keys-v1` and info `aes-256-gcm` or `hmac-sha256-blind-index`, as `session-plugin`
  does.
- **What it refuses, with a `RangeError` that names the key id, never the value:**
  - a key id outside `^[A-Za-z0-9_-]{1,32}$`;
  - `current` missing from `keys`;
  - a secret shorter than 32 bytes in UTF-8, the same floor as `JWT_SECRET`.
- **Memoization:** derived keys are kept per id, imported with `extractable: false`.
- **IV limit:** with 96-bit random IVs, NIST SP 800-38D bounds one key to about 2^32 encryptions.
  The README says so and recommends rotating `current` well before that count. No counter is kept.
- **New capability:** `CAPABILITIES.FIELD_KEYRING = 'field-keyring'`, mapped in `CapabilityServices`
  to `IFieldKeyring`.
- **Why:** key material comes from secret strings, as session secrets already do, so any
  `secrets-plugin` provider (environment, Vault, AWS, GCP, Azure) can hold it. Explicit key ids keep
  stored values stable across rotation.
- **Test home:** `common/test/unit/field-keys.test.ts`.

### 3.8 C — `SecretsPlugin({ fieldKeys })`

- **Decision:**
  - `fieldKeys?: SecretsFieldKeysOptions { current: string; keys: Record<string, string /* secret name */>; blindIndex?: string /* secret name */ }`.
  - When set, the plugin adds `field-keyring` to `provides` and registers an `IFieldKeyring`.
  - On first use, that keyring reads each named secret through its own `SecretsService`, then
    delegates to `createFieldKeyring(ctx.runtime.subtle, …)`. A failed read is not memoized, so the
    next call retries.
  - The option is validated at `register` with the same grammar as §3.7.
- **Why:** one key-derivation implementation (§3.7); the plugin only names where the strings live.
- **Test home:** `secrets-plugin/test/unit/field-keys.test.ts` and
  `test/integration/field-keys-database.test.ts`, with `DatabasePlugin` encryption resolving the
  keyring through the capability.

### 3.9 C — the encrypting data source

- **Decision:** `DatabaseConnectionOptions.encryption?: DatabaseEncryptionOptions`:
  - `entities: Record<entity, EncryptedEntityOptions>`, where
    `EncryptedEntityOptions = { fields: Record<field, true | EncryptedFieldOptions>; tenantColumn?: string; keyFields?: readonly string[] }`
    and
    `EncryptedFieldOptions = { blindIndex: { column: string; normalize?: (value: unknown) => string } }`;
  - `keyring?: IFieldKeyring`;
  - `plaintextReads?: 'refuse' | 'allow'`, default `'refuse'`.
- **Configuration:**
  - `DatabasePlugin` validates the config at `register` and throws `FieldEncryptionConfigError` for:
    a field name containing `.`; an empty field map; a blind-index column that is also an encrypted
    field; and a blind-index column used twice in one entity.
  - **Key fields.** An encrypted key field would make `findById`, `update`, `delete` and `*Where`
    never match, so the layer refuses it. It learns the key from the data source:
    - Every built-in data source already holds its key columns: Prisma
      `entities[e].keyColumns ?? ['id']` (`prisma-adapter.ts:517`, `:586`), Drizzle
      `entities[e].primaryKey ?? 'id'` (`drizzle-adapter.ts:863`–`:864`), the memory adapter's
      `primaryKey` (`memory-adapter.ts:696`), and the Mongo, Cosmos, Dynamo and Bigtable mappings.
    - Each reports those columns through a new internal symbol, `KEY_COLUMNS`, the way the Drizzle
      source already reports `FIELD_FOR_COLUMN`. The symbol is not exported from the barrel.
    - The first time `wrapDataSource` wraps an encrypted entity's data source, it reads
      `KEY_COLUMNS` if present, and otherwise `encryption.entities[e].keyFields`. An encrypted field
      among them throws `FieldEncryptionConfigError`.
    - **The uncovered case** is a data source that does not report its key: a `'custom'` adapter,
      `cloudflare-plugin`'s D1 adapter included. When its entity also declares no `keyFields`, that
      first wrap throws `FieldEncryptionConfigError` naming the entity and telling the application
      to declare `keyFields`. So the entity is refused at first use, never silently mismatched. The
      README documents this, and a test drives it with a custom data source that has no symbol.
    - At call time, `EncryptedFieldQueryError` (`operation: 'key'`) also refuses an `EntityKey`
      record that names an encrypted field.
    - A conformance table in the tests asserts that every built-in arm's data source reports
      `KEY_COLUMNS` matching its configured key.
  - **Names.** Every binding string below is length-prefixed:
    `sfe1|<len>:<entity>|<len>:<field>|<len>:<keyId>|<len>:<tenant>`, with `<len>` the UTF-16
    length. Entity, field and tenant values containing `:` or `|` therefore cannot collide.
  - **Missing blind-index key.** A field with `blindIndex` when `keyring.blindIndexKey()` resolves
    `undefined` throws `FieldEncryptionConfigError` at its first write or query, naming the entity
    and field. A test covers it.
  - Without `keyring`, the plugin adds `field-keyring` to `dependencies`, so a missing provider
    fails start by name. It resolves the keyring from `ctx.services` at `register`.
  - The plugin hands the built encryption to its `DatabaseService` through an internal
    `applyFieldEncryption(service, encryption)` (not barrel-exported), so the public constructor is
    unchanged. `wrapDataSource` applies `encryptingDataSource(entity, ds, …)` first, innermost, so
    the query logger sees only ciphertext and blind-index values.
- **Stored value:** `sfe1:<keyId>:<iv b64url>:<ciphertext b64url>`.
  - AES-256-GCM with a 12-byte random IV and a 128-bit tag.
    - Additional data is the length-prefixed `sfe1|entity|field|keyId|tenant`, so a value moved to
      another field, entity or tenant fails to decrypt.
  - The plaintext is `JSON.stringify(value)`, and decryption gives back `JSON.parse` of it, so a
    `Date` reads back as its ISO string; the README says so.
  - `null` and `undefined` are stored as they are, so nullness is visible; the README says so too.
  - **Column types:** ciphertext is text, so every encrypted field's column must be a text type. A
    Drizzle `date` or `integer` column refuses it. The README names this, and the blind-index column
    is text too.
- **Tenant binding (maintainer, 2026-12-03).** For an entity with `tenantColumn`, the tenant id is
  part of both the additional data and the blind-index input (empty for an entity without one). It
  reaches the data-source layer as a column value, because that is how tenant scoping already
  arrives there. `DatabaseTenantDataStore` stamps the column on create, and conjoins it into every
  read and into the `updateWhere`/`deleteWhere` precondition
  (`src/tenancy/database-tenant-data-store.ts:320`–`:345`). The layer takes it as follows:
  - **create:** `data[tenantColumn]`. A missing or `null` value throws `EncryptedFieldQueryError`
    (`operation: 'tenant'`).
  - **reads:** each returned row's own `tenantColumn` value, so decryption needs no request context.
  - **queries that use a blind index:** a top-level equality on `tenantColumn` in the same `where`
    or top-level `and` filter (or the precondition). The tenant store always adds one. Without it
    the lookup throws `EncryptedFieldQueryError` (`operation: 'tenant'`), because the index value
    cannot be computed.
  - **`update(id, data)` and `updateWhere` without the tenant in the precondition:** the layer first
    reads the row through the same data source, so inside the same unit of work, to take its tenant
    value. The tenant store's fallback for a backend without `updateWhere` is this path. A missing
    row answers as the adapter's own `update` does.
  - **Moving a row between tenants** needs the application to read the plaintext and write it again
    under the new tenant. The tenant store already refuses a tenant change in an update. The README
    says so.
- **Reads:**
  - Every row from `findAll`, `findById`, `findPage`, `create`, `update` and `updateWhere` is
    decrypted, and its blind-index columns are removed.
  - A malformed value, an unknown key id or a failed tag throws `FieldDecryptionError` (`entity`,
    `field`, `reason`; never the value).
  - A value without the `sfe1:` prefix is returned as it is under `plaintextReads: 'allow'`, and
    otherwise throws with reason `'plaintext'`. `'allow'` is for migration only: anyone with write
    access to the database can then substitute a plaintext value that reads back as genuine. The
    option's JSDoc and the README say so and tell the application to remove it once the data is
    rewritten.
- **Writes:**
  - `create`/`update`/`updateWhere` encrypt each named field present in `data` under the current key
    and, for a field with a blind index, set the column to
    `b64url(HMAC(blindKey, lengthPrefixed(entity, field, tenant) + normalize(value)))`. Equal values
    in two tenants therefore get different index values.
  - **The default `normalize`** is canonical rather than `String`:
    - a string passes through;
    - a finite number and a boolean become `JSON.stringify(value)`;
    - a `Date` becomes `toISOString()`, which matches what the stored value reads back as and does
      not depend on the server's time zone;
    - anything else (an object, an array, `NaN`, a bigint) throws `FieldEncryptionConfigError`
      unless the field configures its own `normalize`. `String` would turn every object into
      `[object Object]` and make them all equal.
  - A `null` field sets the column to `null`.
  - `data` that names a blind-index column throws `EncryptedFieldQueryError` (`operation: 'write'`).
- **Queries (`findAll`, `findPage`, `count`, `updateWhere`/`deleteWhere` preconditions):**
  - An equality on an encrypted field becomes an equality on its blind-index column: a `where`
    entry, a filter `eq`, each member of a filter `in`, or a precondition entry.
  - Any other operator, an encrypted field without a blind index, or a path whose first segment is
    encrypted throws `EncryptedFieldQueryError` naming the entity, field and operator.
  - So do: an `orderBy` on an encrypted field or a blind-index column, and a direct reference to a
    blind-index column.
  - Nothing is ever silently matched against ciphertext.
- **What it does not cover** (README "What is not encrypted"):
  - `query()`;
  - the typed Drizzle query seam;
  - a Prisma or Drizzle client used directly;
  - the outbox, inbox, idempotency and agent-run stores, unless an application lists their entities.
- **Why at this seam:** below the repository and above every adapter, so `BaseRepository`,
  conditional and versioned writes, tenant repositories and units of work all pass through it
  unchanged. A version column listed as encrypted is refused at the first write or query that
  compares it. A `tenantColumn` listed among the encrypted fields is refused at `register`. Neither
  is ever silently mismatched.
- **Test home:**
  - `database-plugin/test/unit/field-encryption.test.ts` (format, additional-data binding, tamper,
    unknown key, rotation, `plaintextReads`);
  - `test/unit/encrypting-data-source.test.ts`, which iterates a table of query shapes and expected
    outcomes (rewrite or refuse) over every method. The table includes declared key fields, an
    `EntityKey` record naming an encrypted field, the default `normalize` for each value kind, and a
    keyring without a blind-index key;
  - `test/integration/field-encryption.test.ts` through `DatabasePlugin` on the memory adapter. It
    writes, then reads back, and shows the stored row (read through a second, unencrypted
    `DatabaseService` on the same `MemoryAdapter`) holds `sfe1:` values. It also covers a unit of
    work, a versioned write, a tenant repository, and a rotation from `v1` to `v2`;
    - tenant binding in the unit table: a value copied into another tenant's row fails to decrypt;
      equal values in two tenants index differently; a blind-index lookup without a tenant equality
      is refused; `update(id, data)` pre-reads the tenant. The integration test runs the same
      through `DatabaseTenantDataStore`;
  - `test/integration/field-encryption-postgres.test.ts` on the Drizzle arm with `pg`, guarded by
    `OUTBOX_POSTGRES_URL`. That is the variable CI already sets on its Postgres service
    (`.github/workflows/ci.yml:143`, port 5433), and the one
    `test/integration/outbox-store-real.test.ts:28` guards on. So it runs in CI, kept out of
    `ALLOW_SKIP` like the MySQL cells. It uses a run-unique table name, and shows that the row in
    Postgres holds ciphertext and that equality on a blind-indexed field finds it.

## 4. Exported surface — every symbol names its consumer

**Breaking for implementors:** none. New members are optional or additive.

- `DatabaseService`'s constructor is unchanged; the plugin applies encryption through an internal
  setter.
- `publicFiles` widens from `boolean`.
- `Cross-Origin-Opener-Policy: same-origin-allow-popups` is a new default header: a behaviour change
  listed under CHANGELOG "Changed", with `crossOriginOpenerPolicy: false` as the way out.

| Exported symbol                                                                                    | Kind            | Consumer / real code path that READS it                                                                                          |
| -------------------------------------------------------------------------------------------------- | --------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `sendStaticFile`, `SendStaticFileOptions` (common)                                                 | fn, type        | `static-plugin` `createStaticHandler`; `react-router-plugin` both file handlers                                                  |
| `markPerVisitorResponse`, `PRIVATE_NO_STORE`, `CspNonceSlot` (common)                              | fn, const, type | `cspNonceOf` and `securityHeadersMiddleware`; `session-plugin` `PRIVATE_DIRECTIVE` re-exports the constant                       |
| `CSP_NONCE_STATE_KEY` (common)                                                                     | const           | Written by `securityHeadersMiddleware`; read by `cspNonceOf`                                                                     |
| `cspNonceOf` (common)                                                                              | fn              | `react-router-plugin` `applyDefaultLoadContext`; `openapi-plugin` UI route; `graphql-plugin` GraphiQL; generated view controller |
| `IFieldKeyring`, `FieldKeyMaterial`, `createFieldKeyring`, `assertFieldKeyIds` (common)            | iface, type, fn | `database-plugin` encryption; `secrets-plugin` `fieldKeys` (`assertFieldKeyIds` at construction); applications passing `keyring` |
| `CAPABILITIES.FIELD_KEYRING` (common)                                                              | token           | Provided by `secrets-plugin`; depended on and resolved by `database-plugin`                                                      |
| `ContentSecurityPolicyOptions` new fields, `SecurityHeadersOptions` COOP/COEP/CORP (http-security) | type            | `buildHeaders` and the CSP builder                                                                                               |
| `cspNonceContext` (react-router)                                                                   | const           | Generated `entry.server.tsx`                                                                                                     |
| `ReactRouterPublicFilesOptions` (react-router)                                                     | type            | `ReactRouterPlugin` public-file wiring                                                                                           |
| `DatabaseEncryptionOptions`, `EncryptedEntityOptions`, `EncryptedFieldOptions` (database)          | type            | `DatabasePlugin` register → `DatabaseService`                                                                                    |
| `FieldEncryptionConfigError`, `EncryptedFieldQueryError`, `FieldDecryptionError` (database)        | class           | Thrown by the plugin and the encrypting data source; applications `instanceof`-match them                                        |
| `SecretsFieldKeysOptions` (secrets)                                                                | type            | `SecretsPlugin` register                                                                                                         |
| `swaggerUiHtml` / `graphiqlHtml` `nonce` option                                                    | field           | The plugins' page routes                                                                                                         |

### 4.1 Options — every option names its consumer

| Option                                                                | Consumer                              | Behavior (per implementation)                                    |
| --------------------------------------------------------------------- | ------------------------------------- | ---------------------------------------------------------------- |
| `publicFiles.cacheControl`                                            | `createPublicFileHandler`             | Passed to `sendStaticFile`; string or per-path function          |
| CSP `workerSrc`/`manifestSrc`/`frameAncestors`/`baseUri`/`formAction` | CSP builder                           | Emitted as the directive with the given value                    |
| CSP `upgradeInsecureRequests`                                         | CSP builder                           | Emits the value-less directive when `true`                       |
| CSP `nonce`, `styleNonce`                                             | Middleware per request                | §3.3                                                             |
| CSP `reportOnly`                                                      | Middleware                            | Selects the header name                                          |
| `crossOriginOpenerPolicy`/`EmbedderPolicy`/`ResourcePolicy`           | `buildHeaders`                        | §3.6                                                             |
| `encryption.entities`                                                 | `encryptingDataSource`                | §3.9                                                             |
| `encryption.keyring`                                                  | `DatabasePlugin` register             | Used directly; when absent the capability is depended on         |
| `encryption.plaintextReads`                                           | Decrypt path                          | `'allow'` returns unprefixed values as they are                  |
| `entities[e].tenantColumn`                                            | Additional data and blind-index input | Tenant binding, §3.9                                             |
| `entities[e].keyFields`                                               | First wrap of the entity              | Key refusal where the data source reports no `KEY_COLUMNS`, §3.9 |
| `blindIndex.column`, `blindIndex.normalize`                           | Write and query rewrite               | §3.9                                                             |
| `fieldKeys.current`/`keys`/`blindIndex`                               | `SecretsPlugin` keyring               | §3.8                                                             |

## 5. Implementation files

| File                                                                                                                                                                                     | Purpose                                                                          |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `packages/common/src/index.ts`                                                                                                                                                           | barrel exports for the new common symbols                                        |
| `packages/common/src/static/{cache-control,conditional,range,precompressed}.ts`                                                                                                          | Moved from `static-plugin` unchanged                                             |
| `packages/common/src/static/serve-file.ts`                                                                                                                                               | `sendStaticFile`                                                                 |
| `packages/common/src/csp-nonce.ts`, `src/state-keys.ts`                                                                                                                                  | `cspNonceOf`, `CSP_NONCE_STATE_KEY`                                              |
| `packages/common/src/services/per-visitor-response.ts`; `packages/session-plugin/src/services/cache-marking.ts`                                                                          | `markPerVisitorResponse`, `PRIVATE_NO_STORE`; the session constant re-exports it |
| `packages/common/src/services/field-keys.ts`, `src/tokens.ts`, `src/capability-services.ts`                                                                                              | Keyring port, factory, token and map entry                                       |
| `packages/static-plugin/src/handler/static-handler.ts` (and `src/http/` deleted)                                                                                                         | Calls `sendStaticFile`                                                           |
| `packages/react-router-plugin/src/assets/static-assets.ts`, `src/plugin/react-router-plugin.ts`, `src/interfaces/index.ts`, `src/handler/{context-keys,load-context}.ts`, `src/index.ts` | §3.2, §3.5                                                                       |
| `packages/http-security-plugin/src/middleware/security-headers-middleware.ts`, `src/index.ts`                                                                                            | §3.3, §3.6                                                                       |
| `packages/openapi-plugin/src/ui/swagger-ui.ts`, `src/plugin/openapi-plugin.ts`                                                                                                           | Nonce on the page                                                                |
| `packages/graphql-plugin/src/ui/graphiql.ts`, `src/http/graphql-handler.ts`                                                                                                              | Nonce on the page                                                                |
| `packages/cli/src/templates/full-stack-app-files.ts`, `templates/full-stack.ts`, `commands/add-view.ts`                                                                                  | Generated nonce plumbing and CSP                                                 |
| `packages/database-plugin/src/encryption/field-encryption.ts`                                                                                                                            | Encrypt, decrypt, blind index, config validation                                 |
| `packages/database-plugin/src/encryption/encrypting-data-source.ts`                                                                                                                      | The `IDataSource` layer                                                          |
| `packages/database-plugin/src/encryption/errors.ts`                                                                                                                                      | The three error classes                                                          |
| `packages/database-plugin/src/encryption/key-columns.ts`; the data sources in `src/adapters/{memory,prisma,drizzle,mongo,cosmos,dynamo,bigtable}/`                                       | Internal `KEY_COLUMNS` symbol, and each built-in data source reporting its key   |
| `packages/database-plugin/src/services/database-service.ts`, `src/plugin/database-plugin.ts`, `src/interfaces/index.ts`, `src/index.ts`                                                  | Wiring and options                                                               |
| `packages/secrets-plugin/src/services/field-keyring.ts`, `src/plugin/secrets-plugin.ts`, `src/interfaces/index.ts`, `src/index.ts`                                                       | §3.8                                                                             |
| `apps/full-stack/app/{entry.server.tsx,root.tsx,lib/nonce.ts}`, `apps/full-stack/setu.config.ts`                                                                                         | The example on the template's nonce wiring and CSP                               |
| `PUBLIC_API.md`                                                                                                                                                                          | Every new and widened export in §4                                               |
| `CHANGELOG.md`                                                                                                                                                                           | Added entries; the COOP default under "Changed"                                  |
| READMEs and `AGENT_CARD.md` of `common`, `static-plugin`, `react-router-plugin`, `http-security-plugin`, `openapi-plugin`, `graphql-plugin`, `cli`, `database-plugin`, `secrets-plugin`  | New options, recipes, limits named in §3 and §8                                  |
| `AI_GUIDELINES.md` §2.1                                                                                                                                                                  | The C1 sentence                                                                  |
| `docs/mvc.md`                                                                                                                                                                            | C2: the view CSP text matches the shipped nonce                                  |

## 6. Test plan (every `src/` file mapped; per-file 90% bar)

| Test file                                                                                                                                                                        | src covered                                                | Key assertions                                                                                                                                                                                                                                          |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `common/test/unit/static/{cache-control,conditional,range,precompressed}.test.ts`                                                                                                | the moved helpers                                          | The moved `static-plugin` tests, unchanged except import paths                                                                                                                                                                                          |
| `common/test/unit/static/serve-file.test.ts`                                                                                                                                     | `serve-file.ts`                                            | 200/206/304/416, sidecar choice, `HEAD` opens no stream, streaming above `maxBufferBytes`, header sets                                                                                                                                                  |
| `static-plugin/test/unit/*.test.ts` (existing)                                                                                                                                   | `static-handler.ts`                                        | Handler tests unchanged; the helper tests and two `review-regressions` assertions move to `common`                                                                                                                                                      |
| `common/test/unit/csp-nonce.test.ts`                                                                                                                                             | `csp-nonce.ts`                                             | §3.4                                                                                                                                                                                                                                                    |
| `common/test/unit/field-keys.test.ts`                                                                                                                                            | `field-keys.ts`                                            | Deterministic derivation, each refusal, memoization, unknown id → `undefined`                                                                                                                                                                           |
| `react-router-plugin/test/unit/static-assets.test.ts`, `test/integration/public-files-caching.test.ts`, `test/unit/load-context.test.ts`                                         | §3.2, §3.5 files                                           | §3.2, §3.5                                                                                                                                                                                                                                              |
| `http-security-plugin/test/unit/security-headers-csp.test.ts`                                                                                                                    | `security-headers-middleware.ts`                           | §3.3, §3.6, both entry points                                                                                                                                                                                                                           |
| `cache-plugin/test/integration/csp-nonce-cache.test.ts`                                                                                                                          | (cross-package proof)                                      | §3.4                                                                                                                                                                                                                                                    |
| `openapi-plugin/test/unit/swagger-ui.test.ts`, `graphql-plugin/test/unit/graphiql.test.ts`                                                                                       | the two UI files and their routes                          | Every `<script>`/`<style>`/stylesheet `<link>` carries the nonce (local and `cdn` arms); none without CSP                                                                                                                                               |
| `cli/test/unit/full-stack-template.test.ts`, `add-view.test.ts`; `cli/test/e2e/scaffold-runs-e2e.test.ts`                                                                        | the three CLI files                                        | Generated text; a booted project's page carries the header's nonce                                                                                                                                                                                      |
| `full-stack-starter/test/integration/csp.test.ts`                                                                                                                                | (composition proof)                                        | CSP with nonce reaches a page through the starter                                                                                                                                                                                                       |
| `database-plugin/test/unit/{field-encryption,encrypting-data-source}.test.ts`; `test/integration/field-encryption.test.ts`; `test/integration/field-encryption-postgres.test.ts` | the three `encryption/` files, service and plugin changes  | §3.9                                                                                                                                                                                                                                                    |
| `database-plugin/test/unit/key-columns-conformance.test.ts`                                                                                                                      | `key-columns.ts` and the seven data sources' `KEY_COLUMNS` | One table: each built-in arm's data source reports its configured key                                                                                                                                                                                   |
| `secrets-plugin/test/unit/field-keys.test.ts`; `test/integration/field-keys-database.test.ts`                                                                                    | `field-keyring.ts`, plugin change                          | §3.8                                                                                                                                                                                                                                                    |
| `apps/full-stack/browser/full-stack.browser.test.ts`, `apps/full-stack/browser/csp-wasm.browser.test.ts`                                                                         | (real-Chromium proof, `pnpm run check:browser`)            | Example and fresh scaffold: enforced nonce CSP with no console violation through SSR and hydration, a public `.wasm` with ETag, 304 and 206; the README recipe instantiates WebAssembly and starts a worker, and the template policy alone refuses both |

## 7. Verification gates

```bash
git branch --show-current   # MUST be feat/146-assets-csp-field-encryption
pnpm run check:plan
pnpm run fmt:check
pnpm run lint
pnpm run check
pnpm run test:tooling
pnpm test
pnpm test:coverage          # ANSI-stripped per-file table; ≥90% branch/function/line every src file
pnpm run test:deno-lane
pnpm run release:publish --dry-run
pnpm run release:verify 0.14.0
```

- **Real paths:**
  - a scaffolded full-stack project built and started in production mode, opened in the built-in
    browser: no CSP violation in the console, the theme script runs, hydration works, and a `.wasm`
    public file answers 304 on reload. With the README recipe applied (`'wasm-unsafe-eval'`,
    `workerSrc`), a page that instantiates a WebAssembly module from that file and starts a worker
    runs with no CSP violation;
  - the guarded Postgres encryption suite with `OUTBOX_POSTGRES_URL` set.
- **Security audit:** parts B and C cross trust boundaries (response headers that govern script
  execution; personal data and key material). The committed tree is security-audited per
  `.roo/skills/security-audit/SKILL.md` by a freshly spawned Claude agent that did not implement the
  milestone, after verification and code review. Its audit record goes in the PR.

## 8. Risks & mitigations

- **Moving the serving core changes `static-plugin` behaviour unnoticed** → its handler tests stay
  as they are, and the moved helper tests and `review-regressions` assertions keep their assertions.
- **A strict CSP breaks the generated app in development** → report-only only under the Vite
  development server (§3.5; changed from a `NODE_ENV` test after the audit's F1); the browser check
  runs the production build.
- **React warns about the nonce during hydration** → `suppressHydrationWarning` on the theme script.
  The browser check reads the console in development too.
- **A nonce-bearing page is cached by a CDN outside the app** → the in-app caches are covered
  (§3.4). The README states that a page reading the nonce must not be sent with a shared
  `Cache-Control`.
- **Ciphertext swapped between rows of the same field and tenant** → the additional data binds
  entity, field and tenant, not the row, because an auto-generated id is unknown at create. The
  README names this limit; row binding is a follow-up.
- **A blind index leaks equality** (two rows with the same document number share a column value) →
  that is the purpose of the index. It is opt-in per field, and the README says so.
- **The blind-index secret has no rotation path** → every blind-index column is an HMAC under one
  key, so changing it makes every equality lookup miss until each row is rewritten. The README says
  so: choose it once and back it up. A versioned blind index is a follow-up.
- **Key loss** → the README's rotation and backup section; keys live in the secrets provider, never
  in the database.

## 9. Out of scope

- Writing `.br`/`.gz` sidecars in the generated build — a follow-up CLI change; the serving side
  lands here.
- KMS envelope encryption and a wrapped-data-key provider port.
- A bulk re-encryption command after rotation.
- Row-bound additional data for encrypted fields.
- Data-retention purging (application-owned).
- Scheduler time zones (M145).

## 10. Design security review

**Provenance.** This section was missing when the first committed-tree audit ran (finding F0,
blocking); it was written after that audit, before the second round. The obligations below are the
ones round 1 derived from §3 and §8, plus those its findings added, so round 2 audits against a
stated design rather than one inferred from the code.

### 10.1 Reviewed flows

1. **A — static files.** A request path is decoded, checked lexically, resolved against a served
   root (React Router's client-build root and assets directory, `static-plugin`'s `root`), and the
   file it names — or an index, a fallback, or a `.br`/`.gz` sidecar the request never named — is
   read and sent by `sendStaticFile` with validators, ranges and streaming.
2. **B — CSP nonce.** The security-headers middleware draws 16 random bytes per request, sends them
   in `script-src` (and `style-src` with `styleNonce`), and publishes them; consumers write the
   nonce into HTML. A response that read the nonce must not be stored by any cache.
3. **C — field encryption.** Application data (often request-derived) is written through a
   repository; named fields are encrypted under keys derived from secrets, bound to entity, field,
   key id and tenant; equality on a blind-indexed field becomes an HMAC lookup; reads decrypt.

### 10.2 Assets and attackers

| Asset                         | Attacker                                                               | Capability                                      |
| ----------------------------- | ---------------------------------------------------------------------- | ----------------------------------------------- |
| Files outside a served root   | Any client                                                             | Chooses the path, `Accept-Encoding`, `Range`    |
| Script execution on a page    | Anyone who can inject markup                                           | Inserts a `<script>` without the nonce          |
| A nonce's secrecy             | Any later visitor                                                      | Receives a cached copy of someone else's page   |
| Personal data at rest         | A database reader (backup, replica, operator, SQL injection elsewhere) | Reads rows                                      |
| Integrity of decrypted values | A database writer                                                      | Copies or alters ciphertext and tenant columns  |
| Tenant isolation              | A tenant, or a database writer                                         | Supplies tenant ids, moves values between rows  |
| Key material                  | Anyone reading logs or errors                                          | Reads messages                                  |
| Correct refusals              | A caller shaping `where`/`filter`                                      | Sends operators, `__proto__` keys, nested paths |

Out of the attacker model: a writer of the served filesystem racing the containment check (O7), and
the application's own configuration (option strings are trusted, but must fail at construction,
never per request).

### 10.3 Obligations on the implementation audit

- **OA1–OA3:** no file whose real path leaves its root is served — the requested file, a sidecar, an
  index or a fallback, on both plugins; validators, 304, single range, 416, `Vary`, streaming above
  the bound, and no body or stream for `HEAD`; `maxBufferBytes` refused unless finite and
  non-negative.
- **OB1–OB5:** a distinct 16-byte nonce per request equal to `cspNonceOf`; construction-time
  `RangeError` for a nonce without `scriptSrc`, `styleNonce` without `nonce`/`styleSrc`, and any
  header value holding CR, LF or NUL; a response that read the nonce ends `private, no-store` and is
  never stored, one that did not stays cacheable; every consumer tag carries the escaped nonce; the
  generated policy is enforced on every run except the Vite development server.
- **OC1–OC8:** no plaintext at rest for a named field; additional data binds entity, field, key id
  and tenant, with no two distinct bindings encoding to the same bytes (ill-formed text refused);
  decryption refusals never include a value and plaintext is refused by default; only equality on a
  blind-indexed field is answered and every other shape is refused by name, with only known
  operators echoed and caller keys kept as own keys; encrypted key columns and unreported keys
  refused; non-extractable HKDF keys with a 32-byte floor; a failed key read is retried; a missing
  keyring or blind-index key fails closed; a write that would move an encrypted row to another
  tenant is refused before it commits.
- Canaries: plant key secrets and plaintext values; prove their absence from logs, errors and stored
  rows.

### 10.4 Round-1 findings and resolutions

| #   | Resolution                                                                                                                                                                                                                                                                                                                                                                                                                           |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| F0  | This section.                                                                                                                                                                                                                                                                                                                                                                                                                        |
| F1  | `reportOnly` is true only when `dev.ts` passes `mode: 'development'`; enforced on Workers and every other run.                                                                                                                                                                                                                                                                                                                       |
| F2  | `static-plugin` runs `contains` on the index and fallback before serving them.                                                                                                                                                                                                                                                                                                                                                       |
| F3  | Accepted; decided by the maintainer on 2026-12-03. The keyring reads only through the plugin's own `SecretsService`, whose remote arms are bounded by `requestTimeoutMs` (default 5000 ms); a rejection is retried; `0` is documented.                                                                                                                                                                                               |
| F4  | Tenant ids, entity, field and column names must be well-formed text; a stored ill-formed tenant reads as `FieldDecryptionError` `malformed`.                                                                                                                                                                                                                                                                                         |
| F5  | Refusals name only known operators.                                                                                                                                                                                                                                                                                                                                                                                                  |
| F6  | Rewritten and written records set own properties; `__proto__` is refused as an encrypted field or blind-index column name.                                                                                                                                                                                                                                                                                                           |
| F7  | `maxBufferBytes` refused unless finite and non-negative, in `static-plugin` and `sendStaticFile`.                                                                                                                                                                                                                                                                                                                                    |
| F8  | Every built header value is checked for CR, LF and NUL at construction.                                                                                                                                                                                                                                                                                                                                                              |
| F9  | Fixed in M146; decided by the maintainer on 2026-12-03. `graphiql.ts` pins `graphiql@4.1.2` and `react`/`react-dom@18.3.1` with SHA-384 `integrity` hashes computed from the files unpkg serves, which match the npm tarballs. This also fixes the page itself: on `develop` it asked for the latest `graphiql`, now 6.0.1, which has no UMD build, so it failed with `GraphiQL is not defined`. 4.1.2 is the last release with one. |
| F10 | A write whose data changes the tenant column of an encrypted row is refused before it commits.                                                                                                                                                                                                                                                                                                                                       |

### 10.5 Round-2 findings and resolutions

| #    | Resolution                                                                                                                      |
| ---- | ------------------------------------------------------------------------------------------------------------------------------- |
| R2-1 | A header option value holding a character above U+00FF is refused at construction (`RangeError`).                               |
| R2-2 | A blind-index value that is not well-formed text is refused (`FieldEncryptionConfigError`).                                     |
| R2-3 | The refusal message and README say a tenant move is refused and name delete-then-create; the README's refusal list includes it. |

### 10.6 Round-3 findings and resolutions

| #    | Resolution                                                                                                                                                                                                                                                                                                                |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R3-1 | A header option value holding any C0 control other than TAB, or DEL, is refused at construction (`RangeError`); a test checks every code point up to U+0100 against `node:http`'s `validateHeaderValue`.                                                                                                                  |
| R3-2 | The GraphiQL README and JSDoc no longer tell a policy without `'strict-dynamic'` to add `https://unpkg.com` to `scriptSrc`: the nonce alone admits the scripts, and that origin would admit any unpkg package on every page. They now name `styleNonce` or the unpkg style origin, and `data:` in `fontSrc` and `imgSrc`. |
