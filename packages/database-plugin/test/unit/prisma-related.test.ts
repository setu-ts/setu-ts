/** What an object in the data of a related record counts as. */
import { describe, expect, it } from 'vitest';
import { membersOf, relatedPlace } from '../../src/adapters/prisma/prisma-related.ts';

const scalar = (name: string, type = 'String') => ({ name, kind: 'scalar', type });
const relation = (name: string, type: string) => ({ name, kind: 'object', type });
const wide = Array.from({ length: 120 }, (_, i) => scalar(`c${i}`));

const models = {
  Order: { fields: [scalar('id'), relation('lines', 'Line'), relation('gone', 'Missing')] },
  Line: {
    fields: [
      scalar('id'),
      { name: 'state', kind: 'enum', type: 'State' },
      scalar('meta', 'Json'),
      scalar('data', 'Json'),
      relation('order', 'Order'),
      relation('wide', 'Wide'),
    ],
  },
  Wide: { fields: [...wide, relation('line', 'Line')] },
};
const client = { _runtimeDataModel: { models } };

/** What the object at `path` under `field` of an order counts as. */
function membersAt(path: string, emulated = false, of: unknown = client, model = 'Order'): number {
  const [field = '', ...names] = path.split('.');
  return names.reduce((place, name) => place.under(name), relatedPlace(of, model, field, emulated))
    .members;
}

describe('an object in the data of a related record', () => {
  it.each([
    ['lines', 9],
    ['lines.create', 9],
    ['lines.update.data', 9],
    ['lines.create.order', 6],
    ['lines.create.order.create.lines.create', 9],
    ['lines.create.wide.create', 125],
    ['lines.deleteMany.wide.is.line.is', 9],
    ['lines.create.toString', 9],
  ])('counts as five and the columns of its model: %s', (path, members) => {
    expect(membersAt(path)).toBe(members);
  });

  it.each([
    ['lines.create.meta', 5],
    ['lines.create.meta.a.wide', 5],
    ['lines.create.data', 5],
    ['lines.updateMany.where.meta', 5],
    ['lines.update.meta.a', 5],
    ['lines.update.data.meta.a', 5],
  ])('counts as five inside a JSON field: %s', (path, members) => {
    expect(membersAt(path)).toBe(members);
    expect(membersAt(path, true)).toBe(members);
  });

  // A card of 9 columns whose relations and JSON field have the names of operations:
  // `set` leads to a model of 1 column, `data` to one of 2, and `update` holds JSON.
  const named = {
    _runtimeDataModel: {
      models: {
        Deck: { fields: [relation('cards', 'Card')] },
        Card: {
          fields: [
            ...wide.slice(0, 7),
            scalar('id'),
            scalar('update', 'Json'),
            relation('set', 'One'),
            relation('data', 'Two'),
            relation('some', 'Two'),
            relation('parts', 'Two'),
            relation('not', 'One'),
          ],
        },
        One: { fields: [scalar('id'), relation('card', 'Card')] },
        Two: { fields: [scalar('id'), scalar('parts', 'Json')] },
      },
    },
  };
  it.each([
    ['cards.set', 14],
    ['cards.createMany', 14],
    ['cards.createMany.data', 14],
    ['cards.updateMany.data', 14],
    ['cards.upsert.update', 14],
    ['cards.connectOrCreate.where', 14],
    ['cards.connectOrCreate.create', 14],
    // In the fields to write, the same names are the relations.
    ['cards.create.set', 6],
    ['cards.create.set.connect', 6],
    ['cards.create.set.create.card.create', 14],
    ['cards.create.data.create', 7],
    ['cards.create.update', 5],
    ['cards.create.update.set.a', 5],
    // An `update` names its parts or, for one record, the fields: the most counts.
    ['cards.update', 14],
    ['cards.update.data', 14],
    ['cards.update.data.parts.create', 7],
    ['cards.update.set.connect', 6],
    ['cards.update.where.set.is', 6],
    // In a condition.
    ['cards.delete.AND', 14],
    ['cards.delete.set', 6],
    ['cards.delete.set.is', 6],
    ['cards.delete.set.card', 14],
    ['cards.delete.set.isNot.card.is', 14],
    ['cards.delete.set.card.some', 14],
    ['cards.delete.set.card.data', 7],
    // The value of a column, whatever its names.
    ['cards.delete.id.not', 14],
    ['cards.create.id.set', 14],
    // Prisma refuses such a name.
    ['cards.other', 14],
  ])('counts by its place when fields have the names of operations: %s', (path, members) => {
    expect(membersAt(path, false, named, 'Deck')).toBe(members);
    expect(membersAt(path, true, named, 'Deck')).toBe(members === 5 ? 5 : 100);
  });

  it('follows a deep path in which each name can be read in several ways', () => {
    const own = {
      _runtimeDataModel: {
        models: {
          Node: { fields: [scalar('id'), relation('update', 'Node'), relation('data', 'Node')] },
        },
      },
    };
    expect(membersAt(`update${'.data.data.update'.repeat(1_700)}`, false, own, 'Node')).toBe(6);
  });

  it('counts as at least 100 where Prisma emulates relations', () => {
    expect(membersAt('lines.create', true)).toBe(100);
    expect(membersAt('lines.create.order.create', true)).toBe(100);
    expect(membersAt('lines.create.wide.create', true)).toBe(125);
  });

  it.each([
    ['lines.deleteMany', 1_000],
    ['lines.update.data.order.update.lines.deleteMany', 1_000],
    ['gone.deleteMany', 1_000],
    ['other.deleteMany', 1_000],
    // What is inside its condition counts as elsewhere.
    ['lines.deleteMany.AND', 100],
    ['lines.deleteMany.id', 100],
    ['lines.deleteMany.wide.is', 125],
    ['lines.delete', 100],
    ['lines.updateMany', 100],
  ])(
    'counts a deleteMany as 1,000, and the rest as elsewhere, where relations are emulated: %s',
    (path, members) => {
      expect(membersAt(path, true)).toBe(members);
    },
  );

  it('counts a deleteMany by its model where the database has the foreign keys', () => {
    expect(membersAt('lines.deleteMany')).toBe(9);
    expect(membersAt('gone.deleteMany')).toBe(100);
  });

  // Other models refer to the id and the code of a line, not to its state.
  const referring = {
    ...client,
    _engineConfig: {
      inlineSchema: `model Line {
  id Int @id
  state State
  order Order? @relation("lines")
}
model Order {
  id Int @id
  up Order? @relation(fields: [upId], references: [id])
  line Line @relation(fields: [lineId, lineState], references: [id, code])
}
`,
    },
  };
  const skip = { ifUndefined: () => skip };
  /** What `value` at `path` under `field` of an order counts as. */
  const countOf = (path: string, value: object, of: unknown = referring, emulated = true) => {
    const [field = '', ...names] = path.split('.');
    const start = relatedPlace(of, 'Order', field, emulated);
    return membersOf(
      names.reduce((place, name) => place.under(name), start),
      value,
    );
  };

  it.each<[string, object, number]>([
    // A `delete`, once for a list.
    ['lines', { delete: { id: 1 } }, 1_000],
    ['lines', { delete: {} }, 1_000],
    ['lines', { delete: true }, 1_000],
    ['lines', { delete: [{ id: 1 }] }, 1_000],
    ['lines', { delete: [{ id: 1 }, { id: 2 }], create: {} }, 1_000],
    ['lines.update.data.order', { delete: true }, 1_000],
    ['lines.upsert.update.order', { delete: { id: 1 } }, 1_000],
    ['lines.create.order.update.lines', { delete: true }, 1_000],
    ['lines', { delete: false }, 100],
    ['lines', { delete: [] }, 100],
    ['lines', { delete: undefined }, 100],
    ['lines', { delete: skip }, 100],
    ['lines.delete', { id: 1 }, 100],
    // A field a relation refers to, in what an `update` writes.
    ['lines.update.data', { id: 1 }, 1_000],
    ['lines.update.data', { code: { set: 1 } }, 1_000],
    ['lines.update.data', { id: { increment: 1 }, code: 2 }, 1_000],
    [
      'lines.update.data',
      new (class Named {
        id = null;
      })(),
      1_000,
    ],
    ['lines.update.data', Object.create({ id: 1 }), 1_000],
    ['lines.update', { id: 1 }, 1_000],
    ['lines.upsert.update', { id: 1 }, 1_000],
    ['lines.update.data.order.update', { id: 1 }, 1_000],
    ['lines.update.data', { id: undefined, code: skip }, 100],
    ['lines.update.data', { state: 'a', order: {}, wide: {} }, 100],
    ['lines.update.data', {}, 100],
    ['lines.update', { where: { id: 1 }, data: { id: 1 } }, 100],
    ['lines.update.where', { id: 1 }, 100],
    ['lines.update.data.id', { set: 1 }, 100],
    // Prisma does not work through the referring models for these.
    ['lines.create', { id: 1 }, 100],
    ['lines.upsert.create', { id: 1 }, 100],
    ['lines.upsert', { where: {}, update: {}, create: {} }, 100],
    ['lines.updateMany.data', { id: 1 }, 100],
    ['lines.connect', { id: 1 }, 100],
    ['lines.set', { id: 1 }, 100],
    ['lines.disconnect', { id: 1 }, 100],
    ['lines', { connect: { id: 1 }, set: [], disconnect: true, updateMany: {} }, 100],
    ['lines', { updateMany: { where: {}, data: { id: 1 } } }, 100],
  ])(
    'counts a delete and a referred field as 1,000 where relations are emulated: %s %o',
    (path, value, members) => {
      expect(countOf(path, value)).toBe(members);
      // With foreign keys an object counts by its model.
      expect(countOf(path, value, referring, false)).toBeLessThan(10);
    },
  );

  it('takes any column for a referred one when the schema does not tell', () => {
    expect(countOf('lines.update.data', { state: 'a' }, client)).toBe(1_000);
    expect(countOf('lines.update', { state: 'a' }, client)).toBe(1_000);
    expect(countOf('lines.update.data', { order: {}, wide: {} }, client)).toBe(100);
    expect(countOf('lines.update', { where: {}, order: {} }, client)).toBe(100);
  });

  it.each([
    ['a client without a list of models', {}, 'lines'],
    ['a model the client does not list', referring, 'gone'],
  ])('counts a delete and each update as 1,000 for %s', (_label, of, field) => {
    expect(countOf(field, { delete: true }, of)).toBe(1_000);
    expect(countOf(`${field}.update.data.any`, { delete: [{}] }, of)).toBe(1_000);
    expect(countOf(field, { delete: false }, of)).toBe(100);
    expect(countOf(`${field}.update`, { where: {}, data: {} }, of)).toBe(1_000);
    expect(countOf(`${field}.upsert.update`, {}, of)).toBe(1_000);
    expect(countOf(`${field}.update.data`, { id: 1 }, of)).toBe(100);
    expect(countOf(`${field}.updateMany`, { data: { id: 1 } }, of)).toBe(100);
    expect(countOf(field, { delete: true }, of, false)).toBe(100);
  });

  it('counts a delete as 1,000 where its place can be read in two ways', () => {
    const own = {
      _runtimeDataModel: {
        models: {
          Order: { fields: [relation('lines', 'Line')] },
          Line: { fields: [scalar('id'), relation('data', 'Order')] },
        },
      },
    };
    expect(countOf('lines.update.data', { delete: true }, own)).toBe(1_000);
    expect(countOf('lines.update.data', { id: 1 }, own)).toBe(1_000);
    expect(countOf('lines.update.data', { delete: false }, own)).toBe(100);
  });

  it.each([
    ['no list of models', {}],
    ['no client', null],
    ['no models', { _runtimeDataModel: {} }],
    ['another shape of models', { _runtimeDataModel: { models: [] } }],
    ['a model without fields', { _runtimeDataModel: { models: { Order: {}, Line: null } } }],
    ['a field of another shape', { _runtimeDataModel: { models: { Order: { fields: [null] } } } }],
    [
      'a field without a type',
      { _runtimeDataModel: { models: { Order: { fields: [{ name: 'lines', kind: 'object' }] } } } },
    ],
  ])('counts as 100 when the client shows %s', (_label, of) => {
    expect(membersAt('lines', false, of)).toBe(100);
    expect(membersAt('lines.create', false, of)).toBe(100);
  });

  it('counts as 100 for a relation or a model the client does not list', () => {
    expect(membersAt('gone.create')).toBe(100);
    expect(membersAt('other.create')).toBe(100);
    expect(membersAt('lines', false, client, 'toString')).toBe(100);
  });

  it('counts as five in a column of the model itself', () => {
    expect(membersAt('id.a.b', true)).toBe(5);
  });

  it('reads each model of a client once', () => {
    let reads = 0;
    const counted = {
      Order: models.Order,
      get Line() {
        reads += 1;
        return models.Line;
      },
    };
    const of = { _runtimeDataModel: { models: counted } };
    const extended = { _runtimeDataModel: of._runtimeDataModel };
    for (const each of [of, extended, of]) expect(membersAt('lines.create', false, each)).toBe(9);
    expect(reads).toBe(1);
  });
});
