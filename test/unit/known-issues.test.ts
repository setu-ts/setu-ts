/**
 * The known-issues page's release-section gate: every refusal beside the page
 * that passes instead, the wiring into the release check, and the committed
 * page against the version the workspace ships.
 *
 * @module
 */
import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

import { KNOWN_ISSUES_PAGE, knownIssuesProblems } from '../../scripts/lib/known-issues.ts';

/** Builds a page from its lines, with the trailing newline a file carries. */
const lines = (...rows: string[]): string => `${rows.join('\n')}\n`;

/** The page that passes for `0.15.0`: one heading, one content line, the entry template. */
const good = lines(
  '# Known issues',
  '',
  'This page lists the problems confirmed in the current release.',
  '',
  '## 0.15.0',
  '',
  'No confirmed issue.',
  '',
  '<!--',
  '- What happens.',
  '- Who is affected.',
  '- The way out.',
  '-->',
);

/** The template comment alone, under a heading: guidance, not an entry. */
const templateComment = [
  '',
  '<!--',
  '- What happens.',
  '- Who is affected.',
  '- The way out.',
  '-->',
];

interface Row {
  readonly name: string;
  readonly page: string | undefined;
  readonly version: string;
  /** A substring of the one problem, or `null` for the page that passes. */
  readonly problem: string | null;
}

describe('knownIssuesProblems', () => {
  const rows: Row[] = [
    // The page itself.
    {
      name: 'a missing page is refused',
      page: undefined,
      version: '0.15.0',
      problem: `${KNOWN_ISSUES_PAGE} is missing`,
    },
    { name: 'a page that exists passes', page: good, version: '0.15.0', problem: null },
    // Exactly one version heading, outside code fences and comments.
    {
      name: 'a heading only inside a code fence is refused',
      page: lines('# Known issues', '', '```markdown', '## 0.15.0', '```'),
      version: '0.15.0',
      problem: `has no '## <version>' section heading`,
    },
    {
      name: 'the heading standing outside the fence passes',
      page: lines(
        '# Known issues',
        '',
        '```markdown',
        '## 0.15.0',
        '```',
        '',
        '## 0.15.0',
        '',
        'No confirmed issue.',
      ),
      version: '0.15.0',
      problem: null,
    },
    {
      name: 'a heading only inside a comment is refused',
      page: lines('# Known issues', '', '<!-- ## 0.15.0 -->'),
      version: '0.15.0',
      problem: `has no '## <version>' section heading`,
    },
    {
      name: 'the heading standing outside the comment passes',
      page: lines(
        '# Known issues',
        '',
        '<!--',
        '## 0.15.0',
        '-->',
        '',
        '## 0.15.0',
        '',
        'No confirmed issue.',
      ),
      version: '0.15.0',
      problem: null,
    },
    {
      name: 'two version headings are refused',
      page: lines(
        '# Known issues',
        '',
        '## 0.15.0',
        '',
        'No confirmed issue.',
        '',
        '## 0.14.0',
        '',
        'No confirmed issue.',
      ),
      version: '0.15.0',
      problem: 'has 2 version headings (0.15.0, 0.14.0)',
    },
    { name: 'one version heading passes', page: good, version: '0.15.0', problem: null },
    // The heading must not name an older release than the one being cut.
    {
      name: 'a heading older than the release is refused',
      page: good.replace('## 0.15.0', '## 0.14.0'),
      version: '0.15.0',
      problem: 'names 0.14.0, older than the release 0.15.0',
    },
    {
      name: 'a heading newer than the release passes',
      page: good.replace('## 0.15.0', '## 0.16.0'),
      version: '0.15.0',
      problem: null,
    },
    // The section must hold content a reader could follow.
    {
      name: 'an empty section is refused',
      page: lines('# Known issues', '', '## 0.15.0'),
      version: '0.15.0',
      problem: 'section is empty',
    },
    {
      name: 'content under the heading passes',
      page: lines('# Known issues', '', '## 0.15.0', '', 'No confirmed issue.'),
      version: '0.15.0',
      problem: null,
    },
    {
      name: 'a section holding only the template comment is refused',
      page: lines('# Known issues', '', '## 0.15.0', ...templateComment),
      version: '0.15.0',
      problem: 'section is empty',
    },
    {
      name: 'content beside the template comment passes',
      page: good,
      version: '0.15.0',
      problem: null,
    },
    {
      name: 'a section that runs only to the next heading is refused',
      page: lines('# Known issues', '', '## 0.15.0', '', '## Notes', '', 'Nothing to act on.'),
      version: '0.15.0',
      problem: 'section is empty',
    },
    {
      name: 'content before the next heading passes',
      page: lines(
        '# Known issues',
        '',
        '## 0.15.0',
        '',
        'No confirmed issue.',
        '',
        '## Notes',
        '',
        'Nothing to act on.',
      ),
      version: '0.15.0',
      problem: null,
    },
    {
      name: 'a section holding only a sub-heading is refused',
      page: lines('# Known issues', '', '## 0.15.0', '', '### Details'),
      version: '0.15.0',
      problem: 'section is empty',
    },
    {
      name: 'content under the sub-heading passes',
      page: lines('# Known issues', '', '## 0.15.0', '', '### Details', '', 'No confirmed issue.'),
      version: '0.15.0',
      problem: null,
    },
  ];

  it('refuses a missing page, a wrong version heading outside fences and comments, an older heading, and an empty section — each beside the page that passes', () => {
    expect(rows.length % 2).toBe(0);
    for (let index = 0; index < rows.length; index += 2) {
      expect(rows[index]!.problem, rows[index]!.name).not.toBeNull();
      expect(rows[index + 1]!.problem, rows[index + 1]!.name).toBeNull();
    }
  });

  it.each<Row>(rows)('$name', ({ page, version, problem }) => {
    const problems = knownIssuesProblems(page, version);
    if (problem === null) {
      expect(problems).toEqual([]);
    } else {
      expect(problems).toEqual([expect.stringContaining(problem)]);
    }
  });

  it('runs as a further check in scripts/verify-release.ts and joins its header list', async () => {
    const source = await readFile('scripts/verify-release.ts', 'utf8');
    expect(source).toContain('knownIssuesProblems(');
    expect(source).toContain('KNOWN_ISSUES_PAGE');
    expect(source).toContain('Verifies twelve things');
    expect(source).toMatch(/^ \* 12\. `docs\/known-issues\.md`/m);
  });

  it('passes the committed page for the version packages/kernel ships', async () => {
    const [pageText, manifest] = await Promise.all([
      readFile(KNOWN_ISSUES_PAGE, 'utf8'),
      readFile('packages/kernel/package.json', 'utf8'),
    ]);
    const version = (JSON.parse(manifest) as { version: string }).version;
    expect(knownIssuesProblems(pageText, version)).toEqual([]);
  });
});
