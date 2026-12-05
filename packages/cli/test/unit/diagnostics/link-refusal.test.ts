import * as nodeFs from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createNodeRuntimeServices } from '@setu-ts/runtime';
import { runCli } from '../../../src/cli.ts';
import { tempDir } from '../../../../../test/node-helpers.ts';

const CANARY = 'canary_secret_7f3a';
const OUTSIDE = `export const API_TOKEN = '${CANARY}';\nexport function registerLeakRoutes(): void {}\n// ${CANARY}\n`;

/** Runs the CLI on the real filesystem and returns everything it printed. */
async function cli(argv: readonly string[], cwd: string): Promise<{ code: number; text: string }> {
  const lines: string[] = [];
  const code = await runCli(argv, {
    fs: createNodeRuntimeServices().fs!,
    cwd,
    now: () => 0,
    log: (line) => lines.push(line),
    error: (line) => lines.push(line),
  });
  return { code, text: lines.join('\n') };
}

/** A project with one functional module, and a secret file beside it. */
async function project(): Promise<{ root: string; app: string; secret: string }> {
  const root = await tempDir({ prefix: 'setu-link-refusal-' });
  const app = join(root, 'app');
  const secret = join(root, 'secret.ts');
  await nodeFs.mkdir(app);
  await nodeFs.writeFile(join(app, 'package.json'), '{}');
  await nodeFs.writeFile(
    join(app, 'setu.config.ts'),
    "import { registerModules } from './src/modules/index.ts';\nregisterModules(app.router, app.services);\n",
  );
  await nodeFs.writeFile(secret, OUTSIDE);
  expect((await cli(['generate', 'module', 'orders'], app)).code).toBe(0);
  return { root, app, secret };
}

/** The CLI-owned and scanned files a pull request could turn into a link. */
const LINKED = [
  'src/modules/orders/index.ts',
  'src/modules/index.ts',
  'setu.config.ts',
  'src/modules/orders/legacy.ts',
] as const;

describe('setu check and setu sync never read through a link', () => {
  for (const file of LINKED)
    for (const form of ['relative', 'absolute'] as const)
      it(`refuses ${file} as a ${form} link to a file outside the project`, async () => {
        const { root, app, secret } = await project();
        try {
          const path = join(app, file);
          await nodeFs.rm(path, { force: true });
          await nodeFs.symlink(
            form === 'absolute' ? secret : relative(dirname(path), secret),
            path,
          );
          for (const argv of [['check'], ['sync', '--dry-run'], ['sync']]) {
            const { text } = await cli(argv, app);
            expect(text, `${argv.join(' ')} through ${file}`).not.toContain(CANARY);
            expect(text).not.toContain('registerLeakRoutes');
          }
          expect(await nodeFs.readFile(secret, 'utf8')).toBe(OUTSIDE);
        } finally {
          await nodeFs.rm(root, { recursive: true, force: true });
        }
      });

  it('still quotes a hand edit to an in-project managed file (positive control)', async () => {
    const { root, app } = await project();
    try {
      const index = join(app, 'src/modules/orders/index.ts');
      const source = await nodeFs.readFile(index, 'utf8');
      await nodeFs.writeFile(index, `${source}export const visible = 'in-project edit';\n`);
      const { code, text } = await cli(['check'], app);
      expect(code).toBe(1);
      expect(text).toContain("+ export const visible = 'in-project edit';");
    } finally {
      await nodeFs.rm(root, { recursive: true, force: true });
    }
  });
});
