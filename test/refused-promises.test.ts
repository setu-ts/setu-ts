/**
 * The places below refuse a value by naming its kind, and read a refused
 * promise's later failure, so it is never reported as unhandled.
 *
 * Each row drives the place through its package's public surface with a
 * promise that fails 5 ms later in the one wrong option. The `sdk` rows keep
 * a text that names no kind (a request error never says what was received);
 * the value is only read for its kind. A place that no public call reaches
 * with an unchecked value has its case in its own package's unit tests.
 *
 * @module
 */
import { expect, it, vi } from 'vitest';
import {
  assertStorageKey,
  assertTransferList,
  checkMessageHandler,
  checkMessageTopic,
  checkSerializedMessage,
  chunkBatch,
  createCapabilityToken,
  parseBatchSubscribeOptions,
  parsePublishOptions,
  sendStaticFile,
  serializeCookie,
  CAPABILITIES,
  type IFileSystem,
  type IQueue,
  type IRequestContext,
  type IRuntimeServices,
  type IScheduler,
  type StatResult,
} from '@setu-ts/common';
import {
  AuthPlugin,
  createQuota,
  MemoryAccessTokenRevocationStore,
  MemoryQuotaStore,
  PasswordHasher,
  QuotaExceededError,
  rateLimitMiddleware,
  RefreshTokenService,
  requireAuth,
  requireScopes,
} from '@setu-ts/auth-plugin';
import { DurableObjectLock, WorkersBroker } from '@setu-ts/cloudflare-plugin';
import { CommandBus, CqrsPlugin } from '@setu-ts/cqrs-plugin';
import {
  BaseRepository,
  createDatabaseGrantSource,
  createDatabaseNotificationStore,
  DatabaseService,
  DatabaseTenantDataStore,
  deleteVersioned,
  MemoryAdapter,
  NestedTransactionOptionsError,
  type DataSource,
} from '@setu-ts/database-plugin';
import { ConfigProvider } from '@setu-ts/feature-flags-plugin';
import { grpcClientProvider } from '@setu-ts/grpc-plugin';
import {
  csrfMiddleware,
  ipSecurityMiddleware,
  requestSizeMiddleware,
} from '@setu-ts/http-security-plugin';
import { idempotent, idempotentIngress, IdempotencyPlugin } from '@setu-ts/idempotency-plugin';
import { createApplication } from '@setu-ts/kernel';
import { MailPlugin, MailService, TemplateEngine } from '@setu-ts/mail-plugin';
import { McpPlugin, type McpPluginOptions, type McpToolDeclaration } from '@setu-ts/mcp-plugin';
import {
  defineIntegrationEvent,
  InMemoryBroker,
  MessagingPlugin,
  publishIntegrationEvent,
} from '@setu-ts/messaging-plugin';
import { MetricsPlugin, MetricsService } from '@setu-ts/metrics-plugin';
import { MemoryNotificationStore, NotificationInboxService } from '@setu-ts/notification-plugin';
import { swaggerUiHtml } from '@setu-ts/openapi-plugin';
import { QueuePlugin } from '@setu-ts/queue-plugin';
import { RuntimePlugin } from '@setu-ts/runtime';
import { SchedulerPlugin } from '@setu-ts/scheduler-plugin';
import { createClient } from '@setu-ts/sdk';
import { GcsProvider, S3Provider } from '@setu-ts/storage-plugin';
import { SseService } from '@setu-ts/sse-plugin';
import { RoomRegistry } from '@setu-ts/websocket-plugin';
import { WorkerPoolPlugin } from '@setu-ts/worker-pool-plugin';

/** One refused place: `run` puts the value in that one option. */
interface Row {
  /** The package and the option the place refuses. */
  readonly place: string;
  /** Calls the public surface with otherwise correct arguments. */
  readonly run: (value: unknown) => unknown;
  /** Set when the text stays value-free and names no kind. */
  readonly constantText?: true;
}

/** A repository over an empty in-memory table, reached through the barrel. */
class Rows extends BaseRepository<Record<string, unknown>> {
  constructor(dataSource: DataSource) {
    super(dataSource);
  }
}

const repository = (): Rows => new Rows(new MemoryAdapter().createDataSource('items'));

const TOOL: McpToolDeclaration = {
  name: 'find',
  description: 'Find things',
  route: { method: 'POST', path: '/find' },
};

const EVENT = (): ReturnType<typeof defineIntegrationEvent<{ id: string }>> =>
  defineIntegrationEvent<{ id: string }>({
    type: 'orders.placed',
    version: 1,
    topic: 'orders.placed.v1',
    parse: (payload) => payload as { id: string },
  });

const inbox = (): NotificationInboxService =>
  new NotificationInboxService(new MemoryNotificationStore({ now: () => 0 }));

const quota = () =>
  createQuota({
    name: 'spend',
    store: new MemoryQuotaStore({ now: () => 0 } as never),
    limit: 10,
    window: 60_000,
    runtime: { now: () => 0, uuid: () => 'q-1', hrtime: () => 0 } as never,
  });

/** A refresh service whose store answers `record`; the paired store accepts everything. */
const refreshTokenService = (record: Record<string, unknown>): RefreshTokenService =>
  new RefreshTokenService({
    jwt: {
      sign: () => Promise.resolve('t'),
      verify: () => Promise.resolve({ sub: 'u', type: 'refresh', jti: 'j' }),
    },
    store: {
      get: () => Promise.resolve(record),
      revokeFamily: () => Promise.resolve([record]),
    },
    runtime: { now: () => 0 },
    resolvePrincipal: (stored: unknown) => stored,
    accessTokenRevocationStore: { revoke: () => Promise.resolve() },
  } as never);

/** The notification bridge over a bare service; the refusals below precede any query. */
const notificationStore = () =>
  createDatabaseNotificationStore()({
    has: () => true,
    get: () => ({ now: () => 0, uuid: () => 'n-1', getRepository: () => undefined }),
  } as never);

const grantSource = () =>
  createDatabaseGrantSource({ entity: 'grants' })({ get: () => undefined } as never);

const tenantStore = () => new DatabaseTenantDataStore({} as never);

const databaseService = (): DatabaseService => {
  const adapter = new MemoryAdapter();
  return new DatabaseService(adapter, (entity) => adapter.createDataSource(entity), 'memory');
};

const mailer = (): MailService =>
  new MailService({} as ConstructorParameters<typeof MailService>[0], new TemplateEngine(), {
    defaultFrom: 'noreply@example.com',
  });

const signedUpload = (value: unknown, options?: Record<string, unknown>): Promise<unknown> =>
  new GcsProvider({ bucket: 'b' }).getSignedUploadUrl('/a.txt', {
    expiresIn: 3600,
    ...(options === undefined ? { maxBytes: value } : options),
  } as never) as Promise<unknown>;

const rows: readonly Row[] = [
  // common
  {
    place: 'common: serializeCookie name',
    run: (value) => serializeCookie(value as string, 'x'),
  },
  {
    place: 'common: serializeCookie maxAge',
    run: (value) => serializeCookie('sid', 'x', { maxAge: value as number }),
  },
  { place: 'common: message topic', run: (value) => checkMessageTopic(value) },
  { place: 'common: message handler', run: (value) => checkMessageHandler(value) },
  { place: 'common: serialized message', run: (value) => checkSerializedMessage(value) },
  {
    place: 'common: publish options orderingKey',
    run: (value) => parsePublishOptions({ orderingKey: value }),
  },
  {
    place: 'common: publish options delayMs',
    run: (value) => parsePublishOptions({ delayMs: value }),
  },
  {
    place: 'common: publish options headers',
    run: (value) => parsePublishOptions({ headers: value }),
  },
  {
    place: 'common: publish options header value',
    run: (value) => parsePublishOptions({ headers: { 'x-a': value } }),
  },
  { place: 'common: publish options object', run: (value) => parsePublishOptions(value) },
  {
    place: 'common: batch subscribe maxSize',
    run: (value) => parseBatchSubscribeOptions({ maxSize: value } as never),
  },
  {
    place: 'common: batch subscribe maxWaitMs',
    run: (value) => parseBatchSubscribeOptions({ maxWaitMs: value } as never),
  },
  { place: 'common: chunkBatch maxSize', run: (value) => chunkBatch([], value as number) },
  { place: 'common: chunkBatch items', run: (value) => chunkBatch(value as never, 3) },
  {
    place: 'common: sendStaticFile maxBufferBytes',
    run: (value) =>
      sendStaticFile({} as IRequestContext, {
        fs: {} as IFileSystem,
        path: '/site/a.txt',
        stat: {} as StatResult,
        requestPath: '/a.txt',
        maxBufferBytes: value as number,
      }),
  },
  {
    place: 'common: createCapabilityToken name',
    run: (value) => createCapabilityToken(value as string),
  },
  { place: 'common: storage key', run: (value) => assertStorageKey(value as string) },
  { place: 'common: transfer list', run: (value) => assertTransferList(value, 'transfer') },
  // auth-plugin
  {
    place: 'auth-plugin: stored password hash',
    run: (value) => new PasswordHasher({} as IRuntimeServices).needsRehash(value as string),
  },
  {
    place: 'auth-plugin: hash secret',
    run: (value) => new PasswordHasher({} as IRuntimeServices).hash(value as string),
  },
  {
    place: 'auth-plugin: revocation expiry',
    run: (value) =>
      new MemoryAccessTokenRevocationStore({} as IRuntimeServices).revoke('jti', value as number),
  },
  { place: 'auth-plugin: requireScopes scope', run: (value) => requireScopes(value as string) },
  {
    place: 'auth-plugin: strategies',
    run: (value) => AuthPlugin({ strategies: value } as never),
  },
  {
    place: 'auth-plugin: jwt.algorithm',
    run: (value) => AuthPlugin({ jwt: { secret: 's'.repeat(32), algorithm: value } } as never),
  },
  {
    place: 'auth-plugin: apiKey.validate',
    run: (value) => AuthPlugin({ apiKey: { validate: value } } as never),
  },
  {
    place: 'auth-plugin: requireAuth credentials',
    run: (value) => requireAuth({ credentials: value } as never),
  },
  {
    place: 'auth-plugin: requireAuth delegation',
    run: (value) => requireAuth({ delegation: value } as never),
  },
  {
    place: 'auth-plugin: signIn.basePath',
    run: (value) => AuthPlugin({ signIn: { basePath: value, providers: [] } } as never),
  },
  {
    place: 'auth-plugin: signIn.providers',
    run: (value) => AuthPlugin({ signIn: { providers: value } } as never),
  },
  {
    place: 'auth-plugin: signIn.refreshPrincipal',
    run: (value) => AuthPlugin({ signIn: { providers: [], refreshPrincipal: value } } as never),
  },
  {
    place: 'auth-plugin: signIn.sessionStamp',
    run: (value) => AuthPlugin({ signIn: { providers: [], sessionStamp: value } } as never),
  },
  {
    place: 'auth-plugin: rate-limit max',
    run: (value) => rateLimitMiddleware({ windowMs: 60_000, max: value } as never),
  },
  {
    place: 'auth-plugin: rate-limit windowMs',
    run: (value) => rateLimitMiddleware({ windowMs: value, max: 1 } as never),
  },
  { place: 'auth-plugin: quota key', run: (value) => quota().usage(value as string) },
  {
    place: 'auth-plugin: quota amount',
    run: (value) => quota().reserve('tenant-a', value as number),
  },
  {
    place: 'auth-plugin: quota limit',
    run: (value) =>
      createQuota({
        name: 'spend',
        store: new MemoryQuotaStore({ now: () => 0 } as never),
        limit: value as number,
        window: 60_000,
        runtime: { now: () => 0 } as never,
      }),
  },
  {
    place: 'auth-plugin: quota settle amount',
    run: (value) => quota().settle({} as never, value as number),
  },
  {
    place: 'auth-plugin: quota exceeded policyName',
    run: (value) => new QuotaExceededError(value as string, 1),
  },
  {
    place: 'auth-plugin: quota exceeded retryAfterSeconds',
    run: (value) => new QuotaExceededError('spend', value as number),
  },
  {
    place: 'auth-plugin: quota exceeded message',
    run: (value) => new QuotaExceededError('spend', 1, value as string),
  },
  {
    place: 'auth-plugin: paired access-token id',
    run: (value) => refreshTokenService({ revoked: false, accessTokenJti: value }).revoke('r'),
  },
  {
    place: 'auth-plugin: paired access-token expiry',
    run: (value) =>
      refreshTokenService({
        revoked: false,
        accessTokenJti: 'ok',
        accessTokenExpiresAt: value,
      }).revoke('r'),
  },
  // cloudflare-plugin
  {
    place: 'cloudflare-plugin: DurableObjectLock ttlMs',
    run: (value) =>
      new DurableObjectLock(
        {} as ConstructorParameters<typeof DurableObjectLock>[0],
        { runtime: {} } as never,
      ).acquire('k', value as number),
  },
  {
    place: 'cloudflare-plugin: WorkersBroker queue',
    run: (value) =>
      new WorkersBroker(
        {} as ConstructorParameters<typeof WorkersBroker>[0],
        { setTimeout: () => 0, clearTimeout: () => undefined } as never,
      ).subscribe('t', () => undefined, { queue: value } as never),
  },
  {
    place: 'cloudflare-plugin: WorkersBroker fanOut',
    run: (value) =>
      new WorkersBroker(
        {} as ConstructorParameters<typeof WorkersBroker>[0],
        { setTimeout: () => 0, clearTimeout: () => undefined } as never,
      ).subscribe('t', () => undefined, { fanOut: value } as never),
  },
  // cqrs-plugin
  {
    place: 'cqrs-plugin: request type',
    run: (value) => new CommandBus().execute({ type: value } as never),
  },
  // database-plugin
  {
    place: 'database-plugin: findAll where record',
    run: (value) => repository().findAll({ where: value as never }),
  },
  {
    place: 'database-plugin: filter group filters',
    run: (value) => repository().findAll({ filter: { type: 'and', filters: value } as never }),
  },
  {
    place: 'database-plugin: filter node',
    run: (value) => repository().findAll({ filter: value } as never),
  },
  {
    place: 'database-plugin: filter operator',
    run: (value) =>
      repository().findAll({
        filter: { type: 'comparison', field: 'a', operator: value, value: 1 } as never,
      }),
  },
  {
    place: 'database-plugin: filter field',
    run: (value) =>
      repository().findAll({
        filter: { type: 'comparison', field: value, operator: 'eq', value: 1 } as never,
      }),
  },
  {
    place: 'database-plugin: in filter value',
    run: (value) =>
      repository().findAll({
        filter: { type: 'comparison', field: 'a', operator: 'in', value } as never,
      }),
  },
  {
    place: 'database-plugin: filter value',
    run: (value) =>
      repository().findAll({
        filter: { type: 'comparison', field: 'a', operator: 'eq', value } as never,
      }),
  },
  {
    place: 'database-plugin: contains value',
    run: (value) =>
      repository().findAll({
        filter: { type: 'comparison', field: 'a', operator: 'contains', value } as never,
      }),
  },
  {
    place: 'database-plugin: select',
    run: (value) => repository().findAll({ select: value as never }),
  },
  {
    place: 'database-plugin: limit',
    run: (value) => repository().findAll({ limit: value as number }),
  },
  {
    place: 'database-plugin: record key value',
    run: (value) => repository().findById(value as never),
  },
  {
    place: 'database-plugin: versioned write field',
    run: (value) =>
      deleteVersioned({ deleteWhere: () => Promise.resolve(true) } as never, 'k', 1, {
        field: value,
      } as never),
  },
  {
    place: 'database-plugin: notification list limit',
    run: (value) => notificationStore().list('recipient-1', { limit: value } as never),
  },
  {
    place: 'database-plugin: notification recipient',
    run: (value) => notificationStore().countUnread(value as string),
  },
  {
    place: 'database-plugin: grant principal id',
    run: (value) =>
      grantSource().grantsFor(
        { id: value } as never,
        { kind: 'all' },
        new AbortController().signal,
      ),
  },
  {
    place: 'database-plugin: grant scope value',
    run: (value) =>
      grantSource().grantsFor(
        { id: 'user-1' },
        { kind: 'chain', scopes: [{ type: value, id: 's' }] } as never,
        new AbortController().signal,
      ),
  },
  {
    place: 'database-plugin: tenant filter value',
    run: (value) => tenantStore().find('t', 'items', { name: value } as never),
  },
  {
    place: 'database-plugin: transaction isolation',
    run: (value) =>
      databaseService().transaction(() => Promise.resolve(undefined), {
        isolation: value,
      } as never),
  },
  {
    place: 'database-plugin: nested transaction isolation',
    run: (value) => {
      throw new NestedTransactionOptionsError(undefined, value as string);
    },
  },
  // feature-flags-plugin
  {
    place: 'feature-flags-plugin: flags users list entry',
    run: (value) => new ConfigProvider({ flag: { enabled: true, users: [value] } } as never),
  },
  // grpc-plugin
  {
    place: 'grpc-plugin: client target',
    run: (value) => grpcClientProvider('billing.Client', {} as never, value as string),
  },
  // http-security-plugin
  {
    place: 'http-security-plugin: csrf acceptNullOriginSameOrigin',
    run: (value) => csrfMiddleware({ enabled: true, acceptNullOriginSameOrigin: value } as never),
  },
  {
    place: 'http-security-plugin: requestSize maxBodySize',
    run: (value) => requestSizeMiddleware({ maxBodySize: value } as never),
  },
  {
    place: 'http-security-plugin: ipSecurity forwardedHeader',
    run: (value) => ipSecurityMiddleware({ forwardedHeader: value } as never),
  },
  {
    place: 'http-security-plugin: ipSecurity trustForwardedHost',
    run: (value) => ipSecurityMiddleware({ trustForwardedHost: value } as never),
  },
  {
    place: 'http-security-plugin: ipSecurity proxyHops',
    run: (value) => ipSecurityMiddleware({ proxyHops: value } as never),
  },
  // idempotency-plugin
  {
    place: 'idempotency-plugin: key.header',
    run: (value) => idempotent({ key: { header: value } } as never),
  },
  {
    place: 'idempotency-plugin: key.bodyField',
    run: (value) => idempotent({ key: { bodyField: value } } as never),
  },
  {
    place: 'idempotency-plugin: namespace',
    run: (value) => idempotent({ namespace: value } as never),
  },
  {
    place: 'idempotency-plugin: fingerprint',
    run: (value) => idempotent({ fingerprint: value } as never),
  },
  {
    place: 'idempotency-plugin: replayHeaders',
    run: (value) => idempotent({ replayHeaders: value } as never),
  },
  {
    place: 'idempotency-plugin: replayHeaders entry',
    run: (value) => idempotent({ replayHeaders: ['x-ok', value] } as never),
  },
  {
    place: 'idempotency-plugin: topics',
    run: (value) => idempotentIngress({ topics: value } as never),
  },
  {
    place: 'idempotency-plugin: topics entry',
    run: (value) => idempotentIngress({ topics: ['orders', value] } as never),
  },
  {
    place: 'idempotency-plugin: store.namespace',
    run: (value) => IdempotencyPlugin({ store: { type: 'redis', namespace: value } } as never),
  },
  {
    place: 'idempotency-plugin: store.keyPrefix',
    run: (value) =>
      IdempotencyPlugin({ store: { type: 'redis', namespace: 'idem', keyPrefix: value } } as never),
  },
  {
    place: 'idempotency-plugin: store.store',
    run: (value) => IdempotencyPlugin({ store: { type: 'custom', store: value } } as never),
  },
  {
    place: 'idempotency-plugin: transactional.store',
    run: (value) => IdempotencyPlugin({ transactional: { store: value } } as never),
  },
  {
    place: 'idempotency-plugin: store.client',
    run: (value) =>
      IdempotencyPlugin({ store: { type: 'redis', namespace: 'idem', client: value } } as never),
  },
  // mail-plugin
  {
    place: 'mail-plugin: from',
    run: (value) => mailer().send({ to: 'to@example.com', from: value } as never),
  },
  {
    place: 'mail-plugin: interceptors',
    run: (value) => MailPlugin({ interceptors: value } as never),
  },
  {
    place: 'mail-plugin: smtp auth user',
    run: (value) =>
      MailPlugin({
        provider: 'smtp',
        options: { host: 'smtp.example', port: 587, auth: { user: value, pass: 'p' } },
      } as never),
  },
  {
    place: 'mail-plugin: subject',
    run: (value) => mailer().send({ to: 'to@example.com', subject: value } as never),
  },
  {
    place: 'mail-plugin: to',
    run: (value) => mailer().send({ to: value } as never),
  },
  {
    place: 'mail-plugin: cc',
    run: (value) => mailer().send({ to: 'to@example.com', cc: value } as never),
  },
  {
    place: 'mail-plugin: cc entry',
    run: (value) => mailer().send({ to: 'to@example.com', cc: ['a@example.com', value] } as never),
  },
  // mcp-plugin
  { place: 'mcp-plugin: options object', run: (value) => McpPlugin(value as McpPluginOptions) },
  { place: 'mcp-plugin: path', run: (value) => McpPlugin({ path: value } as McpPluginOptions) },
  { place: 'mcp-plugin: tools', run: (value) => McpPlugin({ tools: value } as McpPluginOptions) },
  {
    place: 'mcp-plugin: tool name',
    run: (value) => McpPlugin({ tools: [{ ...TOOL, name: value }] } as McpPluginOptions),
  },
  {
    place: 'mcp-plugin: tool description',
    run: (value) => McpPlugin({ tools: [{ ...TOOL, description: value }] } as McpPluginOptions),
  },
  {
    place: 'mcp-plugin: tool title',
    run: (value) => McpPlugin({ tools: [{ ...TOOL, title: value }] } as McpPluginOptions),
  },
  {
    place: 'mcp-plugin: tool route',
    run: (value) => McpPlugin({ tools: [{ ...TOOL, route: value }] } as McpPluginOptions),
  },
  {
    place: 'mcp-plugin: tool repeatable',
    run: (value) => McpPlugin({ tools: [{ ...TOOL, repeatable: value }] } as McpPluginOptions),
  },
  {
    place: 'mcp-plugin: serverInfo',
    run: (value) => McpPlugin({ serverInfo: value } as McpPluginOptions),
  },
  {
    place: 'mcp-plugin: instructions',
    run: (value) => McpPlugin({ instructions: value } as McpPluginOptions),
  },
  { place: 'mcp-plugin: legacy', run: (value) => McpPlugin({ legacy: value } as McpPluginOptions) },
  {
    place: 'mcp-plugin: maxResultBytes',
    run: (value) => McpPlugin({ maxResultBytes: value } as McpPluginOptions),
  },
  {
    place: 'mcp-plugin: timeoutMs',
    run: (value) => McpPlugin({ timeoutMs: value } as McpPluginOptions),
  },
  {
    place: 'mcp-plugin: allowedOrigins',
    run: (value) => McpPlugin({ allowedOrigins: value } as McpPluginOptions),
  },
  {
    place: 'mcp-plugin: origin',
    run: (value) => McpPlugin({ allowedOrigins: [value] } as McpPluginOptions),
  },
  // messaging-plugin
  {
    place: 'messaging-plugin: event type',
    run: (value) =>
      defineIntegrationEvent({
        type: value as string,
        version: 1,
        topic: 'orders.placed.v1',
        parse: (p) => p,
      }),
  },
  {
    place: 'messaging-plugin: event topic',
    run: (value) =>
      defineIntegrationEvent({
        type: 'orders.placed',
        version: 1,
        topic: value as string,
        parse: (p) => p,
      }),
  },
  {
    place: 'messaging-plugin: event version',
    run: (value) =>
      defineIntegrationEvent({
        type: 'orders.placed',
        version: value as number,
        topic: 'orders.placed.v1',
        parse: (p) => p,
      }),
  },
  {
    place: 'messaging-plugin: event parse',
    run: (value) =>
      defineIntegrationEvent({
        type: 'orders.placed',
        version: 1,
        topic: 'orders.placed.v1',
        parse: value as (payload: unknown) => unknown,
      }),
  },
  {
    place: 'messaging-plugin: event orderingKey',
    run: (value) =>
      defineIntegrationEvent({
        type: 'orders.placed',
        version: 1,
        topic: 'orders.placed.v1',
        parse: (p) => p,
        orderingKey: value as () => string,
      }),
  },
  {
    place: 'messaging-plugin: envelope metadata text',
    run: (value) =>
      publishIntegrationEvent(
        {} as IRuntimeServices,
        { publish: () => Promise.resolve() } as never,
        EVENT(),
        { id: '1' },
        { causationId: value as string },
      ),
  },
  {
    place: 'messaging-plugin: envelope aggregateVersion',
    run: (value) =>
      publishIntegrationEvent(
        {} as IRuntimeServices,
        { publish: () => Promise.resolve() } as never,
        EVENT(),
        { id: '1' },
        { aggregateVersion: value as number },
      ),
  },
  // metrics-plugin
  {
    place: 'metrics-plugin: metric type',
    run: (value) => new MetricsService().register('m', { type: value, help: 'h' } as never),
  },
  {
    place: 'metrics-plugin: export.otlp.intervalMs',
    run: (value) =>
      MetricsPlugin({
        export: { otlp: { endpoint: 'https://collector.example', intervalMs: value } },
      } as never),
  },
  // notification-plugin
  {
    place: 'notification-plugin: list limit',
    run: (value) => inbox().list('recipient', { limit: value as number }),
  },
  {
    place: 'notification-plugin: recipient',
    run: (value) => inbox().countUnread(value as string),
  },
  {
    place: 'notification-plugin: ids entry',
    run: (value) => inbox().markRead('recipient', ['a', value] as never),
  },
  // openapi-plugin
  {
    place: 'openapi-plugin: swagger.assets',
    run: (value) =>
      swaggerUiHtml({ specUrl: '/docs/openapi.json', title: 'API', assets: value } as never),
  },
  // sdk (texts stay value-free; the value is only read)
  {
    place: 'sdk: headers record value',
    constantText: true,
    run: (value) =>
      createClient({ baseUrl: 'https://shop.example/', headers: { 'x-a': value } } as never),
  },
  {
    place: 'sdk: headers list entry',
    constantText: true,
    run: (value) => createClient({ baseUrl: 'https://shop.example/', headers: [value] } as never),
  },
  {
    place: 'sdk: request path',
    constantText: true,
    run: (value) =>
      createClient({ baseUrl: 'https://shop.example/' } as never).request({
        path: value,
      } as never),
  },
  // sse-plugin
  {
    place: 'sse-plugin: channel name',
    run: (value) => new SseService(undefined, {} as IRuntimeServices).channel(value as string),
  },
  {
    place: 'sse-plugin: message id',
    run: (value) =>
      new SseService(undefined, {} as IRuntimeServices)
        .channel('deploys')
        .publish({ id: value, data: 'x' } as never),
  },
  {
    place: 'sse-plugin: message event',
    run: (value) =>
      new SseService(undefined, {} as IRuntimeServices)
        .channel('deploys')
        .publish({ event: value, data: 'x' } as never),
  },
  {
    place: 'sse-plugin: message retry',
    run: (value) =>
      new SseService(undefined, {} as IRuntimeServices)
        .channel('deploys')
        .publish({ retry: value, data: 'x' } as never),
  },
  // websocket-plugin
  { place: 'websocket-plugin: room name', run: (value) => new RoomRegistry().get(value as string) },
  // storage-plugin
  {
    place: 'storage-plugin: gcs maxBytes',
    run: (value) => signedUpload(value),
  },
  {
    place: 'storage-plugin: s3 maxBytes',
    run: (value) =>
      new S3Provider({ bucket: 'b' }).getSignedUploadUrl('/a.txt', {
        expiresIn: 3600,
        maxBytes: value as number,
      }) as Promise<unknown>,
  },
  {
    place: 'storage-plugin: expiresIn',
    run: (value) => signedUpload(100, { expiresIn: value }),
  },
  {
    place: 'storage-plugin: contentType',
    run: (value) => signedUpload(100, { contentType: value }),
  },
  // worker-pool-plugin
  {
    place: 'worker-pool-plugin: taskTimeoutMs',
    run: (value) => WorkerPoolPlugin({ taskTimeoutMs: value } as never),
  },
];

/** Places that take a list or a record of values; `run` puts the whole one there. */
const listRows: readonly { readonly place: string; readonly run: (list: unknown[]) => unknown }[] =
  [
    {
      place: 'common: publish options header values',
      run: ([a, b]) => parsePublishOptions({ headers: { a, b } }),
    },
    {
      place: 'common: transfer list entries',
      run: (list) => assertTransferList(list, 'transfer'),
    },
    {
      place: 'auth-plugin: strategies',
      run: (list) => AuthPlugin({ strategies: list } as never),
    },
    {
      place: 'database-plugin: select',
      run: (list) => repository().findAll({ select: list } as never),
    },
    {
      place: 'database-plugin: where',
      run: ([a, b]) => repository().findAll({ where: { a, b } } as never),
    },
    {
      place: 'database-plugin: orderBy',
      run: ([a, b]) => repository().findAll({ orderBy: { a, b } } as never),
    },
    {
      place: 'database-plugin: filter group',
      run: (list) => repository().findAll({ filter: { type: 'and', filters: list } } as never),
    },
    {
      place: 'database-plugin: filter group values',
      run: (list) =>
        repository().findAll({
          filter: {
            type: 'and',
            filters: list.map((value) => ({
              type: 'comparison',
              field: 'id',
              operator: 'eq',
              value,
            })),
          },
        } as never),
    },
    {
      place: 'database-plugin: filter built by a class',
      run: (list) => {
        class Listed {
          type = 'comparison';
          field = 'id';
          operator = 'in';
          value = list;
        }
        return repository().findAll({ filter: new Listed() } as never);
      },
    },
    {
      place: "database-plugin: 'in' filter",
      run: (list) =>
        repository().findAll({
          filter: { type: 'comparison', field: 'id', operator: 'in', value: list },
        } as never),
    },
    {
      place: 'database-plugin: filter path',
      run: (list) =>
        repository().findAll({
          filter: { type: 'comparison', field: list, operator: 'eq', value: 1 },
        } as never),
    },
    {
      place: 'database-plugin: tenant filter values',
      run: ([a, b]) => tenantStore().find('t', 'items', { a, b } as never),
    },
    {
      place: 'feature-flags-plugin: flags users',
      run: (list) => new ConfigProvider({ flag: { enabled: true, users: list } } as never),
    },
    {
      place: 'idempotency-plugin: replayHeaders',
      run: (list) => idempotent({ replayHeaders: list } as never),
    },
    {
      place: 'idempotency-plugin: topics',
      run: (list) => idempotentIngress({ topics: list } as never),
    },
    {
      place: 'mail-plugin: to',
      run: (list) => mailer().send({ to: list, subject: 's', text: 't' } as never),
    },
    {
      place: 'mail-plugin: attachments',
      run: (list) =>
        mailer().send({
          to: 'to@example.com',
          subject: 's',
          text: 't',
          attachments: list,
        } as never),
    },
    {
      place: 'mail-plugin: attachment contents',
      run: (list) =>
        mailer().send({
          to: 'to@example.com',
          subject: 's',
          text: 't',
          attachments: list.map((content) => ({ filename: 'a.txt', content })),
        } as never),
    },
    {
      place: 'mail-plugin: interceptors entries',
      run: (list) => MailPlugin({ interceptors: list } as never),
    },
    { place: 'mcp-plugin: tools', run: (list) => McpPlugin({ tools: list } as never) },
    {
      place: 'mcp-plugin: allowedOrigins',
      run: (list) => McpPlugin({ allowedOrigins: list } as never),
    },
    {
      place: 'notification-plugin: ids',
      run: (list) => inbox().markRead('user-1', list as string[]),
    },
    {
      place: 'sdk: headers list',
      run: (list) => createClient({ baseUrl: 'https://shop.example/', headers: list } as never),
    },
    {
      place: 'sdk: headers record',
      run: ([a, b]) =>
        createClient({ baseUrl: 'https://shop.example/', headers: { a, b } } as never),
    },
    {
      place: 'sdk: headers record list',
      run: (list) =>
        createClient({ baseUrl: 'https://shop.example/', headers: { a: list } } as never),
    },
    {
      place: 'sdk: headers after an invalid name',
      run: ([a, b]) =>
        createClient({ baseUrl: 'https://shop.example/', headers: { 'a b': 'x', a, b } } as never),
    },
    {
      place: 'sdk: headers held by a class instance',
      run: ([a, b]) => {
        class Held {
          a = a;
          b = b;
        }
        return createClient({ baseUrl: 'https://api.example' }).request({
          method: 'GET',
          path: 'items',
          headers: new Held(),
        } as never);
      },
    },
    {
      place: 'sdk: headers read from getters',
      run: ([a, b]) =>
        createClient({
          baseUrl: 'https://api.example',
          headers: {
            get a() {
              return a;
            },
            get b() {
              return b;
            },
          },
        } as never),
    },
    {
      place: 'mail-plugin: two recipient fields',
      run: ([a, b]) => mailer().send({ to: [a], cc: [b] } as never),
    },
    {
      place: 'database-plugin: record key',
      run: ([a, b]) => repository().findById({ a, b } as never),
    },
    {
      place: 'auth-plugin: strategy built by a class',
      run: ([a, b]) => {
        class Strategy {
          name = a;
          authenticate = b;
        }
        return AuthPlugin({ strategies: [new Strategy()] } as never);
      },
    },
  ];

/** Runs a refusal with `count` promises that fail 5 ms later, and reports what happened. */
async function refuse(count: number, run: (late: unknown[]) => unknown) {
  const unhandled = vi.fn();
  process.on('unhandledRejection', unhandled);
  const late = Array.from(
    { length: count },
    () =>
      new Promise((_resolve, reject) => {
        setTimeout(() => reject(new Error('late')), 5);
      }),
  );
  try {
    // A synchronous throw and a rejection both arrive here.
    const refusal = await Promise.resolve()
      .then(() => run(late))
      .then(
        () => null,
        (error: unknown) => error,
      );
    // Nothing here handles the promises: only the refused place may. A failure
    // nobody observed is reported as unhandled within this wait.
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
    return { refusal, unhandled };
  } finally {
    process.off('unhandledRejection', unhandled);
  }
}

it.each(rows)('names a refused promise at $place and reads its failure', async (row) => {
  const { refusal, unhandled } = await refuse(1, ([late]) => row.run(late));
  expect(refusal).toBeInstanceOf(Error);
  if (row.constantText !== true) expect((refusal as Error).message).toContain('a promise');
  expect(unhandled).not.toHaveBeenCalled();
});

it.each(listRows)('reads the failure of every promise in a refused list at $place', async (row) => {
  const { refusal, unhandled } = await refuse(2, row.run);
  expect(refusal).toBeInstanceOf(Error);
  // The `sdk` texts stay value-free and name no kind.
  if (!row.place.startsWith('sdk')) expect((refusal as Error).message).toContain('a promise');
  expect(unhandled).not.toHaveBeenCalled();
});

const broker = (): InMemoryBroker =>
  new InMemoryBroker(
    { now: () => 0, uuid: () => 'm-1' } as never,
    { serialize: () => '', deserialize: () => null } as never,
  );

/** Two wrong values in one call: the refusal names one and reads the failures of both. */
const pluginRows: readonly {
  readonly place: string;
  readonly run: (late: unknown[]) => unknown;
}[] = [
  { place: 'cqrs-plugin: behaviors', run: (behaviors) => CqrsPlugin({ behaviors } as never) },
  {
    place: 'cqrs-plugin: a list and an entry',
    run: ([a, b]) => CqrsPlugin({ behaviors: a, commandHandlers: [b] } as never),
  },
  {
    place: 'scheduler-plugin: job entries, at the start',
    run: (jobs) =>
      createApplication({
        plugins: [RuntimePlugin(), SchedulerPlugin({ jobs } as never)],
      }).start(),
  },
  {
    place: 'cqrs-plugin: handlers of both lists',
    run: ([a, b]) => CqrsPlugin({ commandHandlers: [a], queryHandlers: [b] } as never),
  },
  { place: 'queue-plugin: processors', run: (list) => QueuePlugin({ processors: list } as never) },
  { place: 'queue-plugin: behaviors', run: (list) => QueuePlugin({ behaviors: list } as never) },
  {
    place: 'queue-plugin: two times',
    run: ([a, b]) => QueuePlugin({ retryDelayMs: a, drainTimeoutMs: b } as never),
  },
  {
    place: 'scheduler-plugin: jobs and zone',
    run: ([a, b]) => SchedulerPlugin({ jobs: a, timeZone: b } as never),
  },
  {
    place: 'scheduler-plugin: jobs and behaviors',
    run: ([a, b]) => SchedulerPlugin({ jobs: a, behaviors: b } as never),
  },
  {
    place: 'scheduler-plugin: behaviors',
    run: (list) => SchedulerPlugin({ behaviors: list } as never),
  },
  {
    place: 'messaging-plugin: subscriptions',
    run: (list) => MessagingPlugin({ subscriptions: list } as never),
  },
  {
    place: 'messaging-plugin: drain time and behaviors',
    run: ([a, b]) => MessagingPlugin({ drainTimeoutMs: a, behaviors: b } as never),
  },
  {
    place: 'messaging-plugin: subscribe options',
    run: ([a, b]) => broker().subscribe('t', () => undefined, { queue: a, fanOut: b } as never),
  },
];

it.each(pluginRows)('reads the failure of both promises refused at $place', async (row) => {
  const { refusal, unhandled } = await refuse(2, row.run);
  expect(refusal).toBeInstanceOf(Error);
  expect(unhandled).not.toHaveBeenCalled();
});

/** Calls on the running services; each gets otherwise correct arguments. */
const callRows: readonly {
  readonly place: string;
  /** How many promises the call takes; two when left out. */
  readonly count?: number;
  readonly run: (services: { queue: IQueue; scheduler: IScheduler }, late: unknown[]) => unknown;
}[] = [
  ...[
    ['delay and timeout', (a: unknown, b: unknown) => ({ delayMs: a, timeoutMs: b })],
    ['timeout and priority', (a: unknown, b: unknown) => ({ timeoutMs: a, priority: b })],
    ['priority and an unread option', (a: unknown, b: unknown) => ({ priority: a, other: b })],
    ['headers list', (a: unknown, b: unknown) => ({ headers: [a, b] })],
    ['headers with a bad name', (a: unknown, b: unknown) => ({ headers: { a, b, ' c': 'x' } })],
    [
      'headers beside bad attempts',
      (a: unknown, b: unknown) => ({ maxAttempts: 0, headers: { a, b } }),
    ],
    [
      'headers that hold promises deeper',
      (a: unknown, b: unknown) => ({ headers: { c: { a, b } } }),
    ],
  ].map(([option, options]) => ({
    place: `queue add: ${option as string}`,
    run: ({ queue }: { queue: IQueue }, [a, b]: unknown[]) =>
      queue.add('j', {}, (options as (a: unknown, b: unknown) => never)(a, b)),
  })),
  {
    place: 'queue add: a list as options',
    run: ({ queue }, late) => queue.add('j', {}, late as never),
  },
  {
    place: 'queue add: options beside a bad name',
    run: ({ queue }, [a, b]) => queue.add('', {}, { delayMs: a, priority: b } as never),
  },
  {
    place: 'queue process: options beside a bad name',
    run: ({ queue }, [a, b]) => queue.process('', a as never, { timeoutMs: b } as never),
  },
  {
    place: 'queue addRecurring: options beside bad data',
    run: ({ queue }, [a, b]) =>
      queue.addRecurring('j', undefined, { cron: '* * * * *', x: a, y: b } as never),
  },
  {
    place: 'scheduler every: interval and data',
    run: ({ scheduler }, [a, b]) =>
      scheduler.every('j', a as number, () => undefined, { data: b } as never),
  },
  {
    place: 'scheduler delay: delay and data',
    run: ({ scheduler }, [a, b]) =>
      scheduler.delay('j', a as number, () => undefined, { data: b } as never),
  },
  {
    place: 'queue addRecurring: id and cron',
    run: ({ queue }, [a, b]) => queue.addRecurring('j', {}, { id: a, cron: b } as never),
  },
  {
    place: 'queue process: two options',
    run: ({ queue }, [a, b]) =>
      queue.process('j', () => undefined, { timeoutMs: a, limiter: b } as never),
  },
  {
    place: 'queue process: limiter values',
    run: ({ queue }, [a, b]) =>
      queue.process('j', () => undefined, { limiter: { max: a, durationMs: b } } as never),
  },
  {
    place: 'scheduler cron: expression and zone',
    run: ({ scheduler }, [a, b]) =>
      scheduler.cron('j', a as string, () => undefined, { timeZone: b } as never),
  },
  {
    place: 'scheduler every: interval and handler',
    run: ({ scheduler }, [a, b]) => scheduler.every('j', a as number, b as never),
  },
  {
    place: 'scheduler every: interval',
    count: 1,
    run: ({ scheduler }, [a]) => scheduler.every('j', a as number, () => undefined),
  },
  {
    place: 'scheduler delay: delay',
    count: 1,
    run: ({ scheduler }, [a]) => scheduler.delay('j', a as number, () => undefined),
  },
  {
    place: 'scheduler delay: retry',
    run: ({ scheduler }, [a, b]) =>
      scheduler.delay('j', 1, () => undefined, { retry: { delay: a, limit: b } } as never),
  },
];

it.each(callRows)('reads the failures of the promises refused by $place', async (row) => {
  const app = createApplication({ plugins: [RuntimePlugin(), QueuePlugin(), SchedulerPlugin()] });
  await app.start();
  try {
    const queue = app.services.get(CAPABILITIES.QUEUE);
    const scheduler = app.services.get(CAPABILITIES.SCHEDULER);
    const { refusal, unhandled } = await refuse(row.count ?? 2, (late) =>
      row.run({ queue, scheduler }, late),
    );
    expect(refusal).toBeInstanceOf(Error);
    expect(unhandled).not.toHaveBeenCalled();
  } finally {
    await app.stop();
  }
});
