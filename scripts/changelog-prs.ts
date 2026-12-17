/**
 * @module
 *
 * Checks that every pull request merged since the previous release is
 * represented in the changelog section that will ship, and that none of them
 * was filed into a section that has already been published.
 *
 * This is `verify-release.ts` check 9, and it automates the three manual
 * checks `docs/releasing.md` has carried since they each saved a release:
 * every merged PR is represented (`alpha.10` shipped without PR #195's entry;
 * `v0.4.0` nearly shipped without #233's; `v0.5.0` without #248's), and
 * nothing is filed into an already-published section (`v0.3.0`'s M86 entries
 * were written into `[0.2.0]` after that tag, so the release notes would have
 * omitted them while `0.2.0`'s advertised features it does not contain). Each
 * was caught by a human reading the merged PR list at cut time; this is that
 * reading.
 *
 * **How a PR is matched to an entry.** Entries are prose and carry no PR
 * number, which is the blocker recorded when this gate was first proposed. The
 * stable identifier they DO carry is the milestone tag every entry's bold lead
 * ends with — `- **Service-call agreement (M101d).**` — and a milestone PR's
 * branch name carries the same id: `feat/m101d-call-sides-agree`. So a
 * `feat/m<id>-…` PR is represented when its `M<id>` appears anywhere in the
 * shipping section. Every other branch kind (`fix/`, `chore/`, `docs/`,
 * `claude/`, `release/`) needs an entry only when the merge changed a
 * published package's `src/` tree — the rule CLAUDE.md states for a
 * `packages/*\/src` change that alters released behaviour — and is then
 * represented by its PR number, `#<n>`, or on GitLab by its merge request
 * number, `!<n>`, which the entry must name. A PR squash-merged into `develop`
 * has no merge commit: GitHub writes it as one commit titled `<title> (#<n>)`,
 * which names no branch, so its milestone is read from its `feat` title instead
 * (`feat(m139g): …` or `feat: … (M150)`). A PR that
 * touched no `src/` is exempt: a documentation, CI or plan change carries no
 * release note. The release's own PR (`release/v<version>`) is exempt too: its
 * `src/` changes are the version bump, the section it would have to name itself
 * in is the release, and on the tag — the only place it is merged — nothing can
 * edit that section any more. So is the `main` → `develop` back-merge that follows
 * every release, opened from `main` or from `chore/back-merge-v<version>`: it
 * carries only commits already represented in the section they were released
 * in, and its `src/` changes are that release's version bump.
 *
 * **Misfiling** is checked for milestone PRs only, because that is the shape
 * that has actually happened and the only one with an identifier that can be
 * located: an entry LEAD carrying `(M<id>…)` in a section below the shipping
 * one, for a milestone whose PR merged after the previous tag. A prose
 * mention of a later milestone inside an older entry ("corrected in M90h") is
 * not an entry lead and is not reported.
 *
 * The shipping section is `[Unreleased]` when it is non-empty — on `develop`,
 * and on a release branch before the rename — and the version's own section
 * otherwise, which is what a release branch looks like after the bump script
 * has renamed the heading and left a fresh empty `[Unreleased]` above it.
 *
 * The decidable half is {@linkcode checkChangelogPrs}, pure over the changelog
 * text and a list of merged PRs; {@linkcode mergedPullRequests} is the git
 * seam. The pure core carries the 90% bar via `SCRIPT_TARGETS`.
 */

import { run as runProcess } from './lib/run.ts';

/** One pull request merged since the previous release tag. */
export interface MergedPullRequest {
  /** The PR number from the merge commit subject, or the merge request iid on GitLab. */
  readonly number: number;
  /**
   * `gitlab` for a GitLab merge request, referenced as `!<n>`; absent for a GitHub
   * pull request, referenced as `#<n>` (every merge before the move to GitLab).
   */
  readonly host?: 'gitlab';
  /**
   * The head branch, as the merge subject names it (`feat/m103-…`); empty for a squash commit,
   * whose subject names no branch.
   */
  readonly branch: string;
  /** A squash commit's PR title, without its `(#<n>)` suffix; the milestone is read from it. */
  readonly title?: string;
  /** Every path the merge changed, relative to the repository root. */
  readonly changedPaths: readonly string[];
}

/** Why one merged PR fails the check. */
export interface ChangelogPrFinding {
  readonly pr: MergedPullRequest;
  /** The identifier the shipping section was expected to carry. */
  readonly expectedToken: string;
  readonly kind: 'missing' | 'misfiled';
  /** For `misfiled`: the published section heading the entry was found under. */
  readonly foundIn?: string;
}

/** What one run decided, plus the guards that keep a clean pass meaningful. */
export interface ChangelogPrResult {
  readonly findings: readonly ChangelogPrFinding[];
  /** The heading of the section treated as shipping. */
  readonly shippingSection: string;
  /** PRs that needed an entry and have one. */
  readonly represented: number;
  /** PRs that needed no entry (no milestone id, no `src/` change). */
  readonly exempt: number;
}

/** Matches a GitHub merge-commit subject. */
const MERGE_SUBJECT = /^Merge pull request #(\d+) from [^/\s]+\/(\S+)/;

/** Matches a GitLab merge-commit subject: `Merge branch 'feat/x' into 'develop'`. */
const GITLAB_MERGE_SUBJECT = /^Merge branch '([^']+)' into '[^']+'$/;

/**
 * The merge request reference GitLab writes into a merge commit's body. GitLab writes its own line
 * last, after the description when the description is included, so the LAST match is the one.
 */
const GITLAB_MERGE_REQUEST = /^See merge request \S+!(\d+)$/gm;

/** Matches a GitHub squash-commit subject: `<PR title> (#<n>)`. */
const SQUASH_SUBJECT = /^(.+) \(#(\d+)\)$/;

/** A `feat` PR title and its scope list: `feat: …`, `feat(m139g): …`, `feat(cli,sdk)!: …`. */
const FEAT_TITLE = /^feat(?:\(([^)]*)\))?!?:/;

/** A milestone id, as a scope (`m139g`) or as the title's parenthesised tag (`(M150)`). */
const MILESTONE_ID = /^m(\d+(?:[a-z]\d?)?)$/i;
const TITLE_MILESTONE_TAG = /\(M(\d+(?:[a-z]\d?)?)\)\s*$/i;

/** The committer GitHub writes on a commit it made itself, as a squash merge is. */
const GITHUB_COMMITTER = 'noreply@github.com';

/**
 * A milestone feature branch: `feat/m103-…`, `feat/m101d-…`, `feat/M70h-…`, and a lettered milestone
 * split into numbered parts, `feat/m111e1-…` (one digit after the letter, as plan-lint allows).
 */
const MILESTONE_BRANCH = /^feat\/m(\d+(?:[a-z]\d?)?)(?:-|$)/i;

/** A path whose change alters what a published package ships. */
const PUBLISHED_SOURCE = /^packages\/(?:starters\/)?[^/]+\/src\//;

/**
 * The branch a `main` → `develop` back-merge is opened from. From `v0.13.0` the
 * back-merge must restore `plans/` and `ROADMAP.md` in its merge commit, which
 * cannot be made on `main` itself (docs/releasing.md, "Keep plans and the
 * roadmap off `main`"). Any version matches: the same PR is checked again at the
 * next release, against that release's version.
 */
const BACK_MERGE_BRANCH = /^chore\/back-merge-v\d+\.\d+\.\d+$/;

/** A work branch whose own commits a merge commit brings in: never `release/*`, `main` or `develop`. */
const WORK_BRANCH = /^(?:feat|fix|hotfix|docs|chore)\//;

/** The commit GitHub checks out for a pull request's CI run: `Merge <head> into <base>`. */
const PR_TEST_MERGE = /^Merge [0-9a-f]{40} into [0-9a-f]{40}$/;

/** The milestone tag in an entry's bold lead: `- **… (M101d).**` / `(M101b, V8-2)` / `(M111e1)`. */
const ENTRY_LEAD_TAG = /^- \*\*[^\n]*?\((M\d+(?:[a-z]\d?)?)(?=[,) ])/gm;

/**
 * Parses one merge-commit subject into its PR number and branch, or `null`
 * for a merge that is not a pull request (`Merge remote-tracking branch …`).
 *
 * @param subject - The commit subject line
 * @returns The number and branch, or `null`
 */
export function parseMergeSubject(subject: string): { number: number; branch: string } | null {
  const match = MERGE_SUBJECT.exec(subject);
  if (match === null) return null;
  return { number: Number(match[1]), branch: match[2] };
}

/**
 * Parses one merge commit into its pull request or merge request, or `null` for
 * a merge that is neither. GitHub names the PR in the subject; GitLab names the
 * branch in the subject and the merge request in the body
 * (`See merge request group/project!12`), so a GitLab merge with no such line —
 * a local `git merge` — is not a merge request.
 *
 * @param subject - The commit subject line
 * @param body - The commit body after the subject
 * @returns The number, branch and host, or `null`
 */
export function parseMergeCommit(subject: string, body: string): MergedPullRequestRef | null {
  const github = parseMergeSubject(subject);
  if (github !== null) return github;
  const branch = GITLAB_MERGE_SUBJECT.exec(subject);
  const request = [...body.matchAll(GITLAB_MERGE_REQUEST)].at(-1);
  if (branch === null || request === undefined) return null;
  return { number: Number(request[1]), branch: branch[1], host: 'gitlab' };
}

/**
 * Parses one non-merge commit into the PR GitHub squash-merged it from, or `null` for any other
 * commit. Only a commit GitHub itself committed counts: a branch commit whose subject happens to end
 * in `(#<n>)` (an issue number, as on PR #598's branch) is not a pull request, and a hotfix or
 * release PR merged with a merge commit keeps such commits in the range.
 *
 * @param subject - The commit subject line
 * @param committerEmail - The commit's committer email
 * @returns The number and the PR title (with an empty branch), or `null`
 */
export function parseSquashCommit(
  subject: string,
  committerEmail: string,
): MergedPullRequestRef | null {
  if (committerEmail !== GITHUB_COMMITTER) return null;
  const match = SQUASH_SUBJECT.exec(subject);
  if (match === null) return null;
  return { number: Number(match[2]), branch: '', title: match[1] };
}

/** A merged pull request or merge request before its changed paths are read. */
export type MergedPullRequestRef = Omit<MergedPullRequest, 'changedPaths'>;

/**
 * The reference a changelog entry uses for a merge: `!<n>` for a GitLab merge
 * request, `#<n>` for a GitHub pull request.
 *
 * @param pr - The merged pull request or merge request
 * @returns `!<n>` or `#<n>`
 */
export function mergeReference(pr: MergedPullRequestRef): string {
  return `${pr.host === 'gitlab' ? '!' : '#'}${pr.number}`;
}

/** One `## [version]` section of the changelog. */
interface Section {
  readonly heading: string;
  readonly version: string;
  readonly body: string;
}

/**
 * Splits a changelog into its `## [version]` sections, in file order.
 *
 * @param changelog - `CHANGELOG.md` contents
 * @returns The sections; the first is the topmost heading
 */
export function splitSections(changelog: string): readonly Section[] {
  const sections: Section[] = [];
  const lines = changelog.split('\n');
  let current: { heading: string; version: string; body: string[] } | null = null;
  for (const line of lines) {
    const match = /^## \[([^\]]+)\]/.exec(line);
    if (match !== null) {
      if (current !== null) {
        sections.push({ ...current, body: current.body.join('\n') });
      }
      current = { heading: line, version: match[1], body: [] };
      continue;
    }
    current?.body.push(line);
  }
  if (current !== null) sections.push({ ...current, body: current.body.join('\n') });
  return sections;
}

/**
 * The section a release built from this tree would ship: a non-empty
 * `[Unreleased]` (on `develop`, and on a release branch before the rename),
 * else the version's own section (after the bump has renamed the heading).
 *
 * @param changelog - `CHANGELOG.md` contents
 * @param version - The version being verified
 * @returns The shipping section
 * @throws {Error} When neither exists — there is nothing to check against
 */
export function shippingSection(
  changelog: string,
  version: string,
): { readonly heading: string; readonly version: string; readonly body: string } {
  const sections = splitSections(changelog);
  const unreleased = sections.find((section) => section.version === 'Unreleased');
  const shipping =
    unreleased !== undefined && unreleased.body.trim() !== ''
      ? unreleased
      : sections.find((section) => section.version === version);
  if (shipping === undefined) {
    throw new Error(
      `CHANGELOG.md has neither a non-empty '## [Unreleased]' section nor a '## [${version}]' ` +
        'section to check merged pull requests against.',
    );
  }
  return shipping;
}

/**
 * The identifier the shipping section must carry for a PR, or `null` when the
 * PR needs no entry.
 *
 * @param pr - The merged pull request
 * @param version - The version being verified; its own release PR
 *   (`release/v<version>`) needs no entry, and neither does a back-merge from `main`
 *   or `chore/back-merge-v<version>`
 * @returns `M<id>` for a milestone branch, `#<n>` (GitHub) or `!<n>` (GitLab) for any
 *   other branch that changed a published `src/` tree, `null` otherwise
 */
export function requiredToken(pr: MergedPullRequest, version?: string): string | null {
  if (version !== undefined && pr.branch === `release/v${version}`) return null;
  if (pr.branch === 'main' || BACK_MERGE_BRANCH.test(pr.branch)) return null;
  const milestone = MILESTONE_BRANCH.exec(pr.branch)?.[1] ?? titleMilestone(pr.title ?? '');
  if (milestone !== undefined) return `M${milestone}`;
  return pr.changedPaths.some((path) => PUBLISHED_SOURCE.test(path)) ? mergeReference(pr) : null;
}

/**
 * The milestone a squash-merged PR's title names, read only from a `feat` title (as only a
 * `feat/m…` branch names one): a scope that is a milestone id (`feat(m139g): …`), else a
 * parenthesised tag that ends the title (`feat: … (M150)`).
 *
 * @param title - The PR title
 * @returns The milestone id without its `M`, or `undefined`
 */
export function titleMilestone(title: string): string | undefined {
  const feat = FEAT_TITLE.exec(title);
  if (feat === null) return undefined;
  const scoped = (feat[1] ?? '')
    .split(',')
    .map((scope) => MILESTONE_ID.exec(scope.trim())?.[1])
    .find((id) => id !== undefined);
  return scoped ?? TITLE_MILESTONE_TAG.exec(title)?.[1];
}

/** Whether `token` appears in `text` as a whole identifier. */
function mentions(text: string, token: string): boolean {
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // A milestone id must not continue into a letter (`M101` vs `M101d`); a PR
  // number must not continue into a digit (`#40` vs `#405`, `!40` vs `!405`).
  return new RegExp(`${escaped}(?![0-9a-z])`, 'i').test(text);
}

/**
 * Checks merged PRs against the changelog.
 *
 * @param changelog - `CHANGELOG.md` contents
 * @param version - The version being verified; names the shipping section
 *   when `[Unreleased]` is empty
 * @param merged - Every PR merged since the previous release tag
 * @returns Findings plus the counts that show the check ran over something
 * @throws {Error} When the changelog has neither a non-empty `[Unreleased]`
 *   section nor a `[version]` section — there is nothing to check against
 */
export function checkChangelogPrs(
  changelog: string,
  version: string,
  merged: readonly MergedPullRequest[],
): ChangelogPrResult {
  const sections = splitSections(changelog);
  const shipping = shippingSection(changelog, version);
  // By version, not identity: `shippingSection` parses its own copy.
  const published = sections.filter(
    (section) => section.version !== shipping.version && section.version !== 'Unreleased',
  );

  const findings: ChangelogPrFinding[] = [];
  let represented = 0;
  let exempt = 0;
  for (const pr of merged) {
    const token = requiredToken(pr, version);
    if (token === null) {
      exempt += 1;
      continue;
    }
    if (mentions(shipping.body, token)) {
      represented += 1;
    } else {
      findings.push({ pr, expectedToken: token, kind: 'missing' });
    }
    if (!token.startsWith('M')) continue;
    for (const section of published) {
      const leads = [...section.body.matchAll(ENTRY_LEAD_TAG)].map((match) => match[1]);
      if (leads.some((lead) => lead.toLowerCase() === token.toLowerCase())) {
        findings.push({ pr, expectedToken: token, kind: 'misfiled', foundIn: section.heading });
      }
    }
  }
  return { findings, shippingSection: shipping.heading, represented, exempt };
}

/** The subprocess runner the git seam uses; injectable so the seam is testable. */
export type GitRunner = (args: readonly string[]) => Promise<string>;

/**
 * Runs git and returns its stdout.
 *
 * @param args - Arguments after `git`
 * @returns stdout
 * @throws {Error} With git's stderr when the command fails
 */
export async function runGit(args: readonly string[]): Promise<string> {
  const output = await runProcess('git', [...args]);
  if (!(output.code === 0)) {
    throw new Error(`git ${args.join(' ')} failed: ${output.stderr.trim()}`);
  }
  return output.stdout;
}

/**
 * Lists every pull request merged after the most recent reachable `v*` tag.
 *
 * @param git - The git runner; defaults to a real subprocess
 * @param pullRequestBranch - The source branch of the PR a CI run checks out; defaults to
 *   `GITHUB_HEAD_REF`, which GitHub Actions sets only for a pull request run
 * @returns The previous tag and the PRs merged since it
 * @throws {Error} When no tag is reachable — a shallow clone — because a check
 *   that then found nothing to compare would pass while checking nothing; and when
 *   GitHub committed a non-merge commit whose subject names no PR outside every
 *   `feat/`, `fix/`, `hotfix/`, `docs/` or `chore/` branch (not a back-merge) a PR
 *   merged with a merge commit, and outside such a PR a CI run checks out, because skipping
 *   it would pass with that PR unchecked
 */
export async function mergedPullRequests(
  git: GitRunner = runGit,
  pullRequestBranch: string | undefined = process.env['GITHUB_HEAD_REF'],
): Promise<{ previousTag: string; merged: readonly MergedPullRequest[] }> {
  let previousTag: string;
  try {
    // On a tag-triggered release run the release's own tag sits on HEAD, and
    // describing HEAD would pick it — an empty range, so the check would pass
    // while checking nothing. Describe from the parent in that case only.
    const tagsAtHead = (await git(['tag', '--points-at', 'HEAD', '--list', 'v*']))
      .split('\n')
      .filter((tag) => tag.trim() !== '');
    const describeFrom = tagsAtHead.length === 0 ? 'HEAD' : 'HEAD^';
    previousTag = (
      await git(['describe', '--tags', '--abbrev=0', '--match', 'v*', describeFrom])
    ).trim();
  } catch (error: unknown) {
    throw new Error(
      'No release tag is reachable from HEAD, so merged pull requests cannot be listed. ' +
        'In CI this means a shallow checkout: set `fetch-depth: 0` on the job. ' +
        `(${error instanceof Error ? error.message : String(error)})`,
      { cause: error },
    );
  }
  // One record per merge, ended by \x1e: GitLab names its merge request in the body.
  const log = await git(['log', '--merges', '--format=%H%x1f%s%x1f%b%x1e', `${previousTag}..HEAD`]);
  const merged: MergedPullRequest[] = [];
  // A feat, fix, hotfix, docs or chore PR merged with a merge commit: its branch commits are its
  // own, so a commit GitHub made there (a web-editor edit) with no `(#N)` is not refused. So is such a
  // PR a CI run checks out (`Merge <head> into <base>`), whose commits are not merged yet; a release
  // or back-merge PR's test merge exempts nothing, as it carries develop's or main's squashes.
  const branchMerges: string[] = [];
  const workBranch = (branch: string): boolean =>
    WORK_BRANCH.test(branch) && !BACK_MERGE_BRANCH.test(branch);
  if (
    pullRequestBranch !== undefined &&
    workBranch(pullRequestBranch) &&
    PR_TEST_MERGE.test((await git(['log', '-1', '--format=%s', 'HEAD'])).trim())
  ) {
    branchMerges.push('HEAD');
  }
  for (const record of log.split('\x1e')) {
    if (record.trim() === '') continue;
    const [hash, subject, body] = record.replace(/^\n+/, '').split('\x1f');
    const parsed = parseMergeCommit(subject ?? '', body ?? '');
    if (parsed === null) continue;
    if (workBranch(parsed.branch)) {
      branchMerges.push(hash ?? '');
    }
    merged.push({ ...parsed, changedPaths: await changedPaths(git, hash ?? '') });
  }
  // A squash-merged PR is one commit GitHub committed. Each number is read once.
  const squashLog = await git([
    'log',
    '--no-merges',
    '--format=%H%x1f%ce%x1f%s',
    `${previousTag}..HEAD`,
  ]);
  const squashed = new Map<number, MergedPullRequest>();
  let insideBranchMerge: Set<string> | undefined;
  for (const line of squashLog.split('\n')) {
    const [hash, committer, subject] = line.split('\x1f');
    // Known limit: a suggestion applied in GitHub's editor whose subject ends in `(#N)`, inside a
    // PR merged with a merge commit, reads as PR N. For an issue's number that asks for an entry
    // naming it when the commit changed published source; for a merged PR's number it can take
    // the place of that PR's own title. Reword such a commit before its branch merges. Skipping
    // every commit inside a merged branch instead would hide develop's squashes a hotfix pulled in.
    const parsed = parseSquashCommit(subject ?? '', committer ?? '');
    if (parsed === null) {
      // GitHub committed it outside any branch a PR merged with a merge commit, which is where a
      // squash merge lands: its subject names no PR, so skipping it would pass with that PR
      // unchecked. A release PR's merge does not count, as develop's squashes sit inside it.
      if (committer === GITHUB_COMMITTER) {
        insideBranchMerge ??= new Set(
          (
            await Promise.all(
              branchMerges.map((merge) => git(['rev-list', `${merge}^1..${merge}^2`])),
            )
          ).flatMap((list) => list.split('\n')),
        );
        if (!insideBranchMerge.has(hash ?? '')) {
          throw new Error(
            `commit ${(hash ?? '').slice(0, 9)} ("${subject ?? ''}") was committed by GitHub, but ` +
              'its subject lacks the (#N) suffix, so this check cannot tell which PR it came from ' +
              'or whether the CHANGELOG covers it: a squash merged without the suffix, or an edit ' +
              'made in GitHub on the branch being checked. Merge PRs with the documented ' +
              '`gh pr merge --squash` command, and reword such an edit before its branch merges.',
          );
        }
      }
      continue;
    }
    const paths = await changedPaths(git, hash ?? '');
    const earlier = squashed.get(parsed.number);
    squashed.set(parsed.number, {
      ...(earlier ?? parsed),
      changedPaths: [...(earlier?.changedPaths ?? []), ...paths],
    });
  }
  return { previousTag, merged: [...merged, ...squashed.values()] };
}

/** Every path one commit changed against its first parent. */
async function changedPaths(git: GitRunner, hash: string): Promise<readonly string[]> {
  const paths = await git(['diff', '--name-only', `${hash}^1`, hash]);
  return paths.split('\n').filter((path) => path !== '');
}

/**
 * Formats findings for the verify-release problem list.
 *
 * @param result - A check result
 * @returns One line per finding
 */
export function describeFindings(result: ChangelogPrResult): readonly string[] {
  return result.findings.map((finding) => {
    const label = finding.pr.branch === '' ? (finding.pr.title ?? '') : finding.pr.branch;
    const pr = `${finding.pr.host === 'gitlab' ? 'MR' : 'PR'} ${mergeReference(finding.pr)} (${label})`;
    if (finding.kind === 'missing') {
      return (
        `${pr} merged since the previous tag but ${result.shippingSection} names no entry ` +
        `carrying \`${finding.expectedToken}\` — add one, or name the PR as \`${finding.expectedToken}\`` +
        ` in the entry that already covers it.`
      );
    }
    return (
      `${pr} has an entry filed under \`${finding.foundIn}\`, which was published before this ` +
      `PR merged — move it into ${result.shippingSection}.`
    );
  });
}
