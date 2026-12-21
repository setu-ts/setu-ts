import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import {
  buildReleaseBody,
  extractReleaseNotes,
  isPrerelease,
} from '../../scripts/release-notes.ts';

const CHANGELOG = [
  '# Changelog',
  '',
  '## [0.1.0-alpha.9] - 2026-08-26',
  '',
  '### Added',
  '',
  '- A thing.',
  '',
  '## [0.1.0-alpha.8] - 2026-08-14',
  '',
  '### Fixed',
  '',
  '- An older thing.',
  '',
].join('\n');

describe('extractReleaseNotes', () => {
  it('returns the section bounded by the next version heading', () => {
    expect(extractReleaseNotes(CHANGELOG, '0.1.0-alpha.9')).toBe('### Added\n\n- A thing.');
  });

  it('reads a section that runs to the end of the file', () => {
    expect(extractReleaseNotes(CHANGELOG, '0.1.0-alpha.8')).toBe('### Fixed\n\n- An older thing.');
  });

  it('returns null for a version the changelog does not carry', () => {
    expect(extractReleaseNotes(CHANGELOG, '9.9.9')).toBeNull();
  });

  it('returns null for a heading with an empty section', () => {
    const empty = '## [1.0.0] - 2026-01-01\n\n## [0.9.0] - 2025-12-01\n\n- old\n';
    expect(extractReleaseNotes(empty, '1.0.0')).toBeNull();
  });

  it('does not match a version that merely starts with the same digits', () => {
    // `## [0.1.0]` must not be satisfied by `## [0.1.0-alpha.9]`, and the
    // reverse must not happen either — the bracket is part of the heading.
    const both = '## [0.1.0-alpha.9]\n\n- pre\n\n## [0.1.0]\n\n- final\n';
    expect(extractReleaseNotes(both, '0.1.0')).toBe('- final');
  });
});

describe('isPrerelease', () => {
  it('treats a semver prerelease identifier as a prerelease', () => {
    expect(isPrerelease('0.1.0-alpha.9')).toBe(true);
  });

  it('treats a plain version as a full release', () => {
    // The flag is derived rather than hardcoded, so 1.0.0 stops being marked
    // prerelease without anyone remembering to edit the workflow.
    expect(isPrerelease('1.0.0')).toBe(false);
  });
});

describe('buildReleaseBody', () => {
  it('carries a pinned install line, the notes, and the pre-alpha.8 note', () => {
    const body = buildReleaseBody('### Added\n\n- A thing.', '0.1.0-alpha.9');
    // Pinned so a reader installs the release they are reading.
    expect(body).toContain(
      'npm install @setu-ts/kernel@0.1.0-alpha.9 @setu-ts/runtime@0.1.0-alpha.9',
    );
    expect(body).not.toContain('jsr:');
    expect(body).toContain('- A thing.');
    expect(body).toContain('Releases before `v0.1.0-alpha.8` shipped as tags only');
  });
});

describe('the real CHANGELOG', () => {
  it('yields a body for the most recently published version', async () => {
    // Drives the actual file, not a fixture: the extraction is bounded by the
    // heading format the repo really uses, and a format change here would
    // otherwise surface only during a tag run that cannot be rehearsed.
    const changelog = await readFile('CHANGELOG.md', 'utf8');
    const notes = extractReleaseNotes(changelog, '0.1.0-alpha.8');
    expect(notes).not.toBeNull();
    expect(notes?.length ?? 0).toBeGreaterThan(200);
    expect(notes).not.toContain('## [0.1.0-alpha.7]');
  });
});

/**
 * Returns one job's block from a workflow, by indentation.
 *
 * A workflow-wide substring says nothing about WHERE a command runs, and the
 * distinction is the whole point of the assertion using this: a step in a
 * tag-only job is not a step on the pull-request path. Slicing beats parsing
 * here only because it needs no YAML dependency for a two-level lookup; it is
 * anchored to `\n  <name>:\n` and ends at the next key of the same depth, so a
 * job whose name is a prefix of another cannot be confused for it.
 *
 * @param workflow - The workflow file's contents
 * @param name - The job key to extract
 * @returns That job's block, including its own key line
 */
function jobBlock(workflow: string, name: string): string {
  const start = workflow.indexOf(`\n  ${name}:\n`);
  if (start === -1) throw new Error(`No job '${name}' in the workflow.`);
  const rest = workflow.slice(start + 1);
  const next = rest.search(/\n {2}[A-Za-z0-9_-]+:\n/);
  return next === -1 ? rest : rest.slice(0, next);
}

/**
 * Escapes a literal for embedding in a `RegExp`.
 *
 * @param value - Literal text
 * @returns The same text, safe as a pattern
 */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Asserts a workflow declares `text` as an ACTIVE line, not merely somewhere.
 *
 * A `toContain` is satisfied by a commented-out declaration — the `#` sits
 * before the key, so the substring survives commenting out the line that gives
 * it effect. Anchoring to the start of a line, after indentation only, is what
 * tells an active mapping entry from a disabled one.
 *
 * @param block - The workflow or job text to search
 * @param text - The `key: value` pair that must be live
 * @returns A pattern matching only the active form
 */
function activeLine(text: string): RegExp {
  return new RegExp(`^ +${escapeRegExp(text)}$`, 'm');
}

/**
 * Extracts one named step's block from a job, by indentation.
 *
 * Starts at the step's own `- name:` line, so the comment block above it is
 * excluded: prose may legitimately differ between two workflows while the step
 * they run must not. Throws when the step is absent, so a comparison against a
 * renamed or deleted step fails loudly instead of comparing nothing.
 *
 * @param job - A job block from `jobBlock`
 * @param name - The step's `name` value
 * @returns That step's lines, `- name:` included
 */
function stepBlock(job: string, name: string): string {
  const lines = job.split('\n');
  const start = lines.findIndex((line) => line.trim() === `- name: ${name}`);
  if (start === -1) throw new Error(`No step '${name}' in the job.`);
  const indent = lines[start]!.length - lines[start]!.trimStart().length;
  let end = start + 1;
  while (end < lines.length) {
    const line = lines[end]!;
    const text = line.trimStart();
    const atStepIndent = line.length - text.length === indent;
    // A comment at the step's own indentation introduces the NEXT step, so the
    // scan has to stop there too. Breaking only on a sibling `- ` swept that
    // step's prose into this block — the opposite of what the paragraph above
    // promises — and the comparison below passed anyway because ci.yml and
    // release.yml happened to carry byte-identical prose. drift.yml does not,
    // and should not have to.
    if (atStepIndent && (text.startsWith('- ') || text.startsWith('#'))) break;
    end += 1;
  }
  return lines.slice(start, end).join('\n').trimEnd();
}

/**
 * Extracts one mapping block from a job, by its key.
 *
 * Returns the block's body without its own key line, so a caller matches the
 * entries rather than the heading. Throws when the key is absent, so a
 * comparison against a renamed section fails loudly instead of comparing an
 * empty string.
 *
 * @param job - A job block from `jobBlock`
 * @param key - The mapping key, e.g. `env`
 * @returns That mapping's lines
 */
function jobSection(job: string, key: string): string {
  const lines = job.split('\n');
  const start = lines.findIndex((line) => line.trim() === `${key}:`);
  if (start === -1) throw new Error(`No '${key}:' in the job.`);
  const indent = lines[start]!.length - lines[start]!.trimStart().length;
  let end = start + 1;
  while (end < lines.length) {
    const line = lines[end]!;
    const text = line.trimStart();
    if (text !== '' && line.length - text.length <= indent) break;
    end += 1;
  }
  return lines.slice(start + 1, end).join('\n');
}

/**
 * Every workflow that re-runs the full suite, and the job in it that does.
 *
 * ci.yml's `deno` job is the reference rather than a member: the backends are
 * derived FROM it, so listing it here would compare it with itself.
 *
 * `expectedStep` builds the step this consumer must declare out of ci.yml's,
 * so a permitted difference is asserted rather than tolerated — dropping
 * drift.yml's extra line fails here just as adding one to release.yml would.
 */
const SUITE_CONSUMERS: readonly {
  readonly workflow: string;
  readonly job: string;
  readonly expectedStep: (step: string) => string;
}[] = [
  {
    workflow: '.github/workflows/release.yml',
    job: 'gates',
    expectedStep: (step) => step,
  },
  {
    workflow: '.github/workflows/drift.yml',
    job: 'fresh-resolution',
    // drift.yml's whole output is a report, so each backend step there carries
    // `continue-on-error: true`: without it one failed image pull skips every
    // backend step after it and files an issue blaming a wall of unrelated
    // test failures on dependency drift.
    expectedStep: (step) => step.replace('\n', '\n        continue-on-error: true\n'),
  },
];

describe('release workflow wiring', () => {
  it('builds its notes with this script rather than inlined shell', async () => {
    // The Publish step's own comment records what a workflow copy of logic
    // that lives elsewhere already cost: it drifted, omitted two permission
    // flags, and failed three consecutive releases. A reimplementation of the
    // extraction inside the workflow would be exercised only by a tag run,
    // which cannot be rehearsed — so the call is pinned here.
    const workflow = await readFile('.github/workflows/release.yml', 'utf8');
    expect(workflow).toContain('scripts/release-notes.ts');
    expect(workflow).toContain('gh release create');
  });

  it('creates the release AFTER publishing, so a failure cannot cost the publish', async () => {
    const workflow = await readFile('.github/workflows/release.yml', 'utf8');
    const publish = workflow.indexOf('- name: Publish');
    const release = workflow.indexOf('- name: Create GitHub Release');
    expect(publish).toBeGreaterThan(-1);
    expect(release).toBeGreaterThan(publish);
  });

  it('verifies release consistency on the PR path, not only on a tag', async () => {
    // `release:verify` is the only gate for version agreement across all 47
    // manifests, cross-package specifier resolvability, whole-workspace
    // coverage and `@module`-first entrypoints. It ran ONLY on a tag until
    // v0.2.0 — after a release PR had already been merged — so a release
    // branch could be accepted with none of them checked. `publish:check`
    // sees none of it.
    //
    // Asserted INSIDE the job and against the trigger, not as a substring of
    // the file: a bare `toContain` passes just as well when the command sits
    // in a comment, or is moved to a tag-only job, which is precisely the
    // arrangement this pins against.
    const workflow = await readFile('.github/workflows/ci.yml', 'utf8');
    expect(workflow).toMatch(/^on:\n(?:.*\n)*? {2}pull_request:/m);

    // One assertion, pinning the whole command as a real `run:` step: a
    // `toContain` is satisfied by a commented-out line, and the version source
    // is read from the workspace rather than written here, because a literal
    // would need editing every release and would silently verify the wrong
    // version if it were missed.
    const job = jobBlock(workflow, 'publish-dry-run');
    expect(job).toMatch(
      /^ +run: pnpm run release:verify "\$\(jq -r \.version packages\/kernel\/package\.json\)"$/m,
    );
  });

  it('sweeps for residual version references on both the PR and tag paths', async () => {
    // The sweep covers what `release:verify` structurally cannot: it reads
    // manifests, while a stale `@setu-ts` specifier in a `src` tree or a
    // lockfile still RESOLVES. Measured — reverting one `packages/sdk/src`
    // specifier leaves `deno check`, the full suite, `publish:check` AND
    // `release:verify` green, and publishes a package depending on the
    // previous release.
    //
    // Pinned on BOTH paths for the reason the backend-parity test below gives:
    // a gate present on the PR job and absent on the tag job is a weaker gate
    // in front of an immutable publish, and nothing else would say so.
    // Asserted as real `run:` lines inside their jobs, since a bare
    // `toContain` is satisfied by a commented-out line.
    const ci = await readFile('.github/workflows/ci.yml', 'utf8');
    expect(jobBlock(ci, 'publish-dry-run')).toMatch(/^ +run: pnpm run check:versions$/m);

    const release = await readFile('.github/workflows/release.yml', 'utf8');
    expect(release).toMatch(/^ +run: pnpm run check:versions "\$\{GITHUB_REF_NAME#v\}"$/m);
  });

  it('fetches full history in every workflow that runs the suite', async () => {
    // The suite runs `release:verify`, whose check 9 needs the previous `v*`
    // tag reachable from HEAD. drift.yml checked out shallow, so the check
    // refused there while passing on every PR, and the weekly job filed issue
    // #413 blaming dependency drift for a failure no dependency caused.
    // Required of the PR job too, as the reference the consumers follow.
    const depth = activeLine('fetch-depth: 0');
    const ci = await readFile('.github/workflows/ci.yml', 'utf8');
    expect(jobBlock(ci, 'node')).toMatch(depth);
    for (const consumer of SUITE_CONSUMERS) {
      const workflow = await readFile(consumer.workflow, 'utf8');
      expect({
        workflow: consumer.workflow,
        depth: depth.test(jobBlock(workflow, consumer.job)),
      }).toEqual({ workflow: consumer.workflow, depth: true });
    }
  });

  it('starts every backend the PR job starts, in every workflow that runs the suite', async () => {
    // A backend a workflow does not start is a guarded suite that skips there
    // while passing on every PR. That is invisible: only `REDIS_URL` has a
    // CI-reachability assertion, so the rest degrade to a silent skip and the
    // job stays green. v0.2.0 shipped with DynamoDB Local and the Bigtable
    // emulator missing from the tag run for exactly that reason, and the
    // weekly drift job started none of the twelve — so six suites (70 steps)
    // skipped in the one job whose entire purpose is noticing that a new
    // dependency broke something, while the one assertion that IS visible
    // turned its report red for a reason that was never drift.
    //
    // Derived from ci.yml rather than listed by hand, because a hand-written
    // list is what drifted: a backend added to the PR job is automatically
    // required in every consumer below.
    const ci = await readFile('.github/workflows/ci.yml', 'utf8');
    const prJob = jobBlock(ci, 'node');

    // Matched as ACTIVE lines rather than substrings: commenting a declaration
    // out leaves the `key: value` text intact, so a `toContain` passes while
    // the backend is gone — the same weakness this file already pins against
    // for the release-verify step.
    const images = [...prJob.matchAll(/^ +image: (\S+)$/gm)].map((match) => match[1]);
    expect(images.length).toBeGreaterThan(5);

    // The whole job-level `env` block, entry by entry: a started container the
    // suite cannot address is no gate. Matched as a block rather than by a
    // `*_URL`/`*_URI`/`*_ENDPOINT` name pattern, which checked 9 of the 16
    // entries and left `KAFKA_BROKERS`, `S3_BUCKET`, `SQS_REGION` and the four
    // credential keys free to be dropped from a consumer while this passed —
    // and the Kafka, S3 and SQS suites guard on exactly those, so each would
    // have degraded to the silent skip this test exists to prevent.
    const environment = [...jobSection(prJob, 'env').matchAll(/^ +([A-Z0-9_]+): (\S+)$/gm)];
    expect(environment.length).toBeGreaterThan(10);

    // The backends that cannot be service containers — each needs a command
    // or an argument, and `options` reaches `docker create` BEFORE the image
    // while the command comes after it — so no image or endpoint pin above
    // reaches them. Compared byte-for-byte against ci.yml's own steps rather
    // than pinned as literals, so changing an image, a published port, a
    // command or a readiness probe on the PR side requires the same change in
    // every consumer.
    //
    // The step NAMES are derived too: every PR-job step that runs `docker run`.
    // This list was hand-written, and M107's MongoDB replica-set step was added
    // to all three workflows but not to it, so drift.yml's copy shipped without
    // its `continue-on-error: true` and nothing here noticed.
    const stepBackends = [...prJob.matchAll(/^ +- name: (.+)$/gm)]
      .map((match) => match[1]!)
      .filter((name) => stepBlock(prJob, name).includes('docker run'));
    expect(stepBackends).toContain('Start a MongoDB replica set (outbox suites)');
    expect(stepBackends.length).toBeGreaterThanOrEqual(6);

    for (const { workflow, job, expectedStep } of SUITE_CONSUMERS) {
      const text = await readFile(workflow, 'utf8');
      const consumer = jobBlock(text, job);
      for (const image of images) {
        expect(consumer).toMatch(activeLine(`image: ${image}`));
      }
      const consumerEnvironment = jobSection(consumer, 'env');
      for (const [, name, value] of environment) {
        expect(consumerEnvironment).toMatch(activeLine(`${name}: ${value}`));
      }
      for (const backend of stepBackends) {
        expect(stepBlock(consumer, backend)).toBe(expectedStep(stepBlock(prJob, backend)));
      }
    }
  });

  it('installs every toolchain the PR job installs, in every workflow that runs the suite', async () => {
    // The CLI e2e suites spawn `bun` (M114). ci.yml's `node` job installs it
    // and release.yml's gates job did not, so the v0.10.0 tag run failed with
    // `spawn bun ENOENT` on a tree every PR check had passed.
    const ci = await readFile('.github/workflows/ci.yml', 'utf8');
    const prJob = jobBlock(ci, 'node');
    const uses = (job: string, tool: string): boolean =>
      new RegExp(`^ +- uses: \\S*/${tool}@`, 'm').test(job);
    // helm joined the list after the v0.13.0 tag run: ci.yml pins it for the
    // tooling shard's render check and release.yml did not (#601).
    const toolchains = ['setup-bun', 'setup-deno', 'setup-helm'].filter((tool) =>
      uses(prJob, tool),
    );
    expect(toolchains).toContain('setup-bun');
    expect(toolchains).toContain('setup-helm');
    for (const { workflow, job } of SUITE_CONSUMERS) {
      const consumer = jobBlock(await readFile(workflow, 'utf8'), job);
      for (const tool of toolchains) {
        expect({ workflow, tool, present: uses(consumer, tool) }).toEqual({
          workflow,
          tool,
          present: true,
        });
      }
    }
  });

  it("keeps a failed CLI shard's report on the PR path, and still refuses to publish", async () => {
    // The CLI shards report through Vitest blobs and print no per-test failure,
    // so a failed shard is diagnosable only if its blob is uploaded and merged
    // anyway. ci.yml does both under `always()`; release.yml runs plain tests
    // without coverage, so it carries no blob uploads or cli-coverage job.
    const blobUploads = (workflow: string): string[] =>
      [...workflow.matchAll(/^ +if: (.*)\n +with:\n +name: cli-blob-\d$/gm)].map(
        (match) => match[1] ?? '',
      );
    const ci = await readFile('.github/workflows/ci.yml', 'utf8');
    const release = await readFile('.github/workflows/release.yml', 'utf8');
    const conditions = blobUploads(ci);
    expect(conditions).toHaveLength(4);
    for (const condition of conditions) expect(condition).toMatch(/^always\(\) && /);
    expect(jobBlock(ci, 'cli-coverage')).toMatch(/^ {4}if: always\(\)/m);
    expect(ci).toContain('test:coverage');

    expect(blobUploads(release)).toEqual([]);
    expect(release).not.toContain('test:coverage');
    expect(release).not.toContain('cli-coverage');
    expect(release).not.toContain('cli-blob-');

    // The other half: a failed gate shard must not open the way to
    // publishing. `publish` names no status function, so GitHub
    // applies `success()` to every need, and a failed gate skips it.
    const publish = jobBlock(release, 'publish');
    expect(publish).toMatch(/^ {4}needs: gates$/m);
    expect(/^ {4}if: (.*)$/m.exec(publish)?.[1]).not.toMatch(
      /always\(\)|failure\(\)|cancelled\(\)/,
    );
  });

  it('flags a 0.x release as a prerelease, not only a -suffix version', async () => {
    // v0.2.0 dropped the `alpha` label without freezing the API, so matching
    // only `*-*` would publish a Release object presented as stable. The
    // `0.*` arm is dropped at 1.0 and not before.
    const workflow = await readFile('.github/workflows/release.yml', 'utf8');
    expect(workflow).toContain('case "$version" in 0.*|*-*) prerelease=\'--prerelease\' ;; esac');
  });

  it('grants the contents:write the release step needs', async () => {
    // Tokenless OIDC covers the JSR publish; creating a Release object does
    // not ride on it, and the job token is read-only by default.
    const workflow = await readFile('.github/workflows/release.yml', 'utf8');
    expect(workflow).toContain('contents: write');
  });
});
