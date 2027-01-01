/** Dotenv flag validation shared by project and workspace-member scaffolding. */
import { ENV_TEST_FILE, isEnvTestPath } from './env-test-file.ts';

/**
 * Renders the ConfigPlugin option literal for a generated dotenv path.
 *
 * One renderer, because a generated project reaches ConfigPlugin two ways — a
 * plugin wiring in the plugin list, and the `config` arm of a starter factory —
 * and the two disagreeing about `envFileOptional` would make the same project
 * boot from one template and not the other.
 *
 * `envFileOptional` is not a nicety. The emitted dotenv file is gitignored, so
 * it exists only on the machine that ran `setu new`; without this the project
 * throws at `ConfigPlugin.register` on every fresh clone, in CI, and inside a
 * container built from the repository.
 *
 * @param envFilePath - The project-relative dotenv path
 * @returns The option literal, without any enclosing braces of its own
 */
export function renderConfigOptions(envFilePath: string): string {
  return `{ envFilePath: '${envFilePath}', envFileOptional: true }`;
}

/**
 * Whether the generated container rules keep a dotenv file out of an image.
 *
 * The generated `.dockerignore` covers exactly `.env` and `.env.*` names. It
 * additionally KEEPS `.env.example` (it is committed and meant to be visible),
 * so this returns `false` for it — not because it is a secret, but because the
 * generic dotenv rules deliberately exclude it from what they match.
 *
 * A custom `--dotenv` name such as `local.env` or `secrets` is not covered and
 * must be added to `.dockerignore` by hand.
 *
 * @param name - The final path segment of a dotenv file
 * @returns Whether `.env`/`.env.*` rules match it
 */
export function isCoveredDotenvName(name: string): boolean {
  return (
    name === '.env' ||
    (name.startsWith('.env.') && name.length > '.env.'.length && name !== '.env.example')
  );
}

/**
 * The dotenv files a Node project loads, the strongest first.
 *
 * A project that loads `.env` alone also loads `.env.local`, whose values win, so one
 * machine can differ without changing `.env`. A project that names other files loads
 * exactly those. The start scripts, the devtool script, plugin commands and the
 * configuration of the database tools all ask here, so they agree on the files.
 *
 * @param paths - The files the configuration declares, in ConfigPlugin's order
 * @returns The files to load, an earlier one overriding a later one
 * @since 0.15.0
 */
export function nodeDotenvFiles(paths: readonly string[] = ['.env']): readonly string[] {
  return paths.length === 1 && paths[0] === '.env' ? ['.env.local', '.env'] : paths;
}

/**
 * The Node flags that load those files. Node lets a later flag win, so the order is reversed.
 *
 * @param paths - The files the configuration declares, in ConfigPlugin's order
 * @returns One flag per file, each with its trailing space
 * @since 0.15.0
 */
export function nodeDotenvFlags(paths?: readonly string[]): string {
  return nodeDotenvFiles(paths)
    .toReversed()
    .map((file) => `--env-file-if-exists=${file} `)
    .join('');
}

/** A parsed environment-file path. */
export type EnvFilePathResult =
  { readonly ok: true; readonly path?: string } | { readonly ok: false; readonly message: string };

/** Reads a relative environment-file path without permitting a project escape. */
export function readEnvFilePath(
  value: string | boolean | readonly string[] | undefined,
): EnvFilePathResult {
  if (value === undefined) return { ok: true };
  if (typeof value !== 'string' || value === '') {
    return { ok: false, message: '--dotenv needs a relative path.' };
  }
  if (
    value.startsWith('/') ||
    value
      .split('/')
      .some(
        (part) => part === '' || part === '.' || part === '..' || !/^[A-Za-z0-9._-]+$/.test(part),
      )
  ) {
    return {
      ok: false,
      message: '--dotenv must be a relative path inside the generated project.',
    };
  }
  // The CLI writes `<path>.example` as the committed example beside the file,
  // and every ignore file it writes re-includes `*.example`, so a dotenv file
  // whose own name ends in `.example` would be committed and copied into images.
  // Case-insensitive: macOS and Windows filesystems (and Git's core.ignorecase)
  // treat `.env.EXAMPLE` as the committed `.env.example`.
  if (/\.example$/i.test(value)) {
    return {
      ok: false,
      message:
        '--dotenv must not end in .example: that name is the committed example the CLI writes beside it.',
    };
  }
  return { ok: true, path: value };
}

/**
 * Reads the `--dotenv` flag, whose file a new project will load everywhere.
 *
 * {@linkcode readEnvFilePath} also reads existing configurations, which may name
 * any file; only the flag refuses `.env.test`, because the CLI commits that one.
 *
 * @param value - The flag's value
 * @returns The path, or why it is refused
 */
export function readDotenvFlag(
  value: string | boolean | readonly string[] | undefined,
): EnvFilePathResult {
  const read = readEnvFilePath(value);
  return read.ok && read.path !== undefined && isEnvTestPath(read.path)
    ? {
        ok: false,
        message: `--dotenv must not be ${ENV_TEST_FILE}: that file is committed, with secrets for the tests only.`,
      }
    : read;
}

/**
 * The dotenv file the CLI may write a project's own values in.
 *
 * It is the last one listed, because ConfigPlugin lets an earlier file override a
 * later one, so a value written there never shadows one the developer set. A
 * `.env.test` is skipped wherever it stands: the CLI's own is committed.
 *
 * @param paths - The dotenv files a configuration lists
 * @returns The file, or undefined when only `.env.test` is listed
 */
export function localDotenvPath(paths: readonly string[]): string | undefined {
  return paths.filter((path) => !isEnvTestPath(path)).at(-1);
}
