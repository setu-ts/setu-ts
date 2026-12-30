import { describe, expect, it } from 'vitest';

import { LifecycleManager } from '../../src/lifecycle/lifecycle-manager.ts';

describe('LifecycleManager.runRegister', () => {
  it('runs registered onRegister hooks in registration order', async () => {
    const lifecycle = new LifecycleManager();
    const order: string[] = [];
    lifecycle.onRegister(() => {
      order.push('first');
    });
    lifecycle.onRegister(() => {
      order.push('second');
    });

    await lifecycle.runRegister();

    expect(order).toEqual(['first', 'second']);
  });

  it('drains only hooks added since the previous call (cursor)', async () => {
    const lifecycle = new LifecycleManager();
    const order: string[] = [];

    lifecycle.onRegister(() => {
      order.push('a');
    });
    await lifecycle.runRegister();

    // Hook added after the first drain must run on the next drain, and the
    // already-run hook must NOT run again.
    lifecycle.onRegister(() => {
      order.push('b');
    });
    await lifecycle.runRegister();

    expect(order).toEqual(['a', 'b']);
  });

  it('is a no-op when there are no pending hooks', async () => {
    const lifecycle = new LifecycleManager();
    await lifecycle.runRegister();
    // A second drain with nothing added is also safe.
    await lifecycle.runRegister();
  });

  it('drains a hook registered by another onRegister hook in the same pass', async () => {
    const lifecycle = new LifecycleManager();
    const order: string[] = [];

    lifecycle.onRegister(() => {
      order.push('outer');
      lifecycle.onRegister(() => {
        order.push('inner');
      });
    });

    await lifecycle.runRegister();

    expect(order).toEqual(['outer', 'inner']);
  });

  it('supports async onRegister hooks', async () => {
    const lifecycle = new LifecycleManager();
    const order: string[] = [];

    lifecycle.onRegister(async () => {
      await Promise.resolve();
      order.push('async');
    });

    await lifecycle.runRegister();

    expect(order).toEqual(['async']);
  });
});

describe('LifecycleManager — onStopping', () => {
  it('runs stopping hooks in reverse registration order (LIFO)', async () => {
    const lifecycle = new LifecycleManager();
    const order: string[] = [];

    lifecycle.onStopping(() => {
      order.push('first');
    });
    lifecycle.onStopping(() => {
      order.push('second');
    });

    await lifecycle.runStopping();

    expect(order).toEqual(['second', 'first']);
  });

  it('awaits async stopping hooks', async () => {
    const lifecycle = new LifecycleManager();
    const order: string[] = [];

    lifecycle.onStopping(async () => {
      await Promise.resolve();
      order.push('async');
    });

    await lifecycle.runStopping();

    expect(order).toEqual(['async']);
  });

  it('runStopping() over an empty array resolves', async () => {
    const lifecycle = new LifecycleManager();
    await lifecycle.runStopping();
    expect(lifecycle.hasStopping()).toBe(false);
  });

  it('hasStopping() reports whether any hook is registered', () => {
    const lifecycle = new LifecycleManager();
    expect(lifecycle.hasStopping()).toBe(false);
    lifecycle.onStopping(() => {});
    expect(lifecycle.hasStopping()).toBe(true);
  });

  it('a rejecting stopping hook surfaces from runStopping()', async () => {
    const lifecycle = new LifecycleManager();
    lifecycle.onStopping(() => Promise.reject(new Error('hook failed')));
    await expect(lifecycle.runStopping()).rejects.toThrow('hook failed');
  });

  it('runs every stopping hook and preserves one failure identity', async () => {
    const lifecycle = new LifecycleManager();
    const ran: string[] = [];
    const failure = new Error('middle failed');
    lifecycle.onStopping(() => {
      ran.push('first');
    });
    lifecycle.onStopping(() => {
      ran.push('middle');
      throw failure;
    });
    lifecycle.onStopping(() => {
      ran.push('last');
    });

    await expect(lifecycle.runStopping()).rejects.toBe(failure);
    expect(ran).toEqual(['last', 'middle', 'first']);
  });

  it('aggregates multiple stopping hook failures with the phase name', async () => {
    const lifecycle = new LifecycleManager();
    const first = new Error('first');
    const second = new Error('second');
    lifecycle.onStopping(() => {
      throw first;
    });
    lifecycle.onStopping(() => {
      throw second;
    });

    const failure = await lifecycle.runStopping().then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(AggregateError);
    if (!(failure instanceof AggregateError)) throw new Error('expected AggregateError');
    expect(failure.message).toBe('One or more stopping hooks failed.');
    expect(failure.errors).toEqual([second, first]);
  });
});

describe('LifecycleManager — onShutdown', () => {
  it('runs every shutdown hook and preserves one failure identity', async () => {
    const lifecycle = new LifecycleManager();
    const ran: string[] = [];
    const failure = new Error('middle failed');
    lifecycle.onShutdown(() => {
      ran.push('first');
    });
    lifecycle.onShutdown(() => {
      ran.push('middle');
      throw failure;
    });
    lifecycle.onShutdown(() => {
      ran.push('last');
    });

    await expect(lifecycle.runShutdown()).rejects.toBe(failure);
    expect(ran).toEqual(['last', 'middle', 'first']);
  });

  it('aggregates multiple shutdown hook failures with the phase name', async () => {
    const lifecycle = new LifecycleManager();
    const first = new Error('first');
    const second = new Error('second');
    lifecycle.onShutdown(() => {
      throw first;
    });
    lifecycle.onShutdown(() => {
      throw second;
    });

    const failure = await lifecycle.runShutdown().then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(AggregateError);
    if (!(failure instanceof AggregateError)) throw new Error('expected AggregateError');
    expect(failure.message).toBe('One or more shutdown hooks failed.');
    expect(failure.errors).toEqual([second, first]);
  });
});

describe('LifecycleManager after a cancelled start', () => {
  it('adds a close hook to the phase until it begins, then runs a late one at once', async () => {
    const lifecycle = new LifecycleManager();
    const late: (() => void | Promise<void>)[] = [];
    lifecycle.cancelRegistrations((hook) => late.push(hook));
    const ran: string[] = [];
    lifecycle.onRegister(() => void ran.push('register'));
    lifecycle.onInit(() => void ran.push('init'));
    lifecycle.onBootstrap(() => void ran.push('bootstrap'));
    lifecycle.onRequest(() => void ran.push('request'));
    lifecycle.onResponse(() => void ran.push('response'));
    lifecycle.onError(() => void ran.push('error'));
    lifecycle.onStopping(() => void ran.push('stopping'));
    lifecycle.onShutdown(() => void ran.push('shutdown'));
    lifecycle.onClose(() => void ran.push('close'));

    await lifecycle.runRegister();
    await lifecycle.runInit();
    await lifecycle.runBootstrap();
    await lifecycle.runStopping();
    await lifecycle.runShutdown();
    await lifecycle.runClose();
    expect(lifecycle.getRequestHooks()).toHaveLength(0);
    expect(lifecycle.getResponseHooks()).toHaveLength(0);
    expect(lifecycle.getErrorHooks()).toHaveLength(0);
    expect(lifecycle.hasStopping()).toBe(false);
    expect(ran).toEqual(['close']);
    expect(late).toHaveLength(0);

    lifecycle.onClose(() => void ran.push('late close'));
    expect(late).toHaveLength(1);
    await late[0]!();
    expect(ran).toEqual(['close', 'late close']);
  });
});

describe('LifecycleManager — hooks registered during a phase', () => {
  it('does not rerun or loop when a shutdown hook registers another shutdown hook', async () => {
    const manager = new LifecycleManager();
    const ran: string[] = [];
    manager.onShutdown(() => {
      ran.push('release');
    });
    manager.onShutdown(() => {
      ran.push('register-extra');
      manager.onShutdown(() => {
        ran.push('extra');
      });
    });

    await manager.runShutdown();

    expect(ran).toEqual(['register-extra', 'release']);
  });

  it('does not rerun or loop when a stopping hook registers another stopping hook', async () => {
    const manager = new LifecycleManager();
    const ran: string[] = [];
    manager.onStopping(() => {
      ran.push('first');
    });
    manager.onStopping(() => {
      ran.push('register-extra');
      manager.onStopping(() => {
        ran.push('extra');
      });
    });

    await manager.runStopping();

    expect(ran).toEqual(['register-extra', 'first']);
  });

  it('does not rerun or loop when a close hook registers another close hook', async () => {
    const manager = new LifecycleManager();
    const ran: string[] = [];
    const reRegister = (): void => {
      ran.push('register-extra');
      manager.onClose(reRegister);
    };
    manager.onClose(reRegister);
    manager.onClose(() => {
      ran.push('second');
    });

    await manager.runClose();

    expect(ran).toEqual(['second', 'register-extra']);
  });
});

describe('LifecycleManager — observed ordinals', () => {
  it('numbers hooks by execution order in the drain phases, LIFO phases included', async () => {
    const manager = new LifecycleManager();
    const seen: string[] = [];
    manager.setLifecycleObserver({
      clock: () => null,
      onHook: (observation) => {
        seen.push(`${observation.phase}:${observation.ordinal}`);
      },
    });
    const ran: string[] = [];
    for (const name of ['a', 'b', 'c']) {
      manager.onStopping(() => {
        ran.push(`stopping-${name}`);
      });
      manager.onShutdown(() => {
        ran.push(`shutdown-${name}`);
      });
      manager.onClose(() => {
        ran.push(`close-${name}`);
      });
    }

    await manager.runStopping();
    await manager.runShutdown();
    await manager.runClose();

    expect(ran).toEqual([
      'stopping-c',
      'stopping-b',
      'stopping-a',
      'shutdown-c',
      'shutdown-b',
      'shutdown-a',
      'close-c',
      'close-b',
      'close-a',
    ]);
    expect(seen).toEqual([
      'stopping:1',
      'stopping:2',
      'stopping:3',
      'shutdown:1',
      'shutdown:2',
      'shutdown:3',
      'close:1',
      'close:2',
      'close:3',
    ]);
  });
});
