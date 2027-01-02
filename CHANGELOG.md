# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project follows
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Breaking changes

- **BREAKING — sdk** (#678) — Uncaught client deadlines and lost connections can answer 504, and
  connections that could not be made can answer 503.
  ([upgrade step](docs/upgrading.md#handle-outbound-failures-from-sdk-and-discoveryfetch)).
- **BREAKING — service-discovery-plugin** (#678) — `discoveryFetch()` marks refused connections as
  503 and connections lost after sending as 504.
  ([upgrade step](docs/upgrading.md#handle-outbound-failures-from-sdk-and-discoveryfetch)).
- **BREAKING — session-plugin** (#678) — Managed session secrets support comma-separated rotation
  keys. ([upgrade step](docs/upgrading.md#configure-rotation-for-sessionplugin)).
- **BREAKING — database-plugin** (#678) — MongoDB and memory updates leave fields set to `undefined`
  alone. Use `null` to clear a field.
  ([upgrade step](docs/upgrading.md#clear-fields-with-null-in-database-plugin)).
- **BREAKING — decorator-plugin** (#678) — Duplicate factory tokens and tokens shared by a module
  class and factory stop startup.
  ([upgrade step](docs/upgrading.md#give-each-module-provider-in-decorator-plugin-its-own-token)).
- **BREAKING — common, config-plugin, cli** (#678) — An unquoted `.env` value ends at the first `#`,
  in `parseEnv`, `ConfigPlugin` and `setu workspace deploy`.
  ([upgrade step](docs/upgrading.md#quote-env-values-that-contain-a-hash-parseenv)).
- **BREAKING — storage-plugin** (#678) — Upload content types must be printable ASCII with no
  leading or trailing space. This includes Workers R2 storage.
  ([upgrade step](docs/upgrading.md#pass-printable-contenttype-values-to-storage-plugin)).

- **BREAKING — common, resilience-plugin, sdk** (#677) — Resilience and SDK policies use `windowMs`,
  `resetTimeoutMs`, `delayMs` and `maxDelayMs`. Resilience wraps use `timeoutMs`.
  ([upgrade step](docs/upgrading.md#use-windowms-and-timeoutms-in-policies)).
- **BREAKING — common, scheduler-plugin, decorator-plugin, cache-plugin, database-plugin** (#677) —
  Scheduler retries use `delayMs`, cache stores use `defaultTtlSeconds` and database adapters use
  `transactionTimeoutMs`.
  ([upgrade step](docs/upgrading.md#use-delayms-defaultttlseconds-and-transactiontimeoutms)).
- **BREAKING — common** (#677) — `isRealPathContained` replaces `assertRealPathContained`.
  ([upgrade step](docs/upgrading.md#use-isrealpathcontained)).
- **BREAKING — queue-plugin** (#677) — No longer exported: `RabbitMqQueue`, `RabbitMqQueueOptions`,
  `SqsQueue`, `SqsSdkModule`, `SnsSdkModule`, `adaptSqsModule`, `loadSqsModule`, `adaptSnsModule`
  and `loadSnsModule`
  ([upgrade step](docs/upgrading.md#configure-queue-adapters-through-queueplugin-and-other-plugin-factories)).
- **BREAKING — messaging-plugin, realtime-backplane-plugin** (#677) — No longer exported:
  `loadPubSubModule`, `adaptServiceBusModule`, `loadServiceBusModule`, `ServiceBusSdkModule`,
  `adaptRedisModule` and `loadRedisModule`
  ([upgrade step](docs/upgrading.md#configure-queue-adapters-through-queueplugin-and-other-plugin-factories)).
- **BREAKING — runtime** (#677) — No longer exported: `NodeUpgradeCoordinator`, `createWsTransport`,
  `createBunWebSocketHandlers`, `asUpgradeEmitter`, `rejectRawUpgrade`, `toWsReadyState`,
  `normalizeFrame`, `buildNodeHost`, `buildBunHost`, `NodeModules`, `BunModules` and
  `UpgradeEmitter`
  ([upgrade step](docs/upgrading.md#configure-queue-adapters-through-queueplugin-and-other-plugin-factories)).
- **BREAKING — websocket-plugin, graphql-plugin** (#677) — No longer exported: `HeartbeatSweeper`,
  `WsRouteTable`, `resolveOptions`, `buildContext`, `frameByteLength`, `parseRequestedProtocols`,
  `ApqResolver`, `createDepthLimitRule` and `encodeSseEvent`
  ([upgrade step](docs/upgrading.md#configure-queue-adapters-through-queueplugin-and-other-plugin-factories)).
- **BREAKING — mail-plugin, storage-plugin** (#677) — No longer exported: `toSesInput`,
  `toSendGridBody`, `toNodemailerMessage`, `adaptSesModule`, `loadSesModule`, `validateSesClient`
  and `canSign`
  ([upgrade step](docs/upgrading.md#configure-queue-adapters-through-queueplugin-and-other-plugin-factories)).
- **BREAKING — database-plugin, di-plugin, common** (#677) — No longer exported:
  `createLazyDynamoLoader`, `createInjectedDynamoLoader`, `CircularDetector`, `ProviderRegistry` and
  `fullJitterDelay`
  ([upgrade step](docs/upgrading.md#configure-queue-adapters-through-queueplugin-and-other-plugin-factories)).
- **BREAKING — common, grpc-plugin, runtime** (#677) — The deprecated `setRpcHandler` adapter seam
  is removed, with `RpcFetchHandler`, `RpcInterceptorStore` and `GrpcUnavailableError`.
  ([upgrade step](docs/upgrading.md#remove-the-setrpchandler-interceptor)).
- **BREAKING — storage-plugin, messaging-plugin, database-plugin, common** (#677) — Deprecated
  `IAwsS3Client`, `MessagingNotSupportedError`, `DataSource`, `createDataSourceForEntity`,
  `TelemetryContextSource` and `TraceparentSource` are removed.
  ([upgrade step](docs/upgrading.md#replace-datasource-and-other-deprecated-names)).
- **BREAKING — exceptions, validation-plugin** (#677) — `rfc7807` and `rfc7807Formatter` are
  removed. Use `rfc9457`. ([upgrade step](docs/upgrading.md#use-rfc9457-for-errors)).

- **BREAKING — decorator-plugin** (#674) — A class listed in `DecoratorPlugin` uses the decorators
  of its base classes; an overriding method keeps those of the method it overrides
  ([upgrade step](docs/upgrading.md#check-decoratorplugin-classes-that-extend-a-decorated-class)).
- **BREAKING — decorator-plugin** (#674) — The start is refused for two listed classes with one
  token, a `scoped` class or `@Module` provider without `DiPlugin`, and a class whose `@Inject` is
  missing or names fewer tokens than the constructor requires
  ([upgrade step](docs/upgrading.md#correct-the-classes-listed-in-decoratorplugin)).
- **BREAKING — decorator-plugin** (#674) — A method that returns a web `Response`, bytes, a `Blob`
  or a `ReadableStream` answers 500 instead of sending it as JSON; use `ctx.response`
  ([upgrade step](docs/upgrading.md#answer-bytes-and-streams-through-ctxresponse)).
- **BREAKING — common, decorator-plugin** (#674) — `ctx.query` and `Query()` values are typed
  `string | undefined`, and `@Params` refuses a parameter that does not accept every value of its
  source ([upgrade step](docs/upgrading.md#handle-a-missing-ctxquery-value)).
- **BREAKING — kernel** (#674) — After a start that fails or is cancelled, the `onStopping` and
  `onShutdown` hooks registered so far run before the close hooks, so running work finishes first
  ([upgrade step](docs/upgrading.md#check-onstopping-onshutdown-and-onclose-hooks)).
- **BREAKING — kernel** (#674) — `onClose` hooks run newest first, like `onStopping` and
  `onShutdown` ([upgrade step](docs/upgrading.md#check-onstopping-onshutdown-and-onclose-hooks)).
- **BREAKING — kernel** (#674) — A request that no handler or middleware answers gets a logged 500
  instead of an empty 200, so a middleware must await or return `next()`
  ([upgrade step](docs/upgrading.md#answer-every-request-and-await-next)).
- **BREAKING — kernel, testing** (#674) — `ctx.response.status()` and `redirect()` throw a
  `RangeError` at the call for a status that is not a whole number from 200 to 599
  ([upgrade step](docs/upgrading.md#answer-every-request-and-await-next)).
- **BREAKING — common, kernel** (#674) — A route that declares a 2xx response and has an enforced
  schema answers 500 when `json()` is sent at a 2xx status it does not declare
  ([upgrade step](docs/upgrading.md#declare-every-2xx-status-sent-with-json)).
- **BREAKING — common, kernel** (#674) — Each stopping, shutdown and close hook may take up to
  `hookTimeoutMs`, 30 seconds by default. After that, `stop()` goes on and rejects at the end
  ([upgrade step](docs/upgrading.md#raise-hooktimeoutms-for-slow-shutdown-hooks)).
- **BREAKING — kernel, testing** (#674) — `json()`, `text()` and `html()` keep a `content-type` that
  the application set before
  ([upgrade step](docs/upgrading.md#set-the-content-type-you-want-before-json)).
- **BREAKING — kernel** (#674) — Route patterns with spaces or non-ASCII text match, so `/café` and
  `/caf%C3%A9` are one route and `urlFor()` returns the encoded path
  ([upgrade step](docs/upgrading.md#expect-encoded-paths-from-urlfor)).
- **BREAKING — kernel** (#674) — A path with a malformed percent-escape passes the request hooks and
  global middleware before its 400, so CORS and security headers are on the answer
  ([upgrade step](docs/upgrading.md#answer-every-request-and-await-next)).
- **BREAKING — common, exceptions, kernel, testing, validation-plugin** (#674) — Error answers no
  longer carry headers set for another body, such as `content-encoding`, `etag` or a `cache-control`
  without `no-store`; one with `private` is sent as plain `private`
  ([upgrade step](docs/upgrading.md#set-caching-headers-for-errors-in-respond)).
- **BREAKING — http-security-plugin** (#674) — Client address resolution (`ipSecurity`) runs at
  priority 35 and `cors` at 38, before tenant (40) and locale (45) resolution and request logging
  (100); they ran at 120 and 125
  ([upgrade step](docs/upgrading.md#check-middleware-that-runs-around-cors-and-ipsecurity)).
- **BREAKING — http-security-plugin** (#674) — A `cors.origin` or `csrf.trustedOrigins` entry that
  is not spelled as a browser sends it is refused at start
  ([upgrade step](docs/upgrading.md#write-corsorigin-and-csrftrustedorigins-as-a-browser-sends-them)).
- **BREAKING — multi-tenancy-plugin** (#674) — A tenant resolver that throws answers `503` and stops
  the chain, instead of counting as no tenant. Return `none()` for no tenant
  ([upgrade step](docs/upgrading.md#return-none-from-a-tenant-resolver-instead-of-throwing)).
- **BREAKING — multi-tenancy-plugin** (#674) — The path resolver decodes its segment, so an id with
  an encoded character changes
  ([upgrade step](docs/upgrading.md#expect-decoded-ids-from-the-path-tenant-resolver)).
- **BREAKING — multi-tenancy-plugin** (#674) — `header.name` and `jwt.headerName` must be HTTP
  header names, and a static `tenants` list whose ids cannot name schemas is refused at start
  ([upgrade step](docs/upgrading.md#correct-tenants-ids-and-header-names-that-cannot-work)).
- **BREAKING — http-security-plugin** (#674) — `csrf` refuses an unsafe request with
  `Sec-Fetch-Site: cross-site` that has neither `Origin` nor `Referer`
  ([upgrade step](docs/upgrading.md#send-origin-with-cross-site-requests-that-csrf-checks)).
- **BREAKING — idempotency-plugin** (#674) — A route behind `idempotent()` records the `504` that
  answers a thrown error, and a repeat gets that `504` instead of running the handler.
  `onUnknownOutcome: 'release'` frees the key
  ([upgrade step](docs/upgrading.md#choose-onunknownoutcome-for-idempotent-routes)).
- **BREAKING — idempotency-plugin** (#674) — `idempotent()` throws at once for a `redaction` it
  cannot use; requests failed before
  ([upgrade step](docs/upgrading.md#pass-idempotent-a-redaction-policy-with-fields)).
- **BREAKING — session-plugin** (#674) — `SessionPlugin` refuses cookie names, domains, paths and
  lifetimes and a `csrf.headerName` that cannot work
  ([upgrade step](docs/upgrading.md#correct-sessionplugin-cookie-settings-that-cannot-work)).
- **BREAKING — auth-plugin** (#674) — A `keySet.minRefreshIntervalMs` above `maxStaleMs` is refused
  at start ([upgrade step](docs/upgrading.md#keep-keysetminrefreshintervalms-within-maxstalems)).
- **BREAKING — sdk** (#674) — Each attempt of `createClient` may wait 30 seconds for the answer to
  start; set `timeoutMs` for another limit. Reading a body has no limit
  ([upgrade step](docs/upgrading.md#set-timeoutms-for-calls-that-take-longer-than-30-seconds)).
- **BREAKING — sdk** (#674) — `createClient` keeps the path of `baseUrl` when it has no final `/`,
  and sends a `Date` in `query` as ISO text
  ([upgrade step](docs/upgrading.md#keep-the-path-of-baseurl-out-of-request-paths)).
- **BREAKING — sdk** (#674) — A request with a key from `createApiKeyAuthInterceptor` follows
  redirects within one origin only, and none in a browser
  ([upgrade step](docs/upgrading.md#call-the-final-address-with-createapikeyauthinterceptor)).
- **BREAKING — sdk** (#674) — An error thrown in `responseInterceptors` ends the call; `GET` and
  other safe calls were retried
  ([upgrade step](docs/upgrading.md#retry-without-an-error-from-responseinterceptors)).
- **BREAKING — sdk** (#674) — `createSseClient` and `createRealtimeClient` stop when the server
  refuses the connection, instead of connecting again
  ([upgrade step](docs/upgrading.md#reopen-createsseclient-and-createrealtimeclient-after-a-refusal)).
- **BREAKING — sdk, cli** (#674) — Clients from `setu client` type an answer without a documented
  body as `unknown` and refuse empty and dot path arguments. The generator refuses documents it
  cannot serve ([upgrade step](docs/upgrading.md#regenerate-a-client-made-with-setu-client)).
- **BREAKING — openapi-plugin** (#674) — `OpenApiPlugin` documents a `*` in a path as `{wildcard}`,
  and paths that differ only in parameter names are one path. A declared error schema is under two
  media types with `errorSchema`
  ([upgrade step](docs/upgrading.md#compare-the-document-of-openapiplugin)).
- **BREAKING — exceptions** (#674) — `validationError()` is a `400` titled "Validation Error"; it
  was a `422`. `HttpError` refuses a status outside 400 to 599
  ([upgrade step](docs/upgrading.md#expect-400-from-validationerror)).
- **BREAKING — validation-plugin** (#674) — An answer lists the first 100 errors and counts the rest
  in `omittedErrors`; `maxErrors` changes the limit. Each error names its `location`
  ([upgrade step](docs/upgrading.md#set-maxerrors-to-list-more-than-100-errors)).
- **BREAKING — validation-plugin** (#674) — In `validateQuery`, a field declared as a union of text
  and a list gets every value when it is repeated; it got the last one. In `validateBody`, an
  optional schema, or one with a default, accepts a request without a body
  ([upgrade step](docs/upgrading.md#handle-lists-and-empty-requests-in-validatequery-and-validatebody)).
- **BREAKING — mail-plugin** (#675) — `MailPluginOptions` checks `options` against the chosen
  provider. SMTP without `host` or `transport`, and SendGrid without `apiKey`, are refused when the
  plugin is created ([upgrade step](docs/upgrading.md#give-mailplugin-the-options-of-its-provider)).
- **BREAKING — mail-plugin, common** (#675) — `from`, `to`, `cc`, `bcc` and `replyTo` take one
  address each, with an optional name; several people go in a list. Anything else is refused with a
  `TypeError` ([upgrade step](docs/upgrading.md#give-to-cc-and-bcc-one-address-per-list-entry)).
- **BREAKING — mail-plugin** (#675) — With `auth`, SMTP needs an encrypted connection unless the
  host is `localhost`, `127.0.0.1` or `::1`. `requireTls` decides otherwise, and port 465 is
  encrypted from the start
  ([upgrade step](docs/upgrading.md#encrypt-smtp-logins-or-turn-requiretls-off)).
- **BREAKING — mail-plugin** (#675) — SMTP waits 15 seconds for a connection, a greeting and each
  answer (`socketTimeoutMs`); the connection wait was two minutes and the answer wait ten
  ([upgrade step](docs/upgrading.md#raise-sockettimeoutms-for-a-slow-smtp-server)).
- **BREAKING — storage-plugin** (#675) — The local provider refuses a key with an empty part, such
  as `a//b` or `a/`, with a 400
  ([upgrade step](docs/upgrading.md#write-local-storage-keys-such-as-ab-without-the-empty-part)).
- **BREAKING — storage-plugin** (#675) — Every provider refuses `metadata` that cannot travel in a
  header, with a 400 that names the rule
  ([upgrade step](docs/upgrading.md#use-plain-ascii-in-storage-metadata)).
- **BREAKING — notification-plugin** (#675) — `send()` with a channel name that is not configured
  rejects before any channel is called
  ([upgrade step](docs/upgrading.md#name-only-configured-channels-in-send)).
- **BREAKING — storage-plugin** (#675) — A file field left empty is no upload: `getUploadedFile`
  returns `undefined` ([upgrade step](docs/upgrading.md#handle-undefined-from-getuploadedfile)).
- **BREAKING — storage-plugin** (#675) — A storage outage no longer turns `/ready` to 503; `/health`
  still shows it ([upgrade step](docs/upgrading.md#keep-ready-watching-storage-if-you-rely-on-it)).
- **BREAKING — static-plugin** (#675) — Every file is sent with
  `public, max-age=0, must-revalidate`. File names no longer decide; `cacheControl` opts into a long
  cache ([upgrade step](docs/upgrading.md#set-cachecontrol-for-hashed-files)).
- **BREAKING — static-plugin** (#675) — A folder asked for without its closing slash, such as
  `/docs`, redirects to `/docs/`
  ([upgrade step](docs/upgrading.md#ask-for-docs-not-docs-or-follow-the-redirect)).
- **BREAKING — auth-plugin** (#675) — `PasswordHasher` writes scrypt hashes; stored PBKDF2 hashes
  keep working. `iterations` now needs `algorithm: 'pbkdf2'`
  ([upgrade step](docs/upgrading.md#prepare-for-the-scrypt-hashes-of-passwordhasher)).
- **BREAKING — graphql-plugin** (#675) — `graphiql` and `introspection` are off by default when
  `NODE_ENV` is `production`
  ([upgrade step](docs/upgrading.md#set-graphiql-and-introspection-where-production-needs-them)).
- **BREAKING — graphql-plugin** (#675) — With `application/graphql-response+json`, a variable or
  argument the schema refuses answers `400`, not `200`
  ([upgrade step](docs/upgrading.md#expect-bad_user_input-with-status-400-for-refused-graphql-values)).
- **BREAKING — websocket-plugin** (#675) — An `onOpen` that throws or rejects closes the connection
  with `1011`
  ([upgrade step](docs/upgrading.md#catch-errors-inside-onopen-to-keep-a-connection-open)).
- **BREAKING — websocket-plugin** (#675) — `heartbeatPayload` has no default outside Workers: Node,
  Bun and Deno use protocol pings
  ([upgrade step](docs/upgrading.md#set-heartbeatpayload-for-clients-that-expect-the-text-ping)).
- **BREAKING — websocket-plugin** (#675) — A connection with more than 16 MiB of unsent data is
  closed with `1013`
  ([upgrade step](docs/upgrading.md#set-maxbufferedbytes-for-clients-that-fall-far-behind)).
- **BREAKING — common** (#675) — `SseChannel` requires `close()` and `members()`
  ([upgrade step](docs/upgrading.md#add-close-and-members-to-your-own-ssechannel)).
- **BREAKING — common** (#675) — `WebSocketRoom` requires `close()` and `members()`
  ([upgrade step](docs/upgrading.md#add-close-and-members-to-your-own-websocketroom)).
- **BREAKING — websocket-plugin** (#675) — A route path with a parameter, such as `/ws/:id`, is
  refused; it never matched
  ([upgrade step](docs/upgrading.md#move-path-parameters-such-as-wsid-to-the-query)).
- **BREAKING — websocket-plugin** (#675) — When an event handler throws a 4xx `HttpError`, the reply
  also carries its message and `details`
  ([upgrade step](docs/upgrading.md#check-the-text-of-a-4xx-httperror-in-event-handlers)).
- **BREAKING — agent-runs-plugin** (#676) — Only tools named in `transactionalTools` get
  `call.unitOfWork` and a database transaction; reading it in another tool fails that call. The
  idempotency plugin is needed only when a tool is named
  ([upgrade step](docs/upgrading.md#name-the-tools-that-need-a-transaction-transactionaltools)).
- **BREAKING — agent-runs-plugin** (#676) — A tool's own `needsApproval` makes the run wait for a
  decision. An entry in `approval.tools` still decides first
  ([upgrade step](docs/upgrading.md#expect-a-tools-own-needsapproval-to-stop-the-run)).
- **BREAKING — agent-runs-plugin** (#676) — A tool whose `inputSchema` cannot be described as JSON
  Schema, such as one with `z.date()`, is refused at start; its runs failed before
  ([upgrade step](docs/upgrading.md#describe-dates-as-text-in-a-tools-inputschema)).
- **BREAKING — agent-runs-plugin** (#676) — A tool, its `needsApproval` and a function in
  `approval.tools` get the value the `inputSchema` produces; they got the model's raw input. A call
  that needs a decision fails when its value is not plain data
  ([upgrade step](docs/upgrading.md#stop-converting-inputschema-tool-input-yourself)).
- **BREAKING — agent-runs-plugin** (#676) — `timeouts.toolMs` also bounds the check of a tool's
  input and each function that decides on an approval
  ([upgrade step](docs/upgrading.md#allow-approval-functions-and-input-checks-their-time-in-timeoutstoolms)).
- **BREAKING — agent-runs-plugin** (#676) — `start` and `startAs` refuse an empty list and anything
  that is no model message with a 400, before a run is stored
  ([upgrade step](docs/upgrading.md#send-model-messages-to-start-and-startas)).
- **BREAKING — agent-runs-plugin** (#676) — `decide` answers a decision that is not well formed with
  a 400; it got a 409
  ([upgrade step](docs/upgrading.md#expect-a-400-from-decide-for-a-malformed-decision)).
- **BREAKING — agent-runs-plugin, database-plugin, common** (#676) — The runs table needs the column
  `crashes`, which counts takeovers after a crash; two indexes serve the new lists
  ([upgrade step](docs/upgrading.md#add-the-crashes-column-to-the-agent-runs-table)).
- **BREAKING — common** (#676) — `IAgentRunService` and `IAgentRunStore` have new required members,
  and `AgentRunView.pendingApprovals` items have no `tenantId`, `seq`, `decidedBy`, `decidedAt` or
  `reason` ([upgrade step](docs/upgrading.md#complete-a-custom-iagentrunservice-or-iagentrunstore)).
- **BREAKING — mcp-plugin** (#676) — An expired or invalid Bearer token gets `401`; it was treated
  as no token. A request without a token still sees the public tools
  ([upgrade step](docs/upgrading.md#renew-the-token-when-mcp-answers-401)).
- **BREAKING — mcp-plugin** (#676) — A tool has an `outputSchema` only when its route declares
  exactly one success status
  ([upgrade step](docs/upgrading.md#declare-one-success-status-for-a-tools-outputschema)).
- **BREAKING — vector-store-plugin** (#676) — An id, scope, filter value or filterable value with
  the character U+0000 is refused in every store, and it is removed from `content`
  ([upgrade step](docs/upgrading.md#remove-u0000-from-vector-ids-scopes-and-filterable-values)).
- **BREAKING — config-plugin** (#676) — `${NAME}` references are filled only in values that come
  from files, where `\$` now gives a plain `$`; a value from the real environment arrives as it was
  set. Set `expandVariables: 'all'` to fill both
  ([upgrade step](docs/upgrading.md#fill-name-references-in-environment-values-only-with-all)).
- **BREAKING — config-plugin** (#676) — `JSON.stringify(config)` gives `{}`, `default: null` is
  returned as `null`, and names such as `toString` read as missing
  ([upgrade step](docs/upgrading.md#read-settings-with-get-not-by-printing-the-configuration)).
- **BREAKING — feature-flags-plugin** (#676) — A flag load from a store ends after 5 seconds, the
  first one at start included; `requestTimeoutMs` changes that
  ([upgrade step](docs/upgrading.md#raise-requesttimeoutms-when-flags-take-over-five-seconds-to-load)).
- **BREAKING — feature-flags-plugin** (#676) — A `percentage` rollout places users by a MurmurHash3
  hash over 10,000 steps, so shares down to 0.01% work and two flags place users independently; the
  users a share holds change once on upgrade
  ([upgrade step](docs/upgrading.md#expect-a-percentage-rollouts-membership-to-change-once)).
- **BREAKING — feature-flags-plugin** (#676) — A flag with `enabled: false` is off for everyone,
  listed `users` included; test with a few using `percentage: 0`
  ([upgrade step](docs/upgrading.md#test-with-a-few-users-using-percentage-0)).
- **BREAKING — feature-flags-plugin** (#676) — A flag with an unknown field or an empty list is
  refused in code; loaded from a store it is off, the other flags still load, and the problem is
  logged once instead of at every poll
  ([upgrade step](docs/upgrading.md#remove-unknown-fields-and-empty-lists-from-a-featureflagsplugin-flag)).
- **BREAKING — feature-flags-plugin** (#676) — The flags provider `config` is now `static`, with
  class `StaticProvider` and options type `StaticProviderOptions`; the old names are refused
  ([upgrade step](docs/upgrading.md#rename-the-config-flag-provider-to-static)).
- **BREAKING — feature-flags-plugin** (#676) — `FeatureFlagsPlugin` refuses an unknown option, in
  the plugin options and in a provider's, by name
  ([upgrade step](docs/upgrading.md#remove-unknown-featureflagsplugin-options)).
- **BREAKING — feature-flags-plugin** (#676) — Once connected to LaunchDarkly, `isEnabledAsync` and
  the route guard answer `false` for an unknown flag, whatever `fallbackValue` says
  ([upgrade step](docs/upgrading.md#expect-false-from-isenabledasync-for-an-unknown-launchdarkly-flag)).
- **BREAKING — secrets-plugin** (#676) — The provider `aws-kms` is now `aws-secrets-manager`, with
  class `AwsSecretsManagerProvider` and options type `AwsSecretsManagerProviderOptions`, and
  `cacheTtl` is now `cacheTtlSeconds`; the old names are refused with the new one
  ([upgrade step](docs/upgrading.md#rename-aws-kms-to-aws-secrets-manager-and-cachettl-to-cachettlseconds)).
- **BREAKING — secrets-plugin** (#676) — Each provider takes only its own options beside
  `cacheTtlSeconds` and `staleOnOutage`; another provider's options and any unknown key are refused
  by name, and the type `SecretsProviderOptions` is removed for one options type per provider
  ([upgrade step](docs/upgrading.md#replace-secretsprovideroptions-with-the-per-provider-options-types)).
- **BREAKING — secrets-plugin** (#676) — The `secrets` health check no longer takes the application
  out of `/ready`; it stays in `/health`, where the last cached values keep serving during an outage
  ([upgrade step](docs/upgrading.md#include-secrets-in-readiness-when-an-outage-must-withdraw-a-replica)).
- **BREAKING — secrets-plugin** (#676) — In a Vault secret name `#` names one field of the item:
  `db/main#password` reads the field `password`, a name without `#` the field `value`; a path that
  itself has a `#` needs the field added
  ([upgrade step](docs/upgrading.md#name-one-vault-field-with-)).
- **BREAKING — secrets-plugin** (#676) — A Vault write reads the item first and keeps its other
  fields, so the token needs read as well as create/update rights
  ([upgrade step](docs/upgrading.md#give-the-secrets-plugin-vault-token-read-as-well-as-write-rights)).
- **BREAKING — secrets-plugin** (#676) — The Vault client follows one redirect, and only to the
  configured `address`; a cluster that answers with a redirect to another address is refused
  ([upgrade step](docs/upgrading.md#point-address-at-the-active-node-or-a-load-balancer)).
- **BREAKING — secrets-plugin** (#676) — A Vault write is refused when a field it must keep holds a
  number that cannot be written back exactly
  ([upgrade step](docs/upgrading.md#store-large-secrets-plugin-vault-numbers-as-text)).
- **BREAKING — auth-plugin** (#676) — A `JWT_SECRET` that holds commas resolves as a rotation list,
  and spaces around a key are ignored; `jwt.secret` in code is never split
  ([upgrade step](docs/upgrading.md#split-jwt_secret-on-commas-into-a-rotation-list)).

- **BREAKING — cache-plugin, decorator-plugin** (#673) — `getOrSet`, `@Cacheable` and
  `cacheMiddleware` run the loader or handler during a cache outage, sending that load to the
  source. Set `whenUnavailable: 'refuse'` to keep the 503
  ([upgrade step](docs/upgrading.md#choose-whenunavailable-for-cache-reads)).
- **BREAKING — queue-plugin, scheduler-plugin** (#673) — A cron step larger than its field, such as
  `*/90` in minutes, is refused; it ran every hour
  ([upgrade step](docs/upgrading.md#replace-a-cron-step-larger-than-its-field-such-as-90)).
- **BREAKING — scheduler-plugin** (#673) — A job whose options contain `timezone`, the name of
  `timeZone` before 0.14.0, is refused; the key was ignored
  ([upgrade step](docs/upgrading.md#rename-timezone-to-timezone-in-job-options)).
- **BREAKING — common, kernel** (#673) — `ctx.params` is typed from the route's path, so an inline
  handler that reads a parameter the path does not have no longer compiles
  ([upgrade step](docs/upgrading.md#read-only-the-ctxparams-a-route-declares)).
- **BREAKING — common** (#673) — A fake or custom `IRouterApi` or `IRouteUrls` needs the full
  `urlFor` signature ([upgrade step](docs/upgrading.md#declare-all-of-urlfor-in-a-fake-router)).
- **BREAKING — cli** (#673) — `types` is a built-in command, so a plugin command of that name no
  longer runs ([upgrade step](docs/upgrading.md#rename-a-plugin-command-called-types)).
- **BREAKING — kernel, cli, localization-plugin, mail-plugin, view-plugin** (#673) — Update your
  direct `hono` dependency to `^5.0.6` to install one copy. Use `/files/*` in place of
  `/files/*/:name?`, which registration now refuses
  ([upgrade step](docs/upgrading.md#update-hono-to-5)).
- **BREAKING — cli** (#673) — When Deno runs `setu generate custom` or loads a `--config` module,
  relative imports need their file extension, as Deno requires
  ([upgrade step](docs/upgrading.md#write-full-import-paths-for-setu-generate-custom-on-deno)).
- **BREAKING — messaging-plugin, cli** (#672) — The NATS broker uses `@nats-io/transport-node` and
  `@nats-io/jetstream` (3.5 or a later 3.x) instead of `nats` 2.x, and refuses a 2.x connection you
  pass in ([upgrade step](docs/upgrading.md#replace-the-nats-package-with-the-nats-3x-packages)).
- **BREAKING — logger-plugin** (#671) — With `transport: 'pino'`, lines go through `console.log`, so
  an application whose output nobody reads any more exits when it stops. On Node, a slow reader can
  now miss the last lines at exit; an injected `pinoFactory` keeps its own output
  ([upgrade step](docs/upgrading.md#keep-the-last-log-lines-on-node-with-flushoutput)).
- **BREAKING — database-plugin** (#661) — A condition with too many values is refused with
  `InvalidQueryError` (400): above 65,000 through Drizzle on PostgreSQL, CockroachDB and MySQL,
  where a path inside a document counts as one more value, and above 10,000 through Prisma
  ([upgrade step](docs/upgrading.md#keep-a-prisma-where-and-the-lists-of-a-write-within-10000-values)).
- **BREAKING — cli** (#660) — `setu check` reports a route file under `app/routes/` that
  `app/routes.ts` does not read, as `setu.W010`, so `setu check --strict` fails on one
  ([upgrade step](docs/upgrading.md#add-the-route-files-setuw010-names)).
- **BREAKING — rest-starter, microservice-starter, full-stack-starter** (#659) — The OpenAPI
  document of a token-only application changes: guarded routes name `bearerAuth` when the app and
  its named documents leave the security options unset. The routes answer as before
  ([upgrade step](docs/upgrading.md#check-the-bearerauth-sign-in-in-your-starters-openapi-document)).
- **BREAKING — common, kernel, runtime, sdk and most plugins** (#669) — An option of the wrong type,
  such as `process.env` text, or out of range is refused with an error that names it
  ([upgrade step](docs/upgrading.md#pass-options-of-the-documented-type-not-processenv-text-or-null)).
- **BREAKING — kernel** (#669) — A route keeps the `middleware` and `middlewareGroups` lists it was
  registered with
  ([upgrade step](docs/upgrading.md#give-a-route-its-complete-middleware-list-when-you-register-it)).
- **BREAKING — health-plugin** (#669) — `endpoints` keeps the default path of every member you leave
  out ([upgrade step](docs/upgrading.md#set-the-health-endpoints-you-do-not-want-to-undefined)).
- **BREAKING — database-plugin** (#671) — A connection lost during a call answers `504`
  (`DatabaseTimeoutError`) instead of `503`
  ([upgrade step](docs/upgrading.md#handle-databasetimeouterror-for-a-lost-connection)).
- **BREAKING — database-plugin** (#671, #673) — On PostgreSQL and Bigtable, a connection error after
  which a write may have been stored answers `504` `database-unconfirmed` instead of `503` or `500`.
  Reads answer the same
  ([upgrade step](docs/upgrading.md#handle-database-unconfirmed-like-a-timeout)).
- **BREAKING — database, cloudflare** (#671) — A `tenantColumn` or `blindIndex.column` that the
  table lacks is refused with a `500` on Drizzle, Prisma and D1
  ([upgrade step](docs/upgrading.md#correct-tenantcolumn-and-blindindexcolumn-names)).
- **BREAKING — cloudflare-plugin** (#671) — A D1 write that names `rowid`, `oid` or `_rowid_` is
  refused with a `400`
  ([upgrade step](docs/upgrading.md#name-the-key-column-of-a-d1-table-not-rowid)).
- **BREAKING — auth-plugin** (#667) — With `errorHandler`, a connection failure in your own
  refresh-token, passkey, quota or rate-limit store, `IAccessTokenRevocationStore.revoke`,
  `AccountDirectory`, or a callback the upgrade step lists answers `503` when it is known that
  nothing was sent and `504` when the call may have been applied, instead of `500`
  ([upgrade step](docs/upgrading.md#read-an-auth-or-session-store-error-from-cause)).
- **BREAKING — auth, session** (#667) — With `errorHandler`, a connection failure in your own
  `ISessionStore` or `ITotpStore` answers `503` when it is known that nothing was sent and `504`
  when the call may have been applied, instead of `500`. This covers every request with a stored
  session ([upgrade step](docs/upgrading.md#read-an-auth-or-session-store-error-from-cause)).
- **BREAKING — queue, scheduler, realtime-backplane, cache, messaging** (#663) — A Redis client you
  pass in stays open when the application stops; the plugins close only the clients they create
  ([upgrade step](docs/upgrading.md#close-the-redis-clients-you-pass-as-client)).
- **BREAKING — queue-plugin** (#663) — The memory queue stores payloads as JSON and gives each
  attempt its own copy, as Redis does
  ([upgrade step](docs/upgrading.md#expect-json-copies-from-the-memory-queue)).
- **BREAKING — messaging-plugin** (#663) — `publishIntegrationEvent` and `outbox.write` refuse
  `null` or other non-string causal fields, and payloads whose `toJSON` returns nothing; every
  consumer refused them already
  ([upgrade step](docs/upgrading.md#leave-out-metadata-you-do-not-have-in-publishintegrationevent)).
- **BREAKING — messaging, audit, common** (#663) — An outbox write and a scoped audit write refuse
  the database service; pass the unit of work of your transaction
  ([upgrade step](docs/upgrading.md#pass-the-unit-of-work-to-outboxwrite-and-auditlog)).
- **BREAKING — messaging-plugin** (#663) — One `queue` serves one topic (`QueueTopicConflictError`),
  one `subscribe` per topic may leave out both `queue` and `fanOut` (`SharedDefaultQueueError`), and
  a blank `queue` is refused, on every broker
  ([upgrade step](docs/upgrading.md#give-every-subscription-its-own-queue)).
- **BREAKING — messaging-plugin** (#663) — A new consumer group starts at the messages published
  after it, on Redis Streams and NATS (except a work-queue stream) as on Kafka
  ([upgrade step](docs/upgrading.md#subscribe-with-messaging-plugin-before-you-publish-to-a-new-group)).
- **BREAKING — messaging-plugin** (#663) — Kafka and NATS try a failing message five times and then
  keep a copy in a dead-letter topic or subject; `consumerRetry` changes this
  ([upgrade step](docs/upgrading.md#create-the-kafka-and-nats-dead-letter-topics-of-consumerretry)).
- **BREAKING — messaging-plugin** (#663) — NATS and Pub/Sub run up to 32 handlers of one
  subscription at once; `concurrency` changes it
  ([upgrade step](docs/upgrading.md#set-concurrency-to-1-for-handlers-that-need-order)).
- **BREAKING — messaging-plugin** (#663) — Redis Streams removes messages an hour after every group
  has handled them; `trimHandled: false` keeps them, `maxStreamLength` caps a stream
  ([upgrade step](docs/upgrading.md#set-trimhandled-false-to-keep-handled-redis-stream-messages)).
- **BREAKING — queue, scheduler** (#663) — `IRedisQueueClient` and `IRedisLockClient` accept an
  ioredis client without a cast. The lock now passes `PX`, the time and then `NX` to `set`, which a
  hand-written client must accept
  ([upgrade step](docs/upgrading.md#update-a-hand-written-iredislockclient)).
- **BREAKING — messaging, queue** (#663) — RabbitMQ needs `amqplib` 2.4.5 or a later 2.x, which
  takes in that library's published security fixes. A connection of 0.10 has to be passed in as
  `client` ([upgrade step](docs/upgrading.md#raise-amqplib-to-245-or-a-later-2x)).
- **BREAKING — messaging, scheduler** (#663) — A stop waits up to 5 seconds each for running message
  handlers and scheduled jobs. Manifests generated earlier may end the process before that
  ([upgrade step](docs/upgrading.md#give-the-process-more-time-to-stop-draintimeoutms)).
- **BREAKING — cache-plugin** (#663) — The Redis store puts `cache:<name>:` before its keys by
  default, and `clear()` rejects with an empty `prefix`
  ([upgrade step](docs/upgrading.md#expect-new-cache-keys-in-redis)).
- **BREAKING — cache-plugin, cloudflare-plugin** (#663) — `cacheMiddleware` and `cacheApiMiddleware`
  follow one set of rules for what is stored and who is answered from it, and both store under new
  keys
  ([upgrade step](docs/upgrading.md#check-the-routes-behind-cachemiddleware-and-cacheapimiddleware)).
- **BREAKING — cache-plugin** (#663) — `CachedResponsePayload` keeps its headers as a list of
  `StoredHeader` and requires `vary`, `cacheControl`, `storedAt`, `expiresAt` and `age`; read stored
  responses through `cacheMiddleware`
  ([upgrade step](docs/upgrading.md#check-the-routes-behind-cachemiddleware-and-cacheapimiddleware)).
- **BREAKING — cache-plugin** (#663) — `getOrSet` passes a failed load on to every caller that
  waited for it, unless the caller whose load failed was cancelled, `get` no longer returns an entry
  past its TTL, and what a database transaction stores is written after the commit
  ([upgrade step](docs/upgrading.md#check-code-that-relies-on-getorset-and-transactions)).
- **BREAKING — scheduler-plugin** (#669) — `distributedLock` with `storage: 'redis'` requires
  `keyPrefix`, and the lock keys moved under it, so during a rolling update a firing can run twice;
  a Redis user limited to `scheduler:*` is refused
  ([upgrade step](docs/upgrading.md#add-keyprefix-to-the-schedulers-distributed-lock)).
- **BREAKING — scheduler-plugin** (#669) — With the shared lock, `delay()` and `resume()` reject
  with `SchedulerLockUnavailableError` when the lock does not answer, and a declared `delay` job
  then stops the start; `getNextRun` rejects while a `delay` job runs
  ([upgrade step](docs/upgrading.md#handle-the-delay-resume-and-getnextrun-rejections)).
- **BREAKING — scheduler-plugin** (#669) — `data` is copied for each attempt: a handler cannot keep
  state in `job.data`, class instances lose their methods, and data with a function is refused at
  registration ([upgrade step](docs/upgrading.md#pass-plain-data-to-scheduled-jobs)).
- **BREAKING — queue-plugin** (#669) — `addRecurring` on RabbitMQ and SQS rejects with
  `RecurringNotSupportedError`; schedule with the scheduler plugin and `queue.add()`
  ([upgrade step](docs/upgrading.md#give-each-recurring-schedule-its-own-id)).
- **BREAKING — queue-plugin** (#669) — `addRecurring` stores one schedule per `id`, which defaults
  to the job name. In one process a second call without `id` and with other cron or data is refused;
  across processes the later call replaces the first
  ([upgrade step](docs/upgrading.md#give-each-recurring-schedule-its-own-id)).
- **BREAKING — queue-plugin** (#669) — Redis recurring schedules live under new keys, so schedules
  stored by earlier versions are not read and an occurrence can run twice during a rolling update
  ([upgrade step](docs/upgrading.md#register-addrecurring-schedules-again-and-delete-the-old-redis-keys)).
- **BREAKING — queue-plugin, cloudflare-plugin** (#669) — One job name holds one processor: a second
  `process()` throws `DuplicateProcessorError`, and two declared processors stop the start
  ([upgrade step](docs/upgrading.md#register-one-processor-per-job-name-duplicateprocessorerror)).
- **BREAKING — queue-plugin** (#669) — A queue registered with a `name`, without `keyPrefix` (Redis)
  or `prefix` (RabbitMQ), uses its own keys or queue names (`queue@<name>:`, `he.queue@<name>:`), so
  waiting jobs stay behind
  ([upgrade step](docs/upgrading.md#set-keyprefix-or-prefix-on-a-named-queue)).
- **BREAKING — queue-plugin** (#669) — `maxAttempts` and `defaultMaxAttempts` above 1000000 are
  refused with a `RangeError` ([upgrade step](docs/upgrading.md#keep-maxattempts-within-1000000)).
- **BREAKING — queue-plugin** (#669) — A `QueueShutdownError` a processor throws itself is a normal
  failure and spends an attempt; so does a lost RabbitMQ delivery, which with `maxAttempts: 1`
  dead-letters the job with `onFailed`
  ([upgrade step](docs/upgrading.md#expect-attempts-to-be-spent-queueshutdownerror-and-lost-rabbitmq-deliveries)).
- **BREAKING — queue-plugin** (#669) — RabbitMQ delays wait in shared `<prefix>.delay.*` exchanges,
  which workers must be allowed to create; delays move in 100 ms steps, over about 310 days is a
  `RangeError`, and a job name keeps at most 199 bytes
  ([upgrade step](docs/upgrading.md#prepare-rabbitmq-for-the-shared-queueplugin-delay-queues)).
- **BREAKING — queue-plugin, scheduler-plugin** (#669) — The queue's and lock's Redis keys have
  other names (`dead:jobs` is `dead-jobs`, `recurring:*` is `schedules*`); read jobs with `getJob`
  and schedules with `listRecurring`, and expect one less `attempts` between attempts
  ([upgrade step](docs/upgrading.md#read-queue-state-through-getjob)).
- **BREAKING — queue-plugin, common, scheduler-plugin** (#669) — `IQueue` requires `removeRecurring`
  and `listRecurring`, `ScheduledJob` requires `signal`, and an injected RabbitMQ connection must
  provide the new channel methods
  ([upgrade step](docs/upgrading.md#add-removerecurring-listrecurring-and-signal-to-your-own-implementations)).
- **BREAKING — database-plugin** (#661) — `where` refuses `undefined`, `NaN`, infinite numbers,
  invalid dates, arrays, plain objects, Maps, Sets, promises and instances with a field that begins
  with `$`, with `InvalidQueryError` (400); Prisma also refuses an instance it cannot send as one
  value. `filter` accepts known operators and 50 nested levels, `orderBy` only `'asc'` or `'desc'`
  ([upgrade step](docs/upgrading.md#where-values-are-plain-values)).
- **BREAKING — cloudflare-plugin** (#661) — The D1 data source refuses with a 400 an unknown
  `filter` operator or node type and an `orderBy` direction other than `'asc'` or `'desc'`
  ([upgrade step](docs/upgrading.md#d1s-data-source-checks-filter-and-orderby)).
- **BREAKING — database-plugin, cloudflare-plugin** (#661) — `limit` is a whole number: `0` returns
  no rows, `findPage` needs `1` or more, and `-1` keeps meaning no limit. Anything else is refused
  with a 400 ([upgrade step](docs/upgrading.md#limit-is-a-whole-number)).
- **BREAKING — database-plugin** (#661) — Drizzle on MySQL compares a value in the type of its
  column: a number, bigint or boolean is sent as text to a text column, and a number column refuses
  a `Date` and text that is not a number (a whole number for an integer column) with
  `InvalidFieldValueError` (400)
  ([upgrade step](docs/upgrading.md#handle-invalidfieldvalueerror-from-mysql-comparisons)).
- **BREAKING — database-plugin** (#661) — A Prisma `Int` field refuses a number that is not whole
  with `InvalidFieldValueError` (400) in `where`, a `filter`, a key and a write condition
  ([upgrade step](docs/upgrading.md#pass-whole-numbers-to-prisma-int-fields)).
- **BREAKING — database-plugin** (#661) — The lists in the data of one Prisma write hold at most
  10,000 members together, and a `Date` for Prisma has a year from 0000 to 9999; what is inside a
  JSON value is not counted
  ([upgrade step](docs/upgrading.md#keep-a-prisma-where-and-the-lists-of-a-write-within-10000-values)).
- **BREAKING — database-plugin** (#661) — On Prisma, `create`, `update` and `updateWhere` of a
  repository and a tenant store take the model's own columns; a relation, or an object as a value
  when the client's models show no `fields`, is refused with `UnknownPayloadFieldError` (400)
  ([upgrade step](docs/upgrading.md#write-related-prisma-records-through-their-own-repositories)).
- **BREAKING — database-plugin** (#661) — A time that a Prisma `DateTime` column would not give back
  is refused with `InvalidFieldValueError` (400)
  ([upgrade step](docs/upgrading.md#write-times-that-a-prisma-datetime-column-can-give-back)).
- **BREAKING — common, database-plugin, cloudflare-plugin** (#661) — On D1, a key, tenant, stamped
  or encrypted column takes its configured spelling, and a write names a column once. A custom
  adapter opts in with `IDatabaseAdapter.fieldKey`
  ([upgrade step](docs/upgrading.md#spell-field-names-on-d1-as-they-are-configured-and-implement-fieldkey-in-a-custom-adapter)).
- **BREAKING — database-plugin, cloudflare-plugin, multi-tenancy-plugin** (#661) — `create`,
  `update` and `updateWhere` of a tenant store take an object of fields. Text, a list, bytes, `null`
  and `undefined` are refused with a 400
  ([upgrade step](docs/upgrading.md#pass-create-and-update-an-object-of-fields)).
- **BREAKING — database-plugin** (#661) — One write names at most 10,000 fields, and Cloud Bigtable
  refuses a column named like a member of every object, such as `toString`, with a 400
  ([upgrade step](docs/upgrading.md#name-at-most-10000-fields-in-one-create-or-update)).
- **BREAKING — database-plugin** (#661) — A Prisma `Decimal` field takes at most 1,000 digits on
  either side of the point; more is refused with `InvalidFieldValueError` (400) in a condition, a
  key and the data of a write
  ([upgrade step](docs/upgrading.md#keep-prisma-decimal-values-within-1000-digits)).
- **BREAKING — database-plugin** (#661) — On Prisma, `select` takes the columns of the model;
  another name, such as a relation, is refused with `UnknownPayloadFieldError` (400), unless the
  client's models show no `fields`
  ([upgrade step](docs/upgrading.md#name-only-columns-in-a-prisma-select)).
- **BREAKING — database-plugin** (#661) — A record key that is not text, a number or a record is
  refused with `InvalidQueryError` (400), and a key type DynamoDB, Cosmos DB or Bigtable refuses
  with `InvalidFieldValueError` (400)
  ([upgrade step](docs/upgrading.md#handle-invalidfieldvalueerror-for-a-key-of-the-wrong-type)).
- **BREAKING — database-plugin** (#661) — A failed statement on PostgreSQL and CockroachDB, and a
  deadlock or a full lock table (`1206`) on MySQL, end the transaction also when the work catches
  the error: `transaction()` rejects with `TransactionRollbackOnlyError`,
  `reason: 'failed-statement'`
  ([upgrade step](docs/upgrading.md#handle-transactionrollbackonlyerror-at-the-commit)).
- **BREAKING — database-plugin** (#661) — `FindOptions<Entity>`, `PageOptions<Entity>` and
  `CountOptions<Entity>` check field names against the entity type, and `IRepository`, `IUnitOfWork`
  and `IDatabaseService` take a third type argument, `Create`
  ([upgrade step](docs/upgrading.md#query-options-of-irepository-are-checked-against-the-entity-type),
  [implementations](docs/upgrading.md#classes-that-implement-irepository-iunitofwork-or-idatabaseservice)).
- **BREAKING — common** (#661) — `CursorValue` also covers `null`, an exact time and a missing
  field; `keysetPredicate` refuses those with `InvalidCursorError`
  ([upgrade step](docs/upgrading.md#read-the-new-members-of-cursorvalue)).
- **BREAKING — common** (#667) — `CursorValue` also covers `boolean`, for sort fields only;
  `keysetPredicate` refuses it with `InvalidCursorError`
  ([upgrade step](docs/upgrading.md#read-the-new-members-of-cursorvalue)).
- **BREAKING — cloudflare-plugin, database-plugin** (#667) — A field name that is no column answers
  `UnknownPayloadFieldError` (400) in D1 reads and write conditions and in the memory adapter's
  `findPage`
  ([upgrade step](docs/upgrading.md#name-only-columns-of-the-table-on-d1-and-in-the-memory-adapters-findpage)).
- **BREAKING — database-plugin** (#667) — A Prisma write refuses data nested more than 1,000 levels,
  a `$type` key in an answer of `toJSON()` or with empty text, and an object tagged as a decimal
  that holds none, with `InvalidFieldValueError` (400)
  ([upgrade step](docs/upgrading.md#keep-json-for-prisma-within-1000-levels-and-type-out-of-tojson-answers)).
- **BREAKING — react-router-plugin** (#660) — The default `loadRequestHandler` refuses a
  `serverBuild` object or a `serverBuildPath` whose build lacks `routes`, `entry.module` or `assets`
  at start, naming the server file to use, instead of failing every request
  ([upgrade step](docs/upgrading.md#serverbuild-and-serverbuildpath-are-checked-at-start)).
- **BREAKING — cli** (#666) — Plugin commands, `setu commands` and `setu client` load no dotenv file
  when the CLI cannot tell which one `setu.config.ts` loads, and say so on stderr. Examples: the
  options come from another file, or no `envFilePath` is written and the file imports a package such
  as `zod`
  ([upgrade step](docs/upgrading.md#when-plugin-commands-and-setu-commands-load-no-dotenv-file)).
- **BREAKING — runtime** (#666) — On Deno 2.9 or newer (older with `--allow-run`), an application
  that stops on `SIGHUP` ends with that signal, so its exit status is 129 whatever code it passes to
  `runtime.exit()`, and `deno run --watch` no longer keeps running after its terminal closes
  ([upgrade step](docs/upgrading.md#a-deno-application-ends-with-sighup-after-its-terminal-closes)).
- **BREAKING — react-router-plugin** (#664) — The plugin refuses to start on a build made with React
  Router's `prerender` option in `react-router.config.ts`, given to the default loader or, in
  production, returned as `pageRoutes`
  ([upgrade step](docs/upgrading.md#remove-prerender-from-react-routerconfigts)).
- **BREAKING — session-plugin** (#669) — A commit whose session row is gone is refused also with
  `storeCommit: 'snapshot'`, and for `regenerate()`. A `regenerate()` still commits when another one
  has already moved the session to a new id and no sign-out there is seen
  ([upgrade step](docs/upgrading.md#keep-regenerate-sessions-in-a-store-that-does-not-evict-them)).
- **BREAKING — session-plugin** (#669) — Deleting the last key of a stored session no longer ends
  it; `destroy()` does, and a `clear()`, `regenerate()` or `setPersistence()` that leaves no
  application key ([upgrade step](docs/upgrading.md#sign-out-with-destroy-or-clear)).

- **BREAKING — messaging-plugin** (#669) — On Redis Streams, a group with `dead` as a whole part
  before another part, such as `a.dead.b`, keeps its failed messages in a stream of its own,
  `<topic>.dead.a._64ead.b`
  ([upgrade step](docs/upgrading.md#read-the-renamed-redis-dead-letter-streams-_64ead)).
- **BREAKING — messaging-plugin** (#669) — NATS refuses a topic that begins with a wildcard on a
  stream with work-queue retention
  ([upgrade step](docs/upgrading.md#begin-nats-topics-on-a-work-queue-stream-with-a-fixed-part)).
- **BREAKING — messaging-plugin** (#669) — A `queue`, or the `defaultQueue` of an external broker,
  that is not well-formed Unicode text is refused
  ([upgrade step](docs/upgrading.md#use-well-formed-text-for-queue-and-defaultqueue)).
- **BREAKING — messaging-plugin** (#669) — Once the broker begins to stop, `subscribe`,
  `subscribeBatch` and `respond` reject on every broker of `MessagingPlugin`
  ([upgrade step](docs/upgrading.md#call-subscribe-while-the-application-starts)).
- **BREAKING — messaging-plugin** (#671) — On `redis-streams`, `request()` needs `EXPIRE` and `DEL`:
  it fails with `ReplyInboxUnavailableError` when Redis refuses `EXPIRE`
  ([upgrade step](docs/upgrading.md#allow-expire-and-del-for-a-limited-redis-user)).
- **BREAKING — database-plugin** (#661) — On Prisma, a warning at start asks for
  `queryPlanCacheMaxSize: 100` or less on the client, and values are sent in the type of their field
  ([upgrade step](docs/upgrading.md#create-the-prisma-client-with-queryplancachemaxsize-100)).
- **BREAKING — database-plugin, common** (#661) — `where`, `orderBy`, `select` and a write condition
  name up to 1,000 fields each; a `filter` holds up to 1,000 comparisons and groups and 10,000 path
  names. More is refused with a 400. On Prisma some `in` values count as one more each
  ([upgrade step](docs/upgrading.md#keep-a-filter-within-1000-conditions)).
- **BREAKING — database-plugin** (#661) — A statement the database cancelled (PostgreSQL `57014`,
  MySQL `3024`) answers 504 `database-timeout` with reason `bound` instead of a masked 500
  ([upgrade step](docs/upgrading.md#handle-a-400-or-a-504-database-timeout-where-a-500-was-served)).
- **BREAKING — database-plugin, cloudflare-plugin** (#661) — `findPage` walks through null sort
  values and times finer than a millisecond on every adapter that sorts by a field. On Prisma, when
  the sort time is finer than that and other rows share its millisecond, a cursor whose row moved or
  stopped matching is refused with `InvalidCursorError`
  ([upgrade step](docs/upgrading.md#restart-an-old-prisma-cursor-on-invalidcursorerror)).
- **BREAKING — database-plugin** (M152a, #654) — `prisma` and `@prisma/client` are optional peers at
  `^7`, so npm refuses an install beside Prisma 8, which the plugin does not support
  ([upgrade step](docs/upgrading.md#stay-on-prisma-7)).
- **BREAKING — secrets-plugin** (M152a, #654) — `SecretsPlugin({ fieldKeys })` reads the keys at
  start, so a missing or short key stops the start with an error naming it, not the first encrypted
  request ([upgrade step](docs/upgrading.md#have-the-fieldkeys-secrets-ready-at-start)).
- **BREAKING — database-plugin, cloudflare-plugin, common** (M152a, #654) — `update()` of a missing
  record throws `EntityNotFoundError` (404), not a plain error (500), on every adapter; the class is
  now exported by `@setu-ts/common`, not `@setu-ts/database-plugin`
  ([upgrade step](docs/upgrading.md#import-entitynotfounderror-from-setu-tscommon)).
- **BREAKING — database-plugin, common** (M152a, #654) — An applied MongoDB write whose write
  concern was not met, or one that the server interrupted (`11601`, as `killOp` does), answers 504
  `database-unconfirmed`, not a 503 saying it was not applied or a 500
  ([upgrade step](docs/upgrading.md#handle-database-unconfirmed-like-a-timeout)).
- **BREAKING — cloudflare-plugin, database-plugin, common** (M152a, #654) — `updateWhere` and
  `deleteWhere` work in D1 and memory-adapter transactions. A row that is another tenant's by the
  commit is no longer written: the commit throws `SerializationConflictError` (409) and saves
  nothing ([upgrade step](docs/upgrading.md#handle-a-409-at-the-commit-serializationconflicterror)).
- **BREAKING — common, database-plugin** (M152a, #654) — The `detail` of
  `SerializationConflictError`, `DatabaseUnavailableError` and `BackendUnavailableError` says only
  what failed, no longer that the request was not applied or is safe to retry; status and problem
  type stay
  ([upgrade step](docs/upgrading.md#do-not-match-the-detail-of-a-409-or-503-databaseunavailableerror)).
- **BREAKING — database-plugin** (M152a, #654) —
  `createDatabaseTenantDataStore({ databases, minOpenMs })` keeps a tenant's service open at least
  that long (default 100 ms), so more active tenants than `maxOpen` no longer reconnect until the
  host runs out of ports; one warning a minute says to raise it
  ([upgrade step](docs/upgrading.md#size-maxopen-for-the-tenants-active-together)).
- **BREAKING — auth, common, audit** (M152a, #654) — `AuthenticationEvent.occurredAt` says when an
  event happened, also in audit metadata; `signIn.events` (`AuthEventOptions`) sets the delivery
  limits ([upgrade step](docs/upgrading.md#read-occurredat-from-authentication-events)).
- **BREAKING — auth-plugin** (M152a, #654) — `RefreshTokenOptions.accessToken.expiresIn` defaults to
  `'15m'`, and a value that is empty or under one second throws; without it, access tokens never
  expired
  ([upgrade step](docs/upgrading.md#end-the-access-tokens-issued-without-accesstokenexpiresin)).
- **BREAKING — auth-plugin** (M152a, #654) — `RefreshTokenService` writes custom claims at the top
  level of the access token, where `jwt.tenantClaim` and `requireMfa()` read them, not under
  `claims`
  ([upgrade step](docs/upgrading.md#read-custom-claims-at-the-top-level-of-refreshtokenservice-tokens)).
- **BREAKING — common, auth-plugin** (M152a, #654) — Account flows take `{ tenantId }`
  (`AccountFlowCallOptions`), bind it into every reset and verification token, and hand it to the
  directory and `link` as an `AccountScope`; required while multi-tenancy is registered
  ([upgrade step](docs/upgrading.md#state-the--tenantid--in-every-account-flow-call)).
- **BREAKING — kernel** (#648) — The "Server listening" log line names the bind address `host`, so
  it no longer repeats the logger's own `hostname` field
  ([upgrade step](docs/upgrading.md#the-server-listening-log-line-names-the-bind-address-host)).
- **BREAKING — decorator-plugin** (M152c, #655) — `@CacheEvict` returns the method's result when the
  eviction fails and logs one `warn`, instead of failing a call whose write is stored
  ([upgrade step](docs/upgrading.md#handle-a-failed-cacheevict-yourself-if-a-stale-entry-is-not-acceptable)).
- **BREAKING — telemetry-plugin** (M152c, #655) — A 4xx no longer marks the server span as an error
  or records an exception, and a thrown error records its status
  ([upgrade step](docs/upgrading.md#alert-on-5xx-server-spans-of-telemetry-plugin-not-on-4xx)).
- **BREAKING — grpc-plugin** (M152c, #655) — A handler failure that is the caller's, such as
  `NotFound`, or that the client caused by leaving, is logged at `warn` without a stack instead of
  `error` ([upgrade step](docs/upgrading.md#watch-warn-for-grpc-errors-that-callers-cause)).
- **BREAKING — grpc-plugin** (M152c, #655) — When an interceptor makes several requests for one
  unary call, a refused one no longer sends the whole call again if another may have run: the caller
  gets `Unavailable`. An interceptor's own error is no longer replaced by a resend when its cause is
  the refusal
  ([upgrade step](docs/upgrading.md#rethrow-a-refused-unavailable-grpc-call-in-client-interceptors)).
- **BREAKING — runtime** (M152c, #655) — A request whose `Host`, HTTP/2 `:authority` or absolute
  target is not a valid host, or that has two `Host` lines, answers 400 on Node, Deno and Bun,
  instead of a 500 or another path or host. Bun ignores the host of an absolute target
  ([upgrade step](docs/upgrading.md#send-one-valid-host-header)).
- **BREAKING — runtime, websocket-plugin** (M152c, #655) — On Bun `maxMessageBytes` is the server's
  own limit, so messages over 16 MiB work when it allows them, and one over the limit is refused
  before it is buffered
  ([upgrade step](docs/upgrading.md#expect-a-different-close-code-for-a-message-over-maxmessagebytes-on-bun)).
- **BREAKING — openapi-plugin, sdk, kernel, common** (M152c, #655) — Documents name the version
  header or media type of each operation whose version is known, and generated clients send it,
  unless the route declares that header itself. `RouteInfo.versionSelector`, a
  `RouteVersionSelector`, says where it is read
  ([upgrade step](docs/upgrading.md#regenerate-clients-of-versioned-openapi-plugin-documents-routeversionselector)).
- **BREAKING — openapi-plugin** (M152c, #655) — An anonymous object or array schema is a component
  only when it is used twice or refers to itself. A copy of a schema with an id no longer gets a
  second component among request bodies or responses. Some names change
  ([upgrade step](docs/upgrading.md#regenerate-clients-after-the-openapi-plugin-component-fixes)).
- **BREAKING — telemetry-plugin, metrics-plugin** (M152c, #655) — The default `service.name` is
  `OTEL_SERVICE_NAME`, else `unknown_service`, instead of `hono-app`; metrics use the telemetry
  plugin's name ([upgrade step](docs/upgrading.md#set-the-servicename-of-your-traces-and-metrics)).
- **BREAKING — kernel, secrets-plugin, queue-plugin, logger-plugin, common** (M152b, #652) — A
  logger that throws or rejects no longer stops `start()` or ends the process through the kernel's
  own lines, `ctx.logger`, `SecretsPlugin`, `QueuePlugin`, `LoggerPlugin`'s custom transport or a
  connection-error report. `ctx.logger` is now a guard around the registered logger
  ([upgrade step](docs/upgrading.md#read-a-loggers-own-extra-members-from-the-registry-not-ctxlogger)).
- **BREAKING — audit-plugin** (M152b, #652) — With `storage: 'log'`, `audit.log()` waits for the
  logger and rejects when its method rejects, as it does when it throws
  ([upgrade step](docs/upgrading.md#auditlog-rejects-when-an-async-logger-fails)).
- **BREAKING — cli** (#648) — `setu add logger` registers `LoggerPlugin()` like the other
  zero-configuration providers, and `setu check` reports an installed logger nothing registers
  (`setu.W006`) ([upgrade step](docs/upgrading.md#setu-check-reports-a-logger-nothing-registers)).
- **BREAKING — runtime** (#648) — `createGuardedFetch` rejects a network failure like `fetch`: a
  `TypeError('fetch failed')` with the runtime's error, and its `code`, as `cause`
  ([upgrade step](docs/upgrading.md#read-a-guarded-fetchs-network-error-from-cause)).
- **BREAKING — cli** (#648) — `setu sync --dry-run` prints the findings the sync would leave and
  exits with its code; before, it exited `0` without them
  ([upgrade step](docs/upgrading.md#setu-sync---dry-run-fails-when-an-error-would-remain)).
- **BREAKING — openapi-plugin** (#648) — A schema with an explicit id becomes a component under that
  id even when one route uses it, so a regenerated client can gain or rename a type; one that an
  `addSchema` schema also contains gets the next free name, such as `Line2`
  ([upgrade step](docs/upgrading.md#regenerate-clients-when-openapi-plugin-schemas-carry-an-id)).
- **BREAKING — messaging-plugin, common** (M152b, #652) — Each `redis-streams` subscription reads on
  its own connection, so idle subscriptions no longer delay publishes and deliveries
  ([upgrade step](docs/upgrading.md#allow-one-redis-connection-per-redis-streams-subscription)).
- **BREAKING — queue-plugin** (M152b, #652) — `SqsQueue` refuses two job names on one queue URL, and
  `.fifo` queues and topics, at construction
  ([upgrade step](docs/upgrading.md#give-each-sqsqueue-job-name-its-own-standard-queue)).
- **BREAKING — mail-plugin** (M152b, #652) — Each `IMailEventSource` listener has its own queue of
  up to 10,000 events. A slow one delays only itself and is no longer skipped
  ([upgrade step](docs/upgrading.md#imaileventsource-listeners-are-no-longer-skipped)).
- **BREAKING — mail-plugin** (M152b, #652) — A mail outage answers `503` when the message was not
  accepted and `504` when it may have gone out
  ([upgrade step](docs/upgrading.md#a-mail-outage-answers-503-or-504)).
- **BREAKING — notification-plugin** (M152b, #652) — An uncaught `notifier.send` failure answers
  `503` when every channel failed with `BackendUnavailableError`, and `504` when only outages failed
  but the notification may have gone out, instead of `500`
  ([upgrade step](docs/upgrading.md#an-outage-in-notifiersend-answers-503-or-504)).
- **BREAKING — notification-plugin** (M152b, #652) — `requestTimeoutMs` bounds a whole Twilio, FCM
  or Slack send (default 15 seconds). A refused, lost or expired send fails with
  `BackendUnavailableError` or `BackendOutcomeUnknownError`
  ([upgrade step](docs/upgrading.md#requesttimeoutms-bounds-a-notification-send-at-15-seconds)).
- **BREAKING — storage-plugin** (M152b, #652) — A Google Cloud Storage (`gcs`) download that answers
  late no longer ends the process, and one cut or stalled mid-body ends with an error instead of
  hanging ([upgrade step](docs/upgrading.md#a-stalled-gcs-download-stream-now-ends)).
- **BREAKING — cloudflare-plugin** (M152b, #652) — `DurableObjectBackplane.publish()` never opens a
  socket; only `connect()` does
  ([upgrade step](docs/upgrading.md#call-connect-before-subscribing-to-the-durable-object-backplane)).
- **BREAKING — queue-plugin, cloudflare-plugin** (M152b, #652) — `add()` refuses a `delayMs` that is
  not a finite number, such as `NaN`
  ([upgrade step](docs/upgrading.md#omit-delayms-instead-of-passing-nan)).
- **BREAKING — queue-plugin** (M152b, #652) — A shutdown aborts running jobs one second before
  `drainTimeoutMs` ends, so they can still be requeued
  ([upgrade step](docs/upgrading.md#queue-jobs-are-aborted-before-draintimeoutms-ends)).
- **BREAKING — messaging-plugin, realtime-backplane-plugin** (M152b, #652) — Kafka keeps the call
  order of overlapping publishes with one `orderingKey`, and backplane frames carry one per instance
  ([upgrade step](docs/upgrading.md#pubsub-limits-one-backplane-orderingkey-to-1-mb-a-second)).
- **BREAKING — cli** (M152d) — `setu check` reports a workspace member that imports nothing from its
  transport module (`setu.W009`), a barrel that registers an earlier layout's `.routes.ts` files
  (`setu.E021`) and a class module's `index.ts` with no registrar (`setu.E022`); `setu sync` keeps
  those barrels (upgrade steps: [1](docs/upgrading.md#repair-the-files-setue021-and-setue022-name),
  [2](docs/upgrading.md#call-the-transport-module-where-setuw009-asks-for-it)).
- **BREAKING — cli** (M152d) — A value on a flag that takes none (`--dry-run=true`) is refused with
  exit `2`, as is `--dotenv .env.test`
  ([upgrade step](docs/upgrading.md#write---dry-run-not---dry-runtrue-and-no-value-on-any-plain-flag)).
- **BREAKING — auth-plugin** (M152a, #654) — A custom `RefreshTokenStore` must return the most
  recently rotated record from `revokeFamily()` too, and refresh token ids are now up to 73
  characters
  ([upgrade step](docs/upgrading.md#return-the-previous-record-from-a-custom-revokefamily)).
- **BREAKING — cli** (M152d) — `setu check` fails on a hand-written `.subscription.ts` or
  `.responder.ts` file in `src/messaging/`, as these names now belong to generated handlers
  ([upgrade step](docs/upgrading.md#register-or-rename-your-own-subscriptionts-and-responderts-files)).
- **BREAKING — cli** (#675) — `setu add`, `generate app`, `workspace broker` and `workspace rpc`
  stop when the CLI is newer than the project's packages, and name the command that runs the
  matching version ([upgrade step](docs/upgrading.md#run-setu-in-the-version-your-project-uses)).
- **BREAKING — cli** (#675) — A command exits `1` when this project refuses it and `2` only for a
  command that is wrong in every project; several refusals moved from `2` to `1`
  ([upgrade step](docs/upgrading.md#expect-exit-1-when-the-project-refuses-a-command)).
- **BREAKING — cli** (#675) — `--broker-url` and `setu.workspace.json` take a broker address with
  only a scheme, host, port and path
  ([upgrade step](docs/upgrading.md#move-a-broker-address-out-of-setuworkspacejson)).
- **BREAKING — cli** (#675) — A module's `index.ts` registers its controllers through a typed list,
  so `setu check` reports the older file until `setu sync` rewrites it
  ([upgrade step](docs/upgrading.md#rewrite-the-module-indexes-with-setu-sync)).
- **BREAKING — cli** (#675) — `src/modules/index.ts` exports `MODULE_CONTROLLERS` and
  `MODULE_SERVICES` only while a module has no `@Module` declaration
  ([upgrade step](docs/upgrading.md#remove-module_controllers-and-module_services)).
- **BREAKING — cli** (#675) — `setu check` warns about a plugin that cannot work on Cloudflare
  Workers (`setu.W011`) and a `@Gateway` class nothing serves (`setu.W012`), so `--strict` runs can
  fail ([upgrade step](docs/upgrading.md#repair-what-setuw011-and-setuw012-name)).
- **BREAKING — common, resilience-plugin** (#676) — A 4xx answer, a matching gRPC code and a
  cancelled call no longer open a circuit breaker; `isFailure` in the policy decides otherwise
  ([upgrade step](docs/upgrading.md#count-4xx-answers-as-failures-with-isfailure)).
- **BREAKING — grpc-plugin** (#676) — A framework error thrown in a handler of `GrpcPlugin` reaches
  the caller with the code of its status and no longer as `Internal`
  ([upgrade step](docs/upgrading.md#read-errors-of-a-grpcplugin-service-by-their-new-code)).
- **BREAKING — grpc-plugin** (#676) — A streaming call has no time limit unless `timeoutMs` sets
  one, and an unknown name in the options of `grpcClient()` or `clients` throws
  ([upgrade step](docs/upgrading.md#set-timeoutms-for-streaming-grpc-calls)).
- **BREAKING — grpc-plugin** (#676) — `retry` repeats only `Unavailable` of a gRPC call by default;
  `retryOn` repeats more
  ([upgrade step](docs/upgrading.md#pass-retryon-to-repeat-more-grpc-errors)).
- **BREAKING — grpc-plugin** (#676) — A route that lets an error of `grpcClient()` pass answers 503
  for `Unavailable` and 504 for `DeadlineExceeded` instead of 500
  ([upgrade step](docs/upgrading.md#expect-503-and-504-from-routes-that-call-with-grpcclient)).
- **BREAKING — grpc-plugin** (#676) — `reflection` of `GrpcPlugin` is off by default
  ([upgrade step](docs/upgrading.md#switch-on-reflection-in-grpcplugin-where-you-need-it)).
- **BREAKING — common, logger-plugin, audit-plugin** (#676) — `LoggerPlugin` and `AuditPlugin` mask
  passwords, tokens, keys and cookies under about 60 names, however they are spelled; a list of your
  own replaces them
  ([upgrade step](docs/upgrading.md#check-which-fields-loggerplugin-and-auditplugin-mask)).
- **BREAKING — audit-plugin** (#676) — A name in `record.dataChanges.entities` that a Prisma or
  Drizzle database does not have refuses the start
  ([upgrade step](docs/upgrading.md#correct-the-names-in-recorddatachangesentities)).
- **BREAKING — exceptions** (#676) — The error line of `errorHandler()` has `status` instead of
  `statusCode`, and the error as text in `error` instead of `cause`
  ([upgrade step](docs/upgrading.md#read-the-status-field-of-error-log-lines)).
- **BREAKING — telemetry-plugin** (#676) — Spans are sent in batches by default;
  `spanProcessor: 'simple'` sends each at once
  ([upgrade step](docs/upgrading.md#set-spanprocessor-simple-in-tests-that-read-spans-at-once)).
- **BREAKING — telemetry-plugin** (#676) — Request spans use the current OpenTelemetry names, such
  as `http.request.method` for `http.method`, and `service.version` is sent only when it is set
  ([upgrade step](docs/upgrading.md#rename-the-request-span-attributes-such-as-httpmethod)).
- **BREAKING — metrics-plugin** (#676) — The HTTP metrics have a `route` label with the route's
  pattern; `routeLabel: false` leaves it out
  ([upgrade step](docs/upgrading.md#sum-the-new-route-label-of-the-http-metrics)).
- **BREAKING — metrics-plugin** (#676) — A metric name or label that Prometheus cannot read, an
  undeclared label, and two metrics that would write the same line are refused by `MetricsPlugin`
  ([upgrade step](docs/upgrading.md#correct-metric-names-and-labels-that-metricsplugin-refuses)).
- **BREAKING — metrics-plugin** (#676) — `defaultMetrics` is gone; `httpMetrics` does the same
  ([upgrade step](docs/upgrading.md#replace-defaultmetrics-with-httpmetrics)).
- **BREAKING — view-plugin** (#676) — A component that returns a list renders like the same list
  inside `<>…</>`: its text is escaped and no commas are added; keep HTML you wrote with `raw()`. A
  function, or an object without its own text, is refused
  ([upgrade step](docs/upgrading.md#wrap-ready-made-html-in-a-returned-list-with-raw)).
- **BREAKING — worker-pool-plugin** (#676) — A request that does not catch `WorkerQueueFullError`
  answers 503, and one that does not catch `WorkerTaskTimeoutError` answers 504; both answered 500
  ([upgrade step](docs/upgrading.md#expect-503-and-504-from-a-full-worker-pool-plugin-pool)).
- **BREAKING — cqrs-plugin, decorator-plugin** (#676) — Two handlers for one command or one query
  stop the start with both names; before, only the last one ran
  ([upgrade step](docs/upgrading.md#give-each-command-and-query-of-cqrs-plugin-one-handler)).
- **BREAKING — kernel, testing** (#676) — `inject()` sends a string body as
  `text/plain;charset=UTF-8`, as `fetch()` does; before, as JSON
  ([upgrade step](docs/upgrading.md#send-json-from-inject-as-an-object)).
- **BREAKING — rest-starter, microservice-starter, full-stack-starter** (#676) — A name that is not
  a starter option stops the start
  ([upgrade step](docs/upgrading.md#correct-the-option-names-of-rest-starter-and-the-other-starters)).
- **BREAKING — scheduler-plugin, testing** (#676) — Fake timers that leave the steady clock standing
  still no longer run interval jobs; `createTestClock()` moves both
  ([upgrade step](docs/upgrading.md#move-time-in-scheduler-tests-with-createtestclock)).
- **BREAKING — idempotency-plugin** (#676) — Multipart forms are compared by their fields, so a key
  stored before the update answers `422` for the same form until it expires
  ([upgrade step](docs/upgrading.md#let-idempotency-plugin-keys-of-multipart-forms-run-out)).
- **BREAKING — decorator-plugin** (#676) — The start is refused for a class decorated by another
  installed copy of `@setu-ts/decorator-plugin`, with the class and version named
  ([upgrade step](docs/upgrading.md#install-one-version-of-setu-tsdecorator-plugin)).
- **BREAKING — cli** (#676) — A Node project whose configuration loads `.env`, or names no file,
  also reads `.env.local`, whose values win. This covers new start scripts, plugin commands,
  `setu client`, `setu types` and the `dev` script `setu devtool` expects
  ([upgrade step](docs/upgrading.md#load-envlocal-in-a-generated-node-project)).
- **BREAKING — cli** (#676) — A generated gRPC member no longer exempts the reflection path from
  form CSRF, because reflection is off by default
  ([upgrade step](docs/upgrading.md#exempt-grpc-reflection-from-form-csrf-yourself)).

### Added

- **cloudflare-plugin** (#678) — `createApplicationRunner` starts and shares an application across
  Worker handlers. `WorkerApplication` describes its lifecycle.

- **common** (#678) — `servedStatusOf()` tells middleware which status the client gets after
  `next()`, and `isClientAbort()` whether an error is only the client leaving.
- **kernel** (#674) — One warning at start lists the routes whose pattern an earlier route already
  has, such as `/users/:name` after `/users/:id`.
- **decorator-plugin** (#674) — `@Inject` and `Optional` accept tokens from `createToken()` when
  `DiPlugin` is registered.
- **decorator-plugin** (#674) — A class listed in `services` or `policies` that also has ingress
  decorators, such as `@Every` or `@OnEvent`, logs a warning when it is not in `ingress`.
- **sdk** (#674) — `timeoutMs` on `createClient`, on a request and on generated methods.
- **sdk** (#674) — `headers` of `createSseClient` and `url` of `createRealtimeClient` accept a
  function that runs before every connection, for a fresh token.
- **sdk** (#674) — `generateOpenApiClient` reads shared parameters, request bodies and responses
  given by `$ref`, comma-joined query lists, and wildcard parameters whose slashes are kept.
- **common, kernel, testing** (#674) — `ctx.queries?.(name)` returns every value sent under one
  query name; `ctx.query` still holds the last.
- **validation-plugin** (#674) — `maxErrors`, and a third argument for a custom formatter,
  `ValidationErrorInfo`, with the part of the request and the number of errors left out.
- **mail-plugin, common** (#675) — A mail template may have its own `subject`, used when
  `sendTemplate` gets none, and placeholders read nested data such as `{{ user.name }}`.
- **mail-plugin** (#675) — Option types: `LogMailOptions`, `SmtpMailOptions`, `SesMailOptions`,
  `SendGridMailOptions` and `MailPluginSharedOptions`; for `options` alone,
  `LogMailProviderOptions`, `SmtpMailProviderOptions` (`SmtpHostOptions` or `SmtpTransportOptions`),
  `SesMailProviderOptions` and `SendGridMailProviderOptions`.
- **kernel, decorator-plugin, runtime, http-security-plugin, common** (#675) — `maxBodyBytes` on a
  route, or `@MaxBodyBytes` on a controller method, sets the body limit of that route in place of
  the application's limits. Middleware reads it as `ctx.request.routeMaxBodyBytes`.
- **mail-plugin, common, testing** (#675) — `send()` reports the refused recipients and the message
  id as a `MailSendResult`. When only some recipients are refused it resolves and logs a warning;
  when all are, it rejects.
- **mail-plugin, common** (#675) — Messages take `replyTo` and `headers`, and `parseMailAddress`
  returns a `ParsedMailAddress`. Attachment types accept a charset, and `text/calendar` a `method`.
- **mail-plugin** (#675) — `tls` (`SmtpTlsOptions`) sets the certificates, server name and lowest
  TLS version of an SMTP connection.
- **storage-plugin, common, cloudflare-plugin** (#675) — Storage gains `stat`, `list`, `getRange`,
  `copy` and `move`, and signed links take a `downloadName`. New types: `StorageObjectSummary`,
  `StorageObjectDetails`, `ListObjectsOptions`, `ListObjectsResult`, `ByteRange`.
- **storage-plugin** (#675) — `getUploadedFiles` returns every upload of a field.
- **static-plugin** (#675) — `contentTypes` adds or replaces types by file extension, and about 30
  more extensions have one.
- **websocket-plugin, common, runtime** (#675) — `conn.bufferedAmount` is the number of bytes not
  yet written, and `maxBufferedBytes` limits it.
- **sse-plugin, common** (#675) — `SseChannel.close()` ends a channel's streams on every server, and
  `members()` lists the open connections of this one.
- **websocket-plugin, common** (#675) — `WebSocketRoom.close()` closes a room's connections here
  and, through the backplane, on the other servers, and `members()` lists the open ones of this
  server.
- **realtime-backplane-plugin, common** (#675) — `onLinkChange` (`RealtimeLinkChange`) reports when
  the Redis link is lost and back, and the plugin logs both. Leaving out `topic` on a shared server
  logs one warning.
- **cloudflare-plugin** (#675) — `DurableObjectSessionStore` (`SessionObjectCore`) keeps sessions
  where a sign-out counts everywhere at once: `DurableObjectSessionStoreOptions`,
  `SessionObjectCoreOptions`.
- **cloudflare-plugin** (#675) — `DurableObjectRateLimitStore` (`RateLimitObjectCore`) counts rate
  limits for all isolates: `DurableObjectRateLimitStoreOptions`, `RateLimitObjectCoreOptions`.
- **cloudflare-plugin** (#675) — `D1Adapter` takes `types` per table, so that boolean, date and JSON
  columns are written and read as such.
- **common, cloudflare-plugin** (#675) — `putStream` takes `contentLength`, so that R2 stores a
  stream that does not state its length.
- **mcp-plugin, decorator-plugin, common** (#676) — `mcpTool()` and `@McpTool()` take the hints
  `readOnly`, for a `POST` tool that only reads, and `destructive`.
- **vector-store-plugin, common** (#676) — A collection's `stored` declares up to 20 fields of up to
  2,048 bytes that come back with a match and cannot be filtered on, such as a title.
- **auth-plugin** (#676) — `jwt.secret` takes a list of keys: the first signs, all verify.
  `jwt.secretName` changes the name `JWT_SECRET`.
- **secrets-plugin** (#676) — `loadSecrets(runtime, options)` returns a ready manager built outside
  an application, from the same options `SecretsPlugin` takes; `SecretsPlugin({ instance })`
  registers it.
- **secrets-plugin** (#676) — The `'custom'` provider serves secrets from your own store:
  `options.instance` is a `SecretProvider` with `connect`, `disconnect`, `isReady`, `get` and `set`.
- **secrets-plugin** (#676) — Each provider arm has its own options type: `EnvSecretsOptions`,
  `AwsSecretsOptions`, `GcpSecretsOptions`, `AzureSecretsOptions`, `VaultSecretsOptions`,
  `CredentialsFileSecretsOptions`, `CustomSecretsOptions`.
- **feature-flags-plugin** (#676) — A store load never overlaps another and ends after
  `requestTimeoutMs` (5,000 ms by default, `0` for no limit); a late answer changes nothing. The
  guard's `context` may be a function, also asynchronous; if it fails, the route stays closed.
- **common** (#673) — Types for code that forwards paths and names: `PathParams`, `RouteParams`,
  `JoinPath`, `UrlParams`, `UrlArguments`, `RouteName`, `KnownRouteName` and `AppRoutes`.
- **cli, common** (#673) — `setu types` generates your route names, so `urlFor` and `methodFor`
  refuse a wrong name or parameter while you type. `--check` finds a stale file.
- **common** (#671) — `guardLogger` wraps a logger you read from the registry, so that a line it
  fails to write never reaches your code. `ctx.logger` is wrapped already.
- **messaging-plugin** (#663) — `drainTimeoutMs` (default 5000) sets how long a stop waits for
  running handlers; a custom broker can add `drain(timeoutMs)`.
- **cache-plugin** (#663) — `cachedResponseKey` (`CachedResponseKeyOptions`) gives the key of a
  stored response, so that a write can delete it with every `Vary` variant.
- **cache-plugin** (#663) — `cacheMiddleware` keeps one entry for each combination of the headers a
  response names in `Vary`, honors `max-age`, `s-maxage` and `Expires`, and answers with `Age` and
  `304`.
- **cache-plugin** (#663) — `maxBytes` (default 64 MiB) limits the memory store, and `joinTimeoutMs`
  (default 5000) limits the wait for another caller's load.
- **cloudflare-plugin** (#663) — `cacheApiMiddleware` accepts a `key` that returns `undefined`,
  which skips the cache for that request.
- **cache-plugin, cloudflare-plugin** (#663) — `credentialHeaders` names request headers that
  identify a caller; `markAccessDecided` from `common` does so for a guard of your own.
- **common, cache-plugin** (#663) — `setNow` (optional on `ICacheStore`) writes at once also inside
  a database transaction. Sessions and GraphQL's stored queries in the cache use it.
- **cache-plugin** (#663) — Named errors: `CacheClosedError` after the application has stopped,
  `RecursiveCacheLoadError` for a loader that asks for its own key, and
  `CacheStoreNotRegisteredError` for a middleware without its cache.
- **messaging-plugin** (#663) — Named errors: `CustomBrokerMissingError` for `broker: 'custom'`
  without `instance`, and `DeadLetterTopicNameError` for a Kafka dead-letter topic whose name would
  be too long.
- **common** (#663) — `@setu-ts/common/response-cache` decides what a response cache may store and
  serve: `requestCredential` (`RequestCredentialInput`, `RequestCredential`), `judgeResponse`
  (`ResponseJudgement`), `servableTo`, and `assessStorable` (`StorableInput`, `ResponseScope`,
  `ResponseStoreRefusal`).
- **common** (#663) — The same module has the keys, headers and times of a response cache:
  `responseCacheKey` (`ResponseCacheKeyInput`), `isResponseCacheKey`, `variantKey`, `varyNames`,
  `headerDifference`, `mergeStoredHeaders`, `StoredHeader`, `SINGLE_RESPONSE_HEADERS`,
  `freshnessSeconds`, `initialAgeSeconds` and `ageSeconds`.
- **common** (#669) — `responseCacheRules` (`ResponseCacheOptions`, `ResponseCacheRules`,
  `ResponseCacheVaryValue`), `checkCacheKey` and `varyValues` check the options, keys and answers of
  a response cache.
- **messaging, cache, cloudflare** (#669) — `isRetryable` of `consumerRetry` and the `key`, `vary`
  and `bypass` callbacks of the response caches may be asynchronous.
- **common** (#663) — `accessWasDecided` reads what `markAccessDecided` set; `parseCacheControl`
  (`CacheControlDirective`) reads a `Cache-Control` value with its arguments, and
  `ifNoneMatchMatches` compares entity tags.
- **common** (#663) — For a message broker of your own: `checkMessageTopic`, `checkMessageHandler`,
  `checkSerializedMessage`, `hasTopicWildcard` and `refuseTopicWildcard`.
- **messaging, common, database** (#663) — `IOutbox.releaseFailed` releases every failed outbox row
  at once; a custom store adds the optional `IOutboxStore.releaseFailed`, or the call rejects with
  `OutboxReleaseFailedUnsupportedError`.
- **scheduler-plugin** (#663) — `drainTimeoutMs` (default 5000) sets how long `app.stop()` waits for
  running jobs.
- **common, multi-tenancy** (#663) — `ITenantResolver.varyHeaders` names the request headers a
  custom resolver reads, for the response's `Vary`.
- **common, multi-tenancy, cloudflare** (#663) — `TENANT_HEADERS_STATE_KEY` names the request header
  that held just the tenant id, and `CacheabilityInput.allowedVary` the headers a key covers, so the
  edge cache can store responses of tenants read from a header.
- **resilience-plugin** (#663) — When the plugin itself rejects a cancelled call and the signal's
  reason is not an `Error`, the rejection is named `AbortError`; its message is unchanged.
- **common, database** (#663) — `ITransactionScope.openTransactions` gives the open transactions of
  the calling code, one object each.
- **common** (#663) — `closesGivenRedisClient` and `openGivenRedisClient` tell a plugin whether to
  close, and when to open, a Redis client it was given; `closeOwnedRedisClient` closes one of its
  own.
- **auth-plugin, common** (#662) — `auth-plugin`: `InvalidPrincipalError`. `common`:
  `usablePrincipal`, `authenticationFailureInit`, `AuthenticationFailure` and
  `AUTHENTICATION_FAILURE_STATE_KEY`, for middleware that answers `401` itself, and the address
  helpers `normalizeIp` and `ipv6ToBigInt`.
- **database-plugin** (#661) — `InvalidQueryError` (400) answers a query option no adapter accepts,
  on every adapter, and rejects the promise the method returns.
- **database-plugin** (#661) — `CheckConstraintViolationError` (400, type `check-violation`) answers
  a refused CHECK constraint. The served detail names no constraint; the cause keeps its name.
- **database-plugin** (#661) — `WhereOf<Entity>` and `FieldOf<Entity>` are the field types `where`,
  `orderBy` and `select` accept for an entity.
- **common** (#661) — `keysetAfter`, `assertCursorKinds`, `KeysetClause`, `CursorExactTime` and
  `CursorMissing` let a backend page through null sort values, missing fields and times finer than a
  millisecond.
- **cli** (#660) — `setu g module --page` refuses a page name whose first path segment a plugin
  serves, or one the project's starter can register, such as `health` or `graphql`, instead of
  generating a page that never opens.
- **cli** (#660) — Generated full-stack forms use styled labels and inputs and a shared `Button`;
  while a submission is pending the button is disabled and shows a pending label, and the generated
  page test submits the rendered form through `submitForm` in `test/support/pages.ts`.
- **cli** (#660) — `setu add database` gives tests a database of their own: `DATABASE_URL` in
  `.env.test`, a `db:migrate:test` command, and a check that stops a test from booting the
  application against another database. Not breaking: a project keeps its files until it runs the
  command again, or `setu g module`, which adds the check to `test/support/server.ts`
  ([upgrade step](docs/upgrading.md#a-test-database-of-its-own-envtest-dbmigratetest)).
- **cli** (#660) — `check`, and `build` on Node and Bun, run `react-router typegen` first in
  full-stack projects, so `./+types/…` imports type-check; `tsconfig.json` and `deno.json` gain the
  matching `rootDirs` (and `tsconfig.json` the `.react-router/types` include). Not breaking: an
  existing project keeps its files
  ([upgrade step](docs/upgrading.md#react-router-typegen-runs-before-check-and-build)).
- **cli** (#660) — The full-stack `vite.config.ts` writes `.br` and `.gz` copies beside each text
  file of the client build through a `compressClientFiles` plugin (Node, Bun and Deno, not Workers),
  which the server sends in place of the larger file. Not breaking: an existing project keeps its
  files
  ([upgrade step](docs/upgrading.md#viteconfigts-writes-compressed-copies-and-lists-first-load-packages)).
- **cli** (#659) — `setu add auth` and `setu add openapi` wire bearer sign-in into eligible OpenAPI
  calls.
- **cli** (#659) — `setu add auth` links to signed-in tests for projects with generated tests
  outside the full-stack template.
- **docs** (#659) — [Build your first app](docs/tutorial.md) walks through a shared bookmark list
  with SQLite, sign-in, and tests.
- **openapi-plugin** (M152c, #655) — `deriveSecurity.headerParameter` lists an API key's header as
  an optional parameter, so that Swagger UI shows a field for it.
- **telemetry-plugin** (M152c, #655) — `batch`, a `BatchSpanProcessorConfig`, sets the batch span
  processor's queue size, batch size and times.
- **common, runtime, kernel, testing** (M152c, #655) — `ctx.request.bodyStream({ maxBytes })`
  streams a request body under a bound. `RequestBodyTooLargeError` and `RequestBodyReadError` are
  exported by `common` too.
- **common** (M152c, #655) — `@setu-ts/common/body-stream`, for a custom `IRequest`:
  `boundedBodyStream` with `BodyStreamOptions`, `asBodyReadFailure`, `assertBodyChunk`,
  `bodyTakenError` and `isInProcessFormData`.
- **website** (M152c, #655) — Each problem type under `https://setu-ts.dev/errors` has a page that
  says what it means and what a client can do.
- **common** (M152c, #655) — `TELEMETRY_SPAN_KEY` is exported here; `telemetry-plugin` still exports
  it.
- **telemetry-plugin, metrics-plugin** (M152c, #655) — An OTLP collector outage is logged as one
  `warn` and its end as one `info`.
- **exceptions** (#648) — `payloadTooLarge(message, details?)` returns a `413` and
  `unsupportedMediaType(message, details?)` a `415`, completing the factory set; both take optional
  details and carry the 4xx status hint like their neighbours.
- **auth-plugin** (M152a, #654) — `RedisRefreshTokenStore` (`RedisRefreshTokenStoreOptions`,
  `IRefreshTokenRedisClient`) keeps refresh-token families in Redis, one constant-size key each; a
  failed command is a 503 `RefreshTokenStoreUnavailableError`.
- **auth-plugin** (M152a, #654) — `accounts.<flow>.mail.from` sets the sender of reset and
  verification mail.
- **every package** (#650) — Each release is also published to JSR (`jsr:@setu-ts/*`) by a job
  independent of the npm publish, with a pull-request dry-run gate and a manual backfill for a tag
  whose JSR job failed (`docs/releasing.md`, "The JSR mirror").
- **notification-plugin, common** (M152b, #652) — A notification may carry `from: { email }`, the
  sender of its email channel: exactly one address, with or without a display name.
- **mail-plugin** (M152b, #652) — `events` sets the limits of mail event delivery
  (`MailEventOptions`: `maxPending`, `listenerTimeoutMs`, `drainTimeoutMs`).
- **messaging-plugin** (M152b, #652) — `SubscriptionDefinition<T>` types its handler's message, and
  the handler is called on its definition.
- **queue-plugin** (M152b, #652) — `RabbitMqQueueRefusedError` names a queue RabbitMQ refuses to
  declare. A processor in `processors` then fails the start; the publishing channel stays open.
- **every published package** (#651) — Manifests carry a `funding` link to the maintainer's GitHub
  Sponsors page, so `npm fund` lists it.
- **cli** (M152d) — `setu generate subscription` and `setu generate responder` write a typed message
  handler with its topic and a queue named after the service: `.subscription.ts` and `.responder.ts`
  files a new `messageHandlers()` plugin registers, or `.ingress.ts` classes in a class-based
  project.
- **cli** (M152d) — `setu add` writes the registration of http-security, config, exceptions,
  session, di and feature-flags instead of printing it, and of vector-store with the new
  `--dimensions <n>`.
- **cli** (M152d) — A project with a signing secret gets a committed `.env.test` with test-only
  values, which only its tests load, so a fresh clone's tests run. `setu workspace deploy` refuses
  such a value. Not breaking: an existing project keeps its files
  ([upgrade step](docs/upgrading.md#commit-envtest-so-a-fresh-clones-tests-run)).
- **cli** (M152d) — `deploy.healthcheck.timeout` in `setu.workspace.json` sets a member's Compose
  healthcheck timeout, and `deploy.dockerignore` adds rules to the root `.dockerignore`.
- **cli** (M152d) — `workingDirectoryRefusal` from `@setu-ts/cli/node-version` returns the message
  for a deleted working directory, which `setu` and `npm create @setu-ts` print instead of a stack
  trace.
- **website** (M152d) — `llms.txt` lists the example walkthroughs.
- **common** (#669) — `optionChecks(owner)` and `callbackAnswers(…)`, with `observeCallback`,
  `describeValueKind` and the types `OptionChecks`, `CallbackAnswers` and `NumberRange`, read option
  values and callback answers the same way in every package. `@setu-ts/common/checks` exports them
  too.
- **common** (#669) — `SecretNotFoundError` and `isSecretNotFound`: how a secrets manager says that
  a secret does not exist.
- **common** (#669) — `isMissingFileError`, `isUnreachablePathError`, `assertStorageKey` and
  `storageKeyRefusal` help custom file systems and storage providers follow the framework's rules.
- **common** (#669) — `createStaticFileRoute(options: StaticFileRouteOptions)` serves one public
  folder, as `static-plugin` and `react-router-plugin` do.
- **common, runtime** (#669) — `IFileSystem.appendFile`, optional: on Node, Deno and Bun it adds
  bytes at the end of a file.
- **telemetry-plugin** (#669) — `InstrumentationSwitch`: an instrumentation may be `false`, which
  leaves it off.
- **agent-runs-plugin** (#669) — A definition's `model` and `toolsContext` may be asynchronous.
- **idempotency-plugin, common** (#669) — The `key` and `scope` functions of `idempotentIngress()`
  may be asynchronous.
- **validation-plugin** (#669) — `errorFormat` takes an asynchronous formatter;
  `BuiltInErrorFormatter` types the built-in ones.
- **queue-plugin, scheduler-plugin** (#669) — A cron list may contain ranges and steps: `1-5,10`.
- **queue-plugin, common** (#669) — `removeRecurring(id)` and `listRecurring()` read and remove
  recurring schedules (`RecurringSchedule`); `RecurringNotSupportedError` names an adapter without
  them.
- **common** (#669) — `DuplicateProcessorError` names a second processor for one job name, and
  `isAbortRejection` reports whether a rejection answers an abort.
- **scheduler-plugin** (#669) — `SchedulerLockUnavailableError` names a `delay` claim that failed;
  `SchedulerShutdownError` is the abort reason at a stop. A job takes `timeoutMs`, its handler gets
  `job.signal`, and the health data gains `overdue`.
- **common** (#671) — `isPageNavigation` and `parsePagePath` tell a page load from an API call and
  check a configured page; `pageDataRequestOf`, with `PageDataRequest` and
  `PAGE_DATA_REQUEST_STATE_KEY`, names the page a React Router data request is for.
- **static-plugin, react-router-plugin, common** (#671) — The `dotfiles` option (default `false`)
  sets whether files whose path has a segment starting with a dot are served. `isHiddenPath` tells
  whether a path has one; `.well-known` as the first segment does not count.
- **session-plugin, cli** (#671) — `csrf.signInPage` sends a browser to the sign-in page with `303`,
  not a 403, when it submits a form after its session ended; new full-stack projects set it. Not
  breaking: without the option the answer stays 403
  ([upgrade step](docs/upgrading.md#send-an-expired-form-to-the-sign-in-page-csrfsigninpage)).
- **cli** (#675) — `setu add storage --provider local|s3|b2|gcs|azure` installs the provider's
  client, plans its variables, and writes or prints the registration.
- **cli** (#675) — `setu sync --check` writes nothing and exits `1` when `setu sync` would change a
  file.
- **cli** (#675) — A workspace member with a PostgreSQL database gets its own server in the root
  Compose file, and `setu.workspace.json` records the CLI version that wrote it.
- **cli** (#675) — The test server of a Workers project applies `migrations/*.sql` to its local D1
  database.
- **cli** (#675) — Generated modules have a delete, name one record in the singular, count the whole
  list as `total`, and describe every status they answer. Existing modules stay as they are.
- **agent-runs-plugin, common** (#676) — `retry(ctx, runId)` and `retryAs(identity, runId)` continue
  a failed run after its last finished step; `getAs` and `cancelAs` serve jobs.
- **agent-runs-plugin, database-plugin, common** (#676) — `list(ctx)` returns the runs a caller may
  see and `listApprovals(ctx)` the open approvals they may see or decide, page by page
  (`AgentRunListOptions`, `AgentRunList`, `AgentRunSummary`, `AgentRunApprovalListOptions`,
  `AgentRunApprovalList`, `AgentRunPendingApproval`, `AgentRunApprovalView`, `AgentRunListQuery`,
  `AgentRunListPage`, `AgentRunPendingQuery`, `AgentRunPendingPage`).
- **vector-store-plugin** (#676) — `PgVectorStore({ exactSearchLimit })` compares every record that
  fits a search, up to that many; default 20,000.
- **agent-runs-plugin** (#676) — `maxCrashes` (default 5) fails a run whose process keeps dying with
  `crash-limit`; `onApprovalPending` is called for each approval a run waits for.
- **agent-runs-plugin, common** (#676) — `get()` returns the conversation as `uiMessages` for the
  chat, and `finishReason` for a completed run.
- **common** (#676) — `breakerOutcomeOf()`, with `BreakerOutcome` and `BreakerOutcomeContext`, says
  how a circuit breaker records a rejected call.
- **service-discovery-plugin** (#676) — `discoveryFetch()` picks an instance, sends one request and
  reports the result, so a failing instance is taken out of use.
- **grpc-plugin** (#676) — `grpcRequestContext(call)` gives a gRPC handler the request's `ctx`, with
  the user and the tenant.
- **common, grpc-plugin** (#676) — `middleware` on a service (`services[]`, or the third argument of
  `addService()`, `GrpcServiceRegistration`) runs before each of its methods.
- **common, grpc-plugin** (#676) — `tls` in the client options (`GrpcClientTlsOptions`) sets a
  private authority, a client certificate and the server's name.
- **common, grpc-plugin** (#676) — A lost connection is noticed after a call without an answer, and
  on quiet streams with `pingIntervalMs`.
- **grpc-plugin** (#676) — Requests compressed with gzip are accepted, and `readMaxBytes` bounds
  them after they are unpacked.
- **common, kernel** (#676) — Answers carry the request's id as `X-Request-Id`, and `ctx.logger`
  writes lines with it; `requestIdHeader: false` leaves the header out.
- **audit-plugin** (#676) — Entries written during a request store its id as `metadata.requestId`;
  `requestId: false` leaves it out.
- **audit-plugin** (#676) — `verifyAuditEntries()` reports a copy of an entry as `repeated`, and
  `integrity.previous` is reserved for linking entries.
- **common, database-plugin** (#676) — `hasEntity()` on a data-change source says whether the
  database has an entity.
- **common** (#676) — `requestErrorFields()`, `requestTraceFields()` and `onResponseEnd()`
  (`ResponseEnd`) give a plugin the fields of an error line and the end of a streamed answer.
- **telemetry-plugin** (#676) — `excludePaths` keeps requests such as probes out of the traces, and
  `OTEL_RESOURCE_ATTRIBUTES` is read.
- **sdk** (#676) — `isFailure` in `circuitBreaker` decides which errors open the breaker.
- **health-plugin** (#676) — A failing health check logs its reason once, and once when it recovers;
  so does a change of `/ready`.

- **audit-plugin** (#676) — `AuditPlugin` accepts an application-owned `IAuditStorage` instance or a
  synchronous `RegistryFactory`. Stores can use `IOutboxWriteScope` to join a write transaction.
- **telemetry-plugin** (#676) — `tracerProviderFactory` accepts a standard OpenTelemetry provider
  through the structural `OtelTracerProvider` type. The plugin wraps it for request and application
  spans.
- **view-plugin** (#676) — `scriptData(value)` writes a value as JSON for the inside of a `<script>`
  element.
- **worker-pool-plugin, common, runtime** (#676) — `maxMemoryMb` limits the memory of each worker on
  Node, through `WorkerSpawnOptions`. `WorkerTaskError` keeps the task error's code as `remoteCode`,
  and its `cause`.
- **common, cqrs-plugin, decorator-plugin** (#676) — A pipeline behavior receives `'command'` or
  `'query'` as its third argument.
- **testing** (#676) — `createTestClock()` moves wall time, steady time and timers together, and
  `createCookieJar()` carries cookies between injected requests; their types are `TestClock` and
  `CookieJar`.
- **kernel, testing** (#676) — `InjectResponse.bytes` holds the answer's body undamaged.
- **exceptions** (#676) — `respondToUnmatched: true` lets `respond` show your own page for an
  address without a route.
- **localization-plugin** (#676) — `{name:plain}` prints a number without grouping, and the start
  warns about unknown placeholders and missing plural forms.
- **rest-starter** (#676) — `false` leaves out `health`, `metrics` or `openapi`.
- **cli** (#676) — `setu add agent-runs` writes `src/agent-runs.ts` with one example run and
  registers it after `DatabasePlugin`, or prints the registration when that one is not in the
  configuration yet. Drizzle on PostgreSQL also gets the four tables.
- **cli** (#676) — `setu add audit --storage log|memory|file` chooses where the audit trail goes.
- **cli** (#676) — `setu credentials set <NAME>` stores one value in the encrypted credentials file.
  It asks for the value without showing it, or reads it from standard input.
- **cli** (PR pending) — `setu add database --type drizzle` writes `src/database/schema.ts` and the
  client module `src/database/client.ts`, registers the plugin from them, and records the dialect
  driver in the project's dependencies.
- **database-plugin** (PR pending) — Drizzle options take `onClose`, called once after the adapter
  has disconnected, and an empty `drizzleTables` starts.
- **cli** (PR pending) — `setu g module --page` writes the record and edit pages beside the list
  page, and the list shows every field in a table.
- **cli** (PR pending) — `setu check` reports `setu.W013` when a `getRepository` call names no entry
  of the Drizzle table map. Not breaking
  ([upgrade step](docs/upgrading.md#check-the-repository-names-setuw013-names)).
- **cli** (PR pending) — `setu add auth --sign-in` writes the ready-made password sign-in of the
  full-stack template: the users table, the account module, the pages and guards, and the `auth` and
  `pagePolicies` wiring, with a `user:add` script for the first user.

### Changed

- **cli** (#678) — Generated Worker entries use `createApplicationRunner` from
  `@setu-ts/cloudflare-plugin`. Their manifests declare the package. `setu add cloudflare` can
  register the plugin or print the registration steps with the package already installed.
  [Optional update for existing projects](docs/upgrading.md#use-createapplicationrunner-in-an-existing-worker-optional).
  <!-- Not breaking -->

- **auth-plugin** (#678) — A sign-in callback checks `state` before the provider's `error`, so an
  unknown or expired `state` answers `state-invalid` where it answered `provider-denied`.
- **common** (#674) — Some large urlencoded form bodies are read faster on Node.
- **sdk** (#674) — `backoff` in `retry` may be left out and is then `'fixed'`, and `Retry-After` is
  read as an HTTP date as well as in seconds.
- **sdk** (#674) — Reconnect waits of the realtime clients are shortened by a random part of up to
  half, and a server's `retry:` below 100 ms counts as 100 ms.
- **openapi-plugin** (#674) — `ProblemDetails` documents `errors` and `omittedErrors`, and a schema
  from `z.email()` carries no `pattern` unless you give one.
- **mail-plugin** (#675) — SMTP connections are reused: up to five at a time, and up to 100 mails on
  each. A `transport` you pass in is used as it is.
- **common, runtime** (#675) — On Workers, `runtime.env` also holds number and boolean variables as
  text, and objects and lists as JSON.
- **graphql-plugin** (#675) — Syntax, validation and refused-value errors carry
  `GRAPHQL_PARSE_FAILED`, `GRAPHQL_VALIDATION_FAILED` and `BAD_USER_INPUT`, and a refused value says
  why. With `maskInternalErrors` on, the default, what a custom scalar threw is logged at `error`
  and hidden from the client.
- **graphql-plugin** (#675) — With `heartbeatMs` set, a WebSocket client that stays silent for a
  whole interval after a `ping` is closed with `1001`.
- **cloudflare-plugin** (#675) — A KV key above 512 bytes or a queue message above 128 KB is refused
  with `CloudflareUnsupportedError`.
- **kernel** (#675) — `app.fetch()` before `app.start()` names the missing start.
- **websocket-plugin** (#675) — `sendJson` and `broadcastJson` throw a `TypeError` for a value JSON
  cannot write, such as `undefined`.
- **agent-runs-plugin** (#676) — `app.stop()` hands active runs back, so another instance continues
  them at its next sweep, not after the lease.
- **agent-runs-plugin, common** (#676) — A 409 for a decision says whether it is already decided,
  past its deadline or unknown.
- **agent-runs-plugin** (#676) — A failed tool logs a warning with the definition, the tool and the
  class of the error, never its input.
- **mcp-plugin** (#676) — An answer replayed from the idempotency store tells the model that nothing
  ran this time, and carries `_meta: { 'setu-ts.dev/replayed': true }`.
- **mcp-plugin** (#676) — An argument that cannot be used is named with what was expected, never
  with its value, and start errors name the route and the tool.
- **secrets-plugin** (#676) — Reads of one secret share one running provider read, except on Workers
  where each request reads for itself. While the provider cannot be reached, the last value stays in
  use and is asked again every 10 seconds; not found or denied ends it. `staleOnOutage: false` turns
  that off.
- **secrets-plugin** (#676) — The Vault token is visible ASCII characters without spaces, supplied
  as text or by a function; the function is asked again only after Vault refuses a token.
- **secrets-plugin** (#676) — An AWS secret marked for deletion reads as absent, and a stored value
  that is not text — AWS `SecretBinary`, GCP bytes that are not UTF-8 — is refused by name.
- **secrets-plugin** (#676) — The credentials file key is also read from the configuration under
  `credentialsFile.keyName` when the environment has none.
- **cache-plugin, queue-plugin** (#673) — One warning at start names the options that the selected
  cache store or queue adapter ignores.
- **auth-plugin** (#673) — One warning at start names the roles of static grants that give no access
  because the role is not defined.
- **http-security-plugin** (#673) — The first request logs the `trustedProxies` entries that are no
  IP address or CIDR range.
- **cli** (#673) — A generated page shows a service refusal in its form, clears the form after a
  save and limits text to 200 characters.
- **cli** (#673) — In new full-stack projects the header shows the project name, error pages link
  home, the login fields work with autofill, and a production build warns once that the placeholder
  sign-in checks no password.
- **cli** (#673) — Generated READMEs explain the setup after cloning, and agent briefs name
  `test:e2e` and the page folders.
- **database-plugin** (#667) — A field the entity does not have answers `UnknownPayloadFieldError`
  (400), not a 500: in `select`, `orderBy`, `where` and `filter` on Drizzle, and in `select` and
  `orderBy` in the memory adapter's `findAll` and `findOne`.
- **messaging-plugin** (#663) — A broker outage no longer uses up an outbox row's attempts: the
  sweep ends with `endedBy: 'broker-unavailable'` and the row stays pending. Each row that becomes
  `failed` logs one `error`.
- **messaging-plugin** (#663) — Logs and the `x-setu-error` header no longer quote a message that is
  not valid JSON; except on Redis Streams they name `UnreadableMessageError`.
- **messaging-plugin** (#663) — On Redis Streams a batch that is delivered again keeps to `maxSize`,
  and a message that cannot be read no longer holds back the rest when its dead-letter copy fails.
- **messaging-plugin** (#663) — A responder ignores a request whose reply address is no reply inbox
  (memory, Redis Streams, RabbitMQ, NATS) or no valid topic name (Kafka). A reply the broker refuses
  is reported once, and the request is not handled again.
- **messaging-plugin** (#663) — On RabbitMQ `publish()`, `request()` and replies go through a
  channel of their own, separate from the subscriptions'.
- **messaging-plugin** (#663) — When a publish or a subscribe finds the RabbitMQ exchange deleted,
  the broker declares it and opens its subscriptions again. Restart every other process that
  subscribes. `subscribe()`, and a `request()` that has to open its reply inbox, reject with
  `BackendUnavailableError` (503) when the channel is lost.
- **messaging-plugin** (#663) — NATS refuses to publish or subscribe to a topic with white space
  (`TypeError`).
- **messaging-plugin** (#663) — A Kafka consumer that kafkajs ends for good is logged with its topic
  and group and makes the broker report unreachable.
- **messaging-plugin** (#663) — A RabbitMQ message whose headers leave no room for the attempt
  count, or cannot be written again, is dead-lettered after its first attempt, without those
  headers. Publishing headers over 64 KiB or the connection's frame size is refused (`RangeError`).
  So is a message over the server's `max_message_size`, once the first one has closed the channel.
- **messaging-plugin** (#663) — A stop waits at most 5 seconds for Redis to answer `QUIT`, then
  closes the connection.
- **messaging-plugin** (#663) — A stop while RabbitMQ is still connecting closes that connection,
  and `connect()` rejects.
- **messaging-plugin** (#663) — A Kafka publish that ends in a connection error or a request timeout
  rejects with `BackendOutcomeUnknownError` (504) instead of the error of kafkajs.
- **http-security-plugin** (#663) — `corsMiddleware` adds `Vary: Origin` to every response, also to
  a request without `Origin`.
- **scheduler-plugin** (#663) — Once the application begins to stop, no job fires again, and running
  jobs are waited for before anything closes.
- **graphql-plugin** (#663) — Every answer names `Accept` in `Vary`, and a persisted query still
  runs when the cache store cannot save it.
- **idempotency-plugin** (#663) — The Redis store closes a client made by `fromNodeRedis(() => ...)`
  when the application stops; it kept the process running.
- **auth-plugin** (#662) — Stricter validation of identity values, options, keys, and provider and
  store answers; `503` when a sign-in check cannot answer.
- **cli** (#665) — In a new full-stack project, the sign-in guard and the README say how to answer
  `503` or `500` for a sign-in that could not be checked.
- **queue-plugin** (#669) — RabbitMQ delays wait in shared delay queues, so a long delay no longer
  holds up a short one, and Redis waits and due jobs follow the Redis server's clock.
- **scheduler-plugin** (#669) — `every` and `delay` measure elapsed time; `cron` follows the wall
  clock of its zone.
- **queue-plugin** (#669) — A stop can take up to 1 s longer than `drainTimeoutMs` while a reserve
  is open; the jobs it claimed go back without spending an attempt.
- **queue-plugin** (#669) — `updateProgress` refuses `null` with a `RangeError`, and `getJob`
  rejects once the queue has stopped.
- **queue-plugin** (#669) — On RabbitMQ, `add()` rejects a job that is too large with a `RangeError`
  whose `code` is `MESSAGE_TOO_LARGE`.
- **cli** (#669) — `setu add scheduler --lock redis` works in a workspace member and writes
  `keyPrefix`.
- **cli** (#660) — `start:dev` restarts the full-stack server on edits under `src/` or
  `setu.config.ts` on Node and Bun, as Deno's already did, and so does Deno's `dev`; Workers keeps
  `wrangler dev`. Not breaking: an existing project keeps its files
  ([upgrade step](docs/upgrading.md#startdev-restarts-on-server-edits)).
- **cli** (#660) — The generated `AppLayout.tsx` lets the window scroll, with a sticky header and
  sidebar, and generated pages set document titles through `meta`; `root.tsx` titles route errors.
  Not breaking: an existing project keeps its files
  ([upgrade step](docs/upgrading.md#the-layout-scrolls-the-window-applayouttsx)).
- **cli** (#660) — Generated full-stack module unit tests run through `withModuleContext` in
  `test/support/context.ts`, which gives each test an empty in-memory database when
  `@setu-ts/database-plugin` is installed.
- **cli** (#660) — The full-stack `vite.config.ts` lists `class-variance-authority`, `cn` and
  `radix-ui` in `optimizeDeps.include`, so the dev server no longer discovers them on the first page
  load and reloads it.
- **common, static-plugin, react-router-plugin** (#660) — Text file types are sent with
  `charset=utf-8` (`text/*`, JavaScript, `application/json`), so a browser no longer guesses the
  encoding of a served file.
- **cli** (#664) — The full-stack development server, `dev.ts`, listens on `127.0.0.1`; set
  `DEV_HOST=0.0.0.0` to open it from another device or a container. It answers the host names Vite
  allows. Not breaking: an existing project keeps its files
  ([upgrade step](docs/upgrading.md#copy-the-development-servers-address-into-devts)).
- **database-plugin, vector-store-plugin** (M152a, #654) — The `drizzle-orm` peer range is
  `^0.45.2`, was exactly `0.45.2`, and a scaffold installs that range.
- **queue-plugin** (M152b, #652) — `SqsDeadLetterTargetMissingError` shows only the path of the
  queue URL.
- **cli** (M152d) — Every mail registration `setu add mail` writes carries a sender read from
  `MAIL_FROM`, and `--provider ses` names the credentials it needs.
- **cli** (M152d) — Workers scaffolds pin Wrangler `~4.172.1` with `compatibility_date` 2026-12-07,
  and drop `enable_request_signal`, which that date turns on. Not breaking: an existing project
  keeps its files
  ([upgrade step](docs/upgrading.md#move-wrangler-and-compatibility_date-together-on-workers)).
- **cli** (M152d) — `adopt`, `agents`, `client`, `credentials init`, `devtool enable` and the
  workspace broker, rpc and ports commands take the project's write lock, and `new` locks the folder
  it fills.
- **cli** (M152d) — `setu add database` without `--type` keeps the Drizzle or Prisma setup a project
  has, and is refused when it has both.
- **cli** (M152d) — `add`, `generate`, `sync`, `devtool enable` and the workspace broker, rpc and
  ports commands refresh the `setu agents` section of an up-to-date `AGENTS.md` in the same write as
  their own files. A section edited by hand is left alone and named.
- **cli** (M152d) — Questions at a terminal offer only answers the command accepts beside the flags
  given; when one is left, it is applied and named.
- **cli** (#675) — `setu add validation` writes `errorFormat: 'rfc9457'`, the format `errorHandler`
  answers with, and `add openapi` writes the project's name as the title; a bare call you already
  have is kept.
- **cli** (#675) — `setu add messaging` also registers the handlers `g subscription` and
  `g responder` write; an existing Compose file gains the service it lacks; an empty `JWT_SECRET=`
  line is filled in.
- **cli** (#675) — `--backplane redis` and `messaging` write a topic with the project's name,
  `app.<project>.realtime`; a working call without a topic is kept. New and running instances must
  use one topic: older releases wrote none, which means `setu-ts.realtime`.
- **cli** (#675) — New Workers projects read the visitor's address from `CF-Connecting-IP`, and
  `g job` there describes Cloudflare Queues and the `queue` export, and writes `run<Name>Job`
  without a processor factory. Existing job files stay as they are.
- **cli** (#675) — `setu check` accepts a plugin registered in another file under `src/`, and warns
  when two workspace members share a port.
- **cli** (#675) — `setu types`, `setu client` and plugin commands start a Workers project with the
  bindings and variables `wrangler.toml` and `.dev.vars` declare, and name the line of a
  `wrangler.toml` that is not valid.
- **kernel** (#675) — The error for a route registered twice also names the plugin that registered
  it second.
- **audit-plugin** (#676) — Without a `storage`, a warning at start says that the trail is kept in
  memory and lost at each restart.
- **telemetry-plugin** (#676) — `app.stop()` no longer fails when the last spans cannot be sent; it
  logs one warning with the reason.
- **logger-plugin, metrics-plugin** (#676) — A streamed answer is logged and measured when its body
  ends; a body that broke through no fault of the client counts as an error.
- **metrics-plugin** (#676) — The OTLP export sends a `service.instance.id`, so several copies of an
  app no longer overwrite each other's values.
- **grpc-plugin** (#676) — With a `basePath`, the health service answers at the root too, where a
  standard probe asks.
- **localization-plugin** (#676) — A visitor gets an offered language of the same language and
  script before the default: `en-GB` finds `en-US`, `zh-TW` finds `zh-Hant`.
- **testing** (#676) — `fakeQueue()` stores payloads as JSON, as the real queue does.
- **cli** (#676) — `setu add feature-flags` writes an editable flag map, starting with one example
  flag that is off.
- **cli** (#676) — `setu add vector-store --adapter pgvector` sets a connection limit of 5 seconds
  and a query limit of 15 seconds on the generated pool.
- **cli** (#676) — `setu add telemetry` and the microservice template record no spans for `/live`,
  `/ready`, `/health` and `/metrics`.
- **cli** (#676) — `setu add audit` now writes `storage: 'log'`, which needs `LoggerPlugin`. It
  wrote the memory store before.
- **cli** (#676) — A new project's test scripts no longer load `.env`; they load `.env.test` when
  the project has one. `ConfigPlugin` still reads `.env` during tests.

### Fixed

- **agent-runs-plugin** (#678) — A run whose text or tool data holds U+0000 or a lone surrogate is
  stored; on PostgreSQL it ended as `crash-limit`. The log line of a failed model call has the
  provider's status code.
- **audit-plugin** (#678) — An entry that cannot be read stays in a filtered or limited read. A
  `redaction.fields` entry uses the `classification` and `redactor` it inherits.
- **auth-plugin** (#678) — A failed password-reset mail logs the error's name and code.
- **auth-plugin** (#678) — A number as `accessToken.expiresIn`, and a store, `jwt` or Redis client
  without the needed methods, are refused at the start instead of at the first use.
- **cache-plugin** (#678) — The start warning names a top-level option that `CachePlugin` does not
  read, such as `url`.
- **cli** (#678) — `setu check` reads KV namespaces and typed `[vars]` from `wrangler.toml`, and
  counts a plugin call whose result is not used as missing. `setu types`, `setu client` and project
  commands load the declared `[vars]` of a Workers project.
- **cli** (#678) — `setu add vector-store` asks for the vector length and gives the tests a database
  of their own. `setu add idempotency` beside agent runs names the table its store needs.
  `setu add telemetry` says that nothing is recorded until you pass an exporter.
- **cli** (#678) — `setu g job` writes a test, `setu g plugin` refuses the name of a built-in
  plugin, and `setu g module` names the file that could not be written. A route registrar may
  require the service registry. Workers tests show the Worker's log when it does not start.
- **cli** (#678) — Workspace members that others find through DNS keep serving for 45 seconds during
  a rolling restart, and their callers refresh addresses every 2 seconds. Run `setu sync` in an
  existing workspace.
- **cli** (#678) — A broker address in `setu.workspace.json` must be a plain address, as for
  `--broker-url`. `setu add` and `setu credentials init` print a secret instead of writing it when
  `ConfigPlugin` is given a loaded `instance`.
- **cli** (#678) — `setu credentials` refuses a symlinked member and a pasted text of several lines.
  `setu adopt` skips a link that points to itself and names the member's secrets in a file for the
  deploy.
- **cli** (#678) — Git ignores `k8s/secrets/` also in a workspace whose own `.gitignore` lists only
  `/.env`.
- **common, config-plugin** (#678) — A `.env` value may be in backticks, as in Node.
- **cloudflare-plugin** (#678) — An oversized KV key or queue message answers 400. The time limit of
  a request over the Workers broker includes opening the inbox.
- **common** (#678) — `ITenantRepository.create` and `update` accept a generated input interface.
- **common, static-plugin, react-router-plugin** (#678) — A file name with two dots in a row, such
  as `report..2.pdf`, is served. `ranges: false` no longer sends `Accept-Ranges`.
- **database-plugin** (#678) — A record key that is an object, a quoted field name on Cosmos DB, a
  JSON value too deep to store, U+0000 in a `jsonb` column and an invalid `Date` on MongoDB
  answer 400. A MongoDB call ended by `maxTimeMS` answers 504.
- **database-plugin** (#678) — On Drizzle, an update with nothing to set returns the row. On Drizzle
  and Prisma, the log says why the health check failed, once per outage, and a pool that was full is
  checked again after it drains.
- **database-plugin** (#678) — `DatabaseTenantDataStore.find` refuses a filter that is not a plain
  object. Errors for an invalid write condition or isolation level name the adapter.
- **decorator-plugin** (#678) — A method that answers through `ctx.response` without `return` keeps
  its answer, and a returned Node stream is refused with `UnsupportedReturnValueError`. An empty
  `@Params()` on an override drops the inherited parameters.
- **decorator-plugin** (#678) — Warnings at the start name a decorated method without a verb, a
  `Param()` that is in no path, constructor parameters nothing supplies, and an `Optional()` service
  listed later. `@Inject(SomeClass)` is a type error that names the remedy.
- **di-plugin** (#678) — The error for a circular dependency names the classes and says how to break
  the circle.
- **feature-flags-plugin** (#678) — A missing `store` or `instance` is refused at the start, by
  name.
- **graphql-plugin** (#678) — An argument refused while a query runs answers `BAD_USER_INPUT` with
  the reason; it was `INTERNAL_SERVER_ERROR`.
- **http-security-plugin** (#678) — `Vary: Origin` stays when a handler sets its own `Vary`.
- **idempotency-plugin** (#678) — When a redactor throws, the answer is stored without its body,
  with a warning. A wrong `redaction` option says what is wrong.
- **mail-plugin** (#678) — SES encodes names and domains in `replyTo`.
- **mcp-plugin** (#678) — A `null` query argument is left out; it reached the route as the text
  `null`. `mcpTool()` refuses a promise or a value of the wrong type.
- **messaging-plugin** (#678) — Readiness is down while the NATS stream of `streamSubjects` cannot
  be read, and when a Redis Streams application that only publishes lost its connection. A reply
  inbox that cannot open answers 503.
- **multi-tenancy-plugin** (#678) — A failed tenant resolver logs its cause, at `warn` once per
  outage.
- **openapi-plugin** (#678) — When two route patterns share a documented path, the document shows
  the route that answers. `/users/:id?` is documented as `/users/{id}`, with a note that the last
  part is optional.
- **queue-plugin** (#678) — `getJob` on Redis answers `null` for an id that is not a string. SQS
  refuses one queue given twice under different spellings of its URL.
- **resilience-plugin** (#678) — On Cloudflare Workers, a call that throws at once no longer lets
  more than `maxConcurrent` calls through.
- **runtime** (#678) — On Workers, a request whose declared length is over `maxBytes` answers 413.
  On Node, a 413 for a body that was only partly read closes the connection. A Deno WebSocket lost
  without a close frame reports code 1006.
- **runtime, cloudflare-plugin** (#678) — `env` accepts an environment typed as an `interface`.
- **sdk** (#678) — A `retry` policy made from a class keeps its inherited fields.
- **secrets-plugin** (#678) — HTTP 429, AWS `ThrottlingException` and gRPC `RESOURCE_EXHAUSTED`
  count as an outage, so the last value keeps serving. The error for a Vault item without a `value`
  field says so.
- **service-discovery-plugin** (#678) — Consul registration and deregistration end after 2 seconds
  without an answer. A Kubernetes watch that closes at once waits 250 ms before it reconnects.
- **session-plugin** (#678) — A store whose `close` or `isHealthy` is not a function is refused at
  the start.
- **sse-plugin, graphql-plugin** (#678) — Event streams no longer set `Connection: keep-alive`; the
  server answers what the client asked for.
- **sse-plugin, kernel, runtime** (#678) — A stream that ends with an error also ends its connection
  on Node, Deno and Bun. A client that reads too slowly is disconnected, with one warning.
- **storage-plugin** (#678) — The local provider answers 400 for a key with a NUL character or a
  part over 255 bytes, and `putStream` accepts a backslash in a key.
- **validation-plugin** (#678) — A validation message is cut at 500 characters.
- **websocket-plugin** (#678) — A route path matches whatever the letter case of its
  percent-encoding. A failed handler is reported also without a logger.
- **logger-plugin, metrics-plugin, telemetry-plugin** (#678) — The request line, the HTTP metrics
  and the span have the status the client gets: 500 when nothing answered, 499 when the client left
  first and nothing else failed, 101 for an accepted WebSocket upgrade.
- **exceptions, kernel** (#678) — A handler stopped because its client left is logged at `info` with
  499, not as an error. Any other failure is still an error.
- **telemetry-plugin** (#678) — The span of a streamed answer ends with its body and is an error
  when the body broke through no fault of the client. An answer made from a thrown error carries
  `traceparent`. A recorded gRPC error has its name as `exception.type`, not a number.
- **kernel** (#678) — An error of `next()` that comes after its middleware has finished, because it
  did not await `next()`, is logged.
- **common, session-plugin, cloudflare-plugin** (#678) — `ISessionStore.write` gets
  `SessionWriteOptions`, whose `refreshOnly` says that only the lifetime changes. On Workers KV, a
  refresh that a newer write replaces no longer fails its request.
- **audit-plugin** (#678) — A stored record with an unknown or repeated field, or a body that is no
  JSON object, is reported as unreadable.
- **kernel** (#678) — The error of a request that ended without an answer names the request path
  when no route matched and carries the handler's own error as `cause`. A diagnostics record keeps
  the status that was served.
- **kernel** (#678) — An application that never listened logs one line when it stops, and `stop()`
  during a second start waits for a close hook that is registered late.
- **common, kernel, runtime** (#678) — On Node, a `warn` line says when the shutdown limit cut an
  answer off. `IHttpAdapter.close` has the option `onCut` for it.
- **common, kernel, grpc-plugin** (#678) — A gRPC call has its procedure as `ctx.route`, so metrics
  and spans name it instead of `unmatched`. `RpcReply` has the field `procedure` for it.
- **runtime** (#678) — On Node, `ctx.signal.reason` is an `AbortError` when the client leaves; it
  was plain text.
- **grpc-plugin** (#678) — The warning about methods without a handler is logged at the start, not
  with the first request. `gRPC handler failed` lines carry `requestId`.
- **cli** (#678) — The README of a gRPC workspace member says how a `.proto` file reaches a caller.
- **mcp-plugin** (#678) — MCP tools accept named Zod schemas produced by generated modules and
  advertise the create route's result schema.
- **database-plugin** (#678) — A commit that loses its answer with `EHOSTUNREACH` or `ENETUNREACH`
  during a read or write answers 504 with reason `unconfirmed`. Failure to reach the host or network
  before sending answers 503.
- **database-plugin docs** (#678) — Document route validation for repository offsets.
- **storage-plugin docs** (#678) — Document checking for files in incomplete multipart requests.
- **websocket-plugin docs** (#678) — Document how to set idle timeouts and heartbeat intervals.

- **config-plugin** (#678) — References such as `${DB_HOST}` in `.env` are filled in again when Node
  loads the file before the application, as generated Node projects do.
- **cli** (#678) — `setu add openapi` configures Swagger UI CDN assets on Workers.
- **runtime** (#678) — On Deno, `maxConnections` counts only accepted connections, and a handshake
  must use GET.
- **runtime, websocket-plugin, cli** (#674) — The optional `ws` package starts at `^8.23.4`, which
  fixes GHSA-rx28-c24h-x234, GHSA-w7p6-25gg-jppr, GHSA-8862-65x6-997w and GHSA-25qv-j4h4-x525. Not
  breaking: 8.23 has the same API ([upgrade step](docs/upgrading.md#upgrade-ws-to-8234-or-later)).
- **common, kernel, runtime** (#674) — During `stop()`, an answer that is still being sent gets what
  is left of `drainTimeoutMs` to finish; before, its connection was closed after 1 second. On Deno
  no extra time is given while a stream is open.
- **di-plugin** (#674) — The start check visits a dependency shared by many services once; its time
  no longer doubles with every shared layer.
- **runtime** (#674) — `randomBytes` accepts any length, a custom resolver of `createGuardedFetch`
  that answers something other than a list of addresses fails its own request with a clear error,
  and the published types compile without `skipLibCheck`. The new type `DenoFile` is what
  `DenoHost.open()` returns.
- **decorator-plugin** (#674) — Without `DiPlugin`, a service listed before the one it needs is
  refused with the order that works, and a circle of services is named.
- **session-plugin** (#674) — A session is tied to its tenant only when it holds application data,
  and `csrf.signInPage` also answers for a new anonymous session.
- **idempotency-plugin** (#674) — A repeat whose body was not stored says so with
  `Idempotent-Body-Omitted: true`. Multipart forms are compared by fields and files, form tokens are
  left out, and `key: { bodyField }` reads forms.
- **idempotency-plugin** (#674) — The in-progress `409` and the reused-key `422` have problem types
  of their own, `idempotency-key-in-use` and `idempotency-key-reused`, and the `409` carries
  `Retry-After`.
- **multi-tenancy-plugin, http-security-plugin** (#674) — The subdomain resolver reads the public
  host when `trustForwardedHost` is on.
- **database-plugin** (#674) — A tenant repository's `find` answers a filter that is not a plain
  equality map with `400`.
- **cli** (#674) — `setu add idempotency --store redis` takes the namespace from the project name.
- **cli** (#674) — `setu add session` and `setu add multi-tenancy` print the first options to
  consider.
- **validation-plugin** (#674) — A query or form field declared as a list accepts one value,
  `validateHeaders` finds a header in any case, and a body nested too deeply answers `400`.
- **openapi-plugin** (#674) — A body schema that is optional or has a default is documented as an
  optional request body.
- **sdk** (#674) — An event that `createSseClient` cannot read, or one over 10,485,760 characters,
  is reported through `onError` and skipped; the next events arrive.
- **decorator-plugin** (#674) — A controller method that returns nothing answers an empty body
  without a JSON media type.
- **cli** (#674) — A generated module documents its `404`, and the form of a generated page cannot
  be edited while it is being sent.
- **validation-plugin, exceptions, openapi-plugin** (#674) — The READMEs name the install command.
- **static-plugin, react-router-plugin, common** (#675) — `Accept-Encoding` weights decide between
  Brotli, gzip and the plain file, and a failed `If-Match` or `If-Unmodified-Since` answers 412.
- **storage-plugin** (#675) — A folder in local storage answers as a missing file, and local
  downloads are streamed.
- **storage-plugin** (#675) — A download that stops arriving ends with an error after
  `requestTimeoutMs`, on S3, B2 and Azure as on GCS.
- **storage-plugin** (#675) — The memory provider stores and returns copies, and `%22` in an
  upload's file name is a double quote again.
- **mail-plugin** (#675) — `html` and `text` that are not strings are refused, and so is a template
  variable whose value is a function.
- **common, static-plugin, react-router-plugin** (#675) — A 412 or 416 for a file is sent with
  `Cache-Control: no-store`.
- **mail-plugin** (#675) — A mail server that refuses the connection on every address answers 503.
- **cloudflare-plugin** (#675) — `R2Storage.putStream` stores a request body that states its
  `Content-Length`.
- **cloudflare-plugin** (#675) — `KvSessionStore` tries a write once more when KV refuses a second
  write to a key within a second.
- **cloudflare-plugin** (#675) — `D1Adapter` leaves a field that is `undefined` out of a write.
- **cloudflare-plugin** (#675) — `WorkersBroker.subscribe()` works in module scope.
- **cloudflare-plugin** (#675) — Every `WorkersBroker.request()` opens and closes its own reply
  inbox, so calls after the first one get their answer too.
- **database-plugin** (#675) — A Drizzle transaction over a D1 binding is refused with an error that
  names `D1Adapter`.
- **graphql-plugin** (#675) — A subscription takes the next event only when the client has room,
  over SSE and WebSocket. A stop ends the streams and releases every source before databases close.
- **graphql-plugin** (#675) — `ctx.user` is the user of the upgrade request over WebSocket, and
  invalid `variables`, `extensions` or `operationName` are refused on every transport.
- **websocket-plugin** (#675) — Messages wait until an asynchronous `onOpen` has finished, and none
  is handled after `conn.close()`.
- **websocket-plugin** (#675) — A closed connection no longer joins a room, and an outage of a Redis
  or messaging backplane logs one line when it starts and one when it ends.
- **websocket-plugin, runtime** (#675) — A handshake that fails after it was accepted gives its
  `maxConnections` place back.
- **websocket-plugin, runtime** (#675) — `close()` closes the connection for every code and reason:
  an unsendable code becomes `1000`, and the reason is cut to 123 bytes.
- **sse-plugin** (#675) — `lastEventId` is decoded from UTF-8, and a backplane outage logs one line
  when it starts and one when it ends.
- **mcp-plugin** (#676) — When a call succeeds with another result than the tool declares, the model
  is told that it succeeded and must not be repeated; it read as a failure. The same holds for a
  result that is too large or cannot be delivered.
- **vector-store-plugin** (#676) — pgvector finds the right matches when tenants share a table. Up
  to `exactSearchLimit` fitting records are compared one by one; above it, the index collects more
  candidates.
- **vector-store-plugin** (#676) — Several replicas can start at once with pgvector's
  `ensure: 'create'`, and two upserts of the same records no longer deadlock.
- **vector-store-plugin, cloudflare-plugin** (#676) — `minScore: 1` finds a vector of the same
  direction in every store, although scores are rounded.
- **vector-store-plugin** (#676) — The error of a failed pgvector statement carries no values of the
  statement.
- **feature-flags-plugin** (#676) — One edited LaunchDarkly flag falls back alone until its refill;
  the other flags keep their values. Collected events are sent before the client closes.
- **config-plugin** (#676) — A schema or section failure names up to ten settings with their codes
  and never a value, and sections see values a schema dropped.
- **messaging-plugin** (#673) — `JetStreamUnavailableError` no longer blames a missing JetStream
  when the NATS connection is reconnecting, draining or closed.
- **auth-plugin** (#673) — `verify()` rejects a token that is not text as malformed, and `decode()`
  returns `null` for it.
- **resilience-plugin, sdk** (#673) — While a half-open trial runs, other calls are refused until it
  is older than `resetTimeoutMs` (`windowMs` when that is 0); then the next call becomes the new
  trial. A replaced trial that succeeds closes a breaker that is still half-open.
- **resilience-plugin** (#673) — A queued bulkhead call that is admitted continues after its
  response, through the runtime's `waitUntil`.
- **resilience-plugin** (#673) — Off Cloudflare Workers, a bulkhead never runs more calls than
  `maxConcurrent`; a freed slot goes straight to the next waiting call.
- **resilience-plugin, database-plugin** (#673) — On Cloudflare Workers, a call waiting for a
  bulkhead slot, and a request waiting for a tenant database that is being opened, wait for it as on
  other runtimes instead of ending with an error. The wait for a database lasts at most
  `acquireTimeoutMs`, then the request gets a 503.
- **service-discovery-plugin** (#673) — On Cloudflare Workers, a request no longer waits for another
  request's lookup, and an older answer does not replace a newer one.
- **cloudflare-plugin** (#673) — On Workers, a request no longer waits for a reply inbox that
  another request opens.
- **database-plugin** (#673) — The per-tenant database pool frees a slot once its work ends, also
  when the request ended first.
- **database-plugin** (#673) — On Cloudflare Workers, a Cosmos request no longer waits for another
  request's partition key read.
- **vector-store-plugin** (#673) — On Cloudflare Workers, each versioned Qdrant write reads the
  server version for itself until the answer "new enough" is held.
- **cache-plugin** (#673) — On Cloudflare Workers, cache work that follows a transaction runs in
  order within each request, and no longer waits for the work of another request.
- **database-plugin** (#673) — The DynamoDB `endpoint` accepts an `http://` address on any host,
  such as `http://dynamodb-local:8000` in Docker Compose. Plain `http://` is not encrypted.
- **database-plugin** (#673) — mysql2's query timeout (`PROTOCOL_SEQUENCE_TIMEOUT`) answers `504`
  instead of `500`.
- **database-plugin** (#673) — Errors that name a field of a query show at most a short, escaped
  form of it.
- **auth-plugin** (#673) — An issuer's keys still refresh while reading its discovery document
  fails. An outage is logged as one warning.
- **auth-plugin** (#673) — `keySet.maxStaleMs` limits how long a held discovery document is used on
  every runtime.
- **auth-plugin** (#673) — `TotpService`, `PasswordHasher`, `RefreshTokenService` and the stores
  that take a `runtime` name a missing or incomplete one when created, not at first use.
- **common, session-plugin** (#673) — `createPathMatcher` and `csrf.exclude` accept a frozen
  `RegExp` and leave the `lastIndex` of yours as it is.
- **queue-plugin, messaging-plugin** (#673) — A Redis connection error after the queue or broker
  disconnects goes to the log, not to the console.
- **common, queue, cache, scheduler, messaging** (#673) — Connecting again with a client from
  `fromNodeRedis` that the plugin already closed is refused instead of appearing to work.
- **multi-tenancy, auth** (#673) — A tenant or grant lookup slower than its cache lifetime no longer
  pushes a current entry out of a full cache.
- **cli** (#673) — On Deno, `setu client` and plugin commands start a project that logs with pino.
  They failed with "PinoLogger requires Pino" although it was installed.
- **sdk** (#673) — A generated client compiles when a property name holds U+2E2F. That and other
  invisible or special characters are written as `\uXXXX`.
- **exceptions, logger-plugin, session-plugin and other packages** (#671) — A registered logger that
  throws or rejects no longer fails a request, stops `start()` or ends the process through the lines
  a package writes itself. `audit.log()` still reports a failed audit record.
- **common, auth, notification, multi-tenancy** (#671) — On Cloudflare Workers, issuer keys, role
  grants, health probes, FCM tokens and tenant lookups no longer wait for a call that another
  request started.
- **auth-plugin** (#671) — On Cloudflare Workers, issuer key and discovery refreshes are handed to
  the runtime's `waitUntil`.
- **cli** (#671) — A generated Worker's startup can finish after the request that began it, and a
  request that cannot wait for it lets the next one start the application again. Not breaking: an
  existing project keeps its file
  ([upgrade step](docs/upgrading.md#let-a-workers-startup-finish-with-waituntil)).
- **common, static-plugin, react-router-plugin** (#669) — An `Accept-Encoding` quality of `0.`
  refuses that encoding, as `0` does.
- **kernel** (#669) — An empty path in a group with an empty prefix is listed as `/`.
- **sdk** (#669) — A realtime client answers a heartbeat, and takes the reply to a `request`, while
  an earlier frame is still being read.
- **messaging-plugin** (#669) — On Redis Streams a message is not delivered again before its
  `consumerRetry` delay when another process handled it meanwhile, nor twice when its group is
  created again while it waits for its batch.
- **messaging-plugin** (#669) — A Redis consumer group that is created again reads from its old
  place, also when the first try fails, and no longer counts as unreachable when only the expiry of
  a reply inbox could not be set.
- **messaging-plugin** (#669) — A built-in broker closes a connection it made that opens after the
  stop, and rejects a `subscribe` that is still opening when its kind of subscription stops.
- **messaging-plugin** (#669) — A NATS handler that waits for a reply while the broker disconnects
  still receives it.
- **messaging-plugin** (#669) — A RabbitMQ connection attempt that is not complete after 10 seconds
  fails, and a connection that opens after the limit is closed at once.
- **messaging-plugin** (#669) — On Redis Streams, NATS, Pub/Sub and Service Bus, a `connect()` that
  a `disconnect()` overtakes closes the connection it made and rejects. On Redis Streams, a
  handler's first request during a `disconnect()` still gets its reply.
- **messaging-plugin** (#669) — A NATS `subscribe` or `respond` whose consumer is deleted creates it
  again. Long handlers then follow the `ack_wait` of the consumer that exists. Kafka compresses a
  dead-letter copy first when its key or headers are large.
- **messaging-plugin** (#669) — A custom broker whose `drain()` fails is logged also with
  `drainTimeoutMs: 0`.
- **messaging-plugin** (#669) — A stop no longer waits without a limit when Redis or RabbitMQ does
  not answer a reply inbox that is still opening.
- **messaging-plugin** (#669) — A custom broker that is connected again is drained at each stop.
- **common** (#669) — `toBackendFault` answers `BackendOutcomeUnknownError` (504) for a command that
  node-redis drops in `destroy()`, and `isConnectionFault` recognises it, so the Redis cache and
  rate-limit stores answer `503`.
- **common, database-plugin** (#671) — A `503` or `504` error keeps the `{ retryable: false }` hint
  of the driver error it wraps.
- **common** (#671) — `toBackendFault` answers `504` for `EHOSTUNREACH` and `ENETUNREACH` on a read
  or a write.
- **database-plugin** (#671) — Prisma receives the `toJSON()` answers that were checked, and each
  `toJSON()` is called once for a write.
- **database-plugin** (#671) — JSON nested deeper than MySQL's 100 levels answers `400`.
- **database-plugin** (#671) — The memory adapter sorts class instances that convert to numbers
  before those that convert to text, whatever order they were stored in.
- **common, database-plugin, cloudflare-plugin** (#667) — `findPage` pages through a sort by a
  true/false column. D1 refuses a cursor that holds a boolean with `InvalidCursorError`.
- **database-plugin** (#667) — The memory adapter sorts class instances without text after text, and
  a transaction treats list keys as it treats plain-object keys.
- **database-plugin** (#667) — The memory adapter sorts bytes by their bytes, and the error for an
  unknown field lists at most 20 known columns.
- **database-plugin** (#667) — The Prisma adapter takes an object as a decimal only when it has the
  shape Prisma 7 checks for.
- **cli** (#666) — `setu add database` for SQLite in a workspace member records the database files
  in the member's `deploy.dockerignore`, so the Bun and Deno images no longer copy them. A file that
  a loaded dotenv file names is listed too. Not breaking: a member keeps its ignore files until the
  command runs again
  ([upgrade step](docs/upgrading.md#keep-a-members-sqlite-files-out-of-its-image-with-deploydockerignore)).
- **cli** (#666) — Commands that write keys and secrets use `envFilePath` only where
  `setu.config.ts` writes it out in the one call that loads it. For anything else, such as
  `'.env.' + name` or plugins from another module, no secret goes to a file the application does not
  load.
- **messaging-plugin** (#672) — A NATS connection attempt that gets no answer closes its socket, so
  the process can exit.
- **messaging-plugin** (#672) — A request on NATS, Pub/Sub or Kafka answers `503` instead of `500`
  when its reply inbox does not open in time. The request was not sent.
- **messaging-plugin** (#672) — A NATS message with very large headers is dead-lettered with fewer
  headers.
- **messaging-plugin** (#672) — An unreadable NATS `url` and a missing JetStream permission each get
  an error that names the problem.
- **messaging-plugin** (#671) — A stop ends a Redis Streams reply inbox at once and deletes its
  stream, whatever `blockSizeMs` is.
- **messaging-plugin** (#671) — On NATS, Pub/Sub and Kafka a reply inbox has a limited time to open,
  after which the next request opens a new one. A stop waits at most 5 seconds for it, 10 on Kafka.
- **messaging-plugin** (#671) — A Kafka client whose connect fails is disconnected, so the process
  can end.
- **queue, cache, scheduler** (#671) — A Redis `connect()` that a `disconnect()` overtakes rejects
  with an error that says so, instead of reporting a connection. A `RedisQueue.requeue()` it
  overtakes rejects with `RedisQueue is not connected`.
- **cloudflare-plugin** (#671) — `cacheApiMiddleware` stores nothing for a request that arrives
  inside a database transaction, and says so once.
- **react-router-plugin, auth-plugin** (#671) — A redirect that middleware, a page policy or
  `requireAuth({ signInPage })` answers now also works for a link click and a form sent by React
  Router's client; before, the visitor saw an error page.
- **react-router-plugin** (#671) — A file in `public/` answers under the plugin's `basename`, and a
  production start warns when the build still loads its files from `/`.
- **react-router-plugin** (#671) — A page response without a body no longer states a content type,
  or a length of 0 for `HEAD`, that it was not given.
- **cli** (#671) — `setu add mail` and `setu add vector-store` name the variables they did not write
  to a dotenv file, and why. `setu add database` with Drizzle or Prisma says so when it creates the
  tool's config and cannot tell which dotenv file the application loads.
- **cli** (#673) — `setu add` names a connection variable or API key whose line in the dotenv file
  is empty or commented out, and leaves the line as it is. Mail settings with a default, such as
  `SMTP_HOST`, are not named.
- **cli** (#673) — `setu add` and `setu credentials init` print the `git rm --cached` hint for a
  generated secret's dotenv file that existed before the run, also when `.gitignore` already lists
  it.
- **cli** (#673) — When listing a dotenv file, a SQLite file or `drizzle/`, the CLI reads
  `.gitignore` and `.prettierignore` as Git does: a line with a leading space or a trailing tab does
  not count.
- **cli** (#671) — `setu add` and `setu credentials init` do not write a secret into a dotenv file
  that a nested `.gitignore` brings back into Git (`!app.env`); they name that file and the variable
  to set. A usable secret already there is kept.
- **cli** (#671) — Generated tests stop when `DATABASE_URL` in `.env.test` is blank or is a
  PostgreSQL address without a database name, which the driver would fill in from elsewhere.
- **cli** (#671) — `setu add database` lists a SQLite file in the ignore files when its address is
  an absolute path inside the project or is written `FILE:`.
- **cli** (#671) — `setu adopt` names a nested `.env.test` that has to be moved by hand.
- **cli** (#671) — A project file that takes the parser longer than 5 seconds no longer holds a
  command: `setu check` reports it as `setu.E012`, or `setu.E018` for a page, and commands that plan
  edits from the parsed file, such as `setu add`, `setu sync` and `setu generate`, stop first.
- **cli** (#671) — On `SIGTERM`, a new full-stack project's `dev.ts` lets the application stop and
  exits 0; Vite ended the process first. Not breaking: an existing project keeps its file
  ([upgrade step](docs/upgrading.md#let-devts-finish-its-shutdown-on-sigterm)).
- **cli** (#671) — On Node, the entry files of a new project call `flushOutput`, which waits up to 2
  seconds for stdout before they exit, so a slow log reader still gets the last lines
  ([upgrade step](docs/upgrading.md#keep-the-last-log-lines-on-node-with-flushoutput)).
- **cli** (#671) — The README of a full-stack workspace member explains `DEV_HOST` and
  `server.allowedHosts`, as a standalone project's does.
- **session-plugin** (#674) — A stored session keeps its tenant when overlapping requests for
  different tenants save it; the later request's changes are not saved. A request without a tenant
  saves its changes and keeps the stored tenant.
- **session-plugin** (#669) — A sign-out whose cookie names an id already replaced also ends the
  session it was replaced with, up to 16 `regenerate()` calls later, when the request commits its
  session, or throws after `clear()` and `regenerate()`.
- **session-plugin** (#669) — A sign-out, or a `regenerate()` whose delete of the old session fails,
  still attempts its remaining steps, then throws the first error.
- **session-plugin** (#669) — `regenerate()` is refused when the session was signed out after
  another `regenerate()` had renewed it.
- **cache-plugin, cloudflare-plugin** (#669) — `cacheMiddleware` and `cacheApiMiddleware` store no
  response to a request whose authentication could not be checked.
- **common, cache, queue, scheduler, idempotency, auth, realtime-backplane** (#669) — Closing a
  Redis client waits at most 5 seconds for the answer to QUIT and then disconnects it, so a stop no
  longer hangs on a server that does not answer. The backplane also waits at most 5 seconds for
  UNSUBSCRIBE. `closeOwnedRedisClient` takes another `timeoutMs` and `timing`.
- **queue-plugin** (#669) — A Redis queue built from a `url` no longer counts as connected after a
  close that failed, so it can connect again.
- **auth-plugin** (#669) — `RedisRateLimitStore.disconnect()` also closes a client whose first
  connection is still being opened.
- **multi-tenancy-plugin** (#663) — A response names the header its tenant was read from in `Vary`,
  so a shared cache can keep tenants apart.
- **secrets-plugin** (#663) — A read that overlaps a rotation no longer puts the old secret back in
  the cache.
- **queue-plugin** (#669) — Each due time of a recurring job adds one job across replicas, a stored
  job that cannot be read is moved to the dead set and the other jobs run, and delays are whole
  milliseconds.
- **queue-plugin, common** (#669) — `getJob` reads `waiting` for a delayed job whose time has come.
- **scheduler-plugin** (#669) — A delayed job is not claimed twice by one scheduler process.
- **queue-plugin** (#669) — A RabbitMQ connection attempt that reaches its 10-second limit closes
  its socket.
- **queue-plugin** (#669) — A refused RabbitMQ retry or dead letter is tried again and never runs
  past `maxAttempts`.
- **database-plugin** (#661) — On Prisma, `gt`, `gte`, `lt` and `lte` on a JSON field take text or a
  number; `null` and a boolean are refused with `InvalidFieldValueError` (400).
- **database-plugin** (#661) — On Prisma, `findById` refuses a `String`, `Int` or `BigInt` key of
  the wrong type or range before the lookup, with `InvalidFieldValueError` (400). `create` sends the
  own fields of its data.
- **database-plugin** (#661) — On Drizzle, `where: { field: null }` matches the rows whose field is
  null (`IS NULL`); it matched none.
- **database-plugin** (#661) — The memory adapter matches a `Date` by its instant in `where`, `eq`
  and `in`, and sorts numbers before text in a field that holds both, so `findPage` returns every
  row once. Plain objects and lists come after text and are not sorted among themselves.
- **cli** (#660) — `handleError` in `entry.server.tsx` no longer logs a thrown route error below
  500, such as a 403, as a failure; one of 500 or above is logged with its status and status text.
  Not breaking: an existing project keeps its files
  ([upgrade step](docs/upgrading.md#handleerror-logs-route-errors-of-500-and-above)).
- **cli** (#660) — The generated page test looks for the record it created, by a unique value,
  instead of the first list item, so records left by earlier runs no longer make it pass or fail.
- **cli** (#666) — `test` and `test:e2e` of a full-stack Workers project run one test file at a
  time, so one file's build no longer deletes what another reads. Not breaking: an existing project
  keeps its scripts
  ([upgrade step](docs/upgrading.md#full-stack-workers-test-and-teste2e-run-one-file-at-a-time)).
- **cli** (#666) — Generated tests stop when `DATABASE_URL` in `.env.test` refers to another
  variable, such as `${DB_NAME}`, because the application could then open a different database.
- **cli** (#659) — `setu add` no longer writes a `setu.config.ts` that does not parse when it merges
  options into a plugin call that holds a comment.
- **telemetry-plugin, metrics-plugin** (M152c, #655) — The optional OpenTelemetry peers accept the
  versions `@google-cloud/bigtable` 6 and `@sentry/node` 10 bring, so `npm install` no longer fails
  when they are installed together or after a plugin; exporting with a 1.x SDK is refused at start
  by name. Not breaking: the version ranges only got wider
  ([upgrade step](docs/upgrading.md#add-telemetry-plugin-or-metrics-plugin-beside-an-existing-bigtable-or-sentry)).
- **metrics-plugin** (M152c, #655) — The built-in HTTP metrics carry exemplars.
- **websocket-plugin** (M152c, #655) — A failing handler on a route or gateway without `onError` is
  logged.
- **grpc-plugin** (M152c, #655) — A unary call that cannot connect to an instance is tried once
  more, on another pick.
- **runtime, grpc-plugin** (M152c, #655) — A logger whose method rejects no longer ends the process
  when a request is refused before routing, a WebSocket handshake fails or a gRPC handler fails.
- **runtime** (M152c, #655) — While the application drains, Node and Bun close a kept-alive HTTP/1.1
  connection with its next response, and Deno asks the client to, so the client stops collecting
  503s.
- **runtime** (M152c, #655) — On Deno a path character that `URL` encodes, such as `{` or `é`, reads
  encoded in `ctx.request.path`, as on Bun.
- **openapi-plugin** (M152c, #655) — A document no longer holds a `$ref` to `#` when a schema that
  refers to itself is reached through a list or a second schema.
- **openapi-plugin** (M152c, #655) — A path parameter declared as a plain `z.any()` or `z.unknown()`
  is documented as a string.
- **openapi-plugin** (M152c, #655) — An object schema given as `params`, `query`, `headers` or an
  upload body keeps its fields in the document when it is a copy with an id of its own.
- **openapi-plugin** (M152c, #655) — An intersection given as `params`, `query`, `headers` or an
  upload body lists its fields also when it, or a part, has an id, a description or a refinement.
  What cannot be merged is left out and reported through `onWarning`.
- **decorator-plugin** (M152c, #655) — The handler of a `@Subscription` definition is called on the
  definition, so a class instance can read its own fields.
- **openapi-plugin** (M152c, #655) — A `formFile()` field keeps its title, examples and other
  annotations.
- **kernel** (M152c, #655) — The start warning about response schemas that cannot be enforced leaves
  out responses that declare no schema.
- **static-plugin** (M152c, #655) — A 404, and the 400 for a path that cannot be decoded, carry the
  configured error body instead of an empty one.
- **static-plugin** (M152c, #655) — A file whose real path cannot be resolved is treated as missing
  instead of being served without the check that it stays inside `root`.
- **telemetry-plugin** (M152c, #655) — On Workers a request's spans are exported before the
  invocation ends, given `RuntimePlugin({ waitUntil })`.
- **sdk** (M152c, #655) — `generateOpenApiClient` refuses an operation whose parameters or body
  would share an argument name, instead of writing a client that does not compile.
- **database-plugin** (M152a, #654) — A stored value that does not decrypt names its row:
  `FieldDecryptionError` has `key`, the row's primary key, which the logged message includes.
- **database-plugin** (M152a, #654) — The logged `DatabaseUnavailableError` says whether the
  connection pool was full or the database could not be reached; both read alike before.
- **database-plugin** (M152a, #654) — Under column isolation a write compares the tenant exactly, so
  tenant `Acme` can no longer change or delete rows of `acme` on a column that ignores case.
- **database-plugin** (M152a, #654) — The tenant data store refuses a tenant id with an unpaired
  surrogate (404 `TenantIdRefusedError`), which a database stores as another tenant's id. The
  database notification store refuses a recipient that holds one with a `TypeError`.
- **database-plugin, auth-plugin** (M152a, #654) — A logger that throws or rejects no longer fails a
  repository call or ends the process through the lines of `DatabasePlugin`, the tenant pool and the
  account flows.
- **database-plugin** (M152a, #654) — A memory-adapter transaction writes only the columns it set,
  so it no longer undoes another request's change to another column of the row.
- **database-plugin** (M152a, #654) — A memory-adapter transaction sees the row it created, not one
  that another request stored under the same key meanwhile; the commit still refuses the duplicate.
- **database-plugin** (M152a, #654) — With schema or database isolation, updating an unknown id
  answers `null`, as column isolation does, instead of throwing.
- **database-plugin** (M152a, #654) — A Cosmos DB 404 with a non-zero substatus, such as a missing
  container (1003), throws on every call, instead of reading as a missing record.
- **database-plugin** (M152a, #654) — A value MySQL refuses as truncated data (1265), such as an
  unknown `ENUM` value, answers 400 through Prisma too.
- **database-plugin** (M152a, #654) — On MySQL through Drizzle, `update()` returns the row's newest
  committed values also when another transaction changed it first.
- **database-plugin** (M152a, #654) — A waiting tenant is served in order of arrival, and one stuck
  `onClose` no longer blocks new tenants while another idle service can be closed.
- **auth-plugin** (M152a, #654) — Each authentication-event listener has its own queue, so a slow or
  hung one no longer makes the audit trail lose sign-ins, and events are not skipped after a
  timeout.
- **auth-plugin** (M152a, #654) — `MemoryRefreshTokenStore.revokeFamily()` reads only its own
  family, so a logout or a replayed token no longer blocks the process while a large store is
  scanned.
- **messaging-plugin, queue-plugin** (M152b, #652) — RabbitMQ publishes no longer wait on packet
  batching or declare the exchange with every message.
- **messaging-plugin** (M152b, #652) — A service that only consumes from Service Bus reports ready
  again after an outage, without a delivery.
- **messaging-plugin** (M152b, #652) — `ServiceBusBroker` refuses `subscribe` and `subscribeBatch`
  once `disconnect()` has begun, and a `subscribeBatch` that fails deletes the `fanOut` subscription
  it created.
- **messaging-plugin** (M152b, #652) — A logger that throws or rejects no longer stops a broker's
  dead-lettering, recovery or shutdown, or ends the process. This covers a logger registered or
  passed in by hand.
- **cache-plugin** (M152b, #652) — A logger that throws or rejects no longer stops `CachePlugin`
  from starting or ends the process.
- **audit-plugin** (M152b, #652) — With `storage: 'log'`, the warning about a sign-in record that
  could not be written also goes to standard error, or the log channel on Workers.
- **messaging-plugin** (M152b, #652) — `RedisStreamsBroker.disconnect()` always ends closed, so the
  broker can connect again after a `QUIT` that failed. The failure is still thrown.
- **sse-plugin, cloudflare-plugin** (M152b, #652) — On Workers each SSE stream has its own link to
  the hub, so streams keep receiving frames from other isolates and a publish no longer hangs.
- **sse-plugin** (M152b, #652) — Refused backplane messages are logged at most once a minute, with a
  count.
- **common** (M152b, #652) — `toBackendFault` recognises a refused or lost connection of Deno's
  `fetch`, so an outage there answers `503` or `504`.
- **queue-plugin** (M152b, #652) — A worker takes the next job as soon as a slot is free, instead of
  one job per poll interval.
- **queue-plugin** (M152b, #652) — An SQS job stopped by a shutdown keeps its attempt, which needs
  `sqs:SendMessage` on the queue. Not breaking: without it, a stopped job spends an attempt, as
  before ([upgrade step](docs/upgrading.md#grant-an-sqs-consumer-sqssendmessage-on-its-own-queue)).
  An unreadable redrive policy is read again.
- **queue-plugin** (M152b, #652) — On SQS and RabbitMQ, two messages with one job id settle apart.
  The first was refused with `StaleClaimError` and delivered again.
- **queue-plugin** (M152b, #652) — With `requestTimeoutMs: 0`, a shutdown no longer waits forever
  for SQS to answer about an unreadable message: each call ends after 10 seconds.
- **queue-plugin** (M152b, #652) — `RabbitMqQueue` waits at most 5 seconds for each close at
  shutdown and before a reconnect, then ends a connection it opened. A lost connection could hold
  both forever. A `connect()` that a `disconnect()` overtakes now rejects.
- **queue-plugin** (M152b, #652) — A user name and password in an SQS queue URL no longer reach the
  AWS SDK, which could print them.
- **queue-plugin** (M152b, #652) — `MemoryQueue.getDeadLetters` no longer stores an entry for a name
  it does not know.
- **queue-plugin** (M152b, #652) — Redis runs jobs added in the same millisecond in order, and the
  memory queue stays fast with a large backlog.
- **storage-plugin** (M152b, #652) — A connection lost during an Azure download answers `503`, and
  an unclassified storage failure names the backend's status and code in the log.
- **mail-plugin** (M152b, #652) — The SMTP health probe tries the host's other addresses, as a send
  does.
- **cli** (#650) — The refusal for a Deno project importing the framework from JSR says to import
  the same version from npm with `nodeModulesDir: "auto"`, instead of sending every such project to
  the 0.9.0 upgrade step.
- **runtime** (#650) — The Node adapter's and worker port's types also check under Deno's Node
  types, which JSR's publish-time type check uses.
- **kernel** (#646) — Finished requests are freed by V8's quick garbage collections again, as in
  0.13.0. In 0.14.0 and 0.14.1 they were not, which cost about 12% of the requests a second on a
  route with no database and about 4% on a 20-row database page.
- **cli and 22 more packages** (#644) — `@since` names 0.14.1, not 0.14.0, in the packages whose
  0.14.0 never reached npm. `setu sync` updates that one comment in a workspace member's
  `src/transport/index.ts`.
- **cli** (#643) — `setu.E005` also counts an artifact's own export, default export or namespace
  imported from its file and used under any name, including through re-exports; a helper imported by
  name does not.
- **cli** (#648) — The agent brief's corrections and plugin rules count a package the project's
  starter provides, so it no longer names `setu add cache` for a cache the project has; validation,
  auth and storage code says to run `setu add` first when undeclared. On Workers the cache
  correction shows `CloudflarePlugin`, because `setu add cache` is refused there.
- **cli, cloudflare-plugin** (#648) — The reply inbox's Durable Object migration uses
  `new_sqlite_classes`, in the microservice Workers scaffold, the cloudflare README and the example
  app, which the Workers Free plan accepts; a Worker already deployed keeps its `new_classes` entry.
- **cloudflare-plugin** (#648) — The Workers queue's "job exhausted its attempts" and "job
  discarded" warnings name the error, as the retry warning does.
- **cli** (#648) — A Node or Bun workspace root declares `@setu-ts/cli`, so its `build` and `deploy`
  scripts find `setu` before the first member exists.
- **cli** (#648) — `setu add` help, refusals and prompt list `custom` for `--broker` and `messaging`
  for `--backplane`, which the prompt offers only with a message broker; `setu new` lists and
  accepts neither.
- **cli** (#648) — `setu new --agents --dry-run`, with or without `--example`, lists the `AGENTS.md`
  the real run writes.
- **cli** (#648) — A valued flag given an empty token (`--dir ''`) is a missing value, refused like
  `--dir=`, instead of handing the command the empty string.
- **database-plugin** (#648) — A lost-connection `504` (`database-connection-lost`) now says the
  connection closed, instead of the timeout's detail.
- **cli** (#648) — `setu sync`'s "rewriting it removes" warning prints each removed comment as the
  file writes it, one line per source line, instead of one escaped line.
- **cli** (#648) — `setu add database --type drizzle` and `--type prisma` say the client goes in its
  own module that `setu.config.ts` imports.
- **cli** (#648) — `setu generate module` prints `add testing` when the tests it writes import
  `@setu-ts/testing` and the project lacks it.
- **cli** (#648) — The `test/support/pages.ts` a full-stack page module writes passes the type check
  on Deno.
- **cli** (#648) — The Deno image no longer ships the Setu CLI, esbuild and Prettier.
- **cli** (#648) — The next commands `setu generate --dir <path>` suggests carry the folder, so they
  run against the same project; a printed check finding still says plain `setu sync`.
- **cli** (#638) — `setu.E005` no longer counts an artifact named only in a comment, an import or a
  type position as registered by hand; a string, an object key or a use through an import alias
  still counts.
- **cli** (#638) — `setu.E006` follows an import alias: `rm(app.router, app.services)` after
  `import { registerModules as rm }` wires the module barrel.
- **cli** (#638) — `setu.W001` names the literal rewrite when `Object` stopped classification.
- **database-plugin** (#639) — The `NO_BACKSLASH_ESCAPES` refusal names mysql2 before 3.25.0
  (GHSA-f763-mv98-7rv9) as the driver that ends a literal; the refusal still holds on every version.
- **messaging-plugin** (#648) — RabbitMQ logs every failed delivery when it fails, with its attempt
  number when retries are on, and a failed batch once; before, a retried message stayed silent until
  it was dead-lettered.
- **messaging-plugin** (#648) — A request handler that throws is logged in the responder's own
  process, with its topic.
- **messaging-plugin** (#648) — A RabbitMQ publish on a closed channel or connection answers `503`
  when nothing was sent and `504` when the message may be stored, instead of a masked `500`; a
  publish the broker refuses answers `504` too.
- **messaging-plugin** (#648) — A refused Service Bus connection counts as an outage when the SDK
  reports it as `GeneralError`.
- **runtime** (#648) — On Node, a request refused before routing (an encoded dot segment or a
  backslash in the path) answers a problem `400` and logs a warning, instead of an empty, silent
  `400`.
- **sdk** (#648) — A request the guarded fetch refuses is never retried, and counts as a
  circuit-breaker failure only when the origin answered a 5xx.
- **runtime** (#648) — An `OutboundRequestRefusedError` for a response over the size cap always
  carries the server's `status`, not only when the length was declared.
- **exceptions** (#648) — The log line of an error served below 500 carries its cause without
  stacks; at 500 and above the stacks stay.
- **cloudflare-plugin** (#648) — On D1, an empty create, a write of more than 100 values and a
  create without its key inside a transaction answer `400` instead of a masked `500`.
- **openapi-plugin** (#648) — A `.describe()` or `.meta()` copy of a component schema keeps its own
  description and flags beside the `$ref`, wherever it is used.
- **cli** (#648) — `setu new --example` prints the setup, `.env` and demo steps the chosen example
  needs.
- **cli** (#648) — A mistyped command with a flag suggests the command, and a mistyped `--example`
  the nearest example; an unknown or excluded example exits `2`.
- **kernel** (#648) — The raw-`#` route refusal names `%23` as the way to write a literal hash.
- **cli** (#648) — `setu check --strict` labels a warning it counts as an error `error`, as `--json`
  does.
- **decorator-plugin, common** (#648) — The `@SubscribeBatch` refusal for a broker without
  `subscribeBatch` names the class, method and topic.
- **database-plugin** (#648) — On Drizzle with MySQL, a wrong-type value (MySQL 1366 or 1265)
  answers `400` `invalid-field-value` instead of `500`.
- **database-plugin** (#648) — MySQL's wrong-type (1366) and duplicate-entry (1062) errors no longer
  put the submitted value in the log, and neither do Prisma's `P2010` and `P2039` errors that embed
  them or a PostgreSQL data exception.
- **database-plugin** (#648) — MySQL's truncated-value (1292, `ER_TRUNCATED_WRONG_VALUE`) and
  wrong-value (1525, `ER_WRONG_VALUE`, a non-date value in a date filter) errors answer `400`
  `invalid-field-value` on repository calls, and their quoted values stay out of the log.
- **database-plugin** (#648) — MySQL 1366, 1292 and 1525 (`ER_WRONG_VALUE`, a non-date value in a
  date filter) through Prisma's MySQL adapter answer `400` `invalid-field-value` on repository calls
  instead of `500`.
- **database-plugin** (#648) — MySQL 1411, 1526, 1690 and 3854 errors no longer put the value they
  quote in the log; their status is unchanged.
- **database-plugin** (#648) — mysql2's `POOL_ENQUEUELIMIT` and `POOL_CONNLIMIT` refusals (mysql2
  3.26.7 or later) answer `503` `database-pool-saturated`, and a probe that hits one while
  repository queries are completing keeps `/ready` at 200, with or without `poolStats`.
- **database-plugin** (#648) — On Drizzle with mysql2's default pool, a probe that waits behind
  queued callers keeps `/ready` at 200 while repository queries are completing, without `poolStats`.
- **database-plugin** (#648) — On Drizzle, a statement the database refuses (a duplicate, a refused
  value, a constraint) counts as progress, so a flood of them no longer fails `/ready`.
- **database-plugin** (#648) — MongoDB's duplicate-key error (11000) no longer puts the submitted
  value in the log or on `cause`; it keeps its code and the index name.
- **database-plugin** (#648) — Driver errors grouped by `Promise.any` in transaction work no longer
  put their bound values in the log.
- **messaging-plugin** (#648) — On Service Bus, `subscribeBatch` waits at most 5 s for the
  subscription's `maxDeliveryCount`, as `subscribe` does, instead of without a limit.
- **messaging-plugin** (#648) — The batch consumer span carries `messaging.batch.message_count`, the
  number of messages in the batch.
- **cli** (M152d) — `setu adopt` moves the project's own Docker files, ORM folders, `public/` and
  credentials file with the member, repeats its `.gitignore` rules there when one is anchored to
  something that moves, records the broker its config names, and refuses to replace a file under
  `k8s/`. Not breaking: a workspace already made keeps its files
  ([upgrade step](docs/upgrading.md#check-a-project-setu-adopt-converted-with-014)).
- **cli** (M152d) — `setu adopt` keeps the project's `.dockerignore` rules working, those for a root
  `libs/` folder too (`libsDockerignore`). It copies no broker address that may hold a password, and
  leaves a credentials file in a `.git`, `.setu-ts` or `node_modules` folder in place. Not breaking:
  a workspace already made keeps its files
  ([upgrade step](docs/upgrading.md#restore-the-dockerignore-rules-setu-adopt-dropped)).
- **cli** (M152d) — `setu workspace broker` and `rpc` no longer refuse a member whose queue is on a
  backend or connection of its own; the queue stays there.
- **cli** (M152d) — `setu generate module` with a name its template uses, such as `form`, `card` or
  `query`, writes code that compiles.
- **cli** (M152d) — Files the CLI writes in a Deno project go through its `deno fmt`, and your own
  file is formatted only when it already was.
- **cli** (M152d) — `setu add idempotency` on full-stack registers the plugin with its store after
  the factory returns.
- **cli** (M152d) — The Node OpenTelemetry preload, `instrumentation.mjs`, hooks the `pg`, `mysql2`
  and `mongodb` drivers a project declares, resolves its hook from the project, and does nothing in
  worker threads. Not breaking: an existing project keeps its files
  ([upgrade step](docs/upgrading.md#refresh-instrumentationmjs)).
- **cli** (M152d) — `setu add realtime-backplane --backplane messaging` writes a topic under `app.`,
  which NATS accepts. Not breaking: an existing project keeps its files
  ([upgrade step](docs/upgrading.md#name-the-topic-of-a-messaging-backplane-on-nats)).
- **cli** (M152d) — `setu add static` is refused on Workers, naming `[assets]`, and `setu add` stops
  before any write when `setu.config.ts` cannot be read.
- **cli** (M152d) — `setu generate plugin` refuses a plugin name or capability an installed package,
  the starter or the application already uses.
- **cli** (M152d) — The full-stack development server serves `public/`, as production does. Not
  breaking: an existing project keeps its files
  ([upgrade step](docs/upgrading.md#serve-public-from-the-full-stack-development-server)).
- **cli** (M152d) — `setu check` no longer reports `setu.W005` for a function service without a
  `describe` export, or `setu.E006` and `setu.W006` for a `createApp` another module builds.
- **cli** (M152d) — A terminal closed at a question ends the run with exit `129` after rolling back,
  and a repeated SIGHUP no longer cuts the rollback short.
- **cli** (M152d) — A write that fails names its file, and a run of `setu new` that fails removes
  the folders it created.
- **cli** (M152d) — `setu generate app --depends-on` registers service discovery on every template,
  and `setu sync` writes nothing when a recorded member is missing.
- **cli** (M152d) — `setu workspace broker nats` finds topics behind type arguments, and
  `setu workspace` without an operation lists every one.
- **cli** (M152d) — Generated broker guidance names every connection variable, a README names only a
  dotenv file the project has, and `drizzle.config.ts` names `DATABASE_URL` when it is unset.
- **cli** (M152d) — The agent brief and the CLI guide say how one feature module calls another in
  each project style.
- **cli** (M152d) — A command whose output is closed early, as in `setu adopt | head -1`, no longer
  stops between two of its writes; it finishes and keeps its exit code.
- **cli** (M152d) — `setu add database --type prisma` prints its install line with version 7 of the
  Prisma packages.
- **cli** (M152d) — On Deno, `setu add database` writes the Drizzle or Prisma config and prints
  commands that run, such as `deno run … npm:drizzle-kit@0.31 generate`; the bare ones were not
  found.
- **cli** (M152d) — On Node and Bun, a workspace's `scripts/dev.mjs` starts nothing more once a
  service's command exits with an error or cannot start, stops waiting, and exits with that
  service's code, or `1` when it has none. Closing the terminal stops the services, under `nohup`
  too. Not breaking: an existing project keeps its files
  ([upgrade step](docs/upgrading.md#copy-the-new-scriptsdevmjs)).
- **cli** (M152d) — An optional field of `setu generate module --fields` accepts `null` in a request
  and a response. A database that returned `null` for one made a module with schemas answer `500`
  after saving, and a PATCH could not clear it. Not breaking: an existing project keeps its files
  ([upgrade step](docs/upgrading.md#accept-null-in-optional---fields-fields)).
- **cli** (#675) — Generated ignore rules name only the build folders of the project root, so a
  source folder called `build` or `dist` is committed and copied into the image. Not breaking
  ([upgrade step](docs/upgrading.md#write-build-and-dist-with-a-leading-slash-in-the-ignore-files)).
- **cli** (#675) — `setu sync` and `setu workspace broker` leave a root `Dockerfile` or
  `.dockerignore` you edited as it is and print the lines it lacks. A command that writes a
  workspace member's custom dotenv file stops until the edited `.dockerignore` lists it.
- **cli** (#675) — `setu add` lists a custom dotenv file in `.gitignore` and `.dockerignore`
  whichever package writes to it, not only for `auth` and `session`.
- **common** (#675) — Static files ignore `bytes=-` and a range whose end is before its start, and
  read `Q=0` in `Accept-Encoding` like `q=0`.
- **cli** (#675) — Changing the broker or its Redis client keeps the other settings, and a member
  cannot take the name of a Compose service.
- **cli** (#675) — `setu adopt` moves `overrides`, `allowScripts` and Bun's root-only fields to the
  root `package.json`. The workspace guide says how to recover after a killed run, and an unfinished
  conversion no longer counts as a workspace.
- **cli** (#675) — `setu generate` refuses a module or controller name whose path an installed
  plugin serves, such as `docs` or `metrics`.
- **cli** (#675) — The commands in `src/migrations/run.ts` load `.env`, and a file `setu` rewrites
  keeps its Windows line ends.
- **cli** (#675) — A mistyped command in a project whose application does not start says that the
  command is unknown, not only why the start failed.
- **resilience-plugin** (#676) — On Workers without `waitUntil`, calls waiting in a bulkhead queue
  no longer hang behind clients that left.
- **resilience-plugin** (#676) — On Workers, a bulkhead keeps to `maxConcurrent` and `maxQueue` when
  new calls arrive while a waiting one is about to start.
- **service-discovery-plugin** (#676) — A refused Kubernetes or Consul watch waits longer after each
  refusal, and an endpoint listed twice is picked as often as the others.
- **service-discovery-plugin** (#676) — DNS mode `srv` uses the configured `servers` for the
  addresses too.
- **grpc-plugin** (#676) — The second try of a refused call goes to another instance when there is
  one.
- **grpc-plugin** (#676) — A request over the size limit is answered with `ResourceExhausted`, and
  an error in the middle of a stream has the handler's code.
- **grpc-plugin** (#676) — Methods without a handler, such as a misspelled one, are named in one
  warning at start.
- **grpc-plugin** (#676) — A client accepts `basePath: '/'`, as the server does.
- **grpc-plugin** (#676) — The log line of a server fault uses the same masking as the other error
  lines.
- **logger-plugin** (#676) — Metadata cannot replace the level, time or message of a log line, and a
  pretty line has no line breaks.
- **audit-plugin** (#676) — A damaged record is returned and reported as unreadable instead of being
  skipped or failing the whole query.
- **audit-plugin** (#676) — The `log` storage keeps an entry when `LOG_LEVEL` is above its level,
  and `Map` and `Set` values are stored with their content.
- **telemetry-plugin** (#676) — The user name and password in an address are masked in every span,
  `tracestate` is passed on, and a newer `traceparent` version continues the trace.
- **metrics-plugin** (#676) — A label value that is not text no longer breaks the metrics page.
- **runtime** (#676) — The process keeps running when the reader of its log output closes.
- **exceptions, kernel** (#676) — Error lines carry the trace id.
- **diagnostics-plugin** (#676) — The devtool shows traces when `pg`, `mysql2` or `mongodb` is
  instrumented.
- **worker-pool-plugin** (#676) — `maxQueue` counts only tasks that no worker is about to take, so
  `maxQueue: 0` runs a task when a worker is free; it refused every task.
- **events-plugin** (#676) — With `async: true`, a stop waits for running event handlers, at most
  `hookTimeoutMs`, and logs how many events were cut off.
- **events-plugin** (#676) — Without a logger, a failing event handler prints one error line.
- **kernel, runtime** (#676) — `inject()` follows the server's body limit, fills in `host` and
  `content-length`, and gives no body for `HEAD`, 204, 205 and 304.
- **mail-plugin** (#676) — `ses` encodes names and domains outside ASCII in every address.
- **common, static-plugin** (#676) — `Range: bytes=5-2` is ignored instead of answering 416, and
  `gzip;Q=0` with a capital `Q` refuses gzip.
- **sdk** (#676) — An SSE chunk's events before an oversized one are delivered first, and line
  endings count toward the size limit.
- **sdk** (#676) — The client generator ignores tuple items `maxItems` leaves no room for, and the
  retry ignores a `Retry-After` date that does not exist, such as 30 February.
- **kernel** (#676) — An error answer after `redirect()` drops its `location`, and a service factory
  whose promise failed runs again on the next lookup.
- **kernel** (#676) — The start also warns about a second wildcard route that ends in `/` when only
  its parameter names differ.
- **runtime** (#676) — A second `close()` of an HTTP server waits for the first one.
- **websocket-plugin** (#676) — A route path outside ASCII, such as `/ws/ü`, is matched.
- **validation-plugin** (#676) — A wrapped list schema used twice in one union accepts a single
  value.
- **openapi-plugin** (#676) — A body without a declared schema is documented as required when any of
  its validators needs one, and a `format` of your own beside Zod's email pattern is kept.
- **react-router-plugin** (#676) — A page form with thousands of names without a value is read much
  faster.
- **cli** (#676) — `setu add idempotency` works beside `agent-runs-plugin` without
  `database-plugin`; only run definitions with `transactionalTools` need the transactional store.
- **cli** (#676) — The generated Node image contains `config/credentials.json`, so a project with
  encrypted credentials starts in a container.
- **cli** (#676) — `setu add auth --signed-values` compares `SIGNING_SECRET` with each key of a
  comma-separated `JWT_SECRET`.
- **cli** (#676) — The layout `setu add view` writes takes the page's `lang` and `dir`.
- **cli** (PR pending) — Generated REST tests delete the records they create.

## [0.14.1] — 2026-12-24

0.14.0 reached npm for only 12 of the 55 packages, so 0.14.1 is the first complete 0.14 release.

### Fixed

- **database-plugin** (#642) — The README no longer quotes an SQL injection string, which made the
  registry's firewall refuse the package's publish request.
- **runtime** (#642) — On Node, a WebSocket upgrade whose `Host` or path `@hono/node-server` 2.1.13
  refuses, whose `Host` is empty, or that is not a GET, is refused with 400. Before, some of these
  ended the process and others reached a different path.
- **runtime** (#642) — On Node, with a WebSocket router installed, a request with `Upgrade` and
  `Connection: Upgrade` headers that announces a body is refused with 400, where its body used to be
  dropped.
- **runtime** (#642) — `@hono/node-server` is required at 2.1.13 or later, whose `Host` check no
  longer lets a `Host` change the request path.

## [0.14.0] — 2026-12-20

### Breaking changes

- **BREAKING — kernel** (M150, !37) — Route patterns refuse raw `#`. Use `%23` for a literal hash in
  the URL path ([upgrade step](docs/upgrading.md#encode-hashes-in-route-patterns-as-23)).
- **BREAKING — metrics-plugin** (M150, !37) — Rename metrics with colliding OpenMetrics family or
  counter `_total` sample names
  ([upgrade step](docs/upgrading.md#rename-colliding-metric-names-_total)).
- **BREAKING — resilience-plugin, sdk** (M150, !37) — An unknown `backoff` raises `RangeError`. Use
  `'fixed'` to keep fixed waits ([upgrade step](docs/upgrading.md#use-a-supported-retry-backoff)).
- **BREAKING — auth-plugin, common, graphql-plugin, kernel, metrics-plugin, session-plugin,
  static-plugin** (M150, !37) — The shared `Accept` parser ignores ranges with invalid quality
  values. An explicit HTML opt-in requires `q > 0`
  ([upgrade step](docs/upgrading.md#send-valid-accept-quality-values)).
- **BREAKING — common, kernel, validation-plugin** (M150, !37) — Declared parseable JSON responses
  are enforced and require a response schema provider. Correct the payload or use documentation-only
  JSON Schema
  ([upgrade step](docs/upgrading.md#align-json-responses-with-their-schemas-responseschemaerror)).
- **BREAKING — common, kernel, openapi-plugin** (M150, !37) — Custom `IRouterApi`, `ISignedValues`
  and `IOpenApiService` implementations must implement the new named-route methods. Handle the added
  `RouteRegistrationError` reasons in exhaustive switches
  ([upgrade step](docs/upgrading.md#update-custom-irouterapi-and-openapi-services)).
- **BREAKING — common, resilience-plugin** (M150, !37) — `WrapOptions.retry` accepts partial
  policies and the default predicate skips most 4xx errors. Use `retryOn: () => true` to retry those
  failures again ([upgrade step](docs/upgrading.md#review-retry-defaults-wrapoptionsretry)).
- **BREAKING — resilience-plugin, sdk** (M150, !37) — Exponential retries use full jitter by
  default. Set `jitter: 'none'` for deterministic waits and configure `maxDelay` or the SDK's
  `maxRetryAfterMs` as needed
  ([upgrade step](docs/upgrading.md#review-retry-defaults-wrapoptionsretry)).
- **BREAKING — database-plugin, messaging-plugin** (M150, !37) — The transactional outbox requires a
  nullable `baggage` column in SQL and in the registered entity
  ([upgrade step](docs/upgrading.md#add-baggage-to-the-transactional-outbox-baggage)).
- **BREAKING — cli, create, telemetry-plugin** (M150, !37) — `setu` and `npm create @setu-ts` refuse
  Node versions below 22.15.0. Tracing uses OpenTelemetry JS 3.x peers and
  `@opentelemetry/sdk-trace`
  ([upgrade step](docs/upgrading.md#update-node-and-opentelemetry-peers-opentelemetrysdk-trace)).
- **BREAKING — telemetry-plugin** (M150, !37) — The built-in sampler preserves the parent's
  decision. Set `sampling.parentBased: false` to restore the bare sampler
  ([upgrade step](docs/upgrading.md#review-the-sampling-policy-samplingparentbased-false)).

- **BREAKING — cli** (M143k, !28) — Bare `setu generate` lists the schematics on stderr and exits
  `2` again, reversing the `0` exit `0.5.0` introduced; a script branching on the code sees `2` now
  ([upgrade step](docs/upgrading.md#bare-setu-generate-exits-2-again)).
- **BREAKING — cli** (M143k, !28) — `--dir` naming a file is refused with a named error and exits
  `1` for every built-in command; `setu build`, `setu client`, `setu credentials init` and
  `setu commands` exited `2` before, so a script checking the code sees `1` now
  ([upgrade step](docs/upgrading.md#--dir-naming-a-file-is-refused)).
- **BREAKING — cli** (M143k, !28) — `setu adopt` refuses a write target, manifest, marker or config
  it reads and cannot inspect, a malformed manifest, and a non-regular move source — exiting `1`
  where some exited `0`; moves are any-size renames, and only a cross-device move — invisible to a
  dry run — uses the 1 MiB copy
  ([upgrade step](docs/upgrading.md#setu-adopt-refuses-files-it-cannot-inspect)).
- **BREAKING — sdk** (M143k, !28) — Generated clients no longer take a required
  `x-setu-idempotency-key` header as an `opts` field: the generated method passes
  `idempotencyHeader`, and the client supplies the key unless the caller passes
  `request.idempotencyKey`; regenerate
  ([upgrade step](docs/upgrading.md#idempotencyheader-replaces-the-required-key-header-option)).
- **BREAKING — telemetry-plugin** (M143k, !28) — Server spans are named `{method} {route template}`,
  not the raw path: `{method}` is a known request method, or `HTTP`; `http.route` carries the
  template; a request answered before dispatch (404s and middleware responses) keeps the bare method
  and no `http.route` — update dashboards and alerts keyed on raw paths
  ([upgrade step](docs/upgrading.md#httproute-and-span-names-use-the-route-template)).
- **BREAKING — telemetry-plugin** (M143k, !28) — A server span records an unknown request method as
  `http.method: _OTHER`, with its first 64 characters in `http.request.method_original`, so both
  stay bounded; queries on `http.method` for an unknown method must match `_OTHER` now
  ([upgrade step](docs/upgrading.md#unknown-request-methods-are-recorded-as-_other)).
- **BREAKING — common** (M149, !26) — `IJob` requires `signal` and `updateProgress`, `IQueue`
  requires `getJob(name, id)` returning a `JobStateRecord` (`JobState`, `JobProgress`), and
  `JobProcessor` returns `unknown`, its resolved value being the result
  ([upgrade step](docs/upgrading.md#a-custom-iqueue-implements-getjob-and-the-job-controls)).
- **BREAKING — common** (M149, !26) — Exhaustive `IngressKind` switches need a `'messaging-batch'`
  case ([upgrade step](docs/upgrading.md#ingresskind-includes-messaging-batch)).
- **BREAKING — messaging-plugin** (M149, !26) — A NATS stream the broker creates also captures
  `_setu_sched.<stream>.>` with `allow_msg_schedules: true`; an existing stream refuses its first
  delayed publish until it is updated
  ([upgrade step](docs/upgrading.md#nats-streams-capture-the-_setu_sched-subject-space)).
- **BREAKING — common** (M149, !26) — `IWorkerHandle.postMessage` takes an optional transfer list; a
  custom handle that ignores it copies buffers instead of moving them
  ([upgrade step](docs/upgrading.md#a-custom-iworkerhandle-receives-a-transfer-argument)).
- **BREAKING — queue-plugin** (M149, !26) — The RabbitMQ `.ready` queue is declared with
  `x-max-priority: 9`, so a `.ready` queue created by an earlier release fails to redeclare with
  `PRECONDITION_FAILED` until it is deleted
  ([upgrade step](docs/upgrading.md#a-rabbitmq-ready-queue-is-declared-with-x-max-priority)).
- **BREAKING — storage-plugin** (M149, !26) — The `local` provider's `put` writes a temporary file
  and renames it into place, so it refuses an `IFileSystem` without `rename` with
  `StorageOperationUnsupportedError`
  ([upgrade step](docs/upgrading.md#a-custom-ifilesystem-needs-rename-for-a-local-put)).
- **BREAKING — cli** (M143f, !25) — Full-stack `setu g module` puts every `/api/<name>` route behind
  a create-only `requireSignedIn` (`src/shared/require-signed-in.ts`): a request without a signed-in
  session answers a Problem Details 401, or 403 from the CSRF check when an unsafe one lacks the
  token. Existing modules stay open
  ([upgrade step](docs/upgrading.md#generated-api-routes-are-behind-sign-in)).
- **BREAKING — cli** (M143f, !25) — The generated `test/support/session.ts` helper `signedSession()`
  is now `anonymousSession()`; `signedInSession()` keeps its name, and the next `g module` rewrites
  `session.ts`, so earlier generated `*.e2e.test.ts` files import a name that is gone
  ([upgrade step](docs/upgrading.md#signedsession-is-now-anonymoussession)).
- **BREAKING — cli** (M143f, !25) — An interrupted command now rolls back on SIGTERM and SIGHUP as
  on SIGINT, and exits 143 or 129 (130 stays for SIGINT). A second signal ends a hung command at
  once (outside file transactions), and a repeat of the same signal within 100 ms counts as one
  ([upgrade step](docs/upgrading.md#interrupted-commands-exit-143-or-129)).
- **BREAKING — cli** (M143f, !25) — `MainRuntime` from `@setu-ts/cli/main` requires a monotonic
  `hrtime`; `nodeRuntime()` supplies it
  ([upgrade step](docs/upgrading.md#mainruntime-requires-hrtime)).
- **BREAKING — cli** (M143f, !25) — `setu check` reports `setu.E020` (`module-declaration-missing`)
  for a class-based module's `@Injectable` or `@Controller` class in its `*.service.ts` /
  `*.controller.ts` files that the `@Module` declaration does not list under the named property
  ([upgrade step](docs/upgrading.md#setue020-reports-an-unlisted-module-class)).
- **BREAKING — multi-tenancy-plugin** (M148, !23) — `SchemaPerTenant` refuses a tenant id whose
  derived schema name fails `^[a-z_][a-z0-9_]{0,62}$`, or an empty id, with
  `TenantSchemaNameRefusedError` (404) before any database call; the constructor refuses a prefix
  that cannot start a valid name with a `TypeError`; use conforming ids, or your own
  `{ kind: 'schema', resolveSchema }` strategy
  ([upgrade step](docs/upgrading.md#schemapertenant-refuses-ids-that-cannot-form-a-schema-name)).
- **BREAKING — database-plugin** (M148, !23) — A write through a unit of work's repository after its
  transaction has ended throws
  `Error: The unit of work has ended: its transaction was committed or rolled back` instead of
  running outside it ([upgrade step](docs/upgrading.md#a-write-through-an-ended-unitofwork-throws)).
- **BREAKING — database-plugin, common, runtime** (M148, !23) — A nested `transaction()` on the same
  `DatabaseService` joins the caller's transaction instead of opening its own; an inner failure
  makes the outer commit throw `TransactionRollbackOnlyError`, and a differing isolation level
  throws `NestedTransactionOptionsError`
  ([upgrade step](docs/upgrading.md#a-nested-transaction-joins-the-caller)).
- **BREAKING — database-plugin, idempotency-plugin, messaging-plugin** (M147, !21) — The MongoDB
  driver range is `mongodb` `^7.8.0` (GHSA-qmhq-mh7j-xr7c); the 7.x driver needs Node 20.19 or newer
  and MongoDB server 4.4 or newer ([upgrade step](docs/upgrading.md#mongodb-ranges-move-to-780)).
- **BREAKING — common, kernel** (M143s, !16) — `IPluginContext.options` is removed; read options in
  the plugin factory ([upgrade step](docs/upgrading.md#iplugincontextoptions-is-removed)).
- **BREAKING — graphql-plugin** (M143u, !15) — `GraphqlPlugin({ apq: { ttlSeconds } })` refuses a
  `ttlSeconds` that is not a finite number above 0, and `apq.maxEntries` a whole number of at least
  1, when the plugin registers; omit either for the 300-second and 1000-entry defaults
  ([upgrade step](docs/upgrading.md#apq-ttlseconds-and-maxentries-are-checked)).
- **BREAKING — graphql-plugin** (M143u, !15) — The new `maxTokens` (default 15000) and
  `maxNestingDepth` (default 200) bound a document at parse and the nesting of `variables`; an
  oversized document gets a parse error, never a 500, and the graphql peer range is now `^16.6.0`
  ([upgrade step](docs/upgrading.md#maxtokens-and-maxnestingdepth-bound-documents)).
- **BREAKING — sse-plugin, common** (M143u, !15) — A string `data` is split into `data:` lines at
  every line terminator, and an `id` holding a line break or NUL, an `event` holding a line break, a
  non-string `id` or `event`, or a bad `retry` is refused: `send`, `publish` and `comment` throw a
  `TypeError` and write nothing
  ([upgrade step](docs/upgrading.md#sse-messages-with-line-breaks-in-id-or-event-are-refused)).
- **BREAKING — graphql-plugin** (M143u, !15) — Depth now counts through fragment spreads, so a deep
  query written with fragments can no longer bypass `maxDepth`; a `maxDepth` that is not a
  non-negative integer is refused at registration, and `0` still turns the limit off
  ([upgrade step](docs/upgrading.md#maxdepth-counts-through-fragments)).
- **BREAKING — graphql-plugin** (M143u, !15) — With `maskInternalErrors` on, only a `GraphQLError`
  with no wrapped cause and the plugin's own refusals are shown unmasked: an application's own
  thrown `Error`, secrets included, is now masked and logged
  ([upgrade step](docs/upgrading.md#only-graphqlerror-is-shown-unmasked)).
- **BREAKING — websocket-plugin** (M143u, !15) — When `heartbeatMs > 0`, an inbound TEXT frame equal
  to `heartbeatPayload` is dropped before the route's behaviours and `onMessage`; set a different
  `heartbeatPayload` or pass `heartbeat: false` on a route whose clients echo it
  ([upgrade step](docs/upgrading.md#heartbeat-echoes-no-longer-reach-onmessage)).
- **BREAKING — events-plugin, common** (M143u, !15) — A publish is delivered to the handlers
  subscribed when `publish` was called; subscribing or unsubscribing mid-dispatch takes effect from
  the next publish, and each unsubscribe function removes only its own subscription
  ([upgrade step](docs/upgrading.md#subscribing-during-a-publish-takes-effect-next-time)).
- **BREAKING — feature-flags-plugin** (M143v, !17) — `LaunchDarklyContext` is now the union
  `LaunchDarklyUserContext | LaunchDarklyMultiContext`: with a `tenantId` the provider sends a
  multi-context, so code reading `.key` or checking `.kind === 'user'` narrows first
  ([upgrade step](docs/upgrading.md#launchdarklycontext-is-a-union)).
- **BREAKING — auth-plugin** (M143t, !12) — `RefreshTokenService` now requires `resolvePrincipal`,
  which re-reads the user at every refresh: a `null` or a mismatched `id` refuses the refresh and
  revokes the whole token family; `(stored) => stored` keeps the old snapshot, and the new
  `refreshTokenFamilyMaxAge` (default `'30d'`) caps a family's life
  ([upgrade step](docs/upgrading.md#refreshtokenservice-requires-resolveprincipal)).
- **BREAKING — database-plugin** (M143t, !12) — `UnitOfWork` no longer has `commit()` or
  `rollback()`; `IDatabaseService.transaction(work)` commits when `work` returns and rolls back when
  it throws ([upgrade step](docs/upgrading.md#unitofwork-has-no-commit-or-rollback)).
- **BREAKING — multi-tenancy-plugin** (M143t, !12) — `prefixCacheKey(tenantId, key)` is now
  length-prefixed (`'4:acme:users:list'`), closing a collision where a tenant named `a:b` read
  tenant `a`'s entries; existing tenant-prefixed entries are not found after upgrading
  ([upgrade step](docs/upgrading.md#prefixcachekey-output-changes)).
- **BREAKING — cloudflare-plugin** (M143o, #619) — A missing R2 object throws
  `StorageObjectNotFoundError` from `@setu-ts/common`, so the route answers 404 instead of a masked
  500; `CloudflareObjectNotFoundError` is removed — narrow on the new class
  ([upgrade step](docs/upgrading.md#a-missing-r2-object-is-storageobjectnotfounderror)).
- **BREAKING — websocket-plugin** (M143o, #619) — A negative, infinite or `NaN` `heartbeatMs` or
  `idleTimeoutMs`, or a `heartbeatMs` above 2147483647, throws when `WebSocketPlugin()` is called;
  use `0` to disable
  ([upgrade step](docs/upgrading.md#heartbeatms-and-idletimeoutms-must-be-valid-numbers)).
- **BREAKING — common, database-plugin, exceptions** (M143h, #621) — Problem Details database
  responses replace the about:blank/status titles with condition-specific type URIs and titles; a
  `TimeoutError` now answers 504, and a write outcome is unknown: retry only idempotently
  ([upgrade step](docs/upgrading.md#database_problem_types-replaces-the-old-titles)).
- **BREAKING — database-plugin** (M143h, #621) — MongoDB pool-cleared subclasses map to 503 and
  network/operation timeouts to 504; Prisma P2037, SQLSTATE 53300 and mysql2 connection-limit codes
  are recognised, P1017 and ConnectionClosed are connection-lost, P1008/SocketTimeout bound, and
  pg-pool acquire timeout selects pool-saturated
  ([upgrade step](docs/upgrading.md#timeouterror-answers-504-not-503)).
- **BREAKING — idempotency-plugin** (M143h, #621) — `within` recognises DuplicateKeyError or the
  duplicate-key/write-conflict/lock-timeout problem types as a holder conflict; a status-only or
  unrelated 409 is store-failed — custom stores raise DuplicateKeyError for a claim race
  ([upgrade step](docs/upgrading.md#custom-stores-raise-duplicatekeyerror-for-a-claim-race)).
- **BREAKING — agent-runs-plugin** (M143h, #621) — Model failures log the original error class and
  status hint without provider text; replay cancellation, and a client disconnect, waits for the
  store read in flight and starts no new read — bound the store so cleanup can finish.
- **BREAKING — multi-tenancy-plugin** (M143h, #621) — `register()` refuses a non-resolver array
  member, an unknown name string, or a lone object without `resolve`; pass resolver instances in
  arrays or one supported name
  ([upgrade step](docs/upgrading.md#register-refuses-a-bad-resolver-list)).
- **BREAKING — service-discovery-plugin** (M143c, #618) — Provider reads now default to a 2 s bound;
  set `resolveTimeoutMs: 0` to restore unbounded reads
  ([upgrade step](docs/upgrading.md#resolvetimeoutms-and-cachettlms-are-checked)).
- **BREAKING — service-discovery-plugin** (M143c, #618) — Warm names always answer from cache and
  refresh in the background; no setting restores waiting on every warm read — provide your own
  `IServiceDiscovery` implementation if that policy is required
  ([upgrade step](docs/upgrading.md#resolvetimeoutms-and-cachettlms-are-checked)).
- **BREAKING — service-discovery-plugin** (M143c, #618) — `cacheTtlMs` outside 0–2147483647, or
  `NaN` or `Infinity`, is refused with a `RangeError` at `ServiceDiscoveryPlugin(...)`; pass a
  finite value ([upgrade step](docs/upgrading.md#resolvetimeoutms-and-cachettlms-are-checked)).
- **BREAKING — service-discovery-plugin** (M143c, #618) — Empty answers hold a nonempty list for
  30000 ms; set `emptyAnswerGraceMs: 0` to restore immediate replacement
  ([upgrade step](docs/upgrading.md#emptyanswergracems-holds-an-empty-answer)).
- **BREAKING — service-discovery-plugin** (M143c, #618) — DNS absent-name answers now resolve `[]`;
  set `provider: 'custom'` with a provider that rejects absent-name lookups if that policy is
  required ([upgrade step](docs/upgrading.md#emptyanswergracems-holds-an-empty-answer)).
- **BREAKING — service-discovery-plugin** (M143c, #618) — Consul ids default to
  `<serviceName>@<address>:<port>` across restarts; set `selfRegistration.id` explicitly to preserve
  an existing identity
  ([upgrade step](docs/upgrading.md#set-selfregistrationid-to-keep-a-consul-identity)).
- **BREAKING — grpc-plugin** (M143c, #618) — Instance outcomes now distinguish server answers from
  transport faults: a server's `Internal`, `Unknown` or `DataLoss` counts as success, so a throwing
  handler no longer ejects replicas; `ejection: false` disables automatic ejection
  ([upgrade step](docs/upgrading.md#an-internal-answer-is-a-success-a-fault-is-not)).
- **BREAKING — resilience-plugin** (M143c, #618) — Every breaker policy now goes through
  `breakerPolicyRangeError`: an invalid `defaultCircuitBreaker` throws at `ResiliencePlugin()`
  registration and an invalid explicit policy at `wrap()`; 0.13.0 accepted values it now refuses
  ([upgrade step](docs/upgrading.md#circuitbreakerpolicy-is-a-union)).
- **BREAKING — storage-plugin, secrets-plugin, mail-plugin + 2 more** (M143r, #614) — Provider
  outages reject with `BackendUnavailableError`, `BackendOutcomeUnknownError` or
  `SecretProviderUnavailableError` instead of a masked 500 or "not there"; Azure storage reads
  `connectionString`; `b2` needs `region` or `endpoint`; LaunchDarkly receives
  `waitForInitialization({ timeout })`, and the cloud arms gain `requestTimeoutMs` bounds
  ([upgrade step](docs/upgrading.md#exists-and-delete-reject-on-an-outage)).
- **BREAKING — queue-plugin** (M143p, #616) — Every SQS name a process consumes needs a dead-letter
  target — `deadLetterQueues[name]`, the queue's own redrive policy, or `false` to discard — or the
  consumer is refused before its first poll with `SqsDeadLetterTargetMissingError`; consuming needs
  `sqs:GetQueueAttributes`, plus `sqs:GetQueueUrl` and `sqs:SendMessage` on a policy target, and
  `visibilityTimeoutSeconds` outside 1–43200 is refused
  ([upgrade step](docs/upgrading.md#every-consumed-sqs-name-needs-deadletterqueues)).
- **BREAKING — messaging-plugin, realtime-backplane-plugin** (M143p, #616) — The backplane's
  `'messaging'` transport needs a broker that confirms fan-out (`BackplaneFanOutUnsupportedError`
  otherwise), Pub/Sub and Service Bus consumers retry by default (`consumerRetry: false` for the old
  behaviour), and the RabbitMQ outbox publishes with `mandatory`, marking an unroutable row `failed`
  ([upgrade step](docs/upgrading.md#the-messaging-backplane-transport-needs-fan-out)).
- **BREAKING — common, sdk** (M143 Core follow-up, circuit breaker, #612) — `CircuitBreakerPolicy`
  is a union of the count and rate arms, so code reading `.threshold` narrows first; the SDK's
  breaker keeps its failures within `timeout` instead of resetting on success
  ([upgrade step](docs/upgrading.md#circuitbreakerpolicy-is-a-union)).
- **BREAKING — cli** (M143b, #610) — `setu new --env-file <path>` and
  `setu generate app --env-file <path>` are renamed `--dotenv <path>`, with the same grammar; the
  old flag is now refused by name (exit 2)
  ([upgrade step](docs/upgrading.md#--env-file-is-now---dotenv)).
- **BREAKING — database-plugin** (M143q, #617) — DynamoDB, Cosmos DB and Bigtable calls end at 15 s
  with a 504 `DatabaseTimeoutError`, and a lost NoSQL commit precondition answers 409; raise
  `requestTimeoutMs` or set `0` to restore the SDK's own behaviour, and an injected
  `IBigtableClient` must accept the `{ column: { cellLimit } }` filter variant
  ([upgrade step](docs/upgrading.md#requesttimeoutms-bounds-every-nosql-call)).
- **BREAKING — database-plugin** (M143q, #617) — Prisma's four conditional writes throw
  `UnsupportedRelationModeError` when the client's schema sets `relationMode = "prisma"` off
  PostgreSQL; set `relationMode = "foreignKeys"`, or use Setu's native MongoDB backend. An entity
  with `compositeKeyName` and no `keyColumns` stops the app at boot (`UnsupportedQueryFeatureError`)
  ([upgrade step](docs/upgrading.md#prisma-conditional-writes-refuse-relationmode)).
- **BREAKING — cli** (M143d, !10) — Workspace gRPC members' `GrpcPlugin` serves Connect and gRPC at
  the root, not under `/grpc`: a hand-written client drops the `/grpc` prefix, and generated callers
  regenerate ([upgrade step](docs/upgrading.md#grpcplugin-serves-at-the-root-not-grpc)).
- **BREAKING — cli** (M143d, !10) — Compose project names and local image tags carry the project
  slug; after regeneration the old `setu-workspace` containers still hold the published ports — run
  `docker compose -p setu-workspace down --remove-orphans` first
  ([upgrade step](docs/upgrading.md#setu-sync-regenerates-workspace-files-under-the-project-name)).
- **BREAKING — cli** (M143d, !10) — `setu adopt` refuses a Workers project, the way
  `setu new --workspace` refuses one: each Worker is its own deploy unit, and what `adopt` produced
  on a Workers project could not run.
- **BREAKING — cli** (M143d, !10) — `k8s/members.yaml` is fully generated and deploy refuses a
  hand-edited or stale file — run root `setu sync`; probe paths move into each member's `deploy`
  block in `setu.workspace.json`
  ([upgrade step](docs/upgrading.md#k8smembersyaml-is-fully-generated)).
- **BREAKING — cli** (M143d, !10) — Member configs call `ServiceDiscoveryPlugin(discoveryOptions())`
  in place of the static-map literal, and each member gains a headless `<member>-pods` Service with
  a `SETU_DISCOVERY=dns` arm over it
  ([upgrade step](docs/upgrading.md#member-discovery-moves-to-discoveryoptions)).
- **BREAKING — cli** (M143d, !10) — The Service Bus SQL sidecar switches from the retired Azure SQL
  Edge to a pinned `mcr.microsoft.com/mssql/server` image; remove the old stack, `sqledge` included,
  before the next `docker compose` up
  ([upgrade step](docs/upgrading.md#secrets-carry-service_bus_connection_string)).
- **BREAKING — cli** (M143d, !10) — The `<member>-transport` ConfigMap no longer carries emulator
  values (`PUBSUB_EMULATOR_HOST` included): a deployed Service Bus member needs
  `SERVICE_BUS_CONNECTION_STRING` in its Secret (a Pub/Sub member needs `PUBSUB_PROJECT_ID`), and
  deploy refuses a file without one
  ([upgrade step](docs/upgrading.md#secrets-carry-service_bus_connection_string)).
- **BREAKING — cli** (M143g, !14) — Names the CLI admits are ASCII: `setu new`, `generate`,
  `generate app`, `adopt` and `library` refuse a non-ASCII letter, and a project name must be a
  valid Docker image name once it is in kebab case
  ([upgrade step](docs/upgrading.md#setu-new-and-friends-refuse-non-ascii-names)).
- **BREAKING — cli** (M143g, !14) — A module `index.ts` that does not start with the CLI's marker
  line is the project's own file: `setu sync` no longer rewrites it; restore the marker as its first
  line to hand it back
  ([upgrade step](docs/upgrading.md#a-module-indexts-without-the-marker-is-yours)).
- **BREAKING — cli** (M143e, !19) — Project-state refusals of `setu add` exit 1 instead of 2: the
  project's runtime, template or layout refuses the package or flag. A wrong command line — for
  example an unknown package, a duplicate, a flag on the wrong command, an unknown fixed-set value,
  a malformed `--module` name — still exits 2.
  ([upgrade step](docs/upgrading.md#project-refusals-of-setu-add-exit-1)).
- **BREAKING — cli** (M143e, !19) — Deno 2.8 or newer is required: generated Deno projects read
  `process.env` ([upgrade step](docs/upgrading.md#deno-projects-need-deno-28)).
- **BREAKING — messaging** (M149, !26) — Publishing `x-opt-*` headers throws `RangeError`
  ([upgrade step](docs/upgrading.md#the-reserved-x-opt--header-prefix)).
- **BREAKING — decorator-plugin** (#630) — A blank or whitespace-only `@Subscribe` topic refuses
  `start()` ([upgrade step](docs/upgrading.md#use-a-non-blank-subscribe-topic)).
- **BREAKING — decorator-plugin** (#630) — class-level `@Roles`, `@Permissions`, `@Public`,
  `@RequirePolicy` and scoped variants on a gateway class not listed in `controllers` refuse
  `start()` (routes and handshake guards were already required); before, a guarded gateway class
  with route metadata accepted them, enforcing nothing. For an inherited declaration, list the
  declaring (base) class ([upgrade step](docs/upgrading.md#list-gateway-classes-in-controllers)).
- **BREAKING — decorator-plugin** (#630) — The exported `MiddlewareLike` type now includes
  `CapabilityToken`: additive for decorator callers, but code that consumes a `MiddlewareLike` as a
  callable must narrow the token arm
  ([upgrade step](docs/upgrading.md#narrow-middlewarelike-before-calling-it)).
- **BREAKING — common, resilience-plugin, grpc-plugin** (#630) — gRPC client errors carry a retry
  hint (`RETRY_HINT`, `RetryHint`, `withRetryHint`, `retryHintOf` in `@setu-ts/common`), and the
  default retry predicate reads it first, so a gRPC caller fault such as `NOT_FOUND` is no longer
  repeated like a transient `UNAVAILABLE`
  ([upgrade step](docs/upgrading.md#grpc-client-errors-stop-the-default-retry-retryon)).
- **BREAKING — cli** (#630) — Every member's `transportPlugins({ grpc })` takes a `grpc` option: on
  a gRPC member the config's options (without `serve` or `basePath`) merge over the generated ones;
  `serve` or `basePath` throw on every member, `grpc` on a member without gRPC — each a `TypeError`
  at start naming `setu.config.ts`. Run `setu sync`.
- **BREAKING — auth-plugin, session-plugin** (#630) — Tokens read canonical base64url only: `+`,
  `/`, `=` padding or non-zero spare bits are refused like tampering — signed values, every verified
  JWT segment, refresh tokens, session cookies and passkey/WebAuthn fields (`clientDataJSON`,
  `attestationObject`, `authenticatorData`, `signature`) included. `jwt.decode()` reads only the
  payload: a padded payload resolves no tenant in `JwtResolver`
  ([upgrade step](docs/upgrading.md#expect-canonical-base64url-in-verified-tokens-base64url)).
- **BREAKING — common, resilience-plugin** (#631) — Custom `IResilienceService` implementations must
  implement `policy(options)`
  ([upgrade step](docs/upgrading.md#implement-policy-in-custom-resilience-services)).

### Added

- **audit-plugin** (#632) — `record.dataChanges.attribute`: an application hook attributing each
  recorded change to an actor it decides (`userId`, `metadata`), carried from the request by an
  async context; new exports `AuditAttribution`, `AuditAttributionResult` and
  `AuditAttributionUnavailableError`.
- **cli** (#632) — `setu new --example teams` and `--example teams-class-based` offer the
  team-management examples: members, invitations and custom roles over scoped RBAC, each proven by
  its own tests and smoke run.
- **decorator-plugin** (#630) — `@UseMiddleware(...)` attaches middleware to the
  interceptor/middleware/filter band, or with `UseMiddlewareOptions`
  `{ position: 'after-idempotency' }` after idempotency middleware, so replayed requests skip
  per-key quotas. On non-HTTP ingress it is accepted only where `@UseGuards`: on a class listed in
  `controllers` with HTTP routes; gateway and gRPC classes are refused.
- **decorator-plugin** (#630) — `@UseGuards`, `@UseInterceptors`, `@UseFilters` and `@UseMiddleware`
  accept a capability token, resolved once per application at `onInit`; an unregistered token, a
  scope-bound or unresolvable provider, a non-function value or a class refuses the start with a
  `TypeError` naming the token, class and method.
- **common, runtime** (M151, #628) — `IRuntimeServices.createGuardedFetch?(options)`: a
  `fetch`-compatible function for URLs a user supplied, on Node, Deno and Bun (absent on Workers) —
  it refuses internal addresses at connect time and redirects, and bounds time, request size and
  response size. New `common` exports: `GuardedFetch`, `GuardedFetchOptions`,
  `OutboundRequestRefusedError`, `OutboundRefusalReason`.
- **cli** (#633, #634) — `setu new --example` offers `accounts` and `background-jobs`, two new
  example apps that run in memory, for the account flows and the queue-backed import pipeline, and
  `rest-api-decorators`, `cqrs-decorators`, `accounts-decorators`, `background-jobs-decorators`,
  `mcp-tools-decorators`, `webhooks-decorators` and `microservices-decorators`, the class-based
  twins.
- **common** (M150, !37) — `parseAcceptHeader`, `AcceptMediaRange`, `negotiateMediaType`,
  `acceptsMediaType`, `AcceptsMediaTypeOptions`, `respondByAccept`, `RespondByAcceptOptions` and
  `appendVary` share media negotiation across HTTP features.
- **common** (M150, !37) — `CompiledResponseSchema`, `IResponseSchemaService`, `ResponseSchemaError`
  and `writeUnshapedJson` support shaped route JSON and unshaped error responses.
- **common, auth-plugin, kernel** (M150, !37) — `IRouteUrls` resolves a named route's path and
  method. `signRoute` takes `SignRouteOptions`. Named HEAD routes throw `TypeError`. Sign the named
  GET route to verify on HEAD.
- **common, decorator-plugin, websocket-plugin** (M150, !37) — `RealtimeEvent`, `ParsedEventFrame`,
  `parseEventFrame`, `WebSocketEventHandler`, `sendEvent` and `NO_ACKNOWLEDGEMENT` support named
  events and acknowledgements. Use `@OnMessage(event)` for one handler per name and bare
  `@OnMessage` for the fallback
  ([upgrade step](docs/upgrading.md#split-gateway-handlers-by-event-name-onmessage)).
- **common** (M150, !37) — The `@setu-ts/common/trace-headers` subpath exposes `BAGGAGE_HEADER`,
  `BAGGAGE_MAX_BYTES`, `BAGGAGE_MAX_MEMBER_BYTES`, `BAGGAGE_MAX_MEMBERS`, `parseBaggage`,
  `serializeBaggage`, `traceHeaders`, `TraceHeaderSource`, `TelemetryContextSource`,
  `parseTraceparentValue` and `ParsedTraceparent`.
- **common** (M150, !37) — The `@setu-ts/common/retry-delay` subpath exports `retryDelayFor` for the
  shared capped and jittered schedule.
- **decorator-plugin** (M150, !37) — `RouteName` gives one HTTP binding a stable name.
- **decorator-plugin, grpc-plugin** (M150, !37) — `GrpcService`, `GrpcMethod` and client
  interceptors support decorated RPC registration and outgoing call hooks.
- **decorator-plugin** (M150, !37) — `Retryable` applies the configured resilience retry policy to
  an asynchronous method.
- **decorator-plugin** (#630) — `@Respond(topic, options?)` registers a request-reply responder
  through `broker.respond`; the method's return value is the reply the requesting caller receives.
  No ingress behaviours run on a responder, and `@UseIngressBehaviors` on one refuses `start()` with
  an `Error`.
- **decorator-plugin** (#630) — `@SubscribeBatch(topic, options?)` delivers `BatchMessage` arrays to
  a batch consumer through `broker.subscribeBatch`, refusing a configured broker without it with
  `BatchConsumptionUnsupportedError`; behaviours see kind `messaging-batch` with the subscription's
  `consumer`, and must branch on `kind`.
- **decorator-plugin** (#630) — `@Subscription()` subscribes the definition — or
  `(services) => definition` factory, e.g. `onIntegrationEvent` with an inbox — that the method
  returns through `broker.subscribe`; a malformed return, a throw from the method, and a factory
  that throws or rejects all refuse `start()` naming the class and method.
- **decorator-plugin** (#630) — A `@Subscription` definition's `options` carry only the
  `SubscribeOptions` fields: an unknown key refuses `start()` naming the class, the method and the
  key, and `fanOut` with `queue` refuses with the `RangeError` `@Subscribe` throws for it.
- **decorator-plugin** (#630) — `@UseIngressBehaviors` accepts a `RegistryFactory` producing an
  `IIngressBehavior` (e.g. `idempotentIngress(...)`), resolved once at registration against the
  service registry; a throwing factory refuses `start()` naming the class and method.
- **kernel** (M150, !37) — `VersioningStrategy` selects URI, header or media-type versioning.
- **cli, openapi-plugin** (M150, !37) — `getDocument` and `apiVersion` support named per-version
  documents. Select a document with `setu client --document`.
- **sdk** (M150, !37) — Realtime `request` awaits an acknowledgement using `RealtimeRequestOptions`,
  `RealtimeAckError`, `RealtimeAckTimeoutError` and `RealtimeDisconnectedError`.
- **telemetry-plugin, messaging-plugin, queue-plugin, cloudflare-plugin, sdk** (M150, !37) —
  `BaggageConfig`, `TELEMETRY_BAGGAGE_STATE_KEY` and `activeBaggage` support allowlisted W3C baggage
  propagation.
- **cli, telemetry-plugin** (M150, !37) — Node auto-instrumentation supports `pg`, `mysql2` and
  `mongodb`. `setu add telemetry` can detect the driver and prepare its preload.
- **metrics-plugin** (M150, !37) — `MetricsPluginOptions.export.otlp` configures OTLP export. Opt
  into trace exemplars and request OpenMetrics from the scrape endpoint.
- **cli** (M144, !36) — `@setu-ts/cli` ships `skills/setu-check/SKILL.md`, a repair section per
  `setu check` finding id, and the generated `findings.json` catalog beside it; a gate keeps the
  catalog equal to the finding ids, the `docs/cli.md` table and the skill sections
  (`pnpm run generate:finding-catalog`).
- **cli** (M144, !36) — `setu check`, `setu build` and `setu sync` print, once per finding id in a
  run, `Docs:` (the id's repair page on the site) and `Repair:` (the id's section of the installed
  repair skill); scripts parsing the stderr text should read `--json` instead
  ([upgrade step](docs/upgrading.md#setu-check-and-setu-sync-stderr-gain-two-pointer-lines)).
- **cli** (M144, !36) — `setu check --json` writes one versioned document on stdout: per-project
  counts and findings, each carrying `docsUrl` and `repair`, with the effective severity under
  `--strict`; refusals stay text on stderr and the exit status is unchanged. `--json` takes no
  value.
- **cli** (M144, !36) — The agent brief gains `## Corrections` — wrong/right pairs for rate
  limiting, upload checks, module-level caches and a page calling its own `/api`, each shown only
  where the project's packages apply — and Rule 0 names https://setu-ts.dev/llms.txt for packages
  that are not installed.
- **website** (M144, !36) — The site builds `llms.txt`, an index of every docs page with a one-line
  description, and `llms-full.txt`, the same pages concatenated; the build fails when a rendered
  docs page has no entry.
- **openapi-plugin** (M152, !35) — Swagger UI's Try-it-out fills an empty required header parameter
  marked `x-setu-idempotency-key: true` with a fresh UUID v4 per Execute and empties the box again;
  a typed key is sent unchanged, so the same key twice replays (`Idempotent-Replayed: true`). The
  API is unchanged: a request without a required key still gets `400`.

- **testing** (!30) — `fakeMailer`, `fakeQueue` and `fakeNotifier` record mail, jobs and
  notifications for capability overrides (`FakeMailer`, `FakeMailEntry`, `FakeQueue`,
  `FakeQueueEntry`, `FakeNotifier`).
- **decorator-plugin** (!30) — `@Transactional`, `@Cacheable` and `@CacheEvict` method decorators:
  each calls the same `transaction()`, `getOrSet()`, `delete()` and `clear()` an application calls
  by hand, on an instance `DecoratorPlugin` built or bound; a call on any other instance rejects
  with `DecoratedMethodUnboundError` before the method body runs.
- **decorator-plugin** (!30) — The decorators' option and type surface: `TransactionalOptions`,
  `CacheableOptions`, `CacheEvictOptions` — the `CacheEvictByKeyOptions` /
  `CacheEvictAllEntriesOptions` union — `CacheableMethodDecorator`, `CacheEvictMethodDecorator` and
  `InterceptingMethodDecorator`.
- **common** (!30) — `ITransactionRunner`, the one-member transaction seam `IDatabaseService` now
  extends, and `ICacheService`, the `getOrSet` contract `@Cacheable` resolves `CAPABILITIES.CACHE`
  as.
- **database-plugin** (!30) — `DatabasePlugin({ stamps })`: opt-in
  `createdAt`/`updatedAt`/`createdBy`/`updatedBy` write stamps (`WriteStampOptions`) at the
  repository write layer, on every adapter, matching entity names through the adapter's `entityKey`.
- **cli** (M143k, !28) — `setu check` reports `setu.W008` when an `AGENTS.md` brief's `setu agents`
  section differs from what this CLI renders — a difference only in the heading's version stamp
  passes; `setu check --strict` fails on it.
- **sdk** (M143k, !28) — `ClientRequest.idempotencyHeader` names the header under which the server
  requires a key: the request is keyed on every method, and the key is the caller's
  `idempotencyKey`, the request's own header value, or a generated one.
  `ClientRequest.binaryResponse` returns a non-JSON 2xx body as a `Blob`.
- **sdk** (M143k, !28) — Generated clients type a 2xx response by its media types: JSON
  (`application/json`, any `+json`) renders its schema, `*/*` and `application/*` render `unknown`,
  `text/event-stream` stays `void`, and every other media type, ranges such as `text/*` and
  `image/*` included, renders `globalThis.Blob` with `binaryResponse` set.
- **sdk** (M143k, !28) — A multipart field whose `encoding` names a JSON content type, unless its
  schema or items are a binary string (nullable included), sends a JSON part through `toJsonPart`: a
  `Blob` of the first concrete JSON type in the encoding, or `application/json` for a `+json` range
  alone; `FormData` passes through. `SdkOpenApiParameter` gains `'x-setu-idempotency-key'` and
  `SdkOpenApiMediaType` gains `encoding`.
- **sdk** (M143k, !28) — `RealtimeClientOptions.onBinary` receives binary frames as `ArrayBuffer`s
  in arrival order, and the client sets `IWebSocketTransport.binaryType` to `'arraybuffer'` when the
  transport exposes it.
- **common** (M143k, !28) — `ISpan` gains an optional `updateName(name): this`, so a span can be
  renamed once the matched route template is known; a span without it keeps its start name.
- **common** (M149, !26) — Queue contracts: `AddJobOptions.timeoutMs` and `.priority`,
  `ProcessOptions.timeoutMs`, `.limiter` (`QueueRateLimit`), `.onCompleted` and `.onProgress`, and
  the refusals `JobTimeoutError`, `QueueShutdownError`, `JobStateUnavailableError`,
  `JobPriorityUnsupportedError` and `QueueRateLimitUnsupportedError`.
- **common** (M149, !26) — Messaging contracts: `PublishOptions.delayMs` with
  `ScheduledDeliveryUnsupportedError`; the optional `IMessageBroker.subscribeBatch` with
  `BatchMessage`, `BatchMessageHandler`, `BatchSubscribeOptions`, `parseBatchSubscribeOptions`,
  `ParsedBatchBounds`, `DEFAULT_BATCH_MAX_SIZE`, `DEFAULT_BATCH_MAX_WAIT_MS`, `chunkBatch` and
  `BatchConsumptionUnsupportedError`.
- **common** (M149, !26) — Storage, notification, mail and worker contracts: the optional
  `IStorage.getSignedUploadUrl` (`SignedUploadUrlOptions`, `SignedUpload`) and `IStorage.putStream`,
  `StorageOperationUnsupportedError`; `INotificationStore`, `StoredNotification`,
  `INotificationInbox`, `NotificationListOptions`, `NotificationPage`; `MailInterceptor`,
  `MailEnvelope`, `MailEvent`, `IMailEventSource`; `WorkerRunOptions.transfer` and the `transfer`
  argument of `IWorkerHandle.postMessage`.
- **queue-plugin** (M149, !26) — `timeoutMs` bounds a running job: at the deadline its `signal`
  aborts with `JobTimeoutError`. The attempt fails and any retry uses normal backoff. The slot stays
  held until the processor settles. An elapsed shutdown drain aborts running jobs with
  `QueueShutdownError`.
- **queue-plugin** (M149, !26) — `job.updateProgress()` and the processor's resolved value are
  stored as the job record `getJob(name, id)` reads; `onCompleted` and `onProgress` join the
  final-attempt `onFailed`.
- **queue-plugin** (M149, !26) — `priority` 0–9 orders due jobs and `limiter` caps starts per name.
  Redis without `eval` refuses nonzero priorities and a configured limiter.
- **decorator-plugin** (M149, !26) — `@OnJobEvent` (`OnJobEventType`:
  `'completed' | 'failed' | 'progress'`) on a `@Processor` class's methods becomes the matching
  `ProcessOptions` callback; a duplicate handler, an orphan name or a class without a processor
  refuses `start()`.
- **worker-pool-plugin, runtime** (M149, !26) — `WorkerRunOptions.transfer` moves `ArrayBuffer`s to
  a worker instead of copying them, and a task returns `transferable(result, buffers)` — a branded
  `TransferableResult` — from `@setu-ts/runtime/worker` to move its result back; both sides validate
  the list with the shared `assertTransferList`.
- **messaging-plugin** (M149, !26) — `delayMs` schedules delivery on Service Bus, NATS JetStream
  2.12+, Cloudflare Queues and memory. Custom brokers receive positive delays. Kafka, Redis Streams,
  Pub/Sub, RabbitMQ and the outbox refuse positive delays with `ScheduledDeliveryUnsupportedError`.
- **messaging-plugin** (M149, !26) — `subscribeBatch` settles each batch together. It delivers up to
  `maxSize` messages per handler call.
- **messaging-plugin** (M149, !26) — a Kafka member handles and commits nothing until its first-join
  decision settles, and heartbeats the group while it waits; a page fetched earlier is handled once
  it settles, and only a page the rewind makes stale is replayed.
- **idempotency-plugin** (M149, !26) — a batch-delivered LISTED topic is refused with a plain
  `Error` naming the topic, because a batch envelope carries no per-message idempotency key; an
  unlisted topic passes through untouched.
- **telemetry-plugin** (M149, !26) — spans accept `links` (`SpanOptions.links`): the traced broker
  opens one consumer span per batch with no parent and a link to every message's propagated context.
  The OpenTelemetry SDK keeps the last 128 links by default (`OTEL_SPAN_LINK_COUNT_LIMIT`,
  `spanLimits`).
- **notification-plugin** (M149, !26) — the `StoreChannel`'s `{ provider: 'store', store }` config
  (`StoreChannelConfig`) keeps each notification for `to.user` in an `INotificationStore` —
  `MemoryNotificationStore` or a `RegistryFactory` — and registers the `NotificationInboxService`
  inbox; inbox calls before `onInit` resolves a factory store reject
  `NotificationStoreNotReadyError`, and a send fails the store channel with it.
- **common, notification-plugin** (M149, !26) — A store channel registers `INotificationInbox` under
  `CAPABILITIES.NOTIFICATION_INBOX`.
- **common** (M149, !26) — `IFileSystem` adds optional `writeStream` and `rename` methods.
- **exceptions** (M149, !26) — `STATUS_TITLES[408]` is `Request Timeout`.
- **database-plugin** (M149, !26) — `createDatabaseNotificationStore` ships the `INotificationStore`
  over `IDatabaseService` for the notification plugin's store channel
  (`DatabaseNotificationStoreOptions`, `NotificationStoreUnavailableError`).
- **storage-plugin** (M149, !26) — `getSignedUploadUrl` signs a client-direct upload (S3/B2/GCS
  presigned PUT, S3/GCS bounded POST policy, Azure create-and-write SAS) and `putStream` stores a
  `ReadableStream` without buffering it; memory, local and R2 refuse signing, B2 and Azure refuse
  `maxBytes`, and Azure refuses `contentType`.
- **mail-plugin** (M149, !26) — `MailPluginOptions.interceptors` runs app-owned hooks in order
  before a send — each returns the message or `false` to cancel — and the plugin emits `sending`,
  `sent`, `failed` and `cancelled` through `CAPABILITIES.MAIL_EVENTS`, carrying only the envelope,
  never the body or attachment bytes. A list over 1000 entries keeps its first 1000;
  `envelope.truncated` counts the rest.
- **mail-plugin** (M149, !26) — Stop drains mail events at stopping and again at shutdown (5 s
  each), with one warning per drain that abandons deliveries.
- **cloudflare-plugin** (M149, !26) — `WorkersQueue` gains the job timeout and refuses a priority
  above 0, the limiter and `getJob` by name; `WorkersBroker` gains `delayMs` (`delaySeconds`, at
  most 86400) and platform batch consumption; `R2Storage.putStream` streams through the binding, and
  R2 refuses signed uploads.
- **cli** (M143f, !25) — `g module`, `g job` and `g event-handler` take `--fields name:type[,…]`: a
  type is `string`, `number` or `boolean`, and a trailing `?` marks the field optional.
- **cli** (M143f, !25) — Unknown commands, schematics and `add` packages get a "Did you mean"
  suggestion.
- **common** (M148, !23) — The authentication event contract: `AuthenticationEvent` (`signed-in` /
  `sign-in-failed` / `signed-out`), `AuthenticationEventMethod`, `AuthenticationEventReason` (the
  closed 25-value refusal set) and `IAuthEventSource`.
- **auth-plugin** (M148, !23) — `AuthPlugin({ signIn })` registers `IAuthEventSource` under
  `CAPABILITIES.AUTH_EVENTS`: sign-ins, refusals and sign-outs are delivered after the response, in
  emission order, with listener calls bounded at 5000 ms and the backlog at 1000 events per class; a
  failed event never carries the submitted identifier or secret.
- **audit-plugin** (M148, !23) — `AuditPlugin({ record: { authentication: true } })` subscribes to
  `CAPABILITIES.AUTH_EVENTS` (an optional dependency) and records each delivered authentication
  event as an audit row
  `{ action: sign-in | sign-in-failed | sign-out, resource: 'session', result, userId?, metadata: { method, reason?, tenantId? } }`;
  starting without the source refuses with `AuditRecordingUnavailableError`.
- **auth-plugin, common** (M147, !21) — `AuthPlugin({ signedValues })` registers `ISignedValues`:
  purpose-bound signed values no JWT verifier parses, and signed route URLs checked by
  `requireSignedUrl` (`RequireSignedUrlOptions`, `SignedValuesOptions`, `SignValueOptions`,
  `VerifyValueOptions`, `SignUrlOptions`, `VerifyUrlOptions`, `SignedValueResult`).
- **auth-plugin, common** (M147, !21) — `AuthPlugin({ accounts })` registers `IAccountFlows`:
  password reset and email verification mailed as single-use links over an `AccountDirectory`
  (`AccountRecord`, `AccountFlowsOptions`, `AccountFlowOptions`, `AccountMailOptions`,
  `PasswordResetOutcome`, `EmailVerificationOutcome`, `EmailVerificationSendOutcome`,
  `AccountFlowConfigurationError`).
- **auth-plugin** (M147, !21) — `RefreshTokenOptions.sessionStamp` revokes a refresh-token family
  once the user's session stamp changes, so a password reset ends refresh tokens too.
- **session-plugin, auth-plugin, common** (M147, !21) — Remember-me: `ISession.setPersistence`
  (`SessionPersistence`) chooses a persistent cookie (`rememberMaxAge`) or a browser-session cookie,
  and `signIn({ remember })` chooses for it.
- **secrets-plugin** (M147, !21) — `provider: 'credentials-file'` reads an AES-256-GCM encrypted
  credentials file (`CredentialsFileOptions`), with `generateCredentialsKey`, `sealCredentials`,
  `openCredentials` and `CredentialsFileError` (`CredentialsFileErrorReason`).
- **cli** (M147, !21) — `setu credentials init` writes its key into the project's dotenv file (new
  files owner-only, gitignored, empty example row), printed only for a project loading none.
  `setu add auth --signed-values` writes `signedValues: {}` with a distinct `SIGNING_SECRET`;
  `setu add session --remember <seconds>` writes `rememberMaxAge` or names an unreadable `maxAge`;
  `setu add auth` prints the password-reset recipe.
- **cli** (M147, !21) — With an unreadable `setu.workspace.json` above a project at or under
  `apps/<name>`, `setu add auth`, `setu add session` and `setu credentials init` exit 1 before
  writing; `setu add --dry-run` prints no "Added …" lines and says "would create" for files that do
  not exist.
- **cli** (M143e follow-ups, !20) — `setu check --no-silence` ignores the checkout's
  `.setu-ts/check.json`, invalid file included, so a CI run on an unreviewed pull request cannot be
  silenced by it; `--no-silence=<value>` is refused with exit 2.
- **database-plugin, multi-tenancy-plugin** (M148, !23) — `createDatabaseTenantDataStore` serves
  `SchemaPerTenant` on Drizzle/PostgreSQL through `SET LOCAL search_path`, refusing a second tenant
  in one transaction with `TenantSchemaConflictError`, and the database strategy through
  `DatabaseTenantDataStoreOptions` (`databases`, `maxOpen`, `acquireTimeoutMs`, `onClose`): an id
  outside `^[A-Za-z0-9_-]{1,128}$` is `TenantIdRefusedError` (404) before building; at capacity
  `acquire` waits up to `acquireTimeoutMs` (default 30 000), then 503s; `onClose` ends the
  application's pool.
- **audit-plugin** (M148, !23) — `record.dataChanges` (`AuditRecordOptions`) audits each write to a
  listed entity inside its transaction, refusing to start with `AuditRecordingUnavailableError`;
  `connection` names the `DatabasePlugin` instance to record from (`'default'` is the default);
  `integrity` (`AuditIntegrityOptions`) signs entries that `verifyAuditEntries` returns an
  `AuditVerification` for.
- **audit-plugin** (M148, !23) — `bigint` values are stored as decimal strings and binary as base64,
  in `before`, `after` and `metadata`, for both `log()` and automatic recording; the integrity MAC
  covers that stored form.
- **database-plugin, common** (M148, !23) — `CAPABILITIES.DATA_CHANGES` serves an
  `IDataChangeSource`: `subscribe` delivers a `DataChangeEvent` for each repository write to a
  listed entity, inside the write's transaction, with `DataChangeSubscription` choosing the entities
  and the `before` row; encrypted fields arrive as `'[encrypted]'`. A watched write through
  `db.getRepository()` inside an open transaction throws `OuterWriteInTransactionError`.
- **common, database-plugin** (M148, !23) — `CAPABILITIES.TRANSACTION_SCOPE` serves an
  `ITransactionScope`: `onSettled(callback)` registers the callback on every transaction open in the
  caller's async context and runs it after all have ended, with `committed` true only when all
  committed; `false` when none is open; `isOpen()` reports whether one is open. The default instance
  registers the bare token, a named one `transaction-scope.<name>`.
- **cache-plugin** (M148, !23) — `getOrSet` takes `GetOrSetOptions`
  (`{ ttlSeconds, staleSeconds }`): a stale hit serves the old value while one background refresh
  runs, and the refresh writes only over the stale entry it replaces (a `delete`, `set` or `clear`
  wins only before the refresh's re-read). `store: 'custom'` wraps an application-built
  `ICacheStore`, such as a BentoCache instance.
- **cache-plugin** (M148, !23) — Inside an open transaction `getOrSet` runs its loader joined (it
  sees the caller's own writes, unshared with other callers' misses) and the settle callback alone
  decides its cache write — queued, run in order, handed to `waitUntil`, failures warned; a stale
  hit refreshes after the transaction ends.
- **cache-plugin** (M148, !23) — `set`, `delete` and `clear` cancel after-commit writes waiting for
  their key (`clear`: every key); inside an open transaction `delete` and `clear` run again after it
  settles. An explicit `transactionScope` is a startup dependency; the default stays optional.
- **common, runtime** (M148, !23) — Runtimes add `createAsyncContext()` returning an
  `IAsyncContext`: `run(value, fn)` installs a value for the callback and everything it schedules,
  and `get()` reads it. `DatabaseService` holds one per service, the seam a nested `transaction()`
  joins.
- **common, kernel** (M143s, !16) — `IRequestContext.route` holds the matched route's registered
  pattern, group prefix included; it is `undefined` before routing and on a 404.
- **common, view-plugin, decorator-plugin** (M143s, !16) — `resolveViewEngine(services)` is the one
  view-engine lookup `renderView` and `@Render` use. With a `@Render` route, an engine that cannot
  be built now fails the start.
- **common, validation-plugin** (M143s, !16) — `IValidationService.validateAsync` (optional) runs
  asynchronous rules, and the validation middleware calls it first; `validate` refuses a schema with
  an asynchronous rule.
- **kernel, testing** (M143s, !16) — `InjectRequest.signal` lets an injected request abort, and
  `inject()` reads a web `Request` body as bytes, so a binary body arrives unchanged.
- **decorator-plugin** (M143s, !16) — `@ApiTags` also works on a method, after the controller's
  tags, and `@ApiOperation({ tags })` adds operation tags.
- **rest-starter, microservice-starter, full-stack-starter** (M143s, !16) — `StarterComposition`:
  pass `{ errorHandlerInstalled: true }` as the second argument of `buildRestPlugins`,
  `buildMicroservicePlugins` or `buildFullStackPlugins` when you install the RFC 9457
  `errorHandler`.
- **cli** (M143g, !14) — `setu check` reports `setu.E019` when `setu.config.ts` registers by hand a
  plugin its starter already registers, which fails at startup as a duplicate plugin name; configure
  it through the starter's option instead.
- **cli** (M143g, !14) — `setu generate policy <name>` writes `src/policies/<name>.policy.ts`, a
  pass-through middleware for one page (`pagePolicies`) or one route's `middleware` list; it needs
  no plugin and no barrel, and the `setu generate middleware` notices point to it.
- **cli** (M143g, !14) — A page may import a module under `src/shared/` by value
  (`~kernel/shared/…`), and `setu check` (E017) then checks that module's own imports, transitively,
  reporting each violation once per shared module that makes it.
- **cli** (M143g, !14) — `setu check` compares each CLI-owned file with what `setu sync` would
  write, by parsed statements: a removed, added or reordered statement is `setu.E003` listing each
  line, and `setu sync` and `setu generate` print what they would remove before rewriting, in a dry
  run too.
- **cli** (M143g, !14) — `setu check` and `setu sync` read no project file through a symbolic link:
  a CLI-owned file, `setu.config.ts` or a scanned controller file that is a link, or sits under one,
  is reported unreadable (`symbolic-link`) without being opened.
- **cli** (M143g, !14) — A file in `src/controllers/` or a module directory that is not a
  `.controller.ts` file, no sibling imports, and exports a `register<Name>Routes` registrar no other
  file reaches is `setu.W005`, with the rename to make; an aggregator is not reported.
- **queue-plugin** (M143v, !17) — `QueuePluginOptions.drainTimeoutMs` (default `10000`; `0` does not
  wait, anything else a `RangeError`) bounds how long the queue's shutdown drain waits for running
  jobs; budget it with the kernel's `StartOptions.drainTimeoutMs` and the shutdown hooks inside the
  orchestrator's grace period.
- **scheduler-plugin, common, decorator-plugin** (M145, !5) — Cron jobs read their expression in an
  IANA time zone: `SchedulerPlugin({ timeZone })` sets the default (still `'UTC'`),
  `CronScheduleOptions.timeZone` and `@Cron(expr, { timeZone })` set it per job, `CRON_PRESETS`
  names common expressions, and `@Delay(delayMs, options?)` registers a one-shot job.
- **common** (M143l Core follow-up, !3) — `RouteResponseDocumentation` gains an optional `content`
  map naming the response's media types, and the new `RouteMediaTypeDocumentation` type: an entry
  with no `schema` is the OpenAPI 3.1 form for raw bytes, e.g. `application/pdf`.
- **openapi-plugin** (M143l, !3) — `OpenApiResponseMediaTypeObject`
  (`{ schema?: OpenApiSchemaObject }`) is the type of each entry in a response's `content` map: an
  entry with no `schema` documents raw bytes. It is the response-side sibling of
  `OpenApiMediaTypeObject`.
- **common** (M143l, !3) — `FORM_JSON_METADATA`, `FormJsonMetadata`, `withFormJsonMetadata` and
  `formJsonMetadataOf` brand a form's JSON part; `JSON_SCHEMA_BRAND`, `withJsonSchema` and
  `jsonSchemaOf` mark a plain JSON Schema that `ZodToOpenApi.transform` passes through verbatim; and
  `computeETag`, `shouldReturn304`, `formatHttpDate` and `ConditionalOptions` move from
  `@setu-ts/static-plugin`, now honouring `If-Modified-Since` only as an HTTP-date.
- **openapi-plugin** (M143l, !3) — `OpenApiPluginOptions.documents` publishes part of the API as its
  own document, listed in the same Swagger UI: `OpenApiDocumentDefinition` names it by `prefixes`,
  and `OpenApiService.getDocument(name)` returns one. `SwaggerOptions` gains `primary` and
  `persistAuthorization`, `SwaggerUiOptions` gains `urls`, `primaryName` and `persistAuthorization`,
  a document naming an undeclared scheme is refused (`OpenApiDocumentOptionsError`), and
  `OpenApiGeneratorOptions.onWarning` receives the generator's warnings.
- **openapi-plugin** (M143l, !3) — The derived `Idempotency-Key` header parameter (a route carrying
  `idempotent()`) now carries the vendor extension `x-setu-idempotency-key: true`; `required` is
  unchanged.
- **openapi-plugin** (M143l, !3) — A route that uploads through `createUploadMiddleware` is
  documented as `multipart/form-data` only: the generator reads the upload brand each middleware
  carries (`uploadMetadataOf` from `@setu-ts/common`) and documents every field as a binary file;
  the declared body is merged into one flat object, never `allOf`.
- **validation-plugin** (M143l, !3) — `formJson(schema)` from `@setu-ts/validation-plugin/zod`
  parses and documents a JSON part of a form body: a string part is parsed with `JSON.parse` and
  validated with `schema`, and the handler receives the parsed object.
- **auth-plugin** (M143l, !3) — `RequireAuthOptions.strategies` names the strategies whose principal
  a route accepts (`jwt`, `issuers`, `api-key`, `session`, `auth-session`, or a custom strategy's
  `name`); a principal authenticated by a strategy that is not listed is treated as unauthenticated
  with `401`.
- **auth-plugin** (M143l, !3) — `ResourceServerOptions.resourceHosts` is a predicate over the
  request's `RequestOrigin`: when set, a matching non-base origin is served a metadata document and
  challenge for the substituted resource, and a token whose `aud` is that resource is accepted on
  that host's requests only.
- **react-router-plugin** (M143l, !3) — `PagePolicy.intent` names the action intents a page policy
  guards: when set, the policy runs only on action requests whose body names one of the listed
  intents, and fail-safe on a missing or garbled field; `on` must be `'action'` or unset.
- **full-stack-starter** (M143l, !3) — `FullStackStarterOptions.localization` registers
  `LocalizationPlugin(options.localization)`, and with it set the starter also registers the
  request-bound `REQUEST_LOCALIZER`, so a loader reads the request's localizer with
  `getService(context, REQUEST_LOCALIZER)`; an app that registers the plugin itself must not also
  pass the option.
- **decorator-plugin** (M143l, !3) — `@ApiResponse({ content })` names the response media types:
  `ApiResponseConfig.content` is emitted as the OpenAPI response's `content` object, e.g.
  `application/pdf` for a download route.
- **decorator-plugin** (M143l, !3) — `@Subscribe(topic, { fanOut: true })` warns when the broker
  does not confirm fan-out, naming the topic and the handler.
- **mcp-plugin** (M143l, !3) — The MCP endpoint's `POST` is documented with a JSON-RPC 2.0 request
  body and its responses (`200` with `application/json` and `text/event-stream`, `202`, `400`,
  `401`, `403`, `406`, `413`, `415` and `500`); a JSON-RPC batch is a legacy-era form, passed to the
  SDK.
- **common, static-plugin, react-router-plugin** (M146, !9) — `sendStaticFile` (with
  `SendStaticFileOptions`) is the one static-file responder: precompressed sidecars,
  `ETag`/`Last-Modified` with 304, a single `Range` with 206, and a stream above 1 MiB where the
  file system can stream. React Router's hashed assets and public files now use it, so they
  revalidate with a 304; `publicFiles` takes `ReactRouterPublicFilesOptions` with `cacheControl`.
- **http-security-plugin, common, react-router-plugin** (M146, !9) — A per-request
  Content-Security-Policy nonce: `contentSecurityPolicy.nonce` appends a fresh `'nonce-…'` to
  `script-src`; the policy gains `reportOnly`, `workerSrc`, `manifestSrc`, `frameAncestors`,
  `baseUri`, `formAction`, `upgradeInsecureRequests`, `crossOriginOpenerPolicy`,
  `crossOriginEmbedderPolicy` and `crossOriginResourcePolicy`. `cspNonceOf(ctx)` (with
  `CSP_NONCE_STATE_KEY`, `CspNonceSlot`, `markPerVisitorResponse` and `PRIVATE_NO_STORE`) reads the
  nonce and marks the response `private, no-store`; React Router exposes `cspNonceContext`.
- **cli** (M146, !9) — A new full-stack project sends a nonce-based CSP (`'strict-dynamic'`),
  enforced everywhere except the Vite development server, where it is report-only;
  `app/lib/nonce.ts` hands the nonce to the inline theme script, and `setu add view` puts it on the
  layout's inline scripts.
- **common, database-plugin, secrets-plugin** (M146, !9) — Field-level encryption:
  `DatabasePlugin({ encryption })` stores named fields as AES-256-GCM ciphertext and reads them back
  decrypted; `blindIndex` answers equality, other queries throw `EncryptedFieldQueryError`;
  `FieldDecryptionError` (`FieldDecryptionFailure`), `FieldEncryptionConfigError` and
  `EncryptedFieldOperation` never name the value. Keys: `IFieldKeyring` from `createFieldKeyring`
  (`FieldKeyMaterial`, `assertFieldKeyIds`), provided by `SecretsPlugin({ fieldKeys })`
  (`SecretsFieldKeysOptions`) under `CAPABILITIES.FIELD_KEYRING`. Types:
  `DatabaseEncryptionOptions`, `EncryptedEntityOptions`, `EncryptedFieldOptions`.
- **common, kernel, runtime, cloudflare-plugin** (M143o, #619) — Optional
  `IRuntimeServices.waitUntil` keeps an invocation alive after its response; Workers sets it from
  `waitUntil` passed to `RuntimePlugin` (also `CreateRuntimeServicesOptions` and
  `CloudflareRuntimeOptions`), and the kernel hands it the `ctx.defer` cleanups that run after the
  response.
- **common, websocket-plugin, cloudflare-plugin** (M143o, #619) — `IRealtimeConnectionLink`,
  `IRealtimeLinkBackplane` and `hasConnectionLinks` give each WebSocket connection its own link;
  `WebSocketRoomsUnavailableError` is thrown by `ws.room()`/`ws.peek()` on Workers without the
  Durable Object arm. The queue arm gains `maxRetries`, `deadLetterQueue` and `retryDelaySeconds`
  (`RetryDelaySeconds` on `WorkersQueueOptions`); `cacheApiKey`/`purgeCacheApi` (with
  `CacheApiKeyInput`, `PurgeCacheApiTarget`) evict edge-cache entries, `isServiceBinding` checks a
  binding, and `cacheApiMiddleware` gains `credentialCookies`.
- **common** (M143h, #621) — `ERROR_TYPE_BASE` is the literal `https://setu-ts.dev/errors`, now
  shared with exceptions; `DATABASE_PROBLEM_TYPES` is the frozen table of eleven `{ type, title }`
  entries, each frozen too; `AuditLogOptions` supplies the optional `{ scope?: IOutboxWriteScope }`
  argument to `IAuditLogger.log`.
- **database-plugin** (M143h, #621) — `ForeignKeyViolationError` (409) and `NotNullViolationError`
  (400), with optional entity/cause; `SerializationConflictError.reason` selects write-conflict or
  lock-timeout, `DatabaseUnavailableError.reason` unreachable or pool-saturated,
  `DatabaseTimeoutError.reason` bound or connection-lost. `PrismaRepository` and `DrizzleRepository`
  accept an optional adapter-type argument.
- **audit-plugin** (M143h, #621) — `DatabaseAuditStorage.appendIn(scope, entry)` writes the
  stamped/redacted row through the caller's transaction; `AuditScopeUnsupportedError` identifies a
  scoped write to memory, log or file storage.
- **Documentation** (M143h, #621) — Database problem types and client actions have a guide and
  navigation entry; the durable-run budget recipe shares one quota at composition and imports the AI
  guide's saved middleware and usage modules.
- **service-discovery-plugin** (M143c, #618) — `resolveTimeoutMs` (2000 ms, `0` unbounded) and
  `emptyAnswerGraceMs` (30000 ms, `0` immediate), per-name refresh retry spacing and `staleForMs`;
  direct `new DnsProvider(...)` construction refuses non-finite or out-of-range `resolveTimeoutMs`
  (0–2147483647) with `RangeError`.
- **worker-pool-plugin** (M143r, #614) — `WorkerRunOptions.signal` cancels a call with
  `signal.reason` unchanged: pre-aborted work is not queued, queued work is withdrawn, and a running
  call's worker is terminated and replaced as on timeout. A `signal` that is not an `AbortSignal` of
  this realm rejects the call with `TypeError` before it is admitted.
- **common, runtime, kernel** (M143, #613) — Optional `IRuntimeServices.createDnsResolver` and
  `DnsResolverOptions` select IP-literal name servers with a whole-lookup bound on Node, Bun and
  Deno. `UNPROCESSED_HEADER` and `UNPROCESSED_SHUTDOWN` export the reserved
  `x-setu-unprocessed: shutdown` marker set on the kernel's pre-pipeline drain answer.
- **common** (M143r, #614) — `StorageObjectNotFoundError` (a `404` status hint, the key in `message`
  and on `.key`, never in the served body) and the upload brand `UPLOAD_METADATA` /
  `withUploadMetadata` / `uploadMetadataOf` (typed `UploadMetadata`), which `createUploadMiddleware`
  now carries.
- **storage-plugin, secrets-plugin, mail-plugin** (M143r, #614) — `requestTimeoutMs` on the `s3`,
  `b2`, `gcs`, `azure`, `aws-kms`, `gcp`, `ses` and `sendgrid` arms (storage 30 s, secrets 5 s, mail
  15 s; `0` disables); `endpoint` on `gcs` (with `endpointAuth`), `azure` and `ses`;
  `disableChallengeResourceVerification` on `azure` secrets; SMTP's `connectionTimeoutMs`,
  `greetingTimeoutMs`, `socketTimeoutMs` and `dnsTtlMs` (runtime `SmtpRuntime`);
  `exposeCatalogues.keyPrefixes` on the localization route.
- **storage-plugin, secrets-plugin, mail-plugin** (M143r, #614) — The `gcs` and `azure` storage
  arms, the `aws-kms`, `gcp` and `azure` secrets arms and the `ses` mail arm report reachability;
  each reads reachable when the backend answers: an HTTP status below `500`, or for `gcp` any gRPC
  code but `UNAVAILABLE` and `DEADLINE_EXCEEDED`.
- **common, sdk** (M143 Core follow-up, circuit breaker, #612) — `CircuitBreakerPolicy` gains a rate
  arm, `{ failureRateThreshold, minimumCalls, timeout, resetTimeout }` (`CircuitBreakerRatePolicy`),
  beside the count arm (`CircuitBreakerCountPolicy`): a breaker can trip on a failure rate.
  `createBreakerWindow(policy, now)` (an `IBreakerWindow`) is the shared trip rule, also
  `@setu-ts/common/breaker-window`; `breakerPolicyRangeError(policy)` is the one check, and the SDK
  client's `circuitBreaker` takes either arm.
- **resilience-plugin** (M143c, #618) — Count and failure-rate breaker policies run through
  `createBreakerWindow`; rate policies count successes toward `minimumCalls` and use ten buckets
  with bucket-granular expiry. Invalid defaults fail at registration and invalid explicit policies
  fail at `wrap()` through `breakerPolicyRangeError`.
- **service-discovery-plugin** (M143c, #618) — DNS `servers` selects IP-literal name servers through
  `runtime.createDnsResolver` (Node, Bun, Deno); `resolveTimeoutMs` bounds the whole lookup with one
  attempt each. Reads and watches share one pending raw DNS lookup per name; discovery close
  invalidates all watches before attempting every stop.
- **grpc-plugin** (M143c, #618) — Unary `Unavailable` with exactly `x-setu-unprocessed: shutdown` is
  resent once on a new pick within the remaining deadline, regardless of wire status; streaming
  calls and unmarked errors are not resent. The reserved header claims no processing; applications
  setting it on their own `Unavailable` get the same resend.
- **common, kernel, runtime** (M143i, #611) — An uncaught exception or an unhandled rejection leaves
  a `fatal` line, `Process failed`: `IRuntimeServices.onFatalError` (with `FatalErrorOrigin`)
  observes it (Node, Deno, Bun). `StartOptions.drainTimeoutMs` sets the drain bound (default 10
  000); `RuntimeSignal` adds `'SIGHUP'`; `IRuntimeServices.unrefTimer`/`IHttpAdapter.beginDrain` let
  the process exit or drain with `GOAWAY`; `IPluginContext.signal` aborts when `stop()` is called
  during `start()`, rejecting with `StartCancelledError`.
- **react-router-plugin** (M142, #604) — `serviceCall(request, work)` keeps a service refusal's
  status in a loader, action or resource route: an error carrying a 4xx status hint is thrown as an
  RFC 9457 Problem Details `Response`. `pageAction(intent, work)` returns a refusal to the form as
  `{ ok: false, intent, error, status }` (`PageActionResult`); a fault, 5xx included, is rethrown by
  both.
- **cli** (M142, #604) — `setu check` warns `setu.W007` when a module under `app/` calls `fetch` on
  a path under `/api/`: a page writes through its action. `setu g module --page` writes
  `test/support/pages.ts` (`postForm`, and `pageData`).
- **Documentation** (M142, #604) — A new guide, [Pages that write through actions](docs/pages.md):
  forms, refusals, uploads, downloads, streams, sign-out and testing pages; `docs/ai.md` shows the
  chat stream from a full-stack page.
- **database-plugin** (M143q, #617) — DynamoDB, Cosmos DB and Bigtable arms take `requestTimeoutMs`
  (default 15 000 ms, `0` disables), `clientOptions`, and (DynamoDB, Bigtable) `readinessEntity`;
  the three adapters gain a readiness probe, so `/ready` reports a stopped store. A unit of work on
  the three stores can carry `updateWhere` / `deleteWhere`: a commit that loses the predicate throws
  `SerializationConflictError` (409).
- **queue-plugin** (M143p, #616) — `SnsPublisher.publishJob(name, data, options?)` publishes the job
  envelope `SqsQueue` reads, and `SqsQueue` reads it through a raw or a wrapped (SNS `Notification`)
  subscription; `SnsPublisherOptions.telemetry` carries the trace in the envelope and
  `SnsPublisherOptions.runtime` supplies job ids. `SqsDeadLetterTargetMissingError` and
  `SqsDeadLetterTargetMissingReason` are exported; `ISqsTransport` gains
  `getQueueAttributes`/`getQueueUrl`.
- **common, messaging-plugin** (M143p, #616) — `SubscribeOptions.fanOut` asks a broker for a
  subscription that receives every message published after it subscribed; `ISubscription.fanOut`
  confirms the broker gave one, and `fanOut` with `queue` throws `RangeError`. `IRedisStreamsClient`
  gains `xread`/`xrevrange`. Pub/Sub gains `consumerRetry` and `deadLetterTopic`; new errors
  `UnroutableMessageError`, `OutboxPublisherConfirmsRequiredError`,
  `PubSubDeadLetterTopicMissingError` and types `PubSubCreateOptions`, `PubSubOpenOptions`;
  `QueueSettlementState` gains `'discarded'`.
- **realtime-backplane-plugin** (M143p, #616) — `maxFrameAgeMs` (opt-in, default `0`) on the
  `'messaging'` and `'redis'` transports drops a frame older than the bound by the receiver's clock;
  frames carry the sender's `sentAtMs`. `BackplaneFanOutUnsupportedError` and `BackplaneReporter`
  are exported; `createBackplane`, `MessagingBackplane` and `RedisBackplane` take an optional `now`
  clock.
- **common** (!29) — `IDatabaseAdapter` gains the optional `entityKey(entity)`, the key of the table
  an entity name reaches. Field encryption and data-change hooks match names through it, so every
  name the adapter keys alike is covered, and two `encryption.entities` entries keyed alike fail
  start with `FieldEncryptionConfigError`. Adapters without it match exact names.
- **common, resilience-plugin** (#631) — `IResilienceService.policy(options)` returns a reusable
  `IResiliencePolicy` whose `execute(fn, signal?)` runs calls with per-request arguments through one
  shared breaker, bulkhead and retry policy.

### Changed

- **cli** (#635) — The generated agent brief points `setu check --json` findings at the bundled
  `setu-check` skill and names `setu generate policy`, the transaction and cache decorators, the
  ingress decorators registered through `DecoratorPlugin({ ingress })`, the `@setu-ts/testing`
  fakes, the Workers `setu add` refusals and `setu client --document`.
- **decorator-plugin** (#630) — Class-level `@UseGuards` and `@UseMiddleware` are accepted on a
  class listed in `controllers` with HTTP routes whose ingress is queue, scheduler, event, messaging
  or CQRS; a gateway class refuses them — the declaration would guard the HTTP routes only, never
  the handshake — as do a gRPC class and a listed class with no HTTP routes.
- **cli** (M143j, !32) — The generated full-stack entry exports `streamTimeout = 5_000` and renders
  under one abort signal combining the request's with a timeout one second past it: a RETURNED
  loader promise ends the render one second after the data stream stops; a loader that AWAITS a
  never-settling promise holds the request before the entry runs.
- **cli** (M143j, !32) — Every template's `setu build` bundles with source maps carrying no source
  text and reads `SETU_SOURCE_MAPS`: unset or empty writes them, `off` turns them off for the server
  bundle and full-stack Vite build; any other value is a usage error. With `off`, `setu build`
  removes earlier maps from `dist/` and `build/server/`; React Router empties `build/` itself.
- **cli** (M143j, !32) — The generated full-stack app sets `csrfContext` to a getter, so the CSRF
  token is minted only when a page renders a form — an anonymous page that renders none sets no
  cookie — and the app ships a favicon.
- **cli** (M143j, !32) — The generated `main.ts`, the full-stack `dev.ts` and the devtool's
  generated `main.dev.ts` loop over `SIGTERM`, `SIGINT` and `SIGHUP`, install the loop before
  `app.start()`, pass `drainTimeoutMs: 10_000`, and treat a cancelled start — `StartCancelledError`
  — as a clean stop: one info line, exit 0.
- **cli** (M143j, !32) — Generated Deno projects carry `"unstable": ["no-legacy-abort"]` in
  `deno.json`, and `check` runs the CLI through the project lock — the import pins `@setu-ts/cli` to
  the exact version — instead of `-A --no-lock`.
- **cli** (M143j, !32) — Generated Workers queues take their names from the project
  (`<name>-messages`, `<name>-jobs`, `<name>-jobs-dlq`), the jobs queue gains a dead-letter target
  (`maxRetries: 3`, `deadLetterQueue: 'JOBS_DLQ'`), and the messages consumer runs
  `max_batch_size = 10`. The project name is capped at 54 characters so every queue name fits
  Cloudflare's 63.
- **cli** (M143j, !32) — Generated Workers projects document calling another Worker through a
  service binding: a commented `[[services]]` stanza in `wrangler.toml`, a README section replacing
  the static discovery map, and a test-harness comment saying to list a bound Worker.
- **cli** (M143j, !32) — Generated Workers projects set `compatibility_date = "2026-10-23"` and the
  `enable_request_signal` flag, so a client abort reaches the kernel, and the Workers
  `RuntimePlugin` receives `waitUntil` from the shared runtime wiring.
- **cli** (M143j, !32) — Generator comments and `setu add` guidance are corrected: the Workers room
  comment names the `durableObject` arm, the cron comment shows `new WorkersCron({ logger })`, and
  the Bigtable guidance names `apiEndpoint`, with both database arms naming `readinessEntity`.
- **cli** (M143k, !28) — `setu new` at a terminal asks for the project name when it is omitted,
  checks the flags before asking and each answer before the next, and applies a question with one
  possible answer without asking it.
- **cli** (M143k, !28) — `setu add` applies a choice narrowed to one value without asking, and a
  cancelled question prints `Cancelled; nothing was written.`
- **cli** (M143k, !28) — The full-stack agent brief guards pages with route middleware and describes
  `pagePolicies` as kernel middleware for one operation; run `setu agents` to refresh it.
- **cli** (M143k, !28) — `setu agents --check` passes a brief that differs only in the version its
  heading stamps, printing one line naming both versions; a CLI upgrade alone no longer fails the
  check.
- **cli** (M143k, !28) — `setu` does not prompt when the `CI` environment variable holds a non-empty
  value other than `0` or `false` (any letter case), even at a terminal; prompts need a terminal and
  `CI` unset, empty, or `0`/`false`.
- **cli** (M143k, !28) — A failed `setu add` write names the file it could not update instead of
  naming only the manifest.
- **cli** (M143k, !28) — The next-step `cd` hints `setu new` and `setu generate app` print name the
  project directory relative to the working directory the command ran from.
- **cli** (M143k, !28) — `setu client` errors name the operation they came from, prefixed with its
  `METHOD /path`.
- **cli** (M143k, !28) — `setu build` refuses a worker task reference whose target file does not
  exist, naming the file and line.
- **cli** (M143k, !28) — `setu devtool enable` refusing a `dev` script of the shape `setu` writes
  (an earlier `setu`, a hand edit or a changed `envFilePath`) says so and prints the line to use
  instead.
- **cli** (M143k, !28) — `setu devtool enable` keeps a setu-shaped `dev` script as written when the
  configuration's `envFilePath` is not literal paths; with no script, or a kept script with a
  refused env-file value, the refusal names the `package.json`, the configuration and the line to
  write (with a `{file}` placeholder); any other script is refused with that line.
- **cli** (M143k, !28) — `setu check` and `setu agents` share one bounded workspace walk, and the
  walk climbs native Windows paths.
- **cli** (M143k, !28) — Every read of the `setu.workspace.json` a command targets is bounded and
  regular-file-only: a link, a file over 1 MiB, a non-regular file, invalid UTF-8 or an unreadable
  file is refused by name.
- **cli** (M143k, !28) — The workspace walk passes an unreadable `setu.workspace.json` ancestor over
  with one warning per path and continues; linked, oversized, non-regular and non-UTF-8 ancestors
  are skipped quietly.
- **cli** (M143k, !28) — An unusable `setu.workspace.json` is now named by its cause; the
  `not a Setu workspace` conclusion prints only when the manifest is absent or malformed.
- **sdk** (M143k, !28) — `OpenApiCodegenError` messages no longer embed the failing operation's path
  and method; the error carries them as its `path` and `method` fields.
- **validation-plugin** (M143k, !28) — `formJson` accepts a JSON-typed file part: its MIME essence
  must be `application/json` or a `+json` suffix, its bytes decode as strict UTF-8 and parse like a
  string part; a file part of any other type is the same single `Expected a JSON value` issue.
- **messaging-plugin** (M149, !26) — A custom broker's `subscribeBatch` refuses out-of-range
  `maxSize` or `maxWaitMs` with `RangeError` before the broker is called, and passes it a frozen
  copy of the validated options.
- **cli** (M143f, !25) — Generated tests build the application through a create-only
  `test/support/app.ts` (`createTestApplication()`), and `setu add`'s offline-test guidance names
  that file.
- **cli** (M143f, !25) — `--dry-run` reports `would create`, `would update` and `unchanged` from the
  bytes the real run writes, on every command that writes files but `build`, whose plan names its
  entries and externals; a collision or a target behind a link prints only its refusals and exits 1.
- **cli** (M143f, !25) — `setu add queue` lists the jobs already in `src/jobs/index.ts`, and a
  standalone `g job` file also exports `create<Name>JobProcessor`.
- **cli** (M143f, !25) — A generated module's `update` applies every field of the update schema, not
  only `name`.
- **cli** (M143f, !25) — A generated full-stack PATCH applies only the fields the body sends, so one
  without `name` answers 200, not 400; POST and PATCH refuse a body that is not a JSON object.
- **cli** (M143f, !25) — `g schema --module` refuses a name that shadows the module's own schemas:
  the name itself, or its singular/plural pair.
- **cli** (M143f, !25) — `g job` on Cloudflare Workers names why the queue is unavailable instead of
  suggesting `add queue`.
- **cli** (M143f, !25) — `g migration` refuses a name an existing migration already uses, before any
  file is planned, dry run included.
- **cli** (M143f, !25) — Generated files no longer carry internal tracker ids in their comments.
- **cli** (M143f, !25) — `g app` asked for a Cloudflare Workers member in a workspace suggests
  `setu new <name> --runtime cloudflare-workers`: a Worker is its own deployment, not a member.
- **database-plugin** (M148, !23) — A data-change listener rejection the `db.transaction()` work
  catches now marks the transaction rollback-only: the commit throws `TransactionRollbackOnlyError`
  and the write rolls back, instead of committing over the failed delivery.
- **kernel** (M143s, !16) — Every stopping, shutdown and close hook now runs even when one fails;
  one failure is rethrown as itself, several reject together as an `AggregateError`.
- **runtime, kernel** (M143s, !16) — `stop()` resolves once the server has closed on Node and Bun:
  connections still open after 1 s are ended, and it resolves with a warning if the close takes
  another second.
- **kernel** (M143s, !16) — `EnvVarSpec.default` is written into the environment (`process.env` on
  Node and Bun) when the variable is absent; a default that fails its `type` fails the start.
- **kernel** (M143s, !16) — `router.group()` refuses a third argument; set `middleware` on each
  route instead.
- **decorator-plugin** (M143s, !16) — A gateway with two `@OnOpen`, `@OnMessage` or `@OnClose`
  handlers is refused at start.
- **microservice-starter** (M143s, !16) — `messaging`, `queue`, `resilience` and `telemetry` are
  always registered; an omitted or `null` option selects the plugin defaults. Compose from
  `buildRestPlugins()` to leave one out.
- **resilience-plugin** (M143v, !17) — `wrap()` refuses a `timeout` outside a finite number above 0
  and at most 2147483647 ms, and bulkhead bounds (`maxConcurrent`, `maxQueue`) that are not safe
  integers of at least 1 and 0 respectively (or `Infinity`) — each a `RangeError` at `wrap()`, and
  at `ResiliencePlugin` registration for an invalid `defaultBulkhead`.
- **cloudflare-plugin** (M143v, !17) — The Workers KV cache store follows the `ICacheStore.set` TTL
  rule exactly: a `NaN` or infinite TTL — on `set`, or the configured `defaultTtlSeconds` at
  construction and plugin registration — throws a `RangeError` before any KV call, and a TTL of zero
  or less deletes the key and writes nothing instead of writing an already-expired envelope.
- **auth-plugin** (M143t, !12) — Each `rateLimitMiddleware` counter key now reads
  `p:<length of policyName>:<policyName>|w:<windowMs>|<keyGenerator(ctx)>`; limiters sharing one
  `store` count separately unless they have the same `policyName` and the same `windowMs`. Counters
  restart once after upgrading, because the key changed.
- **cache-plugin** (M143t, !12) — On the memory and Redis stores, a `ttlSeconds` of zero or less
  stores nothing and removes the entry under that key; `NaN` or an infinite TTL throws `RangeError`.
  The memory store round-trips values through JSON: a `Date` reads back as its ISO string, and a
  value with no JSON form makes `set` throw `TypeError`.
- **scheduler-plugin** (M145, !5, breaking) — `SchedulerPlugin`'s `timezone` option is renamed
  `timeZone`, matching `Intl` and the per-job option; an options object that still carries
  `timezone` throws an error naming `timeZone` rather than falling back to UTC. Rename the key, or
  drop it since `'UTC'` is the default.
- **openapi-plugin** (M143l, !3) — An operation's security requirement naming a scheme the
  document's `securitySchemes` do not declare is refused when the document is built (at start-up),
  with `OpenApiDocumentOptionsError` reason `document-security`; the way out is to declare the
  scheme or name a declared one.
- **openapi-plugin** (M143l, !3) — Documents lose components named `<Root><Property>`: without an
  id, an object or array referenced once is inlined, a primitive (not `formFile()`) everywhere, an
  enum unless separate bodies or responses share it; `.meta({ id })` keeps the name. A hand-declared
  `Authorization`, `Accept` or `Content-Type` header parameter is dropped: declare a security
  scheme.
- **auth-plugin** (M143l, !3) — A `401` to a request that carried the API-key header gets no
  `WWW-Authenticate: Bearer` challenge; `requireAuth({ strategies: ['api-key'] })` makes a route
  accept only API keys. On a grant-source outage the scoped and policy guards answer `503` instead
  of `403`; `requirePolicy('scoped-rbac', …)` answers `503` only when its target carries `context`.
- **react-router-plugin** (M143l, !3) — Public files and hashed assets answer conditional requests
  from stat: `ETag` and `Last-Modified`, and `304` when `If-None-Match` or `If-Modified-Since`
  matches; `HEAD /robots.txt` answers the file's headers instead of rendering the page. The
  conditional helpers `computeETag`, `shouldReturn304` and `formatHttpDate` move to
  `@setu-ts/common`, and both servers now ignore an `If-Modified-Since` that is not an HTTP-date.
- **http-security-plugin** (M146, !9) — Security headers now send
  `Cross-Origin-Opener-Policy: same-origin-allow-popups` by default: a cross-origin page that opened
  this one loses its handle on it. Pass `crossOriginOpenerPolicy: false` to omit it, or
  `'same-origin'` (with `crossOriginEmbedderPolicy: 'require-corp'`) for cross-origin isolation.
- **static-plugin** (M146, !9) — Sidecars, the index and the `fallback` file must stay inside
  `root`; `compressed: false` turns sidecars off for the index and the fallback; `maxBufferBytes`
  must be finite and non-negative; a file with no `mtime` gets no `ETag`, and `If-Range` is honoured
  only as a strong tag equal to the current `ETag`.
- **http-security-plugin** (M146, !9) — A header option value holding a control character other than
  TAB, or a character above U+00FF, now throws a `RangeError` when the middleware or plugin is
  constructed (unless `enabled: false`), instead of failing every response with a 500. Write every
  non-ASCII host in its punycode form.
- **cloudflare-plugin** (M143o, #619, breaking behaviour) — A Workers queue consumer now needs a
  dead-letter target: `queue.process()` throws `CloudflareUnsupportedError` unless the queue arm
  sets `deadLetterQueue` to a producer binding name or to `false`. `DurableObjectLock.acquire`
  throws a `RangeError` for a TTL that is not a whole number of milliseconds from 1 to 2147483647.
- **websocket-plugin** (M143o, #619) — On Cloudflare Workers the service runs in request-bound mode:
  rooms deliver through per-connection links of the Durable Object backplane, each connection runs
  its own heartbeat, and `room.size` touches no socket. Without the arm, `ws.room()` and `ws.peek()`
  throw `WebSocketRoomsUnavailableError`.
- **cloudflare-plugin** (M143o, #619) — A Workers RPC that times out answers 504 and one whose
  responder threw answers 502, instead of a masked 500: `CloudflareRequestTimeoutError` and
  `CloudflareRemoteHandlerError` carry the status hints, and the remote message never reaches the
  response body.
- **audit-plugin** (M143h, #621) — `log(entry, { scope })` joins database storage to the caller's
  transaction; memory, log and file reject the scope and write nothing. Redaction and stamping run
  before both paths; scoped SQL entities use snake_case row properties.
- **vector-store-plugin** (M143h, #621) — Readiness warns on an outage's first probe failure,
  repeats the same cause at debug and logs recovery at info; changed causes warn again. pgvector
  distinguishes a missing index from a present relation that is not the expected valid, non-partial
  index.
- **grpc-plugin** (M143c, #618) — Connect and connect-node now require `^2.2.0`, the first version
  with `isWireError`. A status Connect itself cannot decode fails the instance; valid status 13
  remains an application answer. Header limits count Node's Latin-1 octets.
- **service-discovery-plugin** (M143c, #618) — Consul ids escape `%` and `@` within
  serviceName/address as `%25` and `%40`, then join as `<serviceName>@<address>:<port>`; explicit
  ids still win. DNS aggregate failure codes take precedence over absent members, and watches keep
  at most one raw lookup pending even after timeout.
- **Documentation** (M143c, #618) — Clarified that mid-flight cancellation counts as failure only
  when the protected function rejects; a resolving function counts as success.
- **grpc-plugin** (M143c, #618) — `GrpcHeaderListTooLargeError`: a client call whose header list is
  over the peer's advertised HTTP/2 limit is stopped before the peer processes it; only a list also
  over 8 KiB is the caller's fault, with no report or resend.
- **grpc-plugin** (M143c, #618) — `GrpcExcessiveLoadError`: a call whose stream is reset with HTTP/2
  `ENHANCE_YOUR_CALM` before the response headers is never counted against the instance and is not
  resent; it fails as `ResourceExhausted` with this error as its `cause`.
- **service-discovery-plugin** (M143c, #618) — At most 256 unwatched names that have only ever
  answered empty stay cached; the oldest is evicted, and a watched name never is. The resolve
  warnings of names with no non-empty list share a budget of 20 `warn` lines a minute; past it they
  log at `debug`.
- **service-discovery-plugin** (M143c, #618) — Health reflects DNS's last lookup outcome, preserves
  it on watch unsubscribe, and sets `data.degraded` for warm failed reads or held empty answers
  while the status stays `up` (visible with `HealthPlugin({ details: true })`). Watch listener
  errors are isolated and warn once per failing run.
- **Documentation** (M143c, #618) — Clarified per-pod discovery for connection balancing, the marked
  drain-503 unary resend rule, grace-expiry watch delivery, the shared 5 s provider-health cache and
  instance-address requirements for registration.
- **runtime** (M143, #613) — `IDnsResolver.resolveHost` now rejects with an `AggregateError` cause
  containing both address-family failures in A-then-AAAA order; migrate readers of
  `error.cause.code` to inspect `error.cause.errors`. One successful family still wins.
- **queue-plugin** (M143p, #616) — `queue_jobs_total` counts an outcome only after the adapter's
  settlement call succeeded, and gains the `discarded` outcome; a settle that fails is no longer
  counted.
- **messaging-plugin** (M143p, #616) — Pub/Sub terminal dead-letter forwards always time out after
  15,000 ms, even with `publishTimeoutMs: 0`; ordinary publishes still honor 0.
- **kernel** (M143i, #611) — Every `GET` route answers `HEAD` with the `GET`'s headers and no body;
  an explicit `HEAD` route still wins at equal rank. A streamed body is cancelled when its client
  leaves, and its `ctx.defer` cleanups run once the body's `cancel()` settles; a `stop()` during
  `start()` cancels the start, which rejects with `StartCancelledError`.
- **runtime** (M143i, #611) — Node answers a refused WebSocket upgrade with the framework's response
  (status, reason phrase, headers, body), as Bun and Deno do; `rejectRawUpgrade` takes its reason
  phrases from a status table. A failed response stream is cut off without the runtime printing it
  on Node, Bun and Deno.
- **logger-plugin** (M143i, #611) — The request log records `101` (was `200`) for an accepted
  WebSocket upgrade, and `499` with `aborted: true` (was the handler's status) for a request whose
  client left before the response, so alerts that count 5xx request lines no longer count those
  requests.
- **cli, create** (M143b, #610) — `setu` and `npm create @setu-ts` refuse to start below Node
  22.15.0 (exit 1, naming the supported range); between that floor and the supported range they warn
  and continue. The check is the new `@setu-ts/cli/node-version` subpath (`nodeFloorRefusal`,
  `isNodeBelowFloor`, `isSupportedNode`, `HARD_FLOOR_NODE`, `SUPPORTED_NODE`).
- **auth-plugin** (M142, #604) — The sign-in login, callback and logout routes, the SAML login, ACS
  and metadata routes, and the RFC 9728 protected-resource metadata route leave the OpenAPI document
  (`excludeFromDocument`): they are browser redirects, a form post and a discovery document. They
  still answer as before.
- **cli** (M142, #604) — `setu g module <name> --page` writes a guarded page loader, action and CSRF
  form, and no longer writes `/api/<name>` routes. The full-stack template's products page adds a
  product through its action, and a `/logout` page signs out; the page's e2e test signs in through
  `test/support/sign-in.ts`, which `setu` writes once.
- **cli** (M143d, !10) — `setu adopt` moves the member's tooling files into the member —
  `instrumentation.mjs`, `eslint.config.js`, `.prettierrc.json` and `.prettierignore` — the shape
  `new --workspace` and `generate app` produce, so the root keeps none of them.
- **cli** (M143d, !10) — `setu adopt` refuses a move/write overlap before either a dry run or a real
  run changes anything: exit 1, writing nothing, naming the project's source file and its
  destination.
- **cli** (M143d, !10) — A Node member now always carries the `instrumentation.mjs` its Dockerfile
  copies: `generate app`, `workspace ports --reallocate`, `adopt`, a broker switch, `devtool enable`
  and root `setu sync` all write it (create-only — an existing file is left byte for byte).
- **cli** (M143d, !10) — An adopted member reads its own CLI-owned transport module and is printed
  the lines to add to `setu.config.ts` (`missingCalls`, e.g. the import and the wiring) instead of
  every later broker or RPC switch refusing the whole workspace.
- **cli** (M143d, !10) — A gRPC caller that is not generated with discovery already gains
  `ServiceDiscoveryPlugin` wired to the generated map; a hand-written config without discovery is
  refused with the lines to add, and a config the CLI cannot read is refused with the construct it
  stopped at.
- **cli** (M143d, !10) — `.dockerignore` describes its own build context: "the workspace ROOT" for a
  workspace, "this project's directory" for a standalone project. The five standalone
  `apps/*/.dockerignore` files regenerate.
- **cli** (M143d, !10) — The README transport notice names the missing `setu:transport` markers and
  what to paste, instead of a generic "no transport section".
- **cli** (M143d, !10) — `add`, `generate`, `sync`, `client`, `build`, `agents` and `devtool enable`
  refuse a member reached through a symbolic link; run inside the member, they exit 1 with the
  refusal and write nothing. From the workspace root, `check` and `sync` report each such member
  they visit as an error and exit 1.
- **cli** (M143d, !10) — Every local backing service the CLI writes into Compose (Redis, RabbitMQ,
  NATS, Kafka, the Pub/Sub and Service Bus emulators, Mailpit, Qdrant, pgvector) publishes its ports
  on `127.0.0.1` only, so an emulator's well-known keys are not reachable from the network.
- **cli** (M143d, !10) — `setu workspace deploy` reports success when, after the rollout, each
  member Secret still has the `resourceVersion` the run applied and its Deployment's pod template
  carries it; it exits 1 when either moved or does not. Deploy asks `kubectl auth can-i get` on each
  Secret and refuses when the answer is no, before building.
- **cli** (M143d, !10) — Ctrl-C during `workspace build` or `deploy` exits 130 with one line naming
  what had happened; a deploy run without `--context` names the current context it was applying to,
  so the retry cannot land on another cluster if the current context changes.
- **cli** (M143d, !10) — `workspace broker nats` scans messaging-position string literals in files
  that import the messaging package or name `CAPABILITIES.MESSAGING` and warns once per string
  literal whose topic NATS would refuse (outside `app.`), then goes ahead — a warning, never a
  refusal.
- **cli** (M143d, !10) — `generate app` writes the template-declared empty keys its deploy needs —
  `TRUSTED_PROXIES=` and `TRUST_FORWARDED_HOST=` for the full-stack template — with the variable's
  description as the comment above it, and never changes an existing entry.
- **cli** (M143d, !10) — Each member may carry an optional `deploy` object in `setu.workspace.json`
  (replicas, resources, readiness/liveness path and timing, healthcheck), rendered by both
  renderers, with absent fields keeping the current values; an invalid known value refuses with
  `invalid-deploy-setting`, and an unknown key is ignored and kept until you fix or remove it.
- **cli** (M143d, !10) — The Service Bus stack is pinned and serves request-reply: the emulator
  image is pinned to `mcr.microsoft.com/azure-messaging/servicebus-emulator:2.0.1`, Compose
  publishes the administration endpoint on `127.0.0.1`, `SERVICE_BUS_ADMIN_CONNECTION_STRING` is
  Compose-only, and the generated config declares the `messaging.replies` topic; RPC round-trips
  work against the emulator.
- **cli** (M143d, !10) — A Pub/Sub or Service Bus workspace member's committed `.env.example` now
  declares its broker's data connection beside the emulator row (`PUBSUB_PROJECT_ID` /
  `SERVICE_BUS_CONNECTION_STRING`), so `workspace deploy` refuses an operator file missing it, by
  name.
- **cli** (M143g, !14) — `setu check` reads `setu.config.ts` with `@babel/parser` (a new dependency)
  instead of a hand-written scanner: a computed object key no longer makes the whole config
  `setu.W001`; a re-exported `createApp` is one `setu.W001` naming the re-export rather than
  `setu.E006`, and `setu.W006` also warns on a plugin factory whose result is discarded.
- **http-security-plugin** (M147, !21) — `trustedProxies` matches IPv6 CIDR ranges; an IPv6 CIDR
  used to match nothing.
- **cli** (M143e, !19) — `setu add` writes the complete registration: the memory database, auth when
  the dotenv file holds one `JWT_SECRET` the CLI can measure at 32 bytes or more, mail's smtp and
  ses arms, and a bare telemetry call. A call with the application's own arguments is kept, and the
  full call printed.
- **cli** (M143e, !19) — A transport's options merge into an existing call's object literal, imports
  and all; on a full-stack project the cache, scheduler and realtime-backplane arms are written as
  the starter's own options; several packages in one call are one batch with one Compose plan.
- **cli** (M143e, !19) — Re-running `setu add` with a different backend keeps the existing call and
  exits 0, printing the call to set; a second schema tool exits 1. A transport call naming no
  backend takes the transport's options. The bare calls `add mail`, `add websocket` and — beside
  agent-runs — `add idempotency` wrote are upgraded instead.
- **cli** (M143e, !19) — `setu add websocket` writes the connection bounds a realtime server needs,
  and says the idle timeout closes a client that does not answer the server's `ping`. Beside
  agent-runs, `setu add idempotency` writes the transactional store option `AgentRunsPlugin`
  requires to start.
- **cli** (M143e, !19) — `setu add` refuses a `setu.config.ts` over 64 KiB before any write, and
  upgrades a call whose import alias contains `$`.
- **cli** (M143e, !19) — `setu check`, `setu add` and module and workspace rewiring refuse a project
  file Babel cannot parse before esbuild reads it, and silence esbuild's warnings.
- **cli** (M143e, !19) — `--backplane messaging` writes the realtime backplane's messaging
  transport, and is refused when no message broker is installed or in the same call;
  `setu add messaging --broker custom` installs the package, registers nothing, and prints the
  custom arm's registration.
- **cli** (M143e, !19) — On Workers, `setu add` refuses queue, scheduler, realtime-backplane, cache
  and storage, each naming its replacement, and `--adapter pgvector` or `qdrant`; the database's
  memory arm prints the D1 registration, a socket `--type` is refused, idempotency and messaging
  print what to register, and `setu g migration` is refused.
- **cli** (M143e, !19) — The PostgreSQL arms add a `postgres` Compose service on host port 5432 that
  `DATABASE_URL` points at, and the pgvector service moves to 5433, so the vector tables never
  appear as migration drift in the application database.
- **cli** (M143e, !19) — A kept `drizzle.config.ts` whose dialect the CLI can read decides the
  driver, the `@types/pg` pin, the default `DATABASE_URL` and the Compose service instead of
  `--dialect`; one it does not scaffold exits 1 before any write, as does one it cannot read unless
  `--dialect` names it.

### Fixed

- **service-discovery-plugin** (#634) — `SelfRegistrationNotSupportedError` names a custom provider
  that implements `registerSelf` as able to self-register, not Consul alone.
- **decorator-plugin** (#630) — The `@Processor`-option vs `@OnJobEvent` conflict refuses `start()`
  again even when a constructor adds the callback to the shared options object after the pre-pass
  read it: the options builder re-refuses before binding.
- **decorator-plugin** (#630) — A route method named like its class (`Chat()` on `class Chat`) no
  longer reads as class-position authorization: method-only decorators applied at class position
  store under a reserved key, so the false gateway refusal is gone and genuine class-position
  records still refuse.
- **decorator-plugin** (#630) — `@Subscribe` behaviour envelopes carry `consumer` (the
  subscription's `queue`, else a per-subscription id unique to this process) like every other
  messaging ingress, so `idempotentIngress` works on a subscribed topic instead of refusing
  `consumer-missing`; dedupe records survive a restart only with `queue` set.
- **cli** (#630) — `setu commands`, plugin commands and `setu client` load dotenv files — config
  `envFilePath` paths, or `.env`; none on Workers or Deno without one. A shell value wins, an
  earlier file beats a later; an unreadable file is named on stderr, skipped; a filesystem failure
  still refuses. On Bun the CLI's load skips `.env.local`/`.env.<NODE_ENV>` and `${VAR}` expansion.
- **audit-plugin** (#630) — `AuditPlugin({ integrity })` keys may name a secret:
  `{ secretName: 'AUDIT_SIGNING_KEY' }` (`AuditPluginIntegrityOptions`, `AuditSecretKey`), mixed
  with literal entries, resolves once at start — secrets capability, then config, then environment —
  under the same 32-byte floor; a missing or short value refuses the start with a `RangeError`
  naming the key id and secret name, never the value.
- **cli** (!38) — `setu check` no longer crashes with a stack trace on an `AGENTS.md` the filesystem
  refuses to read: it prints `Cannot read <path>: <reason>` on stderr, still checks the rest of the
  project and exits `1`, so `setu build`, which runs it first, stops with the same line.
- **cli** (!38) — `setu check --json` writes its document (with an empty `projects` list) when
  `setu.workspace.json` cannot be read for a filesystem reason such as `EACCES`, instead of leaving
  stdout empty; the refusal on stderr and exit status `1` are unchanged.
- **cli** (!38) — `setu check` fails with the manifest's refusal when `setu.workspace.json` becomes
  unusable after the members were read, instead of skipping the root brief and passing.
- **cli** (#624) — `setu check` also fails with `Cannot read <path>: absent` when
  `setu.workspace.json` is deleted after the members were read in a workspace root that declares no
  workspace (no `workspaces` key in `package.json`, no `workspace` key in `deno.json` or
  `deno.jsonc`), instead of passing without the root brief.
- **cli** (#624) — `setu sync` names the refusal when `setu.workspace.json` becomes unusable after
  the members were synced, instead of exiting `1` without a message, and fails with
  `Cannot read <path>: absent` when it is deleted in a root that declares no workspace, instead of
  exiting `0` without regenerating the root's files.
- **cli** (!34) — `setu sync` no longer re-points a module declaration's import into a folder whose
  name holds the import's quote, a backslash or a line break, which wrote that name into the file as
  source text; it names the folder in one line, and `setu check` reports the import as `setu.E015`.
- **cli** (!34) — `setu sync` no longer aborts with `Cannot sync` when a class-based module holds a
  path it cannot read or walk: that module's declaration is left as it is, one line names the
  module, the path and the remedy, and the run exits as diagnosis decides.
- **cli** (!34) — `setu generate library` no longer suggests creating a workspace when
  `setu.workspace.json` exists but is malformed; it points at the manifest instead, since
  `setu new --workspace` would create a different workspace instead of repairing it.
- **cli** (!34) — `setu check` reports an `app/` or `src/shared/` that resolves outside the project
  as unreadable (`setu.E018`), and a shared import climbing out of `src/shared/` as unresolved
  (`setu.E017`) without looking it up, so the page and shared-module scans never read files outside
  the project.
- **cli** (!34) — `setu check` reports imports that leave `src/` (`setu.E015`) and refused module
  evidence (`setu.E013`): functional, `index.ts`, a controller beside it, one the walk finds, or a
  token; class-based, `.module.ts` or the controller and service pair; also a non-regular or
  unclassifiable path; below a functional module, a backslash path, a depth limit, an unreadable
  directory. Modules stay listed.
- **cli** (!34) — Every module-barrel writer decides through `setu sync`'s rule: a barrel is
  rewritten only when sync would rewrite it, dropping no entry sync keeps. A generator prints one
  `Held …` line naming each blocking path; `setu sync` reports them as `setu.E013`, or `setu.E004`
  for an unreadable barrel, and prints no `Held` line. New module files are written.
- **database-plugin** (!34) — The Drizzle adapter's `entityKey` serializes a table's schema and name
  as a JSON pair, so schema `a.b` with table `c` and schema `a` with table `b.c` no longer collide
  on one key for field encryption, data-change hooks and write stamps.
- **sdk** (!34) — Generated operations set `binaryResponse` from their declared 2xx media types even
  when the operation also declares a redirect, so a client for `200 application/pdf` plus `302`
  reads the PDF body instead of leaving `data` undefined.
- **cli** (M143j, !32) — A render error is logged once through the entry's `handleError`. A
  `<Suspense>` throw before the shell produced a 500 with no log line — React renders the fallback,
  React Router reports nothing — and is kept until the shell resolves; a rejecting render stays
  React Router's report. A client leaving mid-render is the kernel's 499.
- **cli** (M143j, !32) — A render timeout is logged once per request through the entry's
  `handleError`, not once per pending `<Suspense>` boundary.
- **auth-plugin** (!30) — `AuthPlugin` now also waits for detached account-flow deliveries (password
  reset and email verification mail) in `onShutdown`, after the kernel's request drain, so a flow a
  late request started is not cut off when a plugin's `onClose` closes storage.
- **cli** (M143k, !28) — `setu build` prefixes an error line with its file and line only when the
  bundler reports one; a location-less error no longer prints a stray separator.
- **cli** (M143k, !28) — `setu build` no longer prints the bundler's own error location; a prefix
  names only a project file and line.
- **cli** (M143k, !28) — The `main.dev.ts` that `setu devtool enable` writes on a Node project is a
  fixed point of the project's Prettier formatting, so `fmt:check` passes after enabling, and
  `setu devtool enable` accepts the `main.dev.ts` that `setu new --devtool` wrote instead of
  refusing to overwrite it; it still recognizes the 0.13.0 `dev` entry.
- **sdk** (M143k, !28) — Multipart codegen reads a nullable type list by its non-null type: a
  nullable object field, or a nullable array of objects, arrays or nulls, without a JSON encoding is
  refused, and a nullable binary string is sent as a file, never a JSON part.
- **sdk** (M143k, !28) — Generated arrays parenthesize union and intersection items, as in
  `(A | B)[]`.
- **sdk** (M143k, !28) — A multipart request omits a `null` field or array element, like
  `undefined`; a field sent as a JSON part (a JSON `encoding` on a non-binary field) still sends a
  JSON `null` part.
- **sdk** (M143k, !28) — A realtime binary frame is no longer dropped: it reaches `onBinary` in
  arrival order, or `onError` when no handler is set; a failed `Blob` read or heartbeat reply
  reports `onError` too.
- **sdk** (M143k, !28) — The realtime and SSE reconnect budgets count consecutive failed or
  short-lived connections: a connection that stays open at least 5 seconds resets `maxAttempts`, so
  healthy sessions no longer exhaust it.
- **storage-plugin** (!27) — The `local` provider's path-traversal refusal no longer repeats the
  refused key in its message.
- **messaging-plugin** (M149, !26) — A RabbitMQ channel the server closes under a running consumer
  or publish is logged once and faults the broker: health reports it, and the reconnect opens a
  fresh channel and replays every consumer. A refused subscription fails its own call and faults
  nothing.
- **storage-plugin** (M149, !26) — A GCS `put` past its bound cancels the request that opens its
  resumable upload session instead of leaving it open.
- **messaging-plugin** (M149, !26) — The Redis Streams batch fan-out handle reports `fanOut: true`.
- **mail-plugin** (M149, !26) — A sparse `to`, `cc`, `bcc` or `attachments` array is refused with a
  `TypeError` naming the field, instead of blocking the event loop while each empty slot is walked.
  The mailer sends a snapshot of each recipient and attachment list, taken once the interceptors
  have run.
- **mail-plugin** (M149, !26) — The `sending`, `sent` and provider-failure `failed` events describe
  the message the provider received: the checked `from` and each attachment's fields read once are
  what is sent, and a provider failure reports the envelope `sending` carried.
- **mail-plugin** (M149, !26) — A `to` that is neither a string nor an array, or a `cc` or `bcc`
  that is not an array, is refused with a `TypeError` instead of being mailed while events report it
  empty.
- **mail-plugin** (M149, !26) — A `to`, `cc` or `bcc` entry that is not a string, a non-null `from`
  or a `defaults.from` that is not a string, and a present `subject` that is not a string are
  refused with a `TypeError` naming the field, instead of being mailed while events leave the entry
  out or report the default sender.
- **storage-plugin** (M149, !26) — the `local` provider's `put` could write outside its root through
  a symlinked folder: it now resolves the deepest existing folder before writing and refuses a key
  that resolves outside the root.
- **cli** (!24) — `setu check` no longer overflows the stack on ~130,000 findings, and neither do
  commands that scan or move a project's files, on ~130,000 files, empty folders or matching lines,
  or reading `setu.workspace.json` on ~130,000 unknown `deploy` keys; a large `.setu-ts/check.json`
  is applied, and NATS topic warnings are numbered, in linear time.
- **cli** (M147, !21) — A file name of 213 to 255 bytes can be written: the temporary file beside it
  no longer exceeds the 255-byte name limit.
- **cli** (M143e follow-ups, !20) — The generated `prisma.config.ts` passes an unset or empty
  `DATABASE_URL` as missing, so Prisma names the command it refuses.
- **cli** (M143e follow-ups, !20) — Corrected guidance for preserved dotted starter options, Prisma
  adapter refusals, and Mailpit when the existing mail provider remains unchanged.
- **cli** (M143e follow-ups, !20) — Detects `npm-shrinkwrap.json` as npm. `setu add database`
  refuses an existing schema tool pinned in optional or peer dependencies, and its prompt offers
  only answers that can succeed when there are at most 32 answer combinations to try.
- **kernel, testing** (M143s, !16) — A streamed response that throws gets the same 500 from
  `app.fetch()` and `inject()` as over HTTP.
- **microservice-starter, full-stack-starter** (M143s, !16) — `createMicroserviceApp`,
  `createFullStackApp` and `createFullStackAppFromConfig` install the RFC 9457 `errorHandler`, so
  their OpenAPI documents reference `ProblemDetails` like `createRestApp`.
- **Documentation** (M143s, !16) — Corrected the decorator injection examples, the lifecycle hook
  order, the decorated middleware order and what `maxBodyBytes` bounds.
- **graphql-plugin** (M143u, !15) — `GraphqlContextInput` gains an optional
  `requestContext?: IRequestContext`: over HTTP and SSE the custom `buildContext(input)` now
  receives `input.requestContext` alongside `request` and `services`; over WebSocket subscriptions
  it is absent.
- **cli** (M143u, !15) — `setu add graphql` records `graphql` at `^16.6.0`, the plugin's peer range
  (graphql 16.6 added the parser token limit the plugin's `maxTokens` relies on).
- **graphql-plugin** (M143u, !15) — The plugin's log lines pass the error to LoggerPlugin under an
  `error` key, so it is serialized and redacted; before, a plain `Error` lost its message and stack,
  and a subscription failure could log a database URL's password unmasked. A throwing `formatError`
  on a subscription is logged separately.
- **graphql-plugin** (M143u, !15) — Over WebSocket, an operation that throws before it starts now
  gets an `error` frame (a caller error keeps its code, anything else is masked and reported); the
  id is freed, a completed operation receives nothing more, and an operation completed while
  `subscribe()` was still resolving releases its source.
- **cli** (M143g, !14) — A deleted module `index.ts` no longer drops the module: `setu check`
  reports `setu.E007` telling you to run `setu sync`, the module stays in `src/modules/index.ts`,
  and `setu sync` writes the index again.
- **queue-plugin** (M143v, !17) — `app.stop()` no longer abandons running jobs: the queue stops
  intake and, in its own `onStopping` hook while the application still serves, waits up to
  `drainTimeoutMs` for the in-flight reserve tasks, recurring ticks and dispatched processors; past
  the bound one warning carries the number of running processors and the bound.
- **secrets-plugin** (M143v, !17) — A directly built `SecretsService` defaults its clock to
  `performance.now()`, so `cacheTtlSeconds` expires read-cache entries instead of caching them
  forever; `SecretsPlugin` still passes the runtime's monotonic clock when one is available.
- **feature-flags-plugin** (M143v, !17) — `createFlagGuard` evaluates with `isEnabledAsync` when the
  resolved service exposes it — a flag whose synchronous answer is a cold-context fallback no longer
  refuses the request — and refuses a `statusCode` outside 400–599 with a `RangeError` when the
  guard is created; its refusal title now names the status served.
- **auth-plugin** (!13) — A `signIn.refreshPrincipal` re-read that returns another user's principal
  now makes the request anonymous instead of signing it in as that user, and a re-read principal
  whose fields are getters keeps its `id` and `roles` instead of losing them to a spread.
- **audit-plugin** (M143t, !12) — `DatabaseAuditStorage.query` now treats a present empty-string
  filter (`{ userId: '' }`, likewise `action`, `resource` and `resourceId`) as a filter that matches
  only an empty value, as `AuditQuery` documents and the memory and file storages already do.
- **Documentation** (M143t, !12) — Every shipped database adapter implements `findPage`, and
  `AuthPlugin` registers all six capabilities with their conditions — `jwt`, `authentication`,
  `authorization-diagnostics`, `authorization` (`rbac`), `authorization-policies` and `auth-session`
  (`signIn`).
- **graphql-plugin** (M146, !9) — The GraphiQL page loads again: it asked unpkg for the latest
  `graphiql`, which is now a release with no browser build. It now loads `graphiql@4.1.2` and
  `react`/`react-dom@18.3.1`, each with a SHA-384 `integrity` hash, so a nonce on the page no longer
  extends trust to whatever unpkg serves.
- **websocket-plugin, cloudflare-plugin, runtime** (M143o, #619) — A WebSocket room on Workers works
  for any number of members, on one Worker and across Workers sharing a Durable Object namespace;
  the isolate-level backplane reconnects after a settled connect and publishes through the hub's
  `POST /publish`, so concurrent requests no longer retire a socket another request owns.
- **cloudflare-plugin** (M143o, #619) — A trace crosses Workers messaging: with a telemetry service,
  `WorkersBroker` writes the producer span's `traceparent` into the envelope's framework `trace`
  field and runs subscribers and responders in a consumer span parented from it; a failed job can be
  redelivered after `retryDelaySeconds`.
- **cloudflare-plugin** (M143o, #619) — The Durable Object hubs' 426 answers carry
  `Upgrade: websocket` and `Connection: Upgrade`, as RFC 9110 requires, and the reply inbox's 405
  carries `Allow: GET, POST`.
- **runtime** (M143o, #619) — Deno refuses a malformed WebSocket handshake the way Node's `ws` does:
  a `Sec-WebSocket-Key` that is not 16 bytes of base64 gets 400, and a `Sec-WebSocket-Version` other
  than 13 or 8 gets 400 with `Sec-WebSocket-Version: 13, 8`. Before, Deno upgraded both.
- **runtime** (M143o, #619) — On Workers, a malformed WebSocket handshake no longer runs the route's
  `onOpen` and `onClose`: the adapter checks first, a malformed key gets 400, and a version other
  than 13 gets 426. The check applies to requests from the edge; a Worker-to-Worker socket still
  opens.
- **runtime** (M143o, #619) — Cloudflare's documented Worker-to-Worker WebSocket call,
  `fetch(url, { headers: { Upgrade: 'websocket' } })` over a service binding or Durable Object stub,
  reaches a Setu WebSocket route; it used to answer 404. Node, Bun and Deno are unchanged.
- **cli** (M143o, #619, security) — A generated Workers project pins `wrangler ~4.153.0` and
  `@cloudflare/workers-types ^5.20261023.1`; the previous pair installed undici and sharp versions
  carrying five High advisories. Existing projects can raise both pins the same way.
- **cloudflare-plugin, websocket-plugin, runtime, kernel** (M143o, #619) — Review hardening across
  the Workers realtime stack: `RealtimeFrame.exceptIds` (bounded by
  `REALTIME_FRAME_EXCEPT_IDS_LIMIT`) excludes further connection IDs from a broadcast; a link keeps
  the frames a failed drain did not send and reopens with backoff; a kept `Room` handle and
  `ws.room(name)` share one member set; `closeAll` closes every connection when one close throws.
- **static-plugin** (M143o, #619) — A static asset served with CORS keeps `Vary: Origin`: the
  handler appends `Accept-Encoding` to `Vary` instead of replacing it, so a shared cache no longer
  replays one origin's `Access-Control-Allow-Origin` to another.
- **messaging-plugin** — `RequestOptions.timeoutMs` now counts from the `request()` call, so it also
  bounds opening the reply inbox and publishing; a request still waiting for its inbox is rejected
  when the broker disconnects. The Cloudflare `WorkersBroker` is unchanged.
- **messaging-plugin, queue-plugin, realtime-backplane-plugin** (M143m, #620) — RPC
  `RequestTimeoutError` answers 504 and `RemoteHandlerError` 502. Service Bus adds
  `publishTimeoutMs` and `maxConcurrentCalls`; Pub/Sub adds `PubSubTopicMissingError`; custom
  brokers use `ICustomMessageBroker`; queue adds `retryDelayMs` and `health` probe settings; SQS
  adds `requestTimeoutMs` and `waitTimeSeconds`.
- **database-plugin** (M143q, #617) — On Prisma with MySQL a conditional or versioned write that
  lost its race reports the miss (409 or 404) instead of a stale row; Drizzle on MySQL writes
  through the repository, and its `contains` matches `!`, `%`, `_` and a backslash literally. A
  Prisma `P2010` through `query()` answers 409 where it was 500.
- **database-plugin** (M143q, #617) — `DatabasePlugin` passes the Drizzle arm's `dialect` option to
  the adapter; since 0.2.0 the plugin dropped it, so an explicit `dialect` never overrode detection,
  and a nested-path filter on an instance whose dialect could not be detected was refused.
- **storage-plugin, secrets-plugin, mail-plugin, feature-flags-plugin** (#614) — `exists()` and
  `delete()` reject on an outage instead of answering "not there"; storage writes answered 502 now
  reject with `BackendOutcomeUnknownError` (504), reads remain 503. S3 `get`/`getStream`
  `NoSuchBucket`, Azure `ContainerNotFound` and a GCS `ENOENT` reject instead of signalling an
  absent object; the GCS peer floor is `^7.18.0`; Vault HTTP 5xx reads/writes use
  `SecretProviderUnavailableError`.
- **runtime** (M143i, #611, security) — On Node, a client that resets its connection while a
  WebSocket upgrade is being decided, or after it was refused, no longer crashes the process with an
  unhandled `'error'` event (in 0.13.0 a reset mid-pipeline ended any Node application with a
  WebSocket route).
- **session-plugin** (M143a, #609) — On the store strategy a `destroy()` or `regenerate()` stays in
  force whatever request was already in flight: a revocation writes a `revoked:`/`superseded:`
  marker before it deletes the row, and commits check it after their write. Commits default to
  `storeCommit: 'changes'`; `SessionService.commit` takes an optional `SessionCommitPolicy` and
  returns a `SessionCommitOutcome`.
- **session-plugin, react-router-plugin** (M143a, #609) — A signed-in visitor's response, a response
  setting the session cookie and one carrying a CSRF token answer `Cache-Control: private, no-store`
  with `Vary: Cookie`; an anonymous response that read the session varies on `Cookie`. An explicit
  shared-cacheable directive set by the handler is kept, unless the response sets the session
  cookie.
- **cache-plugin** (M143a, #609) — `cacheMiddleware` stores no response marked `private` or
  `no-store`, and serves a request carrying `Authorization` or a credential cookie only from a
  `public` entry that does not vary on `Cookie`/`Authorization`; a `Vary: *` response is never
  stored. New option `credentialCookies`; `PER_VISITOR_RESPONSE_STATE_KEY` and
  `COOKIE_DEPENDENT_RESPONSE_STATE_KEY` mark responses that must not be shared, and
  `cacheControlDirectives` reads the directives.
- **http-security-plugin** (M143a, #609) — Security headers run at priority 10 and CORS at 125, so
  the request-size `400` and `413` carry them.
- **openapi-plugin, common** (M143a, #609) — Swagger UI's Try-it-out sends the form-CSRF token on
  same-origin unsafe calls, from a new `GET <docs>/csrf-token` route read through `ICsrfTokenAccess`
  (`CSRF_TOKEN_ACCESS_STATE_KEY`). The docs page, spec and assets commit no session.
- **cli** (M143b, #610) — A built-in option given with no value is refused by name with exit 2;
  `setu new` refuses a file or non-empty directory target; `setu add`, `setu generate` and
  `setu sync` hold a project lock, `.setu-ts/write.lock`; `setu add telemetry` records the
  OpenTelemetry peers on Workers too; a workspace root `test` passes through `scripts/test.mjs`.
- **cli** (M143e, !19) — `setu add database` refuses a second schema tool before any edit, naming
  what it found; `--dialect` refusals name the real scaffolding limit, not `RETURNING`; `@types/pg`
  is pinned beside the schema tool.
- **cli** (M143e, !19) — Guidance links point at setu-ts.dev instead of GitHub, and the printed
  install command follows the project's own package manager — its `packageManager` field, then
  lockfiles, then workspace markers — leaving the commands written into generated files unchanged.
- **cli** (M143e, !19) — The generated `setu.config.ts` and `src/` read `process.env` on every
  runtime; generated Deno output passes `deno fmt --check`, and a gRPC member's `src/gen/` joins the
  workspace root's fmt and lint excludes.
- **cli** (!33) — New npm (Node, Workers) and Bun projects install only dependency versions at least
  one day old, as Deno projects already did, with the framework exempt: npm's `min-release-age`
  needs 11.17 or later (npm 10 ignores the keys), and Bun's `minimumReleaseAge` lists the framework
  packages by exact name because it has no glob
  ([upgrade step](docs/upgrading.md#min-release-age-and-minimumreleaseage-in-new-npm-and-bun-projects)).
- **cli** (!33) — `setu adopt` replaces the generated root `bunfig.toml` with the workspace's, keeps
  one that already carries the workspace settings, and refuses any other; `generate library` now
  reads `bunfig.toml` with a TOML parser, so a file with a multiline string is no longer refused as
  ambiguous.
- **Tooling** (!33) — The repository's own installs set the same one-day cooldown explicitly: pnpm's
  `minimumReleaseAge` in `pnpm-workspace.yaml` (every `@setu-ts` dependency there is a workspace
  link, so nothing is exempt), the compat suite's `.npmrc` and `bunfig.toml`, and the Deno lane's
  `minimumDependencyAge`.
- **cli** (M143n, #626) — The `g event-handler` comment states the delivery contract: a handler that
  throws is logged when a logger is registered, otherwise dropped silently, and the event is not
  redelivered.
- **cli** (M143n, #626) — `setu --help` describes `--yes` as taking every `new` and `add` default;
  `add` prompts for backends too, so the old `new`-only wording understated it.
- **cli** (M143n, #626) — The full-stack README's "Calling the API" names both machine-client
  routes: a header credential (Bearer, `X-API-Key`) with no session cookie skips form CSRF with no
  exclusion, and `csrf.exclude` is only for a route no browser session ever reaches, never a form
  route.
- **cli** (M143n, #626) — Class-based `g ws-route` emits a gateway that takes `IWebSocketService`
  through `@Inject(CAPABILITIES.WEBSOCKET)`, joins the room in `@OnOpen` and broadcasts except the
  sender, matching the functional template and the README's claim.
- **cli** (M143n, #626) — The generated `k8s/README.md` says `workspace deploy` takes over the keys
  a secret manager also sets, and that a hand-made `<member>-env` needs the namespace first and
  plain `KEY=value` lines.

### Security

- **common, kernel, testing, decorator-plugin** (M143s, !16) — `redirect()` and `@Redirect`
  percent-encode the target through `encodeRedirectLocation`, so a CR/LF or non-ASCII target can no
  longer crash the Node process.
- **kernel** (M143s, !16) — An environment-validation error no longer repeats the value, so a secret
  in a mistyped variable stays out of the start error.
- **feature-flags-plugin** (M143v, !17) — The LaunchDarkly user key always comes from the framework
  context: the caller attributes `key`, `kind`, `anonymous` and `_meta` are dropped from
  `FlagContext.attributes` (one warning per name), and non-string/number/boolean values are dropped
  too, so an attribute can no longer make one user be evaluated as another. The snapshot cache is
  keyed by the whole context.
- **cache-plugin** (M143t, !12) — `cacheMiddleware` replayed one `POST`'s cached response to a
  different `POST` to the same URL, because the cache key cannot see a request body. Only `GET` and
  `HEAD` requests are cached now; any other method runs the route untouched.
- **auth-plugin** (M143t, !12) — Refreshed access tokens now re-read the user at every refresh — the
  issue-time snapshot is not minted on rotation, and a refused refresh revokes the whole token
  family.
- **multi-tenancy-plugin** (M143t, !12) — Tenant cache-key collisions are closed — the
  length-prefixed key means a tenant named `a:b` can no longer read tenant `a`'s entries.
- **database-plugin** (M143q, #617) — Drizzle on mysql2 under `NO_BACKSLASH_ESCAPES` was open to SQL
  injection through any bound string; the adapter now refuses the mode with
  `UnsupportedSqlModeError` at `connect()`, and a pool connection that reports it has the flag
  stripped before its first caller statement.
- **runtime, cli** (!2) — The optional `ws` peer of `@setu-ts/runtime` and the range `setu add`
  writes for it now start at `^8.23.0`, up from `^8.18.0`: every `ws` 8.x below 8.23.0 has
  GHSA-37g9-w4hg-h9qr, memory exhaustion through unbounded automatic pong replies. Raise `ws` in the
  application's `package.json` to `^8.23.0`.
- **common, logger-plugin** (M143v, !17) — Informational: the shared redaction walker redacts the
  JSON form of a value — `toJSON` is applied once and any object is walked by its own enumerable
  fields — so five shapes that reached a log or audit record unmasked are now masked.

## [0.13.0] — 2026-11-17

### Breaking changes

- **BREAKING — common, agent-runs-plugin, auth-plugin + 5 more** (#593) — Open defect fixes across
  eight packages: custom `IAgentRunService` implementations must add `startAs`; `apiKey.header` and
  `jwt.header` set to `cookie` fail registration; form CSRF exempts header credentials with a new
  session — an API-key-to-cookie exchange needs `csrf.exemptBearer: false` — and validator faults
  surface as `AuthenticationUnavailableError` (503)
  ([upgrade step](docs/upgrading.md#apikeyheader-and-jwtheader-reject-cookie)).
- **BREAKING — cli** (M140c, #592) — Generated images set `NODE_ENV=production`, Bun images need a
  committed `bun.lock`, and a gRPC member's config must call the transport module's
  `runtimeOptions()`, which `setu workspace broker`, `setu workspace rpc` and `setu add grpc` refuse
  until it does; `@setu-ts/cli/main` exports `nodeRuntime()`
  ([upgrade step](docs/upgrading.md#member-configs-call-runtimeoptions)).
- **BREAKING — cli** (M140a, #589) — Generated bodies are bounded at 1 MiB; names and ids have
  length limits; new projects generate local session secrets and owner-only env files; `setu check`
  pins the exact CLI; a generated `runMigrations` refuses any rollback count except a positive whole
  number or `Infinity`; rollback defaults to one migration (`--down=<n>`, `--down=all`)
  ([upgrade step](docs/upgrading.md#update-the-cli-pin-in-check)).
- **BREAKING — session-plugin** (M140a, #589) — `regenerate()` clears form CSRF while preserving
  other data; fetch a fresh token after sign-in or MFA promotion. `SESSION_SECRET` resolves from
  configuration before the environment
  ([upgrade step](docs/upgrading.md#regenerate-clears-the-form-csrf-token)).
- **BREAKING — auth-plugin** (M140a, #589) — Missing or under-32-byte HS256 secrets raise
  `AuthPluginConfigurationError` during registration; use at least 32 UTF-8 or raw bytes, or
  configure `jwt: {}` to resolve JWT_SECRET from secrets, configuration, then the environment
  ([upgrade step](docs/upgrading.md#short-hs256-secrets-raise-authpluginconfigurationerror)).
- **BREAKING — websocket-plugin** (M140a, #589) — The message limit defaults to 1 MiB; set
  `maxMessageBytes: 0` to opt out, or a larger bound. A value that is not a whole number from 0 to
  2^31 - 1 is refused at construction instead of becoming unlimited
  ([upgrade step](docs/upgrading.md#websocket-messages-are-bounded-by-maxmessagebytes)).
- **BREAKING — sse-plugin** (M140a, #589) — Heartbeats default to 30 seconds; set `heartbeatMs: 0`
  to disable them. A NaN, negative, fractional or over-2^31-1 value is refused at registration
  ([upgrade step](docs/upgrading.md#sse-heartbeats-heartbeatms-0-opts-out)).
- **BREAKING — decorator-plugin** (M140a, #589) — Gateway route options reach handshake admission:
  use `@Gateway(path, { guards })`; ignored HTTP authorization decorators on gateways now fail
  startup, and class-level authorization is accepted only when the gateway declares its own
  handshake guards ([upgrade step](docs/upgrading.md#gateway-handshake-guards-are-enforced)).
- **BREAKING — common, kernel, testing + 2 more** (M139g, #585) — The typed capability registry:
  standard tokens carry a brand and infer their interfaces through `CapabilityServices`; reads
  reject wrong pairings and downcasts, writes require the bound contract, and request-bound entries
  use `requestServiceToken`. The new public types are `StandardCapabilityToken`, `CapabilityKey`,
  `RequestServiceToken`, `KeysServing`, `KeysAccepting`, `TokenEntry`, `UnboundCapability` and
  `UnboundToken`
  ([upgrade step](docs/upgrading.md#capabilityservices-types-capability-reads-and-writes)).
- **BREAKING — http-security-plugin** (#583) — Behind a trusted proxy, `X-Forwarded-Host` is
  believed only with the new `IpSecurityOptions.trustForwardedHost: true` (then from its rightmost
  entry); otherwise the public host is the `Host` the proxy sent, and `X-Forwarded-Proto` is still
  read by default, now from its rightmost entry
  ([upgrade step](docs/upgrading.md#x-forwarded-host-is-believed-only-on-opt-in)).
- **BREAKING — worker-pool-plugin** (#583) — Metrics and health name pools by label, not path: the
  new `TaskPoolOptions.label`, or the module's file name, replace the `task_module` specifier, and
  health `pools` entries carry `task` where they carried `taskModule`
  ([upgrade step](docs/upgrading.md#worker-pool-pools-are-named-by-label)).
- **BREAKING — rest-starter, microservice-starter, full-stack-starter** (#583) — The starters bound
  the request body at 1 MiB through the new `runtime` arm (`maxBodyBytes: 1_048_576`), which also
  fills `httpSecurity.requestSize`; routes that take larger bodies raise `runtime: { maxBodyBytes }`
  ([upgrade step](docs/upgrading.md#starter-apps-bound-maxbodybytes-at-1-mib)).
- **BREAKING — http-security-plugin** (#583) — `requestSizeMiddleware` refuses a malformed
  `Content-Length` with `400` instead of letting the body through unbounded, and a `maxBodySize`
  that is not a non-negative integer throws `RangeError` when the middleware is built.
- **BREAKING — auth-plugin, common** (M139a, #576) — `AuthPlugin({ confineScopedTokens })` defaults
  to `true`: a principal whose `scopes` is an array fails every role, permission and scoped-RBAC
  check — guard token routes with `requireScopes`, or set `confineScopedTokens: false` to keep the
  0.12 behaviour.
- **BREAKING — auth-plugin** (M139a, #576) — The JWT strategy refuses a verified token whose `sub`
  is missing, not a string or empty; put a subject in every token you mint, for a service token the
  client id (RFC 9068 §2.2).
- **BREAKING — common, idempotency-plugin, agent-runs-plugin** (M139c, #578) —
  `IIdempotencyService.transactional` is a required member; `AgentRunsPlugin` refuses to start
  without a transactional store — a custom `IIdempotencyService` adds the member, or register
  `IdempotencyPlugin({ transactional: { store: createDatabaseIdempotencyStore() } })`.
- **BREAKING — auth-plugin** (M139c, #578) — `IQuota.usage(key)` returns a `QuotaUsage` — the
  counter `reserve` charges, without charging it — and `IQuotaStore` gains a required
  `read(key, windowId)`; a custom `IQuotaStore` implements `read`, answering `0` for an absent or
  expired window.
- **BREAKING — cli** (M139b, #581) — Workspace member names are the ones `generate app` writes: a
  member whose name is not its lowercase kebab-case form is refused by every command that reads the
  manifest — rename the member's entry and directory, and the old name wherever another member uses
  it.

### Added

- **cli** (M141, #599) — On a project composed by `createFullStackAppFromConfig`, `setu add`
  finishes full-stack wiring it can do safely: `health` and `metrics` barrels join the starter's
  arm, `sse`, `websocket` and `realtime-backplane` set their opt-in arm, and every other arm's note
  says what the starter registers. An existing arm is never rewritten.
- **react-router-plugin, kernel, common, auth-plugin** (M141, #599) — `pagePolicies` on
  `ReactRouterPlugin` attaches middleware to a page by route id (`on: 'action'` limits it to the
  action); `RouteDefinition.middlewareGroups` (`RouteMiddlewareGroups`) and `routeMiddlewareOf`
  expose the groups; `PagePolicy` and `PageRouteSource` are exported, and the default loader
  supplies `SsrRuntime.pageRoutes`.
- **common, validation-plugin, openapi-plugin, sdk** (M137c, #590) — `formFile` and
  `FormFileOptions` validate a file field's shape (`zod`, an optional peer, is needed only for that
  subpath); `FORM_FILE_METADATA`, `FormFileMetadata`, `withFormFileMetadata` and
  `formFileMetadataOf` carry its constraints; `OpenApiEncoding` and `OpenApiMediaTypeObject`
  describe multipart encoding and request-body content; `multipart` on `ClientRequest` sends flat
  fields and files, and generated clients type binary strings as `Blob`.
- **common, openapi-plugin, auth-plugin + 4 more** (M137b, #588) — The generated document lists the
  errors a route's middleware answers with (`deriveErrorResponses`, default `true`); new
  `RouteResponseDocumentation`, `RouteResponseHeader`, `ApiResponseConfig.headers` and
  `OpenApiHeader` declare response headers, a route-level `rateLimitMiddleware`'s `429` reads
  `RATE_LIMIT_METADATA`, `RouteRateLimitMetadata`, `withRateLimitMetadata` and
  `rateLimitMetadataOf`, and `errorSchema: 'rfc9457'` points errors at one `ProblemDetails`
  component.
- **common, openapi-plugin, decorator-plugin, sdk** (M137a, #587) — Document options `contact`,
  `license`, `termsOfService`, `tags` and `externalDocs` (with `OpenApiTag` and
  `OpenApiExternalDocs`); `OpenApiDocumentOptionsError` refuses duplicate tags and a license
  carrying both `identifier` and `url`; routes gain `deprecated` and `excludeFromDocument`.
- **cli** (M139d, #582) — `setu add` accepts several validated package names with ordered progress
  and one install command; `setu add view --plugin-only` installs the rendering capability without
  example pages; `--provider`, `--type`, `--adapter`, `--dialect` and `--yes` select optional peers
  and schema-tool configuration.
- **cli** (M139d, #582) — `setu build` emits literal worker-pool task URL targets and relocates
  their `.js` URLs separately for each entry bundle; a non-literal reference naming `.task.ts` in
  the call is refused.
- **common, multi-tenancy-plugin, database-plugin** (M139c, #578) — `getRepository` and
  `getRepositoryFor` take the unit of work `db.transaction` hands out (`ITenantUnitOfWork`);
  `DatabaseTenantDataStore` implements the optional `ITenantDataStore.withUnitOfWork`; a store
  without it throws `TenantUnitOfWorkUnsupportedError`.
- **common, mail-plugin** (M139c, #578) — `MailMessage.attachments` takes `MailAttachment` in-memory
  files, inline with a `contentId`; SMTP, SES and SendGrid send them, `LogProvider` logs names and
  sizes only, and `send`/`sendTemplate` refuse a filename or content type that could break a header.
- **vector-store-plugin** (M139c, #578) — One `replaceSource` call takes 5,000 records (upsert stays
  at 500), written in slices of 500 inside pgvector's one transaction; before, a second call deleted
  the first call's records.
- **auth-plugin** (M139a, #576) — `requireAuth({ credentials: 'cookie' | 'header' })` admits only a
  principal the plugin authenticated with that credential kind; a mismatch, or a credential kind
  never recorded, is answered as unauthenticated.
- **auth-plugin** (M139a, #576) — `jwt.tenantClaim` and a per-issuer `tenantClaim` name the claim
  carrying the tenant id; a token whose verified claim differs from `request.tenant.id`, or carrying
  the claim with no tenant, is refused as `tenant-mismatch`.
- **common, auth-plugin** (M139a, #576) — `IAuthService.verifyCredentials(credentials, request?)`
  and `local.verify(identifier, secret, request?)` take an optional request, so a lookup can stay
  within `request.tenant`; `apiKey.validate` gets it too.
- **common, session-plugin** (M139a, #576) — `CSRF_EXEMPT_STATE_KEY`: in-process middleware that
  runs before form CSRF may flag an exact route that enforces its own cross-site rule; form CSRF
  then skips the request and commits no session for it.
- **runtime, common, kernel, grpc-plugin** (M139b, #581) — `RuntimePlugin({ http2: true })` serves
  cleartext HTTP/2 and HTTP/1.1 on one port (`{ key, cert }` for TLS, type `Http2TlsOptions`);
  common gains `IRequest.responseTrailers`, `StreamOptions`, `RpcTransport`/`RpcCall`/`RpcReply` and
  optional `IGrpcService.handleRpc`; `GrpcPlugin` serves native `application/grpc`, so `grpcurl`
  reaches Setu directly, and `GrpcPluginOptions.readMaxBytes` bounds each message.
- **grpc-plugin, common, cli** (M139b, #581) — `grpcClient(services, definition, target, options?)`
  calls other services as well as serving: discovery-resolved targets, one retry on
  `REFUSED_STREAM`, tracing, and `GrpcPluginOptions.clients` (`GrpcClientOptions` per
  target)/`serve: false`; `grpcClientProvider` is the same client as a DI provider
  (`ModuleFactoryProvider` in common), on the optional peer `@connectrpc/connect-node`.

### Changed

- **cli** (M140d, #594) — `setu add validation` registers `ValidationPlugin()`, and `setu check`
  reports it when installed but unregistered; `setu add database` writes `DATABASE_URL` with a local
  default; a Redis store prints what connects to Redis at startup; `setu generate` accepts `--yes`.
- **cli** (M140d, #594) — Generated code: `g schema` emits `z.strictObject({})` and prints how to
  bind it; `g middleware` sends a `Server-Timing` duration measured with `runtime.hrtime()`; event
  type names are PascalCase; a class-based module service keeps its records on the injectable
  instance.
- **cli** (M140d, #594) — Templates: READMEs name the microservice's in-memory transports and say
  `/metrics`, `/docs` and `/openapi.json` are on the application port; full-stack module controllers
  throw `notFound`/`badRequest`, and the login, guard and nav comments are accurate.
- **cli** (M140d, #594) — Agent brief and devtool: the validation rule appears only with
  `validation-plugin` installed; the brief lists `main.dev.ts` and the managed diagnostics
  allowlist; the Node devtool `dev` script loads the project's env files and the telemetry preload.
- **cli** (M140d, #594) — Interactive questions (`setu new`, `setu add`) are an arrow-key list;
  `PromptSelection`'s answer carries `shown: true` so a chosen answer is not printed twice, a redraw
  counts wrapped rows, pasted keys are each read, and `TERM=dumb` keeps the typed answer.
- **cli** (M140d, #594) — `setu add` guidance runs as printed: `qdrant` and `pgvector` get a
  CLI-written `src/vector-store.ts` with `QDRANT_URL`/`PGVECTOR_URL`, `smtp` mail gets a local
  Mailpit, and `setu check` W006 covers every provider whose registration `add` prints.
- **cli** (M140d, #594) — `setu add` at a terminal asks for every left-out choice (`--dialect`,
  `--broker`, `--queue`, `--store`, `--lock`, `--backplane`), asking a shared flag once; `--yes` and
  a non-terminal still take every default.
- **vector-store-plugin, common, cloudflare-plugin** (M140d, #594) — `VectorStorePlugin` registers a
  `vector-store` readiness indicator that joins `/ready`, through the new optional
  `IVectorStoreAdapter.isHealthy()`; to keep the previous behaviour,
  `HealthPlugin({ readiness: { exclude: ['vector-store'] } })`, and
  `setu generate health-indicator vector-store` refuses the name the plugin claims.
- **cli** (M140d, #594) — `setu add` with a connected backend prints the `docker compose` command
  and the `createTestApp` override; printed mail calls read `SMTP_HOST`/`SMTP_PORT` or
  `SENDGRID_API_KEY`; a SQLite database is ignored by Git and Docker, Drizzle's `drizzle/` by
  Prettier.
- **common** (M140a, #589) — Documents CSRF clearing on session regeneration and adds optional
  `WebSocketEventSink.maxMessageBytes` for transport admission limits.
- **runtime** (M140a, #589) — Node WebSocket upgrades use one ws server per message limit and
  enforce that limit while reading; omit the sink limit for the transport default, `0` is unlimited.
- **react-router-plugin** (M140a, #589) — A missing server build names the build task to run before
  starting the application.
- **common, validation-plugin, openapi-plugin, sdk** (M137c, #590) — A `forms: true` route's
  document lists JSON, urlencoded and multipart (multipart alone with a file field); codegen refuses
  an operation whose only request body media types it cannot send (`OpenApiCodegenError`), and code
  reading `requestBody.content['application/json'].schema` from `OpenApiDocument` now needs `?.` —
  `setu client --check` reports the drift until you regenerate.
- **openapi-plugin, rest-starter, cli** (M137b, #588) — Generated documents list derived errors and
  order responses by status; `createRestApp()`, when its validation format is RFC 9457, sets
  `errorSchema: 'rfc9457'`, which `buildRestPlugins()` and `createMicroserviceApp()` do not —
  `setu client --check` reports the drift until you regenerate.
- **realtime-backplane-plugin** (M139f, #579) — A frame published while the publisher reconnects is
  lost, never delivered late: the publish is refused at once (503, one `warn` per frame) instead of
  queued; `IRedisModule.create`'s options gain `enableOfflineQueue`.
- **service-discovery-plugin** (M139f, #579) — `KubernetesProvider.isHealthy()` rejects with the
  fetch error, the abort, or `Kubernetes EndpointSlice probe failed with HTTP <status>` instead of
  resolving `false`.
- **kernel, grpc-plugin** (M139b, #581) — gRPC replies stream: a server-streaming or bidi reply is
  written with `IResponse.stream` (`streaming: true`, which `inject()` refuses), streamed request
  bodies reach the procedure bounded by `readMaxBytes`, and the client's abort signal reaches every
  call on the new `RpcTransport.signal`.

### Fixed

- **Documentation** (M140e, M139e, #597) — The docs, READMEs, agent cards and PUBLIC_API now match
  the M140a–d output: the session-secret error names configuration as a source, the decorator
  injection error gives the standard-decorators reason, the auth recipe gains sign-out, and the
  website counts its packages from the published list.
- **cli** (#595) — `setu check` E017 scans every path a symlink gives a page directory under `app/`,
  not only the first one walked; each alias resolves relative imports from its own location, and the
  4,096-directory cap reports a larger walk as `setu.E018`.
- **cli** (M140b, #591) — Workers projects no longer emit `deno.json`; `setu add queue` is refused
  (use `CloudflarePlugin({ queue: { binding } })` with a `queue` export); the entry routes `fetch`
  and every export through one `withApplication`; READMEs gain Deploy sections; an empty port,
  broker, Redis or discovery value falls back to the generated default on every runtime.
- **cli** (#585) — The workspace `AGENTS.md` and the root README mask the userinfo of a `brokerUrl`
  override; `setu.W006` warns about installed zero-config providers and MCP without a call;
  full-stack scaffolds expose a validated `TRUST_FORWARDED_HOST` switch alongside `TRUSTED_PROXIES`.
- **cli** (#584) — `setu add graphql` pins `graphql` and `setu add grpc` pins `@connectrpc/connect`
  and `@bufbuild/protobuf`, in `package.json` or the Deno import map: both are optional peers no
  package manager installs for you.
- **graphql-plugin, logger-plugin** (#584) — The graphql runtime and Pino load errors told Node and
  Bun projects to run `deno add`; they now list the npm, Bun and Deno commands, as the gRPC loader
  already did.
- **cli** (M139d, #582) — A `--module` route on functional full-stack mounts at `/api/<m>/<name>`;
  the telemetry preload hooks instrumented HTTP, Redis, AMQP and Kafka modules only; full-stack SSR
  failures log the request id and a URL-masked stack; generated Node and Bun entries print a plain
  listening URL; a Vite bind failure exits 1 with a named port and remedy.
- **cli** (M139d, #582) — The devtool boot refusal says the application did not start;
  `setu add mcp` preserves config and prints `McpPlugin({})` with the requirement to mark a route
  with `mcpTool()` or `@McpTool()`; full-stack inserts zero-config plugins above its managed
  registration loop; database adds preserve migration scripts and create-only Drizzle or Prisma 7
  config.
- **cli** (M139d, #582) — Full-stack directly declares `exceptions`; non-memory queue scaffolds
  declare the queue package and its processor barrel; `setu workspace broker` moving a member to a
  broker that backs a queue adds `@setu-ts/queue-plugin` to the member manifest; agent briefs use
  formatter-stable lists and distinguish starter-provided options from packages that must be added.
- **cli** (M139d, #582) — Full-stack brief rules resolve services with `getService(context, TOKEN)`;
  generated barrel headers describe both registration forms; generated middleware points to
  `app/server/require-user.server.ts`; Workers config comments identify both Deno and Node;
  Kubernetes guidance documents repeatable `--pull-secret <name>`.
- **cli** (M139d, #582) — The first module can adopt its own controller while retaining its
  generated service, token, types and page; read-only wiring checks accept ordinary templates,
  regexes and division; example download refusals read the deepest bounded cause and code, terminate
  cycles and mask URL credentials.
- **kernel** (M139d, #582) — The kernel duplicate-plugin message names starter-owned options and
  distinguishes service replacement under another plugin name.
- **service-discovery-plugin** (#580) — A Consul `address` or Kubernetes `apiServer` with userinfo
  is refused at startup with a fixed message naming the `token` option, instead of `fetch` refusing
  the URL and naming it — the password no longer reaches the self-registration error or a `cause`.
- **realtime-backplane-plugin** (#580) — `close()` ends a backplane SUBSCRIBE that never answers:
  with `commandTimeoutMs: 0` it cancels the wait, and an open a `close()` overtakes no longer waits
  on UNSUBSCRIBE or QUIT; injected pairs are left connected and not subscribed.
- **vector-store-plugin** (M139c, #578) — pgvector `ensure: 'verify'` checks what the indexes are
  (`vs_<name>_src` and `vs_<name>_hnsw` as `USING hnsw (embedding vector_cosine_ops)`); both
  `ensure: 'verify'` and `ensure: 'create'` now refuse a wrong index with
  `VectorCollectionMismatchError` — drop it and recreate it with the definition the error names.
- **Documentation** (M139c, #578) — The auth, multi-tenancy and MCP `AGENT_CARD.md` files, which
  `setu agents` briefs point agents at, now state scoped-token confinement, the `sub` requirement,
  `requireAuth({ credentials })`, `tenantClaim`, the request on `local.verify`, and the MCP path's
  form-CSRF exemption.
- **mcp-plugin** (M139a, #576) — `McpPlugin` marks `POST` on its own path exempt through
  `CSRF_EXEMPT_STATE_KEY`, so an anonymous `POST /mcp` gets the `401` an MCP client needs to start
  discovery; a path ending in `/` is refused.
- **auth-plugin** (M139a, #576) — Issuer principals keep their mapped scopes (a spread no longer
  drops inherited or non-enumerable ones), and `*.localhost` URLs accept `http` per RFC 6761 for
  configuration URLs, while server-fetched URLs keep the tighter rule.
- **cli** (M139a, #576) — The full-stack template rotates the session at login: the generated login
  route calls `session.regenerate()` before writing the signed-in user; projects already generated
  should add the same call.
- **service-discovery-plugin** (M139f, #579) — A failing discovery readiness probe logs why (one
  `warn` when the failure starts, `debug` on repeats, `info` on recovery); a non-ASCII Kubernetes or
  Consul token is refused before any request, so `fetch`'s error cannot carry it into a log.
- **database-plugin** (M139f, #579) — A pg pool acquire timeout reads as saturation (indicator `up`,
  `reachable: 'unknown'`) while queries complete, and a connection lost under a statement still
  answers 504 but no longer claims the driver call bound fired.
- **queue-plugin** (M139f, #579) — A queue loop outage logs at `warn` and its recovery at `info`, so
  the M131a state tracker no longer falls back to `error` and the recovery line is written.
- **Documentation** (M139f, #579) — Alerting advice names `HealthPlugin({ details: true })`: seven
  READMEs that say to alert on a `data.<field>` now say the default `/health` body omits `data`.
- **kernel** (M139b, #581) — gRPC server streams arrived as one chunk at the end: the kernel read
  the whole Connect response before writing it, so messages sent apart reached the client together
  and an endless stream delivered nothing.
- **grpc-plugin** (M139b, #581) — The README's HTTP/2 claim was not true on Node: Node served
  HTTP/1.1 only; `RuntimePlugin({ http2 })` makes Connect and gRPC-Web over HTTP/2 real, and the
  README now states what each runtime serves.
- **runtime** (M139b, #581) — A client could choose the scheme of `request.url` (through `:scheme`
  or an absolute-form request line); served requests now take the listener's scheme, `https` only
  under TLS.

## [0.12.0] — 2026-11-07

### Breaking changes

- **BREAKING — cli** (M138, #568) — `setu new --workspace --transport`/`--transport-url` are
  removed: `--broker`/`--broker-url` name the workspace broker and
  `setu generate app <name> --rpc grpc` the member's style; `setu.workspace.json` is version 2,
  which a 0.11.0 CLI refuses
  ([upgrade step](docs/upgrading.md#--broker-and---rpc-replace---transport)).
- **BREAKING — common** (M127, #548) — `IMultiTenancyService` gains the required `lookupTenant(id)`;
  an out-of-tree implementation must add it or delegate to `MultiTenancyService`
  ([upgrade step](docs/upgrading.md#tenants-checks-every-resolved-id)).

### Added

- **cli** (#570) — `apps/grpc-workspace` shows what `setu new --workspace` and `setu generate app`
  write plus one gRPC call between members, with a conformance test that fails when the example
  drifts; `setu new --example grpc-workspace` points at `--workspace` and `--rpc grpc`.
- **agent-runs-plugin, common, database-plugin, cli** (M136, #565) — Durable agent runs:
  `AgentRunsPlugin` and `defineAgentRun` persist runs with fenced leases, transactional tool
  idempotency and stored approval deadlines; common adds `CAPABILITIES.AGENT_RUNS`,
  `IAgentRunService` and `IAgentRunStore`, database-plugin `createDatabaseAgentRunStore` and
  `DatabaseAgentRunStore`; `docs/durable-runs.md` covers recovery; tool timeouts fail with
  `tool-timeout` after `toolAttempts` (#566, #567).
- **agent-runs-plugin, common, database-plugin, cli** (M136, #565) — New agent-run types:
  `AgentRunsPluginOptions`, `AgentRunDefinition`, `AgentRunContext`, `AgentRunToolCall`,
  `AgentRunApprovalOptions`, `VERSION`, `AgentRunRow`, `AgentRunEntryRow`, `AgentRunChunkBatch`,
  `AgentRunApprovalRow`, `AgentRunStatus`, `AgentRunJson`, `AgentRunView`, `AgentRunSweepReport`,
  `AgentRunNotFoundError`, `AgentRunStateError`, `AgentRunApprovalError`, `AgentRunDefinitionError`,
  `AgentRunLeaseLostError`, `AgentRunStoreUnavailableError` and `DatabaseAgentRunStoreOptions`.
- **cli** (M138, #568) — `setu workspace broker <name>` and
  `setu workspace rpc <member> <http|grpc>` change a workspace's transport, regenerating each
  member's `src/transport/index.ts` (`messagingOptions()`, `queueOptions()`, `transportPlugins()`,
  `csrfExclusions()`) — never the config — and refusing, writing nothing, when the config does not
  call it (`--force` goes ahead); `generate app`, `setu sync` and `setu add messaging|queue|grpc`
  render it through the same planner.
- **common, vector-store-plugin** (#561) — `replaceSource` takes `{ version }` and refuses an older
  write with `VectorVersionConflictError` (409), so a late retry cannot replace a newer submission;
  `VectorReplaceOptions` and the opt-in `IVectorStoreAdapter.versionedReplace` carry it, honoured by
  memory, pgvector and Qdrant 1.16+; any other adapter refuses the version with
  `VectorOperationUnsupportedError`.
- **common, idempotency-plugin, openapi-plugin** (#561) — A route carrying `idempotent()` is
  documented with its key header as a parameter, so Swagger UI can send it;
  `RouteIdempotencyMetadata` gains `required?: boolean`.
- **common, vector-store-plugin, cloudflare-plugin, cli** (M135, #558) — Tenant-scoped vector
  retrieval: `CAPABILITIES.VECTOR_STORE` and `IVectorStore` make the tenant scope a required
  argument of every data method; `VectorStorePlugin` ships `MemoryVectorStore`, `PgVectorStore` and
  `QdrantVectorStore` behind `IVectorStoreAdapter`, cloudflare-plugin adds `VectorizeVectorStore`,
  and `setu add vector-store` installs the package; `docs/retrieval.md` is the guide.
- **common, vector-store-plugin, cloudflare-plugin, cli** (M135, #558) — New vector-store types:
  `VectorCollectionSpec`, `VectorRecord`, `VectorQuery`, `VectorMatch`, `VectorFilter`,
  `VectorFieldType`, `VectorMetadataValue`, `vectorRecordKey`, `VectorScopeRequiredError`,
  `VectorScopeInvalidError`, `VectorFilterError`, `VectorDimensionError`, `VectorRecordError`,
  `VectorCollectionUnknownError`, `VectorCollectionMismatchError`, `attachPoolErrorListener`,
  `MemoryVectorStoreOptions`, `PgVectorDatabase`, `PgVectorExecutor`, `PgVectorStoreOptions`,
  `QdrantClientLike`, `QdrantVectorStoreOptions`, `VectorStorePluginOptions`, `VectorStoreTenancy`,
  `VERSION`, `VectorizeIndexLike`, `VectorizeVectorLike` and `VectorizeVectorStoreOptions`.
- **cli** (#554) — `setu new --example mcp-tools` ships from 0.12.0 with scoped tools, idempotent
  retries, validation, rate limits and a weighted archive quota; the website guide carries the full
  scaffold-shaped application, and `setu new --example` lists `npm run build` when an example starts
  from compiled output.
- **common, kernel, decorator-plugin** (M131b, #557) — `RouteRegistrationError` carries reason,
  method, path and cause; decorated refusals name the controller and method.
- **runtime, common, metrics-plugin** (M131b, #557) — `RequestBodyReadError` carries a fixed safe
  400 hint and the native cause; Bun's size refusal becomes `RequestBodyTooLargeError`/413, and
  metrics label the hinted status and count only 5xx as errors.
- **auth-plugin, telemetry-plugin** (M134, #549) — `createQuota` adds atomic weighted budgets with
  epoch or UTC windows and issued receipts (`IQuota`, `QuotaOptions`, `QuotaReservation`,
  `IQuotaStore`, `MemoryQuotaStore`, `RedisQuotaStore`, `IQuotaRedisClient`, `QuotaExceededError`,
  `QuotaStoreUnavailableError`, `respondQuotaExceeded`); `TelemetryPlugin.registerGlobal` optionally
  connects library spans; the AI guide and `apps/ai-chat` demonstrate SDK tool loops.
- **cli, common, openapi-plugin** (M129, #547) — `setu client` boots without a port or reads JSON
  with `--input`, generating `src/clientsdk/api.ts` with the project's own SDK; `--check` is a
  read-only drift gate and `--dry-run` reports the write plan; `setu add sdk` adds opt-in `client`
  and `client:check` scripts; `IOpenApiService` moves to common.
- **mcp-plugin, common, kernel, auth-plugin + 3 more** (M133, #545, #552) — `McpPlugin`
  (`McpPluginOptions`, `McpToolDeclaration`, `McpPluginConfigurationError`) exposes explicitly
  declared routes through a stateless endpoint: `mcpTool()` and `@McpTool()` mark tools, calls
  re-enter guards, validation, tenancy, rate limits, idempotency and audit, `timeoutMs` bounds each
  call, common adds optional `IApplication.dispatch`, and `setu add mcp` installs the optional
  `@modelcontextprotocol/server` peer.
- **mcp-plugin, common, kernel, auth-plugin + 3 more** (M133, #545, #552) — New MCP types:
  `VERSION`, `MCP_TOOL_METADATA`, `RouteMcpToolMetadata`, `withMcpToolMetadata`,
  `mcpToolMetadataOf`, `DispatchOptions`, `IDEMPOTENCY_METADATA`, `withIdempotencyMetadata`,
  `idempotencyMetadataOf` and `REQUIRED_SCOPES_STATE_KEY`.
- **cli, common, react-router-plugin, full-stack-starter** (M130, #551) — Common adds
  `serviceToken`, `ServiceToken`, `requestService`, `resolveRequestService`, `RequestBoundService`
  and `RequestServiceUnavailableError`; the React Router plugin adds `getService(context, token)`,
  `serviceResolverContext`, `ServiceResolver` and `ServiceResolverUnavailableError`; `setu g module`
  writes kernel modules under `src/modules/<name>/`, `setu check` reports value imports from `app/`
  (`setu.E017`/`setu.E018`), and the starter adds `react-router-plugin` to `openapi.excludeOwners`.
- **multi-tenancy-plugin, common, database-plugin** (M127, #548) — `MultiTenancyPlugin` takes
  `tenants` — a list, an `ITenantRegistry` or a `RegistryFactory` — and checks every resolved id
  before the request carries it; instance and factory registries are cached
  (`TenantRegistryCacheOptions`); `createDatabaseTenantRegistry` (`DatabaseTenantRegistryOptions`)
  reads tenants from rows, and `lookupTenant` runs the check in queue and message handlers, throwing
  `TenantRegistryUnavailableError` on a fault.
- **common, queue-plugin, messaging-plugin, realtime-backplane-plugin** (M131a, #543) —
  `BackendUnavailableError` (503, not applied) and `BackendOutcomeUnknownError` (504, may have been
  applied) wrap recognised driver failures, keeping the driver error as `cause`; The `BackendFault`
  union, `toBackendFault` and `watchConnection` (returning a `ConnectionWatch`) are exported, and
  `PublishTimeoutError` gains the 504 hint.
- **cli** (M131a, #543) — `setu add cache|idempotency|scheduler|realtime-backplane` wire their Redis
  arms on `REDIS_URL` through the project's Redis client, honouring `--redis-client` and refusing
  one that disagrees with the client already in use.
- **cli** (M131a, #543) — Node scaffolds carry `instrumentation.mjs`, run with `--import` from every
  start script and the production image, so lazily imported drivers are instrumented;
  `setu add telemetry` installs the OTLP exporter and Node instrumentation.
- **common** (M131a, #543) — `maskUrlUserinfo` masks URL userinfo in a string — the default
  redaction rule — exported for text that never passes through a redaction service.
- **auth-plugin, common, openapi-plugin** (M132, #541, #552) — `IPrincipal` gains `scopes` and
  `actor` (an `IPrincipalActor`); `requireScopes` is an ALL-of guard, `requireAuth({ delegation })`
  refuses or requires a delegated token, and `resourceServer` (`ResourceServerOptions`) serves an
  RFC 9728 protected-resource document; 401s and scope 403s carry `WWW-Authenticate`. These are
  OAuth scopes, not M110b's scoped grants.
- **database-plugin, common, multi-tenancy-plugin** (M128, #540) — `updateVersioned` and
  `deleteVersioned` write only while the record still carries the expected version, throwing
  `VersionConflictError` (409) or `EntityNotFoundError` (404); their parameter types are
  `VersionedWritable`, `VersionedDeletable` and `VersionedWriteOptions`; `ITenantDataStore` and
  `ITenantRepository` gain optional `updateWhere`/`deleteWhere`.

### Changed

- **common, kernel** (M131b, #557) — `setHeaders` validates every entry before writing any,
  preserving prior headers on refusal and caching frozen errors.
- **common, kernel, di-plugin** (M131b, #557) — An early middleware response returns immediately
  while request cleanup and shutdown drain retain the running handler; scopes are not disposed under
  it.
- **common, di-plugin** (M131b, #557) — `createToken<T>` carries compile-time inference only; T is
  erased and tsx/start:dev does not type-check — use tsc through the generated check/build scripts.
- **auth-plugin** (M131b, #557) — A definite session-stamp mismatch deletes the HTTP auth record and
  regenerates its session when the old cookie is next presented; a stamp must only move forward, and
  read-only `fromHeaders` callers stay suspension-only.
- **openapi-plugin, sdk** (M131b, #557) — Hoisted schemas use their Zod id or site plus schema path,
  roots are reserved before descendants, and ids outside the component-name grammar are ignored;
  regenerated clients can rename component types.
- **notification-plugin** (M131a, #543) — The `notification` indicator registers with
  `{ readiness: false }`, as `mail` already is (M119b); restore it with
  `HealthPlugin({ readiness: { include: ['notification'] } })`.
- **common, queue-plugin, messaging-plugin, realtime-backplane-plugin** (M131a, #543) — Enqueue and
  publish failures answer `503`/`504` instead of a masked `500`; a client that retried only on `503`
  should treat `504` as outcome unknown and retry only with an idempotency key.
- **common** (M131a, #543) — Every string value no redaction pattern matches has its
  `scheme://user:password@host` rewritten to `scheme://***@host` in what a redaction service sees; a
  log MESSAGE string is not redacted.
- **cli** (M131a, #543) — Generated start scripts load `.env` (`--env-file-if-exists`/`--env-file`),
  and a failed boot prints one masked `Startup failed: …` line through `describeError` and exits 1.
- **common** (M131a, #543) — `describeError` masks URL userinfo in every name, message and
  classifier value before the 8192-character bound, so a cut cannot expose part of a password.
- **cache-plugin, idempotency-plugin, queue-plugin + 4 more** (M131a, #543) — The Redis stores
  attach their connection-error reporter to an injected client as well as a built one, and remove it
  when the plugin stops; `fromNodeRedis` rejects its first `connect()` at once on the first
  connection error.
- **messaging-plugin** (M131a, #543) — The broker starts one poll and one reclaim timer at
  `connect()` for all subscriptions, so a handler that subscribes lazily no longer parents every
  poll span to its request.
- **queue-plugin** (M131a, #543) — A recurring-scheduling or depth-probe failure logs one `warn`
  when it starts and one `info` on recovery instead of an `error` on every poll.
- **auth-plugin** (M132, #541) — Breaking: a token with a malformed `act` claim is refused — present
  but not an object with a non-empty `sub` or `client_id` answers `401` (issuer reason
  `act-malformed`); an absent `act` is unaffected; fix the issuer to emit that shape
  ([upgrade step](docs/upgrading.md#a-malformed-act-claim-is-refused)).
- **auth-plugin** (M132, #541) — An application with a bearer strategy or `resourceServer` sends
  `WWW-Authenticate: Bearer …` on a 401 and on a scope 403; the header is additive, but a test that
  asserted its absence must be updated.
- **auth-plugin, common, exceptions** (#539) — Breaking: the rate limiter emits draft-11
  `RateLimit`/`RateLimit-Policy` fields, refuses options it used to accept, and changes the 429's
  problem type under the Problem Details formats; `ErrorResponseInit.problem` (type
  `ProblemTypeInit`) overrides it by hand, `RedisRateLimitStore` re-arms a key found without an
  expiry, and nothing restores the old behaviour
  ([upgrade step](docs/upgrading.md#the-rate-limiter-emits-draft-11-ratelimit-fields)).

### Fixed

- **cli** (#570) — The generated workspace dev runner probes `/ready` with a one-second timeout and
  names the stalled service at its 30-second deadline, instead of holding for fetch's own 300-second
  header timeout.
- **cli** (M131d, #564) — Generated READMEs link `https://setu-ts.dev/`; `setu new --example`
  download refusals suggest `npx @setu-ts/cli new <name> --template <t>` and name the nested socket
  error's `code`; `setu add auth` on full-stack links the password sign-in recipe; `graphql-demo`
  declares `ws`.
- **Tooling** (M131d, #564) — CHANGELOG gains its missing `[0.11.0]` definition; `release:bump`
  writes the new version's definition and moves the `[unreleased]` base, and `release:verify`
  refuses a version heading without one; the website's link check now checks a fragment on another
  page.
- **Documentation** (M131d, #564) — Corrected the upgrade guide, `docs/deployment.md`,
  `docs/cli.md`, the auth, logger and telemetry READMEs, Getting Started and the example READMEs to
  match the code — including the #526 controller break, `setu agents` after an upgrade, and
  `setu workspace build`/`deploy`.
- **cli** (M131c, #560) — Workspace development reads ports from discovery (`vitePort` allocated in
  `setu.workspace.json`), members record `inspectPort`, optional `devBasePort` controls the range,
  and every allocator skips every recorded port.
- **cli** (M131c, #560) — Repeatable `workspace deploy --pull-secret` validates the names and
  checks, before building, that each Secret exists with an image-pull type; a repeatable flag given
  once without a value (`--pull-secret`, `--depends-on`, `--build-arg`) is refused, not replaced.
- **cli** (M131c, #560) — Deno tooling commands use `--no-lock`, the runtime image no longer pins
  `@setu-ts/testing`, every Workers project ignores `.dev.vars`, and a member telemetry-add
  regression test verifies the exporter dependency is recorded at the workspace root.
- **cli** (M131c, #560) — Config wiring uses: imports alone no longer satisfy `setu check`,
  `registerModules` must be called (E003/E006); a located W001 names the construct, line and
  affected symbols and silences at `setu.config.ts`; a service missing its `describe<Name>` export
  reports W005; `setu commands` omits plugin names reserved by built-ins.
- **cli** (M131c, #560) — Agent briefs include the available verification commands, and
  `setu agents --check` reports every brief written by an older CLI as stale; the first module can
  adopt its own controller, omitting generated CRUD tests; generation finds React Router's binary up
  to the workspace root; a symlinked member's refusal asks only to replace the link.
- **cli** (M131c, #560) — Workers config comments name Node through tsx as the CLI config loader,
  whose import handling refuses `cloudflare:workers`; fresh scaffolds print one install-and-check
  hint in place of per-card warnings.
- **graphql-plugin, exceptions** (#559) — A resolver that throws a 4xx `HttpError` or an error
  branded with `withHttpStatusHint` is answered with the hint's `detail` and an `extensions.code`
  instead of `Internal server error`; a 5xx stays masked.
- **kernel** (#559) — Unhandled request errors reported without a logger mask URL userinfo in the
  message, stack and causes they write to stderr, as LoggerPlugin and `errorHandler` apply.
- **session-plugin** (M131b, #557) — `regenerate()` deletes the superseded store row before
  rethrowing a request's error, so a sign-in or second-factor step that regenerates and then throws
  loses the pre-login stored session, such as an anonymous cart.
- **runtime, common** (M131b, #557) — The default Node host waits for binding and rejects a taken
  port with the native error; injected `NodeServeHost` implementations share that obligation.
- **cli** (M131b, #557) — The generated entry catches creation/start failures and prints
  connector-start guidance; `start` checks `dist/main.js` and names the build script before launch;
  both devtool usage strings name `setu devtool enable`.
- **kernel, common, logger-plugin, metrics-plugin** (M131b, #557) — Without `errorHandler`, a
  4xx-hinted failure is served with its hinted status and logged at `warn`; the new
  `fallbackErrorStatus`/`fallbackErrorHint` rule the served status, and metrics stop counting a
  thrown `HttpError` under `errorHandler` as 500.
- **runtime** (M131b, #557) — At the 32-socket cap, idle untrusted sockets are evicted before
  trusted ones; only sent authenticated success responses establish trust.
- **di-plugin, decorator-plugin** (M131b, #557) — Boot validation reports controller and unrelated
  findings together once; aliases and repeated findings are deduplicated.
- **resilience-plugin** (M131b, #557) — Invalid attempt counts or delays throw `RangeError` at
  registration/wrap time, including a delay longer than a runtime timer can wait (2^31 - 1 ms); a
  computed exponential backoff is capped there, and a limit of 1 executes once.
- **messaging-plugin** (M131b, #557) — The consumer skips its already-delivered partition window
  after a first-join rewind, while delivering earlier historical offsets.
- **full-stack-starter, react-router-plugin, http-security-plugin** (M131b, #557) — With React
  Router configured, both starter entry points default `referrerPolicy` to same-origin and preserve
  explicit or disabled-header choices.
- **cli, view-plugin** (M131b, #557) — The generated layout emits a doctype; `renderView` and
  `@Render` continue sending engine output unchanged.
- **cli** (#553) — `setu new --example` downloads the examples as they now stand: the repository
  examples were brought back to the CLI scaffold's structure, with the offered file lists for
  `cqrs`, `di-decorators`, `graphql-demo` and `grpc` regenerated.
- **cli** (#554) — `setu check` reads a configuration using `env['KEY']` (a computed member access
  naming an ordinary property classifies like `env.JWT_SECRET`), and refuses the legacy
  `__defineGetter__`, `__defineSetter__`, `__lookupGetter__` and `__lookupSetter__` accessors, which
  make `setu.config.ts` unclassifiable.
- **exceptions** (M130, #551) — `errorHandler` and the runtime error sink mask URL userinfo in the
  message, stack and cause they log, and a thrown `HttpError`'s served body is masked too —
  `postgres://***@db/x`, keeping the host.
- **cli** (M129, #547) — `setu add openapi` installs the exact `swagger-ui-dist` release the
  integrity hashes match, so an application using the default self-hosted assets boots on Node, Deno
  and Bun.
- **kernel** (M133, #545) — A streamed response whose source emits zero-length chunks without pause
  no longer exhausts the heap: every streamed body now drops empty chunks and waits a runtime timer
  turn after each one.
- **queue-plugin** (M131a, #543) — A stopped Redis reads `down` on the queue indicator again: the
  adapter's probe answers `false` without I/O when the client's own `status` says it lost its
  connection.
- **cli** — The `REDIS_URL` comment `setu new --broker` and `setu add` write into `.env` says what
  reads the value: the local start scripts, while a deployment sets the variable in its own
  environment.
- **messaging-plugin** (M131a, #543) — `publishTimeoutMs: 0` removes only the plugin's bound; an
  injected node-redis client still applies `fromNodeRedis`'s `commandTimeoutMs` (default 15 s), and
  the README says how to raise it.
- **auth-plugin** (M132, #541) — A `jwt.scheme` configured with capitals (for example `'Token'`) no
  longer refuses every token: the scheme is now matched case-insensitively.
- **database-plugin** (M128, #540) — A connection lost while a Drizzle × PostgreSQL transaction was
  open no longer exits the process: every checked-out client gets an `'error'` listener, and the
  transaction answers `503`.
- **database-plugin** (M128, #540) — Outage-time driver errors that answered a masked `500` are
  classified `503`/`504`, each measured on the real engine — node-postgres, Prisma, mysql2, libsql
  and MongoDB.
- **database-plugin** (M128, #540) — `IDatabaseService.transaction()` no longer classifies an error
  its own work throws, so a refused HTTP call inside an inbox handler is reported as itself rather
  than as `DatabaseUnavailableError`; repository calls inside the work are still classified.
- **database-plugin, multi-tenancy-plugin** (M128, #540) — A refused conditional-write precondition
  or payload (`UnsupportedQueryFeatureError`, feature `'write-precondition'`) answers
  `400 Bad Request` with the fixed detail instead of a masked `500`; `MemoryTenantDataStore`'s
  refusals reject rather than throwing synchronously, and both tenant stores refuse an empty
  precondition.
- **database-plugin** (M128, #540) — `getRepository()` returns one repository per entity instead of
  rebuilding its data source and wrapper on every call, the cost behind the measured point-read gap.
- **cli** (#537) — `setu add messaging`/`queue` append the connection variable to the project's
  dotenv file with its local default (and to the tracked `.example` empty), leaving an existing
  assignment alone; the file is the `envFilePath` `setu.config.ts` declares.

### Security

- **websocket-plugin, kernel, common** (#562) — A page on another site could open any WebSocket
  route with the user's cookies; `WebSocketPlugin` now answers `403` to a handshake whose `Origin`
  is neither the app's public origin nor in the new `allowedOrigins` option (`checkOrigin: false`
  turns the check off).
- **graphql-plugin** (#562) — `IGraphqlService.execute` with a request context and no method runs a
  mutation only for `POST`, deriving the method from the request and failing closed; an explicit
  method still wins.
- **graphql-plugin** (#559) — `POST /graphql` and `POST /graphql/stream` require the `content-type`
  media type to equal `application/json` (parameters ignored) and answer anything else `415`;
  `GET /graphql/stream` refuses a mutation `405` with `Allow: POST`.

## [0.11.0] — 2026-10-30

### Breaking changes

- **BREAKING — cli** (#526) — Every file that registers routes is now a `<name>.controller.ts`, kept
  in `src/controllers/` until the first `setu g module` moves everything into `src/modules/<name>/`;
  existing projects move by hand or with `--adopt-controllers`, and once modules exist,
  `controller`, `route`, `service`, `sse` and `setu add view` require `--module`
  ([upgrade step](docs/upgrading.md#one-place-for-routes-controllerts-files)).
- **BREAKING — openapi-plugin, validation-plugin, decorator-plugin** (#496) — Zod 3 support is
  removed: the range is `zod >=4.6.6 <5`, and a schema without `toJSONSchema` — including any Zod 3
  schema — degrades to `{}`; upgrade Zod and migrate Zod 3 APIs before regenerating documents and
  clients
  ([upgrade step](docs/upgrading.md#upgrade-zod-and-override-azuremsal-node-for-azure-secrets)).
- **BREAKING — di-plugin, common, decorator-plugin** (M125) — A `singleton` reaching a `scoped`
  provider, directly or through a `transient`, fails the boot with `ContainerValidationError`, as do
  a missing dependency and a cycle; a `scoped` token resolved on the root throws
  `ScopeRequiredError` — reach it through `forRequest(ctx)`, `@Params(Service(token))` or
  `createScope()`
  ([upgrade step](docs/upgrading.md#a-singleton-reaching-a-scoped-service-fails-the-boot)).
- **BREAKING — di-plugin** (M125) — `DiPlugin` closes the container after the last bootstrap hook,
  so a later `register` throws `ContainerClosedError`; a scope may register a token its parent lacks
  but no longer shadow one it has — register on the root or use `overrideProvider` in tests
  ([upgrade step](docs/upgrading.md#diplugin-closes-the-container-after-the-last-bootstrap-hook)).
- **BREAKING — common** (M125) — `FactoryProvider.useFactory` is called with the resolved `inject`
  entries in order; a factory that closes over the container still works, but boot validation cannot
  see its dependencies — declare `inject` instead
  ([upgrade step](docs/upgrading.md#usefactory-receives-its-resolved-inject-entries)).
- **BREAKING — kernel, graphql-plugin** (#518) — A route pattern outside the grammar — static
  segments, `:name`, a final `:name?`, `*` segments and a final `prefix*` — throws at registration,
  naming the unsupported part; `router.group()` joins its prefix with exactly one `/`.
- **BREAKING — common** (#518) — `IResponse` gains the required `setHeaders`, which sets several
  headers at once; an application class or test fake typed as `IResponse` must add it — a loop over
  its own `header()` is enough.
- **BREAKING — common** (M125) — `IContainer` gains the required `forRequest(ctx)` and `dispose()`,
  so an application's own implementation must add them; `ProviderOptions` is now generic
  `ProviderOptions<T = unknown>`
  ([upgrade step](docs/upgrading.md#own-icontainer-implementations-add-forrequest-and-dispose)).
- **BREAKING — di-plugin** (M125) — `ScopeManager` is removed with the compiled graph; nothing
  replaces it as an export
  ([upgrade step](docs/upgrading.md#own-icontainer-implementations-add-forrequest-and-dispose)).
- **BREAKING — decorator-plugin** (M125) — A decorated controller is a DI `singleton` whatever
  `defaultScope` says; a constructor reaching a `scoped` service fails the boot — take the service
  as `@Params(Service(token))` on the handler instead
  ([upgrade step](docs/upgrading.md#a-singleton-reaching-a-scoped-service-fails-the-boot)).

### Added

- **cli** (#528) — `setu new <name> --example <app>` (and
  `npm create @setu-ts <name> -- --example <app>`) downloads an offered example and rewrites it into
  a standalone Node project; a dry run fetches nothing and a failed download writes nothing.
- **common, cli, telemetry-plugin + 7 more** (M117, #525) — `fromNodeRedis(client, options?)` wraps
  a node-redis (`redis` v5/v6) client so every Redis-backed plugin's `client` option takes it; the
  adapter bounds each command with its own `commandTimeoutMs` (default 15 s), and ioredis stays the
  default.
- **common, cli, telemetry-plugin + 7 more** (M117, #525) — The node-redis adapter is
  `NodeRedisAdapter` (over `NodeRedisClientLike`, with `NodeRedisAdapterOptions`); `fromNodeRedis`
  also takes a `NodeRedisClientFactory`, so `redis` can load after the instrumentation is
  registered.
- **common, cli, telemetry-plugin + 7 more** (M117, #525) — `setu new` and `setu add` take
  `--redis-client ioredis|node-redis`; a node-redis project wires each plugin through a generated
  `src/node-redis.ts`, and its node-redis outages answer `503` as ioredis outages do.
- **cli, common** (M122, #522) — `setu workspace build` and `setu workspace deploy` build one image
  per member and deploy the workspace — into a `kind-*` cluster or to `--registry`, with `--dry-run`
  showing the plan — refusing first and naming every missing variable; new roots get `build`,
  `deploy` and `test` scripts, and `parseEnv` moves into common.
- **runtime** (M126, #521) — The explicitly activated diagnostics connector binds on Node as well as
  Deno, through a private IPv4-loopback `node:http` server; Bun and Workers continue to refuse it.
- **auth-plugin** (M124, #520) — `signIn: { providers: [] }` is accepted without `mfa` or
  `passkeys`, so a password-only application gets `refreshPrincipal`'s per-request re-check;
  `requireAuth({ signInPage })` (`RequireAuthOptions`) redirects an unauthenticated browser
  navigation to the sign-in page.
- **auth-plugin** (M124, #520) — `signIn.sessionStamp` (`SessionStamp`) ends every session of a user
  whose stamp changes — its digest is compared in constant time on every request — and
  `safeReturnTo` is exported for an application's own login handler.
- **cli** (M121, #519) — Full-stack scaffolds and workspace members render messaging and queue
  options from the workspace transport; `setu add messaging` and `setu add queue` accept standalone
  `--broker`/`--queue` and preserve existing values, and `setu add react-router` refuses a
  non-full-stack project.
- **cli** (M123, #517) — Full-stack scaffolds ship a styled shell: Tailwind 4, shadcn tokens,
  Button/Card and a light/dark/system toggle; `setu add view` adds JSX, the Tailwind build and the
  `/ui` example, preserving existing choices.
- **cli** (M120b, #516) — Generated install steps mount an optional BuildKit secret `npmrc` at
  `/root/.npmrc`, so a private registry token reaches the install without entering an image layer;
  generated Dockerfiles now need BuildKit.
- **cli** (M120, #515) — `setu build` checks wiring and bundles one Node service, and generated Node
  starts now require a build — use `start:dev` and `start:debug` for development; production images
  install production dependencies and build frontend artifacts in the image.
- **logger-plugin** (#512) — `LoggerPlugin({ transport: 'custom', logger })` wraps an application
  `ILogger` with level filtering, redaction, request logging and trace correlation; a mismatch
  throws `LoggerConfigurationError` at construction.
- **cli** (#512) — `setu new` and `setu generate app` take `--logger console|pino`; the prompt, help
  and dry run report the choice, and Pino on Workers is refused by name.
- **cli** (M118, #510) — `setu check [--dir] [--strict]` is a read-only wiring gate with stable
  finding ids (`setu.E001`–`setu.E013`, `setu.W001`–`setu.W004`), silenced per id or path in
  `.setu-ts/check.json`; `setu sync [--dir] [--dry-run]` rewrites every CLI-managed barrel from its
  directory.
- **common, realtime-backplane-plugin, cloudflare-plugin** (#511) — `dispatchRealtimeFrame` and
  `createRealtimeHandlerErrorReporter` share subscriber isolation and per-handler diagnostics,
  contracted by `IRealtimeHandlerErrorReporter` and `RealtimeHandlerErrorReporterOptions`;
  `onHandlerError` replaces default logging on the backplane options.
- **feature-flags-plugin** (#511) — `LaunchDarklyProviderOptions.maxCachedContexts` caps the least
  recently used context snapshots, default 10,000, validated at provider construction.
- **common, di-plugin, kernel, decorator-plugin, testing** (M125) — The container compiles its graph
  into direct factories and validates it once at boot: `createToken<T>(name)` returns an
  `InjectionToken<T>` accepted wherever a `ContainerToken<T>` is, and `InjectEntry` is one `inject`
  element.
- **common, di-plugin, kernel, decorator-plugin, testing** (M125) — `IContainer.forRequest(ctx)`
  returns the request scope; `IContainer.dispose()` and `ProviderOptions.dispose` release what the
  container created, bounded at 5000 ms per disposal; `ContainerConfig.timing` and
  `ContainerConfig.reportDisposeError` schedule and report it.
- **common, di-plugin, kernel, decorator-plugin, testing** (M125) — `IRequestContext.defer(cleanup)`
  and `IRequestContext.slot(key, create)` give a request its cleanup and owner-keyed storage;
  `@Params(Service(token))` resolves from the request scope on every call, and `DiContainer.close()`
  ends registration.
- **di-plugin** (M125) — New errors: `ContainerValidationError` (with `findings`),
  `ScopeRequiredError`, `ScopeDisposedError`, `ContainerClosedError` and
  `RequestScopeUnavailableError`.
- **common, database-plugin** (M119e) — Portable database errors: `UnknownPayloadFieldError` moves
  to common, `InvalidFieldValueError` is the fixed 400 field-type refusal, and
  `MissingKeyColumnError` and `TenantColumnUnresolvedError` name server configuration faults.
- **messaging-plugin** (M119a) — `PublishTimeoutError` names a publish that outlived its
  acknowledgement bound and may still be delivered, carrying `topic` and `timeoutMs`;
  `publishTimeoutMs` (default 15000 ms, `0` unbounded) now bounds the Redis Streams and NATS arms
  too.
- **common** (M119g, #500) — `describeError(value)` renders any thrown value as one bounded
  diagnostic line — members, codes and cause included — and is the one renderer behind the
  connection, idempotency and messaging error lines.
- **common** (M119b) — `HealthIndicatorOptions` gives an indicator a `readiness` membership on both
  registration surfaces (`IHealthApi.register`, `IHealthService.registerIndicator`); an indicator
  outside readiness still runs in `check()` but is absent from `/ready`.
- **health-plugin** (M119b) — `HealthPluginOptions.readiness` (`include`/`exclude`) forces a named
  indicator into or out of readiness, overriding what the contributor declared; an invalid list
  throws a `TypeError` at `HealthPlugin(...)`.
- **cli** (M119h, #506) — `setu agents --check --strict` turns each agent-card warning into a
  finding and exits 1, so a CI step after `install` fails when a package's `AGENT_CARD.md` was not
  delivered.
- **cli** (M119h, #506) — A `cloudflare-workers` scaffold carries `test` and `test:e2e` scripts
  running against the real Worker on workerd through wrangler's `createTestHarness`, plus
  `test/support/server.ts`.
- **cli** (M119h, #506) — `CliDependencies` gains the optional `logicalCwd`, which `setu agents`
  uses solely to refuse a write through a symlinked workspace member, never to authorize one.

### Changed

- **cli** (M119i, #528) — Agent briefs list and gloss development commands and name the member
  development entry; existing projects re-run `setu agents`, whose `--check` reports the old briefs
  stale.
- **scheduler-plugin** (M117, #525) — `IRedisLockClient.eval` returns `Promise<unknown>`; the lock
  ignores the result, and any client that satisfied the old type still does.
- **realtime-backplane-plugin** (M117, #525) — `IRedisBackplaneClient` gains an optional
  `connect?()`, called when the backplane starts, so a lazily connecting client reports its real
  health from the start.
- **cli** (M126, #521) — `--devtool` and `setu devtool enable` support Node projects and workspace
  members; development entries read credentials and exit through runtime services, and older
  CLI-owned entries remain recognized.
- **common** (#513) — `redactRecord()` returns a snapshot: every plain object and array it walks is
  copied, so a logger serializes exactly the values redaction checked; compare subtrees by value,
  not `===`.
- **logger-plugin** (#512) — Request logging emits one `request completed` at `info` and moves
  `request received` to `debug`; `LoggerPlugin({ requestLogging: true, level: 'debug' })` restores
  the arrival/completion pair.
- **cli** (#512) — Generated Node, Deno and Bun projects use Pino by default; Workers stays on
  console, and `--logger console` keeps console output without installing Pino.
- **cli** (M118, #510) — Generated projects run `setu check` from their `check` script; `check` and
  `sync` are built-in verbs that now shadow a plugin command of the same name.
- **common, cli + 47 more** (M119f, #505) — Every optional-peer loader names its npm package and
  install location through `OptionalDependencyUnavailableError`'s new `requiredBy`, and `setu add`
  records its peers in both member and root `package.json`.
- **database-plugin** (M119e) — The Drizzle tenant bridge resolves the configured column — a
  `tenant_id` column to its `tenantId` property — per entity; an absent or ambiguous mapping fails
  before statement I/O, and updates strip the resolved property.
- **common, database-plugin, cloudflare-plugin** (M119e) — `sortFingerprint` gains an
  entity/key-column scope, and all eight data sources refuse legacy and cross-entity cursors with
  `InvalidCursorError`; restart pagination once.
- **common, kernel, runtime, testing** (#518) — The request identity guard
  (`installRequestIdentityGuard`) is installed once per request class, so `Object.keys` and
  `JSON.stringify` of a framework-created request no longer list `user`, `tenant` and `locale`.
- **messaging-plugin** (M119a) — A NATS `subscribe()` (or `respond()`) with no `queue` now shares
  one durable consumer per topic, so each message reaches one replica; pass a per-replica `queue` to
  keep the old fan-out.
- **messaging-plugin** (M119a) — A Redis Streams publish now rejects at `publishTimeoutMs` (default
  15000 ms) with `PublishTimeoutError` instead of holding indefinitely against a paused Redis;
  `publishTimeoutMs: 0` restores the unbounded wait.
- **messaging-plugin** (M119a) — The NATS publish bound moves from the client's fixed 5 s to
  `publishTimeoutMs` (default 15000 ms), and an expired publish rejects with `PublishTimeoutError`.
- **mail-plugin** (M119b) — The `mail` indicator is out of readiness by default, so a mail outage no
  longer fails `/ready`; `HealthPlugin({ readiness: { include: ['mail'] } })` restores the previous
  behaviour.
- **grpc-plugin** (M119b) — The gRPC health bridge maps the readiness report, so it agrees with
  `/ready` and an indicator out of readiness no longer turns the server `NOT_SERVING`.
- **queue-plugin** (M119b) — For every queue adapter, a reachability check that does not answer
  within its 2 s bound reports `up` with `reachable: 'unknown'` instead of `down`.
- **http-security-plugin** (M119c) — The CSRF check accepts `Origin: null` with
  `Sec-Fetch-Site: same-origin`, so a same-origin form POST under the default referrer policy
  passes; `acceptNullOriginSameOrigin: false` restores the refusal.
- **cli** (M119c) — Generated Node `test` and `test:e2e` scripts pass `--test-force-exit`, so a test
  whose application failed to start fails promptly instead of hanging CI.
- **cli** (M119c) — In a Redis-transport workspace, `setu add cache`, `setu add scheduler` and
  `setu add realtime-backplane` write the Redis arm and install `ioredis`; elsewhere the in-memory
  default is unchanged.
- **cli** (M119h, #506) — `setu agents --dry-run` reports `would create`, `would update` or
  `unchanged`, and both modes refuse the whole run when a target is unwritable, exiting 1 with
  nothing written.
- **cli** (M119h, #506) — `setu generate … --module` prints the exact activation lines to add when
  the named module is not activated, or when `setu.config.ts` does not reference its barrel.
- **cli** (M119h, #506) — A workspace ownership refusal names a remedy for its reason: replace a
  symlink, fix the layout, or run in a workspace you own.

### Fixed

- **http-security-plugin** (#529) — IP security validates every examined `X-Forwarded-For` or
  `ipHeader` entry and strips numeric ports; an invalid entry stops resolution instead of publishing
  arbitrary text or falling back to the socket peer.
- **cli** (#528) — A generated `vite.config.ts` reads a workspace library's name from `package.json`
  as well as `deno.json`, so a Node or Bun library is no longer bundled a second time; existing
  projects add `'package.json'` to `readLibraryManifest`'s file list.
- **cli** (M117, #525) — The provider call `setu add` writes into `setu.config.ts` is laid out for
  Deno's `deno fmt`, so a Deno project no longer fails `deno fmt --check` after its first add.
- **cli** (#524) — Route, controller and module generation refuses kernel routes that would shadow
  an existing full-stack page, and `setu add events`, `cqrs` and `queue` wire the generated handler
  barrels into the starter's option arms.
- **kernel** (#518) — Route matching moves to a trie: the old router re-parsed every pattern on
  every request (13-20% of request CPU on Bun); the tie-break, trailing slashes and parameter names
  are unchanged.
- **kernel, common + 3 more** (#518) — Per-request work on the request path shrinks: the middleware
  chain drops its per-stage `async` wrapper, redaction and metric labels avoid per-call scaffolding,
  and the default security headers are copied in one step.
- **metrics-plugin** (#518) — A `Histogram` configured with the same boundary twice counts each
  observation once, an `Infinity` boundary is the `+Inf` bucket, and a `NaN` boundary is refused at
  construction.
- **common, logger-plugin, metrics-plugin** (#512) — Logging and metrics hot paths compile their
  matchers once, bound matcher results, reuse root redaction compilation, and cache byte-identical
  label keys, retaining only observed combinations.
- **realtime-backplane-plugin, cloudflare-plugin** (#511) — Async subscriber rejections are captured
  and reported without an unhandled rejection, synchronous throws reach the logger by default, and
  repeated failures debug after the first warning.
- **service-discovery-plugin, feature-flags-plugin, sse-plugin** (#511) — Amortised discovery sweeps
  drop expired ejection state, LaunchDarkly evicts least recently used snapshots, and SSE membership
  is reclaimed when the last member leaves.
- **auth-plugin** (#509) — Expired in-memory rate-limit and refresh-token state is swept without
  evicting live limits or revoked records.
- **metrics-plugin** (#509) — Unknown HTTP method labels use `_OTHER` on both success and error
  paths; the nine known uppercase methods keep their names.
- **realtime-backplane-plugin** (#509) — Memory, messaging and Redis transports retain the most
  recent 100 `handlerErrors`, oldest first.
- **mail-plugin** (#509) — `LogProvider.messages` keeps the most recent 1,000 messages in send
  order; its optional `sink` still receives every send.
- **diagnostics-plugin** (#509) — Authenticated promotion sweeps fully refilled token buckets at
  doubling thresholds; drained and partially refilled buckets retain their limits.
- **websocket-plugin** (#509) — `RoomRegistry.get(name)` documents that it creates on lookup; use
  `peek()` for client-supplied room-name reads.
- **di-plugin, decorator-plugin** (M125) — A singleton no longer captures a scoped service — the
  first such capture is refused at boot — and an `@Optional` dependency now honours the resolving
  scope.
- **Documentation** (M119i, #528) — The upgrade guide, guides, READMEs, agent cards and
  `PUBLIC_API.md` now state what the code does, every package README is compiled by the fence gate,
  and links into renamed release sections are checked.
- **database-plugin** (M119e) — Prisma unknown payload arguments become `UnknownPayloadFieldError`
  and other validation and `P2007` refusals `InvalidFieldValueError`, replacing conditional writes'
  previous `501`; refusal causes are fresh fixed-message errors.
- **cloudflare-plugin** (M119e) — D1 unknown payload fields and invalid identifiers become
  `UnknownPayloadFieldError`, and STRICT-table type refusals `InvalidFieldValueError`.
- **database-plugin** (M119e) — Malformed PostgreSQL keys and mistyped payload values become
  `InvalidFieldValueError` with a scrubbed cause through Drizzle; existing HTTP-hinted errors retain
  their identity.
- **database-plugin** (M119e) — Registered tables with explicit incorrect primary keys throw
  `MissingKeyColumnError` at connect; an id-less table registered for the typed query builder
  remains valid until repository creation.
- **database-plugin** (M119e) — Unhandled Drizzle pool errors no longer exit the process: the plugin
  attaches an idle-error reporting listener only when the app's pool has none.
- **cli** (M119c) — A generated full-stack app reads `TRUSTED_PROXIES` (comma-separated CIDRs), so
  it can run behind a TLS-terminating proxy instead of answering 400 on every action.
- **cli** (M119c) — The CLI installs `swagger-ui-dist@5.33.3` exactly: a `^5` range resolved a newer
  release whose files fail the OpenAPI plugin's SRI hashes.
- **cli** (M119c) — `setu add telemetry` installs its four OpenTelemetry peers, with
  `@opentelemetry/api` held at `~1.9.0`; the printed registration crashed at start.
- **service-discovery-plugin** (M119c) — Kubernetes discovery outside a pod names `token` and
  `apiServer` in its `DiscoveryUnavailableError` instead of reporting a silent `down`.
- **Documentation** (M119c) — The http-security CORS + CSRF example allows the `x-csrf-token` header
  it requires, and the session-plugin README names the bearer exemption's session-commit effect.
- **http-security-plugin** (M119d) — A malformed or oversized `Forwarded` element is now a boundary:
  the elements to its right are still read, the trust walk stops there, and an over-bound field is
  re-read from the right.
- **http-security-plugin** (M119d) — Every published client address is normalized — IPv4-mapped
  becomes dotted IPv4, IPv6 canonical lowercase — so one client has one rate-limit and audit key;
  mapped and non-canonical clients get a new key after upgrading.
- **common** (M119g) — Connection-error lines render through `describeError`, so an ioredis
  `AggregateError` with an empty message no longer logs `error: ""`; the de-dup key is that
  rendering.
- **auth-plugin** (M119g) — A sign-in provider outage names its reason (`key-set-missing`,
  `discovery-endpoint-invalid`, or the last discovery failure) at `warn`, once per state change; the
  logout path and the outside-issuer bearer path share the reporter.
- **service-discovery-plugin** (M119g, #500) — A cold service-discovery outage is a named 503 with a
  fixed detail; configuration failures stay unbranded and answer 500.
- **messaging-plugin** (#493) — Kafka watermark capture on a new topic retries the errors kafkajs
  marks retriable within the `KafkaOptions.retry` budget, so messages published between
  `subscribe()` and the group's first join are delivered.
- **messaging-plugin** (M119a) — A queue-less NATS subscription no longer replays the stream on
  every start: it shares one durable consumer per topic, the `request()` reply inbox is ephemeral,
  and consumers earlier releases leaked are reaped after 5 minutes idle.
- **messaging-plugin** (M119a) — A fresh Kafka consumer group no longer delivers its first message
  twice: each delivery records the first offset it saw, and the first join skips a partition already
  delivered from its start point.
- **messaging-plugin** (M119a) — A Redis Streams `publish()` no longer hangs against a paused Redis:
  its `XADD` is wrapped in the publish deadline and rejects with `PublishTimeoutError`; consumer
  reads are unaffected.
- **messaging-plugin** (M119a) — Kafka, Pub/Sub and RabbitMQ publish timeouts reject with
  `PublishTimeoutError` instead of a bare `Error`; their message texts are unchanged, so a caller
  matching on the text keeps working.
- **messaging-plugin** (M119a) — The README's outbox `store-write-failing` claim is corrected: a
  pause at a settlement write that outlives `storeTimeoutMs` reports it too; behaviour is unchanged.
- **mail-plugin, health-plugin** (M119b) — A shared mail outage no longer takes every replica out of
  rotation at once: it stays visible on `/health` (503, alerting) without failing `/ready` on every
  replica.
- **realtime-backplane-plugin** (M119b) — A paused Redis no longer takes the replica out of rotation
  through the `realtime-backplane` indicator: its reachability check is cached 5 s and bounded at 2
  s, reporting `reachable: 'unknown'` and staying `up`.
- **queue-plugin** (M119b) — The RabbitMQ queue indicator no longer reports `reachable: true` while
  the broker is paused: the check opens and closes a throwaway AMQP channel, so a refused round trip
  answers `false` and a hung one `'unknown'`.
- **database-plugin** (M119b) — A paused database reads `degraded` within one ~2 s bound instead of
  `down` after ~4 s: the migration readiness wrapper skips the ledger read unless the connection is
  reachable.
- **cli** (M119h, #506) — `setu new --runtime cloudflare-workers` refuses a wrangler-refused name
  (lowercase letters, digits and `-`, at most 63 characters) before any write, and every runtime
  refuses a control character as typed.
- **cli** (M119h, #506) — A re-run of an interrupted `setu adopt` reads the manifest where the
  interruption left it: both probes read the root and the planned member directory, so a moved
  `deno.json` no longer turns a Deno workspace into a Node one.
- **cli** (M119h, #506) — A generated module's 404 no longer echoes the caller's id: the detail is
  the fixed `<Pascal> not found.`; the request logger still records the path.
- **cli** (M119h) — The generated injectable-service comment names the class-level `@Inject(...)`,
  one token per constructor argument in order, where it said "on a constructor parameter".
- **cli** (M119h, #506) — Documentation links printed by the CLI name its own version tag
  (`blob/v<version>/…`) instead of `develop`, which can move ahead of the installed release.

### Security

- **Tooling** (#496) — Two High dependency advisories are cleared —
  [GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5) and
  [GHSA-xcx6-jx8p-x3h5](https://github.com/advisories/GHSA-xcx6-jx8p-x3h5): Zod 3 leaves the
  workspace, and `@azure/msal-node` is overridden to `^7.1.0` because `@azure/identity` still
  requests the vulnerable 6.x line.
- **common, logger-plugin, metrics-plugin** (#513) — Redaction skips over-long field paths and reads
  each property once, so a getter cannot swap in an unchecked secret; a throwing logger or sink
  loses that record instead of failing the request.

## [0.10.0] — 2026-10-22

### Breaking changes

- **BREAKING — health-plugin** (M113f) — `/health`, `/live` and `/ready` omit indicator data and
  latency by default; dashboards needing the old body set `details: true`
  ([upgrade step](docs/upgrading.md#set-details-true-for-full-health-bodies)).
- **BREAKING — openapi-plugin, cli** (M113f) — Swagger self-hosts three fixed local assets and
  excludes those routes from its spec; the new `SwaggerOptions` type selects self-hosted, CDN or
  custom-base delivery: install the optional `swagger-ui-dist` peer or select
  `swagger: { assets: 'cdn' }`
  ([upgrade step](docs/upgrading.md#swaggeroptions-selects-the-asset-mode)).

### Added

- **cli** (M116) — `setu agents` writes the project's `AGENTS.md` from its real state between
  `<!-- setu-agents:begin -->` and `<!-- setu-agents:end -->` markers; `--check`, `--dry-run` and
  `--dir` are available, and every published package ships an `AGENT_CARD.md`.
- **cli** (M114) — `setu generate module <name>` makes a functional module self-contained;
  `--module <name>` places a `service`, `route`, `controller` or `schema` inside one, and the new
  `schema` schematic writes `src/shared/schemas/<name>.schemas.ts`.
- **cli** (M114) — `SchematicOptions` gains `targetModule` and `moduleArtifacts`; every template
  installing `validation-plugin` declares `zod`, and `setu add validation` adds it on every runtime.
- **cli** (M114) — `setu new` emits `test/support/server.ts` and `test/e2e/app.e2e.test.ts` on every
  socket target, `setu g module` adds a per-module e2e test, and the new `test:e2e` task runs only
  `*.e2e.test.ts`.
- **validation-plugin** (M114) — `validateBody` and friends return
  `ValidatorMiddleware<ValidatedOutput<S>>` — a `MiddlewareFunction` with one added member,
  `value(ctx)`, so the handler reads the schema's parsed output type with no cast.
- **validation-plugin** (M114) — `validateBody(schema, { forms: true })` and
  `@ValidateBody(schema, { forms: true })` validate form bodies with the same schema; pair an
  opted-in route with `csrfFormMiddleware`, and `ValidationMiddlewareOptions` in common carries the
  option.
- **common, http-security-plugin, session-plugin, kernel** (M113n, #473) —
  `REQUEST_ORIGIN_STATE_KEY`, `RequestOrigin`, `requestOriginOf(ctx)` and `publicRequestUrl(ctx)`
  share the trusted public origin; `forwardedHeader: 'forwarded'` selects RFC 7239 parsing; session
  `cookie.secure: 'auto'` follows the protocol; `InjectRequest.ip` supplies a peer in tests.
- **sdk** (M113k) — `OperationRequestOptions` gives every generated operation an optional trailing
  `request` argument carrying `idempotencyKey` and `signal`; existing calls are unaffected.
- **common, database-plugin** (M113g) — New exports: `assertPrimaryKeyUnchanged`,
  `PrimaryKeyChangeError` (400), `InvalidCursorError` (400), `UnknownPayloadFieldError` (400) and
  `DatabaseTimeoutError` (504) — the last for a `query_timeout` refusal, where a retried write must
  be idempotent.
- **auth-plugin** (M113e) — `PasswordHasherOptions` sets the iteration count for new hashes
  (100,000–10,000,000), and `needsRehash(stored)` reports a hash made with fewer iterations so the
  application can replace it on sign-in.
- **auth-plugin, session-plugin** (M113e) — `scopedRbac.principalAuthorityIsGlobal` and
  `csrf.exemptBearer` are the opt-outs for the scoped-RBAC and form-CSRF breaking entries.
- **scheduler-plugin** (M113b) — `IDistributedLock` gains optional `isHealthy?()` and
  `IRedisLockClient` optional `ping?()`; the scheduler indicator adds `data.lock.reachable`, cached
  5 s and bounded at 2 s — shared lock outages do not change readiness.
- **common, cache-plugin, auth-plugin** (M113b) — `isConnectionFault` and `isConnectionFaultCode` in
  common, `CacheStoreUnavailableError` in cache-plugin and `RateLimitStoreUnavailableError` in
  auth-plugin; `RedisRateLimitStore` gains `commandTimeoutMs`.
- **messaging-plugin** (M113a) — Kafka and Pub/Sub gain cached, bounded reachability probes and
  `publishTimeoutMs`; NATS gains validated `reconnect`; stopped backends report down and a hung
  probe reports unknown, leaving health up.

### Changed

- **every package** (#489) — Every manifest declares
  `engines.node ^22.23.4 || ^24.22.1 || >=26.12.1` (was `>=22`): carrying the 2026-10-21 Node
  security fixes; rebuild images with `--pull` and every SEA; until patched, outbound `fetch`
  reaches the Brotli decoder flaw (CVE-2026-111497); the lockfile is refreshed in the same change
  (#449) ([upgrade step](docs/upgrading.md#enginesnode-now-requires-a-patched-release)).
- **common, decorator-plugin, openapi-plugin** (#487) — Optional `RouteSchema.operationId` and
  `RouteSchema.description` carry `@ApiOperation` metadata into the document: a declared id is used
  verbatim, and blank or duplicate ids fail `start()` with `OperationIdError`
  ([upgrade step](docs/upgrading.md#declared-apioperation-ids-and-descriptions)).
- **common, decorator-plugin, openapi-plugin** (#487) — Regenerating an SDK client renames the
  method and every id-derived name (`<Op>Args`, `<Op>Error`, `is<Op>Error`, hoisted components);
  declared ids are reserved first, so an undeclared route can shift to `get-users-2`, and the SDK
  refuses colliding sanitized method names.
- **secrets-plugin** (#485) — The default `EnvProvider` falls back to the config snapshot, so
  `.env`-only secrets resolve — including `SESSION_SECRET`; a dotenv file at runtime now satisfies
  the missing-secret startup refusal. Set `SecretsPlugin({ options: { configFallback: false } })` to
  keep environment-only reads.
- **cli** (M116) — Built-in verbs match before any plugin-registered command, so `agents` is
  built-in and a plugin command named `agents` is no longer reachable; rename yours.
- **validation-plugin, decorator-plugin, common** (M114) — The first-party validation service
  requires `application/json` or any `application/*+json` (case- and parameter-insensitive;
  `{ forms: true }` also accepts form types); an unsupported type answers `415` before reading the
  body.
- **cli** (M114) — `setu generate module <name>` writes the whole functional feature into
  `src/modules/<name>/`, registering through `registerModules(app.router, app.services)`; existing
  projects keep working — their `src/controllers/<name>.routes.ts` files stay wired by the
  controllers barrel.
- **cli** (M114) — The `rest` sample is emitted as a generated module at `src/modules/greeting/`;
  `<name>.test.ts` drives the module in-process, and a new `test:e2e` task runs only `*.e2e.test.ts`
  over real HTTP.
- **cli** (M114) — A functional module's CLI-owned `index.ts` exports exactly
  `register<Pascal>Module(router, services?)`; import the service from `./<name>.service.ts`
  directly.
- **cli, runtime, kernel** (M113h, #477) — Generated-output corrections: request logging excludes
  the probe paths, NATS scaffolds carry the `app.` subject set, full-stack manifests pin TypeScript
  `~6.0.3`, and a Workers full-stack `check` builds before it type-checks.
- **database-plugin, cli** (M113o) — New migration ledger: `createMigrationLedger`,
  `IMigrationLedger`, `MigrationLedgerOptions`, `MIGRATION_LEDGER_ENTITY`, `MigrationLedgerError`
  and `DatabaseReadinessOptions`; generated runners record successful migrations and skip applied
  names.
- **database-plugin, cli** (M113o) — `readiness: { migrations: MIGRATION_NAMES }` drains replicas
  with pending migrations; replace `runMigrations('up')` with
  `runMigrations('up', { database, ledger: createMigrationLedger(database) })`, and
  `setu generate migration` now requires `@setu-ts/common`.
- **service-discovery-plugin** (M113o) — A serving warm cache reports `up` during backend outages
  instead of `degraded`, keeping replicas in rotation; `data.degraded`, `reachable` and
  `everResolved` remain visible — update status-based alerts to inspect them.
- **runtime, common + 3 more** (M113n, #473) — Breaking: `IRequest.ip` is the normalized socket
  peer, so unauthenticated rate-limit keys move from one `anonymous` bucket to `ip:<peer>`;
  `trustedProxies` checks that peer first, and a trusted proxy gets the public URL for full-stack
  loaders ([upgrade step](docs/upgrading.md#irequestip-is-the-socket-peer)).
- **http-security-plugin** (M113n, #473) — `csrf: {}` also accepts the published public origin and,
  for `Sec-Fetch-Site: same-origin` requests, the validated leftmost
  `X-Forwarded-Proto`/`X-Forwarded-Host` candidate; redundant same-origin allowlist entries can go
  ([upgrade step](docs/upgrading.md#csrf--behind-tls-termination)).
- **scheduler-plugin** (M113m) — Breaking: an invalid `delayMs`, `intervalMs` or `retry.delay`
  rejects at registration with a `RangeError` naming the job and the rule; fix the value first —
  zero remains accepted, with no upper limit
  ([upgrade step](docs/upgrading.md#invalid-scheduler-times-reject-with-rangeerror)).
- **auth-plugin** (M113m) — Breaking: first-party `JwtService.verify` rejects at `now >= exp`
  (fractional, no tolerance) and outside-issuer tokens at `exp + clockToleranceSec`; refresh before
  `exp` and update tests assuming the extra second
  ([upgrade step](docs/upgrading.md#refresh-tokens-before-exp)).
- **database-plugin, cloudflare-plugin** (M113g) — Breaking: every `update`/`updateWhere` of the
  eight data sources refuses a key change with `PrimaryKeyChangeError` (`400`) before any I/O; an
  equal value is still accepted, compared by string or time
  ([upgrade step](docs/upgrading.md#a-key-change-through-update-answers-primarykeychangeerror)).
- **database-plugin** (M113g) — Breaking: Drizzle refuses a payload naming a non-column field with
  `UnknownPayloadFieldError` (`400`) before any I/O, and a table whose key column is not a column at
  repository creation
  ([upgrade step](docs/upgrading.md#drizzle-refuses-unknown-payload-fields-with-unknownpayloadfielderror)).
- **database-plugin, cloudflare-plugin** (M113g) — Breaking: every `findPage` refuses a malformed,
  mismatched or wrong-shape cursor with `InvalidCursorError` (`400`) before any backend call; `501`
  `UnsupportedQueryFeatureError` remains for a backend that cannot page at all
  ([upgrade step](docs/upgrading.md#bad-cursors-answer-invalidcursorerror)).
- **database-plugin** (M113g) — Breaking: a Bigtable key change answers `400` with
  `PrimaryKeyChangeError` instead of `501` `UnsupportedQueryFeatureError` (`row-key`); branch on the
  error, not the status
  ([upgrade step](docs/upgrading.md#a-key-change-through-update-answers-primarykeychangeerror)).
- **common, runtime + 4 more** (M113f) — Scrub Drizzle bound values and multiline stack headers
  while retaining SQL and classification; log caught errors once (`warn` below 500, `error`
  otherwise); runtime adapters provide `reportError` as a last-resort sink; `excludePaths` accepts
  patterns.
- **messaging-plugin** (M113j, #469) — Breaking: an unhandled `release` refusal answers its own
  status — `400` bad id, `404` absent row, `409` wrong state — instead of a masked `500`;
  `OutboxRowStateError.outcome` gains `'invalid-id'`
  ([upgrade step](docs/upgrading.md#outboxrowstateerror-gains-invalid-id)).
- **auth-plugin** (M113e) — Breaking: scoped RBAC checks (`requireScopedRole`,
  `requireScopedPermission`, `@ScopedRoles`, `@ScopedPermissions`) are decided by grants alone;
  issue grants, or set `scopedRbac.principalAuthorityIsGlobal: true` to restore the old answer
  ([upgrade step](docs/upgrading.md#scoped-rbac-needs-grants-principalauthorityisglobal)).
- **session-plugin** (M113e) — Breaking: with `SessionPlugin({ csrf: {} })`, a bearer request skips
  form-CSRF verification only when a bearer strategy authenticated it and it restored no session —
  decided by the credential source (`CREDENTIAL_SOURCE_STATE_KEY`), not the header's presence
  ([upgrade step](docs/upgrading.md#exemptbearer-exempts-only-authenticated-bearer-requests)).
- **session-plugin** (M113e) — `csrf.exemptBearer: false` restores the previous refusal; the
  form-CSRF middleware moved to priority 325, so custom middleware that relied on it running must
  move above 325.
- **session-plugin** (M113e) — Breaking: an anonymous session holding only the CSRF token and tenant
  binding stays in the cookie and writes no store row; the first other write moves it to the store,
  rotating its id, and a rolling deploy may lose an anonymous form token once.
- **auth-plugin** (M113e) — Breaking: `PasswordHasher` hashes at 600,000 PBKDF2-SHA256 iterations
  (OWASP 2023), up from 100,000; existing hashes keep verifying, and a Cloudflare Worker may need
  `{ iterations: 100_000 }`
  ([upgrade step](docs/upgrading.md#passwordhasher-hashes-at-600000-iterations)).
- **queue-plugin, runtime** (M113c) — Breaking: RabbitMQ queue faults reconnect automatically —
  unacked jobs may redeliver, so make processors idempotent; Deno HTTP close waits for shutdown or a
  1000 ms grace, so move resource cleanup into shutdown or `close()` hooks.
- **queue-plugin** (M113c) — Breaking: Redis delivery claims renew a 30000 ms `visibilityTimeoutMs`
  (minimum 1000); crashes count as attempts and an over-budget job is dead-lettered without running
  — drain old replicas before upgrading, and make processors idempotent.
- **queue-plugin** (M113c) — Each RabbitMQ connection attempt is bounded at 10 s and retried; a
  ready-queue message whose body is not a stored job moves into the dead queue with one warning
  instead of stranding the batch.
- **queue-plugin** (M113c) — Breaking: `QueueProcessorDefinition<T = unknown>.processor` is now a
  method, admitting typed payloads and preserving `this`; code relying on its former `readonly`
  restriction must enforce immutability itself.
- **queue-plugin** (M113c) — `RedisQueueOptions.keyPrefix` and `QueuePluginOptions.keyPrefix`
  configure every Redis key (default `queue:`); use distinct prefixes for applications sharing
  Redis, and drain or migrate before changing a deployed one.
- **common, messaging-plugin** (M113c) — `ReconnectSupervisor`, `ReconnectSupervisorOptions`,
  `ReconnectMode` and `fullJitterDelay` move into common; the three messaging callers import them
  from there, with no behavioural change.
- **common, cloudflare-plugin, react-router-plugin, cli** (M113d) — A Worker importing a Setu-TS
  package now builds whether or not the package's optional peers are installed: every optional
  loader rejects with `OptionalDependencyUnavailableError` (or a wrapper keeping it as `cause`),
  `cacheApiMiddleware` stores with or without `waitUntil`, and `CloudflarePlugin` warns once without
  a host.
- **common, cloudflare-plugin, react-router-plugin, cli** (M113d) — Breaking for implementors:
  `ReactRouterPluginOptions` changes from an `interface` to a union (`serverBuildPath` |
  `serverBuild`); a caller passing `serverBuildPath` is unaffected, and a new Workers scaffold
  passes `waitUntil` and the compiled `serverBuild`
  ([upgrade step](docs/upgrading.md#reactrouterpluginoptions-is-a-union-type)).
- **messaging-plugin + 5 more** (M113b) — Breaking: seven indicators — inbox, outbox,
  realtime-backplane, worker-pool, static-files, auth and feature-flags — now remain `up` where they
  reported `degraded`, so `/ready` stays 200; migrate alerts to their `data` fields
  ([upgrade step](docs/upgrading.md#readiness-stays-up-where-indicators-used-to-degrade)).
- **common** (M113b) — The unreleased `CONNECTION_FAULT_CODES` export is removed; use
  `isConnectionFaultCode(code)` — only the same eight string codes match — so callers cannot mutate
  shared outage classification.
- **cache-plugin, auth-plugin** (M113b) — Breaking: cache and rate-limit connection faults carry
  `503` status hints instead of reaching `errorHandler` as masked 500s, and cache-backed sessions
  inherit the cache response; accept 503 and inspect `cause`.
- **auth-plugin** (M113b) — Breaking: built `RedisRateLimitStore` clients use a 15000 ms command
  bound; set `commandTimeoutMs` higher for slow Redis, or `0` for the previous unbounded wait.
- **messaging-plugin** (M113a) — Kafka and Pub/Sub publishes reject after 15000 ms by default
  (`publishTimeoutMs` higher, or `0` unbounded — a timeout may still deliver); lazy NATS connections
  reconnect forever; fresh Kafka groups start at the high watermark captured at subscribe time.
- **Tooling** (M111f) — Repository commands use pnpm, Node, Vitest, ESLint, Prettier and TypeDoc; a
  categorized prose gate prevents obsolete instructions, and JSR metadata tooling derives npm
  migration pointers.
- **Tooling** (M111e3) — The root `deno.json` and lock are gone: every repository command is
  `pnpm run <name>`, CI's main job runs on Node with a separate Deno lane, examples join the pnpm
  workspace, and the API reference is TypeDoc HTML.
- **Tooling** (M111e2) — Repository scripts use Node 24 and a shared subprocess helper; root tests
  join the Vitest `tooling` member; the JSDoc ratchet runs on TypeDoc 0.28.20.
- **Tooling** (M111e2) — The `@setu-ts/cli/main` export table now lists `runMain`, `nodeProcess`,
  `emitInterrupt`, `MainProcess` and `MainRuntime` (shipped in 0.9.0), and `IAwsS3Client` is listed
  as an `interface`.
- **config-plugin, react-router-plugin, localization-plugin** (M111e1) — Four errors thrown from a
  `catch` without the original error now carry it as `error.cause`: the env-file read failure, both
  server-build load failures and the invalid `exposeCatalogues.cacheControl` refusal.
- **cli** (M113i, #479) — `setu add` registers the zero-configuration plugins it installs
  (`worker-pool`, `secrets`, `storage`, `audit`, `mail`, `resilience`, `view`, `idempotency`);
  telemetry and localization print their wiring line, and on Workers only `WorkerPoolPlugin` differs
  (M45).
- **cli** (M113i, #479) — `--dry-run` of `generate`, `new`, `library` and `generate app` prints
  `WOULD REFUSE: <path> already exists` for every collision and exits 1, matching `setu adopt`.
- **cli** (M113i, #479) — The five class-based ingress schematics write
  `src/ingress/<kebab>-<kind>.ingress.ts` with `<Pascal><Kind>Ingress`, so two kinds of one name no
  longer collide; existing files keep scanning.
- **cli** (M113i, #479) — Generated text renders the CLI as the pinned package for the resolved
  runtime (`npx`/`bunx`/`deno run -A npm:@setu-ts/cli@<VERSION>`) instead of the bare `setu`.

### Fixed

- **cli** (M116) — Every CLI write snapshots through a fresh same-directory temp file and restores
  owner, group and permissions; POSIX workspace writes refuse untrusted directory chains with
  nothing written.
- **cli** — Manifest reads refuse non-regular files, files over 1 MiB and files that are not valid
  UTF-8, and a POSIX path containing `\` is no longer read as a workspace member path.
- **Documentation** (M113l) — Corrected the telemetry/storage peer, upgrade, runtime-test, locale,
  worker-sizing and contract documentation, and added inbound-webhook, backup/restore, tier-C
  scheduler, process-env and deployment guidance; no package source changed.
- **validation-plugin** (M114) — A body over `RuntimePlugin({ maxBodyBytes })` keeps its `413` on a
  route carrying `validateBody`, for JSON, `urlencoded` and `multipart` alike; previously the
  middleware's body read masked it as `400`.
- **cli** (M113h, #477) — After writing a decorator barrel, `setu generate` prints the exact
  `DecoratorPlugin` or starter `decorators` lines to add when `setu.config.ts` does not reference
  the barrel.
- **cli** (M113h, #477) — NATS scaffolds emit
  `streamSubjects: ['app.>', 'rr.req.app.>', 'rr.inbox.>']`, so every published topic starts with
  `app.`; the README names the `RealtimeBackplanePlugin` topic the `'messaging'` transport needs.
- **cli** (M113h, #477) — `setu adopt` records `healthProbes` and `metricsEndpoint` from the
  project's own plugins, so its Kubernetes probes and Prometheus annotations follow declared
  support.
- **cli** (M113h, #477) — `setu adopt` moves a single-segment `envFilePath` and its `.example` into
  the member, and the workspace `.gitignore` and `.dockerignore` gain the dotenv rules; a
  multi-segment path stays put with one line to move it.
- **cli** (M113h, #477) — A Workers full-stack scaffold type-checks (`node` types, `@types/node`),
  and its `check` script builds first: `npm run build && tsc --noEmit`.
- **cli** (M113h, #477) — `.react-router/` joins the build output in the generated ignore rules:
  standalone and workspace `.gitignore`, ESLint, Prettier and the Deno excludes.
- **cli** (M113h, #477) — `setu adopt` rewrites the `port: Number(runtime.env.PORT ?? '3000')` entry
  the CLI emits, and its config-import scan no longer backtracks on project-supplied text.
- **cli, runtime** (M113h, #477) — `setu add websocket` writes the `ws` peer at `^8.18.0` even when
  the plugin is present, and `HttpAdapterOptions.reportError` reports a failed Node handshake once
  per distinct message.
- **kernel, cli** (M113h, #477) — The kernel logs `Server listening` with its port after a
  successful listen, and new scaffolds enable request logging excluding `/live`, `/ready`, `/health`
  and `/metrics`.
- **scheduler-plugin** (M113m) — `delay`, `every`, `cron` and retry backoff wait in chunks of at
  most 2147483647 ms and check the wall clock on each wake, so a long wait never fires early;
  `resume()` rejects on a disconnected service.
- **auth-plugin** (M113m) — First-party tokens are refused at and after `exp`, closing the
  one-second window after expiry; `nbf` is checked against the same unfloored time, and
  outside-issuer tokens at `exp + clockToleranceSec`.
- **sdk** (M113k, #476) — A path parameter or operation named `client`, `opts`, `request` or
  `encodeURIComponent` is emitted with a `_` prefix, so generated source no longer shadows its own
  bindings; path parameters are positional, so no caller changes.
- **idempotency-plugin, http-security-plugin, database-plugin, sdk** (M113k) — The idempotency
  documentation is corrected and completed — the CORS example names `idempotency-key` and
  `idempotent-replayed`, the tier-C schema is documented, and the M105 purge-race guarantee is
  fixed.
- **cli** (#472) — `setu add events`, `cqrs` and `queue` register the seam `setu new` emits
  (`EventsPlugin({ handlers: EVENT_HANDLERS })`, `CqrsPlugin({ commandHandlers, queryHandlers })`),
  so generated handlers actually run; starter-composed projects get the arm value to pass.
- **cli** (#472) — `setu add health` on Deno says the start task needs `--allow-sys`, without which
  the built-in `self` check fails and `/health` reports down; the note is printed only on Deno.
- **cli** (#472) — The generated job's comment shows `QueuePlugin({ processors: [...] })` and
  `SchedulerPlugin({ jobs: [...] })` instead of calling `queue.process()` or `scheduler.cron()`
  inside another plugin's `register`.
- **database-plugin** — The README's Prisma example reads `process.env['DATABASE_URL']`, which
  exists on Node and Bun; it read `Deno.env.get(...)`.
- **database-plugin** (M113g) — The node-postgres timeout messages match only as a whole message of
  an error carrying no SQLSTATE, and the SQLite unique-violation message only as a prefix, so a
  client-sent value can no longer forge a `504`, `503` or `409`.
- **database-plugin** (M113g) — The second node-postgres connect-timeout message is now classified
  `unavailable` and answered `503` instead of a masked `500`; the query never reached the database,
  so a retry is safe.
- **messaging-plugin, database-plugin** (M113j, #469) — A paused relay's late
  `markSent`/`markFailure` settlement now runs to its own bound and its answer is observed when it
  arrives; a publish the budget refused is no longer counted as a failure, and the outbox store's
  unrecognized-status error no longer quotes the row id.
- **Documentation** (M113j, #469) — Every stale `npm:` specifier and claim now names the bare
  package the loaders have used since M111a, and `check:docs` refuses a stale one by name.
- **common** (M113c) — `attachConnectionErrorReporter`'s `reporter` is now optional: omitted, the
  listener drops events, so a Redis client built without a reporter no longer writes its errors to
  the console.
- **messaging-plugin** — A Kafka shutdown with publishes abandoned at `publishTimeoutMs` no longer
  waits on kafkajs's pending-request drain: the producer close is bounded at 10 s, and a second
  close runs once those sends settle.
- **Documentation** (M111f) — The auth, queue and GraphQL README Deno install commands select npm
  explicitly, and the website install commands resolve the npm packages.
- **cli** (M113i, #479) — The devtool runtime refusal takes a required `context` (`'scaffold'` or
  `'enable'`) and names the situation, so no call site keeps the old wording by omission.
- **cli** (M113i, #479) — The documentation states what rollback actually covers: a write rolls back
  on SIGINT and a caught error only — SIGTERM, SIGKILL and power loss end the command with no
  rollback.
- **cli** (M113i, #479) — `setu add` accepts the published packages its help promises — `view`,
  `localization` and `idempotency` — and refuses `diagnostics`, which `setu devtool enable`
  installs.
- **cli** (M113i, #479) — A CLI-owned file that is a link or a special file no longer hangs
  `setu generate`: it is read only when regular and under 1 MiB.
- **cli** (M113i, #479) — The schematic tables match the source: the `plugin`, `controller` and
  class-based ingress rows are corrected in the README and guides.
- **cli** (M113i, #479) — A functional `setu generate job` in a project with `queue-plugin` emits
  `create<Pascal>JobProcessor` and the `QUEUE_PROCESSORS` barrel, and renders
  `QueuePlugin({ processors: [...QUEUE_PROCESSORS] })`.

## [0.9.0] — 2026-10-12

### Breaking changes

- **BREAKING — cli** (M101e) — `Prompter.select` returns the discriminated `PromptSelection` type,
  not a string or `undefined`: wrap an answer as `{ kind: 'answer', value }` and return
  `{ kind: 'unavailable' }` or `{ kind: 'cancelled' }`
  ([upgrade step](docs/upgrading.md#update-programmatic-cli-prompter-implementations)).
- **BREAKING — di-plugin** (#426) — `DiPlugin()` defaults `autoRegister` to `true`, resolving an
  unheld token from the kernel's service registry; pass `DiPlugin({ autoRegister: false })` to keep
  resolution inside the container
  ([upgrade step](docs/upgrading.md#pass-autoregister-false-to-keep-a-container-closed)).
- **BREAKING — messaging-plugin** (#421) — Durable consumer groups retry five times with tiered
  delays and need idempotent handlers, and the RabbitMQ user needs configure permission on `Q.dead`
  and `Q.retry.<delay>ms`; set `consumerRetry: false` to keep the operator-DLX behaviour, and
  `ConsumerRetryOptions` names the shared retry shape
  ([upgrade step](docs/upgrading.md#make-rabbitmq-handlers-idempotent-and-configure-consumerretry)).
- **BREAKING — messaging-plugin** (#419) — Failed messages retry across restarts, so handlers must
  be idempotent; injected `IRedisStreamsClient` facades implement `xpending`, `xclaim`, `xinfo` and
  `xgroup('DELCONSUMER', ...)`, and Redis 6.2 is required
  ([upgrade step](docs/upgrading.md#update-iredisstreamsclient-facades-and-redis-consumer-handlers)).
- **BREAKING — mail-plugin** (M102) — `TemplateEngine.render(name, data)` returns
  `Promise<RenderedTemplate>` and every refusal is a rejection; a direct caller adds `await`
  ([upgrade step](docs/upgrading.md#await-templateenginerender-if-you-call-the-mail-template-engine-directly)).
- **BREAKING — mail-plugin** — `LogProvider` and `SendGridProvider` reject a send while not
  connected; a direct test calls `await provider.connect()` first
  ([upgrade step](docs/upgrading.md#connect-a-logprovider-or-sendgridprovider-before-sending-directly)).
- **BREAKING — mail-plugin** (M102) — `MailTemplate` is the union
  `MailStringTemplate | MailComponentTemplate`, so extend or implement `MailStringTemplate` instead
  ([upgrade step](docs/upgrading.md#extend-mailstringtemplate-not-mailtemplate)).
- **BREAKING — messaging-plugin** (M101b) — A Pub/Sub subscription with no `queue` is named per
  topic (`messaging-consumers.<topic>`); pass `SubscribeOptions.queue: 'messaging-consumers'` on the
  one topic that owns the old backlog until it is drained
  ([upgrade step](docs/upgrading.md#drain-the-old-shared-messaging-consumers-pubsub-subscription)).

### Added

- **cli** (M111d) — `setu` is an npm `bin`, `@setu-ts/create` exports `createArgs`, and project
  TypeScript loads through `tsx`; npm-target scaffolds carry `check`, `lint` and `format`, a chosen
  broker, queue or transport adds its client package, and the migration runner and `proto:gen` run
  on every target.
- **Tooling** (M111c) — All 51 manifests gain publish metadata, `src` and LICENSE in their tarballs,
  and audited `sideEffects`; publishing packs with pnpm, checks the packed manifest and registry
  version, and publishes with npm.
- **Tooling** (M111b) — Every member runs on Vitest with source export resolution, TC39 decorator
  lowering, shared-resource isolation and enforced per-file V8 coverage; Deno-only runtime proofs
  keep a named lane.
- **Tooling** (M111a) — Every member builds with TypeScript `6.0.3` (`tsc -b`) to `dist/` with a
  generated `package.json` (`engines.node >=22`, per-subpath `exports`) from
  `scripts/node-manifests.ts`; lazily imported drivers are optional `peerDependency`s and
  `@hono/node-server` is a dependency of `runtime`.
- **decorator-plugin** (M111a) — Importing the package installs `Symbol.metadata` on Node and Bun,
  so a `tsc`-compiled decorated class no longer crashes; without a carrier a decorator throws
  `DecoratorMetadataUnavailableError`.
- **common** (M101h) — `RedactionPolicy.fields` accepts a `FieldRedaction`
  (`{ classification, redactor? }`) as well as a classification string, and `createRedactionService`
  selects the field's own `redactor`, then `redactors[classification]`, `defaultRedactor`,
  `eraseRedactor`; code reading `policy.fields[path]` as a `DataClassification` narrows with
  `typeof value === 'string'`.
- **database-plugin** (M105) — Optional `updateWhere` and `deleteWhere` on `IRepository` and
  `IDataSource`, with shared `WritePrecondition` and `checkWritePrecondition` validation
  (`WritePreconditionCheck`), native adapter conditions, and bounded Cosmos and Bigtable guards;
  non-finite numbers and an own `__proto__` field are refused.
- **auth-plugin, decorator-plugin, database-plugin + 1 more** (M110b) —
  `AuthPluginOptions.scopedRbac` (requires `rbac`) defines the `scoped-rbac` policy:
  `requireScopedRole`, `requireScopedPermission`, `@ScopedRoles` and `@ScopedPermissions` guard a
  route in the request's scope, with `inheritsFrom`, `grantableIn` and `customRoles`, and
  `GrantResolutionError` hints `503`.
- **common** (M110b) — New types: `ScopeRef`, `ScopedGrant`, `GrantQuery`, `IGrantSource`,
  `IScopedRoleSource`, `ScopedRoleDefinition`, `ScopedRbacTarget`, `ScopeSource`,
  `SCOPED_RBAC_POLICY`, `scopedPermissionAbility`, `scopedRoleAbility`, `isScopeType`,
  `MAX_SCOPE_ID_LENGTH`, `scopeFromTenant`, `scopeFromParam`.
- **auth-plugin, database-plugin** (M110b) — New types: `ScopedRbacOptions`, `GrantSourceConfig`,
  `StaticGrant`, `ClaimsGrantMapper`, `ScopedRoleLimit`, `ScopedRbacTiming`, `ScopedGuardOptions`,
  `GrantResolutionReason`, `createDatabaseGrantSource`, `createDatabaseRoleSource`,
  `DatabaseGrantSourceOptions`, `DatabaseRoleSourceOptions`, `GrantFields`, `RoleFields`.
- **auth-plugin, decorator-plugin, common** (M110a) — Asynchronous, target-aware authorization:
  `CAPABILITIES.AUTHORIZATION_POLICIES` and `IAuthorizationPolicyService` (`can`, `authorize`,
  `describe`, `define`); `AuthPlugin({ policies })` adds `definePolicy`, the `requirePolicy` guard,
  `AuthorizationDeniedError`, `UnknownPolicyError` and `authorizationFailureInit`.
- **auth-plugin, decorator-plugin, common** (M110a) — New types: `PolicyDefinition`,
  `PolicyAbility`, `PolicyCheck`, `AnonymousPolicyCheck`, `PolicyRef`, `PolicyAbilityInfo`,
  `PolicyTarget`, `PolicyDenial`, `@Policy`, `@Ability`, `AbilityOptions`,
  `DecoratorPluginOptions.policies`, `@RequirePolicy`, `PolicyClassAbility`, `PolicyClassTarget`.
- **idempotency-plugin, database-plugin, common + 1 more** (M109b) —
  `IIdempotencyService.within(options, fn)` commits a claim, `fn`'s work and its result row in one
  transaction; a committed repeat returns the stored result, a duplicate claim rolls back and
  replays, and `purgeTransactional()` cleans up.
- **idempotency-plugin, database-plugin, common, sdk** (M109b) — New names:
  `IdempotencyWithinError`, `IdempotencyWithinErrorReason`, `IdempotencyVerifyTimeoutError`,
  `TransactionalIdempotencyOptions`, `TransactionalIdempotencyPurgeOptions`,
  `ITransactionalIdempotencyStore`, `TransactionalIdempotencyClaim`,
  `TransactionalIdempotencyRecord`, `IDEMPOTENCY_RECORD_KIND`, `IdempotentWithinOptions`,
  `IdempotentWithinResult`, `createDatabaseIdempotencyStore`, `DatabaseIdempotencyStoreOptions`,
  `TransactionalStoreUnavailableError`, `ClientOptions.idempotency`, `ClientIdempotencyOptions`,
  `ClientRequest.idempotencyKey`.
- **Documentation** (#429) — `docs/how-it-fits-together.md` answers the order `start()` and `stop()`
  run in, why a capability lookup misses, where a service lives, and which test override to use;
  every example compiles.
- **cloudflare-plugin** (M109a) — `DurableObjectIdempotencyStore` (Worker side, over a
  `durable_objects` binding and a required `namespace`), `IdempotencyObjectCore` (Durable Object
  side), `IIdempotencyObjectState`, `IdempotencyObjectCoreOptions` and
  `DurableObjectIdempotencyStoreOptions`.
- **decorator-plugin** (M109a) — `@Idempotent()` records a route's idempotency options and appends
  the provider's middleware last, after guards and validation; a safe method or a missing
  `CAPABILITIES.IDEMPOTENCY` provider fails `register()`.
- **common** (M109a) — `CAPABILITIES.IDEMPOTENCY`, the store port `IIdempotencyStore`
  (`IdempotencyClaimRequest`, `IdempotencyClaimResult`, `IdempotencySettleResult`),
  `IIdempotencyService`, `IdempotentRouteOptions`, `IdempotencyKeySource`,
  `IdempotencyFingerprintSource`, `IdempotentIngressOptions`, `IdempotentIngressCommonOptions`,
  `IngressIdempotencyKeySource`, `IngressIdempotencyFingerprintSource`; `IngressContext.consumer` is
  optional.
- **idempotency-plugin** (M109a) — `IdempotencyPlugin` registers an `IIdempotencyService` under
  `CAPABILITIES.IDEMPOTENCY`; `idempotent()`, `idempotentIngress()` and `derivedIdempotencyKey()`
  deduplicate a request, queue job or broker message, with an in-process, Redis or Durable Object
  store.
- **idempotency-plugin** (M109a) — New names: `IdempotencyRefusedError`, `IdempotencyRefusalReason`,
  `IdempotencyConfigurationError`, `IdempotencyPluginOptions`, `IdempotencyStoreConfig`,
  `IRedisIdempotencyClient`, `IDEMPOTENCY_KEY_HEADER`, `IDEMPOTENT_REPLAYED_HEADER`; the
  `idempotency` health indicator reports lifecycle truth then a bounded store probe.
- **cli, react-router-plugin** (#426) — `setu new --template full-stack` emits a `dev.ts` entry and
  a `dev` task that serves route edits without a restart; `viteDevExternals()` keeps `@setu-ts`
  packages external in Vite's Deno SSR runner.
- **react-router-plugin** (#426) — New types: `ViteDevExternalsOptions`, `ViteDevExternalsPlugin`,
  `ViteDevExternalId`, `ViteHookContext`, `ViteResolvedEnvironments`.
- **testing** (#426) — `overrideProvider('pricing-service', { useValue: fake })` registers a DI
  double before the real `@Injectable` class; a mistyped token or missing container fails `start()`,
  and a child scope keeps the double.
- **messaging-plugin** (M106, #427) — `IMessageBroker.publish` takes `PublishOptions`
  (`orderingKey`, `deduplicationId`, `headers`), carried as `x-setu-*` headers beside each broker's
  native primitive and observable through `MessageMetadata.headers` on all seven brokers and
  `WorkersBroker`.
- **messaging-plugin** (M106, #427) — `enableMessageOrdering` creates ordered Pub/Sub subscriptions;
  `publishIntegrationEvent` takes `PublishOptions` as its sixth argument and
  `defineIntegrationEvent` an `orderingKey` selector; `ORDERING_KEY_HEADER` and
  `DEDUPLICATION_ID_HEADER` name the transport headers.
- **common** (M106, #427) — New parse and validation names: `publishIdProblem`, `isValidPublishId`,
  `MAX_PUBLISH_ID_BYTES`, `publishHeaderNameProblem`, `publishHeaderValueProblem`,
  `MAX_PUBLISH_HEADERS`, `MAX_PUBLISH_HEADER_NAME_BYTES`, `MAX_PUBLISH_HEADER_VALUE_BYTES`,
  `RESERVED_HEADER_NAMES`, `RESERVED_HEADER_PREFIXES`, `parsePublishOptions`,
  `ParsedPublishOptions`.
- **messaging-plugin** (M107b) — Versioned per-row leases and native conditional claims on every
  backend fence the outbox relay; new `relay.claimLeaseMs` (30 000) and `maxClockSkewMs` (5 000),
  and the M107 schema requires 64-bit `claimVersion` and `leaseUntil`, so old DDL is refused.
- **messaging-plugin** (M107) — `MessagingPlugin({ outbox })` writes an integration event in the
  same transaction as the business change through `IOutbox.write(uow, definition, payload, input?)`,
  then relays committed rows at least once, in write order per ordering key, and never exactly once.
- **messaging-plugin** (M107) — The relay is a scheduled `outbox-relay` job with a keyset-paged lap,
  a per-key block behind a failed row, a sweep deadline, shutdown drain, `outbox-purge`
  (`retainSentMs`), trace parenting, an `outbox` health indicator and metrics.
- **messaging-plugin** (M107) — The options are `OutboxOptions`, `OutboxCommonOptions`,
  `OutboxStoreEntry`, `OutboxRelayOptions` and `OutboxHealthOptions`, `CAPABILITIES.OUTBOX`
  registers `IOutbox` (`write`, `dispatch`, `sweep`, `purge`, `release`), the option and result
  types are `OutboxWriteInput` and `OutboxSweepResult`, and the refusals are
  `OutboxEnvelopeTooLargeError`, `OutboxRelayUnscheduledError`, `OutboxUnknownTenantError`,
  `OutboxRowStateError`, `OutboxNotReadyError` and `OutboxStoreVerifyTimeoutError`.
- **common** (M107) — `IOutboxStore` (`append`, `scanPending`, `failedKeys`, `claim`, `markInvalid`,
  `markSent`, `markFailure`, `release`, `stats`, `purge`, `verify`), `IOutboxWriteScope`,
  `OutboxRecord`, `OutboxStatus`, `OutboxKey`, `OutboxTransition`, `OutboxStoreStats`,
  `OUTBOX_RECORD_KIND` and `CAPABILITIES.OUTBOX`.
- **database-plugin** (M107) — `createDatabaseOutboxStore` (`DatabaseOutboxStoreOptions`: `entity`,
  default `'Outbox'`, and `database`) implements `IOutboxStore` over `IDatabaseService`; every row
  carries `kind: 'setu-outbox'`, and `verify()` refuses an unsupported backend with
  `OutboxStoreUnavailableError`.
- **messaging-plugin** (M108) — `MessagingPlugin({ inbox })` and
  `onIntegrationEvent(definition, handler, { inbox: { consumer } })` apply an integration event's
  writes once per consumer: a marker keyed by `(consumer, topic, envelope id)` commits with the
  handler's writes, and a duplicate is acknowledged without running it.
- **messaging-plugin** (M108) — Optional `maxAttempts` parks a failing delivery, and `IInbox` lists
  parked entries and releases them (`retry` or `discard`); a scheduled `inbox-purge` (`retainMs`)
  and an `inbox` health indicator ship with it; the options are `InboxOptions`, `InboxPurgeOptions`,
  `InboxStoreEntry`, `IntegrationEventInboxOptions`, `IntegrationEventSubscribeOptions`,
  `ParkedInboxEntry` and `InboxReleaseResult`.
- **messaging-plugin** (M108) — Refusals: `InboxNotConfiguredError`, `InboxConsumerConflictError`,
  `InboxNotReadyError`, `InboxPurgeUnscheduledError`, `InboxStoreVerifyTimeoutError` and
  `InboxRowStateError`; a handler receives `IntegrationEventInboxHandler`.
- **common** (M108) — `IInboxStore` (`find`, `run`, `recordFailure`, `park`, `parked`, `release`,
  `stats`, `purge`, `verify`), `InboxRecord`, `InboxStatus`, `InboxIds`, `InboxFailureUpdate`,
  `InboxReleaseOutcome`, `InboxStoreStats`, `INBOX_RECORD_KIND` and `CAPABILITIES.INBOX`.
- **database-plugin** (M108) — `createDatabaseInboxStore` (`DatabaseInboxStoreOptions`: `entity`,
  default `'Inbox'`, and `database`) implements `IInboxStore`; every row carries
  `kind: 'setu-inbox'`, and `verify()` refuses Cosmos DB, Bigtable, a standalone MongoDB or a
  one-row-per-transaction adapter with `InboxStoreUnavailableError`.
- **common, telemetry-plugin** (M107) — `SpanOptions.root` starts a parentless span, ignoring
  `parentContext` and the active span; telemetry passes it to OpenTelemetry's own
  `SpanOptions.root`, and the outbox relay uses it for a row with no stored `traceparent`.
- **common** (#420) — `DuplicateKeyError` marks a write that would duplicate a primary key or unique
  index as `409 Conflict`, carries the targeted `entity` and the driver error as `cause`, and is not
  retryable.
- **cli** (M101g) — Generated factories return `IKernelApplication` (or its promise), so
  `createTestApp({ app: await createApp() })` type-checks; `setu add testing` pins
  `@setu-ts/testing`, and new scaffolds include a smoke test.
- **cli** (M101g) — Workspace full-stack SSR builds externalize library package identities with
  their exported subpaths, safe zero-configuration plugins wire both generator styles, starter
  compositions name their option arm, and dependency additions preserve manifest order.
- **cli** (M101g) — Opted-in scaffolds and `setu devtool enable` generate names-only diagnostics
  approval maps, gated off in production; a pinned Chromium gate exercises the example and a fresh
  scaffold, and full-stack configurations select `referrerPolicy: 'same-origin'`.
- **cli** (M101f) — Enabling verifies both composition spreads and refuses mismatched framework
  pins; `devtoolBasePort` sizes a workspace connector range, standalone defaults probe 4919–5019,
  edited entries are refused, and production images exclude `main.dev.ts`; aliases refuse Unicode
  format, `Cf`, `U+2028` and `U+2029` characters through `hasForbiddenAliasCharacter`.
- **cli** (M101e) — Writing commands cooperate with SIGINT and roll back partial batches,
  interactive cancellation exits `130`, generation refuses non-project directories and workspace
  roots, and `setu add` refuses runtime-incompatible plugins.
- **database-plugin, common** (M101c) — `createDatabaseTenantDataStore()` returns a
  `RegistryFactory` (`DatabaseTenantDataStore`) over a real backend, supporting
  `'column-per-tenant'` only (`TenantStoreStrategyUnsupportedError` otherwise); `ITenantDataStore`
  and `ITenantIsolationStrategy` move to `common`, `MultiTenancyPluginOptions.dataStore` widens to
  accept the factory, and a repository call before `onInit` throws `TenantDataStoreNotReadyError`.
- **common, session-plugin, multi-tenancy-plugin** (M101c) — Both middlewares compare the session's
  tenant through `tenantBindingMismatch(session, tenantId)` and the shared `SESSION_STATE_KEY`,
  `SESSION_TENANT_BINDING_KEY` and `SESSION_TENANT_BINDING_STATE_KEY`;
  `SessionPlugin({ tenantBinding: false })` disables both compare sites.
- **http-security-plugin** (M101c) — `CsrfOptions.exclude` lists exact paths or `RegExp`s that skip
  the CSRF check before the method test, matching the session plugin's `CsrfFormOptions.exclude`;
  the documented SAML recipe exempts the ACS path on both plugins.
- **Tooling** — From `0.9.0` a patch is the normal release and breaking changes batch into a minor;
  `release:verify` check 10 (`scripts/release-shape.ts`) refuses a breaking patch, and `check:plan`
  requires a `**Breaking for implementors:**` statement.
- **Tooling** — `release:bump <version>` moves every version site, sweeps the result, and
  `--dry-run` prints the plan; `release:verify` check 9 (`scripts/changelog-prs.ts`) requires every
  merged pull request in the shipping section.
- **sdk, full-stack-starter, telemetry-plugin** (M101d) — The SDK adds
  `createTraceContextInterceptor` and `ClientRetryPolicy`; the full-stack starter adds
  `fullStackConfigOf` and `FullStackConfigUnavailableError`; `contextToTraceparent` accepts the
  shared `TraceparentSource`.
- **common** (M101a) — `withDeadline` bounds one backend call and rejects with the caller's own
  error, racing an `AbortSignal`-ignoring call; `deadlineRangeError` lets an option holder refuse a
  bad bound at construction, with the types `DeadlineOptions`.
- **cache-plugin, queue-plugin, scheduler-plugin + 1 more** (M101a) — The Redis cache and queue
  stores take `commandTimeoutMs` (default `15000`), the scheduler's `DistributedLockOptions` take
  `acquireTimeoutMs` (default `5000`) and `commandTimeoutMs`, and the `vault` provider takes
  `requestTimeoutMs` (default `5000`); an out-of-range value throws `RangeError` at startup, and `0`
  disables or waits.
- **secrets-plugin** (M101a) — `SecretProviderUnavailableError`, with a `503` status hint, answers
  an unreachable Vault with a retryable `503` instead of a masked `500`; the transport error stays
  as `cause` and never reaches the body.
- **mail-plugin** (M102) — `MailPluginOptions.templates` gains a component arm (`{ view, text? }`),
  rendered through `CAPABILITIES.VIEW`; `MailTemplate` is
  `MailStringTemplate | MailComponentTemplate`, and a component template with no view provider fails
  at `register()`.
- **localization-plugin** (M103) — `LocalizationPlugin` registers an `ILocalizer` under
  `CAPABILITIES.LOCALIZATION`, validates every catalogue at `register()`, and resolves each
  request's locale at middleware priority 45; `localizerFor(ctx)` and `localeMiddleware` bind it to
  a request or route group.
- **localization-plugin** (M103) — Also `exposeCatalogues` (`GET <basePath>/:locale`),
  `MissingMessageError`, `MissingPluralCountError`, `UnsupportedLocaleError`,
  `LocalizationPluginOptions`, `LocaleMiddlewareOptions`, `IMessageSource`, and the import-free
  subpath `@setu-ts/localization-plugin/format` (`format`, `negotiateLocale`, `parseAcceptLanguage`,
  `FormatValues`, `FormatOptions`, `AcceptLanguage`).
- **common** (M103) — `CAPABILITIES.LOCALIZATION`, `ILocalizer`, `LocalizationMessage`,
  `PluralForms` and `MessageCatalogue`, so a plugin can format text without importing the
  localization plugin.
- **common** (M103) — `IRequest.locale` holds the request's resolved BCP 47 tag under the
  one-implicit-write guard, with `replaceLocale(request, tag)` as the escape; optional and
  source-compatible.
- **testing** (M103) — `createTestContext` carries a seeded `request.locale`, sealed the way the
  kernel seals a request, with the same one-write guard.
- **messaging-plugin** (M101b) — `PubSubSubscriptionBoundElsewhereError`,
  `NatsConsumerNameCollisionError` and `KafkaTopicUnavailableError`, each thrown by `subscribe()`
  for a naming or startup rule the real broker imposes.
- **messaging-plugin** (M101b) — `KafkaOptions.retry` is forwarded to `new Kafka({ retry })` unless
  a client is injected, read by `subscribe()` as its unknown-topic retry budget, and every field is
  validated at construction.

### Changed

- **cli** (M111d) — Breaking: `setu new` and `setu generate app` now default to a Node project, and
  generated manifests install `@setu-ts/*` from npm; pass `--runtime deno` for the previous default
  ([upgrade step](docs/upgrading.md#install-the-framework-from-npm-and-keep---runtime-deno)).
- **cli** (M111d) — Breaking for embedders: `MainProcess.prompt` returns `Promise<string | null>`
  and takes the interrupt signal as a second argument; `denoProcess` is replaced by `nodeProcess`
  ([upgrade step](docs/upgrading.md#mainprocessprompt-is-async-and-denoprocess-is-now-nodeprocess)).
- **Documentation** — The README, `PUBLIC_API.md`, the getting-started, runtime-deployment,
  decorators and custom-plugins guides and eighteen package READMEs now install with
  `npm install @setu-ts/<pkg>` (`bun add`, or `deno add npm:@setu-ts/<pkg>`) and import `hono`, not
  `@hono/hono`.
- **grpc-plugin, auth-plugin, react-router-plugin + 1 more** (M111a) — Lazy-import failures name the
  bare package (`ioredis`, `@connectrpc/connect`, `@node-saml/node-saml`) rather than an `npm:…`
  specifier, including `GrpcRuntimeLoadError.specifier` and the telemetry loaders' `specifier`;
  match the bare name.
- **worker-pool-plugin** (M45c, #433) — `WorkerPoolPluginOptions.maxWorkers` bounds the sum of
  module pools, defaulting to the largest of available parallelism, `defaultPoolSize` and the
  explicit pool sum; pass `maxWorkers: Infinity` to restore the old unbounded sum, and `/health`
  reports the budget.
- **cli, react-router-plugin** (#426) — A generated full-stack `setu.config.ts` takes an `ssr`
  parameter that replaces `assetsDir`, and its `vite.config.ts` exports `frameworkPackages` and
  `workspaceLibraries`; existing projects are unaffected.
- **cli** (M101g) — `setu generate guard` emits `requirePermission('<name>')`, so without an `rbac`
  option a guarded route answers `501`; `setu generate job` refuses in a class-based project without
  `queue-plugin`, and `setu add` leaves `setu.config.ts` untouched when it cannot read its meaning.
- **messaging-plugin, queue-plugin** (#418) — RabbitMQ `publish()` and `queue.add()` resolve only
  once the broker accepts the message, and can reject when it refuses, the channel closes, or
  `publishTimeoutMs` expires; messages now publish persistent.
- **database-plugin** (M101c) — The memory adapter refuses a `create` whose caller-supplied primary
  key is already stored, in and out of a transaction, where it used to store a second unreachable
  row; use distinct keys or let the adapter generate one.
- **database-plugin** (M101c) — An `update` whose payload changes a primary-key value now rejects,
  in and out of a transaction; restating the same value is allowed, and to change an identifier
  delete and recreate the row.
- **database-plugin** (M101c) — The tenant data-store bridge's `find` accepts equality filters only:
  a key starting with `$` or a non-scalar value rejects with a `TypeError`, and an `update` that
  would write another tenant's row rejects.
- **session-plugin** (M101c) — The plugin seals the tenant only into a session with no binding yet,
  so a refused request can no longer re-bind a session to the tenant it was refused under;
  `regenerate()` still adopts the current tenant.
- **auth-plugin** (M101c) — The SAML ACS binding is compared in the request-cache adapter's
  `getAsync`, before the response is consumed; a refused peek makes `removeAsync` return without
  consuming and answers `state-invalid`.
- **cloudflare-plugin** (M103) — `cacheApiMiddleware` keys a localized request on its locale through
  a `setu-cache-locale` parameter, and serves uncached a URL that is not in parsed form, carries a
  fragment, has a malformed locale, or already contains `setu-cache-locale=`.
- **cache-plugin** (M103) — The cache key gains a length-prefixed locale segment from
  `ctx.request.locale` between the tenant and `vary` segments; a global `cacheMiddleware` must run
  after the locale middleware (priority 45 by default).
- **sdk** — Generated clients keep an error arm for every declared `3xx`, auto-follow statuses
  included, and an operation that may follow a redirect returns `unknown`; retry policies cap an
  honoured `Retry-After` at `retry.maxRetryAfterMs` and refuse invalid retry counts and delays.
- **cache-plugin, queue-plugin, scheduler-plugin** (M101a) — A Redis command now rejects inside its
  bound: a cache call counts `failed`, `queue.add()` rejects, and a lock acquire that does not
  settle skips the fire and re-arms for the next slot.
- **queue-plugin** (M101a) — `enqueue`, `reserve`, `ack`, `requeue` and dead-lettering each run as
  one Lua script when the client exposes `eval`, so a locally timed-out command cannot leave a
  reserved job lost; an injected client without `eval` keeps separate commands.
- **secrets-plugin** — A Vault request that fails on the network or exceeds `requestTimeoutMs`
  rejects with `SecretProviderUnavailableError` (`503`); `connect()` refuses a non-absolute
  `http:`/`https:` address, and an HTTP error status keeps its handling.
- **secrets-plugin** (M101a) — Each `/`-separated Vault secret-name segment is percent-encoded, and
  an empty, `.` or `..` segment or a name over 4096 encoded characters is refused before any
  request; a read body over 1 MiB is refused.
- **secrets-plugin** (M101a) — A name that relied on a literal `%`, `?` or `#` reaching Vault
  unencoded now reads a different path; secret names quoted in errors escape control characters and
  are truncated to 256 characters.
- **database-plugin** (M101a) — With `poolStats`, the `database` indicator reports `up` with
  `reachable: 'unknown'` for a saturated Drizzle pool while queries keep completing, `degraded`
  after 10 seconds without one, and a pool connection timeout now reports `degraded` rather than
  `down`.
- **messaging-plugin** (M101a) — With a recorded Service Bus network failure, `reachability()`
  returns `false` at once and runs the management probe in the background, where a `true` answer
  clears the outcome for the next read.
- **queue-plugin** (M101a) — Queue depth observations drop a row the latest cycle did not read
  instead of keeping the previous count; `failure` and `depthCoverage: 'partial'` say why, and an
  unreadable depth is never a retained zero.
- **messaging-plugin** (M101b) — `subscribe()` retries an unknown Kafka topic within `retry` (about
  9 s) and then rejects with `KafkaTopicUnavailableError`; a consumer that failed to join is
  disconnected, and a rejected `run()` is reported through `KafkaOptions.logger`.
- **messaging-plugin** (M101b) — A NATS consumer records its raw queue as `setu.queue` metadata,
  which needs NATS 2.10 or later; on an older server every `subscribe()` rejects.

### Fixed

- **Tooling** — `release:bump` now completes: it regenerates member manifests instead of dying with
  `NotCapable`, and leaves `plans/archive/` and colocated test fixtures as written.
- **cli** (M111d) — `setu adopt` moves a project's `deno.jsonc` with the member and rewrites its
  pre-0.9 pins in place, comments kept, instead of leaving it beside the workspace manifest.
- **cli** (M111d) — `setu generate custom <name>` refuses a path-like schematic name; a name is now
  letters, digits, `-` and `_`, and anything else exits 2 naming the rule.
- **sse-plugin, cache-plugin** — Consolidated SSE writes and cache coalescing settlement cleanup
  preserve closed-connection and owner-isolation behaviour across runtimes.
- **cli** — Node filesystem removal removes an empty directory without recursive deletion, so CLI
  rollback can restore the original workspace while preserving non-empty directories.
- **messaging-plugin** — Messaging transport headers preserve own `__proto__` fields and
  framework-header precedence without invoking the object prototype setter.
- **runtime** (M111b) — On Node, a streamed response with no `content-type` no longer arrives
  labelled `text/plain`; set the type explicitly on untrusted bytes, or send
  `X-Content-Type-Options: nosniff`.
- **database-plugin** (M105) — Since M78, every keyed MongoDB operation rejects a key value that is
  not a string or number before any driver call, so an object such as `findById({ $ne: 'x' })` can
  no longer address other documents.
- **database-plugin** (M105) — Cosmos DB (since M81) and DynamoDB (since M80) refuse a payload with
  an own `__proto__` field on write; their read paths no longer let a stored one inject a prototype
  or crash the read.
- **database-plugin** (M105) — Bigtable and DynamoDB field maps are null-prototype records, so a
  field named after an inherited member such as `constructor` is an ordinary unmapped field.
- **worker-pool-plugin** (M45c, #433) — Expired pending tasks reclaim excess starting slots, stale
  startup callbacks cannot reject unrelated work, termination throws are contained, and shutdown
  waits at most one second per termination.
- **worker-pool-plugin** (M45c, #433) — A synchronous `host.spawn` throw rejects the oldest queued
  task as a crash, clears its timeout and holds no budget, and remaining tasks keep scheduling after
  a failed spawn.
- **worker-pool-plugin** (M45c, #433) — A worker that misses `startupTimeoutMs` (default 10 000) is
  terminated, its slot returns to the budget, and the oldest waiting task rejects with
  `WorkerTaskError` (`remoteName: 'WorkerStartupTimeout'`); `taskTimeoutMs` and per-call `timeoutMs`
  must be `0` or a positive integer no greater than 2 147 483 647.
- **worker-pool-plugin** (M45c, #433) — An idle worker crash that settles no task is now logged as a
  warning naming the task module, instead of being visible nowhere.
- **metrics-plugin** (M45c, #433) — Prometheus label values and HELP text encode control characters
  the 0.0.4 format cannot escape as U+FFFD plus hex digits, so a value can no longer split an
  exposition line.
- **runtime** (M45c, #433) — A Deno task module that throws at import no longer kills the host
  process; the web-worker host cancels the worker `error` event after reporting it to the pool.
- **Documentation** (M107) — `ITelemetryService.withSpan` names `parentContext`, not `parentSpan`;
  `MongoAdapter.beginTransaction` now says a standalone server fails at the first operation as the
  driver's own `MongoServerError`.
- **kernel** (#428) — A capability miss now names the actual cause: before `start()` it says to
  resolve in a handler or after `await app.start()`; during `register()` it names the later plugin
  and says to add a dependency.
- **full-stack-starter** (#426) — The starter leaves the scheduler out on Workers unless a
  `scheduler` arm is passed, so `createFullStackApp()` and Workers full-stack scaffolds start;
  schedule there with `cloudflare-plugin`'s `WorkersCron`.
- **cli** (#426) — A new full-stack smoke test also requests `/` through `app.fetch` and asserts
  200, so a DI misconfiguration that leaves `/health` at 200 while every page answers 500 fails the
  generated test.
- **kernel** (#426) — `export default { fetch: app.fetch }` no longer answers every Workers request
  with 500: the application binds `fetch` at construction, so it works passed around as a bare
  function.
- **cli** (#426) — A fresh full-stack project's `start` now runs the build first, so
  `setu new --template full-stack --runtime node` (or `bun`) no longer fails for a missing server
  build.
- **cli** — A generated README lists each route a fresh project answers (`/docs`, `/openapi.json`,
  `/health`, `/metrics`) with its address, and the scaffold e2e requests every listed path.
- **Documentation** — The runtime deployment guide now uses `npm install`/`bun add` against the npm
  packages and `setu new`, and corrects the Workers start, `ctx.runtime`, execution-limit and retry
  claims.
- **Documentation** — The getting-started guide's CLI install command now includes `-g` and
  `-n setu`, matching the other documented sites, and a test fails if any install command drifts
  from them.
- **decorator-plugin** (#426) — `@Params(Header('X-Name'))` passes `undefined` for an absent header,
  not `null`; the whole-query source is generic like `Body`, so `Query<z.infer<typeof schema>>()`
  declares the shape `@ValidateQuery` wrote.
- **messaging-plugin, queue-plugin** (M106, #427) — `RabbitMqBroker` refuses a topic, queue, message
  id or header name over 255 bytes before touching the channel, and queue-plugin refuses a derived
  name that would exceed it; `QueueService` skips one name's failure instead of starving later
  processors.
- **cli** (#424) — A new Workers project installs and type-checks: the scaffold pins
  `wrangler: '~4.148.0'` and `@cloudflare/workers-types: '^5.20261006.1'` and adds
  `allowImportingTsExtensions`, `noEmit`, `lib` and `types` to `tsconfig.json`.
- **cli** (#423) — A scaffolded Worker keeps one application per `env` object, so a bindings-only
  deploy is picked up instead of serving the previous bindings; up to two applications are kept and
  an unused one is retired.
- **messaging-plugin** (#425) — `NatsBroker.publish()` resolves once JetStream has stored the
  message and rejects with an error naming the subject when no stream captures it; a failed RPC
  reply surfaces as a responder failure.
- **database-plugin, cloudflare-plugin** (#420) — A duplicate primary or unique key now answers
  `409 Conflict` through `DuplicateKeyError`; `DatabaseService` classifies SQLSTATE `23505`, Prisma
  `P2002`, MySQL `ER_DUP_ENTRY`, MongoDB `11000`, Cosmos `409` and SQLite's unique constraint, and
  the memory, DynamoDB and Bigtable adapters raise it.
- **messaging-plugin** (#421) — Durable groups confirm persistent retry and dead-letter copies
  before acknowledging the original, keep message properties, drop broker-interpreted `userId`, `CC`
  and `BCC`, and replay declarations and prefetch on reconnect.
- **messaging-plugin** (#419) — Failed Redis Streams entries are reclaimed with tiered idle backoff
  through one delivery path; terminal failures enter a bounded per-group dead-letter stream before
  acknowledgement, and clean consumers with no pending entries are deleted.
- **cli** (M101g) — Generated WebSocket and SSE routes now match the project's own formatter for
  every name, so a fresh project's `deno fmt --check` passes.
- **cli** (#416) — `setu generate` reports an adoption only for a barrel it writes and that
  registers something, and only after the write succeeds; a dry run previews it as "Would adopt".
- **cli** (M101f) — Project-controlled text in CLI output is escaped to `\uXXXX`, so a member name,
  path, task value or parser message cannot forge a CLI line; intended line breaks are kept.
- **cli** (M101f) — The CLI refuses to write through, or adopt, a path reached through a symbolic
  link inside a project, and refuses a dangling link, with nothing written; a linked parent
  directory is unaffected.
- **cli** (M101f) — The generated image-pruning step runs `deno run` against a pinned
  `jsr:@std/jsonc@1.0.3` with read and write limited to the member's and root's
  `deno.json`/`deno.jsonc`; regenerate the Dockerfile.
- **messaging-plugin, queue-plugin** (#418) — Every RabbitMQ publish is persistent
  (`persistentMessages`, default `true`) and uses a publisher-confirm channel, so messages and jobs
  survive a broker restart and `publish()`/`add()` reject if the channel closes first; `false`
  restores the old wire behaviour.
- **messaging-plugin, queue-plugin** (#418) — `publishTimeoutMs` (default `15000`, `0` unbounded)
  bounds every round trip of one publish, so a paused broker no longer hangs `publish()` or `add()`
  forever; an out-of-range value is refused with `RangeError`.
- **auth-plugin** (M101c) — The SAML ACS clears the browser-binding cookie only when a pending
  request is consumed, so a cross-site empty or junk post can no longer burn a victim's in-flight
  login.
- **cloudflare-plugin** (#407) — `cacheApiMiddleware` appends `setu-cache-tenant=<encoded id>` to
  its default key when `ctx.request.tenant` is set, so one tenant's cached page is not served to
  another; a global registration runs after the tenant middleware (40).
- **Documentation** (#406) — The documented Node.js floor is 22, not 18, because five packages use
  `Promise.withResolvers` and `globalThis.crypto` needs 19; the `cacheApiMiddleware` JSDoc also
  names the non-`GET` pass-through omitted since M52b, and CI verifies on Node 24.
- **messaging-plugin** — A Kafka `subscribe()` racing `disconnect()` rejects and releases the
  consumer instead of leaving one running after shutdown; releasing waits up to 10 seconds for a
  join to settle.
- **messaging-plugin** — After a crash, the broker now restarts a Kafka consumer itself instead of
  leaving kafkajs to rejoin after `app.stop()`, so a stop cancels a pending restart and waits for
  one in progress.
- **messaging-plugin** — `KafkaBroker.disconnect()` and a subscription's `unsubscribe()` now call
  the consumer's `disconnect()`, so a Kafka application exits after `app.stop()` instead of hanging
  on an open cluster connection.
- **messaging-plugin** (M101b) — A `MessagingPlugin` whose declared subscription rejects now closes
  its connected broker, and a Kafka subscribe retry waiting out its backoff is cancelled by
  `disconnect()`.
- **messaging-plugin** (M101b) — NATS request-reply works against a real server: a queue name is
  encoded for the JetStream consumer name, a colliding or cross-topic queue rejects with
  `NatsConsumerNameCollisionError`, and an unchanged queue keeps its name.
- **Tooling** — 62 `@since` tags now name the first release that shipped their symbol, and the gate
  checks a `0.1.0` tag against the line's last prerelease.
- **Documentation** (#426) — The Cloudflare example forgets a failed start and retries on the next
  request, the rule the generated Workers entry has followed since M70l, so one cold-start failure
  no longer leaves an isolate answering errors for its whole life; concurrent requests still share
  one start.
- **Documentation** (#426) — The starter READMEs now show resolving an injected service from
  `CAPABILITIES.DI_CONTAINER` in `populateLoadContext`, what the `di` arm turns on, and pointing a
  container service at `overrideProvider` rather than `overrideCapability`.
- **Documentation** (#426) — The root README's examples now say to install `LoggerPlugin`, load
  configuration with `loadConfig` before reading it, and no longer claim event sourcing; the feature
  table lists Cosmos DB and Bigtable.
- **Documentation** (#426) — `docs/cli.md` now matches the CLI: sixteen schematics including
  `ws-route` and `sse`, neither `generate controller` nor `generate module` needing
  `decorator-plugin` (since M70h), the M83 `@Module` and `MODULES` tree, the current refusal text,
  the question count, the `bun` start command and the `<MEMBER>_HOST` override.
- **Documentation** (#426) — The NestJS migration guide maps guards to
  `requireAuth()`/`requireRole()`, exception filters to `errorHandler({ respond })`, gateways to
  `@Gateway` and tests to `createTestApp({ app, overrides })`.
- **Documentation** (#426) — `docs/examples.md` now takes its code blocks from the apps: it removes
  routes and features they do not serve, names the right tasks and ports, and links each deep dive
  to its source.
- **Documentation** (#426) — The Fastify migration guide's testing example passes `RuntimePlugin()`
  and points at `app.inject()`; it corrects the shutdown-hook order, the service scope, and uses
  `validateBody(...)`, `errorHandler()` and `ctx.query`.
- **Documentation** (#426) — The React Router development guide now passes `viteDevExternals` for a
  scaffolded full-stack project on Deno, points it at `deno task dev`, pins Vite 8, and says `isbot`
  is needed only with React Router's default server entry.
- **Documentation** (#426) — The telemetry fan-out guide's validation command sets placeholder
  credentials, says validation contacts no vendor, validates on 0.156.0 and 0.115.1, and links the
  `telemetry` Compose profile.
- **Documentation** (#426) — The MVC guide's redirect example validates the submitted title,
  re-renders with `422` when it is too short, and redirects with `303` otherwise, so its error
  branch is reachable.
- **Documentation** (#426) — The custom-plugin guide's two test examples now run: the plugin is
  registered before `createTestApp()` starts, the unit test asserts a registered service, and the
  guide imports `CAPABILITIES` and closes its sample README fence.
- **Documentation** (#426) — The programmatic API reference resolves services inside the handler,
  keeps a cancelled stream closed, adds a middleware in its `middleware.add` section, and corrects
  `register()`, `start()`, `html()` and `raw`.
- **Documentation** (#426) — `docs/plugins.md` now lists only exports the packages have:
  `createApplication`, `CAPABILITIES.DI_CONTAINER`, every database arm and driver,
  `context-async-hooks`, no Cloudflare KV audit store, and sixteen schematics.
- **Documentation** (#426) — The decorators guide's validation examples use Zod schemas, says
  `@Roles` and `@Permissions` have been enforced since M89a, passes
  `DiPlugin({ autoRegister: true })`, and corrects the `@Version` path.
- **Documentation** (#426) — The plugin architecture guide's replacement example no longer registers
  a second logger beside `LoggerPlugin`, its testing example registers before `createTestApp`, and
  the priority table lists every first-party middleware.

## [0.8.0] — 2026-10-03

### Added

- **diagnostics-plugin** (M98o) — `DiagnosticsPluginOptions.maxSessionLifetimeMs` renews an
  authenticated session for up to 12 hours; protocol v1 gains signed `GET /v1/renew`, and the client
  gains required `session()` and `renew()` returning `DiagnosticsSessionLifetime`, widening
  `IDiagnosticsClient`.
- **auth-plugin** (M100f) — A `saml` arm of `AuthPluginOptions.signIn.providers` (`SamlProvider`)
  makes the application a SAML 2.0 SP with signed assertions and the same `methods: ['fed']`
  session; new exports `SamlModule`, `SamlRuntimeLoadError`, `SamlProfile`, `SamlPendingRequest`,
  `ISamlRequestStore`, `MemorySamlRequestStore`, `MemorySamlRequestStoreOptions` and
  `DEFAULT_MAX_PENDING_SAML_REQUESTS` carry the rest.
- **auth-plugin** (M100e) — `AuthPluginOptions.signIn.passkeys` (`PasskeyOptions`) registers
  `POST <basePath>/passkeys/{register,login}/{options,verify}` and lets a user-verified assertion
  serve as the `signIn.mfa` second factor; `IPasskeyStore`, `MemoryPasskeyStore`, `StoredPasskey`,
  `PasskeySaveResult`, `PasskeySaveOptions` and `PasskeyRegistrationContext` ship with it.
- **auth-plugin** (M100d) — `AuthPluginOptions.signIn.mfa` adds a TOTP second factor: `TotpService`
  verifies RFC 6238 codes against an `ITotpStore` (`MemoryTotpStore` ships), `signIn` returns
  `second-factor-required`, and `requireMfa()` refuses a principal whose `claims.amr` lacks `otp` or
  `pop`.
- **auth-plugin** (M100d) — New exports `MfaOptions`, `TotpVerifyResult`, `RecoveryVerifyResult`,
  `TotpCompleteSignInResult`, `TotpServiceOptions`, `TotpEnrolment`, `ReserveAttemptResult`,
  `TotpProofResult`, `ConfirmEnrolmentResult`, `RecoveryCodesResult` and `DisableResult`; recovery
  codes are ten per set, and five failed attempts in 15 minutes lock verification.
- **auth-plugin, common** (M100c) — `AuthPluginOptions.signIn` makes the application an OAuth
  2.0/OIDC relying party over `OidcProvider` or `OAuth2Provider`, with PKCE S256, per-provider login
  and callback routes, one `POST /auth/logout`, and
  `CAPABILITIES.AUTH_SESSION`/`IAuthSessionService` owning the session.
- **auth-plugin** (M100c) — New exports `SignInConfig`, `SignInProvider`, `SignInProviderBase`,
  `TokenEndpointAuth`, `ProviderTokens`, `RefreshPrincipal`, `SignInOptions`, `SignInOutcome` and
  `AuthMethod`; the `auth-session` strategy reads `claims.amr`, and `IAuthHttp` gains `post` and
  `headers`.
- **auth-plugin** (M100b) — `AuthPluginOptions.issuers` verifies outside access tokens against a
  published key set through a `TrustedIssuer` naming an `issuer`, `audience`, `IssuerKeySource`,
  `IssuerAlgorithm` and `toPrincipal`; `none` and `HS*` are refused, and an `auth` indicator reports
  `up` or `degraded`.
- **auth-plugin** (M100a) — `AuthPluginOptions.jwt` is now optional and `AuthPlugin` registers
  `authMiddleware()` globally at priority 300; `AuthMiddlewareOption` changes the priority or
  excludes paths, and an empty passive chain throws `AuthPluginConfigurationError`.
- **storage-plugin, common** (M98m) — `StoragePlugin` accepts
  `diagnostics: { enabled: true, alias }` (`StorageDiagnosticsOptions`) and counts each
  `put`/`get`/`delete`/`exists`/`getSignedUrl`/`getStream` call; `GET /v1/storage` and
  `IDiagnosticsClient.storage()` serve `IStorageDiagnosticsSource`, `StorageDiagnosticsSnapshot`,
  `StorageDiagnosticsRecord`, `StorageDiagnosticsResponse` and `StorageDiagnosticsOperation`.
- **sdk, common** (M98n) — `createObservedFetch({ alias, fetch?, timing? })` returns
  `{ fetch, plugin }`, recording only attempt start, outcome, status class and time to headers;
  `GET /v1/outbound-http` and `IDiagnosticsClient.outboundHttp()` serve `ObservedFetch`,
  `ObservedFetchOptions`, `IOutboundHttpDiagnosticsSource`, `OutboundHttpDiagnosticsSnapshot`,
  `OutboundHttpDiagnosticsRecord`, `OutboundHttpDiagnosticsResponse` and `OutboundHttpStatusClass`.
- **websocket-plugin, sse-plugin, realtime-backplane-plugin, common + 1 more** (M98l) —
  `diagnostics: { enabled: true, alias }` (`RealtimeDiagnosticsOptions`) counts WebSocket, SSE and
  backplane activity with `openConnections` and `groups` gauges; `GET /v1/realtime` and
  `IDiagnosticsClient.realtime()` serve them.
- **websocket-plugin, sse-plugin, realtime-backplane-plugin, common + 1 more** (M98l) — New exports
  `IRealtimeDiagnosticsSource`, `RealtimeDiagnosticsSnapshot`, `RealtimeDiagnosticsRecord`,
  `RealtimeDiagnosticsGauges`, `RealtimeDiagnosticsResponse`, `RealtimeSourceKind`,
  `RealtimeObservationOperation`, `RealtimeGaugeState`, `compileRealtimeDiagnosticsAlias`,
  `createRealtimeObservationCollector`, `IRealtimeObservationCollector`,
  `RealtimeObservationCollectorInit`, `RealtimeGaugeReading` and
  `CAPABILITIES.REALTIME_DIAGNOSTICS`.
- **scheduler-plugin, common** (M98k) — `SchedulerPlugin` accepts
  `diagnostics: { enabled: true, alias, jobs }` (`SchedulerDiagnosticsOptions`) and records approved
  jobs' fires and attempts; `GET /v1/scheduler` and `IDiagnosticsClient.scheduler()` serve
  `ISchedulerDiagnosticsSource`, `SchedulerDiagnosticsSnapshot`, `SchedulerDiagnosticsRecord`,
  `SchedulerDiagnosticsResponse` and `SchedulerDiagnosticsOperation`.
- **events-plugin, common** (M98j) — `EventsPlugin` accepts `diagnostics`
  (`EventsDiagnosticsOptions`) and observes only event types named in its `events` map without
  changing dispatch; `GET /v1/event` and `IDiagnosticsClient.events()` serve
  `IEventDiagnosticsSource`, `EventDiagnosticsSnapshot`, `EventDiagnosticsRecord`,
  `EventDiagnosticsResponse`, `EventDiagnosticsState`, `EventObservationOperation` and
  `EventDiagnosticsCoverage`.
- **cache-plugin, common** (M98i) — `CachePlugin` accepts `diagnostics: { enabled: true, alias }`
  (`CacheDiagnosticsOptions`) and counts each backend call with `hits`/`misses` and
  `succeeded`/`failed`; `GET /v1/cache` and `IDiagnosticsClient.cache()` serve
  `ICacheDiagnosticsSource`, `CacheDiagnosticsSnapshot`, `CacheDiagnosticsRecord`,
  `CacheDiagnosticsResponse` and `CacheDiagnosticsOperation`.
- **telemetry-plugin, common** (M98g) — `TelemetryPlugin` accepts `diagnostics`
  (`TraceDiagnosticsOptions`) and observes only finished sampled spans named in its `operations`
  map; `GET /v1/traces` and `IDiagnosticsClient.traces(after, limit?)` serve
  `ITraceDiagnosticsSource`, `TraceDiagnosticsBatch`, `TraceObservation`, `TraceLinkRelationship`,
  `TraceSamplerDescription`, `TraceSourceState`, `TraceCoverage`, `TraceInstrumentationKind`,
  `TraceOutcome` and `TraceParentVisibility`.
- **auth-plugin, common** (M98h) — `AuthPlugin` accepts `authorizationDiagnostics`
  (`AuthorizationDiagnosticsOptions`) and records approved role and permission aliases per RBAC
  decision; `GET /v1/authorization` and `IDiagnosticsClient.authorization(after, limit?)` serve
  `IAuthorizationDiagnosticsSource`, `AuthorizationDiagnosticsBatch`,
  `AuthorizationDecisionObservation`, `AuthorizationDecisionStep`, `AuthorizationDecisionOperation`,
  `AuthorizationDecisionReason`, `AuthorizationSourceState` and `AuthorizationCoverage`.
- **config-plugin, common** (M98e) — `ConfigPlugin` and `loadConfig` accept `diagnostics`
  (`ConfigDiagnosticsOptions`) recording where each approved key's value came from, never the value;
  `GET /v1/config` and `client.configuration()` serve `IConfigDiagnosticsSource`,
  `ConfigProvenanceEntry`, `ConfigProvenanceOrigin`, `ConfigSchemaEffect` and
  `ConfigDiagnosticsSnapshot`.
- **queue-plugin, common** (M98f) — `QueuePlugin` accepts `diagnostics` (`QueueDiagnosticsOptions`,
  `QueueDepthDiagnosticsOptions`) and records approved jobs' attempts, outcomes and optional depths;
  no payload, header or job id is captured.
- **queue-plugin, common** (M98f) — New exports `IQueueDiagnosticsSource`,
  `QueueDiagnosticsSourceBatch`, `QueueSourceAttemptObservation`, `QueueSourceDepthObservation`,
  `QueueDiagnosticsBatch`, `QueueDiagnosticsSourceStatus`, `QueueAttemptObservation`,
  `QueueDepthObservation`, `QueueProcessorOutcome`, `QueueSettlementState`, `QueueDepthScope`,
  `QueueDepthCycleCoverage`, `QueueDepthCoverage`, `QueueSourceFailure`, `QueueDiagnosticsFailure`
  and `QueueSourceState`.
- **diagnostics-plugin, common** (M98f) — `GET /v1/queues?after=<N>&limit=<N>` pages queue
  observations under the cursor contract, with per-source `lost` and `truncatedDepths`;
  `IDiagnosticsClient.queues(after, limit?)` reads it.
- **cli** (M99e) — `--style functional|class-based` is its own axis on `setu new` and
  `setu generate app`, independent of `--template`; `--template class-based` becomes an alias of
  `--template rest --style class-based`.
- **health-plugin, common** (M98d) — `HealthPlugin` accepts `diagnostics`
  (`HealthDiagnosticsOptions`, `HealthDiagnosticsScheduledOptions`) and retains the latest outcome
  per allowlisted indicator; `diagnostics.scheduled` runs bounded checks, served under
  `CAPABILITIES.HEALTH_DIAGNOSTICS` as `IHealthDiagnosticsSource`, `HealthDiagnosticsSnapshot`,
  `HealthDiagnosticsObservation`, `HealthObservationState` and `DiagnosticsInspectorState`.
- **diagnostics-plugin, common** (M98d) — `GET /v1/health` serves the health snapshot and the status
  body gains an `inspectors` manifest; `IDiagnosticsClient.health()` answers `unsupported` for a
  legacy body.
- **secrets-plugin** (M99d) — `AwsKmsProviderOptions.endpoint` and
  `GcpSecretManagerProviderOptions.endpoint` point the lazily loaded client at LocalStack or a
  private endpoint; `SecretsPlugin({ provider, options: { endpoint } })` forwards it.
- **decorator-plugin** (M99d) — A class registered as a controller but carrying non-HTTP ingress
  decorators, or the reverse, now gets a `register()` warning naming the ignored family; a class in
  both lists warns about neither.
- **cli** (M98c) — `setu new --devtool`, `setu generate app <name> --devtool` and
  `setu devtool enable [member]` emit a `main.dev.ts`, add `dev` and `check` tasks, and record
  `WorkspaceMember.devtoolPort`; the entry reads `SETU_DEVTOOL_SESSION_ID`,
  `SETU_DEVTOOL_SESSION_KEY` and `SETU_DEVTOOL_MEMBER`.
- **diagnostics-plugin, common** (M98b) — New package `@setu-ts/diagnostics-plugin` with
  `DiagnosticsPlugin`, `IDiagnosticsPlugin.revoke()`, `DiagnosticsPluginOptions`,
  `createDiagnosticsClient`, `IDiagnosticsClient`, `DiagnosticsClientOptions`,
  `CAPABILITIES.LOCAL_DIAGNOSTICS_LISTENER`, `ILocalDiagnosticsListenerFactory`,
  `ILocalDiagnosticsListener` and `LocalDiagnosticsListenerOptions`, binding one authenticated
  loopback listener.
- **kernel, common** (M98a) — `createApplication({ diagnostics: {} })` exposes
  `IApplication.diagnostics`, a pull-only `IDiagnosticsSource` with `snapshot()` and
  `read(after, limit?)`; an omitted option allocates nothing, and
  `KernelDiagnosticsOptions`/`KernelDiagnosticsLabelOptions` gate the labels.
- **kernel, common** (M98a) — New `DiagnosticsSnapshot`, `DiagnosticsNode`, `DiagnosticsEdge`,
  `DiagnosticsEvent`, `DiagnosticsBatch`, `DiagnosticsNodeKind`, `DiagnosticsEdgeKind`,
  `DiagnosticsSnapshotState`, `DiagnosticsFailureCode`, `DiagnosticsEventKind`,
  `DiagnosticsEventOutcome`, `DiagnosticsEventStage` and `ApplicationOptions.diagnostics`.
- **Tooling** — `deno task check:docs` now refuses an export added to a published barrel that no
  `Unreleased` entry names, comparing README `## Exports` tables; it would have caught `alpha.10`'s
  lost PR #195 and the three later losses.

### Changed

- **auth-plugin** (M100f) — `AuthPlugin`'s `register()` returns a promise when a `saml` provider is
  configured; `SignInProvider` gains the `SamlProvider` arm, so an exhaustive switch over
  `provider.kind` must handle `'saml'`.
- **common** (M100d) — `IAuthSessionService` gains a required `pending()` member
  (`pending(ctx): PendingSignIn | null`), and `SignInOutcome` widens with a `second-factor-required`
  arm; a hand-written service must add it
  ([upgrade step](docs/upgrading.md#add-pending-to-a-hand-written-iauthsessionservice)).
- **auth-plugin** (M100a) — `AuthPlugin` registers `authMiddleware()` globally at priority 300, so
  `ctx.request.user` is populated on more routes; `middleware: false` restores the previous
  composition, and a hand-added global copy should be removed
  ([upgrade step](docs/upgrading.md#remove-hand-added-global-authmiddleware-calls)).
- **kernel** — Retrying a `start()` that failed after plugin registration began now throws by name
  instead of re-running plugins; create a new application instead, while plugin-resolution failures
  stay retryable
  ([upgrade step](docs/upgrading.md#create-a-new-application-instead-of-retrying-a-failed-start)).
- **realtime-backplane-plugin** (M98l) — A Redis publish on a silent connection now rejects instead
  of never settling, through `RedisBackplaneOptions.commandTimeoutMs` (default
  `DEFAULT_REDIS_COMMAND_TIMEOUT_MS`, 15 s; `0` disables), and `close()` releases both connections.
- **realtime-backplane-plugin** (M98l) — `RedisBackplane.publish()` before `connect()` or after
  `close()` now rejects, `IRedisModule.create` takes an optional `options`, and
  `IRedisBackplaneClient.disconnect?()` force-closes a connection whose QUIT fails.
- **cli** — `setu new --template full-stack` now demonstrates React Router route middleware with
  `app/middleware/require-user.server.ts`, `app/models/user.ts`, `currentUserContext` and
  `getCurrentUser`; `/products` redirects a signed-out visitor to `/login`.
- **cli** (M99e) — The retired `--di` refusal now names `--style class-based`, and the broker
  refusal suggests `--template microservice` with `--style class-based` for decorators.
- **cli** (M98c) — Every newly scaffolded project declares `@setu-ts/kernel` and a two-parameter
  `createApp`, and every Deno workspace root `dev` task carries a scoped `--allow-env` grant.
- **storage-plugin** — Eleven provider methods now reject instead of throwing synchronously, so a
  synchronous `try`/`catch` stops catching; move the catch onto the promise
  ([upgrade step](docs/upgrading.md#move-the-catch-for-a-storage-provider-call-onto-its-promise)).
- **storage-plugin** — The same defect class fixed in M52b, M52c, M70j, M79 and PR #355;
  `LocalStorageProvider.getSignedUrl` and `StorageService`'s `delete`/`exists`/`getSignedUrl`
  passthroughs are now `async` too.

### Fixed

- **cli** — `setu add` prints the project's own install command (`npm install`, `bun install` or
  `deno install --min-dep-age 0`) instead of `deno install`, plus the `@jsr` registry line where
  needed.
- **cli** — `setu add` at a workspace root is now refused with exit `2`, writing nothing and naming
  `--dir <member directory>`, instead of pinning the root.
- **mail-plugin** — `SmtpProvider` now loads `npm:nodemailer@^10`, closing a high-severity advisory;
  nodemailer 10 requires Node.js 20 or newer.
- **cache-plugin + 5 more** — Redis clients now report errors through the logger via
  `createConnectionErrorReporter`/`attachConnectionErrorReporter`, not `console.error`; the
  `connectionErrorReporter` option is optional, with `ConnectionErrorReporter`,
  `ConnectionErrorReporterOptions` and `ConnectionErrorLogger` types.
- **diagnostics-plugin** (M98b) — The connector now refuses non-canonical URL targets, and an
  out-of-range `GET /v1/events` cursor answers `400 invalid-request` instead of `503 unavailable`.
- **kernel, queue-plugin, telemetry-plugin** — A stopped diagnostics reader now refuses a cursor
  beyond its sequence instead of echoing it as `next`, while still answering an empty `closed: true`
  batch for issued cursors.
- **diagnostics-plugin** — The native client now refuses any post-pairing response whose
  `x-setu-instance` header or body `instanceId` differs from the paired instance.
- **diagnostics-plugin** (M98a) — The native client validates the full core DTO, checks the `read()`
  cursor contract, and deep-freezes `snapshot()` and `read()` results.
- **kernel** — A non-finite middleware `priority` or response `statusCode` is now omitted from
  diagnostics instead of being serialized as `null`.
- **kernel** — A retried start continues diagnostics event numbering instead of restarting at 1, so
  a cursor from the failed attempt counts the discarded events in `lost`.
- **telemetry-plugin** (M98g) — Exported spans now carry the `@opentelemetry/api` kind and a
  `status.code`, so server spans appear as SERVER and failures reach Datadog, New Relic or
  Application Insights as errors.
- **queue-plugin** (M98f) — A processor that throws a value whose string conversion throws no longer
  leaves the job stuck in processing; describing it now happens inside the reporting guard.
- **cli** — The `--runtime` documentation no longer reads as lock-in: `deno`, `node` and `bun` emit
  byte-identical sources and `RuntimePlugin` detects the platform, so only the manifest and start
  command differ.
- **cli** (M99e) — `--transport-url` is now rendered as an escaped string literal in generated
  `setu.config.ts`, so a value carrying a quote can no longer inject code.
- **cli** (M99e) — Every name-taking verb (`new`, `generate app`, `generate <schematic>`,
  `generate library`, `adopt`) now refuses an unsafe name with exit `2` before writing anything.
- **health-plugin** (M98d) — An indicator result outside `up`/`degraded`/`down` is now reported as
  `down`, so `/health` and `/ready` answer `503` instead of `200` over a failing dependency; the
  defect predates `M98d`, on `main` since M20.
- **cloudflare-plugin** — Four published sites said `R2Storage.getSignedUrl` throws where it
  rejects; wording only.
- **kernel** (M99c) — `inject()` no longer mutates a caller-supplied `Headers` instance, defaulting
  the content type onto a copy
  ([upgrade step](docs/upgrading.md#stop-reading-the-request-header-back-off-your-own-headers-object)).
- **kernel** (M99c) — `inject()` now defaults a `Blob` body's content type from `blob.type`, so an
  injected multipart Blob behaves like the same Blob through `fetch()`
  ([upgrade step](docs/upgrading.md#a-blob-bodys-content-type-default-changed)).
- **sdk** (M99c) — A schema both reused and rendered inline no longer aborts generation with a
  duplicate name; the hoisted alias takes `…Response<status>Body` when its preferred name is
  claimed.
- **storage-plugin** — Cancelling an S3, GCS or Azure download no longer crashes the process;
  node-shaped bodies go through a guarded pull-driven adapter, and GCS and Azure release the
  upstream stream on cancel.
- **logger-plugin** (M99a) — Default redaction now covers a normalized `authorization` header,
  case-insensitively across both transports; a caller-supplied `redact` list stays case-sensitive.
- **messaging-plugin** (M99a) — A known Service Bus data-plane outage no longer ages back to
  healthy; `dataPlaneEvidenceMs` now bounds positive evidence only.
- **cli** — A generated workspace image now builds with
  `deno cache main.ts && deno install && deno install --frozen`, so an incomplete lockfile fails the
  build instead of every container at startup.
- **Tooling** — `check:deploy --generated` now strips framework `npm:` edges from the lockfile
  before building, so a Dockerfile regressed to `deno cache main.ts` alone fails every run.
- **cli** (M99b) — Generated workspace Dockerfiles now run with `deno run --frozen`, so an uncached
  npm transitive cannot be re-resolved at startup.
- **cli** (M99b) — An interrupted scaffold now restores overwritten files, removes created ones, and
  reports incomplete recovery; `adopt` reports an entry rewrite failure.

## [0.7.0] — 2026-09-18

### Breaking changes

- **BREAKING — logger-plugin** — `LoggerPlugin` now redacts common secret-shaped fields by default;
  set `LoggerPlugin({ redact: [] })` to restore the prior behaviour. The legacy `redact` list still
  takes precedence where both name a path.
- **BREAKING — kernel** — `InjectRequest.body` now carries a string, `Uint8Array`, `ArrayBuffer`,
  `Blob`, `URLSearchParams` or a plain object, and `inject()` refuses it with a `TypeError`; a
  JavaScript caller must convert an array, `Date`, class instance or number first
  ([upgrade step](docs/upgrading.md#inject-refuses-non-plain-object-bodies-javascript-callers)).
- **BREAKING — database-plugin, common** — `IDatabaseAdapter` gains optional
  `isHealthy?(): Promise<boolean>`, and the `database` indicator stops reporting `up` for a backend
  it cannot vouch for: a probe that cannot answer reports `unknown`/`degraded`, while an adapter
  with no probe is unchanged.

### Added

- **decorator-plugin, cli** (M97a) — `@Processor`, `@Cron`/`@Every`, `@OnEvent`, `@Subscribe`,
  `@Gateway` (with `@OnOpen`/`@OnMessage`/`@OnClose`) and `@CommandHandler`/`@QueryHandler` bring
  class-based registration to six non-HTTP ingress categories HTTP has had since M9, inheriting the
  M86 ingress-behaviour and M90i tracing stack, with `@UseIngressBehaviors` and
  `@UsePipelineBehaviors`.
- **decorator-plugin, cli** (M97a) — `setu generate` emits the decorated form for the
  `command-handler`, `query-handler`, `event-handler`, `job` and `ws-route` schematics when the
  project has `decorator-plugin`, and `setu add` knows the backing plugins by short name.
- **config-plugin** (M97c) — `defineConfigSection({ prefix, keys, schema })` declares related flat
  keys, and `getConfigSection(config, section)` returns the validated, cached output after
  whole-snapshot `validationSchema` coercion.
- **decorator-plugin, common, openapi-plugin** (M97b) — `@HttpCode`, `@ResponseHeader` and
  `@Redirect` declare a handler's success status and response headers, while `@Params(Ctx())` still
  computes per-request values; every invalid argument is refused at `register()`.
- **decorator-plugin, common, openapi-plugin** (M97b) — `openapi-plugin` gains
  `deriveResponseStatus`, and `common` adds `RESPONSE_METADATA`, `RouteResponseMetadata`,
  `withResponseMetadata` and `responseMetadataOf`; a declared `schema.response` still wins.
- **Tooling** (M92) — `deno task check:docs` now refuses a markdown table row whose code span holds
  an unescaped `|` (unescaped-pipe) or is left open (unterminated-span), matching a span's opening
  backtick run.
- **common, logger-plugin, telemetry-plugin, audit-plugin** (M96) — `createRedactionService`,
  `IRedactionService` and a suffix-mask factory give one synchronous `redaction` seam; telemetry
  omits query strings from `http.url` by default, and `queryParameters: 'redact'` keeps only
  policy-transformed values.
- **Documentation** — Public contribution intake is now maintainer-triaged through GitHub
  Discussions, issue forms, a contribution guide, code of conduct, security policy and pull-request
  template, with fork pull requests as proposals that need maintainer approval and run no repository
  jobs.
- **Tooling** — A documented example's behaviour is now checked, not only its types:
  `scripts/check-example-behaviour.ts` renders every component a view document defines with
  `<script>alert(1)</script>` under `check:docs`, and `raw()` remains the documented opt-out.
- **Tooling** (M95d) — The behaviour gate also substitutes `javascript:alert(1)` and fails when the
  scheme reaches a rendered `href`, `src` or `action`; an unchecked component fails unless it
  carries `// UNCHECKED-EXEMPT: <reason>`.
- **Tooling** (M95d) — `@since` tags are now gated at symbol level by `scripts/check-since-tags.ts`,
  composed as `check:since-tags`: each tag is resolved against the jsr.io file at that version, and
  an absent symbol fails.

### Changed

- **Tooling** — `deno.lock` re-resolved to the current satisfying versions of every declared range,
  with no manifest range change; `deno task audit:ci` reports the same 0 low, 4 moderate, 0 high, 0
  critical baseline.
- **common** (M95c) — Multipart parsing accepts the unquoted `name=x` form and drops a part with no
  `name` parameter instead of delivering it as `unknown`; an empty `name=""` stays a field, and
  `getUploadedFile()` finds an unquoted `filename` again
  ([upgrade step](docs/upgrading.md#stop-reading-a-multipart-field-named-unknown)).
- **session-plugin** — `csrfTokenField(ctx)` now renders the configured `csrf.fieldName` by default,
  reading a frozen `PublishedCsrfConfig` from `ctx.state` under the new `CSRF_CONFIG_STATE_KEY`; an
  explicit `fieldName` still overrides.
- **messaging-plugin** — Broker reachability now reads the data plane the application uses:
  `ServiceBusOptions.dataPlaneEvidenceMs` (default 5000) bounds recorded publish evidence, and all
  seven arms' probes are bounded at a 5-second TTL and 2 seconds.
- **Website** — The shared layout now publishes each page's canonical URL as `og:url` and
  SoftwareApplication JSON-LD describing the framework, its supported runtimes and its free
  offering.
- **Documentation** — The root README no longer foregrounds the obsolete Hono Enterprise migration
  notice; the historical release record stays in this changelog for legacy installations.

### Fixed

- **Tooling** (#333) — The example-behaviour gate now judges escaping on the value type production
  renders and inspects only `href`, `src` and `action` attributes for a `javascript:` scheme,
  removing two fail-safe false positives.
- **Tooling** — The weekly `Dependency drift` workflow starts the same twelve backends as `ci.yml`
  and includes its M53 reachability pin, lists `.tsx` sources, and resolves workspace manifests
  before the source graph, so its `test` report describes what it ran.
- **Documentation** (M90h) — The last three sites claiming a `deno.json` `compilerOptions` key
  replaces Deno's defaults now say what is true: the decorator surface needs no compiler option, and
  an existing block needs no edit.
- **decorator-plugin** (M76) — The unresolvable-parameter warning and four JSDoc blocks no longer
  tell a developer to write `@Ctx()` in method position; the valid form is `@Params(Ctx())`.
- **static-plugin** — The `cacheControl` callback's documented input now matches what it receives:
  the full leading-slash `requestPath` including `urlPrefix`, renamed from `relativePath` on the
  exported `StaticPluginOptions`.
- **database-plugin** — `IMongoClient` now admits the real `mongodb` driver structurally, with
  `connect()` returning `Promise<unknown>`, so `new MongoClient(url) as unknown as IMongoClient` can
  assign directly and a compile-time fixture fails the build if the seam drifts.
- **logger-plugin** — `ConsoleLogger` no longer writes `'[Redacted]'` into the application's own
  objects: the redact path is walked read-only, then replaced top-down with copies the logger owns.
- **logger-plugin** — `ConsoleLogger` no longer throws out of a log call: an internal
  `safeStringify` neutralizes cycles with `'[Circular]'`, renders a `bigint` as its decimal string,
  and emits unserializable metadata as `'[unserializable metadata]'`.
- **cli** — A scaffolded workspace's generated `CMD` now runs with `--no-lock`, so a read-only root
  filesystem starts instead of crashing while writing `deno.lock`; `check:deploy --generated` proves
  it.
- **Documentation** — MVC form guidance now matches `IRequest.formData?()`: every built-in request
  producer provides it, and the copyable `readForm` helper falls back to `parseFormBody` instead of
  returning an empty form.
- **view-plugin, decorator-plugin** — The documented class-based view example used a plain template
  literal, which escapes nothing; both copies now use JSX or hono's `html` tag
  ([upgrade step](docs/upgrading.md#check-any-view-component-you-copied-from-the-060-docs)).
- **view-plugin** — All four view examples are now JSX, which `ViewPlugin()` selects by default; the
  `'hono-html'` arm keeps a worked example for a project with no JSX toolchain.
- **Tooling** — The fence gate now chooses the file extension per fence language through
  `fenceExtension(lang)`, so a JSX fence is parsed as JSX instead of failing with `SyntaxError`.
- **messaging-plugin** (M95b) — The `0.6.0` release notes claimed a safety net that does not exist,
  and both copies are corrected in place: `isReady()` is lifecycle state, so a dead data plane is
  caught by the evidence window.
- **Documentation** (M95d) — Nineteen `@since` tags named versions that do not ship what they claim
  and are corrected against the registry, repeating the miss PR #286 named; the gate now verifies
  736 tags.
- **Documentation** (M95d) — Three documentation sites now state what the code does: the escaping
  boundary between HTML structure and URL schemes, the `respond` error-page rule, and the status
  line `renderView` does not take.

## [0.6.0] — 2026-09-13

### Breaking changes

- **BREAKING — storage-plugin** — An upload part with no `filename` is no longer an `UploadedFile`,
  so a non-browser client must add a `filename` or read the value as a form field
  ([upgrade step](docs/upgrading.md#check-uploads-posted-without-a-filename)). A
  `multipart/form-data` request with no `boundary=` now passes through unparsed instead of answering
  `400`.
- **BREAKING — kernel** — `IKernelApplication` gains a required `unregister(name: string): boolean`
  and `hasPlugin(name: string): boolean`, so a hand-written stand-in must add both
  ([upgrade step](docs/upgrading.md#add-unregister-to-a-hand-written-ikernelapplication)).

### Added

- **common** — `IRequest.formData?()` resolves a `FormBody` for URL-encoded and multipart requests
  through `parseFormBody` and `formEncodingOf`, with `get`/`getAll`/`entries`; a non-form content
  type throws `UnsupportedFormEncodingError` (415).
- **common** — Three multipart parsing defects are fixed where the parser now lives: boundary
  detection needs the full delimiter, part header names match case-insensitively, and
  `formEncodingOf`/`parseContentType` read `boundary` as a real parameter.
- **runtime** — `IRequest.formData()` now reads the request's public headers, so a middleware
  rewriting `content-type` is honoured; framing headers stay native.
- **session-plugin** — `extractToken` reads CSRF tokens from both form encodings through the shared
  `formData` accessor after the configured header; a token submitted as a multipart file part is
  refused.
- **session-plugin** — `csrfTokenField(ctx, options?)` renders the session's synchronizer token as a
  hidden input, minting through `getCsrfToken` and keeping `'_csrf'`; wrap its output with `raw()`
  in an escaping template.
- **messaging-plugin** — `defineIntegrationEvent<T>({ type, version, topic, parse })` declares a
  `.v${version}` topic contract, and `publishIntegrationEvent`/`onIntegrationEvent` wrap the payload
  in a portable envelope whose refusal throws `IntegrationEventRejectedError`; `causedBy(envelope)`
  extracts the chain root.
- **exceptions** (M70f) — `errorHandler({ respond(error, ctx) { ... } })` can return an application
  response, including an HTML view through `ctx.response`, after the caught error is normalized and
  masked; `undefined` keeps the existing output.
- **events-plugin** — `createDomainEvents()` and `IDomainEvents` record aggregate facts in insertion
  order, returning isolated snapshots without publishing.
- **view-plugin** — New package registering `IViewEngine` under `CAPABILITIES.VIEW`, with
  `@Render(Component)`/`RenderDecorator` in `decorator-plugin`, `renderView(ctx, component, props)`,
  `Component<P>`, `UnresolvedSuspenseError` and `'hono-jsx'` (default), `'hono-html'` and `'custom'`
  arms.
- **testing** (M91) — `createTestApp` gains an `app` arm that starts the project's own composition
  with optional `without` and `overrides`; `TestAppOptions` is now `TestAppFromPlugins` or
  `TestAppFromApp`.
- **testing** (M91) — `overrideCapability(token, service)` builds a replacement plugin that
  registers with `{ override: true }`, throws during `start()` when nothing provides the token, and
  refuses a multi-provider capability.
- **common** — `createCachedProbe` is generic over its outcome type, with a `fallback` recorded on
  timeout or rejection (default `false`); `fallback` is required once the outcome type is wider.
- **common** — `causeMessage(value)` is published: an `Error`'s own message, or `String(value)`
  otherwise.
- **common, mail-plugin** — `IMailer.isHealthy?()` reports the mail transport as `true`, `false` or
  `undefined`; `MailService` delegates to the provider's probe, bounded by
  `MailServiceOptions.probeTiming`.
- **audit-plugin, notification-plugin** — Optional `isHealthy?()` on the `IAuditStorage` and
  `NotificationChannel` ports, so a third-party backend or channel can report reachability.
- **common** — Optional `IGrpcService.refuses?(request)`, answered from the request headers and
  consulted by the kernel before it reads the body.

### Changed

- **exceptions** (M94b) — `STATUS_TITLES` gains a `415: 'Unsupported Media Type'` row, so a `415`
  served through `errorHandler({ format: 'rfc9457' })` or `'rfc7807'` no longer carries
  `"title": "Error"`.

### Fixed

- **messaging-plugin** (M95b) — The Service Bus probe no longer reports a live broker as `down`:
  reachability is tri-state, only `404`/`410` report `down`, and other failures leave the replica in
  rotation as `reachable: 'unknown'`; `IServiceBusTransport.isHealthy?` widens to
  `Promise<boolean | undefined>`.
- **audit-plugin** — The `audit` indicator now reports reachability as well as `storage.isReady()`,
  by selecting a sentinel key or checking the last append and a `stat`; its payload gains
  `{ storage, reachable }`.
- **audit-plugin** — `FileAuditStorage`'s probe now reads `StatResult.isDirectory`, so a regular
  file at the parent path no longer reads healthy while `ensureDir()` and appends fail.
- **notification-plugin** — The `notification` indicator now reports per-channel `reachable`, taking
  the indicator `down` when a contacted channel does not answer; send-only transports report
  `'unknown'`.
- **worker-pool-plugin** — The `worker-pool` indicator now derives from `available`, reporting
  `degraded` with a `reason` when no worker host is present instead of a hardcoded `up`; M45
  registers this plugin on Cloudflare Workers deliberately.
- **mail-plugin** — The `mail` indicator now reads `MailService.isHealthy()`, so the capability and
  the indicator cannot drift.
- **database-plugin** — A `{ operator: 'eq', value: null }` filter now emits `IS NULL` on the
  Drizzle adapter, so `findAll`, `findOne`, `count` and `findPage` return the NULL rows like every
  other adapter.
- **graphql-plugin, storage-plugin** — A refused request body now keeps its `413` hint (M90a): the
  GraphQL transports answer `REQUEST_BODY_TOO_LARGE`, the upload middleware serves the hint through
  `respondWithError`, and a genuinely malformed body still answers `400` with
  `MalformedRequestBodyError` (M90f).
- **cli** — Generated CQRS and event handlers now render every line from its measured length through
  `renderDeclarationHeader`/`renderMethodSignature`, so `deno fmt --check` no longer depends on the
  artifact's name; the same class M63 and M70h fixed elsewhere.
- **kernel, grpc-plugin** — A native `application/grpc` request is now refused from its headers
  before the body is read (M70i), so a client-streaming or bidirectional call no longer hangs.
- **kernel** — An RPC response's repeated headers are now appended rather than collapsed, so two
  `Set-Cookie` values both survive the copy.
- **scheduler-plugin** — A job that cannot be scheduled now names the plugin, its declared index and
  its `name`, with the original refusal kept as `cause`, following the M86 convention.
- **graphql-plugin, storage-plugin** — A body read bounded by `RuntimePlugin({ maxBodyBytes })`
  (M90a) now reports its own status instead of `INVALID_JSON`, while `MalformedRequestBodyError`
  (M90f) keeps its published `400`.

### Documentation

- **Documentation** — The provider documentation now says `S3Provider.getStream` is demand-driven
  while `GcsProvider`, `AzureBlobProvider`, `MemoryProvider` and `LocalStorageProvider` are not, so
  a large object is memory-resident however slowly the client reads.
- **Documentation** — The documentation no longer presents `subscriptions.websocket.onConnect` and
  an upgrade guard on the socket path (M70a) as compatible; scope the guard to the HTTP endpoint or
  authenticate on the upgrade.
- **Documentation** — The session documentation now says `SameSite` does not separate ports:
  `cookie.sameSite` defaults to `'lax'` and is evaluated against the site, and no cookie prefix
  isolates a port.

## [0.5.0] — 2026-09-09

### Breaking changes

- **BREAKING — logger-plugin** (M90i) — `CAPABILITIES.LOGGER` resolves to a trace-enriching
  decorator around the configured transport, so `logger instanceof ConsoleLogger` no longer holds;
  branch on behaviour or your own configuration
  ([upgrade step](docs/upgrading.md#capabilitieslogger-resolves-to-a-wrapper)).
- **BREAKING — messaging-plugin** (M90d) — A Kafka subscription with no `queue` now uses the derived
  group `<defaultQueue>:<topic>` instead of the shared `messaging-consumers`; tooling keyed on the
  literal name reads the derived names
  ([upgrade step](docs/upgrading.md#kafkas-shared-messaging-consumers-group-is-derived-per-topic)).
- **BREAKING — cache-plugin** — `IRedisClient` gains a required `ping()`; an injected client adds
  `ping(): Promise<string>` (`ioredis` already has it), and the probe treats a rejection as
  unreachability ([upgrade step](docs/upgrading.md#add-ping-to-an-injected-iredisclient)).
- **BREAKING — health-plugin** — Indicators run concurrently under a deadline instead of in
  registration order; a timeout records `{ status: 'down', data: { reason: 'timeout' } }` and a
  rejection `reason: 'error'`; assert on the report, not wall-clock interleaving
  ([upgrade step](docs/upgrading.md#health-indicators-run-concurrently-under-indicatortimeoutms)).
- **BREAKING — auth-plugin** — Custom `RefreshTokenStore` implementations gain required atomic
  `rotate` (returning `IRefreshTokenRotation`) and `revokeFamily`; `RefreshTokenService` issues
  distinct access and refresh JWT ids, and one `IAccessTokenRevocationStore` —
  `MemoryAccessTokenRevocationStore` for a single process — enables immediate access-token logout;
  policy `403` details no longer disclose required roles
  ([upgrade step](docs/upgrading.md#add-rotate-and-revokefamily-to-a-custom-refreshtokenstore)).
- **BREAKING — cli** — Bare `setu generate` lists the schematics and exits `0` instead of `2`; a
  script branching on the old exit code sees `0` now
  ([upgrade step](docs/upgrading.md#the-setu-cli-refuses-unknown-flags-and-bare-setu-generate-exits-0)).
- **BREAKING — cli** — Unknown flags are refused instead of silently ignored: each command exits `2`
  naming it, with a "did you mean" suggestion within a small edit distance, and nothing is written;
  remove or correct a stray flag
  ([upgrade step](docs/upgrading.md#the-setu-cli-refuses-unknown-flags-and-bare-setu-generate-exits-0)).
- **BREAKING — cli** — Extra positional arguments are refused instead of silently dropped: an
  over-arity invocation exits `2` naming the command and the expected count, in the dispatcher
  before any command body runs
  ([upgrade step](docs/upgrading.md#the-setu-cli-refuses-unknown-flags-and-bare-setu-generate-exits-0)).
- **BREAKING — database-plugin** — The default memory adapter's raw-SQL and programmatic-migration
  refusals answer `501 Not Implemented` instead of a masked `500`; `query()` rejects with
  `UnsupportedRawQueryError` and `migrate()` with the new `UnsupportedMigrationError`; update status
  assertions and `await` the call
  ([upgrade step](docs/upgrading.md#errors-that-were-500-now-carry-their-real-status)).
- **BREAKING — auth-plugin** — The rate limiter's `429` body answers in the application's configured
  error format instead of its own `{ error, message }`; a client reading `body.message` should read
  `body.detail`
  ([upgrade step](docs/upgrading.md#the-rate-limiters-429-body-answers-in-the-configured-format)).
- **BREAKING — auth-plugin** — `exclude` now defaults to the six operational paths (`/live`,
  `/ready`, `/health`, `/metrics`, `/openapi.json`, `/docs`), so an exhausted limiter no longer
  refuses them; pass `exclude: []` to restore the old behaviour, and spread
  `DEFAULT_RATE_LIMIT_EXCLUDED_PATHS` to extend the list
  ([upgrade step](docs/upgrading.md#exclude-defaults-to-the-operational-paths)).
- **BREAKING — auth-plugin** — `RedisRateLimitStore` namespaces its keys under `keyPrefix` (default
  `'setu:ratelimit:'`, exported as `DEFAULT_RATE_LIMIT_KEY_PREFIX`); pass `keyPrefix: ''` for the
  previous keys byte for byte
  ([upgrade step](docs/upgrading.md#redisratelimitstore-namespaces-its-keys)).
- **BREAKING — database-plugin** (M90f) — A backend serialization conflict now answers
  `409 Conflict` through `SerializationConflictError` and a transiently unreachable backend `503`
  through `DatabaseUnavailableError`, where both were masked `500`;
  `instanceof SerializationConflictError` is the retry signal
  ([upgrade step](docs/upgrading.md#errors-that-were-500-now-carry-their-real-status)).
- **BREAKING — runtime, kernel, testing** (M90f) — A malformed JSON request body answers `400`
  through `MalformedRequestBodyError` instead of a bare `SyntaxError` masked to `500`; a
  `500`-matching catch for malformed bodies now sees `400`
  ([upgrade step](docs/upgrading.md#errors-that-were-500-now-carry-their-real-status)).
- **BREAKING — secrets-plugin** (M90f) — A write against a read-only provider answers
  `501 Not Implemented` with `ReadOnlySecretProviderError` instead of a masked `500`; add an
  `instanceof` branch to distinguish it from faults
  ([upgrade step](docs/upgrading.md#errors-that-were-500-now-carry-their-real-status)).
- **BREAKING — resilience-plugin** (M90f) — `BulkheadFullError` and `CircuitOpenError` answer `503`
  and `TimeoutError` `504` under `errorHandler`, where all three were masked `500`; match the new
  statuses or `instanceof` the classes
  ([upgrade step](docs/upgrading.md#errors-that-were-500-now-carry-their-real-status)).

### Added

- **common, database-plugin, messaging-plugin** (M90j) — `serializeError` now carries the driver
  classifier allowlist and `AggregateError` members, database adapter wrappers retain their original
  cause, and broker string loggers render the complete bounded diagnostic.
- **Documentation** — Corrected the false claim that one `compilerOptions` key replaces Deno's
  defaults in six places, including the `0.1.0-alpha.8` CHANGELOG entry and the M63 record in
  `CLAUDE.md`; the fix it described was always correct, and no generated output changes.
- **Documentation** (M90h) — Added `docs/upgrading.md`, indexed it in `docs/README.md` and
  `docs/releasing.md`, and corrected the published rate-limit, CSRF, provider `set()`/`rotate()`
  table and `findPage`/`experimentalDecorators` claims.
- **common, database-plugin** (M90g) — `TransactionOptions.isolation` carries a
  `TransactionIsolationLevel` through to the adapter, which honours it only when it declares so
  through `ITransactionIsolationSupport`; an unhonoured level answers `501` with
  `UnsupportedIsolationLevelError`, and a Drizzle bridge declares forwarding with
  `withIsolationSupport()`.
- **session-plugin** (M90g) — The README and public API now name the snapshot-commit limit:
  overlapping requests that update different keys remain last-writer-wins.
- **cache-plugin** (M90g) — `CacheService.getOrSet(key, factory, ttlSeconds?)` shares one cold read
  per key; `cacheMiddleware` reports successful waiters as `X-Cache: COALESCED`. Separate processes
  do not coordinate.
- **messaging-plugin** (M90d) — `NatsOptions.streamSubjects` supplies the subjects the broker may
  create a missing stream with; a missing stream or a JetStream-less server rejects with
  `JetStreamStreamError` or `JetStreamUnavailableError`.
- **messaging-plugin** (M90d) — Delivered-message callbacks gain optional `messageId`/`timestamp`
  members, and all seven first-party brokers now populate both on `MessageMetadata`.
- **messaging-plugin** (M90b) — The Service Bus transport implements the documented `isHealthy()`
  probe, and the new `ServiceBusRetryOptions` type passes `retryOptions` to `ServiceBusClient` on
  the production arm only.
- **health-plugin** — New `HealthPluginOptions.indicatorTimeoutMs` (default 5,000) applies a
  per-indicator deadline; indicators run concurrently and a timeout or rejection records `down` with
  its reason, keeping `checks` in registration order.
- **database-plugin** — New `DatabasePoolCapacity` type and `DrizzleAdapterOptions.poolStats`
  callback publish the driver's pool snapshot under the `database` indicator's `data.capacity`;
  `DatabaseService` gains `isClosed`.
- **cache-plugin, secrets-plugin** — The `cache` and `secrets` indicators report `reachable` through
  probes created with `createCachedProbe`, exported from `common` with `CachedProbeOptions`,
  `ProbeTiming` and `resolveProbeTiming`.
- **queue-plugin** — The `queue` indicator carries `backlog`, the sum of each successfully read
  name's `ready + processing`, excluding terminal `dead`.
- **common** — New `createPathMatcher(patterns)` and `PathPattern` replace three private copies of
  the path-exclusion loop; `RateLimitOptions.exclude`, `MultiTenancyPluginOptions.exclude`,
  `RequestLoggerOptions.excludePaths` and `MetricsPluginOptions.excludePaths` read it, the last two
  now `readonly PathPattern[]`.
- **runtime** — New `RuntimeOptions.maxBodyBytes` bounds the request body; since M87 the read is
  lazy and inside the handler, so the cap streams there and refuses with a `413`-hinted
  `RequestBodyTooLargeError` that `errorHandler` answers `413 Payload Too Large`.
  `HttpAdapterFactories` members now take an optional `HttpAdapterOptions`, keeping a zero-argument
  injected fake assignable.
- **http-security-plugin** — New `IpSecurityOptions.trustedProxies` and `proxyHops` resolve the
  client IP from the right of a proxy header; the two are mutually exclusive, and with neither
  supplied resolution stays leftmost, unchanged.
- **graphql-plugin** — New `GraphqlPluginOptions.maxNodes` budgets the fields a document would
  resolve, counted on its largest operation; off by default, and a value that is not a non-negative
  integer throws at construction. The rule itself stays unexported, the M82 precedent.
- **common** (M90c) — New `respondWithAuthorizationFailure(target, failure)` and the
  `AuthorizationFailure` union let the auth guards and the `@Roles`/`@Permissions` middleware write
  the same `401`/`501`/`403` refusal.
- **common** (M90f) — New `parseJsonBody(text)` and `MalformedRequestBodyError` make all three
  `IRequest.json()` implementations reject a malformed body with the same `400`-branded error.
- **database-plugin** (M90f) — New `SerializationConflictError` and `DatabaseUnavailableError`:
  `DatabaseService` classifies a driver rejection at its interception sites, carrying the original
  error as `cause`.
- **secrets-plugin** (M90f) — New `ReadOnlySecretProviderError`: `EnvProvider.set` rejects it, so
  `SecretsService.rotate()` on the `env` provider inherits the refusal.
- **common, queue-plugin** (M90i) — `AddJobOptions.headers` and `IJob.headers` mirror
  `MessageMetadata.headers`; with a telemetry provider, `queue.add()` and each processor run in
  producer and consumer spans, and an M86 ingress behaviour reads the map as
  `IngressContext.headers`.
- **cloudflare-plugin** (M90i) — `WorkersQueue`'s envelope gains an optional `headers` member, so a
  caller-supplied map reaches the processor; a malformed map is dropped and the job runs untraced.
- **common, telemetry-plugin, logger-plugin** (M90i) — New optional `activeSpanContext?()` on
  `ITelemetryService` and `TracerHost`; `LoggerPlugin` enriches every record with
  `trace_id`/`span_id` when a telemetry capability is registered.

### Changed

- **realtime-backplane-plugin** — The `'messaging'` backplane calls the broker's `isHealthy()`
  through its owner, so a broker whose probe reads instance state no longer throws a bare
  `TypeError` through the health endpoint.

### Fixed

- **openapi-plugin** (#253) — A type union is spelled `anyOf` on every supported zod v4: the
  transformer normalises the collapsed `type: ['string', 'null']` form back at any depth, so a
  document no longer changes shape with the installed zod patch version.
- **static-plugin** — A `.gz` sidecar is sent with the registered `gzip` content-coding token
  instead of `gz`; purge affected cached variants. Conditional evaluation now runs after content
  negotiation, and a runtime without a filesystem returns the documented `404` from `serve()`.
- **messaging-plugin** (M90d) — `KafkaBroker` now attaches kafkajs's wire-value event constants, so
  an application configured with `broker: 'kafka'` binds a socket instead of failing inside
  `register()`.
- **messaging-plugin** (M90d) — The NATS broker delivers against a real server: consumer creation
  goes through the JetStream manager, and delivery timestamps convert from nanoseconds, so no bare
  `TypeError` or Invalid Date.
- **messaging-plugin** (M90d) — `JetStreamUnavailableError` and `JetStreamStreamError` replace the
  raw `503` and catch-all-refusal text at both `connect()` failure sites, carrying the platform
  error as `cause` wherever one exists.

### Security

- **Tooling** — The `deno.lock` resolution of `npm:nodemailer` moves `9.0.4` → `9.1.1`
  ([GHSA-2x7j-588g-ccc2](https://github.com/advisories/GHSA-2x7j-588g-ccc2), high); only the SMTP
  provider reaches nodemailer. This moves the repository's own CI lock: if your lock resolves
  `npm:nodemailer@^9` below `9.1.0`, update it.

## [0.4.0] — 2026-09-05

**The `@Roles`/`@Permissions` decorators are now enforced**, and a deployment with no authorization
provider fails closed rather than open; three classes of refusal a caller caused — an unsupported
query shape, a raw query on an adapter that cannot run one, an RBAC guard with no `rbac` arm —
answered a masked `500 Internal Server Error` and now answer `501 Not Implemented` and say what is
wrong. The in-memory broker stops deadlocking startup: `publish` resolves on dispatch hand-off, the
behaviour chain's delivery gate is bounded by `chainReadyTimeoutMs`, and non-HTTP ingress gains the
tenant entry point `getRepositoryFor(tenantId, entity)`. Six breaking changes ride with it, each
carrying its migration clause; under `0.x` a minor bump is where breaking changes live — see
[Versioning](docs/versioning.md).

### Breaking changes

- **BREAKING — messaging-plugin** — `InMemoryBroker.publish` resolves on dispatch hand-off, not
  handler completion, so a plugin that awaited its own `publish` during `register()` no longer
  deadlocks startup; a handler rejection reaches the broker's failure path, never the caller, and a
  test that awaited `publish` and then read a handler side-effect needs one more `await`.
- **BREAKING — common** — `IMultiTenancyService` gains the required `getRepositoryFor`: out-of-repo
  implementors add the method, returning an `ITenantRepository` scoped to the id given; callers
  change nothing.
- **BREAKING — decorator-plugin** — `@Roles`/`@Permissions` are now enforced: a restricted route
  answers `401` without a principal, `403` on a failed check and `501` when no authorization
  provider is registered under `CAPABILITIES.AUTHORIZATION` — routes that served before will start
  refusing; pass `DecoratorPlugin({ enforceRoles: false })` to restore the old behaviour.
- **BREAKING — database-plugin** — A caller-caused query refusal (`UnsupportedQueryFeatureError`,
  `UnsupportedFilterOperatorError`, `UnsupportedRawQueryError`) answers `501 Not Implemented`
  instead of a masked `500`; the `mapping`, `endpoint`, `date-encoding` and `transaction` refusals
  keep the `500`, and a test asserting `500` on a refused query now sees `501`.
- **BREAKING — auth-plugin** — The RBAC guards (`requireRole`, `requirePermission`,
  `requireAnyRole`, `requireAllPermissions`) answer `501 Not Implemented` instead of a masked `500`
  when `AuthPluginOptions.rbac` is absent — optional since M68; supply it to make the guards
  evaluate.
- **BREAKING — database-plugin** — `UnsupportedRawQueryError` takes the adapter name first:
  `new UnsupportedRawQueryError(message)` becomes
  `new UnsupportedRawQueryError('<adapter>', message)`, and the class carries a `readonly adapter`.

### Added

- **common** — `IMultiTenancyService` gains `getRepositoryFor(tenantId, entity)`, the ctx-free
  tenant-scoped repository entry point: an ingress behaviour reads the tenant id from
  `IngressContext.payload` and scopes through it, while `getRepository(ctx, …)` stays the HTTP-path
  member.
- **messaging-plugin** — `MessagingCommonOptions` gains `chainReadyTimeoutMs` (default 10,000; `0`
  waits forever): a dispatch held on the gate rejects after the bound with the new
  `ChainGateTimeoutError`. Also exported: `InMemoryBrokerOptions`, whose optional `onDispatchError`
  is the in-memory broker's handler-failure terminus.
- **common** — The HTTP status hint: `HTTP_STATUS_HINT`, `HttpStatusHint`,
  `withHttpStatusHint(error, hint)` and `httpStatusHintOf(error)` — for errors raised where
  `respondWithError` cannot reach, such as deep inside an adapter. A hint's `status` must be an
  integer in 400–599, and a hinted error is exempt from `maskInternalErrors`.
- **common** (M88) — New `ResponseSnapshotInit` and the optional `ResponseSnapshot.responseInit`
  member defer building the framework `Headers` object until something reads the documented live
  `snapshot.headers` view; the member is `@internal` kernel-to-runtime protocol, source-compatible
  in both directions.

### Fixed

- **common, exceptions** — An unserveable status (`4004`, `NaN`) no longer crashes the error path
  itself: the new `resolveResponseStatus(status, target)` clamps it to `500` and reports it through
  the logger, and `errorHandler` clamps a hand-built `HttpError` too.
- **runtime** — A null-body status (`204`, `205`, `304`) written with a body no longer kills the
  request: the throw inside the HTTP adapter is gone — the body is discarded, a dropped stream
  `cancel()`led, headers preserved. Present since the M23 fetch model.
- **cli** — `setu add` refuses extra arguments instead of silently discarding them: a second
  positional is a usage error naming the count (exit `2`, nothing written).
- **multi-tenancy-plugin** — `MultiTenancyPlugin` warns at `register()` when a non-`column`
  isolation strategy is selected with no `dataStore`, and the README no longer claims physical
  schemas or databases are created.
- **multi-tenancy-plugin** — `MultiTenancyPlugin` warns at `register()` when the resolved resolver
  chain contains a `JwtResolver`: tenant identity then comes from an unverified token claim,
  acceptable only alongside authentication middleware.
- **decorator-plugin** — `@Public`'s documentation now matches its behaviour: it contributes
  `security: []` only for a route without an enforced `@Roles`/`@Permissions` restriction, and does
  not bypass authentication or authorization.

## [0.3.0] — 2026-09-03

The request path gets roughly 2.4x faster, and non-HTTP ingress — queue jobs, scheduler ticks,
broker messages and WebSocket frames — gains the declarative registration and behaviour pipeline
HTTP already had, so an authorization, tenant or audit concern is expressed once per ingress kind
instead of hand-rolled inside every handler. Two breaking changes ride with it: the `IHttpAdapter`
signatures widen to sync-or-async, and the Node adapter now lets `@hono/node-server` install its own
`Request`/`Response` globals. Under this project's [versioning](docs/versioning.md) a `0.x` minor is
what carries breaking changes.

### Breaking changes

- **BREAKING — common, runtime** — `IHttpAdapter` accepts and returns sync-or-async: `setHandler`
  takes `(request: IRequest) => IResponse | Promise<IResponse>` and `fetch` returns
  `Response | Promise<Response>`; an out-of-repo adapter widens its signatures and branches on
  promise-ness with `isPromiseLike`, not `instanceof Promise`.
- **BREAKING — runtime** — On Node, `@hono/node-server` now installs its own `Request`/`Response` as
  globals (its own default), so applications depending on `globalThis.Response` being undici's
  specific implementation are affected; Deno, Bun and Workers are untouched.

### Added

- **common** — New `isPromiseLike(value)`: a duck-typed thenable test that answers `true` for the
  cross-realm and userland promises `instanceof Promise` misses; the kernel and all four HTTP
  adapters use it to decide whether a handler result needed awaiting.
- **common** — The ingress behaviour contract: `IngressKind`, immutable `IngressContext`,
  `IIngressBehavior`, structural `BehaviorLike`, the shared `composeBehaviorChain`, and
  `WebSocketUpgradeGuard`/`WebSocketGuardDecision` for route-scoped upgrade decisions.
- **websocket-plugin** — Declarative `routes`, `behaviors` and per-route upgrade guards; when a
  behaviour chain is configured, frame dispatch is promise-mediated, without behaviours it remains
  the original direct synchronous invoke.
- **queue-plugin** — Declarative `processors` and `behaviors`; behaviour errors preserve the
  existing retry, `onFailed` and final dead-letter handling.
- **scheduler-plugin** — Declarative `jobs` and `behaviors`; the chain runs inside the distributed
  lock, so a replica that loses the lock runs neither behaviours nor the handler.
- **messaging-plugin** — Declarative `subscriptions` and `behaviors` on every broker arm; the chain
  wraps subscribe handlers only — `respond()` remains unwrapped because its handler returns a
  result.

### Changed

- **kernel** — Route matching got faster and `params` may now be a shared frozen object: a route
  with no path parameters receives one shared, frozen `params` record; mutating it — never
  supported, since `IRequestContext.params` is `Readonly` — now throws in strict mode.
- **cqrs-plugin** — Its private composer is removed in favor of `common`'s shared composer; CQRS
  behavior and public surface are unchanged.

### Fixed

- **runtime** — Two committed comments described behaviour the code did not have: the request
  `Headers` copy normalizes writability rather than providing immutability, and the upgrade-body
  refusal no longer claims the mapping disturbed the body via `arrayBuffer()`.
- **queue-plugin, scheduler-plugin, messaging-plugin** — When a `behaviors` arm carries a factory,
  dispatch is held until `onInit` has resolved the whole chain, so a handler can no longer run
  against an incomplete chain; the gate covers imperative registrations too, and the WebSocket arm
  needs none.
- **kernel** — `onClose` hooks now all run even when an earlier one rejects, with the failures
  surfaced afterwards — a lone failure rethrown as itself, several as an `AggregateError`; the M50
  `onStopping` defect had a second place.
- **queue-plugin** — `QueuePlugin({ processors })` registers in declared order when the array
  contains a factory: `process()` is last-wins on a job name, and registering every instance before
  every factory reversed a replacement.
- **queue-plugin, scheduler-plugin, messaging-plugin, websocket-plugin** — `next()` now always
  returns a promise, including when a downstream behaviour throws synchronously, so an outer
  behaviour can recover with `next().catch(...)`; mixed instance and factory entries run in the
  exact configured order, and a failed factory resolution closes resources registered before startup
  failed.

### Performance

The request path was rebuilt around two principles: allocate nothing a route did not ask for, and
never enter the microtask queue when the answer is already known. Bare `/json` on Node went from
41,437 to ~100,000 rps — from roughly 34% to ~90% of the bare Hono router the framework is built on
— and with three middleware registered Setu-TS runs at 132% of Hono. Every change below except the
global-objects one is runtime-agnostic, so Deno and Bun benefit too: Deno goes from 62,637 to
160,130 rps (2.56x, ~85% of Hono on Deno) and Bun runs at ~77% of Hono — neither needs the
global-objects change, since `Deno.serve` and `Bun.serve` take a real `Response` natively.

- **Request bodies are read lazily and memoized.** A `GET`/`HEAD` carrying neither `content-length`
  nor `transfer-encoding` resolves to a shared empty buffer without touching the native request, and
  an ordinary WebSocket upgrade now reaches the handshake with its raw `Request` undisturbed — the
  hazard M46 had to intercept inside the adapter.
- **Cold request-context members are lazy.** `id`, `services`, `state`, `query` and `signal`
  materialize on first access; `RequestContext` is a class, so every request shares one hidden
  class.
- **The framework's own layers no longer force `async`.** The application's request handler and all
  four adapters' fetch handlers return synchronously when nothing needed awaiting, as does Bun's
  `Bun.serve` callback; lifecycle hooks and global middleware still take the unchanged async path.
- **Route matching answers a single candidate without allocating.** The route entry rides on the
  handler the router already returns, replacing a `${method} ${path}` key and a `Map` lookup;
  `decodeURIComponent` is skipped for values containing no `%`.
- **One URL parse per request instead of two, and often zero.** Route dispatch reuses the path the
  mapping already resolved, extracted by slicing rather than constructing a `URL`, falling back to
  `URL` on the only inputs it rewrites; routing semantics are unchanged — `/foo/../admin` still
  resolves to `/admin`.

## [0.2.0] — 2026-09-02

The version scheme drops the `alpha` label: every release up to `0.1.0-alpha.10` carried a
prerelease suffix that JSR never tags `latest`, while under semver major version zero already is the
"anything may change" signal. The promise is unchanged — the public API is still not stable,
breaking changes still ship in minor bumps, and 1.0 remains gated on Milestone 40 — but a caret
range now works the way readers expect: `^0.2.0` resolves, absorbs patches, and stops before the
next breaking release (see [Versioning](docs/versioning.md)). This release is not a no-op: it
carries every change listed below, including breaking ones — read the Changed section before
upgrading.

### Added

- **database-plugin** — New `type: 'bigtable'` arm over `npm:@google-cloud/bigtable@^6`, with
  `BigtableAdapter` exported for the `'custom'` arm: a per-entity `tables` mapping composes the row
  key (`rowKey: { fields, separator?, prefix? }`), with `'tagged'` value encoding by default.
- **database-plugin** — A Bigtable key field's type is not part of the row key — the key is bytes,
  and a numeric field renders as its decimal text — so choose one type per key field, and zero-pad a
  numeric one whose lexicographic order matters.
- **database-plugin** — Bigtable pagination is a start-key cursor bounded by `maxPageFetches`;
  transactions cover one row — a second row key refuses with `BigtableTransactionScopeError` — and
  `orderBy` is honoured only as the full key ascending; a non-key sort, descending, a non-zero
  `offset` and `rawQuery` are refused by name.
- **database-plugin** — New `type: 'cosmos'` arm over `npm:@azure/cosmos@^4`, with `CosmosAdapter`
  exported for the `'custom'` arm: the per-entity `containers` mapping names container, primary key
  and partition key, every `NormalizedQuery` member is translated natively, and `rawQuery` is
  refused by name.
- **database-plugin** — Cosmos transactions are a deferred batch, atomic within one container and
  partition-key value, capped at 100 operations (`CosmosTransactionScopeError` at the bound);
  pagination uses the portable keyset cursor, so each paged container needs a composite index on a
  real account. Cosmos DB's MongoDB API needs no new arm, unverified against a live account.
- **sdk** — `createSseClient` consumes authenticated SSE streams with frame parsing, `Last-Event-ID`
  resumption, bounded reconnects and abort teardown; `createRealtimeClient` filters and replies to
  the WebSocket heartbeat, re-joins rooms and reconnects with bounded backoff; `setu generate sse`
  and `setu generate ws-route` provide matching starting points — the React hook only where both
  React Router and the SDK are configured.
- **sdk** — The generated controller barrel now passes the service registry to each registrar, so
  `registerGeneratedRoutes` takes an optional second parameter; a generated SSE controller resolves
  `CAPABILITIES.SSE` from it and throws by name until the call passes `app.services`.
- **decorator-plugin** — New `@Module({ controllers, providers, imports })` and
  `DecoratorPlugin({ modules })`: activated modules flatten imports depth-first, register providers
  before controllers, deduplicate diamonds and cycles, and warn when a class lacks module metadata;
  a service with required constructor parameters refuses startup without explicit `@Inject(...)`
  tokens.
- **cli** — The default `rest` template now includes a functional greeting controller and service
  registered through the same seam barrels `setu generate` maintains.
- **common** — Keyset cursor pagination: optional `IDataSource.findPage?(query)` returns
  `{ rows, nextCursor }`, and `NormalizedQuery.cursor` carries the incoming position; when it is
  absent the repository refuses by name. Implemented on all five shipped adapters; a query carrying
  both a non-zero `offset` and a `cursor` is refused.
- **common** — New `EntityKey`, `PageResult`, `CursorPayload`, `CursorValue` and the pure
  `encodeCursor`/`decodeCursor`/`keysetPredicate`/`sortFingerprint`/`mintNextCursor` codec — in
  `common` because `cloudflare-plugin` needs the identical encoding and a plugin may not import
  another plugin.
- **common** — `keysetPredicate` always appends the resolved key columns — measured against live
  PostgreSQL and MongoDB, a keyset walk omitting the tiebreaker returned four of six rows while
  reporting success.
- **database-plugin** — Composite primary keys: `D1EntityMapping.primaryKey` and
  `MongoEntityMapping.primaryKey` accept a column list, `MongoEntityMapping.idType` gains
  `'compound'` (a subdocument `_id` built in the declared column order), and
  `PrismaAdapterOptions.entities` and `DrizzleAdapterOptions.entities` carry per-entity key
  configuration; a Prisma model declaring a named `@@id` must set `compositeKeyName`.
- **database-plugin** — New `UnsupportedQueryFeatureError` for a query feature the active adapter
  cannot serve; `cloudflare-plugin` continues to refuse with `CloudflareUnsupportedError`.
- **openapi-plugin** — New `SchemaIo` export: `ZodToOpenApi.transform(schema, io?)` takes it as an
  optional second argument (default `'output'`), so an existing single-argument call is unchanged.
- **database-plugin** — New native MongoDB backend:
  `DatabasePlugin({ type: 'mongodb', options: { url } })` provides repositories over the lazy-loaded
  driver, with `_id` mapping, ObjectId-aware injected clients, query translation and session
  transactions; `MongoAdapterOptions` is a union of an injected `client` or `url`, and
  `MongoAdapterOptionsBase` names the shared half.
- **database-plugin** — New native DynamoDB backend: `DatabasePlugin({ type: 'dynamodb', options })`
  provides repositories over AWS SDK v3, with partition-and-sort-key mapping, GSI access-path
  selection, conditional `create`/`update` guards, deferred transactions and `dateAttributes`
  declaring each `Date` encoding (`'iso' | 'epochMs'`); non-key `orderBy` and non-zero `offset` are
  refused by name, and `DynamoAdapterOptions` is a union of an injected `client` or a lazy import.
- **Tooling** — New `check:docs` executable prose-assertion gate: marked Markdown tables are
  evaluated in a permission-denied Deno subprocess, including `.roo` rules, so false
  language-semantics claims fail CI instead of remaining unchecked prose.

### Changed

- **Tooling** — The version scheme drops the prerelease suffix: a bare
  `deno add jsr:@setu-ts/kernel` now resolves, because JSR points `latest` at a normal release, and
  a `^0.2.0` range behaves conventionally. An application pinning an exact alpha version keeps
  working and is unaffected until it chooses to move.
- **cli** — Breaking: `setu generate module` now emits `<name>.module.ts`, and the managed barrel
  exports `MODULES`, which `setu.config.ts` passes through `DecoratorPlugin({ modules })` instead of
  controller/service arrays; add `@Module({ controllers, providers })` to each legacy directory (or
  delete and regenerate it), then pass `modules: [...MODULES]`.
- **common** (M79) — Breaking for implementors: `IDataSource.findById`/`update`/`delete` take
  `EntityKey`, not `string | number`, so an out-of-repo adapter widens the parameter — a join table
  or a tenant-scoped table can finally be addressed through a repository.
- **common** (M79) — Breaking for implementors: `FilterComparison.field` accepts
  `string | readonly string[]` — an array is a nested document path — so code reading `filter.field`
  as `string` must handle both; a dotted string is deliberately not a path.
- **common** (M79) — Breaking for implementors: the ordered-comparison arm (`gt`/`gte`/`lt`/`lte`)
  accepts `Date`, required for keyset pagination over a timestamp column; `IRepository`'s key type
  parameter is now constrained to `EntityKey`.
- **database-plugin** (M79) — `IRepository` gains a required
  `findPage(options): Promise<Page<Entity>>` member: a class implementing `IRepository` without
  extending `BaseRepository` must implement it, while the optional `IDataSource.findPage?` is a
  different type ([upgrade step](docs/upgrading.md#add-findpage-to-a-hand-written-irepository)).

### Fixed

- **database-plugin** — The Prisma test fixture evaluated `NOT` as its inverse: `NOT: [A, B]` now
  negates each condition and ANDs them, measured against real Prisma on live PostgreSQL.
  Fixture-only; no `src` behaviour changes.
- **database-plugin** — A memory-adapter transaction now reads back its own mutations: a row created
  then updated reads its new values, and a created row then deleted no longer stays visible.
- **common** — `decodeCursor` refuses two further malformed tokens: validation now runs once, on the
  raw token, against the base64url alphabet, with padding accepted only as a trailing run of at most
  two `=`.
- **database-plugin** — `findPage` on the memory adapter now applies the caller's `where`: it
  applied the cursor predicate and `filter` but not `where`, so a page scoped by tenant, owner or
  role returned rows outside the criteria.
- **database-plugin** — A memory-adapter transaction no longer hides rows its delete never targeted:
  the overlay key is now type-tagged and length-prefixed, so a string `'42'` and a number `42` can
  no longer collide.
- **common** — `encodeCursor` now validates on its public path: a non-finite number is no longer
  serialized as `null` and refused only on the next decode, and an invalid `Date` no longer throws a
  bare `RangeError`.
- **common** — `decodeCursor` no longer accepts a token with junk appended: non-alphabet characters
  are refused instead of skipped, so two different strings no longer decode to one payload.
- **cli** — A `--transport grpc` workspace can now add a `full-stack` member without disabling form
  CSRF: the CLI mounts `GrpcPlugin` at `/grpc` and emits a form-CSRF exclusion for that protocol
  prefix; `CsrfFormOptions.exclude` also exempts explicit paths or regular expressions.
- **database-plugin** — Prisma's `findById` and `update` now reject on a malformed composite key
  instead of throwing synchronously, like `delete` already did.
- **database-plugin** — A multi-column `orderBy` now works on Prisma 7: the adapter always emits an
  array of single-key objects, where it emitted one multi-key object Prisma 7 rejects.
- **database-plugin** — `SqlJsonDialect` is now exported, so `DrizzleAdapterOptions.dialect`'s own
  type is nameable by a consumer — the defect M52c found on `NormalizedQuery` reaching a published
  `DataSource` signature.
- **database-plugin** — A nested JSON path filter now translates on Drizzle per dialect — PostgreSQL
  `#>>`, MySQL `JSON_UNQUOTE(JSON_EXTRACT(…))`, SQLite `json_extract` — with a new `dialect` option
  for when detection cannot name it; `in` expands to an `OR` of equality legs, and on Prisma
  `contains` maps to `string_contains`.
- **database-plugin** — A Mongo query naming the primary key no longer discards every other member
  of `where` and `orderBy`: the key column is renamed in place rather than replacing the whole
  object.
- **database-plugin** — Prisma's scalar key path now addresses the resolved `keyColumns` instead of
  a hardcoded `id`; the default `['id']` keeps the pre-M79 shape byte-identical.
- **database-plugin** — Prisma's composite-key refusals now name the method that failed instead of
  always `findById`.
- **database-plugin** — Mongo no longer writes a partial compound `_id` when a key column is absent
  from the row — a document no `findById` could retrieve.
- **openapi-plugin** — A zod v4 REQUEST body is documented from the input side: `body`, `params`,
  `query` and `headers` keep defaults optional and `.transform()` fields no longer document as `{}`;
  `z.strictObject` keeps `additionalProperties: false` under either view, Zod v3 documents are
  unchanged, and a schema used on both sides gains a `NameInput` twin.

## [0.1.0-alpha.10] — 2026-08-28

**The decorator surface moves to the TC39 standard, and realtime grows up.** Every shipped decorator
was the legacy TypeScript form, which requires the `experimentalDecorators` compiler option Deno now
deprecates and warns on. Removing that option would not merely untype the parameter decorators — the
Stage 3 proposal has no parameter position at all, so they would stop parsing. The surface is
therefore migrated deliberately now rather than under time pressure later: parameter injection
becomes positional `@Params(...)`, constructor injection collapses onto the class-position
`@Inject(...)` list, and no compiler option is required anywhere any more. This is the one change in
this release an application must act on, and the migrations are worked through below.

The realtime story closes the two gaps a browser actually hits. A browser can send exactly one
credential over an `EventSource` request or a WebSocket constructor — a cookie — and neither
built-in strategy read one, so the two transports the framework offers for realtime could not
authenticate a browser at all. `AuthPluginOptions.session` now reads the session cookie through a
new headers-only session read, and an authenticated upgrade's principal reaches `onOpen`. Both
realtime registries also gained a non-mutating read: `room(name)` and `channel(name)` are
get-or-create, so a presence endpoint reporting `size` for a request-supplied name was registering
one entry per distinct name polled.

Traces now cross a broker and nest under the request that caused them. Every first-party messaging
broker writes `traceparent` on publish and reports the transport headers it read, and telemetry
spans run with their span active rather than arriving as detached roots — which changes exported
trace shape for anyone already exporting.

Nothing else here requires an application change unless it is named **Breaking** below.

### Added

- **Broker trace propagation (M75).** `@setu-ts/common` now provides the W3C trace-context codec and
  header-name constants. When telemetry is registered, every first-party messaging broker writes
  `traceparent` on publish and exposes delivered transport headers; the messaging plugin creates
  producer/consumer spans around that path. `MessagingPlugin({ tracing: false })` opts out.

- **`@setu-ts/common`: a headers-only session read and the authenticated-principal bridge for
  WebSocket upgrades.** `ISessionService.fromHeaders(headers)` opens a session from a `Headers`
  object alone — the read for non-HTTP entry points (a WebSocket `onOpen` handler, an auth strategy
  reading a cookie) that have no request context to commit onto — and returns a new read-only
  `SessionView` (`{ id, data }`) or `null`. It runs the same envelope-open, snapshot-parse, and
  store-read path as the load behind `from(ctx)`, so it inherits real revocation on the store
  strategy, but it never commits and never writes. `WebSocketConnectionContext` gains an optional
  `user?: IPrincipal` — the principal that authenticated the upgrade, omitted when it was anonymous
  — and `IWebSocketService.routeUpgrade` gains an optional second parameter
  (`principal?: IPrincipal`) that carries it. Both additions are optional members, so existing
  implementors and consumers compile unchanged.
- **`@setu-ts/auth-plugin`: a cookie-backed `SessionStrategy` and a caller-supplied strategy
  hatch.** `AuthPluginOptions.session` takes a `SessionAuthOptions` whose single required member,
  `toPrincipal(view)`, maps the opened `SessionView` to the principal it carries (returning `null`
  continues the chain). When present, the plugin appends an internal `SessionStrategy` — the
  strategy that reads the session cookie through `ISessionService.fromHeaders` — after the API-key
  strategy, and requires the `session` capability (`SessionPlugin`) to be registered, or
  `register()` throws naming both plugins. `AuthPluginOptions.strategies` accepts caller-supplied
  `IAuthStrategy`s, appended after every built-in in declaration order; a `name` colliding with any
  other strategy in the assembled chain throws at `register()`. The assembled order is fixed — **jwt
  → api-key → session → caller-supplied** — and the first non-null principal wins. This closes X3-5:
  a browser can now authenticate over `EventSource` and a WebSocket upgrade, the two transports that
  can send only a cookie.
- **`@setu-ts/session-plugin`, `@setu-ts/kernel`, and `@setu-ts/websocket-plugin`: the bridge wired
  end to end.** `SessionService` implements `fromHeaders`; the kernel's terminal handler passes
  `ctx.request.user` to `routeUpgrade`; and `WebSocketService` threads that principal into
  `buildContext`, so `onOpen`'s `context.user` is the authenticated peer. No adapter change is
  needed: since M70a `routeUpgrade` is the only live upgrade-routing path on every runtime.
- **Declared dependency-compatibility ranges, and a reproducibility artifact on every release.** The
  Zod-facing packages now state the ranges they are tested against rather than leaving them to be
  inferred: `@setu-ts/validation-plugin`, `@setu-ts/openapi-plugin` and `@setu-ts/decorator-plugin`
  support **zod v3 (`>=3.24.0 <4`) and zod v4 (`>=4.4.0 <5`)**, and `deno task check:compat`
  exercises each declared major independently — no package imports zod, so an application may use
  either major, or both in one process. `@setu-ts/database-plugin` records its tested Drizzle
  baseline (`0.45.2`) and its Prisma v7 integration as the current claims, with wider ranges pending
  the work that would make them tested rather than guessed. Separately, every GitHub Release now
  carries a `resolved-set.json` asset wrapping the committed `deno.lock` under the release version —
  exact transitive versions and integrity hashes, so the tagged framework tree rebuilds against the
  reviewed resolution — and a weekly **Dependency drift** workflow re-resolves every workspace range
  into a fresh lockfile, runs the gates against it, and files one issue naming each committed→fresh
  change. It never modifies `deno.lock` and cannot block a pull request or a release.

### Changed

- **Telemetry spans now nest.** Real OTel `withSpan` callbacks run with their span active using an
  async-local context manager (unless `contextPropagation: false`), so work initiated in a request
  becomes a child of its request span rather than a detached root. **This changes exported trace
  shape for every application already using `exporter: 'otlp'` or `'console'`:** spans that arrived
  as separate roots now arrive as one tree, so dashboards or alerts keyed on root-span counts will
  see fewer roots and deeper traces. Nothing needs changing to adopt it; set
  `TelemetryPlugin({ contextPropagation: false })` to keep the previous flat shape. Activation needs
  `npm:@opentelemetry/context-async-hooks`; when that package is absent, or the runtime supplies no
  async-context store, the plugin logs one `warn` and degrades to the previous behaviour rather than
  failing startup.

- **`traceparent` parsing is stricter.** The codec promoted to `@setu-ts/common` rejects two inputs
  the telemetry plugin's private copy accepted: an UPPERCASE-hex header (the previous regex carried
  the `i` flag, while W3C Trace Context defines the value as lowercase hex), and an all-zero trace
  or span id, which is not a valid parent. Both now yield "no extractable parent", so a request from
  a non-conformant upstream starts a new trace instead of continuing an invalid one.

- **`MessageMetadata.headers` is now populated by every first-party broker.** It was already read by
  the RabbitMQ and Kafka brokers and omitted entirely by the memory, Redis Streams, Pub/Sub and
  Service Bus brokers; all seven now report the transport headers they read, and `{}` — not
  `undefined` — when the transport carried none. **A consumer that branches on the member's presence
  changes behaviour:** `if (metadata.headers)` was falsy on those four brokers and is now truthy.
  Test emptiness instead (`Object.keys(metadata.headers ?? {}).length === 0`).
- **BREAKING — `@setu-ts/decorator-plugin`: the decorator surface moves to TC39 standard decorators,
  and the legacy form is removed.** Every shipped decorator was a legacy TypeScript decorator, which
  requires the `experimentalDecorators` compiler option. Deno deprecates that option and warns on
  every `check` and `lint` run, and its removal would not merely untype the parameter decorators —
  it would make them **unparseable**, because the Stage 3 proposal has no parameter position at all.
  The surface is therefore migrated deliberately now rather than under time pressure later.

  **No compiler option is required any more in the framework's own declaration sites.**
  `experimentalDecorators` is removed from all eight declaration sites — the `decorator-plugin`,
  `openapi-plugin` and `rest-starter` manifests, `apps/di-decorators`, the guide-snippet fixture,
  both CLI template stamps, and the generated Node `tsconfig.json`. Do not add it back — and remove
  only that key: Deno applies its own defaults to every option a manifest does not specify, so
  declaring one option leaves the others alone (measured on Deno 2.9.6). A project needing no
  compiler option at all should declare none. **If your project's own manifest still declares
  `experimentalDecorators` — for example a `deno.json` the alpha.8 CLI emitted — remove that key:**
  a migrated project that keeps it still compiles its decorators under the legacy semantics and
  fails `deno check` with `TS1238`/`TS1241` on every decorated member, errors that point at the
  decorators rather than the option. The full reader-side step is in
  [docs/upgrading.md](docs/upgrading.md).

  **Parameter decorators become positional sources inside `@Params(...)`.** `@Body`, `@Query`,
  `@Param`, `@Header`, `@Cookie`, `@CurrentUser` and `@Ctx` keep their names but change kind, from
  parameter decorator to source descriptor. Each stale call site is a compile error rather than a
  silent behaviour change, because the returned value is no longer a decorator.

  ```typescript
  // Before
  @Get('/:id')
  show(@Param('id') id: string, @Ctx() ctx: IRequestContext) {}

  // After — sources listed in argument order
  @Get('/:id')
  @Params(Param('id'), Ctx())
  show(id: string, ctx: IRequestContext) {}
  ```

  The declaration is now **type-checked against the handler's own signature**, which the legacy form
  never was: a source whose value type disagrees with the parameter it binds fails `deno check`.

  **`createParameterDecorator(name, metadata?)` is replaced by `Custom(name, metadata?)`**, used
  inside `@Params`. Resolvers registered with `registerParameterResolver` are unchanged.

  ```typescript
  // Before
  export const TenantId = () => createParameterDecorator('tenant-id');
  async list(@TenantId() tenantId: unknown) {}

  // After
  export const TenantId = () => Custom<string | undefined>('tenant-id');
  @Params(TenantId())
  async list(tenantId: string | undefined) {}
  ```

  **Constructor injection collapses onto the class-position `@Inject(...)` list**, which already
  shipped and is no longer deprecated; the parameter position is removed. `@Optional()` changes kind
  the same way, becoming `Optional(token)` used inside that list.

  ```typescript
  // Before
  @Injectable()
  class Repo {
    constructor(
      @Inject('database') private db: Db,
      @Optional() @Inject('cache') private cache?: ICacheStore,
    ) {}
  }

  // After — one entry per constructor argument, in argument order
  @Injectable()
  @Inject('database', Optional('cache'))
  class Repo {
    constructor(
      private db: Db,
      private cache?: ICacheStore,
    ) {}
  }
  ```

  Two startup refusals disappear with the form that caused them, because no input can reach them any
  more: "declares both `@Inject` forms" and "parameter N has no `@Inject` token". The
  `MetadataStore.mergeCtorParam` and `MetadataStore.ctorInject` methods are removed with them — a
  class-position list is positional and cannot have gaps, so `services.inject` is the one place a
  token list lives. A list shorter than the constructor simply leaves the trailing arguments
  `undefined`.

  **One `IMetadataStore` read narrows.** A standard member decorator never receives the constructor,
  so it records onto `context.metadata` and the store replays those writes when the class is read by
  target. A carrier holds no reference back to its class, so the target-less reads — the
  `controllers`/`services`/`routes` getters and `getCustomDecorators()` — cannot replay: a class
  carrying member decorators and NO class decorator is absent from them until something reads it by
  target, where the legacy form recorded it eagerly. Every class the plugin registers carries
  `@Controller` or `@Injectable`, and a class decorator flushes eagerly, so this is confined to a
  class the plugin never registers either.

  **New exports:** `Params`, `Custom`, `Optional` (new kind), `ParamSource`, `SourceValues`,
  `InjectToken`, `OptionalToken`, and the three decorator-kind types `SetuClassDecorator`,
  `SetuMethodDecorator`, `SetuClassOrMethodDecorator`.

  **Generated projects change shape.** `setu generate controller` and `setu generate module` emit
  `@Params(...)` and the class-position `@Inject`, and no scaffolded project stamps a decorator
  compiler option. A project generated before this release keeps working only until it is
  regenerated; migrate its decorated sources with the transformations above.

  **Node is unaffected in requirement but not in reason.** A generated Node project still runs
  through `tsx`, because V8 has not shipped decorators — measured on Node v24, both `node` and
  `node --experimental-strip-types` answer a **standard** decorator with
  `SyntaxError: Invalid or unexpected token`. Its `tsconfig.json` no longer sets any decorator
  option.

- **`@setu-ts/common`: `ISessionService.fromHeaders` is a REQUIRED member.** Callers are unaffected
  — the addition is source-compatible for every consumer. But an application that implements
  `ISessionService` itself (not the framework's `SessionService`) now fails to type-check until it
  adds `fromHeaders(headers: Headers): Promise<SessionView | null>`. It is required rather than
  optional because a strategy in another package must call it without a capability-shaped guard, and
  the framework's `SessionService` is the only in-repo implementor (the M51b
  `IGraphqlService.subscribe` precedent). Migration: add the member to your implementation; the
  contract is read-only — it must open the session from the supplied headers, return `null` for
  every condition the load path treats as "no usable session" (absent cookie, unopenable envelope,
  unparseable snapshot, absolute expiry or idle timeout passed, or a gone store entry), and never
  commit, advance the `seen` stamp, or write.
- **A non-mutating read on both realtime registries: `IWebSocketService.peek(name)` and
  `ISseService.peek(name)`** (M74, X3-8). `room(name)` and `channel(name)` are get-or-create, so a
  presence or dashboard endpoint reporting `size` for a name taken from a request registered one
  entry per distinct name polled — measured at 3 → 53 rooms across 50 read-only requests, with
  nothing to reclaim them until an unrelated socket disconnected. `peek` returns the room or channel
  when one exists and `undefined` otherwise, registering nothing:

  ```typescript
  const present = ws.peek(`board:${boardId}`)?.size ?? 0;
  ```

  This is **breaking for anyone implementing either service contract outside this repository**:
  `peek` is a required member, not an optional one, because an optional `peek?` returning
  `undefined` cannot distinguish "no such room" from "this implementation does not offer the read".
  Add a lookup that does not create; both first-party services delegate to a single map read.
  Consumers are unaffected.

- **`ISseService.channelCount`** (M74) — the counterpart to `IWebSocketService.roomCount`, reported
  by the `sse` health indicator as `channels`. Nothing reclaims a channel, so the value only rises
  for the life of a running application — a climbing value is the signal that channel names are
  being derived from unbounded input. Shutdown discards every channel and resets it to zero.
  **Breaking for an out-of-repo implementor of `ISseService`** in the same way `peek` is: add a
  getter returning the registry size. The health payload gains a field, which is additive for
  consumers.

- **`JsonValue` in `@setu-ts/common`** (M74) — a recursive JSON-safe value type. Its object arm
  admits `undefined` deliberately, because `JSON.stringify` drops such a property rather than
  failing, so an optional field still assigns.

- **`SseMessage.data` is narrowed to `JsonValue`** (M74, X3-8). **Breaking.** The member was
  `string | number | boolean | null | readonly unknown[] | Record<string, unknown>`, whose last two
  arms admitted values `JSON.stringify` cannot represent — while `PUBLIC_API.md` claimed the member
  "accepts any JSON-serializable value". It now does. What this rejects, and what to do instead:

  - **A `bigint` anywhere in the payload** (`{ balance: 10n }`, `[10n]`). `JSON.stringify` throws on
    it, and the throw surfaced differently depending on configuration: `conn.send` threw to the
    caller, `channel.publish` with no backplane delivered to nobody and reported nothing, and
    `channel.publish` with a backplane threw synchronously. Convert the value first —
    `{ balance: String(balance) }`.
  - **A function or symbol value.** `JSON.stringify` silently drops the key, so the data never
    arrived. Remove it from the payload.
  - **An `interface` that extends `Record<string, unknown>`** to satisfy the old object arm. Change
    it to `extends Record<string, JsonValue | undefined>`. A named `interface` still does not assign
    without an index signature — TypeScript grants implicit ones only to object-literal types, which
    was equally true before this change — so a `type` alias remains the simpler option.

  A property written `T | undefined` is unaffected. A **circular structure** still throws at
  runtime; no type can express acyclicity.

- **`@setu-ts/openapi-plugin`: an unrepresentable schema node is now REPORTED instead of silently
  emitting `{}`.** A type zod cannot represent in JSON Schema (`z.date()`, `z.bigint()`, …) still
  degrades to an empty schema — never a throw — but the operation owning it now carries a
  machine-readable vendor extension naming the route:
  `"x-setu-unrepresentable": [{ "at": "<operationId>", "reason": "…" }]`. The extension is absent
  when every schema is representable, so valid documents are unchanged.

### Fixed

- **`@setu-ts/messaging-plugin`: a transport header whose bytes are not valid UTF-8 is dropped
  rather than decoded to replacement characters.** The normalizer decoded byte values with a lenient
  `TextDecoder`, which substitutes `U+FFFD` for malformed input — so a subscriber received a string
  the producer never sent, indistinguishable from a real value, while the module's own contract says
  a value with no faithful string form is dropped. Decoding is now fatal and a rejected value is
  omitted. The throw is caught inside the normalizer, which matters on the Kafka path: an escaping
  throw inside `eachMessage` prevents the offset commit and the record is redelivered indefinitely.
  Valid multi-byte UTF-8 is unaffected.

- **`@setu-ts/messaging-plugin`: `MessageMetadata.headers` could carry values that were not
  strings.** The member is declared `Readonly<Record<string, string>>` and is documented as
  populated by every first-party broker, but `RabbitMqBroker` and `ServiceBusBroker` reached it by
  assertion rather than conversion. An AMQP field table legitimately carries numbers, booleans,
  timestamps, byte arrays and nested tables, and the Service Bus SDK types application properties
  `number | boolean | string | Date | null`, so a subscriber reading `metadata.headers.x` could get
  a value of any of those types while the compiler promised a string. Both now normalize at the
  transport boundary through the same helper Kafka already used: a byte value is decoded as UTF-8, a
  number or boolean is stringified, a `Date` becomes ISO-8601, the first element of a repeated
  header is taken, and a value with no faithful string form is dropped rather than rendered as
  `[object Object]`. Kafka's private copy of that logic was deleted in favour of the shared helper.

- **`@setu-ts/messaging-plugin`: the Kafka producer put the entire message payload into Kafka
  transport headers.** `publish` passed the payload object itself as `headers` whenever it was
  non-null, so every field of every message was duplicated into the record's headers — and a
  non-string field is not a legal `IHeaders` value (`Buffer | string | (Buffer | string)[]`), so
  kafkajs had to coerce it. Only framework-owned headers are sent now. A consumer reading payload
  fields off `metadata.headers` was relying on the defect and must read them off the message.

- **`@setu-ts/messaging-plugin`: `metadata.headers` on the NATS broker exposed the client's private
  internals instead of the message headers.** The delivered `MsgHdrs` was cast to
  `Record<string, string>`; probed against real `npm:nats@2.x`, that yields `undefined` for every
  real key and `Object.keys` of `['_code', '_description', 'headers']`. Headers are now read through
  the object's own `keys()`/`get()`. `NatsOptions.headersFactory` supplies the `MsgHdrs` constructor
  when the connection is injected (a lazily-loaded module provides its own); with neither available
  the broker publishes without headers and reports it once.

- **Three committed docs still said WebSocket upgrades and gRPC requests bypass the middleware
  pipeline**, which M70a made false. `packages/websocket-plugin/README.md` claimed "the adapter
  therefore consults the plugin's upgrade router first", and the `ARCHITECTURE.md` package-diagram
  notes said the §10 pipeline "is likewise bypassed for upgrade requests, by design" and that RPC is
  "intercepted inside the HTTP adapter's `fetch` path". Since M70a the kernel's terminal handler
  decides both, after the pipeline has run and before route matching; the adapter stores the upgrade
  router without consulting it, and `setRpcHandler` is deprecated and consulted by nothing. Each
  correction now matches the canonical prose in `ARCHITECTURE.md` §10 and `PUBLIC_API.md`. Both
  documents were reachable by a reader deciding whether a guard protects a socket, which is exactly
  the question M70a exists to answer. Two further copies were found in `@setu-ts/common`'s own
  JSDoc, which jsr.io renders: `IHttpAdapter.setUpgradeRouter` said the handshake happens "when the
  pipeline does not short-circuit **and route matching returns no match**" — the pre-review ordering
  that M70a's code review inverted, because a catch-all was shadowing every upgrade — and
  `RpcFetchHandler` still described the adapter consulting it before mapping the request.
  `ARCHITECTURE.md` also claimed `grpc-plugin` depends on the `http-adapter` capability; it resolves
  no adapter at all since M70a. Documentation only — no behaviour, signature or export changed.

- **`@setu-ts/openapi-plugin` produced an EMPTY OpenAPI schema for every zod v4 schema.** Zod v4
  removed the private `_def.typeName` marker the transformer dispatched on, so every v4 schema fell
  through to `{}` and `/openapi.json` served `{"schema":{}}` for any route documented with one. Zod
  v4 schemas are now converted through `schema.toJSONSchema()` (draft 2020-12, adapted to OpenAPI
  3.1), with dedup, `$ref`/`components` extraction and recursive-schema hoisting working on both
  majors. Both zod v3 and v4 are supported; the plugin imports neither — detection is by duck-typing
  `toJSONSchema`. Zod v3 output is byte-identical.

## [0.1.0-alpha.9] — 2026-08-26

**A security release, and the closeout of the alpha.8 smoke programme.** Driving the published
packages through twelve exercises — real projects, real brokers, a real cluster — produced a
register of verified defects rather than a list of suspicions, and this release closes it. The five
that change what an application is exposed to are listed first: no middleware ran before a WebSocket
upgrade or a gRPC request, so a guard could not refuse either; a cached response crossed tenants; a
session minted under one tenant authenticated a write into another; an unhandled error returned the
failing SQL and its bound values to the caller; and feature flags had no tenant dimension at all.

The rest is what the register kept finding once it looked. Capabilities reported `up` with their
backends stopped, so a dead dependency triggered no restart and no rolling-deploy gate. The default
branch of an injectable seam was the one line no test ever ran, because every test injects — which
is how `@setu-ts/grpc-plugin` shipped unable to load on Node or Bun, and how the SDK's own default
transport died on a browser's first request. Generated artifacts compiled and were wired to nothing.
Database adapters reported success while doing something other than what their contract said.

Two contracts tightened as a result. The kernel's application registry seals after bootstrap and a
duplicate route is refused rather than silently overwriting — one of the two handlers used to become
permanently unreachable with no diagnostic. And `@setu-ts/common` gained the optional runtime seams
(`onSignal`, `onExit`) that let a generated entry point stop hard-coding the runtime it was
scaffolded for: one `main.ts` body now serves Deno, Node and Bun byte-identically.

Nothing here requires an application change unless it is named **Breaking** below.

### Security

- **The middleware pipeline now runs before every WebSocket upgrade and gRPC request** (M70a).
  `setUpgradeRouter` and `setRpcHandler` were consulted inside the HTTP adapter _before_ the request
  was mapped and entered the pipeline, so **no middleware applied to either**: an unauthenticated
  WebSocket could write through a guarded endpoint, an unauthenticated gRPC client could read and
  write through one, metrics and security headers were absent on both, and RPC kept answering `200`
  through a shutdown drain while ordinary paths answered `503`. Every inbound request now runs the
  pipeline first; the handshake or RPC dispatch happens only in the kernel's terminal handler, after
  the pipeline declines to short-circuit, and **before** route matching so an application catch-all
  cannot shadow either. No application change is required. Note that an **accepted** upgrade is
  answered by the runtime's own `101`, which does not carry response headers a middleware wrote on
  `ctx.response`; the pipeline still runs, so a guard can refuse, and a refused upgrade is an
  ordinary HTTP response carrying everything.

- **A tenant is no longer served another tenant's cached response** (M70b, X4-1). `cacheMiddleware`
  keyed on `method:url` alone, and the `cache: { prefix: true }` isolation the multi-tenancy plugin
  advertised was a string **no package read** — so with one route cached, whichever tenant missed
  first populated the entry and every other tenant was served its body, with `X-Cache: HIT`. The key
  now composes a length-prefixed tenant segment, read from the committed `ctx.request.tenant`,
  around the default **and** any custom `key` function. An application with no tenancy resolves no
  tenant and keeps byte-identical keys.
- **A session is now bound to the tenant it was minted under** (M70b, X4-3). Tenancy resolves at
  priority 40 and the session loads at 260, and neither consulted the other, so an `acme` session
  authenticated a **write into `globex`** — CSRF token included, because that token lives in the
  session that crossed with it. The resolved tenant is now sealed into the session on commit and a
  mismatch is refused with `403` before the handler runs (`SessionPlugin({ tenantBinding })`,
  default `true`). Inert without tenancy: nothing is sealed, so nothing is compared.
- **An unhandled error no longer returns the failing SQL and its bound parameter values to the
  client** (M70b, X12-3). `errorHandler` — the middleware every CLI template emits — copied a raw
  error's `message` into the response, so an ordinary unique-constraint violation disclosed the
  schema, the table, every column, and every bound value to any caller who could reach the route.
  `maskInternalErrors` (new, default `true`) replaces that message with the status title; the logger
  still receives the real error first. See **Changed** for the compatibility note.
- **Feature flags can be scoped to tenants** (M70b, X4-6). `FlagContext.tenantId` and
  `FlagDefinition.tenants` add a tenant restriction evaluated ahead of every other rule, so a user
  allowlist cannot cross a tenant boundary. `createFlagGuard` derives `tenantId` from
  `ctx.request.tenant`. Absent `tenants`, evaluation is unchanged.

### Added

- **`setu new --broker <name>` and `--queue <name>` select a standalone project's message broker and
  job queue at scaffold time** (M72). Values derive from the same transport registry the workspace
  `--transport` flag reads; the selected arm rewrites the template's `MessagingPlugin`/`QueuePlugin`
  wiring to an environment read, adds its connection variable to the generated dotenv pair, and
  emits a broker-only `docker/compose.yaml` so the scaffold can complete `app.start()`. Each flag is
  refused — never silently ignored — wherever it would be a no-op: Cloudflare Workers,
  starter-composed templates (`full-stack`; use `--template microservice` for a broker), templates
  registering no matching wiring, unknown or arm-less names, workspaces, and `generate app`. No
  existing flag's behaviour changes; a default scaffold is byte-identical.
- **`setu new` can ask for the choices it already accepts as flags** (M72). At an interactive
  terminal it prompts for runtime, template, broker and queue (standalone) or runtime and transport
  (workspace); every prompted value is expressible as a flag, so prompts are never a second
  configuration surface. Non-interactive by construction in three layers: `CliDependencies.ask` is
  optional and programmatic callers pass none; the executable supplies the terminal prompter only
  behind `Deno.stdin.isTerminal()`; Deno's own prompt returns `null` on a non-terminal. `--yes`
  (`-y`) takes every default and asks nothing. New exports: the `Prompter` and `PromptChoice` types;
  `createTerminalPrompter` stays internal.
- **Decorated validation schemas can be enforced without hand-wiring middleware** (M70n, E1/E2) —
  see **Changed** for the breaking default. `DecoratorPluginOptions.enforceSchemas` controls it, and
  `@Body()`/`@Query()`/`@Param()` read the VALIDATED value (transforms, defaults and coercions
  included) via the new `validatedStateKey(target)` helper exported from `@setu-ts/common` — the
  cross-package state-key wire format both plugins must agree on byte-for-byte, replacing two
  hardcoded literals. Presence-tested with `ctx.state.has`, so a validated `null` or `0` is
  honoured; falls back to the raw source when no validated value exists. `@Header`/`@Cookie`
  deliberately unchanged (case-insensitive header lookup; no cookies schema key).
- **`PasswordHasher.verify(stored, secret)` throws `MalformedPasswordHashError`** (M70n, X3-9) when
  `stored` is not a well-formed `pbkdf2$…` string, instead of returning `false`. Both parameters are
  plain strings, so a reversed call used to fail closed silently — every correct password answered
  `401 Invalid credentials` with nothing logged. Exported for `instanceof`; a genuinely wrong
  password still returns `false`.
- **`StoredAuditEntry` and `AuditQuery` exported from the audit-plugin barrel** (M70n, X4-7). They
  are the return and parameter types of every exported storage class's `query` member, which were
  previously unnameable by any consumer (the M52c `NormalizedQuery` class).
- **`SseMessage.data` accepts any JSON-serializable value** (M70n, X3-6):
  `string | number | boolean | null | readonly unknown[] | Record<string, unknown>`. The encoder
  already handled all of them; the type rejected what the implementation accepted, so named
  interfaces needed casts.
- **A process-local notice on `RealtimeBackplanePlugin`** (M70n, X3-4). Registering bare defaults to
  the single-process `'memory'` transport AND silenced the consumers' startup notices — worse than
  not registering it. The plugin now logs the notice itself at `register()` naming `'redis'`/
  `'messaging'`; `localNotice: false` suppresses it.
- **`ReactRouterPluginOptions.publicFiles`** (M70n, X5-5), default `true`: files Vite copies to the
  client build root (`public/robots.txt`, `favicon.ico`) are served with `must-revalidate` instead
  of answering an HTML 404 through the SSR catch-all. `false` restores prefix-only behaviour.
- **`FullStackStarterOptions.static`** (M70n, X5-9): a gated arm registering `StaticPlugin` — the
  browser-serving tier could not compose static files through configuration. Absent, the plugin list
  is unchanged.

- **The OpenAPI document is derived from validation middleware** (M70m, X11-5). A route carrying
  `validateBody(schema)` contributed **nothing** to the document, so the generated client for an
  API's only write took no argument and answered `400` against the live server, and every response
  was typed `void`. `@setu-ts/common` gains `VALIDATION_METADATA`, `RouteValidationMetadata`,
  `withValidationMetadata` and `validationMetadataOf` — the `RouteSecurityMetadata` mechanism
  applied to request shape — every `@setu-ts/validation-plugin` helper AND
  `IValidationService.middleware(...)` brand what they validate, and `@setu-ts/openapi-plugin` reads
  the brand to fill `requestBody` and `parameters`. **On by default**; a declared `schema` field
  still wins per field, and `OpenApiPlugin({ deriveRequestSchemas: false })` turns derivation off.
  That flag disables derivation ONLY — the owner exclusion, `operationId` format and schema
  deduplication changes below are unconditional, so it does not restore the previous document. See
  **Changed** for the compatibility note. A `cookies` brand derives nothing, with cause:
  `RouteSchema` has no `cookies` field and `@setu-ts/sdk` refuses an `in: 'cookie'` parameter, so
  emitting one would turn a working document into a codegen failure.
- **A derived route is documented as answering `400`** (M70m). The validation middleware genuinely
  answers it, and an operation carrying no `4XX` is flagged by every strict linter. Description
  only, no body schema — that shape depends on the validation plugin's configured `errorFormat`,
  which the generator cannot see. A route declaring its own `400` is left alone.
- **`OpenApiPlugin({ excludeOwners })`** (M70m, X11-8), defaulting to
  `['health-plugin', 'metrics-plugin']`. `/health`, `/live`, `/ready` and `/metrics` were documented
  by default, so every generated client shipped the application's operational surface. Exclusion is
  by `RouteInfo.owner` rather than by path because those paths are configuration — a static path
  list stops working the moment an endpoint is renamed. Pass `[]` to document them again. See
  **Changed** for the compatibility note — a regenerated client loses `getHealth` and friends.
- **The generated SDK client can be published to JSR** (M70m, X11-4). `createApi` had an inferred
  return type, which JSR rejects as a slow type — so a consumer had to hand-edit a file whose own
  header says "Do not edit manually", or lose `.d.ts` generation for their whole package. The
  generator now emits `export interface Api { … }` and `createApi(client): Api`, renameable with the
  new `OpenApiCodegenOptions.apiTypeName`.
- **Declared error responses are typed in the generated client** (M70m, X11-7). An operation
  declaring a non-2xx response now emits a `status`-discriminated union and an `is<Operation>Error`
  narrowing guard, so a document's 4xx schemas finally type something. `HttpClientError` is generic
  in its body (`HttpClientError<TBody = unknown>`), which is source-compatible: the bare name still
  means `HttpClientError<unknown>`.
- **`ZodToOpenApi` accepts an optional `onSchema` hook** (M70m), consulted at every node it
  transforms. Additive — `new ZodToOpenApi()` is unchanged — and it is what lets the document
  generator deduplicate a schema nested inside another.
- **`IStorage.put` takes object metadata** (M70k, X8-6). `put(path, data, options?)` accepts a new
  `PutObjectOptions` carrying `contentType` and `metadata`. Optional, so every existing two-argument
  call is unchanged. Without it every stored object was `application/octet-stream`, so a presigned
  URL — the entire point of the feature that produces one — downloaded the object instead of
  rendering it. S3, GCS, Azure Blob and Cloudflare R2 each record both on the object in their own
  spelling; the memory and local providers accept and do NOT persist them, documented per provider,
  because neither backend has anything that could read an attribute back.
- **`ProcessOptions.onFailed`** (M70k, X8-4). Invoked once when a job has exhausted its attempts,
  immediately before it is dead-lettered — the first programmatic notice that work was permanently
  abandoned. At the time, `IQueue` had neither `getJob` nor a dead-letter accessor. To find a dead
  job, applications had to open a Redis client. A callback that throws or rejects is reported and
  swallowed; the dead-letter still happens.
- **Queue metrics** (M70k, X8-4). With `@setu-ts/metrics-plugin` registered, the queue publishes
  `queue_jobs_total{name,outcome}` where `outcome` is `completed`, `retried` or `dead_lettered`.
  Absent the metrics capability no collector is built and behaviour is unchanged.
- **Per-name queue depths in the `queue` health payload** (M70k, X8-4). `data.queues` reports
  `{ ready, processing, dead }` per job name for the memory and Redis adapters — the durable view a
  per-process counter cannot give after a restart. OMITTED, never reported as zeros, on RabbitMQ and
  SQS: "this adapter cannot tell you" and "there is nothing there" are different answers.
- **`QueuePluginOptions.deadLetterTtlMs`** (M70k, X8-4). Bounds how long a dead-lettered job's
  payload is retained (Redis). Without it the jobs hash grows for the lifetime of the deployment;
  opt-in, because the retention exists for debugging. Configuring it MOVES a dead job's payload out
  of `queue:<name>:jobs` into `queue:<name>:dead:jobs`, and only that key and the dead set carry the
  expiry — the live hash holds every queued job's payload for that name, so expiring it would
  destroy work that is merely waiting. Retention is a bound, not a deadline: at least the TTL, and
  at most the TTL past the last dead-letter, because the sweep runs only when one arrives and the
  shared key carries a single deadline. It errs late deliberately — dropping a payload early would
  discard the debugging data the option exists to keep. The payload move is ordered before the
  dead-set insert so a concurrent dead-letter's sweep cannot delete a member whose payload has not
  been written and strand it beyond every later sweep.
- **`UploadMiddlewareOptions.maxBodyBytes`** (M70k, X8-3). An explicit ceiling on the request body
  the upload middleware will parse, default 50 MB.
- **`IWorkerHandle.onExit?` and `IWorkerHost.reportsExit?`** (M70k, X8-7). An optional worker-exit
  signal, implemented over `node:worker_threads`' `'exit'` on Node and Bun's non-standard `'close'`,
  and **omitted on Deno**, whose web `Worker` emits nothing at all when a worker ends itself.
  Absence means "this runtime cannot tell me a worker died", never "no worker has died".
- **`WorkerExitError`** (M70k, X8-7), exported from `@setu-ts/worker-pool-plugin` for `instanceof`
  handling. Distinct from `WorkerTaskError`, which carries an error the worker managed to report.
- **`QueueDepths`** is exported from `@setu-ts/queue-plugin`: it appears in the public signature of
  `MemoryQueue.depths` and `RedisQueue.depths`, and a type a consumer can see but cannot name is a
  defect (the M52c `NormalizedQuery` class).

- **Per-adapter option arms on `DatabasePluginOptions`** (M70j, D7). `MemoryDatabaseOptions`,
  `PrismaDatabaseOptions` and `DrizzleDatabaseOptions` join the exported `CustomDatabaseOptions`,
  and `BuiltInDatabaseOptions` becomes the union of the first three, keeping its published name.
  `PrismaAdapterOptions` and `DrizzleAdapterOptions` narrow `DatabaseAdapterOptions` for their arm.
  See **Changed** for the compile-time requirement this introduces.

- **A request-scoped error responder seam in `@setu-ts/common`** (M70f).
  `respondWithError(ctx, { status, title, detail?, details? })` and the `IErrorResponder` /
  `ErrorResponseInit` / `ERROR_RESPONDER_STATE_KEY` types let a package that produces an error
  response — but may not import `@setu-ts/exceptions`, where every formatter lives — answer in the
  application's configured format. `errorHandler` publishes a responder (built from the formatter
  and content type it already resolved at factory time) into `ctx.state` before `next()`; every
  short-circuiting site in the kernel and in the storage, multi-tenancy, session, auth,
  http-security and feature-flags middleware now delegates to it, so one
  `errorHandler({ format: 'rfc9457' })` governs every error body those sites produce.
  `validation-plugin` is deliberately **not** part of the seam — it owns its own `errorFormat`
  option and formats validation failures itself — so an application configures the two together; the
  CLI templates and `rest-starter` now do (C3). `@setu-ts/common` also gains `serializeError` /
  `SerializedError`, a pure serializer that turns any thrown value into a plain object with a
  bounded `cause` chain.
- **`INotifier.sendSettled?` and `ChannelSendResult` in `@setu-ts/common`** (M70f, X8-12). An
  optional, non-throwing twin of `send` that reports one `{ channel, ok }` result per requested
  channel (a failure carrying its serialized error), so a caller behind a retrying queue can retry
  the one failing channel instead of re-sending the whole notification. `NotificationService`
  implements it; `send`'s `AggregateError` members now each **name their channel**
  (`"channel '<name>' failed"`), the original error riding on `cause`.
- **Reachability-aware health signals for six infrastructure plugins** (M70c). `messaging-plugin`,
  `realtime-backplane-plugin`, `storage-plugin`, `mail-plugin`, `queue-plugin`, and
  `service-discovery-plugin` now report a backend's _reachability_, not just its lifecycle. Each
  provider/broker/adapter gains an optional `isHealthy()` probe (a `PING`, a `HEAD`, a
  `GetQueueAttributes`, Consul's `/v1/status/leader`, a Kubernetes `limit=1` EndpointSlice LIST),
  and each plugin's indicator maps the two signals — `isReady()` (lifecycle) and `isHealthy()`
  (reachability) — to a status. A configured backend that is down is now `down` (or `degraded` for
  the backplane, whose local delivery still works) instead of `up`. An unprobeable provider honestly
  reports `data.reachable: 'unknown'` rather than claiming health.
- **`createCachedProbe(options)` and `CachedProbeOptions` in `@setu-ts/common`** (M70c). A small
  pure helper that wraps a reachability check in a cache so a health scrape does not become load
  against the backend: the outcome is cached for `ttlMs` (default 5000) measured on an injected
  **monotonic** clock, concurrent callers during one in-flight probe share a single probe call, and
  each probe is bounded by `timeoutMs` (default 2000) on an injected timer seam
  (`setTimer`/`clearTimer`, defaulting to the ambient ones) so a custom `IRuntimeServices`' timers
  are honoured rather than bypassed. A probe that rejects, throws, or exceeds its timeout resolves
  `false` — the returned function never rejects. Reporting _unprobeable_ is the caller's job, not
  the helper's: a port that implements no probe is what each plugin's indicator surfaces as
  `data.reachable: 'unknown'`.
- **`ReconnectSupervisor` in `messaging-plugin`** (M70c). A `drive`-mode broker (RabbitMQ — amqplib
  has no reconnection of its own) now re-establishes its connection on loss through a backoff-driven
  supervisor instead of failing open, re-asserting the exchange and replaying every active
  subscription. Retries are **unbounded** by design, with full-jitter exponential backoff capped at
  30s: an outage longer than any attempt cap is exactly the case that must still self-repair, and
  the health signal reports the fault throughout. A single connection loss opens exactly one attempt
  loop even when the client reports it through more than one event (amqplib emits `'error'` and then
  `'close'`). The broker exposes a `reachability()` that distinguishes "connected and answering"
  from "connected but the backend stopped answering".
- **`docs/health-indicators.md` and `test/health-indicator-audit.test.ts`** (M70c). A classification
  of every `ctx.health.register` site in the framework — `live-state`, `justified-literal`, or
  `configuration-literal` — enforced by a test that fails if a new (or moved) indicator is added
  unclassified. Five out-of-scope `configuration-literal` sites that hide a real backend are
  recorded in `smoke/DEFECTS.md` (H-70c-1…H-70c-5).
- **Worker pool metrics** (M45b). With `@setu-ts/metrics-plugin` registered,
  `@setu-ts/worker-pool-plugin` now publishes six Prometheus series, all labelled `task_module`:
  gauges `worker_pool_workers`, `worker_pool_busy_workers`, `worker_pool_queued_tasks`, and counters
  `worker_pool_tasks_completed_total`, `worker_pool_tasks_failed_total` and
  `worker_pool_tasks_rejected_total` (the last two also labelled `reason`). Pool saturation was
  previously answerable only by polling `/health` and diffing counts by hand. **Nothing is
  configured and nothing changes without the metrics plugin** — the instruments exist exactly when
  `CAPABILITIES.METRICS` does, there is no new plugin option, and no export was added. The gauges
  are written from the same snapshot the `worker-pool` health indicator reads, so the two surfaces
  cannot disagree, and no polling interval is armed. `..._failed_total` summed over `reason` equals
  the health payload's `failed`; `..._rejected_total` covers refusals that never became tasks
  (`queue_full`/`pool_closed`/`unavailable`), which the health payload cannot see at all.

- **`setu add <plugin>`** — installs a framework package into the current project, pinned to the
  version of the CLI that added it, and updates `deno.json` and `package.json` when a project
  carries both. Accepts a short name, the bare package name, or the full specifier (`setu add auth`,
  `setu add auth-plugin`, `setu add @setu-ts/auth-plugin`). It writes the manifest and reports
  `deno install --min-dep-age 0` rather than running it — on release day the pin is younger than
  Deno's dependency-age policy, so the flags need to be visible. Both places that used to say
  "install `@setu-ts/auth-plugin`" now name this command.
- **`IRuntimeServices.onSignal?(signal, handler)`** and the `RuntimeSignal` type in
  `@setu-ts/common`, implemented by the Node, Deno and Bun runtime adapters. Optional on the
  established `fs?` / `workers?` / `dns?` precedent: it is **omitted** on Cloudflare Workers (an
  isolate is evicted, never signalled) and on Deno for Windows (`addSignalListener('SIGTERM')`
  throws there), so a caller reads it with `?.` and gets a correct no-op rather than a crash.
- A generated project's `main.ts` now installs a graceful-shutdown handler through that seam, and
  **one body serves Deno, Node and Bun byte-identically**. It reaches no runtime-specific API at all
  — no `Deno.addSignalListener`, no `Deno.exit`, no `process.on`, no `Deno.build.os` check — so
  moving a project between runtimes no longer means rewriting its entry point.
- `setu generate migration` now emits a managed `src/migrations/index.ts` listing every migration in
  filename order and a project-local `src/migrations/run.ts` that applies them, run with
  `deno run -A src/migrations/run.ts` (add `--down` to reverse). The migration it wrote was
  previously an orphan that nothing imported and nothing could run.
- Every template emits a `test` task, so the `*.service.test.ts` that `setu generate module` writes
  is reachable at all — and on each target it emits a harness that target can actually execute.
  `@std/testing/bdd` reaches `Deno.test` internally, so the test it used to emit everywhere died on
  Bun with `ReferenceError: Deno is not defined` before a single assertion ran. Bun and Node now get
  `bun:test` and `node:test`, which are built in, so those two targets also stop declaring
  `@std/testing`/`@std/expect` — two dependencies that could only fail there.
- `setu generate` detects the target runtime from the project's own manifests instead of assuming
  Deno whenever `--runtime` is absent, which nobody passes. `setu new svc --runtime bun` records the
  choice once and every later `generate` now honours it.
- `IRequest.raw?: Request` and `IRequestContext.raw?: Request` — the undisturbed web `Request`,
  attached by the HTTP adapter beside the mapped request whose body has been buffered. Optional, so
  existing implementors are unaffected; the kernel treats an absent `raw` as neither an upgrade nor
  RPC and falls through to the `404`.
- `UPGRADE_INTENT`, `WebSocketUpgradeIntent`, `setUpgradeIntent`, `upgradeIntentOf` in `common` —
  how the kernel tells the adapter to perform a handshake it has already authorized.
- `isWebSocketUpgradeRequest` in `common` — the shared RFC 6455 §4.2.1 predicate. `@setu-ts/runtime`
  re-exports it rather than keeping a second copy, so its published surface is unchanged.
- `IWebSocketService.routeUpgrade?` and `IGrpcService.claims?` — both optional, so existing
  implementors keep compiling. `claims` is the path guard that keeps an ordinary `404` intact.
- `inject()` now populates `IRequest.raw`, so an injected request can exercise the upgrade and gRPC
  paths instead of silently falling through to the `404`.
- **`CacheMiddlewareOptions.vary`** — a per-request discriminator whose values are length-prefixed
  into the cache key after the tenant segment, for any dimension beyond the tenant.
- **`MultiTenancyPluginOptions.exclude`** — paths that skip tenant resolution entirely, defaulting
  to the operational probes the framework's own plugins serve (`/live`, `/ready`, `/health`,
  `/metrics`, `/openapi.json`, `/docs`). Pass `[]` to exempt nothing. See **Changed**.
- **`SessionPluginOptions.tenantBinding`** (default `true`) — seals the resolved tenant into the
  session and refuses a mismatch with `403`.
- **`ErrorHandlerOptions.maskInternalErrors`** (default `true`) — see **Security** and **Changed**.
- **`FlagContext.tenantId`** (in `@setu-ts/common`) and **`FlagDefinition.tenants`** — both
  optional, so every existing caller, implementor, and flag definition is source-compatible.
- **A factory arm on the four registration seams** (M70d). `CqrsPluginOptions.commandHandlers`,
  `queryHandlers` and `behaviors`, `EventsPluginOptions.handlers`, and
  `HealthPluginOptions.indicators` each accept, beside the instance, a factory —
  `RegistryFactory<T> = (services: IServiceRegistry) => T` (new, `@setu-ts/common`). A factory is
  resolved at the `onInit` phase — the first phase at which the registry holds every capability —
  and its result is registered exactly as the instance arm would be, so a generated handler or
  indicator can build a capability (the event bus, a database, the logger) at startup. Instance
  entries keep their `register()` timing byte-identically, so an existing configuration is
  unchanged. A factory that throws rejects `start()`, naming the option and the entry, with the
  original error preserved as `cause` (through `resolveRegistryEntry`, also new in
  `@setu-ts/common`).
- **`DatabaseAdapterOptions.provider`**, the exported **`PrismaSqlProvider`** type, and
  **`UnsupportedFilterOperatorError`** — see **Changed** for the `contains` behaviour they govern.
- **Telemetry auto-instrumentation outcomes are now reported, not silent** (M70e). The
  `instrumentations` registry reports every outcome through the plugin's logger (`ctx.logger`, read
  at call time): an enabled instrumentation logs one line at `debug`, a loader or enable failure one
  line at `warn` carrying `kind` and `reason`. A failure remains a documented no-op — it is still
  never thrown — but it is no longer invisible. The plugin declares the logger capability in
  `optionalDependencies`, so the kernel registers a plugin-provided logger (e.g. `LoggerPlugin`)
  before it and the standard configuration (`RuntimePlugin` + `LoggerPlugin` + `TelemetryPlugin`)
  reports every outcome; without any logger plugin the app still boots and the outcomes are recorded
  on the registry handle with nothing emitted. The five instrumentation loaders' default importers
  now take zero arguments (the specifier is a literal inside the default), so the default path is
  the one a published artifact can actually run.
- **A recurrence gate for computed `import()` specifiers** (M70e). `scripts/npm-specifier-audit.ts`
  walks every `packages/*/src` file and refuses any dynamic `import()` whose first argument is not a
  string literal, unless the call carries a `computed-specifier: <reason>` marker (an empty reason
  is rejected). `test/npm-specifier-gate.test.ts` runs it on every suite run, and
  `deno task release:verify` enforces it as check 6, so the X7-3 shape (a specifier routed through a
  variable that JSR's static npm-compat rewrite cannot reach) cannot re-enter the source tree.

- **Scheduler multi-instance deduplication** (M70l, X10-2). A `cron` or `every` fire claims a slot
  lock keyed on the fire's intended time (`scheduler:job:<name>:<slot>`) which is **never released**
  and expires on `ttlMs`, so replicas sharing one lock backend run an intended fire exactly once
  between them — a guarantee that holds only while `ttlMs` exceeds the maximum skew between
  replicas, since the TTL is how long a claimed slot stays remembered. A `delay` job differs: its
  slot is keyed on the job name (`scheduler:job:<name>:once`), claimed at REGISTRATION rather than
  at fire time, and **released** when the entry leaves the registry, so re-registering the name
  after it fired fires again. The existing per-handler mutex is kept unchanged for overlap
  protection. `MemoryLock` now sweeps every expired entry on `acquire`, because a recurring slot key
  is never released and never reacquired, so the previous lazy per-key delete could never reclaim it
  and the map grew one entry per job per fire, forever.

- **`MetricsPluginOptions.excludePaths`** (M70l, X10-7). Request paths the HTTP metrics middleware
  skips entirely. When supplied it REPLACES the default `['/health', '/live', '/ready']`; the
  plugin's own scrape endpoint is always excluded either way, so `/metrics` no longer counts its own
  scrapes or the health probes.

- **Generated Kubernetes members carry the chart's graceful-shutdown pieces** (M70l, X10-4/X10-6).
  `setu generate app` now emits `lifecycle.preStop.sleep.seconds: 5` (Kubernetes 1.30+) on every
  container, and `prometheus.io/scrape|port|path` annotations on members generated with a template
  (recorded via the new `metricsEndpoint` field of `setu.workspace.json`; absent means unknown and
  emits none).

- **`SchedulerUnavailableError`** (M70l, X9-2). `SchedulerPlugin.register()` refuses to register on
  Cloudflare Workers, where its timers cannot fire, naming `WorkersCron` and `[triggers] crons` as
  the replacement.

### Changed

- **Breaking: `ctx.state` keys now use the owner-prefixed convention** (M71). Migrate literal
  readers from `'clientIp'` to `'http-security-plugin:client-ip'`, `'__he_telemetry_span'` to
  `'telemetry-plugin:span'`, `'validated:<target>'` to `'validation-plugin:validated-<target>'`,
  `'setu.error.responder'` to `'exceptions:error-responder'`, and `'setu-ts:session'` to
  `'session-plugin:session'`. Prefer `CLIENT_IP_STATE_KEY`, `TELEMETRY_SPAN_KEY`,
  `validatedStateKey`, and `ERROR_RESPONDER_STATE_KEY` where those exports are available;
  `SESSION_STATE_KEY` is exported from its own module but is not a public package export, so read a
  session through `getSession(ctx)` rather than the key.
- **Breaking: application-scoped registry mutation now stops after bootstrap** (M71). Plugins that
  retain a context and call `register`, `registerFactory`, or `unregister` after `runBootstrap()`
  now receive an error. Register during `register()`, `onInit`, or `onBootstrap`; use the
  request-scoped `ctx.services` in middleware for per-request services.
- **Breaking: request identity fields reject a second implicit assignment** (M71). `request.user`
  and `request.tenant` permit one assignment and then throw; use `replacePrincipal` or
  `replaceTenant` for a deliberate replacement. This is an accidental-overwrite guard, not an
  authorization boundary: a write before authentication remains a permitted first write.

- **BREAKING: `@ValidateBody(schema)` (and `@ValidateQuery`/`@ValidateParams`) now enforce their
  schema by default** (M70n, E1). The decorators shipped as inert metadata — a decorated route
  accepted any body — so an application upgrading that carries a decorated route whose body its
  schema rejects starts answering `400` with no configuration change. Enforcement appends the
  validation capability's middleware LAST in the route's chain (innermost, after guards), preserving
  guard `401`/`403` precedence; with no validation provider registered the schema stays
  description-only and ONE warning per route names the controller, handler, targets and
  `ValidationPlugin`. **Migration:** pass `DecoratorPlugin({ enforceSchemas: false })` to keep the
  previous description-only behaviour.

- **BREAKING: the default session cookie is renamed `hono_session` → `setu_session`** (M70n, X9-10).
  The framework is not Hono, and the rename only gets more expensive with every release that ships
  it. In-flight sessions are invalidated at deploy: every user is logged out once. **Migration:**
  pin `SessionPlugin({ cookie: { name: 'hono_session' } })` for one `maxAge` window to preserve live
  sessions, then drop the pin.

- **BREAKING: `IResponse` gains a REQUIRED `html(body)` member** (M70n, X4-11), implemented in the
  kernel's `ResponseBuilder` and `testing`'s `MockResponse`. It sets
  `content-type: text/html; charset=utf-8` — the charset is not optional, because a bare `text/html`
  lets a browser sniff the encoding. **Migration:** an out-of-repo `IResponse` implementor adds the
  member; every caller-side use is source-compatible.

- **BREAKING: the `cacheControl` callback receives a leading-slash path** (M70n, C5/D8). The value
  was slash-less for a file (`assets/app.js`) but the literal `'/'` at the prefix root, while the
  docs said only "root-relative" — a callback written against one observed shape was silently wrong
  for the other. Both shapes are now normalised to a leading slash (`/assets/app-A9acsx54.js`, `'/'`
  at the root) and documented as such. **Migration:** a callback comparing against a slash-less form
  (e.g. `path.startsWith('assets/')`) changes to `/assets/`; one matching on extensions or the root
  literal is unaffected.

- **`WorkersCron.dispatch` now rejects on failure instead of always resolving** (M70l, X9-5).
  **Breaking.** A firing trigger with no registered handler throws naming the expression; one or
  more rejecting handlers run to settlement — a failing handler still never abandons the others —
  and then `dispatch` throws an `AggregateError` carrying every failure. `createScheduledHandler` is
  a bare delegation, so the rejection reaches Cloudflare and counts the whole invocation as failed:
  that is the signal, and it needs no logger configuration. A configured logger still receives both
  reports first. An application that wants the old fire-and-forget behaviour wraps its own handlers
  in `try`.

- **The generated Cloudflare Workers `fetch` export no longer propagates a failed boot** (M70l,
  X9-8). A boot error (a mistyped binding, a broker briefly down at cold start) is now logged to the
  platform's console and answered with a generic `503 Service Unavailable` — the stack never reaches
  the client. The failed boot promise is cleared, so the next request re-attempts the boot rather
  than being pinned to the failure for the isolate's life. An application that wants the error body
  can wrap its own handler around `app.fetch`.

- **The generated Dockerfile folds `chown -R` into the dependency-cache layer** (M70l, X10-5). A
  standalone `chown -R` rewrites metadata on every file the cache layer created, so overlayfs copied
  the ENTIRE Deno module cache into a second layer — measured at 563 MB vs 362 MB with the fold,
  paid on every push and every node pull. Image contents are unchanged; only the layer layout
  differs, so existing deployments need no action beyond the next rebuild.

- **`every` jobs arm on an absolute epoch grid** (M70l, X10-2). The first fire lands on
  `(floor(now / interval) + 1) * interval` rather than a full interval after registration, at
  registration, re-arm, and resume alike. The period is unchanged; only the phase moves, and the
  fire is never LATER than before — it may come sooner than one full interval after registration, so
  a job assuming "I have been up a full interval" behaves differently. This is what makes replicas
  started at different instants agree on distributed-lock slot keys. **Breaking (resume contract):**
  the released contract stated that resuming an `every` job restarts the interval "from now";
  resuming now lands the next fire on the next epoch grid boundary instead. The implementation has
  always resumed on the grid (that is the alignment replicas need to agree on slot keys), so the
  contract and `PUBLIC_API.md` are corrected to match — a resumed fire may come sooner than one full
  interval after `resume()` (never later).

- **`RabbitMqBroker` declares its queues with the shape their subscription implies** (M70l, X10-1).
  **Breaking.** A caller-supplied queue name (a consumer group) is declared `{ durable: true }` — it
  survives a broker restart, which is what `queue` documents; the private per-subscriber queue and
  the RPC reply inbox are declared `{ exclusive: true, autoDelete: true }`. The previous
  unconditional `{ durable: false }` named non-exclusive form is refused by RabbitMQ 4 outright
  (`541 INTERNAL-ERROR … transient_nonexcl_queues`). CI's RabbitMQ service moves to major version 4
  with this change.

  **Migration — deployments upgrading against an EXISTING broker.** A named consumer-group queue
  that the old client created as `{ durable: false }` cannot be re-declared `{ durable: true }`:
  RabbitMQ answers `406 PRECONDITION_FAILED` and closes the channel, so every subscriber on that
  queue stops until the queue is redeclared. To restore service, delete the existing non-durable
  queue (drain it first if in-flight messages must be preserved — a non-durable queue's contents are
  lost on broker restart anyway) and let the new client re-declare it as durable:

  ```bash
  rabbitmqadmin delete queue name=<consumer-group-queue>
  ```

  Deployments whose brokers are provisioned fresh (or whose queues were already declared durable)
  see no change. Private per-subscriber queues and the RPC reply inbox are exclusive/auto-delete and
  are recreated per connection; they never carry this problem.

- **Reused OpenAPI schemas are deduplicated symmetrically, and named from their first use** (M70m,
  X11-6). The first use of a reused schema was inlined and never rewritten, so one shape appeared
  **both inline and as a `$ref`** in one document, under the meaningless name `Schema1`; and a
  schema nested inside another was not counted at all, so two structurally identical cases behaved
  differently. Every site of a reused schema now carries a `$ref`, nested schemas are deduplicated
  too, and a hoisted component is named from the site that first reached it
  (`GetOrdersByIdResponse404`). **A generated client's component type names change accordingly** —
  regenerate it. A reused primitive stays inline: a `$ref` to `{"type":"string"}` is larger than the
  schema it replaces.
- **`operationId` no longer carries path braces** (M70m, X11-8). `GET /orders/{id}` derived
  `get-orders-{id}`, which Redocly's recommended ruleset flags as URL-unsafe and which breaks any
  tool that puts an `operationId` in an anchor, a filename or a URL. It is now `get-orders-by-id`.
  **This renames generated client methods** — `getOrdersId` becomes `getOrdersById` — so regenerate
  clients and update call sites. Nothing else reads an `operationId`.
- **Breaking (behaviour): an operation's `requestBody` and `parameters` are now derived from its
  validation middleware** (M70m, X11-5). Derivation is ON by default, so the document emitted for
  any application whose routes carry `validateBody`/`validateQuery`/`validateParams`/
  `validateHeaders` changes without a configuration change, and a derived route also gains a `400`.
  Regenerate any committed client. `OpenApiPlugin({ deriveRequestSchemas: false })` restores the
  previous request shape — and nothing else; see the two entries below.
- **Breaking (behaviour): operational routes are no longer documented** (M70m, X11-8). `/health`,
  `/live`, `/ready` and `/metrics` are excluded by default via the new `excludeOwners`. A
  regenerated client therefore NO LONGER declares `getHealth`, `getLive`, `getReady` or
  `getMetrics`, so any call site using one stops compiling — that is the intended correction, since
  those operations were the application's operational surface rather than its API. Pass
  `excludeOwners: []` to document them again.
- **Breaking (behaviour): CORS no longer refuses `content-type` while advertising `POST`** (M70m,
  X11-3). `CorsOptions.allowedHeaders` defaulted to `[]` while `methods` defaulted to every standard
  verb, so a preflight offered `POST`/`PUT`/`PATCH`/`DELETE` and then carried no
  `Access-Control-Allow-Headers` — every browser blocked every JSON request made against the
  configuration the README itself showed. Omitting the option now ECHOES the preflight's
  `Access-Control-Request-Headers` for an allowed origin and adds
  `Vary: Access-Control-Request-Headers`. An explicit list still allows only those headers, and an
  explicit `[]` still allows none, so any application that configured the option is unaffected. The
  origin allowlist — the actual security boundary — is unchanged, and a denied origin echoes
  nothing.
- **Generated SDK client source is `deno fmt`- and `deno lint`-clean** (M70m, X11-9). It emitted
  4-space indentation against the 2-space config every scaffolded project ships, left nested inline
  object types unindented, and opened with a blanket `deno-lint-ignore-file` carrying no rule list —
  so codegen output could not be committed to a scaffolded project without formatting a file whose
  header forbids editing it. Output is now 2-space and depth-indented, signatures past 100 columns
  wrap one parameter per line, a path template too long for one line is emitted as an equivalent
  `[…].join('')`, an empty-object schema emits `Record<PropertyKey, never>` rather than the
  `ban-types`-rejected `{}`, and no pragma is emitted at all. The two committed generator-output
  fixtures were removed from `deno.json`'s `fmt.exclude`, so the repository's own `fmt` and `lint`
  gates now enforce this permanently. Every multi-line type is also **hoisted into an exported
  alias** rather than written inline at a use site — an inline (non-`$ref`) request body, parameter
  or success response was emitted at whatever indentation its use site sat at, and a success type is
  written at TWO indentation levels at once, so no single indent could be correct. Both original
  fixtures name every schema through `$ref` and so could not show it, while a schema derived from
  validation middleware and used once arrives inline; a third fixture generated from an
  inline-schema document now covers the case.
- **`GrpcPlugin`'s `basePath` now defaults to `/` (the root), and native gRPC-binary requests are
  refused with `UNIMPLEMENTED`** (M70i, X7-2 / X7-4). The old default `'/grpc'` was unreachable by
  every native client — a gRPC path comes from the method name alone, and no client has a prefix
  option. RPC detection stays segment-aware, so ordinary routes like `/grpcfoo` are untouched.

  **Migration — applications that relied on the default.** If you pointed clients at
  `http://host:3000/grpc/<service>/<method>`, either pass `basePath: '/grpc'` explicitly or point
  the client at `http://host:3000/<service>/<method>`. Applications that already set `basePath`
  explicitly see no change.

  Native gRPC-binary requests (`application/grpc`, `application/grpc+proto`,
  `application/grpc+json`) are answered with a Trailers-Only `UNIMPLEMENTED` (`grpc-status: 12`)
  instead of reaching Connect's handler, where every call failed with an opaque "missing status"
  transport error after a successful handshake: no runtime on which the plugin loads exposes the
  HTTP/2 trailers the native protocol requires. **Connect (`application/connect+*`) and gRPC-Web
  (`application/grpc-web+*`) remain fully supported** on all runtimes; point native gRPC clients at
  a gRPC-Web-capable proxy or switch them to Connect.

- **`graphql-plugin`: resolvers can be typed without casts, and the WebSocket context no longer
  pretends to carry an HTTP request** (M70i, X6-4 / X6-6 / X6-7). `FieldResolver` is generic
  (`FieldResolver<TSource = unknown, TContext = unknown, TArgs = Record<string, unknown>>`; existing
  all-`unknown` resolvers stay assignable), and `DefaultGraphqlContext` is typed against
  `@setu-ts/common` (`services: IServiceRegistry`, `user?: IPrincipal`, `tenant?: ITenant`). Over
  HTTP the context is `{ services, requestContext, user?, tenant? }`; over WebSocket it is
  `{ services, connection }` and **`requestContext` is absent** — the upgrade request is closed once
  the handshake response returns, so a synthesized one would be dead by resolver time. The upgrade
  request's headers/query live on `connection.headers`/`.query`. `requestContext` is therefore typed
  optional; code that dereferenced it must narrow first.

  A resolver's `ctx.services` is now the live registry on **every** entry point. `execute()` and
  `subscribe()` take their request context optionally, and a call passing only `params` previously
  received `{}` there — so `ctx.services.get(...)`, which `services: IServiceRegistry` now invites
  without a cast, threw a `TypeError` that error masking reported as `Internal server error`. The
  fallback is the plugin-level registry instead.

  APQ refusals now follow the documented media-type watershed from one owner: under
  `application/json` an APQ miss answers `200` with `PersistedQueryNotFound` in the body (the one
  error a client must read and retry); under `application/graphql-response+json` it carries the
  resolver's own status.

- **BREAKING: `StoragePluginOptions` is now a union discriminated on `provider`** (M70k, X8-11). One
  unknown key used to make the compiler report EVERY property of the literal as
  `not assignable to type 'never'` while never naming the offending one, because the union's first
  member was `MemoryProviderOptions = Record<string, never>` — which accepts any object shape while
  requiring every property to be `never`. Discriminating the union alone did NOT fix the reporting
  (measured); removing that member did. **Migration:** `provider` stays optional on the memory arm,
  so `StoragePlugin()` and `StoragePlugin({ provider: 'memory' })` are unchanged. Every other arm
  now requires its own `options` and its required fields — `bucket` for `'s3'`/`'b2'`/`'gcs'`,
  `containerName` for `'azure'` — which were previously runtime failures. `MemoryProviderOptions` is
  removed; the memory arm takes no `options`, so drop `options: {}` if you passed it.
- **`IAwsS3Client` is renamed `IS3Backend`, with the old name kept as a deprecated alias** (M70k,
  X8-10). The old name promised something it never was: `@aws-sdk/client-s3`'s surface is
  `send(command)`, so injecting a real `S3Client` was refused with
  `Injected S3 client is missing required methods`. What the type declares is the backend surface
  this package's own adapter PRODUCES. **Migration:** rename the import; the shape is unchanged, and
  the alias keeps existing code compiling in the meantime (AI_GUIDELINES §9.2 — the replacement is a
  working, identical shape, so a rename does not need to be a compile error). There is still no
  supported way to configure the underlying SDK client.
- **BREAKING: `WebWorkerLike` requires `addEventListener`** (M70k, X8-7). A real web `Worker` is an
  `EventTarget`, and the worker-exit signal needs it. **Migration:** an injected fake worker must
  add the method; a real `Worker` already satisfies it.
- **Upload size refusals answer `413` rather than `400`** (M70k, X8-3). A body over the parse bound
  and a file over `maxSize` are now `413 Request entity too large` / `413 File too large`; a
  malformed body, a disallowed MIME type and too many files remain `400`. Telling a client its
  request was malformed when it was merely large sent it to the wrong fix.
- **`LocalStorageProvider.connect()` proves its root is writable and refuses to start otherwise**
  (M70k, X8-9). It also became a rejection rather than a synchronous throw, so a caller using
  `.catch()` on this `Promise`-typed method reaches it. **Migration:** none for a working
  configuration; a root the process cannot write now fails at startup naming the cause — and, on
  Deno, naming `--allow-write` — instead of failing every upload while `/health` reported `up`.

- **BREAKING (types only): a `'prisma'` or `'drizzle'` registration must now name the options its
  adapter cannot run without** (M70j, D7). `DatabasePluginOptions` is a union discriminated on
  `type`, and its built-in arm made every adapter-specific field optional on a nested bag, so
  omitting one was a runtime throw at `connect()` rather than a compile error — unlike the
  `'custom'` arm, which has required `adapter` since M52c. `type: 'prisma'` now requires
  `options.prismaClient` and `type: 'drizzle'` requires both `options.drizzleInstance` and
  `options.drizzleTables`. **Only a registration that already failed at startup stops compiling**,
  and the runtime guards are unchanged, so a JavaScript caller sees exactly what it saw before.

  ```typescript
  // Before — compiled, then threw at app.start()
  DatabasePlugin({ type: 'prisma' });
  DatabasePlugin({
    type: 'drizzle',
    options: { drizzleTables: { User: users } },
  });

  // After
  DatabasePlugin({ type: 'prisma', options: { prismaClient } });
  DatabasePlugin({
    type: 'drizzle',
    options: {
      drizzleInstance: createDrizzleDatabase(db, (database, work) => database.transaction(work)),
      drizzleTables: { User: users },
    },
  });
  ```

- **BREAKING (behaviour): the Memory adapter refuses an unknown `select` or `orderBy` column**
  (M70j, X12-5). The **default** adapter used to accept both silently — a projection quietly lost
  the field and a sort quietly returned rows in insertion order — while Prisma and Drizzle answered
  `500` for the identical call, so a rule proved in development became a production failure. A field
  that **no stored row carries** is now refused with the entity, the clause and the observed column
  list, matching Drizzle's message. A field present on at least one row counts as known, and an
  entity holding no rows accepts anything. `where` and `filter` are deliberately unchanged: with no
  schema this adapter cannot tell an unknown column from one absent everywhere, and matching nothing
  is a defensible answer. If a projection over a column that has never been written is intentional,
  write the column (even as `null`) on one row, or list only fields the store has seen. Uniqueness
  and column types remain unenforced and cannot be enforced by a schema-less store — the package
  README now states that plainly.

- **The Drizzle table registry validates `id` lazily** (M70j, X4-9). `connect()` refused **every**
  registered table without an `id` column, so a composite-key join or per-tenant table registered
  only for the typed query builder made the whole registry unusable. The registry now accepts any
  table definition; a repository for an `id`-less table is refused by name at `getRepository()`,
  where `IRepository`'s single-key contract actually applies. Strictly widening — no configuration
  that worked before changes.

- **Error bodies now answer in the application's configured format (X4-8, C3)** (M70f). Every
  short-circuiting site — the kernel's 404/400/503/500 terminals, `createUploadMiddleware`'s
  rejections, the multi-tenancy `400`, the session tenant-mismatch and form-CSRF `403`s, the auth
  guards, the http-security `413`/`403`s, and the feature-flag guard — now writes its body through
  the responder seam, so an `errorHandler({ format: 'rfc9457' })` governs them all.

  **Migration — with `errorHandler` registered (every CLI template and starter).** This is the case
  that changes, and it changes for every one of these sites: they previously bypassed the configured
  format and answered their own `application/json` body, and they now answer in it. Under
  `format: 'rfc9457'` a rejection that was
  `{"error":"Too many files","detail":"Maximum 3 file(s) allowed"}` (`application/json`) becomes
  `{"type":"about:blank","title":"Bad Request","status":400,"detail":"Maximum 3 file(s) allowed","instance":"/upload"}`
  (`application/problem+json`). **A client that branched on the `error` member must read `detail`
  instead** — the site-specific label (`Too many files`, `Tenant Required`, `Tenant Mismatch`,
  `Invalid MIME type`) is no longer a body member, because RFC 9457 §4.2 requires `title` to be the
  status title for the `about:blank` problem type. Under `format: 'default'` the label is the
  `message` member and the disclosure is `details.detail`. There is no option that restores the
  pre-M70f ad-hoc bodies; answering in the configured format is the defect being fixed (X4-8).

  **Migration — with no `errorHandler` registered.** Sites that answered `{ error, message }` now
  answer `{ error, detail }` (the disclosure moves from the non-standard `message` key to the RFC
  9457 `detail` key), and the feature-flag guard's bare `text/plain` `Not Found` is now the JSON
  fallback `{"error":"Not Found"}`.

- **`IGrpcService.addService`'s `implementation` parameter is now `unknown`** (M70f). It was
  `Partial<ServiceImpl>`, an index-signature type that **rejects a class instance** — whose methods
  live on the prototype rather than as own properties — although Connect accepts one, so a
  class-based service implementation could not be passed without a cast. Widening is
  source-compatible for callers: an implementation that type-checked before still does.
  **`ServiceImpl` is removed** from `@setu-ts/common` — the widening left it with no reader anywhere
  in the framework, and while the project is in prerelease a dead export is deleted rather than
  carried as deprecated surface. **Migration:** drop any `as Partial<ServiceImpl>` cast or
  `ServiceImpl` annotation at an `addService` call site and pass the implementation directly.
- **An unhandled request error is now logged by the kernel (X11-2)** (M70f). The fallback `500` path
  previously discarded the error and logged nothing even with `LoggerPlugin` registered; it now
  reports the message and stack through `CAPABILITIES.LOGGER` (guarded so a missing or broken logger
  degrades silently). The response body stays opaque — the message is not disclosed to the client.
- **A raw `Error` in log metadata no longer serializes to `{}` (X2-5)** (M70f). The console and pino
  loggers normalize any `Error` value in merged metadata through `serializeError` before redaction,
  so **any** call site is safe on those two loggers, and the two known raw-`Error` call sites
  (`events-plugin`'s handler failure and `errorHandler`'s `cause`) serialize explicitly, so those
  stay correct on a third-party `ILogger` too. A third-party logger does not normalize, so a NEW
  call site handing it a raw `Error` can still render `{}` — pass `serializeError(err)` there.
- **A gRPC handler error is now logged (X7-5)** (M70f). `grpc-plugin` wraps each application handler
  so a thrown or rejected error is logged at `error` level with the procedure name and a serialized
  error, then rethrown — the masked wire response is unchanged. The logger is resolved at call time,
  so a logger registered after `GrpcPlugin` is still seen. `GrpcPluginOptions` gains
  `interceptors?: readonly unknown[]`, threaded into `createConnectRouter` (which previously dropped
  the argument its own facade declared).

- **Breaking (behaviour): a route that names its path now beats a catch-all, in either registration
  order** (M70g, X5-1/F1). The kernel's tie-break ranked candidates by static-segment count, and a
  `*` segment was COUNTED AS STATIC — so `GET /*` tied with `GET /openapi.json` and whichever
  registered first simply won. `ReactRouterPlugin` mounts its SSR catch-all at
  `PLUGIN_PRIORITY.NORMAL` (500) while `OpenApiPlugin` registers at `OPENAPI` (700), deliberately
  last so it can document every route, so **every full-stack application silently lost
  `/openapi.json` and `/docs`** to an SSR 404 page, with no error anywhere; the same shape removed
  those endpoints under a root-mounted `StaticPlugin`. `*` is now its own segment kind and the
  ranking is: more static segments, then FEWER wildcards, then earliest registration. That also
  corrects an inversion — `/a/*` outranked `/a/:id` in both orders. **Migration:** an application
  relying on a catch-all registered first to shadow a later single-segment route now serves the
  later route. The shadowed route was unreachable by accident rather than by configuration, so the
  change is toward what the developer wrote; a route that must not be reachable should not be
  registered. Known limit: the rule compares counts rather than positions, so `/a/*` loses to
  `/:x/b` on `/a/b`.
- **Breaking (message): the duplicate-route refusal now names the plugin that registered the route
  first** (M70g, X5-6/X4-4). `Route 'GET /*' is already registered.` became
  `Route 'GET /*' is already registered by plugin 'react-router'.`, or `… by the application.` for a
  route the application registered itself. The old message named the pattern and the SECOND
  claimant, which the stack trace already carried; the missing half was who held it. **Migration:**
  a test asserting the exact old string needs the suffix; the message is otherwise unchanged.
- **Breaking (behaviour): `setu generate` no longer lists a hand-registered module in the generated
  barrel** (M70g, X4-4/F2). The seam scanner admits any file matching a family's suffix and exports,
  so a developer's own `src/controllers/admin.routes.ts`, wired by hand from `setu.config.ts`, was
  swept into the CLI-owned barrel by an UNRELATED `setu generate route report` — and since M68
  refuses a duplicate `METHOD path`, the application stopped booting, with an error naming two files
  the developer had not touched, from a command that reported success. A candidate whose symbol
  already appears in `setu.config.ts` is now left out of the barrel and reported — for a barrel that
  registers something, which excludes the functional `src/services/index.ts` re-export, where that
  symbol is the developer consuming the barrel exactly as its header documents. A file the barrel
  claims for the first time is reported as adopted, once, at the moment it happens. **Migration:**
  none for generated artifacts, whose symbols never appear in `setu.config.ts`. A project that
  deliberately wired a conventionally-named module by hand AND relied on the barrel registering it
  too was already failing to boot.
- **Breaking (behaviour): `setu generate health-indicator` refuses a name an installed plugin
  claims** (M70g, A1). `setu g health-indicator database` in a project with `DatabasePlugin` wrote a
  file, type-checked, and then threw `Duplicate health indicator name: "database"` at `app.start()`.
  Every plugin that registers an indicator claims a name, and fifteen of them claim exactly the ones
  reached for first — `database`, `cache`, `storage`, `session`, `events`, `mail`, `audit`, and
  more. The command now refuses before writing, naming the plugin. **Migration:** choose a qualified
  name (`billing-schema` rather than `database`), or remove the plugin.

- **Breaking (behaviour): the gRPC health bridge maps `degraded → NOT_SERVING`** (M70c, X7-8). It
  previously mapped `degraded → SERVING`, so a degraded process answered `SERVING` on
  `grpc.health.v1.Health/Check` while the health plugin's `/ready` already returned `503` — the two
  health faces of one process disagreed, and gRPC clients kept load-balancing onto a replica HTTP
  had taken out of rotation. **Migration:** a client that relied on `SERVING` while a process is
  degraded now sees `NOT_SERVING`; that is the agreement the framework's own default already
  produced on the HTTP side. `up → SERVING` and `down → NOT_SERVING` are unchanged.
- **Breaking (behaviour): a service-discovery indicator reports `down`, not `up`, when its backend
  was never reached** (M70c, X10-3). The old comment claimed `down` was "unreachable by
  construction", but a provider that never resolved (e.g. a Kubernetes API whose TLS the runtime
  rejects) reported `up` forever. The indicator now composes `everResolved` (set on the first
  successful read, never by a stale-cache serve) with the provider's reachability probe:
  never-resolved-and-unreachable is `down`, a stale cache or a just-unreachable warm cache is
  `degraded`, otherwise `up`.
- **Health indicators are projected to `{ status, data }`** (M70c, X3-7). An indicator's undeclared
  fields were previously echoed verbatim into `/health` — a returned `details` sat beside the
  built-ins' `data`. The health service now projects every result to the documented shape.

- **Breaking (behaviour): an unhandled non-`HttpError` 500 no longer carries its own message.**
  `maskInternalErrors` defaults to `true`, so the body's `detail`/`message` becomes the status
  title. **Migration:** nothing, if you were reading the message for diagnostics — it is still
  logged, in full, with its cause chain, exactly as before. Set `maskInternalErrors: false` to
  restore the previous body verbatim. A deliberately thrown `HttpError` (a message the developer
  chose for the caller) and every 4xx are never masked. Where a `maskInternalErrors: true` error
  would previously have carried a `stack` under `includeStackTrace: true`, it no longer does — a
  stack begins with the message that was just masked, so masking wins over that option.
- **Breaking (behaviour): `contains` on the Prisma adapter is now connector-aware, and is refused on
  SQLite.** Prisma emits a bare `LIKE` with no `ESCAPE` clause, so the value was matched as a
  **pattern**: a search for `%` returned every row in the table and a search for `50% off` matched
  rows that do not contain it. The value is now escaped on `postgresql`/`postgres`, `mysql`,
  `sqlserver` and `cockroachdb` (whose `LIKE` defaults its escape character to backslash), passed
  through unchanged on `mongodb` (whose `contains` is a `$regex` match, where `%` and `_` are
  already literal), and **refused** on `sqlite` with `UnsupportedFilterOperatorError`, because no
  escaping is expressible there through Prisma's filter API. **Migration:** a Prisma + SQLite
  application using `contains` must switch to a raw query or the Drizzle/Memory adapter — it was
  returning wrong rows before, silently. If the adapter cannot detect your connector it throws the
  same error naming the new `provider` option; pass `provider: '<connector>'` in the adapter
  options.
- **Breaking (cache keys): a tenant-aware application's cache keys change shape**, because the
  tenant segment is now part of them. The effect is a one-time cold cache on upgrade, not a
  correctness problem — expect a miss spike rather than investigating one. Keys in an application
  that resolves no tenant are byte-identical to before.
- **`MultiTenancyPlugin({ required: true })` no longer rejects the operational probes.** It answered
  `400` on `/live`, `/ready`, `/health`, `/metrics`, `/openapi.json` and `/docs`, which carry no
  tenant header — so a required-tenant deployment never passed the readiness probe in the Kubernetes
  manifests the CLI itself generates. Those six paths are now exempt by default. **Migration:** if
  your application serves its own business routes on any of those paths and wants them tenant-gated,
  pass an explicit `exclude` list (or `[]` to exempt nothing).
- **Breaking (generated layout): `src/routes/` is merged into `src/controllers/`.** A scaffolded
  project had two directories for HTTP endpoints, wired by two mechanisms, and `setu generate route`
  and `setu generate controller` each owned one — so "where does an endpoint go?" had two answers
  and the seam scanner could adopt a hand-written file from the other. There is now one directory
  and one barrel carrying both shapes.

  To migrate an existing project: move everything under `src/routes/` into `src/controllers/`,
  delete `src/routes/`, update the import in `setu.config.ts` from `./src/routes/index.ts` to
  `./src/controllers/index.ts`, and run any `setu generate` to regenerate the barrel. An un-migrated
  project degrades loudly rather than silently — the scanner reports each file it skipped and why.

- **Breaking (generated output): `setu generate module`'s barrel re-exports the service module
  rather than the stub symbol.** It emitted `export { listWidget } from './widget.service.ts'`, so
  replacing the generated stub — the obvious next step — broke the barrel with `TS2305`, and the
  barrel is not reachable from `deno check main.ts setu.config.ts`, so it stayed broken through a
  full green run of every gate. It is now `export * from …`. The generated test and route module
  still import the function by name, which is correct — they exercise and serve it. Existing
  projects need no change; regenerating replaces the named re-export.

- **Breaking (runtime host seams): `DenoHost`, `NodeHost`, `BunHost`, `NodeModules` and `BunModules`
  gained required members.** These are public type exports whose own JSDoc advertises injection as
  the supported way to test an adapter, so a consumer holding a hand-written fake now fails
  `deno check`: `DenoHost` needs `build: { os: string }` and `addSignalListener`, `NodeHost` and
  `BunHost` need `onSignal`, and both `*Modules.proc` need `on`. Add those members to the fake — the
  three fixtures in this repository needed exactly that. `IRuntimeServices.onSignal` itself is
  optional and source-compatible; only the injectable host seams are affected.

- **Breaking (generated output): a generated health indicator's shape now follows the project's
  generator mode.** A class-based project keeps today's class; every other project — which since M65
  includes `rest` and `microservice` — gets `export const <name>Indicator: IHealthIndicator`. An
  indicator generated before this therefore no longer matches what its barrel imports: it is dropped
  from the barrel, **its health check stops running**, and `setu generate` reports the file by name.
  Rename its export to the one reported, or delete it and regenerate. (The report used to say
  "regenerate it", which could not be followed — the file is not CLI-owned, so the overwrite check
  refused. It now names both routes out.)

- **Breaking (generated output): a CLI-generated registration artifact no longer registers until it
  exports a factory** (M70d). The CLI-owned barrel no longer constructs the artifact with `new X()`
  — it references an exported factory by name, and `setu generate` now emits that factory
  (`create<Pascal>…()`) in the artifact file itself. An artifact generated before this change
  exports no factory, so the seam scanner rejects it: it is left out of the regenerated barrel,
  **not registered**, and `setu generate` reports the file by name. **Migration:** add the two-line
  factory the new schematic emits —
  `export function create<Pascal>…(): <Pascal>… { return new <Pascal>…(); }` — or delete the file
  and re-run the schematic.
- **The `class-based` template now emits `DiPlugin({ autoRegister: true })`** (M70d, E3).
  `autoRegister` defaults to `false`, and both the container's external resolver and its registry
  fallback are gated on it — so a bare `DiPlugin()` could not resolve any `@Inject(CAPABILITIES.X)`
  at startup, and the entire plugin ecosystem was unreachable from a scaffolded class-based service.
  **Migration:** none for new projects; a hand-written `setu.config.ts` that relies on the container
  NOT falling back to the registry should pass `autoRegister: false` explicitly.

- The documented install lines and the generated `install` task pass `--min-dep-age 0`, matching the
  `minimumDependencyAge` the scaffolded manifest already set.
- A generated `full-stack` project can be started by following its own README: it emits
  `install`/`build` tasks and `start` depends on `build`, and it declares `nodeModulesDir` so
  `check:app` resolves on a cold checkout.
- The generated full-stack config resolver carries a return-type annotation, which restores
  excess-property checking. TypeScript does not apply it to an object literal returned from a
  contextually-typed callback, so a misspelled starter arm previously type-checked, booted, and
  reported nothing.
- Cloudflare Workers projects: `deno task start` serves instead of binding nothing and exiting `0`,
  post-response `waitUntil` work is no longer dropped, and the emitted `wrangler.toml` documents all
  the binding types most projects reach for.
- A `--transport rabbitmq` workspace passes its own `deno fmt --check`. Generated Markdown prose and
  plugin arguments are wrapped programmatically rather than hand-wrapped around whichever value the
  author happened to interpolate.
- Kubernetes probes generated for a workspace member select `httpGet` only when that member's
  template actually serves a health endpoint, and `tcpSocket` otherwise.
- `IGrpcService.available` is now unconditionally `true`. It reported whether the HTTP adapter
  implemented `setRpcHandler`; dispatch no longer depends on any adapter capability.
- A non-conformant WebSocket upgrade carrying a body is refused `400` by the kernel rather than
  failing inside the runtime's own upgrade call with a runtime-specific message. RFC 6455 forbids a
  body on the handshake.
- WebSocket upgrade **detection** moved from the HTTP adapter into `WebSocketService`'s own router,
  which is where a routing failure can still be logged. Behaviour on the wire is unchanged.
- Node's raw `upgrade` listener now refuses an unroutable upgrade with the status the pipeline
  produced (`404` for a path with no WebSocket route) rather than a fixed `400`.

### Fixed

- **Every doc site showed `authMiddleware()` registered at a priority its own architecture table
  does not grant it** (M70n, X3-1). `ARCHITECTURE.md` §10 reserves 300 for authentication, but a
  bare `app.middleware.add(authMiddleware())` takes the kernel default of 500 — AFTER every band in
  that table, so a hand-written global guard in any documented band rejected valid credentials while
  route guards worked. The README, both JSDoc examples and `PUBLIC_API.md` now write the explicit
  `{ priority: 300 }`, and §10 states that its priorities are conventional bands, not
  self-registrations, with 500 outside the table's range.
- **The backplane's documented partition guarantee was wrong for the first ~11 seconds** (M70n,
  X3-3). ioredis's default offline queue holds publishes during a short partition and delivers them
  LATE (measured ~5.9 s) — which an application told "frames during a partition are missed" will not
  defend against — until the `maxRetriesPerRequest` budget exhausts and drops them with a warn per
  frame. Both READMEs and `PUBLIC_API.md` document the actual shape; neither ioredis default is
  reachable through plugin options (inject a client pair to change it).
- **The websocket README nominated a cookie as the first credential to verify in `onOpen` — and a
  cookie cannot be verified there** (M70n, X3-5). `ISessionService.from(ctx)` needs the request
  context an upgrade bypasses, and no open-from-headers seam exists. The README now says what works:
  a signed query parameter or subprotocol nonce, with the composition gap tracked in
  `smoke/DEFECTS.md`.
- **`room()`/`channel()` are get-or-create, and nothing public said so** (M70n, X3-8). A presence
  endpoint reading `size` for caller-supplied names created one room/channel per distinct name,
  reclaimed only on some other connection's disconnect. Both READMEs and `PUBLIC_API.md` document
  the semantics.
- **A hand-written `RouterContextKey` literal silently returns its default** (M70n, X5-7) — keys
  match by identity and the declaring module reliably exists twice in a framework-mode build. The
  react-router README now carries the `contextKeyFor` warning (and its loader example, which read a
  nonexistent `context.services`, actually compiles).
- **`resilience.wrap()` rebuilt per request silently disables the circuit breaker** (M70n, X7-9).
  Retry and timeout keep working, so the broken shape looks identical to the working one. The
  resilience README and `PUBLIC_API.md` say to hoist the wrapped call to module or plugin scope.
- **`SessionPlugin({ csrf: {} })` — the registration every doc shows — could not accept a JSON
  mutation** (M70n, X4-5): `csrf.headerName` had no default, so the token was readable only from a
  urlencoded body. It defaults to `'x-csrf-token'` (the name the package's own JSDoc example already
  used); an explicit name still wins.

- **`every` jobs armed their timer for a full interval instead of the delay to the grid boundary**
  (M70l, X10-2). `every()` computed a grid-aligned `nextRunAtMs` but armed the timer for the whole
  `intervalMs`, so an off-grid registration ran the job a full interval LATER than the boundary it
  was aligned to — defeating the grid alignment (and the slot agreement it exists for) until the
  re-arm after the first fire. The timer is now armed for `Math.max(0, nextRunAtMs - now)` at
  registration and on every re-arm, so each fire lands at the boundary it was aligned to.

- **`delay` jobs no longer deduplicated across replicas** (M70l, X10-2). The fire slot for `delay`
  entries was keyed on `nextRunAtMs`, which for a delay is `now + delayMs` and therefore carries
  per-replica startup skew: two replicas registering the same one-shot delay 700 ms apart computed
  different slot keys and BOTH ran the handler. The slot is now claimed at REGISTRATION, keyed on
  the job name (skew-independent), and released when the entry leaves the registry — on fire,
  `remove()`, or TTL expiry — so a re-registration under the same name after the delay fired gets a
  fresh slot and still fires (the regression the name-keying previously guarded against stays
  guarded). `cron` and `every` keep their fire-time, grid-aligned slot keys, which are
  skew-independent by construction.

- **`RabbitMqBroker` treated any user queue named `rr.inbox.*` as the private RPC reply inbox**
  (M70l, X10-1). The reply inbox's transience was detected by pattern-matching queue names against
  the internal `rr.inbox.` prefix, but `SubscribeOptions.queue` has no reserved-prefix restriction —
  a legitimate consumer group named e.g. `rr.inbox.orders` was declared
  `{ exclusive: true, autoDelete: true }` and non-durable, so a second instance's use of it was
  refused. The inbox is now marked transient by a flag on the internal subscribe call at the point
  it is created, and a user `subscribe({ queue: 'rr.inbox.orders' })` is declared as a normal
  durable competing-consumer group queue.

- **Every documented example of reading a validated request read the WRONG `ctx.state` key** (M70m,
  found in verification). `validateBody` and friends store under `validated:${target}` —
  `validated:body`, `validated:query`, … — while `packages/validation-plugin/README.md`, that
  package's module JSDoc (which is what jsr.io renders as its package page), `ARCHITECTURE.md` and
  five `PUBLIC_API.md` examples all wrote `validatedBody`/`validatedQuery`/`validatedParams`. A
  route following any of them received `undefined` and answered with an empty body — validation
  itself worked, so nothing failed loudly. 11 sites corrected; the code's key is released behaviour
  and is unchanged. Every test in the package already used the real key, which is exactly why no
  gate could see it.
- **An upload's `maxSize` did not bound what the middleware parsed** (M70k, X8-3). The buffering
  bound was `Math.max(maxSize * 2, 50 MB)` under a comment reading "cap at 50 MB", which made 50 MB
  a **floor**: a 1 KB per-file limit multipart-parsed a 40 MB body before rejecting it, and a 100 MB
  limit raised the bound to 200 MB and delivered a 60 MB body to the handler unchecked. It is now
  `min(maxSize * 2 + framing, maxBodyBytes)` — a real cap. Note what this does and does not do: it
  bounds the PARSE and the per-part copies, not the initial read, because the HTTP adapter buffers
  the whole body before any middleware runs and `IRequest` exposes no body stream.
- **`taskTimeoutMs: 0` leaked a pool slot permanently** (M70k, X8-7). A worker that ended its own
  thread raised no host event, so the task timeout was the only thing that ever settled its task —
  and `0`, a documented and reasonable choice for long CPU-bound work, removed it. On a `size: 1`
  pool one self-terminated worker wedged the pool forever. The pool now settles the task with
  `WorkerExitError` and frees the slot wherever the runtime reports the exit (Node, Bun). On Deno it
  cannot, so the pool reports `exitDetection: false` in its health payload and warns once at
  `register()` rather than leaving the developer to discover the wedge.
- **A dead-lettered job was invisible through every surface the framework offered** (M70k, X8-4).
  See the three additions above; together they answer "this job is being abandoned", "how often is
  this happening", and "how many are sitting there right now".
- **The `local` storage provider could not work in a scaffolded project** (M70k, X8-9). The
  generated `start` task requests `--allow-read` and not `--allow-write`, so every upload failed
  while `/health` reported `storage: up` — the M70c liveness probe calls `stat`, a READ, which the
  granted permission satisfies. Three defects had to be understood before the one-flag cause was
  visible. The provider now fails at startup naming the flag, its health probe reflects writability,
  and `setu add storage` prints the note.
- **The storage README's Uploads example was broken three ways** (M70k, X8-8) — `maxFileSize` (the
  option is `maxSize`, and the compiler's suggestion `maxFiles` means something else),
  `file.contentType` (the field is `mimeType`), and a `getUploadedFile(ctx, 'avatar')` the
  middleware's own fieldname filter guaranteed would return `undefined`. The same example sat in
  `PUBLIC_API.md`. None of it was catchable because the doc-fence gate covered ten `docs/` guides
  and no package README; it now covers the three READMEs this milestone rewrote.
- **The queue README documented two options that do not exist** (M70k) — `region` and `queues`. SQS
  configuration lives under `sqs`, and RabbitMQ derives its queue names from `prefix`. Found by the
  new README fence gate.

- **`IDatabaseService.query()` was inoperative on the Drizzle adapter** (M70j, X12-2). The adapter
  called `execute({ sql, params })`, a shape no Drizzle driver accepts, so every raw query failed
  with the internal `TypeError: query.getSQL is not a function` — a method on the capability's own
  interface with no working path on that adapter at all. It now builds a real Drizzle `SQL` from the
  statement and its parameters: the text is emitted verbatim for an ascending-placeholder statement
  (`$1…` on PostgreSQL, `?` on MySQL and SQLite) and every value is bound, never interpolated. A
  placeholder count that disagrees with `params`, a gap in the `$N` sequence, or both placeholder
  styles in one statement is refused before the driver is reached, because a mis-bound parameter is
  silent. On PostgreSQL a jsonb `?`/`?|`/`?&` operator is indistinguishable from a placeholder, so
  such a statement is refused or fails at the database rather than being mis-bound — write it with
  `$N` placeholders. The defect survived because the unit fake accepted any argument; the proof is
  now the real Drizzle SQL generator, and that fake refuses a non-`SQLWrapper` exactly as a driver
  does.
- **`logQueries: true` silently dropped a portable `count` filter** (M70j). The service's logging
  wrapper declared `count(where)` and called `ds.count(where)`, discarding the second parameter
  `IDataSource.count(where, filter?)` defines — so `repo.count({ filter })` answered a different
  number with query logging on than with it off. Every existing test built the service without
  logging, which is why it survived. The wrapper now spreads the data source it wraps before
  overriding the six required methods, so a member the contract does not require cannot be dropped
  the same way again.

- **X10-3 — a service-discovery indicator that never reached its backend reported `up`** (M70c). See
  Changed.
- **X7-8 — the gRPC health bridge disagreed with `/ready` about a degraded process** (M70c). See
  Changed.
- **X3-7 — a health indicator's undeclared fields leaked into `/health`** (M70c). See Changed.
- **`S3Provider` is unusable against MinIO/R2/B2 with a custom `endpoint`** (M70c). The client
  config never set `forcePathStyle`, so the AWS SDK used virtual-hosted-style addressing
  (`<bucket>.<endpoint>`) against the custom host and every request failed (400 MalformedXML on
  `put`, 404 NoSuchBucket on `get`). A custom `endpoint` now forces path-style
  (`<endpoint>/<bucket>/<key>`), which is what the documented "R2 and MinIO via `endpoint`" promise
  requires; AWS (no `endpoint`) is unchanged.
- **The Redis backplane reachability probe reported `false` forever against a healthy Redis**
  (M70c). `RedisBackplane` captured `client.ping` and called it unbound; ioredis's `ping()` reads
  `this.options`, so the call threw
  `TypeError: Cannot read properties of undefined (reading 'options')`, swallowed into `false` — the
  indicator reported `degraded`/`reachable: false` for a healthy backplane, inverting the
  milestone's purpose. The probe now calls `ping.call(client)` (the pattern `RedisStreamsBroker`
  already used).
- **`RedisQueue.isHealthy()` reported `false` forever against a healthy Redis** (M70c). The same
  unbound `ping()` defect in the queue adapter's probe; fixed with `ping.call(client)`.
- **`RabbitMqQueue` crashed the host process on a real backend outage** (M70c, surfaced by the §3.7
  real-outage suite). Two defects no fake-based test could construct: `disconnect()` threw
  `IllegalOperationError: Channel closed` when the channel/connection had already been torn down by
  the fault (both closes are now best-effort), and `connect()` installed the connection's `'error'`
  fault listener only AFTER `createChannel()` — a socket reset during channel creation (the port is
  open before the AMQP handshake is ready after a restart) was an unhandled `'error'` event that
  killed the process. The listener is now installed before the channel is created, and the channel
  gets its own `'error'` listener (amqplib emits `error` on every channel when the connection
  resets).
- **X11-1 — the SDK's default `fetch` receiver broke the client in a browser** (M70e). The default
  transport stored the bare global `fetch` on a private field and called it as `this.#fetch(...)`,
  so in a browser its receiver was the `HttpClient` instance and the first request died with
  `TypeError: Illegal invocation` before any network I/O. The default now resolves
  `globalThis.fetch` at call time with the global as its receiver, so the default works in a browser
  unchanged — and a `globalThis.fetch` installed after construction (a mocking library or polyfill)
  is honoured rather than shadowed by a value captured at construction. An injected `fetch` is
  always used as-is. No configuration change is required; the fix is in the default.
- **X7-3 — `@setu-ts/grpc-plugin` could not load on Node or Bun** (M70e). The Connect/Protobuf-ES
  specifiers reached `import()` through a constant map, so JSR's static npm-compatibility rewrite
  never saw them and the published artifact shipped `npm:` verbatim — unresolvable on Node and Bun.
  The default importer now calls four literal `import('npm:…')` expressions (one per module,
  including the two `/protocol` and `/wkt` subpaths), so the rewrite reaches every one. The
  injectable seam is reshaped rather than removed: `loadConnectModule` now takes a partial record of
  per-module zero-argument importers (`Partial<ConnectImporters>`) instead of one specifier-taking
  `ModuleImporter`, so each of the four failure branches is still drivable in isolation. Both
  `ModuleImporter` and `defaultImporter` are gone; neither was exported from the package barrel, so
  no consumer could reference them. **Migration:** none — the published package now loads on Node
  and Bun; the Connect/Protobuf-ES packages must be installed with the host runtime's package
  manager (the README names the `deno add` / `npm i` / `bun add` commands).
- **Telemetry outcome reporting was silent in the standard plugin configuration** (M70e). The
  reporter reads `ctx.logger` at call time, but `TelemetryPlugin` (priority 30) declared no
  dependency on the logger, so the kernel registered it before `LoggerPlugin` (priority 100) and
  every outcome line was dropped — the documented "reported through the plugin's logger" behaviour
  was unreachable in the standard configuration. `TelemetryPlugin` now declares
  `CAPABILITIES.LOGGER` in `optionalDependencies`, so the kernel orders the logger provider first;
  the edge is optional, so an app without a logger plugin still boots with no lines emitted. A
  kernel-level e2e test with the real `LoggerPlugin` pins both directions. **Migration:** none — the
  standard configuration now reports as documented.
- **A non-cloneable worker task input no longer kills the host process** (M45b, X8-2).
  `@setu-ts/worker-pool-plugin` documents that task inputs travel by structured clone, so passing a
  function or a class instance is a documented misuse that should reject the returned promise — and
  it did, but only when a worker happened to be idle. When the task was **queued** first, the
  dispatch ran from inside a worker `message` callback with no promise to reject into, so the
  `DataCloneError` escaped as an uncaught exception and **took the whole process down**, losing the
  results of every other in-flight task with it. A pool of `size: 1` with one task already running
  is an entirely ordinary state under load. `TaskPool.dispatch` now catches, rejects that task
  alone, and keeps the worker — which never received the message — so the pool carries on and the
  freed slot takes the next queued task instead of stalling behind the bad one. Both paths now
  behave identically. No application change is required.

### Deprecated

- `IHttpAdapter.setRpcHandler?` — the kernel resolves `IGrpcService` from the service registry and
  dispatches after the pipeline, so nothing calls this. All four first-party adapters accept it as a
  no-op. To be removed in the next major release.
- `RpcInterceptorStore` (`@setu-ts/runtime`), `GrpcUnavailableError` and
  `GrpcService.createFetchHandler` (`@setu-ts/grpc-plugin`) — all reachable only through the retired
  pre-pipeline seam. Retained as published surface; nothing throws or installs them.

### Known limitations

- **On Deno, `WorkerPoolPlugin({ taskTimeoutMs: 0 })` disables crash detection for a self-terminated
  worker** (X8-7). Node and Bun report a worker's exit, so the pool settles the task with
  `WorkerExitError` and frees the slot regardless of the timeout (see **Fixed**). Deno emits no
  event at all for a worker that ends its own thread, so `IWorkerHost.reportsExit?` is omitted
  there, the timeout remains the only thing that settles such a task, and `0` leaves that `run()`
  unsettled with its slot held — which wedges a `size: 1` pool permanently. The plugin reports
  `exitDetection: false` in its health payload and warns once at `register()`, but set a timeout on
  any Deno pool whose task module can call `self.close()`.

## [0.1.0-alpha.8] — 2026-08-14

**A release about what the generator actually produces, and what the database adapters actually
ran.** Building a three-service monorepo on the published `alpha.7` packages found a scaffold that
could not be installed on release day, could not answer its own `/health` probe, could not
type-check its own frontend routes, and failed `deno fmt --check` on 62 of the 74 files the CLI had
just written — every one of them past the gate that type-checks generated output and stops there.
The gate now formats, lints, installs, type-checks and **boots** each template and requests what the
project advertises.

Generation itself changed shape: decorators are no longer the default. `--template rest` and
`--template microservice` register no `DecoratorPlugin`, `setu generate` reads the style from the
target project's own manifest, and the decorated-plus-DI composition moved to one opt-in,
`--template class-based` (the old `--template nest` and `setu new --di` are refused with a message
naming it).

**The breaking changes ride together, and every one of them is a compile or startup error rather
than a silent behavior shift:** a Drizzle instance must now be wrapped in `createDrizzleDatabase()`,
a Prisma client must be constructed by the application and injected, the kernel refuses a duplicate
`METHOD path` instead of letting the second registration overwrite the first, and a class
implementing `IRepository` without extending `BaseRepository` must now implement `findOne`. The
database work is the reason: both ORM adapters shipped paths that could not work against a real
server — Drizzle filtered, sorted and paginated whole tables in JavaScript and addressed writes with
a fabricated column, and Prisma's lazy client construction passed an option v7 rejects outright.
Both now execute their drivers, and repositories gained a portable `filter` expression tree plus
`findOne` so a search no longer has to drop to raw `query()`.

All 47 packages move as one version, because the CLI stamps its own version as the dependency range
for every project it scaffolds. Installs still need an explicit version
(`jsr:@setu-ts/kernel@^0.1.0-alpha.8`) — JSR does not point `latest` at a prerelease — and Deno
refuses dependencies younger than 24 hours unless you pass `--min-dep-age 0`.

### Added

- **Typed native Drizzle query access.** `getDrizzleDatabase(service, configured)` returns the exact
  configured instance, and `getDrizzleTransaction(uow, configured)` returns a derived
  `DrizzleTransaction<typeof drizzleDb>` — Drizzle's callback-scoped native transaction for an
  `IUnitOfWork`. Both preserve the application's schema inference for joins and aggregations, which
  the single-entity repository contract cannot express, and the transaction form shares one
  commit/rollback boundary with repository writes. Both take the opaque configuration built by
  `createDrizzleDatabase` (see Changed), so the result type is derived from the application's own
  database rather than from an unchecked type argument. Promise-aware SQLite Proxy/libsql-shaped
  instances without `execute()` now connect for repositories and typed builders; raw `query()` alone
  rejects with a descriptive limitation. The exported `UnitOfWork` constructor accepts an optional
  adapter-type third argument while preserving the released two-argument call shape.

- **`ConfigPluginOptions.envFileOptional`.** When `true`, a path in `envFilePath` that does not
  exist is skipped instead of throwing. The default is `false`, so nothing about an existing
  application changes. Only ABSENCE is tolerated — a file that exists and cannot be read still
  throws, which the implementation establishes with a `stat` probe rather than by interpreting a
  runtime-specific error code.

- **Scaffolded projects generate their configuration.** `setu new` and `setu generate app` emit a
  gitignored dotenv file beside a tracked `<path>.example` and wire
  `ConfigPlugin({ envFilePath, envFileOptional: true })`; `--env-file <path>` chooses the path. A
  template that requires a value names it in both files — `full-stack` emits `SESSION_SECRET`, with
  a development value in the ignored file and an empty one in the committed example.

- **`setu workspace ports --reallocate`** reassigns every member to a currently bindable port and
  rewrites the manifest, discovery maps, Compose and Kubernetes artifacts together. Workspace
  creation and member allocation now probe a port before claiming it.

- **`setu generate app --depends-on <member>`**, repeatable, records startup prerequisites in
  `setu.workspace.json`. The generated root `dev` runner starts prerequisites first and waits for
  each one's `/ready` endpoint before starting its dependents, naming a cycle or a stalled
  prerequisite and terminating started children on failure.

- **`RestStarterOptions.serviceDiscovery`**, inherited by the microservice and full-stack tiers.
  Supplied → one `ServiceDiscoveryPlugin` is registered; omitted → the plugin list is unchanged.
  This is what lets a `full-stack` workspace member consume the discovery map the CLI already
  generated for it, through the starter factory rather than a hand-written registration.

- **Portable repository filters and `findOne`.** `FindOptions` and `CountOptions` gain an optional
  `filter` expression tree — comparison leaves (`eq`, `contains`, `gt`, `gte`, `lt`, `lte`, `in`)
  composed with `and` / `or` — conjoined with the existing equality `where` map, which is unchanged.
  Memory, Prisma, Drizzle and D1 each translate it natively rather than filtering in JavaScript, so
  a search no longer has to drop to raw `query()`. `FilterExpression`, `FilterComparison` and
  `FilterOperator` are exported from `@setu-ts/common` and re-exported from
  `@setu-ts/database-plugin`. `IRepository.findOne(options?)` returns the first match or `null`
  through the same one-source path as `findAll`.

- **`RouteInfo.owner`.** `app.router.listRoutes()` now reports the name of the plugin whose
  `register()` created each route, and leaves it absent for a route added directly by application
  code — so middleware can derive the paths the plugins own instead of hand-listing them.

- **`AuthPluginOptions.rbac` is optional.** A JWT-only application supplies `jwt` alone; AuthPlugin
  then registers `jwt` and `authentication` and neither creates nor advertises the `authorization`
  capability. Supplying `rbac` is unchanged in every respect.

- **`@Ctx()` for decorated controller handlers.** The decorator-plugin now injects the active
  `IRequestContext` into a decorated handler, so it can configure `ctx.response` (including status
  and headers) or return a streaming response without leaving the class-based routing API.

- **Startup warnings for two silent decorator misconfigurations.** When a logger is registered,
  `DecoratorPlugin.register()` now warns about a class listed in `controllers` that carries no
  `@Controller` metadata (which registers no routes, so every path 404s — usually caused by two
  copies of the package in one process), and about a custom parameter that no registered resolver
  can satisfy (which reaches the handler as `undefined`). Both warn rather than throw, so no working
  application changes behavior.

### Changed

- **A Drizzle instance must now be wrapped in `createDrizzleDatabase()` before it is injected.**
  `DatabaseAdapterOptions.drizzleInstance` changed from `unknown` to the opaque
  `DrizzleDatabaseIdentity`, so an unwrapped instance is a **compile error**, and `connect()` also
  rejects one at runtime naming the requirement. This is breaking for every existing
  `type: 'drizzle'` configuration.

  Migration — wrap the instance and pass a bridge that calls its own `transaction`:

  ```typescript
  DatabasePlugin({
    type: 'drizzle',
    options: {
      drizzleInstance: createDrizzleDatabase(db, (database, work) => database.transaction(work)),
      drizzleTables: { User: users },
    },
  });
  ```

  The bridge is application-supplied rather than inferred because a driver whose `transaction`
  callback is **synchronous** (better-sqlite3) commits before any awaited unit-of-work runs, so
  accepting one would report atomicity the database never provided. Those drivers are refused by
  `createDrizzleDatabase`'s types, which is why the requirement is a compile error rather than a
  runtime surprise.

- **The kernel refuses a duplicate route instead of silently replacing it.** Registering the same
  method and path twice — from a plugin, a group, or application code — now throws
  `Route '<METHOD> <path>' is already registered.` at registration time. Previously the second
  registration overwrote the first in the router's entry map, so one of the two handlers became
  permanently unreachable with no diagnostic: a `setu g route todos` in a project that already had a
  `@Controller('/todos')` shadowed one of them at random depending on load order.

  This is a breaking change for an application that registers duplicates today, and it surfaces at
  `app.start()` rather than at the first request. Migration: remove the duplicate registration, or
  give one of the two routes a distinct path. Distinct methods on one path, and distinct path
  patterns, are unaffected.

- **`IRepository` gains a required `findOne` member.** Classes extending `BaseRepository` inherit
  the implementation and need no change. A class implementing `IRepository` directly — without
  extending `BaseRepository` — must now implement `findOne`, which is a compile error until it does.
  `IDataSource.count` gained an optional second `filter` parameter, which existing implementations
  satisfy unchanged.

- **`contains` now carries an explicit `ESCAPE` clause on the Drizzle adapter.** The predicate is
  built with Drizzle's `sql` tag as `LIKE ? ESCAPE '\'` rather than a bare `like()`. Escaping the
  pattern alone relies on the dialect's default escape character, which PostgreSQL and MySQL define
  as a backslash but SQLite does not define at all — so on a SQLite-backed instance a search whose
  value contained `%`, `_` or `\` would have matched nothing. `DrizzleOperators` (not exported from
  the package barrel) accordingly requires `sql` in place of `like`.

- **Scaffolded REST-derived templates now answer errors as RFC 9457 Problem Details.** The inline
  `errorHandler()` the CLI emits passes `{ format: 'rfc9457' }`, matching what the starter factories
  already did. `@setu-ts/exceptions` itself is untouched: `errorHandler()` still defaults to the
  `'default'` format.

- **The Prisma and Drizzle database adapters now execute their drivers, and both require the
  application to own the client.** Both shipped with paths that could not work against a real
  server, so each is a breaking configuration change rather than a tuning option.

  `PrismaAdapter` no longer constructs a client. Prisma v7 generates its client into an
  application-selected output path, which a JSR package cannot locate, and the removed lazy
  `import('npm:@prisma/client')` path passed the legacy `datasources` constructor option that v7
  rejects outright. `options.prismaClient` is now required and is validated at `connect()`.

  Migration: generate the client in the application, construct it, and inject it —
  `DatabasePlugin({ type: 'prisma', options: { prismaClient } })`. `options.url` is still accepted
  for source compatibility but is no longer a working Prisma connection mechanism; an adapter
  configured without a client now fails at startup with a message naming the requirement, where it
  previously failed at the first query.

  `DrizzleAdapter` now translates every repository operation into real Drizzle builder calls against
  real columns. It previously selected whole tables and filtered, ordered, paginated and projected
  them in JavaScript, and passed a fabricated `{ column: 'id' }` object to `eq` for writes — so
  `update` and `delete` addressed nothing. `options.drizzleTables` is now required, each registered
  table must carry an `id` column, and every field named by `where`, `orderBy` or `select` must be a
  real column on it. `drizzle-orm` must be installed alongside the injected instance; the previous
  silent fallback to placeholder operators is gone, since it produced expressions no driver could
  execute. `create`, `update` and `delete` read their result from the driver's `RETURNING` clause
  and throw descriptively on a dialect without it, rather than echoing the input back as if it had
  been persisted.

  Migration: pass a table registry beside the instance —
  `DatabasePlugin({ type: 'drizzle', options: { drizzleInstance: createDrizzleDatabase(db, (database, work) => database.transaction(work)), drizzleTables: { User: users } } })`.

- **Generated projects are functional by default, and decorators plus DI are one opt-in.**
  `--template rest` and `--template microservice` no longer register `DecoratorPlugin`, and
  `setu generate` now derives its output style from the packages the target project actually holds:
  a project with `@setu-ts/decorator-plugin` gets decorated classes, and one without it gets
  `ctx`-first routes and plain exported functions. `setu generate module` is **ungated** as a result
  — in a functional project it writes a service plus a `src/routes/<name>.routes.ts` module the
  managed routes barrel already registers, so the module serves `GET /<name>` and `POST /<name>` (a
  real `201`) with no edit to `setu.config.ts`. Decorated write handlers now take `@Ctx()`, which is
  how they set that status. `setu generate service` emits a plain exported function plus a
  `src/services/index.ts` re-export barrel — a convenience, not a registration: nothing imports it
  for you, because no plugin option takes a list of functions.

  **Nothing about an existing project changes.** Style is read from its manifest, so a project
  scaffolded with decorators keeps generating decorated classes, including one that holds
  `DecoratorPlugin` without `DiPlugin`.

### Fixed

- **A stock scaffold now installs, boots, answers its probes, type-checks and formats clean.** Four
  defects, all reproduced against the published `alpha.7` packages by building a three-service
  workspace, and all four passed the drift check that type-checks generated output:

  - `deno install` on a pristine project failed outright on release day —
    `Could not find version of '@setu-ts/common' that matches '^…' … newer than the specified minimum dependency age`.
    Deno 2.9 refuses a dependency published in the last 24 hours and `setu new` pins projects to the
    CLI's own just-published version, so the window was guaranteed. The generated root now sets
    `minimumDependencyAge`.
  - `GET /health` on a stock `--template rest` project answered **500** — the path its own generated
    Kubernetes probes point at. HealthPlugin's `selfIndicator` reads `runtime.hostname()`, which
    Deno gates behind `--allow-sys`, and the generated `start` task never asked for it. The
    per-template `denoPermissions` seam already existed and simply had no entry.
  - Every `.tsx` route in a `--template full-stack` project failed `deno check` with 79 `TS2686`.
    Deno's default JSX transform is the CLASSIC one, so a React template must declare `jsx` itself
    and this one did not. (This entry originally said that declaring **any** `compilerOptions`
    replaces Deno's own `react-jsx` default, making the emitted `experimentalDecorators` the cause.
    That mechanism is false — measured and corrected later; see the M63 entry of `CLAUDE.md`. The
    fix below is unaffected and correct.) Compiler options are now per template, and `full-stack`
    gained the `check:app` task that reaches route modules `deno check main.ts` never sees.
  - A fresh workspace failed `deno fmt --check` on 62 of the 74 files the CLI itself wrote: no `fmt`
    configuration was emitted at all, and with one added the `.tsx` emitters still disagreed.
    Generated imports are now sorted and wrapped the way `deno fmt` does, and emitted JSX is
    single-quoted.

  The gate that keeps them fixed formats, lints, installs, type-checks and **boots** every template,
  then requests what the project advertises — deliberately without a blanket permission grant, since
  a permission the generated task forgot to ask for is unobservable under `-A`.

- **`IRepository.count()` on the Drizzle adapter no longer drags the whole match set over the
  wire.** It selected every matching row and measured the resulting array's length in JavaScript, so
  counting a million-row table transferred a million rows. It now selects drizzle-orm's `count(*)`
  aggregate and reads the single row the database returns. Every fake-backed test passed either way;
  the guarded real-Drizzle proof now asserts the emitted SQL contains `count(*)` and names no
  columns.

- **A functional project no longer reports its own services as stale.** `setu generate` scans each
  generated family and refuses to list a file that does not export what the barrel would import,
  reporting it so the artifact is never silently unwired. The `service` family has two shapes and
  the scan used only the class one, so in a functional project every `setu generate` printed
  `Skipped src/services/x.service.ts: it does not export XService` followed by
  `Regenerate it to bring it up to date` — for a file the CLI had just written, naming a barrel that
  does not exist there, with advice that loops (the regenerated file is identical). The scan now
  selects the spec matching the project's own style.

### Removed

- **`--template nest` was renamed to `--template class-based`.** The composition is unchanged — the
  REST set plus `DecoratorPlugin` and `DiPlugin`, with a decorated controller and an injected
  service written for you. The framework has a class-based mode, not a framework-flavoured one, and
  the name said otherwise. The old name is refused with a message naming the new one rather than
  falling into the generic unknown-template error.
- **`setu new --di` was removed**, and is refused with a message pointing at
  `--template class-based`. Decorators and dependency injection were independently selectable, which
  made four compositions out of one axis; two of them — decorators without a container, and a
  container with nothing decorated to construct — are the incoherent middle. `--template full-stack`
  consequently has no DI opt-in from the CLI at all; `FullStackStarterOptions.di` is still there for
  an application composing the starter itself.

  Migration: `--template rest --di` and `--template nest --di` both become `--template class-based`;
  a bare `--di` has no direct equivalent, and a project wanting a container without decorators
  should register `DiPlugin()` in its own `setu.config.ts`.

## [0.1.0-alpha.7] — 2026-08-12

**A deployment release.** A generated workspace now emits the artifacts that ship it — a
parameterized Dockerfile, a Compose stack carrying every member plus the broker its transport needs,
and a Deployment and Service per member, all regenerated whenever a member is added. This repository
gained the same for itself: one image that builds any example, a Helm chart with its rendered
manifests committed beside it, and a deployment guide that finally writes down the RBAC the
`kubernetes` service-discovery provider has always needed. A workspace is also no longer Deno-only
(`--runtime node|bun` builds one on npm workspaces), an existing single-service project can become
one with `setu adopt`, members can share code through `libs/`, and two more transports carry a
workspace's internal traffic.

Deploying for real is what found the defect that would have undermined all of it: **nothing handled
`SIGTERM`**. A generated `main.ts` installed no signal handler, so `docker stop` and every pod
eviction killed the process outright — measured at exit 143 after 1 ms, with `app.stop()` never run:
no drain, no service-discovery deregistration, no database or broker disconnect, and a
`terminationGracePeriodSeconds` that did nothing. Fixed in the generator and in every example here.

All 47 packages move as one version, because the CLI stamps its own version as the dependency range
for every project it scaffolds. Installs still need an explicit version
(`jsr:@setu-ts/kernel@^0.1.0-alpha.7`) — JSR does not point `latest` at a prerelease — and Deno
refuses dependencies younger than 24 hours unless you pass `--min-dep-age 0`.

### Fixed

- **A scaffolded project now survives `SIGTERM`.** A generated `main.ts` installed no signal
  handler, so `docker stop` and every pod eviction killed it: measured at **exit 143 after 1 ms**,
  with `app.stop()` never run — no drain, no service-discovery deregistration, no database or broker
  disconnect. M39 found and fixed this in this repository's own examples and documented the pattern
  as recommended; the generator kept emitting the defect. `main.ts` now catches `SIGTERM` and
  `SIGINT` — `Deno.addSignalListener` (Windows-guarded, where it throws) or `process.on` for Node
  and Bun, nothing on Cloudflare Workers, which has no process. Both npm targets declare the type
  package their `process` reference needs.
- **`setu new --template full-stack` served a blank home page.** `app/routes.ts` wraps two
  `flatRoutes` groups in `layout()` calls and neither had an `_index`, so `/` matched a layout with
  no child: `<Outlet />` rendered nothing and the server answered **200 with an empty `<body>`** —
  not a 404, not an error. Measured on a scaffolded project: `/products` and `/login` rendered while
  `/` returned 2761 bytes of shell and no visible text. M37c found and fixed exactly this in
  `apps/full-stack`; the template kept emitting it, because every check requested `/products` and
  `/login` explicitly and nothing ever requested `/`.
- **Install snippets named versions the workspace no longer shipped.** Six of them, with
  `packages/sdk/README.md` two releases behind — and a package README is the first thing a new user
  runs, rendered on jsr.io. Nothing could see it: `release:verify` reads manifests and cross-package
  specifiers, not prose, and a stale-but-real version still resolves, so the command works and
  installs something old. `deno task check:docs` now compares every `@setu-ts` specifier in markdown
  against the shipping version, exempting the changelog and the release runbook, whose old versions
  are a record; it found two more on its first run. Also corrected: `packages/cli/README.md` still
  called the framework Hono Enterprise, the name dropped in `v0.1.0-alpha.5`, and three
  `github.com/setu-ts/hono-enterprise` links 404'd — the repository is `setu-ts/setu-ts`.

### Added

- **Container and Kubernetes artifacts for a generated workspace.** `setu generate app` emits
  `docker/Dockerfile` (one parameterized image per member), `.dockerignore` (at the workspace root,
  where Docker reads it — without one the host's `node_modules` is copied over the one the image
  installed), `docker/compose.yaml` (every member plus the transport's broker) and
  `k8s/members.yaml` (a Deployment and a Service per member), all regenerated for the whole
  workspace whenever a member is added. M39 owns this repository's own deployment objects; nothing
  produced any for a user's project.
- **Containerization and Kubernetes orchestration for the framework itself** (M39). The framework
  could be served on four runtimes and found by an orchestrator, but nothing here showed how to ship
  it to one: a single collector config was the only deployment artifact in the repository. Now
  [`docker/Dockerfile`](docker/Dockerfile) builds **any** example through one file
  (`--build-arg APP=<name>`, rather than fifteen near-copies),
  [`docker/Dockerfile.compiled`](docker/Dockerfile.compiled) offers a `deno compile` → distroless
  variant, [`docker/compose.yaml`](docker/compose.yaml) runs the stack, and
  [`k8s/chart/`](k8s/chart/) is a Helm chart — Deployment, Service, Ingress, ConfigMap/Secret
  projection, HPA, PodDisruptionBudget, and the ServiceAccount + RBAC — with its rendered manifests
  committed beside it in [`k8s/manifests/`](k8s/manifests/) and `deno task check:deploy` failing on
  any drift between the two.

  [`docs/deployment.md`](docs/deployment.md) is the guide, and it documents the thing that was
  written down nowhere: the exact Role the `kubernetes` service-discovery provider needs to read
  EndpointSlices. Two things a reader might expect are corrected there rather than left implied —
  `scratch` is impossible, because the compiled binary is dynamically linked against glibc, and the
  distroless win is 44.9 MB against 52.4 MB rather than an order of magnitude, since the binary
  embeds the whole Deno runtime. The reason to prefer it is the absent shell, not the size.

  The build context **must** be the repository root: an example's `deno.json` maps only its direct
  dependencies, so `@setu-ts/common` reaches `kernel` through the root workspace, and an image built
  without the root manifest fails resolution against JSR instead. Three defects only a real cluster
  surfaced are fixed in what ships: `runAsNonRoot` refuses a non-numeric image user (both images
  declare numeric UIDs), an `emptyDir` at `/deno-dir` masks the build-time module cache and makes
  every pod re-resolve from jsr.io at startup, and `helm template` defaults `.Release.Namespace`, so
  the RoleBinding named a ServiceAccount in the wrong namespace and granted nothing while applying
  cleanly.

- **`--transport pubsub` and `--transport service-bus`.** Both were previously refused because each
  needs a value no scaffold can invent. Every transport with a connection value now reads it from
  the environment with a local fallback, and for these two that fallback is the vendor's own
  local-emulator setting — so a scaffolded workspace runs against an emulator unconfigured and
  against the real service with one variable set.
- **`setu generate library <name>`.** Shared code as a workspace member under `libs/`, importable by
  every sibling as `@<scope>/<name>` with no import-map entry anywhere.
- **`setu adopt`.** Converts an existing single-service project into a workspace holding it as the
  first member. It moves only the files the CLI emits, so `.git`, CI configuration and `deno.lock`
  stay at the repository root.
- **`setu generate app --port <n>`.** A member can be given a specific port; one another member
  already binds is refused.
- **`--template full-stack` as a workspace member.** Its Vite build needs `node_modules`, which only
  the workspace root may enable, so the root gains `nodeModulesDir` when such a member arrives — and
  not before, because with it set an ordinary member's first `deno check` materialises every npm
  package the framework lazily imports.
- **Node and Bun workspaces.** `setu new --workspace --runtime node|bun` builds a monorepo on npm
  workspaces instead of a Deno one — the framework claims runtime independence, and only the
  monorepo was Deno-only. The runtime is recorded in `setu.workspace.json` (absent means `deno`, so
  nothing existing changes) and every later command reads it back: root manifest shape, environment
  reads in generated source, library manifest and test runner, base image, and install and run
  commands. Cloudflare Workers is refused, because each Worker is its own deploy unit.
- **A proto toolchain for `--transport grpc` members.** An example proto, both `buf` manifests and a
  `proto:gen` task. Both the compiler and the codegen plugin run through Deno's npm compatibility,
  so nothing needs `buf` or `protoc` on a PATH.

### Changed

- **A workspace transport's connection value is an environment read, not a literal.** A generated
  member's `MessagingPlugin` wiring was `url: 'redis://127.0.0.1:6379'`, which is unreachable from
  inside a container — two Compose services do not share a loopback interface, so the member dialled
  its own container. It is now `Deno.env.get('REDIS_URL') ?? 'redis://127.0.0.1:6379'`.
- **The generated discovery map reads each sibling's host from `<MEMBER>_HOST`**, falling back to
  `127.0.0.1`, for the same reason: inside a container loopback is the container itself, so a fixed
  address had every member dial ITSELF on its sibling's port. The generated Compose stack and
  Kubernetes objects set those variables to the service names.
- **A new workspace's root declares both member globs** (`./apps/*` and `./libs/*`) at creation, so
  neither a service nor a library ever rewrites it. A workspace created earlier gets the second glob
  added when its first library arrives.

## [0.1.0-alpha.6] — 2026-08-11

**A generator release.** Eleven of the fourteen artifacts `setu generate` emits now reach a
registration site with no edit to a file you own — the other three have a stated reason they have
none. Decorators and dependency injection became independent choices, a repository can hold more
than one deployable service, and Cloudflare Workers gained the last capability it was missing.
Alongside that: a documentation hub with nine curated guides, RFC 9457 Problem Details, and an
OpenAPI document derived from the guards that enforce authentication.

All 47 packages move as one version, because the CLI stamps its own version as the dependency range
for every project it scaffolds. Installs still need an explicit version
(`jsr:@setu-ts/kernel@^0.1.0-alpha.6`) — JSR does not point `latest` at a prerelease — and Deno
refuses dependencies younger than 24 hours unless you pass `--min-dep-age 0`.

**One behavior change to already-generated code**: `setu generate controller` emitted a controller
that answered `500` on every request, in every release since the CLI first shipped in
`v0.1.0-alpha.2`. The fix changes the shape of what it emits — see _Changed_ below for the
migration.

### Added

- **Workers-native messaging: the last edge capability gap** (M59). `cloudflare-plugin` already
  served `QUEUE`, `CACHE`, `STORAGE`, `DATABASE` and `REALTIME_BACKPLANE` on Cloudflare Workers.
  `CAPABILITIES.MESSAGING` was the one token it could not: all ten `messaging-plugin` brokers need a
  socket or a socket-bound SDK. A new `messaging` arm serves it from the platform itself.

  ```typescript
  app.register(
    CloudflarePlugin({
      env,
      messaging: { binding: 'MESSAGES', rpc: { binding: 'REPLY_INBOX' } },
    }),
  );

  // Consuming is a MODULE export — no plugin option can declare one.
  export default { fetch: app.fetch, queue: createMessagingHandler(app) };
  ```

  `publish` is a Queues producer call; `subscribe` registers into a dispatch table the `queue`
  export drives, matching `InMemoryBroker`'s fan-out and round-robin group semantics. Two limits are
  documented rather than papered over: Cloudflare allows **exactly one active consumer per queue**,
  so cross-service fan-out needs one queue per consumer, and a publish nobody subscribed to is
  **acked** rather than retried — retrying ordinary pub/sub would dead-letter every fire-and-forget
  message.

  `request`/`respond` ship behind the opt-in `rpc` arm. A queue reaches its one consumer Worker and
  never the caller, so the reply travels through a Durable Object the caller holds a WebSocket to
  while its request is in flight (`ReplyInboxObjectCore`, which the application exports as its own
  DO class). Without the arm both throw, naming the binding to add. A queue carrying RPC **must**
  set `max_batch_timeout = 0`: the platform default of 5s alone exhausts the default reply budget.

  `CloudflareRequestTimeoutError` and `CloudflareRemoteHandlerError` mirror `messaging-plugin`'s two
  RPC errors as distinct classes, because §2.2 forbids a plugin importing another plugin. Exactly
  one provider of `CAPABILITIES.MESSAGING` can be registered, so which to catch is never ambiguous.

- **`setu new --template microservice --runtime cloudflare-workers`** (M59). The template refused
  that target unconditionally. The refusal was right about `MessagingPlugin` and `QueuePlugin`
  needing raw sockets and wrong about the capabilities, which the platform serves itself. A new
  declarative `TemplateDefinition.runtimeSwaps` replaces those two with `CloudflarePlugin` on
  Workers only, and contributes the `queue` module export, the Durable Object class, and the
  wrangler stanzas — including `max_batch_timeout = 0`. The other three runtimes are byte-identical.
  Because Cloudflare invokes ONE `queue` export for every consumed queue, the emitted handler routes
  on the queue name and both queues get a consumer: one handler for both would feed the messaging
  broker its job batches, and an unconsumed producer discards every `IQueue.add()` silently.
  `TemplateDefinition.unsupported` and its refusal branch are **removed**: `microservice` held the
  last entry, so both became unreachable. CLI-internal, never a published export.

- **Monorepos: one repository, many deployable services** (M62). The CLI had no workspace concept at
  all, so a second service meant `setu new other --dir .` — a fully independent project with its own
  manifest, its own lockfile, and no knowledge of its sibling. The sharp edge was discovery: the
  microservice template wires `ServiceDiscoveryPlugin({ provider: 'static', services: {} })` with a
  deliberately EMPTY map, because a sample entry would have named a dead port, so every caller's map
  was hand-edited in every service and nothing propagated a new name.

  ```bash
  setu new acme --workspace                          # the root, no member yet
  cd acme
  setu generate app orders --template microservice   # apps/orders, port 3000
  setu generate app billing --template microservice  # apps/billing, port 3001
  deno task dev                                      # runs every member
  ```

  A workspace is a **Deno workspace** whose root declares members by GLOB
  (`"workspace": ["./apps/*"]`), so adding a service creates a directory and rewrites no manifest —
  no file you own is ever edited. Each member is an ordinary scaffolded project with its own
  framework pins, because plugin detection reads one directory's manifest and never walks up; two
  members may install different plugin sets.

  **Adding a service registers it with its callers.** Every member carries a CLI-owned
  `src/discovery/services.ts`, regenerated for all members on each `setu generate app`, exporting
  `SERVICE_PORT` (its own) and `SERVICE_ENDPOINTS` (every sibling). The member's `main.ts` binds the
  former and its `setu.config.ts` hands the latter to `ServiceDiscoveryPlugin`, so the port a member
  binds and the port its siblings dial are one datum and `discovery.resolveUrl('billing')` works
  from any sibling with no configuration. The map is the LOCAL development topology; a deployed one
  comes from a real backend (`consul`, `kubernetes`, `dns`).

  **The workspace chooses how its services talk.**
  `--transport http|grpc|memory|redis|rabbitmq| nats|kafka` is recorded in `setu.workspace.json` and
  inherited by every member, because services can only meet on a bus they share; `generate app`
  refuses the flag and names the workspace-level one. `http` stays the default, so an upgrade
  changes nothing. This closes a silent failure the workspace itself made reachable: the
  microservice template registers `MessagingPlugin()`, whose default broker is in-process, so two
  generated services publishing and subscribing on one topic exchanged nothing while both reported
  success. `--transport tcp` is refused with an explanation rather than aliased to HTTP — there is
  no raw-TCP transport here.

  Refusals rather than silent surprises: `generate app` outside a workspace names
  `setu new <name> --workspace`; a duplicate member names the directory it already has; a non-Deno
  `--runtime` names the standalone alternative; `--template full-stack` is refused because its Vite
  build needs `nodeModulesDir`, which Deno accepts only in a workspace ROOT; and `new --workspace`
  refuses `--template` because a root registers no plugins.

- **Decorators and DI are independently selectable in the generator** (M61). AI_GUIDELINES states
  that decorators are optional, DI is optional, and that no feature requires either — but the CLI
  offered one coarse control. No template gave you neither and refused `g controller`/`g module`;
  `rest`/`microservice` gave decorators without a container; only `nest` gave both, along with a
  worked decorator-first example you may not have wanted.

  `setu new --di` adds `DiPlugin` to any template, so a container is now a choice of its own:

  ```bash
  setu new app --di                       # a container, no decorators
  setu new app --template rest --di       # decorators and a container
  setu new app --template nest --di       # a no-op — nest already registers DiPlugin
  ```

  It changes the composition, never the generated source: `DecoratorPlugin` branches on the
  container's presence, so the same `@Injectable` class works either way and what changes is the
  lifecycle it gets. On `--template full-stack` the flag reaches the starter's own `di` arm rather
  than a plugin wiring, because a starter-composed template owns its whole plugin set. Adding it to
  a template that already registers `DiPlugin` is deliberately a no-op — the kernel refuses a
  duplicate plugin name at `start()`, so a second registration would scaffold a project that
  type-checks and then cannot boot.

- **`setu generate route` is now a first-class decorator-free path.** A project scaffolded with no
  template registers the runtime plugin alone, so `g route` is the only HTTP handler it can generate
  — and it used to land unwired: the schematic wrote `src/routes/<name>.routes.ts` and a
  `src/routes/index.ts` barrel while the generated `setu.config.ts` imported neither, so the route
  answered `404` until you edited the config by hand. The no-template path is now a seam host for
  the three families that need no plugin (`route`, `middleware`, `plugin`), so a generated route,
  middleware or plugin is wired from scaffold time exactly as it is under `--template rest`.

  Existing projects are unaffected — nothing rewrites a scaffolded `setu.config.ts`. Each barrel's
  header states the two lines to add; add them once and every later generate is wired.

- **Generated code is now wired** (M60). `setu generate` emitted fourteen artifacts and exactly one
  of them — the M58 domain module — reached a registration site. The other thirteen compiled and did
  nothing: `g service` emitted a class nothing constructed, `g health-indicator` an indicator
  nothing registered, `g command-handler` a handler no bus dispatched to. Eleven now reach a
  registration site with no edit to a file you own, and three are documented as having none.

  Each wired schematic emits its artifact plus a CLI-owned `index.ts` seam barrel for its family,
  and the `rest`, `microservice` and `nest` templates scaffold a `setu.config.ts` that already
  imports every barrel they can consume. See PUBLIC_API "Generated code is wired" for the
  per-schematic table.

  ```bash
  setu new shop --template microservice
  setu g health-indicator external-api --dir shop   # appears in GET /health
  setu g metric orders-placed --dir shop            # appears in GET /metrics at boot
  setu g command-handler create-user --dir shop     # the command bus dispatches to it
  ```

  `guard`, `job` and `migration` are deliberately unwired, and their emitted JSDoc now names the
  real call instead of implying a site is waiting: a guard belongs on one route (a global one would
  answer `401` for `/health`), a job's transport is a choice between `queue.process` and the
  scheduler that the artifact cannot make for you, and nothing in the framework reads migration
  files — there is no `setu db:migrate`.

- **`CqrsPluginOptions.commandHandlers` / `.queryHandlers`, and `EventsPluginOptions.handlers`** —
  declarative handler registration, as `{ type, handler }` pairs. Pure additions: omitting them
  behaves exactly as before. The events option subscribes through the same exported
  `subscribeHandler` a caller would use by hand, so the two routes cannot diverge. Needed because
  `IApplication` exposes no lifecycle hook, so application code has no phase in which to reach a bus
  that does not exist until its plugin has registered. `CommandHandlerRegistration`,
  `QueryHandlerRegistration` and `EventHandlerRegistration` are exported alongside them.

- **`NamedMetricConfig` is exported from `@setu-ts/metrics-plugin`.**
  `MetricsPluginOptions.customMetrics` is typed as an array of it, so without the export that option
  could take an inline literal but a caller could not declare its own array in a variable.

- **`CqrsPlugin` and `EventsPlugin` join `setu new --template microservice`.** Both are in-memory
  and construct with no configuration, so the tier's rule that a scaffolded plugin needs no
  credentials holds, and neither needs a socket so the Cloudflare Workers refusal is unchanged. They
  are also the only host a scaffolded project can have for `g command-handler`, `g query-handler`
  and `g event-handler`, all three of which were gated on plugins no template installed.

- **A documentation hub, and gates that keep it true** (M38). Nine curated guides under
  [`docs/`](docs/) — getting started, plugin architecture, the plugin catalog, the programmatic API,
  decorators, writing custom plugins, migration guides for teams arriving from another framework,
  the examples index, and runtime deployment — plus a reproducible `deno doc` API-site generator
  (`deno task docs:api`). Every package README now links to its own `PUBLIC_API.md` section.

  The guides are mechanically checked rather than trusted: committed fixtures representing all nine
  are type-checked against the workspace, a Markdown gate validates the package catalog and every
  cross-file anchor, and a JSDoc lint ratchet freezes the measured diagnostic count so documentation
  debt can only be paid down, never added to. A below-baseline run fails and names the constant to
  lower. No package source, manifest export, capability token, or plugin option changed.

  `PUBLIC_API.md` section anchors now carry their package name, which **breaks external deep links**
  (`#storage` is now `#storage-setu-tsstorage-plugin`).

### Fixed

- **Every Cloudflare Worker misdetected its own runtime as `node`** (found while booting a
  CLI-scaffolded Workers project in M59). `detectRuntime()` tested
  `navigator.userAgent.includes('cloudflare')` — lowercase — and workerd reports
  `'Cloudflare-Workers'`, so the check never matched and detection fell through to `'node'` on every
  real deployment. That answer selects the runtime adapter, so a Worker built through
  `RuntimePlugin()` ran the **Node** adapter on Cloudflare, and the `cloudflare` health indicator
  reported `degraded` with a misleading detail. It also silently disabled every
  `runtime.platform() === 'cloudflare-workers'` guard, including `messaging-plugin`'s cloud gate —
  so Pub/Sub and Service Bus attempted their gRPC/AMQP SDK load instead of failing with the named
  `CloudBrokerUnavailableError`.

  The comparison is now case-insensitive. No test caught this because the unit fakes sent
  `'cloudflare-workers/v1'` and `'cloudflare'`, strings the platform never sends — a test double
  that violated the real contract, so the suite tested the double. The fakes now use the real
  string, and `apps/cloudflare` asserts `detectRuntime()` against **real workerd** in its smoke,
  which is the only place the platform sends its own user agent. Both were verified to fail without
  the fix.

- **A mistyped Queues binding now fails at `register()`, not at the first send** (M59).
  `BindingRegistry.queue()` cast its binding unvalidated, so a missing `[[queues.producers]]` stanza
  or a name typo let an application boot clean, report `up` from the `cloudflare` health indicator,
  and fail on the first `add()` with a bare `TypeError` pointing at nothing. A new `isQueueProducer`
  guard closes the last hole in that family — the same defect M52c fixed on D1 and M52d on Durable
  Objects. **Behaviour change** for anyone whose queue binding was already wrong: the failure now
  arrives at startup, naming the binding.

- **`setu new --runtime cloudflare-workers` produced a project that could not be built or
  deployed.** `wrangler` bundles `src/index.ts` with esbuild, which resolves neither `jsr:`
  specifiers nor a Deno import map — and the Workers target declared its framework packages only in
  `deno.json`, emitting no `package.json` and no `.npmrc`. So the flow the CLI itself prints,
  `npm install && npx wrangler dev`, failed with one `Could not resolve "@setu-ts/…"` per package.
  There was nothing to install.

  Workers projects now also emit `package.json` (the npm-compat `@jsr/…` dependencies, plus
  `wrangler` pinned in `devDependencies` and `dev`/`deploy` scripts) and `.npmrc`. Verified against
  real workerd through `wrangler dev`: a scaffolded project serves `/`, `/health`, `/metrics`, and
  every generated route, controller and module. The Deno target deliberately still gets no
  `package.json` — that would switch it to node_modules resolution.

  **Existing Workers projects are not rewritten.** Add a `package.json` declaring the same
  `@setu-ts/*` packages your `deno.json` lists, using their `npm:@jsr/setu-ts__<name>` form, plus an
  `.npmrc` containing `@jsr:registry=https://npm.jsr.io`.

- **`setu new --runtime node` could not run any decorated code.** Generated Node projects started
  with `node --experimental-strip-types main.ts`, and Node's built-in TypeScript support erases
  types without transforming code — so a legacy decorator was a bare
  `SyntaxError: Invalid or unexpected token`, and the constructor parameter property
  `setu generate module` emits was `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`. In practice a scaffolded
  Node project booted until the first `setu generate service`, `generate controller` or
  `generate module`, and `setu new --template nest --runtime node` never booted at all. Deno, Bun
  and Cloudflare Workers were unaffected.

  Node projects now declare `tsx` in `devDependencies` and start with `tsx main.ts`, which reads the
  `experimentalDecorators` the generated `tsconfig.json` already sets.
  `--experimental-transform-types` was evaluated and rejected: it handles the parameter property but
  still refuses the decorator, because it does not enable `experimentalDecorators`. No other target
  carries the dependency — Bun compiles TypeScript outright, and Deno and Workers never invoke it.

  **Existing Node projects are not rewritten.** To pick this up, add `tsx` to your `devDependencies`
  and change the `start` script from `node --experimental-strip-types main.ts` to `tsx main.ts`.

### Changed

- **The `controller` and `module` gate refusals now name `setu generate route`** as the
  decorator-free alternative. The gate itself is unchanged (those schematics emit `@Controller`, so
  an ungated project would get source whose own import cannot resolve), but refusing with only
  "install `@setu-ts/decorator-plugin`" read as though decorators were required to serve HTTP, which
  is the opposite of what the framework promises.

  ```
  The "controller" schematic requires @setu-ts/decorator-plugin, which is not installed in /path/to/app.
  Install it, then run this command again.
  Or run `setu generate route user-profile` — it registers handlers on the router API, so it needs no decorators.
  ```

- **`setu generate plugin` now writes `src/plugins/<name>.plugin.ts`**, not `src/plugins/<name>.ts`.
  The seam barrel is regenerated from a directory scan, and a suffix of `.ts` would admit any module
  you hand-wrote in that folder — the barrel would then import a `<Pascal>Plugin` symbol you never
  wrote, and your project would fail to compile naming a file you never generated. Existing
  generated files are untouched; only new generates take the new path.

- **`setu generate service` emits an `@Injectable` when `@setu-ts/decorator-plugin` is installed**,
  registered under the token `<name>-service` and listed in `src/services/index.ts`. Without that
  package the output is unchanged, byte for byte, and the schematic stays **ungated** — so it keeps
  working in a project with no plugins at all.

- **An artifact generated before its family gained a second export is skipped and reported**, rather
  than listed in a barrel that cannot compile. `middleware` gained a
  `<SCREAMING>_MIDDLEWARE_PRIORITY` constant and `metric` a `<SCREAMING>_METRIC` declaration in this
  release; an artifact generated earlier has the right filename and lacks that export, so a barrel
  regenerated over it named a symbol the file did not have and the project stopped compiling — from
  a command that reported success. The scan now admits a file only when it exports everything the
  barrel will name, prints what it skipped and why, and tells you to regenerate. The same rule keeps
  a hand-written module in a scanned directory out of the barrel.

- **`setu generate` refuses a name that would collide with an existing artifact** (exit `1`), naming
  the conflict and the consequence. `route`, `controller` and `module` all mount `/<name>`, and the
  kernel's router keys routes by method and path — so a duplicate silently overwrites and one
  artifact becomes unreachable. `service` and `module` both register
  `@Injectable({ token: '<name>-service' })`, and the decorator plugin keeps the first class under a
  token — so the wrong service would be injected, which was observed as a `500` on every request to
  the affected module. Both checks apply only when `decorator-plugin` is installed, since neither
  collision can exist without it.

- **Fixed: `setu generate controller` emitted a controller that answered 500 on every request.**
  `DecoratorPlugin` builds a handler's argument list from parameter metadata alone and never passes
  the request context positionally, so the emitted `list(ctx: IRequestContext)` received `undefined`
  and threw on the first `ctx.response`. Handlers now take only decorated parameters and return
  plain values, which the plugin serializes as JSON; `create` takes `@Body()`. The `201` on create
  is gone rather than faked — a decorated handler cannot set a status code, so a handler that needs
  the context belongs on `app.router.get(...)` (`setu generate route`).

  Regenerate any controller produced by an earlier release, or drop its `ctx` parameter and return a
  plain value. Shipped alongside the module schematic below because it is the same package and the
  same one-line class of defect.

- **`setu generate module <name>` scaffolds a whole domain sub-module and wires it in** (M58),
  instead of requiring `g controller` + `g service` plus a hand edit of `setu.config.ts`. Emits an
  `@Injectable` service, a `@Controller` injecting it by token, a service test, a per-module barrel,
  and a regenerated aggregate barrel at `src/modules/index.ts` exporting `MODULE_CONTROLLERS` /
  `MODULE_SERVICES`. The `rest`, `microservice` and `nest` templates now scaffold a `setu.config.ts`
  that already imports both and passes them to `DecoratorPlugin`, so nothing the developer owns is
  ever edited by the CLI.

  ```bash
  setu new shop --template rest
  setu g module orders --dir shop   # wired; no edit to setu.config.ts
  ```

  Gated on `@setu-ts/decorator-plugin`, like `g controller`. `--template full-stack` is not a host:
  its layering is `routes → features → services` and it has no `src/modules/` concept. A project
  scaffolded before this release adds the barrel import once; every later `g module` is automatic.

  A directory counts as a module only when it holds both canonical files, so an unrelated folder
  under `src/modules/` is skipped instead of producing a barrel that imports files which do not
  exist. The host templates declare `@std/testing` and `@std/expect` (a `deno.json` import on
  Deno/Workers, an `npm:@jsr/std__*` alias on Node/Bun), so the emitted test runs with no further
  setup.

  `GeneratedFile` gains an optional `managed` flag and `SchematicOptions` an optional `modules`
  list. Both are additive — existing custom schematics compile unchanged. A managed file is exempt
  from the overwrite refusal, which previously covered every path without exception; only
  `src/modules/index.ts` is managed today, and the exemption is per file rather than a `--force`
  flag so a mistyped `g service` still cannot clobber hand-written work.

- **The OpenAPI document can be derived from the guards that enforce authentication** (M57), instead
  of requiring every route to declare a requirement a second time. `@setu-ts/common` gains a
  `SECURITY_METADATA` symbol, a `RouteSecurityMetadata` type, and the pure `withSecurityMetadata` /
  `securityMetadataOf` helpers; every guard `@setu-ts/auth-plugin` ships is branded with them, and
  `@setu-ts/openapi-plugin` reads the brand off a route's middleware.

  ```typescript
  app.register(
    OpenApiPlugin({
      securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } },
      deriveSecurity: { scheme: 'bearerAuth' },
    }),
  );

  app.router.get('/todos/:id', { middleware: [requireAuth()], handler }); // → requires bearerAuth
  app.router.post('/login', { middleware: [publicRoute()], handler }); // → public
  ```

  **Opt-in and non-breaking.** Without `deriveSecurity` nothing is derived and the document is
  byte-identical, and a requirement declared on `schema.security` always wins over a derived one.
  The brand is symbol-keyed and non-enumerable, so guard identity and behaviour are unchanged;
  `Symbol.for` is used so two copies of `common` in one process resolve the same key.

  Three limits are documented rather than left to discovery: only route-level middleware is
  inspected (`app.middleware.add()` is invisible to a route, which is correct for `authMiddleware()`
  — it populates the principal and never rejects); roles and permissions cannot be expressed,
  because an OpenAPI requirement names a scheme and none can be inferred from `'admin'`; and the
  scheme name is configured rather than inferred, with an undeclared name refused at `register()`.

- **`RouteSchema.security` and a document-level `security` option describe which operations need
  authentication.** `@setu-ts/openapi-plugin` accepted `securitySchemes` and emitted them under
  `components`, but nothing ever declared a **requirement** — `OpenApiOperation.security` existed in
  the generator's types with no assignment anywhere — so no operation was marked protected and
  generated clients had no signal that a route needed a token.

  `RouteSchema` in `@setu-ts/common` gains an optional `security`, alongside the `tags` and
  `summary` it already carried, plus a new exported `SecurityRequirement` type. The addition is
  optional, so existing routes and existing implementors are unaffected.

  ```typescript
  app.register(
    OpenApiPlugin({
      securitySchemes: {
        bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
      },
      security: [{ bearerAuth: [] }], // document-level default
    }),
  );

  app.router.post('/login', { schema: { security: [] }, handler }); // explicitly public
  ```

  An **empty** `security` array is meaningful and is not the same as omitting the field: per the
  OpenAPI specification it declares the operation public, which is how a route opts out of the
  document-level default. Omitting the field leaves the operation inheriting it. Declaring this
  enforces nothing — authentication is still enforced by middleware and guards; this describes the
  route for documentation and client generation.

- **`OpenApiPluginOptions.exclude` keeps operational endpoints out of the document.** Paths are
  matched exactly against the fully-resolved router pattern — router-style (`/todos/:id`, not the
  OpenAPI template `/todos/{id}`) and including any `router.group()` prefix — and every method on a
  matched path is omitted.

- **`@Public` reaches the OpenAPI document.** A decorated route marked public is now documented with
  an empty `security` array, so it opts out of a document-level requirement. Without this the
  opt-out was reachable only from a programmatic `schema`, and a decorated login route would have
  been documented as requiring the token it issues. `@Roles`/`@Permissions` are deliberately not
  mapped: a role is not a security scheme, and no declared scheme can be inferred from one.

- **A `security` requirement naming an undeclared scheme is refused at `register()`,** naming the
  offending scheme and the declared ones. Emitting it produced a document that is invalid per the
  specification — Swagger UI renders a lock on every operation with no Authorize button to satisfy
  it, and strict validators and client generators reject it — while the spec endpoint still answered
  `200`, so nothing downstream could detect it.

### Fixed

- **The OpenAPI document no longer lists its own delivery endpoints.** `GET /openapi.json` and
  `GET /docs` were generated as API operations, so every consumer of the spec — Swagger UI readers
  and generated clients alike — was handed the documentation machinery as part of the API. Both are
  now excluded automatically, honoring `endpoint`/`specEndpoint` when they are customized. The
  routes are still served; only the document entries are gone.

- **Path parameters are typed as strings instead of rendering as `any`.** A path parameter with no
  entry in the route's `params` schema was emitted as `schema: {}`, which OpenAPI reads as "any
  type" — Swagger UI rendered an untyped box and client generators produced `unknown` arguments.
  Every path segment arrives as a string, so an undescribed path parameter now defaults to
  `{ type: 'string' }`. A declared `params` schema still wins, per parameter.

### Changed

- **Problem Details move from RFC 7807 to RFC 9457** (M56). RFC 7807 was obsoleted by
  [RFC 9457](https://www.rfc-editor.org/rfc/rfc9457.html) in July 2023, and the framework advertised
  the withdrawn specification in two packages, a public format alias, an exported symbol in each,
  the three starters, and every documentation site.

  `@setu-ts/exceptions` and `@setu-ts/validation-plugin` each gain an `'rfc9457'` format arm and an
  `rfc9457Formatter` export. `'rfc7807'` and `rfc7807Formatter` are **deprecated, not removed**
  (AI_GUIDELINES §9.2), and are scheduled for removal in v1.0.0.

  RFC 9457 changed very little on the wire — Appendix D lists three changes, none touching the five
  core members or the `application/problem+json` media type — so the bodies were already
  structurally valid. One 7807-era habit did need correcting, and that is the only behavior change
  here.

  > **⚠️ Breaking: `type` is now `about:blank` for status-only problems.** `@setu-ts/exceptions`
  > previously minted a URI from the status code for every error (`https://setu-ts.dev/errors/404`),
  > which identifies nothing the `status` member does not already carry. RFC 9457 §4.2 registers
  > `about:blank` for precisely that case, and that is what the `'rfc9457'` format now emits.
  > Clients matching on `type` to distinguish errors should read `status` instead. The one error
  > carrying an extension member, `validationError()`, keeps a concrete type URI —
  > `https://setu-ts.dev/errors/validation`, the same URI `@setu-ts/validation-plugin` emits for the
  > same problem type.
  >
  > ```jsonc
  > // Before                                   After
  > { "type": "https://setu-ts.dev/errors/404", { "type": "about:blank",
  >   "title": "Not Found",                       "title": "Not Found",
  >   "status": 404,                              "status": 404,
  >   "detail": "User 42 does not exist" }        "detail": "User 42 does not exist" }
  > ```
  >
  > Two escape hatches, in order of preference: read `status`, which is what it is for; or keep the
  > deprecated `format: 'rfc7807'`, which is **unchanged** and still emits the status-derived URI —
  > a deprecated symbol must not silently change behavior (§9.4).

  `@setu-ts/validation-plugin` has **no wire change at all**: its `type` was always a semantic URI
  rather than a status-derived one, so `rfc7807Formatter` there is a deprecated alias bound to the
  same object and the emitted body is byte-identical.

  The three starters (`rest`, `microservice`, `full-stack`) now compose `errorHandler` with
  `format: 'rfc9457'`, so an application built on one of them picks up the new `type` on upgrade.
  Applications wiring `errorHandler` themselves are unaffected until they change the format string.

### Fixed

- **The Problem Details media type survives a second formatter.** Both packages keyed
  `application/problem+json` off a single formatter **reference**, so that passing a formatter
  directly (`format: rfc9457Formatter`) agreed with passing the alias (`format: 'rfc9457'`). Adding
  a second formatter to that check without generalizing it would have served a Problem Details body
  as `application/json` — which generic problem-details clients ignore — while the string alias
  tested fine. The check is now a membership test over every Problem Details formatter, covered by
  tests that drive each spelling **by reference**.

- **`ARCHITECTURE.md` documented a `type` URI the code never emitted.** The Problem Details example
  showed `https://setu-ts.dev/errors/not-found`; the formatter emitted
  `https://setu-ts.dev/errors/404`. Corrected along with the rest of the section.

## [0.1.0-alpha.5] — 2026-08-08

**This release renames the project and moves every package to a new JSR scope.** It is the first
release published under `@setu-ts`; the `@hono-enterprise` packages are **archived** and receive no
further versions. Because the scope changes, **every consumer must update their imports and their
manifest** — there is no upgrade path that leaves specifiers untouched.

Two things about a prerelease under a brand-new scope, both of which will otherwise surprise you:
JSR does not point `latest` at a prerelease, so every install instruction must carry an explicit
version (`jsr:@setu-ts/kernel@^0.1.0-alpha.5`); and Deno refuses dependencies younger than 24 hours
unless you pass `--min-dep-age 0`, which affects the maintainer verifying the release rather than
ordinary users.

**The project is renamed from Hono Enterprise to Setu-TS, and every package moves to a new JSR
scope.** The old name asserted an association with the Hono project that does not exist: this
framework is not built, endorsed, or maintained by the Hono team, and its actual use of Hono is one
file — the kernel's router delegates matching to `jsr:@hono/hono`. That dependency is unchanged and
unaffected. The rename removes the false signal, nothing else.

> **⚠️ Breaking 1 of 5: every import specifier changes.** `@hono-enterprise/<pkg>` becomes
> `@setu-ts/<pkg>`, published under the `@setu-ts` JSR scope. On the npm compatibility path,
> `@jsr/hono-enterprise__<pkg>` becomes `@jsr/setu-ts__<pkg>`. This is a find-and-replace across
> your imports and your manifest; no API changes with it. The `@hono-enterprise` packages are
> **archived** on JSR — hidden from search and closed to new versions, but every published version
> stays installable and existing pinned builds keep resolving. They are deliberately **not yanked**:
> yanking signals a defective release and would break range resolution, and these versions are
> superseded rather than broken.

> **⚠️ Breaking 2 of 5: existing session cookies are invalidated.** The HKDF `info` parameters
> behind `@setu-ts/session-plugin` carried the old project name, so the derived encryption, signing,
> and key-id values all change. Every previously issued cookie fails to open and is treated as
> absent, signing users out once. No configuration changes and no key rotation is required — this
> happens on deploy and does not repeat.

> **⚠️ Breaking 3 of 5: the realtime backplane default topic changes.** `DEFAULT_TOPIC` moves from
> `hono-enterprise.realtime` to `setu-ts.realtime`, so replicas on either side of the upgrade **do
> not see each other's frames**. Restart all replicas together rather than rolling them, or pin the
> old value explicitly via the `topic` option to upgrade in stages. This mirrors the alpha.3
> request-reply wire change; if you do not use the backplane, nothing here applies to you.

> **⚠️ Breaking 4 of 5: RFC 7807 `type` URIs change.** The error-document base moves from
> `https://hono-enterprise.dev/errors` to `https://setu-ts.dev/errors`, affecting every Problem
> Details body from `@setu-ts/exceptions` and `@setu-ts/validation-plugin`. Clients matching on the
> `type` field need updating. Per RFC 7807 these URIs are identifiers and are not required to
> resolve.

> **⚠️ Breaking 5 of 5: the CLI binary is renamed.** `honoe` becomes `setu` — `setu new`,
> `setu generate`, and so on. Reinstall the CLI to pick up the new executable name; scaffolded
> projects are otherwise unchanged apart from the scope in their generated manifests.

Two further identifiers change with the rename and are noted for completeness rather than as
breaking: the exported `SESSION_STATE_KEY` is now `setu-ts:session`, and the GitHub repository moved
to `setu-ts/setu-ts`. Released sections below this one deliberately retain the `@hono-enterprise`
names, because they record what those releases actually shipped.

### Added

- **`@setu-ts/static-plugin` — static file serving as a capability** (M55). Registers `IStaticFiles`
  under a new `CAPABILITIES.STATIC_FILES` token and mounts one handler on both `GET` and `HEAD`.

  The framework previously had exactly one static file server, inside `react-router-plugin`, written
  for content-hashed SSR bundles: an unconditional `immutable` `Cache-Control` on every response, no
  directory-index resolution, no conditional requests, and a whole-file read into memory. That
  handler is unchanged and still correct for its job; this package is for everything else.

  Ships configurable `cacheControl` (a string, or a function receiving the root-relative path,
  defaulting to immutable-for-hashed and `must-revalidate` otherwise), `index` and `fallback` as
  separate options, conditional requests, single-range `206`/`416`, `.br`/`.gz` sidecar negotiation,
  a `static-files` health indicator, and streaming for files above `maxBufferBytes`.

  The SPA `fallback` fires only when `Accept` includes `text/html`. Without that guard a missing
  `.js` returns the HTML shell under a JavaScript content type, which browsers surface as an opaque
  syntax error.

  `ETag` is **strong** (`"<size>-<mtimeMs>"`) when the runtime reports an `mtime`, and degrades to a
  weak size-only validator when it does not. This is load-bearing rather than cosmetic: `If-Range`
  MUST be ignored for a weak validator (RFC 9110 §13.1.5), so a weak ETag makes every interrupted
  download restart from byte zero. `size`+`mtime` is what nginx and Apache emit as strong for static
  files.

  On Cloudflare Workers `runtime.fs` is absent, so the plugin registers its capability, reports
  `degraded`, and mounts no route. Use Workers Assets or R2 via `@setu-ts/cloudflare-plugin` there.

- **`IFileSystem.readStream?(path, { start, end })`** in `@setu-ts/common` — optional and additive,
  so no existing implementor breaks and every current caller is untouched. `end` is **inclusive**,
  matching both `node:fs` and the `Range` wire format, so no off-by-one translation exists.
  Implemented by the Node, Deno, and Bun runtime adapters and omitted on Workers, where callers
  degrade to a whole-file read exactly as they already do for `realPath`.

- **`contentTypeFor`, `isLexicallyContained`, `assertRealPathContained`** in `@setu-ts/common` —
  pure helpers shared by `static-plugin` and `react-router-plugin`, which now delegates to them. Its
  emitted headers are unchanged and pinned by a regression test.

- **`@Optional` constructor-parameter decorator** in `@setu-ts/decorator-plugin`. Pairs with
  `@Inject` on the same parameter (either order) and injects `undefined` when that token has no
  provider, so a class can depend on a capability the application may not have registered without
  the author hand-writing a container lookup.

  It means the dependency is **absent**, not that construction may fail: a token that IS provided is
  resolved normally, so a circular dependency or a throwing factory still surfaces instead of
  becoming `undefined`. Both construction paths honor it identically — the DI container when one is
  registered, the kernel's service registry otherwise.

  Three misuses are refused rather than silently misinjected: `@Optional` with no `@Inject` on the
  same parameter, `@Optional` combined with the deprecated class-level `@Inject(...)` list, and
  `@Optional` on a method parameter.

  On the container path a class carrying `@Optional` now registers as a `useFactory` provider
  instead of `useClass`, because `ClassProvider.inject` is a bare token list with nowhere to record
  optionality; its own `scope` is still honored, but its dependencies resolve from the registering
  container rather than the resolving scope. Classes without `@Optional` are unchanged. No `common`
  contract change and no new capability token.

- **`apps/full-stack` — a runnable React Router 8 SSR example** (M37c). The framework's full-stack
  story shipped in three places — the SSR plugin, the full-stack starter, and
  `honoe new --template full-stack` — and none of them had an application a reader could run. This
  one is served by the kernel through `react-router-plugin`, composed through
  `createFullStackAppFromConfig`, and its `smoke` task asserts that an SSR-rendered page contains
  rows **written through the database capability** — evidence that `populateLoadContext` bridges the
  kernel's service registry into a React Router loader, rather than that a server started. It then
  signs in through a `<Form>`, so the session and its synchronizer CSRF token round-trip too.

  Its routes are `/` (a landing page that reports session state), `/products` and `/login`.

  The example also makes the framework's distinguishing claim executable: `test/removal.test.ts`
  asserts that none of `lib/{session,csrf,sse,kv,service-logger}.server.ts` exists, and that
  `app/config/services.server.ts` holds no module-level cache — because the kernel's service
  registry is that cache.

  **The frontend build runs for real in CI, with no Node toolchain.** `deno install` plus the
  `@react-router/dev` CLI run the identical Vite build under Deno's own npm support (measured: ~4 s
  install, <1 s build), so no `ServerBuild` fixture is committed and `full-stack` is deliberately
  not in `ALLOW_SKIP`. No published package changed; the frontend build remains an app-level,
  build-time concern outside every published dependency graph (AI_GUIDELINES §12.2).

- **`@setu-ts/messaging-plugin`** — GCP Pub/Sub (`GcpPubSubBroker`) and Azure Service Bus
  (`ServiceBusBroker`) backends implementing `IMessageBroker` with request-reply over a shared reply
  topic + per-instance subscription. `MessagingPluginOptions` is now a **discriminated union on
  `broker`** with a `'custom'` arm (inject any `IMessageBroker`) and a default memory arm so
  `MessagingPlugin()` / `MessagingPlugin({})` remain valid. `MessagingBrokerType` widened to 8
  literals. Both cloud brokers throw `CloudBrokerUnavailableError` on Cloudflare Workers. **Verified
  against the vendors' own local emulators** — Google's Pub/Sub emulator and Microsoft's Service Bus
  emulator — covering publish/subscribe over real gRPC/AMQP, ack/nack settlement producing genuine
  redelivery, receiver teardown, and on Pub/Sub the RPC reply subscription's create/delete cycle.
  See `docs/messaging-emulators.md`. **Service Bus RPC is unverified**: that emulator supports no
  management operations, so the per-instance reply subscription cannot be created there — the suite
  asserts the refusal surfaces `ReplyInboxUnavailableError` instead. Neither backend has run against
  a live cloud account.
- **`@setu-ts/queue-plugin`** — SQS `SqsQueue` adapter (`QueueAdapter` seam, wrapped by
  `QueueService`) with per-name queue URLs, receipt-handle bookkeeping, `ApproximateReceiveCount`
  attempt ladder, visibility-timeout backoff, and dead-letter ordering. `SnsPublisher` for SNS
  fan-out. `QueueAdapterType` widened to include `'sqs'`. `QueueBackendUnavailableError` thrown on
  Cloudflare Workers. **The SQS adapter is verified against ElasticMQ** in CI (that suite drives
  `SqsQueue` directly; the `QueuePlugin` → `QueueService` wiring is covered separately by
  `sqs-arm-integration.test.ts` over a contract-honouring transport fake). SNS is fake-driven.

### Changed

- Node and Bun compatibility is now verified on every pull request, retiring the known limitation
  recorded in `0.1.0-alpha.1`. The `Node compatibility` and `Bun compatibility` CI jobs were
  placeholders blocked on the first JSR publish; they now install the published packages through
  JSR's npm compatibility layer and run `compat/compat.test.mjs`. **All 46 published packages are
  installed and imported** on each runtime — a package whose ESM output or transitive dependency
  does not resolve there is broken for every consumer and nothing else in CI would see it — and the
  suite then boots a kernel application, resolves a capability, and serves a request over a real
  socket. The expected package list is derived from the Deno workspace, so a new package that is
  never added to the compat suite fails the job rather than quietly shrinking coverage. The suite
  tracks the latest published release rather than `HEAD`, because Node and Bun cannot resolve this
  repo's `jsr:` and `npm:` specifiers from source.
- **⚠️ Breaking 1 of 1: `MessagingPluginOptions` is now a discriminated union.** A caller holding a
  widened variable (e.g. `let opts: MessagingPluginOptions = getOptions()`) must narrow before
  passing to the factory. Single-arm literals, `MessagingPlugin()`, `MessagingPlugin({})`, and the
  factory's own `= {}` default are unaffected. `MessagingBrokerType` includes `'pubsub'`,
  `'service-bus'`, and `'custom'`.
- **`@setu-ts/queue-plugin`** — the INTERNAL `QueueAdapter` seam gained a `claimToken` argument on
  `ack`/`requeue`/`deadLetter`, and `StoredJob` an optional `claimToken?`. It identifies one
  delivery, so an adapter can refuse a settle belonging to a superseded one — SQS needs this because
  a requeued message returns with a new `ReceiptHandle`. Adapters without a transport-level claim
  (memory, redis, rabbitmq) accept and ignore it. Neither type is barrel-exported, so **no published
  surface changes**; listed because it alters a contract shared by every adapter.

### Fixed

- **`@setu-ts/queue-plugin`** — the SQS backend settled nothing through `QueuePlugin`. The job
  runner passed the job id where the adapter expected the `claimToken` minted by `reserve`, so every
  `ack`/`requeue`/`deadLetter` failed its own claim check and returned without calling SQS: a
  processed job was never deleted and redelivered after each visibility timeout, forever. Adapter
  tests and the ElasticMQ e2e passed because both settle the adapter directly, supplying the token
  the real caller did not. Now covered through a real kernel application.
- **`@setu-ts/messaging-plugin`** — `ServiceBusBroker` leaked an AMQP receiver link per
  `unsubscribe()`. Teardown closed only the subscriber handle returned by `receiver.subscribe(...)`
  and never the receiver itself; it also closed the most recently opened receiver rather than the
  one being unsubscribed, so cancelling one of two subscriptions on the same topic stopped the wrong
  delivery.
- **`@setu-ts/messaging-plugin`** — `GcpPubSubBroker` and `ServiceBusBroker` constructed standalone
  with neither credentials nor an injected transport now fail at `connect()` naming the missing
  option, instead of building a client on an empty `projectId` / connection string and failing later
  inside the SDK.

- Redis-backed cache, queue, and messaging plugins now create ioredis clients with `lazyConnect`.
  Their explicit startup `connect()` call no longer fails because ioredis connected eagerly during
  construction.
- `@setu-ts/queue-plugin` — `RedisQueue.reserve()` now sends the mandatory `LIMIT` keyword in the
  `ZRANGEBYSCORE` command, so reserve works against a real Redis server. Previously the call sent
  positional offset/count arguments without the keyword, which caused Redis to return
  `ERR syntax error` on every reserve attempt.
- `@setu-ts/messaging-plugin` — `RedisStreamsBroker` now hands a timer handle back to
  `clearInterval` exactly as `setInterval` returned it. It previously stored the handle as a
  `number`, and `TimerHandle` is deliberately opaque (`unknown`), so a runtime returning an
  object-shaped handle had it coerced to `NaN` — making the cancel a silent no-op and leaking a poll
  loop that kept issuing commands after `unsubscribe()` and `disconnect()`. The bundled Node, Deno,
  and Bun runtimes were unaffected, because their handles happen to coerce to a numeric id; a custom
  `IRuntimeServices` whose handle does not coerce leaked outright.

## [0.1.0-alpha.4] — 2026-08-04

**The largest release so far: eight packages publish for the first time, bringing the scope to 46.**
The three starters (`rest-starter`, `microservice-starter`, `full-stack-starter`) ship at last,
along with `session-plugin`, `service-discovery-plugin`, `grpc-plugin`, `graphql-plugin`, and
`cloudflare-plugin`. Every other package is version-bumped so the scope stays on one version — the
CLI requires this, because `honoe new` stamps generated projects with its own version as the range
for every package it wires.

**Two changes can alter behavior you already depend on.** Both are narrow, and neither is a
capability regression, but the first is silent at compile time.

> **⚠️ Breaking 1 of 2: `@Cookie` and `parseCookies` return different values.** Cookie values are
> now percent-decoded, one layer of RFC 6265 quoting is stripped, and a repeated cookie name
> resolves to the **first** occurrence rather than the last. Nothing stops compiling, so this
> changes at runtime rather than at build time — if you were decoding values yourself after calling
> `parseCookies`, remove that step, because double-decoding will corrupt any value containing a
> literal `%`. Each difference is a defect fix; see _Changed_ for why they are being corrected
> during `0.1.x` rather than frozen.

> **⚠️ Breaking 2 of 2: `IGraphqlService` gains a required `subscribe` method.** Source-compatible
> for every caller and **breaking only for anyone who implements the interface**. The framework's
> own `GraphqlService` is the only implementor in this repository, so if you have not written your
> own GraphQL service, nothing here applies to you.

**Cloudflare is now a first-class target rather than merely a runtime that boots.** Four milestones
add KV, R2, D1, Queues, Cron Triggers, the Cache API, and Durable Objects behind typed accessors
that name a missing binding instead of handing you `undefined` — and they fixed the reason
`runtime.env` was empty on Workers, which had left `ConfigPlugin` and the secrets `EnvProvider`
reading nothing on the edge.

Alongside that: gRPC, Connect, and gRPC-Web co-served on the same port as ordinary routes; a GraphQL
plugin with subscriptions over both WebSocket and SSE; service discovery over Consul, Kubernetes,
DNS-SRV and static configuration, with load balancing and outlier ejection; cookie sessions with
form CSRF; and the starter and template work that makes all of it composable in one call.

### Added

- **GraphQL subscriptions, batching, and persisted queries** (Milestone 51b).
  `@hono-enterprise/graphql-plugin` gains two subscription transports — the `graphql-transport-ws`
  protocol over the OPTIONAL `CAPABILITIES.WEBSOCKET`, and GraphQL-over-SSE in distinct-connections
  mode over M42's `IResponse.stream()`, which needs no other plugin — plus request batching,
  Automatic Persisted Queries with server-side hash verification, and custom scalar resolvers in the
  schema-first arm.

  **Every new behaviour is opt-in.** `subscriptions`, `apq`, and `maxBatchSize` all default to off,
  so an application that upgrades without changing its options registers exactly the routes it did
  before and answers byte-identically. In particular the HTTP endpoint **still refuses a
  subscription** with `400 SUBSCRIPTIONS_NOT_SUPPORTED_OVER_HTTP`; subscriptions are reachable only
  on the dedicated WebSocket and SSE routes, which default to the endpoint path plus `/ws` and
  `/stream`.

  A subscription is declared in the schema-first resolver map as `{ subscribe, resolve? }` — the new
  exported `SubscriptionResolver` arm on `ResolverMap`. APQ verifies that a submitted hash matches
  the submitted document before persisting it, so a shared `ICacheStore` cannot be poisoned with a
  document under another client's hash; a mismatch answers `PERSISTED_QUERY_HASH_MISMATCH`. Resolver
  errors raised inside a live subscription are masked by the same `maskInternalErrors` path the HTTP
  transport uses.

  Three `@hono-enterprise/common` widenings: `GraphqlRequestParams.extensions` (read by APQ),
  `IGraphqlService.subscribe` with `GraphqlSubscriptionOutcome` / `GraphqlOperationContext` /
  `GraphqlConnectionInfo`, and `WebSocketRouteOptions.heartbeat` (below).

### Changed

- **`IGraphqlService` gains a required `subscribe` method** (Milestone 51b) — source-compatible for
  every CALLER, and **breaking for anyone who implements the interface**. The framework's own
  `GraphqlService` is the only implementor in this repository. An external implementation adds:

  ```typescript
  subscribe(
    params: GraphqlRequestParams,
    context?: GraphqlOperationContext,
  ): Promise<GraphqlSubscriptionOutcome>;
  ```

  The second parameter is deliberately NOT an `IRequestContext`: a WebSocket connection has none,
  and reusing `execute`'s parameter is what would hand a subscription resolver an empty service
  registry.

- **`WebSocketRouteOptions.heartbeat`** (Milestone 51b). A route may now opt out of
  `websocket-plugin`'s shared heartbeat sweep with `heartbeat: false`, which excludes its
  connections from both the payload send and the idle eviction. Defaults to `true`, so no existing
  route changes. This exists because the sweeper sends a raw text frame to every connection on every
  route: a `graphql-transport-ws` client that receives one must close with `4400`, so
  `WebSocketPlugin({ heartbeatMs })` would otherwise have broken every GraphQL subscription in the
  application. The GraphQL WS route claims the opt-out and runs its own protocol `ping`/`pong`.

- **Durable Objects: a realtime backplane and a distributed lock** (Milestone 52d).
  `@hono-enterprise/cloudflare-plugin` gains a `durableObject` arm registering
  **`DurableObjectBackplane`** under the committed `CAPABILITIES.REALTIME_BACKPLANE`, so
  `websocket-plugin` and `sse-plugin` reach clients on other replicas with no application change —
  and **`DurableObjectLock`**, which structurally satisfies `scheduler-plugin`'s `IDistributedLock`
  and is handed to `SchedulerPlugin({ distributedLock: { lock } })` (an injected lock wins outright;
  `enabled: true` is not required). No `common` change and no new capability token: both contracts
  were already committed. Register **either** this arm or `RealtimeBackplanePlugin`, never both —
  the kernel rejects two providers of one token.

  Both need a Durable Object class the **application** exports, plus a wrangler stanza; the package
  ships the behaviour as two plain cores (**`RealtimeBackplaneObjectCore`**,
  **`DistributedLockObjectCore`**) that the exported class delegates to. A mixin taking the base
  class would read better but cannot be typed without `any`, and delegation additionally keeps
  `cloudflare:workers` — unresolvable off a Worker toolchain — out of the package.

  Two platform facts shaped the implementation rather than being worked around. Sockets are accepted
  with `ctx.acceptWebSocket`, the **hibernation** API, which lets the runtime evict the object and
  re-run its constructor while connections stay open; the fan-out core therefore holds **zero**
  in-memory state and treats `getWebSockets()` as the only membership, because a `Set` in a field
  would empty itself on the first hibernation while every non-hibernating test still passed. And a
  Worker isolate cannot be relied on to hold a long-lived outbound WebSocket, so the socket opens
  lazily and reopens after any failure; the guarantee is stated rather than overstated — a
  subscription lives exactly as long as the isolate holding the members it serves, and since those
  members are client sockets in the same isolate, losing one loses both together. The lock persists
  its holder in the object's storage, never a field, because an object is evicted after 70–140
  seconds idle; correctness comes from the platform's input gate ("while a storage operation is
  executing, no events shall be delivered to the object"), which makes the read-compare-write atomic
  with no transaction. A non-2xx from the lock object **throws** rather than reporting "not
  acquired", since a 404 means the binding names the wrong class and folding that into contention
  would silently disable every scheduled job.

  Also closes the last hole in the binding-guard family: `BindingRegistry.durableObject` cast its
  binding **unvalidated**, so a missing `durable_objects` stanza or a mistyped `class_name` let an
  application boot clean and fail on the first `idFromName` with a bare `TypeError` — the defect
  M52c's review found on D1. Adds the exported **`isDurableObjectNamespace`** guard and constructor
  validation. Verified against real workerd via `wrangler dev` (12/12 checks), which also settled
  the design question the milestone could not answer from docs: **a plain Durable Object class
  without `extends DurableObject` is accepted**, so the delegation design is correct and not merely
  convenient. Not verified against a deployed Worker — CI holds no Cloudflare account.

### Fixed

- **A listen-only replica received nothing from a realtime backplane.**
  `IRealtimeBackplane.connect()` had exactly one caller — `RealtimeBackplanePlugin.register()` — and
  `websocket-plugin` / `sse-plugin` relied on the provider having connected before they subscribed.
  `subscribe()` registers a handler; it does not open a transport. Any provider that cannot connect
  at registration therefore left every replica that only listens silently receiving nothing, which a
  Cloudflare Durable Object backplane is the first transport to hit: a Worker runs `register()` at
  module scope, where the platform forbids the I/O `connect()` performs.

  Both consumers now open the transport on first local use, inside a request context on every
  runtime — `WebSocketService` when a connection joins its first room, `SseService` when a client
  connects. The call is fire-and-forget so an upgrade never waits on the transport, idempotent per
  the committed contract, and retried on the next join if it fails. Applications registering
  `RealtimeBackplanePlugin` are unaffected: its provider still connects at registration, and the
  extra call is a no-op.

- **Cloudflare D1 as a first-class database backend, and the `common` data-access promotion that
  made it possible** (Milestone 52c). The seam a database backend implements was `IDatabaseAdapter`,
  declared **inside** `@hono-enterprise/database-plugin` and never exported, while `common` shipped
  only the lifecycle-shaped `IOrmAdapter` — so a backend living in any other package was literally
  inexpressible, because AI_GUIDELINES §2.2 forbids one plugin importing another.
  `@hono-enterprise/common` now exports **`IDatabaseAdapter`, `IAdapterTransaction`, `IDataSource`,
  `NormalizedQuery` and `OrderDirection`**. The promoted port is the old shape plus one member — a
  non-transactional `createDataSource(entity)` — and that addition is the substance of the change:
  the plugin previously reached each adapter's data-source factory by **casting to the concrete
  class**, which is what actually kept the seam closed. That cast is gone, all three built-in
  adapters carry `createDataSource`, and `createDataSourceForEntity` is **deprecated, not removed**
  (§9.2). `DatabasePluginOptions` is now a union discriminated on `type` with a **`'custom'` arm**
  requiring an `adapter`, so registering an external backend without one is a compile error rather
  than a startup throw; every existing registration compiles unchanged. `DataSource` is retained as
  a deprecated alias of `IDataSource`. The promotion also repairs a latent public-API defect: the
  barrel exported `DataSource`, whose `findAll` parameter is `NormalizedQuery`, while
  `NormalizedQuery` itself was not exported — no consumer could name the type.

  `@hono-enterprise/cloudflare-plugin` gains **`D1Adapter`** (plus `D1AdapterOptions`,
  `D1EntityMapping`), constructed by the application from its D1 binding and handed to
  `DatabasePlugin({ type: 'custom', adapter })` — the `KvSessionStore` precedent, since those plugin
  options are read before any application exists. **D1 has no interactive transaction**: it rejects
  `BEGIN TRANSACTION` outright, and `batch()` is its only unit of atomicity. `beginTransaction()`
  therefore **buffers every write and flushes the whole buffer as one `batch()` at commit**;
  `rollback()` discards it and sends nothing. Atomicity is genuine, and the two costs are documented
  and tested rather than left to discovery: there is **no read-your-own-writes** inside a
  transaction (reads run against committed state), and an in-transaction `create()` **requires an
  explicit primary key**, throwing `CloudflareUnsupportedError` when absent — a deferred `INSERT`
  cannot report a generated key to a caller that awaits `create()` before the flush. Outside a
  transaction `create()` uses `RETURNING *` and returns the real persisted row. Values are always
  bound (`?N`); identifiers cannot be, so table and column names are validated against
  `[A-Za-z_][A-Za-z0-9_]*` and double-quoted, and every builder refuses a statement that would
  exceed D1's documented **100-bound-parameter** limit. Not verified against live D1 — CI holds no
  Cloudflare account — though the whole surface is driven against a real SQLite engine, the engine
  D1 runs, including batch rollback.

- **Cloudflare Queues, Cron Triggers, and the Cache API in `@hono-enterprise/cloudflare-plugin`**
  (Milestone 52b) — the three platform features that need a **module-level handler export** from the
  application's Worker rather than anything reachable through `fetch`. No `common` change and no new
  capability token. `WorkersQueue` satisfies the committed `IQueue` over a Queues producer binding,
  opt-in through a `queue` arm and registered under `CAPABILITIES.QUEUE` (or `queue.<name>`); the
  job's **name and id travel in a `{ v, name, id, data, maxAttempts? }` envelope**, because a
  Cloudflare message body is arbitrary JSON carrying neither and `producer.send()` resolves to
  `void`, so the id `add` returns is the id the processor sees as `job.id`.
  `createQueueHandler(app)` builds the `queue` export. A message whose body is not a readable
  envelope, or whose name has no processor, is **retried rather than acked** — acking would discard
  it permanently and silently, the failure a queue exists to prevent — and
  `AddJobOptions.maxAttempts` is enforced at dispatch, since Cloudflare's `max_retries` is
  queue-wide configuration rather than per message. `addRecurring` throws, naming Cron Triggers as
  the platform's own mechanism. Cron Triggers ship as `WorkersCron` plus
  `createScheduledHandler(cron)`, and **deliberately do not register `CAPABILITIES.SCHEDULER`**: of
  `IScheduler`'s eight methods only `cron` is expressible on Workers — `every` and `delay` arm
  timers across an isolate eviction (the same reason `scheduler-plugin` cannot run there),
  `pause`/`resume`/`remove` need state that does not survive an invocation, and `getNextRun` is
  owned by the `wrangler.toml` `[triggers]` block. An implementation where six of eight methods
  throw would violate Liskov substitution, so a small honest surface was chosen instead. An
  expression is matched against `ScheduledController.cron` **exactly**, and `expressions()` exists
  so an application can assert its own coverage against `wrangler.toml`, which no code in the
  process can read. `cacheApiMiddleware` caches responses in `caches.default`. It is a **different
  layer** from `cache-plugin`'s `cacheMiddleware` and composes with it, so it reports under
  **`X-Cache-Api`** rather than `X-Cache`. The platform's own refusals — non-GET, status 206,
  `Vary: *`, and an uncleared `Set-Cookie` — are checked first through the pure exported
  `assessCacheability` rather than discovered from a thrown `put`; the 206 and `Vary: *` rules are
  unconditional, because an operator may legitimately configure `cacheableStatuses: [200, 206]` and
  only the explicit rule then stops the platform throwing. The write rides
  `ICloudflareBindings.waitUntil` when the plugin is registered and is awaited inline when it is
  not, so it is never simply abandoned; with no cache handle at all the middleware passes through
  rather than throwing, so an application composed for several targets still serves off Workers. A
  HIT is replayed with `IResponse.stream`, so a cached response of any size reaches the client
  unbuffered — which means `app.inject()` cannot read it and cached routes are tested with
  `app.fetch`. `caches.default` is **per-datacenter**: a latency optimisation, not a shared store.
  D1 as a database backend moved to **Milestone 52c** (it needs the `IDatabaseAdapter` seam promoted
  from `database-plugin` into `common`, plus reconciling `ITransaction` with D1's batch-only
  atomicity) and Durable Objects to **Milestone 52d** (both the realtime backplane and the
  distributed lock need the application to export a DO class, and Durable Objects expose no pub/sub
  primitive, so a backplane means each replica holding a WebSocket to the object).

- **`@hono-enterprise/cloudflare-plugin`** (Milestone 52) — a new package registering
  `ICloudflareBindings` under a new `CAPABILITIES.CLOUDFLARE` token. The framework has served
  traffic on Workers since the Hono migration but could not reach a single platform binding; this
  publishes them as one typed accessor (`kv`, `r2`, `d1`, `queue`, `service`, `durableObject`,
  `get<T>`, `vars`, `waitUntil`), and optionally serves the committed cache and storage capabilities
  from KV and R2. **Zero npm dependencies**, and nothing in the package imports `cloudflare:workers`
  — the application passes `env` (and `waitUntil`) in, which keeps the package type-checkable on
  every runtime. `KvCacheStore` reconciles `ICacheStore`'s unbounded TTL with KV's 60-second
  `expirationTtl` floor by carrying a logical deadline inside the value, so a 5-second entry expires
  in 5 seconds rather than surviving a minute. The decoder reports three outcomes rather than two —
  live, _this store's_ expired entry, and neither — so a read never deletes a key the store does not
  own and a deliberately cached `null` survives; `clear()` additionally requires a key prefix,
  because the binding has no bulk delete and an unprefixed sweep would remove foreign keys.
  `R2Storage` implements the optional `getStream`, heads before `delete` so its committed
  `Promise<boolean>` is honest, and **throws** from `getSignedUrl` — the R2 Workers binding has no
  presign operation. `KvSessionStore` is constructed by the application and handed to
  `SessionPlugin({ store })`, since that option is read before any application exists. No binding
  I/O happens at registration, where the platform forbids it, and the `cloudflare` health indicator
  performs none either.
- **`splitWorkerEnv` and `SplitWorkerEnv` in `@hono-enterprise/common`** (Milestone 52) — the pure
  partition of a Workers `env` record into string variables and object bindings. In `common` because
  both `runtime` and `cloudflare-plugin` need the identical rule and no plugin may import another.

- **`@hono-enterprise/service-discovery-plugin`** (Milestone 50) — a new package registering an
  `IServiceDiscovery` under a new `CAPABILITIES.SERVICE_DISCOVERY` token, so an application can turn
  a logical service name into a reachable address. Five provider arms — `'static'`, `'consul'`,
  `'kubernetes'` (EndpointSlices), `'dns'` (`SRV` and address records), and `'custom'` — behind one
  `DiscoveryProvider` port, with the option type a **union discriminated on `provider`** so a
  missing per-arm credential is a compile error rather than a startup throw. Zero npm dependencies:
  the HTTP providers run on web-standard `fetch` and the DNS provider on the new optional
  `IRuntimeServices.dns`. Adds a monotonic-clock read-through cache with per-service in-flight
  coalescing and stale-on-failure; push-based `watch()` over Consul blocking queries (both
  documented index hazards handled — a backwards index resets to zero, an index of `0` becomes `1`
  to avoid busy-looping older servers) and Kubernetes watch streams (used as a change **signal**
  rather than a delta log, with `410 Gone` resync); three balancing strategies over
  `IRuntimeServices.randomBytes`; and outlier ejection with a panic-threshold cap and an all-ejected
  fallback. Ejection is deliberately **not** a second circuit breaker: `wrap` breaks a call site,
  ejection removes a pool member while the call site stays open.
- **`IServiceDiscovery`, `ServiceInstance`, `PickOptions`, `LoadBalanceStrategy`, `ServiceOutcome`
  and `CAPABILITIES.SERVICE_DISCOVERY` in `@hono-enterprise/common`** (Milestone 50) — the contract
  a consumer types the resolved capability as, without importing the plugin.
- **`IRuntimeServices.dns?: IDnsResolver`** and `SrvRecord` in `@hono-enterprise/common`, with
  `createNodeDnsResolver` (Node + Bun, over `node:dns/promises`) and `createDenoDnsResolver` (over
  `Deno.resolveDns`) exported from `@hono-enterprise/runtime` (Milestone 50). Purely additive,
  following the `fs?` / `workers?` precedent; **Cloudflare Workers omits the key entirely**, since
  its network access is `fetch`, which resolves names internally and exposes no lookup surface.
  `SrvRecord.host` is a normalized name on purpose — Deno spells the field `target`, Node spells it
  `name`, and passing either through unchanged would type-check on both runtimes while producing
  `undefined` hostnames on one.
- **`ILifecycleApi.onStopping`** in `@hono-enterprise/common` and `@hono-enterprise/kernel`
  (Milestone 50) — a new lifecycle phase running at the very start of `stop()`, **before** the
  application begins refusing new requests and before the socket closes. It is the only hook that
  fires while the application is still serving normally, which is what makes it correct for
  deregistering from a service registry: doing that in `onShutdown` leaves callers routed at a
  closed port for up to one health-check interval on every rolling deploy. Listed under Added rather
  than Changed because no existing behavior moves — `Application.#doStop()` skips the phase entirely
  when no hook is registered, so `stop()` is byte-for-byte unchanged for every application that does
  not opt in. (Awaiting an already-resolved promise instead would still defer when the shutting-down
  flag flips, handing a 404 to a request that used to get a 503 — a pre-existing kernel test caught
  exactly that.)

- **`honoe new --template full-stack`** (Milestone 36c) — scaffolds a React Router 8 SSR
  application: the `routes → features → services → models` layering, `flatRoutes` `_app`/`_auth`
  layout groups, the `~/*` alias, the `.server.ts` convention, one worked feature, and the Vite
  build files. What it deliberately does **not** emit is as important as what it does: no
  `lib/session.server.ts`, `lib/csrf.server.ts`, `lib/sse.server.ts`, `lib/kv.server.ts` or
  `lib/service-logger.server.ts`, because those are the session, SSE, secrets and logger
  capabilities, reached through the service registry the SSR plugin attaches to every request. The
  session reaches loaders through a context key the **application** declares and
  `populateLoadContext` fills, so no plugin imports another. Every runtime target is supported;
  Cloudflare Workers omits `assetsDir` and leaves assets to the platform binding. This is the only
  template that composes through a starter rather than inline wiring — its plugin set is twenty-two,
  and a generated file a human is meant to edit should not open with twenty-two imports they did not
  choose.
- **`contextKeyFor` in `@hono-enterprise/react-router-plugin`** (Milestone 36c) — creates React
  Router context keys by name, memoised, so the same name always yields the same object. Keys are
  matched by identity, and in a framework-mode application the module declaring them exists twice:
  Vite inlines application modules into the server build, while the runtime loads `honoe.config.ts`
  from source. Two hand-written `{ defaultValue }` literals then match nothing, and every read
  silently returns the default — a session that is always `null`, a CSRF token that is always empty,
  with no error raised. Requires the server build to treat `@hono-enterprise/*` as external
  (`environments.ssr.build.rollupOptions.external`), which the `full-stack` template configures. The
  `serverBuildPath` JSDoc now also states that the path must be **absolute**: the loader does
  `await import(serverBuildPath)`, so a relative specifier resolves against the plugin's own module
  and can never find the application's build.
- **`createFullStackAppFromConfig` in `@hono-enterprise/full-stack-starter`** (Milestone 36c) —
  `(build: (config: IConfig) => FullStackStarterOptions, options?: FromConfigOptions) => Promise<IKernelApplication>`,
  where `FromConfigOptions` carries `config` (loading options) and `env`. **`env` is required on
  Cloudflare Workers**, where bindings arrive per request rather than process-wide, so without it
  the application composes from an empty configuration and fails on every request; the `full-stack`
  template threads the handler's `env` through automatically. Plugin options must be decided before
  the plugins are constructed, which is before `ConfigPlugin` has registered anything; this loads
  configuration once, hands the snapshot to the resolver, and passes that same object into the
  application, so the values the composition branched on are the values handlers read. It applies to
  every option uniformly, which is why no plugin option carries a `urlFromConfig`-style config-key
  field — such a field would need its value at the same impossible moment. Secrets remain out of
  reach by construction: they are served by a plugin that exists only after registration.
- **`loadConfig` and `ConfigPluginOptions.instance` in `@hono-enterprise/config-plugin`** (Milestone
  36c) — `loadConfig(runtime, options?)` is the same implementation `ConfigPlugin` registers,
  reachable without an application; `instance` registers a supplied snapshot verbatim, reading
  nothing from the environment. `ConfigPlugin.register` now delegates to `loadConfig`, so merging,
  expansion, and validation cannot drift between the two paths.
- **`createRuntimeServices` in `@hono-enterprise/runtime`** (Milestone 36c) — builds
  `IRuntimeServices` for the detected platform without an application. The barrel previously
  exported `detectRuntime` and four per-platform factories but nothing joining them, so the platform
  → adapter map was unreachable outside `RuntimePlugin.register`; that method now delegates here,
  leaving one implementation behind two entry points. `RuntimeAdapterFactories` and
  `CreateRuntimeServicesOptions` are exported alongside it.
- **Gated `session` arm on the three starters** (Milestone 36c) — `RestStarterOptions.session`
  registers `SessionPlugin`, inherited by the microservice and full-stack tiers. M48 shipped after
  the starters, so no tier could previously register a session at all. Gated because the plugin
  throws during `register()` without an adequate secret; **no default changes**.
- **Parameter-level `@Inject` in `@hono-enterprise/decorator-plugin`** (Milestone 36b) — `Inject`
  now works on a constructor parameter as well as on the class, binding one token to that argument
  by position, which is the form a developer arriving from a decorator-first framework expects:
  `constructor(@Inject(CAPABILITIES.DATABASE) private db: IDatabase) {}`. The class-level positional
  list is **deprecated, not removed** (AI_GUIDELINES §9.2) and keeps working for the whole `0.x`
  line. A token is still always required — inferring it from the parameter's type needs
  `emitDecoratorMetadata`, which Deno does not support — so three ambiguous cases throw at startup
  rather than misinjecting silently: mixing the two forms on one class, leaving a constructor
  parameter undecorated below the last injected one, and applying `@Inject` to a _method_ parameter.
- **Gated `realtime` and `di` arms on the three starters** (Milestone 36b) — `realtime` groups
  `websocket`, `sse`, and `backplane` sub-arms; `di` adds `DiPlugin`. Added to `RestStarterOptions`,
  so the microservice and full-stack tiers inherit them. **No default changes**: with no arm
  supplied the plugin set of all three tiers is byte-identical to the previous release. Supplying
  `di` does change how decorated services are constructed (`DecoratorPlugin` switches to its
  container path), which is why it is opt-in. `RealtimeArm` is exported from all three starter
  barrels.
- **`honoe new --template nest`** (Milestone 36b) — the REST plugin set plus `DiPlugin`, an
  `@Injectable` service, and a `@Controller` using parameter-level `@Inject`. Emits inline wiring
  like the other templates, and refuses no runtime target.
- **`Wiring.args`, `TemplateDefinition.localImports`, and `TemplateDefinition.files` in
  `@hono-enterprise/cli`** — the template contract could previously express neither a plugin call
  argument nor an extra emitted source file. All three are optional and every existing template
  renders byte-identically (`args` absent → `Symbol()`).
- **`@hono-enterprise/session-plugin`** (Milestone 48) — cookie-backed sessions and session-backed
  form CSRF, registering an `ISessionService` under the new `CAPABILITIES.SESSION` token. The
  default is a self-contained encrypted cookie (AES-256-GCM under an HKDF-SHA256 derived key,
  entirely through `runtime.subtle`), so the package has **zero npm dependencies** and works on
  Cloudflare Workers. Setting `store` (`'memory'`, `'cache'`, or a custom `ISessionStore`) moves the
  payload server-side and leaves an opaque id in the cookie, which is what makes immediate
  revocation possible. Secret rotation goes through a key list — index 0 seals, every entry opens —
  with an HKDF-derived non-secret `kid` in the envelope so opening is a lookup rather than trial
  decryption. Ships `getSession`, `getCsrfToken`, `verifyCsrfToken`, `csrfFormMiddleware`,
  `sessionMiddleware`, both stores, and four error types. Note that `mode: 'sign'` protects
  integrity only and leaves the payload readable by the client; `'encrypt'` is the default so that
  choice is never accidental.
- **`parseCookie` / `serializeCookie` / `CookieAttributes` in `@hono-enterprise/common`** — the
  framework's single cookie codec. It lives in `common` because the session plugin and the decorator
  plugin's `@Cookie` both need it and no plugin may import another (the `encodeFrameData`
  precedent).
- **`ISessionService` / `ISession` / `ISessionStore` / `SessionData` contracts** and
  `CAPABILITIES.SESSION` in `@hono-enterprise/common`. No `IRequest` widening was needed: the
  session middleware parks the session in `ctx.state`, so a `cookies` field with no consumer was
  declined.
- **`scalingNotice` option on `WebSocketPluginOptions` and `SsePluginOptions`** (`boolean`, default
  `true`) — set `false` to silence the startup notice described below, for a deployment where you
  have decided single-replica fan-out is correct and do not want the line on every boot. It
  suppresses the message only: room and channel delivery are identical either way, and the notice
  never appears once a backplane is registered.

### Changed

- **`runtime.env` is now populated on Cloudflare Workers** (Milestone 52). `RuntimePlugin` and
  `createRuntimeServices` gain an `env` option; passing the Worker's `env` makes `ConfigPlugin` and
  the secrets `EnvProvider` work on the edge, where previously they read an empty record. Only
  **string** entries reach `runtime.env`, which is contracted as a string record — object bindings
  are filtered out rather than stringified to `[object Object]`. Behaviour on Deno, Node, and Bun is
  unchanged; the option is ignored there.
- **`honoe new --runtime cloudflare-workers`** (Milestone 52) now threads `env` from the `fetch`
  handler into `createApp(env)` and renders `RuntimePlugin({ env })` on that target, bumps the
  scaffolded `compatibility_date` to `2025-09-01` (`import { waitUntil } from 'cloudflare:workers'`
  shipped 2025-08-08, so the previous `2024-09-23` could not import it), and emits commented
  `[[kv_namespaces]]` / `[[r2_buckets]]` stanzas in `wrangler.toml`. Generated output for the Deno,
  Node, and Bun targets is unchanged.

- **`DecoratorPlugin` now prefers the DI container for any class registered in it, with or without
  `@Injectable`.** `instantiate()` required service metadata before consulting the container, so a
  `@Controller` — which carries no `@Injectable` — took the service-registry path even in an
  application with `DiPlugin`, where its dependencies live in the container and not the registry,
  and construction failed outright with "No service registered for capability". The guard
  contradicted the function's own documented behavior. Reachable before this release only for a
  controller whose constructor took arguments; parameter-level `@Inject` makes that composition
  ordinary, which is how it surfaced.
- **`decorator-plugin`'s exported `parseCookies` now delegates to `common`'s `parseCookie`, which
  changes its output in three cases.** The signature is unchanged and no call site needs editing,
  but the values it returns can differ, so read this if you use `@Cookie` or call `parseCookies`
  directly. Each difference is a defect fix rather than a preference:
  - **Values are percent-decoded.** A cookie written by any standards-compliant server (including
    this framework's own `serializeCookie`) was previously returned still-encoded — `@Cookie('x')`
    handed you `a%20b` where the value was `a b`. If you were decoding the result yourself, remove
    that step; double-decoding will now corrupt a value containing a literal `%`.
  - **One layer of RFC 6265 quoting is stripped**, so `sid="abc"` yields `abc` rather than `"abc"`.
  - **A repeated cookie name resolves to the first occurrence, not the last.** Browsers send the
    most specific cookie first, so the first is the one that was meant.

  The alternative was two cookie parsers in the tree, which AI_GUIDELINES §11.1 forbids. Shipping
  the correction during `0.1.x` pre-release rather than freezing the defect follows the precedent of
  the Milestone 14d wire change and the Milestone 30b FCM replacement.

- **`websocket-plugin` and `sse-plugin` now say at startup that rooms and channels are
  process-local** when no realtime backplane is registered — one `info` line naming the limitation,
  the plugin that lifts it, and the transport it needs (`'redis'` or `'messaging'`; the backplane
  plugin's default `'memory'` transport is a single-process bus, so registering it bare would
  silence the notice without fanning anything out). Cross-replica fan-out has shipped since
  `0.1.0-alpha.3`, but a single-replica app and a three-replica app behave identically right up to
  the point where two thirds of your clients silently stop receiving broadcasts, with no error
  raised anywhere. Both READMEs gain a **Scaling beyond one replica** section for the same reason.
  If you run a single replica the line is informational and safe to ignore; registering a backplane
  under the `REALTIME_BACKPLANE` token removes it.

### Fixed

- **`DatabasePlugin({ options: { logQueries: true } })` threw on every repository call whenever a
  real logger was registered** (found in Milestone 52c). `resolveLogger` extracted `logger.debug`
  into a local and invoked it **detached**, so `this` was `undefined` at the call. Both loggers
  `logger-plugin` ships — `ConsoleLogger` and `PinoLogger` — implement `debug` in terms of a private
  `#` field, and a private-field access on an unbound method throws `TypeError`, so the documented
  `logQueries` option could not be used at all with `LoggerPlugin` present. Every existing test
  injected a plain-object logger, where a detached method works fine, which is exactly why no gate
  saw it. `cache-plugin` carries a regression test for the identical bug; `database-plugin` now has
  one too, driving the real `ConsoleLogger` through a running kernel application.

- **Every application failed to boot on Cloudflare Workers** — `packages/kernel`'s request-context
  factory built its never-aborting `ctx.signal` sentinel from a **module-scope**
  `new AbortController()`. workerd refuses that with
  `Disallowed operation called within global scope`, because an `AbortController` is bound to an I/O
  context, so the isolate threw at import time and no handler ever ran. Introduced with
  `IRequestContext.signal` in Milestone 42 and invisible to every gate: the whole suite runs on
  Deno, where a module-scope controller is legal, and the Workers path had only ever been exercised
  through `app.fetch` under Deno rather than under the real runtime. Found by driving the framework
  under `wrangler dev` (workerd) for the first time. The sentinel is now constructed **per
  request**; caching one lazily would not have been a fix either, since workerd then refuses to use
  a controller created for one request on behalf of another. A regression test pins that two
  contexts never share a fallback signal — it fails against the previous code.
- **`@hono-enterprise/cloudflare-plugin` queue reporting reaches a logger registered after the
  plugin** (Milestone 52b) — `WorkersQueueOptions.logger` is a thunk rather than an `ILogger`, for
  the reason `resolveWaitUntil` already takes one: `ctx.logger` resolves lazily through a Proxy that
  answers `undefined` until a logger is registered, and a capability may be registered imperatively
  with no `provides` declaration for the resolver to order against. Capturing the value during
  `register()` would silence every dispatch report in an application whose logger registers later.

- **`honoe new` now refuses a project plan containing the same path twice** (Milestone 36c). The
  overwrite check probes the filesystem, so it could not see a duplicate inside one plan: both files
  were written and the last silently won. A template emitting `deno.json` would have overwritten the
  framework manifest with no warning.
- **The CLI drift gate resolved starter packages to the wrong directory** (Milestone 36c). It mapped
  `@hono-enterprise/<name>` to `packages/<name>`, but the three starters live under
  `packages/starters/`, so any template importing one could not be type-checked. It also rewrote
  every import-map entry, mangling a template's project-local alias (`~/`) into a package path.
- **`websocket-plugin`'s README no longer claims cross-replica fan-out is unimplemented.** It stated
  "fan-out across replicas is a follow-up milestone; today two instances behind a load balancer do
  not share rooms", which stopped being true when `realtime-backplane-plugin` shipped in
  `0.1.0-alpha.3`.
- **`sse-plugin`'s README named a method that does not exist.** Its named-channels example called
  `channel.broadcast(...)`; the committed `SseChannel` contract exposes `publish(...)` and no
  `broadcast`, so the snippet would not compile.
- **`realtime-backplane-plugin`: `RedisBackplane.connect()` no longer leaks a connection on a failed
  open, and is safe to call concurrently.** The connected guard was only set after both connections
  had been constructed, so two overlapping calls each built their own pair — and if the second
  construction threw, the first connection was already live with nothing holding a reference to
  close it. The open is now memoized, so overlapping callers join one attempt and none of them
  returns before `SUBSCRIBE` has actually landed; a failed attempt quits whatever it built, removes
  its own listener from injected clients but does not close them (they belong to the caller), and
  clears the memo so a later call retries. A `close()` arriving mid-open now wins as well: the open
  retires whatever it built instead of publishing two live connections onto a backplane that has
  already shut down, which is what a shutdown during startup would otherwise strand.
  `RealtimeBackplanePlugin` calls `connect()` exactly once and `close()` only from `onClose`, so no
  application behavior changes — this closes the seam for callers driving the transport directly.

### Known limitations

**The Cloudflare surface has not been verified against a deployed Worker.** CI holds no Cloudflare
account, so nothing in the pipeline reaches the platform. It was driven against real **workerd** via
`wrangler dev` during development — Queues with a real `MessageBatch`, a real `ScheduledController`,
`caches.default`, KV, R2, D1, and both Durable Object classes including a real `WebSocketPair`
upgrade and the storage input gate — and that harness is what caught a kernel defect that broke
every application on Workers (fixed here). But those runs were manual and the harness is not
committed, so treat the edge story as well-exercised rather than continuously gated, and verify
against your own account before you depend on it.

**FCM push still has not been exercised against live FCM**, unchanged from `0.1.0-alpha.3`. The HTTP
v1 request is asserted field by field and its RS256 assertion is signed and verified with real Web
Crypto, but no test reaches Google.

**D1 transactions are deferred batches, with two consequences worth knowing before you use them.**
D1 rejects `BEGIN TRANSACTION` outright and `batch()` is its only unit of atomicity, so writes
buffer until commit and flush as one batch. Inside a transaction there is **no
read-your-own-writes** — reads see committed state — and `create()` **requires an explicit primary
key**, because a deferred insert cannot report a generated key to a caller awaiting it before the
flush. Both are documented in PUBLIC_API.md and covered by tests; neither applies outside a
transaction.

All 46 packages are live on JSR at `0.1.0-alpha.4`, published by CI from the tag.

Verified after publishing by querying every package on the registry, then installing `kernel` and
`runtime` from JSR into a throwaway directory — not the workspace, whose import map resolves locally
and would mask a broken published dependency — and serving a request (`200 {"ok":true}`). `common`
resolved transitively at `0.1.0-alpha.4`, which is the only real evidence that the cross-package
specifier bump landed inside the published tarballs: a dry run resolves those from the workspace and
so cannot show it.

Every package also carries a description and runtime-compat flags for the first time. Neither
setting lives in a published version — `deno publish` never touches them — so all 46 pages had shown
an empty description and "Compatibility unknown" through four releases. They are now set from
`scripts/jsr-metadata.ts` and reapplied by `deno task release:set-metadata`, which is idempotent and
refuses to run when a published package has no entry.

### Installing

```bash
deno add jsr:@hono-enterprise/kernel@^0.1.0-alpha.4
deno install -g -A -n honoe jsr:@hono-enterprise/cli@^0.1.0-alpha.4/main
```

Within 24 hours of a release, Deno's minimum-dependency-age policy refuses the version unless you
pass `--min-dep-age 0`.

## [0.1.0-alpha.3] — 2026-07-30

**Two breaking changes ship in this release.** Both are narrow, but you meet them in production
rather than in this file, so they are stated here in full and again under _Changed_.

> **⚠️ Breaking 1 of 2: brokered request-reply changes on the wire.** `request()`/`respond()` move
> from `<topic>` to a derived `rr.req.<topic>` channel, so a responder running `0.1.0-alpha.2` and a
> caller running this version **will not talk to each other**. RPC callers and responders must be
> restarted together, not rolled one at a time. Fire-and-forget `publish`/`subscribe` are
> unaffected, as is every other plugin. If you do not use `request`/`respond`, nothing here applies
> to you.

> **⚠️ Breaking 2 of 2: the FCM push channel takes service-account credentials.**
> `FcmProviderOptions.serverKey` is **replaced** by `{ projectId, clientEmail, privateKey }`, so
> existing config stops compiling. That is deliberate rather than a deprecation: `serverKey`
> addressed the legacy endpoint Google switched off in 2024, so every push sent through it already
> failed. A compile error is the only honest signal. If you do not configure a `push` channel,
> nothing here applies to you.

**Kafka gains request-reply, and five of the known limitations recorded against `0.1.0-alpha.1` are
closed.** Every entry below was a real capability gap rather than a documentation problem, so each
is fixed in code; the alpha.1 list annotates them in place rather than deleting them, because that
section records what was true of that release.

Kafka was not the reason Kafka lacked request-reply: the shared request-reply core minted its own
inbox topic and imposed it on every broker, which only works where topics are cheap and
per-instance-addressable. Brokers now supply their own reply inbox, so Kafka can read a shared reply
topic under a per-instance consumer group instead. The same seam is where a future native AMQP
`replyTo` or NATS JetStream reply-subject transport would plug in. Two defects in the M14c
implementation are fixed alongside it, both consequences of RPC sharing a topic with ordinary
pub/sub.

Alongside that, WebSocket rooms and SSE channels gain cross-replica fan-out, `feature-flags-plugin`
gains a LaunchDarkly provider, and `resilience-plugin` timeouts finally cancel the work they bound.

### Added

- **Kafka now supports brokered request-reply.** `KafkaBroker.request`/`respond` previously rejected
  outright; all five brokers are now reply-capable. Replies travel on a shared reply topic — the new
  `replyTopic` option, default `'messaging.replies'` — read by a consumer group unique to each
  broker instance, so delivery is exclusive to the caller rather than load-balanced across the
  shared default group. **The reply topic must already exist**: `IKafkaFactory` exposes no admin
  surface, so the broker creates no topics. Every instance receives every reply and discards those
  it did not originate; give a high-traffic service its own `replyTopic` to bound that fan-out.
- Each broker now supplies its own reply inbox through an internal seam, rather than having a topic
  string imposed on it by the shared request-reply core. The four brokers that were already
  reply-capable pass a shared helper and are behaviourally unchanged.
- **`notification-plugin` push delivery works again, on FCM HTTP v1.** `FcmProvider` now posts to
  `/v1/projects/{projectId}/messages:send` with an OAuth2 bearer token minted from a service
  account: it signs an RS256 JWT assertion with `runtime.subtle` and caches the token until shortly
  before expiry, so a send costs one request in the steady state. Zero npm dependencies and
  Workers-portable, like the other HTTP providers. A new `FcmTokenSource` export lets you source
  tokens elsewhere (a GCP metadata server, a key-holding broker) instead of from a local key.
- **`@hono-enterprise/realtime-backplane-plugin`** — cross-replica fan-out for WebSocket rooms and
  SSE channels. It registers an `IRealtimeBackplane` under the new `CAPABILITIES.REALTIME_BACKPLANE`
  token, which `websocket-plugin` and `sse-plugin` resolve **optionally** — so adding the plugin is
  the entire change needed to make `ws.room('lobby')` and `sse.channel('news')` reach clients on
  other replicas, and removing it restores in-process behavior with no application change. Four
  transports: `'memory'` (the default, and a real single-process bus rather than a no-op),
  `'messaging'` (over whatever broker is registered under `CAPABILITIES.MESSAGING`, reusing all five
  existing brokers with no new dependency), `'redis'` (pub/sub over an inject-or-lazy `ioredis`),
  and `'custom'`.

  > **Correction, made in `0.1.0-alpha.4`.** "Adding the plugin is the entire change needed" is
  > wrong, and the sentence is left in place because this section records what the release said.
  > `RealtimeBackplanePlugin()` defaults to `transport: 'memory'`, a **single-process** bus, so
  > registering it bare fans nothing out across replicas. You must also choose `'redis'` or
  > `'messaging'`. The memory-default caveat did appear two sentences later, but the headline is
  > what a reader acts on. The same looseness was corrected in the plugin log messages and both
  > plugin READMEs by PR #102; this was the last remaining copy.

- **A LaunchDarkly provider** for `@hono-enterprise/feature-flags-plugin`
  (`provider: 'launchdarkly'`), plus an optional `IFeatureFlags.isEnabledAsync` for callers that can
  await an answer carrying no cold-context caveat.
- **Real cancellation** in `@hono-enterprise/resilience-plugin`: `wrap` hands the protected call an
  `AbortSignal`, and the returned callable accepts an optional caller-owned one.
- **`@hono-enterprise/sdk`** — the client SDK publishes for the first time. Together with the
  realtime backplane above, that brings the published total to **38 packages**. A portable,
  zero-npm-dependency HTTP client for consuming a Hono Enterprise API from a browser or a server:
  `createClient()` returns an `IHttpClient` with one `request<TResponse, TBody>()` method, plus
  bearer and API-key request-interceptor factories, request/response interceptors, retry with
  fixed/exponential backoff honoring a delta-seconds `Retry-After`, a rolling-window circuit
  breaker, and a sliding-window rate limiter. Both the transport (`fetch`) and time
  (`IClientTiming`) are injectable seams, so nothing needs a network or a real clock to test. It
  registers no plugin and resolves no capability token — its only in-repo import is type-level from
  `@hono-enterprise/common`, which re-exports `RetryPolicy`, `CircuitBreakerPolicy`, and
  `BackoffStrategy` through the SDK barrel so consumers need not depend on `common` directly.
  `generateOpenApiClient(document, options?)` is a pure function turning an OpenAPI 3.1 document
  into type-checked TypeScript client source; it throws `OpenApiCodegenError` with the offending
  path and method rather than emitting a client that misbehaves or will not compile.

### Changed

- **BREAKING: `FcmProviderOptions.serverKey` is replaced by service-account fields.** The push
  channel now takes `{ projectId, clientEmail, privateKey }` (or a `tokenSource`) instead of
  `serverKey`. This is not a deprecation: `serverKey` addressed an endpoint Google switched off in
  2024, so every send through it already failed. Existing config becomes a compile error, which is
  the intended signal.

  ```typescript
  // Before — never reached a live endpoint
  push: { provider: 'fcm', options: { serverKey: config.get('FCM_SERVER_KEY') } }

  // After — values come from the service-account JSON
  push: {
    provider: 'fcm',
    options: {
      projectId: config.get('FCM_PROJECT_ID'),
      clientEmail: config.get('FCM_CLIENT_EMAIL'),
      privateKey: config.get('FCM_PRIVATE_KEY'),
    },
  }
  ```

  A `push` channel using the default signer now needs `CAPABILITIES.RUNTIME` (for Web Crypto and the
  clock) and throws during `register` without it, rather than failing on the first notification.

- **BREAKING (wire format): request-reply traffic moved to a derived channel.** `request(topic, …)`
  now publishes to, and `respond(topic, …)` subscribes to, `rr.req.<topic>` instead of `<topic>`. A
  `0.1.0-alpha.2` responder and a later requester **do not interoperate** — during an upgrade,
  restart RPC responders and callers together rather than rolling them one at a time.
  Fire-and-forget `publish`/`subscribe` are unaffected.
- **`IResilienceService.wrap` and `ICircuitBreaker.execute` widened.** `wrap<T>` now takes a
  `ResilientCall<T>` (`(signal: AbortSignal) => Promise<T>`) and returns a `HardenedCall<T>`
  (`(signal?: AbortSignal) => Promise<T>`). **Source-compatible for callers** — a zero-argument
  `() => Promise<T>` is still accepted and `await guarded()` still works — but **breaking for
  implementors**, because `fn` sits in a contravariant position, so an object literal declaring
  `wrap<T>(fn: () => Promise<T>)` no longer satisfies the interface. Implementors add the parameter.
- **`websocket-plugin` and `sse-plugin` `register()` are now async**, awaiting the optional
  backplane subscription. The kernel already awaited an async `register`, so applications are
  unaffected; a test calling `plugin.register(ctx)` directly must now await it.

### Fixed

- **Request envelopes leaked into plain subscribers.** A responder shared the raw topic with
  pub/sub, so a `subscribe('orders', …)` handler received the raw `rr-request` envelope instead of
  the payload. Separate channels fix this at the routing layer.
- **A responder could swallow a competing consumer's message.** Where a responder and an ordinary
  subscriber shared a topic _and_ a queue (competing-consumer delivery), the responder consumed its
  share of the round-robin and its envelope guard discarded anything that was not a request — the
  message vanished with no signal. Fan-out subscribers were unaffected.
- **The reply inbox subscribed without a queue name**, so on a broker that falls back to a shared
  consumer group (Kafka) replies could be delivered to a different instance than the caller, which
  then discarded them by correlation-id lookup — surfacing as an unexplained timeout. Each inbox now
  claims its own queue.
- **Resilience timeouts cancel the work they bound.** `timeout` raced the protected call against a
  timer and left it running; it now aborts the call's signal with the same `TimeoutError` instance
  it rejects with, so a call that forwards the signal to its I/O genuinely stops. Retry stops
  looping on abort and wakes its backoff early — that sleep also no longer leaks a timer handle on
  every attempt — and a bulkhead waiter cancelled while queued leaves the queue and never runs its
  call.
- **Six package pages on jsr.io now show their README.** `cli`, `feature-flags-plugin`,
  `multi-tenancy-plugin`, `openapi-plugin`, `queue-plugin`, and `storage-plugin` rendered a one-line
  blurb instead in `0.1.0-alpha.2`. Not a packaging fault — `/README.md` was in every published
  tarball. JSR's `readmeSource` defaults to `jsdoc` and falls back to README.md only when the
  entrypoint's module doc has no description; deno_doc drops prose that _follows_ a tag, so a block
  opening with `@module` has no description and the README renders, while one whose description
  comes first and ends with `@module` replaces the whole page. Those six were the only
  description-first entrypoints. `deno task release:verify` now enforces `@module`-first, because
  nothing else sees this: the README ships in the tarball, so every gate and
  `deno publish --dry-run` stay green and the loss shows up only on jsr.io.

### Deprecated

- **`MessagingNotSupportedError`** — no broker throws it now that Kafka implements request-reply.
  The export is retained so `instanceof` checks written against `alpha.1`/`alpha.2` keep compiling,
  and will be removed in the next major. Nothing replaces it; delete the branch.

### Notes

One real-time limitation remains, documented rather than silently approximated: `Room.size` /
`SseChannel.size` report **local** membership. A cluster-wide count is inherently asynchronous — it
needs a scatter-gather across replicas — so it cannot satisfy the synchronous committed `size`
getter and wants a separate async method. That is a later milestone.

`RoomBroadcastOptions.except` **is** honored cluster-wide: connection IDs come from `runtime.uuid()`
and are globally unique, so the frame carries the excluded ID and every replica skips it.

A call that ignores its `AbortSignal` still runs to completion; cancellation is cooperative, and the
widened JSDoc says so.

**FCM push has not been exercised against live FCM.** The HTTP v1 rewrite is asserted field by field
— request URL, headers, and body shape — and its RS256 assertion is signed and verified with real
Web Crypto, but no test reaches Google: CI holds no Firebase project. The endpoint and auth scheme
follow Google's documented HTTP v1 contract, and the previous `serverKey` path was provably dead, so
this is strictly an improvement — but if you depend on push, verify it against your own project
before you rely on it, and please report what you find.

All 38 packages are live on JSR at `0.1.0-alpha.3`.

Verified after publishing by querying every package on the registry, then installing `kernel` and
`runtime` from JSR into a throwaway directory — not the workspace, whose import map resolves locally
and would mask a broken published dependency — and serving a request (`200 {"ok":true}`). `common`
resolved transitively at `0.1.0-alpha.3`, which is the only real evidence that the cross-package
specifier bump landed inside the published tarballs: a dry run resolves those from the workspace and
so cannot show it.

The six package pages that shipped `0.1.0-alpha.2` without a visible README were re-checked and now
render theirs. The same check run against their `0.1.0-alpha.2` pages still finds no README content,
so it distinguishes the two rather than passing vacuously.

### Installing

```bash
deno add jsr:@hono-enterprise/kernel@^0.1.0-alpha.3
deno install -g -A -n honoe jsr:@hono-enterprise/cli@^0.1.0-alpha.3/main
```

Within 24 hours of a release, Deno's minimum-dependency-age policy refuses the version unless you
pass `--min-dep-age 0`.

## [0.1.0-alpha.2] — 2026-07-28

**Adds the CLI.** `@hono-enterprise/cli` publishes for the first time, bringing the total to **36
packages**. Every other package is version-bumped so the scope stays on one version — the CLI needs
this, because `honoe new` stamps generated projects with its OWN version as the range for `kernel`,
`runtime`, `common`, and every template plugin. A CLI at `alpha.2` alongside a framework at
`alpha.1` would scaffold projects pinning versions that do not exist.

### Added

- **`@hono-enterprise/cli`** — the `honoe` command: project scaffolding (`honoe new`, with
  `--template rest|microservice` and `--runtime deno|node|bun|cloudflare-workers`), 13 plugin-aware
  code-generation schematics, custom schematics, and dispatch of plugin-registered commands
  (`honoe commands`, `honoe db:migrate`).

### Fixed

- **Package READMEs linked `PUBLIC_API.md` relatively** (`../../PUBLIC_API.md`). JSR resolves a
  README's relative links against `jsr.io/@hono-enterprise/`, so every such link 400'd with
  _"package name must contain only lowercase ascii alphanumeric characters and hyphens"_. All 44
  relative links across 28 package READMEs now use absolute GitHub URLs.
- **`ICliApi`'s JSDoc** described a contract with no consumer; the CLI now reads it.

All 36 packages are live on JSR at `0.1.0-alpha.2`.

Verified after publishing by installing `honoe` from JSR into a clean directory — not the workspace,
whose import map resolves locally — scaffolding a `rest` project with it, generating a controller,
type-checking the result against the published packages, then starting it and serving `/` (`200`),
`/health` (`status: up`), and `/metrics`.

### The release pipeline, which had never worked

This was the first release published by CI. `0.1.0-alpha.1` went out by hand from a terminal,
because the tag-triggered workflow failed on every attempt. Three separate causes, each only visible
by running it:

1. **The publish step lacked `--allow-env`.** `publish-packages.ts` reads `JSR_TOKEN` at startup
   (left unset in CI so the runner's OIDC identity authenticates instead) and died before touching a
   package. The root cause was duplication: `deno.json`'s `release:publish` task always carried the
   right permissions, but the workflow inlined its own `deno run` and that copy drifted. The
   workflow now calls the task.
2. **It also lacked `--allow-net`.** The already-published check that makes a resumed release
   idempotent fetches jsr.io — and it is skipped under `--dry-run`, so a passing dry run proves
   nothing about a real run.
3. **No package was linked to the GitHub repository.** JSR accepts a GitHub Actions OIDC identity
   only for a package it knows belongs to the repo; without the link, `deno publish` uploads and
   then fails with `actorNotAuthorized`. Token-based publishing does not need the link, which is why
   `0.1.0-alpha.1` never surfaced it. `deno task release:link-repos` now does all 36 through the
   API.

None of the three published anything, so the tag stayed re-runnable throughout.

### Installing

```bash
deno add jsr:@hono-enterprise/kernel@^0.1.0-alpha.2
deno install -g -A -n honoe jsr:@hono-enterprise/cli@^0.1.0-alpha.2/main
```

Within 24 hours of a release, Deno's minimum-dependency-age policy refuses the version unless you
pass `--min-dep-age 0`.

## [0.1.0-alpha.1] — 2026-07-26

**First public prerelease.** The framework's kernel, runtime layer, and 30 plugins are implemented
and tested; they publish to [JSR](https://jsr.io) under the `@hono-enterprise` scope.

This is an **alpha**. The public API is not frozen, and breaking changes may land in any subsequent
prerelease without a major-version bump. Do not use it in production.

All 35 packages are live on JSR at `0.1.0-alpha.1`.

Verified after publishing by installing `kernel`, `runtime`, `metrics-plugin`, and
`telemetry-plugin` from JSR into a clean project — not the workspace, whose import map resolves
locally — starting an application, serving a request (`200`), and scraping the `/metrics` endpoint.

The release took two attempts. A JSR scope may create only 20 new packages per rolling 7-day window
by default; the first run created 20 and stopped. JSR raised the quota to 40 on request, and the
remaining 15 followed. Both halves carry the same version, and the publish order guarantees `common`
and `kernel` land before anything that depends on them, so the intermediate state was never
inconsistent.

### Installing a prerelease

JSR does not tag a prerelease as `latest`, so **every specifier must be version-pinned**:

```bash
deno add jsr:@hono-enterprise/kernel@^0.1.0-alpha.1
```

A bare `deno add jsr:@hono-enterprise/kernel` fails with _"has only pre-release versions
available"_. Within 24 hours of a release, Deno's minimum-dependency-age policy additionally refuses
the version unless you pass `--min-dep-age 0`.

### All packages in this release

35 packages, all at `0.1.0-alpha.1`:

**Core** — `common`, `kernel`, `runtime`, `exceptions`, `testing`

**Request path** — `logger-plugin`, `config-plugin`, `validation-plugin`, `http-security-plugin`,
`auth-plugin`

**Data** — `database-plugin`, `cache-plugin`, `storage-plugin`, `multi-tenancy-plugin`

**Messaging & work** — `events-plugin`, `cqrs-plugin`, `messaging-plugin`, `queue-plugin`,
`scheduler-plugin`, `worker-pool-plugin`

**Real-time** — `sse-plugin`, `websocket-plugin`, `react-router-plugin`

**Operations** — `metrics-plugin`, `health-plugin`, `telemetry-plugin`, `audit-plugin`,
`resilience-plugin`, `secrets-plugin`

**Delivery** — `mail-plugin`, `notification-plugin`, `feature-flags-plugin`

**Optional ergonomics** — `di-plugin`, `decorator-plugin`, `openapi-plugin`

### Deliberately excluded

`@hono-enterprise/cli`, `@hono-enterprise/sdk`, and the three starter bundles (`rest-starter`,
`microservice-starter`, `full-stack-starter`) are **not part of this release**. They are stubs that
export nothing; publishing them would put empty pages on JSR, where versions are immutable. They
ship when their milestones land (the CLI is Milestone 34).

### Runtime support

Node.js, Deno, Bun, and Cloudflare Workers, via Hono's `fetch` entry point and the runtime's HTTP
adapters. Individual plugins document their own constraints — SMTP needs raw sockets, worker pools
need real threads, and neither exists on Workers.

Optional heavy dependencies (Prisma, ioredis, amqplib, kafkajs, nodemailer, the OTel SDK, `ws`, …)
are never hard dependencies. Each is injected through plugin options or imported lazily via an
`npm:` specifier, so an application only pays for what it configures.

### Known limitations

> Five entries in this list have since been closed; each is annotated in place rather than deleted,
> because this section records what was true of **this** release. See **[0.1.0-alpha.3]** for the
> work that closed them.

- **`notification-plugin` FCM push is non-functional.** It implements the legacy FCM `serverKey`
  API, which Google decommissioned in 2024. FCM HTTP v1 with service-account JWT signing is a
  follow-up. _(True of this release. Superseded — see [0.1.0-alpha.3](#010-alpha3--2026-07-30),
  where the provider moves to HTTP v1 and push delivery works.)_
- **LaunchDarkly is unsupported** in `feature-flags-plugin`. The LaunchDarkly Node server SDK's
  `variation`/`allFlagsState` are async and cannot satisfy the synchronous committed `isEnabled`
  contract. Use the provider's `'custom'` arm as a bridge. _(True of this release. Superseded — see
  [0.1.0-alpha.3](#010-alpha3--2026-07-30), which adds a `'launchdarkly'` provider and an optional
  `isEnabledAsync`.)_
- **`KafkaBroker` does not support request-reply.** Kafka's consumer-group and auto-commit model
  does not fit the pattern; `request()`/`respond()` throw `MessagingNotSupportedError`. _(True of
  this release. Superseded — see [0.1.0-alpha.3](#010-alpha3--2026-07-30), where Kafka becomes
  reply-capable; the limitation was in the shared request-reply core, not in Kafka.)_
- **Rooms and channels are in-process.** `websocket-plugin` rooms and `sse-plugin` channels are not
  shared across replicas; cross-instance fan-out is a later milestone. _(True of this release.
  Superseded — see [0.1.0-alpha.3](#010-alpha3--2026-07-30), which adds `realtime-backplane-plugin`.
  `Room.size` / `SseChannel.size` remain local-only.)_
- **`resilience-plugin` timeouts do not cancel.** `timeout` races the promise; the wrapped function
  keeps running. _(True of this release. Superseded — see [0.1.0-alpha.3](#010-alpha3--2026-07-30),
  where `wrap` hands the protected call an `AbortSignal` and the timeout aborts it.)_
- **Node and Bun compatibility suites have not run.** They consume the packages through JSR's npm
  compatibility layer and were therefore blocked on this publish — they are unblocked by it, and
  will run before the first stable release. Milestone 40 owns that verification, alongside
  benchmarks and the security audit.

### Milestones in this release

Milestones 0–33 and 41–46. See `ROADMAP.md` on the `develop` branch for scope per milestone and
[PUBLIC_API.md](PUBLIC_API.md) for the full exported surface.

[unreleased]: https://github.com/setu-ts/setu-ts/compare/v0.14.1...HEAD
[0.14.1]: https://github.com/setu-ts/setu-ts/releases/tag/v0.14.1
[0.14.0]: https://github.com/setu-ts/setu-ts/releases/tag/v0.14.0
[0.13.0]: https://github.com/setu-ts/setu-ts/releases/tag/v0.13.0
[0.12.0]: https://github.com/setu-ts/setu-ts/releases/tag/v0.12.0
[0.11.0]: https://github.com/setu-ts/setu-ts/releases/tag/v0.11.0
[0.10.0]: https://github.com/setu-ts/setu-ts/releases/tag/v0.10.0
[0.9.0]: https://github.com/setu-ts/setu-ts/releases/tag/v0.9.0
[0.8.0]: https://github.com/setu-ts/setu-ts/releases/tag/v0.8.0
[0.7.0]: https://github.com/setu-ts/setu-ts/releases/tag/v0.7.0
[0.6.0]: https://github.com/setu-ts/setu-ts/releases/tag/v0.6.0
[0.5.0]: https://github.com/setu-ts/setu-ts/releases/tag/v0.5.0
[0.4.0]: https://github.com/setu-ts/setu-ts/releases/tag/v0.4.0
[0.3.0]: https://github.com/setu-ts/setu-ts/releases/tag/v0.3.0
[0.2.0]: https://github.com/setu-ts/setu-ts/releases/tag/v0.2.0
[0.1.0-alpha.10]: https://github.com/setu-ts/setu-ts/releases/tag/v0.1.0-alpha.10
[0.1.0-alpha.9]: https://github.com/setu-ts/setu-ts/releases/tag/v0.1.0-alpha.9
[0.1.0-alpha.8]: https://github.com/setu-ts/setu-ts/releases/tag/v0.1.0-alpha.8
[0.1.0-alpha.7]: https://github.com/setu-ts/setu-ts/releases/tag/v0.1.0-alpha.7
[0.1.0-alpha.6]: https://github.com/setu-ts/setu-ts/releases/tag/v0.1.0-alpha.6
[0.1.0-alpha.5]: https://github.com/setu-ts/setu-ts/releases/tag/v0.1.0-alpha.5
[0.1.0-alpha.4]: https://github.com/setu-ts/setu-ts/releases/tag/v0.1.0-alpha.4
[0.1.0-alpha.3]: https://github.com/setu-ts/setu-ts/releases/tag/v0.1.0-alpha.3
[0.1.0-alpha.2]: https://github.com/setu-ts/setu-ts/releases/tag/v0.1.0-alpha.2
[0.1.0-alpha.1]: https://github.com/setu-ts/setu-ts/releases/tag/v0.1.0-alpha.1
