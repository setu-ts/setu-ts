# @setu-ts/graphql-plugin

GraphQL plugin for the Setu-TS framework. Provides schema-first and code-first GraphQL support over
the kernel router.

## Features

- Schema-first construction (SDL + resolver map)
- Code-first construction (application-built schema)
- GraphQL-over-HTTP transport with media-type negotiation
- Bounded parse+validate document cache
- Error masking, query-depth limiting, introspection control
- GraphiQL UI for development
- Health indicator integration

## Installation

In a Setu project, `setu add graphql` records the plugin and `graphql` together. By hand, install
both — `graphql` is an optional peer, loaded on first use, that no package manager installs for you:

```bash
# npm
npm i @setu-ts/graphql-plugin graphql@^16.6.0

# Bun
bun add @setu-ts/graphql-plugin graphql@^16.6.0

# Deno
deno add npm:@setu-ts/graphql-plugin npm:graphql@^16.6.0

```

## Usage

Plugins are passed to
[`createApplication()`](https://github.com/setu-ts/setu-ts/blob/main/docs/getting-started.md) —
there is no `new Application()` / `app.use()` API.

### Schema-First

```typescript
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { GraphqlPlugin } from '@setu-ts/graphql-plugin';

const app = createApplication({
  plugins: [
    RuntimePlugin(),
    GraphqlPlugin({
      typeDefs: `
        type Query {
          hello(name: String!): String
        }
      `,
      resolvers: {
        Query: {
          hello: (_, { name }) => `Hello, ${name}!`,
        },
      },
    }),
  ],
});

await app.start({ port: 3000 });
```

### Code-First

```typescript
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { GraphqlPlugin } from '@setu-ts/graphql-plugin';
import { buildSchema } from 'graphql';

const schema = buildSchema(`
  type Query {
    hello(name: String!): String
  }
`);

const app = createApplication({
  plugins: [RuntimePlugin(), GraphqlPlugin({ schema })],
});

await app.start({ port: 3000 });
```

### Injecting Your Own graphql Module

If your application uses its own copy of `graphql`, inject it to avoid cross-copy issues:

```typescript
import { adaptGraphqlModule, GraphqlPlugin } from '@setu-ts/graphql-plugin';
import { buildSchema } from 'graphql';
import * as graphql from 'graphql';

GraphqlPlugin({
  schema: buildSchema('type Query { hello: String }'),
  graphqlModule: adaptGraphqlModule(graphql),
});
```

## Options

| Option               | Type                                              | Default    | Description                                                                                                                                                                                                                                                                                                                                                                                   |
| -------------------- | ------------------------------------------------- | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `typeDefs`           | `string`                                          | -          | SDL schema definition (schema-first mode)                                                                                                                                                                                                                                                                                                                                                     |
| `resolvers`          | `ResolverMap`                                     | -          | Resolver map (schema-first mode)                                                                                                                                                                                                                                                                                                                                                              |
| `schema`             | `GraphqlSchemaLike`                               | -          | Pre-built schema (code-first mode)                                                                                                                                                                                                                                                                                                                                                            |
| `path`               | `string`                                          | `/graphql` | Endpoint path                                                                                                                                                                                                                                                                                                                                                                                 |
| `graphiql`           | `boolean`                                         | see text   | Enable GraphiQL UI. Off when the runtime's `NODE_ENV` is `production`, on otherwise                                                                                                                                                                                                                                                                                                           |
| `introspection`      | `boolean`                                         | see text   | Enable schema introspection. Off when the runtime's `NODE_ENV` is `production`, on otherwise                                                                                                                                                                                                                                                                                                  |
| `maxDepth`           | `number`                                          | `10`       | Maximum query **depth** — nesting only, counted through fragment spreads; only fields add a level (0 to disable); a value that is not a non-negative integer is refused at registration                                                                                                                                                                                                       |
| `maxNodes`           | `number`                                          | `0`        | Maximum fields a document's **largest operation** may resolve, aliases counted separately and fragment spreads expanded at each site. `0` (the default) is unbounded                                                                                                                                                                                                                          |
| `maxTokens`          | `number`                                          | `15000`    | Maximum lexical tokens in a document, checked by the parser before validation; over the limit is answered like a parse error (status 400 under `application/graphql-response+json`, 200 with `errors` under `application/json`, an error message over WebSocket and SSE); a value that is not a non-negative integer is refused at registration. `0` disables it. Needs graphql 16.6 or newer |
| `maxNestingDepth`    | `number`                                          | `200`      | Maximum nesting of `{` and `[` in a document, and of objects and arrays in `variables` (the variables object itself is level 1), checked before parsing; a deeper request is answered like a parse error; a value that is not a non-negative integer is refused at registration. `0` disables                                                                                                 |
| `validationRules`    | `unknown[]`                                       | `[]`       | Additional validation rules                                                                                                                                                                                                                                                                                                                                                                   |
| `maskInternalErrors` | `boolean`                                         | `true`     | Mask internal server errors, and what a custom scalar threw; each masked error is logged at `error`                                                                                                                                                                                                                                                                                           |
| `formatError`        | `(error: unknown) => unknown \| Promise<unknown>` | -          | Custom error formatter applied after masking; may be asynchronous. When it fails, the client gets `Internal server error` and the failure is logged.                                                                                                                                                                                                                                          |
| `documentCacheSize`  | `number`                                          | `1000`     | Max cached documents (0 to disable)                                                                                                                                                                                                                                                                                                                                                           |
| `buildContext`       | `(input) => context`                              | -          | Custom context builder; gets `services`, plus `requestContext` and its `request` over HTTP and SSE, or `connection` over WebSocket                                                                                                                                                                                                                                                            |
| `rootValue`          | `unknown`                                         | -          | Root value for resolvers                                                                                                                                                                                                                                                                                                                                                                      |
| `graphqlModule`      | `GraphqlModuleLike`                               | -          | Injected graphql module; its `parse` must honour `maxTokens` or `maxLexicalTokens` (graphql 16.6+ reads one of them; the plugin passes both)                                                                                                                                                                                                                                                  |

A request's `operationName`, `variables` or `extensions` set to `null` counts as left out, and so
does an empty `variables=` or `extensions=` in a `GET` query. A value of the wrong type is refused
the same way over HTTP, SSE and WebSocket.

## Platform Notes

### Deno

The `graphql` package reads `process.env.NODE_ENV` at import time. If you run into permission
errors, add the `--allow-env` flag:

```bash
deno run --allow-env --allow-net main.ts
```

### Cloudflare Workers

Enable `nodejs_compat` in your `wrangler.toml`:

```toml
compatibility_date = "2024-09-23"
compatibility_flags = ["nodejs_compat"]
```

## Subscriptions

Subscriptions are **opt-in**. Without a `subscriptions` option no transport route is registered, and
`POST`/`GET /graphql` refuses a subscription operation with the error code
`SUBSCRIPTIONS_NOT_SUPPORTED_OVER_HTTP`: status `200` with `application/json`, and `400` when the
client asks for `application/graphql-response+json`.

```typescript
GraphqlPlugin({
  typeDefs,
  resolvers,
  subscriptions: {
    // WebSocket registers only when CAPABILITIES.WEBSOCKET is present and the
    // adapter can upgrade; otherwise the plugin logs a notice and carries on.
    websocket: {
      onConnect: (info) => {
        const token = info.connectionParams?.authorization;
        if (!isValid(token)) return false; // closes 4403: Forbidden
        info.data.set('user', userFor(token)); // read back by the resolver context
      },
    },
    sse: { heartbeatMs: 15_000 },
  },
});
```

Endpoints default to the GraphQL path plus `/ws` and `/stream`, so `path: '/api/graphql'` gives
`/api/graphql/ws` and `/api/graphql/stream`. Both transports take their timers from
`IRuntimeServices`, so `subscriptions` requires `CAPABILITIES.RUNTIME` and throws at registration
without it.

The WebSocket route inherits `WebSocketPlugin`'s handshake `Origin` check: a page on another site
cannot open `/graphql/ws` with the user's cookies (`403`), while the app's own pages and non-browser
clients connect as before. List a separate front-end origin in
`WebSocketPlugin({ allowedOrigins })`.

The GraphQL WebSocket route itself does not require Redis. If the application configures a Redis
backplane or Redis Streams broker, startup still needs that transport to connect; for a local test,
configure the in-process transport instead.

The SSE route takes the same requests as the HTTP one: a `POST` body must be `application/json`
(else a buffered `415`), and a mutation over `GET` is a buffered `405` with `Allow: POST`. Both are
answered before any stream opens; GraphQL request errors (parse, validation) still arrive inside the
stream, so a native `EventSource` can read them.

A schema-first subscription field takes a `{ subscribe, resolve? }` entry — `subscribe` returns the
async iterable, and graphql reads the event source from there:

```typescript
const resolvers: ResolverMap = {
  Subscription: {
    tick: {
      subscribe: () => tickStream(),
      resolve: (payload) => (payload as { tick: number }).tick,
    },
  },
};
```

A `subscribe` generator that waits for something is released only once that wait ends, so return an
iterator with its own `return()` when an event may never come, as in the next section.

At `app.stop()` every SSE stream ends with its `complete` frame and every source is released before
your databases close. The plugin waits at most one second for them, then logs how many are left.

### Subscriptions on more than one server

A subscriber sees only the events of its own server. To reach the subscribers of every server,
publish the event through
[`@setu-ts/messaging-plugin`](https://github.com/setu-ts/setu-ts/blob/main/packages/messaging-plugin/README.md)
and let each server receive its own copy with `fanOut: true`:

```typescript
import { CAPABILITIES, type IMessageBroker } from '@setu-ts/common';
import { type DefaultGraphqlContext, GraphqlPlugin } from '@setu-ts/graphql-plugin';
import { createApplication } from '@setu-ts/kernel';
import { MessagingPlugin, type MessagingPluginOptions } from '@setu-ts/messaging-plugin';
import { RuntimePlugin } from '@setu-ts/runtime';

type Order = { readonly id: string };

/** The subscribers connected to this server. */
const listeners = new Set<(order: Order) => void>();

function orders(): AsyncIterable<Order> {
  const waiting: Order[] = [];
  let wake: ((result: IteratorResult<Order>) => void) | undefined;
  const listener = (order: Order): void => {
    if (wake !== undefined) wake({ value: order, done: false });
    else if (waiting.length < 1_000) waiting.push(order); // a slow client misses the rest
    wake = undefined;
  };
  listeners.add(listener);
  const iterator: AsyncIterator<Order> = {
    next: () => {
      const order = waiting.shift();
      if (order !== undefined) return Promise.resolve({ value: order, done: false });
      return new Promise((resolve) => (wake = resolve));
    },
    return: () => {
      listeners.delete(listener);
      wake?.({ value: undefined, done: true });
      return Promise.resolve({ value: undefined, done: true });
    },
  };
  return { [Symbol.asyncIterator]: () => iterator };
}

export function createOrdersApp(messaging: MessagingPluginOptions) {
  return createApplication({
    plugins: [
      RuntimePlugin(),
      MessagingPlugin({
        ...messaging,
        subscriptions: [
          {
            topic: 'orders.placed',
            options: { fanOut: true },
            handler: (message) => {
              for (const listener of listeners) listener(message as Order);
            },
          },
        ],
      }),
      GraphqlPlugin({
        typeDefs: `
          type Order { id: ID! }
          type Query { ready: Boolean! }
          type Mutation { placeOrder(id: ID!): Order! }
          type Subscription { orderPlaced: Order! }
        `,
        resolvers: {
          Query: { ready: () => true },
          Mutation: {
            placeOrder: async (_source, args, context) => {
              const { services } = context as DefaultGraphqlContext;
              const order: Order = { id: String(args.id) };
              await services
                .get<IMessageBroker>(CAPABILITIES.MESSAGING)
                .publish('orders.placed', order);
              return order;
            },
          },
          Subscription: { orderPlaced: { subscribe: () => orders(), resolve: (order) => order } },
        },
        subscriptions: {},
      }),
    ],
  });
}

const app = createOrdersApp({ broker: 'redis-streams', url: 'redis://localhost:6379' });
```

The resolver only publishes: its own server receives a copy as well. The queue broker of Cloudflare
Workers has no `fanOut`.

### `onConnect` and a route guard cannot both authenticate the socket

<!-- version:history -->

`connectionParams` is the protocol's auth channel, and `onConnect` is where you read it — but
`onConnect` runs on `connection_init`, which is a message on an **already-open socket**. Since
0.1.0-alpha.9 every inbound request, upgrade included, runs the middleware pipeline BEFORE the
handshake, so a guard covering the `/graphql` prefix refuses `GET /graphql/ws` with `401` and
`onConnect` never runs. Following this section and a pipeline guard at the same time cannot work,
and the failure is silent from the client's side: an ordinary `401`, with nothing naming the
interaction.

Pick one:

- **Authenticate in `onConnect`** and keep the socket path out of the guard — scope the guard to the
  HTTP endpoint (`/graphql` exactly, not the prefix) or exclude `/graphql/ws`. This is the option a
  browser client usually needs, because a `WebSocket` constructor can set no headers, so
  `connectionParams` is the only credential channel it has.
- **Authenticate on the upgrade** and let the guard do the work, using a credential a browser CAN
  put on an upgrade — a cookie, via `auth-plugin`'s session strategy — or a header when the client
  is a server. `onConnect` then needs no token check, and `ctx.request.user` is already populated
  when the handshake is decided.

Do not read a guard's `401` on the socket path as a broken `onConnect`; it means the request never
reached the handshake.

## Resolver Context

The default context a resolver receives is `DefaultGraphqlContext`, and its shape is
**per-transport**:

- **HTTP** — `services` (the live, request-scoped registry) and `requestContext` are present;
  `user`/`tenant` are present when the request carried a principal or tenant.
- **WebSocket** — `services` and `connection` (a `GraphqlConnectionInfo`) are present;
  `requestContext` is **absent**, because the runtime closes the upgrade request once the handshake
  response is returned — a synthesized one would be dead by the time a resolver runs. The upgrade
  request's headers and query live on `connection.headers` and `connection.query`; identity set by
  your `onConnect` hook (`info.data.set('user', …)`) surfaces as `ctx.user`, and so does the user a
  guard signed in on the upgrade request, unless `onConnect` sets another.

`requestContext` is typed optional for exactly this reason: the compiler enforces the caveat.

The WebSocket route opts out of `websocket-plugin`'s shared heartbeat sweep, because that sweeper
sends a raw text frame a `graphql-transport-ws` client must answer by closing `4400`. Liveness on
this route is the protocol's own `ping`/`pong` via `subscriptions.websocket.heartbeatMs`. A client
that sends nothing for a whole interval after a `ping` is closed with `1001` and `Idle timeout`.

The SSE transport follows the graphql-sse protocol for distinct-connections mode: a GraphQL request
error is delivered inside the accepted event stream as a `next` event, not as a `400`, because a
`400` makes the user agent fail the connection and leaves native `EventSource` with nothing to read.

## Batching and Automatic Persisted Queries

Both are opt-in:

```typescript
GraphqlPlugin({
  typeDefs,
  resolvers,
  maxBatchSize: 25, // 0 (the default) keeps refusing an array body with 400
  apq: { ttlSeconds: 300 },
});
```

APQ stores documents under an `apq:` prefix in `CAPABILITIES.CACHE` when a cache store is
registered, and in a bounded in-process LRU otherwise. A submitted hash is **verified** against the
submitted document before it is persisted, so a shared store cannot be poisoned with a document
under another client's hash. When the cache store cannot take a document, the query still runs,
because the request carries it; the first failure in a row logs one `warn`. Hashing uses
`IRuntimeServices.subtle`, so `apq` requires `CAPABILITIES.RUNTIME`. `ttlSeconds` (default 300)
applies to the cache store only, and must be a finite number above 0, and `maxEntries` (default
1000, the in-process LRU's bound) a whole number of at least 1: any other value of either is refused
when the plugin registers. `apq: false` switches APQ off; omitting `apq` leaves it off.

## Security

<!-- version:history -->

- Query depth limiting is enabled by default (max 10 levels). **`maxDepth` bounds NESTING only** — a
  document can be two levels deep and still ask for a hundred thousand fields, because every alias
  is a separate field. `maxNodes` bounds that dimension by counting the fields a document resolves;
  it is **off by default**, so set it from the largest query your own clients issue. Neither option
  stands in for the other. Depth counts through fragment spreads, so a deep query cannot hide in
  fragments; inline fragments add no level; top-level `__schema`/`__type` introspection is not
  counted
- Documents are bounded at parse by `maxTokens` (15,000 by default) and `maxNestingDepth` (200
  levels of `{`/`[` by default), so an oversized or deeply nested document is refused before any
  validation rule runs. A document that still exhausts the engine's call stack during parse or
  validation is answered with `Document is too complex to process`, never a 500. The plugin needs
  graphql 16.6 or newer, and an injected `graphqlModule` must honour the parse limits
- Internal errors are masked by default — including errors raised inside a live subscription, which
  are masked by the same code path the HTTP transport uses
- Caller errors keep their meaning: a resolver that throws a 4xx `HttpError` (`notFound()`,
  `forbidden()`, …) or any error branded with `withHttpStatusHint` is answered with the hint's
  `detail` and an `extensions.code` — `400` `BAD_REQUEST`, `401` `UNAUTHENTICATED`, `403`
  `FORBIDDEN`, `404` `NOT_FOUND`, `409` `CONFLICT`, `422` `BAD_USER_INPUT`, `429`
  `TOO_MANY_REQUESTS`, any other 4xx `BAD_REQUEST` — on HTTP, SSE and WebSocket alike. Only the
  hint's `detail` is shown: for an `HttpError` that is the message it was built with, while any
  other branded error's own message is never shown. A 5xx stays masked
- Cross-site requests cannot run a mutation. Both POST routes require the `content-type` media type
  to equal `application/json` (parameters ignored) and answer anything else, a missing header
  included, `415` without reading the body — `text/plain; x=application/json` is a CORS simple
  request a substring test would accept. A mutation over `GET` is `405` on both `/graphql` and
  `/graphql/stream`, because a top-level navigation is a `GET` that carries `SameSite=Lax` cookies
- APQ verifies a submitted hash against the submitted document before persisting it
- GraphiQL and introspection are off when the runtime's `NODE_ENV` is `production`, and on anywhere
  else. An explicit `graphiql` or `introspection` always wins
- A request the client got wrong says why: a syntax error has the code `GRAPHQL_PARSE_FAILED`, a
  validation error `GRAPHQL_VALIDATION_FAILED`, and a variable or argument the schema refuses
  `BAD_USER_INPUT`, unless the error already has a code. With masking on, the text a custom scalar
  threw is left out. A resolver's own error stays masked
- Under a Content Security Policy with a nonce, the GraphiQL page writes the request's nonce on
  every `<script>`, `<style>` and stylesheet `<link>`. The nonce alone admits its scripts, with or
  without `'strict-dynamic'`. Do not add `https://unpkg.com` to `scriptSrc`: the policy covers every
  response, and unpkg serves any npm package, so an injected `<script src>` from it would then run
  on every page. The stylesheet also loads from unpkg, so it needs `styleNonce: true` or
  `https://unpkg.com` in `styleSrc`. Its fonts and images are `data:` URLs, so `fontSrc` and
  `imgSrc` must allow `data:` (`"'self' data:"`), or the browser refuses them
- The page loads `graphiql@4.1.2` with `react` and `react-dom@18.3.1`, each with a SHA-384
  `integrity` hash, so the browser refuses any file that differs from the published one. 4.1.2 is
  the last stable GraphiQL release with a browser (UMD) build: no stable 5.x or 6.x release
  publishes `graphiql.min.js`. Before 0.14.0 the page asked for the latest `graphiql`, which now
  resolves to 6.0.1, and failed to load
- The request body itself is bounded by `RuntimePlugin({ maxBodyBytes })`, not by this plugin — a
  document large enough to matter is refused before it is parsed, so `maxNodes` never sees it. Both
  HTTP transports report that refusal as **`413`** with `extensions.code: 'REQUEST_BODY_TOO_LARGE'`,
  distinct from the `400 INVALID_JSON` a body that was read and was not JSON still gets: a client
  told its JSON is bad re-sends the same oversized document, where one told its body is too large
  does not

## Response media type

The shared `Accept` parser ignores malformed quality values. The endpoint can send
`application/graphql-response+json` when the header explicitly names it with positive quality.
Otherwise it uses `application/json`, where a syntax or validation error, or a value the schema
refuses, answers `200` with its errors. A malformed request keeps its `400`, `405`, `413` or `415`
with either type. With `application/graphql-response+json` a request that never ran answers `400`: a
syntax or validation error, or a value the schema refuses.

## License

MIT

## Exports

| Export                        | Kind      |
| ----------------------------- | --------- |
| `adaptGraphqlModule`          | function  |
| `encodeSseComment`            | function  |
| `encodeSseComplete`           | function  |
| `extractPersistedQuery`       | function  |
| `graphiqlHtml`                | function  |
| `GraphqlPlugin`               | function  |
| `loadGraphqlModule`           | function  |
| `persistedQueryHash`          | function  |
| `GraphqlRuntimeLoadError`     | class     |
| `GraphqlSchemaError`          | class     |
| `GraphqlService`              | class     |
| `GRAPHQL_TRANSPORT_WS`        | const     |
| `AnySubscriptionResolver`     | interface |
| `DefaultGraphqlContext`       | interface |
| `GraphqlApqOptions`           | interface |
| `GraphqlCodeFirstOptions`     | interface |
| `GraphqlConnectionInfo`       | interface |
| `GraphqlContextInput`         | interface |
| `GraphqlExecutionResult`      | interface |
| `GraphqlFormattedError`       | interface |
| `GraphqlModuleLike`           | interface |
| `GraphqlOperationContext`     | interface |
| `GraphqlRequestParams`        | interface |
| `GraphqlScalarResolver`       | interface |
| `GraphqlScalarTypeLike`       | interface |
| `GraphqlSchemaFirstOptions`   | interface |
| `GraphqlSchemaLike`           | interface |
| `GraphqlSseTransportOptions`  | interface |
| `GraphqlSubscriptionsOptions` | interface |
| `GraphqlWsTransportOptions`   | interface |
| `IApqResolver`                | interface |
| `IGraphqlService`             | interface |
| `SubscriptionResolver`        | interface |
| `AnyFieldResolver`            | type      |
| `ApqResolveResult`            | type      |
| `FieldResolver`               | type      |
| `GraphqlPluginOptions`        | type      |
| `GraphqlSubscriptionOutcome`  | type      |
| `ResolverMap`                 | type      |
| `TypeResolverMap`             | type      |

Generated from the package barrel by `pnpm run docs:exports`; `pnpm run check:docs` fails when it
drifts.

## Full API

Every export and option is documented in
[PUBLIC_API.md](https://github.com/setu-ts/setu-ts/blob/main/PUBLIC_API.md#graphql-setu-tsgraphql-plugin).
