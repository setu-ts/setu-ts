/**
 * Actual-fence compiler for every copyable Setu-TS block across every curated guide.
 *
 * This test delegates classification and compilation to the shared fence engine
 * at test/fixtures/snippets/fence-engine.ts, which provides:
 *   - five explicit classifications (compile-complete, compile-fragment,
 *     compile-in-project, external-source, non-runnable-pseudocode),
 *   - a deterministic prelude for fragment compilation,
 *   - and the policy that a @setu-ts/ fence MUST compile (never auto-excluded).
 *
 * The engine replaces the old classify/compile logic that excluded any Setu-TS
 * fragment merely for referencing surrounding globals (app, ctx, …). A
 * controlled break (NONEXISTENT_BROKEN_OPTION on a CloudflarePlugin block)
 * proved the old gate stayed green over provably-broken code.
 *
 * On failure it reports the guide, the fence's heading, and its opening-fence
 * line. The B1–B9 mutation matrix and the real-Cloudflare-invalid-option test
 * prove the gate discriminates.
 *
 * @module
 */

import { run as runProcess } from './../scripts/lib/run.ts';
import { mkdir, writeFile, readFile, readdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  allFences,
  assembleSource,
  classify,
  compileFence,
  extractFences,
  fenceExtension,
  GUIDES,
  TS_ALIASES,
  writeProjectStubs,
} from './fixtures/snippets/fence-engine.ts';

const SCRATCH_DIR = '.tmp/guide-fences';

it('run-budget recipe depends on the real budgetMiddleware export', async () => {
  const directory = '.tmp/run-budget-fences';
  const markdown = await readFile('docs/ai.md', 'utf8');
  const recipe = extractFences(
    'docs/durable-runs.md',
    await readFile('docs/durable-runs.md', 'utf8'),
  ).find((fence) => fence.heading === '### Budgeting a run')!;
  expect(recipe.code).not.toContain('apps/');
  const file = `${directory}/run.ts`;
  try {
    await writeProjectStubs(directory, markdown);
    await writeFile(file, assembleSource(recipe, classify(recipe)));
    const positive = await compileFence(file);
    expect(positive.stderr).toBe('');
    expect(positive.code).toBe(0);
    const renamed = markdown.replace(
      'export function budgetMiddleware(',
      'export function renamedBudgetMiddleware(',
    );
    expect(renamed).not.toBe(markdown);
    await writeProjectStubs(directory, renamed);
    const negative = await compileFence(file);
    expect(negative.code).not.toBe(0);
    expect(negative.stderr).toContain('budgetMiddleware');
  } finally {
    await writeProjectStubs(directory, markdown);
  }
});

interface FenceCounts {
  readonly total: number;
  readonly ts: number;
  readonly compile: number;
  readonly external: number;
  readonly pseudocode: number;
  readonly skipped: number;
}

const EXPECTED_INVENTORY: Readonly<Record<string, FenceCounts>> = {
  'docs/getting-started.md': {
    // 22/12 until the cold-read pass: three byte-identical per-runtime
    // `app.start()` blocks collapsed into one, and a "Stopping Cleanly" fence
    // showing the portable signal handler was added.
    // M113l: Node and Bun test recipes beside Deno (+2 TS, +4 shell).
    // M119i: the full-stack create recipe adds one shell fence.
    // The JSR mirror: one `deno add jsr:` shell fence in "Also on JSR".
    total: 28,
    ts: 12,
    compile: 12,
    external: 0,
    pseudocode: 0,
    skipped: 16,
  },
  'docs/tutorial.md': { total: 30, ts: 6, compile: 0, external: 0, pseudocode: 0, skipped: 24 },
  'docs/programmatic-api.md': {
    // The Hono middleware section adds one fence: it imports `@setu-ts/common`
    // beside `hono`, so it compiles as a fragment through the committed `ctx`
    // prelude rather than being excluded.
    total: 43,
    ts: 43,
    compile: 43,
    external: 0,
    pseudocode: 0,
    skipped: 0,
  },
  'docs/custom-plugins.md': {
    // 23/20 until the cold-read pass: the sample README's outer fence closed
    // early, so its inner Usage block was counted as a top-level guide fence.
    // M119i: npm publishing adds a tsconfig JSON fence.
    total: 24,
    ts: 20,
    compile: 20,
    external: 0,
    pseudocode: 0,
    skipped: 4,
  },
  'docs/cli-scaffolding.md': {
    // Shell fences for examples, templates, runtimes, brokers and devtool, and the compiling devtool factory.
    total: 7,
    ts: 1,
    compile: 1,
    external: 0,
    pseudocode: 0,
    skipped: 6,
  },
  'docs/cli-workspaces.md': {
    // Shell fences, a member tree, and one compiling transport module.
    total: 8,
    ts: 1,
    compile: 1,
    external: 0,
    pseudocode: 0,
    skipped: 7,
  },
  'docs/cli-build.md': {
    // Shell fences for build, client, credentials and plugin commands, and the compiling route-name and
    // plugin-command examples.
    total: 8,
    ts: 2,
    compile: 2,
    external: 0,
    pseudocode: 0,
    skipped: 6,
  },
  'docs/plugin-architecture.md': {
    total: 17,
    ts: 17,
    compile: 17,
    external: 0,
    pseudocode: 0,
    skipped: 0,
  },
  'docs/how-it-fits-together.md': {
    // Startup order, the registry-versus-container split and the test
    // overrides, each with a compiling example.
    // M143n: +1 for the outbound propagation interceptor (V13-226).
    total: 5,
    ts: 5,
    compile: 5,
    external: 0,
    pseudocode: 0,
    skipped: 0,
  },
  'docs/examples.md': {
    // grpc-workspace example: +2 skipped shell fences (generation commands, run commands).
    // Rewritten after the examples cold read: the per-app "Key code" blocks
    // described apps that no longer existed (routes, plugins, ports), so each
    // deep dive now gives the shell commands it was checked with and links to
    // the app's source. One compiled block remains: the factory/smoke shape
    // every example shares, taken from apps/minimal. Two more skipped blocks:
    // the layout tree and the worker-pool commands.
    // M119i: repository setup adds one shell fence.
    // site/--example adds one shell fence. M135: the semantic-search section
    // adds one shell fence. The realtime-clients section adds one. M136: the
    // durable-agent section adds one. The data-retention section adds one.
    // The accounts, background-jobs and webhooks sections add one each.
    // The eight decorator-twin sections add one skipped shell fence each.
    // The teams and teams-class-based sections add two more.
    total: 42,
    ts: 1,
    compile: 1,
    external: 0,
    pseudocode: 0,
    skipped: 41,
  },
  'docs/decorators.md': {
    // 28 at M76. Two blocks left the guide there: the `deno.json` "Enable
    // Decorators" block, because TC39 standard decorators need no compiler
    // option; and a duplicated `@Inject` example, which the migration had
    // turned into a byte-identical copy of the one above it while the prose
    // still called one of them "the deprecated class-level form".
    //
    // 30 since the "Scoped Injection" correction: two blocks were added,
    // because the guide had claimed `'scoped'` means "new instance per request
    // scope" and nothing creates a scope per request. One shows the explicit
    // `createScope()` route; the second shows a decorated handler resolving
    // through the stored scope, since `registerController` instantiates a
    // controller once at registration and constructor injection cannot reach a
    // per-request scope.
    // 32 since M97b: the Response Shaping section adds one compiling fence
    // showing @HttpCode / @ResponseHeader / @Redirect on one controller.
    total: 32,
    ts: 31,
    compile: 31,
    external: 0,
    pseudocode: 0,
    skipped: 1,
  },
  'docs/mvc.md': {
    // M92: the new guide is born gated — five fences, all TypeScript, all
    // compiling (two as fragments through the committed `app` prelude).
    // +3 for the Forms section (the urlencoded read, the redirect-or-re-render
    // decorated handler) and the `raw()` script opt-out. A `tsx`-fenced example
    // is written to disk as `.tsx` by `fenceExtension`, so JSX compiles here;
    // the escaping example still uses the `html` tag and states the JSX
    // spelling in prose, which is a choice about that example rather than a
    // limit of the harness.
    // +1 in review: the Escaping section gained a fence contrasting an UNSAFE
    // plain template literal with the `html` tag, because two reviewers
    // independently found that a plain `(props) => string` component escapes
    // nothing while the guide claimed escaping was on by default.
    // +2 in M95d: the Escaping subsection's URL-scheme demonstration (stored
    // value as a comment, so the behaviour gate is not fed a live hostile
    // component) and the Error pages worked example, which compiles as a
    // fragment through the committed `app` prelude.
    total: 12,
    ts: 12,
    compile: 12,
    external: 0,
    pseudocode: 0,
    skipped: 0,
  },
  'docs/migration-fastify.md': {
    total: 32,
    ts: 32,
    compile: 16,
    external: 16,
    pseudocode: 0,
    skipped: 0,
  },
  'docs/migration-nestjs.md': {
    // M92: +2 for the Views section — one external NestJS fence, one
    // compiling Setu-TS fence. M97c updates the configuration fence with
    // typed sections without changing the number of fenced examples. M99e adds
    // the Scaffolding and Microservices sections: two bash fences (skipped,
    // not TypeScript), so total rises by 2 and skipped by 2.
    total: 39,
    ts: 37,
    compile: 20,
    external: 17,
    pseudocode: 0,
    skipped: 2,
  },
  'docs/runtime-deployment.md': {
    // 30/13 until the cold-read pass: the Workers execution-limits best
    // practice is prose now, because its code block computed a timeout from a
    // wrong 120 s limit.
    total: 29,
    ts: 12,
    compile: 12,
    external: 0,
    pseudocode: 0,
    skipped: 17,
  },
  'docs/authorization.md': {
    // M110a: the policy guide — four fences, every one compiling. M110b: the
    // Scoped Roles section adds four more, all compiling.
    total: 8,
    ts: 8,
    compile: 8,
    external: 0,
    pseudocode: 0,
    skipped: 0,
  },
  'docs/webhooks.md': {
    // M151: rewritten for both directions in Standard Webhooks format — the
    // three inbound fences were kept (updated to the library's verify and the
    // webhook-id key) and three sending fences were added (the outbox write,
    // the fan-out, the delivery job), every one compiling.
    total: 6,
    ts: 6,
    compile: 6,
    external: 0,
    pseudocode: 0,
    skipped: 0,
  },
  // M151: the guarded-fetch guide; both TypeScript fences compile.
  'docs/outbound-requests.md': {
    total: 2,
    ts: 2,
    compile: 2,
    external: 0,
    pseudocode: 0,
    skipped: 0,
  },
  // The budget recipe uses modules generated from the AI guide; replacing
  // its existing fence preserves these inventory counts.
  // +2: the chat page's route and its browser transport.
  'docs/durable-runs.md': { total: 5, ts: 4, compile: 4, external: 0, pseudocode: 0, skipped: 1 },
  // +1: the write-stamps `actor()` example (the signed-in user from an async context).
  // +1: the savepoint inside a transaction whose statement may fail.
  'docs/database-transactions.md': {
    total: 7,
    ts: 7,
    compile: 7,
    external: 0,
    pseudocode: 0,
    skipped: 0,
  },
  'docs/database-backends.md': {
    total: 6,
    ts: 4,
    compile: 4,
    external: 0,
    pseudocode: 0,
    skipped: 2,
  },
  'docs/database-stores.md': {
    total: 15,
    ts: 7,
    compile: 7,
    external: 0,
    pseudocode: 0,
    skipped: 8,
  },
  'docs/messaging-brokers.md': {
    total: 8,
    ts: 6,
    compile: 6,
    external: 0,
    pseudocode: 0,
    skipped: 2,
  },
  'docs/messaging-reliability.md': {
    total: 16,
    ts: 11,
    compile: 11,
    external: 0,
    pseudocode: 0,
    skipped: 5,
  },
  'docs/auth-sign-in.md': {
    // 22/24 until the ready-made sign-in: the command section adds the users
    // table, the registration service method and the pagePolicies entry as
    // compiling fences, the placeholder recipe keeps its seven, and the
    // command itself is one more skipped shell fence.
    total: 28,
    ts: 25,
    compile: 25,
    external: 0,
    pseudocode: 0,
    skipped: 3,
  },
  'docs/auth-tokens.md': { total: 10, ts: 10, compile: 10, external: 0, pseudocode: 0, skipped: 0 },
  'docs/auth-limits-events.md': {
    total: 8,
    ts: 6,
    compile: 6,
    external: 0,
    pseudocode: 0,
    skipped: 2,
  },
  // The team-management recipe page: five TypeScript fences, all compiling
  // (the composition as a fragment, the four application-rule excerpts the
  // same way through the ctx/app preludes), plus four shell fences for
  // running the examples by hand.
  'docs/team-management.md': {
    total: 9,
    ts: 5,
    compile: 5,
    external: 0,
    pseudocode: 0,
    skipped: 4,
  },
  // M142: +1 compiling fence, the full-stack page's request-bound chat service.
  'docs/ai.md': { total: 11, ts: 10, compile: 10, external: 0, pseudocode: 0, skipped: 1 },
  'docs/mcp.md': { total: 19, ts: 16, compile: 16, external: 0, pseudocode: 0, skipped: 3 },
  // M135: the retrieval guide; every TypeScript fence compiles.
  'docs/retrieval.md': { total: 10, ts: 8, compile: 8, external: 0, pseudocode: 0, skipped: 2 },
  // M142: the pages guide; every TypeScript fence compiles.
  // M143l: +2 compiling fences — the `PagePolicy` `intent` example and the
  // invite form that names its intent beside the CSRF token.
  // +1 compiling: storing a page's records in PostgreSQL.
  'docs/pages.md': { total: 12, ts: 12, compile: 12, external: 0, pseudocode: 0, skipped: 0 },
  'docs/cli-generate.md': { total: 9, ts: 3, compile: 3, external: 0, pseudocode: 0, skipped: 6 },
};

const EXPECTED_AGGREGATE: FenceCounts = {
  // 262 since M92: docs/mvc.md joins the corpus (+5, all compiling) and the
  // migration-nestjs.md Views section adds one external NestJS fence and one
  // compiling Setu-TS fence. 265 once mvc.md gained its Forms section (+2) and
  // the `raw()` script opt-out (+1) — all three compile. 266 once the Escaping
  // section gained the plain-string-is-not-escaped contrast (+1, compiling).
  // 268 once decorators.md's "Scoped Injection" section gained a second block
  // (+1, compiling) showing a decorated handler resolving through the stored
  // scope.
  // 270 since M97b: docs/decorators.md's Response Shaping section (+1,
  // compiling). M97c updates an existing migration fence rather than adding
  // one, so counts remain unchanged.
  // 272 in M95d: docs/mvc.md's URL-scheme demonstration and its Error pages
  // worked example (+2, both compiling). 274 in M99e: migration-nestjs.md's
  // Scaffolding and Microservices sections add two bash fences (+2, skipped).
  // 272 after the getting-started cold read: three identical per-runtime
  // blocks collapse to one and a "Stopping Cleanly" block is added (-2, all
  // compiling). 271 after the runtime-deployment cold read: the Workers
  // execution-limits best practice became prose (-1, compiling). 275 after
  // the examples cold read: ten invented "Key code" blocks became shell
  // commands and source links (-10 compiling, +14 skipped). 274 after the
  // custom-plugins cold read: a nested README fence stopped leaking out (-1).
  // 278 once docs/how-it-fits-together.md joins the corpus (+4, all compiling).
  // 282 in M110a: docs/authorization.md joins the corpus (+4, all compiling).
  // 286 in M110b: its Scoped Roles section (+4, all compiling).
  // M113l: +6 getting-started fences and +3 webhook fences.
  // M116: +2 skipped fences in docs/cli.md's `setu agents` section.
  // Examples layout cleanup: +2 skipped fences in docs/examples.md.
  // M119h: +1 skipped text fence in docs/cli.md's `setu agents` section.
  // M118: +4 skipped fences in docs/cli.md's wiring-check section.
  // M117: +1 skipped shell fence in docs/cli.md's Redis-client section.
  // M119i: setup, full-stack create and npm tsconfig add three non-TS fences.
  // site/--example adds two shell fences.
  // Controllers redesign: -1 skipped fence in docs/cli.md (one module tree).
  // M131a: +1 skipped shell fence in docs/cli.md (Redis arms); the telemetry README
  // preload fence is a package README, outside this corpus.
  // M129: +1 skipped shell fence in docs/cli.md (`setu client`).
  // M135: docs/retrieval.md joins (+10: 8 compiling, 2 skipped); +1 skipped in examples.md.
  // Examples walk-through: +1 skipped shell fence in examples.md (realtime-clients).
  // M131d: +2 skipped shell fences in docs/cli.md (`setu workspace build` and `deploy`).
  // M136: +1 skipped shell fence in examples.md (durable-agent).
  // M138: +1 skipped shell fence in docs/cli.md (`setu workspace broker` / `rpc`).
  // grpc-workspace example: +2 skipped shell fences in docs/examples.md.
  // M140e: docs/durable-runs.md's run-budget recipe (+1 compiling).
  // M142: docs/pages.md joins (+8 compiling) and docs/ai.md gains one (+1 compiling).
  // Scheduler time zones: +1 skipped shell fence in examples.md (data-retention).
  // M143l: docs/pages.md gains the PagePolicy intent example and the invite form
  // (+2 compiling).
  // Credentials file: +1 skipped shell fence in docs/cli.md (`setu credentials init`).
  // M144: +2 skipped fences in docs/cli.md (the pointer-lines text fence and the
  // `setu check --json` JSON example output).
  // M143n: +1 compiling fence in docs/how-it-fits-together.md (the outbound
  // propagation interceptor, V13-226). M143n: docs/cli.md splits into eight pages,
  // adding the overview's quick-start fence and the `setu add` page's fence (+2 skipped); the CLI
  // README's adopt, workspace, devtool and plugin-command sections move in (+5 skipped, +2 compiling).
  // The five shell-only pages (overview, generate, add, check, agents) left the corpus,
  // which holds guides with TypeScript fences (-18 skipped). The database, messaging and
  // auth READMEs' topic pages join with the fences they carried (+82 total, +63 compiling).
  // M151: docs/webhooks.md rewritten for both directions in Standard Webhooks
  // format (+3 compiling fences), and the webhooks example section adds one
  // skipped shell fence in docs/examples.md; docs/outbound-requests.md joins
  // (+2 compiling).
  // The teams example: docs/team-management.md joins the corpus (+8: five
  // compiling, three skipped shell fences), and the examples.md sections for
  // teams and teams-class-based add two skipped shell fences.
  // The accounts and background-jobs example sections, and the ten decorator-twin
  // sections, add ten skipped shell fences in docs/examples.md.
  // The JSR mirror: +1 skipped shell fence in docs/getting-started.md.
  // The write-stamps `actor()` example (+1 compiling) in docs/database-transactions.md and the
  // class-based commands (+1 skipped shell fence) in docs/team-management.md.
  // The savepoint example after a failed statement (+1 compiling) in docs/database-transactions.md.
  // docs/cli-generate.md gains its cross-module examples and joins (+3 compiling, +6 skipped).
  // The password check in docs/auth-sign-in.md and the sign-in limits in
  // docs/auth-limits-events.md (+2 compiling).
  // The full-stack sign-in recipe in docs/auth-sign-in.md (+3 compiling).
  // The sign-in exclusion in docs/tutorial.md (+1 skipped).
  // The NATS dead-letter command in docs/messaging-brokers.md (+1 skipped shell fence).
  // The Hono middleware section in docs/programmatic-api.md (+1 compiling fence,
  // a fragment through the `ctx` prelude; `hono` resolves through the snippet
  // tsconfig's paths, the way the other third-party imports do).
  // Storing a page's records in PostgreSQL in docs/pages.md (+1 compiling).
  // The NATS client install command in the same guide (+1 skipped shell fence).
  // The typed token example in docs/custom-plugins.md (+1 compiling).
  // Storing one credentials value in docs/cli-build.md (+1 skipped shell fence).
  // The database steps `setu add database` now does itself leave docs/tutorial.md
  // (-3 project files, -5 skipped).
  // The delete policy in docs/pages.md (+1 compiling).
  // The ready-made sign-in command in docs/auth-sign-in.md (+3 compiling, +1
  // skipped shell fence).
  total: 545,
  ts: 382,
  compile: 343,
  external: 33,
  pseudocode: 0,
  skipped: 163,
};

describe('actual-fence compiler — every curated guide (shared engine)', () => {
  it('compiles every compile fence against the workspace', async () => {
    const all = await allFences();
    const toCompile = all.filter(
      (e) => e.kind === 'compile-complete' || e.kind === 'compile-fragment',
    );
    expect(toCompile.length).toBeGreaterThan(0);
    await mkdir(SCRATCH_DIR, { recursive: true });
    await writeProjectStubs(SCRATCH_DIR);
    const failures: string[] = [];
    const compiler = {};
    // Named files form the complete MCP guide project. Materialize every file
    // before checking any one, so relative imports resolve to the guide's own
    // code rather than permissive stubs or the repository example.
    const projectFiles = new Map<number, string>();
    for (const classified of toCompile) {
      const fence = classified.fence;
      if (fence.guide !== 'docs/mcp.md') continue;
      const name = /^\/\/ file: ((?:[\w-]+\/)*[\w.-]+\.ts)$/m.exec(fence.code)?.[1];
      if (name === undefined) continue;
      const file = `${SCRATCH_DIR}/mcp/${name}`;
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, assembleSource(fence, classified));
      projectFiles.set(fence.index, file);
    }
    for (const classified of toCompile) {
      const fence = classified.fence;
      const safe = fence.guide.replace(/[/.]/g, '_');
      const file =
        (fence.guide === 'docs/mcp.md' ? projectFiles.get(fence.index) : undefined) ??
        `${SCRATCH_DIR}/${safe}-f${fence.index}-L${fence.line}.${fenceExtension(fence.lang)}`;
      const { assembleSource } = await import('./fixtures/snippets/fence-engine.ts');
      const source = assembleSource(fence, classified);
      await writeFile(file, source);
      const { code, stderr } = await compileFence(file, compiler);
      if (code !== 0) {
        failures.push(
          `${fence.guide} fence #${fence.index} at line ${fence.line} (heading: "${fence.heading}") ` +
            `(${classified.kind}) failed deno check (exit ${code}):\n${stderr}`,
        );
      }
    }
    if (failures.length > 0) {
      throw new Error(
        `${failures.length} of ${toCompile.length} compile fences failed:\n\n` +
          failures.join('\n\n---\n\n'),
      );
    }
  });

  it('per-guide total/compile/exclude/skip counts are pinned', async () => {
    const all = await allFences();
    const perGuide = new Map<string, FenceCounts>();
    for (const classified of all) {
      const fence = classified.fence;
      const g = perGuide.get(fence.guide) ?? {
        total: 0,
        ts: 0,
        compile: 0,
        external: 0,
        pseudocode: 0,
        skipped: 0,
      };
      const next: FenceCounts = {
        ...g,
        total: g.total + 1,
        ts: g.ts + (TS_ALIASES.has(fence.lang) ? 1 : 0),
        compile:
          g.compile +
          (classified.kind === 'compile-complete' || classified.kind === 'compile-fragment'
            ? 1
            : 0),
        external: g.external + (classified.kind === 'external-source' ? 1 : 0),
        pseudocode: g.pseudocode + (classified.kind === 'non-runnable-pseudocode' ? 1 : 0),
        skipped: g.skipped + (classified.kind === 'skip' ? 1 : 0),
      };
      perGuide.set(fence.guide, next);
    }
    // Every guide must have at least one fence, and at least one compile fence
    // OR one excluded TS block (a guide with zero TS fences is a defect).
    for (const [guide, counts] of perGuide) {
      expect(counts.total).toBeGreaterThan(0);
      if (counts.ts === 0 && counts.compile === 0) {
        throw new Error(`${guide} has zero TypeScript fences and zero compiled fences.`);
      }
    }
    expect(Object.fromEntries(perGuide)).toEqual(EXPECTED_INVENTORY);
    const aggregate = [...perGuide.values()].reduce<FenceCounts>(
      (sum, count) => ({
        total: sum.total + count.total,
        ts: sum.ts + count.ts,
        compile: sum.compile + count.compile,
        external: sum.external + count.external,
        pseudocode: sum.pseudocode + count.pseudocode,
        skipped: sum.skipped + count.skipped,
      }),
      { total: 0, ts: 0, compile: 0, external: 0, pseudocode: 0, skipped: 0 },
    );
    expect(aggregate).toEqual(EXPECTED_AGGREGATE);
    expect(Object.keys(EXPECTED_INVENTORY)).toEqual([...GUIDES]);
    const projectFences = all.filter(({ kind }) => kind === 'compile-in-project');
    expect(projectFences.map(({ fence }) => fence.guide)).toEqual(
      Array(6).fill('docs/tutorial.md'),
    );
  });

  it('compiles every docs page that carries a TypeScript fence, or names it as not yet gated', async () => {
    // A page split out of a README or a guide keeps its examples compiled only
    // if it is in GUIDES. These pages carried TypeScript fences before M143n
    // with no gate and no recorded reason; listing them keeps the set from
    // growing until each is gated (a follow-up).
    const NOT_YET_GATED = new Set([
      'docs/deployment.md',
      'docs/react-router-dev.md',
      'docs/releasing.md',
      'docs/serverless.md',
      'docs/telemetry-collector-fanout.md',
      'docs/upgrading.md',
    ]);
    const gated = new Set<string>(GUIDES);
    const ungated: string[] = [];
    for (const name of (await readdir('docs')).filter((entry) => entry.endsWith('.md')).sort()) {
      const path = `docs/${name}`;
      const source = await readFile(path, 'utf8');
      if (!/^\s*```(?:ts|typescript|tsx)\b/m.test(source)) continue;
      if (!gated.has(path) && !NOT_YET_GATED.has(path)) ungated.push(path);
    }
    expect(ungated).toEqual([]);
    // A listed page that gained a gate, or lost its fences, leaves the list.
    for (const path of NOT_YET_GATED) {
      expect(gated.has(path), path).toBe(false);
      expect(/^\s*```(?:ts|typescript|tsx)\b/m.test(await readFile(path, 'utf8')), path).toBe(true);
    }
  });

  it('rejects request/plugin context mixing and synthetic context widening', async () => {
    const { assembleSource, classify } = await import('./fixtures/snippets/fence-engine.ts');
    const cases = [
      "ctx.state['invalid'] = true;",
      'ctx.request.text(); ctx.lifecycle.onClose(() => {});',
      "ctx.services.register('app:test', {}, { singleton: true, lazy: true });",
    ];
    await mkdir(SCRATCH_DIR, { recursive: true });
    await writeProjectStubs(SCRATCH_DIR);
    for (const [index, code] of cases.entries()) {
      const fence = {
        guide: 'docs/programmatic-api.md',
        index,
        line: 1,
        heading: 'negative control',
        lang: 'typescript',
        code,
      };
      const file = `${SCRATCH_DIR}/context-negative-${index}.ts`;
      await writeFile(file, assembleSource(fence, classify(fence)));
      expect((await compileFence(file)).code).not.toBe(0);
    }
  });

  it('compiles a jsx fence as TSX instead of skipping it', async () => {
    const fence = {
      guide: 'docs/mvc.md',
      index: 0,
      line: 1,
      heading: 'JSX regression',
      lang: 'jsx',
      code: 'const UserList = () => <ul><li>safe</li></ul>;',
    };
    const classified = classify(fence);

    expect(TS_ALIASES.has(fence.lang)).toBe(true);
    expect(fenceExtension(fence.lang)).toBe('tsx');
    expect(classified.kind).toBe('compile-complete');

    await mkdir(SCRATCH_DIR, { recursive: true });
    const file = `${SCRATCH_DIR}/jsx-regression.${fenceExtension(fence.lang)}`;
    await writeFile(file, assembleSource(fence, classified));
    expect((await compileFence(file)).code).toBe(0);
  });

  it('executes the documented formData fallback for both encodings and the accessor path', async () => {
    const guide = 'docs/mvc.md';
    const markdown = await readFile(guide, 'utf8');
    const fence = extractFences(guide, markdown).find((candidate) =>
      candidate.code.includes('async function readForm'),
    );

    expect(fence).not.toBeUndefined();
    const start = fence?.code.indexOf('/** Reads both form encodings') ?? -1;
    const end = fence?.code.indexOf('\n\nfunction firstMessagePerField') ?? -1;
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);

    await mkdir(SCRATCH_DIR, { recursive: true });
    const file = `${SCRATCH_DIR}/mvc-form-fallback.ts`;
    const readForm = fence!.code.slice(start, end);
    await writeFile(
      file,
      [
        "import { parseFormBody } from '@setu-ts/common';",
        "import type { IRequestContext } from '@setu-ts/common';",
        '',
        readForm,
        '',
        'const encoder = new TextEncoder();',
        'const urlencoded = await readForm({',
        '  request: {',
        "    headers: new Headers({ 'content-type': 'application/x-www-form-urlencoded' }),",
        "    bytes: () => Promise.resolve(encoder.encode('title=Encoded&tag=one')),",
        '  },',
        '} as unknown as IRequestContext);',
        "if (urlencoded.title !== 'Encoded' || urlencoded.tag !== 'one') {",
        "  throw new Error('urlencoded fallback lost a field');",
        '}',
        '',
        "const boundary = 'MvcFallback';",
        "const multipartBody = ['--MvcFallback', 'Content-Disposition: form-data; name=\"title\"', '', 'Multipart', '--MvcFallback', 'Content-Disposition: form-data; name=\"tag\"', '', 'two', '--MvcFallback--', ''].join('\\r\\n');",
        'const multipart = await readForm({',
        '  request: {',
        "    headers: new Headers({ 'content-type': `multipart/form-data; boundary=${boundary}` }),",
        '    bytes: () => Promise.resolve(encoder.encode(multipartBody)),',
        '  },',
        '} as unknown as IRequestContext);',
        "if (multipart.title !== 'Multipart' || multipart.tag !== 'two') {",
        "  throw new Error('multipart fallback lost a field');",
        '}',
        '',
        'let formDataCalls = 0;',
        'const accessor = await readForm({',
        '  request: {',
        "    headers: new Headers({ 'content-type': 'application/x-www-form-urlencoded' }),",
        "    bytes: () => { throw new Error('accessor path read bytes'); },",
        '    formData: () => {',
        '      formDataCalls++;',
        "      return Promise.resolve(parseFormBody(encoder.encode('title=Accessor'), 'application/x-www-form-urlencoded'));",
        '    },',
        '  },',
        '} as unknown as IRequestContext);',
        "if (formDataCalls !== 1 || accessor.title !== 'Accessor') {",
        "  throw new Error('accessor path was not used');",
        '}',
      ].join('\n'),
    );

    const result = await runProcess(process.execPath, [
      '--import',
      './scripts/lib/source-register.ts',
      file,
    ]);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    expect(markdown).toContain('The accessor remains optional');
  });

  it('excluded external-source/pseudocode blocks carry a heading and reason', async () => {
    const all = await allFences();
    const excluded = all.filter(
      (e) => e.kind === 'external-source' || e.kind === 'non-runnable-pseudocode',
    );
    for (const classified of excluded) {
      expect(classified.reason.length).toBeGreaterThan(0);
      expect(classified.reason).toContain('heading:');
      expect(classified.fence.heading).not.toBe('<no heading>');
    }
  });

  it('controlled app.get() mutation fails compilation (gate discriminates)', async () => {
    // Synthesize a fence that uses the banned app.get() family and confirm the
    // compiler rejects it — proving the gate is not a no-op.
    const file = `${SCRATCH_DIR}/controlled-negative.ts`;
    await mkdir(SCRATCH_DIR, { recursive: true });
    await writeProjectStubs(SCRATCH_DIR);
    await writeFile(
      file,
      [
        "import { createApplication } from '@setu-ts/kernel';",
        "import { RuntimePlugin } from '@setu-ts/runtime';",
        'const app = createApplication();',
        'app.register(RuntimePlugin());',
        "app.get('/hello', async (ctx) => { return ctx.response.json({ ok: true }); });",
      ].join('\n'),
    );
    const { code } = await compileFence(file);
    expect(code).not.toBe(0);
  });

  it('B1: Mutating CloudflarePlugin with NONEXISTENT_BROKEN_OPTION fails via shared engine', async () => {
    // Route through the same classify() and assembleSource() path as the default
    // gate, proving the fence engine (not a raw deno-check of raw code) catches
    // the mutation. Assert: original compiles, mutation replaces the option,
    // mutated source fails, and diagnostic names NONEXISTENT_BROKEN_OPTION.
    const { classify, assembleSource } = await import('./fixtures/snippets/fence-engine.ts');
    const cloudflareGuide = 'docs/runtime-deployment.md';
    const markdown = await readFile(cloudflareGuide, 'utf8');
    const fences = extractFences(cloudflareGuide, markdown);
    // Find the CloudflarePlugin registration fence
    const cfFence = fences.find(
      (f) => f.code.includes('CloudflarePlugin') && f.code.includes('import'),
    );
    expect(cfFence).not.toBeUndefined();

    // Classify the original fence through the shared engine
    const original = classify(cfFence!);
    expect(original).toBeDefined();

    // Original source must compile (or be a genuine external/excluded classification)
    if (original.kind === 'compile-complete' || original.kind === 'compile-fragment') {
      await mkdir(SCRATCH_DIR, { recursive: true });
      await writeProjectStubs(SCRATCH_DIR);
      const origFile = `${SCRATCH_DIR}/b1-cloudflare-original.ts`;
      const origSource = assembleSource(cfFence!, original);
      await writeFile(origFile, origSource);
      const { code: origCode } = await compileFence(origFile);
      expect(origCode).toBe(0);
    }

    // Mutate the fence body with a nonexistent option
    const mutatedCode = cfFence!.code.replace(
      'CloudflarePlugin({',
      'CloudflarePlugin({ NONEXISTENT_BROKEN_OPTION: true,',
    );
    // Verify the mutation actually occurred
    expect(mutatedCode).toContain('NONEXISTENT_BROKEN_OPTION');
    expect(mutatedCode).not.toBe(cfFence!.code);

    // Build a mutated fence and classify it through the same engine
    const mutatedFence = { ...cfFence!, code: mutatedCode };
    const mutated = classify(mutatedFence);

    // The mutated fence must fail compilation through the shared engine
    if (mutated.kind === 'compile-complete' || mutated.kind === 'compile-fragment') {
      await mkdir(SCRATCH_DIR, { recursive: true });
      await writeProjectStubs(SCRATCH_DIR);
      const mutFile = `${SCRATCH_DIR}/b1-cloudflare-mutated.ts`;
      const mutSource = assembleSource(mutatedFence, mutated);
      await writeFile(mutFile, mutSource);
      const { code: mutCode, stderr } = await compileFence(mutFile);
      expect(mutCode).not.toBe(0);
      // Diagnostic must name the nonexistent option
      expect(stderr).toContain('NONEXISTENT_BROKEN_OPTION');
    } else {
      // If classification itself rejects it (e.g., recognizes the bad option),
      // that is also a valid failure mode
      throw new Error(`B1: Unexpected classification for mutated fence: ${mutated.kind}`);
    }
  });

  it('B2: Mutating RuntimePlugin with INVALID_OPTION fails', async () => {
    const file = `${SCRATCH_DIR}/b2-runtime-mutated.ts`;
    await mkdir(SCRATCH_DIR, { recursive: true });
    await writeProjectStubs(SCRATCH_DIR);
    await writeFile(
      file,
      [
        "import { RuntimePlugin } from '@setu-ts/runtime';",
        'RuntimePlugin({ INVALID_OPTION: true });',
      ].join('\n'),
    );
    const { code } = await compileFence(file);
    expect(code).not.toBe(0);
  });

  it('B3: Mutating createApplication with bad option fails', async () => {
    const file = `${SCRATCH_DIR}/b3-app-mutated.ts`;
    await mkdir(SCRATCH_DIR, { recursive: true });
    await writeProjectStubs(SCRATCH_DIR);
    await writeFile(
      file,
      [
        "import { createApplication } from '@setu-ts/kernel';",
        'createApplication({ BAD_OPTION: true });',
      ].join('\n'),
    );
    const { code } = await compileFence(file);
    expect(code).not.toBe(0);
  });

  it('B4: ctx.metrics.register() returning value fails (register returns void)', async () => {
    const file = `${SCRATCH_DIR}/b4-metrics-void.ts`;
    await mkdir(SCRATCH_DIR, { recursive: true });
    await writeProjectStubs(SCRATCH_DIR);
    await writeFile(
      file,
      [
        "import type { IPlugin, IPluginContext } from '@setu-ts/common';",
        'function MyPlugin(): IPlugin {',
        '  return {',
        '    name: "my",',
        '    version: "1.0.0",',
        '    async register(ctx: IPluginContext) {',
        '      const m = ctx.metrics.register("test", { type: "counter", help: "h" });',
        '      m.inc(1);',
        '    },',
        '  };',
        '}',
      ].join('\n'),
    );
    const { code } = await compileFence(file);
    expect(code).not.toBe(0);
  });

  // B5 and B6 removed: Deno's lib.dom types include `process` and `crypto`
  // globals, so those mutations compile clean. The gate checks @setu-ts/ API
  // correctness, not host-global availability.

  it('B7: app.start() with invalid option fails', async () => {
    const file = `${SCRATCH_DIR}/b7-start-invalid.ts`;
    await mkdir(SCRATCH_DIR, { recursive: true });
    await writeProjectStubs(SCRATCH_DIR);
    await writeFile(
      file,
      [
        "import { createApplication } from '@setu-ts/kernel';",
        'const app = createApplication();',
        'await app.start({ port: 3000, INVALID_OPTION: true });',
      ].join('\n'),
    );
    const { code } = await compileFence(file);
    expect(code).not.toBe(0);
  });

  // B8 removed: `as LogLevel` cast bypasses the type check. The gate catches
  // real API errors (wrong option names, missing required fields), not
  // deliberate casts that widen the type.

  it('B9: AuthPlugin rejects an invalid JWT secret type', async () => {
    const file = `${SCRATCH_DIR}/b9-auth-missing.ts`;
    await mkdir(SCRATCH_DIR, { recursive: true });
    await writeProjectStubs(SCRATCH_DIR);
    await writeFile(
      file,
      [
        "import { AuthPlugin } from '@setu-ts/auth-plugin';",
        'AuthPlugin({ jwt: { secret: 42 } });',
      ].join('\n'),
    );
    const { code } = await compileFence(file);
    expect(code).not.toBe(0);
  });

  it('compile-fragment fences use prelude and carry wrapperId', async () => {
    const all = await allFences();
    const fragments = all.filter((e) => e.kind === 'compile-fragment');
    for (const classified of fragments) {
      expect(classified.wrapperId).not.toBeNull();
      const wid = classified.wrapperId!;
      expect(typeof wid).toBe('string');
      expect(wid.length).toBeGreaterThan(0);
    }
  });
});
