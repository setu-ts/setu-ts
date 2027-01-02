/**
 * Turning an existing single-service project into a workspace with that service
 * as its first member.
 *
 * The scaffolded shape is `apps/<name>/…` with a root manifest above it, so a
 * conversion has to MOVE files — which is the reason this was left out of M62 and
 * the reason it is written the way it is here.
 *
 * **It moves only what belongs to the service.** The list is fixed and not a walk
 * of the directory, and that is a correctness property rather
 * than caution: `.git` must stay at the repository root, so must a CI
 * configuration, and so must `deno.lock` — a workspace has ONE lockfile, at the
 * top. A conversion that moved "everything" would relocate the repository's
 * history into `apps/<name>/.git` and quietly break the checkout.
 *
 * **Moves rename where the filesystem can, and copy → verify → delete where it
 * cannot.** A rename moves the entry itself, so the journaled transaction undoes
 * it by renaming back and the bytes are never read; the copy path remains for
 * filesystems without the rename and for a rename refused with EXDEV (a
 * different device), and there the order decides what a failure leaves behind:
 * this way a crash leaves the file in BOTH places, which is recoverable and
 * reported. The other order loses it.
 *
 * @module
 */

import type { IFileSystem, StatResult } from '@setu-ts/common';

import { CONFIG_MODULE } from '../constants.ts';
import {
  ConfigParseTimeoutError,
  loadConfigParser,
  parseConfigAst,
} from '../diagnostics/config-ast.ts';
import { isCoveredDotenvName } from '../templates/env-file.ts';
import { envFileDeclaration } from '../diagnostics/env-declaration.ts';
import {
  configNamesEnvTest,
  ENV_TEST_FILE,
  ENV_TEST_IGNORE_LINE,
  isEnvTestPath,
  isGeneratedEnvTest,
} from '../templates/env-test-file.ts';
import {
  assertInsideProject,
  joinPath,
  MAX_EXISTING_FILE_BYTES,
  readExistingText,
  type ICliFileSystem,
} from '../utils/file-writer.ts';
import { isMissingPath } from '../utils/filesystem-errors.ts';
import { ignoreRulesOf, ruleHidingFolder } from '../utils/git-ignore.ts';
import { escapeName } from '../utils/names.ts';
import { type AdoptedConfig, readAdoptedConfig } from './adopt-config.ts';
import { DOCKERIGNORE, renderDockerignore } from './compose.ts';
import { LIBS_DIR } from './library.ts';
import { cannotBeCarried, leavesNothing, rulesInsideLibs } from './libs-ignore.ts';
import { MEMBERS_DIR, dockerignoreLineProblem, namesOwnFolder } from './manifest.ts';

/**
 * The files and directories a conversion relocates into the member.
 *
 * Every entry is one the CLI emits itself (`templates/project-files.ts`, the
 * seam barrels and what `setu add` writes), or a file that belongs to the service
 * rather than the repository, whoever wrote it: the workspace root writes its own
 * `docker/` and `.dockerignore`, so the project's move out of the way whole.
 * `deno.jsonc` is here because Deno reads it as the project's manifest
 * exactly as it reads `deno.json`, so a project that renamed its manifest still
 * has one, and leaving it at the root would put it beside the workspace's new
 * `deno.json` — two manifests in one directory, the project's own ignored —
 * while the moved member had none. Anything else in the project directory stays
 * where it is, which is what keeps `.git`, `.github`, `deno.lock`, `node_modules`
 * and any file a developer added at the repository root — where they belong for
 * a workspace.
 *
 * The order is what an interrupted run depends on. While {@linkcode CONFIG_MODULE}
 * is at the root, a second run finds every fact it records there too, so the
 * entries those facts come from follow it.
 */
export const ADOPTED_ENTRIES: readonly string[] = [
  'deno.json',
  'deno.jsonc',
  'package.json',
  '.npmrc',
  'tsconfig.json',
  'wrangler.toml',
  'main.ts',
  'dev.ts',
  CONFIG_MODULE,
  'README.md',
  'vite.config.ts',
  'react-router.config.ts',
  'instrumentation.mjs',
  'eslint.config.js',
  '.prettierrc.json',
  '.prettierignore',
  'src',
  'app',
  'test',
  'docker',
  'Dockerfile',
  DOCKERIGNORE,
  ENV_TEST_FILE,
  'main.dev.ts',
  'public',
  'drizzle.config.ts',
  'drizzle',
  'prisma.config.ts',
  'prisma',
  'components.json',
  '.setu-ts/check.json',
];

/**
 * The subset of {@linkcode ADOPTED_ENTRIES} that are directories.
 *
 * Named rather than derived at run time, because it is read AFTER the move — by
 * then the directories are empty and a `stat` cannot tell which of them this
 * command was responsible for.
 */
export const ADOPTED_DIRECTORIES: readonly string[] = [
  'src',
  'app',
  'test',
  'docker',
  'public',
  'drizzle',
  'prisma',
];

/** Where the credentials file is when the configuration does not say. */
const DEFAULT_CREDENTIALS_FILE = 'config/credentials.json';

/**
 * Describes a path a conversion could not inspect, as the command reports it.
 *
 * Only a positively missing path means "absent". Every other failure to inspect a
 * path the conversion visits — a `stat`, a read of a manifest or the config, or a
 * runtime marker — is a refusal: recording facts about, or writing above, a
 * project it could not read is how a conversion persists what it never saw.
 *
 * @param path - The path that could not be inspected
 * @param cause - The failure, or its description when only that survives
 * @returns The single refusal line, naming the path and the failure's errno code
 *   when it carries one, its message otherwise
 */
export function inspectionFailureMessage(path: string, cause: unknown): string {
  const code =
    cause instanceof Error && 'code' in cause && typeof cause.code === 'string'
      ? cause.code
      : undefined;
  const reason = code ?? (cause instanceof Error ? cause.message : String(cause));
  return `Failed to inspect existing files: ${escapeName(path)} (${escapeName(reason)})`;
}

/** The starter packages that register `HealthPlugin` and `MetricsPlugin` themselves. */
const STARTER_PACKAGES: ReadonlySet<string> = new Set([
  'rest-starter',
  'microservice-starter',
  'full-stack-starter',
]);

/**
 * What an existing project's dependencies declare about its probe endpoints.
 *
 * Recorded in the member's manifest entry so the Kubernetes renderer — which sees
 * only the manifest — can decide between `httpGet` and `tcpSocket` probes. A
 * starter registers both plugins unconditionally, which is why any of them counts
 * for both. This is a dependency declaration, not proof of registration: a
 * project can declare the plugin and never register it, which the generated
 * README warns about alongside custom endpoint paths.
 *
 * @param installed - The bare `@setu-ts` package names the project declares
 * @returns Whether the member declares health probes and a metrics endpoint
 */
export function probeSupport(installed: ReadonlySet<string>): {
  readonly healthProbes: boolean;
  readonly metricsEndpoint: boolean;
} {
  const starter = [...STARTER_PACKAGES].some((pkg) => installed.has(pkg));
  return {
    healthProbes: starter || installed.has('health-plugin'),
    metricsEndpoint: starter || installed.has('metrics-plugin'),
  };
}

/**
 * Finds what a conversion that was killed before it finished moved under `apps/`.
 *
 * `setu.workspace.json` is written last, so a member's configuration without it is the sign, and so
 * is a manifest under another name while the project has none. The caller has checked that the
 * workspace manifest is absent. A project can keep services of its own under `apps/`, so there can
 * be more than one answer.
 *
 * @param fs - The filesystem to look through
 * @param project - The project directory (absolute)
 * @param planned - The member name this run would use
 * @returns The files found, relative to the project
 */
export async function stoppedConversion(
  fs: IFileSystem,
  project: string,
  planned: string,
): Promise<readonly string[]> {
  const kindOf = async (path: string): Promise<'file' | 'folder' | undefined> => {
    try {
      return (await fs.stat(joinPath(project, path))).isDirectory ? 'folder' : 'file';
    } catch (cause) {
      if (isMissingPath(cause)) return undefined;
      // A link that points to itself holds no member.
      if (
        path.startsWith(`${MEMBERS_DIR}/`) &&
        cause instanceof Error &&
        'code' in cause &&
        cause.code === 'ELOOP'
      )
        return undefined;
      throw cause;
    }
  };
  const manifestIn = async (folder: string): Promise<string | undefined> => {
    for (const name of ['package.json', 'deno.json', 'deno.jsonc']) {
      const path = folder === '' ? name : joinPath(folder, name);
      if ((await kindOf(path)) !== undefined) return path;
    }
    return undefined;
  };
  if ((await kindOf(MEMBERS_DIR)) !== 'folder') return [];
  const folders: string[] = [];
  for (const name of [...(await fs.readdir(joinPath(project, MEMBERS_DIR)))].sort()) {
    const folder = joinPath(MEMBERS_DIR, name);
    if ((await kindOf(folder)) === 'folder') folders.push(folder);
  }
  const own = joinPath(MEMBERS_DIR, planned);
  const configMoved = (await kindOf(CONFIG_MODULE)) === undefined;
  const configs: string[] = [];
  // While the project's own configuration is at the root, another service under `apps/` is not one
  // this run would write into. A conversion moves the manifest first, so a folder without one was
  // never adopted.
  for (const folder of configMoved ? folders : folders.filter((path) => path === own)) {
    const path = joinPath(folder, CONFIG_MODULE);
    if (
      (await kindOf(path)) !== undefined &&
      (!configMoved || (await manifestIn(folder)) !== undefined)
    )
      configs.push(path);
  }
  if (configMoved || configs.length > 0) return configs;
  // The manifest moves before the configuration. This run picks it up under the name it moved to,
  // and under another name would leave it behind.
  if ((await manifestIn('')) !== undefined || (await manifestIn(own)) !== undefined) return [];
  const manifests = await Promise.all(folders.map(manifestIn));
  return manifests.filter((path) => path !== undefined);
}

/** One entry a conversion will relocate. */
export interface AdoptedFile {
  /** Path relative to the project root, e.g. `src/routes/index.ts`. */
  readonly from: string;
  /** Path relative to the workspace root, e.g. `apps/orders/src/routes/index.ts`. */
  readonly to: string;
}

/** A file a conversion writes, rather than one it moves. */
export interface AdoptCreatedFile {
  /** Path relative to the workspace root, e.g. `apps/svc/.gitignore`. */
  readonly path: string;
  /** The file contents. */
  readonly contents: string;
  /** Generated output the CLI owns, so a conversion may append to it. */
  readonly managed?: boolean;
}

/** What planning a conversion produced. */
export type AdoptPlan =
  | {
      readonly ok: true;
      readonly files: readonly AdoptedFile[];
      /** Files to write beside the moves, through the same transaction. */
      readonly creates?: readonly AdoptCreatedFile[];
      /** A step the developer must take by hand, in the order it is reported. */
      readonly notes?: readonly string[];
      /**
       * The member's dotenv name when the generated `.env`/`.env.*` rules miss
       * it, recorded on the member so the managed root `.dockerignore` lists it.
       */
      readonly envFilePath?: string;
      /** The dotenv files the configuration loads, in order; `.env` when it names none. */
      readonly envPaths: readonly string[];
      /** What the configuration registers, read before it moves. */
      readonly config: AdoptedConfig;
      /** Whether it still registers the microservice template's empty static map. */
      readonly emptyStaticDiscovery: boolean;
      /** The `.dockerignore` lines the project added, relative to the member. */
      readonly dockerignore: readonly string[];
      /** Those lines that also reach the `libs/` folder left at the root, relative to it. */
      readonly libsDockerignore: readonly string[];
      /** The credentials file's top-level folder, pruned once it is empty. */
      readonly credentialsFolder?: string;
    }
  | { readonly ok: false; readonly message: string };

/**
 * Lists every file under a directory, relative to it.
 *
 * @param fs - The filesystem to read through
 * @param root - The directory to walk (absolute)
 * @param prefix - The relative prefix accumulated so far
 * @returns Relative paths of the files found
 */
export async function walkProjectFiles(
  fs: IFileSystem,
  root: string,
  prefix: string,
): Promise<readonly string[]> {
  const found: string[] = [];
  for (const entry of await fs.readdir(joinPath(root, prefix))) {
    const relative = prefix === '' ? entry : joinPath(prefix, entry);
    // A committed link would otherwise be FOLLOWED: a linked directory walked
    // and its files moved — deleting them where they live, outside the project.
    await assertInsideProject(fs, root, joinPath(root, relative));
    const stat = await fs.stat(joinPath(root, relative));
    if (stat.isDirectory) {
      // One push per file: a spread call with more than ~125,000 arguments
      // overflows the stack, and one folder can hold that many files.
      for (const file of await walkProjectFiles(fs, root, relative)) found.push(file);
    } else {
      found.push(relative);
    }
  }
  return found;
}

/**
 * Plans which of a project's files move into `apps/<member>/`.
 *
 * A directory in {@linkcode ADOPTED_ENTRIES} is walked, so nested source moves
 * with its parent; an entry that is not present is skipped, because the set spans
 * every template and no project has all of them.
 *
 * @param fs - The filesystem to read through
 * @param project - The existing project directory (absolute)
 * @param memberRoot - Where the member lands, relative to the workspace root
 * @returns The moves, or the refusal to print
 */
export async function planAdoption(
  fs: IFileSystem,
  project: string,
  memberRoot: string,
): Promise<AdoptPlan> {
  // The one file that makes this a Setu project. Without it there is no plugin
  // list to move and nothing here would produce a working member.
  const configPath = joinPath(project, CONFIG_MODULE);
  try {
    await fs.stat(configPath);
  } catch (cause) {
    if (!isMissingPath(cause)) {
      return { ok: false, message: inspectionFailureMessage(configPath, cause) };
    }
    return {
      ok: false,
      message:
        `No ${CONFIG_MODULE} in ${escapeName(project)}, so this is not a Setu project. ` +
        `A conversion needs one: it becomes the first member's application factory.`,
    };
  }

  const files: AdoptedFile[] = [];
  const notes: string[] = [];
  let source: string;
  try {
    source = new TextDecoder().decode(await fs.readFile(configPath));
  } catch (cause) {
    // Raced away after the `stat`: the move reports it, and no fact is recorded.
    if (!isMissingPath(cause)) {
      return { ok: false, message: inspectionFailureMessage(configPath, cause) };
    }
    source = '';
  }
  const config = readAdoptedConfig(await loadConfigParser(), source);
  const ast = await parseConfigAst(source);
  if (ast.undecidable?.timeout !== undefined)
    throw new ConfigParseTimeoutError(ast.undecidable.timeout, 'setu.config.ts');
  const { emptyStaticDiscovery } = ast;
  const credentials = credentialsEntry(config, memberRoot);
  if (credentials.note !== undefined) notes.push(credentials.note);
  const entries =
    credentials.path === undefined || ADOPTED_ENTRIES.includes(credentials.path)
      ? ADOPTED_ENTRIES
      : [...ADOPTED_ENTRIES, credentials.path];
  for (const entry of entries) {
    if (files.some((file) => file.from === entry)) continue;
    const entryPath = joinPath(project, entry);
    let isDirectory: boolean;
    try {
      isDirectory = (await fs.stat(entryPath)).isDirectory;
    } catch (cause) {
      // An entry the project does not have is normal: the set spans every
      // template. Anything else is a path this could not inspect, and planning
      // around it would move files out from under a project it never saw.
      if (!isMissingPath(cause)) {
        return { ok: false, message: inspectionFailureMessage(entryPath, cause) };
      }
      continue;
    }

    // Checked whatever its kind: a linked DIRECTORY with nothing inside it would
    // otherwise never be checked, since a directory is reached through its children.
    try {
      await assertInsideProject(fs, project, joinPath(project, entry));
    } catch (cause) {
      return { ok: false, message: cause instanceof Error ? cause.message : String(cause) };
    }

    if (!isDirectory) {
      files.push({ from: entry, to: joinPath(memberRoot, entry) });
      continue;
    }

    // A configured credentials FILE that is a folder is not one: moving it would take
    // everything in it, a repository or installed packages included.
    if (entry === credentials.path) {
      notes.push(
        `The credentials file "${escapeName(entry)}" is a folder, so it was not moved: ` +
          `make its path in ${joinPath(memberRoot, CONFIG_MODULE)} name the file, relative to ${memberRoot}.`,
      );
      continue;
    }

    // A walk fails on an entry it cannot stat — a dangling symlink, which git
    // commits happily, or an unreadable directory. Reported as a refusal, not
    // left to escape as an uncaught error that prints the raw path.
    let nested: readonly string[];
    try {
      nested = await walkProjectFiles(fs, project, entry);
    } catch (cause) {
      return {
        ok: false,
        message: `Cannot read every file under ${escapeName(joinPath(project, entry))}: ${escapeName(
          (cause instanceof Error ? cause.message : String(cause)).replace(/\.$/, ''),
        )}. Fix or remove that entry, then run this again.`,
      };
    }
    for (const path of nested) {
      files.push({ from: path, to: joinPath(memberRoot, path) });
    }
  }

  // The dotenv pair is not a static entry: its name comes from the project's own
  // `envFilePath`. It moves with the member because each member runs in
  // `apps/<member>/`, where `envFilePath: '.env'` would otherwise read nothing —
  // and the miss is silent because the generated config sets `envFileOptional`.
  let envFilePath: string | undefined;
  const creates: AdoptCreatedFile[] = [];
  const ignoreRules: string[] = [];
  const declaration = await envFileDeclaration(source, CONFIG_MODULE);
  const configuredPath =
    declaration.kind === 'paths' && declaration.paths.length === 1
      ? declaration.paths[0]
      : undefined;
  const memberIgnore = joinPath(memberRoot, '.gitignore');
  if (declaration.kind === 'unreadable')
    notes.push(
      `The CLI cannot tell which dotenv file ${CONFIG_MODULE} loads: move each one the application loads that is ` +
        `still at the root into ${memberRoot} by hand, and list it in ${memberIgnore}.`,
    );
  else if (declaration.kind === 'paths' && configuredPath === undefined) {
    const own = declaration.paths.filter((path) => !isEnvTestPath(path));
    const moving = new Set(files.map((file) => file.from));
    // Root and moving test files need no instruction. Other test files are
    // moved by hand and stay committed at the new path.
    const left = declaration.paths.filter((path) => {
      if (moving.has(path)) return false;
      if (!isEnvTestPath(path)) return true;
      return path.includes('/') && !ADOPTED_DIRECTORIES.includes(path.split('/')[0] ?? '');
    });
    const move =
      left.length > 0
        ? `Move those you have of ${left.join(', ')} into ${memberRoot} by hand`
        : undefined;
    const list = own.length > 0 ? `${own.join(', ')} in ${memberIgnore}` : undefined;
    if (move !== undefined || list !== undefined)
      notes.push(
        `${CONFIG_MODULE} names several dotenv files. ` +
          (move === undefined
            ? `List ${list}.`
            : list === undefined
              ? `${move}.`
              : `${move}, and list ${list}.`),
      );
  }
  // Inside a folder that moves, the file goes with it and its path still holds.
  const movesWithFolder =
    configuredPath?.includes('/') === true &&
    ADOPTED_DIRECTORIES.includes(configuredPath.split('/')[0] ?? '');
  if (movesWithFolder && files.some((file) => file.from === configuredPath)) {
    // The rule that hides it may be outside the project's own .gitignore files, such as in
    // `.git/info/exclude`, and would name the old path.
    ignoreRules.push(`/${configuredPath}`);
  }
  if (configuredPath !== undefined && !movesWithFolder) {
    if (configuredPath.split('/').some(isToolFolder)) {
      // `.git` is a file in a linked worktree, and moving it ends the repository.
      notes.push(
        `The configured envFilePath "${escapeName(configuredPath)}" belongs to Git or a tool, so it was not moved: ` +
          `make its path in ${joinPath(memberRoot, CONFIG_MODULE)} relative to ${memberRoot}.`,
      );
    } else if (configuredPath.includes('/')) {
      // A `.gitignore` pattern WITH a slash is anchored to its directory, so the
      // root rule would stop matching after the move. Left in place, with the step
      // named rather than silently unignored.
      notes.push(
        `The configured envFilePath "${configuredPath}" spans directories, so it was not moved: ` +
          `move it into ${joinPath(memberRoot, configuredPath)} by hand and add an ignore rule for ` +
          `it — a pattern containing a slash is anchored to its directory.`,
      );
    } else {
      const planned = new Set(files.map((file) => file.from));
      for (const [index, name] of [configuredPath, `${configuredPath}.example`].entries()) {
        if (planned.has(name)) {
          // `.env.test` always moves; here it is the file the application loads.
          if (index === 0 && isEnvTestPath(name)) ignoreRules.push(`/${name}`);
          continue;
        }
        const envPath = joinPath(project, name);
        let isDirectory: boolean;
        try {
          isDirectory = (await fs.stat(envPath)).isDirectory;
        } catch (cause) {
          if (!isMissingPath(cause)) {
            return { ok: false, message: inspectionFailureMessage(envPath, cause) };
          }
          // Absent: the example is optional, and a project need not commit either.
          continue;
        }
        if (isDirectory) continue;
        try {
          await assertInsideProject(fs, project, joinPath(project, name));
        } catch (cause) {
          return { ok: false, message: cause instanceof Error ? cause.message : String(cause) };
        }
        files.push({ from: name, to: joinPath(memberRoot, name) });
        // Only the dotenv file itself, never its `.example`, which stays committed.
        if (index === 0) {
          ignoreRules.push(`/${name}`);
          if (!isCoveredDotenvName(name)) envFilePath = name;
        }
      }
    }
  }

  // The root's anchored exception stops matching once the test file has moved, so
  // it is carried over, and only when the project still has it: a developer who
  // took the line out gets no other one.
  if (files.some((file) => file.from === ENV_TEST_FILE) && !configNamesEnvTest(source)) {
    let ignore: string | undefined;
    let test: string | undefined;
    try {
      ignore = await readExistingText(fs, joinPath(project, '.gitignore'));
      test = await readExistingText(fs, joinPath(project, ENV_TEST_FILE));
    } catch (cause) {
      return { ok: false, message: inspectionFailureMessage(project, cause) };
    }
    const kept = ignoreRulesOf(ignore ?? '').includes(ENV_TEST_IGNORE_LINE);
    if (kept && test !== undefined && isGeneratedEnvTest(test))
      ignoreRules.push(ENV_TEST_IGNORE_LINE);
    else if (kept && test !== undefined)
      notes.push(
        `The root .gitignore line ${ENV_TEST_IGNORE_LINE} does not cover ` +
          `${joinPath(memberRoot, ENV_TEST_FILE)}: to keep the file committed, add the line to ` +
          `${joinPath(memberRoot, '.gitignore')}.`,
      );
  }
  const carried = await carriedIgnoreRules(
    fs,
    project,
    files.map((file) => file.from),
    memberRoot,
  );
  if (!carried.ok) return carried;
  if (carried.hidesMembers !== undefined)
    notes.push(
      `The rule ${escapeName(carried.hidesMembers)} in .gitignore makes Git ignore the moved project ` +
        'under apps/. Change it before you commit: a list of exceptions starts with /* and needs ' +
        '!/apps/ and the new root files.',
    );
  // In an ignore file the last match decides: the conversion's own rules come last,
  // and of a repeated rule the last copy is the one kept.
  const memberRules = [
    ...new Set([...carried.folders, ...carried.lines, ...ignoreRules].reverse()),
  ].reverse();
  if (memberRules.length > 0) {
    const gitignore = await memberGitignore(fs, project, memberRoot, memberRules);
    if (!gitignore.ok) return { ok: false, message: gitignore.message };
    creates.push(gitignore.file);
  }

  // A member's own generated file can land on a path a repository committed as a
  // link — `apps/<member>/.gitignore` is the one that happens. Refused here,
  // before either a dry run prints a plan or the transaction moves the first file.
  for (const file of creates) {
    try {
      await assertInsideProject(fs, project, joinPath(project, file.path));
    } catch (cause) {
      return { ok: false, message: cause instanceof Error ? cause.message : String(cause) };
    }
  }

  const ignored = await projectDockerignoreLines(
    fs,
    project,
    envFilePath === undefined ? [] : [envFilePath],
  );
  if (!ignored.ok) return ignored;
  // Stays at the root, where npm resolves it as shared packages and every image copies it.
  const libsPath = joinPath(project, LIBS_DIR);
  let ownLibs: boolean;
  try {
    // Behind a link the rules name the folder it points at, and none of them would name libs/.
    if (ignored.lines.length > 0) await assertInsideProject(fs, project, libsPath);
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    return {
      ok: false,
      message: `${reason} If ${LIBS_DIR}/ is a link, the rules of the project's ${DOCKERIGNORE} cannot be carried to it.`,
    };
  }
  try {
    ownLibs = (await fs.stat(libsPath)).isDirectory;
  } catch (cause) {
    if (!isMissingPath(cause)) {
      return { ok: false, message: inspectionFailureMessage(libsPath, cause) };
    }
    ownLibs = false;
  }
  const libsDockerignore: string[] = [];
  let recorded = 0;
  for (const line of ownLibs ? ignored.lines : []) {
    for (const rule of rulesInsideLibs(line)) {
      const problem = dockerignoreLineProblem(rule);
      if (problem !== undefined) return dockerignoreLineRefusal(project, line, problem);
      if (libsDockerignore.includes(rule)) continue;
      recorded += rule.length;
      if (recorded > MAX_RECORDED_LIBS_RULES) {
        return {
          ok: false,
          message:
            `${escapeName(joinPath(project, DOCKERIGNORE))} needs more than ${MAX_RECORDED_LIBS_RULES / 1024} KiB of rules for ${LIBS_DIR}/. ` +
            `Use fewer rules, or fewer ** in one rule, then run setu adopt again.`,
        };
      }
      libsDockerignore.push(rule);
    }
  }
  const whole = libsDockerignore.filter(leavesNothing);
  if (whole.length > 0)
    notes.push(
      `Your ${DOCKERIGNORE} leaves out all of ${LIBS_DIR}/, so no image gets it: before a member uses ` +
        `code from ${LIBS_DIR}/, remove ${whole.map((rule) => `"${rule}"`).join(' and ')} from libsDockerignore in setu.workspace.json and run setu sync.`,
    );

  return {
    ok: true,
    files,
    config,
    emptyStaticDiscovery,
    dockerignore: ignored.lines,
    libsDockerignore,
    envPaths: declaration.kind === 'paths' ? declaration.paths : ['.env'],
    ...(credentials.path?.includes('/') === true
      ? { credentialsFolder: credentials.path.slice(0, credentials.path.indexOf('/')) }
      : {}),
    ...(envFilePath === undefined ? {} : { envFilePath }),
    ...(notes.length === 0 ? {} : { notes }),
    ...(creates.length === 0 ? {} : { creates }),
  };
}

/** The lines a project's own ignore file contributes, or why it cannot be read. */
type IgnoreLines =
  | {
      readonly ok: true;
      readonly lines: readonly string[];
      /** Rules like `/dist/`: a folder the member writes later, at its own top level. */
      readonly folders: readonly string[];
      /** The root rule that ignores the member's folder, when one does. */
      readonly hidesMembers?: string;
    }
  | { readonly ok: false; readonly message: string };

/**
 * The root `.gitignore` rules the moved files still need.
 *
 * A rule with a slash before its end is anchored to the folder of its file, so
 * `/prisma/dev.db` stops matching once the database is `apps/<member>/prisma/dev.db`,
 * and the next `git add` would commit it. When the project has such a rule for
 * something that moves, all of its rules are repeated in the member, in order:
 * a later rule can undo an earlier one, so a selection could answer differently.
 *
 * @param fs - The filesystem to read through
 * @param project - The project directory (absolute)
 * @param moved - The files that move, relative to the project
 * @param memberRoot - The folder they move to, relative to the project
 * @returns The rules, none when nothing anchored moves, or the refusal to print
 */
async function carriedIgnoreRules(
  fs: IFileSystem,
  project: string,
  moved: readonly string[],
  memberRoot: string,
): Promise<IgnoreLines> {
  const path = joinPath(project, '.gitignore');
  let text: string | undefined;
  try {
    // Git does not follow a linked ignore file either.
    await assertInsideProject(fs, project, path);
    text = await readExistingText(fs, path);
  } catch (cause) {
    return { ok: false, message: inspectionFailureMessage(path, cause) };
  }
  const lines = ignoreRulesOf(text ?? '')
    // Carried by its own rule, which also asks whose file `.env.test` is.
    .filter((line) => line !== ENV_TEST_IGNORE_LINE);
  const folders = new Set(moved.map((file) => file.split('/')[0]));
  const reachesAMove = lines.some((line) => {
    const pattern = line.replace(/^!/, '').trimEnd();
    if (!/\/[^/]/.test(pattern)) return false;
    const [first = ''] = pattern.replace(/^\//, '').split('/');
    return first !== '**' && (folders.has(first) || /[*?[\\]/.test(first));
  });
  const hides = ruleHidingFolder(lines, memberRoot);
  return {
    ok: true,
    lines: reachesAMove ? lines : [],
    folders: lines.filter((line) => /^\/[^/*?[\\]+\/$/.test(line.trimEnd())),
    ...(hides === undefined ? {} : { hidesMembers: hides }),
  };
}

/**
 * The largest existing member `.gitignore` a generated rule is appended to.
 *
 * The file is generated output, not a data file, so anything this size is not
 * something the conversion wrote or a developer edited by hand — and reading it
 * is the one path where a committed link or special file could consume memory
 * without bound before the containment check below has a say.
 */
const MAX_MEMBER_GITIGNORE_BYTES = 64 * 1024;

/** The result of planning the member's own `.gitignore`: the file, or why it was refused. */
type MemberGitignorePlan =
  | { readonly ok: true; readonly file: AdoptCreatedFile }
  | { readonly ok: false; readonly message: string };

/**
 * Where a member's own ignore rules are.
 *
 * @param memberRoot - The member, relative to the workspace root
 * @returns The path of its `.gitignore`
 */
function memberIgnorePath(memberRoot: string): string {
  return joinPath(memberRoot, '.gitignore');
}

/**
 * Plans the member's own `.gitignore` for the ignored files the conversion moves.
 *
 * A root rule such as `/.env` is anchored to the repository root and stops
 * matching the file once it lives under `apps/<member>/`. A nested `.gitignore`
 * is anchored to its own directory, so the same line keeps the moved file
 * ignored whatever the root rule says.
 *
 * Written through the conversion's ordinary write batch, not here: an
 * interrupted adopt rolls it back with everything else.
 *
 * **Checked before it is read.** This path is predictable, so a repository can
 * commit a link or a special file there: a link to `/dev/zero` reads forever and
 * a FIFO never returns. The containment check runs first (refusing a link, as
 * every other path does), then the kind and size are read from `stat` — only a
 * regular file under the size bound is opened at all.
 *
 * @param fs - The filesystem to read the member path through
 * @param project - The project root (absolute)
 * @param memberRoot - Where the member lands, relative to the workspace root
 * @param rules - The rules the moved files need, in order
 * @returns The file the conversion should write, or the refusal to print
 */
async function memberGitignore(
  fs: IFileSystem,
  project: string,
  memberRoot: string,
  rules: readonly string[],
): Promise<MemberGitignorePlan> {
  const path = memberIgnorePath(memberRoot);
  const target = joinPath(project, path);
  let existing = '';
  let metadata: StatResult | undefined;
  try {
    metadata = await fs.stat(target);
  } catch (cause) {
    if (!isMissingPath(cause)) {
      return { ok: false, message: inspectionFailureMessage(target, cause) };
    }
    // The member directory is new, so this is the normal case. A pre-existing
    // file is appended to rather than overwritten.
  }
  if (metadata !== undefined) {
    try {
      await assertInsideProject(fs, project, target);
    } catch (cause) {
      return { ok: false, message: cause instanceof Error ? cause.message : String(cause) };
    }
    if (!metadata.isFile) {
      return {
        ok: false,
        message:
          `${escapeName(target)} is not a regular file, so Setu will not append the member's ` +
          'ignore rule to it. Replace it with a file, or remove it, then run this again.',
      };
    }
    if (metadata.size > MAX_MEMBER_GITIGNORE_BYTES) {
      return {
        ok: false,
        message:
          `${escapeName(target)} is ${metadata.size} bytes, larger than the 64 KiB a generated ` +
          'ignore rule is appended to. Trim it, then run this again.',
      };
    }
    try {
      existing = new TextDecoder().decode(await fs.readFile(target));
    } catch (cause) {
      // A file that exists but cannot be read is refused, not treated as absent:
      // appending to it would need contents nobody saw, and the writer's own
      // read would fail after the moves.
      if (!isMissingPath(cause)) {
        return { ok: false, message: inspectionFailureMessage(target, cause) };
      }
      // Raced away after the `stat`: a new member's contents are the right answer.
    }
  }
  const comment =
    '# Generated by `setu adopt`: rules for files that moved here, anchored to this folder.';
  const added = rules.map((rule) => `${rule}\n`).join('');
  const contents =
    existing === ''
      ? `${comment}\n${added}`
      : `${existing.endsWith('\n') ? existing : `${existing}\n`}${added}`;
  return { ok: true, file: { path, contents, managed: true } };
}

/**
 * Where the credentials file is, as a path that can move with the member.
 *
 * `SecretsPlugin` opens the path relative to the process's directory, which is the
 * member's own once the project is one, so the file has to move with it.
 *
 * @param config - What the configuration says
 * @param memberRoot - Where the member lands, relative to the workspace root
 * @returns The path to move when it is there, or the step to take by hand
 */
function credentialsEntry(
  config: AdoptedConfig,
  memberRoot: string,
): { readonly path?: string; readonly note?: string } {
  const { credentials } = config;
  if (credentials.kind === 'default') return { path: DEFAULT_CREDENTIALS_FILE };
  if (credentials.kind === 'unreadable') {
    return {
      note:
        `setu could not tell from ${CONFIG_MODULE} which credentials file the app reads, so none was moved: ` +
        `move it under ${memberRoot} by hand if its path is relative.`,
    };
  }
  // An absolute path names the same file wherever the process starts.
  if (credentials.path.startsWith('/')) return {};
  const segments = credentials.path.split('/').filter((segment) => segment !== '.');
  if (segments.length === 0 || segments.some((segment) => segment === '..' || segment === '')) {
    return {
      note:
        `The credentials file "${escapeName(credentials.path)}" is outside the project, so it was not moved: ` +
        `make its path in ${joinPath(memberRoot, CONFIG_MODULE)} relative to ${memberRoot}.`,
    };
  }
  // Inside a folder that moves whole, the file goes along and its path still holds.
  if (ADOPTED_DIRECTORIES.includes(segments[0] ?? '')) return {};
  if (segments.some(isToolFolder)) {
    return {
      note:
        `The credentials file "${escapeName(credentials.path)}" is in a folder that Git or a tool owns, so it was not moved: ` +
        `make its path in ${joinPath(memberRoot, CONFIG_MODULE)} relative to ${memberRoot}.`,
    };
  }
  return { path: segments.join('/') };
}

/** Folders of Git, this CLI and the package manager: a configured credentials path adds no move out of one. */
const TOOL_FOLDERS: ReadonlySet<string> = new Set(['.git', '.setu-ts', 'node_modules']);

/**
 * Whether a path segment names one of those folders.
 *
 * Compared as the most forgiving filesystem would: macOS and Windows ignore letter
 * case, and Windows drops trailing dots and spaces and splits on a backslash.
 */
function isToolFolder(segment: string): boolean {
  return segment
    .split('\\')
    .some((name) => TOOL_FOLDERS.has(name.toLowerCase().replace(/[. ]+$/, '')));
}

/** The lines a project added to its `.dockerignore`, or why it cannot be adopted. */
type DockerignoreLines =
  | { readonly ok: true; readonly lines: readonly string[] }
  | { readonly ok: false; readonly message: string };

/**
 * The most text `libsDockerignore` may hold. Each `**` of a rule can add a rule nearly as long, and
 * the manifest reader refuses a file over 1 MiB.
 */
const MAX_RECORDED_LIBS_RULES = 64 * 1024;

/** Leaves out the examples that the root's ignore file keeps. */
const EXAMPLE_RULE = '**/.env.example';

/** The refusal for a line of the project's own that the root's ignore file cannot carry. */
function dockerignoreLineRefusal(
  project: string,
  line: string,
  problem: string,
): { readonly ok: false; readonly message: string } {
  return {
    ok: false,
    message:
      `${escapeName(joinPath(project, DOCKERIGNORE))} has the line "${escapeName(line.length > 200 ? `${line.slice(0, 200)}…` : line)}", which ${problem}. ` +
      `Docker reads only the workspace root's ${DOCKERIGNORE}, which this CLI writes, so adopt cannot carry that line there. ` +
      `Rewrite it as plain rules naming what to leave out, then run setu adopt again.`,
  };
}

/**
 * Reads the lines a project added to its own `.dockerignore`.
 *
 * Docker reads only the ignore file at the root of the build context, which a
 * workspace renders from its manifest, so the project's own lines have to be
 * recorded there or the image would gain the files they keep out.
 *
 * A line that negates a rule is refused. Rendered at the root it could copy a
 * secret back into an image, and dropped it would empty the image of a project
 * that ignores everything and lists what to keep.
 *
 * @param fs - The filesystem to read through
 * @param project - The project directory (absolute)
 * @param envFilePaths - Dotenv names the manifest already records
 * @returns The lines, relative to the member, or the refusal to print
 */
async function projectDockerignoreLines(
  fs: IFileSystem,
  project: string,
  envFilePaths: readonly string[],
): Promise<DockerignoreLines> {
  const path = joinPath(project, DOCKERIGNORE);
  let text: string | undefined;
  try {
    text = await readExistingText(fs, path);
  } catch (cause) {
    return { ok: false, message: inspectionFailureMessage(path, cause) };
  }
  // Every release rendered these rules; only the comments between them changed.
  const generated = new Set([
    ...renderDockerignore('standalone').split('\n'),
    ...renderDockerignore('workspace').split('\n'),
    // Releases before 0.15.0 left these out at every depth.
    '**/dist',
    '**/build',
  ]);
  const lines: string[] = [];
  let leavesOutExample = false;
  for (const raw of (text ?? '').replace(/^\uFEFF/, '').split('\n')) {
    const line = raw.trim();
    if (line === '**/.env.*') leavesOutExample = true;
    if (line === '!**/.env.example') leavesOutExample = false;
    if (line === '' || line.startsWith('#') || generated.has(line)) continue;
    const relative = line.replace(/^\/+/, '');
    // Docker ignores this rule, so the project never had it.
    if (namesOwnFolder(relative)) continue;
    if (envFilePaths.includes(relative) || lines.includes(relative)) continue;
    const problem =
      dockerignoreLineProblem(relative) ??
      (cannotBeCarried(relative)
        ? 'uses pattern syntax this CLI cannot carry to another folder'
        : undefined);
    if (problem !== undefined) return dockerignoreLineRefusal(project, line, problem);
    lines.push(relative);
  }
  // The root file keeps every `.env.example` for the image; this project did not.
  if (leavesOutExample && !lines.includes(EXAMPLE_RULE)) lines.push(EXAMPLE_RULE);
  return { ok: true, lines };
}

/** What a single move did. */
export type MoveOutcome = { readonly ok: true } | { readonly ok: false; readonly message: string };

/**
 * Moves one file: rename when the filesystem can, else copy, verify, then
 * delete the original.
 *
 * The rename moves the entry itself, so the journaled transaction undoes it by
 * renaming back and the moved bytes are never read — size does not matter. It
 * never replaces an entry that exists when it checks (see `renameFile` for the
 * race) and never follows a link at the source. The copy
 * fallback runs where the filesystem has no rename and after an EXDEV refusal
 * (a move across devices); there the verification is a byte-length comparison
 * rather than a hash — enough to catch a truncated write, which is the failure
 * that would otherwise delete the only copy — and the journal's snapshot keeps
 * its 1 MiB rule for that path.
 *
 * @param fs - The filesystem to move through
 * @param project - The project root the paths are relative to (absolute)
 * @param file - The move to perform
 * @returns Whether it completed
 */
export async function moveFile(
  fs: ICliFileSystem,
  project: string,
  file: AdoptedFile,
): Promise<MoveOutcome> {
  const from = joinPath(project, file.from);
  const to = joinPath(project, file.to);

  try {
    // Both ends: the source was checked when planned, but a destination under a
    // committed `apps` link would put the moved files outside the project.
    await assertInsideProject(fs, project, from);
    await assertInsideProject(fs, project, to);
    const parent = to.slice(0, to.lastIndexOf('/'));
    if (parent !== '') await fs.mkdir(parent, { recursive: true });
    if (fs.renameFile !== undefined) {
      try {
        await fs.renameFile(from, to);
        return { ok: true };
      } catch (cause) {
        // A different device cannot rename; the copy below can — and the copy
        // is bounded: its journal snapshot refuses anything over 1 MiB. Check
        // that here, from metadata before any read, so an oversized file is not
        // read and written in full before the refusal.
        if (!(cause instanceof Error && 'code' in cause && cause.code === 'EXDEV')) throw cause;
        const stat = await fs.stat(from);
        if (!stat.isFile) {
          throw new Error(
            `${escapeName(file.from)} crosses devices, so adopt must copy it, and it copies ` +
              'only a regular file',
            { cause },
          );
        }
        if (stat.size > MAX_EXISTING_FILE_BYTES) {
          throw new Error(
            `${escapeName(file.from)} crosses devices, so adopt must copy it, and it copies ` +
              `at most 1 MiB; this file is ${stat.size} bytes — move it out of the project first`,
            { cause },
          );
        }
      }
    }
    const bytes = await fs.readFile(from);
    await fs.writeFile(to, bytes);

    const written = await fs.readFile(to);
    if (written.byteLength !== bytes.byteLength) {
      return {
        ok: false,
        message:
          `Copied ${escapeName(file.from)} to ${escapeName(file.to)} but the copy is ` +
          `${written.byteLength} bytes against ${bytes.byteLength} — the original is untouched.`,
      };
    }

    // Only now. A crash before this leaves the file in both places, which is
    // recoverable; the other order loses it.
    await fs.rm(from);
    return { ok: true };
  } catch (cause) {
    return {
      ok: false,
      message: `Failed to move ${escapeName(file.from)} to ${escapeName(file.to)}: ${escapeName(
        cause instanceof Error ? cause.message : String(cause),
      )}`,
    };
  }
}

/**
 * Removes an adopted directory once every file under it has moved.
 *
 * Without this the project keeps an empty `src/` (and `app/`, `test/`) at the
 * workspace root: `moveFile` deletes files, and a directory whose files have all
 * left is still there. An empty `src/` beside `apps/` reads as a second place
 * source might live.
 *
 * It removes ONLY a directory it can prove is empty of files, and reports the
 * ones it cannot — a symlink, or something a walk cannot classify, is left alone
 * rather than deleted recursively on an assumption.
 *
 * @param fs - The filesystem to prune through
 * @param project - The project root (absolute)
 * @param directories - Top-level directory names that were adopted
 * @returns The directories left in place, with files still in them
 */
export async function pruneAdoptedDirectories(
  fs: IFileSystem,
  project: string,
  directories: readonly string[],
): Promise<readonly string[]> {
  const kept: string[] = [];
  for (const directory of directories) {
    const path = joinPath(project, directory);
    try {
      if (!(await fs.stat(path)).isDirectory) continue;
      const remaining = await walkProjectFiles(fs, project, directory);
      if (remaining.length > 0) {
        kept.push(directory);
        continue;
      }
      await fs.rm(path, { recursive: true });
    } catch {
      // Unreadable or already gone: nothing to prune, and nothing to report — the
      // move itself would have failed loudly first.
    }
  }
  return kept;
}

/**
 * Rewrites the member's entry to bind its allocated port.
 *
 * A standalone project's entry reads `PORT` from the runtime services (defaulting
 * to `3000`) — today with `drainTimeoutMs: 10_000` beside it, and an entry an
 * earlier release wrote carries the read alone — or it carries the legacy literal
 * `3000` from before the read. The read appears twice the entry binds the port:
 * in the start call and, on Node and Bun, in the listening banner. A member
 * binds the port the workspace allocated it, read from the generated discovery
 * module, so the port it binds and the port its siblings dial stay ONE datum:
 * every occurrence of the read, and the literal start call, become the symbol.
 *
 * Returns `undefined` when either piece is missing — the start line or the
 * `createApp` import — because a developer may have changed the entry, and the
 * caller then reports the two lines to change rather than guessing at an edit.
 *
 * @param entry - The existing entry's contents
 * @param symbol - The exported constant to bind instead
 * @param specifier - The module to import it from
 * @returns The rewritten entry, or undefined when it does not match
 */
export function rewriteEntryPort(
  entry: string,
  symbol: string,
  specifier: string,
): string | undefined {
  // The shipped forms. The current entry reads PORT from the runtime services
  // with the drain bound beside it (M143j), an entry an earlier release wrote
  // carries the read alone, and a project scaffolded before the read (X4-10)
  // carries the literal. Quotes are either kind because Prettier may have
  // rewritten the file, and the read is logical-or since M140b and nullish
  // before it.
  const PORT_READ = /Number\(runtime\.env\.PORT (?:\|\||\?\?) (['"])3000\1\)/g;
  const START_CALLS: readonly RegExp[] = [
    /await app\.start\(\{ port: Number\(runtime\.env\.PORT (?:\|\||\?\?) (['"])3000\1\), drainTimeoutMs: 10_000 \}\);/,
    /await app\.start\(\{ port: Number\(runtime\.env\.PORT (?:\|\||\?\?) (['"])3000\1\) \}\);/,
    /await app\.start\(\{ port: 3000 \}\);/,
  ];
  const binding = START_CALLS.map((shape) => shape.exec(entry)).find((match) => match !== null);
  if (binding === undefined) return undefined;

  // The import goes immediately after the createApp import, wherever that is and
  // whichever quote style the file uses. Without it there is no `createApp` call
  // to keep the port beside, so the entry is not the shape this rewrites.
  //
  // Matched line by line rather than with a regex: `import { [^}]+ } from …`
  // backtracks quadratically on a line that repeats `import { ` thousands of
  // times, and this file's contents are project-supplied.
  const modulePath = `./${CONFIG_MODULE}`;
  const suffixes = [` } from '${modulePath}';`, ` } from "${modulePath}";`];
  const lines = entry.split('\n');
  let configImportLine = '';
  let configImportIndex = -1;
  for (const [index, line] of lines.entries()) {
    if (!line.startsWith('import { ')) continue;
    const suffix = suffixes.find((candidate) => line.endsWith(candidate));
    if (suffix === undefined) continue;
    const middle = line.slice('import { '.length, line.length - suffix.length);
    if (middle === '' || middle.includes('}')) continue;
    configImportLine = line;
    configImportIndex = index;
    break;
  }
  if (configImportIndex === -1) return undefined;

  const afterImport =
    lines.slice(0, configImportIndex).reduce((total, line) => total + line.length + 1, 0) +
    configImportLine.length;
  const withImport =
    entry.slice(0, afterImport) +
    `\nimport { ${symbol} } from '${specifier}';` +
    entry.slice(afterImport);

  // The port is one datum everywhere the entry binds it: the start call and —
  // on Node and Bun — the banner repeat the same read, so every occurrence
  // becomes the symbol. The literal start call has no read to replace; its
  // whole call is rewritten instead.
  return withImport
    .replace(PORT_READ, symbol)
    .replace(binding[0], `await app.start({ port: ${symbol} });`);
}
