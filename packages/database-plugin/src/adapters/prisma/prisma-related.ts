/**
 * What an object inside the data of a related record counts as.
 *
 * Prisma compiles a plan for a write and keeps it. An object in related data
 * adds to that plan in proportion to the columns of its model and, where Prisma
 * emulates the relations, to the models that refer to it. So an object counts
 * by its model, and as a fixed number where that cannot be told.
 *
 * @module
 */

/** What an object counts as besides the columns of its model, and each object inside JSON. */
const OBJECT_MEMBERS = 5;

/** The least an object counts as where relations are emulated, or its model or the mode is not known. */
const HEAVY_OBJECT_MEMBERS = 100;

/** What each `deleteMany` counts as where relations are emulated: Prisma deletes what refers to it. */
const EMULATED_DELETE_MEMBERS = 1_000;

/** The names Prisma reads in related data, which a JSON field may share. */
const PRISMA_NAMES: ReadonlySet<string> = new Set([
  'create',
  'createMany',
  'connect',
  'connectOrCreate',
  'update',
  'updateMany',
  'upsert',
  'delete',
  'deleteMany',
  'set',
  'disconnect',
  'data',
  'where',
  'AND',
  'OR',
  'NOT',
  'is',
  'isNot',
  'some',
  'every',
  'none',
]);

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

/** The place of an object of the model `name`. */
function placeIn(client: unknown, name: string | undefined, emulated: boolean): IRelatedPlace {
  const model = name === undefined ? undefined : modelOf(client, name);
  const byColumns = OBJECT_MEMBERS + (model?.columns ?? 0);
  const members =
    emulated || model === undefined ? Math.max(HEAVY_OBJECT_MEMBERS, byColumns) : byColumns;
  const place: IRelatedPlace = {
    members,
    under(key) {
      // What is inside the condition counts as anywhere else.
      if (emulated && key === 'deleteMany') {
        return { members: Math.max(EMULATED_DELETE_MEMBERS, members), under: place.under };
      }
      const field = model?.fields.get(key);
      if (field?.kind === 'object') return placeIn(client, field.type, emulated);
      return field?.type === 'Json' && !PRISMA_NAMES.has(key) ? IN_JSON : place;
    },
  };
  return place;
}

/**
 * The place of the value of `field` in the data of a write.
 *
 * @param client - The root, transaction or extended client
 * @param model - The name of the model that is written, when known
 * @param field - The field of that model
 * @param emulated - Whether Prisma emulates the relations, or may do so
 * @returns The place, from which those of the objects inside follow
 * @internal
 */
export function relatedPlace(
  client: unknown,
  model: string | undefined,
  field: string,
  emulated: boolean,
): IRelatedPlace {
  const known = model === undefined ? undefined : modelOf(client, model)?.fields.get(field);
  if (known !== undefined && known.kind !== 'object') return IN_JSON;
  return placeIn(client, known?.type, emulated);
}
