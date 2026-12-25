/**
 * Shared data-change hooks across services over DIFFERENT adapters: the
 * root service on the memory adapter and a per-tenant service (database
 * per tenant, through `TenantDatabases`) on the Prisma fake. Each write is
 * matched through the WRITING service's own adapter key — the tenant write
 * through `post` reaches a subscription on `Post` (the Prisma key folds the
 * spelling), while the root's memory key keeps `post` and `Post` apart, so
 * the same subscription is silent for it.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type { DataChangeEvent } from '@setu-ts/common';

import { MemoryAdapter } from '../../src/adapters/memory/memory-adapter.ts';
import type { DatabasePluginOptions } from '../../src/index.ts';
import { DatabaseService } from '../../src/services/database-service.ts';
import { DataChangeHooks } from '../../src/services/data-change-hooks.ts';
import {
  DEFAULT_ACQUIRE_TIMEOUT_MS,
  DEFAULT_MAX_OPEN,
  TenantDatabases,
} from '../../src/tenancy/tenant-databases.ts';
import { createFakePrismaClient } from '../fixtures/fake-prisma-client.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';

describe('shared hooks match through the writing service’s adapter key', () => {
  it('delivers a tenant write through post to a Post subscription, and keeps the root memory service exact', async () => {
    // ONE registry shared by root and tenant services — what the plugin
    // hands both when database-per-tenant is configured.
    const hooks = new DataChangeHooks();
    const events: DataChangeEvent[] = [];
    hooks.subscribe({ entities: ['Post'], before: true }, (event) => {
      events.push(event);
      return Promise.resolve();
    });

    // The ROOT service over the memory adapter: its key is the identity.
    const rootAdapter = new MemoryAdapter();
    await rootAdapter.connect();
    const root = new DatabaseService(
      rootAdapter,
      (entity) => rootAdapter.createDataSource(entity),
      'memory',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      hooks,
    );

    // The TENANT pool builds every per-tenant service over the Prisma fake,
    // with the SAME hooks registry.
    const tenants = new TenantDatabases({
      databases: (): DatabasePluginOptions => ({
        type: 'prisma',
        options: { prismaClient: createFakePrismaClient() },
      }),
      maxOpen: DEFAULT_MAX_OPEN,
      acquireTimeoutMs: DEFAULT_ACQUIRE_TIMEOUT_MS,
      minOpenMs: 0,
      runtime: createFakeRuntime(),
      logger: undefined,
      hooks,
      onClose: undefined,
    });
    const lease = await tenants.acquire('tenant-one');
    try {
      // The tenant write through 'post' — the PRISMA service keys 'post' and
      // 'Post' to one delegate, so the subscription matches.
      await lease.service.getRepository<Record<string, unknown>>('post').create({
        id: 'p1',
        title: 'a',
      });
      expect(events.map((event) => event.entity)).toEqual(['post']);
      expect(events[0]?.after).toMatchObject({ title: 'a' });

      // The ROOT write through 'post' — the MEMORY service keys by exact
      // name, and 'post' is not the listed 'Post'. Nothing is delivered.
      await root.getRepository<Record<string, unknown>>('post').create({ id: 'r1', title: 'b' });
      expect(events.map((event) => event.entity)).toEqual(['post']);

      // The root's same-spelling control still matches, by exact name.
      await root.getRepository<Record<string, unknown>>('Post').create({ id: 'r2', title: 'c' });
      expect(events.map((event) => event.entity)).toEqual(['post', 'Post']);
    } finally {
      lease.release();
      await tenants.close();
      await root.close();
    }
  });
});
