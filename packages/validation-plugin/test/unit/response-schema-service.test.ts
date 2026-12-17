/**
 * The ValidationPlugin's `RESPONSE_SCHEMA` compiler.
 *
 * `compile` narrows the declared value, applies the strip policy exactly
 * once through the shared `applySchemaPolicy` (top level only), and hands
 * the kernel a shaper that runs the synchronous `validate` path.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type { IValidationService, ValidationIssue } from '@setu-ts/common';
import { withJsonSchema } from '@setu-ts/common';

import { ResponseSchemaService } from '../../src/services/response-schema-service.ts';

/** A validation service double recording every (schema, data) pair. */
function recordingValidation(): {
  validation: IValidationService;
  calls: Array<readonly [unknown, unknown]>;
  result: { success: true; value: unknown } | { success: false; error: readonly ValidationIssue[] };
} {
  const calls: Array<readonly [unknown, unknown]> = [];
  const result:
    { success: true; value: unknown } | { success: false; error: readonly ValidationIssue[] } = {
    success: true,
    value: undefined,
  };
  const validation = {
    validate(schema: unknown, data: unknown) {
      calls.push([schema, data]);
      return result;
    },
  } as unknown as IValidationService;
  return { validation, calls, result };
}

describe('ResponseSchemaService.compile', () => {
  it('returns undefined for a value without safeParse', () => {
    const { validation } = recordingValidation();
    const service = new ResponseSchemaService(validation);
    expect(service.compile({ type: 'object' })).toBeUndefined();
    expect(service.compile(withJsonSchema({ type: 'object' }))).toBeUndefined();
    expect(service.compile('not a schema')).toBeUndefined();
    expect(service.compile(undefined)).toBeUndefined();
  });

  it('compiles a Zod-shaped value and strips the TOP LEVEL through the shared policy', () => {
    const { validation, calls, result } = recordingValidation();
    const service = new ResponseSchemaService(validation);
    const stripped = { safeParse: () => undefined, stripped: true };
    const schema = {
      safeParse: () => undefined,
      strip: () => stripped,
    };
    const compiled = service.compile(schema);
    expect(compiled).toBeDefined();
    // The policy ran at compile time, once — not per shape.
    const value = { id: 'u1', passwordHash: 'hunter2' };
    const shaped = compiled?.shape(value);
    expect(shaped).toBe(result);
    expect(calls).toEqual([[stripped, value]]);
  });

  it('returns the schema unchanged when it cannot be configured', () => {
    const { validation, calls } = recordingValidation();
    const service = new ResponseSchemaService(validation);
    const schema = { safeParse: () => undefined };
    const compiled = service.compile(schema);
    compiled?.shape({ id: 1 });
    expect(calls[0]?.[0]).toBe(schema);
  });

  it('delegates shape to the synchronous validate path and returns its result', () => {
    const { validation, calls, result } = recordingValidation();
    const service = new ResponseSchemaService(validation);
    const compiled = service.compile({ safeParse: () => undefined });
    const body = { id: 'u1' };
    const shaped = compiled?.shape(body);
    expect(shaped).toBe(result);
    expect(calls).toEqual([[expect.anything(), body]]);
  });
});
