# @setu-ts/static-plugin

Static file serving plugin for the Setu-TS framework.

## Overview

Provides configurable static file serving with support for:

- Conditional requests (ETag, If-Match, If-Unmodified-Since, If-None-Match, If-Modified-Since)
- Range requests (partial content)
- Precompressed sidecar negotiation (.br, .gz)
- Directory index resolution
- SPA fallback
- Streaming for large files

## Installation

```bash
npm install @setu-ts/static-plugin
# Deno: deno add npm:@setu-ts/static-plugin
```

## Usage

```typescript
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { StaticPlugin } from '@setu-ts/static-plugin';

const app = createApplication({
  plugins: [
    RuntimePlugin(),
    StaticPlugin({
      root: './public',
      urlPrefix: '/assets',
    }),
  ],
});

await app.start({ port: 3000 });
```

## Options

| Option           | Type                                                           | Default                                | Description                                                                                                                                                                                                 |
| ---------------- | -------------------------------------------------------------- | -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `root`           | `string`                                                       | (required)                             | The filesystem directory to serve files from                                                                                                                                                                |
| `urlPrefix`      | `string`                                                       | `'/'`                                  | URL prefix for static routes                                                                                                                                                                                |
| `index`          | `string`                                                       | `'index.html'`                         | Index file to serve for directories. Set to `''` to disable                                                                                                                                                 |
| `fallback`       | `string`                                                       | `undefined`                            | Fallback file for SPA routing (served for an explicit positive-quality text/html range)                                                                                                                     |
| `cacheControl`   | `string \| (requestPath: string) => string \| Promise<string>` | `'public, max-age=0, must-revalidate'` | Cache-Control header. A callback receives the full **leading-slash request path including `urlPrefix`** and may be asynchronous — see below                                                                 |
| `contentTypes`   | `Record<string, string>`                                       | `undefined`                            | Types by file extension, such as `{ md: 'text/markdown; charset=utf-8' }`. They come before the built-in table. Only the part after a name's last dot counts; a wrong key or value throws at start (0.15.0) |
| `etag`           | `boolean`                                                      | `true`                                 | Enable ETag generation                                                                                                                                                                                      |
| `ranges`         | `boolean`                                                      | `true`                                 | Enable Range request handling                                                                                                                                                                               |
| `compressed`     | `boolean`                                                      | `true`                                 | Enable precompressed sidecar negotiation                                                                                                                                                                    |
| `dotfiles`       | `boolean`                                                      | `false`                                | Serve paths with a segment starting with a dot. By default they answer as missing. A `.well-known` folder at the top of `root` does not count (0.15.0)                                                      |
| `maxBufferBytes` | `number`                                                       | `1048576`                              | Maximum file size to read fully into memory (1MB); a non-finite or negative value throws `RangeError` at start where a file system exists                                                                   |

### Names that start with a dot

A path with a segment that starts with a dot, such as `/.cache/page.html`, answers as if the file
were missing. The `.well-known` folder at the top of `root` does not count, for `security.txt` and
certificate checks. Set `dotfiles: true` to serve them all.

### A root `urlPrefix` claims the bare wildcard

The plugin registers `<urlPrefix>/*` on `GET` and `HEAD`, so the default `urlPrefix: '/'` mounts
`GET /*`. The kernel admits one route per `METHOD path` and refuses a second, naming the plugin that
registered it first:

```
Route 'GET /*' is already registered by plugin 'react-router'.
```

So an application that serves SSR (or any other catch-all) at the root cannot also mount static
files there. Give the static files their own prefix — `urlPrefix: '/assets'` — which is what
content-hashed build output wants anyway. A prefixed mount never competes with a root catch-all: a
route with more static segments outranks a wildcard regardless of registration order.

## Cache-Control Behavior

<!-- version:history -->

Every file is sent with `Cache-Control: public, max-age=0, must-revalidate`: a browser asks each
time, and gets a `304` without a body while the file is unchanged. File names do not change this
(since 0.15.0).

Set `cacheControl` for a folder whose file names change with their content, such as a bundler's
output. Nothing can correct a file that a browser keeps for a year:

```typescript
StaticPlugin({
  root: './dist/assets',
  urlPrefix: '/assets',
  cacheControl: 'public, max-age=31536000, immutable',
});

// Or per path. The function may return a promise:
StaticPlugin({
  root: './public',
  urlPrefix: '/assets',
  cacheControl: (requestPath) =>
    requestPath.endsWith('.html') ? 'no-cache' : 'public, max-age=31536000',
});
```

**The callback's `requestPath` argument is the full leading-slash request path, INCLUDING
`urlPrefix`** — `/assets/app-A9acsx54.js` for a file under the prefix above, and
`/assets/index.html` (the resolved index, never the literal `'/'`) for a directory request against
it. Under a root mount the prefix is empty, so the whole request path is the story:
`/app-A9acsx54.js` and `/index.html`. It is never the prefix-stripped server path, never the
absolute filesystem path, and never the `.br`/`.gz` sidecar path, so a hashed asset keeps its policy
whichever encoding is negotiated. The prefix inclusion is deliberate: a cache policy is about the
URL the client caches under, so the served path is the input. (The one way to see a bare `'/'` is to
point `root` at a FILE rather than a directory, which is outside what `root` documents; with a
directory the index is always resolved first.)

## Folders

<!-- version:history -->

A folder with an `index` file is served at its address with a closing slash. Without the slash,
`/docs` answers with a redirect to `/docs/`, so relative links in the page work (since 0.15.0). The
query string is kept.

## Preconditions

<!-- version:history -->

A `GET` or `HEAD` whose `If-Match` does not name the file's `ETag`, or whose `If-Unmodified-Since`
is older than the file, answers `412` without a body (since 0.15.0). These come before
`If-None-Match`, `If-Modified-Since` and `Range`. A `412`, and the `416` for a range past the end,
is sent with `Cache-Control: no-store`, whatever `cacheControl` says.

## SPA Fallback

Enable SPA fallback by setting the `fallback` option:

```typescript
StaticPlugin({
  root: './public',
  fallback: 'index.html',
});
```

When a requested path doesn't exist and the request's `Accept` explicitly names `text/html` with
positive quality, the plugin serves the fallback file instead of returning 404. A fallback, or a
directory's index, whose real path leaves `root` (a symlink pointing outside) is treated as missing
and answers 404. A requested path whose real path cannot be resolved is missing too: it gets the
fallback or a 404.

A file that does not exist answers 404; a file that cannot be read answers 500 and writes a log
line. This holds for `GET` and `HEAD`.

A 404, and the 400 for a path that cannot be decoded, carry the application's configured error body.

## Precompressed Sidecars

The plugin automatically negotiates precompressed variants. Given a request for `/app.js`, it looks
for `/app.js.br` (Brotli) and `/app.js.gz` (gzip) in the order of the weights in `Accept-Encoding`.
On equal weights, Brotli comes first. `identity` ranked above both gets the plain file.

The selected `.br` sidecar is sent with `Content-Encoding: br`; the selected `.gz` sidecar is sent
with `Content-Encoding: gzip`. Every variant sends `Vary: Accept-Encoding`. Conditional requests are
evaluated after negotiation, against the selected representation's ETag.

<!-- version:history -->

A sidecar is a second path the request never named, so it must stay inside `root` like the file it
stands in for: a symlinked `app.js.br` whose real path leaves the root is ignored and the original
is served (since 0.14.0). The check reads real paths through `fs.realPath`; on a file system without
it, containment is the lexical `..` check only. `compressed: false` turns negotiation off for every
file the plugin serves, a directory's index and the fallback included. The serving itself is
`sendStaticFile` from `@setu-ts/common`, which React Router's asset and public-file handlers use
too.

## Health Indicator

The plugin registers a health indicator named `static-files`:

- `up` when the root directory exists
- `down` when the root is not a directory or stat fails
- `up` with `data: { fs: false, detail }` when no filesystem is available (e.g., Cloudflare Workers)
  — no route is registered, and `/ready` stays 200

## Accept negotiation for SPA fallback

The SPA fallback on a missing path requires an explicit `text/html` media range with positive
quality. A wildcard, `q=0` or an invalid quality value gets a 404 for the missing path. Both
outcomes append `Accept` to `Vary`.

## Exports

| Export                | Kind      |
| --------------------- | --------- |
| `createStaticHandler` | function  |
| `StaticPlugin`        | function  |
| `StaticFilesService`  | class     |
| `IStaticFiles`        | interface |
| `StaticPluginOptions` | type      |

Generated from the package barrel by `pnpm run docs:exports`; `pnpm run check:docs` fails when it
drifts.

`StaticFilesService` takes an optional second `logger` parameter, an `ILogger`. It is told when
serving a file fails and when it works again.

Generated from the package barrel by `pnpm run docs:exports`; `pnpm run check:docs` fails when it
drifts.

## Example Application

See [`apps/static-site/`](https://github.com/setu-ts/setu-ts/tree/main/apps/static-site) for a
complete example.

## Full API

Every export and option is documented in
[PUBLIC_API.md](https://github.com/setu-ts/setu-ts/blob/main/PUBLIC_API.md#static-files-plugin-setu-tsstatic-plugin).

## Readiness and dependency outages

On runtimes without a filesystem, `static-files` reports `up` with
`data: { fs: false, detail: 'no file system on this runtime' }`, keeping `/ready` at 200. No static
route is registered. Monitor `data.fs` if files are required. `/health` includes `data` only with
`HealthPlugin({ details: true })`; the default body carries each check's `status` alone. Detailed
reports expose every indicator's data, so protect the health endpoints when they carry it
([Statuses](https://github.com/setu-ts/setu-ts/blob/main/packages/health-plugin/README.md#statuses)).
