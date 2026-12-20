# microservices-decorators

The class-based twin of the [`microservices` example](../../docs/examples.md#microservices): the
same two services, with service B written in the decorator style. Service A, which finds B through
static discovery and calls it, is unchanged.

What the decorators express:

- `src/service-b/greeting.controller.ts`: B's HTTP greeting as a `@Controller('/hello')` with
  `@Get`, in place of `app.router.get('/hello', …)`.
- `src/service-b/greeting.responder.ingress.ts`: B's brokered responder as
  `@Respond(GREETING_TOPIC)`. The method's return value is the reply. In place of calling
  `broker.respond(…)` and holding the subscription, the decorator plugin registers it at start, and
  MessagingPlugin releases it when it disconnects the broker at stop.

The smoke is the original's with one difference: in the Redis case it does not call a responder
function first, because the `@Respond` handler is already live once service B has started. Without
`REDIS_URL` neither service registers a broker, so service B lists no responder: `@Respond` with no
messaging plugin refuses the start.

```bash
pnpm --dir apps/microservices-decorators run start
pnpm --dir apps/microservices-decorators run smoke
```

```bash
REDIS_URL=redis://127.0.0.1:6379 pnpm --dir apps/microservices-decorators run smoke
```

Read the [example deep dive](../../docs/examples.md#microservices) for the concept and source
walkthrough; this folder shows the same services in the class-based style.
