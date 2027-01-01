/**
 * Every registration `setu add` prints for a provider that needs application
 * configuration, written exactly as printed. `deno check` reaches this file, so
 * a printed line that no longer matches its plugin's option type fails the
 * workspace type-check; `add.test.ts` asserts each printed line appears here
 * verbatim, so the two cannot drift apart.
 *
 * @module
 */
import { AuthPlugin } from '@setu-ts/auth-plugin';
import { CloudflarePlugin } from '@setu-ts/cloudflare-plugin';
import { DatabasePlugin } from '@setu-ts/database-plugin';
import { FeatureFlagsPlugin } from '@setu-ts/feature-flags-plugin';
import { GraphqlPlugin } from '@setu-ts/graphql-plugin';
import { GrpcPlugin } from '@setu-ts/grpc-plugin';
import { MultiTenancyPlugin } from '@setu-ts/multi-tenancy-plugin';
import { NotificationPlugin } from '@setu-ts/notification-plugin';
import { ReactRouterPlugin } from '@setu-ts/react-router-plugin';
import { ServiceDiscoveryPlugin } from '@setu-ts/service-discovery-plugin';
import { SessionPlugin } from '@setu-ts/session-plugin';
import { StaticPlugin } from '@setu-ts/static-plugin';
import { AuditPlugin } from '@setu-ts/audit-plugin';
import { StoragePlugin } from '@setu-ts/storage-plugin';
import { MemoryVectorStore, VectorStorePlugin } from '@setu-ts/vector-store-plugin';
import type { IVectorStoreAdapter } from '@setu-ts/common';
import { MailPlugin } from '@setu-ts/mail-plugin';
import type { DatabasePluginOptions } from '@setu-ts/database-plugin';

/** Stands in for the Workers environment the printed line names. */
declare const env: Record<string, unknown>;

/** Stands in for the platform sink the printed line names (M113d §3.8). */
declare const waitUntil: ((promise: Promise<unknown>) => void) | undefined;

declare const drizzleInstance: Extract<
  DatabasePluginOptions,
  { type: 'drizzle' }
>['options']['drizzleInstance'];
declare const drizzleTables: Record<string, unknown>;
declare const prismaClient: Extract<
  DatabasePluginOptions,
  { type: 'prisma' }
>['options']['prismaClient'];
/** Stands in for the factory `setu add vector-store` writes to src/vector-store.ts. */
declare function vectorStoreAdapter(): IVectorStoreAdapter;
declare const databaseUrl: string;
declare const region: string;
declare const endpoint: string;
declare const key: string;
declare const database: string;
declare const projectId: string;
declare const instance: string;
declare const apiEndpoint: string;

/** The printed registrations, constructed against the real option types. */
export const PRINTED_REGISTRATIONS = [
  // prettier-ignore
  MailPlugin({ provider: 'smtp', options: { host: process.env.SMTP_HOST || '127.0.0.1', port: Number(process.env.SMTP_PORT || '1025') }, defaults: { from: process.env.MAIL_FROM || 'no-reply@example.com' } }),
  // prettier-ignore
  MailPlugin({ provider: 'log', defaults: { from: process.env.MAIL_FROM || 'no-reply@example.com' } }),
  // prettier-ignore
  MailPlugin({ provider: 'ses', options: {}, defaults: { from: process.env.MAIL_FROM || 'no-reply@example.com' } }),
  // prettier-ignore
  MailPlugin({ provider: 'sendgrid', options: { apiKey: process.env.SENDGRID_API_KEY || '' }, defaults: { from: process.env.MAIL_FROM || 'no-reply@example.com' } }),
  // prettier-ignore
  AuditPlugin({ storage: 'log' }),
  AuditPlugin({ storage: 'memory' }),
  AuditPlugin({ storage: 'file', options: { path: 'audit.log' } }),
  StoragePlugin({ provider: 'local', options: { rootDir: './uploads' } }),
  // prettier-ignore
  StoragePlugin({ provider: 's3', options: { bucket: process.env.STORAGE_BUCKET || '', region: process.env.STORAGE_REGION || '' } }),
  // prettier-ignore
  StoragePlugin({ provider: 'b2', options: { bucket: process.env.STORAGE_BUCKET || '', region: process.env.STORAGE_REGION || '' } }),
  // prettier-ignore
  StoragePlugin({ provider: 'gcs', options: { bucket: process.env.STORAGE_BUCKET || '' } }),
  // prettier-ignore
  StoragePlugin({ provider: 'azure', options: { containerName: process.env.STORAGE_CONTAINER || '', connectionString: process.env.AZURE_STORAGE_CONNECTION_STRING || '' } }),
  DatabasePlugin({ type: 'drizzle', options: { drizzleInstance, drizzleTables } }),
  DatabasePlugin({ type: 'prisma', options: { prismaClient } }),
  DatabasePlugin({ type: 'mongodb', options: { url: databaseUrl, collections: {} } }),
  DatabasePlugin({ type: 'dynamodb', options: { region, entities: {} } }),
  DatabasePlugin({ type: 'cosmos', options: { endpoint, key, database, containers: {} } }),
  DatabasePlugin({ type: 'bigtable', options: { projectId, instance, apiEndpoint, tables: {} } }),
  // prettier-ignore
  VectorStorePlugin({ adapter: vectorStoreAdapter(), collections: [{ name: 'documents', dimensions: 768 }] }),
  AuthPlugin({ jwt: {}, rbac: { roles: {} } }),
  SessionPlugin(),
  GrpcPlugin({ services: [] }),
  DatabasePlugin({ type: 'memory' }),
  FeatureFlagsPlugin({ provider: 'static', options: { flags: { example: { enabled: false } } } }),
  NotificationPlugin({ channels: {} }),
  GraphqlPlugin({ typeDefs: '<your-schema>', resolvers: {} }),
  StaticPlugin({ root: '<public-directory>' }),
  ReactRouterPlugin({ serverBuildPath: '<server-build-module>' }),
  MultiTenancyPlugin({ resolver: 'header' }),
  ServiceDiscoveryPlugin({ provider: 'static', services: {} }),
  // prettier-ignore
  VectorStorePlugin({ adapter: new MemoryVectorStore(), collections: [{ name: 'documents', dimensions: 768 }] }),
  // The only runtime `setu add cloudflare` accepts is cloudflare-workers, whose
  // generated factory passes `waitUntil` to RuntimePlugin, so the printed
  // registration needs only `env`.
  CloudflarePlugin({ env }),
  // The alternative printed for a config whose RuntimePlugin does not receive
  // the sink. The spread is required under `exactOptionalPropertyTypes`:
  // `setu commands` calls the factory with no `waitUntil`.
  CloudflarePlugin({ env, ...(waitUntil ? { waitUntil } : {}) }),
];
