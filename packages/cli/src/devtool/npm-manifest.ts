/** The Node devtool's conservative package.json merge, shared by all CLI entry points. */
import { withDependency } from '../commands/add.ts';
import { FRAMEWORK_RANGE } from '../templates/framework-specifier.ts';
import { nodeDotenvFlags, readEnvFilePath } from '../templates/env-file.ts';
import { escapeName } from '../utils/names.ts';
import { TELEMETRY_PRELOAD_FLAG } from '../templates/telemetry-preload.ts';

/**
 * The non-watching development script reserved for the Node connector.
 * @param envFileFlag - The same dotenv flag, including its trailing space, as the start script
 * @returns The script with instrumentation and dotenv loaded before the entry
 */
export function nodeDevtoolDevScript(envFileFlag: string): string {
  return `tsx ${TELEMETRY_PRELOAD_FLAG} ${envFileFlag}main.dev.ts`;
}

/**
 * The dotenv flags of the Node `dev` script, for a list of env-file paths.
 *
 * ConfigPlugin loads the files in the order the configuration lists them, and
 * an earlier file overrides a later one; Node applies repeated
 * `--env-file-if-exists` flags in order, so a later flag wins. Reversing the
 * list keeps both readers agreeing on which file wins. Every writer of the
 * script (`setu new`, `setu generate app` and `setu devtool enable`) calls
 * this one function, so a script the current CLI wrote matches the one
 * `devtool enable` recomputes while `envFilePath` is unchanged and readable
 * as literal paths.
 *
 * @param envFiles - The env-file paths the project loads, in ConfigPlugin order
 *   (`.env` alone also loads `.env.local`, see {@linkcode nodeDotenvFlags})
 * @returns One flag per file, each with its trailing space, ready before the entry
 * @since 0.14.1
 */
export function nodeDevtoolEnvFileFlag(envFiles?: readonly string[]): string {
  return nodeDotenvFlags(envFiles);
}

/**
 * The `dev` script shapes `setu` has written: `tsx`, optionally the telemetry
 * preload, any number of dotenv flags, and the `main.dev.ts` entry.
 *
 * Two uses. When the env-file list is known, the exact line decides acceptance
 * and this shape only chooses which refusal a mismatch gets. When `envFilePath`
 * cannot be read it does decide acceptance together with the preload and
 * the flag values: a script of this shape that carries this CLI's preload and
 * env-file paths the path rule accepts is kept as written.
 */
const SETU_DEV_SCRIPT_SHAPE = new RegExp(
  `^tsx (?:${TELEMETRY_PRELOAD_FLAG.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} )?` +
    '(?:--env-file-if-exists=\\S+ )*main\\.dev\\.ts$',
);

/** A refused manifest or its optional replacement; absent contents means no write. */
export type NodeDevtoolPlan =
  | { readonly ok: true; readonly contents?: string }
  | { readonly ok: false; readonly message: string };

/**
 * What the Node `dev` script's dotenv flags are.
 *
 * A string is the exact flag text, each flag followed by a space. An object
 * means the CLI could not read the configuration's `envFilePath`
 * (a computed or an imported value, for example), so no flag text can be
 * computed; it carries the configuration path the no-script refusal names.
 */
export type NodeDevtoolEnvFileFlag = string | { readonly unreadableConfigPath: string };

/** A parsed JSON object, excluding arrays and null. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The line to write and the precedence rule, shared by the refusals for a
 * configuration whose `envFilePath` cannot be read.
 *
 * The placeholder `{file}` is deliberate: {@linkcode readEnvFilePath} refuses
 * it, so a line pasted unchanged is refused on the next run, and a shell reads
 * it literally (no redirection, no substitution), so pasting it never truncates
 * the development entry.
 *
 * @returns The guide, one line per point
 */
function devScriptGuide(): string {
  return (
    `Write it yourself, one flag per env file (replace {file} with each path):\n` +
    `  "dev": "tsx ${TELEMETRY_PRELOAD_FLAG} --env-file-if-exists={file} main.dev.ts"\n` +
    `The flags go BEFORE main.dev.ts, in the REVERSE of envFilePath's order: a later Node flag ` +
    `wins, while ConfigPlugin lets an earlier file win.`
  );
}

/**
 * The refusal when `envFilePath` cannot be read and there is no usable
 * `dev` script: it names the manifest and configuration by path and prints the
 * line to write and the order rule.
 *
 * @param path - The `package.json` path
 * @param configPath - The `setu.config.ts` path
 * @param reason - Why an existing script is not usable, when one exists
 * @returns The refusal message
 */
function unreadableEnvRefusal(path: string, configPath: string, reason?: string): string {
  return (
    `Cannot tell which dotenv files ${escapeName(configPath)} loads, ` +
    `and ${escapeName(path)} has no usable "dev" script.\n` +
    (reason === undefined ? '' : `${reason}\n`) +
    `${devScriptGuide()}\nThen run this again.`
  );
}

/**
 * The first `--env-file-if-exists` value the env-file-path rule refuses, with
 * its reason, or undefined when every value passes.
 *
 * @param script - A `dev` script of `SETU_DEV_SCRIPT_SHAPE`
 * @returns The refused value and the rule's message
 */
function refusedEnvFileValue(
  script: string,
): { readonly value: string; readonly message: string } | undefined {
  for (const match of script.matchAll(/--env-file-if-exists=(\S+)/g)) {
    const value = match[1]!;
    const result = readEnvFilePath(value);
    // readEnvFilePath words its refusals for `setu new --dotenv`; restate its rule for this flag.
    if (!result.ok)
      return {
        value,
        message:
          "an env file is a relative path of letters, digits, '.', '_' and '-' parts separated by '/', with no '.' or '..' part, not ending in .example",
      };
  }
  return undefined;
}

/**
 * Plans the development script and development-only diagnostics dependency.
 * Never upgrades a framework pin or replaces a developer's script.
 *
 * @param source - The member's own package.json, optionally prefixed by a BOM
 * @param path - Its display path, used in terminal-safe refusals
 * @param envFileFlag - The project's validated dotenv flag, including its trailing space, or
 *   `unreadableConfigPath` when the configuration's `envFilePath` cannot be read: then an
 *   existing script of the CLI's shape with its preload, whose every env-file value passes
 *   `readEnvFilePath`, is kept as written, and any other existing
 *   script is refused; a missing one is refused with the line to write
 * @returns A refusal, replacement contents, or a successful no-op
 */
export function planNodeDevtool(
  source: string,
  path = 'package.json',
  envFileFlag: NodeDevtoolEnvFileFlag = nodeDevtoolEnvFileFlag(),
): NodeDevtoolPlan {
  const clean = source.replace(/^\uFEFF/, '');
  let parsed: unknown;
  try {
    parsed = JSON.parse(clean);
  } catch {
    return { ok: false, message: `Invalid JSON in ${escapeName(path)}; nothing was written.` };
  }
  if (!isRecord(parsed)) {
    return { ok: false, message: `${escapeName(path)} must contain a JSON object.` };
  }
  for (const section of ['dependencies', 'devDependencies', 'scripts']) {
    const value = parsed[section];
    if (
      value !== undefined &&
      (!isRecord(value) || Object.values(value).some((entry) => typeof entry !== 'string'))
    ) {
      return {
        ok: false,
        message: `${escapeName(path)}: ${section} must be an object of strings.`,
      };
    }
  }
  const dependencies = (parsed['dependencies'] ?? {}) as Record<string, string>;
  const devDependencies = (parsed['devDependencies'] ?? {}) as Record<string, string>;
  const scripts = (parsed['scripts'] ?? {}) as Record<string, string>;
  const mismatches = [dependencies, devDependencies].flatMap((entries) =>
    Object.entries(entries)
      .filter(([name, range]) => name.startsWith('@setu-ts/') && range !== FRAMEWORK_RANGE)
      .map(
        ([name, range]) =>
          `${escapeName(name)}: ${escapeName(range)} (expected ${FRAMEWORK_RANGE})`,
      ),
  );
  if (mismatches.length > 0) {
    return {
      ok: false,
      message: `Framework pins in ${escapeName(path)} disagree:\n${mismatches.join('\n')}\nUpgrade the project first (see docs/upgrading.md), then run this again.`,
    };
  }
  if (Object.hasOwn(dependencies, '@setu-ts/diagnostics-plugin')) {
    return {
      ok: false,
      message: `${escapeName(path)} lists @setu-ts/diagnostics-plugin in dependencies. Move it to devDependencies so the production image omits it.`,
    };
  }
  if (!Object.hasOwn(devDependencies, 'tsx')) {
    return {
      ok: false,
      message: `${escapeName(path)} requires tsx in devDependencies to run the development entry.`,
    };
  }
  const existingDev = scripts['dev'];
  // When envFilePath cannot be read, the flags cannot be recomputed: a
  // script of the CLI's shape that carries its preload and passes the same
  // env-file-path rule as a literal declaration is kept exactly as written.
  let devScript: string;
  if (typeof envFileFlag === 'string') {
    devScript = nodeDevtoolDevScript(envFileFlag);
    // What `setu` wrote before the script also loaded `.env.local`: it still runs, so it stays.
    const withoutLocal = devScript.replace(' --env-file-if-exists=.env.local', '');
    if (envFileFlag === nodeDevtoolEnvFileFlag() && existingDev === withoutLocal)
      devScript = existingDev;
  } else if (
    existingDev !== undefined &&
    SETU_DEV_SCRIPT_SHAPE.test(existingDev) &&
    existingDev.startsWith(`tsx ${TELEMETRY_PRELOAD_FLAG} `) &&
    refusedEnvFileValue(existingDev) === undefined
  ) {
    devScript = existingDev;
  } else if (existingDev === undefined) {
    return { ok: false, message: unreadableEnvRefusal(path, envFileFlag.unreadableConfigPath) };
  } else {
    const refused = SETU_DEV_SCRIPT_SHAPE.test(existingDev)
      ? refusedEnvFileValue(existingDev)
      : undefined;
    if (refused !== undefined) {
      return {
        ok: false,
        message: unreadableEnvRefusal(
          path,
          envFileFlag.unreadableConfigPath,
          `The existing script's --env-file-if-exists=${escapeName(refused.value)} is refused: ${escapeName(refused.message)}`,
        ),
      };
    }
    return {
      ok: false,
      message:
        `Refusing to replace the existing "dev" script in ${escapeName(path)}:\n` +
        `  current: ${escapeName(existingDev)}\n` +
        (SETU_DEV_SCRIPT_SHAPE.test(existingDev)
          ? `It has the shape \`setu\` writes, but not the preload this CLI writes.\n`
          : `A script you wrote is yours to change.\n`) +
        `${devScriptGuide()}\nThen run this again.`,
    };
  }
  if (existingDev !== undefined && existingDev !== devScript) {
    // The shape `setu` writes, with a preload or env-file list that differs
    // from the line this CLI computes for this project's configuration: an
    // earlier `setu`, a hand edit, or a change to `envFilePath`. Refusing
    // stays right either way.
    if (SETU_DEV_SCRIPT_SHAPE.test(existingDev)) {
      return {
        ok: false,
        message: `Refusing to replace the existing "dev" script in ${escapeName(path)}:\n  current: ${escapeName(existingDev)}\nThis \`dev\` script has the shape \`setu\` writes, with a different preload or env-file list from the line this CLI writes for this project's configuration (an earlier \`setu\`, a hand edit, or a change to \`envFilePath\`). Nothing was written; use instead: ${escapeName(devScript)}`,
      };
    }
    return {
      ok: false,
      message: `Refusing to replace the existing "dev" script in ${escapeName(path)}:\n  current: ${escapeName(existingDev)}\n  would write: ${devScript}\nA script you wrote is yours to change; update it to match, or remove it, and run this again.`,
    };
  }
  const updated = withDependency(
    clean,
    'devDependencies',
    '@setu-ts/diagnostics-plugin',
    FRAMEWORK_RANGE,
  );
  if (scripts['dev'] === devScript) {
    return updated === undefined ? { ok: true } : { ok: true, contents: updated };
  }
  const manifest = JSON.parse(updated ?? clean) as Record<string, unknown>;
  return {
    ok: true,
    contents: `${JSON.stringify({ ...manifest, scripts: { ...scripts, dev: devScript } }, null, 2)}\n`,
  };
}
