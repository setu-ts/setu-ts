# @setu-ts/view-plugin

Server-rendered HTML as a capability: register a view engine, name a component, answer with markup
the application did not concatenate by hand.

## Overview

- Views are named **by reference** — a component the application already has, never a path. There is
  no view resolver, no views directory, and no filesystem lookup, which is what makes the capability
  Workers-portable by construction.
- Two zero-new-dependency arms: `'hono-jsx'` (default, JSX components) and `'hono-html'` (the `html`
  tagged template, usable in a plain `.ts` file), plus a `'custom'` arm for any engine that adapts
  its templates to `Component<P>` functions.
- Two entry points, one implementation: `@Render(Component)` for the class-based style, the free
  `renderView(ctx, Component, props)` for the functional default. Both resolve the SAME engine under
  `CAPABILITIES.VIEW` and answer through `IResponse.html(...)` (`text/html; charset=utf-8`).

## Installation

`setu add view` writes the dependency and JSX setup below. For styling and the Workers limit, see
[styling server-rendered views](https://github.com/setu-ts/setu-ts/blob/main/docs/mvc.md#styling-server-rendered-views).

```bash
npm install @setu-ts/view-plugin hono@5
# Deno: deno add npm:@setu-ts/view-plugin npm:hono@5
```

**Declare `hono` directly.** The default `'hono-jsx'` arm compiles JSX through
`hono/jsx/jsx-runtime`, and the `'hono-html'` arm's components import `hono/html` — both resolved by
the application's own compiler, not by this package. This package depends on `hono`, so a hoisting
installer (npm, Bun) happens to make it resolvable; pnpm's strict layout and a Deno import map do
not, and `hono/jsx/jsx-runtime` fails to resolve on the first component. Add the JSX transform to
the application manifest alongside it:

```json
{
  "compilerOptions": {
    "jsx": "react-jsx",
    "jsxImportSource": "hono/jsx"
  }
}
```

A project using only the `'hono-html'` arm needs `hono` but neither compiler option.

## Usage

Register the plugin, then render from a route:

```typescript
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { ViewPlugin } from '@setu-ts/view-plugin';

const app = createApplication({
  plugins: [RuntimePlugin(), ViewPlugin()],
});

await app.start({ port: 3000 });
```

A functional route renders a component and answers HTML:

```tsx
import type { IRequestContext } from '@setu-ts/common';
import { renderView } from '@setu-ts/view-plugin';

const UserList = (props: { readonly users: readonly string[] }) => (
  <ul>{props.users.map((user) => <li>{user}</li>)}</ul>
);

export function usersRoute(ctx: IRequestContext) {
  return renderView(ctx, UserList, { users: ['ada', 'grace'] });
}
```

The class-based style attaches the component to the route; the handler returns the component's
PROPS, and the framework answers with the rendered markup — never JSON:

```tsx
import { Controller, Get, Render } from '@setu-ts/decorator-plugin';

const UserList = (props: { readonly users: readonly string[] }) => (
  <ul>{props.users.map((user) => <li>{user}</li>)}</ul>
);

@Controller('/pages')
class PagesController {
  @Render(UserList)
  @Get('/users')
  users() {
    return { users: ['ada', 'grace'] };
  }
}
```

Components are JSX, so their module is `.tsx` and the application manifest declares `jsx` /
`jsxImportSource` and depends on `hono` (see [Installation](#installation)) — the controller itself
may stay `.ts` and import them. If you would rather not add a JSX toolchain at all,
`ViewPlugin({ engine: 'hono-html' })` takes components written with hono's `html` tagged template in
a plain `.ts` file:

```typescript
import { html } from 'hono/html';

const UserList = (props: { readonly users: readonly string[] }) =>
  html`<ul>${props.users.map((user) => html`<li>${user}</li>`)}</ul>`;
```

Both escape every interpolation, and the same engine renders both — the arm names the authoring
mode, not a rendering strategy. What is NOT safe is a plain template literal: it is a `string`, so
it is returned unchanged and nothing escapes it (see [Escaping](#escaping)).

`@Render` type-checks the handler's return against the component's props: a wrong props bag is a
compile error naming the mismatch — strictly stronger than a by-name template checked against
nothing. A rendered route whose application registers no `CAPABILITIES.VIEW` provider fails at
`register()`, naming the controller, the handler and both remedies. The check is per route, so an
application with no rendered route needs no view plugin.

## Options

`ViewPluginOptions` is a union discriminated on `engine`, so a missing per-arm field is a compile
error rather than a startup throw:

| Option   | Type          | Default      | Description                                                                               |
| -------- | ------------- | ------------ | ----------------------------------------------------------------------------------------- |
| `engine` | `'hono-jsx'`  | `'hono-jsx'` | Components are JSX functions. The application manifest declares `jsx` / `jsxImportSource` |
| `engine` | `'hono-html'` | —            | Components return an `html` tagged template; works in a plain `.ts` file                  |
| `engine` | `'custom'`    | —            | Requires `view`; the supplied engine is registered verbatim                               |
| `view`   | `IViewEngine` | —            | `'custom'` arm only — the application's own engine                                        |

`engine` is one of `'hono-jsx'`, `'hono-html'` or `'custom'`; another value is refused when
`ViewPlugin()` is called. With `'custom'`, `view.render` must be a function.

Both values name the **authoring mode** — which import your components use — not a rendering
strategy. One engine serves both, because escaping belongs to the rendering runtime; the selected
mode is reported by the `view` health indicator.

### Rendering nothing

A top-level return follows the rendering runtime's own rules, so the usual conditional idiom works
unchanged:

```typescript
// Renders the banner when `show`, and nothing at all when not.
const Banner = (props: { readonly show: boolean }) =>
  props.show && `<div class="banner">Sale</div>`;
```

`null`, `false`, `true` and `''` render as the empty string; `0` renders as `0`. `undefined` is
refused with `ViewRenderError` — it is almost always a missing `return`, so serving an empty page
for it would hide the mistake.

### Returning a list

A component may return a list, for example `(p) => p.users.map((user) => <li>{user}</li>)`. It
renders like the same list inside `<>…</>`: text is escaped, markup is kept, and nothing is put
between the items. For ready-made HTML in the list, use `raw()`.

A function, or an object without its own `toString()`, is refused with `ViewRenderError`.

## Escaping

Escaping is ON through both default arms, and no escaping logic lives in this package — the JSX
runtime and the `html` tagged template do it. The documented opt-out is hono's own `raw()`,
re-exported from this package's barrel so an application does not import hono directly:

**The escaping is the runtime's, not this package's — a plain string component gets none.**
`Component<P>` is structural, so `(props) => string` is valid and its output is returned unchanged.
That is right for a by-name engine whose compiled template already escaped, and an XSS hole for a
hand-written literal like `` (p) => `<p>${p.name}</p>` ``. Write views with JSX or the `html` tag.

```typescript
import { html } from 'hono/html';
import { raw } from '@setu-ts/view-plugin';

// UNCHECKED-EXEMPT: this fence IS the opt-out's documentation — raw() is the
// feature being shown, and the probe's raw() stub hides exactly what it must.
const Snippet = (props: { readonly markup: string }) => html`<div>${raw(props.markup)}</div>`;
```

### Data for a script

`scriptData(value)` writes a value into a `<script>`. The script reads back the same value, whatever
characters it holds:

```typescript
import { html } from 'hono/html';
import { scriptData } from '@setu-ts/view-plugin';

const Cart = (props: { readonly items: readonly string[] }) =>
  html`<script>const items = ${scriptData(props.items)};</script>`;
```

- Use it only inside a `<script>`. In an attribute, write `JSON.stringify(value)` and let the view
  escape it.
- Use it instead of `raw(JSON.stringify(value))`, which does not fit data into a script safely.
- `undefined`, a function and a symbol have no JSON form and throw a `TypeError`.

### URL schemes

The boundary has one exception-shaped hole worth naming: **escaping protects HTML structure, not URL
schemes.** A `javascript:alert(1)` carries none of the characters the escape pass rewrites, so it
survives both arms intact and executes when the link is clicked. This is a difference between
rendering runtimes — React's server renderer rewrites the same attribute, hono's passes it through —
so a correct-for-React mental model is wrong here. The remedy is application-side: validate a
user-supplied URL's scheme (`http:` / `https:`) before it reaches an `href`, `src` or `action`, and
keep a CSP without `'unsafe-inline'` as the defence in depth. The full worked example and the
repository's own check live in
[docs/mvc.md](https://github.com/setu-ts/setu-ts/blob/main/docs/mvc.md#escaping-protects-html-structure-not-url-schemes).

## Suspense is refused, not served as a fallback

Rendering buffers to a string. A tree holding a pending `<Suspense>` boundary would silently serve
only the fallback — with a `200` and no error — so the engine refuses it by name with
`UnresolvedSuspenseError`, pointing at the deferred streaming milestone. An async component WITHOUT
`Suspense` renders clean; only the boundary is refused. The remedy today is to move the boundary out
of the rendered tree.

## Layouts are components

A full-document layout is an ordinary component taking `children` and emits its own
`<!DOCTYPE html>` before `<html>`. In TSX, wrap them in a fragment:
`<>{raw('<!DOCTYPE html>')}<html>...</html></>`, importing `raw` from `@setu-ts/view-plugin`.
`setu add view` emits that prefix. `renderView` and `@Render` pass the engine's output unchanged, so
partials and mail rendering remain free of a forced doctype. There is deliberately no plugin-level
`layout` option: it would wrap every render, including the HTMX-style fragments and partial
responses `IResponse.html` already serves, where a full document is the wrong answer.

## Health Indicator

The plugin registers a `view` indicator reporting the selected engine. It is always `up` — rendering
is stateless and touches no backend, and a probe must not fabricate reachability it cannot observe.

## Exports

| Export                    | Kind     |
| ------------------------- | -------- |
| `renderView`              | function |
| `scriptData`              | function |
| `ViewPlugin`              | function |
| `UnresolvedSuspenseError` | class    |
| `ViewRenderError`         | class    |
| `raw`                     | const    |
| `ViewPluginOptions`       | type     |

Generated from the package barrel by `pnpm run docs:exports`; `pnpm run check:docs` fails when it
drifts.

## Full API

Every export and option is documented in
[PUBLIC_API.md](https://github.com/setu-ts/setu-ts/blob/main/PUBLIC_API.md#view-plugin-setu-tsview-plugin).
