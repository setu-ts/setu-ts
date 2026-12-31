/**
 * The bus a workspace's members publish to and consume from.
 *
 * Every member already reaches its siblings over HTTP through the generated
 * discovery map, and a member may also co-serve gRPC (`rpc.ts`). That is how a
 * service is CALLED. A broker is something else: the microservice template
 * registers `MessagingPlugin()`, whose default broker is IN-MEMORY and therefore
 * process-local, so two generated members publishing and subscribing on the
 * same topic exchange nothing while both report success. Choosing the broker at
 * workspace creation is what closes that.
 *
 * The broker belongs to the WORKSPACE rather than to a member, because members
 * can only meet on a bus they share. A per-member broker would make a workspace
 * whose services silently cannot reach each other trivially expressible. The
 * RPC style carries no such risk — an HTTP member and a gRPC member still reach
 * each other over HTTP — so it is chosen per member (M138).
 *
 * @module
 */

import { createHash } from 'node:crypto';
import type { GeneratedFile } from '../utils/file-writer.ts';
import type { WorkspaceRuntimeProfile } from './runtime-profile.ts';
import { nodeRedisClientCall } from '../templates/node-redis.ts';

/**
 * The brokers `setu new --workspace --broker` accepts.
 *
 * `pubsub` and `service-bus` were originally left out because each needs a value
 * no scaffold can invent — a GCP project id, an Azure connection string — and a
 * generated empty string is a dead option that fails at the first call rather
 * than at scaffold time. What closes that is not inventing the value:
 * {@linkcode BrokerSpec.connection} reads it from the ENVIRONMENT and falls
 * back to the vendor's own local-emulator setting, so a scaffolded workspace runs
 * against an emulator with no configuration and against the real service with one
 * variable set.
 */
export const BROKERS = [
  'memory',
  'redis',
  'rabbitmq',
  'nats',
  'kafka',
  'pubsub',
  'service-bus',
] as const;

/** A broker accepted by `--broker`. */
export type BrokerName = (typeof BROKERS)[number];

/** Redis client selected by a scaffold; ioredis remains the default. @since 0.11.0 */
export type RedisClient = 'ioredis' | 'node-redis';

/** The broker a workspace uses when `--broker` is not given: the plugin's own in-process default. */
export const DEFAULT_BROKER: BrokerName = 'memory';

/**
 * One variable an SDK reads itself to reach an emulator.
 *
 * Emulator-class variables are LOCAL BY DEFINITION: the generated Compose
 * stack serves them through {@linkcode ComposeBacking.composeOnlyEnv}, the
 * local dotenv pair serves a developer on the host, and the Kubernetes
 * `<member>-transport` ConfigMap and the deploy Secret never carry one — a
 * cluster has no emulator host, so the value would point the SDK at a service
 * that does not exist. An entry may also name the plugin OPTION its value is
 * passed under: those carry no default in source (a conditional spread keeps
 * an unset read out of the optional property), while an entry without one is
 * an ambient setting the SDK reads from the process environment directly.
 */
export interface TransportEmulatorVariable {
  /** The environment variable the SDK reads. */
  readonly variable: string;
  /** The value the local development topology needs, written to the dotenv pair. */
  readonly localDefault: string;
  /** The generated dotenv row's description: what the variable does and what removing it does. */
  readonly description: string;
  /**
   * The plugin option property the value is passed under, when the entry is an
   * option the generated wiring renders rather than a setting the SDK reads
   * itself. Omitted → the SDK reads the variable from the environment.
   */
  readonly option?: string;
}

/**
 * How a transport's connection value reaches the running member.
 *
 * ONE mechanism for every transport that has such a value, and that matters more
 * than it looks. The broker arms used to interpolate a literal
 * (`url: 'redis://127.0.0.1:6379'`), which is unreachable from inside a container:
 * two Compose services do not share a loopback interface, so a member started by
 * the generated stack would dial its own container and fail at `app.start()`. An
 * environment read with the local value as its FALLBACK serves both — `deno task
 * dev` on the host gets `127.0.0.1`, and the Compose stack overrides the variable
 * with the broker's service name.
 */
export interface TransportConnection {
  /** The environment variable the generated wiring reads. */
  readonly variable: string;
  /**
   * The value baked in as the fallback: what the broker's official container
   * listens on locally, for the same reason the discovery map says `127.0.0.1` —
   * the CLI knows the local development topology and nothing else.
   */
  readonly localDefault: string;
  /**
   * The SDK's emulator settings, one entry per variable the SDK needs, each with
   * its own description for the generated dotenv rows. Omitted for transports
   * without one. A LIST rather than a single entry so one connection can carry
   * the Pub/Sub host and the Service Bus administration string through one
   * mechanism.
   */
  readonly emulator?: readonly TransportEmulatorVariable[];
  /**
   * Whether `--broker-url` may replace {@linkcode localDefault}.
   *
   * False for the two arms whose connection value is not an endpoint: a GCP
   * **project id** is a name, and an Azure **connection string** carries a
   * shared-access key. `--broker-url` is refused for those with a message
   * naming the variable, rather than silently storing a URL nothing addresses.
   */
  readonly urlOverridable: boolean;
  /** An operational fact the generated README has to carry. Omitted → none. */
  readonly note?: string;
}

/** A transport's backing service in the generated Compose stack. */
export interface ComposeBacking {
  /**
   * Service definitions, rendered as YAML at two-space indentation so they nest
   * directly under Compose's `services:` key.
   */
  readonly services: string;
  /**
   * Service names each member must wait for.
   *
   * A member that starts before its broker accepts connections fails at
   * `app.start()`, because the plugin connects during registration and does not
   * retry — so this is ordering the stack needs, not a nicety.
   */
  readonly dependsOn: readonly string[];
  /**
   * The `depends_on` condition to wait for.
   *
   * `service_healthy` wherever the image can actually be probed; Compose REFUSES
   * to start a stack whose dependency has that condition and no healthcheck, so
   * this cannot be a blanket default. The images that ship no shell to probe with
   * (the NATS binary image is one) get `service_started`, and the member services
   * carry `restart` for exactly that gap: losing the race means the member exits,
   * and Compose brings it back until the broker answers.
   */
  readonly condition: 'service_healthy' | 'service_started';
  /**
   * Environment every member service carries inside the stack, over and above the
   * transport's own connection variable.
   *
   * NON-EMULATOR values only: this map also feeds the Kubernetes
   * `<member>-transport` ConfigMap, where a value pointing at an emulator host
   * would steer a deployed member at a service that does not exist.
   */
  readonly memberEnv: Readonly<Record<string, string>>;
  /**
   * Environment a member service carries inside the STACK ONLY, beside
   * {@linkcode memberEnv}.
   *
   * Home for every emulator value the arm sets: the cluster has no emulator
   * host, so none of them may reach a ConfigMap or a deploy Secret, while the
   * Compose stack still serves each local member the value its SDK needs.
   */
  readonly composeOnlyEnv?: Readonly<Record<string, string>>;
  /** Extra files the backing service needs, relative to the workspace root. */
  readonly files?: readonly GeneratedFile[];
}

/**
 * Renders a transport arm's plugin argument literal as source.
 *
 * One signature for every arm so all renderers share a contract: `admin` is
 * the option-carrying emulator entry's conditional spread, rendered by the
 * caller and taken only by the arm that has such an entry (Service Bus passes
 * it as `adminConnectionString`); the remaining arms ignore the argument.
 *
 * @param connection - Source for the connection value
 * @param admin - The conditional spread, when the arm has an option-carrying emulator entry
 * @param projectName - Name used to scope the scheduler lock and idempotency keys. @since 0.15.0
 * @returns The argument list, without the enclosing parentheses
 */
export type ArmArgsBuilder = (connection: string, admin?: string, projectName?: string) => string;

/**
 * What a broker contributes to every member of the workspace.
 */
export interface BrokerSpec {
  /** Explicit node-redis selection, omitted for the default ioredis arm. */
  readonly redisClient?: 'node-redis';
  /** The `--broker` value that selects it. */
  readonly name: BrokerName;
  /** One line for `--help` and the workspace README. */
  readonly description: string;
  /**
   * The one-line label the standalone `--broker`/`--queue` questions offer,
   * where no member of a workspace shares the backend.
   *
   * Data beside {@linkcode description}, not derived from it: the workspace
   * description carries the sharing language in two shapes — at the very end
   * ("… shared by every member") and before a trailing clause ("… shared by
   * every member (emulator by default)") — and a derivation that knows only
   * one shape silently leaks the other into a standalone question.
   *
   * Omitted → {@linkcode description} as it is: the one arm whose label never
   * claims sharing.
   */
  readonly standaloneDescription?: string;
  /**
   * The `MessagingPlugin` argument literal this transport needs, rendered as
   * source. Omitted → the template's own wiring is left exactly as it is.
   *
   * Receives the connection value as an EXPRESSION rather than as a string, so
   * each arm places the environment read inside its own option shape — `url`,
   * `brokers` (a list), `projectId`, `connectionString`. Arms with an
   * option-carrying emulator entry also place its conditional spread.
   *
   * @param connection - Source for the connection value
   * @param admin - The conditional spread for the option-carrying emulator entry, when the arm has one
   * @param projectName - Name used to scope the scheduler lock and idempotency keys. @since 0.15.0
   * @returns The argument list, without the enclosing parentheses
   */
  readonly messagingArgs?: ArmArgsBuilder;
  /**
   * The `QueuePlugin` argument literal this transport needs, rendered as source.
   * Omitted → the template's bare `QueuePlugin()` is left alone.
   *
   * Present only for the transports the QUEUE supports, which is a smaller set
   * than the brokers: `QueueAdapterType` is
   * `'memory' | 'redis' | 'rabbitmq' | 'sqs'`, so NATS, Kafka, Pub/Sub and
   * Service Bus have no queue arm and keep the in-memory default.
   *
   * X2-3: `--transport rabbitmq` correctly rewrote `MessagingPlugin` and then
   * left `QueuePlugin()` on memory — so in the one template built for
   * distributed work, background jobs were process-local: lost on restart,
   * invisible to a second replica, and unaffected by the broker the workspace
   * was explicitly pointed at. Everything needed was already known to the CLI.
   *
   * @param connection - Source for the connection value
   * @param projectName - Name used to scope the scheduler lock and idempotency keys. @since 0.15.0
   * @returns The argument list, without the enclosing parentheses
   */
  readonly queueArgs?: ArmArgsBuilder;
  /** Redis cache options for a later setu add cache in a workspace member. */
  readonly cacheArgs?: ArmArgsBuilder;
  /** Redis idempotency-store options for a later setu add idempotency. */
  readonly idempotencyArgs?: ArmArgsBuilder;
  /** Redis distributed-lock options merged with any generated artifact options. */
  readonly schedulerArgs?: ArmArgsBuilder;
  /** Redis backplane options for a later setu add realtime-backplane. */
  readonly backplaneArgs?: ArmArgsBuilder;
  /**
   * Client packages the project needs once {@linkcode messagingArgs} selects this
   * broker. Each is an OPTIONAL peer of `messaging-plugin`, which no package
   * manager installs for the consumer, so the arm declares it in the project
   * itself (`client-dependencies.ts`).
   */
  readonly messagingClients?: readonly string[];
  /** Client packages the project needs once {@linkcode queueArgs} selects this queue. */
  readonly queueClients?: readonly string[];
  /**
   * Where the connection value comes from. Omitted → the transport has none
   * (`memory`).
   */
  readonly connection?: TransportConnection;
  /**
   * What this transport's backing service looks like in the generated Compose
   * stack.
   *
   * Declared HERE rather than in the Compose renderer, so the transport is one
   * source of truth: the arm that rewrites `MessagingPlugin`'s arguments is the
   * same arm that says what has to be running for those arguments to mean
   * anything. A renderer-side switch would let a transport be added with a broker
   * nothing starts — which is the state every broker transport was in before this,
   * where the README named an endpoint and nothing served it.
   *
   * Omitted → the transport needs no backing service.
   */
  readonly compose?: ComposeBacking;
}

/**
 * Microsoft's documented connection string for the Service Bus emulator.
 *
 * A public constant rather than a secret — `UseDevelopmentEmulator=true` is what
 * makes the SDK talk to a local container, and the key is the same fixed string
 * in every emulator's documentation. It is still read through the environment
 * variable first, so a real deployment never carries it.
 */
const EMULATOR_SERVICE_BUS_CONNECTION =
  'Endpoint=sb://127.0.0.1;SharedAccessKeyName=RootManageSharedAccessKey;' +
  'SharedAccessKey=SAS_KEY_VALUE;UseDevelopmentEmulator=true;';

/**
 * Microsoft's documented administration connection for the Service Bus emulator.
 *
 * The emulator serves its management API on a SECOND port (5300) beside the
 * data endpoint, and this string is how the broker creates its reply
 * subscriptions at run time — the emulator declares no entities of its own.
 * Like the data connection it is a public constant, still read through the
 * environment variable first so a real deployment never carries it.
 */
const EMULATOR_SERVICE_BUS_ADMIN_CONNECTION =
  'Endpoint=sb://127.0.0.1:5300;SharedAccessKeyName=RootManageSharedAccessKey;' +
  'SharedAccessKey=SAS_KEY_VALUE;UseDevelopmentEmulator=true;';

/**
 * The subscription name a member's broker consumes under when a subscription names no
 * `queue`. `Config.json` needs a subscription of exactly the queue's name, or `subscribe`
 * fails on a shared group: the broker creates only fan-out and reply subscriptions
 * through the administration endpoint.
 */
const DEFAULT_BROKER_SUBSCRIPTION = 'messaging-consumers';

/** The SA password the Service Bus emulator's SQL sidecar starts with. */
const MSSQL_SA_PASSWORD_VARIABLE = 'MSSQL_SA_PASSWORD';

/**
 * The subjects the NATS broker's `MESSAGING` stream owns.
 *
 * Declared once and rendered into every NATS wiring, because the broker has no
 * default: absent `streamSubjects` it creates nothing and fails at startup with
 * `JetStreamStreamError`. The fixed `app` scope is intentional — workspace
 * members share one stream, and only one stream per account may own
 * `rr.inbox.>`. These are the RPC-capable subjects the messaging plugin's own
 * README documents (`rr.req.<topic>` / `rr.inbox.<uuid>`).
 */
const NATS_STREAM_SUBJECTS = ['app.>', 'rr.req.app.>', 'rr.inbox.>'] as const;

/** Pub/Sub's SDK reads this setting directly from the process environment. */
const PUBSUB_EMULATOR: TransportEmulatorVariable = {
  variable: 'PUBSUB_EMULATOR_HOST',
  localDefault: '127.0.0.1:8085',
  description:
    'PUBSUB_EMULATOR_HOST points the SDK at the emulator and skips authentication. ' +
    'Remove it to reach real Google Cloud.',
};

/** The Service Bus administration connection, passed as the broker's option. */
const SERVICE_BUS_ADMIN: TransportEmulatorVariable = {
  variable: 'SERVICE_BUS_ADMIN_CONNECTION_STRING',
  localDefault: EMULATOR_SERVICE_BUS_ADMIN_CONNECTION,
  description:
    'SERVICE_BUS_ADMIN_CONNECTION_STRING points the broker at the emulator administration ' +
    'endpoint on 5300, where it creates its reply inboxes. Remove it for a real namespace: ' +
    'the plugin then falls back to SERVICE_BUS_CONNECTION_STRING.',
  option: 'adminConnectionString',
};

const quote = (value: string): string =>
  `'${value.replaceAll('\\', '\\\\').replaceAll("'", "\\'").replaceAll('\n', '\\n').replaceAll('\r', '\\r')}'`;

function schedulerPrefix(projectName: string | undefined): string {
  if (projectName === undefined) throw new TypeError('The scheduler arm needs a project name');
  return quote(`${projectName}:`);
}

/** The longest `namespace` the Redis idempotency store accepts. */
const MAX_IDEMPOTENCY_NAMESPACE = 64;

/**
 * The Redis idempotency store's `namespace`: the project's own name, so two
 * applications on one Redis keep their keys apart. The store accepts lower-case
 * letters, digits, `.`, `_` and `-`, starting with a letter or digit, up to 64
 * characters. A name changed to fit also carries a hash of the original, so two
 * projects never get the same one.
 */
function idempotencyNamespace(projectName: string | undefined): string {
  if (projectName === undefined) throw new TypeError('The idempotency arm needs a project name');
  const plain = projectName.replaceAll(':', '.');
  if (/^[a-z0-9][a-z0-9._-]*$/.test(plain) && plain.length <= MAX_IDEMPOTENCY_NAMESPACE) {
    return quote(plain);
  }
  const hash = createHash('sha256').update(projectName).digest('hex').slice(0, 8);
  const readable = plain
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[._-]+/, '')
    .slice(0, MAX_IDEMPOTENCY_NAMESPACE - hash.length - 1)
    .replace(/[._-]+$/, '');
  return quote(readable === '' ? hash : `${readable}-${hash}`);
}

/**
 * The realtime topic of a project: `app.<name>.realtime`, so two applications on
 * one broker do not receive each other's frames. It starts with `app.` because
 * the generated NATS stream takes only those subjects.
 *
 * @param projectName - The project's name, or the workspace's for its members
 * @returns The topic
 * @since 0.15.0
 */
export function realtimeTopic(projectName: string | undefined): string {
  if (projectName === undefined) throw new TypeError('The backplane arm needs a project name');
  const name = projectName
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return name === '' ? 'app.realtime' : `app.${name}.realtime`;
}

const BROKER_SPECS: Readonly<Record<BrokerName, BrokerSpec>> = {
  ['memory']: {
    name: 'memory',
    description: 'In-process broker — messages never leave one service (single-service testing)',
  },
  ['redis']: {
    name: 'redis',
    messagingClients: ['ioredis'],
    queueClients: ['ioredis'],
    description: 'Redis Streams broker shared by every member',
    standaloneDescription: 'Redis Streams broker',
    messagingArgs: (connection) => `{ broker: 'redis-streams', url: ${connection} }`,
    queueArgs: (connection) => `{ adapter: 'redis', url: ${connection} }`,
    cacheArgs: (connection) => `{ store: 'redis', options: { url: ${connection} } }`,
    idempotencyArgs: (connection, _admin, projectName) =>
      `{ store: { type: 'redis', namespace: ${idempotencyNamespace(projectName)}, url: ${connection} } }`,
    schedulerArgs: (connection, _admin, projectName) =>
      `{ distributedLock: { enabled: true, storage: 'redis', keyPrefix: ${schedulerPrefix(projectName)}, url: ${connection} } }`,
    backplaneArgs: (connection, _admin, projectName) =>
      `{ transport: 'redis', url: ${connection}, topic: ${quote(realtimeTopic(projectName))} }`,
    connection: {
      variable: 'REDIS_URL',
      localDefault: 'redis://127.0.0.1:6379',
      urlOverridable: true,
    },
    compose: {
      services: `  redis:
    image: redis:7
    ports:
      - '127.0.0.1:\${REDIS_PORT:-6379}:6379'
    healthcheck:
      # Plugins that use Redis connect during registration, so a service started
      # before Redis is healthy fails at app.start() rather than retrying.
      test: ['CMD', 'redis-cli', 'ping']
      interval: 5s
      timeout: 3s
      retries: 5
`,
      dependsOn: ['redis'],
      condition: 'service_healthy',
      memberEnv: { REDIS_URL: 'redis://redis:6379' },
    },
  },
  ['rabbitmq']: {
    name: 'rabbitmq',
    messagingClients: ['amqplib'],
    queueClients: ['amqplib'],
    description: 'RabbitMQ broker shared by every member',
    standaloneDescription: 'RabbitMQ broker',
    messagingArgs: (connection) => `{ broker: 'rabbitmq', url: ${connection} }`,
    queueArgs: (connection) => `{ adapter: 'rabbitmq', url: ${connection} }`,
    connection: {
      variable: 'RABBITMQ_URL',
      localDefault: 'amqp://127.0.0.1:5672',
      urlOverridable: true,
    },
    compose: {
      services: `  rabbitmq:
    image: rabbitmq:4-management
    ports:
      - '127.0.0.1:\${RABBITMQ_PORT:-5672}:5672'
      - '127.0.0.1:\${RABBITMQ_UI_PORT:-15672}:15672'
    healthcheck:
      test: ['CMD', 'rabbitmq-diagnostics', '-q', 'ping']
      interval: 10s
      timeout: 5s
      retries: 10
`,
      dependsOn: ['rabbitmq'],
      condition: 'service_healthy',
      memberEnv: { RABBITMQ_URL: 'amqp://rabbitmq:5672' },
    },
  },
  ['nats']: {
    name: 'nats',
    messagingClients: ['@nats-io/transport-node', '@nats-io/jetstream'],
    description: 'NATS broker shared by every member',
    standaloneDescription: 'NATS broker',
    // The stream subject set is mandatory on this arm: `NatsMessagingOptions`
    // has no default, and the broker creates the stream ONLY from the subjects
    // it is given — a NATS server with `-js` alone does not create anything.
    // `app` is a fixed scope because every workspace member shares the one
    // `MESSAGING` stream (cross-member pub/sub needs it): the first member to
    // start creates it and later members use it as is, so a per-member prefix
    // would leave every other member's subjects uncaptured. The RPC subjects are
    // the ones the README documents; `>` alone is refused by NATS, and `*.>`
    // overlaps `$JS.API.>`.
    messagingArgs: (connection) =>
      `{\n        broker: 'nats',\n        url: ${connection},\n        streamSubjects: [${NATS_STREAM_SUBJECTS.map((subject) => `'${subject}'`).join(', ')}],\n      }`,
    connection: {
      variable: 'NATS_URL',
      localDefault: 'nats://127.0.0.1:4222',
      urlOverridable: true,
      note:
        'Every topic published through NATS must start with `app.`. The broker creates its ' +
        '`MESSAGING` stream with the subjects `app.>`, `rr.req.app.>` and `rr.inbox.>` on first ' +
        'start, and uses a pre-existing stream exactly as it is. A `RealtimeBackplanePlugin` on ' +
        "the `'messaging'` transport must set a `topic` under `app.`, such as `topic: 'app.orders.realtime'` — its default " +
        '`setu-ts.realtime` falls outside that subject set.',
    },
    compose: {
      services: `  nats:
    image: nats:2
    # JetStream is not optional for this broker: the generated MessagingPlugin
    # passes the stream subjects below, and the plugin creates the MESSAGING
    # stream from them on first start. A server started without -js refuses that
    # creation outright.
    command: ['-js']
    ports:
      - '127.0.0.1:\${NATS_PORT:-4222}:4222'
`,
      dependsOn: ['nats'],
      // The official NATS image ships the binary and no shell, so there is
      // nothing to run a healthcheck with.
      condition: 'service_started',
      memberEnv: { NATS_URL: 'nats://nats:4222' },
    },
  },
  ['kafka']: {
    name: 'kafka',
    messagingClients: ['kafkajs'],
    // `brokers` is a LIST on this arm, not a `url` — the one broker whose option
    // shape differs, which is why each spec renders its own literal instead of a
    // shared `{ broker, url }` template.
    description: 'Kafka broker shared by every member',
    standaloneDescription: 'Kafka broker',
    // The connection goes in as rendered, inside the bracket. `deno fmt` keeps a
    // logical-or continuation at the element's own column inside an array (a
    // nullish one it indents two more), and `envRead`'s continuation already
    // sits at ten, the element's column — so a shifted form fails the project's
    // own `deno fmt --check` (M63's bar; measured on deno fmt, M140b).
    messagingArgs: (connection) =>
      `{\n        broker: 'kafka',\n        brokers: [\n          ${connection},\n        ],\n      }`,
    connection: {
      variable: 'KAFKA_BROKERS',
      localDefault: '127.0.0.1:9092',
      urlOverridable: true,
    },
    compose: {
      services: `  kafka:
    image: apache/kafka:3.9.0
    ports:
      - '127.0.0.1:\${KAFKA_PORT:-9092}:9092'
    environment:
      # KRaft single-node: no ZooKeeper service to run beside it. Two listeners
      # because the advertised address differs by caller — members reach it as
      # \`kafka\` on the Compose network, a developer on the host as 127.0.0.1.
      KAFKA_NODE_ID: 1
      KAFKA_PROCESS_ROLES: broker,controller
      KAFKA_LISTENERS: PLAINTEXT://:9094,CONTROLLER://:9093,HOST://:9092
      KAFKA_ADVERTISED_LISTENERS: PLAINTEXT://kafka:9094,HOST://127.0.0.1:9092
      KAFKA_LISTENER_SECURITY_PROTOCOL_MAP: CONTROLLER:PLAINTEXT,PLAINTEXT:PLAINTEXT,HOST:PLAINTEXT
      KAFKA_CONTROLLER_QUORUM_VOTERS: 1@kafka:9093
      KAFKA_CONTROLLER_LISTENER_NAMES: CONTROLLER
      KAFKA_INTER_BROKER_LISTENER_NAME: PLAINTEXT
      KAFKA_OFFSETS_TOPIC_REPLICATION_FACTOR: 1
      KAFKA_TRANSACTION_STATE_LOG_REPLICATION_FACTOR: 1
      KAFKA_TRANSACTION_STATE_LOG_MIN_ISR: 1
    healthcheck:
      # The broker answers this only once the controller has elected a leader, so
      # it is a readiness signal rather than a liveness one.
      test: ['CMD', '/opt/kafka/bin/kafka-topics.sh', '--bootstrap-server', 'kafka:9094', '--list']
      interval: 10s
      timeout: 10s
      retries: 12
`,
      dependsOn: ['kafka'],
      condition: 'service_healthy',
      memberEnv: { KAFKA_BROKERS: 'kafka:9094' },
    },
  },
  ['pubsub']: {
    name: 'pubsub',
    messagingClients: ['@google-cloud/pubsub'],
    description: 'GCP Pub/Sub shared by every member (emulator by default)',
    standaloneDescription: 'GCP Pub/Sub (emulator by default)',
    // The project id, not an endpoint: the SDK takes the EMULATOR host from
    // `PUBSUB_EMULATOR_HOST` itself and skips authentication entirely when it is
    // set, so there is nothing for the plugin options to address. Verified
    // against `PubSubOptions`, which carries `projectId`/`credentials`/`client`
    // and no endpoint of any kind.
    messagingArgs: (connection) =>
      `{\n        broker: 'pubsub',\n        projectId: ${connection},\n      }`,
    connection: {
      variable: 'PUBSUB_PROJECT_ID',
      localDefault: 'setu-local',
      emulator: [PUBSUB_EMULATOR],
      urlOverridable: false,
      note:
        'The local dotenv points the SDK at the emulator through PUBSUB_EMULATOR_HOST; it ' +
        'skips authentication when that variable is set. A deployment leaves it unset to reach Google Cloud. Topics are NOT ' +
        'created for you: `publish` posts to an existing topic and `subscribe` creates only the ' +
        'subscription, so create each topic before publishing to it (`curl -X PUT ' +
        '$PUBSUB_EMULATOR_HOST/v1/projects/$PUBSUB_PROJECT_ID/topics/<name>` against the ' +
        'emulator, `gcloud pubsub topics create` against a real project). `setu g subscription` and ' +
        '`setu g responder` print the topic each one needs.',
    },
    compose: {
      services: `  pubsub:
    # The emulator ships inside the gcloud CLI image; there is no smaller one.
    image: gcr.io/google.com/cloudsdktool/google-cloud-cli:emulators
    command:
      - gcloud
      - beta
      - emulators
      - pubsub
      - start
      - --project=\${PUBSUB_PROJECT_ID:-setu-local}
      - --host-port=0.0.0.0:8085
    ports:
      - '127.0.0.1:\${PUBSUB_PORT:-8085}:8085'
`,
      dependsOn: ['pubsub'],
      condition: 'service_started',
      // The cluster has no emulator host, so the SDK setting is Compose-only:
      // the ConfigMap that memberEnv would feed it must not steer a deployed
      // member at a service that does not exist and skip authentication.
      memberEnv: {},
      composeOnlyEnv: { [PUBSUB_EMULATOR.variable]: 'pubsub:8085' },
    },
  },
  ['service-bus']: {
    name: 'service-bus',
    messagingClients: ['@azure/service-bus'],
    description: 'Azure Service Bus shared by every member (emulator by default)',
    standaloneDescription: 'Azure Service Bus (emulator by default)',
    // Read from the environment rather than interpolated: a Service Bus
    // connection string carries `SharedAccessKey=…`, so a generated literal would
    // be a secret committed to the repository. The fallback is Microsoft's
    // documented emulator string, whose key is a public constant. The
    // administration string is spread in only when it is set: under
    // `exactOptionalPropertyTypes` an unset read cannot take the optional
    // property, and no default belongs in source — a member without it keeps
    // the plugin's fallback to the data connection.
    messagingArgs: (connection, admin) =>
      `{\n        broker: 'service-bus',\n        connectionString: ${connection},${admin === undefined ? '' : `\n        ${admin},`}\n      }`,
    connection: {
      variable: 'SERVICE_BUS_CONNECTION_STRING',
      localDefault: EMULATOR_SERVICE_BUS_CONNECTION,
      emulator: [SERVICE_BUS_ADMIN],
      urlOverridable: false,
      note:
        'The emulator declares topics only from `docker/servicebus-config.json`: every topic a ' +
        'member consumes as a shared group needs a subscription there with the name of its queue. ' +
        '`setu g subscription` and `setu g responder` print both names; a subscription with no ' +
        `\`queue\` uses \`${DEFAULT_BROKER_SUBSCRIPTION}\`, the broker's default. The file also ships the ` +
        '`messaging.replies` topic with no subscriptions; the broker creates its reply subscriptions ' +
        'through the administration endpoint on 5300, which `SERVICE_BUS_ADMIN_CONNECTION_STRING` ' +
        'points at. Without that variable, `request()` fails with `ReplyInboxUnavailableError`.',
    },
    compose: {
      services: `  servicebus:
    # Pinned at the newest published version: its index digest is the one the
    # measured pair runs, so the pin is a no-op for the stack that was proved.
    image: mcr.microsoft.com/azure-messaging/servicebus-emulator:2.0.1
    ports:
      - '127.0.0.1:\${SERVICE_BUS_PORT:-5672}:5672'
      # The administration and health-check API: the broker creates its reply
      # inboxes through it at run time.
      - '127.0.0.1:\${SERVICE_BUS_ADMIN_PORT:-5300}:5300'
    environment:
      # Microsoft's image refuses to start without an explicit acceptance.
      ACCEPT_EULA: 'Y'
      SQL_SERVER: sqlserver
      ${MSSQL_SA_PASSWORD_VARIABLE}: \${${MSSQL_SA_PASSWORD_VARIABLE}:-Setu-Local-Dev-1}
    volumes:
      # Mounted, never baked: the emulator reads its entity list from this file at
      # startup and creates nothing afterwards.
      - ./servicebus-config.json:/ServiceBus_Emulator/ConfigFiles/Config.json:ro
    depends_on:
      sqlserver:
        condition: service_started

  sqlserver:
    # A sidecar the emulator requires, not a choice: it keeps its state in SQL.
    # The 2022 CU tag rather than the retired Edge line: the newest published
    # CU, pinned in place of the 2022-latest image Microsoft's emulator page uses.
    image: mcr.microsoft.com/mssql/server:2022-CU28-ubuntu-22.04
    environment:
      ACCEPT_EULA: 'Y'
      ${MSSQL_SA_PASSWORD_VARIABLE}: \${${MSSQL_SA_PASSWORD_VARIABLE}:-Setu-Local-Dev-1}
`,
      dependsOn: ['servicebus'],
      condition: 'service_started',
      // Every value here points at the emulator, and the cluster has no
      // emulator host: the Compose stack serves them, the ConfigMap (fed by
      // memberEnv) does not.
      memberEnv: {},
      composeOnlyEnv: {
        SERVICE_BUS_CONNECTION_STRING:
          'Endpoint=sb://servicebus;' +
          'SharedAccessKeyName=RootManageSharedAccessKey;SharedAccessKey=SAS_KEY_VALUE;' +
          'UseDevelopmentEmulator=true;',
        SERVICE_BUS_ADMIN_CONNECTION_STRING:
          'Endpoint=sb://servicebus:5300;' +
          'SharedAccessKeyName=RootManageSharedAccessKey;SharedAccessKey=SAS_KEY_VALUE;' +
          'UseDevelopmentEmulator=true;',
      },
      files: [
        {
          path: 'docker/servicebus-config.json',
          contents: `${JSON.stringify(
            {
              UserConfig: {
                Namespaces: [
                  {
                    Name: 'sbemulatorns',
                    Queues: [],
                    Topics: [
                      // An example topic under the broker's default consumer
                      // group: copy it for every topic a member subscribes to.
                      {
                        Name: 'orders.created',
                        Properties: { DefaultMessageTimeToLive: 'PT1H' },
                        Subscriptions: [
                          {
                            Name: DEFAULT_BROKER_SUBSCRIPTION,
                            Properties: { LockDuration: 'PT1M', MaxDeliveryCount: 10 },
                          },
                        ],
                      },
                      // The reply topic, with NO subscriptions: the broker
                      // creates its reply inboxes through the administration
                      // endpoint at run time.
                      { Name: 'messaging.replies' },
                    ],
                  },
                ],
                Logging: { Type: 'File' },
              },
            },
            null,
            2,
          )}\n`,
        },
      ],
    },
  },
};

/**
 * Renders a transport's connection value as source: an environment read with the
 * local value as its fallback.
 *
 * `process.env` rather than a configuration lookup, deliberately: plugin
 * arguments are evaluated when `createApp()` builds the plugin list, which is
 * BEFORE `ConfigPlugin` has registered anything, so nothing else can supply a
 * value at that point. The read is the profile's one environment read — the
 * same `process.env` form on Node, Bun and Deno. A member's generated `start`
 * task already carries `--allow-env`.
 *
 * @param connection - The transport's connection declaration
 * @param override - The workspace's `transportUrl`, when it set one
 * @returns The expression, as source
 */
export function renderConnection(
  connection: TransportConnection,
  profile: WorkspaceRuntimeProfile,
  override?: string,
): string {
  return profile.envRead(connection.variable, override ?? connection.localDefault);
}

/**
 * Reads a transport from the registered ConfigPlugin, including dotenv values.
 *
 * A logical-or fallback rather than `config.get`'s `default` option: the
 * option applies only when the key is absent, and a copied `.env.example`
 * sets `REDIS_URL=` — an empty value that would reach the plugin (M140b,
 * V12-124). An empty connection value is never valid, so empty means unset.
 *
 * @param connection - The transport's connection declaration
 * @param override - The workspace's replacement fallback
 * @param column - Column at which the expression begins (zero based)
 * @param depth - Indentation of the containing property
 * @returns A config read, wrapped to the generated 100-column budget
 */
export function renderConfigConnection(
  connection: TransportConnection,
  override?: string,
  column = 15,
  depth = 10,
): string {
  const read = `config.get<string>(${quote(connection.variable)})`;
  const fallback = quote(override ?? connection.localDefault);
  const single = `${read} || ${fallback}`;
  if (column + single.length + 1 <= 100) return single;
  // What `deno fmt` prints when the expression overflows (measured on the Service
  // Bus emulator default, M140b): the operator ends the first line and the
  // fallback continues two columns past the property. Deno output is written as
  // rendered; an npm target is reformatted by Prettier, which moves the whole
  // expression under the property instead.
  return `${read} ||\n${' '.repeat(depth + 2)}${fallback}`;
}

/**
 * Renders a ConfigPlugin read as a conditional spread for a starter option.
 *
 * The app-factory host reads its option values through `config`, so the
 * option-carrying emulator entry's spread reads through `config` too; `config`
 * answers `undefined` for an absent key and `''` for an empty dotenv row, so the
 * guard treats both as unset.
 *
 * Two measured shapes, M143d: the value read carries `!`, because
 * `config.get` answers `T | undefined` and the guard narrows the FIRST call
 * only; and the object is expanded, because the one-line form overflows the
 * 100-column budget at the starter's nesting and `deno fmt` puts the property
 * on its own line, two columns past the `?` with the closing brace back at
 * the `?`'s column. The `?` and `:` lines sit two columns past the spread,
 * which is where `deno fmt` keeps the ternary's continuations.
 *
 * @param variable - The environment variable the starter's config reads
 * @param property - The option property the value is passed under
 * @returns The spread, as source
 */
export function renderConfigConditionalSpread(variable: string, property: string): string {
  const read = `config.get<string>('${variable}')`;
  return (
    `...(${read}` +
    '\n          ? {' +
    `\n            ${property}: ${read}!,` +
    '\n          }' +
    '\n          : {}' +
    ')'
  );
}

/**
 * The emulator entry that names a plugin option, when one does.
 *
 * The rendered option is a conditional spread under the entry's option name,
 * so the caller needs the pair as-is: an entry whose `option` is unset is an
 * ambient SDK setting, not an option the wiring renders.
 *
 * @param connection - The transport's connection declaration
 * @returns The entry's variable and option name, or undefined when the arm has no option-carrying entry
 */
export function optionCarryingEmulatorEntry(
  connection: TransportConnection,
): { readonly variable: string; readonly option: string } | undefined {
  for (const entry of connection.emulator ?? []) {
    if (entry.option !== undefined) return { variable: entry.variable, option: entry.option };
  }
  return undefined;
}

/**
 * Looks up a broker by an UNTRUSTED string — a flag value, or a manifest field.
 *
 * @param name - The `--broker` value
 * @param redisClient - Which Redis driver to render, defaulting to ioredis
 * @returns Its spec, or undefined when no such broker exists
 */
export function getBroker(
  name: string,
  redisClient: RedisClient = 'ioredis',
): BrokerSpec | undefined {
  // `Object.hasOwn` rather than a bare index, so an inherited property name
  // (`constructor`, `__proto__`, `toString`) misses cleanly instead of
  // returning something off `Object.prototype`.
  return Object.hasOwn(BROKER_SPECS, name)
    ? brokerSpec(name as BrokerName, redisClient)
    : undefined;
}

/**
 * The broker's description for a standalone project.
 * @param name - The offered broker or queue backend
 * @returns The arm's standalone label — its description as it is when the arm
 *   declares no label of its own
 * @since 0.14.1
 */
export function standaloneBrokerDescription(name: BrokerName): string {
  const spec = brokerSpec(name);
  return spec.standaloneDescription ?? spec.description;
}

/**
 * Resolves an already-validated broker name to its spec.
 *
 * Total by construction: the record covers the whole union, so a manifest whose
 * broker the reader has accepted needs no "cannot happen" branch here.
 *
 * @param name - A validated broker name
 * @param redisClient - Which Redis driver to render, defaulting to ioredis
 * @returns Its spec
 */
export function brokerSpec(name: BrokerName, redisClient: RedisClient = 'ioredis'): BrokerSpec {
  const spec = BROKER_SPECS[name];
  if (name !== 'redis' || redisClient === 'ioredis') return spec;
  const client = nodeRedisClientCall;
  return {
    ...spec,
    redisClient: 'node-redis',
    messagingClients: ['redis'],
    queueClients: ['redis'],
    messagingArgs: (connection) => `{ broker: 'redis-streams', client: ${client(connection)} }`,
    queueArgs: (connection) => `{ adapter: 'redis', client: ${client(connection)} }`,
    cacheArgs: (connection) => `{ store: 'redis', options: { client: ${client(connection)} } }`,
    idempotencyArgs: (connection, _admin, projectName) =>
      `{ store: { type: 'redis', namespace: ${idempotencyNamespace(projectName)}, client: ${client(connection)} } }`,
    schedulerArgs: (connection, _admin, projectName) =>
      `{ distributedLock: { enabled: true, storage: 'redis', keyPrefix: ${schedulerPrefix(projectName)}, client: ${client(connection)} } }`,
    backplaneArgs: (connection, _admin, projectName) =>
      `{ transport: 'redis', client: ${client(connection)}, subscriber: ${client(connection)}, topic: ${quote(realtimeTopic(projectName))} }`,
  };
}

/**
 * Lists every name `setu new --broker` accepts, derived from the registry.
 *
 * Every arm declaring a {@linkcode BrokerSpec.messagingArgs} renderer, plus
 * `memory` — the default the plugin already takes, which is accepted everywhere
 * the flag is accepted and rewrites nothing. Derived rather than hand-written
 * so help text, refusal text and validation cannot drift from the arms that
 * exist.
 *
 * @returns Each accepted broker name, in registry order
 */
export function listBrokers(): readonly BrokerName[] {
  return BROKERS.filter(
    (name) => name === 'memory' || BROKER_SPECS[name].messagingArgs !== undefined,
  );
}

/**
 * Lists every name `setu new --queue` accepts, derived from the registry.
 *
 * Every arm declaring a {@linkcode BrokerSpec.queueArgs} renderer, plus
 * `memory`. A smaller set than {@linkcode listBrokers}: the queue supports
 * fewer backends than the brokers.
 *
 * @returns Each accepted queue backend name, in registry order
 */
export function listQueues(): readonly BrokerName[] {
  return BROKERS.filter((name) => name === 'memory' || BROKER_SPECS[name].queueArgs !== undefined);
}

/** The Compose service that holds one member's PostgreSQL database. */
export function memberPostgresService(member: string): string {
  return `${member}-postgres`;
}

/**
 * Why a member may not have a name under a broker: the local stack runs the broker as a Compose
 * service, and one Compose file cannot hold two services of one name.
 *
 * @param member - The member's name
 * @param spec - The workspace broker's facts
 * @param members - The members whose databases run in the same stack
 * @returns The refusal, or `undefined` when the name is free
 */
export function memberServiceClash(
  member: string,
  spec: BrokerSpec,
  members: readonly { readonly name: string; readonly postgres?: true }[] = [],
): string | undefined {
  const owner = members.find(
    ({ name, postgres }) => postgres === true && memberPostgresService(name) === member,
  );
  if (owner !== undefined)
    return `The database of ${owner.name} runs as the Compose service "${member}" in docker/compose.yaml, so no member can have that name.`;
  const services = [...(spec.compose?.services ?? '').matchAll(/^ {2}([a-z][\w-]*):$/gm)];
  if (!services.some(([, service]) => service === member)) return undefined;
  return (
    `The ${spec.name} broker runs as the Compose service "${member}" in docker/compose.yaml, ` +
    `so no member can have that name.`
  );
}
