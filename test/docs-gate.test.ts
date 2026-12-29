/**
 * Pins the documentation gate: that its checks actually discriminate, and that
 * CI runs it.
 *
 * The defect that motivated the gate — a runaway code fence in `PUBLIC_API.md`
 * that rendered two-thirds of the file as source — passed `deno fmt`, `lint`,
 * `check`, `test`, and both publish gates. A checker nothing runs would be the
 * same failure one level up, so the wiring is asserted here rather than
 * assumed (the `apps-gate.test.ts` precedent, where three deepened Redis tests
 * guarded on an environment variable no workflow set).
 *
 * @module
 */

import { run as runProcess } from './../scripts/lib/run.ts';
import { readFile, readdir, stat, writeFile, rm, mkdir } from 'node:fs/promises';
import { readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { tempDir } from './node-helpers.ts';

import {
  anchorFor,
  buildGeneratedApiPages,
  checkAppsReadmeCoverage,
  checkDocument,
  findSectionsAboveInstallation,
  checkExamplesCoverage,
  checkInstallVersions,
  checkLocalLinks,
  checkPackageCatalog,
  checkReadmeApiLink,
  checkRequiredGuides,
  checkVersionClaims,
  collectMarkdown,
  findInternalCodes,
  findLongChangelogEntries,
  findLongUpgradeSteps,
  findUnlabelledUpgradeSteps,
  findMalformedTableRows,
  findSwallowedHeadings,
  isInternalCodeCheckedPath,
  POST_ALPHA_MINOR_LINES,
  postAlphaLineArm,
  publicApiAnchors,
  readCodeSpan,
  countCells,
  scanFences,
  splitTableCells,
} from '../scripts/check-docs.ts';
import type { MalformedRowReason } from '../scripts/check-docs.ts';
import { collectApiEntrypoints } from '../scripts/generate-api-docs.ts';
import { PUBLISHED_PACKAGES } from '../scripts/release-packages.ts';
import {
  buildKindIndex,
  diffExportsTable,
  kindLabel,
  parseExportsTable,
  renderExportsTable,
  symbolsForFile,
} from '../scripts/package-exports.ts';
import { PACKAGE_METADATA } from '../scripts/jsr-metadata.ts';

describe('documentation gate — code span and table cell readers', () => {
  it('closes a span with a run of exactly its opening length', () => {
    expect(readCodeSpan('a `b` c', 2)).toEqual({ inner: 'b', next: 5 });
    // A double-backtick span holds a single backtick without closing.
    expect(readCodeSpan('a ``b`c`` d', 2)).toEqual({ inner: 'b`c', next: 9 });
    expect(readCodeSpan('a `open b', 2)).toBeNull();
  });

  it('counts cells the way a row is meant to read', () => {
    expect(countCells('| a | b | c |')).toBe(3);
    // A code span is opaque, and an escaped pipe is the cell's own pipe.
    expect(countCells('| a `b | c` | d |')).toBe(2);
    expect(countCells('| a \\| b | c |')).toBe(2);
    // An unterminated span runs to the end of the row.
    expect(countCells('| unterminated `span | x')).toBe(1);
    expect(countCells('no pipes')).toBe(1);
  });

  it('splits cells on the same escapes it counts', () => {
    // Escapes: `\``, `\\|`, `\|`, a span holding `\|`, an unterminated span.
    const rows = [
      '| a \\`b | c | d |',
      '| a \\\\| b | c |',
      '| escaped \\| pipe only | y | z |',
      '| one `span \\| with pipe` two | three |',
      '| unterminated `span | x |',
    ];
    // countCells is splitTableCells' length; pin the counts so a change to
    // either reader shows here.
    expect(rows.map((row) => countCells(row))).toEqual([3, 3, 3, 2, 1]);
    // An escaped backtick is literal and opens no span; an escaped backslash
    // escapes itself and the pipe after it splits; an escaped pipe is the
    // cell's own pipe, unescaped in the cell.
    expect(splitTableCells('| a \\`b | c | d |')).toEqual(['a \\`b', 'c', 'd']);
    expect(splitTableCells('| a \\\\| b | c |')).toEqual(['a \\\\', 'b', 'c']);
    expect(splitTableCells('| escaped \\| pipe only | y | z |')).toEqual([
      'escaped | pipe only',
      'y',
      'z',
    ]);
    expect(splitTableCells('| one `span \\| with pipe` two | three |')).toEqual([
      'one `span | with pipe` two',
      'three',
    ]);
    expect(splitTableCells('| unterminated `span | x |')).toEqual(['unterminated `span | x']);
  });
});

describe('documentation gate — fence scanning', () => {
  it('does not treat a longer fence as closed by a shorter one', () => {
    // The exact shape of the real defect: ```` opened, ``` cannot close it.
    const lines = ['````typescript', 'code', '```', '', '## Swallowed', 'text'];
    const { unclosedAt, fenced } = scanFences(lines);

    expect(unclosedAt).toBe(1);
    // The heading is inside the runaway block, so it is not a heading.
    expect(fenced[4]).toBe(true);
  });

  it('closes a fence with an equal or longer delimiter of the same character', () => {
    expect(scanFences(['```ts', 'code', '```']).unclosedAt).toBeNull();
    expect(scanFences(['```ts', 'code', '````']).unclosedAt).toBeNull();
    // A tilde fence is not closed by backticks.
    expect(scanFences(['~~~ts', 'code', '```']).unclosedAt).toBe(1);
  });

  it('ignores a delimiter that carries an info string when closing', () => {
    // Line 3 opens a nested-looking fence rather than closing; the block runs on.
    expect(scanFences(['```ts', 'code', '```ts', 'more']).unclosedAt).toBe(1);
  });
});

describe('documentation gate — swallowed headings', () => {
  it('flags a code block whose language cannot have # comments', () => {
    const lines = ['```typescript', 'const a = 1;', '## One', '## Two', '```'];
    const { blocks } = scanFences(lines);
    const suspects = findSwallowedHeadings(lines, blocks);

    expect(suspects.length).toBe(1);
    expect(suspects[0]?.headings).toEqual(['One', 'Two']);
  });

  it('does not flag languages where # is an ordinary comment', () => {
    for (const lang of ['bash', 'sh', 'yaml', 'toml', 'python', 'markdown']) {
      const lines = [`\`\`\`${lang}`, '## One', '## Two', '```'];
      const { blocks } = scanFences(lines);
      expect(findSwallowedHeadings(lines, blocks).length).toBe(0);
    }
  });

  it('tolerates a single stray heading-like line', () => {
    const lines = ['```json', '{ "a": 1 }', '## Only one', '```'];
    const { blocks } = scanFences(lines);
    expect(findSwallowedHeadings(lines, blocks).length).toBe(0);
  });
});

describe('documentation gate — malformed table rows', () => {
  /**
   * Asserts the reasons a document body yields, in document order.
   *
   * `expected` is typed as the exported union, which is what makes a mistyped
   * reason a COMPILE error. Passing the same literal to `toEqual` would not:
   * that parameter is `unknown`, so `'unescaped-pipeXX'` type-checks cleanly
   * and then simply never matches — an assertion that can only fail for the
   * wrong reason. Probed both ways rather than assumed; the first version of
   * this helper RETURNED the union instead of accepting it, and caught nothing.
   */
  function expectReasons(source: string, expected: readonly MalformedRowReason[]): void {
    const lines = source.split('\n');
    const { fenced } = scanFences(lines);
    const actual = findMalformedTableRows(lines, fenced).map((row) => row.reason);
    expect(actual).toEqual(expected);
  }

  it('catches a raw pipe inside a code span — the root cause, before fmt hides it', () => {
    // `PUBLIC_API.md`'s `RenderDecorator` row was written this way. A pipe ends
    // the cell even inside backticks, so the cell splits and GFM drops whatever
    // runs past the header's width.
    expectReasons(
      ['| Export | Purpose |', '| ------ | ------- |', '| `Foo`  | `P | HandlerResult` |'].join(
        '\n',
      ),
      ['unescaped-pipe'],
    );
  });

  it('catches a span that never closes — the same defect after the fact', () => {
    // What the static-plugin README carried: `'/`'` renders a span holding `'/`
    // plus a stray quote and a dangling backtick.
    expectReasons(
      ['| Option      | Default |', '| ----------- | ------- |', "| `urlPrefix` | `'/`'`  |"].join(
        '\n',
      ),
      ['unterminated-span'],
    );
  });

  it('reports at most one reason per row, in document order', () => {
    expectReasons(['| A | B |', '| - | - |', "| `x` | `'/`'` |", '| `y` | `P | Q` |'].join('\n'), [
      'unterminated-span',
      'unescaped-pipe',
    ]);
  });

  it('accepts a pipe that IS escaped, which is the whole remedy', () => {
    expectReasons(
      [
        '| Option | Type |',
        '| ------ | ---- |',
        '| `a`    | `string \\| ((p: string) => string)` |',
      ].join('\n'),
      [],
    );
  });

  it('accepts a double-backtick span holding a literal backtick', () => {
    // Counting backticks is the obvious implementation and it is UNSOUND: this
    // row has five, and a counting check calls it unterminated. Matching the
    // opening run's length is what makes it parse.
    expectReasons(
      [
        '| Syntax  | Meaning           |',
        '| ------- | ----------------- |',
        '| `` ` `` | a literal backtick |',
      ].join('\n'),
      [],
    );
  });

  it('accepts a backslash-escaped backtick', () => {
    expectReasons(
      [
        '| Syntax | Meaning            |',
        '| ------ | ------------------ |',
        '| \\`     | a literal backtick |',
      ].join('\n'),
      [],
    );
  });

  it('ignores a pipe outside any code span', () => {
    expectReasons(
      ['| A       | B     |', '| ------- | ----- |', '| a \\| b  | plain |'].join('\n'),
      [],
    );
  });

  it('ignores a wrapped prose line that merely begins with a pipe', () => {
    // `deno fmt` wraps a long paragraph mid-line, so an inline union type can
    // leave a `|` at the start of a continuation line. `CHANGELOG.md`'s
    // `SseMessage.data` entry is exactly this. Requiring a delimiter row is what
    // keeps it out — without that requirement this is a day-one false positive
    // on correct prose, which is why the case is pinned here rather than left to
    // the corpus, where a later edit could remove the only live instance.
    expectReasons(
      [
        '- **`SseMessage.data` accepts any JSON-serializable value**:',
        '  `string | number | boolean',
        '  | null | readonly unknown[] | Record<string, unknown>`. The encoder',
        '  already handled all of them.',
      ].join('\n'),
      [],
    );
  });

  it('ignores a broken row inside a fenced block', () => {
    expectReasons(
      ['```markdown', "| `urlPrefix` | `'/`'` |", '| ----------- | ------ |', '```'].join('\n'),
      [],
    );
  });

  it('ignores a pipe-leading run with no delimiter row', () => {
    expectReasons(['| not a table `x', '| still not one'].join('\n'), []);
  });

  it('ignores a header whose delimiter does not match it in width', () => {
    // GFM refuses the whole block when the header and delimiter disagree on
    // cell count, so this renders as a paragraph and there is no table to
    // report against. Scanning for a delimiter anywhere in the run flagged the
    // open span here and would have blocked CI on correct prose.
    expectReasons(['| A | `B', '| --- |'].join('\n'), []);
  });

  it('ignores a delimiter that does not immediately follow its header', () => {
    // The pair is `| bar` over `| --- |`; the line above it is a paragraph GFM
    // never folds into the table, so its open span is not this gate's business.
    expectReasons(['| foo `a', '| bar', '| --- |'].join('\n'), []);
  });

  it('keeps a prose line out of the table it happens to precede', () => {
    // The scan starts at the pair, so only the data row is reported — the
    // stray line above the header is prose and carries its own open span.
    expectReasons(
      ['| a stray `prose pipe line', '| A | B |', '| --- | --- |', '| x | `a|b` |'].join('\n'),
      ['unescaped-pipe'],
    );
  });

  it('counts an escaped pipe in a header as the cell content it is', () => {
    // The escape is what makes this header two cells rather than three, so a
    // count that ignored it would mismatch the delimiter and dismiss the whole
    // table — taking the genuine defect on the data row with it.
    expectReasons(['| A \\| B | C |', '| --- | --- |', '| x | `p|q` |'].join('\n'), [
      'unescaped-pipe',
    ]);
  });

  it('reports a header whose own span holds a raw pipe', () => {
    // The row most worth reporting, and the one a naive width fix would lose:
    // the raw pipe inflates the RENDERED count to 4 against a 3-cell delimiter,
    // so comparing rendered widths would dismiss the block as "not a table".
    // `countCells` reads spans as opaque, giving the intended 3, which matches.
    expectReasons(['| A | `x|y` | C |', '| --- | --- | --- |'].join('\n'), ['unescaped-pipe']);
  });

  it('reports the row through checkDocument, with a remedy in the message', () => {
    const findings = checkDocument(
      'sample.md',
      ['| Export | Purpose |', '| ------ | ------- |', '| `Foo`  | `P | Q` |'].join('\n'),
    );

    expect(findings.length).toBe(1);
    expect(findings[0]?.line).toBe(3);
    expect(findings[0]?.message).toContain('inside a code span');
    // The remedy, not just the diagnosis.
    expect(findings[0]?.message).toContain('\\|');
  });
});

describe('documentation gate — anchors', () => {
  it('derives a renderer anchor from heading text', () => {
    expect(anchorFor('API Reference: @setu-ts/common')).toBe('api-reference-setu-tscommon');
    expect(anchorFor('createApplication()')).toBe('createapplication');
    expect(anchorFor('Feature Flags')).toBe('feature-flags');
  });

  it('reports a link that matches no heading', () => {
    const findings = checkDocument('t.md', '# T\n\n## A\n\nSee [B](#nope).\n');
    expect(findings.length).toBe(1);
    expect(findings[0]?.message).toContain('matches no heading');
  });

  it('accepts a link to a heading that exists', () => {
    expect(checkDocument('t.md', '# T\n\n## A\n\nSee [A](#a).\n').length).toBe(0);
  });

  it('ignores headings and links inside code fences', () => {
    const source = '# T\n\n```typescript\n// [X](#nowhere)\n```\n';
    expect(checkDocument('t.md', source).length).toBe(0);
  });

  it('disambiguates repeated headings the way a renderer does', () => {
    const source = '# T\n\n## Dup\n\n## Dup\n\n[first](#dup) [second](#dup-1)\n';
    expect(checkDocument('t.md', source).length).toBe(0);
  });
});

describe('documentation gate — table of contents', () => {
  it('reports a section with no contents entry', () => {
    const source = '# T\n\n## Table of Contents\n\n1. [A](#a)\n\n## A\n\n## B\n';
    const findings = checkDocument('t.md', source);

    expect(findings.length).toBe(1);
    expect(findings[0]?.message).toContain('"B" has no Table of Contents entry');
  });

  it('does not require a contents entry in a file with no contents section', () => {
    expect(checkDocument('t.md', '# T\n\n## A\n\n## B\n').length).toBe(0);
  });
});

describe('documentation gate — internal planning codes', () => {
  /**
   * A published document is read by people who never saw the planning tree,
   * so a code it names is a reference they cannot follow. Every family the
   * rule knows is reported with the text it matched, in prose, in a heading
   * and in a table row alike. The titles here carry no code deliberately.
   */
  it.each([
    ['M44', 'M44'],
    ['M16b', 'M16b'],
    ['M111e2', 'M111e2'],
    ['M98f', 'M98f'],
    ['M99', 'M99'],
    ['M100', 'M100'],
    ['M199', 'M199'],
    ['Milestone 4', 'Milestone 4'],
    ['Milestone 44', 'Milestone 44'],
    ['Milestone 16b', 'Milestone 16b'],
    ['milestones 111e', 'milestones 111e'],
    ['V9-50', 'V9-50'],
    ['V13-226', 'V13-226'],
    ['X3-7', 'X3-7'],
    ['X51-1', 'X51-1'],
    ['X100-2', 'X100-2'],
    ['X95b-1', 'X95b-1'],
    ['the M44 cluster support', 'M44'],
    ['the M100 cluster support', 'M100'],
    ['|https://example.com|M44|', 'M44'],
    ['`M44`', 'M44'],
    ['**M44**', 'M44'],
    ['pre-M70a', 'M70a'],
    ['[M44](https://example.com)', 'M44'],
    ['H-70c-4', 'H-70c-4'],
  ])('reports a refused code in prose, a heading and a table', (text, code) => {
    expect(findInternalCodes('docs/guide.md', [text])).toEqual([{ line: 1, code }]);
    expect(findInternalCodes('docs/guide.md', [`## Notes on ${text}`])).toEqual([
      { line: 1, code },
    ]);
    expect(
      findInternalCodes('docs/guide.md', [
        '| Area | Ref |',
        '| --- | --- |',
        `| router | ${text} |`,
      ]),
    ).toEqual([{ line: 3, code }]);
  });

  /**
   * The accepted table is every shape the rule must leave alone: a shorter or
   * longer number, a version, an engine name, a header, a hash and protocol
   * family, a Prisma code, an RFC, a lower-case anchor, a code inside a
   * longer word, and anything sitting inside a URL or a link target.
   */
  it.each([
    'M4',
    'M4 Pro',
    'M365',
    'M1234',
    'milestone 2 of your project',
    'X509-based',
    'version 0.14.0 shipped it',
    'the v8 engine',
    'X25519',
    'X509',
    'X-Request-Id',
    'XX000',
    'HTTP-404',
    'SHA-256',
    'P2002',
    'RFC 9457',
    '#queue-m98f',
    '[anchor link](#queue-m98f)',
    'ITEM12',
    'M44x7z',
    'https://example.com/docs/M44',
    '[guide](https://setu-ts.dev/docs/M44)',
    '[guide]: ./M44.md',
    '<a href="#M44">guide</a>',
    '<path d="M12 2L2 7" />',
    'a Cortex-M33 board',
    'a Tesla M60 card',
    '| MongoDB Atlas | M10 |',
    'an M10 cluster',
    'GitHub milestone 12',
  ])('accepts ordinary text that only resembles a code', (text) => {
    expect(findInternalCodes('docs/guide.md', [text])).toEqual([]);
  });

  it.each([
    'PUBLIC_API.md',
    'ARCHITECTURE.md',
    'README.md',
    'docs/programmatic-api.md',
    'packages/database-plugin/README.md',
    'packages/starters/rest-starter/README.md',
    'apps/README.md',
    'apps/minimal/README.md',
    'apps/grpc-workspace/apps/billing/README.md',
    './docs/programmatic-api.md',
  ])('reads a path a reader of the published docs opens', (file) => {
    expect(isInternalCodeCheckedPath(file)).toBe(true);
    expect(findInternalCodes(file, ['M44'])).toEqual([{ line: 1, code: 'M44' }]);
  });

  it.each([
    'CHANGELOG.md',
    'docs/releasing.md',
    'docs/local-ci.md',
    'ROADMAP.md',
    'CLAUDE.md',
    'AI_GUIDELINES.md',
    'AGENTS.md',
    'CONTRIBUTING.md',
    'plans/milestone-1.md',
    'test/fixtures/example.md',
    'docs/sub/guide.md',
    'packages/common/src/notes.md',
    'compat/notes.md',
    'SECURITY.md',
    'packages/cli/skills/setu-check/SKILL.md',
    't.md',
  ])('leaves a path the published reader never opens alone', (file) => {
    expect(isInternalCodeCheckedPath(file)).toBe(false);
    expect(findInternalCodes(file, ['M44'])).toEqual([]);
  });

  it('reports the line a code sits on, not the first line', () => {
    const findings = findInternalCodes('docs/guide.md', [
      '# Guide',
      '',
      'The guarantee shipped in M98f.',
    ]);
    expect(findings).toEqual([{ line: 3, code: 'M98f' }]);
  });

  it('reads a code inside a code fence', () => {
    const lines = ['```typescript', 'const followUp = "M16b";', '```'];
    expect(findInternalCodes('docs/guide.md', lines)).toEqual([{ line: 2, code: 'M16b' }]);
  });

  it('reports two codes on one line', () => {
    const findings = findInternalCodes('docs/guide.md', ['Covered by M44 and re-checked as X3-7.']);
    expect(findings).toEqual([
      { line: 1, code: 'M44' },
      { line: 1, code: 'X3-7' },
    ]);
  });

  it('the finding reaches checkDocument, with the remedy', () => {
    const source = '# Guide\n\nThe guarantee is M44.\n';
    const findings = checkDocument('docs/guide.md', source);
    expect(findings.length).toBe(1);
    expect(findings[0]?.line).toBe(3);
    expect(findings[0]?.message).toContain('M44');
    expect(findings[0]?.message).toContain(
      'Readers do not know internal codes. Remove it, or give the release version instead.',
    );
    // A scratch path no published reader opens is not checked.
    expect(checkDocument('t.md', source)).toEqual([]);
  });
});

describe('documentation gate — CI wiring', () => {
  it('is registered as a task', async () => {
    const manifest = JSON.parse(await readFile('package.json', 'utf8')) as {
      scripts: Record<string, string>;
    };
    expect(manifest.scripts['check:docs']).toContain('scripts/check-docs.ts');
  });

  it('runs on every pull request', async () => {
    // Without this the gate is a script nobody executes, and the class of
    // defect it exists for reaches main exactly as it did before.
    const workflow = await readFile('.github/workflows/ci.yml', 'utf8');
    expect(workflow).toContain('pnpm run check:docs');
  });

  it('check:docs runs the aggregate gate (docs + api lint)', async () => {
    const manifest = JSON.parse(await readFile('package.json', 'utf8')) as {
      scripts: Record<string, string>;
    };
    // check:docs should include both check-docs.ts and generate-api-docs.ts
    const checkDocs = manifest.scripts['check:docs'];
    expect(checkDocs).toContain('check-docs.ts');
    expect(checkDocs).toContain('generate-api-docs.ts');
  });

  it('check:docs composes the behaviour gate and the @since gate', async () => {
    // Dropping either script from the chain is a failing test rather than a
    // silent loss of coverage (M95d).
    const manifest = JSON.parse(await readFile('package.json', 'utf8')) as {
      scripts: Record<string, string>;
    };
    const checkDocs = manifest.scripts['check:docs'] ?? '';
    // Assert the ACTUAL invocations in the `&&` chain, not that the path is
    // mentioned somewhere: `echo scripts/check-since-tags.ts` satisfies a
    // substring check while CI runs no gate at all.
    const invoked = checkDocs
      .split('&&')
      .map((step) => step.trim())
      .filter((step) => step.startsWith('node '))
      .map((step) => step.split(/\s+/).at(-1));
    expect(invoked).toContain('scripts/check-example-behaviour.ts');
    expect(invoked).toContain('scripts/check-since-tags.ts');
    // And the @since gate stays runnable in isolation, which is how its
    // skip-on-network behaviour is negative-controlled.
    expect(manifest.scripts['check:since-tags']).toContain('scripts/check-since-tags.ts');
  });
});

describe('documentation gate — required guides', () => {
  it('reports a missing required guide', () => {
    const files = [
      'README.md',
      'docs/getting-started.md',
      'docs/plugin-architecture.md',
      // Missing: docs/plugins.md, docs/programmatic-api.md, etc.
    ];

    const findings = checkRequiredGuides(files);

    expect(findings.length).toBeGreaterThan(0);
    expect(findings.some((f) => f.message.includes('missing'))).toBe(true);
  });

  it('passes when all required guides exist', () => {
    const files = [
      'README.md',
      'docs/getting-started.md',
      'docs/plugin-architecture.md',
      'docs/how-it-fits-together.md',
      'docs/plugins.md',
      'docs/cli.md',
      'docs/programmatic-api.md',
      'docs/decorators.md',
      'docs/mvc.md',
      'docs/custom-plugins.md',
      'docs/migration-nestjs.md',
      'docs/migration-fastify.md',
      'docs/examples.md',
      'docs/runtime-deployment.md',
      'docs/authorization.md',
    ];

    const findings = checkRequiredGuides(files);

    expect(findings.length).toBe(0);
  });
});

describe('documentation gate — examples coverage', () => {
  it('reports an app not documented in examples.md', () => {
    const examplesGuide = '# Examples\n\n## REST Example\n\nSee [rest](../apps/rest) for more.';
    const appDirs = ['minimal', 'rest', 'new-app'];

    const findings = checkExamplesCoverage(examplesGuide, appDirs);

    expect(findings.length).toBeGreaterThan(0);
    expect(findings.some((f) => f.message.includes('minimal'))).toBe(true);
    expect(findings.some((f) => f.message.includes('new-app'))).toBe(true);
  });

  it('passes when every app is linked in the real table format', () => {
    const examplesGuide = [
      '# Examples',
      '',
      '| [minimal](../apps/minimal) | Minimal example |',
      '| [rest](../apps/rest) | REST example |',
      '| [new-app](../apps/new-app) | New app example |',
    ].join('\n');
    const appDirs = ['minimal', 'rest', 'new-app'];

    expect(checkExamplesCoverage(examplesGuide, appDirs).length).toBe(0);
  });

  /**
   * The gate used to be `content.includes(dir)`, which any prose satisfied.
   * Deleting the `database` table row AND its `### database` section from the
   * real `docs/examples.md` left `check:docs` green, because "database" still
   * appeared in "SSR with database integration", "D1 database queries", and
   * `DatabasePlugin`. Every app named after an ordinary word was unpoliced.
   */
  it('a prose mention is NOT coverage — only a link to the directory is', () => {
    const proseOnly = [
      '# Examples',
      '',
      'The full-stack example shows SSR with database integration.',
      'It also covers D1 database queries via `DatabasePlugin`.',
    ].join('\n');

    const findings = checkExamplesCoverage(proseOnly, ['database']);

    expect(findings.length).toBe(1);
    expect(findings[0]?.message).toContain('database');
  });

  it('a longer sibling directory does not satisfy a shorter name', () => {
    const guide = '| [database-extra](../apps/database-extra) | Other |';

    expect(checkExamplesCoverage(guide, ['database']).length).toBe(1);
    expect(checkExamplesCoverage(guide, ['database-extra']).length).toBe(0);
  });

  it('accepts a link carrying an anchor or trailing slash', () => {
    const guide = '[a](../apps/minimal/) and [b](../apps/rest#setup)';

    expect(checkExamplesCoverage(guide, ['minimal', 'rest']).length).toBe(0);
  });
});

describe('documentation gate — apps README coverage', () => {
  it('reports an app not listed in apps/README.md', () => {
    const appsReadme = '# Apps\n\n| [minimal](./minimal) | Minimal example |';
    const appDirs = ['minimal', 'rest', 'new-app'];

    const findings = checkAppsReadmeCoverage(appsReadme, appDirs);

    expect(findings.length).toBeGreaterThan(0);
    expect(findings.some((f) => f.message.includes('rest'))).toBe(true);
    expect(findings.some((f) => f.message.includes('new-app'))).toBe(true);
  });

  it('passes when every app is linked in the real `./dir` format', () => {
    const appsReadme = [
      '# Apps',
      '',
      '| [minimal](./minimal) | Minimal example |',
      '| [rest](./rest) | REST example |',
      '| [new-app](./new-app) | New app example |',
    ].join('\n');
    const appDirs = ['minimal', 'rest', 'new-app'];

    expect(checkAppsReadmeCoverage(appsReadme, appDirs).length).toBe(0);
  });

  it('a bare table cell naming the app is NOT a listing', () => {
    // The previous implementation accepted this, so a row could lose its link
    // (and with it its navigability) without the gate noticing.
    const appsReadme = '# Apps\n\n| Name | Description |\n| minimal | Minimal example |';

    expect(checkAppsReadmeCoverage(appsReadme, ['minimal']).length).toBe(1);
  });
});

describe('documentation gate — package catalog', () => {
  it('reports a package missing from the catalog', () => {
    // Create a minimal plugins.md that omits one package
    const pluginsMd = '# Plugins\n\n## @setu-ts/common\n\nSome content.\n';
    const runtimeMd =
      '# Runtime\n\n| Deno | Node | Bun | Workers |\n|------|------|-----|---------|\n| ✅ | ✅ | ✅ | ✅ |\n';

    const findings = checkPackageCatalog(
      pluginsMd,
      runtimeMd,
      PUBLISHED_PACKAGES,
      PACKAGE_METADATA,
    );

    // Should find missing packages
    expect(findings.length).toBeGreaterThan(0);
  });

  it('rejects the exact review synthetic substring-only catalog', () => {
    // A catalog where each package is mentioned only by its @setu-ts name in a
    // single unstructured paragraph must NOT pass — the review found this did.
    const pluginsMd = PUBLISHED_PACKAGES.map((pkg) => {
      const match = pkg.match(/^packages\/([^/]+)(?:\/([^/]+))?/);
      const firstSegment = match?.[1];
      const secondSegment = match?.[2];
      const name =
        firstSegment === 'starters' && secondSegment
          ? secondSegment
          : (match?.[1] ?? pkg.replace('packages/', ''));
      return `@setu-ts/${name}`;
    }).join(' ');
    const runtimeMd =
      '# Runtime\n\n| Deno | Node | Bun | Workers |\n|------|------|-----|---------|\n| ✅ | ✅ | ✅ | ✅ |\n';

    const findings = checkPackageCatalog(
      pluginsMd,
      runtimeMd,
      PUBLISHED_PACKAGES,
      PACKAGE_METADATA,
    );
    // The synthetic substring-only catalog must fail — it has no structured
    // sections, no README links, no API links, no runtime statuses.
    expect(findings.length).toBeGreaterThan(0);
  });

  // A helper to build one realistic structural section for a package, so
  // mutations prove the structural validator discriminates.
  function buildSection(
    pkg: string,
    opts: {
      purpose?: string;
      readmeLink?: string;
      apiLink?: string;
      runtimeCells?: string;
      caveat?: string;
    },
  ): string {
    const purpose = opts.purpose ?? 'Test package.';
    const readme = opts.readmeLink ?? `../packages/${pkg}/README.md`;
    const api = opts.apiLink ?? `./api/${pkg}/src/index.ts/index.html`;
    const cells = opts.runtimeCells ?? '| ✅ | ✅ | ✅ | ✅ |';
    const caveatLine = opts.caveat ? `\n\n**Caveat:** ${opts.caveat}` : '';
    return `### @setu-ts/${pkg}\n\n**Purpose:** ${purpose}\n\n**Runtime Compatibility:**\n\n| Deno | Node | Bun | Workers |\n|------|------|-----|---------|\n${cells}${caveatLine}\n\n**Links:**\n\n- [README](${readme})\n- [API Reference](${api})\n`;
  }

  it('rejects a duplicate package section', () => {
    const section = buildSection('common', {});
    const pluginsMd = `# Plugins\n\n${section}\n---\n\n${section}`;
    const runtimeMd = '# Runtime\n\nDeno Node Bun Workers\n';
    const findings = checkPackageCatalog(
      pluginsMd,
      runtimeMd,
      ['packages/common'],
      PACKAGE_METADATA,
    );
    // A duplicate section means the package appears twice structurally.
    expect(findings.some((f) => f.message.includes('common'))).toBe(true);
  });

  it('rejects an extra catalog section not in PUBLISHED_PACKAGES', () => {
    const section = buildSection('nonexistent-plugin', {});
    const pluginsMd = `# Plugins\n\n${section}`;
    const runtimeMd = '# Runtime\n\nDeno Node Bun Workers\n';
    const findings = checkPackageCatalog(pluginsMd, runtimeMd, [], PACKAGE_METADATA);
    expect(findings.some((f) => f.message.includes('Extra catalog section'))).toBe(true);
  });

  it('rejects a wrong README link', () => {
    const section = buildSection('common', { readmeLink: '../packages/wrong/README.md' });
    const pluginsMd = `# Plugins\n\n${section}`;
    const runtimeMd = '# Runtime\n\nDeno Node Bun Workers\n';
    const findings = checkPackageCatalog(
      pluginsMd,
      runtimeMd,
      ['packages/common'],
      PACKAGE_METADATA,
    );
    expect(findings.some((f) => f.message.includes('wrong or missing README link'))).toBe(true);
  });

  it('rejects a wrong API link', () => {
    const section = buildSection('common', { apiLink: './api/wrong/index.html' });
    const pluginsMd = `# Plugins\n\n${section}`;
    const runtimeMd = '# Runtime\n\nDeno Node Bun Workers\n';
    const findings = checkPackageCatalog(
      pluginsMd,
      runtimeMd,
      ['packages/common'],
      PACKAGE_METADATA,
    );
    expect(findings.some((f) => f.message.includes('wrong or missing API link'))).toBe(true);
  });

  it('rejects a missing runtime compatibility table', () => {
    const section = `### @setu-ts/common\n\n**Purpose:** Test.\n\n**Links:**\n\n- [README](../packages/common/README.md)\n- [API Reference](./api/modules/common_src.html)\n`;
    const pluginsMd = `# Plugins\n\n${section}`;
    const runtimeMd = '# Runtime\n\nDeno Node Bun Workers\n';
    const findings = checkPackageCatalog(
      pluginsMd,
      runtimeMd,
      ['packages/common'],
      PACKAGE_METADATA,
    );
    expect(findings.some((f) => f.message.includes('no runtime compatibility table'))).toBe(true);
  });

  it('rejects a missing required provider caveat', () => {
    // mail-plugin requires a caveat mentioning "SMTP".
    const section = buildSection('mail-plugin', {});
    const pluginsMd = `# Plugins\n\n${section}`;
    const runtimeMd = '# Runtime\n\nDeno Node Bun Workers\n';
    const findings = checkPackageCatalog(
      pluginsMd,
      runtimeMd,
      ['packages/mail-plugin'],
      PACKAGE_METADATA,
    );
    expect(findings.some((f) => f.message.includes('missing the required caveat'))).toBe(true);
  });

  it('accepts a section with the required caveat present', () => {
    const section = buildSection('mail-plugin', {
      caveat: 'SMTP raw-socket provider is Node/Deno/Bun only.',
    });
    const pluginsMd = `# Plugins\n\n${section}`;
    const runtimeMd = '# Runtime\n\nDeno Node Bun Workers\n';
    const findings = checkPackageCatalog(
      pluginsMd,
      runtimeMd,
      ['packages/mail-plugin'],
      PACKAGE_METADATA,
    );
    expect(findings.some((f) => f.message.includes('caveat'))).toBe(false);
  });

  it('rejects a missing Purpose line', () => {
    const section = `### @setu-ts/common\n\n**Runtime Compatibility:**\n\n| Deno | Node | Bun | Workers |\n|------|------|-----|---------|\n| ✅ | ✅ | ✅ | ✅ |\n\n**Links:**\n\n- [README](../packages/common/README.md)\n- [API Reference](./api/modules/common_src.html)\n`;
    const pluginsMd = `# Plugins\n\n${section}`;
    const runtimeMd = '# Runtime\n\nDeno Node Bun Workers\n';
    const findings = checkPackageCatalog(
      pluginsMd,
      runtimeMd,
      ['packages/common'],
      PACKAGE_METADATA,
    );
    expect(findings.some((f) => f.message.includes('no **Purpose:**'))).toBe(true);
  });

  it('rejects a runtime cell that does not match PACKAGE_METADATA', () => {
    // common is UNIVERSAL (all true); a ❌ for deno must fail.
    const section = buildSection('common', { runtimeCells: '| ❌ | ✅ | ✅ | ✅ |' });
    const pluginsMd = `# Plugins\n\n${section}`;
    const runtimeMd = '# Runtime\n\nDeno Node Bun Workers\n';
    const findings = checkPackageCatalog(
      pluginsMd,
      runtimeMd,
      ['packages/common'],
      PACKAGE_METADATA,
    );
    expect(findings.some((f) => f.message.includes('does not match PACKAGE_METADATA'))).toBe(true);
  });

  it('rejects a fictional ✅ (...) override with no source-grounded entry', () => {
    // messaging-plugin is NO_EDGE (workerd: false). A `✅ (HTTP brokers)` cell
    // was the review's fictional override — no HTTP broker exists in the
    // package, and no CATALOG_OVERRIDES entry names it. The hardened gate must
    // reject it (the old arbitrary-parenthetical exemption let it pass).
    const section = buildSection('messaging-plugin', {
      runtimeCells: '| ✅ | ✅ | ✅ | ✅ (HTTP brokers) |',
      caveat: 'Redis Streams broker',
    });
    const pluginsMd = `# Plugins\n\n${section}`;
    const runtimeMd = '# Runtime\n\nDeno Node Bun Workers\n';
    const findings = checkPackageCatalog(
      pluginsMd,
      runtimeMd,
      ['packages/messaging-plugin'],
      PACKAGE_METADATA,
    );
    expect(
      findings.some(
        (f) =>
          f.message.includes('no source-grounded override') &&
          f.message.includes('messaging-plugin'),
      ),
    ).toBe(true);
  });

  it('rejects a ✅ cell disagreeing with metadata even with a non-enumerated provider', () => {
    // queue-plugin is NO_EDGE. `✅ (fictional)` is not in CATALOG_OVERRIDES.
    const section = buildSection('queue-plugin', {
      runtimeCells: '| ✅ | ✅ | ✅ | ✅ (fictional) |',
      caveat: 'Redis queue adapter',
    });
    const pluginsMd = `# Plugins\n\n${section}`;
    const runtimeMd = '# Runtime\n\nDeno Node Bun Workers\n';
    const findings = checkPackageCatalog(
      pluginsMd,
      runtimeMd,
      ['packages/queue-plugin'],
      PACKAGE_METADATA,
    );
    expect(
      findings.some(
        (f) =>
          f.message.includes('no source-grounded override') && f.message.includes('queue-plugin'),
      ),
    ).toBe(true);
  });

  it('rejects queue-plugin cross-attributing Workers Queues to itself', () => {
    // Workers Queues belong to cloudflare-plugin, not queue-plugin. A section
    // that LISTS "Workers Queues" as a queue-plugin adapter (a `- ` list item)
    // is a cross-package attribution the gate must flag. A blockquote that
    // mentions the provider to point at the owner is NOT flagged.
    const base = buildSection('queue-plugin', {
      runtimeCells: '| ✅ | ✅ | ✅ | ❌ |',
      caveat: 'Redis queue adapter',
    });
    // Append an Adapters list that includes the forbidden provider.
    const section =
      base + '\n**Adapters:**\n\n- Memory\n- Redis\n- RabbitMQ\n- SQS\n- Workers Queues\n';
    const pluginsMd = `# Plugins\n\n${section}`;
    const runtimeMd = '# Runtime\n\nDeno Node Bun Workers\n';
    const findings = checkPackageCatalog(
      pluginsMd,
      runtimeMd,
      ['packages/queue-plugin'],
      PACKAGE_METADATA,
    );
    expect(
      findings.some(
        (f) =>
          f.message.includes('attributes "Workers Queues"') &&
          f.message.includes('cloudflare-plugin'),
      ),
    ).toBe(true);
  });

  it('rejects static-plugin cross-attributing R2 to itself', () => {
    // R2 belongs to cloudflare-plugin. A static-plugin section that LISTS R2 as
    // its own provider (a `- ` list item) is a cross-attribution.
    const base = buildSection('static-plugin', {
      runtimeCells: '| ✅ | ✅ | ✅ | ❌ |',
      caveat: 'Static files',
    });
    const section = base + '\n**Providers:**\n\n- Local filesystem\n- R2\n';
    const pluginsMd = `# Plugins\n\n${section}`;
    const runtimeMd = '# Runtime\n\nDeno Node Bun Workers\n';
    const findings = checkPackageCatalog(
      pluginsMd,
      runtimeMd,
      ['packages/static-plugin'],
      PACKAGE_METADATA,
    );
    expect(
      findings.some(
        (f) => f.message.includes('attributes "R2"') && f.message.includes('cloudflare-plugin'),
      ),
    ).toBe(true);
  });

  it('rejects realtime-backplane-plugin cross-attributing Durable Objects', () => {
    // Durable Objects belong to cloudflare-plugin. A backplane section that
    // LISTS "Durable Objects" as its own transport (a `- ` list item) is a
    // cross-attribution.
    const base = buildSection('realtime-backplane-plugin', {
      runtimeCells: '| ✅ | ✅ | ✅ | ✅ |',
      caveat: 'redis transport',
    });
    const section =
      base + '\n**Transports:**\n\n- Memory\n- Messaging\n- Redis\n- Durable Objects\n';
    const pluginsMd = `# Plugins\n\n${section}`;
    const runtimeMd = '# Runtime\n\nDeno Node Bun Workers\n';
    const findings = checkPackageCatalog(
      pluginsMd,
      runtimeMd,
      ['packages/realtime-backplane-plugin'],
      PACKAGE_METADATA,
    );
    expect(
      findings.some(
        (f) =>
          f.message.includes('attributes "Durable Objects"') &&
          f.message.includes('cloudflare-plugin'),
      ),
    ).toBe(true);
  });

  it('does NOT flag a blockquote that mentions a provider to point at the owner', () => {
    // A `>` blockquote saying "Workers Queues belong to cloudflare-plugin" is a
    // legitimate cross-reference, not a list-item attribution. The gate must
    // not flag it.
    const base = buildSection('queue-plugin', {
      runtimeCells: '| ✅ | ✅ | ✅ | ❌ |',
      caveat: 'Redis queue adapter',
    });
    const section =
      base + '\n> Workers Queues belong to @setu-ts/cloudflare-plugin, not this package.\n';
    const pluginsMd = `# Plugins\n\n${section}`;
    const runtimeMd = '# Runtime\n\nDeno Node Bun Workers\n';
    const findings = checkPackageCatalog(
      pluginsMd,
      runtimeMd,
      ['packages/queue-plugin'],
      PACKAGE_METADATA,
    );
    expect(findings.some((f) => f.message.includes('attributes "Workers Queues"'))).toBe(false);
  });

  it('accepts an enumerated valid override (storage-plugin Workers R2)', () => {
    // storage-plugin is PORTABLE (workerd: true), so `✅ (R2)` matches metadata
    // and needs no override. This test confirms the gate does NOT false-flag a
    // legitimate provider caveat on a package whose metadata already says ✅.
    const section = buildSection('storage-plugin', {
      runtimeCells: '| ✅ | ✅ | ✅ | ✅ (R2) |',
      caveat: 'S3 storage provider',
    });
    const pluginsMd = `# Plugins\n\n${section}`;
    const runtimeMd = '# Runtime\n\nDeno Node Bun Workers\n';
    const findings = checkPackageCatalog(
      pluginsMd,
      runtimeMd,
      ['packages/storage-plugin'],
      PACKAGE_METADATA,
    );
    expect(findings.some((f) => f.message.includes('no source-grounded override'))).toBe(false);
  });

  it('accepts an enumerated valid override (service-discovery Workers HTTP)', () => {
    // service-discovery-plugin is NO_EDGE (workerd: false), but the HTTP
    // providers (Consul/Kubernetes) are Workers-portable. CATALOG_OVERRIDES
    // enumerates this package/runtime/provider, so `✅ (HTTP)` is accepted.
    const section = buildSection('service-discovery-plugin', {
      runtimeCells: '| ✅ | ✅ | ✅ | ✅ (HTTP) |',
      caveat: 'Consul service discovery',
    });
    const pluginsMd = `# Plugins\n\n${section}`;
    const runtimeMd = '# Runtime\n\nDeno Node Bun Workers\n';
    const findings = checkPackageCatalog(
      pluginsMd,
      runtimeMd,
      ['packages/service-discovery-plugin'],
      PACKAGE_METADATA,
    );
    expect(findings.some((f) => f.message.includes('no source-grounded override'))).toBe(false);
  });
});

describe('documentation gate — local links and anchors', () => {
  it('rejects a fake generated API link while accepting a real one', async () => {
    const fs = {
      readTextFile: async (path: string) => await readFile(path, 'utf8'),
      readDir: async (path: string) => await readdir(path, { withFileTypes: true }),
      stat: (path: string) => stat(path),
    };
    const { targets } = await collectApiEntrypoints(fs);
    const generatedApiPages = buildGeneratedApiPages(targets);

    // A real catalog API page (common) must resolve.
    const realLink = '[API](./api/modules/common_src.html)';
    const realSource = realLink;
    const realFindings = await checkLocalLinks('docs/test.md', realSource, [], generatedApiPages);
    expect(realFindings.length).toBe(0);

    // A fake generated API link must be rejected.
    const fakeLink = '[API](./api/common/does/not/exist.html)';
    const fakeSource = fakeLink;
    const fakeFindings = await checkLocalLinks('docs/test.md', fakeSource, [], generatedApiPages);
    expect(fakeFindings.length).toBeGreaterThan(0);
    expect(
      fakeFindings.some((f) => f.message.includes('does not resolve to a known generated page')),
    ).toBe(true);
  });

  it('includes the top-level generated docs/api/index.html in the page set', async () => {
    // `deno doc --html` always emits a top-level site index at
    // docs/api/index.html. buildGeneratedApiPages must include it so a doc
    // linking to the bare top-level index resolves instead of false-positiving.
    const fs = {
      readTextFile: async (path: string) => await readFile(path, 'utf8'),
      readDir: async (path: string) => await readdir(path, { withFileTypes: true }),
      stat: (path: string) => stat(path),
    };
    const { targets } = await collectApiEntrypoints(fs);
    const generatedApiPages = buildGeneratedApiPages(targets);
    expect(generatedApiPages.has('docs/api/index.html')).toBe(true);
    // A link to the top-level index from a docs/ file must resolve.
    const indexLink = '[Index](./api/index.html)';
    const findings = await checkLocalLinks('docs/test.md', indexLink, [], generatedApiPages);
    expect(findings.length).toBe(0);
  });

  it('skips generated API links when the page set is null', async () => {
    // When output has not been generated, the gate skips rather than falsely rejecting.
    const link = '[API](./api/modules/common_src.html)';
    const findings = await checkLocalLinks('docs/test.md', link, [], null);
    expect(findings.length).toBe(0);
  });

  it('rejects a cross-file anchor that matches no heading in the target file', async () => {
    // Write a temp target file with one heading, then link to a missing anchor.
    const targetPath = 'test/fixtures/link-target.md';
    await writeFile(targetPath, '# Target\n\n## Real Heading\n');
    try {
      const source = `[bad](../test/fixtures/link-target.md#missing-heading)`;
      const findings = await checkLocalLinks('docs/test.md', source, [targetPath]);
      expect(findings.some((f) => f.message.includes('matches no heading'))).toBe(true);
    } finally {
      await rm(targetPath);
    }
  });

  it('accepts a cross-file anchor that matches a heading in the target file', async () => {
    const targetPath = 'test/fixtures/link-target.md';
    await writeFile(targetPath, '# Target\n\n## Real Heading\n');
    try {
      const source = `[good](../test/fixtures/link-target.md#real-heading)`;
      const findings = await checkLocalLinks('docs/test.md', source, [targetPath]);
      expect(findings.length).toBe(0);
    } finally {
      await rm(targetPath);
    }
  });

  it('rejects a same-file anchor that matches no heading', async () => {
    const source = '# T\n\n## A\n\nSee [B](#nope).\n';
    const findings = await checkLocalLinks('docs/t.md', source, ['docs/t.md']);
    expect(findings.some((f) => f.message.includes('matches no heading'))).toBe(true);
  });

  it('accepts a decoded URI-encoded path and fragment', async () => {
    const targetPath = 'test/fixtures/link target.md';
    await writeFile(targetPath, '# Target\n\n## Real Heading\n');
    try {
      // %20 decodes to a space; the path resolves.
      const source = `[good](../test/fixtures/link%20target.md#real-heading)`;
      const findings = await checkLocalLinks('docs/test.md', source, [targetPath]);
      expect(findings.length).toBe(0);
    } finally {
      await rm(targetPath);
    }
  });

  it('strips a query string before resolving', async () => {
    const targetPath = 'test/fixtures/query-target.md';
    await writeFile(targetPath, '# Target\n');
    try {
      const source = `[good](../test/fixtures/query-target.md?raw=true)`;
      const findings = await checkLocalLinks('docs/test.md', source, [targetPath]);
      expect(findings.length).toBe(0);
    } finally {
      await rm(targetPath);
    }
  });

  it('resolves a directory link via README fallback', async () => {
    // packages/common/README.md exists — a link to packages/common must resolve.
    const source = '[common](../packages/common)';
    const findings = await checkLocalLinks('docs/test.md', source, ['packages/common/README.md']);
    expect(findings.length).toBe(0);
  });

  it('accepts a non-Markdown asset link (image) without parsing it as a document', async () => {
    // deno.json is a real non-markdown file at the repo root; a link from
    // docs/ to it must resolve, and a fragment on it is not parsed as a doc.
    const source = '[manifest](../deno.json)';
    const findings = await checkLocalLinks('docs/test.md', source, ['deno.json']);
    expect(findings.length).toBe(0);
  });

  it('exercises the file:line anchor format (packages/foo.ts:79)', async () => {
    // A link to a real source file with a :line suffix must resolve.
    const source = '[source](../packages/common/src/index.ts:1)';
    const findings = await checkLocalLinks('docs/test.md', source, [
      'packages/common/src/index.ts',
    ]);
    expect(findings.length).toBe(0);
  });

  it('exercises the disk-stat fallback for a real file not in allFiles', async () => {
    // .editorconfig is a real file not passed in allFiles; the disk stat must resolve it.
    const source = '[editor](.editorconfig)';
    const findings = await checkLocalLinks('test.md', source, []);
    expect(findings.length).toBe(0);
  });

  it('rejects a link to a nonexistent file with no anchor', async () => {
    const source = '[bad](./does-not-exist.md)';
    const findings = await checkLocalLinks('docs/test.md', source, []);
    expect(findings.some((f) => f.message.includes('does not resolve'))).toBe(true);
  });

  it('exercises a fenced-line link (skipped) and external link (skipped)', async () => {
    // A link inside a code fence is skipped; an external link is skipped.
    const source = '# T\n\n```ts\n[bad](./nonexistent.md)\n```\n\n[ext](https://example.com)\n';
    const findings = await checkLocalLinks('docs/test.md', source, []);
    expect(findings.length).toBe(0);
  });

  it('rejects a same-file path+anchor where the file resolves but the anchor does not', async () => {
    // A link to the current file itself with a missing anchor must report the
    // same-file anchor mismatch (the file resolves, but the anchor does not).
    const source = '# T\n\n## A\n\nSee [B](./test.md#nope).\n';
    const findings = await checkLocalLinks('docs/test.md', source, ['docs/test.md']);
    expect(findings.some((f) => f.message.includes('matches no heading'))).toBe(true);
  });

  it('accepts a non-Markdown asset link with a fragment (fragment not validated)', async () => {
    // deno.json is a real non-markdown file; a fragment on it is not parsed.
    const source = '[manifest](../deno.json#L1)';
    const findings = await checkLocalLinks('docs/test.md', source, ['deno.json']);
    expect(findings.length).toBe(0);
  });
});

describe('documentation gate — release-breaking links (M119i)', () => {
  it('rule 1: accepts a repo blob link to an existing file', async () => {
    const source = '[api](https://github.com/setu-ts/setu-ts/blob/main/PUBLIC_API.md)';
    const findings = await checkLocalLinks('docs/test.md', source, []);
    expect(findings.length).toBe(0);
  });

  it('rule 1: accepts a repo tree link to a directory that has a README', async () => {
    const source = '[common](https://github.com/setu-ts/setu-ts/tree/main/packages/common)';
    const findings = await checkLocalLinks('docs/test.md', source, []);
    expect(findings.length).toBe(0);
  });

  it('rule 1: refuses a repo blob link to a missing file', async () => {
    const source = '[gone](https://github.com/setu-ts/setu-ts/blob/main/no-such-file.md)';
    const findings = await checkLocalLinks('docs/test.md', source, []);
    expect(findings.some((f) => f.message.includes('does not resolve'))).toBe(true);
  });

  it('rule 1: refuses a repo blob link whose anchor matches no heading', async () => {
    const source =
      '[changelog](https://github.com/setu-ts/setu-ts/blob/main/CHANGELOG.md#no-such-heading)';
    const findings = await checkLocalLinks('docs/test.md', source, []);
    expect(findings.some((f) => f.message.includes('matches no heading'))).toBe(true);
  });

  it('rule 2: accepts a link to upgrading.md without the unreleased anchor', async () => {
    // Source at the repo root so the bare `docs/upgrading.md` link resolves.
    const source = '[upgrading](docs/upgrading.md)';
    const findings = await checkLocalLinks('test.md', source, []);
    expect(findings.length).toBe(0);
  });

  it('rule 2: refuses a link to upgrading.md#unreleased', async () => {
    const source = '[unreleased](docs/upgrading.md#unreleased)';
    const findings = await checkLocalLinks('docs/test.md', source, []);
    expect(findings.some((f) => f.message.includes('#unreleased'))).toBe(true);
  });

  it('rule 2: refuses a link to CHANGELOG.md#unreleased', async () => {
    const source = '[unreleased](CHANGELOG.md#unreleased)';
    const findings = await checkLocalLinks('docs/test.md', source, []);
    expect(findings.some((f) => f.message.includes('#unreleased'))).toBe(true);
  });

  it('rule 3: accepts a released section that names upgrading.md without Unreleased', () => {
    const source = '## [0.9.0]\n\n- see docs/upgrading.md for the migration\n';
    const findings = checkDocument('CHANGELOG.md', source);
    expect(findings.length).toBe(0);
  });

  it('rule 3: accepts the Unreleased section even when it names upgrading.md and Unreleased', () => {
    const source = '## [Unreleased]\n\n- the Unreleased section names docs/upgrading.md\n';
    const findings = checkDocument('CHANGELOG.md', source);
    expect(findings.length).toBe(0);
  });

  it('rule 2: refuses a same-file #unreleased link inside CHANGELOG.md and upgrading.md', async () => {
    const source = '## [Unreleased]\n\nSee [above](#unreleased).\n';
    for (const file of ['CHANGELOG.md', 'docs/upgrading.md']) {
      const findings = await checkLocalLinks(file, source, []);
      expect(findings.some((f) => f.message.includes('"#unreleased" is refused'))).toBe(true);
    }
    // Elsewhere a bare #unreleased is an ordinary same-file anchor.
    expect(await checkLocalLinks('docs/test.md', source, [])).toEqual([]);
  });

  it('rule 1: decodes a repository link once, so a literal percent sign does not throw', async () => {
    const source = '[odd](https://github.com/setu-ts/setu-ts/blob/main/no%25such.md)';
    const findings = await checkLocalLinks('docs/test.md', source, []);
    expect(findings.some((f) => f.message.includes('does not resolve'))).toBe(true);
  });

  it('rule 3: ignores a fenced example inside a released section', () => {
    const source = '## [0.9.0]\n\n```md\nsee docs/upgrading.md (Unreleased)\n```\n';
    expect(checkDocument('CHANGELOG.md', source)).toEqual([]);
  });

  it('rule 3: refuses a released section that names upgrading.md and Unreleased', () => {
    const source = '## [0.9.0]\n\n- breaking; see docs/upgrading.md (Unreleased)\n';
    const findings = checkDocument('CHANGELOG.md', source);
    expect(findings.some((f) => f.message.includes('Unreleased'))).toBe(true);
  });
});

describe('documentation gate — changelog entry and upgrade step length', () => {
  /**
   * Builds `count` whitespace-separated words, numbered, so a reported count
   * can be traced back to the exact text that produced it.
   */
  function words(count: number): string {
    return Array.from({ length: count }, (_, index) => `w${index + 1}`).join(' ');
  }

  function fencesOf(lines: readonly string[]): readonly boolean[] {
    return scanFences(lines).fenced;
  }

  it('passes an entry of exactly 60 words and reports 61 with its line and count', () => {
    // The counter counts every whitespace-separated token, the entry's `- `
    // marker included: the marker plus 59 words is exactly 60.
    const atLimit = [`- ${words(59)}`];
    expect(findLongChangelogEntries(atLimit, fencesOf(atLimit))).toEqual([]);

    // One token more is over the limit, reported at the entry's first line.
    const overLimit = [`- ${words(60)}`];
    expect(findLongChangelogEntries(overLimit, fencesOf(overLimit))).toEqual([
      { line: 1, words: 61 },
    ]);
  });

  it('counts a two-space continuation line with its entry', () => {
    // 30 tokens on the entry line (marker + 29 words) and 31 on the
    // continuation: one entry of 61 words, reported at its first line.
    const lines = [`- ${words(29)}`, `  ${words(31)}`];
    expect(findLongChangelogEntries(lines, fencesOf(lines))).toEqual([{ line: 1, words: 61 }]);

    // One word fewer on the continuation is exactly 60 and passes.
    const under = [`- ${words(29)}`, `  ${words(30)}`];
    expect(findLongChangelogEntries(under, fencesOf(under))).toEqual([]);
  });

  it('counts a link target as no words', () => {
    // `[upgrade step](docs/upgrading.md#a-very-long-anchor)` collapses to its
    // label: the marker, 58 words and the two label tokens are the entry's 61
    // words, and the target adds nothing.
    const withTarget = [`- ${words(58)} [upgrade step](docs/upgrading.md#a-very-long-anchor)`];
    expect(findLongChangelogEntries(withTarget, fencesOf(withTarget))).toEqual([
      { line: 1, words: 61 },
    ]);

    // The collapse is what a target carrying spaces needs: the title's words
    // vanish with the target instead of pushing the entry over the limit.
    const withTitle = [
      `- ${words(58)} [upgrade step](docs/upgrading.md#a "a title of many words")`,
    ];
    expect(findLongChangelogEntries(withTitle, fencesOf(withTitle))).toEqual([
      { line: 1, words: 61 },
    ]);
  });

  it('skips entries and steps in a 0.1.0-alpha section, and checks the release after it', () => {
    // A long entry under an alpha heading is exempt; the same entry under the
    // next release's heading is reported, so the exemption ends at that `##`.
    const changelog = [
      '## [0.1.0-alpha.3] — 2026-07-30',
      '',
      `- ${words(60)}`,
      '',
      '## [0.1.0-alpha.2] — 2026-07-28',
      '',
      `- ${words(60)}`,
      '',
    ];
    expect(findLongChangelogEntries(changelog, fencesOf(changelog))).toEqual([]);
    const after = [
      '## [0.1.0-alpha.3] — 2026-07-30',
      `- ${words(60)}`,
      '## [0.2.0] — 2026-09-02',
      `- ${words(60)}`,
    ];
    expect(findLongChangelogEntries(after, fencesOf(after))).toEqual([{ line: 4, words: 61 }]);

    // The guide's bare `## 0.1.0-alpha.N` form is exempt too, and a fenced
    // `## 0.2.0` inside the alpha section does not end it.
    const guide = [
      '## 0.1.0-alpha.10',
      '### old step',
      words(121),
      '```markdown',
      '## 0.2.0',
      '```',
      '### another old step',
      words(121),
      '## 0.2.0',
      '### new step',
      words(121),
    ];
    expect(findLongUpgradeSteps(guide, fencesOf(guide))).toEqual([{ line: 10, words: 121 }]);
  });

  it('ignores a "- " line inside a fenced block', () => {
    // 61 tokens of entry-shaped text inside a fence: an example, not an entry.
    const lines = ['```markdown', `- ${words(60)}`, '```'];
    expect(findLongChangelogEntries(lines, fencesOf(lines))).toEqual([]);

    // A two-space-indented fence ends an entry too: its lines are fenced, so
    // they are not continuation prose.
    const indentedFence = [`- ${words(30)}`, '  ```markdown', '  const x = 1;', '  ```'];
    expect(findLongChangelogEntries(indentedFence, fencesOf(indentedFence))).toEqual([]);
  });

  it('ends an entry at a blank line, a heading, and the next "- " line', () => {
    // The heading ends the first entry, so its words do not join it; the next
    // "- " starts a fresh entry, whose continuation stays under the limit.
    const afterHeading = [`- ${words(61)}`, `## ${words(5)}`, `- ${words(10)}`, `  ${words(10)}`];
    expect(findLongChangelogEntries(afterHeading, fencesOf(afterHeading))).toEqual([
      { line: 1, words: 62 },
    ]);

    // A blank line ends the entry too — including one holding only spaces —
    // and the indented line below starts no entry of its own.
    const afterBlank = [`- ${words(30)}`, '   ', `  ${words(40)}`];
    expect(findLongChangelogEntries(afterBlank, fencesOf(afterBlank))).toEqual([]);
  });

  it('passes a step of exactly 120 prose words and reports 121', () => {
    // The heading is not counted: 120 prose words across two lines pass.
    const atLimit = ['### `ctx.options` is removed', words(60), words(60)];
    expect(findLongUpgradeSteps(atLimit, fencesOf(atLimit))).toEqual([]);

    // One word more is reported at the heading's line with its count.
    const overLimit = ['### `ctx.options` is removed', words(60), words(61)];
    expect(findLongUpgradeSteps(overLimit, fencesOf(overLimit))).toEqual([{ line: 1, words: 121 }]);
  });

  it('excludes fenced code, the fence lines and HTML comments from a step', () => {
    // 21 prose words. The fenced block (a heading-shaped line plus 99 words),
    // its two delimiter lines and the comment line (100 words) are excluded:
    // counting any of them would push the step past 120 and report it.
    const lines = [
      '### A step',
      `  ${words(10)}`,
      '```markdown',
      '## Not a heading — fenced lines never end a step',
      words(99),
      '```',
      `<!-- ${words(100)} -->`,
      words(11),
    ];
    expect(findLongUpgradeSteps(lines, fencesOf(lines))).toEqual([]);
  });

  it('ends a step at a "## " heading', () => {
    // The step's own prose is 60 words — at the limit. The `## ` heading ends
    // the step, and the 90 words below it belong to the next section, not to
    // this step: did the heading not end it, the step would report 152.
    const lines = ['### A step', words(60), '## Next section', words(90)];
    expect(findLongUpgradeSteps(lines, fencesOf(lines))).toEqual([]);
  });

  it('reports a long entry or step only in CHANGELOG.md and docs/upgrading.md', () => {
    const entrySource = ['# T', '', `- ${words(61)}`, ''].join('\n');
    const changelogFindings = checkDocument('CHANGELOG.md', entrySource);
    expect(changelogFindings).toHaveLength(1);
    expect(changelogFindings[0]?.line).toBe(3);
    expect(changelogFindings[0]?.message).toContain('CHANGELOG entry has 62 words');
    expect(changelogFindings[0]?.message).toContain('the limit is 60');
    expect(changelogFindings[0]?.message).toContain('docs/releasing.md');

    const stepSource = ['# T', '', '### A step', words(121), ''].join('\n');
    const stepFindings = checkDocument('docs/upgrading.md', stepSource);
    expect(stepFindings).toHaveLength(1);
    expect(stepFindings[0]?.line).toBe(3);
    expect(stepFindings[0]?.message).toContain('Upgrade step has 121 words of prose');
    expect(stepFindings[0]?.message).toContain('the limit is 120');
    expect(stepFindings[0]?.message).toContain('docs/releasing.md');

    // The same text in any other file reports neither.
    expect(checkDocument('README.md', entrySource)).toEqual([]);
    expect(checkDocument('README.md', stepSource)).toEqual([]);
  });
});

describe('documentation gate — upgrade steps and breaking labels', () => {
  const guide = (...lines: string[]): string => lines.join('\n');
  const changelog = (...lines: string[]): string => lines.join('\n');
  const stepGuide = (heading: string): string =>
    guide('# Upgrading', '', '## Unreleased', '', `### ${heading}`, '', '**Who:** everyone.');

  it('passes a step linked by a BREAKING entry', () => {
    const findings = findUnlabelledUpgradeSteps(
      changelog(
        '# Changelog',
        '',
        '## [Unreleased]',
        '',
        '- **BREAKING — kernel** (#1) — Do it ([step](docs/upgrading.md#do-the-thing)).',
      ),
      stepGuide('Do the thing'),
    );
    expect(findings).toEqual([]);
  });

  it('reports a step no entry links, with its line, text and anchor', () => {
    const findings = findUnlabelledUpgradeSteps(
      changelog('# Changelog', '', '## [Unreleased]', '', '- **kernel** (#1) — Something else.'),
      stepGuide('Do the thing'),
    );
    expect(findings).toEqual([
      {
        file: 'docs/upgrading.md',
        line: 5,
        message:
          'Upgrade step "Do the thing" is not linked from an Unreleased CHANGELOG entry. ' +
          'Link it as docs/upgrading.md#do-the-thing from its entry, and start that entry ' +
          'with "**BREAKING — <packages>**".',
      },
    ]);
  });

  it('reports a step linked only by an unlabelled entry, with that entry line', () => {
    const findings = findUnlabelledUpgradeSteps(
      changelog(
        '# Changelog',
        '',
        '## [Unreleased]',
        '',
        '- **kernel** (#1) — Do it ([step](docs/upgrading.md#do-the-thing)).',
      ),
      stepGuide('Do the thing'),
    );
    expect(findings).toEqual([
      {
        file: 'docs/upgrading.md',
        line: 5,
        message:
          'Upgrade step "Do the thing" is linked from CHANGELOG.md:5, which is not labelled. ' +
          'Start that entry with "**BREAKING — <packages>**", or say "Not breaking" in it.',
      },
    ]);
  });

  it('accepts "Not breaking", also when the line breaks between the two words', () => {
    const singleLine = findUnlabelledUpgradeSteps(
      changelog(
        '# Changelog',
        '',
        '## [Unreleased]',
        '',
        '- **kernel** (#1) — Do it, Not breaking ([step](docs/upgrading.md#do-the-thing)).',
      ),
      stepGuide('Do the thing'),
    );
    expect(singleLine).toEqual([]);

    const wrapped = findUnlabelledUpgradeSteps(
      changelog(
        '# Changelog',
        '',
        '## [Unreleased]',
        '',
        '- **kernel** (#1) — Do it, Not',
        '  breaking ([step](docs/upgrading.md#do-the-thing)).',
      ),
      stepGuide('Do the thing'),
    );
    expect(wrapped).toEqual([]);
  });

  it('does not accept lower-case "not breaking" or BREAKING in the middle', () => {
    const lowerCase = findUnlabelledUpgradeSteps(
      changelog(
        '# Changelog',
        '',
        '## [Unreleased]',
        '',
        '- **kernel** (#1) — Do it, not breaking ([step](docs/upgrading.md#do-the-thing)).',
      ),
      stepGuide('Do the thing'),
    );
    expect(lowerCase).toHaveLength(1);
    expect(lowerCase[0]?.message).toContain('which is not labelled');

    const middle = findUnlabelledUpgradeSteps(
      changelog(
        '# Changelog',
        '',
        '## [Unreleased]',
        '',
        '- **kernel** (#1) — Do it, **BREAKING — kernel** ([step](docs/upgrading.md#do-the-thing)).',
      ),
      stepGuide('Do the thing'),
    );
    expect(middle).toHaveLength(1);
    expect(middle[0]?.message).toContain('which is not labelled');
  });

  it('passes when only the second of two linking entries is labelled', () => {
    const findings = findUnlabelledUpgradeSteps(
      changelog(
        '# Changelog',
        '',
        '## [Unreleased]',
        '',
        '- **kernel** (#1) — Do it ([step](docs/upgrading.md#do-the-thing)).',
        '- **BREAKING — kernel** (#2) — Do it too ([step](docs/upgrading.md#do-the-thing)).',
      ),
      stepGuide('Do the thing'),
    );
    expect(findings).toEqual([]);
  });

  it('does not count a link to an anchor that is a prefix of the step anchor', () => {
    const findings = findUnlabelledUpgradeSteps(
      changelog(
        '# Changelog',
        '',
        '## [Unreleased]',
        '',
        '- **BREAKING — kernel** (#1) — Do it ([step](docs/upgrading.md#omit-delayms)).',
      ),
      stepGuide('Omit `delayMs` instead'),
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]?.message).toContain('is not linked from an Unreleased CHANGELOG entry');
    expect(findings[0]?.message).toContain('docs/upgrading.md#omit-delayms-instead');
  });

  it('gives a repeated heading different anchors and requires the Unreleased one', () => {
    const repeated = guide(
      '# Upgrading',
      '',
      '## Unreleased',
      '',
      '### Do the thing',
      '',
      '## 0.14.0',
      '',
      '### Do the thing',
    );
    const labelled = findUnlabelledUpgradeSteps(
      changelog(
        '# Changelog',
        '',
        '## [Unreleased]',
        '',
        '- **BREAKING — kernel** (#1) — Do it ([step](docs/upgrading.md#do-the-thing)).',
      ),
      repeated,
    );
    expect(labelled).toEqual([]);

    const releasedAnchor = findUnlabelledUpgradeSteps(
      changelog(
        '# Changelog',
        '',
        '## [Unreleased]',
        '',
        '- **BREAKING — kernel** (#1) — Do it ([step](docs/upgrading.md#do-the-thing-1)).',
      ),
      repeated,
    );
    expect(releasedAnchor).toHaveLength(1);
    expect(releasedAnchor[0]?.message).toContain(
      'is not linked from an Unreleased CHANGELOG entry',
    );
  });

  it('does not let a labelled entry in a released section answer an Unreleased step', () => {
    const findings = findUnlabelledUpgradeSteps(
      changelog(
        '# Changelog',
        '',
        '## [Unreleased]',
        '',
        '## [0.14.0] — 2026-12-24',
        '',
        '- **BREAKING — kernel** (#1) — Do it ([step](docs/upgrading.md#do-the-thing)).',
      ),
      stepGuide('Do the thing'),
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]?.message).toContain('is not linked from an Unreleased CHANGELOG entry');
  });

  it('does not check a step in a released guide section', () => {
    const findings = findUnlabelledUpgradeSteps(
      changelog('# Changelog', '', '## [Unreleased]'),
      guide('# Upgrading', '', '## 0.14.0', '', '### Do the thing'),
    );
    expect(findings).toEqual([]);
  });

  it('treats fenced ### and - lines as neither steps nor entries', () => {
    const findings = findUnlabelledUpgradeSteps(
      changelog(
        '# Changelog',
        '',
        '## [Unreleased]',
        '',
        '```markdown',
        '- **BREAKING — kernel** (#1) — Do it ([step](docs/upgrading.md#do-the-thing)).',
        '```',
      ),
      guide(
        '# Upgrading',
        '',
        '## Unreleased',
        '',
        '### Do the thing',
        '',
        '```markdown',
        '### Fake step',
        '```',
      ),
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]?.message).toContain('Upgrade step "Do the thing"');
  });

  it('gives nothing when either file has no Unreleased section', () => {
    expect(
      findUnlabelledUpgradeSteps(
        changelog('# Changelog', '', '## [0.14.0] — 2026-12-24', '', '- **kernel** (#1) — Do it.'),
        guide('# Upgrading', '', '## 0.14.0', '', '### Do the thing'),
      ),
    ).toEqual([]);
    expect(
      findUnlabelledUpgradeSteps(
        changelog('# Changelog', '', '## [Unreleased]', '', '- **kernel** (#1) — Do it.'),
        guide('# Upgrading', '', '## 0.14.0', '', '### Do the thing'),
      ),
    ).toEqual([]);
  });

  it('reports an unlabelled Unreleased step through the script entry point', async () => {
    const base = await tempDir({ prefix: 'docs-upgrade-labels-' });
    try {
      await mkdir(`${base}/docs`, { recursive: true });
      // runDocsMain reads the shipping version from this manifest after the
      // document checks, so the fixture holds it too.
      await mkdir(`${base}/packages/kernel`, { recursive: true });
      await writeFile(`${base}/packages/kernel/deno.json`, '{"version": "0.14.1"}\n');
      await writeFile(
        `${base}/CHANGELOG.md`,
        changelog('# Changelog', '', '## [Unreleased]', '', '- **kernel** (#1) — Do it.') + '\n',
      );
      await writeFile(`${base}/docs/upgrading.md`, stepGuide('Do the thing') + '\n');
      const output = await runProcess(
        process.execPath,
        [
          '--import',
          fileURLToPath(new URL('../scripts/lib/source-register.ts', import.meta.url)),
          fileURLToPath(new URL('../scripts/check-docs.ts', import.meta.url)),
          'CHANGELOG.md',
          'docs/upgrading.md',
        ],
        { cwd: base },
      );
      expect(output.code).toBe(1);
      expect(output.stderr).toContain(
        'Upgrade step "Do the thing" is not linked from an Unreleased CHANGELOG entry.',
      );
    } finally {
      await rm(base, { recursive: true });
    }
  });
});

describe('documentation gate — script subprocess integration', () => {
  it('check-docs.ts main() exits 0 on a single good file', async () => {
    const cmd = runProcess(process.execPath, [
      '--import',
      './scripts/lib/source-register.ts',
      'scripts/check-docs.ts',
      'README.md',
    ]);
    const output = await cmd;
    expect(output.code).toBe(0);
  });

  it('check-docs.ts main() default scan exits 0 on the real repository', async () => {
    const cmd = runProcess(process.execPath, [
      '--import',
      './scripts/lib/source-register.ts',
      'scripts/check-docs.ts',
    ]);
    const output = await cmd;
    expect(output.code).toBe(0);
  });

  it('check-docs.ts main() exits 1 on a file with a broken anchor', async () => {
    const tmpPath = '.tmp/broken-anchor.md';
    await mkdir('.tmp', { recursive: true });
    await writeFile(tmpPath, '# T\n\n## A\n\nSee [B](#nope).\n');
    try {
      const cmd = runProcess(process.execPath, [
        '--import',
        './scripts/lib/source-register.ts',
        'scripts/check-docs.ts',
        tmpPath,
      ]);
      const output = await cmd;
      expect(output.code).toBe(1);
    } finally {
      await rm(tmpPath);
    }
  });
});

describe('documentation gate — package README navigation', () => {
  const anchors = new Set(['storage-setu-tsstorage-plugin', 'api-reference-setu-tscommon']);
  const BASE = 'https://github.com/setu-ts/setu-ts/blob/main/PUBLIC_API.md';

  it('accepts an absolute link carrying an anchor that exists', () => {
    const readme = `# x\n\nSee [PUBLIC_API.md](${BASE}#storage-setu-tsstorage-plugin).\n`;

    expect(checkReadmeApiLink('packages/storage-plugin/README.md', readme, anchors)).toEqual([]);
  });

  it('rejects a bare link, which lands at the top of an 8,000-line document', () => {
    const readme = `# x\n\nSee [PUBLIC_API.md](${BASE}).\n`;

    const findings = checkReadmeApiLink('packages/storage-plugin/README.md', readme, anchors);

    expect(findings.length).toBe(1);
    expect(findings[0]?.message).toContain('carries no anchor');
  });

  it('rejects an anchor that matches no heading', () => {
    const readme = `# x\n\nSee [PUBLIC_API.md](${BASE}#storage-renamed).\n`;

    const findings = checkReadmeApiLink('packages/storage-plugin/README.md', readme, anchors);

    expect(findings.length).toBe(1);
    expect(findings[0]?.message).toContain('matches no heading');
  });

  /**
   * JSR resolves a README's relative links against `jsr.io/@setu-ts/`, so this
   * form returns a 400 on the package page. `sdk` and `static-plugin` both
   * shipped it, and the local-link checker cannot see the class at all because
   * these links are absolute `https://` URLs it skips as external.
   */
  it('rejects a relative link to a repository document', () => {
    const readme = '# x\n\nSee [Public API](../../PUBLIC_API.md#storage-setu-tsstorage-plugin).\n';

    const findings = checkReadmeApiLink('packages/sdk/README.md', readme, anchors);

    expect(findings.some((f) => f.message.includes('400 on the package page'))).toBe(true);
  });

  it('rejects a README with no link at all', () => {
    const findings = checkReadmeApiLink('packages/x/README.md', '# x\n\nNothing.\n', anchors);

    expect(findings.length).toBe(1);
    expect(findings[0]?.message).toContain('No link to PUBLIC_API.md');
  });

  it('collects anchors at every heading depth, ignoring fenced text', () => {
    const source = [
      '## Storage (`@setu-ts/storage-plugin`)',
      '',
      '### Starter exports and option arms',
      '',
      '```markdown',
      '## Not A Real Heading',
      '```',
    ].join('\n');

    const found = publicApiAnchors(source);

    expect(found.has('storage-setu-tsstorage-plugin')).toBe(true);
    expect(found.has('starter-exports-and-option-arms')).toBe(true);
    expect(found.has('not-a-real-heading')).toBe(false);
  });
});

describe('package exports table', () => {
  const payload = {
    nodes: {
      'file:///repo/packages/cache-plugin/src/index.ts': {
        symbols: [
          {
            name: 'CachePlugin',
            declarations: [{ kind: 'function', declarationKind: 'export' }],
          },
          // Re-exported from common: `deno doc` reports `reference` here.
          {
            name: 'ICacheStore',
            declarations: [{ kind: 'reference', declarationKind: 'export' }],
          },
          // Private declarations must not reach the table.
          {
            name: 'internalHelper',
            declarations: [{ kind: 'function', declarationKind: 'private' }],
          },
        ],
      },
      'file:///repo/packages/common/src/index.ts': {
        symbols: [
          {
            name: 'ICacheStore',
            declarations: [{ kind: 'interface', declarationKind: 'export' }],
          },
        ],
      },
    },
  };

  it('maps deno doc kinds to the words the table uses', () => {
    expect(kindLabel('typeAlias')).toBe('type');
    expect(kindLabel('variable')).toBe('const');
    // An unknown kind passes through rather than being silently dropped.
    expect(kindLabel('somethingNew')).toBe('somethingNew');
  });

  /**
   * `deno doc` reports a re-export as `reference` even when the declaring file
   * is in the same batch, which put "`ICacheStore` | reference" — a word from
   * the tool's internals — into 132 README rows.
   */
  it('resolves a re-exported symbol to its declaring kind, never `reference`', () => {
    const index = buildKindIndex(payload);
    const symbols = symbolsForFile(
      payload,
      'file:///repo/packages/cache-plugin/src/index.ts',
      index,
    );

    expect(index.get('ICacheStore')).toBe('interface');
    expect(symbols.find((s) => s.name === 'ICacheStore')?.kind).toBe('interface');
    expect(symbols.some((s) => s.kind === 'reference')).toBe(false);
  });

  it('without the index the unresolved kind survives, so the index is load-bearing', () => {
    const symbols = symbolsForFile(payload, 'file:///repo/packages/cache-plugin/src/index.ts');

    expect(symbols.find((s) => s.name === 'ICacheStore')?.kind).toBe('reference');
  });

  it('omits non-exported declarations and unknown files', () => {
    const symbols = symbolsForFile(payload, 'file:///repo/packages/cache-plugin/src/index.ts');

    expect(symbols.some((s) => s.name === 'internalHelper')).toBe(false);
    expect(symbolsForFile(payload, 'file:///repo/nope.ts')).toEqual([]);
  });

  it('renders one table per entrypoint, heading each only when there are several', () => {
    const single = renderExportsTable([
      { specifier: '@setu-ts/kernel', symbols: [{ name: 'createApplication', kind: 'function' }] },
    ]);
    expect(single).toContain('| `createApplication` | function |');
    expect(single).not.toContain('### `@setu-ts/kernel`');

    const multi = renderExportsTable([
      { specifier: '@setu-ts/runtime', symbols: [{ name: 'RuntimePlugin', kind: 'function' }] },
      {
        specifier: '@setu-ts/runtime/worker',
        symbols: [{ name: 'defineWorkerTask', kind: 'function' }],
      },
    ]);
    expect(multi).toContain('### `@setu-ts/runtime/worker`');
  });

  it('round-trips: a rendered table parses back to what it claimed', () => {
    const groups = [
      {
        specifier: '@setu-ts/cache-plugin',
        symbols: [
          { name: 'CachePlugin', kind: 'function' },
          { name: 'ICacheStore', kind: 'interface' },
        ],
      },
    ];
    const readme = `# x\n\n${renderExportsTable(groups)}\n\n## Full API\n\nlink\n`;

    expect(parseExportsTable(readme)).toEqual(
      new Set(['CachePlugin function', 'ICacheStore interface']),
    );
    expect(diffExportsTable(readme, groups)).toEqual([]);
  });

  it('reports an omitted export, a fabricated one, and a missing section', () => {
    const groups = [
      { specifier: '@setu-ts/cache-plugin', symbols: [{ name: 'CachePlugin', kind: 'function' }] },
    ];

    const omitted = '# x\n\n## Exports\n\n| Export | Kind |\n| --- | --- |\n\n## Full API\n';
    expect(diffExportsTable(omitted, groups)[0]).toContain('omits 1: CachePlugin (function)');

    const fabricated =
      '# x\n\n## Exports\n\n| Export | Kind |\n| --- | --- |\n' +
      '| `CachePlugin` | function |\n| `Ghost` | class |\n\n## Full API\n';
    expect(diffExportsTable(fabricated, groups)[0]).toContain('do not exist: Ghost (class)');

    expect(diffExportsTable('# x\n\nNo table.\n', groups)).toEqual(['has no `## Exports` section']);
  });

  it('does not count a table the README keeps after the generated note', () => {
    // The section ends after the generated note's
    // paragraph — the shared `exportsSectionEnd`. The old reader sliced up to
    // the next `## ` heading, so the developer's table below a `###`
    // subsection was counted as a claimed export.
    const groups = [
      { specifier: '@setu-ts/cache-plugin', symbols: [{ name: 'CachePlugin', kind: 'function' }] },
    ];
    const readme = [
      '# x',
      '',
      renderExportsTable(groups),
      '',
      '### Deploying',
      '',
      'Run the migration before the first deploy.',
      '',
      '| Command | Purpose |',
      '| --- | --- |',
      '| `deploy` | script |',
      '',
      '## Full API',
      '',
    ].join('\n');

    expect(parseExportsTable(readme)).toEqual(new Set(['CachePlugin function']));
  });

  it('reads a multi-specifier section whose ### sub-headings are the renderer own', () => {
    // The rendered section carries `###` specifier sub-headings of its own
    // before the note; the shared scan consumes them as section lines. The
    // note is the last line here, so the scan also ends at end of file.
    const groups = [
      { specifier: '@setu-ts/runtime', symbols: [{ name: 'RuntimePlugin', kind: 'function' }] },
      {
        specifier: '@setu-ts/runtime/worker',
        symbols: [{ name: 'defineWorkerTask', kind: 'function' }],
      },
    ];
    const readme = `# x\n\n${renderExportsTable(groups)}`;

    expect(parseExportsTable(readme)).toEqual(
      new Set(['RuntimePlugin function', 'defineWorkerTask function']),
    );
  });
});

describe('package exports table — malformed payload branches', () => {
  /**
   * `deno doc --json` is an external contract, so the extractor must survive
   * shapes it does not expect rather than throwing mid-gate. Each case here is
   * a field the payload can legitimately omit.
   */
  it('skips a symbol with no name, no declarations, or an untyped declaration', () => {
    const payload = {
      nodes: {
        'file:///repo/a.ts': {
          symbols: [
            { declarations: [{ kind: 'function', declarationKind: 'export' }] }, // no name
            { name: 'NoDecls' }, // no declarations
            { name: 'NoKind', declarations: [{ declarationKind: 'export' }] }, // no kind
            { name: 'Real', declarations: [{ kind: 'function', declarationKind: 'export' }] },
          ],
        },
      },
    };

    expect(symbolsForFile(payload, 'file:///repo/a.ts')).toEqual([
      { name: 'Real', kind: 'function' },
    ]);
    expect([...buildKindIndex(payload).keys()]).toEqual(['Real']);
  });

  it('tolerates an empty payload and a node with no symbols', () => {
    expect([...buildKindIndex({}).keys()]).toEqual([]);
    expect([...buildKindIndex({ nodes: { 'file:///repo/a.ts': {} } }).keys()]).toEqual([]);
  });

  it('keeps the first resolved kind when a name appears in several files', () => {
    const payload = {
      nodes: {
        'file:///repo/a.ts': {
          symbols: [{ name: 'Dup', declarations: [{ kind: 'interface' }] }],
        },
        'file:///repo/b.ts': {
          symbols: [{ name: 'Dup', declarations: [{ kind: 'class' }] }],
        },
      },
    };

    expect(buildKindIndex(payload).get('Dup')).toBe('interface');
  });

  it('parses a table that runs to end of file with no following heading', () => {
    const readme = '# x\n\n## Exports\n\n| Export | Kind |\n| --- | --- |\n| `A` | function |\n';

    expect(parseExportsTable(readme)).toEqual(new Set(['A function']));
  });
});

describe('documentation gate — generated API tree links', () => {
  /**
   * `docs/api/` is generated and gitignored, so it is ABSENT on every clean
   * checkout and present on any machine that has run `pnpm run docs:api`.
   *
   * The bare site-root link `[Generated API Documentation](./api/)` in
   * `docs/README.md` normalises to `docs/api` — no trailing slash — which the
   * generated-tree guard tested with `startsWith('docs/api/')` did not match.
   * The link fell through to ordinary directory resolution and failed on any
   * tree where the output had not been generated. Locally it always passed;
   * CI failed on the first clean checkout. These cases pin both states.
   */
  const generatedPages = new Set(['docs/api/index.html', 'docs/api/modules/kernel_src.html']);

  it('resolves the bare site root to the generated index, tree absent or not', async () => {
    const source = '# Docs\n\n- [Generated API Documentation](./api/)\n';

    // `allFiles` deliberately contains no docs/api entry: the CI condition.
    const findings = await checkLocalLinks(
      'docs/README.md',
      source,
      ['docs/README.md'],
      generatedPages,
    );

    expect(findings).toEqual([]);
  });

  /**
   * The discriminating case, and the only one that can be.
   *
   * `checkLocalLinks` falls back to a disk stat, and `docs/api/` exists on any
   * machine that has run `pnpm run docs:api` — so a test asserting the bare
   * root RESOLVES passes with or without the fix locally, for the wrong reason.
   * That is the same warm-state trap the bug itself came from.
   *
   * Routing the bare root through the generated-page set inverts it: given a
   * page set that does NOT contain the index, the fixed guard REJECTS the link,
   * while the old `startsWith('docs/api/')` guard misses it, falls through to
   * the disk, finds the real directory, and reports nothing. So this fails
   * without the fix on a machine where the tree EXISTS — precisely where the
   * original defect was invisible.
   */
  it('validates the bare site root against the page set, not the filesystem', async () => {
    const source = '# Docs\n\n- [Generated API Documentation](./api/)\n';
    const withoutIndex = new Set(['docs/api/modules/kernel_src.html']);

    const findings = await checkLocalLinks(
      'docs/README.md',
      source,
      ['docs/README.md'],
      withoutIndex,
    );

    expect(findings.length).toBe(1);
    expect(findings[0]?.message).toContain('does not resolve to a known generated page');
  });

  it('accepts the site root written without a trailing slash', async () => {
    const source = '# Docs\n\n- [API](./api)\n';

    expect(
      await checkLocalLinks('docs/README.md', source, ['docs/README.md'], generatedPages),
    ).toEqual([]);
  });

  it('still rejects a generated page that the manifest cannot produce', async () => {
    const source = '# Docs\n\n- [Ghost](./api/modules/no-such-package_src.html)\n';

    const findings = await checkLocalLinks(
      'docs/README.md',
      source,
      ['docs/README.md'],
      generatedPages,
    );

    expect(findings.length).toBe(1);
    expect(findings[0]?.message).toContain('does not resolve to a known generated page');
  });

  it('does not extend the exemption to any other missing directory', async () => {
    const source = '# Docs\n\n- [Nope](./nonexistent-dir/)\n';

    const findings = await checkLocalLinks(
      'docs/README.md',
      source,
      ['docs/README.md'],
      generatedPages,
    );

    expect(findings.length).toBe(1);
    expect(findings[0]?.message).toContain('does not resolve to an existing file or directory');
  });

  it('skips generated links entirely when the page set is unavailable', async () => {
    const source = '# Docs\n\n- [API](./api/)\n- [Ghost](./api/ghost/index.html)\n';

    expect(await checkLocalLinks('docs/README.md', source, ['docs/README.md'], null)).toEqual([]);
  });
});

describe('documentation gate — install-snippet versions', () => {
  /**
   * Builds a one-document map.
   *
   * @param file - The document's path
   * @param source - Its contents
   * @returns The map `checkInstallVersions` takes
   */
  function doc(file: string, source: string): Map<string, string> {
    return new Map([[file, source]]);
  }

  // `packages/sdk/README.md` sat two releases behind while every gate stayed
  // green — and the command in it WORKS, because a stale-but-real version still
  // resolves on JSR. That is exactly why nothing else catches this.
  it('reports an install line naming a version the workspace no longer ships', () => {
    const findings = checkInstallVersions(
      doc('packages/sdk/README.md', 'deno add jsr:@setu-ts/sdk@^0.1.0-alpha.4\n'),
      '0.1.0-alpha.6',
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]?.line).toBe(1);
    expect(findings[0]?.message).toContain('0.1.0-alpha.4');
    expect(findings[0]?.message).toContain('0.1.0-alpha.6');
  });

  it('accepts a reference to the shipping version, with or without the caret', () => {
    const source =
      'deno add jsr:@setu-ts/kernel@^0.1.0-alpha.6\n' + 'jsr:@setu-ts/common@0.1.0-alpha.6\n';
    expect(checkInstallVersions(doc('README.md', source), '0.1.0-alpha.6')).toEqual([]);
  });

  // A changelog states what a PAST release did and a runbook walks through one as
  // a worked example; rewriting either to the current version would falsify it.
  it('leaves the documents whose old versions are a record alone', () => {
    for (const file of ['CHANGELOG.md', 'docs/releasing.md', 'plans/milestone-1.md']) {
      const findings = checkInstallVersions(
        doc(file, 'deno add jsr:@setu-ts/sdk@^0.1.0-alpha.1\n'),
        '0.1.0-alpha.6',
      );
      expect(findings).toEqual([]);
    }
  });

  it('reads a path written with a leading ./ as the same document', () => {
    const findings = checkInstallVersions(
      doc('./CHANGELOG.md', 'jsr:@setu-ts/sdk@^0.1.0-alpha.1\n'),
      '0.1.0-alpha.6',
    );
    expect(findings).toEqual([]);
  });

  // Only this project's own packages: a guide legitimately pins third-party
  // versions, and a gate that rewrote those would be worse than none.
  it('ignores a specifier that is not a @setu-ts package', () => {
    const source = 'npm:@bufbuild/buf@^1.57\njsr:@std/expect@^1.0.0\n';
    expect(checkInstallVersions(doc('docs/guide.md', source), '0.1.0-alpha.6')).toEqual([]);
  });

  it('reports every stale reference in a document, with its own line', () => {
    const source =
      'one: jsr:@setu-ts/cli@^0.1.0-alpha.5\n\nthree: jsr:@setu-ts/sdk@^0.1.0-alpha.3\n';
    const findings = checkInstallVersions(doc('docs/cli.md', source), '0.1.0-alpha.6');
    expect(findings.map((finding) => finding.line)).toEqual([1, 3]);
  });

  // This checker reads its own regex, so the 0.2.x line has to be proven HERE
  // and not only through the bare-claim checker beside it. Both were silently
  // matching nothing before the alternation was widened.
  it('reads the post-alpha 0.2.x line in a package specifier', () => {
    const stale = checkInstallVersions(
      doc('README.md', 'deno add jsr:@setu-ts/kernel@^0.2.0\n'),
      '0.2.1',
    );
    expect(stale).toHaveLength(1);
    expect(stale[0]?.message).toContain('0.2.0');
    expect(
      checkInstallVersions(doc('README.md', 'deno add jsr:@setu-ts/kernel@^0.2.0\n'), '0.2.0'),
    ).toEqual([]);
  });

  // Opening the 0.3 line. Each minor is named explicitly in the alternation, so
  // a new one is unproven until asserted here — and the failure mode is a
  // SILENT PASS, not a red run: an unnamed line matches nothing and every stale
  // reference in the tree goes invisible. The 0.2 case beside this one must keep
  // passing too, since reading the OUTGOING line is what reports the references
  // a version bump still has to move.
  it('reads the post-alpha 0.3.x line, and still reads 0.2.x as stale beside it', () => {
    // MUST be a stale-WITHIN-0.3 case. Asserting that `^0.3.0` is clean at
    // 0.3.0 proves nothing: a pattern that matches 0.3 nowhere reports nothing
    // and passes too. Only a 0.3.x reference the gate has to REPORT can tell
    // the widened alternation from the narrow one.
    const withinLine = checkInstallVersions(
      doc('README.md', 'deno add jsr:@setu-ts/kernel@^0.3.0\n'),
      '0.3.1',
    );
    expect(withinLine).toHaveLength(1);
    expect(withinLine[0]?.message).toContain('0.3.0');
    expect(withinLine[0]?.message).toContain('0.3.1');

    expect(
      checkInstallVersions(doc('README.md', 'deno add jsr:@setu-ts/kernel@^0.3.0\n'), '0.3.0'),
    ).toEqual([]);

    const outgoing = checkInstallVersions(
      doc('README.md', 'deno add jsr:@setu-ts/kernel@^0.2.0\n'),
      '0.3.0',
    );
    expect(outgoing).toHaveLength(1);
    expect(outgoing[0]?.message).toContain('0.2.0');
    expect(outgoing[0]?.message).toContain('0.3.0');
  });

  // Opening the 0.4 line, for the same reason the 0.3 case above exists: each
  // minor is named explicitly, so an unnamed one makes this gate match nothing
  // and pass while every stale reference in the tree goes unreported.
  it('reads the post-alpha 0.4.x line, and still reads 0.3.x as stale beside it', () => {
    // Stale WITHIN 0.4. `^0.4.0` clean at 0.4.0 is satisfied by a gate that
    // reads no 0.4 at all, so only a reference the gate must REPORT
    // distinguishes the widened alternation from the narrow one.
    const withinLine = checkInstallVersions(
      doc('README.md', 'deno add jsr:@setu-ts/kernel@^0.4.0\n'),
      '0.4.1',
    );
    expect(withinLine).toHaveLength(1);
    expect(withinLine[0]?.message).toContain('0.4.0');
    expect(withinLine[0]?.message).toContain('0.4.1');

    expect(
      checkInstallVersions(doc('README.md', 'deno add jsr:@setu-ts/kernel@^0.4.0\n'), '0.4.0'),
    ).toEqual([]);

    // The OUTGOING line is what names the references this release still has to
    // move, so it must keep reading 0.3 after the widening.
    const outgoing = checkInstallVersions(
      doc('README.md', 'deno add jsr:@setu-ts/kernel@^0.3.0\n'),
      '0.4.0',
    );
    expect(outgoing).toHaveLength(1);
    expect(outgoing[0]?.message).toContain('0.3.0');
    expect(outgoing[0]?.message).toContain('0.4.0');
  });

  // Opening the 0.5 line. Same reason as 0.3 and 0.4 above, and the reason it
  // is asserted rather than assumed: the alternation names each minor, so the
  // release that forgets to add one turns this gate GREEN over a tree full of
  // stale references. A silent pass, not a red run.
  it('reads the post-alpha 0.5.x line, and still reads 0.4.x as stale beside it', () => {
    // Stale WITHIN 0.5 — the only case that discriminates. `^0.5.0` clean at
    // 0.5.0 passes just as well when the gate reads no 0.5 at all.
    const withinLine = checkInstallVersions(
      doc('README.md', 'deno add jsr:@setu-ts/kernel@^0.5.0\n'),
      '0.5.1',
    );
    expect(withinLine).toHaveLength(1);
    expect(withinLine[0]?.message).toContain('0.5.0');
    expect(withinLine[0]?.message).toContain('0.5.1');

    expect(
      checkInstallVersions(doc('README.md', 'deno add jsr:@setu-ts/kernel@^0.5.0\n'), '0.5.0'),
    ).toEqual([]);

    // The OUTGOING line names the references this release still has to move,
    // so it must keep reading 0.4 after the widening.
    const outgoing = checkInstallVersions(
      doc('README.md', 'deno add jsr:@setu-ts/kernel@^0.4.0\n'),
      '0.5.0',
    );
    expect(outgoing).toHaveLength(1);
    expect(outgoing[0]?.message).toContain('0.4.0');
    expect(outgoing[0]?.message).toContain('0.5.0');
  });

  it('treats a jsx fence as compilable TypeScript, written as .tsx', async () => {
    const { TS_ALIASES, fenceExtension } = await import('./fixtures/snippets/fence-engine.ts');
    // `fenceExtension` knew about `jsx` while `TS_ALIASES` did not, so such a
    // fence was filtered out before its extension could be chosen — skipped by
    // every compiler and by the forbidden-API scan.
    expect(TS_ALIASES.has('jsx')).toBe(true);
    expect(fenceExtension('jsx')).toBe('tsx');
    expect(fenceExtension('tsx')).toBe('tsx');
    expect(fenceExtension('typescript')).toBe('ts');
  });

  it('reads the post-alpha 0.14.x line, and still reads 0.13.x as stale beside it', () => {
    // Stale WITHIN 0.14 — the only case that discriminates.
    const withinLine = checkInstallVersions(
      doc('README.md', 'npm install @setu-ts/kernel@^0.14.0\n'),
      '0.14.1',
    );
    expect(withinLine).toHaveLength(1);
    expect(withinLine[0]?.message).toContain('0.14.0');
    expect(withinLine[0]?.message).toContain('0.14.1');

    expect(
      checkInstallVersions(doc('README.md', 'npm install @setu-ts/kernel@^0.14.0\n'), '0.14.0'),
    ).toEqual([]);

    const outgoing = checkInstallVersions(
      doc('README.md', 'npm install @setu-ts/kernel@^0.13.0\n'),
      '0.14.0',
    );
    expect(outgoing).toHaveLength(1);
    expect(outgoing[0]?.message).toContain('0.13.0');
    expect(outgoing[0]?.message).toContain('0.14.0');
  });

  it('reads the post-alpha 0.13.x line, and still reads 0.12.x as stale beside it', () => {
    // Stale WITHIN 0.13 — the only case that discriminates.
    const withinLine = checkInstallVersions(
      doc('README.md', 'npm install @setu-ts/kernel@^0.13.0\n'),
      '0.13.1',
    );
    expect(withinLine).toHaveLength(1);
    expect(withinLine[0]?.message).toContain('0.13.0');
    expect(withinLine[0]?.message).toContain('0.13.1');

    expect(
      checkInstallVersions(doc('README.md', 'npm install @setu-ts/kernel@^0.13.0\n'), '0.13.0'),
    ).toEqual([]);

    const outgoing = checkInstallVersions(
      doc('README.md', 'npm install @setu-ts/kernel@^0.12.0\n'),
      '0.13.0',
    );
    expect(outgoing).toHaveLength(1);
    expect(outgoing[0]?.message).toContain('0.12.0');
    expect(outgoing[0]?.message).toContain('0.13.0');
  });

  it('reads the post-alpha 0.12.x line, and still reads 0.11.x as stale beside it', () => {
    // Stale WITHIN 0.12 — the only case that discriminates.
    const withinLine = checkInstallVersions(
      doc('README.md', 'npm install @setu-ts/kernel@^0.12.0\n'),
      '0.12.1',
    );
    expect(withinLine).toHaveLength(1);
    expect(withinLine[0]?.message).toContain('0.12.0');
    expect(withinLine[0]?.message).toContain('0.12.1');

    expect(
      checkInstallVersions(doc('README.md', 'npm install @setu-ts/kernel@^0.12.0\n'), '0.12.0'),
    ).toEqual([]);

    const outgoing = checkInstallVersions(
      doc('README.md', 'npm install @setu-ts/kernel@^0.11.0\n'),
      '0.12.0',
    );
    expect(outgoing).toHaveLength(1);
    expect(outgoing[0]?.message).toContain('0.11.0');
    expect(outgoing[0]?.message).toContain('0.12.0');
  });

  it('reads the post-alpha 0.11.x line, and still reads 0.10.x as stale beside it', () => {
    // Stale WITHIN 0.11 — the only case that discriminates.
    const withinLine = checkInstallVersions(
      doc('README.md', 'npm install @setu-ts/kernel@^0.11.0\n'),
      '0.11.1',
    );
    expect(withinLine).toHaveLength(1);
    expect(withinLine[0]?.message).toContain('0.11.0');
    expect(withinLine[0]?.message).toContain('0.11.1');

    expect(
      checkInstallVersions(doc('README.md', 'npm install @setu-ts/kernel@^0.11.0\n'), '0.11.0'),
    ).toEqual([]);

    const outgoing = checkInstallVersions(
      doc('README.md', 'npm install @setu-ts/kernel@^0.10.0\n'),
      '0.11.0',
    );
    expect(outgoing).toHaveLength(1);
    expect(outgoing[0]?.message).toContain('0.10.0');
    expect(outgoing[0]?.message).toContain('0.11.0');
  });

  it('reads the post-alpha 0.10.x line, and still reads 0.9.x as stale beside it', () => {
    // Stale WITHIN 0.10 — the only case that discriminates. 0.10 is the first
    // two-digit minor, so it must not be read as the 0.1 line either.
    const withinLine = checkInstallVersions(
      doc('README.md', 'npm install @setu-ts/kernel@^0.10.0\n'),
      '0.10.1',
    );
    expect(withinLine).toHaveLength(1);
    expect(withinLine[0]?.message).toContain('0.10.0');
    expect(withinLine[0]?.message).toContain('0.10.1');

    expect(
      checkInstallVersions(doc('README.md', 'npm install @setu-ts/kernel@^0.10.0\n'), '0.10.0'),
    ).toEqual([]);

    const outgoing = checkInstallVersions(
      doc('README.md', 'npm install @setu-ts/kernel@^0.9.0\n'),
      '0.10.0',
    );
    expect(outgoing).toHaveLength(1);
    expect(outgoing[0]?.message).toContain('0.9.0');
    expect(outgoing[0]?.message).toContain('0.10.0');
  });

  it('reads the post-alpha 0.9.x line, and still reads 0.8.x as stale beside it', () => {
    // Stale WITHIN 0.9 — the only case that discriminates. `^0.9.0` clean at
    // 0.9.0 passes just as well when the gate reads no 0.9 at all. 0.9 is the
    // first npm line, so the fixture is the npm install form.
    const withinLine = checkInstallVersions(
      doc('README.md', 'npm install @setu-ts/kernel@^0.9.0\n'),
      '0.9.1',
    );
    expect(withinLine).toHaveLength(1);
    expect(withinLine[0]?.message).toContain('0.9.0');
    expect(withinLine[0]?.message).toContain('0.9.1');

    expect(
      checkInstallVersions(doc('README.md', 'npm install @setu-ts/kernel@^0.9.0\n'), '0.9.0'),
    ).toEqual([]);

    const outgoing = checkInstallVersions(
      doc('README.md', 'deno add jsr:@setu-ts/kernel@^0.8.0\n'),
      '0.9.0',
    );
    expect(outgoing).toHaveLength(1);
    expect(outgoing[0]?.message).toContain('0.8.0');
    expect(outgoing[0]?.message).toContain('0.9.0');
  });

  it('reads the post-alpha 0.8.x line, and still reads 0.7.x as stale beside it', () => {
    // Stale WITHIN 0.8 — the only case that discriminates. `^0.8.0` clean at
    // 0.8.0 passes just as well when the gate reads no 0.8 at all.
    const withinLine = checkInstallVersions(
      doc('README.md', 'deno add jsr:@setu-ts/kernel@^0.8.0\n'),
      '0.8.1',
    );
    expect(withinLine).toHaveLength(1);
    expect(withinLine[0]?.message).toContain('0.8.0');
    expect(withinLine[0]?.message).toContain('0.8.1');

    expect(
      checkInstallVersions(doc('README.md', 'deno add jsr:@setu-ts/kernel@^0.8.0\n'), '0.8.0'),
    ).toEqual([]);

    const outgoing = checkInstallVersions(
      doc('README.md', 'deno add jsr:@setu-ts/kernel@^0.7.0\n'),
      '0.8.0',
    );
    expect(outgoing).toHaveLength(1);
    expect(outgoing[0]?.message).toContain('0.7.0');
    expect(outgoing[0]?.message).toContain('0.8.0');
  });

  it('reads the post-alpha 0.7.x line, and still reads 0.6.x as stale beside it', () => {
    // Stale WITHIN 0.7 — the only case that discriminates. `^0.7.0` clean at
    // 0.7.0 passes just as well when the gate reads no 0.7 at all, which is the
    // silent-green failure this constant exists to prevent.
    const withinLine = checkInstallVersions(
      doc('README.md', 'deno add jsr:@setu-ts/kernel@^0.7.0\n'),
      '0.7.1',
    );
    expect(withinLine).toHaveLength(1);
    expect(withinLine[0]?.message).toContain('0.7.0');
    expect(withinLine[0]?.message).toContain('0.7.1');

    expect(
      checkInstallVersions(doc('README.md', 'deno add jsr:@setu-ts/kernel@^0.7.0\n'), '0.7.0'),
    ).toEqual([]);

    // The OUTGOING line names the references this release still has to move,
    // so it must keep reading 0.6 after the widening.
    const outgoing = checkInstallVersions(
      doc('README.md', 'deno add jsr:@setu-ts/kernel@^0.6.0\n'),
      '0.7.0',
    );
    expect(outgoing).toHaveLength(1);
    expect(outgoing[0]?.message).toContain('0.6.0');
    expect(outgoing[0]?.message).toContain('0.7.0');
  });

  it('reads the post-alpha 0.6.x line, and still reads 0.5.x as stale beside it', () => {
    // Stale WITHIN 0.6 — the only case that discriminates. `^0.6.0` clean at
    // 0.6.0 passes just as well when the gate reads no 0.6 at all.
    const withinLine = checkInstallVersions(
      doc('README.md', 'deno add jsr:@setu-ts/kernel@^0.6.0\n'),
      '0.6.1',
    );
    expect(withinLine).toHaveLength(1);
    expect(withinLine[0]?.message).toContain('0.6.0');
    expect(withinLine[0]?.message).toContain('0.6.1');

    expect(
      checkInstallVersions(doc('README.md', 'deno add jsr:@setu-ts/kernel@^0.6.0\n'), '0.6.0'),
    ).toEqual([]);

    // The OUTGOING line names the references this release still has to move,
    // so it must keep reading 0.5 after the widening.
    const outgoing = checkInstallVersions(
      doc('README.md', 'deno add jsr:@setu-ts/kernel@^0.5.0\n'),
      '0.6.0',
    );
    expect(outgoing).toHaveLength(1);
    expect(outgoing[0]?.message).toContain('0.5.0');
    expect(outgoing[0]?.message).toContain('0.6.0');
  });

  // SemVer permits a hyphen inside a prerelease identifier and a `+` build
  // suffix, and JSR accepts both — so a narrower class truncates a legal
  // version and reports a correct reference as stale, the same defect one
  // shape further out.
  it('matches a hyphenated prerelease identifier and build metadata whole', () => {
    for (const version of ['0.2.1-rc-1', '0.2.1+build.7', '0.2.1-rc-1+build.7']) {
      expect(
        checkInstallVersions(
          doc('README.md', `deno add jsr:@setu-ts/kernel@^${version}\n`),
          version,
        ),
      ).toEqual([]);
    }
  });

  // A future `-rc`/`-beta` release stays a supported path. Capturing only the
  // `0.2.1` prefix of `0.2.1-rc.1` compares a truncated value against the
  // shipping one, so every CORRECT reference in the tree reports as stale.
  it('matches a 0.2.x prerelease whole rather than its stable prefix', () => {
    expect(
      checkInstallVersions(
        doc('README.md', 'deno add jsr:@setu-ts/kernel@^0.2.1-rc.1\n'),
        '0.2.1-rc.1',
      ),
    ).toEqual([]);
    const stale = checkInstallVersions(
      doc('README.md', 'deno add jsr:@setu-ts/kernel@^0.2.1-rc.1\n'),
      '0.2.1-rc.2',
    );
    expect(stale).toHaveLength(1);
  });
});

describe('documentation gate — bare version claims', () => {
  /**
   * Builds the one-document map the checker takes.
   *
   * @param file - Path the finding should carry
   * @param source - Document contents
   * @returns The map `checkVersionClaims` takes
   */
  function doc(file: string, source: string): Map<string, string> {
    return new Map([[file, source]]);
  }

  // Cutting 0.1.0-alpha.7 found four stale claims `checkInstallVersions` could
  // not see, because none carried a package name. This is the first line of
  // README.md — the first thing a reader reads.
  it('reports a status sentence naming a version the workspace no longer ships', () => {
    const findings = checkVersionClaims(
      doc('README.md', '**Status: all 47 packages are published in `v0.1.0-alpha.6`.**\n'),
      '0.1.0-alpha.7',
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]?.line).toBe(1);
    expect(findings[0]?.message).toContain('0.1.0-alpha.6');
    expect(findings[0]?.message).toContain('0.1.0-alpha.7');
  });

  it('reads a claim outside markdown, which is where a chart states its target', () => {
    const findings = checkVersionClaims(
      doc('k8s/chart/Chart.yaml', "version: 0.1.0\nappVersion: '0.1.0-alpha.6'\n"),
      '0.1.0-alpha.7',
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]?.line).toBe(2);
  });

  it('accepts the shipping version with or without the leading v', () => {
    const source = 'published in `v0.1.0-alpha.7`\n\npinned at 0.1.0-alpha.7\n';
    expect(checkVersionClaims(doc('README.md', source), '0.1.0-alpha.7')).toEqual([]);
  });

  // "`v0.1.0-alpha.5` renamed the project" is TRUE and must never be rewritten.
  // A bare version cannot be told apart from a current claim by its shape, so
  // the exemption is explicit rather than guessed from phrasing.
  it('skips a block carrying the history marker', () => {
    const source = '<!-- version:history --> `v0.1.0-alpha.5` renamed the project\n';
    expect(checkVersionClaims(doc('README.md', source), '0.1.0-alpha.7')).toEqual([]);
  });

  // `deno fmt` forces blank lines around an HTML comment, so an inline marker is
  // reformatted into its own block and would otherwise stop covering the
  // sentence it was attached to.
  it('lets a marker standing alone cover the block after it', () => {
    const source = '<!-- version:history -->\n\n`v0.1.0-alpha.5` renamed the project\n';
    expect(checkVersionClaims(doc('README.md', source), '0.1.0-alpha.7')).toEqual([]);
  });

  it('carries a standalone marker across a blockquote break, not only a blank line', () => {
    const source =
      '> [!IMPORTANT]\n> **Status: `v0.1.0-alpha.7`**\n>\n' +
      '> <!-- version:history -->\n>\n> `v0.1.0-alpha.5` renamed the project\n';
    expect(checkVersionClaims(doc('README.md', source), '0.1.0-alpha.7')).toEqual([]);
  });

  // Otherwise one marked paragraph would exempt everything below it.
  it('stops carrying after the block the standalone marker covers', () => {
    const source =
      '<!-- version:history -->\n\n`v0.1.0-alpha.5` renamed it\n\n' + 'ships `v0.1.0-alpha.6`\n';
    const findings = checkVersionClaims(doc('README.md', source), '0.1.0-alpha.7');
    expect(findings).toHaveLength(1);
    expect(findings[0]?.line).toBe(5);
  });

  // A marker sharing its block with prose exempts that block and nothing more.
  it('does not carry from a block holding more than the marker', () => {
    const source =
      '<!-- version:history --> `v0.1.0-alpha.5` renamed it\n\nships `v0.1.0-alpha.6`\n';
    const findings = checkVersionClaims(doc('README.md', source), '0.1.0-alpha.7');
    expect(findings).toHaveLength(1);
    expect(findings[0]?.line).toBe(3);
  });

  // The 0.1.0-alpha line and the 0.2.x line are both this project's, so both
  // must be readable. Moving to 0.2.0 without widening SHIPPED_VERSION_LINES
  // would leave every gate green while matching nothing at all.
  it('reads the post-alpha 0.2.x line as well as the alpha line', () => {
    const stale = checkVersionClaims(doc('README.md', 'ships `v0.2.0`\n'), '0.2.1');
    expect(stale).toHaveLength(1);
    expect(stale[0]?.message).toContain('0.2.0');

    const legacy = checkVersionClaims(doc('README.md', 'ships `v0.1.0-alpha.10`\n'), '0.2.0');
    expect(legacy).toHaveLength(1);
    expect(legacy[0]?.message).toContain('0.1.0-alpha.10');

    expect(checkVersionClaims(doc('README.md', 'ships `v0.2.0`\n'), '0.2.0')).toEqual([]);
  });

  // The bare-claim checker reads its own regex, so the 0.3 line has to be proven
  // here as well as in the specifier checker above — both matched nothing before
  // the alternation was widened for 0.2, and neither told anyone.
  it('reads the post-alpha 0.3.x line in a bare claim', () => {
    // Stale WITHIN the 0.3 line, for the reason given in the specifier test: an
    // equality-only assertion is satisfied by a gate that reads nothing.
    const withinLine = checkVersionClaims(doc('README.md', 'ships `v0.3.0`\n'), '0.3.1');
    expect(withinLine).toHaveLength(1);
    expect(withinLine[0]?.message).toContain('0.3.0');

    expect(checkVersionClaims(doc('README.md', 'ships `v0.3.0`\n'), '0.3.0')).toEqual([]);

    const outgoing = checkVersionClaims(doc('README.md', 'ships `v0.2.0`\n'), '0.3.0');
    expect(outgoing).toHaveLength(1);
    expect(outgoing[0]?.message).toContain('0.2.0');

    // The widening must not have bought the 0.3 line by loosening into
    // third-party territory: these are the corpus strings a general
    // `\d+.\d+.\d+` claims, re-checked at the new shipping version.
    const noise = 'drizzle-orm@0.45.2, version=0.0.4, bound to 127.0.0.1\n';
    expect(checkVersionClaims(doc('docs/guide.md', noise), '0.3.0')).toEqual([]);

    // And specifically for the digits the new arm added: every one of these
    // CONTAINS `0.3.N`, so they are the strings the widening could plausibly
    // have started claiming. The boundary lookarounds are what rejects them —
    // the noise case above uses 0.2-era digits and so cannot cover this.
    //
    // This lives HERE and not on `checkInstallVersions` deliberately. That
    // checker pins the version's position with a literal `@setu-ts/<pkg>@^`
    // prefix, so digits cannot precede it, and its `\d+` is greedy, so digits
    // cannot trail it either. Every false-positive case constructible there
    // passes with the boundaries deleted — measured, all three attempts — so
    // adding one would assert nothing while looking like coverage. Dropping
    // NOT_AFTER fails the case below, which is what makes it real.
    const threeNoise = 'bound to 127.0.3.1 and 10.0.3.2, requires foo 10.3.1, mask 192.0.3.9\n';
    expect(checkVersionClaims(doc('docs/guide.md', threeNoise), '0.3.0')).toEqual([]);
    expect(checkVersionClaims(doc('docs/guide.md', threeNoise), '0.3.1')).toEqual([]);
  });

  // The bare-claim checker reads its own copy of the alternation, so the 0.4
  // line is unproven here until asserted here — widening one checker does not
  // widen the other, and neither reports anything when it matches nothing.
  it('reads the post-alpha 0.4.x line in a bare claim', () => {
    const withinLine = checkVersionClaims(doc('README.md', 'ships `v0.4.0`\n'), '0.4.1');
    expect(withinLine).toHaveLength(1);
    expect(withinLine[0]?.message).toContain('0.4.0');

    expect(checkVersionClaims(doc('README.md', 'ships `v0.4.0`\n'), '0.4.0')).toEqual([]);

    const outgoing = checkVersionClaims(doc('README.md', 'ships `v0.3.0`\n'), '0.4.0');
    expect(outgoing).toHaveLength(1);
    expect(outgoing[0]?.message).toContain('0.3.0');

    // Every string here CONTAINS `0.4.N`, so they are what the new arm could
    // plausibly have started claiming; the boundary lookarounds are what
    // rejects them. The 0.3-era noise case above cannot cover these digits.
    const fourNoise = 'bound to 127.0.4.1 and 10.0.4.2, requires foo 10.4.1, mask 192.0.4.9\n';
    expect(checkVersionClaims(doc('docs/guide.md', fourNoise), '0.4.0')).toEqual([]);
    expect(checkVersionClaims(doc('docs/guide.md', fourNoise), '0.4.1')).toEqual([]);
  });

  // The bare-claim checker reads its own copy of the alternation, so the 0.5
  // line is unproven here until asserted here — widening one checker does not
  // widen the other, and neither reports anything when it matches nothing.
  it('reads the post-alpha 0.5.x line in a bare claim', () => {
    const withinLine = checkVersionClaims(doc('README.md', 'ships `v0.5.0`\n'), '0.5.1');
    expect(withinLine).toHaveLength(1);
    expect(withinLine[0]?.message).toContain('0.5.0');

    expect(checkVersionClaims(doc('README.md', 'ships `v0.5.0`\n'), '0.5.0')).toEqual([]);

    const outgoing = checkVersionClaims(doc('README.md', 'ships `v0.4.0`\n'), '0.5.0');
    expect(outgoing).toHaveLength(1);
    expect(outgoing[0]?.message).toContain('0.4.0');

    // Every string CONTAINS `0.5.N`, so these are what the new arm could
    // plausibly have started claiming; the boundary lookarounds reject them.
    // The 0.3- and 0.4-era noise cases cannot cover these digits.
    const fiveNoise = 'bound to 127.0.5.1 and 10.0.5.2, requires foo 10.5.1, mask 192.0.5.9\n';
    expect(checkVersionClaims(doc('docs/guide.md', fiveNoise), '0.5.0')).toEqual([]);
    expect(checkVersionClaims(doc('docs/guide.md', fiveNoise), '0.5.1')).toEqual([]);
  });

  // The alternation must survive reaching `0.10`, which is the one shape a
  // character class cannot hold: `0\.[23456]` reads `0.10` as `0.1` and then
  // fails on the second `0`, and adding `0` to the class keeps matching
  // nothing for that line while looking like the line was added. A silent pass
  // is exactly what this constant exists to prevent, so the representation is
  // asserted directly rather than left until the project gets there.
  it('can express a two-digit minor line, which a character class cannot', () => {
    const arm = new RegExp(`^(?:${postAlphaLineArm(['0.10'])})$`);

    expect(arm.test('0.10.0')).toBe(true);
    expect(arm.test('0.10.3')).toBe(true);
    expect(arm.test('0.10.0-rc.1')).toBe(true);

    // It must claim `0.10` WITHOUT also claiming `0.1`, which is a different
    // line and one this project shipped only as `0.1.0-alpha.N`.
    expect(arm.test('0.1.0')).toBe(false);
    expect(arm.test('0.100.0')).toBe(false);

    // And the shipped list still reads every line it names, one at a time.
    for (const minor of POST_ALPHA_MINOR_LINES) {
      const one = new RegExp(`^(?:${postAlphaLineArm([minor])})$`);
      expect(one.test(`${minor}.0`), `${minor} is unreadable`).toBe(true);
    }
  });

  // The bare-claim checker reads its own copy of the alternation, so the 0.6
  // line is unproven here until asserted here.
  it('reads the post-alpha 0.14.x line in a bare claim', () => {
    const withinLine = checkVersionClaims(doc('README.md', 'ships `v0.14.0`\n'), '0.14.1');
    expect(withinLine).toHaveLength(1);
    expect(withinLine[0]?.message).toContain('0.14.0');

    expect(checkVersionClaims(doc('README.md', 'ships `v0.14.0`\n'), '0.14.0')).toEqual([]);

    const outgoing = checkVersionClaims(doc('README.md', 'ships `v0.13.0`\n'), '0.14.0');
    expect(outgoing).toHaveLength(1);
    expect(outgoing[0]?.message).toContain('0.13.0');
  });

  it('reads the post-alpha 0.13.x line in a bare claim', () => {
    const withinLine = checkVersionClaims(doc('README.md', 'ships `v0.13.0`\n'), '0.13.1');
    expect(withinLine).toHaveLength(1);
    expect(withinLine[0]?.message).toContain('0.13.0');

    expect(checkVersionClaims(doc('README.md', 'ships `v0.13.0`\n'), '0.13.0')).toEqual([]);

    const outgoing = checkVersionClaims(doc('README.md', 'ships `v0.12.0`\n'), '0.13.0');
    expect(outgoing).toHaveLength(1);
    expect(outgoing[0]?.message).toContain('0.12.0');
  });

  it('reads the post-alpha 0.12.x line in a bare claim', () => {
    const withinLine = checkVersionClaims(doc('README.md', 'ships `v0.12.0`\n'), '0.12.1');
    expect(withinLine).toHaveLength(1);
    expect(withinLine[0]?.message).toContain('0.12.0');

    expect(checkVersionClaims(doc('README.md', 'ships `v0.12.0`\n'), '0.12.0')).toEqual([]);

    const outgoing = checkVersionClaims(doc('README.md', 'ships `v0.11.0`\n'), '0.12.0');
    expect(outgoing).toHaveLength(1);
    expect(outgoing[0]?.message).toContain('0.11.0');
  });

  it('reads the post-alpha 0.11.x line in a bare claim', () => {
    const withinLine = checkVersionClaims(doc('README.md', 'ships `v0.11.0`\n'), '0.11.1');
    expect(withinLine).toHaveLength(1);
    expect(withinLine[0]?.message).toContain('0.11.0');

    expect(checkVersionClaims(doc('README.md', 'ships `v0.11.0`\n'), '0.11.0')).toEqual([]);

    const outgoing = checkVersionClaims(doc('README.md', 'ships `v0.10.0`\n'), '0.11.0');
    expect(outgoing).toHaveLength(1);
    expect(outgoing[0]?.message).toContain('0.10.0');
  });

  it('reads the post-alpha 0.10.x line in a bare claim', () => {
    const withinLine = checkVersionClaims(doc('README.md', 'ships `v0.10.0`\n'), '0.10.1');
    expect(withinLine).toHaveLength(1);
    expect(withinLine[0]?.message).toContain('0.10.0');

    expect(checkVersionClaims(doc('README.md', 'ships `v0.10.0`\n'), '0.10.0')).toEqual([]);

    const outgoing = checkVersionClaims(doc('README.md', 'ships `v0.9.0`\n'), '0.10.0');
    expect(outgoing).toHaveLength(1);
    expect(outgoing[0]?.message).toContain('0.9.0');

    const tenNoise = 'bound to 127.0.10.1 and 10.0.10.2, requires foo 10.10.1\n';
    expect(checkVersionClaims(doc('README.md', tenNoise), '0.10.0')).toEqual([]);
  });

  it('reads the post-alpha 0.9.x line in a bare claim', () => {
    const withinLine = checkVersionClaims(doc('README.md', 'ships `v0.9.0`\n'), '0.9.1');
    expect(withinLine).toHaveLength(1);
    expect(withinLine[0]?.message).toContain('0.9.0');

    expect(checkVersionClaims(doc('README.md', 'ships `v0.9.0`\n'), '0.9.0')).toEqual([]);

    const outgoing = checkVersionClaims(doc('README.md', 'ships `v0.8.0`\n'), '0.9.0');
    expect(outgoing).toHaveLength(1);
    expect(outgoing[0]?.message).toContain('0.8.0');

    const nineNoise = 'bound to 127.0.9.1 and 10.0.9.2, requires foo 10.9.1, mask 192.0.9.9\n';
    expect(checkVersionClaims(doc('README.md', nineNoise), '0.9.0')).toEqual([]);
  });

  it('reads the post-alpha 0.8.x line in a bare claim', () => {
    const withinLine = checkVersionClaims(doc('README.md', 'ships `v0.8.0`\n'), '0.8.1');
    expect(withinLine).toHaveLength(1);
    expect(withinLine[0]?.message).toContain('0.8.0');

    expect(checkVersionClaims(doc('README.md', 'ships `v0.8.0`\n'), '0.8.0')).toEqual([]);

    const outgoing = checkVersionClaims(doc('README.md', 'ships `v0.7.0`\n'), '0.8.0');
    expect(outgoing).toHaveLength(1);
    expect(outgoing[0]?.message).toContain('0.7.0');

    const eightNoise = 'bound to 127.0.8.1 and 10.0.8.2, requires foo 10.8.1, mask 192.0.8.9\n';
    expect(checkVersionClaims(doc('README.md', eightNoise), '0.8.0')).toEqual([]);
  });

  it('reads the post-alpha 0.7.x line in a bare claim', () => {
    const withinLine = checkVersionClaims(doc('README.md', 'ships `v0.7.0`\n'), '0.7.1');
    expect(withinLine).toHaveLength(1);
    expect(withinLine[0]?.message).toContain('0.7.0');

    expect(checkVersionClaims(doc('README.md', 'ships `v0.7.0`\n'), '0.7.0')).toEqual([]);

    const outgoing = checkVersionClaims(doc('README.md', 'ships `v0.6.0`\n'), '0.7.0');
    expect(outgoing).toHaveLength(1);
    expect(outgoing[0]?.message).toContain('0.6.0');

    // Every string CONTAINS `0.7.N`, so these are what the new arm could
    // plausibly have started claiming; the boundary lookarounds reject them.
    const sevenNoise = 'bound to 127.0.7.1 and 10.0.7.2, requires foo 10.7.1, mask 192.0.7.9\n';
    expect(checkVersionClaims(doc('README.md', sevenNoise), '0.7.0')).toEqual([]);
  });

  it('reads the post-alpha 0.6.x line in a bare claim', () => {
    const withinLine = checkVersionClaims(doc('README.md', 'ships `v0.6.0`\n'), '0.6.1');
    expect(withinLine).toHaveLength(1);
    expect(withinLine[0]?.message).toContain('0.6.0');

    expect(checkVersionClaims(doc('README.md', 'ships `v0.6.0`\n'), '0.6.0')).toEqual([]);

    const outgoing = checkVersionClaims(doc('README.md', 'ships `v0.5.0`\n'), '0.6.0');
    expect(outgoing).toHaveLength(1);
    expect(outgoing[0]?.message).toContain('0.5.0');

    // Every string CONTAINS `0.6.N`, so these are what the new arm could
    // plausibly have started claiming; the boundary lookarounds reject them.
    // The earlier noise cases cannot cover these digits.
    const sixNoise = 'bound to 127.0.6.1 and 10.0.6.2, requires foo 10.6.1, mask 192.0.6.9\n';
    expect(checkVersionClaims(doc('docs/guide.md', sixNoise), '0.6.0')).toEqual([]);
    expect(checkVersionClaims(doc('docs/guide.md', sixNoise), '0.6.1')).toEqual([]);
  });

  // Measured against the real corpus, not guessed. A general `\d+.\d+.\d+`
  // pattern matches every one of these, and each is a false positive on a
  // string that is not a Setu-TS version — which is why the alternation names
  // this project's lines explicitly instead.
  it('matches a prerelease whole, so a correct reference is not reported stale', () => {
    expect(checkVersionClaims(doc('README.md', 'ships `v0.2.1-rc.1`\n'), '0.2.1-rc.1')).toEqual([]);
    expect(
      checkVersionClaims(doc('README.md', 'ships `v0.2.1-rc.1`\n'), '0.2.1-rc.2'),
    ).toHaveLength(1);
  });

  it('matches a hyphenated prerelease identifier and build metadata in a claim', () => {
    for (const version of ['0.2.1-rc-1', '0.2.1+build.7', '0.2.1-rc-1+build.7']) {
      expect(checkVersionClaims(doc('README.md', `ships \`v${version}\`\n`), version)).toEqual([]);
    }
    // Still discriminates: a DIFFERENT hyphenated prerelease is stale.
    expect(
      checkVersionClaims(doc('README.md', 'ships `v0.2.1-rc-1`\n'), '0.2.1-rc-2'),
    ).toHaveLength(1);
  });

  // Without a left boundary the `0.2.1` inside an unrelated `10.2.1` reads as a
  // Setu-TS claim, which fails the gate for a version that is not ours at all.
  // A right boundary keeps `0.2.10` from being read as `0.2.1`.
  it('does not match a version that continues past the pattern on either side', () => {
    const noise = 'requires foo 10.2.1, bound to 127.0.2.1\n';
    expect(checkVersionClaims(doc('docs/guide.md', noise), '0.2.0')).toEqual([]);

    const tenth = checkVersionClaims(doc('README.md', 'ships `v0.2.10`\n'), '0.2.1');
    expect(tenth).toHaveLength(1);
    expect(tenth[0]?.message).toContain('0.2.10');
  });

  // A version ending a sentence must still be read, which is why the right
  // boundary is two narrow lookaheads rather than a blanket `(?![\w.])`.
  it('reads a version that ends a sentence', () => {
    expect(checkVersionClaims(doc('README.md', 'We ship v0.2.0.\n'), '0.2.0')).toEqual([]);
    expect(checkVersionClaims(doc('README.md', 'We ship v0.2.0.\n'), '0.2.1')).toHaveLength(1);
  });

  it('does not mistake bind addresses or third-party versions for a claim', () => {
    const noise = [
      "await app.start({ hostname: '0.0.0.0' });",
      "host: '127.0.0.1', port: 3001",
      'pinned at `npm:drizzle-orm@0.45.2`',
      'Content-Type: text/plain; version=0.0.4',
      'requires Deno 2.9.5 or newer',
    ].join('\n');
    expect(checkVersionClaims(doc('docs/guide.md', noise), '0.2.0')).toEqual([]);
  });

  it('accepts the marker in yaml and in line-comment syntax', () => {
    const yaml = '# version:history\n\nappVersion: 0.1.0-alpha.5\n';
    expect(checkVersionClaims(doc('k8s/chart/Chart.yaml', yaml), '0.1.0-alpha.7')).toEqual([]);
    const dockerfile = '// version:history\n\n# matched 0.1.0-alpha.5\n';
    expect(checkVersionClaims(doc('docker/Dockerfile', dockerfile), '0.1.0-alpha.7')).toEqual([]);
  });

  // A stale install line is checkInstallVersions' finding; reporting it here too
  // would make one defect produce two entries pointing at the same character.
  it('leaves a package specifier to the install-version check', () => {
    const source = 'deno add jsr:@setu-ts/kernel@^0.1.0-alpha.5\n';
    expect(checkVersionClaims(doc('README.md', source), '0.1.0-alpha.7')).toEqual([]);
  });

  it('leaves the documents whose old versions are a record alone', () => {
    for (const file of ['CHANGELOG.md', 'docs/releasing.md', 'plans/milestone-1.md']) {
      const findings = checkVersionClaims(doc(file, 'shipped `v0.1.0-alpha.1`\n'), '0.1.0-alpha.7');
      expect(findings).toEqual([]);
    }
  });

  it('reads a path written with a leading ./ as the same document', () => {
    expect(checkVersionClaims(doc('./CLAUDE.md', 'at `0.1.0-alpha.2`\n'), '0.1.0-alpha.7')).toEqual(
      [],
    );
  });
});

describe('documentation gate — which runtimes host a workspace', () => {
  // A workspace was Deno-only until Node and Bun arrived, and the docs did not
  // all follow. `e1bb5cf` corrected ONE of them — its own message says it fixed
  // "the --workspace flag row, which still claimed a non-Deno runtime was
  // refused" — and left six: the PUBLIC_API refusals table (which then
  // contradicted a `--runtime node` example 60 lines below it in the same
  // document), that section's opening sentence, two paragraphs of Deno-only
  // manifest detail, docs/cli.md twice, and the ARCHITECTURE Rules row.
  //
  // Nothing mechanical can read prose, so this does the one thing that IS
  // decidable: it pins the source constant, and names the documents to re-read
  // when it moves. A failure here is not a bug in the CLI — it means the set
  // changed and the prose has to be checked by hand.
  const DOCUMENTS_STATING_THE_SET: readonly string[] = [
    'PUBLIC_API.md — "Monorepo workspaces" opener, the refusals table, "Node and Bun workspaces"',
    'docs/cli-workspaces.md — "Monorepos" opener and "Refusals"',
    'ARCHITECTURE.md — the CLI "Rules" row',
  ];

  it('is exactly deno, node and bun — Workers is the only target refused', async () => {
    const { WORKSPACE_RUNTIMES } = await import('../packages/cli/src/workspace/runtime-profile.ts');
    const { TARGET_RUNTIMES } = await import('../packages/cli/src/constants.ts');

    const refused = TARGET_RUNTIMES.filter((runtime) => !WORKSPACE_RUNTIMES.includes(runtime));

    expect([...WORKSPACE_RUNTIMES], DOCUMENTS_STATING_THE_SET.join('; ')).toEqual([
      'deno',
      'node',
      'bun',
    ]);
    expect(refused, DOCUMENTS_STATING_THE_SET.join('; ')).toEqual(['cloudflare-workers']);
  });
});

/**
 * M70i §3.10(b) — the X6-2 recurrence gate.
 *
 * X6-2's class: a package README (or PUBLIC_API.md) showing the nonexistent
 * kernel API — `new Application()` / `app.use()` — that a scaffolded project
 * structurally cannot run. The fence engine never compiled README fences, and
 * `docs/` legitimately contains foreign-framework `app.use(` in migration
 * guides, so the check is scoped to package READMEs + PUBLIC_API.md and to
 * **code fences only**: prose may name the API to say it does not exist
 * ("there is no `new Application()` / `app.use()` API" is the correction).
 */
describe('documentation gate — no nonexistent kernel API in package READMEs (M70i §3.10b)', () => {
  const FORBIDDEN = [/\bnew\s+Application\s*\(/, /\bapp\.use\s*\(/];
  const FILES = [...readPackageReadmes(), 'PUBLIC_API.md'];

  /** Every package README on disk, discovered rather than enumerated. */
  function readPackageReadmes(): string[] {
    const out: string[] = [];
    for (const entry of readdirSync('packages', { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const candidate = `packages/${entry.name}/README.md`;
      try {
        statSync(candidate);
        out.push(candidate);
      } catch {
        // No README in this package — nothing to check.
      }
    }
    return out;
  }

  it('no code fence uses new Application() or app.use()', async () => {
    const { scanFences } = await import('../scripts/check-docs.ts');
    const { TS_ALIASES } = await import('./fixtures/snippets/fence-engine.ts');
    expect(FILES.length).toBeGreaterThanOrEqual(5);
    for (const file of FILES) {
      const lines = (await readFile(file, 'utf8')).split('\n');
      const { blocks, unclosedAt } = scanFences(lines);
      // An UNCLOSED fence is omitted from `blocks` entirely (measured: a file
      // whose only fence never closes yields 0 blocks), so its contents escape
      // this scan. Fail on the malformed file instead of silently covering
      // less than the file claims.
      expect(unclosedAt, `${file} has an unclosed code fence at line ${unclosedAt}`).toBeNull();
      for (const block of blocks) {
        const lang = (block as { info: string }).info;
        // Reuse the fence engine's alias set rather than a hardcoded pair: it
        // includes `tsx`, and a `tsx` fence carrying the nonexistent API used to
        // slip past this gate entirely.
        if (!TS_ALIASES.has(lang)) continue;
        const code = lines
          .slice((block as { bodyStart: number }).bodyStart, (block as { bodyEnd: number }).bodyEnd)
          .join('\n');
        for (const pattern of FORBIDDEN) {
          expect(
            pattern.test(code),
            `${file} fence at line ${(block as { line: number }).line} uses the` +
              ` nonexistent kernel API matching ${pattern}: ${pattern.source}`,
          ).toBe(false);
        }
      }
    }
  });

  it('scans jsx fences for the forbidden APIs', async () => {
    const { TS_ALIASES } = await import('./fixtures/snippets/fence-engine.ts');
    const lines = ['```jsx', 'const app = new Application();', '```'];
    const { blocks } = scanFences(lines);
    const block = blocks[0] as { info: string; bodyStart: number; bodyEnd: number };
    const code = lines.slice(block.bodyStart, block.bodyEnd).join('\n');

    expect(TS_ALIASES.has(block.info)).toBe(true);
    expect(FORBIDDEN.some((pattern) => pattern.test(code))).toBe(true);
  });
});

/**
 * Every reader action in `docs/upgrading.md` is filed under the release that
 * actually shipped it.
 *
 * The guide's whole organizing principle is "version by version", and its first
 * draft got two of three entries wrong: the `experimentalDecorators` step was
 * filed under `0.2.0` when M76 shipped it in `0.1.0-alpha.10`, and the
 * `findOne` step under `0.1.0-alpha.10` when it shipped in `0.1.0-alpha.8` —
 * contradicting a CHANGELOG note written in the same commit. A reader on
 * alpha.9 would have found nothing under alpha.10 but a step they had already
 * taken, and missed the one change without which none of their decorators
 * compile: the exact failure the guide exists to prevent, reproduced inside it.
 *
 * NOTHING could see it. `checkVersionClaims` compares a version string against
 * the SHIPPING one, and every version in an upgrade guide legitimately differs
 * from that — which is why each heading carries a `version:history` marker, and
 * why moving the instructions out of those blocks (so the existing gate reads
 * them) would make `check:docs` fail permanently rather than catch anything.
 * The missing check is a different one, and this is it: a heading's subject
 * must appear in the CHANGELOG section for the release it names.
 *
 * Backticked identifiers in the `###` heading are the subject. All of them must
 * appear, not merely one — `IRepository` occurs in three release sections, so
 * an any-token rule would have passed both misfilings on that token alone.
 */
describe('docs/upgrading.md release attribution', () => {
  /** Splits the CHANGELOG into `version -> section text`. */
  function changelogSections(source: string): Map<string, string> {
    const sections = new Map<string, string>();
    const lines = source.split('\n');
    let current: string | null = null;
    let start = 0;
    for (const [index, line] of lines.entries()) {
      const match = /^## \[([^\]]+)\]/.exec(line);
      if (match === null) continue;
      if (current !== null) sections.set(current, lines.slice(start, index).join('\n'));
      current = match[1];
      start = index;
    }
    if (current !== null) sections.set(current, lines.slice(start).join('\n'));
    return sections;
  }

  it('files every reader action under the release that shipped it', async () => {
    const guide = await readFile('docs/upgrading.md', 'utf8');
    const sections = changelogSections(await readFile('CHANGELOG.md', 'utf8'));

    let release: string | null = null;
    let checked = 0;
    for (const line of guide.split('\n')) {
      const version = /^## (\S+)$/.exec(line);
      if (version !== null) {
        release = version[1];
        expect(
          sections.has(release),
          `docs/upgrading.md names release ${release}, which has no ` +
            `## [${release}] section in CHANGELOG.md`,
        ).toBe(true);
        continue;
      }
      const heading = /^### (.+)$/.exec(line);
      if (heading === null || release === null) continue;

      const section = sections.get(release) ?? '';
      const subjects = [...heading[1].matchAll(/`([^`]+)`/g)].map((m) => m[1]);
      expect(
        subjects.length,
        `docs/upgrading.md heading "${heading[1]}" names no backticked subject, so ` +
          `its release attribution cannot be checked`,
      ).toBeGreaterThan(0);

      for (const subject of subjects) {
        expect(
          section.includes(subject),
          `docs/upgrading.md files "${heading[1]}" under ${release}, but ` +
            `\`${subject}\` does not appear in the CHANGELOG's ## [${release}] ` +
            `section — the step is attributed to a release that did not ship it`,
        ).toBe(true);
        checked += 1;
      }
    }

    // Guards against the whole check passing because the parse found nothing.
    expect(checked).toBeGreaterThanOrEqual(3);
  });
});

describe('documentation gate — diagnostics field tables match their fences (M101h)', () => {
  const DIAGNOSTIC_READMES: readonly string[] = [
    'docs/auth-limits-events.md',
    'packages/events-plugin/README.md',
  ];

  /**
   * Splits one `## Diagnostics` section into its table's field names and the
   * text of its fenced example. A field row is any table row whose first cell
   * is a lone inline-code identifier, which excludes the header and separator.
   */
  function diagnosticsSection(source: string): { fields: readonly string[]; fence: string } {
    const lines = source.split('\n');
    const start = lines.findIndex((line) => line.trim() === '## Diagnostics');
    expect(start).toBeGreaterThanOrEqual(0);

    let end = lines.length;
    for (let index = start + 1; index < lines.length; index++) {
      if (/^##\s/.test(lines[index] as string)) {
        end = index;
        break;
      }
    }

    const fields: string[] = [];
    const fenceLines: string[] = [];
    let inFence = false;
    for (const line of lines.slice(start + 1, end)) {
      if (/^\s*```/.test(line)) {
        inFence = !inFence;
        continue;
      }
      if (inFence) {
        fenceLines.push(line);
        continue;
      }
      const cell = /^\|\s*`([A-Za-z][A-Za-z0-9]*)`\s*\|/.exec(line);
      if (cell !== null) fields.push(cell[1] as string);
    }
    return { fields, fence: fenceLines.join('\n') };
  }

  /** Whether the fence sets `field` as an object key. */
  function setsField(fence: string, field: string): boolean {
    return new RegExp(`(^|[\\s{,])${field}\\s*:`, 'm').test(fence);
  }

  for (const readme of DIAGNOSTIC_READMES) {
    it(`${readme} lists only fields its ## Diagnostics fence sets`, async () => {
      const { fields, fence } = diagnosticsSection(await readFile(readme, 'utf8'));
      expect(fields.length).toBeGreaterThan(0);
      for (const field of fields) {
        expect(
          setsField(fence, field),
          `${readme} lists \`${field}\` in its ## Diagnostics table, but the section's fence ` +
            `never sets it — the table has drifted from the real options interface`,
        ).toBe(true);
      }
    });
  }

  it('flags a table field the fence omits (negative control)', () => {
    const source = [
      '## Diagnostics',
      '',
      '| Field     | Type     | Meaning |',
      '| --------- | -------- | ------- |',
      '| `enabled` | `true`   | opt-in  |',
      '| `alias`   | `string` | label   |',
      '',
      '```typescript',
      'EventsPlugin({ diagnostics: { enabled: true } });',
      '```',
      '',
      '## Next',
    ].join('\n');

    const { fields, fence } = diagnosticsSection(source);
    expect(fields).toEqual(['enabled', 'alias']);
    expect(fields.filter((field) => !setsField(fence, field))).toEqual(['alias']);
  });
});

describe('documentation walker', () => {
  it('skips the generated API reference by exact path', async () => {
    // TypeDoc copies every linked Markdown file into docs/api/media/ and writes
    // its own scripts beside them; scanning them reported the copies as stale
    // prose (M111e3). A sibling sharing the prefix is still scanned.
    const base = await tempDir({ prefix: 'docs-walker-' });
    try {
      for (const file of [
        'docs/guide.md',
        'docs/api/media/CHANGELOG.md',
        'docs/api/assets/main.js',
        'docs/apiary/notes.md',
      ]) {
        await mkdir(`${base}/${file.slice(0, file.lastIndexOf('/'))}`, { recursive: true });
        await writeFile(`${base}/${file}`, '# x\n');
      }
      expect(await collectMarkdown('docs', base)).toEqual([
        'docs/apiary/notes.md',
        'docs/guide.md',
      ]);
    } finally {
      await rm(base, { recursive: true });
    }
  });
});

describe('documentation gate — package README section order', () => {
  const readme = (body: string): string => `# @setu-ts/x\n\nWhat it is.\n\n${body}`;

  it('refuses a feature section above Installation, naming it and its line', () => {
    const source = readme('## Baggage on hops\n\nText.\n\n## Installation\n\nnpm i\n');
    const findings = checkDocument('packages/x/README.md', source).filter((finding) =>
      finding.message.includes('above Installation'),
    );
    expect(findings).toEqual([
      {
        file: 'packages/x/README.md',
        line: 5,
        message: expect.stringContaining('Section "Baggage on hops" sits above Installation'),
      },
    ]);
  });

  it.each([
    'Overview',
    'Why',
    'When to use it',
    'Features',
    'Runtime support',
    'Trust model — read this first',
    'ORM compatibility',
    'Zod version support',
  ])('accepts "%s" above Installation', (heading) => {
    const source = readme(`## ${heading}\n\nText.\n\n## Installation\n\nnpm i\n`);
    expect(
      checkDocument('packages/x/README.md', source).filter((finding) =>
        finding.message.includes('above Installation'),
      ),
    ).toEqual([]);
  });

  it('accepts any section below Installation, and a README without one', () => {
    expect(
      findSectionsAboveInstallation([
        { level: 2, text: 'Installation', line: 3 },
        { level: 2, text: 'Baggage on hops', line: 9 },
      ]),
    ).toEqual([]);
    expect(findSectionsAboveInstallation([{ level: 2, text: 'Baggage on hops', line: 3 }])).toEqual(
      [],
    );
  });

  it('ignores a level-3 heading and a guide outside packages/', () => {
    expect(
      findSectionsAboveInstallation([
        { level: 3, text: 'Baggage on hops', line: 3 },
        { level: 2, text: 'Installation', line: 9 },
      ]),
    ).toEqual([]);
    const source = readme('## Baggage on hops\n\nText.\n\n## Installation\n\nnpm i\n');
    expect(
      checkDocument('docs/guide.md', source).filter((finding) =>
        finding.message.includes('above Installation'),
      ),
    ).toEqual([]);
  });
});
