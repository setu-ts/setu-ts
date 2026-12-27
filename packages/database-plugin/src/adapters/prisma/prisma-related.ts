/**
 * What an object inside the data of a related record counts as.
 *
 * It counts by the columns of its model, and as at least a fixed number where
 * Prisma emulates the relations, or its model or the mode is not known. The
 * model follows from the place of the object in the data of the write.
 *
 * @module
 */
import { referredFieldsOf } from './prisma-schema.ts';

/** What an object counts as besides the columns of its model, and each object inside JSON. */
const OBJECT_MEMBERS = 5;

/** The least an object counts as where relations are emulated, or its model or the mode is not known. */
const HEAVY_OBJECT_MEMBERS = 100;

/**
 * The least that counts for what makes Prisma work through the referring models,
 * where relations are emulated or the mode is not known: a condition of
 * `deleteMany`, a `delete`, and an `update` that writes a field a relation
 * refers to.
 */
const EMULATED_ACTION_MEMBERS = 1_000;

/**
 * How an object is read: the operations on a relation, an operation that names
 * its parts (such as `where` and `data`), an `update`, the fields of a new
 * record, the fields an `update` changes, a condition, the condition of a
 * `deleteMany`, a condition on a relation, or the value of a column.
 */
type Reading =
  'operations' | 'parts' | 'update' | 'data' | 'changes' | 'where' | 'deleted' | 'filter' | 'value';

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
  /** Whether `value` for `name` makes Prisma work through the referring models, or may do so. */
  heavy?(name: string, value: unknown): boolean;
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

/**
 * The members `value` counts as at `place`, besides its names. A mark of Prisma,
 * `skip` or `DbNull` and its like, is no object with data.
 *
 * @param place - Where the object stands in the data of the write
 * @param value - The object
 * @returns The number of members
 * @internal
 */
export function membersOf(place: IRelatedPlace, value: object): number {
  if (isMark(value)) return 0;
  if (place.heavy !== undefined) {
    // Inherited fields too, as Prisma reads them.
    for (const name in value) {
      const one: unknown = (value as Record<string, unknown>)[name];
      if (one === undefined || isSkip(one) || !place.heavy(name, one)) continue;
      return Math.max(EMULATED_ACTION_MEMBERS, place.members);
    }
  }
  return place.members;
}

/** Whether `value` is `Prisma.skip`: the field is left out. */
function isSkip(value: unknown): boolean {
  return typeof (value as { ifUndefined?: unknown } | null)?.ifUndefined === 'function';
}

/** Whether `value` is one of Prisma's own marks and no object with data. */
function isMark(value: object): boolean {
  return isSkip(value) || typeof (value as { _getName?: unknown })._getName === 'function';
}

/** An object of a model the client does not list. */
const UNLISTED: IRelatedPlace = { members: HEAVY_OBJECT_MEMBERS, under: () => UNLISTED };

/** Whether an operation on a relation deletes records one by one. `delete: false` and an empty list do not. */
function isDelete(name: string, value: unknown): boolean {
  return name === 'delete' && value !== false && !(Array.isArray(value) && value.length === 0);
}

/** The same where relations are emulated: any `deleteMany`, `delete` or `update` may be the operation. */
const UNLISTED_EMULATED: IRelatedPlace = {
  members: HEAVY_OBJECT_MEMBERS,
  under: (name) =>
    name === 'deleteMany' || name === 'update' ? UNLISTED_ACTION : UNLISTED_EMULATED,
  heavy: isDelete,
};

/** What such an operation is given. */
const UNLISTED_ACTION: IRelatedPlace = {
  members: EMULATED_ACTION_MEMBERS,
  under: UNLISTED_EMULATED.under,
  heavy: isDelete,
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

  heavy(name: string, value: unknown): boolean {
    return this.places.some((place) => place.heavy?.(name, value));
  }
}

/** One place for all of `places`, each kept once. */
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
          ? EMULATED_ACTION_MEMBERS
          : HEAVY_OBJECT_MEMBERS;
      place = {
        members: Math.max(least, OBJECT_MEMBERS + model.columns),
        under: (field) => this._under(name, model, reading, field),
        ...(this._emulated ? this._heavyOf(name, model, reading) : {}),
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
        if (key === 'where') return this.of(name, 'where');
        // Of an `upsert`, the fields for a record that is there.
        return this.of(name, key === 'update' ? 'changes' : 'data');
      case 'update': {
        // It names its parts or, for a single record, may name the fields at once.
        const field = this._field(name, model, key, 'operations');
        if (key === 'where') return eitherOf(this.of(name, 'where'), field);
        return key === 'data'
          ? eitherOf(this.of(name, 'changes'), field)
          : (field ?? this.of(name, 'changes'));
      }
      case 'changes':
        return this._field(name, model, key, 'operations') ?? this.of(name, 'changes');
      case 'data':
        return this._field(name, model, key, 'operations') ?? this.of(name, 'data');
      case 'filter': {
        // So may a condition on a single record.
        const field = this._field(name, model, key, 'filter');
        const where = this.of(name, 'where');
        return QUANTIFIERS.has(key) ? eitherOf(where, field) : (field ?? where);
      }
      case 'value':
        return this.of(name, 'value');
      default:
        return this._field(name, model, key, 'filter') ?? this.of(name, 'where');
    }
  }

  /** Tells which names of an object make Prisma work through the referring models. */
  private _heavyOf(name: string, model: IModel, reading: Reading): Pick<IRelatedPlace, 'heavy'> {
    if (reading === 'operations') return { heavy: isDelete };
    if (reading !== 'changes' && reading !== 'update') return {};
    const referred = referredFieldsOf(this._client, name);
    if (referred !== undefined) return { heavy: (field) => referred.has(field) };
    // Any column may be one when the schema does not tell.
    return { heavy: (field) => (model.fields.get(field)?.kind ?? 'object') !== 'object' };
  }

  /** The place under a field of the model, or `undefined` for any other name. */
  private _field(
    name: string,
    model: IModel,
    key: string,
    reading: Reading,
  ): IRelatedPlace | undefined {
    const field = model.fields.get(key);
    if (field === undefined) return undefined;
    if (field.kind === 'object') return this.of(field.type, reading);
    return field.type === 'Json' ? IN_JSON : this.of(name, 'value');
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
