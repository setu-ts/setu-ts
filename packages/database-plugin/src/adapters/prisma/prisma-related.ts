/**
 * What an object inside the data of a related record counts as.
 *
 * It counts by the columns of its model, and as at least a fixed number where
 * Prisma emulates the relations, or its model or the mode is not known. The
 * model follows from the place of the object in the data of the write.
 *
 * @module
 */

/** What an object counts as besides the columns of its model, and each object inside JSON. */
const OBJECT_MEMBERS = 5;

/** The least an object counts as where relations are emulated, or its model or the mode is not known. */
const HEAVY_OBJECT_MEMBERS = 100;

/** The least a `deleteMany` condition counts as where relations are emulated, or the mode is not known. */
const EMULATED_DELETE_MEMBERS = 1_000;

/**
 * How an object is read: the operations on a relation, an operation that names
 * its parts (such as `where` and `data`), an `update`, the fields to write, a
 * condition, the condition of a `deleteMany`, or a condition on a relation.
 */
type Reading = 'operations' | 'parts' | 'update' | 'data' | 'where' | 'deleted' | 'filter';

/** How Prisma reads what an operation on a relation is given. */
const OPERATIONS: ReadonlyMap<string, Reading> = new Map<string, Reading>([
  ['create', 'data'],
  ['createMany', 'parts'],
  ['connect', 'where'],
  ['connectOrCreate', 'parts'],
  ['set', 'where'],
  ['disconnect', 'where'],
  ['delete', 'where'],
  ['deleteMany', 'deleted'],
  ['update', 'update'],
  ['updateMany', 'parts'],
  ['upsert', 'parts'],
]);

/** The names that lead from a relation in a condition to the condition on its records. */
const QUANTIFIERS: ReadonlySet<string> = new Set(['is', 'isNot', 'some', 'every', 'none']);

/** What a client tells about one field of a model. */
interface IField {
  readonly kind: string;
  readonly type: string;
}

/** What a client tells about one model. */
interface IModel {
  readonly columns: number;
  readonly fields: ReadonlyMap<string, IField>;
}

/** Where in the data of a write an object stands. */
export interface IRelatedPlace {
  /** The members the object counts as, besides its names. */
  readonly members: number;
  /** The place of an object under `name` of this one. */
  under(name: string): IRelatedPlace;
}

/** The models read so far, per list of a client: its transactions and extensions share it. */
const MODELS = new WeakMap<object, Map<string, IModel | undefined>>();

/** Whether `value` is an object, so that its members can be read. */
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** The model `name` as the client lists it, or `undefined` when it does not. */
function modelOf(client: unknown, name: string): IModel | undefined {
  const list = (client as { _runtimeDataModel?: unknown } | null | undefined)?._runtimeDataModel;
  if (!isObject(list)) return undefined;
  let models = MODELS.get(list);
  if (models === undefined) MODELS.set(list, (models = new Map()));
  if (!models.has(name)) models.set(name, readModel(list, name));
  return models.get(name);
}

/** Reads one model of the list a generated client carries. */
function readModel(list: Record<string, unknown>, name: string): IModel | undefined {
  const { models } = list;
  if (!isObject(models) || !Object.hasOwn(models, name)) return undefined;
  const listed = (models[name] as { fields?: unknown } | null | undefined)?.fields;
  if (!Array.isArray(listed)) return undefined;
  const fields = new Map<string, IField>();
  let columns = 0;
  for (const field of listed as readonly unknown[]) {
    if (!isObject(field)) return undefined;
    const { name: key, kind, type } = field;
    if (typeof key !== 'string' || typeof kind !== 'string' || typeof type !== 'string') {
      return undefined;
    }
    fields.set(key, { kind, type });
    if (kind !== 'object') columns += 1;
  }
  return { columns, fields };
}

/** An object inside a JSON value: Prisma sends the whole value as one. */
const IN_JSON: IRelatedPlace = { members: OBJECT_MEMBERS, under: () => IN_JSON };

/** An object of a model the client does not list. */
const UNLISTED: IRelatedPlace = { members: HEAVY_OBJECT_MEMBERS, under: () => UNLISTED };

/** The same where relations are emulated: any `deleteMany` may be the operation. */
const UNLISTED_EMULATED: IRelatedPlace = {
  members: HEAVY_OBJECT_MEMBERS,
  under: (name) => (name === 'deleteMany' ? UNLISTED_DELETE : UNLISTED_EMULATED),
};

/** The condition of a `deleteMany` on such a model. */
const UNLISTED_DELETE: IRelatedPlace = {
  members: EMULATED_DELETE_MEMBERS,
  under: UNLISTED_EMULATED.under,
};

/** The place of an object that can be read in several ways: it counts as the most of them. */
class EitherPlace implements IRelatedPlace {
  readonly members: number;

  constructor(readonly places: readonly IRelatedPlace[]) {
    this.members = Math.max(...places.map((place) => place.members));
  }

  under(name: string): IRelatedPlace {
    return eitherOf(...this.places.map((place) => place.under(name)));
  }
}

/** One place for all of `places`, each kept once, so a deep path does not add up. */
function eitherOf(...places: readonly (IRelatedPlace | undefined)[]): IRelatedPlace {
  const each = new Set<IRelatedPlace>();
  for (const place of places) {
    if (place instanceof EitherPlace) for (const one of place.places) each.add(one);
    else if (place !== undefined) each.add(place);
  }
  const [only] = each;
  return each.size === 1 && only !== undefined ? only : new EitherPlace([...each]);
}

/** The places in the data of the writes through one client. */
class Places {
  private readonly _known = new Map<string, IRelatedPlace>();

  constructor(
    private readonly _client: unknown,
    private readonly _emulated: boolean,
  ) {}

  /** The place of an object of the model `name`, read as `reading`. */
  of(name: string, reading: Reading): IRelatedPlace {
    const key = `${reading} ${name}`;
    const known = this._known.get(key);
    if (known !== undefined) return known;
    const model = modelOf(this._client, name);
    let place: IRelatedPlace;
    if (model === undefined) place = this._emulated ? UNLISTED_EMULATED : UNLISTED;
    else {
      const least = !this._emulated
        ? 0
        : reading === 'deleted'
          ? EMULATED_DELETE_MEMBERS
          : HEAVY_OBJECT_MEMBERS;
      place = {
        members: Math.max(least, OBJECT_MEMBERS + model.columns),
        under: (field) => this._under(name, model, reading, field),
      };
    }
    this._known.set(key, place);
    return place;
  }

  private _under(name: string, model: IModel, reading: Reading, key: string): IRelatedPlace {
    switch (reading) {
      case 'operations':
        return this.of(name, OPERATIONS.get(key) ?? 'data');
      case 'parts':
        return this.of(name, key === 'where' ? 'where' : 'data');
      case 'update': {
        // It names its parts or, for a single record, may name the fields at once.
        const field = this._field(model, key, 'operations');
        if (key === 'where') return eitherOf(this.of(name, 'where'), field);
        return key === 'data'
          ? eitherOf(this.of(name, 'data'), field)
          : (field ?? this.of(name, 'data'));
      }
      case 'data':
        return this._field(model, key, 'operations') ?? this.of(name, 'data');
      case 'filter': {
        // So may a condition on a single record.
        const field = this._field(model, key, 'filter');
        const where = this.of(name, 'where');
        return QUANTIFIERS.has(key) ? eitherOf(where, field) : (field ?? where);
      }
      default:
        return this._field(model, key, 'filter') ?? this.of(name, 'where');
    }
  }

  /** The place under a relation or a JSON field, or `undefined` for any other name. */
  private _field(model: IModel, key: string, reading: Reading): IRelatedPlace | undefined {
    const field = model.fields.get(key);
    if (field?.kind === 'object') return this.of(field.type, reading);
    return field?.type === 'Json' ? IN_JSON : undefined;
  }
}

/**
 * The place of the value of `field` in the data of a write.
 *
 * @param client - The root, transaction or extended client
 * @param model - The name of the model that is written
 * @param field - The field of that model
 * @param emulated - Whether Prisma emulates the relations, or may do so
 * @returns The place, from which those of the objects inside follow
 * @internal
 */
export function relatedPlace(
  client: unknown,
  model: string,
  field: string,
  emulated: boolean,
): IRelatedPlace {
  const known = modelOf(client, model)?.fields.get(field);
  if (known === undefined) return emulated ? UNLISTED_EMULATED : UNLISTED;
  if (known.kind !== 'object') return IN_JSON;
  return new Places(client, emulated).of(known.type, 'operations');
}
