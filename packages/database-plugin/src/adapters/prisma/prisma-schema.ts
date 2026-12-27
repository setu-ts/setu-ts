/**
 * Reads the schema text a generated Prisma client carries.
 *
 * @module
 */

/**
 * The schema text a generated client carries, or `undefined` when it shows none.
 * Its lines end with `\n`: Prisma ends a line at a single `\r` too.
 */
export function inlineSchemaOf(client: unknown): string | undefined {
  const config = (client as { _engineConfig?: unknown } | null | undefined)?._engineConfig;
  const schema = (config as { inlineSchema?: unknown } | null | undefined)?.inlineSchema;
  return typeof schema === 'string' ? schema.replace(/\r\n?/g, '\n') : undefined;
}

/** The same without comments and the text in quotes. */
export function plainSchemaOf(client: unknown): string | undefined {
  return inlineSchemaOf(client)?.replace(
    /"(?:[^"\\\n]|\\.)*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
    (part) => (part.startsWith('"') ? '""' : ''),
  );
}
