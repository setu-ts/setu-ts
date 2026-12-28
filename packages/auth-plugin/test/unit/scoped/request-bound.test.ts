import { describe, expect, it, vi } from 'vitest';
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

it('keeps newer cached grants when an older lookup finishes last', async () => {
  const runtime = { ...createFakeRuntime(), platform: () => 'cloudflare-workers' as const };
  const lookups: Array<ReturnType<typeof Promise.withResolvers<(typeof grant)[]>>> = [];
  const grantsFor = () => {
    const lookup = Promise.withResolvers<(typeof grant)[]>();
    lookups.push(lookup);
    return lookup.promise;
  };
  const config = compileScopedRbac(
    {
      sources: [{ kind: 'custom', source: { name: 'grants', grantsFor } }],
      customRoles: { name: 'roles', rolesFor: () => Promise.resolve([role]) },
      timing: { kind: 'cache', ttlMs: 1000, maxEntries: 10 },
    },
    CATALOGUE,
    true,
    true,
  );
  const { resolver, evaluator } = createScopedRbac(
    config,
    resolveProbeTiming(runtime),
    () => undefined,
  );
  resolver.bind({} as never);
  const check = () =>
    evaluator.allows(
      principal(),
      { scope, context: requestContext() },
      { kind: 'permission', name: 'invoices:read' },
    );

  const older = check();
  await vi.waitFor(() => expect(lookups).toHaveLength(1));
  runtime.setHrtime(200);
  const newer = check();
  await vi.waitFor(() => expect(lookups).toHaveLength(2));
  lookups[1].resolve([]);
  expect(await newer).toBe(false);
  runtime.setHrtime(400);
  lookups[0].resolve([grant]);
  expect(await older).toBe(true);
  expect(await check()).toBe(false);
  expect(lookups).toHaveLength(2);

  // The held answer ages from the start of its read.
  runtime.setHrtime(1200);
  void check();
  await vi.waitFor(() => expect(lookups).toHaveLength(3));
});
