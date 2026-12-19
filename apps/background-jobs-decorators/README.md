# background-jobs-decorators

The class-based twin of the [`background-jobs` example](../../docs/examples.md#background-jobs): the
same import pipeline over in-memory backends, written with the decorator style. The smoke is the
original's — `smoke.ts` is byte-identical, so every assertion runs unchanged against the decorated
app.

What the decorators express:

- `src/ingress/import-processor.ingress.ts` — the import processor: `@Processor(IMPORT_JOB, …)`
  carrying the attempt timeout and the start limiter, with `@OnJobEvent('progress')` and
  `@OnJobEvent('completed')` methods forwarding progress and announcing completion, in place of the
  `createImportProcessor` entry the original passed to `QueuePlugin({ processors })`.
- `src/ingress/digest-worker.ingress.ts` — the digest worker: `@SubscribeBatch` of completed imports
  (`maxSize: 5`, `maxWaitMs: 60_000`) plus `@Subscribe` for the delayed reminder and the forwarded
  progress topics, in place of `DigestPlugin`.
- `src/modules/digest/`, `src/modules/imports/`, `src/modules/inbox/` — the routes: `@Controller`
  classes with `@Get`/`@Post` and `@Params(Ctx())`, the same paths, statuses, bodies and errors as
  the original.

Both ingress classes and the three modules are registered through
`DecoratorPlugin({ modules, ingress })` in `setu.config.ts`; the pipeline log is registered there
too, under its `PIPELINE_LOG` token, for the digest worker and `GET /digests` to inject.

Run from the repository root after installing dependencies:

```bash
pnpm --dir apps/background-jobs-decorators run start
pnpm --dir apps/background-jobs-decorators run smoke
```

Read the [example deep dive](../../docs/examples.md#background-jobs) for the concept and source
walkthrough; this folder shows the same example in the class-based style.
