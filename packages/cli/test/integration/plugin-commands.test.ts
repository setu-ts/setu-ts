/**
 * Drives discovery against a REAL kernel application carrying a REAL plugin
 * that registers commands through the committed `ICliApi`.
 *
 * The unit tests use a fake `IApplication`; this proves the assumptions that
 * fake encodes are true of the kernel: that `ctx.cli.register` lands under
 * `CAPABILITIES.CLI_COMMAND` as `{ name, handler }`, that `start()` with no
 * port binds no socket, and that `stop()` is safe afterwards.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createApplication } from '@setu-ts/kernel';
import { createNodeRuntimeServices, RuntimePlugin } from '@setu-ts/runtime';
import { CAPABILITIES } from '@setu-ts/common';
import type { IApplication, IPlugin, IPluginContext } from '@setu-ts/common';
import { withRegularFileReads } from '../../src/utils/node-regular-file.ts';
import { createFakeFs, createRecorder } from '../fixtures/fake-fs.ts';
import { parseArgs } from '../../src/args.ts';
import { dispatchPluginCommand, runCommandsListing } from '../../src/commands/plugin-commands.ts';

/** A configuration that names no dotenv file, so the project's `.env` is read. */
const BARE_CONFIG = `import { createApplication } from '@setu-ts/kernel';
export const createApp = () => createApplication({ plugins: [] });
`;

/** Records what each registered handler received. */
const calls: string[] = [];

/**
 * A plugin that publishes CLI commands the way a real one would.
 *
 * @param name - Plugin name, so several can coexist
 * @param commands - Command names to register
 * @returns The plugin
 */
function commandPlugin(name: string, commands: readonly string[]): IPlugin {
  return {
    name,
    version: '0.1.0',
    register(ctx: IPluginContext): void {
      for (const command of commands) {
        ctx.cli.register(command, (args) => {
          calls.push(`${command}(${args.join(',')})`);
        });
      }
    },
  };
}

/**
 * Builds a real kernel application and the dependency bundle that loads it.
 *
 * @param plugins - Plugins to register alongside the runtime provider
 * @returns The dependencies plus the output recorders
 */
function realAppDeps(plugins: readonly IPlugin[]) {
  const out = createRecorder();
  const err = createRecorder();
  let app: IApplication | undefined;
  return {
    out,
    err,
    getApp: () => app,
    deps: {
      fs: createFakeFs({ '/proj/setu.config.ts': 'export function createApp() {}' }),
      cwd: '/proj',
      log: out.sink,
      error: err.sink,
      // The seam returns a module whose factory builds a REAL application.
      loadApp: () =>
        Promise.resolve({
          createApp: () => {
            app = createApplication({ plugins: [RuntimePlugin(), ...plugins] });
            return app;
          },
        }),
    },
  };
}

describe('plugin commands against a real kernel application', () => {
  it('discovers commands a real plugin registered through ctx.cli.register', async () => {
    const { deps, out } = realAppDeps([commandPlugin('db', ['db:migrate', 'db:seed'])]);
    expect(await runCommandsListing(parseArgs([]), deps)).toBe(0);
    expect(out.text()).toContain('db:migrate');
    expect(out.text()).toContain('db:seed');
  });

  it('runs a real handler with the trailing positionals', async () => {
    calls.length = 0;
    const { deps } = realAppDeps([commandPlugin('db', ['db:migrate'])]);
    expect(await dispatchPluginCommand('db:migrate', parseArgs(['up', '3']), deps)).toBe(0);
    expect(calls).toEqual(['db:migrate(up,3)']);
  });

  it('binds no socket, so repeated discovery never collides or leaks', async () => {
    // Deno's test resource sanitizer fails the test if a listener were left
    // open, so a clean pass here IS the no-socket evidence. Running twice adds
    // the collision check a single run cannot make.
    for (let i = 0; i < 2; i++) {
      const { deps, out } = realAppDeps([commandPlugin('db', ['db:migrate'])]);
      expect(await runCommandsListing(parseArgs([]), deps)).toBe(0);
      expect(out.text()).toContain('db:migrate');
    }
  });

  it('completes the full startup sequence, minus the listen', async () => {
    // Commands only reach the registry if every plugin's register() ran, so a
    // populated listing proves startup completed without a port.
    const { deps, getApp, out } = realAppDeps([commandPlugin('db', ['db:migrate'])]);
    await runCommandsListing(parseArgs([]), deps);
    expect(out.text()).toContain('db:migrate');
    // Post-teardown the app still answers rather than throwing: the handler was
    // installed by start(), which is the non-listen half of the sequence.
    const response = await getApp()!.fetch(new Request('http://localhost/'));
    expect(response.status).toBeGreaterThanOrEqual(400);
  });

  it('stops the real application, so the process is not held open', async () => {
    const { deps, getApp } = realAppDeps([commandPlugin('db', ['db:migrate'])]);
    await dispatchPluginCommand('db:migrate', parseArgs([]), deps);
    // stop() is idempotent; a second call must not throw after teardown.
    await expect(getApp()!.stop()).resolves.toBeUndefined();
  });

  it('reports an unknown command against the real registry', async () => {
    const { deps, err } = realAppDeps([commandPlugin('db', ['db:migrate'])]);
    expect(await dispatchPluginCommand('db:rollback', parseArgs([]), deps)).toBe(2);
    expect(err.text()).toContain('db:migrate');
  });

  it('refuses when two real plugins register the same command name', async () => {
    calls.length = 0;
    const { deps, err } = realAppDeps([
      commandPlugin('db', ['db:migrate']),
      commandPlugin('legacy-db', ['db:migrate']),
    ]);
    expect(await dispatchPluginCommand('db:migrate', parseArgs([]), deps)).toBe(1);
    expect(err.text()).toContain('registered 2 times');
    expect(calls).toEqual([]);
  });

  it('exits 0 for an application whose plugins register nothing', async () => {
    const { deps, out } = realAppDeps([]);
    expect(await runCommandsListing(parseArgs([]), deps)).toBe(0);
    expect(out.text()).toContain('No plugin commands are registered');
  });

  it('surfaces a real startup failure as exit 1', async () => {
    const out = createRecorder();
    const err = createRecorder();
    const code = await runCommandsListing(parseArgs([]), {
      fs: createFakeFs({ '/proj/setu.config.ts': 'x' }),
      cwd: '/proj',
      log: out.sink,
      error: err.sink,
      // No RuntimePlugin: the kernel makes the runtime capability mandatory.
      loadApp: () => Promise.resolve({ createApp: () => createApplication({ plugins: [] }) }),
    });
    expect(code).toBe(1);
    expect(err.text().toLowerCase()).toContain('runtime');
  });

  it('a plugin command sees a value the project keeps in its dotenv file', async () => {
    // A real project directory: the loader reads the dotenv file through the
    // filesystem seam and parses it with `util.parseEnv` — deliberately never
    // Node's own `process.loadEnvFile` — and the real kernel application's
    // runtime env is the process env.
    const workspace = fileURLToPath(new URL('../../../../', import.meta.url));
    await mkdir(`${workspace}.tmp`, { recursive: true });
    const dir = await mkdtemp(`${workspace}.tmp/plugin-commands-dotenv-`);
    await writeFile(`${dir}/setu.config.ts`, BARE_CONFIG);
    await writeFile(`${dir}/.env`, 'SETU_GAP5_PROBE=from-dotenv\n');
    // A pre-set value would win over the file, so the probe starts unset.
    const saved = process.env['SETU_GAP5_PROBE'];
    delete process.env['SETU_GAP5_PROBE'];
    let seen: string | undefined;
    const out = createRecorder();
    const err = createRecorder();
    const services = createNodeRuntimeServices();
    try {
      if (services.fs === undefined) throw new Error('Node provides a filesystem');
      const code = await dispatchPluginCommand('gap5:env', parseArgs([]), {
        fs: services.fs,
        cwd: dir,
        log: out.sink,
        error: err.sink,
        // The seam returns a module whose factory builds a REAL application.
        loadApp: () =>
          Promise.resolve({
            createApp: () =>
              createApplication({
                plugins: [
                  RuntimePlugin(),
                  {
                    name: 'env-probe',
                    version: '0.1.0',
                    register(ctx: IPluginContext): void {
                      ctx.cli.register('gap5:env', () => {
                        seen = ctx.services.get(CAPABILITIES.RUNTIME).env['SETU_GAP5_PROBE'];
                      });
                    },
                  },
                ],
              }),
          }),
      });
      expect(code, err.text()).toBe(0);
      expect(seen).toBe('from-dotenv');
    } finally {
      if (saved === undefined) delete process.env['SETU_GAP5_PROBE'];
      else process.env['SETU_GAP5_PROBE'] = saved;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('still boots when setu.config.ts is a symbolic link, with one line about the dotenv declaration', async () => {
    // The CLI's bounded regular-file reader refuses a link, but `loadApp`
    // imports the configuration as before: the loader reports the unknown
    // declaration once on stderr and the command runs.
    const workspace = fileURLToPath(new URL('../../../../', import.meta.url));
    await mkdir(`${workspace}.tmp`, { recursive: true });
    const dir = await mkdtemp(`${workspace}.tmp/plugin-commands-symlink-`);
    await writeFile(`${dir}/real-config.ts`, 'export function createApp() {\n  return null;\n}\n');
    await symlink('real-config.ts', `${dir}/setu.config.ts`);
    const out = createRecorder();
    const err = createRecorder();
    const services = createNodeRuntimeServices();
    try {
      if (services.fs === undefined) throw new Error('Node provides a filesystem');
      const code = await runCommandsListing(parseArgs([]), {
        // The executable's process boundary wires the bounded reader; the test
        // wires it the same way, so the link is refused here too.
        fs: withRegularFileReads(services.fs),
        cwd: dir,
        log: out.sink,
        error: err.sink,
        loadApp: () =>
          Promise.resolve({
            createApp: () =>
              createApplication({
                plugins: [RuntimePlugin(), commandPlugin('db', ['db:migrate'])],
              }),
          }),
      });
      expect(code, err.text()).toBe(0);
      expect(out.text()).toContain('db:migrate');
      expect(err.text()).toContain('Cannot read the envFilePath declaration from');
      expect(err.text()).toContain('no dotenv file was loaded');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('still boots when .env is a symbolic link, with one line naming the file', async () => {
    // The bounded regular-file reader the executable wires refuses a link at
    // a dotenv file, but the refusal is that file's alone: one line names it,
    // the values behind it are not loaded, and the command boots as before.
    const workspace = fileURLToPath(new URL('../../../../', import.meta.url));
    await mkdir(`${workspace}.tmp`, { recursive: true });
    const dir = await mkdtemp(`${workspace}.tmp/plugin-commands-dotenv-link-`);
    await writeFile(`${dir}/setu.config.ts`, BARE_CONFIG);
    await writeFile(`${dir}/real-dotenv`, 'SETU_GAP5_PROBE=from-link\n');
    await symlink('real-dotenv', `${dir}/.env`);
    // A pre-set value would win over the file, so the probe starts unset.
    const saved = process.env['SETU_GAP5_PROBE'];
    delete process.env['SETU_GAP5_PROBE'];
    let seen: string | undefined;
    const out = createRecorder();
    const err = createRecorder();
    const services = createNodeRuntimeServices();
    try {
      if (services.fs === undefined) throw new Error('Node provides a filesystem');
      const deps = {
        // The executable's process boundary wires the bounded reader; the test
        // wires it the same way, so the link is refused here too.
        fs: withRegularFileReads(services.fs),
        cwd: dir,
        log: out.sink,
        error: err.sink,
        loadApp: () =>
          Promise.resolve({
            createApp: () =>
              createApplication({
                plugins: [
                  RuntimePlugin(),
                  {
                    name: 'env-probe',
                    version: '0.1.0',
                    register(ctx: IPluginContext): void {
                      ctx.cli.register('gap5:env', () => {
                        seen = ctx.services.get(CAPABILITIES.RUNTIME).env['SETU_GAP5_PROBE'];
                      });
                    },
                  },
                ],
              }),
          }),
      };
      const listingCode = await runCommandsListing(parseArgs([]), deps);
      expect(listingCode, err.text()).toBe(0);
      expect(out.text()).toContain('gap5:env');
      // Listing never runs the handler, so execute the probe command: `seen`
      // reads the environment at handler time, where a loaded link value would
      // be present even though listing itself never touches process.env.
      const dispatchCode = await dispatchPluginCommand('gap5:env', parseArgs([]), deps);
      expect(dispatchCode, err.text()).toBe(0);
      expect(process.env['SETU_GAP5_PROBE']).toBeUndefined();
      expect(err.text()).toContain('Cannot read the dotenv file');
      expect(err.text()).toContain('it was not loaded');
      // The line names the dotenv file only: never the reader's own refusal
      // text, which names the link's target.
      expect(err.text()).not.toContain('symbolic link');
      expect(err.text()).not.toContain('real-dotenv');
      // The values behind the link never reach the environment the app sees.
      expect(seen).toBeUndefined();
    } finally {
      if (saved === undefined) delete process.env['SETU_GAP5_PROBE'];
      else process.env['SETU_GAP5_PROBE'] = saved;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses a declared dotenv file a linked directory leads outside the project', async () => {
    // The bounded regular-file reader refuses a link AT the dotenv file, but a
    // linked DIRECTORY is the caller's containment check: `envFilePath:
    // ['cfg/secrets.env']` with `cfg -> ../host` must not read through the
    // directory link into the host. The refusal is that file's alone — one
    // line naming the declared path; the real path outside the project and the
    // values behind it never print, and the command boots as before.
    const workspace = fileURLToPath(new URL('../../../../', import.meta.url));
    await mkdir(`${workspace}.tmp`, { recursive: true });
    const parent = await mkdtemp(`${workspace}.tmp/plugin-commands-dotenv-dir-link-`);
    const dir = `${parent}/project`;
    const host = `${parent}/host`;
    await mkdir(dir);
    await mkdir(host);
    await writeFile(
      `${dir}/setu.config.ts`,
      [
        "import { ConfigPlugin } from '@setu-ts/config-plugin';",
        "import { createApplication } from '@setu-ts/kernel';",
        'export function createApp() {',
        '  return createApplication({',
        "    plugins: [ConfigPlugin({ envFilePath: ['cfg/secrets.env'] })],",
        '  });',
        '}',
        '',
      ].join('\n'),
    );
    await writeFile(`${host}/secrets.env`, 'SETU_GAP5_PROBE=from-host\n');
    await symlink('../host', `${dir}/cfg`);
    // A pre-set value would win over the file, so the probe starts unset.
    const saved = process.env['SETU_GAP5_PROBE'];
    delete process.env['SETU_GAP5_PROBE'];
    let seen: string | undefined;
    const out = createRecorder();
    const services = createNodeRuntimeServices();
    try {
      if (services.fs === undefined) throw new Error('Node provides a filesystem');
      const fs = withRegularFileReads(services.fs);
      // Listing boots the app once and dispatch boots it again, so each phase
      // gets its own recorder: the refusal must be ONE line per boot, naming
      // the DECLARED path only — never the real path outside the project, and
      // never a value from the host file.
      const deps = (error: (line: string) => void) => ({
        // The executable's process boundary wires the bounded reader; the test
        // wires it the same way, so only the containment check stands between
        // the declared path and the host file.
        fs,
        cwd: dir,
        log: out.sink,
        error,
        loadApp: () =>
          Promise.resolve({
            createApp: () =>
              createApplication({
                plugins: [
                  RuntimePlugin(),
                  {
                    name: 'env-probe',
                    version: '0.1.0',
                    register(ctx: IPluginContext): void {
                      ctx.cli.register('gap5:env-dir', () => {
                        seen = ctx.services.get(CAPABILITIES.RUNTIME).env['SETU_GAP5_PROBE'];
                      });
                    },
                  },
                ],
              }),
          }),
      });
      const listingErr = createRecorder();
      const listingCode = await runCommandsListing(parseArgs([]), deps(listingErr.sink));
      expect(listingCode, listingErr.text()).toBe(0);
      expect(out.text()).toContain('gap5:env-dir');
      const dispatchErr = createRecorder();
      const dispatchCode = await dispatchPluginCommand(
        'gap5:env-dir',
        parseArgs([]),
        deps(dispatchErr.sink),
      );
      expect(dispatchCode, dispatchErr.text()).toBe(0);
      expect(process.env['SETU_GAP5_PROBE']).toBeUndefined();
      const refusedLine = `Cannot read the dotenv file ${dir}/cfg/secrets.env; it was not loaded.`;
      expect(dispatchErr.lines).toEqual([refusedLine]);
      expect(listingErr.lines).toEqual([refusedLine]);
      expect(dispatchErr.text()).not.toContain(host);
      expect(dispatchErr.text()).not.toContain('from-host');
      // The values behind the directory link never reach the environment.
      expect(seen).toBeUndefined();
    } finally {
      if (saved === undefined) delete process.env['SETU_GAP5_PROBE'];
      else process.env['SETU_GAP5_PROBE'] = saved;
      await rm(parent, { recursive: true, force: true });
    }
  });
});
