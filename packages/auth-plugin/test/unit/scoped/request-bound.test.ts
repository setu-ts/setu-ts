import { describe, expect, it } from 'vitest';
import { resolveProbeTiming } from '@setu-ts/common';
import type { ScopedRbacOptions } from '../../../src/interfaces/index.ts';
import { compileScopedRbac } from '../../../src/scoped/options.ts';
import { createScopedRbac } from '../../../src/scoped/scoped-policy.ts';
import { createFakeRuntime } from '../../fixtures/fake-runtime.ts';
import { CATALOGUE, principal, requestContext } from '../../fixtures/scoped.ts';

const scope = { type: 'org', id: 'a' };
const grant = { role: 'editor', scope };
const role = { role: 'editor', scope, permissions: ['invoices:read'] };

describe.each(['grants', 'custom roles', 'scope chains'] as const)('%s', (lookup) => {
  it.each(['cloudflare-workers', 'node'] as const)(
    'handles an unfinished lookup on %s',
    async (platform) => {
      const runtime = { ...createFakeRuntime(), platform: () => platform, setTimeout: () => 1 };
      let calls = 0;
      const release = Promise.withResolvers<void>();
      const read = async <T>(kind: typeof lookup, result: T): Promise<T> => {
        if (kind === lookup && ++calls === 1) await release.promise;
        return result;
      };
      const options: ScopedRbacOptions = {
        sources: [
          { kind: 'custom', source: { name: 'grants', grantsFor: () => read('grants', [grant]) } },
        ],
        customRoles: { name: 'roles', rolesFor: () => read('custom roles', [role]) },
        inheritsFrom: () => read('scope chains', []),
      };
      const config = compileScopedRbac(options, CATALOGUE, true, true);
      const { resolver, evaluator } = createScopedRbac(
        config,
        resolveProbeTiming(runtime),
        () => undefined,
      );
      resolver.bind({} as never);
      const check = (context: ReturnType<typeof requestContext>) =>
        evaluator.allows(
          principal(),
          { scope, context },
          { kind: 'permission', name: 'invoices:read' },
        );

      const firstContext = requestContext();
      const first = check(firstContext);
      void check(firstContext);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(calls).toBe(1);

      const second = check(requestContext());
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(calls).toBe(platform === 'node' ? 1 : 2);
      if (platform === 'node') {
        release.resolve();
        expect(await first).toBe(true);
      }
      expect(await second).toBe(true);
    },
  );
});
