/**
 * Unit tests for SseService — open, channel, connectionCount, onClosed.
 *
 * @module
 */
import { describe, expect, it, vi } from 'vitest';
import type { ILogger, IRealtimeBackplane, ISseConnection, SseMessage } from '@setu-ts/common';
import { SseService } from '../../src/services/sse-service.ts';
import { createFakeContext } from '../fixtures/fake-context.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';

describe('SseService', () => {
  it.each([undefined, 0])(
    'uses a 30 s default heartbeat, with zero disabling it (%s)',
    (heartbeatMs) => {
      const runtime = createFakeRuntime();
      const interval = vi.spyOn(runtime, 'setInterval');
      const service = new SseService(
        heartbeatMs === undefined ? undefined : { heartbeatMs },
        runtime,
      );
      const conn = service.open(createFakeContext({ runtime }));
      try {
        if (heartbeatMs === undefined)
          expect(interval).toHaveBeenCalledWith(expect.any(Function), 30_000);
        else expect(interval).not.toHaveBeenCalled();
      } finally {
        conn.close();
      }
    },
  );
  it.each([Number.NaN, -1, 2.5, Infinity, 2 ** 31])(
    'refuses a heartbeat that would become a 1 ms timer (%s)',
    (heartbeatMs) => {
      const build = (): void => void new SseService({ heartbeatMs }, createFakeRuntime());
      expect(build).toThrow(RangeError);
      expect(build).toThrow(
        /^sse-plugin: 'heartbeatMs' must be a whole number at least 0 at most 2147483647 \(finite\); received /,
      );
    },
  );

  it.each([-1, 1.5, Number.NaN, 2_147_483_648])(
    'refuses a retryMs that is not a whole number from 0 to 2147483647 (%s)',
    (retryMs) => {
      const build = (): void => void new SseService({ retryMs }, createFakeRuntime());
      expect(build).toThrow(RangeError);
      expect(build).toThrow(
        /^sse-plugin: 'retryMs' must be a whole number at least 0 at most 2147483647 \(finite\); received /,
      );
    },
  );

  it.each([0, 3000])('accepts a retryMs of %s', (retryMs) => {
    expect(() => new SseService({ retryMs }, createFakeRuntime())).not.toThrow();
  });

  it('should return 0 connections initially', () => {
    const runtime = createFakeRuntime({ uuidPrefix: 'svc' });
    const service = new SseService({}, runtime);
    expect(service.connectionCount).toBe(0);
  });

  it('should increment connectionCount on open', () => {
    const runtime = createFakeRuntime({ uuidPrefix: 'svc' });
    const service = new SseService({}, runtime);
    const ctx = createFakeContext({ runtime });
    const conn = service.open(ctx);
    void conn;
    expect(service.connectionCount).toBe(1);
  });

  it('should decrement connectionCount on close', () => {
    const runtime = createFakeRuntime({ uuidPrefix: 'svc' });
    const service = new SseService({}, runtime);
    const ctx = createFakeContext({ runtime });
    const conn = service.open(ctx);
    expect(service.connectionCount).toBe(1);
    conn.close();
    expect(service.connectionCount).toBe(0);
  });

  it('should return a connection with isOpen true', () => {
    const runtime = createFakeRuntime({ uuidPrefix: 'svc' });
    const service = new SseService({}, runtime);
    const ctx = createFakeContext({ runtime });
    const conn = service.open(ctx);
    expect(conn.isOpen).toBe(true);
  });

  it('should expose lastEventId from header', () => {
    const runtime = createFakeRuntime({ uuidPrefix: 'svc' });
    const service = new SseService({}, runtime);
    const ctx = createFakeContext({
      runtime,
      headers: { 'last-event-id': 'evt-42' },
    });
    const conn = service.open(ctx);
    expect(conn.lastEventId).toBe('evt-42');
  });

  it('should have null lastEventId when header absent', () => {
    const runtime = createFakeRuntime({ uuidPrefix: 'svc' });
    const service = new SseService({}, runtime);
    const ctx = createFakeContext({ runtime });
    const conn = service.open(ctx);
    expect(conn.lastEventId).toBeNull();
  });

  it('should get-or-create a channel', () => {
    const runtime = createFakeRuntime({ uuidPrefix: 'svc' });
    const service = new SseService({}, runtime);
    const ch1 = service.channel('room');
    ch1.add(service.open(createFakeContext({ runtime })));
    const ch2 = service.channel('room');
    expect(ch1).toBe(ch2);
  });

  it('should have a connectionCount of 0 after all connections close', () => {
    const runtime = createFakeRuntime({ uuidPrefix: 'svc' });
    const service = new SseService({}, runtime);
    const ctx = createFakeContext({ runtime });
    service.open(ctx);
    expect(service.connectionCount).toBe(1);
    // Close via closeAll simulates shutdown.
    service.closeAll();
    expect(service.connectionCount).toBe(0);
  });
});

describe('SseService opening the backplane transport on first connection', () => {
  /** A backplane recording connects, optionally failing the first attempt. */
  function recordingBackplane(failFirst = false): IRealtimeBackplane & {
    readonly connects: number[];
  } {
    const connects: number[] = [];
    let attempts = 0;
    return {
      connects,
      origin: 'node-a',
      connect: (): Promise<void> => {
        attempts++;
        connects.push(attempts);
        return failFirst && attempts === 1
          ? Promise.reject(new Error('transport unreachable'))
          : Promise.resolve();
      },
      publish: (): Promise<void> => Promise.resolve(),
      subscribe: (): Promise<() => void> => Promise.resolve(() => {}),
      close: (): Promise<void> => Promise.resolve(),
    } as unknown as IRealtimeBackplane & { readonly connects: number[] };
  }

  it('opens the transport when the first client connects', () => {
    // Without this a listen-only replica never opens a transport and receives
    // nothing: `subscribe()` registers a handler, it does not open a transport.
    const runtime = createFakeRuntime({ uuidPrefix: 'svc' });
    const backplane = recordingBackplane();
    const service = new SseService({}, runtime, backplane);

    service.open(createFakeContext({ runtime }));

    expect(backplane.connects).toEqual([1]);
  });

  it('opens once across many connections', () => {
    const runtime = createFakeRuntime({ uuidPrefix: 'svc' });
    const backplane = recordingBackplane();
    const service = new SseService({}, runtime, backplane);

    service.open(createFakeContext({ runtime }));
    service.open(createFakeContext({ runtime }));

    expect(backplane.connects).toEqual([1]);
  });

  it('retries on a later connection after a failed open, and reports it', async () => {
    const runtime = createFakeRuntime({ uuidPrefix: 'svc' });
    const warnings: string[] = [];
    const logger = { warn: (message: string): void => void warnings.push(message) };
    const backplane = recordingBackplane(true);
    const service = new SseService({}, runtime, backplane, logger as unknown as undefined);

    service.open(createFakeContext({ runtime }));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(warnings[0]).toContain('backplane connect failed');
    service.open(createFakeContext({ runtime }));
    expect(backplane.connects).toEqual([1, 2]);
  });

  it('reports a non-Error rejection without losing the value', async () => {
    const runtime = createFakeRuntime({ uuidPrefix: 'svc' });
    const warnings: unknown[] = [];
    const logger = {
      warn: (_message: string, meta?: unknown): void => void warnings.push(meta),
    };
    const backplane = {
      origin: 'node-a',
      connect: (): Promise<void> => Promise.reject('transport gone'),
      publish: (): Promise<void> => Promise.resolve(),
      subscribe: (): Promise<() => void> => Promise.resolve(() => {}),
      close: (): Promise<void> => Promise.resolve(),
    } as unknown as IRealtimeBackplane;
    const service = new SseService({}, runtime, backplane, logger as unknown as undefined);

    service.open(createFakeContext({ runtime }));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(warnings[0]).toMatchObject({ error: 'transport gone' });
  });
});

describe('SseService.peek (M74 / X3-8)', () => {
  it('returns undefined before channel() has ever been called for that name', () => {
    const runtime = createFakeRuntime({ uuidPrefix: 'svc' });
    const service = new SseService({}, runtime);

    expect(service.peek('deploys')).toBeUndefined();
  });

  it('returns the identical channel object channel() returns', () => {
    const runtime = createFakeRuntime({ uuidPrefix: 'svc' });
    const service = new SseService({}, runtime);
    const created = service.channel('deploys');
    created.add(service.open(createFakeContext({ runtime })));

    expect(service.peek('deploys')).toBe(created);
  });

  it('reads a caller-supplied name without registering it', () => {
    const runtime = createFakeRuntime({ uuidPrefix: 'svc' });
    const service = new SseService({}, runtime);

    for (let i = 0; i < 50; i++) {
      expect(service.peek(`build:${i}`)).toBeUndefined();
    }

    // Nothing was created, so the one name that IS created afterwards is the
    // only one the registry holds.
    expect(service.channel('deploys').size).toBe(0);
    expect(service.peek('build:0')).toBeUndefined();
  });
});

describe('SseService.channelCount (M74)', () => {
  it('starts at zero and counts each distinct channel with members', () => {
    const runtime = createFakeRuntime({ uuidPrefix: 'svc' });
    const service = new SseService({}, runtime);

    expect(service.channelCount).toBe(0);

    service.channel('deploys').add(service.open(createFakeContext({ runtime })));
    service.channel('builds').add(service.open(createFakeContext({ runtime })));
    service.channel('deploys');

    expect(service.channelCount).toBe(2);
  });

  it('is not moved by peek', () => {
    const runtime = createFakeRuntime({ uuidPrefix: 'svc' });
    const service = new SseService({}, runtime);

    service.peek('deploys');

    expect(service.channelCount).toBe(0);
  });

  it('falls when the last member disconnects while held handles remain usable', () => {
    const runtime = createFakeRuntime({ uuidPrefix: 'svc' });
    const service = new SseService({}, runtime);
    const channel = service.channel('deploys');
    const conn = service.open(createFakeContext({ runtime }));
    channel.add(conn);

    expect(service.channelCount).toBe(1);
    conn.close();
    expect(service.peek('deploys')).toBeUndefined();
    expect(service.channelCount).toBe(0);
    expect(channel.size).toBe(0);
  });

  it('is reset to zero by closeAll', () => {
    const runtime = createFakeRuntime({ uuidPrefix: 'svc' });
    const service = new SseService({}, runtime);
    service.channel('a').add(service.open(createFakeContext({ runtime })));
    service.channel('b').add(service.open(createFakeContext({ runtime })));
    expect(service.channelCount).toBe(2);

    service.closeAll();

    expect(service.channelCount).toBe(0);
    expect(service.peek('a')).toBeUndefined();
  });
});

describe('SseService.deliverRemoteFrame', () => {
  /** A connection double recording every message it was asked to deliver. */
  function recordingMember(received: SseMessage[]): ISseConnection {
    return {
      id: 'member',
      lastEventId: null,
      isOpen: true,
      result: undefined,
      send: (msg: SseMessage): void => {
        received.push(msg);
      },
      comment: (): void => {},
      close: (): void => {},
    } as unknown as ISseConnection;
  }

  it('refuses an arriving frame whose id field carries a line break', () => {
    const warnings: Array<{ message: string; meta: Record<string, unknown> | undefined }> = [];
    const logger = {
      warn: (message: string, meta?: Record<string, unknown>): void => {
        warnings.push({ message, meta });
      },
    };
    const service = new SseService(
      {},
      createFakeRuntime({ uuidPrefix: 'svc' }),
      undefined,
      logger as unknown as ILogger,
    );
    const received: SseMessage[] = [];
    service.channel('news').add(recordingMember(received));

    service.deliverRemoteFrame({
      kind: 'sse-channel',
      origin: 'node-b',
      name: 'news',
      data: JSON.stringify({ id: 'a\nb', data: 'x' }),
    });

    expect(received).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.message).toBe('sse: refused backplane message');
    expect(warnings[0]?.meta?.channel).toBe('news');
    // The forged id's text must never reach the log — only the reason.
    expect(JSON.stringify(warnings[0]?.meta)).not.toContain('a\\nb');
    expect(JSON.stringify(warnings[0]?.meta)).not.toContain('a\nb');
  });

  it('delivers a valid remote frame to local members (control)', () => {
    const service = new SseService({}, createFakeRuntime({ uuidPrefix: 'svc' }));
    const received: SseMessage[] = [];
    service.channel('news').add(recordingMember(received));

    service.deliverRemoteFrame({
      kind: 'sse-channel',
      origin: 'node-b',
      name: 'news',
      data: JSON.stringify({ id: '9', event: 'chat', data: 'hello' }),
    });

    expect(received).toEqual([{ id: '9', event: 'chat', data: 'hello' }]);
  });

  it('does not throw when the logger warn throws', () => {
    const logger = {
      warn: (): void => {
        throw new Error('logger boom');
      },
    };
    const service = new SseService(
      {},
      createFakeRuntime({ uuidPrefix: 'svc' }),
      undefined,
      logger as unknown as ILogger,
    );
    const received: SseMessage[] = [];
    service.channel('news').add(recordingMember(received));

    expect(() =>
      service.deliverRemoteFrame({
        kind: 'sse-channel',
        origin: 'node-b',
        name: 'news',
        data: JSON.stringify({ id: 'a\nb', data: 'x' }),
      }),
    ).not.toThrow();
    expect(received).toEqual([]);
  });
});

describe('SseService backplane publish outage log', () => {
  /** One log line per publish outcome turn; the sends settle asynchronously. */
  async function tick(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  interface ToggleBackplane {
    readonly backplane: IRealtimeBackplane;
    fail(): void;
    succeed(): void;
  }

  /** A backplane whose publishes fail or succeed as the test switches it. */
  function toggleBackplane(): ToggleBackplane {
    let failing = false;
    return {
      backplane: {
        origin: 'node-a',
        connect: () => Promise.resolve(),
        publish: () =>
          failing ? Promise.reject(new Error('redis unreachable')) : Promise.resolve(),
        subscribe: () => Promise.resolve(() => {}),
        close: () => Promise.resolve(),
      },
      fail: () => {
        failing = true;
      },
      succeed: () => {
        failing = false;
      },
    };
  }

  function recordingLogger(options?: { breakWarnFirst?: boolean }): {
    logger: ILogger;
    warnings: string[];
    infos: Array<{ message: string; meta: Record<string, unknown> | undefined }>;
    unbreak(): void;
  } {
    const warnings: string[] = [];
    const infos: Array<{ message: string; meta: Record<string, unknown> | undefined }> = [];
    let broken = options?.breakWarnFirst === true;
    const logger = {
      warn: (message: string, _meta?: Record<string, unknown>): void => {
        if (broken) throw new Error('logger broken');
        warnings.push(message);
      },
      info: (message: string, meta?: Record<string, unknown>): void => {
        infos.push({ message, meta });
      },
    } as unknown as ILogger;
    return {
      logger,
      warnings,
      infos,
      unbreak: (): void => {
        broken = false;
      },
    };
  }

  it('warns on the first failure of a run and counts the rest', async () => {
    const plane = toggleBackplane();
    const { logger, warnings, infos } = recordingLogger();
    const service = new SseService(
      {},
      createFakeRuntime({ uuidPrefix: 'svc' }),
      plane.backplane,
      logger,
    );
    const member = service.open(createFakeContext({ runtime: createFakeRuntime() }));
    service.channel('news').add(member);
    plane.fail();

    service.channel('news').publish({ data: '1' });
    await tick();
    service.channel('news').publish({ data: '2' });
    await tick();
    service.channel('news').publish({ data: '3' });
    await tick();

    expect(warnings).toEqual(['sse: backplane publish failed']);
    expect(infos).toEqual([]);
  });

  it('reports a transport that throws instead of rejecting, without failing the publish', async () => {
    const { logger, warnings } = recordingLogger();
    const backplane = {
      ...toggleBackplane().backplane,
      publish: (): Promise<void> => {
        throw new Error('no transport');
      },
    };
    const service = new SseService({}, createFakeRuntime({ uuidPrefix: 'svc' }), backplane, logger);

    expect(() => service.channel('news').publish({ data: '1' })).not.toThrow();
    await tick();
    expect(warnings).toEqual(['sse: backplane publish failed']);
  });

  it('logs one info with the counted failures when a publish succeeds again', async () => {
    const plane = toggleBackplane();
    const { logger, warnings, infos } = recordingLogger();
    const service = new SseService(
      {},
      createFakeRuntime({ uuidPrefix: 'svc' }),
      plane.backplane,
      logger,
    );
    const member = service.open(createFakeContext({ runtime: createFakeRuntime() }));
    service.channel('news').add(member);

    plane.fail();
    service.channel('news').publish({ data: '1' });
    await tick();
    service.channel('news').publish({ data: '2' });
    await tick();
    service.channel('news').publish({ data: '3' });
    await tick();

    plane.succeed();
    service.channel('news').publish({ data: '4' });
    await tick();

    expect(warnings).toEqual(['sse: backplane publish failed']);
    expect(infos).toEqual([{ message: 'sse: backplane publish recovered', meta: { failures: 3 } }]);
  });

  it('warns again when the logger threw and never reports an unlogged run', async () => {
    const plane = toggleBackplane();
    const { logger, warnings, infos, unbreak } = recordingLogger({ breakWarnFirst: true });
    const service = new SseService(
      {},
      createFakeRuntime({ uuidPrefix: 'svc' }),
      plane.backplane,
      logger,
    );
    const member = service.open(createFakeContext({ runtime: createFakeRuntime() }));
    service.channel('news').add(member);

    // Both failures try to warn; the throwing logger marks nothing, so no
    // recovery line follows.
    plane.fail();
    service.channel('news').publish({ data: '1' });
    await tick();
    service.channel('news').publish({ data: '2' });
    await tick();
    plane.succeed();
    service.channel('news').publish({ data: '3' });
    await tick();
    expect(warnings).toEqual([]);
    expect(infos).toEqual([]);

    // Once the logger works again, the next failure starts a fresh run.
    unbreak();
    plane.fail();
    service.channel('news').publish({ data: '4' });
    await tick();
    plane.succeed();
    service.channel('news').publish({ data: '5' });
    await tick();

    expect(warnings).toEqual(['sse: backplane publish failed']);
    expect(infos).toEqual([{ message: 'sse: backplane publish recovered', meta: { failures: 1 } }]);
  });

  it('logs nothing while every publish succeeds', async () => {
    const plane = toggleBackplane();
    const { logger, warnings, infos } = recordingLogger();
    const service = new SseService(
      {},
      createFakeRuntime({ uuidPrefix: 'svc' }),
      plane.backplane,
      logger,
    );
    const member = service.open(createFakeContext({ runtime: createFakeRuntime() }));
    service.channel('news').add(member);

    service.channel('news').publish({ data: '1' });
    await tick();
    service.channel('news').publish({ data: '2' });
    await tick();

    expect(warnings).toEqual([]);
    expect(infos).toEqual([]);
  });

  it('reports nothing and does not throw when no logger is registered', async () => {
    const plane = toggleBackplane();
    const service = new SseService({}, createFakeRuntime({ uuidPrefix: 'svc' }), plane.backplane);
    const member = service.open(createFakeContext({ runtime: createFakeRuntime() }));
    service.channel('news').add(member);

    plane.fail();
    expect(() => service.channel('news').publish({ data: '1' })).not.toThrow();
    await tick();
    plane.succeed();
    expect(() => service.channel('news').publish({ data: '2' })).not.toThrow();
    await tick();
  });
});
