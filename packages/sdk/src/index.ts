/**
 * @module
 *
 * `@setu-ts/sdk` — Portable, zero-npm-dependency client SDK for
 * consuming Setu-TS APIs.
 *
 * Exports the runtime client surface: interfaces, factories, error classes,
 * re-exported common policy types, and `createDefaultClientTiming`.
 */

// Factory
export { createClient } from './sdk.ts';

// Interfaces and types
export type {
  ClientIdempotencyOptions,
  ClientOptions,
  ClientRateLimitPolicy,
  ClientRequest,
  ClientRequestContext,
  ClientRequestInterceptor,
  ClientResponse,
  ClientResponseInterceptor,
  ClientRetryPolicy,
  IClientTiming,
  IHttpClient,
  OperationRequestOptions,
} from './http/contracts.ts';

// Re-exported common types
export type { BackoffStrategy, CircuitBreakerPolicy, RetryPolicy } from './http/contracts.ts';

// Outbound HTTP attempt observations (M98n)
export { createObservedFetch } from './http/observed-fetch.ts';
export type { ObservedFetch, ObservedFetchOptions } from './http/observed-fetch.ts';

// Timing
export { createDefaultClientTiming } from './http/timing.ts';

// Auth interceptors
export {
  createApiKeyAuthInterceptor,
  createBearerAuthInterceptor,
} from './auth/auth-interceptor.ts';

// Distributed trace propagation
export { createTraceContextInterceptor } from './trace/trace-context-interceptor.ts';

// Errors
export {
  ClientCircuitOpenError,
  HttpClientError,
  OpenApiCodegenError,
  RealtimeAckError,
  RealtimeAckTimeoutError,
  RealtimeDisconnectedError,
} from './errors.ts';

// Codegen
export { generateOpenApiClient } from './codegen/openapi-codegen.ts';
export type { OpenApiCodegenOptions } from './codegen/openapi-codegen.ts';
export type {
  SdkOpenApiDocument,
  SdkOpenApiOperation,
  SdkOpenApiParameter,
  SdkOpenApiPathItem,
  SdkOpenApiRequestBody,
  SdkOpenApiResponse,
  SdkOpenApiSchema,
} from './codegen/openapi-types.ts';

// Realtime clients
export { createSseClient } from './realtime/sse-client.ts';
export type {
  ISseClient,
  RawSseEvent,
  SseClientOptions,
  SseClientState,
  SseEvent,
  SseEventMap,
  SseReconnectOptions,
} from './realtime/sse-contracts.ts';
export { createRealtimeClient } from './realtime/realtime-client.ts';
export type {
  IRealtimeClient,
  IWebSocketTransport,
  RealtimeClientOptions,
  RealtimeClientState,
  RealtimeMessage,
  RealtimeReconnectOptions,
  RealtimeRequestOptions,
  WebSocketFactory,
} from './realtime/websocket-contracts.ts';
