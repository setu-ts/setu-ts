# @setu-ts/static-plugin — files and single-page applications

**Add it:** `setu add static` adds it and prints `StaticPlugin({ root })`; put that registration in
`setu.config.ts`. It provides `CAPABILITIES.STATIC_FILES` (`IStaticFiles`).

## Accept negotiation for SPA fallback

For SPA navigation, request `text/html` explicitly with positive quality. The shared parser ignores
a range with a malformed quality value.

## Serve built assets beside API routes

```ts
import { StaticPlugin } from '@setu-ts/static-plugin';

export const assets = StaticPlugin({
  root: './public',
  urlPrefix: '/assets',
  cacheControl: 'public, max-age=3600',
});
```

## Serve a single-page application

Use this instead of the asset-only registration when the client owns root routing:

```ts
import { StaticPlugin } from '@setu-ts/static-plugin';

export const frontend = StaticPlugin({
  root: './build/client',
  fallback: 'index.html',
  cacheControl: (path) => path.endsWith('.html') ? 'no-cache' : 'public, max-age=3600',
});
```

## Behaviour the types do not show

- `urlPrefix` defaults to `/`, `index` to `index.html`; an empty `index` disables index lookup.
- The plugin mounts both GET and HEAD. A root wildcard cannot share its method and path with an SSR
  catch-all; mount assets at their own prefix.
- A folder without its closing slash redirects to the slash; a failed `If-Match` or
  `If-Unmodified-Since` answers 412.
- `contentTypes` maps extensions to types ahead of the built-in table.
- `fallback` is used only for a missing path whose Accept header explicitly names `text/html` with
  positive quality.
- A `cacheControl` callback gets the full request path, `urlPrefix` included; it may be async.
- A missing file answers 404; an unreadable one answers 500 and writes a log line.
- `etag`, `ranges` and `compressed` default to `true`; compression negotiates `.br`/`.gz` sidecars.
- `dotfiles` defaults to `false`: a path with a segment starting with a dot answers as missing, but
  a top-level `.well-known` does not count.
- `maxBufferBytes` defaults to 1048576 bytes; larger files stream when the filesystem supports it.
- A sidecar whose real path leaves `root` is ignored and the original served; such an index or
  fallback answers 404. Without `fs.realPath` only the lexical `..` check applies.
- Without a filesystem, no routes are mounted and the health indicator reports up with
  `data.fs: false`.

## Other options

- Without `cacheControl`, every file is revalidated, whatever its name. Set a long lifetime only for
  a folder whose names change with their content.
- `createStaticHandler` builds a handler; `StaticFilesService` is the service.
