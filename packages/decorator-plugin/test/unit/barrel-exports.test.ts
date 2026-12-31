import { describe, expect, it } from 'vitest';

import * as barrel from '../../src/index.ts';
import type {
  InjectToken,
  ModuleOptions,
  OptionalToken,
  ParamSource,
  SetuClassDecorator,
  SetuClassOrMethodDecorator,
  SetuMethodDecorator,
  SourceValues,
  UseMiddlewareOptions,
} from '../../src/index.ts';

/**
 * Pins the published surface.
 *
 * Every other test in this package imports the concrete module rather than the
 * barrel, so dropping a re-export leaves them all green — and a re-export file
 * is fully covered merely by being loaded, so the per-file bar does not see it
 * either. That is the M56 defect class, and these assertions are declared
 * AGAINST the barrel so a missing export fails `deno check`, not just at
 * runtime.
 */

// Type-level: each fails to compile if the type stops being exported.
const _classDecorator: SetuClassDecorator = () => {};
const _methodDecorator: SetuMethodDecorator = () => {};
const _classOrMethod: SetuClassOrMethodDecorator = () => {};
const _source: ParamSource<string> = { descriptor: { type: 'param', name: 'id' } };
const _values: SourceValues<[ParamSource<string>]> = ['x'];
const _optionalToken: OptionalToken = { token: 'cache', optional: true };
const _injectToken: InjectToken = _optionalToken;
const _moduleOptions: ModuleOptions = {};
const _useMiddlewareOptions: UseMiddlewareOptions = { position: 'after-idempotency' };

/** The complete published surface, in barrel order. */
const EXPECTED_VALUES = [
  'Service',
  'MetadataStore',
  // M110a authorization policies
  'Ability',
  'RequirePolicy',
  'Policy',
  // M110b scoped RBAC
  'ScopedPermissions',
  'ScopedRoles',
  'metadataStore',
  'Controller',
  'Version',
  'Delay',
  'Delete',
  'Get',
  'Head',
  'Options',
  'Patch',
  'Post',
  'Put',
  'RouteName',
  'CommandHandler',
  'Cron',
  'Every',
  'Gateway',
  'OnClose',
  'OnEvent',
  'OnJobEvent',
  'OnMessage',
  'OnOpen',
  'Processor',
  'QueryHandler',
  'Respond',
  'Subscribe',
  'SubscribeBatch',
  'Subscription',
  'UseIngressBehaviors',
  'UsePipelineBehaviors',
  // gRPC decorators
  'GrpcMethod',
  'GrpcService',
  'Body',
  'Cookie',
  'CurrentUser',
  'Ctx',
  'Custom',
  'Header',
  'Param',
  'Params',
  'Query',
  'Inject',
  'Injectable',
  'Module',
  'Optional',
  'HttpCode',
  'Idempotent',
  'MaxBodyBytes',
  'McpTool',
  'Permissions',
  'Public',
  'Redirect',
  'Render',
  'ResponseHeader',
  'Roles',
  'UseFilters',
  'UseGuards',
  'UseInterceptors',
  'UseMiddleware',
  'ValidateBody',
  'ValidateParams',
  'ValidateQuery',
  'ApiOperation',
  'ApiResponse',
  'ApiTags',
  'Cacheable',
  'CacheEvict',
  'Transactional',
  'Retryable',
  'DecoratedMethodUnboundError',
  'createDecorator',
  'clearParameterResolvers',
  'getParameterResolver',
  'parseCookies',
  'registerParameterResolver',
  'resolveParameter',
  'resolveParameters',
  'discoverControllers',
  'DecoratorPlugin',
] as const;

describe('published barrel surface', () => {
  it('exports exactly the documented values, and nothing else', () => {
    expect(Object.keys(barrel).sort()).toEqual([...EXPECTED_VALUES].sort());
  });

  it('exports the positional parameter surface', () => {
    // The headline addition. Without these the milestone's replacement for
    // parameter decorators is unreachable by any consumer.
    for (const name of ['Params', 'Custom', 'Body', 'Query', 'Param', 'Ctx'] as const) {
      expect(typeof barrel[name]).toBe('function');
    }
  });

  it('no longer exports the removed legacy surface', () => {
    // createParameterDecorator has no standard-decorator form; Custom() replaces
    // it. Pinned so it cannot return by accident.
    expect('createParameterDecorator' in barrel).toBe(false);
  });

  it('exports the response-shaping surface (M97b)', () => {
    // The headline addition: without these a decorated handler can only say
    // 201 by accepting a request context it has no other use for.
    for (const name of ['HttpCode', 'ResponseHeader', 'Redirect'] as const) {
      expect(typeof barrel[name]).toBe('function');
    }
  });

  it('keeps the response-shaping refusals internal', () => {
    // `response-status.ts` is the mechanism, not the surface: its refusals are
    // reached through registration and never named by a consumer.
    for (const name of [
      'validateResponseShaping',
      'assertServeableStatus',
      'assertRedirectStatus',
    ]) {
      expect(name in barrel).toBe(false);
    }
  });

  it('keeps the mechanism internal', () => {
    // The bridge and the pending-write accumulator are implementation, not API.
    for (const name of ['defer', 'takePending', 'flushInto', 'classDecorator']) {
      expect(name in barrel).toBe(false);
    }
  });

  it('keeps the authorization middleware internal (M89a)', () => {
    // The enforcing middleware @Roles/@Permissions produce is plugin plumbing
    // reached through registration, never a published symbol — the published
    // surface is unchanged by M89a.
    for (const name of [
      'createRolesMiddleware',
      'createPermissionsMiddleware',
      'appendAuthorizationMiddleware',
    ]) {
      expect(name in barrel).toBe(false);
    }
  });

  it('keeps the type-level assertions live', () => {
    // Referencing them stops `noUnusedLocals` removing the compile-time checks.
    expect(_source.descriptor.type).toBe('param');
    expect(_values[0]).toBe('x');
    expect(_optionalToken.optional).toBe(true);
    expect(typeof _injectToken).toBe('object');
    expect(_moduleOptions).toEqual({});
    expect(_useMiddlewareOptions.position).toBe('after-idempotency');
    expect(
      [_classDecorator, _methodDecorator, _classOrMethod].every((f) => typeof f === 'function'),
    ).toBe(true);
  });
});

describe('@setu-ts/decorator-plugin barrel — authorization policies (M110a)', () => {
  it('exports @Policy, @Ability and @RequirePolicy with their helper types', () => {
    expect(typeof barrel.Policy).toBe('function');
    expect(typeof barrel.Ability).toBe('function');
    expect(typeof barrel.RequirePolicy).toBe('function');
    const options: barrel.AbilityOptions = { anonymous: true };
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- read only through `typeof`
    class Sample {
      go(): boolean {
        return true;
      }
    }
    const ability: barrel.PolicyClassAbility<typeof Sample> = 'go';
    const target: barrel.PolicyClassTarget<typeof Sample, 'go'> = undefined as never;
    expect([options.anonymous, ability, target]).toEqual([true, 'go', undefined]);
  });

  it('keeps the policy internals off the barrel', () => {
    const names = Object.keys(barrel);
    for (const internal of [
      'toPolicyDefinition',
      'registerPolicyClasses',
      'appendPolicyMiddleware',
      'createPolicyMiddleware',
    ]) {
      expect(names).not.toContain(internal);
    }
  });
});

describe('@setu-ts/decorator-plugin barrel — declarative data decorators', () => {
  it('exports @Transactional, @Cacheable, @CacheEvict and @Retryable with their option types', () => {
    expect(typeof barrel.Transactional).toBe('function');
    expect(typeof barrel.Cacheable).toBe('function');
    expect(typeof barrel.CacheEvict).toBe('function');
    expect(typeof barrel.Retryable).toBe('function');
    // Compile-time: each option type resolves from the BARREL, so a dropped
    // re-export fails the check, not just a test (the M56 defect class).
    const transactional: barrel.TransactionalOptions = { database: 'reports' };
    const cacheable: barrel.CacheableOptions<[string]> = { key: (id: string) => `k:${id}` };
    const evict: barrel.CacheEvictOptions<[string]> = { key: (id: string) => `k:${id}` };
    const evictAll: barrel.CacheEvictOptions<[]> = { allEntries: true };
    expect([
      transactional.database,
      typeof cacheable.key,
      typeof evict.key,
      evictAll.allEntries,
    ]).toEqual(['reports', 'function', 'function', true]);
  });

  it('exports the decorator return types', () => {
    // Compile-time: the decorator factories' RETURN types are published
    // surface — each factory's result must be assignable to the barrel type
    // that documents it, and each barrel type must resolve.
    const transactional: barrel.InterceptingMethodDecorator = barrel.Transactional();
    const retryable: barrel.InterceptingMethodDecorator = barrel.Retryable({ limit: 2 });
    const cacheable: barrel.CacheableMethodDecorator<[string]> = barrel.Cacheable({
      key: (id: string) => `k:${id}`,
    });
    const evict: barrel.CacheEvictMethodDecorator<[string]> = barrel.CacheEvict({
      key: (id: string) => `k:${id}`,
    });
    expect([typeof transactional, typeof retryable, typeof cacheable, typeof evict]).toEqual([
      'function',
      'function',
      'function',
      'function',
    ]);
  });

  it('exports DecoratedMethodUnboundError and keeps the binding table internal', () => {
    expect(typeof barrel.DecoratedMethodUnboundError).toBe('function');
    const error = new barrel.DecoratedMethodUnboundError('Widget', 'read');
    expect(error.name).toBe('DecoratedMethodUnboundError');
    expect(error.message).toContain('Widget.read');
    // The mechanism stays internal: the table, the resolvers and the helper
    // are not published surface.
    for (const internal of ['bindInstance', 'requireBinding', 'carriesInterceptedMethods']) {
      expect(Object.keys(barrel)).not.toContain(internal);
    }
  });
});
