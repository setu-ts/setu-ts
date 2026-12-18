# Swagger UI supplies the idempotency key (!35) (`@setu-ts/openapi-plugin`)

> **Status:** Complete (MR pending); D1–D7 and D10 shipped, D4, D8 and D9 withdrawn. Branch: this
> change's feature branch. `main` and `develop` are protected — all work (implementation + fixes)
> stays on this one branch until it merges via a single merge request into `develop`. No ROADMAP
> entry, by the maintainer's direction (2026-12-16); the CLAUDE.md status line is the only tracking
> edit.

## 0. Objective & scope

On the framework's own Swagger UI page (`OpenApiPlugin`'s `/docs`), Execute works with the box left
empty for an operation whose required header parameter carries `x-setu-idempotency-key: true`. The
page writes a fresh key into that box for that one request, sends it, and empties the box again, so
the next Execute sends another fresh key. A key the person types is sent unchanged every time, so
typing the same key twice shows a replay (`Idempotent-Replayed: true`). The API stays strict: a
request with no key still gets the middleware's `400`. Every Setu app gets this with no code of its
own.

Found on Mohor's developer page (published 0.13.0). The person trying an operation had to run
`uuidgen` and paste the result before every Execute. Swagger UI blocks Execute while a required box
is empty, and OpenAPI can hold only a fixed `example`, which would make every later Execute a
replay.

- **In scope:**
  - A Swagger UI plugin embedded in the served page (`src/ui/swagger-idempotency-key.ts`) that fills
    and clears the marked header around Execute (§3.1, §3.5, §3.7).
  - The page emits it on every Swagger page the plugin serves (§3.3), beside the unchanged CSRF
    `requestInterceptor` (§3.2).
  - The generator marks a route's own declared header with the extension when an `idempotent()`
    brand on that route reads that header (§3.4).
  - README, PUBLIC_API.md and CHANGELOG, plus an upgrade step for the §3.4 document change.
  - A real-Chromium test on the pinned Swagger UI and the `^5` floor (5.0.0).
- **NOT this milestone:**
  - V13-63 stays its own row (§3.6). It covers deriving `apiKey.header` as a per-operation header
    parameter, and Swagger UI dropping a hand-declared `Authorization` parameter.
  - A route that checks the key in its own handler with no `idempotent()` brand, such as Mohor's
    `createEnvelope`. The page cannot tell that the header is a key, so this is documented, not
    derived (§3.4).
  - Other documentation tools (Scalar, Redoc, Postman import). The extension is public, so they can
    read it, but nothing here targets them.

## 1. Contracts verified from SOURCE (not names)

| Reference                                        | Source (file:line)                                                                                                                           | Verified surface / fact                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Derived key header                               | `packages/openapi-plugin/src/generators/openapi-generator.ts:1706`, `:1725-1754`                                                             | `#deriveIdempotencyKeyHeaders` adds `{ name, in: 'header', required: brand.required !== false, description, schema: { type: 'string', minLength: 1, maxLength: 255, pattern: '^[!#-~]+$' }, 'x-setu-idempotency-key': true }` for each `idempotent()` brand with a `keyHeader`, on a non-GET/HEAD/OPTIONS route. A header the route already declares (case-insensitive) is skipped (`taken`), so a declared header carries NO extension today.                                                                                                                       |
| Declared header parameters                       | `openapi-generator.ts:1680-1704`                                                                                                             | `schema.headers` properties become `{ name, in: 'header', required, schema }`; `Authorization`, `Accept` and `Content-Type` are dropped with a warning (`RESERVED_HEADER_NAMES`).                                                                                                                                                                                                                                                                                                                                                                                    |
| `OpenApiParameter['x-setu-idempotency-key']`     | `openapi-generator.ts:328-335`                                                                                                               | An optional boolean on the exported parameter type, `@since 0.14.0`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| SDK reader of the extension                      | `packages/sdk/src/codegen/openapi-codegen.ts:611-631`; PUBLIC_API.md:18675-18680                                                             | The generated client supplies the key ONLY for a marked header that is `required: true`. A marked optional header stays an ordinary optional `opts` field. Two required marked headers on one operation throw `OpenApiCodegenError`.                                                                                                                                                                                                                                                                                                                                 |
| Swagger page builder                             | `packages/openapi-plugin/src/ui/swagger-ui.ts:150-191`, `:265-316`, `:360-366`                                                               | One inline config script calls `SwaggerUIBundle({ … layout: "StandaloneLayout",__INTERCEPTOR__ })`. `__INTERCEPTOR__` is `''` or `requestInterceptor: (<createCsrfRequestInterceptor source>)(<url>, window),`. The page is split at `__NONCE__`, and every `<script>` carries the request nonce. No `plugins:` key is emitted today.                                                                                                                                                                                                                                |
| CSRF interceptor                                 | `packages/openapi-plugin/src/ui/swagger-interceptor.ts:40-91`                                                                                | Embedded through `Function.prototype.toString()` and self-contained. It adds the CSRF header to same-origin unsafe requests only, and reads and writes `request.headers` only.                                                                                                                                                                                                                                                                                                                                                                                       |
| The page's caller                                | `packages/openapi-plugin/src/plugin/openapi-plugin.ts:362-369`                                                                               | `swaggerUiPageParts({ specUrl, title, assets, endpoint, csrfTokenUrl: csrfTokenRoute, ...specOptions })` is built once at register. `csrfTokenUrl` is always passed when the UI is on.                                                                                                                                                                                                                                                                                                                                                                               |
| `SwaggerUiOptions`, `SwaggerOptions`             | `swagger-ui.ts:15-31`, `:101-143`                                                                                                            | `urls`, `primaryName`, `persistAuthorization`, `nonce` and `csrfTokenUrl` exist (0.14.0). §3.3 adds no option to them.                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Swagger UI: validation before execute            | `swagger-ui-dist@5.33.3` source map, `src/core/components/execute.jsx` (`onClick`, `handleValidateParameters`)                               | Execute calls `specActions.validateParams([path, method])` and then `specSelectors.validateBeforeExecute`, and calls `specActions.execute(...)` only when that passes. Probed: with the box empty and no plugin, no request leaves the page.                                                                                                                                                                                                                                                                                                                         |
| Swagger UI: where the interceptor runs           | same map, `src/core/plugins/spec/actions.js`, `executeRequest`                                                                               | `requestInterceptor` runs inside `executeRequest`, after validation, so an interceptor alone cannot rescue an empty required box.                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Swagger UI: `execute` reads values synchronously | same file, `export const execute`                                                                                                            | `execute` reads `specSelectors.parameterValues([path, method])` and hands them to `executeRequest` in the same synchronous call, so a value changed after `ori(args)` returns does not reach that request.                                                                                                                                                                                                                                                                                                                                                           |
| Swagger UI: plugin hooks                         | same file, `changeParamByIdentity(pathMethod, param, value)`; `wrap-actions.js` (core wraps `validateParams` itself); plugin API docs (§3.1) | `statePlugins.spec.wrapActions.{validateParams, execute}` and `specSelectors.{specJsonWithResolvedSubtrees, parameterWithMetaByIdentity}` exist in both 5.33.3 and 5.0.0 (found in both bundles, and exercised by the probe on both).                                                                                                                                                                                                                                                                                                                                |
| Swagger UI: parameter identity                   | probe (§8 risk 1)                                                                                                                            | The parameter maps from `operationWithMeta` carry `value`, so their identity hash differs from the stored one, and `changeParamByIdentity` with one of them writes a different slot (probe: the clear did nothing). The raw parameter from `specJsonWithResolvedSubtrees().getIn(['paths', path, method, 'parameters'])` writes the right slot.                                                                                                                                                                                                                      |
| `swagger-ui-dist` versions                       | `packages/openapi-plugin/package.json` (peer `^5`; devDeps `^5` and `swagger-ui-dist-floor` = 5.0.0); `swagger-ui.ts:276` (CDN 5.33.3)       | Self-hosted pages load whatever `^5` the app installed; CDN and `baseUrl` pages load 5.33.3. The existing browser suite already runs both 5.33.3 and 5.0.0 (`test/e2e/swagger-try-it-out.browser.test.ts:103-116`).                                                                                                                                                                                                                                                                                                                                                  |
| Existing browser suite                           | `test/e2e/swagger-try-it-out.browser.test.ts:23-31`, `:246`                                                                                  | Launches Playwright Chromium and skips with a named reason when it cannot. It serves a kernel app over `node:http` and runs `describe.each(VERSIONS)`, under `pnpm test` as an e2e (isolated) suite. `pnpm run check:browser` is the full-stack example's harness (`package.json:13`), not this package's.                                                                                                                                                                                                                                                           |
| `idempotent()` principal default                 | `packages/idempotency-plugin/README.md:77-93`                                                                                                | Check order: safe method → missing key (`400`, unless `required: false`) → principal. `principal: 'required'` is the default and answers `401` with no principal; `principal: 'optional'` gives every anonymous caller one shared scope.                                                                                                                                                                                                                                                                                                                             |
| `@setu-ts/idempotency-plugin` for the e2e app    | `packages/openapi-plugin/package.json` devDependencies                                                                                       | Already a `workspace:^` devDependency, so no new dependency is needed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Mohor's create route                             | `~/Projects/setu-esign-demo/mohor/src/modules/integration/integration.controller.ts:165-209`                                                 | Declares `headers: IdempotencyKeyHeader` and checks the key in its handler against its own store. It carries NO `idempotent()` brand (its `send` route does, `:253`), so §3.4's generator change does not reach it. Mohor already rewrites its v1 document (`openapi.ts:117`) and can add the extension there, but it serves its own Swagger page (`docs-page.ts`), written because 0.13.0's `swaggerUiHtml` had no multi-document options. Its page gets the plugin only once it moves to `swaggerUiHtml` with `urls` and `persistAuthorization` (both on develop). |
| `crypto.randomUUID` in the browser               | MDN, <https://developer.mozilla.org/en-US/docs/Web/API/Crypto/randomUUID> (not verified this session)                                        | Available in secure contexts only (HTTPS, `localhost`); `crypto.getRandomValues` is available in every context. A `/docs` page opened at `http://<lan-ip>:3000` is not a secure context. The §3.7 unit test pins the behaviour regardless.                                                                                                                                                                                                                                                                                                                           |
| M150 overlap                                     | `git diff origin/develop...feat/m150-http-protocols-observability -- packages/openapi-plugin`                                                | M150 changes `src/plugin/openapi-plugin.ts` (including the `swaggerUiPageParts` call), `src/generators/documents.ts`, `src/services/openapi-service.ts` and `src/errors.ts`. This change touches none of those `src` files (§5); the two share only docs (README, PUBLIC_API.md, CHANGELOG). No other open branch touches `openapi-plugin` or `idempotency-plugin`.                                                                                                                                                                                                  |

## 2. Committed-doc conflicts — resolved here, shipped as named doc deliverables

| #   | Conflict                                                                                                                                                                                                                                                                                                                            | Resolution (picked side)                                                                                                                                        | Doc deliverable (same PR)                                                                                                                          |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| C1  | `packages/openapi-plugin/README.md:347-358` ("The idempotency key header") says Swagger UI "shows a field for the key, and a request sent from it is not refused for lacking one". That holds only after the person types a key: with the box empty, Execute is blocked. It also says a declared header "wins", which §3.4 refines. | The code after this change: an empty box gets a fresh key on each Execute, and a declared header named by a brand keeps its own schema and gains the extension. | Rewrite the README section, and correct the PUBLIC_API.md:12675-12681 paragraph to match (the "never when the route declares a header…" sentence). |
| C2  | PUBLIC_API.md:12453, "Try it out under form CSRF", describes the page's only Try-it-out aid; the page now has two.                                                                                                                                                                                                                  | Add a paragraph on the key beside it.                                                                                                                           | PUBLIC_API.md paragraph "Try it out with an idempotency key (0.14.0)".                                                                             |

## 3. Design decisions

Each decision below went to the maintainer with a comparison table, and the maintainer approved
D1–D7 as recommended on 2026-12-16; D8 (review finding) option A and D9 (review finding) option A on
2026-12-16, both then withdrawn with D4 by D10 (option A, 2026-12-16, §3.10).

### 3.1 How an empty required box gets a key (D1)

- **Decision:** The page carries a Swagger UI plugin that wraps two spec actions:
  - `validateParams`, which Execute calls first: for each header parameter of `[path, method]`
    marked `x-setu-idempotency-key: true` and `required: true` whose value is empty, it writes a
    fresh key with `changeParamByIdentity` and remembers that key, then calls the original.
  - `execute`: it calls the original, which reads the values synchronously. Then, for each marked
    parameter whose value is still the key the plugin wrote, it writes `''` back and forgets it.

  A value the person typed is never remembered, so it is never replaced or cleared. Parameters are
  read from `specJsonWithResolvedSubtrees()`: the path item's `parameters` and the operation's, with
  the operation's entry replacing a path-item entry of the same `name` and `in`. They are never read
  from `operationWithMeta` (§8 risk 1). Each wrapper forwards every argument it receives to the
  original (core already wraps `validateParams` to pass `isOAS3`) and returns the original's result.
  The plugin's own lookup and write run inside a `try`; if they throw, the original still runs with
  the values as they were, so Execute behaves as it does today. The `catch` carries a comment, as
  `swagger-interceptor.ts` does.

- **How it shows:** The box keeps its `required` mark and stays empty. Execute sends a fresh key,
  which appears in the Curl panel (probed: `-H 'Idempotency-Key: 19aa…'`), and the box is empty
  again afterwards. If validation fails for another reason, such as a missing body, the key stays in
  the box until the next Execute sends it, then clears.
- **Why:** The scratch probe in real Chromium on 5.33.3 and 5.0.0 proved it, and §6 turns it into a
  test. With the box empty, two Executes sent two different keys; with a typed key, both sent that
  key. It keeps `required` honest in the UI and changes neither the served document nor the
  generated client.
- **Test home:** `test/unit/swagger-idempotency-key.test.ts` covers fill, clear, a typed key kept,
  unmarked and optional parameters left alone, and path-level parameters.
  `test/e2e/swagger-try-it-out.browser.test.ts` covers the browser (§6).

### 3.2 Composition with the CSRF interceptor (D2)

- **Decision:** The interceptor is not touched. The key is in the request's parameters before
  `executeRequest` builds the request, so the interceptor sees a request that already has the key
  header and adds its CSRF header as before. The page config gains a `plugins: [ … ]` line next to
  the unchanged `requestInterceptor` line.
- **Why:** These are two independent mechanisms acting at two different points, so there is no chain
  whose order needs testing.
- **Test home:** The browser suite signs in under form CSRF and executes an `idempotent()` route
  with the box empty. It asserts `201` and that the request carried both headers
  (`page.waitForRequest`); this is the one test that drives both together.
  `test/unit/swagger-ui.test.ts` asserts that both lines are emitted and that the inline script
  still parses (the existing `emitted script parses` block).

### 3.3 On by default, no option (D3)

- **Decision:** Every Swagger page `OpenApiPlugin` serves, and every `swaggerUiHtml()` page, carries
  the plugin. No `SwaggerOptions` or `SwaggerUiOptions` field is added. An operation with no marked
  required header is unaffected: the wrappers find nothing and call through.
- **Why:** The goal is that every Setu app gets this with no code. An opt-out would be an option
  nobody has asked for (the dead-option rule), and the page only ever adds a key the server
  requires. It also keeps `src/plugin/openapi-plugin.ts`, which M150 is changing, out of the diff.
- **Test home:** `test/unit/swagger-ui.test.ts` checks the line is emitted for the string form, the
  options form and the `urls` form. The `byte-identical when urls is absent` test still compares the
  two forms to each other and also asserts that both carry the plugin line.

### 3.4 Routes that declare the key header themselves (D4 — withdrawn by D10, §3.10)

- **Decision:** This changes `#deriveIdempotencyKeyHeaders`. Suppose a route already declares a
  header parameter whose name (case-insensitive) is the `keyHeader` of an `idempotent()` brand on
  the same route. The declared parameter keeps its name, schema and `required`, and gains
  `'x-setu-idempotency-key': true`. Nothing else changes:
  - no parameter is added;
  - a declared header that no brand names gets nothing;
  - a route that checks a key in its own handler with no brand (Mohor's `createEnvelope`) is not
    marked. The README explains that the page and the generated client act on the extension, which
    such an app can add in its own document transform, and that only a page built with
    `swaggerUiHtml` (or the plugin's own `/docs`) carries the page plugin.
- **Why:** The brand is proof that the server enforces a key; the header's name alone is not. The
  extension then means the same thing, for the page and the SDK alike, however the header got into
  the document.
- **Developer impact:** Only apps with a route that has both a declared key header and a brand are
  affected. Their document gains one field, so their generated client starts supplying that key, and
  `setu client --check` reports the client stale until `setu client` is rerun. That needs an upgrade
  step (§4).
- **Test home:** the `derived idempotency key header` block of `test/unit/openapi-generator.test.ts`
  gets three cases:
  - a declared header plus a brand: the declared schema is kept and the extension is added;
  - a declared header without a brand: unchanged;
  - a declared header with a different name from the brand's: the brand's header is derived as
    today, and the declared one is unmarked.

### 3.5 Only required marked headers are filled (D5)

- **Decision:** The page fills a marked header only when it is `required: true`. A marked optional
  header (`idempotent({ required: false })`) is left to the person, and an empty box sends no key.
- **Why:** This matches the generated client exactly (`openapi-codegen.ts:620`), so the page and the
  client never disagree on when a key is supplied. A person can also still try an optional-key
  operation from the page without a key.
- **Test home:** `test/unit/swagger-idempotency-key.test.ts` (an optional marked header is left
  alone).

### 3.6 V13-63 stays separate (D6)

- **Decision:** V13-63 is not folded in. It is about deriving the auth plugin's `apiKey.header` as a
  per-operation parameter, and about Swagger UI dropping a declared `Authorization` parameter. That
  is a different package (`auth-plugin`) and a different mechanism (security schemes, not
  parameters), and its fix needs its own design. Its smoke row stays open; this plan names it only
  here.
- **Why:** The two share no code path, and folding it in would double the milestone and pull
  `auth-plugin` in.
- **Test home:** None, because nothing ships for it.

### 3.7 How the key is generated (D7)

- **Decision:** The key is a UUID v4 built from `crypto.getRandomValues`, read from the `window`
  passed into the embedded factory: 16 bytes with the version and variant bits set, written as
  lowercase hex in `8-4-4-4-12` form. `crypto.randomUUID()` is not used.
- **Why:** `randomUUID` exists only in secure contexts, so a `/docs` page opened over plain HTTP on
  a LAN address would throw. The 36-character result still matches the header schema `^[!#-~]+$`.
- **Test home:** `test/unit/swagger-idempotency-key.test.ts` uses a scope whose `crypto` has no
  `randomUUID`. The key must match
  `/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/`, and two keys must
  differ.

### 3.8 A declared header is marked only when its schema accepts the minted keys (D8 — withdrawn by D10)

Review of the merged branch found that §3.4 marks a declared header whatever its schema says. The
page mints a 36-character UUID v4 (§3.7); the generated client mints 32 lower-case hex characters
(`packages/sdk/src/http/idempotency-key.ts:115-122`). A declared `z.string().uuid()` header refuses
the client's key, so every regenerated call would answer `400`. Decision (option A): §3.4 marks a
declared header only when its parameter schema accepts both samples — `type` absent or `'string'`,
`minLength`/`maxLength` allowing 32 and 36, a `pattern` (compiled with the `u` flag; one that does
not compile counts as refusing) matching both, no `format`, no `enum` or `const`, and no `$ref`,
`anyOf`, `oneOf`, `allOf` or `not` it would have to resolve. Otherwise the declared parameter stays
unmarked, as on develop. Option B (document the rule) was rejected: it ships a marking that type-
checks clean and fails every call. Option C (UUID keys in the SDK) widens the milestone into
`packages/sdk`. Tests: a uuid-format header, a `maxLength: 16` header, a pattern refusing hex, an
invalid pattern and an `enum` each stay unmarked; a plain string and a `pattern: '^[!#-~]+$'` header
are marked. README and PUBLIC_API state the rule.

### 3.9 The header's own validator also judges the minted keys (D9 — withdrawn by D10)

Second review of the merged branch: §3.8 reads only the JSON form of the declared header, which
drops zod `refine()`/`superRefine()`/`check()`, `z.custom()` (emitted as `{}`), the output side of
`transform().pipe()`, and raw `if`/`then`/`else`. Such headers were marked and a route validating
its headers would answer `400` to every minted key. Decision (option A): when the route's
`schema.headers` exposes a per-property schema for the declared header (an object `shape` whose
entry carries `~standard.validate`), each minted sample is also run through that entry's
`~standard.validate`; the header is marked only when every call returns synchronously with no
`issues`. A returned promise, a thrown error or any issue refuses. A header with no per-property
validator keeps the §3.8 JSON check alone; that JSON check additionally refuses `if`, `then`,
`else`, `dependentSchemas`, `dependentRequired` and `$dynamicRef`. The samples become four: the
page's UUID v4 and the client's 32-hex key, each also in an all-`0` and an all-`f` form (variant and
version digits kept for the UUID), so a `pattern` such as `^[0-9]` that refuses real random keys
refuses here too (review L1). Option B (document the limit) and C (refuse `{}` only) were rejected.
Tests: `refine()` refusing hex, `custom()` refusing, `pipe()` to a refusing schema, an async
`refine()`, raw `if`/`then` and a `^[0-9]` pattern each stay unmarked; a `refine()` the samples pass
is marked. The CHANGELOG breaking entry and the upgrade step's **Who** line name the schema
condition (review L2).

### 3.10 A declared key header is never marked (D10, withdraws D4, D8 and D9)

The third review of the merged branch found that judging an application's header schema at document
time cannot be made complete or safe: an async `refine` that rejects crashes the document build
through an unhandled rejection inside the validator, other `validateHeaders` brands go unjudged, and
whole-object refines and transforms are invisible. Decision (option A): revert §3.4, §3.8 and §3.9.
`#deriveIdempotencyKeyHeaders` keeps develop's rule: a header the route declares itself (same name,
case-insensitive) wins, is documented as declared and carries no extension. The README and
PUBLIC_API state that rule and the two ways out (drop the declared header so `idempotent()` derives
it, or add `x-setu-idempotency-key: true` in the application's own document). No CHANGELOG breaking
entry and no upgrade step: the generator, its tests and the generated clients are unchanged from
develop. §2's C1 correction (Swagger UI does not supply the key on develop) still ships. The §5 and
§6 rows for `openapi-generator.ts` and its test no longer apply.

## 4. Exported surface — every symbol names its consumer

**Breaking for implementors:** none. After D10 (§3.10) the generated document is unchanged from
develop; only the Swagger UI page changes.

No symbol is added to or removed from `packages/openapi-plugin/src/index.ts`. Like
`swagger-interceptor.ts`, the new module is internal:

| Exported symbol                                                | Kind     | Consumer / real code path that READS it                                                                                                                                                    |
| -------------------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `createIdempotencyKeyPlugin` (module export, not barrel)       | function | `swagger-ui.ts` embeds it with `.toString()` in the page's `plugins:` line, and Swagger UI calls the plugin it returns. Its unit test imports it directly, as the interceptor's test does. |
| `IdempotencyKeyScope` (module export, not barrel)              | type     | The factory's parameter, and the unit test's fake scope.                                                                                                                                   |
| `OpenApiParameter['x-setu-idempotency-key']` (existing export) | field    | Unchanged after D10 (§3.10). Read by the page plugin (§3.1) and by `@setu-ts/sdk` codegen.                                                                                                 |

### 4.1 Options — every option names its consumer

| Option                                        | Consumer | Behavior (per implementation)                                                                                        |
| --------------------------------------------- | -------- | -------------------------------------------------------------------------------------------------------------------- |
| None added (checked: §3.3 decides no opt-out) | n/a      | `SwaggerOptions` and `SwaggerUiOptions` are unchanged. The plugin is always emitted and acts only on marked headers. |

## 5. Implementation files

| File                                      | Purpose                                                                                                                                                                                                       |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/index.ts`                            | Unchanged (no new export).                                                                                                                                                                                    |
| `src/ui/swagger-idempotency-key.ts` (new) | `createIdempotencyKeyPlugin(scope)`: self-contained (no imports and nothing read from outside its parameters, so `.toString()` embedding works), holding the two wrapped actions of §3.1 and the key of §3.7. |
| `src/ui/swagger-ui.ts`                    | Adds a `__PLUGINS__` slot, matched in `TEMPLATE_SLOTS`, that emits `plugins: [(<factory source>)(window)],` into the config. The JSDoc of `swaggerUiHtml` and `SwaggerUiOptions` mentions the key handling.   |
| `src/generators/openapi-generator.ts`     | §3.4 in `#deriveIdempotencyKeyHeaders` (the declared parameter gains the extension), with its JSDoc updated.                                                                                                  |
| `README.md` (package)                     | C1, plus a "Try it out with an idempotency key" subsection after "Try it out with sessions and form CSRF".                                                                                                    |
| `AGENT_CARD.md` (package)                 | Checked at implementation: today the card names neither the interceptor nor the extension, so a line is added only if its Swagger lines then read as incomplete.                                              |
| `PUBLIC_API.md`                           | C1 and C2.                                                                                                                                                                                                    |
| `CHANGELOG.md` `[Unreleased]`             | Added: the page fills the key (the Changed entry was withdrawn with D10).                                                                                                                                     |
| `docs/upgrading.md`                       | None after D10 (§3.10).                                                                                                                                                                                       |

## 6. Test plan (every `src/` file mapped; per-file 90% bar)

| Test file                                                | src covered                           | Key assertions (and the signature each call type-checks against)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| -------------------------------------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `test/unit/swagger-idempotency-key.test.ts` (new)        | `src/ui/swagger-idempotency-key.ts`   | Calls `createIdempotencyKeyPlugin(scope: IdempotencyKeyScope)` with a fake `system`: spec selectors, a recording `changeParamByIdentity`, and small Immutable-like maps. An empty required marked header is filled before the original `validateParams` runs, and `execute` clears it after the original returns. A typed value is neither replaced nor cleared, and nor is a value the person changed after the fill. Optional marked and unmarked headers are left alone. Path-item parameters are found, and an operation with no parameters calls through. The key format and uniqueness hold with no `randomUUID` (§3.7). The wrappers always call the original and return its result, including when a selector throws. Whether the embedded source still works is proven by the parse test in `swagger-ui.test.ts` and by the browser suite.                                                                                                                                                                                                                                                     |
| `test/unit/swagger-ui.test.ts`                           | `src/ui/swagger-ui.ts`                | The `plugins:` line is present for the string form, the options form, the `urls` form and with `csrfTokenUrl`. The inline script parses (existing helper). A title or URL containing `__PLUGINS__` stays literal (the one-pass fill). The nonce is still on every script.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `test/unit/openapi-generator.test.ts`                    | `src/generators/openapi-generator.ts` | The §3.4 cases, run through `generator.generate([route(...)])` as the existing block does.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `test/e2e/swagger-try-it-out.browser.test.ts` (extended) | the page and plugin in real Chromium  | For each of 5.33.3 and 5.0.0, the app has `IdempotencyPlugin({ store: { type: 'memory' } })` and a `POST /things` carrying `idempotent({ principal: 'optional' })` that creates a resource (the default `principal: 'required'` would answer an anonymous Execute `401`). Execute with the box empty: `201`, the request carried a 36-character key, and the box is empty afterwards. Execute again with it empty: `201` with a different key, a second resource (the handler's counter) and no `Idempotent-Replayed`. Type `typed-key-1` and Execute twice: the second response has `Idempotent-Replayed: true` and the same resource. Signed in under form CSRF (the harness's `/signin` sets a session value, not `ctx.request.user`, which is what the principal check reads at `http-middleware.ts:177`), on the same `principal: 'optional'` route, with the box empty: `201`, and the request carried both the key and the CSRF header (§3.2). Negative control: the same `POST` sent with `fetch` from the test (no page, no key) gets `400`. It uses the existing suite's Chromium skip guard. |

This test lives in the package's own e2e suite, which already holds the V13-60 Swagger browser
proof. `pnpm run check:browser` runs the full-stack example's harness, so it is not the right home.

## 7. Verification gates

```bash
git branch --show-current   # MUST be this change's feature branch, never main or develop
pnpm run check:plan        # this plan lints clean
pnpm run fmt:check
pnpm run lint
pnpm run check
pnpm run test:tooling
pnpm test openapi-plugin sdk
pnpm test:coverage openapi-plugin   # ANSI-stripped per-file table; ≥90% branch/function/line on the three src files
pnpm run check:docs
pnpm run release:publish --dry-run  # package src changed
```

`release:verify` runs only if a `package.json` changes, and none is planned to. No security audit is
planned as well: the page adds a header the server already requires, from the browser of the person
pressing Execute, and sends nothing new off the origin. The code-review pass confirms that.

## 8. Risks & mitigations

- **Swagger UI parameter identity.** A parameter map carrying `value` hashes to a different
  identity, so a write through it lands in another slot and the clear silently does nothing (seen in
  the probe). → Read parameters from `specJsonWithResolvedSubtrees()` only. The browser test's
  "second Execute sends a different key" assertion fails if this regresses.
- **Swagger UI internals across `^5`.** `wrapActions` on `validateParams` and `execute` is
  documented plugin API, but the selectors used are internal. → The browser suite runs both the
  floor (5.0.0) and the pinned version, so a future Swagger UI that breaks this fails that suite.
  The wrappers call the originals unconditionally, so a missing selector degrades to today's
  behaviour, never a broken Execute; a unit test covers a selector that throws.
- **A `$ref`'d parameter.** The generator inlines parameters, but a hand-built document could use a
  `$ref`. `specJsonWithResolvedSubtrees` holds the refs Swagger UI has resolved for an open
  operation. → A unit test uses the resolved shape, and the README says the page acts on the
  parameter as Swagger UI resolved it.
- **Embedding by `.toString()`.** An import or outer reference inside the factory type-checks
  cleanly but breaks the page at runtime. → The module follows the same rule and comment as
  `swagger-interceptor.ts`, and both the emitted-script parse test and the browser suite catch a
  break.
- **M150 merge order.** The two branches share docs only. → Whichever merges second rebases its
  README, PUBLIC_API and CHANGELOG hunks; there is no `src` overlap (§1).

## 9. Out of scope

- V13-63 (`auth-plugin` + `openapi-plugin`): its own milestone when one is chosen (§3.6).
- Marking a key header that the server checks by hand, with no `idempotent()` brand: the app adds
  the extension in its own document transform, and no framework helper is planned (§3.4).
- Scalar, Redoc and other UIs. Scalar already turns a `{{$guid}}` example into a fresh value on each
  request; nothing here emits one, because Swagger UI would send it literally.
