import { describe, expect, it } from 'vitest';

import { createDenoRuntimeServices } from '../../src/adapters/deno/deno-runtime.ts';
import type { DenoHost } from '../../src/adapters/deno/deno-runtime.ts';
import type { GuardedFetch, GuardedFetchOptions, RuntimeSignal } from '@setu-ts/common';

function createFakeDenoHost(overrides: Partial<DenoHost> = {}): DenoHost {
  const files = new Map<string, Uint8Array>();
  const dirs = new Set<string>(['/tmp']);

  return {
    version: { deno: '2.7.5' },
    hostname: () => 'deno-host',
    env: {
      toObject: () => ({ HOME: '/home/user', PATH: '/usr/bin' }),
    },
    exit: (code?: number) => {
      throw new Error(`exit called with code ${code ?? 0}`);
    },
    build: { os: 'linux' },
    addSignalListener: () => {},
    resolveDns: (_query: string, _recordType: 'SRV' | 'A' | 'AAAA') => Promise.resolve([]),
    open: () => Promise.resolve({} as Deno.FsFile),
    readFile: (path: string) => {
      const data = files.get(path);
      if (data === undefined) {
        return Promise.reject(new Error(`ENOENT: ${path}`));
      }
      return Promise.resolve(data);
    },
    realPath: (path: string) => {
      if (files.has(path) || dirs.has(path)) {
        return Promise.resolve(path);
      }
      return Promise.reject(new Error(`ENOENT: ${path}`));
    },
    writeFile: (path: string, data: Uint8Array) => {
      files.set(path, data);
      return Promise.resolve();
    },
    stat: (path: string) => {
      if (files.has(path)) {
        return Promise.resolve({
          isFile: true,
          isDirectory: false,
          size: files.get(path)!.length,
          mtime: new Date('2025-01-01T00:00:00Z'),
        });
      }
      if (dirs.has(path)) {
        return Promise.resolve({
          isFile: false,
          isDirectory: true,
          size: 0,
          mtime: new Date('2025-01-01T00:00:00Z'),
        });
      }
      return Promise.reject(new Error(`ENOENT: ${path}`));
    },
    // Async generator, mirroring the real `Deno.readDir` (an AsyncIterable) —
    // a sync-iterable double here would hide the fact that `for await` is
    // required, which is exactly how the broken call slipped through.
    readDir: async function* (path: string) {
      if (!dirs.has(path)) {
        return;
      }
      for (const key of files.keys()) {
        if (key.startsWith(path + '/')) {
          yield { name: key.split('/').pop()! };
        }
      }
    },
    mkdir: (path: string) => {
      dirs.add(path);
      return Promise.resolve();
    },
    remove: (path: string) => {
      files.delete(path);
      dirs.delete(path);
      return Promise.resolve();
    },
    ...overrides,
  };
}

describe('createDenoRuntimeServices', () => {
  it('writes one JSON line to stderr and contains serialization/write failures', () => {
    const lines: string[] = [];
    const host = createFakeDenoHost({
      stderr: {
        writeSync(data) {
          lines.push(new TextDecoder().decode(data));
          return data.length;
        },
      },
    });
    const runtime = createDenoRuntimeServices(host);
    runtime.reportError?.({ message: 'fault' });
    expect(lines).toEqual(['{"message":"fault"}\n']);
    expect(() => runtime.reportError?.({ value: 1n })).not.toThrow();
    host.stderr = {
      writeSync() {
        throw new Error('closed');
      },
    };
    expect(() => runtime.reportError?.({ message: 'fault' })).not.toThrow();
    delete host.stderr;
    expect(() => runtime.reportError?.({ message: 'legacy injected host' })).not.toThrow();
  });
  it('returns platform "deno"', () => {
    const services = createDenoRuntimeServices(createFakeDenoHost());
    expect(services.platform()).toBe('deno');
  });

  it('returns the Deno version', () => {
    const services = createDenoRuntimeServices(createFakeDenoHost());
    expect(services.version()).toBe('2.7.5');
  });

  it('returns the hostname', () => {
    const services = createDenoRuntimeServices(createFakeDenoHost());
    expect(services.hostname()).toBe('deno-host');
  });

  it('returns environment variables', () => {
    const services = createDenoRuntimeServices(createFakeDenoHost());
    expect(services.env.HOME).toBe('/home/user');
    expect(services.env.PATH).toBe('/usr/bin');
  });

  it('exit throws via the host', () => {
    const services = createDenoRuntimeServices(createFakeDenoHost());
    expect(() => services.exit(1)).toThrow('exit called with code 1');
  });

  it('exit with no code defaults to 0', () => {
    const services = createDenoRuntimeServices(createFakeDenoHost());
    expect(() => services.exit()).toThrow('exit called with code 0');
  });

  it('fs.readFile reads a written file', async () => {
    const services = createDenoRuntimeServices(createFakeDenoHost());
    const fs = services.fs!;
    await fs.writeFile('/test.txt', new Uint8Array([1, 2, 3]));
    const data = await fs.readFile('/test.txt');
    expect(Array.from(data)).toEqual([1, 2, 3]);
  });

  it('fs.readFile rejects for missing file', async () => {
    const services = createDenoRuntimeServices(createFakeDenoHost());
    const fs = services.fs!;
    await expect(fs.readFile('/missing.txt')).rejects.toThrow('ENOENT');
  });

  it('fs.realPath resolves an existing path and rejects a missing one', async () => {
    const services = createDenoRuntimeServices(createFakeDenoHost());
    const fs = services.fs!;
    await fs.writeFile('/real.txt', new Uint8Array([1]));
    expect(await fs.realPath!('/real.txt')).toBe('/real.txt');
    await expect(fs.realPath!('/missing.txt')).rejects.toThrow('ENOENT');
  });

  it('fs.stat returns file info', async () => {
    const services = createDenoRuntimeServices(createFakeDenoHost());
    const fs = services.fs!;
    await fs.writeFile('/stat.txt', new Uint8Array([10, 20]));
    const stat = await fs.stat('/stat.txt');
    expect(stat.isFile).toBe(true);
    expect(stat.isDirectory).toBe(false);
    expect(stat.size).toBe(2);
    expect(stat.mtime).toBeInstanceOf(Date);
  });

  it('fs.stat returns directory info', async () => {
    const services = createDenoRuntimeServices(createFakeDenoHost());
    const fs = services.fs!;
    const stat = await fs.stat('/tmp');
    expect(stat.isDirectory).toBe(true);
    expect(stat.isFile).toBe(false);
  });

  it('fs.readdir lists entries', async () => {
    const services = createDenoRuntimeServices(createFakeDenoHost());
    const fs = services.fs!;
    await fs.writeFile('/tmp/a.txt', new Uint8Array([1]));
    await fs.writeFile('/tmp/b.txt', new Uint8Array([2]));
    const entries = await fs.readdir('/tmp');
    expect(entries).toContain('a.txt');
    expect(entries).toContain('b.txt');
  });

  it('fs.mkdir creates a directory', async () => {
    const services = createDenoRuntimeServices(createFakeDenoHost());
    const fs = services.fs!;
    await fs.mkdir('/newdir', { recursive: true });
    const stat = await fs.stat('/newdir');
    expect(stat.isDirectory).toBe(true);
  });

  it('fs.rm removes a file', async () => {
    const services = createDenoRuntimeServices(createFakeDenoHost());
    const fs = services.fs!;
    await fs.writeFile('/rm.txt', new Uint8Array([1]));
    await fs.rm('/rm.txt');
    await expect(fs.readFile('/rm.txt')).rejects.toThrow();
  });

  it('fs.rm removes a directory recursively', async () => {
    const services = createDenoRuntimeServices(createFakeDenoHost());
    const fs = services.fs!;
    await fs.mkdir('/rmdir', { recursive: true });
    await fs.rm('/rmdir', { recursive: true });
    await expect(fs.stat('/rmdir')).rejects.toThrow();
  });

  it('provides cross-runtime uuid', () => {
    const services = createDenoRuntimeServices(createFakeDenoHost());
    expect(services.uuid()).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('provides cross-runtime randomBytes', () => {
    const services = createDenoRuntimeServices(createFakeDenoHost());
    expect(services.randomBytes(8).length).toBe(8);
  });

  it('provides cross-runtime subtle', () => {
    const services = createDenoRuntimeServices(createFakeDenoHost());
    expect(services.subtle).toBeDefined();
  });

  it('provides cross-runtime now', () => {
    const services = createDenoRuntimeServices(createFakeDenoHost());
    expect(services.now()).toBeGreaterThan(0);
  });

  it('provides cross-runtime hrtime', () => {
    const services = createDenoRuntimeServices(createFakeDenoHost());
    expect(services.hrtime()).toBeGreaterThanOrEqual(0);
  });

  it('provides timers', () => {
    const services = createDenoRuntimeServices(createFakeDenoHost());
    expect(typeof services.setTimeout).toBe('function');
    expect(typeof services.clearTimeout).toBe('function');
    expect(typeof services.setInterval).toBe('function');
    expect(typeof services.clearInterval).toBe('function');
  });
});

describe('createDenoRuntimeServices — mtime null branch', () => {
  it('omits mtime when stat returns mtime: null', async () => {
    const host: DenoHost = {
      version: { deno: '2.7.5' },
      hostname: () => 'host',
      env: { toObject: () => ({}) },
      exit: () => {
        throw new Error('exit');
      },
      build: { os: 'linux' },
      addSignalListener: () => {},
      readFile: () => Promise.resolve(new Uint8Array()),
      realPath: (path: string) => Promise.resolve(path),
      writeFile: () => Promise.resolve(),
      stat: () =>
        Promise.resolve({
          isFile: true,
          isDirectory: false,
          size: 0,
          mtime: null,
        }),
      readDir: async function* () {},
      mkdir: () => Promise.resolve(),
      remove: () => Promise.resolve(),
      resolveDns: (_query: string, _recordType: 'SRV' | 'A' | 'AAAA') => Promise.resolve([]),
      open: () => Promise.resolve({} as Deno.FsFile),
    };
    const services = createDenoRuntimeServices(host);
    const info = await services.fs!.stat('/any');
    expect(info.isFile).toBe(true);
    expect('mtime' in info).toBe(false);
  });

  // The default host is the REAL `Deno` global. Every test above injects a
  // fake, which is how a call to the non-existent `Deno.readdir` (the real API
  // is `Deno.readDir`, an AsyncIterable) survived: the fake defined whatever
  // member the adapter happened to call. This exercises the real global.
  describe('default host (real Deno global)', () => {
    it('fs.readdir lists a real directory through Deno.readDir', async () => {
      const services = createDenoRuntimeServices();
      // Read-only: the suite runs without --allow-write, so list a directory
      // that is already in the repo rather than creating a temp one.
      const entries = await services.fs!.readdir('packages/runtime/src');
      expect(entries).toContain('index.ts');
      expect(entries).toContain('adapters');
    });

    it('fs.stat and fs.readFile work through the real Deno global', async () => {
      const services = createDenoRuntimeServices();
      const info = await services.fs!.stat('packages/runtime/deno.json');
      expect(info.isFile).toBe(true);
      expect(info.size).toBeGreaterThan(0);
      const bytes = await services.fs!.readFile('packages/runtime/deno.json');
      expect(new TextDecoder().decode(bytes)).toContain('@setu-ts/runtime');
    });

    it('reports the real platform, version, and hostname through the real global', () => {
      const services = createDenoRuntimeServices();
      expect(services.platform()).toBe('deno');
      expect(services.version()).toBe(Deno.version.deno);
      expect(typeof services.hostname()).toBe('string');
    });
  });
});

// ---------------------------------------------------------------------------
// onSignal (B1 / M70h)
// ---------------------------------------------------------------------------

/** A host that keeps its signal listeners as Deno does, and records how the process ends. */
function signalHost(onKill: () => void = () => {}, overrides: Partial<DenoHost> = {}) {
  const listeners: { signal: RuntimeSignal; handler: () => void }[] = [];
  const calls: string[] = [];
  const host = createFakeDenoHost({
    pid: 42,
    version: { deno: '2.9.0' },
    addSignalListener: (signal, handler) => void listeners.push({ signal, handler }),
    removeSignalListener: (signal, handler) => {
      const at = listeners.findIndex((one) => one.signal === signal && one.handler === handler);
      if (at >= 0) listeners.splice(at, 1);
    },
    kill: (pid, signal) => {
      onKill();
      const left = listeners.map((one) => one.signal).join(' ');
      calls.push(`kill ${pid} ${signal}, listeners left: ${left}`);
    },
    exit: (code) => {
      calls.push(`exit ${code}`);
      throw new Error(`exit ${code}`);
    },
    ...overrides,
  });
  return { host, listeners, calls };
}

describe('createDenoRuntimeServices | onSignal', () => {
  it('registers the handler through the host', () => {
    const seen: string[] = [];
    const services = createDenoRuntimeServices(
      createFakeDenoHost({
        addSignalListener: (signal: RuntimeSignal) => {
          seen.push(signal);
        },
      }),
    );

    services.onSignal?.('SIGTERM', () => {});
    services.onSignal?.('SIGINT', () => {});

    expect(seen).toEqual(['SIGTERM', 'SIGINT']);
  });

  it('passes the handler itself through, not a wrapper that drops it', () => {
    let captured: (() => void) | undefined;
    const services = createDenoRuntimeServices(
      createFakeDenoHost({
        addSignalListener: (_signal: RuntimeSignal, handler: () => void) => {
          captured = handler;
        },
      }),
    );

    let ran = false;
    services.onSignal?.('SIGTERM', () => {
      ran = true;
    });
    captured?.();

    expect(ran).toBe(true);
  });

  it('ends the process with SIGHUP when it exits after one, with no listener left', () => {
    const { host, listeners, calls } = signalHost();
    const services = createDenoRuntimeServices(host);
    let ran = 0;
    services.onSignal?.('SIGHUP', () => ran++);
    services.onSignal?.('SIGHUP', () => ran++);
    services.onSignal?.('SIGTERM', () => {});

    for (const { signal, handler } of [...listeners]) if (signal === 'SIGHUP') handler();
    expect(() => services.exit(0)).toThrow('exit 0');

    expect(ran).toBe(2);
    expect(calls).toEqual(['kill 42 SIGHUP, listeners left: SIGTERM', 'exit 0']);
  });

  for (const received of ['SIGTERM', 'SIGINT'] as const) {
    it(`exits plainly after ${received}`, () => {
      const { host, listeners, calls } = signalHost();
      const services = createDenoRuntimeServices(host);
      for (const signal of ['SIGHUP', received] as const) services.onSignal?.(signal, () => {});

      for (const { signal, handler } of [...listeners]) if (signal === received) handler();
      expect(() => services.exit(3)).toThrow('exit 3');

      expect(calls).toEqual(['exit 3']);
    });
  }

  it('still exits when the signal cannot be sent', () => {
    const { host, listeners, calls } = signalHost(() => {
      throw new Error('not permitted');
    });
    const services = createDenoRuntimeServices(host);
    services.onSignal?.('SIGHUP', () => {});

    for (const { handler } of [...listeners]) handler();
    expect(() => services.exit(1)).toThrow('exit 1');

    expect(calls).toEqual(['exit 1']);
  });

  // Deno before 2.9 asks for the run permission even for the process's own id.
  for (const [deno, state, signals] of [
    ['2.8.5', undefined, false],
    ['2.8.5', 'prompt', false],
    ['2.8.5', 'denied', false],
    ['2.8.5', 'granted', true],
    ['2.9.0', 'prompt', true],
    ['2.10.1', 'prompt', true],
    ['3.0.0', undefined, true],
  ] as const) {
    it(`on Deno ${deno} with the run permission ${state}, signals itself: ${signals}`, () => {
      const { host, listeners, calls } = signalHost(() => {}, {
        version: { deno },
        ...(state === undefined ? {} : { permissions: { querySync: () => ({ state }) } }),
      });
      const services = createDenoRuntimeServices(host);
      services.onSignal?.('SIGHUP', () => {});

      for (const { handler } of [...listeners]) handler();
      expect(() => services.exit(0)).toThrow('exit 0');

      expect(calls).toEqual([...(signals ? ['kill 42 SIGHUP, listeners left: '] : []), 'exit 0']);
    });
  }

  it('still exits when the run permission cannot be read', () => {
    const { host, listeners, calls } = signalHost(() => {}, {
      version: { deno: '2.8.5' },
      permissions: {
        querySync: () => {
          throw new Error('no permissions here');
        },
      },
    });
    const services = createDenoRuntimeServices(host);
    services.onSignal?.('SIGHUP', () => {});

    for (const { handler } of [...listeners]) handler();
    expect(() => services.exit(4)).toThrow('exit 4');

    expect(calls).toEqual(['exit 4']);
  });

  it('exits plainly after SIGHUP on a host that cannot send signals', () => {
    const listeners: (() => void)[] = [];
    const services = createDenoRuntimeServices(
      createFakeDenoHost({
        addSignalListener: (_signal, handler) => void listeners.push(handler),
      }),
    );
    services.onSignal?.('SIGHUP', () => {});

    for (const handler of listeners) handler();

    expect(() => services.exit(0)).toThrow('exit called with code 0');
  });

  it('OMITS onSignal on Windows, because Deno.addSignalListener throws there', () => {
    const services = createDenoRuntimeServices(
      createFakeDenoHost({
        build: { os: 'windows' },
        addSignalListener: () => {
          throw new Error('Windows only supports ctrl-c (SIGINT)');
        },
      }),
    );

    // Absent, not a no-op: a caller checking for the key must be able to tell
    // that no shutdown handler will ever run here.
    expect(services.onSignal).toBeUndefined();
    expect('onSignal' in services).toBe(false);
  });
});

/** Records fatal-error reports. */
function recorder(): {
  handler: (error: unknown, origin: string) => void;
  seen: [unknown, string][];
} {
  const seen: [unknown, string][] = [];
  return { seen, handler: (error, origin) => seen.push([error, origin]) };
}

describe('Deno onFatalError (V13-11)', () => {
  it('wires Deno to the global events it is given, and omits it without them', () => {
    const fakeDeno = {
      build: { os: 'linux' },
      addSignalListener: () => {},
      env: { toObject: () => ({}) },
      version: { deno: '2' },
      hostname: () => 'h',
    } as unknown as Parameters<typeof createDenoRuntimeServices>[0];
    const target = new EventTarget();
    const services = createDenoRuntimeServices(fakeDeno, undefined, undefined, target);
    const seen = recorder();
    services.onFatalError!(seen.handler);
    target.dispatchEvent(Object.assign(new Event('error'), { error: 'boom' }));
    expect(seen.seen).toEqual([['boom', 'uncaughtException']]);
    expect(
      createDenoRuntimeServices(fakeDeno, undefined, undefined, null).onFatalError,
    ).toBeUndefined();
  });
});

it('exposes createDnsResolver and forwards options to the injected creator', () => {
  const options = { servers: ['127.0.0.1:5353'], timeoutMs: 100 };
  const resolver = {
    resolveHost: () => Promise.resolve(['10.0.0.1']),
    resolveSrv: () => Promise.resolve([]),
  };
  const seen: unknown[] = [];
  const runtime = createDenoRuntimeServices(
    createFakeDenoHost(),
    undefined,
    undefined,
    null,
    (value) => {
      seen.push(value);
      return resolver;
    },
  );
  expect(typeof runtime.createDnsResolver).toBe('function');
  expect(runtime.createDnsResolver!(options)).toBe(resolver);
  expect(seen).toEqual([options]);
});

it('uses the default Deno creator and validates at creation', async () => {
  const runtime = createDenoRuntimeServices(createFakeDenoHost(), undefined, undefined, null);
  expect(() => runtime.createDnsResolver!({ servers: [], timeoutMs: 0 })).toThrow(RangeError);
  expect(
    await runtime.createDnsResolver!({ servers: ['::1'], timeoutMs: 0 }).resolveHost('ok'),
  ).toEqual([]);
});

it('exposes createGuardedFetch and uses the injected creator', () => {
  const guard: GuardedFetch = () => Promise.resolve(new Response(null, { status: 200 }));
  const seen: unknown[] = [];
  const runtime = createDenoRuntimeServices(
    createFakeDenoHost(),
    undefined,
    undefined,
    null,
    undefined,
    (options?: GuardedFetchOptions) => {
      seen.push(options);
      return guard;
    },
  );
  expect(typeof runtime.createGuardedFetch).toBe('function');
  expect(runtime.createGuardedFetch?.()).toBe(guard);
  expect(runtime.createGuardedFetch?.({ timeoutMs: 5_000 })).toBe(guard);
  expect(seen).toEqual([undefined, { timeoutMs: 5_000 }]);
});

it('builds an independent guarded fetch per call with the default creator', () => {
  const runtime = createDenoRuntimeServices(createFakeDenoHost(), undefined, undefined, null);
  expect(typeof runtime.createGuardedFetch).toBe('function');
  expect(runtime.createGuardedFetch?.()).not.toBe(runtime.createGuardedFetch?.());
});
