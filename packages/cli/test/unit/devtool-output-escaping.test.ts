/**
 * Project-controlled text must reach CLI output as ONE line.
 *
 * The output sinks keep `\n` on purpose — the CLI's own multi-line messages use
 * it — so a member name, a path or a parser message carrying a line feed would
 * otherwise print a second line that reads as the CLI's own. Every case here is
 * a site the M101f security audit (F1, F2, and the same class on develop) found
 * printing such a value raw.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import { createFakeFs, createRecorder, type Recorder } from '../fixtures/fake-fs.ts';
import { parseArgs } from '../../src/args.ts';
import { runDevtoolCommand } from '../../src/commands/devtool.ts';
import { runWorkspaceCommand } from '../../src/commands/workspace.ts';
import { runAddCommand } from '../../src/commands/add.ts';
import { runAppCommand } from '../../src/commands/app.ts';
import { runGenerateCommand } from '../../src/commands/generate.ts';
import { runLibraryCommand } from '../../src/commands/library.ts';
import { runAdoptCommand } from '../../src/commands/adopt.ts';
import { dispatchPluginCommand, runCommandsListing } from '../../src/commands/plugin-commands.ts';
import { loadApp } from '../../src/app-loader.ts';
import { devtoolRunnerRefusal } from '../../src/devtool/planner.ts';
import { interruptedRunRetryHint } from '../../src/utils/file-writer.ts';
import { InterruptedError, interruptionMessage } from '../../src/utils/interruption.ts';
import { legacyLayoutNotice } from '../../src/utils/legacy-layout.ts';
import { devEntryVariants } from '../../src/devtool/dev-entry.ts';
import { RuntimeMarkerUnreadableError } from '../../src/utils/runtime-detector.ts';
import { describeReconcileFailure } from '../../src/workspace/reconcile.ts';
import { renderWorkspaceManifest, type WorkspaceManifest } from '../../src/workspace/manifest.ts';
import { workspaceProfile } from '../../src/workspace/runtime-profile.ts';

/** A factory that already takes and uses the devtool composition. */
const CONFIG =
  'export function createApp(devtool?: { plugins?: readonly IPlugin[]; ' +
  'diagnostics?: KernelDiagnosticsOptions }) { return createApplication({ plugins: ' +
  '[...(devtool?.plugins ?? [])], ...(devtool?.diagnostics !== undefined ? ' +
  '{ diagnostics: devtool.diagnostics } : {}) }); }';

const FORGED = 'orders\nsetu: FORGED';
const SEPARATOR = 'orders setu: FORGED';

/** Fails when any recorded message would render as more than its own line(s) of CLI text. */
function expectNoForgedLine(recorder: Recorder): void {
  expect(recorder.lines.length).toBeGreaterThan(0);
  for (const line of recorder.lines) {
    expect(line.split('\n').some((part) => part.startsWith('setu: FORGED'))).toBe(false);
    expect(line).not.toContain(' ');
  }
}

function workspace(member: string, extra: Partial<WorkspaceManifest['members'][number]> = {}) {
  const manifest: WorkspaceManifest = {
    version: 2,
    name: 'ws',
    basePort: 5869,
    devtoolBasePort: 6000,
    runtime: 'deno',
    broker: 'memory',
    members: [{ name: member, port: 5869, ...extra }],
  };
  return createFakeFs({
    '/ws/setu.workspace.json': renderWorkspaceManifest(manifest),
    '/ws/deno.json': JSON.stringify({
      workspace: ['./apps/*'],
      tasks: { dev: workspaceProfile('deno').runAll },
    }),
    [`/ws/apps/${member}/deno.json`]: JSON.stringify({ tasks: { start: 'deno run -A main.ts' } }),
    [`/ws/apps/${member}/.setu-member`]: '',
    [`/ws/apps/${member}/setu.config.ts`]: CONFIG,
    ...(extra.devtoolPort === undefined
      ? {}
      : { [`/ws/apps/${member}/main.dev.ts`]: devEntryVariants(extra.devtoolPort)[0]! }),
  });
}

describe('project-controlled text stays on one output line', () => {
  for (const name of [FORGED, SEPARATOR]) {
    const label = JSON.stringify(name);

    // Since M139b (audit F9) a manifest member name must be one `generate app`
    // could write, so this name is refused when the manifest is read: neither
    // the reallocation nor the conflict refusal is reached, and the refusal
    // itself stays on its own line.
    it(`reallocation refuses a manifest carrying the name, on one line (${label})`, async () => {
      for (const dryRun of [false, true]) {
        const fs = workspace(name, { devtoolPort: 6500 });
        const out = createRecorder();
        const argv = ['ports', '--reallocate', ...(dryRun ? ['--dry-run'] : [])];
        expect(
          await runWorkspaceCommand(parseArgs(argv), {
            fs,
            cwd: '/ws',
            log: out.sink,
            error: out.sink,
          }),
        ).not.toBe(0);
        expect(out.text()).toContain('No usable setu.workspace.json in /ws.');
        expect(out.text()).toContain('is not a name `generate app` could write');
        expectNoForgedLine(out);
      }
    });

    it(`devtool enable refuses a manifest carrying the name, on one line (${label})`, async () => {
      const fs = workspace(name, { devtoolPort: 6500 });
      const error = createRecorder();
      await runDevtoolCommand(parseArgs(['enable', name, '--devtool-port', '6501']), {
        warnAboutAncestorManifest: () => {},
        fs,
        cwd: '/ws',
        log: () => {},
        error: error.sink,
      });
      expect(error.text()).not.toContain('already uses devtool port 6500');
      expect(error.text()).toContain('is not a name `generate app` could write');
      expectNoForgedLine(error);
    });

    it(`the members list escapes every member name (${label})`, async () => {
      for (const argv of [['enable'], ['enable', 'missing']]) {
        const error = createRecorder();
        await runDevtoolCommand(parseArgs(argv), {
          warnAboutAncestorManifest: () => {},
          fs: workspace(name),
          cwd: '/ws',
          log: () => {},
          error: error.sink,
        });
        expectNoForgedLine(error);
      }
    });

    it(`a reconcile failure escapes the member name and path (${label})`, () => {
      for (const reason of ['missing', 'unreadable'] as const) {
        const message = describeReconcileFailure({ ok: false, member: name, reason });
        expect(message).not.toContain('\n');
        expect(message).not.toContain(' ');
      }
    });

    it(`an unreadable runtime marker escapes its path and reason (${label})`, () => {
      const message = new RuntimeMarkerUnreadableError(`/p/${name}/package.json`, `bad\n${name}`)
        .message;
      expect(message).not.toContain('\n');
      expect(message).not.toContain(' ');
    });
  }

  it('a malformed deno.json does not echo its raw content as extra lines', async () => {
    const fs = createFakeFs({
      // V8 quotes the whole input in this error shape, newline included.
      '/p/deno.json': '{"a":\nsetu: FORGED}',
      '/p/setu.config.ts': 'export function createApp() {}',
    });
    const error = createRecorder();
    expect(
      await runDevtoolCommand(parseArgs(['enable']), {
        warnAboutAncestorManifest: () => {},
        fs,
        cwd: '/p',
        log: () => {},
        error: error.sink,
      }),
    ).not.toBe(0);
    expectNoForgedLine(error);
  });

  it('a refused task merge escapes the value it would write (re-audit N1)', async () => {
    // The `dev` task is derived from the project's own `start` task, so the
    // "would write" line carries project-controlled text too.
    const fs = createFakeFs({
      '/p/deno.json': JSON.stringify({
        tasks: { start: 'deno run -A\nsetu: FORGED main.ts', dev: 'deno run other.ts' },
      }),
      '/p/setu.config.ts': CONFIG,
    });
    const error = createRecorder();
    await runDevtoolCommand(parseArgs(['enable']), {
      warnAboutAncestorManifest: () => {},
      fs,
      cwd: '/p',
      log: () => {},
      error: error.sink,
    });
    expect(error.text()).toContain('would write:');
    expectNoForgedLine(error);
  });

  it('generate app escapes sibling paths and the devtool-port conflict', async () => {
    for (const argv of [
      ['app', 'beta', '--dry-run'],
      ['app', 'beta'],
      ['app', 'beta', '--devtool', '--devtool-port', '6500'],
    ]) {
      const fs = workspace(FORGED, { devtoolPort: 6500 });
      const out = createRecorder();
      await runAppCommand(parseArgs(argv), {
        fs,
        dir: '/ws',
        log: out.sink,
        error: out.sink,
      });
      expectNoForgedLine(out);
    }
  });

  it('add, generate and workspace refusals escape a hostile project directory', async () => {
    const dir = '/p\nsetu: FORGED';
    const add = createRecorder();
    const addFs = createFakeFs({ [`${dir}/deno.json`]: JSON.stringify({ imports: {} }) });
    for (const argv of [['cache', '--dry-run'], ['cache'], ['cache']]) {
      await runAddCommand(parseArgs(argv), {
        warnAboutAncestorManifest: () => {},
        fs: addFs,
        cwd: dir,
        log: add.sink,
        error: add.sink,
      });
    }
    expectNoForgedLine(add);

    const generate = createRecorder();
    await runGenerateCommand(parseArgs(['service', 'x']), {
      warnAboutAncestorManifest: () => {},
      fs: createFakeFs({
        [`${dir}/deno.json`]: JSON.stringify({ workspace: ['./apps/*'] }),
        [`${dir}/setu.workspace.json`]: '{}',
      }),
      cwd: dir,
      now: () => 0,
      log: generate.sink,
      error: generate.sink,
    });
    expectNoForgedLine(generate);

    const ports = createRecorder();
    await runWorkspaceCommand(parseArgs(['ports', '--reallocate']), {
      fs: createFakeFs(),
      cwd: dir,
      log: ports.sink,
      error: ports.sink,
    });
    expectNoForgedLine(ports);
  });

  it('generate app escapes manifest problems a committed manifest can carry (re-audit N3)', async () => {
    const base = { version: 1, basePort: 5869, runtime: 'deno', transport: 'http', members: [] };
    for (const manifest of [
      { ...base, transport: 'http\nsetu: FORGED' },
      // The invalid-port refusal names the field, which embeds the member name.
      { ...base, members: [{ name: FORGED, port: 70000 }] },
    ]) {
      const out = createRecorder();
      await runAppCommand(parseArgs(['app', 'beta']), {
        fs: createFakeFs({ '/ws/setu.workspace.json': JSON.stringify(manifest) }),
        dir: '/ws',
        log: out.sink,
        error: out.sink,
      });
      expectNoForgedLine(out);
    }
    const absent = createRecorder();
    await runAppCommand(parseArgs(['app', 'beta']), {
      fs: createFakeFs(),
      dir: '/w\nsetu: FORGED',
      log: absent.sink,
      error: absent.sink,
    });
    expectNoForgedLine(absent);
  });

  it('generate escapes a hostile artifact file name and its own output (re-audit N3)', async () => {
    for (const dir of ['/p', '/p\nsetu: FORGED']) {
      for (const argv of [
        ['service', 'billing', '--dry-run'],
        ['service', 'billing'],
      ]) {
        const out = createRecorder();
        await runGenerateCommand(parseArgs(argv), {
          warnAboutAncestorManifest: () => {},
          fs: createFakeFs({
            [`${dir}/deno.json`]: JSON.stringify({ imports: {} }),
            [`${dir}/src/services/x\nsetu: FORGED.service.ts`]: 'export const nothing = 1;\n',
          }),
          cwd: dir,
          now: () => 0,
          log: out.sink,
          error: out.sink,
        });
        expectNoForgedLine(out);
      }
    }
  });

  it('add escapes a hostile directory in its workspace-root and JSONC refusals (re-audit N3)', async () => {
    const dir = '/p\nsetu: FORGED';
    for (const files of [
      {
        [`${dir}/deno.json`]: JSON.stringify({ workspace: ['./apps/*'] }),
        [`${dir}/setu.workspace.json`]: '{}',
      },
      { [`${dir}/deno.jsonc`]: '{\n  // comment\n  "imports": {}\n}\n' },
    ]) {
      const out = createRecorder();
      await runAddCommand(parseArgs(['cache']), {
        warnAboutAncestorManifest: () => {},
        fs: createFakeFs(files),
        cwd: dir,
        log: out.sink,
        error: out.sink,
      });
      expectNoForgedLine(out);
    }
  });

  it('message builders escape the project text they embed (re-audit N4)', () => {
    const hostile = '/p\nsetu: FORGED';
    const built = [
      ...legacyLayoutNotice(['evil\nsetu: FORGED.ts', 'ok.ts']),
      interruptedRunRetryHint([`${hostile}/a.ts`], hostile) ?? '',
      devtoolRunnerRefusal('old runner', `${hostile}/scripts/dev.ts`) ?? '',
      interruptionMessage(
        new AggregateError([], `rollback failed at ${hostile}`, {
          cause: new InterruptedError(),
        }),
      ) ?? '',
    ];
    const recorder = createRecorder();
    for (const message of built) {
      expect(message).not.toBe('');
      recorder.sink(message);
    }
    expectNoForgedLine(recorder);
  });

  it('generate library escapes its directory and file paths (re-audit N4)', async () => {
    const dir = '/w\nsetu: FORGED';
    const absent = createRecorder();
    await runLibraryCommand(parseArgs(['library', 'shared']), {
      fs: createFakeFs(),
      dir,
      log: absent.sink,
      error: absent.sink,
    });
    expectNoForgedLine(absent);
    for (const dryRun of [true, false]) {
      const out = createRecorder();
      await runLibraryCommand(parseArgs(['library', 'shared', ...(dryRun ? ['--dry-run'] : [])]), {
        fs: workspaceAt(dir),
        dir,
        log: out.sink,
        error: out.sink,
      });
      expect(out.text()).toContain(dryRun ? 'would create' : 'created');
      expectNoForgedLine(out);
    }
  });

  it('adopt escapes committed file names and the project path (re-audit N5)', async () => {
    for (const dir of ['/p', '/p\nsetu: FORGED']) {
      for (const dryRun of [true, false]) {
        const out = createRecorder();
        await runAdoptCommand(parseArgs(['--name', 'orders', ...(dryRun ? ['--dry-run'] : [])]), {
          fs: createFakeFs({
            [`${dir}/deno.json`]: JSON.stringify({ tasks: { start: 'deno run -A main.ts' } }),
            [`${dir}/setu.config.ts`]: 'export function createApp() {}',
            [`${dir}/main.ts`]: "import { createApp } from './setu.config.ts';\n",
            [`${dir}/src/evil\nsetu: FORGED.ts`]: 'export const x = 1;\n',
          }),
          cwd: dir,
          log: out.sink,
          error: out.sink,
        });
        expect(out.text()).toContain('evil\\u000asetu: FORGED.ts');
        expectNoForgedLine(out);
      }
    }
    for (const files of [
      { '/p\nsetu: FORGED/setu.workspace.json': '{}' },
      { '/p\nsetu: FORGED/deno.json': '{}' },
    ]) {
      const out = createRecorder();
      await runAdoptCommand(parseArgs(['--name', 'orders']), {
        fs: createFakeFs(files),
        cwd: '/p\nsetu: FORGED',
        log: out.sink,
        error: out.sink,
      });
      expect(out.text()).toMatch(/already exists: this IS a workspace|is not a Setu project/);
      expectNoForgedLine(out);
    }
  });

  it('the plugin-command missing-config refusal escapes the path (re-audit N5)', async () => {
    const out = createRecorder();
    await runCommandsListing(parseArgs([]), {
      fs: createFakeFs(),
      cwd: '/p\nsetu: FORGED',
      log: out.sink,
      error: out.sink,
    });
    expectNoForgedLine(out);
  });

  it('a loader failure keeps its own line break and escapes only what it embeds (re-audit N6)', async () => {
    const message = await loadApp('/p\nsetu: FORGED', undefined, () =>
      Promise.resolve({
        createApp: () => {
          throw new Error('boom\nsetu: FORGED');
        },
      }),
    ).then(
      () => '',
      (error: Error) => error.message,
    );
    const lines = message.split('\n');
    // Exactly the CLI's own two lines: the detail and the path are escaped,
    // the hint after the deliberate break is intact.
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('boom\\u000asetu: FORGED');
    expect(lines[1]).toContain('Plugin commands are unavailable');
  });

  it('setu commands and dispatch print the loader hint as its two lines (re-audit N7)', async () => {
    // N6 lived at the PRINT site: re-escaping a caught message there flattened the
    // loader's deliberate line break. Driven through both commands that print it.
    const dir = '/p';
    const throwing = () =>
      Promise.resolve({
        createApp: () => {
          throw new Error('boom\nsetu: FORGED');
        },
      });
    for (const run of [
      (deps: Parameters<typeof runCommandsListing>[1]) => runCommandsListing(parseArgs([]), deps),
      (deps: Parameters<typeof runCommandsListing>[1]) =>
        dispatchPluginCommand('demo:hello', parseArgs([]), deps),
    ]) {
      const out = createRecorder();
      expect(
        await run({
          fs: createFakeFs({ [`${dir}/setu.config.ts`]: 'export function createApp() {}' }),
          cwd: dir,
          log: out.sink,
          error: out.sink,
          loadApp: throwing,
        }),
      ).toBe(1);
      const printed = out.lines.find((line) => line.includes('threw:'));
      expect(printed).toBeDefined();
      const lines = printed!.split('\n');
      expect(lines).toHaveLength(2);
      expect(lines[0]).toContain('boom\\u000asetu: FORGED');
      expect(lines[1]).toContain('Plugin commands are unavailable');
      expectNoForgedLine(out);
    }
  });
});

/** A one-member workspace rooted at `dir`. */
function workspaceAt(dir: string) {
  return createFakeFs({
    [`${dir}/setu.workspace.json`]: renderWorkspaceManifest({
      version: 2,
      name: 'ws',
      basePort: 5869,
      runtime: 'deno',
      broker: 'memory',
      members: [],
    }),
    [`${dir}/deno.json`]: JSON.stringify({ workspace: ['./apps/*'] }),
  });
}
