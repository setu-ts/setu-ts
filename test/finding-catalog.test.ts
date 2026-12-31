/**
 * Pins the generated finding catalog: the three hand-kept
 * sources — `FINDING_IDS`, the `docs/cli-check.md` finding table and the repair
 * skill's per-id sections — must name the same 34 ids, the committed
 * `findings.json` must equal the generator's output byte for byte, and every
 * parser branch must refuse the drift it exists to catch.
 *
 * @module
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { describe, expect, it, onTestFinished } from 'vitest';
import { FINDING_IDS } from '../packages/cli/src/diagnostics/ids.ts';
import { findingAnchor, findingDocsUrl } from '../packages/cli/src/diagnostics/pointers.ts';
import {
  buildCatalog,
  CATALOG_JSON,
  catalogDiffs,
  CLI_DOC,
  collectFindingIds,
  FINDING_TABLE_HEADING,
  firstSentence,
  parseFindingTable,
  parseSkillSections,
  renderCatalog,
  repoRoot,
  runFindingCatalogMain,
  SKILL_MD,
  type CatalogSources,
} from '../scripts/generate-finding-catalog.ts';
import { tempDir } from './node-helpers.ts';

const ALL_IDS = collectFindingIds(FINDING_IDS);

/** Reads a committed source of the generator from the real tree. */
async function realSources(): Promise<{ readonly tableText: string; readonly skillText: string }> {
  return {
    tableText: await readFile(CLI_DOC, 'utf8'),
    skillText: await readFile(SKILL_MD, 'utf8'),
  };
}

/** Builds catalog sources over an id subset, with one row and section per id. */
function miniSources(ids: readonly string[]): CatalogSources {
  const rows = new Map(
    ids.map((id) => [
      id,
      { severity: id.startsWith('setu.E') ? 'error' : 'warning', trigger: `Trigger for ${id}.` },
    ]),
  );
  const sections = new Map(ids.map((id) => [id, `Fix \`${id}\` by hand. Detail follows.`]));
  return { ids, table: rows, sections };
}

/** The GitHub-style slug of a Markdown heading, the way the site renders one. */
function githubSlug(heading: string): string {
  return heading
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9 _-]/g, '')
    .replace(/ /g, '-');
}

describe('collectFindingIds', () => {
  it('flattens the committed table to 34 ids, the unwired outcomes included', () => {
    expect(ALL_IDS).toHaveLength(34);
    expect(ALL_IDS.filter((id) => id.startsWith('setu.E'))).toHaveLength(22);
    expect(ALL_IDS.filter((id) => id.startsWith('setu.W'))).toHaveLength(10);
    expect(ALL_IDS).toContain('setu.E006');
    expect(ALL_IDS).toContain('setu.W001');
  });

  it('walks nested outcome maps in source order', () => {
    expect(collectFindingIds({ a: 'setu.E001', b: { x: 'setu.E006', y: 'setu.W001' } })).toEqual([
      'setu.E001',
      'setu.E006',
      'setu.W001',
    ]);
  });
});

describe('parseFindingTable', () => {
  it('reads all 34 rows of the committed docs/cli-check.md table, cells verbatim', async () => {
    const { tableText } = await realSources();
    const table = parseFindingTable(tableText);
    expect([...table.keys()]).toHaveLength(34);
    const e001 = table.get('setu.E001');
    expect(e001).toEqual({
      severity: 'error',
      trigger:
        'An artifact in a registering seam does not export what its barrel imports, so it is skipped',
    });
    const w008 = table.get('setu.W008');
    expect(w008?.severity).toBe('warning');
    expect(w008?.trigger).toContain('run `setu agents` to rewrite it');
  });

  it('refuses a table outside the wiring check section, and a misplaced header', () => {
    const outside = [
      FINDING_TABLE_HEADING,
      '',
      'Prose only.',
      '',
      '## Exit codes',
      '',
      '| Id | Severity | Finding |',
      '| --- | --- | --- |',
      '| `setu.E001` | error | X |',
      '',
    ].join('\n');
    expect(() => parseFindingTable(outside)).toThrow(
      new RegExp(`${CLI_DOC}: the wiring check section has no finding table`),
    );
    expect(() => parseFindingTable('## Monorepos\n')).toThrow(
      new RegExp(`could not find "${FINDING_TABLE_HEADING}"`),
    );
  });

  it('refuses a header row with no separator under it', () => {
    const markdown = [
      FINDING_TABLE_HEADING,
      '| Id | Severity | Finding |',
      '| `setu.E001` | error | X |',
    ].join('\n');
    expect(() => parseFindingTable(markdown)).toThrow(
      new RegExp(`${CLI_DOC}: the finding table has no separator under its header row`),
    );
  });

  it('reads a short row with empty trailing cells, verbatim', () => {
    const markdown = [
      FINDING_TABLE_HEADING,
      '| Id | Severity | Finding |',
      '| --- | --- | --- |',
      '| `setu.E001` | error |',
    ].join('\n');
    expect(parseFindingTable(markdown).get('setu.E001')).toEqual({
      severity: 'error',
      trigger: '',
    });
  });

  it('refuses a row without an id, naming its line', () => {
    const markdown = [
      FINDING_TABLE_HEADING,
      '| Id | Severity | Finding |',
      '| --- | --- | --- |',
      '| not-an-id | error | X |',
    ].join('\n');
    expect(() => parseFindingTable(markdown)).toThrow(
      new RegExp(`${CLI_DOC}:4: no finding id in the row's Id cell`),
    );
  });

  it('refuses an id that appears twice', () => {
    const markdown = [
      FINDING_TABLE_HEADING,
      '| Id | Severity | Finding |',
      '| --- | --- | --- |',
      '| `setu.E001` | error | One |',
      '| `setu.E001` | error | Two |',
    ].join('\n');
    expect(() => parseFindingTable(markdown)).toThrow(/twice in the finding table/);
  });
});

describe('parseSkillSections', () => {
  it('reads all 34 sections of the committed repair skill', async () => {
    const { skillText } = await realSources();
    const sections = parseSkillSections(skillText);
    expect([...sections.keys()]).toHaveLength(34);
    expect(sections.get('setu.E003')).toContain('has barrel drift');
    expect(sections.get('setu.W008')).toContain('setu agents');
  });

  it('refuses one heading carrying two sections', () => {
    const markdown = '### setu.E001\n\nFirst.\n\n### setu.E001\n\nSecond.\n';
    expect(() => parseSkillSections(markdown, 'SKILL.md')).toThrow(/`setu\.E001` has two sections/);
  });
});

describe('firstSentence', () => {
  it('ends at the first period followed by whitespace or the end of the text', () => {
    expect(firstSentence('Run `setu sync`. Then nothing.')).toBe('Run `setu sync`.');
    expect(firstSentence('Rename the file.')).toBe('Rename the file.');
    expect(firstSentence('Rename the file.  ')).toBe('Rename the file.');
  });

  it('never ends inside a backtick code span', () => {
    expect(firstSentence('Point it at `src/modules/index.ts` and rerun.')).toBe(
      'Point it at `src/modules/index.ts` and rerun.',
    );
    expect(firstSentence('Use `a.b` here. Then more.')).toBe('Use `a.b` here.');
  });

  it('returns the empty string when no sentence ends', () => {
    expect(firstSentence('no period at all')).toBe('');
    expect(firstSentence('ends with a span `x.ts`')).toBe('');
  });
});

describe('buildCatalog over the committed sources', () => {
  const table = parseFindingTable(readFileSync(CLI_DOC, 'utf8'));
  const sections = parseSkillSections(readFileSync(SKILL_MD, 'utf8'));
  const entries = buildCatalog({ ids: ALL_IDS, table, sections });

  it('builds 34 entries sorted by id', () => {
    expect(entries).toHaveLength(34);
    expect(entries.map((entry) => entry.id)).toEqual([...ALL_IDS].sort());
  });

  it('gives every entry a non-empty repair and the severity its id letter spells', () => {
    for (const entry of entries) {
      expect(entry.repair).not.toBe('');
      expect(entry.repair.endsWith('.')).toBe(true);
      expect(entry.severity).toBe(entry.id.startsWith('setu.E') ? 'error' : 'warning');
    }
  });

  it('takes the docs URL from the pointer helpers, never a re-derived one', () => {
    for (const entry of entries) expect(entry.docsUrl).toBe(findingDocsUrl(entry.id));
    expect(entries.find((entry) => entry.id === 'setu.E005')?.docsUrl).toBe(
      'https://setu-ts.dev/packages/cli/check-repairs/#setue005',
    );
  });

  it('refuses, naming the id, when a table row is missing', () => {
    const rowless = new Map(table);
    rowless.delete('setu.W002');
    expect(() => buildCatalog({ ids: ALL_IDS, table: rowless, sections })).toThrow(
      /docs\/cli-check\.md: no finding table row for `setu\.W002`/,
    );
  });

  it('refuses, naming the id, when a skill section is missing', () => {
    const sectionless = new Map(sections);
    sectionless.delete('setu.W002');
    expect(() => buildCatalog({ ids: ALL_IDS, table, sections: sectionless })).toThrow(
      /SKILL\.md: no `### setu\.W002` section/,
    );
  });

  it('refuses, naming the id, when a source carries an id the others do not', () => {
    const extraRow = new Map(table);
    extraRow.set('setu.E999', { severity: 'error', trigger: 'X' });
    expect(() => buildCatalog({ ids: ALL_IDS, table: extraRow, sections })).toThrow(
      /`setu\.E999` is not a FINDING_IDS value/,
    );
    const extraSection = new Map(sections);
    extraSection.set('setu.W999', 'Fix it.');
    expect(() => buildCatalog({ ids: ALL_IDS, table, sections: extraSection })).toThrow(
      /section `setu\.W999` is not a FINDING_IDS value/,
    );
    expect(() => buildCatalog({ ids: [...ALL_IDS, 'setu.E998'], table, sections })).toThrow(
      /docs\/cli-check\.md: no finding table row for `setu\.E998`/,
    );
  });

  it('refuses a table severity that disagrees with the id letter', () => {
    const wrong = new Map(table);
    wrong.set('setu.E001', { severity: 'warning', trigger: 'X' });
    wrong.set('setu.W002', { severity: 'error', trigger: 'Y' });
    expect(() => buildCatalog({ ids: ALL_IDS, table: wrong, sections })).toThrow(
      /`setu\.E001` table severity "warning" is not "error"[\s\S]*`setu\.W002` table severity "error" is not "warning"/,
    );
  });

  it('refuses a section whose first sentence never ends', () => {
    const unended = new Map(sections);
    unended.set('setu.E016', 'no period anywhere in this body');
    expect(() => buildCatalog({ ids: ALL_IDS, table, sections: unended })).toThrow(
      /`setu\.E016` has no repair sentence/,
    );
  });
});

describe('the committed catalog file', () => {
  it('equals the generator output byte for byte', async () => {
    const [tableText, skillText, committed] = await Promise.all([
      readFile(CLI_DOC, 'utf8'),
      readFile(SKILL_MD, 'utf8'),
      readFile(CATALOG_JSON, 'utf8'),
    ]);
    const entries = buildCatalog({
      ids: ALL_IDS,
      table: parseFindingTable(tableText),
      sections: parseSkillSections(skillText),
    });
    expect(renderCatalog(entries)).toBe(committed);
  });

  it('names the same 34 ids as FINDING_IDS, the table and the skill sections', async () => {
    const [tableText, skillText, committed] = await Promise.all([
      readFile(CLI_DOC, 'utf8'),
      readFile(SKILL_MD, 'utf8'),
      readFile(CATALOG_JSON, 'utf8'),
    ]);
    const committedIds = (JSON.parse(committed) as { id: string }[]).map((entry) => entry.id);
    expect(committedIds).toHaveLength(34);
    expect(committedIds).toEqual([...ALL_IDS].sort());
    expect([...parseFindingTable(tableText).keys()].sort()).toEqual([...ALL_IDS].sort());
    expect([...parseSkillSections(skillText).keys()].sort()).toEqual([...ALL_IDS].sort());
  });
});

describe('the repair skill frontmatter', () => {
  const skillText = readFileSync(SKILL_MD, 'utf8');
  const match = /^---\n([\s\S]*?)\n---\n/.exec(skillText);
  const fields = new Map(
    (match?.[1] ?? '').split('\n').map((line) => {
      const at = line.indexOf(': ');
      return at === -1 ? [line, ''] : [line.slice(0, at), line.slice(at + 2)];
    }),
  );

  it('carries exactly name and description', () => {
    expect(match).not.toBeNull();
    expect([...fields.keys()].sort()).toEqual(['description', 'name']);
  });

  it('names the skill after its directory', () => {
    expect(fields.get('name')).toBe('setu-check');
    expect(SKILL_MD.endsWith('skills/setu-check/SKILL.md')).toBe(true);
  });

  it('keeps the description within the skill-spec limits, with no XML tags', () => {
    const description = fields.get('description') ?? '';
    expect(description.length).toBeGreaterThan(0);
    expect(description.length).toBeLessThanOrEqual(1024);
    expect(description).not.toMatch(/[<>]/);
    expect(description).toContain('setu.E001');
    expect(description).toContain('setu.W012');
  });
});

describe('the repair skill headings', () => {
  it('gives every id exactly one H3 whose slug is its findingAnchor', async () => {
    const { skillText } = await realSources();
    const headings = skillText
      .split('\n')
      .filter((line) => line.startsWith('### '))
      .map((line) => line.slice(4).trim());
    expect(headings).toHaveLength(34);
    expect([...headings].sort()).toEqual([...ALL_IDS].sort());
    for (const heading of headings) expect(githubSlug(heading)).toBe(findingAnchor(heading));
  });
});

describe('catalogDiffs', () => {
  const entries = buildCatalog(miniSources(['setu.E001', 'setu.W001']));

  it('reports nothing for identical text', () => {
    expect(catalogDiffs(renderCatalog(entries), entries)).toEqual([]);
  });

  it('names each differing field, the missing and the extra entry', () => {
    const stale = renderCatalog([
      { ...entries[0]!, repair: 'Old repair.' },
      { ...entries[1]!, severity: 'error' },
    ]);
    expect(catalogDiffs(stale, entries)).toEqual([
      '  setu.E001: repair "Old repair." → "Fix `setu.E001` by hand."',
      '  setu.W001: severity "error" → "warning"',
    ]);
    expect(catalogDiffs(renderCatalog([entries[0]!]), entries)).toEqual([
      '  setu.W001: missing from the committed file',
    ]);
    expect(
      catalogDiffs(renderCatalog([...entries, { ...entries[0]!, id: 'setu.E999' }]), entries),
    ).toEqual(['  setu.E999: not in the sources']);
  });

  it('reports an unparseable committed file', () => {
    expect(catalogDiffs('{', entries)).toEqual(['  the committed file is not valid JSON']);
    expect(catalogDiffs('{}', entries)).toEqual(['  the committed file is not a JSON array']);
    expect(catalogDiffs('[5]', entries)).toEqual([
      '  entry 0 is not an object with an id',
      '  setu.E001: missing from the committed file',
      '  setu.W001: missing from the committed file',
    ]);
  });
});

describe('runFindingCatalogMain against a scratch tree', () => {
  /** A complete source tree over the real 34 ids, in a temp directory. */
  async function scratchTree(): Promise<string> {
    const root = await tempDir({ prefix: 'finding-catalog-' });
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    await mkdir(`${root}/docs`, { recursive: true });
    await mkdir(`${root}/packages/cli/skills/setu-check`, { recursive: true });
    const rows = ALL_IDS.map(
      (id) =>
        `| \`${id}\` | ${id.startsWith('setu.E') ? 'error' : 'warning'} | Trigger for ${id}. |`,
    ).join('\n');
    await writeFile(
      `${root}/${CLI_DOC}`,
      [
        '# CLI guide',
        FINDING_TABLE_HEADING,
        '',
        '| Id | Severity | Finding |',
        '| --- | --- | --- |',
        rows,
        '',
      ].join('\n'),
    );
    const sections = ALL_IDS.map((id) => `### ${id}\n\nFix \`${id}\` by hand. Detail follows.\n`);
    await writeFile(
      `${root}/${SKILL_MD}`,
      `---\nname: setu-check\ndescription: Scratch skill.\n---\n\n# Scratch\n\n${sections.join('\n')}`,
    );
    return root;
  }

  it('writes the catalog, then agrees with itself under --check', async () => {
    const root = await scratchTree();
    const messages: string[] = [];
    expect(await runFindingCatalogMain([], root, (line) => messages.push(line))).toBe(0);
    expect(messages).toEqual([`wrote ${CATALOG_JSON} (34 ids)`]);
    const written = await readFile(`${root}/${CATALOG_JSON}`, 'utf8');
    expect(written).toBe(renderCatalog(buildCatalog(miniSources(ALL_IDS))));
    const checks: string[] = [];
    expect(await runFindingCatalogMain(['--check'], root, (line) => checks.push(line))).toBe(0);
    expect(checks).toEqual([`${CATALOG_JSON} is up to date (34 ids)`]);
  });

  it('exits 1 with a per-id diff when a repair sentence moves', async () => {
    const root = await scratchTree();
    expect(await runFindingCatalogMain([], root)).toBe(0);
    const skill = await readFile(`${root}/${SKILL_MD}`, 'utf8');
    await writeFile(
      `${root}/${SKILL_MD}`,
      skill.replace('Fix `setu.E001` by hand.', 'Leave setu.E001 alone.'),
    );
    const errors: string[] = [];
    expect(
      await runFindingCatalogMain(
        ['--check'],
        root,
        () => {},
        (line) => errors.push(line),
      ),
    ).toBe(1);
    expect(errors[0]).toBe(`${CATALOG_JSON} is stale; run \`pnpm run generate:finding-catalog\``);
    expect(errors.join('\n')).toContain('setu.E001: repair');
  });

  it('exits 1 when the committed file is absent, with no diff lines', async () => {
    const root = await scratchTree();
    const errors: string[] = [];
    expect(
      await runFindingCatalogMain(
        ['--check'],
        root,
        () => {},
        (line) => errors.push(line),
      ),
    ).toBe(1);
    expect(errors).toEqual([
      `${CATALOG_JSON} does not exist; run \`pnpm run generate:finding-catalog\``,
    ]);
  });

  it('refuses, naming the id, when a scratch section has no repair sentence', async () => {
    const root = await scratchTree();
    const skill = await readFile(`${root}/${SKILL_MD}`, 'utf8');
    await writeFile(
      `${root}/${SKILL_MD}`,
      skill.replace('Fix `setu.W004` by hand. Detail follows.', 'No sentence end in this body'),
    );
    const errors: string[] = [];
    expect(
      await runFindingCatalogMain(
        [],
        root,
        () => {},
        (line) => errors.push(line),
      ),
    ).toBe(1);
    expect(errors.join('\n')).toContain('`setu.W004` has no repair sentence');
  });

  it('exits 2 on an unknown flag, writing nothing', async () => {
    const root = await scratchTree();
    const errors: string[] = [];
    expect(
      await runFindingCatalogMain(
        ['--json'],
        root,
        () => {},
        (line) => errors.push(line),
      ),
    ).toBe(2);
    expect(errors).toEqual(['usage: node scripts/generate-finding-catalog.ts [--check]']);
    await expect(readFile(`${root}/${CATALOG_JSON}`, 'utf8')).rejects.toThrow();
  });
});

describe('the generator is wired into the repo gates', () => {
  it('resolves the repository root from the script location', () => {
    expect(existsSync(join(repoRoot(), 'package.json'))).toBe(true);
  });

  it('is a tooling coverage target and a check:docs step', async () => {
    const targets = (await readFile('scripts/script-targets.ts', 'utf8')).includes(
      "'scripts/generate-finding-catalog.ts'",
    );
    expect(targets).toBe(true);
    const root = JSON.parse(await readFile('package.json', 'utf8')) as {
      scripts: Record<string, string>;
    };
    expect(root.scripts['generate:finding-catalog']).toBe(
      'node scripts/generate-finding-catalog.ts',
    );
    expect(
      root.scripts['check:docs']?.endsWith('&& node scripts/generate-finding-catalog.ts --check'),
    ).toBe(true);
  });
});

describe('the catalog parser reads Markdown the way the docs gate does', () => {
  it('keeps an escaped pipe whole inside a table cell', () => {
    const markdown = [
      FINDING_TABLE_HEADING,
      '| Id | Severity | Finding |',
      '| --- | --- | --- |',
      '| `setu.E001` | error | takes `string \\| number` and stops |',
    ].join('\n');
    expect(parseFindingTable(markdown).get('setu.E001')).toEqual({
      severity: 'error',
      trigger: 'takes `string | number` and stops',
    });
  });

  it('reads an escaped backtick as literal, so a span never opens from one', () => {
    expect(firstSentence('Escape \\` here. Then.')).toBe('Escape \\` here.');
  });

  it('ignores a fenced heading and never leaks fence lines into a section body', () => {
    const markdown = [
      '### setu.E008',
      '',
      'Rename it.',
      '',
      '```text',
      '### setu.E009',
      'plain text line',
      '```',
      '',
      '### setu.E010',
      '',
      'Move the files.',
    ].join('\n');
    const sections = parseSkillSections(markdown);
    expect([...sections.keys()]).toEqual(['setu.E008', 'setu.E010']);
    expect(sections.get('setu.E008')).toBe('Rename it.');
  });

  it('reads a double-backtick code span when ending the first sentence', () => {
    expect(firstSentence('Use `` ` `` here. Then more.')).toBe('Use `` ` `` here.');
    expect(firstSentence('Use `` ` `` here. Then more. Then stops.')).toBe('Use `` ` `` here.');
  });

  it('returns nothing when a code span never closes, so no sentence is outside code', () => {
    expect(firstSentence('never closed `span. More text.')).toBe('');
  });
});
