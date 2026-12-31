import { runCli } from '../../src/cli.ts';
import { createFakeFs, type FakeFs } from './fake-fs.ts';

/** A project scaffolded in memory, and the commands run in it. */
export interface CliProject {
  readonly fs: FakeFs;
  /** Runs `setu <args>` in the project and returns its exit code. */
  run(...args: readonly string[]): Promise<number>;
  /** Reads a project file. */
  read(path: string): string;
  /** Everything the last command printed, on both streams. */
  output(): string;
}

/** Scaffolds `/work/shop` with `setu new` and the given flags. */
export async function cliProject(...flags: readonly string[]): Promise<CliProject> {
  const fs = createFakeFs();
  let lines: string[] = [];
  const at = async (cwd: string, args: readonly string[]): Promise<number> => {
    lines = [];
    return await runCli(args, {
      fs,
      cwd,
      now: () => 0,
      log: (line) => lines.push(line),
      error: (line) => lines.push(line),
    });
  };
  const code = await at('/work', ['new', 'shop', '--yes', ...flags]);
  if (code !== 0) throw new Error(`setu new failed:\n${lines.join('\n')}`);
  return {
    fs,
    run: (...args) => at('/work/shop', args),
    read: (path) => fs.read(`/work/shop/${path}`),
    output: () => lines.join('\n'),
  };
}
