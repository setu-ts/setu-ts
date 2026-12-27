import { CAPABILITIES, UnknownPayloadFieldError } from '@setu-ts/common';
import { errorHandler } from '@setu-ts/exceptions';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { DatabasePlugin } from '../../src/index.ts';
import type { IDatabaseService } from '../../src/index.ts';
import { expectUnknownReadField } from '../fixtures/unknown-read-field.ts';
import { describe, expect, it } from 'vitest';
import { drizzle } from 'drizzle-orm/pg-proxy';
import { pgTable, text } from 'drizzle-orm/pg-core';
import { DrizzleAdapter } from '../../src/adapters/drizzle/drizzle-adapter.ts';
import { createDrizzleDatabase } from '../../src/query/drizzle-database.ts';
import { InvalidQueryError } from '../../src/errors.ts';
import { unknownColumnError } from '../../src/query/query-builder.ts';
import { renderDiagnosticName, renderKeyValue } from '../../src/errors/diagnostic-name.ts';
import { MemoryAdapter } from '../../src/adapters/memory/memory-adapter.ts';

describe('bounded names in database diagnostics', () => {
  for (const [field, rendered] of [
    ['field\r\nforged\t"\\', '"field\\r\\nforged\\t\\"\\\\"'],
    ['x'.repeat(64), `"${'x'.repeat(64)}"`],
    ['x'.repeat(200), `"${'x'.repeat(64)}"…`],
    ['😀'.repeat(33), `"${'😀'.repeat(32)}"…`],
  ] as const) {
    it(`quotes and bounds a ${field.length}-code-unit name in all three messages`, async () => {
      const database = drizzle(() => {
        throw new Error('an unknown column must be refused before I/O');
      });
      const adapter = new DrizzleAdapter({
        drizzleInstance: createDrizzleDatabase(database, (db, work) => db.transaction(work)),
        drizzleTables: { User: pgTable('users', { id: text('id').primaryKey() }) },
      });
      await adapter.connect();
      try {
        const source = adapter.createDataSource('User');
        const messages: string[] = [];
        for (const query of [
          { select: [field] },
          { orderBy: { [field]: 'asc' as const } },
          { where: { [field]: 'value' } },
        ]) {
          const error: unknown = await source
            .findAll({
              where: {},
              orderBy: {},
              select: [],
              limit: -1,
              offset: 0,
              ...query,
            })
            .catch((error: unknown) => error);
          expect(error).toBeInstanceOf(Error);
          if ('where' in query)
            expect((error as Error).message).toBe(
              `Drizzle table 'User' has no ${rendered} column required by the database repository.`,
            );
          else expectUnknownReadField(error, rendered);
          messages.push((error as Error).message);
        }
        const memoryError = unknownColumnError('User', [{ id: '1' }], {
          select: [field],
          orderBy: {},
        });
        expectUnknownReadField(memoryError, rendered);
        expect(memoryError?.cause).toHaveProperty(
          'message',
          `Memory adapter: entity 'User' has no ${rendered} column for select. Known columns: "id".`,
        );
        messages.push(memoryError!.message);
        for (const message of messages) {
          expect(message).not.toMatch(/[\r\n]/);
          expect(message).not.toContain('x'.repeat(65));
        }
      } finally {
        await adapter.disconnect();
      }
    });
  }

  it('quotes and bounds EACH known memory column, retaining sorted order', () => {
    const error = unknownColumnError(
      'User',
      [
        {
          'z\r\nforged': 1,
          ['x'.repeat(200)]: 2,
          'a\r\nfirst': 3,
        },
      ],
      { select: [], orderBy: { missing: 'asc' } },
    );
    expectUnknownReadField(error, '"missing"');
    expect(error?.cause).toBeInstanceOf(Error);
    expect(error?.cause).toHaveProperty(
      'message',
      'Memory adapter: entity \'User\' has no "missing" column for orderBy. ' +
        `Known columns: "a\\r\\nfirst", "${'x'.repeat(64)}"…, "z\\r\\nforged".`,
    );
    expect(error?.message).not.toMatch(/[\r\n]/);
    expect(error?.message).not.toContain('x'.repeat(65));
  });
});

describe('one line, whatever the value holds', () => {
  it.each(['\u007f', '\u0085', '\u009f', '\u2028', '\u2029', '\n', '\u001b[31m'])(
    'escapes %j',
    (separator) => {
      const rendered = renderDiagnosticName(`a${separator}forged`);
      expect(rendered).toMatch(/^"a\\(u[0-9a-f]{4}|n)/);
      expect(rendered).toMatch(/^[\x20-\x7e]*$/);
    },
  );
});

describe('renderKeyValue', () => {
  const hex = '507f1f77bcf86cd799439011';
  it.each([
    ['p1', '"p1"'],
    ['x\nforged', '"x\\nforged"'],
    [7, '7'],
    [9007199254740993n, '9007199254740993'],
    [new Date('2026-01-02T03:04:05.006Z'), '"2026-01-02T03:04:05.006Z"'],
    [new Date(Number.NaN), '<invalid date>'],
    [{ toHexString: () => hex }, `"${hex}"`],
    [{ toHexString: hex }, '<object>'],
    [{}, '<object>'],
    [null, '<null>'],
    [true, '<boolean>'],
  ])('renders a key value %#', (value, rendered) => {
    expect(renderKeyValue(value)).toBe(rendered);
  });
});

describe('non-string names (M113g audit L7)', () => {
  it.each([
    [123, '<number>'],
    [null, '<null>'],
    [undefined, '<undefined>'],
    [[], '<object>'],
  ])('renders %j as %s without throwing', (name, rendered) => {
    expect(renderDiagnosticName(name)).toBe(rendered);
  });

  it('a memory select naming a non-string field rejects with the named refusal, never throws', async () => {
    const adapter = new MemoryAdapter();
    await adapter.connect();
    const source = adapter.createDataSource('U');
    await source.create({ id: 'a', name: 'x' });
    let result: Promise<unknown> | undefined;
    expect(() => {
      result = source.findAll({
        where: {},
        orderBy: {},
        limit: -1,
        offset: 0,
        select: [123 as unknown as string],
      });
    }).not.toThrow();
    await expect(result).rejects.toThrow(InvalidQueryError);
  });
});

describe('the two renderDiagnosticName copies agree', () => {
  // The plugin's own copy and the common copy must render every name the same,
  // so an entity refused by either package reads the same in a diagnostic.
  const names: readonly unknown[] = [
    'plain',
    '',
    'a"quote',
    'back\\slash',
    'new\nline',
    'tab\there',
    'nul\u0000byte',
    'del\u007fbyte',
    'c1\u0085byte',
    'c1\u009fbyte',
    'line\u2028sep',
    'line\u2029sep',
    '\ud800lone-surrogate',
    '😀',
    'x'.repeat(64),
    `${'x'.repeat(64)}y`,
    'x'.repeat(200),
    123,
    null,
    undefined,
    [],
  ];

  it.each(names)('renders %j identically through the error and the function', (name) => {
    const field = name as string;
    expect(new UnknownPayloadFieldError('E', field).message).toBe(
      `Entity 'E' has no payload field ${renderDiagnosticName(field)}.`,
    );
  });
});

describe.each(['memory list', 'memory transaction list', 'drizzle list', 'drizzle page'] as const)(
  '%s',
  (path) => {
    it.each(['select', 'orderBy'] as const)(
      'answers an unknown %s field with fixed detail',
      async (clause) => {
        const database = drizzle(() => {
          throw new Error('an unknown column must be refused before I/O');
        });
        const adapter = path.startsWith('drizzle')
          ? new DrizzleAdapter({
              drizzleInstance: createDrizzleDatabase(database, (db, work) => db.transaction(work)),
              drizzleTables: {
                Widget: pgTable('widgets', {
                  id: text('id').primaryKey(),
                  internalCode: text('internal_code'),
                }),
              },
            })
          : new MemoryAdapter();
        const app = createApplication({
          plugins: [RuntimePlugin(), DatabasePlugin({ type: 'custom', adapter })],
        });
        app.middleware.add(errorHandler({ format: 'rfc9457' }), { priority: 10, name: 'errors' });
        const options =
          clause === 'select'
            ? { select: ['absent'], limit: 1 }
            : { orderBy: { absent: 'asc' as const }, limit: 1 };
        let caught: unknown;
        app.router.get('/widgets', {
          handler: async (ctx) => {
            const service = ctx.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
            try {
              if (path === 'memory transaction list') {
                return ctx.response.json(
                  await service.transaction((tx) => tx.getRepository('Widget').findAll(options)),
                );
              }
              const repo = service.getRepository('Widget');
              return ctx.response.json(
                path === 'drizzle page'
                  ? await repo.findPage(options)
                  : await repo.findAll(options),
              );
            } catch (error) {
              caught = error;
              throw error;
            }
          },
        });
        await app.start();
        try {
          if (adapter instanceof MemoryAdapter) {
            await adapter.createDataSource('Widget').create({ id: 'one', internalCode: 'stored' });
          }
          const response = await app.inject({ method: 'GET', url: 'http://localhost/widgets' });
          expect(response.statusCode).toBe(400);
          expectUnknownReadField(caught, '"absent"');
          expect((caught as Error).message).not.toContain('internalCode');
          const body = response.json<Record<string, unknown>>();
          expect(JSON.stringify(body)).not.toContain('internalCode');
          expect(body).toEqual({
            type: 'about:blank',
            title: 'Bad Request',
            status: 400,
            detail: 'The request names a field this resource does not have.',
            instance: '/widgets',
          });
        } finally {
          await app.stop();
        }
      },
    );
  },
);
