/** Source-derived invariants for curated M38 guide contracts. @module */

import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import { contractsMatch } from './fixtures/contract-ast.ts';
import { GUIDES } from './fixtures/snippets/fence-engine.ts';

function documentedInterface(markdown: string, name: string): string {
  const section = markdown.slice(markdown.indexOf(`### ${name}`));
  const fence = section.match(/```typescript\s*\n([\s\S]*?)```/);
  if (fence?.[1] === undefined) throw new Error(`Missing documented ${name}`);
  return fence[1];
}

/** The generated Node entry's own bound on its last log lines, which two guides show in full. */
const GENERATED_FLUSH_WAIT =
  /^ {4}new Promise<void>\(\(resolve\) => setTimeout\(resolve, 2_000\)\),$/;

describe('curated guide source-derived contracts', () => {
  it('documents IRequest exactly, including readonly and mutable members', async () => {
    const source = await readFile('packages/common/src/http.ts', 'utf8');
    const guide = await readFile('docs/programmatic-api.md', 'utf8');
    const documented = documentedInterface(guide, 'IRequest');
    expect(await contractsMatch(source, documented, 'IRequest', 'request-exact')).toBe(true);
    for (const [name, mutation] of [
      ['extra', documented.replace(/\n}/, '\n  extra(): void;\n}')],
      ['missing', documented.replace(/\s+bytes\(\): Promise<Uint8Array>;/, '')],
      ['signature', documented.replace('Promise<Uint8Array>', 'Promise<string>')],
      ['optional', documented.replace('signal?: AbortSignal', 'signal: AbortSignal')],
      ['readonly', documented.replace('readonly method:', 'method:')],
      ['duplicate', documented.replace(/\n}/, '\n  text(): Promise<string>;\n}')],
      ['malformed', documented.replace('json<T = unknown>()', 'json<T = unknown>(')],
    ] as const) {
      const matches = await contractsMatch(source, mutation, 'IRequest', `request-${name}`);
      expect(matches).toBe(false);
    }
  });

  it('documents IRuntimeServices exactly through the TypeScript AST', async () => {
    const source = await readFile('packages/common/src/runtime.ts', 'utf8');
    const guide = await readFile('docs/programmatic-api.md', 'utf8');
    const documented = documentedInterface(guide, 'IRuntimeServices');
    expect(await contractsMatch(source, documented, 'IRuntimeServices', 'runtime-exact')).toBe(
      true,
    );
    for (const [name, mutation] of [
      ['extra', documented.replace(/\n}/, '\n  extra(): void;\n}')],
      ['missing', documented.replace(/\s+platform\(\): RuntimePlatform;/, '')],
      ['signature', documented.replace('hrtime(): number', 'hrtime(): string')],
      ['optional', documented.replace('readonly dns?:', 'readonly dns:')],
      ['readonly', documented.replace('readonly fs?', 'fs?')],
      [
        'multiline',
        documented.replace(
          'setTimeout(fn: () => void, ms: number): TimerHandle;',
          'setTimeout(\n    fn: () => void,\n    ms: number,\n  ): TimerHandle;',
        ),
      ],
      ['duplicate', documented.replace(/\n}/, '\n  now(): number;\n}')],
      ['malformed', documented.replace('platform():', 'platform(:')],
    ] as const) {
      const matches = await contractsMatch(source, mutation, 'IRuntimeServices', `runtime-${name}`);
      expect(matches).toBe(name === 'multiline');
    }
    const reordered = documented.replace(
      / {2}platform\(\): RuntimePlatform;\n {2}version\(\): string;/,
      '  version(): string;\n  platform(): RuntimePlatform;',
    );
    expect(await contractsMatch(source, reordered, 'IRuntimeServices', 'runtime-reordered')).toBe(
      true,
    );
  });

  it('uses CAPABILITIES for every first-party token literal', async () => {
    const standard = new Set<string>(Object.values(CAPABILITIES));
    const findings: string[] = [];
    for (const guide of GUIDES) {
      const text = await readFile(guide, 'utf8');
      for (const [index, line] of text.split('\n').entries()) {
        for (const match of line.matchAll(/['"]([^'"]+)['"]/g)) {
          const prefix = line.slice(0, match.index);
          if (
            standard.has(match[1] as string) &&
            /(?:services\.(?:get|has|register|getAll|unregister|registerFactory)(?:<[^>]+>)?\(|@Inject\(|(?:dependencies|optionalDependencies|provides|consumes)\s*:\s*\[[^\]]*)$/.test(
              prefix,
            )
          ) {
            findings.push(`${guide}:${index + 1}`);
          }
        }
      }
    }
    expect(findings).toEqual([]);
  });

  it('keeps copyable guides free of ambient runtime APIs', async () => {
    const findings: string[] = [];
    for (const guide of GUIDES) {
      const text = await readFile(guide, 'utf8');
      for (const [index, line] of text.split('\n').entries()) {
        const code = line.replace(/\/\/.*$/, '');
        if (
          /\b(?:process\.env|Deno\.|Bun\.|Date\.now\()/.test(code) ||
          (/new Promise[^\n]*\bsetTimeout\(/.test(code) && !GENERATED_FLUSH_WAIT.test(code))
        ) {
          findings.push(`${guide}:${index + 1}:${line.trim()}`);
        }
      }
    }
    expect(findings).toEqual([]);
  });

  it('pins the source shutdown phase order in the guide', async () => {
    const source = await readFile('packages/kernel/src/application/application.ts', 'utf8');
    const guide = (await readFile('docs/programmatic-api.md', 'utf8')).replace(/\s+/g, ' ');
    const sequence = [
      'runStopping()',
      'this.#stopping = true',
      'await this.#drainRequests(',
      'adapter.close(handle, { graceMs }).then(',
      'runShutdown()',
      'runClose()',
      'await closePromise',
    ];
    let cursor = 0;
    for (const marker of sequence) {
      cursor = source.indexOf(marker, cursor);
      expect(cursor).toBeGreaterThan(-1);
      cursor += marker.length;
    }
    expect(guide).toContain('stopping hooks while requests are still accepted');
    expect(guide).toContain('the server close starts');
    expect(guide).toContain('shutdown hooks (LIFO) and close hooks (LIFO)');
    expect(guide).toContain('`stop()` waits for the server to finish closing');
  });

  it('no guide configures the removed Problem Details format', async () => {
    const retired = ['rfc7807'];

    // A configuration position: `format: '<alias>'` or `errorFormat: '<alias>'`.
    const configured = (markdown: string, alias: string): boolean =>
      new RegExp(`\\b(?:error)?[Ff]ormat:\\s*['"]${alias}['"]`).test(markdown);

    const offenders: string[] = [];
    for (const guide of [...GUIDES, 'docs/plugins.md']) {
      const markdown = await readFile(guide, 'utf8');
      for (const alias of retired) {
        if (configured(markdown, alias)) offenders.push(`${guide} → '${alias}'`);
      }
    }
    expect(offenders).toEqual([]);

    // Prove the detector discriminates: it must fire on the exact shape the
    // guides used to carry, and stay silent on the replacement.
    expect(
      configured("app.register(ValidationPlugin({ errorFormat: 'rfc7807' }));", 'rfc7807'),
    ).toBe(true);
    expect(configured("errorHandler({ format: 'rfc7807', logErrors: true })", 'rfc7807')).toBe(
      true,
    );
    expect(configured("errorHandler({ format: 'rfc9457' })", 'rfc7807')).toBe(false);
    // Prose naming the alias while explaining its removal is allowed.
    expect(configured("the `'rfc7807'` format has been removed", 'rfc7807')).toBe(false);
  });
});
