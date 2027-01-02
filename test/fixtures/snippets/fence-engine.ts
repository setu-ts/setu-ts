/**
 * Shared fence-classification and compilation engine for the M38 guide-fence
 * and decorator-fence compilers.
 *
 * The prior guide-fence compiler classified a fence as `exclude` whenever it
 * referenced a "fragment global" (`app`, `ctx`, `RuntimePlugin`, …) with NO
 * mechanical validation of the block's own `@setu-ts/` API calls. A controlled
 * break proved the gate stayed green over a provably-broken copyable Setu-TS
 * block (adding `NONEXISTENT_BROKEN_OPTION` to `CloudflarePlugin(...)` kept the
 * classification `exclude` while glue-compile failed). This engine replaces
 * that false-green rule with an enforceable compilation policy.
 *
 * Every TypeScript/TSX fence across the curated guides receives exactly ONE
 * explicit classification:
 *
 *   - **compile-complete** — standalone Setu-TS code, extracted and
 *     checked through the TypeScript compiler API directly.
 *   - **compile-fragment** — a Setu-TS fragment compiled using a deterministic,
 *     committed prelude that supplies only surrounding declarations/types and
 *     never masks API errors. The prelude imports real exported types and uses
 *     minimal `declare const`/`declare class` for runtime values and app-
 *     defined names the fence assumes but does not itself declare.
 *   - **external-source** — a NestJS/Fastify/Cloudflare platform source-side
 *     example, accepted only under an explicit labelled heading and a checked
 *     import/source policy (it must NOT import `@setu-ts/`).
 *   - **non-runnable-pseudocode** — allowed only when nearby prose labels it
 *     pseudocode and a committed allow-list records the exact guide/fence
 *     line/heading/reason.
 *
 * No fence importing `@setu-ts/` may be external-source or
 * non-runnable-pseudocode (except a narrowly justified, explicitly labelled
 * comparison); it must be compile-complete or compile-fragment. The
 * controlled mutation adding `NONEXISTENT_BROKEN_OPTION` to a compile-fragment
 * CloudflarePlugin block makes the gate fail.
 *
 * The engine reuses [`scanFences`](../../scripts/check-docs.ts) so fence
 * tracking is CommonMark-faithful, and compiles from a committed-only clean
 * checkout (the snippet import map at `test/fixtures/snippets/tsconfig.json`).
 *
 * @module
 */

import ts from 'typescript';
import { Worker } from 'node:worker_threads';
import { resolve } from 'node:path';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { scanFences } from '../../../scripts/check-docs.ts';

/**
 * Language aliases that map to TypeScript for compilation purposes.
 *
 * `jsx` is here to match {@linkcode fenceExtension}, which already writes one
 * as `.tsx`. While the two disagreed a `jsx`-fenced example was classified
 * non-TypeScript and filtered out BEFORE the extension was chosen, so it would
 * have been skipped by every fence compiler and by the forbidden-API scan. No
 * such fence exists today; the inconsistency is removed so none can appear
 * unchecked.
 */
export const TS_ALIASES = new Set(['typescript', 'ts', 'tsx', 'jsx']);

/**
 * The file extension a fence must be written to before the compiler sees it.
 *
 * `.tsx` for a JSX fence, `.ts` otherwise. Load-bearing rather than cosmetic:
 * The compiler decides whether to parse JSX from the extension, so a fence carrying
 * real JSX written to `.ts` dies with `SyntaxError: Expected ',', got '.'`
 * before type-checking begins. Both fence compilers hardcoded `.ts`, which
 * held only because every `tsx` fence in the corpus happened to contain no JSX
 * — the `html` tagged template parses as ordinary TypeScript. The first real
 * JSX example (M92's views, v0.6.0) is what surfaced it.
 *
 * One function so the guide and package-README compilers cannot disagree about
 * which fences are checkable.
 *
 * @param lang - The fence's info string, e.g. `tsx`
 * @returns `'tsx'` or `'ts'`
 */
export function fenceExtension(lang: string): 'ts' | 'tsx' {
  return lang === 'tsx' || lang === 'jsx' ? 'tsx' : 'ts';
}

/** The curated guides whose copyable fences must compile or be classified. */
export const GUIDES = [
  'docs/getting-started.md',
  'docs/tutorial.md',
  'docs/programmatic-api.md',
  'docs/custom-plugins.md',
  'docs/cli-scaffolding.md',
  'docs/cli-workspaces.md',
  'docs/cli-build.md',
  'docs/plugin-architecture.md',
  'docs/how-it-fits-together.md',
  'docs/examples.md',
  'docs/decorators.md',
  'docs/mvc.md',
  'docs/migration-fastify.md',
  'docs/migration-nestjs.md',
  'docs/runtime-deployment.md',
  'docs/authorization.md',
  'docs/webhooks.md',
  'docs/outbound-requests.md',
  'docs/durable-runs.md',
  'docs/database-transactions.md',
  'docs/database-backends.md',
  'docs/database-stores.md',
  'docs/messaging-brokers.md',
  'docs/messaging-reliability.md',
  'docs/auth-sign-in.md',
  'docs/auth-tokens.md',
  'docs/auth-limits-events.md',
  // The team-management recipe; every TypeScript fence compiles.
  'docs/team-management.md',
  'docs/ai.md',
  'docs/mcp.md',
  'docs/retrieval.md',
  'docs/pages.md',
  'docs/cli-generate.md',
] as const;

/** The committed snippet compiler configuration used for all fence compilation. */
export const SNIPPET_CONFIG = 'test/fixtures/snippets/tsconfig.json';

/** How a TypeScript or TSX fence is verified. */
export type Classification =
  | 'compile-complete'
  | 'compile-fragment'
  | 'compile-in-project'
  | 'external-source'
  | 'non-runnable-pseudocode';

/** The classification of a non-TypeScript fence (not subject to compilation). */
export type SkipClassification = 'skip';

/** Any classification outcome, including skip for non-TS fences. */
export type AnyClassification = Classification | SkipClassification;

/**
 * A fenced code block extracted from a guide, with its opening line, nearest
 * heading, language, and body.
 */
export interface Fence {
  readonly guide: string;
  readonly index: number;
  readonly line: number;
  readonly heading: string;
  readonly lang: string;
  readonly code: string;
}

/**
 * The result of classifying a fence: its kind, a human-readable reason, and —
 * for compile-fragment fences — the identifier of the deterministic prelude
 * that wraps it.
 */
export interface ClassifiedFence {
  readonly fence: Fence;
  readonly kind: AnyClassification;
  readonly reason: string;
  readonly wrapperId: string | null;
}

/**
 * Identifiers a fence may reference that are NOT imported and NOT built-in —
 * the markers of a fragment that assumes an outer module context. A guide's
 * "Logger Plugin" block writes `app.register(LoggerPlugin())` after a single
 * `import { LoggerPlugin } ...` line, expecting the `app` from an earlier
 * block to still be in scope; a testing block uses `describe`/`it`/`expect`
 * without importing them.
 *
 * IMPORTANT: a reference to a fragment global no longer auto-excludes a fence.
 * It selects the compile-fragment classification, which compiles the block
 * WITH a deterministic prelude supplying the surrounding scope. A broken
 * `@setu-ts/` API call inside the block still fails compilation.
 *
 * Setu-TS type names that interface-sketch blocks reference without importing
 * are listed too: a block whose body is `interface RouteHandlerContext { … }`
 * documents a shape and needs the real type imported by the prelude to compile.
 */
export const FRAGMENT_GLOBALS = new Set([
  // Runtime/application globals assumed from an earlier block.
  'app',
  'ctx',
  'createApplication',
  'inject',
  'createTestApp',
  // M34b: every scaffolded project exports `createApp()` from its
  // `setu.config.ts`, so a testing example names it without importing it.
  'createApp',
  'platform',
  'content',
  // Test-harness globals a guide block uses without importing.
  'describe',
  'it',
  'expect',
  'beforeEach',
  'afterEach',
  'beforeAll',
  'afterAll',
  // Plugin factories referenced without their import line.
  'RuntimePlugin',
  'LoggerPlugin',
  'ConfigPlugin',
  'DatabasePlugin',
  'AuthPlugin',
  'SsePlugin',
  'GrpcPlugin',
  'GraphqlPlugin',
  'MyPlugin',
  'users',
  'db',
  'database',
  'discovery',
  'env',
  'logger',
  'resilience',
  'loadProfile',
  'dispatchAfterSave',
  'tokenStore',
  'vaultToken',
  'cosmosKey',
  'betaHandler',
  'myGet',
  'api',
  'User',
  'isGetUserByIdError',
  'CreateUserCommand',
  'mockMyService',
  // Illustrative placeholders in the grpc-plugin and graphql-plugin READMEs.
  'MyServiceDescriptor',
  'MyServiceImpl',
  'myInterceptor',
  'isValid',
  'userFor',
  'tickStream',
  'typeDefs',
  'resolvers',
  'metrics',
  'reportUsage',
  // Plugin factories and accessors README fragments reference without their
  // import line (M70n folded these READMEs into this gate).
  'SessionPlugin',
  'WebSocketPlugin',
  'RealtimeBackplanePlugin',
  'StaticPlugin',
  'AuditPlugin',
  'DecoratorPlugin',
  'ResiliencePlugin',
  'ReactRouterPlugin',
  'createRestApp',
  'createMicroserviceApp',
  'createFullStackApp',
  'Injectable',
  'Inject',
  'getSession',
  'getCsrfToken',
  // Illustrative placeholders in those same READMEs.
  'ws',
  'sse',
  'runtime',
  'config',
  'jwt',
  'mySecret',
  'principal',
  'currentUser',
  'externalApi',
  'apiKeyService',
  'userService',
  'sessionContext',
  'prismaClient',
  'myOwnStore',
  'secret',
  'newSecret',
  'oldSecret',
  'user',
  'handlers',
  'client',
  'subscriber',
  'myDbClient',
  // Setu-TS type names interface-sketch blocks reference without importing.
  'IRequest',
  'IResponse',
  'IRequestContext',
  'IRuntimeServices',
  'IServiceRegistry',
  'RuntimePlatform',
  'HandlerResult',
  'ResponseSnapshot',
  'IFileSystem',
  'IWorkerHost',
  'IDnsResolver',
  'ICacheService',
  'IDatabaseService',
  'IMessageBroker',
  'ICqrsFacade',
  'IPrincipal',
  'ILogger',
  'IMetadataStore',
  'IMiddlewareApi',
  'IContainer',
  'IApplication',
  'RouteHandler',
  'IResilienceService',
  'IMailer',
  'IServiceDiscovery',
  'StructuralSchema',
  'IKernelApplication',
  'IPlugin',
  'IPluginContext',
  'IConfig',
  'MiddlewareFunction',
  'ICacheStore',
  // Migration-guide source-side class names assumed from the NestJS side.
  'UserService',
  'CreateUserDto',
  // App-defined names used in guide fragments (must match APP_DECLARATIONS keys).
  'MyService',
  'MyPluginOptions',
  'CachePluginOptions',
  'IMyService',
  'IValidator',
  'MyValidator',
  'handler',
  'data',
  'UserRepository',
  'verifyToken',
  'loggerMiddleware',
  'CustomLoggerPlugin',
  'myMiddleware',
  'defaultConfig',
  'readableStream',
  'userRepository',
  'createCache',
  // Cloudflare README app-defined names (must match APP_DECLARATIONS keys).
  'waitUntil',
  'Settings',
  'loadSettings',
  'recordCacheMiss',
  'listCatalog',
  'mailer',
  // Database README app-defined names (must match APP_DECLARATIONS keys).
  'drizzleDb',
  'newUser',
  'drizzleDatabase',
  'drizzleTables',
  // A type a README names in a cast without importing it.
  'IDurableObjectNamespace',
]);

/**
 * The Setu-TS type-only exports the prelude may import to satisfy an
 * unimported type reference. Each entry maps a fragment-global type name to
 * the `@setu-ts/` package that exports it. The prelude imports these as
 * `import type { … }` so they never produce runtime code and never mask a bad
 * option name (a wrong object-literal property still fails).
 */
const TYPE_EXPORTS: Readonly<Record<string, string>> = {
  IRequest: '@setu-ts/common',
  IResponse: '@setu-ts/common',
  IRequestContext: '@setu-ts/common',
  IRuntimeServices: '@setu-ts/common',
  IServiceRegistry: '@setu-ts/common',
  IApplication: '@setu-ts/common',
  IMailer: '@setu-ts/common',
  IServiceDiscovery: '@setu-ts/common',
  StructuralSchema: '@setu-ts/config-plugin',
  RuntimePlatform: '@setu-ts/common',
  HandlerResult: '@setu-ts/common',
  ResolverMap: '@setu-ts/graphql-plugin',
  GrpcServiceDefinition: '@setu-ts/common',
  ResponseSnapshot: '@setu-ts/common',
  IFileSystem: '@setu-ts/common',
  IWorkerHost: '@setu-ts/common',
  IDnsResolver: '@setu-ts/common',
  IMessageBroker: '@setu-ts/common',
  ICqrsFacade: '@setu-ts/common',
  IPrincipal: '@setu-ts/common',
  ILogger: '@setu-ts/common',
  IMetadataStore: '@setu-ts/common',
  IContainer: '@setu-ts/common',
  IPlugin: '@setu-ts/common',
  IPluginContext: '@setu-ts/common',
  IConfig: '@setu-ts/common',
  MiddlewareFunction: '@setu-ts/common',
  ICacheStore: '@setu-ts/common',
  RouteHandler: '@setu-ts/common',
  IMiddlewareApi: '@setu-ts/common',
  IHealthApi: '@setu-ts/common',
  IMetricsApi: '@setu-ts/common',
  HealthCheckResult: '@setu-ts/common',
  ICounter: '@setu-ts/common',
  IGauge: '@setu-ts/common',
  IMetricsService: '@setu-ts/common',
  TimerHandle: '@setu-ts/common',
  IHistogram: '@setu-ts/common',
  IMetric: '@setu-ts/common',
  IKernelApplication: '@setu-ts/kernel',
  IRouterApi: '@setu-ts/common',
  ILifecycleApi: '@setu-ts/common',
  ICliApi: '@setu-ts/common',
  IEnvironmentApi: '@setu-ts/common',
  IOpenApiApi: '@setu-ts/common',
  IDecoratorApi: '@setu-ts/common',
  StartOptions: '@setu-ts/common',
  RegisterOptions: '@setu-ts/common',
  HealthIndicatorFn: '@setu-ts/common',
  MockPluginOptions: '@setu-ts/testing',
  IDatabaseService: '@setu-ts/database-plugin',
  IRepository: '@setu-ts/database-plugin',
  HttpMethod: '@setu-ts/common',
  ITenant: '@setu-ts/common',
  FormBody: '@setu-ts/common',
  IAuthService: '@setu-ts/common',
  IAuthorizationService: '@setu-ts/common',
  IAuditLogger: '@setu-ts/common',
  IJwtService: '@setu-ts/common',
  IResilienceService: '@setu-ts/common',
  ISession: '@setu-ts/common',
  ISseService: '@setu-ts/common',
  IWebSocketService: '@setu-ts/common',
  RouterContextKey: '@setu-ts/react-router-plugin',
  RouterLoadContext: '@setu-ts/react-router-plugin',
  IAuditDbClient: '@setu-ts/audit-plugin',
  IRedisBackplaneClient: '@setu-ts/realtime-backplane-plugin',
  WebSocketHandlers: '@setu-ts/common',
  ISessionStore: '@setu-ts/common',
  ID1Database: '@setu-ts/cloudflare-plugin',
  IDurableObjectNamespace: '@setu-ts/cloudflare-plugin',
  DrizzleDatabaseIdentity: '@setu-ts/database-plugin',
};

/**
 * Type names that fences reference as unimported documentation shorthand but
 * that are NOT exported from any `@setu-ts/` package. `ServiceRegistry` is only
 * an `IServiceRegistry` interface — the class is not a public export.
 *
 * `ICacheStore` is a REAL export from `@setu-ts/common` and lives in TYPE_EXPORTS.
 * `IDatabaseService` is a REAL export from `@setu-ts/database-plugin` and also
 * lives in TYPE_EXPORTS. The prelude imports them from their real packages so
 * guide fences are checked against the actual contracts.
 *
 * Only genuinely application-owned names (ServiceRegistry) remain as local
 * declarations here, and they must not shadow or widen framework-owned APIs.
 */
/**
 * Plugin factories the prelude may import when a fragment references them
 * without their import line. Each maps a factory name to its package. The
 * prelude imports these as values so a `RuntimePlugin()` call type-checks.
 */
const VALUE_EXPORTS: Readonly<Record<string, string>> = {
  RuntimePlugin: '@setu-ts/runtime',
  // Public factories and functions a README names without an import line.
  // Real exports, verified against each package's barrel — declaring fakes
  // here would let a renamed export keep passing.
  createClient: '@setu-ts/sdk',
  SecretsPlugin: '@setu-ts/secrets-plugin',
  OpenApiPlugin: '@setu-ts/openapi-plugin',
  CloudflarePlugin: '@setu-ts/cloudflare-plugin',
  createMessagingHandler: '@setu-ts/cloudflare-plugin',
  ServiceDiscoveryPlugin: '@setu-ts/service-discovery-plugin',
  createDrizzleDatabase: '@setu-ts/database-plugin',
  Controller: '@setu-ts/decorator-plugin',
  requireAuth: '@setu-ts/auth-plugin',
  PLUGIN_PRIORITY: '@setu-ts/common',
  LoggerPlugin: '@setu-ts/logger-plugin',
  ConfigPlugin: '@setu-ts/config-plugin',
  DatabasePlugin: '@setu-ts/database-plugin',
  AuthPlugin: '@setu-ts/auth-plugin',
  SsePlugin: '@setu-ts/sse-plugin',
  ValidationPlugin: '@setu-ts/validation-plugin',
  GrpcPlugin: '@setu-ts/grpc-plugin',
  GraphqlPlugin: '@setu-ts/graphql-plugin',
  SessionPlugin: '@setu-ts/session-plugin',
  WebSocketPlugin: '@setu-ts/websocket-plugin',
  RealtimeBackplanePlugin: '@setu-ts/realtime-backplane-plugin',
  StaticPlugin: '@setu-ts/static-plugin',
  AuditPlugin: '@setu-ts/audit-plugin',
  DecoratorPlugin: '@setu-ts/decorator-plugin',
  ResiliencePlugin: '@setu-ts/resilience-plugin',
  ReactRouterPlugin: '@setu-ts/react-router-plugin',
  Injectable: '@setu-ts/decorator-plugin',
  Inject: '@setu-ts/decorator-plugin',
  getSession: '@setu-ts/session-plugin',
  getCsrfToken: '@setu-ts/session-plugin',
  createRestApp: '@setu-ts/rest-starter',
  createMicroserviceApp: '@setu-ts/microservice-starter',
  createFullStackApp: '@setu-ts/full-stack-starter',
  CAPABILITIES: '@setu-ts/common',
  createApplication: '@setu-ts/kernel',
  createTestApp: '@setu-ts/testing',
  inject: '@setu-ts/testing',
  createMockPlugin: '@setu-ts/testing',
  fakeMailer: '@setu-ts/testing',
};

/**
 * App-defined names a fragment may assume without defining them. The prelude
 * declares these as `declare class`/`declare const`/`declare function` so the
 * block compiles, but ONLY when the fence body does NOT itself declare the
 * name (to avoid duplicate-declaration errors that could mask a real defect).
 * These are deliberately narrow: the real shape is unknown to the prelude, so
 * the declaration is the minimum the block's usage requires.
 */
const APP_DECLARATIONS: Readonly<Record<string, string>> = {
  UserService:
    'declare class UserService { findAll(): Promise<{ id: string; name: string }[]>; findById(id: string): Promise<{ id: string; name: string } | null>; create(dto: unknown): Promise<{ id: string }> }',
  CreateUserDto: 'declare class CreateUserDto {}',
  MyPlugin: 'declare function MyPlugin(options: unknown): IPlugin',
  metrics: 'declare const metrics: IMetricsService',
  // M34b: every scaffolded project exports this from `setu.config.ts`. It
  // deliberately does NOT start the application — the CLI imports it to find
  // plugin commands — so a testing example holds an unstarted one.
  createApp: 'declare function createApp(): IKernelApplication',
  // Illustrative placeholders a README names to keep an example short. Typed
  // against the real contract wherever one exists, so a declaration cannot
  // mask a genuine mismatch in the surrounding call.
  users: 'declare const users: { find(id: string): Promise<unknown> }',
  db: 'declare const db: IDatabaseService',
  database: 'declare const database: IDatabaseService',
  discovery: 'declare const discovery: IServiceDiscovery',
  env: 'declare const env: Record<string, unknown>',
  logger: 'declare const logger: ILogger',
  resilience: 'declare const resilience: IResilienceService',
  loadProfile: 'declare function loadProfile(id: string): Promise<unknown>',
  dispatchAfterSave:
    'declare function dispatchAfterSave(events: readonly unknown[]): Promise<void>',
  // The README's own comment calls this an "async provider", and
  // `createBearerAuthInterceptor` takes `() => Promise<string>`.
  tokenStore: 'declare const tokenStore: { get(): Promise<string> }',
  vaultToken: 'declare const vaultToken: string',
  cosmosKey: 'declare const cosmosKey: string',
  betaHandler: 'declare const betaHandler: RouteHandler',
  myGet: 'declare const myGet: (name: string) => Promise<{ SecretString?: string }>',
  // The SDK's GENERATED client and its per-operation guard: named by the
  // codegen docs, with nothing in this repository to type them against, so
  // the declaration is deliberately loose. What those fences assert is the
  // emitted SHAPE, which the committed codegen fixtures type-check for real.
  api: 'declare const api: Record<string, (...args: readonly unknown[]) => Promise<unknown>>',
  isGetUserByIdError:
    'declare function isGetUserByIdError(e: unknown): e is { status: number; body: { code: string } }',
  // `email`, `active`, `age` and `createdAt` are optional so the database
  // README's `create({ email })` / `update(id, { active })` type-check against
  // `Partial<User>`, and so its query examples and the backends guide's can
  // filter by `active` and sort by `age` or `createdAt`: the query options name
  // only fields of the entity type. They are absent in every other README's
  // use of `User`, so the widening is backward-compatible.
  User: 'declare type User = { readonly id: string; readonly name: string; email?: string; active?: boolean; age?: number; createdAt?: Date }',
  CreateUserCommand:
    'declare class CreateUserCommand { constructor(name: string); readonly name: string }',
  mockMyService: 'declare const mockMyService: { findAll(): Promise<unknown[]> }',
  MyServiceDescriptor: 'declare const MyServiceDescriptor: GrpcServiceDefinition',
  MyServiceImpl: 'declare const MyServiceImpl: Record<string, unknown>',
  myInterceptor: 'declare const myInterceptor: unknown',
  isValid: 'declare function isValid(token: unknown): boolean',
  userFor: 'declare function userFor(token: unknown): unknown',
  tickStream: 'declare function tickStream(): AsyncIterable<{ tick: number }>',
  typeDefs: 'declare const typeDefs: string',
  resolvers: 'declare const resolvers: ResolverMap',
  reportUsage: 'declare function reportUsage(value: string | null): Promise<void>',
  MyService: 'declare class MyService { doSomething(): void }',
  MyPluginOptions: 'declare type MyPluginOptions = Record<string, unknown>',
  CachePluginOptions: 'declare type CachePluginOptions = Record<string, unknown>',
  IMyService: 'declare type IMyService = { doSomething(): void }',
  IValidator: 'declare type IValidator = { validate(data: unknown): unknown }',
  MyValidator: 'declare class MyValidator { validate(data: unknown): unknown }',
  handler:
    'declare const handler: (ctx: IRequestContext) => HandlerResult | Promise<HandlerResult>',
  data: 'declare const data: unknown',
  runtime: 'declare const runtime: IRuntimeServices',
  config: 'declare const config: { get<T>(key: string): T }',
  jwt: 'declare const jwt: IJwtService',
  mySecret: 'declare const mySecret: string',
  principal: 'declare const principal: IPrincipal',
  currentUser: 'declare const currentUser: { id: string }',
  externalApi: 'declare const externalApi: { call(): Promise<unknown> }',
  apiKeyService:
    'declare const apiKeyService: { validate(key: string): Promise<IPrincipal | null> }',
  userService:
    'declare const userService: { checkPassword(identifier: string, secret: string): Promise<IPrincipal | null> }',
  sse: 'declare const sse: ISseService',
  ws: 'declare const ws: IWebSocketService',
  sessionContext: 'declare const sessionContext: RouterContextKey<ISession>',
  prismaClient: 'declare const prismaClient: unknown',
  secret: 'declare const secret: string',
  newSecret: 'declare const newSecret: string',
  oldSecret: 'declare const oldSecret: string',
  user: 'declare const user: { id: string }',
  handlers: 'declare const handlers: WebSocketHandlers',
  client: 'declare const client: IRedisBackplaneClient',
  subscriber: 'declare const subscriber: IRedisBackplaneClient',
  myDbClient: 'declare const myDbClient: IAuditDbClient',
  myOwnStore: 'declare const myOwnStore: ISessionStore',
  userRepository:
    'declare const userRepository: { findByName(name: string): Promise<unknown | null>; save(entity: unknown): Promise<unknown> }',
  UserRepository:
    'declare class UserRepository { findByName(name: string): Promise<unknown | null>; save(entity: unknown): Promise<unknown> }',
  verifyToken: 'declare function verifyToken(token: string): unknown',
  loggerMiddleware: 'declare const loggerMiddleware: MiddlewareFunction',
  CustomLoggerPlugin: 'declare function CustomLoggerPlugin(options?: unknown): IPlugin',
  myMiddleware: 'declare const myMiddleware: MiddlewareFunction',
  defaultConfig: 'declare const defaultConfig: Record<string, unknown>',
  readableStream: 'declare const readableStream: ReadableStream<Uint8Array>',
  createCache:
    'declare function createCache(config: Record<string, unknown>): { get(key: string): unknown; set(key: string, value: unknown): void; close(): Promise<void> }',
  // Cloudflare README app-defined names, typed against the real contract.
  waitUntil: 'declare function waitUntil(promise: Promise<unknown>): void',
  Settings: 'declare type Settings = Record<string, unknown>',
  loadSettings: 'declare function loadSettings(d1: ID1Database): Promise<Settings>',
  recordCacheMiss: 'declare function recordCacheMiss(): Promise<unknown>',
  listCatalog: 'declare const listCatalog: RouteHandler',
  mailer: 'declare const mailer: IMailer',
  // Database README app-defined names. `drizzleDb` is structural so the
  // `createDrizzleDatabase`/`getDrizzleDatabase`/`getDrizzleTransaction` calls
  // type-check against the real opaque-configuration contract without a real
  // pool; `users`/`teams` are declared in the fence itself (real `pgTable`s).
  // `transaction` is generic so the README's `(database, work) =>
  // database.transaction(work)` bridge satisfies `DrizzleTransactionBridge`
  // (which must return `Promise<T>` for the `work` it receives).
  drizzleDb:
    'declare const drizzleDb: { transaction<T>(work: (transaction: { select(query?: unknown): { from(table: unknown): { innerJoin(table: unknown, on: unknown): Promise<unknown[]> } } }) => Promise<T>): Promise<T>; select(query?: unknown): { from(table: unknown): { innerJoin(table: unknown, on: unknown): Promise<unknown[]> } } }',
  drizzleDatabase: 'declare const drizzleDatabase: DrizzleDatabaseIdentity',
  drizzleTables: 'declare const drizzleTables: Record<string, unknown>',
  newUser: 'declare const newUser: Partial<User>',
};

/**
 * Reports whether a fence imports from a `@setu-ts/` package.
 */
export function importsFromSetuTs(code: string): boolean {
  return /from\s+['"]@setu-ts\//.test(code) || /import\s+['"]@setu-ts\//.test(code);
}

/**
 * Reports whether a fence imports a given identifier (so a reference to it is
 * NOT a fragment marker). Checks both `import { X }` and `import type { X }`
 * forms.
 */
export function importsIdentifier(code: string, name: string): boolean {
  const importBlockRe = /import\s+(?:type\s+)?\{([^}]*)\}\s+from/g;
  for (const match of code.matchAll(importBlockRe)) {
    // Exact per-specifier comparison, never a substring of the whole block:
    // `includes('Inject')` is true for a block importing only `Injectable`,
    // which would suppress the prelude declaration for a name the fence never
    // imported.
    //
    // Two specifier forms have to be unwrapped before comparing, and BOTH have
    // produced a wrong answer here. An inline `type` modifier is stripped
    // first, so `{ type IRequest }` resolves to `IRequest` — without that the
    // prelude emits a second `import type { IRequest }` and the fence fails
    // with a duplicate identifier. Then `X as Y` resolves to `Y`, because the
    // alias is the local binding. Order matters: `type Foo as Bar` is `Bar`.
    const specifiers = (match[1] as string).split(',').map((raw) => {
      const withoutTypeModifier = raw.trim().replace(/^type\s+/, '');
      const parts = withoutTypeModifier.split(/\s+as\s+/);
      return (parts[parts.length - 1] ?? '').trim();
    });
    if (specifiers.includes(name)) return true;
  }
  return false;
}

/**
 * Reports whether a fence references a fragment global — an identifier that is
 * neither imported nor a TypeScript built-in. The check matches word-boundary
 * occurrences of each fragment global.
 */
export function referencesFragmentGlobal(code: string): string[] {
  const found: string[] = [];
  for (const name of FRAGMENT_GLOBALS) {
    const re = new RegExp(`\\b${name}\\b`);
    if (re.test(code) && !importsIdentifier(code, name)) {
      found.push(name);
    }
  }
  return found;
}

/**
 * Reports whether a fence declares a given name itself (as a class, function,
 * const, type, or interface). Used to decide whether the prelude may safely
 * `declare` the name without producing a duplicate-declaration error.
 */
function declaresName(code: string, name: string): boolean {
  const patterns = [
    new RegExp(`\\bclass\\s+${name}\\b`),
    new RegExp(`\\bfunction\\s+${name}\\b`),
    new RegExp(`\\b(?:const|let|var)\\s+${name}\\b`),
    new RegExp(`\\btype\\s+${name}\\b`),
    new RegExp(`\\binterface\\s+${name}\\b`),
    new RegExp(`\\benum\\s+${name}\\b`),
  ];
  return patterns.some((re) => re.test(code));
}

/**
 * Extracts every fenced code block from a markdown document, pairing each with
 * its 1-based opening-fence line and the nearest preceding heading. Reuses
 * {@linkcode scanFences} for CommonMark-faithful fence tracking.
 */
export function extractFences(guide: string, markdown: string): Fence[] {
  const lines = markdown.split('\n');
  const { blocks } = scanFences(lines);
  const headings = headingBefore(lines);
  const fences: Fence[] = [];
  for (const [i, block] of blocks.entries()) {
    const body = lines.slice(block.bodyStart, block.bodyEnd).join('\n');
    fences.push({
      guide,
      index: i,
      line: block.line,
      heading: headings.get(block.line) ?? '<no heading>',
      lang: block.info,
      code: body,
    });
  }
  return fences;
}

/**
 * Builds a map of fence-opening line → nearest preceding heading text.
 */
function headingBefore(lines: readonly string[]): Map<number, string> {
  const out = new Map<number, string>();
  let h = '<no heading>';
  for (let i = 0; i < lines.length; i++) {
    if (/^#{1,6}\s/.test(lines[i] as string)) {
      h = (lines[i] as string).trim();
    }
    if (/ {0,3}(`{3,}|~{3,})/.test(lines[i] as string)) {
      out.set(i + 1, h);
    }
  }
  return out;
}

/**
 * The committed allow-list of non-runnable-pseudocode fences. Each entry names
 * the guide, the 1-based opening-fence line, the nearest heading, and the
 * reason the block is pseudocode rather than compilable code. A fence matches
 * by guide + opening line. Prefer rewriting as compilable code; this class is
 * the last resort and every entry is reviewed against source.
 *
 * Currently empty: every Setu-TS fence is compile-complete or compile-fragment.
 */
export const PSEUDOCODE_ALLOWLIST: readonly {
  readonly guide: string;
  readonly line: number;
  readonly heading: string;
  readonly reason: string;
}[] = [];

/**
 * Reports whether a fence is on the pseudocode allow-list (by guide + line).
 */
function isPseudocodeAllowed(guide: string, line: number): boolean {
  return PSEUDOCODE_ALLOWLIST.some((e) => e.guide === guide && e.line === line);
}

/**
 * Headings that label an external-source (platform-side) example. A TS fence
 * under one of these headings that does NOT import `@setu-ts/` is classified
 * external-source. The migration guides pair every `### NestJS`/`### Fastify`
 * heading with a `### Setu-TS` counterpart; the Setu-TS side is compiled.
 */
const EXTERNAL_HEADINGS = new Set(['### NestJS', '### NestJS (TypeORM)', '### Fastify']);

/**
 * Classifies a fence per the explicit policy. See the module doc for the four
 * classes and the no-auto-exclusion rule.
 */
export function classify(fence: Fence): ClassifiedFence {
  if (!TS_ALIASES.has(fence.lang)) {
    return {
      fence,
      kind: 'skip',
      reason: `non-TS language "${fence.lang}"`,
      wrapperId: null,
    };
  }

  if (fence.guide === 'docs/tutorial.md') {
    return {
      fence,
      kind: 'compile-in-project',
      reason: 'tutorial-e2e applies the block and checks the installed app',
      wrapperId: null,
    };
  }

  const setu = importsFromSetuTs(fence.code);
  const hasRelativeImport = /from\s+['"]\.{1,2}\//.test(fence.code);
  const globals = referencesFragmentGlobal(fence.code);

  // 1. A fence importing @setu-ts/ MUST be compile-complete or compile-fragment.
  //    It can never be external-source or non-runnable-pseudocode (the policy
  //    closes the false-green: a broken @setu-ts/ call must fail compilation).
  if (setu) {
    if (globals.length === 0 && !hasRelativeImport) {
      return {
        fence,
        kind: 'compile-complete',
        reason: 'imports @setu-ts/ with no fragment globals',
        wrapperId: null,
      };
    }
    const wrapperId = wrapperIdFor(globals, hasRelativeImport);
    return {
      fence,
      kind: 'compile-fragment',
      reason: `imports @setu-ts/ and references fragment globals [${globals.join(', ')}]${
        hasRelativeImport ? '; relative import' : ''
      } — compiled with prelude "${wrapperId}"`,
      wrapperId,
    };
  }

  // 2. A TS fence that does NOT import @setu-ts/.
  //    Pseudocode allow-list (last resort, reviewed against source).
  if (isPseudocodeAllowed(fence.guide, fence.line)) {
    const entry = PSEUDOCODE_ALLOWLIST.find(
      (e) => e.guide === fence.guide && e.line === fence.line,
    )!;
    return {
      fence,
      kind: 'non-runnable-pseudocode',
      reason: `pseudocode (allow-listed: ${entry.reason}; heading: "${fence.heading}")`,
      wrapperId: null,
    };
  }

  //    External-source: a platform-side example under a labelled heading that
  //    does not import @setu-ts/. Checked import policy: no @setu-ts/ import.
  if (EXTERNAL_HEADINGS.has(fence.heading)) {
    return {
      fence,
      kind: 'external-source',
      reason: `platform source-side example (heading: "${fence.heading}")`,
      wrapperId: null,
    };
  }

  //    A Setu-TS-fragment fence with no @setu-ts/ import but using documented
  //    Setu APIs (globals like app/ctx, or Setu type names). Compile it with a
  //    prelude so a wrong type still fails — missing imports do not evade
  //    checks. This is the "do not let missing imports evade checks" rule.
  if (globals.length > 0 || hasRelativeImport) {
    const wrapperId = wrapperIdFor(globals, hasRelativeImport);
    return {
      fence,
      kind: 'compile-fragment',
      reason: `Setu-TS fragment (globals [${globals.join(', ')}]${
        hasRelativeImport ? '; relative import' : ''
      }) — compiled with prelude "${wrapperId}"`,
      wrapperId,
    };
  }

  //    A TS block with no @setu-ts/ import and no fragment globals: a type
  //    sketch or interface declaration. Compile it directly so a wrong type
  //    still fails.
  return {
    fence,
    kind: 'compile-complete',
    reason: 'TypeScript block with no fragment globals',
    wrapperId: null,
  };
}

/**
 * Computes a deterministic wrapper/prelude id from the fragment globals a fence
 * references and whether it has a relative import. Two fences with the same
 * globals get the same prelude, so the prelude is committed-by-construction
 * (the function is pure and the set of globals is closed). The id is the sorted
 * globals joined by `+`, with a `rel` suffix when a relative import is present.
 */
function wrapperIdFor(globals: readonly string[], hasRelativeImport: boolean): string {
  const sorted = [...globals].sort();
  const base = sorted.length === 0 ? 'none' : sorted.join('+');
  return hasRelativeImport ? `${base}+rel` : base;
}

/**
 * Which application interface a fragment's `app` should be declared as.
 *
 * `createApplication()` returns `IKernelApplication`, which extends
 * `IApplication` with the members a test reaches for — `inject`, `unregister`,
 * `hasPlugin`. Declaring the narrower `IApplication` unconditionally made a
 * fence using any of them fail with `Property 'inject' does not exist`, which
 * is a limitation of this harness and NOT a defect in the document: a reader
 * following the same README holds the wider type and the call compiles.
 * `packages/kernel/README.md` is the worked example — its `inject()` fence
 * failed here while working perfectly against the published package.
 *
 * The wider type is used only when the fence actually reaches a kernel-only
 * member, so a fence needing nothing beyond `IApplication` still documents the
 * narrower contract a plugin author may assume.
 *
 * @param code - The fence body
 * @returns The interface name to declare `app` as
 */
export function appTypeFor(code: string): 'IApplication' | 'IKernelApplication' {
  return /\bapp\.(?:inject|unregister|hasPlugin)\b/.test(code) || /\binject\s*\(\s*app\b/.test(code)
    ? 'IKernelApplication'
    : 'IApplication';
}

/**
 * Writes the project-local modules a fence may legitimately import.
 *
 * `setu.config.ts` is the composition root every scaffolded project exports
 * (M34b), so a `@setu-ts/testing` example importing `createApp` from it is
 * showing the reader exactly the right thing — and there is no such file in
 * this repository for the harness to resolve. A stub beside the scratch
 * directory makes the import resolve without weakening what is checked: the
 * fence still type-checks `createApp()`'s result against the real
 * `IKernelApplication`.
 *
 * Both fence compilers write their fences one directory below `.tmp`. Tests
 * import `../setu.config.ts`, while entry modules import `./setu.config.ts`,
 * so each layout needs a stub.
 *
 * @param scratchDir - The directory the caller writes its fences into
 */
export async function writeProjectStubs(scratchDir: string, aiMarkdown?: string): Promise<void> {
  const parent = scratchDir.replace(/\/[^/]+$/, '');
  await mkdir(scratchDir, { recursive: true });
  // These application modules are the guide's real code, not API-shaped stubs.
  const aiFences = extractFences(
    'docs/ai.md',
    aiMarkdown ?? (await readFile('docs/ai.md', 'utf8')),
  );
  for (const [name, heading] of [
    ['chat.budget.ts', 'Budget middleware'],
    ['usage.ts', 'Usage delivery'],
  ] as const) {
    const fence = aiFences.find(
      (candidate) => candidate.heading === `## ${heading}` && TS_ALIASES.has(candidate.lang),
    );
    if (fence === undefined) throw new Error(`Missing AI guide fence: ${heading}`);
    // The guide does not show `budgetedModel`; the other fences import it.
    const extra =
      name === 'chat.budget.ts'
        ? "\nexport { budgetedModel } from '../../apps/ai-chat/src/modules/chat/chat.budget.ts';\n"
        : '';
    await writeFile(`${scratchDir}/${name}`, assembleSource(fence, classify(fence)) + extra);
  }
  // The AI guide imports these files of the `ai-chat` example by a `./` path.
  for (const [name, path] of [
    ['chat-models.plugin.ts', 'plugins/chat-models.plugin.ts'],
    ['chat.schemas.ts', 'modules/chat/chat.schemas.ts'],
    ['chat.service.ts', 'modules/chat/chat.service.ts'],
  ] as const) {
    await writeFile(`${scratchDir}/${name}`, `export * from '../../apps/ai-chat/src/${path}';\n`);
  }
  const source =
    "import { createApplication, type IKernelApplication } from '@setu-ts/kernel';\n" +
    'export function createApp(): IKernelApplication {\n' +
    '  return createApplication({ plugins: [] });\n' +
    '}\n';
  await writeFile(`${parent}/setu.config.ts`, source);
  await writeFile(`${scratchDir}/setu.config.ts`, source);
  // The database README's Prisma example imports the build-generated client
  // (`./generated/prisma/client.ts`), which is not in this repository. Stub it
  // beside the scratch directory so the import resolves. `options.prismaClient`
  // is typed `unknown`, so a minimal class is enough to type-check the
  // `new PrismaClient({ adapter })` call without weakening the check.
  const prisma =
    'export class PrismaClient {\n' +
    '  constructor(_options?: Record<string, unknown>) {}\n' +
    '}\n';
  await mkdir(`${scratchDir}/generated/prisma`, { recursive: true });
  await writeFile(`${scratchDir}/generated/prisma/client.ts`, prisma);
  // The database README's Drizzle pool recipe keeps the pool and its driver
  // imports in `src/database.ts`, which `setu.config.ts` imports. Stub that
  // module beside the scratch directory so the relative import resolves;
  // `drizzleInstance` is typed as the real `DrizzleDatabaseIdentity` so the
  // `DatabasePlugin` call still checks against the actual contract.
  const databaseModule =
    "import type { DrizzleDatabaseIdentity } from '@setu-ts/database-plugin';\n" +
    'export declare const drizzleInstance: DrizzleDatabaseIdentity;\n' +
    'export declare const endPool: () => Promise<void>;\n';
  await mkdir(`${scratchDir}/src`, { recursive: true });
  await writeFile(`${scratchDir}/src/database.ts`, databaseModule);
  // docs/auth-sign-in.md: the registration example sits beside the address
  // normalizer the ready-made sign-in writes at src/modules/account/email.ts.
  await writeFile(
    `${scratchDir}/email.ts`,
    'export declare function normalizeEmail(value: string): string | undefined;\n',
  );
  // The auth-plugin README's full-stack sign-in recipe imports its module's
  // token from a page through the template's `~kernel/*` alias (a page may
  // import only `src/modules/<m>/*.token.ts` by value, setu.E017) and the
  // template's `currentUserContext` through `~/*`. These mirror the token
  // `setu g module account` writes, typed by the README's service interface,
  // and the generated `app/server/context-keys.server.ts`; the snippet
  // tsconfig maps both aliases to `.tmp/fence-aliases`.
  const accountToken =
    "import { serviceToken } from '@setu-ts/common';\n" +
    'export interface AccountService {\n' +
    '  signIn(email: string, password: string): Promise<boolean>;\n' +
    '  signOut(): void;\n' +
    '}\n' +
    "export const ACCOUNT = serviceToken<AccountService>('module.account');\n";
  const contextKeys =
    "import { contextKeyFor } from '@setu-ts/react-router-plugin';\n" +
    'export interface CurrentUser {\n' +
    '  readonly email: string;\n' +
    '}\n' +
    'export const currentUserContext = contextKeyFor<CurrentUser | null>(\n' +
    "  'app.current-user',\n" +
    '  null,\n' +
    ');\n';
  await mkdir(`${parent}/fence-aliases/kernel/modules/account`, { recursive: true });
  await mkdir(`${parent}/fence-aliases/app/server`, { recursive: true });
  await writeFile(`${parent}/fence-aliases/kernel/modules/account/account.token.ts`, accountToken);
  await writeFile(`${parent}/fence-aliases/app/server/context-keys.server.ts`, contextKeys);
  // docs/pages.md: an orders module's token and a chat module's token, as
  // `setu g module` writes them, plus the template's session accessors.
  const ordersToken =
    "import { requestServiceToken } from '@setu-ts/common';\n" +
    'export interface Order {\n' +
    '  readonly id: string;\n' +
    '  readonly name: string;\n' +
    '}\n' +
    'export interface OrdersService {\n' +
    '  parse(value: { readonly name?: unknown }): { readonly name: string } | string;\n' +
    '  list(): Promise<readonly Order[]>;\n' +
    '  create(input: { readonly name: string }): Promise<Order>;\n' +
    '  attach(id: string, file: File): Promise<void>;\n' +
    '  invoice(id: string): Promise<Uint8Array>;\n' +
    '}\n' +
    "export const ORDERS = requestServiceToken<OrdersService>('module.orders');\n";
  const chatToken =
    "import { requestServiceToken } from '@setu-ts/common';\n" +
    'export interface ChatService {\n' +
    '  answer(body: unknown): Promise<Response>;\n' +
    '}\n' +
    "export const CHAT = requestServiceToken<ChatService>('module.chat');\n";
  const sessionAccess =
    "import type { ISession } from '@setu-ts/common';\n" +
    "import type { RouterLoadContext } from '@setu-ts/react-router-plugin';\n" +
    'export declare function getSession(context: RouterLoadContext): ISession;\n' +
    'export declare function getCsrfToken(context: RouterLoadContext): string;\n';
  await mkdir(`${parent}/fence-aliases/kernel/modules/orders`, { recursive: true });
  await mkdir(`${parent}/fence-aliases/kernel/modules/chat`, { recursive: true });
  await writeFile(`${parent}/fence-aliases/kernel/modules/orders/orders.token.ts`, ordersToken);
  await writeFile(`${parent}/fence-aliases/kernel/modules/chat/chat.token.ts`, chatToken);
  await writeFile(`${parent}/fence-aliases/app/server/session.server.ts`, sessionAccess);
  // docs/cli-generate.md: the `stock` module another module calls, in the three
  // shapes `setu g module` writes (functions, a request-bound token, a class).
  const stockToken =
    "import { requestServiceToken } from '@setu-ts/common';\n" +
    'export interface StockService {\n' +
    '  reserve(sku: string): void;\n' +
    '}\n' +
    "export const STOCK = requestServiceToken<StockService>('module.stock');\n";
  const stockService =
    'export declare function reserveStock(sku: string): void;\n' +
    'export declare class StockService {\n' +
    '  reserve(sku: string): void;\n' +
    '}\n';
  await mkdir(`${parent}/stock`, { recursive: true });
  await writeFile(`${parent}/stock/stock.token.ts`, stockToken);
  await writeFile(`${parent}/stock/stock.service.ts`, stockService);
}

/**
 * Builds the deterministic prelude for a compile-fragment fence. The prelude:
 *   - imports real exported Setu-TS types the fence references unimported
 *     (`import type { … }`), so a wrong object-literal property still fails;
 *   - imports real plugin factories / `createApplication` the fence references
 *     unimported, so a `RuntimePlugin()` call type-checks;
 *   - declares `app` as the real `IApplication`, `ctx` as `IRequestContext`,
 *     `platform` as `RuntimePlatform`, and runtime values via `declare const`;
 *   - declares app-defined names (`UserService`, `CreateUserDto`, …) ONLY when
 *     the fence body does NOT itself declare them, to avoid duplicate-
 *     declaration errors.
 *
 * The prelude never uses `any`, `@ts-ignore`, broad fake APIs, or duplicate
 * declarations that could conceal a bad option name.
 */
export function buildPrelude(globals: readonly string[], code: string): string {
  const present = new Set(globals);
  const lines: string[] = [
    '// ===== DETERMINISTIC PRELUDE (generated by test/fixtures/snippets/fence-engine.ts) =====',
    '// Supplies only the surrounding scope a fragment assumes; never masks a bad',
    '// @setu-ts/ option name. A wrong property on a Setu-TS options object still',
    '// fails compilation because the real exported interfaces are imported.',
    '',
  ];

  // Names the fence declares itself (class/function/const/type/interface/enum).
  // The prelude must NOT redeclare these, or "Duplicate identifier" masks the
  // real API check. This also covers `const app = createApplication(...)` blocks
  // that define their own `app`.
  const fenceDeclares = (name: string): boolean => declaresName(code, name);

  // Type imports grouped by package. Skip names the fence already imports, and
  // always include the types backing a declared `app`/`ctx`/`platform` so the
  // `declare const` below resolves even when the fence references the value but
  // not the type name.
  const typeNames = new Set<string>();
  for (const name of present) {
    // Skip names the fence already imports OR declares itself (a type-sketch
    // fence that defines `interface IRequest { … }` must not get a competing
    // import — that would be "Import declaration conflicts with local
    // declaration").
    if (
      TYPE_EXPORTS[name] !== undefined &&
      !importsIdentifier(code, name) &&
      !fenceDeclares(name)
    ) {
      typeNames.add(name);
    }
  }
  // Also scan the code body for any TYPE_EXPORTS names that are referenced but
  // not imported or declared by the fence. This catches types like `IPlugin`,
  // `MiddlewareFunction`, etc. that appear in the code but aren't fragment
  // globals (they're not in FRAGMENT_GLOBALS but are still real type imports).
  for (const name of Object.keys(TYPE_EXPORTS)) {
    const wordRe = new RegExp(`\\b${name}\\b`);
    if (wordRe.test(code) && !importsIdentifier(code, name) && !fenceDeclares(name)) {
      typeNames.add(name);
    }
  }
  // Also scan APP_DECLARATIONS values for types they reference (MiddlewareFunction, etc.)
  // so the prelude imports them BEFORE the type-by-package map is built.
  for (const [name, decl] of Object.entries(APP_DECLARATIONS)) {
    if (present.has(name) && !fenceDeclares(name)) {
      for (const typeName of Object.keys(TYPE_EXPORTS)) {
        if (
          new RegExp(`\\b${typeName}\\b`).test(decl) &&
          !importsIdentifier(code, typeName) &&
          !fenceDeclares(typeName)
        ) {
          typeNames.add(typeName);
        }
      }
    }
  }
  // Backing types for declared runtime globals (only when the fence does NOT
  // declare the global itself — a fence that declares `const app` provides its
  // own type and needs no prelude `app`).
  if (
    present.has('app') &&
    !fenceDeclares('app') &&
    // Only the SELECTED type is suppressed. Testing both meant a fence that
    // imports `IApplication` for its own use while calling `app.inject` had
    // its `IKernelApplication` import dropped, leaving the declaration below
    // referring to a name the module never imports.
    !importsIdentifier(code, appTypeFor(code))
  ) {
    typeNames.add(appTypeFor(code));
  }
  if (present.has('ctx') && !fenceDeclares('ctx')) {
    const pluginUse =
      /\bctx\.(?:lifecycle|health|router|middleware|runtime|environment|metrics|openapi|decorators|cli|config|logger|metadata|container|options|app)\b/.test(
        code,
      ) || /\bctx\.services\.(?:register|registerFactory|unregister)\b/.test(code);
    if (pluginUse) {
      if (!importsIdentifier(code, 'IPluginContext')) {
        typeNames.add('IPluginContext');
      }
    } else if (!importsIdentifier(code, 'IRequestContext')) {
      typeNames.add('IRequestContext');
    }
  }
  if (
    present.has('platform') &&
    !fenceDeclares('platform') &&
    !importsIdentifier(code, 'RuntimePlatform')
  ) {
    typeNames.add('RuntimePlatform');
  }
  const typeByPkg = new Map<string, string[]>();
  for (const name of typeNames) {
    const pkg = TYPE_EXPORTS[name]!;
    const list = typeByPkg.get(pkg) ?? [];
    list.push(name);
    typeByPkg.set(pkg, list);
  }
  for (const [pkg, names] of typeByPkg) {
    lines.push(`import type { ${names.sort().join(', ')} } from '${pkg}';`);
  }

  // Value imports grouped by package (plugin factories, createApplication, …).
  // Skip names the fence already imports, to avoid "Import declaration
  // conflicts with local declaration" errors.
  const valByPkg = new Map<string, string[]>();
  for (const name of present) {
    const pkg = VALUE_EXPORTS[name];
    if (pkg !== undefined && !importsIdentifier(code, name)) {
      const list = valByPkg.get(pkg) ?? [];
      list.push(name);
      valByPkg.set(pkg, list);
    }
  }
  // Also scan code body for VALUE_EXPORTS names referenced but not imported.
  // This catches CAPABILITIES, ValidationPlugin, etc. that appear in code
  // without being in FRAGMENT_GLOBALS. Skip names already in valByPkg (from
  // present globals) to avoid duplicate imports.
  for (const name of Object.keys(VALUE_EXPORTS)) {
    // Avoid a second import if already added from the 'present' pass.
    let dominated = false;
    for (const [, names] of valByPkg) {
      if (names.includes(name)) {
        dominated = true;
        break;
      }
    }
    if (dominated) continue;
    const wordRe = new RegExp(`\\b${name}\\b`);
    if (wordRe.test(code) && !importsIdentifier(code, name) && !fenceDeclares(name)) {
      const pkg = VALUE_EXPORTS[name]!;
      const list = valByPkg.get(pkg) ?? [];
      list.push(name);
      valByPkg.set(pkg, list);
    }
  }
  for (const [pkg, names] of valByPkg) {
    lines.push(`import { ${names.sort().join(', ')} } from '${pkg}';`);
  }

  if (typeByPkg.size > 0 || valByPkg.size > 0) lines.push('');

  // `app` — the real IApplication. Only declared when the fence does NOT
  // declare its own `app` (a fence with `const app = createApplication()`
  // provides its own and would otherwise hit "Cannot redeclare").
  if (present.has('app') && !fenceDeclares('app')) {
    lines.push(`declare const app: ${appTypeFor(code)};`);
  }
  // `ctx` — choose exactly one real callback context from the members used.
  // A plugin context wins when a fence also contains a nested route/middleware
  // callback whose own `ctx` shadows it; TypeScript checks the nested callback
  // against the real callback signature.
  if (present.has('ctx') && !fenceDeclares('ctx')) {
    const pluginUse =
      /\bctx\.(?:lifecycle|health|router|middleware|runtime|environment|metrics|openapi|decorators|cli|config|logger|metadata|container|options|app)\b/.test(
        code,
      ) || /\bctx\.services\.(?:register|registerFactory|unregister)\b/.test(code);
    lines.push(`declare const ctx: ${pluginUse ? 'IPluginContext' : 'IRequestContext'};`);
  }
  // `platform` — a RuntimePlatform value.
  if (present.has('platform') && !fenceDeclares('platform')) {
    lines.push('declare const platform: RuntimePlatform;');
  }
  // `content` — a runtime value used by a streaming snippet; minimal string.
  if (present.has('content')) {
    lines.push('declare const content: string;');
  }
  // Test-harness globals (describe/it/expect) — the snippet import map does
  // not resolve @std/testing, so declare minimal signatures.
  if (present.has('describe')) {
    lines.push('declare function describe(name: string, fn: () => void | Promise<void>): void;');
  }
  if (present.has('it')) {
    lines.push('declare function it(name: string, fn: () => void | Promise<void>): void;');
  }
  // The lifecycle hooks, which a fixture-management example reaches for as
  // readily as `describe`/`it` — same reason, same shape.
  for (const hook of ['beforeEach', 'afterEach', 'beforeAll', 'afterAll']) {
    if (present.has(hook)) {
      lines.push(`declare function ${hook}(fn: () => void | Promise<void>): void;`);
    }
  }
  if (present.has('expect')) {
    lines.push(
      'declare function expect<T>(actual: T): { toBe(expected: T): void; toEqual(expected: T): void; toBeGreaterThan(n: number): void; toBeLessThan(n: number): void; toContain(s: string): void; toBeNull(): void; toBeDefined(): void; toBeUndefined(): void; not: { toBe(expected: T): void; toEqual(expected: T): void; } };',
    );
  }

  // App-defined names the fence assumes but does not declare. Declare ONLY
  // those the fence body does NOT itself declare OR import, to avoid
  // duplicate-declaration errors that would mask the real API check. The
  // import check matters for `env`: a Workers README imports it from
  // `cloudflare:workers`, and declaring a second `env` here would shadow the
  // imported one and fail the very `RuntimePlugin({ env })` call it documents.
  for (const [name, decl] of Object.entries(APP_DECLARATIONS)) {
    if (present.has(name) && !fenceDeclares(name) && !importsIdentifier(code, name)) {
      lines.push(decl + ';');
    }
  }

  lines.push('');
  lines.push('// ===== END PRELUDE =====');
  lines.push('');
  return lines.join('\n');
}

/**
 * Assembles the compilable source for a fence: compile-complete fences compile
 * as-is; compile-fragment fences get the deterministic prelude prepended. The
 * prelude is built from the fence's own fragment globals and code, so it never
 * redeclares a name the fence defines and never re-imports a symbol the fence
 * already imports.
 */
export function assembleSource(fence: Fence, classified: ClassifiedFence): string {
  if (classified.kind === 'compile-complete') return fence.code;
  if (classified.kind !== 'compile-fragment') return fence.code;
  const globals = referencesFragmentGlobal(fence.code);
  const prelude = buildPrelude(globals, fence.code);
  return prelude + fence.code;
}

/**
 * Compiles one fence with the shared strict options. A caller-owned context reuses
 * unchanged dependency diagnostics across an inventory; each fence gets its own program.
 * Changed source versions invalidate TypeScript's cache, including negative controls.
 */
export async function compileFenceInProcess(
  filePath: string,
  context: { builder?: ts.SemanticDiagnosticsBuilderProgram } = {},
): Promise<{ code: number; stderr: string }> {
  const input = normaliseFenceSpecifiers(await readFile(filePath, 'utf8'));
  const config = ts.readConfigFile(SNIPPET_CONFIG, ts.sys.readFile);
  if (config.error)
    return { code: 1, stderr: ts.flattenDiagnosticMessageText(config.error.messageText, '\n') };
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, 'test/fixtures/snippets');
  const options = parsed.options;
  const host = ts.createIncrementalCompilerHost(options);
  const read = host.readFile.bind(host);
  host.readFile = (file) => {
    return resolve(file) === resolve(filePath) ? input : read(file);
  };
  const program = ts.createProgram([filePath], options, host, context.builder?.getProgram());
  const builder = ts.createSemanticDiagnosticsBuilderProgram(program, host, context.builder);
  context.builder = builder;
  const diagnostics = [
    ...parsed.errors,
    ...program.getOptionsDiagnostics(),
    ...program.getGlobalDiagnostics(),
    ...builder.getSyntacticDiagnostics(),
    ...builder.getSemanticDiagnostics(),
  ].filter((diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error);
  return {
    code: diagnostics.length ? 1 : 0,
    stderr: ts.formatDiagnostics(diagnostics, {
      getCanonicalFileName: (f) => f,
      getCurrentDirectory: () => process.cwd(),
      getNewLine: () => '\n',
    }),
  };
}

/**
 * One compiler thread per caller-owned inventory keeps the unmeasured TypeScript
 * engine outside the test profiler. Every request still creates its own program,
 * and the thread caches only unchanged dependency diagnostics. Standalone requests
 * terminate their thread; inventory threads are unreferenced between requests.
 */
export async function compileFence(
  filePath: string,
  context?: { worker?: Worker },
): Promise<{ code: number; stderr: string }> {
  const worker =
    context?.worker ??
    new Worker(new URL('./compiler-worker.ts', import.meta.url), { env: {}, execArgv: [] });
  if (context) context.worker = worker;
  worker.ref();
  try {
    return await new Promise((resolve, reject) => {
      const onError = (error: Error): void => {
        worker.off('message', onMessage);
        reject(error);
      };
      const onMessage = (result: { code: number; stderr: string } | { error: string }): void => {
        worker.off('error', onError);
        if ('error' in result) reject(new Error(result.error));
        else resolve(result);
      };
      worker.once('error', onError);
      worker.once('message', onMessage);
      worker.postMessage(filePath);
    });
  } finally {
    if (context) worker.unref();
    else await worker.terminate();
  }
}

/** Rewrite only module specifiers, leaving prose strings and comments untouched. */
export function normaliseFenceSpecifiers(source: string): string {
  const sf = ts.createSourceFile(
    'fence.tsx',
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const edits: { start: number; end: number; text: string }[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isStringLiteral(node) &&
      (((ts.isImportDeclaration(node.parent) || ts.isExportDeclaration(node.parent)) &&
        node.parent.moduleSpecifier === node) ||
        (ts.isCallExpression(node.parent) &&
          node.parent.expression.kind === ts.SyntaxKind.ImportKeyword) ||
        (ts.isLiteralTypeNode(node.parent) && ts.isImportTypeNode(node.parent.parent)))
    ) {
      let value = node.text;
      value = value.replace(/^@hono\/hono(?=\/|$)/, 'hono');
      if (value !== node.text)
        edits.push({ start: node.getStart(sf) + 1, end: node.getEnd() - 1, text: value });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  for (const edit of edits.sort((a, b) => b.start - a.start))
    source = source.slice(0, edit.start) + edit.text + source.slice(edit.end);
  return source;
}

/**
 * Reads every guide and returns all fences with their classifications.
 */
export async function allFences(): Promise<readonly ClassifiedFence[]> {
  const out: ClassifiedFence[] = [];
  for (const guide of GUIDES) {
    const markdown = await readFile(guide, 'utf8');
    for (const fence of extractFences(guide, markdown)) {
      out.push(classify(fence));
    }
  }
  return out;
}
