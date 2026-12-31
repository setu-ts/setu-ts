/**
 * The plugin's link log: when the registered transport reports a change of its
 * link, the plugin logs the loss at `warn` and the return at `info`, once per
 * change. The subscription is guarded — a custom transport may throw at
 * registration time or from its handler without breaking the start-up — and
 * the handler is removed again when the application closes.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import type {
  HealthCheckResult,
  IPluginContext,
  IRealtimeBackplane,
  RealtimeLinkChange,
} from '@setu-ts/common';
import { RealtimeBackplanePlugin } from '../../../src/plugin/realtime-backplane-plugin.ts';

interface Harness {
  readonly ctx: IPluginContext;
  readonly warnings: string[];
  readonly infos: string[];
  readonly closeHooks: Array<() => void | Promise<void>>;
}

function createContext(): Harness {
  const health = new Map<string, () => Promise<HealthCheckResult>>();
  const closeHooks: Array<() => void | Promise<void>> = [];
  const warnings: string[] = [];
  const infos: string[] = [];
  let counter = 0;

  const ctx = {
    runtime: {
      platform: () => 'node',
      uuid: (): string => `uuid-${++counter}`,
      hrtime: (): number => performance.now(),
      setTimeout: (fn: () => void, ms: number): unknown => setTimeout(fn, ms),
      clearTimeout: (handle: unknown): void =>
        clearTimeout(handle as ReturnType<typeof setTimeout>),
    },
    logger: {
      info: (message: string): void => {
        infos.push(message);
      },
      warn: (message: string): void => {
        warnings.push(message);
      },
      error: (): void => {},
      debug: (): void => {},
      trace: (): void => {},
      fatal: (): void => {},
    },
    services: {
      has: (): boolean => false,
      get: <T>(): T => undefined as T,
      register: (): void => {},
    },
    health: {
      register: (name: string, check: () => Promise<HealthCheckResult>): void => {
        health.set(name, check);
      },
    },
    lifecycle: {
      onClose: (hook: () => void | Promise<void>): void => {
        closeHooks.push(hook);
      },
    },
  } as unknown as IPluginContext;

  return { ctx, warnings, infos, closeHooks };
}

/** A transport that hands its handler to the test and never reports by itself. */
function transportWithLink(handlerOut: (handler: (change: RealtimeLinkChange) => void) => void): {
  instance: IRealtimeBackplane;
  emit: (change: RealtimeLinkChange) => void;
  removed: () => boolean;
} {
  let handler: ((change: RealtimeLinkChange) => void) | undefined;
  let removed = false;
  const instance: IRealtimeBackplane = {
    origin: 'custom',
    connect: () => Promise.resolve(),
    publish: () => Promise.resolve(),
    subscribe: () => Promise.resolve(() => {}),
    close: () => Promise.resolve(),
    onLinkChange: (registered) => {
      handlerOut(registered);
      handler = registered;
      return () => {
        removed = true;
        handler = undefined;
      };
    },
  };
  return {
    instance,
    emit: (change) => handler?.(change),
    removed: () => removed,
  };
}

describe('RealtimeBackplanePlugin link log', () => {
  it('warns once on a loss and infos once on the return', async () => {
    let capture: ((change: RealtimeLinkChange) => void) | undefined;
    const transport = transportWithLink((handler) => {
      capture = handler;
    });
    const harness = createContext();
    await RealtimeBackplanePlugin({ transport: 'custom', instance: transport.instance }).register(
      harness.ctx,
    );

    capture?.({ connected: false });
    capture?.({ connected: false });
    expect(harness.warnings).toHaveLength(1);
    expect(harness.infos).toEqual([]);

    capture?.({ connected: true });
    expect(harness.infos).toHaveLength(1);
    expect(harness.warnings).toHaveLength(1);

    // A repeat of the same state is not a change.
    capture?.({ connected: true });
    expect(harness.infos).toHaveLength(1);
  });

  it('keeps running when a change arrives as a value it cannot read', async () => {
    let capture: ((change: RealtimeLinkChange) => void) | undefined;
    const transport = transportWithLink((handler) => {
      capture = handler;
    });
    const harness = createContext();
    await RealtimeBackplanePlugin({ transport: 'custom', instance: transport.instance }).register(
      harness.ctx,
    );
    if (capture === undefined) throw new Error('the transport was never subscribed');

    // A misbehaving transport may hand over anything; none of it may throw
    // out of the callback or log a line.
    expect(() => (capture as (change: unknown) => void)(undefined)).not.toThrow();
    expect(() => (capture as (change: unknown) => void)('lost')).not.toThrow();
    expect(() => (capture as (change: unknown) => void)({})).not.toThrow();
    expect(harness.warnings).toEqual([]);
    expect(harness.infos).toEqual([]);
  });

  it('registers anyway when the transport throws on the subscription', async () => {
    const instance: IRealtimeBackplane = {
      origin: 'custom',
      connect: () => Promise.resolve(),
      publish: () => Promise.resolve(),
      subscribe: () => Promise.resolve(() => {}),
      close: () => Promise.resolve(),
      onLinkChange: () => {
        throw new Error('no link answers here');
      },
    };
    const harness = createContext();
    // The whole registration must survive the transport's refusal.
    await RealtimeBackplanePlugin({ transport: 'custom', instance }).register(harness.ctx);
    expect(harness.warnings).toEqual([]);
    expect(harness.infos).toEqual([]);
  });

  it('never subscribes when the transport omits the member', async () => {
    const instance: IRealtimeBackplane = {
      origin: 'custom',
      connect: () => Promise.resolve(),
      publish: () => Promise.resolve(),
      subscribe: () => Promise.resolve(() => {}),
      close: () => Promise.resolve(),
    };
    const harness = createContext();
    await RealtimeBackplanePlugin({ transport: 'custom', instance }).register(harness.ctx);

    expect(harness.warnings).toEqual([]);
    expect(harness.infos).toEqual([]);
  });

  it('removes the handler before it closes the transport', async () => {
    const order: string[] = [];
    let report: ((change: RealtimeLinkChange) => void) | undefined;
    const instance: IRealtimeBackplane = {
      origin: 'self',
      connect: () => Promise.resolve(),
      publish: () => Promise.resolve(),
      subscribe: () => Promise.resolve(() => {}),
      onLinkChange: (handler) => {
        report = handler;
        return () => {
          order.push('removed');
          report = undefined;
          throw new Error('refused');
        };
      },
      close: () => {
        order.push('closed');
        report?.({ connected: false });
        return Promise.resolve();
      },
    };
    const harness = createContext();
    await RealtimeBackplanePlugin({ transport: 'custom', instance }).register(harness.ctx);
    for (const hook of harness.closeHooks) await hook();

    expect(order).toEqual(['removed', 'closed']);
    expect(harness.warnings).toEqual([]);
  });
});
