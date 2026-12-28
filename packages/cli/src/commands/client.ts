/** Generates a typed client or checks its drift without writing. @module */
import type { ParsedArgs } from '../args.ts';
import { stringFlag } from '../args.ts';
import { EXIT_OK, EXIT_USAGE } from '../constants.ts';
import { readClientDocument, type IClientDocumentDependencies } from '../client/document-source.ts';
import { CLIENT_MARKER, generateClientFile, type ClientPackageLoader } from '../client/generate.ts';
import {
  type IGeneratedFileDependencies,
  reportGeneratedFileUsage,
  runGeneratedFileCommand,
} from '../utils/generated-file-command.ts';

/** External effects and the installed-package loading seam. */
export interface IClientCommandDependencies
  extends IClientDocumentDependencies, IGeneratedFileDependencies {
  /** The filesystem the project is read and the client written through. */
  readonly fs: IClientDocumentDependencies['fs'];
  readonly importFromProject?: ClientPackageLoader;
}

/**
 * Runs setu client with the same generation path for writes and read-only checks.
 * @param args - Parsed arguments after the verb
 * @param deps - Filesystem, project loaders and output sinks
 * @returns 0 for success, 1 for drift or failure, 2 for usage, and 130 (SIGINT), 143 (SIGTERM) or 129 (SIGHUP) for interruption
 */
export async function runClientCommand(
  args: ParsedArgs,
  deps: IClientCommandDependencies,
): Promise<number> {
  if (args.flags.help === true || args.flags.h === true) {
    deps.log(
      'Usage: setu client [--output <path>] [--input <file|url>] [--document <name>] [--factory <name>] [--type-name <name>] [--dir <path>] [--config <path>] [--dry-run] [--check]',
    );
    deps.log('  --output <path>    Write inside the project (default src/clientsdk/api.ts)');
    deps.log('  --input <file|url> Read JSON instead of booting the app');
    deps.log('  --document <name>  Read one named OpenAPI document instead of the whole spec');
    deps.log('  --factory <name>   Factory name (default createApi)');
    deps.log('  --type-name <name> Client interface name (default Api)');
    deps.log('  --dir <path>       Target project instead of the CWD');
    deps.log('  --config <path>    Application module instead of setu.config.ts');
    deps.log('  --dry-run          Print the write plan, write nothing');
    deps.log('  --check            Check drift, write nothing');
    return EXIT_OK;
  }
  const valued = ['output', 'input', 'document', 'factory', 'type-name', 'dir', 'config'];
  if (reportGeneratedFileUsage(args, valued, deps.error)) return EXIT_USAGE;
  for (const name of ['factory', 'type-name']) {
    const value = stringFlag(args.flags, name);
    if (value !== undefined && !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(value)) {
      deps.error(`Option --${name} must be a TypeScript identifier.`);
      return EXIT_USAGE;
    }
  }
  const input = stringFlag(args.flags, 'input');
  const config = stringFlag(args.flags, 'config');
  if (input !== undefined && config !== undefined) {
    deps.error('--config cannot be used with --input.');
    return EXIT_USAGE;
  }
  const documentName = stringFlag(args.flags, 'document');
  if (documentName !== undefined && input !== undefined) {
    deps.error('--document cannot be used with --input.');
    return EXIT_USAGE;
  }
  if (
    input !== undefined &&
    /^[A-Za-z][A-Za-z0-9+.-]*:/.test(input) &&
    !/^https?:\/\//.test(input)
  ) {
    deps.error('--input accepts HTTP(S) URLs or JSON files; other URL schemes are not supported.');
    return EXIT_USAGE;
  }
  return await runGeneratedFileCommand(args, deps, {
    name: 'client',
    marker: CLIENT_MARKER,
    defaultOutput: 'src/clientsdk/api.ts',
    generate: async ({ dir, path, runtime }) => {
      const document = await readClientDocument(deps, dir, config, input, documentName);
      const factoryName = stringFlag(args.flags, 'factory');
      const apiTypeName = stringFlag(args.flags, 'type-name');
      return await generateClientFile(
        document,
        {
          ...(factoryName === undefined ? {} : { factoryName }),
          ...(apiTypeName === undefined ? {} : { apiTypeName }),
        },
        runtime,
        dir,
        path,
        deps.error,
        deps.importFromProject,
      );
    },
  });
}
