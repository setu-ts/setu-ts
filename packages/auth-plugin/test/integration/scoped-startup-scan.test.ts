/**
 * Startup refusal through a REAL kernel application (M110b plan §3.9): a
 * scoped guard naming a permission or role outside the catalogue fails
 * `start()` naming the route, as does a scoped guard with `scopedRbac` not
 * configured; a route added after `start()` rejects per request instead.
 *
 * @module
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { AuthPlugin, requireScopedPermission, requireScopedRole } from '../../src/index.ts';
import { headerStrategy, startScopedApp, status } from '../fixtures/scoped-app.ts';
import {
  loggerPlugin,
  RecordingLogger,
} from '../../../common/test/fixtures/redis-connection-errors.ts';
import { CATALOGUE } from '../fixtures/scoped.ts';

let app: IKernelApplication | undefined;

afterEach(async () => {
  await app?.stop().catch(() => {});
  app = undefined;
});

const SCOPED = { sources: [{ kind: 'static', grants: [] }] } as const;

async function startError(
  guard: ReturnType<typeof requireScopedRole>,
  scoped = true,
): Promise<string> {
  app = createApplication({
    plugins: [
      RuntimePlugin(),
      AuthPlugin({
        rbac: CATALOGUE,
        ...(scoped ? { scopedRbac: SCOPED } : {}),
        strategies: [headerStrategy],
      }),
    ],
  });
  app.router.get('/guarded', { middleware: [guard], handler: (ctx) => ctx.response.json({}) });
  try {
    await app.start();
  } catch (error) {
    return (error as Error).message;
  }
  return '';
}

describe('scoped guards — startup scan', () => {
  it.each([false, true])(
    'warns once for ineffective static roles (custom roles: %s)',
    async (custom) => {
      const logger = new RecordingLogger();
      const scope = { type: 'project', id: 'one' };
      app = createApplication({
        plugins: [
          RuntimePlugin(),
          loggerPlugin(logger),
          AuthPlugin({
            jwt: { secret: 'a-secret-of-at-least-32-bytes-for-tests' },
            rbac: CATALOGUE,
            scopedRbac: {
              sources: [
                {
                  kind: 'static',
                  grants: [
                    { subject: 'one', role: 'unknown-global', scope: null },
                    { subject: 'two', role: 'unknown-global', scope: null },
                    { subject: 'one', role: 'local-role', scope },
                    { subject: 'one', role: 'approver', scope },
                  ],
                },
              ],
              ...(custom
                ? {
                    customRoles: {
                      name: 'project-roles',
                      rolesFor: () =>
                        Promise.resolve([
                          { scope, role: 'local-role', permissions: ['invoices:read'] },
                        ]),
                    },
                  }
                : {}),
            },
          }),
        ],
      });
      await app.start();
      const warnings = logger.entries.filter(
        ({ level, message }) => level === 'warn' && message.includes('static grants'),
      );
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.message).toContain("role 'unknown-global'");
      expect(warnings[0]?.message?.match(/unknown-global/g)).toHaveLength(1);
      expect(warnings[0]?.message).not.toContain('approver');
      expect(warnings[0]?.message?.includes("role 'local-role'")).toBe(!custom);
    },
  );

  it('fails start() for a permission outside the catalogue, naming the route', async () => {
    const message = await startError(requireScopedPermission('invoices:aprove'));
    expect(message).toContain(
      'route GET /guarded uses a scoped guard naming "perm:invoices:aprove"',
    );
    expect(message).toContain('AuthPlugin({ scopedRbac })');
  });

  it('fails start() for a role outside the catalogue — a custom role cannot be named', async () => {
    const message = await startError(requireScopedRole(['approver', 'regional-approver']));
    expect(message).toContain('"role:regional-approver"');
    expect(message).not.toContain('"role:approver"');
  });

  it('fails start() for the wildcard, which is never a checkable permission', async () => {
    expect(await startError(requireScopedPermission('*'))).toContain('"perm:*"');
  });

  it('fails start() for a scoped guard with scopedRbac not configured', async () => {
    const message = await startError(requireScopedRole('approver'), false);
    expect(message).toContain('uses a scoped guard naming "role:approver"');
    expect(message).toContain('AuthPlugin({ scopedRbac })');
  });

  it('starts when every scoped name is in the catalogue', async () => {
    expect(await startError(requireScopedPermission(['invoices:read', 'invoices:approve']))).toBe(
      '',
    );
  });

  it('a scoped route added after start() rejects per request, never serving the handler', async () => {
    app = await startScopedApp({ auth: { scopedRbac: SCOPED }, routes: [] });
    let served = false;
    app.router.get('/late', {
      middleware: [requireScopedPermission('nope')],
      handler: (ctx) => {
        served = true;
        return ctx.response.json({});
      },
    });
    expect(await status(app, '/late', { 'x-user': 'u' })).toBe(500);
    expect(served).toBe(false);
  });
});
