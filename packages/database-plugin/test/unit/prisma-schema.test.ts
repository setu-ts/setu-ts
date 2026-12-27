/** The schema text a generated Prisma client carries. */
import { describe, expect, it } from 'vitest';
import { inlineSchemaOf, plainSchemaOf } from '../../src/adapters/prisma/prisma-schema.ts';

const clientOf = (inlineSchema: unknown) => ({ _engineConfig: { inlineSchema } });

describe('the schema of a Prisma client', () => {
  it.each(['\n', '\r\n', '\r'])(
    'ends every line with a line feed, whatever it ends with',
    (end) => {
      expect(inlineSchemaOf(clientOf(['model A {', '  id Int', '}'].join(end)))).toBe(
        'model A {\n  id Int\n}',
      );
    },
  );

  it('has no comments and no text in quotes in its plain form', () => {
    const schema = 'a "x // \\" y" // one\rb /* two\r\n three */ c "https://a.test/*" d';
    expect(plainSchemaOf(clientOf(schema))).toBe('a "" \nb  c "" d');
  });

  it.each([undefined, null, {}, clientOf(undefined), clientOf(1), { _engineConfig: null }])(
    'is undefined for a client that shows none: %o',
    (client) => {
      expect(inlineSchemaOf(client)).toBeUndefined();
      expect(plainSchemaOf(client)).toBeUndefined();
    },
  );
});
