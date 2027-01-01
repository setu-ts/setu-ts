/**
 * The HTTP idempotency middleware: the numbered check order of plan §3.6, the
 * failure classification of §3.8, the record codec of §3.10 and the derived key
 * of §3.12.
 *
 * @module
 */
import type {
  IdempotencyClaimResult,
  IRequestContext,
  MiddlewareFunction,
  ResponseSnapshot,
} from '@setu-ts/common';
import {
  authenticationFailureInit,
  formEncodingOf,
  respondWithError,
  usablePrincipal,
} from '@setu-ts/common';
import {
  IDEMPOTENCY_DERIVED_KEY_STATE_KEY,
  IDEMPOTENCY_KEY_IN_USE_PROBLEM,
  IDEMPOTENCY_KEY_REUSED_PROBLEM,
  RELEASE_STATUSES,
} from '../constants.ts';
import { readRequestForm } from '../core/form.ts';
import { deriveHash } from '../core/hash.ts';
import { parseKeyValue } from '../core/key.ts';
import { requestFingerprint } from '../core/fingerprint.ts';
import type { ResolvedRouteOptions } from '../core/options.ts';
import type { RecordOmissionReason } from '../core/record.ts';
import {
  decodeHttpRecord,
  encodeHttpRecord,
  IdempotencyRecordError,
  replay,
} from '../core/record.ts';
import { isRolledBackError } from '../core/rolled-back.ts';
import { awaitSentAnswer } from '../core/sent-answer.ts';
import type { ServiceDeps } from '../service/idempotency-service.ts';
import { describeThrown, safeLog } from '../core/safe-log.ts';

/** The warn message shared by every lease-lapse settle. */
const LEASE_LAPSED = 'idempotency lease lapsed before completion; the work may have run twice';

/**
 * The most distinct (reason, namespace) pairs one middleware instance warns
 * about. It bounds the memory a caller sending distinct paths can pin (M109a
 * audit F1) while still warning per route when one instance serves several.
 */
const OMISSION_WARNING_LIMIT = 256;

/** Logged once, when {@linkcode OMISSION_WARNING_LIMIT} is reached. */
const OMISSION_WARNINGS_SUPPRESSED =
  'idempotency: further recorded-without-body warnings from this middleware are suppressed';

/** Why a recorded response dropped its body/headers, and the warn to emit. */
const OMISSION_WARNINGS: Readonly<Record<string, string>> = {
  stream: 'idempotency: a streaming response is recorded without its body',
  size: 'idempotency: the response body exceeds maxResponseBytes and is recorded without its body',
  'store-limit': 'idempotency: the record exceeds the store limit and is recorded without its body',
  redaction: 'idempotency: the response body is not a JSON object and is recorded without its body',
  'redaction-failed':
    'idempotency: redacting the response body failed and it is recorded without its body',
};

/** The extracted client key, distinguishing a missing key from an invalid one. */
type KeyExtraction =
  | { readonly state: 'value'; readonly value: string }
  | { readonly state: 'missing' }
  | { readonly state: 'invalid' };

/** Reads the key from the resolved source (step 2). */
async function extractKey(
  ctx: IRequestContext,
  resolved: ResolvedRouteOptions,
): Promise<KeyExtraction> {
  const source = resolved.key;
  if (typeof source === 'function') {
    const value: unknown = await source(ctx);
    if (value === undefined) return { state: 'missing' };
    return typeof value === 'string' ? { state: 'value', value } : { state: 'invalid' };
  }
  if ('header' in source) {
    const value = ctx.request.headers.get(source.header);
    return value === null ? { state: 'missing' } : { state: 'value', value };
  }
  const rawContentType = ctx.request.headers.get('content-type');
  if (formEncodingOf(rawContentType) !== undefined) {
    const form = await readRequestForm(ctx, rawContentType);
    const field = form.get(source.bodyField);
    if (field === undefined) return { state: 'missing' };
    return typeof field === 'string' ? { state: 'value', value: field } : { state: 'invalid' };
  }
  const body = await ctx.request.json();
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return { state: 'invalid' };
  }
  const field = (body as Record<string, unknown>)[source.bodyField];
  if (field === undefined) return { state: 'missing' };
  return typeof field === 'string' ? { state: 'value', value: field } : { state: 'invalid' };
}

/**
 * Builds the HTTP idempotency middleware for one route.
 *
 * @param deps - The service dependencies
 * @param resolved - The resolved route options
 * @returns The middleware
 */
export function createHttpMiddleware(
  deps: ServiceDeps,
  resolved: ResolvedRouteOptions,
): MiddlewareFunction {
  // One warning per (reason, namespace), capped. The default namespace carries
  // the request path, so an uncapped set grew one entry per distinct path an
  // authenticated caller sent (M109a audit F1). Keying by the reason alone
  // fixed that but silenced every route after the first when one
  // `idempotent()` instance is shared across routes (round 2, N1). So the
  // namespace stays in the key, and the set stops at
  // OMISSION_WARNING_LIMIT entries, after which one line says further
  // warnings are suppressed.
  const warned = new Set<string>();
  let suppressedNoticeLogged = false;

  const warnOmitted = (omitted: RecordOmissionReason, namespace: string): void => {
    const warning = OMISSION_WARNINGS[omitted];
    const seen = `${omitted}\n${namespace}`;
    if (warning === undefined || warned.has(seen)) return;
    if (warned.size < OMISSION_WARNING_LIMIT) {
      warned.add(seen);
      safeLog(deps.logger, 'warn', warning, { namespace });
    } else if (!suppressedNoticeLogged) {
      suppressedNoticeLogged = true;
      safeLog(deps.logger, 'warn', OMISSION_WARNINGS_SUPPRESSED, {
        limit: OMISSION_WARNING_LIMIT,
      });
    }
  };

  const release = async (key: string, token: string, namespace: string): Promise<void> => {
    try {
      if ((await deps.store.release(key, token)) === 'lost') {
        safeLog(deps.logger, 'warn', LEASE_LAPSED, { namespace });
      }
    } catch (error) {
      safeLog(deps.logger, 'error', 'idempotency release failed', { error: describeThrown(error) });
    }
  };
  const complete = async (
    key: string,
    token: string,
    record: string,
    namespace: string,
  ): Promise<void> => {
    try {
      if ((await deps.store.complete(key, token, record, resolved.ttlMs)) === 'lost') {
        safeLog(deps.logger, 'warn', LEASE_LAPSED, { namespace });
      }
    } catch (error) {
      safeLog(deps.logger, 'error', 'idempotency complete failed', {
        error: describeThrown(error),
      });
    }
  };
  const recordSnapshot = async (
    key: string,
    token: string,
    namespace: string,
    snapshot: ResponseSnapshot,
  ): Promise<void> => {
    const encoded = encodeHttpRecord(snapshot, resolved, deps.store.maxRecordBytes);
    if (encoded.omitted !== undefined) warnOmitted(encoded.omitted, namespace);
    await complete(key, token, encoded.record, namespace);
  };

  return async (ctx, next) => {
    // 1. Safe method.
    const method = ctx.request.method.toUpperCase();
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return next();

    // 2. Key extraction.
    const extraction = await extractKey(ctx, resolved);

    // 3. Missing key with `required: false` passes BEFORE the principal check.
    if (extraction.state === 'missing' && resolved.required === false) return next();

    // 4. Principal. A user without a usable id would share one key namespace
    // with every other such user, so it is refused before a key is claimed.
    const user = usablePrincipal(ctx.request.user);
    if (user === undefined && ctx.request.user !== undefined && ctx.request.user !== null) {
      throw new TypeError(
        "idempotency-plugin: ctx.request.user has no usable 'id'; it must be a non-empty string.",
      );
    }
    // Nobody could tell who the caller is. In optional mode the key would
    // otherwise be claimed in the namespace every anonymous caller shares.
    const failure = user === undefined ? authenticationFailureInit(ctx) : undefined;
    if (failure !== undefined) {
      respondWithError(ctx, failure);
      return;
    }
    if (resolved.principal === 'required' && user === undefined) {
      respondWithError(ctx, {
        status: 401,
        title: 'Unauthorized',
        detail: 'Idempotent requests require an authenticated principal',
      });
      return;
    }

    // 5. Missing / invalid key.
    if (extraction.state === 'missing') {
      respondWithError(ctx, {
        status: 400,
        title: 'Bad Request',
        detail: 'This request requires an idempotency key',
      });
      return;
    }
    if (extraction.state === 'invalid') {
      respondWithError(ctx, {
        status: 400,
        title: 'Bad Request',
        detail: 'The idempotency key is not valid',
      });
      return;
    }
    const clientKey = parseKeyValue(extraction.value);
    if (clientKey === undefined) {
      respondWithError(ctx, {
        status: 400,
        title: 'Bad Request',
        detail: 'The idempotency key is not valid',
      });
      return;
    }

    // 6. Fingerprint.
    const fingerprint = await requestFingerprint(deps.runtime.subtle, ctx, resolved.fingerprint);

    // 7. Scope, key and claim.
    const tenantId = ctx.request.tenant?.id ?? '';
    const principalId = user?.id ?? '';
    const namespace = resolved.namespace ?? `${ctx.request.method} ${ctx.request.path}`;
    const key = await deriveHash(deps.runtime.subtle, [
      'http',
      tenantId,
      principalId,
      namespace,
      clientKey,
    ]);
    const scope = await deriveHash(deps.runtime.subtle, ['http', tenantId, principalId]);
    const token = deps.runtime.uuid();

    let claim: IdempotencyClaimResult;
    try {
      claim = await deps.store.claim({
        key,
        scope,
        fingerprint,
        token,
        leaseMs: resolved.leaseMs,
        ttlMs: resolved.ttlMs,
      });
    } catch (error) {
      safeLog(deps.logger, 'error', 'idempotency claim failed', { error: describeThrown(error) });
      respondWithError(ctx, {
        status: 503,
        title: 'Service Unavailable',
        detail: 'The idempotency store is unavailable',
      });
      return;
    }

    // 8. Outcomes.
    switch (claim.outcome) {
      case 'fingerprint-mismatch':
        respondWithError(ctx, {
          status: 422,
          title: 'Unprocessable Entity',
          detail: 'The idempotency key was already used with a different request',
          problem: IDEMPOTENCY_KEY_REUSED_PROBLEM,
        });
        return;
      case 'in-progress':
        ctx.response.header('Retry-After', '1');
        respondWithError(ctx, {
          status: 409,
          title: 'Conflict',
          detail: 'A request with this idempotency key is still being processed',
          problem: IDEMPOTENCY_KEY_IN_USE_PROBLEM,
        });
        return;
      case 'capacity-exceeded':
        respondWithError(ctx, {
          status: 429,
          title: 'Too Many Requests',
          detail: 'Too many idempotency keys are held for this caller',
        });
        return;
      case 'completed': {
        const decoded = decodeHttpRecord(claim.record, resolved);
        if (decoded instanceof IdempotencyRecordError) {
          safeLog(deps.logger, 'error', 'idempotency record rejected', { error: decoded.message });
          respondWithError(ctx, {
            status: 503,
            title: 'Service Unavailable',
            detail: 'The idempotency store is unavailable',
          });
          return;
        }
        return replay(ctx, decoded);
      }
      case 'claimed': {
        if (claim.takeover) {
          safeLog(deps.logger, 'warn', 'idempotency claim took over a lapsed lease', { namespace });
        }
        ctx.state.set(IDEMPOTENCY_DERIVED_KEY_STATE_KEY, key);
        const answer = awaitSentAnswer(ctx);
        try {
          await next();
        } catch (error) {
          if (
            resolved.onUnknownOutcome === 'release' ||
            isRolledBackError(error) ||
            typeof ctx.defer !== 'function'
          ) {
            await release(key, token, namespace);
            throw error;
          }
          // The kernel runs this cleanup after the error answer is written, and
          // only once the handler has ended: a time limit can answer before
          // that, and the handler then writes over `ctx.response`. So the answer
          // is the one kept when it was sent. No kept 504 means the answer had
          // another status when the plugin's `onResponse` hook ran, or that the
          // kernel's own failure path answered before it. The cleanup never
          // throws. A 504 that could not be recorded keeps the claim until its
          // lease ends, because the work may have been done.
          ctx.defer(async () => {
            try {
              if (answer.timeout !== undefined) {
                await recordSnapshot(key, token, namespace, answer.timeout);
              } else {
                await release(key, token, namespace);
              }
            } catch (settleError) {
              safeLog(deps.logger, 'error', 'idempotency deferred settlement failed', {
                error: describeThrown(settleError),
              });
            }
          });
          throw error;
        }
        // A 504 already kept here was sent by a time limit outside this
        // middleware. The handler's answer is late and may carry that status.
        if (answer.timeout !== undefined && resolved.onUnknownOutcome !== 'release') {
          await recordSnapshot(key, token, namespace, answer.timeout);
          return;
        }
        const snapshot = ctx.response.snapshot();
        const status = snapshot.status;
        if (status < 200 || status >= 500 || RELEASE_STATUSES.includes(status)) {
          await release(key, token, namespace);
          return;
        }
        await recordSnapshot(key, token, namespace, snapshot);
        return;
      }
    }
  };
}
