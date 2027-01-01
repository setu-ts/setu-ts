import { describe, expect, it } from 'vitest';
import { renderBrief } from '../../../src/agents/render.ts';
import { RULE_BLOCKS } from '../../../src/agents/rules.ts';
import { CORRECTIONS } from '../../../src/agents/corrections.ts';
import type { ProjectFacts } from '../../../src/agents/facts.ts';
import { ADDABLE } from '../../../src/commands/add.ts';
import { agentFacts } from '../../fixtures/agent-facts.ts';
import {
  checkFences,
  exportedIdentifiers,
  identifierProblems,
} from '../../../../../test/fixtures/snippets/agent-card-checks.ts';

describe('composition-specific rule blocks', () => {
  it('tells agents to run setu sync after renaming or removing an export', () => {
    const rule = RULE_BLOCKS.find((entry) => entry.id === 'generate')!;
    expect(rule.text).toContain('Renamed or removed an export? setu sync.');
  });
  it('V12-30 gives error-factory advice only with a direct exceptions dependency', () => {
    const rule = RULE_BLOCKS.find((entry) => entry.id === 'errors')!;
    expect(rule.applies(agentFacts())).toBe(false);
    expect(rule.applies(agentFacts({ installed: new Set(['exceptions']) }))).toBe(true);
    // `exceptions` is no starter arm, so only a direct dependency counts.
    expect(rule.applies(agentFacts({ installed: new Set(['full-stack-starter']) }))).toBe(false);
  });
  it('applies a plugin rule to a project that has the plugin through its starter', () => {
    const byId = (id: string): ((facts: ProjectFacts) => boolean) =>
      RULE_BLOCKS.find((entry) => entry.id === id)!.applies;
    // The page plugin is an arm the full-stack starter registers only once it is configured;
    // it counts.
    expect(
      byId('functional-validation')(agentFacts({ installed: new Set(['full-stack-starter']) })),
    ).toBe(true);
    expect(byId('full-stack')(agentFacts({ installed: new Set(['full-stack-starter']) }))).toBe(
      true,
    );
    expect(
      byId('full-stack-workers')(
        agentFacts({ runtime: 'cloudflare-workers', installed: new Set(['full-stack-starter']) }),
      ),
    ).toBe(true);
    // The microservice starter has no page plugin, and the REST starter no messaging arm.
    expect(byId('full-stack')(agentFacts({ installed: new Set(['microservice-starter']) }))).toBe(
      false,
    );
    expect(byId('messaging')(agentFacts({ installed: new Set(['rest-starter']) }))).toBe(false);
    expect(byId('messaging')(agentFacts({ installed: new Set(['microservice-starter']) }))).toBe(
      true,
    );
    expect(byId('messaging')(agentFacts({ installed: new Set(['messaging-plugin']) }))).toBe(true);
    // A class-based project never takes the functional validation rule, starter or not.
    expect(
      byId('functional-validation')(
        agentFacts({ style: 'class-based', installed: new Set(['full-stack-starter']) }),
      ),
    ).toBe(false);
  });
  it('V12-23 resolves loader services through getService in both full-stack rules', () => {
    for (const id of ['full-stack', 'full-stack-workers']) {
      const text = RULE_BLOCKS.find((entry) => entry.id === id)!.text;
      expect(text).toContain('getService(context, TOKEN)');
      expect(text).toContain('@setu-ts/react-router-plugin');
      expect(text).toContain('context keys carry only non-service values');
      expect(text).toContain(
        'Pages write through their `action` (`<Form>`/`useFetcher`; refusals: `pageAction`, `serviceCall`); files and streams: resource routes. `/api` is for outside callers (`g module --page --api`).',
      );
    }
  });
  const always = ['verify', 'generate', 'services', 'add-first', 'time', 'config', 'imports'];
  for (const [runtime, style, plugins, expected] of [
    ['node', 'functional', [], ['functional', 'cross-module-functional', 'node-tests']],
    [
      'bun',
      'class-based',
      ['decorator-plugin', 'di-plugin'],
      ['class-based', 'cross-module-class-based', 'bun-tests'],
    ],
    [
      'deno',
      'functional',
      ['react-router-plugin', 'messaging-plugin'],
      ['functional', 'cross-module-full-stack', 'deno-tests', 'full-stack', 'messaging'],
    ],
    [
      'cloudflare-workers',
      'class-based',
      ['decorator-plugin'],
      ['class-based', 'cross-module-class-based', 'workers-tests', 'workers'],
    ],
    [
      'cloudflare-workers',
      'functional',
      ['react-router-plugin'],
      ['functional', 'cross-module-full-stack', 'workers-tests', 'full-stack-workers', 'workers'],
    ],
    [
      'node',
      'functional',
      ['full-stack-starter'],
      [
        'functional',
        'cross-module-full-stack',
        'functional-validation',
        'node-tests',
        'messaging',
        'full-stack',
      ],
    ],
    [
      'bun',
      'functional',
      ['microservice-starter'],
      ['functional', 'cross-module-functional', 'functional-validation', 'bun-tests', 'messaging'],
    ],
  ] as const) {
    it(`${runtime} ${style}: selects exactly its ordered applicable rules`, () => {
      const facts = agentFacts({ runtime, style, installed: new Set(plugins) });
      expect(
        RULE_BLOCKS.filter((r) => r.applies(facts))
          .map((r) => r.id)
          .sort(),
      ).toEqual([...always, ...expected].sort());
    });
  }
  it('tells every style how one module calls another, and gives each one form', () => {
    for (const [style, plugins, form] of [
      ['functional', [], '`../<other>/<other>.service.ts`'],
      ['functional', ['react-router-plugin'], '`resolveRequestService(ctx, OTHER)`'],
      ['class-based', ['decorator-plugin'], '`@Inject("<other>-service")`'],
      ['class-based', ['decorator-plugin', 'react-router-plugin'], '`@Inject("<other>-service")`'],
    ] as const) {
      const lines = renderBrief(agentFacts({ style, installed: new Set(plugins) }))
        .split('\n')
        .filter((line) => line.includes('Use another module through its service'));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(form);
      expect(lines[0]).toContain('not its store');
    }
  });
  it('gives Workers the dev script instead of the socket development entry', () => {
    const text = RULE_BLOCKS.find((r) => r.id === 'full-stack-workers')!.text;
    expect(text).toContain('dev script');
    expect(text).toContain('wrangler dev');
    expect(text).not.toContain('start:dev');
  });
  it('matches both full-stack rules to the template', () => {
    for (const id of ['full-stack', 'full-stack-workers']) {
      const text = RULE_BLOCKS.find((entry) => entry.id === id)!.text;
      expect(text).toContain(
        'Route middleware (`export const middleware = [requireUser]`) guards pages and actions for sign-in',
      );
      expect(text).toContain(
        "`pagePolicies` map a route id to `{ middleware: [...], on: 'action' }` — kernel middleware `(ctx, next)` for kernel-level guards (rate limits, uploads) on one operation",
      );
      expect(text).toContain(
        'The module’s `Map` is a sample store a repository replaces; no other module-level caches',
      );
    }
  });
  it('states the absent-key default and empty-value fallback in the config rule', () => {
    const text = RULE_BLOCKS.find((rule) => rule.id === 'config')!.text;
    expect(text).toContain('`config.get(k, { default })` absent only');
    expect(text).toContain('`config.get(k) || v` blank strings');
  });
  it('gives Workers the generated server test harness after the Deno rule', () => {
    const index = RULE_BLOCKS.findIndex((rule) => rule.id === 'workers-tests');
    expect(RULE_BLOCKS[index - 1]!.id).toBe('deno-tests');
    expect(RULE_BLOCKS[index]!.packages).toEqual(['testing']);
    expect(RULE_BLOCKS[index]!.text).toBe(
      'Tests: node:test, node:assert under `tsx --test`; `startTestServer()` from `test/support/server.ts`, `fetch(server.baseUrl + path)`; `await server.stop()` in finally.',
    );
  });
  it('tells agents to add a listed package rather than hand-write it, only while one is listed', () => {
    const rule = RULE_BLOCKS.find((r) => r.id === 'add-first')!;
    expect(rule.text).toContain('Never hand-write what a package under Not installed provides');
    expect(rule.text).toContain('setu add it');
    const everything = new Set([...ADDABLE.values()].map((p) => p.pkg));
    expect(rule.applies(agentFacts({ installed: everything }))).toBe(false);
    expect(rule.applies(agentFacts({ installed: new Set(['common']) }))).toBe(true);
  });
  it('checks identifiers against common and each rule’s required packages and compiles its snippets', async () => {
    const packages = [...new Set(['common', ...RULE_BLOCKS.flatMap((r) => r.packages)])].map(
      (p) => `packages/${p}`,
    );
    const inventory = await exportedIdentifiers(packages);
    for (const rule of RULE_BLOCKS) {
      const allowed = new Set(
        ['common', ...rule.packages].flatMap((pkg) => [...inventory.get(`packages/${pkg}`)!]),
      );
      // The Workers rule names a generated project helper, not a package export;
      // the socket test rules name the app-owned `createTestApplication`.
      if (rule.id === 'workers-tests') allowed.add('startTestServer');
      // The other module's token constant, whatever that module is called.
      if (rule.id === 'cross-module-full-stack') allowed.add('OTHER');
      if (rule.id === 'node-tests' || rule.id === 'bun-tests' || rule.id === 'deno-tests')
        allowed.add('createTestApplication');
      expect(identifierProblems(rule.text, allowed), rule.id).toEqual([]);
      expect(await checkFences(rule.id, rule.text, '.tmp/agent-rule-fences')).toBe(0);
    }
  });
  it('checks correction identifiers against common and each pair’s required packages', async () => {
    // The same export check the rules get; the right side's calls are compiled
    // against the real packages by test/brief-fence-compiler.test.ts (tooling).
    const packages = [...new Set(['common', ...CORRECTIONS.flatMap((c) => c.packages)])].map(
      (p) => `packages/${p}`,
    );
    const inventory = await exportedIdentifiers(packages);
    for (const entry of CORRECTIONS) {
      const allowed = new Set(
        ['common', ...entry.packages].flatMap((pkg) => [...inventory.get(`packages/${pkg}`)!]),
      );
      expect(
        identifierProblems(`- Wrong: ${entry.wrong}. Right: \`${entry.right}\``, allowed),
        entry.id,
      ).toEqual([]);
    }
  });
  it('keys the rate-limit recipe by a route id and a session keyGenerator', () => {
    // A pagePolicies key must be a route id, and the template's sign-in sets
    // no principal, so the limiter needs a keyGenerator that reads the
    // session's userEmail instead of sharing one limit by client address.
    const rateLimits = CORRECTIONS.filter((entry) => entry.id === 'rate-limit');
    expect(rateLimits).toHaveLength(3);
    for (const entry of rateLimits) {
      expect(entry.right).toContain('keyGenerator');
      expect(entry.right).toContain("get<string>('userEmail')");
      expect(entry.right).toContain('defaultRateLimitKey(ctx)');
    }
    expect(rateLimits.find((entry) => entry.right.includes('pagePolicies'))!.right).toContain(
      "'routes/_app/invite._index'",
    );
    const upload = CORRECTIONS.find(
      (entry) => entry.id === 'upload' && entry.right.includes('pagePolicies'),
    )!;
    expect(upload.right).toContain("'routes/_app/upload._index'");
  });
  it('tells a functional project to read the validated value from the same validator instance', () => {
    // Each validateBody(S) call makes a new instance whose value(ctx) throws unless
    // that instance ran; "read validateBody(S).value(ctx)" invites a second call.
    const functional = RULE_BLOCKS.find((rule) => rule.id === 'functional-validation')!.text;
    expect(functional).toContain('const body = validateBody(S)');
    expect(functional).toContain('body.value(ctx)');
    expect(functional).not.toContain('validateBody(S).value(ctx)');
  });
});
