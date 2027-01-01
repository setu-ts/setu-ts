/**
 * `statementFault` unwraps Drizzle query wrappers and rebuilds SQLSTATE
 * driver errors with only their name, code and message.
 */
import { describe, expect, it } from 'vitest';
import { DrizzleQueryError } from 'drizzle-orm';
import {
  BackendUnavailableError,
  VectorCollectionMismatchError,
  VectorCollectionUnknownError,
  VectorDimensionError,
  VectorFilterError,
  VectorOperationUnsupportedError,
  VectorRecordError,
  VectorScopeInvalidError,
  VectorScopeRequiredError,
  VectorVersionConflictError,
  toBackendFault,
} from '@setu-ts/common';
import { statementFault } from '../../src/adapters/pgvector/statement-error.ts';

const MARKER = 'MARKER-VALUE-7f3a';

/** Walks own properties (enumerable or not), including message, stack and cause. */
function expectMarkerAbsent(value: unknown, seen: Set<object> = new Set()): void {
  if (typeof value === 'string') {
    expect(value).not.toContain(MARKER);
    return;
  }
  if (value === null || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  for (const key of Object.getOwnPropertyNames(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor !== undefined && 'value' in descriptor) {
      expectMarkerAbsent(descriptor.value, seen);
    }
  }
  for (const symbol of Object.getOwnPropertySymbols(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, symbol);
    if (descriptor !== undefined && 'value' in descriptor) {
      expectMarkerAbsent(descriptor.value, seen);
    }
  }
}

function driverError(message: string, code: string, detail = `detail holds ${MARKER}`): Error {
  return Object.assign(new Error(message), {
    code,
    detail,
    where: `where ${MARKER}`,
    parameters: [MARKER],
    query: `select ${MARKER}`,
    severity: 'ERROR',
  });
}

function wrappedDriver(driver: Error, params: readonly unknown[] = [MARKER]): DrizzleQueryError {
  return new DrizzleQueryError('INSERT INTO "vs_documents" VALUES ($1)', [...params], driver);
}

describe('statementFault', () => {
  it.each([
    ['22021', `invalid byte sequence for encoding: "${MARKER}"`, true],
    ['22P02', `invalid input syntax for type integer: "${MARKER}"`, true],
    ['23502', 'null value in column "id" violates not-null constraint', false],
  ])('rebuilds SQLSTATE %s with only name, code and message', (code, message, isClass22) => {
    const driver = driverError(message, code);
    const result = statementFault(wrappedDriver(driver)) as Error & { code?: unknown };
    expect(result).toBeInstanceOf(Error);
    expect(result).not.toBe(driver);
    expect(result.name).toBe(driver.name);
    expect(result.code).toBe(code);
    expect(result.message).toBe(isClass22 ? `the database refused a value (${code})` : message);
    for (const field of ['cause', 'detail', 'where', 'query', 'parameters', 'params']) {
      expect(Object.hasOwn(result, field)).toBe(false);
    }
    expectMarkerAbsent(result);
    const again = statementFault(result) as Error & { code?: unknown };
    expect(again).not.toBe(result);
    expect(again.name).toBe(result.name);
    expect(again.code).toBe(result.code);
    expect(again.message).toBe(result.message);
    expect(Object.getOwnPropertyNames(again).sort()).toEqual(
      Object.getOwnPropertyNames(result).sort(),
    );
  });

  it('rebuilds 42P01 and 40P01, which toBackendFault does not classify', () => {
    for (const [code, message] of [
      ['42P01', 'relation "vs_documents" does not exist'],
      ['40P01', 'deadlock detected'],
    ] as const) {
      const driver = driverError(message, code);
      expect(toBackendFault(driver, 'vector-store-plugin: pgvector')).toBeUndefined();
      const result = statementFault(wrappedDriver(driver)) as Error & { code?: unknown };
      expect(result).not.toBe(driver);
      expect(result.name).toBe('Error');
      expect(result.code).toBe(code);
      expect(result.message).toBe(message);
      expect(Object.hasOwn(result, 'detail')).toBe(false);
      expect(Object.hasOwn(result, 'cause')).toBe(false);
      expectMarkerAbsent(result);
    }
  });

  it('turns ECONNREFUSED inside a wrapper into a backend fault caused by the driver', () => {
    const driver = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), {
      code: 'ECONNREFUSED',
    });
    const result = statementFault(wrappedDriver(driver));
    expect(result).toBeInstanceOf(BackendUnavailableError);
    expect((result as Error).cause).toBe(driver);
    expectMarkerAbsent(result);
  });

  it('returns an unwrapped error with no code unchanged', () => {
    const driver = new Error('something broke');
    expect(statementFault(wrappedDriver(driver))).toBe(driver);
    const plain = new Error('syntax error');
    expect(statementFault(plain)).toBe(plain);
  });

  it('turns a wrapper without a cause into a generic failure', () => {
    const result = statementFault(new DrizzleQueryError('SELECT 1', [MARKER])) as Error;
    expect(result).toBeInstanceOf(Error);
    expect(result.message).toBe('the statement failed');
    expect(Object.hasOwn(result, 'cause')).toBe(false);
    expectMarkerAbsent(result);
  });

  it('unwraps nested wrappers and keeps no wrapper after eight steps', () => {
    const driver = driverError('null value in column "id" violates not-null constraint', '23502');
    let nested: unknown = driver;
    for (let depth = 0; depth < 3; depth += 1) {
      nested = new DrizzleQueryError('INSERT INTO t VALUES ($1)', [MARKER], nested as Error);
    }
    const result = statementFault(nested) as Error & { code?: unknown };
    expect(result.code).toBe('23502');
    expect(result.message).toBe(driver.message);
    expectMarkerAbsent(result);

    let deep: unknown = driver;
    for (let depth = 0; depth < 8; depth += 1) {
      deep = new DrizzleQueryError('INSERT INTO t VALUES ($1)', [MARKER], deep as Error);
    }
    expect((statementFault(deep) as Error & { code?: unknown }).code).toBe('23502');
    let tooDeep: unknown = driver;
    for (let depth = 0; depth < 9; depth += 1) {
      tooDeep = new DrizzleQueryError('INSERT INTO t VALUES ($1)', [MARKER], tooDeep as Error);
    }
    const remaining = statementFault(tooDeep) as Error;
    expect(remaining.message).toBe('the statement failed');
    expectMarkerAbsent(remaining);
  });

  it('returns non-errors and already-classified faults unchanged', () => {
    expect(statementFault('boom')).toBe('boom');
    expect(statementFault(null)).toBeNull();
    expect(statementFault(42)).toBe(42);
    const fault = new BackendUnavailableError('vector-store-plugin: pgvector', {
      cause: new Error('down'),
    });
    expect(statementFault(fault)).toBe(fault);
  });

  it('does not unwrap lookalikes without own string query and array params', () => {
    const badParams = Object.assign(new Error('application', { cause: new Error('inner') }), {
      query: 'select',
      params: {},
    });
    expect(statementFault(badParams)).toBe(badParams);
    const badQuery = Object.assign(new Error('application', { cause: new Error('inner') }), {
      query: 7,
      params: [],
    });
    expect(statementFault(badQuery)).toBe(badQuery);
    const inherited = Object.create({ query: 'select', params: [] }) as Error;
    expect(statementFault(inherited)).toBe(inherited);
  });

  it('returns errors with non-SQLSTATE or inherited codes unchanged', () => {
    for (const code of ['1234', '22p02', 'ABCDEF', '22P0-', 23502]) {
      const error = Object.assign(new Error('driver'), { code });
      expect(statementFault(error)).toBe(error);
    }
    const inheritedCode = Object.assign(Object.create({ code: '23502' }) as Error, {
      message: 'driver',
    });
    // The prototype carries the code, so there is no own code to rebuild from.
    Object.setPrototypeOf(inheritedCode, { code: '23502' });
    expect(Object.hasOwn(inheritedCode, 'code')).toBe(false);
    expect(statementFault(inheritedCode)).toBe(inheritedCode);
  });

  it('keeps a non-string name or message from a SQLSTATE error out of the rebuild', () => {
    const weird = Object.assign(new Error('driver'), { code: '23502' }) as unknown as {
      name: unknown;
      message: unknown;
    };
    weird.name = 7;
    weird.message = 9;
    const result = statementFault(weird) as Error & { code?: unknown };
    expect(result.name).toBe('Error');
    expect(result.message).toBe('');
    expect(result.code).toBe('23502');
  });

  it('passes Vector errors through unchanged and none has a five-character code', () => {
    const errors: readonly Error[] = [
      new VectorScopeRequiredError(),
      new VectorScopeInvalidError('scope'),
      new VectorFilterError('filter'),
      new VectorDimensionError('vector'),
      new VectorRecordError('record'),
      new VectorCollectionUnknownError('missing'),
      new VectorCollectionMismatchError('mismatch'),
      new VectorOperationUnsupportedError('unsupported'),
      new VectorVersionConflictError('conflict'),
    ];
    for (const error of errors) {
      expect(Object.hasOwn(error, 'code')).toBe(false);
      expect(statementFault(error)).toBe(error);
    }
    const conflict = new VectorVersionConflictError('conflict');
    expect(statementFault(wrappedDriver(conflict))).toBe(conflict);
  });
});
