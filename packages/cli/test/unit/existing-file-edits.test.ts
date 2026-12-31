import { describe, expect, it } from 'vitest';
import { withComposeServices } from '../../src/templates/broker.ts';
import { withFilledSecret } from '../../src/utils/env-planning.ts';
import { classifyFiles, writeFiles } from '../../src/utils/file-writer.ts';
import { createConfigParseBudget } from '../../src/diagnostics/config-ast.ts';
import { compareManagedFiles } from '../../src/diagnostics/managed-files.ts';
import { brokerSpec } from '../../src/workspace/transport.ts';
import { createFakeFs } from '../fixtures/fake-fs.ts';

const SECRET = 'a'.repeat(64);

describe('filling an empty secret', () => {
  it.each([
    ['an empty value', 'JWT_SECRET=\n', `JWT_SECRET=${SECRET}\n`],
    ['empty quotes', 'A=1\nJWT_SECRET=""\n', `A=1\nJWT_SECRET=${SECRET}\n`],
    ['an exported name', "export JWT_SECRET=''\n", `export JWT_SECRET=${SECRET}\n`],
    ['Windows line ends', 'JWT_SECRET=\r\nB=2\r\n', `JWT_SECRET=${SECRET}\r\nB=2\r\n`],
    [
      'a commented copy above',
      '# JWT_SECRET=\nJWT_SECRET=\n',
      `# JWT_SECRET=\nJWT_SECRET=${SECRET}\n`,
    ],
  ])('replaces %s', (_label, before, after) => {
    expect(withFilledSecret(before, 'JWT_SECRET', SECRET)).toBe(after);
  });

  it.each([
    ['a value', 'JWT_SECRET=mine\n'],
    ['a second assignment', 'JWT_SECRET=\nJWT_SECRET=mine\n'],
    ['only a comment', '# JWT_SECRET=\n'],
    ['another name', 'MY_JWT_SECRET=\n'],
    ['an open quote elsewhere', 'JWT_SECRET=\nOTHER="open\n'],
  ])('leaves %s alone', (_label, before) => {
    expect(withFilledSecret(before, 'JWT_SECRET', SECRET)).toBeUndefined();
  });
});

describe('adding a service to a Compose file', () => {
  const redis = brokerSpec('redis');

  it('adds it at the end of the services, before the next section', () => {
    const extended = withComposeServices(
      'services: # local\n  db:\n    image: x\n\n# data\nvolumes:\n  data:\n',
      redis,
    )!;
    expect(extended).toMatch(/^services: # local\n {2}db:\n {4}image: x\n {2}redis:\n/);
    expect(extended.endsWith('\n\n# data\nvolumes:\n  data:\n')).toBe(true);
  });

  it('keeps Windows line ends', () => {
    const extended = withComposeServices('services:\r\n  db:\r\n    image: x\r\n', redis)!;
    expect(extended).toContain('  redis:\r\n');
    expect(extended).not.toMatch(/(?<!\r)\n/);
  });

  it.each([
    ['one line', 'services: {}\n'],
    ['no services', 'volumes:\n  data:\n'],
    ['the service already', 'services:\n  redis:\n    image: mine\n'],
  ])('leaves a file with %s alone', (_label, text) => {
    expect(withComposeServices(text, redis)).toBeUndefined();
  });
});

describe('a file with Windows line ends', () => {
  const path = '/app/src/controllers/index.ts';
  const file = { path, contents: 'export const a = 1;\nexport const b = 2;\n', managed: true };
  const disk = (text: string) => createFakeFs({ [path]: text });

  it('keeps them when it is rewritten, and counts as unchanged when only they differ', async () => {
    const fs = disk('export const a = 1;\r\n');
    await writeFiles(fs, [file], { root: '/app' });
    expect(fs.read(path)).toBe('export const a = 1;\r\nexport const b = 2;\r\n');
    const [outcome] = await classifyFiles(fs, [file]);
    expect(outcome!.outcome).toBe('unchanged');
  });

  it('takes the new line ends when the file mixes both', async () => {
    const fs = disk('export const a = 1;\r\nexport const c = 3;\n');
    await writeFiles(fs, [file], { root: '/app' });
    expect(fs.read(path)).toBe(file.contents);
  });
});

describe('comparing a generated list', () => {
  const compare = async (actual: string, expected: string) =>
    await compareManagedFiles(actual, expected, createConfigParseBudget());
  const list = (...names: string[]) =>
    `const REGISTRARS: readonly unknown[] = [\n${names.map((name) => `  ${name},\n`).join('')}];\n`;

  it('names each entry that was added or removed, not the whole list', async () => {
    const difference = await compare(list('a', 'mine'), list('a', 'b'));
    const texts = JSON.stringify(difference);
    expect(texts).toContain('mine');
    expect(texts).toContain('"b,"');
    expect(texts).not.toContain('REGISTRARS');
  });

  it('is the same for other line ends and another layout', async () => {
    const same = await compare('const L = [\r\n  a,\r\n  b,\r\n];\r\n', 'const L = [a, b];\n');
    expect(same.kind).toBe('same');
  });

  it('still names a changed declaration', async () => {
    const difference = JSON.stringify(await compare('let L = [a];\n', 'const L = [a];\n'));
    expect(difference).toContain('let L');
  });
});
