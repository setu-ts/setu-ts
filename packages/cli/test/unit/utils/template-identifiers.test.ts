import { describe, expect, it } from 'vitest';
import {
  assertDistinctIdentifiers,
  duplicateIdentifier,
  templateIdentifiers,
} from '../../../src/utils/template-identifiers.ts';

const ts = (contents: string, path = 'src/a.ts'): { path: string; contents: string } => ({
  path,
  contents,
});

describe('templateIdentifiers', () => {
  it('gives way only for a name the argument already gives', () => {
    const own = templateIdentifiers(['Form', 'Promise']);
    expect(own.local('Form', 'RouterForm')).toBe('RouterForm');
    expect(own.specifier('Form', 'RouterForm')).toBe('Form as RouterForm');
    expect(own.global('Promise')).toBe('globalThis.Promise');
    expect(own.local('Card', 'UiCard')).toBe('Card');
    expect(own.specifier('Card', 'UiCard')).toBe('Card');
    expect(own.global('Partial')).toBe('Partial');
  });
});

describe('duplicateIdentifier', () => {
  it.each([
    ['two imports', "import { Form } from 'a';\nimport type { Form } from 'b';", 'Form'],
    ['an import and a constant', "import { a } from 'a';\nconst a = 1;", 'a'],
    ['an import and an exported function', "import { a } from 'a';\nexport function a() {}", 'a'],
    ['an import and an interface', "import { A } from 'a';\nexport interface A {}", 'A'],
    ['an import and a class', "import { A } from 'a';\nexport class A {}", 'A'],
    ['a function and a constant', 'function a() {}\nexport const a = 1;', 'a'],
    ['two types', 'type A = 1;\nexport interface A {}', 'A'],
  ])('finds %s', (_label, source, name) => {
    expect(duplicateIdentifier(ts(source))).toBe(name);
  });

  it.each([
    ['a type beside its value', 'export const A = 1;\nexport type A = typeof A;'],
    ['an aliased import', "import { Form as RouterForm } from 'a';\nimport { Form } from 'b';"],
    ['a name reused in another scope', "import { a } from 'a';\nexport function b(a: number) {}"],
    ['an unnamed default export', 'export default function () {}\nexport default 1;'],
    ['a re-export', "import { a } from 'a';\nexport { a };\nexport { b } from 'b';"],
    ['a destructured constant', "const { a } = b;\nimport { b } from 'b';"],
    ['a statement', "import { a } from 'a';\na();"],
  ])('accepts %s', (_label, source) => {
    expect(duplicateIdentifier(ts(source))).toBeUndefined();
  });

  it('reads JSX in a page', () => {
    const page = "import { A } from 'a';\nexport default function A() { return <p />; }";
    expect(duplicateIdentifier(ts(page, 'app/a.tsx'))).toBe('A');
  });
});

describe('assertDistinctIdentifiers', () => {
  it('returns the files it was given, leaving other kinds unread', () => {
    const files = [ts('const a = 1;'), ts('not { source', 'README.md')];
    expect(assertDistinctIdentifiers(files)).toBe(files);
  });

  it('refuses a duplicate, naming the file and the name', () => {
    const planted = ts("import { Form } from 'a';\nconst Form = 1;", 'app/routes/form.tsx');
    expect(() => assertDistinctIdentifiers([planted])).toThrow(
      'Cannot generate app/routes/form.tsx: the name "Form" would be declared twice there.',
    );
  });
});
