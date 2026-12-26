import { describe, expect, it } from 'vitest';
import { runCli } from '../../src/cli.ts';
import { projectFiles, resolveHost } from '../../src/templates/project-files.ts';
import { getTemplate } from '../../src/templates/registry.ts';
import { MINIMAL_HOST } from '../../src/templates/minimal.ts';
import { generateSecret } from '../../src/templates/secret.ts';
import {
  exactFrameworkSpecifier,
  frameworkSpecifier,
} from '../../src/templates/framework-specifier.ts';
import { VERSION } from '../../src/version.ts';
import { rootManifestSettings } from '../../src/templates/root-settings.ts';
import { createFakeFs } from '../fixtures/fake-fs.ts';
import { generateSse } from '../../src/schematics/sse.ts';
import { moduleSchemas } from '../../src/schematics/module-files.ts';
import { deriveNames } from '../../src/utils/names.ts';
import { options as schematicOptions } from './schematics/_shared.ts';

describe('M140a scaffold security defaults', () => {
  it('generates a fresh 256-bit lowercase hex secret per call', () => {
    const first = generateSecret();
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(generateSecret()).not.toBe(first);
  });
  for (const runtime of ['node', 'bun', 'deno', 'cloudflare-workers'] as const) {
    for (const name of ['minimal', 'rest', 'full-stack'] as const) {
      it(`ignores local dependencies and secrets in ${runtime}/${name}`, () => {
        const host = resolveHost(name === 'minimal' ? MINIMAL_HOST : getTemplate(name)!, runtime);
        const files = projectFiles('shop', runtime, host, undefined, {
          secret: () => 'a'.repeat(64),
        });
        const ignore = files.find((file) => file.path === '.gitignore')!.contents.split('\n');
        expect(ignore).toEqual(
          expect.arrayContaining(['node_modules/', '.env', '.env.*', '!.env.example']),
        );
        if (runtime === 'cloudflare-workers')
          expect(ignore).toEqual(
            expect.arrayContaining(['.dev.vars', '.dev.vars.*', '!.dev.vars.example']),
          );
        if (name === 'full-stack') {
          const envFile = runtime === 'cloudflare-workers' ? '.dev.vars' : '.env';
          expect(files.find((file) => file.path === envFile)!.contents).toContain(
            `SESSION_SECRET=${'a'.repeat(64)}`,
          );
          expect(files.find((file) => file.path === `${envFile}.example`)!.contents).toMatch(
            /SESSION_SECRET=\n/,
          );
          if (runtime !== 'cloudflare-workers')
            expect(files.find((file) => file.path === 'README.md')!.contents).toContain(
              '-e SESSION_SECRET shop',
            );
        }
      });
    }
  }

  it('uses the injected secret in new and keeps dry-run output value-free', async () => {
    const fs = createFakeFs();
    const lines: string[] = [];
    const secret = 'injected-local-secret-at-least-32-characters';
    const deps = {
      fs,
      cwd: '/work',
      now: () => 0,
      log: (line: string) => {
        lines.push(line);
      },
      error: (line: string) => {
        throw new Error(line);
      },
      secret: () => secret,
    };
    expect(await runCli(['new', 'shop', '--template', 'full-stack'], deps)).toBe(0);
    expect(fs.read('/work/shop/.env')).toContain(`SESSION_SECRET=${secret}`);
    expect(await runCli(['new', 'dry', '--template', 'full-stack', '--dry-run'], deps)).toBe(0);
    expect(lines.join('\n')).not.toContain(secret);
    expect(fs.has('/work/dry/.env')).toBe(false);
  });

  it('creates different default secrets for two scaffolds and threads the injected member secret', async () => {
    const fs = createFakeFs();
    const deps = {
      fs,
      cwd: '/work',
      now: () => 0,
      log: () => {},
      error: (line: string) => {
        throw new Error(line);
      },
    };
    for (const name of ['first', 'second'])
      expect(await runCli(['new', name, '--template', 'full-stack'], deps)).toBe(0);
    expect(fs.read('/work/first/.env')).not.toBe(fs.read('/work/second/.env'));
    expect(await runCli(['new', 'workspace', '--workspace'], deps)).toBe(0);
    expect(
      await runCli(['g', 'app', 'web', '--template', 'full-stack'], {
        ...deps,
        cwd: '/work/workspace',
        secret: () => 'b'.repeat(64),
      }),
    ).toBe(0);
    expect(fs.read('/work/workspace/apps/web/.env')).toContain(`SESSION_SECRET=${'b'.repeat(64)}`);
  });

  it.each(['node', 'cloudflare-workers'] as const)(
    'adds an ignored session secret once on %s',
    async (runtime) => {
      const fs = createFakeFs();
      const deps = {
        fs,
        cwd: '/work',
        now: () => 0,
        log: () => {},
        error: (line: string) => {
          throw new Error(line);
        },
        secret: () => 'c'.repeat(64),
      };
      expect(await runCli(['new', 'shop', '--template', 'rest', '--runtime', runtime], deps)).toBe(
        0,
      );
      const projectDeps = { ...deps, cwd: '/work/shop' };
      expect(await runCli(['add', 'session'], projectDeps)).toBe(0);
      const file = `/work/shop/${runtime === 'node' ? '.env' : '.dev.vars'}`;
      const before = fs.read(file);
      expect(before).toContain(`SESSION_SECRET=${'c'.repeat(64)}`);
      expect(fs.read(`${file}.example`)).toContain('SESSION_SECRET=\n');
      expect(
        await runCli(['add', 'session'], { ...projectDeps, secret: () => 'd'.repeat(64) }),
      ).toBe(0);
      expect(fs.read(file)).toBe(before);
    },
  );

  it.each([
    ['node', '/work/shop/.env'],
    ['deno', undefined],
  ] as const)(
    'add auth in a %s project whose config declares no dotenv file',
    async (runtime, written) => {
      const fs = createFakeFs();
      const lines: string[] = [];
      const deps = {
        fs,
        cwd: '/work',
        now: () => 0,
        log: (line: string) => {
          lines.push(line);
        },
        error: (line: string) => {
          throw new Error(line);
        },
        secret: () => 'e'.repeat(64),
      };
      expect(await runCli(['new', 'shop', '--runtime', runtime], deps)).toBe(0);
      expect(await runCli(['add', 'auth'], { ...deps, cwd: '/work/shop' })).toBe(0);
      if (written !== undefined) {
        expect(fs.read(written)).toContain(`JWT_SECRET=${'e'.repeat(64)}`);
        expect(fs.read(`${written}.example`)).toContain('JWT_SECRET=\n');
      } else {
        expect(fs.has('/work/shop/.env')).toBe(false);
        expect(lines.join('\n')).toContain(
          "Set JWT_SECRET in the environment: this project's config declares no dotenv file",
        );
      }
    },
  );

  it.each([
    ['no .gitignore and no .env', undefined, false, '.env\n', false],
    [
      'an uncovering .gitignore and no .env',
      'node_modules/',
      false,
      'node_modules/\n.env\n',
      false,
    ],
    ['an exact entry and a .env', 'node_modules/\n.env\n', true, 'node_modules/\n.env\n', false],
    ['an anchored entry', '/.env\n', true, '/.env\n', false],
    ['only a pattern and a .env', '.env*\n', true, '.env*\n.env\n', true],
    ['a later negation', '.env\n!.env\n', true, '.env\n!.env\n.env\n', true],
    ['an .example negation', '.env\n!.env.example\n', true, '.env\n!.env.example\n', false],
    [
      'an uppercase .EXAMPLE negation',
      '.env\n!.env.EXAMPLE\n',
      true,
      '.env\n!.env.EXAMPLE\n',
      false,
    ],
    ['a broad later negation', '.env\n!*.env\n', true, '.env\n!*.env\n.env\n', true],
    ['the entry after a negation', '!*.env\n.env\n', true, '!*.env\n.env\n', false],
  ] as const)(
    'lists the written secret in .gitignore as an exact entry, with %s',
    async (_label, before, envExists, after, hint) => {
      const fs = createFakeFs();
      const lines: string[] = [];
      const deps = {
        fs,
        cwd: '/work',
        now: () => 0,
        log: (line: string) => {
          lines.push(line);
        },
        error: (line: string) => {
          throw new Error(line);
        },
        secret: () => 'f'.repeat(64),
      };
      expect(await runCli(['new', 'shop', '--template', 'rest'], deps)).toBe(0);
      if (before === undefined) await fs.rm('/work/shop/.gitignore');
      else await fs.writeFile('/work/shop/.gitignore', new TextEncoder().encode(before));
      if (envExists) await fs.writeFile('/work/shop/.env', new TextEncoder().encode('PORT=3000\n'));
      else await fs.rm('/work/shop/.env');
      expect(await runCli(['add', 'session'], { ...deps, cwd: '/work/shop' })).toBe(0);
      // The test file's own exception is always the last line.
      expect(fs.read('/work/shop/.gitignore')).toBe(`${after}!/.env.test\n`);
      expect(fs.read('/work/shop/.env')).toContain(`SESSION_SECRET=${'f'.repeat(64)}`);
      expect(lines.some((line) => line.startsWith('Added .env to .gitignore'))).toBe(
        before !== after,
      );
      expect(lines.some((line) => line.includes('git rm --cached .env'))).toBe(hint);
    },
  );

  it('lists a nested env file by its own path', async () => {
    const fs = createFakeFs();
    const deps = {
      fs,
      cwd: '/work',
      now: () => 0,
      log: () => {},
      error: (line: string) => {
        throw new Error(line);
      },
      secret: () => 'b'.repeat(64),
    };
    expect(
      await runCli(['new', 'shop', '--template', 'rest', '--dotenv', 'config/local.env'], deps),
    ).toBe(0);
    await fs.writeFile('/work/shop/.gitignore', new TextEncoder().encode('node_modules/\n'));
    expect(await runCli(['add', 'session'], { ...deps, cwd: '/work/shop' })).toBe(0);
    expect(fs.read('/work/shop/config/local.env')).toContain(`SESSION_SECRET=${'b'.repeat(64)}`);
    expect(fs.read('/work/shop/.gitignore')).toBe('node_modules/\nconfig/local.env\n!/.env.test\n');
    await fs.writeFile(
      '/work/shop/.gitignore',
      new TextEncoder().encode('config/local.env\n!config/local.env\n'),
    );
    expect(await runCli(['add', 'auth'], { ...deps, cwd: '/work/shop' })).toBe(0);
    expect(fs.read('/work/shop/.gitignore')).toBe(
      'config/local.env\n!config/local.env\nconfig/local.env\n',
    );
  });

  it('refuses a member or secret whose Compose variable another member already needs', async () => {
    const fs = createFakeFs();
    const errors: string[] = [];
    const deps = {
      fs,
      cwd: '/work',
      now: () => 0,
      log: () => {},
      error: (line: string) => {
        errors.push(line);
      },
      secret: () => 'a'.repeat(64),
    };
    expect(await runCli(['new', 'ws', '--workspace'], deps)).toBe(0);
    const inWs = { ...deps, cwd: '/work/ws' };
    expect(await runCli(['g', 'app', 'admin', '--template', 'rest'], inWs)).toBe(0);
    const path = '/work/ws/setu.workspace.json';
    const manifest = JSON.parse(fs.read(path)) as {
      members: { name: string; generatedSecrets?: string[] }[];
    };
    manifest.members[0]!.generatedSecrets = ['WEB_SESSION_SECRET'];
    await fs.writeFile(path, new TextEncoder().encode(JSON.stringify(manifest, null, 2)));
    const before = fs.read(path);
    expect(await runCli(['g', 'app', 'admin-web', '--template', 'full-stack'], inWs)).toBe(1);
    expect(errors.pop()).toContain('both need the Compose variable ADMIN_WEB_SESSION_SECRET');
    expect(fs.has('/work/ws/apps/admin-web')).toBe(false);
    expect(await runCli(['g', 'app', 'admin-web', '--template', 'rest'], inWs)).toBe(0);
    const added = fs.read(path);
    expect(await runCli(['add', 'session'], { ...deps, cwd: '/work/ws/apps/admin-web' })).toBe(1);
    expect(errors.pop()).toContain('SESSION_SECRET cannot be added here.');
    const memberEnv = '/work/ws/apps/admin-web/.env';
    expect(fs.has(memberEnv) ? fs.read(memberEnv) : '').not.toContain('SESSION_SECRET=');
    expect(fs.read(path)).toBe(added);
    expect(added).not.toBe(before);
  });

  it.each([
    ['the scaffold default', '.env', undefined, undefined],
    ['a custom path missing', 'secrets.env', 'node_modules\n', 'node_modules\nsecrets.env\n'],
    ['a custom path listed', 'secrets.env', 'secrets.env\n', 'secrets.env\n'],
    [
      'a negated custom path',
      'secrets.env',
      'secrets.env\n!secrets.env\n',
      'secrets.env\n!secrets.env\nsecrets.env\n',
    ],
    [
      'a broad later negation',
      'secrets.env',
      'secrets.env\n!*.env\n',
      'secrets.env\n!*.env\nsecrets.env\n',
    ],
    ['no .dockerignore', 'secrets.env', null, null],
  ] as const)(
    'keeps the written secret out of a Bun image: %s',
    async (_label, envFile, before, after) => {
      const fs = createFakeFs();
      const deps = {
        fs,
        cwd: '/work',
        now: () => 0,
        log: () => {},
        error: (line: string) => {
          throw new Error(line);
        },
        secret: () => 'c'.repeat(64),
      };
      const args = ['new', 'shop', '--template', 'rest', '--runtime', 'bun'];
      if (envFile !== '.env') args.push('--dotenv', envFile);
      expect(await runCli(args, deps)).toBe(0);
      const path = '/work/shop/.dockerignore';
      const scaffolded = fs.read(path);
      if (before === null) await fs.rm(path);
      else if (before !== undefined) await fs.writeFile(path, new TextEncoder().encode(before));
      const gitignore = fs.read('/work/shop/.gitignore');
      expect(await runCli(['add', 'auth'], { ...deps, cwd: '/work/shop' })).toBe(0);
      if (after === null) expect(fs.has(path)).toBe(false);
      else expect(fs.read(path)).toBe(after ?? scaffolded);
      // A scaffold's own .gitignore already lists the file after its only
      // negation (`!.env.example`), so only the test file's exception joins it.
      expect(fs.read('/work/shop/.gitignore')).toBe(`${gitignore}!/.env.test\n`);
    },
  );

  it('lists a workspace member custom env file in the managed root .dockerignore', async () => {
    const fs = createFakeFs();
    const deps = {
      fs,
      cwd: '/work',
      now: () => 0,
      log: () => {},
      error: (line: string) => {
        throw new Error(line);
      },
      secret: () => 'd'.repeat(64),
    };
    expect(await runCli(['new', 'ws', '--workspace'], deps)).toBe(0);
    const inWs = { ...deps, cwd: '/work/ws' };
    expect(
      await runCli(['g', 'app', 'api', '--template', 'rest', '--dotenv', 'secrets.env'], inWs),
    ).toBe(0);
    const manifestPath = '/work/ws/setu.workspace.json';
    const docker = '/work/ws/.dockerignore';
    const member = (): { envFilePaths?: string[] } =>
      (
        JSON.parse(fs.read(manifestPath)) as {
          members: { name: string; envFilePaths?: string[] }[];
        }
      ).members.find((entry) => entry.name === 'api')!;
    expect(member().envFilePaths).toEqual(['secrets.env']);
    expect(fs.read(docker).split('\n')).toContain('apps/api/secrets.env');
    // Regenerating the managed file keeps the entry.
    expect(await runCli(['g', 'app', 'web', '--template', 'rest'], inWs)).toBe(0);
    expect(fs.read(docker).split('\n')).toContain('apps/api/secrets.env');
    // A member that lost the record regains it from `setu add`.
    const manifest = JSON.parse(fs.read(manifestPath)) as {
      members: { name: string; envFilePaths?: string[] }[];
    };
    delete manifest.members.find((entry) => entry.name === 'api')!.envFilePaths;
    await fs.writeFile(manifestPath, new TextEncoder().encode(JSON.stringify(manifest, null, 2)));
    expect(await runCli(['add', 'auth'], { ...deps, cwd: '/work/ws/apps/api' })).toBe(0);
    expect(member().envFilePaths).toEqual(['secrets.env']);
    expect(fs.read('/work/ws/apps/api/secrets.env')).toContain(`JWT_SECRET=${'d'.repeat(64)}`);
    expect(fs.read(docker).split('\n')).toContain('apps/api/secrets.env');
    // Moving the config to another file keeps the old one listed: it still holds
    // the JWT_SECRET written above (append-only, M140a F12).
    const configPath = '/work/ws/apps/api/setu.config.ts';
    await fs.writeFile(
      configPath,
      new TextEncoder().encode(fs.read(configPath).replace("'secrets.env'", "'other.env'")),
    );
    expect(await runCli(['add', 'session'], { ...deps, cwd: '/work/ws/apps/api' })).toBe(0);
    expect(member().envFilePaths).toEqual(['secrets.env', 'other.env']);
    const lines = fs.read(docker).split('\n');
    expect(lines).toContain('apps/api/secrets.env');
    expect(lines).toContain('apps/api/other.env');
  });

  it('keeps a custom env file the default rules miss out of the image', async () => {
    const fs = createFakeFs();
    const deps = {
      fs,
      cwd: '/work',
      now: () => 0,
      log: () => {},
      error: (line: string) => {
        throw new Error(line);
      },
    };
    expect(
      await runCli(
        ['new', 'shop', '--template', 'full-stack', '--runtime', 'bun', '--dotenv', 'local.env'],
        deps,
      ),
    ).toBe(0);
    expect(fs.read('/work/shop/local.env')).toMatch(/SESSION_SECRET=[0-9a-f]{64}/);
    expect(fs.read('/work/shop/.dockerignore').split('\n')).toContain('local.env');
    expect(fs.read('/work/shop/.gitignore').split('\n')).toContain('local.env');
  });

  it('keeps a custom env file ignored and its example tracked', async () => {
    const fs = createFakeFs();
    const deps = {
      fs,
      cwd: '/work',
      now: () => 0,
      log: () => {},
      error: (line: string) => {
        throw new Error(line);
      },
    };
    expect(
      await runCli(['new', 'shop', '--template', 'rest', '--dotenv', '.env.local'], deps),
    ).toBe(0);
    const ignore = fs.read('/work/shop/.gitignore').split('\n');
    expect(ignore).toEqual(expect.arrayContaining(['.env.*', '.env.local', '!.env.local.example']));
    // Git applies the last matching pattern: the example's negation follows `.env.*`.
    expect(ignore.lastIndexOf('!.env.local.example')).toBeGreaterThan(ignore.indexOf('.env.*'));
  });

  it('emits the exact check CLI, a one-day third-party cooldown, and a script-free Deno install', () => {
    expect(exactFrameworkSpecifier('cli')).toBe(`npm:@setu-ts/cli@${VERSION}`);
    expect(frameworkSpecifier('cli', 'deno')).toBe(`npm:@setu-ts/cli@^${VERSION}`);
    expect(rootManifestSettings()['minimumDependencyAge']).toEqual({
      age: 'P1D',
      exclude: ['npm:@setu-ts/*'],
    });
    const files = projectFiles('shop', 'deno', resolveHost(getTemplate('full-stack')!, 'deno'));
    const manifest = JSON.parse(files.find((file) => file.path === 'deno.json')!.contents);
    expect(manifest.tasks.install).toBe('deno install');
    expect(manifest.tasks.start).not.toContain('build');
    // The check runs the CLI through deno.json's pin at the exact version: the
    // command carries the bare `npm:@setu-ts/cli`, which the import map resolves
    // to the CLI's own release, so command and pin cannot disagree.
    expect(manifest.imports['npm:@setu-ts/cli']).toBe(`npm:@setu-ts/cli@${VERSION}`);
    expect(manifest.imports['@setu-ts/cli']).toBe(`npm:@setu-ts/cli@${VERSION}`);
    expect(manifest.tasks.check).toContain('npm:@setu-ts/cli check');
    expect(manifest.tasks.check).not.toContain('npm:@setu-ts/cli@');
    // Locked (D6), with the measured permission set: `--allow-run` is what a
    // full-stack check's esbuild page compile needs to spawn its binary.
    expect(manifest.tasks.check).not.toContain('--no-lock');
    expect(manifest.tasks.check).toContain('--allow-run');
  });

  it('bounds generated module names and ids, and keeps the SSE connection in both styles', () => {
    const names = deriveNames('updates');
    expect(moduleSchemas(names)).toContain('name: z.string().min(1).max(200)');
    expect(moduleSchemas(names)).toContain('id: z.string().min(1).max(128)');
    for (const plugins of [new Set<string>(), new Set(['decorator-plugin'])]) {
      const controller = generateSse(names, { ...schematicOptions(), plugins }).find((file) =>
        file.path.endsWith('.controller.ts'),
      )!.contents;
      expect(controller).toContain("conn.send({ event: 'ready', data: {} });");
      expect(controller).toContain('return conn.result;');
      expect(controller).toContain('sse.channel(name)');
    }
  });
});
