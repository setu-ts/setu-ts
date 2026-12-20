# CQRS example, decorator style

The class-based twin of the [`cqrs` example](../../docs/examples.md#cqrs): a note goes through a
command handler and is read back through a separate query handler, with the same `smoke.ts`
assertions. The handlers are decorated classes registered through the decorator plugin's ingress
list, instead of factories handed to `CqrsPlugin`.

## What it shows

- `@CommandHandler(ADD_NOTE_COMMAND)` and `@QueryHandler(READ_NOTES_QUERY)` on methods of classes
  under `src/ingress/` (`INGRESS_HANDLERS` in `src/ingress/index.ts` is what `setu.config.ts` passes
  on).
- `@Inject(NOTE_STORE, CAPABILITIES.RUNTIME)` names constructor dependencies in argument order; the
  decorator plugin resolves them from the service registry at `onInit`.
- `CqrsPlugin()` stays bare: it wires no handlers itself when the decorator plugin registers them.
- `NotesModule` provides the application-owned note store through a `@Module` factory provider, and
  `src/modules/index.ts` exports `MODULES` for `DecoratorPlugin({ modules, ingress })`.
- `src/modules/notes/notes.client.ts` sends the same commands and queries through the buses as the
  functional twin's; only its imports change, to the contract files `src/cqrs/add-note.command.ts`
  and `src/cqrs/read-notes.query.ts`.

## Running it

```bash
pnpm --dir apps/cqrs-decorators run start
pnpm --dir apps/cqrs-decorators run smoke
```

The smoke check is the original's, unchanged: it sends an add-note command, reads the notes back
through the query bus, and asserts the note was stamped by the runtime clock the decorated handler
injected.

Read the [example deep dive](../../docs/examples.md#cqrs) for the concept and the functional
version's walkthrough.
