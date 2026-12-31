/**
 * Constants for the setu CLI tool.
 *
 * @module
 */

import { VERSION } from './version.ts';

/**
 * The CLI's version, re-exported from `src/version.ts` (M111a plan §3.5).
 *
 * One literal rather than a duplicated one, so the release script's version
 * bump is the single source of truth and `--version` can never drift from the
 * published package version. The former `deno.json` JSON import left
 * `rootDir` under the Node build and `deno.json` does not ship in an npm
 * tarball; the literal lives in `version.ts` beside the sources it versions.
 */
export { VERSION };

/**
 * The name of the CLI executable.
 *
 * Deno chooses the installed binary name at install time
 * (`deno install -g -n setu …`), so help text interpolates this constant
 * rather than deriving a name from `argv` — Deno exposes no reliable `argv[0]`.
 */
export const PROGRAM_NAME = 'setu';

/** Maximum length of a generated module's text fields. */
export const MODULE_TEXT_MAX_LENGTH = 200;

/** Exit code for a successful run. */
export const EXIT_OK = 0;

/** Exit code for a runtime error (schematic failed, write failed, gate refused). */
export const EXIT_ERROR = 1;

/** Exit code for a usage error (unknown command, missing argument). */
export const EXIT_USAGE = 2;
/** Conventional exit status for a cooperatively interrupted CLI run (128 + SIGINT). */
export const EXIT_INTERRUPTED = 130;
/** Conventional exit status for a run rolled back by SIGTERM (128 + SIGTERM). */
export const EXIT_TERMINATED = 143;
/** Conventional exit status for a run rolled back by SIGHUP (128 + SIGHUP). */
export const EXIT_HANGUP = 129;

/**
 * The runtime targets `setu new --runtime` accepts.
 *
 * `cloudflare-workers` emits the `export default { fetch }` entry plus a
 * `wrangler.toml` and no `listen`; the other three emit the Hono serve entry.
 */
export const TARGET_RUNTIMES = ['node', 'deno', 'bun', 'cloudflare-workers'] as const;

/** A runtime target accepted by `setu new --runtime`. */
export type TargetRuntime = (typeof TARGET_RUNTIMES)[number];

/**
 * The project templates `setu new --template` accepts.
 *
 * A template selects the plugin set written into the generated
 * `setu.config.ts`. Omitting the flag yields the minimal set (the runtime
 * plugin alone), which is still emitted through the same config seam.
 */
export const TEMPLATES = ['rest', 'microservice', 'class-based', 'full-stack'] as const;

/** A project template accepted by `setu new --template`. */
export type TemplateName = (typeof TEMPLATES)[number];

/**
 * Flags that consume the following token as their value (`--dir /tmp`).
 *
 * Every other flag is boolean. {@linkcode parseArgs} needs this because
 * `--dir /tmp` and `--dry-run generate` are indistinguishable without knowing
 * which flags take a value.
 */
export const VALUE_FLAGS: ReadonlySet<string> = new Set([
  'provider',
  // `setu add audit --storage`.
  'storage',
  'type',
  'adapter',
  'dialect',
  'output',
  'input',
  'factory',
  'type-name',
  // `setu credentials init` (M147).
  'file',
  'key-name',
  'dir',
  'runtime',
  'module',
  'fields',
  'template',
  'example',
  'style',
  'config',
  // `setu client --document <name>`: one named OpenAPI document.
  'document',
  'port',
  'devtool-port',
  'transport',
  'transport-url',
  'broker-url',
  'rpc',
  'redis-client',
  'broker',
  'queue',
  // `setu add session --remember`: the remember-me lifetime, in seconds.
  'remember',
  // `setu add vector-store --dimensions <n>`.
  'dimensions',
  // Redis arm flags (M131a X88-1), named after each plugin's own option.
  'store',
  'lock',
  'backplane',
  'logger',
  'dotenv',
  'depends-on',
  'scope',
  'name',
  // `setu workspace build|deploy` (M122).
  'tag',
  'registry',
  'pull-secret',
  'context',
  'namespace',
  'timeout',
  'build-arg',
  'network',
]);

/**
 * The `setu generate` verb that adds a member to a workspace.
 *
 * Not a schematic name: it is dispatched before the schematic registry, exactly
 * as {@linkcode CUSTOM_SCHEMATIC} is, because adding a member reads the
 * workspace and a schematic is a pure function that performs no I/O.
 *
 * Spelled `app` rather than `service` because `service` is already a schematic
 * (`setu generate service` emits a class), and one word cannot mean two things
 * in the same command.
 */
export const APP_VERB = 'app';

/**
 * The `generate` verb that adds a shared library to a workspace.
 *
 * Spelled as the conventional library-generator verb is. Not a schematic, for
 * the same reason {@linkcode APP_VERB} is not: it reads the workspace manifest and
 * may edit the root's member glob, while a schematic performs no I/O at all.
 */
export const LIBRARY_VERB = 'library';

/**
 * Narrows an arbitrary string to a {@linkcode TargetRuntime}.
 *
 * @param value - The raw `--runtime` flag value
 * @returns True when the value names a supported runtime target
 */
export function isTargetRuntime(value: string): value is TargetRuntime {
  return (TARGET_RUNTIMES as readonly string[]).includes(value);
}

/**
 * The project-root module a scaffolded project exports its application factory
 * from, and that `setu` imports to discover plugin-contributed commands.
 */
export const CONFIG_MODULE = 'setu.config.ts';

/** The factory export {@linkcode CONFIG_MODULE} must provide. */
export const CONFIG_EXPORT = 'createApp';

/**
 * The plugin lists the CLI writes into a project: the export a configuration
 * uses and the specifier it imports the list by. Kept here, where nothing is
 * imported, because both the renderers and the configuration readers need them.
 */
export const GENERATED_PLUGIN_LISTS = {
  /** `src/plugins/index.ts`, kept by `setu generate plugin`. */
  plugins: { name: 'GENERATED_PLUGINS', specifier: './src/plugins/index.ts' },
  /** A workspace member's transport module. */
  transport: { name: 'transportPlugins', specifier: './src/transport/index.ts' },
} as const;

/** The development source list the CLI keeps, refreshed when a plugin is installed. */
export const DEVTOOL_SOURCES_MODULE = 'src/devtool/diagnostics.ts';
