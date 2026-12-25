import { describe, expect, it } from 'vitest';
import { TELEMETRY_PRELOAD_CONTENTS } from '../../src/templates/telemetry-preload.ts';
import { VERSION } from '../../src/version.ts';
import baseline from '../fixtures/redis-develop-outputs.json' with { type: 'json' };
import { redisDefaultOutputs } from '../fixtures/redis-default-outputs.ts';
import { createFakeFs } from '../fixtures/fake-fs.ts';
import { runCli } from '../../src/cli.ts';
import { parseArgs } from '../../src/args.ts';
import { resolveNewChoices } from '../../src/commands/new-interactive.ts';
import { readWorkspaceManifest, WORKSPACE_MANIFEST } from '../../src/workspace/manifest.ts';
import { brokerSpec } from '../../src/workspace/transport.ts';
import { withClientDependencies, CLIENT_RANGES } from '../../src/templates/client-dependencies.ts';
import {
  exposureParagraph,
  renderLocalTransportSection,
  resolveHost,
} from '../../src/templates/project-files.ts';
import { MINIMAL_HOST } from '../../src/templates/minimal.ts';
import {
  renderReleaseAgeBunInstall,
  renderReleaseAgeNpmrc,
} from '../../src/templates/root-settings.ts';
import { BUN_WORKSPACE_CONFIG } from '../../src/workspace/library.ts';
import { nodeRedisClientCall } from '../../src/templates/node-redis.ts';
import { renderTestAppSupport } from '../../src/schematics/test-harness.ts';
import { formatForTarget } from '../../src/utils/prettier-format.ts';
import { wrapProse } from '../../src/utils/wrap-prose.ts';

function harness() {
  const fs = createFakeFs();
  const errors: string[] = [];
  return {
    fs,
    errors,
    run: (args: readonly string[]) =>
      runCli(args, {
        fs,
        cwd: '/work',
        now: () => 0,
        log: () => {},
        error: (line) => errors.push(line),
      }),
  };
}

const VERSION_PIN = new RegExp(
  String.raw`(@setu-ts/[a-z0-9-]+@\^?|\x22@setu-ts/[a-z0-9-]+\x22: \x22\^?)\d+\.\d+\.\d+`,
  'g',
);

describe('node-redis CLI', () => {
  it('renders the client call in the layout each project formatter keeps', () => {
    // Short single-line read: one line.
    expect(nodeRedisClientCall("process.env.REDIS_URL || 'redis://127.0.0.1:6379'")).toBe(
      "nodeRedisClient(process.env.REDIS_URL || 'redis://127.0.0.1:6379')",
    );
    // A two-line read continues at 10 for a property at 8: the argument moves one level in.
    expect(
      nodeRedisClientCall("process.env.REDIS_URL ||\n          'redis://127.0.0.1:6379'"),
    ).toBe(
      "nodeRedisClient(\n          process.env.REDIS_URL ||\n            'redis://127.0.0.1:6379',\n        )",
    );
    // A single-line read too wide for column 10 after `client: ` wraps as deno fmt does.
    const read = "config.get<string>('REDIS_URL', { default: 'redis://127.0.0.1:6379' })";
    expect(nodeRedisClientCall(read)).toBe(`nodeRedisClient(\n          ${read},\n        )`);
  });

  it('keeps the node-redis configuration classifiable: setu check is clean and the helper is local', async () => {
    const h = harness();
    expect(
      await h.run([
        'new',
        'svc',
        '--template',
        'microservice',
        '--broker',
        'redis',
        '--redis-client',
        'node-redis',
        '--devtool',
      ]),
    ).toBe(0);
    const config = h.fs.read('/work/svc/setu.config.ts');
    // No third-party import in the configuration: the classifier refuses one.
    expect(config).not.toMatch(/from ['"]redis['"]/);
    expect(config).toContain("import { nodeRedisClient } from './src/node-redis.ts';");
    expect(config).toContain("import { DEVTOOL_SOURCES } from './src/devtool/diagnostics.ts';");
    const helper = h.fs.read('/work/svc/src/node-redis.ts');
    expect(helper).toContain(
      "import { fromNodeRedis, type NodeRedisAdapter } from '@setu-ts/common';",
    );
    // `redis` loads on the first connect, after TelemetryPlugin registers its
    // instrumentation: a static import would load it with the configuration.
    expect(helper).not.toMatch(/from ['"]redis['"]/);
    expect(helper).toContain("const { createClient } = await import('redis');");
    expect(helper).toContain('return createClient({ url });');
    const out: string[] = [];
    const check = await runCli(['check', '--dir', '/work/svc'], {
      fs: h.fs,
      cwd: '/work',
      now: () => 0,
      log: (line) => out.push(line),
      error: (line) => out.push(line),
    });
    expect(check, out.join('\n')).toBe(0);
    expect(out.join('\n')).not.toContain('unclassifiable');
    expect(out.join('\n')).toContain('0 error(s), 0 warning(s)');
  });

  it('omits redisClient for an explicit ioredis workspace', async () => {
    const h = harness();
    expect(
      await h.run(['new', 'ws', '--workspace', '--broker', 'redis', '--redis-client', 'ioredis']),
    ).toBe(0);
    expect(JSON.parse(h.fs.read(`/work/ws/${WORKSPACE_MANIFEST}`))).not.toHaveProperty(
      'redisClient',
    );
  });

  it('refuses --redis-client for setu add on Workers', async () => {
    const h = harness();
    expect(await h.run(['new', 'svc', '--runtime', 'cloudflare-workers'])).toBe(0);
    expect(
      await h.run([
        'add',
        'messaging',
        '--broker',
        'redis',
        '--redis-client',
        'node-redis',
        '--dir',
        '/work/svc',
      ]),
    ).toBe(1);
    expect(h.errors.join('\n')).toContain('--redis-client cannot apply on Cloudflare Workers');
  });

  it('cancels at the Redis client question', async () => {
    const result = await resolveNewChoices(
      parseArgs([
        'svc',
        '--runtime',
        'node',
        '--template',
        'microservice',
        '--style',
        'functional',
        '--broker',
        'redis',
        '--queue',
        'memory',
      ]),
      { select: () => Promise.resolve({ kind: 'cancelled' }) },
      () => {},
    );
    expect(result.kind).toBe('cancelled');
  });

  it('recognises a double-quoted helper import: no second import and no import note', async () => {
    const fs = createFakeFs();
    const logs: string[] = [];
    const run = (args: readonly string[]) =>
      runCli(args, {
        fs,
        cwd: '/work',
        now: () => 0,
        log: (line) => logs.push(line),
        error: (line) => logs.push(line),
      });
    expect(
      await run([
        'new',
        'svc',
        '--template',
        'microservice',
        '--broker',
        'redis',
        '--redis-client',
        'node-redis',
      ]),
    ).toBe(0);
    const path = '/work/svc/setu.config.ts';
    const doubled = fs
      .read(path)
      .replace("from './src/node-redis.ts';", 'from "./src/node-redis.ts";');
    await fs.writeFile(path, new TextEncoder().encode(doubled));
    logs.length = 0;
    expect(
      await run([
        'add',
        'queue',
        '--queue',
        'redis',
        '--redis-client',
        'node-redis',
        '--dir',
        '/work/svc',
      ]),
    ).toBe(0);
    const config = fs.read(path);
    expect(config.match(/from ['"]\.\/src\/node-redis\.ts['"]/g)).toHaveLength(1);
    expect(logs.join('\n')).not.toContain('Import nodeRedisClient');
  });

  it('keeps every ioredis variant byte-identical to captured develop output', async () => {
    // Except the deliberate changes declared below. The first: `setu add` on Deno
    // wrote its call on one line, which the project's own `deno fmt --check`
    // refused; it is laid out now.
    const read = "url: Deno.env.get('REDIS_URL') ??\n          'redis://127.0.0.1:6379'";
    const joined = "url: Deno.env.get('REDIS_URL') ?? 'redis://127.0.0.1:6379'";
    const relaid: Record<string, readonly [string, string]> = {
      'deno/add-messaging/work/app/setu.config.ts': [
        `      MessagingPlugin({ broker: 'redis-streams', ${read} }),\n`,
        `      MessagingPlugin({\n        broker: 'redis-streams',\n        ${joined},\n      }),\n`,
      ],
      'deno/add-queue/work/app/setu.config.ts': [
        `      QueuePlugin({  processors: [...QUEUE_PROCESSORS] ,  adapter: 'redis', ${read}  }),\n`,
        `      QueuePlugin({\n        processors: [...QUEUE_PROCESSORS],\n        adapter: 'redis',\n        ${joined},\n      }),\n`,
      ],
    };
    // The capture pins the framework at the release it was taken on; generated output
    // pins the running CLI's version, so only the framework version token is normalized
    // (the capture's later recaptures pinned a later release than the first).
    const expected: Record<string, string> = Object.fromEntries(
      Object.entries(baseline).map(([path, text]) => [
        path,
        // Built from a string with \x22 for the double quote: the manifest generator's
        // import scanner misreads a quote inside a regex literal as a string opening.
        text.replace(VERSION_PIN, `$1${VERSION}`),
      ]),
    );
    for (const [path, [before, after]] of Object.entries(relaid)) {
      expect(expected[path]).toContain(before);
      expected[path] = expected[path]!.replace(before, after);
    }
    // And the transport module takes a `grpc` option: a member without gRPC
    // exports `TransportOptions` and refuses a `grpc` option at start instead
    // of the old zero-argument call. The capture holds the old HTTP block, so
    // rewrite it to the block the generator now renders.
    const OLD_TRANSPORT_PLUGINS =
      '/**\n' +
      " * The plugins this member's RPC style adds: none for HTTP, which every template already serves.\n" +
      ' *\n' +
      ' * @returns The plugins to register\n' +
      ' */\n' +
      'export function transportPlugins(): readonly IPlugin[] {\n' +
      '  return [];\n' +
      '}\n';
    const NEW_TRANSPORT_PLUGINS =
      '/**\n' +
      " * What this member's config may pass to `transportPlugins()`. This member\n" +
      ' * neither serves nor calls gRPC, so a `grpc` option here is refused at start.\n' +
      ' *\n' +
      ' * The type is deliberately loose — it imports nothing from\n' +
      ' * `@setu-ts/grpc-plugin`, which this member does not depend on — and a\n' +
      " * config's `grpc` entry compiles against it, then throws when the member\n" +
      ' * starts.\n' +
      ' *\n' +
      ' * @since 0.14.1\n' +
      ' */\n' +
      'export interface TransportOptions {\n' +
      '  /**\n' +
      '   * Not accepted by this member: it does not register the gRPC plugin, so a `grpc`\n' +
      '   * option passed to `transportPlugins()` throws a `TypeError` at start\n' +
      '   * naming `setu.config.ts`.\n' +
      '   */\n' +
      '  readonly grpc?: Readonly<Record<string, unknown>>;\n' +
      '}\n' +
      '\n' +
      '/**\n' +
      " * The plugins this member's RPC style adds: none for HTTP, which every template already serves.\n" +
      ' *\n' +
      ' * A `grpc` option has nothing to merge into here — the generated module\n' +
      ' * does not register the gRPC plugin — so one passed from `setu.config.ts` throws a\n' +
      ' * `TypeError` at start instead of being ignored.\n' +
      ' *\n' +
      " * @param options - What this member's config adds (only `grpc`, which throws)\n" +
      ' * @returns The plugins to register\n' +
      ' */\n' +
      'export function transportPlugins(options: TransportOptions = {}): readonly IPlugin[] {\n' +
      '  if (options.grpc !== undefined) {\n' +
      '    throw new TypeError(\n' +
      "      'transportPlugins: this member (svc) does not use gRPC, so it takes no ' +\n" +
      "        '`grpc` option. Remove the `grpc` option from transportPlugins() in setu.config.ts',\n" +
      '    );\n' +
      '  }\n' +
      '  return [];\n' +
      '}\n';
    const transportModules = Object.keys(expected).filter((path) =>
      path.endsWith('/src/transport/index.ts'),
    );
    expect(transportModules).toHaveLength(3);
    for (const path of transportModules) {
      expect(expected[path], path).toContain(OLD_TRANSPORT_PLUGINS);
      expect(expected[path]!.split(OLD_TRANSPORT_PLUGINS), path).toHaveLength(2);
      expected[path] = expected[path]!.replace(OLD_TRANSPORT_PLUGINS, NEW_TRANSPORT_PLUGINS);
    }
    // The third deliberate change (M140b V12-124): an empty connection value
    // means unset, so every generated read falls back with a logical-or. The
    // capture holds the earlier nullish form; only the operator changes.
    const ENV_READ_NULLISH =
      /(Deno\.env\.get\('[A-Z_]+'\)|(?:process|runtime)\.env\.[A-Z_]+) \?\?/g;
    for (const path of Object.keys(expected)) {
      expected[path] = expected[path]!.replace(ENV_READ_NULLISH, '$1 ||');
    }
    // And the capture holds the Deno-only read the CLI used to write; every
    // runtime renders the same `process.env` read now (Deno 2.8+ type-checks
    // `process`), so the Deno captures gain it too. The workspace dev runner's
    // own reads sit outside that promise and stay.
    const DENO_ENV_READ = /\bDeno\.env\.get\('([A-Z_]+)'\)/g;
    for (const path of Object.keys(expected)) {
      if (path.endsWith('/scripts/dev.ts')) continue;
      expected[path] = expected[path]!.replace(DENO_ENV_READ, 'process.env.$1');
    }
    // And the read renders on ONE line now — the form Prettier keeps on npm
    // targets and `deno fmt` keeps on Deno alike — while the capture holds the
    // wrapped form the renderer used to write. None of these captures carries a
    // read too long for the generated width (the Service Bus emulator
    // connection is the only one the CLI renders wrapped), so the captured
    // wraps join.
    const JOINED_ENV_READ = /(process\.env\.[A-Z_]+ \|\|)\n\s+(')/g;
    for (const path of Object.keys(expected)) {
      expected[path] = expected[path]!.replace(JOINED_ENV_READ, '$1 $2');
    }
    // And M140b V12-118: a Deno README names `deno task build` only when the
    // project has that task, and none of these microservice projects does.
    for (const path of Object.keys(expected)) {
      if (path.startsWith('deno/') && path.endsWith('/README.md')) {
        expected[path] = expected[path]!.replace(
          '```bash\ndeno task build\ndeno task start\n```',
          '```bash\ndeno task start\n```',
        );
      }
    }
    // M140d: the Compose header names every backing service `setu add` writes
    // there (Mailpit, Qdrant, pgvector), not brokers alone.
    const BROKER_HEADER =
      '# Broker services ONLY: they exist so the transports this project selected can\n' +
      '# connect at app.start(). The deployable image and the orchestration objects\n' +
      '# (Kubernetes, the full stack) are separate concerns this file does not own.';
    const BACKING_HEADER =
      '# Local backing services only (brokers, Mailpit, Qdrant, pgvector, PostgreSQL): they exist so\n' +
      '# the backends this project selected are listening at app.start(). The deployable\n' +
      '# image and the orchestration objects (Kubernetes, the full stack) are separate\n' +
      '# concerns this file does not own.';
    // `setu generate app` writes a workspace Compose file with its own header.
    const brokerCompose = Object.keys(expected).filter(
      (path) => path.endsWith('/docker/compose.yaml') && !path.includes('/--workspace/'),
    );
    expect(brokerCompose).toHaveLength(12);
    for (const path of brokerCompose) {
      expect(expected[path]).toContain(BROKER_HEADER);
      expected[path] = expected[path]!.replace(BROKER_HEADER, BACKING_HEADER);
    }
    // M143d: a standalone project's Compose file records the project's own name —
    // its directory's basename slug — so `docker compose` starts it under that name.
    for (const path of brokerCompose) {
      expected[path] = expected[path]!.replace(
        '# concerns this file does not own.\nservices:',
        '# concerns this file does not own.\nname: app\n\nservices:',
      );
    }
    // M143d: a standalone project's `.dockerignore` describes its own build context —
    // its project directory — so the comment names it in those words.
    const standaloneIgnore = Object.keys(expected).filter(
      (path) => path.endsWith('/.dockerignore') && !path.includes('/--workspace/'),
    );
    expect(standaloneIgnore).toHaveLength(12);
    for (const path of standaloneIgnore) {
      expect(expected[path]).toContain(
        '# Generated by `setu`. The build context is the workspace ROOT, so this is',
      );
      expected[path] = expected[path]!.replace(
        '# Generated by `setu`. The build context is the workspace ROOT, so this is',
        "# Generated by `setu`. The build context is this project's directory, so this is",
      );
    }
    // The Dockerfile's chown comment states its reason without the tracker id;
    // the capture holds `(X10-5): ` where the renderer now writes `: `. Only the
    // images that chown a non-root user carry the line.
    const chownDockerfiles = Object.keys(expected).filter(
      (path) => path.endsWith('/Dockerfile') && expected[path]!.includes('the files (X10-5): '),
    );
    expect(chownDockerfiles).toHaveLength(5);
    for (const path of chownDockerfiles) {
      expected[path] = expected[path]!.replace('the files (X10-5): ', 'the files: ');
    }
    // V12-70: every non-Workers generated test builds the application through
    // the app-owned test/support/app.ts, which `setu new` writes when absent.
    // The capture holds the direct `createTestApp` call the helper replaced;
    // only the smoke test's import and call change.
    for (const path of Object.keys(expected)) {
      if (path.endsWith('/test/app.test.ts')) {
        expected[path] = expected[path]!.replace(
          "import { createTestApp } from '@setu-ts/testing';\nimport { createApp } from '../setu.config.ts';",
          "import { createTestApplication } from './support/app.ts';",
        ).replace(
          'const app = await createTestApp({ app: await createApp() });',
          'const app = await createTestApplication();',
        );
      }
    }
    // M140d review: only a proxy restriction limits who reaches the operational
    // routes; moving one or turning the UI off is named as a path or page change.
    const OLD_EXPOSURE =
      /\n\n(`\/metrics`[^\n]*?|`\/docs`[^\n]*?) are served on the application port\. Restrict them at the proxy,[\s\S]*?`endpoint`\.(?=\n)/;
    let exposures = 0;
    for (const path of Object.keys(expected)) {
      const match = OLD_EXPOSURE.exec(expected[path]!);
      if (match === null) continue;
      exposures++;
      expected[path] = expected[path]!.replace(
        match[0],
        exposureParagraph(match[1]!.includes('/metrics'), match[1]!.includes('/docs')),
      );
    }
    expect(exposures).toBe(15);
    // M140d: the local transport section also says a container needs each
    // connection variable passed in. The `setu new --broker` captures already
    // carry the section; the paragraph follows its Compose command.
    const section = renderLocalTransportSection('', '.env');
    const block = '```bash\ndocker compose -f docker/compose.yaml up -d\n```\n';
    const paragraph = section.slice(section.indexOf(block) + block.length);
    for (const path of Object.keys(expected)) {
      if (path.endsWith('/README.md') && expected[path]!.includes(block))
        expected[path] = expected[path]!.replace(block, `${block}${paragraph.trimEnd()}\n`);
    }
    // The second deliberate change (X91-9): `setu add messaging --broker redis` and
    // `setu add queue --queue redis` append the REDIS_URL row `setu new --broker`
    // writes — the local default in `.env`, empty in the tracked example.
    // M140d (V12-100) names the variable rather than a transport.
    const description =
      '# REDIS_URL configures the redis connection. The local start scripts read this ' +
      'value; a deployment sets it in its own environment.';
    for (const runtime of ['deno', 'node', 'bun']) {
      for (const command of ['add-messaging', 'add-queue']) {
        for (const [file, value] of [
          ['.env', 'redis://127.0.0.1:6379'],
          ['.env.example', ''],
        ] as const) {
          const path = `${runtime}/${command}/work/app/${file}`;
          expect(expected[path], path).toBeDefined();
          expected[path] = `${expected[path]}\n${description}\nREDIS_URL=${value}\n`;
        }
        // And M140d: the README gains the local transport section `setu new --broker`
        // writes, before `## Run`, from the same renderer.
        const readme = `${runtime}/${command}/work/app/README.md`;
        const at = expected[readme]!.indexOf('\n## Run\n');
        expect(at, readme).toBeGreaterThan(0);
        expected[readme] =
          `${expected[readme]!.slice(0, at + 1)}${renderLocalTransportSection('', '.env').slice(1)}\n` +
          expected[readme]!.slice(at + 1);
      }
    }
    // M131c changes only tooling lock writes, the production strip list, and
    // member development-port metadata/scripts. Preserve this historical capture
    // and transform those specified differences before comparing every byte.
    for (const [path, original] of Object.entries(expected)) {
      const runtime = path.split('/')[0] as 'deno' | 'node' | 'bun';
      let contents = original
        .replaceAll('deno run -A npm:', 'deno run -A --no-lock npm:')
        // M143d: a local backing service publishes its ports on loopback only.
        .replace(/- '\$\{([A-Z_]+_PORT):-(\d+)\}:(\d+)'/g, "- '127.0.0.1:${$1:-$2}:$3'")
        .replace(
          'if (manifest.imports) delete manifest.imports["@setu-ts/diagnostics-plugin"];',
          'if (manifest.imports) { delete manifest.imports["@setu-ts/diagnostics-plugin"]; delete manifest.imports["@setu-ts/testing"]; }',
        )
        // PR #570: each workspace dev runner's /ready probe is bounded.
        .replace(
          '      if ((await fetch(`http://127.0.0.1:${member.port}/ready`)).ok) return;\n' +
            '    } catch {\n' +
            '      // Not listening yet: keep polling until the deadline.\n',
          '      // Bounded, so a prerequisite that accepts the connection but never answers\n' +
            '      // cannot hold one probe past the deadline below.\n' +
            '      const probe = await fetch(`http://127.0.0.1:${member.port}/ready`, {\n' +
            '        signal: AbortSignal.timeout(1_000),\n' +
            '      });\n' +
            '      if (probe.ok) return;\n' +
            '    } catch {\n' +
            '      // Not listening, or not answering within the probe bound: keep polling until the deadline.\n',
        )
        .replace(
          'type Member = { name: string; port: number; dependsOn?: string[]; devtoolPort?: number };',
          'type Member = {\n  name: string;\n  port: number;\n  dependsOn?: string[];\n  devtoolPort?: number;\n  inspectPort?: number;\n  vitePort?: number;\n};',
        );
      // M143j deliberate deltas (fix 11–14): the check stage's comment
      // describes the locked CLI the check task now runs, cached from the
      // member's `imports` pin alone through the project's lock (in a
      // workspace, the root's deno.lock) — the parser no longer reads the task
      // text for the CLI, and the second, unlocked marker is gone; and the
      // check stage's own marker comment no longer calls that CLI unlocked.
      // Preserve this historical capture and transform those specified
      // differences before comparing every byte. Each deno Dockerfile entry
      // carries each old chunk exactly once, so a replacement that matches
      // nothing fails the asserts.
      if (runtime === 'deno' && path.endsWith('/Dockerfile')) {
        const withComment = contents.replaceAll(
          '# The check runs in a RUN without the secret mount, so the unlocked CLI\n' +
            '# it runs (`deno run --no-lock npm:@setu-ts/cli@<exact>`) never executes beside\n' +
            '# the registry token. Every fetch that needs the token happens in the first RUN,\n' +
            '# before any project code runs, and executes nothing: `deno install` for a\n' +
            '# member with a frontend (its locked dependencies), otherwise main.ts and\n' +
            "# setu.config.ts's graph, plus the CLI's exact specifier read from the check\n" +
            '# task. Each runs with `--node-modules-dir=none`, which fills only the global',
          '# The check runs in a RUN without the secret mount, so the locked CLI it\n' +
            '# runs (`deno run --allow-read --allow-env --allow-run --allow-sys\n' +
            '# npm:@setu-ts/cli check`) never executes beside the registry token: the\n' +
            "# member's import map resolves that bare specifier to its exact pin, and the\n" +
            "# first RUN caches that pin through the project's lock (in a workspace that is\n" +
            "# the root's deno.lock, which the stage's first COPY puts beside the root\n" +
            "# deno.json; a member has no lock of its own), so the token-less check stage's\n" +
            '# locked run finds the same dependency versions deno.lock records. A member\n' +
            '# without the pin caches no CLI; older projects follow the upgrade step. Every\n' +
            '# fetch that needs the token happens in the first RUN, before any project code\n' +
            '# runs, and executes nothing: `deno install` for a member with a frontend (its\n' +
            "# locked dependencies), otherwise main.ts and setu.config.ts's graph, plus the\n" +
            "# CLI's pin. Each runs with\n" +
            '# `--node-modules-dir=none`, which fills only the global',
        );
        expect(withComment, path).not.toBe(contents);
        const withCheckScript = withComment.replaceAll(
          'if (manifest.tasks && typeof manifest.tasks.check === "string" && manifest.tasks.check.includes("npm:@setu-ts/cli@")) Deno.writeTextFileSync(".setu-check-cli", manifest.tasks.check.slice(manifest.tasks.check.indexOf("npm:@setu-ts/cli@")).split(" ")[0]);',
          '{ const pinned = manifest.imports && typeof manifest.imports["npm:@setu-ts/cli"] === "string" && manifest.imports["npm:@setu-ts/cli"].startsWith("npm:@setu-ts/cli@") ? manifest.imports["npm:@setu-ts/cli"] : null; if (pinned !== null) Deno.writeTextFileSync(".setu-check-cli", pinned); }',
        );
        expect(withCheckScript, path).not.toBe(withComment);
        const withStageComment = withCheckScript.replaceAll(
          '# The check runs in a stage of its own: whatever its unlocked CLI writes stays',
          '# The check runs in a stage of its own: whatever its CLI writes stays',
        );
        expect(withStageComment, path).not.toBe(withCheckScript);
        // Fix 12: the pin is cached THROUGH the project's lock — the locked
        // run in the token-less check stage needs exactly the versions
        // deno.lock records; fix 14 removed the second, unlocked step.
        const withCacheStep = withStageComment.replaceAll(
          'if [ -f .setu-check-cli ]; then deno cache --no-lock --node-modules-dir=none "$(cat .setu-check-cli)"; fi',
          'if [ -f .setu-check-cli ]; then deno cache --node-modules-dir=none "$(cat .setu-check-cli)"; fi',
        );
        expect(withCacheStep, path).not.toBe(withStageComment);
        contents = withCacheStep;
      }
      if (path.endsWith('/setu.workspace.json')) {
        const manifest = JSON.parse(contents);
        manifest.members = manifest.members.map((member: { name: string; port: number }) => ({
          ...member,
          inspectPort: manifest.basePort + 2000,
        }));
        // M143d: the recorded workspace name — the root directory's basename slug,
        // written right after the version.
        const { version, ...rest } = manifest;
        contents = JSON.stringify({ version, name: 'app', ...rest }, null, 2) + '\n';
      }
      // The npm root's `build` and `deploy` scripts run `setu`, so the root now
      // declares the CLI in `devDependencies`; the capture predates it. It sits
      // before the `dependencies` a generated member's peers append, where the
      // render puts it.
      if (runtime !== 'deno' && path.endsWith('/--workspace/work/app/package.json')) {
        const { dependencies, ...root } = JSON.parse(contents) as {
          dependencies?: Record<string, string>;
        };
        contents = `${JSON.stringify(
          {
            ...root,
            devDependencies: { '@setu-ts/cli': `^${VERSION}` },
            ...(dependencies === undefined ? {} : { dependencies }),
          },
          null,
          2,
        )}\n`;
      }
      // M143d: the workspace Compose records the recorded project name, overridable
      // from COMPOSE_PROJECT_NAME, and tags each member image <project>-<member>:dev,
      // the tag the Kubernetes manifest's comment builds.
      if (path.includes('/--workspace/') && path.endsWith('/docker/compose.yaml')) {
        contents = contents
          .replace(
            'name: ${COMPOSE_PROJECT_NAME:-setu-workspace}',
            'name: ${COMPOSE_PROJECT_NAME:-app}',
          )
          .replace(
            "    # The name the Kubernetes manifest's comment builds, so `docker compose build`\n" +
              '    # and a hand-built image are the same image.\n' +
              '    image: svc:dev',
            "    # Compose's own <project>-<service> default, and the name the Kubernetes\n" +
              "    # manifest's comment builds, so `docker compose build` and a hand-built\n" +
              '    # image are the same image.\n' +
              '    image: app-svc:dev',
          );
      }
      if (path.endsWith('/src/discovery/services.ts')) {
        // The fixture's comment predates `discoveryOptions()`: rewrite it
        // wholesale, keep the body, and append the function the generator now
        // emits.
        const body = contents.slice(
          contents.indexOf('/** The port this workspace member binds. */'),
        );
        const envRead = (variable: string): string => `process.env.${variable}`;
        contents = `// Generated by \`setu generate app\`.
// The CLI owns this file and rewrites it whenever a workspace member is added,
// so edits here are lost — add them with the CLI.
//
// \`main.ts\` always consumes SERVICE_PORT. \`setu.config.ts\` registers
// \`ServiceDiscoveryPlugin\` with discoveryOptions() — the microservice and
// full-stack templates always do, and a rest or class-based member does once it
// calls a gRPC member:
//
//   import { discoveryOptions } from './src/discovery/services.ts';
//   ServiceDiscoveryPlugin(discoveryOptions())
//
// The arm is chosen by the environment, not by this file: with SETU_DISCOVERY unset
// the static map below — the values the Compose stack and the dev runner register —
// and with SETU_DISCOVERY=dns the SRV arm over the \`<member>-pods\` headless
// Services in k8s/members.yaml, with the namespace read from the downward API
// (POD_NAMESPACE). The template is written with the cluster domain (cluster.local)
// into it:
//
//   _http._tcp.{service}-pods.<namespace>.svc.cluster.local
//
// To change the cluster domain, edit the template and this comment.
//
// SERVICE_ENDPOINTS stays exported for the Compose stack and the dev
// runner. Each sibling's host falls back to 127.0.0.1 — right when every
// member runs on this machine, wrong the moment they do not, so it is overridable
// per service (\`<MEMBER>_HOST\`); the Compose stack sets those to the siblings'
// service names.
//
//   import { SERVICE_PORT } from './src/discovery/services.ts';
//   await app.start({ port: SERVICE_PORT });

${body}
/**
 * The discovery options setu.config.ts registers.
 *
 * SETU_DISCOVERY is unset locally (Compose, the dev runner), and the returned
 * object is the same static map as before. A deployed member's Deployment sets
 * it to 'dns' and hands this function POD_NAMESPACE through the downward API;
 * the SRV arm spreads a call across every pod of the \`<member>-pods\` Service,
 * and the cluster domain (cluster.local) is written into the template — edit it
 * and this comment to change the deployment's domain.
 *
 * @returns The options object
 */
export function discoveryOptions():
  | { readonly provider: 'static'; readonly services: typeof SERVICE_ENDPOINTS }
  | { readonly provider: 'dns'; readonly mode: 'srv'; readonly domainTemplate: string } {
  if (${envRead('SETU_DISCOVERY')} === 'dns') {
    const namespace = ${envRead('POD_NAMESPACE')} ?? '';
    if (namespace === '') {
      throw new Error(
        'POD_NAMESPACE is unset or empty: the SRV arm reads it from the downward API (fieldRef: metadata.namespace) to build the domain template. Set it, or run where SETU_DISCOVERY is not "dns".',
      );
    }
    return {
      provider: 'dns',
      mode: 'srv',
      domainTemplate: \`_http._tcp.{service}-pods.\${namespace}.svc.cluster.local\`,
    };
  }
  return { provider: 'static', services: SERVICE_ENDPOINTS };
}
`;
      }
      if (path.includes('/--workspace/') && path.endsWith('/k8s/members.yaml')) {
        contents = contents
          .replace('--build-arg MEMBER=svc -t svc:dev .', '--build-arg MEMBER=svc -t app-svc:dev .')
          .replace('image: svc:dev', 'image: app-svc:dev')
          .replace(
            '  # The name every sibling dials: the generated discovery map reads\n' +
              '  # `SVC_HOST`, and in a cluster\n' +
              "  # that value is this Service's name.\n",
            "  # The stable Service name for hand-written clients and the static map's\n" +
              '  # `<MEMBER>_HOST` value in Compose and local runs. Generated cluster callers\n' +
              "  # set SETU_DISCOVERY=dns and dial the headless Service's SRV pod targets.\n",
          );
        // Resource quantities are quoted, so YAML cannot round one into a float.
        contents = contents.replace(
          '            requests:\n              cpu: 50m\n              memory: 128Mi\n' +
            '            limits:\n              memory: 512Mi\n',
          '            requests:\n' +
            '              # Quoted: unquoted, YAML reads 123456789012345678.9 as a float and\n' +
            '              # rounds it before the cluster sees it. The grammar admits no quote.\n' +
            "              cpu: '50m'\n              memory: '128Mi'\n" +
            "            limits:\n              memory: '512Mi'\n",
        );
        // The Deployment carries the two variables the discovery module reads —
        // and this fixture's single member gets them even with no sibling hosts.
        contents = contents.replace(
          "              drop: ['ALL']\n",
          "              drop: ['ALL']\n" +
            `          env:
            - name: SETU_DISCOVERY
              value: 'dns'
            - name: POD_NAMESPACE
              valueFrom:
                fieldRef:
                  fieldPath: metadata.namespace
`,
        );
        // One headless <member>-pods Service per member, after the ClusterIP one.
        contents = `${contents.trimEnd()}
---
apiVersion: v1
kind: Service
metadata:
  # The SRV arm's name: with SETU_DISCOVERY=dns a caller's lookup on
  # \`_http._tcp.{service}-pods\` returns every pod of this member, and siblings
  # dial those pod targets. The static \`<MEMBER>_HOST\` map is for Compose and
  # local runs, where SETU_DISCOVERY is unset.
  name: svc-pods
  namespace: \${NAMESPACE}
  labels:
    app.kubernetes.io/name: svc-pods
    app.kubernetes.io/part-of: \${WORKSPACE}
spec:
  clusterIP: None
  selector:
    app.kubernetes.io/name: svc
  ports:
    - name: http
      port: 3000
      targetPort: http
`;
      }
      if (runtime === 'deno' && path.endsWith('/README.md')) {
        contents = contents.replace(
          '`deno run -A --no-lock npm:@setu-ts/cli@' +
            VERSION +
            ' workspace ports --reallocate`; it rewrites the manifest, maps,\nand deployment artifacts together. It assigns from the base port upward, so a service still running\nholds its own port and is moved off it.',
          '`deno run -A --no-lock npm:@setu-ts/cli@' +
            VERSION +
            ' workspace ports --reallocate`; it rewrites the\nmanifest, maps, and deployment artifacts together. It assigns from the base port upward, so a\nservice still running holds its own port and is moved off it.',
        );
      }
      if (path.includes('/apps/svc/') && /\/(package|deno)\.json$/.test(path)) {
        const manifest = JSON.parse(contents);
        const scripts = manifest.scripts ?? manifest.tasks;
        scripts['start:debug'] = scripts['start:debug'].replace(
          '--inspect ',
          '--inspect=127.0.0.1:5000 ',
        );
        contents = JSON.stringify(manifest, null, 2) + '\n';
      }
      // M143j deliberate delta: the entry installs its signal loop BEFORE
      // start() and adds SIGHUP, bounds the drain with `drainTimeoutMs: 10_000`,
      // and answers `StartCancelledError` with one clean line. The tail from the
      // old boot comment to the end of file is rewritten whole; the start
      // argument (the PORT read or the member's SERVICE_PORT) is kept, and the
      // banner below re-lands right after the new start line, where the render
      // puts it.
      if (path.endsWith('/main.ts') && contents.includes('// A failed boot prints one line')) {
        const startLine = / {2}await app\.start\(\{ port: (.+) \}\);/.exec(contents)?.[1];
        if (startLine === undefined) throw new Error(`No start line in ${path}`);
        const head = contents.slice(0, contents.indexOf('// A failed boot prints one line'));
        contents =
          head.replace(
            "import { createRuntimeServices } from '@setu-ts/runtime';",
            "import { createRuntimeServices } from '@setu-ts/runtime';\n" +
              "import { StartCancelledError } from '@setu-ts/kernel';",
          ) +
          `// Report startup failures without dumping error properties that may carry secrets.
async function boot() {
  const app = await createApp();

  // Install before start() so a signal can cancel startup.
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
    runtime.onSignal?.(signal, () => {
      const logger = app.services.has(CAPABILITIES.LOGGER)
        ? app.services.get<ILogger>(CAPABILITIES.LOGGER)
        : undefined;
      const stopping = app.stop();
      void stopping
        .then(async () => {
          // Let the startup catch report cancellation before exiting.
          await startup;
          runtime.exit(0);
        })
        .catch((error: unknown) => {
          if (logger !== undefined) logger.error('Graceful shutdown failed', { error });
          else console.error(\`Graceful shutdown failed: \${describeError(error)}\`);
          runtime.exit(1);
        });
    });
  }
  await app.start({ port: ${startLine}, drainTimeoutMs: 10_000 });
}

const startup = boot().catch((error: unknown) => {
  if (error instanceof StartCancelledError) {
    console.info('Startup cancelled by a stop signal.');
    return;
  }
  console.error(\`Startup failed: \${describeError(error)}\`);
  return runtime.exit(1);
});
await startup;
`;
      }
      // M139d deliberate deltas: startup banners, scoped preload, prose preservation,
      // and the deploy flag. Barrel wording is captured explicitly in the fixture.
      if (runtime !== 'deno' && path.endsWith('/main.ts'))
        contents = contents.replace(
          /( {2}await app\.start\(\{ port: ([^,]+?)(?:, drainTimeoutMs: 10_000)? \}\);\n)/,
          (_line, start: string, port: string) =>
            `${start}  console.log(\`Listening on http://localhost:\${${port}}/\`);\n`,
        );
      if (path.endsWith('/instrumentation.mjs')) contents = TELEMETRY_PRELOAD_CONTENTS;
      if (runtime === 'deno' && /\/deno\.json$/.test(path)) {
        const manifest = JSON.parse(contents) as {
          fmt?: Record<string, unknown>;
          nodeModulesDir?: string;
        };
        if (manifest.fmt) manifest.fmt = { proseWrap: 'preserve', ...manifest.fmt };
        // The workspace ROOT names the members' generated directories in the fmt
        // and lint excludes — a member's own manifest cannot carry them. Rebuilt
        // in the root's key order: fmt, then lint, then nodeModulesDir.
        if (path.includes('/--workspace/') && !path.includes('/apps/')) {
          const rest: Record<string, unknown> = { ...manifest };
          delete rest.nodeModulesDir;
          delete rest.fmt;
          contents =
            JSON.stringify(
              {
                ...rest,
                fmt: { ...manifest.fmt, exclude: ['apps/*/src/gen'] },
                lint: { exclude: ['apps/*/src/gen'] },
                nodeModulesDir: manifest.nodeModulesDir,
              },
              null,
              2,
            ) + '\n';
        } else {
          contents = JSON.stringify(manifest, null, 2) + '\n';
        }
      }
      // M137b: the template documents its RFC 9457 error bodies in OpenAPI.
      if (path.endsWith('/setu.config.ts'))
        contents = contents
          .replace(
            "import { SERVICE_ENDPOINTS } from './src/discovery/services.ts';",
            "import { discoveryOptions } from './src/discovery/services.ts';",
          )
          .replaceAll(
            "ServiceDiscoveryPlugin({ provider: 'static', services: SERVICE_ENDPOINTS })",
            'ServiceDiscoveryPlugin(discoveryOptions())',
          )
          .replace(
            '      OpenApiPlugin(),\n',
            "      OpenApiPlugin({ errorSchema: 'rfc9457' }),\n",
          );
      // M143d: the Dockerfile's build example tags the image Compose and k8s use.
      if (path.endsWith('/docker/Dockerfile'))
        contents = contents.replace(
          '#   docker build -f docker/Dockerfile --build-arg MEMBER=orders -t orders .\n#\n',
          '#   docker build -f docker/Dockerfile --build-arg MEMBER=orders -t <workspace>-orders:dev .\n#\n' +
            '# (<workspace> is the name in setu.workspace.json: Compose and k8s/members.yaml\n' +
            '# use that tag.)\n#\n',
        );
      if (path.endsWith('/k8s/README.md'))
        contents = contents
          // M143d: root sync, ports --reallocate and a broker switch also rewrite it.
          .replace(
            'regenerated whenever a member is added.',
            'regenerated whenever a member is added, and by root `setu sync`, `setu workspace ports --reallocate`\n' +
              'and `setu workspace broker`.',
          )
          // M122 added `--pull-secret`; M143n says deploy applies a Secret only for a member
          // with secrets, that it takes over just the keys its file sets, and what a
          // hand-made Secret needs. Re-flowed with the generator's own wrapProse.
          .replace(
            /It builds every member's image,[\s\S]*?`--network`\./,
            wrapProse(
              "It builds every member's image, tags it with the current commit, loads it into a `kind-*` " +
                "context's cluster or pushes it to `--registry` for any other context, applies one Secret per " +
                'member with secrets, applies this file with the namespace and images filled in, and waits for every ' +
                'rollout. Flags: `--context`, `--namespace` (default: the workspace directory name), ' +
                '`--registry`, `--tag`, `--timeout` (default `120s`), `--build-arg`, `--network`, and `--pull-secret <name>` (repeatable; an existing registry Secret in the namespace).',
            ),
          )
          .replace(
            /\*\*Secrets\.\*\* A member's variables[\s\S]*?create the same Secret from it\./,
            wrapProse(
              "**Secrets.** A member's variables are the names its committed `.env.example` declares; their " +
                'values go in `k8s/secrets/<member>/.env`, which git ignores and no image copies. ' +
                'Deploy refuses, naming every missing variable, before it builds anything, and sends the values ' +
                'to `kubectl` on stdin. Each Deployment reads its Secret, `<member>-env`, through `envFrom`, ' +
                'and its Secret version is stamped into the pod template, so a changed Secret rolls it out. ' +
                'A broker variable set there (`REDIS_URL`, for one) overrides the `<member>-transport` default, ' +
                'because the Secret is listed after the ConfigMap. ' +
                'For production, keep the values in a secret manager (Sealed Secrets, External Secrets) and ' +
                'create the same Secret from it, then apply the manifests by hand: `setu workspace deploy` ' +
                "applies a member's `<member>-env` from the local file with `--force-conflicts`, taking over " +
                'every key that file also sets.',
            ),
          )
          .replace(
            /\*\*By hand\.\*\* `\$\{NAMESPACE\}` and `\$\{WORKSPACE\}` are placeholders,[\s\S]*?through `envsubst`:/,
            wrapProse(
              '**By hand.** First create the namespace and each `<member>-env` Secret ' +
                '(`kubectl -n <namespace> create secret generic <member>-env ' +
                '--from-env-file=k8s/secrets/<member>/.env`, from plain `KEY=value` lines: kubectl ' +
                'keeps quotes and inline comments in a value and refuses `export`); deploy does both, for each ' +
                'member with secrets. ' +
                '`${NAMESPACE}` and `${WORKSPACE}` are placeholders, not shell variables: fill ' +
                'them in, or pipe the file through `envsubst`:',
            ),
          )
          .replace(
            'one Deployment and one Service per member',
            'one Deployment and two Services per member',
          )
          // M143d: the generated README points at the member's deploy block in
          // setu.workspace.json for probe paths — k8s/members.yaml is generated.
          // Re-flowed with the generator's own wrapProse so the fixture pins the
          // same bytes it emits.
          .replace(
            /Probes follow DECLARED health support\.[\s\S]*?edit the probe paths\./,
            wrapProse(
              'Probes follow DECLARED health support. A member generated WITH a template, or adopted ' +
                'from a project that declares `@setu-ts/health-plugin` or a starter, is recorded in ' +
                '`setu.workspace.json` with `healthProbes: true` and gets `httpGet` probes on `/live` ' +
                'and `/ready`. A member with no such declaration keeps a `tcpSocket` probe, because ' +
                'pointing one at a 404 would make it permanently unready. The declaration is a ' +
                'dependency, not proof that the plugin is registered: if the config never registers ' +
                'it, register it, because no path makes a probe pass on a member that serves none. ' +
                'If it serves probes on custom paths, set the `readiness` and `liveness` paths in ' +
                "that member's `deploy` block in `setu.workspace.json` (`k8s/members.yaml` is " +
                'generated, and deploy refuses a hand-edited one). A path applies only to the ' +
                '`httpGet` probes: a member without `healthProbes: true` ignores it, with a warning.',
            ),
          )
          .replace(
            /- \*\*HTTP probes\*\* for a member with no declared health support\.[\s\S]*?custom endpoints need edited paths\./,
            wrapProse(
              '- **HTTP probes** for a member with no declared health support. A member recorded with ' +
                '`healthProbes` serves `/live` and `/ready`, so its probes are `httpGet`; one without keeps ' +
                'a `tcpSocket` probe, because pointing a probe at a 404 would make it permanently unready. ' +
                "A dependency does not prove registration, and custom paths belong to the member's " +
                '`deploy` block in `setu.workspace.json` — `k8s/members.yaml` is generated, and deploy ' +
                'refuses a hand-edited one.',
              '  ',
            ),
          )
          .replace(
            /- \*\*A discovery backend\.\*\*[\s\S]*?deployment guide\./,
            wrapProse(
              '- **A separate discovery backend.** In the cluster, siblings are found through the SRV records of ' +
                'each `<member>-pods` Service (`SETU_DISCOVERY=dns`), and discovered calls dial those pods. The ' +
                'static `<MEMBER>_HOST` map is what Compose and local runs use. For discovery beyond this ' +
                "workspace, use the plugin's `kubernetes` provider — it needs the RBAC documented in this " +
                "repository's deployment guide.",
              '  ',
            ),
          );
      const file = path.slice(path.indexOf('/work/') + '/work/app/'.length);
      // M140a deliberately changes only the body bound, local ignores, and Deno cooldown/check pin.
      if (file.endsWith('setu.config.ts')) {
        contents = contents
          .replaceAll('RuntimePlugin()', 'RuntimePlugin({ maxBodyBytes: 1_048_576 })')
          .replaceAll(
            'HttpSecurityPlugin()',
            'HttpSecurityPlugin({ requestSize: { maxBodySize: 1_048_576 } })',
          );
      }
      if (
        file.endsWith('.gitignore') &&
        !path.includes('/--workspace/work/app/.gitignore') &&
        contents.split('\n').includes('coverage/')
      ) {
        const rest = contents
          .trimEnd()
          .split('\n')
          .filter(
            (line) =>
              !['node_modules/', 'coverage/', '.setu-ts/write.lock/', '.env'].includes(line),
          );
        contents = `node_modules/\ncoverage/\n.setu-ts/write.lock/\n.env\n.env.*\n!.env.example\n${rest.length === 0 ? '' : `${rest.join('\n')}\n`}`;
      }
      if (runtime === 'deno' && file.endsWith('deno.json')) {
        const manifest = JSON.parse(contents);
        if (manifest.minimumDependencyAge === 0) {
          manifest.minimumDependencyAge = { age: 'P1D', exclude: ['npm:@setu-ts/*'] };
          manifest['//minimumDependencyAge'] =
            'setu pins this project to the CLI version that generated it. Deno refuses a dependency published in the last 24 hours. Excluding only @setu-ts/* permits release-day framework installs while third-party dependencies keep the one-day cooldown.';
        }
        // M143j deliberate deltas (D5, D6, fix 2 and fix 6): the check task
        // runs the CLI locked through deno.json's exact pin, with the measured
        // `--allow-run` a full-stack page compile needs. A standalone project
        // gains `unstable` and an imports map with both CLI pin forms after
        // `tasks`; a MEMBER carries no `unstable` or fmt keys and only appends
        // the pins; the workspace ROOT carries `unstable` but NO import map at
        // all (fix 6: its build and deploy tasks run a ranged `npm:` specifier
        // inline, which Deno's workspace resolution settles to the members'
        // exact pins, so a root import map would be unused). An `add`
        // scenario's imports end with the plugin the add appended and its
        // client, so its pins splice around the plugin, the way the two-write
        // render leaves them.
        const pinned = `npm:@setu-ts/cli@${VERSION}`;
        const isRoot = manifest.workspace !== undefined;
        const isMember = !isRoot && manifest.fmt === undefined;
        const withPins = (imports: Record<string, string>): Record<string, string> => {
          if (!path.includes('/add-messaging/') && !path.includes('/add-queue/'))
            return { ...imports, '@setu-ts/cli': pinned, 'npm:@setu-ts/cli': pinned };
          // The render's two-write order: the scaffold's imports (with its CLI
          // pins) first, then the add-appended plugin, then the client. The
          // capture holds the plugin mid-map and the client last, so both move.
          const plugin =
            Object.keys(imports).find(
              (key) => key === '@setu-ts/messaging-plugin' || key === '@setu-ts/queue-plugin',
            ) ?? '';
          const rest = Object.entries(imports).filter(
            ([key]) => key !== plugin && key !== 'ioredis',
          );
          return {
            ...Object.fromEntries(rest),
            '@setu-ts/cli': pinned,
            [plugin]: imports[plugin]!,
            'npm:@setu-ts/cli': pinned,
            ioredis: imports.ioredis!,
          };
        };
        const rebuilt: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(manifest)) {
          // The pinned imports were already placed after `tasks`; the capture's
          // own trailing `imports` key must not overwrite them.
          if (key === 'imports' && !isMember && rebuilt['imports'] !== undefined) continue;
          rebuilt[key] = value;
          if (key === 'tasks' && !isMember) {
            rebuilt['unstable'] = ['no-legacy-abort'];
            if (!isRoot) rebuilt['imports'] = withPins(manifest.imports as Record<string, string>);
          }
        }
        if (isMember) rebuilt['imports'] = withPins(manifest.imports as Record<string, string>);
        rebuilt['tasks'] = {
          ...(manifest.tasks as Record<string, string>),
          ...(isRoot
            ? {}
            : {
                check:
                  'deno check main.ts setu.config.ts && deno run --allow-read --allow-env --allow-run --allow-sys npm:@setu-ts/cli check',
              }),
        };
        if (manifest.nodeModulesDir !== undefined)
          rebuilt['nodeModulesDir'] = manifest.nodeModulesDir;
        contents = `${JSON.stringify(rebuilt, null, 2)}\n`;
      }
      expected[path] = (
        await formatForTarget([{ path: file, contents }], runtime, '/work/app', () => {})
      )[0]!.contents;
    }
    // V12-70: test/support/app.ts is a NEW file the capture predates, so the
    // expected bytes are the renderer's own — the same create-only helper every
    // generated test builds its application through.
    const actual = await redisDefaultOutputs();
    for (const path of Object.keys(actual)) {
      if (path.endsWith('/test/support/app.ts')) expected[path] = renderTestAppSupport();
    }
    // The dependency-age cooldown files are NEW files the capture predates, and
    // a workspace root's bunfig.toml gains the same keys inside it, so their
    // expected bytes are the renderers' own — the same rule as
    // test/support/app.ts above. A member is never emitted one.
    for (const path of Object.keys(actual)) {
      if (path.endsWith('/.npmrc')) expected[path] = renderReleaseAgeNpmrc();
      else if (path.endsWith('/bunfig.toml')) {
        expected[path] = path.includes('/--workspace/')
          ? BUN_WORKSPACE_CONFIG
          : `[install]\n${renderReleaseAgeBunInstall()}`;
      }
    }
    expect(actual).toEqual(expected);
  });

  it.each([
    ['messagingArgs', "{ broker: 'redis-streams', client: nodeRedisClient(endpoint) }"],
    ['queueArgs', "{ adapter: 'redis', client: nodeRedisClient(endpoint) }"],
    ['cacheArgs', "{ store: 'redis', options: { client: nodeRedisClient(endpoint) } }"],
    [
      'schedulerArgs',
      "{ distributedLock: { enabled: true, storage: 'redis', client: nodeRedisClient(endpoint) } }",
    ],
    [
      'backplaneArgs',
      "{ transport: 'redis', client: nodeRedisClient(endpoint), subscriber: nodeRedisClient(endpoint) }",
    ],
  ] as const)('renders the node-redis %s literal', (arm, expected) => {
    const spec = brokerSpec('redis', 'node-redis');
    expect(spec[arm]!('endpoint')).toBe(expected);
    expect(spec.messagingClients).toEqual(['redis']);
    expect(spec.queueClients).toEqual(['redis']);
  });

  it.each(['node', 'deno', 'bun'])(
    'scaffolds standalone imports and dependencies on %s',
    async (runtime) => {
      const h = harness();
      expect(
        await h.run([
          'new',
          'svc',
          '--runtime',
          runtime,
          '--template',
          'microservice',
          '--broker',
          'redis',
          '--queue',
          'redis',
          '--redis-client',
          'node-redis',
        ]),
      ).toBe(0);
      const config = h.fs.read('/work/svc/setu.config.ts');
      expect(config.match(/nodeRedisClient\(/g)).toHaveLength(2);
      expect(config).not.toMatch(/from ['"]redis['"]/);
      expect(config.match(/from ['"]\.\/src\/node-redis\.ts['"]/g)).toHaveLength(1);
      expect(h.fs.read('/work/svc/src/node-redis.ts')).toContain("import('redis')");
      expect(config.match(/from ['"]@setu-ts\/common['"]/g)).toHaveLength(1);
      const manifest = h.fs.read(`/work/svc/${runtime === 'deno' ? 'deno.json' : 'package.json'}`);
      expect(manifest).toContain(runtime === 'deno' ? 'npm:redis@6.x' : '"redis": "6.x"');
      expect(manifest).not.toContain('ioredis');
    },
  );

  it.each(['node', 'deno'])(
    'inherits the workspace choice for generate app and all five add arms on %s',
    async (runtime) => {
      const h = harness();
      expect(
        await h.run([
          'new',
          'ws',
          '--workspace',
          '--runtime',
          runtime,
          '--broker',
          'redis',
          '--redis-client',
          'node-redis',
        ]),
      ).toBe(0);
      expect(JSON.parse(h.fs.read(`/work/ws/${WORKSPACE_MANIFEST}`)).redisClient).toBe(
        'node-redis',
      );
      expect(
        await h.run(['generate', 'app', 'svc', '--template', 'rest', '--dir', '/work/ws']),
      ).toBe(0);
      for (const plugin of ['cache', 'scheduler', 'realtime-backplane', 'messaging', 'queue']) {
        expect(
          await h.run(['add', plugin, '--dir', '/work/ws/apps/svc']),
          h.errors.join('\n'),
        ).toBe(0);
      }
      // Messaging and the queue read the member's transport module (M138), which
      // builds their two clients; the four Redis-only arms keep theirs in the config.
      const config = h.fs.read('/work/ws/apps/svc/setu.config.ts');
      expect(config.match(/nodeRedisClient\(/g)).toHaveLength(4);
      const module = h.fs.read('/work/ws/apps/svc/src/transport/index.ts');
      expect(module.match(/nodeRedisClient\(/g)).toHaveLength(2);
      expect(module).toContain("from '../node-redis.ts'");
      expect(config).not.toMatch(/from ['"]redis['"]/);
      expect(config.match(/from ['"]\.\/src\/node-redis\.ts['"]/g)).toHaveLength(1);
      expect(h.fs.read('/work/ws/apps/svc/src/node-redis.ts')).toContain("import('redis')");
      expect(config.match(/from ['"]@setu-ts\/common['"]/g)).toHaveLength(1);
      const manifest = h.fs.read(
        `/work/ws/apps/svc/${runtime === 'deno' ? 'deno.json' : 'package.json'}`,
      );
      expect(manifest).toContain(runtime === 'deno' ? 'npm:redis@6.x' : '"redis": "6.x"');
      expect(manifest).not.toContain('ioredis');
    },
  );

  it.each(['messaging', 'queue'])(
    'adds standalone %s with the existing manifest writer',
    async (plugin) => {
      const h = harness();
      // M131a X88-1: a project with no Redis client yet chooses one with
      // --redis-client on its first Redis add (the M117 path).
      await h.run(['new', 'svc', '--template', 'rest']);
      expect(
        await h.run([
          'add',
          plugin,
          `--${plugin === 'messaging' ? 'broker' : 'queue'}`,
          'redis',
          '--redis-client',
          'node-redis',
          '--dir',
          '/work/svc',
        ]),
      ).toBe(0);
      expect(h.fs.read('/work/svc/package.json')).toContain('"redis": "6.x"');
      expect(h.fs.read('/work/svc/setu.config.ts')).toMatch(/nodeRedisClient\(/);
      expect(h.fs.read('/work/svc/setu.config.ts')).toContain(
        "import { nodeRedisClient } from './src/node-redis.ts';",
      );
      expect(h.fs.read('/work/svc/src/node-redis.ts')).toContain("import('redis')");
    },
  );

  it.each([
    [['new', 'svc', '--redis-client', 'node-redis'], 'requires a Redis arm'],
    [['new', 'svc', '--redis-client', 'unknown'], 'Unknown --redis-client'],
    [['new', 'svc', '--redis-client'], 'Option --redis-client needs a value'],
    [
      [
        'new',
        'svc',
        '--runtime',
        'cloudflare-workers',
        '--broker',
        'redis',
        '--redis-client',
        'node-redis',
      ],
      'Cloudflare Workers',
    ],
  ] as const)('refuses new %j by name with EXIT_USAGE', async (args, message) => {
    const h = harness();
    expect(await h.run(args)).toBe(2);
    expect(h.errors.join('\n')).toContain(message);
    expect(h.fs.projectWrites).toHaveLength(0);
  });

  // `generate` refuses per-member Redis selection as a usage error; `add`
  // refuses it as the member's layout refusing the flag, and exits 1.
  for (const [command, dir, code] of [
    [['generate', 'app', 'svc'], '/work/ws', 2],
    [['add', 'cache'], '/work/ws/apps/svc', 1],
  ] as const) {
    it(`refuses per-member selection: ${command[0]} exits ${code}`, async () => {
      const h = harness();
      await h.run(['new', 'ws', '--workspace']);
      await h.run(['generate', 'app', 'svc', '--dir', '/work/ws']);
      expect(await h.run([...command, '--dir', dir, '--redis-client', 'node-redis'])).toBe(code);
      expect(h.errors.join('\n')).toContain('--redis-client');
    });
  }

  it.each([
    ['cache', '--redis-client', 'node-redis'],
    ['messaging', '--broker', 'redis', '--redis-client', 'wrong'],
  ])('refuses a standalone add without a valid Redis selection: %j', async (...args) => {
    const h = harness();
    await h.run(['new', 'svc']);
    expect(await h.run(['add', ...args, '--dir', '/work/svc'])).toBe(2);
    expect(h.errors.join('\n')).toContain('--redis-client');
  });

  it('refuses an unknown stored redisClient by name', async () => {
    const h = harness();
    await h.run(['new', 'ws', '--workspace', '--broker', 'redis']);
    expect(await h.run(['generate', 'app', 'existing', '--dir', '/work/ws'])).toBe(0);
    const path = `/work/ws/${WORKSPACE_MANIFEST}`;
    await h.fs.writeFile(
      path,
      new TextEncoder().encode(
        JSON.stringify({ ...JSON.parse(h.fs.read(path)), redisClient: 'unknown' }),
      ),
    );
    expect(await readWorkspaceManifest(h.fs, '/work/ws')).toEqual({
      ok: false,
      problem: { kind: 'unknown-redis-client', redisClient: 'unknown' },
    });
    expect(await h.run(['generate', 'app', 'svc', '--dir', '/work/ws'])).toBe(1);
    expect(h.errors.join('\n')).toContain('unknown redisClient "unknown"');
    expect(await h.run(['add', 'cache', '--dir', '/work/ws/apps/existing'])).toBe(1);
  });

  it.each(['redis', 'memory'])(
    'asks Redis client only after choosing a Redis broker or queue (%s)',
    async (broker) => {
      const questions: string[] = [];
      const result = await resolveNewChoices(
        parseArgs([
          'svc',
          '--runtime',
          'node',
          '--template',
          'microservice',
          '--style',
          'functional',
          '--broker',
          broker,
          '--queue',
          'memory',
          '--logger',
          'console',
        ]),
        {
          select: (question, choices) => {
            questions.push(question);
            return Promise.resolve({ kind: 'answer' as const, value: choices[0]!.value });
          },
        },
        () => {},
      );
      expect(questions.includes('Redis client?')).toBe(broker === 'redis');
      expect(result.kind).toBe('resolved');
    },
  );

  it('adds redis through withClientDependencies', () => {
    const host = withClientDependencies(resolveHost(MINIMAL_HOST, 'deno'), ['redis']);
    expect(CLIENT_RANGES['redis']).toBe('6.x');
    expect(host.extraDependencies['redis']).toBe('6.x');
    expect(host.extraImports['redis']).toBe('npm:redis@6.x');
  });
});
