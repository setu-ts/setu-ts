/**
 * Auth plugin configuration types.
 *
 * @module
 */

import type {
  AuthMethod,
  IAuthStrategy,
  IGrantSource,
  IPrincipal,
  IRequest,
  IScopedRoleSource,
  PathPattern,
  PolicyDefinition,
  RbacConfig,
  RegistryFactory,
  RequestOrigin,
  ScopedGrant,
  ScopeRef,
  SessionView,
} from '@setu-ts/common';
import type { IAccessTokenRevocationStore } from '../stores/access-token-revocation-store.ts';
import type { IPasskeyStore } from '../stores/passkey-store.ts';
import type { ISamlRequestStore } from '../stores/saml-request-store.ts';

/**
 * JWT configuration options.
 *
 * @since 0.1.0
 */
export interface JwtOptions {
  /**
   * Verified claim bound to the request tenant. With no tenant, a token carrying
   * this claim is refused. A whole number counts as its decimal text. Absent,
   * tenant binding is disabled.
   * @since 0.13.0
   */
  readonly tenantClaim?: string;
  /**
   * HS256 key or rotation list: text of at least 32 UTF-8 bytes, or a
   * `Uint8Array` of at least 32 bytes. A list's first entry signs and any
   * entry verifies, so a rotation keeps old tokens working. One text or
   * byte array is one key and is never split. Another type, an empty list,
   * or a short entry is refused at registration. If omitted, registration
   * resolves {@linkcode JwtOptions.secretName} from secrets, then config,
   * then the runtime environment, splitting a found value on commas.
   * RS256 does not resolve this value.
   */
  readonly secret?: string | Uint8Array | readonly (string | Uint8Array)[];
  /**
   * The name looked up in the secrets manager, then configuration, then
   * the environment when `secret` is omitted. Default `'JWT_SECRET'`.
   * Empty or not text is refused at registration. RS256 does not look it up.
   * @since 0.15.0
   */
  readonly secretName?: string;
  /** Private key for RS256 signing (PEM). Required, with `publicKey`, for RS256. */
  readonly privateKey?: string;
  /** Public key for RS256 verification (PEM format). Required for RS256 verification. */
  readonly publicKey?: string;
  /** Algorithm to use. Inferred from key material if omitted. */
  readonly algorithm?: 'HS256' | 'RS256';
  /** Expected audience for verification. */
  readonly audience?: string;
  /** Expected issuer for verification. */
  readonly issuer?: string;
  /** Header name for token extraction (default: 'authorization'); Cookie in any case is refused. */
  readonly header?: string;
  /** Token scheme prefix (default: 'bearer'). */
  readonly scheme?: string;
  /**
   * Optional shared store that rejects revoked typed access credentials.
   * Supply the same instance to `RefreshTokenService` for logout invalidation.
   */
  readonly accessTokenRevocationStore?: IAccessTokenRevocationStore;
}

/**
 * API key configuration options.
 *
 * @since 0.1.0
 */
export interface ApiKeyOptions {
  /** Header name for API key (default: 'X-API-Key'); Cookie in any case is refused. */
  readonly header?: string;
  /**
   * Callback to validate the API key and return a principal.
   * Return `null` if the key is invalid. Under multi-tenancy, bind the key to
   * `request.tenant`: `tenantClaim` covers bearer tokens only.
   * A thrown failure, or no answer within five seconds, becomes
   * AuthenticationUnavailableError (503 with errorHandler).
   * @param key - The key from the configured header
   * @param request - The request being authenticated
   * @returns The principal, or `null` when the key is invalid
   */
  readonly validate: (key: string, request?: IRequest) => Promise<IPrincipal | null>;
}

/**
 * Local (credentials) configuration options.
 *
 * @since 0.1.0
 */
export interface LocalOptions {
  /**
   * Callback to verify credentials (e.g., username/password).
   * Return `null` if credentials are invalid. Scope application lookups using
   * the optional request tenant. It has no time limit of its own.
   * @param request - Optional request for application tenant-scoped lookup
   */
  readonly verify: (
    identifier: string,
    secret: string,
    /** Request for application tenant-scoped lookup. @since 0.13.0 */ request?: IRequest,
  ) => Promise<IPrincipal | null>;
}

/**
 * Session authentication configuration options.
 *
 * The session payload is application data, so the framework picks no
 * conventional key: `toPrincipal` is the one place that knows where an
 * identity lives inside the payload, and it is required.
 *
 * @since 0.1.0
 */
export interface SessionAuthOptions {
  /**
   * Maps an opened session to the principal it carries. Return `null` when
   * the session holds no identity — the strategy chain then continues.
   *
   * Synchronous and session-only, so it cannot re-check the account on each
   * request. For that, record the principal through `signIn: { providers: [] }`
   * and configure `refreshPrincipal` and `sessionStamp`.
   */
  readonly toPrincipal: (view: SessionView) => IPrincipal | null;
}

/**
 * Authorization decision-explanation options (M98h).
 *
 * Opt-in observation of the first-party RBAC evaluation. `enabled` must be
 * `true`; the option is validated at construction, so a malformed option —
 * including `enabled: false` from a caller the literal type cannot reach —
 * refuses before any application exists, with a fixed, value-free message.
 *
 * `roles` and `permissions` are exact-name → display-alias maps for the rules
 * the explanations may name. Every alias and the optional `policyRevision`
 * carry M98d's shape rule verbatim: non-empty UTF-8, 1–64 bytes, no control
 * character, unique within its map. Up to 128 entries per map. A decision
 * whose requested rules are not ALL approved is dropped before buffering and
 * counted in the batch's `droppedUnapproved` — partial rule lists are never
 * emitted, because a position in a partial list still identifies the rule.
 * A granting principal role is reported only when it has an approved role
 * alias.
 *
 * @since 0.8.0
 */
export interface AuthorizationDiagnosticsOptions {
  /** Observation is explicit; must be `true`. */
  readonly enabled: boolean;
  /** Exact role name → approved display alias. At most 128 entries. */
  readonly roles: Readonly<Record<string, string>>;
  /** Exact permission name → approved display alias. At most 128 entries. */
  readonly permissions: Readonly<Record<string, string>>;
  /** Approved alias for the policy revision, present only when configured. */
  readonly policyRevision?: string;
}

/**
 * Global authentication middleware configuration.
 *
 * Authentication runs for every path by default. Supply exclusions only for
 * routes that never need a principal, or disable registration to attach
 * {@linkcode authMiddleware} at route level yourself.
 *
 * @since 0.8.0
 */
export interface AuthMiddlewareOption {
  /** Execution priority. Defaults to the authentication band at 300. */
  readonly priority?: number;
  /** Paths that skip passive authentication. Defaults to no exclusions. */
  readonly exclude?: readonly PathPattern[];
}

/**
 * A signature algorithm accepted from an outside issuer. `'EdDSA'` also admits a
 * token whose header carries the fully-specified `alg: 'Ed25519'` (RFC 9864);
 * both require an `OKP`/`Ed25519` key. HMAC algorithms and `none` are never
 * accepted from an issuer, whatever the allowlist says.
 *
 * @since 0.8.0
 */
export type IssuerAlgorithm = 'RS256' | 'PS256' | 'ES256' | 'ES384' | 'EdDSA';

/**
 * Where an outside issuer's signing keys are read from: an explicit JWKS URL,
 * or OpenID Connect discovery (`<issuer>/.well-known/openid-configuration`,
 * whose `jwks_uri` is used). Both URLs must be `https`, or `http` on a
 * loopback host.
 *
 * @since 0.8.0
 */
export type IssuerKeySource = { readonly jwksUri: string } | { readonly discovery: true };

/**
 * An identity provider whose access tokens this application accepts.
 *
 * A token is routed to the entry whose `issuer` equals its `iss` claim exactly,
 * then verified against that issuer's published key set. `audience` is
 * required: without it a token the same provider minted for a different API
 * would be accepted.
 *
 * @since 0.8.0
 */
export interface TrustedIssuer {
  /**
   * Verified claim bound to the request tenant. With no tenant, a token carrying
   * this claim is refused. A whole number counts as its decimal text. Absent,
   * tenant binding is disabled.
   * @since 0.13.0
   */
  readonly tenantClaim?: string;
  /** Unique name, used in health output and logs. */
  readonly name: string;
  /** Exact `iss` value this entry accepts. */
  readonly issuer: string;
  /**
   * Audience, or list of audiences, one of which must appear in the token's
   * `aud` claim. This IS the RFC 8707 / MCP "issued for me" check: it should
   * name what the authorization server stamps for this resource. It need not
   * be a URL — Entra issues `api://<guid>` or app-id audiences and Auth0 an
   * API identifier.
   */
  readonly audience: string | readonly string[];
  /** Key-set source. */
  readonly keys: IssuerKeySource;
  /**
   * When `true`, refuse a token whose JOSE header `typ` is not `at+jwt` or
   * `application/at+jwt` (ASCII-case-insensitive), before any key is looked
   * up (RFC 9068 §4). Default `false`: not every provider stamps it.
   */
  readonly requireAccessTokenType?: boolean;
  /** Algorithm allowlist. Defaults to all five supported algorithms. */
  readonly algorithms?: readonly IssuerAlgorithm[];
  /** Clock tolerance for `exp`/`nbf`/`iat`, in seconds, `0`–`300`. Default `30`. */
  readonly clockToleranceSec?: number;
  /**
   * Key-set cache timings, in milliseconds, each a finite positive number:
   * `ttlMs` (default 10 minutes) before a refetch, `minRefreshIntervalMs`
   * (default 60 s) between fetch attempts, usually less while nothing usable is held,
   * `fetchTimeoutMs` (default 5 s, at most 2147483647) per fetch, and `maxStaleMs`
   * (default 24 hours) that the last good set stays usable after it was last
   * confirmed while fetches fail. `ttlMs` and `minRefreshIntervalMs` may not
   * exceed `maxStaleMs`.
   */
  readonly keySet?: {
    readonly ttlMs?: number;
    readonly minRefreshIntervalMs?: number;
    readonly fetchTimeoutMs?: number;
    readonly maxStaleMs?: number;
  };
  /**
   * Maps the verified claims to a principal. Return `null` to leave the request
   * anonymous. The plugin never guesses where a provider puts roles.
   *
   * `sub` is unique only within its issuer. Whenever this issuer is not the
   * application's only identity source — another issuer, a self-issued `jwt`
   * (whose strategy also maps `sub` to the id), an API key, a session, or a
   * custom strategy — namespace the id (for example
   * `` `${claims.iss}|${claims.sub}` ``). Namespacing this side alone is not
   * enough when another source can produce an id of the same form (a
   * self-issued `sub` or a username a user chooses, say): namespace every
   * source (for example `` `local|${id}` ``), or keep the other sources' ids
   * free of the separator.
   */
  toPrincipal(
    claims: Readonly<Record<string, unknown>>,
  ): IPrincipal | null | Promise<IPrincipal | null>;
}

/**
 * Outbound HTTP seam used to fetch key sets, read discovery documents, and
 * exchange an authorization code at a provider's token endpoint. Defaults to one
 * over `fetch`. An implementation must reject once the response body exceeds
 * `maxBytes` while reading it, and must honour `signal`.
 *
 * @since 0.8.0
 */
export interface IAuthHttp {
  /**
   * Performs a GET request.
   *
   * @param url - Absolute URL
   * @param options - Abort signal, response-body byte limit, and any extra request
   *   headers (the sign-in userinfo read sends its bearer access token here)
   * @returns The status code and the body as text
   */
  get(
    url: string,
    options: {
      readonly signal: AbortSignal;
      readonly maxBytes: number;
      readonly headers?: Readonly<Record<string, string>>;
    },
  ): Promise<{ readonly status: number; readonly body: string }>;
  /**
   * Performs a `POST` whose body is `form` encoded as
   * `application/x-www-form-urlencoded`, for the OAuth 2.0 token endpoint.
   *
   * `form` is passed as a map rather than a pre-encoded string so the seam, not
   * each caller, owns the encoding: a secret containing `&` or `+` must not be
   * able to inject a second parameter into the request.
   *
   * @param url - Absolute URL
   * @param options - Abort signal, response-body byte limit, the form fields, and
   *   any extra request headers (for example the `client_secret_basic` credential)
   * @returns The status code and the body as text
   * @since 0.8.0
   */
  post(
    url: string,
    options: {
      readonly signal: AbortSignal;
      readonly maxBytes: number;
      readonly form: Readonly<Record<string, string>>;
      readonly headers?: Readonly<Record<string, string>>;
    },
  ): Promise<{ readonly status: number; readonly body: string }>;
}

/**
 * OAuth 2.0 resource-server configuration (M132): the RFC 9728 protected
 * resource metadata document and the `resource_metadata` challenge parameter.
 *
 * The resource identifier comes from configuration, never from a request's
 * `Host` or forwarded headers, so a spoofed host cannot make the server
 * publish metadata naming another resource.
 *
 * @since 0.12.0
 */
export interface ResourceServerOptions {
  /**
   * The resource identifier clients address. Must be `https`, or `http` on a
   * loopback host, and carry no query, fragment or userinfo. Published verbatim
   * as the document's `resource` and used to derive the metadata path.
   */
  readonly resource: string;
  /**
   * Per-host resource (M143l §3.7): when set, a request whose origin differs
   * from `resource`'s and for which the predicate returns `true` is served the
   * metadata document naming the substituted resource (`resource` with its origin replaced
   * by the request's) and a challenge whose `resource_metadata` points at the request's host (path unchanged), and a token whose
   * `aud` is that substituted resource is accepted on that host's requests only. The
   * predicate receives the request's `RequestOrigin` (`{ protocol, host,
   * origin }`); it runs before the per-origin cache on every challenge and metadata request
   * for a non-base host, and on every bearer request to one when `issuers` is configured, so a host the
   * application stops accepting is refused on its next request. The bounded
   * LRU (1,000 entries) holds only the built document, never the predicate's
   * answer. A throw, or a result other than `true` (a Promise from an async lookup, any
   * non-boolean), is treated as `false` and warned once, and a
   * substituted URL that fails the `resource` URL check (https, or http on a
   * localhost name) falls back to the fixed value, warned once per origin —
   * the warned set evicts like the cache. Omit to keep the fixed value for
   * every request.
   * @since 0.14.0
   */
  readonly resourceHosts?: (origin: RequestOrigin) => boolean;
  /**
   * Authorization-server issuer identifiers. Defaults to the distinct `issuer`
   * values of `issuers`; omitted from the document when empty.
   */
  readonly authorizationServers?: readonly string[];
  /** OAuth scopes the resource understands. Omitted from the document when absent or empty. */
  readonly scopesSupported?: readonly string[];
  /** Human-readable resource name. Omitted from the document when absent. */
  readonly resourceName?: string;
}

/**
 * Auth plugin configuration options.
 *
 * @since 0.1.0
 */
export interface AuthPluginOptions {
  /**
   * Refuse principals with an array of OAuth scopes at every RBAC and scoped
   * RBAC entry point. Default true; false restores 0.12 behaviour. This also
   * confines OIDC access tokens carrying scope: 'openid profile'. Use
   * requireScopes for token routes or a session for role-based user access.
   * Application policies remain responsible for their own scope checks.
   * @since 0.13.0
   */
  readonly confineScopedTokens?: boolean;
  /** JWT configuration. Omit when the application uses another strategy. */
  readonly jwt?: JwtOptions;
  /**
   * Global authentication middleware configuration. Omit to register it at
   * priority 300, or pass `false` when attaching it per route yourself.
   */
  readonly middleware?: false | AuthMiddlewareOption;
  /** API key configuration. Optional. */
  readonly apiKey?: ApiKeyOptions;
  /** Local credentials configuration. Optional. */
  readonly local?: LocalOptions;
  /**
   * RBAC configuration. When absent, AuthPlugin registers JWT authentication
   * only and does not provide the authorization capability.
   *
   * Every role a role inherits must be configured too: another name refuses
   * registration with `AuthPluginConfigurationError`, naming both roles.
   */
  readonly rbac?: RbacConfig;
  /**
   * Authorization policies — asynchronous, target-aware checks registered
   * under `CAPABILITIES.AUTHORIZATION_POLICIES` (M110a). Build each with
   * `definePolicy`. Validated when `AuthPlugin(...)` is called: a malformed
   * policy or two policies sharing a name refuse before any application
   * exists. The policy service is registered whether or not this is set, so
   * DecoratorPlugin's class-form policies have a registry too; it is sealed
   * once the application starts.
   *
   * @since 0.9.0
   */
  readonly policies?: readonly PolicyDefinition[];
  /**
   * Scoped RBAC (M110b): roles granted IN a scope — a tenant, an organisation,
   * a team — evaluated as the built-in `scoped-rbac` policy and checked with
   * `requireScopedRole`, `requireScopedPermission` and DecoratorPlugin's
   * `@ScopedRoles`/`@ScopedPermissions`. Requires `rbac`, whose `roles` are
   * the catalogue. Validated when `AuthPlugin(...)` is called.
   *
   * @since 0.9.0
   */
  readonly scopedRbac?: ScopedRbacOptions;
  /**
   * Authorization decision-explanation observation (M98h). When present, the
   * plugin attaches a collector to its own `RbacService` and registers an
   * `IAuthorizationDiagnosticsSource` under
   * `CAPABILITIES.AUTHORIZATION_DIAGNOSTICS`. When absent, the same token is
   * still registered with a `disabled`-answering source. The boolean
   * `IAuthorizationService` remains authoritative and unchanged; a diagnostic
   * failure can never alter an allow/deny or a guard's short-circuit order.
   */
  readonly authorizationDiagnostics?: AuthorizationDiagnosticsOptions;
  /**
   * Session authentication configuration. When present, the plugin appends an
   * internal session strategy after the API-key strategy and requires the
   * `session` capability (SessionPlugin) to be registered.
   */
  readonly session?: SessionAuthOptions;
  /**
   * Caller-supplied strategies, appended after every built-in in declaration
   * order. A strategy whose `name` collides with any other strategy in the
   * assembled chain makes `register()` throw.
   */
  readonly strategies?: readonly IAuthStrategy[];
  /**
   * Outside identity providers whose access tokens are accepted (M100b). Builds
   * an internal `issuers` strategy placed immediately after the JWT strategy,
   * reading the same header and scheme as `jwt`, and registers an `auth`
   * health indicator reporting each issuer's cached key-set state.
   */
  readonly issuers?: readonly TrustedIssuer[];
  /**
   * OAuth 2.0 resource-server metadata (M132). When present, the plugin serves
   * the RFC 9728 protected-resource document at its well-known path and adds
   * the `resource_metadata` parameter to every Bearer challenge.
   */
  readonly resourceServer?: ResourceServerOptions;
  /**
   * Sign-in with an outside provider (M100c). Registers the sign-in routes, the
   * `auth-session` authentication strategy, and `CAPABILITIES.AUTH_SESSION`, and
   * requires the `session` capability (SessionPlugin).
   */
  readonly signIn?: SignInConfig;
  /** Outbound HTTP seam for `issuers` and `signIn`. Defaults to one over `fetch`. */
  readonly http?: IAuthHttp;
  /**
   * Purpose-bound signed values and signed route URLs. Presence registers
   * `ISignedValues` under `CAPABILITIES.SIGNED_VALUES`.
   *
   * @since 0.14.0
   */
  readonly signedValues?: SignedValuesOptions;
  /**
   * Password reset and email verification. Presence registers `IAccountFlows`
   * under `CAPABILITIES.ACCOUNT_FLOWS`; requires `signedValues`, and the `mail`
   * capability when a flow is configured.
   *
   * @since 0.14.0
   */
  readonly accounts?: AccountFlowsOptions;
}

/**
 * Options for {@linkcode AuthPluginOptions.signedValues}.
 *
 * @since 0.14.0
 */
export interface SignedValuesOptions {
  /**
   * The signing secret, or a rotation list (index 0 signs, every entry
   * verifies). Each at least 32 bytes and different from the JWT secret.
   * Omitted, it is read under {@linkcode SignedValuesOptions.secretName} from
   * the secrets manager, then configuration, then the environment, where a
   * comma-separated value is a rotation list.
   */
  readonly secret?: string | readonly string[];
  /** The name the secret is read under. Default `'SIGNING_SECRET'`. */
  readonly secretName?: string;
}

/**
 * The tenant an account-flow call names, handed to every
 * {@linkcode AccountDirectory} method and to a flow's `link`.
 *
 * @since 0.15.0
 */
export interface AccountScope {
  /** The tenant to look in, or `null` when the call named none or shares accounts. */
  readonly tenantId: string | null;
}

/**
 * An account as the account flows see it: the fields they read.
 *
 * @since 0.14.0
 */
export interface AccountRecord {
  /** The account's id, the principal id it signs in as. */
  readonly id: string;
  /** Its current email address. */
  readonly email: string;
  /**
   * Whether {@linkcode AccountRecord.email} is verified. The email verification
   * flow throws `AccountFlowConfigurationError` for anything but `true` or `false`.
   */
  readonly emailVerified: boolean;
  /** The stored password hash, or `null` for an account without a password. */
  readonly passwordHash: string | null;
  /**
   * The tenant the account belongs to. Required on every record returned for a
   * scope that names a tenant, and compared with it exactly, so a lookup that
   * ignored the tenant (or matched it without regard to case) cannot hand one
   * tenant another's account. A record that names a tenant is refused when the
   * call named none.
   *
   * @since 0.15.0
   */
  readonly tenantId?: string | null;
  /**
   * Claims handed to the session stamp beside the id, for a reader that needs
   * more than the id to find the user (a per-tenant table, for example).
   *
   * @since 0.15.0
   */
  readonly claims?: Readonly<Record<string, unknown>>;
}

/**
 * The application's user records, as the account flows reach them. Every method
 * receives the {@linkcode AccountScope} of the call; with accounts per tenant,
 * use it in every lookup and in every write's condition.
 *
 * @since 0.14.0
 */
export interface AccountDirectory {
  /**
   * Finds the account with this email address.
   *
   * @param email - The address, as the user typed it (match case-insensitively if your store does)
   * @param scope - The tenant to look in (since 0.15.0)
   * @returns The account, or `null`
   */
  findByEmail(email: string, scope: AccountScope): Promise<AccountRecord | null>;
  /**
   * Finds an account by id. Redemption calls it with the id read from the token BEFORE the
   * signature is checked (the signature is bound to the record it loads), so the id is
   * caller-chosen text: answer `null` for an id your store cannot hold (a non-UUID for a UUID
   * key) rather than throwing, or the redemption rejects instead of answering `invalid`.
   *
   * @param id - The account id
   * @param scope - The tenant to look in (since 0.15.0)
   * @returns The account, or `null`
   */
  findById(id: string, scope: AccountScope): Promise<AccountRecord | null>;
  /**
   * Stores a new password hash (a `PasswordHasher` hash) and changes whatever
   * the session stamp derives from — but only if the stored hash is still
   * `expectedHash` AND the stored email is still `expectedEmail`
   * (`UPDATE … WHERE id = ? AND password_hash = ? AND email = ?`, with `IS NULL`
   * for a `null` hash). That conditional write is what makes a reset token
   * single-use when two redemptions race, and checking both is why a reset never
   * writes across an email change: the token is bound to both.
   *
   * @param id - The account id
   * @param hash - The new hash
   * @param condition - The hash and the email the token was verified against
   * @param scope - The tenant the account belongs to (since 0.15.0)
   * @returns `true` when written; `false` when the stored hash or email had
   *   already changed
   */
  setPasswordHash(
    id: string,
    hash: string,
    condition: { readonly expectedHash: string | null; readonly expectedEmail: string },
    scope: AccountScope,
  ): Promise<boolean>;
  /**
   * Marks this address verified on the account — but only while the record's
   * email is still `email` (`UPDATE … WHERE id = ? AND email = ?`), because a
   * verification token is bound to the address it names.
   *
   * @param id - The account id
   * @param email - The address that was verified
   * @param scope - The tenant the account belongs to (since 0.15.0)
   * @returns `true` when written; `false` when the account's email had already
   *   changed
   */
  markEmailVerified(id: string, email: string, scope: AccountScope): Promise<boolean>;
}

/**
 * How a flow's mail is written.
 *
 * @since 0.14.0
 */
export interface AccountMailOptions {
  /**
   * A mail template name, rendered by the mailer with `{ link, expiresAt }`,
   * where `expiresAt` is an ISO-8601 string.
   * Omitted, a built-in plain-text and HTML body is sent.
   */
  readonly template?: string;
  /** The subject line. Defaults to "Reset your password" or "Verify your email address". */
  readonly subject?: string;
  /**
   * The sender address. Needed when the mail provider has no default sender:
   * without one from either place the send fails.
   *
   * @since 0.15.0
   */
  readonly from?: string;
}

/**
 * Options for one account flow (reset or verification).
 *
 * @since 0.14.0
 */
export interface AccountFlowOptions {
  /**
   * Builds the link the mail carries from the token, for example
   * `` (token) => `https://app.example/password/reset?token=${token}` ``.
   * Must return an absolute `http://` or `https://` URL with no space or
   * control character; anything else throws `AccountFlowConfigurationError`
   * before a mail is sent (for a reset, logged at `warn` under the
   * `configuration` stage, since the reset answers before it is mailed).
   *
   * The second argument is the call's tenant (since 0.15.0), so the link can
   * open that tenant's own host.
   */
  readonly link: (token: string, scope: AccountScope) => string;
  /** The token's lifetime. Default `'1h'` for reset and `'24h'` for verification. */
  readonly expiresIn?: string | number;
  /** How the mail is written. */
  readonly mail?: AccountMailOptions;
}

/**
 * Options for {@linkcode AuthPluginOptions.accounts}.
 *
 * @since 0.14.0
 */
export interface AccountFlowsOptions {
  /** The application's user records. */
  readonly directory: AccountDirectory;
  /** Password reset. Requires a session stamp. */
  readonly passwordReset?: AccountFlowOptions;
  /** Email verification. */
  readonly emailVerification?: AccountFlowOptions;
  /**
   * The stamp a reset must change, read for the principal `{ id }` (with the
   * record's `claims`, when it has them) before and after the new hash is stored. Defaults to `signIn.sessionStamp`; pass it
   * here when the application has no cookie sign-in (JWT and refresh tokens
   * only), and pass the same function to `RefreshTokenService`. With
   * `signIn` configured and no `signIn.sessionStamp`, cookie sessions check
   * this stamp too, so a reset ends them; a different function in each place
   * is refused at construction.
   */
  readonly sessionStamp?: SessionStamp;
}

/**
 * How the plugin authenticates to a provider's token endpoint.
 *
 * - `'client_secret_basic'` — the credential pair in the `Authorization` header.
 * - `'client_secret_post'` — the pair as form fields.
 * - `'none'` — a public client: no credential, PKCE only.
 *
 * @since 0.8.0
 */
export type TokenEndpointAuth = 'client_secret_basic' | 'client_secret_post' | 'none';

/**
 * The tokens a provider returned from its token endpoint.
 *
 * Handed to {@linkcode SignInProviderBase.onTokens} and stored nowhere else: an
 * access token can run to kilobytes, and past the session cookie's 4096-byte
 * budget the session plugin throws at commit, which would break the sign-in
 * rather than the feature that wanted the token.
 *
 * @since 0.8.0
 */
export interface ProviderTokens {
  /** The access token. */
  readonly accessToken: string;
  /** The provider's token type, usually `Bearer`. */
  readonly tokenType?: string;
  /** Lifetime in seconds, as the provider reported it. */
  readonly expiresIn?: number;
  /** The scope the provider actually granted. */
  readonly scope?: string;
  /** The refresh token, when issued. */
  readonly refreshToken?: string;
  /** The ID token; present for an `oidc` provider, absent for `oauth2`. */
  readonly idToken?: string;
}

/**
 * The fields an `oidc` and an `oauth2` provider share.
 *
 * @since 0.8.0
 */
export interface SignInProviderBase {
  /** Kebab-case name, used in the route paths (`/auth/<name>/login`). */
  readonly name: string;
  /** The provider's client id. */
  readonly clientId: string;
  /**
   * The client secret. Required for `client_secret_basic` and
   * `client_secret_post`, forbidden with `tokenEndpointAuth: 'none'`.
   */
  readonly clientSecret?: string;
  /** Token-endpoint authentication. Defaults to `client_secret_basic` when a secret is present, otherwise `none`. */
  readonly tokenEndpointAuth?: TokenEndpointAuth;
  /** Requested scopes. Defaults to `['openid']` for `oidc` and `[]` for `oauth2`. */
  readonly scopes?: readonly string[];
  /**
   * The exact redirect URI sent to the provider. Its path must end with that
   * provider's callback path, `<basePath>/<name>/callback`, so the registered route and the value the provider
   * matches against cannot disagree.
   */
  readonly redirectUri: string;
  /**
   * Redirect here with a fixed `?error=` code instead of answering `401`. The
   * code is one of this plugin's own; a provider-supplied message is never
   * placed in the URL.
   */
  readonly failureRedirect?: string;
  /**
   * Maps the verified claims to a principal. For `oidc` these are the ID token
   * claims; for `oauth2` the `userinfoEndpoint` response. Return `null` to
   * refuse the sign-in with `403`.
   *
   * `sub` is unique only within its issuer, so an application with more than one
   * identity source must namespace the id, exactly as
   * {@linkcode TrustedIssuer.toPrincipal} requires.
   */
  toPrincipal(
    claims: Readonly<Record<string, unknown>>,
  ): IPrincipal | null | Promise<IPrincipal | null>;
  /**
   * Receives the provider's tokens after a successful callback. Nothing stores
   * them: this is the only way to keep one.
   */
  onTokens?(tokens: ProviderTokens): void | Promise<void>;
}

/**
 * An OpenID Connect provider: endpoints and keys come from discovery, and the
 * callback verifies an ID token.
 *
 * @since 0.8.0
 */
export interface OidcProvider extends SignInProviderBase {
  /** Discriminant. */
  readonly kind: 'oidc';
  /**
   * The issuer URL. Discovery reads `<issuer>/.well-known/openid-configuration`,
   * and the ID token's `iss` must equal this value exactly.
   */
  readonly issuer: string;
  /**
   * RP-initiated logout (plan §3.8). Without it, logout ends the local session
   * only.
   */
  readonly rpInitiatedLogout?: {
    /** The exact `post_logout_redirect_uri` registered with the provider. */
    readonly postLogoutRedirectUri: string;
    /**
     * Store the ID token at sign-in and send it as `id_token_hint`. Off by
     * default: an ID token routinely runs to kilobytes and would consume the
     * session cookie's budget. The auth sign-in guide (`docs/auth-sign-in.md`)
     * recommends the store strategy for it.
     */
    readonly idTokenHint?: true;
  };
}

/**
 * An OAuth 2.0 provider with no ID token (GitHub, for example). Endpoints are
 * configured by hand and the profile comes from `userinfoEndpoint`.
 *
 * @since 0.8.0
 */
export interface OAuth2Provider extends SignInProviderBase {
  /** Discriminant. */
  readonly kind: 'oauth2';
  /** The authorization endpoint the login route redirects to. */
  readonly authorizationEndpoint: string;
  /** The token endpoint the code is exchanged at. */
  readonly tokenEndpoint: string;
  /** The profile endpoint read after the exchange. */
  readonly userinfoEndpoint: string;
}

/**
 * The verified identity a SAML assertion carried, handed to
 * {@linkcode SamlProvider.toPrincipal}.
 *
 * Built only from an assertion whose signature, issuer, audience, recipient,
 * time window and `InResponseTo` have all been checked. A plain frozen object:
 * none of the library's own accessors are passed through.
 *
 * @since 0.8.0
 */
export interface SamlProfile {
  /** The assertion's `Issuer` — the IdP's entity id. */
  readonly issuer: string;
  /** The subject's `NameID`. Unique only within its issuer. */
  readonly nameID: string;
  /** The `NameID` `Format`, when the IdP sent one. */
  readonly nameIDFormat?: string;
  /** The `AuthnStatement` `SessionIndex`, when the IdP sent one. */
  readonly sessionIndex?: string;
  /**
   * The `AttributeStatement` text values by attribute `Name`: always a list,
   * also for one value (`attributes.email?.[0]`). A value with child elements
   * is left out, and an attribute without a text value is an empty list.
   */
  readonly attributes: Readonly<Record<string, readonly string[]>>;
}

/**
 * The structural shape of the SAML library module, injected
 * through {@linkcode SamlProvider.module} instead of the lazy
 * `@node-saml/node-saml` import — on a runtime where dynamic package
 * imports are unavailable, or to pin a vetted build.
 *
 * Only the `SAML` class is read; it is checked to be a constructor when the
 * plugin registers.
 *
 * @since 0.8.0
 */
export interface SamlModule {
  /** node-saml's `SAML` class. */
  readonly SAML: unknown;
}

/**
 * A SAML 2.0 identity provider, for which this application acts as the
 * service provider (M100f).
 *
 * Login is SP-initiated over the HTTP-Redirect binding and the response
 * returns to the assertion consumer service over HTTP-POST. Assertions must be
 * signed; IdP-initiated (unsolicited) responses, encrypted assertions and
 * single logout are refused or not offered.
 *
 * @since 0.8.0
 */
export interface SamlProvider {
  /** Discriminant. */
  readonly kind: 'saml';
  /** Kebab-case name, used in the route paths (`/auth/<name>/login`). */
  readonly name: string;
  /**
   * This application's SP entity id. Sent as the AuthnRequest `Issuer`,
   * required as the assertion's `Audience`, and published in the metadata.
   */
  readonly entityId: string;
  /** The identity provider. */
  readonly idp: {
    /** The IdP's entity id; the assertion `Issuer` must equal it exactly. */
    readonly entityId: string;
    /** The IdP's single-sign-on URL for the HTTP-Redirect binding. */
    readonly ssoUrl: string;
    /**
     * The IdP's signing certificates, PEM. More than one lets a key rotation
     * overlap; an assertion signed by any of them verifies.
     */
    readonly certs: readonly string[];
  };
  /**
   * The absolute assertion consumer service URL the IdP posts to. Its path
   * must end with `<basePath>/<name>/acs`; the assertion's `Recipient` and the
   * response's `Destination` must equal it.
   */
  readonly acsUrl: string;
  /**
   * Maps the verified profile to a principal; return `null` to refuse the
   * sign-in with `403`. A `NameID` is unique only within its issuer, so an
   * application with several identity sources must namespace the id.
   */
  toPrincipal(profile: SamlProfile): IPrincipal | null | Promise<IPrincipal | null>;
  /**
   * Redirect here with a fixed `?error=` code instead of answering `401`.
   * Same-origin absolute path.
   */
  readonly failureRedirect?: string;
  /**
   * Pending-request and assertion-replay store. Defaults to a
   * `MemorySamlRequestStore`, which is correct for ONE replica only.
   */
  readonly store?: ISamlRequestStore;
  /**
   * An injected SAML library module; skips the lazy
   * `@node-saml/node-saml` import.
   */
  readonly module?: SamlModule;
}

/**
 * A sign-in provider: an OpenID Connect provider with discovery and ID
 * tokens, a plain OAuth 2.0 provider with a userinfo endpoint, or a SAML 2.0
 * identity provider.
 *
 * @since 0.8.0
 */
export type SignInProvider = OidcProvider | OAuth2Provider | SamlProvider;

/**
 * Re-reads the stored principal. As `signIn.refreshPrincipal` it runs on each
 * request, and returning `null` (or a principal for another `id`) makes that
 * request anonymous, which is how a deactivation or a revoked role takes
 * effect before the session ends. As
 * `RefreshTokenOptions.resolvePrincipal` it runs at each token refresh, and
 * `null` refuses the refresh and revokes the token family.
 *
 * @since 0.8.0
 */
export type RefreshPrincipal = (
  stored: IPrincipal,
) => IPrincipal | null | Promise<IPrincipal | null>;

/**
 * Reads a user's current session stamp. The application keeps the stamp on its
 * user record — a `sessionVersion` counter, or a prefix of the password hash —
 * and changes it to end every session that user holds.
 *
 * `IAuthSessionService.signIn` records a SHA-256 digest of the value; every
 * request compares the digest of the current value with it in constant time. A
 * different value deletes the HTTP auth record and regenerates its session.
 * A throw or malformed value only suspends this request without mutation.
 * Revocation happens when the old cookie is next presented, so the value must
 * only move forward: restoring an old value revives sessions not yet presented
 * and copied encrypted-cookie sessions. Read-only callers remain suspension-only.
 * `null` means the user has no stamp, and matches only a
 * session recorded with none.
 *
 * Called with the principal the request resolved — the session snapshot, or
 * what {@linkcode RefreshPrincipal} returned — so a `refreshPrincipal` that
 * loads the user can put the stamp in a claim and this callback can read it
 * back without a second load.
 *
 * @since 0.11.0
 */
export type SessionStamp = (principal: IPrincipal) => string | null | Promise<string | null>;

/**
 * Options for `requireAuth`.
 *
 * @since 0.11.0
 */
export interface RequireAuthOptions {
  /**
   * Require the credential source recorded by this plugin's authentication.
   * Default 'any'. An unset source fails closed for 'cookie' and 'header'.
   * A strategy must declare its `credential` to satisfy either restriction;
   * an undeclared strategy can satisfy only 'any'.
   * Applications replacing principals must update CREDENTIAL_SOURCE_STATE_KEY
   * too, or use 'any'. Header strategies take precedence over session cookies.
   * @since 0.13.0
   */
  readonly credentials?: 'any' | 'cookie' | 'header';
  /**
   * Where an unauthenticated browser navigation is sent: a same-origin absolute
   * path, refused when the guard is built otherwise. A `GET` or `HEAD` that is
   * not `X-Requested-With: XMLHttpRequest`, and that carries
   * `Sec-Fetch-Mode: navigate` (or, without that header, an `Accept` naming
   * `text/html` or `application/xhtml+xml`), is answered `302` here with a
   * `returnTo` query parameter holding the requested path. Every other request
   * keeps the 401 Problem Details answer. A request for this page's own path is
   * always answered 401, so a guarded sign-in page cannot loop.
   */
  readonly signInPage?: string;
  /**
   * How a delegated token (one carrying an RFC 8693 `act` claim, surfaced as
   * `principal.actor`) is treated. `'allow'` (the default) accepts both;
   * `'forbid'` refuses a request whose principal has an actor; `'require'`
   * refuses one whose principal has none. Both refusals are `403`.
   */
  readonly delegation?: 'allow' | 'forbid' | 'require';
  /**
   * The names of the strategies whose principal the route accepts (M143l §3.5):
   * the built-in names `jwt`, `issuers`, `api-key`, `session`, `auth-session`,
   * or a caller-supplied strategy's `name`. Unset means any, as today. An
   * empty list is refused when `requireAuth()` is built. A principal
   * authenticated by a strategy that is not listed is treated as
   * unauthenticated — refused `401` `authentication-required` beside the
   * `credentials` check — and the list is recorded on the refusal so the
   * `bearer-challenge` middleware withholds a Bearer challenge when it names
   * neither `jwt` nor `issuers`. The recorded strategy applies only while
   * `ctx.request.user` is the principal the plugin recorded: application
   * middleware that replaces the principal leaves the stale name behind, and
   * the swapped principal is refused with `401`; a custom `IAuthService` that
   * lacks `authenticateWithSource` records no strategy, so every request on a
   * `strategies` route is refused with `401`.
   *
   * With AuthPlugin's own authentication service, a name no configured strategy
   * has refuses the start with `AuthPluginConfigurationError` (since 0.15.0). The
   * check reads the middleware of registered routes, not a guard added for the
   * whole application with `app.middleware.add`.
   *
   * @since 0.14.0
   */
  readonly strategies?: readonly string[];
}

/**
 * MFA policy for sign-in (plan §3.1, §4.1).
 *
 * @since 0.8.0
 */
export interface MfaOptions {
  /**
   * Decides whether a second factor is required for a given principal and set
   * of methods. Return `true` to require a second factor; the sign-in then
   * stores a pending record and resolves `second-factor-required`.
   *
   * The principal is the one `toPrincipal` built (or the application's password
   * login produced), and `methods` are the methods that produced it so far.
   * An application whose provider already enforced MFA can answer `false` from
   * the provider's claims. Any other answer, `undefined` and `null` included,
   * stops the sign-in with a `503`.
   */
  readonly required: (
    principal: IPrincipal,
    methods: readonly AuthMethod[],
  ) => boolean | Promise<boolean>;
  /**
   * How long a pending second-factor record may sit before it is refused, in
   * milliseconds. Defaults to 300 000 (5 minutes). Must be a positive integer;
   * anything else is refused when `AuthPlugin(...)` is called.
   */
  readonly pendingTtlMs?: number;
  /**
   * Where a provider callback sends the browser when its sign-in resolved
   * `second-factor-required` — the application's code form. A same-origin
   * absolute path; anything else is refused when `AuthPlugin(...)` is called.
   * Absent, the callback redirects to the sign-in's `returnTo`, where the
   * application reads `IAuthSessionService.pending` to tell the
   * pending state apart from an anonymous one.
   */
  readonly challengePath?: string;
}

/**
 * Passkeys (WebAuthn) configuration for sign-in (plan §3.6).
 *
 * @since 0.8.0
 */
export interface PasskeyOptions {
  /**
   * The RP ID: the origin's host or a registrable suffix of it. Compared
   * against SHA-256 as the ceremony's `rpIdHash`; the browser refuses an RP ID
   * that is not a registrable suffix of the origin at the ceremony.
   */
  readonly rpId: string;
  /** The RP name the browser shows the user during the ceremony. */
  readonly rpName: string;
  /**
   * The exact-match origin allowlist `clientDataJSON.origin` is verified
   * against. Each origin must be `https`, or `http` on a loopback host, and
   * carry no path, query or fragment.
   */
  readonly origins: readonly string[];
  /**
   * The credential store. Credentials are the application's data — a
   * production store should encrypt the public keys' records at rest and
   * honour `IPasskeyStore.updateCounter` as an atomic compare-and-advance.
   */
  readonly store: IPasskeyStore;
  /**
   * Resolves a credential's stored principal id to a principal at sign-in.
   * Returning `null` refuses the sign-in with `403`, which is how a
   * deactivation or a revoked account takes effect without deleting the
   * credential.
   */
  readonly resolvePrincipal: (
    principalId: string,
  ) => IPrincipal | null | Promise<IPrincipal | null>;
  /**
   * The user-verification policy the ceremonies request and enforce. Defaults
   * to `required`, which refuses a UV-unset assertion everywhere — registration,
   * username-less sign-in and the second factor. `preferred` and `discouraged`
   * accept a UV-unset assertion at registration and as the second factor after
   * a first one, but never for a username-less sign-in.
   */
  readonly userVerification?: 'required' | 'preferred' | 'discouraged';
  /**
   * The account name the browser and the authenticator show for a passkey, such
   * as the user's email address. Left out, they show the principal's `id`.
   *
   * @since 0.15.0
   */
  readonly userName?: (principal: IPrincipal) => string | Promise<string>;
  /**
   * An optional extra registration policy, consulted AFTER the built-in
   * rules: a principal who already holds a passkey must have proved a second
   * factor (`otp` or `pop`) in this session, and — when `signIn.mfa` is
   * configured and this option is ABSENT — so must one registering a FIRST
   * passkey, because the plugin cannot see a factor the application stores
   * itself (a TOTP secret). Supplying `mayRegister` hands the first-passkey
   * decision to it: it receives the recorded `methods` and `credentialCount`
   * and should admit a password-only first enrolment only for a principal
   * that holds no other factor. Answering `false` (or throwing) refuses the
   * registration with `403 registration-refused`.
   */
  readonly mayRegister?: (context: PasskeyRegistrationContext) => boolean | Promise<boolean>;
}

/** What {@linkcode PasskeyOptions.mayRegister} is told about a registration. */
export interface PasskeyRegistrationContext {
  /** The signed-in principal registering a credential. */
  readonly principal: IPrincipal;
  /** The methods the session's sign-in recorded (RFC 8176 `amr` values). */
  readonly methods: readonly string[];
  /** How many credentials the principal already holds. */
  readonly credentialCount: number;
}

/**
 * Sign-in configuration (plan §3.2–§3.8).
 *
 * @since 0.8.0
 */
export interface SignInConfig {
  /** Route prefix. Defaults to `/auth`. */
  readonly basePath?: string;
  /**
   * The providers to offer. An empty list configures a password-only sign-in:
   * the application records its own principal through
   * `IAuthSessionService.signIn`, and `signIn` supplies the auth-session
   * capability, the per-request `refreshPrincipal` and `sessionStamp` checks,
   * the pending second-factor state when `mfa` is set, and the logout route.
   */
  readonly providers: readonly SignInProvider[];
  /**
   * Re-read the principal on every request instead of trusting the session
   * snapshot. Return `null` to make the request anonymous — that is how a
   * deactivation or a revoked role takes effect before the session ends. A
   * principal whose `id` is not the session's is treated as `null`. Absent,
   * the snapshot is used and stays in force until sign-out.
   *
   * The request gets a copy: the `IPrincipal` fields, each read once (getters
   * included; a throwing one reads as anonymous), plus — for a plain object
   * only — its own enumerable string- and symbol-keyed properties (an
   * accessor as the value it returned). Nothing else of the returned object
   * is kept; keep a reference to it by `id` if the application needs the
   * original. The `id` must be returned in the type the session stored.
   */
  refreshPrincipal?: RefreshPrincipal;
  /**
   * Reads the user's current session stamp. Recorded at sign-in and compared on
   * every request. A definite mismatch deletes the HTTP auth record and
   * regenerates the session when the old cookie is next presented; a reader fault
   * only suspends that request. Move the stamp forward only: restoring an old
   * value revives sessions not yet presented and copied encrypted-cookie
   * sessions. Read-only fromHeaders callers remain suspension-only. Absent, `accounts.sessionStamp` is used when set; otherwise no stamp is recorded or compared. See
   * {@linkcode SessionStamp}.
   *
   * @since 0.11.0
   */
  readonly sessionStamp?: SessionStamp;
  /**
   * MFA policy: decides when a second factor is required at sign-in. Absent
   * means no second factor is ever required.
   *
   * @since 0.8.0
   */
  readonly mfa?: MfaOptions;
  /**
   * Passkeys (WebAuthn): registers the four ceremony routes under
   * `<basePath>/passkeys` and lets a passkey assertion with user verification
   * count as the second factor for `mfa`. Requires the session capability.
   *
   * @since 0.8.0
   */
  readonly passkeys?: PasskeyOptions;
  /**
   * How sign-in events are delivered to `CAPABILITIES.AUTH_EVENTS` listeners.
   *
   * @since 0.15.0
   */
  readonly events?: AuthEventOptions;
}

/**
 * Limits of the authentication-event delivery (`signIn.events`). Each listener
 * has its own queue and gets one event at a time.
 *
 * @since 0.15.0
 */
export interface AuthEventOptions {
  /**
   * The most events waiting for one listener, counted separately for failed
   * sign-ins and for sign-ins and sign-outs together (default 10,000). An event
   * arriving at a full queue is dropped for that listener, with a warning.
   */
  readonly maxPending?: number;
  /**
   * When a listener call still running is reported, in milliseconds (default
   * 5000). The call goes on, and that listener's next event waits for it.
   */
  readonly listenerTimeoutMs?: number;
  /**
   * How long each of the two drains at shutdown waits for listeners, in
   * milliseconds (default 5000). What the last one leaves is discarded, with a
   * warning giving the count.
   */
  readonly drainTimeoutMs?: number;
}

/**
 * One grant written into configuration (`{ kind: 'static' }`).
 *
 * @since 0.9.0
 */
export interface StaticGrant {
  /** The principal id the grant belongs to (`IPrincipal.id`). */
  readonly subject: string;
  /** The catalogue role granted. */
  readonly role: string;
  /** The scope it is granted in, or `null` for a global grant. */
  readonly scope: ScopeRef | null;
}

/**
 * Maps a principal's claims to grants (`{ kind: 'claims' }`) — the shape of an
 * identity provider that puts organisation memberships in the token, with no
 * store behind it.
 *
 * @since 0.9.0
 */
export type ClaimsGrantMapper = (
  claims: Readonly<Record<string, unknown>>,
  principal: IPrincipal,
) => readonly ScopedGrant[];

/**
 * A source of scoped grants. Several are UNIONED; one failing source makes the
 * whole check deny.
 *
 * - `static` — grants listed in configuration, indexed by subject.
 * - `claims` — grants read from the principal's own claims by `map`.
 * - `custom` — any {@linkcode IGrantSource}, or a factory resolved once every
 *   plugin has registered (how `createDatabaseGrantSource()` plugs in).
 *
 * @since 0.9.0
 */
export type GrantSourceConfig =
  | { readonly kind: 'static'; readonly grants: readonly StaticGrant[] }
  | { readonly kind: 'claims'; readonly map: ClaimsGrantMapper }
  | {
      readonly kind: 'custom';
      readonly source: IGrantSource | RegistryFactory<IGrantSource>;
    };

/**
 * Where a catalogue role may be granted (`scopedRbac.grantableIn`).
 *
 * @since 0.9.0
 */
export interface ScopedRoleLimit {
  /** The scope types a grant of the role counts in. */
  readonly scopeTypes: readonly string[];
  /** Whether a GLOBAL grant of the role counts (default `false`). */
  readonly global?: boolean;
}

/**
 * When grants are resolved, and so how quickly a revocation takes effect.
 *
 * - `'request'` (default) — per request, memoised for the rest of that
 *   request. Revocation latency: the next request.
 * - `{ kind: 'cache', ttlMs, maxEntries }` — a bounded cross-request cache on
 *   the monotonic clock. Revocation latency: up to `ttlMs`.
 * - `'sign-in'` — once, when the principal signs in through the auth session,
 *   stored in the session. Revocation latency: until sign-out or the session
 *   expires. Requires `signIn`.
 *
 * @since 0.9.0
 */
export type ScopedRbacTiming =
  | 'request'
  | 'sign-in'
  | { readonly kind: 'cache'; readonly ttlMs: number; readonly maxEntries: number };

/**
 * Scoped RBAC configuration (`AuthPluginOptions.scopedRbac`).
 *
 * @since 0.9.0
 */
export interface ScopedRbacOptions {
  /** The grant sources, unioned. At least one. */
  readonly sources: readonly GrantSourceConfig[];
  /** Catalogue permissions no `rbac` role names, made checkable. */
  readonly permissions?: readonly string[];
  /**
   * The scopes whose grants ALSO apply in `scope` — its parent, a delegating
   * tenant. Walked transitively; a cycle, or exceeding `maxScopeDepth` or
   * `maxScopeNodes`, denies. Absent: scopes are flat.
   */
  readonly inheritsFrom?: (
    scope: ScopeRef,
    signal: AbortSignal,
  ) => readonly ScopeRef[] | Promise<readonly ScopeRef[]>;
  /**
   * The scope type compared against the resolved request tenant (default
   * `'tenant'`): a check whose own scope is of this type and names another
   * tenant denies.
   */
  readonly tenantScopeType?: string;
  /** Where each limited role may be granted. A role absent here is unlimited. */
  readonly grantableIn?: Readonly<Record<string, ScopedRoleLimit>>;
  /** Per-scope custom roles, bundling catalogue permissions only. */
  readonly customRoles?: IScopedRoleSource | RegistryFactory<IScopedRoleSource>;
  /**
   * Whether the authority a principal carries itself — its `roles` and its
   * `permissions` (including `'*'`) — counts in EVERY scope (M113e, V9-28).
   * Default `false`: a scoped check is decided by grants alone, so a token
   * role `admin` does not pass `requireScopedRole('admin')` in a tenant that
   * granted it nothing. `true` restores the behaviour before 0.10.0: each
   * principal role is a global grant (still limited by `grantableIn`) and
   * each principal permission satisfies every scoped permission check. The
   * unscoped guards (`requireRole`, `requirePermission`) read the principal
   * either way.
   *
   * @since 0.10.0
   */
  readonly principalAuthorityIsGlobal?: boolean;
  /** When grants are resolved (default `'request'`). */
  readonly timing?: ScopedRbacTiming;
  /** The deadline on every source and resolver call, 1–60 000 ms (default 2 000). */
  readonly sourceTimeoutMs?: number;
  /** The most grants one resolution may return, 1–10 000 (default 256); more denies. */
  readonly maxGrantsPerPrincipal?: number;
  /** The deepest `inheritsFrom` walk, 1–64 (default 8); deeper denies. */
  readonly maxScopeDepth?: number;
  /** The most scopes one walk may visit, 1–1 024 (default 32); more denies. */
  readonly maxScopeNodes?: number;
  /** The most custom roles one scope may define, 1–10 000 (default 128); more denies. */
  readonly maxCustomRoles?: number;
  /** The most permissions one custom role may bundle, 1–10 000 (default 256); more denies. */
  readonly maxPermissionsPerRole?: number;
}
