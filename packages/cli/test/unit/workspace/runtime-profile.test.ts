import { tempDir } from '../../../../../test/node-helpers.ts';
import { rm, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { transformSync } from 'esbuild';
import { describe, expect, it } from 'vitest';
import { createFakeFs } from '../../fixtures/fake-fs.ts';
import type { WorkspaceRuntimeProfile } from '../../../src/workspace/runtime-profile.ts';
import {
  detectProjectRuntime,
  isWorkspaceRuntime,
  stringLiteral,
  WORKSPACE_RUNTIMES,
  workspaceProfile,
} from '../../../src/workspace/runtime-profile.ts';
import { RuntimeMarkerUnreadableError } from '../../../src/utils/runtime-detector.ts';
import { workspaceRootFiles } from '../../../src/workspace/root-files.ts';
import { renderReleaseAgeNpmrc } from '../../../src/templates/root-settings.ts';
import { libraryFiles } from '../../../src/workspace/library.ts';
import { renderDiscoveryModule } from '../../../src/workspace/discovery-module.ts';
import { DOCKERFILE, workspaceContainerFiles } from '../../../src/workspace/compose.ts';
import { renderConnection, brokerSpec } from '../../../src/workspace/transport.ts';
import { WORKSPACE_VERSION } from '../../../src/workspace/manifest.ts';
import { deriveNames } from '../../../src/utils/names.ts';

describe('the workspace runtime profiles', () => {
  it('hosts a workspace on deno, node and bun', () => {
    expect(WORKSPACE_RUNTIMES).toEqual(['deno', 'node', 'bun']);
    for (const runtime of WORKSPACE_RUNTIMES) expect(isWorkspaceRuntime(runtime)).toBe(true);
  });

  // Not a missing profile — a topology difference. Each Worker is its own deploy
  // unit with its own wrangler.toml, so several are several deployments.
  it('does not host one on Cloudflare Workers', () => {
    expect(isWorkspaceRuntime('cloudflare-workers')).toBe(false);
  });

  // Measured: `bun install` reads npm `workspaces` from package.json, so there are
  // two root shapes rather than three.
  it('gives node and bun the same manifest shape', () => {
    expect(workspaceProfile('deno').manifestKind).toBe('deno');
    expect(workspaceProfile('node').manifestKind).toBe('npm');
    expect(workspaceProfile('bun').manifestKind).toBe('npm');
    expect(workspaceProfile('bun').globKey).toBe(workspaceProfile('node').globKey);
  });

  // …but not the same commands, and that is the whole reason Bun is its own
  // profile rather than an alias.
  it('gives each runtime its own toolchain commands', () => {
    const commands = WORKSPACE_RUNTIMES.map((runtime) => {
      const profile = workspaceProfile(runtime);
      return `${profile.install}|${profile.runAll}|${profile.lockfile}`;
    });
    expect(new Set(commands).size).toBe(WORKSPACE_RUNTIMES.length);
  });

  // The reason `runScript` exists rather than a branch on `manifestKind`: Bun
  // shares npm's manifest shape and none of its commands, so a next step derived
  // from the shape told a Bun developer to run `npm start` immediately after
  // telling them to run `bun install`.
  it('runs a named script with its own toolchain, Bun included', () => {
    expect(workspaceProfile('deno').runScript('start')).toBe('deno task start');
    expect(workspaceProfile('node').runScript('start')).toBe('npm run start');
    expect(workspaceProfile('bun').runScript('start')).toBe('bun run start');
    expect(workspaceProfile('bun').runScript('dev')).not.toContain('npm');
  });

  // The one form every runtime renders: Deno 2.8+ type-checks `process` (its
  // Node types are built in), so the Node form is the portable one and a
  // generated file is byte-identical across the three toolchains.
  it('renders one environment read on every runtime', () => {
    const renderers: readonly ((profile: WorkspaceRuntimeProfile) => string)[] = [
      (profile) => profile.envRead('REDIS_URL', 'redis://127.0.0.1:6379'),
      (profile) => profile.envConditionalSpread('ADMIN_URL', 'adminUrl'),
      (profile) => profile.envGet('SETU_DISCOVERY'),
    ];
    for (const render of renderers) {
      const rendered = WORKSPACE_RUNTIMES.map((runtime) => render(workspaceProfile(runtime)));
      expect(new Set(rendered).size, rendered.join('\n')).toBe(1);
    }
    // …and the one form is the process one: a guard against the three agreeing
    // on some other string.
    const deno = workspaceProfile('deno');
    expect(renderers[0]!(deno)).toContain('process.env.REDIS_URL');
    expect(renderers[1]!(deno)).toContain('...(process.env.ADMIN_URL');
    expect(renderers[2]!(deno)).toBe('process.env.SETU_DISCOVERY');
  });

  it('spreads an environment option only when its value is non-empty', () => {
    for (const runtime of WORKSPACE_RUNTIMES) {
      const spread = workspaceProfile(runtime).envConditionalSpread('ADMIN_URL', 'adminUrl');
      const read = 'process.env.ADMIN_URL';
      expect(spread).toContain(`...(${read}\n`);
      expect(spread).not.toContain(' !== ');
      expect(spread).toContain('adminUrl:');
      // Evaluated, not just matched: unset and empty omit the key, a value sets it.
      for (const [value, expected] of [
        [undefined, {}],
        ['', {}],
        ['https://admin.example', { adminUrl: 'https://admin.example' }],
      ] as const) {
        const env: Record<string, string | undefined> = { ADMIN_URL: value };
        // The spread is TypeScript source: transpiled first.
        const js = transformSync(`({ ${spread} })`, { loader: 'ts' }).code;
        const result: unknown = runInNewContext(js, {
          process: { env },
        });
        // Entries, not JSON: a key set to `undefined` must count as present.
        expect(Object.entries(result as object), `${runtime} ${String(value)}`).toEqual(
          Object.entries(expected),
        );
      }
    }
  });
});

describe('detectProjectRuntime', () => {
  it('reads a Deno project from its manifest', async () => {
    const fs = createFakeFs({ '/p/deno.json': '{}' });
    expect(await detectProjectRuntime(fs, '/p')).toBe('deno');
  });

  // The manifest is identical for both, so the LOCKFILE is what tells them apart.
  it('tells node and bun apart by the lockfile', async () => {
    const node = createFakeFs({ '/p/package.json': '{}', '/p/package-lock.json': '{}' });
    expect(await detectProjectRuntime(node, '/p')).toBe('node');
    const bun = createFakeFs({ '/p/package.json': '{}', '/p/bun.lock': '' });
    expect(await detectProjectRuntime(bun, '/p')).toBe('bun');
  });

  it.each([
    ['bun main.ts', 'bun'],
    ['NODE_ENV=production PORT=1 bun run main.ts', 'bun'],
    ['node dist/main.js', 'node'],
    [42, 'node'],
  ])('reads an uninstalled project’s start command %j as %s', async (start, runtime) => {
    const manifest = JSON.stringify({ scripts: { start } });
    expect(await detectProjectRuntime(createFakeFs({ '/p/package.json': manifest }), '/p')).toBe(
      runtime,
    );
    // An adoption stopped after the manifest moved reads the member's.
    const moved = createFakeFs({ '/p/apps/svc/package.json': manifest });
    expect(await detectProjectRuntime(moved, '/p', '/p/apps/svc')).toBe(runtime);
  });

  // A project that has never been installed still has to convert, and npm's root
  // shape is what Bun reads too — so the workspace works either way.
  it('defaults an uninstalled npm project to node', async () => {
    const fs = createFakeFs({ '/p/package.json': '{}' });
    expect(await detectProjectRuntime(fs, '/p')).toBe('node');
  });

  it('defaults a directory with neither manifest to node', async () => {
    expect(await detectProjectRuntime(createFakeFs({}), '/p')).toBe('node');
  });

  // Only a missing lockfile means "absent". A refusal carries the path, and the
  // original errno as `cause`, so the command can print `<path> (<code>)` like
  // every other inspection refusal instead of a sentence nobody can grep.
  it('refuses an unreadable lockfile and keeps the original error', async () => {
    const fs = createFakeFs({ '/p/package.json': '{}' });
    const cause = Object.assign(new Error("EACCES: permission denied, stat '/p/bun.lock'"), {
      code: 'EACCES',
      path: '/p/bun.lock',
    });
    const stat = fs.stat.bind(fs);
    fs.stat = (probe) => (probe === '/p/bun.lock' ? Promise.reject(cause) : stat(probe));

    const failure = await detectProjectRuntime(fs, '/p').catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(RuntimeMarkerUnreadableError);
    expect(failure).toMatchObject({ path: '/p/bun.lock', cause });
  });
});

describe('what an npm workspace renders', () => {
  const NODE = workspaceProfile('node');
  const HTTP = brokerSpec('memory');

  /**
   * Reads one generated root file.
   *
   * @param path - Its path
   * @returns The contents, or an empty string
   */
  function rootFile(path: string): string {
    return (
      workspaceRootFiles('acme', 3000, HTTP, NODE).find((file) => file.path === path)?.contents ??
      ''
    );
  }

  it('declares members in package.json, not deno.json', () => {
    const manifest = JSON.parse(rootFile('package.json')) as {
      workspaces?: string[];
      private?: boolean;
      scripts?: Record<string, string>;
    };
    // npm matches globs as written; the `./` Deno takes would match nothing.
    expect(manifest.workspaces).toEqual(['apps/*', 'libs/*']);
    // npm refuses to treat a manifest as a workspace root without it.
    expect(manifest.private).toBe(true);
    expect(manifest.scripts?.['dev']).toBe(NODE.runAll);
    expect(rootFile('deno.json')).toBe('');
  });

  // The framework installs from npm under its own names, so the root carries no
  // registry mapping (before 0.9 it mapped the @jsr scope). The `.npmrc` the
  // root DOES write is the dependency-age cooldown the scaffolds emit — never a
  // registry override.
  it('writes no registry mapping at the root', () => {
    expect(rootFile('.npmrc')).toBe(renderReleaseAgeNpmrc());
    expect(rootFile('.npmrc')).not.toContain('registry');
  });

  // Bun installs into each member too, so an ignore naming only the root would
  // commit them.
  it('ignores node_modules in both places', () => {
    const ignore = rootFile('.gitignore');
    expect(ignore).toContain('node_modules/');
    expect(ignore).toContain('apps/*/node_modules/');
    // Both profiles ignore React Router's typegen directory (V9-11).
    expect(ignore).toContain('.react-router/');
    // Both profiles ignore each member's dotenv file, keeping the example (V9-39).
    expect(ignore).toContain('.env\n');
    expect(ignore).toContain('.env.*');
    expect(ignore).toContain('!.env.example');
  });

  it('records the runtime, so every later command reads it back', () => {
    const manifest = JSON.parse(rootFile('setu.workspace.json')) as { runtime?: string };
    expect(manifest.runtime).toBe('node');
  });

  // The generated module is emitted into a Node member, where `Deno` does not
  // exist — this was the single largest blocker to npm workspaces.
  it('reads sibling hosts through process.env', () => {
    const module = renderDiscoveryModule(
      { name: 'orders', port: 3000 },
      [
        { name: 'orders', port: 3000 },
        { name: 'billing', port: 3001 },
      ],
      NODE,
    );
    expect(module).toContain('process.env.BILLING_HOST');
    expect(module).not.toContain('Deno.env');
  });

  it('reads a transport connection through process.env too', () => {
    const redis = brokerSpec('redis').connection;
    expect(renderConnection(redis!, NODE)).toContain('process.env.REDIS_URL');
    expect(renderConnection(redis!, NODE)).not.toContain('Deno.env');
  });

  // A library carrying a deno.json inside an npm workspace is invisible to every
  // member that would import it.
  it('gives a library the manifest its workspace can resolve', () => {
    const files = libraryFiles('acme', deriveNames('shared'), NODE);
    const paths = files.map((file) => file.path);
    expect(paths).toContain('libs/shared/package.json');
    expect(paths).not.toContain('libs/shared/deno.json');

    const manifest = JSON.parse(
      files.find((file) => file.path === 'libs/shared/package.json')?.contents ?? '{}',
    ) as { name?: string; exports?: unknown; main?: string };
    expect(manifest.name).toBe('@acme/shared');
    expect(manifest.exports).toEqual({ '.': './src/index.ts' });
    expect(manifest.main).toBe('./src/index.ts');
  });

  // …and a test it can actually run: `@std/testing` in a Node library would need a
  // JSR dependency nothing else there uses.
  it('gives a library its own toolchain test runner', () => {
    const test =
      libraryFiles('acme', deriveNames('shared'), NODE).find((file) =>
        file.path.endsWith('.test.ts'),
      )?.contents ?? '';
    expect(test).toContain(`from 'node:test'`);
    expect(test).not.toContain('@std/testing');
  });

  it('builds members on a Node base image, installing from the root', () => {
    const dockerfile =
      workspaceContainerFiles(
        {
          version: WORKSPACE_VERSION,
          name: 'ws',
          runtime: 'node',
          basePort: 3000,
          broker: 'memory',
          members: [{ name: 'orders', port: 3000 }],
        },
        HTTP,
        NODE,
      ).find((file) => file.path === DOCKERFILE)?.contents ?? '';

    expect(dockerfile).toContain('FROM node:');
    expect(dockerfile).not.toContain('denoland/deno');
    // The install runs at the ROOT, because both npm and Bun resolve a member's
    // dependencies through the root manifest and lockfile.
    expect(dockerfile).toContain('npm ci');
    expect(dockerfile).toContain('COPY package.json');
    // No registry mapping is copied: the framework installs from npm. (A private
    // registry's .npmrc reaches the install only as the M120b build secret.)
    expect(dockerfile).not.toMatch(/^COPY[^\n]*\.npmrc/m);
    // Shared libraries BEFORE the install, not after: a member that depends on one
    // is linked by the install itself, so a library arriving later is a dependency
    // the install could not resolve.
    expect(dockerfile.indexOf('COPY lib[s]')).toBeGreaterThan(-1);
    expect(dockerfile.indexOf('COPY lib[s]')).toBeLessThan(dockerfile.indexOf('npm ci'));
    // Numeric for the same reason every other image here is.
    expect(dockerfile).toMatch(/^USER \d+:\d+$/m);
  });
});

// Bun shares npm's ROOT shape but not its commands, its lockfile, its install
// layout, its base image or its test runner — so every one of those is rendered
// here rather than assumed to follow from the shared manifest kind.
describe('what a Bun workspace renders differently', () => {
  const BUN = workspaceProfile('bun');
  const HTTP = brokerSpec('memory');

  it('keeps npm root shape while changing every command', () => {
    const root =
      workspaceRootFiles('acme', 3000, HTTP, BUN).find((file) => file.path === 'package.json')
        ?.contents ?? '';
    const manifest = JSON.parse(root) as {
      workspaces?: string[];
      scripts?: Record<string, string>;
    };
    expect(manifest.workspaces).toEqual(['apps/*', 'libs/*']);
    expect(manifest.scripts?.['dev']).toBe('bun scripts/dev.mjs');
    expect(manifest.scripts?.['dev']).not.toContain('npm');
  });

  it('builds on the Bun image and installs with Bun', () => {
    const dockerfile =
      workspaceContainerFiles(
        {
          version: WORKSPACE_VERSION,
          name: 'ws',
          runtime: 'bun',
          basePort: 3000,
          broker: 'memory',
          members: [{ name: 'orders', port: 3000 }],
        },
        HTTP,
        BUN,
      ).find((file) => file.path === DOCKERFILE)?.contents ?? '';

    expect(dockerfile).toContain('FROM oven/bun');
    expect(dockerfile).toContain('bun install');
    // Bun's own lockfile, so the copy that seeds the install layer finds one.
    expect(dockerfile).toContain(BUN.lockfile);
    expect(dockerfile).toContain('CMD ["bun", "run", "main.ts"]');
    expect(dockerfile).not.toContain('tsx');
  });

  it('gives a Bun library Bun types and Bun test', () => {
    const files = libraryFiles('acme', deriveNames('shared'), BUN);
    const manifest = JSON.parse(
      files.find((file) => file.path === 'libs/shared/package.json')?.contents ?? '{}',
    ) as { scripts?: Record<string, string>; devDependencies?: Record<string, string> };
    expect(manifest.scripts?.['test']).toBe('bun test');
    expect(manifest.devDependencies?.['@types/bun']).toBeDefined();
    expect(manifest.devDependencies?.['tsx']).toBeUndefined();
  });

  // Every profile's own renderers, so none is declared and left unread — including
  // the Workers entry, which exists only to keep the lookup total.
  it('renders a glob and an environment read for every profile', () => {
    for (const runtime of ['deno', 'node', 'bun', 'cloudflare-workers'] as const) {
      const profile = workspaceProfile(runtime);
      expect(profile.memberGlob('apps')).toContain('apps/');
      expect(profile.envRead('X', 'd')).toContain('X');
      expect(profile.runScript('start')).toContain('start');
      expect(profile.rootManifestFile.endsWith('.json')).toBe(true);
    }
  });
});

// OBS-1 (M99e audit round 3): the connection fallback reaches generated source
// from `--transport-url` and from an editable workspace manifest. It used to be
// wrapped in quotes raw, so `redis://h:1'+(globalThis.PWNED='yes')+'` closed the
// literal and ran as code in every member. Each case is rendered through the
// REAL profile and IMPORTED as a module, so the assertion is what the literal
// evaluates to, not what it looks like.
describe('a connection fallback is rendered as a literal, never as code', () => {
  const PAYLOADS: readonly string[] = [
    "redis://h:1'+(globalThis.PWNED='yes')+'",
    'redis://h:1"+(globalThis.PWNED="yes")+"',
    'amqp://a\'b"c@h:5672',
    'nats://h:4222\\',
    "kafka\\'+(globalThis.PWNED='yes')+'",
    '${globalThis.PWNED="yes"}',
    'redis://h:1\n/*',
  ];

  async function evaluate(expression: string): Promise<unknown> {
    const source =
      'const process = { env: {} as Record<string, string | undefined> };\n' +
      `export const value = ${expression};\n`;
    const directory = await tempDir();
    const path = `${directory}/profile.ts`;
    await writeFile(path, source);
    const module = await import(/* @vite-ignore */ pathToFileURL(path).href);
    await rm(directory, { recursive: true });
    return module.value;
  }

  for (const runtime of WORKSPACE_RUNTIMES) {
    for (const payload of PAYLOADS) {
      it(`${runtime}: ${JSON.stringify(payload)} evaluates to itself`, async () => {
        const expression = workspaceProfile(runtime).envRead('BROKER_URL', payload);
        expect(await evaluate(expression)).toBe(payload);
        expect(Reflect.get(globalThis, 'PWNED')).toBeUndefined();
      });
    }
  }

  // The read sits on ONE line — the form Prettier keeps on npm targets and
  // `deno fmt` keeps on Deno alike, so the files on disk are byte-identical
  // across the toolchains — and keeps the wrapped form `deno fmt` itself prints
  // for an overflowing chain only when the one-line form cannot sit on the
  // tightest generated line (the Service Bus emulator connection).
  it('renders an ordinary value on one line, wrapping only what cannot fit', () => {
    for (const runtime of WORKSPACE_RUNTIMES) {
      const profile = workspaceProfile(runtime);
      expect(profile.envRead('REDIS_URL', 'redis://127.0.0.1:6379'), runtime).toBe(
        "process.env.REDIS_URL || 'redis://127.0.0.1:6379'",
      );
      const long = profile.envRead('SERVICE_BUS_CONNECTION_STRING', 'x'.repeat(120));
      expect(long, runtime).toBe(
        "process.env.SERVICE_BUS_CONNECTION_STRING ||\n          '" + 'x'.repeat(120) + "'",
      );
    }
  });

  // The quote choice deno fmt keeps under the generated projects' singleQuote
  // setting (checked with `deno fmt --single-quote --check`), so a generated
  // file still formats clean.
  it('picks the quote style deno fmt keeps', () => {
    expect(stringLiteral('plain')).toBe("'plain'");
    expect(stringLiteral("it's")).toBe(`"it's"`);
    expect(stringLiteral('say "hi"')).toBe(`'say "hi"'`);
    expect(stringLiteral(`both ' and "`)).toBe(`'both \\' and "'`);
  });
});
