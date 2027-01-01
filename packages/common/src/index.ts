/**
 * @module
 *
 * Shared types, interfaces, and capability tokens for the Setu-TS
 * framework, with the small helpers that several packages share. This
 * package has zero dependencies.
 *
 * Every export here is public API and documented in PUBLIC_API.md
 * (AI_GUIDELINES §10).
 */

// Static file serving utilities
export { contentTypeFor } from './static/content-types.ts';
export {
  assertRealPathContained,
  isHiddenPath,
  isLexicallyContained,
} from './static/path-containment.ts';
export { createStaticFileRoute } from './static/file-route.ts';
export type { StaticFileRouteOptions } from './static/file-route.ts';
export { sendStaticFile } from './static/serve-file.ts';
export type { SendStaticFileOptions } from './static/serve-file.ts';

// Error responder seam (M70f) — the request-scoped formatter carrier
export {
  brandErrorResponder,
  ERROR_RESPONDER_BRAND,
  ERROR_RESPONDER_STATE_KEY,
  errorResponderOf,
  resolveResponseStatus,
  respondWithError,
  writeUnshapedJson,
} from './errors/error-responder.ts';
export type {
  ErrorResponderTarget,
  ErrorResponseInit,
  IErrorResponder,
  ProblemTypeInit,
} from './errors/error-responder.ts';
export {
  authenticationFailureInit,
  authorizationFailureInit,
  respondWithAuthorizationFailure,
} from './errors/authorization-responder.ts';
export type { AuthorizationFailure } from './errors/authorization-responder.ts';
// Error serialization for structured logging (M70f, X2-5)
export { causeMessage, serializeError } from './errors/serialize-error.ts';
export type { SerializedError } from './errors/serialize-error.ts';
// One bounded diagnostic line for string-only log sinks (M119g)
export { describeError } from './errors/describe-error.ts';
export { attachPoolErrorListener } from './pool-error-listener.ts';
export { dispatchRealtimeFrame } from './realtime/dispatch.ts';
export { createRealtimeHandlerErrorReporter } from './realtime/handler-errors.ts';
export type {
  IRealtimeHandlerErrorReporter,
  RealtimeHandlerErrorReporterOptions,
} from './realtime/handler-errors.ts';
// Malformed request body (M90f, X37-1) — the one 400-branded parse failure
// every `IRequest.json()` producer rejects with
export { MalformedRequestBodyError } from './errors/malformed-body.ts';
// Duplicate key — the 409 every database backend's unique-violation maps onto
export { DuplicateKeyError } from './errors/duplicate-key.ts';
export { EntityNotFoundError } from './errors/entity-not-found.ts';
export { SerializationConflictError } from './errors/serialization-conflict.ts';
export { PrimaryKeyChangeError, assertPrimaryKeyUnchanged } from './errors/primary-key-change.ts';
export { UnknownPayloadFieldError } from './errors/unknown-payload-field.ts';
export { InvalidFieldValueError } from './errors/invalid-field-value.ts';
export { InvalidCursorError } from './errors/invalid-cursor.ts';
export {
  VectorCollectionMismatchError,
  VectorCollectionUnknownError,
  VectorDimensionError,
  VectorFilterError,
  VectorOperationUnsupportedError,
  VectorRecordError,
  VectorScopeInvalidError,
  VectorScopeRequiredError,
  VectorVersionConflictError,
} from './errors/vector-store.ts';
export { vectorRecordKey } from './vector-record-key.ts';
export type {
  IVectorStore,
  IVectorStoreAdapter,
  VectorCollectionSpec,
  VectorFieldType,
  VectorFilter,
  VectorMatch,
  VectorMetadataValue,
  VectorQuery,
  VectorRecord,
  VectorReplaceOptions,
} from './services/vector-store.ts';
export { OptionalDependencyUnavailableError } from './errors/optional-dependency.ts';
// HTTP status hint (M89b, X19-1) — how a package that cannot import
// `@setu-ts/exceptions` states the status its own error should be answered with
export {
  fallbackErrorHint,
  fallbackErrorStatus,
  HTTP_STATUS_HINT,
  httpStatusHintOf,
  withHttpStatusHint,
} from './errors/status-hint.ts';
export type { HttpStatusHint } from './errors/status-hint.ts';
// Retry hint — the symbol-keyed brand a throwing library uses to tell the
// default retry predicate whether repeating the failed call can help
export { RETRY_HINT, retryHintOf, withRetryHint } from './errors/retry-hint.ts';
export type { RetryHint } from './errors/retry-hint.ts';

// Health probe
export { createCachedProbe, resolveProbeTiming } from './health/probe.ts';
export type { CachedProbeOptions, ProbeTiming } from './health/probe.ts';
// Bounded backend call (M101a) — a deadline whose expiry is a recorded failure
export { deadlineRangeError, withDeadline } from './health/deadline.ts';
export type { DeadlineOptions } from './health/deadline.ts';
// Connection-error reporting — routes a built client's 'error' events to the
// logger, de-duplicated, instead of the driver's own console fallback
export {
  attachConnectionErrorReporter,
  watchConnection,
  createConnectionErrorReporter,
} from './health/connection-errors.ts';
export type {
  ConnectionErrorLogger,
  ConnectionErrorReporter,
  ConnectionErrorReporterOptions,
  ConnectionWatch,
} from './health/connection-errors.ts';

// Capability tokens
export { CAPABILITIES, createCapabilityToken } from './tokens.ts';
export type {
  CapabilityKey,
  CapabilityToken,
  StandardCapability,
  StandardCapabilityToken,
} from './tokens.ts';

// Shared types
export { PLUGIN_PRIORITY } from './types.ts';
export type {
  HealthStatus,
  HttpMethod,
  JsonValue,
  LifecyclePhase,
  LogLevel,
  MetricType,
  PluginPriority,
  RuntimePlatform,
} from './types.ts';

// Utility types
export { err, isErr, isOk, ok, unwrap } from './result.ts';
export type { Err, Ok, Result } from './result.ts';
export { fromNullable, isNone, isSome, none, some } from './option.ts';
export type { None, Option, Some } from './option.ts';

// Service registry
export { resolveRegistryEntry } from './registry.ts';
export type {
  IServiceRegistry,
  KeysAccepting,
  KeysServing,
  UnboundToken,
  RegisterOptions,
  RegistryFactory,
  ServiceFactory,
} from './registry.ts';

// Request identity and cross-package state keys
export {
  installRequestIdentityGuard,
  replaceLocale,
  replacePrincipal,
  replaceTenant,
  sealRequestIdentity,
} from './request-identity.ts';
export {
  REQUIRED_SCOPES_STATE_KEY,
  CLIENT_IP_STATE_KEY,
  REQUEST_ORIGIN_STATE_KEY,
  AUTHENTICATION_FAILURE_STATE_KEY,
  CREDENTIAL_SOURCE_STATE_KEY,
  CSRF_EXEMPT_STATE_KEY,
  CSP_NONCE_STATE_KEY,
  TENANT_HEADERS_STATE_KEY,
  PAGE_DATA_REQUEST_STATE_KEY,
  pageDataRequestOf,
  SESSION_STATE_KEY,
  SESSION_TENANT_BINDING_STATE_KEY,
} from './state-keys.ts';
export type { AuthenticationFailure, PageDataRequest } from './state-keys.ts';
export { usablePrincipal } from './usable-principal.ts';
export { publicRequestUrl, requestOriginOf } from './request-origin.ts';
export type { RequestOrigin } from './request-origin.ts';

// Path-exclusion matcher (M90a) — the one matcher four middlewares share
export { createPathMatcher } from './path-matcher.ts';
export type { PathPattern } from './path-matcher.ts';

// W3C trace context codec
export {
  contextToTraceparent,
  extractContextFromHeaders,
  parseTraceparentToContext,
  TRACEPARENT_HEADER,
  TRACESTATE_HEADER,
} from './trace-context.ts';
export type { TraceparentSource } from './trace-context.ts';

// W3C trace/baggage header codec — the dependency-free leaf the SDK imports
// directly (`@setu-ts/common/trace-headers`), re-exported here for the rest of
// the workspace. `contextToTraceparent` and the header constants come from
// `trace-context.ts` above.
export {
  BAGGAGE_HEADER,
  BAGGAGE_MAX_BYTES,
  BAGGAGE_MAX_MEMBER_BYTES,
  BAGGAGE_MAX_MEMBERS,
  parseBaggage,
  serializeBaggage,
  traceHeaders,
} from './trace-headers.ts';
export type {
  ParsedTraceparent,
  TelemetryContextSource,
  TraceHeaderSource,
} from './trace-headers.ts';

// HTTP abstractions
export type {
  HandlerResult,
  IMiddleware,
  IRequest,
  IRequestContext,
  IResponse,
  MiddlewareFunction,
  NextFunction,
  ResponseSnapshot,
  ResponseSnapshotInit,
  StreamOptions,
  RouteDefinition,
  RouteMiddlewareGroups,
  RouteHandler,
  RouteResponseMetadata,
  RouteSchema,
  RouteSecurityMetadata,
  RouteValidationMetadata,
  RouteIdempotencyMetadata,
  RouteMcpToolMetadata,
  RouteRateLimitMetadata,
  RouteMediaTypeDocumentation,
  RouteResponseDocumentation,
  RouteResponseHeader,
  SecurityRequirement,
  WebSocketUpgradeIntent,
} from './http.ts';
export { routeMiddlewareOf } from './route-middleware.ts';
export {
  isPromiseLike,
  isWebSocketUpgradeRequest,
  parseJsonBody,
  RESPONSE_METADATA,
  responseMetadataOf,
  SECURITY_METADATA,
  securityMetadataOf,
  setUpgradeIntent,
  UPGRADE_INTENT,
  upgradeIntentOf,
  IDEMPOTENCY_METADATA,
  withIdempotencyMetadata,
  idempotencyMetadataOf,
  MCP_TOOL_METADATA,
  withMcpToolMetadata,
  mcpToolMetadataOf,
  VALIDATION_METADATA,
  validationMetadataOf,
  withResponseMetadata,
  withSecurityMetadata,
  withValidationMetadata,
  RATE_LIMIT_METADATA,
  withRateLimitMetadata,
  rateLimitMetadataOf,
} from './http.ts';

// Browser page loads and the application's own pages
export { isPageNavigation, parsePagePath } from './http/navigation.ts';

// Shared content negotiation
export {
  acceptsMediaType,
  appendVary,
  negotiateMediaType,
  parseAcceptHeader,
  respondByAccept,
} from './http/media-type-negotiation.ts';
export type {
  AcceptMediaRange,
  AcceptsMediaTypeOptions,
  RespondByAcceptOptions,
} from './http/media-type-negotiation.ts';

// Form body reading (M94b) — the ONE parse every `IRequest.formData?()`
// producer shares, and the ONE classifier both form consumers read
export { formEncodingOf, parseFormBody } from './form/form-body.ts';
export type { FormBody, FormEncoding, FormFile, FormValue } from './form/form-body.ts';
export {
  FORM_FILE_METADATA,
  withFormFileMetadata,
  formFileMetadataOf,
} from './form/form-file-metadata.ts';
export type { FormFileMetadata } from './form/form-file-metadata.ts';
export {
  FORM_JSON_METADATA,
  withFormJsonMetadata,
  formJsonMetadataOf,
} from './form/form-json-metadata.ts';
export type { FormJsonMetadata } from './form/form-json-metadata.ts';
// JSON Schema brand (M143l) — the plain-schema pass-through marker
// `ZodToOpenApi.transform` reads before its Zod check
export { JSON_SCHEMA_BRAND, withJsonSchema, jsonSchemaOf } from './openapi/json-schema-brand.ts';
// Conditional request handling (M143l) — the shared ETag / 304 helpers
// `@setu-ts/static-plugin` and `@setu-ts/react-router-plugin` read
export {
  computeETag,
  formatHttpDate,
  ifNoneMatchMatches,
  shouldReturn304,
} from './static/conditional.ts';
export type { ConditionalOptions } from './static/conditional.ts';
// Upload brand (M143r) — what an upload middleware accepts, for documentation generators
export { UPLOAD_METADATA, uploadMetadataOf, withUploadMetadata } from './form/upload-metadata.ts';
export type { UploadMetadata } from './form/upload-metadata.ts';
// Unsupported form encoding (M94b) — the 415-branded rejection every
// `IRequest.formData?()` producer rejects with
export { UnsupportedFormEncodingError } from './errors/unsupported-form-encoding.ts';
export { RequestBodyReadError, RequestBodyTooLargeError } from './errors/request-body.ts';

// Runtime abstraction
export { UNPROCESSED_HEADER, UNPROCESSED_SHUTDOWN } from './unprocessed-response.ts';
export { OutboundRequestRefusedError } from './errors/outbound-request.ts';
export type { OutboundRefusalReason } from './errors/outbound-request.ts';
export type {
  DnsResolverOptions,
  FatalErrorOrigin,
  GuardedFetch,
  GuardedFetchOptions,
  IAsyncContext,
  IDnsResolver,
  IFileSystem,
  IHttpAdapter,
  ILocalDiagnosticsListener,
  ILocalDiagnosticsListenerFactory,
  IRuntimeServices,
  IWorkerHandle,
  IWorkerHost,
  WorkerSpawnOptions,
  LocalDiagnosticsListenerOptions,
  RuntimeSignal,
  ServerHandle,
  SrvRecord,
  StatResult,
  TimerHandle,
} from './runtime.ts';

// Optional DI container
export type {
  ClassProvider,
  Constructor,
  FactoryProvider,
  IContainer,
  Provider,
  ProviderOptions,
  ServiceScope,
  ValueProvider,
  InjectionToken,
  ContainerToken,
  InjectEntry,
  ModuleFactoryProvider,
} from './container.ts';
export { createToken } from './container.ts';

// Plugin contract
export type {
  CliCommandHandler,
  DecoratorHandler,
  EnvVarSpec,
  IApplication,
  ICliApi,
  IDecoratorApi,
  IEnvironmentApi,
  IHealthApi,
  ILifecycleApi,
  IMetadataStore,
  IMetricsApi,
  IMiddlewareApi,
  IOpenApiApi,
  IPlugin,
  IPluginContext,
  IRouterApi,
  IRouteUrls,
  MiddlewareOptions,
  RouteInfo,
  RouteVersionSelector,
  DispatchOptions,
  StartOptions,
} from './plugin.ts';

// Domain service contracts
export type { IOpenApiService } from './services/openapi.ts';
export type { CompiledResponseSchema, IResponseSchemaService } from './services/response-schema.ts';
/** Request-bound services and typed service tokens (M130). */
export {
  RequestServiceUnavailableError,
  requestService,
  resolveRequestService,
  serviceToken,
  requestServiceToken,
} from './services/request-service.ts';
export type {
  RequestBoundService,
  ServiceToken,
  RequestServiceToken,
  TokenEntry,
} from './services/request-service.ts';
export type { ILogger, LogMetadata } from './services/logger.ts';
export type { IConfig } from './services/config.ts';
export { validatedStateKey } from './services/validation.ts';
export type {
  IValidationService,
  ValidationMiddlewareOptions,
  ValidationIssue,
  ValidationTarget,
} from './services/validation.ts';
export type {
  HealthCheckResult,
  HealthIndicatorFn,
  HealthIndicatorOptions,
  HealthReport,
  IHealthIndicator,
  IHealthService,
} from './services/health.ts';
export type {
  ICounter,
  IGauge,
  IHistogram,
  IMetric,
  IMetricsService,
  ISummary,
  MetricConfig,
  MetricOptions,
} from './services/metrics.ts';
export type {
  IAuthorizationService,
  IAuthService,
  IAuthStrategy,
  IJwtService,
  IPrincipal,
  IPrincipalActor,
  JwtSignOptions,
  RbacConfig,
  RoleDefinition,
} from './services/auth.ts';
export type {
  AnonymousPolicyCheck,
  IAuthorizationPolicyService,
  PolicyAbility,
  PolicyAbilityInfo,
  PolicyCheck,
  PolicyDefinition,
  PolicyRef,
  PolicyTarget,
} from './services/authorization-policies.ts';
export {
  isScopeType,
  MAX_SCOPE_ID_LENGTH,
  SCOPED_RBAC_POLICY,
  scopedPermissionAbility,
  scopedRoleAbility,
} from './services/scoped-authorization.ts';
export type {
  GrantQuery,
  IGrantSource,
  IScopedRoleSource,
  ScopedGrant,
  ScopedRbacTarget,
  ScopedRoleDefinition,
  ScopeRef,
} from './services/scoped-authorization.ts';
export { scopeFromParam, scopeFromTenant } from './services/scope-sources.ts';
export type { ScopeSource } from './services/scope-sources.ts';
export type {
  AuthMethod,
  IAuthSessionService,
  PendingSignIn,
  SignInOptions,
  SignInOutcome,
} from './services/auth-session.ts';
export { DATA_CLASSIFICATIONS, DEFAULT_SECRET_FIELD_PATTERNS } from './redaction/classification.ts';
export type { DataClassification } from './redaction/classification.ts';
export { createMaskRedactor, eraseRedactor } from './redaction/redactors.ts';
export type { MaskOptions, RedactionContext, Redactor } from './redaction/redactors.ts';
export type { FieldRedaction, RedactionPolicy } from './redaction/policy.ts';
export { createRedactionService, maskUrlUserinfo } from './redaction/redaction-service.ts';
export type { IRedactionService } from './redaction/redaction-service.ts';
export type {
  EntityKey,
  FilterComparison,
  FilterExpression,
  FilterOperator,
  IAdapterTransaction,
  IDatabaseAdapter,
  IDataSource,
  IOrmAdapter,
  ITransaction,
  ITransactionIsolationSupport,
  NormalizedQuery,
  OrderDirection,
  PageResult,
  TransactionIsolationLevel,
  TransactionOptions,
} from './services/database.ts';
// Portable keyset-cursor codec + predicate (§3.8). Pure and zero-dependency, so
// it lives in `common` and is reached by every adapter — including
// `cloudflare-plugin`, which cannot import `database-plugin` (AI_GUIDELINES §2.2).
export {
  assertCursorKinds,
  decodeCursor,
  encodeCursor,
  keysetAfter,
  keysetPredicate,
} from './services/cursor.ts';
export type {
  CursorExactTime,
  CursorMissing,
  CursorPayload,
  CursorValue,
  KeysetClause,
} from './services/cursor.ts';
export { mintNextCursor, resolveKeysetSort, sortFingerprint } from './services/cursor.ts';
export type { ICacheStore } from './services/cache.ts';
// Cache service contract — `getOrSet` beside the store methods, so
// `@Cacheable` can resolve the token without naming the cache plugin.
export type { GetOrSetOptions, ICacheService } from './services/cache.ts';
export type { EventHandler, IDomainEvent, IEventBus, Unsubscribe } from './services/events.ts';
export {
  DEDUPLICATION_ID_HEADER,
  isValidPublishId,
  MAX_PUBLISH_HEADER_NAME_BYTES,
  MAX_PUBLISH_HEADER_VALUE_BYTES,
  MAX_PUBLISH_HEADERS,
  MAX_PUBLISH_ID_BYTES,
  ORDERING_KEY_HEADER,
  DEFAULT_BATCH_MAX_SIZE,
  DEFAULT_BATCH_MAX_WAIT_MS,
  parseBatchSubscribeOptions,
  chunkBatch,
  parsePublishOptions,
  publishHeaderNameProblem,
  publishHeaderValueProblem,
  publishIdProblem,
  RESERVED_HEADER_NAMES,
  RESERVED_HEADER_PREFIXES,
} from './services/messaging.ts';
export {
  checkMessageHandler,
  checkMessageTopic,
  checkSerializedMessage,
  hasTopicWildcard,
  refuseTopicWildcard,
} from './messaging/arguments.ts';
export type {
  BatchMessage,
  BatchMessageHandler,
  BatchSubscribeOptions,
  IMessageBroker,
  ISubscription,
  ParsedBatchBounds,
  MessageHandler,
  MessageMetadata,
  ParsedPublishOptions,
  PublishOptions,
  RequestHandler,
  RequestOptions,
  SubscribeOptions,
} from './services/messaging.ts';
export type {
  AddJobOptions,
  IJob,
  IQueue,
  JobProcessor,
  JobProgress,
  JobState,
  JobStateRecord,
  ProcessOptions,
  QueueRateLimit,
  RecurringOptions,
  RecurringSchedule,
} from './services/queue.ts';
export type { ISecretManager } from './services/secrets.ts';
export { assertFieldKeyIds, createFieldKeyring } from './services/field-keys.ts';
export type { FieldKeyMaterial, IFieldKeyring } from './services/field-keys.ts';
export type {
  ISignedValues,
  SignedValueResult,
  SignRouteOptions,
  SignUrlOptions,
  SignValueOptions,
  VerifyUrlOptions,
  VerifyValueOptions,
} from './services/signed-values.ts';
export type {
  AccountFlowCallOptions,
  EmailVerificationOutcome,
  EmailVerificationSendOutcome,
  IAccountFlows,
  PasswordResetOutcome,
} from './services/account-flows.ts';
export type { AuditEntry, IAuditLogger } from './services/audit.ts';
export type {
  BackoffStrategy,
  BulkheadPolicy,
  CircuitBreakerCountPolicy,
  CircuitBreakerPolicy,
  CircuitBreakerRatePolicy,
  CircuitState,
  HardenedCall,
  ICircuitBreaker,
  IResiliencePolicy,
  IResilienceService,
  ResilientCall,
  RetryPolicy,
  WrapOptions,
} from './services/resilience.ts';
// Circuit-breaker trip rule (the SDK client's breaker runs on it)
export {
  breakerOutcomeOf,
  breakerPolicyRangeError,
  createBreakerWindow,
} from './services/breaker-window.ts';
export type {
  BreakerOutcome,
  BreakerOutcomeContext,
  IBreakerWindow,
} from './services/breaker-window.ts';
export type {
  ByteRange,
  IStorage,
  ListObjectsOptions,
  ListObjectsResult,
  PutObjectOptions,
  SignedUpload,
  SignedUploadUrlOptions,
  SignedUrlOptions,
  StorageObjectDetails,
  StorageObjectSummary,
} from './services/storage.ts';
export type {
  IMailer,
  IMailEventSource,
  MailAttachment,
  MailEnvelope,
  MailEvent,
  MailInterceptor,
  MailMessage,
  MailSendResult,
} from './services/mail.ts';
export type { ParsedMailAddress } from './services/mail.ts';
export { parseMailAddress } from './services/mail.ts';
export type {
  ChannelSendResult,
  INotificationInbox,
  INotificationStore,
  INotifier,
  NotificationListOptions,
  NotificationMessage,
  NotificationPage,
  StoredNotification,
} from './services/notification.ts';
export type { FlagContext, IFeatureFlags } from './services/feature-flags.ts';
export type {
  IMultiTenancyService,
  ITenant,
  ITenantUnitOfWork,
  ITenantDataStore,
  ITenantIsolationStrategy,
  ITenantRegistry,
  ITenantRepository,
  ITenantResolver,
} from './services/tenancy.ts';
export { INBOX_RECORD_KIND } from './services/inbox.ts';
export type {
  IInboxStore,
  InboxFailureUpdate,
  InboxIds,
  InboxRecord,
  InboxReleaseOutcome,
  InboxStatus,
  InboxStoreStats,
} from './services/inbox.ts';
export { OUTBOX_RECORD_KIND } from './services/outbox.ts';
export type {
  IOutboxStore,
  IOutboxWriteScope,
  OutboxKey,
  OutboxRecord,
  OutboxStatus,
  OutboxStoreStats,
  OutboxTransition,
} from './services/outbox.ts';
// Data-change hooks — the subscription seam the database plugin serves
// under `CAPABILITIES.DATA_CHANGES`, beside the outbox port it shares a
// transaction scope with.
export type {
  DataChangeEvent,
  DataChangeSubscription,
  IDataChangeSource,
} from './services/data-changes.ts';
// Transaction scope — the seam a background refresh or `getOrSet`
// loader runs through so it never joins the caller's database transaction.
export type { ITransactionScope } from './services/transaction-scope.ts';
// Transaction runner — the seam `@Transactional` runs a method through;
// `IDatabaseService` extends it.
export type { ITransactionRunner } from './services/transaction-runner.ts';
// Authentication events — the subscription seam the auth plugin
// serves under `CAPABILITIES.AUTH_EVENTS`: sign-in completions, refusals and
// sign-outs (best-effort, with stated exceptions), with the submitted identifier and secret kept out of a
// failure event by contract.
export type {
  AuthenticationEvent,
  AuthenticationEventMethod,
  AuthenticationEventReason,
  IAuthEventSource,
} from './services/auth-events.ts';
export type {
  CqrsCommand,
  CqrsQuery,
  CqrsRequest,
  ICommandBus,
  ICommandHandler,
  ICqrsFacade,
  IPipelineBehavior,
  IQueryBus,
  IQueryHandler,
} from './services/cqrs.ts';
// Ingress behaviour contracts + shared composer (M86) — the sibling of the
// CQRS contracts above, not a widening of them; the composer is shared by the
// CQRS pipeline and the four non-HTTP ingress chains.
export { composeBehaviorChain } from './services/ingress.ts';
export type {
  BehaviorLike,
  IIngressBehavior,
  IngressContext,
  IngressKind,
} from './services/ingress.ts';
// Idempotency port, service contract and option types (M109a). The mechanism
// lives in `@setu-ts/idempotency-plugin`; only the contracts are shared so the
// store adapters (memory, Redis, Durable Object) and the decorator plugin can
// consume them without importing one another (AI_GUIDELINES §2.2).
export { IDEMPOTENCY_RECORD_KIND } from './services/idempotency.ts';
export type {
  IdempotencyClaimRequest,
  IdempotencyClaimResult,
  IdempotencyFingerprintSource,
  IdempotencyKeySource,
  IdempotencySettleResult,
  IdempotentIngressCommonOptions,
  IdempotentIngressOptions,
  IdempotentRouteOptions,
  IdempotentWithinOptions,
  IdempotentWithinResult,
  IIdempotencyService,
  IIdempotencyStore,
  IngressIdempotencyFingerprintSource,
  IngressIdempotencyKeySource,
  ITransactionalIdempotencyStore,
  TransactionalIdempotencyClaim,
  TransactionalIdempotencyRecord,
} from './services/idempotency.ts';
export type {
  CronScheduleOptions,
  IScheduler,
  RetryOptions,
  ScheduledJob,
  ScheduleOptions,
  SchedulerBackoff,
  SchedulerJobHandler,
} from './services/scheduler.ts';
export { CRON_PRESETS } from './scheduling/cron-presets.ts';
export type {
  ISpan,
  ITelemetryService,
  SpanAttributeValue,
  SpanContext,
  SpanKind,
  SpanOptions,
  SpanStatus,
  TelemetryContext,
} from './services/telemetry.ts';
export { TELEMETRY_CONTEXT_OPAQUE } from './services/telemetry.ts';
export { TELEMETRY_SPAN_KEY } from './telemetry-span-key.ts';
export { requestErrorFields, requestTraceFields } from './errors/request-error-fields.ts';
export { onResponseEnd } from './http/response-end.ts';
export type { ResponseEnd } from './http/response-end.ts';

// Kernel diagnostics read contracts (M98a) — the pull-only DTO projection the
// kernel's optional `IApplication.diagnostics` reader serves — plus the
// minimized health-observation (M98d), value-free configuration provenance
// (M98e), queue attempt, outcome and depth observation (M98f), completed-span
// trace observation (M98g), cache operation counter (M98i), and authorization
// decision explanation (M98h) inspector contracts
export type {
  AuthorizationCoverage,
  AuthorizationDecisionObservation,
  AuthorizationDecisionOperation,
  AuthorizationDecisionReason,
  AuthorizationDecisionStep,
  AuthorizationDiagnosticsBatch,
  AuthorizationSourceState,
  CacheDiagnosticsOperation,
  CacheDiagnosticsRecord,
  CacheDiagnosticsResponse,
  CacheDiagnosticsSnapshot,
  ConfigDiagnosticsSnapshot,
  ConfigProvenanceEntry,
  ConfigProvenanceOrigin,
  ConfigSchemaEffect,
  DiagnosticsBatch,
  DiagnosticsEdge,
  DiagnosticsEdgeKind,
  DiagnosticsEvent,
  DiagnosticsEventKind,
  DiagnosticsEventOutcome,
  DiagnosticsEventStage,
  DiagnosticsFailureCode,
  DiagnosticsInspectorState,
  DiagnosticsNode,
  DiagnosticsNodeKind,
  DiagnosticsSnapshot,
  DiagnosticsSnapshotState,
  EventDiagnosticsCoverage,
  EventDiagnosticsRecord,
  EventDiagnosticsResponse,
  EventDiagnosticsSnapshot,
  EventDiagnosticsState,
  EventObservationOperation,
  HealthDiagnosticsObservation,
  HealthDiagnosticsSnapshot,
  HealthObservationState,
  IAuthorizationDiagnosticsSource,
  ICacheDiagnosticsSource,
  IConfigDiagnosticsSource,
  IDiagnosticsSource,
  IEventDiagnosticsSource,
  IHealthDiagnosticsSource,
  IOutboundHttpDiagnosticsSource,
  IQueueDiagnosticsSource,
  IRealtimeDiagnosticsSource,
  ISchedulerDiagnosticsSource,
  IStorageDiagnosticsSource,
  ITraceDiagnosticsSource,
  OutboundHttpDiagnosticsRecord,
  OutboundHttpDiagnosticsResponse,
  OutboundHttpDiagnosticsSnapshot,
  OutboundHttpStatusClass,
  QueueAttemptObservation,
  QueueDepthCoverage,
  QueueDepthCycleCoverage,
  QueueDepthObservation,
  QueueDepthScope,
  QueueDiagnosticsBatch,
  QueueDiagnosticsFailure,
  QueueDiagnosticsSourceBatch,
  QueueDiagnosticsSourceStatus,
  QueueProcessorOutcome,
  QueueSettlementState,
  QueueSourceAttemptObservation,
  QueueSourceDepthObservation,
  QueueSourceFailure,
  QueueSourceState,
  RealtimeDiagnosticsGauges,
  RealtimeDiagnosticsRecord,
  RealtimeDiagnosticsResponse,
  RealtimeDiagnosticsSnapshot,
  RealtimeGaugeState,
  RealtimeObservationOperation,
  RealtimeSourceKind,
  SchedulerDiagnosticsOperation,
  SchedulerDiagnosticsRecord,
  SchedulerDiagnosticsResponse,
  SchedulerDiagnosticsSnapshot,
  StorageDiagnosticsOperation,
  StorageDiagnosticsRecord,
  StorageDiagnosticsResponse,
  StorageDiagnosticsSnapshot,
  TraceCoverage,
  TraceDiagnosticsBatch,
  TraceInstrumentationKind,
  TraceLinkRelationship,
  TraceObservation,
  TraceOutcome,
  TraceParentVisibility,
  TraceSamplerDescription,
  TraceSourceState,
} from './services/diagnostics.ts';
// Realtime lifecycle observations (M98l) — the one collector the WebSocket,
// SSE and realtime-backplane plugins share, since none may import another
export {
  compileRealtimeDiagnosticsAlias,
  createRealtimeObservationCollector,
} from './diagnostics/realtime-observations.ts';
export type {
  IRealtimeObservationCollector,
  RealtimeDiagnosticsOptions,
  RealtimeGaugeReading,
  RealtimeObservationCollectorInit,
} from './diagnostics/realtime-observations.ts';

// SSE contracts
export type { ISseConnection, ISseService, SseChannel, SseMessage } from './services/sse.ts';
export type {
  IRealtimeBackplane,
  RealtimeFrame,
  RealtimeFrameHandler,
  RealtimeFrameKind,
  RealtimeLinkChange,
} from './services/realtime.ts';
export { REALTIME_FRAME_EXCEPT_IDS_LIMIT } from './services/realtime.ts';
export { hasConnectionLinks } from './services/realtime-links.ts';
export type { IRealtimeConnectionLink, IRealtimeLinkBackplane } from './services/realtime-links.ts';
export { decodeFrameData, encodeFrameData } from './realtime-codec.ts';
export type { EncodedPayload } from './realtime-codec.ts';
// Realtime event envelope: per-event gateway routing and acknowledgements
export { NO_ACKNOWLEDGEMENT, parseEventFrame, sendEvent } from './realtime-events.ts';
export type { ParsedEventFrame, RealtimeEvent } from './realtime-events.ts';

// Cloudflare Workers env partition — shared by `runtime` and `cloudflare-plugin`
export { splitWorkerEnv } from './cloudflare.ts';
export type { SplitWorkerEnv } from './cloudflare.ts';

// WebSocket contracts
export type {
  IWebSocketConnection,
  IWebSocketService,
  IWebSocketTransport,
  RoomBroadcastOptions,
  WebSocketCloseEvent,
  WebSocketConnectionContext,
  WebSocketEventHandler,
  WebSocketEventSink,
  WebSocketGuardDecision,
  WebSocketHandlers,
  WebSocketReadyState,
  WebSocketRoom,
  WebSocketRouteOptions,
  WebSocketUpgradeDecision,
  WebSocketUpgradeGuard,
  WebSocketUpgradeRouter,
} from './services/websocket.ts';

// gRPC contracts
export type {
  GrpcClientOptions,
  GrpcClientTlsOptions,
  GrpcServiceDefinition,
  GrpcServiceRegistration,
  GrpcServingStatus,
  RpcCall,
  RpcReply,
  RpcTransport,
  IGrpcService,
  RpcFetchHandler,
} from './services/grpc.ts';

// GraphQL contracts
export type {
  GraphqlConnectionInfo,
  GraphqlExecutionOutcome,
  GraphqlExecutionResult,
  GraphqlFormattedError,
  GraphqlOperationContext,
  GraphqlRequestParams,
  GraphqlSubscriptionOutcome,
  IGraphqlService,
} from './services/graphql.ts';

// SSR contracts
export type { ISsrService } from './services/ssr.ts';

// View rendering contracts
export { resolveViewEngine } from './services/view.ts';
export type { Component, IViewEngine } from './services/view.ts';

// Localization contracts
export type {
  ILocalizer,
  LocalizationMessage,
  MessageCatalogue,
  PluralForms,
} from './services/localization.ts';

// Session contracts
export { SESSION_TENANT_BINDING_KEY, tenantBindingMismatch } from './services/session.ts';
export { CSRF_TOKEN_ACCESS_STATE_KEY } from './services/csrf-token-access.ts';
export {
  markPerVisitorResponse,
  PER_VISITOR_RESPONSE_STATE_KEY,
  PRIVATE_NO_STORE,
} from './services/per-visitor-response.ts';
export { cspNonceOf } from './csp-nonce.ts';
export type { CspNonceSlot } from './csp-nonce.ts';
export { COOKIE_DEPENDENT_RESPONSE_STATE_KEY } from './services/cookie-dependent-response.ts';
export type { ICsrfTokenAccess } from './services/csrf-token-access.ts';
export type {
  ISession,
  ISessionService,
  ISessionStore,
  SessionData,
  SessionPersistence,
  SessionView,
} from './services/session.ts';

// Service discovery contracts
export type {
  IServiceDiscovery,
  LoadBalanceStrategy,
  PickOptions,
  ServiceInstance,
  ServiceOutcome,
} from './services/service-discovery.ts';

// Cookie codec (shared by the session plugin and the decorator plugin's @Cookie)
export { parseCookie, serializeCookie } from './cookie.ts';
export { cacheControlDirectives, parseCacheControl } from './cache-control.ts';
export type { CacheControlDirective } from './cache-control.ts';
export { accessWasDecided, markAccessDecided } from './services/access-decided.ts';
export { encodeRedirectLocation } from './redirect-location.ts';
export type { CookieAttributes } from './cookie.ts';

// IP addresses: the one canonical form and the 128-bit value every package compares
export { ipv6ToBigInt, normalizeIp } from './ip-address.ts';

// Worker pool contracts
export type {
  IWorkerPool,
  TaskPoolStats,
  WorkerErrorShape,
  WorkerReadySignal,
  WorkerRunOptions,
  WorkerTaskReply,
  WorkerTaskRequest,
} from './services/worker-pool.ts';
export {
  assertTransferList,
  isWorkerReadySignal,
  isWorkerTaskReply,
  isWorkerTaskRequest,
} from './services/worker-pool.ts';

export { hasForbiddenAliasCharacter } from './diagnostics/alias.ts';

export type { WritePrecondition, WritePreconditionCheck } from './services/write-precondition.ts';
export { checkWritePrecondition } from './services/write-precondition.ts';

/** Shared connection-outage classifier and network errno vocabulary. */
export { isConnectionFault, isConnectionFaultCode } from './errors/connection-fault.ts';

/**
 * Backend-fault classification: whether a thrown driver error means the call
 * was not applied (503) or may have been applied (504).
 */
export {
  BackendOutcomeUnknownError,
  BackendUnavailableError,
  toBackendFault,
} from './errors/backend-fault.ts';
export type { BackendFault } from './errors/backend-fault.ts';
// Storage object not found (M143r) — the 404-hinted error every storage backend throws
export { StorageObjectNotFoundError } from './errors/storage-object-not-found.ts';
// Whether a rejection is the answer to an abort, for work that is stopped by its signal
export { isAbortRejection } from './abort-rejection.ts';
// Background work and app services (M149): named refusals shared by the queue,
// messaging and storage implementations
export {
  DuplicateProcessorError,
  JobPriorityUnsupportedError,
  JobStateUnavailableError,
  JobTimeoutError,
  QueueRateLimitUnsupportedError,
  QueueShutdownError,
} from './errors/queue.ts';
export {
  BatchConsumptionUnsupportedError,
  ScheduledDeliveryUnsupportedError,
} from './errors/messaging.ts';
export { StorageOperationUnsupportedError } from './errors/storage-operation-unsupported.ts';

export { ReconnectSupervisor } from './reconnect/reconnect-supervisor.ts';
export type {
  ReconnectMode,
  ReconnectSupervisorOptions,
} from './reconnect/reconnect-supervisor.ts';
export { fullJitterDelay } from './reconnect/reconnect-supervisor.ts';

export {
  closeOwnedRedisClient,
  closesGivenRedisClient,
  openGivenRedisClient,
} from './redis/client-ownership.ts';
export { fromNodeRedis } from './redis/node-redis-adapter.ts';
export type {
  NodeRedisClientLike,
  NodeRedisClientFactory,
  NodeRedisAdapterOptions,
  NodeRedisAdapter,
} from './redis/node-redis-adapter.ts';
/** Strict dotenv parser shared by config loading and workspace deploy (M122). */
export { parseEnv } from './env-file.ts';

export { RouteRegistrationError } from './errors/route-registration.ts';
export { ResponseSchemaError } from './errors/response-schema.ts';

/** Durable run contracts and persisted JSON rows. */
export type {
  IAgentRunService,
  IAgentRunStore,
  AgentRunRow,
  AgentRunEntryRow,
  AgentRunChunkBatch,
  AgentRunApprovalRow,
  AgentRunStatus,
  AgentRunJson,
  AgentRunView,
  AgentRunApprovalView,
  AgentRunSweepReport,
  AgentRunListQuery,
  AgentRunListPage,
  AgentRunPendingQuery,
  AgentRunPendingPage,
  AgentRunSummary,
  AgentRunListOptions,
  AgentRunList,
  AgentRunPendingApproval,
  AgentRunApprovalListOptions,
  AgentRunApprovalList,
} from './services/agent-runs.ts';
/** Durable run errors and their value-free HTTP hints. */
export {
  AgentRunNotFoundError,
  AgentRunStateError,
  AgentRunApprovalError,
  AgentRunDefinitionError,
  AgentRunLeaseLostError,
  AgentRunStoreUnavailableError,
} from './errors/agent-runs.ts';

export type { CapabilityServices, UnboundCapability } from './capability-services.ts';
/** Stable database problem identities. @since 0.14.0 */
export { ERROR_TYPE_BASE, DATABASE_PROBLEM_TYPES } from './errors/problem-types.ts';
/** Options for joining an audit write to a transaction. @since 0.14.0 */
export type { AuditLogOptions } from './services/audit.ts';

export { callbackAnswers, describeValueKind, observeCallback, optionChecks } from './checks.ts';
export type { CallbackAnswers, NumberRange, OptionChecks } from './checks.ts';
export { isMissingFileError, isUnreachablePathError } from './errors/missing-file.ts';
export { isSecretNotFound, SecretNotFoundError } from './errors/secret-not-found.ts';

export { assertStorageKey, storageKeyRefusal } from './services/storage-key.ts';

export { guardLogger } from './services/guarded-logger.ts';

export type {
  AppRoutes,
  JoinPath,
  KnownRouteName,
  PathParams,
  RouteName,
  RouteParams,
  UrlArguments,
  UrlParams,
} from './route-types.ts';
