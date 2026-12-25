/**
 * How mail events reach their listeners: one bounded queue per listener, one
 * call at a time, a report for a slow one, and two drains at shutdown.
 *
 * @module
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ILogger, IMailer, IMailEventSource, IRuntimeServices } from '@setu-ts/common';
import type { MailEnvelope, MailEvent, TimerHandle } from '@setu-ts/common';
import { CAPABILITIES } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import {
  DEFAULT_MAIL_EVENT_OPTIONS,
  DELIVERY_WINDOW_MS,
  discardedWarning,
  LISTENER_FAILED_WARNING,
  MailEventSource,
  resolveMailEventOptions,
} from '../../src/events/mail-event-source.ts';
import {
  droppedWarning,
  slowListenerWarning,
  WARNING_INTERVAL_MS,
} from '../../src/events/listener-queue.ts';
import type { MailEventOptions } from '../../src/interfaces/index.ts';
import { MailPlugin } from '../../src/plugin/mail-plugin.ts';
import { MailService } from '../../src/services/mail-service.ts';
import { TemplateEngine } from '../../src/templates/template-engine.ts';
import { RecordingMailProvider } from '../fixtures/recording-mail-provider.ts';

const never = (): Promise<void> => new Promise(() => {});

function event(subject: string): MailEvent {
  const envelope: MailEnvelope = { to: ['to@x.com'], cc: [], bcc: [], subject, attachments: [] };
  return { type: 'sending', envelope };
}

/** A source on fake timers; `workers` gives it a recording `waitUntil`. */
function setup(
  options: MailEventOptions = {},
  workers = false,
  onWarn: (source: MailEventSource) => void = () => {},
) {
  const warnings: string[] = [];
  const kept: Promise<unknown>[] = [];
  const runtime = {
    hrtime: () => performance.now(),
    setTimeout: (fn: () => void, ms: number): TimerHandle => setTimeout(fn, ms),
    clearTimeout: (handle: TimerHandle): void => clearTimeout(handle as number),
    ...(workers && { waitUntil: (task: Promise<unknown>): void => void kept.push(task) }),
  } as unknown as IRuntimeServices;
  const logger = {
    warn: (message: string): void => {
      warnings.push(message);
      onWarn(source);
    },
  };
  const source = new MailEventSource(
    runtime,
    logger as unknown as ILogger,
    resolveMailEventOptions(options),
  );
  return { source, warnings, kept };
}

const flush = (): Promise<unknown> => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('mail event delivery', () => {
  it('gives a listener its events in order and one at a time, however long each takes', async () => {
    const { source } = setup();
    let running = 0;
    let most = 0;
    const seen: string[] = [];
    source.subscribe(async ({ envelope }) => {
      most = Math.max(most, ++running);
      await new Promise((resolve) => setTimeout(resolve, 100));
      running -= 1;
      seen.push(envelope.subject);
    });
    const subjects = ['1', '2', '3', '4', '5'];
    for (const subject of subjects) await source.dispatch(event(subject));
    await vi.advanceTimersByTimeAsync(500);
    expect(seen).toEqual(subjects);
    expect(most).toBe(1);
  });

  it('holds only the queue of a listener that hangs, and skips nothing once it answers', async () => {
    const { source, warnings } = setup();
    const slow: string[] = [];
    const quick: string[] = [];
    const gate = Promise.withResolvers<void>();
    source.subscribe(async ({ envelope }) => {
      slow.push(envelope.subject);
      if (slow.length === 1) await gate.promise;
    });
    source.subscribe(({ envelope }) => void quick.push(envelope.subject));

    for (const subject of ['1', '2', '3']) await source.dispatch(event(subject));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(quick).toEqual(['1', '2', '3']);
    expect(slow).toEqual(['1']);
    expect(warnings).toEqual([slowListenerWarning(2)]);

    gate.resolve();
    await flush();
    expect(slow).toEqual(['1', '2', '3']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('repeats the slow warning once a minute while the call runs', async () => {
    const { source, warnings } = setup({ listenerTimeoutMs: 100 });
    source.subscribe(never);
    await source.dispatch(event('1'));
    await vi.advanceTimersByTimeAsync(100);
    await source.dispatch(event('2'));
    await vi.advanceTimersByTimeAsync(WARNING_INTERVAL_MS - 1);
    expect(warnings).toEqual([slowListenerWarning(0)]);
    await vi.advanceTimersByTimeAsync(1);
    expect(warnings).toEqual([slowListenerWarning(0), slowListenerWarning(1)]);
  });

  it('does not report a second slow call within a minute of the first', async () => {
    const { source, warnings } = setup({ listenerTimeoutMs: 100 });
    source.subscribe(() => new Promise((resolve) => setTimeout(resolve, 200)));
    await source.dispatch(event('1'));
    await source.dispatch(event('2'));
    await vi.advanceTimersByTimeAsync(400);
    expect(warnings).toEqual([slowListenerWarning(1)]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('finishes a send without waiting for any listener', async () => {
    const { source } = setup();
    source.subscribe(never);
    const provider = new RecordingMailProvider();
    const service = new MailService(provider, new TemplateEngine(), {
      defaultFrom: 'from@x.com',
      onEvent: (sent) => source.dispatch(sent),
    });
    await Promise.all(
      ['1', '2', '3'].map((subject) => service.send({ to: 'to@x.com', subject, text: 't' })),
    );
    expect(provider.sent).toHaveLength(3);
  });

  it('drops an event only when that listener has maxPending waiting, and counts the drops', async () => {
    const { source, warnings } = setup({ maxPending: 2, listenerTimeoutMs: 1_000_000 });
    const gate = Promise.withResolvers<void>();
    const slow: string[] = [];
    const quick: string[] = [];
    source.subscribe(async ({ envelope }) => {
      slow.push(envelope.subject);
      await gate.promise;
    });
    source.subscribe(({ envelope }) => void quick.push(envelope.subject));
    for (const subject of ['1', '2', '3', '4', '5', '6']) {
      await source.dispatch(event(subject));
      await flush();
    }
    expect(quick).toEqual(['1', '2', '3', '4', '5', '6']);
    // The first drop is reported at once, the others with the next report.
    expect(warnings).toEqual([droppedWarning(1)]);

    await vi.advanceTimersByTimeAsync(WARNING_INTERVAL_MS);
    gate.resolve();
    await flush();
    expect(slow).toEqual(['1', '2', '3']);
    expect(warnings).toEqual([droppedWarning(1), droppedWarning(2)]);
  });

  it('counts and warns once when the logger itself sends mail', async () => {
    const { source, warnings } = setup(
      { maxPending: 1, listenerTimeoutMs: 1_000_000 },
      false,
      (self) => {
        void self.dispatch(event('alert'));
      },
    );
    source.subscribe(never);
    for (const subject of ['called', 'waits', 'dropped']) await source.dispatch(event(subject));
    expect(warnings).toEqual([droppedWarning(1)]);
    // The first warning's own alert was dropped too, and is reported next.
    await vi.advanceTimersByTimeAsync(WARNING_INTERVAL_MS);
    await source.dispatch(event('dropped'));
    expect(warnings).toEqual([droppedWarning(1), droppedWarning(1)]);
    // That warning's alert and the event itself wait for the interval after it.
    await vi.advanceTimersByTimeAsync(WARNING_INTERVAL_MS);
    await source.dispatch(event('dropped'));
    expect(warnings).toEqual([droppedWarning(1), droppedWarning(1), droppedWarning(2)]);
  });

  describe('a logger that reacts to the warning about a full queue', () => {
    /** One full listener between the event and two quick ones. */
    async function overflow(react: (source: MailEventSource, stops: (() => void)[]) => void) {
      let reacted = false;
      const stops: (() => void)[] = [];
      const { source, warnings } = setup({ maxPending: 1 }, false, (self) => {
        if (reacted) return;
        reacted = true;
        react(self, stops);
      });
      const seen: Record<string, string[]> = { a: [], b: [], late: [] };
      stops.push(source.subscribe(never));
      for (const name of ['a', 'b'])
        stops.push(source.subscribe(({ envelope }) => void seen[name]!.push(envelope.subject)));
      for (const subject of ['1', '2', '3']) {
        await source.dispatch(event(subject));
        await flush();
      }
      expect(warnings[0]).toBe(droppedWarning(1));
      return { source, seen };
    }

    it.each([
      ['removes the full listener', 0],
      ['removes a listener behind it', 2],
    ])('%s: every other listener still gets the event', async (_name, index) => {
      const { seen } = await overflow((_source, stops) => stops[index]!());
      expect(seen).toMatchObject({ a: ['1', '2', '3'], b: ['1', '2', '3'] });
    });

    it('adds a listener: it gets only later events', async () => {
      const { source, seen } = await overflow((self) => {
        self.subscribe(({ envelope }) => void seen.late!.push(envelope.subject));
      });
      expect(seen.late).toEqual([]);
      await source.dispatch(event('4'));
      await flush();
      expect(seen.late).toEqual(['4']);
    });

    it('sends mail: its event comes after the one being dispatched', async () => {
      const { seen } = await overflow((self) => void self.dispatch(event('alert')));
      expect(seen).toMatchObject({ a: ['1', '2', '3', 'alert'], b: ['1', '2', '3', 'alert'] });
    });
  });

  it('keeps the order for a listener whose held-back drops are reported as it gets an event', async () => {
    let alerts = 0;
    const { source, warnings } = setup({ maxPending: 1 }, false, (self) => {
      if (++alerts === 3) void self.dispatch(event('alert'));
    });
    const gate = Promise.withResolvers<void>();
    const seen: string[] = [];
    source.subscribe(async ({ envelope }) => {
      seen.push(envelope.subject);
      if (envelope.subject === '1') await gate.promise;
    });
    for (const subject of ['1', '2', '3', '4']) {
      await source.dispatch(event(subject));
      await flush();
    }
    // `4` is counted but not reported yet; the slow call is.
    await vi.advanceTimersByTimeAsync(WARNING_INTERVAL_MS - 1);
    gate.resolve();
    await flush();
    expect(warnings).toEqual([droppedWarning(1), slowListenerWarning(1)]);
    await vi.advanceTimersByTimeAsync(1);

    await source.dispatch(event('5'));
    await flush();

    expect(warnings.at(-1)).toBe(droppedWarning(1));
    expect(seen).toEqual(['1', '2', '5', 'alert']);
  });

  it('gives a function subscribed twice each event twice, still one call at a time', async () => {
    const { source } = setup();
    let running = 0;
    let most = 0;
    const listener = vi.fn(async () => {
      most = Math.max(most, ++running);
      await new Promise((resolve) => setTimeout(resolve, 10));
      running -= 1;
    });
    const stop = source.subscribe(listener);
    source.subscribe(listener);
    await source.dispatch(event('1'));
    await vi.advanceTimersByTimeAsync(20);
    expect([listener.mock.calls.length, most]).toEqual([2, 1]);

    stop();
    stop();
    await source.dispatch(event('2'));
    await vi.advanceTimersByTimeAsync(20);
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it('still delivers what was dispatched before a listener left', async () => {
    const { source } = setup();
    const seen: string[] = [];
    const stop = source.subscribe(({ envelope }) => void seen.push(envelope.subject));
    await source.dispatch(event('1'));
    await source.dispatch(event('2'));
    stop();
    await source.dispatch(event('3'));
    await flush();
    expect(seen).toEqual(['1', '2']);
  });

  it('reports a listener that rejects long after its limit, and goes on', async () => {
    const { source, warnings } = setup({ listenerTimeoutMs: 10 });
    let calls = 0;
    source.subscribe(async () => {
      if (++calls > 1) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
      throw new Error('late');
    });
    await source.dispatch(event('1'));
    await source.dispatch(event('2'));
    await vi.advanceTimersByTimeAsync(50);
    expect(warnings).toEqual([slowListenerWarning(1), LISTENER_FAILED_WARNING]);
    expect(calls).toBe(2);
  });
});

describe('mail event drain at shutdown', () => {
  it('ends as soon as the last delivery does', async () => {
    const { source, warnings } = setup();
    source.subscribe(() => new Promise((resolve) => setTimeout(resolve, 100)));
    await source.dispatch(event('1'));
    await source.dispatch(event('2'));
    let drained = false;
    void source.drain(true).then(() => (drained = true));
    await vi.advanceTimersByTimeAsync(199);
    expect(drained).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(drained).toBe(true);
    expect(warnings).toEqual([]);
  });

  it('gives up at its bound; only the last drain discards, with one count', async () => {
    const { source, warnings } = setup({ drainTimeoutMs: 200, listenerTimeoutMs: 1_000_000 });
    const seen = vi.fn(never);
    source.subscribe(seen);
    for (const subject of ['1', '2', '3']) await source.dispatch(event(subject));
    const first = source.drain();
    await vi.advanceTimersByTimeAsync(200);
    await first;
    expect(warnings).toEqual([]);
    const last = source.drain(true);
    await vi.advanceTimersByTimeAsync(200);
    await last;
    expect(warnings).toEqual([discardedWarning(3)]);
    expect(seen).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('returns at once with nothing pending', async () => {
    await expect(setup().source.drain(true)).resolves.toBeUndefined();
  });
});

describe('mail events where a request ends with its response', () => {
  it('hands waitUntil one promise per event, which settles once every listener had it', async () => {
    const { source, kept } = setup({}, true);
    await source.dispatch(event('nobody'));
    expect(kept).toHaveLength(0);
    source.subscribe(() => new Promise((resolve) => setTimeout(resolve, 100)));
    source.subscribe(() => undefined);
    await source.dispatch(event('1'));
    expect(kept).toHaveLength(1);
    let settled = false;
    void kept[0]!.then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(99);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('gives up a call and an event whose request has ended, so later events are delivered', async () => {
    const { source, kept, warnings } = setup({ listenerTimeoutMs: 1_000_000 }, true);
    const seen: string[] = [];
    source.subscribe(({ envelope }) => {
      seen.push(envelope.subject);
      return envelope.subject === 'hangs' ? never() : undefined;
    });
    await source.dispatch(event('hangs'));
    await source.dispatch(event('expires with it'));
    await vi.advanceTimersByTimeAsync(1_000);
    await source.dispatch(event('later'));
    await vi.advanceTimersByTimeAsync(DELIVERY_WINDOW_MS - 1_000);
    expect(seen).toEqual(['hangs', 'later']);
    expect(warnings).toEqual([droppedWarning(1)]);
    await Promise.all(kept);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('drops an event whose request ended before its call could run', async () => {
    const { source, warnings } = setup({}, true);
    const seen: string[] = [];
    source.subscribe(({ envelope }) => void seen.push(envelope.subject));
    void source.dispatch(event('late'));
    // The thread is busy for the whole window, so no continuation runs in it.
    vi.advanceTimersByTime(DELIVERY_WINDOW_MS);
    await source.dispatch(event('next'));
    await flush();
    expect(seen).toEqual(['next']);
    expect(warnings).toEqual([droppedWarning(1)]);
  });

  it('keeps one call at a time when a call that lost its turn ends', async () => {
    const { source } = setup({ listenerTimeoutMs: 1_000_000 }, true);
    const seen: string[] = [];
    const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    source.subscribe(({ envelope }) => {
      seen.push(envelope.subject);
      return gates[seen.length - 1]?.promise;
    });
    await source.dispatch(event('1'));
    await vi.advanceTimersByTimeAsync(DELIVERY_WINDOW_MS);
    await source.dispatch(event('2'));
    await source.dispatch(event('3'));
    await flush();
    expect(seen).toEqual(['1', '2']);
    // `1` has already given up its turn: its end must not start `3` beside `2`.
    gates[0]!.resolve();
    await flush();
    expect(seen).toEqual(['1', '2']);
    gates[1]!.resolve();
    await flush();
    expect(seen).toEqual(['1', '2', '3']);
  });

  it('stops watching a call that loses its turn while its warning is logged', async () => {
    let alerts = 0;
    const { source, warnings } = setup({ listenerTimeoutMs: DELIVERY_WINDOW_MS }, true, (self) => {
      if (++alerts === 1) void self.dispatch(event('alert'));
    });
    const seen: string[] = [];
    source.subscribe(({ envelope }) => {
      seen.push(envelope.subject);
      return envelope.subject === 'hangs' ? never() : undefined;
    });
    await source.dispatch(event('hangs'));
    await vi.advanceTimersByTimeAsync(DELIVERY_WINDOW_MS);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(2 * WARNING_INTERVAL_MS);
    expect(seen).toEqual(['hangs', 'alert']);
    expect(warnings).toEqual([slowListenerWarning(0)]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('never reports a finished call when a timer of another request cannot be stopped', async () => {
    const clear = vi.spyOn(globalThis, 'clearTimeout').mockImplementation(() => {});
    const { source, warnings } = setup({ listenerTimeoutMs: 1_000 }, true);
    const seen: string[] = [];
    source.subscribe(async ({ envelope }) => {
      seen.push(envelope.subject);
      const ms = envelope.subject === 'long' ? DELIVERY_WINDOW_MS - 500 : 900;
      await new Promise((resolve) => setTimeout(resolve, ms));
    });
    await source.dispatch(event('long'));
    await source.dispatch(event('short'));
    // `short` runs while its own expiry timer fires, then ends.
    await vi.advanceTimersByTimeAsync(DELIVERY_WINDOW_MS + 5 * WARNING_INTERVAL_MS);
    expect(seen).toEqual(['long', 'short']);
    expect(warnings).toEqual([slowListenerWarning(1)]);
    clear.mockRestore();
  });

  it('still delivers when waitUntil throws', async () => {
    const seen = vi.fn();
    const source = new MailEventSource({
      hrtime: () => performance.now(),
      setTimeout: (fn: () => void, ms: number): TimerHandle => setTimeout(fn, ms),
      clearTimeout: (handle: TimerHandle): void => clearTimeout(handle as number),
      waitUntil: (): void => {
        throw new Error('no request');
      },
    } as unknown as IRuntimeServices);
    source.subscribe(seen);
    await expect(source.dispatch(event('1'))).resolves.toBeUndefined();
    await flush();
    expect(seen).toHaveBeenCalledOnce();
  });
});

describe('MailPlugin events options', () => {
  it('uses the documented defaults', () => {
    expect(resolveMailEventOptions()).toEqual({
      maxPending: 10_000,
      listenerTimeoutMs: 5_000,
      drainTimeoutMs: 5_000,
    });
    expect(DEFAULT_MAIL_EVENT_OPTIONS).toEqual(resolveMailEventOptions({}));
  });

  for (const [name, bad, good] of [
    ['maxPending', [0, -1, 1.5, NaN, Infinity], [1, 1_000_000]],
    ['listenerTimeoutMs', [0, -1, 1.5, NaN, 2 ** 31], [1, 2 ** 31 - 1]],
    ['drainTimeoutMs', [0, -1, 1.5, NaN, 2 ** 31], [1, 2 ** 31 - 1]],
  ] as const) {
    it(`refuses an out-of-range ${name} when the plugin is created`, () => {
      for (const value of bad) {
        expect(() => MailPlugin({ events: { [name]: value } }), String(value)).toThrow(
          new RegExp(`^MailPlugin options\\.events\\.${name} must be`),
        );
      }
      for (const value of good) MailPlugin({ events: { [name]: value } });
    });
  }

  it('applies the configured limits through a running application', async () => {
    vi.useRealTimers();
    const app = createApplication();
    app.register(RuntimePlugin());
    app.register(
      MailPlugin({
        defaults: { from: 'from@x.com' },
        options: { sink: () => undefined },
        events: { drainTimeoutMs: 20 },
      }),
    );
    await app.start();
    app.services.get<IMailEventSource>(CAPABILITIES.MAIL_EVENTS).subscribe(never);
    await app.services.get<IMailer>(CAPABILITIES.MAIL).send({ to: 'to@x.com', subject: 's' });
    const started = performance.now();
    await app.stop();
    // Two drains of 20 ms, not two of the default 5 s.
    expect(performance.now() - started).toBeLessThan(4_000);
  });
});
