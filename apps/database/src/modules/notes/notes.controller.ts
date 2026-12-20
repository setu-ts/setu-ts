import { CAPABILITIES } from '@setu-ts/common';
import type { IServiceRegistry } from '@setu-ts/common';
import type { IRouterApi } from '@setu-ts/common';
import type { IDatabaseService } from '@setu-ts/database-plugin';
import { notFound } from '@setu-ts/exceptions';
import { validateBody } from '@setu-ts/validation-plugin';
import { CreateNoteBody, RollbackNoteBody, UpdateNoteBody } from './notes.schemas.ts';
import type { Note } from './notes.schemas.ts';
import { NOTES_ENTITY, notesRepository } from './notes.service.ts';

const createBody = validateBody(CreateNoteBody);
const updateBody = validateBody(UpdateNoteBody);
const rollbackBody = validateBody(RollbackNoteBody);

/** Registers the notes routes over the database repository. */
export function registerNotesRoutes(router: IRouterApi, services?: IServiceRegistry): void {
  void services;
  router.group('/notes', (routes) => {
    routes.post('/', {
      middleware: [createBody],
      handler: async (ctx) => {
        const note = await notesRepository(ctx.services).create(createBody.value(ctx));
        return ctx.response.status(201).json(note);
      },
    });

    routes.get('/:id', async (ctx) => {
      const note = await notesRepository(ctx.services).findById(ctx.params.id);
      if (note === null) throw notFound(`Note ${ctx.params.id} was not found.`);
      return ctx.response.json(note);
    });

    routes.patch('/:id', {
      middleware: [updateBody],
      handler: async (ctx) => {
        const notes = notesRepository(ctx.services);
        if ((await notes.findById(ctx.params.id)) === null) {
          throw notFound(`Note ${ctx.params.id} was not found.`);
        }
        return ctx.response.json(await notes.update(ctx.params.id, updateBody.value(ctx)));
      },
    });

    // The inner transaction joins the outer one and runs its work on the
    // outer unit of work, so both rows write through the same transaction.
    // The inner failure is caught, but the joined transaction is already
    // rollback-only: the commit rejects with TransactionRollbackOnlyError —
    // a programmer error with no status hint, so the route answers a masked
    // 500 — and neither row exists. See docs/database-transactions.md,
    // "A nested `transaction()` joins the caller".
    routes.post('/rollback-check', {
      middleware: [rollbackBody],
      handler: async (ctx) => {
        const body = rollbackBody.value(ctx);
        const database = ctx.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
        await database.transaction(async (outer) => {
          await outer.getRepository<Note>(NOTES_ENTITY).create({ id: body.id, text: body.text });
          try {
            await database.transaction(async (inner) => {
              await inner
                .getRepository<Note>(NOTES_ENTITY)
                .create({ id: body.innerId, text: body.text });
              throw new Error('inner step failed');
            });
          } catch {
            // Swallowed on purpose: the outer work returns from the inner
            // failure, and the joined transaction is still rollback-only.
          }
        });
        // Reached only where the runtime carries no transaction ambient context
        // (then the nested call opens its own transaction and commits); on
        // Node, Deno and Bun the rollback-only transaction rejects above.
        return ctx.response.status(201).json({ id: body.id });
      },
    });
  });
}
