# @setu-ts/localization-plugin

Message catalogues per locale, request locale resolution, and one formatter shared by the server and
the browser.

## Overview

- `LocalizationPlugin` registers an `ILocalizer` under `CAPABILITIES.LOCALIZATION` and validates
  every catalogue at startup, so a missing translation fails `register()` rather than a request.
- A middleware at priority 45 resolves each request's locale — query parameter, cookie,
  `Accept-Language`, a tenant default, then the default — and writes it to `ctx.request.locale`.
  Every candidate is matched against your supported locales only.
- `localizerFor(ctx)` returns the localizer for that locale. Other plugins resolve the same contract
  without importing this package.
- The formatter and locale negotiation also ship as the import-free subpath
  `@setu-ts/localization-plugin/format`, so a hydrated component or an SDK client formats with the
  same code the server used. A browser imports that subpath only; the package root is the server
  plugin.

Zero npm dependencies: plurals, numbers and dates come from the platform's `Intl`.

## Installation

```bash
npm install @setu-ts/localization-plugin
# Deno: deno add npm:@setu-ts/localization-plugin
```

## Usage

```typescript
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { LocalizationPlugin, localizerFor } from '@setu-ts/localization-plugin';

const app = createApplication({
  plugins: [
    RuntimePlugin(),
    LocalizationPlugin({
      supportedLocales: ['en', 'de'], // the first entry is the default
      catalogues: {
        en: { greeting: 'Hello {name}', items: { one: '{count} item', other: '{count} items' } },
        de: {
          greeting: 'Hallo {name}',
          items: { one: '{count} Artikel', other: '{count} Artikel' },
        },
      },
    }),
  ],
});

app.router.get('/hello/:name', (ctx) => {
  const { t } = localizerFor(ctx);
  return ctx.response.text(
    `${t('greeting', { name: ctx.params.name })} — ${t('items', { count: 3 })}`,
  );
});

await app.start({ port: 3000 });
```

`curl -H 'accept-language: de-AT' localhost:3000/hello/Ada` answers `Hallo Ada — 3 Artikel`, with
`Content-Language: de`.

## Catalogues

A catalogue maps a flat key to a message. A message is a string with `{name}` placeholders, or a
plural record keyed by CLDR category (`zero`, `one`, `two`, `few`, `many`, `other`) with `other`
required. The form is chosen with `Intl.PluralRules(locale).select(count)`, so a plural message
needs a numeric `count`:

- `zero` is selected only where the locale's rules produce it (Arabic, Latvian, …). In English,
  `count: 0` selects `other` — write `{ one: '{count} item', other: '{count} items' }`, not a `zero`
  form, unless you special-case zero yourself.
- A form the message lacks falls back to `other`, and the start warns about it.

Validation at `register()` refuses, by name: a malformed or unknown locale tag (`Intl` would
otherwise silently format it in the runtime's default locale), a catalogue for a locale you did not
list, a default locale with no catalogue, a malformed message, and a supported locale missing keys
the default locale defines. Set `allowPartialCatalogues: true` to accept the last one with a single
warning per locale; the default locale's message is then served for the missing keys — formatted in
the REQUEST's locale, so its numbers and dates follow the reader's conventions, exactly as a browser
formatting the served catalogue does.

Two mistakes are logged as a warning at the start, with the keys: a placeholder the default locale's
message does not have (`{nmae}`), and a plural form the language uses and the message lacks, such as
`few` in Polish.

Catalogues kept outside the code load once through a source, still validated the same way:

```typescript
import { LocalizationPlugin } from '@setu-ts/localization-plugin';
import type { IMessageSource } from '@setu-ts/localization-plugin';

declare const kv: { get(key: string): Promise<string | null> };

const source: IMessageSource = {
  name: 'kv',
  load: async () => JSON.parse((await kv.get('catalogues')) ?? '{}'),
};

LocalizationPlugin({ supportedLocales: ['en', 'de'], source });
```

## How the locale is resolved

The middleware tries, in order, the first source that selects a supported locale:

1. the `locale` query parameter (`middleware.query`, `false` disables it);
2. the `setu_locale` cookie (`middleware.cookie`, `false` disables it);
3. `Accept-Language` — q-values honoured, and a `*` range selecting the first supported locale the
   client did not exclude with `q=0` (so `en;q=0, *` never selects `en`). When every locale is
   excluded the chain continues: the plugin never answers `406`;
4. `tenantLocale(tenant)`, when configured and a tenant is resolved — the tenancy middleware runs at
   40, before this one at 45;
5. the default locale.

Each source matches in this order:

1. the exact tag;
2. a shorter one in the same script (`de-AT` finds `de`);
3. another supported locale of the same language and script: `en-GB` finds `en-US`, `pt` finds
   `pt-BR`, and `zh-TW` finds `zh-Hant` but not `zh-Hans`. Of several, the one the visitor also
   lists, then the one for the same region, then your first;
4. a shorter one in another script.

To choose otherwise, set the locale yourself with `replaceLocale`.

A signed-in user's saved preference is not a source here, because session (260) and authentication
(300) run later. Apply it with `replaceLocale(ctx.request, tag)` once you know the user;
`Content-Language` follows, because it is written after the handler returns.

The `Accept-Language` parse is bounded before any work: the value is cut to 1024 characters before
it is split, at most 16 ranges are read, and a range longer than 35 characters is dropped. The same
35-character cap applies to the query parameter and the cookie, and a configured locale longer than
that is refused at startup, since no client could select it. A malformed tag is "no match", never an
error. Client text never selects a locale you did not configure, and it never reaches a response
header.

The operational paths `/live`, `/ready`, `/health`, `/metrics`, `/openapi.json` and `/docs` are
skipped (`middleware.exclude`, `[]` disables). A reader running before priority 45 — or on an
excluded path — sees `ctx.request.locale` as `undefined`, and `localizerFor` answers the default
locale.

`ctx.request.locale` accepts one implicit write per request, like `user` and `tenant`; a second
plain assignment throws. Use `replaceLocale` for a deliberate change.

## Reading the locale in a decorated handler

With `@setu-ts/decorator-plugin`, the resolved locale and the request's localizer travel as custom
parameters: a `Custom(name)` source reads whatever resolver the application registers under the same
name, so a handler asks for its locale instead of reading `ctx.request` itself:

```typescript
import {
  Controller,
  Custom,
  Get,
  Params,
  registerParameterResolver,
} from '@setu-ts/decorator-plugin';
import { localizerFor } from '@setu-ts/localization-plugin';
import type { IRequestContext, ILocalizer } from '@setu-ts/common';

// The resolved locale: `undefined` on an excluded path or before priority 45.
registerParameterResolver('locale', (ctx: IRequestContext) => ctx.request.locale);
export const Locale = () => Custom<string | undefined>('locale');

// The request's localizer: `localizerFor` answers the default locale when the
// locale is absent, so this parameter is always a localizer.
registerParameterResolver('localizer', (ctx: IRequestContext) => localizerFor(ctx));
export const Localizer = () => Custom<ILocalizer>('localizer');

@Controller('/greetings')
export class GreetingController {
  @Get()
  @Params(Locale(), Localizer())
  greet(locale: string | undefined, localizer: ILocalizer) {
    return { locale, greeting: localizer.t('greeting') };
  }
}
```

The resolvers are registered once at module scope; each runs per request, when the decorator plugin
binds the handler's arguments. `localizerFor` throws only when no `CAPABILITIES.LOCALIZATION`
provider is registered — the plugin's own registration is what supplies it.

## Response headers

Every governed response carries `Vary: Accept-Language`, plus `Cookie` while the cookie source is
enabled. Both are unconditional, because the response varies by those headers whether or not they
won on this request. `Vary: Cookie` is correct and has a real cost: most CDNs treat it as
effectively uncacheable. If you want edge caching, set `middleware: { cookie: false }` and let users
choose through the query parameter or a path instead.

`Content-Language` carries the final locale after `next()` resolves, unless already set. A
non-throwing refusal inside priority 45 carries it too: a guard's `401`/`403`, a route middleware
calling `respondWithError`, or the catalogue route's `404`. A thrown error skips that write when
`errorHandler` is outside priority 45, as its documentation instructs. A refusal before priority 45
(such as the required-tenant rejection at 40) never enters locale middleware and carries none.

## Caching

`@setu-ts/cache-plugin` keys on the resolved locale by default, the way it keys on the tenant, so
one locale's cached body is never served to another. That holds wherever the cache runs AFTER the
locale is final:

- a route-level `cacheMiddleware` always does — route middleware runs after every global one;
- a global `cacheMiddleware` must have a higher priority number than the locale middleware — 45 by
  default, or whatever `middleware.priority` is set to (as it must already sit above 40 for the
  tenant);
- when the locale middleware runs per route instead (`middleware.enabled: false`), a global cache
  runs before it, so put the cache on that route, listed after `localeMiddleware`;
- a `replaceLocale` override is reflected only when it runs before the cache lookup — in global
  middleware, not inside the handler. A route that changes the locale in its handler must not be
  response-cached: a stored response is served before the handler can change the locale.

A response whose locale changed after the lookup is not stored (since 0.15.0). A cache that runs
before the locale middleware therefore stores nothing for the paths that middleware covers.

`@setu-ts/cloudflare-plugin`'s `cacheApiMiddleware` keys on a URL, which the platform matches with
no request headers — `Vary` cannot separate its entries — so its default key carries the resolved
locale as a `setu-cache-locale` parameter (on the key, never the request), under the same conditions
as above — running after the locale middleware, and not reflecting a handler-time `replaceLocale`. A
custom `key` replaces that and must include `ctx.request.locale` itself: build it with
`cacheApiKey`, or responses with `Vary: Accept-Language` are not stored.

`Vary` protects the caches you do not configure: browsers, proxies and CDNs that honour it.

## The page's language and direction

Write the resolved locale on the page, so browsers and screen readers read it correctly, and `dir`
for a language written from right to left:

```typescript
import { html } from 'hono/html';
import type { IRequestContext } from '@setu-ts/common';
import { localizerFor } from '@setu-ts/localization-plugin';

const RIGHT_TO_LEFT = new Set(['ar', 'fa', 'he', 'ur']);

export function layout(ctx: IRequestContext, content: string) {
  const { locale } = localizerFor(ctx);
  const dir = RIGHT_TO_LEFT.has(new Intl.Locale(locale).language) ? 'rtl' : 'ltr';
  return html`<html lang="${locale}" dir="${dir}"><body>${content}</body></html>`;
}
```

The layout `setu add view` writes takes both as `lang` and `dir`; pass them from the controller.

## Translating validation errors

The error texts of `ValidationPlugin` stay in the language of the schema. Its `errorFormat` option
also takes a function, which receives the issues and the request context: build the answer there
with `localizerFor(ctx).t(...)`.

## Rendering paths

### Server-rendered views

A component receives finished strings as props; the rendering runtime escapes them.

```typescript
import { html } from 'hono/html';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { renderView, ViewPlugin } from '@setu-ts/view-plugin';
import { LocalizationPlugin, localizerFor } from '@setu-ts/localization-plugin';

const Cart = (props: { readonly title: string; readonly summary: string }) =>
  html`
    <h1>${props.title}</h1>
    <p>${props.summary}</p>
  `;

const app = createApplication({
  plugins: [
    RuntimePlugin(),
    ViewPlugin({ engine: 'hono-html' }),
    LocalizationPlugin({
      supportedLocales: ['en'],
      catalogues: {
        en: { cart: 'Cart', summary: { one: '{count} item', other: '{count} items' } },
      },
    }),
  ],
});

app.router.get('/cart', (ctx) => {
  const { t } = localizerFor(ctx);
  return renderView(ctx, Cart, { title: t('cart'), summary: t('summary', { count: 2 }) });
});
```

### React Router (SSR and hydration)

A loader does not see the kernel's request context, so hand it the request's localizer through an
application-declared context key:

```typescript
import { contextKeyFor, ReactRouterPlugin } from '@setu-ts/react-router-plugin';
import type { RouterLoadContext } from '@setu-ts/react-router-plugin';
import type { ILocalizer } from '@setu-ts/common';
import { localizerFor } from '@setu-ts/localization-plugin';

// app/server/context-keys.server.ts
export const localizerContext = contextKeyFor<ILocalizer | null>('app.localizer', null);

// setu.config.ts
export const ssr = ReactRouterPlugin({
  serverBuildPath: new URL('./build/server/index.js', import.meta.url).href,
  populateLoadContext: (ctx, context) => context.set(localizerContext, localizerFor(ctx)),
});

// app/routes/cart.tsx
export function loader({ context }: { context: RouterLoadContext }) {
  const localizer = context.get(localizerContext);
  return { locale: localizer?.locale ?? 'en', title: localizer?.t('cart') ?? 'Cart' };
}
```

Strings formatted in the loader need nothing on the client. A hydrated component that formats
runtime values itself fetches its locale's catalogue (below) and calls the shared formatter.

### Browser and SDK clients

Expose the catalogues and format with the subpath, which imports nothing at runtime:

```typescript
import { LocalizationPlugin } from '@setu-ts/localization-plugin';

LocalizationPlugin({
  supportedLocales: ['en', 'de'],
  catalogues: { en: { greeting: 'Hello {name}' }, de: { greeting: 'Hallo {name}' } },
  exposeCatalogues: { basePath: '/i18n' }, // GET /i18n/de → { locale, messages }
  timeZone: 'Europe/Berlin',
});
```

```typescript
import { format, negotiateLocale } from '@setu-ts/localization-plugin/format';
import type { MessageCatalogue } from '@setu-ts/common';

const supported = ['en', 'de'];
const locale = negotiateLocale(navigator.languages, supported) ?? 'en';
const { messages } = await (await fetch(`/i18n/${locale}`)).json() as {
  readonly messages: MessageCatalogue;
};

const greeting = messages.greeting;
const text = greeting === undefined ? '' : format(greeting, { name: 'Ada' }, locale, {
  timeZone: 'Europe/Berlin',
});
```

The route serves only supported locales, each overlaid on the default locale's messages so a partial
catalogue falls back exactly as `t()` does. Anything else is a `404` with a fixed detail. Its
default `Cache-Control` is `private, max-age=3600`: browser-cached, never shared, because a session
with `rolling` or `idleTimeoutMs` refreshes its cookie on every response and a shared cache must not
store that. Set `cacheControl: 'public, max-age=3600'` when no session cookie reaches the route.

`keyPrefixes` must be dense: sparse arrays throw `TypeError`. The route validates and freezes a
copy. `keyPrefixes` limits what the route serves to the keys a browser page needs:
`exposeCatalogues: { basePath: '/i18n', keyPrefixes: ['page.', 'form.'] }` serves only keys that
start with one of the prefixes, so server-only text stays on the server. It must be a non-empty
array of non-empty strings; anything else throws when the plugin is created.

## Formatting

Numbers use `Intl.NumberFormat(locale)` defaults; dates use `Intl.DateTimeFormat(locale)` defaults
plus the configured `timeZone`. `{id:plain}` prints a number without grouping, for an order number
or a year: `Order 1234567`, not `Order 1,234,567`. There is no currency, percent or `dateStyle`
option. Format those values with `Intl` yourself and pass the resulting string:

```typescript
import { format } from '@setu-ts/localization-plugin/format';

const price = new Intl.NumberFormat('de', { style: 'currency', currency: 'EUR' }).format(19.95);
const label = format('Total: {price}', { price }, 'de');
```

`{name}` is replaced by `values[name]`: a number with `Intl.NumberFormat`, a `Date` with
`Intl.DateTimeFormat`, a string verbatim, `null`/`undefined` as nothing. A placeholder with no value
is left as written.

**The formatter escapes nothing.** It substitutes text; the renderer escapes it. An `html` template
or JSX escapes the result, a hand-written string concatenated into HTML does not — the same rule as
for `IViewEngine.render`.

**Shared code, not identical output.** The server and the browser run the same formatter, but `Intl`
output depends on each runtime's locale data, and a `Date` formats in the runtime's own time zone
unless one is given. Set the plugin's `timeZone` and pass the same value to `format` in the browser
when dates must agree.

## Missing keys

`t()` for a key no catalogue defines answers the key itself and logs one warning per key, so a
translation gap never fails a request. At most 256 distinct keys are tracked. Set
`onMissing: 'throw'` in tests and CI to fail loudly instead.

## Options

| Option                   | Default         | Description                                                                                                                                                            |
| ------------------------ | --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `supportedLocales`       | —               | BCP 47 tags; the first is the default. Required.                                                                                                                       |
| `catalogues`             | —               | Catalogues keyed by tag. Exactly one of this and `source`.                                                                                                             |
| `source`                 | —               | An `IMessageSource` loaded once at `register()`.                                                                                                                       |
| `allowPartialCatalogues` | `false`         | Accept locales missing default keys, with one warning each.                                                                                                            |
| `onMissing`              | `'key'`         | `'throw'` throws `MissingMessageError` for an unknown key.                                                                                                             |
| `timeZone`               | runtime zone    | IANA zone `Date` values are formatted in; validated at startup.                                                                                                        |
| `tenantLocale`           | —               | `(tenant) => tag`, consulted after `Accept-Language`. It may answer with a promise; `null` and `undefined` mean no tenant default.                                     |
| `middleware.enabled`     | `true`          | `false` registers no global middleware; use `localeMiddleware`.                                                                                                        |
| `middleware.priority`    | `45`            | After tenant (40), before logging (100).                                                                                                                               |
| `middleware.query`       | `'locale'`      | Query parameter source; `false` disables it.                                                                                                                           |
| `middleware.cookie`      | `'setu_locale'` | Cookie source; `false` disables it and drops `Cookie` from `Vary`.                                                                                                     |
| `middleware.exclude`     | six probe paths | Paths skipped entirely; `[]` disables exclusion.                                                                                                                       |
| `exposeCatalogues`       | off             | `{ basePath, cacheControl?, keyPrefixes? }` serves `GET <basePath>/:locale`; `cacheControl` defaults to `private, max-age=3600`; `keyPrefixes` limits the served keys. |

## Health Indicator

The plugin registers a `localization` indicator reporting the supported locale count, the default
locale and the catalogue source. It is always `up`: after `register()` there is no backend to probe.

## Exports

### `@setu-ts/localization-plugin`

| Export                      | Kind      |
| --------------------------- | --------- |
| `localeMiddleware`          | function  |
| `LocalizationPlugin`        | function  |
| `localizerFor`              | function  |
| `MissingMessageError`       | class     |
| `MissingPluralCountError`   | class     |
| `UnsupportedLocaleError`    | class     |
| `IMessageSource`            | interface |
| `LocaleMiddlewareOptions`   | interface |
| `LocalizationPluginOptions` | type      |

### `@setu-ts/localization-plugin/format`

| Export                | Kind      |
| --------------------- | --------- |
| `format`              | function  |
| `negotiateLocale`     | function  |
| `parseAcceptLanguage` | function  |
| `AcceptLanguage`      | interface |
| `FormatOptions`       | interface |
| `FormatValues`        | type      |

Generated from the package barrel by `pnpm run docs:exports`; `pnpm run check:docs` fails when it
drifts.

## Full API

Every export and option is documented in
[PUBLIC_API.md](https://github.com/setu-ts/setu-ts/blob/main/PUBLIC_API.md#localization-plugin-setu-tslocalization-plugin).
