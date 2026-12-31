import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  COMPOSE_FILE,
  DOCKERFILE,
  DOCKERIGNORE,
  renderDockerfile,
  renderDockerignore,
  workspaceContainerFiles,
} from '../../../src/workspace/compose.ts';
import {
  TELEMETRY_PRELOAD_CONTENTS,
  TELEMETRY_PRELOAD_PATH,
} from '../../../src/templates/telemetry-preload.ts';
import {
  MEMBERS_DIR,
  WORKSPACE_VERSION,
  type WorkspaceManifest,
} from '../../../src/workspace/manifest.ts';
import { workspaceProfile } from '../../../src/workspace/runtime-profile.ts';
import { type BrokerName, brokerSpec } from '../../../src/workspace/transport.ts';

/**
 * Builds a manifest holding the given members.
 *
 * @param members - Name/port pairs
 * @param transport - The workspace's transport
 * @param name - The workspace's recorded project name
 * @returns The manifest
 */
function manifestOf(
  members: readonly { name: string; port: number }[],
  transport: BrokerName = 'memory',
  name = 'shop',
): WorkspaceManifest {
  return {
    version: WORKSPACE_VERSION,
    name,
    runtime: 'deno',
    basePort: 3000,
    broker: transport,
    members,
  };
}

/**
 * Reads one generated file's contents.
 *
 * @param files - The plan
 * @param path - The path to read
 * @returns Its contents
 */
function contentsOf(files: readonly { path: string; contents: string }[], path: string): string {
  const file = files.find((candidate) => candidate.path === path);
  expect(file).toBeDefined();
  return file?.contents ?? '';
}

/** The optional npm-configuration build secret every install line mounts (M120b). */
const NPMRC_MOUNT = '--mount=type=secret,id=npmrc,target=/root/.npmrc';

/** The guard every generated install line opens with (M111d), after the M120b mount. */
const GUARD = `RUN ${NPMRC_MOUNT} if [ -z "$NPM_CONFIG_REGISTRY" ]; then unset NPM_CONFIG_REGISTRY; fi && `;

describe('workspaceContainerFiles', () => {
  it.each(['node', 'bun', 'deno'] as const)(
    'sets production only in the %s runtime stage for both shapes',
    (runtime) => {
      for (const workspace of [true, false]) {
        const dockerfile = renderDockerfile(workspaceProfile(runtime), workspace);
        const stages = dockerfile.split(/^FROM /m).slice(1);
        // Deno: frontend, check, runtime, then fetch and the image, both FROM runtime (so they
        // inherit its ENV rather than repeating it). Bun and Node: build, runtime.
        const runtimeIndex = runtime === 'deno' ? 2 : stages.length - 1;
        const runtimeStage = stages[runtimeIndex]!;
        for (const [index, stage] of stages.entries())
          if (index !== runtimeIndex) expect(stage).not.toContain('ENV NODE_ENV=production');
        expect(runtimeStage).toContain('ENV NODE_ENV=production');
        expect(stages).toHaveLength(runtime === 'deno' ? 5 : 2);
        if (runtime === 'bun') {
          expect(dockerfile.match(/FROM oven\/bun:1\.4\.0-alpine/g)).toHaveLength(2);
          expect(
            dockerfile.match(/bun.lock is missing: run bun install and commit bun.lock/g),
          ).toHaveLength(2);
          expect(stages[0]).toContain('then bun run check; fi');
          const check = stages[0]!
            .split('\n')
            .find((line) => line.startsWith('RUN ') && line.includes('bun run check'));
          expect(check).not.toContain('--mount=type=secret');
          expect(stages[0]!.indexOf('then bun run check')).toBeGreaterThan(
            stages[0]!.indexOf('then bun run build'),
          );
        } else if (runtime === 'deno') {
          expect(stages[0]).toContain('for (const task of ["build", "check"])');
          // main.dev.ts is excluded from the context, so the stage's check copy drops it.
          expect(stages[0]).toContain('manifest.tasks.check.replaceAll(" main.dev.ts", "")');
          expect(stages[0]).toContain(
            '--allow-write=./.setu-build-task,./.setu-check-task,./.setu-check-cli,./deno.json,./deno.jsonc',
          );
          // The check runs in its own stage, so what the check's CLI writes never reaches the
          // image: the runtime stage copies build/ from the frontend stage (audit N1).
          expect(stages[0]).not.toContain('deno task check');
          expect(stages[1]!.startsWith('frontend AS check\n')).toBe(true);
          expect(runtimeStage).toContain('COPY --from=frontend ');
          // Nothing is copied from the check stage, not even its marker (audit N3).
          for (const stage of stages.slice(2)) expect(stage).not.toContain('COPY --from=check');
          // The token reaches only the fetch stage, which the image never ships; the image's one
          // install step bind-mounts what the fetch cached and its credential-free registry
          // settings, so approved scripts run without the token (#592 review).
          expect(stages[3]!.startsWith('runtime AS fetch\n')).toBe(true);
          expect(stages[4]!.startsWith('runtime\n')).toBe(true);
          const fetchRuns = stages[3]!.split('\n').filter((line) => line.startsWith('RUN '));
          expect(fetchRuns).toHaveLength(1);
          expect(fetchRuns[0]!.startsWith(`RUN ${NPMRC_MOUNT} `)).toBe(true);
          expect(fetchRuns[0]).toContain('--allow-write=/tmp/.setu-npmrc -');
          const imageRuns = stages[4]!.split('\n').filter((line) => line.startsWith('RUN '));
          expect(imageRuns).toHaveLength(1);
          expect(imageRuns[0]).not.toContain('type=secret');
          for (const mount of [
            '--mount=type=bind,from=fetch,source=/deno-dir,target=/tmp/.setu-fetched-cache',
            '--mount=type=bind,from=fetch,source=/srv,target=/tmp/.setu-fetched-srv',
            '--mount=type=bind,from=fetch,source=/tmp/.setu-npmrc,target=/root/.npmrc',
          ])
            expect(imageRuns[0]).toContain(mount);
          expect(stages[4]).not.toContain('COPY --from=fetch');
          expect(runtimeStage).toContain(
            'RUN --mount=type=bind,from=check,source=/tmp/.setu-checked,target=/tmp/.setu-checked true',
          );
          const runs = stages[0]!.split('\n').filter((line) => line.startsWith('RUN '));
          const mounted = runs.find((line) => line.includes('--mount=type=secret'));
          const check = stages[1]!.split('\n').find((line) => line.includes('deno task check'));
          // Every token fetch happens before any project code runs, and executes nothing; the
          // build then runs without the token; no later frontend or check step mounts it (#592 review).
          expect(mounted).toContain(
            'if [ -f .setu-build-task ]; then deno install --node-modules-dir=none; elif [ -f .setu-check-task ]; then deno cache --node-modules-dir=none main.ts setu.config.ts; fi',
          );
          expect(mounted).not.toContain('deno task build');
          expect(mounted).not.toContain('deno task check');
          const build = runs.findIndex((line) => line.includes('deno task build;'));
          expect(runs[build]).not.toContain('type=secret');
          expect(runs.indexOf(mounted!)).toBeLessThan(build);
          expect(runs.slice(build).some((line) => line.includes('type=secret'))).toBe(false);
          // The check's CLI is fetched with the token, never run beside it (audit F1): the
          // member's import map resolves the check task's bare `npm:@setu-ts/cli` to its
          // exact pin, so the pin is what gets cached — through the project's lock (in a
          // workspace, the ROOT's deno.lock, which the COPY puts beside the root
          // deno.json) — no matter what the task text says; the parser never reads it.
          expect(mounted).toContain(
            'manifest.imports["npm:@setu-ts/cli"].startsWith("npm:@setu-ts/cli@")',
          );
          expect(mounted).toContain(
            'if (pinned !== null) Deno.writeTextFileSync(".setu-check-cli", pinned);',
          );
          expect(mounted).toContain(
            'if [ -f .setu-check-cli ]; then deno cache --node-modules-dir=none "$(cat .setu-check-cli)"; fi',
          );
          // The pin's cache form never carries --no-lock: the locked check run would
          // then ask for versions the cache step resolved fresh. And the second
          // marker is gone: the parser no longer reads the task text at all.
          expect(mounted).not.toContain(
            'deno cache --no-lock --node-modules-dir=none "$(cat .setu-check-cli)"',
          );
          expect(mounted).not.toContain('.setu-check-cli-unlocked');
          // The build step installs the credential-free registry settings before reading the cache.
          expect(runs[build]!.startsWith('RUN cp /tmp/.setu-npmrc /root/.npmrc && ')).toBe(true);
          expect(mounted).toContain('--allow-write=/tmp/.setu-npmrc -');
          expect(check).not.toContain('--mount=type=secret');
          expect(check).toBe(
            'RUN if [ -z "$NPM_CONFIG_REGISTRY" ]; then unset NPM_CONFIG_REGISTRY; fi && if [ -f .setu-check-task ]; then deno task check; fi && touch /tmp/.setu-checked',
          );
        }
      }
    },
  );

  it('merges broker and sibling dependencies with declared health support', () => {
    const manifest: WorkspaceManifest = {
      ...manifestOf([]),
      members: [
        {
          name: 'orders',
          port: 3000,
          healthProbes: true,
          dependsOn: ['billing', 'plain', 'billing'],
        },
        { name: 'billing', port: 3001, healthProbes: true },
        { name: 'plain', port: 3002, healthProbes: false },
      ],
    };
    const yaml = contentsOf(workspaceContainerFiles(manifest, brokerSpec('redis')), COMPOSE_FILE);
    const orders = yaml.slice(yaml.indexOf('  orders:'), yaml.indexOf('\n  plain:'));
    expect(orders).toContain('redis:\n        condition: service_healthy');
    expect(orders).toContain('billing:\n        condition: service_healthy');
    expect(orders.match(/ {6}billing:/g)).toHaveLength(1);
    expect(orders).toContain('plain:\n        condition: service_started');
    expect(orders).toContain(
      "test: ['CMD', 'wget', '-q', '-O', '/dev/null', 'http://127.0.0.1:3000/ready']",
    );
    expect(orders).toContain(
      'interval: 5s\n      timeout: 3s\n      retries: 10\n      start_period: 30s',
    );
    expect(yaml.slice(yaml.indexOf('\n  plain:'), yaml.indexOf('\n  redis:'))).not.toContain(
      'healthcheck:',
    );
  });
  it('requires a separate shell key for each member generated secret', () => {
    const manifest: WorkspaceManifest = {
      ...manifestOf([]),
      members: [
        { name: 'web', port: 3000, generatedSecrets: ['SESSION_SECRET', 'JWT_SECRET'] },
        { name: 'admin-web', port: 3001, generatedSecrets: ['SESSION_SECRET'] },
        { name: 'api', port: 3002 },
      ],
    };
    const compose = contentsOf(
      workspaceContainerFiles(manifest, brokerSpec('memory')),
      COMPOSE_FILE,
    );
    expect(compose).toContain(
      "SESSION_SECRET: '${WEB_SESSION_SECRET:?set WEB_SESSION_SECRET — see README, Run the stack}'",
    );
    expect(compose).toContain(
      "JWT_SECRET: '${WEB_JWT_SECRET:?set WEB_JWT_SECRET — see README, Run the stack}'",
    );
    expect(compose).toContain(
      "SESSION_SECRET: '${ADMIN_WEB_SESSION_SECRET:?set ADMIN_WEB_SESSION_SECRET — see README, Run the stack}'",
    );
    expect(compose).not.toContain('API_SESSION_SECRET');
    expect(compose).toContain('path: ../apps/web/.env');
    expect(compose).toContain(
      '# Export ADMIN_WEB_SESSION_SECRET, WEB_SESSION_SECRET, WEB_JWT_SECRET first (README, Run the stack):',
    );
    expect(
      contentsOf(
        workspaceContainerFiles(
          { ...manifestOf([]), members: [{ name: 'api', port: 3002 }] },
          brokerSpec('memory'),
        ),
        COMPOSE_FILE,
      ),
    ).not.toContain('# Export ');
  });
  it('keeps the Node devtool out of the runtime image without a strip step', () => {
    const manifest: WorkspaceManifest = {
      ...manifestOf([{ name: 'a', port: 3000 }]),
      runtime: 'node',
      members: [{ name: 'a', port: 3000, devtoolPort: 4919 }],
    };
    const files = workspaceContainerFiles(manifest, brokerSpec('memory'), workspaceProfile('node'));
    const dockerfile = contentsOf(files, DOCKERFILE);
    const runtimeStage = dockerfile.slice(dockerfile.indexOf(' AS runtime'));
    expect(runtimeStage).toContain('npm ci --omit=dev');
    const copied = runtimeStage.split('\n').filter((line) => line.startsWith('COPY --from=build'));
    expect(copied).toEqual([
      'COPY --from=build /srv/apps/${MEMBER}/dist ./dist',
      'COPY --from=build /srv/apps/${MEMBER}/instrumentation.mjs ./',
      'COPY --from=build /srv/apps/${MEMBER}/buil[d] ./build/',
      'COPY --from=build /srv/apps/${MEMBER}/confi[g]/credentials.jso[n] ./config/',
    ]);
    expect(runtimeStage).not.toContain('diagnostics-plugin');
    expect(contentsOf(files, DOCKERIGNORE)).toContain('apps/*/main.dev.ts');
  });
  it('emits a Dockerfile, an ignore file and a Compose file, all managed', () => {
    const files = workspaceContainerFiles(
      manifestOf([{ name: 'orders', port: 3000 }]),
      brokerSpec('memory'),
    );
    expect(files.map((f) => f.path)).toEqual([DOCKERFILE, DOCKERIGNORE, COMPOSE_FILE]);
    // Managed, because both are regenerated on every `generate app`: without it
    // the second member would be refused as an overwrite.
    for (const file of files) expect(file.managed).toBe(true);
  });

  // V13-121: a Node member always has the preload its Dockerfile copies. The
  // file is createOnly, so an existing one is left byte for byte.
  it('emits a createOnly preload for every Node member', () => {
    const manifest: WorkspaceManifest = {
      ...manifestOf([
        { name: 'orders', port: 3000 },
        { name: 'billing', port: 3001 },
      ]),
      runtime: 'node',
    };
    const files = workspaceContainerFiles(manifest, brokerSpec('memory'), workspaceProfile('node'));
    const preload = files.find((file) => file.path === `apps/orders/${TELEMETRY_PRELOAD_PATH}`);
    expect(preload).toBeDefined();
    expect(preload?.createOnly).toBe(true);
    expect(preload?.managed).toBeUndefined();
    expect(preload?.contents).toBe(TELEMETRY_PRELOAD_CONTENTS);
    expect(
      files.find((file) => file.path === `apps/billing/${TELEMETRY_PRELOAD_PATH}`),
    ).toBeDefined();
  });

  it('emits no preload for a Bun or Deno member', () => {
    for (const runtime of ['bun', 'deno'] as const) {
      const manifest: WorkspaceManifest = {
        ...manifestOf([{ name: 'orders', port: 3000 }]),
        runtime,
      };
      const files = workspaceContainerFiles(
        manifest,
        brokerSpec('memory'),
        workspaceProfile(runtime),
      );
      expect(files.some((file) => file.path.endsWith(TELEMETRY_PRELOAD_PATH))).toBe(false);
    }
  });

  describe('the Dockerfile', () => {
    const dockerfile = () =>
      contentsOf(
        workspaceContainerFiles(manifestOf([{ name: 'orders', port: 3000 }]), brokerSpec('memory')),
        DOCKERFILE,
      );

    // One parameterized file rather than one per member (§11.1) — a workspace's
    // tenth service must not need a tenth near-identical Dockerfile.
    it('takes the member as a build argument', () => {
      expect(dockerfile()).toContain('ARG MEMBER');
      expect(dockerfile()).toContain(`COPY ${MEMBERS_DIR}/\${MEMBER}`);
    });

    // M39's finding: Kubernetes' runAsNonRoot refuses an image whose user is a
    // NAME — "cannot verify user is non-root" — while Docker resolves it happily,
    // so `USER deno` fails only once deployed.
    it('declares a numeric user', () => {
      expect(dockerfile()).toContain('USER 1000:1000');
      // The DIRECTIVE, not the substring: the file's own comment explains why a
      // named user is wrong, so a bare substring check fails on the explanation.
      expect(dockerfile()).not.toMatch(/^USER deno/m);
    });

    // A base older than the Deno that wrote the lockfile fails with
    // `Unsupported lockfile version`, and a floating tag makes that arrive on a
    // day nothing changed.
    it('pins the base image rather than floating', () => {
      expect(dockerfile()).toMatch(/FROM denoland\/deno:alpine-\d+\.\d+\.\d+/);
      expect(dockerfile()).not.toContain('deno:latest');
      expect(dockerfile()).not.toContain('deno:alpine\n');
    });

    // This is a security-focused framework; an image should not hand its process
    // every capability.
    it('runs with explicit permissions, never -A', () => {
      const contents = dockerfile();
      expect(contents).toContain('"--allow-net", "--allow-env", "--allow-read", "--allow-sys"');
      expect(contents).not.toContain('"-A"');
    });

    // Every member binds a different port, read from its own generated discovery
    // module, so one parameterized file has no single number to name.
    it('declares no EXPOSE, because the port is per member', () => {
      expect(dockerfile()).not.toContain('\nEXPOSE');
    });

    // Libraries and this file shipped together and did not compose: a member that
    // imports `@scope/shared` resolves it through `libs/`, and an image without
    // that directory fails at `deno cache` with the specifier unresolvable.
    // Reproduced by staging exactly this copy set outside Docker.
    //
    // The bracket glob is the load-bearing part, verified against a real build: a
    // plain `COPY libs` FAILS the build when the directory is absent, which every
    // workspace without a library would hit.
    it('copies every shared library, tolerating a workspace with none', () => {
      expect(dockerfile()).toContain('COPY lib[s] ./libs/');
    });

    // M99b: runtime must retain the exact versions cached at build time, while
    // refusing lockfile writes on the generated read-only root.
    it('starts with --frozen and retains the shipped dependency resolutions', () => {
      const lines = dockerfile().split('\n');
      const command = lines.find((line) => line.startsWith('CMD '));
      expect(command).toContain('"run", "--frozen"');
      expect(command).not.toContain('--no-lock');
      const fetch = lines.find((line) =>
        line.includes('&& deno cache --node-modules-dir=none main.ts'),
      );
      const install = lines.find((line) => line.includes('deno install --cached-only --frozen'));
      expect(fetch).toContain('deno install --node-modules-dir=none --frozen');
      // Only the registry-settings filter, which imports nothing, runs unlocked.
      for (const command of fetch!.match(/deno (?:install|cache)[^&;]*/g) ?? [])
        expect(command).not.toContain('--no-lock');
      expect(install).not.toContain('--no-lock');
    });

    // M111d: a gate builds against a local registry through this build argument.
    // Empty (the default) it is UNSET before the install, so npm, Deno and Bun use
    // their own default registry rather than an empty one; an ARG never reaches
    // the running container's environment.
    it('takes the install registry as an optional build argument', () => {
      const contents = dockerfile();
      expect(contents).toContain('ARG NPM_CONFIG_REGISTRY=');
      expect(contents).toContain(`${GUARD}deno cache --node-modules-dir=none main.ts`);
      expect(contents).not.toMatch(/^ENV NPM_CONFIG_REGISTRY/m);
      // A build argument's value lands in image history, so the file says so.
      expect(contents).toContain('never a\n# credential');
    });

    // Considered and rejected (plan §3.5), then MEASURED: with a cold cache and
    // a read-only root, a runtime fetch fails identically with and without
    // egress — fetched packages have nowhere to persist. --cached-only would
    // change the error message and nothing else, so its absence is pinned to
    // make any later "harden the CMD" edit read this record first.
    // The BUILD's token-free install uses --cached-only on purpose (it reads what the secret-mounted
    // fetch cached); the record above is about the runtime command.
    it('does not carry --cached-only on the start command, which could not work under a read-only root', () => {
      const command = dockerfile()
        .split('\n')
        .find((line) => line.startsWith('CMD '));
      expect(command).toBeDefined();
      expect(command).not.toContain('--cached-only');
    });

    // The comment rewrite (plan §2 C2): the guarantee above the build step now
    // names BOTH halves — no network, no lockfile write — and cites the gate
    // that proves them, so the promise is checkable prose. The strings below
    // exist only in comments; the flag itself is asserted by the first test.
    it('states the no-external-network, no-lockfile-write guarantee the generated gate proves', () => {
      const contents = dockerfile();
      expect(contents).toContain('--read-only with no external network');
      expect(contents).toContain('check:deploy --generated');
    });
  });

  describe('the ignore file', () => {
    const ignore = () =>
      contentsOf(
        workspaceContainerFiles(manifestOf([{ name: 'orders', port: 3000 }]), brokerSpec('memory')),
        DOCKERIGNORE,
      );

    // Docker reads `<context>/.dockerignore`, and the context is the workspace
    // ROOT — one under docker/ beside the Dockerfile is read by nothing.
    it('sits at the workspace root, where Docker looks for it', () => {
      expect(DOCKERIGNORE).toBe('.dockerignore');
    });

    // The expensive one: `COPY apps/${MEMBER}` otherwise lays the HOST's
    // node_modules over the one the image just installed — host-built native
    // binaries inside a Linux image, and the separated install layer invalidated
    // by any local install.
    it('keeps every node_modules out, member and library locations included', () => {
      const contents = ignore();
      expect(contents).toContain('\nnode_modules\n');
      expect(contents).toContain(`${MEMBERS_DIR}/*/node_modules`);
      expect(contents).toContain('libs/*/node_modules');
    });

    it('keeps the repository history out of the build context', () => {
      expect(ignore()).toContain('\n.git\n');
    });

    it('keeps every dotenv file out, and keeps the example (V9-39)', () => {
      const contents = ignore();
      expect(contents).toContain('\n**/.env\n');
      expect(contents).toContain('**/.env.*');
      expect(contents).toContain('!**/.env.example');
      // M120 audit F2: registry credentials never reach the context.
      expect(contents).toContain('\n**/.npmrc\n');
      // The rules cover .env and .env.* only; a custom --dotenv name is listed
      // from the workspace record (M140a F9), so the comment says so.
      expect(contents).toContain('Dotenv files whose names are .env or .env.*');
      expect(contents).toContain('A custom --dotenv name such as local.env is listed');
    });

    it('lists each member custom env file from the manifest, after the generic rules', () => {
      const lines = contentsOf(
        workspaceContainerFiles(
          {
            ...manifestOf([]),
            members: [
              { name: 'api', port: 3000, envFilePaths: ['secrets.env'] },
              { name: 'web', port: 3001 },
            ],
          },
          brokerSpec('memory'),
        ),
        DOCKERIGNORE,
      ).split('\n');
      expect(lines).toContain('apps/api/secrets.env');
      expect(lines.indexOf('apps/api/secrets.env')).toBeGreaterThan(
        lines.indexOf('!**/.env.example'),
      );
      expect(
        lines.filter((line) => line.startsWith('apps/') && !line.startsWith('apps/*')),
      ).toEqual(['apps/api/secrets.env']);
    });

    it('renders each member’s own rules under its folder, after the generic ones', () => {
      const lines = contentsOf(
        workspaceContainerFiles(
          {
            ...manifestOf([]),
            members: [
              { name: 'api', port: 3000, deploy: { dockerignore: ['secrets/', '*.sqlite'] } },
              { name: 'web', port: 3001 },
            ],
          },
          brokerSpec('memory'),
        ),
        DOCKERIGNORE,
      ).split('\n');
      expect(
        lines.filter((line) => line.startsWith('apps/') && !line.startsWith('apps/*')),
      ).toEqual(['apps/api/secrets/', 'apps/api/*.sqlite']);
      expect(lines.indexOf('apps/api/secrets/')).toBeGreaterThan(lines.indexOf('!**/.env.example'));
    });
  });

  describe('deploy settings', () => {
    /** Renders the Compose file for one member and returns its service block. */
    const serviceFor = (member: {
      name: string;
      port: number;
      healthProbes?: boolean;
      deploy?: {
        replicas?: number;
        resources?: { cpuRequest?: string; memoryRequest?: string; memoryLimit?: string };
        readiness?: { path?: string; initialDelaySeconds?: number; periodSeconds?: number };
        liveness?: { path?: string; initialDelaySeconds?: number; periodSeconds?: number };
        healthcheck?: {
          interval?: string;
          timeout?: string;
          retries?: number;
          startPeriod?: string;
        };
      };
    }) => {
      const manifest: WorkspaceManifest = {
        ...manifestOf([]),
        members: [member],
      };
      const compose = contentsOf(
        workspaceContainerFiles(manifest, brokerSpec('memory')),
        COMPOSE_FILE,
      );
      const block = compose.slice(
        compose.indexOf(`  ${member.name}:`),
        compose.indexOf('\n  #') === -1 ? compose.length : compose.indexOf('\n  #'),
      );
      return block;
    };

    it('renders the shipped literals for a member with no deploy block', () => {
      const block = serviceFor({ name: 'orders', port: 3000, healthProbes: true });
      expect(block).toContain(
        "test: ['CMD', 'wget', '-q', '-O', '/dev/null', 'http://127.0.0.1:3000/ready']",
      );
      expect(block).toContain(
        'interval: 5s\n      timeout: 3s\n      retries: 10\n      start_period: 30s',
      );
    });

    it('renders exactly the same files when a member has an unknown deploy key', () => {
      const member = {
        name: 'orders',
        port: 3000,
        healthProbes: true,
        deploy: { replicas: 2, healthcheck: { interval: '10s' } },
      };
      const withUnknown = { ...member, deploy: { ...member.deploy, replias: 3 } };
      const known: WorkspaceManifest = { ...manifestOf([]), members: [member] };
      const unknown: WorkspaceManifest = { ...manifestOf([]), members: [withUnknown] };
      expect(workspaceContainerFiles(unknown, brokerSpec('memory'))).toEqual(
        workspaceContainerFiles(known, brokerSpec('memory')),
      );
    });

    it('renders each healthcheck field: interval, timeout, retries, start period and URL path', () => {
      const block = serviceFor({
        name: 'orders',
        port: 3000,
        healthProbes: true,
        deploy: {
          healthcheck: { interval: '10s', timeout: '8s', retries: 20, startPeriod: '45s' },
          readiness: { path: '/ready-check' },
        },
      });
      expect(block).toContain(
        "test: ['CMD', 'wget', '-q', '-O', '/dev/null', 'http://127.0.0.1:3000/ready-check']",
      );
      expect(block).toContain('interval: 10s\n');
      expect(block).toContain('timeout: 8s\n');
      expect(block).toContain('retries: 20\n');
      expect(block).toContain('start_period: 45s');
    });

    it('keeps the default path and values for the fields a member leaves out', () => {
      const block = serviceFor({
        name: 'orders',
        port: 3000,
        healthProbes: true,
        deploy: { healthcheck: { interval: '10s' } },
      });
      expect(block).toContain(
        "test: ['CMD', 'wget', '-q', '-O', '/dev/null', 'http://127.0.0.1:3000/ready']",
      );
      expect(block).toContain('interval: 10s\n');
      expect(block).toContain('timeout: 3s\n');
      expect(block).toContain('retries: 10\n');
      expect(block).toContain('start_period: 30s');
    });
  });

  describe('the Compose file', () => {
    it('publishes each member on the port the manifest allocated it', () => {
      const compose = contentsOf(
        workspaceContainerFiles(
          manifestOf([
            { name: 'orders', port: 3000 },
            { name: 'billing', port: 3001 },
          ]),
          brokerSpec('memory'),
        ),
        COMPOSE_FILE,
      );
      expect(compose).toContain("- '3000:3000'");
      expect(compose).toContain("- '3001:3001'");
      // The same number on both sides: the container binds what its generated
      // entry binds, which is what every sibling's map names.
      expect(compose).not.toContain(':8000');
    });

    // The defect this closes is invisible on a host and total in a stack: two
    // containers do not share a loopback interface, so a member reading
    // `127.0.0.1` from its own map dials ITSELF on its sibling's port. Verified
    // against a real stack — with the variable the request is a 200, without it
    // the fetch fails.
    it('gives every member its siblings host, by service name', () => {
      const compose = contentsOf(
        workspaceContainerFiles(
          manifestOf([
            { name: 'orders', port: 3000 },
            { name: 'billing', port: 3001 },
            { name: 'shipping', port: 3002 },
          ]),
          brokerSpec('memory'),
        ),
        COMPOSE_FILE,
      );
      // orders learns both peers and NOT itself.
      const ordersBlock = compose.slice(compose.indexOf('  orders:'));
      expect(ordersBlock).toContain("BILLING_HOST: 'billing'");
      expect(ordersBlock).toContain("SHIPPING_HOST: 'shipping'");
      expect(ordersBlock.slice(0, ordersBlock.indexOf('  shipping:'))).not.toContain('ORDERS_HOST');
    });

    // A manifest a human has reordered must not turn a no-op regeneration into a
    // diff — the same reason the discovery map sorts its entries.
    it('sorts services by name', () => {
      const compose = contentsOf(
        workspaceContainerFiles(
          manifestOf([
            { name: 'orders', port: 3000 },
            { name: 'billing', port: 3001 },
          ]),
          brokerSpec('memory'),
        ),
        COMPOSE_FILE,
      );
      expect(compose.indexOf('  billing:')).toBeLessThan(compose.indexOf('  orders:'));
    });

    // M122: the member's gitignored .env reaches its container when it exists, and the image is
    // named as the Kubernetes manifest's comment builds it.
    it('reads each member .env optionally, before its generated environment', () => {
      const compose = contentsOf(
        workspaceContainerFiles(
          manifestOf([{ name: 'portal', port: 3001 }], 'redis'),
          brokerSpec('redis'),
        ),
        COMPOSE_FILE,
      );
      expect(compose).toContain('    image: shop-portal:dev\n    build:');
      expect(compose).toContain(
        '    env_file:\n      - path: ../apps/portal/.env\n        required: false\n    environment:',
      );
    });

    it('adds no backing service for a broker that needs none', () => {
      for (const name of ['memory'] as const) {
        const compose = contentsOf(
          workspaceContainerFiles(
            manifestOf([{ name: 'orders', port: 3000 }], name),
            brokerSpec(name),
          ),
          COMPOSE_FILE,
        );
        // The member's own `image: shop-orders:dev` (M122, now project-prefixed) is the only image named.
        expect([...compose.matchAll(/^\s*image: (.+)$/gm)].map((m) => m[1])).toEqual([
          'shop-orders:dev',
        ]);
        expect(compose).not.toContain('depends_on:');
      }
    });

    it('starts the broker and waits for it', () => {
      const compose = contentsOf(
        workspaceContainerFiles(
          manifestOf([{ name: 'orders', port: 3000 }], 'redis'),
          brokerSpec('redis'),
        ),
        COMPOSE_FILE,
      );
      expect(compose).toContain('  redis:');
      expect(compose).toContain('image: redis:7');
      expect(compose).toContain('condition: service_healthy');
      // The endpoint the member reads is the SERVICE name, not the loopback
      // address baked into its config for host development.
      expect(compose).toContain("REDIS_URL: 'redis://redis:6379'");
    });

    // The generated entry installs a SIGTERM handler, so this window is real
    // rather than decorative — a member without one dies from the signal in
    // milliseconds.
    it('gives every member a shutdown grace period and a restart policy', () => {
      const compose = contentsOf(
        workspaceContainerFiles(
          manifestOf([{ name: 'orders', port: 3000 }], 'nats'),
          brokerSpec('nats'),
        ),
        COMPOSE_FILE,
      );
      expect(compose).toContain('stop_grace_period: 45s');
      // The broker connection happens during plugin registration with no retry,
      // and the NATS image cannot be health-probed, so losing the race means the
      // member exits and Compose has to bring it back.
      expect(compose).toContain('restart: unless-stopped');
      expect(compose).toContain('condition: service_started');
    });

    it('ships the Service Bus emulator entity config beside the stack', () => {
      const files = workspaceContainerFiles(
        manifestOf([{ name: 'orders', port: 3000 }], 'service-bus'),
        brokerSpec('service-bus'),
      );
      expect(files.map((f) => f.path)).toContain('docker/servicebus-config.json');
      // Managed like the rest: regenerated on every member, never refused.
      expect(files.every((f) => f.managed === true)).toBe(true);
      const compose = contentsOf(files, COMPOSE_FILE);
      // Two containers, not one: the emulator keeps its state in SQL.
      expect(compose).toContain('  servicebus:');
      expect(compose).toContain('  sqlserver:');
      expect(compose).not.toContain('sqledge');
      expect(compose).toContain('/ServiceBus_Emulator/ConfigFiles/Config.json:ro');
    });

    // §3.16: the emulator values reach the member inside the stack through the
    // Compose-only map — the data connection AND the administration string for
    // Service Bus, the emulator host for Pub/Sub.
    it('sets every emulator value on the Compose member', () => {
      const bus = contentsOf(
        workspaceContainerFiles(
          manifestOf([{ name: 'orders', port: 3000 }], 'service-bus'),
          brokerSpec('service-bus'),
        ),
        COMPOSE_FILE,
      );
      expect(bus).toContain("SERVICE_BUS_CONNECTION_STRING: 'Endpoint=sb://servicebus;");
      expect(bus).toContain("SERVICE_BUS_ADMIN_CONNECTION_STRING: 'Endpoint=sb://servicebus:5300;");
      const pubsub = contentsOf(
        workspaceContainerFiles(
          manifestOf([{ name: 'orders', port: 3000 }], 'pubsub'),
          brokerSpec('pubsub'),
        ),
        COMPOSE_FILE,
      );
      expect(pubsub).toContain("PUBSUB_EMULATOR_HOST: 'pubsub:8085'");
    });

    it('renders no environment key for a member with nothing to set (M120b §3.6)', () => {
      // A bare `environment:` is YAML null, which Compose refuses for the whole file.
      const one = contentsOf(
        workspaceContainerFiles(manifestOf([{ name: 'api', port: 3000 }]), brokerSpec('memory')),
        COMPOSE_FILE,
      );
      // A member's block (the top-level secrets block's `environment: NPMRC` is not one).
      expect(one).not.toMatch(/^ {4}environment:\n/m);
      const two = contentsOf(
        workspaceContainerFiles(
          manifestOf([
            { name: 'api', port: 3000 },
            { name: 'web', port: 3001 },
          ]),
          brokerSpec('memory'),
        ),
        COMPOSE_FILE,
      );
      expect(two.match(/^ {4}environment:\n {6}\w/gm)).toHaveLength(2);
    });

    it('is empty of members before the first one is added', () => {
      const compose = contentsOf(
        workspaceContainerFiles(manifestOf([]), brokerSpec('memory')),
        COMPOSE_FILE,
      );
      expect(compose).toContain('services:');
      expect(compose).not.toContain('build:');
    });

    it('renders the recorded project name, overridable from the environment', () => {
      const compose = contentsOf(
        workspaceContainerFiles(
          manifestOf([{ name: 'orders', port: 3000 }], 'memory', 'my-app'),
          brokerSpec('memory'),
        ),
        COMPOSE_FILE,
      );
      expect(compose).toContain('name: ${COMPOSE_PROJECT_NAME:-my-app}');
      expect(compose).not.toContain('setu-workspace');
    });

    it('tags every member image <project>-<member>:dev, Compose’s own default', () => {
      const compose = contentsOf(
        workspaceContainerFiles(
          manifestOf(
            [
              { name: 'orders', port: 3000 },
              { name: 'billing', port: 3001 },
            ],
            'memory',
            'my-app',
          ),
          brokerSpec('memory'),
        ),
        COMPOSE_FILE,
      );
      expect(compose).toContain('image: my-app-orders:dev');
      expect(compose).toContain('image: my-app-billing:dev');
      // The unprefixed tag is what two sibling workspaces on one host collided on.
      expect(compose).not.toMatch(/image: (orders|billing):dev/);
    });
  });

  describe('the npm/bun Dockerfile arms', () => {
    // F5: the npm/bun arms of the parameterized Dockerfile (the `npmDockerfile`
    // function) are a different code path from the Deno arm and must be
    // exercised directly — the default profile is Deno, so without these the
    // npm/bun functions are never called and their coverage is a hollow
    // "100% branch / 0% function" artifact rather than real coverage.
    const dockerfileFor = (runtime: 'node' | 'bun') =>
      contentsOf(
        workspaceContainerFiles(
          manifestOf([{ name: 'orders', port: 3000 }]),
          brokerSpec('memory'),
          workspaceProfile(runtime),
        ),
        DOCKERFILE,
      );

    it('builds a Node member into the Node 24 image', () => {
      const contents = dockerfileFor('node');
      expect(contents).toContain('FROM node:24-alpine');
      expect(contents).not.toContain('denoland/deno');
      // The whole workspace installs, not one member: a member resolves its
      // dependencies through the ROOT manifest and lockfile.
      expect(contents).toContain('COPY package.json package-lock.json* ./');
      expect(contents).toContain(`${GUARD}npm ci`);
      expect(contents).toContain('npm ci --omit=dev --workspace apps/${MEMBER} --workspace libs');
      expect(contents).toContain('COPY --from=build /srv/apps/${MEMBER}/buil[d] ./build/');
      expect(contents).toContain('ARG NPM_CONFIG_REGISTRY=');
      // Numeric user, same reason as the Deno arm.
      expect(contents).toContain('USER 1000:1000');
      expect(contents).not.toMatch(/^USER deno/m);
      // The start command runs the member's entry via tsx.
      expect(contents).toContain(
        'CMD ["node", "--import", "./instrumentation.mjs", "--enable-source-maps", "dist/main.js"]',
      );
    });

    // V13-121: the Node Dockerfile keeps its unconditional `COPY --from=build`
    // of the preload — the file is required by the CMD, so the copy must not
    // become conditional. Bun and Deno never copy it (nor get the file).
    it('copies the preload unconditionally in the Node Dockerfile, and nowhere else', () => {
      const dockerfileFor = (runtime: 'node' | 'bun' | 'deno') =>
        contentsOf(
          workspaceContainerFiles(
            { ...manifestOf([{ name: 'orders', port: 3000 }]), runtime },
            brokerSpec('memory'),
            workspaceProfile(runtime),
          ),
          DOCKERFILE,
        );
      const node = dockerfileFor('node');
      expect(
        node.match(/COPY --from=build \/srv\/apps\/\$\{MEMBER\}\/instrumentation\.mjs/g),
      ).toHaveLength(1);
      expect(node).toContain(`COPY --from=build /srv/apps/\${MEMBER}/instrumentation.mjs ./`);
      for (const runtime of ['bun', 'deno'] as const)
        expect(dockerfileFor(runtime)).not.toContain('instrumentation.mjs');
    });

    it('builds a Bun member into the pinned Bun image', () => {
      const contents = dockerfileFor('bun');
      expect(contents).toContain('FROM oven/bun:1.4.0-alpine');
      expect(contents).not.toContain('node:24');
      expect(contents).not.toContain('denoland/deno');
      // Bun installs into each member's own node_modules as well as the root,
      // and runs the entry with `bun`.
      expect(contents).toContain(`${GUARD}{ test -f bun.lock ||`);
      expect(contents).toContain('&& bun install --frozen-lockfile');
      expect(contents).toContain('ARG NPM_CONFIG_REGISTRY=');
      expect(contents).toContain('USER 1000:1000');
      expect(contents).toContain('CMD ["bun", "run", "main.ts"]');
      expect(contents).toContain('--production');
      expect(contents).not.toContain('--filter');
      expect(contents).toContain('COPY bunfig.tom[l] ./');
    });

    // R7 (plan §1): this arm resolves through node_modules and writes no
    // deno.lock, so it cannot reach the read-only lockfile crash. The Deno-arm
    // flags are pinned ABSENT so a copy-paste cannot spread them to an arm
    // where they are noise.
    it('carries neither Deno-arm runtime flag', () => {
      for (const runtime of ['node', 'bun'] as const) {
        const contents = dockerfileFor(runtime);
        expect(contents).not.toContain('--no-lock');
        expect(contents).not.toContain('--cached-only');
      }
    });
  });
});

describe('the npmrc build secret (M120b)', () => {
  // Every RUN that installs packages mounts the optional secret; every other RUN
  // does not. The table is the claim: install steps per runtime, by what they run.
  // Steps that fetch with the token. The Deno frontend build runs without it, from the cache.
  const INSTALLS = [
    'npm ci',
    'bun install',
    'then deno install --node-modules-dir=none; elif',
    'deno cache --node-modules-dir=none main.ts',
  ];
  const runs = (dockerfile: string): string[] =>
    dockerfile.split('\n').filter((line) => line.startsWith('RUN '));
  for (const runtime of ['node', 'bun', 'deno'] as const) {
    for (const workspace of [true, false]) {
      it(`mounts it on exactly the install steps: ${runtime}, ${workspace ? 'workspace' : 'standalone'}`, () => {
        const lines = runs(renderDockerfile(workspaceProfile(runtime), workspace));
        const installs = lines.filter((line) => INSTALLS.some((step) => line.includes(step)));
        // Two each: the build-side fetch and the runtime install.
        expect(installs).toHaveLength(2);
        for (const line of installs) expect(line.startsWith(`RUN ${NPMRC_MOUNT} `)).toBe(true);
        if (runtime === 'deno') {
          const build = lines.find((line) => line.includes('deno task build;'));
          expect(build).toBeDefined();
          expect(build).not.toContain('type=secret');
          // Lifecycle scripts run only into a node_modules directory, so every Deno fetch beside
          // the token fills the global cache alone: even an `allowScripts` package runs nothing
          // there (#592 review). The table is every Deno command in a secret-mounted step.
          for (const line of installs) {
            const commands = line.match(/deno (?:install|cache)[^&;]*/g) ?? [];
            expect(commands.length).toBeGreaterThan(0);
            for (const command of commands) expect(command).toContain('--node-modules-dir=none');
            expect(line).not.toContain('deno task');
          }
          // The token-free steps that create node_modules read only the cache.
          for (const line of lines.filter((line) => line.includes('--cached-only')))
            expect(line).not.toContain('type=secret');
          expect(lines.filter((line) => line.includes('--cached-only'))).toHaveLength(2);
        }
        for (const line of lines.filter((line) => !installs.includes(line)))
          expect(line).not.toContain('type=secret');
        // Never a required secret: an absent one is the no-op build.
        expect(lines.join('\n')).not.toContain('required=');
      });
    }
  }

  it('passes it from Compose through an environment variable, never a file', () => {
    const compose = contentsOf(
      workspaceContainerFiles(
        manifestOf([
          { name: 'api', port: 3000 },
          { name: 'web', port: 3001 },
        ]),
        brokerSpec('memory'),
      ),
      COMPOSE_FILE,
    );
    expect(compose.match(/\n {6}secrets:\n {8}- npmrc\n/g)).toHaveLength(2);
    expect(compose).toContain('\nsecrets:\n  npmrc:\n    environment: NPMRC\n');
    expect(compose).not.toMatch(/^\s+file:/m);
  });
});

describe('renderDockerignore', () => {
  it('describes the build context as the workspace ROOT for a workspace', () => {
    const text = renderDockerignore('workspace', ['apps/orders/local.env']);
    expect(text).toContain(
      '# Generated by `setu`. The build context is the workspace ROOT, so this is',
    );
    expect(text).not.toContain("this project's directory");
    expect(text).toContain('apps/orders/local.env');
  });

  it("describes the build context as this project's directory for a standalone project", () => {
    const text = renderDockerignore('standalone', ['local.env']);
    expect(text).toContain(
      "# Generated by `setu`. The build context is this project's directory, so this is",
    );
    expect(text).not.toContain('the workspace ROOT');
    expect(text).toContain('local.env');
  });

  it('leaves out the same things in both kinds of project, and build folders per member', () => {
    const rules = (kind: 'workspace' | 'standalone'): string[] =>
      renderDockerignore(kind)
        .split('\n')
        .filter((line) => line !== '' && !line.startsWith('#'));
    const member = ['apps', 'libs'].flatMap((folder) =>
      ['coverage', 'dist', 'build'].map((name) => `${folder}/*/${name}`),
    );
    const workspace = rules('workspace');
    expect(workspace).toEqual(expect.arrayContaining(member));
    expect(workspace.filter((rule) => !member.includes(rule)).sort()).toEqual(
      rules('standalone').sort(),
    );
  });
});

describe('the embedded manifest parser of the Dockerfile first RUN', () => {
  // The parser runs under Deno exactly as the Dockerfile pipes it: the script
  // text is extracted from the rendered Dockerfile verbatim and fed on stdin,
  // so these cases exercise the emitted script, not a copy of it.
  const hasDeno = spawnSync('deno', ['--version']).status === 0;

  // One scratch DENO_DIR for the whole describe (created before the first
  // parseManifest call, removed after the last): the parser's pinned JSONC
  // reader is fetched from JSR at most once, into it, and the developer's
  // own cache is never written.
  let sharedDenoDir: string | undefined;
  beforeAll(() => {
    sharedDenoDir = mkdtempSync(join(tmpdir(), 'setu-check-cli-deno-dir-'));
  });
  afterAll(() => {
    if (sharedDenoDir !== undefined) rmSync(sharedDenoDir, { recursive: true, force: true });
  });

  /**
   * Runs the extracted parser against one member manifest in a temp directory.
   * Deno runs with the describe's ONE scratch `DENO_DIR` — the same shape as
   * the Dockerfile's own `DENO_DIR=/tmp/.setu-build-cache`, a build-fresh
   * cache — so the run never writes the developer's cache, and the parser's
   * pinned JSONC reader is fetched from JSR at most once for the describe.
   * Each call still carries the 60 s timeout, bounding a stalled fetch of
   * that reader against the synchronous `execFileSync` wait; the case's
   * timeout covers every call's cap (four calls × 60 s) plus the first fetch.
   *
   * @param manifest - The member's `deno.json` contents
   * @returns The `.setu-check-cli` contents — the import-map pin, the only CLI
   *   specifier the parser caches — or null when the member pins nothing; the
   *   parser writes no other `.setu-check-cli*` marker, which every call
   *   asserts
   */
  function parseManifest(manifest: Record<string, unknown>): string | null {
    const match = /printf '%s' '([^']*)' \| DENO_DIR=\/tmp\/\.setu-build-cache/.exec(
      renderDockerfile(workspaceProfile('deno')),
    );
    expect(match).not.toBeNull();
    const script = match?.[1] ?? '';
    const dir = mkdtempSync(join(tmpdir(), 'setu-check-cli-'));
    const denoDir = (): string => {
      // beforeAll has run before any test in this describe executes.
      if (sharedDenoDir === undefined) throw new Error('the describe scratch DENO_DIR is missing');
      return sharedDenoDir;
    };
    try {
      writeFileSync(join(dir, 'deno.json'), `${JSON.stringify(manifest, null, 2)}\n`);
      execFileSync(
        'deno',
        [
          'run',
          '--no-config',
          '--no-lock',
          '--no-prompt',
          '--allow-read=./deno.json,./deno.jsonc',
          '--allow-write=./.setu-build-task,./.setu-check-task,./.setu-check-cli,./deno.json,./deno.jsonc',
          '-',
        ],
        { cwd: dir, input: script, timeout: 60_000, env: { ...process.env, DENO_DIR: denoDir() } },
      );
      // The task text is no longer read for the CLI, so no second marker can
      // exist: every call proves the parser left no other `.setu-check-cli*`.
      const extras = readdirSync(dir).filter(
        (name) => name.startsWith('.setu-check-cli') && name !== '.setu-check-cli',
      );
      expect(extras, 'the parser must write no other CLI marker').toEqual([]);
      const marker = join(dir, '.setu-check-cli');
      return existsSync(marker) ? readFileSync(marker, 'utf8') : null;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // The describe's scratch DENO_DIR starts cold, so the FIRST call fetches the
  // parser's pinned JSONC reader from JSR into it — the same fetch the Docker
  // build's first RUN makes into its own build cache — and later calls reuse
  // it. Four calls × the 60 s per-call cap fits the 300 s case timeout.
  it.skipIf(!hasDeno)(
    "caches the member's import pin and nothing else, whatever the check task says",
    { timeout: 300_000 },
    () => {
      // 1. A mixed manifest: the import map pins one version but the check
      // task itself names another, unlocked. The parser never reads the task,
      // so the PIN is what gets cached; the map does not redirect that versioned
      // specifier, so such a task is unsupported until it is upgraded to the
      // bare `npm:@setu-ts/cli` the generator writes.
      expect(
        parseManifest({
          tasks: {
            check:
              'deno check main.ts setu.config.ts && deno run -A --no-lock npm:@setu-ts/cli@0.12.0 check',
          },
          imports: {
            '@setu-ts/cli': 'npm:@setu-ts/cli@0.13.0',
            'npm:@setu-ts/cli': 'npm:@setu-ts/cli@0.13.0',
          },
        }),
      ).toBe('npm:@setu-ts/cli@0.13.0');
      // 2. An OLD member mid-upgrade: a versioned, `--no-lock` task with no
      // pin in `imports` — no marker is written, so the CLI cache step is a no-op.
      expect(
        parseManifest({
          tasks: {
            check:
              'deno check main.ts setu.config.ts && deno run -A --no-lock npm:@setu-ts/cli@0.12.0 check',
          },
        }),
      ).toBeNull();
      // 3. The current member: the check task names the CLI bare and the
      // import map pins it — the pin is what gets cached, through the
      // project's lock, via `.setu-check-cli`.
      expect(
        parseManifest({
          tasks: {
            check:
              'deno check main.ts setu.config.ts && deno run --allow-read --allow-env --allow-run --allow-sys npm:@setu-ts/cli check',
          },
          imports: {
            '@setu-ts/cli': 'npm:@setu-ts/cli@0.13.0',
            'npm:@setu-ts/cli': 'npm:@setu-ts/cli@0.13.0',
          },
        }),
      ).toBe('npm:@setu-ts/cli@0.13.0');
      // 4. A pin that does not start `npm:@setu-ts/cli@` (here: no version) is
      // not a cacheable specifier — no marker, nothing cached.
      expect(
        parseManifest({
          tasks: {
            check:
              'deno check main.ts setu.config.ts && deno run --allow-read --allow-env --allow-run --allow-sys npm:@setu-ts/cli check',
          },
          imports: {
            '@setu-ts/cli': 'npm:@setu-ts/cli@0.13.0',
            'npm:@setu-ts/cli': 'npm:@setu-ts/cli',
          },
        }),
      ).toBeNull();
    },
  );
});
