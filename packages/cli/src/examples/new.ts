import { maskUrlUserinfo } from '@setu-ts/common';
import type { ParsedArgs } from '../args.ts';
import { stringFlag } from '../args.ts';
import { suggestName } from '../flags.ts';
import { scaffoldCdPath } from '../commands/app.ts';
import type { NewDependencies } from '../commands/new.ts';
import { EXIT_ERROR, EXIT_INTERRUPTED, EXIT_OK, EXIT_USAGE, VERSION } from '../constants.ts';
import {
  CONSOLE_DEMO_EXAMPLES,
  EXAMPLES,
  EXAMPLES_NEEDING_ENV,
  EXCLUDED_EXAMPLES,
  exampleTemplate,
} from './catalog.ts';
import type { ExampleName } from './catalog.ts';
import { EXAMPLE_MANIFEST } from './manifest.ts';
import {
  exampleTsconfig,
  rewriteExamplePackage,
  rewriteExampleReadme,
  rewriteExampleSource,
  rewriteSmokeHelper,
} from './rewrite.ts';
import {
  asciiNameHint,
  deriveNames,
  escapeName,
  isPathSegmentSafe,
  PROJECT_NAME_RULE,
} from '../utils/names.ts';
import {
  findExisting,
  joinPath,
  reportDryRunPlan,
  resolveDir,
  writeFiles,
} from '../utils/file-writer.ts';
import type { GeneratedFile } from '../utils/file-writer.ts';
import { interruptionMessage, throwIfInterrupted } from '../utils/interruption.ts';
import { writeAgentBriefs } from '../commands/agents.ts';
import { newTargetRefusal, withNewTarget } from '../utils/new-target.ts';

/** How long one example file may take to download, body included, before the run gives up. */
export const FETCH_TIMEOUT_MS = 30_000;

/**
 * The nested cause a failed fetch can carry — undici puts the socket error
 * there and stamps a `code` such as `ENOTFOUND` — escaped for a terminal.
 *
 * @param cause - The value the download threw
 * @returns A leading-space sentence, or an empty string when there is no nested Error
 */
function nestedCause(cause: unknown): string {
  if (!(cause instanceof Error)) return '';
  let current: unknown = cause;
  let message = '';
  let code: string | undefined;
  const seen = new Set<object>();
  for (let depth = 0; depth <= 8 && typeof current === 'object' && current !== null; depth++) {
    if (seen.has(current)) break;
    seen.add(current);
    const nested = current as {
      readonly message?: unknown;
      readonly code?: unknown;
      readonly cause?: unknown;
    };
    try {
      if (depth > 0) {
        const value = nested.message;
        const nestedCode = nested.code;
        if (typeof value === 'string' && value.trim() !== '') message = value;
        if (typeof nestedCode === 'string') code = nestedCode;
      }
      current =
        nested.cause ??
        (current instanceof AggregateError ? (current.errors[0] as unknown) : undefined);
    } catch {
      break;
    }
  }
  const parts = [
    ...(message === '' ? [] : [escapeName(maskUrlUserinfo(message.replace(/\.$/, '')))]),
    ...(code === undefined ? [] : [`(code ${escapeName(maskUrlUserinfo(code))})`]),
  ];
  return parts.length === 0 ? '' : ` Cause: ${parts.join(' ')}.`;
}

/** Flags that cannot alter an example's fixed composition. */
const CONFLICTS = [
  'template',
  'workspace',
  'style',
  'broker',
  'queue',
  'redis-client',
  'devtool',
  'devtool-port',
  'logger',
  'dotenv',
  'transport',
  'transport-url',
  'broker-url',
  'rpc',
  'port',
  'depends-on',
  'di',
] as const;

/**
 * Plans every output path without contacting the network.
 * @param example - An offered example.
 * @returns The relative paths of downloaded and generated files.
 */
export function examplePaths(example: ExampleName): readonly string[] {
  const entry = EXAMPLE_MANIFEST[example];
  return [...entry.files, ...(entry.smokeHelper ? ['smoke-helpers.ts'] : []), '.gitignore'];
}

/**
 * Downloads and rewrites all inputs before handing any bytes to the shared transactional writer.
 * On success the next-step path is relative to the working directory.
 * @param rawName - The project name as typed.
 * @param args - Parsed flags including the example selection.
 * @param deps - Filesystem, fetch and output boundaries.
 * @returns The CLI exit status.
 * @since 0.14.1
 */
export async function runExampleNew(
  rawName: string,
  args: ParsedArgs,
  deps: NewDependencies,
): Promise<number> {
  const conflict = CONFLICTS.find((flag) => args.flags[flag] !== undefined);
  if (conflict !== undefined) {
    deps.error(
      `--example cannot be combined with --${conflict}; examples keep their own composition.`,
    );
    return EXIT_USAGE;
  }
  if (args.flags['runtime'] !== undefined && args.flags['runtime'] !== 'node') {
    deps.error('--example supports --runtime node only.');
    return EXIT_USAGE;
  }
  const rawExample = args.flags['example'];
  if (typeof rawExample !== 'string' || !(EXAMPLES as readonly string[]).includes(rawExample)) {
    const excludedReason =
      typeof rawExample === 'string' && Object.hasOwn(EXCLUDED_EXAMPLES, rawExample)
        ? EXCLUDED_EXAMPLES[rawExample]
        : undefined;
    // Only an UNKNOWN name gets a suggestion: an excluded one already names
    // the supported way to start instead.
    const suggestion =
      typeof rawExample === 'string' && excludedReason === undefined
        ? suggestName(rawExample, EXAMPLES)
        : undefined;
    deps.error(
      excludedReason !== undefined
        ? `Example ${escapeName(String(rawExample))} is excluded: ${excludedReason}.`
        : `Unknown example ${typeof rawExample === 'string' ? escapeName(rawExample) : '(missing name)'}. Offered: ${EXAMPLES.join(', ')}.` +
            (suggestion === undefined ? '' : ` Did you mean \`${suggestion}\`?`),
    );
    // The command line is wrong, not the project: the same exit code an
    // unknown `--template` answers with.
    return EXIT_USAGE;
  }
  const example = rawExample as ExampleName;
  const names = deriveNames(rawName);
  if (/\p{Cc}/u.test(rawName) || !isPathSegmentSafe(names)) {
    deps.error(
      `Invalid project name: "${escapeName(rawName)}". ${PROJECT_NAME_RULE}${asciiNameHint(rawName, isPathSegmentSafe)}`,
    );
    return EXIT_USAGE;
  }
  const root = joinPath(resolveDir(deps.cwd, stringFlag(args.flags, 'dir')), names.kebab);
  try {
    const refusal = await newTargetRefusal(
      deps.fs,
      root,
      deps.isProcessAlive === undefined ? {} : { isProcessAlive: deps.isProcessAlive },
    );
    if (refusal.length > 0) {
      for (const message of refusal)
        deps.error(`${args.flags['dry-run'] === true ? 'WOULD REFUSE: ' : ''}${message}`);
      return EXIT_ERROR;
    }
  } catch (cause) {
    deps.error(
      `Cannot inspect ${escapeName(root)}: ${escapeName(cause instanceof Error ? cause.message : String(cause))}`,
    );
    return EXIT_ERROR;
  }
  const paths = examplePaths(example);
  const placeholders = paths.map((path) => ({ path: joinPath(root, path), contents: '' }));
  let existing: readonly string[];
  try {
    if (args.flags['dry-run'] === true) {
      // The plan names the brief `--agents` writes after the scaffold. Like the real write,
      // it splices into the file at that path rather than colliding with one.
      const brief: GeneratedFile[] =
        args.flags['agents'] === true
          ? [{ path: joinPath(root, 'AGENTS.md'), contents: '', managed: true }]
          : [];
      return await reportDryRunPlan(deps, [...placeholders, ...brief], root);
    }
    existing = await findExisting(deps.fs, placeholders);
  } catch (cause) {
    deps.error(
      `Cannot inspect ${escapeName(root)}: ${escapeName(cause instanceof Error ? cause.message : String(cause))}`,
    );
    return EXIT_ERROR;
  }
  if (existing.length > 0) {
    deps.error('Refusing to overwrite existing files:');
    for (const path of existing) deps.error(`  ${escapeName(path)}`);
    return EXIT_ERROR;
  }
  const fetchFile = deps.fetch ?? globalThis.fetch;
  const files: GeneratedFile[] = [];
  let currentUrl = '';
  // The download loop reads the interrupt to cancel a pending fetch, and
  // reports 'Interrupted; nothing was written.' The command-level claim
  // (src/cli.ts) covers the download AND the write phase below: a signal
  // aborts the fetch and lets the report print instead of ending the process
  // first.
  const download = async (): Promise<number | undefined> => {
    try {
      for (const path of paths) {
        throwIfInterrupted(deps.interrupt);
        let file: GeneratedFile;
        if (path === '.gitignore') file = { path, contents: 'node_modules\ndist\n.env\n' };
        // Replaced wholesale, so the repository's copy is never downloaded.
        else if (path === 'tsconfig.json') file = { path, contents: exampleTsconfig() };
        else {
          const source =
            path === 'smoke-helpers.ts' ? 'apps/smoke-helpers.ts' : `apps/${example}/${path}`;
          currentUrl = `https://raw.githubusercontent.com/setu-ts/setu-ts/v${VERSION}/${source}`;
          // The timeout stays attached while the body is read, so a stalled body is bounded too.
          const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
          const response = await fetchFile(currentUrl, {
            signal:
              deps.interrupt === undefined ? timeout : AbortSignal.any([deps.interrupt, timeout]),
          });
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          if (EXAMPLE_MANIFEST[example].binary.includes(path)) {
            file = { path, contents: '', bytes: new Uint8Array(await response.arrayBuffer()) };
          } else {
            let contents = await response.text();
            if (path === 'package.json') contents = rewriteExamplePackage(contents, names.kebab);
            else if (path === 'smoke-helpers.ts') contents = rewriteSmokeHelper(contents);
            else if (path === 'README.md') contents = rewriteExampleReadme(contents, example);
            else contents = rewriteExampleSource(contents);
            file = { path, contents };
          }
        }
        files.push({ ...file, path: joinPath(root, path) });
      }
    } catch (cause) {
      // An interrupt during a download surfaces as fetch's own AbortError, not InterruptedError.
      const interrupted =
        interruptionMessage(cause) ??
        (deps.interrupt?.aborted === true ? 'Interrupted; nothing was written.' : undefined);
      if (interrupted !== undefined) {
        deps.error(interrupted);
        return EXIT_INTERRUPTED;
      }
      deps.error(
        `Failed to fetch ${currentUrl}: ${escapeName(cause instanceof Error ? cause.message : String(cause))}. Nothing was written. Try npx @setu-ts/cli new ${names.kebab} --template ${exampleTemplate(example)}.${nestedCause(cause)}`,
      );
      return EXIT_ERROR;
    }
    // The download succeeded; the write phase below runs under the same
    // command-level claim.
    return undefined;
  };
  const downloadCode = await download();
  if (downloadCode !== undefined) return downloadCode;
  const written = await withNewTarget(deps, root, async () => {
    try {
      const outcomes = await writeFiles(deps.fs, files, {
        root,
        ...(deps.interrupt === undefined ? {} : { signal: deps.interrupt }),
      });
      for (const outcome of outcomes) deps.log(`${outcome.outcome} ${escapeName(outcome.path)}`);
      if (args.flags['agents'] === true) {
        const code = await writeAgentBriefs(
          { positionals: [], flags: {} },
          { ...deps, cwd: root, installPending: true },
        );
        if (code !== EXIT_OK) return code;
      }
    } catch (cause) {
      const interrupted = interruptionMessage(cause);
      deps.error(
        interrupted ??
          `Failed to write: ${escapeName(cause instanceof Error ? cause.message : String(cause))}`,
      );
      return interrupted === undefined ? EXIT_ERROR : EXIT_INTERRUPTED;
    }
    return EXIT_OK;
  });
  if (written !== EXIT_OK) return written;
  deps.log(`Created ${names.kebab} from ${example}. Next:`);
  deps.log(`  cd ${scaffoldCdPath(deps.cwd, root)} && npm install`);
  deps.log("  npm run smoke   # the example's own proof; exits when done");
  const manifest = files.find((file) => file.path === joinPath(root, 'package.json'))?.contents;
  if (startsFromBuild(manifest)) {
    deps.log('  npm run build   # start runs the compiled output');
  }
  // Derive the one-time setup from the downloaded manifest, as the build step
  // is derived: `accounts` and its decorator twin create their sealed
  // credentials file and keys there, and `npm start` refuses without them.
  if (hasSetupScript(manifest)) {
    deps.log('  npm run setup   # once, before the first start');
  }
  // These examples read a `.env` at start; the copy carries the development
  // values, as each one's README in the repository instructs.
  if (EXAMPLES_NEEDING_ENV.has(example)) {
    deps.log('  cp .env.example .env   # development values; a deployment injects its own');
  }
  deps.log(
    CONSOLE_DEMO_EXAMPLES.has(example)
      ? '  npm start       # runs the demo and exits'
      : '  npm start       # serves until stopped',
  );
  return EXIT_OK;
}

/** The downloaded manifest's scripts, or none when there is no manifest. */
function scriptsOf(manifest: string | undefined): Record<string, string> {
  if (manifest === undefined) return {};
  return (JSON.parse(manifest) as { scripts?: Record<string, string> }).scripts ?? {};
}

/** Whether the downloaded manifest's `start` runs compiled `dist/` output its `build` writes. */
function startsFromBuild(manifest: string | undefined): boolean {
  const scripts = scriptsOf(manifest);
  return scripts['build'] !== undefined && /\bdist\//.test(scripts['start'] ?? '');
}

/** Whether the downloaded manifest declares a one-time `setup` script. */
function hasSetupScript(manifest: string | undefined): boolean {
  return scriptsOf(manifest)['setup'] !== undefined;
}
