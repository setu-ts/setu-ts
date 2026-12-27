import { optionChecks, withHttpStatusHint } from '@setu-ts/common';
import type { AuditQuery } from './interfaces/index.ts';

/** Shared audit option checks. @since 0.15.0 */
export const checks: ReturnType<typeof optionChecks> = optionChecks('audit-plugin');

/** Checks the selected audit emission level. @since 0.15.0 */
export function readAuditLevel(value: unknown): 'info' | 'warn' | 'error' | undefined {
  return checks.oneOf('level', value, ['info', 'warn', 'error']);
}

/** Checks the file name supplied to file audit storage. @since 0.15.0 */
export function readAuditPath(value: unknown): string | undefined {
  return checks.text('path', value);
}

/** Checks the table name supplied to database audit storage. @since 0.15.0 */
export function readAuditTable(value: unknown): string | undefined {
  return checks.text('table', value);
}

/** A refused query. Its values usually come from a request, so an answer is a 400. */
function queryRefusal(message: string): TypeError {
  return withHttpStatusHint(new TypeError(message), {
    status: 400,
    title: 'Bad Request',
    detail: 'The audit query is not valid.',
  });
}

const queryChecks = optionChecks('audit-plugin', {
  error: () =>
    queryRefusal(
      'audit-plugin: query accepts string filters, a success or failure result, finite epoch milliseconds for from and to, and a whole limit of at least 1.',
    ),
});

function queryText(value: unknown): string | undefined {
  if (value === undefined || typeof value === 'string') return value;
  throw queryRefusal('audit-plugin: query text filters must be strings.');
}

/** Reads and checks a query before the sink is contacted. @since 0.15.0 */
export function readAuditQuery(criteria: AuditQuery | undefined): AuditQuery | undefined {
  if (criteria === undefined) return undefined;
  const source = queryChecks.required.object('query', criteria);
  const action = queryText(source.action);
  const resource = queryText(source.resource);
  const resourceId = queryText(source.resourceId);
  const userId = queryText(source.userId);
  const result = queryChecks.oneOf('result', source.result, ['success', 'failure']);
  const from = queryChecks.number('from', source.from);
  const to = queryChecks.number('to', source.to);
  const limit = queryChecks.number('limit', source.limit, { min: 1, integer: true });
  return {
    ...(action === undefined ? {} : { action }),
    ...(resource === undefined ? {} : { resource }),
    ...(resourceId === undefined ? {} : { resourceId }),
    ...(userId === undefined ? {} : { userId }),
    ...(result === undefined ? {} : { result }),
    ...(from === undefined ? {} : { from }),
    ...(to === undefined ? {} : { to }),
    ...(limit === undefined ? {} : { limit }),
  };
}
