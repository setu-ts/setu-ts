/**
 * Every correction pair's right side compiles against the real
 * `@setu-ts/*` packages, and the brief ships exactly the code that compiled.
 *
 * Each code-form `right` is wrapped in a minimal prelude — imports from the
 * real packages plus `declare`d app names (`TOKEN`) — and compiled through the
 * shared fence engine (`test/fixtures/snippets/fence-engine.ts`). The engine's
 * own fragment prelude supplies `ctx` and `handler` where the right references
 * them. A controlled break (the same right with one option misspelled) must
 * fail in the same test, proving the gate discriminates. Command-form rights
 * (`setu add cache`) carry no code and are skipped.
 *
 * @module
 */

import { mkdir, writeFile } from 'node:fs/promises';
import type { Worker } from 'node:worker_threads';
import { afterAll, describe, expect, it } from 'vitest';
import { CORRECTIONS } from '../packages/cli/src/agents/corrections.ts';
import { renderBrief } from '../packages/cli/src/agents/render.ts';
import { agentFacts } from '../packages/cli/test/fixtures/agent-facts.ts';
import { assembleSource, classify, compileFence } from './fixtures/snippets/fence-engine.ts';
import type { Fence } from './fixtures/snippets/fence-engine.ts';

const SCRATCH = '.tmp/brief-correction-fences';

/** A right that names an install command instead of code; nothing to compile. */
const COMMAND_RIGHT = /^setu add [a-z-]+$/;

/**
 * The minimal prelude and the controlled break for each CORRECTIONS entry, in
 * order. The test asserts the ids align, so a new entry cannot slip past
 * unchecked.
 */
const HEADERS: readonly {
  readonly id: string;
  readonly prelude: string;
  /** What a right that is a member of an options object stands in. */
  readonly around?: readonly [before: string, after: string];
  readonly misspelling: readonly [from: string, to: string];
}[] = [
  {
    id: 'rate-limit',
    prelude:
      "import { defaultRateLimitKey, rateLimitMiddleware } from '@setu-ts/auth-plugin';\n" +
      "import type { ReactRouterPluginOptions } from '@setu-ts/react-router-plugin';",
    around: [
      "const options: { reactRouter: Pick<ReactRouterPluginOptions, 'pagePolicies'> } = { ",
      ' };',
    ],
    misspelling: ['windowMs', 'windowMss'],
  },
  {
    id: 'rate-limit',
    prelude:
      "import { rateLimitMiddleware } from '@setu-ts/auth-plugin';\n" +
      "import type { RouteDefinition } from '@setu-ts/common';",
    misspelling: ['windowMs', 'windowMss'],
  },
  {
    id: 'rate-limit',
    prelude:
      "import { rateLimitMiddleware } from '@setu-ts/auth-plugin';\n" +
      "import { DurableObjectRateLimitStore } from '@setu-ts/cloudflare-plugin';\n" +
      "import type { IRuntimeServices, RouteDefinition } from '@setu-ts/common';\n" +
      'declare const env: { readonly RATE_LIMITS: unknown };\n' +
      'declare const runtime: IRuntimeServices;',
    misspelling: ['namespace', 'namespacee'],
  },
  {
    id: 'upload',
    prelude:
      "import { createUploadMiddleware } from '@setu-ts/storage-plugin';\n" +
      "import type { ReactRouterPluginOptions } from '@setu-ts/react-router-plugin';",
    around: [
      "const options: { reactRouter: Pick<ReactRouterPluginOptions, 'pagePolicies'> } = { ",
      ' };',
    ],
    misspelling: ['maxSize', 'maxSizee'],
  },
  {
    id: 'upload',
    prelude:
      "import { createUploadMiddleware } from '@setu-ts/storage-plugin';\n" +
      "import type { RouteDefinition } from '@setu-ts/common';",
    misspelling: ['maxSize', 'maxSizee'],
  },
  {
    id: 'module-cache',
    prelude:
      "import { CAPABILITIES } from '@setu-ts/common';\n" +
      "import type { ICacheStore } from '@setu-ts/common';",
    misspelling: ['CAPABILITIES.CACHE', 'CAPABILITIES.CACHEE'],
  },
  {
    id: 'module-cache',
    prelude: '',
    misspelling: ['setu add cache', 'setu add cachee'],
  },
  {
    id: 'module-cache',
    prelude:
      "import { CloudflarePlugin } from '@setu-ts/cloudflare-plugin';\n" +
      "import type { CloudflarePluginOptions } from '@setu-ts/cloudflare-plugin';\n" +
      "declare const env: CloudflarePluginOptions['env'];",
    misspelling: ['binding', 'bindingg'],
  },
  {
    id: 'own-api',
    prelude:
      "import { getService } from '@setu-ts/react-router-plugin';\n" +
      "import type { RouterLoadContext } from '@setu-ts/react-router-plugin';\n" +
      "import type { ServiceToken } from '@setu-ts/common';\n" +
      'declare const TOKEN: ServiceToken<{ invite(): Promise<{ ok: boolean }> }>;',
    misspelling: ['getService', 'getServicee'],
  },
];

/** Every placement variant applies in at least one of these fixtures. */
const FIXTURES = [
  agentFacts({
    installed: new Set([
      'common',
      'runtime',
      'react-router-plugin',
      'session-plugin',
      'auth-plugin',
      'storage-plugin',
      'cache-plugin',
    ]),
  }),
  agentFacts({
    installed: new Set(['common', 'runtime', 'auth-plugin', 'storage-plugin', 'cache-plugin']),
  }),
  agentFacts(),
  agentFacts({
    runtime: 'cloudflare-workers',
    installed: new Set(['common', 'runtime', 'auth-plugin', 'cloudflare-plugin']),
  }),
];

describe('brief correction compiler', () => {
  // One compiler worker for the whole inventory, as in the agent-card gate.
  const compiler: { worker?: Worker } = {};
  afterAll(async () => {
    await compiler.worker?.terminate();
  });

  it('compiles every code right and rejects the same right with a misspelled option', async () => {
    await mkdir(SCRATCH, { recursive: true });
    expect(HEADERS.map((header) => header.id)).toEqual(CORRECTIONS.map((entry) => entry.id));
    let compiled = 0;
    let skipped = 0;
    for (const [index, entry] of CORRECTIONS.entries()) {
      const header = HEADERS[index]!;
      if (COMMAND_RIGHT.test(entry.right)) {
        skipped++;
        continue;
      }
      const [before, after] = header.around ?? ['', ''];
      const codeOf = (right: string): string => `${header.prelude}\n${before}${right}${after}`;
      const fence: Fence = {
        guide: 'brief-corrections',
        index,
        line: 1,
        heading: '## Corrections',
        lang: 'ts',
        code: codeOf(entry.right),
      };
      const classified = classify(fence);
      expect(['compile-complete', 'compile-fragment'], entry.id).toContain(classified.kind);
      const file = `${SCRATCH}/${entry.id}-${index}.ts`;
      await writeFile(file, assembleSource(fence, classified));
      const positive = await compileFence(file, compiler);
      expect(positive.stderr, entry.id).toBe('');
      expect(positive.code, entry.id).toBe(0);

      const [from, to] = header.misspelling;
      const broken = entry.right.replace(from, to);
      expect(broken, entry.id).not.toBe(entry.right);
      const brokenFence: Fence = { ...fence, code: codeOf(broken) };
      const brokenFile = `${SCRATCH}/${entry.id}-${index}-broken.ts`;
      await writeFile(brokenFile, assembleSource(brokenFence, classify(brokenFence)));
      const negative = await compileFence(brokenFile, compiler);
      expect(negative.code, `${entry.id} controlled break`).not.toBe(0);
      // The compiler names the misspelled identifier, not the whole expression
      // (`CACHEE`, not `CAPABILITIES.CACHEE`).
      expect(negative.stderr, `${entry.id} controlled break`).toContain(to.split('.').at(-1)!);
      compiled++;
    }
    expect(compiled).toBe(8);
    expect(skipped).toBe(1);
  });

  it('ships every applying right verbatim, and only where it applies', () => {
    const briefs = FIXTURES.map((facts) => renderBrief(facts));
    const shipped = new Set<string>();
    for (const entry of CORRECTIONS) {
      const line = `- Wrong: ${entry.wrong}. Right: \`${entry.right}\``;
      for (const [index, facts] of FIXTURES.entries()) {
        if (entry.applies(facts)) {
          expect(briefs[index], `${entry.id} in fixture ${index}`).toContain(line);
          shipped.add(entry.right);
        } else {
          expect(briefs[index], `${entry.id} in fixture ${index}`).not.toContain(entry.right);
        }
      }
    }
    // The compiled set and the shipped set are one: every right, code or
    // command, appears verbatim in at least one fixture's brief.
    for (const entry of CORRECTIONS) expect(shipped.has(entry.right), entry.id).toBe(true);
  });
});
