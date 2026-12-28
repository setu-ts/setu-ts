import { describe, expect, it } from 'vitest';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  DEVTOOL_ENTRY_MODULE,
  devEntryPort,
  devEntryVariants,
  formatForWriter,
  isDevEntry,
  renderDevEntry,
} from '../../src/devtool/dev-entry.ts';
import { TARGET_RUNTIMES } from '../../src/constants.ts';
import { withoutFlushWaitAndAsyncCatch } from '../../src/templates/entry-flush.ts';
import { formatForTarget } from '../../src/utils/prettier-format.ts';
import { devtoolRuntimeRefusal } from '../../src/devtool/planner.ts';
import { SERVICE_PORT_EXPORT, DISCOVERY_SPECIFIER } from '../../src/workspace/discovery-module.ts';
import type { WorkspaceManifest } from '../../src/workspace/manifest.ts';
import { managedFiles } from '../../src/commands/workspace.ts';
import { tempDir } from '../../../../test/node-helpers.ts';
import { VERSION } from '../../src/version.ts';

describe('renderDevEntry', () => {
  it('uses ambient process deletion for a Bun rendering', () => {
    const entry = renderDevEntry({ devtoolPort: 4919 }, 'bun');
    const deletion = "delete process.env['SETU_DEVTOOL_SESSION_KEY'];";
    expect(entry.indexOf(deletion)).toBeGreaterThan(entry.indexOf('const rawSessionKey'));
    expect(entry.indexOf(deletion)).toBeLessThan(entry.indexOf('const app = await createApp'));
  });
  for (const runtime of ['deno', 'node'] as const) {
    it(`renders portable credential reads and exits for ${runtime}`, () => {
      const entry = renderDevEntry({ devtoolPort: 4919 }, runtime);
      const deletion =
        runtime === 'deno'
          ? "Deno.env.delete('SETU_DEVTOOL_SESSION_KEY');"
          : "delete process.env['SETU_DEVTOOL_SESSION_KEY'];";
      expect(entry).toContain(deletion);
      expect(entry.indexOf(deletion)).toBeLessThan(entry.indexOf('const app = await createApp'));
      expect(entry.indexOf(deletion)).toBeGreaterThan(entry.indexOf('const rawSessionKey'));
      expect(entry).toContain("runtime.env['SETU_DEVTOOL_SESSION_ID']");
      expect(entry).toContain("runtime.env['SETU_DEVTOOL_SESSION_KEY']");
      expect(entry.match(/runtime.exit\(1\)/g)).toHaveLength(5);
      expect(entry).toContain(
        runtime === 'deno' ? 'deno run -A --no-lock npm:' : 'npx @setu-ts/cli@',
      );
      expect(isDevEntry(entry, 4919, false)).toBe(true);
    });
  }
  for (const member of [false, true]) {
    it(`recognizes the captured pre-change 0.10.0 ${member ? 'member' : 'standalone'} entry verbatim`, async () => {
      const source = await readFile(
        new URL(
          `../fixtures/dev-entry-0.10.0-${member ? 'member' : 'standalone'}.txt`,
          import.meta.url,
        ),
        'utf8',
      );
      // The capture pins the CLI it was written by; renderings pin the running one.
      expect(devEntryVariants(4919, member)).toContain(
        source.replaceAll('@setu-ts/cli@0.10.0', `@setu-ts/cli@${VERSION}`),
      );
      // Recognition itself normalizes the version, so the raw capture still matches.
      expect(isDevEntry(source, 4919, member)).toBe(true);
      expect(devEntryPort(source, member)).toBe(4919);
    });
  }
  for (const member of [false, true]) {
    it(`recognizes the v0.13.0 Node entry devtool enable wrote, ${member ? 'member' : 'standalone'}`, async () => {
      const source = await readFile(
        new URL(
          `../fixtures/dev-entry-0.13.0-node-${member ? 'member' : 'standalone'}.txt`,
          import.meta.url,
        ),
        'utf8',
      );
      // v0.13.0's `devtool enable` wrote the Node entry WITHOUT a Prettier pass,
      // so this capture is the pre-Prettier-layout rendering, version pin and all.
      expect(devEntryVariants(4919, member)).toContain(
        source.replaceAll('@setu-ts/cli@0.13.0', `@setu-ts/cli@${VERSION}`),
      );
      expect(isDevEntry(source, 4919, member)).toBe(true);
      expect(devEntryPort(source, member)).toBe(4919);
    });
  }
  for (const member of [false, true]) {
    it(`recognizes the v0.13.0 Deno entry devtool enable wrote, ${member ? 'member' : 'standalone'}`, async () => {
      const source = await readFile(
        new URL(
          `../fixtures/dev-entry-0.13.0-deno-${member ? 'member' : 'standalone'}.txt`,
          import.meta.url,
        ),
        'utf8',
      );
      // v0.13.0's `devtool enable` wrote the Deno entry with the same call that
      // was then the current rendering (Deno has no Prettier pass): no stop
      // loop, no drain, version pin and all. `renderDevEntry` renders the loop
      // now, so the released bytes are recognition variants of their own.
      expect(devEntryVariants(4919, member)).toContain(
        source.replaceAll('@setu-ts/cli@0.13.0', `@setu-ts/cli@${VERSION}`),
      );
      expect(isDevEntry(source, 4919, member)).toBe(true);
      expect(devEntryPort(source, member)).toBe(4919);
    });
  }
  for (const member of [false, true]) {
    it(`recognizes the v0.13.0 Node entry setu new --devtool wrote, ${member ? 'member' : 'standalone'}`, async () => {
      const source = await readFile(
        new URL(
          `../fixtures/dev-entry-0.13.0-node-prettier-${member ? 'member' : 'standalone'}.txt`,
          import.meta.url,
        ),
        'utf8',
      );
      // v0.13.0's `setu new --devtool` ran the formatter over every planned
      // file, so this capture is the Prettier-layout rendering of the same
      // pre-loop entry — version pin and all.
      expect(devEntryVariants(4919, member)).toContain(
        source.replaceAll('@setu-ts/cli@0.13.0', `@setu-ts/cli@${VERSION}`),
      );
      expect(isDevEntry(source, 4919, member)).toBe(true);
      expect(devEntryPort(source, member)).toBe(4919);
    });
  }
  it('recognises ports only in complete current and previous CLI renderings', () => {
    for (const member of [false, true]) {
      for (const source of devEntryVariants(4920, member)) {
        expect(devEntryPort(source, member)).toBe(4920);
        expect(devEntryPort(`${source}// edited\n`, member)).toBeUndefined();
      }
    }
    for (const port of [0, 65536, 1e100]) {
      expect(devEntryPort(renderDevEntry({ devtoolPort: port }, 'deno'))).toBeUndefined();
    }
    expect(devEntryPort('handwritten entry')).toBeUndefined();
    const variants = devEntryVariants(4920);
    expect(variants[0]).toContain(
      `deno run -A --no-lock npm:@setu-ts/cli@${VERSION} devtool enable`,
    );
    expect(variants[3]).toContain('Re-run `setu devtool enable`');
    expect(variants[4]).not.toContain('Re-run');
  });
  it('checks plugin registration and diagnostics after starting and stops on discarded composition', () => {
    const entry = renderDevEntry({ devtoolPort: 4919 }, 'deno');
    expect(entry).toContain("name: 'setu-devtool-probe'");
    expect(entry).toContain('plugins: [diagnostics, devtoolProbe]');
    expect(entry).toContain('if (!devtoolRegistered || app.diagnostics === undefined)');
    expect(entry.indexOf('if (!devtoolRegistered')).toBeGreaterThan(
      entry.indexOf('await app.start'),
    );
    expect(entry).toContain('await app.stop();');
    expect(entry).toContain('did not pass the devtool composition');
  });
  it('reads exactly the two credential variables', () => {
    const entry = renderDevEntry({ devtoolPort: 4919 }, 'deno');
    expect(entry).toContain("runtime.env['SETU_DEVTOOL_SESSION_ID']");
    expect(entry).toContain("runtime.env['SETU_DEVTOOL_SESSION_KEY']");
    expect(entry).not.toContain('SETU_DEVTOOL_MEMBER');
  });

  it('names every variable it reads in the warning above the reads', () => {
    const entry = renderDevEntry({ devtoolPort: 4919 }, 'deno');
    const warning = entry.slice(entry.indexOf('// The two variable names'));
    expect(warning).toContain('SETU_DEVTOOL_SESSION_ID');
    expect(warning).toContain('SETU_DEVTOOL_SESSION_KEY');
    // The warning precedes the reads it warns about.
    expect(entry.indexOf('// The two variable names')).toBeLessThan(
      entry.indexOf("runtime.env['SETU_DEVTOOL_SESSION_ID']"),
    );
  });

  it('refuses an absent or malformed session id, naming it and never printing a value', () => {
    const entry = renderDevEntry({ devtoolPort: 4919 }, 'deno');
    expect(entry).toContain('/^[0-9a-f]{32}$/.test(sessionId) === false');
    expect(entry).toContain('SETU_DEVTOOL_SESSION_ID is absent or malformed');
    expect(entry).toContain('runtime.exit(1)');
    // No generated line prints or persists a credential VALUE: the only
    // interpolations of the variables are the reads and the error NAMES.
    expect(entry.match(/sessionId|rawSessionKey/g)?.every(() => true)).toBe(true);
    expect(entry).not.toMatch(/console\.\w+\([^)]*\$\{sessionId/);
    expect(entry).not.toMatch(/console\.\w+\([^)]*\$\{rawSessionKey/);
    expect(entry).not.toMatch(/writeTextFile/);
  });

  it('refuses a key that is not 64 lowercase hex characters', () => {
    const entry = renderDevEntry({ devtoolPort: 4919 }, 'deno');
    expect(entry).toContain('/^[0-9a-f]{64}$/.test(rawSessionKey) === false');
    expect(entry).toContain('SETU_DEVTOOL_SESSION_KEY is absent or malformed');
  });

  it('binds the devtool port as a literal and never generates a credential', () => {
    const entry = renderDevEntry({ devtoolPort: 4919 }, 'deno');
    expect(entry).toContain('port: 4919,');
    expect(entry).toContain('enabled: true,');
    expect(entry).toContain('maxSessionLifetimeMs: 28_800_000,');
    // The entry READS; it never mints a pair.
    expect(entry).not.toContain('getRandomValues');
    expect(entry).not.toContain('crypto.randomUUID');
  });

  it('mirrors the production entry: same factory, same startup, same shutdown', () => {
    const entry = renderDevEntry({ devtoolPort: 4919 }, 'deno');
    expect(entry).toContain("import { createApp } from './setu.config.ts';");
    expect(entry).toContain('await createApp(undefined, {');
    expect(entry).toContain('diagnostics: {},');
    expect(entry).toContain(
      "await app.start({ port: Number(runtime.env.PORT || '3000'), drainTimeoutMs: 10_000 });",
    );
    expect(entry).toContain('runtime.onSignal?.(signal, () => {');
    // The loop sits inside `boot()`, before `start()`, exactly as `main.ts` has it.
    expect(entry.indexOf('runtime.onSignal?.(signal')).toBeLessThan(
      entry.indexOf('await app.start({'),
    );
  });

  it('takes a member port from the discovery module, exactly as main.ts does', () => {
    const entry = renderDevEntry(
      {
        devtoolPort: 5001,
        port: { symbol: 'SERVICE_PORT', from: './src/discovery/services.ts' },
      },
      'deno',
    );
    expect(entry).toContain("import { SERVICE_PORT } from './src/discovery/services.ts';");
    expect(entry).toContain('await app.start({ port: SERVICE_PORT, drainTimeoutMs: 10_000 });');
  });
});

// On Node a piped stdout keeps buffering past exit(), so the Node entry awaits
// the drain immediately before every exit — after the failure was logged or the
// application stopped — and no other runtime's render carries any of it. A new
// exit without a wait fails the count, because the two stop matching.
describe('the devtool entry stdout drain', () => {
  for (const member of [false, true]) {
    it(`awaits the drain immediately before every exit on the Node ${member ? 'member' : 'standalone'} entry`, () => {
      const entry = renderDevEntry(
        {
          devtoolPort: 4919,
          ...(member ? { port: { symbol: SERVICE_PORT_EXPORT, from: DISCOVERY_SPECIFIER } } : {}),
        },
        'node',
      );
      const exits = entry.match(/runtime\.exit\(/g) ?? [];
      expect(exits.length).toBeGreaterThan(0);
      const guarded = entry.match(/await flushOutput\(\);\n[ \t]*(?:return )?runtime\.exit\(/g);
      expect(guarded ?? []).toHaveLength(exits.length);
      expect(entry.match(/async function flushOutput\(\)/g)).toHaveLength(1);
      expect(entry.indexOf('async function flushOutput()')).toBeLessThan(
        entry.indexOf('await flushOutput();'),
      );
    });
  }

  it('renders no drain on Deno and Bun', () => {
    for (const runtime of ['deno', 'bun'] as const) {
      const entry = renderDevEntry({ devtoolPort: 4919 }, runtime);
      expect(entry, runtime).not.toContain('flushOutput');
    }
  });

  for (const member of [false, true]) {
    it(`recognizes the Node ${member ? 'member' : 'standalone'} entry as the releases before the drain wait wrote it, and still refuses a hand edit`, () => {
      const entry = renderDevEntry(
        {
          devtoolPort: 4919,
          ...(member ? { port: { symbol: SERVICE_PORT_EXPORT, from: DISCOVERY_SPECIFIER } } : {}),
        },
        'node',
      );
      const earlier = withoutFlushWaitAndAsyncCatch(entry);
      expect(earlier).not.toBe(entry);
      expect(earlier).not.toContain('flushOutput');
      // The callbacks carried no async before this change, and neither does
      // the file on disk.
      expect(earlier).not.toContain('catch(async (error: unknown) => {');
      // The pre-wait render is a complete CLI-owned rendering: `devtool enable`
      // and port reallocation keep accepting it.
      expect(isDevEntry(earlier, 4919, member)).toBe(true);
      expect(devEntryVariants(4919, member)).toContain(earlier);
      // One hand-edited line is not the CLI's own file.
      expect(
        isDevEntry(earlier.replace('const sessionId', 'const sessionIdLater'), 4919, member),
      ).toBe(false);
    });
  }
});

describe('renderDevEntry under the scaffold formatter', () => {
  // `setu new` runs every planned file of an npm-manifest target through
  // Prettier with the options the scaffold writes into .prettierrc.json, and
  // `devtool enable` recognizes an entry only byte-for-byte — so the current
  // renderings must BE the formatted bytes, or the CLI refuses the file it
  // wrote itself. A Deno project formats nothing at write time; the rendering
  // must pass through untouched.
  for (const runtime of TARGET_RUNTIMES) {
    for (const member of [false, true]) {
      it(`writes ${runtime} ${member ? 'member' : 'standalone'} entries the scaffold formatter leaves byte-identical`, async () => {
        const contents = renderDevEntry(
          {
            devtoolPort: 4919,
            ...(member ? { port: { symbol: SERVICE_PORT_EXPORT, from: DISCOVERY_SPECIFIER } } : {}),
          },
          runtime,
        );
        const [written] = await formatForTarget(
          [{ path: DEVTOOL_ENTRY_MODULE, contents }],
          runtime,
          undefined,
          () => {},
        );
        expect(written.contents).toBe(contents);
        // Recognition applies only where the devtool is applicable at all: a
        // Bun or Workers scaffold is refused before any entry is written.
        if (devtoolRuntimeRefusal(runtime, 'scaffold') === undefined) {
          expect(isDevEntry(written.contents, 4919, member)).toBe(true);
        }
      });
    }
  }
});

describe('formatForWriter', () => {
  // `generate app --devtool` and `workspace ports --reallocate` format their
  // plan with the project's ON-DISK Prettier config. The dev entry must come
  // out byte-identical whatever that config says, or the next `devtool enable`
  // refuses the file the CLI itself just wrote.
  it('leaves the dev entry as rendered when the project pins its own Prettier config', async () => {
    const root = await tempDir({ prefix: 'dev-entry-writer-' });
    try {
      await writeFile(join(root, '.prettierrc.json'), JSON.stringify({ printWidth: 120 }), 'utf8');
      // The exact plan `workspace ports --reallocate` formats: the real
      // managedFiles list for a Node member with a devtool connector.
      const manifest: WorkspaceManifest = {
        version: 2,
        name: 'ws',
        runtime: 'node',
        basePort: 3000,
        broker: 'redis',
        members: [{ name: 'orders', port: 3000, devtoolPort: 4919 }],
      };
      const planned = managedFiles(manifest).map((file) => ({
        ...file,
        path: join(root, file.path),
      }));
      // A sibling planned file whose layout differs between printWidth 100 and
      // 120, proving the OTHER files still follow the project's config.
      const wrapSource =
        'export const settings = merge({ alpha: 1, beta: 2, gamma: 3, delta: 4, epsilon: 5, zeta: 6, eta: 7, theta: 8 });\n';
      const written = await formatForWriter(
        [...planned, { path: join(root, 'wrapped.ts'), contents: wrapSource }],
        'node',
        root,
        () => {},
      );
      const entry = written.find((file) => file.path.endsWith(`/${DEVTOOL_ENTRY_MODULE}`))!;
      expect(entry.contents).toBe(
        renderDevEntry(
          { devtoolPort: 4919, port: { symbol: SERVICE_PORT_EXPORT, from: DISCOVERY_SPECIFIER } },
          'node',
        ),
      );
      expect(isDevEntry(entry.contents, 4919, true)).toBe(true);
      const wrapped = written.find((file) => file.path.endsWith('wrapped.ts'))!;
      const projectFormatted = await formatForTarget(
        [{ path: 'wrapped.ts', contents: wrapSource }],
        'node',
        root,
        () => {},
      );
      expect(wrapped.contents).toBe(projectFormatted[0]!.contents);
      const scaffoldFormatted = await formatForTarget(
        [{ path: 'wrapped.ts', contents: wrapSource }],
        'node',
        undefined,
        () => {},
      );
      // The discrimination must be real: the project config produced a
      // different layout than the scaffold's, or this test proves nothing.
      expect(wrapped.contents).not.toBe(scaffoldFormatted[0]!.contents);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it('keeps a dev entry planned at a root-relative path as rendered too', async () => {
    // A project root with its own Prettier config, so this case fails if the
    // entry path were treated as formattable: with no root at all the entry
    // formats to itself either way, and the case could not fail.
    const root = await tempDir({ prefix: 'dev-entry-writer-' });
    try {
      await writeFile(join(root, '.prettierrc.json'), JSON.stringify({ printWidth: 120 }), 'utf8');
      const contents = renderDevEntry({ devtoolPort: 4920 }, 'node');
      const written = await formatForWriter(
        [{ path: DEVTOOL_ENTRY_MODULE, contents }],
        'node',
        root,
        () => {},
      );
      expect(written).toEqual([{ path: DEVTOOL_ENTRY_MODULE, contents }]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('isDevEntry', () => {
  // The entry names the pinned CLI, so one written by an earlier release differs only
  // in the version; a CLI upgrade must not make every existing entry read as edited.
  it('recognizes an entry an earlier release wrote, and only the version may differ', () => {
    for (const member of [true, false]) {
      const current = devEntryVariants(4920, member)[0]!;
      expect(current).toContain(`npm:@setu-ts/cli@${VERSION}`);
      for (const older of ['0.8.9', '0.10.0-rc.1', '1.2.3+build.7']) {
        const earlier = current.replaceAll(
          `npm:@setu-ts/cli@${VERSION}`,
          `npm:@setu-ts/cli@${older}`,
        );
        expect(earlier).not.toBe(current);
        expect(isDevEntry(earlier, 4920, member)).toBe(true);
        expect(devEntryPort(earlier, member)).toBe(4920);
      }
      const renamed = current.replaceAll(`npm:@setu-ts/cli@${VERSION}`, 'npm:other-cli@0.8.9');
      expect(isDevEntry(renamed, 4920, member)).toBe(false);
      expect(isDevEntry(`${current}// edited\n`, 4920, member)).toBe(false);
      expect(isDevEntry(current, 4921, member)).toBe(false);
    }
  });
});

for (const runtime of ['deno', 'node'] as const) {
  it(`catches creation and startup failures for ${runtime}`, () => {
    const entry = renderDevEntry({ devtoolPort: 4919 }, runtime);
    expect(entry).toContain('async function boot()');
    // Node awaits the stdout drain inside the catch, so its callback is async.
    expect(entry).toContain(
      runtime === 'node'
        ? 'const startup = boot().catch(async (error: unknown) => {'
        : 'const startup = boot().catch((error: unknown) => {',
    );
    expect(entry).toContain(
      // Each runtime carries the message in the layout its project's formatter
      // produces: `deno fmt` for Deno, Prettier for the npm-manifest targets.
      runtime === 'deno'
        ? 'setu devtool: startup failed: ${\n      describeError(error)\n    }. The application did not start, and the connector is not running.'
        : 'setu devtool: startup failed: ${describeError(\n      error,\n    )}. The application did not start, and the connector is not running.',
    );
    expect(entry).toContain('if (error instanceof StartCancelledError)');
    expect(entry).toContain('await startup;');
    expect(entry.indexOf('async function boot()')).toBeLessThan(
      entry.indexOf('const app = await createApp'),
    );
  });
}
