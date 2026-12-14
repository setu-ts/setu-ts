/**
 * The `docs:exports` rewrite: a README's `## Exports` section is
 * tool-owned — heading, table, generated note — and the prose around it is
 * not. A rewrite replaces ONLY the section's own lines and keeps the paragraph
 * a README carries right after its table; the old rule — replace everything up
 * to the next `##` heading — deleted it (it deleted
 * `packages/websocket-plugin/README.md`'s paragraph). The section's end is
 * the ONE definition the writer and the gate's reader share: after the generated note's paragraph, so a `###` subsection or a table
 * the developer keeps after the note is neither deleted here nor counted
 * there. The reader side is pinned in `test/docs-gate.test.ts`.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { rewriteExportsSection } from '../../scripts/generate-package-exports.ts';
import { renderExportsTable } from '../../scripts/package-export-collection.ts';

/** The rendered section for one function export — what the generator writes. */
const SECTION = renderExportsTable([
  { specifier: '@setu-ts/widget', symbols: [{ name: 'widget', kind: 'function' }] },
]);

/** The generated note, wrapped across lines the way Prettier writes it. */
const WRAPPED_NOTE = [
  'Generated from the package barrel by `pnpm run docs:exports`; `pnpm run check:docs` fails when it',
  'drifts.',
].join('\n');

/**
 * A README shaped like the real ones: the section's table, the wrapped
 * generated note, then the developer's paragraph right after the table, then
 * the next heading and what it carries.
 */
const README_WITH_PROSE = [
  '# Widget',
  '',
  'What the package gets you.',
  '',
  '## Exports',
  '',
  '| Export | Kind |',
  '| --- | --- |',
  '| `oldWidget` | function |',
  '',
  WRAPPED_NOTE,
  '',
  'The message limit is enforced at the transport while reading on Node.',
  '',
  '## Full API',
  '',
  'Every export is documented in PUBLIC_API.md.',
  '',
].join('\n');

describe('rewriteExportsSection', () => {
  it('keeps the paragraph a README carries right after the exports table', () => {
    const after = rewriteExportsSection(README_WITH_PROSE, SECTION);
    // The table itself is replaced ...
    expect(after).toContain('| `widget` | function |');
    expect(after).not.toContain('| `oldWidget` | function |');
    // ... the generated note appears exactly once, not once per copy ...
    expect(after.match(/Generated from the package barrel/g)).toHaveLength(1);
    // ... and the developer's paragraph after the table survives (F2).
    expect(after).toContain(
      'The message limit is enforced at the transport while reading on Node.',
    );
    expect(after).toContain('## Full API');
    expect(after).toContain('Every export is documented in PUBLIC_API.md.');
    // The paragraph sits between the note and the next heading.
    expect(after.indexOf('The message limit')).toBeGreaterThan(after.indexOf('drifts.'));
    expect(after.indexOf('The message limit')).toBeLessThan(after.indexOf('## Full API'));
  });

  it('keeps a ### subsection and a table the README carries after the generated note', () => {
    // The section ends after the generated note's
    // paragraph — a `###` subsection and a table the developer keeps after
    // it are the README's own prose. The writer's old rule consumed every
    // `###` and `|` line it met, so it deleted the subsection heading.
    const readme = [
      '# Widget',
      '',
      '## Exports',
      '',
      '| Export | Kind |',
      '| --- | --- |',
      '| `oldWidget` | function |',
      '',
      WRAPPED_NOTE,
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
      'Every export is documented in PUBLIC_API.md.',
      '',
    ].join('\n');
    const after = rewriteExportsSection(readme, SECTION);
    // The table itself is replaced ...
    expect(after).toContain('| `widget` | function |');
    expect(after).not.toContain('| `oldWidget` | function |');
    expect(after.match(/Generated from the package barrel/g)).toHaveLength(1);
    // ... and everything after the note survives: the subsection heading,
    // its prose, and the developer's table (L4).
    expect(after).toContain('### Deploying');
    expect(after).toContain('Run the migration before the first deploy.');
    expect(after).toContain('| `deploy` | script |');
    expect(after).toContain('## Full API');
    expect(after.indexOf('### Deploying')).toBeGreaterThan(after.indexOf('drifts.'));
    expect(after.indexOf('### Deploying')).toBeLessThan(after.indexOf('## Full API'));
  });

  it('replaces the section when it ends at the next heading, with no prose', () => {
    const readme = [
      '# Widget',
      '',
      '## Exports',
      '',
      '| Export | Kind |',
      '| --- | --- |',
      '| `oldWidget` | function |',
      '',
      WRAPPED_NOTE,
      '',
      '## Full API',
      '',
      'Details.',
      '',
    ].join('\n');
    const after = rewriteExportsSection(readme, SECTION);
    expect(after).toContain('| `widget` | function |');
    expect(after).not.toContain('| `oldWidget` | function |');
    expect(after.match(/Generated from the package barrel/g)).toHaveLength(1);
    expect(after).toContain('## Full API');
    expect(after).toContain('Details.');
  });

  it('keeps a table that ends at end of file', () => {
    const readme = ['# Widget', '', '## Exports', '', '| Export | Kind |', '| --- | --- |'].join(
      '\n',
    );
    const after = rewriteExportsSection(readme, SECTION);
    expect(after).toContain('| `widget` | function |');
    expect(after.match(/Generated from the package barrel/g)).toHaveLength(1);
  });

  it('inserts the section before the Full API pointer when the README has none', () => {
    const readme = '# Widget\n\nWhat it does.\n\n## Full API\n\nDetails.\n';
    const after = rewriteExportsSection(readme, SECTION);
    expect(after.indexOf('## Exports')).toBeLessThan(after.indexOf('## Full API'));
    expect(after).toContain('| `widget` | function |');
    expect(after).toContain('Details.');
  });

  it('inserts at the end when there is no Full API pointer either', () => {
    const readme = '# Widget\n\nWhat it does.\n';
    const after = rewriteExportsSection(readme, SECTION);
    expect(after.startsWith('# Widget')).toBe(true);
    expect(after).toContain('## Exports');
    expect(after).toContain('| `widget` | function |');
  });
});
