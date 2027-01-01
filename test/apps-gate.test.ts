import { readFile, readdir, stat, mkdir, writeFile, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { tempDir } from './node-helpers.ts';
import { workspaceMembers } from '../scripts/lib/workspace.ts';
import {
  classifySmokeExitCode,
  malformedAppDirMessage,
  checkApps,
  unexpectedSkips,
} from '../scripts/check-apps.ts';

interface AppConfig {
  readonly scripts?: Readonly<Record<string, string>>;
}

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, 'utf8')) as T;
}

describe('application gate configuration', () => {
  it('supplies the M109b within-real backend guards in every suite workflow', async () => {
    for (const path of ['ci', 'drift', 'release']) {
      const workflow = await readFile(`.github/workflows/${path}.yml`, 'utf8');
      expect(workflow).toContain('DYNAMODB_ENDPOINT_URL: http://127.0.0.1:8000');
      expect(workflow).toContain(
        'OUTBOX_POSTGRES_URL: postgres://postgres:postgres@127.0.0.1:5433/postgres',
      );
      expect(workflow).toContain(
        'MONGODB_RS_URI: mongodb://127.0.0.1:27018/?replicaSet=rs0&directConnection=true',
      );
      expect(workflow).toContain('MONGODB_URI: mongodb://127.0.0.1:27017');
      expect(workflow).toContain('BIGTABLE_EMULATOR_ENDPOINT: 127.0.0.1:8086');
    }
  });

  it('fails CI when the example gate changes tracked application files', async () => {
    const workflow = await readFile('.github/workflows/ci.yml', 'utf8');
    const start = workflow.indexOf('\n  node:');
    const end = workflow.indexOf('\n  publish-dry-run:');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const nodeJob = workflow.slice(start, end);
    // Same step, immediately after the gate: an assertion elsewhere or a
    // failure-tolerant shell command would let lockfile drift pass again.
    expect(nodeJob).toMatch(
      /- name: Example applications\n {8}if: matrix\.shard == 'static'\n {8}run: \|\n {10}pnpm run check:apps\n {10}git diff --exit-code -- apps\n {8}env:/,
    );
  });

  it('keeps applications outside the published member inventory', async () => {
    expect((await workspaceMembers()).some((entry) => entry.includes('apps'))).toBe(false);
    expect(await readFile('pnpm-workspace.yaml', 'utf8')).toContain('apps/*');
  });

  it('requires every example application to declare start and smoke tasks', async () => {
    for await (const entry of await readdir('apps', { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const config = await readJson<AppConfig>(`apps/${entry.name}/package.json`);
      expect(config.scripts?.start).toBeDefined();
      expect(config.scripts?.smoke).toBeDefined();
      const pkg = await readJson<{ private: boolean; dependencies: Record<string, string> }>(
        `apps/${entry.name}/package.json`,
      );
      expect(pkg.private).toBe(true);
      expect(pkg.dependencies.tsx).toBeDefined();
      await expect(stat(`apps/${entry.name}/deno.json`)).rejects.toThrow();
    }
  });

  it('keeps the realtime-client exercise out of the CI skip allowlist', async () => {
    const workflow = await readFile('.github/workflows/ci.yml', 'utf8');
    // Scoped to the `node` job, not the whole file: `node-compat` and
    // `bun-compat` declare the same two actions, so a repo-wide `toContain`
    // stays green after they are removed from the job that runs `check:apps`.
    const nodeJob = workflow.slice(
      workflow.indexOf('\n  node:'),
      workflow.indexOf('\n  publish-dry-run:'),
    );
    expect(nodeJob).not.toBe('');
    expect(nodeJob).toContain('actions/setup-node@v4');
    expect(nodeJob).toContain('oven-sh/setup-bun@v2');
    const allowSkip = workflow.match(/ALLOW_SKIP:\s*([^\n]+)/)?.[1] ?? '';
    expect(allowSkip).not.toContain('realtime-clients');
  });

  it('keeps fork pull requests as no-checkout proposals', async () => {
    const workflow = await readFile('.github/workflows/ci.yml', 'utf8');
    const policyStart = workflow.indexOf('\n  fork-contribution-policy:');
    const nodeStart = workflow.indexOf('\n  node:');
    const policyJob = workflow.slice(policyStart, nodeStart);

    expect(policyStart).not.toBe(-1);
    expect(nodeStart).toBeGreaterThan(policyStart);
    expect(policyJob).toContain('name: Fork contribution policy');
    expect(policyJob).toContain('runs-on: ubuntu-latest');
    expect(policyJob).toContain("github.event_name == 'pull_request'");
    expect(policyJob).toContain(
      'github.event.pull_request.head.repo.full_name != github.repository',
    );
    expect(policyJob).not.toContain('actions/checkout');
    expect(policyJob).not.toContain('services:');

    const repositoryBranchOnly =
      "if: github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository";
    for (const job of [
      'node',
      'deno-lane',
      'boundary-compatibility',
      'deploy',
      'publish-dry-run',
      'jsr-dry-run',
      'deno-view-plugin-resolution',
      'audit',
    ]) {
      expect(workflow).toContain(`  ${job}:\n    ${repositoryBranchOnly}`);
    }

    // The compatibility jobs moved to their own workflow because they install
    // the PUBLISHED packages and so cannot be affected by a pull request. The
    // guard has to move WITH them: that workflow still has a `pull_request`
    // trigger (path-filtered to `compat/`), so a fork PR touching the suite
    // would otherwise run it.
    const compat = await readFile('.github/workflows/compat.yml', 'utf8');
    for (const job of ['node-compat', 'bun-compat']) {
      expect(compat).toContain(`  ${job}:\n    ${repositoryBranchOnly}`);
    }
    // And they must not silently become per-PR jobs again: the triggers are
    // what make them cheap.
    expect(compat).toContain('schedule:');
    expect(compat).toContain('workflow_dispatch:');
    expect(compat).toContain("- 'compat/**'");
    expect(workflow).not.toContain('  node-compat:');
    expect(workflow).not.toContain('  bun-compat:');
  });

  it('keeps a documented smoke skip distinct from a passing smoke check', () => {
    expect(classifySmokeExitCode({ code: 77, success: false, signal: null })).toBe('skipped');
    expect(classifySmokeExitCode({ code: 0, success: true, signal: null })).toBe('passed');
  });

  it('keeps docs/upgrading.md indexed in docs/README.md', async () => {
    // M90h: the upgrade guide is the durable home for reader-side steps the
    // CHANGELOG used to bury in feature entries. Nothing forces a new guide
    // to be reachable, so the index entry is asserted here — dropping it
    // orphans the guide rather than deleting it, which is the worse of the
    // two. `check:docs` validates the link once it exists; it cannot see an
    // entry that was never written.
    const index = await readFile('docs/README.md', 'utf8');
    expect(index).toContain('[Upgrading Setu-TS](./upgrading.md)');
    await stat('docs/upgrading.md'); // throws NotFound if the link dangles
  });
});

describe('unexpectedSkips', () => {
  it('returns empty array when no apps skipped', () => {
    expect(unexpectedSkips([], ['cloudflare'])).toEqual([]);
  });

  it('returns empty array when all skipped apps are in the allowlist', () => {
    expect(unexpectedSkips(['cloudflare'], ['cloudflare'])).toEqual([]);
  });

  it('returns the unexpected skips when allowlist does not cover them', () => {
    expect(unexpectedSkips(['realtime', 'cloudflare'], ['cloudflare'])).toEqual(['realtime']);
  });

  it('treats every skip as unexpected when ALLOW_SKIP is set but lists nothing', () => {
    // Not the ALLOW_SKIP-unset case: checkApps() never calls this function when
    // the variable is absent, so warn-only mode is the caller's branch, not this one.
    expect(unexpectedSkips(['cloudflare'], [])).toEqual(['cloudflare']);
  });
});

describe('real-backend CI wiring', () => {
  // The three deepened Redis tests (cache/messaging/queue `redis-real-import`)
  // guard on REDIS_URL and log SKIP when it is absent. That guard is right for
  // local development and silent in CI: drop REDIS_URL from the workflow and all
  // three skip while the job stays green — precisely the "a skip a provided
  // backend should have covered is a regression, not a pass" failure that M53
  // fixes for `apps/`. These assertions extend the same rule to the package
  // tests M53 added, so the wiring cannot be removed without a red gate.

  it('declares a Redis service and REDIS_URL on the deno job', async () => {
    const workflow = await readFile('.github/workflows/ci.yml', 'utf8');
    expect(workflow).toContain('REDIS_URL: redis://localhost:6379');
    expect(workflow).toContain('image: redis:7');
    // The port mapping is load-bearing: the job runs directly on the runner,
    // where a service label is not a resolvable hostname and only a mapped port
    // on localhost is reachable.
    expect(workflow).toContain('- 6379:6379');
  });

  it('declares the Mongo service, URI, and scoped database-plugin permission', async () => {
    for (const workflow of ['.github/workflows/ci.yml', '.github/workflows/release.yml']) {
      const workflowText = await readFile(workflow, 'utf8');
      expect(workflowText).toContain('MONGODB_URI: mongodb://127.0.0.1:27017');
      expect(workflowText).toContain('image: mongo:7');
      expect(workflowText).toContain('- 27017:27017');
    }
    const config = await readJson<{
      readonly test?: { readonly permissions?: { readonly net?: readonly string[] } };
    }>('packages/database-plugin/deno.json');
    // M79 §7 added `127.0.0.1:5433` for the live Prisma/PostgreSQL suite
    // (guarded on POSTGRES_URL); M80 added `127.0.0.1:8000` for the DynamoDB
    // emulator suite guarded on DYNAMODB_ENDPOINT (pinned in the test below),
    // and M81 added `127.0.0.1:8082` for the guarded Cosmos emulator suite —
    // M82 added `127.0.0.1:8086` for the Bigtable emulator suite — M90f added
    // `127.0.0.1:1`, a deliberately CLOSED port the Mongo and DynamoDB
    // unguarded connect-refusal cases point at (the signal is the driver's
    // refusal, which needs no backend). All endpoint-scoped in the manifest,
    // because a CLI `--allow-net` would REPLACE this block rather than union
    // with it.
    expect(config.test?.permissions?.net).toEqual([
      '127.0.0.1:27017',
      'localhost:27017',
      '127.0.0.1:5433',
      '127.0.0.1:8000',
      '127.0.0.1:8082',
      '127.0.0.1:8086',
      '127.0.0.1:1',
    ]);
  });

  it('starts Keycloak and declares its URL and grant (M100b §6)', async () => {
    const workflow = await readFile('.github/workflows/ci.yml', 'utf8');
    // A step rather than a service: the realm is imported by a COMMAND and a
    // volume, neither of which a service block can set. Pinned so a later edit
    // cannot drop it and turn the real-provider suite into a permanent skip.
    expect(workflow).toContain('quay.io/keycloak/keycloak:26.4 start-dev --import-realm');
    expect(workflow).toContain('-p 127.0.0.1:8180:8080');
    expect(workflow).toContain(
      'packages/auth-plugin/test/fixtures/keycloak:/opt/keycloak/data/import:ro',
    );
    expect(workflow).toContain('KEYCLOAK_URL: http://localhost:8180');
    expect(workflow).toContain(
      'http://localhost:8180/realms/setu/.well-known/openid-configuration',
    );
    const config = await readJson<{
      test: { permissions: { net: string[] } };
    }>('packages/auth-plugin/deno.json');
    expect(config.test.permissions.net).toContain('localhost:8180');
    // M100c: the sign-in suite rides the same container and the same guard.
    for (const file of [
      'packages/auth-plugin/test/e2e/keycloak-issuer-real.test.ts',
      'packages/auth-plugin/test/e2e/keycloak-sign-in-real.test.ts',
    ]) {
      const suite = await readFile(file, 'utf8');
      expect(suite).toContain("process.env['KEYCLOAK_URL']");
      expect(suite).toContain('skip: BASE === undefined');
    }
    // The realm the sign-in suite logs into: a standard-flow client and a user.
    const realm = await readJson<{
      clients: { clientId: string; standardFlowEnabled?: boolean }[];
      users?: { username: string }[];
    }>('packages/auth-plugin/test/fixtures/keycloak/setu-realm.json');
    expect(
      realm.clients.find((client) => client.clientId === 'setu-web')?.standardFlowEnabled,
    ).toBe(true);
    expect(realm.users?.map((user) => user.username)).toContain('alice');
  });

  it('starts the Bigtable emulator and declares its endpoint and grant (M82 §3.13)', async () => {
    const workflow = await readFile('.github/workflows/ci.yml', 'utf8');
    // Started as a STEP rather than a `services:` container, because the
    // Google Cloud CLI image's default command is a shell and a service block
    // has no way to set one — `options` reaches `docker create` before the
    // image, while the command comes after it. Pinning the step keeps a later
    // edit from quietly dropping the emulator and turning the guarded suite
    // into a permanent skip while CI stays green.
    expect(workflow).toContain('gcr.io/google.com/cloudsdktool/google-cloud-cli:emulators');
    expect(workflow).toContain('gcloud beta emulators bigtable start --host-port=0.0.0.0:8086');
    // The container must publish on loopback at the exact host:port both the
    // suite's endpoint and the manifest's net grant address.
    expect(workflow).toContain('-p 127.0.0.1:8086:8086');
    // `127.0.0.1` rather than `localhost`: the SDK speaks gRPC, and a
    // `host:port` grant does not authorize the DNS lookup a hostname needs, so
    // an IP literal is what keeps the grant endpoint-scoped (the M70g lesson).
    expect(workflow).toContain('BIGTABLE_EMULATOR_ENDPOINT: 127.0.0.1:8086');
    // The readiness wait is load-bearing: the emulator speaks gRPC, so there
    // is no HTTP endpoint to poll, and without the wait the suite would race
    // a container that has not bound its port — which surfaces as a failure,
    // not a skip, but a confusing one.
    expect(workflow).toContain('/dev/tcp/127.0.0.1/8086');
    const config = await readJson<{
      readonly test?: { readonly permissions?: { readonly net?: readonly string[] } };
    }>('packages/database-plugin/deno.json');
    expect(config.test?.permissions?.net).toContain('127.0.0.1:8086');
  });

  it('declares the DynamoDB Local service, endpoint env, and scoped grant (M80 §6.2)', async () => {
    const workflow = await readFile('.github/workflows/ci.yml', 'utf8');
    // Pinned to a VERSION, never `latest`: the guarded suite asserts this
    // emulator's behaviour, and a floating tag can change it between runs.
    // Asserted as a pattern rather than a literal so a later upgrade is a
    // one-line bump, while re-floating the tag still fails.
    expect(workflow).toMatch(/image: amazon\/dynamodb-local:\d+\.\d+\.\d+\n/);
    expect(workflow).not.toContain('image: amazon/dynamodb-local:latest');
    // The port mapping is load-bearing exactly as for Redis/Mongo above: the
    // job runs directly on the runner, and both the suite's endpoint and the
    // manifest's net grant address exactly 127.0.0.1:8000.
    expect(workflow).toContain('- 8000:8000');
    expect(workflow).toContain('DYNAMODB_ENDPOINT: http://127.0.0.1:8000');
    // The POST ListTables probe is load-bearing: a bare GET / answers 400, so
    // a naive `curl -f /` healthcheck would never turn the service healthy —
    // the guarded suite would then skip while CI stayed green, which is the
    // exact failure these pins exist to end. Pinning the target header keeps
    // the probe from decaying into that GET.
    expect(workflow).toContain('-X POST');
    expect(workflow).toContain('DynamoDB_20120810.ListTables');
    const config = await readJson<{
      readonly test?: { readonly permissions?: { readonly net?: readonly string[] } };
    }>('packages/database-plugin/deno.json');
    expect(config.test?.permissions?.net).toContain('127.0.0.1:8000');
  });

  it('pins ElasticMQ image and declares SQS local-region/credentials', async () => {
    const workflow = await readFile('.github/workflows/ci.yml', 'utf8');
    // Pin the ElasticMQ image to avoid drift from `latest`
    expect(workflow).toContain('image: softwaremill/elasticmq-native:1.7.1');
    // SQS_ENDPOINT_URL must be present for the e2e test guard
    expect(workflow).toContain('SQS_ENDPOINT_URL: http://localhost:9324');
    // AWS SDK requires region and dummy credentials for local emulator
    expect(workflow).toContain('SQS_REGION: us-east-1');
    expect(workflow).toContain('AWS_ACCESS_KEY_ID: test');
    expect(workflow).toContain('AWS_SECRET_ACCESS_KEY: test');
  });

  it('keeps the M95b Service Bus outage suite deliberately local-only (M95b §3.4)', async () => {
    // Corrected in code review: the ORIGINAL reason recorded here — "a second
    // consecutive run fails with RequestTimeoutError" — is R11, and it is a
    // property of the E2E suite's RPC step, not of this outage suite, which
    // restarts `he-sb` itself. Measured: two consecutive outage runs against a
    // 21-minute-old container both pass with no restart between them. The two
    // reasons that DO hold are the image size and the emulator's absent
    // administration endpoint, which no CI service container would change.
    // The Cosmos suite (M81) is local-only on image size too. What keeps a
    // local-only suite honest is that its absence from CI is ASSERTED here
    // rather than implicit — a later reader must not mistake it for an
    // oversight — and that the doc keeps naming the guard variable and the
    // run command the suite is guarded on.
    const workflow = await readFile('.github/workflows/ci.yml', 'utf8');
    expect(workflow).not.toContain('servicebus-emulator');
    expect(workflow).not.toContain('SERVICEBUS_CONNECTION_STRING');
    const doc = await readFile('docs/messaging-emulators.md', 'utf8');
    expect(doc).toContain('service-bus-outage-real.test.ts');
    expect(doc).toContain('SERVICEBUS_CONNECTION_STRING');
  });

  it('pins the RabbitMQ service at major version 4 (M70l §3.1)', async () => {
    const workflow = await readFile('.github/workflows/ci.yml', 'utf8');
    const rabbitLine = workflow
      .split('\n')
      .find((line) => line.trim().startsWith('image: rabbitmq:'));
    expect(rabbitLine).toBeDefined();
    // 3.13 accepts the pre-M70l queue declaration, so X10-1 is INVISIBLE
    // there — pointing CI back at major version 3 makes the declaration
    // suite pass vacuously. The gate cannot be silently reverted.
    expect(rabbitLine).toMatch(/image: rabbitmq:(4|-)/);
    expect(rabbitLine).not.toContain('rabbitmq:3');
  });

  it('grants each Redis package the net permission its guarded test needs', async () => {
    // auth-plugin and scheduler-plugin joined with the connection-error suites
    // (their Redis stores/locks build ioredis clients too).
    const redisPackages = [
      'cache-plugin',
      'messaging-plugin',
      'auth-plugin',
      'scheduler-plugin',
      'idempotency-plugin',
    ];
    for (const pkg of redisPackages) {
      const config = await readJson<{
        readonly test?: { readonly permissions?: { readonly net?: readonly string[] } };
      }>(`packages/${pkg}/deno.json`);
      // Scoped, not `true`: the grant exists for the Redis round trips alone.
      // messaging-plugin also carries the RabbitMQ outage suite (M70c §3.7),
      // so it grants the AMQP port too — plus the two cloud emulators
      // `docs/messaging-emulators.md` documents, without which their e2e suites
      // could not pass under the former Deno package runner (they failed with
      // `getaddrinfo EPERM` and gRPC `Name resolution failed` while the doc's
      // standalone `--allow-all` command hid it).
      //
      // 5673 rather than the emulator's own 5672, which RabbitMQ already holds.
      // Still endpoint-scoped, never loopback-wide: the Pub/Sub suite addresses
      // the emulator as `127.0.0.1:8085` so grpc-js skips the DNS lookup a
      // `host:port` grant does not authorize, which is what avoids the bare
      // `localhost` entry M53 rejected.
      if (pkg === 'messaging-plugin') {
        expect(config.test?.permissions?.net).toEqual([
          '127.0.0.1:6379',
          'localhost:6379',
          '127.0.0.1:5672',
          'localhost:5672',
          '127.0.0.1:5673',
          'localhost:5673',
          '127.0.0.1:8085',
          'localhost:8085',
          // M90d §3.5: the NATS and Kafka real-backend suites.
          '127.0.0.1:4222',
          'localhost:4222',
          '127.0.0.1:9092',
          'localhost:9092',
          // M107 §6: the outbox real-backend suites — PostgreSQL (5433, the
          // port database-plugin already grants), the standalone MongoDB the
          // refusal test drives, the replica set, DynamoDB Local, the Bigtable
          // emulator and the local-only Cosmos emulator. IP literals only.
          '127.0.0.1:5433',
          '127.0.0.1:27017',
          '127.0.0.1:27018',
          '127.0.0.1:8000',
          '127.0.0.1:8086',
          '127.0.0.1:8082',
        ]);
      } else if (pkg === 'idempotency-plugin') {
        expect(config.test?.permissions?.net).toEqual([
          '127.0.0.1:6379',
          'localhost:6379',
          '127.0.0.1:5433',
          '127.0.0.1:27017',
          '127.0.0.1:27018',
          '127.0.0.1:8000',
          '127.0.0.1:8086',
        ]);
      } else if (pkg === 'auth-plugin') {
        // M100b §6: plus the real-provider Keycloak suite, endpoint-scoped.
        expect(config.test?.permissions?.net).toEqual([
          '127.0.0.1:6379',
          'localhost:6379',
          'localhost:8180',
        ]);
      } else {
        expect(config.test?.permissions?.net).toEqual(['127.0.0.1:6379', 'localhost:6379']);
      }
    }
    // queue-plugin also needs ElasticMQ endpoints for SQS e2e and the
    // RabbitMQ port for the M70c §3.7 queue outage suite.
    const queueConfig = await readJson<{
      readonly test?: { readonly permissions?: { readonly net?: readonly string[] } };
    }>('packages/queue-plugin/deno.json');
    expect(queueConfig.test?.permissions?.net).toEqual([
      '127.0.0.1:6379',
      'localhost:6379',
      '127.0.0.1:9324',
      'localhost:9324',
      '127.0.0.1:5672',
      'localhost:5672',
    ]);
  });

  it('pins the M70c §3.7 real-outage services, ports, and env vars', async () => {
    // The five §3.7 outage-real.test.ts suites guard on RABBITMQ_URL /
    // REDIS_URL / S3_ENDPOINT_URL / SMTP_URL and are NOT in ALLOW_SKIP, so a
    // dropped service or a missing var must fail CI, not skip. These pins keep
    // the service, the port mapping, and the env var from drifting.
    for (const workflow of ['.github/workflows/ci.yml', '.github/workflows/release.yml']) {
      const text = await readFile(workflow, 'utf8');
      // RabbitMQ (messaging broker + queue outage suites). Major version 4 is
      // load-bearing since M70l §3.1 — 3.13 accepts the queue declaration the
      // defect lives in, so a revert to 3 makes those suites pass vacuously.
      expect(text).toContain('image: rabbitmq:4-management-alpine');
      expect(text).toContain('- 5672:5672');
      expect(text).toContain('RABBITMQ_URL: amqp://localhost:5672');
      // MinIO (storage S3 outage suite). A docker-run STEP, not a service:
      // the image's entrypoint is the bare `minio` binary, so it needs the
      // `server /data` argument a service block cannot pass. Pinning the
      // argument matters as much as the image — without it the container
      // prints usage and exits 0, so the suite would find nothing listening
      // and skip. The image is digest-pinned because its registry serves only
      // `:latest`; Docker Hub (2026-09-11) and quay.io (2026-09-24) both
      // stopped serving `minio/minio` anonymously, so neither may come back.
      expect(text).toContain(
        'cgr.dev/chainguard/minio@sha256:bd014394a80898e68c149f2311fdf8d5a2c2f3bb2c33b9327ae6d02b4b065ae1 server /data',
      );
      // A tag (`:`) or a digest (`@`) — either names an image from a registry
      // that no longer serves it. A bare `minio/minio` in a comment is history.
      expect(text).not.toMatch(/minio\/minio[:@]/);
      // The readiness loop is as load-bearing as the image, and asserting it
      // against the whole file would pass on the Bigtable/NATS/Kafka steps'
      // identical scaffolding — so scope to the MinIO step and assert the
      // probe, the bound, and the non-zero exit. Without the loop the suite
      // races a server that is still formatting its pool; without the `exit 1`
      // a server that never came up is reported as a healthy start.
      const minioStep = text.slice(text.indexOf('- name: Start MinIO')).split('\n      - name:')[0];
      expect(minioStep).toContain('http://localhost:9000/minio/health/ready');
      expect(minioStep).toMatch(/for _ in \$\(seq 1 \d+\); do/);
      expect(minioStep).toContain('docker logs m70c-minio');
      expect(minioStep).toContain('exit 1');
      // A service container takes no `command`/`environment` key, so a block
      // carrying either is an invalid workflow — and the text pins above would
      // still pass. Assert their absence too.
      expect(text).not.toMatch(/^\s+command:/m);
      expect(text).not.toMatch(/^ {8}environment:/m);
      expect(text).toContain('-p 127.0.0.1:9000:9000');
      expect(text).toContain('S3_ENDPOINT_URL: http://localhost:9000');
      // Mailpit (mail SMTP outage suite)
      expect(text).toContain('image: axllent/mailpit:v1.20.4');
      expect(text).toContain('- 1025:1025');
      expect(text).toContain('SMTP_URL: smtp://localhost:1025');
    }
  });

  it('pins the RabbitMQ durability restart suites, their guard, and their grants', async () => {
    // Each suite restarts the CI RabbitMQ service to prove persistent
    // messages/jobs survive it, with a transient control losing its own in the
    // same restart. They guard with `skip:` on RABBITMQ_URL, so a deleted
    // file, a dropped guard, a lost restart, or a lost `docker`/AMQP grant
    // would turn the only proof of durability into a silent skip.
    const suites = [
      ['messaging-plugin', 'REAL RabbitMQ message durability'],
      ['queue-plugin', 'REAL RabbitMQ job durability'],
    ] as const;
    for (const [pkg, title] of suites) {
      const source = await readFile(
        `packages/${pkg}/test/integration/durability-real.test.ts`,
        'utf8',
      );
      expect(source).toContain(title);
      expect(source).toContain("process.env['RABBITMQ_URL']");
      expect(source).toContain('skip: rabbitUrl === undefined');
      expect(source).toContain("docker(['restart', containerId])");
      // The control is what makes the restart discriminate.
      expect(source).toContain('.toEqual([5, 0])');
      const config = await readJson<{
        readonly test?: {
          readonly permissions?: {
            readonly net?: readonly string[];
            readonly run?: readonly string[];
          };
        };
      }>(`packages/${pkg}/deno.json`);
      expect(config.test?.permissions?.run).toEqual(['docker']);
      expect(config.test?.permissions?.net).toContain('127.0.0.1:5672');
    }
  });

  it('pins real RabbitMQ consumer retries, tiers, restart, and guard', async () => {
    const source = await readFile(
      'packages/messaging-plugin/test/integration/consumer-retry-real.test.ts',
      'utf8',
    );
    expect(source).toContain('REAL RabbitMQ consumer retry');
    expect(source).toContain("process.env['RABBITMQ_URL']");
    expect(source).toContain('skip: rabbitUrl === undefined');
    for (const scenario of [
      'second tier',
      'always-failing handler',
      'changing delays',
      'prefetch bounds',
      'survives a broker restart',
      'recovers the original',
      'declares retry queues as quorum queues',
      'refuses reserved group names',
      'normalizes dead-letter logs',
      'a CC header never routes',
    ])
      expect(source).toContain(scenario);
    expect(source).toContain("docker(['restart', containerId])");
    expect(source).toContain('toBeGreaterThanOrEqual(200)');
    expect(source).toContain('toBeGreaterThanOrEqual(800)');
    const config = await readJson<{ test: { permissions: { net: string[]; run: string[] } } }>(
      'packages/messaging-plugin/deno.json',
    );
    expect(config.test.permissions.net).toContain('127.0.0.1:5672');
    expect(config.test.permissions.run).toEqual(['docker']);
  });

  it('pins real Redis Streams redelivery, its ignore guard, CI broker, and endpoint grants', async () => {
    const source = await readFile(
      'packages/messaging-plugin/test/integration/redis-redelivery-real.test.ts',
      'utf8',
    );
    expect(source).toContain('REAL Redis Streams redelivery');
    expect(source).toContain("process.env['REDIS_URL']");
    expect(source).toContain('skip: redisUrl === undefined');
    for (const scenario of [
      'm1 is redelivered after restart',
      'two replicas reclaim',
      'always-failing handler',
      'clean stop leaves no dead consumer',
    ]) {
      expect(source).toContain(scenario);
    }
    const config = await readJson<{ test: { permissions: { net: readonly string[] } } }>(
      'packages/messaging-plugin/deno.json',
    );
    expect(config.test.permissions.net).toContain('127.0.0.1:6379');
    expect(config.test.permissions.net.every((host) => host.includes(':'))).toBe(true);
    for (const path of [
      '.github/workflows/ci.yml',
      '.github/workflows/drift.yml',
      '.github/workflows/release.yml',
    ]) {
      const workflow = await readFile(path, 'utf8');
      expect(workflow).toContain('image: redis:7');
      expect(workflow).toContain('REDIS_URL: redis://localhost:6379');
    }
  });

  it('pins the M101a paused-Redis bound suites, their guard, and their grants', async () => {
    // Each suite `docker pause`s the CI Redis service to prove a command is
    // bounded. They guard with `skip:` on REDIS_URL, so a deleted file, a
    // dropped guard, or a lost `docker`/Redis grant would turn the proof into a
    // silent skip or a permission failure while the rest of CI stays green.
    const suites = [
      ['cache-plugin', 'REAL Redis cache outage (M101a V8-5)'],
      ['queue-plugin', 'REAL paused Redis bounds queue.add (M101a V8-5)'],
      ['scheduler-plugin', 'REAL Redis scheduler lock outage (M101a V8-24)'],
    ] as const;
    for (const [pkg, title] of suites) {
      const source = await readFile(`packages/${pkg}/test/integration/outage-real.test.ts`, 'utf8');
      expect(source).toContain(title);
      expect(source).toContain("process.env['REDIS_URL']");
      expect(source).toContain('skip: redisUrl === undefined');
      expect(source).toContain("'pause'");
      const config = await readJson<{
        readonly test?: {
          readonly permissions?: {
            readonly net?: readonly string[];
            readonly run?: readonly string[];
          };
        };
      }>(`packages/${pkg}/deno.json`);
      expect(config.test?.permissions?.run).toEqual(['docker']);
      expect(config.test?.permissions?.net).toContain('127.0.0.1:6379');
    }
  });

  it('runs no Vault in CI, and sets the bare POSTGRES_URL for one step only (§3.8, M107 C8)', async () => {
    // CI runs no Vault. The live-Postgres cells guard on the BARE
    // `POSTGRES_URL`, and some of them need a generated Prisma client, so CI
    // sets it only for the step that names the suites without one. A job-wide
    // value would start the Prisma suites too. The `skip:` guards are pinned so
    // an unset variable is reported IGNORED, never passed by an early return.
    // The lookbehind admits the prefixed `OUTBOX_POSTGRES_URL`.
    const assigned = /^ *(?<![A-Z_])POSTGRES_URL:.*$/gm;
    for (const workflow of ['.github/workflows/ci.yml', '.github/workflows/release.yml']) {
      const text = await readFile(workflow, 'utf8');
      expect(text).not.toContain('VAULT_ADDR');
      expect(text.match(assigned) ?? []).toHaveLength(workflow.endsWith('ci.yml') ? 1 : 0);
    }
    const ci = await readFile('.github/workflows/ci.yml', 'utf8');
    const step = ci
      .split('\n      - ')
      .find((text) => text.startsWith('name: PostgreSQL suites of database-plugin'))!;
    expect(step).toMatch(assigned);
    expect(step).not.toContain('prisma');
    for (const suite of ['real-drizzle-adapter', 'tenant-schema-postgres', 'auto-record-postgres'])
      expect(step).toContain(suite);
    const vault = await readFile(
      'packages/secrets-plugin/test/integration/vault-outage-real.test.ts',
      'utf8',
    );
    expect(vault).toContain('local-only');
    expect(vault).toContain("process.env['VAULT_ADDR']");
    expect(vault).toContain('skip: skip');
    // The header carries the command that runs it, since no doc does.
    expect(vault).toContain('docker run');
    const postgres = await readFile(
      'packages/database-plugin/test/integration/real-drizzle-adapter.test.ts',
      'utf8',
    );
    expect(postgres).toContain("process.env['POSTGRES_URL']");
    expect(postgres).toContain('skip: skipLivePg');
  });

  it('starts PostgreSQL and a MongoDB replica set for the outbox suites in all three workflows (M107 §6)', async () => {
    // The outbox real-backend suites guard on OUTBOX_POSTGRES_URL and
    // MONGODB_RS_URI via `skip:`. A dropped service or variable would turn
    // the proof into a permanent skip while CI stays green, so the service,
    // its health check, the port mappings, the step and both variables are
    // pinned in every workflow that runs the suite.
    for (const workflow of [
      '.github/workflows/ci.yml',
      '.github/workflows/drift.yml',
      '.github/workflows/release.yml',
    ]) {
      const text = await readFile(workflow, 'utf8');
      expect(text).toContain(
        'OUTBOX_POSTGRES_URL: postgres://postgres:postgres@127.0.0.1:5433/postgres',
      );
      expect(text).toContain(
        'MONGODB_RS_URI: mongodb://127.0.0.1:27018/?replicaSet=rs0&directConnection=true',
      );
      expect(text).toMatch(/\n {6}postgres:\n {8}image: pgvector\/pgvector:0\.8\.1-pg16\n/);
      expect(text).toContain('POSTGRES_PASSWORD: postgres');
      expect(text).toContain('- 127.0.0.1:5433:5432');
      expect(text).toContain('--health-cmd "pg_isready -U postgres"');
      expect(text).toContain('docker run -d --name mongo-rs -p 127.0.0.1:27018:27018 mongo:7');
      expect(text).toContain('--replSet rs0 --port 27018 --bind_ip_all');
      expect(text).toContain(
        "rs.initiate({ _id: 'rs0', members: [{ _id: 0, host: '127.0.0.1:27018' }] })",
      );
      expect(text).toContain('db.hello().isWritablePrimary');
      // The standalone service is untouched: the outbox's refusal of a
      // standalone server is itself under test on MONGODB_URI.
      expect(text).toContain('MONGODB_URI: mongodb://127.0.0.1:27017');
    }
    const config = await readJson<{
      readonly test?: { readonly permissions?: { readonly net?: readonly string[] } };
    }>('packages/messaging-plugin/deno.json');
    for (const endpoint of [
      '127.0.0.1:5433',
      '127.0.0.1:27017',
      '127.0.0.1:27018',
      '127.0.0.1:8000',
      '127.0.0.1:8086',
      '127.0.0.1:8082',
    ]) {
      expect(config.test?.permissions?.net).toContain(endpoint);
    }
  });

  it('starts the NATS and Kafka backends and declares their endpoints and grants (M90d §3.5)', async () => {
    // The M90d real-backend suites (nats-real / kafka-real) guard on NATS_URL
    // / KAFKA_BROKERS via `skip:` — a skipped suite is visible, but a DROPPED
    // service still turns the proof into a permanent skip while CI stays
    // green. These pins keep both backends, their port mappings, their env
    // vars and their manifest grants from drifting.
    for (const workflow of ['.github/workflows/ci.yml', '.github/workflows/release.yml']) {
      const text = await readFile(workflow, 'utf8');
      // Steps, not `services:` blocks — JetStream is enabled by the `-js`
      // command-line flag, and a service block has no way to set one (the
      // Bigtable precedent, measured in M82).
      expect(text).toContain('Start the NATS server (JetStream)');
      expect(text).toContain(
        'docker run -d --name m90d-nats -p 127.0.0.1:4222:4222 nats:2-alpine -js',
      );
      // The readiness wait is load-bearing: nats-server binds 4222 only once
      // serving, but a `-js`-less server STILL opens the port — the suite, not
      // the probe, is what proves JetStream is on.
      expect(text).toContain('nc -z 127.0.0.1 4222');
      expect(text).toContain('NATS_URL: nats://127.0.0.1:4222');
      expect(text).toContain('Start Kafka (KRaft single-node)');
      expect(text).toContain(
        'docker run -d --name m90d-kafka -p 127.0.0.1:9092:9092 apache/kafka:4.0.0',
      );
      // Kafka readiness must mean more than an open port: the image takes ~10s
      // to become a real group member, and
      // kafka-broker-api-versions.sh answers only once the broker serves
      // metadata.
      expect(text).toContain('kafka-broker-api-versions.sh');
      expect(text).toContain('KAFKA_BROKERS: 127.0.0.1:9092');
    }
    const config = await readJson<{
      readonly test?: { readonly permissions?: { readonly net?: readonly string[] } };
    }>('packages/messaging-plugin/deno.json');
    expect(config.test?.permissions?.net).toContain('127.0.0.1:4222');
    expect(config.test?.permissions?.net).toContain('localhost:4222');
    expect(config.test?.permissions?.net).toContain('127.0.0.1:9092');
    expect(config.test?.permissions?.net).toContain('localhost:9092');
  });

  it('does not exempt the full-stack example from the smoke gate', async () => {
    // M37c's whole toolchain decision was that the frontend build is CHEAP
    // enough to run for real (measured: ~4s install, <1s build under Deno's own
    // npm support), so the example needs neither a committed ServerBuild
    // fixture nor a Node toolchain in CI — and therefore no skip allowance.
    // Adding `full-stack` to ALLOW_SKIP would ship an example whose proof never
    // runs, which is the pattern M53 exists to end. Asserted rather than
    // trusted, because the exemption would be a one-word edit and CI would stay
    // green.
    const workflow = await readFile('.github/workflows/ci.yml', 'utf8');
    const allowSkip = /ALLOW_SKIP:\s*(.+)/.exec(workflow)?.[1] ?? '';
    expect(allowSkip.split(',').map((name) => name.trim())).not.toContain('full-stack');
  });

  it('declares the same backend wiring on the release job', async () => {
    // GitHub sets CI=true in EVERY workflow, so the runtime assertion below
    // fires in release.yml exactly as it does in ci.yml — and release.yml runs
    // this same suite before publishing. It shipped without the service block,
    // so the v0.1.0-alpha.5 release run died on that assertion and the release
    // was published by hand. The two workflows must therefore agree on the
    // backend environment, not merely on which tasks they call.
    //
    // These four are the ones whose absence killed a release, kept as an
    // explicit record of that. The GENERAL rule — release.yml must start every
    // backend ci.yml starts — is derived from ci.yml rather than hand-listed,
    // in `test/unit/release-notes.test.ts`, because a hand-list is what let
    // DynamoDB Local and the Bigtable emulator drift in unnoticed after M80
    // and M82 added them to the PR job alone.
    const workflow = await readFile('.github/workflows/release.yml', 'utf8');
    expect(workflow).toContain('REDIS_URL: redis://localhost:6379');
    expect(workflow).toContain('image: redis:7');
    expect(workflow).toContain('- 6379:6379');
    expect(workflow).toContain('image: softwaremill/elasticmq-native:1.7.1');
    expect(workflow).toContain('SQS_ENDPOINT_URL: http://localhost:9324');
  });

  it('resolves wrangler before it starts timing the workerd host', async () => {
    // The behavioural proof is the smoke itself, which `check:apps` runs on
    // every CI run — but only the RACE is behavioural, and its trigger is the
    // runner's npm cache state, which a test cannot control. Verified manually
    // instead by pointing npm at an empty cache: exit 1 before the fix with
    // `will be installed: wrangler@4.128.0` then the timeout, exit 0 after.
    //
    // What IS pinnable is the ordering the fix consists of. The example now
    // pins wrangler as a devDependency, so `npx` resolves that bin and nothing
    // downloads; the preflight still checks the bin runs before the ten-second
    // readiness budget starts, so a missing one fails on its own line.
    const smoke = await readFile('apps/realtime-clients/smoke.ts', 'utf8');
    const preflight = smoke.indexOf("await runOrFail('npx', ['--yes', 'wrangler', '--version']);");
    const spawn = smoke.indexOf("startHost('npx'");
    expect(preflight).toBeGreaterThan(-1);
    expect(spawn).toBeGreaterThan(preflight);

    // Two servers are awaited, so a fixed message blames the wrong one — CI
    // reported the Deno host as not started while it was already serving.
    //
    // Each label is matched TOGETHER with the call it labels. Searching for the
    // label alone passes while it sits in a comment and the call has gone back
    // to taking one argument, which is the state the fix replaced. `\s*` so a
    // later `deno fmt` rewrap across lines does not read as a regression.
    expect(smoke).toMatch(
      /waitForHttp\(\s*`\$\{baseUrl\}\/resume`,\s*\{\s*label:\s*'Realtime client server'/,
    );
    expect(smoke).toMatch(/waitForHttp\(\s*workerdUrl,\s*\{\s*label:\s*'workerd client host'/);
  });

  it('has REDIS_URL available whenever CI provides the container', () => {
    // Vacuous locally by design; in CI it fails if the job env stops reaching
    // the test step, which the static checks above cannot observe. Every
    // workflow running this suite must therefore provide the container — see
    // the release-job assertion above.
    //
    // `CI` and not a backend-specific opt-in, deliberately: the guard has to
    // be one a new workflow cannot forget. The weekly drift job ran this suite
    // for months with no backends at all, so this assertion failed on every
    // scheduled run and reported `test: failure` in the dependency-drift issue
    // — twice, on 2026-09-07 and 2026-09-14 — for a reason that was never
    // drift. The fix was to give that job the backends, not to narrow this
    // guard: the assertion was right and the workflow was wrong, and the wider
    // loss was the six guarded suites silently skipping there. Which workflows
    // must satisfy it is derived from ci.yml in
    // `test/unit/release-notes.test.ts`, so the list cannot go stale.
    if (process.env['CI'] === undefined) return;
    expect(process.env['REDIS_URL']).toBeDefined();
  });
});

describe('malformedAppDirMessage', () => {
  it('formats a missing package.json message for NotFound', () => {
    const msg = malformedAppDirMessage(
      'foo',
      Object.assign(new Error('ENOENT'), { code: 'ENOENT' }),
    );
    expect(msg).toContain('foo');
    expect(msg).toContain('missing package.json');
    expect(msg).toContain('malformed application directory');
  });

  it('formats an invalid JSON message for SyntaxError', () => {
    const msg = malformedAppDirMessage('bar', new SyntaxError('unexpected token'));
    expect(msg).toContain('bar');
    expect(msg).toContain('not valid JSON');
    expect(msg).toContain('malformed application directory');
  });

  it('returns null for an unknown error type', () => {
    const msg = malformedAppDirMessage('baz', new RangeError('out of range'));
    expect(msg).toBeNull();
  });
});

describe('M111c npm workflow boundaries', () => {
  it('confines publish identity to the npm environment job with scripts disabled', async () => {
    const text = await readFile('.github/workflows/release.yml', 'utf8');
    const jobs = '\n' + text.split('\njobs:\n')[1];
    expect(text.split('\njobs:\n')[0]).not.toContain('id-token: write');
    expect([...jobs.matchAll(/^ {2}([a-z-]+):$/gm)].map((m) => m[1])).toEqual([
      'gates',
      'publish',
      'jsr',
      'release',
    ]);
    const publish = jobs.split('\n  publish:')[1].split('\n  jsr:')[0];
    // One identity per registry: npm's `publish` and JSR's `jsr`.
    expect(text.match(/id-token: write/g)).toHaveLength(2);
    for (const fragment of [
      // Every gate shard, so no partial run publishes.
      'needs: gates',
      'environment: npm',
      'contents: read',
      'id-token: write',
      'persist-credentials: false',
      'registry-url: https://registry.npmjs.org',
      'pnpm install --frozen-lockfile --ignore-scripts',
      'pnpm run release:publish',
    ])
      expect(publish).toContain(fragment);
    expect(publish).not.toContain('secrets.');
    expect(text).not.toContain('NODE_AUTH_TOKEN');
    expect(publish).not.toMatch(/run:.*test/);
    expect(jobs.split('\n  gates:')[1].split('\n  publish:')[0]).not.toContain('id-token');
    expect(jobs.split('\n  release:')[1]).not.toContain('id-token');
  });
  it('mirrors to JSR from a job that needs the gates but not the npm publish', async () => {
    const text = await readFile('.github/workflows/release.yml', 'utf8');
    const jsr = text.split('\n  jsr:')[1]!.split('\n  release:')[0]!;
    for (const fragment of [
      // The gates, not `publish`: an npm refusal cannot hold JSR back.
      'needs: gates\n',
      "if: github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v')",
      'environment: jsr',
      'contents: read',
      'id-token: write',
      'persist-credentials: false',
      'deno-version: 2.9.6',
      'run: node scripts/jsr-manifests.ts "${GITHUB_REF_NAME#v}"',
      'run: node scripts/jsr-publish.ts "${GITHUB_REF_NAME#v}"',
    ])
      expect(jsr).toContain(fragment);
    expect(jsr).not.toContain('secrets.');
    expect(jsr).not.toContain('--dry-run');
    expect(jsr).not.toContain('--no-check');
    // The GitHub Release stays tied to the npm publish.
    expect(text.split('\n  release:')[1]).toMatch(/^ {4}needs: publish$/m);
  });
  it('keeps JSR publishable on every PR with the same per-package flags', async () => {
    const ci = await readFile('.github/workflows/ci.yml', 'utf8');
    const job = ci.split('\n  jsr-dry-run:')[1]!.split(/\n {2}[a-z][\w-]*:\n/)[0]!;
    expect(job).toContain(
      'run: node scripts/jsr-manifests.ts "$(jq -r .version packages/kernel/package.json)"',
    );
    expect(job).toContain(
      'run: node scripts/jsr-publish.ts "$(jq -r .version packages/kernel/package.json)" --dry-run',
    );
    expect(job).not.toContain('id-token');
  });
  it('backfills a reviewed tag to JSR only by hand, from main, with the JSR identity', async () => {
    const text = await readFile('.github/workflows/jsr-backfill.yml', 'utf8');
    const on = text.split('\non:\n')[1]!.split('\npermissions:')[0]!;
    expect(on.trim().split('\n')[0]).toBe('workflow_dispatch:');
    expect(on).not.toMatch(/\b(push|pull_request|schedule|workflow_run):/);
    expect(text).toContain('permissions: {}');
    for (const fragment of [
      'environment: jsr',
      'id-token: write',
      'persist-credentials: false',
      '[ "$GITHUB_REF" = refs/heads/main ]',
      'git merge-base --is-ancestor',
      'origin/main',
      'run: node scripts/jsr-publish.ts "${TAG#v}"',
      // Security audit (backfill tag): a strict release pattern, the tag
      // echoed only after it matched, and the tree's version equal to the tag.
      '[[ "$TAG" =~ ^v[0-9]+\\.[0-9]+\\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]]',
      '::error::the tag input is not a release tag (vX.Y.Z)',
      '[ "v$version" = "$TAG" ]',
    ])
      expect(text).toContain(fragment);
    expect(text).not.toContain("'$TAG' is not a release tag");
    expect(text.match(/id-token: write/g)).toHaveLength(1);
    // The same checks as the tag's own `jsr` job: no flag skips one.
    expect(text).not.toContain('--no-check');
    // The tag arrives as an input; it reaches the shell only through `env`.
    expect(text).not.toMatch(/run:[^\n]*\$\{\{\s*inputs\./);
    const uses = [...text.matchAll(/^\s*-?\s*uses:\s*(\S+)(.*)$/gm)];
    expect(uses.length).toBeGreaterThanOrEqual(3);
    for (const [, ref, comment] of uses) {
      expect(ref).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
      expect(comment).toMatch(/# v\d+\.\d+\.\d+/);
    }
  });
  it('publishes only from a pushed v* tag; a manual run rehearses without an identity', async () => {
    // Security audit F1: a manual dispatch with a false dry-run input once made a real
    // OIDC publish from any branch, skipping the tag-only release checks.
    const text = await readFile('.github/workflows/release.yml', 'utf8');
    const jobs = '\n' + text.split('\njobs:\n')[1];
    const gates = jobs.split('\n  gates:')[1].split('\n  publish:')[0];
    const publish = jobs.split('\n  publish:')[1].split('\n  jsr:')[0];
    const release = jobs.split('\n  release:')[1];
    const tagOnly = "if: github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v')";
    expect(publish).toContain(tagOnly);
    expect(release).toContain(tagOnly);
    expect(text).not.toMatch(/dry_run|inputs\./);
    expect(publish).not.toContain('--dry-run');
    expect(gates).toMatch(
      /if: matrix\.shard == 'release-checks' && github\.event_name == 'workflow_dispatch'\n\s+run: pnpm run release:publish --dry-run/,
    );
  });
  it('pins every action in the release workflow to a full commit SHA', () => {
    // Security audit F2: the publish job can mint an npm OIDC token, so an action
    // that moved under a tag (or a branch, as setup-deno@v2 is) could publish.
    const text = readFileSync('.github/workflows/release.yml', 'utf8');
    const uses = [...text.matchAll(/^\s*-?\s*uses:\s*(\S+)(.*)$/gm)];
    expect(uses.length).toBeGreaterThanOrEqual(10);
    for (const [, ref, comment] of uses) {
      expect(ref).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
      expect(comment).toMatch(/# v\d+\.\d+\.\d+/);
    }
  });
  it('arms each compatibility suite only on a successful npm scope probe', async () => {
    const text = await readFile('.github/workflows/compat.yml', 'utf8');
    for (const job of ['node-compat', 'bun-compat']) {
      const block = text.split(`\n  ${job}:`)[1].split(/\n {2}[a-z]+-compat:/)[0];
      for (const fragment of [
        'id: scope',
        '--retry 3',
        'registry.npmjs.org/@setu-ts%2fcommon',
        "404) echo 'published=false'",
        "200) echo 'published=true'",
        'exit 1',
        "if: steps.scope.outputs.published == 'true'",
      ])
        expect(block).toContain(fragment);
      expect(block.match(/if: steps.scope.outputs.published/g)).toHaveLength(2);
    }
  });
});

describe('M111b workflow lanes', () => {
  /** One job's text, ending where the next job starts. */
  const jobOf = (source: string, job: string): string | undefined =>
    source.split(`\n  ${job}:`)[1]?.split(/\n {2}[a-zA-Z][\w-]*:/)[0];
  const commands = [
    'node scripts/codemods/std-to-vitest.ts --check',
    'pnpm test:coverage',
    'pnpm run test:deno-lane',
    'pnpm run test:tooling:coverage',
  ];
  const plainCommands = [
    'node scripts/codemods/std-to-vitest.ts --check',
    'pnpm test --no-tooling',
    'pnpm run test:deno-lane',
    'pnpm run test:tooling',
  ];
  const inOrder = (text: string, expected: readonly string[]): void => {
    let previous = -1;
    for (const command of expected) {
      const index = text.indexOf(command);
      expect(index, command).toBeGreaterThan(previous);
      previous = index;
    }
  };

  // ci.yml splits the Deno lane into its own required job (M111e3 §3.5); the
  // release gates and the drift job keep all four in their one test job.
  it('ci gates the Node lanes in the node job and the Deno lane in its own job', async () => {
    const source = await readFile('.github/workflows/ci.yml', 'utf8');
    const node = jobOf(source, 'node');
    const lane = jobOf(source, 'deno-lane');
    expect(node).toBeDefined();
    expect(lane).toBeDefined();
    inOrder(node!, [commands[0]!, commands[1]!, commands[3]!]);
    expect(node).not.toContain('test:deno-lane');
    expect(lane).toContain('name: Deno runtime lane');
    expect(lane).toContain('pnpm install --frozen-lockfile');
    expect(lane).toContain('run: pnpm run test:deno-lane');
    expect(lane).toMatch(/denoland\/setup-deno@v2\n\s+with:\n\s+deno-version: 2\.9\.6/);
    expect(source).toContain('name: Format / Lint / Check / Test\n');
    expect(source).not.toContain('(Deno)');
  });

  // The suite is sharded for wall time, not trimmed: these pins are what keep a
  // shard from silently dropping work, and the required check from passing over
  // a failed shard.
  it('shards the node job without dropping or duplicating a lane', async () => {
    const source = await readFile('.github/workflows/ci.yml', 'utf8');
    const node = jobOf(source, 'node')!;
    expect(node).toContain('fail-fast: false');
    expect(node).toContain(
      'shard: [static, cli-1, cli-2, cli-3, cli-4, messaging, packages, tooling]',
    );
    const runs = [...node.matchAll(/if: matrix\.shard == '([\w-]+)'\n {8}run: (.+)/g)].map(
      (match) => [match[1], match[2]],
    );
    expect(runs.filter(([, run]) => run!.startsWith('pnpm test:coverage'))).toEqual([
      ['cli-1', 'pnpm test:coverage --no-tooling cli --shard 1/4'],
      ['cli-2', 'pnpm test:coverage --no-tooling cli --shard 2/4'],
      ['cli-3', 'pnpm test:coverage --no-tooling cli --shard 3/4'],
      ['cli-4', 'pnpm test:coverage --no-tooling cli --shard 4/4'],
      ['messaging', 'pnpm test:coverage --no-tooling messaging-plugin'],
      ['packages', 'pnpm test:coverage --no-tooling --skip cli --skip messaging-plugin'],
    ]);
    expect(runs.filter(([, run]) => run === 'pnpm run test:tooling:coverage')).toEqual([
      ['tooling', 'pnpm run test:tooling:coverage'],
    ]);
    // Every static gate is conditioned on the static shard, so none runs seven times.
    for (const command of ['fmt:check', 'run lint', 'run check\n', 'check:docs', '--check\n']) {
      expect(node).toMatch(
        new RegExp(`if: matrix\\.shard == 'static'\\n {8}run: [^\\n]*${command}`),
      );
    }

    // The aggregator carries the ruleset's required name and fails on any shard.
    const gate = source.slice(source.indexOf('\n  node-gate:'), source.indexOf('\n  deno-lane:'));
    expect(gate).toContain('name: Format / Lint / Check / Test\n');
    expect(gate).toContain('if: always() && (');
    expect(gate).toContain('needs: [node, cli-coverage]');
    expect(gate).toContain('RESULT: ${{ needs.node.result }}');
    expect(gate).toContain('test "$RESULT" = success');
    expect(gate).toContain('CLI_COVERAGE_RESULT: ${{ needs.cli-coverage.result }}');
    expect(gate).toContain('test "$CLI_COVERAGE_RESULT" = success');
    expect(source.match(/name: Format \/ Lint \/ Check \/ Test\n/g)).toHaveLength(1);

    const merge = jobOf(source, 'cli-coverage')!;
    expect(merge).toContain('needs: node');
    expect(merge).toContain('if: always() && (');
    expect(merge).toContain('github.event.pull_request.head.repo.full_name == github.repository');
    expect(merge).toContain('pattern: cli-blob-*');
    expect(merge).toContain('merge-multiple: true');
    expect(merge).toContain('test -f ".vitest-reports/cli/blob-$i.json"');
    expect(merge).toContain('for i in 1 2 3 4; do');
    expect(merge).toContain('pnpm test:coverage --no-tooling cli --merge');
    expect(merge).not.toContain('services:');
    for (const i of [1, 2, 3, 4]) {
      expect(node).toContain(`name: cli-blob-${i}`);
      expect(node).toContain(`path: .vitest-reports/cli/blob-${i}.json`);
      // A failing shard must still upload its blob, or cli-coverage cannot name the failures.
      expect(node).toContain(`if: always() && matrix.shard == 'cli-${i}'`);
    }
    expect(node.match(/include-hidden-files: true/g)).toHaveLength(4);
    expect(node.match(/if-no-files-found: error/g)).toHaveLength(4);
    expect(node.match(/retention-days: 1\n/g)).toHaveLength(4);

    // Only pull-request runs are superseded; integration pushes never cancel.
    expect(source).toContain("cancel-in-progress: ${{ github.event_name == 'pull_request' }}");
    expect(source).toContain("format('ci-run-{0}', github.run_id)");
  });

  it('shards the release gates without dropping or duplicating a lane', async () => {
    const source = await readFile('.github/workflows/release.yml', 'utf8');
    const gates = jobOf(source, 'gates')!;
    expect(gates).toContain('fail-fast: false');
    expect(gates).toContain(
      'shard: [static, cli-1, cli-2, cli-3, cli-4, messaging, packages, deno-lane, tooling, release-checks]',
    );
    const runs = [...gates.matchAll(/if: matrix\.shard == '([\w-]+)'\n {8}run: (.+)/g)].map(
      (match) => [match[1], match[2]],
    );
    expect(runs.filter(([, run]) => run!.startsWith('pnpm test '))).toEqual([
      ['cli-1', 'pnpm test --no-tooling cli --shard 1/4'],
      ['cli-2', 'pnpm test --no-tooling cli --shard 2/4'],
      ['cli-3', 'pnpm test --no-tooling cli --shard 3/4'],
      ['cli-4', 'pnpm test --no-tooling cli --shard 4/4'],
      ['messaging', 'pnpm test --no-tooling messaging-plugin'],
      ['packages', 'pnpm test --no-tooling --skip cli --skip messaging-plugin'],
    ]);
    expect(runs.filter(([, run]) => run === 'pnpm run test:tooling')).toEqual([
      ['tooling', 'pnpm run test:tooling'],
    ]);
    expect(runs.filter(([, run]) => run === 'pnpm run test:deno-lane')).toEqual([
      ['deno-lane', 'pnpm run test:deno-lane'],
    ]);
  });

  it('installs Deno in exactly the jobs where Deno is the subject', async () => {
    const source = await readFile('.github/workflows/ci.yml', 'utf8');
    const jobs = [...source.matchAll(/^ {2}([a-z][\w-]*):\n/gm)].map((match) => match[1]!);
    const withDeno = jobs.filter((job) => jobOf(source, job)?.includes('denoland/setup-deno'));
    // `browser` (M123): the view scaffold is built, booted and driven in Chromium on Deno.
    expect(withDeno).toEqual([
      'browser',
      'node',
      'deno-lane',
      'deploy',
      // The JSR mirror's PR gate: `deno publish --dry-run` over the staged packages.
      'jsr-dry-run',
      'deno-view-plugin-resolution',
    ]);
    // No job reaches the repository tooling through Deno any more.
    expect(source).not.toMatch(/\bdeno (task|ci|run)\b/);
  });

  for (const [workflow, job] of [
    ['release', 'gates'],
    ['drift', 'fresh-resolution'],
  ] as const) {
    it(`${workflow} gates all four test lanes in the test job`, async () => {
      const source = await readFile(`.github/workflows/${workflow}.yml`, 'utf8');
      const testJob = jobOf(source, job);
      expect(testJob).toBeDefined();
      inOrder(testJob!, workflow === 'release' ? plainCommands : commands);
      if (workflow === 'release') {
        // Release gates run plain tests; coverage stays on the PR path in ci.yml.
        expect(source).not.toContain('test:coverage');
        expect(source).not.toContain('cli-coverage');
        expect(source).not.toContain('test:tooling:coverage');
        expect(source).not.toContain('cli-blob-');
      }
      expect(source).not.toMatch(/\bdeno (task|ci|run)\b/);
      // release.yml pins actions to commit SHAs (security audit F2); drift uses the tag.
      expect(source).toMatch(/pnpm\/action-setup@(?:v4\b|[0-9a-f]{40} # v4\.)/);
      // The drift job resolves every declared range fresh, then installs that
      // fresh lock frozen, so every gate sees this week's versions; the release
      // gates test the committed lock.
      if (workflow === 'drift') {
        inOrder(testJob!, [
          'rm pnpm-lock.yaml',
          'pnpm install --lockfile-only',
          'pnpm install --frozen-lockfile',
        ]);
        expect(source).not.toContain('--no-frozen-lockfile');
      } else {
        expect(source).toContain('pnpm install --frozen-lockfile');
      }
    });
  }
});

describe('M111c declared artifact coverage', () => {
  it('declares the complete npm package set and retires the JSR task', async () => {
    const workspace = JSON.parse(await readFile('package.json', 'utf8'));
    const compat = JSON.parse(await readFile('compat/package.json', 'utf8'));
    const expected = await Promise.all(
      (await workspaceMembers()).map(
        async (dir: string) => JSON.parse(await readFile(`${dir}/package.json`, 'utf8')).name,
      ),
    );
    // A package between its introduction and its first publish cannot be
    // installed from npm, so the compat suite lists it as pending instead.
    const pendingSource = await readFile('compat/compat.test.mjs', 'utf8');
    const pending = [
      ...(/const PENDING_FIRST_PUBLISH = \[([^\]]*)\]/.exec(pendingSource)?.[1] ?? '').matchAll(
        /'([^']+)'/g,
      ),
    ].map((match) => match[1]);
    const installable = expected.filter((name) => !pending.includes(name));
    expect(Object.keys(compat.dependencies).sort()).toEqual(
      [...installable, '@modelcontextprotocol/server'].sort(),
    );
    expect(expected).toHaveLength(55);
    expect(pending).toEqual([]);
    expect(installable.every((name) => compat.dependencies[name] === 'latest')).toBe(true);
    expect(compat.dependencies['@modelcontextprotocol/server']).toBe('^2.4.0');
    expect(workspace.scripts['release:publish']).toBe('node scripts/npm-publish.ts');
    expect(workspace.scripts['release:placeholders']).toBe(
      'node scripts/write-npm-placeholders.ts',
    );
    // The retired JSR registry mapping never came back: the `.npmrc` the compat
    // suite carries is the dependency-age cooldown, whose exact bytes
    // test/release-age-settings.test.ts pins.
    const npmrc = await readFile('compat/.npmrc', 'utf8');
    expect(npmrc).not.toContain('registry');
  });
});

describe('Node app gate execution', () => {
  it('resolves @setu-ts/* to source through tsconfig paths on a cold app', async () => {
    // An app has no dist/ and no import hook: tsx reads the app's generated
    // tsconfig.json paths. Without the mapping the same app cannot start, so
    // the second run proves the paths, not a warm build, did the resolving.
    const tsxCli = createRequire(resolve('apps/minimal/package.json')).resolve('tsx/cli');
    const common = resolve('packages/common/src/index.ts');
    // Outside the repository, so no ancestor node_modules can resolve the package to a
    // previously built dist/ and make the negative half pass for the wrong reason.
    const root = await tempDir({ prefix: 'app-command-', dir: tmpdir() });
    const writeApp = async (paths: Record<string, string[]>): Promise<void> => {
      await writeFile(
        `${root}/apps/a/tsconfig.json`,
        JSON.stringify({ compilerOptions: { paths } }),
      );
    };
    try {
      await writeFile(`${root}/pnpm-workspace.yaml`, 'packages: [apps/*]');
      await mkdir(`${root}/apps/a`, { recursive: true });
      const command = `node ${JSON.stringify(tsxCli)} main.ts`;
      await writeFile(
        `${root}/apps/a/package.json`,
        JSON.stringify({ scripts: { start: command, check: command, smoke: command } }),
      );
      await writeFile(
        `${root}/apps/a/main.ts`,
        "import { CAPABILITIES } from '@setu-ts/common'; if (!CAPABILITIES.RUNTIME) throw new Error('Missing source export');\n",
      );
      await writeApp({ '@setu-ts/common': [common] });
      expect(await checkApps(root)).toBe(false);
      // `pnpm run` exports NODE_PATH pointing at the repository's virtual store,
      // which would find a built dist/ instead of failing.
      vi.stubEnv('NODE_PATH', '');
      await writeApp({});
      expect(await checkApps(root)).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true });
    }
  });

  it('runs check, source-redirected smoke and optional tests; enforces skipped and malformed apps', async () => {
    const root = await tempDir({ prefix: 'app-gate-' });
    const diagnostics = [
      vi.spyOn(console, 'log').mockImplementation(() => {}),
      vi.spyOn(console, 'warn').mockImplementation(() => {}),
      vi.spyOn(console, 'error').mockImplementation(() => {}),
    ];
    try {
      await writeFile(`${root}/pnpm-workspace.yaml`, 'packages: [apps/*]');
      await mkdir(`${root}/apps/a`, { recursive: true });
      await writeFile(
        `${root}/apps/a/package.json`,
        JSON.stringify({
          scripts: { start: 'tsx main.ts', smoke: 'tsx smoke.ts', test: 'vitest', check: 'tsc' },
        }),
      );
      const commands: string[][] = [];
      let smokeCode = 0;
      let checkCode = 0;
      let testCode = 0;
      const runner = (args: readonly string[], cwd: string) => {
        commands.push([...args]);
        expect(cwd).toBe(`${root}/apps/a`);
        const code =
          args.at(-1) === 'smoke' ? smokeCode : args.at(-1) === 'test' ? testCode : checkCode;
        return Promise.resolve({ code, success: code === 0 });
      };
      expect(await checkApps(root, runner)).toBe(false);
      expect(commands).toEqual([
        ['pnpm', 'run', 'check'],
        ['pnpm', 'run', 'smoke'],
        ['pnpm', 'run', 'test'],
      ]);
      smokeCode = 77;
      expect(await checkApps(root, runner, 'a')).toBe(false);
      expect(await checkApps(root, runner, '')).toBe(true);
      smokeCode = 1;
      expect(await checkApps(root, runner)).toBe(true);
      smokeCode = 0;
      testCode = 1;
      expect(await checkApps(root, runner)).toBe(true);
      testCode = 0;
      checkCode = 1;
      expect(await checkApps(root, runner)).toBe(true);
      checkCode = 0;
      await writeFile(`${root}/apps/a/package.json`, '{}');
      expect(await checkApps(root, runner)).toBe(true);
      await writeFile(`${root}/apps/a/package.json`, '{');
      expect(await checkApps(root, runner)).toBe(true);
      await rm(`${root}/apps/a/package.json`);
      expect(await checkApps(root, runner)).toBe(true);
    } finally {
      diagnostics.forEach((spy) => spy.mockRestore());
      await rm(root, { recursive: true });
    }
  });

  it('keeps a nested workspace container a single app unit', async () => {
    // The container's root manifest is what makes it a unit: check and smoke
    // run once each, in the container's directory — never inside a nested
    // member or library.
    const root = await tempDir({ prefix: 'app-gate-nested-' });
    const diagnostics = [
      vi.spyOn(console, 'log').mockImplementation(() => {}),
      vi.spyOn(console, 'warn').mockImplementation(() => {}),
      vi.spyOn(console, 'error').mockImplementation(() => {}),
    ];
    try {
      await writeFile(
        `${root}/pnpm-workspace.yaml`,
        'packages: [apps/*, apps/outer/apps/*, apps/outer/libs/*]',
      );
      await mkdir(`${root}/apps/outer/apps/member`, { recursive: true });
      await mkdir(`${root}/apps/outer/libs/library`, { recursive: true });
      for (const path of [
        `${root}/apps/outer/package.json`,
        `${root}/apps/outer/apps/member/package.json`,
        `${root}/apps/outer/libs/library/package.json`,
      ]) {
        await writeFile(path, JSON.stringify({ scripts: { start: 'x', smoke: 'y' } }));
      }
      const runs: string[][] = [];
      const directories: string[] = [];
      const runner = (args: readonly string[], cwd: string) => {
        runs.push([...args]);
        directories.push(cwd);
        return Promise.resolve({ code: 0, success: true });
      };
      expect(await checkApps(root, runner)).toBe(false);
      expect(runs).toEqual([
        ['pnpm', 'run', 'check'],
        ['pnpm', 'run', 'smoke'],
      ]);
      expect(directories).toEqual([`${root}/apps/outer`, `${root}/apps/outer`]);
    } finally {
      diagnostics.forEach((spy) => spy.mockRestore());
      await rm(root, { recursive: true });
    }
  });
});
