/** The run `setu client` and `setu types` share: one marked file, written or checked. @module */
import { isAbsolute, posix } from 'node:path';

import { denoInstallRefusal } from '../app-loader.ts';
import type { ParsedArgs } from '../args.ts';
import { stringFlag } from '../args.ts';
import {
  EXIT_ERROR,
  EXIT_INTERRUPTED,
  EXIT_OK,
  EXIT_USAGE,
  type TargetRuntime,
} from '../constants.ts';
import {
  assertInsideProject,
  withLineEndsOf,
  type GeneratedFile,
  type ICliFileSystem,
  readExistingText,
  reportDryRunPlan,
  resolveDir,
  withFileTransaction,
  writeFiles,
} from './file-writer.ts';
import { failureMessage } from './filesystem-errors.ts';
import { interruptionMessage, isStartCancelled, throwIfInterrupted } from './interruption.ts';
import { escapeName } from './names.ts';
import { detectProject } from './project-detector.ts';
import { type IProjectLockDependencies, runWithProjectLock } from './project-lock.ts';
import { detectTargetRuntime } from './runtime-detector.ts';
import { type AncestorManifestWarning, refuseSymlinkedMember } from './symlinked-member.ts';

/** External effects both commands read and write through. */
export interface IGeneratedFileDependencies extends IProjectLockDependencies {
  /** The filesystem the project is read and the file written through. */
  readonly fs: ICliFileSystem;
  /** Current directory. */
  readonly cwd: string;
  /** Output sink. */
  readonly log: (message: string) => void;
  /** Error sink. */
  readonly error: (message: string) => void;
  /** Aborts when the run is interrupted. */
  readonly interrupt?: AbortSignal;
  /** Reports skipped ancestor manifests through the current command. */
  readonly warnAboutAncestorManifest: AncestorManifestWarning;
  /**
   * The shell's logical working directory, when it is absolute and resolves to
   * the same place as the physical `cwd`. Used ONLY to refuse a write through a
   * symlinked workspace member; it never authorizes one.
   */
  readonly logicalCwd?: string;
}

/** The project a file is generated for, once every refusal has passed. */
export interface IGeneratedFileTarget {
  /** Absolute project root. */
  readonly dir: string;
  /** Absolute path of the generated file. */
  readonly path: string;
  /** The project's target runtime. */
  readonly runtime: TargetRuntime;
}

/** What differs between the commands. */
export interface IGeneratedFileCommand {
  /** The verb after `setu`, as messages and the project lock name it. */
  readonly name: string;
  /** The exact first line of a file this command owns. */
  readonly marker: string;
  /** Where the file goes without `--output`. */
  readonly defaultOutput: string;
  /** Builds the file. Runs under the project lock, before anything is written. */
  readonly generate: (target: IGeneratedFileTarget) => Promise<GeneratedFile>;
  /**
   * What the project still needs before the file takes effect, or `undefined`.
   * It fails `--check`; a run that writes or plans the file only prints it.
   */
  readonly missingSetup?: (target: IGeneratedFileTarget) => Promise<string | undefined>;
}

/**
 * Reports a flag that has no value, and `--dry-run` given with `--check`.
 *
 * @param args - Parsed arguments after the verb
 * @param valued - The flags that take a value
 * @param error - Error sink
 * @returns Whether a problem was reported
 */
export function reportGeneratedFileUsage(
  args: ParsedArgs,
  valued: readonly string[],
  error: (message: string) => void,
): boolean {
  for (const name of valued) {
    if (
      args.flags[name] !== undefined &&
      (typeof args.flags[name] !== 'string' || args.flags[name] === '')
    ) {
      error(`Option --${name} requires a value.`);
      return true;
    }
  }
  if (args.flags['dry-run'] === true && args.flags.check === true) {
    error('--dry-run and --check cannot be used together.');
    return true;
  }
  return false;
}

/**
 * Generates one managed file and writes it, plans it, or compares it.
 *
 * Reads `--output`, `--dir`, `--dry-run` and `--check`. The path,
 * project and ownership refusals run before `generate`, which starts the project's
 * application; ownership is asked again before the file is written or planned.
 *
 * @param args - Parsed arguments after the verb
 * @param deps - Filesystem, output sinks and the interrupt signal
 * @param command - What the calling command generates
 * @returns 0 for success, 1 for drift or failure, 2 for usage, and the interrupted status
 */
export async function runGeneratedFileCommand(
  args: ParsedArgs,
  deps: IGeneratedFileDependencies,
  command: IGeneratedFileCommand,
): Promise<number> {
  const invocation = `setu ${command.name}`;
  const checking = args.flags.check === true;
  const planning = args.flags['dry-run'] === true;
  const dir = resolveDir(deps.cwd, stringFlag(args.flags, 'dir'));
  // A member reached through a link refuses before anything is planned: the
  // command writes into a member, so a link would put the write in the wrong place.
  const linked = await refuseSymlinkedMember(
    deps.fs,
    deps.logicalCwd,
    stringFlag(args.flags, 'dir'),
    deps.cwd,
    invocation,
    deps.warnAboutAncestorManifest,
  );
  if (linked !== undefined) {
    deps.error(linked);
    return EXIT_ERROR;
  }
  const output = stringFlag(args.flags, 'output') ?? command.defaultOutput;
  if (
    isAbsolute(output) ||
    /^[A-Za-z]:/.test(output) ||
    /[\\]|^\.\.(?:\/|$)/.test(posix.normalize(output)) ||
    !output.endsWith('.ts')
  ) {
    deps.error('--output must be a relative .ts path inside the project.');
    return EXIT_USAGE;
  }
  const path = resolveDir(dir, output);
  try {
    await assertInsideProject(deps.fs, dir, path);
  } catch (cause) {
    deps.error(cause instanceof Error ? cause.message : String(cause));
    return EXIT_ERROR;
  }
  const refuseUnowned = async (): Promise<boolean> => {
    const existing = await readExistingText(deps.fs, path);
    if (existing === undefined || existing.split(/\r\n?|\n/)[0] === command.marker) return false;
    deps.error(
      `${escapeName(output)} was not written by \`${invocation}\`; move it or choose another \`--output\`.`,
    );
    return true;
  };
  // Held over the read of the application too: the file is written from it.
  return await runWithProjectLock(deps, dir, !planning && !checking, command.name, async () => {
    // The write phase below is the only one that writes: an interrupt before it
    // leaves nothing behind, and one inside it reaches the rollback's own
    // message.
    let writing = false;
    try {
      throwIfInterrupted(deps.interrupt);
      const project = await detectProject(deps.fs, dir);
      if (project.kind === 'none') {
        deps.error(
          `${escapeName(dir)} holds no deno.json, deno.jsonc or package.json — run this inside a project, or pass --dir.`,
        );
        return EXIT_ERROR;
      }
      if (project.kind === 'unreadable') {
        deps.error(`Cannot read ${escapeName(project.path)}: ${escapeName(project.reason)}`);
        return EXIT_ERROR;
      }
      if (project.kind === 'workspace-root') {
        deps.error(`Run \`${invocation}\` in a member, or pass \`--dir <member>\`.`);
        return EXIT_ERROR;
      }
      // Generation imports the project's own packages on every path, so an uninstalled
      // Deno project is refused here too, not only by the boot path. Deno projects only:
      // Workers installs and resolves its packages through package.json and npm.
      const runtime = await detectTargetRuntime(deps.fs, dir);
      const refusal = runtime === 'deno' ? await denoInstallRefusal(deps.fs, dir) : undefined;
      if (refusal !== undefined) {
        deps.error(refusal);
        return EXIT_ERROR;
      }
      if (!checking && (await refuseUnowned())) return EXIT_ERROR;
      const target = { dir, path, runtime };
      const file = await command.generate(target);
      throwIfInterrupted(deps.interrupt);
      const setup = await command.missingSetup?.(target);
      if (setup !== undefined && checking) deps.error(setup);
      if (checking) {
        const existing = await readExistingText(deps.fs, path);
        if (existing === undefined) {
          deps.error(`${escapeName(output)} does not exist; run \`${invocation}\`.`);
          return EXIT_ERROR;
        }
        const contents = withLineEndsOf(existing, file.contents);
        if (existing !== contents) {
          // Retain terminators so an EOL-only change still differs on its own line.
          const before = existing.split(/(?<=\n)|(?<=\r)(?!\n)/);
          const after = contents.split(/(?<=\n)|(?<=\r)(?!\n)/);
          let line = 0;
          while (before[line] === after[line]) line++;
          deps.error(
            `${escapeName(output)} is out of date; run \`${invocation}\` (first differing line ${line + 1}).`,
          );
          return EXIT_ERROR;
        }
        deps.log(`${escapeName(output)} is up to date`);
        return setup === undefined ? EXIT_OK : EXIT_ERROR;
      }
      // Asked again: the application ran in between and may have written this path.
      if (await refuseUnowned()) return EXIT_ERROR;
      if (planning) {
        const planned = await reportDryRunPlan(deps, [file], dir);
        if (setup !== undefined) deps.log(setup);
        return planned;
      }
      writing = true;
      const outcomes = await withFileTransaction(
        deps.fs,
        (fs) =>
          writeFiles(fs, [file], {
            root: dir,
            ...(deps.interrupt === undefined ? {} : { signal: deps.interrupt }),
          }),
        deps.interrupt,
      );
      for (const outcome of outcomes) deps.log(`${outcome.outcome} ${escapeName(outcome.path)}`);
      if (setup !== undefined) deps.log(setup);
      return EXIT_OK;
    } catch (cause) {
      const interrupted = interruptionMessage(cause);
      if (
        interrupted !== undefined ||
        (isStartCancelled(cause) && deps.interrupt?.aborted === true)
      ) {
        // Inside the write phase the rollback already restored what was written,
        // so its message stands; before it — or on a start OUR signal cancelled —
        // nothing was written, and the rollback message would claim otherwise. A
        // cancelled start no signal caused is a boot failure, not an interrupt.
        deps.error(
          writing && interrupted !== undefined ? interrupted : 'Interrupted; nothing was written.',
        );
        return EXIT_INTERRUPTED;
      }
      deps.error(failureMessage(cause));
      return EXIT_ERROR;
    }
  });
}
