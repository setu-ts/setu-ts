/**
 * The CLI-owned transport module every workspace member carries:
 * `src/transport/index.ts`.
 *
 * A member's `setu.config.ts` is the developer's file, and the CLI never rewrites
 * a plugin call already in it. So the broker options and the RPC plugins are not
 * written INTO it as literals. The config calls functions exported here instead,
 * and this file is regenerated from the workspace manifest whenever the broker
 * or the member's RPC style changes — the same split the discovery map already
 * makes for ports (`discovery-module.ts`). Changing a transport is then a
 * configuration change the code reads (M138 §0).
 *
 * Every export is a FUNCTION, not a constant: `setu commands` imports the
 * config, so a module-scope environment read or client construction would run
 * on every CLI invocation that merely discovers commands.
 *
 * @module
 */

import { GENERATED_PLUGIN_LISTS } from '../constants.ts';
import { reindentLiteral, wrapPluginArgs } from '../templates/plugin-args.ts';
import { GENERATED_LINE_WIDTH } from '../templates/root-settings.ts';
import { starterOptionLiteral } from '../templates/broker.ts';
import { NODE_REDIS_FACTORY, NODE_REDIS_MODULE_PATH } from '../templates/node-redis.ts';
import { GRPC_PLUGIN, type RpcSpec } from './rpc.ts';
import type { WorkspaceRuntimeProfile } from './runtime-profile.ts';
import {
  optionCarryingEmulatorEntry,
  renderConnection,
  type ArmArgsBuilder,
  type BrokerSpec,
} from './transport.ts';

/** Where the module lives, relative to the member root. */
export const TRANSPORT_MODULE = 'src/transport/index.ts';

/** The specifier a member's `setu.config.ts` imports the module by. */
export const TRANSPORT_SPECIFIER: typeof GENERATED_PLUGIN_LISTS.transport.specifier =
  GENERATED_PLUGIN_LISTS.transport.specifier;

/** The exports a member's config calls, by name. */
export const TRANSPORT_EXPORTS = {
  messaging: 'messagingOptions',
  queue: 'queueOptions',
  plugins: GENERATED_PLUGIN_LISTS.transport.name as typeof GENERATED_PLUGIN_LISTS.transport.name,
  csrf: 'csrfExclusions',
  runtime: 'runtimeOptions',
} as const;

/** How the member's config composes its plugins. */
export type TransportHostKind = 'plugin-list' | 'app-factory';

/** Everything the module's contents are a function of. */
export interface TransportModuleInput {
  /** The workspace broker, already resolved with its Redis client. */
  readonly broker: BrokerSpec;
  /** The workspace's broker endpoint override, when it set one. */
  readonly brokerUrl?: string;
  /** The member's own RPC style. */
  readonly rpc: RpcSpec;
  /** The member's kebab-case name, which names its proto package. */
  readonly member: string;
  /**
   * The gRPC members this member calls (`grpcTargets`, M139b §3.12). Non-empty,
   * the module registers the plugin's client for them — with `serve: false`
   * when the member does not serve gRPC itself.
   */
  readonly grpcTargets?: readonly string[];
  /** A plugin list (`createApplication`) or a starter factory (full-stack). */
  readonly host: TransportHostKind;
  /** The member's runtime, which decides how the environment is read. */
  readonly profile: WorkspaceRuntimeProfile;
  /**
   * Whether the member registers `MessagingPlugin` and `QueuePlugin`.
   *
   * Read only on a plugin-list host. A starter factory always registers both,
   * so an app-factory host always gets both functions.
   */
  readonly messaging: boolean;
  /** See {@linkcode TransportModuleInput.messaging}. */
  readonly queue: boolean;
}

/** The functions a rendered module exports, so the config renderer calls exactly those. */
export interface TransportModuleShape {
  /** Whether `messagingOptions` is exported. */
  readonly messaging: boolean;
  /** Whether `queueOptions` is exported. */
  readonly queue: boolean;
  /** Whether `csrfExclusions` is exported (app-factory hosts only). */
  readonly csrf: boolean;
}

/**
 * Which functions a module for this input exports.
 *
 * `transportPlugins` and `runtimeOptions` are always exported, so a member can
 * switch to gRPC without its config changing.
 *
 * @param input - The module's inputs
 * @returns The exported functions besides `transportPlugins`
 */
export function transportModuleShape(input: TransportModuleInput): TransportModuleShape {
  const factory = input.host === 'app-factory';
  return {
    messaging: factory || input.messaging,
    queue: factory || input.queue,
    csrf: factory,
  };
}

/**
 * Renders one option function's body as the literal it returns.
 *
 * The literal comes from the SAME arm renderers the standalone `--broker`
 * overlay uses, so a workspace member and a standalone project on one broker
 * pass the plugin identical options. Those renderers lay a literal out for a
 * plugin argument (depth 6) or a starter option (depth 8); it is re-indented to
 * sit after `return` at depth 2, which `deno fmt` keeps as laid out.
 *
 * @param builder - The arm's renderer, or undefined when the broker has none
 * @param input - The module's inputs
 * @returns The literal, and whether it reads `config`
 */
function optionLiteral(
  builder: ArmArgsBuilder | undefined,
  input: TransportModuleInput,
): { readonly literal: string; readonly readsConfig: boolean } {
  const { broker } = input;
  if (builder === undefined || broker.connection === undefined) {
    return { literal: '{}', readsConfig: false };
  }
  if (input.host === 'app-factory') {
    // The starter's literal reads through `config`, so the option-carrying
    // emulator entry's spread is rendered for that host by the starter renderer.
    return {
      literal: reindentLiteral(starterOptionLiteral(builder, broker, input.brokerUrl), 8, 2),
      readsConfig: true,
    };
  }
  // The plugin-list host reads the option from the process environment through
  // the profile: the same conditional spread, profile-shaped.
  const adminEntry = optionCarryingEmulatorEntry(broker.connection);
  const admin =
    adminEntry === undefined
      ? undefined
      : input.profile.envConditionalSpread(adminEntry.variable, adminEntry.option);
  const connection = renderConnection(broker.connection, input.profile, input.brokerUrl);
  return {
    literal: reindentLiteral(wrapPluginArgs(builder(connection, admin)), 6, 2),
    readsConfig: false,
  };
}

/**
 * Renders one exported option function.
 *
 * @param name - The function's name
 * @param doc - Its one-line JSDoc summary
 * @param type - Its return type, as source
 * @param literal - What it returns
 * @param input - The module's inputs
 * @param readsConfig - Whether the body reads its `config` parameter
 * @returns The function, as source
 */
function optionFunction(
  name: string,
  doc: string,
  type: string,
  literal: { readonly literal: string; readonly readsConfig: boolean },
  input: TransportModuleInput,
): string {
  // Prefixed when unused, so the generated ESLint (`argsIgnorePattern: '^_'`) and
  // `deno lint` accept it, while the config's call site stays the same whatever
  // the broker.
  const parameter =
    input.host === 'app-factory' ? `${literal.readsConfig ? 'config' : '_config'}: IConfig` : '';
  return `/**
 * ${doc}
 *
${input.host === 'app-factory' ? ` * @param ${literal.readsConfig ? 'config' : '_config'} - The starter's configuration, which reads the member's \`.env\`\n` : ''} * @returns The options, rendered from setu.workspace.json
 */
export function ${name}(${parameter}): ${type} {
  return ${literal.literal};
}
`;
}

/** The spread that merges the member's own `grpc` options over the generated keys. */
const GRPC_OPTIONS_SPREAD = '...options.grpc';

/** The spread that merges the config's per-target `clients` entries over the generated ones. */
const GRPC_CLIENTS_SPREAD = '...options.grpc?.clients';

/**
 * The start-time refusal of the two keys the `grpc` option's type omits, as
 * generated source.
 *
 * `Omit<GrpcPluginOptions, 'serve' | 'basePath'>` is a type-level guard only:
 * a value typed `GrpcPluginOptions` — one read from a variable, for example —
 * still compiles against the parameter, so the generated function re-checks
 * the two keys with `Object.hasOwn` and throws. A moved root path would
 * desynchronize the module: the generated CSRF exemptions and callers assume
 * the root path, and `setu workspace rpc` owns whether a member serves. The
 * refusal names the key and `setu.config.ts`, in the same register as the
 * module's other start-time refusals.
 */
const GRPC_RESERVED_KEYS_GUARD = [
  '  if (options.grpc !== undefined) {',
  "    for (const key of ['basePath', 'serve'] as const) {",
  '      if (Object.hasOwn(options.grpc, key)) {',
  '        throw new TypeError(',
  "          'transportPlugins: `grpc.' +",
  '            key +',
  "            '` in setu.config.ts is not accepted. The generated CSRF exemptions and ' +",
  "            'callers assume the root path, and `setu workspace rpc` owns serving.',",
  '        );',
  '      }',
  '    }',
  '  }',
].join('\n');

/**
 * The `return` statement for a member's `GrpcPlugin(...)` call, or `undefined`
 * when it neither serves nor calls gRPC (M139b §3.12).
 *
 * The plugin serves at the root — its default — so a serving member passes no
 * `basePath`, and neither does a caller's client, which is what lets native
 * clients (grpcurl, grpc-go) reach the procedures by their natural paths. The
 * targets stay named so the generated module records what this member calls.
 *
 * The statement spreads the member's own `grpc` options over the generated
 * keys, so a config adds `clientInterceptors`, `interceptors` and per-target
 * `clients` entries — the config's entries winning for the same target —
 * without replacing what the manifest decided. The option's type omits `serve`
 * and `basePath`, and the generated function refuses either at start with a
 * `TypeError` naming `setu.config.ts` (`{@linkcode GRPC_RESERVED_KEYS_GUARD}`):
 * the generated CSRF exemptions and callers assume the root path, and
 * `setu workspace rpc` owns whether a member serves.
 *
 * The layout is the one `deno fmt` and Prettier agree on: one line while it
 * fits the projects' column budget, the argument object broken otherwise, and
 * the `clients` entries one per line when even that overflows.
 *
 * @param serving - The member's own gRPC wiring, when it serves
 * @param targets - The gRPC members it calls
 * @returns The `return` statement, or `undefined` when there is no plugin
 */
function grpcPluginCall(serving: boolean, targets: readonly string[]): string | undefined {
  if (!serving && targets.length === 0) return undefined;
  const entries = targets.map((name) => `${objectKey(name)}: {}`);
  const clients =
    entries.length === 0
      ? undefined
      : `clients: { ${[...entries, GRPC_CLIENTS_SPREAD].join(', ')} }`;
  const parts = [
    GRPC_OPTIONS_SPREAD,
    ...(serving ? [] : ['serve: false']),
    ...(clients === undefined ? [] : [clients]),
  ];
  const single = `return [${GRPC_PLUGIN.symbol}({ ${parts.join(', ')} })];`;
  if (`  ${single}`.length <= GENERATED_LINE_WIDTH) return single;
  const lines: string[] = [];
  for (const part of parts) {
    const inline = `      ${part},`;
    if (part === clients && inline.length > GENERATED_LINE_WIDTH) {
      lines.push('      clients: {');
      for (const entry of entries) lines.push(`        ${entry},`);
      lines.push(`        ${GRPC_CLIENTS_SPREAD},`);
      lines.push('      },');
    } else {
      lines.push(inline);
    }
  }
  return `return [\n    ${GRPC_PLUGIN.symbol}({\n${lines.join('\n')}\n    }),\n  ];`;
}

/**
 * The gRPC paths form CSRF must not guard for one member (OD2 A): one
 * `RegExp` per package the member serves, as source to sit inside the returned
 * array.
 *
 * - The member's own proto package, `<member with - replaced by _>.v1` — the
 *   shape `protoToolchainFiles` writes into the stub module (`rpc.ts`). Dots
 *   escaped, and anchored the way Connect's `/Service/Method` path is.
 * - The health service (`grpc.health.v1.Health`), served by the plugin itself.
 * - The reflection service, served by the plugin itself.
 *
 * A package the developer adds later is not exempt, so its calls fail 403; the
 * generated module's JSDoc says so and how to add one.
 *
 * @param member - The member's kebab-case name
 * @returns The literals, one per served package
 */
function csrfExclusionLiterals(member: string): string[] {
  // The proto package's dots are doubled: the module source doubles every
  // regex escape, so the pattern survives JS string-literal parsing.
  const packageName = member.replaceAll('-', '_') + '.v1';
  const escaped = packageName.replaceAll('.', '\\\\.');
  return [
    `new RegExp('^/${escaped}\\\\.[A-Za-z_]\\\\w*/[A-Za-z_]\\\\w*$')`,
    // Anchored at both ends, like the member's own package: one method segment and nothing
    // after it, so `/grpc.health.v1.Health/x/y` cannot reach a catch-all page action.
    // Reflection v1 only: the plugin serves no v1alpha, and an exempt path nothing serves
    // would reach a page action instead (security re-audit F4).
    `new RegExp('^/grpc\\\\.health\\\\.v1\\\\.Health/[A-Za-z_]\\\\w*$')`,
    `new RegExp('^/grpc\\\\.reflection\\\\.v1\\\\.ServerReflection/[A-Za-z_]\\\\w*$')`,
  ];
}

/**
 * A member name as an object key: bare when it is an identifier, quoted when it
 * has a hyphen.
 *
 * @param name - The member name
 * @returns The key's source
 */
function objectKey(name: string): string {
  return /^[A-Za-z_$][\w$]*$/.test(name) ? name : `'${name}'`;
}

/**
 * The plugins function's doc sentence.
 *
 * @param serving - Whether the member serves gRPC
 * @param targets - The gRPC members it calls
 * @returns The sentence's tail
 */
function pluginsDoc(serving: boolean, targets: readonly string[]): string {
  const calls = targets.map((name) => `\`${name}\``).join(', ');
  if (serving && targets.length > 0) {
    return `\`${GRPC_PLUGIN.symbol}\`, serving at the root, with clients for ${calls}`;
  }
  if (serving) return `\`${GRPC_PLUGIN.symbol}\`, serving at the root`;
  if (targets.length > 0) {
    return `\`${GRPC_PLUGIN.symbol}\` for calling ${calls} only — this member serves no gRPC`;
  }
  return 'none for HTTP, which every template already serves';
}

/**
 * Renders a member's `src/transport/index.ts`.
 *
 * @param input - The broker, the member's RPC style, and how its config composes
 * @returns The module's contents
 */
export function renderTransportModule(input: TransportModuleInput): string {
  const shape = transportModuleShape(input);
  const factory = input.host === 'app-factory';
  const serving = input.rpc.plugin !== undefined;
  const targets = input.grpcTargets ?? [];
  const grpc = grpcPluginCall(serving, targets);
  // The doc examples name a target this member really calls, or the plugin-wide
  // option when it calls none, so the generated text never names a stranger.
  const grpcExample =
    targets[0] === undefined
      ? 'clientInterceptors: [log]'
      : `clients: { ${objectKey(targets[0])}: { interceptors: [log] } }`;
  const messaging = shape.messaging ? optionLiteral(input.broker.messagingArgs, input) : undefined;
  const queue = shape.queue ? optionLiteral(input.broker.queueArgs, input) : undefined;
  const usesNodeRedis =
    input.broker.redisClient === 'node-redis' &&
    [messaging, queue].some((option) => option?.literal.includes(`${NODE_REDIS_FACTORY}(`));

  const imports = [
    "import type { RuntimeOptions } from '@setu-ts/runtime';",
    factory
      ? "import type { IConfig, IPlugin } from '@setu-ts/common';"
      : "import type { IPlugin } from '@setu-ts/common';",
    // Typed through the starter on an app-factory host: a full-stack member
    // declares `full-stack-starter`, not the messaging or queue plugin.
    ...(factory
      ? ["import type { FullStackStarterOptions } from '@setu-ts/full-stack-starter';"]
      : []),
    ...(!factory && shape.messaging
      ? ["import type { MessagingPluginOptions } from '@setu-ts/messaging-plugin';"]
      : []),
    ...(!factory && shape.queue
      ? ["import type { QueuePluginOptions } from '@setu-ts/queue-plugin';"]
      : []),
    ...(grpc === undefined
      ? []
      : [
          `import { ${GRPC_PLUGIN.symbol}, type GrpcPluginOptions } from '@setu-ts/${GRPC_PLUGIN.pkg}';`,
        ]),
    ...(usesNodeRedis
      ? [
          `import { ${NODE_REDIS_FACTORY} } from '../${NODE_REDIS_MODULE_PATH.replace(/^src\//, '')}';`,
        ]
      : []),
  ];

  const functions = [
    `/**
${
  serving
    ? ` * Serve gRPC over cleartext HTTP/2 beside HTTP/1.1 on the member's port.
 * For TLS use RuntimePlugin({ http2: { key, cert } }) with discovery secure: true.
 * On Bun HTTP/2 uses the Node adapter; WebSockets then need the optional ws peer.`
    : ` * No runtime options: this member does not serve gRPC. \`setu workspace rpc\`
 * switching it to gRPC makes this return \`{ http2: true }\`.`
}
 *
 * @returns The runtime options for this member's RPC style
 * @since 0.13.0
 */
export function ${TRANSPORT_EXPORTS.runtime}(): RuntimeOptions {
  return ${serving ? '{ http2: true }' : '{}'};
}
`,
    ...(messaging === undefined
      ? []
      : [
          optionFunction(
            TRANSPORT_EXPORTS.messaging,
            `The ${input.broker.name} broker's \`MessagingPlugin\` options.`,
            factory ? 'StarterMessagingOptions' : 'MessagingPluginOptions',
            messaging,
            input,
          ),
        ]),
    ...(queue === undefined
      ? []
      : [
          optionFunction(
            TRANSPORT_EXPORTS.queue,
            input.broker.queueArgs === undefined
              ? input.broker.name === 'memory'
                ? 'The `QueuePlugin` options: in memory.'
                : `The \`QueuePlugin\` options: in memory, since the queue has no ${input.broker.name} arm.`
              : `The ${input.broker.name} broker's \`QueuePlugin\` options.`,
            factory ? 'StarterQueueOptions' : 'QueuePluginOptions',
            queue,
            input,
          ),
        ]),
    ...(grpc === undefined
      ? [
          `/**
 * What this member's config may pass to \`transportPlugins()\`. This member
 * neither serves nor calls gRPC, so a \`grpc\` option here is refused at start.
 *
 * The type is deliberately loose — it imports nothing from
 * \`@setu-ts/grpc-plugin\`, which this member does not depend on — and a
 * config's \`grpc\` entry compiles against it, then throws when the member
 * starts.
 *
 * @since 0.14.1
 */
export interface TransportOptions {
  /**
   * Not accepted by this member: it does not register the gRPC plugin, so a \`grpc\`
   * option passed to \`transportPlugins()\` throws a \`TypeError\` at start
   * naming \`setu.config.ts\`.
   */
  readonly grpc?: Readonly<Record<string, unknown>>;
}

/**
 * The plugins this member's RPC style adds: ${pluginsDoc(serving, targets)}.
 *
 * A \`grpc\` option has nothing to merge into here — the generated module
 * does not register the gRPC plugin — so one passed from \`setu.config.ts\` throws a
 * \`TypeError\` at start instead of being ignored.
 *
 * @param options - What this member's config adds (only \`grpc\`, which throws)
 * @returns The plugins to register
 */
export function ${TRANSPORT_EXPORTS.plugins}(options: TransportOptions = {}): readonly IPlugin[] {
  if (options.grpc !== undefined) {
    throw new TypeError(
      'transportPlugins: this member (${input.member}) does not use gRPC, so it takes no ' +
        '\`grpc\` option. Remove the \`grpc\` option from transportPlugins() in setu.config.ts',
    );
  }
  return [];
}
`,
        ]
      : [
          `/**
 * What this member's config may add to the generated \`GrpcPlugin\` options.
 *
 * \`setu sync\` rewrites this file, so pass them from \`setu.config.ts\` —
 * \`...transportPlugins({ grpc: { ${grpcExample} } })\` —
 * where sync never changes them.
 *
 * @since 0.14.1
 */
export interface TransportOptions {
  /**
   * \`GrpcPlugin\` options merged over the generated ones: \`clientInterceptors\`,
   * \`interceptors\`, per-target \`clients\` entries (for example
   * \`clients: { <target>: { interceptors: [...] } }\`) and the rest. The type
   * omits \`serve\` and \`basePath\`, and passing either throws a \`TypeError\`
   * at start naming \`setu.config.ts\`: \`setu workspace rpc\` owns whether a
   * member serves, and the generated exemptions and callers assume the root
   * path.
   */
  readonly grpc?: Omit<GrpcPluginOptions, 'serve' | 'basePath'>;
}

/**
 * The plugins this member's RPC style adds: ${pluginsDoc(serving, targets)}.
 *
 * Per-client gRPC options have no place here: \`setu sync\` rewrites this file,
 * so pass them from this member's config instead, where sync never changes
 * them, through the \`grpc\` option —
 * \`...transportPlugins({ grpc: { ${grpcExample} } })\` —
 * whose type omits \`serve\` and \`basePath\`, and which refuses either at
 * start with a \`TypeError\` naming \`setu.config.ts\`: \`setu workspace rpc\`
 * owns whether a member serves, and the generated exemptions and callers
 * assume the root path.
 *
 * @param options - What this member's config adds to the generated \`GrpcPlugin\` options
 * @returns The plugins to register
 * @throws {TypeError} When \`options.grpc\` has a \`serve\` or \`basePath\` property
 */
export function ${TRANSPORT_EXPORTS.plugins}(options: TransportOptions = {}): readonly IPlugin[] {
${GRPC_RESERVED_KEYS_GUARD}
  ${grpc}
}
`,
        ]),
    ...(shape.csrf
      ? [
          `/**
 * The paths form CSRF must not guard: the gRPC paths this member serves.
 *
 * Only the packages this member serves are exempt — its own proto package and
 * the plugin's health and reflection services — so every other path is
 * verified. A proto package the developer adds later is not exempt, so its
 * calls fail 403. \`setu sync\` rewrites this file, so add its exclusion in this
 * member's config instead, after the spread there —
 * \`exclude: [...csrfExclusions(), /^\\/acme\\.v1\\.[A-Za-z_]\\w*\\/[A-Za-z_]\\w*$/]\` —
 * one of the same shape, with the package's dots escaped.
 *
 * These match the path's shape, not whether a procedure is registered: a POST to
 * an exempt-shaped path no procedure serves (\`/<package>.v1.<Name>/<method>\`)
 * reaches whatever route matches it without a CSRF token. The session cookie's
 * default \`SameSite=Lax\` keeps another site from sending one; keep it, and keep
 * page routes off that shape.
 *
 * @returns The exclusions
 */
export function ${TRANSPORT_EXPORTS.csrf}(): readonly RegExp[] {
${
  serving
    ? `  return [\n${csrfExclusionLiterals(input.member)
        .map((literal) => `    ${literal},`)
        .join('\n')}\n  ];`
    : '  return [];'
}
}
`,
        ]
      : []),
  ];

  return `/**
 * How this workspace member reaches the workspace broker, and how it is called.
 *
 * Generated by \`setu\`. The CLI owns this file and rewrites it from
 * setu.workspace.json, so edits here are lost. Change the broker with
 * \`setu workspace broker <name>\` and this member's RPC style with
 * \`setu workspace rpc <member> <http|grpc>\`.
 *
 * @module
 */

${imports.join('\n')}
${
  factory
    ? `
/** The starter's \`messaging\` option: \`MessagingPlugin\`'s options, as the starter takes them. */
type StarterMessagingOptions = NonNullable<FullStackStarterOptions['messaging']>;

/** The starter's \`queue\` option. */
type StarterQueueOptions = NonNullable<FullStackStarterOptions['queue']>;
`
    : ''
}
${functions.join('\n')}`;
}
