/**
 * Unit tests for ValidationService.
 *
 * Covers validate() success/failure, ZodIssue→ValidationIssue mapping,
 * safeParseSchema() TypeError, middleware() delegation, and real Zod schemas.
 */
import { describe, expect, it } from 'vitest';

import { z } from 'zod';

import { applySchemaPolicy, ValidationService } from '../../src/services/validation-service.ts';
import { defaultFormatter } from '../../src/formatters/default-formatter.ts';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Create a fake schema with configurable safeParse behavior. */
function createFakeSchema(opts: {
  success?: boolean;
  data?: unknown;
  issues?: { path?: (string | number)[]; message: string; code?: string }[];
}) {
  return {
    safeParse(_data: unknown) {
      if (opts.success ?? true) {
        return { success: true as const, data: opts.data ?? _data };
      }
      return {
        success: false as const,
        error: { issues: opts.issues ?? [] },
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('ValidationService — validate', () => {
  const service = new ValidationService(defaultFormatter);

  it('returns Ok on validation success', () => {
    const schema = createFakeSchema({ success: true, data: { name: 'Alice' } });
    const result = service.validate(schema, { name: 'Alice' });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.value).toEqual({ name: 'Alice' });
    }
  });

  it('returns Err on validation failure', () => {
    const schema = createFakeSchema({
      success: false,
      issues: [{ path: ['name'], message: 'Required', code: 'invalid_type' }],
    });
    const result = service.validate(schema, {});

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toEqual([{ path: 'name', message: 'Required', code: 'invalid_type' }]);
    }
  });

  it('joins nested path with dots', () => {
    const schema = createFakeSchema({
      success: false,
      issues: [{ path: ['address', 'zip'], message: 'Invalid zip' }],
    });
    const result = service.validate(schema, {});

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error[0].path).toBe('address.zip');
    }
  });

  it('omits code when undefined on issue', () => {
    const schema = createFakeSchema({
      success: false,
      issues: [{ path: ['x'], message: 'fail' }],
    });
    const result = service.validate(schema, {});

    expect(result.success).toBe(false);
    if (!result.success) {
      expect('code' in result.error[0]).toBe(false);
    }
  });

  it('uses empty path when path is absent', () => {
    const schema = createFakeSchema({
      success: false,
      issues: [{ message: 'top-level error' }],
    });
    const result = service.validate(schema, {});

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error[0].path).toBe('');
    }
  });
});

describe('ValidationService — safeParseSchema errors', () => {
  const service = new ValidationService(defaultFormatter);

  it('throws TypeError when schema is null', () => {
    expect(() => service.validate(null, {})).toThrow(TypeError);
  });

  it('throws TypeError when schema has no safeParse', () => {
    expect(() => service.validate({ foo: 'bar' }, {})).toThrow(TypeError);
  });

  it('throws TypeError when schema is a primitive', () => {
    expect(() => service.validate(42, {})).toThrow(TypeError);
  });

  it('throws TypeError when schema is an array', () => {
    expect(() => service.validate([], {})).toThrow(TypeError);
  });
});

describe('ValidationService — middleware', () => {
  it('returns a middleware function', () => {
    const service = new ValidationService(defaultFormatter);
    const schema = createFakeSchema({ success: true });
    const mw = service.middleware(schema, 'body');
    expect(typeof mw).toBe('function');
  });
});

describe('ValidationService — real Zod schema', () => {
  it('validates a real Zod schema and maps ZodIssue to ValidationIssue', async () => {
    // Dynamically import Zod — skip if unavailable.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let z: { z: any };
    try {
      const mod = await import('zod-v4');
      z = mod;
    } catch {
      // Skip if npm:zod is unavailable in the test environment.
      return;
    }

    const service = new ValidationService(defaultFormatter);
    const schema = z.z.object({
      name: z.z.string(),
      age: z.z.number(),
    });

    const result = service.validate(schema, { name: 123, age: 'not-a-number' });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toHaveLength(2);
      // First issue: name must be a string
      expect(result.error[0].path).toBe('name');
      expect(result.error[0].code).toBe('invalid_type');
      // Second issue: age must be a number
      expect(result.error[1].path).toBe('age');
      expect(result.error[1].code).toBe('invalid_type');
    }
  });

  it('validates a nested Zod schema with dotted paths', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let z: { z: any };
    try {
      const mod = await import('zod-v4');
      z = mod;
    } catch {
      return;
    }

    const service = new ValidationService(defaultFormatter);
    const schema = z.z.object({
      address: z.z.object({
        zip: z.z.string().regex(/^\d{5}$/),
      }),
    });

    const result = service.validate(schema, { address: { zip: 'abc' } });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error[0].path).toBe('address.zip');
    }
  });

  it('validates a real Zod v4 schema through its public safeParse API', async () => {
    const { z } = await import('zod-v4');
    const service = new ValidationService(defaultFormatter);
    const schema = z.object({ email: z.string().email() });

    const result = service.validate(schema, { email: 'not-an-email' });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toHaveLength(1);
      expect(result.error[0].path).toBe('email');
    }
  });

  describe('applySchemaPolicy', () => {
    it('returns non-object schemas unchanged', () => {
      // A primitive or null can carry no `.strip()` / `.strict()`.
      expect(applySchemaPolicy(null, { whitelist: true })).toBeNull();
      expect(applySchemaPolicy('not-a-schema', { forbidNonWhitelisted: true })).toBe(
        'not-a-schema',
      );
      expect(applySchemaPolicy(42, { whitelist: true })).toBe(42);
    });

    it('returns the schema unchanged when it cannot honor the policy', () => {
      const schema = { safeParse: () => ({ success: true as const, data: {} }) };
      expect(applySchemaPolicy(schema, { whitelist: true })).toBe(schema);
      expect(applySchemaPolicy(schema, { forbidNonWhitelisted: true })).toBe(schema);
    });

    it('returns the schema unchanged when no policy is configured', () => {
      const stripped = { stripped: true };
      const schema = { strip: () => stripped, strict: () => stripped };
      expect(applySchemaPolicy(schema, {})).toBe(schema);
    });
  });
});

describe('ValidationService — asynchronous rules', () => {
  const service = new ValidationService(defaultFormatter);

  it('validate() refuses an async-refine schema with a TypeError naming validateAsync', () => {
    const schema = z.object({
      // eslint-disable-next-line require-await -- an asynchronous rule is the case under test
      email: z.string().refine(async (v) => v !== 'taken@x.io', 'taken'),
    });

    let thrown: unknown;
    try {
      service.validate(schema, { email: 'ok@x.io' });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(TypeError);
    const error = thrown as TypeError;
    expect(error.message).toContain('validateAsync');
    const cause = error.cause as Error | undefined;
    expect(cause).toBeDefined();
    expect(cause?.constructor.name).toBe('$ZodAsyncError');
  });

  it('recognizes Zod async parse errors by their stable message when minified', () => {
    class ne extends Error {}
    const failure = new ne(
      'Encountered Promise during synchronous parse. Use .parseAsync() instead.',
    );
    const schema = {
      safeParse(): never {
        throw failure;
      },
    };

    let thrown: unknown;
    try {
      service.validate(schema, {});
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(TypeError);
    expect(thrown).toMatchObject({ cause: failure });
    expect((thrown as TypeError).message).toContain('validateAsync');
  });

  it('validate() rethrows a non-async schema throw unchanged', () => {
    const boom = new Error('boom');
    const schema = {
      safeParse() {
        throw boom;
      },
    };

    let thrown: unknown;
    try {
      service.validate(schema, {});
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBe(boom);
  });

  it('validateAsync() works with a schema that exposes only safeParse', async () => {
    const schema = {
      safeParse(data: unknown) {
        if (typeof data === 'object' && data !== null && 'name' in data) {
          return { success: true as const, data };
        }
        return {
          success: false as const,
          error: { issues: [{ path: ['name'], message: 'Required' }] },
        };
      },
    };

    const result = await service.validateAsync(schema, { name: 'Alice' });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.value).toEqual({ name: 'Alice' });
    }

    const failure = await service.validateAsync(schema, {});
    expect(failure.success).toBe(false);
    if (!failure.success) {
      expect(failure.error).toEqual([{ path: 'name', message: 'Required' }]);
    }
  });

  it('validateAsync() refuses a schema exposing neither safeParse nor safeParseAsync', async () => {
    await expect(service.validateAsync({ foo: 'bar' }, {})).rejects.toThrow(TypeError);
    await expect(service.validateAsync({ foo: 'bar' }, {})).rejects.toThrow(/safeParse/);
  });

  it('validateAsync() awaits safeParseAsync and maps its result', async () => {
    const schema = z.object({
      // eslint-disable-next-line require-await -- an asynchronous rule is the case under test
      email: z.string().refine(async (v) => v !== 'taken@x.io', 'taken'),
    });

    const accepted = await service.validateAsync(schema, { email: 'ok@x.io' });
    expect(accepted.success).toBe(true);
    if (accepted.success) {
      expect(accepted.value).toEqual({ email: 'ok@x.io' });
    }

    const rejected = await service.validateAsync(schema, { email: 'taken@x.io' });
    expect(rejected.success).toBe(false);
    if (!rejected.success) {
      expect(rejected.error).toEqual([{ path: 'email', message: 'taken', code: 'custom' }]);
    }
  });

  it('validateAsync() calls safeParseAsync as a method of the schema', async () => {
    class PrototypeSchema {
      readonly #accepted = 'ok';
      safeParse(): never {
        throw new Error('the synchronous path must not run');
      }
      // eslint-disable-next-line require-await -- the duck-typed async parse is the case under test
      async safeParseAsync(data: unknown): Promise<{ success: true; data: unknown }> {
        return { success: true, data: `${this.#accepted}:${String(data)}` };
      }
    }

    const result = await service.validateAsync(new PrototypeSchema(), 'x');
    expect(result).toEqual({ success: true, value: 'ok:x' });
  });
});

describe('ValidationService — issue messages are bounded', () => {
  const service = new ValidationService(defaultFormatter);

  it('cuts the message listing 2000 unknown keys to 500 characters plus an ellipsis', () => {
    const body: Record<string, string> = { name: 'Alice' };
    for (let i = 0; i < 2000; i++) body[`k${i}`] = 'v';
    const full = `Unrecognized keys: ${Array.from({ length: 2000 }, (_, i) => `"k${i}"`).join(', ')}`;
    const result = service.validate(z.strictObject({ name: z.string() }), body);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toHaveLength(1);
      expect(result.error[0]!.message).toBe(`${full.slice(0, 500)}…`);
      expect(result.error[0]!.message.length).toBe(501);
    }
  });

  it('keeps a message of exactly 500 characters unchanged', () => {
    const message = 'x'.repeat(500);
    const schema = createFakeSchema({
      success: false,
      issues: [{ path: ['name'], message, code: 'custom' }],
    });
    const result = service.validate(schema, {});
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toEqual([{ path: 'name', message, code: 'custom' }]);
    }
  });

  it('keeps a normal message unchanged', () => {
    const schema = createFakeSchema({
      success: false,
      issues: [{ path: ['name'], message: 'Required', code: 'invalid_type' }],
    });
    const result = service.validate(schema, {});
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toEqual([{ path: 'name', message: 'Required', code: 'invalid_type' }]);
    }
  });

  it('does not cut inside a surrogate pair at the bound', () => {
    const message = `${'a'.repeat(499)}😀${'b'.repeat(10)}`;
    const schema = createFakeSchema({ success: false, issues: [{ message }] });
    const result = service.validate(schema, {});
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error[0]!.message).toBe(`${'a'.repeat(499)}…`);
    }
  });
});
