/**
 * Mail events (D14): the plugin provides `CAPABILITIES.MAIL_EVENTS` and
 * registers an `IMailEventSource`; listeners see `sending` (after the
 * interceptors, before the provider), then `sent` or `failed` (error name only)
 * or `cancelled`; envelopes carry addresses, subject and attachment names with
 * byte sizes but never a body or attachment byte; a failing listener is logged
 * at `warn` and never changes a send's outcome or stops later listeners; and a
 * send without interceptors or listeners behaves exactly as before.
 *
 * How the events are delivered (queues, limits, the shutdown drain) is tested in
 * `mail-event-delivery.test.ts`. A malformed address field — including a
 * getter that throws — never replaces a send's error, a rejecting sink is
 * reported at warn and swallowed on every emit, and a `sendTemplate` render
 * failure emits `failed` with the message envelope.
 *
 * @module
 */
import { describe, expect, it, vi } from 'vitest';
import { setImmediate as realSetImmediate } from 'node:timers/promises';

import {
  CAPABILITIES,
  describeValueKind,
  type ILogger,
  type IMailEventSource,
  type IMailer,
  type IRuntimeServices,
  type MailEnvelope,
  type MailEvent,
  type MailInterceptor,
  type MailMessage,
  type MailSendResult,
  type TimerHandle,
} from '@setu-ts/common';

import { MailEventSource } from '../../src/events/mail-event-source.ts';
import type { OutgoingMail } from '../../src/interfaces/index.ts';
import { MailPlugin } from '../../src/plugin/mail-plugin.ts';
import { MailService } from '../../src/services/mail-service.ts';
import { TemplateEngine } from '../../src/templates/template-engine.ts';
import { createFakeContext } from '../fixtures/fake-context.ts';
import { RecordingMailProvider } from '../fixtures/recording-mail-provider.ts';

/** A complete envelope for direct `dispatch` tests (no `from`, so omitted). */
const ENVELOPE: MailEnvelope = {
  to: ['to@x.com'],
  cc: [],
  bcc: [],
  subject: 'Hi',
  attachments: [],
};

/** A sending event for direct `dispatch` tests. */
const SENDING: MailEvent = { type: 'sending', envelope: ENVELOPE };

/** A provider failure with a distinctive name, to prove only the name surfaces. */
class ProviderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProviderError';
  }
}

/** Builds a capturing logger that records only `warn` calls. */
function capturingLogger(): {
  logger: ILogger;
  warns: { message: string; meta?: Record<string, unknown> }[];
} {
  const warns: { message: string; meta?: Record<string, unknown> }[] = [];
  const logger = {
    warn: (message: string, meta?: Record<string, unknown>): void => {
      // `exactOptionalPropertyTypes`: omit `meta` rather than assign undefined.
      warns.push(meta === undefined ? { message } : { message, meta });
    },
  } as unknown as ILogger;
  return { logger, warns };
}

/** The runtime members the event source uses. */
function timerRuntime(): IRuntimeServices {
  return {
    hrtime: () => performance.now(),
    setTimeout: (fn: () => void, ms: number): TimerHandle => setTimeout(fn, ms),
    clearTimeout: (handle: TimerHandle): void => clearTimeout(handle as number),
  } as unknown as IRuntimeServices;
}

/**
 * Flushes the microtask hops a fired timer unblocked — the limit firing lets
 * `dispatch` warn, move on to the next listener and resolve, each step one
 * microtask. Deterministic: no sleeps, no timers.
 */
async function flushMicrotasks(): Promise<void> {
  for (let hop = 0; hop < 50; hop++) await Promise.resolve();
}

describe('MailPlugin — CAPABILITIES.MAIL_EVENTS', () => {
  it('provides MAIL_EVENTS and registers a subscribable IMailEventSource', async () => {
    const plugin = MailPlugin({ provider: 'log' });
    expect(plugin.provides).toContain(CAPABILITIES.MAIL_EVENTS);

    const fake = createFakeContext();
    await plugin.register(fake.ctx);

    const source = fake.registered.get(CAPABILITIES.MAIL_EVENTS) as IMailEventSource;
    expect(source).toBeDefined();
    const stop = source.subscribe(() => undefined);
    expect(typeof stop).toBe('function');
    stop();
    await Promise.all(fake.onCloseHandlers.map((hook) => hook()));
  });

  it('dispatches send events through the registered source', async () => {
    const fake = createFakeContext();
    await MailPlugin({
      provider: 'log',
      defaults: { from: 'from@x.com' },
      options: { sink: () => undefined },
    }).register(fake.ctx);

    const source = fake.registered.get(CAPABILITIES.MAIL_EVENTS) as IMailEventSource;
    const events: MailEvent[] = [];
    source.subscribe((event) => {
      events.push(event);
    });

    const mailer = fake.registered.get(CAPABILITIES.MAIL) as IMailer;
    await mailer.send({ to: 'to@x.com', subject: 'Hi' });
    // The send returns once its events are QUEUED; the deliveries are
    // detached, so the listener's view lands after a microtask flush.
    await flushMicrotasks();

    expect(events.map((event) => event.type)).toEqual(['sending', 'sent']);
    await Promise.all(fake.onCloseHandlers.map((hook) => hook()));
  });
});

describe('MailEvent listener ordering', () => {
  it('calls listeners in subscription order for sending (after interceptors, before provider), then sent', async () => {
    const timeline: string[] = [];
    const source = new MailEventSource(timerRuntime());
    source.subscribe(() => {
      timeline.push('listener1');
    });
    source.subscribe(() => {
      timeline.push('listener2');
    });
    const provider = new RecordingMailProvider({ timeline, timelineMarker: 'provider' });
    const svc = new MailService(provider, new TemplateEngine(), {
      defaultFrom: 'from@x.com',
      interceptors: [
        (message) => {
          timeline.push('interceptor');
          return message;
        },
      ],
      onEvent: (event) => source.dispatch(event),
    });

    await svc.send({ to: 'to@x.com', subject: 'Hi' });
    // The `sent` delivery is detached: it lands after a microtask flush. The
    // `sending` delivery was queued BEFORE the send resumed, so with these
    // synchronous listeners it still runs ahead of the provider marker.
    await flushMicrotasks();

    expect(timeline).toEqual([
      'interceptor',
      'listener1',
      'listener2',
      'provider',
      'listener1',
      'listener2',
    ]);
  });

  it('emits failed with the error name only when the provider rejects', async () => {
    const events: MailEvent[] = [];
    const source = new MailEventSource(timerRuntime());
    source.subscribe((event) => {
      events.push(event);
    });
    const provider = new RecordingMailProvider({ failWith: new ProviderError('secret detail') });
    const svc = new MailService(provider, new TemplateEngine(), {
      defaultFrom: 'from@x.com',
      onEvent: (event) => source.dispatch(event),
    });

    await expect(svc.send({ to: 'to@x.com', subject: 'Hi' })).rejects.toThrow('secret detail');
    await flushMicrotasks(); // the failed delivery is detached

    expect(events.map((event) => event.type)).toEqual(['sending', 'failed']);
    const failed = events[1];
    if (failed?.type === 'failed') {
      expect(failed.error).toBe('ProviderError');
      expect(failed.error).not.toContain('secret');
    }
  });
});

describe('MailEvent envelope', () => {
  it('preserves the event and envelope for later listeners', async () => {
    const source = new MailEventSource(timerRuntime());
    const events: MailEvent[] = [];
    source.subscribe((event) => {
      const { envelope } = event;
      Reflect.set(event, 'type', 'cancelled');
      Reflect.set(envelope, 'subject', 'Changed');
      Reflect.set(envelope.to, 0, 'changed@example.com');
      Reflect.set(envelope.cc, 0, 'changed@example.com');
      Reflect.set(envelope.bcc, 0, 'changed@example.com');
      const [attachment] = envelope.attachments;
      if (attachment !== undefined) Reflect.set(attachment, 'filename', 'changed.txt');
      Reflect.set(envelope.attachments, 'length', 0);
    });
    source.subscribe((event) => {
      events.push(event);
    });
    const svc = new MailService(new RecordingMailProvider(), new TemplateEngine(), {
      defaultFrom: 'from@example.com',
      onEvent: (event) => source.dispatch(event),
    });

    await svc.send({
      to: 'to@example.com',
      cc: ['cc@example.com'],
      bcc: ['bcc@example.com'],
      subject: 'Original',
      attachments: [{ filename: 'original.txt', content: 'hi' }],
    });
    await flushMicrotasks();

    const envelope = {
      from: 'from@example.com',
      to: ['to@example.com'],
      cc: ['cc@example.com'],
      bcc: ['bcc@example.com'],
      subject: 'Original',
      attachments: [{ filename: 'original.txt', size: 2 }],
    };
    expect(events).toEqual([
      { type: 'sending', envelope },
      { type: 'sent', envelope },
    ]);
  });

  it('carries only addresses, subject and attachment names with byte sizes', async () => {
    const events: MailEvent[] = [];
    const source = new MailEventSource(timerRuntime());
    source.subscribe((event) => {
      events.push(event);
    });
    const svc = new MailService(new RecordingMailProvider(), new TemplateEngine(), {
      defaultFrom: 'from@x.com',
      onEvent: (event) => source.dispatch(event),
    });

    await svc.send({
      to: ['a@x.com', 'b@x.com'],
      from: 'sender@x.com',
      cc: ['cc@x.com'],
      bcc: ['bcc@x.com'],
      subject: 'Secret plan',
      html: '<p>TOP SECRET BODY</p>',
      text: 'TOP SECRET TEXT',
      attachments: [
        { filename: 'bytes.bin', content: new Uint8Array([1, 2, 3, 4]) },
        { filename: 'note.txt', content: 'héllo' },
      ],
    });
    await flushMicrotasks(); // the deliveries are detached

    expect(events[0]?.envelope).toEqual({
      from: 'sender@x.com',
      to: ['a@x.com', 'b@x.com'],
      cc: ['cc@x.com'],
      bcc: ['bcc@x.com'],
      subject: 'Secret plan',
      attachments: [
        { filename: 'bytes.bin', size: 4 },
        { filename: 'note.txt', size: 6 },
      ],
    });

    // The envelope never carries a body, and attachment entries carry no content.
    const envelope = events[0]?.envelope;
    expect(Object.keys(envelope ?? {})).not.toContain('html');
    expect(Object.keys(envelope ?? {})).not.toContain('text');
    expect(Object.keys(envelope?.attachments[0] ?? {})).toEqual(['filename', 'size']);
    expect(JSON.stringify(events)).not.toContain('TOP SECRET');
  });

  it('normalizes a lone string recipient to a one-element array and defaults cc/bcc', async () => {
    const events: MailEvent[] = [];
    const source = new MailEventSource(timerRuntime());
    source.subscribe((event) => {
      events.push(event);
    });
    const svc = new MailService(new RecordingMailProvider(), new TemplateEngine(), {
      defaultFrom: 'from@x.com',
      onEvent: (event) => source.dispatch(event),
    });

    await svc.send({ to: 'only@x.com', subject: 'Hi' });
    await flushMicrotasks(); // the delivery is detached

    expect(events[0]?.envelope.to).toEqual(['only@x.com']);
    expect(events[0]?.envelope.cc).toEqual([]);
    expect(events[0]?.envelope.bcc).toEqual([]);
  });

  it('omits from from the envelope when no sender can be resolved', async () => {
    const events: MailEvent[] = [];
    const source = new MailEventSource(timerRuntime());
    source.subscribe((event) => {
      events.push(event);
    });
    const svc = new MailService(new RecordingMailProvider(), new TemplateEngine(), {
      onEvent: (event) => source.dispatch(event),
    });

    await expect(svc.send({ to: 'to@x.com', subject: 'Hi' })).rejects.toThrow('requires a "from"');
    await flushMicrotasks(); // the failed delivery is detached

    const failed = events[0];
    if (failed?.type === 'failed') {
      expect('from' in failed.envelope).toBe(false);
    }
  });
});

describe('MailEventSource listener failures', () => {
  it('logs a throwing listener at warn and still runs later listeners', async () => {
    const { logger, warns } = capturingLogger();
    const source = new MailEventSource(timerRuntime(), logger);
    const seen: string[] = [];
    source.subscribe(() => {
      seen.push('first');
      throw new Error('listener boom');
    });
    source.subscribe(() => {
      seen.push('second');
    });

    await source.dispatch(SENDING);
    await flushMicrotasks(); // the delivery is detached

    expect(seen).toEqual(['first', 'second']);
    expect(warns).toHaveLength(1);
    expect(warns[0]?.message).toContain('listener failed');
  });

  it('logs a rejecting listener at warn', async () => {
    const { logger, warns } = capturingLogger();
    const source = new MailEventSource(timerRuntime(), logger);
    source.subscribe(() => Promise.reject(new Error('listener reject')));

    await source.dispatch(SENDING);
    await flushMicrotasks(); // the delivery is detached

    expect(warns).toHaveLength(1);
  });

  it('drops a failing listener silently when no logger is registered', async () => {
    const source = new MailEventSource(timerRuntime());
    const seen: string[] = [];
    source.subscribe(() => {
      seen.push('first');
      throw new Error('boom');
    });
    source.subscribe(() => {
      seen.push('second');
    });

    await source.dispatch(SENDING);
    await flushMicrotasks(); // the delivery is detached

    expect(seen).toEqual(['first', 'second']);
  });

  it('swallows a logger that throws while reporting a listener failure', async () => {
    const logger = {
      warn: (): void => {
        throw new Error('logger boom');
      },
    } as unknown as ILogger;
    const source = new MailEventSource(timerRuntime(), logger);
    source.subscribe(() => {
      throw new Error('listener boom');
    });

    await expect(source.dispatch(SENDING)).resolves.toBeUndefined();
    // The delivery runs detached: let it reach the throwing logger inside the
    // test, so the swallow is exercised here rather than after the test ends.
    await flushMicrotasks();
  });

  it('never changes a successful send outcome when a listener throws', async () => {
    const { logger } = capturingLogger();
    const source = new MailEventSource(timerRuntime(), logger);
    source.subscribe(() => {
      throw new Error('listener boom');
    });
    const svc = new MailService(new RecordingMailProvider(), new TemplateEngine(), {
      defaultFrom: 'from@x.com',
      onEvent: (event) => source.dispatch(event),
    });

    await expect(svc.send({ to: 'to@x.com', subject: 'Hi' })).resolves.toEqual({ rejected: [] });
    await flushMicrotasks(); // the listener's throw happens in the detached delivery
  });

  it('never masks a failing send when a listener throws', async () => {
    const { logger } = capturingLogger();
    const source = new MailEventSource(timerRuntime(), logger);
    source.subscribe(() => {
      throw new Error('listener boom');
    });
    const providerError = new ProviderError('provider down');
    const svc = new MailService(
      new RecordingMailProvider({ failWith: providerError }),
      new TemplateEngine(),
      {
        defaultFrom: 'from@x.com',
        onEvent: (event) => source.dispatch(event),
      },
    );

    await expect(svc.send({ to: 'to@x.com', subject: 'Hi' })).rejects.toBe(providerError);
    await flushMicrotasks(); // the listener's throw happens in the detached delivery
  });
});

describe('MailEventSource subscription management', () => {
  it('resolves when there are no listeners', async () => {
    const source = new MailEventSource(timerRuntime());
    await expect(source.dispatch(SENDING)).resolves.toBeUndefined();
  });

  it('makes the unsubscribe function idempotent', async () => {
    const source = new MailEventSource(timerRuntime());
    const seen: string[] = [];
    const stop = source.subscribe(() => {
      seen.push('called');
    });
    stop();
    stop();

    await source.dispatch(SENDING);
    await flushMicrotasks(); // the delivery is detached — the snapshot is empty

    expect(seen).toEqual([]);
  });

  it('does not break the dispatch loop when a listener unsubscribes during dispatch', async () => {
    const source = new MailEventSource(timerRuntime());
    const seen: string[] = [];
    let stopMiddle: () => void = () => undefined;
    source.subscribe(() => {
      seen.push('first');
      stopMiddle();
    });
    stopMiddle = source.subscribe(() => {
      seen.push('second');
    });
    source.subscribe(() => {
      seen.push('third');
    });

    await source.dispatch(SENDING);
    await flushMicrotasks(); // the delivery is detached

    expect(seen).toEqual(['first', 'second', 'third']);
  });
});

describe('send without interceptors or listeners (negative)', () => {
  it('behaves exactly as before: the provider receives the resolved message', async () => {
    const provider = new RecordingMailProvider();
    const svc = new MailService(provider, new TemplateEngine({ tpl: { text: 'BODY' } }), {
      defaultFrom: 'from@x.com',
    });

    await svc.send({ to: 'to@x.com', subject: 'Hi', text: 'BODY' });
    await svc.sendTemplate('tpl', { to: 'to@x.com', subject: 'Hi' }, {});

    expect(provider.sent).toHaveLength(2);
    expect(provider.sent[0]).toEqual({
      to: 'to@x.com',
      subject: 'Hi',
      text: 'BODY',
      from: 'from@x.com',
    });
    expect(provider.sent[1]).toEqual(provider.sent[0]);
  });
});

describe('MailEvent envelope — malformed address fields never replace the send error', () => {
  it('copies at most the first 1000 entries of a maximal sparse list and counts the rest', async () => {
    const events: MailEvent[] = [];
    const svc = new MailService(new RecordingMailProvider(), new TemplateEngine(), {
      interceptors: [() => false],
      onEvent: (event) => {
        events.push(event);
        return Promise.resolve();
      },
    });
    const sparse = new Array<string>(2 ** 32 - 1);
    sparse[0] = 'to@example.com';
    const read = vi.fn(Reflect.get);
    await svc.send({
      to: new Proxy<string[]>(sparse, {
        get: (target, key, receiver): unknown => read(target, key, receiver),
      }),
      subject: 'Sparse list',
    });
    // `length`, then exactly the first 1000 slots — never the whole list.
    expect(read.mock.calls.map(([, key]) => key)).toEqual([
      'length',
      ...Array.from({ length: 1000 }, (_, index) => String(index)),
    ]);
    expect(events[0]?.envelope.to).toEqual(['to@example.com']);
    expect(events[0]?.envelope.truncated).toEqual({ to: 2 ** 32 - 1 - 1000 });
  });

  it('the no-sink path rejects with #resolve’s own error, not an envelope spread TypeError', async () => {
    // No sink, no `to`, no `from`: #resolve refuses the message, and the
    // failed-envelope read — which runs even with no sink, because the
    // envelope is #emit's argument — must not throw over the refusal.
    const provider = new RecordingMailProvider();
    const svc = new MailService(provider, new TemplateEngine(), {});

    await expect(svc.send({ subject: 's' } as MailMessage)).rejects.toThrow(
      'MailMessage requires a "from" address or a configured default',
    );
    expect(provider.sent).toHaveLength(0);
  });

  it('an interceptor output without `to` is refused and still emits failed with a readable envelope', async () => {
    const events: MailEvent[] = [];
    const provider = new RecordingMailProvider();
    const send = vi.spyOn(provider, 'send');
    // The interceptor's output passes the message check but has no `to`;
    // `#resolve` refuses it, and the envelope read must not throw on it.
    const dropTo = (() => ({ subject: 'x' })) as unknown as MailInterceptor;
    const svc = new MailService(provider, new TemplateEngine(), {
      defaultFrom: 'from@x.com',
      interceptors: [dropTo],
      onEvent: (event) => {
        events.push(event);
        return Promise.resolve();
      },
    });

    await expect(svc.send({ to: 'to@x.com', subject: 'Hi' })).rejects.toThrow(
      new TypeError('Mail to must be a string or a list; received undefined'),
    );
    expect(send).not.toHaveBeenCalled();
    expect(events.map((event) => event.type)).toEqual(['failed']);
    const failed = events[0];
    if (failed?.type === 'failed') {
      // The missing `to` is described as an empty list, not a throw.
      expect(failed.envelope.to).toEqual([]);
      expect(failed.error).toBe('TypeError');
    }
  });

  it.each([
    {
      field: 'attachment filename',
      input: {
        attachments: [
          {
            get filename(): string {
              throw new Error('unreadable filename');
            },
            content: 'é',
          },
        ],
      },
      envelope: { attachments: [{ filename: '', size: 2 }] },
    },
    {
      field: 'attachment content',
      input: {
        attachments: [
          {
            filename: 'unreadable.txt',
            get content(): string {
              throw new Error('unreadable content');
            },
          },
        ],
      },
      envelope: { attachments: [{ filename: 'unreadable.txt', size: 0 }] },
    },
    {
      field: 'address list element',
      input: {
        cc: new Proxy(['hidden@example.com', 'visible@example.com'], {
          get(target, key, receiver): unknown {
            if (key === '0') throw new Error('unreadable recipient');
            return Reflect.get(target, key, receiver);
          },
        }),
      },
      envelope: { cc: ['visible@example.com'] },
    },
  ])('preserves the original error when reading a throwing $field', async ({ input, envelope }) => {
    const failure = new ProviderError('interceptor refused');
    const onEvent = vi.fn<(event: MailEvent) => Promise<void>>().mockResolvedValue(undefined);
    const provider = new RecordingMailProvider();
    const svc = new MailService(provider, new TemplateEngine(), {
      interceptors: [
        () => {
          throw failure;
        },
      ],
      onEvent,
    });

    await expect(svc.send({ to: 'user@example.com', subject: 'Hi', ...input })).rejects.toBe(
      failure,
    );

    expect(provider.sent).toHaveLength(0);
    expect(onEvent).toHaveBeenCalledExactlyOnceWith({
      type: 'failed',
      error: 'ProviderError',
      envelope: expect.objectContaining(envelope),
    });
  });

  it('an envelope read survives a throwing getter on the message', async () => {
    const events: MailEvent[] = [];
    const provider = new RecordingMailProvider();
    const svc = new MailService(provider, new TemplateEngine(), {
      onEvent: (event) => {
        events.push(event);
        return Promise.resolve();
      },
    });
    // No `from` and no configured default: #resolve refuses the message, and
    // the envelope is built on the FAILED path — its `to` getter throws
    // mid-read, so the read must survive it and the refusal must stay the
    // rejection.
    const message = {
      get to(): string {
        throw new Error('getter boom');
      },
      subject: 'Hi',
    };

    await expect(svc.send(message)).rejects.toThrow(
      'MailMessage requires a "from" address or a configured default',
    );

    expect(provider.sent).toHaveLength(0);
    expect(events.map((event) => event.type)).toEqual(['failed']);
    const failed = events[0];
    if (failed?.type === 'failed') {
      expect(failed.envelope.to).toEqual([]);
      expect(failed.envelope.subject).toBe('Hi');
    }
  });
});

describe('MailService — a rejecting event sink never changes a send outcome', () => {
  /** A sink that rejects only on `sent`, recording every event it is given. */
  function svcWithRejectingSent(logger?: ILogger): {
    svc: MailService;
    provider: RecordingMailProvider;
    events: MailEvent[];
  } {
    const provider = new RecordingMailProvider();
    const events: MailEvent[] = [];
    const svc = new MailService(provider, new TemplateEngine(), {
      defaultFrom: 'from@x.com',
      ...(logger === undefined ? {} : { logger }),
      onEvent: (event) => {
        events.push(event);
        return event.type === 'sent' ? Promise.reject(new Error('sink down')) : Promise.resolve();
      },
    });
    return { svc, provider, events };
  }

  it('reports a sink that rejects on `sent` at warn and keeps the send delivered', async () => {
    const { logger, warns } = capturingLogger();
    const { svc, provider, events } = svcWithRejectingSent(logger);

    await expect(svc.send({ to: 'to@x.com', subject: 'Hi' })).resolves.toEqual({ rejected: [] });

    // The mail was delivered and the send stays delivered: the events stop at
    // the attempted `sent` — no `failed` event replaces it.
    expect(provider.sent).toHaveLength(1);
    expect(events.map((event) => event.type)).toEqual(['sending', 'sent']);
    expect(warns.map((warn) => warn.message)).toEqual([
      'A mail event sink failed; the send outcome is unaffected',
    ]);
    expect(warns[0]?.meta?.eventType).toBe('sent');
  });

  it('swallows a rejecting sink silently when no logger is registered', async () => {
    const { svc, provider } = svcWithRejectingSent();

    await expect(svc.send({ to: 'to@x.com', subject: 'Hi' })).resolves.toEqual({ rejected: [] });
    expect(provider.sent).toHaveLength(1);
  });

  it('swallows a logger that throws while reporting a sink failure', async () => {
    const logger = {
      warn: (): void => {
        throw new Error('logger boom');
      },
    } as unknown as ILogger;
    const { svc, provider } = svcWithRejectingSent(logger);

    await expect(svc.send({ to: 'to@x.com', subject: 'Hi' })).resolves.toEqual({ rejected: [] });
    expect(provider.sent).toHaveLength(1);
  });

  it('a rejecting sink on `sending` keeps the send delivered and the provider called', async () => {
    const { logger, warns } = capturingLogger();
    const provider = new RecordingMailProvider();
    const events: MailEvent[] = [];
    const svc = new MailService(provider, new TemplateEngine(), {
      defaultFrom: 'from@x.com',
      logger,
      onEvent: (event) => {
        events.push(event);
        return event.type === 'sending'
          ? Promise.reject(new Error('sink down'))
          : Promise.resolve();
      },
    });

    await expect(svc.send({ to: 'to@x.com', subject: 'Hi' })).resolves.toEqual({ rejected: [] });

    // The failed `sending` emit neither blocks the provider nor fails the
    // send: the `sent` emit still runs and the send resolves.
    expect(provider.sent).toHaveLength(1);
    expect(events.map((event) => event.type)).toEqual(['sending', 'sent']);
    expect(warns.map((warn) => warn.message)).toEqual([
      'A mail event sink failed; the send outcome is unaffected',
    ]);
    expect(warns[0]?.meta?.eventType).toBe('sending');
  });

  it('a rejecting sink on `failed` keeps the original error', async () => {
    const { logger, warns } = capturingLogger();
    const providerError = new ProviderError('provider down');
    const svc = new MailService(
      new RecordingMailProvider({ failWith: providerError }),
      new TemplateEngine(),
      {
        defaultFrom: 'from@x.com',
        logger,
        onEvent: (event) =>
          event.type === 'failed' ? Promise.reject(new Error('sink down')) : Promise.resolve(),
      },
    );

    // The send rejects with the PROVIDER's error: the rejecting `failed`
    // sink is reported and swallowed, never rethrown in its place.
    await expect(svc.send({ to: 'to@x.com', subject: 'Hi' })).rejects.toBe(providerError);

    expect(warns.map((warn) => warn.message)).toEqual([
      'A mail event sink failed; the send outcome is unaffected',
    ]);
    expect(warns[0]?.meta?.eventType).toBe('failed');
  });

  it('a rejecting sink on `cancelled` keeps the cancel resolved', async () => {
    const { logger, warns } = capturingLogger();
    const provider = new RecordingMailProvider();
    const svc = new MailService(provider, new TemplateEngine(), {
      defaultFrom: 'from@x.com',
      logger,
      interceptors: [() => false],
      onEvent: (event) =>
        event.type === 'cancelled' ? Promise.reject(new Error('sink down')) : Promise.resolve(),
    });

    await expect(svc.send({ to: 'to@x.com', subject: 'Hi' })).resolves.toEqual({ rejected: [] });

    expect(provider.sent).toHaveLength(0);
    expect(warns[0]?.meta?.eventType).toBe('cancelled');
  });
});

describe('MailService.sendTemplate — a render failure emits failed', () => {
  it('emits failed with the message envelope when rendering throws, and rethrows', async () => {
    const events: MailEvent[] = [];
    const provider = new RecordingMailProvider();
    const svc = new MailService(provider, new TemplateEngine(), {
      defaultFrom: 'from@x.com',
      onEvent: (event) => {
        events.push(event);
        return Promise.resolve();
      },
    });

    await expect(
      svc.sendTemplate('missing', { to: 'to@x.com', subject: 'Hi' }, {}),
    ).rejects.toThrow('Unknown mail template: missing');

    expect(provider.sent).toHaveLength(0);
    expect(events.map((event) => event.type)).toEqual(['failed']);
    const failed = events[0];
    if (failed?.type === 'failed') {
      expect(failed.envelope).toEqual({
        from: 'from@x.com',
        to: ['to@x.com'],
        cc: [],
        bcc: [],
        subject: 'Hi',
        attachments: [],
      });
      expect(failed.error).toBe('Error');
    }
  });
});

/** `count` distinct addresses, in order. */
function addresses(count: number, domain = 'example.com'): string[] {
  return Array.from({ length: count }, (_, index) => `user${index}@${domain}`);
}

/** A mailer recording its events and provider calls. */
function recordingMailer(options?: { interceptors?: MailInterceptor[] }): {
  svc: MailService;
  provider: RecordingMailProvider;
  events: MailEvent[];
} {
  const provider = new RecordingMailProvider();
  const events: MailEvent[] = [];
  const svc = new MailService(provider, new TemplateEngine(), {
    defaultFrom: 'from@example.com',
    ...(options?.interceptors === undefined ? {} : { interceptors: options.interceptors }),
    onEvent: (event) => {
      events.push(event);
      return Promise.resolve();
    },
  });
  return { svc, provider, events };
}

describe('MailEvent envelope — a list over 1000 entries keeps its first 1000 and counts the rest', () => {
  it('a send to 1001 recipients reaches all 1001 and the envelope carries the first 1000 with truncated.to', async () => {
    const { svc, provider, events } = recordingMailer();
    const to = addresses(1001);

    await svc.send({ to, subject: 'Invite' });

    expect(provider.sent[0]?.to).toHaveLength(1001);
    const envelope = events[0]?.envelope;
    expect(events.map((event) => event.type)).toEqual(['sending', 'sent']);
    expect(envelope?.to).toEqual(to.slice(0, 1000));
    expect(envelope?.truncated).toEqual({ to: 1 });
    expect(Object.isFrozen(envelope?.truncated)).toBe(true);
  });

  it('a list of exactly 1000 entries is copied whole, with no truncated field', async () => {
    const { svc, events } = recordingMailer();
    const to = addresses(1000);

    await svc.send({ to, subject: 'Invite' });

    expect(events[0]?.envelope.to).toEqual(to);
    expect(events[0]?.envelope).not.toHaveProperty('truncated');
  });

  it('attachments over 1000 keep the first 1000 names and count the rest', async () => {
    const { svc, provider, events } = recordingMailer();
    const attachments = Array.from({ length: 1003 }, (_, index) => ({
      filename: `file-${index}.txt`,
      content: 'x',
    }));

    await svc.send({ to: 'to@example.com', subject: 'Files', text: 't', attachments });

    expect(provider.sent[0]?.attachments).toHaveLength(1003);
    const envelope = events[0]?.envelope;
    expect(envelope?.attachments).toHaveLength(1000);
    expect(envelope?.attachments[999]).toEqual({ filename: 'file-999.txt', size: 1 });
    expect(envelope?.truncated).toEqual({ attachments: 3 });
  });

  it('a list over 1000 in cc alone gives truncated with only cc', async () => {
    const { svc, events } = recordingMailer();
    const cc = addresses(1002, 'cc.example.com');

    await svc.send({ to: addresses(1000), cc, bcc: ['b@example.com'], subject: 'Copy' });

    const envelope = events[0]?.envelope;
    expect(envelope?.cc).toEqual(cc.slice(0, 1000));
    expect(envelope?.truncated).toEqual({ cc: 2 });
  });

  it('a list whose length is not a safe integer reads as empty, with nothing counted as cut', async () => {
    const events: MailEvent[] = [];
    const svc = new MailService(new RecordingMailProvider(), new TemplateEngine(), {
      interceptors: [() => false],
      onEvent: (event) => {
        events.push(event);
        return Promise.resolve();
      },
    });
    const to = new Proxy<string[]>(['to@example.com'], {
      get: (target, key, receiver): unknown =>
        key === 'length' ? 1.5 : Reflect.get(target, key, receiver),
    });

    await svc.send({ to, subject: 'Odd length' });

    expect(events[0]?.envelope.to).toEqual([]);
    expect(events[0]?.envelope).not.toHaveProperty('truncated');
  });

  it('a cut bcc list is counted under bcc alone', async () => {
    const { svc, events } = recordingMailer();

    await svc.send({ to: 'to@example.com', bcc: addresses(1001), subject: 'Blind' });

    expect(events[0]?.envelope.truncated).toEqual({ bcc: 1 });
  });
});

describe('MailService — a list with holes is refused before any per-entry work', () => {
  /** A maximal sparse list: one entry, length 2**32-1. */
  function maximalSparse<T>(entry: T): T[] {
    const list = new Array<T>(2 ** 32 - 1);
    list[0] = entry;
    return list;
  }

  it.each([
    { field: 'to', message: { to: maximalSparse('to@example.com'), subject: 's' } },
    {
      field: 'cc',
      message: { to: 'to@example.com', cc: maximalSparse('cc@example.com'), subject: 's' },
    },
    {
      field: 'bcc',
      message: { to: 'to@example.com', bcc: maximalSparse('b@example.com'), subject: 's' },
    },
    {
      field: 'attachments',
      message: {
        to: 'to@example.com',
        subject: 's',
        attachments: maximalSparse({ filename: 'a.txt', content: 'secret-content' }),
      },
    },
  ])(
    'a sparse $field of length 2**32-1 is refused at once, naming the field',
    async ({ field, message }) => {
      const { svc, provider, events } = recordingMailer();
      const send = vi.spyOn(provider, 'send');

      const error = await svc.send(message as MailMessage).then(
        () => undefined,
        (reason: unknown) => reason,
      );

      expect(error).toBeInstanceOf(TypeError);
      expect((error as TypeError).message).toBe(`Mail ${field} must be a list without holes`);
      expect((error as TypeError).message).not.toContain('example.com');
      expect((error as TypeError).message).not.toContain('secret');
      expect(send).not.toHaveBeenCalled();
      expect(events.map((event) => event.type)).toEqual(['failed']);
    },
  );

  it('a short list with a hole is refused even when extra keys make up the count', async () => {
    const { svc, provider } = recordingMailer();
    const to: string[] = [];
    to[1] = 'to@example.com';
    Object.assign(to, { extra: 'x' }); // two own keys for a length of two

    await expect(svc.send({ to, subject: 's' })).rejects.toThrow(
      'Mail to must be a list without holes',
    );
    expect(provider.sent).toHaveLength(0);
  });

  it('the check reads the final message: an interceptor that opens a hole is refused', async () => {
    const holed = (message: MailMessage): MailMessage => {
      const cc: string[] = [];
      cc.length = 3;
      return { ...message, cc };
    };
    const { svc, provider } = recordingMailer({ interceptors: [holed] });

    await expect(svc.send({ to: 'to@example.com', subject: 's' })).rejects.toThrow(
      'Mail cc must be a list without holes',
    );
    expect(provider.sent).toHaveLength(0);
  });

  it('dense lists still send unchanged', async () => {
    const { svc, provider, events } = recordingMailer();

    await svc.send({
      to: ['a@example.com', 'b@example.com'],
      cc: ['c@example.com'],
      bcc: ['d@example.com'],
      subject: 'Dense',
      text: 't',
      attachments: [{ filename: 'a.txt', content: 'x' }],
    });

    expect(provider.sent[0]).toMatchObject({
      to: ['a@example.com', 'b@example.com'],
      cc: ['c@example.com'],
      bcc: ['d@example.com'],
    });
    expect(provider.sent[0]?.attachments).toHaveLength(1);
    expect(events.map((event) => event.type)).toEqual(['sending', 'sent']);
    expect(events[0]?.envelope).not.toHaveProperty('truncated');
  });
});

describe('MailService — each recipient list is read once, as a snapshot taken at send', () => {
  /** The largest length an array can have: walking it slot by slot takes minutes. */
  const MAX_LENGTH = 2 ** 32 - 1;

  it('a Proxy whose length grows after the first read sends the short dense list it first reported', async () => {
    const { svc, provider, events } = recordingMailer();
    let lengthReads = 0;
    const to = new Proxy<string[]>(['a@example.com', 'b@example.com'], {
      get(target, key, receiver) {
        if (key === 'length') return lengthReads++ === 0 ? target.length : MAX_LENGTH;
        return Reflect.get(target, key, receiver) as unknown;
      },
    });

    await svc.send({ to, subject: 's' });

    expect(lengthReads).toBe(1);
    expect(provider.sent[0]?.to).toEqual(['a@example.com', 'b@example.com']);
    expect(provider.sent[0]?.to).toHaveLength(2);
    expect(events.map((event) => event.envelope.to)).toEqual([
      ['a@example.com', 'b@example.com'],
      ['a@example.com', 'b@example.com'],
    ]);
    expect(events[0]?.envelope).not.toHaveProperty('truncated');
  });

  it('an attachment filename getter that stretches message.to during the send cannot reach the provider', async () => {
    const { svc, provider, events } = recordingMailer();
    const to = ['a@example.com', 'b@example.com'];
    const attachment = {
      get filename(): string {
        to.length = MAX_LENGTH;
        return 'a.txt';
      },
      content: 'x',
    };

    await svc.send({ to, subject: 's', attachments: [attachment] });

    expect(to).toHaveLength(MAX_LENGTH); // the getter did run
    expect(provider.sent[0]?.to).toEqual(['a@example.com', 'b@example.com']);
    expect(events.map((event) => event.envelope.to)).toEqual([
      ['a@example.com', 'b@example.com'],
      ['a@example.com', 'b@example.com'],
    ]);
    expect(events[0]?.envelope).not.toHaveProperty('truncated');
  });

  it.each(['to', 'cc', 'bcc'] as const)(
    'an address pushed onto %s after send() is called is neither mailed nor reported',
    async (field) => {
      const { svc, provider, events } = recordingMailer();
      const list = ['listed@example.com'];
      const message: MailMessage =
        field === 'to'
          ? { to: list, subject: 's' }
          : { to: 'to@example.com', [field]: list, subject: 's' };

      const sending = svc.send(message);
      list.push('late@example.com');
      await sending;

      expect(provider.sent[0]?.[field]).toEqual(['listed@example.com']);
      expect(Object.isFrozen(provider.sent[0]?.[field])).toBe(true);
      expect(events.map((event) => event.type)).toEqual(['sending', 'sent']);
      for (const event of events) expect(event.envelope[field]).toEqual(['listed@example.com']);
    },
  );

  it('an attachment pushed after send() is called is not sent', async () => {
    const { svc, provider } = recordingMailer();
    const attachments: { filename: string; content: string }[] = [
      { filename: 'a.txt', content: 'x' },
    ];

    const sending = svc.send({ to: 'to@example.com', subject: 's', attachments });
    attachments.push({ filename: 'late.txt', content: 'y' });
    await sending;

    expect(provider.sent[0]?.attachments?.map((entry) => entry.filename)).toEqual(['a.txt']);
  });

  it('the provider failed envelope describes the snapshot too', async () => {
    const provider = new RecordingMailProvider({ failWith: new Error('down') });
    const events: MailEvent[] = [];
    const svc = new MailService(provider, new TemplateEngine(), {
      defaultFrom: 'from@example.com',
      onEvent: (event) => {
        events.push(event);
        return Promise.resolve();
      },
    });
    const to = ['listed@example.com'];

    const sending = svc.send({ to, subject: 's' });
    to.push('late@example.com');
    await expect(sending).rejects.toThrow('down');

    expect(events.map((event) => [event.type, event.envelope.to])).toEqual([
      ['sending', ['listed@example.com']],
      ['failed', ['listed@example.com']],
    ]);
  });

  it.each([
    { label: 'a string', length: '2' },
    { label: 'a fraction', length: 1.5 },
    { label: 'a negative', length: -1 },
  ])('a Proxy reporting $label length is refused as not a dense list', async ({ length }) => {
    const { svc, provider } = recordingMailer();
    const to = new Proxy<string[]>(['a@example.com', 'b@example.com'], {
      get(target, key, receiver) {
        if (key === 'length') return length;
        return Reflect.get(target, key, receiver) as unknown;
      },
    });

    await expect(svc.send({ to, subject: 's' })).rejects.toThrow(
      'Mail to must be a list without holes',
    );
    expect(provider.sent).toHaveLength(0);
  });

  it('a plain dense list and a lone address send exactly as given', async () => {
    const { svc, provider, events } = recordingMailer();

    await svc.send({ to: ['a@example.com', 'b@example.com'], subject: 'One' });
    await svc.send({ to: 'solo@example.com', cc: [], subject: 'Two' });

    expect(provider.sent[0]).toEqual({
      to: ['a@example.com', 'b@example.com'],
      subject: 'One',
      from: 'from@example.com',
    });
    expect(provider.sent[1]).toEqual({
      to: 'solo@example.com',
      cc: [],
      subject: 'Two',
      from: 'from@example.com',
    });
    expect(events.map((event) => event.envelope.to)).toEqual([
      ['a@example.com', 'b@example.com'],
      ['a@example.com', 'b@example.com'],
      ['solo@example.com'],
      ['solo@example.com'],
    ]);
  });
});

describe('MailService — every envelope describes the message the provider received', () => {
  /** A getter that answers `first` on its first read and `later` on every other. */
  function shifting(first: string, later: string): () => string {
    let reads = 0;
    return () => (reads++ === 0 ? first : later);
  }

  it('an attachment filename getter is read once: provider and every envelope show the same name', async () => {
    const { svc, provider, events } = recordingMailer();
    const filename = shifting('real.txt', 'shown.txt');
    const attachment = {
      get filename(): string {
        return filename();
      },
      content: 'abc',
    };

    await svc.send({ to: 'to@example.com', subject: 's', attachments: [attachment] });

    expect(provider.sent[0]?.attachments?.map((entry) => entry.filename)).toEqual(['real.txt']);
    expect(events.map((event) => [event.type, event.envelope.attachments])).toEqual([
      ['sending', [{ filename: 'real.txt', size: 3 }]],
      ['sent', [{ filename: 'real.txt', size: 3 }]],
    ]);
  });

  it('a from getter is read once: provider and every envelope show the same sender', async () => {
    const { svc, provider, events } = recordingMailer();
    const from = shifting('real@example.com', 'shown@example.com');
    const message = {
      to: 'to@example.com',
      subject: 's',
      get from(): string {
        return from();
      },
    };

    await svc.send(message);

    expect(provider.sent[0]?.from).toBe('real@example.com');
    expect(events.map((event) => [event.type, event.envelope.from])).toEqual([
      ['sending', 'real@example.com'],
      ['sent', 'real@example.com'],
    ]);
  });

  it('an attachment changed while a rejecting provider is pending leaves failed equal to sending and to what the provider got', async () => {
    let fail: (error: Error) => void = () => undefined;
    const received: OutgoingMail[] = [];
    const provider = new RecordingMailProvider();
    vi.spyOn(provider, 'send').mockImplementation((mail) => {
      received.push(mail);
      return new Promise<MailSendResult>((_resolve, reject) => {
        fail = reject;
      });
    });
    const events: MailEvent[] = [];
    const svc = new MailService(provider, new TemplateEngine(), {
      defaultFrom: 'from@example.com',
      onEvent: (event) => {
        events.push(event);
        return Promise.resolve();
      },
    });
    const attachment = { filename: 'a.txt', content: 'x' };

    const sending = svc.send({ to: 'to@example.com', subject: 's', attachments: [attachment] });
    await realSetImmediate();
    expect(received).toHaveLength(1);
    attachment.filename = 'changed.txt';
    attachment.content = 'yyyyyyyy';
    fail(new ProviderError('down'));
    await expect(sending).rejects.toThrow('down');

    const sent = received[0]?.attachments?.map((entry) => ({
      filename: entry.filename,
      size: entry.content.byteLength,
    }));
    expect(sent).toEqual([{ filename: 'a.txt', size: 1 }]);
    expect(events.map((event) => event.type)).toEqual(['sending', 'failed']);
    expect(events[0]?.envelope.attachments).toEqual(sent);
    expect(events[1]?.envelope).toBe(events[0]?.envelope);
  });

  it('an ordinary message is sent and described exactly as given', async () => {
    const { svc, provider, events } = recordingMailer();

    await svc.send({
      from: 'me@example.com',
      to: ['a@example.com'],
      cc: ['c@example.com'],
      subject: 'Plain',
      text: 't',
      attachments: [
        { filename: 'a.txt', content: new Uint8Array([1, 2]), contentType: 'text/plain' },
      ],
    });

    expect(provider.sent[0]).toEqual({
      from: 'me@example.com',
      to: ['a@example.com'],
      cc: ['c@example.com'],
      subject: 'Plain',
      text: 't',
      attachments: [
        { filename: 'a.txt', content: new Uint8Array([1, 2]), contentType: 'text/plain' },
      ],
    });
    expect(events[0]?.envelope).toEqual({
      from: 'me@example.com',
      to: ['a@example.com'],
      cc: ['c@example.com'],
      bcc: [],
      subject: 'Plain',
      attachments: [{ filename: 'a.txt', size: 2 }],
    });
  });
});

describe('MailService — a recipient field of the wrong shape is refused before the provider', () => {
  const wrongShapes: readonly { label: string; value: () => unknown }[] = [
    { label: 'a String object', value: () => new String('hidden@example.com') },
    { label: 'a Set', value: () => new Set(['hidden@example.com']) },
    { label: 'a plain object', value: () => ({ 0: 'hidden@example.com', length: 1 }) },
    { label: 'a number', value: () => 42 },
  ];
  const cases = wrongShapes.flatMap(({ label, value }) => [
    {
      field: 'to',
      label,
      value,
      expected: `Mail to must be a string or a list; received ${describeValueKind(value())}`,
    },
    {
      field: 'cc',
      label,
      value,
      expected: `Mail cc must be a list; received ${describeValueKind(value())}`,
    },
    {
      field: 'bcc',
      label,
      value,
      expected: `Mail bcc must be a list; received ${describeValueKind(value())}`,
    },
  ]);

  it.each(cases)('$label as $field is refused', async ({ field, value, expected }) => {
    const { svc, provider, events } = recordingMailer();
    const send = vi.spyOn(provider, 'send');
    const message = { to: 'to@example.com', subject: 's', [field]: value() };

    const error = await svc.send(message as unknown as MailMessage).then(
      () => undefined,
      (reason: unknown) => reason,
    );

    expect(error).toBeInstanceOf(TypeError);
    expect((error as TypeError).message).toBe(expected);
    expect(send).not.toHaveBeenCalled();
    expect(events.map((event) => event.type)).toEqual(['failed']);
  });

  it('a lone string as cc is refused: the field is a list', async () => {
    const { svc, provider } = recordingMailer();
    const message = { to: 'to@example.com', cc: 'c@example.com', subject: 's' };

    await expect(svc.send(message as unknown as MailMessage)).rejects.toThrow(
      'Mail cc must be a list',
    );
    expect(provider.sent).toHaveLength(0);
  });

  it('the from check still comes first', async () => {
    const provider = new RecordingMailProvider();
    const svc = new MailService(provider, new TemplateEngine());
    const message = { to: new Set(['a@example.com']), subject: 's' };

    await expect(svc.send(message as unknown as MailMessage)).rejects.toThrow(
      'MailMessage requires a "from" address or a configured default',
    );
  });

  it('a string or list to, and absent or listed cc and bcc, still send', async () => {
    const { svc, provider } = recordingMailer();

    await svc.send({ to: 'solo@example.com', subject: 'One' });
    await svc.send({ to: ['a@example.com'], cc: [], bcc: ['b@example.com'], subject: 'Two' });
    await svc.send({
      to: 'x@example.com',
      cc: undefined,
      subject: 'Three',
    } as unknown as MailMessage);

    expect(provider.sent.map((mail) => [mail.to, mail.cc, mail.bcc])).toEqual([
      ['solo@example.com', undefined, undefined],
      [['a@example.com'], [], ['b@example.com']],
      ['x@example.com', undefined, undefined],
    ]);
  });
});

describe('MailService — a recipient entry, sender or subject that is not a string is refused', () => {
  /** Sends `message` and returns the rejection, or `undefined` when it resolved. */
  function refusal(svc: MailService, message: unknown): Promise<unknown> {
    return svc.send(message as MailMessage).then(
      () => undefined,
      (reason: unknown) => reason,
    );
  }

  const wrongEntries: readonly { label: string; value: () => unknown }[] = [
    { label: 'a String object', value: () => new String('hidden@example.com') },
    { label: 'a nested array', value: () => ['hidden@example.com'] },
    { label: 'an object with a toString', value: () => ({ toString: () => 'hidden@example.com' }) },
    { label: 'a number', value: () => 42 },
  ];
  const entryCases = wrongEntries.flatMap(({ label, value }) =>
    (['to', 'cc', 'bcc'] as const).map((field) => ({ field, label, value })),
  );

  it.each(entryCases)('$label as a $field entry is refused', async ({ field, value }) => {
    const { svc, provider, events } = recordingMailer();
    const send = vi.spyOn(provider, 'send');
    const message = { to: 'to@example.com', subject: 's', [field]: ['a@example.com', value()] };

    const error = await refusal(svc, message);

    expect(error).toBeInstanceOf(TypeError);
    // The field is named, never the value.
    expect((error as TypeError).message).toBe(
      `Mail ${field} entries must be strings; received ${describeValueKind(value())}`,
    );
    expect(send).not.toHaveBeenCalled();
    expect(events.map((event) => event.type)).toEqual(['failed']);
  });

  it('a list with holes is refused as such before any entry is checked', async () => {
    const { svc, provider } = recordingMailer();
    const sparse: unknown[] = [new String('hidden@example.com')];
    sparse.length = 3;

    await expect(refusal(svc, { to: sparse, subject: 's' })).resolves.toEqual(
      new TypeError('Mail to must be a list without holes'),
    );
    expect(provider.sent).toHaveLength(0);
  });

  const wrongSenders: readonly { label: string; value: () => unknown }[] = [
    { label: 'a String object', value: () => new String('hidden@example.com') },
    { label: 'a number', value: () => 7 },
    { label: 'an address object', value: () => ({ name: 'Boss', address: 'hidden@example.com' }) },
  ];
  const senderCases = wrongSenders.flatMap(({ label, value }) => [
    { label, value, defaultFrom: true },
    { label, value, defaultFrom: false },
  ]);

  it.each(senderCases)(
    '$label as from is refused (default sender configured: $defaultFrom)',
    async ({ value, defaultFrom }) => {
      const provider = new RecordingMailProvider();
      const send = vi.spyOn(provider, 'send');
      const events: MailEvent[] = [];
      const svc = new MailService(provider, new TemplateEngine(), {
        ...(defaultFrom ? { defaultFrom: 'noreply@example.com' } : {}),
        onEvent: (event) => {
          events.push(event);
          return Promise.resolve();
        },
      });

      const error = await refusal(svc, { to: 'to@example.com', subject: 's', from: value() });

      expect(error).toEqual(
        new TypeError(`Mail from must be a string; received ${describeValueKind(value())}`),
      );
      expect(send).not.toHaveBeenCalled();
      expect(events.map((event) => event.type)).toEqual(['failed']);
      // The refused sender is left out, never reported as the default.
      expect(events[0]?.envelope.from).toBeUndefined();
    },
  );

  it('refuses a configured default sender that is not a string at construction', () => {
    expect(
      () =>
        new MailService(new RecordingMailProvider(), new TemplateEngine(), {
          defaultFrom: 42 as unknown as string,
        }),
    ).toThrow('defaults.from must be one address');
  });

  it.each([
    {
      label: 'a from getter that throws',
      defaultFrom: 'noreply@example.com',
      message: (): unknown => ({
        to: 'to@example.com',
        subject: 's',
        get from(): string {
          throw new Error('getter');
        },
      }),
      error: new Error('getter'),
    },
  ])('the failed event names no sender for $label', async ({ defaultFrom, message, error }) => {
    const provider = new RecordingMailProvider();
    const send = vi.spyOn(provider, 'send');
    const events: MailEvent[] = [];
    const svc = new MailService(provider, new TemplateEngine(), {
      defaultFrom,
      onEvent: (event) => {
        events.push(event);
        return Promise.resolve();
      },
    });

    await expect(refusal(svc, message())).resolves.toEqual(error);
    expect(send).not.toHaveBeenCalled();
    expect(events.map((event) => event.type)).toEqual(['failed']);
    expect(events[0]?.envelope.from).toBeUndefined();
  });

  it('the from type is checked before the recipient shape', async () => {
    const { svc } = recordingMailer();
    const message = { to: new Set(['a@example.com']), subject: 's', from: 7 };

    await expect(refusal(svc, message)).resolves.toEqual(
      new TypeError('Mail from must be a string; received a number'),
    );
  });

  it.each([
    { label: 'a String object', value: (): unknown => new String('Hidden subject') },
    { label: 'a number', value: (): unknown => 1 },
    { label: 'null', value: (): unknown => null },
  ])('$label as subject is refused', async ({ value }) => {
    const { svc, provider, events } = recordingMailer();
    const send = vi.spyOn(provider, 'send');

    const error = await refusal(svc, { to: 'to@example.com', subject: value() });

    expect(error).toEqual(
      new TypeError(`Mail subject must be a string; received ${describeValueKind(value())}`),
    );
    expect(send).not.toHaveBeenCalled();
    expect(events.map((event) => event.type)).toEqual(['failed']);
  });

  it('valid messages still send: string entries, a lone to, an absent subject and sendTemplate', async () => {
    const provider = new RecordingMailProvider();
    const events: MailEvent[] = [];
    const svc = new MailService(provider, new TemplateEngine({ tpl: { text: 'BODY' } }), {
      defaultFrom: 'noreply@example.com',
      onEvent: (event) => {
        events.push(event);
        return Promise.resolve();
      },
    });

    await svc.send({
      from: 'me@example.com',
      to: ['a@example.com', 'b@example.com'],
      cc: ['c@example.com'],
      bcc: ['d@example.com'],
      subject: 'Listed',
    });
    await svc.send({ to: 'solo@example.com' } as MailMessage);
    await svc.sendTemplate('tpl', { to: 'tpl@example.com', subject: 'Rendered' }, {});

    expect(provider.sent).toEqual([
      {
        from: 'me@example.com',
        to: ['a@example.com', 'b@example.com'],
        cc: ['c@example.com'],
        bcc: ['d@example.com'],
        subject: 'Listed',
      },
      { from: 'noreply@example.com', to: 'solo@example.com' },
      { from: 'noreply@example.com', to: 'tpl@example.com', subject: 'Rendered', text: 'BODY' },
    ]);
    expect(events.filter((event) => event.type === 'sent').map((event) => event.envelope)).toEqual([
      {
        from: 'me@example.com',
        to: ['a@example.com', 'b@example.com'],
        cc: ['c@example.com'],
        bcc: ['d@example.com'],
        subject: 'Listed',
        attachments: [],
      },
      {
        from: 'noreply@example.com',
        to: ['solo@example.com'],
        cc: [],
        bcc: [],
        subject: '',
        attachments: [],
      },
      {
        from: 'noreply@example.com',
        to: ['tpl@example.com'],
        cc: [],
        bcc: [],
        subject: 'Rendered',
        attachments: [],
      },
    ]);
  });
});
