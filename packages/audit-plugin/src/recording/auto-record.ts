/**
 * Automatic recording — the subscriptions `AuditPlugin` opens
 * at `onInit` when `record` is configured: against the data-change source for
 * `record.dataChanges` (`CAPABILITIES.DATA_CHANGES` itself, or the derived
 * `data-changes.<connection>` token when a named `DatabasePlugin` instance is
 * named), and against auth-plugin's `CAPABILITIES.AUTH_EVENTS`
 * for `record.authentication` — each sign-in completion, refusal
 * and sign-out the source delivers (best-effort: the source queues
 * events per listener and drops one only when that queue is full, when its
 * request has ended on Workers, or at shutdown),
 * as `{ action, resource: 'session', result, userId?,
 * metadata: { method, occurredAt, reason?, tenantId? } }`.
 *
 * The listener writes through the audit service's own logging path, so
 * redaction and integrity apply exactly as for `log()`, and through the
 * event's scope, so the audit row commits or rolls back with the change it
 * records: a listener rejection — a storage failure — propagates and the data
 * change rolls back with it. No change without its audit row.
 *
 * @module
 * @since 0.14.0
 */
import type {
  AuditEntry,
  AuthenticationEvent,
  CapabilityToken,
  DataChangeEvent,
  DataChangeSubscription,
  EntityKey,
  IAsyncContext,
  IAuditLogger,
  IDataChangeSource,
  IPluginContext,
  IRequestContext,
} from '@setu-ts/common';
import { CAPABILITIES } from '@setu-ts/common';
import type { AuditAttribution, AuditRecordOptions, IAuditStorage } from '../interfaces/index.ts';
import { AuditRecordingUnavailableError } from '../errors.ts';
import { canonicalJson } from '../integrity/integrity.ts';
import { isPlainObject } from '../services/audit-service.ts';
import { warnAtStart } from '../warn-at-start.ts';

/**
 * The one line a failing authentication-record write produces: the message
 * names no event field, because the entry may carry a user id, and no storage
 * error text, because the sink's own message may quote anything it touched.
 *
 * @since 0.14.0
 */
export const AUTHENTICATION_RECORD_WARNING =
  'audit-plugin: failed to record an authentication event in the audit trail; the sign-in is unchanged';

/**
 * The attribution seam the plugin wires when
 * `record.dataChanges.attribute` is configured: the application's hook and
 * the ONE async context its `audit-attribution` middleware installs the
 * request context object into. Both arms exist together or not at all —
 * the plugin builds the carrier at registration and refuses with
 * `AuditAttributionUnavailableError` when the runtime has no
 * `createAsyncContext`.
 *
 * @since 0.14.0
 */
export interface AuditAttributionCarrier {
  /** The application's attribution hook. */
  readonly attribute: AuditAttribution;
  /** The async context the middleware installed the request context into. */
  readonly context: IAsyncContext<IRequestContext | undefined>;
}

/**
 * Opens the data-change recording for one configured `AuditPlugin`.
 *
 * Refuses, by name, when the configured family has no source to subscribe to:
 * the token the source is registered under — `CAPABILITIES.DATA_CHANGES`, or
 * the derived `data-changes.<connection>` a named `DatabasePlugin` instance
 * registers — when no such plugin is, and a storage without
 * `appendIn` when the audit row could not join the write's own transaction.
 * The database storage's own table's EXACT name is removed from the watch
 * list, and the listener skips the audit storage's own writes — they always
 * carry exactly that name, and they are never recorded, whatever the adapter
 * folds or maps. Another name of the audit table listed in the options still
 * records writes the APPLICATION makes through that name (a retention job
 * deleting through it, for instance); only the plugin's own audit rows stay
 * out of the trail. When nothing is left the plugin subscribes to nothing.
 *
 * @param ctx - The plugin context, for the service registry
 * @param logger - The audit service the plugin registered
 * @param storage - The configured storage backend
 * @param options - The validated `record.dataChanges` options
 * @param sourceToken - The data-change source token the subscription reads:
 *   the bare capability or the derived `data-changes.<connection>`, derived
 *   by the plugin exactly the way `DatabasePlugin` derives it
 * @param auditTable - The database storage's own table name, or `undefined`
 *   when the storage is not the database backend
 * @param attribution - The attribution carrier when
 *   `record.dataChanges.attribute` is configured, else `undefined`; with it
 *   the listener calls the hook once per recorded row and merges its
 *   `userId` and `metadata` into the entry
 * @returns The unsubscribe function, called on the plugin's shutdown
 * @throws {AuditRecordingUnavailableError} When no plugin registered
 *   `sourceToken`, or the storage has no `appendIn`
 * @since 0.14.0
 */
export function subscribeToDataChanges(
  ctx: IPluginContext,
  logger: IAuditLogger,
  storage: IAuditStorage,
  options: NonNullable<AuditRecordOptions['dataChanges']>,
  sourceToken: CapabilityToken,
  auditTable: string | undefined,
  attribution: AuditAttributionCarrier | undefined,
): () => void {
  if (!ctx.services.has(sourceToken)) {
    throw new AuditRecordingUnavailableError(
      sourceToken === CAPABILITIES.DATA_CHANGES
        ? 'audit record.dataChanges needs a database plugin registering CAPABILITIES.DATA_CHANGES'
        : `audit record.dataChanges needs a database plugin registering '${sourceToken}'`,
    );
  }
  if (storage.appendIn === undefined) {
    throw new AuditRecordingUnavailableError(
      "audit record.dataChanges needs a storage with appendIn. Use storage: 'database' or give your own store an appendIn method.",
    );
  }
  // The audit storage's own writes are never recorded, even when its table
  // is listed. A storage without a
  // table name excludes nothing — every entity is a string, so `entity !==
  // undefined` holds for each of them. The exact-name filter alone is not
  // enough since per-entity matching goes through the adapter's table key:
  // another name of the audit table (an alias or a case spelling) reaches
  // this subscription, so the listener below also skips any event whose
  // entity IS the audit table — the audit storage always writes under
  // exactly `auditTable`, and the event keeps the name written. Writes the
  // application makes through such an alias still record.
  const entities = options.entities.filter((entity) => entity !== auditTable);
  if (entities.length === 0) {
    // The audit table's exact name was the only entity listed: there is
    // nothing to watch — the audit storage's own writes carry that exact
    // name, and the listener skips them.
    return (): void => {};
  }
  const source = ctx.services.get<IDataChangeSource>(sourceToken);
  checkEntities(ctx, source, entities);
  const subscription: DataChangeSubscription =
    options.before === undefined ? { entities } : { entities, before: options.before };
  return source.subscribe(subscription, (event) =>
    event.entity === auditTable ? Promise.resolve() : recordDataChange(event, logger, attribution),
  );
}

/**
 * Checks the listed names against the database. A wrong name would record
 * nothing, and nobody would notice.
 *
 * @param ctx - The plugin context, for the warning
 * @param source - The database plugin's source
 * @param entities - The names to record
 * @throws {AuditRecordingUnavailableError} When the database knows its
 *   entities and a name is not one of them
 */
function checkEntities(
  ctx: IPluginContext,
  source: IDataChangeSource,
  entities: readonly string[],
): void {
  const unchecked: string[] = [];
  for (const entity of entities) {
    const known = source.hasEntity?.(entity);
    if (known === false) {
      throw new AuditRecordingUnavailableError(
        `audit record.dataChanges.entities names '${entity}', which the database does not have; use the name you pass to getRepository()`,
      );
    }
    if (known === undefined) unchecked.push(`'${entity}'`);
  }
  if (unchecked.length === 0) return;
  warnAtStart(
    ctx,
    `audit-plugin: this database has no list of its entities, so a misspelt name in record.dataChanges.entities records nothing. Check: ${unchecked.join(', ')}.`,
  );
}

/**
 * Records one data change through the service's own logging path:
 * `{ action: event.operation, resource: event.entity, resourceId, before,
 * after, result: 'success' }` written with `{ scope: event.scope }`, so the
 * row joins the change's transaction and redaction and integrity apply
 * exactly as for `log()`. `before` is omitted when the event carries none or
 * a null one; `after` when the event carries none (a delete); `resourceId`
 * when the write carried no key. With an attribution carrier configured, the
 * hook is called once per row and its `userId`/`metadata` merged in first.
 *
 * A rejection — the storage's `appendIn` failing, or the attribution hook
 * throwing or returning a bad shape — propagates unchanged, so the data
 * change rolls back with its audit row.
 *
 * @param event - The write's event
 * @param logger - The audit service the plugin registered
 * @param attribution - The attribution carrier when
 *   `record.dataChanges.attribute` is configured, else `undefined`
 * @returns A promise that settles when the audit row is written, or rejects
 *   with the storage failure or attribution error
 * @since 0.14.0
 */
async function recordDataChange(
  event: DataChangeEvent,
  logger: IAuditLogger,
  attribution: AuditAttributionCarrier | undefined,
): Promise<void> {
  const entry: { -readonly [Key in keyof AuditEntry]: AuditEntry[Key] } = {
    action: event.operation,
    resource: event.entity,
    result: 'success',
  };
  const resourceId = dataChangeResourceId(event.id);
  if (resourceId !== undefined) entry.resourceId = resourceId;
  if (event.before != null) entry.before = event.before;
  if (event.after !== undefined) entry.after = event.after;
  await applyAttribution(entry, attribution);
  await logger.log(entry, { scope: event.scope });
}

/**
 * Applies a hook's attribution to an entry. Promises are awaited before the
 * audit row is written in the caller's transaction.
 *
 * @param entry - The entry receiving userId and metadata
 * @param attribution - The configured hook and request context carrier
 * @returns A promise that settles after the attribution has been applied
 * @throws {TypeError} When the answer is outside the attribution result shape
 * @since 0.14.0
 */
export async function applyAttribution(
  entry: { -readonly [Key in keyof AuditEntry]: AuditEntry[Key] },
  attribution: AuditAttributionCarrier | undefined,
): Promise<void> {
  if (attribution === undefined) return;
  const attributed: unknown = await attribution.attribute(attribution.context.get());
  if (typeof attributed !== 'object' || attributed === null) {
    throw new TypeError('audit record.dataChanges.attribute must return an object');
  }
  // An absent or explicitly `undefined` field contributes nothing; any
  // other wrong shape is the JavaScript caller's mistake, refused here. Each
  // field is read ONCE: a getter cannot pass the check and then hand the
  // entry a different value.
  const { userId, metadata } = attributed as { userId?: unknown; metadata?: unknown };
  if (userId !== undefined) {
    if (typeof userId !== 'string') {
      throw new TypeError('audit record.dataChanges.attribute must return a string userId');
    }
    entry.userId = userId;
  }
  if (metadata !== undefined) {
    if (!isPlainObject(metadata)) {
      throw new TypeError(
        'audit record.dataChanges.attribute must return metadata as a plain object',
      );
    }
    entry.metadata = metadata;
  }
}

/**
 * Maps an event's key to the audit `resourceId`: a string or number id
 * stringifies, a composite record becomes its canonical sorted-key JSON (the
 * same form {@linkcode canonicalAuditJson} produces), and an absent key is
 * omitted.
 *
 * @param id - The event's `id`, when the write carried one
 * @returns The resource id, or `undefined` to omit it
 * @since 0.14.0
 */
export function dataChangeResourceId(id: EntityKey | undefined): string | undefined {
  if (id === undefined) return undefined;
  if (typeof id === 'string' || typeof id === 'number') return String(id);
  return canonicalJson(id);
}

/**
 * Opens the authentication-event recording for one configured `AuditPlugin`:
 * the subscription against `CAPABILITIES.AUTH_EVENTS` that
 * `record.authentication` configures.
 *
 * Refuses, by name, when no auth plugin registered the source: without
 * `signIn` configured, `AuthPlugin` registers no event source and there are
 * no sign-ins to record.
 *
 * @param ctx - The plugin context, for the service registry and the warn line
 * @param logger - The audit service the plugin registered
 * @param storedInLog - Whether the records go to the logger, which then may be
 *   unable to take the warning about a lost one
 * @param request - Carries the running request. An event waits in a queue, so
 *   the request that is running then may be another one: it is cleared here
 * @returns The unsubscribe function, called on the plugin's shutdown
 * @throws {AuditRecordingUnavailableError} When `CAPABILITIES.AUTH_EVENTS`
 *   has no provider
 * @since 0.14.0
 */
export function subscribeToAuthenticationEvents(
  ctx: IPluginContext,
  logger: IAuditLogger,
  storedInLog: boolean,
  request: IAsyncContext<IRequestContext | undefined> | undefined,
): () => void {
  if (!ctx.services.has(CAPABILITIES.AUTH_EVENTS)) {
    throw new AuditRecordingUnavailableError(
      'audit record.authentication needs an auth plugin registering CAPABILITIES.AUTH_EVENTS',
    );
  }
  const source = ctx.services.get(CAPABILITIES.AUTH_EVENTS);
  const record = (event: AuthenticationEvent): Promise<void> =>
    recordAuthenticationEvent(event, logger, ctx, storedInLog);
  return source.subscribe((event) =>
    request === undefined ? record(event) : request.run(undefined, () => record(event)),
  );
}

/**
 * Records one authentication event through the service's own logging path:
 * `{ action: 'sign-in' | 'sign-in-failed' | 'sign-out', resource: 'session',
 * result, userId?, metadata: { method, occurredAt, reason?, tenantId? } }` written WITHOUT a scope —
 * a sign-in is not a data write, so the entry does not join a transaction —
 * and redaction and integrity apply exactly as for `log()`.
 *
 * A storage failure is the trail's problem, never the sign-in's: it is
 * logged at {@linkcode AUTHENTICATION_RECORD_WARNING} — message only — and
 * this resolves, so the sign-in proceeds unchanged and the event source's
 * own listener guard never fires for a sink that is down.
 *
 * With `storage: 'log'` the same message also goes to `runtime.reportError`:
 * the logger that lost the record may lose the warning too.
 *
 * @param event - The sign-in event to record
 * @param logger - The audit service the plugin registered
 * @param ctx - The plugin context, for the warn line and the runtime
 * @param storedInLog - Whether the records go to the logger
 * @since 0.14.0
 */
async function recordAuthenticationEvent(
  event: AuthenticationEvent,
  logger: IAuditLogger,
  ctx: IPluginContext,
  storedInLog: boolean,
): Promise<void> {
  const entry: { -readonly [Key in keyof AuditEntry]: AuditEntry[Key] } = {
    action: authenticationAction(event.type),
    resource: 'session',
    result: event.type === 'sign-in-failed' ? 'failure' : 'success',
    ...(event.userId === undefined ? {} : { userId: event.userId }),
    metadata: {
      method: event.method,
      // The entry's own `timestamp` is when it was recorded, which can be later.
      occurredAt: event.occurredAt,
      ...(event.reason === undefined ? {} : { reason: event.reason }),
      // The request's resolved tenant, when the event carried one — server
      // -side knowledge the audit row keeps with the rest of the event.
      ...(event.tenantId === undefined ? {} : { tenantId: event.tenantId }),
    },
  };
  try {
    await logger.log(entry);
  } catch {
    try {
      ctx.logger?.warn(AUTHENTICATION_RECORD_WARNING);
    } catch {
      // A throwing logger must not abort the listener either.
    }
    if (!storedInLog) return;
    try {
      ctx.runtime.reportError?.({ level: 'warn', msg: AUTHENTICATION_RECORD_WARNING });
    } catch {
      // Nor may an application's own runtime.
    }
  }
}

/**
 * Maps an event's type to the audit `action` vocabulary: the completed
 * sign-in is `'sign-in'`, the refusal `'sign-in-failed'`, the sign-out
 * `'sign-out'`.
 *
 * @param type - The event's type
 * @returns The audit action
 * @since 0.14.0
 */
export function authenticationAction(type: AuthenticationEvent['type']): string {
  switch (type) {
    case 'signed-in':
      return 'sign-in';
    case 'sign-in-failed':
      return 'sign-in-failed';
    case 'signed-out':
      return 'sign-out';
    default: {
      const unreachable: never = type;
      throw new Error(`Unknown authentication event type: ${String(unreachable)}`);
    }
  }
}
