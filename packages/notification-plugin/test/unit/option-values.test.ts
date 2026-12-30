import { describe, expect, it } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type { IPluginContext, NotificationMessage } from '@setu-ts/common';
import type { INotificationStore } from '@setu-ts/common';

import { refusedValues } from '../../../common/test/fixtures/odd-values.ts';
import type {
  FcmProviderOptions,
  NotificationPluginOptions,
  SlackProviderOptions,
  StoreChannelConfig,
  TwilioProviderOptions,
} from '../../src/index.ts';
import {
  MemoryNotificationStore,
  NotificationInboxService,
  NotificationPlugin,
  NotificationService,
  SlackProvider,
  TwilioProvider,
} from '../../src/index.ts';
import type { INotificationHttp, NotificationChannel } from '../../src/interfaces/index.ts';
import { createFakeContext } from '../fixtures/fake-context.ts';
import { createFakeNotificationHttp } from '../fixtures/fake-notification-http.ts';

type Case =
  | {
      kind: Parameters<typeof refusedValues>[0];
      accept: readonly string[];
      control: unknown;
      below?: unknown;
      above?: unknown;
      extraRefused?: readonly unknown[];
    }
  | { skip: string };

function cases<T>(
  name: string,
  table: Record<keyof Required<T>, Case>,
  build: (key: string, value: unknown) => unknown,
  display: (key: string) => string = (key) => key,
): void {
  describe(name, () => {
    for (const [key, row] of Object.entries<Case>(table)) {
      if ('skip' in row) continue;
      it(`${key} accepts its declared values`, () => {
        for (const input of refusedValues(row.kind, row.accept)) {
          const value = input.make();
          if (value instanceof Promise) void value.catch(() => undefined);
          expect(() => build(key, value), input.label).toThrow(display(key));
        }
        for (const value of row.extraRefused ?? []) {
          expect(() => build(key, value)).toThrow(display(key));
        }
        if (row.below !== undefined) {
          expect(() => build(key, row.below)).toThrow(display(key));
        }
        if (row.above !== undefined) {
          expect(() => build(key, row.above)).toThrow(display(key));
        }
        expect(() => build(key, row.control)).not.toThrow();
      });
    }
  });
}

const httpCase = {
  kind: 'object',
  accept: ['undefined'],
  control: createFakeNotificationHttp(),
  extraRefused: [{}, { post: 'x' }, { post: null }],
} as const;
const timerZero = {
  kind: 'number',
  accept: ['undefined', 'zero', 'fraction', 'one'],
  control: 1000,
  below: -1,
  above: 2147483648,
} as const;

const stubTokenSource = {
  getAccessToken: (): Promise<string> => Promise.resolve('ya29.test-token'),
};

function validStore(): MemoryNotificationStore {
  return new MemoryNotificationStore({ now: () => 0 });
}

/** A store object with every method but `delete`. */
function storeWithoutDelete(): Record<string, unknown> {
  return {
    insert: () => Promise.resolve({}),
    list: () => Promise.resolve({ items: [] }),
    countUnread: () => Promise.resolve(0),
    markRead: () => Promise.resolve(0),
    markAllRead: () => Promise.resolve(0),
  };
}

class EmptyStore {}

cases<NotificationPluginOptions>(
  'NotificationPlugin options',
  {
    channels: {
      kind: 'record',
      accept: [],
      control: {},
      extraRefused: [
        { sms: null },
        { sms: { provider: 'bogus' } },
        { sms: { provider: 'twilio', options: { accountSid: 5, authToken: 't', from: '+1' } } },
      ],
    },
  },
  (key, value) => NotificationPlugin({ [key]: value } as unknown as NotificationPluginOptions),
);

cases<TwilioProviderOptions>(
  'Twilio options through NotificationPlugin',
  {
    accountSid: { kind: 'text', accept: ['undefined'], control: 'AC1' },
    authToken: { kind: 'text', accept: ['undefined'], control: 'tok' },
    from: { kind: 'text', accept: ['undefined'], control: '+15550000000' },
    http: httpCase,
    requestTimeoutMs: timerZero,
  },
  (key, value) =>
    NotificationPlugin({
      channels: {
        sms: {
          provider: 'twilio',
          options: { accountSid: 'AC1', authToken: 'tok', from: '+1', [key]: value },
        },
      },
    } as unknown as NotificationPluginOptions),
  (key) => `channels.sms.options.${key}`,
);

cases<TwilioProviderOptions>(
  'Twilio provider options',
  {
    accountSid: { kind: 'text', accept: [], control: 'AC1' },
    authToken: { kind: 'text', accept: [], control: 'tok' },
    from: { kind: 'text', accept: [], control: '+15550000000' },
    http: httpCase,
    requestTimeoutMs: timerZero,
  },
  (key, value) =>
    new TwilioProvider({
      accountSid: 'AC1',
      authToken: 'tok',
      from: '+1',
      [key]: value,
    } as unknown as TwilioProviderOptions),
);

cases<SlackProviderOptions>(
  'Slack options through NotificationPlugin',
  {
    webhookUrl: { kind: 'text', accept: ['undefined'], control: 'https://hooks.slack.com/x' },
    http: httpCase,
    requestTimeoutMs: timerZero,
  },
  (key, value) =>
    NotificationPlugin({
      channels: {
        slack: {
          provider: 'slack',
          options: { webhookUrl: 'https://hooks.slack.com/x', [key]: value },
        },
      },
    } as unknown as NotificationPluginOptions),
  (key) => `channels.slack.options.${key}`,
);

cases<SlackProviderOptions>(
  'Slack provider options',
  {
    webhookUrl: { kind: 'text', accept: [], control: 'https://hooks.slack.com/x' },
    http: httpCase,
    requestTimeoutMs: timerZero,
  },
  (key, value) =>
    new SlackProvider({
      webhookUrl: 'https://hooks.slack.com/x',
      [key]: value,
    } as unknown as SlackProviderOptions),
);

cases<FcmProviderOptions>(
  'FCM options through NotificationPlugin',
  {
    projectId: { kind: 'text', accept: ['undefined'], control: 'my-project' },
    clientEmail: { kind: 'text', accept: ['undefined'], control: 'a@b.com' },
    privateKey: { skip: 'Not checked by the plugin reader; the provider checks it.' },
    runtime: {
      skip: 'Not checked by the plugin reader; the plugin supplies it or the provider checks it.',
    },
    tokenSource: {
      kind: 'object',
      accept: ['undefined'],
      control: stubTokenSource,
      extraRefused: [{}, { getAccessToken: 'x' }, { getAccessToken: undefined }],
    },
    http: httpCase,
    requestTimeoutMs: timerZero,
  },
  (key, value) =>
    NotificationPlugin({
      channels: {
        push: {
          provider: 'fcm',
          options: { projectId: 'my-project', tokenSource: stubTokenSource, [key]: value },
        },
      },
    } as unknown as NotificationPluginOptions),
  (key) => `channels.push.options.${key}`,
);

cases<StoreChannelConfig>(
  'Store channel options',
  {
    provider: { kind: 'oneOf', accept: [], control: 'store' },
    store: {
      kind: 'object',
      accept: ['function'],
      control: validStore(),
      extraRefused: [{}, storeWithoutDelete(), new EmptyStore()],
    },
  },
  (key, value) =>
    NotificationPlugin({
      channels: {
        inbox: { provider: 'store', store: validStore(), [key]: value },
      },
    } as unknown as NotificationPluginOptions),
  (key) => `channels.inbox.${key}`,
);

describe('channel entries', () => {
  it('refuses an unknown provider when the plugin is created, naming the channel', () => {
    expect(() =>
      NotificationPlugin({
        channels: { sms: { provider: 'bogus' } as unknown as StoreChannelConfig },
      }),
    ).toThrow('channels.sms.provider');
  });

  it('takes push options without a tokenSource, which the provider reads later', () => {
    expect(() =>
      NotificationPlugin({
        channels: { push: { provider: 'fcm', options: { projectId: 'my-project' } } },
      }),
    ).not.toThrow();
  });

  it('refuses a null channel entry when the plugin is created, naming the channel', () => {
    expect(() =>
      NotificationPlugin({ channels: { sms: null as unknown as StoreChannelConfig } }),
    ).toThrow('channels.sms');
  });
});

describe('http as a class instance', () => {
  it('still sends when post uses this', async () => {
    class RecordingHttp implements INotificationHttp {
      seen: string[] = [];
      post(url: string): Promise<{ ok: boolean; status: number; text: string }> {
        this.seen.push(url);
        return Promise.resolve({ ok: true, status: 200, text: 'ok' });
      }
    }
    const http = new RecordingHttp();
    const provider = new SlackProvider({ webhookUrl: 'https://hooks.slack.com/x', http });
    await provider.send({ text: 'hi' });
    expect(http.seen).toEqual(['https://hooks.slack.com/x']);
  });
});

describe('store shape', () => {
  it('refuses a store object without delete', () => {
    expect(() =>
      NotificationPlugin({
        channels: { inbox: { provider: 'store', store: storeWithoutDelete() as never } },
      }),
    ).toThrow('channels.inbox.store.delete');
  });

  it('refuses a factory that returns a store without delete, at start', async () => {
    const plugin = NotificationPlugin({
      channels: {
        inbox: { provider: 'store', store: () => storeWithoutDelete() as never },
      },
    });
    const { ctx } = createFakeContext();
    const hooks: (() => void | Promise<void>)[] = [];
    const withInit = {
      ...ctx,
      lifecycle: { ...ctx.lifecycle, onInit: (fn: () => void | Promise<void>) => hooks.push(fn) },
    } as unknown as IPluginContext;
    plugin.register(withInit);
    await expect(
      (async () => {
        for (const hook of hooks) await hook();
      })(),
    ).rejects.toThrow('channels.inbox.store.delete');
  });
});

describe('NotificationService channels', () => {
  function recordingService(): { service: NotificationService; calls: string[] } {
    const calls: string[] = [];
    const channel: NotificationChannel = {
      name: 'email',
      send: (): Promise<void> => {
        calls.push('email');
        return Promise.resolve();
      },
    };
    return { service: new NotificationService(new Map([['email', channel]])), calls };
  }

  it.each(['email', '', null, ['email', 5]])(
    'send and sendSettled reject channels %j without calling a channel',
    async (channels) => {
      const { service, calls } = recordingService();
      const message = { channels, to: {}, body: 'hello' } as unknown as NotificationMessage;
      await expect(service.send(message)).rejects.toThrow('channels');
      await expect(service.sendSettled(message)).rejects.toThrow('channels');
      expect(calls).toEqual([]);
    },
  );

  it('resolves for an empty channel list', async () => {
    const { service, calls } = recordingService();
    await expect(service.send({ channels: [], to: {}, body: 'hello' })).resolves.toBeUndefined();
    await expect(service.sendSettled({ channels: [], to: {}, body: 'hello' })).resolves.toEqual([]);
    expect(calls).toEqual([]);
  });
});

describe('ids and unreadOnly', () => {
  function countingStore(): INotificationStore & { calls: string[] } {
    const calls: string[] = [];
    return {
      calls,
      insert: () => {
        calls.push('insert');
        return Promise.resolve({} as never);
      },
      list: () => {
        calls.push('list');
        return Promise.resolve({ items: [] });
      },
      countUnread: () => {
        calls.push('countUnread');
        return Promise.resolve(0);
      },
      markRead: () => {
        calls.push('markRead');
        return Promise.resolve(0);
      },
      markAllRead: () => {
        calls.push('markAllRead');
        return Promise.resolve(0);
      },
      delete: () => {
        calls.push('delete');
        return Promise.resolve(0);
      },
    };
  }

  it.each(['id-1', null, [5]])(
    'inbox markRead and delete reject ids %j without calling the store',
    async (ids) => {
      const store = countingStore();
      const inbox = new NotificationInboxService(store);
      const bad = ids as unknown as readonly string[];
      await expect(inbox.markRead('u', bad)).rejects.toThrow(
        'NotificationInboxService.markRead: ids must be a list of strings',
      );
      await expect(inbox.delete('u', bad)).rejects.toThrow(
        'NotificationInboxService.delete: ids must be a list of strings',
      );
      expect(store.calls).toEqual([]);
    },
  );

  it.each(['id-1', null, [5]])('memory store markRead and delete reject ids %j', async (ids) => {
    const store = new MemoryNotificationStore({ now: () => 0 });
    await store.insert({ recipient: 'u', body: 'b' });
    const bad = ids as unknown as readonly string[];
    await expect(store.markRead('u', bad)).rejects.toThrow(
      'MemoryNotificationStore.markRead: ids must be a list of strings',
    );
    await expect(store.delete('u', bad)).rejects.toThrow(
      'MemoryNotificationStore.delete: ids must be a list of strings',
    );
    expect(await store.countUnread('u')).toBe(1);
    expect((await store.list('u')).items).toHaveLength(1);
  });

  it('gives 0 for an id that no notification has, whatever text it is', async () => {
    const store = new MemoryNotificationStore({ now: () => 0 });
    const inbox = new NotificationInboxService(store);
    await store.insert({ recipient: 'u', body: 'b' });
    await expect(inbox.markRead('u', ['', ' x '])).resolves.toBe(0);
    await expect(inbox.delete('u', ['', ' x '])).resolves.toBe(0);
  });

  it('gives 0 for an empty ids list on both classes', async () => {
    const inbox = new NotificationInboxService(countingStore());
    await expect(inbox.markRead('u', [])).resolves.toBe(0);
    await expect(inbox.delete('u', [])).resolves.toBe(0);
    const store = new MemoryNotificationStore({ now: () => 0 });
    await expect(store.markRead('u', [])).resolves.toBe(0);
    await expect(store.delete('u', [])).resolves.toBe(0);
  });

  it('rejects unreadOnly given as text on both classes', async () => {
    const store = countingStore();
    const inbox = new NotificationInboxService(store);
    await expect(inbox.list('u', { unreadOnly: 'false' as unknown as boolean })).rejects.toThrow(
      'unreadOnly',
    );
    expect(store.calls).toEqual([]);
    const memory = new MemoryNotificationStore({ now: () => 0 });
    await expect(memory.list('u', { unreadOnly: 'false' as unknown as boolean })).rejects.toThrow(
      'unreadOnly',
    );
  });
});

describe('health probe answers', () => {
  it('reports a channel whose isHealthy answers yes as unreachable', async () => {
    const mailer = {
      send: () => Promise.resolve({ rejected: [] }),
      sendTemplate: () => Promise.resolve({ rejected: [] }),
      isHealthy: () => Promise.resolve('yes' as unknown as boolean),
    };
    const fake = createFakeContext({ [CAPABILITIES.MAIL]: mailer });
    NotificationPlugin({ channels: { email: { provider: 'mail' } } }).register(fake.ctx);
    const result = await fake.healthIndicators.get('notification')!();
    expect(result.status).toBe('down');
    expect((result.data as { reachable: Record<string, unknown> }).reachable.email).toBe(false);
  });
});
