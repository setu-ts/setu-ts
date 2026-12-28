/**
 * The encrypting data source: an `IDataSource` layer that `DatabaseService`
 * puts innermost, around the adapter's own data source, for every entity the
 * `encryption` option names. Everything above it — `BaseRepository`,
 * conditional and versioned writes, tenant repositories, units of work —
 * passes through unchanged.
 *
 * Writes encrypt each named field and fill its blind-index column. Reads
 * decrypt and drop the blind-index columns. An equality on a blind-indexed
 * field becomes an equality on its column; every other query on an encrypted
 * field is refused by name, never matched against ciphertext.
 *
 * @module
 */

import type {
  EntityKey,
  FilterComparison,
  FilterExpression,
  IDataSource,
  IDatabaseAdapter,
  NormalizedQuery,
  PageResult,
  WritePrecondition,
} from '@setu-ts/common';

import { UnsupportedRelationModeError } from '../errors.ts';
import { renderDiagnosticName } from '../errors/diagnostic-name.ts';
import { FIELD_FOR_COLUMN, type FieldForColumn } from '../adapters/drizzle/field-for-column.ts';
import { checkConfiguredColumns } from '../query/configured-columns.ts';
import { unwrapExactText, wrapExactText } from '../tenancy/exact-text.ts';
import type { EncryptedFieldOperation } from './errors.ts';
import {
  EncryptedFieldQueryError,
  FieldDecryptionError,
  FieldEncryptionConfigError,
} from './errors.ts';
import type { EntityEncryptionPlan, FieldCipher } from './field-encryption.ts';
import { type FieldKey, spellingCheck } from '../query/field-names.ts';
import { isWellFormedText } from '../query/query-input.ts';
import { conditionalWritesExclusive, reportedKeyColumns } from './key-columns.ts';

type Row = Record<string, unknown>;

/** The operators a refusal may name; anything else is described, never echoed. */
const KNOWN_OPERATORS: ReadonlySet<string> = new Set([
  'eq',
  'contains',
  'gt',
  'gte',
  'lt',
  'lte',
  'in',
]);

/**
 * Sets an OWN property, so a caller-supplied key such as `__proto__` stays a key
 * the adapter sees, never the record's prototype.
 */
function setOwn(target: Row, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

/**
 * Wraps one entity's data source with field encryption.
 *
 * @param plan - The entity's validated encryption plan
 * @param ds - The adapter's data source
 * @param cipher - The cipher over the configured keyring
 * @param fieldKey - The adapter's `fieldKey`: a name that reaches a column of the
 *   plan under another spelling is refused with `UnknownPayloadFieldError`
 * @param scope - The adapter and entity for column metadata reads, when available
 * @returns The encrypting data source
 * @throws {FieldEncryptionConfigError} When an encrypted field is a key column,
 *   or the data source reports no key columns and the entity declares no `keyFields`
 */
export function encryptingDataSource(
  plan: EntityEncryptionPlan,
  ds: IDataSource,
  cipher: FieldCipher,
  fieldKey?: FieldKey,
  scope?: { readonly adapter: IDatabaseAdapter; readonly entity: string },
): IDataSource {
  const { entity, fields, blindColumns, tenantColumn } = plan;
  const checkSpelling = spellingCheck(entity, fieldKey, [
    ...fields.keys(),
    ...blindColumns.keys(),
    ...(tenantColumn === undefined ? [] : [tenantColumn]),
  ]);

  const keyColumns = reportedKeyColumns(ds) ?? plan.keyFields;
  if (keyColumns === undefined) {
    throw new FieldEncryptionConfigError(
      `encryption.entities.${entity}: this data source does not report its key columns; ` +
        `declare encryption.entities.${entity}.keyFields`,
      entity,
    );
  }
  for (const column of keyColumns) {
    if (fields.has(column) || blindColumns.has(column)) {
      throw new FieldEncryptionConfigError(
        `encryption.entities.${entity}: '${column}' is a key column and cannot be encrypted; ` +
          'a key stored as ciphertext would never match',
        entity,
      );
    }
  }

  const configured = new Map<string, string>();
  if (tenantColumn !== undefined) configured.set(tenantColumn, 'tenantColumn');
  for (const [column, field] of blindColumns) {
    configured.set(column, `fields[${renderDiagnosticName(field)}].blindIndex.column`);
  }
  const unresolved = (column: string, actual: string | undefined): FieldEncryptionConfigError =>
    new FieldEncryptionConfigError(
      `encryption.entities.${entity}.${configured.get(column)}: column ${renderDiagnosticName(column)} cannot be resolved.` +
        (actual === undefined ? '' : ` The table uses ${renderDiagnosticName(actual)}.`),
      entity,
    );
  const resolve = (ds as IDataSource & { [FIELD_FOR_COLUMN]?: FieldForColumn })[FIELD_FOR_COLUMN];
  if (resolve !== undefined) {
    for (const name of configured.keys()) {
      if (resolve.call(ds, name, { propertyOnly: true }) === undefined) {
        const actual =
          resolve.call(ds, name, { propertyOnly: true, ignoreCase: true }) ??
          resolve.call(ds, name, { ignoreCase: true });
        throw unresolved(name, actual === name ? undefined : actual);
      }
    }
  }
  const names = [...configured.keys()];
  const checkColumns = (): Promise<void> | undefined =>
    checkConfiguredColumns(scope?.adapter, scope?.entity ?? entity, names, unresolved);

  const refuse = (field: string, operation: EncryptedFieldOperation, reason: string): never => {
    throw new EncryptedFieldQueryError(entity, field, operation, reason);
  };

  const tenantString = (value: unknown, operation: EncryptedFieldOperation): string => {
    if (tenantColumn === undefined) return '';
    if (typeof value === 'number') return String(value);
    // A lone surrogate would encode to U+FFFD and collide with another tenant's binding.
    if (typeof value === 'string' && isWellFormedText(value)) return value;
    if (typeof value === 'string') {
      return refuse(tenantColumn, operation, 'the tenant id is not well-formed Unicode text');
    }
    return refuse(
      tenantColumn,
      operation,
      `the entity is tenant-scoped, and this ${operation} carries no '${tenantColumn}' value`,
    );
  };

  const checkKey = (id: EntityKey): void => {
    if (typeof id !== 'object') return;
    for (const column of Object.keys(id)) {
      headOf(column);
      if (fields.has(column) || blindColumns.has(column)) {
        refuse(column, 'key', 'an EntityKey cannot name an encrypted field');
      }
    }
  };

  // Async so a throwing `normalize` rejects the returned promise rather than
  // throwing out of an `in` list's `map`, where an earlier value's rejection
  // would then be left unhandled and could end the process.
  const blindFor = async (field: string, tenant: string, value: unknown): Promise<unknown> => {
    if (value === null) return null;
    const fieldPlan = fields.get(field)!;
    return await cipher.blindIndex(entity, field, tenant, fieldPlan.normalize(value));
  };

  /** Encrypts the named fields of `data` and fills their blind-index columns. */
  const encryptData = async (data: Partial<Row>, tenant: () => Promise<string>): Promise<Row> => {
    const out: Row = { ...data };
    let resolved: string | undefined;
    for (const [field, value] of Object.entries(data)) {
      if (blindColumns.has(field)) {
        refuse(field, 'write', 'a blind-index column is written from its field, never directly');
      }
      // A dotted key would reach into the stored value: on MongoDB it is a
      // `$set` path that writes plaintext beside (or in place of) ciphertext.
      const { head, nested } = headOf(field);
      if (nested && (fields.has(head) || blindColumns.has(head))) {
        refuse(
          head,
          'write',
          'a path into an encrypted field cannot be written; write the whole field',
        );
      }
      const fieldPlan = fields.get(field);
      if (fieldPlan === undefined || value === undefined) continue;
      if (value === null) {
        setOwn(out, field, null);
        if (fieldPlan.blindColumn !== undefined) setOwn(out, fieldPlan.blindColumn, null);
        continue;
      }
      resolved ??= await tenant();
      setOwn(out, field, await cipher.encrypt(entity, field, resolved, value));
      if (fieldPlan.blindColumn !== undefined) {
        setOwn(out, fieldPlan.blindColumn, await blindFor(field, resolved, value));
      }
    }
    return out;
  };

  const hasEncryptedField = (data: Partial<Row>): boolean =>
    Object.keys(data).some((field) => fields.has(field));

  /** Decrypts one row and drops its blind-index columns. */
  const decryptRow = async (row: Row, drop: readonly string[] = []): Promise<Row> => {
    const out: Row = { ...row };
    const tenant = tenantColumn === undefined ? '' : String(row[tenantColumn] ?? '');
    for (const field of fields.keys()) {
      if (!Object.hasOwn(out, field)) continue;
      try {
        // A stored tenant that is not well-formed text could collide with another tenant's binding.
        if (!isWellFormedText(tenant)) throw new FieldDecryptionError(entity, field, 'malformed');
        setOwn(out, field, await cipher.decrypt(entity, field, tenant, out[field]));
      } catch (error) {
        if (!(error instanceof FieldDecryptionError)) throw error;
        // The cipher never sees the row; say here which one it was.
        const key = keyColumns.filter((column) => Object.hasOwn(row, column));
        throw new FieldDecryptionError(
          entity,
          field,
          error.reason,
          Object.fromEntries(key.map((column) => [column, row[column]])),
        );
      }
    }
    for (const column of blindColumns.keys()) delete out[column];
    for (const column of drop) delete out[column];
    return out;
  };

  /** The tenant a lookup is scoped to: an equality on the tenant column. */
  const tenantOfLookup = (where: Readonly<Row>, filter: FilterExpression | undefined): unknown => {
    if (tenantColumn === undefined) return undefined;
    if (tenantColumn in where) return where[tenantColumn];
    // An equality anywhere in a chain of `and` nodes pins the tenant; one
    // branch of an `or` never does.
    const find = (node: FilterExpression): unknown => {
      if (node.type === 'and') {
        for (const child of node.filters) {
          const found = find(child);
          if (found !== undefined) return found;
        }
        return undefined;
      }
      if (
        node.type === 'comparison' &&
        node.operator === 'eq' &&
        (node.field === tenantColumn ||
          (Array.isArray(node.field) && node.field.length === 1 && node.field[0] === tenantColumn))
      ) {
        return node.value;
      }
      return undefined;
    };
    return filter === undefined ? undefined : find(filter);
  };

  /**
   * Reads the caller's write data once, so what is encrypted and what is
   * written come from the same values even if a property is a getter.
   */
  const snapshot = (data: Partial<Row>): Partial<Row> =>
    Object.fromEntries(Object.entries(data)) as Partial<Row>;

  /** An object key read once, like {@linkcode snapshot}; a scalar key as it is. */
  const snapshotKey = (id: EntityKey): EntityKey =>
    typeof id === 'object' ? (Object.fromEntries(Object.entries(id)) as EntityKey) : id;

  /** Rewrites equality entries on encrypted fields to their blind-index columns. */
  const rewriteEqualities = async (
    where: Readonly<Row>,
    operation: EncryptedFieldOperation,
    tenant: () => string,
  ): Promise<Row> => {
    const out: Row = {};
    for (const [field, value] of Object.entries(where)) {
      if (blindColumns.has(field)) {
        refuse(field, operation, 'query the encrypted field, not its blind-index column');
      }
      // A dotted key reaches into a stored value, which is ciphertext here:
      // it would match nothing, so it is refused like the filter form.
      const { head, nested } = headOf(field);
      if (nested && (fields.has(head) || blindColumns.has(head))) {
        refuse(head, operation, 'a path into an encrypted field cannot be queried');
      }
      const fieldPlan = fields.get(field);
      if (fieldPlan === undefined) {
        setOwn(out, field, value);
        continue;
      }
      if (fieldPlan.blindColumn === undefined) {
        refuse(field, operation, 'an equality on an encrypted field needs a blind index');
      }
      setOwn(out, fieldPlan.blindColumn!, await blindFor(field, tenant(), value));
    }
    return out;
  };

  /** The columns {@linkcode rewriteEqualities} puts these fields' values in. */
  const storedNames = (names: readonly string[]): string[] =>
    names.map((name) => fields.get(name)?.blindColumn ?? name);

  /** The column a name reaches; every name of a write or a query passes here. */
  const headOf = (field: string | readonly string[]): { head: string; nested: boolean } => {
    const path = typeof field === 'string' ? field.split('.') : field;
    checkSpelling(path.slice(0, 1));
    return { head: path[0] ?? '', nested: path.length > 1 };
  };

  const rewriteFilter = async (
    filter: FilterExpression,
    tenant: () => string,
  ): Promise<FilterExpression> => {
    if (filter.type !== 'comparison') {
      return {
        type: filter.type,
        filters: await Promise.all(filter.filters.map((node) => rewriteFilter(node, tenant))),
      };
    }
    const { head, nested } = headOf(filter.field);
    if (blindColumns.has(head)) {
      refuse(head, 'filter', 'query the encrypted field, not its blind-index column');
    }
    const fieldPlan = fields.get(head);
    if (fieldPlan === undefined) return filter;
    if (nested) refuse(head, 'filter', 'a path into an encrypted field cannot be queried');
    if (filter.operator !== 'eq' && filter.operator !== 'in') {
      // Name only a known operator: the value comes from the caller and could carry a newline.
      const operator: string = filter.operator;
      refuse(
        head,
        'filter',
        KNOWN_OPERATORS.has(operator)
          ? `operator '${operator}' cannot be answered over ciphertext`
          : 'an unsupported operator cannot be answered over ciphertext',
      );
    }
    if (fieldPlan.blindColumn === undefined) {
      refuse(head, 'filter', 'an equality on an encrypted field needs a blind index');
    }
    const column = fieldPlan.blindColumn!;
    if (filter.operator === 'eq') {
      const comparison: FilterComparison = {
        type: 'comparison',
        field: column,
        operator: 'eq',
        value: await blindFor(head, tenant(), filter.value),
      };
      return comparison;
    }
    const values = filter.value as readonly unknown[];
    const tenantId = tenant();
    return {
      type: 'comparison',
      field: column,
      operator: 'in',
      value: await Promise.all(values.map((value) => blindFor(head, tenantId, value))),
    };
  };

  const rewriteQuery = async (
    query: NormalizedQuery,
  ): Promise<{ query: NormalizedQuery; drop: readonly string[] }> => {
    for (const field of Object.keys(query.orderBy)) {
      const { head } = headOf(field);
      if (fields.has(head) || blindColumns.has(head)) {
        refuse(head, 'order', 'ciphertext has no order; sort on another field');
      }
    }
    for (const field of query.select) {
      const { head, nested } = headOf(field);
      if (blindColumns.has(head)) refuse(head, 'select', 'blind-index columns are never returned');
      // A path into a stored value reaches ciphertext, never the plaintext field.
      if (nested && fields.has(head)) {
        refuse(head, 'select', 'a path into an encrypted field cannot be selected');
      }
    }
    const lookupTenant = tenantOfLookup(query.where, query.filter);
    const tenant = (): string => tenantString(lookupTenant, 'tenant');
    const where = await rewriteEqualities(query.where, 'where', tenant);
    const filter =
      query.filter === undefined ? undefined : await rewriteFilter(query.filter, tenant);
    // A projection that decrypts needs the row's tenant, and its key to name a
    // row that does not decrypt; fetch them and drop them again.
    const needed = [...(tenantColumn === undefined ? [] : [tenantColumn]), ...keyColumns];
    const drop = query.select.some((field) => fields.has(field))
      ? [...new Set(needed)].filter((column) => !query.select.includes(column))
      : [];
    const select = drop.length > 0 ? [...query.select, ...drop] : query.select;
    const rewritten: NormalizedQuery = {
      ...query,
      where,
      select,
      ...(filter === undefined ? {} : { filter }),
    };
    return { query: rewritten, drop };
  };

  /** The tenant of an existing row, read through the same data source. */
  const tenantOfRow = async (id: EntityKey): Promise<string> => {
    if (tenantColumn === undefined) return '';
    const row = await ds.findById(id);
    return row === null ? '' : tenantString(row[tenantColumn], 'tenant');
  };

  /**
   * Refuses a write that moves an encrypted row to another tenant: its values
   * stay bound to the old tenant, so the row would never decrypt again.
   * Answers the row it read (`null` when absent), or `undefined` when the
   * data names no tenant and nothing was read.
   */
  const assertTenantUnchanged = async (
    id: EntityKey,
    data: Partial<Row>,
  ): Promise<Row | null | undefined> => {
    if (tenantColumn === undefined || data[tenantColumn] === undefined) return undefined;
    const next = tenantString(data[tenantColumn], 'tenant');
    const current = await ds.findById(id);
    if (current !== null && String(current[tenantColumn] ?? '') !== next) {
      refuse(
        tenantColumn,
        'tenant',
        'an encrypted row cannot move to another tenant; delete it and create it again there',
      );
    }
    return current;
  };

  const findPageImpl = ds.findPage?.bind(ds);
  const updateWhereImpl = ds.updateWhere?.bind(ds);
  const exclusiveConditionalWrites = conditionalWritesExclusive(ds);
  const deleteWhereImpl = ds.deleteWhere?.bind(ds);

  return {
    // Own members an adapter adds (its key report, an access-path reporter)
    // pass through; every IDataSource method is overridden below.
    ...ds,
    async findAll(query: NormalizedQuery): Promise<Row[]> {
      const check = checkColumns();
      if (check !== undefined) await check;
      const { query: rewritten, drop } = await rewriteQuery(query);
      const rows = await ds.findAll(rewritten);
      return Promise.all(rows.map((row) => decryptRow(row, drop)));
    },
    async findById(id: EntityKey): Promise<Row | null> {
      const check = checkColumns();
      if (check !== undefined) await check;
      checkKey(id);
      const row = await ds.findById(id);
      return row === null ? null : decryptRow(row);
    },
    async create(input: Partial<Row>): Promise<Row> {
      const data = snapshot(input);
      const check = checkColumns();
      if (check !== undefined) await check;
      const encrypted = await encryptData(data, () =>
        Promise.resolve(
          tenantString(tenantColumn === undefined ? undefined : data[tenantColumn], 'tenant'),
        ),
      );
      return decryptRow(await ds.create(encrypted));
    },
    async update(idInput: EntityKey, input: Partial<Row>): Promise<Row> {
      const id = snapshotKey(idInput);
      const data = snapshot(input);
      const check = checkColumns();
      if (check !== undefined) await check;
      checkKey(id);
      if (
        tenantColumn !== undefined &&
        updateWhereImpl !== undefined &&
        !exclusiveConditionalWrites &&
        (hasEncryptedField(data) || data[tenantColumn] !== undefined)
      ) {
        // Read the row's tenant once and write only while it still holds that
        // tenant: a delete and re-create under another tenant in between would
        // otherwise leave values bound to the wrong tenant, never decryptable.
        const current = await ds.findById(id);
        // Only a string or number tenant can be a precondition; any other
        // stored value takes the plain path, which refuses it where it matters.
        const storedTenant = current === null ? undefined : current[tenantColumn];
        if (typeof storedTenant === 'string' || typeof storedTenant === 'number') {
          const stored = storedTenant;
          const tenant = tenantString(stored, 'tenant');
          if (
            data[tenantColumn] !== undefined &&
            tenantString(data[tenantColumn], 'tenant') !== tenant
          ) {
            refuse(
              tenantColumn,
              'tenant',
              'an encrypted row cannot move to another tenant; delete it and create it again there',
            );
          }
          const encrypted = await encryptData(data, () => Promise.resolve(tenant));
          let row: Row | null;
          try {
            row = await updateWhereImpl(
              id,
              { [tenantColumn]: stored } as WritePrecondition,
              encrypted,
            );
          } catch (error) {
            // An adapter that cannot make this write conditional (Prisma
            // without foreign-key relation mode) gets the plain write instead.
            if (!isConditionalWriteRefusal(error)) throw error;
            return decryptRow(await ds.update(id, encrypted));
          }
          if (row === null) {
            return refuse(
              tenantColumn,
              'tenant',
              'the row changed tenant or was removed while it was updated; read it again and retry',
            );
          }
          return decryptRow(row);
        }
      }
      await assertTenantUnchanged(id, data);
      const encrypted = await encryptData(data, () =>
        tenantColumn !== undefined && data[tenantColumn] !== undefined
          ? Promise.resolve(tenantString(data[tenantColumn], 'tenant'))
          : tenantOfRow(id),
      );
      return decryptRow(await ds.update(id, encrypted));
    },
    async delete(id: EntityKey): Promise<boolean> {
      const check = checkColumns();
      if (check !== undefined) await check;
      checkKey(id);
      return await ds.delete(id);
    },
    async count(where: Row, filter?: FilterExpression): Promise<number> {
      const check = checkColumns();
      if (check !== undefined) await check;
      const lookupTenant = tenantOfLookup(where, filter);
      const tenant = (): string => tenantString(lookupTenant, 'tenant');
      const rewritten = await rewriteEqualities(where, 'where', tenant);
      return filter === undefined
        ? ds.count(rewritten)
        : ds.count(rewritten, await rewriteFilter(filter, tenant));
    },
    ...(findPageImpl === undefined
      ? {}
      : {
          async findPage(query: NormalizedQuery): Promise<PageResult> {
            const check = checkColumns();
            if (check !== undefined) await check;
            const { query: rewritten, drop } = await rewriteQuery(query);
            const page = await findPageImpl(rewritten);
            return {
              rows: await Promise.all(page.rows.map((row) => decryptRow(row, drop))),
              nextCursor: page.nextCursor,
            };
          },
        }),
    ...(updateWhereImpl === undefined
      ? {}
      : {
          async updateWhere(
            idInput: EntityKey,
            whereInput: WritePrecondition,
            input: Partial<Row>,
          ): Promise<Row | null> {
            // Each caller object is read once: a getter cannot show one
            // tenant to the checks and another to the write.
            const id = snapshotKey(idInput);
            const plain = unwrapExactText(snapshot(whereInput));
            const where = plain.where as WritePrecondition;
            const check = checkColumns();
            if (check !== undefined) await check;
            checkKey(id);
            const data = snapshot(input);
            // A condition naming one tenant and data naming another would
            // write values bound to the wrong tenant if the condition matched.
            if (
              tenantColumn !== undefined &&
              where[tenantColumn] !== undefined &&
              data[tenantColumn] !== undefined &&
              tenantString(where[tenantColumn], 'tenant') !==
                tenantString(data[tenantColumn], 'tenant')
            ) {
              refuse(
                tenantColumn,
                'tenant',
                'the condition and the data name different tenants; an encrypted row cannot move to another tenant',
              );
            }
            const checked = await assertTenantUnchanged(id, data);
            let known: unknown = tenantColumn === undefined ? undefined : where[tenantColumn];
            // The tenant the values are bound to, added to the precondition when
            // the caller's `where` does not already pin it: a row re-created
            // under another tenant between the read and the write is then not
            // written, rather than written with values it can never decrypt.
            let pinned: unknown;
            if (
              tenantColumn !== undefined &&
              known === undefined &&
              (data[tenantColumn] !== undefined ||
                hasEncryptedField(where) ||
                hasEncryptedField(data))
            ) {
              // Pin the STORED tenant, read once: the check above may already
              // have read it, and a caller's '5' must still match a stored 5.
              const current = checked === undefined ? await ds.findById(id) : checked;
              if (current === null) return null;
              known = current[tenantColumn];
              if (typeof known === 'string' || typeof known === 'number') pinned = known;
            }
            const tenant = (): Promise<string> => Promise.resolve(tenantString(known, 'tenant'));
            const preconditionTenant = hasEncryptedField(where) ? await tenant() : '';
            const rewritten = (await rewriteEqualities(
              where,
              'precondition',
              () => preconditionTenant,
            )) as WritePrecondition;
            const encrypted = await encryptData(data, tenant);
            // The tenancy column can be another column than the one the values
            // are bound to, so it stays exact when that one is pinned as well.
            const exact = wrapExactText(rewritten, storedNames(plain.exact));
            const condition: WritePrecondition =
              pinned === undefined
                ? exact
                : { ...exact, [tenantColumn!]: pinned as string | number };
            const row = await updateWhereImpl(id, condition, encrypted);
            return row === null ? null : decryptRow(row);
          },
        }),
    ...(deleteWhereImpl === undefined
      ? {}
      : {
          async deleteWhere(idInput: EntityKey, whereInput: WritePrecondition): Promise<boolean> {
            const id = snapshotKey(idInput);
            const plain = unwrapExactText(snapshot(whereInput));
            const where = plain.where as WritePrecondition;
            const check = checkColumns();
            if (check !== undefined) await check;
            checkKey(id);
            const known = tenantColumn === undefined ? undefined : where[tenantColumn];
            const preconditionTenant = hasEncryptedField(where)
              ? known === undefined
                ? await tenantOfRow(id)
                : tenantString(known, 'tenant')
              : '';
            const rewritten = (await rewriteEqualities(
              where,
              'precondition',
              () => preconditionTenant,
            )) as WritePrecondition;
            return deleteWhereImpl(id, wrapExactText(rewritten, storedNames(plain.exact)));
          },
        }),
  };
}

/**
 * Whether an adapter refused a conditional write because it cannot make that
 * write conditional here, rather than because the write itself failed.
 *
 * @param error - What `updateWhere` threw
 * @returns `true` for those refusals
 */
function isConditionalWriteRefusal(error: unknown): boolean {
  return error instanceof UnsupportedRelationModeError;
}
