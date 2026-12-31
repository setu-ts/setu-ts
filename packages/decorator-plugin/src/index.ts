/**
 * @module
 *
 * Optional decorator and metadata system plugin.
 *
 * Provides decorators (`@Controller`, `@Get`, `@Params`, …) as
 * syntactic sugar over the kernel's programmatic API. Decorators capture
 * metadata in a plain {@linkcode MetadataStore}; the `DecoratorPlugin` reads
 * that store at registration time and registers routes, services, and
 * middleware with the kernel. No reflection (`reflect-metadata`) is required.
 *
 * The metadata decorators are inert unless the `DecoratorPlugin` is
 * registered. The four data decorators — `@Transactional`, `@Cacheable`,
 * `@CacheEvict` and `@Retryable` — are NOT: on an instance `DecoratorPlugin`
 * never built they reject with {@linkcode DecoratedMethodUnboundError}, and
 * at start the plugin refuses a decorated method whose capability has no
 * provider.
 *
 * Every export here is public API and documented in PUBLIC_API.md
 * (AI_GUIDELINES §10).
 */

// --- Metadata store ---
export { MetadataStore, metadataStore } from './metadata/metadata-store.ts';
export type { ParameterMetadata, ParameterType } from './metadata/metadata-store.ts';

// --- Controller decorators ---
export { Controller, Version } from './decorators/controller.ts';

// --- HTTP method decorators ---
export {
  Delete,
  Get,
  Head,
  MaxBodyBytes,
  Options,
  Patch,
  Post,
  Put,
  RouteName,
} from './decorators/http.ts';
export type { HttpMethodDecorator } from './decorators/http.ts';

// --- Non-HTTP ingress decorators ---
export {
  CommandHandler,
  Cron,
  Delay,
  Every,
  Gateway,
  OnClose,
  OnEvent,
  OnJobEvent,
  OnMessage,
  OnOpen,
  type OnJobEventType,
  Processor,
  QueryHandler,
  Respond,
  Subscribe,
  SubscribeBatch,
  Subscription,
  UseIngressBehaviors,
  UsePipelineBehaviors,
} from './decorators/ingress.ts';

// --- gRPC decorators ---
export { GrpcMethod, GrpcService } from './decorators/grpc.ts';

// --- Positional parameter binding ---
export {
  Body,
  Cookie,
  Ctx,
  Service,
  CurrentUser,
  Custom,
  Header,
  Param,
  Params,
  Query,
} from './decorators/params.ts';
export type { ParamSource, SourceValues } from './decorators/params.ts';

// --- Standard decorator kinds ---
export type {
  SetuClassDecorator,
  SetuClassOrMethodDecorator,
  SetuMethodDecorator,
} from './metadata/context-bridge.ts';

// --- Injection decorators ---
export { Module } from './decorators/module.ts';
export type { ModuleOptions } from './decorators/module.ts';
export { Inject, Injectable, Optional } from './decorators/injection.ts';
export type { InjectableOptions, InjectToken, OptionalToken } from './decorators/injection.ts';

// --- Security decorators ---
export { Permissions, Public, Roles } from './decorators/security.ts';

// --- Response-shaping decorators ---
export { HttpCode, Redirect, ResponseHeader } from './decorators/response.ts';
export { Idempotent } from './decorators/idempotency.ts';
export { McpTool } from './decorators/mcp.ts';

// --- Authorization policies (M110a) ---
export { Ability, Policy, RequirePolicy } from './decorators/policy.ts';
export { ScopedPermissions, ScopedRoles } from './decorators/scoped.ts';
export type { AbilityOptions, PolicyClassAbility, PolicyClassTarget } from './decorators/policy.ts';

// --- View decorators ---
export { Render } from './decorators/view.ts';
export type { RenderDecorator } from './decorators/view.ts';

// --- Declarative data decorators ---
export { Cacheable, CacheEvict } from './decorators/caching.ts';
export type {
  CacheEvictAllEntriesOptions,
  CacheEvictByKeyOptions,
  CacheEvictOptions,
  CacheableOptions,
} from './decorators/caching.ts';
export { Transactional } from './decorators/transactional.ts';
export type { TransactionalOptions } from './decorators/transactional.ts';
export { Retryable } from './decorators/retryable.ts';
export { DecoratedMethodUnboundError } from './metadata/method-binding.ts';
export type {
  CacheableMethodDecorator,
  CacheEvictMethodDecorator,
  InterceptingMethodDecorator,
} from './metadata/method-binding.ts';

// --- Pipeline decorators ---
export { UseFilters, UseGuards, UseInterceptors, UseMiddleware } from './decorators/pipeline.ts';
export type { MiddlewareLike, UseMiddlewareOptions } from './decorators/pipeline.ts';

// --- Validation decorators ---
export { ValidateBody, ValidateParams, ValidateQuery } from './decorators/validation.ts';

// --- OpenAPI decorators ---
export { ApiOperation, ApiResponse, ApiTags } from './decorators/openapi.ts';
export type { ApiOperationConfig, ApiResponseConfig } from './decorators/openapi.ts';

// --- Custom decorator factories ---
export { createDecorator } from './decorators/custom.ts';

// --- Parameter resolver ---
export {
  clearParameterResolvers,
  getParameterResolver,
  parseCookies,
  registerParameterResolver,
  resolveParameter,
  resolveParameters,
} from './resolvers/parameter-resolver.ts';
export type { CustomParameterResolver } from './resolvers/parameter-resolver.ts';

// --- Controller discovery ---
export { discoverControllers } from './discovery/controller-discovery.ts';
export type {
  DiscoveryOptions,
  DiscoveryResult,
  ModuleImporter,
} from './discovery/controller-discovery.ts';

// --- Plugin factory ---
export { DecoratorPlugin } from './plugin/decorator-plugin.ts';
export type { DecoratorPluginOptions } from './plugin/decorator-plugin.ts';
