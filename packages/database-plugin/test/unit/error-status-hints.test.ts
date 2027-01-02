/**
 * Which of this package's errors carry an `HttpStatusHint`, and which
 * deliberately do not (M89b, X19-1).
 *
 * Table-driven on purpose: an exported error class added later shows up here
 * as a missing row rather than silently inheriting — or silently missing — a
 * caller-facing status. The split is a decision, not an oversight, and each
 * row states which side it is on and why.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { httpStatusHintOf } from '@setu-ts/common';
import { errorProblems } from '../fixtures/error-problems.ts';

describe('database problem hints', () => {
  for (const [error, status, title, slug, problemTitle, detail] of errorProblems) {
    it(`serves ${slug} field by field`, () => {
      const hint = httpStatusHintOf(error);
      expect(hint?.status).toBe(status);
      expect(hint?.title).toBe(title);
      expect(hint?.detail).toBe(detail);
      expect(hint?.problem?.type).toBe(`https://setu-ts.dev/errors/${slug}`);
      expect(hint?.problem?.title).toBe(problemTitle);
      expect(hint).not.toHaveProperty('message');
      expect(hint?.problem).not.toHaveProperty('message');
      expect(JSON.stringify(hint)).not.toContain('private');
    });
  }
});

import {
  BigtableTransactionScopeError,
  CosmosConcurrentModificationError,
  CosmosTransactionScopeError,
  DatabaseUnavailableError,
  MongoTransactionUnavailableError,
  SerializationConflictError,
  UnsupportedFilterOperatorError,
  UnsupportedIsolationLevelError,
  UnsupportedMigrationError,
  UnsupportedQueryFeatureError,
  UnsupportedRawQueryError,
} from '../../src/errors.ts';

/**
 * A diagnostic of the shape masking exists to stop reaching a caller: it
 * quotes a statement and a bound parameter value (X12-3). Every branded row
 * asserts this string is absent from the served `detail`.
 */
const DIAGNOSTIC = "SELECT * FROM users WHERE ssn = $1 -- ['SECRET-123']";

/** The caller-safe errors and their explicitly chosen HTTP contracts. */
const BRANDED: readonly {
  name: string;
  error: Error;
  status: number;
  title: string;
  detail: string;
}[] = [
  {
    name: 'SerializationConflictError',
    error: new SerializationConflictError(DIAGNOSTIC),
    status: 409,
    title: 'Conflict',
    detail: 'The write conflicted with a concurrent transaction.',
  },
  {
    name: 'DatabaseUnavailableError',
    error: new DatabaseUnavailableError(DIAGNOSTIC),
    status: 503,
    title: 'Service Unavailable',
    detail: 'The database is temporarily unavailable.',
  },
  {
    name: 'UnsupportedIsolationLevelError',
    error: new UnsupportedIsolationLevelError('memory', 'read-committed'),
    status: 501,
    title: 'Not Implemented',
    detail:
      "The requested transaction isolation is not supported by the 'memory' database adapter.",
  },
  {
    name: 'UnsupportedQueryFeatureError',
    error: new UnsupportedQueryFeatureError('order-by', 'dynamodb', DIAGNOSTIC),
    status: 501,
    title: 'Not Implemented',
    detail: "Query feature 'order-by' is not supported by the 'dynamodb' database adapter.",
  },
  {
    name: 'UnsupportedFilterOperatorError (connector known)',
    error: new UnsupportedFilterOperatorError('contains', 'sqlite', DIAGNOSTIC),
    status: 501,
    title: 'Not Implemented',
    detail: "Filter operator 'contains' is not supported on the 'sqlite' connector.",
  },
  {
    name: 'UnsupportedFilterOperatorError (connector undetermined)',
    error: new UnsupportedFilterOperatorError('contains', undefined, DIAGNOSTIC),
    status: 501,
    title: 'Not Implemented',
    detail: "Filter operator 'contains' is not supported by the active database connector.",
  },
  {
    name: 'UnsupportedRawQueryError',
    error: new UnsupportedRawQueryError('mongodb', DIAGNOSTIC),
    status: 501,
    title: 'Not Implemented',
    detail: "Raw queries are not supported by the 'mongodb' database adapter.",
  },
  {
    name: 'UnsupportedMigrationError',
    error: new UnsupportedMigrationError(DIAGNOSTIC),
    status: 501,
    title: 'Not Implemented',
    detail: 'Programmatic migrations are not supported by the current database adapters.',
  },
];

/**
 * The transaction and concurrency errors, which keep the masked `500`.
 *
 * They may legitimately quote backend state, and a concurrency conflict is
 * transient and retryable rather than permanent — a different contract
 * statement from `501 Not Implemented`, deserving its own decision rather
 * than riding a status chosen for a different reason.
 */
const UNBRANDED: readonly { name: string; error: Error }[] = [
  {
    name: 'MongoTransactionUnavailableError',
    error: new MongoTransactionUnavailableError(DIAGNOSTIC),
  },
  { name: 'CosmosTransactionScopeError', error: new CosmosTransactionScopeError(DIAGNOSTIC) },
  {
    name: 'CosmosConcurrentModificationError',
    error: new CosmosConcurrentModificationError(DIAGNOSTIC),
  },
  { name: 'BigtableTransactionScopeError', error: new BigtableTransactionScopeError(DIAGNOSTIC) },
];

describe('database error status hints', () => {
  it('brands every caller-safe error with its chosen status and caller-safe detail', () => {
    for (const { name, error, status, title, detail } of BRANDED) {
      const hint = httpStatusHintOf(error);
      expect(hint, name).toBeDefined();
      expect(hint?.status, name).toBe(status);
      expect(hint?.title, name).toBe(title);
      expect(hint?.detail, name).toBe(detail);
    }
  });

  it('shows an isolation level on one short line, and not in the HTTP detail', () => {
    const level = `first line\nsecond line ${'x'.repeat(100)}`;
    const error = new UnsupportedIsolationLevelError('memory', level);

    expect(error.message).toBe(
      `The 'memory' database adapter does not support "first line\\nsecond line ${'x'.repeat(41)}"… transaction isolation.`,
    );
    expect(httpStatusHintOf(error)?.detail).not.toContain('first line');
    expect(error.level).toBe(level);
  });

  it('composes the detail from framework-chosen fields, never the message', () => {
    // This is what makes the masking exemption safe rather than a widening:
    // the served sentence is built from the feature, operator, connector and
    // adapter names THIS package chose, so it cannot carry driver output.
    for (const { name, error } of BRANDED) {
      const detail = httpStatusHintOf(error)?.detail ?? '';
      expect(detail, name).not.toContain('SECRET');
      expect(detail, name).not.toContain('SELECT');
      expect(detail, name).not.toBe(error.message);
    }
  });

  it('keeps the full diagnostic on the message, for the log', () => {
    // The brand adds a caller-facing sentence; it must not replace the
    // operator-facing one, which `errorHandler` logs.
    for (const { name, error } of BRANDED) {
      // Isolation errors have no driver diagnostic: their message is a
      // package-owned description of the requested level. The query refusal
      // errors below deliberately retain the diagnostic for operator logs.
      if (name === 'UnsupportedIsolationLevelError') continue;
      expect(error.message, name).toBe(DIAGNOSTIC);
    }
  });

  it('brands every caller-caused query-shape feature', () => {
    // The nine `feature` values that describe the query or payload the
    // application just sent. Each is answered `501`.
    for (const feature of [
      'attribute-value',
      'composite-key',
      'cursor-pagination',
      'key',
      'nested-path',
      'offset',
      // Both spellings ship: dynamo says `orderBy`, bigtable says `order-by`.
      'order-by',
      'orderBy',
      'row-key',
      'update',
    ]) {
      const hint = httpStatusHintOf(
        new UnsupportedQueryFeatureError(feature, 'dynamodb', DIAGNOSTIC),
      );
      expect(hint?.status, feature).toBe(501);
      expect(hint?.detail, feature).toBe(
        `Query feature '${feature}' is not supported by the 'dynamodb' database adapter.`,
      );
    }
  });

  it('does NOT brand a configuration or deployment feature', () => {
    // `UnsupportedQueryFeatureError` is shared by two kinds of refusal (M89b
    // code review, Qodo finding 3). These four describe the DEPLOYMENT, not
    // the request, so they keep the masked `500` that is correct for an
    // internal fault. Branding them made a blank `columnFamily` answer every
    // request `501 "Query feature 'mapping' is not supported …"` — a lie
    // twice over, since nothing about the query was unsupported.
    for (const feature of ['mapping', 'endpoint', 'date-encoding', 'transaction']) {
      const error = new UnsupportedQueryFeatureError(feature, 'bigtable', DIAGNOSTIC);
      expect(httpStatusHintOf(error), feature).toBeUndefined();
      // Still the same class with the same structured fields — only the
      // caller-facing status changes.
      expect(error.feature, feature).toBe(feature);
    }
  });

  it('does NOT brand a feature value nobody has classified', () => {
    // The safe default, and the reason the allowlist is an allowlist: a
    // feature name added by a future adapter keeps the masked `500` it would
    // have had, rather than silently inventing a caller-facing status for
    // what might be an internal fault.
    const error = new UnsupportedQueryFeatureError('some-future-feature', 'dynamodb', DIAGNOSTIC);

    expect(httpStatusHintOf(error)).toBeUndefined();
  });

  it('leaves the transaction and concurrency errors unbranded', () => {
    for (const { name, error } of UNBRANDED) {
      expect(httpStatusHintOf(error), name).toBeUndefined();
    }
  });

  it('keeps the structured fields the detail is composed from', () => {
    // The detail is derived rather than stored, so a consumer branching with
    // `instanceof` still reads the identifiers directly.
    expect(new UnsupportedQueryFeatureError('offset', 'bigtable', 'x').feature).toBe('offset');
    expect(new UnsupportedQueryFeatureError('offset', 'bigtable', 'x').adapter).toBe('bigtable');
    expect(new UnsupportedFilterOperatorError('contains', 'sqlite', 'x').operator).toBe('contains');
    expect(new UnsupportedFilterOperatorError('contains', 'sqlite', 'x').connector).toBe('sqlite');
    expect(new UnsupportedRawQueryError('cosmos', 'x').adapter).toBe('cosmos');
    expect(new UnsupportedMigrationError('x').name).toBe('UnsupportedMigrationError');
  });
});
