/**
 * M113d §3.5 — build and boot the CLI's own Workers templates.
 *
 * V9-1 reached users through these templates, and §3.4 bundles packages, not
 * projects: the generated entry, Vite's server build and `wrangler.toml` are
 * only exercised here. Every template is scaffolded against the registry
 * overlay (the M111d mechanism every Node e2e uses — the tree's own packed
 * tarballs, which is what npm serves after the cut), installed with plain
 * `npm install`, and bundled with `npx wrangler deploy --dry-run --outdir`,
 * which for `full-stack` runs the project's build through the `[build]`
 * stanza. Two projects are then booted under `wrangler dev`, on real
 * workerd — V9-23 and the full-stack startup failures are properties of
 * workerd, and no fake can show them:
 *
 * - `rest`, with `setu add database` and `setu add cloudflare` applied and a
 *   route behind `cacheApiMiddleware`, booted TWICE from one install: WIRED —
 *   the runtime plugin threads `waitUntil` and the plugin reads its sink, and
 *   the test wraps that sink so the boot's output proves the cache MISS's
 *   background write reached the platform — then HOSTLESS, after the
 *   `.wrangler` cache is removed: the runtime plugin carries no sink and the
 *   factory parameter is underscored. The second boot is the only real-workerd
 *   proof of the plugin's hostless await (V9-23: an empty body under 200 +
 *   HIT). In both, `/` and `/health` answer 200 and the cached route answers
 *   its full body on a second request with `X-Cache-Api: HIT`.
 * - `full-stack`, pristine: `/` answers SSR HTML, `/health` reports `up`,
 *   and the client entry chunk under `/assets/` answers 200
 *   `text/javascript` (§3.10).
 *
 * The `rest` case keeps the `CloudflarePlugin` call `setu add cloudflare`
 * writes and pastes only the `DatabasePlugin` line it prints; each boot then
 * rewrites the runtime call — the wired one wraps the threaded sink in a
 * logging wrapper, the hostless one drops it — each rewrite asserted to have
 * changed the file, so the bundle proves that the edits and the printed line
 * compile and boot in the project they are made for.
 *
 * Guarded like `workers-install-e2e`: skips without `npm` off CI, fails on
 * CI.
 *
 * @module
 */
import { spawn } from 'node:child_process';
import * as nodeFs from 'node:fs/promises';
import { delimiter } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createNodeRuntimeServices } from '@setu-ts/runtime';
import { run as runProcess, tempDir, unusedPort } from '../../../../test/node-helpers.ts';
import { runCli } from '../../src/cli.ts';
import { npmInstall, type RegistryOverlay, runIn, startOverlay } from '../fixtures/node-project.ts';

/** Whether `npm` can be spawned on this machine. */
async function npmAvailable(): Promise<boolean> {
  try {
    const { success } = await runProcess('npm', {
      args: ['--version'],
      stdout: 'null',
      stderr: 'null',
    });
    return success;
  } catch {
    return false;
  }
}

const onCi = process.env['CI'] === 'true';
const hasNpm = await npmAvailable();
const skip = !hasNpm && !onCi;

/**
 * A case scaffolds, installs, bundles and may boot a project, so it outlives
 * the suite's 30 s default by far.
 */
const CASE_TIMEOUT_MS = 900_000;

/**
 * The fixed line the wired boot's sink wrapper logs: the marker the cache
 * MISS's background write leaves in `wrangler dev`'s output when the write
 * was handed to the platform sink threaded through `RuntimePlugin`. The
 * string names no request and carries no value — it only proves the sink ran.
 * The wrapper in the generated config builds it at runtime from its parts
 * (`['SETU', 'WAITUNTIL', 'SINK', 'CALLED'].join('_')`), so a source echo —
 * an esbuild code frame over the wrapper line — cannot contain the joined
 * literal and satisfy the output check.
 */
const WAITUNTIL_MARKER = 'SETU_WAITUNTIL_SINK_CALLED';

const runtime = createNodeRuntimeServices();

let overlay: RegistryOverlay;
let root = '';

beforeAll(async () => {
  overlay = await startOverlay();
}, CASE_TIMEOUT_MS);
afterAll(async () => {
  await overlay?.close();
});
beforeEach(async () => {
  root = await tempDir({ dir: '.tmp', prefix: 'setu-workers-bundle-' });
});
afterEach(async () => {
  await nodeFs.rm(root, { recursive: true }).catch(() => {});
});

/** Runs the in-process CLI with the given working directory. */
async function run(args: readonly string[], cwd: string): Promise<number> {
  return await runCli(args, {
    fs: runtime.fs!,
    cwd,
    now: () => runtime.now(),
    log: () => {},
    error: () => {},
  });
}

/**
 * Scaffolds one Workers template, installs it from the overlay, and hands
 * back the project directory.
 *
 * @param template - The template name
 * @returns The installed project directory
 */
async function scaffold(template: string): Promise<string> {
  expect(
    await run(['new', 'edge', '--template', template, '--runtime', 'cloudflare-workers'], root),
  ).toBe(0);
  const project = `${root}/edge`;
  const install = await npmInstall(project, overlay);
  expect(install.code, install.output).toBe(0);
  return project;
}

/**
 * Bundles a project the way a deploy would, without uploading: for
 * `full-stack` this runs the `[build]` stanza (the React Router server and
 * client builds) before the Worker bundle, which is the seam §3.10 exists
 * for.
 *
 * @param project - The installed project directory
 */
async function wranglerDryRun(project: string): Promise<void> {
  const { code, output } = await runIn(
    project,
    'npx',
    ['wrangler', 'deploy', '--dry-run', '--outdir', '.wrangler-dry-run'],
    overlay,
  );
  expect({ code, tail: output.slice(-4000) }).toMatchObject({ code: 0 });
}

/** A running `npx wrangler dev`, killed as a whole process group. */
interface StartedDev {
  readonly status: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  readonly output: () => string;
  signal(signal: NodeJS.Signals): void;
}

/**
 * Starts `npx wrangler dev` on an ephemeral port in a process group of its
 * own, since `npx` and `wrangler` each run the dev server in a child.
 *
 * @param project - The installed project directory
 * @param port - The port to serve on
 */
function startWranglerDev(project: string, port: number): StartedDev {
  const child = spawn('npx', ['wrangler', 'dev', '--ip', '127.0.0.1', '--port', String(port)], {
    cwd: project,
    env: {
      ...process.env,
      PATH: `${project}/node_modules/.bin${delimiter}${process.env['PATH'] ?? ''}`,
      NPM_CONFIG_REGISTRY: overlay.url,
      NPM_CONFIG_FUND: 'false',
      NPM_CONFIG_AUDIT: 'false',
      NPM_CONFIG_UPDATE_NOTIFIER: 'false',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  let output = '';
  child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
  const status = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    child.once('close', (code, signal) => resolve({ code, signal })),
  );
  return {
    status,
    output: () => output,
    signal(signal) {
      const pid = child.pid;
      if (pid === undefined) return;
      try {
        if (process.platform === 'win32') {
          spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
        } else {
          process.kill(-pid, signal);
        }
      } catch {
        // The group is already gone; its status and output remain.
      }
    },
  };
}

/** Polls `origin` until it answers, or gives up. */
async function waitForServer(origin: string, attempts = 900): Promise<boolean> {
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const response = await fetch(`${origin}/`);
      await response.body?.cancel();
      return true;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  return false;
}

/**
 * Boots an installed project under `wrangler dev` and hands its origin to a
 * caller that drives it, then kills the process group.
 *
 * @param project - The installed project directory
 * @param drive - Called once the project is serving
 * @returns What `drive` returned, and everything the process wrote
 * @throws {Error} If the project never serves, or `drive` rejects
 */
async function withWranglerDev<T>(
  project: string,
  drive: (origin: string) => Promise<T>,
): Promise<{ readonly result: T; readonly output: string }> {
  const port = await unusedPort();
  const server = startWranglerDev(project, port);
  const origin = `http://127.0.0.1:${port}`;
  const served = await Promise.race([waitForServer(origin), server.status.then(() => false)]);
  let result: T | undefined;
  let failure: unknown;
  if (served) {
    try {
      result = await drive(origin);
    } catch (error) {
      failure = error;
    }
  }
  server.signal('SIGTERM');
  await server.status;
  if (!served) throw new Error(`wrangler dev never served ${origin}:\n${server.output()}`);
  if (failure !== undefined) throw failure;
  return { result: result!, output: server.output() };
}

/**
 * Finishes the generated `rest` configuration `setu add` left: registers the
 * printed `DatabasePlugin` line and puts one route behind `cacheApiMiddleware`.
 *
 * `setu add cloudflare` writes the bare `CloudflarePlugin({ env })`, which
 * reads the sink the scaffold's `RuntimePlugin` threads. The two boots differ
 * in that call: `wired` wraps the threaded sink so the boot's output proves
 * the platform sink was actually handed the cache write, and `hostless` drops
 * the threading and underscores the factory parameter (V9-23's reproduction).
 *
 * @param project - The scaffolded project directory
 * @param source - The configuration as `setu add` left it
 */
async function wireRestConfig(
  project: string,
  source: string,
  wiring: 'wired' | 'hostless',
): Promise<void> {
  let out = source;

  const registration = 'CloudflarePlugin({ env })';
  const parameter = 'waitUntil?: (promise: Promise<unknown>) => void,';
  const cloudflareImport = "import { CloudflarePlugin } from '@setu-ts/cloudflare-plugin';";
  expect(out, 'setu add cloudflare did not register CloudflarePlugin').toContain(registration);
  expect(out, 'setu add cloudflare did not import CloudflarePlugin').toContain(cloudflareImport);
  // The scaffold already declares the parameter the call falls back through,
  // so there is no `_waitUntil` rename left to do.
  expect(out).toContain(`  ${parameter}`);
  expect(out).not.toContain('_waitUntil?:');
  // The runtime call both rewrites below anchor on, asserted present so a
  // rewrite that matched nothing fails here rather than proving nothing.
  const threadedRuntime =
    'RuntimePlugin({ env, ...(waitUntil ? { waitUntil } : {}), maxBodyBytes: 1_048_576 })';
  expect(out, 'the generated config lost its runtime sink threading').toContain(threadedRuntime);
  if (wiring === 'wired') {
    // The sink is the one thing this boot must PROVE was used: wrap the
    // platform sink so every hand-off logs a marker before delegating. The
    // marker is built at runtime from its parts, so the literal the wrapper
    // logs exists in no source the bundle could echo back. The cache MISS is
    // the only caller of the sink in this application (no plugin defers
    // per-request cleanup), so the marker in the boot's output — exactly
    // once — is the MISS write having been handed to the platform, not
    // awaited inline. The rewrite must change the file, or the boot repeats
    // the scaffold's own wiring and proves nothing.
    out = out.replace(
      threadedRuntime,
      `RuntimePlugin({ env, ...(waitUntil ? { waitUntil: (promise: Promise<unknown>) => { console.log(['SETU', 'WAITUNTIL', 'SINK', 'CALLED'].join('_')); waitUntil(promise); } } : {}), maxBodyBytes: 1_048_576 })`,
    );
    expect(out, 'the sink instrumentation did not change the config').toContain(
      "['SETU', 'WAITUNTIL', 'SINK', 'CALLED'].join('_')",
    );
  } else {
    // V9-23's reproduction, on real workerd: NO sink anywhere. The runtime
    // plugin drops the platform sink and the factory parameter goes back to the
    // underscore form nothing reads, so only the cloudflare plugin's hostless
    // await is left.
    out = out
      .replace(threadedRuntime, 'RuntimePlugin({ env, maxBodyBytes: 1_048_576 })')
      .replace(`  ${parameter}`, `  _${parameter}`);
    expect(out, 'the hostless rewrite did not change the config').not.toContain(threadedRuntime);
  }
  out = out.replace(
    cloudflareImport,
    "import { CloudflarePlugin, cacheApiMiddleware } from '@setu-ts/cloudflare-plugin';\nimport { DatabasePlugin } from '@setu-ts/database-plugin';",
  );

  const pluginAnchor = '...GENERATED_PLUGINS,';
  const anchorIndex = out.indexOf(pluginAnchor);
  expect(anchorIndex, 'the generated config lost its plugin anchor').toBeGreaterThanOrEqual(0);
  const lineStart = out.lastIndexOf('\n', anchorIndex) + 1;
  const indent = out.slice(lineStart, anchorIndex);
  out =
    out.slice(0, anchorIndex) +
    `DatabasePlugin({ type: 'memory' }),\n${indent}` +
    out.slice(anchorIndex);

  const routeRe =
    /^([ \t]*)app\.router\.get\('\/', \(ctx\) => ctx\.response\.json\(\{ message: 'Hello, World!' \}\)\);$/m;
  expect(out, 'the generated config lost its hello-world route').toMatch(routeRe);
  out = out.replace(
    routeRe,
    (_match, lead: string) =>
      `${lead}app.router.get('/', (ctx) => ctx.response.json({ message: 'Hello, World!' }));\n` +
      `${lead}app.router.get('/cached', {\n` +
      `${lead}  handler: (ctx) => ctx.response.json({ message: 'cached-body', n: 1 }),\n` +
      `${lead}  // ttlSeconds gives the stored copy a Cache-Control, which the\n` +
      `${lead}  // platform's Cache API requires before a stored entry will match.\n` +
      `${lead}  middleware: [cacheApiMiddleware({ ttlSeconds: 300 })],\n` +
      `${lead}});`,
  );

  await nodeFs.writeFile(`${project}/setu.config.ts`, out);
}

/**
 * Boots the wired `rest` project and asserts `/`, `/health` and an edge-cache
 * HIT whose body is byte-identical to the MISS that stored it.
 *
 * @param project - The installed, wired project directory
 * @returns Everything the boot wrote, for the caller's sink assertion
 */
async function assertRestServesAndCaches(project: string): Promise<string> {
  const { result, output } = await withWranglerDev(project, async (origin) => {
    const home = await fetch(`${origin}/`);
    const homeBody = await home.text();
    const health = await fetch(`${origin}/health`);
    const healthBody = await health.text();
    const first = await fetch(`${origin}/cached`);
    const firstBody = await first.text();
    // With a host the write settles in the background, after the response;
    // a moment lets it land before the second request asks for the HIT.
    await new Promise((resolve) => setTimeout(resolve, 500));
    const second = await fetch(`${origin}/cached`);
    const secondBody = await second.text();
    return {
      homeStatus: home.status,
      homeBody,
      healthStatus: health.status,
      healthBody,
      firstHeader: first.headers.get('x-cache-api'),
      firstBody,
      secondStatus: second.status,
      secondHeader: second.headers.get('x-cache-api'),
      secondBody,
    };
  });

  expect(result.homeStatus, output).toBe(200);
  expect(result.homeBody, output).toContain('Hello, World!');
  expect(result.healthStatus, output).toBe(200);
  expect(result.healthBody, output).toContain('"status"');
  expect(result.firstHeader, output).toBe('MISS');
  expect(result.firstBody, output).toContain('cached-body');
  expect(result.secondStatus, output).toBe(200);
  expect(result.secondHeader, output).toBe('HIT');
  // The full body, replayed from the edge cache: byte-identical. V9-23 was an
  // empty body here, under a 200 and a HIT.
  expect(result.secondBody, output).toBe(result.firstBody);
  return output;
}

describe("the CLI's Workers templates build and boot on workerd", () => {
  it(
    'serves an ordinary route after adding OpenAPI to a Workers project',
    { timeout: CASE_TIMEOUT_MS, skip },
    async () => {
      expect(await run(['new', 'edge', '--runtime', 'cloudflare-workers'], root)).toBe(0);
      const project = `${root}/edge`;
      expect(await run(['add', 'openapi'], project)).toBe(0);
      const install = await npmInstall(project, overlay);
      expect(install.code, install.output).toBe(0);
      const { result, output } = await withWranglerDev(project, async (origin) => {
        const response = await fetch(`${origin}/`);
        await response.body?.cancel();
        return response.status;
      });
      expect(result, output).toBe(200);
    },
  );

  it(
    'generated feature module bundles and type-checks with its generated tests',
    { timeout: CASE_TIMEOUT_MS, skip },
    async () => {
      const project = await scaffold('rest');
      expect(await run(['generate', 'module', 'invoices', '--adopt-controllers'], project)).toBe(0);
      const files = await nodeFs.readdir(`${project}/src/modules/invoices`);
      // V10-23: Workers modules run under `tsx --test` like every other target,
      // so both test files are emitted and `tsc --noEmit` must accept them.
      expect(files).toContain('invoices.test.ts');
      expect(files).toContain('invoices.e2e.test.ts');
      expect(await nodeFs.readFile(`${project}/setu.config.ts`, 'utf8')).toContain(
        'registerModules(app.router, app.services)',
      );
      const checked = await runIn(project, 'npm', ['run', 'check'], overlay);
      expect(checked.code, checked.output).toBe(0);
      await wranglerDryRun(project);
    },
  );

  for (const template of ['microservice', 'class-based'] as const) {
    it(
      `wrangler deploy --dry-run bundles --template ${template}`,
      {
        timeout: CASE_TIMEOUT_MS,
        skip,
      },
      async () => {
        const project = await scaffold(template);
        await wranglerDryRun(project);
      },
    );
  }

  it(
    'rest: setu add database + cloudflare, a route behind cacheApiMiddleware; wrangler dev serves /, /health and a HIT',
    {
      timeout: CASE_TIMEOUT_MS,
      skip,
    },
    async () => {
      const project = await scaffold('rest');
      expect(await run(['add', 'database'], project)).toBe(0);
      expect(await run(['add', 'cloudflare'], project)).toBe(0);
      const manifest = JSON.parse(await nodeFs.readFile(`${project}/package.json`, 'utf8')) as {
        dependencies: Record<string, string>;
      };
      expect(manifest.dependencies['@setu-ts/database-plugin']).toBeDefined();
      expect(manifest.dependencies['@setu-ts/cloudflare-plugin']).toBeDefined();
      // `setu add` pins the package and reports the install command rather than
      // spawning it, so the two pins need their own install before the bundle
      // can resolve them.
      const reinstall = await npmInstall(project, overlay);
      expect(reinstall.code, reinstall.output).toBe(0);
      const generated = await nodeFs.readFile(`${project}/setu.config.ts`, 'utf8');

      await wireRestConfig(project, generated, 'wired');
      await wranglerDryRun(project);
      // The wired boot proves the SINK was used, not merely that a write
      // landed: the wrapper on the platform sink logs WAITUNTIL_MARKER when
      // the MISS's background write is handed over — and the MISS is this
      // application's only caller of the sink. Exactly once, not merely at
      // least once: a second marker would mean a per-request caller appeared,
      // and the wrapper builds the marker at runtime, so the one occurrence
      // cannot be a source echo. The hostless boot has no wrapper; its
      // full-body HIT check is what still catches V9-23.
      const wiredOutput = await assertRestServesAndCaches(project);
      expect(wiredOutput.split(WAITUNTIL_MARKER)).toHaveLength(2);

      // A fresh cache: wrangler dev persists `caches.default` under .wrangler,
      // and a HIT left by the first boot would satisfy the second. The second
      // boot is HOSTLESS — the runtime plugin carries no sink and the factory
      // parameter is underscored — which is the only real-workerd proof that
      // the plugin's hostless await caches a full body (V9-23). The cold boot
      // must serve and cache exactly the same.
      await nodeFs.rm(`${project}/.wrangler`, { recursive: true, force: true });
      await wireRestConfig(project, generated, 'hostless');
      await assertRestServesAndCaches(project);
    },
  );

  it(
    'rest: setu add telemetry, websocket, mail ses and auth; the bundle boots and /health answers 200',
    { timeout: CASE_TIMEOUT_MS, skip },
    async () => {
      const project = await scaffold('rest');
      expect(await run(['add', 'telemetry'], project)).toBe(0);
      expect(await run(['add', 'websocket'], project)).toBe(0);
      // The SES arm prints on Workers — its reachability probe cannot answer
      // without AWS credentials — so this installs the package with no
      // registration; the bundle and /health below do not depend on it.
      expect(await run(['add', 'mail', '--provider', 'ses'], project)).toBe(0);
      // The signing secret the auth registration reads: on Workers the file is
      // `.dev.vars`, the one `wrangler dev` loads into the Worker env, and
      // `add auth` writes AuthPlugin only for a value 32 bytes or longer.
      await nodeFs.writeFile(`${project}/.dev.vars`, `JWT_SECRET=${'a'.repeat(32)}\n`);
      expect(await run(['add', 'auth'], project)).toBe(0);
      // `setu add` pins the packages and reports the install command rather than
      // spawning it, so the pins need their own install before the bundle.
      const reinstall = await npmInstall(project, overlay);
      expect(reinstall.code, reinstall.output).toBe(0);
      const checked = await runIn(project, 'npm', ['run', 'check'], overlay);
      expect(checked.code, checked.output).toBe(0);
      await wranglerDryRun(project);
      const { result, output } = await withWranglerDev(project, async (origin) => {
        const health = await fetch(`${origin}/health`);
        const healthBody = await health.text();
        return { healthStatus: health.status, healthBody };
      });
      expect(result.healthStatus, output).toBe(200);
      expect(result.healthBody, output).toContain('"status"');
    },
  );

  it(
    'full-stack: pristine, wrangler dev serves SSR HTML, /health and the client entry chunk',
    {
      timeout: CASE_TIMEOUT_MS,
      skip,
    },
    async () => {
      const project = await scaffold('full-stack');
      await wranglerDryRun(project);

      const { result, output } = await withWranglerDev(project, async (origin) => {
        const home = await fetch(`${origin}/`);
        const homeBody = await home.text();
        const health = await fetch(`${origin}/health`);
        const healthBody = await health.text();
        // The SSR document names the client entry chunk under /assets/ via a
        // modulepreload link (or a script src); the name is hashed, so read it
        // from the document rather than guess it.
        const asset =
          [...homeBody.matchAll(/href="\/assets\/[^"]+\.js"/g)].map((match) =>
            (match[0] as string).slice(6, -1),
          )[0] ??
          [...homeBody.matchAll(/src="\/assets\/[^"]+\.js"/g)].map((match) =>
            (match[0] as string).slice(5, -1),
          )[0];
        let assetStatus = 0;
        let assetType = '';
        if (asset !== undefined) {
          const chunk = await fetch(`${origin}${asset}`);
          assetStatus = chunk.status;
          assetType = chunk.headers.get('content-type') ?? '';
          await chunk.body?.cancel();
        }
        return {
          homeStatus: home.status,
          homeBody,
          healthStatus: health.status,
          healthBody,
          asset,
          assetStatus,
          assetType,
        };
      });

      expect(result.homeStatus, output).toBe(200);
      expect(result.homeBody, output).toContain('<html');
      expect(result.healthStatus, output).toBe(200);
      expect(result.healthBody, output).toContain('"status"');
      expect(result.asset, output).toBeDefined();
      expect(result.assetStatus, output).toBe(200);
      expect(result.assetType, output).toContain('text/javascript');
    },
  );
});
