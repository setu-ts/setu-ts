import { runCli } from '../../src/cli.ts';
import { cliInvocation } from '../../src/templates/project-files.ts';
import { describe, expect, it } from 'vitest';
import { createFakeFs, createRecorder, type FakeFs } from '../fixtures/fake-fs.ts';
import { parseArgs } from '../../src/args.ts';
import { runNewCommand } from '../../src/commands/new.ts';
import { VERSION } from '../../src/version.ts';
import { createTerminalPrompter } from '../../src/prompt.ts';
import { listTemplates } from '../../src/templates/registry.ts';
import { NODE_START_BUILD_CHECK } from '../../src/templates/project-files.ts';
import { detectTargetRuntime } from '../../src/utils/runtime-detector.ts';
import type { PortProbe } from '../../src/workspace/port-probe.ts';
import { runExampleNew } from '../../src/examples/new.ts';
import { newTargetRefusal } from '../../src/utils/new-target.ts';

it('X93-8 new defers missing cards until the first install', async () => {
  const h = harness();
  expect(await h.run(['fresh', '--template', 'rest', '--runtime', 'node', '--agents'])).toBe(0);
  expect(h.err.lines).toEqual([
    `agent cards resolve after \`npm install\`; then run \`${cliInvocation('node')} agents --check --strict\``,
  ]);
});

describe('Node standalone devtool scaffold', () => {
  it('writes the development entry, script and development-only pin with exact dry-run parity', async () => {
    const dry = harness();
    const real = harness();
    expect(await dry.run(['shop', '--devtool', '--dry-run'])).toBe(0);
    expect(dry.fs.writes).toEqual([]);
    expect(await real.run(['shop', '--devtool']), real.err.text()).toBe(0);
    const manifest = JSON.parse(real.fs.read('/work/shop/package.json'));
    expect(manifest.scripts.dev).toBe(
      'tsx --import ./instrumentation.mjs --env-file-if-exists=.env --env-file-if-exists=.env.local main.dev.ts',
    );
    expect(manifest.scripts.check).toBe('tsc --noEmit && setu check');
    expect(manifest.devDependencies['@setu-ts/diagnostics-plugin']).toBe(`^${VERSION}`);
    expect(manifest.dependencies['@setu-ts/diagnostics-plugin']).toBeUndefined();
    expect(real.fs.read('/work/shop/main.dev.ts')).toContain(
      "delete process.env['SETU_DEVTOOL_SESSION_KEY'];",
    );
    // The runnable next step needs no credentials; `dev` is named as the launcher's.
    expect(real.out.text()).toContain('npm install && npm run start:dev');
    expect(real.out.text()).toContain(
      'With the devtool, the launcher runs `npm run dev` and supplies the session credentials',
    );
    const planned = dry.out.lines
      .filter((line) => line.startsWith('would create '))
      .map((line) => line.slice('would create '.length));
    expect(planned.sort()).toEqual([...real.fs.projectWrites].sort());
  });
});

interface Harness {
  readonly fs: FakeFs;
  readonly out: ReturnType<typeof createRecorder>;
  readonly err: ReturnType<typeof createRecorder>;
  run(argv: readonly string[]): Promise<number>;
  dispatch(argv: readonly string[]): Promise<number>;
}

function harness(seed: Readonly<Record<string, string>> = {}, portAvailable?: PortProbe): Harness {
  const fs = createFakeFs(seed);
  const out = createRecorder();
  const err = createRecorder();
  return {
    fs,
    out,
    err,
    dispatch: (argv) =>
      runCli(['new', ...argv], { fs, cwd: '/work', now: () => 0, log: out.sink, error: err.sink }),
    run: (argv) =>
      runNewCommand(parseArgs(argv), {
        warnAboutAncestorManifest: () => {},
        secret: () => 'a'.repeat(64),
        fs,
        cwd: '/work',
        log: out.sink,
        error: err.sink,
        ...(portAvailable === undefined ? {} : { portAvailable }),
      }),
  };
}

describe('new target validation', () => {
  it.each([false, true])(
    'V13-161 refuses a file target through the example path, direct %s',
    async (direct) => {
      const fs = createFakeFs({ '/work/app': 'owned file' });
      const err = createRecorder();
      const deps = {
        warnAboutAncestorManifest: () => {},
        fs,
        cwd: '/work',
        secret: () => 'a'.repeat(64),
        log: () => {},
        error: err.sink,
        fetch: (() => {
          throw new Error('must not fetch');
        }) as typeof fetch,
      };
      const args = parseArgs(direct ? ['--example', 'rest-api'] : ['app', '--example', 'rest-api']);
      expect(await (direct ? runExampleNew('app', args, deps) : runNewCommand(args, deps))).toBe(1);
      expect(err.lines).toEqual(['Cannot create /work/app: /work/app is a file, not a directory.']);
      expect(fs.read('/work/app')).toBe('owned file');
      expect(fs.writes).toEqual([]);
    },
  );
  it.each([false, true])(
    'keeps the collision guard after target inspection, example %s',
    async (example) => {
      const fs = createFakeFs({ '/work/app/README.md': 'mine' });
      const err = createRecorder();
      expect(
        await runNewCommand(parseArgs(['app', ...(example ? ['--example', 'rest-api'] : [])]), {
          warnAboutAncestorManifest: () => {},
          fs: { ...fs, readdir: () => Promise.resolve([]) },
          cwd: '/work',
          secret: () => 'a'.repeat(64),
          log: () => {},
          error: err.sink,
        }),
      ).toBe(1);
      expect(err.text()).toContain('Refusing to overwrite existing files:');
      expect(fs.read('/work/app/README.md')).toBe('mine');
      expect(fs.writes).toEqual([]);
    },
  );

  it.each([false, true])(
    'reports an example inspection failure without fetching, dry %s',
    async (dry) => {
      for (const late of [false, true]) {
        const fs = createFakeFs();
        const err = createRecorder();
        expect(
          await runExampleNew(
            'app',
            parseArgs(['--example', 'rest-api', ...(dry ? ['--dry-run'] : [])]),
            {
              warnAboutAncestorManifest: () => {},
              fs: {
                ...fs,
                stat: (path) => {
                  if ((!late && path === '/work') || (late && path.endsWith('/README.md')))
                    return Promise.reject(new Error('EIO: inspection denied'));
                  return fs.stat(path);
                },
              },
              cwd: '/work',
              secret: () => 'a'.repeat(64),
              log: () => {},
              error: err.sink,
            },
          ),
        ).toBe(1);
        expect(err.lines).toEqual(['Cannot inspect /work/app: EIO: inspection denied']);
        expect(fs.writes).toEqual([]);
      }
    },
  );
  it.each([false, true])(
    'V13-168 checks example targets through both entry points, direct %s',
    async (direct) => {
      const fs = createFakeFs({ '/work/app/notes.txt': 'mine' });
      const err = createRecorder();
      let fetched = false;
      const args = parseArgs(direct ? ['--example', 'rest-api'] : ['app', '--example', 'rest-api']);
      const deps = {
        warnAboutAncestorManifest: () => {},
        fs,
        cwd: '/work',
        secret: () => 'a'.repeat(64),
        log: () => {},
        error: err.sink,
        fetch: (() => {
          fetched = true;
          throw new Error('must not fetch');
        }) as typeof fetch,
      };
      expect(await (direct ? runExampleNew('app', args, deps) : runNewCommand(args, deps))).toBe(1);
      expect(err.text()).toContain('/work/app already exists and is not empty');
      expect(fetched).toBe(false);
      expect(fs.writes).toEqual([]);
    },
  );
  it.each([false, true])('V13-161 names a file ancestor in dry run %s', async (dry) => {
    const h = harness({ '/work/file': 'mine' });
    expect(await h.run(['app', '--dir', '/work/file/nested', ...(dry ? ['--dry-run'] : [])])).toBe(
      1,
    );
    expect(h.err.text()).toContain(
      `${dry ? 'WOULD REFUSE: ' : ''}Cannot create /work/file/nested/app: /work/file is a file, not a directory.`,
    );
    expect(h.fs.writes).toEqual([]);
  });

  it.each([false, true])(
    'V13-168 keeps the interrupted-run hint for its own output, dry run %s',
    async (dry) => {
      const h = harness();
      expect(await h.run(['app', '--template', 'full-stack'])).toBe(0);
      // An interrupted run: some files written, the rest not, each holding the
      // formatted bytes the run writes.
      const kept = ['/work/app/main.ts', '/work/app/package.json'];
      for (const path of h.fs.projectWrites) if (!kept.includes(path)) await h.fs.rm(path);
      const writes = h.fs.projectWrites.length;
      const err = createRecorder();
      expect(
        await runNewCommand(
          parseArgs(['app', '--template', 'full-stack', ...(dry ? ['--dry-run'] : [])]),
          {
            warnAboutAncestorManifest: () => {},
            secret: () => 'b'.repeat(64),
            fs: h.fs,
            cwd: '/work',
            log: () => {},
            error: err.sink,
          },
        ),
      ).toBe(1);
      expect(err.lines[0]).toContain('already exists and is not empty');
      expect(err.lines[1]).toContain('If an earlier run was interrupted');
      expect(err.lines[1]).toContain('delete /work/app and run this again.');
      expect(h.fs.projectWrites).toHaveLength(writes);
    },
  );

  it("V13-168 gives no delete hint for a directory holding the user's own files", async () => {
    const h = harness({ '/work/app/notes.txt': 'mine', '/work/app/main.ts': 'partial run' });
    expect(await h.run(['app'])).toBe(1);
    expect(h.err.text()).toContain('/work/app already exists and is not empty (2 entries)');
    expect(h.err.text()).not.toContain('delete /work/app');
    expect(h.fs.writes).toEqual([]);
  });

  it.each([
    ['an unplanned file under a planned directory', { '/work/app/src/valuable.ts': 'mine' }],
    ["a user's own file at a planned path", { '/work/app/main.ts': 'mine' }],
    ['only a secret file', { '/work/app/.env': 'SESSION_SECRET=mine' }],
    ['an unplanned directory', { '/work/app/notes/todo.md': 'mine' }],
  ] as const)('V13-168 withholds the delete hint for %s', async (_, seed) => {
    const h = harness(seed);
    expect(await h.run(['app'])).toBe(1);
    expect(h.err.text()).toContain('already exists and is not empty');
    expect(h.err.text()).not.toContain('delete /work/app');
    expect(h.fs.writes).toEqual([]);
  });

  it('V13-168 withholds the delete hint for a matching file beside a user-owned .env', async () => {
    const h = harness();
    expect(await h.run(['app', '--template', 'full-stack'])).toBe(0);
    for (const path of h.fs.projectWrites) if (path !== '/work/app/main.ts') await h.fs.rm(path);
    await h.fs.writeFile('/work/app/.env', new TextEncoder().encode('SESSION_SECRET=mine\n'));
    const err = createRecorder();
    expect(
      await runNewCommand(parseArgs(['app', '--template', 'full-stack']), {
        warnAboutAncestorManifest: () => {},
        secret: () => 'a'.repeat(64),
        fs: h.fs,
        cwd: '/work',
        log: () => {},
        error: err.sink,
      }),
    ).toBe(1);
    expect(err.lines).toHaveLength(1);
    expect(err.lines[0]).toContain('/work/app already exists and is not empty');
    expect(h.fs.read('/work/app/.env')).toBe('SESSION_SECRET=mine\n');
  });

  it('V13-168 withholds the delete hint when an entry cannot be inspected', async () => {
    const fs = createFakeFs({ '/work/app/src/main.ts': 'partial run' });
    const err = createRecorder();
    expect(
      await runNewCommand(parseArgs(['app']), {
        warnAboutAncestorManifest: () => {},
        fs: {
          ...fs,
          stat: (path: string) =>
            path === '/work/app/src/main.ts'
              ? Promise.reject(new Error('EACCES: denied'))
              : fs.stat(path),
        },
        cwd: '/work',
        secret: () => 'a'.repeat(64),
        log: () => {},
        error: err.sink,
      }),
    ).toBe(1);
    expect(err.lines).toEqual([
      '/work/app already exists and is not empty (1 entries); choose another name or empty it.',
    ]);
  });

  it.each([
    ['the whole planned file', 'export const main = 1;\n', true],
    ['a truncated planned file', 'export const', false],
    ['an empty planned file alone', '', false],
    ['bytes that are not the planned start', 'export let', false],
  ])('V13-168 judges %s by the planned bytes', async (_, text, hinted) => {
    const fs = createFakeFs({ '/work/app/main.ts': text });
    const refusal = await newTargetRefusal(fs, '/work/app', {
      planned: () => Promise.resolve([{ path: 'main.ts', contents: 'export const main = 1;\n' }]),
    });
    expect(refusal.length).toBe(hinted ? 2 : 1);
  });

  it('V13-168 keeps the plain refusal when the planned bytes cannot be resolved', async () => {
    const fs = createFakeFs({ '/work/app/main.ts': 'partial run' });
    expect(
      await newTargetRefusal(fs, '/work/app', {
        planned: () => Promise.reject(new Error('format failed')),
      }),
    ).toEqual([
      '/work/app already exists and is not empty (1 entries); choose another name or empty it.',
    ]);
  });

  it.each([false, true])(
    'V13-168 gives no delete hint for a git clone, dry run %s',
    async (dry) => {
      const h = harness({
        '/work/app/.git/HEAD': 'ref: refs/heads/main',
        '/work/app/README.md': 'mine',
      });
      expect(await h.run(['app', ...(dry ? ['--dry-run'] : [])])).toBe(1);
      expect(h.err.text()).toContain('/work/app already exists and is not empty (1 entries)');
      expect(h.err.text()).not.toContain('delete /work/app');
      expect(h.fs.read('/work/app/README.md')).toBe('mine');
      expect(h.fs.writes).toEqual([]);
    },
  );

  it('V13-168 accepts an existing empty directory', async () => {
    const h = harness();
    await h.fs.mkdir('/work');
    await h.fs.mkdir('/work/app');
    expect(await h.run(['app'])).toBe(0);
  });

  it.each([
    [false, false],
    [false, true],
    [true, true],
  ])('reports an inspection failure without a stack, dry %s late %s', async (dry, late) => {
    const fs = createFakeFs();
    const err = createRecorder();
    const faultyFs = {
      ...fs,
      stat: (path: string) => {
        if ((!late && path === '/work') || (late && path.endsWith('/main.ts')))
          return Promise.reject(new Error('EACCES: inspection denied'));
        return fs.stat(path);
      },
    };
    expect(
      await runNewCommand(parseArgs(['app', ...(dry ? ['--dry-run'] : [])]), {
        warnAboutAncestorManifest: () => {},
        fs: faultyFs,
        cwd: '/work',
        secret: () => 'a'.repeat(64),
        log: () => {},
        error: err.sink,
      }),
    ).toBe(1);
    expect(err.lines).toEqual(['Cannot inspect /work/app: EACCES: inspection denied']);
    expect(fs.writes).toEqual([]);
  });

  it('reports a non-Error directory inspection failure', async () => {
    const fs = createFakeFs({ '/work/app/.git/HEAD': 'ref' });
    const err = createRecorder();
    expect(
      await runNewCommand(parseArgs(['app']), {
        warnAboutAncestorManifest: () => {},
        fs: { ...fs, readdir: () => Promise.reject('directory unavailable') },
        cwd: '/work',
        secret: () => 'a'.repeat(64),
        log: () => {},
        error: err.sink,
      }),
    ).toBe(1);
    expect(err.lines).toEqual(['Cannot inspect /work/app: directory unavailable']);
  });
  it.each([
    ['/work/app', { '/work/app': 'mine' }, 'app'],
    ['/work/parent', { '/work/parent': 'mine' }, 'parent/app'],
  ])('V13-161 refuses a file at %s', async (ancestor, seed, name) => {
    const h = harness(seed);
    const argv = name === 'app' ? ['app'] : ['app', '--dir', '/work/parent'];
    expect(await h.run(argv)).toBe(1);
    expect(h.err.text()).toContain(
      `Cannot create /work/${name}: ${ancestor} is a file, not a directory.`,
    );
    expect(h.fs.writes).toEqual([]);
  });

  it.each([false, true])('V13-168 refuses a non-empty target, dry run %s', async (dry) => {
    const h = harness({ '/work/app/notes.txt': 'mine' });
    expect(await h.run(['app', ...(dry ? ['--dry-run'] : [])])).toBe(1);
    expect(h.err.text()).toContain(
      `${dry ? 'WOULD REFUSE: ' : ''}/work/app already exists and is not empty (1 entries); choose another name or empty it.`,
    );
    expect(h.fs.writes).toEqual([]);
    expect(h.fs.read('/work/app/notes.txt')).toBe('mine');
  });

  it('V13-168 accepts a target containing only .git', async () => {
    const h = harness({ '/work/app/.git/HEAD': 'ref: refs/heads/main' });
    expect(await h.run(['app'])).toBe(0);
    expect(h.fs.read('/work/app/.git/HEAD')).toBe('ref: refs/heads/main');
    expect(h.fs.has('/work/app/package.json')).toBe(true);
  });
});

// The guard itself is unit-tested in `file-writer.test.ts`, where it lives.
// This is the invariant it protects, driven through the real command.
describe('the duplicate-path guard', () => {
  it('dry-run collision refuses without writing', async () => {
    const h = harness({ '/work/app/main.ts': 'mine' });
    expect(await h.run(['app', '--dry-run'])).toBe(1);
    expect(h.err.text()).toContain('WOULD REFUSE: /work/app already exists and is not empty');
    expect(h.fs.writes).toEqual([]);
    expect(h.fs.read('/work/app/main.ts')).toBe('mine');
  });
  it('reports no duplicate for any built-in template on any runtime', async () => {
    // The invariant the guard protects: a template's own files must never
    // collide with the fixed project files, for any target.
    for (const template of listTemplates()) {
      for (const runtime of ['deno', 'node', 'bun', 'cloudflare-workers'] as const) {
        const h = harness();
        const code = await h.run(['app', '--template', template.name, '--runtime', runtime]);
        expect(code).toBe(0);
        expect(h.err.lines.join('\n')).not.toContain('twice');
      }
    }
  });
});

describe('Workers project names', () => {
  it.each([undefined, 'class-based'])(
    'refuses overlong queue names for microservices with style %s',
    async (style) => {
      const options = [
        '--runtime',
        'cloudflare-workers',
        '--template',
        'microservice',
        ...(style === undefined ? [] : ['--style', style]),
      ];
      const refused = harness();
      expect(await refused.run(['a'.repeat(55), ...options])).toBe(2);
      expect(refused.err.text()).toContain('at most 54 characters');
      expect(refused.fs.writes).toEqual([]);

      const accepted = harness();
      const name = 'a'.repeat(54);
      expect(await accepted.run([name, ...options])).toBe(0);
      expect(accepted.fs.read(`/work/${name}/wrangler.toml`)).toContain(`"${name}-jobs-dlq"`);
    },
  );

  it('allows a 63-character name on Workers REST and on Node microservices', async () => {
    const name = 'a'.repeat(63);
    const worker = harness();
    expect(await worker.run([name, '--runtime', 'cloudflare-workers', '--template', 'rest'])).toBe(
      0,
    );
    const node = harness();
    expect(await node.run([name, '--runtime', 'node', '--template', 'microservice'])).toBe(0);
  });

  it('refuses a name wrangler refuses, writing nothing', async () => {
    const h = harness();
    expect(await h.run(['a.b', '--runtime', 'cloudflare-workers'])).toBe(2);
    expect(h.err.text()).toBe(
      'Invalid Workers project name: "a.b". wrangler accepts only lowercase letters, digits and -, at most 63 characters.',
    );
    expect(h.fs.writes).toEqual([]);
  });

  it('refuses a non-ASCII project name and suggests the accent-free one', async () => {
    const h = harness();
    expect(await h.run(['café'])).toBe(2);
    expect(h.err.text()).toMatch(
      /^Invalid project name: "café"\. It must start with an ASCII letter/,
    );
    expect(h.err.text()).toContain(' `é` is not ASCII; try `cafe`.');
    expect(h.fs.writes).toEqual([]);
  });

  it('suggests no accent-free name the Workers rule would still refuse', async () => {
    const h = harness();
    expect(await h.run(['café.app', '--runtime', 'cloudflare-workers'])).toBe(2);
    expect(h.err.text()).toContain(' `é` is not ASCII.');
    expect(h.err.text()).not.toContain('try `cafe.app`');
  });

  it('refuses a project name Docker refuses as an image name, with no ASCII hint', async () => {
    const h = harness();
    expect(await h.run(['a..b'])).toBe(2);
    expect(h.err.text()).toContain('Invalid project name: "a..b"');
    expect(h.err.text()).not.toContain('is not ASCII');
    expect(h.fs.writes).toEqual([]);
  });

  it('refuses a control character as typed, before whitespace folding, on every runtime', async () => {
    for (const raw of ['a\nb', 'a\rb', 'a\tb', 'a\u0000b', 'a\u007fb']) {
      for (const runtime of ['cloudflare-workers', 'node']) {
        const h = harness();
        expect(await h.run([raw, '--runtime', runtime])).toBe(2);
        expect(h.err.text()).toMatch(/^Invalid project name: ".*"\. It must start/);
        expect(h.err.text()).not.toMatch(/\p{Cc}/u);
        expect(h.fs.writes).toEqual([]);
      }
    }
  });

  it('still folds a space and an underscore into a Workers name', async () => {
    const h = harness();
    expect(await h.run(['my shop_api', '--runtime', 'cloudflare-workers'])).toBe(0);
    expect(h.fs.read('/work/my-shop-api/wrangler.toml')).toContain('name = "my-shop-api"');
  });

  it('still scaffolds a dotted name on Node', async () => {
    const h = harness();
    expect(await h.run(['a.b', '--runtime', 'node'])).toBe(0);
    expect(h.fs.has('/work/a.b/package.json')).toBe(true);
  });
});

// Node's built-in TypeScript support ERASES types without transforming code, so
// `node --experimental-strip-types main.ts` — what this CLI emitted through
// alpha.5 — cannot run a legacy decorator or a constructor parameter property.
// Measured on Node v24: a scaffolded Node project booted until the first
// `g service|controller|module`, and the old class template never booted at all,
// while Deno, Bun and Workers ran every combination.
// `wrangler` bundles `src/index.ts` with esbuild, which resolves neither `jsr:`
// specifiers nor a Deno import map. Before this, a scaffolded Workers project
// declared its framework packages only in `deno.json`, so the documented
// `npm install && npx wrangler dev` failed with one
// `Could not resolve "@setu-ts/…"` per package — eleven of them — even though
// the CLI's own next-step hint already told you to run npm install. Verified
// against real workerd both ways.
describe('the Workers target is deployable as documented', () => {
  const workers = async (template?: string) => {
    const h = harness();
    const argv = ['app', '--runtime', 'cloudflare-workers'];
    if (template !== undefined) argv.push('--template', template);
    expect(await h.run(argv)).toBe(0);
    return h;
  };

  it('emits an npm manifest esbuild can resolve the framework through', async () => {
    const h = await workers('rest');
    const manifest = JSON.parse(h.fs.read('/work/app/package.json')) as {
      dependencies?: Record<string, string>;
    };
    // Every package the generated config imports must be installable.
    const config = h.fs.read('/work/app/setu.config.ts');
    for (const match of config.matchAll(/from '(@setu-ts\/[a-z-]+)'/g)) {
      expect(Object.keys(manifest.dependencies ?? {})).toContain(match[1]);
    }
  });

  // From 0.9 the framework is published to npm under its own names, so no
  // registry mapping is needed and none is written. The scaffold's `.npmrc`
  // carries only the dependency-age cooldown — never a registry override.
  it('installs the framework from npm with no registry mapping', async () => {
    const h = await workers('rest');
    const npmrc = h.fs.has('/work/app/.npmrc') ? h.fs.read('/work/app/.npmrc') : '';
    expect(npmrc).not.toContain('registry');
    const manifest = JSON.parse(h.fs.read('/work/app/package.json')) as {
      dependencies?: Record<string, string>;
    };
    expect(manifest.dependencies?.['@setu-ts/kernel']).toMatch(/^\^/);
  });

  it('pins wrangler rather than leaving npx to fetch whatever is latest', async () => {
    const h = await workers('rest');
    const manifest = JSON.parse(h.fs.read('/work/app/package.json')) as {
      devDependencies?: Record<string, string>;
      scripts?: Record<string, string>;
    };
    expect(manifest.devDependencies?.['wrangler']).toBeDefined();
    expect(manifest.scripts?.['dev']).toBe('wrangler dev');
    expect(manifest.scripts?.['deploy']).toBe('wrangler deploy');
  });

  it('uses package.json for plugin gating without a Deno manifest', async () => {
    const h = await workers('rest');
    expect(h.fs.has('/work/app/deno.json')).toBe(false);
    expect(h.fs.has('/work/app/package.json')).toBe(true);
  });

  // The trap this must not reintroduce: a package.json switches Deno to
  // node_modules resolution, which is the `apps/full-stack` cold-checkout
  // failure. Only Workers gets one for this reason.
  it('gives a plain Deno project no package.json', async () => {
    const h = harness();
    expect(await h.run(['app', '--runtime', 'deno', '--template', 'rest'])).toBe(0);
    expect(h.fs.has('/work/app/package.json')).toBe(false);
    expect(h.fs.has('/work/app/.npmrc')).toBe(false);
  });

  it('merges a template npm build into the same manifest, not a second one', async () => {
    const h = await workers('full-stack');
    const manifest = JSON.parse(h.fs.read('/work/app/package.json')) as {
      scripts?: Record<string, string>;
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    expect(manifest.scripts?.['build']).toBe('react-router build');
    expect(manifest.scripts?.['deploy']).toBe('wrangler deploy');
    expect(manifest.devDependencies?.['wrangler']).toBeDefined();
    expect(manifest.devDependencies?.['vite']).toBeDefined();
    expect(manifest.dependencies?.['@setu-ts/common']).toBeDefined();
  });
});

describe('a template with a frontend build, on an npm target', () => {
  for (const [runtime, entry] of [
    // M131a: Node runs the OpenTelemetry preload and loads `.env` through the
    // runtime; Bun loads `.env` itself and takes no preload.
    [
      'node',
      `${NODE_START_BUILD_CHECK} && node --import "data:text/javascript,process.env.NODE_ENV??='production'" --import ./instrumentation.mjs --env-file-if-exists=.env --env-file-if-exists=.env.local --enable-source-maps dist/main.js`,
    ],
    ['bun', 'NODE_ENV=production bun run main.ts'],
  ] as const) {
    it(`starts without rebuilding on ${runtime}; tests build the frontend only`, async () => {
      const h = harness();
      expect(await h.run(['app', '--runtime', runtime, '--template', 'full-stack'])).toBe(0);
      const manifest = JSON.parse(h.fs.read('/work/app/package.json')) as {
        scripts: Record<string, string>;
      };
      expect(manifest.scripts['start']).toBe(entry);
      expect(manifest.scripts['test']?.startsWith('react-router build && ')).toBe(true);
      // The start script is the runtime marker other commands read, so the
      // build prefix must not change which runtime the project reads as.
      expect(await detectTargetRuntime(h.fs, '/work/app')).toBe(runtime);
    });
  }

  it('leaves start alone for a template with no frontend build', async () => {
    const h = harness();
    expect(await h.run(['app', '--runtime', 'node', '--template', 'rest'])).toBe(0);
    const manifest = JSON.parse(h.fs.read('/work/app/package.json')) as {
      scripts: Record<string, string>;
    };
    expect(manifest.scripts['start']).toBe(
      `${NODE_START_BUILD_CHECK} && node --import "data:text/javascript,process.env.NODE_ENV??='production'" --import ./instrumentation.mjs --env-file-if-exists=.env --env-file-if-exists=.env.local --enable-source-maps dist/main.js`,
    );
  });
});

describe('the Node target can run decorated source', () => {
  const manifestOf = async (runtime: string, template?: string) => {
    const h = harness();
    const argv = ['app', '--runtime', runtime];
    if (template !== undefined) argv.push('--template', template);
    expect(await h.run(argv)).toBe(0);
    return JSON.parse(h.fs.read('/work/app/package.json')) as {
      scripts: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
  };

  it('runs Node through a transpiler, not through type stripping', async () => {
    const manifest = await manifestOf('node');
    // M131a: the dev script runs the OpenTelemetry preload and loads `.env`
    // through the runtime; both flags follow `watch`, tsx's subcommand.
    expect(manifest.scripts['start:dev']).toBe(
      'tsx watch --import ./instrumentation.mjs --env-file-if-exists=.env --env-file-if-exists=.env.local main.ts',
    );
    expect(manifest.scripts['start']).not.toContain('experimental-strip-types');
    expect(manifest.scripts['start']).not.toContain('experimental-transform-types');
  });

  it('declares the transpiler it invokes', async () => {
    // Derived from the emitted script rather than hardcoding `tsx`, so this
    // still holds if the runner is ever swapped: a start script naming a binary
    // the manifest does not install is a project that reports success and then
    // cannot run. CI never boots a Node-target project, so this invariant is
    // the standing guard for that.
    const manifest = await manifestOf('node');
    const binary = manifest.scripts['start:dev']?.split(' ')[0];
    expect(binary).toBeDefined();
    expect(binary).not.toBe('node');
    expect(Object.keys(manifest.devDependencies ?? {})).toContain(binary);
  });

  it('gives no other target the Node transpiler', async () => {
    // Bun compiles TypeScript outright; Deno and Workers never invoke it.
    const bun = await manifestOf('bun');
    expect(bun.scripts['start']).toBe('NODE_ENV=production bun run main.ts');
    expect(bun.devDependencies?.['tsx']).toBeUndefined();
  });

  it('keeps a template own devDependencies alongside it', async () => {
    // The merge must not replace the template's block — full-stack pins a whole
    // frontend toolchain there.
    const manifest = await manifestOf('node', 'full-stack');
    expect(manifest.devDependencies?.['tsx']).toBeDefined();
    expect(manifest.devDependencies?.['vite']).toBeDefined();
  });

  // This used to assert the OPPOSITE — that the Bun + no-template combination
  // emitted no `devDependencies` at all, because it was the one path
  // contributing neither a runtime nor a template entry. It no longer exists:
  // the entry's shutdown listener registers on `process`, whose declarations a
  // Bun project has to declare, so every project on this branch now carries the
  // block and the empty-object guard it was testing is gone.
  it('declares the Bun type declarations even with no template', async () => {
    const h = harness();
    expect(await h.run(['app', '--runtime', 'bun'])).toBe(0);
    const manifest = JSON.parse(h.fs.read('/work/app/package.json')) as {
      devDependencies?: Record<string, string>;
    };
    expect(manifest.devDependencies?.['@types/bun']).toBeDefined();
    // Not `@types/node`: a Bun project declares the package Bun's own docs
    // prescribe, which supplies the same `process` declarations transitively.
    expect(manifest.devDependencies?.['@types/node']).toBeUndefined();
    expect(manifest.devDependencies?.['tsx']).toBeUndefined();
  });
});

describe('runNewCommand', () => {
  it('creates a node project under the working directory by default', async () => {
    const h = harness();
    expect(await h.run(['my-app'])).toBe(0);
    for (const file of [
      'package.json',
      'tsconfig.json',
      'main.ts',
      'setu.config.ts',
      'README.md',
      '.gitignore',
    ]) {
      expect(h.fs.has(`/work/my-app/${file}`)).toBe(true);
    }
    expect(h.fs.has('/work/my-app/deno.json')).toBe(false);
  });

  // A template's README section is appended to the generic README, and only its own.
  it('appends the full-stack README section to that template alone', async () => {
    const h = harness();
    expect(await h.run(['shop', '--template', 'full-stack'])).toBe(0);
    expect(await h.run(['api', '--template', 'rest'])).toBe(0);
    const fullStack = h.fs.read('/work/shop/README.md');
    expect(fullStack).toContain('## Generate code');
    expect(fullStack).toContain('\n## Middleware\n');
    expect(fullStack.indexOf('## Middleware')).toBeGreaterThan(
      fullStack.indexOf('## Generate code'),
    );
    expect(h.fs.read('/work/api/README.md')).not.toContain('## Middleware');
  });

  describe('the setu.config.ts seam', () => {
    it('is emitted even without --template', async () => {
      // Plugin-command discovery needs one seam that always exists.
      const h = harness();
      await h.run(['app']);
      // The devtool composition is the SECOND parameter on every target
      // (M98c): `setu commands` passes its discovery env as the FIRST
      // argument, so a first-parameter extra would capture that proxy.
      expect(h.fs.read('/work/app/setu.config.ts')).toContain(
        'export function createApp(\n  _env?: Readonly<Record<string, unknown>>,\n' +
          '  devtool?: { plugins?: readonly IPlugin[]; diagnostics?: KernelDiagnosticsOptions },\n' +
          '): IKernelApplication {',
      );
    });

    it('carries only the runtime plugin without --template', async () => {
      const h = harness();
      await h.run(['app']);
      const config = h.fs.read('/work/app/setu.config.ts');
      expect(config).toContain('RuntimePlugin({ maxBodyBytes: 1_048_576 })');
      expect(config).not.toContain('ConfigPlugin');
      expect(config).not.toContain('errorHandler');
    });

    it('does not start the application — main.ts owns that', async () => {
      // Importing this module must never bind a socket.
      const h = harness();
      await h.run(['app']);
      expect(h.fs.read('/work/app/setu.config.ts')).not.toContain('.start(');
    });

    it('is the only place main.ts gets its plugin list from', async () => {
      const h = harness();
      await h.run(['app']);
      const main = h.fs.read('/work/app/main.ts');
      expect(main).toContain("import { createApp } from './setu.config.ts'");
      expect(main).toContain(
        "app.start({ port: Number(runtime.env.PORT || '3000'), drainTimeoutMs: 10_000 })",
      );
      expect(main).not.toContain('RuntimePlugin');
      expect(main).not.toContain('createApplication');
    });
  });

  describe('a template that composes through a starter factory', () => {
    it('awaits the factory instead of calling createApplication', async () => {
      const h = harness();
      expect(await h.run(['shop', '--template', 'full-stack'])).toBe(0);
      const config = h.fs.read('/work/shop/setu.config.ts');

      expect(config).toContain('await createFullStackAppFromConfig(');
      expect(config).toContain("from '@setu-ts/full-stack-starter'");
      // The kernel is not called on this path — the starter composes — but the
      // devtool parameter's type names `KernelDiagnosticsOptions` (M98c), so
      // the config still imports the package, as a type.
      expect(config).not.toContain('createApplication');
      expect(config).toContain('import type { IKernelApplication, KernelDiagnosticsOptions } from');
    });

    it('exports an async factory, which the loader already awaits', async () => {
      const h = harness();
      await h.run(['shop', '--template', 'full-stack']);
      const config = h.fs.read('/work/shop/setu.config.ts');

      expect(config).toContain('export async function createApp(');
      expect(config).toContain('): Promise<IKernelApplication> {');
      // Still must not start the server: command discovery imports this module.
      expect(config).not.toContain('.start(');
    });

    it('pins the starter and the kernel the devtool parameter names', async () => {
      const h = harness();
      await h.run(['shop', '--template', 'full-stack', '--runtime', 'deno']);
      const manifest = JSON.parse(h.fs.read('/work/shop/deno.json'));

      expect(manifest.imports['@setu-ts/full-stack-starter']).toContain(
        'npm:@setu-ts/full-stack-starter@',
      );
      // The factory's devtool parameter names `KernelDiagnosticsOptions`
      // (M98c), so the config imports the kernel even on the starter path —
      // as a type, never calling `createApplication`.
      expect(manifest.imports['@setu-ts/kernel']).toMatch(/^npm:@setu-ts\/kernel@\^/);
      // Still needed: the config module imports IPlugin from common.
      expect(manifest.imports['@setu-ts/common']).toBeDefined();
    });

    it('declares every package the generated config imports', async () => {
      const h = harness();
      await h.run(['shop', '--template', 'full-stack', '--runtime', 'deno']);
      const config = h.fs.read('/work/shop/setu.config.ts');
      const manifest = JSON.parse(h.fs.read('/work/shop/deno.json'));

      for (const match of config.matchAll(/from '(@setu-ts\/[a-z-]+)'/g)) {
        expect(Object.keys(manifest.imports)).toContain(match[1]);
      }
    });

    it('emits the app tree alongside the config', async () => {
      const h = harness();
      await h.run(['shop', '--template', 'full-stack']);

      for (const file of [
        'app/routes.ts',
        'app/root.tsx',
        'app/server/context-keys.server.ts',
        'app/lib/load-context.ts',
        'src/modules/products/products.service.ts',
        'src/modules/index.ts',
        'vite.config.ts',
        'react-router.config.ts',
      ]) {
        expect(h.fs.has(`/work/shop/${file}`)).toBe(true);
      }
    });

    it('threads the Workers env binding into the factory', async () => {
      // On Workers the environment is per-request, so a factory that resolves
      // configuration before any plugin is constructed can only see it if the
      // entry hands it over. Without this the app composes from an empty
      // config and fails on every request, since the app is cached per env.
      const h = harness();
      expect(
        await h.run(['shop', '--template', 'full-stack', '--runtime', 'cloudflare-workers']),
      ).toBe(0);

      const entry = h.fs.read('/work/shop/src/index.ts');
      const config = h.fs.read('/work/shop/setu.config.ts');

      expect(entry).toContain('async fetch(request: Request, env: Record<string, unknown>)');
      expect(entry).toContain('const booted = acquire(env);');
      // M113d §3.8: the sink is imported and passed on every project; §3.10:
      // the starter factory also receives the compiled server build module.
      expect(entry).toContain('createApp(env, waitUntil, undefined, { serverBuild })');
      expect(config).toContain('runtime: { env, ...(waitUntil ? { waitUntil } : {}) },');
      expect(entry).toContain("import { waitUntil } from 'cloudflare:workers';");
      expect(entry).toContain("import * as serverBuild from '../build/server/index.js';");
      expect(config).toContain('env: Readonly<Record<string, unknown>> = {}');
      expect(config).toContain('{ env }');
      expect(config).not.toContain('envFilePath');
      expect(h.fs.has('/work/shop/.env')).toBe(false);
      expect(h.fs.has('/work/shop/.env.example')).toBe(false);
      // The local variables render `.dev.vars` on Workers (M113d §3.10).
      expect(h.fs.has('/work/shop/.dev.vars')).toBe(true);
      expect(h.fs.has('/work/shop/.dev.vars.example')).toBe(true);
      expect(h.fs.read('/work/shop/.dev.vars')).toContain(
        'SESSION_SECRET=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      );
      expect(h.fs.read('/work/shop/.gitignore')).toContain('.dev.vars');
      // M113d §10 D2: assets bypass the application's middleware, and both
      // places a developer reads say so.
      expect(h.fs.read('/work/shop/wrangler.toml')).toContain(
        "the application's middleware never sees that request: no security headers, no",
      );
      expect(h.fs.read('/work/shop/README.md')).toContain(
        "skip the application's middleware: no security headers and no authentication",
      );
    });

    it('uses Workers bindings instead of a requested dotenv file', async () => {
      const h = harness();

      expect(
        await h.run([
          'api',
          '--template',
          'rest',
          '--runtime',
          'cloudflare-workers',
          '--dotenv',
          '.env.local',
        ]),
      ).toBe(2);
      expect(h.err.text()).toContain('unavailable on Cloudflare Workers');
      expect(h.fs.writes).toEqual([]);
    });

    it('omits filesystem dotenv configuration from a Workers REST scaffold', async () => {
      const h = harness();
      expect(await h.run(['api', '--template', 'rest', '--runtime', 'cloudflare-workers'])).toBe(0);

      const config = h.fs.read('/work/api/setu.config.ts');
      expect(config).toContain('ConfigPlugin()');
      expect(config).not.toContain('envFilePath');
      expect(h.fs.has('/work/api/.env')).toBe(false);
    });

    it('threads env through the Workers entry for a template without a factory too', async () => {
      // Not only the factory path needs it: with no ambient environment on the
      // edge, an inline-wiring app whose RuntimePlugin never receives `env`
      // registers runtime services whose `env` is empty, so ConfigPlugin and
      // the secrets EnvProvider read nothing.
      const h = harness();
      await h.run(['api', '--runtime', 'cloudflare-workers']);
      const entry = h.fs.read('/work/api/src/index.ts');
      const config = h.fs.read('/work/api/setu.config.ts');

      expect(entry).toContain('async fetch(request: Request, env: Record<string, unknown>)');
      expect(entry).toContain('const booted = acquire(env);');
      expect(entry).toContain('createApp(env, waitUntil)');
      // M113d §3.8: the platform sink is imported and passed on every project.
      expect(entry).toContain("import { waitUntil } from 'cloudflare:workers';");
      // The devtool parameter is the second one on every target (M98c), so
      // the env parameter keeps its default and the signature wraps.
      expect(config).toContain(
        'export function createApp(\n  env: Readonly<Record<string, unknown>> = {},',
      );
      expect(config).toContain(
        'RuntimePlugin({ env, ...(waitUntil ? { waitUntil } : {}), maxBodyBytes: 1_048_576 })',
      );
    });

    it('renders the plugin-list factory with the devtool parameter on every target', async () => {
      // M98c changed the signature deliberately: the devtool composition is
      // the SECOND parameter, and `_env` absorbs the discovery proxy `setu
      // commands` passes first. The rest of the factory renders as before.
      const h = harness();
      await h.run(['api', '--template', 'rest']);
      const config = h.fs.read('/work/api/setu.config.ts');

      expect(config).toContain('export function createApp(');
      expect(config).toContain('createApplication({');
      expect(config).toContain("app.router.get('/'");
      expect(config).not.toContain('await create');
    });
  });

  describe('--template', () => {
    it('emits an ignored dotenv file, a tracked example, and one matching ConfigPlugin path', async () => {
      const h = harness();
      expect(await h.run(['app', '--template', 'rest', '--dotenv', '.env.local'])).toBe(0);

      expect(h.fs.read('/work/app/.env.local')).toContain('Local configuration');
      expect(h.fs.read('/work/app/.env.local.example')).toContain('Copy this file');
      expect(h.fs.read('/work/app/.gitignore')).toContain('.env.local');
      // `envFileOptional` rides along, and is the reason this project starts on
      // a machine that never ran `setu new` — the emitted file is gitignored.
      expect(h.fs.read('/work/app/setu.config.ts')).toContain(
        "ConfigPlugin({ envFilePath: '.env.local', envFileOptional: true })",
      );
    });

    it('refuses an env file for a template without ConfigPlugin', async () => {
      const h = harness();
      expect(await h.run(['app', '--dotenv', '.env'])).toBe(2);
      expect(h.err.text()).toContain('requires a template that registers ConfigPlugin');
      expect(h.fs.writes).toEqual([]);
    });

    it('names the variables its own generated source reads', async () => {
      // full-stack emits `config.getOrThrow<string>('SESSION_SECRET')`, so a
      // dotenv pair naming nothing left the one template that REQUIRES a value
      // unable to start, and its committed example a blank file — which is the
      // question the dotenv deliverable exists to answer.
      const h = harness();
      expect(await h.run(['app', '--template', 'full-stack'])).toBe(0);

      const env = h.fs.read('/work/app/.env');
      const example = h.fs.read('/work/app/.env.example');
      expect(env).toContain('SESSION_SECRET=');
      expect(example).toContain('SESSION_SECRET=');
      // The gitignored file carries a working development value; the COMMITTED
      // example carries none, so nothing here can be deployed by accident.
      expect(env).toContain(
        'SESSION_SECRET=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      );
      expect(example).toContain('SESSION_SECRET=\n');
    });

    it('refuses --depends-on, which only a workspace member can honour', async () => {
      // Every other misapplied flag is refused — `--port`, `--transport`,
      // `--dotenv` on a root — and this one was silently accepted, so a
      // standalone project scaffolded successfully while the ordering the
      // developer asked for was read by nothing at all.
      const h = harness();
      expect(await h.run(['app', '--template', 'rest', '--depends-on', 'orders'])).toBe(2);
      expect(h.err.text()).toContain('generate app');
      expect(h.fs.writes).toEqual([]);
    });

    it('writes the rest plugin set into setu.config.ts', async () => {
      const h = harness();
      expect(await h.run(['app', '--template', 'rest'])).toBe(0);
      const config = h.fs.read('/work/app/setu.config.ts');
      for (const symbol of [
        'RuntimePlugin',
        'LoggerPlugin',
        'ValidationPlugin',
        'HttpSecurityPlugin',
        'OpenApiPlugin',
      ]) {
        if (
          ![
            'ValidationPlugin',
            'LoggerPlugin',
            'RuntimePlugin',
            'HttpSecurityPlugin',
            'OpenApiPlugin',
          ].includes(symbol)
        ) {
          expect(config).toContain(`${symbol}()`);
        }
      }
      // M70f (C3): validation answers in the same Problem Details shape the
      // `errorHandler` emits for thrown errors, so it is NOT argument-free.
      expect(config).toContain("ValidationPlugin({ errorFormat: 'rfc9457' })");
      // M137b §3.8: the document describes that Problem Details body.
      expect(config).toMatch(/OpenApiPlugin\(\{ title: '[^']+', errorSchema: 'rfc9457' \}\)/);
      // M113h §3.9: the scaffold opts in to request logging, excluding the probe
      // and scrape paths so a kubelet does not write a line per poll. The file
      // has been through Prettier, so the call is wrapped.
      expect(config).toContain('LoggerPlugin({');
      expect(config).toContain('requestLogging: true');
      expect(config).toContain("excludePaths: ['/live', '/ready', '/health', '/metrics'],");
      expect(config).toContain("ConfigPlugin({ envFilePath: '.env', envFileOptional: true })");
      // Three plugins take a generated-artifact seam, so they are NOT argument-free.
      // Asserted by their actual call so a dropped seam shows up here rather than only
      // in the drift gate.
      expect(config).toContain('HealthPlugin({ indicators: [...HEALTH_INDICATORS] })');
      expect(config).toContain('MetricsPlugin({ customMetrics: [...CUSTOM_METRICS] })');
      expect(config).not.toContain('DecoratorPlugin');
    });

    it('renders the plugin list, middleware, setup calls, then the index route', async () => {
      const h = harness();
      expect(await h.run(['app', '--template', 'rest'])).toBe(0);
      const config = h.fs.read('/work/app/setu.config.ts');

      const order = [
        'createApplication({',
        "app.middleware.add(errorHandler({ format: 'rfc9457' })",
        'registerGeneratedRoutes(app.router, app.services);',
        'for (const generated of GENERATED_MIDDLEWARE) {',
        "app.router.get('/'",
      ].map((needle) => config.indexOf(needle));

      expect(order.every((index) => index >= 0)).toBe(true);
      expect([...order].sort((a, b) => a - b)).toEqual(order);
    });

    it('spreads the generated plugins into the plugin array', async () => {
      const h = harness();
      expect(await h.run(['app', '--template', 'rest'])).toBe(0);
      expect(h.fs.read('/work/app/setu.config.ts')).toContain('...GENERATED_PLUGINS,');
    });

    // M61 reverses M60's decision here, deliberately. A template-less project is
    // the one shape with no decorators and no DI container, so `setu g route` is
    // the only HTTP handler it can generate — and it used to land UNWIRED, which
    // made "no feature requires decorators" true only after a hand edit.
    it('wires the three ungated seams into a template-less project', async () => {
      const h = harness();
      expect(await h.run(['bare'])).toBe(0);
      const config = h.fs.read('/work/bare/setu.config.ts');
      expect(config).toContain('RuntimePlugin({ maxBodyBytes: 1_048_576 }),');
      // route: a call; plugin: an array spread; middleware: a loop.
      expect(config).toContain('registerGeneratedRoutes(app.router, app.services);');
      expect(config).toContain('...GENERATED_PLUGINS,');
      expect(config).toContain('for (const generated of GENERATED_MIDDLEWARE) {');
      // The barrels those imports name are emitted at scaffold time, so the
      // config never imports a module the project does not have.
      expect(h.fs.read('/work/bare/src/controllers/index.ts')).toContain('registerGeneratedRoutes');
      expect(h.fs.read('/work/bare/src/middleware/index.ts')).toContain('GENERATED_MIDDLEWARE');
      expect(h.fs.read('/work/bare/src/plugins/index.ts')).toContain('GENERATED_PLUGINS');
    });

    // The other half of the same rule: a seam whose plugin this host does not
    // register is omitted entirely, or the generated config would import a
    // barrel naming symbols from a package the project never installed.
    it('gives a template-less project no seam that needs a plugin', async () => {
      const h = harness();
      expect(await h.run(['bare'])).toBe(0);
      const config = h.fs.read('/work/bare/setu.config.ts');
      for (const absent of [
        'APP_CONTROLLERS',
        'APP_SERVICES',
        'HEALTH_INDICATORS',
        'CUSTOM_METRICS',
        'COMMAND_HANDLERS',
        'EVENT_HANDLERS',
        'MODULE_CONTROLLERS',
      ]) {
        expect(config).not.toContain(absent);
      }
      // The HTTP barrel IS emitted — `controller` is ungated since E8, so a
      // bare project has one directory that answers requests. What it must not
      // carry is the CLASS-shaped registration: no APP_CONTROLLERS above, and
      // no import of `@setu-ts/decorator-plugin` anywhere.
      expect(h.fs.has('/work/bare/src/controllers/index.ts')).toBe(true);
      expect(h.fs.read('/work/bare/src/controllers/index.ts')).toContain(
        'export function registerGeneratedRoutes',
      );
      expect(config).not.toContain('decorator-plugin');
      expect(h.fs.has('/work/bare/src/cqrs/index.ts')).toBe(false);
    });

    it('refuses the retired independent DI switch', async () => {
      const h = harness();
      expect(await h.run(['app', '--template', 'rest', '--di'])).toBe(2);
      expect(h.err.text()).toContain('--style class-based');
      expect(h.fs.writes).toEqual([]);
    });

    it('adds errorHandler through middleware.add, not the plugin list', async () => {
      const h = harness();
      await h.run(['app', '--template', 'rest']);
      const config = h.fs.read('/work/app/setu.config.ts');
      expect(config).toContain("import { errorHandler } from '@setu-ts/exceptions';");
      expect(config).not.toContain('ExceptionsPlugin');
    });

    it('registers errorHandler at priority 0, the outermost position', async () => {
      const h = harness();
      await h.run(['app', '--template', 'rest']);
      const config = h.fs.read('/work/app/setu.config.ts');

      // `errorHandler`'s contract requires the outermost slot. A bare `add()`
      // takes the pipeline default of 500, which sits INSIDE the metrics
      // middleware at 20 — so a throw there escapes the try/catch entirely and
      // the project answers with a bare adapter 500, no RFC 7807 body, no log.
      expect(config).toContain(
        "app.middleware.add(errorHandler({ format: 'rfc9457' }), { priority: 0, name: 'error-handler' });",
      );
      expect(config).not.toContain('app.middleware.add(errorHandler());');
    });

    it('registers errorHandler at priority 0 for the microservice template too', async () => {
      const h = harness();
      await h.run(['app', '--template', 'microservice']);
      const config = h.fs.read('/work/app/setu.config.ts');

      // The microservice set adds telemetry middleware at 30, so the same
      // ordering requirement applies — and it composes REST_MIDDLEWARE, so this
      // guards that the shared list keeps carrying its position.
      expect(config).toContain(
        "app.middleware.add(errorHandler({ format: 'rfc9457' }), { priority: 0, name: 'error-handler' });",
      );
    });

    it('declares a manifest import for every package the config references', async () => {
      const h = harness();
      await h.run(['app', '--template', 'rest', '--runtime', 'deno']);
      const manifest = JSON.parse(h.fs.read('/work/app/deno.json'));
      const config = h.fs.read('/work/app/setu.config.ts');
      for (const specifier of Object.keys(manifest.imports)) {
        expect(typeof manifest.imports[specifier]).toBe('string');
      }
      // Every import in the generated source must be declared in the manifest.
      for (const match of config.matchAll(/from '(@setu-ts\/[a-z-]+)'/g)) {
        expect(Object.keys(manifest.imports)).toContain(match[1]);
      }
    });

    it('makes microservice a superset of rest in the emitted config', async () => {
      const rest = harness();
      await rest.run(['app', '--template', 'rest']);
      const micro = harness();
      await micro.run(['app', '--template', 'microservice']);
      const microConfig = micro.fs.read('/work/app/setu.config.ts');
      for (const symbol of ['ConfigPlugin', 'OpenApiPlugin', 'errorHandler']) {
        expect(microConfig).toContain(symbol);
      }
      expect(microConfig).toContain('QueuePlugin({ processors: [...QUEUE_PROCESSORS] })');
      for (const symbol of ['MessagingPlugin', 'ResiliencePlugin', 'TelemetryPlugin']) {
        expect(microConfig).toContain(`${symbol}(${symbol === 'TelemetryPlugin' ? '{' : ')'}`);
        expect(rest.fs.read('/work/app/setu.config.ts')).not.toContain(symbol);
      }
    });

    it('never emits a starter import', async () => {
      for (const template of ['rest', 'microservice']) {
        const h = harness();
        await h.run(['app', '--template', template]);
        for (const path of h.fs.projectWrites) {
          expect(h.fs.read(path)).not.toContain('-starter');
        }
      }
    });

    it('returns 2 for an unknown template, writing nothing', async () => {
      const h = harness();
      expect(await h.run(['app', '--template', 'graphql'])).toBe(2);
      expect(h.err.text()).toContain('Unknown template "graphql"');
      expect(h.fs.writes).toEqual([]);
    });

    it('scaffolds microservice on cloudflare-workers, swapping in the platform plugin', async () => {
      const h = harness();
      expect(
        await h.run(['app', '--template', 'microservice', '--runtime', 'cloudflare-workers']),
      ).toBe(0);

      // The capabilities survive the swap; only their provider changes.
      const config = h.fs.read('/work/app/setu.config.ts');
      expect(config).toContain('CloudflarePlugin');
      expect(config).not.toContain('MessagingPlugin');
      // Consuming a queue is a module export, which no plugin option can be.
      expect(h.fs.has('/work/app/src/reply-inbox-object.ts')).toBe(true);
    });

    it('allows rest on cloudflare-workers', async () => {
      const h = harness();
      expect(await h.run(['app', '--template', 'rest', '--runtime', 'cloudflare-workers'])).toBe(0);
      expect(h.fs.has('/work/app/wrangler.toml')).toBe(true);
    });

    it('allows microservice on every runtime target', async () => {
      for (const runtime of ['deno', 'node', 'bun', 'cloudflare-workers']) {
        const h = harness();
        expect(await h.run(['app', '--template', 'microservice', '--runtime', runtime])).toBe(0);
      }
    });
  });

  it('roots the project at an absolute --dir', async () => {
    const h = harness();
    expect(await h.run(['my-app', '--dir', '/tmp/sandbox'])).toBe(0);
    expect(h.fs.has('/tmp/sandbox/my-app/package.json')).toBe(true);
    expect(h.out.lines).toContain('  cd ../tmp/sandbox/my-app');
  });

  it('anchors a relative --dir to the working directory', async () => {
    const h = harness();
    expect(await h.run(['my-app', '--dir', 'sandbox'])).toBe(0);
    expect(h.fs.has('/work/sandbox/my-app/package.json')).toBe(true);
    expect(h.out.lines).toContain('  cd sandbox/my-app');
  });

  it('normalises the project name to kebab-case', async () => {
    const h = harness();
    expect(await h.run(['MyApp'])).toBe(0);
    expect(h.fs.has('/work/my-app/package.json')).toBe(true);
  });

  describe('--runtime deno', () => {
    it('emits a deno.json pinning the framework packages', async () => {
      const h = harness();
      await h.run(['app', '--runtime', 'deno']);
      const manifest = JSON.parse(h.fs.read('/work/app/deno.json'));
      expect(manifest.imports['@setu-ts/kernel']).toMatch(/^npm:@setu-ts\/kernel@\^/);
      expect(manifest.tasks.start).toContain('main.ts');
    });

    it('emits the serve entry that binds a port', async () => {
      const h = harness();
      await h.run(['app', '--runtime', 'deno']);
      const main = h.fs.read('/work/app/main.ts');
      expect(main).toContain(
        "await app.start({ port: Number(runtime.env.PORT || '3000'), drainTimeoutMs: 10_000 })",
      );
      // The plugin list lives in setu.config.ts, not here.
      expect(main).toContain("from './setu.config.ts'");
      expect(h.fs.read('/work/app/setu.config.ts')).toContain(
        'RuntimePlugin({ maxBodyBytes: 1_048_576 })',
      );
    });

    it('emits no package.json', async () => {
      const h = harness();
      await h.run(['app', '--runtime', 'deno']);
      expect(h.fs.has('/work/app/package.json')).toBe(false);
    });

    // A Deno project must not gain an npm manifest just because its template
    // declares npm packages for some other purpose. Beyond being noise, a
    // package.json switches Deno to node_modules resolution, so a project whose
    // import graph reaches a lazily-imported npm driver stops resolving on a cold
    // checkout — the trap `apps/full-stack` documents.
    for (const template of ['rest', 'microservice', 'class-based']) {
      it(`emits no npm manifest for --template ${template}`, async () => {
        const h = harness();

        await h.run(['app', '--runtime', 'deno', '--template', template]);

        expect(h.fs.has('/work/app/package.json')).toBe(false);
        expect(h.fs.has('/work/app/tsconfig.json')).toBe(false);
      });
    }
  });

  for (const runtime of ['node', 'bun']) {
    describe(`--runtime ${runtime} — npm scripts`, () => {
      it('runs the generated test with the runtime own runner, and no frontend build', async () => {
        // These targets declare NO `@std/*`: that harness reaches `Deno.test`
        // internally, so a generated test importing it cannot execute here at
        // all. `bun:test` and `node:test` are built in — verified by running
        // them (`1 pass` / `pass 1`) against real scaffolds.
        //
        // And a `test` script must not be read as "this template has a frontend
        // npm build": a REST project with `npm run build` invoking a tool it
        // does not depend on is a broken script the developer did not ask for.
        const h = harness();

        await h.run(['app', '--runtime', runtime, '--template', 'rest']);

        const pkg = JSON.parse(h.fs.read('/work/app/package.json'));
        expect(pkg.devDependencies?.['@std/expect']).toBeUndefined();
        expect(pkg.devDependencies?.['@std/testing']).toBeUndefined();
        expect(pkg.scripts.test).toBe(
          runtime === 'bun'
            ? "bun test --env-file=.env.test --env-file=.env.test.local --path-ignore-patterns='**/*.e2e.test.ts'"
            : "tsx --test --test-force-exit '**/!(*.e2e).test.ts'",
        );
        expect(pkg.scripts.build).toBe(
          runtime === 'node' ? 'tsc --noEmit && setu build' : undefined,
        );
        expect(pkg.scripts.start).toBeDefined();
      });

      it('keeps the frontend build script for the template that has one', async () => {
        const h = harness();

        await h.run(['app', '--runtime', runtime, '--template', 'full-stack']);

        const pkg = JSON.parse(h.fs.read('/work/app/package.json'));
        expect(pkg.scripts.build).toBe(
          runtime === 'node'
            ? 'react-router typegen && react-router build && tsc --noEmit && setu build'
            : 'react-router typegen && react-router build',
        );
      });
    });

    describe(`--runtime ${runtime}`, () => {
      it('emits a package.json pinning the npm framework packages', async () => {
        const h = harness();
        await h.run(['app', '--runtime', runtime]);
        const manifest = JSON.parse(h.fs.read('/work/app/package.json'));
        expect(manifest.dependencies['@setu-ts/kernel']).toMatch(/^\^\d/);
      });

      it('writes no registry mapping, since the framework installs from npm', async () => {
        const h = harness();
        await h.run(['app', '--runtime', runtime]);
        // A Node project's .npmrc carries only the dependency-age cooldown —
        // never a registry override; a Bun project has no .npmrc at all, its
        // policy living in bunfig.toml.
        const npmrc = h.fs.has('/work/app/.npmrc') ? h.fs.read('/work/app/.npmrc') : '';
        expect(npmrc).not.toContain('registry');
      });

      it('emits a tsconfig that needs no decorator option', async () => {
        // Standard decorators are ordinary syntax to `tsc` and `tsx`; the
        // legacy option is deprecated in Deno and is stamped nowhere.
        const h = harness();
        await h.run(['app', '--runtime', runtime]);
        const tsconfig = JSON.parse(h.fs.read('/work/app/tsconfig.json'));
        expect(tsconfig.compilerOptions.experimentalDecorators).toBeUndefined();
        expect(tsconfig.compilerOptions.strict).toBe(true);
      });

      it('emits the serve entry and no deno.json', async () => {
        const h = harness();
        await h.run(['app', '--runtime', runtime]);
        expect(h.fs.read('/work/app/main.ts')).toContain(
          "app.start({ port: Number(runtime.env.PORT || '3000'), drainTimeoutMs: 10_000 })",
        );
        expect(h.fs.has('/work/app/deno.json')).toBe(false);
      });

      it('declares an npm dependency for every template package', async () => {
        const h = harness();
        await h.run(['app', '--runtime', runtime, '--template', 'rest']);
        const manifest = JSON.parse(h.fs.read('/work/app/package.json'));
        for (const pkg of ['kernel', 'common', 'runtime', 'openapi-plugin', 'exceptions']) {
          expect(manifest.dependencies[`@setu-ts/${pkg}`]).toMatch(/^\^\d/);
        }
      });
    });
  }

  describe('--runtime cloudflare-workers', () => {
    it('emits a wrangler.toml naming the project and entry', async () => {
      const h = harness();
      await h.run(['app', '--runtime', 'cloudflare-workers']);
      const wrangler = h.fs.read('/work/app/wrangler.toml');
      expect(wrangler).toContain('name = "app"');
      expect(wrangler).toContain('main = "src/index.ts"');
    });

    it('pins the compatibility date and enables request signals', async () => {
      const h = harness();
      await h.run(['app', '--runtime', 'cloudflare-workers']);
      const wrangler = h.fs.read('/work/app/wrangler.toml');

      expect(wrangler).toContain('compatibility_date = "2026-12-07"');
      expect(wrangler).toContain('compatibility_flags = ["nodejs_compat"]');
    });

    it('shows where platform bindings are declared', async () => {
      const h = harness();
      await h.run(['app', '--runtime', 'cloudflare-workers']);
      const wrangler = h.fs.read('/work/app/wrangler.toml');

      expect(wrangler).toContain('[[kv_namespaces]]');
      expect(wrangler).toContain('[[r2_buckets]]');
      expect(wrangler).toContain('cloudflare-plugin');
    });

    it('emits a fetch entry with no listen call', async () => {
      const h = harness();
      await h.run(['app', '--runtime', 'cloudflare-workers']);
      const entry = h.fs.read('/work/app/src/index.ts');
      expect(entry).toContain('export default {');
      expect(entry).toContain('async fetch(request: Request, env: Record<string, unknown>)');
      expect(entry).not.toContain('listen');
      expect(entry).not.toContain('port: 3000');
    });

    it('reads its plugin list from the shared config module', async () => {
      const h = harness();
      await h.run(['app', '--runtime', 'cloudflare-workers']);
      const entry = h.fs.read('/work/app/src/index.ts');
      expect(entry).toContain("import { createApp } from '../setu.config.ts'");
      expect(entry).not.toContain('createApplication');
    });

    it('defers start to the first request so no rejection goes unhandled', async () => {
      // A module-scope start() whose promise is awaited only later leaves a
      // window in which a rejection has no handler attached.
      const h = harness();
      await h.run(['app', '--runtime', 'cloudflare-workers']);
      const entry = h.fs.read('/work/app/src/index.ts');
      // Boot starts inside acquire(), which attaches its rejection handler
      // in the same expression, so a failed boot is never unhandled.
      expect(entry).toContain('const booted = acquire(env);');
      expect(entry).toContain('created.app.then(');
      expect(entry).not.toContain('??=');
    });

    it('emits no root main.ts', async () => {
      const h = harness();
      await h.run(['app', '--runtime', 'cloudflare-workers']);
      expect(h.fs.has('/work/app/main.ts')).toBe(false);
    });
  });

  describe('--dry-run', () => {
    it('performs zero writes and zero mkdirs', async () => {
      const h = harness();
      expect(await h.run(['app', '--dry-run'])).toBe(0);
      expect(h.fs.writes).toEqual([]);
      expect(h.fs.mkdirs).toEqual([]);
    });

    it('reports each path it would create', async () => {
      const h = harness();
      await h.run(['app', '--dry-run']);
      expect(h.out.text()).toContain('would create /work/app/package.json');
      expect(h.out.text()).not.toContain('AGENTS.md');
    });

    it.each([false, true])(
      'lists the brief --agents writes, workspace %s, with exact dry-run parity',
      async (workspace) => {
        const flags = ['--agents', ...(workspace ? ['--workspace'] : [])];
        const dry = harness();
        expect(await dry.run(['shop', ...flags, '--dry-run'])).toBe(0);
        expect(dry.fs.writes).toEqual([]);
        expect(dry.fs.mkdirs).toEqual([]);
        const planned = dry.out.lines
          .filter((line) => line.startsWith('would create '))
          .map((line) => line.slice('would create '.length));
        expect(planned).toContain('/work/shop/AGENTS.md');
        const real = harness();
        expect(await real.run(['shop', ...flags]), real.err.text()).toBe(0);
        expect(real.out.lines).toContain('created /work/shop/AGENTS.md');
        expect(planned.sort()).toEqual([...real.fs.projectWrites].sort());
      },
    );
  });

  it('refuses a workspace base port another local process already holds', async () => {
    const h = harness({}, () => Promise.resolve(false));
    expect(await h.run(['platform', '--workspace', '--port', '3000'])).toBe(1);
    expect(h.err.text()).toContain('Port 3000 is already in use');
    expect(h.fs.writes).toEqual([]);
  });

  describe('usage errors', () => {
    it('returns 2 when the project name is missing', async () => {
      const h = harness();
      expect(await h.run([])).toBe(2);
      expect(h.err.text()).toContain('new <project-name>');
    });

    it('returns 2 for an unsupported runtime', async () => {
      const h = harness();
      expect(await h.run(['app', '--runtime', 'solaris'])).toBe(2);
      expect(h.err.text()).toContain('Unknown runtime "solaris"');
      expect(h.fs.writes).toEqual([]);
    });

    it('returns 2 for a name that normalises to nothing', async () => {
      const h = harness();
      expect(await h.run(['___'])).toBe(2);
      expect(h.err.text()).toContain('Invalid project name');
      expect(h.fs.writes).toEqual([]);
    });

    // The project name is joined into a filesystem path, so a name carrying a
    // path separator would write the scaffold into an ancestor directory. The
    // guard rejects it before anything is planned — these are the negative
    // control for that refusal: each traversal name is refused with no writes.
    for (const name of ['..', '.', '../sibling', '../../..', 'a/b']) {
      it(`returns 2 and writes nothing for the traversal name ${JSON.stringify(name)}`, async () => {
        const h = harness();
        expect(await h.run([name])).toBe(2);
        expect(h.err.text()).toContain('Invalid project name');
        expect(h.err.text()).toContain('path separator');
        expect(h.fs.writes).toEqual([]);
      });
    }

    // A NUL byte and an over-long component pass the letter/separator rules and
    // reach the filesystem, which rejects them mid-flight as an error nothing
    // caught — an uncaught rejection, not a refusal. Both are refused here,
    // before any filesystem access.
    it('returns 2 for a name carrying a NUL byte', async () => {
      const h = harness();
      expect(await h.run(['ok\u0000'])).toBe(2);
      expect(h.err.text()).toContain('control character');
      expect(h.fs.writes).toEqual([]);
    });

    it('returns 2 for a name longer than a filename component', async () => {
      const h = harness();
      expect(await h.run(['a'.repeat(300)])).toBe(2);
      expect(h.err.text()).toContain('255 bytes');
      expect(h.fs.writes).toEqual([]);
    });

    // The refusal quotes the name as typed, so a CRLF inside it must render as
    // an escape: the message stays one line and cannot forge a standalone line
    // into the rendered output.
    it('renders a CRLF in a refused name as an escape, keeping it one line', async () => {
      const h = harness();
      expect(await h.run(['../sib\r\nINJECTED: scaffold complete'])).toBe(2);
      expect(h.err.lines).toHaveLength(1);
      expect(h.err.lines[0]).not.toContain('\r');
      expect(h.err.lines[0]).not.toContain('\n');
      expect(h.err.lines[0]).toContain('\\u000d\\u000aINJECTED');
    });

    // The project name is a directory, never an identifier: before M99e a
    // digit-leading or letterless project name scaffolded, and it must still.
    for (const name of ['3d-shop', '2048']) {
      it(`scaffolds the digit-leading project name ${JSON.stringify(name)}`, async () => {
        const h = harness();
        expect(await h.run([name])).toBe(0);
        expect(h.fs.projectWrites.some((path) => path.endsWith(`/${name}/package.json`))).toBe(
          true,
        );
      });
    }

    // `wrangler.toml` carries `name = "<kebab>"`, so a quote broke the TOML.
    it('returns 2 and writes nothing for a project name carrying a quote', async () => {
      const h = harness();
      expect(await h.run(['x"y', '--runtime', 'cloudflare-workers'])).toBe(2);
      expect(h.err.text()).toContain('Invalid project name');
      expect(h.fs.writes).toEqual([]);
    });

    it('scaffolds a dotted project name', async () => {
      const h = harness();
      expect(await h.run(['my.app'])).toBe(0);
    });

    it('returns 2 and writes nothing for a Windows traversal name', async () => {
      const h = harness();
      expect(await h.run(['..\\sibling'])).toBe(2);
      expect(h.err.text()).toContain('path separator');
      expect(h.fs.writes).toEqual([]);
    });

    it('returns 0 for --help, never a usage error', async () => {
      const h = harness();
      expect(await h.run(['--help'])).toBe(0);
      expect(h.out.text()).toContain('new <project-name>');
      expect(h.out.text()).toContain('(alias of --template rest --style class-based)');
      expect(h.fs.writes).toEqual([]);
    });

    it('lists every template in --help, from the registry', async () => {
      const h = harness();
      await h.run(['--help']);
      for (const template of listTemplates()) {
        expect(h.out.text()).toContain(template.name);
        expect(h.out.text()).toContain(template.description);
      }
    });

    it('returns 0 for -h', async () => {
      const h = harness();
      expect(await h.run(['-h'])).toBe(0);
    });

    it('treats a leading-dash name as a flag, not a project name', async () => {
      const h = harness();
      expect(await h.run(['---'])).toBe(2);
      expect(h.err.text()).toContain('new <project-name>');
    });
  });

  it('refuses to overwrite an existing project file and writes nothing', async () => {
    const h = harness({ '/work/app/README.md': 'MINE' });
    expect(await h.run(['app'])).toBe(1);
    expect(h.fs.writes).toEqual([]);
    expect(h.fs.read('/work/app/README.md')).toBe('MINE');
    expect(h.err.text()).toContain('/work/app already exists and is not empty');
  });

  it('returns 1 and reports the cause when the write fails', async () => {
    const fs = createFakeFs();
    const err = createRecorder();
    const code = await runNewCommand(parseArgs(['app']), {
      warnAboutAncestorManifest: () => {},
      secret: () => 'a'.repeat(64),
      fs: { ...fs, writeFile: () => Promise.reject(new Error('read-only fs')) },
      cwd: '/work',
      log: () => {},
      error: err.sink,
    });
    expect(code).toBe(1);
    expect(err.text()).toMatch(/^Failed to write .*owner\.json: read-only fs/);
  });

  it('reports a non-Error write failure', async () => {
    const fs = createFakeFs();
    const err = createRecorder();
    const code = await runNewCommand(parseArgs(['app']), {
      warnAboutAncestorManifest: () => {},
      secret: () => 'a'.repeat(64),
      fs: { ...fs, writeFile: () => Promise.reject('EROFS') },
      cwd: '/work',
      log: () => {},
      error: err.sink,
    });
    expect(code).toBe(1);
    expect(err.text()).toMatch(/^Failed to write .*owner\.json: EROFS/);
  });

  it('prints next steps naming the created project', async () => {
    const h = harness();
    await h.run(['my-app']);
    expect(h.out.text()).toContain('cd my-app');
    expect(h.out.text()).toContain('npm install && npm run start:dev');
  });

  const nextSteps: readonly (readonly [string, string])[] = [
    ['deno', 'deno task start'],
    ['node', 'npm install && npm run start:dev'],
    ['bun', 'bun install && bun run start:dev'],
    ['cloudflare-workers', 'npm install && npx wrangler dev'],
  ];

  for (const [runtime, expected] of nextSteps) {
    it(`prints the ${runtime} next step`, async () => {
      const h = harness();
      await h.run(['app', '--runtime', runtime]);
      expect(h.out.text()).toContain(expected);
    });
  }
});

describe('--workspace', () => {
  it('creates a monorepo root rather than a project', async () => {
    const h = harness();
    expect(await h.run(['acme', '--workspace'])).toBe(0);
    for (const file of ['package.json', 'setu.workspace.json', 'README.md', '.gitignore']) {
      expect(h.fs.has(`/work/acme/${file}`)).toBe(true);
    }
    // A root registers no plugins and starts no server.
    expect(h.fs.has('/work/acme/setu.config.ts')).toBe(false);
    expect(h.fs.has('/work/acme/main.ts')).toBe(false);
  });

  it('declares members by glob, so adding one rewrites nothing', async () => {
    const h = harness();
    await h.run(['acme', '--workspace']);
    const manifest = JSON.parse(h.fs.read('/work/acme/package.json')) as { workspaces?: string[] };
    // Services under apps/, libraries under libs/ — both declared at creation, so
    // neither kind of addition rewrites this file.
    expect(manifest.workspaces).toEqual(['apps/*', 'libs/*']);
  });

  it('opts the npm workspace root out of Scarf analytics (M113f audit R2-F6)', async () => {
    const h = harness();
    await h.run(['acme', '--workspace']);
    const manifest = JSON.parse(h.fs.read('/work/acme/package.json')) as {
      scarfSettings?: unknown;
    };
    // Scarf reads the root at INIT_CWD and ignores a member's own setting.
    expect(manifest.scarfSettings).toEqual({ enabled: false });
  });

  it('records the default base port', async () => {
    const h = harness();
    await h.run(['acme', '--workspace']);
    expect(JSON.parse(h.fs.read('/work/acme/setu.workspace.json'))).toMatchObject({
      basePort: 3000,
      members: [],
    });
  });

  it('records an explicit --port as the base port', async () => {
    const h = harness();
    expect(await h.run(['acme', '--workspace', '--port', '4100'])).toBe(0);
    expect(JSON.parse(h.fs.read('/work/acme/setu.workspace.json'))).toMatchObject({
      basePort: 4100,
    });
  });

  it('points at the add-a-service command as the next step', async () => {
    const h = harness();
    await h.run(['acme', '--workspace']);
    expect(h.out.text()).toContain('Created workspace acme');
    expect(h.out.text()).toContain('generate app orders');
  });

  it('writes nothing under --dry-run', async () => {
    const h = harness();
    expect(await h.run(['acme', '--workspace', '--dry-run'])).toBe(0);
    expect(h.fs.writes).toEqual([]);
    expect(h.out.text()).toContain('/work/acme/setu.workspace.json');
  });

  describe('refusals', () => {
    // A root has nothing to configure, so a template applied to it would be
    // silently dropped — the defect class `generate` once shipped with
    // `--runtime`.
    it('refuses --template, naming where the template belongs', async () => {
      const h = harness();
      expect(await h.run(['acme', '--workspace', '--template', 'rest'])).toBe(2);
      expect(h.err.text()).toContain('generate app <name> --template rest');
      expect(h.fs.writes).toEqual([]);
    });

    // Node and Bun host a workspace; Cloudflare Workers does not, and that is a
    // topology difference rather than a missing profile — each Worker is its own
    // deploy unit with its own wrangler.toml.
    it('accepts every runtime that can host a workspace', async () => {
      for (const runtime of ['deno', 'node', 'bun']) {
        const h = harness();
        expect(await h.run(['acme', '--workspace', '--runtime', runtime])).toBe(0);
        const manifest = JSON.parse(h.fs.read('/work/acme/setu.workspace.json')) as {
          runtime?: string;
        };
        expect(manifest.runtime).toBe(runtime);
      }
    });

    it('refuses Cloudflare Workers, naming why it is not a workspace target', async () => {
      const h = harness();
      expect(await h.run(['acme', '--workspace', '--runtime', 'cloudflare-workers'])).toBe(2);
      expect(h.err.text()).toContain('own deploy unit');
      expect(h.err.text()).toContain(
        `npx @setu-ts/cli@${VERSION} new acme --runtime cloudflare-workers`,
      );
      expect(h.fs.writes).toEqual([]);
    });

    it('refuses the retired independent DI switch', async () => {
      const h = harness();
      expect(await h.run(['acme', '--workspace', '--di'])).toBe(2);
      expect(h.err.text()).toContain('--style class-based');
      expect(h.fs.writes).toEqual([]);
    });

    it('refuses --depends-on on the root, which has no members yet', async () => {
      const h = harness();
      expect(await h.run(['acme', '--workspace', '--depends-on', 'orders'])).toBe(2);
      expect(h.err.text()).toContain('generate app');
      expect(h.fs.writes).toEqual([]);
    });

    for (const value of ['abc', '0', '70000', '30.5', '65536']) {
      it(`refuses --port ${value}`, async () => {
        const h = harness();
        expect(await h.run(['acme', '--workspace', '--port', value])).toBe(2);
        expect(h.err.text()).toContain('Invalid --port');
        expect(h.fs.writes).toEqual([]);
      });
    }

    // `parseArgs` cannot consume a flag-shaped token as a value, so `--port -1`
    // and a trailing `--port` both arrive as the boolean `true`. Testing for a
    // string value would let the number the user typed vanish in silence — the
    // exact class this milestone refuses everywhere else.
    for (const [label, argv] of [
      ['a negative number', ['acme', '--workspace', '--port', '-1']],
      ['no value at all', ['acme', '--workspace', '--port']],
    ] as const) {
      it(`refuses --port with ${label}`, async () => {
        const h = harness();
        expect(await h.dispatch([...argv])).toBe(2);
        expect(h.err.text()).toContain('Option --port needs a value');
        expect(h.fs.writes).toEqual([]);
        const direct = harness();
        expect(await direct.run([...argv])).toBe(2);
        expect(direct.fs.writes).toEqual([]);
      });
    }

    // `--transport` is the pre-M138 flag, and `--broker-url`/`--rpc` belong to a
    // workspace: accepting any of them would report success for a project that
    // registers nothing of the kind.
    for (const [flag, expected] of [
      ['--transport', '--transport no longer exists'],
      ['--transport-url', '--transport-url no longer exists'],
      ['--broker-url', '--broker-url applies to `setu new <name> --workspace`'],
      ['--rpc', '--rpc applies to `setu generate app <name>`'],
    ] as const) {
      it(`refuses ${flag} on a standalone project`, async () => {
        const h = harness();
        expect(await h.run(['acme', flag, 'redis'])).toBe(2);
        expect(h.err.text()).toContain(expected);
        expect(h.fs.writes).toEqual([]);
      });
    }

    it('refuses --port with no value on a standalone project too', async () => {
      const h = harness();
      expect(await h.run(['acme', '--port'])).toBe(2);
      expect(h.err.text()).toContain('--workspace');
      expect(h.fs.writes).toEqual([]);
    });

    // `--port` allocates MEMBER ports; a standalone project's entry binds the
    // port its own `main.ts` names, so accepting it would report success for a
    // project that ignores the number.
    it('refuses --port on a standalone project', async () => {
      const h = harness();
      expect(await h.run(['acme', '--port', '4100'])).toBe(2);
      expect(h.err.text()).toContain('--workspace');
      expect(h.fs.writes).toEqual([]);
    });
  });
});

describe('--workspace --broker', () => {
  /**
   * Scaffolds a workspace with the given flags.
   *
   * @param argv - Arguments after the project name
   * @returns The harness and the exit code
   */
  async function workspaceWith(argv: readonly string[]) {
    const h = harness();
    const code = await h.run(['acme', '--workspace', ...argv]);
    return { h, code };
  }

  it('records memory when no broker is named, so the default is explicit', async () => {
    const { h, code } = await workspaceWith([]);
    expect(code).toBe(0);
    expect(JSON.parse(h.fs.read('/work/acme/setu.workspace.json'))).toMatchObject({
      version: 2,
      broker: 'memory',
    });
  });

  for (const broker of ['memory', 'redis', 'rabbitmq', 'nats', 'kafka', 'pubsub', 'service-bus']) {
    it(`records the ${broker} broker`, async () => {
      const { h, code } = await workspaceWith(['--broker', broker]);
      expect(code).toBe(0);
      expect(JSON.parse(h.fs.read('/work/acme/setu.workspace.json'))).toMatchObject({ broker });
    });
  }

  it('describes the chosen broker in the workspace README', async () => {
    const { h } = await workspaceWith(['--broker', 'redis']);
    expect(h.fs.read('/work/acme/README.md')).toContain('share the **redis** broker');
    expect(h.fs.read('/work/acme/README.md')).toContain('Redis Streams');
  });

  it('records an endpoint override beside the broker', async () => {
    const { h, code } = await workspaceWith([
      '--broker',
      'redis',
      '--broker-url',
      'redis://shared:6379',
    ]);
    expect(code).toBe(0);
    expect(JSON.parse(h.fs.read('/work/acme/setu.workspace.json'))).toMatchObject({
      broker: 'redis',
      brokerUrl: 'redis://shared:6379',
    });
  });

  // The manifest states a CHOICE; restating a constant the CLI already holds
  // would invite the two to drift.
  it('omits the endpoint when it was not overridden', async () => {
    const { h } = await workspaceWith(['--broker', 'redis']);
    expect(JSON.parse(h.fs.read('/work/acme/setu.workspace.json')).brokerUrl).toBeUndefined();
  });

  describe('refusals', () => {
    it('refuses an unknown broker, naming every real one', async () => {
      const { h, code } = await workspaceWith(['--broker', 'carrier-pigeon']);
      expect(code).toBe(2);
      expect(h.err.text()).toContain('Unknown broker "carrier-pigeon"');
      expect(h.err.text()).toContain('rabbitmq');
      expect(h.fs.writes).toEqual([]);
    });

    // `http` and `grpc` were `--transport` values; they say how a service is
    // called, so the refusal points at the per-member flag.
    for (const style of ['http', 'grpc']) {
      it(`refuses --broker ${style}, naming generate app --rpc`, async () => {
        const { h, code } = await workspaceWith(['--broker', style]);
        expect(code).toBe(2);
        expect(h.err.text()).toContain(`"${style}" is how a service is called, not a broker`);
        expect(h.err.text()).toContain(`generate app <name> --rpc ${style}`);
        expect(h.fs.writes).toEqual([]);
      });
    }

    // The registry is a plain object: an inherited key must read as unknown.
    it('treats an inherited key as an unknown broker', async () => {
      for (const named of ['constructor', 'toString', '__proto__']) {
        const { h, code } = await workspaceWith(['--broker', named]);
        expect(code).toBe(2);
        expect(h.err.text()).toContain(`Unknown broker "${named}"`);
        expect(h.err.text()).not.toContain('native code');
      }
    });

    it('refuses --broker with no value', async () => {
      const h = harness();
      const code = await h.dispatch(['acme', '--workspace', '--broker']);
      expect(code).toBe(2);
      expect(h.err.text()).toContain('Option --broker needs a value');
      const direct = harness();
      expect(await direct.run(['acme', '--workspace', '--broker'])).toBe(2);
      expect(direct.err.text()).toContain('--broker needs a value:');
    });

    it('refuses --broker-url with no value', async () => {
      const h = harness();
      const code = await h.dispatch(['acme', '--workspace', '--broker', 'redis', '--broker-url']);
      expect(code).toBe(2);
      expect(h.err.text()).toContain('Option --broker-url needs a value');
      const direct = harness();
      expect(await direct.run(['acme', '--workspace', '--broker', 'redis', '--broker-url'])).toBe(
        2,
      );
      expect(direct.err.text()).toContain('--broker-url needs a value.');
    });

    // The in-process broker has nothing to address, so storing the URL would put
    // a value in the manifest no generated config ever reads.
    it('refuses --broker-url for memory, which has no endpoint', async () => {
      for (const argv of [
        ['--broker-url', 'redis://x:1'],
        ['--broker', 'memory', '--broker-url', 'redis://x:1'],
      ]) {
        const { h, code } = await workspaceWith(argv);
        expect(code).toBe(2);
        expect(h.err.text()).toContain('runs inside each member');
        expect(h.fs.writes).toEqual([]);
      }
    });

    it('refuses --broker-url for a cloud broker, naming its variable', async () => {
      const { h, code } = await workspaceWith(['--broker', 'pubsub', '--broker-url', 'x']);
      expect(code).toBe(2);
      expect(h.err.text()).toContain('read from PUBSUB_PROJECT_ID');
    });

    // M138: the pre-split flags are refused with the two that replaced them.
    for (const flag of ['--transport', '--transport-url']) {
      it(`refuses ${flag}, naming --broker and generate app --rpc`, async () => {
        const { h, code } = await workspaceWith([flag, 'redis']);
        expect(code).toBe(2);
        expect(h.err.text()).toContain(`${flag} no longer exists`);
        expect(h.err.text()).toContain('--broker <name>');
        expect(h.err.text()).toContain('generate app <name> --rpc grpc');
        expect(h.fs.writes).toEqual([]);
      });
    }

    it('refuses --rpc on a workspace root, naming generate app', async () => {
      const { h, code } = await workspaceWith(['--rpc', 'grpc']);
      expect(code).toBe(2);
      expect(h.err.text()).toContain('--rpc is chosen per member');
    });

    it('refuses --queue on a workspace, since the queue follows the broker', async () => {
      const { h, code } = await workspaceWith(['--queue', 'redis']);
      expect(code).toBe(2);
      expect(h.err.text()).toContain("a workspace's queue follows its broker");
    });
  });
});

// The primary non-interactive guarantee is that `ask` is OPTIONAL, not TTY
// detection: every gate reaches the CLI through an in-process runCli that
// passes none. These tests pin what that guarantee promises.
describe('the interactive seam on setu new', () => {
  /** A prompter that would fail the test the moment it is consulted. */
  const refusingPrompter = () => {
    let calls = 0;
    return {
      get calls() {
        return calls;
      },
      prompter: {
        select() {
          calls++;
          return Promise.resolve({ kind: 'unavailable' as const });
        },
      },
    };
  };

  it('produces a byte-identical file set with no ask as with --yes', async () => {
    // The default world must not depend on how it was reached: no prompter at
    // all (every gate) and an explicit --yes are the same scaffold.
    const plain = harness();
    expect(await plain.run(['svc', '--template', 'microservice'])).toBe(0);
    const yes = harness();
    expect(await yes.run(['svc', '--template', 'microservice', '--yes'])).toBe(0);

    const pathsOf = (h: Harness) =>
      h.fs.projectWrites
        .map((path) => [path, h.fs.read(path)] as const)
        .sort(([a], [b]) => (a < b ? -1 : 1));
    expect(pathsOf(yes)).toEqual(pathsOf(plain));
  });

  it('asks nothing under --yes even when a prompter is present', async () => {
    // The tracker is kept WHOLE, never destructured: `calls` is a getter, so
    // `const { calls } = …` snapshots it to 0 before the command runs and the
    // assertion below would pass however many questions were asked.
    const tracker = refusingPrompter();
    const fs = createFakeFs();
    const out = createRecorder();
    const err = createRecorder();
    const code = await runNewCommand(parseArgs(['svc', '--yes']), {
      warnAboutAncestorManifest: () => {},
      secret: () => 'a'.repeat(64),
      fs,
      cwd: '/work',
      log: out.sink,
      error: err.sink,
      ask: tracker.prompter,
    });
    expect(code).toBe(0);
    expect(tracker.calls).toBe(0);
  });

  it('still refuses --transport standalone and names the flags that do apply', async () => {
    const h = harness();
    expect(await h.run(['svc', '--transport', 'redis'])).toBe(2);
    expect(h.err.text()).toContain('--broker');
    expect(h.err.text()).toContain('--queue');
  });

  it('honors prompted answers by rewriting the flag record', async () => {
    const scripted = {
      select(question: string) {
        return Promise.resolve(
          question.startsWith('Template?')
            ? { kind: 'answer' as const, value: 'microservice' }
            : { kind: 'unavailable' as const },
        );
      },
    };
    const fs = createFakeFs();
    const code = await runNewCommand(parseArgs(['svc']), {
      warnAboutAncestorManifest: () => {},
      secret: () => 'a'.repeat(64),
      fs,
      cwd: '/work',
      log: () => {},
      error: () => {},
      ask: scripted,
    });
    expect(code).toBe(0);
    // The prompted template took effect through the ordinary pipeline.
    expect(fs.read('/work/svc/setu.config.ts')).toContain('MessagingPlugin()');
  });

  it('takes the same scaffold on bare Enter that --yes takes', async () => {
    // The default must not depend on whether a TTY is present. Enter used to
    // take listTemplates()'s first entry (`rest`) while `--yes` took
    // MINIMAL_HOST; this drives the REAL terminal prompter with bare Enters
    // and pins both worlds to one byte-identical file set.
    const enter = createFakeFs();
    const code = await runNewCommand(parseArgs(['svc']), {
      warnAboutAncestorManifest: () => {},
      secret: () => 'a'.repeat(64),
      fs: enter,
      cwd: '/work',
      log: () => {},
      error: () => {},
      ask: createTerminalPrompter(
        () => true,
        () => Promise.resolve(''),
        () => {},
      ),
    });
    expect(code).toBe(0);
    const yes = harness();
    expect(await yes.run(['svc', '--yes'])).toBe(0);
    const pathsOf = (fs: FakeFs) =>
      fs.projectWrites
        .map((path) => [path, fs.read(path)] as const)
        .sort(([a], [b]) => (a < b ? -1 : 1));
    expect(pathsOf(enter)).toEqual(pathsOf(yes.fs));
  });

  it('cancels with exit 130 before writing', async () => {
    const fs = createFakeFs();
    const errors: string[] = [];
    const code = await runNewCommand(parseArgs(['svc']), {
      warnAboutAncestorManifest: () => {},
      secret: () => 'a'.repeat(64),
      fs,
      cwd: '/work',
      log: () => {},
      error: (message) => errors.push(message),
      ask: { select: () => Promise.resolve({ kind: 'cancelled' }) },
    });
    expect(code).toBe(130);
    expect(fs.writes).toEqual([]);
    expect(errors).toEqual(['Cancelled; nothing was written.']);
  });

  it.each([
    [['svc', '--runtime', 'bogus'], 'Unknown runtime', 2],
    [['svc', '--redis-client', 'bogus'], 'Unknown --redis-client', 2],
    [
      ['svc', '--broker', 'memory', '--queue', 'memory', '--redis-client', 'ioredis'],
      'requires a Redis arm',
      2,
    ],
    [['../unsafe'], 'Invalid project name', 2],
    [['foo.bar', '--runtime', 'cloudflare-workers'], 'Invalid Workers project name', 2],
    [['svc', '--template', 'bogus'], 'Unknown template', 2],
    [['svc', '--template', 'rest', '--broker', 'redis'], '--broker', 2],
    [['svc', '--template', 'rest', '--queue', 'redis'], '--queue', 2],
    [['svc', '--workspace', '--template', 'rest'], 'workspace root registers no plugins', 2],
    [['taken'], 'already exists and is not empty', 1],
  ] as const)('refuses %j before the first new question', async (argv, message, exit) => {
    const fs = createFakeFs({ '/work/taken/owned.txt': 'mine' });
    const err = createRecorder();
    const tracker = refusingPrompter();
    expect(
      await runNewCommand(parseArgs(argv), {
        warnAboutAncestorManifest: () => {},
        secret: () => 'a'.repeat(64),
        fs,
        cwd: '/work',
        log: () => {},
        error: err.sink,
        ask: tracker.prompter,
      }),
    ).toBe(exit);
    expect(tracker.calls).toBe(0);
    expect(err.text()).toContain(message);
    expect(fs.writes).toEqual([]);
  });

  it('shows the interrupted-run hint before the first question, exactly as --yes does', async () => {
    // An earlier scaffold, interrupted: some of its files remain, each holding
    // the bytes a run writes there.
    const seeded = harness();
    expect(await seeded.run(['app', '--template', 'full-stack'])).toBe(0);
    const seed: Record<string, string> = {};
    for (const path of ['/work/app/main.ts', '/work/app/package.json'])
      seed[path] = seeded.fs.read(path);
    const err = createRecorder();
    const tracker = refusingPrompter();
    expect(
      await runNewCommand(parseArgs(['app', '--template', 'full-stack']), {
        warnAboutAncestorManifest: () => {},
        secret: () => 'a'.repeat(64),
        fs: createFakeFs(seed),
        cwd: '/work',
        log: () => {},
        error: err.sink,
        ask: tracker.prompter,
      }),
    ).toBe(1);
    expect(tracker.calls).toBe(0);
    expect(err.lines[0]).toContain('already exists and is not empty');
    expect(err.lines[1]).toContain('If an earlier run was interrupted');
    expect(err.lines[1]).toContain('delete /work/app and run this again.');

    // The same target through --yes prints the same lines.
    const yesErr = createRecorder();
    expect(
      await runNewCommand(parseArgs(['app', '--template', 'full-stack', '--yes']), {
        warnAboutAncestorManifest: () => {},
        secret: () => 'a'.repeat(64),
        fs: createFakeFs(seed),
        cwd: '/work',
        log: () => {},
        error: yesErr.sink,
      }),
    ).toBe(1);
    expect(yesErr.lines).toEqual(err.lines);
  });

  it('shows the same hint for an interrupted workspace before the first question', async () => {
    const seeded = harness();
    expect(await seeded.run(['ws', '--workspace'])).toBe(0);
    const seed: Record<string, string> = {};
    for (const path of seeded.fs.projectWrites) seed[path] = seeded.fs.read(path);
    const err = createRecorder();
    const tracker = refusingPrompter();
    expect(
      await runNewCommand(parseArgs(['ws', '--workspace']), {
        warnAboutAncestorManifest: () => {},
        secret: () => 'a'.repeat(64),
        fs: createFakeFs(seed),
        cwd: '/work',
        log: () => {},
        error: err.sink,
        ask: tracker.prompter,
      }),
    ).toBe(1);
    expect(tracker.calls).toBe(0);
    expect(err.lines[0]).toContain('/work/ws already exists and is not empty');
    expect(err.lines[1]).toContain('If an earlier run was interrupted');
    expect(err.lines[1]).toContain('delete /work/ws and run this again.');
  });

  it('refuses a non-empty target before the first question when the supplied flags cannot plan', async () => {
    // `--dotenv` needs a ConfigPlugin template; with no `--template` the plan
    // is refused, so the target check holds no bytes to compare and the plain
    // refusal stands — still before the first question.
    const fs = createFakeFs({ '/work/svc/owned.txt': 'mine' });
    const err = createRecorder();
    const tracker = refusingPrompter();
    expect(
      await runNewCommand(parseArgs(['svc', '--dotenv', '.env']), {
        warnAboutAncestorManifest: () => {},
        secret: () => 'a'.repeat(64),
        fs,
        cwd: '/work',
        log: () => {},
        error: err.sink,
        ask: tracker.prompter,
      }),
    ).toBe(1);
    expect(tracker.calls).toBe(0);
    expect(err.text()).toContain('/work/svc already exists and is not empty');
    expect(err.text()).not.toContain('delete /work/svc');
    expect(fs.writes).toEqual([]);
  });

  it('scaffolds the console logger on Workers without asking a one-choice question', async () => {
    const fs = createFakeFs();
    const err = createRecorder();
    const tracker = refusingPrompter();
    expect(
      await runNewCommand(
        parseArgs([
          'svc',
          '--runtime',
          'cloudflare-workers',
          '--template',
          'rest',
          '--style',
          'functional',
        ]),
        {
          warnAboutAncestorManifest: () => {},
          secret: () => 'a'.repeat(64),
          fs,
          cwd: '/work',
          log: () => {},
          error: err.sink,
          ask: tracker.prompter,
        },
      ),
      err.text(),
    ).toBe(0);
    expect(tracker.calls).toBe(0);
    expect(fs.read('/work/svc/setu.config.ts')).toContain("transport: 'console'");
  });
});

it('escapes shell metacharacters in a relative scaffold destination', async () => {
  const h = harness();
  expect(await h.run(['my-app', '--dir', 'space $dir'])).toBe(0);
  expect(h.out.lines).toContain('  cd space\\ \\$dir/my-app');
  expect(h.fs.has('/work/space $dir/my-app/package.json')).toBe(true);
});
