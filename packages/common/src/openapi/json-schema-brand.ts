/**
 * Brand for a plain JSON Schema object that `@setu-ts/openapi-plugin`'s
 * `ZodToOpenApi.transform` passes through verbatim (a deep-frozen copy).
 * The brand carries no code — its value IS the schema object.
 * @since 0.14.0
 */
export const JSON_SCHEMA_BRAND: unique symbol = Symbol.for('setu.json-schema');

/**
 * Brands a plain JSON Schema object in place without changing its identity
 * or enumerable keys. The brand's value is the schema object itself, so a
 * reader can hand it back verbatim.
 * @param schema - The plain JSON Schema object to brand
 * @returns The same schema reference
 * @example withJsonSchema({ type: 'object', properties: { id: { type: 'string' } } });
 * @since 0.14.0
 */
export function withJsonSchema<T extends object>(schema: T): T {
  Object.defineProperty(schema, JSON_SCHEMA_BRAND, {
    value: schema,
    enumerable: false,
    configurable: true,
    writable: false,
  });
  return schema;
}

/**
 * Reads a conforming JSON Schema brand, treating foreign values as absent.
 * @param value - Schema or foreign value to inspect
 * @returns The branded schema itself, or undefined
 * @since 0.14.0
 */
export function jsonSchemaOf(value: unknown): object | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const brand: unknown = (value as { readonly [JSON_SCHEMA_BRAND]?: unknown })[JSON_SCHEMA_BRAND];
  if (typeof brand !== 'object' || brand === null) return undefined;
  if (brand !== value) return undefined;
  return brand;
}
