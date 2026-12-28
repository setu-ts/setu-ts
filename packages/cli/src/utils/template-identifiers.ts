/**
 * Keeps a template's own identifiers apart from the names derived from the
 * argument.
 *
 * `setu g module form` declares a `Form` type in a page that also imports React
 * Router's `Form`. The derived names are the module's exports, which other files
 * import, so they never change: the template's side takes another local name.
 *
 * @module
 */
import { parse } from '@babel/parser';
import { wrapConfigParser } from '../diagnostics/config-ast.ts';
import type { GeneratedFile } from './file-writer.ts';

const parser = wrapConfigParser({ parse });

/** Renders a template's own identifiers around the names a file derives from its argument. */
export interface TemplateIdentifiers {
  /**
   * The name the file uses for a template identifier.
   *
   * @param name - The identifier the template normally uses
   * @param alternative - What it uses when the argument already gives that name
   */
  local(name: string, alternative: string): string;
  /** The import specifier that binds {@linkcode local}: `Form`, or `Form as RouterForm`. */
  specifier(name: string, alternative: string): string;
  /** A global the file reads: `Request`, or `globalThis.Request` when the module declares that name. */
  global(name: string): string;
}

/**
 * Builds the renderer for one file.
 *
 * @param derived - Every name the file takes from the argument
 * @returns The renderer
 */
export function templateIdentifiers(derived: Iterable<string>): TemplateIdentifiers {
  const taken = new Set(derived);
  const local = (name: string, alternative: string): string =>
    taken.has(name) ? alternative : name;
  return {
    local,
    specifier: (name, alternative) =>
      local(name, alternative) === name ? name : `${name} as ${alternative}`,
    global: (name) => local(name, `globalThis.${name}`),
  };
}

/** The statement a top-level `export` wraps, or the statement itself. */
function declarationOf(
  statement: ReturnType<typeof parse>['program']['body'][number],
): ReturnType<typeof parse>['program']['body'][number] {
  return (statement.type === 'ExportNamedDeclaration' ||
    statement.type === 'ExportDefaultDeclaration') &&
    statement.declaration !== null &&
    statement.declaration !== undefined
    ? (statement.declaration as ReturnType<typeof parse>['program']['body'][number])
    : statement;
}

/**
 * The first name a file declares twice at its top level, imports included.
 *
 * A type and a value of one name are one declaration pair, as
 * the generated schemas write them, unless one of the two is imported.
 *
 * @param file - The generated file
 * @returns The duplicated name, or undefined when every name is declared once
 */
export function duplicateIdentifier(file: GeneratedFile): string | undefined {
  const program = parser.parse(file.contents, {
    sourceType: 'module',
    // Babel throws on some duplicates and accepts others; this walk reports them all.
    errorRecovery: true,
    plugins: [
      'typescript',
      'decorators',
      ...(file.path.endsWith('.tsx') ? (['jsx'] as const) : []),
    ],
  }).program;
  const imported = new Set<string>();
  const values = new Set<string>();
  const types = new Set<string>();
  for (const statement of program.body) {
    if (statement.type === 'ImportDeclaration') {
      for (const { local } of statement.specifiers) {
        if (imported.has(local.name)) return local.name;
        imported.add(local.name);
      }
      continue;
    }
    const declaration = declarationOf(statement);
    let names: readonly string[] = [];
    let space = values;
    if (declaration.type === 'VariableDeclaration') {
      names = declaration.declarations.flatMap(({ id }) =>
        id.type === 'Identifier' ? [id.name] : [],
      );
    } else if (
      declaration.type === 'FunctionDeclaration' ||
      declaration.type === 'ClassDeclaration'
    ) {
      names = declaration.id === null || declaration.id === undefined ? [] : [declaration.id.name];
    } else if (
      declaration.type === 'TSInterfaceDeclaration' ||
      declaration.type === 'TSTypeAliasDeclaration'
    ) {
      names = [declaration.id.name];
      space = types;
    }
    for (const name of names) {
      if (space.has(name)) return name;
      space.add(name);
    }
  }
  return [...values, ...types].find((name) => imported.has(name));
}

/**
 * Refuses generated TypeScript that declares one name twice, before anything
 * is written: such a file fails the project's next type-check.
 *
 * @param files - The files a schematic rendered
 * @returns The same files
 * @throws {Error} When a file declares a name twice, naming both
 */
export function assertDistinctIdentifiers(
  files: readonly GeneratedFile[],
): readonly GeneratedFile[] {
  for (const file of files) {
    if (!/\.tsx?$/.test(file.path)) continue;
    const name = duplicateIdentifier(file);
    if (name !== undefined) {
      throw new Error(
        `Cannot generate ${file.path}: the name "${name}" would be declared twice there. ` +
          'Choose another name, and please report this as a Setu-TS bug.',
      );
    }
  }
  return files;
}
