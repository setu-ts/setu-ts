import { describe, expect, it } from 'vitest';

import { parseArgs } from '../../src/args.ts';
import { runWorkspaceCommand } from '../../src/commands/workspace.ts';
import { runCli } from '../../src/cli.ts';
import { VERSION } from '../../src/version.ts';
import { devEntryVariants } from '../../src/devtool/dev-entry.ts';
import { createFakeFs, createRecorder } from '../fixtures/fake-fs.ts';
import {
  renderWorkspaceManifest,
  WORKSPACE_MANIFEST,
  WORKSPACE_VERSION,
} from '../../src/workspace/manifest.ts';
import { reconcileMembers } from '../../src/workspace/reconcile.ts';

describe('runWorkspaceCommand', () => {
  it('escapes edited-entry refusal paths and reallocates restored entries on the same path', async () => {
    for (const control of ['\n', '\r', '\0', '\t', '\u001b', '\u2028', '\u2029', '\u202e']) {
      const cwd = `/ws${control}FORGED-PATH`;
      const entryPath = `${cwd}/apps/orders/main.dev.ts`;
      const ownedEntry = devEntryVariants(6000)[0]!;
      const fs = createFakeFs({
        [`${cwd}/${WORKSPACE_MANIFEST}`]: renderWorkspaceManifest({
          version: WORKSPACE_VERSION,
          name: 'ws',
          runtime: 'deno',
          basePort: 3000,
          devtoolBasePort: 6000,
          broker: 'memory',
          members: [{ name: 'orders', port: 3000, devtoolPort: 6000 }],
        }),
        [`${cwd}/apps/orders/.setu-member`]: '',
        [entryPath]: `${ownedEntry}\n// developer edit\n`,
      });
      const err = createRecorder();
      const deps = {
        fs,
        cwd,
        now: () => 0,
        log: createRecorder().sink,
        error: err.sink,
        portAvailable: (port: number) => Promise.resolve(port !== 6000),
      };
      expect(await runCli(['workspace', 'ports', '--reallocate'], deps)).toBe(1);
      expect(err.text().split('\n')).toHaveLength(1);
      const escaped = `\\u${control.charCodeAt(0).toString(16).padStart(4, '0')}`;
      expect(err.text()).toBe(
        `/ws${escaped}FORGED-PATH/apps/orders/main.dev.ts: the devtool launcher accepts only the CLI's rendering of this file, so an edited entry cannot be launched; restore it (delete it and run deno run -A --no-lock npm:@setu-ts/cli@${VERSION} devtool enable orders) or move the port literal yourself.`,
      );
      expect(fs.projectWrites).toEqual([]);
      await fs.writeFile(entryPath, new TextEncoder().encode(ownedEntry));
      expect(await runCli(['workspace', 'ports', '--reallocate'], deps)).toBe(0);
      expect(fs.read(entryPath)).toContain('port: 6001, // IPv4 loopback only');
      expect(fs.read(`${cwd}/${WORKSPACE_MANIFEST}`)).toContain('"devtoolPort": 6001');
    }
  });

  it('reallocates every member to a bindable port and refreshes discovery maps', async () => {
    const fs = createFakeFs({
      [`/ws/${WORKSPACE_MANIFEST}`]: renderWorkspaceManifest({
        version: WORKSPACE_VERSION,
        name: 'ws',
        runtime: 'deno',
        basePort: 3000,
        broker: 'memory',
        members: [
          { name: 'orders', port: 3000 },
          { name: 'billing', port: 3001 },
        ],
      }),
      '/ws/apps/orders/.setu-member': '',
      '/ws/apps/billing/.setu-member': '',
    });
    const out = createRecorder();
    const err = createRecorder();

    const code = await runWorkspaceCommand(parseArgs(['ports', '--reallocate']), {
      fs,
      cwd: '/ws',
      log: out.sink,
      error: err.sink,
      portAvailable: (port) => Promise.resolve(port !== 3000 && port !== 3002),
    });

    expect(code).toBe(0);
    expect(fs.read(`/ws/${WORKSPACE_MANIFEST}`)).toContain('"port": 3001');
    expect(fs.read(`/ws/${WORKSPACE_MANIFEST}`)).toContain('"port": 3003');
    expect(fs.read('/ws/apps/orders/src/discovery/services.ts')).toContain('port: 3003');
    expect(out.text()).toContain('Reallocated workspace ports');
    expect(err.text()).toBe('');
  });

  // M138 §3.1: a re-serialized version-1 manifest must come back as version 2
  // with the mapped fields, or the next read falls back to the in-memory broker.
  it('rewrites a version-1 manifest as version 2, keeping its broker and grpc members', async () => {
    const fs = createFakeFs({
      [`/ws/${WORKSPACE_MANIFEST}`]: JSON.stringify({
        version: 1,
        runtime: 'deno',
        basePort: 3000,
        transport: 'grpc',
        members: [{ name: 'orders', port: 3000 }],
      }),
      '/ws/apps/orders/.setu-member': '',
    });
    const code = await runWorkspaceCommand(parseArgs(['ports', '--reallocate']), {
      fs,
      cwd: '/ws',
      log: () => {},
      error: () => {},
      portAvailable: (port) => Promise.resolve(port !== 3000),
    });
    expect(code).toBe(0);
    const written = JSON.parse(fs.read(`/ws/${WORKSPACE_MANIFEST}`)) as Record<string, unknown>;
    expect(written).toMatchObject({
      version: 2,
      broker: 'memory',
      members: [{ name: 'orders', port: 3001, rpc: 'grpc' }],
    });
    expect('transport' in written).toBe(false);
  });

  it('requires the explicit maintenance action and leaves files untouched otherwise', async () => {
    const fs = createFakeFs();
    const err = createRecorder();
    const code = await runWorkspaceCommand(parseArgs(['ports']), {
      fs,
      cwd: '/ws',
      log: createRecorder().sink,
      error: err.sink,
    });
    expect(code).toBe(2);
    expect(err.text()).toContain('workspace ports --reallocate');
    expect(fs.projectWrites).toEqual([]);
  });

  it('rejects --dir without a path before it can target the current workspace', async () => {
    const fs = createFakeFs({
      [`/ws/${WORKSPACE_MANIFEST}`]: renderWorkspaceManifest({
        version: WORKSPACE_VERSION,
        name: 'ws',
        runtime: 'deno',
        basePort: 3000,
        broker: 'memory',
        members: [{ name: 'orders', port: 3000 }],
      }),
      '/ws/apps/orders/.setu-member': '',
    });
    const err = createRecorder();

    const code = await runWorkspaceCommand(parseArgs(['ports', '--reallocate', '--dir']), {
      fs,
      cwd: '/ws',
      log: createRecorder().sink,
      error: err.sink,
    });

    expect(code).toBe(2);
    expect(err.text()).toContain('--dir needs a path');
    expect(fs.projectWrites).toEqual([]);
  });

  it.each([
    [[], undefined],
    [['brokr', 'nats'], 'Unknown workspace operation `brokr`.'],
    [['constructor'], 'Unknown workspace operation `constructor`.'],
  ])('names every operation for %j', async (argv, first) => {
    const fs = createFakeFs();
    const out = createRecorder();
    const err = createRecorder();
    const deps = { fs, cwd: '/ws', log: out.sink, error: err.sink };
    expect(await runWorkspaceCommand(parseArgs(argv), deps)).toBe(2);
    expect(await runWorkspaceCommand(parseArgs(['--help']), deps)).toBe(0);
    expect(err.lines).toEqual([...(first === undefined ? [] : [first]), ...out.lines]);
    expect(out.lines[0]).toBe(
      'Usage: setu workspace ports --reallocate [--dir <path>] [--dry-run]',
    );
    for (const operation of ['broker <name>', 'rpc <member> <style>', 'build', 'deploy'])
      expect(out.text()).toContain(`setu workspace ${operation} [--help]`);
    expect(fs.projectWrites).toEqual([]);
  });

  it('prints help without reading a workspace', async () => {
    const out = createRecorder();
    expect(
      await runWorkspaceCommand(parseArgs(['--help']), {
        fs: createFakeFs(),
        cwd: '/ws',
        log: out.sink,
        error: createRecorder().sink,
      }),
    ).toBe(0);
    expect(out.text()).toContain('workspace ports --reallocate');
  });

  it('reports a missing workspace manifest without writing', async () => {
    const fs = createFakeFs();
    const err = createRecorder();
    expect(
      await runWorkspaceCommand(parseArgs(['ports', '--reallocate']), {
        fs,
        cwd: '/ws',
        log: createRecorder().sink,
        error: err.sink,
      }),
    ).toBe(1);
    expect(err.text()).toContain('not a Setu workspace');
    expect(fs.projectWrites).toEqual([]);
  });

  it('reports exhaustion and leaves all managed files untouched', async () => {
    const fs = createFakeFs({
      [`/ws/${WORKSPACE_MANIFEST}`]: renderWorkspaceManifest({
        version: WORKSPACE_VERSION,
        name: 'ws',
        runtime: 'deno',
        basePort: 65535,
        broker: 'memory',
        members: [{ name: 'orders', port: 65535 }],
      }),
      '/ws/apps/orders/.setu-member': '',
    });
    const err = createRecorder();
    expect(
      await runWorkspaceCommand(parseArgs(['ports', '--reallocate']), {
        fs,
        cwd: '/ws',
        log: createRecorder().sink,
        error: err.sink,
        portAvailable: () => Promise.resolve(false),
      }),
    ).toBe(1);
    expect(err.text()).toContain('No bindable ports remain');
    expect(fs.projectWrites).toEqual([]);
  });

  it('prints the reallocation plan without writing under --dry-run', async () => {
    const fs = createFakeFs({
      [`/ws/${WORKSPACE_MANIFEST}`]: renderWorkspaceManifest({
        version: WORKSPACE_VERSION,
        name: 'ws',
        runtime: 'deno',
        basePort: 3000,
        broker: 'memory',
        members: [{ name: 'orders', port: 3000 }],
      }),
      '/ws/apps/orders/.setu-member': '',
    });
    const out = createRecorder();
    expect(
      await runWorkspaceCommand(parseArgs(['ports', '--reallocate', '--dry-run']), {
        fs,
        cwd: '/ws',
        log: out.sink,
        error: createRecorder().sink,
        portAvailable: () => Promise.resolve(true),
      }),
    ).toBe(0);
    expect(out.text()).toContain('would update');
    expect(fs.projectWrites).toEqual([]);
  });

  // The reallocation plan is classified from the bytes it would write, so a
  // second run over an already-reallocated workspace promises no write (V13-156).
  it('reports an already-reallocated workspace as unchanged on a dry run', async () => {
    const fs = createFakeFs({
      [`/ws/${WORKSPACE_MANIFEST}`]: renderWorkspaceManifest({
        version: WORKSPACE_VERSION,
        name: 'ws',
        runtime: 'deno',
        basePort: 3000,
        broker: 'memory',
        members: [{ name: 'orders', port: 3000 }],
      }),
      '/ws/apps/orders/.setu-member': '',
    });
    expect(
      await runWorkspaceCommand(parseArgs(['ports', '--reallocate']), {
        fs,
        cwd: '/ws',
        log: createRecorder().sink,
        error: createRecorder().sink,
        portAvailable: () => Promise.resolve(true),
      }),
    ).toBe(0);
    const writesAfterFirstRun = fs.projectWrites.length;
    const out = createRecorder();
    expect(
      await runWorkspaceCommand(parseArgs(['ports', '--reallocate', '--dry-run']), {
        fs,
        cwd: '/ws',
        log: out.sink,
        error: createRecorder().sink,
        portAvailable: () => Promise.resolve(true),
      }),
    ).toBe(0);
    expect(out.text()).toContain('unchanged');
    expect(out.text()).not.toContain('would update');
    expect(out.text()).not.toContain('would create');
    expect(fs.projectWrites).toHaveLength(writesAfterFirstRun);
  });

  // Prettier formats what a Node workspace's run writes, so the dry run must
  // classify the FORMATTED bytes: the unformatted render differs from files on
  // disk whose written form is byte-identical (SRC review, dry-run parity).
  it('on a node workspace the reallocation plan classifies the formatted bytes', async () => {
    const node = (): ReturnType<typeof createFakeFs> =>
      createFakeFs({
        [`/ws/${WORKSPACE_MANIFEST}`]: renderWorkspaceManifest({
          version: WORKSPACE_VERSION,
          name: 'ws',
          runtime: 'node',
          basePort: 3000,
          broker: 'memory',
          members: [{ name: 'orders', port: 3000 }],
        }),
        '/ws/apps/orders/.setu-member': '',
      });
    const normalize = (line: string): string =>
      line.replace(/^would /, '').replace(/^(created|updated)/, (verb) => verb.slice(0, -1));
    const args = (dry: boolean): string[] =>
      dry ? ['ports', '--reallocate', '--dry-run'] : ['ports', '--reallocate'];
    // The dry run on a fresh workspace names what the real run changes.
    const dry = node();
    const dryOut = createRecorder();
    expect(
      await runWorkspaceCommand(parseArgs(args(true)), {
        fs: dry,
        cwd: '/ws',
        log: dryOut.sink,
        error: createRecorder().sink,
        portAvailable: () => Promise.resolve(true),
      }),
    ).toBe(0);
    const planned = dryOut
      .text()
      .split('\n')
      .filter((line) => /^(would (create|update)|unchanged) /.test(line))
      .map(normalize)
      .sort();
    expect(planned.length).toBeGreaterThan(0);
    const real = node();
    const realOut = createRecorder();
    expect(
      await runWorkspaceCommand(parseArgs(args(false)), {
        fs: real,
        cwd: '/ws',
        log: realOut.sink,
        error: createRecorder().sink,
        portAvailable: () => Promise.resolve(true),
      }),
    ).toBe(0);
    const done = realOut
      .text()
      .split('\n')
      .filter((line) => /^(created|updated|unchanged) /.test(line))
      .map(normalize)
      .sort();
    expect(done.length).toBeGreaterThan(0);
    expect(planned).toEqual(done);
    // An up-to-date workspace is all `unchanged`: the written (formatted) bytes
    // are what the classifier compares, not the unformatted render.
    const again = createRecorder();
    expect(
      await runWorkspaceCommand(parseArgs(args(true)), {
        fs: real,
        cwd: '/ws',
        log: again.sink,
        error: createRecorder().sink,
        portAvailable: () => Promise.resolve(true),
      }),
    ).toBe(0);
    expect(again.text()).not.toContain('would update');
    expect(again.text()).not.toContain('would create');
    expect(again.text()).toContain('unchanged');
  });

  it('prints unknown deploy warnings once for ports --reallocate', async () => {
    const fs = createFakeFs({
      [`/ws/${WORKSPACE_MANIFEST}`]: JSON.stringify({
        version: WORKSPACE_VERSION,
        name: 'ws',
        runtime: 'deno',
        basePort: 3000,
        broker: 'memory',
        members: [{ name: 'orders', port: 3000, deploy: { replias: 3 } }],
      }),
      '/ws/apps/orders/.setu-member': '',
    });
    const err = createRecorder();
    const code = await runWorkspaceCommand(parseArgs(['ports', '--reallocate', '--dry-run']), {
      fs,
      cwd: '/ws',
      log: () => {},
      error: err.sink,
      portAvailable: () => Promise.resolve(true),
    });
    expect(code).toBe(0);
    const warning = 'warning: member "orders" has unknown deploy key "replias"';
    expect(err.text().split(warning)).toHaveLength(2);
  });

  it('reports a filesystem write failure instead of throwing', async () => {
    const base = createFakeFs({
      [`/ws/${WORKSPACE_MANIFEST}`]: renderWorkspaceManifest({
        version: WORKSPACE_VERSION,
        name: 'ws',
        runtime: 'deno',
        basePort: 3000,
        broker: 'memory',
        members: [{ name: 'orders', port: 3000 }],
      }),
      '/ws/apps/orders/.setu-member': '',
    });
    const fs = { ...base, writeFile: () => Promise.reject(new Error('disk full')) };
    const err = createRecorder();
    expect(
      await runWorkspaceCommand(parseArgs(['ports', '--reallocate']), {
        fs,
        cwd: '/ws',
        log: createRecorder().sink,
        error: err.sink,
        portAvailable: () => Promise.resolve(true),
      }),
    ).toBe(1);
    expect(err.text()).toContain('disk full');
  });

  it('refuses a stale member before reallocating or writing', async () => {
    const fs = createFakeFs({
      [`/ws/${WORKSPACE_MANIFEST}`]: renderWorkspaceManifest({
        version: WORKSPACE_VERSION,
        name: 'ws',
        runtime: 'deno',
        basePort: 3000,
        broker: 'memory',
        members: [{ name: 'orders', port: 3000 }],
      }),
    });
    const err = createRecorder();
    expect(
      await runWorkspaceCommand(parseArgs(['ports', '--reallocate']), {
        fs,
        cwd: '/ws',
        log: () => {},
        error: err.sink,
      }),
    ).toBe(1);
    expect(err.text()).toContain('apps/orders does not exist');
    expect(fs.projectWrites).toEqual([]);
  });

  it('reports an uninspectable member as an access problem, never as deleted', async () => {
    // Advising removal of the manifest entry here would delete a valid member
    // whose directory merely has a permission problem.
    const base = createFakeFs({
      [`/ws/${WORKSPACE_MANIFEST}`]: renderWorkspaceManifest({
        version: WORKSPACE_VERSION,
        name: 'ws',
        runtime: 'deno',
        basePort: 3000,
        broker: 'memory',
        members: [{ name: 'orders', port: 3000 }],
      }),
    });
    const fs = {
      ...base,
      stat: (path: string) =>
        path === '/ws/apps/orders'
          ? Promise.reject(new Error('permission denied'))
          : base.stat(path),
    };
    const err = createRecorder();
    expect(
      await runWorkspaceCommand(parseArgs(['ports', '--reallocate']), {
        fs,
        cwd: '/ws',
        log: () => {},
        error: err.sink,
      }),
    ).toBe(1);
    expect(err.text()).toContain('apps/orders cannot be inspected');
    expect(err.text()).toContain('access permissions');
    expect(err.text()).not.toContain('does not exist');
    expect(err.text()).not.toContain('Remove its entry');
    expect(base.projectWrites).toEqual([]);
  });

  it('returns 130 when interrupted before its write batch', async () => {
    const fs = createFakeFs({
      [`/ws/${WORKSPACE_MANIFEST}`]: renderWorkspaceManifest({
        version: WORKSPACE_VERSION,
        name: 'ws',
        runtime: 'deno',
        basePort: 3000,
        broker: 'memory',
        members: [{ name: 'orders', port: 3000 }],
      }),
      '/ws/apps/orders/.setu-member': '',
    });
    const controller = new AbortController();
    controller.abort();
    const err = createRecorder();
    expect(
      await runWorkspaceCommand(parseArgs(['ports', '--reallocate']), {
        fs,
        cwd: '/ws',
        log: () => {},
        error: err.sink,
        interrupt: controller.signal,
      }),
    ).toBe(130);
    expect(err.text()).toContain('Interrupted;');
  });

  it('distinguishes unreadable and non-directory workspace members', async () => {
    const manifest = {
      version: WORKSPACE_VERSION,
      name: 'ws',
      runtime: 'deno' as const,
      basePort: 3000,
      broker: 'memory' as const,
      members: [{ name: 'orders', port: 3000 }],
    };
    const base = createFakeFs();
    expect(
      await reconcileMembers(
        {
          ...base,
          stat: () => Promise.reject(new Error('permission denied')),
        },
        '/ws',
        manifest,
      ),
    ).toEqual({ ok: false, member: 'orders', reason: 'unreadable' });
    expect(
      await reconcileMembers(
        createFakeFs({ '/ws/apps/orders': 'not a directory' }),
        '/ws',
        manifest,
      ),
    ).toEqual({ ok: false, member: 'orders', reason: 'missing' });
  });
});
