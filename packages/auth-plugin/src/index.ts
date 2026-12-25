/**
 * @module
 *
 * Authentication and authorization plugin for Setu-TS.
 *
 * Provides JWT and API key authentication, local credentials verification,
 * and RBAC authorization with role hierarchy.
 *
 * @example
 * ```typescript
 * import { AuthPlugin, requireAuth, requireRole } from '@setu-ts/auth-plugin';
 *
 * app.register(AuthPlugin({
 *   jwt: { secret: process.env.JWT_SECRET! },
 *   rbac: {
 *     roles: {
 *       admin: { permissions: ['*'], inherits: ['user'] },
 *       user: { permissions: ['users:read'] },
 *     },
 *   },
 * }));
 * app.router.get('/protected', { middleware: [requireAuth()], handler });
 * ```
 */

// Plugin factory
export { AuthPlugin } from './plugin/auth-plugin.ts';
export type { AuthMiddlewareOption, AuthPluginOptions } from './interfaces/index.ts';
export type { ResourceServerOptions } from './interfaces/index.ts';
export {
  AuthenticationUnavailableError,
  AuthPluginConfigurationError,
  InvalidPrincipalError,
  SamlRuntimeLoadError,
} from './errors.ts';

// Option types
export type { JwtOptions } from './interfaces/index.ts';
export type { ApiKeyOptions } from './interfaces/index.ts';
export type { LocalOptions } from './interfaces/index.ts';
export type { SessionAuthOptions } from './interfaces/index.ts';
export type { AuthorizationDiagnosticsOptions } from './interfaces/index.ts';
export type {
  IAuthHttp,
  IssuerAlgorithm,
  IssuerKeySource,
  TrustedIssuer,
} from './interfaces/index.ts';
export type {
  OAuth2Provider,
  OidcProvider,
  ProviderTokens,
  RefreshPrincipal,
  SamlModule,
  SamlProfile,
  SamlProvider,
  SessionStamp,
  SignInConfig,
  SignInProvider,
  SignInProviderBase,
  TokenEndpointAuth,
} from './interfaces/index.ts';

// Exported utilities
export { MalformedPasswordHashError, PasswordHasher } from './services/password-hasher.ts';
export type { PasswordHasherOptions } from './services/password-hasher.ts';

// Middleware
export { authMiddleware } from './middleware/auth-middleware.ts';
export {
  DEFAULT_RATE_LIMIT_EXCLUDED_PATHS,
  defaultRateLimitKey,
  rateLimitMiddleware,
} from './middleware/rate-limit-middleware.ts';
export type { RateLimitOptions } from './middleware/rate-limit-middleware.ts';

// Guards
export { requireAuth } from './guards/index.ts';
export type { RequireAuthOptions } from './interfaces/index.ts';
export { safeReturnTo } from './sign-in/return-to.ts';
export { requireScopes } from './guards/index.ts';
export { requireRole } from './guards/index.ts';
export { requirePermission } from './guards/index.ts';
export { requireAnyRole } from './guards/index.ts';
export { requireAllPermissions } from './guards/index.ts';
export { requireMfa } from './guards/index.ts';

// Signed values, signed route URLs and account flows (M147)
export { requireSignedUrl } from './guards/signed-url-guard.ts';
export type { RequireSignedUrlOptions } from './guards/signed-url-guard.ts';
export { AccountFlowConfigurationError } from './errors.ts';
export type {
  AccountDirectory,
  AccountFlowOptions,
  AccountFlowsOptions,
  AccountMailOptions,
  AccountRecord,
  AccountScope,
  AuthEventOptions,
  SignedValuesOptions,
} from './interfaces/index.ts';
export { publicRoute } from './guards/index.ts';

// Authorization policies (M110a)
export { definePolicy } from './policies/define-policy.ts';
export { requirePolicy } from './policies/policy-guard.ts';
export { AuthorizationDeniedError, UnknownPolicyError } from './policies/errors.ts';
export type { PolicyDenial } from './policies/errors.ts';

// Scoped RBAC (M110b)
export { requireScopedPermission, requireScopedRole } from './scoped/scoped-guards.ts';
export type { ScopedGuardOptions } from './scoped/scoped-guards.ts';
export { GrantResolutionError } from './scoped/errors.ts';
export type { GrantResolutionReason } from './scoped/errors.ts';
export type {
  ClaimsGrantMapper,
  GrantSourceConfig,
  ScopedRbacOptions,
  ScopedRbacTiming,
  ScopedRoleLimit,
  StaticGrant,
} from './interfaces/index.ts';

// Refresh token service
export { RefreshTokenService } from './services/refresh-token-service.ts';
export type { RefreshTokenOptions, TokenPair } from './services/refresh-token-service.ts';

// Refresh token store
export type {
  IRefreshTokenRotation,
  RefreshTokenRecord,
  RefreshTokenStore,
} from './stores/refresh-token-store.ts';
export { MemoryRefreshTokenStore } from './stores/refresh-token-store.ts';
export { RedisRefreshTokenStore } from './stores/redis-refresh-token-store.ts';
export type {
  IRefreshTokenRedisClient,
  RedisRefreshTokenStoreOptions,
} from './stores/redis-refresh-token-store.ts';
export { RefreshTokenStoreUnavailableError } from './errors.ts';

// Access-token revocation store
export type { IAccessTokenRevocationStore } from './stores/access-token-revocation-store.ts';
export { MemoryAccessTokenRevocationStore } from './stores/access-token-revocation-store.ts';

// Rate limit store
export type { RateLimitResult, RateLimitStore } from './stores/rate-limit-store.ts';
export { MemoryRateLimitStore } from './stores/rate-limit-store.ts';
export {
  DEFAULT_RATE_LIMIT_KEY_PREFIX,
  RedisRateLimitStore,
} from './stores/redis-rate-limit-store.ts';

// Passkeys (M100e)
export type { PasskeyOptions, PasskeyRegistrationContext } from './interfaces/index.ts';
export type {
  IPasskeyStore,
  PasskeySaveOptions,
  PasskeySaveResult,
  StoredPasskey,
} from './stores/passkey-store.ts';
export { MemoryPasskeyStore } from './stores/passkey-store.ts';

// SAML 2.0 service provider (M100f)
export type {
  ISamlRequestStore,
  MemorySamlRequestStoreOptions,
  SamlPendingRequest,
} from './stores/saml-request-store.ts';
export {
  DEFAULT_MAX_PENDING_SAML_REQUESTS,
  MemorySamlRequestStore,
} from './stores/saml-request-store.ts';

// TOTP MFA (M100d)
export { TotpService } from './mfa/totp-service.ts';
export type {
  ConfirmEnrolmentResult,
  DisableResult,
  RecoveryCodesResult,
  RecoveryVerifyResult,
  TotpCompleteSignInResult,
  TotpProofResult,
  TotpServiceOptions,
  TotpVerifyResult,
} from './mfa/totp-service.ts';
export type { ITotpStore, ReserveAttemptResult, TotpEnrolment } from './stores/totp-store.ts';
export { MemoryTotpStore } from './stores/totp-store.ts';
export type { MfaOptions } from './interfaces/index.ts';

// Re-export common contracts
export type {
  IAuthorizationDiagnosticsSource,
  IAuthorizationPolicyService,
  IAuthorizationService,
  IAuthService,
  IAuthStrategy,
  IJwtService,
  IPrincipal,
  JwtSignOptions,
  RbacConfig,
  RoleDefinition,
} from '@setu-ts/common';

/** Redis rate-limit connection outage with a value-free HTTP 503 hint. */
export { RateLimitStoreUnavailableError } from './errors.ts';

// Weighted reserve-then-settle quotas (M134)
export { createQuota } from './quota/quota.ts';
export type {
  IQuota,
  IQuotaStore,
  QuotaOptions,
  QuotaReservation,
  QuotaUsage,
} from './quota/quota.ts';
export { MemoryQuotaStore } from './quota/memory-quota-store.ts';
export { RedisQuotaStore } from './quota/redis-quota-store.ts';
export type { IQuotaRedisClient } from './quota/redis-quota-store.ts';
export { QuotaExceededError, respondQuotaExceeded } from './quota/refusal.ts';
export { QuotaStoreUnavailableError } from './errors.ts';
