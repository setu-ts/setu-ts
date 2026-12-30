/**
 * Option values of the validation plugin: every member of every options
 * interface, checked with the shared fixture of odd values, then the changed
 * rules at the surface an application uses.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { validatedStateKey } from '@setu-ts/common';
import type { IRequestContext, OptionChecks, ValidationMiddlewareOptions } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';

import { resolveFormatter } from '../../src/formatters/error-formatter.ts';
import type {
  FormatValidationErrors,
  ValidationErrorFormatter,
} from '../../src/formatters/error-formatter.ts';
import { ValidationPlugin } from '../../src/plugin/validation-plugin.ts';
import type { ValidationPluginOptions } from '../../src/plugin/validation-plugin.ts';
import { createSanitizer } from '../../src/sanitizers/sanitizer.ts';
import type { SanitizationRules } from '../../src/sanitizers/sanitizer.ts';
import { resolveSchemaPolicy, ValidationService } from '../../src/services/validation-service.ts';
import type { SchemaPolicy } from '../../src/services/validation-service.ts';
import {
  createValidationMiddleware,
  validateBody,
} from '../../src/middleware/validation-middleware.ts';
import { formFile } from '../../src/zod/form-file.ts';
import type { FormFileOptions } from '../../src/zod/form-file.ts';
import type { OddValue } from '../../../common/test/fixtures/odd-values.ts';
import { ODD_VALUE_MARKER, refusedValues } from '../../../common/test/fixtures/odd-values.ts';

type Kind = keyof OptionChecks<never>;

/** How one option is checked: the shared check, a value that constructs, and what else it accepts. */
interface Case {
  readonly kind: Kind;
  /** A value the factory or class constructs with. */
  readonly control: unknown;
  /** Fixture labels this option accepts although its kind refuses them. */
  readonly accept?: readonly string[];
}

/** An option that needs no check, and why. */
interface Skip {
  readonly skip: string;
}

type Entry = Case | Skip;

/** Every member of one options interface has an entry, under its own name. */
type Entries<T> = Record<keyof Required<T>, Entry>;

function isSkip(entry: Entry): entry is Skip {
  return 'skip' in entry;
}

/** An optional member: left out is accepted, and so is a member present as `undefined`. */
function optional(kind: Kind, control: unknown, accept: readonly string[] = []): Case {
  return { kind, control, accept: ['undefined', ...accept] };
}

/**
 * Passes every value a kind refuses through `build` and expects a refusal that
 * names the option and repeats neither the fixture marker nor its contents.
 */
function checkOptions(
  subject: string,
  entries: Readonly<Record<string, Entry>>,
  build: (name: string, value: unknown) => void,
): void {
  describe(subject, () => {
    for (const [name, entry] of Object.entries(entries)) {
      if (isSkip(entry)) {
        it(`'${name}' needs no check`, () => {
          expect(entry.skip.length).toBeGreaterThan(0);
        });
        continue;
      }
      const named = new RegExp(`(^|[^A-Za-z0-9_.])${name.replace(/\./g, '\\.')}([^A-Za-z0-9_]|$)`);
      it(`constructs with '${name}'`, () => {
        expect(() => build(name, entry.control)).not.toThrow();
      });
      const refused = refusedValues(entry.kind, entry.accept).map((value) => ({ name, ...value }));
      it.each(refused)('refuses $label for $name', ({ make }: OddValue) => {
        const value = make();
        // The shared checks inspect a value without taking ownership of its promise.
        if (value instanceof Promise) void value.catch(() => undefined);
        let error: unknown;
        try {
          build(name, value);
        } catch (failure) {
          error = failure;
        }
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toMatch(named);
        expect((error as Error).message).not.toContain(ODD_VALUE_MARKER);
      });
    }
  });
}

const formatter: ValidationErrorFormatter = resolveFormatter();

// ---------------------------------------------------------------------------
// ValidationPluginOptions
// ---------------------------------------------------------------------------

const pluginOptions = {
  errorFormat: {
    skip: 'resolveFormatter refuses a format that is neither a built-in name nor a function',
  },
  whitelist: optional('boolean', true),
  forbidNonWhitelisted: optional('boolean', true),
  // A whole number from 1: zero, a negative and a fraction are refused, and
  // one is the boundary the range accepts.
  maxErrors: optional('number', 5, ['one']),
} satisfies Entries<ValidationPluginOptions>;

checkOptions('ValidationPluginOptions', pluginOptions, (name, value) => {
  ValidationPlugin({ [name]: value } as ValidationPluginOptions);
});

// ---------------------------------------------------------------------------
// SchemaPolicy, as the exported ValidationService takes it
// ---------------------------------------------------------------------------

const policy = {
  whitelist: optional('boolean', true),
  forbidNonWhitelisted: optional('boolean', true),
} satisfies Entries<SchemaPolicy>;

checkOptions('SchemaPolicy (ValidationService)', policy, (name, value) => {
  new ValidationService(formatter, { [name]: value } as SchemaPolicy);
});

// ---------------------------------------------------------------------------
// SanitizationRules
// ---------------------------------------------------------------------------

const rules = {
  htmlEncode: optional('boolean', true),
  stripTags: optional('boolean', true),
  allowedTags: optional('textList', ['b']),
  // `maxLength` is a whole number of 0 or more: the same fixture values the
  // timer check refuses once zero is allowed.
  maxLength: optional('timerMs', 5, ['zero']),
  pattern: { skip: 'one regular expression; a named test refuses other values' },
  trim: optional('boolean', true),
  toLowerCase: optional('boolean', true),
  toUpperCase: optional('boolean', true),
} satisfies Entries<SanitizationRules>;

checkOptions('SanitizationRules (createSanitizer)', rules, (name, value) => {
  createSanitizer({ [name]: value } as SanitizationRules);
});

// ---------------------------------------------------------------------------
// FormFileOptions
// ---------------------------------------------------------------------------

const fileOptions = {
  mimeTypes: optional('textList', ['image/*']),
  maxBytes: {
    skip: 'formFile refuses a maxBytes that is not a positive safe integer',
  },
} satisfies Entries<FormFileOptions>;

checkOptions('FormFileOptions (formFile)', fileOptions, (name, value) => {
  formFile({ [name]: value } as FormFileOptions);
});

// ---------------------------------------------------------------------------
// ValidationMiddlewareOptions
// ---------------------------------------------------------------------------

const middlewareOptions = {
  forms: optional('boolean', true),
} satisfies Entries<ValidationMiddlewareOptions>;

const service = new ValidationService(formatter);
checkOptions(
  'ValidationMiddlewareOptions (createValidationMiddleware)',
  middlewareOptions,
  (name, value) => {
    createValidationMiddleware(z.object({}), 'body', service, formatter, {
      [name]: value,
    } as ValidationMiddlewareOptions);
  },
);

// ---------------------------------------------------------------------------
// The changed rules at the surface an application uses
// ---------------------------------------------------------------------------

/** A policy that is not a boolean is refused where the plugin and the service each receive it. */
describe('unknown-property policy', () => {
  it("refuses 'true' for whitelist at ValidationPlugin(), naming the option", () => {
    expect(() => ValidationPlugin({ whitelist: 'true' as never })).toThrow(
      new TypeError(
        "validation-plugin: 'whitelist' must be a boolean; received a string. Convert environment text yourself, for example value === 'true'.",
      ),
    );
    // Control: the boolean constructs.
    expect(() => ValidationPlugin({ whitelist: true, forbidNonWhitelisted: true })).not.toThrow();
  });

  it("refuses 'true' for forbidNonWhitelisted at a directly built ValidationService", () => {
    expect(
      () => new ValidationService(formatter, { forbidNonWhitelisted: 'true' as never }),
    ).toThrow(TypeError);
    expect(() => new ValidationService(formatter, { forbidNonWhitelisted: true })).not.toThrow();
    // Left out, a member present as undefined, and the empty policy all read as off.
    for (const policy of [
      {},
      { whitelist: undefined },
      { forbidNonWhitelisted: undefined },
    ] as unknown as SchemaPolicy[]) {
      expect(resolveSchemaPolicy(policy)).toEqual({});
    }
  });

  it('strips a property the schema does not declare while whitelist is true', async () => {
    const stripped = await bodyApp({ whitelist: true });
    const kept = await bodyApp({});
    try {
      expect(await postUser(stripped)).toEqual({ name: 'Ada' });
      // Control: without the option the extra property reaches the handler.
      expect(await postUser(kept)).toEqual({ name: 'Ada', admin: true });
    } finally {
      await stripped.stop();
      await kept.stop();
    }
  });

  it('refuses a body with an undeclared property while forbidNonWhitelisted is true', async () => {
    const strict = await bodyApp({ forbidNonWhitelisted: true });
    try {
      const response = await strict.inject({
        method: 'POST',
        url: 'http://test.local/users',
        headers: { 'content-type': 'application/json' },
        body: { name: 'Ada', admin: true },
      });
      expect(response.statusCode).toBe(400);
      const body = response.json<{ errors: readonly { message: string }[] }>();
      expect(body.errors[0]?.message).toContain('admin');
    } finally {
      await strict.stop();
    }
  });
});

/** An application with the validation plugin under the given policy and one validated route. */
async function bodyApp(options: ValidationPluginOptions): Promise<IKernelApplication> {
  const app = await createApplication({ plugins: [RuntimePlugin(), ValidationPlugin(options)] });
  await app.start();
  app.router.post('/users', {
    // A loose object keeps what it does not declare, so the policy is what
    // decides whether `admin` survives.
    middleware: [validateBody(z.looseObject({ name: z.string() }))],
    handler: (ctx: IRequestContext) => ctx.response.json(ctx.state.get(validatedStateKey('body'))),
  });
  return app;
}

/** Posts a body with one undeclared property and reads the validated value back. */
async function postUser(app: IKernelApplication): Promise<Record<string, unknown>> {
  const response = await app.inject({
    method: 'POST',
    url: 'http://test.local/users',
    headers: { 'content-type': 'application/json' },
    body: { name: 'Ada', admin: true },
  });
  return response.json<Record<string, unknown>>();
}

describe('sanitizer rules', () => {
  it('refuses a maxLength that is not a whole number of 0 or more; 0 empties the string', () => {
    expect(() => createSanitizer({ maxLength: 1.5 })).toThrow(RangeError);
    expect(() => createSanitizer({ maxLength: 1.5 })).toThrow(/'maxLength'/);
    // Control: 0 is a length, and truncates to nothing.
    expect(createSanitizer({ maxLength: 0 })('hello')).toBe('');
    expect(createSanitizer({ maxLength: 5 })('hello world')).toBe('hello');
  });

  it('refuses a switch that is not a boolean, naming the rule', () => {
    for (const name of ['trim', 'toLowerCase', 'toUpperCase', 'stripTags', 'htmlEncode'] as const) {
      expect(() => createSanitizer({ [name]: 'true' } as SanitizationRules)).toThrow(
        new TypeError(
          `validation-plugin: '${name}' must be a boolean; received a string. Convert environment text yourself, for example value === 'true'.`,
        ),
      );
    }
    expect(createSanitizer({ trim: true })('  a  ')).toBe('a');
  });

  it('refuses an allowedTags that is not a list of tag names', () => {
    expect(() => createSanitizer({ allowedTags: 'b' as never })).toThrow(/'allowedTags'/);
    expect(() => createSanitizer({ allowedTags: [' b'] })).toThrow(/'allowedTags\[0\]'/);
  });

  it('removes every tag for allowedTags: [], and only the unlisted tags for a list', () => {
    expect(createSanitizer({ allowedTags: [] })('<b>hello<i>world</i></b>')).toBe('helloworld');
    expect(createSanitizer({ allowedTags: [] })('<b>hi</b>')).toBe('hi');
    // Control: a listed tag stays.
    expect(createSanitizer({ allowedTags: ['b'] })('<b>hello<i>world</i></b>')).toBe(
      '<b>helloworld</b>',
    );
    // stripTags without a list still removes every tag.
    expect(createSanitizer({ stripTags: true })('<b>hi</b>')).toBe('hi');
  });

  it('refuses a pattern that is not a regular expression', () => {
    for (const value of [null, '^[a-z]+$', 7, {}, { source: 'a', flags: '' }]) {
      expect(() => createSanitizer({ pattern: value as never })).toThrow(
        /^validation-plugin: 'pattern' must be a regular expression/,
      );
    }
  });

  it('gives the same answer on every call for a pattern with the g or y flag', () => {
    // The answer must not depend on earlier calls: a `g` pattern keeps its position between tests.
    const global = createSanitizer({ pattern: /^a/g });
    expect([global('ab'), global('ab'), global('ab')]).toEqual(['ab', 'ab', 'ab']);
    const sticky = createSanitizer({ pattern: /^ab/y });
    expect([sticky('abc'), sticky('abc'), sticky('abc')]).toEqual(['abc', 'abc', 'abc']);
    // A sticky pattern that cannot match at the start misses on every call alike.
    const anchored = createSanitizer({ pattern: /b/y });
    expect([anchored('abc'), anchored('abc')]).toEqual(['', '']);
    // Control: a pattern without either flag is unchanged.
    expect(createSanitizer({ pattern: /^[a-z]+$/ })('abc123')).toBe('');
    expect(createSanitizer({ pattern: /^[a-z]+$/ })('abc')).toBe('abc');
  });

  it('leaves the lastIndex of the caller\u2019s pattern where it was', () => {
    const pattern = /^a/g;
    const sanitize = createSanitizer({ pattern });
    sanitize('ab');
    sanitize('ab');
    expect(pattern.lastIndex).toBe(0);
  });
});

describe('error formatter', () => {
  it('awaits a custom errorFormat that resolves asynchronously', async () => {
    const asyncApp = await invalidApp(async (issues) => {
      await Promise.resolve();
      return { errors: issues.map(({ path }) => ({ field: path, message: `async:${path}` })) };
    });
    // Control: a synchronous formatter.
    const syncApp = await invalidApp((issues) => ({
      errors: issues.map(({ path }) => ({ field: path, message: `sync:${path}` })),
    }));
    try {
      expect(await postInvalidName(asyncApp)).toEqual({
        errors: [{ field: 'name', message: 'async:name' }],
      });
      // Control: a synchronous formatter is served the same way.
      expect(await postInvalidName(syncApp)).toEqual({
        errors: [{ field: 'name', message: 'sync:name' }],
      });
    } finally {
      await asyncApp.stop();
      await syncApp.stop();
    }
  });

  it('awaits a custom errorFormat for a body that cannot be read', async () => {
    const app = await invalidApp(async () => {
      await Promise.resolve();
      return { errors: [{ field: '', message: 'async: unreadable' }] };
    });
    try {
      const response = await app.inject({
        method: 'POST',
        url: 'http://test.local/users',
        headers: { 'content-type': 'application/json' },
        body: '{ not json',
      });
      expect(response.statusCode).toBe(400);
      expect(response.json<FormatValidationErrors>()).toEqual({
        errors: [{ field: '', message: 'async: unreadable' }],
      });
    } finally {
      await app.stop();
    }
  });
});

/** An application whose route validates a body with one async-aware formatter. */
async function invalidApp(errorFormat: ValidationErrorFormatter): Promise<IKernelApplication> {
  const app = await createApplication({
    plugins: [RuntimePlugin(), ValidationPlugin({ errorFormat })],
  });
  await app.start();
  app.router.post('/users', {
    middleware: [validateBody(z.object({ name: z.string() }))],
    handler: (ctx: IRequestContext) => ctx.response.json({ ok: true }),
  });
  return app;
}

async function postInvalidName(app: IKernelApplication): Promise<FormatValidationErrors> {
  const response = await app.inject({
    method: 'POST',
    url: 'http://test.local/users',
    headers: { 'content-type': 'application/json' },
    body: { name: 7 },
  });
  expect(response.statusCode).toBe(400);
  return response.json<FormatValidationErrors>();
}

describe('forms option', () => {
  it("refuses forms: 'true' where each middleware builder receives it", () => {
    const schema = z.object({ name: z.string() });
    const built: unknown[] = [];
    expect(() =>
      createValidationMiddleware(schema, 'body', service, formatter, { forms: 'true' as never }),
    ).toThrow(TypeError);
    expect(() => service.middleware(schema, 'body', { forms: 'true' as never })).toThrow(
      new TypeError(
        "validation-plugin: 'forms' must be a boolean; received a string. Convert environment text yourself, for example value === 'true'.",
      ),
    );
    expect(() => validateBody(schema, { forms: 'true' as never })).toThrow(TypeError);
    // Control: the boolean, either value, builds at each entry point.
    for (const forms of [true, false]) {
      const options: ValidationMiddlewareOptions = { forms };
      built.push(
        createValidationMiddleware(schema, 'body', service, formatter, options),
        service.middleware(schema, 'body', options),
        validateBody(schema, options),
      );
    }
    expect(built).toHaveLength(6);
  });
});

describe('formFile options', () => {
  it('refuses a mimeTypes that is not a list of names', () => {
    expect(() => formFile({ mimeTypes: 'image/*' as never })).toThrow(
      new TypeError(
        "validation-plugin: 'mimeTypes' must be a list of strings with clean edges; received a string. For one entry, use [value].",
      ),
    );
    expect(() => formFile({ mimeTypes: [1 as never] })).toThrow(/'mimeTypes\[0\]'/);
    // Control: a list of MIME essences constructs, and so does no list.
    expect(() => formFile({ mimeTypes: ['image/*'] })).not.toThrow();
    expect(() => formFile()).not.toThrow();
  });
});

/** Calls that take an options object, given the value in its place. */
const objectReaders: Readonly<Record<string, (value: never) => unknown>> = {
  ValidationPlugin: (value) => ValidationPlugin(value),
  validateBody: (value) => validateBody({ safeParse: () => ({ success: true, data: 1 }) }, value),
  sanitizer: (value) => createSanitizer(value),
  formFile: (value) => formFile(value),
};

describe.each(Object.keys(objectReaders))('%s: the options object', (name) => {
  it.each(refusedValues('object'))('refuses $label', ({ label, make }) => {
    // Left out means the defaults, where the argument is optional.
    if (label === 'undefined') return;
    const value = make() as never;
    void Promise.resolve(value).catch(() => {});
    expect(() => objectReaders[name]!(value)).toThrow(/must be an? /);
  });

  it('accepts a class instance', () => {
    class Empty {}
    expect(() => objectReaders[name]!(new Empty() as never)).not.toThrow();
  });
});
