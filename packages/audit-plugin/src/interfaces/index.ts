/**
 * Internal audit storage port — the seam between AuditService and backends.
 *
 * This module is NOT exported from `src/index.ts` directly, but its option
 * types (`AuditPluginOptions`, `AuditStorageType`, `AuditStorageOptions`) are
 * re-exported from the public barrel so apps can type their configuration.
 *
 * @module
 */
import type {
  ILogger,
  IOutboxWriteScope,
  IRequestContext,
  IRedactionService,
  RedactionPolicy,
} from '@setu-ts/common';

/**
 * A stored audit record extends {@linkcode AuditEntry} with an internally
 * assigned `id` (UUID v4) and `timestamp` (wall-clock epoch ms).
 *
 * To work around `exactOptionalPropertyTypes` with inherited optional fields
 * from `AuditEntry`, we redeclare `resourceId`/`userId`/`before`/`after`/
 * `metadata` with `| undefined` so assigning `{ resourceId: undefined }`
 * compiles cleanly.
 */
export interface StoredAuditEntry {
  /** Internally assigned unique identifier (UUID v4). */
  readonly id: string;
  /** Wall-clock epoch milliseconds, assigned by the storage at append. */
  readonly timestamp: number;
  /** The audited action (e.g. `'user.login'`). */
  readonly action: string;
  /** The audited resource type (e.g. `'session'`). */
  readonly resource: string;
  /** The affected resource instance identifier, when known. */
  readonly resourceId?: string | undefined;
  /** The acting principal's identifier, when authenticated. */
  readonly userId?: string | undefined;
  /** Whether the audited operation succeeded or failed. */
  readonly result: 'success' | 'failure';
  /** Resource state before the operation, when captured. */
  readonly before?: Readonly<Record<string, unknown>> | undefined;
  /** Resource state after the operation, when captured. */
  readonly after?: Readonly<Record<string, unknown>> | undefined;
  /** Free-form structured context attached by the caller. */
  readonly metadata?: Readonly<Record<string, unknown>> | undefined;
  /**
   * Keyed integrity stamp: the id of the key that signed this
   * entry and the HMAC-SHA-256 of its canonical JSON, lowercase hex. Absent
   * when the plugin runs without `integrity` configured.
   *
   * @since 0.14.0
   */
  readonly integrity?:
    | {
        readonly keyId: string;
        readonly mac: string;
        /**
         * Reserved for a link to the entry before this one. Nothing writes it
         * yet; an entry that has it verifies only when it was signed with it.
         *
         * @since 0.15.0
         */
        readonly previous?: string;
      }
    | undefined;
}

/**
 * Query criteria for {@linkcode IAuditStorage.query}. Every field is optional
 * and combines as AND. An omitted field does not constrain.
 */
export interface AuditQuery {
  /** Matches entries whose `action` equals this value exactly. */
  action?: string;
  /** Matches entries whose `resource` equals this value exactly. */
  resource?: string;
  /** Matches entries whose `resourceId` equals this value exactly. */
  resourceId?: string;
  /** Matches entries whose `userId` equals this value exactly. */
  userId?: string;
  /** Matches entries whose outcome equals this value. */
  result?: 'success' | 'failure';
  /** Lower time bound, inclusive (epoch ms). */
  from?: number;
  /** Upper time bound, inclusive (epoch ms). */
  to?: number;
  /** Whole count of at least one, applied after filtering and ordering. */
  limit?: number;
}

/**
 * Internal storage port — each backend implements this shape.
 */
export interface IAuditStorage {
  /**
   * Appends a fully stamped and frozen entry to the trail.
   */
  append(entry: StoredAuditEntry): Promise<void>;
  /** Appends through a caller's transaction; absent on non-transactional sinks. */
  appendIn?(scope: IOutboxWriteScope, entry: StoredAuditEntry): Promise<void>;
  /**
   * Returns matching entries ordered ascending by `timestamp`. When `limit`
   * is set, returns the newest `limit` records still in ascending order.
   */
  query(criteria?: AuditQuery): Promise<StoredAuditEntry[]>;
  /** Whether the storage is ready to accept writes. */
  isReady(): boolean;
  /**
   * Reports whether the audit SINK is reachable right now, distinct from
   * whether the backend was constructed.
   *
   * `isReady()` cannot answer this: it is a constant `true` for the memory,
   * database and file backends, so an indicator reading it alone reports `up`
   * for a database whose connection is gone and a file path whose volume has
   * been unmounted — H-70c-1.
   *
   * A `false` means the sink was contacted and did not answer, and an audit
   * trail that is silently not being written is the failure this exists to
   * surface. An `undefined` means the question could not be asked — never
   * read it as healthy.
   *
   * Optional so a third-party backend need not implement it; every backend
   * this package ships does.
   *
   * @returns `true` reachable, `false` contacted and unreachable, `undefined`
   * when reachability cannot be determined
   * @since 0.6.0
   */
  isHealthy?(): Promise<boolean | undefined>;
  /**
   * Drains any in-flight writes on shutdown. Backends that complete each
   * `append` before its promise resolves (memory/log/database) are no-ops;
   * `FileAuditStorage` awaits its serialized write chain so a fire-and-forget
   * `log()` in flight at shutdown is not lost.
   */
  close(): Promise<void>;
}

// ── Structural client interface (database backend) ──────────────────────────

/**
 * Structural shape of an injected database client facade. The DB backend is
 * inject-only — it never touches the `database` capability token.
 */
export interface IAuditDbClient {
  insert(table: string, row: Record<string, unknown>): Promise<void>;
  select(table: string, criteria?: Record<string, unknown>): Promise<Record<string, unknown>[]>;
}

// ── Option types (re-exported from public barrel) ───────────────────────────

/** Storage backend identifier — closed union. */
export type AuditStorageType = 'memory' | 'log' | 'database' | 'file';

/** Options passed to individual storage backends. */
export interface AuditStorageOptions {
  /** Injected `ILogger` for `LogAuditStorage`; overrides the registered logger. */
  logger?: ILogger;
  /** Logger method to emit at (`'info'`/`'warn'`/`'error'`); default `'info'`. */
  level?: 'info' | 'warn' | 'error';
  /** Injected database client for `DatabaseAuditStorage`. */
  client?: IAuditDbClient;
  /** Table name for `DatabaseAuditStorage`; defaults to `'audit_logs'`. */
  table?: string;
  /** JSONL file path for `FileAuditStorage`; defaults to `'./audit.log'`. */
  path?: string;
}

/** Options accepted by the `AuditPlugin` factory. */
export interface AuditPluginOptions {
  /**
   * Where the trail is kept. Without it the trail is kept in memory and lost
   * at each restart, and a warning says so at start. `'memory'` chooses that
   * on purpose, without the warning.
   */
  storage?: AuditStorageType;
  /** Backend-specific options. */
  options?: AuditStorageOptions;
  /**
   * Masks fields of `before`, `after` and `metadata` before they are stored.
   * Without it, `DEFAULT_SECRET_FIELD_PATTERNS` of `@setu-ts/common` is
   * masked: passwords, tokens, keys and cookies. A policy or service of your
   * own replaces that list; `{ fields: {} }` masks no field.
   */
  redaction?: RedactionPolicy | IRedactionService;
  /**
   * Store the id of the running request as `metadata.requestId`. It is the id
   * of the request's log lines and of its `X-Request-Id` header. An entry with
   * a `requestId` of its own keeps it.
   *
   * @default true
   * @since 0.15.0
   */
  requestId?: boolean;
  /**
   * Keyed integrity: every stored entry is signed with an
   * HMAC-SHA-256 over its canonical JSON, and `verifyAuditEntries` checks the
   * trail against the keys. An entry is either literal bytes or an
   * {@linkcode AuditSecretKey} naming a secret read at start — the secrets
   * manager, then configuration and the runtime environment when the manager
   * reports a missing secret. Refused with a
   * `RangeError` when the factory is called if `keys` is empty, an entry has
   * a malformed form, a literal key is shorter than 32 bytes, or `current`
   * names no key. A named key that is not set, or resolves shorter than 32
   * bytes, refuses the START with a `RangeError` — before any entry is
   * written. A named value is read once, at start: rotating it needs a
   * restart.
   *
   * @since 0.14.0
   */
  integrity?: AuditPluginIntegrityOptions;
  /**
   * Automatic recording, opt-in per family: repository writes
   * to the listed entities are recorded inside the write's own transaction,
   * through the database plugin's `CAPABILITIES.DATA_CHANGES` source
   * (`record.dataChanges`), and sign-in events are recorded as they happen,
   * through the auth plugin's `CAPABILITIES.AUTH_EVENTS` source
   * (`record.authentication`). A configured family whose source is absent
   * refuses to start with `AuditRecordingUnavailableError`; a malformed
   * `dataChanges.entities` refuses with a `TypeError` when the factory is
   * called.
   *
   * @since 0.14.0
   */
  record?: AuditRecordOptions;
}

/**
 * Keyed integrity configuration. Every secret is at least 32 bytes
 * — a string counts as its UTF-8 bytes — and no message, log line or error
 * ever contains key bytes.
 *
 * @since 0.14.0
 */
export interface AuditIntegrityOptions {
  /** Secret keys by key id; each at least 32 bytes (a string counts as its UTF-8 bytes). */
  readonly keys: Readonly<Record<string, string | Uint8Array>>;
  /** The key id new entries are signed with; must be a key of `keys`. */
  readonly current: string;
}

/**
 * A key entry that NAMES a secret instead of carrying its bytes: the value
 * behind the name is read once at start, in this order — the secrets manager
 * (`CAPABILITIES.SECRETS`), then configuration (`CAPABILITIES.CONFIG`), then
 * the runtime environment — and must be a string of at least 32 UTF-8 bytes.
 * The name itself is an identifier the operator chose, never a secret: no
 * message, log line or error ever contains the value it names, nor a
 * provider's own error text. A startup message names the class of the
 * provider's error, which is not kept as a `cause`.
 *
 * The value is read once, at start; rotating a named secret needs a restart.
 *
 * @since 0.14.0
 */
export interface AuditSecretKey {
  /**
   * The name the key is read from: the secrets manager first, then
   * configuration, then the runtime environment. A non-empty string.
   */
  readonly secretName: string;
}

/**
 * Keyed integrity configuration for the {@linkcode AuditPlugin} factory:
 * every entry is either a literal key — a `string`, counted as its UTF-8
 * bytes, or a `Uint8Array` — or an {@linkcode AuditSecretKey} naming a
 * secret. Literal entries are measured when the factory is called; named
 * entries are resolved at start, before any entry is written, and the
 * resolved set passes the SAME validation. Every secret is at least 32 bytes
 * — a string counts as its UTF-8 bytes — and no message, log line or error
 * ever contains key bytes.
 *
 * This is what the factory takes; the exported `AuditService` constructor
 * and `verifyAuditEntries` take {@linkcode AuditIntegrityOptions}, whose
 * entries are literal bytes only.
 *
 * @since 0.14.0
 */
export interface AuditPluginIntegrityOptions {
  /**
   * Secret keys by key id: literal bytes, or a name of a secret holding
   * them. Each at least 32 bytes once resolved (a string counts as its UTF-8
   * bytes).
   */
  readonly keys: Readonly<Record<string, string | Uint8Array | AuditSecretKey>>;
  /** The key id new entries are signed with; must be a key of `keys`. */
  readonly current: string;
}

/**
 * Automatic recording configuration. Recording is opt-in per
 * family: `dataChanges` lists the entities whose repository writes become
 * audit entries, and `authentication` turns on the sign-in trail.
 *
 * @since 0.14.0
 */
export interface AuditRecordOptions {
  /** Record repository writes to these entities, inside the write's own transaction. */
  readonly dataChanges?: {
    /**
     * The names you pass to `getRepository()`. With Prisma and Drizzle a name
     * the database does not have refuses the start; other databases have no
     * list of names, and a warning says so at start.
     */
    readonly entities: readonly string[];
    readonly before?: boolean;
    /**
     * The name of a NAMED `DatabasePlugin` instance whose writes this
     * subscription records: the source is resolved from the derived
     * `data-changes.<connection>` token — exactly the way `DatabasePlugin`
     * derives the source its own instance registers, the bare capability for
     * the default instance. A connection no plugin registered refuses with
     * `AuditRecordingUnavailableError` at start; a name outside the token
     * grammar refuses with a `TypeError` when the factory is called.
     *
     * @since 0.14.0
     */
    readonly connection?: string;
    /**
     * Attributes each recorded row to an actor the application decides.
     * The framework itself records no actor: no `userId`, no IP, no user
     * agent, no principal — the hook decides every attributed field, so
     * whether personal data enters the trail is the application's choice.
     * It is called once per recorded row, with the request
     * context object while the write happens inside a request (a principal
     * that authentication middleware sets later is still visible: the hook
     * receives the context object, not a snapshot). The request context
     * travels on the runtime's async context, so work a request schedules —
     * a timer, a `scheduler.delay()` job, an un-awaited promise — still sees
     * that request (and keeps it in memory until it runs) and is attributed
     * to its actor. `undefined` arrives for work not started from a request
     * (a job armed at startup, a script, a lifecycle-hook write) AND for
     * writes outside the middleware onion the priority-15 context encloses —
     * global middleware outside it (the application's error handler at
     * priority 0, both halves) and `onRequest`/`onResponse`/`onError` hooks. A
     * request dispatched in-process from inside another request's handler
     * installs its own context, so its handler's writes are attributed to the
     * inner request; writes outside the inner priority-15 onion — its
     * middleware below 15 and its request hooks — still see the outer request
     * and are attributed to its actor. The hook result's `userId` (when a
     * string) and `metadata` (when a plain object) are merged into the entry;
     * it cannot set or override `action`, `resource`,
     * `resourceId`, `before`, `after` or `result`, which the framework
     * derives from the write itself. A hook that throws — or returns a
     * non-object, a non-string `userId`, or a
     * non-plain-object `metadata` — fails the write exactly like a storage
     * failure: the rejection propagates and the data change rolls back with
     * its audit row.
     * Configuring it adds one global middleware (`audit-attribution`,
     * priority 15) that installs the request context into an async context
     * for the middleware onion it encloses (inner middleware and route
     * handler), and refuses to start with
     * `AuditAttributionUnavailableError` when the runtime exposes no
     * `createAsyncContext`. Without it nothing changes: no middleware, no
     * async context, and recorded entries carry no `userId` or `metadata`.
     *
     * @since 0.14.0
     */
    readonly attribute?: AuditAttribution;
  };
  /**
   * Record sign-in events: every event the auth plugin's
   * `CAPABILITIES.AUTH_EVENTS` source delivers becomes one audit entry
   * through `log()` — not a transaction scope, because a sign-in is not a
   * data write and an audit sink that is down must not turn a good password
   * into a failed login; a storage failure is logged at `warn` and never
   * changes the sign-in. Refused with `AuditRecordingUnavailableError` at
   * start when no auth plugin registered the source, and with a `TypeError`
   * when the factory is called if the value is present and not `true`.
   *
   * @since 0.14.0
   */
  readonly authentication?: true;
}

/**
 * What an {@linkcode AuditAttribution} hook may contribute to one recorded
 * data-change entry: an acting principal and free-form context. Every other
 * field of the entry — `action`, `resource`, `resourceId`, `before`,
 * `after`, `result` — is derived by the framework from the write itself;
 * keys a hook returns beside `userId` and `metadata` are ignored.
 *
 * @since 0.14.0
 */
export interface AuditAttributionResult {
  /** The acting principal's identifier, when the hook knows one. */
  readonly userId?: string;
  /** Free-form structured context attached to the recorded entry. */
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/**
 * The attribution hook `record.dataChanges.attribute`
 * configures. It is called once per recorded row — with the request context
 * object while the write happens inside a request, and with `undefined` for
 * work not started from a request (a job armed at startup, a script). Work a
 * request schedules — a timer, a `scheduler.delay()` job, an un-awaited
 * promise — still carries that request's context and is attributed to its
 * actor.
 *
 * The write awaits the hook inside its transaction. A throw or rejection
 * rolls back the data change and its audit row.
 *
 * @param request - The framework request context the write happened in, or
 *   `undefined` outside a request. The authenticated principal, when one was
 *   set, is at `request.request.user`.
 * @returns What the recorded entry carries, or a promise of it: `userId` when the result has a
 *   string one and `metadata` when it has a plain object. A result that is
 *   not an object, a `userId` that is not a string, or a `metadata` that is
 *   not a plain object fails the write with a `TypeError` whose message names
 *   the hook and the bad field, never the value
 * @since 0.14.0
 */
export type AuditAttribution = (
  request: IRequestContext | undefined,
) => AuditAttributionResult | Promise<AuditAttributionResult>;
