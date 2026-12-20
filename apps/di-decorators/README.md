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
- `POST /catalogue` creates through `@Transactional`. The method makes TWO `db.transaction` calls —
  the create, then a check of the stored row — and each joins the one transaction the decorator
  opened, so a title starting with `refused:` answers `409 Conflict` and the created row rolls back
  with it. Without the decorator the two calls would commit separately and the row would stay.
- `POST /catalogue/:id/rename` renames and `@CacheEvict` drops the cached read on success, so the
  next read reloads. A blocked title answers `409 Conflict` here too, and nothing is evicted.
- Both `POST` routes declare their body with `@ValidateBody` and a Zod schema in
  `catalogue.schemas.ts`, so `ValidationPlugin` answers `400` before the service runs when a field
  is missing, empty or not a string, and `415` to a body sent without a JSON content type.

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
