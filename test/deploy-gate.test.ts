import { run as runProcess } from './../scripts/lib/run.ts';
import { readFileSync, readdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import {
  appliedDespiteRollout,
  BUILD_MATRIX,
  composedEnvironment,
  buildGeneratedImage,
  buildGeneratedNodeImage,
  type DriftReport,
  EXCLUDED_EXAMPLES,
  GENERATED_LAYOUTS,
  GENERATED_VIEW_CASE,
  GENERATED_MEMBER_ARGS,
  generatedResources,
  hostIsPod,
  runNamespace,
  isClean,
  missingTools,
  nativeFilePath,
  parseModes,
  pathCandidates,
  PRODUCTION_DEVTOOL_PROBE,
  renderDrift,
  rewriteGeneratedComposeImages,
  SKIP_EXIT_CODE,
  failureTail,
} from '../scripts/check-deploy.ts';

const read = (path: string): string => readFileSync(path, 'utf8');

it('builds generated Node standalone and workspace Dockerfiles with lockfiles and registry arguments', async () => {
  for (const workspace of [true, false]) {
    const calls: (readonly string[])[] = [];
    const execute = (command: readonly string[]) => {
      calls.push(command);
      return Promise.resolve({ success: true, stdout: '', stderr: '' });
    };
    expect(
      (await buildGeneratedNodeImage('/project', 'image', 'http://registry', workspace, execute))
        .success,
    ).toBe(true);
    expect(calls[0]).toEqual(['npm', 'install', '--no-audit', '--no-fund']);
    expect(calls[1]).toContain(`/project/${workspace ? 'docker/' : ''}Dockerfile`);
    expect(calls[1]).toContain('NPM_CONFIG_REGISTRY=http://registry');
    expect(calls[1]!.some((part) => part.startsWith('MEMBER='))).toBe(workspace);
  }
  const bunCalls: (readonly string[])[] = [];
  await buildGeneratedNodeImage(
    '/project',
    'image',
    'http://registry',
    true,
    (command: readonly string[]) => {
      bunCalls.push(command);
      return Promise.resolve({ success: true, stdout: '', stderr: '' });
    },
    'bun',
  );
  expect(bunCalls[0]).toEqual(['bun', 'install']);
  expect(bunCalls[1]).toContain('/project/docker/Dockerfile');
  const failed = await buildGeneratedNodeImage('/project', 'image', 'http://registry', false, () =>
    Promise.resolve({ success: false, stdout: '', stderr: 'install failed' }),
  );
  expect(failed.success).toBe(false);
});

/**
 * Strips comment lines so an assertion is about EFFECTIVE configuration.
 *
 * Both these files discuss the wrong-but-plausible values in prose — `/health/live`, `/deno-dir`
 * — precisely because those are the traps. A raw substring match would read those explanations
 * as the config itself and fail on a correct file.
 */
const withoutComments = (source: string): string =>
  source
    // Helm comment blocks span multiple lines, so they must be removed as spans, not per line.
    .replace(/\{\{-?\s*\/\*[\s\S]*?\*\/\s*-?\}\}/g, '')
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .join('\n');

describe('parseModes', () => {
  it('runs render, build and compose by default, but not the slow cluster check', () => {
    const modes = parseModes([]);
    expect(modes.render).toBe(true);
    expect(modes.build).toBe(true);
    expect(modes.compose).toBe(true);
    expect(modes.cluster).toBe(false);
    expect(modes.write).toBe(false);
  });

  it('runs exactly the named modes when any flag is given', () => {
    const modes = parseModes(['--render']);
    expect(modes.render).toBe(true);
    expect(modes.build).toBe(false);
    expect(modes.compose).toBe(false);
  });

  it('refuses an unknown flag rather than ignoring it', () => {
    // A typo that silently selected nothing would reduce the gate to a no-op that exits 0.
    expect(() => parseModes(['--rendre'])).toThrow(/Unknown flag/);
  });

  it('refuses --write on its own, because it selects no check', () => {
    expect(() => parseModes(['--write'])).toThrow(/selects no check/);
  });

  it('runs the M122 workspace deploy only when named, never by default', () => {
    expect(parseModes([]).workspace).toBe(false);
    const modes = parseModes(['--cluster', '--workspace']);
    expect(modes.workspace).toBe(true);
    expect(modes.cluster).toBe(true);
    expect(modes.generated).toBe(false);
  });

  it('accepts --write as a modifier alongside --render', () => {
    const modes = parseModes(['--render', '--write']);
    expect(modes.render).toBe(true);
    expect(modes.write).toBe(true);
  });
});

describe('renderDrift', () => {
  const map = (entries: Record<string, string>): Map<string, string> =>
    new Map(Object.entries(entries));

  it('reports no difference for identical sets', () => {
    const report = renderDrift(map({ 'a.yaml': 'x' }), map({ 'a.yaml': 'x' }));
    expect(isClean(report)).toBe(true);
  });

  it('names a file whose content differs', () => {
    const report = renderDrift(map({ 'a.yaml': 'new' }), map({ 'a.yaml': 'old' }));
    expect(report.changed).toEqual(['a.yaml']);
    expect(isClean(report)).toBe(false);
  });

  it('names a rendered file that is not committed', () => {
    const report = renderDrift(map({ 'a.yaml': 'x', 'b.yaml': 'y' }), map({ 'a.yaml': 'x' }));
    expect(report.added).toEqual(['b.yaml']);
  });

  it('names a committed file that is no longer rendered', () => {
    const report = renderDrift(map({ 'a.yaml': 'x' }), map({ 'a.yaml': 'x', 'stale.yaml': 'z' }));
    expect(report.removed).toEqual(['stale.yaml']);
  });

  it('treats an EMPTY render against a non-empty committed set as drift, not as clean', () => {
    // Guards the vacuous pass: a `helm template` that silently produced nothing must fail the
    // gate rather than reporting that everything matches.
    const report = renderDrift(new Map(), map({ 'a.yaml': 'x', 'b.yaml': 'y' }));
    expect(isClean(report)).toBe(false);
    expect(report.removed).toEqual(['a.yaml', 'b.yaml']);
  });

  it('sorts each list so the report is stable', () => {
    const report: DriftReport = renderDrift(map({ 'z.yaml': '1', 'a.yaml': '1' }), new Map());
    expect(report.added).toEqual(['a.yaml', 'z.yaml']);
  });
});

describe('missingTools', () => {
  it('returns nothing when every required tool is present', () => {
    expect(missingTools(['docker', 'helm'], ['docker', 'helm', 'kind'])).toEqual([]);
  });

  it('names each absent tool so the skip message can say which', () => {
    expect(missingTools(['docker', 'helm', 'kind'], ['docker'])).toEqual(['helm', 'kind']);
  });
});

describe('pathCandidates', () => {
  it('expands PATH entries in order', () => {
    expect(pathCandidates('helm', '/usr/bin:/opt/bin')).toEqual(['/usr/bin/helm', '/opt/bin/helm']);
  });

  it('tolerates a trailing slash on a PATH entry', () => {
    expect(pathCandidates('kind', '/usr/local/bin/')).toEqual(['/usr/local/bin/kind']);
  });

  it('ignores empty PATH entries rather than probing the filesystem root', () => {
    expect(pathCandidates('kubectl', '/usr/bin::')).toEqual(['/usr/bin/kubectl']);
  });

  it('yields no candidate for an empty PATH', () => {
    // Presence is resolved by LOOKING for the binary, not by running it with a guessed version
    // flag: `helm --version` and `kubectl --version` both exit 1, and probing with the wrong
    // flag reports an installed tool as missing — a false skip, a gate that checked nothing.
    expect(pathCandidates('docker', '')).toEqual([]);
  });
});

describe('build matrix', () => {
  it('covers the four examples chosen for distinct build properties', () => {
    expect(BUILD_MATRIX.map((target) => target.app)).toEqual([
      'minimal',
      'rest-api',
      'realtime',
      'compiled-binary',
    ]);
  });

  it('builds the compiled example through the distroless Dockerfile', () => {
    const compiled = BUILD_MATRIX.find((target) => target.app === 'compiled-binary');
    expect(compiled?.dockerfile).toBe('docker/Dockerfile.compiled');
  });

  it('names every excluded example WITH a reason', () => {
    // An exclusion without a reason is indistinguishable from an oversight.
    expect(EXCLUDED_EXAMPLES.length).toBeGreaterThan(0);
    for (const excluded of EXCLUDED_EXAMPLES) {
      expect(excluded.reason.trim().length).toBeGreaterThan(20);
      expect(['unsupported', 'redundant']).toContain(excluded.kind);
    }
  });

  it('keeps cloudflare excluded as UNSUPPORTED, not merely redundant', () => {
    // A Worker deploys with `wrangler deploy` and has no listen(); the distinction matters
    // because a redundant example could later be added to the matrix and this one cannot.
    const cloudflare = EXCLUDED_EXAMPLES.find((excluded) => excluded.app === 'cloudflare');
    expect(cloudflare?.kind).toBe('unsupported');
  });

  it('keeps the workspace example excluded as UNSUPPORTED, not merely redundant', () => {
    // grpc-workspace deploys through `setu workspace build/deploy`, which builds one image per
    // member from the generated docker/ — a shape the single-APP build matrix cannot cover, so
    // the example must stay out of it rather than drift into it.
    const workspace = EXCLUDED_EXAMPLES.find((excluded) => excluded.app === 'grpc-workspace');
    expect(workspace?.kind).toBe('unsupported');
  });

  it('accounts for every example directory as either built or excluded', () => {
    // The real guard against an example silently falling out of coverage: a new apps/ directory
    // must be classified deliberately.
    const directories: string[] = [];
    for (const entry of readdirSync('apps', { withFileTypes: true })) {
      if (entry.isDirectory()) directories.push(entry.name);
    }
    const classified = new Set([
      ...BUILD_MATRIX.map((target) => target.app),
      ...EXCLUDED_EXAMPLES.map((excluded) => excluded.app),
    ]);
    const unclassified = directories.filter((name) => !classified.has(name));
    expect(unclassified).toEqual([]);
    expect(directories.length).toBeGreaterThan(0);
  });

  it('reserves the same skip exit code as the apps gate', () => {
    expect(SKIP_EXIT_CODE).toBe(77);
  });
});

describe('Dockerfiles', () => {
  const runtime = read('docker/Dockerfile');
  const compiled = read('docker/Dockerfile.compiled');

  it('pins the SAME Node major and pnpm version in both, so a bump is a one-line change', () => {
    const node = (source: string): string[] =>
      [...source.matchAll(/^FROM node:(\d+)-/gm)].map((match) => match[1]!);
    const pnpm = (source: string): string | undefined =>
      source.match(/npm install --global pnpm@([\d.]+)/)?.[1];
    expect(node(runtime)).toEqual(['24', '24']);
    expect(node(compiled)).toEqual(['24']);
    expect(pnpm(runtime)).toBeDefined();
    expect(pnpm(runtime)).toBe(pnpm(compiled));
    // The root manifest pins the same pnpm the images install.
    expect(read('package.json')).toContain(`"packageManager": "pnpm@${pnpm(runtime)}"`);
  });

  it('pins a Node version rather than a floating tag', () => {
    // A floating tag makes a runtime upgrade arrive on an unrelated day.
    for (const source of [runtime, compiled]) {
      expect(source).not.toMatch(/^FROM node(:latest|:lts[^\s]*)?(\s|$)/m);
    }
  });

  it('copies the workspace manifest and lock BEFORE packages, which a frozen install requires', () => {
    // `pnpm install --frozen-lockfile` refuses to run without the lock, and the workspace file is
    // what lets `--filter <app>...` see the framework members the app depends on.
    for (const source of [runtime, compiled]) {
      const lock = source.indexOf('pnpm-lock.yaml');
      const workspace = source.indexOf('pnpm-workspace.yaml');
      const packagesCopy = source.indexOf('COPY packages');
      expect(lock).toBeGreaterThan(-1);
      expect(workspace).toBeGreaterThan(-1);
      expect(packagesCopy).toBeGreaterThan(lock);
      expect(packagesCopy).toBeGreaterThan(workspace);
      expect(source).toContain('pnpm install --frozen-lockfile');
    }
  });

  it('builds the SEA on a glibc base, since distroless/cc is glibc', () => {
    // An alpine builder copies a musl node binary, which will not run on distroless/cc.
    expect(compiled).toMatch(/^FROM node:24-bookworm AS build$/m);
    expect(compiled).toContain('gcr.io/distroless/cc-debian12');
  });

  it('declares a NUMERIC non-root user in both images', () => {
    // Kubernetes' runAsNonRoot refuses an image whose user is a name:
    //   container has runAsNonRoot and image has non-numeric user (deno),
    //   cannot verify user is non-root
    // Docker resolves the name from /etc/passwd and runs it happily, so a named USER fails ONLY
    // under Kubernetes — which is why this is asserted here rather than discovered on a cluster.
    const user = (source: string): string | undefined => source.match(/^USER (\S+)$/m)?.[1];
    for (const source of [runtime, compiled]) {
      const declared = user(source);
      expect(declared).toBeDefined();
      expect(declared).toMatch(/^\d+:\d+$/);
      expect(declared).not.toBe('0:0');
    }
  });
});

describe('chart', () => {
  const values = read('k8s/chart/values.yaml');
  const valuesConfig = withoutComments(values);
  const deployment = read('k8s/chart/templates/deployment.yaml');
  const deploymentConfig = withoutComments(deployment);
  const rbac = read('k8s/chart/templates/rbac.yaml');

  it('defaults the probes to the paths HealthPlugin actually registers', () => {
    // HealthPlugin registers /health, /live and /ready. `/health/live` — the intuitive guess —
    // 404s, and a 404 liveness probe restart-loops a healthy pod.
    expect(valuesConfig).toMatch(/^\s*live:\s*\/live$/m);
    expect(valuesConfig).toMatch(/^\s*ready:\s*\/ready$/m);
    expect(valuesConfig).not.toContain('/health/live');
    expect(valuesConfig).not.toContain('/health/ready');
  });

  it('does NOT mount a volume over /deno-dir, which would mask the build-time module cache', () => {
    // Verified: with /deno-dir masked the container re-resolves from jsr.io at startup and dies
    // with "JSR package manifest for '@hono/hono' failed to load".
    expect(deploymentConfig).not.toContain('/deno-dir');
  });

  it('grants exactly the endpointslice access the kubernetes discovery provider requests', () => {
    expect(rbac).toContain('discovery.k8s.io');
    expect(rbac).toContain('endpointslices');
    expect(rbac).toMatch(/verbs:.*'list'/);
    expect(rbac).toMatch(/verbs:.*'watch'/);
  });

  it('keeps the discovery RBAC gated off by default, for least privilege', () => {
    expect(valuesConfig).toMatch(/serviceDiscovery:\s*\n\s*enabled:\s*false/);
  });

  it('declares a minimum Kubernetes version for the preStop sleep action', () => {
    // lifecycle.preStop.sleep is beta/default-on only from 1.30. A 1.28 API server REJECTS the
    // Deployment outright (verified on a real 1.28 cluster) and 1.29 accepts the field while the
    // action stays inert behind a gate, silently removing the drain window.
    const chart = read('k8s/chart/Chart.yaml');
    expect(chart).toMatch(/kubeVersion:\s*'>=1\.30/);
  });

  it('guards the inlined podSecurityContext so an empty map cannot break the render', () => {
    // A bare toYaml inlined into an existing mapping emits `{}` mid-mapping when the value is
    // nulled, and helm fails with an unhelpful "could not find expected ':'".
    expect(deployment).toMatch(/\{\{-\s*with\s+\.Values\.podSecurityContext\s*\}\}/);
  });

  it('keeps automountServiceAccountToken tied to the discovery gate', () => {
    // The provider reads its bearer token from the projected volume, so automounting must stay
    // on exactly when discovery is enabled.
    expect(deployment).toContain(
      'automountServiceAccountToken: {{ .Values.serviceDiscovery.enabled }}',
    );
  });
});

describe('skip contract', () => {
  it('exits 77 — not 1 — when a required tool is absent', async () => {
    // The module doc promises SKIP_EXIT_CODE for any mode whose tooling is absent. Only the
    // cluster mode honoured it; render/build/compose exited 1, so a contributor without helm got
    // a hard FAILED and CI could not tell "tool missing" from "gate genuinely failed".
    //
    // PATH is narrowed to Node's own directory so `helm` cannot be found while `node` still can.
    const denoDir = process.execPath.replace(/\/[^/]+$/, '');
    const result = await runProcess(
      process.execPath,
      ['--import', './scripts/lib/source-register.ts', 'scripts/check-deploy.ts', '--render'],
      { env: { ...process.env, ...{ PATH: denoDir } } },
    );

    expect(result.code).toBe(SKIP_EXIT_CODE);
  });
});

describe('generated mode (M95a)', () => {
  it('uses isolated Docker resources for each generated-deployment run', () => {
    const first = generatedResources();
    const second = generatedResources();

    expect(first).not.toEqual(second);
    expect(first.image).toMatch(/^setu\/generated-gate:m95a-[0-9a-f-]{36}$/);
    expect(first.container).toMatch(/^setu-generated-gate-[0-9a-f-]{36}$/);
  });

  it('converts encoded file URLs to native CLI paths', () => {
    // The gate runs its own CLI source through `deno run`. URL.pathname leaves `%20` encoded;
    // converting through fromFileUrl keeps a checkout whose path contains spaces usable.
    const path = nativeFilePath(new URL('file:///tmp/setu%20workspace/main.ts'));
    expect(path).not.toContain('%20');
    expect(path).toContain('setu workspace');
    expect(path).toMatch(/main\.ts$/);
  });

  it('runs in the default set and is selectable by flag', () => {
    // The scaffold-build-serve proof is the ONLY check that exercises what a
    // user deploys, so it must not be an opt-in mode a routine run forgets.
    expect(parseModes([]).generated).toBe(true);

    const only = parseModes(['--generated']);
    expect(only.generated).toBe(true);
    expect(only.render).toBe(false);
    expect(only.build).toBe(false);
    expect(only.compose).toBe(false);
    expect(only.cluster).toBe(false);
  });

  it('is absent from CI\u2019s only skip allowlist, so a dropped proof cannot read as a pass', async () => {
    // The M37c lesson: an exemption is a one-word edit, and a bare grep cannot
    // see its own allowlist grow. CI runs this gate (`pnpm run check:deploy`)
    // with no skip allowance at all — a skip must surface as exit 77, never as
    // a listed name.
    const workflow = await readFile('.github/workflows/ci.yml', 'utf8');
    const allowSkip = /ALLOW_SKIP:\s*(.+)/.exec(workflow)?.[1] ?? '';
    expect(allowSkip).not.toContain('generated');
  });
});

describe('graceful shutdown in the containerized examples', () => {
  const MATRIX_ENTRY_POINTS = [
    'apps/minimal/main.ts',
    'apps/rest-api/main.ts',
    'apps/realtime/main.ts',
    'apps/compiled-binary/main.ts',
  ];

  it('every containerized example installs a SIGTERM handler', () => {
    // Without one, the default action ends the process immediately (measured: 144 ms, exit
    // 143) and app.stop() never runs, making terminationGracePeriodSeconds decorative.
    for (const path of MATRIX_ENTRY_POINTS) {
      const source = read(path);
      // Either a Node `process.on` listener or the portable `IRuntimeServices.onSignal`
      // seam (M70h) that `setu new` emits — both register the handler.
      expect(source).toMatch(/\bprocess\.on\(|\bonSignal\?\.\(/);
      expect(source).toContain('SIGTERM');
      expect(source).toContain('app.stop()');
    }
  });

  it('handles a REJECTING stop() rather than leaving an unhandled rejection', () => {
    // A rejecting onShutdown hook makes stop() reject. Verified against a real app: without
    // .catch the process dies with "Uncaught (in promise)" and Deno.exit(0) never runs.
    for (const path of MATRIX_ENTRY_POINTS) {
      // `\s*`: Prettier breaks a long chain before `.stop()`.
      expect(read(path)).toMatch(/app\s*\.stop\(\)[\s\S]{0,300}\.catch\(/);
    }
  });
});

describe('rendered manifests', () => {
  const deployment = read('k8s/manifests/deployment.yaml');

  it('references an image whose application actually serves the probe paths', () => {
    // apps/minimal imports kernel + runtime only and serves a single `/` route, so a Deployment
    // of it would never pass readiness. rest-api reaches HealthPlugin through rest-starter.
    expect(deployment).toContain('setu/rest-api');
  });

  it('carries the probe paths through to the rendered object', () => {
    expect(deployment).toContain('path: /live');
    expect(deployment).toContain('path: /ready');
  });

  it('sets a termination grace period and a shorter preStop delay', () => {
    const grace = Number(deployment.match(/terminationGracePeriodSeconds:\s*(\d+)/)?.[1]);
    const preStop = Number(deployment.match(/seconds:\s*(\d+)/)?.[1]);
    expect(grace).toBeGreaterThan(0);
    expect(preStop).toBeLessThan(grace);
  });
});

/** The overlay URL a gate run hands every install. */
const REGISTRY = 'http://127.0.0.1:4873/';

describe('generated deployment install ordering', () => {
  it('locks the generated entry point before building from the same workspace root', async () => {
    const calls: {
      command: readonly string[];
      cwd: string | undefined;
      env: Readonly<Record<string, string>> | undefined;
    }[] = [];
    const order: string[] = [];
    await buildGeneratedImage('/workspace/acme', 'test-image', REGISTRY, (command, options) => {
      calls.push({ command, cwd: options?.cwd, env: options?.env });
      order.push(command.slice(-1)[0]!);
      return Promise.resolve({ success: true, stdout: '', stderr: '' });
    });
    expect(order).toEqual(['install', 'apps/orders/main.ts', '/workspace/acme']);
    expect(calls).toHaveLength(3);
    // Every install resolves the framework from the same registry: the host's,
    // and the image's own install step through the build argument.
    const env = { NPM_CONFIG_REGISTRY: REGISTRY };
    expect(calls[0]).toEqual({
      command: ['deno', 'install'],
      cwd: '/workspace/acme',
      env,
    });
    expect(calls[1]).toEqual({
      command: ['deno', 'cache', '--lock=deno.lock', 'apps/orders/main.ts'],
      cwd: '/workspace/acme',
      env,
    });
    expect(calls[2]!.command).toEqual([
      'docker',
      'build',
      '--quiet',
      '--network',
      'host',
      '-f',
      '/workspace/acme/docker/Dockerfile',
      '--build-arg',
      'MEMBER=orders',
      '--build-arg',
      `NPM_CONFIG_REGISTRY=${REGISTRY}`,
      '-t',
      'test-image',
      '/workspace/acme',
    ]);
  });

  it('never caches or builds an image after install fails', async () => {
    const commands: string[][] = [];
    const failure = { success: false, stdout: '', stderr: 'install failed' };
    const result = await buildGeneratedImage(
      '/workspace/acme',
      'test-image',
      REGISTRY,
      (command) => {
        commands.push([...command]);
        return Promise.resolve(failure);
      },
    );
    expect(result).toBe(failure);
    expect(commands).toEqual([['deno', 'install']]);
  });

  it('never builds an image after entry point caching fails', async () => {
    const commands: string[][] = [];
    const failure = { success: false, stdout: '', stderr: 'cache failed' };
    const result = await buildGeneratedImage(
      '/workspace/acme',
      'test-image',
      REGISTRY,
      (command) => {
        commands.push([...command]);
        return Promise.resolve(
          commands.length === 1 ? { success: true, stdout: '', stderr: '' } : failure,
        );
      },
    );
    expect(result).toBe(failure);
    expect(commands).toEqual([
      ['deno', 'install'],
      ['deno', 'cache', '--lock=deno.lock', 'apps/orders/main.ts'],
    ]);
  });
});

describe('the generated deployment gate proves the devtool is excluded (M101f V8-21)', () => {
  it('scaffolds its member WITH the devtool, so the exclusion check cannot pass vacuously', () => {
    expect(GENERATED_MEMBER_ARGS).toContain('--devtool');
    expect(GENERATED_MEMBER_ARGS.slice(0, 2)).toEqual(['g', 'app']);
  });

  it('builds every manifest layout the import pruning must handle', () => {
    expect([...GENERATED_LAYOUTS]).toEqual(['commented-json', 'jsonc', 'inherited-imports']);
  });

  it('checks the image for the development entry AND the cached connector source', () => {
    expect(PRODUCTION_DEVTOOL_PROBE).toContain(
      `test ! -e /srv/apps/${GENERATED_MEMBER_ARGS[2]}/main.dev.ts`,
    );
    // Package PATHS, in the cache AND node_modules — never a content grep, which an npm
    // tarball's README defeats — behind a positive control that the cache holds the framework.
    expect(PRODUCTION_DEVTOOL_PROBE).toContain(
      "find /deno-dir /srv/node_modules -path '*diagnostics-plugin*'",
    );
    expect(PRODUCTION_DEVTOOL_PROBE).toContain("-path '*@setu-ts/kernel*'");
    expect(PRODUCTION_DEVTOOL_PROBE).not.toContain('grep');
  });

  it('runs that probe on the --generated path, once per layout', () => {
    const source = read('scripts/check-deploy.ts');
    expect(source).toContain('await cli([...GENERATED_MEMBER_ARGS,');
    expect(source).toContain('for (const layout of GENERATED_LAYOUTS)');
    expect(source).toContain('PRODUCTION_DEVTOOL_PROBE,');
  });
});

describe('failed step output', () => {
  it('keeps the indented tail of a failed build and drops blank lines', () => {
    const output = ['', ...Array.from({ length: 40 }, (_, i) => `line ${i}`), '', ''].join('\n');
    const tail = failureTail(output).split('\n');
    expect(tail).toHaveLength(30);
    expect(tail[0]).toBe('      line 10');
    expect(tail.at(-1)).toBe('      line 39');
    expect(failureTail(' \n\n')).toBe('');
  });
});

describe('generated Compose image rewrite', () => {
  it('rewrites only the recorded workspace billing and orders images', () => {
    const yaml = [
      'services:',
      '  billing:',
      '    image: compose-order-billing:dev',
      '  orders:',
      '    image: compose-order-orders:dev',
      '  legacy:',
      '    image: billing:dev',
      '  other:',
      '    image: another-workspace-orders:dev',
      '',
    ].join('\n');
    expect(
      rewriteGeneratedComposeImages(yaml, 'compose-order', 'setu/generated-gate:m95a-test'),
    ).toBe(
      [
        'services:',
        '  billing:',
        '    image: setu/generated-gate:m95a-test-billing',
        '  orders:',
        '    image: setu/generated-gate:m95a-test-orders',
        '  legacy:',
        '    image: billing:dev',
        '  other:',
        '    image: another-workspace-orders:dev',
        '',
      ].join('\n'),
    );
  });
});

it('includes the read-only Node REST + view image case', () => {
  expect(GENERATED_VIEW_CASE).toBe('node-rest-view');
  const source = read('scripts/check-deploy.ts');
  expect(source).toContain("checkGeneratedNode(workspace, overlay.url, false, 'node', true)");
  expect(source).toContain("['add', 'view', '--dir', root]");
  expect(source).toContain('http://127.0.0.1:3000/assets/app.css');
  expect(source).toContain("css.stdout.includes('.h-dvh')");
});

describe('the workspace deploy rows', () => {
  it('counts a deploy as applied when it succeeded or only its rollout wait timed out', () => {
    expect(appliedDespiteRollout({ success: true, stderr: '' })).toBe(true);
    expect(
      appliedDespiteRollout({
        success: false,
        stderr: 'api did not finish rolling out within 60s. Inspect it with:',
      }),
    ).toBe(true);
    // A refusal before anything is applied is not a rollout wait.
    expect(
      appliedDespiteRollout({ success: false, stderr: 'api needs SERVICE_BUS_CONNECTION_STRING' }),
    ).toBe(false);
  });

  it('composes a pod environment from its ConfigMap, its Secret and its own env', () => {
    const deployment = {
      spec: {
        template: {
          spec: {
            containers: [
              {
                envFrom: [
                  { configMapRef: { name: 'api-transport' } },
                  { secretRef: { name: 'api-env' } },
                ],
                env: [{ name: 'SETU_DISCOVERY', value: 'dns' }],
              },
            ],
          },
        },
      },
    };
    const environment = composedEnvironment(
      deployment,
      new Map([['api-transport', { REDIS_URL: 'redis://redis:6379' }]]),
      new Map([['api-env', { SECRET: Buffer.from('s3cret').toString('base64') }]]),
    );
    expect([...environment.entries()]).toEqual([
      ['REDIS_URL', 'redis://redis:6379'],
      ['SECRET', 's3cret'],
      ['SETU_DISCOVERY', 'dns'],
    ]);
  });

  it('composes nothing from a ConfigMap or Secret the Deployment does not name', () => {
    const environment = composedEnvironment(
      { spec: { template: { spec: { containers: [{}] } } } },
      new Map([['other', { PUBSUB_EMULATOR_HOST: 'pubsub:8085' }]]),
      new Map(),
    );
    expect(environment.size).toBe(0);
  });

  it('matches an SRV target to the pod whose IP it names, and no other pod', () => {
    expect(hostIsPod('10-244-0-7.catalog-pods.shop.svc.cluster.local', '10.244.0.7')).toBe(true);
    expect(hostIsPod('10.244.0.7', '10.244.0.7')).toBe(true);
    // 10.244.0.7 must not match the pod at 10.244.0.70.
    expect(hostIsPod('10-244-0-70.catalog-pods.shop.svc.cluster.local', '10.244.0.7')).toBe(false);
    expect(hostIsPod('catalog-pods.shop.svc.cluster.local', '10.244.0.7')).toBe(false);
  });
});

describe('the namespaces a workspace gate run owns', () => {
  it('suffixes the row namespace with the run, so two runs never share one', () => {
    expect(runNamespace('setu-m122-pubsub', 'a1b2c3d4')).toBe('setu-m122-pubsub-a1b2c3d4');
    expect(runNamespace('setu-m122-pubsub', 'a1b2c3d4')).not.toBe(
      runNamespace('setu-m122-pubsub', '00ff00ff'),
    );
  });

  it('refuses a name Kubernetes would refuse', () => {
    expect(() => runNamespace('Setu', 'a1')).toThrow(RangeError);
    expect(() => runNamespace('x'.repeat(60), 'a1b2c3d4')).toThrow(RangeError);
  });
});
