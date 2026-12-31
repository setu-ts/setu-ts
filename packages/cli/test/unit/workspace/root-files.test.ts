import { VERSION } from '../../../src/constants.ts';
import { describe, expect, it } from 'vitest';
import { createFakeFs } from '../../fixtures/fake-fs.ts';
import { runCli } from '../../../src/cli.ts';
import { firstDuplicatePath } from '../../../src/utils/file-writer.ts';
import {
  workspaceRootFiles,
  renderTransportSection,
  replaceTransportSection,
  TRANSPORT_README_MARKERS,
} from '../../../src/workspace/root-files.ts';
import { frameworkSpecifier } from '../../../src/templates/framework-specifier.ts';
import { renderReleaseAgeNpmrc } from '../../../src/templates/root-settings.ts';
import { WORKSPACE_MANIFEST, WORKSPACE_VERSION } from '../../../src/workspace/manifest.ts';
import { brokerSpec } from '../../../src/workspace/transport.ts';
import { workspaceProfile } from '../../../src/workspace/runtime-profile.ts';
import { BUN_WORKSPACE_CONFIG } from '../../../src/workspace/library.ts';

/** The default transport every existing assertion was written against. */
const HTTP = brokerSpec('memory');

/**
 * The Deno profile these assertions describe. Node is the default since 0.9;
 * the npm root is asserted in `runtime-profile.test.ts`.
 */
const DENO = workspaceProfile('deno');

/**
 * Reads one emitted file's contents.
 *
 * @param path - The path to read
 * @returns Its contents
 */
function contentsOf(path: string): string {
  const file = workspaceRootFiles('acme', 3000, HTTP, DENO).find(
    (candidate) => candidate.path === path,
  );
  expect(file).toBeDefined();
  return file?.contents ?? '';
}

describe('workspaceRootFiles', () => {
  it('prints member-specific export lines even without a backing service', () => {
    for (const broker of ['memory', 'redis'] as const) {
      const section = renderTransportSection(brokerSpec(broker), DENO, undefined, [
        'WEB_SESSION_SECRET',
        'ADMIN_WEB_SESSION_SECRET',
      ]);
      expect(section).toContain('## Run the stack');
      expect(section).toContain('export WEB_SESSION_SECRET="$(openssl rand -hex 32)"');
      expect(section).toContain('export ADMIN_WEB_SESSION_SECRET="$(openssl rand -hex 32)"');
      expect(section).toContain('Compose refuses to start');
      expect(section.indexOf('export WEB_SESSION_SECRET')).toBeLessThan(
        section.indexOf('docker compose'),
      );
    }
    const section = renderTransportSection(HTTP, DENO);
    const before = `user intro\n${section}\nuser footer`;
    expect(replaceTransportSection(before, 'replacement')).toEqual({
      contents: 'user intro\nreplacement\nuser footer',
    });
    for (const source of [
      undefined,
      '',
      TRANSPORT_README_MARKERS.start,
      TRANSPORT_README_MARKERS.end + TRANSPORT_README_MARKERS.start,
    ])
      expect('notice' in replaceTransportSection(source, section)).toBe(true);
  });
  it('ignores production outputs and selects the hoisted linker only on Bun', () => {
    for (const runtime of ['deno', 'node', 'bun'] as const) {
      const files = workspaceRootFiles('acme', 3000, HTTP, workspaceProfile(runtime));
      const ignored = files.find((file) => file.path === '.gitignore')!.contents;
      expect(ignored).toContain('apps/*/build/');
      expect(ignored.includes('apps/*/dist/')).toBe(runtime !== 'deno');
      expect(files.find((file) => file.path === 'bunfig.toml')?.contents).toBe(
        runtime === 'bun' ? BUN_WORKSPACE_CONFIG : undefined,
      );
    }
  });
  it('carries the dependency-age cooldown at a Node root, and neither file at a Bun or Deno root', () => {
    // npm reads the ROOT .npmrc when installing from a member directory, so a
    // Node workspace root carries the cooldown once for every member; a Bun
    // root's cooldown lives inside its bunfig.toml, and a Deno root's inside its
    // deno.json — no root needs the other toolchain's file.
    for (const runtime of ['node', 'bun', 'deno'] as const) {
      const files = workspaceRootFiles('acme', 3000, HTTP, workspaceProfile(runtime));
      const npmrc = files.find((file) => file.path === '.npmrc');
      const bunfig = files.find((file) => file.path === 'bunfig.toml');
      if (runtime === 'node') {
        expect(npmrc?.contents).toBe(renderReleaseAgeNpmrc());
        expect(bunfig).toBeUndefined();
      } else if (runtime === 'bun') {
        expect(bunfig?.contents).toBe(BUN_WORKSPACE_CONFIG);
        expect(npmrc).toBeUndefined();
      } else {
        expect(npmrc).toBeUndefined();
        expect(bunfig).toBeUndefined();
      }
    }
  });
  // M122: the root's test, build and deploy, measured per toolchain; the root manifest is
  // written once, so a new workspace gets them at creation.
  it('gives every root test, build and deploy beside dev, and ignores operator secrets', () => {
    const expected = {
      deno: {
        file: 'deno.json',
        key: 'tasks',
        test: undefined,
        build: `deno run -A --no-lock ${frameworkSpecifier('cli', 'deno')} workspace build`,
        deploy: `deno run -A --no-lock ${frameworkSpecifier('cli', 'deno')} workspace deploy`,
      },
      node: {
        file: 'package.json',
        key: 'scripts',
        test: 'node scripts/test.mjs',
        build: 'setu workspace build',
        deploy: 'setu workspace deploy',
      },
      bun: {
        file: 'package.json',
        key: 'scripts',
        test: 'bun scripts/test.mjs',
        build: 'setu workspace build',
        deploy: 'setu workspace deploy',
      },
    } as const;
    for (const [runtime, want] of Object.entries(expected)) {
      const files = workspaceRootFiles('acme', 3000, HTTP, workspaceProfile(runtime as 'deno'));
      const root = JSON.parse(files.find((file) => file.path === want.file)!.contents) as Record<
        string,
        Record<string, string>
      >;
      expect(root[want.key], runtime).toMatchObject({ build: want.build, deploy: want.deploy });
      // Deno's recursion includes the root, so a root `test` running it would call itself
      // without end (measured, M122): a Deno root has none, and the README gives the command.
      expect(root[want.key]?.['test'], runtime).toBe(want.test);
      expect(files.find((file) => file.path === 'README.md')!.contents).toContain(
        workspaceProfile(runtime as 'deno').testFromRoot,
      );
      expect(files.find((file) => file.path === '.gitignore')!.contents).toContain(
        'k8s/secrets/\n',
      );
      const readme = files.find((file) => file.path === 'README.md')!.contents;
      expect(readme).toContain('## Test, build and deploy');
      expect(readme).not.toContain('The root does not build all members');
    }
  });

  it('declares the CLI the root scripts run on npm, and nothing extra on Deno', () => {
    // `build` and `deploy` run `setu`: before the first member exists nothing else
    // declares it, so the root's own script failed with `setu` not found.
    for (const runtime of ['node', 'bun'] as const) {
      const root = JSON.parse(
        workspaceRootFiles('acme', 3000, HTTP, workspaceProfile(runtime)).find(
          (file) => file.path === 'package.json',
        )!.contents,
      ) as Record<string, unknown>;
      expect(root['devDependencies'], runtime).toEqual({
        '@setu-ts/cli': frameworkSpecifier('cli', 'npm'),
      });
      expect(root['dependencies'], runtime).toBeUndefined();
    }
    const deno = workspaceRootFiles('acme', 3000, HTTP, DENO).find(
      (file) => file.path === 'deno.json',
    )!;
    const root = JSON.parse(deno.contents) as Record<string, unknown>;
    expect(root).not.toHaveProperty('devDependencies');
    expect(root).not.toHaveProperty('dependencies');
    expect(deno.contents).not.toContain('"@setu-ts/cli"');
  });

  it('wraps port-repair guidance around the pinned command on every workspace runtime', () => {
    for (const [runtime, invocation] of [
      ['deno', `deno run -A --no-lock npm:@setu-ts/cli@${VERSION}`],
      ['node', `npx @setu-ts/cli@${VERSION}`],
      ['bun', `bunx @setu-ts/cli@${VERSION}`],
    ] as const) {
      const readme = workspaceRootFiles('acme', 3000, HTTP, workspaceProfile(runtime)).find(
        (file) => file.path === 'README.md',
      )!.contents;
      const paragraph = readme.split('## Ports\n')[1]!.split('\n\n')[1]!;
      expect(paragraph.replaceAll('\n', ' ')).toContain(
        `\`${invocation} workspace ports --reallocate\``,
      );
      for (const line of paragraph.split('\n')) expect(line.length).toBeLessThanOrEqual(100);
    }
  });

  it('emits the root files and its development runner', () => {
    expect(
      workspaceRootFiles('acme', 3000, HTTP, DENO)
        .map((file) => file.path)
        .sort(),
    ).toEqual(
      ['.gitignore', 'README.md', WORKSPACE_MANIFEST, 'deno.json', 'scripts/dev.ts'].sort(),
    );
  });

  it('ignores the React Router typegen directory for members too (V9-11)', () => {
    // Unanchored, so a full-stack member's `apps/<member>/.react-router/` is
    // covered by the same rule as the root's.
    expect(contentsOf('.gitignore')).toContain('.react-router/\n');
  });

  it('ignores each member dotenv file, and keeps the example (V9-39)', () => {
    const ignore = contentsOf('.gitignore');
    expect(ignore).toContain('\n.env\n');
    expect(ignore).toContain('.env.*');
    expect(ignore).toContain('!.env.example');
  });

  it('plans no path twice', () => {
    expect(firstDuplicatePath(workspaceRootFiles('acme', 3000, HTTP, DENO))).toBeUndefined();
  });

  // A GLOB, parsed rather than substring-matched: this is what makes adding a
  // member touch no file the developer owns.
  // BOTH globs, written once: a service goes under apps/ and a library under
  // libs/, and a glob matching nothing is valid (measured), so neither kind of
  // addition ever has to rewrite this file.
  it('declares members by glob so the root is never rewritten', () => {
    const manifest = JSON.parse(contentsOf('deno.json')) as { workspace?: string[] };
    expect(manifest.workspace).toEqual(['./apps/*', './libs/*']);
  });

  it('gives the root a readiness-aware development task with the scoped devtool grant', () => {
    const manifest = JSON.parse(contentsOf('deno.json')) as { tasks?: Record<string, string> };
    // The environment grant is scoped to exactly the three devtool names the
    // runner reads and forwards (M98c); the runner could not read them at all
    // under the previous grant, and an unscoped --allow-env would be wider
    // than three names justify.
    expect(manifest.tasks?.['dev']).toBe(
      'deno run --allow-read --allow-run --allow-net ' +
        '--allow-env=SETU_DEVTOOL_SESSION_ID,SETU_DEVTOOL_SESSION_KEY,SETU_DEVTOOL_MEMBER ' +
        'scripts/dev.ts',
    );
  });

  // A member's gRPC output is neither formattable nor lintable, and a member's
  // own deno.json cannot carry the excludes, so the ROOT names every member's
  // generated directory (the glob form measured against a real `deno fmt
  // --check` and `deno lint`: a badly formatted file under it is not reported).
  it('excludes the members generated directories from fmt and lint', () => {
    const manifest = JSON.parse(contentsOf('deno.json')) as {
      fmt?: { exclude?: string[] };
      lint?: { exclude?: string[] };
    };
    expect(manifest.fmt?.exclude).toEqual(['apps/*/src/gen']);
    expect(manifest.lint?.exclude).toEqual(['apps/*/src/gen']);
    // The npm workspace root carries neither: Prettier formats an npm
    // workspace, and its tooling names its own ignores.
    const npmRoot = JSON.parse(
      workspaceRootFiles('acme', 3000, HTTP, workspaceProfile('node')).find(
        (file) => file.path === 'package.json',
      )!.contents,
    ) as Record<string, unknown>;
    expect(npmRoot).not.toHaveProperty('fmt');
    expect(npmRoot).not.toHaveProperty('lint');
  });

  // Framework pins belong to members: `setu generate` detects installed plugins
  // by reading ONE directory's manifest and never walks up, so pins living only
  // here would make every gated schematic refuse inside a member.
  it('pins no framework package at the root', () => {
    // The import map, not the task strings: a task runs the pinned CLI (M122), which pins
    // nothing a member imports.
    const root = JSON.parse(contentsOf('deno.json')) as { imports?: Record<string, string> };
    expect(JSON.stringify(root.imports ?? {})).not.toContain('@setu-ts/');
  });

  it('starts the workspace manifest empty, at the supported version', () => {
    const manifest = JSON.parse(contentsOf(WORKSPACE_MANIFEST)) as {
      version: number;
      name: string;
      basePort: number;
      members: unknown[];
    };
    expect(manifest).toEqual({
      version: WORKSPACE_VERSION,
      name: 'acme',
      cliVersion: VERSION,
      runtime: 'deno',
      basePort: 3000,
      broker: 'memory',
      members: [],
    });
  });

  it('records the base port it was given', () => {
    const file = workspaceRootFiles('acme', 4100, HTTP, DENO).find(
      (f) => f.path === WORKSPACE_MANIFEST,
    );
    expect(JSON.parse(file?.contents ?? '{}')).toMatchObject({ basePort: 4100 });
  });

  it('names the workspace and the add-a-service command in its README', () => {
    const readme = contentsOf('README.md');
    expect(readme).toContain('# acme');
    expect(readme).toContain(
      `deno run -A --no-lock npm:@setu-ts/cli@${VERSION} generate app orders`,
    );
    expect(readme).toContain(WORKSPACE_MANIFEST);
    // X93-7: the workspace README links the rendered site, not GitHub.
    expect(readme).toContain(
      'A [Setu-TS](https://setu-ts.dev/) workspace: one repository, many deployable services.',
    );
  });
});

// The README's transport section renders differently for each shape a transport
// can take, and a scaffolded workspace's only documentation of its own bus is this
// file — so each arm is rendered rather than assumed.
describe('the workspace README transport section', () => {
  /**
   * Renders the README for a transport.
   *
   * @param name - The transport
   * @param url - A `--transport-url` override, when one applies
   * @returns The README contents
   */
  function readmeFor(name: Parameters<typeof brokerSpec>[0], url?: string): string {
    const files = workspaceRootFiles('acme', 3000, brokerSpec(name), workspaceProfile('deno'), url);
    return files.find((file) => file.path === 'README.md')?.contents ?? '';
  }

  it('says nothing about a connection for a broker that has none', () => {
    const readme = readmeFor('memory');
    expect(readme).toContain('share the **memory** broker');
    // The call style is each member's own choice, and the README says how to make it.
    expect(readme).toContain('generate app <name> --rpc grpc');
    expect(readme).not.toContain('reads its connection value');
    // …and offers no stack, because there is no broker to run.
    expect(readme).not.toContain('Run the stack');
  });

  it('names the variable and the fallback for a broker transport', () => {
    const readme = readmeFor('redis');
    expect(readme).toContain('REDIS_URL');
    expect(readme).toContain('redis://127.0.0.1:6379');
    expect(readme).toContain('Run the stack');
    const prose = readme.replace(/\s+/g, ' ');
    expect(prose).toContain(
      'Members that register `MessagingPlugin` or `QueuePlugin` share the **redis** broker',
    );
    expect(prose).toContain('Each reads its connection value from `REDIS_URL`');
    expect(prose).toContain(
      'receives the variable but connects to nothing until `setu add messaging` (or `queue`)',
    );
  });

  it('shows the override in place of the local default when one is given', () => {
    const readme = readmeFor('redis', 'redis://shared:6379');
    expect(readme).toContain('redis://shared:6379');
    expect(readme).not.toContain('redis://127.0.0.1:6379');
  });

  // M139g audit F2: the README is committed beside AGENTS.md, so it masks the
  // override's userinfo the same way the brief does (V12-58).
  it('masks credentials in the override it shows', () => {
    const readme = readmeFor('redis', 'redis://user:canary-secret@shared:6379');
    expect(readme).toContain('redis://***@shared:6379');
    expect(readme).not.toContain('canary-secret');
    expect(readme).not.toContain('user:');
    expect(readme).toMatch(/`redis:\/\/\*\*\*@shared:6379`\s+\(credentials\s+redacted\)/);
    // An override without credentials is shown as written, with no redaction note.
    const plain = readmeFor('redis', 'redis://shared:6379');
    expect(plain).toContain('`redis://shared:6379`');
    expect(plain).not.toContain('redacted');
    expect(readmeFor('redis')).not.toContain('redacted');
  });

  // Both cloud arms carry an operational fact a developer cannot guess, and the
  // generated README is where they would look for it.
  it('carries the transport operational note when it has one', () => {
    expect(readmeFor('pubsub').replace(/\s+/g, ' ')).toContain('Topics are NOT');
    // The note now names the administration endpoint on 5300 and the failure a
    // developer meets without the admin variable.
    expect(readmeFor('service-bus').replace(/\s+/g, ' ')).toContain(
      'administration endpoint on 5300',
    );
    expect(readmeFor('service-bus')).toContain('ReplyInboxUnavailableError');
    // V9-17: the subject scope every member must use, stated where a workspace
    // developer will look before publishing.
    expect(readmeFor('nats')).toContain('must start with `app.`');
    expect(readmeFor('nats')).toContain("topic: 'app.orders.realtime'");
  });
});

describe('the transport section notice', () => {
  const section = renderTransportSection(HTTP, DENO);

  function noticeOf(source: string | undefined): string {
    const result = replaceTransportSection(source, section);
    expect('notice' in result, 'the notice must be returned').toBe(true);
    return 'notice' in result ? result.notice : '';
  }

  it('names both markers when the README has none', () => {
    const notice = noticeOf('# My own README\n');
    expect(notice).toContain(
      'README.md has no `<!-- setu:transport -->` … `<!-- /setu:transport -->` markers around a transport section, so it was left as it is.',
    );
    expect(notice).toContain(
      'Paste the section below where it belongs; it carries both markers, so later changes keep it current:',
    );
    // The section is still printed below the notice, with both markers, so the
    // instruction never asks for a second pair around it.
    expect(notice).toContain(section);
    expect(section).toContain(TRANSPORT_README_MARKERS.start);
    expect(section).toContain(TRANSPORT_README_MARKERS.end);
    expect(notice).not.toContain('between those two lines');
  });

  it('names only the missing marker when only the start marker is present', () => {
    const notice = noticeOf(`# Mine\n${TRANSPORT_README_MARKERS.start}\n`);
    expect(notice).toContain(
      'README.md has no `<!-- /setu:transport -->` marker after its `<!-- setu:transport -->` line, so it was left as it is.',
    );
    expect(notice).not.toContain('markers around');
    expect(notice).toContain(
      'Replace that `<!-- setu:transport -->` line and the old section text after it with the section below, which carries both markers:',
    );
    expect(notice).toContain(section);
  });

  it('treats a `## Transport` heading without markers the same as no markers at all', () => {
    const withHeading = noticeOf('# Mine\n\n## Transport\n\nSome prose, no markers.\n');
    const withoutHeading = noticeOf('# Mine\n');
    expect(withHeading).toBe(withoutHeading);
  });

  it('finds the closing marker after the opening one, not a stray one above it', () => {
    const readme = `intro\n${TRANSPORT_README_MARKERS.end}\n${TRANSPORT_README_MARKERS.start}\nold\n${TRANSPORT_README_MARKERS.end}\nfooter`;
    const result = replaceTransportSection(readme, 'replacement');
    expect('contents' in result ? result.contents : '').toBe(
      `intro\n${TRANSPORT_README_MARKERS.end}\nreplacement\nfooter`,
    );
  });

  it('replaces the section when both markers are present', () => {
    const before = `user intro\n${section}\nuser footer`;
    const result = replaceTransportSection(before, 'replacement');
    expect('contents' in result).toBe(true);
    expect('contents' in result ? result.contents : '').toBe(
      'user intro\nreplacement\nuser footer',
    );
  });
});

describe('the one notice through every command that replaces the section', () => {
  it('drives generate app, add and a broker switch on the same README and asserts the same notice', async () => {
    const fs = createFakeFs();
    const out: string[] = [];
    const err: string[] = [];
    const run = (args: readonly string[], cwd: string) =>
      runCli(args, {
        fs,
        cwd,
        now: () => 0,
        log: (line) => out.push(line),
        error: (line) => err.push(line),
        secret: () => 's'.repeat(64),
      });
    expect(await run(['new', 'ws', '--workspace', '--runtime', 'deno'], '/w'), err.join('\n')).toBe(
      0,
    );
    expect(await run(['g', 'app', 'orders', '--template', 'rest'], '/w/ws'), err.join('\n')).toBe(
      0,
    );
    // A developer-owned README, with no markers, on the one path every command reads.
    await fs.writeFile('/w/ws/README.md', new TextEncoder().encode('# Mine\n'));
    out.length = 0;
    expect(await run(['g', 'app', 'billing', '--template', 'rest'], '/w/ws'), err.join('\n')).toBe(
      0,
    );
    const fromGenerate = out.join('\n');
    out.length = 0;
    expect(await run(['add', 'auth'], '/w/ws/apps/orders'), err.join('\n')).toBe(0);
    const fromAdd = out.join('\n');
    out.length = 0;
    expect(await run(['workspace', 'broker', 'redis'], '/w/ws'), err.join('\n')).toBe(0);
    const fromSwitch = out.join('\n');
    // One capability, one implementation: all three commands print the same notice.
    const fixed =
      'README.md has no `<!-- setu:transport -->` … `<!-- /setu:transport -->` markers around a transport section, so it was left as it is. Paste the section below where it belongs;';
    expect(fromGenerate).toContain(fixed);
    expect(fromAdd).toContain(fixed);
    expect(fromSwitch).toContain(fixed);
    // And the file the developer owns is left byte for byte, in all three arms.
    expect(fs.read('/w/ws/README.md')).toBe('# Mine\n');
  });
});
