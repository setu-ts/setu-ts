/**
 * The changelog PR-coverage check's own controls.
 *
 * The three cases that motivated it are replayed as fixtures: a merged
 * milestone PR with no entry (alpha.10's #195, v0.4.0's #233), a milestone's
 * entry filed under an already-published heading (v0.3.0's M86), and a `fix/`
 * PR that changed published source with no entry naming it. Each is shown to
 * be reported, and its corrected changelog shown to pass — a check that cannot
 * fail is not a check.
 *
 * @module
 */
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  checkChangelogPrs,
  describeFindings,
  type MergedPullRequest,
  mergedPullRequests,
  parseMergeCommit,
  parseMergeSubject,
  parseSquashCommit,
  requiredToken,
  runGit,
  splitSections,
  titleMilestone,
} from '../../scripts/changelog-prs.ts';
import { run } from '../../scripts/lib/run.ts';

const pr = (
  number: number,
  branch: string,
  changedPaths: readonly string[] = [],
): MergedPullRequest => ({ number, branch, changedPaths });

const CHANGELOG = [
  '# Changelog',
  '',
  '## [Unreleased]',
  '',
  '### Added',
  '',
  '- **Localization (M103).** A new package.',
  '- **Bounded health (M101a).** Every call bounded.',
  '',
  '### Fixed',
  '',
  '- **The SDK retries (#412).** A `fix/` entry naming its PR.',
  '',
  '## [0.8.0] — 2026-10-03',
  '',
  '- **Diagnostics (M98o).** Shipped in 0.8.0.',
  '- **An older note** that says M103 is planned — prose, not an entry lead.',
  '',
].join('\n');

describe('parseMergeSubject', () => {
  it('reads the PR number and branch from a GitHub merge subject', () => {
    expect(
      parseMergeSubject('Merge pull request #405 from setu-ts/feat/m103-localization-plugin'),
    ).toEqual({ number: 405, branch: 'feat/m103-localization-plugin' });
  });

  it('ignores a merge that is not a pull request', () => {
    expect(
      parseMergeSubject("Merge remote-tracking branch 'origin/develop' into feat/x"),
    ).toBeNull();
    expect(parseMergeSubject('chore: merge develop into m101d')).toBeNull();
  });
});

describe('parseMergeCommit', () => {
  it('reads a GitLab merge: the branch from the subject, the merge request from the body', () => {
    expect(
      parseMergeCommit(
        "Merge branch 'fix/411-sdk-retries' into 'develop'",
        'Retry once on a refused stream\n\nSee merge request dkpaul91/setu-ts!7\n',
      ),
    ).toEqual({ number: 7, branch: 'fix/411-sdk-retries', host: 'gitlab' });
  });

  it("takes GitLab's own last line when the description quotes another merge request", () => {
    expect(
      parseMergeCommit(
        "Merge branch 'fix/411-sdk-retries' into 'develop'",
        'Follows up\n\nSee merge request dkpaul911/setu-ts!3\n\nSee merge request dkpaul911/setu-ts!9\n',
      ),
    ).toEqual({ number: 9, branch: 'fix/411-sdk-retries', host: 'gitlab' });
  });

  it('still reads a GitHub merge subject, with no host', () => {
    expect(
      parseMergeCommit('Merge pull request #405 from setu-ts/feat/m103-localization-plugin', ''),
    ).toEqual({ number: 405, branch: 'feat/m103-localization-plugin' });
  });

  it('ignores a local `Merge branch` with no merge request line', () => {
    expect(parseMergeCommit("Merge branch 'develop' into 'feat/m143g-x'", '')).toBeNull();
    expect(
      parseMergeCommit("Merge branch 'develop' into 'feat/m143g-x'", 'See the notes in #12\n'),
    ).toBeNull();
  });

  it('ignores a merge request line under a subject that is not a GitLab merge', () => {
    expect(parseMergeCommit('chore: merge develop', 'See merge request a/b!3')).toBeNull();
  });
});

describe('splitSections', () => {
  it('splits on every `## [version]` heading, keeping file order', () => {
    const sections = splitSections(CHANGELOG);
    expect(sections.map((section) => section.version)).toEqual(['Unreleased', '0.8.0']);
    expect(sections[0].body).toContain('(M103)');
    expect(sections[1].body).toContain('(M98o)');
    expect(sections[1].body).not.toContain('(M101a)');
  });
});

describe('requiredToken', () => {
  it('maps a milestone branch to its M-id, letter suffix and case included', () => {
    expect(requiredToken(pr(1, 'feat/m103-localization-plugin'))).toBe('M103');
    expect(requiredToken(pr(2, 'feat/m101d-call-sides-agree'))).toBe('M101d');
    expect(requiredToken(pr(3, 'feat/M70h-cli-scaffolds'))).toBe('M70h');
  });

  it('maps a lettered milestone split into numbered parts (M111e1)', () => {
    expect(requiredToken(pr(455, 'feat/m111e1-prettier-eslint'))).toBe('M111e1');
    // Only one digit after the letter, as plan-lint allows: anything longer is not a milestone id.
    expect(requiredToken(pr(9, 'feat/m111e12-x', ['packages/sdk/src/a.ts']))).toBe('#9');
  });

  it('credits a numbered-part milestone by its id, and only that part', () => {
    const changelog = CHANGELOG.replace(
      '- **Bounded health (M101a).** Every call bounded.',
      '- **Bounded health (M101a).** Every call bounded.\n- **Errors keep their cause (M111e1).** Fixed.',
    );
    const ok = checkChangelogPrs(changelog, '0.9.0', [pr(455, 'feat/m111e1-prettier-eslint')]);
    expect(ok.findings).toEqual([]);
    expect(ok.represented).toBe(1);
    // M111e2 is not M111e1, and an M111e1 entry does not represent a bare M111e branch.
    const other = checkChangelogPrs(changelog, '0.9.0', [
      pr(456, 'feat/m111e2-node-scripts'),
      pr(457, 'feat/m111e-tooling'),
    ]);
    expect(other.findings.map((finding) => finding.expectedToken)).toEqual(['M111e2', 'M111e']);
  });

  it('reports a numbered-part milestone entry misfiled under a published heading', () => {
    const misfiled = CHANGELOG.replace(
      '- **Diagnostics (M98o).** Shipped in 0.8.0.',
      '- **Diagnostics (M98o).** Shipped in 0.8.0.\n- **Tooling (M111e1).** Filed late.',
    );
    const result = checkChangelogPrs(misfiled, '0.9.0', [pr(455, 'feat/m111e1-prettier-eslint')]);
    expect(result.findings.map((finding) => finding.kind)).toEqual(['missing', 'misfiled']);
  });

  it('requires a PR number from any other branch that changed published source', () => {
    expect(requiredToken(pr(412, 'fix/sdk-retry', ['packages/sdk/src/http/client.ts']))).toBe(
      '#412',
    );
    expect(requiredToken(pr(7, 'chore/x', ['packages/starters/rest-starter/src/index.ts']))).toBe(
      '#7',
    );
  });

  it('exempts a branch that touched no published src tree', () => {
    expect(requiredToken(pr(9, 'fix/398-review-findings', ['CLAUDE.md']))).toBeNull();
    expect(requiredToken(pr(10, 'docs/roadmap', ['ROADMAP.md', 'plans/x.md']))).toBeNull();
    // A test file is not what ships.
    expect(requiredToken(pr(11, 'chore/tests', ['packages/sdk/test/unit/a.test.ts']))).toBeNull();
    // Nor is a script or a workflow.
    expect(
      requiredToken(pr(12, 'chore/ci', ['scripts/verify-release.ts', '.github/workflows/ci.yml'])),
    ).toBeNull();
  });

  it("exempts the verified version's own release PR, and only that one", () => {
    const bump = ['packages/kernel/src/version.ts'];
    expect(requiredToken(pr(451, 'release/v0.9.0', bump), '0.9.0')).toBeNull();
    // Another release's branch, or no version at all, is still held to the source rule.
    expect(requiredToken(pr(394, 'release/v0.8.0', bump), '0.9.0')).toBe('#394');
    expect(requiredToken(pr(451, 'release/v0.9.0', bump))).toBe('#451');
  });

  it('exempts the main -> develop back-merge after a release, whatever it touched', () => {
    // #453 carried the v0.9.0 version bump back to develop; every commit in it was already
    // represented in the section it was released in.
    const bump = ['packages/kernel/src/version.ts'];
    expect(requiredToken(pr(453, 'main', bump), '0.9.0')).toBeNull();
    expect(requiredToken(pr(453, 'main', bump))).toBeNull();
    // Only the exact branch: a feature branch that merely starts with "main" is not exempt.
    expect(requiredToken(pr(460, 'fix/main-loop', bump))).toBe('#460');
  });

  it('exempts a back-merge opened from its own branch, at that release and the next', () => {
    // #602 back-merged v0.13.0 from `chore/back-merge-v0.13.0`, because the merge commit had to
    // restore plans/ and ROADMAP.md; develop's next publish dry-run then refused it.
    const bump = ['packages/kernel/src/version.ts'];
    expect(requiredToken(pr(602, 'chore/back-merge-v0.13.0', bump), '0.13.0')).toBeNull();
    expect(requiredToken(pr(602, 'chore/back-merge-v0.13.0', bump), '0.14.0')).toBeNull();
    expect(requiredToken(pr(602, 'chore/back-merge-v0.13.0', bump))).toBeNull();
    // Only that exact shape: another chore branch, or a suffixed name, still needs its entry.
    expect(requiredToken(pr(604, 'chore/back-merge-cleanup', bump))).toBe('#604');
    expect(requiredToken(pr(605, 'chore/back-merge-v0.13.0-extra', bump))).toBe('#605');
  });
});

describe('checkChangelogPrs', () => {
  it('passes on the tag, where the release PR itself is merged (the v0.9.0 case)', () => {
    const released = CHANGELOG.replace('## [Unreleased]', '## [Unreleased]\n\n## [0.9.0]');
    const result = checkChangelogPrs(released, '0.9.0', [
      pr(405, 'feat/m103-localization-plugin', ['packages/localization-plugin/src/index.ts']),
      pr(451, 'release/v0.9.0', ['packages/kernel/src/version.ts']),
    ]);
    expect(result.findings).toEqual([]);
    expect(result.exempt).toBe(1);
  });

  it('passes a changelog that represents every merged PR', () => {
    const result = checkChangelogPrs(CHANGELOG, '0.9.0', [
      pr(405, 'feat/m103-localization-plugin', ['packages/localization-plugin/src/index.ts']),
      pr(401, 'feat/m101a-bounded-health'),
      pr(412, 'fix/sdk-retry', ['packages/sdk/src/http/client.ts']),
      pr(399, 'fix/398-review-findings', ['CLAUDE.md']),
    ]);
    expect(result.findings).toEqual([]);
    expect(result.shippingSection).toBe('## [Unreleased]');
    expect(result.represented).toBe(3);
    expect(result.exempt).toBe(1);
  });

  it('reports a milestone PR with no entry in the shipping section (the #195 / #233 case)', () => {
    const result = checkChangelogPrs(CHANGELOG, '0.9.0', [pr(233, 'feat/m88-response-path')]);
    expect(result.findings).toEqual([
      { pr: pr(233, 'feat/m88-response-path'), expectedToken: 'M88', kind: 'missing' },
    ]);
    expect(describeFindings(result)[0]).toContain('PR #233 (feat/m88-response-path)');
    expect(describeFindings(result)[0]).toContain('`M88`');
  });

  it('does not let `M101` satisfy `M101a`, nor `#41` satisfy `#412`', () => {
    const changelog = CHANGELOG.replace('(M101a)', '(M101)').replace('(#412)', '(#41)');
    const result = checkChangelogPrs(changelog, '0.9.0', [
      pr(401, 'feat/m101a-bounded-health'),
      pr(412, 'fix/sdk-retry', ['packages/sdk/src/a.ts']),
    ]);
    expect(result.findings.map((finding) => finding.expectedToken)).toEqual(['M101a', '#412']);
  });

  it('reports a fix PR that changed published source and names no PR number', () => {
    const changelog = CHANGELOG.replace(' (#412)', '');
    const result = checkChangelogPrs(changelog, '0.9.0', [
      pr(412, 'fix/sdk-retry', ['packages/sdk/src/http/client.ts']),
    ]);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].expectedToken).toBe('#412');
  });

  it('reports a milestone entry filed under a published heading (the v0.3.0 M86 case)', () => {
    const misfiled = CHANGELOG.replace(
      '- **Diagnostics (M98o).** Shipped in 0.8.0.',
      '- **Diagnostics (M98o).** Shipped in 0.8.0.\n- **Ingress behaviours (M86).** Filed late.',
    );
    const result = checkChangelogPrs(misfiled, '0.9.0', [pr(228, 'feat/m86-ingress')]);
    expect(result.findings.map((finding) => finding.kind)).toEqual(['missing', 'misfiled']);
    expect(result.findings[1].foundIn).toBe('## [0.8.0] — 2026-10-03');
    expect(describeFindings(result)[1]).toContain('published before this PR merged');
  });

  it('does not read a prose mention of a milestone in an old entry as a misfiled entry', () => {
    // The 0.8.0 section says "M103 is planned" inside an entry body; only an
    // entry LEAD's `(M103)` tag is an entry.
    const result = checkChangelogPrs(CHANGELOG, '0.9.0', [
      pr(405, 'feat/m103-localization-plugin'),
    ]);
    expect(result.findings).toEqual([]);
  });

  it('checks the version section once `[Unreleased]` is empty (a release branch after the bump)', () => {
    const released = CHANGELOG.replace(
      '## [Unreleased]\n',
      '## [Unreleased]\n\n## [0.9.0] — 2026-10-05\n',
    );
    const result = checkChangelogPrs(released, '0.9.0', [pr(405, 'feat/m103-localization-plugin')]);
    expect(result.shippingSection).toBe('## [0.9.0] — 2026-10-05');
    expect(result.findings).toEqual([]);
  });

  it('throws when neither a non-empty `[Unreleased]` nor the version section exists', () => {
    const bare = '# Changelog\n\n## [Unreleased]\n\n## [0.8.0] — 2026-10-03\n\n- x\n';
    expect(() => checkChangelogPrs(bare, '0.9.0', [])).toThrow("'## [0.9.0]'");
  });
});

describe('GitLab merge requests', () => {
  const mr = (
    number: number,
    branch: string,
    changedPaths: readonly string[] = [],
  ): MergedPullRequest => ({
    number,
    branch,
    changedPaths,
    host: 'gitlab',
  });

  it('requires `!<n>` from a non-milestone merge request that changed published source', () => {
    expect(requiredToken(mr(7, 'fix/411-sdk-retries', ['packages/sdk/src/client.ts']))).toBe('!7');
    expect(requiredToken(mr(8, 'docs/readme', ['README.md']))).toBeNull();
    expect(requiredToken(mr(9, 'feat/m143g-setu-check', ['packages/cli/src/x.ts']))).toBe('M143g');
  });

  it('credits `!<n>` but not `#<n>` or a longer `!<n…>`, and names the MR in a finding', () => {
    const merged = [mr(7, 'fix/411-sdk-retries', ['packages/sdk/src/client.ts'])];
    const withMr = CHANGELOG.replace('(#412)', '(!7)');
    expect(checkChangelogPrs(withMr, '0.9.0', merged).findings).toEqual([]);
    const wrongHost = checkChangelogPrs(CHANGELOG.replace('(#412)', '(#7)'), '0.9.0', merged);
    expect(wrongHost.findings.map((f) => f.expectedToken)).toEqual(['!7']);
    const longer = checkChangelogPrs(CHANGELOG.replace('(#412)', '(!71)'), '0.9.0', merged);
    expect(longer.findings).toHaveLength(1);
    expect(describeFindings(longer)[0]).toContain('MR !7 (fix/411-sdk-retries)');
  });
});

describe('GitHub squash merges', () => {
  it('reads the PR number and title from a commit GitHub squashed, and nothing else', () => {
    const github = 'noreply@github.com';
    expect(
      parseSquashCommit('feat: HTTP, protocols and observability (M150) (#640)', github),
    ).toEqual({ number: 640, branch: '', title: 'feat: HTTP, protocols and observability (M150)' });
    expect(parseSquashCommit('fix(sdk): retry once', github)).toBeNull();
    expect(parseSquashCommit('fix(sdk): see #640 for the cause', github)).toBeNull();
    expect(parseSquashCommit('fix(sdk): retry once (#640) again', github)).toBeNull();
    // A branch commit naming an issue (PR #598's branch carried `(#575)` commits) is not a PR.
    expect(
      parseSquashCommit(
        'fix(deps): refresh the lockfile (#575)',
        'dkpaul91@users.noreply.github.com',
      ),
    ).toBeNull();
  });

  it('reads a milestone only from a `feat` title, as a scope or a parenthesised tag', () => {
    expect(titleMilestone('feat(m139g): capability lookups typed by their token')).toBe('139g');
    expect(titleMilestone('feat(cli,m143k,sdk): prompts and briefs')).toBe('143k');
    expect(titleMilestone('feat: HTTP, protocols and observability (M150)')).toBe('150');
    expect(titleMilestone('feat(cli,sdk)!: break it (M111e1)')).toBe('111e1');
    expect(titleMilestone('fix(m150): a follow-up')).toBeUndefined();
    expect(titleMilestone('fix: a follow-up (M150)')).toBeUndefined();
    expect(titleMilestone('feat(cli): no milestone')).toBeUndefined();
    // Only the tag that ends the title counts: a title mentioning one milestone names the last.
    expect(titleMilestone('feat: port (M150) to (M151)')).toBe('151');
    expect(titleMilestone('feat: port the (M150) rules')).toBeUndefined();
  });

  it('reads a milestone from the title, and asks any other squash for its `#N`', () => {
    const squash = (title: string, paths: readonly string[]): MergedPullRequest => ({
      number: 640,
      branch: '',
      title,
      changedPaths: paths,
    });
    expect(requiredToken(squash('feat: protocols (M150)', []))).toBe('M150');
    expect(requiredToken(squash('feat(m139g): typed lookups', []))).toBe('M139g');
    expect(requiredToken(squash('feat: split part (M111e1)', []))).toBe('M111e1');
    expect(requiredToken(squash('fix(m150): a follow-up', ['packages/sdk/src/a.ts']))).toBe('#640');
    expect(requiredToken(squash('fix: retry once', ['packages/sdk/src/client.ts']))).toBe('#640');
    expect(requiredToken(squash('fix: retry once', ['docs/cli.md']))).toBeNull();
    // A prose mention of a milestone names none.
    expect(
      requiredToken(squash('feat: an M143h follow-up (M143h review)', ['packages/sdk/src/a.ts'])),
    ).toBe('#640');
  });

  it('names a squash PR by its title in a finding, having no branch', () => {
    const result = checkChangelogPrs(CHANGELOG, '0.14.0', [
      {
        number: 640,
        branch: '',
        title: 'fix: retry once',
        changedPaths: ['packages/sdk/src/a.ts'],
      },
    ]);
    expect(describeFindings(result)[0]).toContain('PR #640 (fix: retry once)');
  });

  it('refuses a commit GitHub made whose subject names no PR, rather than skip it', async () => {
    const git = (args: readonly string[]): Promise<string> => {
      if (args[0] === 'tag') return Promise.resolve('');
      if (args[0] === 'describe') return Promise.resolve('v0.13.0\n');
      if (args[0] === 'log' && args[1] === '--merges') return Promise.resolve('');
      if (args[0] === 'log') {
        return Promise.resolve(
          [
            'c368819f4aa\x1fnoreply@github.com\x1ffeat(session-plugin): add CSRF token field helper',
            'b930ce90caa\x1fnoreply@github.com\x1fApply suggestions from code review',
            '',
          ].join('\n'),
        );
      }
      throw new Error(`unexpected git ${args.join(' ')}`);
    };
    await expect(mergedPullRequests(git, '')).rejects.toThrow(
      /c368819f4 \("feat\(session-plugin\): add CSRF token field helper"\) was committed by GitHub/,
    );
  });

  it('lets no release, main, develop or back-merge merge exempt a GitHub commit', async () => {
    const revLists: string[] = [];
    const git = (args: readonly string[]): Promise<string> => {
      if (args[0] === 'tag') return Promise.resolve('');
      if (args[0] === 'describe') return Promise.resolve('v0.13.0\n');
      if (args[0] === 'log' && args[1] === '--merges') {
        return Promise.resolve(
          [
            'r1\x1fMerge pull request #701 from setu-ts/release/v0.14.0\x1f\x1e',
            'm1\x1fMerge pull request #702 from setu-ts/main\x1f\x1e',
            'b1\x1fMerge pull request #703 from setu-ts/chore/back-merge-v0.14.0\x1f\x1e',
            'd1\x1fMerge pull request #704 from setu-ts/develop\x1f\x1e',
          ].join(''),
        );
      }
      if (args[0] === 'diff') return Promise.resolve('');
      if (args[0] === 'log')
        return Promise.resolve('aaa111222\x1fnoreply@github.com\x1ffeat: no number\n');
      if (args[0] === 'rev-list') revLists.push(args[1] ?? '');
      return Promise.resolve('aaa111222\n');
    };
    await expect(mergedPullRequests(git, '')).rejects.toThrow(/commit aaa111222/);
    expect(revLists).toEqual([]);
  });

  it('refuses a GitHub commit even when its subject is empty', async () => {
    const git = (args: readonly string[]): Promise<string> => {
      if (args[0] === 'tag') return Promise.resolve('');
      if (args[0] === 'describe') return Promise.resolve('v0.13.0\n');
      if (args[0] === 'log' && args[1] === '--merges') return Promise.resolve('');
      if (args[0] === 'log') return Promise.resolve('d00d00d00aa\x1fnoreply@github.com\n');
      throw new Error(`unexpected git ${args.join(' ')}`);
    };
    await expect(mergedPullRequests(git, '')).rejects.toThrow(/commit d00d00d00 \(""\)/);
  });

  it('skips a web-editor commit GitHub made on a branch merged with a merge commit', async () => {
    const git = (args: readonly string[]): Promise<string> => {
      if (args[0] === 'tag') return Promise.resolve('');
      if (args[0] === 'describe') return Promise.resolve('v0.13.0\n');
      if (args[0] === 'log' && args[1] === '--merges') {
        return Promise.resolve('m70\x1fMerge pull request #700 from setu-ts/fix/x\x1f\x1e');
      }
      if (args[0] === 'diff') return Promise.resolve('packages/sdk/src/a.ts\n');
      if (args[0] === 'log') {
        return Promise.resolve(
          'b930ce90caa\x1fnoreply@github.com\x1fApply suggestions from code review\n',
        );
      }
      if (args[0] === 'rev-list' && args[1] === 'm70^1..m70^2')
        return Promise.resolve('b930ce90caa\n');
      throw new Error(`unexpected git ${args.join(' ')}`);
    };
    const { merged } = await mergedPullRequests(git, '');
    expect(merged.map((pr) => pr.number)).toEqual([700]);
  });

  it('lists the commits GitHub squashed after the merges, each PR once', async () => {
    const calls: string[][] = [];
    const git = (args: readonly string[]): Promise<string> => {
      calls.push([...args]);
      if (args[0] === 'tag') return Promise.resolve('');
      if (args[0] === 'describe') return Promise.resolve('v0.13.0\n');
      if (args[0] === 'log' && args[1] === '--merges') return Promise.resolve('');
      if (args[0] === 'log') {
        return Promise.resolve(
          [
            'aaa\x1fnoreply@github.com\x1ffeat: protocols (M150) (#640)',
            'bbb\x1fnoreply@github.com\x1ffix(sdk): retry once (#641)',
            'ccc\x1fme@example.invalid\x1fchore: a branch commit with no number',
            'ddd\x1fme@example.invalid\x1ffix(sdk): a branch commit naming issue (#641)',
            'eee\x1fnoreply@github.com\x1ffix(sdk): retry once (#641)',
            '',
          ].join('\n'),
        );
      }
      if (args[0] === 'diff') return Promise.resolve(`packages/${args[3]}/src/a.ts\n`);
      throw new Error(`unexpected git ${args.join(' ')}`);
    };
    const { merged } = await mergedPullRequests(git, '');
    expect(merged).toEqual([
      {
        number: 640,
        branch: '',
        title: 'feat: protocols (M150)',
        changedPaths: ['packages/aaa/src/a.ts'],
      },
      {
        number: 641,
        branch: '',
        title: 'fix(sdk): retry once',
        changedPaths: ['packages/bbb/src/a.ts', 'packages/eee/src/a.ts'],
      },
    ]);
    expect(calls).toContainEqual([
      'log',
      '--no-merges',
      '--format=%H%x1f%ce%x1f%s',
      'v0.13.0..HEAD',
    ]);
  });
});

describe('mergedPullRequests (git seam)', () => {
  it('lists PRs merged since the previous tag with their changed paths', async () => {
    const calls: string[][] = [];
    const git = (args: readonly string[]): Promise<string> => {
      calls.push([...args]);
      if (args[0] === 'tag') return Promise.resolve('');
      if (args[0] === 'describe') return Promise.resolve('v0.8.0\n');
      if (args[0] === 'log') {
        return Promise.resolve(
          [
            'aaa\x1fMerge pull request #405 from setu-ts/feat/m103-localization-plugin\x1f\x1e',
            "\nbbb\x1fMerge remote-tracking branch 'origin/develop' into feat/m103-localization-plugin\x1f\x1e",
            '\nccc\x1fMerge pull request #399 from setu-ts/fix/398-review-findings\x1fFix it\n\x1e',
            "\nddd\x1fMerge branch 'fix/411-sdk-retries' into 'develop'\x1fRetry\n\nSee merge request dkpaul91/setu-ts!7\n\x1e",
            "\neee\x1fMerge branch 'develop' into 'feat/m143g-x'\x1f\x1e",
            '',
          ].join(''),
        );
      }
      if (args[0] === 'diff') {
        return Promise.resolve(
          args[3] === 'aaa'
            ? 'packages/common/src/tokens.ts\nCHANGELOG.md\n'
            : args[3] === 'ddd'
              ? 'packages/sdk/src/client.ts\n'
              : 'CLAUDE.md\n',
        );
      }
      throw new Error(`unexpected git ${args.join(' ')}`);
    };
    const { previousTag, merged } = await mergedPullRequests(git, '');
    expect(previousTag).toBe('v0.8.0');
    expect(merged).toEqual([
      pr(405, 'feat/m103-localization-plugin', ['packages/common/src/tokens.ts', 'CHANGELOG.md']),
      pr(399, 'fix/398-review-findings', ['CLAUDE.md']),
      {
        number: 7,
        branch: 'fix/411-sdk-retries',
        host: 'gitlab',
        changedPaths: ['packages/sdk/src/client.ts'],
      },
    ]);
    expect(calls[0]).toEqual(['tag', '--points-at', 'HEAD', '--list', 'v*']);
    expect(calls[1]).toEqual(['describe', '--tags', '--abbrev=0', '--match', 'v*', 'HEAD']);
    expect(calls[2]).toEqual(['log', '--merges', '--format=%H%x1f%s%x1f%b%x1e', 'v0.8.0..HEAD']);
    expect(calls[3]).toEqual(['diff', '--name-only', 'aaa^1', 'aaa']);
  });

  it('describes from the parent when the release tag sits on HEAD (a tag-triggered run)', async () => {
    // Describing HEAD would return v0.9.0 itself, an empty range, and the check
    // would pass while checking nothing.
    const calls: string[][] = [];
    const git = (args: readonly string[]): Promise<string> => {
      calls.push([...args]);
      if (args[0] === 'tag') return Promise.resolve('v0.9.0\n');
      if (args[0] === 'describe') {
        return Promise.resolve(args.at(-1) === 'HEAD^' ? 'v0.8.0\n' : 'v0.9.0\n');
      }
      if (args[0] === 'log') return Promise.resolve('');
      throw new Error(`unexpected git ${args.join(' ')}`);
    };
    const { previousTag } = await mergedPullRequests(git, '');
    expect(previousTag).toBe('v0.8.0');
    expect(calls[1]).toEqual(['describe', '--tags', '--abbrev=0', '--match', 'v*', 'HEAD^']);
    expect(calls[2]).toEqual(['log', '--merges', '--format=%H%x1f%s%x1f%b%x1e', 'v0.8.0..HEAD']);
  });

  it('fails loudly when no tag is reachable, naming the shallow-checkout remedy', async () => {
    const git = (): Promise<string> => Promise.reject(new Error('fatal: No names found'));
    await expect(mergedPullRequests(git, '')).rejects.toThrow('fetch-depth: 0');
  });
});

describe('a squash merge into develop (real git)', () => {
  it('counts the merge request once, by its `!N`, and neither counts nor refuses the squash commit', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'changelog-squash-'));
    // Hermetic: no inherited GIT_* variable (a hook sets GIT_DIR and GIT_INDEX_FILE, which
    // override -C), no global or system config, and no hooks.
    const env: NodeJS.ProcessEnv = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
    );
    env['GIT_CONFIG_NOSYSTEM'] = '1';
    env['GIT_CONFIG_GLOBAL'] = '/dev/null';
    const git = async (args: readonly string[]): Promise<string> => {
      const output = await run(
        'git',
        [
          '-C',
          dir,
          '-c',
          'user.name=Fixture',
          '-c',
          'user.email=fixture@example.invalid',
          '-c',
          'commit.gpgsign=false',
          '-c',
          'tag.gpgsign=false',
          '-c',
          'core.hooksPath=/dev/null',
          ...args,
        ],
        { env },
      );
      if (output.code !== 0) throw new Error(`git ${args.join(' ')}: ${output.stderr}`);
      return output.stdout;
    };
    try {
      await git(['init', '-q', '-b', 'develop']);
      await writeFile(join(dir, 'README.md'), 'x\n');
      await git(['add', '.']);
      await git(['commit', '-q', '-m', 'chore: start']);
      await git(['tag', 'v0.13.0']);
      // GitLab's squash: one single-parent commit titled with the merge request title, holding
      // every change, then a merge commit whose parents are develop and that squash commit.
      await git(['checkout', '-q', '-b', 'squash']);
      await mkdir(join(dir, 'packages/sdk/src'), { recursive: true });
      await writeFile(join(dir, 'packages/sdk/src/client.ts'), 'export {};\n');
      await git(['add', '.']);
      await git(['commit', '-q', '-m', 'fix(sdk): retry once']);
      await git(['checkout', '-q', 'develop']);
      await git([
        'merge',
        '-q',
        '--no-ff',
        'squash',
        '-m',
        "Merge branch 'fix/411-sdk-retries' into 'develop'",
        '-m',
        'fix(sdk): retry once\n\nSee merge request dkpaul911/setu-ts!3',
      ]);

      const { previousTag, merged } = await mergedPullRequests(git, '');
      expect(previousTag).toBe('v0.13.0');
      expect(merged).toEqual([
        {
          number: 3,
          branch: 'fix/411-sdk-retries',
          host: 'gitlab',
          changedPaths: ['packages/sdk/src/client.ts'],
        },
      ]);
      const named = checkChangelogPrs(CHANGELOG.replace('(#412)', '(!3)'), '0.14.0', merged);
      expect(named.findings).toEqual([]);
      expect(named.represented).toBe(1);
      const unnamed = checkChangelogPrs(CHANGELOG, '0.14.0', merged);
      expect(unnamed.findings.map((f) => f.expectedToken)).toEqual(['!3']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('runGit (real subprocess)', () => {
  it('returns stdout on success and throws with stderr on failure', async () => {
    expect((await runGit(['--version'])).startsWith('git version')).toBe(true);
    await expect(
      runGit(['rev-parse', '--verify', 'refs/heads/no-such-branch-ever']),
    ).rejects.toThrow('git rev-parse --verify refs/heads/no-such-branch-ever failed');
  });
});

describe('a GitHub squash merge into develop (real git)', () => {
  it('refuses a GitHub commit with no (#N) from main, through a release merge, but not a web edit inside a fix PR', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'changelog-github-release-'));
    const env: NodeJS.ProcessEnv = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
    );
    env['GIT_CONFIG_NOSYSTEM'] = '1';
    env['GIT_CONFIG_GLOBAL'] = '/dev/null';
    const git = async (args: readonly string[]): Promise<string> => {
      const output = await run(
        'git',
        [
          '-C',
          dir,
          '-c',
          'user.name=Fixture',
          '-c',
          'user.email=fixture@example.invalid',
          '-c',
          'commit.gpgsign=false',
          '-c',
          'tag.gpgsign=false',
          '-c',
          'core.hooksPath=/dev/null',
          ...args,
        ],
        { env },
      );
      if (output.code !== 0) throw new Error(`git ${args.join(' ')}: ${output.stderr}`);
      return output.stdout;
    };
    const commitAs = async (email: string, file: string, message: string): Promise<void> => {
      await writeFile(join(dir, file), `${message}\n`);
      await git(['add', '.']);
      await git(['-c', `user.email=${email}`, 'commit', '-q', '-m', message]);
    };
    try {
      await git(['init', '-q', '-b', 'main']);
      await commitAs('fixture@example.invalid', 'README.md', 'chore: start');
      await git(['tag', 'v0.13.0']);
      await git(['checkout', '-q', '-b', 'develop']);
      // A fix PR merged with a merge commit, carrying a suggestion applied in GitHub's editor.
      await git(['checkout', '-q', '-b', 'fix/x']);
      await commitAs('noreply@github.com', 'a.md', 'Apply suggestions from code review');
      // A second web edit whose subject names an issue: it is #700's commit, not PR #575.
      await commitAs('noreply@github.com', 'a2.md', 'Fix the typo reported in (#575)');
      await git(['checkout', '-q', 'develop']);
      await git([
        'merge',
        '-q',
        '--no-ff',
        'fix/x',
        '-m',
        'Merge pull request #700 from setu-ts/fix/x',
      ]);
      const first = await mergedPullRequests(git, '');
      expect(first.merged.map((pr) => pr.number)).toEqual([700]);

      // The PR's own CI run: GitHub checks out `Merge <head> into <base>` before the PR merges.
      await git(['checkout', '-q', '-b', 'fix/y']);
      await commitAs('noreply@github.com', 'c.md', 'Apply suggestions from code review');
      const head = (await git(['rev-parse', 'HEAD'])).trim();
      const base = (await git(['rev-parse', 'develop'])).trim();
      await git(['checkout', '-q', '--detach', 'develop']);
      await git(['merge', '-q', '--no-ff', head, '-m', `Merge ${head} into ${base}`]);
      await expect(mergedPullRequests(git, 'fix/y')).resolves.toMatchObject({
        previousTag: 'v0.13.0',
      });
      // Outside a PR run (no GITHUB_HEAD_REF) the same commit is refused.
      await expect(mergedPullRequests(git, '')).rejects.toThrow(
        /Apply suggestions from code review/,
      );
      await git(['checkout', '-q', 'develop']);

      // A squash whose subject lost its (#N), then the release merged into main.
      await commitAs('noreply@github.com', 'b.md', 'feat: a hand typed subject');
      await git(['checkout', '-q', '-b', 'release/v0.14.0']);
      await git(['checkout', '-q', 'main']);
      await git([
        'merge',
        '-q',
        '--no-ff',
        'release/v0.14.0',
        '-m',
        'Merge pull request #701 from setu-ts/release/v0.14.0',
      ]);
      await expect(mergedPullRequests(git, '')).rejects.toThrow(/\("feat: a hand typed subject"\)/);

      // The release PR's own CI run: its test merge exempts nothing, so develop's squash is still read.
      const release = (await git(['rev-parse', 'release/v0.14.0'])).trim();
      const mainBefore = (await git(['rev-parse', 'HEAD^1'])).trim();
      await git(['checkout', '-q', '--detach', mainBefore]);
      await git(['merge', '-q', '--no-ff', release, '-m', `Merge ${release} into ${mainBefore}`]);
      await expect(mergedPullRequests(git, 'release/v0.14.0')).rejects.toThrow(
        /\("feat: a hand typed subject"\)/,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('counts the commit GitHub squashed by its `(#N)`, and not a merged branch commit naming one', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'changelog-github-squash-'));
    const env: NodeJS.ProcessEnv = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
    );
    env['GIT_CONFIG_NOSYSTEM'] = '1';
    env['GIT_CONFIG_GLOBAL'] = '/dev/null';
    const git = async (args: readonly string[]): Promise<string> => {
      const output = await run(
        'git',
        [
          '-C',
          dir,
          '-c',
          'user.name=Fixture',
          '-c',
          'user.email=fixture@example.invalid',
          '-c',
          'commit.gpgsign=false',
          '-c',
          'tag.gpgsign=false',
          '-c',
          'core.hooksPath=/dev/null',
          ...args,
        ],
        { env },
      );
      if (output.code !== 0) throw new Error(`git ${args.join(' ')}: ${output.stderr}`);
      return output.stdout;
    };
    try {
      await git(['init', '-q', '-b', 'develop']);
      await writeFile(join(dir, 'README.md'), 'x\n');
      await git(['add', '.']);
      await git(['commit', '-q', '-m', 'chore: start']);
      await git(['tag', 'v0.13.0']);
      // GitHub's squash: one commit on develop, committed by GitHub and titled `<PR title> (#N)`.
      await mkdir(join(dir, 'packages/sdk/src'), { recursive: true });
      await writeFile(join(dir, 'packages/sdk/src/client.ts'), 'export {};\n');
      await git(['add', '.']);
      await git([
        '-c',
        'user.email=noreply@github.com',
        'commit',
        '-q',
        '-m',
        'fix(sdk): retry once (#641)',
      ]);
      // A hotfix-style branch merged with a merge commit, whose own commit names issue #575.
      await git(['checkout', '-q', '-b', 'hotfix']);
      await writeFile(join(dir, 'packages/sdk/src/other.ts'), 'export {};\n');
      await git(['add', '.']);
      await git(['commit', '-q', '-m', 'fix(sdk): guard the other path (#575)']);
      await git(['checkout', '-q', 'develop']);
      await git(['merge', '-q', '--no-ff', 'hotfix', '-m', 'chore: merge the hotfix locally']);

      const { merged } = await mergedPullRequests(git, '');
      expect(merged).toEqual([
        {
          number: 641,
          branch: '',
          title: 'fix(sdk): retry once',
          changedPaths: ['packages/sdk/src/client.ts'],
        },
      ]);
      const named = checkChangelogPrs(CHANGELOG.replace('(#412)', '(#641)'), '0.14.0', merged);
      expect(named.findings).toEqual([]);
      const unnamed = checkChangelogPrs(CHANGELOG, '0.14.0', merged);
      expect(unnamed.findings.map((f) => f.expectedToken)).toEqual(['#641']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
