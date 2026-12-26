/**
 * End-to-end integration: plugin registration, middleware resolution,
 * memory store CRUD, and cross-tenant isolation.
 */
import { describe, expect, it } from 'vitest';
import { MemoryTenantDataStore } from '../../src/stores/memory-tenant-store.ts';
import { getTenantCachePrefix, tenantMiddleware } from '../../src/middleware/tenant-middleware.ts';
import { MultiTenancyService } from '../../src/services/multi-tenancy-service.ts';
import { HeaderResolver } from '../../src/resolvers/header-resolver.ts';

describe('multi tenancy integration', () => {
  it('integration — full pipeline with header resolver', async () => {
    const store = new MemoryTenantDataStore({ generateId: () => 'int-id-1' });
    const service = new MultiTenancyService({ store });
    const resolver = new HeaderResolver();

    const state = new Map<string, unknown>();
    const headers = new Headers({ 'x-tenant-id': 'acme' });

    let middlewareNextCalled = false;
    const mw = tenantMiddleware({
      service,
      resolvers: [resolver],
      options: { cache: { prefix: true } },
    });

    const request = {
      method: 'GET',
      url: 'https://example.com/',
      path: '/',
      headers,
      json: () => Promise.resolve({}) as Promise<unknown>,
      text: () => Promise.resolve(''),
      bytes: () => Promise.resolve(new Uint8Array()),
    } as unknown as import('@setu-ts/common').IRequest;

    const responseHeaders = new Headers();
    const ctx = {
      id: 'integ-1',
      request,
      response: {
        status: (_code: number) => ({
          header: () => ({ json: () => null as never }),
          json: () => null as never,
        }),
        json: () => null as never,
        header: (name: string, value: string) => responseHeaders.set(name, value),
        snapshot: () => ({ streaming: false, status: 200, headers: responseHeaders, body: null }),
      },
      services: { has: () => true, get: () => service, register: () => {} },
      params: {},
      query: {},
      state,
      startTime: performance.now(),
      signal: new AbortController().signal,
    } as unknown as import('@setu-ts/common').IRequestContext;

    await mw(ctx, () => {
      middlewareNextCalled = true;
      return Promise.resolve();
    });

    expect(middlewareNextCalled).toBeTruthy();
    const typedRequest = request as { tenant?: { id: string } };
    expect(typedRequest.tenant != null).toBeTruthy();
    expect(typedRequest.tenant!.id).toEqual('acme');

    // The answer depends on the header the tenant came from
    expect(responseHeaders.get('vary')?.toLowerCase()).toBe('x-tenant-id');

    // Service returns current tenant
    expect(service.getCurrentTenant(ctx)?.id).toEqual('acme');

    // Cache prefix is stamped
    const prefix = getTenantCachePrefix(ctx);
    expect(prefix != null).toBeTruthy();
  });

  it('integration — cross-tenant isolation via memory store', async () => {
    const store = new MemoryTenantDataStore({ generateId: () => 'id-1' });
    const serviceA = new MultiTenancyService({ store });
    const serviceB = new MultiTenancyService({ store });

    const requestA = {
      method: 'GET',
      url: 'https://example.com/',
      path: '/',
      headers: new Headers(),
      json: () => Promise.resolve({}) as Promise<unknown>,
      text: () => Promise.resolve(''),
      bytes: () => Promise.resolve(new Uint8Array()),
    } as unknown as import('@setu-ts/common').IRequest;
    requestA.tenant = { id: 'tenant-a' };

    const requestB = {
      method: 'GET',
      url: 'https://example.com/',
      path: '/',
      headers: new Headers(),
      json: () => Promise.resolve({}) as Promise<unknown>,
      text: () => Promise.resolve(''),
      bytes: () => Promise.resolve(new Uint8Array()),
    } as unknown as import('@setu-ts/common').IRequest;
    requestB.tenant = { id: 'tenant-b' };

    const ctxA = {
      id: 'a',
      request: requestA,
      services: { has: () => true, get: () => serviceA, register: () => {} },
      state: new Map(),
      startTime: performance.now(),
      signal: new AbortController().signal,
    } as unknown as import('@setu-ts/common').IRequestContext;

    const ctxB = {
      id: 'b',
      request: requestB,
      services: { has: () => true, get: () => serviceB, register: () => {} },
      state: new Map(),
      startTime: performance.now(),
      signal: new AbortController().signal,
    } as unknown as import('@setu-ts/common').IRequestContext;

    // Tenant A creates a record
    const repoA = serviceA.getRepository<unknown, string>(ctxA, 'Item');
    const created = (await repoA.create({ name: 'From A' })) as Record<string, unknown>;
    expect(created.id != null).toBeTruthy();

    // Tenant B should NOT see it
    const repoB = serviceB.getRepository<unknown, string>(ctxB, 'Item');
    const bItems = await repoB.findAll();
    expect(bItems.length).toEqual(0);

    // Tenant A still sees its own
    const aItems = await repoA.findAll();
    expect(aItems.length).toEqual(1);
  });

  it('integration — required:true rejects unresolvable request', async () => {
    const store = new MemoryTenantDataStore();
    const service = new MultiTenancyService({ store });
    const noneResolver = {
      resolve() {
        return Promise.resolve({ present: false } as const);
      },
    } as import('@setu-ts/common').ITenantResolver;

    const state = new Map();
    const request = {
      method: 'GET',
      url: 'https://example.com/',
      path: '/',
      headers: new Headers(),
      json: () => Promise.resolve({}) as Promise<unknown>,
      text: () => Promise.resolve(''),
      bytes: () => Promise.resolve(new Uint8Array()),
    } as unknown as import('@setu-ts/common').IRequest;

    let shortCircuitStatus = 0;
    const ctx = {
      id: 'req',
      request,
      response: {
        status: (code: number) => {
          shortCircuitStatus = code;
          return { json: () => null as never };
        },
        json: () => null as never,
        snapshot: () => ({ streaming: false, status: 0, headers: new Headers(), body: null }),
      },
      services: { has: () => true, get: () => service, register: () => {} },
      params: {},
      query: {},
      state,
      startTime: performance.now(),
      signal: new AbortController().signal,
    } as unknown as import('@setu-ts/common').IRequestContext;

    let handlerNextCalled = false;
    const mw = tenantMiddleware({
      service,
      resolvers: [noneResolver],
      options: { required: true },
    });

    await mw(ctx, () => {
      handlerNextCalled = true;
      return Promise.resolve();
    });

    expect(shortCircuitStatus).toEqual(400);
    expect(!handlerNextCalled).toBeTruthy();
  });
});
