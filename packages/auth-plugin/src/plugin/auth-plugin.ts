/**
 * AuthPlugin factory that registers authentication and authorization services.
 *
 * @module
 */

import type {
  IAuthorizationDiagnosticsSource,
  IAuthorizationPolicyService,
  IPlugin,
  IPluginContext,
  IRuntimeServices,
  PolicyDefinition,
  RbacConfig,
} from '@setu-ts/common';
import {
  CAPABILITIES,
  createPathMatcher,
  PLUGIN_PRIORITY,
  resolveProbeTiming,
  SCOPED_RBAC_POLICY,
} from '@setu-ts/common';
import type { IAuthStrategy, ISessionService } from '@setu-ts/common';
import type { ApiKeyOptions, AuthPluginOptions } from '../interfaces/index.ts';
import { JwtService } from '../services/jwt-service.ts';
import { AuthService, LocalStrategy } from '../services/auth-service.ts';
import { RbacService } from '../services/rbac-service.ts';
import { JwtStrategy } from '../strategies/jwt-strategy.ts';
import { ApiKeyStrategy } from '../strategies/api-key-strategy.ts';
import { SessionStrategy } from '../strategies/session-strategy.ts';
import type { IAccessTokenRevocationStore } from '../stores/access-token-revocation-store.ts';
import { attachAuthorizationObserver } from '../diagnostics/authorization-observer.ts';
import { AuthPluginConfigurationError } from '../errors.ts';
import { authMiddleware } from '../middleware/auth-middleware.ts';
import {
  AuthorizationObservationCollector,
  compileAuthorizationDiagnosticsOptions,
  createDisabledAuthorizationSource,
  createUnsupportedAuthorizationSource,
} from '../diagnostics/authorization-observation-collector.ts';
import { compileIssuers } from '../issuers/trusted-issuer.ts';
import { IssuerKeySet } from '../issuers/key-set-cache.ts';
import { createStateChangeReporter } from '../issuers/failure-reporter.ts';
import { createAuthCheck } from '../utils/auth-check.ts';
import type { RunAuthCheck } from '../utils/auth-check.ts';
import { reportAuthFailure } from '../utils/failure-log.ts';
import { createDefaultAuthHttp } from '../issuers/auth-http.ts';
import { IssuerStrategy } from '../strategies/issuer-strategy.ts';
import { bearerTokenOf } from '../strategies/bearer-token.ts';
import { compileSignIn } from '../sign-in/config.ts';
import type { CompiledSignIn } from '../sign-in/config.ts';
import { compileResourceServer, createResourceHosts } from '../resource-server/config.ts';
import type { CompiledResourceServer } from '../resource-server/config.ts';
import { bearerChallenge } from '../resource-server/challenge.ts';
import { registerMetadataRoute } from '../resource-server/metadata-route.ts';
import { registerSignInRoutes } from '../sign-in/routes.ts';
import { AuthSessionService } from '../sign-in/auth-session-service.ts';
import { AuthEventSource } from '../events/auth-events.ts';
import { AuthSessionStrategy } from '../strategies/auth-session-strategy.ts';
import { compilePasskeys } from '../passkeys/ceremonies.ts';
import type { CompiledPasskeys } from '../passkeys/ceremonies.ts';
import { PasskeyCeremonies } from '../passkeys/ceremonies.ts';
import { registerPasskeyRoutes } from '../passkeys/routes.ts';
import { readCertificates } from '../saml/certificates.ts';
import { loadSaml } from '../saml/loader.ts';
import { validatePolicyDefinition } from '../policies/define-policy.ts';
import { PolicyService } from '../policies/policy-service.ts';
import { scanPolicyGuards, scanSecurityNames } from '../policies/startup-scan.ts';
import { registerSamlRoutes } from '../saml/routes.ts';
import { compileScopedRbac } from '../scoped/options.ts';
import type { CompiledScopedRbac } from '../scoped/options.ts';
import { createScopedRbac } from '../scoped/scoped-policy.ts';
import type { ScopedRbac } from '../scoped/scoped-policy.ts';
import { GrantResolutionError } from '../scoped/errors.ts';
import type { LoadedSamlProvider } from '../saml/routes.ts';
import { jwtAlgorithm, resolveJwtSecret } from '../secret/jwt-secret.ts';
import { VERSION } from '../version.ts';
import { checkStrategyOptions, requireMethods } from '../utils/options.ts';
import { SignedValuesService } from '../signing/signed-values.ts';
import { resolveSigningSecrets } from '../signing/signing-secret.ts';
import { resolveAccountFlows } from '../accounts/config.ts';
import { AccountFlowsService } from '../accounts/account-flows.ts';
import { PasswordHasher } from '../services/password-hasher.ts';

const AUTH_MIDDLEWARE_PRIORITY = 300;

/**
 * AuthPlugin factory.
 *
 * Creates a plugin that registers:
 * - IJwtService under CAPABILITIES.JWT when `jwt` is configured
 * - IAuthService under CAPABILITIES.AUTH, always
 * - IAuthorizationDiagnosticsSource under CAPABILITIES.AUTHORIZATION_DIAGNOSTICS, always
 * - IAuthorizationService under CAPABILITIES.AUTHORIZATION when `rbac` is configured
 * - IAuthorizationPolicyService under CAPABILITIES.AUTHORIZATION_POLICIES, always
 *   (holding the `policies` option's definitions; sealed once the app starts)
 * - IAuthSessionService under CAPABILITIES.AUTH_SESSION when `signIn` is configured
 * - IAuthEventSource under CAPABILITIES.AUTH_EVENTS when `signIn` is configured
 * - ISignedValues under CAPABILITIES.SIGNED_VALUES when `signedValues` is configured
 * - IAccountFlows under CAPABILITIES.ACCOUNT_FLOWS when `accounts` is configured
 *
 * @param options - Plugin configuration options
 * @returns A configured IPlugin instance
 * @throws {AuthPluginConfigurationError} For invalid options, or during registration
 *   when an HS256 key cannot resolve to at least 32 bytes, RS256 keys are incomplete, or a
 *   configured role inherits one that is not configured
 *
 * @example
 * ```typescript
 * app.register(AuthPlugin({
 *   jwt: { secret: process.env.JWT_SECRET! },
 *   rbac: {
 *     roles: {
 *       admin: { permissions: ['*'], inherits: ['user'] },
 *       user: { permissions: ['users:read'] },
 *     },
 *   },
 * }));
 * // Passive authentication is registered globally at priority 300.
 * ```
 */
export function AuthPlugin(options: AuthPluginOptions): IPlugin {
  if (
    options.confineScopedTokens !== undefined &&
    typeof options.confineScopedTokens !== 'boolean'
  ) {
    throw new AuthPluginConfigurationError('auth-plugin: confineScopedTokens must be a boolean');
  }
  const confineScopedTokens = options.confineScopedTokens ?? true;
  checkStrategyOptions(options);
  if (
    options.middleware !== undefined &&
    options.middleware !== false &&
    options.middleware.priority !== undefined &&
    !Number.isInteger(options.middleware.priority)
  ) {
    throw new AuthPluginConfigurationError(
      'auth-plugin: middleware.priority must be a finite integer',
    );
  }

  // Authorization decision explanations (M98h): the option is validated HERE,
  // at construction, whether or not RBAC is configured — a malformed option
  // refuses before any application exists rather than at `start()`, and is
  // never silently accepted by a JWT-only registration.
  const authorizationPolicy =
    options.authorizationDiagnostics === undefined
      ? null
      : compileAuthorizationDiagnosticsOptions(options.authorizationDiagnostics);

  // Outside issuers (M100b): validated here, at construction, because every
  // refusal is a configuration that would silently weaken verification.
  const compiledIssuers = options.issuers === undefined ? [] : compileIssuers(options.issuers);
  // Resource-server metadata (M132): validated at construction too, so a bad
  // resource URL never becomes a route the application cannot serve.
  const compiledResourceServer: CompiledResourceServer | null =
    options.resourceServer === undefined
      ? null
      : compileResourceServer(options.resourceServer, compiledIssuers);
  // Sign-in (M100c): validated HERE too, at construction, because every refusal
  // is a configuration that would otherwise fail at the provider — with an error
  // that names neither the option nor the route.
  const compiledSignIn: CompiledSignIn | null =
    options.signIn === undefined ? null : compileSignIn(options.signIn);
  // Passkeys (M100e): validated at construction too, beside the sign-in arm,
  // so a malformed origin or rpId refuses before an application exists.
  const compiledPasskeys: CompiledPasskeys | null =
    compiledSignIn === null || compiledSignIn.passkeys === null
      ? null
      : compilePasskeys(compiledSignIn.passkeys);
  // Authorization policies (M110a): validated HERE, at construction, like
  // every other option, so a malformed policy or a duplicate name refuses
  // before any application exists.
  const policies = compilePolicies(options.policies);
  // Scoped RBAC (M110b): validated here too. Needs `rbac` (its catalogue) and,
  // for 'sign-in' timing, `signIn`.
  const compiledScoped: CompiledScopedRbac | null =
    options.scopedRbac === undefined
      ? null
      : compileScopedRbac(
          options.scopedRbac,
          options.rbac,
          compiledSignIn !== null,
          confineScopedTokens,
        );
  // Account flows (M147): validated at construction, like sign-in.
  if (
    options.signedValues !== undefined &&
    (typeof options.signedValues !== 'object' || options.signedValues === null)
  ) {
    throw new AuthPluginConfigurationError('auth-plugin: signedValues must be an object.');
  }
  const accountFlows = resolveAccountFlows(options);
  const sendsMail =
    accountFlows !== undefined &&
    (accountFlows.passwordReset !== undefined || accountFlows.emailVerification !== undefined);

  /** Registers the signed-value service and, when configured, the account flows. */
  function registerSigning(
    ctx: IPluginContext,
    runtime: IRuntimeServices,
    secrets: readonly string[],
  ): void {
    const signer = new SignedValuesService(runtime, secrets, () =>
      ctx.services.get(CAPABILITIES.ROUTE_URLS),
    );
    ctx.services.register(CAPABILITIES.SIGNED_VALUES, signer);
    if (accountFlows === undefined || options.accounts === undefined) return;
    const flows = new AccountFlowsService({
      flows: accountFlows,
      directory: options.accounts.directory,
      signer,
      hasher: new PasswordHasher(runtime),
      services: ctx.services,
      runtime,
    });
    ctx.services.register(CAPABILITIES.ACCOUNT_FLOWS, flows);
    // Detached reset deliveries get a bounded chance to finish TWICE: once
    // in `onStopping` while traffic still flows, and again in `onShutdown` —
    // the kernel runs `onStopping` BEFORE it drains in-flight requests
    // (application.ts: runStopping, then the request drain, then
    // runShutdown), so a flow a request started after `onStopping` ran and
    // that was still pending at `onShutdown` is waited for AFTER the request
    // drain and BEFORE any plugin's onClose closes storage.
    ctx.lifecycle.onStopping(() => flows.drain());
    ctx.lifecycle.onShutdown(() => flows.drain());
  }

  if (options.http !== undefined && compiledIssuers.length === 0 && compiledSignIn === null) {
    throw new AuthPluginConfigurationError(
      'auth-plugin: http is only read for issuers and signIn; configure one or drop http',
    );
  }

  function registerServices(
    ctx: IPluginContext,
    secrets?: readonly (string | Uint8Array)[],
  ): void | Promise<void> {
    // Resolve runtime
    const runtime = ctx.services.get<IRuntimeServices>('runtime');
    // Every callback and store a sign-in check waits for runs through this.
    const check = createAuthCheck(resolveProbeTiming(runtime));
    // Scoped RBAC (M110b): built before the sign-in block, which reads it
    // for 'sign-in' timing. The logger is read at call time.
    const scoped: ScopedRbac | null =
      compiledScoped === null
        ? null
        : createScopedRbac(compiledScoped, resolveProbeTiming(runtime), () => ctx.logger);

    // The outbound seam is shared by the issuer key-set caches (M100b) and the
    // sign-in routes (M100c): one place to configure it, one place to fake it.
    const http = options.http ?? createDefaultAuthHttp();
    // Reporting is best-effort: a throwing logger must not abort a strategy
    // chain or a route handler whose outcome is already decided.
    const debug = (message: string): void => {
      try {
        ctx.logger?.debug(message);
      } catch {
        // Swallowed deliberately.
      }
    };
    const warn = (message: string): void => {
      try {
        ctx.logger?.warn(message);
      } catch {
        // Swallowed deliberately.
      }
    };
    // Per-host resource surface (M143l §3.7): the predicate runs before the
    // per-origin cache on every challenge and metadata request for a non-base
    // host, and on every bearer request to one when `issuers` is configured
    // (D21); the cache holds only the built document in a bounded LRU. Unset `resourceHosts` keeps the fixed value for every
    // request.
    const resourceHosts =
      compiledResourceServer === null
        ? null
        : createResourceHosts(compiledResourceServer, options.resourceServer?.resourceHosts, warn);

    // Build strategies list
    const strategies: IAuthStrategy[] = [];
    let jwtService: JwtService | null = null;
    const jwtAlgorithmInUse = options.jwt === undefined ? null : jwtAlgorithm(options.jwt);

    if (options.jwt !== undefined && jwtAlgorithmInUse !== null) {
      const algorithm = jwtAlgorithmInUse;
      const jwtOptions: {
        secret?: string | Uint8Array | readonly (string | Uint8Array)[];
        privateKey?: string;
        publicKey?: string;
        algorithm: 'HS256' | 'RS256';
        expectedAudience?: string;
        expectedIssuer?: string;
      } = { algorithm };
      if (secrets !== undefined) {
        jwtOptions.secret = secrets;
      }
      if (options.jwt.privateKey !== undefined) {
        jwtOptions.privateKey = options.jwt.privateKey;
      }
      if (options.jwt.publicKey !== undefined) {
        jwtOptions.publicKey = options.jwt.publicKey;
      }
      if (options.jwt.audience !== undefined) {
        jwtOptions.expectedAudience = options.jwt.audience;
      }
      if (options.jwt.issuer !== undefined) {
        jwtOptions.expectedIssuer = options.jwt.issuer;
      }

      jwtService = new JwtService(runtime, jwtOptions);
      const jwtStrategyOpts: {
        jwtService: JwtService;
        header?: string;
        scheme?: string;
        tenantClaim?: string;
        accessTokenRevocationStore?: IAccessTokenRevocationStore;
        check: RunAuthCheck;
      } = { jwtService, check };
      if (options.jwt.tenantClaim !== undefined) {
        jwtStrategyOpts.tenantClaim = options.jwt.tenantClaim;
      }
      if (options.jwt.header !== undefined) {
        jwtStrategyOpts.header = options.jwt.header;
      }
      if (options.jwt.scheme !== undefined) {
        jwtStrategyOpts.scheme = options.jwt.scheme;
      }
      if (options.jwt.accessTokenRevocationStore !== undefined) {
        // Refused here, at registration: a store without the method the JWT
        // strategy calls would otherwise answer 503 on every bearer request.
        jwtStrategyOpts.accessTokenRevocationStore = requireMethods(
          'auth-plugin',
          'jwt.accessTokenRevocationStore',
          options.jwt.accessTokenRevocationStore,
          ['isRevoked'],
        );
      }
      strategies.push(new JwtStrategy(jwtStrategyOpts));
    }

    // One warning per provider for keys it publishes that are not used.
    const weakKeyReporter = createStateChangeReporter({ warn, debug });
    const weakKeys = (label: string) => (name: string, count: number) =>
      weakKeyReporter.failed(
        `${label} ${name}`,
        'weak-keys',
        `auth-plugin: ${label} '${name}' publishes ${count} RSA key(s) that are unreadable or ` +
          'under 2048 bits; they are not used, so tokens signed with them are refused',
      );

    // Outside-issuer strategy (M100b), immediately after the JWT strategy and
    // reading the same header and scheme. The logger is read at call time.
    const issuerKeySets: IssuerKeySet[] = [];
    if (compiledIssuers.length > 0) {
      // One reporter for the bearer path: a provider the operator cannot
      // reach warns once per change of reason per issuer, and a successful
      // refresh resets it so the next outage warns again (M119g, V10-62).
      const issuerReporter = createStateChangeReporter({ warn, debug });
      const bindings = compiledIssuers.map((issuer) => {
        const keySet = new IssuerKeySet(issuer, runtime, http, {
          failed: (name, reason) =>
            issuerReporter.failed(
              name,
              reason,
              `auth-plugin: issuer '${name}' key-set refresh failed (${reason})`,
            ),
          recovered: (name) => issuerReporter.recovered(name),
          weakKeys: weakKeys('issuer'),
        });
        issuerKeySets.push(keySet);
        return { issuer, keySet };
      });
      strategies.push(
        new IssuerStrategy({
          bindings,
          runtime,
          check,
          report: (name, reason) =>
            debug(`auth-plugin: issuer '${name}' token refused (${reason})`),
          ...(options.jwt?.header !== undefined ? { header: options.jwt.header } : {}),
          ...(options.jwt?.scheme !== undefined ? { scheme: options.jwt.scheme } : {}),
          // The per-host resource (M143l §3.7, revised): the request's accepted
          // extra audience is recorded by the auth middleware from the
          // proxy-aware origin, and the strategy reads it from the request.
          ...(resourceHosts === null ? {} : { perHostAudience: true }),
        }),
      );
      // Abort key-set fetches at the START of stop(): the kernel drains
      // in-flight requests before onClose, so a request parked on a fetch
      // would otherwise hold shutdown for up to fetchTimeoutMs. Cached sets
      // stay usable for requests still being served in this window. On Workers a
      // fetch belongs to its request and ends at its own timeout instead.
      ctx.lifecycle.onStopping(() => {
        for (const keySet of issuerKeySets) {
          keySet.close();
        }
      });
      // Reads cached state only. Shared issuer faults stay in data:
      // determineStatusCode withdraws every non-up replica from /ready.
      ctx.health.register('auth', () => {
        const states: Record<string, string> = {};
        let current = true;
        compiledIssuers.forEach((issuer, index) => {
          const state = issuerKeySets[index].state();
          states[issuer.name] = state;
          current &&= state === 'current';
        });
        return Promise.resolve({
          status: 'up',
          data: { issuers: states, current },
        });
      });
    }

    // API key strategy (optional)
    if (options.apiKey) {
      const apiKeyOpts: {
        header?: string;
        validate: ApiKeyOptions['validate'];
        check: RunAuthCheck;
      } = { validate: options.apiKey.validate, check };
      if (options.apiKey.header !== undefined) {
        apiKeyOpts.header = options.apiKey.header;
      }
      strategies.push(new ApiKeyStrategy(apiKeyOpts));
    }

    // Session strategy (optional). Fails at register() rather than per
    // request: the session service is resolved once, and a misconfiguration
    // (session arm without SessionPlugin) is a startup error, not a 401.
    if (options.session !== undefined) {
      if (!ctx.services.has(CAPABILITIES.SESSION)) {
        throw new Error(
          'auth-plugin: options.session requires the session capability — register the session-plugin (SessionPlugin), or drop options.session',
        );
      }
      const sessionService = ctx.services.get<ISessionService>(CAPABILITIES.SESSION);
      strategies.push(
        new SessionStrategy({ sessionService, toPrincipal: options.session.toPrincipal, check }),
      );
    }

    // Sign-in with an outside provider (M100c). Registered after the M73
    // session strategy so a session carrying an explicit identity is consulted
    // before this plugin's own record, and before any caller-supplied strategy.
    const signInKeySets: IssuerKeySet[] = [];
    // Set only when a saml provider is configured; awaited as register()'s
    // last step, so every other configuration still registers synchronously.
    let loadSamlRoutes: (() => Promise<void>) | null = null;
    // The authentication event source: built when `signIn` is
    // configured — before the auth service below, which takes it as the
    // optional sink that reports a refused password — and registered under
    // CAPABILITIES.AUTH_EVENTS for every other consumer.
    let authEvents: AuthEventSource | undefined;
    if (compiledSignIn !== null) {
      // The session is what holds the signed-in record and the pending state,
      // so this arm cannot work without it. Named as a startup error rather than
      // failing per request, exactly as options.session does.
      if (!ctx.services.has(CAPABILITIES.SESSION)) {
        throw new Error(
          'auth-plugin: options.signIn requires the session capability — register the session-plugin (SessionPlugin) alongside auth-plugin, or drop options.signIn',
        );
      }
      const sessionService = ctx.services.get<ISessionService>(CAPABILITIES.SESSION);

      // One key-set cache per oidc provider: it holds the discovery document the
      // routes read their endpoints from AND the keys the ID token verifies
      // against, so both come from the same issuer-checked fetch.
      const keySets = new Map<string, IssuerKeySet>();
      for (const provider of compiledSignIn.providers) {
        if (provider.compiledIssuer === undefined) {
          continue;
        }
        const keySet = new IssuerKeySet(provider.compiledIssuer, runtime, http, {
          // Debug-only: the sign-in route's reporter carries the operator
          // line, keyed by provider, so this path does not duplicate it.
          failed: (name, reason) =>
            debug(`auth-plugin: signIn['${name}'] key-set refresh failed (${reason})`),
          recovered: () => {},
          weakKeys: weakKeys('sign-in provider'),
        });
        keySets.set(provider.name, keySet);
        signInKeySets.push(keySet);
      }

      const mfa = compiledSignIn.mfa;
      // One check object serves the service (records) and the strategy
      // (compares), so both digest the stamp the same way. Cookie sessions use
      // the one effective stamp: signIn's, else the accounts one, so a password
      // reset that changes it always ends them (resolveAccountFlows refuses two
      // different readers).
      const stampReader = compiledSignIn.sessionStamp ?? accountFlows?.sessionStamp ?? null;
      const sessionStamp =
        stampReader === null ? null : { read: stampReader, subtle: runtime.subtle };
      // The authentication event source — registered under
      // CAPABILITIES.AUTH_EVENTS and handed to the sign-in owner, which
      // reports every completed sign-in, promotion and sign-out through it
      // after the outcome is decided. The sign-in routes, the SAML ACS and
      // the ceremonies report their own outcomes through the same service,
      // and the auth service below reports a refused password through it.
      authEvents = new AuthEventSource(warn, runtime, compiledSignIn.events);
      ctx.services.register(CAPABILITIES.AUTH_EVENTS, authEvents);
      // Detached deliveries get a bounded chance to finish TWICE:
      // once in `onStopping` while traffic still flows, and again in
      // `onShutdown` — the kernel runs `onStopping` BEFORE it drains
      // in-flight requests (application.ts: runStopping, then the request
      // drain, then runShutdown), so an event a request emitted while it was
      // still in flight at stop is waited for AFTER the request drain and
      // BEFORE any plugin's onClose closes storage. The last drain discards
      // what is left. `authEvents` is assigned here, never unset.
      const events = authEvents;
      ctx.lifecycle.onStopping(() => events.drain());
      ctx.lifecycle.onShutdown(() => events.drain(true));
      const authSessionService = new AuthSessionService({
        sessionService,
        check,
        now: () => runtime.now(),
        events: authEvents,
        ...(sessionStamp === null ? {} : { sessionStamp }),
        ...(compiledSignIn.refreshPrincipal === null
          ? {}
          : { refreshPrincipal: compiledSignIn.refreshPrincipal }),
        ...(scoped === null || compiledScoped?.timing.kind !== 'sign-in'
          ? {}
          : {
              scopedGrants: {
                resolveAll: async (principal) => {
                  const outcome = await scoped.resolver.resolveFromSources(principal, {
                    kind: 'all',
                  });
                  if (!outcome.ok) {
                    scoped.evaluator.report(outcome);
                    throw new GrantResolutionError(outcome.reason, outcome.source);
                  }
                  return outcome.grants;
                },
              },
            }),
        ...(mfa === null
          ? {}
          : {
              // The configured TTL passes through untouched; `AuthSessionService`
              // owns the default and is the only reader of the value, so the
              // option has exactly one owner.
              mfa: {
                required: mfa.required,
                ...(mfa.pendingTtlMs === undefined ? {} : { pendingTtlMs: mfa.pendingTtlMs }),
              },
            }),
      });
      ctx.services.register(CAPABILITIES.AUTH_SESSION, authSessionService);
      scoped?.resolver.useStoredGrants((request, principal) =>
        authSessionService.storedGrants(request, principal),
      );

      strategies.push(
        new AuthSessionStrategy({
          sessionService,
          check,
          ...(compiledSignIn.refreshPrincipal === null
            ? {}
            : { refreshPrincipal: compiledSignIn.refreshPrincipal }),
          ...(sessionStamp === null ? {} : { sessionStamp }),
        }),
      );

      registerSignInRoutes({
        router: ctx.router,
        config: compiledSignIn,
        sessionService,
        authSessionService,
        http,
        runtime,
        keySets,
        debug,
        warn,
        check,
      });

      // SAML (M100f): the library load is awaited by register() (below), so a
      // missing package or a Workers deployment without nodejs_compat fails at
      // startup with SamlRuntimeLoadError rather than at the first login.
      if (compiledSignIn.samlProviders.length > 0) {
        const samlProviders = compiledSignIn.samlProviders;
        const challengePath = mfa?.challengePath;
        loadSamlRoutes = async () => {
          const loaded: LoadedSamlProvider[] = [];
          for (const provider of samlProviders) {
            const certs = await readCertificates(provider.name, provider.idp.certs);
            loaded.push({
              provider: { ...provider, idp: { ...provider.idp, certs } },
              SAML: await loadSaml(provider.module),
            });
          }
          registerSamlRoutes({
            router: ctx.router,
            providers: loaded,
            authSessionService,
            runtime,
            debug,
            check,
            ...(challengePath === undefined ? {} : { challengePath }),
          });
        };
      }

      // Passkeys (M100e): the ceremonies ride the same session and
      // auth-session services the sign-in arm built, and register the four
      // ceremony routes under the sign-in base path.
      if (compiledPasskeys !== null) {
        const ceremonies = new PasskeyCeremonies({
          config: compiledPasskeys,
          runtime,
          sessionService,
          authSession: authSessionService,
          debug,
          mfaConfigured: compiledSignIn.mfa !== null,
          check,
        });
        registerPasskeyRoutes({
          router: ctx.router,
          basePath: compiledSignIn.basePath,
          ceremonies,
        });
      }

      // Abort discovery fetches at the START of stop(), as the issuer key sets
      // do: the kernel drains in-flight requests before onClose, so a login
      // parked on a provider would otherwise hold shutdown open.
      ctx.lifecycle.onStopping(() => {
        for (const keySet of signInKeySets) {
          keySet.close();
        }
      });
    }

    // Caller-supplied strategies, appended in declaration order after every
    // built-in (jwt → api-key → session → auth-session → caller).
    if (options.strategies !== undefined) {
      for (const strategy of options.strategies) {
        strategies.push(strategy);
      }
    }

    if (strategies.length === 0) {
      throw new AuthPluginConfigurationError(
        'auth-plugin requires at least one passive authentication strategy; configure jwt, issuers, apiKey, session, or strategies',
      );
    }

    // A strategy's name is its only identity; a duplicate makes the later
    // entry unreachable for anything that reasons about the chain by name.
    const seenNames = new Set<string>();
    for (const strategy of strategies) {
      if (seenNames.has(strategy.name)) {
        throw new Error(`auth-plugin: duplicate strategy name '${strategy.name}'`);
      }
      seenNames.add(strategy.name);
    }

    // Local strategy (optional, defaults to always-null). When no `local`
    // callback is configured, verifyCredentials resolves to null — and, the
    // app having configured no password check, that refusal reports no failed
    // sign-in: the strategy is marked unconfigured.
    const localStrategy = options.local
      ? new LocalStrategy(options.local.verify, true)
      : new LocalStrategy(() => Promise.resolve(null));

    // Create auth service. When a per-host resource surface exists and an
    // issuer strategy consumes it, the service records the accepted extra
    // audience before the strategies run, so every entry point that reaches
    // `authMiddleware()` — the global middleware, a route-level `authMiddleware()`,
    // and an excluded path — records it (review-2 G7). A service with no issuer
    // strategy never runs the predicate.
    const authService = new AuthService(
      strategies,
      localStrategy,
      resourceHosts !== null && compiledIssuers.length > 0
        ? (ctx) => {
            // Only record when the request carries a bearer credential: the
            // issuer strategy reads the extra audience only for a bearer-carrying
            // request, and an anonymous or headerless request has nothing to read.
            // The token is read by the same helper the issuer strategy uses.
            const header = options.jwt?.header ?? 'authorization';
            const scheme = options.jwt?.scheme ?? 'bearer';
            const token = bearerTokenOf(ctx.request.headers.get(header), scheme);
            if (token === undefined) {
              return;
            }
            resourceHosts.recordExtraAudienceFor(ctx);
          }
        : undefined,
      // The event source when `signIn` is configured, else undefined: a
      // refused password is reported through it.
      authEvents,
      (source, error) => reportAuthFailure(ctx.services, source, error),
    );

    // Register services
    if (jwtService !== null) {
      ctx.services.register(CAPABILITIES.JWT, jwtService);
    }
    ctx.services.register(CAPABILITIES.AUTH, authService);

    if (compiledResourceServer !== null && resourceHosts !== null) {
      registerMetadataRoute(ctx.router, compiledResourceServer, resourceHosts);
    }

    // One challenge writer for every 401/scope-403 producer (M132 §3.3),
    // in the auth band and registered BEFORE `auth` so it wraps it. It reads
    // only the request and the response, so `middleware: false` keeps it: an
    // app that authenticates per route still needs the challenge.
    if (
      options.jwt !== undefined ||
      compiledIssuers.length > 0 ||
      compiledResourceServer !== null
    ) {
      ctx.middleware.add(
        bearerChallenge({
          // Read the credential where the bearer strategies read it, so a
          // custom `jwt.header`/`jwt.scheme` still reports `invalid_token`.
          ...(options.jwt?.header !== undefined ? { header: options.jwt.header } : {}),
          ...(options.jwt?.scheme !== undefined ? { scheme: options.jwt.scheme } : {}),
          // The API-key header name, so a 401 to a request that presented it
          // with no bearer credential gets no Bearer challenge (M143l §3.5,
          // rule 1); set only when an API-key strategy is configured.
          ...(options.apiKey === undefined
            ? {}
            : { apiKeyHeader: options.apiKey.header ?? 'X-API-Key' }),
          ...(compiledResourceServer === null
            ? {}
            : {
                resourceMetadata: compiledResourceServer.metadataUrl,
                // The per-host `resource_metadata` (M143l §3.7): names the
                // request's host when the predicate accepts it.
                ...(resourceHosts === null
                  ? {}
                  : { resourceMetadataFor: resourceHosts.metadataUrlFor }),
              }),
        }),
        { name: 'bearer-challenge', priority: AUTH_MIDDLEWARE_PRIORITY },
      );
    }

    if (options.middleware !== false) {
      const configured = options.middleware ?? {};
      const isExcluded = createPathMatcher(configured.exclude ?? []);
      const authenticate = authMiddleware();
      ctx.middleware.add(
        async (requestContext, next): Promise<void> => {
          if (isExcluded(requestContext.request.path)) {
            await next();
            return;
          }
          // The accepted extra audience is recorded inside `authMiddleware()`
          // itself, before the strategies run, so it is recorded on every
          // entry point that reaches it — not only here (review-2 G7).
          await authenticate(requestContext, next);
        },
        {
          name: 'auth',
          priority: configured.priority ?? AUTH_MIDDLEWARE_PRIORITY,
        },
      );
    }

    // Authorization decision explanations (M98h). The AuthPlugin ALWAYS
    // registers a source under CAPABILITIES.AUTHORIZATION_DIAGNOSTICS: a
    // `disabled`-answering source without the option (whether or not RBAC
    // is configured — the owning plugin's answer that observation was never
    // opted into), an `unsupported` (`rbac-not-configured`) source when the
    // option is present but RBAC is absent, and an active collector when
    // both are present. The boolean IAuthorizationService remains
    // authoritative and unchanged; a diagnostic failure can never alter an
    // allow/deny or a guard's short-circuit order.
    if (options.rbac !== undefined) checkRoleInheritance(options.rbac);
    const rbacService =
      options.rbac === undefined ? null : new RbacService(options.rbac, confineScopedTokens);
    if (rbacService !== null) {
      ctx.services.register(CAPABILITIES.AUTHORIZATION, rbacService);
    }
    // Authorization policies (M110a). The logger is read at CALL time, so a
    // logger registered after this plugin still receives a throwing
    // policy's report.
    const policyService = new PolicyService(() => ctx.logger);
    for (const policy of policies) {
      policyService.define(policy);
    }
    if (scoped !== null) {
      policyService.define(scoped.policy);
      // Factory sources resolve once every plugin has registered — the
      // first phase at which the registry holds every capability (M101c).
      ctx.lifecycle.onInit(() => {
        scoped.resolver.bind(ctx.services);
      });
    }
    ctx.services.register(CAPABILITIES.AUTHORIZATION_POLICIES, policyService);
    // After every plugin has registered its routes and before the server
    // listens: a guard naming an unregistered policy, or a strategy nothing
    // configured, fails start(), and the policy set is then fixed for the life
    // of the application.
    ctx.lifecycle.onBootstrap(() => {
      scanPolicyGuards(
        ctx.router.listRoutes(),
        ctx.services.get<IAuthorizationPolicyService>(CAPABILITIES.AUTHORIZATION_POLICIES),
      );
      policyService.seal();
      // The same moment for the names the other guards require: every route is registered,
      // and nothing is listening yet.
      scanSecurityNames(ctx.router.listRoutes(), {
        services: ctx.services,
        authService,
        strategyNames: strategies.map((strategy) => strategy.name),
        roles: options.rbac?.roles ?? null,
        authorizationService: rbacService,
        warn,
      });
      if (compiledScoped !== null) {
        const unknown = new Set<string>();
        for (const source of compiledScoped.sources) {
          if (source.kind !== 'static') continue;
          for (const grants of source.bySubject.values()) {
            for (const { role, scope } of grants) {
              if (
                !compiledScoped.roles.has(role) &&
                (scope === null || compiledScoped.customRoles === undefined)
              ) {
                unknown.add(`role '${role}'`);
              }
            }
          }
        }
        if (unknown.size > 0) {
          warn(
            `auth-plugin: static grants for ${[...unknown].join(', ')} give no access. Define these roles in AuthPlugin({ rbac }) or remove the grants.`,
          );
        }
      }
    });

    let authorizationSource: IAuthorizationDiagnosticsSource;
    if (authorizationPolicy === null) {
      authorizationSource = createDisabledAuthorizationSource();
    } else if (rbacService === null) {
      authorizationSource = createUnsupportedAuthorizationSource('rbac-not-configured');
    } else {
      const collector = new AuthorizationObservationCollector(
        authorizationPolicy,
        runtime,
        ctx.services,
        rbacService,
      );
      attachAuthorizationObserver(rbacService, collector);
      authorizationSource = collector;
    }
    ctx.services.register(CAPABILITIES.AUTHORIZATION_DIAGNOSTICS, authorizationSource);

    // Cleanup on close
    ctx.lifecycle.onClose(() => {
      // JwtService cached keys are GC'd when the service is dropped. Key sets
      // are closed here too (idempotent).
      for (const keySet of issuerKeySets) {
        keySet.close();
      }
      for (const keySet of signInKeySets) {
        keySet.close();
      }
      if (authorizationSource instanceof AuthorizationObservationCollector) {
        authorizationSource.close();
      }
    });

    // Last, after every synchronous refusal above. Unusable signing keys reject
    // register(), as does a SAML library that cannot be loaded.
    const checkKeys = jwtAlgorithmInUse === 'RS256' ? jwtService?.checkKeys() : undefined;
    if (loadSamlRoutes === null) return checkKeys;
    return Promise.all([checkKeys, loadSamlRoutes()]).then(() => undefined);
  }

  return {
    name: 'auth-plugin',
    version: VERSION,
    provides: [
      ...(options.jwt === undefined ? [] : [CAPABILITIES.JWT]),
      CAPABILITIES.AUTH,
      CAPABILITIES.AUTHORIZATION_DIAGNOSTICS,
      ...(options.rbac === undefined ? [] : [CAPABILITIES.AUTHORIZATION]),
      // M110a: always provided, independent of rbac — DecoratorPlugin's
      // class-form policies need a registry even when `policies` is absent.
      CAPABILITIES.AUTHORIZATION_POLICIES,
      // M100c: one owner of "who is signed in", resolved by applications'
      // password logins and by every later federation milestone.
      // The authentication event source is registered with the
      // sign-in owner, so it is provided on the same condition.
      ...(compiledSignIn === null ? [] : [CAPABILITIES.AUTH_SESSION, CAPABILITIES.AUTH_EVENTS]),
      // M147: present only when configured, so existing applications provide nothing new.
      ...(options.signedValues === undefined ? [] : [CAPABILITIES.SIGNED_VALUES]),
      ...(accountFlows === undefined ? [] : [CAPABILITIES.ACCOUNT_FLOWS]),
    ],
    ...(sendsMail ? { dependencies: [CAPABILITIES.MAIL] } : {}),
    // The session strategy reads the session service, but only when
    // `options.session` is configured — the edge orders SessionPlugin before
    // AuthPlugin within the shared NORMAL priority band. `route-urls` is read
    // lazily by `signRoute`, after the kernel has started.
    optionalDependencies: [
      CAPABILITIES.SESSION,
      CAPABILITIES.SECRETS,
      CAPABILITIES.CONFIG,
      CAPABILITIES.ROUTE_URLS,
    ],
    priority: PLUGIN_PRIORITY.NORMAL,

    register(ctx: IPluginContext): void | Promise<void> {
      if (options.jwt === undefined && options.signedValues === undefined) {
        return registerServices(ctx);
      }
      const runtime = ctx.services.get(CAPABILITIES.RUNTIME);
      const secret =
        options.jwt === undefined
          ? undefined
          : resolveJwtSecret(options.jwt, ctx.services, runtime.env, ctx.logger);
      const withJwt = (
        resolved: readonly (string | Uint8Array)[] | undefined,
      ): void | Promise<void> => {
        const signedValues = options.signedValues;
        if (signedValues === undefined) return registerServices(ctx, resolved);
        const signing = resolveSigningSecrets(
          signedValues,
          ctx.services,
          runtime.env,
          resolved,
          ctx.logger,
        );
        const withSigning = (secrets: readonly string[]): void | Promise<void> => {
          registerSigning(ctx, runtime, secrets);
          return registerServices(ctx, resolved);
        };
        return signing instanceof Promise ? signing.then(withSigning) : withSigning(signing);
      };
      return secret instanceof Promise ? secret.then(withJwt) : withJwt(secret);
    },
  };
}

/**
 * Checks that every role a configured role inherits is configured too.
 *
 * An unconfigured parent contributes nothing when permissions are resolved, so
 * a misspelled name would silently take its permissions away from the role
 * that inherits it. Every such pair is named in one error.
 *
 * @param rbac - The configured roles
 * @throws {AuthPluginConfigurationError} When a role inherits one that is not configured
 */
function checkRoleInheritance(rbac: RbacConfig): void {
  const problems: string[] = [];
  for (const [role, definition] of Object.entries(rbac.roles)) {
    for (const parent of definition.inherits ?? []) {
      // Own property only: `in` would also find `constructor` and `toString`.
      if (!Object.hasOwn(rbac.roles, parent)) {
        problems.push(`rbac role '${role}' inherits '${parent}', which is not configured`);
      }
    }
  }
  if (problems.length > 0) {
    throw new AuthPluginConfigurationError(
      `auth-plugin: ${problems.join('; ')} — configure the inherited role, or remove it from inherits`,
    );
  }
}

/**
 * Validates the `policies` option: each definition, and that no two share a
 * name. Returns the validated, frozen copies.
 */
function compilePolicies(policies: AuthPluginOptions['policies']): readonly PolicyDefinition[] {
  if (policies === undefined) {
    return [];
  }
  if (!Array.isArray(policies)) {
    throw new AuthPluginConfigurationError('auth-plugin: policies must be an array');
  }
  const names = new Set<string>();
  return policies.map((policy) => {
    const validated = validatePolicyDefinition(policy);
    // Reserved whether or not `scopedRbac` is set, so enabling it later can
    // never silently shadow an application policy (M110b plan §3.2).
    if (validated.name === SCOPED_RBAC_POLICY) {
      throw new AuthPluginConfigurationError(
        `auth-plugin: the policy name ${JSON.stringify(SCOPED_RBAC_POLICY)} is reserved for ` +
          'scoped RBAC — configure AuthPlugin({ scopedRbac }) instead',
      );
    }
    if (names.has(validated.name)) {
      throw new AuthPluginConfigurationError(
        `auth-plugin: two authorization policies are named ${JSON.stringify(validated.name)}`,
      );
    }
    names.add(validated.name);
    return validated;
  });
}
