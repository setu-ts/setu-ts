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

/** The fields of each model that a relation refers to. */
type ReferredFields = ReadonlyMap<string, ReadonlySet<string>>;

/** The fields read so far, per configuration of a client: its transactions share it. */
const REFERRED = new WeakMap<object, ReferredFields>();

/**
 * The fields of `model` that a relation of any model refers to.
 *
 * @param client - The root, transaction or extended client
 * @param model - The name of the model in the schema
 * @returns The names of the fields, or `undefined` when the schema does not tell
 * @internal
 */
export function referredFieldsOf(client: unknown, model: string): ReadonlySet<string> | undefined {
  const config = (client as { _engineConfig?: unknown } | null | undefined)?._engineConfig;
  if (typeof config !== 'object' || config === null) return undefined;
  let referred = REFERRED.get(config);
  if (referred === undefined) {
    REFERRED.set(config, (referred = readReferred(plainSchemaOf(client) ?? '') ?? new Map()));
  }
  return referred.get(model);
}

/** Reads the fields relations refer to, or `undefined` when a part of the schema cannot be placed. */
function readReferred(schema: string): ReferredFields | undefined {
  const bodies = new Map<string, readonly string[]>();
  for (const [, name = '', body = ''] of schema.matchAll(
    /^[ \t]*(?:model|view)\s+(\w+)\s*\{([\s\S]*?)^[ \t]*\}/gm,
  )) {
    // The arguments of an attribute may stand on several lines.
    const lines = body.replace(/\([^()]*(?:\([^()]*\)[^()]*)*\)/g, (part) =>
      part.replace(/\s+/g, ' '),
    );
    bodies.set(name, lines.split('\n'));
  }
  if (bodies.size !== count(schema, /^[ \t]*(?:model|view)\s+\w+\s*\{/gm)) return undefined;

  const referred = new Map<string, Set<string>>();
  for (const name of bodies.keys()) referred.set(name, new Set());
  let read = 0;
  for (const line of [...bodies.values()].flat()) {
    const [, to = ''] = /^\s*\w+\s+(\w+)/.exec(line) ?? [];
    const fields = referred.get(to);
    const names = /@relation\s*\(.*\breferences\s*:\s*\[([\w\s,]*)\]/.exec(line)?.[1];
    if (fields === undefined || names === undefined) continue;
    read += 1;
    for (const name of names.split(',')) fields.add(name.trim());
  }
  // A reference that was not read could be to any field.
  return read === count(schema, /\breferences\s*:/g) ? referred : undefined;
}

/** How often `pattern` occurs in `text`. */
function count(text: string, pattern: RegExp): number {
  return text.match(pattern)?.length ?? 0;
}
