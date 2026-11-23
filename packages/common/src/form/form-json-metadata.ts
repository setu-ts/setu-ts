/** Global schema brand shared across copies of common. @since 0.14.0 */
export const FORM_JSON_METADATA: unique symbol = Symbol.for('setu.form-json.metadata');

/** JSON-part constraints recorded by a form-json schema. @since 0.14.0 */
export interface FormJsonMetadata {
  /** The inner schema the part is validated with. */
  readonly schema?: unknown;
}

/**
 * Brands a schema in place without changing its identity or enumerable keys.
 * @param schema - Schema to brand
 * @param metadata - The inner schema the part is validated with
 * @returns The same schema reference
 * @example withFormJsonMetadata(schema, { schema: innerSchema });
 * @since 0.14.0
 */
export function withFormJsonMetadata<T extends object>(schema: T, metadata: FormJsonMetadata): T {
  Object.defineProperty(schema, FORM_JSON_METADATA, {
    value: metadata,
    enumerable: false,
    configurable: true,
    writable: false,
  });
  return schema;
}

/**
 * Reads a conforming json-schema brand, treating foreign values as absent.
 * @param value - Schema or foreign value to inspect
 * @returns The json constraints, or undefined
 * @since 0.14.0
 */
export function formJsonMetadataOf(value: unknown): FormJsonMetadata | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const metadata: unknown = (value as { readonly [FORM_JSON_METADATA]?: unknown })[
    FORM_JSON_METADATA
  ];
  if (typeof metadata !== 'object' || metadata === null) return undefined;
  if ('schema' in metadata && typeof metadata.schema !== 'object') return undefined;
  return metadata;
}
