/** Generates the application's route names for `urlFor` and `methodFor`. @module */
import type { ParsedArgs } from '../args.ts';
import { stringFlag } from '../args.ts';
import type { ClientPackageLoader } from '../client/generate.ts';
import { EXIT_OK, EXIT_USAGE } from '../constants.ts';
import { type CommonDeclarationsReader, missingRouteTypes } from '../types/installed-common.ts';
import { readDenoEntry } from '../types/deno-entry.ts';
import { generateTypesFile, TYPES_MARKER } from '../types/render.ts';
import {
  type IGeneratedFileDependencies,
  reportGeneratedFileUsage,
  runGeneratedFileCommand,
} from '../utils/generated-file-command.ts';
import { type PluginCommandDependencies, withStartedApp } from './plugin-commands.ts';

/** External effects and the installed-package loading seams. */
export interface ITypesCommandDependencies
  extends PluginCommandDependencies, IGeneratedFileDependencies {
  /** The filesystem the project is read and the file written through. */
  readonly fs: IGeneratedFileDependencies['fs'];
  readonly importFromProject?: ClientPackageLoader;
  readonly readCommonDeclarations?: CommonDeclarationsReader;
}

/**
 * Runs `setu types`: starts the application, reads its named routes and writes them as types.
 *
 * @param args - Parsed arguments after the verb
 * @param deps - Filesystem, project loaders and output sinks
 * @returns 0 for success, 1 for drift or failure, 2 for usage, and the interrupted status
 */
export async function runTypesCommand(
  args: ParsedArgs,
  deps: ITypesCommandDependencies,
): Promise<number> {
  if (args.flags.help === true || args.flags.h === true) {
    deps.log(
      'Usage: setu types [--output <path>] [--dir <path>] [--config <path>] [--dry-run] [--check]',
    );
    deps.log('  Starts the application without a port, so its startup hooks run.');
    deps.log('  --output <path>    Write inside the project (default src/setu-types.ts)');
    deps.log('  --dir <path>       Target project instead of the CWD');
    deps.log('  --config <path>    Application module instead of setu.config.ts');
    deps.log('  --dry-run          Print the write plan, write nothing');
    deps.log('  --check            Check drift, write nothing');
    return EXIT_OK;
  }
  if (reportGeneratedFileUsage(args, ['output', 'dir', 'config'], deps.error)) return EXIT_USAGE;
  return await runGeneratedFileCommand(args, deps, {
    name: 'types',
    marker: TYPES_MARKER,
    defaultOutput: 'src/setu-types.ts',
    generate: async ({ dir, path, runtime }) => {
      const refusal = await missingRouteTypes(dir, deps.readCommonDeclarations);
      if (refusal !== undefined) throw new Error(refusal);
      const routes = await withStartedApp(
        deps,
        dir,
        stringFlag(args.flags, 'config'),
        'types',
        (app) => app.router.listRoutes(),
      );
      return await generateTypesFile(
        routes,
        runtime,
        dir,
        path,
        deps.error,
        deps.importFromProject,
      );
    },
    missingSetup: async ({ dir, path, runtime }) => {
      if (runtime !== 'deno') return undefined;
      const entry = await readDenoEntry(deps.fs, dir, path);
      return entry.kind === 'listed' ? undefined : entry.message;
    },
  });
}
