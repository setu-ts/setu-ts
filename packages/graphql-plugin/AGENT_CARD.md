# @setu-ts/graphql-plugin — queries and mutations over HTTP

**Add it:** `setu add graphql` adds the peer and prints config registration. Provides
`CAPABILITIES.GRAPHQL` (`IGraphqlService`).

## Serve a schema with application services

```ts
import { GraphqlPlugin } from '@setu-ts/graphql-plugin';
import type { DefaultGraphqlContext, FieldResolver } from '@setu-ts/graphql-plugin';
import { CAPABILITIES } from '@setu-ts/common';
import type { IConfig } from '@setu-ts/common';

const greeting: FieldResolver<unknown, DefaultGraphqlContext, { name: string }> =
  (_source, args, context) =>
    `${context.services.get<IConfig>(CAPABILITIES.CONFIG).get('GREETING', { default: 'Hello' })} ${args.name}`;

export const graphql = GraphqlPlugin({
  typeDefs: 'type Query { greeting(name: String!): String! }',
  resolvers: { Query: { greeting } },
  maxNodes: 500,
});
```

## Execute a query inside a handler

```ts
import { CAPABILITIES } from '@setu-ts/common';
import type { IGraphqlService } from '@setu-ts/common';

const graphql = ctx.services.get<IGraphqlService>(CAPABILITIES.GRAPHQL);
const outcome = await graphql.execute({ query: '{ greeting(name: "Ada") }' }, ctx);
ctx.response.status(outcome.status).json(outcome.result);
```

## Behaviour the types do not show

- Opt into `application/graphql-response+json` with an explicit positive-quality Accept range.
- The HTTP path defaults to `/graphql`. `graphiql` and `introspection` are off by default in
  production, on elsewhere.
- Subscriptions reach one server; the README shows `fanOut` messaging for several.
- Set maxDepth (10 default), maxNodes (0 default), maxTokens (15000) and maxNestingDepth (200) to
  bound work. 0 disables a limit.
- `maskInternalErrors` defaults true.
- `documentCacheSize` defaults to 1000; `0` disables document caching.
- Default resolver context contains `services`; HTTP requests also supply `requestContext`, `user`
  and `tenant`. Resolve services there after startup.

## Other options

- Use `schema` instead of `typeDefs` plus `resolvers` for a pre-built schema.
- `subscriptions` configures websocket/SSE. Resolvers define subscribe and optional resolve. Set
  `onConnect` to refuse WebSocket clients by returning `false`. `apq: false` switches APQ off; `apq`
  takes ttlSeconds and maxEntries. `maxBatchSize` enables batching.
- `buildContext`, `formatError`, `validationRules` and `rootValue` customize execution.
  `formatError` may be asynchronous; when it fails, the client gets `Internal server error`.
  `buildContext` gets `services`, plus `requestContext` and `request` over HTTP/SSE or `connection`
  over WebSocket.
