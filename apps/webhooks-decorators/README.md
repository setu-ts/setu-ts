# webhooks-decorators

The class-based twin of the [`webhooks` example](../../docs/examples.md#webhooks): the same webhook
sender and receiver in Standard Webhooks format, written with the decorator style. `smoke.ts` is the
original's — byte-identical — so every assertion runs unchanged against the decorated app: the
trusted-origin delivery settles `delivered`, the `localhost` delivery is refused by the guarded
fetch, a rotated secret keeps verifying inside its window, and a replayed `webhook-id` is
de-duplicated to one receipt.

What the decorators express, in place of the original's hand-written wiring:

- `src/modules/<feature>/<feature>.controller.ts` — the four route surfaces as `@Controller` classes
  (`/deliveries`, `/endpoints`, `/orders`, `/receiver`), with `@Get`/`@Post`/`@Patch`,
  `@ValidateBody`/`@ValidateParams` for the schemas, `@Params(Ctx(), …)` to bind the request
  context, validated body and `:id`, and `@ApiResponse` for the response shapes. The receiver stays
  deliberately bare — it reads the raw bytes itself and answers `204`.
- `src/modules/<feature>/<feature>.module.ts` — each `@Module({ controllers: [...] })` that
  `DecoratorPlugin({ modules })` expands.
- `src/ingress/webhook-fanout.ingress.ts` — `@Subscription()`, returning the same fan-out factory
  the original handed `MessagingPlugin({ subscriptions })`; DecoratorPlugin resolves it through the
  registry and subscribes the broker with its inbox wiring and post-commit enqueue wrapper.
- `src/ingress/retention-sweep.ingress.ts` — `@Every(RETENTION_SWEEP_INTERVAL_MS)` for the hourly
  sweep, in place of `SchedulerPlugin({ jobs })`. The method name is the job's name.
- `src/modules/deliveries/deliveries.processor.ts` — `@Processor(WEBHOOK_DELIVERY_JOB)` for the
  delivery queue job, in place of `QueuePlugin({ processors })`. It lives beside the module it
  serves and `setu.config.ts` lists it in `ingress` only when the real QueuePlugin is composed — a
  test's own queue runs the job on add, so it needs no processor.

`setu.config.ts` keeps the original's plugin list, options and conditions; the three registrations
that moved to decorators are gone from it, and `DecoratorPlugin({ modules, ingress })` replaces
them. The shared dependency mapping lives in `deliveries.wiring.ts` (`deliveryDepsFrom`), so the
decorated ingress classes and the per-request route handlers go through one implementation.

Run from the repository root after installing dependencies:

```bash
pnpm --dir apps/webhooks-decorators run smoke   # the end-to-end proof over HTTP
pnpm --dir apps/webhooks-decorators run test    # the unit tests
pnpm --dir apps/webhooks-decorators run start   # serves on http://localhost:3000/
```

Read the [example deep dive](../../docs/examples.md#webhooks) for the concept and source
walkthrough; this folder shows the same application in the class-based style. The original's limits
apply here too: one delivery job runs at a time, and twenty consecutive failed attempts disable an
endpoint, with no route to re-enable it
([the delivery job](../../docs/webhooks.md#the-delivery-job)).
