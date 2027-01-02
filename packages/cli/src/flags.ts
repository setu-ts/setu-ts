/**
 * The per-command flag inventory and the unknown-option refusal.
 *
 * [`parseArgs`](./args.ts) collects every `--flag` into a record and never
 * consults the valid names — [`VALUE_FLAGS`](./constants.ts) only marks which
 * flags consume the following token, it is NOT an allowlist. A typo therefore
 * used to be silently ignored: `setu new app --dry-run --templat rest`
 * scaffolded the minimal project with exit 0 and no warning, and a bare
 * `--totally-bogus-flag` was swallowed the same way.
 *
 * The positional twin lives here too: `new` read one name and `generate` read
 * at most a schematic and a name, silently dropping the rest — `setu new app
 * extra junk` scaffolded `app` and reported success — and the zero-positional
 * commands (`adopt`, `workspace ports`, `commands`, `help`) dropped everything.
 * The inventory carries each command's positional contract and the dispatcher
 * refuses an over-arity invocation the same way: exit 2, message on the error
 * sink, nothing written or created, before any command body runs.
 *
 * This module owns the inventory — what each command's `--help` text documents,
 * plus the flags a command deliberately READS in order to refuse with specific
 * guidance — and the refusals that run in the dispatcher before any command
 * body. The plugin-command arm's check lives in `dispatchPluginCommand`
 * ([`plugin-commands.ts`](./commands/plugin-commands.ts)), which refuses an
 * unknown flag after the config module is confirmed and BEFORE the application
 * is loaded and started — a typo'd flag never boots the project.
 *
 * Nothing here is exported from `src/index.ts`: this is internal dispatcher
 * machinery, read by [`cli.ts`](./cli.ts),
 * [`plugin-commands.ts`](./commands/plugin-commands.ts), and the committed
 * help↔inventory gate in `test/unit/flags.test.ts`.
 *
 * @module
 */

import { EXIT_USAGE, PROGRAM_NAME, VALUE_FLAGS } from './constants.ts';
import { escapeName } from './utils/names.ts';

/** Every top-level built-in dispatched by cli.ts, including its aliases. */
export const BUILT_IN_COMMANDS: ReadonlySet<string> = new Set([
  'new',
  'n',
  'generate',
  'g',
  'add',
  'build',
  'check',
  'client',
  'types',
  'credentials',
  'sync',
  'agents',
  'devtool',
  'adopt',
  'workspace',
  'commands',
  'help',
]);

/**
 * The flags every built-in command answers to, each handled inside the command
 * itself (`--help` is never an error in any of them).
 *
 * `version`/`v` are deliberately absent: `runCli` consumes them before
 * dispatch — `setu new app --version` prints the version — so they can never
 * reach this check.
 */
const GLOBAL_FLAGS: readonly string[] = ['help', 'h'];

/**
 * The flags a plugin-registered command may carry: exactly what its dispatcher
 * consumes (`--dir`, `--config`) and nothing more.
 *
 * A plugin command cannot read any other flag today — `CliCommandHandler` is
 * `(args: readonly string[]) => …` in `@setu-ts/common`, and
 * `dispatchPluginCommand` calls `match.handler(args.positionals)` — so refusing
 * the rest is pure typo protection with zero breakage. There is no `--help`
 * handling for plugin commands either, so unlike the built-ins the global help
 * flags are not in this set.
 */
export const PLUGIN_COMMAND_FLAGS: readonly string[] = ['dir', 'config'];

/**
 * One built-in command's positional contract: the arguments it consumes after
 * its fixed words (the verb and any subcommand word), and what they are for
 * the refusal message.
 */
export interface ICommandPositionals {
  /**
   * Leading positionals that are part of the command's own shape — the verb,
   * plus the subcommand word when the command has one (`generate app`).
   * Counted against the FULL positional array, the way `runCli` sees it.
   */
  readonly fixed: number;
  /** How many arguments the command consumes after those. */
  readonly taken: number;
  /** What the consumed arguments are, phrased with their count. */
  readonly noun: string;
}

/** One built-in command's flag and positional inventory. */
export interface ICommandFlagSpec {
  /** How the command reads in refusal messages (`new`, `generate app`). */
  readonly label: string;
  /** Every flag name the invocation may carry — the strict allowlist. */
  readonly allowed: readonly string[];
  /**
   * The flags the command's own `--help` text presents as options, the global
   * help flags excepted. The help↔inventory gate in `test/unit/flags.test.ts`
   * asserts the rendered help text against exactly this set in BOTH directions.
   * Empty for entries with no `--help` surface of their own (`setu commands`,
   * `setu help`, and the non-`ports` `workspace` arm, which prints the
   * `ports` usage).
   */
  readonly documented: readonly string[];
  /**
   * The positional contract, refused beside the flag check. Absent where the
   * command already refuses every over-arity input itself: `add` names its
   * own extras (X18-1), and the non-`ports` `workspace` arm refuses every
   * subcommand but `ports`. A plugin command's positionals are its handler's
   * input and are never checked here.
   */
  readonly positionals?: ICommandPositionals;
}

function spec(
  label: string,
  documented: readonly string[],
  recognizedRefusals: readonly string[] = [],
  positionals?: ICommandPositionals,
): ICommandFlagSpec {
  return {
    label,
    allowed: [...GLOBAL_FLAGS, ...documented, ...recognizedRefusals],
    documented,
    // Omitted rather than passed as `undefined`: exactOptionalPropertyTypes.
    ...(positionals === undefined ? {} : { positionals }),
  };
}

/** `setu new`: everything `--help` documents, plus the M65 named refusals. */
const NEW: ICommandFlagSpec = spec(
  'new',
  [
    'template',
    'example',
    'style',
    'runtime',
    'dotenv',
    'workspace',
    'port',
    'devtool',
    'devtool-port',
    'broker-url',
    'redis-client',
    'broker',
    'queue',
    'logger',
    'yes',
    'y',
    'dir',
    'dry-run',
    'agents',
  ],
  // Read ONLY to be refused with their own guidance: `--di` points at
  // `--template class-based` (M65), `--depends-on` and `--rpc` point at
  // `generate app`, and `--transport`/`--transport-url` name what replaced them (M138).
  ['di', 'depends-on', 'rpc', 'transport', 'transport-url'],
  // `new <project-name>`: one name, exactly. Extras used to be dropped.
  { fixed: 1, taken: 1, noun: 'one project name' },
);

/** `setu generate` for a schematic: the schematic word plus one name. */
const GENERATE: ICommandFlagSpec = spec(
  'generate',
  ['dir', 'dry-run', 'runtime', 'module', 'adopt-controllers', 'page', 'api', 'fields', 'yes', 'y'],
  [],
  {
    fixed: 2,
    taken: 1,
    noun: 'one name',
  },
);

/** `setu generate custom <schematic-name> <name>`: two names after the verb. */
const GENERATE_CUSTOM: ICommandFlagSpec = spec(
  'generate custom',
  ['dir', 'dry-run', 'runtime', 'yes', 'y'],
  [],
  { fixed: 2, taken: 2, noun: 'two names: the custom schematic and the artifact name' },
);

/** `setu generate app`: the workspace-member flags, plus the named refusals. */
const GENERATE_APP: ICommandFlagSpec = spec(
  'generate app',
  [
    'template',
    'style',
    'logger',
    'port',
    'devtool',
    'devtool-port',
    'dotenv',
    'depends-on',
    'rpc',
    'dir',
    'dry-run',
    'yes',
    'y',
  ],
  // Read ONLY to be refused with their own guidance: the broker/client flags
  // name the workspace-wide alternative, `--runtime` names the workspace's own
  // toolchain when it disagrees, and `--di` goes through `resolveTemplateChoice`.
  ['transport', 'transport-url', 'broker', 'broker-url', 'queue', 'redis-client', 'runtime', 'di'],
  { fixed: 2, taken: 1, noun: 'one member name' },
);

/** `setu generate library`. */
const GENERATE_LIBRARY: ICommandFlagSpec = spec(
  'generate library',
  ['scope', 'dir', 'dry-run', 'yes', 'y'],
  [],
  { fixed: 2, taken: 1, noun: 'one library name' },
);

/**
 * `setu add <plugin>` carries no positional contract here ON PURPOSE: the
 * command refuses its own extras with X18-1's wording (`setu add takes one
 * package; got 3. Run it once per package.`), and this check must not preempt
 * that message with a second way of saying the same thing.
 */
const ADD: ICommandFlagSpec = spec('add', [
  'plugin-only',
  'provider',
  'storage',
  'type',
  'adapter',
  'dialect',
  'yes',
  'y',
  'dir',
  'dry-run',
  'broker',
  'queue',
  'store',
  'lock',
  'backplane',
  'redis-client',
  'module',
  // The two account-flow choices.
  'signed-values',
  'remember',
  'dimensions',
  // The ready-made sign-in of the full-stack template.
  'sign-in',
]);

/** Opt-in agent brief creation and read-only freshness checking. */
const AGENTS: ICommandFlagSpec = spec('agents', ['check', 'strict', 'dir', 'dry-run'], [], {
  fixed: 1,
  taken: 0,
  noun: 'no arguments',
});

const BUILD: ICommandFlagSpec = spec('build', ['dir', 'dry-run'], [], {
  fixed: 1,
  taken: 0,
  noun: 'no arguments',
});

const CHECK: ICommandFlagSpec = spec('check', ['dir', 'strict', 'no-silence', 'json'], [], {
  fixed: 1,
  taken: 0,
  noun: 'no arguments',
});
const CLIENT: ICommandFlagSpec = spec(
  'client',
  ['output', 'input', 'document', 'factory', 'type-name', 'dir', 'config', 'dry-run', 'check'],
  [],
  { fixed: 1, taken: 0, noun: 'no arguments' },
);
const TYPES: ICommandFlagSpec = spec('types', ['output', 'dir', 'config', 'dry-run', 'check'], [], {
  fixed: 1,
  taken: 0,
  noun: 'no arguments',
});
/** `setu credentials init`: the subcommand word plus the file's flags. */
const CREDENTIALS: ICommandFlagSpec = spec(
  'credentials init',
  ['file', 'key-name', 'dir', 'dry-run'],
  [],
  { fixed: 2, taken: 0, noun: 'no arguments' },
);
/**
 * `setu credentials set`: no positional contract here, because this refusal repeats the
 * surplus argument and it may be the secret; the command refuses it without repeating it.
 */
const CREDENTIALS_SET: ICommandFlagSpec = spec('credentials set', [
  'file',
  'key-name',
  'dir',
  'dry-run',
]);
const SYNC: ICommandFlagSpec = spec('sync', ['dir', 'dry-run', 'check'], [], {
  fixed: 1,
  taken: 0,
  noun: 'no arguments',
});

/** `setu adopt`: takes no positionals at all — `--name` and `--port` are flags. */
const ADOPT: ICommandFlagSpec = spec('adopt', ['name', 'port', 'dir', 'dry-run'], [], {
  fixed: 1,
  taken: 0,
  noun: 'no arguments',
});

/**
 * `setu devtool enable [member]`: the member name is OPTIONAL — required inside
 * a workspace, refused outside one — so the contract allows one argument and
 * the command decides which case it is in. A subcommand word other than
 * `enable` reaches the command's own usage refusal, like the non-`ports`
 * `workspace` arm.
 */
const DEVTOOL_ENABLE: ICommandFlagSpec = spec('devtool', ['devtool-port', 'dir', 'dry-run'], [], {
  fixed: 2,
  taken: 1,
  noun: 'at most one member name',
});

/** `setu workspace ports --reallocate`: `ports` is the last word it reads. */
const WORKSPACE_PORTS: ICommandFlagSpec = spec(
  'workspace ports',
  ['reallocate', 'dir', 'dry-run'],
  [],
  { fixed: 2, taken: 0, noun: 'no arguments beyond ports' },
);

/** `setu workspace build` (M122): every member's image. */
const WORKSPACE_BUILD: ICommandFlagSpec = spec(
  'workspace build',
  ['dir', 'tag', 'registry', 'build-arg', 'network', 'dry-run'],
  [],
  { fixed: 2, taken: 0, noun: 'no arguments beyond build' },
);

/** `setu workspace deploy` (M122): build, ship, apply and roll out every member. */
const WORKSPACE_DEPLOY: ICommandFlagSpec = spec(
  'workspace deploy',
  [
    'dir',
    'context',
    'namespace',
    'registry',
    'tag',
    'timeout',
    'build-arg',
    'network',
    'pull-secret',
    'dry-run',
  ],
  [],
  { fixed: 2, taken: 0, noun: 'no arguments beyond deploy' },
);

/** `setu workspace broker <name>` (M138): change the broker every member shares. */
const WORKSPACE_BROKER: ICommandFlagSpec = spec(
  'workspace broker',
  ['dir', 'broker-url', 'redis-client', 'force', 'dry-run'],
  [],
  { fixed: 2, taken: 1, noun: 'one broker name' },
);

/** `setu workspace rpc <member> <style>` (M138): change how one member is called. */
const WORKSPACE_RPC: ICommandFlagSpec = spec('workspace rpc', ['dir', 'force', 'dry-run'], [], {
  fixed: 2,
  taken: 2,
  noun: 'a member name and an RPC style',
});

/**
 * `setu workspace` with a subcommand other than `ports`: the command itself
 * refuses every subcommand but `ports` with its usage line, so there is no
 * silent drop for this check to close and no positional contract here.
 * `--reallocate` is kept recognized-but-refused so that `workspace
 * --reallocate` (subcommand omitted) reaches that teaching usage line — which
 * names the fix — instead of a generic "Unknown option"; anything genuinely
 * foreign stays strictly refused.
 */
const WORKSPACE: ICommandFlagSpec = spec('workspace', [], ['reallocate']);

/**
 * `setu commands` accepts the documented global help flags. `runCli` prints
 * top-level help before this command can check for a project config module.
 */
const COMMANDS: ICommandFlagSpec = {
  label: 'commands',
  allowed: [...GLOBAL_FLAGS, 'dir', 'config'],
  documented: [],
  positionals: { fixed: 1, taken: 0, noun: 'no arguments' },
};

/** `setu help` prints the top-level usage; the help flags are its only input. */
const HELP: ICommandFlagSpec = spec('help', [], [], {
  fixed: 1,
  taken: 0,
  noun: 'no arguments',
});

/**
 * Resolves the inventory entry for a built-in command, subcommand-aware:
 * `generate app`/`generate library`/`generate custom` carry their own
 * positional contracts, and `workspace ports` likewise.
 *
 * @param command - The first positional (`new`, `generate`, …)
 * @param subcommand - The second positional, when present
 * @returns The entry, or `undefined` for anything else — those are the
 * plugin-command arm, checked in `dispatchPluginCommand` by
 * {@linkcode firstUnknownFlag} against {@linkcode PLUGIN_COMMAND_FLAGS},
 * after the config module is known to exist and before the application boots
 */
export function commandFlagsFor(
  command: string,
  subcommand: string | undefined,
): ICommandFlagSpec | undefined {
  switch (command) {
    case 'new':
    case 'n':
      return NEW;
    case 'generate':
    case 'g':
      if (subcommand === 'app') return GENERATE_APP;
      if (subcommand === 'library') return GENERATE_LIBRARY;
      if (subcommand === 'custom') return GENERATE_CUSTOM;
      return GENERATE;
    case 'add':
      return ADD;
    case 'build':
      return BUILD;
    case 'check':
      return CHECK;
    case 'client':
      return CLIENT;
    case 'types':
      return TYPES;
    case 'credentials':
      return subcommand === 'set' ? CREDENTIALS_SET : CREDENTIALS;
    case 'sync':
      return SYNC;
    case 'agents':
      return AGENTS;
    case 'devtool':
      return DEVTOOL_ENABLE;
    case 'adopt':
      return ADOPT;
    case 'workspace':
      if (subcommand === 'ports') return WORKSPACE_PORTS;
      if (subcommand === 'build') return WORKSPACE_BUILD;
      if (subcommand === 'deploy') return WORKSPACE_DEPLOY;
      if (subcommand === 'broker') return WORKSPACE_BROKER;
      if (subcommand === 'rpc') return WORKSPACE_RPC;
      return WORKSPACE;
    case 'commands':
      return COMMANDS;
    case 'help':
      return HELP;
    default:
      return undefined;
  }
}

/**
 * The inventory the help↔inventory gate asserts against, keyed by label.
 *
 * Consumer: `test/unit/flags.test.ts`, which renders each command's `--help`
 * through `runCli` and asserts the parsed flag names equal this set exactly —
 * every flag the help text presents is in the allowlist, and every documented
 * allowlist flag appears in the help text — so the two cannot drift.
 */
export const DOCUMENTED_FLAGS: ReadonlyMap<string, readonly string[]> = new Map([
  [NEW.label, NEW.documented],
  [GENERATE.label, GENERATE.documented],
  [GENERATE_APP.label, GENERATE_APP.documented],
  [GENERATE_LIBRARY.label, GENERATE_LIBRARY.documented],
  [ADD.label, ADD.documented],
  [AGENTS.label, AGENTS.documented],
  [CHECK.label, CHECK.documented],
  [CLIENT.label, CLIENT.documented],
  [TYPES.label, TYPES.documented],
  [BUILD.label, BUILD.documented],
  [CREDENTIALS_SET.label, CREDENTIALS_SET.documented],
  [SYNC.label, SYNC.documented],
  [ADOPT.label, ADOPT.documented],
  [DEVTOOL_ENABLE.label, DEVTOOL_ENABLE.documented],
  [WORKSPACE_PORTS.label, WORKSPACE_PORTS.documented],
  [WORKSPACE_BUILD.label, WORKSPACE_BUILD.documented],
  [WORKSPACE_DEPLOY.label, WORKSPACE_DEPLOY.documented],
  [WORKSPACE_BROKER.label, WORKSPACE_BROKER.documented],
  [WORKSPACE_RPC.label, WORKSPACE_RPC.documented],
]);

/**
 * The first flag name outside `allowed`, in the order the user supplied them,
 * or `undefined` when every flag is known.
 *
 * Flag KEYS are checked, never raw tokens: `parseArgs` records `-k=value` under
 * the key `k`, and everything after `--` becomes positional, so neither form
 * can be misreported.
 *
 * @param flags - The parsed flag record
 * @param allowed - The inventory for this invocation
 * @returns The first unknown name, or `undefined`
 */
export function firstUnknownFlag(
  flags: Readonly<Record<string, string | boolean | readonly string[]>>,
  allowed: readonly string[],
): string | undefined {
  const known = new Set(allowed);
  for (const name of Object.keys(flags)) {
    if (!known.has(name)) return name;
  }
  return undefined;
}

/**
 * How far a typed flag may sit from its nearest known name and still be
 * suggested.
 *
 * Two is the smallest threshold that catches the case that motivated this
 * module (`templat` → `template` is distance 2) while staying well below the
 * distance at which a suggestion stops meaning anything (`totally-bogus-flag`
 * matches nothing within it, and neither does a two-letter fragment like `xyz`,
 * whose nearest real name is 3 away).
 */
const SUGGESTION_MAX_DISTANCE = 2;

/**
 * Plain two-row Levenshtein distance — no dependency.
 *
 * @param a - The left string
 * @param b - The right string
 * @returns The minimum edit distance
 */
function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  let previous: number[] = [];
  for (let j = 0; j <= b.length; j++) previous[j] = j;
  for (let i = 1; i <= a.length; i++) {
    const current: number[] = [i];
    for (let j = 1; j <= b.length; j++) {
      const substitute = previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1);
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, substitute);
    }
    previous = current;
  }
  return previous[b.length];
}

/**
 * The nearest allowed name within {@linkcode SUGGESTION_MAX_DISTANCE}, or
 * `undefined` when nothing is close enough.
 *
 * Comparison runs over the whole token AND each `-`-separated segment of the
 * input, so `base-port` reaches `port` (its last segment is an exact match)
 * where the whole-token distance of 5 would not. Candidates are the LONG names
 * only — a single-letter alias is never a useful suggestion — walked in sorted
 * order, so ties resolve deterministically. An input over 64 characters is not
 * a typo of any command or flag name, and gets no suggestion.
 *
 * @param input - The flag, command or schematic name the user typed
 * @param candidates - The allowed names for this invocation
 * @param segments - `false` compares the whole token only
 * @returns The suggestion, or `undefined` for no suggestion
 */
export function suggestName(
  input: string,
  candidates: readonly string[],
  segments = true,
): string | undefined {
  if (input.length > 64) return undefined;
  let best: string | undefined;
  let bestDistance = SUGGESTION_MAX_DISTANCE + 1;
  for (const candidate of [...candidates].sort()) {
    if (candidate.length < 2) continue;
    let distance = levenshtein(input, candidate);
    for (const segment of segments ? input.split('-') : []) {
      distance = Math.min(distance, levenshtein(segment, candidate));
    }
    if (distance < bestDistance) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return bestDistance <= SUGGESTION_MAX_DISTANCE ? best : undefined;
}

/**
 * Builds the refusal for one unknown flag, naming the command and — when
 * something is close enough — what the user probably meant. That is the flag
 * nearest the one typed. When `commandSuggestion` names a near command, the
 * first word itself may be the typo: that command is suggested first, and a flag
 * only when the whole token is near it.
 *
 * @param commandLabel - The command as the user's invocation names it
 * @param flag - The unknown flag name, without dashes
 * @param allowed - The inventory for this invocation
 * @param commandSuggestion - The built-in command the first word may be a typo of
 * @returns The message for the error sink
 */
export function unknownOptionMessage(
  commandLabel: string,
  flag: string,
  allowed: readonly string[],
  commandSuggestion?: string,
): string {
  const refusal = `Unknown option \`--${escapeName(flag)}\` for \`${PROGRAM_NAME} ${commandLabel}\`.`;
  const suggestion = suggestName(flag, allowed, commandSuggestion === undefined);
  const meant = [
    ...(commandSuggestion === undefined ? [] : [`\`${PROGRAM_NAME} ${commandSuggestion}\``]),
    ...(suggestion === undefined ? [] : [`\`--${suggestion}\``]),
  ];
  return refusal + (meant.length === 0 ? '' : ` Did you mean ${meant.join(' or ')}?`);
}

/**
 * The dispatcher's strict check for a built-in command: refuses the first
 * unknown flag, or a value on a flag that takes none, with exit 2 and reports it
 * on the error sink, before any command body runs, so nothing is written or
 * created.
 *
 * @param command - The first positional
 * @param subcommand - The second positional, when present
 * @param flags - The parsed flag record
 * @param error - The error sink
 * @returns {@linkcode EXIT_USAGE} when refused, `undefined` to continue —
 * including for the plugin-command arm, which is checked at dispatch
 */
export function builtInFlagRefusal(
  command: string,
  subcommand: string | undefined,
  flags: Readonly<Record<string, string | boolean | readonly string[]>>,
  error: (message: string) => void,
): number | undefined {
  const entry = commandFlagsFor(command, subcommand);
  if (entry === undefined) return undefined;
  const unknown = firstUnknownFlag(flags, entry.allowed);
  if (unknown !== undefined) {
    error(unknownOptionMessage(entry.label, unknown, entry.allowed));
    return EXIT_USAGE;
  }
  // Every reader compares a plain flag with `true`, so `--dry-run=true` would
  // read as absent and the command would write. A flag kept only to be refused
  // answers with its own guidance instead.
  const valued = Object.keys(flags).find(
    (flag) =>
      flags[flag] !== true &&
      !VALUE_FLAGS.has(flag) &&
      (GLOBAL_FLAGS.includes(flag) || entry.documented.includes(flag)),
  );
  if (valued === undefined) return undefined;
  error(
    `Option ${valued.length === 1 ? '-' : '--'}${valued} takes no value; write the flag alone.`,
  );
  return EXIT_USAGE;
}

/**
 * Builds the over-arity refusal, naming the command, what it takes, and how
 * many arguments were supplied — the wording pattern of `add`'s own X18-1
 * refusal, which stays the command's own because this check deliberately
 * carries no contract for `add`.
 *
 * @param label - The command as the user's invocation names it
 * @param noun - What the command takes, phrased with its count
 * @param got - The arguments supplied beyond the command's fixed words
 * @returns The message for the error sink
 */
export function extraPositionalsMessage(label: string, noun: string, got: number): string {
  return `${PROGRAM_NAME} ${label} takes ${noun}; got ${got}.`;
}

/**
 * The dispatcher's strict check for a built-in command's positional arity:
 * refuses an invocation supplying more arguments than the command consumes —
 * `new app extra junk` used to scaffold `app` and report success — with exit
 * 2 and the message on the error sink, before any command body runs, so
 * nothing is written or created.
 *
 * Everything after `--` is a positional ([`parseArgs`](./args.ts)), so
 * terminator-hidden tokens refuse here too; that is exactly how a stray
 * flag-shaped token reaches a command as a positional.
 *
 * @param command - The first positional
 * @param positionals - The full parsed positional array, verb included
 * @param error - The error sink
 * @returns {@linkcode EXIT_USAGE} when refused, `undefined` to continue —
 * including for entries with no positional contract (`add`, the non-`ports`
 * `workspace` arm) and the plugin-command arm, whose positionals are the
 * handler's input
 */
export function builtInPositionalRefusal(
  command: string,
  positionals: readonly string[],
  error: (message: string) => void,
): number | undefined {
  const entry = commandFlagsFor(command, positionals[1]);
  if (entry?.positionals === undefined) return undefined;
  const { fixed, taken, noun } = entry.positionals;
  const got = positionals.length - fixed;
  if (got <= taken) return undefined;
  error(extraPositionalsMessage(entry.label, noun, got));
  return EXIT_USAGE;
}
