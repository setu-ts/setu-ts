/**
 * GraphQL-over-WebSocket handler implementing graphql-transport-ws.
 *
 * State machine over {@linkcode IWebSocketService.route()}: init/ack,
 * ping/pong, subscribe registry, next/error/complete per protocol.
 *
 * @module
 * @since 0.3.0
 */

import { callbackAnswers, observeCallback } from '@setu-ts/common/checks';
import { websocketOptions } from '../../interfaces/option-checks.ts';
import type { ParseError } from '../../http/request-parser.ts';
import { parseRequestMembers } from '../../http/request-parser.ts';
import type {
  GraphqlConnectionInfo,
  GraphqlOperationContext,
  GraphqlRequestParams,
  IGraphqlService,
  IRuntimeServices,
  IWebSocketConnection,
  TimerHandle,
  WebSocketConnectionContext,
  WebSocketHandlers,
} from '@setu-ts/common';
import { createRedactionService, serializeError } from '@setu-ts/common';
import type { IApqResolver } from '../../apq/apq-resolver.ts';
import { callerErrorOf, statusHintOf } from '../../security/mask-errors.ts';
import type { ActiveSource, ActiveSources } from '../active-sources.ts';
import type { GraphqlWsTransportOptions } from '../../interfaces/options.ts';
import {
  CLOSE_DUPLICATE_SUBSCRIBE,
  CLOSE_FORBIDDEN,
  CLOSE_IDLE_TIMEOUT,
  CLOSE_INIT_TIMEOUT,
  CLOSE_INVALID_MESSAGE,
  CLOSE_SUBSCRIBE_BEFORE_ACK,
  CLOSE_TOO_MANY_INITS,
  decodeFrame,
  encodeFrame,
  GQL_COMPLETE,
  GQL_CONNECTION_ACK,
  GQL_CONNECTION_INIT,
  GQL_ERROR,
  GQL_NEXT,
  GQL_PING,
  GQL_PONG,
  GQL_SUBSCRIBE,
} from './ws-protocol.ts';

/** The `conn.data` key holding the per-connection state machine. */
const WS_STATE_ENTRY = '__wsState';
const SUBSCRIPTION_BUFFER_LIMIT = 1024 * 1024;
const SUBSCRIPTION_BUFFER_POLL_MS = 50;

/** One in-flight or streaming operation, keyed by its id. */
interface SubscriptionEntry {
  iterator: AsyncIterator<unknown> | null;
  suppressed: boolean;
  /**
   * The registry entry shutdown releases the source through; set together
   * with `iterator`, when the operation became a live stream.
   */
  source?: ActiveSource;
}

/** Per-connection state machine. */
interface ConnectionState {
  /** Whether `connection_ack` has been sent. */
  acknowledged: boolean;
  /** Whether `connection_init` was received and accepted. */
  initialized: boolean;
  closed: boolean;
  /**
   * Operations in flight or streaming, keyed by id.
   *
   * An entry is created BEFORE the operation is dispatched, so a client
   * `complete` arriving while a single-result operation is still resolving can
   * suppress its result — which the protocol requires and which is impossible
   * if only live streams are tracked.
   */
  subscriptions: Map<string, SubscriptionEntry>;
  /** Init timeout handle. */
  initTimer: TimerHandle | null;
  /** Heartbeat interval handle. */
  heartbeatTimer: TimerHandle | null;
  /** The GraphqlConnectionInfo built from the upgrade. */
  connectionInfo: GraphqlConnectionInfo;
  /** Whether a ping was sent and nothing has arrived from the client since. */
  awaitingReply: boolean;
}

/**
 * Release a subscription source without letting the release escape, and
 * return a promise that settles when the release did.
 *
 * Called fire-and-forget from a client `complete` and from socket close, and
 * awaited by the shutdown registry. A `return()` that rejects — a cursor whose
 * close fails — would otherwise be an unhandled rejection, which ends the
 * process by default; one that throws synchronously would stop the caller
 * before it freed the id or released the remaining subscriptions. The failure
 * is reported, never rethrown. (The SSE transport also never lets a release
 * escape, but has no logger to report it.)
 *
 * @param iterator - The subscription's source iterator
 * @param onFailure - Receives a failed release, once
 * @returns A promise that settles when the release did
 */
function releaseIterator(
  iterator: AsyncIterator<unknown>,
  onFailure: (error: unknown) => void,
): Promise<void> {
  try {
    const released = iterator.return?.();
    if (released === undefined) {
      return Promise.resolve();
    }
    return Promise.resolve(released).then(
      () => undefined,
      (error: unknown) => {
        onFailure(error);
      },
    );
  } catch (error: unknown) {
    onFailure(error);
    return Promise.resolve();
  }
}

/** Masks URL userinfo in a record written to the runtime's last-resort sink. */
const URL_USERINFO_MASK = createRedactionService({ fields: {} });

/**
 * Create WebSocket handlers for graphql-transport-ws.
 *
 * @param graphqlService - The GraphQL service
 * @param wsOptions - WebSocket transport options
 * @param runtime - Runtime services, for the init-timeout and heartbeat timers
 * @param apqResolver - APQ resolver, so a hash-only `subscribe` answers
 *   `PERSISTED_QUERY_NOT_FOUND` rather than a parse error; `null` when APQ is off
 * @param logger - Where a server fault thrown in the subscribe phase is logged;
 *   without one it goes to `runtime.reportError`, the sink the kernel uses for an
 *   unhandled HTTP request error when no logger is registered
 * @param activeSources - The registry shutdown uses to release live sources;
 *   absent when subscriptions are configured without one
 * @returns WebSocket handlers
 */
export function createWsHandlers(
  graphqlService: IGraphqlService,
  wsOptions: GraphqlWsTransportOptions,
  runtime: IRuntimeServices,
  apqResolver: IApqResolver | null = null,
  logger?: { error: (msg: string, err?: unknown) => void; warn?: (msg: string) => void },
  activeSources?: ActiveSources,
): WebSocketHandlers {
  const { connectionInitWaitMs = 3000, heartbeatMs = 0, onConnect } = websocketOptions(wsOptions);
  // One warning per handler set; a client can repeat a refused connection.
  const answers = callbackAnswers('graphql-plugin', 'onConnect', () => ({
    warn: (message) => logger?.warn?.(message),
    debug: () => {},
  }));
  let lastWarning = -Infinity;
  let suppressed = 0;
  const warnConnectFailure = (error: unknown): void => {
    if (logger?.warn === undefined) return;
    const now = runtime.hrtime();
    if (now - lastWarning < 60_000) {
      suppressed++;
      return;
    }
    lastWarning = now;
    const omitted = suppressed;
    suppressed = 0;
    observeCallback(
      () => {
        const message = error instanceof Error ? error.message : 'Callback failed';
        logger.warn?.(
          `GraphQL onConnect failed: ${message}${omitted === 0 ? '' : ` (${omitted} omitted)`}`,
        );
      },
      () => {},
    );
  };

  // A server fault from the subscribe phase, or a failed source release, is
  // reported once, to the plugin's logger or, when there is none, to the
  // runtime's last-resort sink with URL userinfo masked (no LoggerPlugin
  // redaction runs there).
  const report = (msg: string, error: unknown): void => {
    try {
      if (logger !== undefined) {
        logger.error(msg, error);
        return;
      }
      runtime.reportError?.(
        URL_USERINFO_MASK.redactRecord({ level: 'error', msg, ...serializeError(error) }),
      );
    } catch {
      // Reporting must never replace the reply to the client.
    }
  };
  const reportSubscribeFailure = (error: unknown): void => {
    report('GraphQL WebSocket subscribe failed', error);
  };
  // A source whose release fails may be leaking a cursor or a watch: say so.
  const reportReleaseFailure = (error: unknown): void => {
    report('GraphQL WebSocket subscription release failed', error);
  };

  /**
   * Releases everything a connection holds: its timers and every live
   * subscription source. Both the socket-close path and the heartbeat's idle
   * close run it, so it is safe to run twice — a second run finds the timers
   * cleared and the map empty and does nothing.
   */
  const releaseConnection = (conn: IWebSocketConnection): void => {
    const state = conn.data.get(WS_STATE_ENTRY) as ConnectionState | undefined;
    if (state === undefined) {
      return;
    }
    state.closed = true;
    if (state.initTimer !== null) {
      runtime.clearTimeout(state.initTimer);
      state.initTimer = null;
    }
    if (state.heartbeatTimer !== null) {
      runtime.clearInterval(state.heartbeatTimer);
      state.heartbeatTimer = null;
    }
    for (const sub of state.subscriptions.values()) {
      sub.suppressed = true;
      // A live stream's release is memoized on its registry entry, so a
      // shutdown that released it first is not asked to `return()` again.
      if (sub.iterator !== null && sub.source !== undefined) {
        // The promise cannot reject: `releaseIterator` reports its own failure.
        void sub.source.release();
      }
    }
    state.subscriptions.clear();
  };

  return {
    onOpen: (conn: IWebSocketConnection, context: WebSocketConnectionContext) => {
      // A principal the upgrade authenticated is shared with the default
      // resolver context, unless an onConnect hook established its own
      // identity on `conn.data` first.
      if (context.user !== undefined && !conn.data.has('user')) {
        conn.data.set('user', context.user);
      }

      // Build connection info
      const baseConnectionInfo: Partial<GraphqlConnectionInfo> &
        Pick<GraphqlConnectionInfo, 'id' | 'headers' | 'query' | 'data'> = {
        id: conn.id,
        headers: context.headers,
        query: context.query,
        data: conn.data,
      };
      const connectionInfo: GraphqlConnectionInfo = {
        ...baseConnectionInfo,
        ...(context.protocol !== undefined ? { protocol: context.protocol } : {}),
      };

      // Set up initial state on connection data
      const state: ConnectionState = {
        acknowledged: false,
        initialized: false,
        closed: false,
        subscriptions: new Map(),
        initTimer: null,
        heartbeatTimer: null,
        connectionInfo,
        awaitingReply: false,
      };

      conn.data.set(WS_STATE_ENTRY, state);

      // Start init timeout
      state.initTimer = runtime.setTimeout(() => {
        if (state.closed || !conn.isOpen) return;
        state.closed = true;
        conn.close(CLOSE_INIT_TIMEOUT, 'Connection initialisation timeout');
      }, connectionInitWaitMs);

      // Start heartbeat if configured. Each tick pings; a client that answers
      // — or sends any message at all — stays. One that stays silent for a
      // whole interval after a ping is released and closed.
      if (heartbeatMs > 0) {
        state.heartbeatTimer = runtime.setInterval(() => {
          if (state.closed || !conn.isOpen) {
            return;
          }
          if (state.awaitingReply) {
            releaseConnection(conn);
            try {
              conn.close(CLOSE_IDLE_TIMEOUT, 'Idle timeout');
            } catch {
              // `close` may throw on a socket that died mid-interval; nothing
              // may escape the timer.
            }
            return;
          }
          try {
            conn.send(encodeFrame({ type: GQL_PING }));
          } catch {
            // Connection likely closed
          }
          state.awaitingReply = true;
        }, heartbeatMs);
      }
    },

    onMessage: async (conn: IWebSocketConnection, raw: string | Uint8Array) => {
      const state = conn.data.get(WS_STATE_ENTRY) as ConnectionState | undefined;
      if (!state || state.closed) {
        return;
      }

      // Any frame from the client, a pong included, answers the heartbeat.
      state.awaitingReply = false;

      const str = typeof raw === 'string' ? raw : new TextDecoder().decode(raw);
      const frame = decodeFrame(str);

      if (!frame) {
        conn.close(CLOSE_INVALID_MESSAGE, 'Invalid message');
        return;
      }

      switch (frame.type) {
        case GQL_CONNECTION_INIT: {
          if (state.initialized) {
            state.closed = true;
            conn.close(CLOSE_TOO_MANY_INITS, 'Too many init requests');
            return;
          }

          state.initialized = true;
          // Build connection info with payload
          state.connectionInfo = {
            ...state.connectionInfo,
            ...(frame.payload ? { connectionParams: frame.payload } : {}),
          };

          // Without a hook nothing is awaited: a client may send its first
          // subscribe right behind the init, so the ack is sent in this turn.
          let accepted = true;
          if (onConnect !== undefined) {
            let answer: unknown;
            let failure: { readonly error: unknown } | undefined;
            try {
              answer = await onConnect(state.connectionInfo);
            } catch (error) {
              failure = { error };
            }
            if (state.closed || !conn.isOpen) return;
            if (failure === undefined) {
              accepted = answers.yesNo(answer, false, true);
            } else {
              warnConnectFailure(failure.error);
              accepted = false;
            }
          }
          if (state.initTimer !== null) {
            runtime.clearTimeout(state.initTimer);
            state.initTimer = null;
          }
          if (!accepted) {
            state.closed = true;
            conn.close(CLOSE_FORBIDDEN, 'Forbidden');
            return;
          }

          conn.send(encodeFrame({ type: GQL_CONNECTION_ACK }));
          state.acknowledged = true;
          break;
        }

        case GQL_PING:
          if (conn.isOpen) {
            conn.send(encodeFrame({ type: GQL_PONG }));
          }
          break;

        case GQL_PONG:
          // Client pong — satisfies idle clock, nothing else needed
          break;

        case GQL_SUBSCRIBE: {
          if (!state.acknowledged) {
            conn.close(CLOSE_SUBSCRIBE_BEFORE_ACK, 'Subscribe before acknowledged');
            return;
          }

          if (frame.id === undefined) {
            conn.close(CLOSE_INVALID_MESSAGE, 'Subscribe missing id');
            return;
          }

          if (state.subscriptions.has(frame.id)) {
            conn.close(CLOSE_DUPLICATE_SUBSCRIBE, `Subscriber for ${frame.id} already exists`);
            return;
          }

          const payload = frame.payload as Record<string, unknown> | undefined;
          const id = frame.id;

          // Request members are refused through the same parser the HTTP
          // route uses, so a `variables`, `extensions` or `operationName` of
          // the wrong type gets the same message and code. The refusal
          // answers this id with an `error` frame; the socket stays open, the
          // id was never claimed, and the operation never runs.
          let members: Omit<GraphqlRequestParams, 'query'>;
          try {
            members = parseRequestMembers(payload ?? {});
          } catch (error) {
            const { message, code } = error as ParseError;
            if (conn.isOpen) {
              conn.send(
                encodeFrame({
                  type: GQL_ERROR,
                  id,
                  payload: [{ message, extensions: { code } }],
                }),
              );
            }
            return;
          }

          // Build request params
          const params: GraphqlRequestParams = {
            query: typeof payload?.query === 'string' ? payload.query : '',
            ...members,
          };

          // Claim the id BEFORE any await. The protocol says a client
          // `complete` that arrives while a single-result operation is still
          // resolving must suppress that result, which is unreachable if the
          // id is only registered once a live stream exists.
          const entry: SubscriptionEntry = {
            iterator: null,
            suppressed: false,
          };
          state.subscriptions.set(id, entry);

          // A late cleanup must never remove a later operation that reused
          // this id after the client completed this one: delete only while the
          // map still holds THIS operation's entry.
          const release = (): void => {
            if (state.subscriptions.get(id) === entry) state.subscriptions.delete(id);
          };
          // The WS path supplies the connection as the operation context.
          const subscribeWithContext = (): ReturnType<IGraphqlService['subscribe']> => {
            const context: GraphqlOperationContext = { connection: state.connectionInfo };
            return graphqlService.subscribe(params, context);
          };

          // A throw from APQ resolution or from the service (an application
          // validation rule that throws, `buildContext` refusing the caller, a
          // cache store that is down) must not reach `onError`, where it would
          // hang the operation silently and keep the id claimed until close.
          // Only the awaited calls sit inside the `try`: a failed `send` of a
          // reply is not a subscribe failure and must not earn a second frame.
          let resolved:
            | { readonly kind: 'refused'; readonly message: string; readonly code: string }
            | {
                readonly kind: 'outcome';
                readonly outcome: Awaited<ReturnType<IGraphqlService['subscribe']>>;
              };
          try {
            // Resolve APQ before subscribing so a hash-only request gets
            // PERSISTED_QUERY_NOT_FOUND rather than a parse error.
            if (apqResolver !== null) {
              const apqResult = await apqResolver.resolve({
                query: params.query,
                ...(params.extensions ? { extensions: params.extensions } : {}),
              });
              if (apqResult.ok) {
                params.query = apqResult.query;
              }
              resolved = apqResult.ok
                ? { kind: 'outcome', outcome: await subscribeWithContext() }
                : { kind: 'refused', message: apqResult.message, code: apqResult.code };
            } else {
              resolved = { kind: 'outcome', outcome: await subscribeWithContext() };
            }
          } catch (error) {
            release();
            // A caller error (a 4xx status hint) keeps its code and safe
            // detail, as on HTTP and SSE; anything else is a server fault:
            // reported, and answered with the masked internal error.
            const callerError = callerErrorOf(error, statusHintOf(error));
            if (callerError === undefined) {
              reportSubscribeFailure(error);
            }
            if (!entry.suppressed && conn.isOpen) {
              conn.send(
                encodeFrame({
                  type: GQL_ERROR,
                  id,
                  payload: [
                    callerError ?? {
                      message: 'Internal server error',
                      extensions: { code: 'INTERNAL_SERVER_ERROR' },
                    },
                  ],
                }),
              );
            }
            return;
          }

          if (resolved.kind === 'refused') {
            release();
            if (!entry.suppressed && conn.isOpen) {
              conn.send(
                encodeFrame({
                  type: GQL_ERROR,
                  id,
                  payload: [{ message: resolved.message, extensions: { code: resolved.code } }],
                }),
              );
            }
            return;
          }
          const { outcome } = resolved;

          // The client completed (or the socket closed) while we were
          // resolving: send nothing.
          if (entry.suppressed || !conn.isOpen) {
            release();
            if (outcome.kind === 'stream') {
              releaseIterator(outcome.stream[Symbol.asyncIterator](), reportReleaseFailure);
            }
            return;
          }

          if (outcome.kind === 'error') {
            // Request error: emit `error` and NO `complete` — the protocol
            // states the error message terminates the operation on its own.
            release();
            conn.send(
              encodeFrame({
                type: GQL_ERROR,
                id,
                payload: outcome.result.errors ?? [],
              }),
            );
            return;
          }

          if (outcome.kind === 'single') {
            // Query/mutation: one next, then complete
            release();
            conn.send(encodeFrame({ type: GQL_NEXT, id, payload: outcome.result }));
            conn.send(encodeFrame({ type: GQL_COMPLETE, id }));
            return;
          }

          // Stream: start pumping. The release is memoized on the entry so
          // the client `complete`, the socket close, and shutdown all share
          // one `return()` — and shutdown awaits that release.
          entry.iterator = outcome.stream[Symbol.asyncIterator]();
          const iterator = entry.iterator;
          let releasing: Promise<void> | undefined;
          const releaseStream = (): Promise<void> => {
            if (releasing === undefined) {
              // Tracked until the release has settled, so a shutdown that
              // starts meanwhile still waits for it.
              releasing = releaseIterator(iterator, reportReleaseFailure).finally(() =>
                activeSources?.remove(source),
              );
            }
            return releasing;
          };
          const source: ActiveSource = {
            end: () => {
              entry.suppressed = true;
            },
            release: releaseStream,
          };
          entry.source = source;
          activeSources?.add(source);
          void pumpWsSubscription(conn, id, iterator, state, entry, releaseStream, runtime)
            // A source that finished by itself is never released.
            .finally(() => {
              if (releasing === undefined) activeSources?.remove(source);
            });
          break;
        }

        case GQL_COMPLETE: {
          if (frame.id !== undefined) {
            const sub = state.subscriptions.get(frame.id);
            if (sub) {
              sub.suppressed = true;
              // Release the iterator when one already exists; when the
              // operation is still resolving, `suppressed` is what stops it.
              if (sub.iterator !== null && sub.source !== undefined) {
                // The promise cannot reject: the release reports its own failure.
                void sub.source.release();
              }
              state.subscriptions.delete(frame.id);
            }
          }
          break;
        }

        default:
          // PROTOCOL.md: "Receiving a message of a type or format which is not
          // specified in this document will result in an immediate socket
          // closure with the event 4400". The ignore rule applies to unknown
          // IDs, not to unknown types — `next`, `error`, and `connection_ack`
          // are server-to-client and are invalid inbound.
          conn.close(CLOSE_INVALID_MESSAGE, `Invalid message type: ${frame.type}`);
          break;
      }
    },

    onClose: (conn: IWebSocketConnection) => {
      // Release the init-timeout and heartbeat timers so a closed socket does
      // not keep scheduling work (and so a `setInterval` heartbeat does not
      // outlive the connection), and release every active subscription source
      // so the producer's resources (DB watch / timer / event listener) are
      // freed. The heartbeat's idle close runs the same release.
      releaseConnection(conn);
    },

    onError: () => {
      // Handled by close path
    },
  };
}

/**
 * Pumps a subscription stream once the socket has room to buffer more data.
 */
async function pumpWsSubscription(
  conn: IWebSocketConnection,
  id: string,
  iterator: AsyncIterator<unknown>,
  state: ConnectionState,
  entry: SubscriptionEntry,
  release: () => Promise<void>,
  runtime: IRuntimeServices,
): Promise<void> {
  // E2: terminal .catch() so a conn.send throw in the catch block does not
  // become an unhandled rejection.
  //
  // Suppression is read from THIS operation's own entry, before each `next()`
  // and again once it settles: after a client `complete` the id may already
  // belong to a later operation, and a source that fires late must send
  // nothing — neither a `next` nor a `complete` — under that id.
  try {
    while (true) {
      while (
        !entry.suppressed &&
        conn.isOpen &&
        (conn.bufferedAmount ?? 0) > SUBSCRIPTION_BUFFER_LIMIT
      ) {
        await new Promise<void>((resolve) => {
          runtime.setTimeout(resolve, SUBSCRIPTION_BUFFER_POLL_MS);
        });
      }
      if (entry.suppressed) break;
      if (!conn.isOpen) {
        void release();
        break;
      }

      const { done, value } = await iterator.next();
      if (entry.suppressed) {
        break;
      }
      if (done) {
        if (conn.isOpen) {
          conn.send(encodeFrame({ type: GQL_COMPLETE, id }));
        }
        break;
      }

      if (conn.isOpen) {
        conn.send(
          encodeFrame({
            type: GQL_NEXT,
            id,
            payload: value,
          }),
        );
      }
    }
  } catch {
    // The iterator misbehaved, so the stream ends here: release the source,
    // or it leaks once the entry below is gone (close can no longer reach it).
    // A client `complete` already released it: a pull that rejects because of
    // that close must not close it a second time.
    if (!entry.suppressed) void release();
    // The service already converts a source failure into a final MASKED
    // payload, so reaching here means the iterator itself misbehaved. The
    // message is deliberately generic: a raw `err.message` here is how the
    // subscription path came to publish internals the HTTP path masks.
    // Once the client completed this operation, nothing more goes out under
    // its id — not even this error (the id may belong to a later operation).
    if (!entry.suppressed && conn.isOpen) {
      try {
        conn.send(
          encodeFrame({
            type: GQL_ERROR,
            id,
            payload: [
              {
                message: 'Internal server error',
                extensions: { code: 'INTERNAL_SERVER_ERROR' },
              },
            ],
          }),
        );
      } catch {
        // send may throw after isOpen was true (race); swallow to avoid
        // an unhandled rejection.
      }
    }
  } finally {
    // Only this operation's own entry: the id may already belong to a later
    // operation the client started after completing this one.
    if (state.subscriptions.get(id) === entry) state.subscriptions.delete(id);
  }
}
