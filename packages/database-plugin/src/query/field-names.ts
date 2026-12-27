/**
 * The names a write may use for the fields of an entity. Internal: not exported
 * from the package barrel.
 *
 * @module
 */

import { UnknownPayloadFieldError } from '@setu-ts/common';

/** An adapter's `fieldKey`, or `undefined` when a name reaches a column by its exact spelling. */
export type FieldKey = ((field: string) => string) | undefined;

/**
 * A data source's member that refuses write data naming anything but the
 * entity's own columns. A source without it has no other names to offer.
 * @internal
 */
export const OWN_COLUMNS_ONLY: unique symbol = Symbol('setu.database.own-columns-only');

/**
 * The database service's member that builds the check a tenant store runs on
 * the data of every write to an entity.
 * @internal
 */
export const TENANT_WRITE_CHECK: unique symbol = Symbol('setu.database.tenant-write-check');

/** Refuses the data of a write by throwing. */
export type WriteDataCheck = (data: Readonly<Record<string, unknown>>) => void;

/**
 * Builds a check that refuses a name which reaches one of the `known` columns
 * under another spelling.
 *
 * @param entity - The entity, for the refusal
 * @param fieldKey - The adapter's `fieldKey`
 * @param known - The column names in the spelling that is accepted
 * @returns The check; it throws `UnknownPayloadFieldError` (400)
 * @internal
 */
export function spellingCheck(
  entity: string,
  fieldKey: FieldKey,
  known: Iterable<string>,
): (names: Iterable<string>) => void {
  if (fieldKey === undefined) return () => {};
  const accepted = new Set(known);
  const keys = new Set([...accepted].map((name) => fieldKey(name)));
  return (names) => {
    for (const name of names) {
      if (!accepted.has(name) && keys.has(fieldKey(name))) {
        throw new UnknownPayloadFieldError(entity, name);
      }
    }
  };
}
