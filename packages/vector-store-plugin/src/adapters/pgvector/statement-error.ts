/**
 * Turns a failed pgvector statement into the error the store throws. A
 * Drizzle query wrapper carries the statement text and bound values, and a
 * driver error with an SQLSTATE can carry a value in its message, detail or
 * other fields, so the wrapper is unwrapped and an SQLSTATE error is rebuilt
 * with only its name, code and message; a refused value (class 22) gets a fixed message.
 *
 * @module
 */
import { toBackendFault } from '@setu-ts/common';

/** How many Drizzle query wrappers to unwrap. */
const MAX_WRAPPER_STEPS = 8;

/**
 * Converts a failed statement error for throwing from `PgVectorStore`.
 *
 * A Drizzle query wrapper is unwrapped to its `cause`, a backend fault is
 * classified from the unwrapped error, and an unwrapped error with an
 * SQLSTATE code is rebuilt with only its name, code and message. Anything
 * else is returned as the unwrapped error itself.
 *
 * @param error - The thrown value
 * @returns The error to throw
 * @internal
 */
export function statementFault(error: unknown): unknown {
  let unwrapped: unknown = error;
  for (let step = 0; step < MAX_WRAPPER_STEPS; step += 1) {
    if (!isQueryWrapper(unwrapped)) break;
    const cause = (unwrapped as { readonly cause?: unknown }).cause;
    if (cause === undefined) {
      unwrapped = new Error('the statement failed');
      break;
    }
    unwrapped = cause;
  }
  // Still a wrapper after the last step: it holds the bound values, so it is not passed on.
  if (isQueryWrapper(unwrapped)) unwrapped = new Error('the statement failed');
  const fault = toBackendFault(unwrapped, 'vector-store-plugin: pgvector');
  if (fault !== undefined) return fault;
  const sqlstate = sqlstateOf(unwrapped);
  if (sqlstate !== undefined) return rebuildSqlstate(sqlstate);
  return unwrapped;
}

/** Whether a value is a Drizzle query wrapper: an Error with own `query` and `params`. */
function isQueryWrapper(value: unknown): value is Error {
  if (!(value instanceof Error)) return false;
  const record = value as unknown as Record<string, unknown>;
  return (
    Object.hasOwn(value, 'query') &&
    typeof record['query'] === 'string' &&
    Object.hasOwn(value, 'params') &&
    Array.isArray(record['params'])
  );
}

/** The name, code and message of an error with an own five-character SQLSTATE code. */
interface Sqlstate {
  readonly name: string;
  readonly code: string;
  readonly message: string;
}

function sqlstateOf(error: unknown): Sqlstate | undefined {
  if (!(error instanceof Error) || !Object.hasOwn(error, 'code')) return undefined;
  const code = (error as { readonly code?: unknown }).code;
  if (!isSqlstateCode(code)) return undefined;
  return {
    name: typeof error.name === 'string' ? error.name : 'Error',
    code,
    message: typeof error.message === 'string' ? error.message : '',
  };
}

/** Whether a value is exactly five characters, each `0-9` or `A-Z`. */
function isSqlstateCode(value: unknown): value is string {
  if (typeof value !== 'string' || value.length !== 5) return false;
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (!((unit >= 48 && unit <= 57) || (unit >= 65 && unit <= 90))) return false;
  }
  return true;
}

function rebuildSqlstate({ name, code, message }: Sqlstate): Error {
  const result = new Error(
    code.startsWith('22') ? `the database refused a value (${code})` : message,
  );
  result.name = name;
  (result as unknown as { code: string }).code = code;
  return result;
}
