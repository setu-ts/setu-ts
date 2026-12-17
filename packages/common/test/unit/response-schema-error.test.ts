/**
 * The response-schema failure error carries the route, the status and
 * the issue paths, and its message never repeats a body value.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { ResponseSchemaError } from '../../src/index.ts';

describe('ResponseSchemaError', () => {
  it('names only the route and status in its message', () => {
    const error = new ResponseSchemaError('GET /users', 200, [
      { path: 'passwordHash', message: "Unrecognized key: 'passwordHash'" },
    ]);
    expect(error.message).toBe(
      "Response schema validation failed for route 'GET /users' at status 200.",
    );
    expect(error.message).not.toContain('passwordHash');
    expect(error.route).toBe('GET /users');
    expect(error.status).toBe(200);
    expect(error.issues).toEqual([
      { path: 'passwordHash', message: "Unrecognized key: 'passwordHash'" },
    ]);
    expect(error.name).toBe('ResponseSchemaError');
  });

  it('keeps a thrown schema as the cause rather than inventing an issue', () => {
    const cause = new Error('schema exploded');
    const error = new ResponseSchemaError('POST /users', 201, [], { cause });
    expect(error.issues).toEqual([]);
    expect(error.cause).toBe(cause);
    expect(error.message).not.toContain('schema exploded');
  });
});
