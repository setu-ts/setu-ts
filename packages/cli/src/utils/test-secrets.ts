/**
 * Plans the committed `.env.test` for a project that gains a signing secret.
 *
 * `setu add auth` and `setu add session` write the secret to the ignored dotenv
 * file, which a fresh clone does not have. This plans the test value beside it,
 * the ignore line that lets it be committed, and the flag that loads it.
 *
 * @module
 */

import type { TargetRuntime } from '../constants.ts';
import {
  renderTestServer,
  renderWorkersTestServerWithoutSecrets,
} from '../schematics/test-harness.ts';
import {
  configNamesEnvTest,
  ENV_TEST_FILE,
  ENV_TEST_IGNORE_LINE,
  envTestFlag,
  isGeneratedEnvTest,
  SIGNING_SECRETS,
  withEnvTestFlag,
  withTestSecrets,
} from '../templates/env-test-file.ts';
import { assignedEnvValue } from './env-assignment.ts';
import { type IEnvPlanningDependencies, readProjectText } from './env-planning.ts';
import { type GeneratedFile, joinPath } from './file-writer.ts';
import { decidingRule, ignoreRulesOf } from './git-ignore.ts';

/** The Workers test server a generated test boots the application with. */
const TEST_SERVER = 'test/support/server.ts';

/** What to do when the application loads the test file. */
const STOP_LOADING = 'Take it out of setu.config.ts, then run this command again.';

/** What {@linkcode planTestSecrets} plans for. */
export interface TestSecretsRequest {
  /** The project directory (absolute). */
  readonly dir: string;
  /** The project's runtime. */
  readonly runtime: TargetRuntime;
  /** The project's `setu.config.ts` text, when it has one. */
  readonly config: string | undefined;
  /** The project's dotenv file, when it loads one. */
  readonly envFile: string | undefined;
  /** The signing secrets this command declares. */
  readonly names: readonly string[];
  /** Creates one random value. */
  readonly secret: () => string;
  /** Plain test values this command declares, such as the test database's address. */
  readonly values?: Readonly<Record<string, string>>;
  /** The planned files, extended in place. */
  readonly edits: GeneratedFile[];
}

/** The text a path will hold after this run: what is planned, else what is on disk. */
async function currentText(
  deps: IEnvPlanningDependencies,
  request: TestSecretsRequest,
  file: string,
): Promise<string | undefined | null> {
  const path = joinPath(request.dir, file);
  return (
    request.edits.find((edit) => edit.path === path)?.contents ??
    (await readProjectText(deps, path, file))
  );
}

/**
 * Whether an ignore file has an exception that lets the test file be committed. A
 * file with no rule for it still gains one: a folder above may hold the rule.
 */
function unignoredLast(text: string): boolean {
  return decidingRule(ignoreRulesOf(text), ENV_TEST_FILE)?.startsWith('!') === true;
}

/** Plans a file's new contents, replacing an edit this run already holds for it. */
function plan(request: TestSecretsRequest, file: string, contents: string): void {
  const path = joinPath(request.dir, file);
  const index = request.edits.findIndex((edit) => edit.path === path);
  if (index < 0) request.edits.push({ path, contents });
  else request.edits.splice(index, 1, { ...request.edits[index]!, contents });
}

/**
 * Plans a project's test secrets and everything that loads them.
 *
 * The file is created, or gains what it lacks when the CLI wrote it. One the
 * project wrote itself is never changed or un-ignored, though the test scripts
 * still load it, and one its configuration loads is neither created nor changed: a
 * production start would then accept a committed value.
 *
 * @param deps - The filesystem and output sinks
 * @param request - The project and the secrets it gains
 * @returns The text the tests will read (`''` when they read no such file), or
 *   `undefined` after reporting a file that cannot be read
 */
export async function planTestSecrets(
  deps: IEnvPlanningDependencies,
  request: TestSecretsRequest,
): Promise<string | undefined> {
  const existing = await currentText(deps, request, ENV_TEST_FILE);
  if (existing === null) return undefined;
  const loadedByApp = request.config !== undefined && configNamesEnvTest(request.config);
  if (loadedByApp && existing === undefined) {
    deps.log(
      `${ENV_TEST_FILE} was not written: setu.config.ts names it, so the application would load a committed value. ${STOP_LOADING}`,
    );
    return '';
  }
  if (existing !== undefined && (loadedByApp || !isGeneratedEnvTest(existing))) {
    const unset = (name: string): boolean => assignedEnvValue(existing, name) === undefined;
    const missing = request.names.filter(unset);
    if (loadedByApp) {
      missing.push(...Object.keys(request.values ?? {}).filter(unset));
      if (missing.length > 0)
        deps.log(
          `${ENV_TEST_FILE} was left without ${missing.join(' and ')}: setu.config.ts names it, so the application would load a committed value. ${STOP_LOADING}`,
        );
      return (await planLoading(deps, request)) ? existing : undefined;
    }
    if (missing.length > 0)
      deps.log(
        `${ENV_TEST_FILE} is this project's own, so it was left alone: set ${missing.join(' and ')} there, or in the environment the tests run in.`,
      );
    for (const [name, value] of Object.entries(request.values ?? {}))
      if (unset(name))
        deps.log(
          `${ENV_TEST_FILE} is this project's own, so it was left alone: add ${name}=${value} there. Until then, tests that start the application stop with an error when ${name} is set.`,
        );
    return (await planLoading(deps, request)) ? existing : undefined;
  }

  let names = request.names;
  if (existing === undefined) {
    // An earlier release put a secret in the example and left the tests without one.
    const example =
      request.envFile === undefined
        ? undefined
        : await currentText(deps, request, `${request.envFile}.example`);
    if (example === null) return undefined;
    names = SIGNING_SECRETS.filter(
      (name) => names.includes(name) || assignedEnvValue(example ?? '', name) !== undefined,
    );
    const ignore = await currentText(deps, request, '.gitignore');
    if (ignore === null) return undefined;
    if (!unignoredLast(ignore ?? '')) {
      const base = ignore === undefined || ignore === '' || ignore.endsWith('\n');
      plan(request, '.gitignore', `${ignore ?? ''}${base ? '' : '\n'}${ENV_TEST_IGNORE_LINE}\n`);
    }
  }
  const contents = withTestSecrets(existing, names, request.secret, request.values);
  if (contents !== undefined) plan(request, ENV_TEST_FILE, contents);
  if (existing === undefined)
    deps.log(`Commit ${ENV_TEST_FILE}: a clone's tests read their values from it.`);
  return (await planLoading(deps, request)) ? (contents ?? existing ?? '') : undefined;
}

/** Makes the tests load the file; false after reporting a file that cannot be read. */
async function planLoading(
  deps: IEnvPlanningDependencies,
  request: TestSecretsRequest,
): Promise<boolean> {
  return request.runtime === 'cloudflare-workers'
    ? await planWorkersTestServer(deps, request)
    : await planTestScripts(deps, request, request.runtime);
}

/**
 * Whether a file still holds what the CLI wrote. A project formats its own files, so
 * layout, quotes and closing commas and semicolons do not count.
 *
 * @param current - The file's text
 * @param written - The text the CLI writes
 * @returns True when they differ in formatting alone
 */
export function sameButFormatted(current: string, written: string): boolean {
  const shape = (text: string): string =>
    text
      .replace(/\s+/g, '')
      .replaceAll('"', "'")
      .replace(/[,;](?=[)\]}>;])/g, '');
  return shape(current) === shape(written);
}

/** Lets the Workers test server read the file, when that server is the CLI's own. */
async function planWorkersTestServer(
  deps: IEnvPlanningDependencies,
  request: TestSecretsRequest,
): Promise<boolean> {
  const current = await currentText(deps, request, TEST_SERVER);
  if (current === null) return false;
  if (current === undefined) return true;
  if (sameButFormatted(current, renderWorkersTestServerWithoutSecrets())) {
    plan(request, TEST_SERVER, renderTestServer(request.runtime));
  } else if (!current.includes(ENV_TEST_FILE)) {
    deps.log(
      `${TEST_SERVER} was edited, so it was left alone: pass the values of ${ENV_TEST_FILE} as \`secrets\` to createTestHarness().`,
    );
  }
  return true;
}

/** Adds the file's flag to the generated test scripts, or prints it for edited ones. */
async function planTestScripts(
  deps: IEnvPlanningDependencies,
  request: TestSecretsRequest,
  runtime: 'node' | 'deno' | 'bun',
): Promise<boolean> {
  const files = runtime === 'deno' ? ['deno.json', 'deno.jsonc'] : ['package.json'];
  const section = runtime === 'deno' ? 'tasks' : 'scripts';
  for (const file of files) {
    const text = await currentText(deps, request, file);
    if (text === null) return false;
    if (text === undefined) continue;
    let manifest: Record<string, unknown>;
    try {
      manifest = JSON.parse(text) as Record<string, unknown>;
    } catch {
      // A manifest with comments is never rewritten: the flag is printed instead.
      printFlag(deps, runtime, `the test ${section} of ${file}`);
      return true;
    }
    const scripts = manifest[section];
    if (typeof scripts !== 'object' || scripts === null || Array.isArray(scripts)) return true;
    const next: Record<string, unknown> = { ...scripts };
    const edited: string[] = [];
    for (const name of ['test', 'test:e2e']) {
      const command = next[name];
      if (typeof command !== 'string' || command.includes(ENV_TEST_FILE)) continue;
      const updated = withEnvTestFlag(command, runtime);
      if (updated === undefined) edited.push(name);
      else next[name] = updated;
    }
    if (JSON.stringify(next) !== JSON.stringify(scripts))
      plan(request, file, `${JSON.stringify({ ...manifest, [section]: next }, null, 2)}\n`);
    if (edited.length > 0)
      printFlag(
        deps,
        runtime,
        `${edited.join(' and ')} in ${file}, which ${edited.length === 1 ? 'was' : 'were'} edited`,
      );
    return true;
  }
  return true;
}

/** Prints the flag for a script the CLI did not write. */
function printFlag(
  deps: IEnvPlanningDependencies,
  runtime: 'node' | 'deno' | 'bun',
  where: string,
): void {
  const flag = runtime === 'bun' ? `--env-file=${ENV_TEST_FILE}` : envTestFlag(runtime).trim();
  deps.log(`Add ${flag} after any other env-file flag of ${where}.`);
}
