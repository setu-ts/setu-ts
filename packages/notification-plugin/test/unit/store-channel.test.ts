/**
 * The store channel: the `{ provider: 'store', store }` arm, `to.user` as the
 * recipient, JSON-only metadata, the one-store-channel rule, the inbox
 * capability, the `RegistryFactory` store resolved in `onInit`, and the
 * unchanged channels beside it.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import { CAPABILITIES, describeValueKind } from '@setu-ts/common';
import type {
  INotificationInbox,
  INotificationStore,
  INotifier,
  IPlugin,
  IPluginContext,
  IRuntimeServices,
  JsonValue,
  StoredNotification,
} from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import {
  createChannel,
  createProvider,
  MemoryNotificationStore,
  NotificationInboxService,
  NotificationPlugin,
  NotificationService,
  NotificationStoreNotReadyError,
  SlackChannel,
  SmsChannel,
  StoreChannel,
} from '../../src/index.ts';
import { createFakeContext } from '../fixtures/fake-context.ts';
import { createFakeNotificationHttp } from '../fixtures/fake-notification-http.ts';

/** A recording store: every `insert` is kept as received. */
function recordingStore(): INotificationStore & { inserted: unknown[] } {
  const inner = new MemoryNotificationStore({ now: () => 1_000 });
  const inserted: unknown[] = [];
  return {
    inserted,
    insert(notification: {
      readonly recipient: string;
      readonly subject?: string;
      readonly body: string;
      readonly data?: Readonly<Record<string, JsonValue>>;
    }): Promise<StoredNotification> {
      inserted.push(notification);
      return inner.insert(notification);
    },
    list: (r, o) => inner.list(r, o),
    countUnread: (r) => inner.countUnread(r),
    markRead: (r, ids) => inner.markRead(r, ids),
    markAllRead: (r) => inner.markAllRead(r),
    delete: (r, ids) => inner.delete(r, ids),
  };
}

/** A fake context whose `onInit` hooks are captured so a test can run them. */
function contextWithInit(): {
  ctx: IPluginContext;
  registered: Map<string, unknown>;
  runInit: () => Promise<void>;
} {
  const { ctx, registered } = createFakeContext();
  const hooks: (() => void | Promise<void>)[] = [];
  const withInit = {
    ...ctx,
    lifecycle: { ...ctx.lifecycle, onInit: (fn: () => void | Promise<void>) => hooks.push(fn) },
  } as unknown as IPluginContext;
  return {
    ctx: withInit,
    registered,
    runInit: async () => {
      for (const hook of hooks) await hook();
    },
  };
}

describe('StoreChannel', () => {
  it('inserts { recipient: to.user, subject, body, data } with JSON metadata as data', async () => {
    const store = recordingStore();
    const channel = new StoreChannel('inbox', store);
    await channel.send({
      channels: ['inbox'],
      to: { user: 'u1' },
      subject: 'Shipped',
      body: 'Your order shipped',
      metadata: {
        orderId: 42,
        tags: ['a', null, true],
        nested: { ok: false, skip: undefined },
        bare: Object.assign(Object.create(null) as object, { k: 'v' }),
        dropped: undefined,
      },
    });
    expect(store.inserted).toEqual([
      {
        recipient: 'u1',
        subject: 'Shipped',
        body: 'Your order shipped',
        data: { orderId: 42, tags: ['a', null, true], nested: { ok: false }, bare: { k: 'v' } },
      },
    ]);
    const data = (store.inserted[0] as { data: Record<string, unknown> }).data;
    expect('dropped' in data).toBe(false);
    expect('skip' in (data.nested as object)).toBe(false);
  });

  it('inserts no subject and no data when the message has neither', async () => {
    const store = recordingStore();
    await new StoreChannel('inbox', store).send({
      channels: ['inbox'],
      to: { user: 'u1' },
      body: 'b',
    });
    expect(store.inserted).toEqual([{ recipient: 'u1', body: 'b' }]);
  });

  it('copies metadata, so a later change to it does not reach the stored data', async () => {
    const store = recordingStore();
    const metadata = { nested: { n: 1 } };
    await new StoreChannel('inbox', store).send({
      channels: ['inbox'],
      to: { user: 'u1' },
      body: 'b',
      metadata,
    });
    metadata.nested.n = 2;
    expect((await store.list('u1')).items[0]?.data).toEqual({ nested: { n: 1 } });
  });

  it('keeps a __proto__ metadata key as an own property of the stored copy', async () => {
    const store = recordingStore();
    // JSON.parse — the realistic source of caller-named keys — defines
    // `__proto__` as an OWN property; the stored copy must keep it as data
    // and never let it become the copy's prototype.
    const metadata = JSON.parse('{"__proto__": {"role": "admin"}, "a": 1}') as Record<
      string,
      unknown
    >;
    await new StoreChannel('inbox', store).send({
      channels: ['inbox'],
      to: { user: 'u1' },
      body: 'b',
      metadata,
    });
    const data = (store.inserted[0] as { data: Record<string, JsonValue> }).data;
    expect(Object.keys(data)).toEqual(['__proto__', 'a']);
    expect(Object.prototype.hasOwnProperty.call(data, '__proto__')).toBe(true);
    // The injected value is data, not the prototype: nothing inherits
    // `role`, and a store reading `data.role` sees undefined.
    expect((data as { role?: unknown }).role).toBeUndefined();
    expect(Object.getPrototypeOf(data)).toBe(Object.prototype);
    expect(data['__proto__']).toEqual({ role: 'admin' });
  });

  it.each([
    ['', { email: 'a@example.com' }],
    ['empty ', { user: '' }],
  ])('fails when to.user is %smissing, like a missing address', async (_label, to) => {
    const store = recordingStore();
    await expect(
      new StoreChannel('inbox', store).send({ channels: ['inbox'], to, body: 'b' }),
    ).rejects.toThrow(new Error('Store channel requires "to.user"'));
    expect(store.inserted).toEqual([]);
  });

  it.each([
    ['an operator object', { $ne: null }],
    ['a number', 42],
    ['an array', ['u1']],
  ])('refuses %s as to.user before the store sees it', async (_label, user) => {
    const store = recordingStore();
    const to = { user } as unknown as { user: string };
    await expect(
      new StoreChannel('inbox', store).send({ channels: ['inbox'], to, body: 'b' }),
    ).rejects.toThrow(
      new TypeError(
        `StoreChannel.send: recipient must be a non-empty string; received ${describeValueKind(user)}`,
      ),
    );
    expect(store.inserted).toEqual([]);
  });

  class Money {
    constructor(readonly cents: number) {}
  }
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  // A prototype chain with no `constructor` anywhere on it.
  const unnamed = Object.create(Object.create(null) as object) as object;

  it.each([
    ['a Date', { when: new Date(0) }, 'metadata.when is an instance of Date'],
    ['a bigint', { n: 1n }, 'metadata.n is a bigint'],
    ['a function', { f: () => 1 }, 'metadata.f is a function'],
    ['a symbol', { s: Symbol('x') }, 'metadata.s is a symbol'],
    ['NaN', { n: Number.NaN }, 'metadata.n is the non-finite number NaN'],
    ['Infinity', { n: Number.POSITIVE_INFINITY }, 'metadata.n is the non-finite number Infinity'],
    ['a class instance', { m: new Money(5) }, 'metadata.m is an instance of Money'],
    ['an unnamed prototype', { o: unnamed }, 'metadata.o is an instance of an unnamed class'],
    ['undefined in an array', { list: [1, undefined] }, 'metadata.list[1] is undefined'],
    ['a cycle', cyclic, 'metadata.self is a circular reference'],
    ['an array as metadata', [1] as unknown as Record<string, unknown>, 'metadata is an array'],
  ])(
    'fails with a TypeError naming the path for %s, and stores nothing',
    async (_l, metadata, text) => {
      const store = recordingStore();
      const sending = new StoreChannel('inbox', store).send({
        channels: ['inbox'],
        to: { user: 'u1' },
        body: 'b',
        metadata,
      });
      await expect(sending).rejects.toThrow(TypeError);
      await expect(sending).rejects.toThrow(
        `Store channel "inbox" keeps metadata as JSON, but ${text}`,
      );
      expect(store.inserted).toEqual([]);
    },
  );

  it('accepts the same object twice when it is not a cycle', async () => {
    const store = recordingStore();
    const shared = { k: 1 };
    await new StoreChannel('inbox', store).send({
      channels: ['inbox'],
      to: { user: 'u1' },
      body: 'b',
      metadata: { a: shared, b: shared },
    });
    expect(store.inserted).toEqual([
      { recipient: 'u1', body: 'b', data: { a: { k: 1 }, b: { k: 1 } } },
    ]);
  });

  it('send and sendSettled both go through the store channel', async () => {
    const store = recordingStore();
    const service = new NotificationService(new Map([['inbox', new StoreChannel('inbox', store)]]));
    await service.send({ channels: ['inbox'], to: { user: 'u1' }, body: 'one' });
    expect(
      await service.sendSettled({ channels: ['inbox'], to: { user: 'u1' }, body: 'two' }),
    ).toEqual([{ channel: 'inbox', ok: true }]);
    const bad = await service.sendSettled({
      channels: ['inbox'],
      to: { user: 'u1' },
      body: 'three',
      metadata: { when: new Date(0) },
    });
    expect(bad[0]).toMatchObject({ channel: 'inbox', ok: false, error: { name: 'TypeError' } });
    await expect(service.send({ channels: ['inbox'], to: {}, body: 'four' })).rejects.toThrow(
      AggregateError,
    );
    expect((store.inserted as { body: string }[]).map((n) => n.body)).toEqual(['one', 'two']);
  });
});

describe('createChannel / createProvider with a store config', () => {
  it('createProvider returns an instance store unchanged, with or without a context', () => {
    const store = recordingStore();
    expect(createProvider({ provider: 'store', store })).toBe(store);
  });

  it('createProvider calls a RegistryFactory with the context registry', () => {
    const { ctx } = createFakeContext();
    const store = recordingStore();
    let seen: unknown;
    const resolved = createProvider(
      {
        provider: 'store',
        store: (services) => {
          seen = services;
          return store;
        },
      },
      ctx,
    );
    expect(resolved).toBe(store);
    expect(seen).toBe(ctx.services);
  });

  it('createProvider refuses a RegistryFactory without a context', () => {
    expect(() => createProvider({ provider: 'store', store: () => recordingStore() })).toThrow(
      'Notification store channel: a RegistryFactory store needs the plugin context to resolve it',
    );
  });

  it('createProvider names the option when the factory throws', () => {
    const { ctx } = createFakeContext();
    expect(() =>
      createProvider(
        {
          provider: 'store',
          store: () => {
            throw new Error('no database');
          },
        },
        ctx,
      ),
    ).toThrow('Failed to resolve notification store: no database');
  });

  it('createChannel builds a StoreChannel that writes to the store', async () => {
    const store = recordingStore();
    const channel = createChannel('inbox', { provider: 'store', store });
    expect(channel).toBeInstanceOf(StoreChannel);
    expect(channel.name).toBe('inbox');
    await channel.send({ channels: ['inbox'], to: { user: 'u9' }, body: 'b' });
    expect(store.inserted).toEqual([{ recipient: 'u9', body: 'b' }]);
  });
});

describe('NotificationPlugin with a store channel', () => {
  it('refuses a second store channel when NotificationPlugin(...) is called, naming both', () => {
    expect(() =>
      NotificationPlugin({
        channels: {
          inbox: { provider: 'store', store: recordingStore() },
          slack: { provider: 'slack', options: { webhookUrl: 'https://hooks.slack.com/x' } },
          archive: { provider: 'store', store: recordingStore() },
        },
      }),
    ).toThrow(
      new Error(
        `NotificationPlugin accepts one store channel, but "inbox" and "archive" both use provider 'store'`,
      ),
    );
  });

  it('provides the inbox token with a store channel, and only then', () => {
    const withStore = NotificationPlugin({
      channels: { inbox: { provider: 'store', store: recordingStore() } },
    });
    expect(withStore.provides).toEqual([
      CAPABILITIES.NOTIFICATION,
      CAPABILITIES.NOTIFICATION_INBOX,
    ]);
    // An instance store needs no database ordering.
    expect(withStore.optionalDependencies).toEqual([CAPABILITIES.MAIL]);

    const without = NotificationPlugin({
      channels: {
        slack: { provider: 'slack', options: { webhookUrl: 'https://hooks.slack.com/x' } },
      },
    });
    expect(without.provides).toEqual([CAPABILITIES.NOTIFICATION]);
    const { ctx, registered } = createFakeContext();
    void without.register(ctx);
    expect(registered.has(CAPABILITIES.NOTIFICATION_INBOX)).toBe(false);
  });

  it('lists CAPABILITIES.DATABASE among optional dependencies for a RegistryFactory store', () => {
    const plugin = NotificationPlugin({
      channels: { inbox: { provider: 'store', store: () => recordingStore() } },
    });
    expect(plugin.optionalDependencies).toEqual([CAPABILITIES.MAIL, CAPABILITIES.DATABASE]);
  });

  it('with an instance store, registers a NotificationInboxService usable at once', async () => {
    const store = recordingStore();
    const plugin = NotificationPlugin({ channels: { inbox: { provider: 'store', store } } });
    const { ctx, registered } = createFakeContext();
    void plugin.register(ctx);
    const inbox = registered.get(CAPABILITIES.NOTIFICATION_INBOX) as INotificationInbox;
    expect(inbox).toBeInstanceOf(NotificationInboxService);
    expect('insert' in inbox).toBe(false);
    const notifier = registered.get(CAPABILITIES.NOTIFICATION) as INotifier;
    await notifier.send({ channels: ['inbox'], to: { user: 'u1' }, body: 'hello' });
    expect(await inbox.countUnread('u1')).toBe(1);
    expect((await inbox.list('u1')).items.map((i) => i.body)).toEqual(['hello']);
  });

  it('resolves a RegistryFactory store in onInit; before it, sends and inbox calls reject by name', async () => {
    const store = recordingStore();
    let calls = 0;
    const plugin = NotificationPlugin({
      channels: {
        inbox: {
          provider: 'store',
          store: () => {
            calls++;
            return store;
          },
        },
      },
    });
    const { ctx, registered, runInit } = contextWithInit();
    void plugin.register(ctx);
    expect(calls).toBe(0);

    const notifier = registered.get(CAPABILITIES.NOTIFICATION) as INotifier;
    const inbox = registered.get(CAPABILITIES.NOTIFICATION_INBOX) as INotificationInbox;
    const settled = await notifier.sendSettled!({
      channels: ['inbox'],
      to: { user: 'u1' },
      body: 'early',
    });
    expect(settled[0]).toMatchObject({
      ok: false,
      error: { name: 'NotificationStoreNotReadyError' },
    });
    // `send` fans out, so the refusal is the cause of the channel's AggregateError member.
    const refusal = await notifier
      .send({ channels: ['inbox'], to: { user: 'u1' }, body: 'early' })
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(refusal).toBeInstanceOf(AggregateError);
    const [member] = (refusal as AggregateError).errors as Error[];
    expect(member!.message).toBe("channel 'inbox' failed");
    expect(member!.cause).toBeInstanceOf(NotificationStoreNotReadyError);
    await expect(inbox.list('u1')).rejects.toBeInstanceOf(NotificationStoreNotReadyError);
    await expect(inbox.countUnread('u1')).rejects.toBeInstanceOf(NotificationStoreNotReadyError);
    await expect(inbox.markRead('u1', ['x'])).rejects.toBeInstanceOf(
      NotificationStoreNotReadyError,
    );
    await expect(inbox.markAllRead('u1')).rejects.toBeInstanceOf(NotificationStoreNotReadyError);
    await expect(inbox.delete('u1', ['x'])).rejects.toBeInstanceOf(NotificationStoreNotReadyError);

    await runInit();
    expect(calls).toBe(1);
    await notifier.send({ channels: ['inbox'], to: { user: 'u1' }, body: 'late' });
    expect((await inbox.list('u1')).items.map((i) => i.body)).toEqual(['late']);
    const id = (await inbox.list('u1')).items[0]!.id;
    expect(await inbox.countUnread('u1')).toBe(1);
    expect(await inbox.markRead('u1', [id])).toBe(1);
    await notifier.send({ channels: ['inbox'], to: { user: 'u1' }, body: 'later' });
    expect(await inbox.markAllRead('u1')).toBe(1);
    expect(await inbox.delete('u1', [id])).toBe(1);
  });

  it('a throwing RegistryFactory fails onInit naming the channel option', async () => {
    const plugin = NotificationPlugin({
      channels: {
        inbox: {
          provider: 'store',
          store: () => {
            throw new Error('database missing');
          },
        },
      },
    });
    const { ctx, runInit } = contextWithInit();
    void plugin.register(ctx);
    await expect(runInit()).rejects.toThrow(
      'Failed to resolve NotificationPlugin({ channels: { inbox: { store } } }): database missing',
    );
  });

  it('through a real kernel app: a factory store over the runtime clock, written by send and read by the inbox', async () => {
    const app = createApplication({
      plugins: [
        NotificationPlugin({
          channels: {
            inbox: {
              provider: 'store',
              store: (services) =>
                new MemoryNotificationStore(services.get<IRuntimeServices>(CAPABILITIES.RUNTIME)),
            },
          },
        }),
        RuntimePlugin(),
      ],
    });
    await app.start();
    try {
      const before = Date.now();
      const notifier = app.services.get<INotifier>(CAPABILITIES.NOTIFICATION);
      await notifier.send({
        channels: ['inbox'],
        to: { user: 'tenant-1:user-7' },
        subject: 'Welcome',
        body: 'Hello',
        metadata: { plan: 'pro' },
      });
      const inbox = app.services.get<INotificationInbox>(CAPABILITIES.NOTIFICATION_INBOX);
      const page = await inbox.list('tenant-1:user-7');
      expect(page.items).toHaveLength(1);
      expect(page.items[0]).toMatchObject({
        recipient: 'tenant-1:user-7',
        subject: 'Welcome',
        body: 'Hello',
        data: { plan: 'pro' },
      });
      // The runtime's wall clock, not a fixed or monotonic value.
      expect(page.items[0]!.createdAt.getTime()).toBeGreaterThanOrEqual(before - 1_000);
      expect(await inbox.markAllRead('tenant-1:user-7')).toBe(1);
      expect(await inbox.countUnread('tenant-1:user-7')).toBe(0);
    } finally {
      await app.stop();
    }
  });
});

describe('the existing channels beside a store channel (unchanged)', () => {
  it('createChannel still builds the SMS and Slack channels, and they never touch the store', async () => {
    const store = recordingStore();
    const smsHttp = createFakeNotificationHttp({ responseBody: '{"sid":"SM1"}' });
    const slackHttp = createFakeNotificationHttp({ responseBody: 'ok' });
    const plugin: IPlugin = NotificationPlugin({
      channels: {
        inbox: { provider: 'store', store },
        sms: {
          provider: 'twilio',
          options: { accountSid: 'AC', authToken: 't', from: '+1', http: smsHttp },
        },
        slack: {
          provider: 'slack',
          options: { webhookUrl: 'https://hooks.slack.com/x', http: slackHttp },
        },
      },
    });
    const { ctx, registered } = createFakeContext();
    void plugin.register(ctx);
    const notifier = registered.get(CAPABILITIES.NOTIFICATION) as INotifier;
    await notifier.send({
      channels: ['sms', 'slack'],
      to: { phone: '+2', user: 'u1' },
      body: 'b',
      // A Date is fine for the channels that ignore metadata.
      metadata: { when: new Date(0) },
    });
    expect(smsHttp.getLastCall()?.body).toBe('To=%2B2&From=%2B1&Body=b');
    expect(JSON.parse(slackHttp.getLastCall()!.body)).toEqual({ text: 'b' });
    expect(store.inserted).toEqual([]);
    expect(
      createChannel('s', { provider: 'slack', options: { webhookUrl: 'https://h/x' } }),
    ).toBeInstanceOf(SlackChannel);
    expect(
      createChannel('p', {
        provider: 'twilio',
        options: { accountSid: 'A', authToken: 't', from: '+1' },
      }),
    ).toBeInstanceOf(SmsChannel);
  });
});
