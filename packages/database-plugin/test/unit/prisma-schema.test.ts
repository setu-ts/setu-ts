/** Which fields the relations of a Prisma schema refer to. */
import { describe, expect, it } from 'vitest';
import { referredFieldsOf } from '../../src/adapters/prisma/prisma-schema.ts';

const clientOf = (inlineSchema: unknown) => ({ _engineConfig: { inlineSchema } });
const referred = (schema: string, model = 'Card'): string[] | undefined => {
  const fields = referredFieldsOf(clientOf(schema), model);
  return fields === undefined ? undefined : [...fields].sort();
};
const card = (...lines: string[]) =>
  `model Card {\n  id Int @id\n  code String @unique\n${lines.map((line) => `  ${line}\n`).join('')}}\n`;
const line = (...lines: string[]) =>
  `model Line {\n  id Int @id\n  cardId Int\n${lines.map((each) => `  ${each}\n`).join('')}}\n`;

describe('the fields a relation refers to', () => {
  it.each<[string, string, string[]]>([
    ['the id', line('card Card @relation(fields: [cardId], references: [id])'), ['id']],
    ['a unique field', line('card Card @relation(fields: [cardId], references: [code])'), ['code']],
    [
      'several fields',
      line('card Card? @relation(fields: [cardId, code], references: [id, code])'),
      ['code', 'id'],
    ],
    [
      'fields two relations name',
      line(
        'one Card @relation("one", fields: [cardId], references: [id])',
        'two Card @relation(name: "two", references: [code], fields: [code], onUpdate: NoAction)',
      ),
      ['code', 'id'],
    ],
    [
      'a relation over several lines',
      line(
        'card Card @relation(',
        '  // references: [code]',
        '  fields: [cardId],',
        '  references: [',
        '    id',
        '  ],',
        '  onUpdate: Restrict',
        ')',
      ),
      ['id'],
    ],
    [
      'a relation with a map and other attributes',
      line(
        'card Card @relation(fields: [cardId], references: [id], map: "references: [code]") @ignore',
        '@@map("Card")',
      ),
      ['id'],
    ],
    [
      'a comment and a text that name a reference',
      line(
        '// card Card @relation(fields: [cardId], references: [id])',
        '/* card Card @relation(fields: [cardId], references: [id]) */',
        'text String @default("references: [id]")',
        'link String @default("https://a.test/*") // references: [code]',
      ),
      [],
    ],
    ['no relation', line(), []],
    [
      'the other side of a relation',
      line('cards Card[] @relation("cards")', 'last Card? @relation("last")'),
      [],
    ],
    [
      'a field named model',
      line('model Card @relation(fields: [cardId], references: [id])'),
      ['id'],
    ],
  ])('reads %s', (_label, other, fields) => {
    for (const schema of [
      card() + other,
      other + card(),
      (card() + other).replace(/\n/g, '\r\n'),
    ]) {
      expect(referred(schema)).toEqual(fields);
    }
  });

  it('reads a field by its name in the schema, not in the database', () => {
    const mapped = card('serial Int @unique @map("id")', '@@map("Line")');
    const other = line('card Card @relation(fields: [cardId], references: [serial])');
    expect(referred(mapped + other)).toEqual(['serial']);
    expect(referred(mapped + other, 'Line')).toEqual([]);
  });

  it.each([
    ['after a comment', 'text String // text\r  card Card'],
    ['between two fields', 'text String\r  card Card'],
  ])('reads a line that ends with a carriage return: %s', (_label, start) => {
    const other = line(`${start} @relation(fields: [cardId], references: [id])`);
    expect(referred(card() + other)).toEqual(['id']);
  });

  it('reads a relation to the same model and to a view', () => {
    const own = card('upId Int?', 'up Card? @relation("up", fields: [upId], references: [id])');
    expect(referred(own)).toEqual(['id']);
    const view = card().replace('model', 'view');
    expect(
      referred(view + line('card Card @relation(fields: [cardId], references: [code])')),
    ).toEqual(['code']);
  });

  it.each([
    ['a reference in a form it does not know', line('card Card @relation(references: ["id"])')],
    ['a reference to a model that is not there', line('card Cart @relation(references: [id])')],
    ['a reference outside a model', 'type Part {\n  references: [id]\n}\n'],
    ['a model without an end', 'model Line {\n  id Int @id\n'],
    ['two models of one name', card()],
  ])('does not tell for %s', (_label, other) => {
    expect(referred(card() + other)).toBeUndefined();
  });

  it('does not tell without a schema or for a model it does not list', () => {
    for (const client of [null, {}, { _engineConfig: null }, clientOf(undefined), clientOf('')]) {
      expect(referredFieldsOf(client, 'Card')).toBeUndefined();
    }
    expect(referred(card(), 'Other')).toBeUndefined();
  });

  it('reads the schema of a client once', () => {
    let reads = 0;
    const _engineConfig = {
      get inlineSchema() {
        reads += 1;
        return card();
      },
    };
    for (const client of [{ _engineConfig }, { _engineConfig }]) {
      expect(referredFieldsOf(client, 'Card')?.size).toBe(0);
    }
    expect(reads).toBe(1);
  });
});
