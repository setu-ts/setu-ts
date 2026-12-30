import { describe, it, expect } from 'vitest';
import { httpStatusHintOf } from '@setu-ts/common';
import {
  formatCursor,
  parseApprovalListOptions,
  parseCursor,
  parseListOptions,
} from '../../src/service/lists.ts';

const LIST_TEXT =
  'The list options are not valid: status, principalId, limit (1 to 100) or cursor.';

function expectListRefusal(run: () => unknown, sentinel?: string): void {
  const error = run();
  // parse functions throw synchronously, so callers see the refusal as a throw.
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).name).toBe('AgentRunStateError');
  expect((error as Error).message).toBe(LIST_TEXT);
  expect(httpStatusHintOf(error as Error)).toMatchObject({
    status: 400,
    title: 'Bad Request',
    detail: LIST_TEXT,
  });
  if (sentinel !== undefined) {
    expect((error as Error).message).not.toContain(sentinel);
    expect(JSON.stringify(httpStatusHintOf(error as Error))).not.toContain(sentinel);
  }
}

function refuses(run: () => unknown, sentinel?: string): void {
  let caught: unknown;
  try {
    run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeDefined();
  expectListRefusal(() => caught, sentinel);
}

describe('list option parsing', () => {
  it('defaults when options are absent', () => {
    expect(parseListOptions(undefined)).toEqual({ limit: 25 });
    expect(parseApprovalListOptions(undefined)).toEqual({ limit: 25 });
  });
  it('keeps given values, a null principal and ignores unknown keys', () => {
    expect(
      parseListOptions({
        status: 'failed',
        principalId: null,
        limit: 100,
        cursor: '12.run.1',
        tenantId: 'ignored',
        extra: true,
      }),
    ).toEqual({
      status: 'failed',
      principalId: null,
      limit: 100,
      after: { createdAt: 12, id: 'run.1' },
    });
    expect(parseApprovalListOptions({ limit: 1, status: 'failed', cursor: '7.a' })).toEqual({
      limit: 1,
      after: { deadline: 7, id: 'a' },
    });
  });
  it('formats and parses a cursor at its first dot', () => {
    expect(formatCursor(42, 'run.1')).toBe('42.run.1');
    expect(parseCursor('42.run.1')).toEqual({ value: 42, id: 'run.1' });
    expect(parseCursor(undefined)).toBeUndefined();
    expect(parseCursor('0.a')).toEqual({ value: 0, id: 'a' });
  });
  it.each<[string, unknown, string?]>([
    ['null options', null],
    ['array options', []],
    ['string options', 'limit'],
    ['number options', 25],
    ['unknown status', { status: 'SECRET-STATUS' }, 'SECRET-STATUS'],
    ['null status', { status: null }],
    ['numeric status', { status: 1 }],
    ['numeric principalId', { principalId: 42 }],
    ['empty principalId', { principalId: '' }],
    ['object principalId', { principalId: {} }],
    ['limit zero', { limit: 0 }],
    ['limit over 100', { limit: 101 }],
    ['fractional limit', { limit: 1.5 }],
    ['string limit', { limit: '25' }],
    ['null limit', { limit: null }],
    ['NaN limit', { limit: Number.NaN }],
    ['cursor without a dot', { cursor: 'SECRET-CURSOR' }, 'SECRET-CURSOR'],
    ['cursor with empty number', { cursor: '.run' }],
    ['cursor with empty id', { cursor: '12.' }],
    ['cursor with a non-digit number', { cursor: '1a.run' }],
    ['cursor with a negative number', { cursor: '-1.run' }],
    ['cursor beyond a safe integer', { cursor: '9007199254740993.run' }],
    ['cursor with an id over 8192 characters', { cursor: `1.${'x'.repeat(8193)}` }],
    ['non-string cursor', { cursor: 12 }],
  ])('refuses %s with the fixed text and no value', (_label, options, sentinel) => {
    refuses(() => parseListOptions(options), sentinel);
  });
  it.each<[string, unknown, string?]>([
    ['null options', null],
    ['array options', []],
    ['fractional limit', { limit: 1.5 }],
    ['bad cursor', { cursor: 'SECRET-CURSOR' }, 'SECRET-CURSOR'],
    ['status is not a listApprovals option', { status: 'failed', limit: 1.5 }],
  ])('refuses approval options: %s', (_label, options, sentinel) => {
    refuses(() => parseApprovalListOptions(options), sentinel);
  });
  it('accepts a 8192-character cursor id and a safe-integer position', () => {
    expect(parseCursor(`9007199254740991.${'x'.repeat(8192)}`)).toEqual({
      value: 9007199254740991,
      id: 'x'.repeat(8192),
    });
  });
});
