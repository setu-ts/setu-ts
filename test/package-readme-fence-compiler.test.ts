/**
 * Fence compiler for the package READMEs M70k rewrites.
 *
 * X8-8 found the storage README's Uploads example — the package's headline
 * feature — broken three ways at once: an option name that does not exist
 * (`maxFileSize`, whose compiler suggestion `maxFiles` means something else
 * entirely), a field name that does not exist (`file.contentType`), and a
 * `getUploadedFile(ctx, 'avatar')` the middleware's own fieldname filter
 * guaranteed would return `undefined`. The same example sat in `PUBLIC_API.md`.
 *
 * None of that was catchable, because M38's fence gate compiles the ten `docs/`
 * guides and NO package README. This closes that hole for the READMEs this
 * milestone is responsible for, using the SAME engine rather than a second
 * classifier that could disagree with it.
 *
 * M119i gated the last eight READMEs (cli, cloudflare, cqrs, database,
 * notification, openapi, secrets, service-discovery) and deleted the UNGATED
 * exemption, so the list is now EVERY package README: the coverage assertion
 * below requires it to equal every package README on disk, and a new
 * package cannot ship an unchecked README without failing it.
 *
 * M70i (X6-2/X7-1) folded `grpc-plugin` and `graphql-plugin` into THIS list
 * rather than shipping the separate `test/readme-fence-compiler.test.ts` it had
 * written in parallel. That file re-implemented fence extraction and
 * classification instead of reusing this engine — the second classifier this
 * gate's own rationale warns about, and the duplication AI_GUIDELINES §11.1
 * forbids. It was also measurably weaker: it found 1 compilable fence in the
 * grpc README and 3 in graphql where the engine finds 2 and 6, and FOUR of the
 * fences it never reached did not compile. One gate, one classifier, one list.
 *
 * Negative control: reintroducing `maxFileSize` into the storage README's
 * Uploads fence must fail this test.
 *
 * @module
 */

import { readFile, readdir, stat, mkdir, writeFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

import {
  assembleSource,
  classify,
  compileFence,
  extractFences,
  fenceExtension,
  TS_ALIASES,
  writeProjectStubs,
} from './fixtures/snippets/fence-engine.ts';

const SCRATCH_DIR = '.tmp/package-readme-fences';

/**
 * The package READMEs this milestone rewrote, each with the number of
 * compilable Setu-TS fences it carries.
 *
 * The count is pinned so a fence added later cannot slip past unclassified —
 * the same protection the guide gate's inventory table gives.
 */
const READMES: Readonly<Record<string, number>> = {
  // M149: +2 for the signed-upload and image-variant recipe fences (the
  // browser multipart fence is a ```js fence the engine skips).
  // 0.15.0: +2 for the operations and the download-name examples.
  'packages/storage-plugin/README.md': 7,
  // M93b: +4 for the integration-event producer/consumer, correlation,
  // dual-publish and domain-mapping examples.
  // M107: +3 for the outbox usage, the backend mappings and the Workers wiring.
  // M108: +2 for the inbox usage and the operator release loop.
  // M149: +3 for the delayed-publish recipe, the batch consumption example and
  // the process-manager recipe.
  // M143n: topic sections move to docs/messaging-*.md, gated as guides.
  'packages/messaging-plugin/README.md': 3,
  // M89c: the tenant-in-a-behaviour recipe (`getRepositoryFor`) is the one new
  // fence — gated so it cannot ship uncompilable.
  // M148: +2 for the schema-arm and database-arm examples of the tenant
  // data-store bridge's three isolation arms; +1 for the Drizzle `databases` +
  // `onClose` pair that ends a per-tenant pg `Pool`.
  'packages/multi-tenancy-plugin/README.md': 10,
  // Scheduler time zones: +3 for the decorators, time-zones and presets examples.
  'packages/scheduler-plugin/README.md': 6,
  // M90i: +1 for the trace-propagation example.
  // M149: +5 for the job-timeout, progress/results, rate-limit, chain-recipe
  // and batch-recipe examples.
  'packages/queue-plugin/README.md': 18,
  // M149: +3 for the transfer-run, assertTransferList and task-module examples.
  'packages/worker-pool-plugin/README.md': 8,
  // M98b: +1 for the development-only composition example, which must
  // really compile — it is the answer to "how do I keep this out of
  // production" and a broken one would be worse than none.
  'packages/diagnostics-plugin/README.md': 3,
  'packages/grpc-plugin/README.md': 5,
  'packages/graphql-plugin/README.md': 7,
  // M70n: every README the documentation workstream touched, folded into this
  // gate rather than a second one (plan §3.16). Counts are pinned so a fence
  // added later cannot slip past unclassified.
  // M100a: +1 for the automatic middleware exclusion example.
  // M100c: +3 for the sign-in configuration, password sign-in and logout-form
  // examples.
  // M100e: +1 for the passkeys configuration example; the browser-ceremony
  // snippet is a ```js fence (plain browser fetch, no Setu-TS import) the
  // engine deliberately skips.
  // M110a: +1 for the Authorization Policies example.
  // M110b: +1 for the Scoped Roles example.
  // M101h: +1 for the authorization-diagnostics registration example.
  // M131d: +4 for the full-stack password sign-in recipe (the arm, the account module's
  // request-bound service, the login action, and the requireUser guard).
  // M140e: +1 for the sign-out route action.
  // M147: +5 for signed values, signed links, the accounts option, the reset routes and remember-me.
  // Authentication events: +1 for the CAPABILITIES.AUTH_EVENTS subscribe example.
  // M143n: topic sections move to docs/auth-*.md, gated as guides.
  // Checked values: +1 for the middleware that writes its own 401.
  'packages/auth-plugin/README.md': 11,
  'packages/static-plugin/README.md': 3,
  // M94c: +1 for the escaping Hono-template `raw(csrfTokenField(ctx))` example.
  // M101c: +1 for the Tenant binding opt-out example.
  // M147: +1 for the remember-me example.
  // Outages: +2 for the cache command bound and the Retry-After example.
  'packages/session-plugin/README.md': 17,
  // M148: +1 for the verifyAuditEntries example in the tamper-evidence section.
  // Recording authentication events: +1 for the AuditPlugin registration example.
  // Attribution: +1 for the record.dataChanges.attribute example.
  // Integrity secret names: +1 for the SecretsPlugin credentials-file registration example.
  'packages/audit-plugin/README.md': 11,
  // M101h: +1 for the Redaction policy-shape example.
  // M117: +1 for the node-redis example; `redis` resolves through the snippet tsconfig to the
  // devDependency `common` already carries, so the fence checks against node-redis's own types.
  // Circuit breaker follow-up: +1 for the createBreakerWindow example (imports the subpath).
  // Scheduler time zones: +1 for the CRON_PRESETS example; M146: +1 for the cspNonceOf example.
  'packages/common/README.md': 7,
  // M92: +1 for the @Render example.
  // M99d: +1 for the Non-HTTP ingress example (the `ingress` option the README
  // previously documented nowhere).
  // M110a: +1 for the Authorization policies (@Policy/@RequirePolicy) example.
  // M110b: +1 for the Scoped roles (@ScopedRoles/@ScopedPermissions) example.
  // Data decorators: +1 for the @Transactional/@Cacheable/@CacheEvict example.
  // M149: +1 for the @OnJobEvent job-event handler example.
  // Ingress messaging: +3 for the @Respond, @SubscribeBatch and @Subscription examples.
  // +1 for the @UseIngressBehaviors behaviour-factory (idempotentIngress) example.
  // +2 for the @UseMiddleware band/position example and the capability-token
  // middleware example.
  // +1 for the caching `key` parameters example.
  'packages/decorator-plugin/README.md': 18,
  // M92: the new package's README is born gated — usage, functional renderView,
  // the @Render decorator and the raw() opt-out.
  'packages/view-plugin/README.md': 6,
  // M103: the new package's README is born gated — usage, a catalogue source,
  // the view-rendering path, the React Router loader recipe, and both halves
  // of the browser recipe (the exposing plugin and the `/format` client).
  // M143v: +1 for the decorated-handler locale recipe (the `locale` and
  // `localizer` resolvers and the `@Params` controller in one fence).
  'packages/localization-plugin/README.md': 8,
  // M137c: +1 for the formFile() upload example (imports the `/zod` subpath).
  // M143l: +1 for the formJson() JSON-part example (the real `formJson`, not a stand-in).
  'packages/validation-plugin/README.md': 5,
  'packages/sse-plugin/README.md': 6,
  'packages/websocket-plugin/README.md': 12,
  'packages/realtime-backplane-plugin/README.md': 4,
  // Resilience policies for per-request arguments: +1 for the policy()/execute
  // example in Usage.
  'packages/resilience-plugin/README.md': 3,
  'packages/react-router-plugin/README.md': 9,
  'packages/starters/rest-starter/README.md': 8,
  'packages/starters/microservice-starter/README.md': 6,
  // M143l: +1 for the localization example (the `localization` option and `REQUEST_LOCALIZER`).
  'packages/starters/full-stack-starter/README.md': 10,
  // v0.6.0 follow-up: half of the package READMEs had never had a single fence
  // compiled — the list only ever grew when a milestone happened to touch a
  // README, so `kernel`, `runtime`, `sdk`, `exceptions` and `testing` sat
  // unchecked. These are the ones that compiled clean once the harness stopped
  // producing false failures of its own. M119i gated the last eight and
  // deleted the ungated list, so this record is now every package README.
  // M148: +1 for the BentoCache adapter example of the 'custom' store arm.
  'packages/cache-plugin/README.md': 6,
  // M101h: the events README is born gated — installation, usage, the
  // aggregate-local recorder and the new dispatch-diagnostics example.
  'packages/events-plugin/README.md': 4,
  'packages/config-plugin/README.md': 8,
  'packages/di-plugin/README.md': 2,
  'packages/exceptions/README.md': 3,
  'packages/feature-flags-plugin/README.md': 4,
  // M98d: +1 for the opt-in health-observations example.
  'packages/health-plugin/README.md': 4,
  // M147: +1 for the edge-of-network client address check.
  'packages/http-security-plugin/README.md': 5,
  // M109a: the new package's README is born gated — the usage example and the
  // derived-key forwarding example.
  // +1 for the @UseIngressBehaviors decorator-form example of idempotentIngress.
  'packages/idempotency-plugin/README.md': 4,
  'packages/mcp-plugin/README.md': 2,
  'packages/vector-store-plugin/README.md': 8,
  'packages/agent-runs-plugin/README.md': 1,
  // M98a: +1 for the kernel-diagnostics polling example.
  'packages/kernel/README.md': 3,
  'packages/logger-plugin/README.md': 4,
  // M102: +1 for the component-template example rendered through the view engine.
  // M140e: the Installation bash fence is skipped, so it adds no compilable
  // fence. M149: +2 for the interceptors and the mail-events examples.
  // 0.15.0: +3 for the addresses, the SMTP encryption and the templates.
  'packages/mail-plugin/README.md': 9,
  'packages/metrics-plugin/README.md': 2,
  // +1 for the chosen-name-server resolver example.
  // M149: +1 for the transferable() task-module example.
  'packages/runtime/README.md': 7,
  // M98n: +1 for the devtool-gated observed-fetch composition.
  // Circuit breaker follow-up: +1 for the rate-arm circuitBreaker example.
  'packages/sdk/README.md': 17,
  'packages/telemetry-plugin/README.md': 4,
  // Recording fakes: +1 for the capability override example.
  'packages/testing/README.md': 11,
  // M111d: the npm create entry. Shell lines only, so it is gated at zero —
  // a TypeScript fence added later is then visible here rather than unchecked.
  'packages/create/README.md': 0,
  // M119i: the last eight ungated READMEs move into the gated set with their
  // pinned counts; the UNGATED exemption is deleted, so this record is now
  // every package README on disk.
  // M143n: the CLI README is trimmed to install, commands and `runCli`; its other
  // examples move to the CLI guide pages.
  'packages/cli/README.md': 1,
  'packages/cloudflare-plugin/README.md': 14,
  'packages/cqrs-plugin/README.md': 2,
  // M148: +1 for the data-change-hooks subscription example.
  // M149: +1 for the createDatabaseNotificationStore example (the SQL table
  // fence beside it is not compilable and does not count).
  // Write stamps: +1 for the DatabasePlugin({ stamps }) example.
  // M143n: +1 for the DynamoDB backend example (V13-250 moved the arm section
  // into the README; the fence keeps the PUBLIC_API wording).
  // M143n: topic sections move to docs/database-*.md, gated as guides.
  // Drizzle pool setup: the pool module and the setu.config.ts import are two fences.
  'packages/database-plugin/README.md': 11,
  // M149: +1 for the store-channel and inbox example.
  'packages/notification-plugin/README.md': 4,
  // M143l: +1 for the `documents` + `swagger` (urls/primaryName/persistAuthorization) example.
  'packages/openapi-plugin/README.md': 9,
  // M147: +2 for the credentials-file option and the editing script.
  'packages/secrets-plugin/README.md': 12,
  // Shutdown hooks: +1 for the hookTimeoutMs example.
  'packages/service-discovery-plugin/README.md': 7,
};

/**
 * Example READMEs whose fences are compiled too. Kept apart from `READMES`,
 * whose keys must equal exactly the package READMEs on disk. The examples'
 * READMEs are the website's example pages; this one carries a walkthrough
 * whose code is otherwise checked by nothing.
 */
const APP_READMES: Readonly<Record<string, number>> = {
  // Config section, job, jobs factory, Drizzle isolation bridge, lock, batch
  // loop, tenants, outbox, test.
  'apps/data-retention/README.md': 9,
};

/** Reads every fence the engine would compile from one README. */
async function compilableFences(readme: string) {
  const markdown = await readFile(readme, 'utf8');
  return extractFences(readme, markdown)
    .filter((fence) => TS_ALIASES.has(fence.lang))
    .map((fence) => ({ fence, classified: classify(fence) }))
    .filter(
      ({ classified }) =>
        classified.kind === 'compile-complete' || classified.kind === 'compile-fragment',
    );
}

/** Every package README on disk, so neither list can drift from reality. */
async function everyPackageReadme(): Promise<string[]> {
  const found: string[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    for await (const entry of await readdir(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const path = `${dir}/${entry.name}`;
      try {
        await stat(`${path}/README.md`);
        found.push(`${path}/README.md`);
      } catch {
        // no README here; a grouping directory such as packages/starters
      }
      if (depth > 0) await walk(path, depth - 1);
    }
  };
  // Deep enough for any nesting a package group introduces. At depth 1 a
  // README below `packages/<group>/<package>/` was in neither list AND
  // absent from `onDisk`, so the coverage assertion passed over it.
  await walk('packages', 4);
  return found.sort();
}

describe('package README fences compile (X8-8, X6-2/X7-1)', () => {
  it('should carry the expected number of compilable fences per README', async () => {
    // Pin the SIZE of the target list too: without this, deleting an entry
    // shrinks both sides of the equality below and the gate passes vacuously
    // (negative control §6.7 of the M70n plan).
    expect(Object.keys(READMES)).toHaveLength(55);

    // And pin the COVERAGE: the gated set is every package README on disk —
    // M119i deleted the known-gap list, so a new package cannot ship an
    // unchecked README without failing this.
    const onDisk = await everyPackageReadme();
    const accounted = [...Object.keys(READMES)].sort();
    expect(accounted).toEqual(onDisk);

    const counts: Record<string, number> = {};
    for (const readme of Object.keys(READMES)) {
      counts[readme] = (await compilableFences(readme)).length;
    }
    expect(counts).toEqual(READMES);

    const appCounts: Record<string, number> = {};
    for (const readme of Object.keys(APP_READMES)) {
      appCounts[readme] = (await compilableFences(readme)).length;
    }
    expect(appCounts).toEqual(APP_READMES);
  });

  it('compiles the same audit storage example that the integration test runs', async () => {
    const example = await readFile(
      'packages/audit-plugin/test/fixtures/own-storage-example.ts',
      'utf8',
    );
    const readme = await readFile('packages/audit-plugin/README.md', 'utf8');
    expect(readme).toContain(example.trim());
  });

  it('carries no fence inside a blockquote, which the scanner cannot see', async () => {
    // `scanFences` reads a fence opener at the start of a line, so a fence
    // indented behind `> ` is invisible: `packages/testing/README.md` had one
    // in a callout, and the gate reported its other eight compiling while that
    // `createTestApp` example was checked by nothing. Cheaper to keep code out
    // of callouts than to teach every consumer of the scanner about them.
    const offenders: string[] = [];
    for (const readme of [...Object.keys(READMES), ...Object.keys(APP_READMES)]) {
      const source = await readFile(readme, 'utf8');
      if (/^>\s*```/m.test(source)) offenders.push(readme);
    }
    expect(offenders).toEqual([]);
  });

  // Measured on CI's tooling shard: 374 s and 455 s, then over the member's
  // 600 s default twice on slower runners, with no change to the fences
  // (326 TypeScript fences on both develop and the branch that timed out).
  it(
    'should compile every Setu-TS fence in every listed README',
    { timeout: 1_200_000 },
    async () => {
      await mkdir(SCRATCH_DIR, { recursive: true });
      await writeProjectStubs(SCRATCH_DIR);
      const failures: string[] = [];
      const compiler = {};

      for (const readme of [...Object.keys(READMES), ...Object.keys(APP_READMES)]) {
        for (const { fence, classified } of await compilableFences(readme)) {
          const file =
            `${SCRATCH_DIR}/${readme.replaceAll('/', '_')}-${fence.index}` +
            `.${fenceExtension(fence.lang)}`;
          await writeFile(file, assembleSource(fence, classified));
          const { code, stderr } = await compileFence(file, compiler);
          if (code !== 0) {
            failures.push(
              `${readme} fence #${fence.index} at line ${fence.line} ` +
                `(heading: "${fence.heading}") failed deno check (exit ${code}):\n${stderr}`,
            );
          }
        }
      }

      if (failures.length > 0) {
        throw new Error(
          `${failures.length} README fence(s) failed:\n\n${failures.join('\n\n---\n\n')}`,
        );
      }
    },
  );
});
