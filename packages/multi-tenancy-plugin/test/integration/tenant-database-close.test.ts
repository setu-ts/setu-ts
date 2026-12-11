/**
 * The kernel-app close path for the tenant data store's DATABASE arm (M148):
 * `app.stop()` must close the per-tenant database services the store built.
 *
 * The multi-tenancy plugin registers a lifecycle close that calls
 * `resolvedStore?.close?.()` — the factory-resolved store's `close()` — which
 * closes every open per-tenant service. This test boots a real kernel app with
 * `database: 'database-per-tenant'` and a `databases` option over one recording
 * fake adapter, drives a tenant write through the ctx-free
 * `getRepositoryFor` entry (which acquires and connects the tenant's service),
 * stops the app, and proves the adapter was disconnected — the store's close
 * reached the per-tenant service, not just the plugin's own.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { CAPABILITIES } from '@setu-ts/common';
import type {
  EntityKey,
  IAdapterTransaction,
  IDataSource,
  IDatabaseAdapter,
  IMultiTenancyService,
} from '@setu-ts/common';
import {
  createDatabaseTenantDataStore,
  DatabasePlugin,
  type DatabasePluginOptions,
} from '@setu-ts/database-plugin';
import { MultiTenancyPlugin } from '../../src/index.ts';

/** A recording per-tenant adapter: connect/disconnect are observable. */
class FakeTenantAdapter implements IDatabaseAdapter {
  readonly rows = new Map<string, Record<string, unknown>>();
  connected = false;
  disconnected = false;

  // eslint-disable-next-line require-await
  async connect(): Promise<void> {
    this.connected = true;
    this.disconnected = false;
  }

  // eslint-disable-next-line require-await
  async disconnect(): Promise<void> {
    this.disconnected = true;
  }

  isReady(): boolean {
    return this.connected && !this.disconnected;
  }

  createDataSource(): IDataSource {
    return new FakeTenantDataSource(this);
  }

  // eslint-disable-next-line require-await
  async beginTransaction(): Promise<IAdapterTransaction> {
    return {
      createDataSource: (): IDataSource => new FakeTenantDataSource(this),
      async commit(): Promise<void> {},
      async rollback(): Promise<void> {},
    };
  }

  // eslint-disable-next-line require-await
  async rawQuery<T>(): Promise<T[]> {
    return [];
  }
}

/** The row store behind the tenant's repository calls. */
class FakeTenantDataSource implements IDataSource {
  constructor(private readonly adapter: FakeTenantAdapter) {}

  // eslint-disable-next-line require-await
  async findAll(): Promise<Record<string, unknown>[]> {
    return [...this.adapter.rows.values()];
  }

  // eslint-disable-next-line require-await
  async findById(id: EntityKey): Promise<Record<string, unknown> | null> {
    return this.adapter.rows.get(String(id)) ?? null;
  }

  // eslint-disable-next-line require-await
  async create(data: Partial<Record<string, unknown>>): Promise<Record<string, unknown>> {
    const row = { id: String(data['id'] ?? 'gen'), ...data };
    this.adapter.rows.set(String(row['id']), row);
    return row;
  }

  // eslint-disable-next-line require-await
  async update(
    id: EntityKey,
    data: Partial<Record<string, unknown>>,
  ): Promise<Record<string, unknown>> {
    const existing = this.adapter.rows.get(String(id));
    if (existing === undefined) throw new Error(`no row ${String(id)}`);
    const merged = { ...existing, ...data };
    this.adapter.rows.set(String(id), merged);
    return merged;
  }

  // eslint-disable-next-line require-await
  async delete(id: EntityKey): Promise<boolean> {
    return this.adapter.rows.delete(String(id));
  }

  // eslint-disable-next-line require-await
  async count(): Promise<number> {
    return this.adapter.rows.size;
  }
}

describe('tenant database arm — the kernel-app close path (M148)', () => {
  it('app.stop() disconnects the per-tenant service the store built', async () => {
    const adapter = new FakeTenantAdapter();
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        MultiTenancyPlugin({
          resolver: 'header',
          database: 'database-per-tenant',
          dataStore: createDatabaseTenantDataStore({
            databases: (): DatabasePluginOptions => ({ type: 'custom', adapter }),
          }),
        }),
        DatabasePlugin({ type: 'memory' }),
      ],
    });
    try {
      await app.start();
      const tenancy = app.services.get<IMultiTenancyService>(CAPABILITIES.MULTI_TENANCY);
      // The ctx-free entry: the write acquires tenant `a`'s service — which
      // builds and connects it over the fake adapter.
      await tenancy.getRepositoryFor('a', 'Patient').create({ id: '1', name: 'Ada' });
      expect(adapter.connected).toBe(true);
      expect(adapter.disconnected).toBe(false);
      expect(adapter.rows.has('1')).toBe(true);
    } finally {
      await app.stop();
    }
    // The plugin's lifecycle close ran the store's `close()`, which closed
    // the per-tenant service: the adapter is disconnected.
    expect(adapter.disconnected).toBe(true);
  });
});
