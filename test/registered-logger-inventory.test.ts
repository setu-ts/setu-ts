import { existsSync, readdirSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

interface Read {
  readonly file: string;
  readonly line: number;
  readonly guarded: boolean;
}

const EXCEPTIONS = [
  {
    file: 'packages/audit-plugin/src/plugin/audit-plugin.ts',
    count: 1,
    reason: 'A log-backed audit record must propagate a failed write.',
  },
  {
    file: 'packages/messaging-plugin/src/plugin/messaging-plugin.ts',
    count: 2,
    reason: 'Broker logging contains failures through its existing writeLogLine helper.',
  },
  {
    file: 'packages/messaging-plugin/src/bridge/events-messaging-bridge.ts',
    count: 1,
    reason: 'The bridge uses the broker logging helper.',
  },
] as const;

function filesIn(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = `${directory}/${entry.name}`;
    return entry.isDirectory() ? filesIn(path) : path.endsWith('.ts') ? [path] : [];
  });
}

function options(): ts.CompilerOptions {
  return ts.getParsedCommandLineOfConfigFile(
    'tsconfig.check.json',
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic(diagnostic): never {
        throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
      },
    },
  )!.options;
}

/** Reads a symbol's import rather than giving a shadowing name the module's meaning. */
function importedFrom(
  checker: ts.TypeChecker,
  node: ts.Expression,
  exported: string,
): string | undefined {
  const declarations = checker.getSymbolAtLocation(node)?.declarations;
  for (const declaration of declarations ?? []) {
    if (
      !ts.isImportSpecifier(declaration) ||
      (declaration.propertyName ?? declaration.name).text !== exported
    )
      continue;
    const source = declaration.parent.parent.parent;
    if (ts.isImportDeclaration(source) && ts.isStringLiteral(source.moduleSpecifier))
      return source.moduleSpecifier.text;
  }
  return undefined;
}

/** Lists registry reads in one syntax walk, with token aliases resolved by the compiler. */
function readsIn(program: ts.Program, file: ts.SourceFile): { reads: Read[]; visits: number } {
  const checker = program.getTypeChecker();
  const reads: Read[] = [];
  const tokens = new Map<ts.Symbol, boolean>();
  let visits = 0;
  function isLoggerType(type: ts.Type): boolean {
    if (type.isStringLiteral()) return type.value === 'logger';
    return type.isIntersection() && type.types.some(isLoggerType);
  }
  function isLoggerToken(expression: ts.Expression): boolean {
    if (isLoggerType(checker.getTypeAtLocation(expression))) return true;
    if (ts.isAsExpression(expression) || ts.isParenthesizedExpression(expression))
      return isLoggerToken(expression.expression);
    if (!ts.isIdentifier(expression)) return false;
    const symbol = checker.getSymbolAtLocation(expression);
    if (symbol === undefined) return false;
    const cached = tokens.get(symbol);
    if (cached !== undefined) return cached;
    tokens.set(symbol, false);
    const declaration = symbol.valueDeclaration;
    const logger =
      declaration !== undefined &&
      ts.isVariableDeclaration(declaration) &&
      ts.isVariableDeclarationList(declaration.parent) &&
      (declaration.parent.flags & ts.NodeFlags.Const) !== 0 &&
      declaration.initializer !== undefined &&
      isLoggerToken(declaration.initializer);
    tokens.set(symbol, logger);
    return logger;
  }
  function returnsLogger(type: ts.Type): boolean {
    return type.isUnion() ? type.types.some(returnsLogger) : type.symbol?.name === 'ILogger';
  }
  function visit(node: ts.Node): void {
    visits++;
    if (ts.isCallExpression(node) && node.arguments[0] !== undefined) {
      const callee = node.expression;
      const method = ts.isPropertyAccessExpression(callee)
        ? callee.name.text
        : ts.isElementAccessExpression(callee) && ts.isStringLiteral(callee.argumentExpression)
          ? callee.argumentExpression.text
          : undefined;
      if (
        isLoggerToken(node.arguments[0]) &&
        (method === 'get' ||
          method === 'getAll' ||
          (ts.isIdentifier(callee) && returnsLogger(checker.getTypeAtLocation(node))))
      ) {
        let parent = node.parent;
        while (
          ts.isParenthesizedExpression(parent) ||
          ts.isAsExpression(parent) ||
          ts.isNonNullExpression(parent)
        )
          parent = parent.parent;
        const source =
          ts.isCallExpression(parent) && parent.arguments[0] === node
            ? importedFrom(checker, parent.expression, 'guardLogger')
            : undefined;
        reads.push({
          file: relative(resolve('.'), resolve(file.fileName)),
          line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1,
          guarded:
            source === '@setu-ts/common' ||
            source?.endsWith('/services/guarded-logger.ts') === true,
        });
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return { reads, visits };
}

function fixture(text: string): { reads: Read[]; visits: number } {
  const path = 'test/registered-logger.virtual.ts';
  const config = options();
  const host = ts.createCompilerHost(config);
  const original = host.getSourceFile.bind(host);
  host.getSourceFile = (name, version, ...rest) =>
    name.endsWith('registered-logger.virtual.ts')
      ? ts.createSourceFile(name, text, version, true)
      : original(name, version, ...rest);
  const program = ts.createProgram([path], config, host);
  return readsIn(program, program.getSourceFile(path)!);
}

describe('registered logger reads', () => {
  // It resolves types across every package's source, which took more than 60 s in CI.
  it('guards every executable registry read except the declared exceptions', () => {
    const files = readdirSync('packages', { withFileTypes: true })
      .filter((entry) => entry.name !== 'starters' && existsSync(`packages/${entry.name}/src`))
      .flatMap((entry) => filesIn(`packages/${entry.name}/src`));
    files.push(...filesIn('packages/starters').filter((path) => path.includes('/src/')));
    const program = ts.createProgram(files, options());
    const reads = files.flatMap((path) => readsIn(program, program.getSourceFile(path)!).reads);
    expect(reads.length).toBeGreaterThan(30);
    const exceptions = new Map<string, (typeof EXCEPTIONS)[number]>(
      EXCEPTIONS.map((row) => [row.file, row]),
    );
    expect(reads.filter((read) => !read.guarded && !exceptions.has(read.file))).toEqual([]);
    for (const row of EXCEPTIONS) {
      expect(row.reason.length).toBeGreaterThan(0);
      expect(reads.filter((read) => read.file === row.file && !read.guarded)).toHaveLength(
        row.count,
      );
    }
  }, 180_000);

  it('resolves token and guard aliases, respects shadowing and ignores template contents', () => {
    const found = fixture(`
      import { CAPABILITIES as C, guardLogger as guard } from '@setu-ts/common';
      import type { IServiceRegistry } from '@setu-ts/common';
      declare const services: IServiceRegistry;
      const token = C.LOGGER;
      guard(services.get(token));
      services['get']('logger');
      const widened: string = 'logger';
      services.get(widened);
      declare function optional<T>(token: string): T | undefined;
      optional<import('@setu-ts/common').ILogger>(C.LOGGER);
      function scoped(token: 'cache') { services.get(token); }
      function shadow(guard: (value: unknown) => unknown) { guard(services.get(C.LOGGER)); }
      const example = "services.get('logger')";
    `);
    expect(found.reads.map((read) => read.guarded)).toEqual([true, false, false, false, false]);
  });

  it('visits a large parsed file once regardless of its names or blank lines', () => {
    const declaration = "declare const services: { get(token: 'logger'): unknown };\n";
    const count = 4096;
    const found = fixture(
      declaration + '\n'.repeat(1024 * 1024) + "services.get('logger');\n".repeat(count),
    );
    expect(found.reads).toHaveLength(count);
    expect(found.visits).toBeLessThan(count * 10 + 100);
  });
});
