/**
 * The `--fields` grammar: accepted lists, every refusal, and the escaped echo.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import {
  clearedFieldExample,
  fieldInterfaceMembers,
  parseFields,
  recordInterfaceMembers,
  RESERVED_FIELD_NAMES,
  type Field,
} from '../../src/utils/fields.ts';

/** The field list a parse must return, or the test fails on the refusal. */
function fieldsOf(value: string): readonly Field[] {
  const parsed = parseFields(value);
  if ('message' in parsed) throw new Error(`unexpected refusal: ${parsed.message}`);
  return parsed.fields;
}

function refusalOf(value: string): string {
  const parsed = parseFields(value);
  if ('fields' in parsed) throw new Error(`expected a refusal for ${value}`);
  return parsed.message;
}

describe('accepted --fields grammar', () => {
  it('parses name:type entries with the three types', () => {
    expect(fieldsOf('title:string,price:number,active:boolean')).toEqual([
      { name: 'title', type: 'string', optional: false },
      { name: 'price', type: 'number', optional: false },
      { name: 'active', type: 'boolean', optional: false },
    ]);
  });

  it('marks a trailing ? on the type optional', () => {
    expect(fieldsOf('title:string,note:string?,count:number?,flag:boolean?')).toEqual([
      { name: 'title', type: 'string', optional: false },
      { name: 'note', type: 'string', optional: true },
      { name: 'count', type: 'number', optional: true },
      { name: 'flag', type: 'boolean', optional: true },
    ]);
  });

  it('accepts a single field and lowerCamelCase names with digits', () => {
    expect(fieldsOf('name:string')).toEqual([{ name: 'name', type: 'string', optional: false }]);
    expect(fieldsOf('addressLine2:string')).toEqual([
      { name: 'addressLine2', type: 'string', optional: false },
    ]);
  });
});

describe('refused --fields grammar', () => {
  it.each([
    ['empty list', ''],
    ['empty entry (trailing comma)', 'title:string,'],
    ['empty entry (leading comma)', ',title:string'],
    ['empty entry (double comma)', 'title:string,,price:number'],
    ['missing type', 'title'],
    ['missing type after colon', 'title:'],
    ['only a question mark', 'title:?'],
    ['unknown type', 'title:text'],
    ['unknown type with optional', 'title:text?'],
    ['uppercase start', 'Title:string'],
    ['leading digit', '2title:string'],
    ['leading underscore', '_title:string'],
    ['hyphen in name', 'ti-tle:string'],
    ['space in name', 'ti tle:string'],
    ['duplicate name', 'title:string,title:number'],
    ['id is generated', 'id:string'],
    ['constructor', 'constructor:string'],
    ['prototype', 'prototype:string'],
    ['__proto__', '__proto__:string'],
    ['whitespace after comma', 'title:string, price:number'],
    ['whitespace before comma', 'title:string ,price:number'],
    ['whitespace before colon', 'title :string'],
    ['whitespace after colon', 'title: string'],
    ['leading whitespace', ' title:string'],
    ['trailing whitespace', 'title:string '],
    ['tab separator', 'title:string\tprice:number'],
    ['extra colon', 'title:string:extra'],
  ])('refuses %s', (_label, value) => {
    expect(refusalOf(value)).toContain('--fields');
  });

  it('reports the first bad entry, even when a later one holds whitespace', () => {
    expect(refusalOf('title:text,note: string')).toContain('type "text"');
    expect(refusalOf('title:text,note: string')).not.toContain('whitespace');
    expect(refusalOf('title:string,note: string')).toContain('whitespace');
  });

  it('refuses every reserved word in the exported list', () => {
    expect(RESERVED_FIELD_NAMES.size).toBeGreaterThan(0);
    for (const word of RESERVED_FIELD_NAMES) {
      const parsed = parseFields(`${word}:string`);
      expect('message' in parsed, word).toBe(true);
    }
  });

  it('refuses every inherited Object.prototype member name, with the constructor message', () => {
    // Derived from the runtime itself: a member added to Object.prototype (or
    // one missed in the source list) fails here instead of reaching generated
    // source, where an optional field of that name is read through the
    // prototype when absent, so a lookup sees the inherited function instead.
    for (const name of Object.getOwnPropertyNames(Object.prototype)) {
      const parsed = parseFields(`${name}:string`);
      expect('message' in parsed, name).toBe(true);
      // The dunder members fail the name grammar first; every other inherited
      // name gets the same refusal `constructor` gets.
      if ('message' in parsed && /^[a-z]/.test(name)) {
        expect(parsed.message).toBe(refusalOf('constructor:string').replace('constructor', name));
      }
    }
  });

  it('names a few reserved words explicitly', () => {
    for (const word of [
      'class',
      'new',
      'const',
      'function',
      'let',
      'static',
      'string',
      'number',
      'boolean',
      'await',
      'eval',
    ]) {
      expect(refusalOf(`${word}:string`)).toContain('reserved');
    }
  });

  it('reports only the first bad entry', () => {
    const message = refusalOf('title:string,Bad:number,price:number');
    expect(message).toContain('Bad');
    expect(message).not.toContain('price');
  });
});

describe('refusal messages escape the input', () => {
  it('escapes a control character in the offending entry', () => {
    const message = refusalOf('ti\ttle:string');
    expect(message).toContain('\\u0009');
    expect(message).not.toContain('\t');
  });

  it('escapes a newline so the message stays one line', () => {
    const message = refusalOf('title:string\nprice:number');
    expect(message).toContain('\\u000a');
    expect(message.split('\n')).toHaveLength(1);
  });

  it('escapes a carriage return in a name', () => {
    const message = refusalOf('title\r:string');
    expect(message).toContain('\\u000d');
    expect(message).not.toContain('\r');
  });
});

describe('stored field types', () => {
  const parsed = parseFields('title:string,note:string?,count:number?');
  if ('message' in parsed) throw new Error(parsed.message);

  it('marks an optional field of a record nullable, and keeps a payload type as it is', () => {
    expect(recordInterfaceMembers(parsed.fields)).toBe(
      '  readonly title: string;\n  readonly note?: string | null;\n  readonly count?: number | null;',
    );
    expect(fieldInterfaceMembers(parsed.fields)).toBe(
      '  readonly title: string;\n  readonly note?: string;\n  readonly count?: number;',
    );
  });

  it('gives a test the first optional field to clear, set beside every required one', () => {
    expect(clearedFieldExample(parsed.fields)).toEqual({
      name: 'note',
      value: "'Example'",
      payload: "{ title: 'Example', note: 'Example' }",
    });
    expect(clearedFieldExample(parsed.fields.slice(0, 1))).toBeUndefined();
  });
});
