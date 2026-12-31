/**
 * The standalone broker overlay — what `setu new --broker/--queue` applies.
 *
 * The workspace transport overlay already knew how to rewrite a
 * `MessagingPlugin`/`QueuePlugin` wiring from a rendered connection; this module
 * composes that same machinery (via `plugin-args.ts`) for a STANDALONE project,
 * and adds the two things only the standalone path needs: the connection
 * variable in the generated dotenv pair, and a Compose file starting the broker
 * the flag names. It shares every renderer with the workspace rather than
 * keeping a second table, so the two paths cannot drift on the first arm added.
 *
 * @module
 */
import { JOBS_SEAM } from '../seams/jobs.ts';
import type { TargetRuntime } from '../constants.ts';
import type { WorkspaceRuntimeProfile } from '../workspace/runtime-profile.ts';
import {
  getBroker,
  listBrokers,
  listQueues,
  optionCarryingEmulatorEntry,
  renderConfigConditionalSpread,
  renderConfigConnection,
  renderConnection,
  type ArmArgsBuilder,
  type RedisClient,
  type BrokerSpec,
} from '../workspace/transport.ts';
import { getRpc } from '../workspace/rpc.ts';
import type { ParsedArgs } from '../args.ts';
import { escapeName } from '../utils/names.ts';
import type { GeneratedFile } from '../utils/file-writer.ts';
import type { EnvVariable } from './registry.ts';
import { BROKER_COMPOSE_FILE, type ResolvedHost } from './project-files.ts';
import { reindentLiteral, rewritePluginArgs, wrapPluginArgs } from './plugin-args.ts';
import { withClientDependencies } from './client-dependencies.ts';
import { NODE_REDIS_IMPORT, NODE_REDIS_MODULE_PATH, nodeRedisModuleFile } from './node-redis.ts';

/** The package whose wiring a broker arm rewrites. */
const MESSAGING_PACKAGE = 'messaging-plugin';

/** The package whose wiring a queue arm rewrites. */
const QUEUE_PACKAGE = 'queue-plugin';

/**
 * Adds the selected client's imports and the transport's operational note once.
 *
 * Both overlays read the same `connection.note`, and a transport with both arms
 * (redis, rabbitmq) applies both, so an append without the guard would print the
 * paragraph twice in the generated README.
 *
 * @param host - The host the arm rewrote
 * @param spec - The selected transport
 * @returns The host with the imports and note needed by its transport
 */
function withTransportNote(host: ResolvedHost, spec: BrokerSpec): ResolvedHost {
  if (spec.redisClient === 'node-redis') {
    // The client module, not a `redis` import here: see templates/node-redis.ts.
    host = {
      ...host,
      localImports: host.localImports.some((entry) => entry.from === NODE_REDIS_IMPORT.from)
        ? host.localImports
        : [...host.localImports, NODE_REDIS_IMPORT],
      files: host.files.some((file) => file.path === NODE_REDIS_MODULE_PATH)
        ? host.files
        : [...host.files, nodeRedisModuleFile()],
    };
  }
  const note = spec.connection?.note;
  if (note === undefined) return host;
  const notes = host.transportNotes ?? [];
  if (notes.includes(note)) return host;
  return { ...host, transportNotes: [...notes, note] };
}

/**
 * Renders a transport arm as the value of a full-stack starter option.
 *
 * The ONE rendering of a starter option, shared by `setu new`/`generate app` (through
 * {@linkcode withBrokerArgs}/{@linkcode withQueueArgs}) and `setu add`, so the three entry
 * points cannot drift. The arm's literal is written for the inline plugin list, so it is
 * rendered there with a ConfigPlugin read and shifted two spaces deeper, to a property of
 * the generated factory's returned object (M121 §3.1, §3.2).
 *
 * @param builder - The arm's `messagingArgs` or `queueArgs`
 * @param spec - The selected transport, which declares a connection
 * @param override - The workspace's replacement fallback, when it set one
 * @param projectName - Name used to scope the scheduler lock keys. @since 0.15.0
 * @returns The option literal, indented for an eight-space property
 */
export function starterOptionLiteral(
  builder: ArmArgsBuilder,
  spec: BrokerSpec,
  override?: string,
  projectName?: string,
): string {
  const connection = spec.connection!;
  // The read's first column once shifted: the property sits at 10 and the one long
  // value (the Service Bus emulator string) is the `connectionString:` property.
  const column = spec.name === 'service-bus' ? 28 : 15;
  // The option-carrying emulator entry reads through the starter's config, like
  // the connection value it sits beside; arms without one render the bare shape.
  const adminEntry = optionCarryingEmulatorEntry(connection);
  const admin =
    adminEntry === undefined
      ? undefined
      : renderConfigConditionalSpread(adminEntry.variable, adminEntry.option);
  return reindentLiteral(
    wrapPluginArgs(
      builder(renderConfigConnection(connection, override, column, 8), admin, projectName),
    ),
    6,
    8,
  );
}

/**
 * Rewrites the host's `MessagingPlugin` wiring to the transport's broker arm.
 *
 * A no-op when the spec declares no messaging arm or no connection (the
 * `http`, `grpc` and `memory` arms) and when the host registers no such
 * wiring — the caller refuses those cases on the standalone path rather than
 * letting them pass silently.
 *
 * @param host - The resolved host
 * @param spec - The selected transport
 * @param profile - How the target runtime reads the environment
 * @param override - Replaces the local default as the read's fallback
 * @returns The host with the wiring rewritten, or the input unchanged
 */
export function withBrokerArgs(
  host: ResolvedHost,
  spec: BrokerSpec,
  profile: WorkspaceRuntimeProfile,
  override?: string,
): ResolvedHost {
  if (spec.connection === undefined || spec.messagingArgs === undefined) return host;
  if (host.appFactory !== undefined) {
    return withTransportNote(
      withClientDependencies(
        {
          ...host,
          appFactoryContext: {
            ...host.appFactoryContext,
            messaging: starterOptionLiteral(spec.messagingArgs, spec, override),
          },
        },
        spec.messagingClients ?? [],
      ),
      spec,
    );
  }
  if (!host.plugins.some((wiring) => wiring.pkg === MESSAGING_PACKAGE)) return host;
  // The plugin-list host reads the option from the process environment through
  // the profile, not through a config: the same conditional spread, profile-shaped.
  const adminEntry = optionCarryingEmulatorEntry(spec.connection);
  const admin =
    adminEntry === undefined
      ? undefined
      : profile.envConditionalSpread(adminEntry.variable, adminEntry.option);
  return withTransportNote(
    withClientDependencies(
      rewritePluginArgs(
        host,
        MESSAGING_PACKAGE,
        spec.messagingArgs,
        renderConnection(spec.connection, profile, override),
        admin,
      ),
      spec.messagingClients ?? [],
    ),
    spec,
  );
}

/**
 * Rewrites the host's `QueuePlugin` wiring to the transport's queue arm.
 *
 * Present on fewer transports than {@linkcode withBrokerArgs}: the queue
 * supports fewer backends than the brokers, so a NATS or Kafka selection keeps
 * the in-memory queue — refused by name on the standalone path rather than
 * left as a silent no-op.
 *
 * @param host - The resolved host
 * @param spec - The selected transport
 * @param profile - How the target runtime reads the environment
 * @param override - Replaces the local default as the read's fallback
 * @returns The host with the wiring rewritten, or the input unchanged
 */
export function withQueueArgs(
  host: ResolvedHost,
  spec: BrokerSpec,
  profile: WorkspaceRuntimeProfile,
  override?: string,
): ResolvedHost {
  if (spec.connection === undefined || spec.queueArgs === undefined) return host;
  if (host.appFactory !== undefined) {
    return withTransportNote(
      withClientDependencies(
        {
          ...host,
          extraFrameworkPackages: [...new Set([...host.extraFrameworkPackages, QUEUE_PACKAGE])],
          files: host.files.some((file) => file.path === JOBS_SEAM.barrel)
            ? host.files
            : [
                ...host.files,
                { path: JOBS_SEAM.barrel, contents: JOBS_SEAM.renderBarrel({}), managed: true },
              ],
          localImports: host.localImports.some((entry) => entry.from === './src/jobs/index.ts')
            ? host.localImports
            : [
                ...host.localImports,
                { symbols: ['QUEUE_PROCESSORS'], from: './src/jobs/index.ts' },
              ],
          appFactoryContext: {
            ...host.appFactoryContext,
            queue: withQueueProcessors(starterOptionLiteral(spec.queueArgs, spec, override)),
          },
        },
        spec.queueClients ?? [],
      ),
      spec,
    );
  }
  if (!host.plugins.some((wiring) => wiring.pkg === QUEUE_PACKAGE)) return host;
  return withTransportNote(
    withClientDependencies(
      rewritePluginArgs(
        host,
        QUEUE_PACKAGE,
        spec.queueArgs,
        renderConnection(spec.connection, profile, override),
      ),
      spec.queueClients ?? [],
    ),
    spec,
  );
}

/**
 * The dotenv rows for a transport's connection.
 *
 * `EnvVariable` wants exactly what `TransportConnection` carries: the variable
 * name and the local development value. The tracked `.env.example` writes each
 * name with an EMPTY value automatically, so each row serves both files. Every
 * emulator entry gets its own row with its own description, which the entry
 * declares so the transport stays the single source of the row text.
 *
 * @param spec - The selected transport
 * @returns The connection row and one row per emulator entry, empty without a connection
 */
export function brokerEnvVariables(spec: BrokerSpec): readonly EnvVariable[] {
  const connection = spec.connection;
  if (connection === undefined) return [];
  return [
    {
      name: connection.variable,
      description:
        `${connection.variable} configures the ${spec.name} connection. The local start scripts ` +
        `read this value; a deployment sets it in its own environment.`,
      develop: connection.localDefault,
      // Beside an emulator row, so that tests use one service for both.
      ...(connection.emulator === undefined ? {} : { inTests: true }),
    },
    ...(connection.emulator ?? []).map((entry) => ({
      name: entry.variable,
      description: entry.description,
      develop: entry.localDefault,
      inTests: true,
    })),
  ];
}

/**
 * The text of a Compose file's `services:` section.
 *
 * The section runs to the next top-level key; a column-0 comment does not end it.
 *
 * @param text - The Compose file, with `\n` line ends
 * @returns Where the section's body starts and ends, or undefined when the file
 *   has no block-style `services:` key
 */
function servicesSection(text: string): { start: number; end: number } | undefined {
  const section = /^services:[ \t]*(?:#.*)?$/m.exec(text);
  if (section === null) return undefined;
  const start = section.index + section[0].length;
  const tail = text.slice(start);
  return { start, end: start + (/^[^\s#]/m.exec(tail)?.index ?? tail.length) };
}

/**
 * An existing Compose file with the services a transport needs added at the end
 * of its `services:` section; every other line stays as it is.
 *
 * @param existing - The current Compose file
 * @param spec - The selected transport
 * @returns The extended file, or undefined when it lacks nothing or has no
 *   block-style `services:` section to extend
 * @since 0.15.0
 */
export function withComposeServices(
  existing: string,
  spec: Pick<BrokerSpec, 'compose'>,
): string | undefined {
  const missing = missingComposeServices(existing, spec);
  const text = existing.replace(/\r\n?/g, '\n');
  const section = servicesSection(text);
  if (missing === undefined || section === undefined) return undefined;
  // Blank lines and column-0 comments at the end belong to what follows.
  const body = text.slice(section.start, section.end).replace(/(?:\n(?:[ \t]*|#.*))*$/, '');
  const at = section.start + body.length;
  const rest = text.slice(at);
  const extended = `${text.slice(0, at)}\n${missing}${rest === '' ? '\n' : rest}`;
  return existing.includes('\r\n') ? extended.replaceAll('\n', '\r\n') : extended;
}

/**
 * The Compose service block an existing file lacks for a transport, if any.
 *
 * The caller adds it with {@linkcode withComposeServices}, or prints it for a file
 * that has no `services:` section to extend. Services are matched by their top-level key
 * (`  rabbitmq:`), and only the services the file lacks are returned.
 *
 * @param existing - The current Compose file
 * @param spec - The selected transport
 * @returns The block to add under `services:`, or undefined when nothing is missing
 */
export function missingComposeServices(
  existing: string,
  spec: Pick<BrokerSpec, 'compose'>,
): string | undefined {
  const block = spec.compose?.services;
  if (block === undefined) return undefined;
  // One entry per service the block declares (a two-space key), so only the absent ones
  // are printed: adding one already present would duplicate its key (PR #519 review).
  const entries = block
    .replace(/\n$/, '')
    .split(/^(?= {2}[\w-]+:)/m)
    .map((entry) => ({ name: /^ {2}([\w-]+):/.exec(entry)?.[1], text: entry.replace(/\n$/, '') }));
  // Only the `services:` section counts: a same-named `volumes:` entry is not a service.
  // CRLF files, trailing comments, anchors (`redis: &redis`) and inline values are accepted.
  const text = existing.replace(/\r\n?/g, '\n');
  const section = servicesSection(text);
  const services = section === undefined ? '' : text.slice(section.start, section.end);
  // A service is a key at the section's shallowest key indentation, whatever it is.
  // Quoted keys (`"redis":`, `'redis':`) name the same service as bare ones.
  const keys = [
    ...services.matchAll(/^( +)(?:"([\w.-]+)"|'([\w.-]+)'|([\w.-]+)):(?=[ \t]|$)/gm),
  ].map((match) => ({ depth: match[1]!.length, name: (match[2] ?? match[3] ?? match[4])! }));
  const depth = keys.length === 0 ? 2 : Math.min(...keys.map((key) => key.depth));
  const declared = new Set(keys.filter((key) => key.depth === depth).map((key) => key.name));
  const missing = entries.filter((entry) => entry.name !== undefined && !declared.has(entry.name));
  if (missing.length === 0) return undefined;
  // At the file's own service indentation, so the block pastes as a sibling, not nested.
  const printed = missing.map((entry) => entry.text).join('\n');
  return reindentLiteral(`\n${printed}`, 2, depth).slice(1);
}

/**
 * The `name:` line a developer-owned Compose file lacks, if it lacks one.
 *
 * `setu add` never rewrites a developer's `docker/compose.yaml`; when the file exists
 * without a top-level `name:`, the caller prints this line so the stack starts under the
 * project's own name rather than the directory Compose would otherwise use. A file that
 * already names its project — even a different name — is the developer's, and is left
 * as it is without a word.
 *
 * @param existing - The current Compose file
 * @param projectName - The project's Compose name
 * @returns The one line to add near the top of the file, or undefined when the file names its project
 */
export function missingComposeName(existing: string, projectName: string): string | undefined {
  const text = existing.replace(/\r\n?/g, '\n');
  // A top-level key, plain or quoted, with optional spaces before the colon.
  if (/^(?:name|"name"|'name')[ \t]*:/m.test(text)) return undefined;
  return `name: ${projectName}`;
}

/**
 * Emits the per-project Compose file starting the selected transports' backing
 * services.
 *
 * The messaging plugin connects during `register()` and does not retry, so a
 * fresh scaffold cannot complete `app.start()` with nothing listening — the
 * file exists so the flag's promise ("this project talks to redis") is true the
 * first time it boots. Local backing services only (brokers, and the Mailpit,
 * Qdrant, pgvector and PostgreSQL services `setu add` writes): the deployable
 * image and the full orchestration story are M39's, and the header says so in
 * its own words.
 *
 * @param specs - The selected transports, in flag order
 * @param projectName - The project's Compose name, rendered as the file's `name:`
 * @returns The compose file plus any backing-service config files
 */
export function brokerComposeFiles(
  specs: readonly { readonly name: string; readonly compose?: BrokerSpec['compose'] }[],
  projectName: string,
): readonly GeneratedFile[] {
  // One arm can serve both flags (`--broker redis --queue redis`); its service
  // block must appear once, not twice.
  const backing = [
    ...new Map(
      specs.filter((spec) => spec.compose !== undefined).map((spec) => [spec.name, spec]),
    ).values(),
  ];

  if (backing.length === 0) return [];

  const files: GeneratedFile[] = [
    {
      path: BROKER_COMPOSE_FILE,
      contents: `# Local development backing services for this project.
#
#   docker compose -f ${BROKER_COMPOSE_FILE} up -d
#
# Local backing services only (brokers, Mailpit, Qdrant, pgvector, PostgreSQL): they exist so
# the backends this project selected are listening at app.start(). The deployable
# image and the orchestration objects (Kubernetes, the full stack) are separate
# concerns this file does not own.
name: ${projectName}

services:
${backing.map((spec) => (spec.compose?.services ?? '').replace(/\n$/, '')).join('\n')}
`,
    },
  ];

  for (const spec of backing) {
    for (const file of spec.compose?.files ?? []) files.push(file);
  }
  return files;
}

/**
 * Why a standalone broker/queue flag would be a silent no-op, as source text.
 *
 * Both command refusals and the interactive question skip derive from this
 * function. Starter-composed hosts receive their option arms; inline hosts need
 * matching wiring. Workers continues to use platform queues.
 *
 * @param flag - Which flag the refusal is worded for
 * @param runtime - The selected runtime target
 * @param host - The resolved host AFTER its runtime swap has been applied
 * @returns The refusal message, or undefined when the flag can apply
 */
export function standaloneOverlayRefusal(
  flag: 'broker' | 'queue',
  runtime: TargetRuntime,
  host: ResolvedHost,
): string | undefined {
  if (runtime === 'cloudflare-workers') {
    return (
      `--${flag} cannot apply on Cloudflare Workers: the Workers build replaces ` +
      `${MESSAGING_PACKAGE} and ${QUEUE_PACKAGE} with the platform's own queues and a Durable ` +
      `Object, so there is no wiring left for the flag to rewrite and it would report success ` +
      `while the project talked to Cloudflare. Scaffold for deno, node or bun to select one.`
    );
  }
  if (host.appFactory !== undefined) return undefined;
  const pkg = flag === 'broker' ? MESSAGING_PACKAGE : QUEUE_PACKAGE;
  if (!host.plugins.some((wiring) => wiring.pkg === pkg)) {
    return (
      `--${flag} has nothing to configure: this template registers no ${pkg} wiring, so the ` +
      `flag would be accepted and silently do nothing. Use --template microservice to select ` +
      `a ${flag} (add --style class-based for decorators).`
    );
  }
  return undefined;
}

/**
 * Reads and validates one standalone transport-backend flag.
 *
 * The accepted set is DERIVED from the registry (`listBrokers`/`listQueues`), so
 * help text, refusal text and validation cannot drift from the arms that exist.
 * `memory` is always accepted: it states the default the plugin already takes
 * and rewrites nothing.
 *
 * @param args - The parsed arguments
 * @param flag - Which flag is being read
 * @returns The selected spec (undefined when the flag is absent), or the refusal
 */
/**
 * The Redis arm flags `setu add` accepts, mapped to the plugin they wire.
 * Named after each plugin's own option so the generated call reads like the
 * flag (M131a X88-1). `--store` is shared by `cache` and `idempotency`, so the
 * plugin names the arm.
 */
export const REDIS_ARM_FLAGS: ReadonlyArray<
  readonly [
    flag: string,
    plugin: string,
    arm:
      | 'messagingArgs'
      | 'queueArgs'
      | 'cacheArgs'
      | 'idempotencyArgs'
      | 'schedulerArgs'
      | 'backplaneArgs',
  ]
> = [
  ['broker', 'messaging', 'messagingArgs'],
  ['queue', 'queue', 'queueArgs'],
  ['store', 'cache', 'cacheArgs'],
  ['store', 'idempotency', 'idempotencyArgs'],
  ['lock', 'scheduler', 'schedulerArgs'],
  ['backplane', 'realtime-backplane', 'backplaneArgs'],
];

/**
 * The plugin a Redis arm flag wires, for the plugin being added.
 *
 * `--store` is shared by `cache` and `idempotency`, so the flag alone does not
 * name the arm; the plugin does.
 *
 * @param flag - The arm flag
 * @param plugin - The plugin the flag wires
 * @returns `true` when the spec declares the arm the flag selects
 */
function armFor(
  plugin: string,
):
  | 'messagingArgs'
  | 'queueArgs'
  | 'cacheArgs'
  | 'idempotencyArgs'
  | 'schedulerArgs'
  | 'backplaneArgs' {
  return plugin === 'messaging'
    ? 'messagingArgs'
    : plugin === 'queue'
      ? 'queueArgs'
      : plugin === 'cache'
        ? 'cacheArgs'
        : plugin === 'idempotency'
          ? 'idempotencyArgs'
          : plugin === 'scheduler'
            ? 'schedulerArgs'
            : 'backplaneArgs';
}

/**
 * The values only `setu add` accepts for a transport-backend flag. Neither is a
 * `BrokerSpec`, so a scaffold cannot wire it and `setu new` refuses it; `setu
 * add` answers both before it calls {@linkcode readArmFlag}. `--broker custom`
 * names an application-owned broker instance whose registration it prints, and
 * `--backplane messaging` runs the backplane over the project's message broker.
 */
const ADD_ONLY_ARM_VALUES: ReadonlyMap<string, readonly string[]> = new Map([
  ['broker', ['custom']],
  ['backplane', ['messaging']],
]);

/** The command a transport-backend flag is read for. */
type ArmFlagCommand = 'add' | 'new';

/**
 * The accepted set for a transport-backend flag, derived from the registry so
 * help text, refusal text, validation and the `setu add` prompt cannot drift
 * from the arms that exist. `memory` comes first: it is the default.
 *
 * @param flag - `broker`, `queue`, `store`, `lock` or `backplane`
 * @param command - `add` (the default) ends the list with the values only `setu
 *   add` accepts; `new` lists what a scaffold can wire
 * @returns The accepted values, default first
 */
export function armFlagValues(flag: string, command: ArmFlagCommand = 'add'): readonly string[] {
  const registry =
    flag === 'broker'
      ? listBrokers()
      : flag === 'queue'
        ? listQueues()
        : // The store/lock/backplane arms exist only on the Redis transport (and memory,
          // which states the default and rewrites nothing).
          ['memory', 'redis'];
  return command === 'add' ? [...registry, ...(ADD_ONLY_ARM_VALUES.get(flag) ?? [])] : registry;
}

/**
 * The arm a Redis arm flag selects on a transport spec.
 *
 * @param plugin - The plugin the flag wires
 * @param spec - The transport spec
 * @returns `true` when the spec declares the arm the flag selects
 */
function specHasArm(plugin: string, spec: BrokerSpec): boolean {
  return spec[armFor(plugin)] !== undefined;
}

/**
 * Reads and validates one standalone transport-backend flag.
 *
 * The accepted set is DERIVED from the registry, so help text, refusal text and
 * validation cannot drift from the arms that exist. `memory` is always accepted:
 * it states the default the plugin already takes and rewrites nothing.
 *
 * The refusal names every value the command accepts, so for `setu add` (the
 * default `command`) it ends with the two values that command answers itself
 * before calling this reader; `setu new` passes `command: 'new'` and lists, and
 * accepts, only what a scaffold can wire.
 *
 * @param args - The parsed arguments
 * @param flag - Which flag is being read
 * @param plugin - The plugin the flag wires (for `--store`, cache or idempotency)
 * @param options - `command` names the command reading the flag
 * @returns The selected spec (undefined when the flag is absent), or the refusal
 */
export function readArmFlag(
  args: ParsedArgs,
  flag: string,
  plugin: string,
  client: RedisClient,
  options: { readonly command?: ArmFlagCommand } = {},
):
  | { readonly ok: true; readonly spec?: BrokerSpec }
  | {
      readonly ok: false;
      readonly message: string;
    } {
  const raw = args.flags[flag];
  if (raw === undefined) return { ok: true };

  const accepted = armFlagValues(flag, options.command ?? 'add');
  if (typeof raw !== 'string') {
    return { ok: false, message: `--${flag} needs a value: ${accepted.join(' | ')}.` };
  }

  const spec = getBroker(raw, client);
  const hasArm = spec !== undefined && specHasArm(plugin, spec);
  if (spec === undefined || (raw !== 'memory' && !hasArm)) {
    // The two failures are told apart, because "no such transport" and "this
    // transport has no arm for this flag" are different mistakes.
    const prefix =
      spec === undefined && getRpc(raw) !== undefined
        ? // `http` and `grpc` were `--transport` values before M138; they say how a
          // service is called, which no broker or queue flag selects.
          `"${raw}" is how a service is called, not a backend: a workspace member takes ` +
          `\`generate app <name> --rpc ${raw}\`.`
        : spec === undefined
          ? `Unknown ${flag} "${escapeName(raw)}".`
          : flag === 'broker'
            ? `"${raw}" declares no message-broker wiring.`
            : flag === 'queue'
              ? `"${raw}" declares no queue wiring.`
              : `"${raw}" declares no ${plugin} wiring.`;
    return {
      ok: false,
      message: `${prefix} --${flag} accepts: ${accepted.join(', ')}.`,
    };
  }
  return { ok: true, spec };
}

/**
 * The Redis clients `--redis-client` accepts — the one list, in the order the
 * refusal names them.
 */
export const REDIS_CLIENTS = ['ioredis', 'node-redis'] as const;

/**
 * Validates an explicit Redis client choice before rendering any files.
 *
 * `redisSelected` names whether a Redis arm was chosen. For `setu add` it is
 * computed from the arm flags (M131a X88-1); `setu new` passes its own check
 * over `--broker` and `--queue`, because `--workspace --broker redis` is a Redis
 * arm there too.
 *
 * @since 0.11.0
 */
export function redisClientRefusal(
  args: ParsedArgs,
  runtime: TargetRuntime,
  redisSelected?: boolean,
): string | undefined {
  const raw = args.flags['redis-client'];
  if (raw === undefined) return undefined;
  if (!REDIS_CLIENTS.some((client) => client === raw))
    return `Unknown --redis-client "${escapeName(String(raw))}". Expected ${REDIS_CLIENTS.join(' | ')}.`;
  if (runtime === 'cloudflare-workers')
    return '--redis-client cannot apply on Cloudflare Workers; select deno, node or bun.';
  const selected =
    redisSelected ??
    (args.flags['broker'] === 'redis' ||
      args.flags['queue'] === 'redis' ||
      args.flags['store'] === 'redis' ||
      args.flags['lock'] === 'redis' ||
      args.flags['backplane'] === 'redis');
  if (!selected)
    return '--redis-client requires a Redis arm: --broker redis, --queue redis, --store redis, --lock redis or --backplane redis.';
  return undefined;
}

/**
 * Prefixes the generated processors to a starter queue literal, on its own line at
 * the literal's indentation, so a Deno project (written as rendered) stays
 * `deno fmt`-clean.
 *
 * @param literal - The starter option literal
 * @returns The literal with `processors: [...QUEUE_PROCESSORS]` first
 */
function withQueueProcessors(literal: string): string {
  const indent = /^\{\n([ \t]*)/.exec(literal)?.[1];
  return indent === undefined
    ? literal.replace('{', '{ processors: [...QUEUE_PROCESSORS],')
    : literal.replace('{\n', `{\n${indent}processors: [...QUEUE_PROCESSORS],\n`);
}
