/**
 * The inbox wired through a REAL kernel application (M108 §3.2, §3.6, §3.8,
 * §3.11): `createApplication` with the real `SchedulerPlugin`, the real memory
 * `DatabasePlugin` and its inbox bridge, and the default in-memory broker.
 *
 * Every business write goes through the unit of work the inbox hands the
 * handler, and every claim is read back through the database.
 *
 * @module
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IInboxStore, IMessageBroker, IPlugin, IServiceRegistry } from '@setu-ts/common';
import { CAPABILITIES, INBOX_RECORD_KIND } from '@setu-ts/common';
import {
  createDatabaseInboxStore,
  DatabasePlugin,
  InboxStoreUnavailableError,
} from '@setu-ts/database-plugin';
import type { IDatabaseService, IUnitOfWork } from '@setu-ts/database-plugin';
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { HealthPlugin } from '@setu-ts/health-plugin';
import { SchedulerPlugin } from '@setu-ts/scheduler-plugin';
import { createMockPlugin } from '@setu-ts/testing';

import {
  InboxPurgeUnscheduledError,
  InboxStoreVerifyTimeoutError,
  InMemoryBroker,
  MessagingPlugin,
  onIntegrationEvent,
} from '../../src/index.ts';
import type { IInbox, InboxOptions, MessagingPluginOptions } from '../../src/index.ts';
import type { SubscriptionEntry } from '../../src/index.ts';
import { InboxService } from '../../src/inbox/inbox-service.ts';
import { envelope, type Hired, hired } from '../fixtures/inbox.ts';

/** Polls a predicate until true or the deadline, without a fixed sleep. */
async function waitFor(predicate: () => boolean, label: string, timeoutMs = 5_000): Promise<void> {
  const started = performance.now();
  while (performance.now() - started < timeoutMs) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timeout waiting for ${label}`);
}

/** Lets dispatch work run before an absence is asserted. */
function settle(ms = 60): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

const apps: IKernelApplication[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
});

/** Builds and remembers an app: runtime, scheduler (unless omitted), memory database, messaging. */
function buildApp(opts: {
  inbox?: Partial<InboxOptions>;
  subscriptions?: SubscriptionEntry[];
  scheduler?: boolean;
  before?: IPlugin[];
}): IKernelApplication {
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      ...(opts.scheduler === false ? [] : [SchedulerPlugin()]),
      DatabasePlugin({ type: 'memory' }),
      ...(opts.before ?? []),
      MessagingPlugin({
        inbox: { store: createDatabaseInboxStore(), ...opts.inbox },
        subscriptions: opts.subscriptions ?? [],
      } as MessagingPluginOptions),
    ],
  });
  apps.push(app);
  return app;
}

/** A handler that writes one `Person` row through the inbox's unit of work. */
function writingHandler(calls: string[], fail?: () => boolean) {
  return async (payload: Hired, _e: unknown, _m: unknown, uow: IUnitOfWork) => {
    calls.push(payload.personId);
    await uow.getRepository<Record<string, unknown>>('Person').create({ id: payload.personId });
    if (fail?.()) throw new Error('handler failed after its write');
  };
}

function people(app: IKernelApplication): Promise<Record<string, unknown>[]> {
  return app.services
    .get<IDatabaseService>(CAPABILITIES.DATABASE)
    .getRepository<Record<string, unknown>>('Person')
    .findAll();
}

function inboxRows(app: IKernelApplication): Promise<Record<string, unknown>[]> {
  return app.services
    .get<IDatabaseService>(CAPABILITIES.DATABASE)
    .getRepository<Record<string, unknown>>('Inbox')
    .findAll();
}

function publish(app: IKernelApplication, id: string, data?: unknown): Promise<void> {
  return app.services
    .get<IMessageBroker>(CAPABILITIES.MESSAGING)
    .publish(hired.topic, envelope(id, data));
}

describe('inbox through a real kernel app', () => {
  it('skips a duplicate delivery; the business row and marker are written once', async () => {
    const calls: string[] = [];
    const app = buildApp({
      subscriptions: [
        onIntegrationEvent(hired, writingHandler(calls), { inbox: { consumer: 'payroll' } }),
      ],
    });
    await app.start();

    await publish(app, 'e-1');
    await waitFor(() => calls.length === 1, 'first delivery');
    await publish(app, 'e-1');
    await settle();

    expect(calls).toEqual(['p-1']);
    expect(await people(app)).toHaveLength(1);
    const rows = await inboxRows(app);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: INBOX_RECORD_KIND,
      consumer: 'payroll',
      status: 'processed',
      envelopeId: 'e-1',
    });
  });

  it('two consumer names each process the same event once', async () => {
    const payroll: string[] = [];
    const audit: string[] = [];
    const app = buildApp({
      subscriptions: [
        onIntegrationEvent(
          hired,
          (p) => {
            payroll.push(p.personId);
          },
          { inbox: { consumer: 'payroll' } },
        ),
        onIntegrationEvent(
          hired,
          (p) => {
            audit.push(p.personId);
          },
          { inbox: { consumer: 'audit' } },
        ),
      ],
    });
    await app.start();

    await publish(app, 'e-1');
    await waitFor(() => payroll.length === 1 && audit.length === 1, 'both consumers');
    await publish(app, 'e-1');
    await settle();

    expect([payroll, audit]).toEqual([['p-1'], ['p-1']]);
    expect(await inboxRows(app)).toHaveLength(2);
  });

  it('a failing handler rolls back its write AND the marker; the next delivery succeeds', async () => {
    const calls: string[] = [];
    let failures = 1;
    const app = buildApp({
      subscriptions: [
        onIntegrationEvent(
          hired,
          writingHandler(calls, () => failures-- > 0),
          {
            inbox: { consumer: 'payroll' },
          },
        ),
      ],
    });
    await app.start();

    await publish(app, 'e-1');
    await waitFor(() => calls.length === 1, 'first attempt');
    await settle();
    expect(await people(app)).toEqual([]);
    expect(await inboxRows(app)).toEqual([]);

    // The in-memory broker does not redeliver: the second delivery stands in for it.
    await publish(app, 'e-1');
    await waitFor(() => calls.length === 2, 'second attempt');
    await settle();
    expect(await people(app)).toHaveLength(1);
    expect((await inboxRows(app)).map((row) => row.status)).toEqual(['processed']);
  });

  it('parks after maxAttempts, lists it, and release retry lets it run again', async () => {
    let fail = true;
    const calls: string[] = [];
    const app = buildApp({
      inbox: { maxAttempts: 2 },
      before: [HealthPlugin({ details: true })],
      subscriptions: [
        onIntegrationEvent(
          hired,
          writingHandler(calls, () => fail),
          {
            inbox: { consumer: 'payroll' },
          },
        ),
      ],
    });
    await app.start();
    const inbox = app.services.get<IInbox>(CAPABILITIES.INBOX);

    await publish(app, 'e-1');
    await waitFor(() => calls.length === 1, 'attempt 1');
    await publish(app, 'e-1');
    await waitFor(() => calls.length === 2, 'attempt 2');
    await settle();
    const [parked] = await inbox.parked();
    expect(parked).toMatchObject({ consumer: 'payroll', envelopeId: 'e-1', attempts: 2 });

    const ready = await app.inject({ method: 'GET', url: '/ready' });
    expect(ready.statusCode).toBe(200);
    expect(ready.json<{ checks: Record<string, unknown> }>().checks.inbox).toMatchObject({
      status: 'up',
      data: { parked: 1, reasons: ['parked-rows'] },
    });

    // Parked: a redelivery is skipped.
    await publish(app, 'e-1');
    await settle();
    expect(calls).toHaveLength(2);

    fail = false;
    const released = await inbox.release(parked!.rowId, 'retry');
    expect(released).toEqual({ topic: hired.topic, envelope: envelope('e-1') });
    await app.services
      .get<IMessageBroker>(CAPABILITIES.MESSAGING)
      .publish(released.topic, released.envelope);
    await waitFor(() => calls.length === 3, 'retried delivery');
    await settle();
    expect(await people(app)).toHaveLength(1);
    expect(await inbox.parked()).toEqual([]);
  });

  it('the scheduled purge removes markers older than retainMs, parked ones included', async () => {
    const app = buildApp({ inbox: { retainMs: 60_000, purge: { intervalMs: 20 } } });
    await app.start();
    const repo = app.services
      .get<IDatabaseService>(CAPABILITIES.DATABASE)
      .getRepository<Record<string, unknown>>('Inbox');
    const row = (id: string, status: string, updatedAt: number) => ({
      id,
      kind: INBOX_RECORD_KIND,
      consumer: 'payroll',
      topic: hired.topic,
      status,
      attempts: 0,
      updatedAt,
      envelopeId: null,
      lastError: null,
      envelope: status === 'parked' ? '{"personal":"data"}' : null,
    });
    await repo.create(row('a'.repeat(64), 'processed', 1));
    await repo.create(row('b'.repeat(64), 'parked', 1));
    // Inside the window: kept, so an operator can still release it.
    await repo.create(row('c'.repeat(64), 'parked', Date.now()));
    await settle(150);
    expect((await repo.findAll()).map((r) => r.id)).toEqual(['c'.repeat(64)]);
  });

  it('closes when neither the purge job nor the warning about it can be handled', async () => {
    const warn = vi.fn((_message: string): void => {
      throw new Error('sink closed');
    });
    const app = buildApp({
      scheduler: false,
      before: [
        createMockPlugin({ name: 'logger', service: { warn, error: warn, info: () => {} } }),
        createMockPlugin({
          name: CAPABILITIES.SCHEDULER,
          service: {
            every: () => Promise.resolve(),
            remove: () => Promise.reject(new Error('scheduler gone')),
          },
        }),
      ],
    });
    await app.start();
    await app.stop();
    expect(warn.mock.calls.map(([message]) => message)).toEqual([
      'inbox: could not remove the purge job while stopping',
    ]);
  });

  it('refuses start() without a scheduler unless the purge is unscheduled', async () => {
    await expect(buildApp({ scheduler: false }).start()).rejects.toBeInstanceOf(
      InboxPurgeUnscheduledError,
    );
    const manual = buildApp({ scheduler: false, inbox: { purge: { schedule: false } } });
    await manual.start();
    expect(await manual.services.get<IInbox>(CAPABILITIES.INBOX).purge()).toBe(0);
  });

  it('refuses start() when the store is refused or never answers verify()', async () => {
    const refused = createApplication({
      plugins: [
        RuntimePlugin(),
        SchedulerPlugin(),
        DatabasePlugin({ type: 'memory' }),
        MessagingPlugin({
          inbox: {
            store: (services: IServiceRegistry) => {
              const store = createDatabaseInboxStore()(services);
              return {
                ...bound(store),
                verify: () =>
                  Promise.reject(new InboxStoreUnavailableError('Inbox', 'entity-unavailable')),
              };
            },
          },
        }),
      ],
    });
    apps.push(refused);
    await expect(refused.start()).rejects.toBeInstanceOf(InboxStoreUnavailableError);

    const hung = buildApp({
      inbox: {
        storeTimeoutMs: 30,
        store: { ...bound(fakeVerifyStore()), verify: () => new Promise<void>(() => {}) },
      },
    });
    await expect(hung.start()).rejects.toBeInstanceOf(InboxStoreVerifyTimeoutError);
  });

  it('accepts a store instance, and a store whose verify is slow is verified before subscribing', async () => {
    const calls: string[] = [];
    let verified = false;
    const app = buildApp({
      inbox: {
        store: (services: IServiceRegistry) => {
          const store = createDatabaseInboxStore()(services);
          return {
            ...bound(store),
            verify: async () => {
              await settle(40);
              await store.verify();
              verified = true;
            },
          };
        },
      },
      subscriptions: [
        onIntegrationEvent(
          hired,
          (p) => {
            calls.push(p.personId);
          },
          { inbox: { consumer: 'payroll' } },
        ),
      ],
    });
    await app.start();
    expect(verified).toBe(true);
    await publish(app, 'e-1');
    await waitFor(() => calls.length === 1, 'delivery');
  });

  it('commits an inbox delivery while the broker disconnects', async () => {
    const calls: string[] = [];
    const app = buildApp({
      subscriptions: [
        onIntegrationEvent(hired, writingHandler(calls), { inbox: { consumer: 'payroll' } }),
      ],
    });
    await app.start();
    const disconnect = InMemoryBroker.prototype.disconnect;
    const close = vi
      .spyOn(InMemoryBroker.prototype, 'disconnect')
      .mockImplementationOnce(async function (this: InMemoryBroker) {
        try {
          await publish(app, 'e-stop');
          await vi.waitFor(async () => {
            expect(await people(app)).toEqual([{ id: 'p-1' }]);
          });
        } finally {
          await disconnect.call(this);
        }
      });
    try {
      await app.stop();
      expect(calls).toEqual(['p-1']);
    } finally {
      close.mockRestore();
    }
  });

  it.each([false, true])(
    'closes the inbox after disconnect rejects (inbox also rejects: %s)',
    async (both) => {
      const app = buildApp({});
      await app.start();
      const brokerError = new Error('broker close failed');
      const inboxError = new Error('inbox close failed');
      const disconnect = InMemoryBroker.prototype.disconnect;
      const closeBroker = vi
        .spyOn(InMemoryBroker.prototype, 'disconnect')
        .mockImplementationOnce(async function (this: InMemoryBroker) {
          await disconnect.call(this);
          throw brokerError;
        });
      const close = InboxService.prototype.close;
      const closeInbox = vi.spyOn(InboxService.prototype, 'close').mockImplementationOnce(function (
        this: InboxService,
      ) {
        close.call(this);
        if (both) throw inboxError;
      });
      try {
        const stopped = app.stop();
        if (both) {
          await expect(stopped).rejects.toThrow(AggregateError);
          await expect(stopped).rejects.toMatchObject({ errors: [brokerError, inboxError] });
        } else {
          await expect(stopped).rejects.toBe(brokerError);
        }
        expect(closeInbox).toHaveBeenCalledOnce();
        expect(closeBroker).toHaveBeenCalledBefore(closeInbox);
      } finally {
        closeBroker.mockRestore();
        closeInbox.mockRestore();
      }
    },
  );
});

/** Every method of a store, bound, so a spread copy still works. */
function bound(store: IInboxStore): IInboxStore {
  return {
    find: (id) => store.find(id),
    run: (marker, work) => store.run(marker, work),
    recordFailure: (ids, update) => store.recordFailure(ids, update),
    park: (marker) => store.park(marker),
    parked: (limit) => store.parked(limit),
    release: (ids, action, now) => store.release(ids, action, now),
    stats: () => store.stats(),
    purge: (before, limit) => store.purge(before, limit),
    verify: () => store.verify(),
  };
}

/** A store that only needs to exist for a verify() test. */
function fakeVerifyStore(): IInboxStore {
  const reject = () => Promise.reject(new Error('unused'));
  return {
    find: reject,
    run: reject,
    recordFailure: reject,
    park: reject,
    parked: reject,
    release: reject,
    stats: reject,
    purge: reject,
    verify: () => Promise.resolve(),
  };
}
