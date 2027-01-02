import { describe, expect, it } from 'vitest';
import { createNodeRuntimeServices } from '@setu-ts/runtime';
import { mkdtemp, mkdir, rm, symlink, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createFakeFs } from '../../fixtures/fake-fs.ts';
import { operatorSecretFiles } from '../../../src/workspace/operator-secrets.ts';
import { writeFiles } from '../../../src/utils/file-writer.ts';
import type { EnvVariable } from '../../../src/templates/registry.ts';
import { FULL_STACK_TEMPLATE } from '../../../src/templates/full-stack.ts';

describe('operator secrets', () => {
  it.each(['', '# keep\nJWT_SECRET_OLD=old', '# keep\nJWT_SECRET_OLD=old\n'])(
    'creates or appends exact keys while preserving the original text',
    async (before) => {
      const path = '/ws/k8s/secrets/api/.env';
      const fs = createFakeFs({
        '/ws/package.json': '{}',
        ...(before === '' ? {} : { [path]: before }),
      });
      const { files, appended } = await operatorSecretFiles(
        fs,
        '/ws',
        'api',
        ['JWT_SECRET', 'JWT_SECRET'],
        () => 'operator-value',
      );
      expect(appended).toEqual(['JWT_SECRET']);
      await writeFiles(fs, files, { root: '/ws' });
      expect(
        fs.read(path) ===
          `${before}${before === '' || before.endsWith('\n') ? '' : '\n'}JWT_SECRET=operator-value\n`,
      ).toBe(true);
      expect(
        await operatorSecretFiles(fs, '/ws', 'api', ['JWT_SECRET'], () => {
          throw new Error('must preserve');
        }),
      ).toEqual({ files: [], appended: [] });
    },
  );

  it.each([
    ['/.env\n', true],
    ['.env\n!.env\n', true],
    [undefined, true],
    ['.env\n.env.*\n!.env.example\n', false],
    ['k8s/secrets/\n', false],
    ['/k8s/secrets/\n', false],
  ])('ignores the folder itself when the root .gitignore is %j: %s', async (rules, own) => {
    const fs = createFakeFs({
      '/ws/package.json': '{}',
      ...(rules === undefined ? {} : { '/ws/.gitignore': rules }),
    });
    const plan = () => operatorSecretFiles(fs, '/ws', 'api', ['JWT_SECRET'], () => 'value');
    const { files } = await plan();
    expect(files.slice(1)).toEqual(
      own
        ? [
            {
              path: '/ws/k8s/secrets/.gitignore',
              contents: '# Secret values stay out of Git.\n*\n!.gitignore\n',
            },
          ]
        : [],
    );
    await fs.mkdir('/ws/k8s/secrets', { recursive: true });
    await fs.writeFile('/ws/k8s/secrets/.gitignore', new TextEncoder().encode('mine'));
    expect((await plan()).files).toHaveLength(1);
  });

  it('keeps empty and exported keys, appending only the newly absent key', async () => {
    const path = '/ws/k8s/secrets/api/.env';
    const before = '# comment\nexport JWT_SECRET=\nSESSION_SECRET=operator-owned\n';
    const fs = createFakeFs({ [path]: before });
    const { files, appended } = await operatorSecretFiles(
      fs,
      '/ws',
      'api',
      ['JWT_SECRET', 'SESSION_SECRET', 'NEW_SECRET'],
      () => 'independent',
    );
    expect(appended).toEqual(['NEW_SECRET']);
    // Marked so the writer creates the file owner-only (audit F2).
    expect(files[0]?.secret).toBe(true);
    expect(files[0]?.contents === `${before}NEW_SECRET=independent\n`).toBe(true);
  });

  it.each(['k8s', 'k8s/secrets', 'k8s/secrets/api', 'k8s/secrets/api/.env'])(
    'refuses a real symlink at %s before reading or writing',
    async (relative) => {
      await mkdir('.tmp', { recursive: true });
      const root = resolve(await mkdtemp('.tmp/operator-secrets-'));
      const fs = createNodeRuntimeServices().fs!;
      try {
        const file = relative.endsWith('.env');
        const target = `${root}/target`;
        if (file) await writeFile(target, '# untouched\n');
        else await mkdir(target);
        const path = `${root}/${relative}`;
        await mkdir(path.slice(0, path.lastIndexOf('/')), { recursive: true });
        await symlink(target, path);
        await expect(operatorSecretFiles(fs, root, 'api', ['JWT_SECRET'])).rejects.toThrow(/link/);
        if (file) expect(await readFile(target, 'utf8')).toBe('# untouched\n');
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});

describe('operator secrets: template-declared empty keys', () => {
  const DECLARED: readonly EnvVariable[] = [
    {
      name: 'TRUSTED_PROXIES',
      description: 'Your proxies, comma-separated; never 0.0.0.0/0.',
      develop: '',
    },
    {
      name: 'TRUST_FORWARDED_HOST',
      description: 'Set true only when TRUSTED_PROXIES overwrite X-Forwarded-Host.',
      develop: '',
    },
    {
      name: 'SESSION_SECRET',
      description: 'Signs and encrypts session cookies.',
      generated: 'secret',
    },
  ];

  it('writes the declared empty keys with a comment line above each, after secrets', async () => {
    const path = '/ws/k8s/secrets/api/.env';
    const fs = createFakeFs({ '/ws/package.json': '{}' });
    const { files, appended } = await operatorSecretFiles(
      fs,
      '/ws',
      'api',
      ['SESSION_SECRET'],
      () => 'operator-value',
      DECLARED,
    );
    expect(appended).toEqual(['SESSION_SECRET', 'TRUSTED_PROXIES', 'TRUST_FORWARDED_HOST']);
    expect(files[0]?.secret).toBe(true);
    await writeFiles(fs, files, { root: '/ws' });
    expect(fs.read(path)).toBe(
      'SESSION_SECRET=operator-value\n' +
        '# Your proxies, comma-separated; never 0.0.0.0/0.\n' +
        'TRUSTED_PROXIES=\n' +
        '# Set true only when TRUSTED_PROXIES overwrite X-Forwarded-Host.\n' +
        'TRUST_FORWARDED_HOST=\n',
    );
  });

  it('names exactly the full-stack template two empty values and no other variable', () => {
    // The plan named the full-stack pair as the example: the full-stack template declares two empty
    // development values, and only those. A localhost URL in the .env.example
    // never reaches a cluster Secret.
    const declared = (FULL_STACK_TEMPLATE.manifest?.envVariables ?? []) as readonly EnvVariable[];
    const empties = declared.filter(
      (variable) => variable.generated !== 'secret' && variable.develop === '',
    );
    expect(empties.map((variable) => variable.name)).toEqual([
      'TRUSTED_PROXIES',
      'TRUST_FORWARDED_HOST',
    ]);
    expect(declared.map((variable) => variable.name)).toEqual([
      'TRUSTED_PROXIES',
      'TRUST_FORWARDED_HOST',
      'SESSION_SECRET',
    ]);
  });

  it('never writes a declared variable whose develop value is not empty', async () => {
    const path = '/ws/k8s/secrets/api/.env';
    const fs = createFakeFs({ '/ws/package.json': '{}' });
    const { files, appended } = await operatorSecretFiles(
      fs,
      '/ws',
      'api',
      [],
      () => 'operator-value',
      [
        {
          name: 'REDIS_URL',
          description: 'The broker URL.',
          develop: 'redis://localhost:6379',
        },
      ],
    );
    expect(appended).toEqual([]);
    expect(files).toEqual([]);
    expect(fs.has(path)).toBe(false);
  });

  it('never changes an existing entry and appends only the absent declared keys', async () => {
    const path = '/ws/k8s/secrets/api/.env';
    const before = '# comment\nTRUSTED_PROXIES=10.0.0.0/8\n';
    const fs = createFakeFs({ [path]: before });
    const { files, appended } = await operatorSecretFiles(
      fs,
      '/ws',
      'api',
      [],
      () => 'operator-value',
      DECLARED,
    );
    expect(appended).toEqual(['TRUST_FORWARDED_HOST']);
    await writeFiles(fs, files, { root: '/ws' });
    expect(fs.read(path)).toBe(
      `${before}# Set true only when TRUSTED_PROXIES overwrite X-Forwarded-Host.\nTRUST_FORWARDED_HOST=\n`,
    );

    // Nothing is appended when every declared key is already present, even when
    // one of them is empty.
    const kept = createFakeFs({
      [path]: 'TRUSTED_PROXIES=\nTRUST_FORWARDED_HOST=\n',
    });
    const { files: keptFiles, appended: keptAppended } = await operatorSecretFiles(
      kept,
      '/ws',
      'api',
      [],
      () => 'operator-value',
      DECLARED,
    );
    expect(keptAppended).toEqual([]);
    expect(keptFiles).toEqual([]);
  });
});
