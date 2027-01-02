/**
 * The client libraries a selected transport needs installed in the project.
 *
 * Every broker, queue and RPC client is an OPTIONAL peer of the plugin that
 * loads it, and a package manager never installs an optional peer for the
 * consumer — so a project scaffolded with `--broker redis` failed at its first
 * boot, at the plugin's lazy import of `ioredis`. The selected arm adds its
 * client to the project itself: a compatible range in `package.json`, an `npm:`
 * entry in a Deno import map. The ranges follow the plugins' peer ranges;
 * OpenTelemetry is narrowed to its compatible API and SDK lines, and Swagger UI
 * is pinned to the release its integrity hashes match. A test holds the other
 * entries equal to the framework's dependency table and pins both exceptions.
 *
 * @module
 */

import type { ResolvedHost } from './project-files.ts';
import { SWAGGER_UI_DIST_VERSION } from './swagger-version.ts';

/** The common OpenTelemetry peers needed by an exporter on every runtime. */
export const TELEMETRY_PEERS: Readonly<Record<string, string>> = {
  // The 3.x OpenTelemetry packages require @opentelemetry/api >=1.10.0 <1.11.0.
  '@opentelemetry/api': '~1.10.0',
  '@opentelemetry/sdk-trace': '^3.1.2',
  '@opentelemetry/resources': '^3.1.2',
  '@opentelemetry/context-async-hooks': '^3.1.2',
};

/** Each client package and its compatible install range. */
export const CLIENT_RANGES: Readonly<Record<string, string>> = {
  '@aws-sdk/client-sqs': '^3',
  '@azure/service-bus': '^7',
  '@bufbuild/protobuf': '^2.7.0',
  '@connectrpc/connect': '^2.2.0',
  '@connectrpc/connect-node': '^2.2.0',
  '@google-cloud/pubsub': '^6',
  ai: '^7.0.159',
  graphql: '^16.6.0',
  '@modelcontextprotocol/server': '^2.4.0',
  ...TELEMETRY_PEERS,
  // `setu add telemetry` (M131a X88-10): the OTLP exporter, the ESM loader hook
  // the generated preload registers, and the Redis client's instrumentation.
  '@opentelemetry/exporter-trace-otlp-http': '^0.302.0',
  '@opentelemetry/instrumentation': '^0.302.0',
  '@opentelemetry/instrumentation-ioredis': '^0.74.1',
  '@opentelemetry/instrumentation-redis': '^0.74.1',
  // The database driver instrumentations `setu add telemetry` installs
  // per database arm (pg, mysql2, mongodb).
  '@opentelemetry/instrumentation-pg': '^0.79.1',
  '@opentelemetry/instrumentation-mysql2': '^0.72.1',
  '@opentelemetry/instrumentation-mongodb': '^0.79.1',
  nodemailer: '^10',
  '@aws-sdk/client-sesv2': '^3',
  '@aws-sdk/client-s3': '^3',
  '@aws-sdk/s3-request-presigner': '^3',
  '@azure/storage-blob': '^12',
  '@google-cloud/storage': '^7.18.0',
  'drizzle-orm': '^0.45.2',
  // The drivers the generated database client module imports: pg for
  // PostgreSQL, at the line of its type declarations below, and libsql for SQLite.
  pg: '^8.23.1',
  '@libsql/client': '^0.18.0',
  mongodb: '^7.8.0',
  '@aws-sdk/client-dynamodb': '^3',
  '@azure/cosmos': '^4',
  '@google-cloud/bigtable': '^6',
  'drizzle-kit': '^0.31.11',
  prisma: '^7.10.0',
  // pg ships no declarations, so the PostgreSQL schema-tool arms pin the type
  // declarations beside the tool they generate against.
  '@types/pg': '^8.23.1',
  amqplib: '^2.4.5',
  hono: '^5.0.6',
  ioredis: '5.x',
  redis: '6.x',
  kafkajs: '2.x',
  '@nats-io/transport-node': '^3.5.0',
  '@nats-io/jetstream': '^3.5.0',
  pino: '10.x',
  // Swagger UI's integrity hashes require this exact release.
  'swagger-ui-dist': SWAGGER_UI_DIST_VERSION,
  // The Node WebSocket server is an optional peer of `@setu-ts/runtime`; a
  // package manager never installs it for the consumer (M113h §3.8).
  // 8.23.4 fixes GHSA-8862-65x6-997w and GHSA-25qv-j4h4-x525, and 8.23.2 fixed
  // GHSA-rx28-c24h-x234 and GHSA-w7p6-25gg-jppr: all four are denial of service.
  ws: '^8.23.4',
  zod: '^4.6.6',
};

/** A client package name {@linkcode CLIENT_RANGES} knows. */
export type ClientPackage = keyof typeof CLIENT_RANGES & string;

/**
 * Adds client packages to a host's npm dependencies and Deno import map.
 *
 * @param host - The resolved host
 * @param clients - The packages to add
 * @returns The host with each client declared for both manifest kinds
 */
export function withClientDependencies(
  host: ResolvedHost,
  clients: readonly string[],
): ResolvedHost {
  if (clients.length === 0) return host;
  const dependencies = { ...host.extraDependencies };
  const imports = { ...host.extraImports };
  for (const name of clients) {
    const range = CLIENT_RANGES[name];
    if (range === undefined) {
      throw new Error(`No client range for ${name}; add it to CLIENT_RANGES.`);
    }
    dependencies[name] = range;
    imports[name] = `npm:${name}@${range}`;
  }
  return { ...host, extraDependencies: dependencies, extraImports: imports };
}
