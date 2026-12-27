/**
 * Write stamps: the opt-in `createdAt`/`updatedAt`/`createdBy`/`updatedBy`
 * layer `DatabasePlugin({ stamps })` configures and `wrapDataSource` applies
 * at the point a write reaches `runWrite`.
 *
 * The layer is INTERNAL — not exported from the package barrel. The only
 * public surface the feature adds is the `WriteStampOptions` type
 * (`DatabasePluginOptions.stamps`); everything here is reached through the
 * plugin's construction path, by the plugin instance and by every per-tenant
 * service `databases(tenant)` builds.
 *
 * The rules, in one place:
 *
 * - only entities named in `stamps.entities` are stamped, compared through
 *   the adapter's entity key (`IDatabaseAdapter.entityKey`, the physical
 *   table a name reaches), so every name that reaches a listed entity's
 *   table is stamped; every other write runs exactly as before;
 * - `createdAt` and `updatedAt` are on by default; `createdBy` and
 *   `updatedBy` only when an `actor` is given — enabling a `*By` field
 *   without one is refused at construction, and every member of the option
 *   is validated there ({@linkcode checkWriteStampOptions});
 * - a `create` sets every enabled field, OVERWRITING caller-supplied values,
 *   so a request body passed straight to `create` cannot forge attribution;
 * - an `update`/`updateWhere` sets `updatedAt`/`updatedBy` and removes
 *   caller-supplied creation attribution at the ENABLED fields' configured
 *   names — one stripping rule: a disabled `createdAt`/`createdBy` (or a
 *   `*By` with no `actor`) is not a stamp field, so the application owns
 *   that column and its value passes through on update exactly as on create.
 *   An update never changes when a row was created or by whom it was first
 *   written through a stamped field, and a forged value for one never
 *   reaches storage;
 * - a caller-supplied value for an enabled `*By` field is removed FIRST, so
 *   when `actor()` returns `undefined` the field is left unset rather than
 *   forged;
 * - time is read once per write from the injected wall-clock arm (the
 *   runtime's `now()`, never `Date.now()`) and written in the configured
 *   `value` form; `actor()` is called at most once per write;
 * - the caller's data object is never mutated: the layer stamps a copy.
 *
 * @module
 */
import type { WriteStampOptions } from '../interfaces/index.ts';

/**
 * The form a stamp's timestamp is written in: a `Date` (the default), an
 * ISO-8601 string, or epoch milliseconds. D1's `bind()` takes primitives, so
 * a D1 deployment needs one of the last two (`docs/database-transactions.md`
 * says so).
 *
 * @internal
 * @since 0.14.1
 */
export type WriteStampValueForm = NonNullable<WriteStampOptions['value']>;

/**
 * The `stamps` configuration cannot be honoured: a member is malformed, a
 * `*By` field is enabled without the `actor` function that would supply its
 * value, or two enabled fields map to one column. Refused at `DatabasePlugin`
 * construction — and at a per-tenant build — never at the first write.
 *
 * @internal
 * @since 0.14.1
 */
export class WriteStampConfigError extends Error {
  /** Discriminant for consumers that cannot use `instanceof` across realms. */
  override readonly name = 'WriteStampConfigError';

  /**
   * Creates the error.
   *
   * @param message - The diagnostic, naming the option and the fix, never a value
   */
  constructor(message: string) {
    super(message);
  }
}

/**
 * The compiled stamp layer: the resolved per-field names (or `false` where a
 * field is off), the actor, the value form, the stamp set and the wall-clock
 * arm. Frozen; built once per service by {@linkcode compileWriteStamps}.
 *
 * Internal — not exported from the package barrel.
 *
 * @internal
 * @since 0.14.1
 */
export interface WriteStamps {
  /** The stamped entities' keys, through {@linkcode WriteStamps.entityKey}. */
  readonly entities: ReadonlySet<string>;
  /**
   * The adapter's entity key (`entityKeyFunctionOf(adapter)`): the table a
   * name reaches. A write is stamped when its entity's key is a listed one.
   */
  readonly entityKey: (entity: string) => string;
  /** The creation-timestamp field name, or `false` when disabled. */
  readonly createdAt: string | false;
  /** The update-timestamp field name, or `false` when disabled. */
  readonly updatedAt: string | false;
  /** The creation-actor field name, or `false` (no actor, or disabled). */
  readonly createdBy: string | false;
  /** The update-actor field name, or `false` (no actor, or disabled). */
  readonly updatedBy: string | false;
  /** The application's current-actor function, when one was configured. */
  readonly actor: (() => string | number | undefined) | undefined;
  /** The form a timestamp is written in. */
  readonly value: WriteStampValueForm;
  /**
   * The wall-clock arm — the runtime's `now()`, bound at construction. The
   * ONLY clock the layer reads, once per stamped write that writes a
   * timestamp; never `Date.now()`.
   */
  readonly now: () => number;
}

/**
 * Whether a value is a plain object: an object literal or a null-prototype
 * object. A `Map`, a `Date`, an array or a class instance is not — its own
 * enumerable entries would read as empty or wrong.
 */
function isPlainObject(value: unknown): value is Readonly<Record<string, unknown>> {
  if (typeof value !== 'object' || value === null) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** The four `stamps.fields` members; any other name is refused. */
const STAMP_FIELD_NAMES: ReadonlySet<string> = new Set([
  'createdAt',
  'updatedAt',
  'createdBy',
  'updatedBy',
]);

/**
 * Refuses a `stamps` configuration the plugin cannot honour, naming the bad
 * member: a `stamps` value that is not a plain object, an `entities` that is
 * not an array of non-empty entity names, a
 * `fields` that is not a plain object, a `fields` member other than
 * `createdAt`, `updatedAt`, `createdBy` and `updatedBy` (a typo such as
 * `createAt: false` would otherwise leave `createdAt` stamped over the
 * application's own value), a `fields` entry that is neither `false` nor a
 * non-empty column name, a
 * `value` outside the three forms, an `actor` that is present but not a
 * function, a `*By` field enabled without the `actor` that would supply its
 * value, or two enabled fields mapped to one column. The checks are RUNTIME
 * checks — the declared types cannot express these inputs, and a JavaScript
 * deployment can pass any of them: the review probe `{ entities: 'Post' }`
 * compiled the string to the character set `{'P','o','s','t'}`, left every
 * `Post` write unstamped, and stored the caller's forged `createdAt`.
 * Refused at `DatabasePlugin` construction — and at a per-tenant build —
 * never at the first write.
 *
 * Called at `DatabasePlugin` construction and again by
 * {@linkcode compileWriteStamps}, so a per-tenant `databases(tenant)` result
 * is held to the same rule.
 *
 * @param options - The `stamps` option to check
 * @throws {WriteStampConfigError} When a member is malformed, a `*By` field
 *   is enabled without an actor, or two enabled fields share a column
 * @since 0.14.1
 */
export function checkWriteStampOptions(options: WriteStampOptions): void {
  // Read as untyped input: `stamps: null` from JavaScript is named, not a
  // TypeError from the first property read.
  if (!isPlainObject(options)) {
    throw new WriteStampConfigError(
      'database-plugin: stamps must be an object with an entities array; ' +
        'omit the option to turn write stamps off.',
    );
  }
  const entities = options.entities;
  if (!Array.isArray(entities)) {
    throw new WriteStampConfigError(
      'database-plugin: stamps.entities must be an array of non-empty entity names; ' +
        'pass an array even for one entity.',
    );
  }
  for (let index = 0; index < entities.length; index++) {
    const entry: unknown = entities[index];
    if (typeof entry !== 'string' || entry === '') {
      throw new WriteStampConfigError(
        `database-plugin: stamps.entities[${String(index)}] is not a non-empty entity name; ` +
          'every entry must be the name getRepository receives.',
      );
    }
  }

  const rawFields: unknown = options.fields;
  if (rawFields !== undefined) {
    // Read as untyped input: a JavaScript deployment can pass anything here.
    if (!isPlainObject(rawFields)) {
      throw new WriteStampConfigError(
        'database-plugin: stamps.fields must be an object naming createdAt, updatedAt, ' +
          'createdBy or updatedBy; omit it for the default names.',
      );
    }
    // Every entry must be one of the four members, and `false` (off) or a
    // non-empty column name (on, renamed).
    const entries: readonly (readonly [string, unknown])[] = Object.entries(rawFields);
    for (const [member, configured] of entries) {
      if (!STAMP_FIELD_NAMES.has(member)) {
        throw new WriteStampConfigError(
          `database-plugin: stamps.fields.${member} is not a stamp field; the fields are ` +
            'createdAt, updatedAt, createdBy and updatedBy.',
        );
      }
      if (configured === false) continue;
      if (typeof configured !== 'string' || configured === '') {
        throw new WriteStampConfigError(
          `database-plugin: stamps.fields.${member} must be false or a non-empty column name; ` +
            'a string renames the field, false disables it.',
        );
      }
      // An assignment to `__proto__` replaces the row's prototype instead of
      // adding a column, so the stamp would vanish from the written payload.
      if (configured === '__proto__') {
        throw new WriteStampConfigError(
          `database-plugin: stamps.fields.${member} cannot be "__proto__"; choose another column name.`,
        );
      }
    }
  }

  const fields = options.fields;
  const value = options.value;
  if (value !== undefined && value !== 'date' && value !== 'iso-string' && value !== 'epoch-ms') {
    throw new WriteStampConfigError(
      'database-plugin: stamps.value must be one of "date", "iso-string" or "epoch-ms"; ' +
        'omit it for the default (a Date).',
    );
  }

  const actor = options.actor;
  if (actor !== undefined && typeof actor !== 'function') {
    throw new WriteStampConfigError(
      'database-plugin: stamps.actor must be a function returning the current actor, or be absent.',
    );
  }

  if (actor === undefined) {
    if (fields?.createdBy !== undefined && fields.createdBy !== false) {
      throw new WriteStampConfigError(
        'database-plugin: stamps.fields.createdBy names a field but stamps.actor is not set; ' +
          'set an actor function or disable the field with false.',
      );
    }
    if (fields?.updatedBy !== undefined && fields.updatedBy !== false) {
      throw new WriteStampConfigError(
        'database-plugin: stamps.fields.updatedBy names a field but stamps.actor is not set; ' +
          'set an actor function or disable the field with false.',
      );
    }
  }

  // Two enabled fields on one column would overwrite each other on every
  // stamped write, so the loser's attribution is silently lost. `*By` fields
  // count only with an actor: without one they are disabled (a named one was
  // refused above) and share no column.
  const columns = new Map<string, string>();
  const note = (member: string, column: string | false | undefined, fallback: string): void => {
    if (column === false) return;
    const name = column ?? fallback;
    const previous = columns.get(name);
    if (previous !== undefined) {
      throw new WriteStampConfigError(
        `database-plugin: stamps.fields.${previous} and stamps.fields.${member} both map to the ` +
          `column "${name}"; every enabled stamp field needs its own column.`,
      );
    }
    columns.set(name, member);
  };
  note('createdAt', fields?.createdAt, 'createdAt');
  note('updatedAt', fields?.updatedAt, 'updatedAt');
  if (actor !== undefined) {
    note('createdBy', fields?.createdBy, 'createdBy');
    note('updatedBy', fields?.updatedBy, 'updatedBy');
  }
}

/**
 * Compiles a `stamps` option into the frozen layer a service stamps with, or
 * `undefined` when the option is absent (the default — no write is stamped).
 *
 * Field resolution: `createdAt` and `updatedAt` default to their own names;
 * `createdBy` and `updatedBy` resolve to their default names only when an
 * `actor` is configured, and a named `*By` field without one is refused here
 * (via {@linkcode checkWriteStampOptions}). `false` disables a field; a
 * string renames it.
 *
 * @param options - The `stamps` option, when the connection carries one
 * @param now - The wall-clock arm (the runtime's `now()`), bound per service
 * @param entityKey - The adapter's entity key: several names can reach one
 *   table (Prisma's `'Post'` and `'post'`, a D1 or MongoDB mapped name), and
 *   an exact match would let a write through another name skip its stamps
 * @returns The compiled layer, or `undefined` for an absent option
 * @throws {WriteStampConfigError} When the option is malformed — see
 *   {@linkcode checkWriteStampOptions} for every refused shape
 * @since 0.14.1
 */
export function compileWriteStamps(
  options: WriteStampOptions | undefined,
  now: () => number,
  entityKey: (entity: string) => string,
): WriteStamps | undefined {
  if (options === undefined) return undefined;
  checkWriteStampOptions(options);
  const fields = options.fields;
  const actor = options.actor;
  // A `*By` field is on only with an actor: the actor is the sole source of
  // its value, so without one the field stays off (a named one was refused
  // above).
  const byField = (configured: string | false | undefined, fallback: string): string | false => {
    if (configured === false) return false;
    if (actor === undefined) return false;
    return configured ?? fallback;
  };
  return Object.freeze({
    entities: Object.freeze(new Set(options.entities.map(entityKey))),
    entityKey,
    createdAt: fields?.createdAt === false ? false : (fields?.createdAt ?? 'createdAt'),
    updatedAt: fields?.updatedAt === false ? false : (fields?.updatedAt ?? 'updatedAt'),
    createdBy: byField(fields?.createdBy, 'createdBy'),
    updatedBy: byField(fields?.updatedBy, 'updatedBy'),
    // Always present — `undefined` when no actor was configured (a REQUIRED
    // property holding `undefined`, not an optional one: the layer reads it
    // as `actor?.()` on every `*By` write).
    actor,
    value: options.value ?? 'date',
    now,
  });
}

/**
 * Writes one stamp timestamp in the configured form. Exhaustive over the
 * form union: a new form fails the build here (the declared return type
 * leaves the switch uncovered) before it can ship unwritten.
 *
 * @param form - The configured value form
 * @param ms - The epoch milliseconds the write read from the clock
 * @returns The value to write into the row
 */
function formatStamp(form: WriteStampValueForm, ms: number): Date | string | number {
  switch (form) {
    case 'date':
      return new Date(ms);
    case 'iso-string':
      return new Date(ms).toISOString();
    case 'epoch-ms':
      return ms;
  }
}

/**
 * The stamp fields that are on for `entity`.
 *
 * @param stamps - The compiled layer, or `undefined` when stamping is off
 * @param entity - The entity name the writes target
 * @returns The field names; none when the entity is not stamped
 */
export function stampedNames(stamps: WriteStamps | undefined, entity: string): string[] {
  if (stamps === undefined || !stamps.entities.has(stamps.entityKey(entity))) return [];
  const { createdAt, updatedAt, createdBy, updatedBy } = stamps;
  return [createdAt, updatedAt, createdBy, updatedBy].filter((name) => name !== false);
}

/**
 * Stamps one write's data, or returns it unchanged when the layer is absent
 * or the entity is not in the stamp set — the same object, so an unstamped
 * write pays no copy and reads no clock.
 *
 * A stamped write gets a COPY: the caller's object is never mutated. The
 * clock is read at most once and `actor()` at most once per call, which is
 * once per write — the layer runs exactly where the write reaches `runWrite`,
 * after the watched-entity redirect, so a redirected outer write is stamped
 * once, on its scoped re-entry.
 *
 * @param stamps - The compiled layer, or `undefined` when stamping is off
 * @param entity - The entity name the write targets
 * @param operation - `'create'` stamps creation and update fields; `'update'`
 *   (which `updateWhere` and the versioned path also take) stamps the update
 *   fields and strips creation attribution at the enabled fields' names
 * @param data - The write's payload, as the caller supplied it
 * @returns The data to write: the same object when unstamped, a stamped copy otherwise
 * @since 0.14.1
 */
export function stampWriteData(
  stamps: WriteStamps | undefined,
  entity: string,
  operation: 'create' | 'update',
  data: Partial<Record<string, unknown>>,
): Partial<Record<string, unknown>> {
  if (stamps === undefined || !stamps.entities.has(stamps.entityKey(entity))) return data;
  const stamped: Record<string, unknown> = { ...data };
  const { createdAt, updatedAt, createdBy, updatedBy, actor } = stamps;

  if (operation === 'create') {
    // Every enabled field is set, OVERWRITING the caller's value. The clock
    // is read once for the whole write; both timestamps carry it.
    if (createdAt !== false || updatedAt !== false) {
      const ms = stamps.now();
      if (createdAt !== false) stamped[createdAt] = formatStamp(stamps.value, ms);
      if (updatedAt !== false) stamped[updatedAt] = formatStamp(stamps.value, ms);
    }
    // The actor is read once for the whole write. An undefined answer leaves
    // the field UNSET: a caller-supplied key is removed, never kept.
    if (createdBy !== false || updatedBy !== false) {
      const value = actor?.();
      if (createdBy !== false) {
        if (value === undefined) delete stamped[createdBy];
        else stamped[createdBy] = value;
      }
      if (updatedBy !== false) {
        if (value === undefined) delete stamped[updatedBy];
        else stamped[updatedBy] = value;
      }
    }
    return stamped;
  }

  // Update (and updateWhere, and the versioned path through it): the update
  // fields are stamped, and the creation fields are REMOVED from the payload
  // at their ENABLED names only — one stripping rule: a disabled field (or a
  // `*By` with no `actor`) is not a stamp field, so the application owns its
  // column and the caller's value passes through exactly as on create. What
  // IS stamped is never forged: the stored creation attribution stays as it
  // was, and a forged value for an enabled field never reaches storage.
  if (updatedAt !== false) {
    stamped[updatedAt] = formatStamp(stamps.value, stamps.now());
  }
  if (createdAt !== false) delete stamped[createdAt];
  if (createdBy !== false) delete stamped[createdBy];
  if (updatedBy !== false) {
    // Removed FIRST, then re-set from the actor — so an undefined answer
    // leaves the field unset rather than forged.
    delete stamped[updatedBy];
    const value = actor?.();
    if (value !== undefined) stamped[updatedBy] = value;
  }
  return stamped;
}
