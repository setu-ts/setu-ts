import { generateSecret } from '../../../src/templates/secret.ts';
import { cliInvocation } from '../../../src/templates/project-files.ts';
import * as nodeFs from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { tempDir } from '../../../../../test/node-helpers.ts';
import * as ts from 'typescript';
import type { Config as DrizzleKitConfig } from 'drizzle-kit';
/**
 * Tests for `setu add <plugin>` (D3).
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import { brokerEnvVariables } from '../../../src/templates/broker.ts';

import { createFakeFs } from '../../fixtures/fake-fs.ts';
import type { IFileSystem } from '@setu-ts/common';
import { parseEnv as parseCommonEnv } from '@setu-ts/common';
import {
  addableNames,
  addSeam,
  dotenvSecret,
  pinnedInOtherNpmSection,
  resolveAddablePackage,
  runAddCommand,
  scannedSeamArtifacts,
  viewRegistrationAdvice,
  withDependency,
  withPluginWiring,
} from '../../../src/commands/add.ts';
import { withEnvVariable } from '../../../src/utils/env-planning.ts';
import { VERSION } from '../../../src/constants.ts';
import { parseArgs } from '../../../src/args.ts';
import { runNewCommand } from '../../../src/commands/new.ts';
import { listSchematics } from '../../../src/schematics/registry.ts';
import { deriveNames } from '../../../src/utils/names.ts';
import { EVENTS_SEAM } from '../../../src/seams/events.ts';
import { COMMAND_HANDLER_SEAM } from '../../../src/seams/cqrs.ts';
import { runCli } from '../../../src/cli.ts';
import { diagnoseProject } from '../../../src/diagnostics/diagnose.ts';
import { findingId, findingPath } from '../../../src/diagnostics/ids.ts';
import { JOBS_SEAM } from '../../../src/seams/jobs.ts';
import { CLIENT_RANGES } from '../../../src/templates/client-dependencies.ts';
import { SWAGGER_UI_DIST_VERSION } from '../../../src/templates/swagger-version.ts';
import { BACKEND_PEERS } from '../../../src/commands/add.ts';
import { existingDrizzleDialect } from '../../../src/commands/add-database.ts';
import { BROKERS, brokerSpec } from '../../../src/workspace/transport.ts';
import { GATED_STARTER_ARMS, STARTER_ARMS } from '../../../src/utils/starter-arms.ts';
import { ZERO_CONFIG_WIRINGS } from '../../../src/utils/plugin-wirings.ts';
import { STARTER_SEAMS } from '../../../src/templates/seam.ts';
import { starterArmSet } from '../../../src/commands/starter-options.ts';
import type { Prompter } from '../../../src/prompt.ts';

describe('dotenvSecret', () => {
  const A40 = 'a'.repeat(40);
  const read = (text: string, runtime: 'node' | 'bun' | 'deno' | 'cloudflare-workers' = 'node') =>
    dotenvSecret(text, 'JWT_SECRET', runtime);
  it('reads past a commented-out assignment to the real one', () => {
    expect(read(`# JWT_SECRET=\nJWT_SECRET=${A40}\n`)).toEqual({ kind: 'value', value: A40 });
  });
  it('answers absent when no uncommented line assigns the variable', () => {
    expect(read('OTHER=1\n').kind).toBe('absent');
    expect(read(`JWT_SECRET_REFRESH=${A40}\n`).kind).toBe('absent');
    expect(read(`# JWT_SECRET=${A40}\n`).kind).toBe('absent');
  });
  it('answers unparsable with the parser error, which names the line and no value', () => {
    expect(read(`OTHER=1\nJWT_SECRET="${A40}\n`)).toEqual({
      kind: 'unparsable',
      error: 'Unterminated double-quoted value at line 2',
    });
  });
  it('answers unparsable for a bare carriage return, which Bun reads as a line break', () => {
    expect(read(`JWT_SECRET=${A40}\rJWT_SECRET=short\r`, 'bun')).toEqual({
      kind: 'unparsable',
      error: 'line 1 ends in a carriage return without a line feed',
    });
    expect(read(`A=1\r\nB=2\r\nJWT_SECRET=${A40}\rX=1\r\n`)).toEqual({
      kind: 'unparsable',
      error: 'line 3 ends in a carriage return without a line feed',
    });
    expect(read(`\uFEFFA=1\nJWT_SECRET=${A40}\rX=1\n`)).toEqual({
      kind: 'unparsable',
      error: 'line 2 ends in a carriage return without a line feed',
    });
    expect(read(`JWT_SECRET=${A40}\r\n`).kind).toBe('value');
  });
  // Deno's --env-file keeps the first assignment, the parsers the last: which
  // one the app loads depends on the runtime, so neither is measured.
  it.each(['node', 'bun', 'deno', 'cloudflare-workers'] as const)(
    'answers repeated on %s for a variable assigned twice',
    (runtime) => {
      expect(read(`JWT_SECRET=short\nexport JWT_SECRET=${A40}\n`, runtime).kind).toBe('repeated');
    },
  );
  // Both parsers are the oracle: the gate counts the shorter of their readings.
  it.each([
    'JWT_SECRET= "abc"',
    "JWT_SECRET=\t'abc'",
    'JWT_SECRET=abc#def',
    'JWT_SECRET= # set me',
    'JWT_SECRET="abc#def" # c',
    'export JWT_SECRET=abc',
    'JWT_SECRET="ab\\ncd"',
    "JWT_SECRET='ab\\ncd'",
    'JWT_SECRET="ab\\"cd"',
    'JWT_SECRET="a\\tb\\\\c\\rd"',
    `JWT_SECRET=  ${A40}  `,
  ])('reads %j as the shorter of the two parsers', (line) => {
    const readings = [parseEnv(line)['JWT_SECRET']!, parseCommonEnv(line)['JWT_SECRET']!];
    const bytes = (text: string) => new TextEncoder().encode(text).length;
    const shortest = Math.min(...readings.map(bytes));
    const secret = read(`${line}\n`);
    expect(secret.kind).toBe('value');
    if (secret.kind === 'value') {
      expect(readings).toContain(secret.value);
      expect(bytes(secret.value)).toBe(shortest);
    }
  });
  // The ConfigPlugin expands `${…}` on every runtime; Bun and Deno each treat
  // `$` and `\$` their own way, so any `$` off Node is not measured; Node's
  // --env-file leaves a `$` with no `{` after it as written.
  it.each([
    ['node', `JWT_SECRET=p4$sw0rd${A40}`, 'value'],
    ['node', `JWT_SECRET='p4$9${A40}'`, 'value'],
    ['node', `JWT_SECRET=ab\${X}${A40}`, 'reference'],
    ['bun', `JWT_SECRET=p4$9${A40}`, 'reference'],
    ['bun', `JWT_SECRET='p4$$sw0rd${A40}'`, 'reference'],
    ['deno', `JWT_SECRET='p4\\$!${A40}'`, 'reference'],
    ['cloudflare-workers', `JWT_SECRET="p4$sw0rd${A40}"`, 'reference'],
    ['deno', `JWT_SECRET=${A40}`, 'value'],
  ] as const)('on %s reads %j as %s', (runtime, line, kind) => {
    expect(read(`${line}\n`, runtime).kind).toBe(kind);
  });
});

describe('existingDrizzleDialect', () => {
  const read = (config: string) =>
    existingDrizzleDialect(createFakeFs({ '/app/drizzle.config.ts': config }), '/app');
  it('reads the dialect a comment above the real one does not name', async () => {
    // A text scan reads the first `dialect:` in the file — the commented-out
    // SQLite one — and plans the project around a driver it does not run. The
    // AST reads the object passed to defineConfig, where a comment is not a
    // property.
    const dialect = await read(
      [
        "import { defineConfig } from 'drizzle-kit';",
        "// dialect: 'sqlite',",
        'export default defineConfig({',
        "  dialect: 'postgresql',",
        '});',
        '',
      ].join('\n'),
    );
    expect(dialect).toBe('postgresql');
  });
  it("reads a plain config's dialect", async () => {
    const dialect = await read(
      [
        "import { defineConfig } from 'drizzle-kit';",
        'export default defineConfig({',
        "  dialect: 'sqlite',",
        '});',
        '',
      ].join('\n'),
    );
    expect(dialect).toBe('sqlite');
  });
  it('reads the dialect a satisfies-wrapped default export carries', async () => {
    // `export default { … } satisfies Config` is a TSSatisfiesExpression, not a
    // defineConfig call: the walk finds no call and reads no dialect, so a
    // SQLite project is planned around PostgreSQL.
    const dialect = await read(
      [
        'export default {',
        "  dialect: 'sqlite',",
        "  schema: './src/database/schema.ts',",
        '} satisfies Config;',
        '',
      ].join('\n'),
    );
    expect(dialect).toBe('sqlite');
  });
  it.each([
    ["export default { dialect: 'postgresql' } satisfies Config;"],
    ["export default defineConfig({ dialect: 'postgresql' });"],
    ["export default defineConfig({ dialect: 'postgresql' }) satisfies Config;"],
    ["export default defineConfig({ out: './drizzle', dialect: 'postgresql', strict: true });"],
  ])('reads the exported dialect, not another defineConfig call: %s', async (exported) => {
    // A defineConfig call the file does not export names no dialect the
    // schema tool runs with; the exported config does.
    const dialect = await read(
      [
        "import { defineConfig } from 'drizzle-kit';",
        "const local = defineConfig({ dialect: 'sqlite' });",
        exported,
        '',
      ].join('\n'),
    );
    expect(dialect).toBe('postgresql');
  });
  it.each([
    ["let config = defineConfig({ dialect: 'postgresql' });\nexport default config;"],
    ['export default defineConfig({ dialect: process.env.DB as "postgresql" });'],
    ["export { default } from './drizzle.shared.ts';"],
    ['declare const config: Config;\nexport default config;'],
    ['export default config;'],
    ['export default [];'],
    // Another call may return a config other than its argument.
    ["export default choose(defineConfig({ dialect: 'sqlite' }));"],
    ['export default defineConfig(base);'],
    // Any property but a plain `name: value` pair may set the dialect itself.
    ["export default defineConfig({ dialect: 'postgresql', ...over });"],
    ["export default defineConfig({ ...base, dialect: 'postgresql' });"],
    ["export default defineConfig({ dialect: 'postgresql', 'dialect': 'sqlite' });"],
    ["export default defineConfig({ dialect: 'postgresql', ['dialect']: 'sqlite' });"],
    ["export default { dialect: 'postgresql', get dialect() { return 'sqlite'; } };"],
    ["export default defineConfig({ dialect: 'postgresql', dialect: 'sqlite' });"],
    // drizzle-kit loads `default ?? module`: a file writing the module object
    // may hand it another config, and one with no default export is not read.
    ["export = { dialect: 'postgresql' };"],
    ["module.exports = defineConfig({ dialect: 'postgresql' });"],
    [
      "export default defineConfig({ dialect: 'postgresql' });\nmodule.exports = { dialect: 'sqlite' };",
    ],
    [
      "export default defineConfig({ dialect: 'postgresql' });\nexports.default = { dialect: 'sqlite' };",
    ],
    // A binding's object can be changed after it is declared.
    ["const config = defineConfig({ dialect: 'postgresql' });\nexport default config;"],
    [
      "const config = defineConfig({ dialect: 'postgresql' });\nconfig.dialect = 'sqlite';\nexport default config;",
    ],
    ["const config = defineConfig({ dialect: 'postgresql' });\nexport { config as default };"],
    // Only the one `defineConfig` imported from drizzle-kit returns its argument.
    [
      "function defineConfig2() { return { dialect: 'sqlite' }; }\nexport default defineConfig2({ dialect: 'postgresql' });",
    ],
    [
      "const defineConfig = () => ({ dialect: 'sqlite' });\nexport default defineConfig({ dialect: 'postgresql' });",
    ],
    // A nested write to the module object counts as much as a top-level one.
    [
      "export default defineConfig({ dialect: 'postgresql' });\nif (process.env.X) { module.exports = { dialect: 'sqlite' }; }",
    ],
    ["export default defineConfig({ dialect: 'postgresql' });\nObject.assign(module.exports, {});"],
  ])('reads no dialect from another call when the export is unreadable: %s', async (exported) => {
    // The default export decides; one this reader cannot follow names no
    // dialect, and the --dialect flag decides instead of an unexported call.
    const dialect = await read(
      [
        "import { defineConfig } from 'drizzle-kit';",
        "const local = defineConfig({ dialect: 'sqlite' });",
        exported,
        '',
      ].join('\n'),
    );
    expect(dialect).toBeUndefined();
  });
  it('reads no dialect from a file with no default export', async () => {
    // drizzle-kit then loads the module object, which this reader does not follow.
    const dialect = await read(
      [
        "import { defineConfig } from 'drizzle-kit';",
        "export const config = defineConfig({ dialect: 'sqlite' });",
        '',
      ].join('\n'),
    );
    expect(dialect).toBeUndefined();
  });
  it('reads the dialect an as-wrapped default export carries', async () => {
    const dialect = await read(
      [
        'export default {',
        "  dialect: 'sqlite',",
        "  schema: './src/database/schema.ts',",
        '} as Config;',
        '',
      ].join('\n'),
    );
    expect(dialect).toBe('sqlite');
  });
  it('reads the config the CLI itself writes', async () => {
    const h = harness({ '/app/package.json': '{}' });
    expect(
      await h.run(['database', '--type', 'drizzle', '--dialect', 'sqlite']),
      h.err.join('\n'),
    ).toBe(0);
    expect(h.read('/app/drizzle.config.ts')).toContain("dialect: 'sqlite'");
    expect(await existingDrizzleDialect(h.fs, '/app')).toBe('sqlite');
  });
  it('answers undefined for a config it cannot parse', async () => {
    expect(await read('export default defineConfig({ dialect:')).toBeUndefined();
  });
});

describe('M140a installed signing secrets', () => {
  it.each(['node', 'cloudflare-workers'] as const)(
    'writes auth local/example values once on %s',
    async (runtime) => {
      const h = harness();
      const deps = {
        fs: h.fs,
        cwd: '/app',
        now: () => 0,
        log: (line: string) => h.out.push(line),
        error: (line: string) => h.err.push(line),
        secret: () => 'a'.repeat(64),
      };
      expect(await runCli(['new', 'shop', '--template', 'rest', '--runtime', runtime], deps)).toBe(
        0,
      );
      const member = { ...deps, cwd: '/app/shop' };
      expect(await runCli(['add', 'auth'], member), h.err.join('\n')).toBe(0);
      expect(h.out.join('\n')).toContain('AuthPlugin({ jwt: {}, rbac: { roles: {} } })');
      const path = `/app/shop/${runtime === 'node' ? '.env' : '.dev.vars'}`;
      const before = h.read(path);
      expect(before).toContain(`JWT_SECRET=${'a'.repeat(64)}`);
      expect(h.read(`${path}.example`)).toContain('JWT_SECRET=\n');
      expect(await runCli(['add', 'auth'], { ...member, secret: () => 'b'.repeat(64) })).toBe(0);
      expect(h.read(path)).toBe(before);
    },
  );

  it('asks the writer to create every file holding a generated secret owner-only (audit F2)', async () => {
    const h = harness();
    const secretPaths: string[] = [];
    // The CLI binary installs writeRegularFile; this one records which writes are secret.
    const fs = {
      ...h.fs,
      writeRegularFile: async (
        path: string,
        bytes: Uint8Array,
        _max: number,
        options?: { readonly secret?: boolean },
      ) => {
        if (options?.secret === true) secretPaths.push(path);
        const before = h.fs.has(path) ? await h.fs.readFile(path) : undefined;
        await h.fs.writeFile(path, bytes);
        return { before };
      },
    };
    const deps = {
      fs,
      cwd: '/app',
      now: () => 0,
      log: (line: string) => h.out.push(line),
      error: (line: string) => h.err.push(line),
      secret: () => 'a'.repeat(64),
    };
    expect(
      await runCli(['new', 'shop', '--template', 'full-stack', '--runtime', 'node'], deps),
    ).toBe(0);
    // SESSION_SECRET lands in the ignored .env; its committed example is not secret.
    expect(secretPaths).toEqual(['/app/shop/.env']);
    secretPaths.length = 0;
    expect(await runCli(['add', 'auth'], { ...deps, cwd: '/app/shop' }), h.err.join('\n')).toBe(0);
    expect(secretPaths).toEqual(['/app/shop/.env']);
    // The DATABASE_URL arm shares the same env-file planner, so its local file is
    // owner-only too and its example is not.
    secretPaths.length = 0;
    expect(
      await runCli(['add', 'database', '--type', 'drizzle'], { ...deps, cwd: '/app/shop' }),
      h.err.join('\n'),
    ).toBe(0);
    expect(secretPaths).toEqual(['/app/shop/.env']);
  });

  it('records member keys once and replans Compose and the owned README section', async () => {
    const h = harness();
    const deps = {
      fs: h.fs,
      cwd: '/app',
      now: () => 0,
      log: (line: string) => h.out.push(line),
      error: (line: string) => h.err.push(line),
      secret: () => 'c'.repeat(64),
    };
    expect(await runCli(['new', 'ws', '--workspace'], deps)).toBe(0);
    const root = { ...deps, cwd: '/app/ws' };
    for (const name of ['api', 'admin-web'])
      expect(await runCli(['g', 'app', name, '--template', 'rest'], root)).toBe(0);
    const original = h.read('/app/ws/README.md');
    await h.fs.writeFile(
      '/app/ws/README.md',
      new TextEncoder().encode(`custom intro\n${original}\ncustom footer`),
    );
    for (const name of ['api', 'admin-web']) {
      const member = { ...deps, cwd: `/app/ws/apps/${name}` };
      for (const plugin of ['auth', 'session', 'auth'])
        expect(await runCli(['add', plugin], member), h.err.join('\n')).toBe(0);
    }
    const manifest = JSON.parse(h.read('/app/ws/setu.workspace.json'));
    for (const member of manifest.members)
      expect(member.generatedSecrets).toEqual(['JWT_SECRET', 'SESSION_SECRET']);
    for (const member of manifest.members) {
      const file = h.read(`/app/ws/k8s/secrets/${member.name}/.env`);
      expect(
        file
          .split('\n')
          .filter(Boolean)
          .map((line) => line.split('=')[0]),
      ).toEqual(['JWT_SECRET', 'SESSION_SECRET']);
      expect(h.out.join('\n').includes('c'.repeat(64))).toBe(false);
    }
    const compose = h.read('/app/ws/docker/compose.yaml');
    expect(compose).toContain('API_JWT_SECRET:?');
    expect(compose).toContain('ADMIN_WEB_SESSION_SECRET:?');
    const readme = h.read('/app/ws/README.md');
    expect(readme).toContain('export API_JWT_SECRET="$(openssl rand -hex 32)"');
    expect(readme.match(/export API_JWT_SECRET=/g)).toHaveLength(1);
    expect(readme).toContain('custom intro');
    expect(readme).toContain('custom footer');
    expect(await runCli(['workspace', 'broker', 'redis'], root), h.err.join('\n')).toBe(0);
    expect(h.read('/app/ws/README.md')).toContain('export API_JWT_SECRET=');
    await h.fs.writeFile('/app/ws/README.md', new TextEncoder().encode('developer-owned README'));
    expect(await runCli(['add', 'auth'], { ...deps, cwd: '/app/ws/apps/api' })).toBe(0);
    expect(h.read('/app/ws/README.md')).toBe('developer-owned README');
    expect(h.out.join('\n')).toContain(
      'README.md has no `<!-- setu:transport -->` … `<!-- /setu:transport -->` markers around a transport section, so it was left as it is.',
    );
  });

  it('records a custom dotenv name on the member so the root .dockerignore lists it', async () => {
    const h = harness();
    const deps = {
      fs: h.fs,
      cwd: '/app',
      now: () => 0,
      secret: generateSecret,
      log: (line: string) => h.out.push(line),
      error: (line: string) => h.err.push(line),
    };
    expect(await runCli(['new', 'ws', '--workspace'], deps), h.err.join('\n')).toBe(0);
    expect(
      await runCli(['g', 'app', 'api', '--template', 'rest', '--dir', '/app/ws'], deps),
      h.err.join('\n'),
    ).toBe(0);
    // The developer renamed the dotenv file without regenerating the workspace:
    // the manifest does not know the name yet.
    const configPath = '/app/ws/apps/api/setu.config.ts';
    const config = h.read(configPath);
    expect(config).toContain("envFilePath: '.env'");
    await h.fs.writeFile(
      configPath,
      new TextEncoder().encode(config.replace("envFilePath: '.env'", "envFilePath: 'secrets.env'")),
    );
    expect(await runCli(['add', 'auth', '--dir', '/app/ws/apps/api'], deps), h.err.join('\n')).toBe(
      0,
    );
    const manifest = JSON.parse(h.read('/app/ws/setu.workspace.json')) as {
      members: Array<{ name: string; envFilePaths?: readonly string[] }>;
    };
    expect(manifest.members[0]!.envFilePaths).toEqual(['secrets.env']);
    expect(h.read('/app/ws/.dockerignore')).toContain('apps/api/secrets.env');
  });

  it('refuses auth when the workspace manifest above cannot be read', async () => {
    const h = harness();
    const deps = {
      fs: h.fs,
      cwd: '/app',
      now: () => 0,
      secret: generateSecret,
      log: (line: string) => h.out.push(line),
      error: (line: string) => h.err.push(line),
    };
    expect(await runCli(['new', 'ws', '--workspace'], deps), h.err.join('\n')).toBe(0);
    expect(
      await runCli(['g', 'app', 'api', '--template', 'rest', '--dir', '/app/ws'], deps),
      h.err.join('\n'),
    ).toBe(0);
    const configPath = '/app/ws/apps/api/setu.config.ts';
    const config = h.read(configPath);
    await h.fs.writeFile(
      configPath,
      new TextEncoder().encode(config.replace("envFilePath: '.env'", "envFilePath: 'secrets.env'")),
    );
    // The reader rejects this path, so the member lookup sees no workspace and
    // the old run would have written the key as if this were a standalone app.
    const manifestPath = '/app/ws/setu.workspace.json';
    const manifest = JSON.parse(h.read(manifestPath)) as {
      members: Array<Record<string, unknown>>;
    };
    manifest.members[0]!['envFilePaths'] = ['../../outside.env'];
    await h.fs.writeFile(
      manifestPath,
      new TextEncoder().encode(`${JSON.stringify(manifest, null, 2)}\n`),
    );
    const broken = h.read(manifestPath);
    const writes = h.fs.projectWrites.length;

    expect(await runCli(['add', 'auth', '--dir', '/app/ws/apps/api'], deps)).toBe(1);
    expect(h.err.join('\n')).toContain('setu.workspace.json');
    expect(h.err.join('\n')).toContain('is not a valid workspace manifest');
    expect(h.fs.projectWrites.length).toBe(writes);
    expect(h.read(manifestPath)).toBe(broken);
    expect(h.fs.has('/app/ws/apps/api/secrets.env')).toBe(false);
    expect(h.fs.has('/app/ws/k8s/secrets/api/.env')).toBe(false);
  });

  it('still adds a package that writes no secret beside an unreadable manifest', async () => {
    const h = harness();
    const deps = {
      fs: h.fs,
      cwd: '/app',
      now: () => 0,
      secret: generateSecret,
      log: (line: string) => h.out.push(line),
      error: (line: string) => h.err.push(line),
    };
    expect(await runCli(['new', 'ws', '--workspace'], deps), h.err.join('\n')).toBe(0);
    expect(
      await runCli(['g', 'app', 'api', '--template', 'rest', '--dir', '/app/ws'], deps),
      h.err.join('\n'),
    ).toBe(0);
    const manifestPath = '/app/ws/setu.workspace.json';
    const manifest = JSON.parse(h.read(manifestPath)) as {
      members: Array<Record<string, unknown>>;
    };
    manifest.members[0]!['envFilePaths'] = ['../../outside.env'];
    await h.fs.writeFile(
      manifestPath,
      new TextEncoder().encode(`${JSON.stringify(manifest, null, 2)}\n`),
    );
    const writes = h.fs.projectWrites.length;

    expect(
      await runCli(['add', 'telemetry', '--dir', '/app/ws/apps/api'], deps),
      h.err.join('\n'),
    ).toBe(0);
    expect(h.err.join('\n')).not.toContain('Cannot write a secret');
    expect(h.fs.projectWrites.length).toBeGreaterThan(writes);
  });

  it.each(['dry', 'existing', 'link'])(
    'handles %s operator files when generatedSecrets grows',
    async (mode) => {
      const h = harness();
      const deps = {
        fs: h.fs,
        cwd: '/app',
        now: () => 0,
        secret: () => 'test-only-placeholder',
        log: (line: string) => h.out.push(line),
        error: (line: string) => h.err.push(line),
      };
      expect(await runCli(['new', 'ws', '--workspace'], deps)).toBe(0);
      expect(
        await runCli(['g', 'app', 'api', '--template', 'rest', '--dir', '/app/ws'], deps),
      ).toBe(0);
      const path = '/app/ws/k8s/secrets/api/.env';
      if (mode === 'existing')
        await h.fs.writeFile(
          path,
          new TextEncoder().encode('JWT_SECRET=operator-owned\nOTHER=kept'),
        );
      if (mode === 'link') {
        const original = h.fs.realPath!.bind(h.fs);
        h.fs.realPath = (path) =>
          path.startsWith('/app/ws/k8s')
            ? Promise.resolve(path.replace('/app/ws/k8s', '/outside'))
            : original(path);
      }
      const writes = h.fs.projectWrites.length;
      const code = await runCli(['add', 'auth', ...(mode === 'dry' ? ['--dry-run'] : [])], {
        ...deps,
        cwd: '/app/ws/apps/api',
      });
      expect(code, h.err.join('\n')).toBe(mode === 'link' ? 1 : 0);
      if (mode === 'existing') {
        expect(h.read(path) === 'JWT_SECRET=operator-owned\nOTHER=kept').toBe(true);
        expect(h.fs.projectWrites.slice(writes)).not.toContain(path);
        expect(h.out.join('\n')).not.toContain('Operator secrets for api:');
      } else expect(h.fs.projectWrites).toHaveLength(writes);
      if (mode === 'dry')
        expect(h.out.join('\n')).toContain('Operator secrets for api: JWT_SECRET');
      if (mode === 'link') expect(h.err.join('\n')).toContain('link');
      expect(h.out.join('\n').includes('test-only-placeholder')).toBe(false);
    },
  );

  it('prints unknown deploy warnings once for single- and multi-package workspace dry-runs', async () => {
    const h = harness();
    const deps = {
      fs: h.fs,
      cwd: '/app',
      now: () => 0,
      log: (line: string) => h.out.push(line),
      error: (line: string) => h.err.push(line),
      secret: generateSecret,
    };
    expect(await runCli(['new', 'ws', '--workspace'], deps), h.err.join('\n')).toBe(0);
    expect(
      await runCli(['g', 'app', 'orders', '--template', 'rest'], { ...deps, cwd: '/app/ws' }),
      h.err.join('\n'),
    ).toBe(0);
    const manifest = JSON.parse(h.read('/app/ws/setu.workspace.json')) as {
      members: Array<{ deploy?: Record<string, unknown> }>;
    };
    manifest.members[0]!.deploy = { replias: 2 };
    await h.fs.writeFile(
      '/app/ws/setu.workspace.json',
      new TextEncoder().encode(JSON.stringify(manifest)),
    );
    const writes = h.fs.projectWrites.length;
    const warning =
      'warning: member "orders" has unknown deploy key "replias"; it is ignored and kept in setu.workspace.json until you fix or remove it';
    for (const plugins of [['session-plugin'], ['session-plugin', 'auth-plugin']]) {
      h.out.length = 0;
      h.err.length = 0;
      expect(
        await runCli(['add', ...plugins, '--dry-run'], { ...deps, cwd: '/app/ws/apps/orders' }),
        h.err.join('\n'),
      ).toBe(0);
      expect(h.err.join('\n').split(warning)).toHaveLength(2);
      expect(h.out.join('\n')).toContain('would update /app/ws/setu.workspace.json');
      expect(h.out.join('\n')).toContain('would update /app/ws/docker/compose.yaml');
      expect(h.fs.projectWrites).toHaveLength(writes);
    }
    // gRPC in a member goes through the workspace transport change, which reads the manifest
    // itself; its warnings go through the same sink, so the run still warns once.
    h.out.length = 0;
    h.err.length = 0;
    expect(
      await runCli(['add', 'grpc-plugin', 'session-plugin', '--dry-run'], {
        ...deps,
        cwd: '/app/ws/apps/orders',
      }),
      h.err.join('\n'),
    ).toBe(0);
    expect(h.err.join('\n').split(warning)).toHaveLength(2);
  });
});

describe('M139d add request and backend contracts', () => {
  async function stack(runtime: 'node' | 'bun' = 'node') {
    const h = harness();
    expect(
      await runNewCommand(parseArgs(['shop', '--template', 'full-stack', '--runtime', runtime]), {
        warnAboutAncestorManifest: () => {},
        secret: generateSecret,
        fs: h.fs,
        cwd: '/app',
        log: () => {},
        error: () => {},
      }),
    ).toBe(0);
    return h;
  }
  /** The factory's part of a config, on one line, so a formatter's breaks do not matter. */
  const oneLine = (source: string): string => source.replace(/\s+/g, ' ');
  it.each([
    { flags: [] as string[], value: "url: process.env.REDIS_URL || 'redis://127.0.0.1:6379'" },
    {
      flags: ['--redis-client', 'node-redis'],
      value: "client: nodeRedisClient(process.env.REDIS_URL || 'redis://127.0.0.1:6379')",
    },
  ])(
    'registers a plugin the full-stack starter has no arm for after the factory $flags',
    async ({ flags, value }) => {
      const h = await stack();
      const path = '/app/shop/setu.config.ts';
      expect(await h.run(['idempotency', '--store', 'redis', ...flags, '--dir', '/app/shop'])).toBe(
        0,
      );
      const wired = h.read(path);
      // After the factory returns, where the callback's `config` is out of scope.
      const at = wired.indexOf('app.register(\n    IdempotencyPlugin({');
      expect(at).toBeGreaterThan(wired.indexOf('const app = await createFullStackAppFromConfig('));
      expect(oneLine(wired.slice(at))).toContain(
        `store: { type: 'redis', namespace: 'shop', ${value}, }, }), );`,
      );
      expect(wired.slice(at)).not.toContain('config.get');
      expect(wired).toContain("import { IdempotencyPlugin } from '@setu-ts/idempotency-plugin';");
      expect(h.fs.has('/app/shop/src/node-redis.ts')).toBe(flags.length > 0);
      expect(wired.includes("import { nodeRedisClient } from './src/node-redis.ts';")).toBe(
        flags.length > 0,
      );
      expect(h.out.join('\n')).not.toContain('Register ');
      // The same command again finds its own call and writes nothing.
      h.out.length = 0;
      expect(await h.run(['idempotency', '--store', 'redis', ...flags, '--dir', '/app/shop'])).toBe(
        0,
      );
      expect(h.read(path)).toBe(wired);
      expect(h.out).toContain(
        '  setu.config.ts already passes these options to IdempotencyPlugin.',
      );
    },
  );
  it('gives the bare full-stack registration a store on a re-run, and keeps a configured one', async () => {
    const h = await stack();
    const path = '/app/shop/setu.config.ts';
    expect(await h.run(['idempotency', '--dir', '/app/shop'])).toBe(0);
    expect(h.read(path)).toContain('  app.register(IdempotencyPlugin());');
    expect(await h.run(['idempotency', '--store', 'redis', '--dir', '/app/shop'])).toBe(0);
    expect(h.read(path).split('IdempotencyPlugin(')).toHaveLength(2);
    expect(oneLine(h.read(path))).toContain("IdempotencyPlugin({ store: { type: 'redis'");
    const configured = h.read(path).replace("namespace: 'shop'", "namespace: 'mine'");
    await h.fs.writeFile(path, new TextEncoder().encode(configured));
    h.out.length = 0;
    expect(await h.run(['idempotency', '--store', 'redis', '--dir', '/app/shop'])).toBe(0);
    expect(h.read(path)).toBe(configured);
    expect(h.out.join('\n')).toContain('the existing call was preserved.');
  });
  it('combines the transactional store with Redis beside agent-runs on full-stack', async () => {
    const h = await stack();
    const at = ['--dir', '/app/shop'];
    expect(await h.run(['database', ...at])).toBe(0);
    // `setu add` does not carry agent-runs: the project installed it itself.
    const manifestPath = '/app/shop/package.json';
    const manifest = JSON.parse(h.read(manifestPath)) as { dependencies: Record<string, string> };
    manifest.dependencies['@setu-ts/agent-runs-plugin'] = `^${VERSION}`;
    await h.fs.writeFile(manifestPath, new TextEncoder().encode(JSON.stringify(manifest, null, 2)));
    expect(await h.run(['idempotency', '--store', 'redis', ...at]), h.err.join('\n')).toBe(0);
    const wired = oneLine(h.read('/app/shop/setu.config.ts'));
    expect(wired).toMatch(
      /app\.register\( IdempotencyPlugin\(\{ store: \{ type: 'redis'.*?\}, transactional: \{ store: createDatabaseIdempotencyStore\(\)/,
    );
    expect(wired).toContain('createDatabaseIdempotencyStore } from');
  });
  it('registers the workspace store after the factory of a full-stack member', async () => {
    const h = harness();
    const deps = { fs: h.fs, cwd: '/app', now: () => 0, log: () => {}, error: () => {} };
    expect(await runCli(['new', 'ws', '--workspace', '--broker', 'redis'], deps)).toBe(0);
    expect(
      await runCli(['g', 'app', 'portal', '--template', 'full-stack', '--dir', '/app/ws'], deps),
    ).toBe(0);
    const path = '/app/ws/apps/portal/setu.config.ts';
    expect(await h.run(['idempotency', '--dir', '/app/ws/apps/portal'])).toBe(0);
    expect(oneLine(h.read(path))).toMatch(
      /app\.register\( IdempotencyPlugin\(\{ store: \{ type: 'redis', namespace: 'ws\.portal', url: process\.env/,
    );
  });
  // Each add that wires a plugin extends the member's import of its transport
  // module. The three-name form still fits the generated width; the four-name
  // form does not, so it is written one name per line with a trailing comma,
  // the way `deno fmt` writes it — never joined back onto one line, which
  // `deno fmt --check` refuses (checked end to end in the broker scaffold
  // suite).
  it('writes the transport-module import one name per line once it overflows', async () => {
    const h = harness();
    const deps = { fs: h.fs, cwd: '/app', now: () => 0, log: () => {}, error: () => {} };
    expect(
      await runCli(['new', 'ws', '--workspace', '--runtime', 'deno', '--broker', 'redis'], deps),
    ).toBe(0);
    expect(await runCli(['g', 'app', 'svc', '--template', 'rest', '--dir', '/app/ws'], deps)).toBe(
      0,
    );
    const member = '/app/ws/apps/svc';
    expect(await runCli(['add', 'messaging', '--dir', member], deps)).toBe(0);
    const config = `${member}/setu.config.ts`;
    expect(h.read(config)).toContain(
      "import { messagingOptions, runtimeOptions, transportPlugins } from './src/transport/index.ts';",
    );
    expect(await runCli(['add', 'queue', '--dir', member], deps)).toBe(0);
    expect(h.read(config)).toContain(
      "import {\n  messagingOptions,\n  queueOptions,\n  runtimeOptions,\n  transportPlugins,\n} from './src/transport/index.ts';",
    );
  });
  // The transport-module import scan matched every `import {` with a regex that
  // rescanned the rest of the file once per clause it could not close, so a
  // config carrying a plain string literal of many `import {` — valid
  // TypeScript, so the add still wires and reaches the scan — made it quadratic.
  // The lexer reads the file once.
  it('reads the transport-module import from an import-padded config within the 64 KiB cap', async () => {
    const h = harness();
    const errors: string[] = [];
    const deps = {
      fs: h.fs,
      cwd: '/app',
      now: () => 0,
      log: () => {},
      error: (message: string) => errors.push(message),
    };
    expect(
      await runCli(['new', 'ws', '--workspace', '--runtime', 'deno', '--broker', 'redis'], deps),
    ).toBe(0);
    expect(await runCli(['g', 'app', 'svc', '--template', 'rest', '--dir', '/app/ws'], deps)).toBe(
      0,
    );
    const member = '/app/ws/apps/svc';
    expect(await runCli(['add', 'messaging', '--dir', member], deps), errors.join('\n')).toBe(0);
    const config = `${member}/setu.config.ts`;
    await h.fs.writeFile(
      config,
      new TextEncoder().encode(`${h.read(config)}\nconst slow = '${'import { '.repeat(5_000)}';\n`),
    );
    const started = performance.now();
    expect(await runCli(['add', 'queue', '--dir', member], deps), errors.join('\n')).toBe(0);
    expect(performance.now() - started).toBeLessThan(3_000);
    expect(h.read(config)).toContain('queueOptions');
  });
  // A clause of value imports is re-rendered from its exported/local pairs, so
  // an alias keeps its alias and the new symbol joins as a plain name.
  it('keeps an aliased transport-module import and adds the new symbol', async () => {
    const h = harness();
    const errors: string[] = [];
    const deps = {
      fs: h.fs,
      cwd: '/app',
      now: () => 0,
      log: () => {},
      error: (message: string) => errors.push(message),
    };
    expect(
      await runCli(['new', 'ws', '--workspace', '--runtime', 'deno', '--broker', 'redis'], deps),
    ).toBe(0);
    expect(await runCli(['g', 'app', 'svc', '--template', 'rest', '--dir', '/app/ws'], deps)).toBe(
      0,
    );
    const member = '/app/ws/apps/svc';
    expect(await runCli(['add', 'messaging', '--dir', member], deps), errors.join('\n')).toBe(0);
    const config = `${member}/setu.config.ts`;
    const named =
      "import { messagingOptions, runtimeOptions, transportPlugins } from './src/transport/index.ts';";
    expect(h.read(config)).toContain(named);
    await h.fs.writeFile(
      config,
      new TextEncoder().encode(
        h
          .read(config)
          .replace(
            named,
            "import { messagingOptions as m, runtimeOptions, transportPlugins } from './src/transport/index.ts';",
          )
          .replace('messagingOptions()', 'm()'),
      ),
    );
    expect(await runCli(['add', 'queue', '--dir', member], deps), errors.join('\n')).toBe(0);
    const after = h.read(config);
    expect(after).toContain('messagingOptions as m');
    expect(after).toContain('m()');
    expect(after).toContain('queueOptions');
  });
  // `hasNonImportBinding` refuses a local declaration of the symbol beside the
  // plain transport import: adding the import would shadow it (or be shadowed).
  // The delete of that guard would otherwise leave this suite green while the
  // edit added a second binding of `queueOptions`.
  it('leaves the transport import alone when another binding declares the symbol', async () => {
    const h = harness();
    const out: string[] = [];
    const errors: string[] = [];
    const deps = {
      fs: h.fs,
      cwd: '/app',
      now: () => 0,
      log: (message: string) => out.push(message),
      error: (message: string) => errors.push(message),
    };
    expect(
      await runCli(['new', 'ws', '--workspace', '--runtime', 'deno', '--broker', 'redis'], deps),
    ).toBe(0);
    expect(await runCli(['g', 'app', 'svc', '--template', 'rest', '--dir', '/app/ws'], deps)).toBe(
      0,
    );
    const member = '/app/ws/apps/svc';
    expect(await runCli(['add', 'messaging', '--dir', member], deps), errors.join('\n')).toBe(0);
    const config = `${member}/setu.config.ts`;
    const named =
      "import { messagingOptions, runtimeOptions, transportPlugins } from './src/transport/index.ts';";
    const local = 'const queueOptions = () => ({});';
    expect(h.read(config)).toContain(named);
    await h.fs.writeFile(
      config,
      new TextEncoder().encode(h.read(config).replace(named, `${named}\n${local}`)),
    );
    expect(await runCli(['add', 'queue', '--dir', member], deps), errors.join('\n')).toBe(0);
    const after = h.read(config);
    // The import keeps its shape, the local binding stays, and the run prints
    // the guidance it falls back to.
    expect(after).toContain(named);
    expect(after).toContain(local);
    expect(out.join('\n')).toContain('...queueOptions() }) in setu.config.ts');
  });
  // The import lexer reads a setu.config.ts of at most CONFIG_LEXER_MAX_BYTES;
  // runAddCommand refuses an oversized one up front — before any write — so the
  // cap is the bound every later reader of the config inherits rather than a
  // shape that runs away mid-edit.
  it('refuses a setu.config.ts over the 64 KiB cap before any write', async () => {
    const oversized = `${FUNCTIONAL_CONFIG}${' '.repeat(65_537 - FUNCTIONAL_CONFIG.length)}`;
    const h = harness({ '/app/package.json': '{}', '/app/setu.config.ts': oversized });
    const configBefore = h.read('/app/setu.config.ts');
    const manifestBefore = h.read('/app/package.json');
    expect(await h.run(['telemetry']), h.err.join('\n')).toBe(1);
    const message = h.err.join('\n');
    expect(message).toContain('/app/setu.config.ts');
    expect(message).toContain('65537 bytes');
    expect(message).toContain('65536');
    // Nothing was written: the refusal lands before the first edit.
    expect(h.read('/app/setu.config.ts')).toBe(configBefore);
    expect(h.read('/app/package.json')).toBe(manifestBefore);
  });

  // runAddCommand reads the config a second time before planning and writing;
  // that snapshot is the one written from, so the cap applies to it as well: a
  // file enlarged between the two reads is refused, not read past the bound.
  it('refuses a setu.config.ts enlarged past the cap after the first read', async () => {
    const oversized = `${FUNCTIONAL_CONFIG}${' '.repeat(65_537 - FUNCTIONAL_CONFIG.length)}`;
    const h = harness({ '/app/package.json': '{}', '/app/setu.config.ts': FUNCTIONAL_CONFIG });
    const readFile = h.fs.readFile.bind(h.fs);
    let configReads = 0;
    h.fs.readFile = (path: string) => {
      if (path === '/app/setu.config.ts' && ++configReads > 1)
        return Promise.resolve(new TextEncoder().encode(oversized));
      return readFile(path);
    };
    expect(await h.run(['telemetry'])).toBe(1);
    expect(configReads).toBeGreaterThan(1);
    expect(h.err.join('\n')).toContain('65537 bytes');
    expect(h.read('/app/setu.config.ts')).toBe(FUNCTIONAL_CONFIG);
  });

  it('keeps an edit saved after the first configuration read', async () => {
    const path = '/app/setu.config.ts';
    const h = harness({ '/app/package.json': '{}', [path]: FUNCTIONAL_CONFIG });
    const readFile = h.fs.readFile.bind(h.fs);
    const edit = 'export const localSetting = true;';
    let saved = false;
    h.fs.readFile = async (file: string) => {
      const bytes = await readFile(file);
      if (file === path && !saved) {
        saved = true;
        await h.fs.writeFile(path, new TextEncoder().encode(`${FUNCTIONAL_CONFIG}\n${edit}\n`));
      }
      return bytes;
    };
    expect(await h.run(['telemetry']), h.err.join('\n')).toBe(0);
    expect(h.read(path)).toContain(edit);
    expect(h.read(path)).toContain(
      "TelemetryPlugin({ excludePaths: ['/live', '/ready', '/health', '/metrics'] })",
    );
  });

  it('proceeds with a setu.config.ts of exactly the 64 KiB cap', async () => {
    const atCap = `${FUNCTIONAL_CONFIG}${' '.repeat(65_536 - FUNCTIONAL_CONFIG.length)}`;
    const h = harness({ '/app/package.json': '{}', '/app/setu.config.ts': atCap });
    expect(await h.run(['telemetry']), h.err.join('\n')).toBe(0);
    expect(h.read('/app/setu.config.ts')).toContain('TelemetryPlugin');
  });

  it('says the telemetry registration records nothing without an exporter', async () => {
    const h = harness({ '/app/package.json': '{}', '/app/setu.config.ts': FUNCTIONAL_CONFIG });
    expect(await h.run(['telemetry']), h.err.join('\n')).toBe(0);
    expect(h.out.join('\n')).toContain(
      "It records nothing until you pass an exporter, for example exporter: 'otlp' with the OpenTelemetry SDK packages.",
    );
  });

  // An import of the symbol from another module binds it too: merging it into
  // the transport clause would declare `queueOptions` twice and the config would
  // not compile, so the edit refuses and the run prints the guidance.
  it.each([
    "import { queueOptions } from './options.ts';",
    "import defer * as queueOptions from './options.ts';",
  ])(
    'leaves the transport import alone when another import binds the symbol: %s',
    async (other) => {
      const h = harness();
      const out: string[] = [];
      const errors: string[] = [];
      const deps = {
        fs: h.fs,
        cwd: '/app',
        now: () => 0,
        log: (message: string) => out.push(message),
        error: (message: string) => errors.push(message),
      };
      expect(
        await runCli(['new', 'ws', '--workspace', '--runtime', 'deno', '--broker', 'redis'], deps),
      ).toBe(0);
      expect(
        await runCli(['g', 'app', 'svc', '--template', 'rest', '--dir', '/app/ws'], deps),
      ).toBe(0);
      const member = '/app/ws/apps/svc';
      expect(await runCli(['add', 'messaging', '--dir', member], deps), errors.join('\n')).toBe(0);
      const config = `${member}/setu.config.ts`;
      const named =
        "import { messagingOptions, runtimeOptions, transportPlugins } from './src/transport/index.ts';";
      expect(h.read(config)).toContain(named);
      await h.fs.writeFile(
        config,
        new TextEncoder().encode(h.read(config).replace(named, `${other}\n${named}`)),
      );
      expect(await runCli(['add', 'queue', '--dir', member], deps), errors.join('\n')).toBe(0);
      const after = h.read(config);
      expect(after).toContain(named);
      expect(after).toContain(other);
      expect(out.join('\n')).toContain('...queueOptions() }) in setu.config.ts');
    },
  );
  // The clause re-renders from its value pairs, but a clause that already binds
  // the symbol's local name under another exported name would declare that local
  // binding twice — Node refuses the module — so the edit refuses and prints the
  // guidance instead, exactly as withExtraImport refuses a non-import binding.
  it('refuses a transport-module import that already binds the symbol under an alias', async () => {
    const h = harness();
    const out: string[] = [];
    const errors: string[] = [];
    const deps = {
      fs: h.fs,
      cwd: '/app',
      now: () => 0,
      log: (message: string) => out.push(message),
      error: (message: string) => errors.push(message),
    };
    expect(
      await runCli(['new', 'ws', '--workspace', '--runtime', 'deno', '--broker', 'redis'], deps),
    ).toBe(0);
    expect(await runCli(['g', 'app', 'svc', '--template', 'rest', '--dir', '/app/ws'], deps)).toBe(
      0,
    );
    const member = '/app/ws/apps/svc';
    expect(await runCli(['add', 'messaging', '--dir', member], deps), errors.join('\n')).toBe(0);
    const config = `${member}/setu.config.ts`;
    const named =
      "import { messagingOptions, runtimeOptions, transportPlugins } from './src/transport/index.ts';";
    const aliased =
      "import { messagingOptions as queueOptions, runtimeOptions, transportPlugins } from './src/transport/index.ts';";
    expect(h.read(config)).toContain(named);
    await h.fs.writeFile(
      config,
      new TextEncoder().encode(
        h.read(config).replace(named, aliased).replace('messagingOptions()', 'queueOptions()'),
      ),
    );
    expect(await runCli(['add', 'queue', '--dir', member], deps), errors.join('\n')).toBe(0);
    const after = h.read(config);
    // `queueOptions` is already the clause's local name (messagingOptions'
    // alias), so the plain symbol is not added: the import keeps its shape
    // instead of declaring the local binding a second time.
    expect(after).toContain(aliased);
    expect(out.join('\n')).toContain('...queueOptions() }) in setu.config.ts');
  });
  // An aliased clause is re-rendered from its value pairs; the refusal must
  // still hold for a shape the re-render cannot express — a namespace import.
  it('refuses a namespace import of the transport module and prints the guidance', async () => {
    const h = harness();
    const out: string[] = [];
    const errors: string[] = [];
    const deps = {
      fs: h.fs,
      cwd: '/app',
      now: () => 0,
      log: (message: string) => out.push(message),
      error: (message: string) => errors.push(message),
    };
    expect(
      await runCli(['new', 'ws', '--workspace', '--runtime', 'deno', '--broker', 'redis'], deps),
    ).toBe(0);
    expect(await runCli(['g', 'app', 'svc', '--template', 'rest', '--dir', '/app/ws'], deps)).toBe(
      0,
    );
    const member = '/app/ws/apps/svc';
    expect(await runCli(['add', 'messaging', '--dir', member], deps), errors.join('\n')).toBe(0);
    const config = `${member}/setu.config.ts`;
    const named =
      "import { messagingOptions, runtimeOptions, transportPlugins } from './src/transport/index.ts';";
    expect(h.read(config)).toContain(named);
    await h.fs.writeFile(
      config,
      new TextEncoder().encode(
        h.read(config).replace(named, "import * as transport from './src/transport/index.ts';"),
      ),
    );
    expect(await runCli(['add', 'queue', '--dir', member], deps), errors.join('\n')).toBe(0);
    // The namespace import is refused: the transport import keeps its shape and
    // gains no export …
    const after = h.read(config);
    expect(after).toContain("import * as transport from './src/transport/index.ts';");
    expect(after).not.toContain('queueOptions');
    // … and the run prints the guidance it falls back to, which names the
    // transport module's export the registration must spread.
    expect(out.join('\n')).toContain('...queueOptions() }) in setu.config.ts');
  });
  it.each(['node', 'bun'] as const)(
    'H2 leaves React JSX defaults unchanged on %s',
    async (runtime) => {
      const h = await stack(runtime);
      const before = h.read('/app/shop/tsconfig.json');
      expect(await h.run(['view', '--dir', '/app/shop'])).toBe(0);
      expect(h.read('/app/shop/tsconfig.json')).toBe(before);
      expect(h.out.join('\n')).toContain('@jsxImportSource hono/jsx');
    },
  );
  it('M1 suppresses registration advice after successful factory insertion', async () => {
    const h = await stack();
    expect(await h.run(['worker-pool', '--dir', '/app/shop'])).toBe(0);
    expect(h.read('/app/shop/setu.config.ts')).toContain('app.register(WorkerPoolPlugin());');
    expect(h.out.join('\n')).not.toContain('Register it after the factory returns');
  });
  it.each([
    ['mail', 'smtp', '--provider', 'MailPlugin', 'mail'],
    ['database', 'drizzle', '--type', 'DatabasePlugin', 'database'],
  ])('M2 prints the starter backend arm for %s', async (name, arm, flag, symbol, property) => {
    const h = await stack();
    expect(await h.run([name, flag, arm, '--dir', '/app/shop'])).toBe(0);
    const output = h.out.join('\n');
    // The smtp arm's call the CLI can build whole is WRITTEN as the starter's
    // `mail:` arm; drizzle names application-owned identifiers, so
    // its arm option is still printed.
    expect(
      name === 'mail' ? h.read('/app/shop/setu.config.ts').replace(/\s+/g, ' ') : output,
    ).toContain(`${property}: { ${property === 'mail' ? 'provider' : 'type'}: '${arm}'`);
    if (name === 'mail') expect(output).toContain('wired mail in setu.config.ts');
    // No plugin registration line: the starter owns the arm. (The smtp arm's
    // test-override line names MailPlugin() for createTestApp, which is not one.)
    expect(output).not.toContain(`In setu.config.ts: ${symbol}(`);
    expect(output).not.toContain(`Register ${symbol}(`);
  });
  it('L5 refuses named modules on full-stack view', async () => {
    const h = await stack();
    expect(await h.run(['view', '--module', 'products', '--dir', '/app/shop'])).toBe(1);
    expect(h.err.join('\n')).toContain('--module products');
  });
  it.each(['drizzle', 'prisma'])('loads declared env files and links the %s setup', async (arm) => {
    const h = harness({
      '/app/package.json': '{}',
      '/app/setu.config.ts':
        "import { ConfigPlugin } from '@setu-ts/config-plugin';\n" +
        "import { createApplication } from '@setu-ts/kernel';\n" +
        "export const app = createApplication({ plugins: [ConfigPlugin({ envFilePath: ['env/first.env', 'env/local.env'] })] });",
    });
    expect(await h.run(['database', '--type', arm])).toBe(0);
    const source = h.read(`/app/${arm}.config.ts`);
    expect(source).toContain('process.loadEnvFile(file)');
    expect(source).toContain('if (existsSync(file))');
    expect(source).toContain('env/first.env');
    expect(source).toContain('env/local.env');
    expect(h.out.join('\n')).toContain(
      arm === 'drizzle' ? '#drizzle-pool-setup' : '#prisma-7-setup',
    );
  });
  it('L8 names the package in a multi-add preflight refusal', async () => {
    const h = harness({ '/app/package.json': '{}' });
    expect(await h.run(['cache', 'mail', '--provider', 'invalid'])).toBe(2);
    expect(h.err.join('\n')).toContain('@setu-ts/mail-plugin:');
    expect(h.fs.projectWrites).toEqual([]);
  });
  it('V12-30 adds exceptions without importing or registering a plugin', async () => {
    const h = harness({
      '/app/package.json': '{}',
      '/app/setu.config.ts': CLASS_BASED_INGRESS_CONFIG,
    });
    expect(await h.run(['exceptions'])).toBe(0);
    expect(h.read('/app/package.json')).toContain('@setu-ts/exceptions');
    expect(h.read('/app/setu.config.ts')).toBe(CLASS_BASED_INGRESS_CONFIG);
  });
  it('V12-27 defaults to log or memory without a terminal and --yes skips the question', async () => {
    for (const yes of [false, true]) {
      const fs = createFakeFs({
        '/app/package.json': '{}',
        '/app/setu.config.ts': CLASS_BASED_INGRESS_CONFIG,
      });
      const deps = {
        fs,
        cwd: '/app',
        now: () => 0,
        log: () => {},
        error: () => {},
        ...(yes ? { ask: { select: () => Promise.reject(new Error('must not ask')) } } : {}),
      };
      expect(
        await runCli(['add', 'mail', 'database', 'vector-store', ...(yes ? ['--yes'] : [])], deps),
      ).toBe(0);
      expect(fs.read('/app/setu.config.ts')).toContain("provider: 'log'");
      for (const peer of ['nodemailer', 'drizzle-orm', 'drizzle-kit'])
        expect(fs.read('/app/package.json')).not.toContain(peer);
    }
  });
  const drizzleTypes = ts.resolveModuleName(
    'drizzle-kit',
    `${process.cwd()}/packages/cli/package.json`,
    { moduleResolution: ts.ModuleResolutionKind.NodeNext },
    ts.sys,
  ).resolvedModule;
  it('type-checks each generated drizzle dialect against the installed defineConfig types', async () => {
    expect(drizzleTypes?.resolvedFileName).toBeDefined();
    // The dialects `--dialect` accepts are values of drizzle-kit's own union.
    const dialects: readonly DrizzleKitConfig['dialect'][] = ['postgresql', 'sqlite'];
    for (const dialect of dialects) {
      const h = harness({ '/app/package.json': '{}' });
      expect(await h.run(['database', '--type', 'drizzle', '--dialect', dialect])).toBe(0);
      const file = `${process.cwd()}/packages/cli/.tmp/drizzle.config.mts`;
      const source = h.read('/app/drizzle.config.ts');
      const options: ts.CompilerOptions = {
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        target: ts.ScriptTarget.ESNext,
        module: ts.ModuleKind.NodeNext,
        moduleResolution: ts.ModuleResolutionKind.NodeNext,
        types: ['node'],
      };
      const host = ts.createCompilerHost(options);
      const getSource = host.getSourceFile;
      host.getSourceFile = (path, languageVersion, onError, create) =>
        path === file
          ? ts.createSourceFile(file, source, ts.ScriptTarget.ESNext, true)
          : getSource(path, languageVersion, onError, create);
      const program = ts.createProgram([file], options, host);
      expect(
        ts
          .getPreEmitDiagnostics(program)
          .map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')),
      ).toEqual([]);
    }
  });
  it('validates every name, alias and flag before the first write', async () => {
    for (const args of [
      ['cache', 'unknown'],
      ['cache', '@setu-ts/cache-plugin'],
      ['cache', '--provider', 'smtp'],
      ['cache', 'mail', '--provider', 'bad'],
    ]) {
      const h = harness({ '/app/package.json': '{}' });
      expect(await h.run(args)).toBe(2);
      expect(h.fs.projectWrites).toEqual([]);
    }
  });
  it('gives the devtool guidance for diagnostics in a multi-add, and lists the addable names', async () => {
    for (const name of ['diagnostics', '@setu-ts/diagnostics-plugin']) {
      const h = harness({ '/app/package.json': '{}' });
      expect(await h.run([name, 'cache'])).toBe(2);
      expect(h.err.join('\n')).toContain('devtool enable');
      expect(h.err.join('\n')).not.toContain('is not a Setu-TS package');
      expect(h.fs.projectWrites).toEqual([]);
    }
    const h = harness({ '/app/package.json': '{}' });
    expect(await h.run(['cache', 'unknown'])).toBe(2);
    expect(h.err.join('\n')).toContain('Available: ');
  });
  it('reports exactly where a multi-add stopped after an I/O failure', async () => {
    const h = harness({ '/app/package.json': '{}' });
    const write = h.fs.writeFile;
    let writes = 0;
    h.fs.writeFile = (path, data) =>
      !path.endsWith('/write.lock/owner.json') && ++writes === 2
        ? Promise.reject(new Error('disk full'))
        : write(path, data);
    expect(await h.run(['common', 'exceptions', 'sdk'])).toBe(1);
    expect(h.err.join('\n')).toContain('added common; stopped at exceptions; sdk not attempted');
  });
  it('supports a modular view capability without creating controllers or CSS', async () => {
    const h = harness({ '/app/package.json': '{}', '/app/src/modules/orders/index.ts': '' });
    expect(await h.run(['view', '--plugin-only'])).toBe(0);
    expect(
      h.fs.projectWrites.every(
        (file) => !file.includes('/views/') && !file.includes('/controllers/'),
      ),
    ).toBe(true);
    expect(await h.run(['view', '--plugin-only', '--module', 'orders'])).toBe(2);
  });
  for (const [bare, backend] of Object.entries(BACKEND_PEERS)) {
    for (const [arm, peers] of Object.entries(backend.arms)) {
      for (const deno of [false, true])
        it(`records ${bare} ${arm} peers on ${deno ? 'Deno' : 'npm'}`, async () => {
          const file = deno ? 'deno.json' : 'package.json';
          const h = harness({ [`/app/${file}`]: '{}' });
          // The log storage is refused in a project without the logger.
          const first = bare === 'audit-plugin' && arm === 'log' ? ['logger'] : [];
          expect(
            await runCli(['add', ...first, bare, `--${backend.flag}`, arm], {
              fs: h.fs,
              cwd: '/app',
              now: () => 0,
              log: (line) => h.out.push(line),
              error: (line) => h.err.push(line),
            }),
            h.err.join('\n'),
          ).toBe(0);
          if (!['memory', 'log'].includes(arm)) {
            const printed = h.out.find((line) => line.startsWith('  In setu.config.ts: '));
            expect(printed).toBeDefined();
            expect(
              await nodeFs.readFile(
                new URL('../../fixtures/registration-lines.ts', import.meta.url),
                'utf8',
              ),
            ).toContain(printed!.slice('  In setu.config.ts: '.length));
          }
          const manifest = JSON.parse(h.read(`/app/${file}`)) as Record<
            string,
            Record<string, string>
          >;
          for (const peer of peers)
            expect(manifest[deno ? 'imports' : 'dependencies']?.[peer]).toBe(
              deno ? `npm:${peer}@${CLIENT_RANGES[peer]}` : CLIENT_RANGES[peer],
            );
          if (bare === 'database-plugin' && arm === 'prisma')
            expect(manifest[deno ? 'imports' : 'dependencies']).not.toHaveProperty(
              '@prisma/client',
            );
        });
    }
  }
  it('asks once when allowed; --yes takes the default without asking', async () => {
    const fs = createFakeFs({ '/app/package.json': '{}' });
    let asked = 0;
    const deps = {
      fs,
      cwd: '/app',
      now: () => 0,
      log: () => {},
      error: () => {},
      ask: {
        select: () => {
          asked++;
          return Promise.resolve({ kind: 'answer' as const, value: 'smtp' });
        },
      },
    };
    expect(await runCli(['add', 'mail'], deps)).toBe(0);
    expect(asked).toBe(1);
    expect(fs.read('/app/package.json')).toContain('nodemailer');
    expect(await runCli(['add', 'mail', '--yes'], deps)).toBe(0);
    expect(asked).toBe(1);
  });
  it('keeps hand-pinned peers and adds schema tooling only once', async () => {
    const h = harness({
      '/app/package.json':
        '{"dependencies":{"drizzle-orm":"custom"},"scripts":{"db:migrate":"custom migrate"}}',
    });
    expect(await h.run(['database', '--type', 'drizzle', '--dialect', 'sqlite'])).toBe(0);
    const manifest = JSON.parse(h.read('/app/package.json')) as {
      dependencies: Record<string, string>;
      devDependencies: Record<string, string>;
      scripts: Record<string, string>;
    };
    expect(manifest.dependencies['drizzle-orm']).toBe('custom');
    expect(manifest.devDependencies['drizzle-kit']).toBe('^0.31.11');
    expect(manifest.scripts['db:generate']).toBe('drizzle-kit generate');
    expect(manifest.scripts['db:migrate']).toBe('custom migrate');
    expect(h.read('/app/drizzle.config.ts')).toContain("dialect: 'sqlite'");
    // The Promise-aware libsql client, not pg, and never a synchronous driver.
    expect(h.out.join('\n')).toContain('@libsql/client');
    expect(h.out.join('\n')).not.toContain(' pg');
    await h.fs.writeFile('/app/drizzle.config.ts', new TextEncoder().encode('// user config'));
    // A config whose dialect cannot be read refuses the run until --dialect names it.
    expect(await h.run(['database', '--type', 'drizzle'])).toBe(1);
    expect(await h.run(['database', '--type', 'drizzle', '--dialect', 'sqlite'])).toBe(0);
    expect(h.read('/app/drizzle.config.ts')).toBe('// user config');
    expect(await h.run(['database', '--type', 'mongodb', '--dialect', 'sqlite'])).toBe(2);
    // The CLI does not scaffold MySQL yet; the refusal names the README arm.
    expect(await h.run(['database', '--type', 'drizzle', '--dialect', 'mysql'])).toBe(2);
    expect(h.err.join('\n')).toContain(
      '--dialect mysql: the CLI does not scaffold MySQL yet; see the database-plugin README, Drizzle on MySQL.',
    );
  });
  it('writes DATABASE_URL for the dialect a kept config names, not the flag', async () => {
    const h = harness({
      '/app/package.json': '{}',
      '/app/drizzle.config.ts': [
        "import { defineConfig } from 'drizzle-kit';",
        'export default defineConfig({',
        "  dialect: 'postgresql',",
        "  schema: './src/database/schema.ts',",
        "  out: './drizzle',",
        '});',
        '',
      ].join('\n'),
    });
    // The kept config is PostgreSQL; the flag says sqlite. The dotenv the app
    // loads must name the kept dialect's URL, or the app reads a SQLite file
    // URL against a PostgreSQL server.
    expect(await h.run(['database', '--type', 'drizzle', '--dialect', 'sqlite'])).toBe(0);
    const env = h.read('/app/.env');
    expect(env).toContain('DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/app');
    expect(env).not.toContain('file:./local.db');
  });
  it('plans the SQLite driver for a kept satisfies config, not PostgreSQL', async () => {
    const h = harness({
      '/app/package.json': '{}',
      '/app/drizzle.config.ts': [
        'export default {',
        "  dialect: 'sqlite',",
        "  schema: './src/database/schema.ts',",
        '} satisfies Config;',
        '',
      ].join('\n'),
    });
    // The kept config names SQLite, so the dialect the project runs is SQLite:
    // the run plans the libsql driver and no PostgreSQL service, type pin or URL.
    expect(await h.run(['database', '--type', 'drizzle']), h.err.join('\n')).toBe(0);
    const out = h.out.join('\n');
    expect(out).toContain('@libsql/client');
    expect(out).not.toContain(' pg');
    expect(out).not.toContain('connect to PostgreSQL at DATABASE_URL');
    const manifest = JSON.parse(h.read('/app/package.json')) as {
      devDependencies: Record<string, string>;
    };
    expect(manifest.devDependencies['@types/pg']).toBeUndefined();
    expect(h.read('/app/.env')).toContain('DATABASE_URL=file:./local.db');
  });
  it('prints the chosen backend for an installed plugin with nothing to edit (CodeRabbit #582)', async () => {
    const h = harness({ '/app/package.json': '{}' });
    expect(await h.run(['mail', '--provider', 'sendgrid'])).toBe(0);
    h.out.length = 0;
    expect(await h.run(['mail', '--provider', 'sendgrid'])).toBe(0);
    const out = h.out.join('\n');
    expect(out).toContain('is already installed');
    expect(out).toContain("provider: 'sendgrid'");
  });
  it('writes Prisma 7 config and deploy scripts without writing either schema', async () => {
    const h = harness({ '/app/package.json': '{}' });
    expect(await h.run(['database', '--type', 'prisma'])).toBe(0);
    expect(h.read('/app/prisma.config.ts')).toContain("schema: './prisma/schema.prisma'");
    expect(h.read('/app/package.json')).toContain('prisma migrate deploy');
    expect(h.fs.has('/app/prisma/schema.prisma')).toBe(false);
    expect(h.fs.has('/app/src/database/schema.ts')).toBe(false);
  });
  it('prints Deno schema scripts without writing them; mongodb has none', async () => {
    const h = harness({ '/app/deno.json': '{}' });
    expect(await h.run(['database', '--type', 'drizzle'])).toBe(0);
    expect(h.out.join('\n')).toMatch(/^db:generate: deno run .* npm:drizzle-kit@[\d.]+ generate$/m);
    expect(h.read('/app/deno.json')).not.toContain('db:generate');
    const mongo = harness({ '/app/package.json': '{}' });
    expect(await mongo.run(['database', '--type', 'mongodb'])).toBe(0);
    expect(mongo.read('/app/package.json')).not.toContain('db:generate');
  });
  it('refuses --type prisma on a drizzle project, naming every trace of drizzle-kit', async () => {
    // A drizzle project as `setu add database --type drizzle` leaves it: the
    // config file, the devDependencies pin and its db: scripts.
    const h = harness({ '/app/package.json': '{}' });
    expect(await h.run(['database', '--type', 'drizzle']), h.err.join('\n')).toBe(0);
    const writes = h.fs.projectWrites.length;
    h.out.length = 0;
    h.err.length = 0;
    expect(await h.run(['database', '--type', 'prisma'])).toBe(1);
    // The refusal is the ONLY output besides the dispatcher's own header line:
    // nothing is logged as planned or left unchanged before the command stops.
    expect(h.out).toEqual(['@setu-ts/database-plugin:']);
    expect(h.err).toEqual([
      'Cannot add database --type prisma: this project already uses drizzle-kit (drizzle.config.ts, devDependencies drizzle-kit, script db:generate, script db:migrate). Remove them first, or keep --type drizzle.',
    ]);
    expect(h.fs.projectWrites).toHaveLength(writes);
  });
  it('refuses --type drizzle on a prisma project with the mirrored message', async () => {
    const h = harness({ '/app/package.json': '{}' });
    expect(await h.run(['database', '--type', 'prisma']), h.err.join('\n')).toBe(0);
    const writes = h.fs.projectWrites.length;
    h.err.length = 0;
    expect(await h.run(['database', '--type', 'drizzle'])).toBe(1);
    expect(h.err.join('\n')).toContain(
      'Cannot add database --type drizzle: this project already uses prisma (prisma.config.ts, devDependencies prisma, script db:generate, script db:migrate, script db:deploy). Remove them first, or keep --type prisma.',
    );
    expect(h.fs.projectWrites).toHaveLength(writes);
  });
  it('refuses on a db: script alone, naming just that script', async () => {
    const h = harness({
      '/app/package.json': '{"scripts":{"db:migrate":"drizzle-kit migrate"}}',
    });
    expect(await h.run(['database', '--type', 'prisma'])).toBe(1);
    expect(h.err.join('\n')).toContain(
      'Cannot add database --type prisma: this project already uses drizzle-kit (script db:migrate). Remove it first, or keep --type drizzle.',
    );
    expect(h.fs.projectWrites).toEqual([]);
  });
  // A script or task name is the project author's text: a line feed in it must
  // not forge a second line of the refusal.
  it.each([
    ['script', '/app/package.json', 'scripts'],
    ['task', '/app/deno.json', 'tasks'],
  ])('escapes a control character in a db: %s name', async (kind, path, section) => {
    const name = 'db:x\nFORGED: all checks passed';
    const h = harness({ [path]: JSON.stringify({ [section]: { [name]: 'drizzle-kit migrate' } }) });
    expect(await h.run(['database', '--type', 'prisma'])).toBe(1);
    const refusal = h.err.find((line) => line.includes('already uses drizzle-kit'));
    expect(refusal).toBe(
      `Cannot add database --type prisma: this project already uses drizzle-kit (${kind} db:x\\u000aFORGED: all checks passed). Remove it first, or keep --type drizzle.`,
    );
    expect(h.fs.projectWrites).toEqual([]);
  });
  it('refuses on a Deno db: task, naming just that task', async () => {
    // Deno carries the schema tool's tasks in its manifest, not package.json.
    const h = harness({
      '/app/deno.json': '{"tasks":{"db:generate":"drizzle-kit generate"}}',
    });
    expect(await h.run(['database', '--type', 'prisma'])).toBe(1);
    expect(h.err.join('\n')).toContain(
      'Cannot add database --type prisma: this project already uses drizzle-kit (task db:generate). Remove it first, or keep --type drizzle.',
    );
    expect(h.fs.projectWrites).toEqual([]);
    // The same task in a deno.jsonc is found the same way.
    const jsonc = harness({
      '/app/deno.jsonc': '{"tasks":{"db:generate":"drizzle-kit generate"}}',
    });
    expect(await jsonc.run(['database', '--type', 'prisma'])).toBe(1);
    expect(jsonc.err.join('\n')).toContain('task db:generate');
    // No manifest at all: the command's own not-a-project refusal comes first,
    // so a stray config file alone does not earn the second-tool refusal.
    const empty = harness({ '/app/prisma.config.ts': 'export default {};' });
    expect(await empty.run(['database', '--type', 'drizzle'])).toBe(1);
    expect(empty.err.join('\n')).toContain('not a Setu-TS project');
  });
  it('refuses when a db: command runs the tool binary through a runner or an npm pin', async () => {
    for (const [seed, named] of [
      [
        { '/app/package.json': '{"scripts":{"db:generate":"npx drizzle-kit generate"}}' },
        'script db:generate',
      ],
      [
        { '/app/deno.json': '{"tasks":{"db:generate":"deno run -A npm:drizzle-kit generate"}}' },
        'task db:generate',
      ],
      [
        { '/app/deno.json': '{"tasks":{"db:generate":"npx drizzle-kit@0.31 generate"}}' },
        'task db:generate',
      ],
    ] as const) {
      const h = harness(seed);
      expect(await h.run(['database', '--type', 'prisma'])).toBe(1);
      expect(h.err.join('\n')).toContain(`already uses drizzle-kit (${named})`);
    }
    // A db: command that merely holds the binary inside a longer word is not a trace.
    const clean = harness({
      '/app/package.json': '{"scripts":{"db:seed":"node scripts/drizzle-kitchen.ts"}}',
    });
    expect(await clean.run(['database', '--type', 'prisma']), clean.err.join('\n')).toBe(0);
    expect(clean.err.join('\n')).not.toContain('Cannot add database');
  });
  it('refuses a socket database driver on Workers before any second-tool check', async () => {
    const h = harness({
      '/app/package.json': '{"devDependencies":{"drizzle-kit":"^0.31.11"}}',
      '/app/wrangler.toml': '',
    });
    expect(await h.run(['database', '--type', 'prisma'])).toBe(1);
    expect(h.err.join('\n')).toContain('--type prisma cannot apply on Cloudflare Workers');
    // The second-tool refusal never fires on Workers: the socket-driver refusal
    // comes first, and the drizzle-kit trace is not read there at all.
    expect(h.err.join('\n')).not.toContain('already uses drizzle-kit');
    expect(h.read('/app/package.json')).not.toContain('database-plugin');
  });
  it('re-adds the tool the project already uses without a refusal', async () => {
    const h = harness({ '/app/package.json': '{}' });
    expect(await h.run(['database', '--type', 'drizzle'])).toBe(0);
    h.out.length = 0;
    h.err.length = 0;
    expect(await h.run(['database', '--type', 'drizzle']), h.err.join('\n')).toBe(0);
    expect(h.out.join('\n')).toContain('left drizzle.config.ts unchanged: already present.');
    expect(h.out.join('\n')).not.toContain('Cannot add database');
  });
  it('does not refuse the memory or mongodb arms on a drizzle project', async () => {
    const h = harness({ '/app/package.json': '{}' });
    expect(await h.run(['database', '--type', 'drizzle'])).toBe(0);
    h.err.length = 0;
    expect(await h.run(['database']), h.err.join('\n')).toBe(0);
    expect(await h.run(['database', '--type', 'mongodb']), h.err.join('\n')).toBe(0);
    expect(h.err.join('\n')).not.toContain('Cannot add database');
  });
  it('writes both schema configs reading DATABASE_URL, checked only when a command connects', async () => {
    const h = harness({ '/app/package.json': '{}' });
    expect(await h.run(['database', '--type', 'drizzle']), h.err.join('\n')).toBe(0);
    const drizzle = h.read('/app/drizzle.config.ts');
    expect(drizzle).toContain('get url() {');
    expect(drizzle).toContain("'DATABASE_URL is not set: set it in .env");
    const p = harness({ '/app/package.json': '{}' });
    expect(await p.run(['database', '--type', 'prisma']), p.err.join('\n')).toBe(0);
    const prisma = p.read('/app/prisma.config.ts');
    expect(prisma).toContain('const url = process.env.DATABASE_URL || undefined;');
    expect(prisma).toContain('datasource: { url }');
    expect(prisma).not.toContain('throw new Error');
  });
  it('pins @types/pg beside drizzle-kit for the PostgreSQL drizzle arm', async () => {
    const h = harness({ '/app/package.json': '{}' });
    expect(await h.run(['database', '--type', 'drizzle']), h.err.join('\n')).toBe(0);
    const manifest = JSON.parse(h.read('/app/package.json')) as {
      devDependencies: Record<string, string>;
    };
    expect(manifest.devDependencies['@types/pg']).toBe('^8.23.1');
    expect(manifest.devDependencies['drizzle-kit']).toBe('^0.31.11');
  });
  it('pins @types/pg beside prisma for the prisma arm', async () => {
    const h = harness({ '/app/package.json': '{}' });
    expect(await h.run(['database', '--type', 'prisma']), h.err.join('\n')).toBe(0);
    const manifest = JSON.parse(h.read('/app/package.json')) as {
      devDependencies: Record<string, string>;
    };
    expect(manifest.devDependencies['@types/pg']).toBe('^8.23.1');
    expect(manifest.devDependencies['prisma']).toBe('^7.10.0');
  });
  it('does not pin @types/pg for SQLite, on Deno, or over an existing pin', async () => {
    const sqlite = harness({ '/app/package.json': '{}' });
    expect(
      await sqlite.run(['database', '--type', 'drizzle', '--dialect', 'sqlite']),
      sqlite.err.join('\n'),
    ).toBe(0);
    const manifest = JSON.parse(sqlite.read('/app/package.json')) as {
      devDependencies: Record<string, string>;
    };
    expect(manifest.devDependencies['@types/pg']).toBeUndefined();
    // Deno gets the printed scripts only: no manifest pin is written.
    const deno = harness({ '/app/deno.json': '{}' });
    expect(await deno.run(['database', '--type', 'drizzle']), deno.err.join('\n')).toBe(0);
    expect(deno.out).toContain(
      'db:generate: deno run --no-lock --allow-env --allow-read --allow-sys --allow-write=drizzle npm:drizzle-kit@0.31 generate',
    );
    expect(deno.fs.has('/app/package.json')).toBe(false);
    // A pin the project already holds is kept as it is, whatever its range.
    const pinned = harness({
      '/app/package.json': '{"devDependencies":{"@types/pg":"8.12.0"}}',
    });
    expect(await pinned.run(['database', '--type', 'prisma']), pinned.err.join('\n')).toBe(0);
    const kept = JSON.parse(pinned.read('/app/package.json')) as {
      devDependencies: Record<string, string>;
    };
    expect(kept.devDependencies['@types/pg']).toBe('8.12.0');
  });
  it('accepts only the dialect each database arm scaffolds, with the exact refusal', async () => {
    const baseline = harness({ '/app/package.json': '{}' });
    expect(await baseline.run(['database', '--type', 'prisma'])).toBe(0);
    const generic = '--dialect requires database --type drizzle and postgresql or sqlite.';
    const rows: readonly (readonly [readonly string[], number, string | null])[] = [
      [['--type', 'prisma', '--dialect', 'postgresql'], 0, null],
      [
        ['--type', 'prisma', '--dialect', 'mysql'],
        2,
        '--dialect mysql is not available for --type prisma: the Prisma arm scaffolds PostgreSQL only; register @prisma/adapter-mariadb@7 by hand (database-plugin README, Prisma 7 setup).',
      ],
      [
        ['--type', 'prisma', '--dialect', 'sqlite'],
        2,
        '--dialect sqlite is not available for --type prisma: the Prisma arm scaffolds PostgreSQL only; register @prisma/adapter-better-sqlite3@7 (@prisma/adapter-libsql@7 on Bun) by hand (database-plugin README, Prisma 7 setup).',
      ],
      [
        ['--type', 'prisma', '--dialect', 'oracle'],
        2,
        '--dialect oracle is not available for --type prisma: the Prisma arm scaffolds PostgreSQL only; see the database-plugin README, Prisma 7 setup.',
      ],
      [
        ['--type', 'drizzle', '--dialect', 'mysql'],
        2,
        '--dialect mysql: the CLI does not scaffold MySQL yet; see the database-plugin README, Drizzle on MySQL.',
      ],
      [['--type', 'drizzle', '--dialect', 'mariadb'], 2, generic],
      [['--type', 'mongodb', '--dialect', 'sqlite'], 2, generic],
    ];
    for (const [flags, code, message] of rows) {
      const h = harness({ '/app/package.json': '{}' });
      expect(await h.run(['database', ...flags]), h.err.join('\n')).toBe(code);
      if (message === null) {
        // The dialect the arm scaffolds is the arm itself: the run says exactly
        // what the same arm without --dialect says.
        expect(h.out.join('\n')).toBe(baseline.out.join('\n'));
        expect(h.err.join('\n')).toBe(baseline.err.join('\n'));
      } else {
        expect(h.err.join('\n')).toContain(message);
      }
    }
  });
  it('escapes a control character in the --dialect refusal instead of echoing it', async () => {
    const h = harness({ '/app/package.json': '{}' });
    expect(await h.run(['database', '--type', 'prisma', '--dialect', '\x1b[31mx'])).toBe(2);
    const err = h.err.join('\n');
    // The ANSI escape is rendered as its \uXXXX escape, never sent raw.
    expect(err).not.toContain('\x1b');
    expect(err).toContain('--dialect \\u001b[31mx is not available for --type prisma');
  });
});

describe('setu add openapi Swagger UI dependency (M129)', () => {
  for (const runtime of ['node', 'deno', 'bun', 'cloudflare-workers'] as const) {
    it(`records the integrity-matched Swagger UI pin only on socket runtimes: ${runtime}`, async () => {
      const h = harness();
      expect(
        await runNewCommand(parseArgs(['api', '--runtime', runtime]), {
          warnAboutAncestorManifest: () => {},
          secret: generateSecret,
          fs: h.fs,
          cwd: '/app',
          log: (line) => h.out.push(line),
          error: (line) => h.err.push(line),
        }),
      ).toBe(0);
      expect(await h.run(['openapi', '--dir', '/app/api'])).toBe(0);
      const file = runtime === 'deno' ? 'deno.json' : 'package.json';
      const manifest = JSON.parse(h.read(`/app/api/${file}`)) as Record<
        string,
        Record<string, string>
      >;
      const dependencies = manifest[runtime === 'deno' ? 'imports' : 'dependencies']!;
      expect(dependencies['@setu-ts/openapi-plugin']).toBeDefined();
      if (runtime === 'cloudflare-workers') {
        expect(dependencies).not.toHaveProperty('swagger-ui-dist');
      } else {
        expect(dependencies['swagger-ui-dist']).toBe(
          runtime === 'deno'
            ? `npm:swagger-ui-dist@${SWAGGER_UI_DIST_VERSION}`
            : SWAGGER_UI_DIST_VERSION,
        );
      }
    });
  }
});

describe('setu add sdk client scripts', () => {
  for (const runtime of ['node', 'bun', 'deno', 'cloudflare-workers'] as const) {
    it(`adds opt-in client scripts for ${runtime} without changing check`, async () => {
      const deno = runtime === 'deno';
      const path = deno ? '/app/deno.json' : '/app/package.json';
      const key = deno ? 'tasks' : 'scripts';
      const runner = deno ? cliInvocation(runtime) : 'setu';
      const h = harness({
        [path]: JSON.stringify({
          [key]: { check: 'existing-check' },
          ...(!deno ? { devDependencies: { '@setu-ts/cli': '^1' } } : {}),
        }),
        ...(runtime === 'bun' ? { '/app/bun.lock': '' } : {}),
        ...(runtime === 'cloudflare-workers' ? { '/app/wrangler.toml': '' } : {}),
      });
      expect(await h.run(['sdk'])).toBe(0);
      const manifest = JSON.parse(h.read(path)) as Record<string, Record<string, string>>;
      expect(manifest[key]).toEqual({
        check: 'existing-check',
        client: `${runner} client`,
        'client:check': `${runner} client --check`,
      });
    });
  }
  it('writes the scripts only to the manifest the runtime runs them from', async () => {
    const h = harness({
      '/app/package.json': JSON.stringify({ devDependencies: { '@setu-ts/cli': '^1' } }),
      '/app/deno.json': JSON.stringify({ imports: {} }),
      '/app/wrangler.toml': '',
    });
    expect(await h.run(['sdk'])).toBe(0);
    expect(h.read('/app/package.json')).toContain('"client:check": "setu client --check"');
    expect(JSON.parse(h.read('/app/deno.json'))).not.toHaveProperty('tasks');
  });
  it('uses the invocation prefix when the CLI is not a devDependency, and keeps each existing script', async () => {
    for (const kept of ['client', 'client:check']) {
      const h = harness({
        '/app/package.json': JSON.stringify({ scripts: { [kept]: 'custom-client' } }),
      });
      expect(await h.run(['sdk'])).toBe(0);
      const scripts = (
        JSON.parse(h.read('/app/package.json')) as { scripts: Record<string, string> }
      ).scripts;
      expect(scripts[kept]).toBe('custom-client');
      const added = kept === 'client' ? 'client:check' : 'client';
      expect(scripts[added]).toBe(
        `${cliInvocation('node')} client${added === 'client:check' ? ' --check' : ''}`,
      );
      expect(h.out.join('\n')).toContain(`left package.json ${kept} unchanged`);
      const before = h.read('/app/package.json');
      expect(await h.run(['sdk'])).toBe(0);
      expect(h.read('/app/package.json')).toBe(before);
    }
  });
  it('adds missing scripts even if sdk is already installed, but preserves malformed scripts', async () => {
    const h = harness({
      '/app/package.json': JSON.stringify({ dependencies: { '@setu-ts/sdk': `^${VERSION}` } }),
    });
    expect(await h.run(['sdk'])).toBe(0);
    expect(h.read('/app/package.json')).toContain('client:check');
    for (const scripts of [[], null, 'custom']) {
      const bad = harness({ '/app/package.json': JSON.stringify({ scripts }) });
      expect(await bad.run(['sdk'])).toBe(0);
      expect((JSON.parse(bad.read('/app/package.json')) as { scripts: unknown }).scripts).toEqual(
        scripts,
      );
      expect(bad.out.join('\n')).toContain('not an object');
    }
  });
});

describe('M121 transport additions', () => {
  // PR #519 review: guidance reads the starter's actual option and the provider's actual call.
  it('reports a full-stack option the factory already sets instead of the memory default', async () => {
    const h = harness();
    expect(
      await runNewCommand(parseArgs(['shop', '--template', 'full-stack', '--runtime', 'node']), {
        warnAboutAncestorManifest: () => {},
        secret: generateSecret,
        fs: h.fs,
        cwd: '/app',
        log: () => {},
        error: (line) => h.err.push(line),
      }),
    ).toBe(0);
    expect(await h.run(['messaging', '--dir', '/app/shop'])).toBe(0);
    expect(h.out.join('\n')).toContain('already registers messaging in memory by default');
    expect(await h.run(['messaging', '--broker', 'redis', '--dir', '/app/shop'])).toBe(0);
    for (const flags of [[], ['--broker', 'memory']]) {
      h.out.length = 0;
      expect(await h.run(['messaging', ...flags, '--dir', '/app/shop'])).toBe(0);
      const out = h.out.join('\n');
      expect(out).toContain('setu.config.ts already sets its own messaging option');
      expect(out).not.toContain('in memory by default');
    }
  });
  it('does not take an unrelated object with the same literal for the configured call', async () => {
    const source = `import { MessagingPlugin } from '@setu-ts/messaging-plugin';
const unrelated = { broker: 'redis-streams', url: process.env.REDIS_URL || 'redis://127.0.0.1:6379' };
export function createApp(_env?: unknown, devtool?: { plugins?: readonly IPlugin[] }): IKernelApplication {
  return createApplication({ plugins: [MessagingPlugin(), ...(devtool?.plugins ?? [])] });
}
`;
    const h = harness({
      '/app/package.json': JSON.stringify({
        dependencies: { '@setu-ts/messaging-plugin': `^${VERSION}` },
      }),
      '/app/setu.config.ts': source,
    });
    expect(await h.run(['messaging', '--broker', 'redis'])).toBe(0);
    const out = h.out.join('\n');
    // The bare call takes the options; the unrelated object is not mistaken for them.
    expect(out).toContain(
      'The MessagingPlugin call in setu.config.ts now takes the selected options.',
    );
    expect(out).not.toContain('already passes these options');
    expect(h.read('/app/setu.config.ts').replace(/\s+/g, ' ')).toContain(
      "const unrelated = { broker: 'redis-streams', url: process.env.REDIS_URL || 'redis://127.0.0.1:6379' };",
    );
  });
  // PR #519 review: an existing Compose file is never rewritten, and a selected service it
  // lacks is printed rather than silently skipped.
  it('adds the service an existing Compose file lacks, and nothing when it has it', async () => {
    const h = harness();
    expect(
      await runNewCommand(parseArgs(['shop', '--template', 'rest', '--runtime', 'node']), {
        warnAboutAncestorManifest: () => {},
        secret: generateSecret,
        fs: h.fs,
        cwd: '/app',
        log: () => {},
        error: (line) => h.err.push(line),
      }),
    ).toBe(0);
    expect(await h.run(['messaging', '--broker', 'redis', '--dir', '/app/shop'])).toBe(0);
    const compose = h.read('/app/shop/docker/compose.yaml');
    expect(compose).toContain('  redis:');

    h.out.length = 0;
    expect(await h.run(['queue', '--queue', 'rabbitmq', '--dir', '/app/shop'])).toBe(0);
    const extended = h.read('/app/shop/docker/compose.yaml');
    for (const line of compose.split('\n').filter((line) => line !== '')) {
      expect(extended).toContain(line);
    }
    expect(extended).toContain('\n  rabbitmq:\n');
    expect(h.out.join('\n')).toContain('docker/compose.yaml gains the rabbitmq service');

    h.out.length = 0;
    expect(await h.run(['queue', '--queue', 'redis', '--dir', '/app/shop'])).toBe(0);
    expect(h.read('/app/shop/docker/compose.yaml')).toBe(extended);
    expect(h.out.join('\n')).not.toContain('redis service');
  });
  // PR #519 review: guidance must not ask for the option this run just wrote, and must
  // still name the value when an existing one was preserved.
  for (const template of ['rest', 'full-stack'] as const) {
    it(`prints no wiring note after writing the transport into a ${template} config`, async () => {
      const h = harness();
      expect(
        await runNewCommand(parseArgs(['shop', '--template', template, '--runtime', 'node']), {
          warnAboutAncestorManifest: () => {},
          secret: generateSecret,
          fs: h.fs,
          cwd: '/app',
          log: () => {},
          error: (line) => h.err.push(line),
        }),
      ).toBe(0);
      expect(await h.run(['messaging', '--broker', 'redis', '--dir', '/app/shop'])).toBe(0);
      const written = h.out.join('\n');
      expect(h.read('/app/shop/setu.config.ts')).toContain("broker: 'redis-streams'");
      expect(written).not.toContain('In setu.config.ts:');
      expect(written).not.toContain('Set MessagingPlugin(');

      // A re-run finds the identical value and says so instead of asking for it again.
      h.out.length = 0;
      expect(await h.run(['messaging', '--broker', 'redis', '--dir', '/app/shop'])).toBe(0);
      const rerun = h.out.join('\n');
      expect(rerun).toContain('setu.config.ts already ');
      expect(rerun).not.toMatch(/Set MessagingPlugin\(|In setu\.config\.ts: messaging: /);

      // A different existing value is preserved and the wanted value is named.
      h.out.length = 0;
      expect(await h.run(['messaging', '--broker', 'nats', '--dir', '/app/shop'])).toBe(0);
      expect(h.out.join('\n')).toMatch(
        template === 'rest'
          ? /Set MessagingPlugin\(\{/
          : /existing messaging option was preserved; to use this transport, set:\n {2}messaging: \{/,
      );
      expect(h.read('/app/shop/setu.config.ts')).not.toContain("broker: 'nats'");
    });
  }
  for (const runtime of ['node', 'deno'] as const) {
    for (const template of ['rest', 'microservice', 'full-stack']) {
      for (const transport of ['redis', 'nats']) {
        it(`uses ${transport} for ${runtime} ${template} workspace additions`, async () => {
          const h = harness();
          const cli = (args: readonly string[]) =>
            runCli(args, {
              fs: h.fs,
              cwd: '/app',
              now: () => 0,
              log: (m) => h.out.push(m),
              error: (m) => h.err.push(m),
            });
          expect(
            await cli(['new', 'ws', '--workspace', '--runtime', runtime, '--broker', transport]),
          ).toBe(0);
          if (runtime === 'deno') {
            const path = '/app/ws/deno.json';
            const manifest = JSON.parse(h.read(path)) as Record<string, unknown>;
            await h.fs.writeFile(
              path,
              new TextEncoder().encode(JSON.stringify({ ...manifest, nodeModulesDir: 'auto' })),
            );
          }
          expect(
            await cli(['g', 'app', 'api', '--template', template, '--dir', '/app/ws']),
            h.err.join('\n'),
          ).toBe(0);
          const dir = '/app/ws/apps/api';
          for (const plugin of ['messaging', 'queue'])
            expect(await h.run([plugin, '--dir', dir]), h.err.join('\n')).toBe(0);
          const config = h.read(`${dir}/setu.config.ts`);
          const clients =
            transport === 'redis' ? ['ioredis'] : ['@nats-io/transport-node', '@nats-io/jetstream'];
          const manifest = h.read(`${dir}/${runtime === 'deno' ? 'deno.json' : 'package.json'}`);
          for (const client of clients) {
            expect(manifest).toContain(client);
            if (runtime === 'node') expect(h.read('/app/ws/package.json')).toContain(client);
          }
          // M138: the options live in the member's CLI-owned transport module, so the
          // config calls it whatever the broker and the module carries the broker.
          const module = h.read(`${dir}/src/transport/index.ts`);
          if (template === 'rest') {
            // REST has neither provider originally: both are inserted calling the module.
            expect(config).toContain('MessagingPlugin(messagingOptions())');
            expect(config).toContain('...queueOptions()');
            expect(config).toMatch(
              /import \{[^}]*messagingOptions[^}]*\} from '\.\/src\/transport\/index\.ts';/,
            );
            expect(module).toContain(
              `broker: '${transport === 'redis' ? 'redis-streams' : 'nats'}'`,
            );
          } else if (template === 'full-stack') {
            expect(config).toContain('messaging: messagingOptions(config),');
            expect(module).toContain('config.get<string>(');
            // `add queue` wires the starter's queue arm with the job barrel on every
            // broker; only Redis also selects a queue backend, in the module.
            expect(config).toContain('processors: [...QUEUE_PROCESSORS]');
            expect(config).toContain('...queueOptions(config)');
            expect(module.includes("adapter: 'redis'")).toBe(transport === 'redis');
          } else {
            // Generated with the workspace transport, so a re-add finds it already set.
            expect(h.out.join('\n')).toContain('already passes these options to MessagingPlugin');
            expect(h.out.join('\n')).not.toContain('existing call was preserved');
          }
          expect(config).not.toContain("QueuePlugin({ adapter: 'nats'");
        });
      }
    }
    for (const spec of BROKERS.map((name) => brokerSpec(name)).filter(
      (arm) => arm.connection !== undefined,
    )) {
      for (const flag of ['broker', 'queue'] as const) {
        if ((flag === 'broker' ? spec.messagingArgs : spec.queueArgs) === undefined) continue;
        it(`adds standalone ${runtime} ${flag} ${spec.name}, appends its dotenv rows once, and preserves both on re-add`, async () => {
          const h = harness();
          expect(
            await runNewCommand(
              parseArgs(['portal', '--runtime', runtime, '--template', 'full-stack']),
              {
                warnAboutAncestorManifest: () => {},
                secret: generateSecret,
                fs: h.fs,
                cwd: '/app',
                log: () => {},
                error: () => {},
              },
            ),
          ).toBe(0);
          const env = h.read('/app/portal/.env');
          const args = [
            flag === 'broker' ? 'messaging' : 'queue',
            `--${flag}`,
            spec.name,
            '--dir',
            '/app/portal',
          ];
          const beforeDryRun = h.fs.projectWrites.length;
          expect(await h.run([...args, '--dry-run'])).toBe(0);
          expect(h.fs.projectWrites.length).toBe(beforeDryRun);
          expect(h.out.join('\n')).toContain('docker/compose.yaml');
          expect(h.out.join('\n')).toContain('setu.config.ts');
          expect(h.out.join('\n')).toContain(
            `Would add ${brokerEnvVariables(spec)
              .map(({ name }) => name)
              .join(', ')} to .env and .env.example.`,
          );
          expect(await h.run(args), h.err.join('\n')).toBe(0);
          const config = h.read('/app/portal/setu.config.ts');
          expect(config).toContain(`${flag === 'broker' ? 'messaging' : 'queue'}: {`);
          const manifest = h.read(
            `/app/portal/${runtime === 'deno' ? 'deno.json' : 'package.json'}`,
          );
          for (const client of (flag === 'broker' ? spec.messagingClients : spec.queueClients) ??
            [])
            expect(manifest).toContain(client);
          // X91-9: the variable `setu new --broker` writes is appended where absent,
          // with the local default in .env and empty in the tracked example.
          const { variable, localDefault } = spec.connection!;
          const envAfter = h.read('/app/portal/.env');
          expect(envAfter.startsWith(env)).toBe(true);
          expect(envAfter.match(new RegExp(`^${variable}=`, 'gm'))?.length).toBe(1);
          expect(envAfter).toContain(`\n${variable}=${localDefault}\n`);
          const example = h.read('/app/portal/.env.example');
          expect(example.match(new RegExp(`^${variable}=$`, 'gm'))?.length).toBe(1);
          expect(h.out.join('\n')).toContain(
            `Added ${brokerEnvVariables(spec)
              .map(({ name }) => name)
              .join(', ')} to .env and .env.example.`,
          );
          const compose = h.read('/app/portal/docker/compose.yaml');
          const beforeReAdd = h.fs.projectWrites.length;
          expect(await h.run(args)).toBe(0);
          expect(h.read('/app/portal/setu.config.ts')).toBe(config);
          expect(h.read('/app/portal/docker/compose.yaml')).toBe(compose);
          expect(h.read('/app/portal/.env')).toBe(envAfter);
          expect(h.read('/app/portal/.env.example')).toBe(example);
          expect(h.fs.projectWrites.length).toBe(beforeReAdd);
          expect(h.out.join('\n')).toContain(
            `Connection: ${variable} (local default ${localDefault}).`,
          );
        });
      }
    }
  }

  for (const args of [
    ['cache', '--broker', 'redis'],
    ['cache', '--queue', 'redis'],
    ['messaging', '--queue', 'redis'],
    ['queue', '--broker', 'redis'],
    ['messaging', '--broker'],
    ['messaging', '--broker', 'unknown'],
    ['queue', '--queue', 'nats'],
    ['messaging', '--broker', 'http'],
  ]) {
    it(`refuses ${args.join(' ')} without writing`, async () => {
      const h = harness({ '/app/package.json': '{}' });
      expect(await h.run(args)).toBe(2);
      expect(h.fs.projectWrites).toEqual([]);
      expect(h.err.join('\n')).toContain('--');
    });
  }
  for (const flag of ['broker', 'queue'] as const) {
    it(`refuses --${flag} on Workers`, async () => {
      const h = harness({ '/app/package.json': '{}', '/app/wrangler.toml': '' });
      expect(await h.run([flag === 'broker' ? 'messaging' : 'queue', `--${flag}`, 'redis'])).toBe(
        1,
      );
      expect(h.err.join('\n')).toContain(
        flag === 'queue' ? 'cloudflare-workers' : 'Cloudflare Workers',
      );
      expect(h.fs.projectWrites).toEqual([]);
    });
    it(`refuses --${flag} in a workspace member`, async () => {
      const h = harness();
      const cli = (args: readonly string[]) =>
        runCli(args, { fs: h.fs, cwd: '/app', now: () => 0, log: () => {}, error: () => {} });
      expect(await cli(['new', 'ws', '--workspace'])).toBe(0);
      expect(await cli(['g', 'app', 'api', '--dir', '/app/ws'])).toBe(0);
      const before = h.fs.projectWrites.length;
      expect(
        await h.run([
          flag === 'broker' ? 'messaging' : 'queue',
          `--${flag}`,
          'redis',
          '--dir',
          '/app/ws/apps/api',
        ]),
      ).toBe(1);
      expect(h.err.join('\n')).toContain('members share the workspace broker');
      expect(h.fs.projectWrites.length).toBe(before);
    });
  }
  it('accepts explicit memory without a connection or Compose file', async () => {
    const h = harness({ '/app/package.json': '{}' });
    expect(await h.run(['messaging', '--broker', 'memory'])).toBe(0);
    expect(await h.run(['queue', '--queue', 'memory'])).toBe(0);
    expect(h.fs.projectWrites).toEqual([
      '/app/package.json',
      '/app/package.json',
      '/app/src/jobs/index.ts',
    ]);
  });
  // A starter with a messaging arm gets the property; createRestApp has none
  // (RestStarterOptions), so it gets the after-factory registration (M121 §3.7).
  for (const [pkg, symbol, shape] of [
    ['rest', 'createRestApp', 'app.register(MessagingPlugin({'],
    ['microservice', 'createMicroserviceApp', 'messaging: {'],
    ['full-stack', 'createFullStackAppFromConfig', 'messaging: {'],
  ]) {
    it(`prints the ${pkg} starter's own registration for a hand-written config`, async () => {
      const source = `import { ${symbol} } from '@setu-ts/${pkg}-starter';\nexport async function createApp() { return ${symbol}({}); }\n`;
      const h = harness({ '/app/package.json': '{}', '/app/setu.config.ts': source });
      expect(await h.run(['messaging', '--broker', 'redis'])).toBe(0);
      expect(h.read('/app/setu.config.ts')).toBe(source);
      const out = h.out.join('\n');
      expect(out).toContain(shape!);
      expect(out).toContain("broker: 'redis-streams'");
      if (pkg === 'rest') expect(out).not.toContain('messaging: {');
    });
  }
  // PR #519 review: an option a hand-written createMicroserviceApp call already sets is
  // read and reported, not printed as if it were absent.
  it('reports an existing createMicroserviceApp messaging option', async () => {
    const options = "{ broker: 'redis-streams', options: { url: 'redis://cache:6379' } }";
    const source = `import { createMicroserviceApp } from '@setu-ts/microservice-starter';\nexport async function createApp() { return createMicroserviceApp({ name: 'x', messaging: ${options} }); }\n`;
    const h = harness({ '/app/package.json': '{}', '/app/setu.config.ts': source });
    expect(await h.run(['messaging', '--broker', 'nats'])).toBe(0);
    expect(h.read('/app/setu.config.ts')).toBe(source);
    const out = h.out.join('\n');
    expect(out).toContain(
      'The existing messaging option was preserved; to use this transport, set:',
    );
    expect(out).not.toContain('In setu.config.ts: messaging:');
  });
  it('refuses react-router before writing and accepts a full-stack project', async () => {
    const h = harness({ '/app/package.json': '{}' });
    expect(await h.run(['react-router'])).toBe(1);
    expect(h.err.join('\n')).toContain(
      `Run ${cliInvocation('node')} new <name> --template full-stack.`,
    );
    expect(h.fs.projectWrites).toEqual([]);
    expect(
      await runNewCommand(parseArgs(['portal', '--template', 'full-stack']), {
        warnAboutAncestorManifest: () => {},
        secret: generateSecret,
        fs: h.fs,
        cwd: '/app',
        log: () => {},
        error: () => {},
      }),
    ).toBe(0);
    expect(await h.run(['react-router', '--dir', '/app/portal'])).toBe(0);
  });
  it('keeps an existing inline ReactRouterPlugin installed', async () => {
    const config =
      "import { ReactRouterPlugin } from '@setu-ts/react-router-plugin';\nexport function createApp() { const app = makeApp(); app.register(ReactRouterPlugin({ serverBuildPath: 'build.js' })); return app; }\n";
    const h = harness({
      '/app/package.json': JSON.stringify({
        dependencies: { '@setu-ts/react-router-plugin': `^${VERSION}` },
      }),
      '/app/setu.config.ts': config,
    });
    expect(await h.run(['react-router'])).toBe(0);
    expect(h.fs.projectWrites).toEqual([]);
  });
  it('refuses react-router in a non-full-stack workspace with the member creation command', async () => {
    const h = harness();
    const cli = (args: readonly string[]) =>
      runCli(args, { fs: h.fs, cwd: '/app', now: () => 0, log: () => {}, error: () => {} });
    expect(await cli(['new', 'ws', '--workspace'])).toBe(0);
    expect(await cli(['g', 'app', 'api', '--dir', '/app/ws'])).toBe(0);
    const before = h.fs.projectWrites.length;
    expect(await h.run(['react-router', '--dir', '/app/ws/apps/api'])).toBe(1);
    expect(h.err.join('\n')).toContain(
      `Run ${cliInvocation('node')} generate app <name> --template full-stack.`,
    );
    expect(h.fs.projectWrites.length).toBe(before);
  });
});

describe('the connection variable in the dotenv pair (X91-9)', () => {
  const row = [
    { name: 'REDIS_URL', description: 'Where the redis transport connects.', develop: '' },
  ];

  it('appends the row once, keeping the file and its line endings', () => {
    expect(withEnvVariable('# Local\nA=1\n', row, 'redis://127.0.0.1:6379')).toBe(
      '# Local\nA=1\n\n# Where the redis transport connects.\nREDIS_URL=redis://127.0.0.1:6379\n',
    );
    expect(withEnvVariable('A=1', row, '')).toBe(
      'A=1\n\n# Where the redis transport connects.\nREDIS_URL=\n',
    );
    expect(withEnvVariable('A=1\r\n', row, '')).toBe(
      'A=1\r\n\r\n# Where the redis transport connects.\r\nREDIS_URL=\r\n',
    );
    expect(withEnvVariable('', row, 'x')).toBe(
      '\n# Where the redis transport connects.\nREDIS_URL=x\n',
    );
  });

  it('leaves any existing assignment alone, set, exported or commented out', () => {
    for (const text of [
      'REDIS_URL=redis://cache:6379\n',
      'export REDIS_URL=redis://cache:6379\n',
      '  REDIS_URL = x\n',
      '# REDIS_URL=\n',
    ]) {
      expect(withEnvVariable(text, row, 'redis://127.0.0.1:6379'), text).toBeUndefined();
    }
    // A longer name that merely starts with the variable is not an assignment of it.
    expect(withEnvVariable('REDIS_URL_OLD=x\n', row, 'y')).toContain('\nREDIS_URL=y\n');
    expect(withEnvVariable('A=1\n', [], 'y')).toBeUndefined();
    expect(withEnvVariable('\uFEFFREDIS_URL=x\n', row, 'y')).toBeUndefined();
    // Long whitespace-only lines are answered at once (no backtracking).
    const padded = `${' '.repeat(200_000)}\n${'\t'.repeat(200_000)}\n`;
    const started = performance.now();
    expect(withEnvVariable(padded, row, 'y')).toContain('\nREDIS_URL=y\n');
    expect(performance.now() - started).toBeLessThan(1000);
    expect(withEnvVariable('exported=1\nREDIS_URLX=1\n', row, 'y')).toContain('\nREDIS_URL=y\n');
  });

  it('writes to the configured env file and its example, and keeps a value the developer set', async () => {
    const h = harness();
    expect(
      await runNewCommand(
        parseArgs([
          'portal',
          '--runtime',
          'node',
          '--template',
          'full-stack',
          '--dotenv',
          'config/app.env',
        ]),
        {
          warnAboutAncestorManifest: () => {},
          secret: generateSecret,
          fs: h.fs,
          cwd: '/app',
          log: () => {},
          error: () => {},
        },
      ),
    ).toBe(0);
    await h.fs.writeFile(
      '/app/portal/config/app.env',
      new TextEncoder().encode(
        `${h.read('/app/portal/config/app.env')}REDIS_URL=redis://cache:6380\n`,
      ),
    );
    expect(await h.run(['messaging', '--broker', 'redis', '--dir', '/app/portal'])).toBe(0);
    expect(h.read('/app/portal/config/app.env').match(/^REDIS_URL=/gm)).toEqual(['REDIS_URL=']);
    expect(h.read('/app/portal/config/app.env')).toContain('REDIS_URL=redis://cache:6380');
    expect(h.read('/app/portal/config/app.env.example')).toMatch(/^REDIS_URL=$/m);
    expect(h.out.join('\n')).toContain('Added REDIS_URL to config/app.env.example.');
  });

  it('writes the last listed file of an array, and guesses no file it cannot read', async () => {
    const scaffold = async (): Promise<ReturnType<typeof harness>> => {
      const h = harness();
      expect(
        await runNewCommand(
          parseArgs(['portal', '--runtime', 'node', '--template', 'full-stack']),
          {
            warnAboutAncestorManifest: () => {},
            secret: generateSecret,
            fs: h.fs,
            cwd: '/app',
            log: () => {},
            error: () => {},
          },
        ),
      ).toBe(0);
      return h;
    };
    const retarget = async (h: ReturnType<typeof harness>, value: string): Promise<string> => {
      const config = h.read('/app/portal/setu.config.ts');
      expect(config).toContain("envFilePath: '.env'");
      await h.fs.writeFile(
        '/app/portal/setu.config.ts',
        new TextEncoder().encode(config.replace("envFilePath: '.env'", value)),
      );
      return h.read('/app/portal/.env');
    };

    // ConfigPlugin lets an earlier file override a later one: the last is the base.
    const listed = await scaffold();
    await retarget(listed, "envFilePath: ['.env.local', '.env']");
    expect(await listed.run(['queue', '--queue', 'redis', '--dir', '/app/portal'])).toBe(0);
    expect(listed.read('/app/portal/.env')).toMatch(/^REDIS_URL=redis:\/\/127\.0\.0\.1:6379$/m);
    expect(listed.out.join('\n')).toContain('Added REDIS_URL to .env and .env.example.');

    for (const [value, reason] of [
      [
        'envFilePath: process.env.ENV_FILE',
        'The CLI cannot tell which dotenv file setu.config.ts loads',
      ],
      [
        "envFileOptional: true, other: '.env'",
        'setu.config.ts loads no dotenv file (no envFilePath)',
      ],
    ] as const) {
      const h = await scaffold();
      const before = await retarget(h, value);
      const example = h.read('/app/portal/.env.example');
      expect(await h.run(['queue', '--queue', 'redis', '--dir', '/app/portal'])).toBe(0);
      expect(h.read('/app/portal/.env')).toBe(before);
      expect(h.read('/app/portal/.env.example')).toBe(example);
      expect(h.out.join('\n')).toContain(`${reason}; set REDIS_URL where the app reads it.`);
      expect(h.out.join('\n')).not.toContain('Added REDIS_URL');
    }
  });

  it('fails before writing when a dotenv file, the Compose file or the configuration cannot be read', async () => {
    const scaffold = async (): Promise<ReturnType<typeof harness>> => {
      const h = harness();
      expect(
        await runNewCommand(
          parseArgs(['portal', '--runtime', 'node', '--template', 'full-stack']),
          {
            warnAboutAncestorManifest: () => {},
            secret: generateSecret,
            fs: h.fs,
            cwd: '/app',
            log: () => {},
            error: () => {},
          },
        ),
      ).toBe(0);
      return h;
    };
    const denying = (h: ReturnType<typeof harness>, denied: string): void => {
      const readFile = h.fs.readFile.bind(h.fs);
      h.fs.readFile = (path: string) =>
        path === denied ? Promise.reject(new Error('EACCES: permission denied')) : readFile(path);
    };

    for (const [denied, name] of [
      ['/app/portal/.env', '.env'],
      ['/app/portal/.env.example', '.env.example'],
    ] as const) {
      const h = await scaffold();
      await h.fs.writeFile(
        '/app/portal/docker/compose.yaml',
        new TextEncoder().encode('services: {}\n'),
      );
      const config = h.read('/app/portal/setu.config.ts');
      const manifest = h.read('/app/portal/package.json');
      denying(h, denied);
      expect(await h.run(['queue', '--queue', 'redis', '--dir', '/app/portal'])).toBe(1);
      expect(h.err).toEqual([`Cannot read ${name}: Error: EACCES: permission denied`]);
      // Nothing of the edit plan was written.
      expect(h.read('/app/portal/setu.config.ts')).toBe(config);
      expect(h.read('/app/portal/package.json')).toBe(manifest);
    }

    const compose = await scaffold();
    await compose.fs.writeFile(
      '/app/portal/docker/compose.yaml',
      new TextEncoder().encode('services: {}\n'),
    );
    denying(compose, '/app/portal/docker/compose.yaml');
    expect(await compose.run(['queue', '--queue', 'redis', '--dir', '/app/portal'])).toBe(1);
    expect(compose.err).toEqual([
      'Cannot read docker/compose.yaml: Error: EACCES: permission denied',
    ]);

    // A configuration that exists but cannot be read is not an absent one: one
    // package or several, the run stops before it writes anything.
    for (const packages of [['queue', '--queue', 'redis'], ['cache', 'resilience'], ['mcp']]) {
      const config = await scaffold();
      const before = new Map(
        ['.env', '.env.example', 'package.json'].map((file) => [
          file,
          config.read(`/app/portal/${file}`),
        ]),
      );
      denying(config, '/app/portal/setu.config.ts');
      expect(await config.run([...packages, '--dir', '/app/portal'])).toBe(1);
      expect(config.err).toHaveLength(1);
      expect(config.err[0]).toContain(
        'Cannot read setu.config.ts: Error: EACCES: permission denied',
      );
      for (const [file, text] of before) expect(config.read(`/app/portal/${file}`)).toBe(text);
    }
  });

  it('keeps the .env convention for a project with no configuration', async () => {
    const h = harness({ '/app/package.json': '{}', '/app/.env': 'A=1\n' });
    expect(await h.run(['queue', '--queue', 'redis'])).toBe(0);
    expect(h.read('/app/.env')).toMatch(/^REDIS_URL=redis:\/\/127\.0\.0\.1:6379$/m);
    expect(h.out).toContain('  No .env.example here.');
    expect(h.out.join('\n')).not.toContain('set REDIS_URL');

    // A value the developer already has is as good as one the command wrote.
    const present = harness({ '/app/package.json': '{}', '/app/.env': 'REDIS_URL=redis://db:1\n' });
    expect(await present.run(['queue', '--queue', 'redis'])).toBe(0);
    expect(present.read('/app/.env')).toBe('REDIS_URL=redis://db:1\n');
    expect(present.out).toContain('  No .env.example here.');
    expect(present.out.join('\n')).not.toContain('set REDIS_URL');

    const without = harness({ '/app/package.json': '{}' });
    expect(await without.run(['queue', '--queue', 'redis'])).toBe(0);
    expect(without.out).toContain(
      '  No .env or .env.example here; set REDIS_URL where the app reads it.',
    );
  });

  it('names the files it could not find instead of creating them', async () => {
    const h = harness();
    expect(
      await runNewCommand(parseArgs(['portal', '--runtime', 'node', '--template', 'full-stack']), {
        warnAboutAncestorManifest: () => {},
        secret: generateSecret,
        fs: h.fs,
        cwd: '/app',
        log: () => {},
        error: () => {},
      }),
    ).toBe(0);
    await h.fs.rm('/app/portal/.env');
    expect(await h.run(['queue', '--queue', 'redis', '--dir', '/app/portal'])).toBe(0);
    expect(
      await h.fs.readFile('/app/portal/.env').then(
        () => true,
        () => false,
      ),
    ).toBe(false);
    expect(h.out.join('\n')).toContain('No .env here; set REDIS_URL where the app reads it.');
    expect(h.read('/app/portal/.env.example')).toMatch(/^REDIS_URL=$/m);
  });
});

describe('safe-default additions (M119c)', () => {
  for (const runtime of ['node', 'bun', 'deno']) {
    it(`installs the console telemetry peers and the OTLP exporter on ${runtime}`, async () => {
      const h = harness();
      expect(
        await runNewCommand(parseArgs(['api', '--runtime', runtime]), {
          warnAboutAncestorManifest: () => {},
          secret: generateSecret,
          fs: h.fs,
          cwd: '/app',
          log: (m) => h.out.push(m),
          error: (m) => h.err.push(m),
        }),
      ).toBe(0);
      expect(await h.run(['telemetry', '--dir', '/app/api'])).toBe(0);
      const file = runtime === 'deno' ? 'deno.json' : 'package.json';
      const manifest = JSON.parse(h.read(`/app/api/${file}`)) as Record<
        string,
        Record<string, string>
      >;
      const deps = manifest[runtime === 'deno' ? 'imports' : 'dependencies']!;
      const peers = Object.keys(deps).filter((name) => name.startsWith('@opentelemetry/'));
      // M131a X88-10: plus the OTLP exporter, and on Node the loader hook the
      // generated preload registers. This project has no Redis client, so no
      // Redis instrumentation is added.
      expect(peers.sort()).toEqual([
        '@opentelemetry/api',
        '@opentelemetry/context-async-hooks',
        '@opentelemetry/exporter-trace-otlp-http',
        ...(runtime === 'node' ? ['@opentelemetry/instrumentation'] : []),
        '@opentelemetry/resources',
        '@opentelemetry/sdk-trace',
      ]);
      for (const name of peers) {
        expect(deps[name]).toBe(
          runtime === 'deno' ? `npm:${name}@${CLIENT_RANGES[name]}` : CLIENT_RANGES[name],
        );
      }
    });
  }

  it('preserves an existing telemetry peer pin', async () => {
    const h = harness({
      '/app/package.json': JSON.stringify({ dependencies: { '@opentelemetry/api': '1.9.1' } }),
    });
    expect(await h.run(['telemetry'])).toBe(0);
    expect(
      (JSON.parse(h.read('/app/package.json')) as { dependencies: Record<string, string> })
        .dependencies['@opentelemetry/api'],
    ).toBe('1.9.1');
  });

  for (const transport of ['redis', 'nats', 'memory']) {
    for (const runtime of ['node', 'deno']) {
      it(`uses the ${transport} workspace broker on ${runtime} and configures scheduler locks`, async () => {
        const h = harness();
        const cli = (args: readonly string[]) =>
          runCli(args, {
            fs: h.fs,
            cwd: '/app',
            now: () => 0,
            log: (m) => h.out.push(m),
            error: (m) => h.err.push(m),
          });
        expect(
          await cli(['new', 'ws', '--workspace', '--runtime', runtime, '--broker', transport]),
        ).toBe(0);
        expect(await cli(['g', 'app', 'api', '--dir', '/app/ws'])).toBe(0);
        for (const plugin of ['cache', 'scheduler', 'realtime-backplane']) {
          expect(await h.run([plugin, '--dir', '/app/ws/apps/api'])).toBe(0);
        }
        const config = h.read('/app/ws/apps/api/setu.config.ts');
        if (transport === 'redis') {
          expect(config).toContain("store: 'redis'");
          expect(config).toContain("storage: 'redis'");
          expect(config).toContain("transport: 'redis'");
          // One read on every runtime: the Deno and Node configs carry the
          // same bytes for the broker connection.
          expect(config).toContain('process.env.REDIS_URL');
          const manifest = h.read(
            `/app/ws/apps/api/${runtime === 'deno' ? 'deno.json' : 'package.json'}`,
          );
          expect(manifest).toContain('ioredis');
        } else {
          expect(config).toContain('CachePlugin()');
          expect(config).toContain('RealtimeBackplanePlugin()');
          expect(config).not.toContain('distributedLock');
        }
      });
    }
  }
});

/** Builds a command harness over a fake filesystem. */
function harness(files: Readonly<Record<string, string>> = {}) {
  const fs = createFakeFs(files);
  const out: string[] = [];
  const err: string[] = [];
  return {
    fs,
    out,
    err,
    read: (path: string) => fs.read(path),
    // Parsed by the REAL `parseArgs`, not by a local reimplementation. The
    // hand-rolled one turned every flag into boolean `true`, so `--dir <path>` —
    // which `VALUE_FLAGS` resolves to a STRING — was never exercised, and
    // reading the wrong flag name would have passed all twelve tests.
    run: (argv: readonly string[]) =>
      runAddCommand(parseArgs(argv), {
        warnAboutAncestorManifest: () => {},
        fs,
        cwd: '/app',
        log: (m) => out.push(m),
        error: (m) => err.push(m),
      }),
  };
}

describe('setu add — optional peers in a Setu workspace (M119f)', () => {
  const peers = [
    '@opentelemetry/api',
    '@opentelemetry/context-async-hooks',
    '@opentelemetry/resources',
    '@opentelemetry/sdk-trace',
  ];
  async function workspace(runtime = 'node') {
    const h = harness();
    const cli = (args: readonly string[]) =>
      runCli(args, {
        fs: h.fs,
        cwd: '/app',
        now: () => 0,
        log: (message) => h.out.push(message),
        error: (message) => h.err.push(message),
      });
    expect(await cli(['new', 'ws', '--workspace', '--runtime', runtime])).toBe(0);
    expect(await cli(['g', 'app', 'api', '--dir', '/app/ws'])).toBe(0);
    h.out.length = 0;
    return h;
  }
  const put = (h: ReturnType<typeof harness>, path: string, text: string) =>
    h.fs.writeFile(path, new TextEncoder().encode(text));
  const dependencies = (h: ReturnType<typeof harness>, path: string) =>
    (JSON.parse(h.read(path)) as { dependencies: Record<string, string> }).dependencies;

  for (const runtime of ['node', 'bun']) {
    it(`records the same console peers in root and member dependencies on ${runtime}, idempotently`, async () => {
      const h = await workspace(runtime);
      expect(await h.run(['telemetry', '--dir', '/app/ws/apps/api'])).toBe(0);
      for (const path of ['/app/ws/package.json', '/app/ws/apps/api/package.json']) {
        const deps = dependencies(h, path);
        for (const peer of peers) expect(deps[peer], path).toBe(CLIENT_RANGES[peer]);
        expect(h.out.join('\n')).toContain(`updated ${path}`);
      }
      expect(dependencies(h, '/app/ws/package.json')['@setu-ts/telemetry-plugin']).toBeUndefined();
      const writes = h.fs.projectWrites.length;
      expect(await h.run(['telemetry', '--dir', '/app/ws/apps/api'])).toBe(0);
      expect(h.fs.projectWrites.length).toBe(writes);
    });
  }

  it('preserves existing root peer pins while adding missing peers, even on re-add', async () => {
    const h = await workspace();
    expect(await h.run(['telemetry', '--dir', '/app/ws/apps/api'])).toBe(0);
    await put(
      h,
      '/app/ws/package.json',
      JSON.stringify({
        workspaces: ['apps/*'],
        dependencies: { '@opentelemetry/api': '1.9.1' },
      }),
    );
    expect(await h.run(['telemetry', '--dir', '/app/ws/apps/api'])).toBe(0);
    expect(dependencies(h, '/app/ws/package.json')['@opentelemetry/api']).toBe('1.9.1');
    for (const peer of peers.slice(1)) {
      expect(dependencies(h, '/app/ws/package.json')[peer]).toBe(CLIENT_RANGES[peer]);
    }
  });

  it('records a root-overridden peer at the override spec, so npm installs it without EOVERRIDE', async () => {
    const h = await workspace();
    await put(
      h,
      '/app/ws/package.json',
      JSON.stringify({
        workspaces: ['apps/*'],
        overrides: {
          // A string value and an object's "." entry pin the peer itself:
          // npm accepts a direct dependency only at the override's exact spec.
          '@opentelemetry/api': '1.9.1',
          '@opentelemetry/resources': { '.': '2.9.0' },
          // Overrides only a CHILD of the peer, not the peer: the CLI range applies.
          '@opentelemetry/sdk-trace': { '@opentelemetry/core': '2.0.0' },
          // A reference to a root dependency that does not exist: not a usable spec.
          '@opentelemetry/context-async-hooks': '$@opentelemetry/context-async-hooks',
        },
      }),
    );
    expect(await h.run(['telemetry', '--dir', '/app/ws/apps/api'])).toBe(0);
    const root = dependencies(h, '/app/ws/package.json');
    expect(root['@opentelemetry/api']).toBe('1.9.1');
    expect(root['@opentelemetry/resources']).toBe('2.9.0');
    expect(root['@opentelemetry/sdk-trace']).toBe(CLIENT_RANGES['@opentelemetry/sdk-trace']);
    expect(root['@opentelemetry/context-async-hooks']).toBeUndefined();
    // The member keeps the CLI ranges even where they differ from the root
    // override (`~1.10.0` against `1.9.1`): the root entry is what places one copy.
    for (const peer of peers) {
      expect(dependencies(h, '/app/ws/apps/api/package.json')[peer]).toBe(CLIENT_RANGES[peer]);
    }
    const out = h.out.join('\n');
    expect(out).toContain('left @opentelemetry/context-async-hooks out of /app/ws/package.json');
    expect(out).not.toContain('left @opentelemetry/api');
  });

  it('leaves a peer pinned by a version-selector override to the user, writing nothing for it', async () => {
    const h = await workspace();
    // Measured with npm 11: whether `name@<range>` applies depends on the version
    // chosen — `~1.10.0` beside `@opentelemetry/api@1` is refused (EOVERRIDE), and
    // `1.9.1` beside `@opentelemetry/api@2` is refused too — so neither spec is safe.
    await put(
      h,
      '/app/ws/package.json',
      JSON.stringify({ workspaces: ['apps/*'], overrides: { '@opentelemetry/api@1': '1.9.1' } }),
    );
    expect(await h.run(['telemetry', '--dir', '/app/ws/apps/api'])).toBe(0);
    const root = dependencies(h, '/app/ws/package.json');
    expect(root['@opentelemetry/api']).toBeUndefined();
    expect(root['@opentelemetry/resources']).toBe(CLIENT_RANGES['@opentelemetry/resources']);
    expect(h.out.join('\n')).toContain(
      'left @opentelemetry/api out of /app/ws/package.json: its "overrides" pins it only for some versions',
    );
  });

  it('treats several override rules for one peer as conditional, whatever their order', async () => {
    for (const overrides of [
      { '@opentelemetry/resources@1': '1.30.0', '@opentelemetry/resources@2': '2.9.0' },
      { '@opentelemetry/resources': '2.9.0', '@opentelemetry/resources@1': '1.30.0' },
      { '@opentelemetry/resources@1': '1.30.0', '@opentelemetry/resources': '2.9.0' },
    ]) {
      const h = await workspace();
      await put(h, '/app/ws/package.json', JSON.stringify({ workspaces: ['apps/*'], overrides }));
      expect(await h.run(['telemetry', '--dir', '/app/ws/apps/api'])).toBe(0);
      expect(dependencies(h, '/app/ws/package.json')['@opentelemetry/resources']).toBeUndefined();
      expect(h.out.join('\n')).toContain(
        'left @opentelemetry/resources out of /app/ws/package.json: its "overrides" pins it only for some versions',
      );
    }
  });

  it('moves a dev-only peer pin to dependencies and keeps an optional one, root and member', async () => {
    const h = await workspace();
    // `npm install --omit=dev` drops devDependencies, so a runtime peer declared
    // only there is moved, pin unchanged; optionalDependencies survive it.
    await put(
      h,
      '/app/ws/package.json',
      JSON.stringify({
        workspaces: ['apps/*'],
        devDependencies: { '@opentelemetry/api': '1.9.0', prettier: '^3' },
        optionalDependencies: { '@opentelemetry/resources': '2.9.0' },
      }),
    );
    const member = JSON.parse(h.read('/app/ws/apps/api/package.json')) as Record<string, unknown>;
    await put(
      h,
      '/app/ws/apps/api/package.json',
      JSON.stringify({ ...member, devDependencies: { '@opentelemetry/api': '1.9.0' } }),
    );
    expect(await h.run(['telemetry', '--dir', '/app/ws/apps/api'])).toBe(0);
    for (const path of ['/app/ws/package.json', '/app/ws/apps/api/package.json']) {
      const manifest = JSON.parse(h.read(path)) as {
        dependencies: Record<string, string>;
        devDependencies: Record<string, string>;
      };
      expect(manifest.dependencies['@opentelemetry/api'], path).toBe('1.9.0');
      expect(manifest.devDependencies['@opentelemetry/api'], path).toBeUndefined();
      expect(h.out.join('\n')).toContain(
        `moved @opentelemetry/api from devDependencies to dependencies in ${path}`,
      );
    }
    const root = JSON.parse(h.read('/app/ws/package.json')) as {
      dependencies: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    // Unrelated development pins stay where they are.
    expect(root.devDependencies['prettier']).toBe('^3');
    expect(root.dependencies['@opentelemetry/resources']).toBeUndefined();
    expect(root.dependencies['@opentelemetry/sdk-trace']).toBe(
      CLIENT_RANGES['@opentelemetry/sdk-trace'],
    );
  });

  it('keeps the root entry at the CLI range and names a member pinned at another spec', async () => {
    const h = await workspace();
    // The root entry is what keeps the hoisted framework package inside its peer
    // range; measured with npm 11, a member at 5.4.1 beside it keeps a second
    // copy, so the CLI says so instead of staying silent.
    const member = JSON.parse(h.read('/app/ws/apps/api/package.json')) as {
      dependencies: Record<string, string>;
    };
    await put(
      h,
      '/app/ws/apps/api/package.json',
      JSON.stringify({
        ...member,
        dependencies: { ...member.dependencies, '@opentelemetry/api': '1.9.0' },
      }),
    );
    const manifest = JSON.parse(h.read('/app/ws/setu.workspace.json')) as {
      members: Record<string, unknown>[];
    };
    const worker = { ...manifest.members[0]!, name: 'worker', port: 4999 };
    await put(
      h,
      '/app/ws/setu.workspace.json',
      JSON.stringify({ ...manifest, members: [...manifest.members, worker] }),
    );
    await put(
      h,
      '/app/ws/apps/worker/package.json',
      JSON.stringify({
        name: 'worker',
        // A sibling's dev pin is installed too, and so splits the copy as well.
        devDependencies: { '@opentelemetry/resources': '2.9.0' },
        // Equal to the CLI range: no conflict, so the root entry is still written.
        dependencies: {
          '@opentelemetry/sdk-trace': CLIENT_RANGES['@opentelemetry/sdk-trace'],
        },
      }),
    );
    expect(await h.run(['telemetry', '--dir', '/app/ws/apps/api'])).toBe(0);
    const root = dependencies(h, '/app/ws/package.json');
    for (const peer of peers) expect(root[peer], peer).toBe(CLIENT_RANGES[peer]);
    // The member keeps its own pin.
    expect(dependencies(h, '/app/ws/apps/api/package.json')['@opentelemetry/api']).toBe('1.9.0');
    const out = h.out.join('\n');
    expect(out).toContain(
      'note: /app/ws/apps/api/package.json pins @opentelemetry/api at 1.9.0; the root entry keeps',
    );
    expect(out).toContain(
      '/app/ws/apps/worker/package.json pins @opentelemetry/resources at 2.9.0',
    );
    // A sibling pinned at exactly the CLI range is no conflict and draws no note.
    expect(out).not.toContain('pins @opentelemetry/sdk-trace');
  });

  it('treats a peerDependencies pin as present, root and member', async () => {
    const h = await workspace();
    // Measured with npm 11 and Bun 1.4: both install a project's own peer entry,
    // so a dependencies entry beside it would replace its pin.
    await put(
      h,
      '/app/ws/package.json',
      JSON.stringify({
        workspaces: ['apps/*'],
        peerDependencies: { '@opentelemetry/api': '1.9.0' },
      }),
    );
    const member = JSON.parse(h.read('/app/ws/apps/api/package.json')) as Record<string, unknown>;
    await put(
      h,
      '/app/ws/apps/api/package.json',
      JSON.stringify({ ...member, peerDependencies: { '@opentelemetry/resources': '2.9.0' } }),
    );
    expect(await h.run(['telemetry', '--dir', '/app/ws/apps/api'])).toBe(0);
    const root = JSON.parse(h.read('/app/ws/package.json')) as {
      dependencies: Record<string, string>;
      peerDependencies: Record<string, string>;
    };
    expect(root.dependencies['@opentelemetry/api']).toBeUndefined();
    expect(root.peerDependencies['@opentelemetry/api']).toBe('1.9.0');
    expect(
      dependencies(h, '/app/ws/apps/api/package.json')['@opentelemetry/resources'],
    ).toBeUndefined();
  });

  it('adds an optional peer declaration to dependencies at its own spec, keeping the declaration', async () => {
    const h = await workspace();
    // Measured with npm 11 and Bun 1.4: a peer marked optional in
    // peerDependenciesMeta installs nothing, so it is not yet a dependency.
    await put(
      h,
      '/app/ws/package.json',
      JSON.stringify({
        workspaces: ['apps/*'],
        peerDependencies: { '@opentelemetry/api': '1.9.0' },
        peerDependenciesMeta: { '@opentelemetry/api': { optional: true } },
      }),
    );
    expect(await h.run(['telemetry', '--dir', '/app/ws/apps/api'])).toBe(0);
    const root = JSON.parse(h.read('/app/ws/package.json')) as {
      dependencies: Record<string, string>;
      peerDependencies: Record<string, string>;
    };
    expect(root.dependencies['@opentelemetry/api']).toBe('1.9.0');
    expect(root.peerDependencies['@opentelemetry/api']).toBe('1.9.0');
  });

  it('reads a root package.json that starts with a byte-order mark', async () => {
    const h = await workspace();
    await put(h, '/app/ws/package.json', `\uFEFF${JSON.stringify({ workspaces: ['apps/*'] })}`);
    expect(await h.run(['telemetry', '--dir', '/app/ws/apps/api'])).toBe(0);
    for (const peer of peers) {
      expect(dependencies(h, '/app/ws/package.json')[peer]).toBe(CLIENT_RANGES[peer]);
    }
  });

  it('says nothing about a reference override whose root dependency already exists', async () => {
    const h = await workspace();
    await put(
      h,
      '/app/ws/package.json',
      JSON.stringify({
        workspaces: ['apps/*'],
        dependencies: { '@opentelemetry/api': '1.9.1' },
        overrides: { '@opentelemetry/api': '$@opentelemetry/api' },
      }),
    );
    expect(await h.run(['telemetry', '--dir', '/app/ws/apps/api'])).toBe(0);
    expect(dependencies(h, '/app/ws/package.json')['@opentelemetry/api']).toBe('1.9.1');
    expect(h.out.join('\n')).not.toContain('left ');
  });

  it('ignores an overrides value that is not an object', async () => {
    const h = await workspace();
    await put(h, '/app/ws/package.json', JSON.stringify({ workspaces: ['apps/*'], overrides: [] }));
    expect(await h.run(['telemetry', '--dir', '/app/ws/apps/api'])).toBe(0);
    for (const peer of peers) {
      expect(dependencies(h, '/app/ws/package.json')[peer]).toBe(CLIENT_RANGES[peer]);
    }
    expect(h.out.join('\n')).not.toContain('left ');
  });

  it('places transport-selected ioredis in root dependencies too', async () => {
    const h = await workspace();
    const manifest = JSON.parse(h.read('/app/ws/setu.workspace.json')) as Record<string, unknown>;
    await put(h, '/app/ws/setu.workspace.json', JSON.stringify({ ...manifest, broker: 'redis' }));
    expect(await h.run(['cache', '--dir', '/app/ws/apps/api'])).toBe(0);
    expect(dependencies(h, '/app/ws/package.json')['ioredis']).toBe(CLIENT_RANGES['ioredis']);
  });

  it('places manifest-selected node-redis in root and member dependencies too', async () => {
    const h = await workspace();
    const manifest = JSON.parse(h.read('/app/ws/setu.workspace.json')) as Record<string, unknown>;
    await put(
      h,
      '/app/ws/setu.workspace.json',
      JSON.stringify({ ...manifest, broker: 'redis', redisClient: 'node-redis' }),
    );
    expect(await h.run(['cache', '--dir', '/app/ws/apps/api'])).toBe(0);
    for (const path of ['/app/ws/package.json', '/app/ws/apps/api/package.json']) {
      expect(dependencies(h, path)['redis']).toBe(CLIENT_RANGES['redis']);
      expect(dependencies(h, path)['ioredis']).toBeUndefined();
    }
  });

  it('reports both paths in dry-run and writes nothing', async () => {
    const h = await workspace();
    const writes = h.fs.projectWrites.length;
    expect(await h.run(['telemetry', '--dir', '/app/ws/apps/api', '--dry-run'])).toBe(0);
    expect(h.fs.projectWrites.length).toBe(writes);
    expect(h.out).toContain('would update /app/ws/package.json');
    expect(h.out).toContain('would update /app/ws/apps/api/package.json');
  });

  it('leaves a Deno workspace root unchanged, even if it carries package.json', async () => {
    const h = await workspace('deno');
    await put(h, '/app/ws/package.json', '{}');
    const before = h.read('/app/ws/deno.json');
    expect(await h.run(['telemetry', '--dir', '/app/ws/apps/api'])).toBe(0);
    expect(h.read('/app/ws/package.json')).toBe('{}');
    expect(h.read('/app/ws/deno.json')).toBe(before);
    expect(h.read('/app/ws/apps/api/deno.json')).toContain('@opentelemetry/api');
  });

  it('does not reach an unrelated ancestor from a standalone project', async () => {
    const h = harness({ '/package.json': '{}', '/app/package.json': '{}' });
    expect(await h.run(['telemetry'])).toBe(0);
    expect(h.read('/package.json')).toBe('{}');
    expect(dependencies(h, '/app/package.json')['@opentelemetry/api']).toBe(
      CLIENT_RANGES['@opentelemetry/api'],
    );
  });

  it('keeps the member-only behavior when the root package.json is missing', async () => {
    const h = await workspace();
    await h.fs.rm('/app/ws/package.json');
    expect(await h.run(['telemetry', '--dir', '/app/ws/apps/api'])).toBe(0);
    expect(h.fs.has('/app/ws/package.json')).toBe(false);
    expect(dependencies(h, '/app/ws/apps/api/package.json')['@opentelemetry/api']).toBe(
      CLIENT_RANGES['@opentelemetry/api'],
    );
  });

  for (const [source, refusal] of [
    ['not json', 'Cannot read /app/ws/package.json as JSON'],
    ['{ /* keep */ "workspaces": ["apps/*"], }', '/app/ws/package.json is JSONC'],
  ]) {
    it(`refuses ${refusal} before writing either manifest`, async () => {
      const h = await workspace();
      await put(h, '/app/ws/package.json', source!);
      const writes = h.fs.projectWrites.length;
      expect(await h.run(['telemetry', '--dir', '/app/ws/apps/api'])).toBe(1);
      expect(h.err.join('\n')).toContain(refusal);
      expect(h.fs.projectWrites.length).toBe(writes);
    });
  }

  it('reports an unreadable root file by name before any writes', async () => {
    const h = await workspace();
    const read = h.fs.readFile.bind(h.fs);
    h.fs.readFile = (path) =>
      path === '/app/ws/package.json' ? Promise.reject(new Error('access denied')) : read(path);
    const writes = h.fs.projectWrites.length;
    expect(await h.run(['telemetry', '--dir', '/app/ws/apps/api'])).toBe(1);
    expect(h.err.join('\n')).toContain('Cannot read /app/ws/package.json as JSON');
    expect(h.fs.projectWrites.length).toBe(writes);
  });
});

const DENO_MANIFEST = JSON.stringify(
  {
    tasks: { start: 'deno run main.ts' },
    imports: { '@setu-ts/kernel': 'jsr:@setu-ts/kernel@^1' },
  },
  null,
  2,
);

/**
 * A class-based project's manifest. A real one pins `decorator-plugin` — that pin is
 * what selects the class-based generator — so a fixture pairing the class-based
 * config with the bare manifest describes a project that cannot exist.
 */
const CLASS_BASED_MANIFEST = JSON.stringify(
  {
    tasks: { start: 'deno run main.ts' },
    imports: {
      '@setu-ts/decorator-plugin': 'jsr:@setu-ts/decorator-plugin@^1',
      '@setu-ts/kernel': 'jsr:@setu-ts/kernel@^1',
    },
  },
  null,
  2,
);

/** The class-based config with its decorator wiring removed: a functional scaffold. */
const FUNCTIONAL_CONFIG = `import { createApplication } from '@setu-ts/kernel';

export function createApp(
  _env?: Readonly<Record<string, unknown>>,
  devtool?: { plugins?: readonly IPlugin[] },
) {
  return createApplication({
    plugins: [
      ...(devtool?.plugins ?? []),
    ],
  });
}
`;

const CLASS_BASED_INGRESS_CONFIG = `import { createApplication } from '@setu-ts/kernel';
import { DecoratorPlugin } from '@setu-ts/decorator-plugin';
import { INGRESS_HANDLERS } from './src/ingress/index.ts';

export function createApp(
  _env?: Readonly<Record<string, unknown>>,
  devtool?: { plugins?: readonly IPlugin[] },
) {
  return createApplication({
    plugins: [
      DecoratorPlugin({
        ingress: [...INGRESS_HANDLERS],
      }),
      ...(devtool?.plugins ?? []),
    ],
  });
}
`;

describe('resolveAddablePackage', () => {
  for (const name of ['view', '@setu-ts/view-plugin', 'localization', 'idempotency']) {
    it(`add ${name} succeeds`, async () => {
      const h = harness({ '/app/deno.json': DENO_MANIFEST });
      expect(await h.run([name])).toBe(0);
    });
  }
  for (const name of ['diagnostics', '@setu-ts/diagnostics-plugin']) {
    it(`refuses ${name} with devtool enable guidance`, async () => {
      const h = harness({ '/app/deno.json': DENO_MANIFEST });
      expect(await h.run([name])).toBe(2);
      expect(h.err.join('\n')).toContain(
        `\`@setu-ts/diagnostics-plugin\` is installed and wired by \`deno run -A --no-lock npm:@setu-ts/cli@${VERSION} devtool enable\`.`,
      );
      expect(h.fs.projectWrites).toEqual([]);
    });
  }
  it("gives the devtool guidance despite another package's flags (review round 3)", async () => {
    const h = harness({ '/app/package.json': '{}' });
    expect(
      await h.run(['diagnostics', 'database', '--type', 'drizzle', '--dialect', 'sqlite']),
    ).toBe(2);
    expect(h.err.join('\n')).toContain('devtool enable');
    expect(h.err.join('\n')).not.toContain('--dialect requires');
  });
  it('names the Node runner in the devtool guidance on a Node project (review round 2)', async () => {
    for (const args of [['diagnostics'], ['diagnostics', 'cache']]) {
      const h = harness({ '/app/package.json': '{}' });
      expect(await h.run(args)).toBe(2);
      expect(h.err.join('\n')).toContain(`npx @setu-ts/cli@${VERSION} devtool enable`);
      expect(h.err.join('\n')).not.toContain('deno run');
    }
  });
  const inserted = [
    ['worker-pool', 'WorkerPoolPlugin'],
    ['secrets', 'SecretsPlugin'],
    ['resilience', 'ResiliencePlugin'],
    ['view', 'ViewPlugin'],
    ['idempotency', 'IdempotencyPlugin'],
  ] as const;
  for (const [name, symbol] of inserted) {
    it(`inserts ${symbol} once and a second add is idempotent`, async () => {
      const h = harness({
        '/app/deno.json': DENO_MANIFEST,
        '/app/setu.config.ts': FUNCTIONAL_CONFIG,
      });
      expect(await h.run([name])).toBe(0);
      const config = h.read('/app/setu.config.ts');
      expect(config.split(`${symbol}()`).length - 1).toBe(1);
      expect(await h.run([name])).toBe(0);
      expect(h.read('/app/setu.config.ts')).toBe(config);
    });
  }
  it('inserts StoragePlugin with its provider once and a second add is idempotent', async () => {
    const h = harness({
      '/app/deno.json': DENO_MANIFEST,
      '/app/setu.config.ts': FUNCTIONAL_CONFIG,
    });
    expect(await h.run(['storage'])).toBe(0);
    const config = h.read('/app/setu.config.ts');
    expect(config.split("StoragePlugin({ provider: 'memory' })").length - 1).toBe(1);
    expect(await h.run(['storage'])).toBe(0);
    expect(h.read('/app/setu.config.ts')).toBe(config);
  });
  it('inserts MailPlugin with a sender once and a second add is idempotent', async () => {
    const h = harness({
      '/app/deno.json': DENO_MANIFEST,
      '/app/setu.config.ts': FUNCTIONAL_CONFIG,
    });
    expect(await h.run(['mail'])).toBe(0);
    const config = h.read('/app/setu.config.ts');
    expect(config.match(/MailPlugin\(\{/g)).toHaveLength(1);
    expect(config).toContain("from: process.env.MAIL_FROM || 'no-reply@example.com'");
    expect(await h.run(['mail'])).toBe(0);
    expect(h.read('/app/setu.config.ts')).toBe(config);
  });
  it('registers LoggerPlugin() and imports its package on add logger', async () => {
    const h = harness({
      '/app/deno.json': DENO_MANIFEST,
      '/app/setu.config.ts': FUNCTIONAL_CONFIG,
    });
    expect(await h.run(['logger'])).toBe(0);
    const config = h.read('/app/setu.config.ts');
    expect(config).toContain('LoggerPlugin(),');
    expect(config).toContain("import { LoggerPlugin } from '@setu-ts/logger-plugin';");
  });
  it('leaves a starter config unchanged on add logger: the starter registers the logger', async () => {
    for (const [pkg, symbol] of [
      ['rest-starter', 'createRestApp'],
      ['microservice-starter', 'createMicroserviceApp'],
    ]) {
      const starter = `import { ${symbol} } from '@setu-ts/${pkg}';\nexport function createApp() {\n  return ${symbol}({});\n}\n`;
      const h = harness({ '/app/deno.json': DENO_MANIFEST, '/app/setu.config.ts': starter });
      expect(await h.run(['logger']), pkg).toBe(0);
      expect(h.read('/app/setu.config.ts'), pkg).toBe(starter);
      expect(h.out.join('\n'), pkg).toContain(
        `${symbol} owns this plugin; configure its logger arm in setu.config.ts.`,
      );
    }
  });
  for (const [name, line] of [
    ['localization', "LocalizationPlugin({ supportedLocales: ['en'], catalogues: { en: {} } })"],
  ]) {
    it(`prints the ${name} choice and preserves config bytes`, async () => {
      const h = harness({
        '/app/deno.json': DENO_MANIFEST,
        '/app/setu.config.ts': FUNCTIONAL_CONFIG,
      });
      expect(await h.run([name])).toBe(0);
      expect(h.out.join('\n')).toContain(line);
      expect(h.read('/app/setu.config.ts')).toBe(FUNCTIONAL_CONFIG);
      expect(await h.run([name])).toBe(0);
      expect(h.read('/app/setu.config.ts')).toBe(FUNCTIONAL_CONFIG);
    });
  }
  it('writes the bare telemetry call and keeps it on a second add', async () => {
    const h = harness({
      '/app/deno.json': DENO_MANIFEST,
      '/app/setu.config.ts': FUNCTIONAL_CONFIG,
    });
    expect(await h.run(['telemetry'])).toBe(0);
    const config = h.read('/app/setu.config.ts');
    expect(config).toContain(
      "TelemetryPlugin({ excludePaths: ['/live', '/ready', '/health', '/metrics'] }),",
    );
    expect(config.split('TelemetryPlugin({').length - 1).toBe(1);
    expect(h.out.join('\n')).toContain(
      "  setu.config.ts now registers TelemetryPlugin({ excludePaths: ['/live', '/ready', '/health', '/metrics'] }).",
    );
    expect(await h.run(['telemetry'])).toBe(0);
    expect(h.read('/app/setu.config.ts')).toBe(config);
  });
  it('accepts the testing package by short and full name', () => {
    expect(resolveAddablePackage('testing')).toBe('testing');
    expect(resolveAddablePackage('@setu-ts/testing')).toBe('testing');
  });
  it('accepts a short name', () => {
    expect(resolveAddablePackage('auth')).toBe('auth-plugin');
  });

  it('accepts the full specifier, so both spellings are one command', () => {
    expect(resolveAddablePackage('@setu-ts/auth-plugin')).toBe('auth-plugin');
  });

  it('accepts the bare package name', () => {
    expect(resolveAddablePackage('auth-plugin')).toBe('auth-plugin');
  });

  it('refuses a name it does not know', () => {
    // The range this writes is the CLI's OWN version, which is only correct for
    // packages released as one version with it — so a typo has to be refused
    // rather than pinned to a version that does not exist.
    expect(resolveAddablePackage('authh')).toBeUndefined();
    expect(resolveAddablePackage('@setu-ts/express')).toBeUndefined();
  });

  it('covers every gate a schematic can declare', () => {
    // DERIVED from the registry, not a hand-written list. The list version had
    // already gone stale — it still named `decorator`, which stopped being a
    // gate on this branch — and it could not have noticed a NEWLY gated
    // schematic whose plugin is missing here, which is the failure it exists to
    // prevent: `setu generate` would name a command that then refuses.
    // Conditional gates are evaluated over the installed sets that reach each arm,
    // so a gate naming a package only in some compositions (`common` for
    // `migration`) is covered too.
    const sets: readonly ReadonlySet<string>[] = [
      new Set(),
      new Set(['database-plugin']),
      new Set(['decorator-plugin', 'di-plugin']),
    ];
    const gates = listSchematics()
      .flatMap(({ requiresPlugin, requiresPluginWhen }) => [
        requiresPlugin,
        ...sets.map((installed) => requiresPluginWhen?.(installed)),
      ])
      .filter((plugin): plugin is string => plugin !== undefined);

    expect(gates.length, 'no gated schematics — this check would be vacuous').toBeGreaterThan(0);
    for (const plugin of gates) {
      expect(resolveAddablePackage(plugin), plugin).toBe(plugin);
    }
  });
});

describe('setu add common', () => {
  it('pins common, the package a generated migration runner imports', async () => {
    const h = harness({ '/app/deno.json': DENO_MANIFEST });
    expect(await h.run(['common'])).toBe(0);
    expect(JSON.parse(h.read('/app/deno.json')).imports['@setu-ts/common']).toBe(
      `npm:@setu-ts/common@^${VERSION}`,
    );
  });
});

describe('setu add testing', () => {
  it('pins testing in the Deno import map', async () => {
    const h = harness({ '/app/deno.json': DENO_MANIFEST });
    expect(await h.run(['testing'])).toBe(0);
    expect(JSON.parse(h.read('/app/deno.json')).imports['@setu-ts/testing']).toBe(
      `npm:@setu-ts/testing@^${VERSION}`,
    );
  });

  for (const start of ['tsx main.ts', 'bun run main.ts']) {
    it(`uses devDependencies on the ${start} target`, async () => {
      const h = harness({ '/app/package.json': JSON.stringify({ scripts: { start } }) });
      expect(await h.run(['testing'])).toBe(0);
      const manifest = JSON.parse(h.read('/app/package.json'));
      expect(manifest.devDependencies['@setu-ts/testing']).toBe(`^${VERSION}`);
      expect(manifest.dependencies?.['@setu-ts/testing']).toBeUndefined();
    });
  }

  it('does not pin a package twice when the other npm section already holds it', async () => {
    // A scaffold may list a package in one section while `add` writes the
    // other; writing it again would pin it in both.
    const range = `^${VERSION}`;
    const npm = JSON.stringify(
      { scripts: { start: 'tsx main.ts' }, dependencies: { '@setu-ts/testing': range } },
      null,
      2,
    );
    const h = harness({ '/app/package.json': npm });
    expect(await h.run(['testing'])).toBe(0);
    expect(h.read('/app/package.json')).toBe(npm);
    expect(h.out.join('\n')).toContain('already installed');
  });
});

describe('pinnedInOtherNpmSection', () => {
  const range = 'npm:@jsr/setu-ts__x@^1';
  it('answers only for package.json, the opposite section and the identical range', () => {
    const both = JSON.stringify({ dependencies: { x: range }, devDependencies: { y: range } });
    expect(pinnedInOtherNpmSection(both, 'package.json', 'devDependencies', 'x', range)).toBe(true);
    expect(pinnedInOtherNpmSection(both, 'package.json', 'dependencies', 'y', range)).toBe(true);
    expect(pinnedInOtherNpmSection(both, 'package.json', 'dependencies', 'x', range)).toBe(false);
    expect(pinnedInOtherNpmSection(both, 'package.json', 'devDependencies', 'x', 'other')).toBe(
      false,
    );
    expect(pinnedInOtherNpmSection(both, 'deno.json', 'devDependencies', 'x', range)).toBe(false);
    expect(pinnedInOtherNpmSection('{}', 'package.json', 'devDependencies', 'x', range)).toBe(
      false,
    );
    expect(pinnedInOtherNpmSection('{not json', 'package.json', 'dependencies', 'x', range)).toBe(
      false,
    );
  });
});

describe('withDependency', () => {
  it('adds the entry and keeps the rest of the manifest', () => {
    const updated = withDependency(DENO_MANIFEST, 'imports', '@setu-ts/auth-plugin', 'jsr:x@^1');
    const parsed = JSON.parse(updated ?? '') as {
      tasks: Record<string, string>;
      imports: Record<string, string>;
    };

    expect(parsed.imports['@setu-ts/auth-plugin']).toBe('jsr:x@^1');
    expect(parsed.imports['@setu-ts/kernel']).toBe('jsr:@setu-ts/kernel@^1');
    expect(parsed.tasks['start']).toBe('deno run main.ts');
  });

  it('keeps a sorted map sorted', () => {
    const updated = withDependency(DENO_MANIFEST, 'imports', '@setu-ts/audit-plugin', 'jsr:x@^1');
    const keys = Object.keys(
      (JSON.parse(updated ?? '') as { imports: Record<string, string> }).imports,
    );
    expect(keys).toEqual([...keys].sort());
  });

  it('inserts one line after the framework group without moving existing keys', () => {
    const source = `${JSON.stringify(
      {
        imports: {
          '@setu-ts/common': 'common',
          '@setu-ts/kernel': 'kernel',
          '@setu-ts/runtime': 'runtime',
          '@std/expect': 'expect',
        },
      },
      null,
      2,
    )}\n`;
    const updated = withDependency(source, 'imports', '@setu-ts/cache-plugin', 'cache')!;
    const added = '    "@setu-ts/cache-plugin": "cache",\n';
    expect(updated.replace(added, '')).toBe(source);
  });

  it('updates an existing value in place', () => {
    const source = JSON.stringify({ imports: { z: 'old', a: 'a' } });
    expect(Object.keys(JSON.parse(withDependency(source, 'imports', 'z', 'new')!).imports)).toEqual(
      ['z', 'a'],
    );
  });

  it('appends an unscoped entry to an unsorted map', () => {
    const source = JSON.stringify({ imports: { z: 'z', a: 'a' } });
    expect(Object.keys(JSON.parse(withDependency(source, 'imports', 'b', 'b')!).imports)).toEqual([
      'z',
      'a',
      'b',
    ]);
  });

  it('reports no change when the entry is already present with that value', () => {
    const once = withDependency(DENO_MANIFEST, 'imports', '@setu-ts/auth-plugin', 'jsr:x@^1');
    expect(
      withDependency(once ?? '', 'imports', '@setu-ts/auth-plugin', 'jsr:x@^1'),
    ).toBeUndefined();
  });

  it('creates the section when the manifest has none', () => {
    const updated = withDependency('{}', 'imports', '@setu-ts/auth-plugin', 'jsr:x@^1');
    expect(JSON.parse(updated ?? '')).toEqual({ imports: { '@setu-ts/auth-plugin': 'jsr:x@^1' } });
  });
});

describe('withPluginWiring', () => {
  it('renders a long factory-mode registration across the lines the project formats at', async () => {
    const { withFactoryRegistration } = await import('../../../src/commands/add.ts');
    const fs = createFakeFs();
    const deps = {
      warnAboutAncestorManifest: () => {},
      secret: generateSecret,
      fs,
      cwd: '/',
      log: () => {},
      error: () => {},
    };
    expect(await runNewCommand(parseArgs(['shop', '--template', 'full-stack']), deps)).toBe(0);
    // A transactional registration beside agent-runs is far wider than the line
    // the project formats at: it breaks `app.register(` and the factory call onto
    // their own lines the way `deno fmt` breaks them, not as one over-wide line.
    const rendered = withFactoryRegistration(
      fs.read('/shop/setu.config.ts'),
      'idempotency-plugin',
      '{ transactional: { store: createDatabaseIdempotencyStore(), purge: { schedule: false } } }',
    );
    expect(rendered).toContain(
      [
        '  app.register(',
        '    IdempotencyPlugin({',
        '      transactional: { store: createDatabaseIdempotencyStore(), purge: { schedule: false } },',
        '    }),',
        '  );',
      ].join('\n'),
    );
  });
  it('V12-3 refuses ambiguous full-stack loop edits and preserves an aliased binding', async () => {
    const { withFactoryRegistration } = await import('../../../src/commands/add.ts');
    const fs = createFakeFs();
    const deps = {
      warnAboutAncestorManifest: () => {},
      secret: generateSecret,
      fs,
      cwd: '/',
      log: () => {},
      error: () => {},
    };
    expect(await runNewCommand(parseArgs(['shop', '--template', 'full-stack']), deps)).toBe(0);
    const source = fs.read('/shop/setu.config.ts');
    const loop = 'for (const generated of GENERATED_PLUGINS) app.register(generated);';
    expect(
      withFactoryRegistration(source.replace(loop, `${loop}\n  ${loop}`), 'worker-pool-plugin'),
    ).toBeUndefined();
    const alias = `import { WorkerPoolPlugin as Pool } from '@setu-ts/worker-pool-plugin';\n${source}`;
    expect(withFactoryRegistration(alias, 'worker-pool-plugin')).toContain('app.register(Pool());');
    expect(
      withFactoryRegistration(
        alias.replace(loop, `app.register(Pool());\n  ${loop}`),
        'worker-pool-plugin',
      ),
    ).toBeUndefined();
  });
  it('L4 removes unused wiring metadata and fixture injection', async () => {
    const source = await nodeFs.readFile(
      new URL('../../../src/commands/add.ts', import.meta.url),
      'utf8',
    );
    const ast = ts.createSourceFile('add.ts', source, ts.ScriptTarget.Latest, true);
    const helper = ast.statements.find(
      (node) => ts.isFunctionDeclaration(node) && node.name?.text === 'withPluginWiring',
    );
    expect(helper && ts.isFunctionDeclaration(helper) && helper.parameters.length).toBe(5);
    const wirings = await nodeFs.readFile(
      new URL('../../../src/utils/plugin-wirings.ts', import.meta.url),
      'utf8',
    );
    const wiringsAst = ts.createSourceFile(
      'plugin-wirings.ts',
      wirings,
      ts.ScriptTarget.Latest,
      true,
    );
    const wiring = wiringsAst.statements.find(
      (node) => ts.isInterfaceDeclaration(node) && node.name.text === 'IPluginWiring',
    );
    expect(wiring && ts.isInterfaceDeclaration(wiring) && wiring.members.length).toBe(1);
    expect(source).not.toContain('if (backendLine === undefined)');
  });
  // Codex review (M111d): an npm-target scaffold is Prettier-formatted, which
  // puts a short plugin array on ONE line — so an anchor matched only as its own
  // line left `setu new demo` → `setu add cache` writing the dependency and
  // wiring nothing.
  it('wires a provider into the default (Prettier-formatted) Node scaffold', async () => {
    const fs = createFakeFs();
    const quiet = { fs, log: () => {}, error: () => {} };
    expect(
      await runNewCommand(parseArgs(['demo']), {
        warnAboutAncestorManifest: () => {},
        secret: generateSecret,
        ...quiet,
        cwd: '/',
      }),
    ).toBe(0);
    const before = fs.read('/demo/setu.config.ts');
    expect(before).toMatch(/plugins: \[[\s\S]*\.\.\.\(devtool\?\.plugins \?\? \[\]\)/);

    expect(
      await runAddCommand(parseArgs(['cache']), {
        warnAboutAncestorManifest: () => {},
        ...quiet,
        cwd: '/demo',
      }),
    ).toBe(0);
    const after = fs.read('/demo/setu.config.ts');
    expect(after).toContain("import { CachePlugin } from '@setu-ts/cache-plugin';");
    expect(after).toMatch(/CachePlugin\(\),\s+\.\.\.\(devtool\?\.plugins \?\? \[\]\)/);
  });

  it('refuses a factory carrying the spread twice', () => {
    const doubled = CLASS_BASED_INGRESS_CONFIG.replace(
      '...(devtool?.plugins ?? []),',
      '...(devtool?.plugins ?? []),\n      ...(devtool?.plugins ?? []),',
    );
    expect(doubled).not.toBe(CLASS_BASED_INGRESS_CONFIG);
    expect(withPluginWiring(doubled, 'cache-plugin')).toBeUndefined();
  });

  it('preserves inline, commented and incomplete anchors, and ignores commented calls', () => {
    for (const source of [
      'const plugins = [...(devtool?.plugins ?? []),];',
      '// ...(devtool?.plugins ?? []),',
      '/*\n...(devtool?.plugins ?? []),\n*/',
      "'unterminated\n...(devtool?.plugins ?? []),",
    ])
      expect(withPluginWiring(source, 'cache-plugin')).toBeUndefined();
    const source =
      '// CachePlugin()\n// ...(devtool?.plugins ?? []),\n' + CLASS_BASED_INGRESS_CONFIG;
    const result = withPluginWiring(source, 'cache-plugin')!;
    expect(result).toContain('// ...(devtool?.plugins ?? []),\n');
    expect(result).toContain('      CachePlugin(),\n      ...(devtool?.plugins ?? []),');
  });
  // Audit L1: a plugin built once at module scope and listed by name is already
  // registered. Checking only the factory body inserted a second call, and the kernel
  // then refused the duplicate plugin name at boot.
  it('does not wire a provider the file already constructs outside the factory', () => {
    const source =
      "import { CachePlugin } from '@setu-ts/cache-plugin';\n" +
      'const cachePlugin = CachePlugin();\n' +
      CLASS_BASED_INGRESS_CONFIG.replace(
        '...(devtool?.plugins ?? []),',
        'cachePlugin,\n      ...(devtool?.plugins ?? []),',
      );
    expect(withPluginWiring(source, 'cache-plugin')).toBeUndefined();
  });

  // Security audit L1 (round 2): any reference is a use, not only a direct call.
  // Each spelling was a real bypass that registered the plugin twice.
  it('does not wire a provider the file already uses in any spelling', () => {
    const imported = "import { CachePlugin } from '@setu-ts/cache-plugin';\n";
    const listed = (prefix: string, item: string) =>
      prefix +
      CLASS_BASED_INGRESS_CONFIG.replace(
        '...(devtool?.plugins ?? []),',
        `${item}\n      ...(devtool?.plugins ?? []),`,
      );
    for (const [prefix, item] of [
      [`${imported}const cp = CachePlugin?.();\n`, 'cp,'],
      [`${imported}const cp = (0, CachePlugin)();\n`, 'cp,'],
      [`${imported}const cp = CachePlugin.call(undefined);\n`, 'cp,'],
      [`${imported}const make = CachePlugin;\n`, 'make(),'],
      ["import { CachePlugin } from './local.ts';\n", 'CachePlugin(),'],
      // Audit round 3: a second import form, a use hidden in a template
      // substitution, or a mention in a string all block the insert.
      [
        `${imported}import * as ns from '@setu-ts/cache-plugin';\nconst c = ns.CachePlugin();\n`,
        'c,',
      ],
      [
        `${imported}import * as ns from "@setu-ts/cache-plugin";\nconst c = ns.CachePlugin();\n`,
        'c,',
      ],
      [
        `${imported}const extra: unknown[] = [];\nconst t = \`\${extra.push(CachePlugin())}\`;\n`,
        '...extra,',
      ],
      [`${imported}const label = 'CachePlugin';\n`, ''],
      // Audit round 4: an escaped identifier or specifier, a `jsr:`/npm-compat
      // specifier, and any template literal (including one that hides a call
      // behind a nested opener) are refused rather than parsed.
      [imported, 'C\\u0061chePlugin(),'],
      [
        `${imported}import * as ns from '@setu-ts/cache\\u002dplugin';\nconst c = ns.CachePlugin();\n`,
        'c,',
      ],
      [
        `${imported}import * as ns from 'jsr:@setu-ts/cache-plugin@^0.8.0';\nconst c = ns.CachePlugin();\n`,
        'c,',
      ],
      [
        `${imported}import * as ns from 'npm:@jsr/setu-ts__cache-plugin@0.8.0';\nconst c = ns.CachePlugin();\n`,
        'c,',
      ],
      [`${imported}const opener = \`\${\`/*\`}\`;\nconst c = CachePlugin();\n// */\n`, 'c,'],
      // Audit round 5: a call after a U+2028/U+2029-terminated comment, behind a
      // hashbang or HTML-like comment, through a computed dynamic import, an
      // import-map alias, or in a private field — all refused.
      [`${imported}// note\u2028const c = CachePlugin();\n`, 'c,'],
      [`${imported}// note\u2029const c = CachePlugin();\n`, 'c,'],
      [`#!/* x\n${imported}const c = CachePlugin();\n// */\n`, 'c,'],
      [`${imported}<!-- /*\nconst c = CachePlugin();\n// */\n`, 'c,'],
      [
        `${imported}const ns = await import('@setu-ts/' + 'cache-plugin');\nns.CachePlugin();\n`,
        '',
      ],
      [`${imported}import * as cp from 'cachealias';\nconst c = cp.CachePlugin();\n`, 'c,'],
      [imported, 'éCachePlugin(),'],
    ] as const)
      expect(withPluginWiring(listed(prefix, item), 'cache-plugin'), prefix).toBeUndefined();
    // Its own import is not a use, and a commented call is not one either.
    expect(withPluginWiring(listed(imported, ''), 'cache-plugin')).toContain('CachePlugin(),');
    expect(withPluginWiring(listed(imported, '// CachePlugin(),'), 'cache-plugin')).toContain(
      '      CachePlugin(),\n      ...(devtool?.plugins ?? []),',
    );
  });

  // Audit round 4 (G-R4): refusing the insert on a possible use must not also
  // silence the guidance, or the plugin is left unregistered with nothing said.
  it('still prints registration guidance when only a string mentions the factory', async () => {
    const config =
      "import { CachePlugin } from '@setu-ts/cache-plugin';\n" +
      "export const note = 'see CachePlugin docs';\n" +
      CLASS_BASED_INGRESS_CONFIG;
    const h = harness({ '/app/deno.json': DENO_MANIFEST, '/app/setu.config.ts': config });
    expect(await h.run(['cache'])).toBe(0);
    expect(h.read('/app/setu.config.ts')).toBe(config);
    expect(h.out.join('\n')).toContain('Register CachePlugin() in setu.config.ts.');
  });

  // Audit round 5 (G-R5): a string, a hashbang or a non-ASCII identifier holding
  // the registration's text left the plugin unregistered with nothing printed.
  // Each is now refused AND the guidance prints; the config is left untouched.
  it('prints guidance and leaves the config alone for refused configurations', async () => {
    const imported = "import { CachePlugin } from '@setu-ts/cache-plugin';\n";
    for (const config of [
      imported + "export const note = 'CachePlugin()';\n" + CLASS_BASED_INGRESS_CONFIG,
      '#! CachePlugin()\n' + imported + CLASS_BASED_INGRESS_CONFIG,
      imported + 'const éCachePlugin = () => CachePlugin;\n' + CLASS_BASED_INGRESS_CONFIG,
    ]) {
      const h = harness({ '/app/deno.json': DENO_MANIFEST, '/app/setu.config.ts': config });
      expect(await h.run(['cache']), config).toBe(0);
      expect(h.read('/app/setu.config.ts'), config).toBe(config);
      expect(h.out.join('\n'), config).toContain('Register CachePlugin() in setu.config.ts.');
    }
  });

  it('counts the package only outside comments', () => {
    // A comment naming the package is not an import; counting it refused the wire.
    const source = '// install @setu-ts/cache-plugin first\n' + CLASS_BASED_INGRESS_CONFIG;
    expect(withPluginWiring(source, 'cache-plugin')).toContain('CachePlugin(),');
  });

  it('is not satisfied by a call to a different factory whose name ends the same', () => {
    // `RedisCachePlugin()` is not a `CachePlugin()` registration; a substring
    // match left the provider unwired AND suppressed the guidance line.
    const source = CLASS_BASED_INGRESS_CONFIG.replace(
      '...(devtool?.plugins ?? []),',
      'RedisCachePlugin(),\n      custom.CachePlugin(),\n      ...(devtool?.plugins ?? []),',
    );
    const result = withPluginWiring(source, 'cache-plugin');
    expect(result).toContain("import { CachePlugin } from '@setu-ts/cache-plugin';");
    expect(result).toContain('      CachePlugin(),\n      ...(devtool?.plugins ?? []),');
    expect(withPluginWiring(result!, 'cache-plugin')).toBeUndefined();
  });
  for (const [bare, symbol] of [
    ['cqrs-plugin', 'CqrsPlugin'],
    ['events-plugin', 'EventsPlugin'],
    ['messaging-plugin', 'MessagingPlugin'],
    ['queue-plugin', 'QueuePlugin'],
    ['scheduler-plugin', 'SchedulerPlugin'],
    ['websocket-plugin', 'WebSocketPlugin'],
    ['cache-plugin', 'CachePlugin'],
    ['health-plugin', 'HealthPlugin'],
    ['metrics-plugin', 'MetricsPlugin'],
    ['openapi-plugin', 'OpenApiPlugin'],
    ['sse-plugin', 'SsePlugin'],
    ['realtime-backplane-plugin', 'RealtimeBackplanePlugin'],
  ] as const) {
    it(`activates ${bare} in the generated class-based ingress config`, () => {
      const updated = withPluginWiring(CLASS_BASED_INGRESS_CONFIG, bare);

      expect(updated).toContain(`import { ${symbol} } from '@setu-ts/${bare}';`);
      expect(updated).toContain(`      ${symbol}(),`);
    });
  }

  it('does not rewrite a custom decorator config or a provider it already constructs', () => {
    const custom = CLASS_BASED_INGRESS_CONFIG.replace('...(devtool?.plugins ?? []),', '');
    expect(withPluginWiring(custom, 'events-plugin')).toBeUndefined();

    const once = withPluginWiring(CLASS_BASED_INGRESS_CONFIG, 'events-plugin') ?? '';
    expect(withPluginWiring(once, 'events-plugin')).toBeUndefined();
    expect(withPluginWiring(CLASS_BASED_INGRESS_CONFIG, 'auth-plugin')).toBeUndefined();
  });

  it('uses the same anchor in a functional config', () => {
    const functional = CLASS_BASED_INGRESS_CONFIG.replace('DecoratorPlugin({', 'OtherPlugin({');
    const updated = withPluginWiring(functional, 'websocket-plugin')!;
    expect(updated).toContain('WebSocketPlugin(),\n      ...(devtool?.plugins ?? []),');
  });

  it('preserves an unfamiliar import shape', () => {
    const source = `import * as events from '@setu-ts/events-plugin';\n${CLASS_BASED_INGRESS_CONFIG}`;
    expect(withPluginWiring(source, 'events-plugin')).toBeUndefined();
  });

  it('reuses a provider import that exists before its plugin construction is added', () => {
    const source = CLASS_BASED_INGRESS_CONFIG.replace(
      "import { INGRESS_HANDLERS } from './src/ingress/index.ts';",
      "import { EventsPlugin } from '@setu-ts/events-plugin';\n" +
        "import { INGRESS_HANDLERS } from './src/ingress/index.ts';",
    );
    const updated = withPluginWiring(source, 'events-plugin') ?? '';

    expect(
      updated.match(/import \{ EventsPlugin \} from '@setu-ts\/events-plugin';/g),
    ).toHaveLength(1);
    expect(updated).toContain('      EventsPlugin(),');
  });

  it('uses an aliased provider import for its generated construction', () => {
    const source = CLASS_BASED_INGRESS_CONFIG.replace(
      "import { INGRESS_HANDLERS } from './src/ingress/index.ts';",
      "import { EventsPlugin as AppEvents } from '@setu-ts/events-plugin';\n" +
        "import { INGRESS_HANDLERS } from './src/ingress/index.ts';",
    );
    const updated = withPluginWiring(source, 'events-plugin') ?? '';

    expect(updated).toContain(
      "import { EventsPlugin as AppEvents } from '@setu-ts/events-plugin';",
    );
    expect(updated).not.toContain("import { EventsPlugin } from '@setu-ts/events-plugin';");
    expect(updated).toContain('      AppEvents(),');
  });
});

describe('runAddCommand', () => {
  it('names every starter arm from the committed option interfaces without editing the config', async () => {
    const config =
      "import { createFullStackAppFromConfig } from '@setu-ts/full-stack-starter';\nexport async function createApp() {}\n";
    let count = 0;
    for (const tier of ['rest', 'microservice', 'full-stack']) {
      const options = await nodeFs.readFile(
        new URL(`../../../../starters/${tier}-starter/src/options.ts`, import.meta.url),
        'utf8',
      );
      for (const match of options.matchAll(/^\s+(\w+)\?: (\w+)PluginOptions(?: \| false)?;/gm)) {
        const stem = match[2]!;
        const bare = `${
          stem === 'OpenApi'
            ? 'openapi'
            : stem === 'WebSocket'
              ? 'websocket'
              : deriveNames(stem).kebab
        }-plugin`;
        const key = match[1]!;
        const arm = ['websocket', 'sse', 'backplane'].includes(key) ? `realtime.${key}` : key;
        const h = harness({ '/app/deno.json': DENO_MANIFEST, '/app/setu.config.ts': config });
        expect(await h.run([bare]), bare).toBe(0);
        const seam = addSeam(bare, new Set([bare]));
        if (bare === 'messaging-plugin' || bare === 'queue-plugin') {
          expect(h.out.join('\n'), bare).toContain('in memory by default');
        } else if (bare === 'mail-plugin') {
          // Written with a sender, so it is printed as the arm to add, not as a default.
          expect(h.out.join('\n')).toContain(
            "In setu.config.ts: mail: { provider: 'log', defaults: { from: process.env.MAIL_FROM || 'no-reply@example.com' } }",
          );
        } else if (seam === undefined) {
          expect(h.out.join('\n'), bare).toContain(
            GATED_STARTER_ARMS.has(bare)
              ? `registers this plugin only once its ${arm} arm is set`
              : `already registers this plugin with its defaults; set its ${arm} arm`,
          );
        } else {
          expect(h.out.join('\n'), bare).toContain(`configure its ${arm} arm`);
        }
        // Scoped: a gated arm registers nothing until configured, so an
        // unconditional "would fail" was false for it. The mail arm is printed whole.
        if (!['messaging', 'queue', 'mail'].includes(arm))
          expect(h.out.join('\n'), bare).toContain(
            'Once that arm is configured, registering a second instance with app.register fails',
          );
        expect(h.read('/app/setu.config.ts')).toBe(config);
        count += 1;
      }
    }
    expect(count).toBe(35);
  });

  it('names the inherited arms on REST and microservice starters and registers unbundled plugins afterwards', async () => {
    for (const [pkg, symbol] of [
      ['rest-starter', 'createRestApp'],
      ['microservice-starter', 'createMicroserviceApp'],
      ['full-stack-starter', 'createFullStackAppFromConfig'],
    ]) {
      const config = `import { ${symbol} } from '@setu-ts/${pkg}';\nexport async function createApp() {}\n`;
      const h = harness({ '/app/deno.json': DENO_MANIFEST, '/app/setu.config.ts': config });
      expect(await h.run(['auth'])).toBe(0);
      expect(h.out.join('\n')).toContain(
        pkg === 'full-stack-starter' ? 'only once its auth arm is set' : 'configure its auth arm',
      );
      expect(h.out.join('\n')).toContain(`https://setu-ts.dev/packages/${pkg}/`);
      expect(h.out.join('\n')).not.toContain('/blob/develop/');
      // X89-3: the recipe URL is printed only for auth on the full-stack starter.
      const recipe = 'https://setu-ts.dev/docs/auth-sign-in/#in-the-full-stack-template';
      if (pkg === 'full-stack-starter') {
        expect(h.out.join('\n')).toContain(recipe);
      } else {
        expect(h.out.join('\n')).not.toContain(recipe);
      }
      const grpc = harness({ '/app/deno.json': DENO_MANIFEST, '/app/setu.config.ts': config });
      expect(await grpc.run(['grpc'])).toBe(0);
      expect(grpc.out.join('\n')).toContain(
        'Register it after the factory returns: app.register(GrpcPlugin(',
      );
      expect(grpc.out.join('\n')).not.toContain(recipe);
      // Another starter-owned arm on the same starter prints no recipe either.
      const session = harness({ '/app/deno.json': DENO_MANIFEST, '/app/setu.config.ts': config });
      expect(await session.run(['session'])).toBe(0);
      expect(session.out.join('\n')).toContain(
        pkg === 'full-stack-starter'
          ? 'only once its session arm is set'
          : 'configure its session arm',
      );
      expect(session.out.join('\n')).not.toContain(recipe);
    }
  });

  it('preserves a Deno frontend package.json byte for byte and prints a manual line without an anchor', async () => {
    const npm = '{ "scripts": { "build": "vite build" }, "devDependencies": { "vite": "^8" } }';
    const config = 'export function createApp() { return customComposition(); }\n';
    const h = harness({
      '/app/deno.json': DENO_MANIFEST,
      '/app/package.json': npm,
      '/app/setu.config.ts': config,
    });
    expect(await h.run(['cache'])).toBe(0);
    expect(h.read('/app/package.json')).toBe(npm);
    expect(h.read('/app/setu.config.ts')).toBe(config);
    expect(h.out.join('\n')).toContain('Register CachePlugin() in setu.config.ts.');
    expect(h.out.join('\n')).not.toContain('starter');
  });

  it('prints concrete configuration guidance for providers requiring application choices', async () => {
    for (const [pkg, factory] of [
      ['database', 'DatabasePlugin'],
      ['feature-flags', 'FeatureFlagsPlugin'],
      ['notification', 'NotificationPlugin'],
      ['graphql', 'GraphqlPlugin'],
      ['static', 'StaticPlugin'],
      ['multi-tenancy', 'MultiTenancyPlugin'],
      ['service-discovery', 'ServiceDiscoveryPlugin'],
      ['vector-store', 'VectorStorePlugin'],
    ]) {
      const h = harness({ '/app/deno.json': DENO_MANIFEST });
      expect(await h.run([pkg!]), h.err.join('\n')).toBe(0);
      // The memory vector store's length is the application's: its print names
      // the remaining step instead.
      expect(h.out.join('\n')).toContain(
        pkg === 'vector-store' ? `one step left: ${factory}({` : `Register ${factory}({`,
      );
    }
    const worker = harness({ '/app/deno.json': DENO_MANIFEST, '/app/wrangler.jsonc': '{}' });
    expect(await worker.run(['cloudflare']), worker.err.join('\n')).toBe(0);
    // With no setu.config.ts to edit, the current scaffold's call is printed
    // first; the explicit sink and the parameter rename follow as the
    // alternative, with the step for a factory that has no such parameter.
    expect(worker.out.join('\n')).toContain('Register CloudflarePlugin({ env })');
    expect(worker.out.join('\n')).toContain(
      'If RuntimePlugin does not receive waitUntil, register CloudflarePlugin({ env, ...(waitUntil ? { waitUntil } : {}) }) instead',
    );
    expect(worker.out.join('\n')).toContain("rename the '_waitUntil' parameter to 'waitUntil'");
    expect(worker.out.join('\n')).toContain('docs/upgrading.md');
  });

  it.each([
    ['session', "pass store: 'cache'", 'pass csrf: {}'],
    ['multi-tenancy', 'check that the signed-in user belongs to it', 'If HttpSecurityPlugin'],
  ])('names the first options of %s once, not on a run that finds it', async (pkg, ...notes) => {
    const h = harness({
      '/app/deno.json': DENO_MANIFEST,
      '/app/setu.config.ts': FUNCTIONAL_CONFIG,
    });
    expect(await h.run([pkg]), h.err.join('\n')).toBe(0);
    for (const note of notes) expect(h.out.join('\n').split(note)).toHaveLength(2);

    const [symbol, call] =
      pkg === 'session'
        ? ['SessionPlugin', 'SessionPlugin()']
        : ['MultiTenancyPlugin', "MultiTenancyPlugin({ resolver: 'header' })"];
    const registered = harness({
      '/app/deno.json': DENO_MANIFEST,
      '/app/setu.config.ts':
        `import { ${symbol} } from '@setu-ts/${pkg}-plugin';\n` +
        FUNCTIONAL_CONFIG.replace('...(devtool', `${call},\n      ...(devtool`),
    });
    expect(registered.read('/app/setu.config.ts')).toContain(call);
    expect(await registered.run([pkg]), registered.err.join('\n')).toBe(0);
    for (const note of notes) expect(registered.out.join('\n')).not.toContain(note);
  });

  it('prints only registrations that type-check against their plugin option types', async () => {
    // The fixture is reached by `deno check packages`, so each line it carries
    // compiles against the real option type; this test pins that every printed
    // line IS one of them, verbatim.
    const fixture = await nodeFs.readFile(
      new URL('../../fixtures/registration-lines.ts', import.meta.url),
      'utf8',
    );
    const printed: string[] = [];
    for (const pkg of [
      'auth',
      'session',
      'grpc',
      'database',
      'feature-flags',
      'notification',
      'graphql',
      'static',
      'multi-tenancy',
      'service-discovery',
      'vector-store',
      'cloudflare',
    ]) {
      const h = harness({
        '/app/deno.json': DENO_MANIFEST,
        ...(pkg === 'cloudflare' ? { '/app/wrangler.jsonc': '{}' } : {}),
      });
      expect(await h.run([pkg]), h.err.join('\n')).toBe(0);
      // The memory vector store names its remaining step instead of the
      // registration line; the call it carries is the same.
      const line =
        pkg === 'vector-store'
          ? /one step left: (.+)$/m.exec(h.out.join('\n'))?.[1]
          : /Register (.+) in setu\.config\.ts\./.exec(h.out.join('\n'))?.[1];
      expect(line, `no registration printed for ${pkg}`).toBeDefined();
      printed.push(line!);
    }
    for (const line of printed) expect(fixture).toContain(`  ${line},`);
    // The explicit-sink alternative printed for a Workers config the command
    // cannot edit type-checks as well.
    expect(fixture).toContain('  CloudflarePlugin({ env, ...(waitUntil ? { waitUntil } : {}) }),');
    // The guard schematic composes requirePermission, which answers 501 unless
    // AuthPlugin registers an authorization service — so the auth line must
    // carry the rbac arm, not just jwt.
    expect(printed[0]).toBe('AuthPlugin({ jwt: {}, rbac: { roles: {} } })');
  });

  // Audit round 6 (T-R6): the CLI's own rewrite `RealtimeBackplanePlugin({ ...sources.backplane })`
  // was refused on the next run, so the backplane row vanished from the managed module while
  // the configuration still read it — a TS2339 produced entirely by CLI commands.
  it('keeps the backplane row across a later add', async () => {
    const source = CLASS_BASED_INGRESS_CONFIG.replace(
      'export function createApp(\n  _env?: Readonly<Record<string, unknown>>,\n  devtool?: { plugins?: readonly IPlugin[] },\n) {',
      `export function createApp(\n  devtool?: { plugins?: readonly IPlugin[]; diagnostics?: KernelDiagnosticsOptions },\n): IKernelApplication {`,
    );
    const h = harness({
      '/app/deno.json': DENO_MANIFEST,
      '/app/setu.config.ts': source,
      '/app/src/devtool/diagnostics.ts': 'old managed module',
    });
    expect(await h.run(['realtime-backplane'])).toBe(0);
    expect(h.read('/app/setu.config.ts')).toContain(
      'RealtimeBackplanePlugin({ ...sources.backplane })',
    );
    expect(h.read('/app/src/devtool/diagnostics.ts')).toContain('  backplane: {');
    expect(await h.run(['cache'])).toBe(0);
    expect(h.read('/app/src/devtool/diagnostics.ts')).toContain('  backplane: {');
    expect(h.read('/app/src/devtool/diagnostics.ts')).toContain('  cache: {');
  });

  // Audit round 6 (L1-R5): a starter, or an import map pointing a framework name
  // elsewhere, registers plugins the configuration never names; inserting another
  // is a duplicate plugin name at boot.
  it('never inserts beside a starter import or a retargeted import map', async () => {
    const starter =
      `import { buildRestPlugins } from '@setu-ts/rest-starter';\n` +
      CLASS_BASED_INGRESS_CONFIG.replace(
        'DecoratorPlugin({',
        '...buildRestPlugins(),\n      DecoratorPlugin({',
      );
    const h = harness({ '/app/deno.json': DENO_MANIFEST, '/app/setu.config.ts': starter });
    expect(await h.run(['health'])).toBe(0);
    expect(h.read('/app/setu.config.ts')).toBe(starter);
    expect(h.out.join('\n')).toContain('createRestApp owns this plugin');

    const manifest = JSON.stringify({
      imports: {
        '@setu-ts/kernel': 'jsr:@setu-ts/kernel@^1',
        '@setu-ts/health-plugin': 'jsr:@setu-ts/cache-plugin@^1',
      },
    });
    const remapped = harness({
      '/app/deno.json': manifest,
      '/app/setu.config.ts': CLASS_BASED_INGRESS_CONFIG,
    });
    expect(await remapped.run(['cache'])).toBe(0);
    expect(remapped.read('/app/setu.config.ts')).toBe(CLASS_BASED_INGRESS_CONFIG);
    expect(remapped.out.join('\n')).toContain('Register CachePlugin() in setu.config.ts.');
  });

  // Audit round 6 (G-R6): a declaration sharing the factory's name is not a call,
  // and a call outside createApp does not register anything createApp builds.
  it('prints guidance when the only match is a declaration', async () => {
    const imported = "import { CachePlugin } from '@setu-ts/cache-plugin';\n";
    for (const extra of [
      'const docs = { CachePlugin() { return 1; } };\n',
      'class Docs { CachePlugin() { return 1; } }\n',
      'interface Docs { CachePlugin(): string }\n',
      'function helper() { return CachePlugin(); }\n',
    ]) {
      const config = imported + extra + CLASS_BASED_INGRESS_CONFIG;
      const h = harness({ '/app/deno.json': DENO_MANIFEST, '/app/setu.config.ts': config });
      expect(await h.run(['cache']), extra).toBe(0);
      expect(h.out.join('\n'), extra).toContain('Register CachePlugin() in setu.config.ts.');
    }
  });

  // Audit round 6 (R-R6): the import-item split was quadratic in a run of spaces.
  it('parses a hostile import item within the 64 KiB cap', async () => {
    const config =
      `import { CachePlugin as${' '.repeat(50_000)}AppCache } from '@setu-ts/cache-plugin';\n` +
      CLASS_BASED_INGRESS_CONFIG;
    const h = harness({ '/app/deno.json': DENO_MANIFEST, '/app/setu.config.ts': config });
    const started = performance.now();
    expect(await h.run(['cache'])).toBe(0);
    expect(performance.now() - started).toBeLessThan(5000);
  });

  it('refreshes an opted-in source module and gates the newly wired plugin', async () => {
    const source = CLASS_BASED_INGRESS_CONFIG.replace(
      'export function createApp(\n  _env?: Readonly<Record<string, unknown>>,\n  devtool?: { plugins?: readonly IPlugin[] },\n) {',
      `export function createApp(\n  devtool?: { plugins?: readonly IPlugin[]; diagnostics?: KernelDiagnosticsOptions },\n): IKernelApplication {`,
    );
    const h = harness({
      '/app/deno.json': DENO_MANIFEST,
      '/app/setu.config.ts': source,
      '/app/src/devtool/diagnostics.ts': 'old managed module',
    });
    expect(await h.run(['cache'])).toBe(0);
    expect(h.read('/app/src/devtool/diagnostics.ts')).toContain('CacheDiagnosticsOptions');
    expect(h.read('/app/setu.config.ts')).toContain('...sources.cache');
    expect(h.out.join('\n')).not.toContain('Register CachePlugin');
    const noDevtool = harness({ '/app/deno.json': DENO_MANIFEST });
    expect(await noDevtool.run(['cache'])).toBe(0);
    expect(noDevtool.fs.has('/app/src/devtool/diagnostics.ts')).toBe(false);
  });
  // PR #415 review: a manual line reads `sources.<key>`, so guidance for a
  // configuration the CLI declined to edit must name the binding it reads.
  it('prints the sources import and declaration beside a manual line', async () => {
    const config = CLASS_BASED_INGRESS_CONFIG + 'const banner = `unclassified`;\n';
    const h = harness({
      '/app/deno.json': DENO_MANIFEST,
      '/app/setu.config.ts': config,
      '/app/src/devtool/diagnostics.ts': 'old managed module',
    });
    expect(await h.run(['cache'])).toBe(0);
    expect(h.read('/app/setu.config.ts')).toBe(config);
    const out = h.out.join('\n');
    expect(out).toContain(
      "In setu.config.ts: Add the import: import { DEVTOOL_SOURCES } from './src/devtool/diagnostics.ts';",
    );
    expect(out).toContain('devtool === undefined ? {} : DEVTOOL_SOURCES;');
    expect(out.indexOf('Add the import')).toBeLessThan(
      out.indexOf('Configure the development source'),
    );
  });

  it('refuses with exit 1 and writes nothing when a runtime marker is unreadable', async () => {
    const fs = createFakeFs({ '/app/deno.json': DENO_MANIFEST, '/app/wrangler.jsonc': '{}' });
    const err: string[] = [];
    const code = await runAddCommand(parseArgs(['cloudflare-plugin']), {
      warnAboutAncestorManifest: () => {},
      fs: {
        ...fs,
        stat: (path: string) =>
          path === '/app/wrangler.jsonc'
            ? Promise.reject(new Error('EACCES: permission denied'))
            : fs.stat(path),
      },
      cwd: '/app',
      log: () => {},
      error: (m) => err.push(m),
    });
    expect(code).toBe(1);
    expect(err.join('\n')).toContain('Cannot read /app/wrangler.jsonc: EACCES');
    expect(fs.projectWrites).toEqual([]);
  });

  it('refuses plugins that cannot register on the detected runtime', async () => {
    const node = harness({
      '/app/package.json': JSON.stringify({ scripts: { start: 'node main.ts' } }),
    });
    expect(await node.run(['cloudflare'])).toBe(1);
    expect(node.err.join('\n')).toContain('Cloudflare Workers');
    expect(node.fs.projectWrites).toEqual([]);

    const workers = harness({
      '/app/deno.json': DENO_MANIFEST,
      '/app/package.json': '{}',
      '/app/wrangler.toml': 'name = "app"',
    });
    expect(await workers.run(['scheduler'])).toBe(1);
    expect(workers.err.join('\n')).toContain(
      'it runs jobs from a long-lived timer, which a Worker does not have',
    );
    expect(workers.err.join('\n')).toContain('WorkersCron from @setu-ts/cloudflare-plugin');
    expect(workers.fs.projectWrites).toEqual([]);

    workers.err.length = 0;
    expect(await workers.run(['realtime-backplane'])).toBe(1);
    expect(workers.err.join('\n')).toContain(
      'its memory transport lives in one isolate and its Redis transport needs a socket',
    );
    expect(workers.err.join('\n')).toContain(
      "CloudflarePlugin({ env, durableObject: { binding: 'REALTIME', topic: '<topic>' } })",
    );
    expect(workers.err.join('\n')).toContain('RealtimeBackplaneObject');
    expect(workers.fs.projectWrites).toEqual([]);
  });

  it('refuses to rewrite JSONC and prints the exact entry to add', async () => {
    const h = harness({ '/app/deno.jsonc': '{\n  // pins\n  "imports": {},\n}\n' });
    expect(await h.run(['auth'])).toBe(1);
    expect(h.err.join('\n')).toContain('rewriting it would discard');
    expect(h.err.join('\n')).toContain('"@setu-ts/auth-plugin"');
    expect(h.fs.projectWrites).toEqual([]);
  });

  it('pins the package at the CLI own version', async () => {
    // The rule `setu new` already follows, so a project's framework packages
    // stay on one version rather than drifting per install.
    const h = harness({ '/app/deno.json': DENO_MANIFEST });
    expect(await h.run(['auth'])).toBe(0);

    const parsed = JSON.parse(h.read('/app/deno.json')) as { imports: Record<string, string> };
    expect(parsed.imports['@setu-ts/auth-plugin']).toBe(`npm:@setu-ts/auth-plugin@^${VERSION}`);
  });

  it('reports the install command rather than running it', async () => {
    // On release day `deno install` hits the 24-hour minimum-dependency-age
    // policy, so the developer needs to SEE the flags rather than watch an
    // opaque subprocess fail (D1).
    const h = harness({ '/app/deno.json': DENO_MANIFEST });
    await h.run(['auth']);

    expect(h.out.join('\n')).toMatch(/^\s*deno install$/m);
  });

  it('updates BOTH manifests when a project carries both', async () => {
    // A Workers or Node project has a `package.json` for its toolchain AND a
    // `deno.json` that `setu generate` reads for gating — writing only one
    // would leave the gate and the build disagreeing.
    const h = harness({
      '/app/deno.json': DENO_MANIFEST,
      '/app/package.json': JSON.stringify(
        { name: 'edge', scripts: { start: 'tsx main.ts' }, dependencies: {} },
        null,
        2,
      ),
    });
    expect(await h.run(['auth'])).toBe(0);

    expect(JSON.parse(h.read('/app/deno.json')).imports['@setu-ts/auth-plugin']).toBeDefined();
    expect(JSON.parse(h.read('/app/package.json')).dependencies['@setu-ts/auth-plugin']).toBe(
      `^${VERSION}`,
    );
  });

  it('activates an ingress provider in the generated class-based config', async () => {
    const h = harness({
      '/app/deno.json': CLASS_BASED_MANIFEST,
      '/app/setu.config.ts': CLASS_BASED_INGRESS_CONFIG,
    });

    expect(await h.run(['events'])).toBe(0);

    const config = h.read('/app/setu.config.ts');
    expect(config).toContain(`import { EventsPlugin } from '@setu-ts/events-plugin';`);
    expect(config).toContain('      EventsPlugin(),');
    expect(h.out.join('\n')).toContain('updated /app/setu.config.ts');
  });

  it('keeps an ingress config untouched under --dry-run', async () => {
    const h = harness({
      '/app/deno.json': CLASS_BASED_MANIFEST,
      '/app/setu.config.ts': CLASS_BASED_INGRESS_CONFIG,
    });

    expect(await h.run(['events', '--dry-run'])).toBe(0);
    expect(h.read('/app/setu.config.ts')).toBe(CLASS_BASED_INGRESS_CONFIG);
    expect(h.out.join('\n')).toContain('would update /app/setu.config.ts');
  });

  it('is idempotent', async () => {
    const h = harness({ '/app/deno.json': DENO_MANIFEST });
    await h.run(['auth']);
    const afterFirst = h.read('/app/deno.json');

    expect(await h.run(['auth'])).toBe(0);
    expect(h.read('/app/deno.json')).toBe(afterFirst);
    expect(h.out.join('\n')).toContain('already installed');
  });

  it('writes nothing under --dry-run', async () => {
    const h = harness({ '/app/deno.json': DENO_MANIFEST });
    expect(await h.run(['auth', '--dry-run'])).toBe(0);

    expect(h.read('/app/deno.json')).toBe(DENO_MANIFEST);
    expect(h.out.join('\n')).toContain('would update');
  });

  it('never claims it added anything in a dry run, and calls an absent file would create', async () => {
    const h = harness({ '/app/deno.json': DENO_MANIFEST });
    expect(await h.run(['auth', '--dry-run'])).toBe(0);
    expect(h.out.join('\n')).not.toContain('Added ');
    expect(h.out).toContain('would create /app/.env');
    expect(h.out).toContain('would create /app/.env.example');
    expect(h.out).toContain('would create /app/.gitignore');
    expect(h.out).not.toContain('would update /app/.env');
  });

  it('refuses an unknown name and lists what it accepts', async () => {
    const h = harness({ '/app/deno.json': DENO_MANIFEST });
    expect(await h.run(['authh'])).toBe(2);

    expect(h.err.join('\n')).toContain('not a Setu-TS package');
    // The listing, specifically. Asserting `'auth'` was vacuous: the refusal
    // echoes the rejected name, and `"authh"` contains it — so deleting the
    // Available line entirely left this test green.
    expect(h.err.join('\n')).toContain(`Available: ${addableNames().join(', ')}`);
    expect(h.read('/app/deno.json')).toBe(DENO_MANIFEST);
  });

  it('honours --dir, resolving a relative path against the working directory', async () => {
    // The harness used to reduce every flag to boolean `true`, so this path was
    // never taken and `stringFlag(args.flags, 'dir')` could have named any key
    // at all. Driven through the real parser, both spellings must work.
    const h = harness({ '/app/services/orders/deno.json': DENO_MANIFEST });

    expect(await h.run(['auth', '--dir', 'services/orders'])).toBe(0);
    expect(
      JSON.parse(h.read('/app/services/orders/deno.json')).imports['@setu-ts/auth-plugin'],
    ).toBeDefined();
  });

  it('accepts --dir=<path> as well as --dir <path>', async () => {
    const h = harness({ '/app/services/orders/deno.json': DENO_MANIFEST });

    expect(await h.run(['auth', '--dir=services/orders'])).toBe(0);
    expect(
      JSON.parse(h.read('/app/services/orders/deno.json')).imports['@setu-ts/auth-plugin'],
    ).toBeDefined();
  });

  it('refuses a directory that is not a project', async () => {
    const h = harness();
    expect(await h.run(['auth'])).toBe(1);
    expect(h.err.join('\n')).toContain('not a Setu-TS project');
  });

  it('refuses a manifest it cannot parse, naming the file', async () => {
    const h = harness({ '/app/deno.json': '{ not json' });
    expect(await h.run(['auth'])).toBe(1);
    expect(h.err.join('\n')).toContain('as JSON');
  });

  it('returns a usage error with no package named', async () => {
    const h = harness({ '/app/deno.json': DENO_MANIFEST });
    expect(await h.run([])).toBe(2);
  });

  it('adds every requested package (X18-1)', async () => {
    const h = harness({ '/app/deno.json': DENO_MANIFEST });
    expect(await h.run(['auth', 'cache', 'logger'])).toBe(0);
    const imports = (JSON.parse(h.read('/app/deno.json')) as { imports: Record<string, string> })
      .imports;
    for (const name of ['auth', 'cache', 'logger'])
      expect(imports[`@setu-ts/${name}-plugin`]).toBeDefined();
    expect(h.out.filter((line) => line === 'Next:')).toHaveLength(1);
  });

  it('keeps the one-positional form unchanged', async () => {
    const h = harness({ '/app/deno.json': DENO_MANIFEST });

    expect(await h.run(['auth'])).toBe(0);

    expect(h.out.join('\n')).toContain('updated /app/deno.json');
    expect(JSON.parse(h.read('/app/deno.json')).imports['@setu-ts/auth-plugin']).toBeDefined();
  });

  it('lists every addable package under --help', async () => {
    const h = harness();
    expect(await h.run(['--help'])).toBe(0);
    for (const name of addableNames()) {
      expect(h.out.join('\n')).toContain(name);
    }
  });
});

describe('setu add — permission notes (X8-9)', () => {
  it('should tell a storage installer that the local provider needs --allow-write', async () => {
    // X8-9: with `STORAGE_PROVIDER=local`, an otherwise untouched scaffolded
    // project answered every upload with a parse failure while `/health` said
    // `up`, because the generated `start` task requests `--allow-read` and not
    // `--allow-write`. The provider now refuses to connect with the flag named;
    // this is the earlier of the two signals.
    const h = harness({ '/app/deno.json': DENO_MANIFEST });

    expect(await h.run(['storage', '--provider', 'local'])).toBe(0);

    const output = h.out.join('\n');
    expect(output).toContain('--allow-write');
    expect(output).toContain('./uploads');
  });

  it('should tell a Deno health installer that the self check needs --allow-sys', async () => {
    // Measured on a bare Deno scaffold: without the flag the built-in `self`
    // indicator fails and `/health` (so `/ready`) reports down.
    const h = harness({ '/app/deno.json': DENO_MANIFEST });

    expect(await h.run(['health'])).toBe(0);

    expect(h.out.join('\n')).toContain('--allow-sys');
  });

  it('should print no Deno permission note on a Node project', async () => {
    const h = harness({
      '/app/package.json': JSON.stringify({ name: 'app', dependencies: {} }, null, 2),
    });

    expect(await h.run(['health'])).toBe(0);
    expect(await h.run(['storage'])).toBe(0);

    const output = h.out.join('\n');
    expect(output).not.toContain('--allow-sys');
    expect(output).not.toContain('--allow-write');
  });

  it('should say nothing about permissions for a package that needs none', async () => {
    // The note must not become boilerplate printed after every add, or it stops
    // being read.
    const h = harness({ '/app/deno.json': DENO_MANIFEST });

    expect(await h.run(['auth'])).toBe(0);

    expect(h.out.join('\n')).not.toContain('--allow-write');
  });
});

describe('setu add — install command per runtime', () => {
  const pkg = (start: string) =>
    JSON.stringify({ name: 'svc', scripts: { start }, dependencies: {} }, null, 2);

  it('prints npm install for a Node project, never deno install', async () => {
    const h = harness({ '/app/package.json': pkg('tsx main.ts'), '/app/.npmrc': '' });
    expect(await h.run(['cache'])).toBe(0);
    const out = h.out.join('\n');
    expect(out).toContain('  npm install');
    expect(out).not.toContain('deno install');
  });

  it('prints bun install for a Bun project', async () => {
    const h = harness({ '/app/package.json': pkg('bun run main.ts') });
    await h.run(['cache']);
    const out = h.out.join('\n');
    expect(out).toContain('  bun install');
    expect(out).not.toContain('deno install');
  });

  it('prints npm install for a Workers project, which carries both manifests', async () => {
    const h = harness({
      '/app/wrangler.toml': 'name = "edge"\n',
      '/app/deno.json': DENO_MANIFEST,
      '/app/package.json': pkg('wrangler dev'),
    });
    await h.run(['resilience']);
    expect(h.out.join('\n')).toContain('  npm install');
  });

  it('prints npm install for a hand-written Node project with no start script', async () => {
    const h = harness({
      '/app/package.json': JSON.stringify({ name: 'svc', dependencies: {} }),
      '/app/.npmrc': '@jsr:registry=https://npm.jsr.io\n',
    });
    await h.run(['cache']);
    const out = h.out.join('\n');
    expect(out).toContain('  npm install');
    expect(out).not.toContain('deno install');
  });

  it('keeps the release-day flag for a Deno project', async () => {
    const h = harness({ '/app/deno.json': DENO_MANIFEST });
    await h.run(['cache']);
    expect(h.out.join('\n')).toContain('  deno install\n');
  });

  // From 0.9 the framework installs from npm under its own names, so an npm
  // project needs no registry mapping and is never told to add one.
  it('says nothing about .npmrc for an npm project with none', async () => {
    const h = harness({ '/app/package.json': pkg('tsx main.ts') });
    expect(await h.run(['cache'])).toBe(0);
    expect(h.out.join('\n')).not.toContain('.npmrc');
  });

  it('says nothing about .npmrc when the registry line is present', async () => {
    const h = harness({
      '/app/package.json': pkg('tsx main.ts'),
      '/app/.npmrc': 'save-exact=true\n@jsr:registry=https://npm.jsr.io\n',
    });
    await h.run(['cache']);
    expect(h.out.join('\n')).not.toContain('.npmrc');
  });

  it('says nothing about .npmrc for a Deno project that carries a package.json', async () => {
    // The full-stack template on Deno: a `package.json` for the Vite build, no
    // `start` script, no `.npmrc`. `deno install` resolves `npm:@jsr/…` itself.
    const h = harness({
      '/app/deno.json': DENO_MANIFEST,
      '/app/package.json': JSON.stringify({ name: 'web', scripts: { build: 'vite build' } }),
    });
    expect(await h.run(['cache'])).toBe(0);
    const out = h.out.join('\n');
    expect(out).toContain('  deno install\n');
    expect(out).not.toContain('.npmrc');
  });

  it('says nothing about .npmrc for a Deno project, which writes no npm entry', async () => {
    const h = harness({ '/app/deno.json': DENO_MANIFEST });
    await h.run(['cache']);
    expect(h.out.join('\n')).not.toContain('.npmrc');
  });

  // The manager is read from the project's own files: its `packageManager`
  // field, then its lockfiles — not guessed from the runtime alone.
  it('prints pnpm add for a project with pnpm-lock.yaml', async () => {
    const h = harness({ '/app/package.json': '{}', '/app/pnpm-lock.yaml': '' });
    expect(await h.run(['database', '--type', 'drizzle'])).toBe(0);
    expect(h.out.join('\n')).toContain('pnpm add pg');
  });

  it('prints yarn add for a project with yarn.lock', async () => {
    const h = harness({ '/app/package.json': '{}', '/app/yarn.lock': '' });
    expect(await h.run(['database', '--type', 'drizzle'])).toBe(0);
    expect(h.out.join('\n')).toContain('yarn add pg');
  });

  it('prints bun add for a Bun project with no lockfile', async () => {
    const h = harness({ '/app/package.json': pkg('bun run main.ts') });
    expect(await h.run(['database', '--type', 'drizzle'])).toBe(0);
    expect(h.out.join('\n')).toContain('bun add pg');
  });

  it('prints npm install for a project whose files name no manager', async () => {
    const h = harness({ '/app/package.json': '{}' });
    expect(await h.run(['database', '--type', 'drizzle'])).toBe(0);
    expect(h.out.join('\n')).toContain('npm install pg');
  });

  it('keeps deno add for a Deno project, whatever its files name', async () => {
    const h = harness({ '/app/deno.json': DENO_MANIFEST, '/app/package-lock.json': '' });
    expect(await h.run(['database', '--type', 'drizzle'])).toBe(0);
    expect(h.out.join('\n')).toContain('deno add npm:pg');
  });

  it('asks the workspace member before the root for the manager', async () => {
    const h = harness({
      '/app/setu.workspace.json': JSON.stringify({
        version: 1,
        basePort: 3000,
        runtime: 'node',
        transport: 'http',
        members: [{ name: 'api', port: 3000 }],
      }),
      '/app/package-lock.json': '',
      '/app/apps/api/package.json': '{}',
      '/app/apps/api/pnpm-lock.yaml': '',
    });
    expect(await h.run(['database', '--type', 'drizzle', '--dir', 'apps/api'])).toBe(0);
    expect(h.out.join('\n')).toContain('pnpm add pg');
  });

  it('names the manager in a multi-package add too', async () => {
    const h = harness({ '/app/package.json': '{}', '/app/pnpm-lock.yaml': '' });
    expect(await h.run(['database', 'cache'])).toBe(0);
    expect(h.out.join('\n')).toContain('pnpm install');
  });

  it('prints pnpm add for a project inside a pnpm monorepo that is not a Setu workspace', async () => {
    const fs = createFakeFs({
      '/work/mono/pnpm-workspace.yaml': '',
      '/work/mono/pnpm-lock.yaml': '',
      '/work/mono/packages/svc/package.json': '{}',
    });
    const out: string[] = [];
    const err: string[] = [];
    expect(
      await runAddCommand(parseArgs(['database', '--type', 'drizzle']), {
        warnAboutAncestorManifest: () => {},
        fs,
        cwd: '/work/mono/packages/svc',
        log: (line) => out.push(line),
        error: (line) => err.push(line),
      }),
      err.join('\n'),
    ).toBe(0);
    expect(out.join('\n')).toContain('pnpm add pg');
  });
});

describe('setu add — workspace roots', () => {
  const member = '/app/apps/orders/deno.json';

  for (const [label, files, marker] of [
    [
      'a Deno workspace key',
      { '/app/deno.json': JSON.stringify({ workspace: ['./apps/*'] }) },
      '"workspace"',
    ],
    [
      'an npm/Bun workspaces key',
      { '/app/package.json': JSON.stringify({ name: 'root', workspaces: ['apps/*'] }) },
      '"workspaces"',
    ],
    [
      'a setu.workspace.json',
      { '/app/deno.json': '{}', '/app/setu.workspace.json': '{}' },
      'setu.workspace.json',
    ],
  ] as const) {
    it(`refuses a root marked by ${label}, writing nothing`, async () => {
      const h = harness({ ...files, [member]: DENO_MANIFEST });
      const before = Object.keys(files).map((path) => h.read(path));

      expect(await h.run(['cache'])).toBe(1);
      const err = h.err.join('\n');
      expect(err).toContain('workspace root');
      expect(err).toContain(marker);
      expect(err).toContain('--dir <member directory>');
      expect(Object.keys(files).map((path) => h.read(path))).toEqual(before);
      expect(h.read(member)).toBe(DENO_MANIFEST);
    });
  }

  it('still adds to a member when pointed at it', async () => {
    const h = harness({
      '/app/deno.json': JSON.stringify({ workspace: ['./apps/*'] }),
      [member]: DENO_MANIFEST,
    });
    expect(await h.run(['cache', '--dir', 'apps/orders'])).toBe(0);
    expect(JSON.parse(h.read(member)).imports['@setu-ts/cache-plugin']).toBeDefined();
  });
});

describe('add refusal exit codes', () => {
  /** The project a refusal needs: the files it carries and where the command runs. */
  interface RefusalProject {
    readonly fs: IFileSystem;
    readonly cwd: string;
    readonly logicalCwd?: string;
  }

  /**
   * One refusal, as data. The exit code states the relationship the command
   * line has to the project: 2 when the command line is wrong whatever the
   * project, 1 when the project refuses the package or flag — its runtime,
   * template or layout.
   */
  interface RefusalRow {
    readonly name: string;
    readonly setup: () => RefusalProject | Promise<RefusalProject>;
    readonly argv: readonly string[];
    readonly code: number;
    readonly message: string;
  }

  const workspaceManifest = JSON.stringify({
    version: 1,
    basePort: 3000,
    runtime: 'node',
    transport: 'http',
    members: [{ name: 'api', port: 3000 }],
  });
  const bareProject = () => createFakeFs({ '/app/package.json': '{}' });
  const workersProject = () =>
    createFakeFs({ '/app/package.json': '{}', '/app/wrangler.toml': '' });
  const memberProject = () =>
    createFakeFs({
      '/app/setu.workspace.json': workspaceManifest,
      '/app/apps/api/package.json': '{}',
    });
  const modularProject = () =>
    createFakeFs({
      '/app/package.json': '{}',
      '/app/src/modules/shop/index.ts': 'export function registerShopModule(): void {}\n',
    });

  const rows: readonly RefusalRow[] = [
    // The project refuses the package or flag: its runtime, template or layout.
    {
      name: 'a workspace root, run against the root itself',
      setup: () => ({
        fs: createFakeFs({ '/app/deno.json': JSON.stringify({ workspace: ['./apps/*'] }) }),
        cwd: '/app',
      }),
      argv: ['cache'],
      code: 1,
      message: 'is a workspace root',
    },
    {
      name: 'diagnostics on a bun project',
      setup: () => ({
        fs: createFakeFs({ '/app/package.json': '{"scripts":{"start":"bun run main.ts"}}' }),
        cwd: '/app',
      }),
      argv: ['diagnostics'],
      code: 1,
      message: 'The devtool requires Deno or Node',
    },
    {
      name: 'diagnostics on a Workers project',
      setup: () => ({ fs: workersProject(), cwd: '/app' }),
      argv: ['diagnostics'],
      code: 1,
      message: 'The devtool requires Deno or Node',
    },
    {
      name: 'cache on a runtime that refuses it',
      setup: () => ({ fs: workersProject(), cwd: '/app' }),
      argv: ['cache'],
      code: 1,
      message: 'Cannot add @setu-ts/cache-plugin to a cloudflare-workers project',
    },
    {
      name: '--adapter pgvector on Workers',
      setup: () => ({ fs: workersProject(), cwd: '/app' }),
      argv: ['vector-store', '--adapter', 'pgvector'],
      code: 1,
      message: '--adapter pgvector cannot apply on Cloudflare Workers',
    },
    {
      name: '--redis-client inside a workspace member',
      setup: () => ({ fs: memberProject(), cwd: '/app' }),
      argv: ['cache', '--store', 'redis', '--redis-client', 'ioredis', '--dir', 'apps/api'],
      code: 1,
      message: '--redis-client cannot apply inside a workspace member',
    },
    {
      name: '--redis-client on Workers',
      setup: () => ({ fs: workersProject(), cwd: '/app' }),
      argv: ['messaging', '--broker', 'redis', '--redis-client', 'ioredis'],
      code: 1,
      message: '--redis-client cannot apply on Cloudflare Workers',
    },
    {
      name: 'an unknown --redis-client value on Workers stays a usage error',
      setup: () => ({ fs: workersProject(), cwd: '/app' }),
      argv: ['messaging', '--broker', 'redis', '--redis-client', 'bogus'],
      code: 2,
      message: 'Unknown --redis-client "bogus"',
    },
    {
      name: "a --redis-client that disagrees with the project's client",
      setup: () => ({
        fs: createFakeFs({ '/app/package.json': '{"dependencies":{"ioredis":"^5.0.0"}}' }),
        cwd: '/app',
      }),
      argv: ['cache', '--store', 'redis', '--redis-client', 'node-redis'],
      code: 1,
      message: "disagrees with the project's ioredis client",
    },
    {
      name: '--store inside a workspace member',
      setup: () => ({ fs: memberProject(), cwd: '/app' }),
      argv: ['cache', '--store', 'redis', '--dir', 'apps/api'],
      code: 1,
      message: '--store cannot apply inside a workspace member',
    },
    {
      name: '--broker on Workers',
      setup: () => ({ fs: workersProject(), cwd: '/app' }),
      argv: ['messaging', '--broker', 'rabbitmq'],
      code: 1,
      message: '--broker cannot apply on Cloudflare Workers',
    },
    {
      name: '--module on a full-stack project',
      setup: async () => {
        const fs = createFakeFs();
        const code = await runNewCommand(
          parseArgs(['shop', '--template', 'full-stack', '--runtime', 'node']),
          {
            warnAboutAncestorManifest: () => {},
            secret: generateSecret,
            fs,
            cwd: '/app',
            log: () => {},
            error: () => {},
          },
        );
        if (code !== 0) throw new Error(`the full-stack scaffold refused with ${code}`);
        return { fs, cwd: '/app/shop' };
      },
      argv: ['view', '--module', 'shop'],
      code: 1,
      message: 'is not supported by full-stack add view',
    },
    {
      name: 'a modules project without --module',
      setup: () => ({ fs: modularProject(), cwd: '/app' }),
      argv: ['view'],
      code: 1,
      message: 'This project uses modules; pass --module <name> to place the views controller',
    },
    // Refusals that already exit 1, in the same table so the split stays one.
    {
      name: 'react-router outside a full-stack app',
      setup: () => ({ fs: bareProject(), cwd: '/app' }),
      argv: ['react-router'],
      code: 1,
      message: 'React Router requires a full-stack app',
    },
    {
      name: 'the decorator plugin on a functional project',
      setup: () => ({
        fs: createFakeFs({
          '/app/package.json': '{}',
          '/app/setu.config.ts':
            "import { createApplication } from '@setu-ts/kernel';\n\nexport function createApp() {\n  const app = createApplication({ plugins: [] });\n  registerGeneratedRoutes(app.router, app.services);\n  return app;\n}\n",
        }),
        cwd: '/app',
      }),
      argv: ['decorator'],
      code: 1,
      message: 'This project uses the functional style',
    },
    {
      name: 'a symlinked member',
      setup: () => {
        const fs = createFakeFs({
          '/logical/setu.workspace.json': JSON.stringify({
            version: 1,
            basePort: 3000,
            runtime: 'node',
            transport: 'http',
            members: [{ name: 'a', port: 3000 }],
          }),
          '/real/package.json': '{}',
        });
        return {
          fs: {
            ...fs,
            realPath: (path: string) =>
              Promise.resolve(path === '/logical/apps/a' ? '/real' : path),
          },
          cwd: '/logical',
          logicalCwd: '/logical',
        };
      },
      argv: ['logger', '--dir', 'apps/a'],
      code: 1,
      message: 'is a symlinked member of the workspace at /logical',
    },
    {
      name: 'a socket database driver on Workers',
      setup: () => ({ fs: workersProject(), cwd: '/app' }),
      argv: ['database', '--type', 'prisma'],
      code: 1,
      message: '--type prisma cannot apply on Cloudflare Workers',
    },
    {
      name: 'an unknown module',
      setup: () => ({ fs: modularProject(), cwd: '/app' }),
      argv: ['view', '--module', 'nope'],
      code: 1,
      message: 'Unknown module "nope"',
    },
    // The command line is wrong whatever the project.
    {
      name: 'a package this command cannot add',
      setup: () => ({ fs: bareProject(), cwd: '/app' }),
      argv: ['nonexistent'],
      code: 2,
      message: 'is not a Setu-TS package',
    },
    {
      name: 'a duplicate package',
      setup: () => ({ fs: bareProject(), cwd: '/app' }),
      argv: ['cache', 'cache'],
      code: 2,
      message: 'Duplicate package: @setu-ts/cache-plugin.',
    },
    {
      name: '--store on add database',
      setup: () => ({ fs: bareProject(), cwd: '/app' }),
      argv: ['database', '--store', 'redis'],
      code: 2,
      message: '--store applies only to setu add cache or idempotency.',
    },
    {
      name: '--dialect mysql',
      setup: () => ({ fs: bareProject(), cwd: '/app' }),
      argv: ['database', '--type', 'drizzle', '--dialect', 'mysql'],
      code: 2,
      message: 'the CLI does not scaffold MySQL yet',
    },
    {
      name: '--plugin-only with --module',
      setup: () => ({ fs: bareProject(), cwd: '/app' }),
      argv: ['view', '--plugin-only', '--module', 'x'],
      code: 2,
      message: '--plugin-only cannot be combined with --module.',
    },
    {
      name: 'an unknown --redis-client',
      setup: () => ({ fs: bareProject(), cwd: '/app' }),
      argv: ['cache', '--store', 'redis', '--redis-client', 'bogus'],
      code: 2,
      message: 'Unknown --redis-client "bogus"',
    },
    {
      name: '--module on a package that does not write a controller',
      setup: () => ({ fs: bareProject(), cwd: '/app' }),
      argv: ['cache', '--module', 'shop'],
      code: 2,
      message: '--module applies only to `setu add view`',
    },
  ];

  for (const row of rows) {
    it(`refuses ${row.name} with exit ${row.code}`, async () => {
      const project = await row.setup();
      const err: string[] = [];
      const code = await runAddCommand(parseArgs(row.argv), {
        warnAboutAncestorManifest: () => {},
        fs: project.fs,
        cwd: project.cwd,
        ...(project.logicalCwd === undefined ? {} : { logicalCwd: project.logicalCwd }),
        log: () => {},
        error: (line) => err.push(line),
      });
      expect(code, err.join('\n')).toBe(row.code);
      expect(err.join('\n')).toContain(row.message);
    });
  }
});

describe('setu add wires the generated-artifact seam', () => {
  it('passes generated event handlers to EventsPlugin and creates the empty barrel', async () => {
    const h = harness({
      '/app/deno.json': DENO_MANIFEST,
      '/app/setu.config.ts': FUNCTIONAL_CONFIG,
    });

    expect(await h.run(['events'])).toBe(0);

    const config = h.read('/app/setu.config.ts');
    expect(config).toContain(`import { EVENT_HANDLERS } from './src/events/index.ts';`);
    expect(config).toContain('      EventsPlugin({ handlers: EVENT_HANDLERS }),');
    expect(h.read('/app/src/events/index.ts')).toBe(EVENTS_SEAM.renderBarrel({}));
    expect(h.out.join('\n')).not.toContain('Register EventsPlugin');
  });

  it('passes both CQRS handler lists to CqrsPlugin from one barrel import', async () => {
    const h = harness({
      '/app/deno.json': DENO_MANIFEST,
      '/app/setu.config.ts': FUNCTIONAL_CONFIG,
    });

    expect(await h.run(['cqrs'])).toBe(0);

    const config = h.read('/app/setu.config.ts');
    expect(config).toContain(
      `import { COMMAND_HANDLERS, QUERY_HANDLERS } from './src/cqrs/index.ts';`,
    );
    expect(config).toContain(
      'CqrsPlugin({ commandHandlers: COMMAND_HANDLERS, queryHandlers: QUERY_HANDLERS }),',
    );
    expect(config.split("'./src/cqrs/index.ts'")).toHaveLength(2);
    expect(h.read('/app/src/cqrs/index.ts')).toBe(COMMAND_HANDLER_SEAM.renderBarrel({}));
  });

  it('keeps the bare call and writes no barrel in a class-based project', async () => {
    const h = harness({
      '/app/deno.json': CLASS_BASED_MANIFEST,
      '/app/setu.config.ts': CLASS_BASED_INGRESS_CONFIG,
    });

    expect(await h.run(['events'])).toBe(0);

    expect(h.read('/app/setu.config.ts')).toContain('      EventsPlugin(),');
    expect(() => h.read('/app/src/events/index.ts')).toThrow();
  });

  it('leaves an existing barrel alone', async () => {
    const existing = '// hand-kept\nexport const EVENT_HANDLERS = [];\n';
    const h = harness({
      '/app/deno.json': DENO_MANIFEST,
      '/app/setu.config.ts': FUNCTIONAL_CONFIG,
      '/app/src/events/index.ts': existing,
    });

    expect(await h.run(['events'])).toBe(0);
    expect(h.read('/app/src/events/index.ts')).toBe(existing);
  });

  it('falls back to guidance naming the seam when the barrel is already referenced', async () => {
    const config = `import { EVENT_HANDLERS } from './src/events/index.ts';\n${FUNCTIONAL_CONFIG}`;
    const h = harness({ '/app/deno.json': DENO_MANIFEST, '/app/setu.config.ts': config });

    expect(await h.run(['events'])).toBe(0);

    expect(h.read('/app/setu.config.ts')).toBe(config);
    const out = h.out.join('\n');
    expect(out).toContain('Register EventsPlugin({ handlers: EVENT_HANDLERS }) in setu.config.ts.');
    expect(out).toContain("Import EVENT_HANDLERS from './src/events/index.ts' for it.");
  });

  it('writes no barrel when the package is already installed', async () => {
    const installed = JSON.stringify({
      imports: { '@setu-ts/events-plugin': `npm:@setu-ts/events-plugin@^${VERSION}` },
    });
    const h = harness({ '/app/deno.json': installed });

    expect(await h.run(['events'])).toBe(0);
    expect(h.out.join('\n')).toContain('already installed');
    expect(() => h.read('/app/src/events/index.ts')).toThrow();
  });

  it('creates the barrel it wires when re-adding an installed package', async () => {
    // The manifest already pins the package, so no manifest edit happens — but
    // the config has no provider call, so it IS wired. The import it gains must
    // resolve: the barrel is created whenever the config is edited to read it.
    const installed = JSON.stringify({
      imports: { '@setu-ts/events-plugin': `npm:@setu-ts/events-plugin@^${VERSION}` },
    });
    const h = harness({ '/app/deno.json': installed, '/app/setu.config.ts': FUNCTIONAL_CONFIG });

    expect(await h.run(['events'])).toBe(0);

    expect(h.read('/app/setu.config.ts')).toContain(`from './src/events/index.ts'`);
    expect(h.read('/app/src/events/index.ts')).toBe(EVENTS_SEAM.renderBarrel({}));
  });

  it('names the missing seam when an installed provider is called bare', async () => {
    // The state of a project that ran `setu add events` before it wired the seam.
    const installed = JSON.stringify({
      imports: { '@setu-ts/events-plugin': `npm:@setu-ts/events-plugin@^${VERSION}` },
    });
    const bare = `import { EventsPlugin } from '@setu-ts/events-plugin';\n${FUNCTIONAL_CONFIG.replace(
      '...(devtool?.plugins ?? []),',
      'EventsPlugin(),\n      ...(devtool?.plugins ?? []),',
    )}`;
    const h = harness({ '/app/deno.json': installed, '/app/setu.config.ts': bare });

    expect(await h.run(['events'])).toBe(0);

    expect(h.read('/app/setu.config.ts')).toBe(bare);
    const out = h.out.join('\n');
    expect(out).toContain('already installed');
    expect(out).toContain(
      'The existing EventsPlugin(…) call does not pass the generated artifacts; give it { handlers: EVENT_HANDLERS }.',
    );
    expect(out).toContain("Import EVENT_HANDLERS from './src/events/index.ts' for it.");
  });

  it('says nothing more when the existing call already passes the seam', async () => {
    const installed = JSON.stringify({
      imports: { '@setu-ts/events-plugin': `npm:@setu-ts/events-plugin@^${VERSION}` },
    });
    const wired = `import { EventsPlugin } from '@setu-ts/events-plugin';\nimport { EVENT_HANDLERS } from './src/events/index.ts';\n${FUNCTIONAL_CONFIG.replace(
      '...(devtool?.plugins ?? []),',
      'EventsPlugin({ handlers: EVENT_HANDLERS }),\n      ...(devtool?.plugins ?? []),',
    )}`;
    const h = harness({ '/app/deno.json': installed, '/app/setu.config.ts': wired });

    expect(await h.run(['events'])).toBe(0);
    expect(h.out.join('\n')).not.toContain('does not pass the generated artifacts');
  });

  it('names the missing seam on a fresh install whose config already calls the provider bare', async () => {
    const bare = `import { EventsPlugin } from '@setu-ts/events-plugin';\n${FUNCTIONAL_CONFIG.replace(
      '...(devtool?.plugins ?? []),',
      'EventsPlugin(),\n      ...(devtool?.plugins ?? []),',
    )}`;
    const h = harness({ '/app/deno.json': DENO_MANIFEST, '/app/setu.config.ts': bare });

    expect(await h.run(['events'])).toBe(0);

    expect(h.read('/app/setu.config.ts')).toBe(bare);
    expect(h.out.join('\n')).toContain('give it { handlers: EVENT_HANDLERS }');
  });

  it('names the missing seam when the factory reads the barrel but calls the provider bare', async () => {
    const installed = JSON.stringify({
      imports: { '@setu-ts/events-plugin': `npm:@setu-ts/events-plugin@^${VERSION}` },
    });
    const config = `import { EventsPlugin } from '@setu-ts/events-plugin';\nimport { EVENT_HANDLERS } from './src/events/index.ts';\n${FUNCTIONAL_CONFIG.replace(
      'return createApplication({',
      'void EVENT_HANDLERS.length;\n  return createApplication({',
    ).replace(
      '...(devtool?.plugins ?? []),',
      'EventsPlugin(),\n      ...(devtool?.plugins ?? []),',
    )}`;
    const h = harness({ '/app/deno.json': installed, '/app/setu.config.ts': config });

    expect(await h.run(['events'])).toBe(0);

    const out = h.out.join('\n');
    expect(out).toContain('give it { handlers: EVENT_HANDLERS }');
    expect(out).not.toContain('Import EVENT_HANDLERS');
  });

  it('names the missing seam under a starter that does not own the plugin', async () => {
    const installed = JSON.stringify({
      imports: { '@setu-ts/events-plugin': `npm:@setu-ts/events-plugin@^${VERSION}` },
    });
    const config = `import { createRestApp } from '@setu-ts/rest-starter';
import { EventsPlugin } from '@setu-ts/events-plugin';

export function createApp() {
  const app = createRestApp({});
  app.register(EventsPlugin());
  return app;
}
`;
    const h = harness({ '/app/deno.json': installed, '/app/setu.config.ts': config });

    expect(await h.run(['events'])).toBe(0);

    expect(h.out.join('\n')).toContain('give it { handlers: EVENT_HANDLERS }');
  });

  it('resolves no seam for a provider that consumes none', () => {
    expect(addSeam('queue-plugin', new Set(['queue-plugin']))?.args).toContain('QUEUE_PROCESSORS');
    expect(addSeam('auth-plugin', new Set(['auth-plugin']))).toBeUndefined();
  });

  it('names the seam for a starter-owned arm, so generated handlers reach it', async () => {
    const starter = `import { createFullStackAppFromConfig } from '@setu-ts/full-stack-starter';

export async function createApp() {
  return await createFullStackAppFromConfig(() => ({}));
}
`;
    const h = harness({ '/app/deno.json': DENO_MANIFEST, '/app/setu.config.ts': starter });

    expect(await h.run(['events'])).toBe(0);

    expect(h.read('/app/setu.config.ts')).toBe(starter);
    const out = h.out.join('\n');
    expect(out).toContain('configure its events arm');
    expect(out).toContain(
      'Pass the generated artifacts through it: events: { handlers: EVENT_HANDLERS }',
    );
    expect(out).toContain("Import EVENT_HANDLERS from './src/events/index.ts' for it.");
    expect(h.read('/app/src/events/index.ts')).toBe(EVENTS_SEAM.renderBarrel({}));
  });
});

describe('setu add validation — Zod dependency', () => {
  for (const target of ['node', 'deno', 'bun', 'cloudflare-workers'] as const) {
    it(`declares zod on ${target}`, async () => {
      const deno = target === 'deno' || target === 'cloudflare-workers';
      const h = harness(
        deno
          ? {
              '/app/deno.json': DENO_MANIFEST,
              ...(target === 'cloudflare-workers'
                ? { '/app/wrangler.toml': 'name = "edge"\n' }
                : {}),
            }
          : {
              '/app/package.json': JSON.stringify({
                name: 'svc',
                scripts: { start: target === 'bun' ? 'bun run main.ts' : 'tsx main.ts' },
                dependencies: {},
              }),
            },
      );
      expect(await h.run(['validation'])).toBe(0);
      const updated = JSON.parse(h.read(deno ? '/app/deno.json' : '/app/package.json')) as {
        imports?: Record<string, string>;
        dependencies?: Record<string, string>;
      };
      expect(deno ? updated.imports?.['zod'] : updated.dependencies?.['zod']).toBe(
        deno ? 'npm:zod@^4.6.6' : '^4.6.6',
      );
    });
  }
});

describe('setu add — the Node ws peer (M113h §3.8a)', () => {
  /** A Node project manifest, as `detectTargetRuntime` recognizes one. */
  function nodeManifest(dependencies: Readonly<Record<string, string>> = {}): string {
    return JSON.stringify(
      { name: 'svc', scripts: { start: 'tsx main.ts' }, dependencies },
      null,
      2,
    );
  }

  it('adds ws at its peer range on Node and names it', async () => {
    const h = harness({ '/app/package.json': nodeManifest() });

    expect(await h.run(['websocket'])).toBe(0);

    const dependencies = JSON.parse(h.read('/app/package.json')).dependencies as Record<
      string,
      string
    >;
    expect(dependencies['@setu-ts/websocket-plugin']).toBe(`^${VERSION}`);
    expect(dependencies['ws']).toBe('^8.23.4');
    expect(h.out.join('\n')).toContain(
      'added ws (the Node WebSocket server, an optional peer of @setu-ts/runtime)',
    );
  });

  it('adds ws when the plugin is already pinned — the recovery path', async () => {
    // A project scaffolded before the peer arm carries the plugin but not `ws`,
    // and its first upgrade answers 500. Re-running the command must repair it.
    const h = harness({
      '/app/package.json': nodeManifest({ '@setu-ts/websocket-plugin': `^${VERSION}` }),
    });

    expect(await h.run(['websocket'])).toBe(0);

    expect(JSON.parse(h.read('/app/package.json')).dependencies['ws']).toBe('^8.23.4');
    expect(h.out.join('\n')).toContain('added ws (the Node WebSocket server');
  });

  it('never overwrites an existing ws pin', async () => {
    const h = harness({ '/app/package.json': nodeManifest({ ws: '^7.0.0' }) });

    expect(await h.run(['websocket'])).toBe(0);

    expect(JSON.parse(h.read('/app/package.json')).dependencies['ws']).toBe('^7.0.0');
    expect(h.out.join('\n')).not.toContain('added ws');
  });

  for (const [runtime, manifest, extra] of [
    [
      'Bun',
      JSON.stringify(
        { name: 'svc', scripts: { start: 'bun run main.ts' }, dependencies: {} },
        null,
        2,
      ),
      {},
    ],
    [
      'Workers',
      JSON.stringify(
        { name: 'svc', scripts: { start: 'wrangler dev' }, dependencies: {} },
        null,
        2,
      ),
      { '/app/wrangler.toml': 'name = "edge"\n', '/app/deno.json': DENO_MANIFEST },
    ],
  ] as const) {
    it(`adds no peer on ${runtime}`, async () => {
      const h = harness({ '/app/package.json': manifest, ...extra });

      expect(await h.run(['websocket'])).toBe(0);

      expect(JSON.parse(h.read('/app/package.json')).dependencies['ws']).toBeUndefined();
      expect(h.out.join('\n')).not.toContain('added ws');
    });
  }

  it('adds no peer for a package that declares none', async () => {
    const h = harness({ '/app/package.json': nodeManifest() });

    expect(await h.run(['auth'])).toBe(0);

    expect(JSON.parse(h.read('/app/package.json')).dependencies['ws']).toBeUndefined();
  });
});

describe('setu add view styling (M123)', () => {
  for (const runtime of ['node', 'bun', 'deno', 'cloudflare-workers']) {
    it(`writes the view plan and hono peer on ${runtime}, then is idempotent`, async () => {
      const h = harness();
      expect(
        await runNewCommand(parseArgs(['shop', '--template', 'rest', '--runtime', runtime]), {
          warnAboutAncestorManifest: () => {},
          secret: generateSecret,
          fs: h.fs,
          cwd: '/app',
          log: (line) => h.out.push(line),
          error: (line) => h.err.push(line),
        }),
      ).toBe(0);
      expect(await h.run(['view', '--dir', '/app/shop'])).toBe(0);
      const path = runtime === 'deno' ? 'deno.json' : 'package.json';
      const manifest = JSON.parse(h.read(`/app/shop/${path}`));
      expect(manifest[runtime === 'deno' ? 'imports' : 'dependencies'].hono).toBe(
        runtime === 'deno' ? 'npm:hono@^5.0.6' : '^5.0.6',
      );
      expect(h.read('/app/shop/src/controllers/views.controller.ts')).toContain("router.get('/ui'");
      expect(h.read('/app/shop/src/controllers/index.ts')).toContain(
        "import { registerViewsRoutes } from './views.controller.ts';",
      );
      expect(h.read('/app/shop/src/views/home.tsx')).toContain('bg-primary');
      const before = h.read(`/app/shop/${path}`);
      h.out.length = 0;
      expect(await h.run(['view', '--dir', '/app/shop'])).toBe(0);
      expect(h.read(`/app/shop/${path}`)).toBe(before);
      expect(h.out.some((line) => /^(created|updated) /.test(line))).toBe(false);
    });
  }
  it('writes the views controller again on a re-run, keeping one ViewPlugin', async () => {
    const h = harness();
    expect(
      await runNewCommand(parseArgs(['shop', '--template', 'rest', '--runtime', 'node']), {
        warnAboutAncestorManifest: () => {},
        secret: generateSecret,
        fs: h.fs,
        cwd: '/app',
        log: () => {},
        error: (line) => h.err.push(line),
      }),
    ).toBe(0);
    expect(await h.run(['view', '--dir', '/app/shop'])).toBe(0);
    for (const file of ['src/views/layout.tsx', 'src/views/home.tsx', 'src/views/styles.css'])
      await h.fs.rm(`/app/shop/${file}`);
    await h.fs.rm('/app/shop/src/controllers/views.controller.ts');

    expect(await h.run(['view', '--dir', '/app/shop'])).toBe(0);
    const config = h.read('/app/shop/setu.config.ts');
    expect(config.match(/ViewPlugin\(\)/g)).toHaveLength(1);
    expect(config).not.toContain('registerViewRoutes');
    expect(h.read('/app/shop/src/controllers/views.controller.ts')).toContain("router.get('/ui'");
    expect(h.read('/app/shop/src/controllers/index.ts')).toContain(
      "import { registerViewsRoutes } from './views.controller.ts';",
    );
  });
  it('refuses an unreadable view file by name, before writing anything', async () => {
    const h = harness();
    expect(
      await runNewCommand(parseArgs(['shop', '--template', 'rest', '--runtime', 'node']), {
        warnAboutAncestorManifest: () => {},
        secret: generateSecret,
        fs: h.fs,
        cwd: '/app',
        log: () => {},
        error: (line) => h.err.push(line),
      }),
    ).toBe(0);
    const before = h.read('/app/shop/package.json');
    await h.fs.writeFile('/app/shop/src/views/home.tsx', new TextEncoder().encode('linked'));
    const readFile = h.fs.readFile.bind(h.fs);
    // What the Node filesystem reports for a symbolic link (O_NOFOLLOW).
    h.fs.readFile = (path: string) =>
      path === '/app/shop/src/views/home.tsx'
        ? Promise.reject(new Error(`${path}: is a symbolic link; Setu does not read through links`))
        : readFile(path);
    h.err.length = 0;
    expect(await h.run(['view', '--dir', '/app/shop'])).toBe(1);
    expect(h.err).toEqual([
      'Failed to read the project for the view setup: /app/shop/src/views/home.tsx: is a symbolic link; Setu does not read through links',
    ]);
    expect(h.read('/app/shop/package.json')).toBe(before);
    expect(h.fs.has('/app/shop/src/views/layout.tsx')).toBe(false);
  });
  it('lists every planned file in a dry-run and writes nothing', async () => {
    const h = harness();
    expect(
      await runNewCommand(parseArgs(['shop', '--template', 'rest', '--runtime', 'node']), {
        warnAboutAncestorManifest: () => {},
        secret: generateSecret,
        fs: h.fs,
        cwd: '/app',
        log: () => {},
        error: (line) => h.err.push(line),
      }),
    ).toBe(0);
    const before = h.read('/app/shop/package.json');
    expect(await h.run(['view', '--dir', '/app/shop', '--dry-run'])).toBe(0);
    for (const path of [
      'src/views/layout.tsx',
      'src/views/home.tsx',
      'src/views/styles.css',
      'src/controllers/views.controller.ts',
    ]) {
      expect(h.out).toContain(`would create /app/shop/${path}`);
    }
    for (const path of [
      'src/controllers/index.ts',
      'tsconfig.json',
      'setu.config.ts',
      'package.json',
    ]) {
      expect(h.out).toContain(`would update /app/shop/${path}`);
    }
    expect(h.read('/app/shop/package.json')).toBe(before);
    expect(h.fs.has('/app/shop/src/views/home.tsx')).toBe(false);
  });
  it('uses the existing peer override path for hono in a workspace', async () => {
    const h = harness();
    const cli = (args: string[]) =>
      runCli(args, {
        fs: h.fs,
        cwd: '/app',
        now: () => 0,
        log: () => {},
        error: (line) => h.err.push(line),
      });
    expect(await cli(['new', 'ws', '--workspace', '--runtime', 'node'])).toBe(0);
    expect(await cli(['g', 'app', 'api', '--dir', '/app/ws'])).toBe(0);
    const path = '/app/ws/package.json';
    const root = JSON.parse(h.read(path));
    root.overrides = { hono: '4.12.30' };
    await h.fs.writeFile(path, new TextEncoder().encode(JSON.stringify(root)));
    expect(await h.run(['view', '--dir', '/app/ws/apps/api'])).toBe(0);
    expect(JSON.parse(h.read(path)).dependencies.hono).toBe('4.12.30');
  });
  it('uses explicit StaticPlugin args while keeping add static manifest-only', () => {
    const config = `export function createApp(): IKernelApplication {\n  const app = createApplication({ plugins: [...(devtool?.plugins ?? [])] });\n  return app;\n}`;
    expect(withPluginWiring(config, 'static-plugin')).toBeUndefined();
    expect(
      withPluginWiring(
        config,
        'static-plugin',
        undefined,
        "{ root: './build/assets', urlPrefix: '/assets' }",
      ),
    ).toContain("StaticPlugin({ root: './build/assets', urlPrefix: '/assets' })");
    const seam = { args: '{ old: true }', imports: [], files: [] };
    expect(withPluginWiring(config, 'view-plugin', seam, '{ explicit: true }')).toContain(
      'ViewPlugin({ explicit: true })',
    );
  });
  it('pins hono to the framework dependency table', async () => {
    const { EXTERNAL_RANGES } = await import('../../../../../scripts/node-dependency-ranges.ts');
    expect(CLIENT_RANGES['hono']).toBe(EXTERNAL_RANGES['hono']);
  });
});

it('does not wire either view provider through a retargeted framework import map', async () => {
  const h = harness();
  expect(
    await runNewCommand(parseArgs(['shop', '--template', 'rest', '--runtime', 'node']), {
      warnAboutAncestorManifest: () => {},
      secret: generateSecret,
      fs: h.fs,
      cwd: '/app',
      log: () => {},
      error: () => {},
    }),
  ).toBe(0);
  const config = h.read('/app/shop/setu.config.ts');
  await h.fs.writeFile(
    '/app/shop/deno.json',
    new TextEncoder().encode(
      JSON.stringify({ imports: { '@setu-ts/view-plugin': './custom-view.ts' } }),
    ),
  );
  expect(await h.run(['view', '--dir', '/app/shop'])).toBe(0);
  expect(h.read('/app/shop/setu.config.ts')).toBe(config);
});

it('preserves a view file created between planning and the writer preflight', async () => {
  const h = harness({ '/app/package.json': '{}' });
  const path = '/app/src/views/home.tsx';
  let raced = false;
  const fs = {
    ...h.fs,
    async stat(file: string) {
      if (file === path && !raced) {
        raced = true;
        try {
          return await h.fs.stat(file);
        } catch (error) {
          await h.fs.writeFile(path, new TextEncoder().encode('created by the developer'));
          throw error;
        }
      }
      return h.fs.stat(file);
    },
  };
  expect(
    await runAddCommand(parseArgs(['view']), {
      warnAboutAncestorManifest: () => {},
      fs,
      cwd: '/app',
      log: (line) => h.out.push(line),
      error: (line) => h.err.push(line),
    }),
  ).toBe(0);
  expect(raced).toBe(true);
  expect(h.read(path)).toBe('created by the developer');
});

describe('starter handler-arm wiring', () => {
  async function fullStack() {
    const h = harness();
    expect(
      await runNewCommand(parseArgs(['shop', '--template', 'full-stack', '--runtime', 'node']), {
        warnAboutAncestorManifest: () => {},
        secret: generateSecret,
        fs: h.fs,
        cwd: '/app',
        log: () => {},
        error: () => {},
      }),
    ).toBe(0);
    return h;
  }
  const arms = STARTER_ARMS.find(({ symbol }) => symbol === 'createFullStackAppFromConfig')!.arms;
  // The §3.1 registrations the CLI writes whole become full-stack arms too
  //: rule 1, with the literal they carry.
  const writtenLiterals: Readonly<Record<string, string>> = {
    'database-plugin': "{ type: 'memory' }",
    'auth-plugin': '{ jwt: {}, rbac: { roles: {} } }',
    'websocket-plugin': '{ maxConnections: 1_000, heartbeatMs: 30_000, idleTimeoutMs: 75_000 }',
    'mail-plugin':
      "{ provider: 'log', defaults: { from: process.env.MAIL_FROM || 'no-reply@example.com' } }",
    'di-plugin': '{}',
    'feature-flags-plugin':
      "{ provider: 'static', options: { flags: { example: { enabled: false } } } }",
    'audit-plugin': "{ storage: 'log' }",
    'storage-plugin': "{ provider: 'memory' }",
  };
  const rules = Array.from(arms, ([bare, arm]) => {
    const seam = addSeam(bare, new Set([bare]));
    const rule =
      seam !== undefined
        ? 2
        : writtenLiterals[bare] !== undefined
          ? 1
          : !GATED_STARTER_ARMS.has(bare)
            ? 3
            : ZERO_CONFIG_WIRINGS.has(bare)
              ? 1
              : 4;
    return { bare, arm, seam, rule, literal: writtenLiterals[bare] };
  });
  it.each(STARTER_SEAMS)(
    'merges an existing $arm arm with its generated seam and preserves user text',
    async ({ plugin, arm, entries }) => {
      const h = await fullStack();
      const path = '/app/shop/setu.config.ts';
      await h.fs.writeFile(
        path,
        new TextEncoder().encode(
          h.read(path).replace('return {', `return { ${arm}: { /* keep my options */ },`),
        ),
      );
      expect(await h.run([plugin, '--dir', '/app/shop'])).toBe(0);
      const source = h.read(path);
      expect(source).toContain('/* keep my options */');
      for (const [property, value] of entries) expect(source).toContain(`${property}: ${value}`);
      const writes = h.fs.projectWrites.length;
      expect(await h.run([plugin, '--dir', '/app/shop'])).toBe(0);
      expect(h.read(path)).toBe(source);
      expect(h.fs.projectWrites.length).toBe(writes);
    },
  );
  it.each([
    ['metrics', 'metrics', 'CUSTOM_METRICS', './src/metrics/index.ts'],
    ['health', 'health', 'HEALTH_INDICATORS', './src/health/index.ts'],
  ] as const)(
    'keeps seam pass-through and import guidance for an existing %s arm without its symbol',
    async (plugin, arm, symbol, from) => {
      const h = await fullStack();
      const path = '/app/shop/setu.config.ts';
      const before = h.read(path).replace('return {', `return { ${arm}: {},`);
      await h.fs.writeFile(path, new TextEncoder().encode(before));
      expect(await h.run([plugin, '--dir', '/app/shop'])).toBe(0);
      expect(h.read(path)).toBe(before);
      expect(h.out.join('\n')).toContain(`Pass the generated artifacts through it: ${arm}:`);
      expect(h.out).toContain(`  Import ${symbol} from '${from}' for it.`);
      expect(h.out.join('\n')).not.toContain(`already sets its ${arm} arm`);
    },
  );
  it.each(['session', 'react-router', 'logger', 'http-security'])(
    'reports the scaffolded %s arm as already configured without replacement instructions',
    async (plugin) => {
      const h = await fullStack();
      const path = '/app/shop/setu.config.ts';
      const before = h.read(path);
      expect(await h.run([plugin, '--dir', '/app/shop'])).toBe(0);
      expect(h.read(path)).toBe(before);
      expect(h.out.join('\n')).toContain('arm; it was left as it is.');
      expect(h.out.join('\n')).not.toContain('Its arm:');
      expect(h.out.join('\n')).not.toContain('with its defaults');
    },
  );
  it.each(rules)(
    'applies rule $rule to full-stack $bare ($arm), idempotently',
    async ({ bare, arm, seam, rule, literal }) => {
      const h = await fullStack();
      const path = '/app/shop/setu.config.ts';
      const before = h.read(path);
      const code = await h.run([bare, '--dir', '/app/shop']);
      if (bare === 'decorator-plugin') {
        expect(code).toBe(1);
        expect(h.err.join('\n')).toContain('This project uses the functional style.');
        expect(h.read(path)).toBe(before);
        return;
      }
      expect(code, h.err.join('\n')).toBe(0);
      const after = h.read(path);
      const output = h.out.join('\n');
      if (rule === 1) {
        const [parent, child] = arm.split('.');
        const value = literal ?? '{}';
        // The websocket bounds and the mail sender render wrapped at the config's line
        // width; whitespace and the trailing commas a wrapped literal carries removed.
        expect(
          bare === 'websocket-plugin' || bare === 'mail-plugin'
            ? after.replace(/\s+/g, ' ').replace(/,(\s*})/g, '$1')
            : after,
        ).toContain(child === undefined ? `${arm}: ${value}` : `${parent}: { ${child}: ${value} }`);
        expect(output).toContain(`wired ${arm} in setu.config.ts`);
        expect(after).not.toBe(before);
      } else if (rule === 2) {
        for (const { from, symbols } of seam!.imports) {
          expect(after).toContain(`from '${from}'`);
          for (const symbol of symbols)
            expect(
              after.match(new RegExp(`import \\{[^}]*\\b${symbol}\\b[^}]*\\}`, 'g')),
            ).toHaveLength(1);
        }
        expect(after).toContain(`${arm}: ${seam!.args}`);
        expect(output).toContain(`wired ${arm} in setu.config.ts`);
      } else {
        expect(after).toBe(before);
        const present = starterArmSet(before, arm, true) === true;
        expect(output).toContain(
          bare === 'messaging-plugin'
            ? 'already registers messaging in memory by default'
            : present
              ? `already sets its ${arm} arm; it was left as it is.`
              : rule === 3
                ? `createFullStackAppFromConfig already registers this plugin with its defaults; set its ${arm} arm in setu.config.ts only to configure it.`
                : `createFullStackAppFromConfig registers this plugin only once its ${arm} arm is set in setu.config.ts.`,
        );
        if (rule === 4 && !present) expect(output).toContain('Its arm:');
      }
      const writes = h.fs.projectWrites.length;
      h.out.length = 0;
      expect(await h.run([bare, '--dir', '/app/shop']), h.err.join('\n')).toBe(0);
      expect(h.read(path)).toBe(after);
      expect(h.fs.projectWrites.length).toBe(writes);
      if (rule === 1 || rule === 2) {
        expect(h.out.filter((line) => line.startsWith('  '))).toEqual([
          // The account-flows recipe follows every `add auth`,
          // whether or not this run wrote the arm.
          ...(bare === 'auth-plugin'
            ? [
                '  Password reset and email verification need an AccountDirectory over your own user table: https://setu-ts.dev/docs/auth-sign-in/#password-reset-and-email-verification',
              ]
            : []),
          bare === 'queue-plugin'
            ? '  setu.config.ts already sets its own queue option; it was left as it is.'
            : `  setu.config.ts already sets its ${arm} arm; it was left as it is.`,
        ]);
      }
    },
  );
  it('merges the second realtime child into the existing parent arm', async () => {
    const h = await fullStack();
    const path = '/app/shop/setu.config.ts';
    expect(await h.run(['sse', '--dir', '/app/shop'])).toBe(0);
    const before = h.read(path);
    expect(before).toContain('realtime: { sse: {} }');
    h.out.length = 0;
    expect(await h.run(['websocket', '--dir', '/app/shop'])).toBe(0);
    // §3.15: the child merges inside the existing `realtime` object instead of
    // printing a step the CLI can take.
    expect(
      h
        .read(path)
        .replace(/\s+/g, ' ')
        .replace(/,(\s*})/g, '$1'),
    ).toContain(
      'realtime: { sse: {}, websocket: { maxConnections: 1_000, heartbeatMs: 30_000, idleTimeoutMs: 75_000 } },',
    );
    expect(h.out).toContain('wired realtime.websocket in setu.config.ts');
    expect(h.out.join('\n')).not.toContain('already sets its realtime.websocket arm');
  });
  it.each(['undefined', 'null', 'false'])(
    'preserves disabled arms with value %s and retains guidance for an unwired seam',
    async (value) => {
      const h = await fullStack();
      const path = '/app/shop/setu.config.ts';
      const before = h
        .read(path)
        .replace('return {', `return { metrics: ${value}, realtime: { sse: ${value} },`);
      await h.fs.writeFile(path, new TextEncoder().encode(before));
      for (const [plugin, arm] of [
        ['metrics', 'metrics'],
        ['sse', 'realtime.sse'],
      ] as const) {
        expect(await h.run([plugin, '--dir', '/app/shop'])).toBe(0);
        const writes = h.fs.projectWrites.length;
        h.out.length = 0;
        expect(await h.run([plugin, '--dir', '/app/shop'])).toBe(0);
        expect(h.read(path)).toBe(before);
        expect(h.fs.projectWrites.length).toBe(writes);
        if (plugin === 'metrics' && value === 'false') {
          expect(h.out).toContain(
            '  setu.config.ts switches this plugin off with metrics: false; remove that option to register it.',
          );
          expect(h.out.join('\n')).not.toContain('Pass the generated artifacts');
        } else if (plugin === 'metrics') {
          expect(h.out.join('\n')).toContain('Pass the generated artifacts through it: metrics:');
          expect(h.out.join('\n')).toContain("Import CUSTOM_METRICS from './src/metrics/index.ts'");
          expect(h.out.join('\n')).not.toContain('already sets its metrics arm');
        } else {
          expect(h.out.filter((line) => line.startsWith('  '))).toEqual([
            `  setu.config.ts already sets its ${arm} arm; it was left as it is.`,
          ]);
        }
      }
    },
  );
  for (const entry of rules.filter(({ rule }) => rule === 1)) {
    it(
      `type-checks inserted ${entry.arm} and every seam against FullStackStarterOptions`,
      { timeout: 120_000 },
      async () => {
        const h = await fullStack();
        for (const { bare } of [...rules.filter(({ rule }) => rule === 2), entry])
          expect(await h.run([bare, '--dir', '/app/shop']), h.err.join('\n')).toBe(0);
        const files = [...new Set(h.fs.projectWrites)]
          .filter((path) => path.startsWith('/app/shop/'))
          .map((path) => ({ path: path.slice('/app/shop/'.length), contents: h.read(path) }));
        const directory = await tempDir({ prefix: 'full-stack-options-' });
        const path = `${directory}/input.json`;
        await nodeFs.writeFile(path, JSON.stringify(files));
        const input = await nodeFs.open(path, 'r');
        const output = await nodeFs.open(`${directory}/output.json`, 'w');
        const errors = await nodeFs.open(`${directory}/errors.txt`, 'w');
        try {
          // Regular descriptors also work where the sandbox refuses subprocess pipe sockets.
          const result = spawnSync(
            process.execPath,
            [
              fileURLToPath(
                new URL('../../fixtures/full-stack-options-compiler.ts', import.meta.url),
              ),
            ],
            {
              cwd: fileURLToPath(new URL('../../../../../', import.meta.url)),
              stdio: [input.fd, output.fd, errors.fd],
              timeout: 110_000,
            },
          );
          expect(result.error, result.error?.message).toBeUndefined();
          expect(result.status, await nodeFs.readFile(`${directory}/errors.txt`, 'utf8')).toBe(0);
          const diagnostics = JSON.parse(
            await nodeFs.readFile(`${directory}/output.json`, 'utf8'),
          ) as {
            valid: readonly { code: number; message: string }[];
            misspelled: readonly { code: number; message: string }[];
            unannotated: readonly { code: number; message: string }[];
          };
          expect(diagnostics.valid).toEqual([]);
          expect(
            diagnostics.misspelled.some(
              ({ code, message }) => code === 2561 && message.includes('messaging'),
            ),
          ).toBe(true);
          expect(diagnostics.unannotated).toEqual([]);
        } finally {
          await input.close();
          await output.close();
          await errors.close();
          await nodeFs.rm(directory, { recursive: true, force: true });
        }
      },
    );
  }
  it.each([
    [
      // A parent that is not an object literal refuses the merge; a literal
      // parent takes the child inside it (§3.15), which the batch tests cover.
      'existing non-literal parent',
      'sse',
      (source: string) => source.replace('return {', 'return { realtime: shared,'),
    ],
    [
      'missing callback',
      'metrics',
      (source: string) => source.replace('(config): FullStackStarterOptions =>', '(config) =>'),
    ],
    [
      'repeated callback',
      'metrics',
      (source: string) => `${source}\nconst other = (config): FullStackStarterOptions => {};`,
    ],
    [
      'unclassifiable callback',
      'metrics',
      (source: string) => source + '\nconst note = `${CUSTOM_METRICS}`;',
    ],
    [
      'conflicting import',
      'metrics',
      (source: string) => `import { CUSTOM_METRICS } from './other.ts';\n${source}`,
    ],
    [
      'existing top-level seam',
      'metrics',
      (source: string) => source.replace('return {', 'return { metrics: {},'),
    ],
  ] as const)('refuses %s without a partial config edit', async (_label, plugin, edit) => {
    const h = await fullStack();
    const path = '/app/shop/setu.config.ts';
    const before = edit(h.read(path));
    await h.fs.writeFile(path, new TextEncoder().encode(before));
    expect(await h.run([plugin, '--dir', '/app/shop']), h.err.join('\n')).toBe(0);
    expect(h.read(path)).toBe(before);
    expect(h.out.join('\n')).not.toContain(`wired ${plugin} in setu.config.ts`);
    expect(h.out.join('\n')).toContain(
      plugin === 'sse'
        ? 'realtime.sse arm is set in setu.config.ts'
        : 'metrics arm in setu.config.ts',
    );
  });
  for (const [name, arm, symbols] of [
    ['events', 'events', ['EVENT_HANDLERS']],
    ['cqrs', 'cqrs', ['COMMAND_HANDLERS', 'QUERY_HANDLERS']],
    ['queue', 'queue', ['QUEUE_PROCESSORS']],
  ] as const) {
    it(`wires ${name} arm and import once in a full-stack config`, async () => {
      const h = await fullStack();
      expect(await h.run([name, '--dir', '/app/shop']), h.err.join('\n')).toBe(0);
      const source = h.read('/app/shop/setu.config.ts');
      expect(source).toContain(`${arm}: {`);
      for (const symbol of symbols) expect(source).toContain(symbol);
      const seam = name === 'queue' ? 'jobs' : name;
      expect(source).toContain(`from './src/${seam}/index.ts'`);
      expect(source.indexOf(`from './src/${seam}/index.ts'`)).toBeGreaterThan(
        source.indexOf("from './src/plugins/index.ts'"),
      );
      expect(h.out.join('\n')).toContain(`wired ${arm} in setu.config.ts`);
      const writes = h.fs.projectWrites.length;
      expect(await h.run([name, '--dir', '/app/shop'])).toBe(0);
      expect(h.fs.projectWrites.length).toBe(writes);
      expect(h.read('/app/shop/setu.config.ts')).toBe(source);
    });
  }
  it('merges the queue transport and processors identically in either add order', async () => {
    const sources: string[] = [];
    for (const order of [
      [[], ['--queue', 'redis']],
      [['--queue', 'redis'], []],
    ]) {
      const h = await fullStack();
      for (const flags of order)
        expect(await h.run(['queue', ...flags, '--dir', '/app/shop']), h.err.join('\n')).toBe(0);
      sources.push(h.read('/app/shop/setu.config.ts'));
    }
    expect(sources[0]).toBe(sources[1]);
    expect(sources[0]).toContain("adapter: 'redis'");
    expect(sources[0]).toContain('processors: [...QUEUE_PROCESSORS]');
  });
  it('retains manual queue arms on a microservice starter and prints the existing guidance', async () => {
    const source = `import { createMicroserviceApp } from '@setu-ts/microservice-starter';\nexport function createApp() { return createMicroserviceApp({ queue: queueOptions }); }\n`;
    const h = harness({ '/app/package.json': '{}', '/app/setu.config.ts': source });
    expect(await h.run(['queue'])).toBe(0);
    expect(h.read('/app/setu.config.ts')).toBe(source);
    expect(h.out.join('\n')).toContain('already sets its own queue option');
  });
  for (const edit of [
    (source: string) => source.replace('return {', 'return { events: options,'),
    (source: string) => source.replace('return {', 'return { events: { ...options },'),
    (source: string) => `import { OTHER } from './src/events/index.ts';\n${source}`,
    (source: string) => `import * as handlers from './src/events/index.ts';\n${source}`,
    (source: string) => `const EVENT_HANDLERS = [];\n${source}`,
  ]) {
    it('fails closed and retains events guidance for an uncertain arm or import', async () => {
      const h = await fullStack();
      const path = '/app/shop/setu.config.ts';
      const source = edit(h.read(path));
      await h.fs.writeFile(path, new TextEncoder().encode(source));
      expect(await h.run(['events', '--dir', '/app/shop'])).toBe(0);
      expect(h.read(path)).toBe(source);
      expect(h.out.join('\n')).toContain(
        'Pass the generated artifacts through it: events: { handlers: EVENT_HANDLERS }',
      );
    });
  }
  it('does not mistake a nested handler mention for a wired top-level property', async () => {
    const h = await fullStack();
    const path = '/app/shop/setu.config.ts';
    const source = `import { EVENT_HANDLERS } from './src/events/index.ts';\n${h.read(path).replace('return {', 'return { events: { custom: { handlers: EVENT_HANDLERS } },')}`;
    await h.fs.writeFile(path, new TextEncoder().encode(source));
    expect(await h.run(['events', '--dir', '/app/shop'])).toBe(0);
    expect(h.read(path)).toContain(
      'events: {\n        custom: { handlers: EVENT_HANDLERS },\n        handlers: EVENT_HANDLERS,',
    );
  });
  it('reuses an existing complete named barrel import while adding the absent arm', async () => {
    const h = await fullStack();
    const path = '/app/shop/setu.config.ts';
    await h.fs.writeFile(
      path,
      new TextEncoder().encode(
        `import { EVENT_HANDLERS } from './src/events/index.ts';\n${h.read(path)}`,
      ),
    );
    expect(await h.run(['events', '--dir', '/app/shop'])).toBe(0);
    expect(h.read(path).match(/import \{ EVENT_HANDLERS \}/g)).toHaveLength(1);
    expect(h.read(path)).toContain('events: { handlers: EVENT_HANDLERS }');
  });
  it('leaves a shadowed seam import unwired and prints pass-through guidance', async () => {
    const h = await fullStack();
    const path = '/app/shop/setu.config.ts';
    const before = `import { CUSTOM_METRICS } from './src/metrics/index.ts';\n${h.read(path).replace('return {', 'const CUSTOM_METRICS = [];\n      return {')}`;
    await h.fs.writeFile(path, new TextEncoder().encode(before));
    expect(await h.run(['metrics', '--dir', '/app/shop'])).toBe(0);
    expect(h.read(path)).toBe(before);
    expect(h.out.join('\n')).not.toContain('wired metrics in setu.config.ts');
    expect(h.out.join('\n')).toContain('Pass the generated artifacts through it: metrics:');
    expect(h.out.join('\n')).toContain("Import CUSTOM_METRICS from './src/metrics/index.ts'");
  });
});

describe('M133 setu add mcp', () => {
  it('V12-2 leaves the config unchanged and prints the required options and marked-route prerequisite', async () => {
    const h = harness({
      '/app/package.json': '{}',
      '/app/setu.config.ts': CLASS_BASED_INGRESS_CONFIG,
    });
    expect(await h.run(['mcp'])).toBe(0);
    expect(h.read('/app/setu.config.ts')).toBe(CLASS_BASED_INGRESS_CONFIG);
    expect(h.out.join('\n')).toContain('McpPlugin({})');
    expect(h.out.join('\n')).toContain(
      'boots with it only once at least one route is marked with mcpTool() or @McpTool()',
    );
  });
  it('adds the package and SDK optional peer to npm without inventing zero-config registration', async () => {
    const h = harness({
      '/app/package.json': JSON.stringify({ type: 'module', dependencies: {} }),
    });
    expect(await h.run(['mcp'])).toBe(0);
    const manifest = JSON.parse(h.read('/app/package.json')) as {
      dependencies: Record<string, string>;
    };
    expect(manifest.dependencies['@setu-ts/mcp-plugin']).toBe(`^${VERSION}`);
    expect(manifest.dependencies['@modelcontextprotocol/server']).toBe('^2.4.0');
    expect(h.out.join('\n')).not.toContain('McpPlugin()');
  });
  it('adds the package and SDK peer to Deno', async () => {
    const h = harness({ '/app/deno.json': DENO_MANIFEST });
    expect(await h.run(['mcp'])).toBe(0);
    const manifest = JSON.parse(h.read('/app/deno.json')) as { imports: Record<string, string> };
    expect(manifest.imports['@modelcontextprotocol/server']).toBe(
      'npm:@modelcontextprotocol/server@^2.4.0',
    );
  });
});

// The graphql and gRPC plugins load their runtime lazily from an OPTIONAL peer,
// which no package manager installs for the consumer: before these entries the
// app failed at start with GraphqlRuntimeLoadError / the connect load error.
describe('setu add graphql and grpc record their runtime peers', () => {
  const CASES: readonly (readonly [name: string, peers: Readonly<Record<string, string>>])[] = [
    ['graphql', { graphql: '^16.6.0' }],
    ['grpc', { '@connectrpc/connect': '^2.2.0', '@bufbuild/protobuf': '^2.7.0' }],
  ];
  it.each(CASES)('%s on npm', async (name, peers) => {
    const h = harness({
      '/app/package.json': JSON.stringify({ type: 'module', dependencies: {} }),
    });
    expect(await h.run([name])).toBe(0);
    const { dependencies } = JSON.parse(h.read('/app/package.json')) as {
      dependencies: Record<string, string>;
    };
    expect(dependencies).toEqual({ [`@setu-ts/${name}-plugin`]: `^${VERSION}`, ...peers });
    expect(h.out.join('\n')).toContain('npm install');
  });
  it.each(CASES)('%s on Deno', async (name, peers) => {
    const h = harness({ '/app/deno.json': DENO_MANIFEST });
    expect(await h.run([name])).toBe(0);
    const { imports } = JSON.parse(h.read('/app/deno.json')) as { imports: Record<string, string> };
    for (const [peer, range] of Object.entries(peers))
      expect(imports[peer]).toBe(`npm:${peer}@${range}`);
  });
  it('both in one command', async () => {
    const h = harness({
      '/app/package.json': JSON.stringify({ type: 'module', dependencies: {} }),
    });
    expect(await h.run(['graphql', 'grpc'])).toBe(0);
    const { dependencies } = JSON.parse(h.read('/app/package.json')) as {
      dependencies: Record<string, string>;
    };
    expect(Object.keys(dependencies)).toEqual(
      expect.arrayContaining(['graphql', '@connectrpc/connect', '@bufbuild/protobuf']),
    );
  });
});

it('setu add mcp installs the SDK peer for a Workers project', async () => {
  const h = harness({
    '/app/package.json': JSON.stringify({ scripts: { dev: 'wrangler dev' }, dependencies: {} }),
    '/app/wrangler.toml': 'name = "edge"\n',
  });
  expect(await h.run(['mcp'])).toBe(0);
  expect(JSON.parse(h.read('/app/package.json')).dependencies['@modelcontextprotocol/server']).toBe(
    '^2.4.0',
  );
});

describe('M140b Workers additions', () => {
  it.each(['node', 'cloudflare-workers'] as const)(
    'queue installation follows the runtime restriction on %s',
    async (runtime) => {
      const h = harness();
      expect(
        await runNewCommand(parseArgs(['shop', '--runtime', runtime]), {
          warnAboutAncestorManifest: () => {},
          fs: h.fs,
          secret: generateSecret,
          cwd: '/app',
          log: (line) => h.out.push(line),
          error: (line) => h.err.push(line),
        }),
      ).toBe(0);
      const before = h.read('/app/shop/package.json');
      const writesBefore = [...h.fs.projectWrites];
      expect(await h.run(['queue', '--dir', '/app/shop'])).toBe(
        runtime === 'cloudflare-workers' ? 1 : 0,
      );
      if (runtime === 'cloudflare-workers') {
        expect(h.err.join('\n')).toContain("its default queue lives in one isolate's memory");
        expect(h.err.join('\n')).toContain('CloudflarePlugin({ queue: { binding } })');
        expect(h.read('/app/shop/package.json')).toBe(before);
        expect(h.fs.projectWrites).toEqual(writesBefore);
      } else {
        expect(h.read('/app/shop/package.json')).toContain('@setu-ts/queue-plugin');
      }
    },
  );
  it('registers CloudflarePlugin when the Worker already depends on its package', async () => {
    const h = harness();
    expect(
      await runNewCommand(parseArgs(['shop', '--runtime', 'cloudflare-workers']), {
        warnAboutAncestorManifest: () => {},
        fs: h.fs,
        secret: generateSecret,
        cwd: '/app',
        log: (line) => h.out.push(line),
        error: (line) => h.err.push(line),
      }),
    ).toBe(0);
    expect(h.fs.has('/app/shop/deno.json')).toBe(false);
    const manifest = h.read('/app/shop/package.json');
    const entry = h.read('/app/shop/src/index.ts');
    expect(manifest).toContain('@setu-ts/cloudflare-plugin');
    expect(await h.run(['cloudflare', '--dir', '/app/shop'])).toBe(0);
    expect(h.read('/app/shop/package.json')).toBe(manifest);
    expect(h.read('/app/shop/src/index.ts')).toBe(entry);
    expect(h.fs.has('/app/shop/deno.json')).toBe(false);
    expect(h.out.join('\n')).toContain('through withApplication — wrangler.toml shows both.');
    // The generated config is edited, so neither step is left to the developer.
    const config = h.read('/app/shop/setu.config.ts');
    // RuntimePlugin already receives waitUntil, so CloudflarePlugin uses the runtime's sink.
    expect(config).toContain('CloudflarePlugin({ env }),');
    expect(config).toContain('RuntimePlugin({ env, ...(waitUntil ? { waitUntil } : {})');
    expect(config).not.toContain('_waitUntil');
    expect(h.out.join('\n')).toContain('  Registered CloudflarePlugin in setu.config.ts.');
    expect(h.out.join('\n')).not.toContain('rename the');
    expect(h.out.join('\n')).not.toContain('Register CloudflarePlugin(');
  });

  it('prints registration guidance for a full-stack Worker with the package already installed', async () => {
    const h = harness();
    expect(
      await runNewCommand(
        parseArgs(['shop', '--template', 'full-stack', '--runtime', 'cloudflare-workers']),
        {
          warnAboutAncestorManifest: () => {},
          fs: h.fs,
          secret: generateSecret,
          cwd: '/app',
          log: (line) => h.out.push(line),
          error: (line) => h.err.push(line),
        },
      ),
    ).toBe(0);
    const manifest = h.read('/app/shop/package.json');
    const config = h.read('/app/shop/setu.config.ts');
    const entry = h.read('/app/shop/src/index.ts');
    expect(manifest).toContain('@setu-ts/cloudflare-plugin');
    h.out.length = 0;

    expect(await h.run(['cloudflare', '--dir', '/app/shop'])).toBe(0);
    expect(h.out.join('\n')).toContain('app.register(CloudflarePlugin({ env }));');
    expect(h.out.join('\n')).toContain('through withApplication');
    expect(h.read('/app/shop/package.json')).toBe(manifest);
    expect(h.read('/app/shop/setu.config.ts')).toBe(config);
    expect(h.read('/app/shop/src/index.ts')).toBe(entry);
  });

  it('prints no alternative registration when the config already calls CloudflarePlugin', async () => {
    const h = harness();
    expect(
      await runNewCommand(parseArgs(['shop', '--runtime', 'cloudflare-workers']), {
        warnAboutAncestorManifest: () => {},
        fs: h.fs,
        secret: generateSecret,
        cwd: '/app',
        log: (line) => h.out.push(line),
        error: (line) => h.err.push(line),
      }),
    ).toBe(0);
    expect(await h.run(['cloudflare', '--dir', '/app/shop'])).toBe(0);
    // The call stays in setu.config.ts while the package leaves the manifest.
    const manifest = JSON.parse(h.read('/app/shop/package.json')) as {
      dependencies: Record<string, string>;
    };
    delete manifest.dependencies['@setu-ts/cloudflare-plugin'];
    await h.fs.writeFile(
      '/app/shop/package.json',
      new TextEncoder().encode(JSON.stringify(manifest, null, 2)),
    );
    h.out.length = 0;
    expect(await h.run(['cloudflare', '--dir', '/app/shop'])).toBe(0);
    expect(h.read('/app/shop/package.json')).toContain('@setu-ts/cloudflare-plugin');
    expect(h.read('/app/shop/setu.config.ts').match(/CloudflarePlugin\(/g)).toHaveLength(1);
    // A second call would fail at boot with a duplicate plugin name.
    expect(h.out.join('\n')).not.toContain('Register CloudflarePlugin(');
    expect(h.out.join('\n')).not.toContain('If RuntimePlugin does not receive waitUntil');
  });
});

it('prints the shape of a gated starter arm, with a prefix for full-stack static files', async () => {
  const h = harness();
  expect(
    await runNewCommand(parseArgs(['shop', '--template', 'full-stack']), {
      warnAboutAncestorManifest: () => {},
      fs: h.fs,
      secret: generateSecret,
      cwd: '/app',
      log: (line) => h.out.push(line),
      error: (line) => h.err.push(line),
    }),
  ).toBe(0);
  const arms: readonly (readonly [string, string])[] = [
    ['graphql', "graphql: { typeDefs: '<your-schema>', resolvers: {} }"],
    ['static', "static: { root: '<public-directory>', urlPrefix: '/files' }"],
    // The websocket arm the CLI can build whole is written, not printed.
    [
      'websocket',
      'realtime: { websocket: { maxConnections: 1_000, heartbeatMs: 30_000, idleTimeoutMs: 75_000 } }',
    ],
    // The database arm the CLI can build whole is written, not printed.
    ['database', "database: { type: 'memory' }"],
    [
      'feature-flags',
      "featureFlags: { provider: 'static', options: { flags: { example: { enabled: false } } } }",
    ],
    ['di', 'di: {}'],
  ];
  const written: Readonly<Record<string, string>> = {
    websocket: 'realtime.websocket',
    database: 'database',
    'feature-flags': 'featureFlags',
    di: 'di',
  };
  for (const [pkg, arm] of arms) {
    h.out.length = 0;
    expect(await h.run([pkg, '--dir', '/app/shop', '--yes']), h.err.join('\n')).toBe(0);
    if (written[pkg] !== undefined) {
      const config = h.read('/app/shop/setu.config.ts');
      // The websocket literal is rendered wrapped; whitespace and the trailing
      // commas a wrapped literal carries removed.
      expect(
        pkg === 'websocket' ? config.replace(/\s+/g, ' ').replace(/,(\s*})/g, '$1') : config,
      ).toContain(arm);
      expect(h.out).toContain(`wired ${written[pkg]} in setu.config.ts`);
    } else expect(h.out).toContain(`  Its arm: ${arm}`);
    expect(h.out.some((line) => line.includes('The urlPrefix is required here'))).toBe(
      pkg === 'static',
    );
  }
  // A second realtime arm merges inside the existing `realtime` object (§3.15).
  const configPath = '/app/shop/setu.config.ts';
  h.out.length = 0;
  expect(await h.run(['sse', '--dir', '/app/shop', '--yes'])).toBe(0);
  expect(
    h
      .read(configPath)
      .replace(/\s+/g, ' ')
      .replace(/,(\s*})/g, '$1'),
  ).toContain(
    'realtime: { websocket: { maxConnections: 1_000, heartbeatMs: 30_000, idleTimeoutMs: 75_000 }, sse: {} },',
  );
  expect(h.out).toContain('wired realtime.sse in setu.config.ts');
  // An always-on arm needs no value.
  h.out.length = 0;
  expect(await h.run(['cache', '--dir', '/app/shop', '--yes'])).toBe(0);
  expect(h.out.some((line) => line.startsWith('  Its arm:'))).toBe(false);
  // Full-stack's auth keeps its own recipe line.
  h.out.length = 0;
  expect(await h.run(['auth', '--dir', '/app/shop', '--yes'])).toBe(0);
  expect(h.out.filter((line) => line.startsWith('  Its arm:'))).toEqual([
    '  Its arm: auth: { signIn: { providers: [] }, local: { verify: (email, password, request) => <your credential check> } }',
  ]);
});

it('prints the auth arm on a hand-written REST starter config', async () => {
  const config =
    `import { createRestApp } from '@setu-ts/rest-starter';\n` +
    'export function createApp() {\n  return createRestApp({});\n}\n';
  const h = harness({ '/app/deno.json': DENO_MANIFEST, '/app/setu.config.ts': config });
  expect(await h.run(['auth'])).toBe(0);
  expect(h.out).toContain('  Its arm: auth: { jwt: {}, rbac: { roles: {} } }');
  expect(h.read('/app/setu.config.ts')).toBe(config);
});

describe('the complete registrations are written', () => {
  const SMTP_CALL =
    "MailPlugin({ provider: 'smtp', options: { host: process.env.SMTP_HOST || '127.0.0.1', port: Number(process.env.SMTP_PORT || '1025') }, defaults: { from: process.env.MAIL_FROM || 'no-reply@example.com' } })";
  // A non-starter config: the plain `createApp` the rest and microservice
  // scaffolds emit, with the plugin list `withRegistration` inserts into.
  const plainNode = (config = FUNCTIONAL_CONFIG) =>
    harness({ '/app/package.json': '{}', '/app/setu.config.ts': config });
  const withCall = (config: string, symbol: string, pkg: string, call: string): string =>
    config
      .replace('...(devtool?.plugins ?? []),', `${call},\n      ...(devtool?.plugins ?? []),`)
      .replace(
        "import { createApplication } from '@setu-ts/kernel';",
        `import { createApplication } from '@setu-ts/kernel';\nimport { ${symbol} } from '@setu-ts/${pkg}';`,
      );
  // Whitespace and trailing commas removed: a long call is rendered wrapped.
  const flat = (text: string): string => text.replace(/\s+/g, ' ').replace(/,([ })\]])/g, '$1');

  it.each([
    ['database', ['database'], 'database-plugin', "DatabasePlugin({ type: 'memory' })"],
    [
      'database --type memory',
      ['database', '--type', 'memory'],
      'database-plugin',
      "DatabasePlugin({ type: 'memory' })",
    ],
    ['auth', ['auth'], 'auth-plugin', 'AuthPlugin({ jwt: {}, rbac: { roles: {} } })'],
    ['mail --provider smtp', ['mail', '--provider', 'smtp'], 'mail-plugin', SMTP_CALL],
    [
      'mail --provider ses',
      ['mail', '--provider', 'ses'],
      'mail-plugin',
      "MailPlugin({ provider: 'ses', options: {}, defaults: { from: process.env.MAIL_FROM || 'no-reply@example.com' } })",
    ],
    [
      'telemetry',
      ['telemetry'],
      'telemetry-plugin',
      "TelemetryPlugin({ excludePaths: ['/live', '/ready', '/health', '/metrics'] })",
    ],
  ] as const)(
    'writes %s once, imported, and printed as registered',
    async (_label, argv, pkg, call) => {
      const h = plainNode();
      expect(await h.run([...argv]), h.err.join('\n')).toBe(0);
      const config = flat(h.read('/app/setu.config.ts'));
      expect(config.split(flat(call)).length - 1).toBe(1);
      expect(config).toContain(
        `import { ${call.slice(0, call.indexOf('('))} } from '@setu-ts/${pkg}';`,
      );
      const out = h.out.join('\n');
      expect(out).not.toContain('In setu.config.ts:');
      expect(out).not.toMatch(/Register .+ in setu\.config\.ts\./);
      expect(out).toContain(`  setu.config.ts now registers ${call}.`);
    },
  );

  it('says on Workers that the client must answer the websocket check', async () => {
    const h = harness();
    expect(
      await runNewCommand(
        parseArgs(['shop', '--template', 'rest', '--runtime', 'cloudflare-workers']),
        {
          warnAboutAncestorManifest: () => {},
          fs: h.fs,
          secret: generateSecret,
          cwd: '/app',
          log: (line) => h.out.push(line),
          error: (line) => h.err.push(line),
        },
      ),
    ).toBe(0);
    expect(await h.run(['websocket', '--dir', '/app/shop']), h.err.join('\n')).toBe(0);
    const out = h.out.join('\n');
    expect(out).toContain('On Workers the check is the text "ping": the client must send');
    expect(out).not.toContain('answers the check by itself');
  });

  it('writes the websocket connection bounds into a rest scaffold, once', async () => {
    const h = harness();
    expect(
      await runNewCommand(parseArgs(['shop', '--template', 'rest']), {
        warnAboutAncestorManifest: () => {},
        fs: h.fs,
        secret: generateSecret,
        cwd: '/app',
        log: (line) => h.out.push(line),
        error: (line) => h.err.push(line),
      }),
    ).toBe(0);
    expect(await h.run(['websocket', '--dir', '/app/shop']), h.err.join('\n')).toBe(0);
    const config = h.read('/app/shop/setu.config.ts');
    // Whitespace removed: a long call is rendered wrapped.
    const flat = config.replace(/\s+/g, ' ');
    expect(
      flat.split(
        'WebSocketPlugin({ maxConnections: 1_000, heartbeatMs: 30_000, idleTimeoutMs: 75_000 })',
      ).length - 1,
    ).toBe(1);
    expect(config).toContain("import { WebSocketPlugin } from '@setu-ts/websocket-plugin';");
    expect(h.out.join('\n')).toContain(
      '  setu.config.ts now registers WebSocketPlugin({ maxConnections: 1_000, heartbeatMs: 30_000, idleTimeoutMs: 75_000 }).',
    );
    expect(h.out.join('\n')).toContain(
      '  The idle timeout closes a connection that is gone; a connected browser answers the check by itself.',
    );
  });

  it('keeps an existing WebSocketPlugin call with its own bounds', async () => {
    const h = plainNode(
      withCall(
        FUNCTIONAL_CONFIG,
        'WebSocketPlugin',
        'websocket-plugin',
        'WebSocketPlugin({ maxMessageBytes: 4096 })',
      ),
    );
    expect(await h.run(['websocket']), h.err.join('\n')).toBe(0);
    const config = h.read('/app/setu.config.ts');
    expect(config).toContain('WebSocketPlugin({ maxMessageBytes: 4096 })');
    expect(config.split('WebSocketPlugin(').length - 1).toBe(1);
    expect(config).not.toContain('maxConnections');
  });

  const TRANSACTIONAL_CALL =
    'IdempotencyPlugin({ transactional: { store: createDatabaseIdempotencyStore(), purge: { schedule: false } } })';
  const denoManifest = (...packages: readonly string[]): string =>
    JSON.stringify(
      {
        tasks: { start: 'deno run main.ts' },
        imports: Object.fromEntries(packages.map((p) => [`@setu-ts/${p}`, `jsr:@setu-ts/${p}@^1`])),
      },
      null,
      2,
    );

  it('writes the transactional idempotency registration beside agent-runs', async () => {
    const h = harness({
      '/app/deno.json': denoManifest('kernel', 'agent-runs-plugin', 'database-plugin'),
      '/app/setu.config.ts': FUNCTIONAL_CONFIG,
    });
    expect(await h.run(['idempotency']), h.err.join('\n')).toBe(0);
    const config = flat(h.read('/app/setu.config.ts'));
    expect(config.split(flat(TRANSACTIONAL_CALL)).length - 1).toBe(1);
    expect(h.read('/app/setu.config.ts')).toContain(
      "import { createDatabaseIdempotencyStore } from '@setu-ts/database-plugin';",
    );
    expect(h.out.join('\n')).toContain(`  setu.config.ts now registers ${TRANSACTIONAL_CALL}.`);
    // The run names the table that the store still needs.
    expect(h.out.join('\n')).toContain('create the table of its `Idempotency` entity');
    expect(h.out.join('\n')).toContain(
      'https://setu-ts.dev/docs/database-stores/#tier-c-idempotency-store',
    );
  });

  it('merges the store import into an existing database-plugin import', async () => {
    const config = FUNCTIONAL_CONFIG.replace(
      "import { createApplication } from '@setu-ts/kernel';",
      "import { createApplication } from '@setu-ts/kernel';\nimport { DatabasePlugin } from '@setu-ts/database-plugin';",
    );
    const h = harness({
      '/app/deno.json': denoManifest('kernel', 'agent-runs-plugin', 'database-plugin'),
      '/app/setu.config.ts': config,
    });
    expect(await h.run(['idempotency']), h.err.join('\n')).toBe(0);
    const after = h.read('/app/setu.config.ts');
    expect(after).toContain(
      "import { createDatabaseIdempotencyStore, DatabasePlugin } from '@setu-ts/database-plugin';",
    );
    expect(after.split("from '@setu-ts/database-plugin'").length - 1).toBe(1);
    expect(flat(after)).toContain(flat(TRANSACTIONAL_CALL));
  });

  // The second row is an import whose clause the lexer cannot read: what it
  // binds is unknown, so it counts as binding the name.
  it.each([
    "import { createDatabaseIdempotencyStore } from './store.ts';",
    "import defer * as createDatabaseIdempotencyStore from './store.ts';",
  ])('does not merge the store import when another import binds the name: %s', async (other) => {
    const config = FUNCTIONAL_CONFIG.replace(
      "import { createApplication } from '@setu-ts/kernel';",
      `import { createApplication } from '@setu-ts/kernel';\nimport { DatabasePlugin } from '@setu-ts/database-plugin';\n${other}`,
    );
    const h = harness({
      '/app/deno.json': denoManifest('kernel', 'agent-runs-plugin', 'database-plugin'),
      '/app/setu.config.ts': config,
    });
    await h.run(['idempotency']);
    const after = h.read('/app/setu.config.ts');
    expect(after).toContain(other);
    expect(after).toContain("import { DatabasePlugin } from '@setu-ts/database-plugin';");
    expect(after).not.toContain('createDatabaseIdempotencyStore, DatabasePlugin');
  });

  // Only a definition with `transactionalTools` needs the transactional store.
  it.each([
    ['the plain call', ['idempotency']],
    ['the Redis arm', ['idempotency', '--store', 'redis']],
    ['a batch with database after it', ['idempotency', 'database', '--type', 'memory']],
  ] as const)('writes %s beside agent-runs without database-plugin', async (_label, argv) => {
    const h = harness({
      '/app/deno.json': denoManifest('kernel', 'agent-runs-plugin'),
      '/app/setu.config.ts': FUNCTIONAL_CONFIG,
    });
    expect(await h.run([...argv]), h.err.join('\n')).toBe(0);
    const config = h.read('/app/setu.config.ts');
    expect(config).toContain('IdempotencyPlugin(');
    expect(config).not.toContain('transactional');
    expect(h.out.join('\n')).not.toContain('transactionalTools');
  });

  it('keeps the bare idempotency call when agent-runs is absent', async () => {
    const h = harness({
      '/app/deno.json': denoManifest('kernel'),
      '/app/setu.config.ts': FUNCTIONAL_CONFIG,
    });
    expect(await h.run(['idempotency']), h.err.join('\n')).toBe(0);
    const config = h.read('/app/setu.config.ts');
    expect(config).toContain('IdempotencyPlugin()');
    expect(config).not.toContain('transactional');
    expect(config).not.toContain('createDatabaseIdempotencyStore');
  });

  it('writes the Redis idempotency arm with the transactional option beside agent-runs', async () => {
    const h = harness({
      '/app/deno.json': denoManifest('kernel', 'agent-runs-plugin', 'database-plugin'),
      '/app/setu.config.ts': FUNCTIONAL_CONFIG,
    });
    expect(await h.run(['idempotency', '--store', 'redis']), h.err.join('\n')).toBe(0);
    const config = flat(h.read('/app/setu.config.ts'));
    // One call carries both keys: the transport's store, then the transactional
    // store a definition with `transactionalTools` needs to boot.
    expect(config.split('IdempotencyPlugin(').length - 1).toBe(1);
    expect(config).toContain(flat("store: { type: 'redis', namespace: 'app', url:"));
    expect(config).toContain(
      flat(
        'transactional: { store: createDatabaseIdempotencyStore(), purge: { schedule: false } }',
      ),
    );
    expect(config.indexOf('store: {')).toBeLessThan(config.indexOf('transactional: {'));
    expect(h.read('/app/setu.config.ts')).toContain(
      "import { createDatabaseIdempotencyStore } from '@setu-ts/database-plugin';",
    );
  });

  it('merges the transactional option into an existing idempotency call beside agent-runs', async () => {
    const h = harness({
      '/app/deno.json': denoManifest('kernel', 'agent-runs-plugin', 'database-plugin'),
      '/app/setu.config.ts': withCall(
        FUNCTIONAL_CONFIG,
        'IdempotencyPlugin',
        'idempotency-plugin',
        "IdempotencyPlugin({ namespace: 'x' })",
      ),
    });
    expect(await h.run(['idempotency']), h.err.join('\n')).toBe(0);
    const after = h.read('/app/setu.config.ts');
    const config = flat(after);
    // The developer's key stays; the transactional option is merged in beside it.
    expect(config).toContain("namespace: 'x'");
    expect(config).toContain(
      flat(
        'transactional: { store: createDatabaseIdempotencyStore(), purge: { schedule: false } }',
      ),
    );
    expect(after.split('IdempotencyPlugin(').length - 1).toBe(1);
    expect(after).toContain(
      "import { createDatabaseIdempotencyStore } from '@setu-ts/database-plugin';",
    );
    // A merge into a configured call names the option added, not the whole
    // call: the developer's own keys stay in it.
    expect(h.out.join('\n')).toContain(
      '  setu.config.ts: IdempotencyPlugin now passes transactional: { store: createDatabaseIdempotencyStore(), purge: { schedule: false } }.',
    );
    expect(h.out.join('\n')).not.toContain('now registers');
  });

  it('reports the transactional option when an existing idempotency call is a spread', async () => {
    const h = harness({
      '/app/deno.json': denoManifest('kernel', 'agent-runs-plugin', 'database-plugin'),
      '/app/setu.config.ts': withCall(
        FUNCTIONAL_CONFIG,
        'IdempotencyPlugin',
        'idempotency-plugin',
        'IdempotencyPlugin({ ...base })',
      ),
    });
    expect(await h.run(['idempotency']), h.err.join('\n')).toBe(0);
    // The call cannot be merged, so it stays as it is and the note names the
    // option and the import it reads.
    expect(h.read('/app/setu.config.ts')).toContain('IdempotencyPlugin({ ...base })');
    const out = h.out.join('\n');
    expect(out).toContain(
      '  A run definition with transactionalTools needs a transactional IdempotencyPlugin; add to its options: transactional: { store: createDatabaseIdempotencyStore(), purge: { schedule: false } }',
    );
    expect(out).toContain(
      "  import { createDatabaseIdempotencyStore } from '@setu-ts/database-plugin';",
    );
    expect(h.read('/app/deno.json')).toContain('@setu-ts/idempotency-plugin');
  });

  it('reports the Redis store selection beside the transactional note when the call is a spread', async () => {
    const h = harness({
      '/app/deno.json': denoManifest('kernel', 'agent-runs-plugin', 'database-plugin'),
      '/app/setu.config.ts': withCall(
        FUNCTIONAL_CONFIG,
        'IdempotencyPlugin',
        'idempotency-plugin',
        'IdempotencyPlugin({ ...base })',
      ),
    });
    expect(await h.run(['idempotency', '--store', 'redis']), h.err.join('\n')).toBe(0);
    expect(h.read('/app/setu.config.ts')).toContain('IdempotencyPlugin({ ...base })');
    const out = h.out.join('\n');
    // The note still speaks — the option the call must carry by hand …
    expect(out).toContain(
      '  A run definition with transactionalTools needs a transactional IdempotencyPlugin; add to its options: transactional: { store: createDatabaseIdempotencyStore(), purge: { schedule: false } }',
    );
    // … and so does the transport guidance the note used to swallow: the Redis
    // store this run selected, printed as the preserved call it would set.
    expect(out).toContain('Set IdempotencyPlugin({ store:');
    expect(out).toContain('the existing call was preserved.');
  });

  // Beside agent-runs the run wants the transactional write whatever the store
  // flag says: the bare call, which `transactionalTools` cannot use, is never the printed one,
  // for any store arm and for no flag at all.
  it('never prints the bare idempotency call for --store memory beside a spread call', async () => {
    const h = harness({
      '/app/deno.json': denoManifest('kernel', 'agent-runs-plugin', 'database-plugin'),
      '/app/setu.config.ts': withCall(
        FUNCTIONAL_CONFIG,
        'IdempotencyPlugin',
        'idempotency-plugin',
        'IdempotencyPlugin({ ...base })',
      ),
    });
    expect(await h.run(['idempotency', '--store', 'memory']), h.err.join('\n')).toBe(0);
    const out = h.out.join('\n');
    // The memory arm's bare call is the one `transactionalTools` cannot use; the
    // preserved call printed instead carries the transactional option.
    expect(out).not.toContain('Set IdempotencyPlugin()');
    expect(out).toContain('Set IdempotencyPlugin({ transactional:');
  });

  it('never prints the bare idempotency call for a bare run beside a spread call', async () => {
    const h = harness({
      '/app/deno.json': denoManifest('kernel', 'agent-runs-plugin', 'database-plugin'),
      '/app/setu.config.ts': withCall(
        FUNCTIONAL_CONFIG,
        'IdempotencyPlugin',
        'idempotency-plugin',
        'IdempotencyPlugin({ ...base })',
      ),
    });
    expect(await h.run(['idempotency']), h.err.join('\n')).toBe(0);
    const out = h.out.join('\n');
    // No flag compares against nothing: the run prints the preserved call whole
    // with the transactional option, or nothing about it — never the bare call.
    expect(out).not.toContain('Set IdempotencyPlugin()');
  });

  it('never prints the bare idempotency call for --store redis beside a spread call', async () => {
    const h = harness({
      '/app/deno.json': denoManifest('kernel', 'agent-runs-plugin', 'database-plugin'),
      '/app/setu.config.ts': withCall(
        FUNCTIONAL_CONFIG,
        'IdempotencyPlugin',
        'idempotency-plugin',
        'IdempotencyPlugin({ ...base })',
      ),
    });
    expect(await h.run(['idempotency', '--store', 'redis']), h.err.join('\n')).toBe(0);
    const out = h.out.join('\n');
    // The Redis selection rides in the preserved call beside the transactional
    // option; the bare call is never printed.
    expect(out).not.toContain('Set IdempotencyPlugin()');
    expect(out).toContain('transactional:');
  });

  it('leaves an idempotency call that already carries transactional alone beside agent-runs', async () => {
    const h = harness({
      '/app/deno.json': denoManifest('kernel', 'agent-runs-plugin', 'database-plugin'),
      '/app/setu.config.ts': withCall(
        FUNCTIONAL_CONFIG,
        'IdempotencyPlugin',
        'idempotency-plugin',
        'IdempotencyPlugin({ transactional: { store: createDatabaseIdempotencyStore(), purge: { schedule: false } } })',
      ),
    });
    const before = h.read('/app/setu.config.ts');
    expect(await h.run(['idempotency']), h.err.join('\n')).toBe(0);
    // The boot requirement is met by the developer's own configuration: nothing
    // is written to the config and nothing is printed about the call.
    expect(h.read('/app/setu.config.ts')).toBe(before);
    const out = h.out.join('\n');
    expect(out).not.toContain('transactional');
    expect(out).not.toContain('IdempotencyPlugin');
  });

  // A re-run on an installed project never reaches the final guidance branch,
  // so the transactional note has to be said from the already-installed branch
  // too. The first run installs the package at the range the CLI writes; the
  // second is the re-run whose note the branch must reach.
  it('reports the transactional option on re-run when an installed call cannot be merged', async () => {
    const h = harness({
      '/app/deno.json': denoManifest('kernel', 'agent-runs-plugin', 'database-plugin'),
      '/app/setu.config.ts': withCall(
        FUNCTIONAL_CONFIG,
        'IdempotencyPlugin',
        'idempotency-plugin',
        'IdempotencyPlugin({ ...base })',
      ),
    });
    const before = h.read('/app/setu.config.ts');
    expect(await h.run(['idempotency']), h.err.join('\n')).toBe(0);
    h.out.length = 0;
    expect(await h.run(['idempotency']), h.err.join('\n')).toBe(0);
    // The merge cannot land, so the call stays as it is and the note names the
    // option and the import it reads — said on the re-run, from the
    // already-installed branch.
    expect(h.read('/app/setu.config.ts')).toBe(before);
    const out = h.out.join('\n');
    expect(out).toContain(
      '  A run definition with transactionalTools needs a transactional IdempotencyPlugin; add to its options: transactional: { store: createDatabaseIdempotencyStore(), purge: { schedule: false } }',
    );
    expect(out).toContain(
      "  import { createDatabaseIdempotencyStore } from '@setu-ts/database-plugin';",
    );
  });

  it('reports the transactional option beside agent-runs when the config holds two idempotency calls', async () => {
    const config = FUNCTIONAL_CONFIG.replace(
      '...(devtool?.plugins ?? []),',
      "IdempotencyPlugin({ namespace: 'a' }),\n      IdempotencyPlugin({ namespace: 'b' }),\n      ...(devtool?.plugins ?? []),",
    ).replace(
      "import { createApplication } from '@setu-ts/kernel';",
      "import { createApplication } from '@setu-ts/kernel';\nimport { IdempotencyPlugin } from '@setu-ts/idempotency-plugin';",
    );
    const h = harness({
      '/app/deno.json': denoManifest('kernel', 'agent-runs-plugin', 'database-plugin'),
      '/app/setu.config.ts': config,
    });
    expect(await h.run(['idempotency']), h.err.join('\n')).toBe(0);
    h.out.length = 0;
    expect(await h.run(['idempotency']), h.err.join('\n')).toBe(0);
    // Two calls are not one mergeable literal: nothing is written, and the
    // re-run on the installed project says the note from its own branch.
    expect(h.read('/app/setu.config.ts')).toBe(config);
    const out = h.out.join('\n');
    expect(out).toContain(
      '  A run definition with transactionalTools needs a transactional IdempotencyPlugin; add to its options: transactional: { store: createDatabaseIdempotencyStore(), purge: { schedule: false } }',
    );
    expect(out).toContain(
      "  import { createDatabaseIdempotencyStore } from '@setu-ts/database-plugin';",
    );
  });

  // A `transactional` key holding a literal falsy value does not meet the boot
  // requirement, and a merge will not overwrite it: the note tells the
  // developer to set it rather than adding a second key beside it.
  it('reports a transactional option set to false instead of merging over it', async () => {
    const h = harness({
      '/app/deno.json': denoManifest('kernel', 'agent-runs-plugin', 'database-plugin'),
      '/app/setu.config.ts': withCall(
        FUNCTIONAL_CONFIG,
        'IdempotencyPlugin',
        'idempotency-plugin',
        'IdempotencyPlugin({ transactional: false })',
      ),
    });
    const before = h.read('/app/setu.config.ts');
    expect(await h.run(['idempotency']), h.err.join('\n')).toBe(0);
    expect(h.read('/app/setu.config.ts')).toBe(before);
    const out = h.out.join('\n');
    expect(out).toContain(
      '  A run definition with transactionalTools needs a transactional IdempotencyPlugin; its transactional option is set to false in setu.config.ts. Set it to: transactional: { store: createDatabaseIdempotencyStore(), purge: { schedule: false } }',
    );
    expect(out).toContain(
      "  import { createDatabaseIdempotencyStore } from '@setu-ts/database-plugin';",
    );
  });

  it('reports a transactional key set to undefined as not transactional', async () => {
    const h = harness({
      '/app/deno.json': denoManifest('kernel', 'agent-runs-plugin', 'database-plugin'),
      '/app/setu.config.ts': withCall(
        FUNCTIONAL_CONFIG,
        'IdempotencyPlugin',
        'idempotency-plugin',
        "IdempotencyPlugin({ namespace: 'x', transactional: undefined })",
      ),
    });
    const before = h.read('/app/setu.config.ts');
    expect(await h.run(['idempotency']), h.err.join('\n')).toBe(0);
    expect(h.read('/app/setu.config.ts')).toBe(before);
    expect(h.out.join('\n')).toContain(
      '  A run definition with transactionalTools needs a transactional IdempotencyPlugin; its transactional option is set to undefined in setu.config.ts. Set it to: transactional: { store: createDatabaseIdempotencyStore(), purge: { schedule: false } }',
    );
  });

  it('leaves a transactional identifier alone beside agent-runs', async () => {
    const h = harness({
      '/app/deno.json': denoManifest('kernel', 'agent-runs-plugin', 'database-plugin'),
      '/app/setu.config.ts': withCall(
        FUNCTIONAL_CONFIG,
        'IdempotencyPlugin',
        'idempotency-plugin',
        'IdempotencyPlugin({ transactional: shared })',
      ),
    });
    const before = h.read('/app/setu.config.ts');
    expect(await h.run(['idempotency']), h.err.join('\n')).toBe(0);
    // An identifier is the developer's own transactional store: met, left
    // alone, and nothing is printed about it.
    expect(h.read('/app/setu.config.ts')).toBe(before);
    const out = h.out.join('\n');
    expect(out).not.toContain('transactional');
    expect(out).not.toContain('IdempotencyPlugin');
  });

  // The generated tests boot AgentRunsPlugin, whose `transactionalTools` refuse a plain
  // idempotency store: beside agent-runs the offline test hint's override
  // carries the transactional option and the import it reads.
  it('gives the generated-test override the transactional store beside agent-runs', async () => {
    const h = harness({
      '/app/deno.json': denoManifest('kernel', 'agent-runs-plugin', 'database-plugin'),
      '/app/setu.config.ts': FUNCTIONAL_CONFIG,
    });
    expect(await h.run(['idempotency', '--store', 'redis']), h.err.join('\n')).toBe(0);
    const out = h.out.join('\n');
    expect(out).toContain("  import { IdempotencyPlugin } from '@setu-ts/idempotency-plugin';");
    expect(out).toContain(
      "  import { createDatabaseIdempotencyStore } from '@setu-ts/database-plugin';",
    );
    expect(out).toContain(
      "  return createTestApp({ app: await createApp(), without: ['idempotency-plugin'], overrides: [IdempotencyPlugin({ transactional: { store: createDatabaseIdempotencyStore(), purge: { schedule: false } } })] });",
    );
  });

  it('gives the override the transactional store when the call already has one', async () => {
    const h = harness({
      '/app/deno.json': denoManifest('kernel', 'agent-runs-plugin', 'database-plugin'),
      '/app/setu.config.ts': withCall(
        FUNCTIONAL_CONFIG,
        'IdempotencyPlugin',
        'idempotency-plugin',
        'IdempotencyPlugin({ transactional: shared })',
      ),
    });
    expect(await h.run(['idempotency', '--store', 'redis']), h.err.join('\n')).toBe(0);
    const out = h.out.join('\n');
    // The config's own call meets the requirement of `transactionalTools`, but the
    // override replaces that call in the generated tests, so it must too.
    expect(out).not.toContain('overrides: [IdempotencyPlugin()]');
    expect(out).toContain(
      "  return createTestApp({ app: await createApp(), without: ['idempotency-plugin'], overrides: [IdempotencyPlugin({ transactional: { store: createDatabaseIdempotencyStore(), purge: { schedule: false } } })] });",
    );
  });

  it('keeps the bare generated-test override without agent-runs', async () => {
    const h = plainNode();
    expect(await h.run(['idempotency', '--store', 'redis']), h.err.join('\n')).toBe(0);
    const out = h.out.join('\n');
    expect(out).toContain(
      "  return createTestApp({ app: await createApp(), without: ['idempotency-plugin'], overrides: [IdempotencyPlugin()] });",
    );
    expect(out).not.toContain('createDatabaseIdempotencyStore');
  });

  it('adds database and idempotency in one batch beside agent-runs', async () => {
    const h = harness({
      '/app/deno.json': denoManifest('kernel', 'agent-runs-plugin'),
      '/app/setu.config.ts': FUNCTIONAL_CONFIG,
    });
    expect(await h.run(['database', 'idempotency']), h.err.join('\n')).toBe(0);
    const config = flat(h.read('/app/setu.config.ts'));
    expect(config).toContain("DatabasePlugin({ type: 'memory' })");
    expect(config).toContain(
      flat(
        'transactional: { store: createDatabaseIdempotencyStore(), purge: { schedule: false } }',
      ),
    );
    // The store import merges into the one the database add already wrote.
    expect(h.read('/app/setu.config.ts')).toContain(
      "import { createDatabaseIdempotencyStore, DatabasePlugin } from '@setu-ts/database-plugin';",
    );
    expect(h.read('/app/setu.config.ts')).not.toContain(
      "import { createDatabaseIdempotencyStore } from '@setu-ts/database-plugin';",
    );
    const manifest = h.read('/app/deno.json');
    expect(manifest).toContain('@setu-ts/database-plugin');
    expect(manifest).toContain('@setu-ts/idempotency-plugin');
  });

  it('leaves the store import alone when it is already imported', async () => {
    const config = FUNCTIONAL_CONFIG.replace(
      "import { createApplication } from '@setu-ts/kernel';",
      "import { createApplication } from '@setu-ts/kernel';\nimport { createDatabaseIdempotencyStore } from '@setu-ts/database-plugin';",
    );
    const h = harness({
      '/app/deno.json': denoManifest('kernel', 'agent-runs-plugin', 'database-plugin'),
      '/app/setu.config.ts': config,
    });
    expect(await h.run(['idempotency']), h.err.join('\n')).toBe(0);
    const after = h.read('/app/setu.config.ts');
    expect(after.split("from '@setu-ts/database-plugin'").length - 1).toBe(1);
    expect(after).toContain(
      "import { createDatabaseIdempotencyStore } from '@setu-ts/database-plugin';",
    );
    expect(flat(after)).toContain(flat(TRANSACTIONAL_CALL));
  });

  it('upgrades a bare IdempotencyPlugin() call beside agent-runs and imports the store', async () => {
    const h = harness({
      '/app/deno.json': denoManifest('kernel', 'agent-runs-plugin', 'database-plugin'),
      '/app/setu.config.ts': withCall(
        FUNCTIONAL_CONFIG,
        'IdempotencyPlugin',
        'idempotency-plugin',
        'IdempotencyPlugin()',
      ),
    });
    expect(await h.run(['idempotency']), h.err.join('\n')).toBe(0);
    const after = h.read('/app/setu.config.ts');
    expect(flat(after)).toContain(flat(TRANSACTIONAL_CALL));
    expect(after.split('IdempotencyPlugin(').length - 1).toBe(1);
    expect(after).toContain(
      "import { createDatabaseIdempotencyStore } from '@setu-ts/database-plugin';",
    );
    expect(h.out.join('\n')).toContain(`  setu.config.ts now registers ${TRANSACTIONAL_CALL}.`);
  });

  it.each([
    [
      'an aliased store import',
      "import { createDatabaseIdempotencyStore as store } from '@setu-ts/database-plugin';",
    ],
    [
      'two database-plugin imports',
      "import { DatabasePlugin } from '@setu-ts/database-plugin';\nimport { createMigrationLedger } from '@setu-ts/database-plugin';",
    ],
    ['a reference with no import', 'const existing = createDatabaseIdempotencyStore();'],
  ])(
    'refuses the transactional registration beside %s and keeps the config as it is',
    async (_label, injected) => {
      const config = FUNCTIONAL_CONFIG.replace(
        "import { createApplication } from '@setu-ts/kernel';",
        `import { createApplication } from '@setu-ts/kernel';\n${injected}`,
      );
      const h = harness({
        '/app/deno.json': denoManifest('kernel', 'agent-runs-plugin', 'database-plugin'),
        '/app/setu.config.ts': config,
      });
      expect(await h.run(['idempotency']), h.err.join('\n')).toBe(0);
      // The merge refuses, so the config is untouched and the manifest still
      // carries the plugin. The printed registration is the whole transactional
      // call the write would have made — the bare call is one AgentRunsPlugin
      // refuses — with the store import named beside the plugin's own.
      expect(h.read('/app/setu.config.ts')).toBe(config);
      expect(h.out.join('\n')).toContain(`  Register ${TRANSACTIONAL_CALL} in setu.config.ts.`);
      expect(h.out.join('\n')).toContain(
        "  Import { createDatabaseIdempotencyStore } from '@setu-ts/database-plugin' for it.",
      );
      expect(h.read('/app/deno.json')).toContain('@setu-ts/idempotency-plugin');
    },
  );

  it('prints the whole transactional Redis call when the store import refuses beside agent-runs', async () => {
    const config = FUNCTIONAL_CONFIG.replace(
      "import { createApplication } from '@setu-ts/kernel';",
      `import { createApplication } from '@setu-ts/kernel';\nimport { createDatabaseIdempotencyStore as store } from '@setu-ts/database-plugin';`,
    );
    const h = harness({
      '/app/deno.json': denoManifest('kernel', 'agent-runs-plugin', 'database-plugin'),
      '/app/setu.config.ts': config,
    });
    expect(await h.run(['idempotency', '--store', 'redis']), h.err.join('\n')).toBe(0);
    expect(h.read('/app/setu.config.ts')).toBe(config);
    const out = h.out.join('\n');
    // Not the bare call: the whole call the write would have made — the Redis
    // store and the transactional store together — with the store import named.
    expect(out).not.toContain('Register IdempotencyPlugin() in setu.config.ts.');
    expect(out).toContain('Register IdempotencyPlugin({ store:');
    expect(out).toContain(
      'transactional: { store: createDatabaseIdempotencyStore(), purge: { schedule: false } }',
    );
    expect(out).toContain(
      "  Import { createDatabaseIdempotencyStore } from '@setu-ts/database-plugin' for it.",
    );
  });

  // The merge re-renders a plain named clause so the result satisfies both the
  // project's formatters: `deno fmt`'s case-insensitive order when the config's
  // own order already is that order, and one specifier per line once the one
  // line overflows the generated width. A commented clause keeps the insertion
  // that lands the symbol clear of the comment.
  it.each([
    [
      'a sorted one-line clause',
      "import { DatabasePlugin } from '@setu-ts/database-plugin';",
      "import { createDatabaseIdempotencyStore, DatabasePlugin } from '@setu-ts/database-plugin';",
    ],
    [
      'a clause the merge pushes past the line width',
      "import { DatabasePlugin, SomeLongDatabaseAdapterName } from '@setu-ts/database-plugin';",
      "import {\n  createDatabaseIdempotencyStore,\n  DatabasePlugin,\n  SomeLongDatabaseAdapterName,\n} from '@setu-ts/database-plugin';",
    ],
    [
      'a clause the developer ordered otherwise',
      "import { DatabasePlugin, createMigrationLedger } from '@setu-ts/database-plugin';",
      "import {\n  DatabasePlugin,\n  createMigrationLedger,\n  createDatabaseIdempotencyStore,\n} from '@setu-ts/database-plugin';",
    ],
    [
      'a commented clause',
      "import {\n  DatabasePlugin, // the database\n} from '@setu-ts/database-plugin';",
      "import {\n  DatabasePlugin, // the database\n  createDatabaseIdempotencyStore,\n} from '@setu-ts/database-plugin';",
    ],
  ])('merges the store import into %s', async (_label, clause, wanted) => {
    const config = FUNCTIONAL_CONFIG.replace(
      "import { createApplication } from '@setu-ts/kernel';",
      `import { createApplication } from '@setu-ts/kernel';\n${clause}`,
    );
    const h = harness({
      '/app/deno.json': denoManifest('kernel', 'agent-runs-plugin', 'database-plugin'),
      '/app/setu.config.ts': config,
    });
    expect(await h.run(['idempotency']), h.err.join('\n')).toBe(0);
    expect(h.read('/app/setu.config.ts')).toContain(wanted);
  });

  // A clause padded with whitespace before a token the plain-clause check
  // refuses used to backtrack quadratically: 200 kB of spaces took 12 s, and
  // 500 kB well over a minute. The check now runs on trimmed text and is linear.
  it('reads a whitespace-padded aliased import clause within the 64 KiB cap', async () => {
    const clause = `import { DatabasePlugin${' '.repeat(50_000)}as Db } from '@setu-ts/database-plugin';`;
    const config = FUNCTIONAL_CONFIG.replace(
      "import { createApplication } from '@setu-ts/kernel';",
      `import { createApplication } from '@setu-ts/kernel';\n${clause}`,
    );
    const h = harness({
      '/app/deno.json': denoManifest('kernel', 'agent-runs-plugin', 'database-plugin'),
      '/app/setu.config.ts': config,
    });
    const started = performance.now();
    expect(await h.run(['idempotency']), h.err.join('\n')).toBe(0);
    expect(performance.now() - started).toBeLessThan(10_000);
    expect(h.read('/app/setu.config.ts')).toContain('createDatabaseIdempotencyStore');
  });

  // The view registration advice read every import with a regex that rescanned
  // the file once per `import {` it could not close. The lexer reads the file
  // once and reports an unreadable clause instead of backtracking over it.
  it('reads view registration advice from an import-padded config within the 64 KiB cap', () => {
    const config = `${'import { '.repeat(2_000)}${' '.repeat(45_000)}\n`;
    const started = performance.now();
    const advice = viewRegistrationAdvice(config, undefined);
    expect(performance.now() - started).toBeLessThan(3_000);
    expect(advice.length).toBeGreaterThan(0);
  });

  // The lexer's `export {` re-export scan and its static-import scan each
  // restarted from every keyword and rescan the rest of the file, so N unclosed
  // keywords cost N rescans. The precomputed next-`}` and next-stop tables make
  // both reads linear within the 64 KiB cap; the view advice reads the config
  // through that lexer, and an input over the cap is refused before tokenize.
  it('reads view registration advice from export- and import-padded configs within the 64 KiB cap', () => {
    const exportPadded = `${'export { '.repeat(7_000)}\n`;
    const startedExport = performance.now();
    viewRegistrationAdvice(exportPadded, undefined);
    const exportElapsed = performance.now() - startedExport;
    const importPadded = `${'import '.repeat(9_000)}from 'x';\n`;
    const startedImport = performance.now();
    viewRegistrationAdvice(importPadded, undefined);
    const importElapsed = performance.now() - startedImport;
    expect(exportElapsed).toBeLessThan(3_000);
    expect(importElapsed).toBeLessThan(3_000);
  });

  it('upgrades the bare MailPlugin() an earlier add wrote', async () => {
    const config = withCall(FUNCTIONAL_CONFIG, 'MailPlugin', 'mail-plugin', 'MailPlugin()');
    const h = plainNode(config);
    expect(await h.run(['mail', '--provider', 'smtp']), h.err.join('\n')).toBe(0);
    const after = h.read('/app/setu.config.ts');
    expect(after).not.toContain('MailPlugin(),');
    expect(flat(after)).toContain(flat(SMTP_CALL));
    expect(after.split('MailPlugin(').length - 1).toBe(1);
    expect(h.out.join('\n')).toContain(`  setu.config.ts now registers ${SMTP_CALL}.`);
  });

  it('upgrades a bare MailPlugin() registered under a $-containing alias', async () => {
    const config = withCall(FUNCTIONAL_CONFIG, 'MailPlugin as $Mail', 'mail-plugin', '$Mail()');
    const h = plainNode(config);
    expect(await h.run(['mail', '--provider', 'smtp']), h.err.join('\n')).toBe(0);
    const after = h.read('/app/setu.config.ts');
    // `$Mail` is a valid identifier, but `$` is a regex anchor: interpolated
    // unescaped into the call scanner it matched nothing, so the bare call was
    // printed instead of upgraded. Escaped, it is the call this upgrades.
    expect(after).not.toContain('$Mail(),');
    expect(flat(after)).toContain("$Mail({ provider: 'smtp'");
    expect(after.split('$Mail(').length - 1).toBe(1);
  });

  it('upgrades a bare MailPlugin() registered under a trailing-$ alias', async () => {
    const config = withCall(FUNCTIONAL_CONFIG, 'MailPlugin as Mail$', 'mail-plugin', 'Mail$()');
    const h = plainNode(config);
    expect(await h.run(['mail', '--provider', 'smtp']), h.err.join('\n')).toBe(0);
    const after = h.read('/app/setu.config.ts');
    // A trailing `$` is not a word character, so the use-count pattern's `\b`
    // never matched after it and the bare call was printed instead of upgraded.
    // The pattern now ends in a `(?![\w$])` lookahead, which does match here.
    expect(after).not.toContain('Mail$(),');
    expect(flat(after)).toContain("Mail$({ provider: 'smtp'");
    expect(after.split('Mail$(').length - 1).toBe(1);
  });

  it('renders the upgraded bare MailPlugin() across the lines the project formats at', async () => {
    const config = withCall(FUNCTIONAL_CONFIG, 'MailPlugin', 'mail-plugin', 'MailPlugin()');
    const h = plainNode(config);
    expect(await h.run(['mail', '--provider', 'smtp']), h.err.join('\n')).toBe(0);
    const after = h.read('/app/setu.config.ts');
    // The SMTP options are far wider than the line the project formats at: the
    // call breaks the way `deno fmt` breaks it at the bare call's own indent,
    // not as one over-wide line.
    expect(after).toContain(
      [
        '      MailPlugin({',
        "        provider: 'smtp',",
        '        options: {',
        "          host: process.env.SMTP_HOST || '127.0.0.1',",
        "          port: Number(process.env.SMTP_PORT || '1025'),",
        '        },',
        "        defaults: { from: process.env.MAIL_FROM || 'no-reply@example.com' },",
        '      })',
      ].join('\n'),
    );
  });

  it.each([
    [
      'database --type memory',
      ['database', '--type', 'memory'],
      'database-plugin',
      "DatabasePlugin({ type: 'prisma', options: { prismaClient } })",
      "DatabasePlugin({ type: 'memory' })",
    ],
    [
      'mail smtp',
      ['mail', '--provider', 'smtp'],
      'mail-plugin',
      "MailPlugin({ provider: 'log' })",
      SMTP_CALL,
    ],
  ] as const)(
    'keeps an existing %s call and prints the preserved line',
    async (_label, argv, pkg, existing, wouldWrite) => {
      const h = plainNode(
        withCall(FUNCTIONAL_CONFIG, wouldWrite.slice(0, wouldWrite.indexOf('(')), pkg, existing),
      );
      expect(await h.run([...argv]), h.err.join('\n')).toBe(0);
      expect(h.read('/app/setu.config.ts')).toContain(existing);
      expect(h.out.join('\n')).toContain(
        `  Set ${wouldWrite} in setu.config.ts; the existing call was preserved.`,
      );
    },
  );

  it('keeps an existing auth call and says nothing when no backend was chosen', async () => {
    // Auth has no arm flag of its own, so a plain `add auth` over a configured
    // call compares nothing: the developer's call stays, and nothing is said.
    const h = plainNode(
      withCall(
        FUNCTIONAL_CONFIG,
        'AuthPlugin',
        'auth-plugin',
        "AuthPlugin({ jwt: { secret: 'mine' } })",
      ),
    );
    expect(await h.run(['auth']), h.err.join('\n')).toBe(0);
    expect(h.read('/app/setu.config.ts')).toContain("AuthPlugin({ jwt: { secret: 'mine' } })");
    expect(h.out.join('\n')).not.toContain('Set AuthPlugin');
  });

  it('says nothing about a preserved call when no backend was chosen', async () => {
    // The CLI's own default is not the developer's choice: plain `add database`
    // over a Prisma call, and plain `add telemetry` over a configured one,
    // compare nothing and print no "Set …" line.
    const database = plainNode(
      withCall(
        FUNCTIONAL_CONFIG,
        'DatabasePlugin',
        'database-plugin',
        "DatabasePlugin({ type: 'prisma', options: { prismaClient } })",
      ),
    );
    expect(await database.run(['database']), database.err.join('\n')).toBe(0);
    expect(database.read('/app/setu.config.ts')).toContain(
      "DatabasePlugin({ type: 'prisma', options: { prismaClient } })",
    );
    expect(database.out.join('\n')).not.toContain('Set DatabasePlugin');
    const telemetry = plainNode(
      withCall(
        FUNCTIONAL_CONFIG,
        'TelemetryPlugin',
        'telemetry-plugin',
        "TelemetryPlugin({ serviceName: 'orders', exporter: 'otlp' })",
      ),
    );
    expect(await telemetry.run(['telemetry']), telemetry.err.join('\n')).toBe(0);
    expect(telemetry.read('/app/setu.config.ts')).toContain(
      "TelemetryPlugin({ serviceName: 'orders', exporter: 'otlp' })",
    );
    expect(telemetry.out.join('\n')).not.toContain('Set TelemetryPlugin');
  });

  it('says nothing after it wrote the call itself', async () => {
    // A first `add cache --store memory` writes the bare call; reading it back
    // as "already passes these options" would narrate the write it just made.
    const h = plainNode();
    expect(await h.run(['cache', '--store', 'memory']), h.err.join('\n')).toBe(0);
    expect(h.read('/app/setu.config.ts')).toContain('CachePlugin()');
    expect(h.out.join('\n')).not.toContain('already passes');
  });

  // The gate reads the value the app would actually load: the LAST uncommented
  // assignment, an inline ` #…` comment and one pair of quotes stripped. A value
  // shorter than the 32 bytes AuthPlugin's validateJwtSecrets and SessionPlugin's
  // minimum refuse is not a usable secret, so the call is printed, not written.
  it.each([
    [
      'a commented-out value',
      `# JWT_SECRET=${'a'.repeat(40)}\n`,
      'Set JWT_SECRET in .env: no uncommented line assigns it.',
    ],
    ['an inline-commented value', 'JWT_SECRET= # set me\n', 'the file declares it with no value'],
    ['a short value', 'JWT_SECRET=abc\n', 'to at least 32 characters'],
    [
      'a ${…} reference',
      `JWT_SECRET=\${BASE}${'a'.repeat(40)}\n`,
      'JWT_SECRET in .env holds a $ the CLI cannot measure on this runtime: set the secret without one, or register AuthPlugin by hand.',
    ],
    [
      'a repeated assignment',
      `JWT_SECRET=short\nJWT_SECRET=${'a'.repeat(40)}\n`,
      'JWT_SECRET is assigned more than once in .env, and runtimes disagree on which one wins: keep one, or register AuthPlugin by hand.',
    ],
    [
      'a file that does not parse',
      `JWT_SECRET="${'a'.repeat(40)}\n`,
      'The CLI cannot measure JWT_SECRET in .env (Unterminated double-quoted value at line 1): fix the file, or register AuthPlugin by hand.',
    ],
  ])('refuses to write AuthPlugin for %s', async (_label, env, line) => {
    const h = harness({
      '/app/package.json': '{}',
      '/app/setu.config.ts': FUNCTIONAL_CONFIG,
      '/app/.env': env,
    });
    expect(await h.run(['auth']), h.err.join('\n')).toBe(0);
    expect(h.read('/app/setu.config.ts')).not.toContain('AuthPlugin');
    const out = h.out.join('\n');
    expect(out).toContain(
      'Register AuthPlugin({ jwt: {}, rbac: { roles: {} } }) in setu.config.ts.',
    );
    expect(out).toContain(line);
  });

  it.each([
    ['an empty assignment', 'JWT_SECRET=\n'],
    ['empty quotes', 'JWT_SECRET=""\n'],
  ])('fills in the secret for %s and writes AuthPlugin', async (_label, env) => {
    const h = harness({
      '/app/package.json': '{}',
      '/app/setu.config.ts': FUNCTIONAL_CONFIG,
      '/app/.env': env,
    });
    expect(await h.run(['auth']), h.err.join('\n')).toBe(0);
    expect(h.read('/app/.env')).toMatch(/^JWT_SECRET=[0-9a-f]{64}/m);
    expect(h.read('/app/.env').match(/JWT_SECRET=/g)).toHaveLength(1);
    expect(h.read('/app/setu.config.ts')).toContain('AuthPlugin');
  });

  it.each([
    ['a plain value', `JWT_SECRET=${'a'.repeat(40)}\n`],
    ['a commented line then the value', `# JWT_SECRET=\nJWT_SECRET=${'a'.repeat(40)}\n`],
    ['a quoted value', `JWT_SECRET="${'a'.repeat(40)}"\n`],
    ['an exported value', `export JWT_SECRET=${'a'.repeat(40)}\n`],
    // Node's --env-file expands no `$NAME`: the dollar sign is a literal byte.
    ['a literal dollar sign on Node', `JWT_SECRET=p4$sw0rd${'a'.repeat(40)}\n`],
  ])('writes AuthPlugin for %s', async (_label, env) => {
    const h = harness({
      '/app/package.json': '{}',
      '/app/setu.config.ts': FUNCTIONAL_CONFIG,
      '/app/.env': env,
    });
    expect(await h.run(['auth']), h.err.join('\n')).toBe(0);
    const config = h.read('/app/setu.config.ts');
    expect(config.split('AuthPlugin({ jwt: {}, rbac: { roles: {} } })').length - 1).toBe(1);
    expect(config).toContain("import { AuthPlugin } from '@setu-ts/auth-plugin';");
    expect(h.out.join('\n')).toContain(
      'setu.config.ts now registers AuthPlugin({ jwt: {}, rbac: { roles: {} } }).',
    );
  });

  it('names SessionPlugin when the session secret is too short', async () => {
    // The same 32-character floor is SessionPlugin's; the hint names the plugin
    // that refuses it, not AuthPlugin's.
    const h = harness({
      '/app/package.json': '{}',
      '/app/setu.config.ts': FUNCTIONAL_CONFIG,
      '/app/.env': 'SESSION_SECRET=abc\n',
    });
    expect(await h.run(['session-plugin']), h.err.join('\n')).toBe(0);
    expect(h.out.join('\n')).toContain(
      'Set SESSION_SECRET in .env to at least 32 characters: SessionPlugin refuses a shorter secret at startup.',
    );
  });

  it('refuses a folder that is not a project before it plans any secret', async () => {
    // The project check comes first: an empty folder gets the refusal and the
    // package header alone, not a gitignore edit for a secret of a project that
    // does not exist.
    const h = harness();
    expect(await h.run(['auth'])).toBe(1);
    expect(h.err).toEqual([
      'No deno.json or package.json in /app — this is not a Setu-TS project.',
    ]);
    expect(h.out).toEqual(['@setu-ts/auth-plugin:']);
    expect(h.fs.has('/app/.env')).toBe(false);
    expect(h.fs.has('/app/.gitignore')).toBe(false);
  });

  it('prints AuthPlugin when the project loads no dotenv file for JWT_SECRET', async () => {
    const h = harness({
      '/app/deno.json': DENO_MANIFEST,
      '/app/setu.config.ts': FUNCTIONAL_CONFIG,
    });
    expect(await h.run(['auth']), h.err.join('\n')).toBe(0);
    expect(h.read('/app/setu.config.ts')).toBe(FUNCTIONAL_CONFIG);
    const out = h.out.join('\n');
    expect(out).toContain(
      'Register AuthPlugin({ jwt: {}, rbac: { roles: {} } }) in setu.config.ts.',
    );
    expect(out).toContain('Set JWT_SECRET in the environment:');
  });

  it('still prints the sendgrid call, with the startup refusal in its key description', async () => {
    const h = plainNode();
    expect(await h.run(['mail', '--provider', 'sendgrid']), h.err.join('\n')).toBe(0);
    expect(h.read('/app/setu.config.ts')).toBe(FUNCTIONAL_CONFIG);
    expect(h.out.join('\n')).toContain(
      "In setu.config.ts: MailPlugin({ provider: 'sendgrid', options: { apiKey: process.env.SENDGRID_API_KEY || '' }, defaults: { from: process.env.MAIL_FROM || 'no-reply@example.com' } })",
    );
    expect(h.read('/app/.env')).toContain(
      'SENDGRID_API_KEY is required: the SendGrid provider refuses every send without it. MailPlugin refuses to start while it is empty.',
    );
  });

  it('says the memory vector store is the one step left to register', async () => {
    const h = plainNode();
    expect(await h.run(['vector-store']), h.err.join('\n')).toBe(0);
    expect(h.read('/app/setu.config.ts')).toBe(FUNCTIONAL_CONFIG);
    const out = h.out.join('\n');
    expect(out).toContain(
      "  Register it yourself; this is the one step left: VectorStorePlugin({ adapter: new MemoryVectorStore(), collections: [{ name: 'documents', dimensions: 768 }] })",
    );
    expect(out).toContain(
      "Import { MemoryVectorStore, VectorStorePlugin } from '@setu-ts/vector-store-plugin' for it.",
    );
  });

  it('writes no registration on cloudflare-workers, and says what Workers serves instead', async () => {
    const h = harness();
    expect(
      await runNewCommand(parseArgs(['shop', '--runtime', 'cloudflare-workers', '--yes']), {
        warnAboutAncestorManifest: () => {},
        fs: h.fs,
        secret: generateSecret,
        cwd: '/app',
        log: (line) => h.out.push(line),
        error: (line) => h.err.push(line),
      }),
    ).toBe(0);
    const before = h.read('/app/shop/setu.config.ts');
    for (const argv of [['database'], ['mail', '--provider', 'smtp']]) {
      h.out.length = 0;
      expect(await h.run([...argv, '--dir', '/app/shop']), h.err.join('\n')).toBe(0);
      expect(h.read('/app/shop/setu.config.ts'), argv.join(' ')).toBe(before);
      if (argv[0] === 'mail')
        expect(h.out.join('\n')).toContain("In setu.config.ts: MailPlugin({ provider: 'smtp'");
      else
        // The database is served from D1 on Workers: the printed registration
        // names the D1 adapter, never the memory call a Worker cannot run.
        for (const line of [
          '  On Cloudflare Workers, serve the database from D1 (it needs @setu-ts/cloudflare-plugin: setu add cloudflare):',
          "  DatabasePlugin({ type: 'custom', adapter: new D1Adapter(env.DB as ID1Database) })",
        ])
          expect(h.out.join('\n')).toContain(line);
    }
  });

  // A Workers project for the per-package rule the gate below decides:
  // `wrangler.toml` marks the runtime, and the config carries the
  // generated-plugin spread `add` inserts before — Workers has no devtool
  // spread. The signing secret lives in `.dev.vars`, the file Workers reads and
  // `add auth` writes.
  const workersConfig = `import { createApplication } from '@setu-ts/kernel';
import { GENERATED_PLUGINS } from './src/plugins/index.ts';

export function createApp() {
  return createApplication({
    plugins: [
      ...GENERATED_PLUGINS,
    ],
  });
}
`;
  const workersHarness = (devVars?: string) =>
    harness({
      '/app/package.json': '{}',
      '/app/wrangler.toml': 'name = "app"\n',
      '/app/setu.config.ts': workersConfig,
      ...(devVars === undefined ? {} : { '/app/.dev.vars': devVars }),
    });

  type WorkersRow =
    | {
        readonly label: string;
        readonly argv: readonly string[];
        readonly devVars?: string;
        readonly writes: { readonly call: string; readonly pkg: string };
      }
    | {
        readonly label: string;
        readonly argv: readonly string[];
        readonly devVars?: string;
        readonly prints: string;
      };
  // The three registrations Workers writes whole, as on every runtime, and the
  // ones that stay printed: the SES and smtp mail arms (the SES reachability
  // probe cannot answer without AWS credentials, and nodemailer needs a
  // socket), the database (D1 serves it), idempotency and messaging, and auth
  // without a usable secret.
  const workersRows: readonly WorkersRow[] = [
    {
      label: 'telemetry',
      argv: ['telemetry'],
      writes: {
        call: "TelemetryPlugin({ excludePaths: ['/live', '/ready', '/health', '/metrics'] })",
        pkg: 'telemetry-plugin',
      },
    },
    {
      label: 'websocket',
      argv: ['websocket'],
      writes: {
        call: 'WebSocketPlugin({ maxConnections: 1_000, heartbeatMs: 30_000, idleTimeoutMs: 75_000 })',
        pkg: 'websocket-plugin',
      },
    },
    {
      label: 'auth with a usable secret',
      argv: ['auth'],
      devVars: `JWT_SECRET=${'a'.repeat(32)}\n`,
      writes: { call: 'AuthPlugin({ jwt: {}, rbac: { roles: {} } })', pkg: 'auth-plugin' },
    },
    {
      label: 'mail --provider ses',
      argv: ['mail', '--provider', 'ses'],
      prints: "In setu.config.ts: MailPlugin({ provider: 'ses'",
    },
    {
      label: 'mail --provider smtp',
      argv: ['mail', '--provider', 'smtp'],
      prints: "In setu.config.ts: MailPlugin({ provider: 'smtp'",
    },
    { label: 'database', argv: ['database'], prints: 'serve the database from D1' },
    {
      label: 'idempotency',
      argv: ['idempotency'],
      prints: 'On Workers the store must outlive one isolate',
    },
    { label: 'messaging', argv: ['messaging'], prints: 'messaging runs on Cloudflare Queues' },
    {
      label: 'auth without a usable secret',
      argv: ['auth'],
      devVars: 'JWT_SECRET=abc\n',
      prints: 'Set JWT_SECRET in .dev.vars to at least 32 characters',
    },
  ];

  it.each(workersRows)('on cloudflare-workers, $label', async (row) => {
    const h = workersHarness(row.devVars);
    const before = h.read('/app/setu.config.ts');
    expect(await h.run(row.argv), h.err.join('\n')).toBe(0);
    const after = h.read('/app/setu.config.ts');
    const out = h.out.join('\n');
    if ('writes' in row) {
      const { call, pkg } = row.writes;
      expect(flat(after).split(flat(call)).length - 1, row.label).toBe(1);
      expect(after, row.label).toContain(
        `import { ${call.slice(0, call.indexOf('('))} } from '@setu-ts/${pkg}';`,
      );
      expect(out, row.label).toContain(`setu.config.ts now registers ${call}.`);
      expect(after, row.label).not.toBe(before);
    } else {
      expect(after, row.label).toBe(before);
      expect(out, row.label).toContain(row.prints);
    }
  });

  it("keeps today's printed output on starter-composed non-full-stack configs", async () => {
    for (const [pkg, symbol] of [
      ['@setu-ts/rest-starter', 'createRestApp'],
      ['@setu-ts/microservice-starter', 'createMicroserviceApp'],
    ] as const) {
      const config = `import { ${symbol} } from '${pkg}';\nexport function createApp() {\n  return ${symbol}({});\n}\n`;
      for (const argv of [
        ['database'],
        ['auth'],
        ['mail', '--provider', 'smtp'],
        ['mail', '--provider', 'ses'],
        ['telemetry'],
      ]) {
        const h = plainNode(config);
        expect(await h.run([...argv]), h.err.join('\n')).toBe(0);
        expect(h.read('/app/setu.config.ts'), argv.join(' ')).toBe(config);
      }
    }
  });
});

describe('several packages are one batch', () => {
  it('writes both realtime children from one batched call', async () => {
    const h = harness();
    expect(
      await runNewCommand(parseArgs(['shop', '--template', 'full-stack', '--runtime', 'node']), {
        warnAboutAncestorManifest: () => {},
        fs: h.fs,
        secret: generateSecret,
        cwd: '/app',
        log: (line) => h.out.push(line),
        error: (line) => h.err.push(line),
      }),
    ).toBe(0);
    expect(await h.run(['sse', 'websocket', '--dir', '/app/shop']), h.err.join('\n')).toBe(0);
    // The merged children render with their own trailing commas.
    const config = h
      .read('/app/shop/setu.config.ts')
      .replace(/\s+/g, ' ')
      .replace(/,(\s*})/g, '$1');
    expect(config).toContain(
      'realtime: { sse: {}, websocket: { maxConnections: 1_000, heartbeatMs: 30_000, idleTimeoutMs: 75_000 } },',
    );
    const manifest = JSON.parse(h.read('/app/shop/package.json')) as {
      dependencies: Record<string, string>;
    };
    expect(manifest.dependencies['@setu-ts/sse-plugin']).toBeDefined();
    expect(manifest.dependencies['@setu-ts/websocket-plugin']).toBeDefined();
  });

  it('reaches the same config from two separate runs', async () => {
    const h = harness();
    expect(
      await runNewCommand(parseArgs(['shop', '--template', 'full-stack', '--runtime', 'node']), {
        warnAboutAncestorManifest: () => {},
        fs: h.fs,
        secret: generateSecret,
        cwd: '/app',
        log: (line) => h.out.push(line),
        error: (line) => h.err.push(line),
      }),
    ).toBe(0);
    expect(await h.run(['sse', '--dir', '/app/shop']), h.err.join('\n')).toBe(0);
    expect(await h.run(['websocket', '--dir', '/app/shop']), h.err.join('\n')).toBe(0);
    const config = h
      .read('/app/shop/setu.config.ts')
      .replace(/\s+/g, ' ')
      .replace(/,(\s*})/g, '$1');
    expect(config).toContain(
      'realtime: { sse: {}, websocket: { maxConnections: 1_000, heartbeatMs: 30_000, idleTimeoutMs: 75_000 } },',
    );
  });

  it('gives every broker in one batch its service in the one Compose file', async () => {
    const h = harness({ '/app/package.json': '{}', '/app/setu.config.ts': FUNCTIONAL_CONFIG });
    expect(
      await h.run(['messaging', 'queue', '--broker', 'nats', '--queue', 'rabbitmq']),
      h.err.join('\n'),
    ).toBe(0);
    const compose = h.read('/app/docker/compose.yaml');
    expect(compose).toContain('  nats:');
    expect(compose).toContain('  rabbitmq:');
    expect(h.out.join('\n')).not.toContain('add this under services:');
  });

  it('gives the mail and the transport of one batch their services in the one Compose file', async () => {
    const h = harness({ '/app/package.json': '{}', '/app/setu.config.ts': FUNCTIONAL_CONFIG });
    expect(
      await h.run(['mail', 'cache', '--provider', 'smtp', '--store', 'redis']),
      h.err.join('\n'),
    ).toBe(0);
    const compose = h.read('/app/docker/compose.yaml');
    expect(compose).toContain('  mailpit:');
    expect(compose).toContain('  redis:');
    expect(h.out.join('\n')).not.toContain('add this under services:');
  });
});

describe('V13-165 add suggests the nearest addable name', () => {
  it('suggests cache for a lone typo', async () => {
    const h = harness({ '/app/deno.json': '{}' });
    expect(await h.run(['cahce'])).toBe(2);
    expect(h.err.join('\n')).toContain('is not a Setu-TS package');
    expect(h.err.join('\n')).toContain('Did you mean `cache`?');
  });

  it('suggests cache in a multi-package refusal too', async () => {
    const h = harness({ '/app/deno.json': '{}' });
    expect(await h.run(['cahce', 'queue'])).toBe(2);
    expect(h.err.join('\n')).toContain('Did you mean `cache`?');
  });

  it('gives no suggestion for a name far from every addable (negative)', async () => {
    const h = harness({ '/app/deno.json': '{}' });
    expect(await h.run(['xyzzyq'])).toBe(2);
    expect(h.err.join('\n')).not.toContain('Did you mean');
  });

  it('gives no suggestion for an input over 64 characters (negative)', async () => {
    const h = harness({ '/app/deno.json': '{}' });
    expect(await h.run(['a'.repeat(65)])).toBe(2);
    expect(h.err.join('\n')).not.toContain('Did you mean');
  });
});

/**
 * The two account-flow choices `setu add` offers — `--signed-values`
 * beside auth and `--remember <seconds>` beside session — and the recipe line
 * that names the account directory the command never generates.
 *
 * @module
 */
describe('account-flow choices', () => {
  const JWT = 'j'.repeat(64);
  const SIGNING = 's'.repeat(64);
  const RECIPE =
    '  Password reset and email verification need an AccountDirectory over your own user table: https://setu-ts.dev/docs/auth-sign-in/#password-reset-and-email-verification';

  /**
   * A project with the functional config and a generator that answers in turn, so
   * a run that draws two secrets gets two distinct ones.
   */
  const project = (
    options: {
      readonly files?: Readonly<Record<string, string>>;
      readonly secrets?: readonly string[];
      readonly ask?: Prompter;
    } = {},
  ) => {
    const fs = createFakeFs({
      '/app/package.json': '{}',
      '/app/setu.config.ts': FUNCTIONAL_CONFIG,
      ...options.files,
    });
    const out: string[] = [];
    const err: string[] = [];
    const secrets = options.secrets ?? [JWT, SIGNING];
    let drawn = 0;
    const deps = {
      warnAboutAncestorManifest: () => {},
      fs,
      cwd: '/app',
      log: (line: string) => out.push(line),
      error: (line: string) => err.push(line),
      secret: () => secrets[drawn++ % secrets.length]!,
      ...(options.ask === undefined ? {} : { ask: options.ask }),
    };
    return {
      fs,
      out,
      err,
      deps,
      read: (path: string) => fs.read(path),
      run: (argv: readonly string[]) => runAddCommand(parseArgs(argv), deps),
    };
  };

  /** A non-starter config carrying one provider call, as a hand-written one does. */
  const withCall = (symbol: string, pkg: string, call: string): string =>
    FUNCTIONAL_CONFIG.replace(
      '...(devtool?.plugins ?? []),',
      `      ${call},\n      ...(devtool?.plugins ?? []),`,
    ).replace(
      "import { createApplication } from '@setu-ts/kernel';",
      `import { createApplication } from '@setu-ts/kernel';\nimport { ${symbol} } from '@setu-ts/${pkg}';`,
    );

  describe('the registration the config AST names decides the guidance', () => {
    const authImport = "import { AuthPlugin } from '@setu-ts/auth-plugin';\n";
    const devtoolImport = "import { DEVTOOL_SOURCES } from './src/devtool/diagnostics.ts';";
    const sessionImport = "import { SessionPlugin } from '@setu-ts/session-plugin';\n";
    // Arm wording a direct call must never carry: naming the starter's arm for a
    // call registration would point at a second one.
    const armWords = ['Its arm', 'Inside its existing session arm', 'its starter owns'];
    // A functional config with one provider call inside the factory.
    const factoryCall = (call: string): string =>
      FUNCTIONAL_CONFIG.replace(
        '...(devtool?.plugins ?? []),',
        `      ${call},\n      ...(devtool?.plugins ?? []),`,
      ).replace(
        "import { createApplication } from '@setu-ts/kernel';",
        `import { createApplication } from '@setu-ts/kernel';\n${call.includes('AuthPlugin') ? authImport : sessionImport}`,
      );
    // A functional config whose one provider call lives at module level, bound to
    // a const passed in `plugins`.
    const moduleCall = (call: string, imp: string): string =>
      `import { createApplication } from '@setu-ts/kernel';\n${imp}\nconst made = ${call};\n\nexport function createApp(\n  _env?: Readonly<Record<string, unknown>>,\n  devtool?: { plugins?: readonly IPlugin[] },\n) {\n  return createApplication({\n    plugins: [made, ...(devtool?.plugins ?? [])],\n  });\n}\n`;
    // A starter config with the given options and an optional registered call.
    const starterConfig = (
      starterSymbol: string,
      starterPkg: string,
      options: string,
      imp: string,
      call: string | undefined,
    ): string =>
      `import { ${starterSymbol} } from '@setu-ts/${starterPkg}';\n${imp}\nexport function createApp() {\n  const app = ${starterSymbol}(${options});\n${call === undefined ? '' : `  app.register(${call});\n`}  return app;\n}\n`;

    interface Case {
      readonly name: string;
      readonly command: readonly string[];
      readonly config: string;
      readonly rerun: boolean;
      readonly expectedCalls: number;
      readonly contains: readonly string[];
      readonly notContains: readonly string[];
    }
    const authCmd = ['auth', '--signed-values'] as const;
    const sessionCmd = ['session', '--remember', '86400'] as const;

    const cases: readonly Case[] = [
      // — no starter (createApp) —
      {
        name: 'no starter, object call: the option merges into the call',
        command: authCmd,
        config: factoryCall('AuthPlugin({ jwt: {} })'),
        rerun: false,
        expectedCalls: 1,
        contains: ['setu.config.ts: AuthPlugin now passes signedValues: {}.'],
        notContains: ['was not merged', 'Could not confirm', ...armWords],
      },
      {
        name: 'no starter, bare call: runs on defaults, could not be rewritten',
        command: authCmd,
        config: factoryCall('AuthPlugin()'),
        rerun: false,
        expectedCalls: 1,
        contains: [
          'signedValues: {} was not merged into the AuthPlugin call: the CLI could not rewrite this call.',
        ],
        notContains: ['its arguments are not an object literal', 'Could not confirm', ...armWords],
      },
      {
        name: 'no starter, variable call: the registration is unconfirmed',
        command: authCmd,
        config: factoryCall('AuthPlugin(options)'),
        rerun: false,
        expectedCalls: 1,
        contains: ['Could not confirm signedValues in setu.config.ts; check'],
        notContains: ['was not merged', 'its arguments are not an object literal', ...armWords],
      },
      {
        name: 'no starter, spread argument: the registration is unconfirmed',
        command: authCmd,
        config: factoryCall('AuthPlugin(...args)'),
        rerun: false,
        expectedCalls: 1,
        contains: ['Could not confirm signedValues in setu.config.ts; check'],
        notContains: ['was not merged', ...armWords],
      },
      {
        name: 'no starter, spread call: the registration is unconfirmed',
        command: authCmd,
        config: factoryCall('AuthPlugin({ ...shared, jwt: {} })'),
        rerun: false,
        expectedCalls: 1,
        contains: ['Could not confirm signedValues in setu.config.ts; check'],
        notContains: ['was not merged', "in the starter's auth option", ...armWords],
      },
      {
        name: 'no starter, module-level call: the registration is unconfirmed',
        command: authCmd,
        config: moduleCall('AuthPlugin({ jwt: {} })', authImport),
        rerun: true,
        expectedCalls: 1,
        contains: ['Could not confirm signedValues in setu.config.ts; check'],
        notContains: ['was not merged', ...armWords],
      },
      // — rest starter (createRestApp) —
      // The env reader accepts a generated `...sources` spread, so the dotenv
      // file stays known while the registration itself cannot be split.
      {
        name: 'rest starter, unreadable options and no call: the registration is unconfirmed',
        command: authCmd,
        config: starterConfig(
          'createRestApp',
          'rest-starter',
          '{ ...sources.options }',
          devtoolImport,
          undefined,
        ),
        rerun: false,
        expectedCalls: 0,
        contains: ['Could not confirm signedValues in setu.config.ts; check'],
        notContains: ['in the AuthPlugin call', 'was not merged', ...armWords],
      },
      {
        name: 'rest starter, unreadable options and one call: the registration is unconfirmed',
        command: authCmd,
        config: starterConfig(
          'createRestApp',
          'rest-starter',
          '{ ...sources.options }',
          `${authImport}\n${devtoolImport}`,
          'AuthPlugin({ jwt: {} })',
        ),
        rerun: false,
        expectedCalls: 1,
        contains: ['Could not confirm signedValues in setu.config.ts; check'],
        notContains: ['was not merged', "in the starter's auth option", ...armWords],
      },
      {
        name: 'two registrations: the registration is unconfirmed',
        command: authCmd,
        config: factoryCall('AuthPlugin({ jwt: {} })').replace(
          '...(devtool?.plugins ?? []),',
          'AuthPlugin({ rbac: {} }),\n      ...(devtool?.plugins ?? []),',
        ),
        rerun: false,
        expectedCalls: 2,
        contains: ['Could not confirm signedValues in setu.config.ts; check'],
        notContains: ['was not merged', ...armWords],
      },
      {
        name: 'rest starter, set arm: the starter owns the arm',
        command: authCmd,
        config: starterConfig(
          'createRestApp',
          'rest-starter',
          '{ auth: { jwt: {} } }',
          '',
          undefined,
        ),
        rerun: false,
        expectedCalls: 1,
        contains: ['its starter owns the auth arm.'],
        notContains: ['in the AuthPlugin call'],
      },
      {
        name: 'rest starter, unset arm and no call: the re-run repeats the arm with signedValues',
        command: authCmd,
        config: starterConfig('createRestApp', 'rest-starter', '{ logger: {} }', '', undefined),
        rerun: true,
        expectedCalls: 0,
        contains: [
          'owns this plugin; configure its auth arm',
          'Its arm: auth: { jwt: {}, rbac: { roles: {} }, signedValues: {} }',
        ],
        notContains: ['was not merged'],
      },
      // — full-stack starter (createFullStackAppFromConfig) —
      {
        name: 'full-stack starter, unset arm and a call: the re-run keeps only the call wording',
        command: authCmd,
        config: starterConfig(
          'createFullStackAppFromConfig',
          'full-stack-starter',
          '{ logger: {} }',
          authImport,
          'AuthPlugin({ jwt: {} })',
        ),
        rerun: true,
        expectedCalls: 1,
        contains: [
          'signedValues: {} was not merged into the AuthPlugin call: the CLI could not rewrite this call.',
        ],
        notContains: [...armWords, 'registers this plugin only once'],
      },
      {
        name: 'full-stack starter, a call only an unused helper returns: the registration is unconfirmed',
        command: authCmd,
        config: `import { createFullStackAppFromConfig } from '@setu-ts/full-stack-starter';
import { AuthPlugin } from '@setu-ts/auth-plugin';
export function createApp() {
  return createFullStackAppFromConfig({ logger: {} });
}
export function legacy() {
  return AuthPlugin({ jwt: {} });
}
`,
        rerun: false,
        expectedCalls: 1,
        contains: ['Could not confirm signedValues in setu.config.ts; check'],
        notContains: ['was not merged into the AuthPlugin call', 'registers this plugin only once'],
      },
      // — session, no starter —
      {
        name: 'session, object call: the key to add is named in the call',
        command: sessionCmd,
        config: factoryCall('SessionPlugin({ maxAge: 3600 })'),
        rerun: false,
        expectedCalls: 1,
        contains: [
          "Add rememberMaxAge: 86400 to the existing SessionPlugin call's options in setu.config.ts.",
        ],
        notContains: ['Could not confirm rememberMaxAge', ...armWords],
      },
      {
        name: 'session, bare call: runs on defaults, the key to add is named',
        command: sessionCmd,
        config: factoryCall('SessionPlugin()'),
        rerun: false,
        expectedCalls: 1,
        contains: [
          "Add rememberMaxAge: 86400 to the existing SessionPlugin call's options in setu.config.ts.",
        ],
        notContains: ['Could not confirm', ...armWords],
      },
      {
        name: 'session, module-level call: the registration is unconfirmed',
        command: sessionCmd,
        config: moduleCall('SessionPlugin({ maxAge: 3600 })', sessionImport),
        rerun: false,
        expectedCalls: 1,
        contains: ['Could not confirm rememberMaxAge in setu.config.ts; check'],
        notContains: ["to the existing SessionPlugin call's options", ...armWords],
      },
      // — session, rest starter —
      {
        name: 'session, rest starter, unreadable options and a call: the registration is unconfirmed',
        command: sessionCmd,
        config: starterConfig(
          'createRestApp',
          'rest-starter',
          '{ ...shared }',
          sessionImport,
          'SessionPlugin({ maxAge: 3600 })',
        ),
        rerun: true,
        expectedCalls: 1,
        contains: ['Could not confirm rememberMaxAge in setu.config.ts; check'],
        notContains: ["to the existing SessionPlugin call's options", ...armWords],
      },
      {
        name: 'session, rest starter, set arm: the key is named inside the arm',
        command: sessionCmd,
        config: starterConfig(
          'createRestApp',
          'rest-starter',
          '{ session: { maxAge: 3600 } }',
          '',
          undefined,
        ),
        rerun: false,
        expectedCalls: 1,
        contains: ['Inside its existing session arm, add: rememberMaxAge: 86400'],
        notContains: ["in the existing SessionPlugin call's options"],
      },
      // — session, full-stack starter —
      {
        name: 'session, full-stack starter, unset arm and a call: the re-run keeps only the call wording',
        command: sessionCmd,
        config: starterConfig(
          'createFullStackAppFromConfig',
          'full-stack-starter',
          '{ logger: {} }',
          sessionImport,
          'SessionPlugin({ maxAge: 3600 })',
        ),
        rerun: true,
        expectedCalls: 1,
        contains: [
          "Add rememberMaxAge: 86400 to the existing SessionPlugin call's options in setu.config.ts.",
        ],
        notContains: ['Could not confirm rememberMaxAge', 'Its arm: session', ...armWords],
      },
      {
        name: 'session, full-stack starter, set arm: the key is named inside the arm',
        command: sessionCmd,
        config: starterConfig(
          'createFullStackAppFromConfig',
          'full-stack-starter',
          '{ session: { maxAge: 3600 } }',
          '',
          undefined,
        ),
        rerun: false,
        expectedCalls: 1,
        contains: ['Inside its existing session arm, add: rememberMaxAge: 86400'],
        notContains: ["in the existing SessionPlugin call's options"],
      },
      {
        name: 'a config the CLI cannot parse: no dotenv file is guessed, never silent',
        command: authCmd,
        config: `import { createApplication } from '@setu-ts/kernel';
import { AuthPlugin } from '@setu-ts/auth-plugin';
export function createApp() {
  return createApplication({ plugins: [AuthPlugin(options)] });
}
const broken = ;
`,
        rerun: false,
        expectedCalls: 1,
        contains: [
          'Set JWT_SECRET where the app reads configuration; its dotenv path could not be determined.',
          'Set SIGNING_SECRET where the app reads configuration; its dotenv path could not be determined.',
          'The CLI could not tell which dotenv file setu.config.ts loads, so signedValues was not added.',
        ],
        notContains: ['was not merged', 'names no dotenv file', ...armWords],
      },
      {
        name: 'a config the CLI cannot parse: session could not confirm, never silent',
        command: sessionCmd,
        config: `import { createApplication } from '@setu-ts/kernel';
import { SessionPlugin } from '@setu-ts/session-plugin';
export function createApp() {
  return createApplication({ plugins: [SessionPlugin(options)] });
}
const broken = ;
`,
        rerun: false,
        expectedCalls: 1,
        contains: ['Could not confirm rememberMaxAge in setu.config.ts; check'],
        notContains: ["to the existing SessionPlugin call's options", ...armWords],
      },
      // An arm written as `undefined` registers nothing: it is not "already set".
      ...(
        [
          ['createFullStackAppFromConfig', 'full-stack-starter'],
          ['createRestApp', 'rest-starter'],
        ] as const
      ).map(([symbol, pkg]): Case => ({
        name: `session, ${pkg}, arm written as undefined: not already set`,
        command: sessionCmd,
        config: starterConfig(symbol, pkg, '{ session: undefined }', '', undefined),
        rerun: false,
        expectedCalls: 0,
        contains: ['rememberMaxAge: 86400'],
        notContains: ['already sets its session arm', 'Inside its existing session arm'],
      })),
      // A direct call beside a starter — readable or not, with the arm unset or
      // written as `undefined` — is the registration: one line says so and the
      // starter's arm is never named, on the first run and on a re-run.
      ...(
        [
          ['session', 'SessionPlugin', 'SessionPlugin({ maxAge: 3600 })', sessionImport, true],
          ['auth', 'AuthPlugin', 'AuthPlugin({ jwt: {} })', authImport, true],
          ['session', 'SessionPlugin', 'SessionPlugin(opts)', sessionImport, false],
          ['auth', 'AuthPlugin', 'AuthPlugin(opts)', authImport, false],
          ['auth', 'AuthPlugin', 'AuthPlugin({ ...base, jwt: {} })', authImport, false],
        ] as const
      ).flatMap(([arm, symbol, call, imp, readable]) =>
        (
          [
            ['createFullStackAppFromConfig', 'full-stack-starter', `{ ${arm}: undefined }`],
            ['createRestApp', 'rest-starter', '{ logger: {} }'],
          ] as const
        ).flatMap(([starterSymbol, starterPkg, options]) =>
          [false, true].map((rerun): Case => ({
            name: `${arm}, ${starterPkg}, ${call} beside it${rerun ? ', re-run' : ''}: the arm is not named`,
            command: [arm],
            config: starterConfig(starterSymbol, starterPkg, options, imp, call),
            rerun,
            expectedCalls: 1,
            // The first run names the registration; a re-run has nothing left to say
            // about it, and must still never name the arm.
            contains: rerun
              ? []
              : [
                  readable
                    ? `setu.config.ts registers ${symbol} directly beside ${starterSymbol}; it was left as it is.`
                    : `Could not confirm the ${symbol} registration in setu.config.ts; it was left as it is`,
                ],
            notContains: [
              'registers this plugin only once',
              'owns this plugin',
              `${arm}: {`,
              ...armWords,
            ],
          })),
        ),
      ),
      // A renamed import is still a call the parser sees: it is the registration,
      // never told to set the arm, on the first run and on a re-run.
      ...[false, true].map((rerun): Case => ({
        name: `auth, rest starter, a renamed AuthPlugin import beside it${rerun ? ', re-run' : ''}: the arm is not named`,
        command: ['auth'],
        config: starterConfig(
          'createRestApp',
          'rest-starter',
          '{ logger: {} }',
          "import { AuthPlugin as Auth } from '@setu-ts/auth-plugin';\n",
          'Auth(opts)',
        ),
        rerun,
        expectedCalls: 0,
        contains: rerun ? [] : ['Could not confirm the AuthPlugin registration'],
        notContains: ['owns this plugin', 'auth: {', ...armWords],
      })),
      // A comment naming the factory is not a call: unreadable options with no
      // call keep the starter's arm guidance.
      {
        name: 'auth, full-stack options in a variable, a comment naming AuthPlugin(: the arm guidance stays',
        command: ['auth'],
        config: starterConfig(
          'createFullStackAppFromConfig',
          'full-stack-starter',
          'options',
          '// AuthPlugin(options) is registered by the starter.\n',
          undefined,
        ),
        rerun: false,
        // The row's text count includes the comment's `AuthPlugin(`.
        expectedCalls: 1,
        contains: ['registers this plugin only once its auth arm is set'],
        notContains: ['Could not confirm the AuthPlugin registration', 'directly beside'],
      },
      // An arm the CLI cannot read already got its could-not-confirm line: a
      // re-run never prints a replacement arm carrying the flag's key.
      {
        name: 'auth --signed-values, full-stack options in a variable, re-run: no replacement arm',
        command: authCmd,
        config: starterConfig(
          'createFullStackAppFromConfig',
          'full-stack-starter',
          'options',
          '',
          undefined,
        ),
        rerun: true,
        expectedCalls: 0,
        contains: ['Could not confirm signedValues in setu.config.ts'],
        notContains: ['signedValues: {} }'],
      },
      // With no AuthPlugin or SessionPlugin call written, an unconfirmed reading
      // is the starter's own arm: it keeps the arm guidance and never reads as a
      // call beside the starter.
      {
        name: 'auth, full-stack starter options in a variable, no call: the arm guidance stays',
        command: ['auth'],
        config: starterConfig(
          'createFullStackAppFromConfig',
          'full-stack-starter',
          'options',
          '',
          undefined,
        ),
        rerun: false,
        expectedCalls: 0,
        contains: ['registers this plugin only once its auth arm is set'],
        notContains: ['Could not confirm the AuthPlugin registration', 'directly beside'],
      },
      ...(
        [
          ['auth', 'createFullStackAppFromConfig', 'full-stack-starter', 'AuthPlugin'],
          ['session', 'createRestApp', 'rest-starter', 'SessionPlugin'],
        ] as const
      ).map(([arm, starterSymbol, starterPkg, symbol]): Case => ({
        name: `${arm}, ${starterPkg}, arm written as a variable: it is the registration`,
        command: [arm],
        config: starterConfig(
          starterSymbol,
          starterPkg,
          `{ ${arm}: ${arm}Options }`,
          '',
          undefined,
        ),
        rerun: false,
        expectedCalls: 0,
        contains: [`already sets its ${arm} arm`],
        notContains: [`Could not confirm the ${symbol} registration`, 'directly beside'],
      })),
      {
        name: 'auth, full-stack starter, arm written as undefined: signedValues is named',
        command: authCmd,
        config: starterConfig(
          'createFullStackAppFromConfig',
          'full-stack-starter',
          '{ auth: undefined }',
          '',
          undefined,
        ),
        rerun: false,
        expectedCalls: 0,
        contains: ['signedValues: {}'],
        notContains: ['already sets its auth arm'],
      },
    ];

    it.each(cases)('$name', async (c) => {
      const plugin = c.command[0] === 'auth' ? 'AuthPlugin' : 'SessionPlugin';
      const h = project({
        files: { '/app/setu.config.ts': c.config, '/app/.env': `JWT_SECRET=${JWT}\n` },
      });
      expect(await h.run(c.command), `${c.name}: ${h.err.join('\n')}`).toBe(0);
      let output = h.out.join('\n');
      if (c.rerun) {
        const printed = h.out.length;
        expect(await h.run(c.command), `${c.name} re-run: ${h.err.join('\n')}`).toBe(0);
        output = h.out.slice(printed).join('\n');
      }
      for (const line of c.contains) expect(output, `${c.name}: missing ${line}`).toContain(line);
      for (const line of c.notContains)
        expect(output, `${c.name}: unexpected ${line}`).not.toContain(line);
      // A registration the direct-only rule cannot confirm gets its one line and
      // no write: the configuration is byte-identical to what it started as.
      if (c.contains.some((line) => line.trimStart().startsWith('Could not confirm')))
        expect(h.read('/app/setu.config.ts'), `${c.name}: config changed`).toBe(c.config);
      // The CLI never advises a second registration beside the one the config has.
      expect(h.out.join('\n'), c.name).not.toContain(`Register ${plugin}(`);
      // setu.config.ts keeps exactly the registrations it had: the CLI added
      // none. A starter arm written into the options is a registration too, so
      // the count includes it — an arm beside a direct call would be two.
      const config = h.read('/app/setu.config.ts');
      const armKey = c.command[0] === 'auth' ? 'auth' : 'session';
      const calls =
        (config.match(/AuthPlugin\(/g) ?? []).length +
        (config.match(/SessionPlugin\(/g) ?? []).length +
        (config.match(new RegExp(`\\b${armKey}:\\s*\\{`, 'g')) ?? []).length;
      expect(calls, c.name).toBe(c.expectedCalls);
    });
  });

  it('names an unreadable session arm once on a --remember re-run', async () => {
    const config = `import { createRestApp } from '@setu-ts/rest-starter';
export function createApp() {
  return createRestApp({ session: sessionOptions });
}
`;
    const h = project({ files: { '/app/setu.config.ts': config } });
    expect(await h.run(['session', '--remember', '86400']), h.err.join('\n')).toBe(0);
    const printed = h.out.length;
    expect(await h.run(['session', '--remember', '86400']), h.err.join('\n')).toBe(0);
    const rerun = h.out.slice(printed).join('\n');
    expect(rerun.split('Could not confirm rememberMaxAge').length - 1).toBe(1);
    expect(h.read('/app/setu.config.ts')).toBe(config);
  });

  it('writes signedValues and SIGNING_SECRET beside JWT_SECRET', async () => {
    const h = project();
    expect(await h.run(['auth', '--signed-values']), h.err.join('\n')).toBe(0);
    const config = h.read('/app/setu.config.ts');
    expect(config).toContain('AuthPlugin({ jwt: {}, rbac: { roles: {} }, signedValues: {} })');
    const env = h.read('/app/.env');
    expect(env).toContain(`JWT_SECRET=${JWT}`);
    expect(env).toContain(`SIGNING_SECRET=${SIGNING}`);
    // Never equal: AuthPlugin refuses a signing secret equal to the JWT one.
    expect(env).not.toContain(`SIGNING_SECRET=${JWT}`);
    expect(h.read('/app/.env.example')).toContain('SIGNING_SECRET=\n');
    expect(h.out.join('\n')).toContain('setu.config.ts now registers AuthPlugin({');
  });

  it('adds signedValues once and never twice', async () => {
    const h = project();
    expect(await h.run(['auth', '--signed-values']), h.err.join('\n')).toBe(0);
    const config = h.read('/app/setu.config.ts');
    const writes = h.fs.projectWrites.length;
    const printed = h.out.length;
    expect(await h.run(['auth', '--signed-values'])).toBe(0);
    expect(h.read('/app/setu.config.ts')).toBe(config);
    // The option is already there: no merge to claim, and no refusal either.
    const rerun = h.out.slice(printed).join('\n');
    expect(rerun).not.toContain('was not merged');
    expect(rerun).not.toContain('now passes signedValues');
    expect(h.read('/app/.env').split('SIGNING_SECRET=').length - 1).toBe(1);
    expect(h.fs.projectWrites.length).toBe(writes);
  });

  it('prints no refusal on a starter arm that sets signedValues, and never merges into a spread call', async () => {
    const starter = project({
      files: {
        '/app/setu.config.ts': `import { createFullStackAppFromConfig } from '@setu-ts/full-stack-starter';

export function createApp() {
  return createFullStackAppFromConfig({
    auth: { jwt: {}, rbac: { roles: {} }, signedValues: {} },
  });
}
`,
        '/app/.env': `JWT_SECRET=${JWT}\n`,
      },
    });
    expect(await starter.run(['auth', '--signed-values']), starter.err.join('\n')).toBe(0);
    expect(starter.out.join('\n')).not.toContain('was not merged');
    const spreadConfig = withCall(
      'AuthPlugin',
      'auth-plugin',
      'AuthPlugin({ ...shared, signedValues: {} })',
    );
    const spread = project({
      files: {
        '/app/setu.config.ts': spreadConfig,
        '/app/.env': `JWT_SECRET=${JWT}\n`,
      },
    });
    expect(await spread.run(['auth', '--signed-values']), spread.err.join('\n')).toBe(0);
    // The spread is unconfirmed, so the call is left exactly as it was.
    expect(spread.out.join('\n')).not.toContain('was not merged');
    expect(spread.out.join('\n')).toContain(
      'Could not confirm signedValues in setu.config.ts; check the AuthPlugin registration.',
    );
    expect(spread.read('/app/setu.config.ts')).toBe(spreadConfig);
    // A nested signedValues is not the call's own key: the refusal still names the spread.
    const nested = project({
      files: {
        '/app/setu.config.ts': withCall(
          'AuthPlugin',
          'auth-plugin',
          "AuthPlugin({ ...shared, jwt: { signedValues: 'x' } })",
        ),
        '/app/.env': `JWT_SECRET=${JWT}\n`,
      },
    });
    expect(await nested.run(['auth', '--signed-values']), nested.err.join('\n')).toBe(0);
    expect(nested.out.join('\n')).toContain(
      'Could not confirm signedValues in setu.config.ts; check the AuthPlugin registration.',
    );
    expect(nested.out.join('\n')).not.toContain('was not merged');
  });

  it('compares SIGNING_SECRET with each key of a JWT_SECRET rotation', async () => {
    const OLD = 'o'.repeat(40);
    for (const [signing, usable] of [
      [OLD, false],
      ['s'.repeat(40), true],
    ] as const) {
      const h = project({
        files: { '/app/.env': `JWT_SECRET=${JWT}, ${OLD}\nSIGNING_SECRET=${signing}\n` },
      });
      expect(await h.run(['auth', '--signed-values']), h.err.join('\n')).toBe(0);
      expect(h.out.join('\n').includes('equals JWT_SECRET')).toBe(!usable);
      expect(h.read('/app/setu.config.ts').includes('signedValues')).toBe(usable);
    }
  });

  it('recognises signedValues in shorthand, quoted and method entries it cannot split', async () => {
    for (const call of [
      'AuthPlugin({ jwt: {}, signedValues })',
      "AuthPlugin({ 'signedValues': {} })",
      'AuthPlugin({ "signedValues": {} })',
      'AuthPlugin({ signedValues() { return {}; } })',
      'AuthPlugin({ async signedValues() { return {}; } })',
      'AuthPlugin({ get signedValues() { return {}; } })',
    ]) {
      const h = project({
        files: {
          '/app/setu.config.ts': withCall('AuthPlugin', 'auth-plugin', call),
          '/app/.env': `JWT_SECRET=${JWT}\n`,
        },
      });
      expect(await h.run(['auth', '--signed-values']), `${call}: ${h.err.join('\n')}`).toBe(0);
      expect(h.out.join('\n'), call).not.toContain('was not merged');
      expect(h.out.join('\n'), call).not.toContain('Could not confirm signedValues');
    }
  });

  it('says it cannot confirm a spread whose top-level key cannot be read', async () => {
    const h = project({
      files: {
        '/app/setu.config.ts': withCall('AuthPlugin', 'auth-plugin', 'AuthPlugin({ ...base })'),
        '/app/.env': `JWT_SECRET=${JWT}\n`,
      },
    });
    expect(await h.run(['auth', '--signed-values']), h.err.join('\n')).toBe(0);
    expect(h.out.join('\n')).toContain(
      'Could not confirm signedValues in setu.config.ts; check the AuthPlugin registration.',
    );
    expect(h.out.join('\n')).not.toContain('was not merged');
  });

  it('merges signedValues into a configured AuthPlugin call, keeping its keys', async () => {
    const h = project({
      files: {
        '/app/setu.config.ts': withCall(
          'AuthPlugin',
          'auth-plugin',
          "AuthPlugin({ jwt: { secret: 'mine' } })",
        ),
        '/app/.env': `JWT_SECRET=${JWT}\n`,
      },
    });
    expect(await h.run(['auth', '--signed-values']), h.err.join('\n')).toBe(0);
    const config = h.read('/app/setu.config.ts');
    expect(config).toContain("jwt: { secret: 'mine' }");
    expect(config).toContain('signedValues: {}');
    expect(config.split('signedValues: {}').length - 1).toBe(1);
    expect(h.out.join('\n')).toContain('setu.config.ts: AuthPlugin now passes signedValues: {}.');
  });

  it('writes no signedValues when the two secrets are equal, and says they must differ', async () => {
    const h = project({
      files: { '/app/.env': `JWT_SECRET=${JWT}\nSIGNING_SECRET=${JWT}\n` },
    });
    expect(await h.run(['auth', '--signed-values']), h.err.join('\n')).toBe(0);
    const config = h.read('/app/setu.config.ts');
    expect(config).toContain('AuthPlugin({ jwt: {}, rbac: { roles: {} } })');
    expect(config).not.toContain('signedValues');
    // Named by position, never by value: the entry that fails is entry 0.
    expect(h.out.join('\n')).toContain('SIGNING_SECRET entry 0 in .env equals JWT_SECRET');
    expect(h.out.join('\n')).toContain('must differ');
  });

  it('writes no signedValues when SIGNING_SECRET is too short, naming the variable', async () => {
    const h = project({
      files: { '/app/.env': `JWT_SECRET=${'a'.repeat(40)}\nSIGNING_SECRET=short\n` },
    });
    expect(await h.run(['auth', '--signed-values']), h.err.join('\n')).toBe(0);
    const config = h.read('/app/setu.config.ts');
    expect(config).toContain('AuthPlugin({ jwt: {}, rbac: { roles: {} } })');
    expect(config).not.toContain('signedValues');
    const out = h.out.join('\n');
    expect(out).toContain('SIGNING_SECRET entry 0 in .env is shorter than 32 bytes');
    expect(out).toContain('signedValues was not added');
  });

  it('writes both secrets and the call into .dev.vars on Cloudflare Workers', async () => {
    const h = project({ files: { '/app/wrangler.toml': '' } });
    expect(await h.run(['auth', '--signed-values']), h.err.join('\n')).toBe(0);
    expect(h.read('/app/setu.config.ts')).toContain(
      'AuthPlugin({ jwt: {}, rbac: { roles: {} }, signedValues: {} })',
    );
    const vars = h.read('/app/.dev.vars');
    expect(vars).toContain(`JWT_SECRET=${JWT}`);
    expect(vars).toContain(`SIGNING_SECRET=${SIGNING}`);
    expect(h.fs.has('/app/.dev.vars.example')).toBe(true);
  });

  it('refuses --signed-values beside a package it does not belong to', async () => {
    for (const argv of [
      ['session', '--signed-values'],
      ['session', 'cache', '--signed-values'],
    ]) {
      const h = project();
      expect(await h.run(argv), argv.join(' ')).toBe(2);
      expect(h.err.join('\n')).toContain('--signed-values applies only to setu add auth.');
      expect(h.fs.projectWrites).toEqual([]);
    }
  });

  it('prints the account-flows recipe with and without --signed-values, and never writes accounts', async () => {
    for (const argv of [['auth'], ['auth', '--signed-values']]) {
      const h = project();
      expect(await h.run(argv), h.err.join('\n')).toBe(0);
      expect(h.out).toContain(RECIPE);
      expect(h.read('/app/setu.config.ts')).not.toContain('accounts');
    }
  });

  it('writes rememberMaxAge for --remember', async () => {
    const h = project();
    expect(await h.run(['session', '--remember', '604800']), h.err.join('\n')).toBe(0);
    expect(h.read('/app/setu.config.ts')).toContain('SessionPlugin({ rememberMaxAge: 604800 })');
    expect(h.out.join('\n')).toContain(
      'setu.config.ts now registers SessionPlugin({ rememberMaxAge: 604800 }).',
    );
  });

  it.each([
    ['an empty value', ['session', '--remember=']],
    ['a non-numeric value', ['session', '--remember', 'abc']],
    ['zero', ['session', '--remember=0']],
    ['a negative value', ['session', '--remember=-5']],
    ['a fractional value', ['session', '--remember=1.5']],
    ['a missing value', ['session', '--remember']],
  ])('refuses --remember with %s', async (_label, argv) => {
    const h = project();
    expect(await h.run(argv), argv.join(' ')).toBe(2);
    expect(h.err.join('\n')).toContain('--remember');
    expect(h.fs.projectWrites).toEqual([]);
  });

  it('refuses --remember beside a package it does not belong to', async () => {
    const h = project();
    expect(await h.run(['auth', '--remember', '604800'])).toBe(2);
    expect(h.err.join('\n')).toContain('--remember applies only to setu add session.');
    expect(h.fs.projectWrites).toEqual([]);
  });

  it('refuses a remember lifetime below the session maxAge, naming both numbers', async () => {
    const h = project({
      files: {
        '/app/setu.config.ts': withCall(
          'SessionPlugin',
          'session-plugin',
          'SessionPlugin({ maxAge: 86400 })',
        ),
      },
    });
    expect(await h.run(['session', '--remember', '3600'])).toBe(1);
    expect(h.err.join('\n')).toContain('3600');
    expect(h.err.join('\n')).toContain('86400');
    expect(h.err.join('\n')).toContain('Pass --remember of at least 86400, or lower maxAge.');
    expect(h.fs.projectWrites).toEqual([]);
  });

  it('reads a maxAge written with numeric separators', async () => {
    const h = project({
      files: {
        '/app/setu.config.ts': withCall(
          'SessionPlugin',
          'session-plugin',
          'SessionPlugin({ maxAge: 1_800 })',
        ),
      },
    });
    expect(await h.run(['session', '--remember', '3600']), h.err.join('\n')).toBe(0);
    expect(h.read('/app/setu.config.ts')).toContain('maxAge: 1_800');
    expect(h.out.join('\n')).not.toContain('Could not confirm maxAge');
    expect(h.err.join('\n')).not.toContain('shorter than');
  });

  it('refuses a remember lifetime below a separator-written maxAge, naming the parsed number', async () => {
    const h = project({
      files: {
        '/app/setu.config.ts': withCall(
          'SessionPlugin',
          'session-plugin',
          'SessionPlugin({ maxAge: 18_000 })',
        ),
      },
    });
    expect(await h.run(['session', '--remember', '3600'])).toBe(1);
    expect(h.err.join('\n')).toContain('3600');
    expect(h.err.join('\n')).toContain('18000');
    expect(h.err.join('\n')).not.toContain('7200');
    expect(h.fs.projectWrites).toEqual([]);
  });

  it('writes a --remember against an unreadable maxAge and says it could not confirm it', async () => {
    const h = project({
      files: {
        '/app/setu.config.ts': withCall(
          'SessionPlugin',
          'session-plugin',
          'SessionPlugin({ maxAge: 60 * 60 })',
        ),
      },
    });
    expect(await h.run(['session', '--remember', '3600']), h.err.join('\n')).toBe(0);
    expect(h.read('/app/setu.config.ts')).toContain('maxAge: 60 * 60');
    expect(h.out.join('\n')).toContain(
      'Could not confirm maxAge; rememberMaxAge must be at least maxAge, and SessionPlugin checks it at boot.',
    );
    expect(h.out.join('\n')).toContain(
      "  Add rememberMaxAge: 3600 to the existing SessionPlugin call's options in setu.config.ts.",
    );
  });

  it('keeps an existing SessionPlugin call and names the property to add', async () => {
    const h = project({
      files: {
        '/app/setu.config.ts': withCall(
          'SessionPlugin',
          'session-plugin',
          'SessionPlugin({ maxAge: 3600 })',
        ),
      },
    });
    expect(await h.run(['session', '--remember', '604800']), h.err.join('\n')).toBe(0);
    expect(h.read('/app/setu.config.ts')).toContain('SessionPlugin({ maxAge: 3600 })');
    expect(h.read('/app/setu.config.ts')).not.toContain('rememberMaxAge');
    expect(h.out.join('\n')).toContain(
      "  Add rememberMaxAge: 604800 to the existing SessionPlugin call's options in setu.config.ts.",
    );
  });

  it('names the rememberMaxAge property on a re-run that makes no edits', async () => {
    const h = project();
    // The first run installs the package and the secret but leaves a bare
    // session to guidance; a hand-written call without rememberMaxAge is what a
    // re-run then finds, so the property to add is named without any edit.
    expect(await h.run(['session']), h.err.join('\n')).toBe(0);
    await h.fs.writeFile(
      '/app/setu.config.ts',
      new TextEncoder().encode(
        withCall('SessionPlugin', 'session-plugin', 'SessionPlugin({ maxAge: 3600 })'),
      ),
    );
    h.out.length = 0;
    expect(await h.run(['session', '--remember', '604800']), h.err.join('\n')).toBe(0);
    expect(h.out.join('\n')).toContain('is already installed');
    expect(h.out.join('\n')).toContain(
      "  Add rememberMaxAge: 604800 to the existing SessionPlugin call's options in setu.config.ts.",
    );
  });

  it('stays quiet on a re-run whose session call already sets rememberMaxAge', async () => {
    const h = project();
    expect(await h.run(['session', '--remember', '604800']), h.err.join('\n')).toBe(0);
    h.out.length = 0;
    expect(await h.run(['session', '--remember', '604800']), h.err.join('\n')).toBe(0);
    expect(h.out.join('\n')).toContain('is already installed');
    expect(h.out.join('\n')).not.toContain('Add rememberMaxAge');
  });

  it('says nothing to add when the existing call already sets rememberMaxAge', async () => {
    const h = project({
      files: {
        '/app/setu.config.ts': withCall(
          'SessionPlugin',
          'session-plugin',
          'SessionPlugin({ maxAge: 3600, rememberMaxAge: 604800 })',
        ),
      },
    });
    expect(await h.run(['session', '--remember', '604800']), h.err.join('\n')).toBe(0);
    expect(h.out.join('\n')).not.toContain('Add rememberMaxAge');
  });

  it('names an unreadable maxAge on a re-run that makes no edits too', async () => {
    const h = project({
      files: {
        '/app/setu.config.ts': withCall(
          'SessionPlugin',
          'session-plugin',
          'SessionPlugin({ maxAge: 60 * 60 })',
        ),
      },
    });
    expect(await h.run(['session', '--remember', '3600']), h.err.join('\n')).toBe(0);
    h.out.length = 0;
    expect(await h.run(['session', '--remember', '3600']), h.err.join('\n')).toBe(0);
    expect(h.out.join('\n')).toContain('is already installed');
    expect(h.out.join('\n')).toContain('Could not confirm maxAge');
  });

  it('reads a maxAge only when the session call is readable', async () => {
    const h = project({
      files: {
        '/app/setu.config.ts': withCall(
          'SessionPlugin',
          'session-plugin',
          'SessionPlugin({ ...base, maxAge: 1800 })',
        ),
      },
    });
    expect(await h.run(['session', '--remember', '3600']), h.err.join('\n')).toBe(0);
    // The spread makes the registration unconfirmed, so no key is read and the
    // configuration is left exactly as it was.
    expect(h.read('/app/setu.config.ts')).toContain('maxAge: 1800');
    expect(h.err.join('\n')).not.toContain('shorter than');
    expect(h.out.join('\n')).toContain('Could not confirm maxAge');
  });

  it('does not write a --remember beside a session call whose options are a variable', async () => {
    const config = withCall('SessionPlugin', 'session-plugin', 'SessionPlugin(sessionOptions)');
    const h = project({ files: { '/app/setu.config.ts': config } });
    expect(await h.run(['session', '--remember', '3600']), h.err.join('\n')).toBe(0);
    expect(h.read('/app/setu.config.ts')).toBe(config);
    expect(h.out.join('\n')).toContain(
      'Could not confirm maxAge; rememberMaxAge must be at least maxAge, and SessionPlugin checks it at boot.',
    );
    expect(h.out.join('\n')).toContain(
      'Could not confirm rememberMaxAge in setu.config.ts; check the SessionPlugin registration, and if it does not set rememberMaxAge, add: rememberMaxAge: 3600.',
    );
    expect(h.out.join('\n')).not.toContain('Add rememberMaxAge');
  });

  it('does not read an identifier maxAge as the number it is named after', async () => {
    const h = project({
      files: {
        '/app/setu.config.ts': withCall(
          'SessionPlugin',
          'session-plugin',
          'SessionPlugin({ maxAge: _7200 })',
        ),
      },
    });
    expect(await h.run(['session', '--remember', '3600']), h.err.join('\n')).toBe(0);
    expect(h.out.join('\n')).toContain('Could not confirm maxAge');
    expect(h.err.join('\n')).not.toContain('shorter than');
  });

  it('names the key inside a rest starter session arm, writing run and re-run', async () => {
    const config = `import { createRestApp } from '@setu-ts/rest-starter';

export function createApp() {
  return createRestApp({
    session: { secret: process.env.SESSION_SECRET },
  });
}
`;
    const h = project({ files: { '/app/setu.config.ts': config } });
    expect(await h.run(['session', '--remember', '86400']), h.err.join('\n')).toBe(0);
    expect(h.out.join('\n')).toContain(
      'Inside its existing session arm, add: rememberMaxAge: 86400',
    );
    expect(h.out.join('\n')).not.toContain('session: { rememberMaxAge');
    expect(h.read('/app/setu.config.ts')).toContain('session: { secret:');
    h.out.length = 0;
    expect(await h.run(['session', '--remember', '86400']), h.err.join('\n')).toBe(0);
    expect(h.out.join('\n')).toContain('is already installed');
    expect(h.out.join('\n')).toContain(
      'Inside its existing session arm, add: rememberMaxAge: 86400',
    );
    expect(h.out.join('\n')).not.toContain('session: { rememberMaxAge');
  });

  it('names the key inside a microservice starter session arm, writing run and re-run', async () => {
    const config = `import { createMicroserviceApp } from '@setu-ts/microservice-starter';

export function createApp() {
  return createMicroserviceApp({
    session: { secret: process.env.SESSION_SECRET },
  });
}
`;
    const h = project({ files: { '/app/setu.config.ts': config } });
    expect(await h.run(['session', '--remember', '86400']), h.err.join('\n')).toBe(0);
    expect(h.out.join('\n')).toContain(
      'Inside its existing session arm, add: rememberMaxAge: 86400',
    );
    expect(h.out.join('\n')).not.toContain('session: { rememberMaxAge');
    expect(h.read('/app/setu.config.ts')).toContain('session: { secret:');
    h.out.length = 0;
    expect(await h.run(['session', '--remember', '86400']), h.err.join('\n')).toBe(0);
    expect(h.out.join('\n')).toContain('is already installed');
    expect(h.out.join('\n')).toContain(
      'Inside its existing session arm, add: rememberMaxAge: 86400',
    );
    expect(h.out.join('\n')).not.toContain('session: { rememberMaxAge');
  });

  it('names an existing rememberMaxAge the run was not asked to change', async () => {
    const h = project({
      files: {
        '/app/setu.config.ts': withCall(
          'SessionPlugin',
          'session-plugin',
          'SessionPlugin({ maxAge: 60 * 60, rememberMaxAge: 1800 })',
        ),
      },
    });
    expect(await h.run(['session', '--remember', '86400']), h.err.join('\n')).toBe(0);
    expect(h.out.join('\n')).toContain(
      'rememberMaxAge is already 1800 in setu.config.ts; --remember 86400 was not applied. Change it there.',
    );
    expect(h.out.join('\n')).toContain('Could not confirm maxAge');
    expect(h.out.join('\n')).not.toContain('Add rememberMaxAge');
  });

  it('stays quiet on a starter arm that already sets the requested rememberMaxAge', async () => {
    const h = project({
      files: {
        '/app/setu.config.ts': `import { createFullStackAppFromConfig } from '@setu-ts/full-stack-starter';

export function createApp() {
  return createFullStackAppFromConfig({
    session: { rememberMaxAge: 86400 },
  });
}
`,
      },
    });
    expect(await h.run(['session', '--remember', '86400']), h.err.join('\n')).toBe(0);
    expect(h.out.join('\n')).toContain('already sets its session arm');
    expect(h.out.join('\n')).not.toContain('Inside its existing session arm, add');
    expect(h.out.join('\n')).not.toContain('was not applied');
  });

  it('names a differing rememberMaxAge on a starter arm and leaves it', async () => {
    const h = project({
      files: {
        '/app/setu.config.ts': `import { createFullStackAppFromConfig } from '@setu-ts/full-stack-starter';

export function createApp() {
  return createFullStackAppFromConfig({
    session: { rememberMaxAge: 3600 },
  });
}
`,
      },
    });
    expect(await h.run(['session', '--remember', '86400']), h.err.join('\n')).toBe(0);
    expect(h.out.join('\n')).toContain(
      'rememberMaxAge is already 3600 in setu.config.ts; --remember 86400 was not applied. Change it there.',
    );
    expect(h.read('/app/setu.config.ts')).toContain('rememberMaxAge: 3600');
  });

  it('says it could not confirm a starter arm whose options are a variable', async () => {
    const h = project({
      files: {
        '/app/setu.config.ts': `import { createFullStackAppFromConfig } from '@setu-ts/full-stack-starter';

export function createApp() {
  return createFullStackAppFromConfig({
    session: sessionOptions,
  });
}
`,
      },
    });
    expect(await h.run(['session', '--remember', '86400']), h.err.join('\n')).toBe(0);
    expect(h.out.join('\n')).toContain(
      'Could not confirm rememberMaxAge in setu.config.ts; check the SessionPlugin registration, and if it does not set rememberMaxAge, add: rememberMaxAge: 86400.',
    );
    expect(h.out.join('\n')).not.toContain('Inside its existing session arm, add');
  });

  it('names a rememberMaxAge written as an expression and leaves it', async () => {
    const h = project({
      files: {
        '/app/setu.config.ts': withCall(
          'SessionPlugin',
          'session-plugin',
          'SessionPlugin({ rememberMaxAge: 60 * 60 })',
        ),
      },
    });
    expect(await h.run(['session', '--remember', '86400']), h.err.join('\n')).toBe(0);
    expect(h.out.join('\n')).toContain(
      'rememberMaxAge is already set in setu.config.ts and the CLI could not read it; --remember 86400 was not applied. Change it there.',
    );
    expect(h.out.join('\n')).not.toContain('Add rememberMaxAge');
  });

  it('names a rememberMaxAge written as a constant and leaves it', async () => {
    const h = project({
      files: {
        '/app/setu.config.ts': withCall(
          'SessionPlugin',
          'session-plugin',
          'SessionPlugin({ secret: SESSION_SECRET, rememberMaxAge: REMEMBER })',
        ),
      },
    });
    expect(await h.run(['session', '--remember', '7200']), h.err.join('\n')).toBe(0);
    expect(h.out.join('\n')).toContain(
      'rememberMaxAge is already set in setu.config.ts and the CLI could not read it; --remember 7200 was not applied. Change it there.',
    );
    expect(h.out.join('\n')).not.toContain('Add rememberMaxAge');
  });

  it('names a rememberMaxAge the CLI cannot read on a starter arm', async () => {
    const h = project({
      files: {
        '/app/setu.config.ts': `import { createFullStackAppFromConfig } from '@setu-ts/full-stack-starter';

export function createApp() {
  return createFullStackAppFromConfig({
    session: { rememberMaxAge: 60 * 60 },
  });
}
`,
      },
    });
    expect(await h.run(['session', '--remember', '86400']), h.err.join('\n')).toBe(0);
    expect(h.out.join('\n')).toContain(
      'rememberMaxAge is already set in setu.config.ts and the CLI could not read it; --remember 86400 was not applied. Change it there.',
    );
    expect(h.out.join('\n')).not.toContain('Inside its existing session arm, add');
  });

  it('says it could not confirm a call whose options are behind a spread', async () => {
    const h = project({
      files: {
        '/app/setu.config.ts': withCall(
          'SessionPlugin',
          'session-plugin',
          'SessionPlugin({ ...base })',
        ),
      },
    });
    expect(await h.run(['session', '--remember', '86400']), h.err.join('\n')).toBe(0);
    expect(h.out.join('\n')).toContain('Could not confirm maxAge');
    expect(h.out.join('\n')).toContain(
      'Could not confirm rememberMaxAge in setu.config.ts; check the SessionPlugin registration, and if it does not set rememberMaxAge, add: rememberMaxAge: 86400.',
    );
    expect(h.out.join('\n')).not.toContain('Add rememberMaxAge');
  });

  it('says it could not confirm a starter arm whose options are behind a spread', async () => {
    const h = project({
      files: {
        '/app/setu.config.ts': `import { createFullStackAppFromConfig } from '@setu-ts/full-stack-starter';

export function createApp() {
  return createFullStackAppFromConfig({
    session: { ...base },
  });
}
`,
      },
    });
    expect(await h.run(['session', '--remember', '86400']), h.err.join('\n')).toBe(0);
    expect(h.out.join('\n')).toContain(
      'Could not confirm rememberMaxAge in setu.config.ts; check the SessionPlugin registration, and if it does not set rememberMaxAge, add: rememberMaxAge: 86400.',
    );
    expect(h.out.join('\n')).not.toContain('Inside its existing session arm, add');
  });

  it('does not read a maxAge written before a spread as the floor', async () => {
    const h = project({
      files: {
        '/app/setu.config.ts': withCall(
          'SessionPlugin',
          'session-plugin',
          'SessionPlugin({ maxAge: 1800, ...base })',
        ),
      },
    });
    expect(await h.run(['session', '--remember', '3600']), h.err.join('\n')).toBe(0);
    expect(h.out.join('\n')).toContain('Could not confirm maxAge');
    expect(h.err.join('\n')).not.toContain('shorter than');
  });

  it('refuses a remember lifetime below a direct SessionPlugin call beside a starter', async () => {
    const h = project({
      files: {
        '/app/setu.config.ts': `import { createRestApp } from '@setu-ts/rest-starter';
import { SessionPlugin } from '@setu-ts/session-plugin';

const app = createRestApp({ logger: {} });
app.register(SessionPlugin({ maxAge: 86400 }));

export function createApp() {
  return app;
}
`,
      },
    });
    expect(await h.run(['session', '--remember', '7200']), h.err.join('\n')).toBe(1);
    expect(h.err.join('\n')).toContain('86400');
    expect(h.fs.projectWrites).toEqual([]);
  });

  it('leaves a signedValues set on a direct AuthPlugin call beside a starter alone', async () => {
    const h = project({
      files: {
        '/app/setu.config.ts': `import { createRestApp } from '@setu-ts/rest-starter';
import { AuthPlugin } from '@setu-ts/auth-plugin';

const app = createRestApp({ logger: {} });
app.register(AuthPlugin({ jwt: {}, signedValues: {} }));

export function createApp() {
  return app;
}
`,
      },
    });
    expect(await h.run(['auth', '--signed-values']), h.err.join('\n')).toBe(0);
    // The direct call already sets signedValues, so the run leaves it alone:
    // no "not merged" refusal that an unset arm would otherwise print.
    expect(h.out.join('\n')).not.toContain('was not merged into the AuthPlugin call');
    expect(h.out.join('\n')).not.toContain('Could not confirm signedValues');
  });

  it('points --signed-values guidance at the direct AuthPlugin call beside a starter, not its arm', async () => {
    const config = `import { createRestApp } from '@setu-ts/rest-starter';
import { AuthPlugin } from '@setu-ts/auth-plugin';

const app = createRestApp({ logger: {} });
app.register(AuthPlugin({ jwt: {} }));

export function createApp() {
  return app;
}
`;
    const h = project({ files: { '/app/setu.config.ts': config } });
    expect(await h.run(['auth', '--signed-values']), h.err.join('\n')).toBe(0);
    // The arm is gated and unset, so the direct call is the registration the
    // fact read: the guidance names that call, never the starter's arm, which
    // would register the plugin a second time and fail at boot.
    const out = h.out.join('\n');
    expect(out).toContain(
      "signedValues: {} was not merged into the AuthPlugin call: the CLI could not rewrite this call. Add signedValues: {} to the existing AuthPlugin call's options in setu.config.ts.",
    );
    expect(out).not.toContain('The call to set');
    expect(out).not.toContain('its starter owns');
    expect(out).not.toContain('auth: {');
    // The configuration keeps the one registration it had: no arm beside it.
    expect(h.read('/app/setu.config.ts')).toBe(config);
  });

  it('reports an unreadable direct AuthPlugin call beside a starter as unconfirmed, not the starter arm', async () => {
    const config = `import { createRestApp } from '@setu-ts/rest-starter';
import { AuthPlugin } from '@setu-ts/auth-plugin';

const app = createRestApp({ logger: {} });
app.register(AuthPlugin({ ...base }));

export function createApp() {
  return app;
}
`;
    const h = project({ files: { '/app/setu.config.ts': config } });
    expect(await h.run(['auth', '--signed-values']), h.err.join('\n')).toBe(0);
    // A spread leaves the direct call's options unreadable, so the registration
    // is unconfirmed: one line names the file, never the starter's arm.
    const out = h.out.join('\n');
    expect(out).toContain(
      'Could not confirm signedValues in setu.config.ts; check the AuthPlugin registration.',
    );
    expect(out).not.toContain("the starter's auth option");
    expect(out).not.toContain('auth: {');
    expect(h.read('/app/setu.config.ts')).toBe(config);
  });

  it('names the rememberMaxAge key in the direct SessionPlugin call beside a starter, not its arm', async () => {
    const config = `import { createRestApp } from '@setu-ts/rest-starter';
import { SessionPlugin } from '@setu-ts/session-plugin';

const app = createRestApp({ logger: {} });
app.register(SessionPlugin({ maxAge: 3600 }));

export function createApp() {
  return app;
}
`;
    const h = project({ files: { '/app/setu.config.ts': config } });
    expect(await h.run(['session', '--remember', '86400']), h.err.join('\n')).toBe(0);
    // The arm is gated and unset, so the direct call decides: the key to add is
    // named inside that call, never as a new starter arm that would drop the
    // call's maxAge and register the plugin twice.
    const out = h.out.join('\n');
    expect(out).toContain(
      "Add rememberMaxAge: 86400 to the existing SessionPlugin call's options in setu.config.ts.",
    );
    expect(out).not.toContain('owns this plugin');
    expect(out).not.toContain('Its arm: session:');
    expect(h.read('/app/setu.config.ts')).toBe(config);
  });

  it('offers the remember lifetime in the prompt, and --yes leaves it unset', async () => {
    const asked: string[] = [];
    const ask: Prompter = {
      select: (question) => {
        asked.push(question);
        return Promise.resolve({ kind: 'answer', value: '604800' });
      },
    };
    const h = project({ ask });
    expect(await h.run(['session']), h.err.join('\n')).toBe(0);
    expect(asked).toContain('Choose the remember lifetime for session-plugin (seconds)');
    expect(h.read('/app/setu.config.ts')).toContain('SessionPlugin({ rememberMaxAge: 604800 })');
    const quiet = project({ ask: { select: () => Promise.reject(new Error('must not ask')) } });
    expect(await runAddCommand(parseArgs(['session', '--yes']), quiet.deps)).toBe(0);
    expect(quiet.read('/app/setu.config.ts')).not.toContain('rememberMaxAge');
  });

  it('records SIGNING_SECRET on the member and its operator file, independently of JWT_SECRET', async () => {
    const h = harness();
    // A generator that answers differently every call: a constant one would
    // draw a signing secret equal to the JWT secret the first run recorded.
    let calls = 0;
    const deps = {
      fs: h.fs,
      cwd: '/app',
      now: () => 0,
      log: (line: string) => h.out.push(line),
      error: (line: string) => h.err.push(line),
      secret: () => `${++calls}`.padStart(64, '1'),
    };
    expect(await runCli(['new', 'ws', '--workspace'], deps)).toBe(0);
    expect(
      await runCli(['g', 'app', 'api', '--template', 'rest', '--dir', '/app/ws'], deps),
      h.err.join('\n'),
    ).toBe(0);
    const member = { ...deps, cwd: '/app/ws/apps/api' };
    expect(await runCli(['add', 'auth'], member), h.err.join('\n')).toBe(0);
    const operator = '/app/ws/k8s/secrets/api/.env';
    expect(h.read(operator)).toContain('JWT_SECRET=');
    expect(h.read(operator)).not.toContain('SIGNING_SECRET=');
    // JWT_SECRET is already recorded here: SIGNING_SECRET must still land.
    expect(await runCli(['add', 'auth', '--signed-values'], member), h.err.join('\n')).toBe(0);
    expect(h.read(operator)).toContain('SIGNING_SECRET=');
    // The line names what was appended to the operator file, nothing more.
    expect(h.out).toContain('Operator secrets for api: SIGNING_SECRET (k8s/secrets/api/.env).');
    const manifest = JSON.parse(h.read('/app/ws/setu.workspace.json')) as {
      members: { name: string; generatedSecrets?: readonly string[] }[];
    };
    const api = manifest.members.find((entry) => entry.name === 'api')!;
    expect(api.generatedSecrets).toContain('JWT_SECRET');
    expect(api.generatedSecrets).toContain('SIGNING_SECRET');
    expect(h.read('/app/ws/apps/api/.env')).toContain('SIGNING_SECRET=');
  });

  it('does not claim the merge when a retargeted import map leaves the config alone', async () => {
    const config = withCall('AuthPlugin', 'auth-plugin', 'AuthPlugin({ jwt: {} })');
    const h = project({
      files: {
        // A `start` script keeps the runtime Node, so the dotenv file is planned
        // and both secrets usable: only the retargeted map withholds the edit.
        '/app/package.json': JSON.stringify({
          scripts: { start: 'tsx main.ts' },
          imports: { '@setu-ts/auth-plugin': './custom-auth.ts' },
        }),
        '/app/setu.config.ts': config,
        '/app/.env': `JWT_SECRET=${JWT}\n`,
      },
    });
    expect(await h.run(['auth', '--signed-values']), h.err.join('\n')).toBe(0);
    expect(h.read('/app/setu.config.ts')).toBe(config);
    expect(h.out.join('\n')).not.toContain('now passes signedValues');
    expect(h.out.join('\n')).not.toContain('was not merged');
  });

  it('names why a signedValues merge was refused, and the call to set', async () => {
    const line = '  signedValues: {} was not merged into the AuthPlugin call';
    const unconfirmed =
      '  Could not confirm signedValues in setu.config.ts; check the AuthPlugin registration.';
    const literal = project({
      files: {
        '/app/setu.config.ts': withCall('AuthPlugin', 'auth-plugin', 'AuthPlugin(options)'),
        '/app/.env': `JWT_SECRET=${JWT}\n`,
      },
    });
    expect(await literal.run(['auth', '--signed-values']), literal.err.join('\n')).toBe(0);
    expect(literal.read('/app/setu.config.ts')).toContain('AuthPlugin(options)');
    expect(literal.out.join('\n')).toContain(unconfirmed);
    expect(literal.out.join('\n')).not.toContain(line);
    expect(literal.read('/app/.env')).toContain('SIGNING_SECRET=');

    const conflicting = project({
      files: {
        '/app/setu.config.ts': withCall(
          'AuthPlugin',
          'auth-plugin',
          "AuthPlugin({ signedValues: { secret: 'mine' } })",
        ),
        '/app/.env': `JWT_SECRET=${JWT}\n`,
      },
    });
    expect(await conflicting.run(['auth', '--signed-values']), conflicting.err.join('\n')).toBe(0);
    expect(conflicting.read('/app/setu.config.ts')).toContain("signedValues: { secret: 'mine' }");
    // The application's own signedValues is the state the flag asks for: no refusal.
    expect(conflicting.out.join('\n')).not.toContain(line);

    const spread = project({
      files: {
        '/app/setu.config.ts': withCall(
          'AuthPlugin',
          'auth-plugin',
          'AuthPlugin({ ...shared, jwt: {} })',
        ),
        '/app/.env': `JWT_SECRET=${JWT}\n`,
      },
    });
    expect(await spread.run(['auth', '--signed-values']), spread.err.join('\n')).toBe(0);
    expect(spread.out.join('\n')).toContain(unconfirmed);
    expect(spread.out.join('\n')).not.toContain(line);

    // A literal the AST can prove free of the key keeps its named refusal: the
    // merge code cannot rewrite a trailing `as`, and the line says so.
    const asConst = project({
      files: {
        '/app/setu.config.ts': withCall(
          'AuthPlugin',
          'auth-plugin',
          'AuthPlugin({ jwt: {} } as const)',
        ),
        '/app/.env': `JWT_SECRET=${JWT}\n`,
      },
    });
    expect(await asConst.run(['auth', '--signed-values']), asConst.err.join('\n')).toBe(0);
    expect(asConst.out.join('\n')).toContain(
      `${line}: the CLI could not rewrite this call. Add signedValues: {} to the existing AuthPlugin call's options in setu.config.ts.`,
    );
    expect(asConst.out.join('\n')).not.toContain('Could not confirm signedValues');

    const shaped = project({
      files: {
        '/app/setu.config.ts': withCall(
          'AuthPlugin',
          'auth-plugin',
          'AuthPlugin({ jwt: {} }), AuthPlugin({ jwt: {} })',
        ),
        '/app/.env': `JWT_SECRET=${JWT}\n`,
      },
    });
    expect(await shaped.run(['auth', '--signed-values']), shaped.err.join('\n')).toBe(0);
    expect(shaped.out.join('\n')).toContain(unconfirmed);
    expect(shaped.out.join('\n')).not.toContain(
      'the configuration calls AuthPlugin more than once',
    );

    const starter = project({
      files: {
        '/app/setu.config.ts': `import { createFullStackAppFromConfig } from '@setu-ts/full-stack-starter';

export function createApp() {
  return createFullStackAppFromConfig({
    auth: { jwt: {}, signIn: { providers: [] }, apiKey: {} },
  });
}
`,
      },
    });
    expect(await starter.run(['auth', '--signed-values']), starter.err.join('\n')).toBe(0);
    // The arm's other keys stay: the key to add is named inside the arm, never a
    // whole replacement arm that would drop `signIn` and `apiKey`.
    expect(starter.out.join('\n')).toContain(
      `${line}: its starter owns the auth arm. Inside its existing auth arm, add: signedValues: {}`,
    );
    expect(starter.out.join('\n')).not.toContain('The call to set: auth:');
  });

  it('names the file when the starter options object cannot be read', async () => {
    const unconfirmed =
      '  Could not confirm signedValues in setu.config.ts; check the AuthPlugin registration.';
    const h = project({
      files: {
        '/app/setu.config.ts': `import { createFullStackAppFromConfig } from '@setu-ts/full-stack-starter';

export function createApp() {
  return createFullStackAppFromConfig({ ...shared });
}
`,
        '/app/.env': `JWT_SECRET=${JWT}\n`,
      },
    });
    expect(await h.run(['auth', '--signed-values']), h.err.join('\n')).toBe(0);
    expect(h.out.join('\n')).toContain(unconfirmed);
    expect(h.out.join('\n')).not.toContain('was not merged');
    expect(h.out.join('\n')).not.toContain("in the starter's auth option");
  });

  it('prints rememberMaxAge wherever the session registration is printed', async () => {
    const bare = harness({ '/app/package.json': '{}' });
    expect(await bare.run(['session', '--remember', '86400']), bare.err.join('\n')).toBe(0);
    expect(bare.out.join('\n')).toContain(
      'Register SessionPlugin({ rememberMaxAge: 86400 }) in setu.config.ts.',
    );
    const starter = project({
      files: {
        '/app/setu.config.ts': `import { createFullStackAppFromConfig } from '@setu-ts/full-stack-starter';

export function createApp() {
  return createFullStackAppFromConfig({
    session: {},
  });
}
`,
      },
    });
    expect(await starter.run(['session', '--remember', '86400']), starter.err.join('\n')).toBe(0);
    expect(starter.out.join('\n')).toContain('rememberMaxAge: 86400');
    expect(starter.read('/app/setu.config.ts')).toContain('session: {}');
  });

  it('reads the remember floor from a starter session arm, not the plugin default', async () => {
    const config = `import { createFullStackAppFromConfig } from '@setu-ts/full-stack-starter';

export function createApp() {
  return createFullStackAppFromConfig({
    session: { maxAge: 86400 },
  });
}
`;
    for (const seconds of ['8000', '3600']) {
      const h = project({ files: { '/app/setu.config.ts': config } });
      expect(await h.run(['session', '--remember', seconds])).toBe(1);
      expect(h.err.join('\n')).toContain('86400');
      expect(h.err.join('\n')).not.toContain('7200');
      expect(h.fs.projectWrites).toEqual([]);
    }
  });

  // The dispatcher refuses `--signed-values=yes`: test/unit/flags.test.ts covers every plain flag.
  it('takes --signed-values as a plain flag and still asks yes/no', async () => {
    const help = project();
    expect(await help.run(['--help'])).toBe(0);
    const text = help.out.join('\n');
    expect(text).not.toContain('--signed-values no|yes');
    expect(text).toContain('--signed-values ');
    const asked: string[] = [];
    const h = project({
      ask: {
        select: (question) => {
          asked.push(question);
          return Promise.resolve({ kind: 'answer', value: 'yes' });
        },
      },
    });
    expect(await h.run(['auth']), h.err.join('\n')).toBe(0);
    expect(asked).toContain('Choose the signed-values for auth-plugin');
    expect(h.read('/app/setu.config.ts')).toContain('signedValues: {}');
    expect(h.read('/app/.env')).toContain('SIGNING_SECRET=');
  });

  it('refuses a rotation entry that is short or equal to JWT_SECRET, naming its position', async () => {
    const short = project({
      files: { '/app/.env': `JWT_SECRET=${JWT}\nSIGNING_SECRET=${'s'.repeat(40)},short\n` },
    });
    expect(await short.run(['auth', '--signed-values']), short.err.join('\n')).toBe(0);
    expect(short.read('/app/setu.config.ts')).not.toContain('signedValues');
    const out = short.out.join('\n');
    expect(out).toContain('SIGNING_SECRET entry 1 in .env is shorter than 32 bytes');
    expect(out).not.toContain('=short');
    const equal = project({
      files: { '/app/.env': `JWT_SECRET=${JWT}\nSIGNING_SECRET=${'s'.repeat(40)},${JWT}\n` },
    });
    expect(await equal.run(['auth', '--signed-values']), equal.err.join('\n')).toBe(0);
    expect(equal.read('/app/setu.config.ts')).not.toContain('signedValues');
    expect(equal.out.join('\n')).toContain('SIGNING_SECRET entry 1 in .env equals JWT_SECRET');
  });
});

describe('add --dry-run reports what the real run writes (V13-156)', () => {
  const fresh = (): ReturnType<typeof harness> =>
    harness({
      '/app/package.json': JSON.stringify({
        name: 'svc',
        scripts: { start: 'tsx main.ts' },
        dependencies: {},
      }),
      '/app/setu.config.ts': FUNCTIONAL_CONFIG,
    });
  const planLines = (out: readonly string[]): readonly string[] =>
    out
      .filter((line) => /^(would (create|update)|created|updated|unchanged) /.test(line))
      // The dry run speaks in the future tense; the real run in the past one.
      .map((line) =>
        line.replace(/^would /, '').replace(/^(created|updated)/, (verb) => verb.slice(0, -1)),
      )
      .sort();

  it('classifies each planned file, then prints the guidance the real run would print', async () => {
    const h = fresh();
    expect(await h.run(['auth', '--dry-run']), h.err.join('\n')).toBe(0);
    const out = h.out.join('\n');
    // Classified, not one verb for every edit.
    expect(out).toContain('would create /app/.env');
    expect(out).toContain('would update /app/package.json');
    expect(out).not.toContain('unchanged /app');
    // The registration the plan writes is announced as a write, in the same
    // branch the real run announces it after writing: a dry run that printed
    // the manual `Register …` note here would have the reader register the
    // plugin a second time after the real run, and the kernel refuses a
    // duplicate plugin at boot.
    const planEnd =
      out.indexOf('unchanged') >= 0 ? out.indexOf('unchanged') : out.lastIndexOf('would');
    expect(out.slice(planEnd)).toContain(
      'would register AuthPlugin({ jwt: {}, rbac: { roles: {} } }) in setu.config.ts',
    );
    expect(out).not.toContain('Register AuthPlugin(');
    expect(out).not.toContain('Import { AuthPlugin }');
    expect(out).toContain('Next:');
    expect(out).toContain('npm install');
    expect(h.fs.projectWrites).toEqual([]);
  });

  it("the dry run's create/update set equals what the real run changes on disk", async () => {
    const dry = fresh();
    expect(await dry.run(['auth', '--dry-run']), dry.err.join('\n')).toBe(0);
    const planned = planLines(dry.out);
    const real = fresh();
    expect(await real.run(['auth']), real.err.join('\n')).toBe(0);
    const done = planLines(real.out);
    expect(planned).toEqual(done);
    // The plan names what changes on disk: each written path, classified
    // against the untouched starting tree (the dry run's, which wrote nothing).
    expect(dry.fs.projectWrites).toEqual([]);
    const onDisk = [...new Set(real.fs.projectWrites)]
      .map((path) => `${dry.fs.has(path) ? 'update' : 'create'} ${path}`)
      .sort();
    expect(onDisk.length).toBeGreaterThan(0);
    expect(planned.filter((line) => !line.startsWith('unchanged '))).toEqual(onDisk);
  });

  it('states a starter-arm write in the future tense and still prints the sign-in recipe', async () => {
    // The hand-copied dry chain dropped the full-stack recipe and its arm
    // wording, so a plan said nothing about the arm it would set.
    const h = harness();
    expect(
      await runNewCommand(parseArgs(['shop', '--template', 'full-stack', '--runtime', 'node']), {
        warnAboutAncestorManifest: () => {},
        secret: generateSecret,
        fs: h.fs,
        cwd: '/app',
        log: () => {},
        error: (line) => h.err.push(line),
      }),
    ).toBe(0);
    const writes = h.fs.projectWrites.length;
    expect(await h.run(['auth', '--dir', '/app/shop', '--dry-run']), h.err.join('\n')).toBe(0);
    const out = h.out.join('\n');
    expect(out).toContain('would wire auth in setu.config.ts');
    expect(out).toContain('The full-stack password sign-in recipe:');
    expect(h.fs.projectWrites).toHaveLength(writes);
  });

  it('promises no write for a file the planner leaves as it is', async () => {
    // The project already assigns the signing secret and lists the file, so
    // this run plans the dependency and the registration and nothing else: the
    // dotenv files must not appear as writes the run would not perform.
    const h = harness({
      '/app/package.json': JSON.stringify({
        name: 'svc',
        scripts: { start: 'tsx main.ts' },
        dependencies: {},
      }),
      '/app/setu.config.ts': FUNCTIONAL_CONFIG,
      '/app/.env': `JWT_SECRET=${'j'.repeat(64)}\n`,
      '/app/.env.example': 'JWT_SECRET=\n',
      '/app/.env.test': 'JWT_SECRET=mine\n',
      '/app/.gitignore': '.env\n',
    });
    expect(await h.run(['auth', '--dry-run']), h.err.join('\n')).toBe(0);
    const out = h.out.join('\n');
    expect(out).toContain('would update /app/package.json');
    expect(out).toContain('would update /app/setu.config.ts');
    for (const left of ['/app/.env', '/app/.env.example', '/app/.gitignore']) {
      expect(out).not.toContain(left);
    }
    expect(out).not.toContain('now registers');
    expect(h.fs.projectWrites).toEqual([]);
  });
});

describe('add --dry-run prints the backend guidance the real run prints (CODE 4)', () => {
  const fresh = (): ReturnType<typeof harness> =>
    harness({
      '/app/package.json': JSON.stringify({
        name: 'svc',
        scripts: { start: 'tsx main.ts' },
        dependencies: {},
      }),
      '/app/setu.config.ts': FUNCTIONAL_CONFIG,
    });

  /**
   * The registration the guidance names, with the tense wrapper removed: the
   * real run writes `setu.config.ts now registers X.`, the plan says
   * `would register X in setu.config.ts`.
   */
  const registration = (out: readonly string[], factory: string): string => {
    const line = out.find((entry) => entry.includes(`${factory}(`));
    expect(line, `${factory} guidance in ${out.join('\n')}`).toBeDefined();
    return line!
      .slice(line!.indexOf(`${factory}(`))
      .replace(/ in setu\.config\.ts$/, '')
      .replace(/\.$/, '');
  };

  it.each([
    [
      'database --type mongodb',
      ['database', '--type', 'mongodb'],
      'DatabasePlugin',
      "type: 'memory'",
      'mongodb',
    ],
    [
      'database --type drizzle',
      ['database', '--type', 'drizzle'],
      'DatabasePlugin',
      "type: 'memory'",
      'drizzle',
    ],
    [
      'vector-store --adapter qdrant',
      ['vector-store', '--adapter', 'qdrant'],
      'VectorStorePlugin',
      'MemoryVectorStore',
      'Qdrant',
    ],
  ] as const)(
    '%s plans the selected backend, never the memory default',
    async (_label, args, factory, memory, backend) => {
      // The hand-copied dry chain dropped the backend branches and fell through
      // to the manual note, which names the memory default: following it would
      // wire a store that loses data on restart. Both paths now print the same
      // registration, differing only in tense.
      const dry = fresh();
      expect(await dry.run([...args, '--dry-run']), dry.err.join('\n')).toBe(0);
      const real = fresh();
      expect(await real.run(args), real.err.join('\n')).toBe(0);
      // Each row's own backend, so two rows planning the same backend fail.
      expect(dry.out.join('\n')).toContain(backend);
      expect(registration(dry.out, factory)).toBe(registration(real.out, factory));
      expect(dry.out.join('\n')).not.toContain(memory);
    },
  );
});

describe('a seam barrel `add` writes into an existing project (V12-85)', () => {
  const JOB_MODULE = [
    "import type { IKernelApplication } from '@setu-ts/kernel';",
    '',
    '/** The processor a generated `report` job ships. */',
    'export function createReportJobProcessor(',
    '  app: IKernelApplication,',
    '): { readonly name: string } {',
    '  void app;',
    "  return { name: 'report' };",
    '}',
    '',
  ].join('\n');
  const planted = (h: ReturnType<typeof harness>, dir: string) =>
    h.fs.writeFile(`${dir}/src/jobs/report.job.ts`, new TextEncoder().encode(JOB_MODULE));

  it('renders the barrels it writes from the artifacts passed, never from an empty list', () => {
    const seam = addSeam('queue-plugin', new Set(['queue-plugin']), { job: ['report'] });
    expect(seam?.files.map((file) => file.path)).toEqual(['src/jobs/index.ts']);
    expect(seam?.files[0]?.contents).toBe(JOBS_SEAM.renderBarrel({ job: ['report'] }));
    expect(seam?.files[0]?.contents).toContain('createReportJobProcessor');
    // Without a scan the render is the scaffold's empty barrel, exactly as before.
    const empty = addSeam('queue-plugin', new Set(['queue-plugin']));
    expect(empty?.files[0]?.contents).toBe(JOBS_SEAM.renderBarrel({}));
  });

  it('add queue lists the job a standalone project already generated, and check stays clean', async () => {
    const h = harness();
    expect(
      await runNewCommand(parseArgs(['shop', '--template', 'rest', '--runtime', 'node']), {
        warnAboutAncestorManifest: () => {},
        secret: generateSecret,
        fs: h.fs,
        cwd: '/app',
        log: () => {},
        error: () => {},
      }),
    ).toBe(0);
    await planted(h, '/app/shop');
    expect(await h.run(['queue', '--dir', '/app/shop']), h.err.join('\n')).toBe(0);
    const barrel = h.read('/app/shop/src/jobs/index.ts');
    expect(barrel).toContain("import { createReportJobProcessor } from './report.job.ts';");
    expect(barrel).toContain('= [createReportJobProcessor];');
    const diagnosis = await diagnoseProject(h.fs, '/app/shop', new Set(['queue-plugin']));
    expect(
      diagnosis.findings.map((finding) => `${findingId(finding)} ${findingPath(finding)}`),
    ).not.toContain('setu.E003 src/jobs/index.ts');
  });

  it('add queue lists the job a workspace member already generated', async () => {
    const h = harness();
    const cli = (args: readonly string[]) =>
      runCli(args, {
        fs: h.fs,
        cwd: '/app',
        now: () => 0,
        log: (message) => h.out.push(message),
        error: (message) => h.err.push(message),
      });
    expect(await cli(['new', 'ws', '--workspace', '--runtime', 'node'])).toBe(0);
    expect(await cli(['g', 'app', 'api', '--dir', '/app/ws'])).toBe(0);
    await planted(h, '/app/ws/apps/api');
    h.out.length = 0;
    expect(await h.run(['queue', '--dir', '/app/ws/apps/api']), h.err.join('\n')).toBe(0);
    const barrel = h.read('/app/ws/apps/api/src/jobs/index.ts');
    expect(barrel).toContain('createReportJobProcessor');
    const diagnosis = await diagnoseProject(h.fs, '/app/ws/apps/api', new Set(['queue-plugin']));
    expect(
      diagnosis.findings.map((finding) => `${findingId(finding)} ${findingPath(finding)}`),
    ).not.toContain('setu.E003 src/jobs/index.ts');
  });

  it('add queue lists the job a full-stack host already generated', async () => {
    const h = harness();
    expect(
      await runNewCommand(parseArgs(['shop', '--template', 'full-stack', '--runtime', 'node']), {
        warnAboutAncestorManifest: () => {},
        secret: generateSecret,
        fs: h.fs,
        cwd: '/app',
        log: () => {},
        error: () => {},
      }),
    ).toBe(0);
    await planted(h, '/app/shop');
    expect(await h.run(['queue', '--dir', '/app/shop']), h.err.join('\n')).toBe(0);
    const barrel = h.read('/app/shop/src/jobs/index.ts');
    expect(barrel).toContain('createReportJobProcessor');
    const diagnosis = await diagnoseProject(h.fs, '/app/shop', new Set(['full-stack-starter']));
    expect(
      diagnosis.findings.map((finding) => `${findingId(finding)} ${findingPath(finding)}`),
    ).not.toContain('setu.E003 src/jobs/index.ts');
  });

  it('degrades the scan to an empty list when one family refuses a duplicate base name', async () => {
    const h = harness({
      '/app/setu.config.ts': 'export function createApp() {}\n',
    });
    await planted(h, '/app');
    // The scanner's contract refuses two files of one family with one base
    // name; the walk's entries come from the filesystem, so the fake lists the
    // same file twice to drive that refusal directly.
    const duplicated = {
      ...h.fs,
      readdir: (path: string) =>
        path === '/app/src/jobs'
          ? Promise.resolve(['report.job.ts', 'report.job.ts'])
          : h.fs.readdir(path),
    };
    expect(
      await scannedSeamArtifacts(duplicated, '/app', 'queue-plugin', new Set(['queue-plugin'])),
    ).toEqual({});
    // A provider that consumes no seam scans nothing and answers empty.
    expect(
      await scannedSeamArtifacts(duplicated, '/app', 'auth-plugin', new Set(['auth-plugin'])),
    ).toEqual({});
  });
});

describe('dotenv guidance for provider setup', () => {
  const notice = 'The CLI cannot tell which dotenv file setu.config.ts loads.';
  const drizzle = ['database', '--type', 'drizzle', '--dialect', 'sqlite'];
  const prisma = ['database', '--type', 'prisma'];
  const smtp = ['mail', '--provider', 'smtp'];
  const drizzlePath = '/app/drizzle.config.ts';
  const setup = (path: string): ReturnType<typeof harness> =>
    harness({
      '/app/package.json': '{}',
      '/app/.env': 'EXISTING=value\n',
      '/app/setu.config.ts':
        "import { createRestApp } from '@setu-ts/rest-starter';\n" +
        `export function createApp() { return createRestApp({ config: { envFilePath: ${path} } }); }\n`,
    });

  // Every `add` arm that writes a variable outside the broker and secret paths.
  const ARMS = [
    [['mail', '--provider', 'log'], 'MAIL_FROM where the app reads it'],
    [['mail', '--provider', 'ses'], 'MAIL_FROM where the app reads it'],
    [smtp, 'SMTP_HOST, SMTP_PORT and MAIL_FROM where the app reads them'],
    [['mail', '--provider', 'sendgrid'], 'SENDGRID_API_KEY and MAIL_FROM where the app reads them'],
    [['vector-store', '--adapter', 'pgvector'], 'PGVECTOR_URL where the app reads it'],
    [['vector-store', '--adapter', 'qdrant'], 'QDRANT_URL where the app reads it'],
  ] as const;
  const REASONS = [
    ['process.env.ENV_FILE', 'The CLI cannot tell which dotenv file setu.config.ts loads'],
    ["'.env.test'", 'setu.config.ts loads no dotenv file but .env.test, which is for tests'],
  ] as const;

  it.each(ARMS)('names the variables %j did not write', async (args, sentence) => {
    for (const [path, reason] of REASONS)
      for (const extra of [[], ['--dry-run']]) {
        const h = setup(path);
        expect(await h.run([...args, ...extra]), h.err.join('\n')).toBe(0);
        expect(h.out.filter((line) => line.includes('loads no dotenv file but'))).toHaveLength(
          path === "'.env.test'" ? 1 : 0,
        );
        expect(h.out).toContain(`  ${reason}; set ${sentence}.`);
        expect(h.read('/app/.env')).toBe('EXISTING=value\n');
      }
    const known = setup("'.env'");
    expect(await known.run([...args]), known.err.join('\n')).toBe(0);
    expect(known.read('/app/.env')).not.toBe('EXISTING=value\n');
    expect(known.out.join('\n')).not.toMatch(/cannot tell which|loads no dotenv file/);
  });

  it.each([
    ['drizzle.config.ts', drizzle, false],
    ['drizzle.config.ts', drizzle, true],
    ['prisma.config.ts', prisma, false],
    ['prisma.config.ts', prisma, true],
  ] as const)(
    'reports the dotenv default of %s for %j with dry run %s',
    async (name, command, dryRun) => {
      const h = setup('process.env.ENV_FILE');
      expect(await h.run([...command, ...(dryRun ? ['--dry-run'] : [])]), h.err.join('\n')).toBe(0);
      expect(h.out.filter((line) => line.includes(notice))).toEqual([
        `  ${notice} ${name} ${dryRun ? 'would load' : 'loads'} .env. Change it if the application loads another file.`,
      ]);
      if (dryRun) {
        expect(h.out.join('\n')).toContain(`would create /app/${name}`);
        expect(h.fs.has(`/app/${name}`)).toBe(false);
      } else {
        // The order `process.loadEnvFile` needs: a value already set stays.
        expect(h.read(`/app/${name}`)).toMatch(
          /for \(const file of \[['"]\.env\.local['"], ['"]\.env['"]\]\)/,
        );
        h.out.length = 0;
        expect(await h.run([...command]), h.err.join('\n')).toBe(0);
        expect(h.out.join('\n')).toContain(`left ${name} unchanged`);
        expect(h.out.join('\n')).not.toContain(notice);
      }
    },
  );

  it('writes the SMTP variables and the Drizzle file for a known path without guidance', async () => {
    const h = setup("'.env'");
    expect(await h.run(smtp), h.err.join('\n')).toBe(0);
    expect(h.read('/app/.env')).toMatch(/^SMTP_HOST=/m);
    expect(h.read('/app/.env')).toMatch(/^SMTP_PORT=/m);
    expect(await h.run(drizzle), h.err.join('\n')).toBe(0);
    expect(h.read(drizzlePath)).toContain('process.loadEnvFile(file)');
    expect(h.out.join('\n')).not.toContain(notice);
  });
});
