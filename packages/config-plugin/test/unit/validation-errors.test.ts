/**
 * Tests for value-free validation errors that name the failing setting.
 */
import { describe, expect, it } from 'vitest';

import { defineConfigSection, getConfigSection, loadConfig } from '../../src/index.ts';
import type { StructuralSchema } from '../../src/validators/config-validator.ts';
import { validateConfig } from '../../src/validators/config-validator.ts';
import { createRuntime } from '../fixtures/fake-runtime.ts';

function throwingSchema(error: unknown): StructuralSchema<unknown> {
  return {
    parse(): unknown {
      throw error;
    },
  };
}

function messageOf(fn: () => unknown): Error {
  try {
    fn();
  } catch (error) {
    return error as Error;
  }
  throw new Error('expected the call to throw');
}

describe('validation errors naming the setting', () => {
  it('lists the first path part and code of each issue', () => {
    const error = {
      issues: [
        { path: ['PORT', 'nested'], code: 'invalid_type' },
        { path: ['MODE'], code: 'invalid_value' },
      ],
    };

    const thrown = messageOf(() => validateConfig({}, throwingSchema(error)));

    expect(thrown.message).toBe(
      'Configuration validation failed: PORT (invalid_type), MODE (invalid_value).',
    );
    expect(thrown.cause).toBeUndefined();
  });

  it('lists at most ten issues and then says how many more there are', () => {
    const keys = Array.from({ length: 12 }, (_, index) => `K${index + 1}`);
    const error = {
      issues: keys.map((key) => ({ path: [key], code: 'invalid_type' })),
    };

    const thrown = messageOf(() => validateConfig({}, throwingSchema(error)));

    expect(thrown.message).toBe(
      'Configuration validation failed: ' +
        keys
          .slice(0, 10)
          .map((key) => `${key} (invalid_type)`)
          .join(', ') +
        ' and 2 more.',
    );
    expect(thrown.message).not.toContain('K11');
    expect(thrown.message).not.toContain('K12');
  });

  it('shows a part or code only when it matches its grammar and never shows payloads', () => {
    const canary = 'canary-payload-SYNTHETIC';
    const error = {
      issues: [
        {
          path: [0, 'DEEP_SECRET'],
          code: 'invalid_type',
          message: canary,
          input: canary,
          received: canary,
          expected: canary,
          params: { value: canary },
        },
        { path: ['bad key'], code: 'BadCode' },
        { path: ['_OK-1.x', 'DEEP_SECRET'], code: 'too_small' },
        { path: [], code: 'invalid_type' },
        { path: ['K'.repeat(101)], code: 'invalid_type' },
        { path: ['VALID'], code: 'c'.repeat(65) },
      ],
    };

    const thrown = messageOf(() => validateConfig({}, throwingSchema(error)));

    expect(thrown.message).toBe(
      'Configuration validation failed: (unnamed) (invalid_type), (unnamed), ' +
        '_OK-1.x (too_small), (unnamed) (invalid_type), (unnamed) (invalid_type), VALID.',
    );
    expect(thrown.message).not.toContain(canary);
    expect(thrown.message).not.toContain('DEEP_SECRET');
    expect(thrown.cause).toBeUndefined();
  });

  it('reads issues once and falls back to the old message when reading throws', () => {
    let reads = 0;
    const error = {};
    Object.defineProperty(error, 'issues', {
      get(): unknown {
        reads += 1;
        throw new Error('canary-issues-SYNTHETIC');
      },
    });

    const thrown = messageOf(() => validateConfig({}, throwingSchema(error)));

    expect(reads).toBe(1);
    expect(thrown.message).toBe('Configuration validation failed.');
    expect(thrown.message).not.toContain('canary-issues-SYNTHETIC');
  });

  it('keeps the old message when the issues list cannot be inspected', () => {
    const { proxy, revoke } = Proxy.revocable<unknown[]>([], {});
    revoke();

    const thrown = messageOf(() => validateConfig({}, throwingSchema({ issues: proxy })));

    expect(thrown.message).toBe('Configuration validation failed.');
  });

  it('reads issues once when formatting a usable list', () => {
    let reads = 0;
    const error = {};
    Object.defineProperty(error, 'issues', {
      get(): unknown {
        reads += 1;
        return [{ path: ['PORT'], code: 'invalid_type' }];
      },
    });

    const thrown = messageOf(() => validateConfig({}, throwingSchema(error)));

    expect(reads).toBe(1);
    expect(thrown.message).toBe('Configuration validation failed: PORT (invalid_type).');
  });

  it('keeps the old message when an error has no issues list', () => {
    const failures: unknown[] = [
      new Error('canary-plain-SYNTHETIC'),
      { issues: 'not-a-list' },
      { issues: undefined },
      { issues: [] },
      'a thrown string',
    ];

    for (const failure of failures) {
      const thrown = messageOf(() => validateConfig({}, throwingSchema(failure)));
      expect(thrown.message).toBe('Configuration validation failed.');
      expect(thrown.cause).toBeUndefined();
    }
  });

  it('gives the short section message, without a cause, when the schema lists no issues', async () => {
    const section = defineConfigSection({
      prefix: 'DB_',
      keys: ['PORT'],
      schema: throwingSchema(new Error('canary-plain-SYNTHETIC')),
    });
    const runtime = createRuntime({ env: { DB_PORT: '1' } });
    const own = { get: () => undefined, has: () => false, getOrThrow: () => undefined };

    const atStart: unknown = await loadConfig(runtime, { sections: [section] }).catch(
      (reason: unknown) => reason,
    );
    for (const thrown of [atStart, messageOf(() => getConfigSection(own as never, section))]) {
      expect((thrown as Error).message).toBe('Configuration section "DB_" validation failed.');
      expect((thrown as Error).cause).toBeUndefined();
    }
  });

  it('shows no name for an issue that is not an object', () => {
    const thrown = messageOf(() =>
      validateConfig({}, throwingSchema({ issues: ['canary-issue-SYNTHETIC', null] })),
    );
    expect(thrown.message).toBe('Configuration validation failed: (unnamed), (unnamed).');
  });

  it('keeps the old message when reading an issue throws', () => {
    const issue = Object.defineProperty({}, 'path', {
      get(): never {
        throw new Error('canary-path-SYNTHETIC');
      },
    });
    const thrown = messageOf(() => validateConfig({}, throwingSchema({ issues: [issue] })));
    expect(thrown.message).toBe('Configuration validation failed.');
  });

  it('adds the prefix to a section issue key', async () => {
    const canary = 'canary-section-SYNTHETIC';
    const section = defineConfigSection({
      prefix: 'DB_',
      keys: ['PORT'],
      schema: {
        parse(): unknown {
          throw Object.assign(new Error(canary), {
            issues: [{ path: ['PORT', 'DEEP_SECRET'], code: 'invalid_type', message: canary }],
          });
        },
      },
    });

    let thrown: Error | undefined;
    try {
      await loadConfig(createRuntime({ env: { DB_PORT: 'not-a-port' } }), {
        sections: [section],
      });
    } catch (reason) {
      thrown = reason as Error;
    }
    if (thrown === undefined) throw new Error('expected loadConfig to throw');

    expect(thrown.message).toBe(
      'Configuration section "DB_" validation failed: DB_PORT (invalid_type).',
    );
    expect(thrown.message).not.toContain(canary);
    expect(thrown.message).not.toContain('DEEP_SECRET');
    expect(thrown.cause).toBeUndefined();
  });
});
