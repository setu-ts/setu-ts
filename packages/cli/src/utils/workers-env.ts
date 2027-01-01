/** What a Workers project declares for its `env`, for a boot outside `wrangler`. @module */
import { parseEnv, splitWorkerEnv, type IFileSystem } from '@setu-ts/common';
import { parse, type TomlError } from 'smol-toml';
import { readBarrel } from '../diagnostics/barrel-drift.ts';
import { joinPath } from './file-writer.ts';

/** The names and values a Worker's `env` holds. */
export interface WorkersEnv {
  /** Binding names: KV, R2, D1, queues, services, Durable Objects and the rest. */
  readonly bindings: readonly string[];
  /** The names among `bindings` that are KV namespaces; absent when there are none. */
  readonly kvBindings?: readonly string[];
  /** `[vars]` with the types of the file, overridden by `.dev.vars` as `wrangler dev` does. */
  readonly variables: Readonly<Record<string, unknown>>;
}

/** The tables in a TOML value: itself, or the ones in an array. */
function tables(value: unknown): readonly Readonly<Record<string, unknown>>[] {
  if (Array.isArray(value)) return value.flatMap(tables);
  return typeof value === 'object' && value !== null ? [value as Record<string, unknown>] : [];
}

/** The texts stored under one key of each table. */
function textsOf(value: unknown, key: string): readonly string[] {
  return tables(value).flatMap((table) => {
    const text = table[key];
    return typeof text === 'string' && text !== '' ? [text] : [];
  });
}

/** Every `binding = "NAME"` in a value, at any depth. */
function bindingsIn(value: unknown): readonly string[] {
  return tables(value).flatMap((table) => [
    ...textsOf(table, 'binding'),
    ...Object.values(table).flatMap(bindingsIn),
  ]);
}

/**
 * Reads the names a `wrangler.toml` declares for the top-level environment.
 *
 * `binding` names a binding in any table, and `name` does among the Durable Object and e-mail
 * bindings. Every value of `vars` is read with its type; a TOML date is left
 * out, as wrangler refuses one. A named environment (`[env.<name>]`) is another
 * deployment and is left out.
 *
 * @param source - The file's text
 * @returns The binding names and the variables
 * @throws {TomlError} When the text is not valid TOML
 */
export function readWranglerEnv(source: string): WorkersEnv {
  const { vars, ...settings } = parse(source);
  delete settings['env'];
  const bindings = new Set([
    ...bindingsIn(settings),
    ...tables(settings['durable_objects']).flatMap(({ bindings: list }) => textsOf(list, 'name')),
    ...textsOf(settings['send_email'], 'name'),
  ]);
  const variables = tables(vars)
    .flatMap((table) => Object.entries(table))
    .filter((entry): entry is [string, unknown] => !(entry[1] instanceof Date));
  const kvBindings = [...new Set(textsOf(settings['kv_namespaces'], 'binding'))];
  return {
    bindings: [...bindings],
    ...(kvBindings.length === 0 ? {} : { kvBindings }),
    variables: Object.fromEntries(variables),
  };
}

/** Why a `wrangler.toml` could not be parsed: where, and the first line of the message. */
function parseFailure({ line, message }: TomlError): string {
  return `line ${line}: ${message.split('\n')[0]}`;
}

/**
 * Reads what a project declares for its Worker's `env`.
 *
 * @param fs - The CLI's filesystem
 * @param dir - The project root (absolute)
 * @param warn - Receives the reason when `wrangler.toml` is not valid TOML
 * @returns The declared names; empty for a project without `wrangler.toml`
 */
export async function readWorkersEnv(
  fs: IFileSystem,
  dir: string,
  warn: (line: string) => void,
): Promise<WorkersEnv> {
  const config = await readBarrel(fs, dir, joinPath(dir, 'wrangler.toml'));
  if (config.kind !== 'source') return { bindings: [], variables: {} };
  let declared: WorkersEnv = { bindings: [], variables: {} };
  try {
    declared = readWranglerEnv(config.source);
  } catch (error) {
    warn(
      `Warning: wrangler.toml could not be read (${parseFailure(error as TomlError)}). The application starts without the bindings and variables it declares.`,
    );
  }
  const local = await readBarrel(fs, dir, joinPath(dir, '.dev.vars'));
  if (local.kind !== 'source') return declared;
  try {
    return { ...declared, variables: { ...declared.variables, ...parseEnv(local.source) } };
  } catch {
    // wrangler reads a file this parser refuses; the names it declares stay unknown here.
    return declared;
  }
}

/**
 * Puts the declared variables into the booting process's environment.
 *
 * A Workers project's variables reach the Worker through `env`, but the CLI
 * boots the application on Node, where `RuntimePlugin` reads the ambient
 * process environment and ignores the `env` option. Assigning the declared
 * values there is what makes a plugin that resolves a secret from the
 * environment see what `wrangler dev` would hand the Worker. A variable the
 * environment already holds is never overwritten: the shell wins, as it does
 * over every dotenv file.
 *
 * @param variables - The variables `readWorkersEnv` declared
 * @param env - The environment record the values land in; defaults to `process.env`
 * @since 0.15.0
 */
export function applyWorkersVariables(
  variables: Readonly<Record<string, unknown>>,
  env: Record<string, string | undefined> = process.env,
): void {
  // The one reader that decides what a Worker variable's text is, so a number,
  // a boolean or a JSON-shaped value lands as the platform itself would show it.
  const { vars } = splitWorkerEnv(variables);
  for (const [name, value] of Object.entries(vars)) {
    if (env[name] !== undefined) continue;
    env[name] = value;
  }
}
