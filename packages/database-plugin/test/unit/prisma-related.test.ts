/** What an object in the data of a related record counts as. */
import { describe, expect, it } from 'vitest';
import { relatedPlace } from '../../src/adapters/prisma/prisma-related.ts';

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
    // Prisma has a `data` of its own.
    ['lines.create.data', 9],
  ])('counts as five inside a JSON field: %s', (path, members) => {
    expect(membersAt(path)).toBe(members);
    expect(membersAt(path, true)).toBe(members === 5 ? 5 : 100);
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
  ])('counts as 1,000 in a deleteMany where Prisma emulates relations: %s', (path, members) => {
    expect(membersAt(path, true)).toBe(members);
  });

  it('counts a deleteMany by its model where the database has the foreign keys', () => {
    expect(membersAt('lines.deleteMany')).toBe(9);
    expect(membersAt('gone.deleteMany')).toBe(100);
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
    expect(relatedPlace(client, undefined, 'lines', false).members).toBe(100);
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
