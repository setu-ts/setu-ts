/**
 * MultiTenancyService tests.
 */
import { describe, expect, it } from 'vitest';
import { MultiTenancyService } from '../../src/services/multi-tenancy-service.ts';
import { TenantDataStoreNotReadyError, TenantNotResolvedError } from '../../src/errors.ts';
import { TenantCheck } from '../../src/registry/tenant-check.ts';
import { none, some } from '@setu-ts/common';
import { createFakeContext } from '../fixtures/fake-context.ts';
import type { ITenantDataStore } from '../../src/interfaces/index.ts';

describe('multi tenancy service', () => {
  it('MultiTenancyService — getCurrentTenant returns tenant', () => {
    const store = {} as unknown as ITenantDataStore;
    const service = new MultiTenancyService({ store });
    const ctx = createFakeContext({
      tenant: { id: 'acme' },
    });
    expect(service.getCurrentTenant(ctx)?.id).toEqual('acme');
  });

  it('MultiTenancyService — getCurrentTenant returns undefined when no tenant', () => {
    const store = {} as unknown as ITenantDataStore;
    const service = new MultiTenancyService({ store });
    const ctx = createFakeContext();
    expect(service.getCurrentTenant(ctx)).toEqual(undefined);
  });

  it('MultiTenancyService — getRepository throws without tenant', () => {
    const store = {} as unknown as ITenantDataStore;
    const service = new MultiTenancyService({ store });
    const ctx = createFakeContext();
    expect(() => service.getRepository<typeof ctx>(ctx, 'User')).toThrow(TenantNotResolvedError);
  });

  it('MultiTenancyService — getRepository returns repo with tenant', () => {
    const store = {} as unknown as ITenantDataStore;
    const service = new MultiTenancyService({ store });
    const tenant = { id: 'acme' };
    const fakeRequest = {
      method: 'GET',
      url: 'https://example.com/',
      path: '/',
      headers: new Headers(),
      json: () => Promise.resolve({}),
      text: () => Promise.resolve(''),
      bytes: () => Promise.resolve(new Uint8Array()),
    };
    const ctx = {
      ...createFakeContext(),
      request: { ...fakeRequest, tenant },
    } as unknown as import('@setu-ts/common').IRequestContext;
    const repo = service.getRepository<unknown, string>(ctx, 'User');
    // Verify it satisfies ITenantRepository surface
    expect(typeof repo.findAll === 'function').toBeTruthy();
    expect(typeof repo.findById === 'function').toBeTruthy();
    expect(typeof repo.find === 'function').toBeTruthy();
    expect(typeof repo.create === 'function').toBeTruthy();
    expect(typeof repo.update === 'function').toBeTruthy();
    expect(typeof repo.delete === 'function').toBeTruthy();
  });

  it('MultiTenancyService — prefixCacheKey default separator', () => {
    const store = {} as unknown as ITenantDataStore;
    const service = new MultiTenancyService({ store });
    expect(service.prefixCacheKey('t1', 'k')).toEqual('2:t1:k');
  });

  it('MultiTenancyService — prefixCacheKey uses configured separator', () => {
    const store = {} as unknown as ITenantDataStore;
    const service = new MultiTenancyService({ store, separator: '/' });
    expect(service.prefixCacheKey('t1', 'k')).toEqual('2/t1/k');
  });

  it('MultiTenancyService — prefixCacheKey with dash separator', () => {
    const store = {} as unknown as ITenantDataStore;
    const service = new MultiTenancyService({ store, separator: '-' });
    expect(service.prefixCacheKey('t1', 'k')).toEqual('2-t1-k');
  });

  // V13-284: a tenant id that contains the separator must not reach another
  // tenant's keys, through the full call or through the middleware's stamp.
  for (const separator of [':', '::', '/', '-', '|']) {
    it(`MultiTenancyService — prefixCacheKey cannot be forged across tenants (separator ${JSON.stringify(separator)})`, () => {
      const service = new MultiTenancyService({ store: {} as never, separator });
      const forged = `a${separator}b`;
      expect(service.prefixCacheKey(forged, 'c')).not.toEqual(
        service.prefixCacheKey('a', `b${separator}c`),
      );
      expect(service.prefixCacheKey(forged, '') + 'secret').not.toEqual(
        service.prefixCacheKey('a', '') + `b${separator}secret`,
      );
      // The id is recoverable from the key's own length field.
      const key = service.prefixCacheKey(forged, 'c');
      const length = Number(key.slice(0, key.indexOf(separator)));
      expect(key.slice(key.indexOf(separator) + separator.length).slice(0, length)).toBe(forged);
    });
  }

  it('MultiTenancyService — getCurrentTenant returns tenant from ctx.request.tenant', () => {
    const store = {} as unknown as ITenantDataStore;
    const service = new MultiTenancyService({ store });
    // Create a context where request.tenant is set (simulating middleware has run).
    const fakeRequest = {
      method: 'GET' as const,
      url: 'https://example.com/' as string,
      path: '/' as string,
      headers: new Headers(),
      json: () => Promise.resolve({}),
      text: () => Promise.resolve(''),
      bytes: () => Promise.resolve(new Uint8Array()),
    };
    const ctx = {
      id: 'test-id',
      request: { ...fakeRequest, tenant: { id: 'resolved-tenant' } },
      response: {} as import('@setu-ts/common').IResponse,
      services: new Map(),
      params: {},
      query: {},
      state: new Map(),
      startTime: Date.now(),
      signal: undefined as AbortSignal | undefined,
    } as unknown as import('@setu-ts/common').IRequestContext;
    expect(service.getCurrentTenant(ctx)?.id).toEqual('resolved-tenant');
  });

  it('MultiTenancyService — getRepositoryFor before binding throws TenantDataStoreNotReadyError (M101c, V8-8)', () => {
    // A factory `dataStore` constructs the service with no store; the resolved
    // one arrives via `bindStore` from the plugin's `onInit`. A repository
    // request before that point must fail loudly with the named error.
    const service = new MultiTenancyService({});
    expect(() => service.getRepositoryFor('acme', 'User')).toThrow(TenantDataStoreNotReadyError);
  });

  it('MultiTenancyService — getRepositoryFor after binding delegates to the store (M101c, V8-8)', () => {
    const service = new MultiTenancyService({});
    const store = {} as unknown as ITenantDataStore;
    service.bindStore(store);
    // A bound store means the repository is produced (the store is reached);
    // it no longer throws the not-ready refusal.
    const repo = service.getRepositoryFor('acme', 'User');
    expect(typeof repo.findAll === 'function').toBeTruthy();
  });

  it('MultiTenancyService — getRepository before binding throws TenantDataStoreNotReadyError (M101c, V8-8)', () => {
    const service = new MultiTenancyService({});
    const fakeRequest = {
      method: 'GET' as const,
      url: 'https://example.com/' as string,
      path: '/' as string,
      headers: new Headers(),
      json: () => Promise.resolve({}),
      text: () => Promise.resolve(''),
      bytes: () => Promise.resolve(new Uint8Array()),
    };
    const ctx = {
      id: 'test-id',
      request: { ...fakeRequest, tenant: { id: 'acme' } },
      response: {} as import('@setu-ts/common').IResponse,
      services: new Map(),
      params: {},
      query: {},
      state: new Map(),
      startTime: Date.now(),
      signal: undefined as AbortSignal | undefined,
    } as unknown as import('@setu-ts/common').IRequestContext;
    expect(() => service.getRepository<unknown, string>(ctx, 'User')).toThrow(
      TenantDataStoreNotReadyError,
    );
  });

  it('lookupTenant with no registry answers some({ id }) — what the HTTP path admits (M127 §3.9)', async () => {
    const service = new MultiTenancyService({ store: {} as unknown as ITenantDataStore });
    const result = await service.lookupTenant('anything');
    expect(result.present && result.value).toEqual({ id: 'anything' });
  });

  it('lookupTenant delegates to the shared check', async () => {
    const calls: string[] = [];
    const check = new TenantCheck({
      configured: true,
      registry: {
        lookup: (id) => {
          calls.push(id);
          return Promise.resolve(id === 'acme' ? some({ id, name: 'Acme' }) : none());
        },
      },
    });
    const service = new MultiTenancyService({ check });
    const hit = await service.lookupTenant('acme');
    expect(hit.present && hit.value).toEqual({ id: 'acme', name: 'Acme' });
    expect((await service.lookupTenant('initech')).present).toBe(false);
    expect(calls).toEqual(['acme', 'initech']);
  });

  it('lookupTenant answers none() for a malformed payload id, with or without a registry, never throwing', async () => {
    const malformed: unknown[] = [undefined, null, 42, '', { id: 'acme' }, ['acme']];
    const calls: string[] = [];
    const configured = new MultiTenancyService({
      check: new TenantCheck({
        configured: true,
        registry: {
          lookup: (id) => {
            calls.push(id);
            return Promise.resolve(some({ id }));
          },
        },
      }),
    });
    const unconfigured = new MultiTenancyService({ store: {} as unknown as ITenantDataStore });
    for (const service of [configured, unconfigured]) {
      for (const id of malformed) {
        const result = await service.lookupTenant(id as string);
        expect(result.present, String(id)).toBe(false);
      }
    }
    expect(calls).toEqual([]);
  });
});
