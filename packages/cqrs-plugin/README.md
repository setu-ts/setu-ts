# @setu-ts/cqrs-plugin

Command Query Responsibility Segregation. Registers an `ICqrsFacade` under `CAPABILITIES.CQRS`
(`'cqrs'`), exposing a `commandBus` and a `queryBus`.

Both buses share one request pipeline, so a behavior registered once applies to commands and queries
alike.

## Installation

```bash
npm install @setu-ts/cqrs-plugin
# Deno: deno add npm:@setu-ts/cqrs-plugin
```

```typescript
import { CqrsPlugin } from '@setu-ts/cqrs-plugin';
```

## Usage

```typescript
import { CqrsPlugin } from '@setu-ts/cqrs-plugin';
import {
  CAPABILITIES,
  type CqrsCommand,
  type CqrsQuery,
  type ICqrsFacade,
  type IPipelineBehavior,
} from '@setu-ts/common';

const timing: IPipelineBehavior = {
  async handle(request, next) {
    const started = runtime.hrtime();
    const result = await next();
    logger.debug('handled', { type: request.type, ms: runtime.hrtime() - started });
    return result;
  },
};

app.register(CqrsPlugin({ behaviors: [timing] }));

const cqrs = app.services.get<ICqrsFacade>(CAPABILITIES.CQRS);

cqrs.commandBus.register('CreateUser', {
  handle: (command: CqrsCommand<{ email: string }>) => ({ id: '123', name: 'Ada' }),
});
cqrs.queryBus.register('GetUser', {
  handle: (query: CqrsQuery<{ id: string }>) => ({ id: query.data.id, name: 'Ada' }),
});

await cqrs.commandBus.execute({ type: 'CreateUser', data: { email: 'ada@example.com' } });
const user = await cqrs.queryBus.execute<User>({ type: 'GetUser', data: { id: '123' } });
```

A query can read a view without running a command. Here the view already contains the row a
dashboard needs:

```typescript
import type { CqrsQuery, ICqrsFacade } from '@setu-ts/common';

export async function countOrders(cqrs: ICqrsFacade): Promise<number> {
  const orderCounts = new Map([['user-123', 3]]);
  cqrs.queryBus.register('OrderCount', {
    handle: ({ data }: CqrsQuery<{ userId: string }>) => orderCounts.get(data.userId) ?? 0,
  });
  return await cqrs.queryBus.execute<number>({ type: 'OrderCount', data: { userId: 'user-123' } });
}
```

## Options

| Option            | Type                           | Default | Description                                            |
| ----------------- | ------------------------------ | ------- | ------------------------------------------------------ |
| `commandHandlers` | `CommandHandlerRegistration[]` | `[]`    | `{ type, handler }` pairs for the command bus.         |
| `queryHandlers`   | `QueryHandlerRegistration[]`   | `[]`    | `{ type, handler }` pairs for the query bus.           |
| `behaviors`       | `IPipelineBehavior[]`          | `[]`    | Applied to every command and query, in declared order. |

Each `handler` and behavior is an instance, or a factory that gets the service registry and builds
one at the start.

A command and a query have **one handler** each. Two entries with the same `type` stop the start and
the message names both; so do two methods with the same `@CommandHandler` or `@QueryHandler` type.
Calling `commandBus.register(type, handler)` in code replaces the earlier handler.

### Behaviors

- Return **without calling `next()`** to skip the handler and all later behaviors.
- Each call of `next()` runs the rest of the pipeline. Call it again to retry; do that only for work
  that is safe to run twice.
- The third argument is `'command'` or `'query'`, for example to log only what changes data:

```typescript
import type { IPipelineBehavior } from '@setu-ts/common';

const changes: IPipelineBehavior = {
  handle(request, next, kind) {
    if (kind === 'command') console.log('command', request.type);
    return next();
  },
};
```

## Publish after the command

A command handler that saves data publishes its events after the transaction has committed. See
[Publish after the transaction](https://github.com/setu-ts/setu-ts/blob/main/packages/events-plugin/README.md#publish-after-the-transaction).

## Errors

`HandlerNotFoundError` is exported for `instanceof` handling; it is thrown when a request reaches a
bus with no registered handler.

## Exports

| Export                       | Kind      |
| ---------------------------- | --------- |
| `CqrsPlugin`                 | function  |
| `CommandBus`                 | class     |
| `HandlerNotFoundError`       | class     |
| `QueryBus`                   | class     |
| `CommandHandlerRegistration` | interface |
| `CqrsCommand`                | interface |
| `CqrsPluginOptions`          | interface |
| `CqrsQuery`                  | interface |
| `CqrsRequest`                | interface |
| `ICommandBus`                | interface |
| `ICommandHandler`            | interface |
| `ICqrsFacade`                | interface |
| `IPipelineBehavior`          | interface |
| `IQueryBus`                  | interface |
| `IQueryHandler`              | interface |
| `QueryHandlerRegistration`   | interface |

Generated from the package barrel by `pnpm run docs:exports`; `pnpm run check:docs` fails when it
drifts.

## Full API

Every export and option is documented in
[PUBLIC_API.md](https://github.com/setu-ts/setu-ts/blob/main/PUBLIC_API.md#cqrs-setu-tscqrs-plugin).
