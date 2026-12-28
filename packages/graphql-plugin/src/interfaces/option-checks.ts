import { describeValueKind, optionChecks } from '@setu-ts/common/checks';
import { GraphqlSchemaError } from '../errors/graphql-errors.ts';
import type {
  GraphqlSseTransportOptions,
  GraphqlSubscriptionsOptions,
  GraphqlWsTransportOptions,
} from './options.ts';

/** Reads GraphQL configuration.
 * @since 0.15.0
 */
export const checks: ReturnType<typeof optionChecks> = optionChecks('graphql-plugin');

/** Reads GraphQL schema configuration.
 * @since 0.15.0
 */
export const schemaChecks: ReturnType<typeof optionChecks> = optionChecks('graphql-plugin', {
  error: (message) => new GraphqlSchemaError(message),
});

/** Reads schema text. White space around it is ordinary in a multi-line string.
 * @since 0.15.0
 */
export function schemaText(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'string' && value.trim() !== '') return value;
  throw new GraphqlSchemaError(
    `graphql-plugin: 'typeDefs' must be a non-blank string; received ` +
      `${typeof value === 'string' ? 'a blank string' : describeValueKind(value)}.`,
  );
}

/** Copies the application's validation rules.
 * @since 0.15.0
 */
export function validationRules(value: unknown[] | undefined): unknown[] | undefined {
  return checks.functionList('validationRules', value as (() => unknown)[] | undefined)?.slice();
}

/** Reads a document or request count, with zero disabling the limit.
 * @since 0.15.0
 */
export function count(name: string, value: unknown, fallback: number): number {
  const selected = value === undefined ? fallback : value;
  if (!Number.isSafeInteger(selected) || (selected as number) < 0) {
    throw new RangeError(`graphql-plugin: ${name} must be a non-negative integer.`);
  }
  return selected as number;
}

/** Reads the configuration for both subscription transports.
 * @since 0.15.0
 */
export function subscriptionOptions(options: GraphqlSubscriptionsOptions | undefined):
  | {
      websocket: ReturnType<typeof websocketOptions> | false;
      sse: ReturnType<typeof sseOptions> | false;
    }
  | undefined {
  const checked = checks.object('subscriptions', options);
  if (checked === undefined) return undefined;
  const { websocket, sse } = checked;
  return {
    websocket: websocket === false ? false : websocketOptions(websocket),
    sse: sse === false ? false : sseOptions(sse),
  };
}

/** Reads the WebSocket transport configuration.
 * @since 0.15.0
 */
export function websocketOptions(
  options: GraphqlWsTransportOptions | undefined,
): GraphqlWsTransportOptions {
  options = checks.object('subscriptions.websocket', options);
  const path = checks.path('subscriptions.websocket.path', options?.path);
  const onConnect = checks.func('subscriptions.websocket.onConnect', options?.onConnect);
  return {
    ...(path === undefined ? {} : { path }),
    ...(onConnect === undefined ? {} : { onConnect: onConnect.bind(options) }),
    connectionInitWaitMs:
      checks.timerMs('connectionInitWaitMs', options?.connectionInitWaitMs) ?? 3000,
    heartbeatMs: checks.timerMs('heartbeatMs', options?.heartbeatMs, { zero: true }) ?? 0,
  };
}

function sseOptions(options: GraphqlSseTransportOptions | undefined): GraphqlSseTransportOptions {
  options = checks.object('subscriptions.sse', options);
  const path = checks.path('subscriptions.sse.path', options?.path);
  return {
    ...(path === undefined ? {} : { path }),
    heartbeatMs: checks.timerMs('heartbeatMs', options?.heartbeatMs, { zero: true }) ?? 0,
  };
}
