/**
 * Formats what the CLI writes into a Deno project with that project's own
 * `deno fmt`.
 *
 * Only the `deno` that runs `deno fmt --check` always agrees with it, so the
 * planned text is piped through the binary on `PATH` instead of through a
 * second implementation. Where the project has a `deno.json`, its `fmt` settings
 * apply; where it does not exist yet (`setu new`), the settings its generated
 * `deno.json` will carry are passed on the command line.
 *
 * @module
 */

import { FMT_SETTINGS } from '../templates/root-settings.ts';
import { DEVTOOL_ENTRY_MODULE } from '../templates/project-files.ts';
import { dirName, type GeneratedFile, joinPath } from './file-writer.ts';
import { COMMAND_NOT_FOUND, type CommandRunner } from './run-command.ts';

/** What formatting needs from the command that writes the files. */
export interface FormatHost {
  /** Runs `deno`. Without it a Deno project's files keep their rendered layout. */
  readonly runCommand?: CommandRunner;
  /** The command's interrupt; an abort ends the running formatter. */
  readonly interrupt?: AbortSignal;
  /** Finds the project's configuration and an existing folder to run in. */
  readonly fs?: {
    stat(path: string): Promise<{ readonly isFile: boolean; readonly isDirectory: boolean }>;
  };
  /** Where a project that does not exist yet will be created (absolute). */
  readonly target?: string;
}

/** The extensions piped through `deno fmt`. YAML goes through Prettier, which agrees with it. */
const EXTENSIONS: ReadonlySet<string> = new Set(['ts', 'tsx', 'json', 'md']);

/** Files in flight at once: each is one short-lived process. */
const PARALLEL = 8;

/** The bound on one command's formatting, over all of its files. */
const TIMEOUT_MS = 30_000;

/** The settings of a generated `deno.json`, as `deno fmt` flags. */
const SCAFFOLD_FLAGS: readonly string[] = [
  '--no-config',
  `--line-width=${FMT_SETTINGS.lineWidth}`,
  `--indent-width=${FMT_SETTINGS.indentWidth}`,
  `--single-quote=${FMT_SETTINGS.singleQuote}`,
  `--no-semicolons=${!FMT_SETTINGS.semiColons}`,
  `--prose-wrap=${FMT_SETTINGS.proseWrap}`,
];

/** The extension `deno fmt` formats a path as, or `undefined` for one left alone. */
function denoExtension(path: string): string | undefined {
  const name = path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1);
  // `setu devtool enable` recognizes this entry byte for byte.
  if (name === DEVTOOL_ENTRY_MODULE) return undefined;
  const extension = name.slice(name.lastIndexOf('.') + 1);
  return name.lastIndexOf('.') > 0 && EXTENSIONS.has(extension) ? extension : undefined;
}

/** Whether a path is there, as a file or a directory. */
async function present(
  fs: NonNullable<FormatHost['fs']>,
  path: string,
  kind: 'isFile' | 'isDirectory',
): Promise<boolean> {
  try {
    return (await fs.stat(path))[kind];
  } catch {
    return false;
  }
}

/** Where `deno fmt` runs, and the flags it needs there. */
async function workingDirectory(
  projectRoot: string | undefined,
  host: FormatHost,
): Promise<{ readonly cwd: string; readonly flags: readonly string[] } | undefined> {
  const { fs } = host;
  let cwd = projectRoot ?? host.target;
  if (fs === undefined || cwd === undefined) return undefined;
  if (projectRoot !== undefined)
    for (const manifest of ['deno.json', 'deno.jsonc'])
      if (await present(fs, joinPath(projectRoot, manifest), 'isFile')) return { cwd, flags: [] };
  // Checked first: a missing working directory fails exactly as a missing `deno` does.
  while (!(await present(fs, cwd, 'isDirectory'))) {
    const parent = dirName(cwd);
    if (parent === '' || parent === cwd) return undefined;
    cwd = parent;
  }
  return { cwd, flags: SCAFFOLD_FLAGS };
}

/**
 * Pipes every planned file `deno fmt` handles through it.
 *
 * A file it cannot format keeps its rendered contents. A reason that holds for
 * every file — no `deno`, or the time limit — is reported in one line.
 *
 * @param files - The planned files
 * @param projectRoot - An existing project the files are written into, if any
 * @param host - The runner, the interrupt and the file system
 * @param report - Receives one line per problem
 * @returns The files, in order, with formatted contents
 */
export async function formatDenoFiles(
  files: readonly GeneratedFile[],
  projectRoot: string | undefined,
  host: FormatHost,
  report: (message: string) => void,
): Promise<readonly GeneratedFile[]> {
  const { runCommand } = host;
  if (runCommand === undefined || !files.some((file) => denoExtension(file.path) !== undefined))
    return files;
  const place = await workingDirectory(projectRoot, host);
  if (place === undefined) return files;

  const out = [...files];
  const deadline = AbortSignal.timeout(TIMEOUT_MS);
  const signal =
    host.interrupt === undefined ? deadline : AbortSignal.any([deadline, host.interrupt]);
  let stopped: string | undefined;
  let next = 0;
  const work = async (): Promise<void> => {
    while (next < files.length && stopped === undefined && !signal.aborted) {
      const index = next++;
      const file = files[index]!;
      const extension = denoExtension(file.path);
      if (extension === undefined || file.bytes !== undefined) continue;
      const result = await runCommand('deno', ['fmt', ...place.flags, '--ext', extension, '-'], {
        cwd: place.cwd,
        input: file.contents,
        signal,
        env: { NO_COLOR: '1' },
      });
      if (result.code === 0) out[index] = { ...file, contents: result.stdout };
      else if (result.code === COMMAND_NOT_FOUND) stopped = '`deno` is not on PATH';
      else if (!signal.aborted) {
        const reason = result.stderr.split('\n').find((line) => line.trim() !== '') ?? '';
        report(`Left ${file.path} as rendered: deno fmt could not format it (${reason.trim()}).`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, files.length) }, work));
  if (host.interrupt?.aborted === true) return out;
  if (deadline.aborted) stopped = `deno fmt took longer than ${TIMEOUT_MS / 1000} s`;
  if (stopped !== undefined)
    report(`Files are written as rendered: ${stopped}. Run \`deno fmt\` in the project.`);
  return out;
}
