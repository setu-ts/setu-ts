import { generateSecret } from '../../src/templates/secret.ts';
import * as nodeFsSync from 'node:fs';
import * as nodeFs from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { createFakeFs, createRecorder } from '../fixtures/fake-fs.ts';
import { parseArgs } from '../../src/args.ts';
import { runDevtoolCommand } from '../../src/commands/devtool.ts';
import { runWorkspaceCommand } from '../../src/commands/workspace.ts';
import { runNewCommand } from '../../src/commands/new.ts';
import { runAppCommand } from '../../src/commands/app.ts';
import { deriveDevTask, factoryRefusal, standaloneDevtoolPort } from '../../src/devtool/planner.ts';
import { devEntryVariants, renderDevEntry } from '../../src/devtool/dev-entry.ts';
import {
  allocateDevtoolPort,
  devtoolRangeStart,
  readWorkspaceManifest,
  renderWorkspaceManifest,
  type WorkspaceManifest,
} from '../../src/workspace/manifest.ts';
import { workspaceProfile } from '../../src/workspace/runtime-profile.ts';
import { TELEMETRY_PRELOAD_CONTENTS } from '../../src/templates/telemetry-preload.ts';

const plugins = '...(devtool?.plugins ?? [])';
const diagnostics =
  '...(devtool?.diagnostics !== undefined ? { diagnostics: devtool.diagnostics } : {})';
const signature =
  'devtool?: { plugins?: readonly IPlugin[]; diagnostics?: KernelDiagnosticsOptions }';
const config = `import { createApplication } from '@setu-ts/kernel';\nexport function createApp(${signature}) { return createApplication({ plugins: [${plugins}], ${diagnostics} }); }`;
const manifest: WorkspaceManifest = {
  version: 2,
  name: 'ws',
  basePort: 5869,
  devtoolBasePort: 6000,
  runtime: 'deno',
  broker: 'memory',
  members: [{ name: 'orders', port: 5869 }],
};
const seed = {
  '/ws/setu.workspace.json': renderWorkspaceManifest(manifest),
  '/ws/deno.json': JSON.stringify({
    workspace: ['./apps/*'],
    tasks: { dev: workspaceProfile('deno').runAll },
  }),
  '/ws/apps/orders/deno.json': JSON.stringify({ tasks: { start: 'deno run -A main.ts' } }),
  '/ws/apps/orders/setu.config.ts': config,
  '/ws/apps/orders/.setu-member': '',
};

describe('M101f lifecycle refusals and allocation', () => {
  it.each([
    ['NODE_ENV=production deno run --allow-net main.ts', 'deno run --allow-net main.dev.ts'],
    ['deno run --allow-net main.ts', 'deno run --allow-net main.dev.ts'],
    [
      'NODE_ENV=production NODE_ENV=production deno run main.ts',
      'NODE_ENV=production deno run main.dev.ts',
    ],
    ['NODE_ENV=test deno run main.ts', 'NODE_ENV=test deno run main.dev.ts'],
    ['NODE_ENV=production deno run server.ts', undefined],
  ])('derives a development task from %s', (start, expected) => {
    expect(deriveDevTask(start!)).toBe(expected);
  });

  it.each([false, true])(
    're-enables a freshly generated Deno project cleanly (workspace member %s)',
    async (member) => {
      const fs = createFakeFs();
      const error = createRecorder();
      const log = createRecorder();
      const deps = { fs, log: log.sink, error: error.sink, secret: () => 'test-secret' };
      expect(
        await runNewCommand(
          parseArgs([
            'shop',
            '--runtime',
            'deno',
            ...(member ? ['--workspace', '--port', '3000'] : ['--template', 'rest', '--devtool']),
          ]),
          { warnAboutAncestorManifest: () => {}, ...deps, cwd: '/projects' },
        ),
        error.text(),
      ).toBe(0);
      if (member)
        expect(
          await runAppCommand(parseArgs(['app', 'orders', '--template', 'rest', '--devtool']), {
            ...deps,
            dir: '/projects/shop',
          }),
          error.text(),
        ).toBe(0);
      const dir = member ? '/projects/shop/apps/orders' : '/projects/shop';
      const before = fs.read(`${dir}/deno.json`);
      const tasks = (JSON.parse(before) as { tasks: Record<string, string> }).tasks;
      expect(tasks['start']).toMatch(/^NODE_ENV=production /);
      expect(tasks['dev']).not.toContain('NODE_ENV=production');
      const writes = fs.projectWrites.length;
      for (let attempt = 0; attempt < 2; attempt++) {
        expect(
          await runDevtoolCommand(parseArgs(member ? ['enable', 'orders'] : ['enable']), {
            warnAboutAncestorManifest: () => {},
            ...deps,
            cwd: '/projects/shop',
          }),
          error.text(),
        ).toBe(0);
      }
      expect(fs.read(`${dir}/deno.json`)).toBe(before);
      expect(fs.projectWrites).toHaveLength(writes);
      expect(log.text()).toContain('already enabled');
    },
  );
  for (const member of [false, true]) {
    it(`upgrades a captured Deno entry to the Node ${member ? 'member' : 'standalone'} rendering without moving its port`, async () => {
      const fs = createFakeFs();
      const error = createRecorder();
      const deps = { fs, log: () => {}, error: error.sink };
      if (member) {
        expect(
          await runNewCommand(parseArgs(['ws', '--workspace']), {
            warnAboutAncestorManifest: () => {},
            secret: generateSecret,
            ...deps,
            cwd: '/',
          }),
        ).toBe(0);
        expect(
          await runAppCommand(parseArgs(['app', 'a', '--devtool', '--devtool-port', '5123']), {
            ...deps,
            dir: '/ws',
          }),
        ).toBe(0);
      } else {
        expect(
          await runNewCommand(parseArgs(['ws', '--devtool', '--devtool-port', '5123']), {
            warnAboutAncestorManifest: () => {},
            secret: generateSecret,
            ...deps,
            cwd: '/',
          }),
        ).toBe(0);
      }
      const project = member ? '/ws/apps/a' : '/ws';
      const older = devEntryVariants(5123, member)[2]!;
      await fs.writeFile(`${project}/main.dev.ts`, new TextEncoder().encode(older));
      expect(
        await runDevtoolCommand(parseArgs(['enable', ...(member ? ['a'] : [])]), {
          warnAboutAncestorManifest: () => {},
          ...deps,
          cwd: '/ws',
          portAvailable: () => {
            throw new Error('must retain its recorded port');
          },
        }),
        error.text(),
      ).toBe(0);
      const entry = fs.read(`${project}/main.dev.ts`);
      expect(entry).toContain('port: 5123,');
      expect(entry).toContain('npx @setu-ts/cli@');
      expect(entry).toContain("delete process.env['SETU_DEVTOOL_SESSION_KEY'];");
    });
  }
  it('retains a standalone entry port without probing again when availability changes', async () => {
    for (const port of [4919, 4920, 6200]) {
      for (const entry of devEntryVariants(port, false)) {
        const fs = createFakeFs();
        expect(
          await runNewCommand(
            parseArgs(['shop', '--runtime', 'deno', '--devtool', '--devtool-port', String(port)]),
            {
              warnAboutAncestorManifest: () => {},
              secret: generateSecret,
              fs,
              cwd: '/ws',
              log: () => {},
              error: () => {},
            },
          ),
        ).toBe(0);
        await fs.writeFile('/ws/shop/main.dev.ts', new TextEncoder().encode(entry));
        const before = fs.projectWrites.length;
        const log = createRecorder();
        expect(
          await runDevtoolCommand(parseArgs(['enable']), {
            warnAboutAncestorManifest: () => {},
            fs,
            cwd: '/ws/shop',
            log: log.sink,
            error: () => {},
            portAvailable: () => {
              throw new Error('an enabled project must not probe for a new port');
            },
          }),
        ).toBe(0);
        const current = renderDevEntry({ devtoolPort: port }, 'deno');
        // Either way the recorded port is kept and the file ends up current: an
        // unchanged current entry is left alone, a 0.8.0 entry is upgraded in place.
        expect(fs.read('/ws/shop/main.dev.ts')).toBe(current);
        if (entry === current) {
          expect(log.text()).toContain('already enabled');
          expect(fs.projectWrites.length).toBe(before);
        } else {
          expect(log.text()).toContain('updated /ws/shop/main.dev.ts');
        }
      }
    }
  });

  it('upgrades a 0.8.0 member entry when the devtool is re-enabled', async () => {
    const fs = createFakeFs();
    const deps = { fs, log: () => {}, error: () => {} };
    expect(
      await runNewCommand(parseArgs(['ws', '--workspace', '--runtime', 'deno', '--port', '3000']), {
        warnAboutAncestorManifest: () => {},
        secret: generateSecret,
        ...deps,
        cwd: '/',
      }),
    ).toBe(0);
    expect(
      await runAppCommand(parseArgs(['app', 'orders', '--devtool', '--devtool-port', '5123']), {
        ...deps,
        dir: '/ws',
      }),
    ).toBe(0);
    const legacy = await nodeFs.readFile(
      new URL('../fixtures/dev-entry-0.8.0-member.txt', import.meta.url),
      'utf8',
    );
    await fs.writeFile('/ws/apps/orders/main.dev.ts', new TextEncoder().encode(legacy));
    const log = createRecorder();
    expect(
      await runDevtoolCommand(parseArgs(['enable', 'orders']), {
        warnAboutAncestorManifest: () => {},
        fs,
        cwd: '/ws',
        log: log.sink,
        error: () => {},
      }),
    ).toBe(0);
    expect(fs.read('/ws/apps/orders/main.dev.ts')).toBe(
      renderDevEntry(
        {
          devtoolPort: 5123,
          port: { symbol: 'SERVICE_PORT', from: './src/discovery/services.ts' },
        },
        'deno',
      ),
    );
    expect(log.text()).toContain('updated /ws/apps/orders/main.dev.ts');
  });

  it('says a re-enabled workspace member needs nothing, instead of reporting it enabled', async () => {
    const fs = createFakeFs();
    const deps = { fs, log: () => {}, error: () => {} };
    expect(
      await runNewCommand(parseArgs(['ws', '--workspace', '--runtime', 'deno', '--port', '3000']), {
        warnAboutAncestorManifest: () => {},
        secret: generateSecret,
        ...deps,
        cwd: '/',
      }),
    ).toBe(0);
    expect(
      await runAppCommand(parseArgs(['app', 'orders', '--devtool']), { ...deps, dir: '/ws' }),
    ).toBe(0);
    const before = fs.projectWrites.length;
    const log = createRecorder();
    expect(
      await runDevtoolCommand(parseArgs(['enable', 'orders']), {
        warnAboutAncestorManifest: () => {},
        fs,
        cwd: '/ws',
        log: log.sink,
        error: () => {},
      }),
    ).toBe(0);
    expect(log.text()).toBe('The devtool is already enabled for orders; nothing to change.');
    expect(fs.projectWrites.length).toBe(before);
  });
  it('prints unknown deploy key warnings once when enabling a workspace member', async () => {
    const fs = createFakeFs();
    const deps = { fs, log: () => {}, error: () => {} };
    expect(
      await runNewCommand(parseArgs(['ws', '--workspace', '--runtime', 'deno', '--port', '3000']), {
        warnAboutAncestorManifest: () => {},
        secret: generateSecret,
        ...deps,
        cwd: '/',
      }),
    ).toBe(0);
    expect(
      await runAppCommand(parseArgs(['app', 'orders', '--devtool']), { ...deps, dir: '/ws' }),
    ).toBe(0);
    const manifest = JSON.parse(fs.read('/ws/setu.workspace.json')) as {
      members: Array<{ name: string; deploy?: Record<string, unknown> }>;
    };
    manifest.members.find((member) => member.name === 'orders')!.deploy = { replias: 2 };
    await fs.writeFile(
      '/ws/setu.workspace.json',
      new TextEncoder().encode(JSON.stringify(manifest)),
    );
    const errors = createRecorder();
    expect(
      await runDevtoolCommand(parseArgs(['enable', 'orders']), {
        warnAboutAncestorManifest: () => {},
        fs,
        cwd: '/ws',
        log: () => {},
        error: errors.sink,
      }),
    ).toBe(0);
    expect(errors.text().split('warning:').length - 1).toBe(1);
    expect(errors.text()).toContain(
      'warning: member "orders" has unknown deploy key "replias"; it is ignored and kept in setu.workspace.json until you fix or remove it',
    );
  });

  it('requires the signature and both usage fragments and prints their locations', () => {
    const legacy = factoryRefusal('export function createApp(): IApplication {');
    expect(legacy).toContain('): IKernelApplication {');
    expect(legacy).toContain("from '@setu-ts/kernel'");
    expect(legacy).toContain(signature);
    expect(legacy).toContain(plugins);
    expect(legacy).toContain(diagnostics);
    expect(factoryRefusal(signature)).toContain('Missing usage fragments');
    expect(factoryRefusal(signature + plugins)).toContain(
      `Missing usage fragments: ${diagnostics}`,
    );
    expect(factoryRefusal(config)).toBeUndefined();
    expect(factoryRefusal('handwritten factory')).toBeUndefined();
  });

  it('allocates from the connector range, skips configured app ports and exhausts at MAX_PORT', () => {
    expect(allocateDevtoolPort(manifest)).toBe(6000);
    expect(allocateDevtoolPort({ ...manifest, members: [{ name: 'a', port: 6000 }] })).toBe(6001);
    expect(
      allocateDevtoolPort({ ...manifest, members: [{ name: 'a', port: 1, devtoolPort: 6005 }] }),
    ).toBe(6006);
    expect(
      devtoolRangeStart({
        ...manifest,
        devtoolBasePort: undefined,
      } as unknown as WorkspaceManifest),
    ).toBe(6869);
    expect(
      devtoolRangeStart({
        ...manifest,
        basePort: 65530,
        devtoolBasePort: undefined,
      } as unknown as WorkspaceManifest),
    ).toBe(65535);
    expect(
      allocateDevtoolPort({
        ...manifest,
        devtoolBasePort: 65535,
        members: [{ name: 'a', port: 65535 }],
      }),
    ).toBeUndefined();
  });

  it('validates the recorded connector range shape and range', async () => {
    for (const value of ['6000', null, 0, 65536, 1.2]) {
      const fs = createFakeFs({
        '/ws/setu.workspace.json': JSON.stringify({ ...manifest, devtoolBasePort: value }),
      });
      expect((await readWorkspaceManifest(fs, '/ws')).ok).toBe(false);
    }
    const fs = createFakeFs(seed);
    const read = await readWorkspaceManifest(fs, '/ws');
    expect(read.ok && read.manifest.devtoolBasePort).toBe(6000);
  });

  it('refuses every mismatched framework pin in normal and dry-run modes with zero writes', async () => {
    for (const dry of [[], ['--dry-run']]) {
      const fs = createFakeFs({
        ...seed,
        '/ws/apps/orders/deno.json': JSON.stringify({
          tasks: { start: 'deno run -A main.ts' },
          imports: Object.fromEntries(
            ['common', 'kernel', 'runtime'].map((name) => [
              `@setu-ts/${name}`,
              `npm:@setu-ts/${name}@^0.7.0`,
            ]),
          ),
        }),
      });
      const error = createRecorder();
      expect(
        await runDevtoolCommand(parseArgs(['enable', 'orders', ...dry]), {
          warnAboutAncestorManifest: () => {},
          fs,
          cwd: '/ws',
          log: () => {},
          error: error.sink,
        }),
      ).toBe(1);
      for (const name of ['common', 'kernel', 'runtime']) {
        expect(error.text()).toContain(`@setu-ts/${name}`);
      }
      expect(error.text()).toContain('upgrade the project first');
      expect(fs.projectWrites).toEqual([]);
    }
  });

  it('names Bun and Workers before looking for a supported project', async () => {
    for (const [runtime, files] of [
      ['bun', { '/ws/package.json': '{"scripts":{"start":"bun main.ts"}}' }],
      [
        'cloudflare-workers',
        {
          '/ws/wrangler.jsonc': '{}',
          '/ws/deno.json': '{"tasks":{"start":"deno serve main.ts"}}',
        },
      ],
    ] as const) {
      const fs = createFakeFs(files);
      const error = createRecorder();
      expect(
        await runDevtoolCommand(parseArgs(['enable']), {
          warnAboutAncestorManifest: () => {},
          fs,
          cwd: '/ws',
          log: () => {},
          error: error.sink,
        }),
      ).toBe(1);
      expect(error.text()).toContain(`a ${runtime} project`);
      expect(fs.projectWrites).toEqual([]);
    }
  });

  it('probes the standalone default and records it in the entry and README', async () => {
    const fs = createFakeFs();
    expect(
      await runNewCommand(parseArgs(['shop', '--runtime', 'deno', '--devtool']), {
        warnAboutAncestorManifest: () => {},
        secret: generateSecret,
        fs,
        cwd: '/ws',
        log: () => {},
        error: () => {},
        portAvailable: (port) => Promise.resolve(port === 4921),
      }),
    ).toBe(0);
    expect(fs.read('/ws/shop/main.dev.ts')).toContain('port: 4921,');
    expect(fs.read('/ws/shop/README.md')).toContain('127.0.0.1:4921');
    const probed: number[] = [];
    expect(
      await standaloneDevtoolPort((port) => {
        probed.push(port);
        return Promise.resolve(false);
      }),
    ).toBeUndefined();
    expect(probed.at(-1)).toBe(5019);
  });

  it('enables in the connector range and regenerates production exclusions', async () => {
    const fs = createFakeFs(seed);
    expect(
      await runDevtoolCommand(parseArgs(['enable', 'orders']), {
        warnAboutAncestorManifest: () => {},
        fs,
        cwd: '/ws',
        log: () => {},
        error: () => {},
      }),
    ).toBe(0);
    expect(fs.read('/ws/apps/orders/main.dev.ts')).toContain('port: 6000,');
    expect(fs.read('/ws/.dockerignore')).toContain('apps/*/main.dev.ts');
    expect(fs.read('/ws/docker/Dockerfile')).toContain(
      'deno install --cached-only --entrypoint main.ts --frozen',
    );
  });

  it('reallocates the current and the 0.8.0 CLI entry and reports updated', async () => {
    for (const entry of devEntryVariants(4919)) {
      const fs = createFakeFs({
        ...seed,
        '/ws/setu.workspace.json': renderWorkspaceManifest({
          ...manifest,
          members: [{ name: 'orders', port: 5869, devtoolPort: 4919 }],
        }),
        '/ws/apps/orders/main.dev.ts': entry,
      });
      const log = createRecorder();
      expect(
        await runWorkspaceCommand(parseArgs(['ports', '--reallocate']), {
          fs,
          cwd: '/ws',
          log: log.sink,
          error: () => {},
        }),
      ).toBe(0);
      expect(fs.read('/ws/apps/orders/main.dev.ts')).toContain('port: 6000,');
      expect(log.text()).toContain('updated /ws/apps/orders/main.dev.ts');
    }
  });

  it('upgrades an entry the 0.8.0 CLI rendered instead of calling it edited', async () => {
    // The devtool first shipped in 0.8.0, so its rendering — which predates the
    // composition probe — is what every existing member carries. The fixtures
    // are that release's renderer output, captured byte for byte.
    const fixture = (name: string) =>
      nodeFsSync.readFileSync(
        new URL(`../fixtures/dev-entry-0.8.0-${name}.txt`, import.meta.url),
        'utf8',
      );
    expect(devEntryVariants(5123)).toContain(fixture('member'));
    expect(devEntryVariants(4919, false)).toContain(fixture('standalone'));

    const fs = createFakeFs({
      ...seed,
      '/ws/setu.workspace.json': renderWorkspaceManifest({
        ...manifest,
        members: [{ name: 'orders', port: 5869, devtoolPort: 5123 }],
      }),
      '/ws/apps/orders/main.dev.ts': fixture('member'),
    });
    const log = createRecorder();
    expect(
      await runWorkspaceCommand(parseArgs(['ports', '--reallocate']), {
        fs,
        cwd: '/ws',
        log: log.sink,
        error: () => {},
      }),
    ).toBe(0);
    expect(fs.read('/ws/apps/orders/main.dev.ts')).toBe(
      renderDevEntry(
        {
          devtoolPort: 6000,
          port: { symbol: 'SERVICE_PORT', from: './src/discovery/services.ts' },
        },
        'deno',
      ),
    );
    expect(log.text()).toContain('updated /ws/apps/orders/main.dev.ts');
  });

  it('keeps application ports in their own sequence across devtool members', async () => {
    // F1: `generate app` after a devtool member used to land at basePort + 1001,
    // inside the connector range, because allocatePort walked devtool ports.
    const fs = createFakeFs();
    const deps = { fs, log: () => {}, error: () => {} };
    expect(
      await runNewCommand(parseArgs(['ws', '--workspace', '--runtime', 'deno', '--port', '3000']), {
        warnAboutAncestorManifest: () => {},
        secret: generateSecret,
        ...deps,
        cwd: '/',
      }),
    ).toBe(0);
    for (const argv of [
      ['app', 'alpha', '--devtool'],
      ['app', 'beta'],
      ['app', 'gamma', '--devtool'],
    ]) {
      expect(await runAppCommand(parseArgs(argv), { ...deps, dir: '/ws' })).toBe(0);
    }
    const members = (
      JSON.parse(fs.read('/ws/setu.workspace.json')) as WorkspaceManifest
    ).members.map((member) => [member.name, member.port, member.devtoolPort]);
    expect(members).toEqual([
      ['alpha', 3000, 4000],
      ['beta', 3001, undefined],
      ['gamma', 3002, 4001],
    ]);
  });

  it('refuses edited and missing entries before any write', async () => {
    for (const source of ['edited', undefined]) {
      const fs = createFakeFs({
        ...seed,
        '/ws/setu.workspace.json': renderWorkspaceManifest({
          ...manifest,
          members: [{ name: 'orders', port: 5869, devtoolPort: 4919 }],
        }),
        ...(source === undefined ? {} : { '/ws/apps/orders/main.dev.ts': source }),
      });
      const error = createRecorder();
      expect(
        await runWorkspaceCommand(parseArgs(['ports', '--reallocate']), {
          fs,
          cwd: '/ws',
          log: () => {},
          error: error.sink,
        }),
      ).toBe(1);
      expect(error.text()).toContain(
        source === undefined ? 'this entry is missing' : 'launcher accepts only',
      );
      expect(error.text().split('\n')).toHaveLength(1);
      expect(fs.projectWrites).toEqual([]);
    }
  });

  it('widens the container filter and creates the preload for a Node member', async () => {
    const fs = createFakeFs({
      '/ws/setu.workspace.json': renderWorkspaceManifest({
        version: 2,
        name: 'ws',
        runtime: 'node',
        broker: 'memory',
        basePort: 3000,
        members: [{ name: 'orders', port: 3000 }],
      }),
      '/ws/package.json': '{}',
      '/ws/apps/orders/package.json': JSON.stringify({
        scripts: { start: 'node dist/main.js' },
        devDependencies: { tsx: '^4.20.0' },
      }),
      '/ws/apps/orders/setu.config.ts': config,
      '/ws/apps/orders/.setu-member': '',
    });
    const log = createRecorder();
    const error = createRecorder();
    expect(
      await runDevtoolCommand(parseArgs(['enable', 'orders']), {
        warnAboutAncestorManifest: () => {},
        fs,
        cwd: '/ws',
        log: log.sink,
        error: error.sink,
      }),
      error.text(),
    ).toBe(0);
    expect(fs.read('/ws/apps/orders/instrumentation.mjs')).toBe(TELEMETRY_PRELOAD_CONTENTS);
    expect(fs.read('/ws/docker/Dockerfile')).toContain(
      'COPY --from=build /srv/apps/${MEMBER}/instrumentation.mjs ./',
    );
    expect(log.text()).toContain(
      'Wrote apps/orders/instrumentation.mjs: the Dockerfile starts Node with it.',
    );
  });

  it('leaves an existing preload byte for byte and prints no line', async () => {
    const fs = createFakeFs({
      '/ws/setu.workspace.json': renderWorkspaceManifest({
        version: 2,
        name: 'ws',
        runtime: 'node',
        broker: 'memory',
        basePort: 3000,
        members: [{ name: 'orders', port: 3000 }],
      }),
      '/ws/package.json': '{}',
      '/ws/apps/orders/package.json': JSON.stringify({
        scripts: { start: 'node dist/main.js' },
        devDependencies: { tsx: '^4.20.0' },
      }),
      '/ws/apps/orders/setu.config.ts': config,
      '/ws/apps/orders/.setu-member': '',
      '/ws/apps/orders/instrumentation.mjs': '// mine\n',
    });
    const log = createRecorder();
    const error = createRecorder();
    expect(
      await runDevtoolCommand(parseArgs(['enable', 'orders']), {
        warnAboutAncestorManifest: () => {},
        fs,
        cwd: '/ws',
        log: log.sink,
        error: error.sink,
      }),
      error.text(),
    ).toBe(0);
    expect(fs.read('/ws/apps/orders/instrumentation.mjs')).toBe('// mine\n');
    expect(fs.projectWrites).not.toContain('/ws/apps/orders/instrumentation.mjs');
    expect(log.text()).not.toContain('the Dockerfile starts Node with it');
  });
});
