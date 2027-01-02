/**
 * The workspace-member overlay — what makes a member's config read its
 * generated discovery map.
 *
 * A member is an ordinary scaffolded project, rendered by
 * `templates/project-files.ts` like any other. Two things differ, and both
 * point the member's config at a CLI-owned module rather than at a literal:
 * its `ServiceDiscoveryPlugin` wiring reads `src/discovery/services.ts`, and its
 * broker options and RPC plugins come from `src/transport/index.ts` (M138), so
 * a later change to either regenerates a module and leaves the config alone.
 * The discovery half is added to a member that calls another member and has no
 * discovery wiring of its own — the same wiring a microservice member has.
 *
 * @module
 */

import { JOBS_SEAM } from '../seams/jobs.ts';
import type { TargetRuntime } from '../constants.ts';
import type { ResolvedHost } from '../templates/project-files.ts';
import { wrapProse } from '../utils/wrap-prose.ts';
import { DISCOVERY_OPTIONS_EXPORT, DISCOVERY_SPECIFIER } from './discovery-module.ts';
import { workspaceProfile, type WorkspaceRuntimeProfile } from './runtime-profile.ts';
import type { BrokerSpec } from './transport.ts';
import { GRPC_CALLER_CLIENTS, GRPC_PLUGIN, type RpcSpec } from './rpc.ts';
import { PROTO_OUT_DIR, PROTO_TASK } from './proto-toolchain.ts';
import { withClientDependencies } from '../templates/client-dependencies.ts';
import { brokerEnvVariables } from '../templates/broker.ts';
import { NODE_REDIS_MODULE_PATH, nodeRedisModuleFile } from '../templates/node-redis.ts';
import {
  renderTransportModule,
  TRANSPORT_EXPORTS,
  TRANSPORT_MODULE,
  TRANSPORT_SPECIFIER,
  transportModuleShape,
  type TransportModuleInput,
} from './transport-module.ts';

/** The package whose wiring the discovery overlay rewrites. */
const DISCOVERY_PACKAGE = 'service-discovery-plugin';

/** The wirings the transport module's options replace the arguments of. */
const MESSAGING_PACKAGE = 'messaging-plugin';
const QUEUE_PACKAGE = 'queue-plugin';

/**
 * Points a member at its generated discovery map and transport module.
 *
 * The discovery half rewrites the wiring a member already has. A member that
 * calls another member and registers no `ServiceDiscoveryPlugin` of its own (a
 * `rest` or `class-based` member) gains one, wired to the generated map — the
 * same wiring a microservice member has, and the package the manifest gains
 * alongside it. That holds whatever RPC style the called member has, so changing
 * the style later finds the wiring in place. A member that calls none keeps its config,
 * because adding the import would put an identifier in its `setu.config.ts`
 * that no wiring reads. Being REACHABLE by siblings and CONSUMING their map are
 * separate properties: every member appears in every other member's map
 * regardless of what it installs.
 *
 * @param host - The member's resolved host
 * @param broker - The workspace's broker
 * @param rpc - The member's own RPC style
 * @param member - The member's kebab-case name, which names its proto package
 * @param profile - The workspace's runtime profile
 * @param endpoint - The workspace's `brokerUrl`, when it set one
 * @param targets - The gRPC members this member calls (M139b §3.12)
 * @param calls - Whether this member calls any member, in any RPC style
 * @returns The host reading both CLI-owned modules
 */
export function withWorkspaceMember(
  host: ResolvedHost,
  broker: BrokerSpec,
  rpc: RpcSpec,
  member: string,
  profile: WorkspaceRuntimeProfile = workspaceProfile('node'),
  endpoint?: string,
  targets: readonly string[] = [],
  calls: boolean = targets.length > 0,
): ResolvedHost {
  return withGrpcReadme(
    withTransportModule(
      withDiscoveryMap(host, calls),
      {
        broker,
        rpc,
        member,
        grpcTargets: targets,
        host: host.appFactory === undefined ? 'plugin-list' : 'app-factory',
        profile,
        messaging: host.plugins.some((wiring) => wiring.pkg === MESSAGING_PACKAGE),
        queue: host.plugins.some((wiring) => wiring.pkg === QUEUE_PACKAGE),
        ...(endpoint === undefined ? {} : { brokerUrl: endpoint }),
      },
      member,
    ),
    rpc,
    member,
    profile.manifestKind === 'deno',
  );
}

/** Where the toolchain files a gRPC member's proto step reads live. */
const PROTO_DIR_NAME = 'proto';

/**
 * The README section a gRPC member gains: that it serves gRPC, and the step
 * from a `.proto` file to a caller.
 *
 * @param member - The member's kebab-case name, which is the target a caller names
 * @param onDeno - Whether the member runs its tasks through Deno
 * @returns The formatted section, ending in a newline
 */
function grpcReadmeSection(member: string, onDeno: boolean): string {
  const run = `${onDeno ? 'deno task' : 'npm run'} ${PROTO_TASK}`;
  return `${[
    '## gRPC',
    '',
    wrapProse(
      'This member also serves Connect/gRPC beside its HTTP routes, at the procedure paths of ' +
        'the services its `grpc.addService` calls register.',
    ),
    '',
    wrapProse(
      `To serve one of your own: edit \`${PROTO_DIR_NAME}/\`, run \`${run}\`, and hand the ` +
        `descriptor that lands in \`${PROTO_OUT_DIR}/\` to \`grpc.addService\` — ` +
        `\`${PROTO_DIR_NAME}/README.md\` shows the call.`,
    ),
    '',
    wrapProse(
      `A caller reaches the service through discovery: \`grpcClient(services, YourService, ` +
        `'${member}')\` from \`@setu-ts/grpc-plugin\`, on a member that depends on this one.`,
    ),
  ].join('\n')}\n`;
}

/**
 * Appends the gRPC README section to a member that serves gRPC, keeping the
 * section its template already contributes.
 *
 * @param host - The member's resolved host
 * @param rpc - The member's RPC style
 * @param member - The member's kebab-case name
 * @param onDeno - Whether the member runs its tasks through Deno
 * @returns The host with the section appended, or the input unchanged
 */
function withGrpcReadme(
  host: ResolvedHost,
  rpc: RpcSpec,
  member: string,
  onDeno: boolean,
): ResolvedHost {
  if (rpc.plugin === undefined) return host;
  const section = grpcReadmeSection(member, onDeno);
  const existing = host.manifest?.readmeSection;
  if (existing === undefined) {
    return { ...host, manifest: { ...host.manifest, readmeSection: section } };
  }
  const composed =
    typeof existing === 'string'
      ? `${existing}\n${section}`
      : (invocation: string, runtime: TargetRuntime, isMember?: boolean, resolved?: ResolvedHost) =>
          `${existing(invocation, runtime, isMember, resolved)}\n${section}`;
  return { ...host, manifest: { ...host.manifest, readmeSection: composed } };
}

/**
 * Points a member's discovery wiring at its generated map.
 *
 * @param host - The member's resolved host
 * @param calls - Whether this member calls another member
 * @returns The host with the discovery wiring and import, or the input unchanged
 */
function withDiscoveryMap(host: ResolvedHost, calls: boolean): ResolvedHost {
  if (host.appFactory !== undefined) {
    return {
      ...host,
      appFactoryContext: { ...host.appFactoryContext, discoveryOptions: DISCOVERY_OPTIONS_EXPORT },
      localImports: [
        ...host.localImports,
        { symbols: [DISCOVERY_OPTIONS_EXPORT], from: DISCOVERY_SPECIFIER },
      ],
    };
  }
  // A member that calls another one resolves it through the map; one whose host registers
  // no `ServiceDiscoveryPlugin` (a rest or class-based member) gains one, wired
  // to the generated options — the same wiring a microservice member has.
  const hasDiscovery = host.plugins.some((wiring) => wiring.pkg === DISCOVERY_PACKAGE);
  if (!hasDiscovery && !calls) return host;

  const discovery = {
    pkg: DISCOVERY_PACKAGE,
    symbol: 'ServiceDiscoveryPlugin',
    args: `${DISCOVERY_OPTIONS_EXPORT}()`,
  };
  return {
    ...host,
    plugins: hasDiscovery
      ? host.plugins.map((wiring) =>
          wiring.pkg === DISCOVERY_PACKAGE ? { ...wiring, args: discovery.args } : wiring,
        )
      : [...host.plugins, discovery],
    localImports: [
      ...host.localImports,
      { symbols: [DISCOVERY_OPTIONS_EXPORT], from: DISCOVERY_SPECIFIER },
    ],
  };
}

/**
 * Writes the member's transport module and points its config at it.
 *
 * A plugin-list config passes `messagingOptions()` to the template's own
 * `MessagingPlugin` and spreads `queueOptions()` into its `QueuePlugin`, rather
 * than registering second ones: the kernel refuses a duplicate plugin name at
 * `start()`. A member whose template registers no messaging gets no such call,
 * so a broker never hands a service a bus its template did not ask for. A
 * starter-composed config passes the same functions to the starter's
 * `messaging`/`queue` options, which it always registers.
 *
 * The packages the module imports are declared here: the broker's clients (an
 * optional peer of the plugin, `client-dependencies.ts`), and for gRPC the plugin
 * itself, its clients and the proto toolchain.
 *
 * @param host - The member's resolved host
 * @param input - The module's inputs
 * @param member - The member's kebab-case name
 * @returns The host with the module, the config calls and the declared packages
 */
function withTransportModule(
  host: ResolvedHost,
  input: TransportModuleInput,
  member: string,
): ResolvedHost {
  const shape = transportModuleShape(input);
  const { broker, rpc } = input;
  const factory = input.host === 'app-factory';
  const onDeno = input.profile.manifestKind === 'deno';
  const symbols = [
    TRANSPORT_EXPORTS.runtime,
    ...(shape.messaging ? [TRANSPORT_EXPORTS.messaging] : []),
    ...(shape.queue ? [TRANSPORT_EXPORTS.queue] : []),
    TRANSPORT_EXPORTS.plugins,
    ...(shape.csrf ? [TRANSPORT_EXPORTS.csrf] : []),
  ];
  const nodeRedis =
    broker.redisClient === 'node-redis' && (shape.messaging || shape.queue)
      ? [nodeRedisModuleFile()]
      : [];
  const note = broker.connection?.note;
  const emulatorNames = new Set((broker.connection?.emulator ?? []).map((entry) => entry.variable));
  const wired: ResolvedHost = {
    ...host,
    ...(emulatorNames.size === 0 || (!shape.messaging && !shape.queue)
      ? {}
      : {
          manifest: {
            ...host.manifest,
            envVariables: [
              ...(host.manifest?.envVariables ?? []),
              // The emulator rows, and the data connection beside them: an emulator arm's
              // connection is Compose-only, so a cluster takes it from the member's Secret,
              // and `workspace deploy` refuses only a name `.env.example` declares. Without
              // the row a deployed member would fall back to the emulator string in source.
              ...brokerEnvVariables(broker).filter(
                (row) =>
                  (emulatorNames.has(row.name) || row.name === broker.connection?.variable) &&
                  !host.manifest?.envVariables?.some((existing) => existing.name === row.name),
              ),
            ],
          },
        }),
    ...(factory
      ? {
          appFactoryContext: {
            ...host.appFactoryContext,
            runtimeOptions: `${TRANSPORT_EXPORTS.runtime}()`,
            messaging: `${TRANSPORT_EXPORTS.messaging}(config)`,
            queue: `{ ${broker.connection !== undefined && broker.queueArgs !== undefined ? 'processors: [...QUEUE_PROCESSORS], ' : ''}...${TRANSPORT_EXPORTS.queue}(config) }`,
            csrfExclude: `${TRANSPORT_EXPORTS.csrf}()`,
          },
          setupCalls: [
            `for (const plugin of ${TRANSPORT_EXPORTS.plugins}()) app.register(plugin);`,
            ...host.setupCalls,
          ],
        }
      : {
          plugins: host.plugins.map((wiring) =>
            wiring.pkg === MESSAGING_PACKAGE
              ? { ...wiring, args: `${TRANSPORT_EXPORTS.messaging}()` }
              : wiring.pkg === QUEUE_PACKAGE
                ? { ...wiring, args: withQueueSpread(wiring.args) }
                : wiring.pkg === 'runtime'
                  ? { ...wiring, args: withRuntimeSpread(wiring.args) }
                  : wiring,
          ),
          pluginSpreads: [`...${TRANSPORT_EXPORTS.plugins}()`, ...host.pluginSpreads],
        }),
    localImports: [
      ...host.localImports,
      { symbols, from: TRANSPORT_SPECIFIER },
      ...(factory && broker.connection !== undefined && broker.queueArgs !== undefined
        ? [{ symbols: ['QUEUE_PROCESSORS'], from: './src/jobs/index.ts' }]
        : []),
    ],
    files: [
      ...host.files.filter(
        (file) =>
          file.path !== TRANSPORT_MODULE &&
          (nodeRedis.length === 0 || file.path !== NODE_REDIS_MODULE_PATH),
      ),
      { path: TRANSPORT_MODULE, contents: renderTransportModule(input), managed: true },
      ...(factory &&
      broker.connection !== undefined &&
      broker.queueArgs !== undefined &&
      !host.files.some((file) => file.path === JOBS_SEAM.barrel)
        ? [{ path: JOBS_SEAM.barrel, contents: JOBS_SEAM.renderBarrel({}), managed: true }]
        : []),
      ...nodeRedis,
      ...(rpc.memberFiles?.(member, onDeno) ?? []),
    ],
    ...(note === undefined ||
    (!shape.messaging && !shape.queue) ||
    host.transportNotes?.includes(note)
      ? {}
      : { transportNotes: [...(host.transportNotes ?? []), note] }),
    extraFrameworkPackages: [
      ...host.extraFrameworkPackages,
      ...(factory ? ['runtime'] : []),
      ...(factory && broker.connection !== undefined && broker.queueArgs !== undefined
        ? [QUEUE_PACKAGE]
        : []),
      ...(rpc.plugin === undefined && (input.grpcTargets ?? []).length === 0
        ? []
        : [GRPC_PLUGIN.pkg]),
    ],
    // Each manifest kind gets only its own half: a Deno member's tasks and import
    // map, an npm member's scripts and devDependencies.
    ...(onDeno
      ? {
          extraTasks: { ...host.extraTasks, ...rpc.memberTasks },
          extraImports: { ...host.extraImports, ...rpc.memberImports },
        }
      : {
          extraScripts: { ...host.extraScripts, ...rpc.memberScripts },
          extraDevDependencies: { ...host.extraDevDependencies, ...rpc.memberDevDependencies },
        }),
  };
  return withClientDependencies(
    wired,
    [
      ...(shape.messaging && broker.messagingArgs !== undefined
        ? (broker.messagingClients ?? [])
        : []),
      ...(shape.queue && broker.queueArgs !== undefined ? (broker.queueClients ?? []) : []),
      ...(rpc.clients ?? []),
      ...((input.grpcTargets ?? []).length === 0 ? [] : GRPC_CALLER_CLIENTS),
    ].filter((name, index, all) => all.indexOf(name) === index),
  );
}

/**
 * The host's own `RuntimePlugin` options with the transport's runtime options spread first, so a
 * template's options (the REST body cap) are kept and a template with none gains none.
 *
 * @param args - The template's `RuntimePlugin` argument text, if any
 * @returns The argument text calling the transport module's runtime options
 */
function withRuntimeSpread(args: string | undefined): string {
  const call = `${TRANSPORT_EXPORTS.runtime}()`;
  const body =
    args
      ?.trim()
      .replace(/^\{|\}$/g, '')
      .trim()
      .replace(/,$/, '') ?? '';
  return body === '' ? call : `{ ...${call}, ${body} }`;
}

/**
 * Spreads the module's queue options into a `QueuePlugin` argument.
 *
 * The template's own options (the generated jobs seam, `processors`) are kept in
 * front of the spread, so `setu check` still sees the barrel wired.
 *
 * @param args - The wiring's current arguments, if any
 * @returns The arguments calling `queueOptions()`
 */
function withQueueSpread(args: string | undefined): string {
  const call = `${TRANSPORT_EXPORTS.queue}()`;
  const body =
    args
      ?.trim()
      .replace(/^\{|\}$/g, '')
      .trim()
      .replace(/,$/, '') ?? '';
  return body === '' ? call : `{ ${body}, ...${call} }`;
}
