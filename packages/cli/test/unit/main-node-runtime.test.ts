import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import process from 'node:process';
import type { IProjectLockFileSystem } from '../../src/utils/project-lock.ts';
import { runMain, nodeProcess, type MainProcess } from '../../src/main.ts';
import { beforeEach, expect, it, vi } from 'vitest';
import { createFakeFs, createRecorder } from '../fixtures/fake-fs.ts';

const services = vi.hoisted(() => ({ createNodeRuntimeServices: vi.fn() }));
vi.mock('@setu-ts/runtime', () => ({
  createNodeRuntimeServices: services.createNodeRuntimeServices,
}));

beforeEach(() => {
  vi.clearAllMocks();
});

it('installs the bounded reader and writer that both executables share', async () => {
  const { readRegularFile, writeRegularFile } =
    await import('../../src/utils/node-regular-file.ts');
  const { nodeRuntime } = await import('../../src/main.ts');
  const runtime = { fs: createFakeFs(), now: () => 5 };
  services.createNodeRuntimeServices.mockReturnValue(runtime);
  expect(nodeRuntime()).toEqual({
    ...runtime,
    fs: expect.objectContaining({ readRegularFile, writeRegularFile }),
  });
  expect(nodeRuntime().fs).toMatchObject({ invokingPid: process.pid });
});

it('removes a held lock when the process ends inside the command, unless it was released', async () => {
  const { nodeRuntime } = await import('../../src/main.ts');
  services.createNodeRuntimeServices.mockReturnValue({ fs: createFakeFs() });
  const { releaseOnExit } = nodeRuntime().fs as IProjectLockFileSystem;
  await mkdir('.tmp', { recursive: true });
  const root = await mkdtemp(resolve('.tmp/exit-release-'));
  const lock = join(root, '.setu-ts/write.lock');
  const exits = process.listeners('exit');
  const added = () => process.listeners('exit').filter((listener) => !exits.includes(listener));
  try {
    await mkdir(lock, { recursive: true });
    const cancel = releaseOnExit!(lock);
    const [release] = added();
    cancel();
    expect(added()).toEqual([]);
    release!(0);
    expect(existsSync(join(root, '.setu-ts'))).toBe(false);
    // Settings beside the lock stay, and a lock already gone is no error.
    await mkdir(join(root, '.setu-ts'));
    await writeFile(join(root, '.setu-ts/check.json'), '{}');
    release!(0);
    expect(existsSync(join(root, '.setu-ts/check.json'))).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('passes a runtime without a filesystem through unchanged', async () => {
  const { nodeRuntime } = await import('../../src/main.ts');
  const runtime = { now: () => 5 };
  services.createNodeRuntimeServices.mockReturnValue(runtime);
  expect(nodeRuntime()).toBe(runtime);
});

it('V13-148 probes process liveness without signalling and counts EPERM as alive', () => {
  const host = nodeProcess(() => {});
  const kill = vi.spyOn(process, 'kill');
  try {
    kill.mockReturnValue(true);
    expect(host.isProcessAlive?.(123)).toBe(true);
    expect(kill).toHaveBeenCalledWith(123, 0);
    kill.mockImplementation(() => {
      throw Object.assign(new Error('denied'), { code: 'EPERM' });
    });
    expect(host.isProcessAlive?.(123)).toBe(true);
    kill.mockImplementation(() => {
      throw Object.assign(new Error('gone'), { code: 'ESRCH' });
    });
    expect(host.isProcessAlive?.(123)).toBe(false);
    kill.mockImplementation(() => {
      throw new Error('unknown');
    });
    expect(host.isProcessAlive?.(123)).toBe(true);
    kill.mockImplementation(() => {
      throw 'unknown';
    });
    expect(host.isProcessAlive?.(123)).toBe(true);
  } finally {
    kill.mockRestore();
    host.dispose?.();
  }
});

it('V13-148 releases the project lock after SIGINT during a generated write', async () => {
  const fs = createFakeFs({ '/work/package.json': '{}' });
  const err = createRecorder();
  const handlers = new Map<string, () => void>();
  const host: MainProcess = {
    args: ['g', 'service', 'billing'],
    cwd: () => '/work',
    isTerminal: () => false,
    prompt: () => Promise.resolve(null),
    log: () => {},
    error: err.sink,
    portAvailable: () => Promise.resolve(true),
  };
  expect(
    await runMain(
      {
        now: () => 0,
        hrtime: () => 0,
        onSignal: (signal, handler) => {
          handlers.set(signal, handler);
        },
        fs: {
          ...fs,
          writeFile: async (path, bytes) => {
            await fs.writeFile(path, bytes);
            if (path.endsWith('/billing.service.ts')) handlers.get('SIGINT')!();
          },
        },
      },
      host,
    ),
  ).toBe(130);
  expect(err.text()).toContain('Interrupted;');
  expect(fs.has('/work/src/services/billing.service.ts')).toBe(false);
  expect(fs.read('/work/package.json')).toBe('{}');
  await expect(fs.stat('/work/.setu-ts/write.lock')).rejects.toMatchObject({ code: 'ENOENT' });
});

it.each([
  ['SIGINT', 130],
  ['SIGTERM', 143],
  ['SIGHUP', 129],
] as const)('V13-147 %s aborts the run, rolls back and exits %i', async (signal, code) => {
  const fs = createFakeFs({ '/work/package.json': '{}' });
  const err = createRecorder();
  const handlers = new Map<string, () => void>();
  const host: MainProcess = {
    args: ['g', 'service', 'billing'],
    cwd: () => '/work',
    isTerminal: () => false,
    prompt: () => Promise.resolve(null),
    log: () => {},
    error: err.sink,
    portAvailable: () => Promise.resolve(true),
  };
  expect(
    await runMain(
      {
        now: () => 0,
        hrtime: () => 0,
        onSignal: (registered, handler) => {
          handlers.set(registered, handler);
        },
        fs: {
          ...fs,
          writeFile: async (path, bytes) => {
            await fs.writeFile(path, bytes);
            if (path.endsWith('/billing.service.ts')) handlers.get(signal)!();
          },
        },
      },
      host,
    ),
  ).toBe(code);
  expect(err.text()).toContain('Interrupted;');
  expect(fs.has('/work/src/services/billing.service.ts')).toBe(false);
  expect(fs.read('/work/package.json')).toBe('{}');
});

it.each([['add', 'cache'], ['g', 'service', 'billing'], ['sync']])(
  'passes the host liveness probe into %j lock refusal',
  async (...args) => {
    for (const alive of [undefined, false]) {
      const path = '/work/.setu-ts/write.lock/owner.json';
      const owner = JSON.stringify({ pid: 123, command: 'add' });
      const fs = createFakeFs({ '/work/package.json': '{}', [path]: owner });
      const err = createRecorder();
      const host: MainProcess = {
        args,
        cwd: () => '/work',
        isTerminal: () => false,
        prompt: () => Promise.resolve(null),
        log: () => {},
        error: err.sink,
        portAvailable: () => Promise.resolve(true),
        ...(alive === undefined ? {} : { isProcessAlive: () => alive }),
      };
      expect(await runMain({ fs, now: () => 0, hrtime: () => 0 }, host)).toBe(1);
      expect(err.text()).toContain(
        alive === false ? 'that is no longer running may have left' : 'is changing this project',
      );
      expect(err.text()).toContain('/work/.setu-ts/write.lock');
      expect(fs.read(path)).toBe(owner);
    }
  },
);

it.each([
  ['20.20.2', true],
  ['22.12.0', true],
  ['22.23.4', false],
  ['23.1.0', true],
  ['24.22.0', true],
  ['24.22.1', false],
  ['26.12.0', true],
  ['26.12.1', false],
  ['27.0.0', false],
  [undefined, false],
])('V13-166 checks host version %s without changing exit status', async (nodeVersion, warns) => {
  const err = createRecorder();
  const host: MainProcess & { nodeVersion?: string } = {
    args: ['--version'],
    cwd: () => '/work',
    isTerminal: () => false,
    prompt: () => Promise.resolve(null),
    log: () => {},
    error: err.sink,
    portAvailable: () => Promise.resolve(true),
    ...(nodeVersion === undefined ? {} : { nodeVersion }),
  };
  expect(await runMain({ fs: createFakeFs(), now: () => 0, hrtime: () => 0 }, host)).toBe(0);
  expect(err.lines).toEqual(
    warns
      ? [
          `setu supports Node ^22.23.4 || ^24.22.1 || >=26.12.1; this is Node ${nodeVersion}. Commands may fail; upgrade Node.`,
        ]
      : [],
  );
});

it.skipIf('Deno' in globalThis || 'bun' in process.versions)(
  'sets nodeVersion only for a Node host',
  () => {
    const node = nodeProcess(() => {});
    try {
      expect(node.nodeVersion).toBe(process.versions.node);
    } finally {
      node.dispose?.();
    }
    Object.defineProperty(process.versions, 'bun', { value: '1.4.5', configurable: true });
    try {
      const bun = nodeProcess(() => {});
      try {
        expect(bun.nodeVersion).toBeUndefined();
      } finally {
        bun.dispose?.();
      }
    } finally {
      Reflect.deleteProperty(process.versions, 'bun');
    }
    Object.defineProperty(globalThis, 'Deno', { value: {}, configurable: true });
    try {
      const deno = nodeProcess(() => {});
      try {
        expect(deno.nodeVersion).toBeUndefined();
      } finally {
        deno.dispose?.();
      }
    } finally {
      Reflect.deleteProperty(globalThis, 'Deno');
    }
  },
);

it.each([
  [true, undefined, true],
  [true, '', true],
  [true, '0', true],
  [true, 'false', true],
  [true, 'FaLsE', true],
  [true, 'true', false],
  [true, 'TRUE', false],
  [true, '1', false],
  [false, '', false],
])('gates both commands with TTY %s and CI %j (prompts %s)', async (tty, ci, prompts) => {
  for (const args of [
    ['new', 'demo'],
    ['add', 'cache'],
  ]) {
    const prompt = vi.fn(() => Promise.resolve(''));
    const host = {
      args,
      cwd: () => '/work',
      isTerminal: () => tty,
      prompt,
      log: () => {},
      error: () => {},
      portAvailable: () => Promise.resolve(true),
      ...(ci === undefined ? {} : { ci }),
    };
    const fs = createFakeFs({ '/work/package.json': '{}' });
    expect(await runMain({ fs, now: () => 0, hrtime: () => 0 }, host)).toBe(0);
    expect(prompt.mock.calls.length > 0).toBe(prompts);
  }
});

it('rejects an invalid typed Workers name at the name question and accepts the retry', async () => {
  const fs = createFakeFs();
  const messages: string[] = [];
  const answers = ['bad.name', 'good-name'];
  const prompt = vi.fn((question: string) => {
    messages.push(question);
    return Promise.resolve(answers.shift() ?? null);
  });
  const host: MainProcess = {
    args: ['new', '--runtime', 'cloudflare-workers', '--template', 'rest', '--style', 'functional'],
    cwd: () => '/work',
    isTerminal: () => true,
    prompt,
    log: () => {},
    error: (line) => messages.push(line),
    portAvailable: () => Promise.resolve(true),
  };
  expect(await runMain({ fs, now: () => 0, hrtime: () => 0 }, host)).toBe(0);
  expect(messages).toEqual([
    'Project name? ',
    expect.stringContaining('Invalid Workers project name: "bad.name"'),
    'Project name? ',
  ]);
  expect(fs.has('/work/good-name/wrangler.toml')).toBe(true);
});

it('does not offer a runtime the given name rules out, and refuses it as a flag', async () => {
  const fs = createFakeFs();
  const out = createRecorder();
  const err = createRecorder();
  const answers = ['cloudflare-workers', 'bun'];
  const host = (...args: readonly string[]): MainProcess => ({
    args: ['new', 'bad.name', ...args],
    cwd: () => '/work',
    isTerminal: () => true,
    prompt: () => Promise.resolve(answers.shift() ?? ''),
    log: out.sink,
    error: err.sink,
    portAvailable: () => Promise.resolve(true),
  });
  const services = { fs, now: () => 0, hrtime: () => 0 };
  expect(await runMain(services, host('--runtime', 'cloudflare-workers'))).toBe(2);
  expect(err.text()).toContain('Invalid Workers project name');
  expect(fs.writes).toEqual([]);
  expect(await runMain(services, host())).toBe(0);
  expect(out.text()).toContain('"cloudflare-workers" is not one of: node, deno, bun.');
  expect(out.text()).toContain('Runtime? bun');
});

it('cancels an unanswered project name without asking later questions', async () => {
  const fs = createFakeFs();
  const err = createRecorder();
  const prompt = vi.fn(() => Promise.resolve(null));
  const host: MainProcess = {
    args: ['new'],
    cwd: () => '/work',
    isTerminal: () => true,
    prompt,
    log: () => {},
    error: err.sink,
    portAvailable: () => Promise.resolve(true),
  };
  expect(await runMain({ fs, now: () => 0, hrtime: () => 0 }, host)).toBe(130);
  expect(prompt.mock.calls).toHaveLength(1);
  expect(err.lines).toEqual(['Cancelled; nothing was written.']);
  expect(fs.writes).toEqual([]);
});

it('takes the CI value from the real Node environment', () => {
  vi.stubEnv('CI', 'TRUE');
  const set = nodeProcess();
  try {
    expect(set.ci).toBe('TRUE');
    vi.stubEnv('CI', undefined);
    const unset = nodeProcess();
    try {
      expect(unset.ci).toBeUndefined();
    } finally {
      unset.dispose?.();
    }
  } finally {
    set.dispose?.();
    vi.unstubAllEnvs();
  }
});
