import { AuditPlugin } from '@setu-ts/audit-plugin';
import { CAPABILITIES } from '@setu-ts/common';
import { DatabasePlugin } from '@setu-ts/database-plugin';
import type { IDatabaseService } from '@setu-ts/database-plugin';
import { errorHandler } from '@setu-ts/exceptions';
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { ValidationPlugin } from '@setu-ts/validation-plugin';
import { createAuditDbClient } from './src/modules/audit/audit.client.ts';
import { AUDIT_INTEGRITY } from './src/modules/audit/audit.integrity.ts';
import { registerModules } from './src/modules/index.ts';
import { LockedNoteGuardPlugin } from './src/modules/notes/notes.locked-note-guard.ts';
import { NOTES_ENTITY } from './src/modules/notes/notes.service.ts';

/** Builds an application over the zero-dependency memory database, without starting it. */
export function createApp(): IKernelApplication {
  // The audit client resolves the database capability at call time, so the
  // audit rows join the same memory database the notes live in.
  const auditClient = createAuditDbClient(resolveDatabase);

  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      ValidationPlugin({ errorFormat: 'rfc9457' }),
      // `stamps` puts every notes write through the createdAt/updatedAt layer.
      DatabasePlugin({ type: 'memory', stamps: { entities: [NOTES_ENTITY] } }),
      // Subscribes in onInit to the notes writes and refuses locked ones.
      LockedNoteGuardPlugin(),
      // Records each notes write inside the write's own transaction, signed.
      AuditPlugin({
        storage: 'database',
        options: { client: auditClient },
        record: { dataChanges: { entities: [NOTES_ENTITY] } },
        integrity: AUDIT_INTEGRITY,
      }),
    ],
  });

  app.middleware.add(errorHandler({ format: 'rfc9457' }), { priority: 0, name: 'error-handler' });
  registerModules(app.router, app.services);

  return app;

  function resolveDatabase(): IDatabaseService {
    return app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
  }
}
