# @setu-ts/react-router-plugin

Behind a reverse proxy, the request bridge uses `publicRequestUrl(ctx)` from `@setu-ts/common` so
loaders and actions see the public protocol and host when IP security has resolved them. Register
`HttpSecurityPlugin({ ipSecurity: { trustProxy: true, trustedProxies: [...] } })` with the addresses
of your proxies; choose `forwardedHeader: 'forwarded'` if they write RFC 7239 instead of
`X-Forwarded-*`. With no IP security middleware, the bridge uses the original request URL, so behind
a TLS-terminating proxy **every action answers 400**: React Router's own origin check compares the
browser's `https` origin with the internal `http` URL. A `setu new --template full-stack` project
reads the `TRUSTED_PROXIES` setting (a comma-separated CIDR list; empty leaves IP security off) and
configures this for you. Use a configured base URL for security-sensitive links such as password
resets. See
[deployment behind a reverse proxy](https://github.com/setu-ts/setu-ts/blob/main/docs/deployment.md#behind-a-reverse-proxy).

React SSR and file-based routing, by embedding **React Router 8 framework mode** as a plugin over a
kernel catch-all handler. Registers an `SsrService` under `CAPABILITIES.SSR` (`'ssr'`).

Your React routes and your API routes live in one application, on one port, sharing the same plugin
services.

## Installation

```bash
npm install @setu-ts/react-router-plugin
# Deno: deno add npm:@setu-ts/react-router-plugin
```

```typescript
import { ReactRouterPlugin } from '@setu-ts/react-router-plugin';
```

`react-router` is an **optional** dependency, lazily imported alongside your compiled `ServerBuild`.

## Usage

Register one `ReactRouterPlugin` per Setu-TS application. Its server build supplies that
application’s React Router routes.

```typescript
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { ReactRouterPlugin } from '@setu-ts/react-router-plugin';

const app = createApplication({
  plugins: [
    RuntimePlugin(),
    ReactRouterPlugin({
      serverBuildPath: new URL('./build/server/index.js', import.meta.url).href,
      assetsDir: './build/client/assets',
    }),
  ],
});
await app.start({ port: 3000 });
```

## Options

<!-- version:history -->

| Option                | Type                                       | Default        | Description                                                                                                                                                                                                                                                                                                                                                                                                       |
| --------------------- | ------------------------------------------ | -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `serverBuildPath`     | `string`                                   | —              | Absolute path to the compiled `ServerBuild`. Exactly one of `serverBuildPath`/`serverBuild` is supplied (a union `type` since 0.10.0). Correct for the socket targets; on Cloudflare Workers supply `serverBuild` — a bundled Worker cannot resolve `new URL(…, import.meta.url)`.                                                                                                                                |
| `serverBuild`         | `unknown`                                  | —              | The namespace of the compiled `ServerBuild`, supplied as a module (0.10.0) — the form a bundled Cloudflare Worker uses; the generated full-stack entry imports `../build/server/index.js` and passes it.                                                                                                                                                                                                          |
| `basename`            | `string`                                   | `'/'`          | Mount point for the SSR catch-all. Must start with `/`; an empty string mounts at `/`. See Pages under a basename.                                                                                                                                                                                                                                                                                                |
| `assetsDir`           | `string`                                   | —              | Directory served as static assets. Omitted → no asset route is registered at all.                                                                                                                                                                                                                                                                                                                                 |
| `assetUrlPrefix`      | `string`                                   | `'/assets/'`   | URL prefix the asset route claims. Must start with `/`; a trailing slash is added when omitted. Used only when `assetsDir` is set.                                                                                                                                                                                                                                                                                |
| `publicFiles`         | `boolean \| ReactRouterPublicFilesOptions` | `true`         | Also serve files from the client build ROOT (Vite copies `public/` there — `robots.txt`, `favicon.ico`, model and WASM files) with validators, ranges and sidecars (see Static assets). `{ cacheControl }` sets their `Cache-Control` (default `public, max-age=0, must-revalidate`: those files are not content-hashed). `false` restores prefix-only behaviour. A `cacheControl` callback may return a promise. |
| `dotfiles`            | `boolean`                                  | `false`        | Since 0.15.0. Serve files whose path has a segment starting with a dot, from the client build root and `assetUrlPrefix`. By default such a path answers as if the file were missing. A `.well-known` folder at the top of the served folder does not count.                                                                                                                                                       |
| `loadRequestHandler`  | `function`                                 | lazy import    | Injectable seam returning an `SsrRuntime`; defaults to importing `react-router` plus the build.                                                                                                                                                                                                                                                                                                                   |
| `pagePolicies`        | `Readonly<Record<string, PagePolicy>>`     | —              | Kernel middleware keyed by React Router route id. Unknown ids, empty middleware arrays, invalid `on` values, an `on: 'all'` policy carrying an `intent` list, and an empty `intent` list refuse registration. Omitted or empty installs no selector; a custom loader must supply `pageRoutes` when policies are set. See [Protecting page actions](#protecting-page-actions).                                     |
| `populateLoadContext` | `PopulateLoadContext`                      | —              | Adds application values to the per-request React Router context, on top of the `servicesContext` and `userContext` keys the plugin always sets. Called after those keys are set; it mutates the provider the plugin built rather than returning one.                                                                                                                                                              |
| `mode`                | `'production' \| 'development'`            | `'production'` | Mode passed to `createRequestHandler(build, mode)`.                                                                                                                                                                                                                                                                                                                                                               |

React Router's `prerender` option is not supported, because the plugin renders every page per
request. The start refuses a build that lists prerendered paths:

- given as `serverBuildPath` or as a `serverBuild` object, in either mode;
- given as a function, or as `pageRoutes` from a custom `loadRequestHandler`, in production.

On Cloudflare Workers leave `assetsDir` unset — there is no `runtime.fs`, so the asset handler has
nothing to read, and omitting it registers no route rather than throwing. The server build arrives
as a module: supply `serverBuild` (the generated full-stack Workers entry does this) rather than
`serverBuildPath`, whose `new URL(…, import.meta.url)` form cannot resolve in a bundled Worker. The
default loader refuses a `serverBuild` or `serverBuildPath` whose build lacks `routes`,
`entry.module` or `assets` at start, naming the server file to use, instead of failing every
request.

## Toolchain note

The frontend builds with **Vite on the Node/npm toolchain**. Vite is an app-level, build-time
`devDependency`; this plugin never imports it. Keep framework packages and workspace libraries
external, resolved by the server runtime, so route modules and the entry share one module instance:
context keys from `contextKeyFor()` match by identity. In development, `viteDevExternals` supplies
that guarantee; see
[the development guide](https://github.com/setu-ts/setu-ts/blob/main/docs/react-router-dev.md).

## Loader context

The default load context carries two keys — `servicesContext` and `userContext` — so a loader can
reach any registered capability:

```typescript
import { servicesContext, userContext } from '@setu-ts/react-router-plugin';
import type { RouterLoadContext } from '@setu-ts/react-router-plugin';
import { CAPABILITIES, type ICacheStore } from '@setu-ts/common';

export async function loader({ context }: { context: RouterLoadContext }) {
  const services = context.get(servicesContext);
  const user = context.get(userContext); // null when anonymous
  const cache = services?.get<ICacheStore>(CAPABILITIES.CACHE);
  return { user, featured: await cache?.get('featured') };
}
```

Override it with `populateLoadContext` to add your own keys. `populateLoadContext` may be
asynchronous.

`servicesContext` suits plain registered services, as above. For a module's request-bound service
use `getService` below: the registry holds such a service as its `requestService` wrapper, so
`services.get(TOKEN)` returns the wrapper rather than the service.

### `getService` — a request-bound kernel service in one line

<!-- version:history -->

Since 0.12.0 the context also carries a resolver bound to the current request (never the kernel
request context itself). `getService(context, token)` resolves through `resolveRequestService` from
`@setu-ts/common`, so a module's request-bound service is built once per request and the page and a
kernel `/api` route resolving the same token in that request share one instance:

```typescript
import { requestServiceToken } from '@setu-ts/common';
import { getService, type RouterLoadContext } from '@setu-ts/react-router-plugin';

interface ProductsService {
  list(): Promise<readonly { name: string }[]>;
}
// In a scaffolded project this lives in src/modules/products/products.token.ts.
const PRODUCTS = requestServiceToken<ProductsService>('module.products');

export async function loader({ context }: { context: RouterLoadContext }) {
  return { products: await getService(context, PRODUCTS).list() };
}
```

It throws `ServiceResolverUnavailableError` outside a request this plugin served. In a page test,
set `serviceResolverContext` on the `RouterContextProvider` to a fake `ServiceResolver`.

### Declaring your own context keys — always with `contextKeyFor`

A hand-written `{ defaultValue }` literal type-checks and then **silently returns its default**:
keys are matched by identity, and in a framework-mode application the declaring module exists twice
(Vite inlines application modules into the server build while the kernel loads `setu.config.ts` from
source), so two identical-looking literals match nothing and `context.get()` answers the default
with no error anywhere. Construct every key through [`contextKeyFor`](#full-api), which resolves by
name so both copies share one object:

```typescript
// app/server/context-keys.server.ts
import { contextKeyFor } from '@setu-ts/react-router-plugin';
import type { ISession } from '@setu-ts/common';

export const sessionContext = contextKeyFor<ISession | null>('app.session', null);
```

## Refusals and the error responder

React Router document requests and kernel API routes use different error protocols. A route
middleware refusal is rendered by the route's React Router `ErrorBoundary` as HTML with the thrown
status. The kernel `errorHandler({ format: 'rfc9457' })` continues to govern kernel routes and
responder terminals; the plugin does not rewrite a route boundary's HTML into Problem Details.

For document navigation, throw `redirect('/login')` when the user is anonymous or
`data(..., { status: 403 })` when the page is forbidden.

### `serviceCall` and `pageAction` — a service refusal keeps its status

React Router answers any error thrown from a loader or an action with 500, except a thrown
`Response`. A module service refuses with a 4xx `HttpError` (`notFound`, `conflict`, …) or another
error carrying a 4xx status hint, and two helpers keep that refusal a refusal:

```ts
import { redirect } from 'react-router';
import { getService, pageAction, serviceCall, type RouterLoadContext } from '@setu-ts/react-router-plugin';
import { ORDERS } from '~kernel/modules/orders/orders.token.ts';

export async function loader({ request, context }: { request: Request; context: RouterLoadContext }) {
  // A refusal is thrown as an RFC 9457 Problem Details Response with its status.
  return { orders: await serviceCall(request, () => getService(context, ORDERS).list()) };
}

export async function action({ request, context }: { request: Request; context: RouterLoadContext }) {
  const form = await request.formData();
  const orders = getService(context, ORDERS);
  const input = orders.parse({ name: form.get('name') });
  if (typeof input === 'string') return { error: input };
  // A refusal comes back to the form as { ok: false, error, status }.
  const result = await pageAction('create', () => orders.create(input));
  return result.ok ? redirect('/orders', 303) : { error: result.error };
}
```

`serviceCall(request, work)` throws the refusal as `application/problem+json` with `type`, `title`,
`status`, `detail` and `instance`, and `cache-control: private, no-store`. A resource route returns
it as is; a page's error boundary receives it as a route error response with that status (its `data`
is the JSON text, since React Router parses only `application/json`). React Router does not pass a
thrown `Response` to the server entry's `handleError`, so a refusal is not logged as a fault.
`pageAction(intent, work)` returns `{ ok: true, intent, value }` or, for a refusal,
`{ ok: false, intent, error, status }` with the refusal's caller-safe detail. Any other error, a 5xx
included, is rethrown by both.

A route module with no default component is a resource route: its loader or action returns any
`Response`, so files, images, PDFs and streams are served from one without a kernel `/api` route.
[Pages that write through actions](https://github.com/setu-ts/setu-ts/blob/main/docs/pages.md)
covers forms, uploads, downloads, streams, sign-out and testing.

## Protecting page actions

Every page is served by one kernel catch-all route, so route-level middleware such as
`rateLimitMiddleware`, `requirePolicy`, `requireScopes`, `idempotent()` or an upload limit does not
reach a page's loader or action by default. `pagePolicies` attaches ordinary Setu middleware to a
page by its React Router **route id**:

```typescript
import { rateLimitMiddleware } from '@setu-ts/auth-plugin';
import { ReactRouterPlugin } from '@setu-ts/react-router-plugin';

export const frontend = ReactRouterPlugin({
  serverBuildPath: new URL('./build/server/index.js', import.meta.url).href,
  assetsDir: './build/client/assets',
  pagePolicies: {
    // Five sign-in attempts a minute per caller; page views are not limited.
    'routes/_auth/login': {
      on: 'action',
      middleware: [rateLimitMiddleware({ windowMs: 60_000, max: 5 })],
    },
  },
});
```

<!-- version:history -->

- **Matched by React Router's own rules.** The plugin matches each request with the `matchRoutes` of
  the `react-router` module that serves it, after the same `.data` normalization, so a policy
  applies to the document request (`/login`), the single-fetch request (`/login.data`, `/_.data`)
  and an index action (`?index`) alike. Guarding a page by its path instead misses those shapes.
- **Layouts and the root apply beneath them.** A policy on a layout route or on `root` runs for
  every page under it; when several match, they run outer first. A `POST` to a layout's path without
  `?index` also runs its index child's policy, as React Router runs that child's middleware. Two
  more cases err the same way: an `'all'` policy also runs on an `OPTIONS` request, which React
  Router refuses with `405`, and a policy on `root` runs for every catch-all request, including one
  that matches no page. The one exception is React Router's route-discovery manifest request
  (`/__manifest` under the basename), which React Router answers before any route middleware; it
  carries route metadata, not loader or action data.
- **`on`** says what the policy guards. `'action'` runs it on every request React Router treats as a
  mutation (`POST`, `PUT`, `PATCH`, `DELETE`), which is every request that can run the route's
  action; page views are not affected. `'all'`, the default, runs it on every request that reaches
  the route. There is no loader-only setting: a mutation document request runs the action and then
  the loaders, so a guard on loader data needs `'all'`.
- **`intent` names the action intents the policy guards (0.14.0).** When set, the policy runs only
  on action requests whose body names one of the listed intents — read from a
  `application/x-www-form-urlencoded` or `multipart/form-data` body through the runtime's own
  `FormData` parser over `bytes()` (the one the action uses), or an `application/json` object body
  through the memoized `json()`, the top-level `intent` property, within the runtime's body bound —
  fail-safe on a missing, garbled or unreadable field, and on a `Content-Type` that lists several
  media types (a guard is never skipped by omitting or garbling the field; it is skipped only when a
  read body names a different intent), and `on` must be `'action'` or unset. An action request with
  no `intent` field at all runs the policy and logs one `warn` per policy route id, naming that
  policy, which catches a forgotten `name="intent"` in development. A route with no intent policy
  reads no body. The intent is read from the body's `intent` field alone, so the action must branch
  on that same field: one that branches on a field with another name is not guarded, since a request
  can carry a harmless `intent` beside any value in the other field. An app with a hand-written
  intent check in its middleware keeps it.
- **Same semantics as kernel route middleware.** Policies run after the global pipeline, in the
  kernel, with the page render as the terminal: a policy that answers without calling `next()` ends
  the request (the action never runs), and the client receives that policy's own response (the
  limiter's `429` with its Problem Details body, for example). A plain HTML form post shows that
  response as is. A hydrated page submitting through React Router's client fetches the route's
  `.data` URL, and React Router turns a non-data response into a route error, so the nearest
  `ErrorBoundary` renders with that status; check
  `isRouteErrorResponse(error) && error.status === 429` there to show a friendly message. Middleware
  that reads the response after `next()` sees the rendered page. A policy may read
  `ctx.request.formData()`; the action still receives the same body.
- **Refused at startup:** an id naming no route in the build (the message lists known ids), an empty
  `middleware` array or a non-function entry in it, an `on` value other than `'action'` or `'all'`,
  an `on: 'all'` policy carrying an `intent` list, or an empty `intent` list, or a custom
  `loadRequestHandler` that returns no `pageRoutes`, a build without a `routes` manifest, and a
  build with React Router's `future.unstable_routePatternMatching`, which ranks routes differently
  from `matchRoutes`. In development, a rebuild that drops a page holding a policy makes every
  request a policy applies to answer `500` (the server log names the missing id) until the policy is
  removed or the page restored, rather than silently leaving the page unguarded. A `requirePolicy`
  naming an unregistered policy is refused by `AuthPlugin` as it is on any route.
- **Redirects reach the browser (0.15.0).** React Router's client loads a page's data from
  `/reports.data`. When a policy, or any middleware at priority 255 or later, answers that request
  with a redirect, the plugin rewrites it into the answer the client follows, and the browser loads
  the target as a full page. Middleware before 255 is not covered. In your own middleware,
  `pageDataRequestOf(ctx)?.path` from `@setu-ts/common` names the page such a request is for.
- **Public files** (`/robots.txt`) are served before policies run, as before.
- **Cost.** With no `pagePolicies`, nothing changes. With them, a request whose method no policy
  applies to (a page view, with only `on: 'action'` policies) skips matching, and one that cannot
  reach a policied route is answered by a small tree holding only those routes. A request that can
  reach one is matched with React Router's `matchRoutes` over the whole tree, which ranks every
  route on each call; those results are cached per path, up to 1,000 entries per build (a path seen
  both as a page view and as an action counts twice), each path up to 512 bytes.
- Route ids are file paths without the extension, relative to `app/`: `app/routes/_auth/login.tsx`
  is `routes/_auth/login`. The conformance test runs against the installed `react-router`, which
  must be in the plugin's peer range (`^8`).

## Routing

The catch-all is mounted on all seven verbs at `joinWildcard(basename)`. `flatRoutes` and file-based
routing work transparently — they are resolved by the compiled build, not by this plugin.

### Pages under a basename

Set the same path in three places: `basename: '/app'` for this plugin, `basename: '/app'` in
`react-router.config.ts`, and `base: '/app/'` in `vite.config.ts`. A file in `public/` then answers
under the basename: `public/robots.txt` is `/app/robots.txt` (0.15.0), and wins over
`public/app/robots.txt` when both exist. Outside it, for example at `/robots.txt`, the plugin serves
nothing. A production start logs one `warn` when the build still loads its files from `/`.

Responses stream through `IResponse.stream()`; GET and HEAD request bodies are omitted. A client
disconnect settles at once: React's `cancel()` is synchronous and aborts render work without
waiting, and loaders receive the request signal through the bridge, so no wrapper is needed.

## Static assets

Hashed assets under `assetUrlPrefix` and public files at the client-build root are served through
`sendStaticFile` from `@setu-ts/common`, the responder `static-plugin` uses:

- `ETag` and `Last-Modified`, and a 304 to a matching `If-None-Match` or `If-Modified-Since`, so a
  revisit does not download a large model or WASM file again;
- a single `Range` (206, or 416 with `Cache-Control: no-store` when unsatisfiable) on `GET`;
- a `.br` or `.gz` file beside the original, chosen from `Accept-Encoding`, with
  `Vary: Accept-Encoding`;
- a stream instead of a buffer above 1 MiB, and no body for `HEAD`.

Hashed assets are `public, max-age=31536000, immutable`. Public files are
`public, max-age=0, must-revalidate` unless `publicFiles.cacheControl` says otherwise. A missing
asset answers 404; an asset or public file that cannot be read answers 500, for `GET` and `HEAD`. A
missing public file falls through to the SSR catch-all. A long `max-age` suits public files whose
names change with their content:

```typescript
import { ReactRouterPlugin } from '@setu-ts/react-router-plugin';

export const pages = ReactRouterPlugin({
  serverBuildPath: new URL('./build/server/index.js', import.meta.url).href,
  assetsDir: './build/client/assets',
  publicFiles: {
    cacheControl: (path) =>
      path.startsWith('/models/') ? 'public, max-age=31536000, immutable' : 'no-cache',
  },
});
```

A path with a segment that starts with a dot answers as if the file were missing: 404 under
`assetUrlPrefix`, otherwise the page routes handle it. The `.well-known` folder at the top does not
count, for `security.txt` and certificate checks. Set `dotfiles: true` to serve them all. On Workers
the platform serves these files, and a generated project's `public/.assetsignore` holds the same
rule for the client build root.

On Node, Bun and Deno, the full-stack template's `vite.config.ts` writes the `.br`/`.gz` files
itself, through a `compressClientFiles` plugin. An application that did not start from the template
must produce them itself, with a Vite compression plugin or a short script over `node:zlib` after
`react-router build`.

Reads use **symlink-safe containment** via the optional `IFileSystem.realPath`, for the file and for
a negotiated sidecar alike. Where a runtime does not implement `realPath`, containment degrades to
lexical `..` checking.

<!-- version:history -->

**Conditional requests (0.14.0).** Hashed assets and public files are served through
`sendStaticFile`: the file is stat'ed once, after containment. With an `mtime`, the response carries
a strong `"size-mtimeMs"` `ETag` and `Last-Modified` and answers `304` (`Cache-Control`, `ETag`,
`Last-Modified`, no body) when the request's `If-None-Match` or `If-Modified-Since` matches:
If-None-Match first (RFC 9110 §13.1.3), weak comparison, and If-Modified-Since at whole-second
precision, honoured only as an HTTP-date (RFC 9110 §5.6.7) and ignored otherwise, an ISO 8601 date
included. Without an `mtime` no validator is sent, and only `If-None-Match: *` is answered `304`.
The helpers are `@setu-ts/common`'s `computeETag`, `shouldReturn304` and `formatHttpDate`, so
`@setu-ts/static-plugin` answers the same way. The validators come from the stat, not the content:
replace a build folder atomically, or give files content-hashed names, rather than rewriting a file
in place while it is served. Hashed assets keep `immutable`. `HEAD` on a public file (for example
`HEAD /robots.txt`) answers the file's headers with no body instead of rendering the page: the
catch-all registers `HEAD` with the public-file stage, and the kernel strips the body.

## Content Security Policy nonce

When `@setu-ts/http-security-plugin` sends a CSP with `nonce: true`, the load context carries the
request's nonce under `cspNonceContext` (`null` without one). `handleRequest` in `entry.server.tsx`
receives the load context as its fifth argument; turn it into props:

```typescript
import { cspNonceContext, type RouterContextKey } from '@setu-ts/react-router-plugin';

/** The nonce props for `<ServerRouter>` and `renderToReadableStream`, empty without a CSP nonce. */
export function nonceProps(loadContext: { get<T>(key: RouterContextKey<T>): T }): {
  nonce?: string;
} {
  const nonce = loadContext.get(cspNonceContext);
  return nonce === null ? {} : { nonce };
}
```

Spread them on `<ServerRouter context={routerContext} url={request.url} {...props} />` and into
`renderToReadableStream(element, { ...props, signal: request.signal })`; `ServerRouter` hands the
nonce to `<Scripts>`, `<Links>` and `<ScrollRestoration>`. A spread rather than `nonce={nonce}`
keeps the prop out when there is no nonce, which `exactOptionalPropertyTypes` requires.

An inline script of your own (a theme script in `root.tsx`) needs the nonce too; the full-stack
template passes it through a React context. Reading `cspNonceContext` marks the response
`Cache-Control: private, no-store`, so a page carrying the nonce is never shared: with a nonce CSP,
every page the server entry renders is private, whatever its route's `headers` export says. A
resource route or `.data` request that never reads the key keeps its own `Cache-Control`. A first
read of the key after React Router has returned its response gets `null` unless the nonce was
already read for that request, because its headers are fixed by then; the generated entry reads it
while rendering.

## Health

Registers a `react-router` health indicator. There is no `onClose` — the request handler is
stateless.

## Caching pages

`@setu-ts/session-plugin` marks a page tied to one visitor `Cache-Control: private, no-store` with
`Vary: Cookie` (a signed-in visitor's page, a page carrying a CSRF token); see its
[Caching](https://github.com/setu-ts/setu-ts/blob/main/packages/session-plugin/README.md#caching)
section. A route's `headers` export that sets `Cache-Control` replaces that value rather than adding
a second one, and the session plugin keeps an explicit shared-cacheable directive set by the route,
except on a response that sets the session cookie; one set by a middleware outside the session
middleware before it runs is replaced by `private, no-store` for a signed-in visitor. Every other
header from the route is appended. Under a nonce CSP, a page whose server entry reads
`cspNonceContext` (the generated entry does, for every page) is `private, no-store` whatever its
route's `headers` export says (see Content Security Policy nonce above).

## HTML forms and Referrer-Policy

React Router refuses an unsafe document or single-fetch action request carrying `Origin: null`. A
browser can send that origin on a same-origin HTML form POST under `Referrer-Policy: no-referrer`,
even though the separate Setu HTTP-security CSRF check accepts a verified same-origin Fetch Metadata
request.

React Router does not run that origin check for resource routes, so an unsafe request to a resource
route is not refused for its origin. Setu's CSRF check is opt-in: it runs only when
`HttpSecurityPlugin({ csrf: { … } })` is configured.

For a hand-composed application, configure
`HttpSecurityPlugin({ headers: { referrerPolicy: 'same-origin' } })` alongside `ReactRouterPlugin`.
The plugins do not configure one another. The full-stack starter sets this default when its
`reactRouter` arm is enabled, through both `createFullStackApp` and `createFullStackAppFromConfig`.
Explicit policies, `referrerPolicy: false` and `headers: { enabled: false }` retain the
application's choice.

## Exports

| Export                            | Kind      |
| --------------------------------- | --------- |
| `assembleHandler`                 | function  |
| `assertSsrRuntime`                | function  |
| `bridgeRequestToRR`               | function  |
| `contextKeyFor`                   | function  |
| `createLoadContextFactory`        | function  |
| `createPublicFileHandler`         | function  |
| `createStaticAssetHandler`        | function  |
| `getService`                      | function  |
| `loadRequestHandler`              | function  |
| `pageAction`                      | function  |
| `ReactRouterPlugin`               | function  |
| `serviceCall`                     | function  |
| `viteDevExternals`                | function  |
| `ServiceResolverUnavailableError` | class     |
| `SsrService`                      | class     |
| `CAPABILITIES`                    | const     |
| `cspNonceContext`                 | const     |
| `serviceResolverContext`          | const     |
| `servicesContext`                 | const     |
| `userContext`                     | const     |
| `HandlerResult`                   | interface |
| `IFileSystem`                     | interface |
| `IRequestContext`                 | interface |
| `ISsrService`                     | interface |
| `ReactRouterPublicFilesOptions`   | interface |
| `RouterContextKey`                | interface |
| `RouterLoadContext`               | interface |
| `ServiceResolver`                 | interface |
| `SsrRuntime`                      | interface |
| `ViteDevExternalId`               | interface |
| `ViteDevExternalsOptions`         | interface |
| `ViteDevExternalsPlugin`          | interface |
| `ViteHookContext`                 | interface |
| `ViteResolvedEnvironments`        | interface |
| `PageActionResult`                | type      |
| `PagePolicy`                      | type      |
| `PageRouteSource`                 | type      |
| `PopulateLoadContext`             | type      |
| `ReactRouterPluginOptions`        | type      |
| `RouteHandler`                    | type      |
| `SsrRequestHandler`               | type      |

Generated from the package barrel by `pnpm run docs:exports`; `pnpm run check:docs` fails when it
drifts.

## Full API

Every export and option is documented in
[PUBLIC_API.md](https://github.com/setu-ts/setu-ts/blob/main/PUBLIC_API.md#reactrouterplugin-setu-tsreact-router-plugin).

## Trademarks

React Router is a trademark of Shopify Inc. Setu-TS is independent and is not affiliated with or
endorsed by Shopify or the React Router project.
