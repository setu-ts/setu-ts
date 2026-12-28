/**
 * The generated development entry — `main.dev.ts`.
 *
 * The production entry never imports this module and nothing in the production
 * graph imports the diagnostics plugin: the devtool composition exists only
 * here. The production image excludes each member's main.dev.ts through .dockerignore
 * and installs only production dependencies on Node. Deno removes the development-only
 * import pins before caching main.ts through --entrypoint.
 *
 * The entry READS its credentials; it never generates, writes or prints a pair.
 * The two variable names are approved CLI surface (AI_GUIDELINES §10.2): a
 * rename is a breaking change to every scaffolded project, which is why the
 * emitted warning above the reads names the other sites that must change with
 * it — the files are the developer's once written, and nothing restores them.
 *
 * @module
 */

import { runtimeEnvRead, withNullishEnvReads } from '../templates/env-fallback.ts';
import {
  NODE_FLUSH_BLOCK,
  flushWaitLine,
  withoutFlushWaitAndAsyncCatch,
} from '../templates/entry-flush.ts';
import { DISCOVERY_SPECIFIER, SERVICE_PORT_EXPORT } from '../workspace/discovery-module.ts';
import { isUsablePort } from '../workspace/manifest.ts';
import {
  formatForTarget,
  formatsWithPrettier,
  loadPrettier,
  type PrettierLoader,
} from '../utils/prettier-format.ts';
import type { FormatHost } from '../utils/deno-format.ts';
import type { GeneratedFile } from '../utils/file-writer.ts';
import type { EntryPort } from '../templates/project-files.ts';
import { cliInvocation, DEVTOOL_ENTRY_MODULE, shutdownBlock } from '../templates/project-files.ts';
import { VERSION } from '../version.ts';
import type { TargetRuntime } from '../constants.ts';

/**
 * The session-ID variable the generated entry reads.
 *
 * Approved CLI surface under AI_GUIDELINES §10.2 (maintainer, 2026-09-21); a
 * later rename is a breaking change to every scaffolded project.
 */
export const DEVTOOL_SESSION_ID_VARIABLE = 'SETU_DEVTOOL_SESSION_ID';

/**
 * The session-key variable the generated entry reads.
 *
 * Approved CLI surface under AI_GUIDELINES §10.2 (maintainer, 2026-09-21); a
 * later rename is a breaking change to every scaffolded project.
 */
export const DEVTOOL_SESSION_KEY_VARIABLE = 'SETU_DEVTOOL_SESSION_KEY';

/** What rendering a development entry needs. */
export interface DevEntryInput {
  /** The IPv4 loopback port the diagnostics listener binds. */
  readonly devtoolPort: number;
  /**
   * Where the application port comes from, when it is not the environment
   * default. A workspace member imports it from its generated discovery
   * module, so the port it binds and the port its siblings dial stay one
   * datum — exactly as `main.ts` does.
   */
  readonly port?: EntryPort;
}

/**
 * Renders `main.dev.ts` for a devtool-enabled project.
 *
 * Everything below the credentials is the production composition: the same
 * factory, the same startup, and the same stop loop installed before `start()`
 * that `main.ts` renders — a closing terminal sends SIGHUP, and the entry dies
 * from the signal itself without the listener, so `app.stop()` never runs. The
 * only additions are the credential reads (refusing to start when either is
 * absent or malformed, never printing a value), the plugin, the kernel
 * diagnostics option the constructor requires, and the probe check.
 *
 * On a runtime whose project is formatted with Prettier
 * ({@linkcode formatsWithPrettier}), the rendering is emitted as the fixed
 * point of that formatting, with the options the scaffold writes into the
 * project's `.prettierrc.json`: formatting at write time is then a
 * byte-level no-op, so the byte-exact ownership check in {@linkcode isDevEntry}
 * accepts the file this CLI wrote. A Deno project formats nothing at write
 * time and keeps the `deno fmt` layout. The layout is Prettier 3.9.10's output
 * (the version the repository pins). The CLI's dependency is `prettier
 * ^3.9.10`, so a later 3.x in a user's install could lay the file out
 * differently; the unit test under the scaffold formatter catches drift only
 * when the repository's Prettier is bumped.
 *
 * @param input - The devtool port and, for a member, the application port
 * @param runtime - The target runtime, used for CLI guidance
 * @returns The file contents
 */
export function renderDevEntry(input: DevEntryInput, runtime: TargetRuntime): string {
  return renderEntry(
    input,
    true,
    runtime,
    false,
    true,
    true,
    true,
    formatsWithPrettier(runtime),
    true,
  );
}

/**
 * Renders the current portable entry or an exact historical Deno variant. The
 * historical mode preserves ownership recognition; it is never emitted anew.
 * Pass `prettier` only for the current rendering of a runtime whose project is
 * formatted with Prettier: the emitted bytes then equal the formatted bytes.
 * Pass `signalsBeforeStart` for the entry the CLI writes today: the stop loop
 * installed before `start()` (the same block `main.ts` renders), the drain
 * bound, and the kernel's cancellation error answered with one info line.
 * Without it the rendering is the pre-loop bytes, kept for ownership
 * recognition of files written before the stop loop moved ahead of start.
 * The current Node rendering alone also defines `flushOutput` and awaits it
 * before every exit (entry-flush.ts); every other rendering keeps the exact
 * released bytes.
 */
function renderEntry(
  input: DevEntryInput,
  probe: boolean,
  runtime: TargetRuntime,
  legacy = false,
  startupCatch = !legacy,
  currentWording = true,
  removeKey = false,
  prettier = false,
  signalsBeforeStart = false,
): string {
  const portImport =
    input.port === undefined ? '' : `import { ${input.port.symbol} } from '${input.port.from}';\n`;
  const appPort =
    input.port === undefined ? `Number(${runtimeEnvRead('PORT', '3000')})` : input.port.symbol;
  // The stdout-drain wait exists only in the entry the CLI writes today, and
  // only on Node: every historical rendering stays byte-identical.
  const flushWait = signalsBeforeStart && runtime === 'node';
  const startupIndent = startupCatch ? '  ' : '';
  // The stop loop, indented into `boot()` exactly as `main.ts` carries it. It
  // awaits `startup`, the named boot catch below. Leading newlines are trimmed:
  // the segment below owns the blank line, once, for both shapes.
  const startupSignals = signalsBeforeStart
    ? shutdownBlock(runtime, true)
        .trimStart()
        .trimEnd()
        .replaceAll(/^(?=.)/gm, '  ')
    : '';
  // From the factory call's closing brace to the start statement. The loop
  // variant mirrors `main.ts`: one blank line, the loop, then start. The
  // historical variants keep their exact released spacing — no loop, one blank
  // line, start.
  const startStatement = `${startupIndent}await app.start({ port: ${appPort}${
    signalsBeforeStart ? ', drainTimeoutMs: 10_000' : ''
  } });`;
  // Workers has no signals to listen for (an isolate is evicted, not stopped),
  // so the loop renders empty there and the segment is the blank line alone.
  const afterFactory =
    signalsBeforeStart && startupSignals !== ''
      ? `\n\n${startupSignals}\n${startStatement}`
      : `\n\n${startStatement}`;
  // Prettier — the formatter an npm-target scaffold runs over this file —
  // breaks the shared shutdown block's member chain after the receiver, so the
  // prettier layout shifts `.stop()` onto its own continuation line. Emitting
  // its layout keeps the written bytes a fixed point of that formatting; the
  // Deno rendering keeps the `deno fmt` layout, which nothing reformats. The
  // unit test over the real Prettier fails if the anchor ever stops matching.
  const shutdownBlockSource = prettier
    ? shutdownBlock(runtime).replace('void app.stop()\n', 'void app\n      .stop()\n')
    : shutdownBlock(runtime);

  return `// Generated by \`setu\` — the development entry for the local diagnostics
// connector. The production entry (main.ts) never imports this file, and
// nothing in the production graph imports the diagnostics plugin: the
// composition below exists only here. Run it with ${legacy ? '`deno task dev`' : 'the `dev` script/task'}; the
// launcher supplies the session credentials through the process environment.

import { createApp } from './setu.config.ts';
import { createRuntimeServices } from '@setu-ts/runtime';
${signalsBeforeStart ? "import { StartCancelledError } from '@setu-ts/kernel';\n" : ''}import { CAPABILITIES${startupCatch ? ', describeError' : ''} } from '@setu-ts/common';
import type { ${[probe ? 'ILogger, IPlugin' : 'ILogger', ...(legacy ? [] : ['IRuntimeServices'])].join(', ')} } from '@setu-ts/common';
import { DiagnosticsPlugin } from '@setu-ts/diagnostics-plugin';
${portImport}
${legacy ? '' : '// Annotated so the never-returning `exit` call narrows the credential checks below.\n'}const runtime${legacy ? '' : ': IRuntimeServices'} = createRuntimeServices();

${flushWait ? NODE_FLUSH_BLOCK : ''}// The two variable names read below are a contract with the devtool launcher.
// Renaming or removing either one stops the devtool connecting, and the error
// will not say why. In a workspace the same names are read by ${legacy ? "scripts/dev.ts\n// and granted to that runner's --allow-env list in the root deno.json —" : 'the root dev runner\n// (scripts/dev.ts or scripts/dev.mjs) and its environment grant —'}
// change those sites together.
const sessionId = ${legacy ? `Deno.env.get('${DEVTOOL_SESSION_ID_VARIABLE}')` : `runtime.env['${DEVTOOL_SESSION_ID_VARIABLE}']`};
const rawSessionKey = ${legacy ? `Deno.env.get('${DEVTOOL_SESSION_KEY_VARIABLE}')` : `runtime.env['${DEVTOOL_SESSION_KEY_VARIABLE}']`};
${removeKey ? `// Remove the launcher key before the application snapshots its environment.\n${runtime === 'deno' ? `Deno.env.delete('${DEVTOOL_SESSION_KEY_VARIABLE}');` : `delete process.env['${DEVTOOL_SESSION_KEY_VARIABLE}'];`}\n` : ''}
if (sessionId === undefined || /^[0-9a-f]{32}$/.test(sessionId) === false) {
  console.error(
    'setu devtool: ${DEVTOOL_SESSION_ID_VARIABLE} is absent or malformed (expected 32 lowercase' +
      ' hex characters, fresh per launch). The connector did not start.',
  );
${flushWait ? flushWaitLine(2) : ''}  ${legacy ? 'Deno' : 'runtime'}.exit(1);
}
if (rawSessionKey === undefined || /^[0-9a-f]{64}$/.test(rawSessionKey) === false) {
  console.error(
    'setu devtool: ${DEVTOOL_SESSION_KEY_VARIABLE} is absent or malformed (expected 32 bytes as' +
      ' 64 lowercase hex characters, fresh per launch). The connector did not start.',
  );
${flushWait ? flushWaitLine(2) : ''}  ${legacy ? 'Deno' : 'runtime'}.exit(1);
}

const sessionKey = new Uint8Array(32);
for (let index = 0; index < 32; index++) {
  sessionKey[index] = Number.parseInt(rawSessionKey.slice(index * 2, index * 2 + 2), 16);
}

const diagnostics = DiagnosticsPlugin({
  enabled: true,
  port: ${input.devtoolPort}, // IPv4 loopback only; the listener refuses any other hostname
  sessionId,
  sessionKey,
  maxSessionLifetimeMs: 28_800_000,
});

${probe ? PROBE_DECLARATION : ''}${startupCatch ? 'async function boot() {\n' : ''}${startupIndent}const app = await createApp(undefined, {
${startupIndent}  plugins: [diagnostics${probe ? ', devtoolProbe' : ''}],
${startupIndent}  diagnostics: {},
${startupIndent}});${afterFactory}${currentWording && runtime !== 'deno' ? `\n${startupIndent}console.log(\`Listening on http://localhost:\${${appPort}}/\`);` : ''}${
    signalsBeforeStart && probe
      ? `\n${probeCheck(runtime, legacy, flushWait)
          .trimEnd()
          .replaceAll(/^(?=.)/gm, '  ')}\n`
      : ''
  }${startupCatch ? `\n  return app;\n}` : ''}${!startupCatch ? '' : signalsBeforeStart ? `\n\nconst startup = boot().catch(${flushWait ? 'async ' : ''}(error: unknown) => {\n  if (error instanceof StartCancelledError) {\n    console.info('Startup cancelled by a stop signal.');\n    return;\n  }\n  console.error(\n    ${currentWording ? (prettier ? '`setu devtool: startup failed: ${describeError(\n      error,\n    )}. The application did not start, and the connector is not running.`' : '`setu devtool: startup failed: ${\n      describeError(error)\n    }. The application did not start, and the connector is not running.`') : '`setu devtool: startup failed: ${describeError(error)}. The connector did not start.`'},\n  );\n${flushWait ? flushWaitLine(2) : ''}  return runtime.exit(1);\n});\nawait startup;\n` : `\n\nconst app = await boot().catch((error: unknown) => {\n  console.error(\n    ${currentWording ? (prettier ? '`setu devtool: startup failed: ${describeError(\n      error,\n    )}. The application did not start, and the connector is not running.`' : '`setu devtool: startup failed: ${\n      describeError(error)\n    }. The application did not start, and the connector is not running.`') : '`setu devtool: startup failed: ${describeError(error)}. The connector did not start.`'},\n  );\n  return runtime.exit(1);\n});\n`}${signalsBeforeStart ? '' : '\n'}${!signalsBeforeStart && probe ? probeCheck(runtime, legacy) : ''}${!signalsBeforeStart ? shutdownBlockSource : ''}`;
}

/** Records the probe plugin's registration, so a dropped composition is observable. */
const PROBE_DECLARATION = `let devtoolRegistered = false;
const devtoolProbe: IPlugin = {
  name: 'setu-devtool-probe',
  version: '0.0.0',
  register() {
    devtoolRegistered = true;
  },
};

`;

/** Stops the entry when the factory discarded the composition. */
function probeCheck(runtime: TargetRuntime, legacy: boolean, flushWait = false): string {
  return `if (!devtoolRegistered || app.diagnostics === undefined) {
  console.error(
    'setu devtool: setu.config.ts did not pass the devtool composition to createApplication — ' +
      'the connector is not running. Re-run ' +
      '\`${cliInvocation(runtime)} devtool enable\`, which names the two lines to add.',
  );
  await app.stop();
${flushWait ? flushWaitLine(2) : ''}  ${legacy ? 'Deno' : 'runtime'}.exit(1);
}
`;
}

/** The module path of the generated development entry, relative to a project root. */
export { DEVTOOL_ENTRY_MODULE };

/**
 * CLI-owned renderings at this port, for ownership recognition:
 *
 * - the current Deno and Node entries;
 * - the previous Deno entry (pre-guidance wording) and its unpinned-guidance
 *   predecessor;
 * - the pre-probe 0.8.0 Deno entry;
 * - the Node entries 0.9.0–0.12.0 wrote, carried as the rendering without the
 *   `boot().catch` wrapper, with the shorter startup-failure wording, or
 *   before the launcher-key removal line, as that release rendered it;
 * - the Deno renderings of the same eras (without the wrapper, with the
 *   shorter wording, before the launcher-key removal line);
 * - the unformatted Node entry v0.13.0's `devtool enable` wrote — that write
 *   path runs no formatter;
 * - the Deno entry v0.13.0's `devtool enable` wrote;
 * - the Prettier-layout Node entry v0.13.0's `setu new --devtool` wrote — its
 *   write path formatted every planned file;
 * - the current Node entry without the stdout-drain wait, as the releases
 *   before it wrote the file.
 *
 * Every rendering also appears with the pre-M140d shutdown body; a standalone
 * entry also appears with the nullish port read releases before M140b wrote;
 * a Deno entry also appears with `--no-lock` stripped from its runner line.
 */
export function devEntryVariants(devtoolPort: number, member = true): readonly string[] {
  const input: DevEntryInput = {
    devtoolPort,
    ...(member ? { port: { symbol: SERVICE_PORT_EXPORT, from: DISCOVERY_SPECIFIER } } : {}),
  };
  const current = renderEntry(input, true, 'deno', true);
  // Recognition only: preserve the exact pre-guidance rendering so an existing
  // CLI-owned entry remains eligible for re-enabling and port reallocation.
  const previous = current.replace(
    "'the connector is not running. Re-run ' +\n      " +
      "'`" +
      cliInvocation('deno') +
      " devtool enable`, which names the two lines to add.'",
    "'the connector is not running. Re-run `setu devtool enable`, which names the two lines to add.'",
  );
  const variants = [
    renderDevEntry(input, 'deno'),
    renderDevEntry(input, 'node'),
    current,
    previous,
    renderEntry(input, false, 'deno', true),
    renderEntry(input, true, 'deno', false, false),
    renderEntry(input, true, 'node', false, false, false),
    renderEntry(input, true, 'deno', false, true, false),
    renderEntry(input, true, 'node', false, true, false),
    renderEntry(input, true, 'deno'),
    renderEntry(input, true, 'node'),
    // The unformatted current Node entry: what v0.13.0's `devtool enable` put
    // on disk (its write path runs no formatter) before the rendering switched
    // to Prettier's layout. Appended last, so the list positions other tests
    // pin stay stable.
    renderEntry(input, true, 'node', false, true, true, true),
    // The Deno entry v0.13.0's `devtool enable` wrote, which was also the
    // current rendering until the entry gained the stop loop installed before
    // start (Deno has no Prettier pass). Recognising it keeps
    // `devtool enable` and port reallocation working on every 0.13.0 Deno
    // project after an upgrade.
    renderEntry(input, true, 'deno', false, true, true, true),
    // The Prettier-layout Node entry v0.13.0's `setu new --devtool` wrote —
    // that write path formatted every planned file — before the entry gained
    // the stop loop installed before start.
    renderEntry(input, true, 'node', false, true, true, true, true),
    // The Node entry the CLI wrote before it gained the stdout-drain wait:
    // still on disk in projects earlier releases enabled, so `devtool enable`
    // and port reallocation keep accepting it. Appended last, so the list
    // positions other tests pin stay stable.
    withoutFlushWaitAndAsyncCatch(renderDevEntry(input, 'node')),
  ];
  // V12-81 changes the shared shutdown body. Keep exact pre-M140d renderings
  // eligible for re-enabling; never normalize arbitrary source into a match.
  const shutdownVariants = [
    ...variants,
    ...variants.map((entry) =>
      entry
        .replace(
          '// without LoggerPlugin still shuts down cleanly; failures fall back to stderr.',
          '// without LoggerPlugin still shuts down cleanly, it just reports nothing.',
        )
        .replace(
          "        if (logger !== undefined) logger.error('Graceful shutdown failed', { error });\n" +
            '        else console.error(`Graceful shutdown failed: ${describeError(error)}`);',
          "        logger?.error('Graceful shutdown failed', { error });",
        ),
    ),
  ];
  // A member imports its port, so its nullish form is itself; the Set drops it.
  const released = [
    ...new Set([
      ...shutdownVariants,
      ...shutdownVariants.map((entry) => withNullishEnvReads(entry, [['PORT', '3000']])),
    ]),
  ];
  return [
    ...released,
    ...released.map((entry) => entry.replace(/--no-lock (?=npm:@setu-ts\/cli@)/g, '')),
  ];
}

/**
 * Whether a source is a complete, unedited CLI-owned entry at this port.
 *
 * The recognized set is exactly {@linkcode devEntryVariants} at the port: the
 * current Deno and Node renderings; the previous Deno entry and its
 * unpinned-guidance predecessor; the pre-probe 0.8.0 Deno entry; the Node
 * entries 0.9.0–0.12.0 wrote and the Deno renderings of those eras; the Node
 * entries v0.13.0 wrote — `devtool enable` unformatted, `setu new --devtool`
 * in Prettier's layout — and the Deno entry v0.13.0's `devtool enable` wrote;
 * each also in its pre-M140d shutdown form, with the nullish port read for
 * standalone entries, and with `--no-lock` stripped from Deno runner lines.
 *
 * A source is normalized before the comparison: its pinned CLI version is
 * replaced with the running one, and a `deno run -A` CLI runner line without
 * `--no-lock` gains it. Otherwise every release would make every existing
 * entry read as hand-edited. Arbitrary source is never normalized into a
 * match.
 *
 * @param source - The entry file's text
 * @param devtoolPort - The connector port the entry must bind
 * @param member - Whether the entry belongs to a workspace member
 * @returns `true` when the source is one of the CLI's renderings
 */
export function isDevEntry(source: string, devtoolPort: number, member = true): boolean {
  const normalized = source
    .replace(/deno run -A (?=npm:@setu-ts\/cli@)/g, 'deno run -A --no-lock ')
    .replace(
      PINNED_CLI,
      (_match, npm: string | undefined) => `${npm ?? ''}@setu-ts/cli@${VERSION}`,
    );
  return devEntryVariants(devtoolPort, member).includes(normalized);
}

/** A pinned CLI specifier as the entry renders it: a semver version, nothing else. */
const PINNED_CLI =
  /(npm:)?@setu-ts\/cli@[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?/g;

/** Reads the port only from a complete, unedited CLI-owned entry. */
export function devEntryPort(source: string, member = false): number | undefined {
  const match = /\n {2}port: ([0-9]+), \/\/ IPv4 loopback only;/.exec(source);
  const port = Number(match?.[1]);
  return isUsablePort(port) && isDevEntry(source, port, member) ? port : undefined;
}

/** True when a planned file's path is the generated development entry. */
function isDevEntryPath(path: string): boolean {
  return path === DEVTOOL_ENTRY_MODULE || path.endsWith(`/${DEVTOOL_ENTRY_MODULE}`);
}

/**
 * Formats a writer's planned files with the project's on-disk Prettier
 * configuration, except the generated development entry: every writer must put
 * the same bytes on disk for `main.dev.ts`, because `devtool enable` accepts
 * only the CLI's rendering at the scaffold's Prettier options. The entry is
 * already the fixed point of those options, so it passes through exactly as
 * {@linkcode renderDevEntry} rendered it, and a project whose own
 * `.prettierrc.json` differs keeps an entry the CLI still recognizes. Every
 * other file is formatted by {@linkcode formatForTarget}, unchanged.
 *
 * @param files - The planned files, in write order
 * @param runtime - The project's runtime target
 * @param projectRoot - The project directory the other files format against, if any
 * @param report - Receives one line per file Prettier could not format
 * @param load - Loads Prettier; defaults to the real package
 * @param host - Runs `deno fmt` for a Deno project
 * @returns The files to write, in the planned order
 * @since 0.14.1
 */
export async function formatForWriter(
  files: readonly GeneratedFile[],
  runtime: TargetRuntime,
  projectRoot: string | undefined,
  report: (message: string) => void,
  load: PrettierLoader = loadPrettier,
  host: FormatHost = {},
): Promise<readonly GeneratedFile[]> {
  const formatted = await formatForTarget(
    files.filter((file) => !isDevEntryPath(file.path)),
    runtime,
    projectRoot,
    report,
    load,
    host,
  );
  // formatForTarget maps its input one-to-one and in order, so `formatted`
  // lines up with the non-entry planned files; the entry keeps its planned
  // position and its rendered bytes.
  let next = 0;
  return files.map((file) => (isDevEntryPath(file.path) ? file : formatted[next++]));
}
