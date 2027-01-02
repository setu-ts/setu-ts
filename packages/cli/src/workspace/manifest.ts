/**
 * The workspace manifest — the CLI's record of a monorepo's members.
 *
 * A Setu workspace is a Deno workspace: its root `deno.json` declares
 * `"workspace": ["./apps/*"]`, a GLOB, so Deno discovers members on its own and
 * adding one never rewrites a file the developer edits. What a glob cannot
 * carry is the port each member binds, and that has to be recorded somewhere
 * the CLI can read before it renders anything — so this file holds it, and the
 * per-member `src/discovery/services.ts` modules are DERIVED from it.
 *
 * @module
 */

import type { IFileSystem } from '@setu-ts/common';
import { deriveNames, escapeName, isIdentifierSafe } from '../utils/names.ts';

import { isTargetRuntime, PROGRAM_NAME, type TargetRuntime } from '../constants.ts';
import { VERSION } from '../version.ts';

import { joinPath, readExistingText } from '../utils/file-writer.ts';
import { readEnvFilePath } from '../templates/env-file.ts';
import { isWorkspaceRuntime } from './runtime-profile.ts';
import { DEFAULT_BROKER, getBroker, type BrokerName } from './transport.ts';
import { isPlainAddress } from './broker-address.ts';

/** The workspace manifest's filename, at the workspace root. */
export const WORKSPACE_MANIFEST = 'setu.workspace.json';

/** Where workspace members live, relative to the workspace root. */
export const MEMBERS_DIR = 'apps';

/**
 * The manifest shape this CLI writes and reads.
 *
 * Bumped only for a change a previous CLI could not read correctly;
 * {@linkcode readWorkspaceManifest} refuses anything else rather than guessing
 * at a shape it does not know.
 *
 * Version 2 (M138) split the one `transport` field into a workspace `broker` and
 * a per-member `rpc`. A version-1 CLI reading a version-2 file would find no
 * `transport`, fall back to `http` and drop the broker without a word, so the
 * bump is what makes it refuse instead. Version 1 is still READ, and mapped
 * (see {@linkcode readWorkspaceManifest}); every write is version 2.
 */
export const WORKSPACE_VERSION = 2;

/** The last manifest version that recorded one `transport` field. */
const LEGACY_TRANSPORT_VERSION = 1;

/** The port the first member of a workspace binds, unless `--port` says otherwise. */
export const DEFAULT_BASE_PORT = 3000;

/** The memory request the Kubernetes renderer uses when the member does not set one. */
export const DEFAULT_MEMORY_REQUEST = '128Mi';

/** The memory limit the Kubernetes renderer uses when the member does not set one. */
export const DEFAULT_MEMORY_LIMIT = '512Mi';

/** The lowest port a member may bind. */
export const MIN_PORT = 1;

/** The highest port a member may bind. */
export const MAX_PORT = 65535;

/**
 * Reports whether a value is a port a member can actually bind.
 *
 * Applied to every port the CLI reads or derives, not only to the `--port`
 * flag. This manifest is documented as hand-editable, and `app.start()` rejects
 * anything outside this range outright (`Invalid port (out of range): 99999`),
 * so a number that reaches a generated module unchecked produces a workspace
 * whose members cannot start — from a command that reported success.
 *
 * `0` is excluded for a subtler reason than the rest: it BINDS, on an arbitrary
 * free port, so the member starts and looks healthy while every sibling
 * dialling `0` is refused.
 *
 * @param value - The candidate port
 * @returns True when a member could bind it
 */
export function isUsablePort(value: unknown): value is number {
  return (
    typeof value === 'number' && Number.isInteger(value) && value >= MIN_PORT && value <= MAX_PORT
  );
}

/** What reading a valued port flag produced. */
export type PortFlagResult =
  { readonly ok: true; readonly port?: number } | { readonly ok: false; readonly message: string };

/**
 * Reads and validates a valued port flag.
 *
 * Shared by `setu new --workspace` (where it sets the base port), `setu
 * generate app` (where it sets one member's), and the devtool opt-in (where it
 * sets one member's devtool port), so no two sites can disagree about what a
 * bindable port is. They already could not disagree with the MANIFEST reader —
 * the range comes from {@linkcode isUsablePort} — and this closes the same gap
 * between the flag sites.
 *
 * Presence is tested, not `stringFlag`: `parseArgs` records a valued flag as the
 * boolean `true` when the next token is itself flag-shaped or absent, so
 * `--port -1` and a trailing `--port` both read as "no value". Testing for a
 * string instead would let the number the user typed vanish without a word.
 *
 * @param flags - The parsed flags
 * @param flag - Which valued port flag to read. Every message names the flag as
 * the user typed it, so a refusal never says `--port` when `--devtool-port` was
 * supplied.
 * @returns The port, `ok` with no port when the flag is absent, or the refusal
 */
export function readPortFlag(
  flags: Readonly<Record<string, string | boolean | readonly string[]>>,
  flag: 'port' | 'devtool-port' = 'port',
): PortFlagResult {
  const raw = flags[flag];
  if (raw === undefined) return { ok: true };
  if (typeof raw !== 'string') {
    return {
      ok: false,
      message:
        `--${flag} needs a value: expected an integer between ${MIN_PORT} and ${MAX_PORT}. ` +
        `A negative number is read as another flag, so there is no port below ${MIN_PORT}.`,
    };
  }

  const port = Number(raw);
  if (!isUsablePort(port)) {
    return {
      ok: false,
      message: `Invalid --${flag} "${escapeName(
        raw,
      )}": expected an integer between ${MIN_PORT} and ${MAX_PORT}.`,
    };
  }
  return { ok: true, port };
}

/**
 * The operating values one member deploys with, recorded in the member's `deploy`
 * block. Absent fields keep the literals the renderers wrote before this block
 * existed.
 *
 * Renderers adopt the whole block rather than defaulting it field by field: a
 * member that sets only `replicas` still inherits every other default.
 */
export interface WorkspaceDeploySettings {
  /** The number of pods the Deployment runs. */
  readonly replicas?: number;
  /** The Deployment's resource requests and limits. */
  readonly resources?: WorkspaceResources;
  /** The readiness probe's settings. */
  readonly readiness?: WorkspaceProbeSettings;
  /** The liveness probe's settings. */
  readonly liveness?: WorkspaceProbeSettings;
  /** The Compose healthcheck's settings. */
  readonly healthcheck?: WorkspaceHealthcheckSettings;
  /**
   * Rules the root `.dockerignore` adds for this member, relative to its folder.
   * A rule can only leave something out of the image, so a negated one is refused.
   * @since 0.15.0
   */
  readonly dockerignore?: readonly string[];
}

/** A Deployment's resource values. */
export interface WorkspaceResources {
  /** The CPU requested per container. */
  readonly cpuRequest?: string;
  /** The memory requested per container. */
  readonly memoryRequest?: string;
  /** The memory a container may grow to. */
  readonly memoryLimit?: string;
}

/** One probe's settings. */
export interface WorkspaceProbeSettings {
  /** The HTTP path the probe calls; only read where an HTTP probe renders. */
  readonly path?: string;
  /** Seconds to wait before the first probe. */
  readonly initialDelaySeconds?: number;
  /** Seconds between probes. */
  readonly periodSeconds?: number;
}

/** The Compose healthcheck's settings. */
export interface WorkspaceHealthcheckSettings {
  /** How often the healthcheck runs, as a duration such as `5s`. */
  readonly interval?: string;
  /** How long one check may take before it counts as a failure, as a duration such as `3s`. */
  readonly timeout?: string;
  /** How many failures the healthcheck tolerates. */
  readonly retries?: number;
  /** The grace period before the first check, as a duration such as `30s`. */
  readonly startPeriod?: string;
}

/** One member of a workspace. */
export interface WorkspaceMember {
  /** The member's directory name under `apps/`, and its service name in every sibling's map. */
  readonly name: string;
  /** The port this member binds, and the port its siblings dial. */
  readonly port: number;
  /**
   * Generated secret variable names required from the shell by Compose.
   * @since 0.13.0
   */
  readonly generatedSecrets?: readonly string[];
  /**
   * Custom dotenv paths, relative to the member's directory, that the generated
   * `.env`/`.env.*` rules do not already cover. The managed root
   * `.dockerignore` lists each, so an image never copies the member's secrets.
   * Append-only: a path is never dropped, because the file it names may still
   * hold a secret the CLI generated.
   * @since 0.13.0
   */
  readonly envFilePaths?: readonly string[];
  /**
   * The IPv4 loopback port this member's local diagnostics connector listens
   * on, when the devtool opt-in recorded one.
   *
   * Recorded at `generate app --devtool` / `setu devtool enable` time for the
   * same reason {@linkcode healthProbes} is: the value must be the SAME datum
   * the launcher dials and the member's own generated dev entry binds, and the
   * launcher reads only this manifest.
   *
   * ABSENT means "not enabled", not "unknown": unlike a probe path, a member
   * without a devtool port runs exactly `main.ts` and offers no connector, and
   * the dev runner keys on its presence only for the member the launcher named.
   *
   * Allocated from the recorded connector range by {@linkcode allocateDevtoolPort}.
   * Both allocators avoid configured collisions, including stopped members.
   */
  readonly devtoolPort?: number;
  /** Loopback inspector port allocated for this member's debug script. */
  readonly inspectPort?: number;
  /** Vite HMR port, present only for a full-stack member. */
  readonly vitePort?: number;
  /**
   * Whether the workspace's local stack runs a PostgreSQL server for this member.
   *
   * Recorded by `setu add database` and `setu adopt`: inside a container the member's own `DATABASE_URL`, a
   * loopback address, would name the member itself. ABSENT means "no server".
   */
  readonly postgres?: true;
  /** Sibling services that must answer `/ready` before this member starts. */
  readonly dependsOn?: readonly string[];
  /**
   * Whether this member serves `/live` and `/ready`.
   *
   * Recorded at `generate app` time, where the chosen template is known, because
   * the Kubernetes renderer has only the manifest. Every named template reaches
   * `HealthPlugin` — the three plugin-list ones declare it and the
   * starter-composed one gets it through the REST tier — so only a
   * template-LESS member answers neither path.
   *
   * ABSENT means "unknown", not "no": a workspace created before M70h has no
   * such record, and the renderer falls back to the TCP probe rather than
   * pointing a probe at a path that may 404 (X2-7).
   */
  readonly healthProbes?: boolean;
  /**
   * Whether this member serves `/metrics`.
   *
   * Recorded at `generate app` time for the same reason {@linkcode healthProbes}
   * is — the Kubernetes renderer has only the manifest, and a member's plugin
   * set is knowable only where the template is chosen. Every named template
   * reaches `MetricsPlugin`, so only a template-LESS member serves neither.
   *
   * ABSENT means "unknown", not "no": the renderer omits the Prometheus
   * annotations rather than pointing a scraper at an endpoint that may not
   * exist (X10-6). It deliberately does NOT reuse `healthProbes`, because the
   * two can diverge and a boolean whose name says one thing while being read
   * for another is how these drift.
   */
  readonly metricsEndpoint?: boolean;
  /**
   * How this member is called, when it co-serves gRPC.
   *
   * ABSENT means `http`, the convention {@linkcode WorkspaceManifest.redisClient}
   * uses: every member serves HTTP, so only the addition is recorded. Per member
   * rather than per workspace, because an HTTP member and a gRPC member still
   * reach each other over HTTP — unlike two members on different brokers.
   */
  readonly rpc?: 'grpc';
  /**
   * The operating values this member renders, recorded in the member's `deploy`
   * block. ABSENT means "every field keeps its default": the renderers fall back
   * to the literals they wrote before this block existed.
   */
  readonly deploy?: WorkspaceDeploySettings;
}

/** Names the shell variable supplying one member's own secret. */
export function memberSecretVariable(member: string, variable: string): string {
  return `${member.toUpperCase().replaceAll('-', '_')}_${variable}`;
}

/** Lists the member-specific shell variables the workspace README must export. */
export function workspaceSecretVariables(members: readonly WorkspaceMember[]): readonly string[] {
  return members.flatMap((member) =>
    (member.generatedSecrets ?? []).map((variable) => memberSecretVariable(member.name, variable)),
  );
}

/** A workspace's CLI-owned record of itself. */
export interface WorkspaceManifest {
  /** Manifest shape version; see {@linkcode WORKSPACE_VERSION}. */
  readonly version: number;
  /**
   * The workspace's Compose project name: the root directory's basename, lower-cased to
   * Compose's project-name grammar (see {@linkcode workspaceProjectSlug}).
   *
   * Recorded rather than read from the directory at each run, so renaming the directory does
   * not change image names. A manifest written before this field existed reads as the root
   * basename's slug — the reader derives it from the `dir` it already has — and the next
   * command that writes the manifest records it.
   */
  readonly name: string;
  /** Floor for port allocation. */
  readonly basePort: number;
  /** Connector allocation range start; absent derives basePort + 1000, capped at MAX_PORT. */
  readonly devtoolBasePort?: number;
  /** Development port range start; absent derives basePort + 2000. */
  readonly devBasePort?: number;
  /**
   * The bus every member publishes to and consumes from.
   *
   * Recorded at the WORKSPACE level, and read by every `generate app` after it,
   * because members can only meet on a bus they share — a per-member broker
   * would make a workspace whose services silently cannot reach each other
   * trivially expressible. How a member is CALLED is per member instead
   * ({@linkcode WorkspaceMember.rpc}).
   */
  readonly broker: BrokerName;
  /** Redis driver; omitted means ioredis. @since 0.11.0 */
  readonly redisClient?: 'node-redis';
  /**
   * Where the broker listens, overriding its local default.
   *
   * Omitted for `memory`, which has no endpoint, and whenever the default holds.
   */
  readonly brokerUrl?: string;
  /**
   * Which toolchain the workspace is built and run with.
   *
   * Recorded at the WORKSPACE level for the same reason the transport is, and
   * with more force: members share one root manifest and one lockfile, so a
   * per-member runtime would make an unbuildable workspace expressible in a flag.
   *
   * **Absent means `deno`**, so every workspace created before this field existed
   * keeps its shape and its behaviour — the same compatibility trick `broker`
   * uses.
   */
  readonly runtime: TargetRuntime;
  /**
   * Rules the root `.dockerignore` adds for `libs/`, relative to that folder.
   *
   * `setu adopt` records them from the project's own `.dockerignore` when the project has a
   * `libs/` folder: it stays at the root, and every member's image copies it. Absent means none.
   *
   * @since 0.15.0
   */
  readonly libsDockerignore?: readonly string[];
  /** Every member, in creation order. */
  readonly members: readonly WorkspaceMember[];
}

/** Why a workspace manifest could not be used. */
export type WorkspaceManifestProblem =
  /** No manifest at this path — the directory is not a workspace root. */
  | { readonly kind: 'absent' }
  /** The manifest could not be read. A filesystem error can be propagated by a caller. */
  | {
      readonly kind: 'unreadable';
      readonly message: string;
      readonly filesystemError?: {
        readonly code: string;
        readonly error: WorkspaceManifestReadError;
      };
    }
  /** Readable text that contains invalid JSON or has the wrong manifest shape. */
  | {
      readonly kind: 'malformed';
      /** The field that is wrong and what it must be; absent when the text is not JSON at all. */
      readonly detail?: string;
    }
  /** Present and well-formed, but written by a CLI this one does not understand. */
  | {
      readonly kind: 'unsupported-version';
      readonly version: number;
      /** The CLI version the file says wrote it, when it says one. */
      readonly cliVersion?: string;
    }
  /**
   * Well-formed, but a port in it is one no member could bind.
   *
   * Reported separately from `malformed` so the refusal can NAME the number and
   * the field it came from. "This is not a readable workspace manifest" would
   * send a developer looking for a syntax error in a file whose only problem is
   * a typo'd port.
   */
  | {
      readonly kind: 'invalid-port';
      /** The offending value, exactly as it appeared. */
      readonly port: number;
      /** `basePort`, or the member whose port it is. */
      readonly field: string;
    }
  /**
   * Well-formed, but naming a broker this CLI does not know.
   *
   * Refused rather than defaulted to `memory`: quietly moving every member off
   * the bus the manifest asked for would leave services that cannot reach each
   * other and no diagnostic saying why. A version-1 `transport` naming neither a
   * broker nor `http`/`grpc` is reported here too.
   */
  | { readonly kind: 'unknown-broker'; readonly broker: string }
  | { readonly kind: 'unknown-redis-client'; readonly redisClient: string }
  /**
   * Well-formed, but naming a runtime no workspace can be built with.
   *
   * Refused rather than defaulted for the same reason an unknown transport is:
   * quietly rebuilding a workspace with a different toolchain would rewrite every
   * member's manifest and its image.
   */
  | { readonly kind: 'unknown-runtime'; readonly runtime: string }
  /**
   * Well-formed, but a member's name is not one `generate app` could write
   * (M139b): lowercase kebab-case whose derived identifiers are safe. Reported
   * by name, so a workspace that used to accept it does not read as corrupt.
   */
  | { readonly kind: 'invalid-member-name'; readonly name: string }
  /**
   * Well-formed, but two members' generated secrets map to one Compose shell
   * variable (member `admin` with `WEB_SESSION_SECRET` and member `admin-web`
   * with `SESSION_SECRET` both need `ADMIN_WEB_SESSION_SECRET`), so Compose would
   * hand both the same signing key.
   */
  | {
      readonly kind: 'secret-collision';
      readonly variable: string;
      readonly first: string;
      readonly second: string;
    }
  /**
   * Well-formed, but its recorded `name` is not one Compose and Docker accept.
   *
   * Refused by name, not re-slugged (that would move every image already built)
   * and not reported as `malformed`, which would hide the one field to fix.
   */
  | { readonly kind: 'invalid-name'; readonly name: string }
  /**
   * Well-formed, but a member's `deploy` block carries a value the renderers
   * cannot honour.
   *
   * Refused rather than dropped: a silently omitted setting is a setting the
   * developer recorded and believes is applied, which is worse than a refusal
   * that names the field. Reported as a field path (`members[1].deploy.replicas`)
   * so the refusal can point at exactly the value to fix.
   */
  | {
      readonly kind: 'invalid-deploy-setting';
      /** The field path that carries the rejected value. */
      readonly field: string;
      /** The requirement the value missed, e.g. "must be an integer from 1 through 2147483647". */
      readonly requirement: string;
    };

/** The result of reading a workspace manifest. */
export type WorkspaceManifestResult =
  | {
      readonly ok: true;
      readonly manifest: WorkspaceManifest;
      readonly warnings: readonly string[];
    }
  | { readonly ok: false; readonly problem: WorkspaceManifestProblem };

/** The extra rule a workspace member needs for its generated Kubernetes objects. */
export const MEMBER_NAME_RULE: string =
  'A workspace member also may not end in `-pods` and may be at most 58 characters, ' +
  'so its generated `<member>-pods` Service is a unique Kubernetes DNS label.';

/**
 * Whether a manifest member name is one `setu generate app` could have
 * written: its own kebab form, and safe as an identifier and a path segment.
 * A member name becomes a directory under `apps/` and is rendered into
 * generated TypeScript (object keys, JSDoc) unquoted: a separator, a dot
 * segment, a quote or a comment terminator would put a member's writes
 * elsewhere or inject code into a caller's `src/transport/index.ts`.
 *
 * @param name - The parsed name
 * @returns `true` when the name is safe to write and render
 */
export function isMemberName(name: string): boolean {
  if (name === '' || name.length > 58 || name.endsWith('-pods')) return false;
  const names = deriveNames(name);
  return names.kebab === name && isIdentifierSafe(names);
}

/** The project-name grammar shared by Compose and Docker repository components. */
const PROJECT_NAME_PATTERN = /^[a-z0-9]+(?:(?:_|__|[-]+)[a-z0-9]+)*$/;

/**
 * The Compose project name a workspace — or a standalone project — starts under: the root
 * directory's basename, lower-cased to Compose's project-name grammar.
 *
 * Every character the grammar excludes is DROPPED, and a name may not begin with punctuation,
 * so leading runs of `_` and `-` are dropped too. Separator runs Docker forbids collapse to
 * `-`, while a single `_`, a double `__`, and a run of `-` remain valid; trailing separators
 * are dropped. `setu-workspace` is the slug only when nothing of the grammar remains — a
 * directory named `...` is not a project named `...`.
 *
 * @param baseName - The root directory's basename
 * @returns The slug, or `setu-workspace` when nothing of the grammar remains
 */
export function workspaceProjectSlug(baseName: string): string {
  const slug = baseName
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '')
    .replace(/^[-_]+/, '')
    .replace(/[_-]+/g, (run) => (run === '_' || run === '__' || /^-+$/.test(run) ? run : '-'))
    .replace(/[-_]+$/, '');
  return slug === '' ? 'setu-workspace' : slug;
}

/**
 * The Compose project name for the directory at `dir`: its basename, slugged by
 * {@linkcode workspaceProjectSlug}. The one place a root path becomes a project name.
 *
 * @param dir - The workspace or project root, absolute
 * @returns The slug of the directory's basename
 */
export function workspaceProjectSlugOf(dir: string): string {
  return workspaceProjectSlug(dir.replace(/\/+$/, '').split('/').pop() ?? '');
}

/**
 * The first pair of members whose generated secrets map to one Compose shell
 * variable (member `admin` with `WEB_SESSION_SECRET` and member `admin-web`
 * with `SESSION_SECRET` both need `ADMIN_WEB_SESSION_SECRET`), so Compose would
 * hand both the same signing key. Checked by the reader and by every command
 * that writes `generatedSecrets`, so no command writes a manifest the reader
 * then refuses.
 *
 * @param members - The members as they are, or would be after a write
 * @returns The collision, or undefined when every shell variable is distinct
 */
export function findSecretCollision(
  members: readonly WorkspaceMember[],
): Extract<WorkspaceManifestProblem, { kind: 'secret-collision' }> | undefined {
  const owners = new Map<string, string>();
  for (const member of members)
    for (const variable of member.generatedSecrets ?? []) {
      const shell = memberSecretVariable(member.name, variable);
      const owner = `${member.name} (${variable})`;
      const first = owners.get(shell);
      if (first !== undefined)
        return { kind: 'secret-collision', variable: shell, first, second: owner };
      owners.set(shell, owner);
    }
  return undefined;
}

/**
 * The sentence naming a manifest problem the generic "not a workspace" refusal
 * does not explain, for every command that reads the manifest.
 *
 * @param problem - Why the manifest could not be used
 * @returns The sentence, or undefined when the generic refusal says enough
 */
export function manifestProblemDetail(problem: WorkspaceManifestProblem): string | undefined {
  if (problem.kind === 'unreadable') return problem.message;
  if (problem.kind === 'invalid-deploy-setting') return `${problem.field} ${problem.requirement}`;
  if (problem.kind === 'invalid-name') {
    return (
      `Its name "${escapeName(problem.name)}" is not one Compose and Docker accept: lowercase ` +
      'letters and digits, joined by "-", "_" or "__", starting and ending with a letter or ' +
      'digit. Fix `name` in the manifest.'
    );
  }
  if (problem.kind === 'secret-collision') {
    return (
      `Members ${problem.first} and ${problem.second} both need the Compose variable ` +
      `${problem.variable}, so they would share one signing key. Rename a member or its ` +
      'generated secret in the manifest.'
    );
  }
  if (problem.kind === 'malformed') return problem.detail;
  if (problem.kind === 'unsupported-version') {
    if (problem.version < WORKSPACE_VERSION) return undefined;
    const by = problem.cliVersion === undefined ? '' : ` ${escapeName(problem.cliVersion)}`;
    return `A newer ${PROGRAM_NAME}${by} wrote it (version ${problem.version}). Upgrade the CLI, then run this again.`;
  }
  if (problem.kind !== 'invalid-member-name') return undefined;
  const kebab = deriveNames(problem.name).kebab;
  const rename = isMemberName(kebab) ? ` (for example to "${escapeName(kebab)}")` : '';
  return (
    `Its member "${escapeName(problem.name)}" is not a name \`generate app\` could write: ` +
    'a member name is the lowercase kebab-case form of itself, and every name derived from it is ' +
    `a safe identifier. ${MEMBER_NAME_RULE} Rename it${rename} in the manifest and on disk.`
  );
}

/**
 * A workspace walk could not read a manifest. Commands can print the escaped
 * diagnostic at their refusal boundary while retaining the original cause.
 *
 * @since 0.14.1
 */
export class WorkspaceManifestReadError extends Error {
  /**
   * @param message - The single-line, escaped diagnostic
   * @param options - The original filesystem failure, when available
   */
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'WorkspaceManifestReadError';
  }
}

/**
 * Prints why a command that needs a workspace cannot use its manifest.
 *
 * @param dir - The expected workspace root
 * @param problem - The manifest reader's refusal
 * @param error - The command's diagnostic sink
 * @since 0.14.1
 */
export function reportUnusableWorkspace(
  dir: string,
  problem: WorkspaceManifestProblem,
  error: (line: string) => void,
): void {
  if (problem.kind !== 'unreadable') {
    const reason =
      problem.kind === 'absent' || problem.kind === 'malformed'
        ? ', so this is not a Setu workspace.'
        : '.';
    error(`No usable ${WORKSPACE_MANIFEST} in ${escapeName(dir)}${reason}`);
  }
  const detail = manifestProblemDetail(problem);
  if (detail !== undefined) error(detail);
}

/**
 * Narrows one parsed `members` entry to the right SHAPE.
 *
 * The port's RANGE is checked by the caller rather than here, so that a
 * plausible-but-unusable port is reported as the invalid port it is instead of
 * as an unreadable manifest.
 *
 * @param value - The parsed entry
 * @returns The member, or what is wrong with the entry
 */
function toMember(value: unknown): WorkspaceMember | string {
  if (typeof value !== 'object' || value === null) return 'the entry must be an object';
  const record = value as Record<string, unknown>;
  const name = record['name'];
  const port = record['port'];
  const dependsOn = record['dependsOn'];
  const generatedSecrets = record['generatedSecrets'];
  const envFilePaths = record['envFilePaths'];
  if (typeof name !== 'string' || !isMemberName(name)) return '`name` must be a member name';
  // The path is rendered into the managed .dockerignore, so it is held to the
  // same grammar `--dotenv` is: relative segments of [A-Za-z0-9._-] only.
  if (
    envFilePaths !== undefined &&
    (!Array.isArray(envFilePaths) ||
      !envFilePaths.every((entry) => {
        if (typeof entry !== 'string') return false;
        const parsed = readEnvFilePath(entry);
        return parsed.ok && parsed.path === entry;
      }))
  )
    return '`envFilePaths` must be an array of relative paths';
  if (typeof port !== 'number') return '`port` must be a number';
  if (
    generatedSecrets !== undefined &&
    (!Array.isArray(generatedSecrets) ||
      !generatedSecrets.every(
        (entry) => typeof entry === 'string' && /^[A-Z][A-Z0-9_]*$/.test(entry),
      ))
  )
    return '`generatedSecrets` must be an array of environment variable names';
  if (
    dependsOn !== undefined &&
    (!Array.isArray(dependsOn) ||
      !dependsOn.every((entry) => typeof entry === 'string' && entry !== ''))
  )
    return '`dependsOn` must be an array of member names';
  // A DEFINED but wrong-shaped devtool port invalidates the manifest rather
  // than being dropped, which is the caller's own rule one level down: a
  // silently omitted `devtoolPort` is an address `ports --reallocate` then
  // rewrites the manifest without, reporting success, while the member's
  // `main.dev.ts` goes on binding the old number and the launcher has nothing
  // left to dial. The two boolean siblings below keep the drop behaviour
  // deliberately: they are released, absent means "unknown" for both, and
  // tightening them would refuse manifests the CLI accepts today. No manifest
  // can carry a malformed `devtoolPort` yet, so this refuses nothing that
  // already exists.
  const devtoolPort = record['devtoolPort'];
  if (devtoolPort !== undefined && typeof devtoolPort !== 'number')
    return '`devtoolPort` must be a number';
  const inspectPort = record['inspectPort'];
  const vitePort = record['vitePort'];
  if (record['postgres'] !== undefined && typeof record['postgres'] !== 'boolean')
    return '`postgres` must be true or false';
  if (
    (inspectPort !== undefined && typeof inspectPort !== 'number') ||
    (vitePort !== undefined && typeof vitePort !== 'number')
  )
    return '`inspectPort` and `vitePort` must be numbers';
  // `'http'` is the default spelled out, so it is accepted and dropped; any other
  // value is a style this CLI does not know, and guessing would serve the wrong one.
  const rpc = record['rpc'];
  if (rpc !== undefined && rpc !== 'http' && rpc !== 'grpc')
    return '`rpc` must be "http" or "grpc"';
  const healthProbes = record['healthProbes'];
  const metricsEndpoint = record['metricsEndpoint'];
  return {
    name,
    port,
    ...(generatedSecrets === undefined || generatedSecrets.length === 0
      ? {}
      : { generatedSecrets }),
    ...(envFilePaths === undefined || envFilePaths.length === 0 ? {} : { envFilePaths }),
    ...(devtoolPort === undefined ? {} : { devtoolPort }),
    ...(dependsOn === undefined ? {} : { dependsOn }),
    ...(typeof healthProbes === 'boolean' ? { healthProbes } : {}),
    ...(typeof metricsEndpoint === 'boolean' ? { metricsEndpoint } : {}),
    ...(inspectPort === undefined ? {} : { inspectPort }),
    ...(vitePort === undefined ? {} : { vitePort }),
    ...(record['postgres'] === true ? { postgres: true as const } : {}),
    ...(rpc === 'grpc' ? { rpc } : {}),
  };
}

/** The largest accepted quantity: int64 in the base unit (bytes, or cores). */
const MAX_QUANTITY: DecimalQuantity = { digits: '9223372036854775807', exponent: 0n };
/**
 * The subset of Kubernetes' quantity grammar this CLI accepts: one to 19 digits,
 * optionally a point and one to three decimals, then an optional suffix — no exponent,
 * no `n` or `u`, and a digit on both sides of a point. Narrower than the cluster's parser
 * on purpose, so no corner of it (exponent overflow, older releases narrowing the
 * exponent) needs a rule here.
 */
const ACCEPTED_QUANTITY = /^([0-9]{1,19}(?:\.[0-9]{1,3})?)(Ki|Mi|Gi|Ti|Pi|Ei|m|k|M|G|T|P|E)?$/;
/** The grammar half of every quantity refusal. */
const QUANTITY_GRAMMAR =
  'must be a quantity such as "50m" or "128Mi": one to 19 digits, optionally a point and ' +
  'one to three decimals, then an optional suffix (Ki to Ei, m, k, M, G, T, P, E), no exponent';
/** The CPU refusal: CPU is scheduled in thousandths. */
const CPU_QUANTITY_REQUIREMENT = `${QUANTITY_GRAMMAR}; zero, or a whole number of thousandths, at most 2^63-1 cores`;
/** The memory refusal: a fractional byte is invalid (`256m` is a quarter of a byte). */
const MEMORY_QUANTITY_REQUIREMENT = `${QUANTITY_GRAMMAR}; a whole number of bytes up to 2^63-1`;

/**
 * Whether a value is a resource quantity this CLI writes into a manifest: the accepted
 * subset of the grammar, then, on the exact value, zero or a whole number of the field's
 * finest unit — thousandths for CPU (`0.5m` is refused rather than left to the cluster),
 * bytes for memory (the API server warns that a fractional byte is invalid, and `256m`
 * is a typo for `256Mi` more often than a quarter byte) — at most int64 in the base unit
 * (a cluster caps a binary-suffix value such as `8Ei` to 2^63-1 bytes; a larger decimal
 * value no node can schedule, so the bound is applied to both as a conservative limit).
 *
 * @param value - The quantity text
 * @param finest - The power of ten of the field's finest unit: -3 for CPU, 0 for memory
 * @returns Whether it is accepted
 */
function isResourceQuantity(value: string, finest: -3n | 0n): boolean {
  if (!ACCEPTED_QUANTITY.test(value)) return false;
  const quantity = decimalQuantity(value)!;
  if (quantity.digits === '0') return true;
  // Normalized with no trailing zeros, so the exponent is the value's finest digit.
  return quantity.exponent >= finest && compareDecimalQuantities(quantity, MAX_QUANTITY) <= 0;
}
/** The binary suffix factors, expressed as integer byte multipliers. */
const BINARY_QUANTITY_FACTORS: Readonly<Record<string, bigint>> = {
  Ki: 1024n,
  Mi: 1024n ** 2n,
  Gi: 1024n ** 3n,
  Ti: 1024n ** 4n,
  Pi: 1024n ** 5n,
  Ei: 1024n ** 6n,
};
/** Decimal suffix powers of ten (`m` is the one below the base unit). */
const DECIMAL_QUANTITY_EXPONENTS: Readonly<Record<string, bigint>> = {
  m: -3n,
  k: 3n,
  M: 6n,
  G: 9n,
  T: 12n,
  P: 15n,
  E: 18n,
};
/** The probe path grammar: a leading slash, then printable path characters only. */
const PROBE_PATH = /^\/[A-Za-z0-9._~/-]*$/;
/** The duration grammar: an integer immediately followed by exactly one unit — `5s`, `30ms`, `1m`, `2h`. */
const DURATION = /^[0-9]+(ms|s|m|h)$/;
/** Nanoseconds per duration unit. */
const DURATION_NANOSECONDS: Readonly<Record<string, bigint>> = {
  ms: 1_000_000n,
  s: 1_000_000_000n,
  m: 60_000_000_000n,
  h: 3_600_000_000_000n,
};

/**
 * Whether a value is a duration Compose accepts: the grammar, and at most int64
 * nanoseconds (`3000000h` matches the grammar but overflows Compose's duration).
 *
 * @param value - The duration text
 * @returns Whether it is accepted
 */
function isComposeDuration(value: string): boolean {
  const match = DURATION.exec(value);
  if (match === null) return false;
  const digits = value.slice(0, -match[1]!.length);
  return BigInt(digits) * DURATION_NANOSECONDS[match[1]!]! <= 2n ** 63n - 1n;
}

/** A non-negative quantity normalized as decimal digits times a power of ten. */
interface DecimalQuantity {
  readonly digits: string;
  readonly exponent: bigint;
}

/**
 * Converts one validated Kubernetes quantity to an exact decimal representation.
 *
 * @param value - The quantity text
 * @returns Its normalized digits and power of ten, or `undefined` when invalid
 */
function decimalQuantity(value: string): DecimalQuantity | undefined {
  const match = ACCEPTED_QUANTITY.exec(value);
  if (match === null) return undefined;
  const number = match[1]!;
  const suffix = match[2];
  const point = number.indexOf('.');
  const fractionLength = point < 0 ? 0 : number.length - point - 1;
  let digits = number.replace('.', '').replace(/^0+/, '') || '0';
  let exponent = -BigInt(fractionLength);
  if (suffix !== undefined) {
    const binary = BINARY_QUANTITY_FACTORS[suffix];
    if (binary === undefined) exponent += DECIMAL_QUANTITY_EXPONENTS[suffix]!;
    else digits = (BigInt(digits) * binary).toString();
  }
  if (digits === '0') return { digits, exponent: 0n };
  const trailing = /0+$/.exec(digits)?.[0].length ?? 0;
  if (trailing > 0) {
    digits = digits.slice(0, -trailing);
    exponent += BigInt(trailing);
  }
  return { digits, exponent };
}

/**
 * Compares two normalized non-negative quantities without floating-point rounding.
 *
 * @param left - The first quantity
 * @param right - The second quantity
 * @returns A negative number when left is smaller, zero when equal, positive when larger
 */
function compareDecimalQuantities(left: DecimalQuantity, right: DecimalQuantity): number {
  if (left.digits === '0') return right.digits === '0' ? 0 : -1;
  if (right.digits === '0') return 1;
  const leftOrder = left.exponent + BigInt(left.digits.length);
  const rightOrder = right.exponent + BigInt(right.digits.length);
  if (leftOrder !== rightOrder) return leftOrder < rightOrder ? -1 : 1;
  const length = Math.max(left.digits.length, right.digits.length);
  const leftDigits = left.digits.padEnd(length, '0');
  const rightDigits = right.digits.padEnd(length, '0');
  return leftDigits === rightDigits ? 0 : leftDigits > rightDigits ? 1 : -1;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Reads an integer the generated Kubernetes and Compose fields can represent.
 *
 * @param value - The raw manifest value
 * @param minimum - The field's inclusive lower bound
 * @returns The integer, or `undefined` when it is outside the supported range
 */
function readBoundedInteger(value: unknown, minimum: 0 | 1): number | undefined {
  return typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= minimum &&
    value <= 2_147_483_647
    ? value
    : undefined;
}

/** The longest `.dockerignore` rule this CLI reads; no real path comes near it. */
const MAX_IGNORE_RULE_LENGTH = 4096;

/**
 * Why a recorded `.dockerignore` rule cannot be rendered at the workspace root.
 *
 * The rule is written after `apps/<member>/`, or after `libs/`, so one that leaves that folder, or
 * negates another rule, would change what other members' images hold. Shared by
 * the manifest reader and by `adopt`, so what one records the other accepts.
 *
 * @param line - The rule, relative to the folder it is written for
 * @returns What is wrong, or undefined when it can be rendered
 */
export function dockerignoreLineProblem(line: string): string | undefined {
  // Before any matching: the work of reading a rule grows faster than its length.
  if (line.length > MAX_IGNORE_RULE_LENGTH) {
    return `is longer than ${MAX_IGNORE_RULE_LENGTH} characters`;
  }
  if (line.trim() === '' || line.trim() !== line) return 'is empty or has spaces around it';
  // eslint-disable-next-line no-control-regex -- a control character ends or forges a rule
  if (/[\u0000-\u001f\u007f]/.test(line)) return 'holds a control character';
  if (line.startsWith('!')) return 'keeps a file another rule leaves out';
  if (line.startsWith('#')) return 'is a comment';
  if (line.startsWith('/')) return 'is an absolute path';
  if (line.split('/').includes('..')) return 'leaves the folder it is written for';
  if (namesOwnFolder(line)) return 'names the whole folder';
  return undefined;
}

/**
 * Why a recorded list of `.dockerignore` rules cannot be rendered.
 *
 * @param value - The raw list
 * @param field - The field it is in, for the message
 * @param folder - What the rules are relative to, for the message
 * @returns The problem, or undefined when every rule can be rendered
 */
function dockerignoreRefusal(
  value: unknown,
  field: string,
  folder: string,
): WorkspaceManifestProblem | undefined {
  const kind = 'invalid-deploy-setting';
  if (!Array.isArray(value)) return { kind, field, requirement: 'must be a list of rules' };
  for (const [position, line] of value.entries()) {
    const problem = typeof line === 'string' ? dockerignoreLineProblem(line) : 'is not a string';
    if (problem !== undefined)
      return {
        kind,
        field: `${field}[${position}]`,
        requirement: `must be a path or pattern inside ${folder}; it ${problem}`,
      };
  }
  return undefined;
}

/** Whether a rule is `.` in any spelling. Docker ignores one, but not once it has a prefix. */
export function namesOwnFolder(line: string): boolean {
  return line.split('/').every((segment) => segment === '' || segment === '.');
}

type DeployRead =
  | {
      readonly ok: true;
      readonly deploy?: WorkspaceDeploySettings;
      readonly warnings: readonly string[];
    }
  | { readonly ok: false; readonly problem: WorkspaceManifestProblem };

/**
 * Reads one member's `deploy` block into the settings the renderers honour.
 *
 * A missing block is absent, never an error. A value outside the grammar — a number that is not
 * a positive integer, a path with no leading slash, a duration with no unit — refuses the
 * manifest whole, because the renderers cannot honour it and a silently omitted setting is a
 * setting the developer recorded and believes is applied.
 *
 * An unknown key is neither refused nor dropped silently: it is ignored by the renderers and
 * kept for the next manifest write, with a warning naming it once per run. A known key with an
 * unknown value still refuses.
 *
 * @param value - The raw `deploy` value, or `undefined` when the member declares none
 * @param member - The member's name, for the warning
 * @param index - The member's position in the manifest, for the field path
 * @returns The read, or why the manifest is unusable
 */
function readDeploy(value: unknown, member: string, index: number): DeployRead {
  const base = `members[${index}].deploy`;
  if (value === undefined) return { ok: true, warnings: [] };
  const refuse = (field: string, requirement: string): DeployRead => ({
    ok: false,
    problem: { kind: 'invalid-deploy-setting', field, requirement },
  });
  if (!isObject(value)) return refuse(base, 'must be an object');
  const warnings: string[] = [];
  const unknownKey = (key: string): void => {
    warnings.push(
      `member "${escapeName(member)}" has unknown deploy key "${escapeName(key)}"; it is ignored and kept in setu.workspace.json until you fix or remove it`,
    );
  };
  // Keep the raw keys for the next manifest write without widening the public
  // settings type: known fields are validated and replaced below, while unknown
  // fields remain runtime-only data that the typed renderers never read.
  const deploy: {
    replicas?: number;
    resources?: WorkspaceResources;
    readiness?: WorkspaceProbeSettings;
    liveness?: WorkspaceProbeSettings;
    healthcheck?: WorkspaceHealthcheckSettings;
    dockerignore?: readonly string[];
  } = { ...value };
  for (const key of Object.keys(value)) {
    const child = value[key];
    if (key === 'replicas') {
      const replicas = readBoundedInteger(child, 1);
      if (replicas === undefined)
        return refuse(`${base}.replicas`, 'must be an integer from 1 through 2147483647');
      deploy.replicas = replicas;
      continue;
    }
    if (key === 'resources') {
      if (!isObject(child)) return refuse(`${base}.resources`, 'must be an object');
      const parsed: {
        cpuRequest?: string;
        memoryRequest?: string;
        memoryLimit?: string;
      } = { ...child };
      for (const childKey of Object.keys(child)) {
        const childValue = child[childKey];
        if (
          childKey === 'cpuRequest' ||
          childKey === 'memoryRequest' ||
          childKey === 'memoryLimit'
        ) {
          const cpu = childKey === 'cpuRequest';
          if (typeof childValue !== 'string' || !isResourceQuantity(childValue, cpu ? -3n : 0n))
            return refuse(
              `${base}.resources.${childKey}`,
              cpu ? CPU_QUANTITY_REQUIREMENT : MEMORY_QUANTITY_REQUIREMENT,
            );
          parsed[childKey] = childValue;
        } else {
          unknownKey(`resources.${childKey}`);
        }
      }
      const memoryRequest = parsed.memoryRequest ?? DEFAULT_MEMORY_REQUEST;
      const memoryLimit = parsed.memoryLimit ?? DEFAULT_MEMORY_LIMIT;
      // Both already passed isResourceQuantity above (or are the valid defaults), so both parse.
      const requestQuantity = decimalQuantity(memoryRequest)!;
      const limitQuantity = decimalQuantity(memoryLimit)!;
      if (compareDecimalQuantities(requestQuantity, limitQuantity) > 0) {
        // Name the field the developer wrote: a limit set alone is below the default request.
        return parsed.memoryRequest === undefined
          ? refuse(
              `${base}.resources.memoryLimit`,
              `must be at least the memory request (${DEFAULT_MEMORY_REQUEST}, the default)`,
            )
          : refuse(
              `${base}.resources.memoryRequest`,
              `must not exceed memoryLimit (${memoryLimit}${parsed.memoryLimit === undefined ? ', the default' : ''})`,
            );
      }
      if (Object.keys(parsed).length > 0) deploy.resources = parsed;
      continue;
    }
    if (key === 'readiness' || key === 'liveness') {
      if (!isObject(child)) return refuse(`${base}.${key}`, 'must be an object');
      const parsed: {
        path?: string;
        initialDelaySeconds?: number;
        periodSeconds?: number;
      } = { ...child };
      for (const childKey of Object.keys(child)) {
        const childValue = child[childKey];
        const field = `${base}.${key}.${childKey}`;
        if (childKey === 'path') {
          if (typeof childValue !== 'string' || !PROBE_PATH.test(childValue))
            return refuse(field, 'must be a path such as "/ready"');
          parsed.path = childValue;
        } else if (childKey === 'initialDelaySeconds' || childKey === 'periodSeconds') {
          const minimum = childKey === 'periodSeconds' ? 1 : 0;
          const seconds = readBoundedInteger(childValue, minimum);
          if (seconds === undefined)
            return refuse(
              field,
              minimum === 1
                ? 'must be an integer from 1 through 2147483647'
                : 'must be an integer from 0 through 2147483647',
            );
          parsed[childKey] = seconds;
        } else {
          unknownKey(`${key}.${childKey}`);
        }
      }
      if (Object.keys(parsed).length > 0) deploy[key] = parsed;
      continue;
    }
    if (key === 'dockerignore') {
      const refusal = dockerignoreRefusal(child, `${base}.dockerignore`, 'the member');
      if (refusal !== undefined) return { ok: false, problem: refusal };
      deploy.dockerignore = child as readonly string[];
      continue;
    }
    if (key === 'healthcheck') {
      if (!isObject(child)) return refuse(`${base}.healthcheck`, 'must be an object');
      const parsed: {
        interval?: string;
        timeout?: string;
        retries?: number;
        startPeriod?: string;
      } = { ...child };
      for (const childKey of Object.keys(child)) {
        const childValue = child[childKey];
        const field = `${base}.healthcheck.${childKey}`;
        if (childKey === 'interval' || childKey === 'timeout' || childKey === 'startPeriod') {
          if (typeof childValue !== 'string' || !isComposeDuration(childValue))
            return refuse(field, 'must be a duration such as "5s"');
          parsed[childKey] = childValue;
        } else if (childKey === 'retries') {
          const retries = readBoundedInteger(childValue, 1);
          if (retries === undefined)
            return refuse(field, 'must be an integer from 1 through 2147483647');
          parsed.retries = retries;
        } else {
          unknownKey(`healthcheck.${childKey}`);
        }
      }
      if (Object.keys(parsed).length > 0) deploy.healthcheck = parsed;
      continue;
    }
    unknownKey(key);
  }
  const hasSettings = Object.keys(deploy).length > 0;
  return hasSettings ? { ok: true, deploy, warnings } : { ok: true, warnings };
}

/**
 * Whether a broker's connection value is an endpoint a stored URL may replace.
 *
 * The same rule `--broker-url` applies: `memory` has no endpoint, and the
 * `pubsub` / `service-bus` values are a project id and a secret read from the
 * environment. A hand-edited URL on one of those would otherwise be rendered as
 * that value's fallback — a URL passed as a GCP project id or an Azure
 * connection string.
 *
 * @param broker - A known broker name
 * @returns `true` when a URL may be recorded for it
 */
function addressable(broker: string): boolean {
  return getBroker(broker)?.connection?.urlOverridable === true;
}

/**
 * Refuses a stored broker address carrying a user, password or query. The
 * address is written to committed files, so only a plain address may be read
 * back; the refusal never repeats the address.
 *
 * @param field - The manifest field that holds the address
 * @param broker - A known, addressable broker name
 * @param url - The stored address
 * @returns The refused result, or `undefined` when the address is plain
 */
function credentialedAddressRefusal(
  field: 'brokerUrl' | 'transportUrl',
  broker: string,
  url: string,
): { readonly ok: false; readonly problem: WorkspaceManifestProblem } | undefined {
  const variable = getBroker(broker)?.connection?.variable;
  if (variable === undefined) return undefined;
  if (isPlainAddress(url)) return undefined;
  return malformed(
    field,
    `may hold only a scheme, host, port and path, because Git keeps the file. ` +
      `Remove it from setu.workspace.json, and set ${variable} in each member's .env and in your secret store`,
  );
}

/**
 * The refusal of a manifest whose field has the wrong type or value.
 *
 * @param field - The field, as a path in the file
 * @param requirement - What it must be
 * @returns The refused result
 */
function malformed(
  field: string,
  requirement: string,
): { readonly ok: false; readonly problem: WorkspaceManifestProblem } {
  return { ok: false, problem: { kind: 'malformed', detail: `\`${field}\` ${requirement}.` } };
}

/** The bus a manifest records, read from either manifest version. */
type BusRead =
  | {
      readonly ok: true;
      readonly broker: BrokerName;
      readonly brokerUrl?: string;
      /** A version-1 `grpc` transport: every member co-serves gRPC. */
      readonly everyMemberGrpc: boolean;
    }
  | { readonly ok: false; readonly problem: WorkspaceManifestProblem };

/**
 * Reads the broker, and the version-1 transport it replaced.
 *
 * Version 1 recorded ONE `transport` that was either a broker or a call style.
 * It maps as M138 §3.1 tabulates: a broker name is the broker; `grpc` is the
 * in-memory broker with every member on gRPC; `http` or absent is the in-memory
 * broker. A `transportUrl` beside a call style addressed nothing and is refused.
 * A version-2 file still carrying either version-1 field is refused, so a file
 * cannot be half-migrated.
 *
 * @param record - The parsed manifest
 * @param version - Its declared version, already known to be 1 or 2
 * @returns The bus, or why the manifest cannot be used
 */
function readBus(record: Record<string, unknown>, version: number): BusRead {
  if (version === LEGACY_TRANSPORT_VERSION) {
    if (record['broker'] !== undefined || record['brokerUrl'] !== undefined)
      return malformed('version', 'must be 2 in a file with `broker` or `brokerUrl`');
    // Only an ABSENT field takes the default: an explicit `null` is a value this
    // CLI does not know, refused like any other, never read as the default.
    const transport = record['transport'] === undefined ? 'http' : record['transport'];
    const url = record['transportUrl'];
    if (typeof transport !== 'string') {
      return { ok: false, problem: { kind: 'unknown-broker', broker: String(transport) } };
    }
    if (url !== undefined && typeof url !== 'string')
      return malformed('transportUrl', 'must be a string');
    if (transport === 'http' || transport === 'grpc') {
      if (url !== undefined)
        return malformed('transportUrl', `has nothing to address on ${transport}`);
      return { ok: true, broker: DEFAULT_BROKER, everyMemberGrpc: transport === 'grpc' };
    }
    if (getBroker(transport) === undefined) {
      return { ok: false, problem: { kind: 'unknown-broker', broker: transport } };
    }
    if (url !== undefined && !addressable(transport))
      return malformed('transportUrl', `cannot be set for ${transport}`);
    if (url !== undefined) {
      const refusal = credentialedAddressRefusal('transportUrl', transport, url);
      if (refusal !== undefined) return refusal;
    }
    return {
      ok: true,
      broker: transport as BrokerName,
      ...(url === undefined ? {} : { brokerUrl: url }),
      everyMemberGrpc: false,
    };
  }
  if (record['transport'] !== undefined || record['transportUrl'] !== undefined)
    return malformed('transport', 'belongs to version 1; use `broker` and `brokerUrl`');
  const broker = record['broker'] === undefined ? DEFAULT_BROKER : record['broker'];
  if (typeof broker !== 'string' || getBroker(broker) === undefined) {
    return { ok: false, problem: { kind: 'unknown-broker', broker: String(broker) } };
  }
  const url = record['brokerUrl'];
  if (url !== undefined && typeof url !== 'string')
    return malformed('brokerUrl', 'must be a string');
  if (url !== undefined && !addressable(broker))
    return malformed('brokerUrl', `cannot be set for the ${broker} broker`);
  if (url !== undefined) {
    const refusal = credentialedAddressRefusal('brokerUrl', broker, url);
    if (refusal !== undefined) return refusal;
  }
  return {
    ok: true,
    broker: broker as BrokerName,
    ...(url === undefined ? {} : { brokerUrl: url }),
    everyMemberGrpc: false,
  };
}

/**
 * Reads and validates the workspace manifest in a directory using the shared
 * bounded text reader. The executable opens only regular files and refuses
 * links at the manifest path. Missing, unreadable and invalid manifests
 * have distinct results.
 *
 * @param fs - The filesystem to read through
 * @param dir - The workspace root (absolute)
 * @param options - Mark an ancestor probe so ENOTDIR remains a filesystem failure there
 * @returns The manifest, or why it could not be used
 */
export async function readWorkspaceManifest(
  fs: IFileSystem,
  dir: string,
  options: { readonly ancestor?: boolean } = {},
): Promise<WorkspaceManifestResult> {
  const path = joinPath(dir, WORKSPACE_MANIFEST);
  let source: string | undefined;
  try {
    source = await readExistingText(fs, path);
  } catch (cause) {
    const failure = cause instanceof Error ? cause : new Error(String(cause));
    const code = 'code' in failure ? failure.code : undefined;
    if (code === 'ENOTDIR' && options.ancestor !== true)
      return { ok: false, problem: { kind: 'absent' } };
    const invalidUtf8 = code === 'ERR_ENCODING_INVALID_ENCODED_DATA';
    if (typeof code === 'string' && !invalidUtf8) {
      const message = `Cannot read ${escapeName(path)} (${escapeName(code)}).`;
      return {
        ok: false,
        problem: {
          kind: 'unreadable',
          message,
          filesystemError: {
            code,
            error: new WorkspaceManifestReadError(message, { cause: failure }),
          },
        },
      };
    }
    const reason = invalidUtf8 ? 'is not valid UTF-8' : failure.message;
    // The bounded reader's own refusals already prefix the path.
    const detail = reason.startsWith(`${path}: `) ? reason.slice(path.length + 2) : reason;
    return {
      ok: false,
      problem: {
        kind: 'unreadable',
        message: `Cannot read ${escapeName(path)}: ${escapeName(detail)}`,
      },
    };
  }
  if (source === undefined) return { ok: false, problem: { kind: 'absent' } };

  let parsed: unknown;
  try {
    // Preserve the previous decoder's handling of a single leading BOM.
    parsed = JSON.parse(source.replace(/^\uFEFF/, ''));
  } catch {
    return { ok: false, problem: { kind: 'malformed' } };
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, problem: { kind: 'malformed', detail: 'It must hold a JSON object.' } };
  }
  const record = parsed as Record<string, unknown>;

  const version = record['version'];
  if (typeof version !== 'number') return malformed('version', 'must be a number');
  if (version !== WORKSPACE_VERSION && version !== LEGACY_TRANSPORT_VERSION) {
    const cliVersion = record['cliVersion'];
    return {
      ok: false,
      problem: {
        kind: 'unsupported-version',
        version,
        ...(typeof cliVersion === 'string' ? { cliVersion } : {}),
      },
    };
  }

  // A manifest made by 0.13.0 has no name. It reads as the root basename's slug — derived
  // from the dir this reader already takes — so build, deploy and the deploy regex all see a
  // name, and the next command that writes the manifest records it. A recorded name is
  // refused rather than re-slugged when it is not one Compose would accept: re-naming it
  // silently would move every image the developer's node already holds.
  const rawName = record['name'];
  const name = rawName === undefined ? workspaceProjectSlugOf(dir) : rawName;
  if (typeof name !== 'string') return malformed('name', 'must be a string');
  if (!PROJECT_NAME_PATTERN.test(name)) {
    return { ok: false, problem: { kind: 'invalid-name', name } };
  }

  const devtoolBasePort = record['devtoolBasePort'];
  if (devtoolBasePort !== undefined && typeof devtoolBasePort !== 'number') {
    return malformed('devtoolBasePort', 'must be a number');
  }
  if (devtoolBasePort !== undefined && !isUsablePort(devtoolBasePort)) {
    return {
      ok: false,
      problem: { kind: 'invalid-port', port: devtoolBasePort, field: 'devtoolBasePort' },
    };
  }
  const devBasePort = record['devBasePort'];
  if (devBasePort !== undefined && typeof devBasePort !== 'number')
    return malformed('devBasePort', 'must be a number');
  if (devBasePort !== undefined && !isUsablePort(devBasePort))
    return {
      ok: false,
      problem: { kind: 'invalid-port', port: devBasePort, field: 'devBasePort' },
    };
  const basePort = record['basePort'];
  if (typeof basePort !== 'number') return malformed('basePort', 'must be a number');
  if (!isUsablePort(basePort)) {
    return { ok: false, problem: { kind: 'invalid-port', port: basePort, field: 'basePort' } };
  }

  const bus = readBus(record, version);
  if (!bus.ok) return bus;
  const redisClient = record['redisClient'];
  if (redisClient !== undefined && redisClient !== 'node-redis') {
    return {
      ok: false,
      problem: { kind: 'unknown-redis-client', redisClient: String(redisClient) },
    };
  }
  // Absent → `deno`, so a workspace created before this field existed keeps its
  // shape. An unrecognised value is refused rather than defaulted, exactly as an
  // unknown transport is: silently rebuilding a workspace with the wrong
  // toolchain would rewrite every member's manifest and its Dockerfile.
  const rawRuntime = record['runtime'];
  const runtime = rawRuntime === undefined ? 'deno' : rawRuntime;
  if (typeof runtime !== 'string' || !isTargetRuntime(runtime) || !isWorkspaceRuntime(runtime)) {
    return { ok: false, problem: { kind: 'unknown-runtime', runtime: String(runtime) } };
  }

  const libsDockerignore = record['libsDockerignore'];
  if (libsDockerignore !== undefined) {
    const refusal = dockerignoreRefusal(libsDockerignore, 'libsDockerignore', 'libs/');
    if (refusal !== undefined) return { ok: false, problem: refusal };
  }

  const rawMembers = record['members'];
  if (!Array.isArray(rawMembers)) return malformed('members', 'must be an array');

  const members: WorkspaceMember[] = [];
  const warnings: string[] = [];
  for (const [index, entry] of rawMembers.entries()) {
    const rawName =
      typeof entry === 'object' && entry !== null
        ? (entry as Record<string, unknown>)['name']
        : undefined;
    if (typeof rawName === 'string' && rawName !== '' && !isMemberName(rawName)) {
      return { ok: false, problem: { kind: 'invalid-member-name', name: rawName } };
    }
    const parsedMember = toMember(entry);
    if (typeof parsedMember === 'string') {
      return {
        ok: false,
        problem: { kind: 'malformed', detail: `In \`members[${index}]\`, ${parsedMember}.` },
      };
    }
    // A version-1 `grpc` transport meant every member co-served gRPC; version 2
    // records that on each member, so the mapping happens here, once.
    const member = bus.everyMemberGrpc ? { ...parsedMember, rpc: 'grpc' as const } : parsedMember;
    // One bad entry invalidates the manifest rather than being dropped: a
    // silently omitted member is a member every sibling's map stops naming, and
    // the CLI would then reallocate its port to someone else.

    // A deploy block the renderers cannot honour refuses the whole manifest: a
    // silently omitted setting is a setting the developer recorded and believes
    // is applied. Unknown keys are not refused, only warned about (see the read
    // below).
    const deploy = readDeploy(isObject(entry) ? entry['deploy'] : undefined, member.name, index);
    if (!deploy.ok) return deploy;
    // One push per warning: 1 MiB holds ~135,000 unknown deploy keys, and a spread call
    // with more than ~125,000 arguments overflows the stack.
    for (const warning of deploy.warnings) warnings.push(warning);
    // A probe path and the Compose healthcheck apply only to a member with
    // `healthProbes: true` (its HTTP probes). Any other member renders TCP probes
    // and no healthcheck, so these settings are read but would be silently dropped.
    if (member.healthProbes !== true && deploy.deploy !== undefined) {
      const unused = [
        ...(deploy.deploy.readiness?.path === undefined ? [] : ['readiness.path']),
        ...(deploy.deploy.liveness?.path === undefined ? [] : ['liveness.path']),
        ...(deploy.deploy.healthcheck === undefined ? [] : ['healthcheck']),
      ];
      for (const field of unused)
        warnings.push(
          `member "${escapeName(member.name)}" sets deploy.${field}, which applies only to HTTP health probes; without healthProbes: true it renders TCP probes and no Compose healthcheck, so the setting is ignored`,
        );
    }
    const deployMember =
      deploy.deploy === undefined ? member : { ...member, deploy: deploy.deploy };
    // Checked on the way IN, so an unusable port can never reach a generated
    // module. Every member's port is written into its own `main.ts` binding and
    // into every sibling's discovery map, so one bad value breaks the whole
    // workspace — and `generate app` would otherwise report success while doing
    // it.
    if (!isUsablePort(deployMember.port)) {
      return {
        ok: false,
        problem: {
          kind: 'invalid-port',
          port: deployMember.port,
          field: `member "${deployMember.name}"`,
        },
      };
    }
    // Range-checked on the way IN for the same reason `port` is: the value is
    // written into the member's generated dev entry and read by the launcher as
    // its connect address, so one bad number produces a project that cannot
    // start its connector from a command that reported success.
    if (deployMember.devtoolPort !== undefined && !isUsablePort(deployMember.devtoolPort)) {
      return {
        ok: false,
        problem: {
          kind: 'invalid-port',
          port: deployMember.devtoolPort,
          field: `member "${deployMember.name}" devtoolPort`,
        },
      };
    }
    for (const field of ['inspectPort', 'vitePort'] as const)
      if (deployMember[field] !== undefined && !isUsablePort(deployMember[field]))
        return {
          ok: false,
          problem: {
            kind: 'invalid-port',
            port: deployMember[field]!,
            field: `member "${deployMember.name}" ${field}`,
          },
        };
    members.push(deployMember);
  }

  const collision = findSecretCollision(members);
  if (collision !== undefined) return { ok: false, problem: collision };

  // A warning, not a refusal: two members that never run together may share a port on purpose.
  const owners = new Map<number, string>();
  for (const member of members)
    for (const field of ['port', 'devtoolPort', 'inspectPort', 'vitePort'] as const) {
      const port = member[field];
      if (port === undefined) continue;
      const owner = owners.get(port);
      if (owner === undefined) owners.set(port, `${member.name}'s ${field}`);
      else
        warnings.push(
          `${member.name}'s ${field} is ${port}, the same as ${owner}: they cannot run at the same time. Change one in ${WORKSPACE_MANIFEST}, then run setu sync`,
        );
    }

  const names = new Set(members.map((member) => member.name));
  for (const member of members) {
    const dependencies = member.dependsOn ?? [];
    if (
      dependencies.includes(member.name) ||
      new Set(dependencies).size !== dependencies.length ||
      dependencies.some((dependency) => !names.has(dependency))
    )
      return malformed(`members.${member.name}.dependsOn`, 'must name other members, each once');
  }

  return {
    ok: true,
    warnings,
    manifest: {
      // The CURRENT version, never the parsed one: four commands re-serialize a
      // read manifest, and writing `version: 1` back with a `broker` in it would
      // send the next read down the version-1 path, where an absent `transport`
      // maps to `memory` — the silent fallback the bump exists to prevent.
      version: WORKSPACE_VERSION,
      name,
      basePort,
      ...(devtoolBasePort === undefined ? {} : { devtoolBasePort }),
      ...(devBasePort === undefined ? {} : { devBasePort }),
      broker: bus.broker,
      ...(redisClient === undefined ? {} : { redisClient }),
      runtime,
      ...(bus.brokerUrl === undefined ? {} : { brokerUrl: bus.brokerUrl }),
      ...(libsDockerignore === undefined
        ? {}
        : { libsDockerignore: libsDockerignore as readonly string[] }),
      members,
    },
  };
}

/**
 * Renders a workspace manifest as the file's contents.
 *
 * @param manifest - The manifest to serialize
 * @returns The `setu.workspace.json` contents
 */
export function renderWorkspaceManifest(manifest: WorkspaceManifest): string {
  const { devtoolBasePort, devBasePort, name, version, ...rest } = manifest;
  return `${JSON.stringify(
    {
      version,
      // Right after version, where the reader finds it first: every render of a read
      // manifest re-records the name the reader derived, so a 0.13.0 file gains it.
      name,
      // Which CLI wrote the file, so a later one can say what the workspace was made with.
      cliVersion: VERSION,
      ...rest,
      ...(devtoolBasePort === undefined ? {} : { devtoolBasePort }),
      ...(devBasePort === undefined ? {} : { devBasePort }),
    },
    null,
    2,
  )}\n`;
}

/**
 * Chooses the port a new member binds.
 *
 * One above the highest port in use, never below the base. Derived from the
 * MAXIMUM rather than from the member count, so adding a member can never
 * change the port an existing one binds — an index-derived port would shift
 * every member sorting after a newly inserted name, silently moving a running
 * service.
 *
 * Connector ports live in their own range ({@linkcode allocateDevtoolPort}), so
 * the maximum is taken over APPLICATION ports only — walking `devtoolPort` too
 * would drag every later application past the first connector and into the
 * connector range (`basePort + 1000` onward), interleaving the two kinds again.
 * A candidate equal to a recorded connector port, which a hand-edited or
 * overlapping range can produce, is skipped instead, so neither allocator ever
 * hands out the other's number.
 *
 * Returns `undefined` rather than a number past {@linkcode MAX_PORT}: a
 * workspace based at 65535 has exactly one member's worth of room, and handing
 * out 65536 would write a `main.ts` that throws `Invalid port (out of range)`
 * the first time it runs.
 *
 * @param manifest - The workspace's current state
 * @returns The port for the next member, or undefined when the range is spent
 */
export function allocatePort(manifest: WorkspaceManifest): number | undefined {
  let highest = manifest.basePort - 1;
  for (const member of manifest.members) {
    if (member.port > highest) highest = member.port;
  }
  let candidate = highest + 1;
  const used = recordedPorts(manifest);
  while (candidate <= MAX_PORT && used.has(candidate)) candidate++;
  return isUsablePort(candidate) ? candidate : undefined;
}

/** Returns the recorded connector range or its bounded default. */
export function devtoolRangeStart(manifest: WorkspaceManifest): number {
  return manifest.devtoolBasePort ?? Math.min(MAX_PORT, manifest.basePort + 1000);
}

/** Chooses the next connector port, skipping every configured application port. */
export function allocateDevtoolPort(manifest: WorkspaceManifest): number | undefined {
  let highest = devtoolRangeStart(manifest) - 1;
  for (const member of manifest.members) {
    if (member.devtoolPort !== undefined) highest = Math.max(highest, member.devtoolPort);
  }
  let candidate = highest + 1;
  const applicationPorts = recordedPorts(manifest);
  while (candidate <= MAX_PORT && applicationPorts.has(candidate)) candidate++;
  return isUsablePort(candidate) ? candidate : undefined;
}

/**
 * Every recorded app, connector, inspector and Vite port, including stopped members.
 *
 * @param manifest - The workspace's recorded assignments
 * @returns All occupied ports, without duplicates
 * @since 0.12.0
 */
export function recordedPorts(manifest: WorkspaceManifest): ReadonlySet<number> {
  return new Set(
    manifest.members.flatMap((member) =>
      [member.port, member.devtoolPort, member.inspectPort, member.vitePort].filter(
        (port): port is number => port !== undefined,
      ),
    ),
  );
}

/**
 * Chooses a development port from its range, avoiding every recorded port.
 *
 * @param manifest - The workspace's port ranges and recorded assignments
 * @returns The next inspector or Vite port, or undefined when the range is exhausted
 * @since 0.12.0
 */
export function allocateDevPort(manifest: WorkspaceManifest): number | undefined {
  let candidate = manifest.devBasePort ?? manifest.basePort + 2000;
  for (const member of manifest.members)
    for (const port of [member.inspectPort, member.vitePort])
      if (port !== undefined) candidate = Math.max(candidate, port + 1);
  const used = recordedPorts(manifest);
  while (candidate <= MAX_PORT && used.has(candidate)) candidate++;
  return isUsablePort(candidate) ? candidate : undefined;
}
