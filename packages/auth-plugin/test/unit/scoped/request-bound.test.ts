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

it('answers a lookup that outlasted the lifetime without storing it, keeping the live entry', async () => {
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
      timing: { kind: 'cache', ttlMs: 1000, maxEntries: 1 },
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
  const checkFor = (id: string) =>
    evaluator.allows(
      principal(id),
      { scope, context: requestContext() },
      { kind: 'permission', name: 'invoices:read' },
    );

  // The slow lookup of u2 starts first and outlasts its whole lifetime; the
  // fast lookup of u1 lands a live hit meanwhile and fills the one slot.
  const slow = checkFor('u2');
  await vi.waitFor(() => expect(lookups).toHaveLength(1));
  runtime.setHrtime(100);
  const fast = checkFor('u1');
  await vi.waitFor(() => expect(lookups).toHaveLength(2));
  lookups[1].resolve([]);
  expect(await fast).toBe(false);
  runtime.setHrtime(1001);
  lookups[0].resolve([{ role: 'viewer', scope }]);
  // The answer still reaches its caller: u2 holds the grant.
  expect(await slow).toBe(true);
  // u1's live entry survived: served from cache without a new source call,
  // and the expired answer holds no slot.
  expect(await checkFor('u1')).toBe(false);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(lookups).toHaveLength(2);
});

it('stores a lookup that finished just inside the lifetime', async () => {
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
      timing: { kind: 'cache', ttlMs: 1000, maxEntries: 1 },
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
  const checkFor = (id: string) =>
    evaluator.allows(
      principal(id),
      { scope, context: requestContext() },
      { kind: 'permission', name: 'invoices:read' },
    );

  const slow = checkFor('u2');
  await vi.waitFor(() => expect(lookups).toHaveLength(1));
  runtime.setHrtime(100);
  const fast = checkFor('u1');
  await vi.waitFor(() => expect(lookups).toHaveLength(2));
  lookups[1].resolve([]);
  expect(await fast).toBe(false);
  runtime.setHrtime(999);
  lookups[0].resolve([{ role: 'viewer', scope }]);
  expect(await slow).toBe(true);
  // Stored (and holding the single slot): served without a new source call.
  expect(await checkFor('u2')).toBe(true);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(lookups).toHaveLength(2);
});

it('on Node stores a slow answer, whatever the read took', async () => {
  const runtime = { ...createFakeRuntime(), platform: () => 'node' as const };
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
      timing: { kind: 'cache', ttlMs: 1000, maxEntries: 1 },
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
  const checkFor = (id: string) =>
    evaluator.allows(
      principal(id),
      { scope, context: requestContext() },
      { kind: 'permission', name: 'invoices:read' },
    );

  const slow = checkFor('u2');
  await vi.waitFor(() => expect(lookups).toHaveLength(1));
  runtime.setHrtime(100);
  const fast = checkFor('u1');
  await vi.waitFor(() => expect(lookups).toHaveLength(2));
  lookups[1].resolve([]);
  expect(await fast).toBe(false);
  runtime.setHrtime(1001);
  lookups[0].resolve([{ role: 'viewer', scope }]);
  expect(await slow).toBe(true);
  // Aged from the store time, the answer is fresh and holds the single slot.
  expect(await checkFor('u2')).toBe(true);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(lookups).toHaveLength(2);
});
