/**
 * The `microservice` project template.
 *
 * @module
 */
import type {
  RuntimeSwap,
  TemplateDefinition,
  TemplateHost,
  TemplateManifest,
  Wiring,
} from './registry.ts';
import { REST_MIDDLEWARE, REST_PLUGINS } from './rest.ts';
import { FUNCTIONAL_MODULE_MANIFEST } from './module-seam.ts';
import type { TemplateRecipe } from './style.ts';
import { composeHost } from './style.ts';
import { wrapProse } from '../utils/wrap-prose.ts';
import type { TargetRuntime } from '../constants.ts';
import type { ResolvedHost } from './project-files.ts';
import { TELEMETRY_PEERS } from './client-dependencies.ts';

/**
 * What `microservice` adds on top of the REST set.
 *
 * `CqrsPlugin` and `EventsPlugin` are the two additions this tier gained with the
 * generated-artifact seams. They are here rather than in `rest` for two reasons: CQRS
 * and domain events are the patterns a service-to-service tier is missing, and they
 * are the only host a project can have for `setu generate command-handler`,
 * `query-handler` and `event-handler` — all three were gated on plugins that no
 * template installed, so their output could never be wired in a scaffolded project.
 *
 * Both satisfy this tier's rule that a scaffolded plugin must construct with no
 * configuration: each is in-memory, zero-dependency, and needs no credential. Neither
 * needs a socket, so neither is part of {@linkcode WORKERS_SWAP}.
 */
const MICROSERVICE_ADDITIONS: readonly Wiring[] = [
  { pkg: 'messaging-plugin', symbol: 'MessagingPlugin' },
  { pkg: 'queue-plugin', symbol: 'QueuePlugin' },
  { pkg: 'resilience-plugin', symbol: 'ResiliencePlugin' },
  // Probes and the metrics page would fill the traces with spans nobody reads.
  {
    pkg: 'telemetry-plugin',
    symbol: 'TelemetryPlugin',
    args: "{ excludePaths: ['/live', '/ready', '/health', '/metrics'] }",
  },
  { pkg: 'cqrs-plugin', symbol: 'CqrsPlugin' },
  { pkg: 'events-plugin', symbol: 'EventsPlugin' },
  // The only wiring here that takes arguments for a reason other than a seam:
  // `ServiceDiscoveryPlugin`'s options are a union discriminated on `provider` with no
  // default arm, so a bare call does not type-check. `'static'` is the one arm that
  // needs no backend and no credential, and the map is left empty rather than carrying
  // a sample service — a sample would resolve to an instance pointing at a
  // dead port, which is worse than resolving nothing. An unknown name
  // resolves to `[]`, so this is inert until the developer fills it in.
  {
    pkg: 'service-discovery-plugin',
    symbol: 'ServiceDiscoveryPlugin',
    args: "{ provider: 'static', services: {} }",
  },
];

/** Every plugin a microservice project registers. */
const MICROSERVICE_PLUGINS: readonly Wiring[] = [...REST_PLUGINS, ...MICROSERVICE_ADDITIONS];

/** The Durable Object class a Workers project exports to serve RPC replies. */
const REPLY_INBOX_MODULE = `/**
 * The Durable Object serving brokered request-reply.
 *
 * A Cloudflare queue reaches exactly one consumer Worker and never the caller
 * waiting for a reply, so \`broker.request(...)\` needs a second, addressable
 * place to be answered. This class is it: the caller holds a WebSocket to an
 * object named after its own inbox, and the responder posts the reply to it.
 *
 * The behavior lives in \`ReplyInboxObjectCore\`; this class exists because
 * Cloudflare requires the Durable Object class to be exported by YOUR Worker,
 * which no library can do on your behalf.
 *
 * It is a plain class that takes \`(ctx, env)\` rather than \`extends
 * DurableObject\`: workerd accepts that older, still-supported form, and the
 * core needs nothing from the base class. Extend \`DurableObject\` (from
 * \`cloudflare:workers\`) instead if you want \`this.env\`.
 */
import type { IDurableObjectState, IDurableObjectWebSocket } from '@setu-ts/cloudflare-plugin';
import { ReplyInboxObjectCore } from '@setu-ts/cloudflare-plugin';

export class ReplyInboxObject {
  readonly #core: ReplyInboxObjectCore;

  constructor(ctx: IDurableObjectState, _env: Readonly<Record<string, unknown>>) {
    this.#core = new ReplyInboxObjectCore(ctx);
  }

  fetch(request: Request): Promise<Response> {
    return this.#core.fetch(request);
  }

  webSocketClose(ws: IDurableObjectWebSocket, code: number, reason: string): void {
    this.#core.webSocketClose(ws, code, reason);
  }

  webSocketError(ws: IDurableObjectWebSocket): void {
    this.#core.webSocketError(ws);
  }
}
`;

const MESSAGES_QUEUE = 'messages';
const JOBS_QUEUE = 'jobs';
const JOBS_DLQ = 'jobs-dlq';

/**
 * What `microservice` becomes on Cloudflare Workers.
 *
 * The template used to refuse this target outright, because `MessagingPlugin`
 * and `QueuePlugin` reach brokers over raw sockets. The refusal was correct
 * about those two plugins and wrong about the capabilities: Cloudflare serves
 * both itself, through Queues and a Durable Object, so the tier keeps
 * `CAPABILITIES.MESSAGING` and `CAPABILITIES.QUEUE` — just from a different
 * provider. Everything else in the set is in-memory or `fetch`-based and was
 * never the blocker.
 *
 * `max_batch_timeout = 0` on the messages consumer is load-bearing rather than
 * a tuning choice: the platform default is 5 seconds, which alone exhausts the
 * default reply budget, so every `request()` against a default queue would time
 * out.
 *
 * Shared by BOTH styles: the swap removes the messaging and queue wirings by
 * package name, and the class-based variant installs the same two packages, so
 * the same swap applies to it.
 */
const WORKERS_SWAP = {
  removePackages: ['messaging-plugin', 'queue-plugin', 'openapi-plugin'],
  addPlugins: [
    {
      pkg: 'openapi-plugin',
      symbol: 'OpenApiPlugin',
      args: "{ swagger: { assets: 'cdn' }, errorSchema: 'rfc9457' }",
    },
    {
      pkg: 'cloudflare-plugin',
      symbol: 'CloudflarePlugin',
      // CloudflarePlugin uses the waitUntil supplied to RuntimePlugin.
      workersArgs:
        '{\n' +
        '        env,\n' +
        "        messaging: { binding: 'MESSAGES', rpc: { binding: 'REPLY_INBOX' } },\n" +
        "        queue: { binding: 'JOBS', maxRetries: 3, deadLetterQueue: 'JOBS_DLQ' },\n" +
        '      }',
    },
  ],
  workerExports: [
    {
      name: 'queue',
      payloadType: 'IQueueMessageBatch',
      payloadPkg: 'cloudflare-plugin',
      // Both queues this project consumes, routed by NAME. One handler for both
      // would hand the messaging broker its job batches — which it cannot read,
      // so it would retry them until the queue dead-lettered them — and leaving
      // the job queue unconsumed would discard every `queue.add()` silently.
      routes: [
        {
          queueName: MESSAGES_QUEUE,
          pkg: 'cloudflare-plugin',
          symbol: 'createMessagingHandler',
        },
        {
          queueName: JOBS_QUEUE,
          deadLetterQueueName: JOBS_DLQ,
          pkg: 'cloudflare-plugin',
          symbol: 'createQueueHandler',
        },
      ],
    },
  ],
  files: [{ path: 'src/reply-inbox-object.ts', contents: REPLY_INBOX_MODULE }],
  entryReExports: ["export { ReplyInboxObject } from './reply-inbox-object.ts';"],
  wranglerToml: (queueName) => `
[[queues.producers]]
binding = "MESSAGES"
queue = "${queueName(MESSAGES_QUEUE)}"

[[queues.producers]]
binding = "JOBS"
queue = "${queueName(JOBS_QUEUE)}"

[[queues.producers]]
binding = "JOBS_DLQ"
queue = "${queueName(JOBS_DLQ)}"

# \`max_batch_timeout = 0\` is REQUIRED for request/reply: the platform default of
# 5s alone exhausts the default reply budget, so every request() would time out.
# A batch of 10 lets the broker answer ten requests concurrently. With one
# message per batch, each request waits for the one before it.
[[queues.consumers]]
queue = "${queueName(MESSAGES_QUEUE)}"
max_batch_size = 10
max_batch_timeout = 0

# Background jobs, consumed by the same \`queue\` export and told apart by this
# name. Without this stanza nothing consumes the queue \`IQueue.add()\` writes to,
# so every enqueued job is discarded once the platform's retention elapses.
[[queues.consumers]]
queue = "${queueName(JOBS_QUEUE)}"
max_retries = 3
dead_letter_queue = "${queueName(JOBS_DLQ)}"

[[durable_objects.bindings]]
name = "REPLY_INBOX"
class_name = "ReplyInboxObject"

[[migrations]]
tag = "v1"
new_sqlite_classes = ["ReplyInboxObject"]
`,
} as const satisfies RuntimeSwap;

const WORKER_CALL_GUIDANCE = `
## Calling another Worker

${wrapProse(
  'For HTTP calls between Workers in the same account, use a service binding. Declare it in ' +
    "`[[services]]` in `wrangler.toml` and call it through `bindings.service('NAME').fetch(...)`. " +
    'The static discovery map is for services outside Cloudflare.',
)}

${wrapProse(
  "To message another Worker, point this Worker's `MESSAGES` producer at the other Worker's " +
    '`<other>-messages` queue. For request/reply, the Workers that call one another share ONE ' +
    'inbox: one Worker owns the `ReplyInboxObject` class and its `[[migrations]]` entry, and every ' +
    'other Worker binds `REPLY_INBOX` with `script_name = "<owner>"` naming that Worker and declares ' +
    'no migration of its own. Deploy the bound Worker first.',
)}

`;

/** Development-transport guidance shared by both microservice styles. */
const MICROSERVICE_MANIFEST = {
  ...FUNCTIONAL_MODULE_MANIFEST,
  npmDependencies: { ...FUNCTIONAL_MODULE_MANIFEST.npmDependencies, ...TELEMETRY_PEERS },
  readmeSection: (cli: string, runtime: TargetRuntime, member?: boolean, host?: ResolvedHost) => {
    // A workspace member's messaging and queue options come from its CLI-owned
    // transport module (the workspace broker), and its discovery map is generated,
    // so neither the call text nor an empty map says anything about it.
    if (member === true)
      return `## Development transports\n\n${[
        `- Messaging and queue options come from \`src/transport/index.ts\`, which the CLI writes from the workspace broker in setu.workspace.json. With the \`memory\` broker both are in-memory: one process, lost on restart. \`nats\`, \`kafka\`, \`pubsub\` and \`service-bus\` have no queue arm, so with them the queue stays in memory. Change the broker for every member with \`${cli} workspace broker <name>\`.`,
        '- Telemetry has no exporter: spans are dropped. Set the `TelemetryPlugin` `exporter` option.',
      ]
        .map((line) => wrapProse(line, '  '))
        .join('\n')}\n`;
    const memory = (pkg: string, option: string): boolean =>
      runtime !== 'cloudflare-workers' &&
      !host?.plugins.find((plugin) => plugin.pkg === pkg)?.args?.includes(option);
    return `## Development transports\n\n${[
      ...(memory('messaging-plugin', 'broker:')
        ? [
            `- Messaging is in-memory: one process, lost on restart. Change it with \`${cli} add messaging --broker <name>\`.`,
          ]
        : []),
      ...(memory('queue-plugin', 'adapter:')
        ? [
            `- Queue is in-memory: one process, lost on restart. Change it with \`${cli} add queue --queue <name>\`.`,
          ]
        : []),
      '- Telemetry has no exporter: spans are dropped. Set the `TelemetryPlugin` `exporter` option.',
      ...(runtime === 'cloudflare-workers'
        ? []
        : ['- Discovery is static and empty. Populate the discovery `services` map.']),
    ]
      .map((line) => wrapProse(line, '  '))
      .join('\n')}\n${runtime === 'cloudflare-workers' ? WORKER_CALL_GUIDANCE : ''}`;
  },
} satisfies TemplateManifest;

/** Keeps the class-based manifest and adds the shared peers and transport README section. */
function withReadmeSection(host: TemplateHost): TemplateHost {
  return {
    ...host,
    manifest: {
      ...host.manifest,
      npmDependencies: {
        ...host.manifest?.npmDependencies,
        ...MICROSERVICE_MANIFEST.npmDependencies,
      },
      readmeSection: MICROSERVICE_MANIFEST.readmeSection,
    },
  };
}

/**
 * The microservice composition as data: the plugin set, middleware, manifest
 * and the shared Workers swap.
 *
 * Both style hosts are built from this one recipe by {@linkcode composeHost}.
 * The microservice tier has no showcase in either style — it emits only the
 * seam barrels — so the recipe declares none.
 */
export const MICROSERVICE_RECIPE: TemplateRecipe = {
  plugins: MICROSERVICE_PLUGINS,
  middleware: REST_MIDDLEWARE,
  manifest: MICROSERVICE_MANIFEST,
  runtimeSwaps: { 'cloudflare-workers': WORKERS_SWAP },
};

/**
 * `microservice` — `rest` plus the pieces a service needs to talk to others:
 * messaging, background queues, resilience policies, tracing, service discovery, and
 * the in-memory CQRS and domain-event buses.
 *
 * Composed from {@linkcode REST_PLUGINS} rather than repeating it, so the two
 * templates cannot drift.
 *
 * Supported on all four runtime targets. On Cloudflare Workers the messaging and
 * queue plugins — which reach brokers over raw sockets — are swapped for
 * `CloudflarePlugin`, which serves both capabilities from Cloudflare Queues and
 * a Durable Object. See {@linkcode WORKERS_SWAP}.
 *
 * Service discovery is deliberately NOT part of that swap. The wiring below
 * selects the `'static'` arm, which contacts no backend at all; only
 * `DnsProvider` reads `IRuntimeServices.dns`, and nothing here selects it, so
 * the plugin runs unchanged on Workers.
 */
export const MICROSERVICE_TEMPLATE: TemplateDefinition = {
  name: 'microservice',
  description:
    'REST plus messaging, queues, resilience, telemetry, service discovery, CQRS, and events',
  ...composeHost(MICROSERVICE_RECIPE, 'functional'),
  classBased: withReadmeSection(composeHost(MICROSERVICE_RECIPE, 'class-based')),
};
