/**
 * `setu add auth --sign-in` — the ready-made password sign-in of the
 * full-stack template.
 *
 * Plain `setu add auth` is unchanged: this command runs only for the
 * `--sign-in` flag, which `addOne` dispatches here before it plans anything.
 * It needs the functional full-stack template and the database files
 * `setu add database --type drizzle` writes, and it refuses — writing nothing,
 * the package included — while a requirement is missing or any of the seven
 * files it edits no longer holds what the CLI wrote. What it writes is the
 * users table, the account module, the seven files of the sign-in guide, and
 * the `auth` and `pagePolicies` wiring in `setu.config.ts`.
 *
 * @module
 */

import type { ParsedArgs } from '../args.ts';
import { stringFlag } from '../args.ts';
import {
  CONFIG_MODULE,
  EXIT_ERROR,
  EXIT_INTERRUPTED,
  EXIT_OK,
  type TargetRuntime,
} from '../constants.ts';
import type { IFileSystem } from '@setu-ts/common';
import {
  joinPath,
  keptFileLines,
  readExistingText,
  reportDryRunPlan,
  resolveDir,
  writeFiles,
  type GeneratedFile,
} from '../utils/file-writer.ts';
import { isMissingPath, failureText } from '../utils/filesystem-errors.ts';
import { escapeName } from '../utils/names.ts';
import { detectTargetRuntime, RuntimeMarkerUnreadableError } from '../utils/runtime-detector.ts';
import { findWorkspaceMarker } from '../utils/project-detector.ts';
import { installSearchDirs } from '../app-loader.ts';
import { composingStarter } from '../utils/starter-arms.ts';
import {
  starterArmSet,
  starterLiteralEntries,
  starterOptionValue,
  withStarterOption,
} from './starter-options.ts';
import { sameButFormatted } from '../utils/test-secrets.ts';
import {
  createConfigParseBudget,
  loadConfigParser,
  parseFile,
  reserveConfigParseBytes,
} from '../diagnostics/config-ast.ts';
import {
  identifierName,
  isNode,
  nodeList,
  stringLiteral,
  unwrapValue,
  visitNodes,
  type AstNode,
} from '../diagnostics/ast.ts';
import { readBarrel } from '../diagnostics/barrel-drift.ts';
import { schemaTableNames } from '../diagnostics/drizzle-tables.ts';
import { readProjectSources } from '../diagnostics/project-sources.ts';
import { compareManagedFiles } from '../diagnostics/managed-files.ts';
import { MODULES_DIR, scanModules } from '../utils/module-scanner.ts';
import { generatorMode } from '../utils/generator-mode.ts';
import { detectPlugins } from '../utils/plugin-detector.ts';
import { siteUrl } from '../utils/repository-links.ts';
import { cliInvocation } from '../templates/project-files.ts';
import { FRAMEWORK_RANGE } from '../templates/framework-specifier.ts';
import { CLIENT_RANGES } from '../templates/client-dependencies.ts';
import {
  DATABASE_CLIENT_PATH,
  DATABASE_SCHEMA_PATH,
  databaseClientFile,
  type DatabaseDialect,
} from '../templates/database-module.ts';
import { FULL_STACK_APP_FILES } from '../templates/full-stack-app-files.ts';
import { renderRequireSignedIn, renderSignInSupport } from '../schematics/module-full-stack.ts';
import {
  ACCOUNT_MODULE_DIR,
  ADD_USER_SCRIPT_NAME,
  AUTH_ARM_LITERAL,
  INDEX_ROUTE_PATH,
  LOGIN_PAGE_POLICY_KEY,
  LOGIN_PAGE_POLICY_LITERAL,
  LOGIN_ROUTE_PATH,
  LOGOUT_ROUTE_PATH,
  REQUIRE_SIGNED_IN_PATH,
  REQUIRE_USER_PATH,
  SESSION_STAMP_PATH,
  SIGN_IN_SUPPORT_PATH,
  USER_TABLE_EXPORT,
  USER_TABLE_PATH,
  accountEmailFile,
  accountModuleIndexFile,
  accountServiceFile,
  accountSessionStampFile,
  accountTokenFile,
  addUserModuleFile,
  indexRouteFile,
  loginRouteFile,
  logoutRouteFile,
  requireSignedInFile,
  requireUserServerFile,
  signInSupportFile,
  userAddScriptCommand,
  userTableFile,
} from '../templates/sign-in-files.ts';
import { renderFunctionalModuleBarrel } from '../seams/modules.ts';
import { formatForTarget } from '../utils/prettier-format.ts';
import { withRefreshedBriefs } from '../agents/refresh.ts';
import { detectPackageManager, installCommand } from '../utils/package-manager.ts';
import { planWorkspacePeers, withPeerDependencies } from '../utils/peer-dependencies.ts';
import { readProjectText } from '../utils/env-planning.ts';
import { readJsonManifest } from '../utils/manifest-reader.ts';
import { envFileDeclaration } from '../diagnostics/env-declaration.ts';
import { interruptionMessage } from '../utils/interruption.ts';
import {
  configOverCap,
  factoryCallsProvider,
  mergeConfigImports,
  type AddCommandDependencies,
  withDependency,
} from './add.ts';

/** The guide section the command's refusals and output point at. */
const GUIDE_LINK = `${siteUrl('docs/auth-sign-in/#in-the-full-stack-template')}`;

/** Every framework package the written files import, beside the added one. */
const IMPORTED_FRAMEWORK_PACKAGES: readonly string[] = [
  'common',
  'database-plugin',
  'exceptions',
  'kernel',
  'react-router-plugin',
  'runtime',
];

/** The Drizzle package the users table imports, at the range the client uses. */
const DRIZZLE_RANGE = CLIENT_RANGES['drizzle-orm'] ?? '^0.45.2';

/**
 * How a path exists, read fail-closed: an access or I/O error is never
 * answered as absence.
 *
 * @param fs - The filesystem to read through
 * @param path - The absolute path to classify
 * @returns How the path exists
 */
async function pathKind(
  fs: IFileSystem,
  path: string,
): Promise<'absent' | 'file' | 'directory' | 'unreadable'> {
  let stat: Awaited<ReturnType<IFileSystem['stat']>>;
  try {
    stat = await fs.stat(path);
  } catch (cause) {
    return isMissingPath(cause) ? 'absent' : 'unreadable';
  }
  return stat.isFile ? 'file' : 'directory';
}

/**
 * Runs `setu add auth --sign-in`.
 *
 * @param args - Parsed arguments after the verb
 * @param deps - Filesystem and output sinks, as `addOne` receives them
 * @returns 0 for success, 1 for a refusal or failure, and the interrupted
 *   status; a usage error never reaches here, because the dispatcher and
 *   `addOne` refuse the flag beside any other package first
 */
export async function runAddSignIn(
  args: ParsedArgs,
  deps: AddCommandDependencies,
): Promise<number> {
  const dir = resolveDir(deps.cwd, stringFlag(args.flags, 'dir'));

  const workspaceMarker = await findWorkspaceMarker(deps.fs, dir);
  if (workspaceMarker !== undefined) {
    deps.error(
      `${escapeName(dir)} is a workspace root (${escapeName(workspaceMarker)}); run this ` +
        'command against a member: setu add auth --sign-in --dir <member directory>',
    );
    return EXIT_ERROR;
  }

  const configPath = joinPath(dir, CONFIG_MODULE);
  const config = await readProjectText(deps, configPath, CONFIG_MODULE);
  if (config === null) return EXIT_ERROR;
  if (configOverCap(config, configPath, deps)) return EXIT_ERROR;

  let runtime: TargetRuntime;
  try {
    runtime = await detectTargetRuntime(deps.fs, dir);
  } catch (cause) {
    if (!(cause instanceof RuntimeMarkerUnreadableError)) throw cause;
    deps.error(cause.message);
    return EXIT_ERROR;
  }
  const searchDirs = await installSearchDirs(deps.fs, dir);

  // A second run finds its own work: the users table and the `auth` arm with
  // its `signIn` setting are both this command's, so there is nothing left.
  const authValue = config === undefined ? undefined : starterOptionValue(config, 'auth');
  const signInPresent =
    authValue !== undefined &&
    (starterLiteralEntries(authValue) ?? []).some(([key]) => key === 'signIn');
  const userTableKind = await pathKind(deps.fs, joinPath(dir, USER_TABLE_PATH));
  if (signInPresent && userTableKind === 'file') {
    deps.log('Ready-made sign-in is already in place; nothing was left to write.');
    return EXIT_OK;
  }

  // Every requirement is one refusal line, and nothing is written — the
  // package included — while one is missing.
  const refusals: string[] = [];
  const starter = config === undefined ? undefined : composingStarter(config);
  if (starter?.symbol !== 'createFullStackAppFromConfig') {
    refusals.push(
      `Ready-made sign-in needs the functional full-stack template. Run ${cliInvocation(runtime)} ` +
        (searchDirs.length > 1
          ? 'generate app <name> --template full-stack.'
          : 'new <name> --template full-stack.'),
    );
  }
  if (runtime === 'cloudflare-workers') {
    refusals.push(
      '--sign-in cannot apply on a cloudflare-workers project: it writes a Drizzle user table, ' +
        'and a Worker keeps its database in D1.',
    );
  }

  const clientPath = joinPath(dir, DATABASE_CLIENT_PATH);
  const clientText = await readProjectText(deps, clientPath, DATABASE_CLIENT_PATH);
  if (clientText === null) return EXIT_ERROR;
  let dialect: DatabaseDialect | undefined;
  if (clientText === undefined) {
    refusals.push(
      `Run setu add database --type drizzle first: it writes ${DATABASE_CLIENT_PATH}, ` +
        'the module the registration calls.',
    );
  } else {
    if (sameButFormatted(clientText, databaseClientFile('postgresql', runtime).contents)) {
      dialect = 'postgresql';
    } else if (sameButFormatted(clientText, databaseClientFile('sqlite', runtime).contents)) {
      dialect = 'sqlite';
    }
    if (dialect === undefined) {
      refusals.push(
        `${DATABASE_CLIENT_PATH} was edited, so the users table cannot join its table map. ` +
          'Compare it with what setu add database writes, then run this again.',
      );
    }
  }

  const schemaPath = joinPath(dir, DATABASE_SCHEMA_PATH);
  const schemaText = await readProjectText(deps, schemaPath, DATABASE_SCHEMA_PATH);
  if (schemaText === null) return EXIT_ERROR;
  if (schemaText === undefined) {
    refusals.push(
      `Run setu add database --type drizzle first: it writes ${DATABASE_SCHEMA_PATH}, ` +
        'the file the users table is exported from.',
    );
  }
  if (runtime !== 'cloudflare-workers' && (clientText === undefined || schemaText === undefined)) {
    refusals.push(
      'If that command wrote neither file, remove the database registration from setu.config.ts ' +
        'and move aside whichever of the two files is left, then run it again.',
    );
  }

  if (
    config !== undefined &&
    (starterArmSet(config, 'auth', true) === true ||
      factoryCallsProvider(config, 'auth-plugin', 'AuthPlugin'))
  ) {
    refusals.push(
      'setu.config.ts already registers auth; ready-made sign-in writes that registration ' +
        `itself. See ${GUIDE_LINK}`,
    );
  }
  const accountKind = await pathKind(deps.fs, joinPath(dir, ACCOUNT_MODULE_DIR));
  const accountRefusal =
    accountKind === 'unreadable'
      ? `Cannot read ${ACCOUNT_MODULE_DIR}/: make it readable, then run this again.`
      : accountKind !== 'absent'
        ? `${ACCOUNT_MODULE_DIR}/ already exists; ready-made sign-in writes that module itself. See ${GUIDE_LINK}`
        : undefined;
  if (accountRefusal !== undefined) refusals.push(accountRefusal);
  const tableRefusal =
    userTableKind === 'unreadable'
      ? `Cannot read ${USER_TABLE_PATH}: make it readable, then run this again.`
      : userTableKind !== 'absent'
        ? `${USER_TABLE_PATH} already exists; ready-made sign-in writes it itself. See ${GUIDE_LINK}`
        : undefined;
  if (tableRefusal !== undefined) refusals.push(tableRefusal);
  if (refusals.length > 0) {
    for (const line of refusals) deps.error(line);
    return EXIT_ERROR;
  }
  // Every refusal above ends the run: the client matched one dialect and the
  // schema exists.
  const chosenDialect = dialect!;
  const schema = schemaText!;

  // Each of the six files must still hold what the CLI wrote, apart from
  // formatting; the last two may be absent, because `setu g module` writes
  // them. Every deviation, and a configuration the command cannot edit, is
  // named in one refusal, and nothing is written.
  const edited: string[] = [];
  // The four pages come from the template's own file list; each path below is
  // one it ships, so the lookup cannot miss.
  const appTextOf = (path: string): string =>
    FULL_STACK_APP_FILES.find((file) => file.path === path)!.contents.replaceAll(
      '{{cliInvocation}}',
      cliInvocation(runtime),
    );
  const shipped: Readonly<Record<string, string>> = {
    [LOGIN_ROUTE_PATH]: appTextOf(LOGIN_ROUTE_PATH),
    [LOGOUT_ROUTE_PATH]: appTextOf(LOGOUT_ROUTE_PATH),
    [INDEX_ROUTE_PATH]: appTextOf(INDEX_ROUTE_PATH),
    [REQUIRE_USER_PATH]: appTextOf(REQUIRE_USER_PATH),
    [REQUIRE_SIGNED_IN_PATH]: renderRequireSignedIn(),
    [SIGN_IN_SUPPORT_PATH]: renderSignInSupport(),
  };
  // `setu new` lays the files out with the project's formatter, which also adds
  // parentheses around JSX, so the formatted text counts as unedited too.
  const laidOut = await formatForTarget(
    Object.entries(shipped).map(([path, contents]) => ({ path: joinPath(dir, path), contents })),
    runtime,
    dir,
    () => {},
    undefined,
    deps,
  );
  for (const [index, [path, contents]] of Object.entries(shipped).entries()) {
    const text = await readExistingText(deps.fs, joinPath(dir, path));
    if (text === undefined) {
      if (path !== REQUIRE_SIGNED_IN_PATH && path !== SIGN_IN_SUPPORT_PATH) edited.push(path);
      continue;
    }
    if (![contents, laidOut[index]!.contents].some((old) => sameButFormatted(text, old))) {
      edited.push(path);
    }
  }

  // Another `users` table, by its export or by its name in the database, would
  // hide the one this command adds or be merged with it by the next migration.
  // A table function may be renamed, so in a file that names one every call
  // that starts with 'users' counts, even a harmless one.
  const sources = await readProjectSources(deps.fs, dir);
  const tables = await schemaTableNames(sources, createConfigParseBudget());
  const usersTable =
    tables.known && tables.names.includes('users')
      ? { path: DATABASE_SCHEMA_PATH, read: true }
      : await fileNamingUsersTable(sources.files);
  if (usersTable?.read === false) {
    deps.error(
      `Cannot read ${escapeName(usersTable.path)} to look for a users table, so nothing was ` +
        'written. Correct its syntax, or move its tables to a file of their own, then run the command again.',
    );
    return EXIT_ERROR;
  }
  if (usersTable !== undefined) {
    deps.error(
      `${escapeName(usersTable.path)} already has a users table, the name the sign-in table takes, so ` +
        `nothing was written. To sign in with your own table, write the sign-in by hand: ${GUIDE_LINK}`,
    );
    return EXIT_ERROR;
  }

  // The configuration edits, attempted on the text as it stands: a shape the
  // edit helpers cannot follow names the file in the same refusal. The
  // template refusal above ends the run unless the configuration composes
  // the full-stack starter, so it is a string here.
  const source = config!;
  // The dotenv files the `user:add` script loads: the ones the configuration
  // declares, or the scaffold's default when that cannot be read.
  const declaration = await envFileDeclaration(source, configPath);
  const envPaths =
    declaration.kind === 'paths'
      ? declaration.paths
      : declaration.kind === 'unreadable'
        ? ['.env']
        : [];
  const authEdited = withStarterOption(source, 'auth', AUTH_ARM_LITERAL, [
    { symbols: ['sessionStamp'], from: `./${SESSION_STAMP_PATH}` },
  ]);
  const merged =
    authEdited === undefined
      ? undefined
      : mergeConfigImports(authEdited, [
          { symbols: ['rateLimitMiddleware'], from: '@setu-ts/auth-plugin' },
        ]);
  const policyEdited =
    merged === undefined
      ? undefined
      : await withPagePoliciesEntry(merged.source, configPath, LOGIN_PAGE_POLICY_LITERAL);
  const configContents =
    merged === undefined || policyEdited === undefined
      ? undefined
      : `${merged.lines.map((line) => `${line}\n`).join('')}${policyEdited}`;
  if (configContents === undefined) edited.push(CONFIG_MODULE);
  if (edited.length > 0) {
    deps.error(
      'These files were changed since setu wrote them, so nothing was written. ' +
        `Apply the sign-in changes by hand: ${GUIDE_LINK}`,
    );
    for (const path of edited) deps.error(`  ${path}`);
    return EXIT_ERROR;
  }
  // The refusal above ends the run, so below this line the configuration was
  // editable.
  const editedConfig = configContents!;

  // The `user:add` entry must say what this command writes: one that says
  // anything else is the developer's, and is named instead of replaced. This
  // is decided here, before anything is written.
  const wantedScript = userAddScriptCommand(runtime, chosenDialect, envPaths);
  const manifestFiles = runtime === 'deno' ? ['deno.json', 'deno.jsonc'] : ['package.json'];
  const scriptKey = runtime === 'deno' ? ('tasks' as const) : ('scripts' as const);
  let scriptFile: string | undefined;
  let scriptRefusal: string | undefined;
  for (const file of manifestFiles) {
    const manifest = await readJsonManifest(deps.fs, joinPath(dir, file));
    if (manifest.kind === 'unreadable') {
      scriptRefusal =
        `Cannot read ${escapeName(file)}: ${manifest.reason}. ` +
        'Make it readable, then run this again.';
      break;
    }
    if (manifest.kind === 'missing') continue;
    scriptFile ??= file;
    const entries = (manifest.value as Record<string, unknown> | null)?.[scriptKey];
    const command =
      entries !== null && typeof entries === 'object' && !Array.isArray(entries)
        ? (entries as Record<string, unknown>)[ADD_USER_SCRIPT_NAME]
        : undefined;
    // An entry in object form is the developer's as well.
    if (command !== undefined && command !== wantedScript) {
      scriptRefusal =
        `${escapeName(file)} already has a ${ADD_USER_SCRIPT_NAME} ` +
        `${runtime === 'deno' ? 'task' : 'script'} that says something else, so nothing was ` +
        'written. Compare it with what this command writes, then run this again.';
    }
    break;
  }
  if (scriptRefusal !== undefined) {
    deps.error(scriptRefusal);
    return EXIT_ERROR;
  }
  scriptFile ??= manifestFiles[0]!;

  // The manifest pins: the added package, and every package the written
  // files import, on Node, Bun and Deno alike.
  const specifier = '@setu-ts/auth-plugin';
  const peers: readonly { readonly name: string; readonly range: string }[] = [
    ...IMPORTED_FRAMEWORK_PACKAGES.map((name) => ({
      name: `@setu-ts/${name}`,
      range: FRAMEWORK_RANGE,
    })),
    { name: 'drizzle-orm', range: DRIZZLE_RANGE },
  ];
  const targets: readonly {
    readonly file: string;
    readonly section: string;
    readonly range: string;
  }[] = [
    { file: 'deno.json', section: 'imports', range: `npm:${specifier}@${FRAMEWORK_RANGE}` },
    { file: 'deno.jsonc', section: 'imports', range: `npm:${specifier}@${FRAMEWORK_RANGE}` },
    { file: 'package.json', section: 'dependencies', range: FRAMEWORK_RANGE },
  ];
  const files: GeneratedFile[] = [];
  let found = false;
  let pinned = false;
  for (const target of targets) {
    if (runtime === 'deno' && target.file === 'package.json') continue;
    const path = joinPath(dir, target.file);
    let source: string;
    try {
      source = new TextDecoder().decode(await deps.fs.readFile(path));
    } catch {
      continue;
    }
    found = true;
    let updated: string | undefined;
    try {
      updated = withDependency(source, target.section, specifier, target.range);
    } catch {
      deps.error(
        `Cannot add ${escapeName(specifier)} to ${escapeName(path)}: its ${target.section} ` +
          'is not a plain object this command can edit.',
      );
      return EXIT_ERROR;
    }
    // The peers ride the same rewrite, and are applied even when the package
    // is already pinned, so a re-run recovers a missing one.
    const mergedPeers = withPeerDependencies(
      updated ?? source,
      peers,
      target.file === 'package.json' ? 'dependencies' : 'imports',
    );
    if (mergedPeers.added.length > 0 || mergedPeers.moved.length > 0) {
      updated = mergedPeers.contents;
    }
    // The `user:add` entry rides the same rewrite: one write per manifest,
    // whatever changed. The check above already compared the existing entry.
    if (target.file === scriptFile) {
      const withScript = withUserAddEntry(updated ?? source, scriptKey, wantedScript);
      if (withScript === null) {
        deps.error(
          `${escapeName(target.file)} has a ${scriptKey} section this command cannot edit, ` +
            'so nothing was written.',
        );
        return EXIT_ERROR;
      }
      if (withScript !== undefined) updated = withScript;
    }
    if (updated === undefined) continue;
    pinned = true;
    files.push({ path, contents: updated });
  }
  if (!found) {
    deps.error(
      `No deno.json or package.json in ${escapeName(dir)} — this is not a Setu-TS project.`,
    );
    return EXIT_ERROR;
  }

  let writeRoot = dir;
  if (found && searchDirs.length > 1) {
    const root = searchDirs[searchDirs.length - 1]!;
    try {
      const planned = await planWorkspacePeers(deps.fs, root, peers, deps.log);
      if (planned !== undefined) {
        files.push({ path: planned.path, contents: planned.contents });
        writeRoot = root;
      }
    } catch {
      deps.error(
        'Cannot record the peers in the workspace manifest; add them there by hand, ' +
          'then run this again.',
      );
      return EXIT_ERROR;
    }
  }

  // The activation barrel: rewritten only while it still holds what the CLI
  // would render for the modules it admits, so `setu sync` finds nothing to
  // change afterwards.
  const installedAfter = new Set(await detectPlugins(deps.fs, dir));
  installedAfter.add('auth-plugin');
  const mode = generatorMode(installedAfter);
  const scanned = await scanModules(deps.fs, dir, mode);
  const barrelRelPath = `${MODULES_DIR}/index.ts`;
  const barrelRead = await readBarrel(deps.fs, dir, joinPath(dir, barrelRelPath));
  if (barrelRead.kind === 'unreadable') {
    deps.error(
      `Cannot read ${escapeName(barrelRelPath)}, so the account module cannot join it. ` +
        'Make the file readable, then run this again.',
    );
    return EXIT_ERROR;
  }
  if (barrelRead.kind === 'source') {
    const comparison = await compareManagedFiles(
      barrelRead.source,
      renderFunctionalModuleBarrel(scanned.names),
      createConfigParseBudget(),
      barrelRelPath,
    );
    if (comparison.kind !== 'same') {
      deps.error(
        'These files were changed since setu wrote them, so nothing was written. ' +
          `Apply the sign-in changes by hand: ${GUIDE_LINK}`,
      );
      deps.error(`  ${barrelRelPath}`);
      return EXIT_ERROR;
    }
  }

  // A file this command did not read may hold a users table.
  if (!sources.complete) {
    deps.error(
      'Cannot read every TypeScript file under src/ to look for a users table, so nothing was ' +
        'written. A file or folder there is over 1 MiB, unreadable, a link or more than 16 levels ' +
        'deep, or there are more than 2,000 files.',
    );
    return EXIT_ERROR;
  }

  // The schema gains one line at the end, the way `setu add agent-runs` adds
  // its tables.
  const schemaContents = /^export \* from ['"]\.\/user-table(?:\.ts)?['"]/m.test(schema)
    ? schema
    : `${schema}${schema.endsWith('\n') ? '' : '\n'}${USER_TABLE_EXPORT}\n`;

  const written: readonly GeneratedFile[] = [
    userTableFile(chosenDialect),
    { path: DATABASE_SCHEMA_PATH, contents: schemaContents, original: schema },
    accountEmailFile(),
    accountTokenFile(),
    accountServiceFile(),
    accountSessionStampFile(),
    accountModuleIndexFile(),
    addUserModuleFile(runtime),
    {
      path: barrelRelPath,
      managed: true,
      contents: renderFunctionalModuleBarrel([...scanned.names, 'account']),
    },
    loginRouteFile(),
    logoutRouteFile(),
    indexRouteFile(),
    requireUserServerFile(cliInvocation(runtime)),
    requireSignedInFile(),
    signInSupportFile(),
    { path: CONFIG_MODULE, contents: editedConfig, original: source },
  ];
  files.push(...written.map((file) => ({ ...file, path: joinPath(dir, file.path) })));

  // Every planned write is one the command verified or computed from a read:
  // managed, so the writer may replace the file the project already has.
  const planned = await withRefreshedBriefs(
    deps.fs,
    dir,
    await formatForTarget(
      files.map((file) => ({ ...file, managed: true })),
      runtime,
      dir,
      deps.error,
      undefined,
      deps,
    ),
  );

  if (args.flags['dry-run'] === true) {
    const code = await reportDryRunPlan(deps, planned, writeRoot);
    if (code !== EXIT_OK) return code;
    deps.log('');
    deps.log('Ready-made sign-in: this is what the run writes, and nothing was.');
    reportGuidance(deps, pinned ? await installLine(deps, dir, runtime) : undefined);
    return EXIT_OK;
  }

  let outcomes: Awaited<ReturnType<typeof writeFiles>>;
  try {
    // Managed writes skip the existence check, so no appeared-after-planning
    // filter applies: every path was verified or computed from a read above.
    outcomes = await writeFiles(
      deps.fs,
      planned,
      deps.interrupt === undefined
        ? { root: writeRoot }
        : { root: writeRoot, signal: deps.interrupt },
    );
  } catch (cause) {
    const interrupted = interruptionMessage(cause);
    if (interrupted !== undefined) {
      deps.error(interrupted);
      return EXIT_INTERRUPTED;
    }
    deps.error(`Failed to update the project files: ${failureText(cause)}`);
    return EXIT_ERROR;
  }
  for (const outcome of outcomes) {
    deps.log(`${outcome.outcome} ${escapeName(outcome.path)}`);
    for (const line of keptFileLines(outcome)) deps.log(line);
  }
  deps.log('');
  deps.log('Ready-made sign-in written.');
  reportGuidance(deps, pinned ? await installLine(deps, dir, runtime) : undefined);
  return EXIT_OK;
}

/** The install command of the project, named when this run pinned a package. */
async function installLine(
  deps: AddCommandDependencies,
  dir: string,
  runtime: TargetRuntime,
): Promise<string> {
  const manager = await detectPackageManager(deps.fs, dir);
  return installCommand(runtime, manager, []);
}

/** The steps after the write, named the same way in the run and the dry run. */
function reportGuidance(deps: AddCommandDependencies, install: string | undefined): void {
  deps.log('Next:');
  if (install !== undefined) deps.log(`  ${install}`);
  deps.log('  1. Run db:generate to write the migration for the users table.');
  deps.log('  2. Run db:migrate to apply it.');
  deps.log('  3. Run user:add you@example.com to create the first user; it asks for the password.');
  deps.log(
    'The application adds the rest itself: registration, password rules, password reset, ' +
      'roles and more user fields, and a limit per email, which can lock an owner out.',
  );
  deps.log(
    '  The login limit counts per process; for a store shared by several processes see ' +
      `${siteUrl('docs/auth-limits-events/#rate-limiting')}.`,
  );
}

/**
 * Adds the `pagePolicies` entry to the configuration's one `reactRouter` arm,
 * read with the repository's parser: the arm holds spread entries, so no
 * text-level key walk can enumerate it, and the entry is inserted before the
 * arm's closing brace, where nothing can override it.
 *
 * @param source - The configuration source, with the `auth` arm already edited
 * @param path - The configuration's path, named when the parse runs out of time
 * @param literal - The entry, laid out for the arm indent the generated
 *   configuration uses
 * @returns The edited source, or `undefined` when the arm or its policies are
 *   not one object literal, may come from a spread, already name the login page, or the application is
 *   not in a constant named `app`
 */
async function withPagePoliciesEntry(
  source: string,
  path: string,
  literal: string,
): Promise<string | undefined> {
  const parser = await loadConfigParser();
  const parsed = parseFile(parser, source, false, path);
  if (parsed === undefined) return undefined;
  const arms: AstNode[] = [];
  // The auth arm this command writes reads the constant `app`.
  let appDeclared = false;
  visitNodes(parsed.program, (node) => {
    if (node.type === 'VariableDeclarator' && identifierName(node.id) === 'app') appDeclared = true;
    if (node.type === 'ObjectProperty' && identifierName(node.key) === 'reactRouter') {
      arms.push(node);
    }
  });
  if (arms.length !== 1 || !appDeclared) return undefined;
  const value = arms[0]!.value;
  if (!isNode(value) || value.type !== 'ObjectExpression') return undefined;
  // Policies that arrive through a spread would be replaced, or replace the new one.
  const spreads = nodeList(value.properties).filter((node) => node.type === 'SpreadElement');
  if (spreads.some((node) => mayHoldPolicies(node.argument))) return undefined;
  const existing = nodeList(value.properties).filter(
    (property) => propertyName(property) === 'pagePolicies',
  );
  if (existing.length === 0) {
    return withProperty(source, value, `pagePolicies: {\n  ${indentLines(literal, 2)},\n}`);
  }
  const policies = existing[0]!.value;
  if (existing.length > 1 || !isNode(policies) || policies.type !== 'ObjectExpression') {
    return undefined;
  }
  const named = nodeList(policies.properties).map(propertyName);
  // A spread or a computed key may hold the login page's policy already.
  if (named.includes(undefined) || named.includes(LOGIN_PAGE_POLICY_KEY)) return undefined;
  return withProperty(source, policies, literal);
}

/**
 * Whether spreading this value into the `reactRouter` arm may bring a
 * `pagePolicies`. Only literal keys answer no, and the template's `ssr`
 * argument, which carries the build and never a policy.
 */
function mayHoldPolicies(value: unknown): boolean {
  if (!isNode(value)) return true;
  if (value.type === 'ConditionalExpression') {
    return mayHoldPolicies(value.consequent) || mayHoldPolicies(value.alternate);
  }
  if (value.type !== 'ObjectExpression') return identifierName(value) !== 'ssr';
  return nodeList(value.properties).some((property) => {
    if (property.type === 'SpreadElement') return mayHoldPolicies(property.argument);
    const name = propertyName(property);
    return name === undefined || name === 'pagePolicies';
  });
}

/**
 * The first file that names a Drizzle table function and holds a call that
 * starts with 'users', or that cannot be read to find out.
 */
async function fileNamingUsersTable(
  files: ReadonlyMap<string, string>,
): Promise<{ readonly path: string; readonly read: boolean } | undefined> {
  const parser = await loadConfigParser();
  const budget = createConfigParseBudget();
  for (const [path, source] of files) {
    if (!/\b(?:pg|sqlite)Table/.test(source)) continue;
    const parsed = reserveConfigParseBytes(budget, source)
      ? parseFile(parser, source, path.endsWith('x'), path)
      : undefined;
    if (parsed === undefined) return { path, read: false };
    let found = false;
    visitNodes(parsed.program, (node) => {
      if (node.type !== 'CallExpression' && node.type !== 'OptionalCallExpression') return;
      const first = unwrapValue(nodeList(node.arguments)[0]);
      if (!isNode(first)) return;
      found ||= /^(['"`])users\1$/.test(source.slice(Number(first.start), Number(first.end)));
    });
    if (found) return { path, read: true };
  }
  return undefined;
}

/** The name a property is written under, or `undefined` for a spread or a computed key. */
function propertyName(property: AstNode): string | undefined {
  if (property.type !== 'ObjectProperty' || property.computed === true) return undefined;
  return stringLiteral(property.key)?.value ?? identifierName(property.key);
}

/** Indents every line after the first. */
function indentLines(text: string, by: number): string {
  return text.replaceAll('\n', `\n${' '.repeat(by)}`);
}

/** Appends one property to an object literal, before its closing brace. */
function withProperty(source: string, object: AstNode, property: string): string {
  // `end` is past the closing brace.
  const close = Number(object.end) - 1;
  const last = nodeList(object.properties).at(-1);
  const trailing = (object.extra as { readonly trailingComma?: number } | undefined)?.trailingComma;
  // The comma goes right after the last property, because a comment may follow it.
  const end = Number(last?.end ?? close);
  const comma = last === undefined || trailing !== undefined ? '' : ',';
  const head = `${source.slice(0, end)}${comma}${source.slice(end, close)}`.trimEnd();
  const lineStart = head.lastIndexOf('\n', Number(object.start)) + 1;
  const indent = /^ */.exec(source.slice(lineStart))![0].length;
  return (
    `${head}\n${' '.repeat(indent + 2)}${indentLines(property, indent + 2)},\n` +
    `${' '.repeat(indent)}${source.slice(close)}`
  );
}

/**
 * Adds the `user:add` entry to the manifest's command map, keeping every
 * existing entry and its order.
 *
 * @param source - The manifest text
 * @param key - The section the entries live under: `scripts` or `tasks`
 * @param command - The command line the entry records
 * @returns The rewritten manifest, `undefined` when the entry already says the
 *   wanted command, or `null` when the section is not a plain object
 *   this command can edit
 */
function withUserAddEntry(
  source: string,
  key: 'scripts' | 'tasks',
  command: string,
): string | null | undefined {
  // The dependency edit before this one refused a manifest that is not JSON.
  const parsed = JSON.parse(source) as Record<string, unknown>;
  const section = parsed[key];
  if (
    section !== undefined &&
    (section === null || typeof section !== 'object' || Array.isArray(section))
  ) {
    return null;
  }
  const entries = { ...((section ?? {}) as Record<string, unknown>) };
  if (entries[ADD_USER_SCRIPT_NAME] === command) return undefined;
  entries[ADD_USER_SCRIPT_NAME] = command;
  return `${JSON.stringify({ ...parsed, [key]: entries }, null, 2)}\n`;
}
