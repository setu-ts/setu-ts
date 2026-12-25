/**
 * The `--fields name:type[,name:type…]` grammar.
 *
 * A field list becomes generated source — a Zod schema, a TypeScript interface,
 * a parse rule, a form input — so a name is admitted only when it is a safe
 * lowerCamelCase identifier that can stand as a property shorthand binding in
 * that source. Anything else is refused before any file is planned, with the
 * offending entry echoed through {@linkcode escapeName}.
 *
 * @module
 */

import { escapeName } from './names.ts';

/** The three field types `--fields` accepts. */
export type FieldType = 'string' | 'number' | 'boolean';

/** One parsed `--fields` entry. */
export interface Field {
  /** A safe lowerCamelCase identifier, unique in the list, never `id`. */
  readonly name: string;
  readonly type: FieldType;
  /** A trailing `?` on the type marks the field optional. */
  readonly optional: boolean;
}

/** The result of parsing a `--fields` value: the list, or the first refusal. */
export type FieldsParse = { readonly fields: readonly Field[] } | { readonly message: string };

/**
 * Names that cannot stand as a property-shorthand binding in generated source:
 * JavaScript reserved words, strict-mode future reserved words and restricted
 * bindings, and the TypeScript type keywords that would shadow a type in the
 * generated typed code. One list, so the rule is stated once and tested once.
 */
export const RESERVED_FIELD_NAMES: ReadonlySet<string> = new Set([
  // JavaScript reserved words.
  'await',
  'break',
  'case',
  'catch',
  'class',
  'const',
  'continue',
  'debugger',
  'default',
  'delete',
  'do',
  'else',
  'enum',
  'export',
  'extends',
  'false',
  'finally',
  'for',
  'function',
  'if',
  'import',
  'in',
  'instanceof',
  'new',
  'null',
  'return',
  'super',
  'switch',
  'this',
  'throw',
  'true',
  'try',
  'typeof',
  'var',
  'void',
  'while',
  'with',
  'yield',
  // Strict-mode future reserved words.
  'implements',
  'interface',
  'let',
  'package',
  'private',
  'protected',
  'public',
  'static',
  // Strict-mode restricted binding names.
  'arguments',
  'eval',
  // TypeScript type keywords and contextual words that shadow a type or keyword.
  'abstract',
  'accessor',
  'any',
  'as',
  'asserts',
  'async',
  'bigint',
  'boolean',
  'declare',
  'from',
  'get',
  'infer',
  'is',
  'keyof',
  'namespace',
  'never',
  'number',
  'object',
  'of',
  'out',
  'readonly',
  'satisfies',
  'set',
  'string',
  'symbol',
  'type',
  'undefined',
  'unknown',
]);

/** Names refused beyond the reserved words: prototype pollution and the generated id. */
const FORBIDDEN_NAMES: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'id',
  // Inherited Object.prototype members: an optional field with such a name is
  // read through the prototype when absent, so a lookup sees the inherited
  // function instead of an absent field — the Zod schema's `safeParse({})`
  // refuses it, and the generated parse reads a value that was never sent.
  'hasOwnProperty',
  'isPrototypeOf',
  'propertyIsEnumerable',
  'toLocaleString',
  'toString',
  'valueOf',
  '__defineGetter__',
  '__defineSetter__',
  '__lookupGetter__',
  '__lookupSetter__',
]);

/**
 * Parses a `--fields` value into its field list, or the first refusal message.
 *
 * Whitespace in an entry is refused — with the name and type grammars admitting
 * none, that is exactly "no whitespace around commas or colons", as one rule.
 * The first bad entry stops the parse, so a run reports one message: the
 * entries are checked in order, whitespace included.
 *
 * @param value - The raw `--fields` argument
 * @returns The field list, or a single-line refusal naming the offending entry
 */
export function parseFields(value: string): FieldsParse {
  if (value.length === 0) {
    return { message: 'Invalid --fields: the list is empty; use name:type[,name:type…].' };
  }
  const fields: Field[] = [];
  const seen = new Set<string>();
  for (const entry of value.split(',')) {
    if (entry.length === 0) {
      return { message: `Invalid --fields "${escapeName(value)}": an entry is empty.` };
    }
    // Checked per entry, so an earlier entry's error is the one reported.
    if (/\s/.test(entry)) {
      return {
        message: `Invalid --fields "${escapeName(value)}": whitespace is not allowed; use name:type[,name:type…].`,
      };
    }
    const colon = entry.indexOf(':');
    if (colon < 0) {
      return {
        message: `Invalid --fields entry "${escapeName(entry)}": a type is required (name:type).`,
      };
    }
    const name = entry.slice(0, colon);
    const rawType = entry.slice(colon + 1);
    if (rawType.includes(':') || rawType.length === 0) {
      return {
        message: `Invalid --fields entry "${escapeName(entry)}": expected name:type.`,
      };
    }
    if (!/^[a-z][A-Za-z0-9]*$/.test(name)) {
      return {
        message: `Invalid --fields name "${escapeName(name)}": use a lowerCamelCase identifier matching ^[a-z][A-Za-z0-9]*$.`,
      };
    }
    if (RESERVED_FIELD_NAMES.has(name)) {
      return {
        message: `Invalid --fields name "${escapeName(name)}": a reserved word cannot name a field.`,
      };
    }
    if (FORBIDDEN_NAMES.has(name)) {
      return {
        message: `Invalid --fields name "${escapeName(name)}": ${name === 'id' ? 'id is generated; choose another name' : 'that name is not allowed'}.`,
      };
    }
    if (seen.has(name)) {
      return { message: `Invalid --fields name "${escapeName(name)}": duplicated in the list.` };
    }
    const optional = rawType.endsWith('?');
    const type = optional ? rawType.slice(0, -1) : rawType;
    if (type !== 'string' && type !== 'number' && type !== 'boolean') {
      return {
        message: `Invalid --fields type "${escapeName(rawType)}" for "${escapeName(name)}": use string, number or boolean (a trailing ? marks optional).`,
      };
    }
    seen.add(name);
    fields.push({ name, type, optional });
  }
  return { fields };
}

/** The example value a generated test posts for a field, in source form. */
export function fieldExampleValue(field: Field): string {
  return field.type === 'string' ? "'Example'" : field.type === 'number' ? '1' : 'true';
}

/** The `readonly` interface members a payload's field list renders to, one per line. */
export function fieldInterfaceMembers(fields: readonly Field[]): string {
  return fields
    .map((field) => `  readonly ${field.name}${field.optional ? '?' : ''}: ${field.type};`)
    .join('\n');
}

/** The type a stored record holds for a field: `null` is an optional field that is not set. */
export function storedFieldType(field: Field): string {
  return field.optional ? `${field.type} | null` : field.type;
}

/** The `readonly` interface members a stored record's field list renders to, one per line. */
export function recordInterfaceMembers(fields: readonly Field[]): string {
  return fields
    .map(
      (field) => `  readonly ${field.name}${field.optional ? '?' : ''}: ${storedFieldType(field)};`,
    )
    .join('\n');
}

/**
 * What a generated test needs to clear an optional field: the first one, its example value, and a
 * payload that sets it beside every required field. `undefined` when no field is optional.
 */
export function clearedFieldExample(
  fields: readonly Field[],
): { readonly name: string; readonly value: string; readonly payload: string } | undefined {
  const cleared = fields.find((field) => field.optional);
  if (cleared === undefined) return undefined;
  const set = { ...cleared, optional: false };
  return {
    name: cleared.name,
    value: fieldExampleValue(cleared),
    payload: examplePayloadObject(fields.map((field) => (field === cleared ? set : field))),
  };
}

/** An example payload object literal carrying one value per REQUIRED field. */
export function examplePayloadObject(fields: readonly Field[]): string {
  const required = fields.filter((field) => !field.optional);
  return `{ ${required.map((field) => `${field.name}: ${fieldExampleValue(field)}`).join(', ')} }`;
}
