# DI and decorators example

This app combines `DiPlugin` with `DecoratorPlugin`, with each feature declared as a `@Module`. The
decorated controller receives its `GreetingService` through the class-level
`@Inject(GREETING_SERVICE)`.

`LifetimesController` (`GET /lifetimes`) compares parameter-injected services with
`container.forRequest(ctx)`. The framework creates the request scope lazily and disposes it at
request completion: singleton services are shared across requests, while scoped services are
retained within one request and differ between requests.

The `catalogue` module shows the data decorators over `DatabasePlugin({ type: 'memory' })` and
`CachePlugin({ store: 'custom' })` with `src/cache/counting-store.ts`, a Map-backed `ICacheStore`
that counts its reads:

- `GET /catalogue/:id` reads through `@Cacheable` — the first call reaches the repository, a later
  call inside the fresh window is answered by the store, and a call inside the `staleSeconds` window
  returns the old value at once while ONE refresh runs behind it.
- `POST /catalogue` creates through `@Transactional`; a title starting with `refused:` rolls the
  insert back, so the route answers 500 and no row exists.
- `POST /catalogue/:id/rename` renames and `@CacheEvict` drops the cached read on success, so the
  next read reloads.

The fresh window is deliberately short (`PRODUCT_TTL_SECONDS = 0.25`) so the smoke can watch the
stale window serve and refresh; a deployment would use a longer one.

```bash
pnpm --dir apps/di-decorators run start
pnpm --dir apps/di-decorators run smoke
```

`src/modules/index.ts` is CLI-owned: `setu.config.ts` passes its `MODULES` to `DecoratorPlugin` and
calls `registerModules(app.router, app.services)`. Each module also has a managed `index.ts`. The
lifetime providers live in `singleton-report.service.ts` and `scoped-report.service.ts`, matching
separately generated service artifacts.

Read the [example deep dive](../../docs/examples.md#di-decorators) for the concept and source
walkthrough.
