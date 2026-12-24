/**
 * Zero-dependency argument parser for the setu CLI.
 *
 * Handles positionals, boolean flags, `--key=value`, `--key value` for the
 * declared value-taking flags, and the `--` terminator.
 *
 * @module
 */

import { VALUE_FLAGS } from './constants.ts';

/**
 * Parsed command-line arguments.
 */
export interface ParsedArgs {
  /** The positional arguments, in order (command, subcommand, name, …). */
  readonly positionals: readonly string[];
  /** Flag values: `true` for boolean flags, the string for valued flags. */
  readonly flags: Readonly<Record<string, string | boolean | readonly string[]>>;
}

/** Flags whose every occurrence is kept, in order. */
const REPEATABLE_FLAGS: ReadonlySet<string> = new Set(['depends-on', 'build-arg', 'pull-secret']);

/**
 * Parse a command-line argument array into positionals and flags.
 *
 * Supports:
 * - Positional arguments anywhere, and everything after `--`
 * - Boolean flags (`--dry-run`, `-h`)
 * - `--key=value` (and `-k=value`)
 * - `--key value` for the flags named in {@linkcode VALUE_FLAGS}
 *
 * A valued flag at the end of argv, followed by another flag, or given an empty
 * token as its value, is recorded as the boolean `true` (the same as `--key=`).
 * The built-in dispatcher gate in `cli.ts` refuses those missing values before
 * invoking a command.
 *
 * @param argv - The argument array (e.g. `process.argv.slice(2)`)
 * @param valueFlags - Flags whose value is the next token; defaults to {@linkcode VALUE_FLAGS}
 * @returns The parsed positionals and flags
 */
export function parseArgs(
  argv: readonly string[],
  valueFlags: ReadonlySet<string> = VALUE_FLAGS,
): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean | readonly string[]> = {};
  // Flag names are user-controlled. A null prototype ensures `--__proto__`
  // becomes an ordinary own property, so dispatcher validation cannot lose it
  // through Object.prototype's legacy setter.
  Object.setPrototypeOf(flags, null);

  const setFlag = (key: string, value: string | boolean): void => {
    // Dependencies are intentionally repeatable: a service can wait on more
    // than one sibling, and collapsing a repeated flag would silently discard
    // a startup edge. So is `--build-arg` (M122), one per image build argument.
    // All other flags retain their established last-value wins behavior.
    if (!REPEATABLE_FLAGS.has(key)) {
      flags[key] = value;
      return;
    }
    const existing = flags[key];
    if (existing === undefined) {
      flags[key] = value;
    } else if (existing === true) {
      // A repeat whose earlier occurrence had no value stays `true`, so the
      // command still refuses the missing value instead of using a later one.
    } else if (Array.isArray(existing)) {
      flags[key] = typeof value === 'string' ? [...existing, value] : value;
    } else {
      flags[key] =
        typeof existing === 'string' && typeof value === 'string' ? [existing, value] : value;
    }
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];

    if (arg === '--') {
      // Everything after the terminator is positional, flag-looking or not.
      positionals.push(...argv.slice(i + 1));
      break;
    }

    if (!arg.startsWith('-') || arg === '-') {
      positionals.push(arg);
      continue;
    }

    const body = arg.startsWith('--') ? arg.slice(2) : arg.slice(1);

    if (body.includes('=')) {
      const eq = body.indexOf('=');
      const key = body.slice(0, eq);
      const value = body.slice(eq + 1);
      setFlag(key, value === '' ? true : value);
      continue;
    }

    // `--dir /tmp`: consume the next token when this flag takes a value and
    // the next token is not itself a flag.
    const next = argv[i + 1];
    if (valueFlags.has(body) && next !== undefined && next !== '--' && !next.startsWith('-')) {
      // An empty next token is a missing value, exactly as `--key=` is: it is
      // consumed, and recorded as `true` so the dispatcher refuses it by name
      // instead of handing a command the empty string.
      setFlag(body, next === '' ? true : next);
      i++;
      continue;
    }

    setFlag(body, true);
  }

  return {
    positionals: Object.freeze(positionals) as readonly string[],
    flags: Object.freeze(flags),
  };
}

/**
 * Reads a flag that must carry a string value.
 *
 * @param flags - The parsed flag record
 * @param name - The flag name
 * @returns The string value, or undefined when absent or supplied as a boolean
 */
export function stringFlag(
  flags: Readonly<Record<string, string | boolean | readonly string[]>>,
  name: string,
): string | undefined {
  const value = flags[name];
  return typeof value === 'string' ? value : undefined;
}

/**
 * Reads every value given to a repeatable string flag.
 *
 * @param flags - The parsed flag record
 * @param name - The repeatable flag name
 * @returns Each supplied string, or undefined when the flag is absent or malformed
 */
export function stringFlags(
  flags: Readonly<Record<string, string | boolean | readonly string[]>>,
  name: string,
): readonly string[] | undefined {
  const value = flags[name];
  if (typeof value === 'string') return [value];
  if (Array.isArray(value) && value.every((entry): entry is string => typeof entry === 'string')) {
    return value;
  }
  return undefined;
}
