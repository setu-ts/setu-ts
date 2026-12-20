import { conflict } from '@setu-ts/exceptions';
import { CAPABILITIES } from '@setu-ts/common';
import type { IDataChangeSource, IPlugin, IPluginContext } from '@setu-ts/common';
import { NOTES_ENTITY } from './notes.service.ts';

/** The text prefix that marks a note as locked against writes. */
const LOCKED_PREFIX = 'locked:';

/**
 * Subscribes to the notes entity's writes in `onInit` and refuses any write
 * whose text marks the note locked. The listener runs inside the write's own
 * transaction, so its rejection rolls the write back: the caller's route
 * answers 409 Conflict and nothing is stored.
 */
export function LockedNoteGuardPlugin(): IPlugin {
  return {
    name: 'locked-note-guard',
    version: '0.0.0',
    dependencies: [CAPABILITIES.DATA_CHANGES],
    register(ctx: IPluginContext): void {
      ctx.lifecycle.onInit(() => {
        // onInit is the first phase at which the registry holds every capability.
        const changes = ctx.services.get<IDataChangeSource>(CAPABILITIES.DATA_CHANGES);
        const unsubscribe = changes.subscribe(
          { entities: [NOTES_ENTITY], before: true },
          // eslint-disable-next-line require-await -- a refusal must REJECT, not throw synchronously
          async (event) => {
            const text = event.after?.['text'];
            if (typeof text === 'string' && text.startsWith(LOCKED_PREFIX)) {
              // The listener's rejection propagates unchanged, so the client
              // sees this status; the write still rolls back.
              throw conflict(
                `A ${NOTES_ENTITY} write was refused: its text starts with '${LOCKED_PREFIX}'.`,
              );
            }
          },
        );
        ctx.lifecycle.onClose(() => unsubscribe());
      });
    },
  };
}
