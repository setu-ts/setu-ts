import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { expect, it } from 'vitest';

it('passes the full runtime timing into each package health probe', () => {
  const root = fileURLToPath(new URL('../../../../../', import.meta.url));
  let found = 0;
  for (const file of globSync('packages/*/src/**/*.ts', { cwd: root })) {
    const source = readFileSync(join(root, file), 'utf8');
    if (!source.includes('createCachedProbe')) continue;
    const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && node.expression.getText(tree) === 'createCachedProbe') {
        found++;
        const [options] = node.arguments;
        expect(
          options !== undefined &&
            ts.isObjectLiteralExpression(options) &&
            options.properties.some(
              (property) =>
                ts.isSpreadAssignment(property) &&
                /^(resolveProbeTiming\(|timing$|this\.#timing$)/.test(
                  property.expression.getText(tree),
                ),
            ),
          file,
        ).toBe(true);
      }
      ts.forEachChild(node, visit);
    };
    visit(tree);
  }
  expect(found).toBeGreaterThan(0);
});
