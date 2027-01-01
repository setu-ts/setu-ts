/**
 * Loading the target project's application factory.
 *
 * This is the one place the CLI imports user code. It resolves
 * `setu.config.ts` (or `--config <path>`), imports it for real
 * (`utils/ts-loader.ts`), and validates that it exports the factory the contract requires
 * — each failure naming the resolved path and what was expected.
 *
 * @module
 */

import type { IApplication } from '@setu-ts/common';
import { CONFIG_EXPORT, CONFIG_MODULE } from './constants.ts';
import { joinPath, toFileUrl } from './utils/file-writer.ts';
import { escapeName } from './utils/names.ts';
import { memberPath } from './utils/member-path.ts';
import {
  MEMBERS_DIR,
  manifestProblemDetail,
  readWorkspaceManifest,
  WORKSPACE_MANIFEST,
  type WorkspaceManifest,
  type WorkspaceMember,
} from './workspace/manifest.ts';
import { importModule, type ModuleLoader } from './schematics/custom.ts';
import { isMissingPath } from './utils/filesystem-errors.ts';
import type { WorkersEnv } from './utils/workers-env.ts';
import type { IFileSystem } from '@setu-ts/common';

/**
 * A stand-in for one Cloudflare binding, for command discovery only.
 *
 * `setu commands` calls `createApp()` to find plugin-contributed verbs, and a
 * Workers project's factory takes the platform `env`. The scaffolded default of
 * `{}` survived only while nothing READ a binding — but every documented
 * binding-backed composition (`new D1Adapter(env.DB)`,
 * `new KvSessionStore(env.SESSIONS)`, `new DurableObjectLock(env.LOCKS)`) is
 * constructed eagerly in the plugin list, because those options are read before
 * any application exists. So the moment a project followed the D1 or session
 * docs, `setu commands` and every plugin verb stopped working — with an error
 * that was correct and useless: the binding was absent because the CLI passed no
 * env, not because `wrangler.toml` was wrong (X9-3).
 *
 * Every binding guard in `cloudflare-plugin` is a `hasMethods` check
 * (`prepare`/`batch`, `get`/`put`/`delete`/`list`, `idFromName`/`get`, …),
 * except the KV guard, which also refuses a binding that has the R2-only
 * `head` or `createMultipartUpload` methods. So a stand-in for a
 * `[[kv_namespaces]]` binding omits those two, and every other stand-in
 * answers every property with a function.
 *
 * Calling one THROWS rather than returning a fake value: discovery must not
 * silently perform I/O against a stub, and no discovery path invokes a binding.
 *
 * @param omitted - Property names the stand-in must not answer, for a KV namespace
 * @returns A structurally-valid inert binding
 */
function inertBinding(omitted: readonly string[] = []): unknown {
  return new Proxy(
    {},
    {
      get: (_target, property) => {
        if (typeof property === 'string' && omitted.includes(property)) return undefined;
        if (property === Symbol.toPrimitive || property === 'toString') {
          return () => '[setu discovery stub]';
        }
        return () => {
          throw new Error(
            'A Cloudflare binding was called while `setu` ran the application, which gets inert ' +
              'bindings here. Construct clients at startup but do not read through them, or pass ' +
              '--config <module> with a createApp() that builds the application without them.',
          );
        };
      },
    },
  );
}

/**
 * The `env` a discovery-time `createApp()` receives.
 *
 * Lists what the Workers project declares, because the runtime and
 * `CloudflarePlugin` read `env` by listing it: the variables with their values,
 * the bindings as {@linkcode inertBinding}s. Any other name still answers with an
 * inert binding, so a project that declares nothing builds as before.
 *
 * @param declared - What `wrangler.toml` and `.dev.vars` declare
 * @returns A proxy env whose every binding is structurally valid and inert
 */
function discoveryEnv(declared: WorkersEnv): Readonly<Record<string, unknown>> {
  const kv = new Set(declared.kvBindings ?? []);
  const known: Record<string, unknown> = {
    ...Object.fromEntries(
      declared.bindings.map((name) =>
        kv.has(name)
          ? [name, inertBinding(['head', 'createMultipartUpload'])]
          : [name, inertBinding()],
      ),
    ),
    ...declared.variables,
  };
  return new Proxy(known, {
    get: (target, property) =>
      typeof property !== 'string'
        ? undefined
        : Object.hasOwn(target, property)
          ? target[property]
          : inertBinding(),
  });
}

/**
 * Loads the project's config module by URL.
 *
 * Shares {@linkcode ModuleLoader}'s shape and default implementation — both
 * import an ES module by absolute URL — so there is one lazy-import mechanism
 * in this package, not two.
 */
export type AppLoader = ModuleLoader;

/**
 * Resolves the path of the module the application factory is loaded from.
 *
 * @param dir - The project root (absolute; see `resolveDir`)
 * @param config - The `--config` override, when supplied
 * @returns The absolute path to the config module
 */
export function configModulePath(dir: string, config?: string): string {
  if (config === undefined || config === '') return joinPath(dir, CONFIG_MODULE);
  return config.startsWith('/') ? joinPath(config) : joinPath(dir, config);
}

/**
 * Reports whether the project has a config module at all.
 *
 * Checked separately from loading so "this project has no `setu.config.ts`"
 * can be a distinct, actionable message rather than an import failure.
 *
 * @param fs - The filesystem to probe
 * @param dir - The project root (absolute)
 * @param config - The `--config` override, when supplied
 * @returns True when the module exists
 */
export async function configModuleExists(
  fs: IFileSystem,
  dir: string,
  config?: string,
): Promise<boolean> {
  try {
    await fs.stat(configModulePath(dir, config));
    return true;
  } catch {
    return false;
  }
}

/**
 * Narrows an unknown value to something usable as an application.
 *
 * Validated where the seam is injected rather than at first use, so a config
 * module that returns the wrong thing fails immediately with a clear message
 * instead of throwing somewhere inside dispatch.
 *
 * @param value - The value `createApp()` resolved to
 * @returns True when it carries the members this command needs
 */
function isApplication(value: unknown): value is IApplication {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<IApplication>;
  return (
    typeof candidate.start === 'function' &&
    typeof candidate.stop === 'function' &&
    typeof candidate.services === 'object' &&
    candidate.services !== null
  );
}

/**
 * When the CLI looks for an install at a workspace root, said once for both
 * refusals: {@linkcode installSearchDirs} widens only for a listed `apps/<name>`.
 */
const ROOT_INSTALL_RULE =
  "the CLI finds a workspace root's install only for a member at apps/<name> listed in that " +
  "root's setu.workspace.json";

/** The Deno manifests whose presence marks a project as a Deno target. */
const DENO_MANIFESTS = ['deno.json', 'deno.jsonc'] as const;

/**
 * The Deno manifest Deno itself reads in a directory: the first of
 * {@linkcode DENO_MANIFESTS} present, so `deno.json` wins over `deno.jsonc`.
 *
 * @param fs - The CLI's filesystem
 * @param dir - The directory (absolute)
 * @returns Its manifest path, or `undefined` when it has none
 */
async function denoManifestIn(fs: IFileSystem, dir: string): Promise<string | undefined> {
  for (const name of DENO_MANIFESTS) {
    if (await exists(fs, joinPath(dir, name))) return joinPath(dir, name);
  }
  return undefined;
}

/** Whether a path exists on the CLI's filesystem. */
async function exists(fs: IFileSystem, path: string): Promise<boolean> {
  try {
    await fs.stat(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * The directory above `path`, or `undefined` at a root.
 *
 * Splits on either separator, because a Windows path arrives with backslashes:
 * cutting at the last `/` alone would turn `C:\repo\apps\api` into the
 * PREFIX `C:\repo\apps\ap` — a sibling Node never resolves through.
 * `joinPath` never resolves `..`, so the parent is the text before the last
 * separator; a POSIX root, a drive root (`C:\`, `C:`) and a UNC share root
 * (`\\server\share`) have none.
 *
 * @param path - An absolute directory
 * @returns Its parent, or `undefined` when it is a root
 */
export function parentDir(path: string): string | undefined {
  const trimmed = path.length > 1 ? path.replace(/[\\/]+$/, '') : path;
  if (trimmed === '' || trimmed === '/' || /^[A-Za-z]:$/.test(trimmed)) return undefined;
  if (/^\\\\[^\\]+\\[^\\]+$/.test(trimmed)) return undefined;
  const cut = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  if (cut < 0) return undefined;
  if (cut === 0) return '/';
  const parent = trimmed.slice(0, cut);
  return /^[A-Za-z]:$/.test(parent) ? `${parent}\\` : parent;
}

/**
 * The directories whose `node_modules` may install a Deno project's framework:
 * the project, and — when it is a member of a workspace — each ancestor up to
 * and including that workspace's root. Outside a workspace, the project alone.
 *
 * An ancestor counts as this project's workspace only when its
 * {@linkcode WORKSPACE_MANIFEST} is one this CLI can read AND lists a member at
 * exactly `<ancestor>/apps/<name>` = the project. The mere presence of the file
 * is not enough: a `setu.workspace.json` planted beside a planted
 * `node_modules/@setu-ts/kernel` in a shared parent would otherwise widen the
 * search to reach it.
 *
 * @param fs - The CLI's filesystem
 * @param dir - The project root (absolute)
 * @returns The directories, nearest first
 */
export async function installSearchDirs(fs: IFileSystem, dir: string): Promise<string[]> {
  const found = await workspaceMemberOf(fs, dir);
  if (found === undefined) return [dir];
  const chain: string[] = [];
  for (let current: string | undefined = dir; current !== undefined; current = parentDir(current)) {
    chain.push(current);
    if (current === found.root) break;
  }
  return chain;
}

/**
 * The workspace a project is a member of, by the rule {@linkcode installSearchDirs} states.
 *
 * One lookup for every caller that needs the member itself, not only its
 * directories — `setu sync` renders the member's transport module from it (M138)
 * — so no two callers can disagree about whether a directory is a member.
 *
 * @param fs - The CLI's filesystem
 * @param dir - The project root (absolute)
 * @returns The workspace root, its manifest, the member and the read's warnings,
 *   or `undefined` outside one
 */
export async function workspaceMemberOf(
  fs: IFileSystem,
  dir: string,
): Promise<
  | {
      readonly root: string;
      readonly manifest: WorkspaceManifest;
      readonly member: WorkspaceMember;
      readonly warnings: readonly string[];
    }
  | undefined
> {
  // Compared with one separator: `joinPath` joins with `/` while a native Windows path keeps
  // `\`, so `C:\ws/apps/api` and `C:\ws\apps\api` must read as the same member.
  const project = memberPath(dir);
  for (let current: string | undefined = dir; current !== undefined; current = parentDir(current)) {
    if (!(await exists(fs, joinPath(current, WORKSPACE_MANIFEST)))) continue;
    const read = await readWorkspaceManifest(fs, current);
    if (!read.ok) return undefined;
    const root = current;
    const member = read.manifest.members.find(
      (entry) => memberPath(joinPath(root, joinPath(MEMBERS_DIR, entry.name))) === project,
    );
    return member === undefined
      ? undefined
      : { root, manifest: read.manifest, member, warnings: read.warnings };
  }
  return undefined;
}

/**
 * The unknown `redisClient` the nearest workspace manifest above `dir` stores, if any.
 *
 * {@linkcode installSearchDirs} reads an unreadable manifest as "not a member", so a
 * member of a workspace whose `redisClient` is unknown would otherwise be handled
 * as a standalone project and quietly receive the ioredis default (M117 §3.8).
 *
 * @param fs - The file system
 * @param dir - The project directory
 * @returns The stored value, or `undefined` when no manifest above names an unknown one
 */
export async function unknownWorkspaceRedisClient(
  fs: IFileSystem,
  dir: string,
): Promise<string | undefined> {
  for (let current: string | undefined = dir; current !== undefined; current = parentDir(current)) {
    if (!(await exists(fs, joinPath(current, WORKSPACE_MANIFEST)))) continue;
    const read = await readWorkspaceManifest(fs, current);
    return !read.ok && read.problem.kind === 'unknown-redis-client'
      ? read.problem.redisClient
      : undefined;
  }
  return undefined;
}

/**
 * Why the workspace manifest above `dir` cannot be used, if there is one.
 *
 * {@linkcode workspaceMemberOf} reads an unreadable manifest as "not a member",
 * which is right for loading and for commands that write nothing into the
 * workspace. A command that writes a generated secret is different: falling back
 * to standalone behaviour for a project at or under `apps/<name>` writes the key
 * into a custom dotenv file, records nothing in the manifest, and leaves the root
 * `.dockerignore` without the path — so the image copies the whole member tree,
 * key included. Refuse before that fallback instead. A project elsewhere — the
 * workspace root, `apps` itself, or a path outside `apps/` — is not that member,
 * so it keeps the standalone behaviour it had before workspace support.
 *
 * The first manifest found wins, as it does for the member lookup: a malformed
 * one stops the walk rather than being skipped for a further ancestor.
 *
 * @param fs - The filesystem
 * @param dir - The project directory (absolute)
 * @returns The refusal for a project at or under `apps/<name>`, or `undefined` otherwise
 */
export async function workspaceManifestRefusal(
  fs: IFileSystem,
  dir: string,
): Promise<string | undefined> {
  const project = memberPath(dir);
  // A project at or below apps/<name> sits in the member tree whose recorded root
  // `.dockerignore` path would otherwise be missed, so a manifest the CLI cannot
  // rule out is refused there; a project elsewhere keeps the standalone behaviour.
  const underApps = (root: string): boolean => {
    const apps = memberPath(joinPath(root, MEMBERS_DIR));
    const member = project.startsWith(`${apps}/`) ? project.slice(apps.length + 1) : '';
    return member !== '';
  };
  for (let current: string | undefined = dir; current !== undefined; current = parentDir(current)) {
    const path = joinPath(current, WORKSPACE_MANIFEST);
    // A failed lookup is not a missing manifest: only a confirmed absence skips
    // this candidate, while any other stat error — a symlink loop (ELOOP), an I/O
    // fault — is a manifest the CLI cannot rule out and must refuse under
    // apps/<name> rather than fall back to standalone on a guess.
    try {
      await fs.stat(path);
    } catch (cause) {
      // A candidate that is not the project's workspace root (one inside the
      // member's own tree) cannot be ruled in or out: keep walking to the root.
      if (isMissingPath(cause) || !underApps(current)) continue;
      return `Cannot write a secret: ${escapeName(path)} cannot be read (${statErrorCode(cause)}).`;
    }
    const read = await readWorkspaceManifest(fs, current);
    if (read.ok) return undefined;
    if (!underApps(current)) return undefined;
    if (read.problem.kind === 'unreadable') return `Cannot write a secret. ${read.problem.message}`;
    const detail = manifestProblemDetail(read.problem);
    return detail === undefined || read.problem.kind === 'malformed'
      ? `Cannot write a secret: ${escapeName(path)} is not a valid workspace manifest.${detail === undefined ? '' : ` ${detail}`}`
      : `Cannot write a secret: ${escapeName(path)} cannot be used. ${detail}`;
  }
  return undefined;
}

/**
 * The `code` a failed `stat` carries, for a refusal that names why the manifest
 * could not be read. An error without a code reads as a generic I/O fault.
 *
 * @param cause - The error `stat` rejected with
 * @returns The error code, or `EIO` when none is present
 */
function statErrorCode(cause: unknown): string {
  return cause instanceof Error && 'code' in cause && typeof cause.code === 'string'
    ? cause.code
    : 'EIO';
}

/**
 * Why a Deno project's config cannot be imported by this Node CLI, if it can't.
 *
 * The CLI imports `setu.config.ts` through Node resolution, which cannot read a
 * Deno import map. A generated Deno project sets `nodeModulesDir: "auto"`, so
 * after `deno install` its framework packages are linked into a `node_modules`
 * the import resolves through. Without that link the import would fail inside
 * module resolution with a message naming a package rather than the cause, so
 * it is refused here, by name, first. A workspace member is satisfied by its
 * workspace root's `node_modules`, where a Deno workspace links its packages.
 *
 * The search is bounded: the project itself, then — only when it is a listed
 * member — its ancestors up to its workspace root, and no further (see
 * {@linkcode installSearchDirs}). An unbounded walk would accept a `node_modules/@setu-ts/kernel`
 * planted in a shared parent such as `/tmp` as "installed", and Node would then
 * import and run it (M111d audit round 2, N1). With the bound, a kernel is found
 * only where the project's own resolution reaches it first.
 *
 * @param fs - The CLI's filesystem
 * @param dir - The project root (absolute)
 * @returns The refusal, or `undefined` when the project is not a Deno project
 *   or its packages are installed
 */
export async function denoInstallRefusal(
  fs: IFileSystem,
  dir: string,
): Promise<string | undefined> {
  const manifest = await denoManifestIn(fs, dir);
  if (manifest === undefined) return undefined;

  for (const current of await installSearchDirs(fs, dir)) {
    if (await exists(fs, joinPath(current, 'node_modules', '@setu-ts', 'kernel'))) {
      return undefined;
    }
  }

  const text = new TextDecoder().decode(await fs.readFile(manifest));
  if (text.includes('jsr:@setu-ts/')) {
    // Deno reads `nodeModulesDir` only from the workspace root's manifest, and
    // finding that root is Deno's rule to apply (a `deno.json` `workspace` or a
    // `package.json` `workspaces` list), so the root is described, not named.
    return (
      `${escapeName(manifest)} pins the framework from JSR, which this CLI cannot load. ` +
      `Import each package from npm at the same version (npm:@setu-ts/<pkg>@<version>), set ` +
      `"nodeModulesDir": "auto" in the deno.json or deno.jsonc at your Deno workspace root ` +
      `(create a deno.json there only if it has neither), or in ${escapeName(manifest)} if this project is not in a Deno ` +
      `workspace, and run \`deno install\` (${ROOT_INSTALL_RULE}); ` +
      `for 0.8.0 and earlier, which are not on npm, follow docs/upgrading.md.`
    );
  }
  return (
    `This Deno project's packages are not installed where Node can import them. ` +
    `Run \`deno install\` in ${escapeName(dir)} with "nodeModulesDir": "auto" set in the Deno ` +
    `workspace root's manifest, or in this project's own outside one (${ROOT_INSTALL_RULE}), ` +
    `then run this command again.`
  );
}

/** The command a boot failure is explained for. */
export type AppLoadPurpose = 'plugin commands' | 'client' | 'types';

/**
 * Imports the project's config module and calls its factory.
 *
 * The returned application is NOT started: the caller owns the no-socket boot
 * and the guaranteed teardown (see `commands/plugin-commands.ts`).
 *
 * @param dir - The project root (absolute)
 * @param config - The `--config` override, when supplied
 * @param load - The module loader; defaults to `importProjectModule`
 * @param purpose - The caller whose boot failure is explained
 * @param env - What a Workers project declares in `wrangler.toml` and `.dev.vars`
 * @returns The unstarted application
 * @throws {Error} If the module cannot be imported, exports no
 * {@linkcode CONFIG_EXPORT} function, or that function does not produce an
 * application
 */
export async function loadApp(
  dir: string,
  config?: string,
  load: AppLoader = importModule,
  purpose: AppLoadPurpose = 'plugin commands',
  env: WorkersEnv = { bindings: [], variables: {} },
): Promise<IApplication> {
  const url = toFileUrl(configModulePath(dir, config));

  let module: Record<string, unknown>;
  try {
    module = await load(url, dir);
  } catch (cause) {
    throw new Error(
      `Cannot load ${escapeName(String(url))}: ${escapeName(
        cause instanceof Error ? cause.message : String(cause),
      )}`,
      { cause },
    );
  }

  const factory = module[CONFIG_EXPORT];
  if (typeof factory !== 'function') {
    throw new Error(
      `${escapeName(
        String(url),
      )} must export a '${CONFIG_EXPORT}' function returning the application; ` +
        `found ${typeof factory}.`,
    );
  }

  let app: unknown;
  try {
    // The env is passed on EVERY target, not only Workers: a factory that
    // declares no parameter ignores it, and the CLI cannot know the target's
    // runtime from here without reading a second manifest.
    app = await (factory as (env: Readonly<Record<string, unknown>>) => unknown)(discoveryEnv(env));
  } catch (cause) {
    const detail = escapeName(cause instanceof Error ? cause.message : String(cause));
    throw new Error(
      `${CONFIG_EXPORT}() in ${escapeName(String(url))} threw: ${detail}\n` +
        (purpose === 'client'
          ? '  `setu client` cannot read the OpenAPI document by booting the application; ' +
            'pass `--input <file|url>` to read a saved or served document instead.'
          : purpose === 'types'
            ? '  `setu types` reads the route names from the running application; ' +
              'pass `--config <module>` with a `createApp` that builds it without what is missing here.'
            : `  Plugin commands are unavailable in this project because building the ` +
              `application failed. \`setu\` constructs it to discover them, with inert ` +
              `platform bindings — anything a plugin READS at construction time will not ` +
              `be there.`),
      { cause },
    );
  }

  if (!isApplication(app)) {
    throw new Error(
      `${CONFIG_EXPORT}() in ${escapeName(String(url))} must return the application from ` +
        `createApplication(); got ${app === null ? 'null' : typeof app}.`,
    );
  }

  return app;
}
