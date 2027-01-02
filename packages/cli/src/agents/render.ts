import { maskUrlUserinfo } from '@setu-ts/common';
/** Pure renderers shared by writing and freshness checks. */
import type { ProjectFacts } from './facts.ts';
import type { WorkspaceManifest } from '../workspace/manifest.ts';
import { cliInvocation } from '../templates/project-files.ts';
import { STARTER_ARMS } from '../utils/starter-arms.ts';
import { canDeclare, notInstalledAddables } from './not-installed.ts';
import { PACKAGE_DATA, TOOLING_PACKAGES } from './package-data.ts';
import { RULE_BLOCKS, verificationCommands } from './rules.ts';
import { CORRECTIONS } from './corrections.ts';
import { BRIEF_BEGIN, BRIEF_END, briefSection } from './brief-file.ts';
import { isAgentPackageName } from './package-name.ts';
import { hasControlCharacter } from '../utils/names.ts';
import { getBroker } from '../workspace/transport.ts';
import { workspaceProfile } from '../workspace/runtime-profile.ts';

function displayValue(value: string | number): string {
  const text = String(value);
  return hasControlCharacter(text) || /[`|<>]/.test(text) ? '(not shown)' : text;
}

function checkedSection(section: string): string {
  briefSection(section);
  return section;
}

function introduction(version: string, modules = 'node_modules', withIndex = false): string {
  // The index sentence belongs to project briefs only: a workspace root has no
  // Not installed list, and its rendered text is pinned unchanged.
  const index = withIndex
    ? ` For packages that are not installed, read https://setu-ts.dev/llms.txt. For \`setu check --json\` findings, see \`${modules}/@setu-ts/cli/skills/setu-check/SKILL.md\`.`
    : '';
  return `${BRIEF_BEGIN}\n\n\`setu agents\` reads manifests and overwrites these markers' contents.\n\n# Setu-TS ${version} — agent brief\n\nDo not guess Setu-TS APIs from other frameworks or Hono.\n\n**Rule 0:** For symbols, options or patterns absent here and in project code, read \`${modules}/@setu-ts/<package>/AGENT_CARD.md\` and that package's \`dist/**/*.d.ts\`. What neither documents does not exist.${index}\n`;
}

/** A member always directs agents to the workspace-wide layout first. */
export function renderMemberPointer(): string {
  return 'Read ../../AGENTS.md for workspace layout, ports and transport.\n';
}

/**
 * The command that declares a package the text beside it imports from. A package the project has
 * only through its starter is absent from its manifest, and importing it there fails on Deno and
 * under a strict npm layout.
 */
function addFirst(facts: ProjectFacts, pkg: string | undefined): string {
  // Every Worker declares cloudflare-plugin for its entry; the command still registers the plugin.
  if (pkg === undefined || (facts.installed.has(pkg) && pkg !== 'cloudflare-plugin')) return '';
  return ` Run \`setu add ${pkg.replace(/-plugin$/, '')}\` first.`;
}

function commandGloss(name: string, facts: ProjectFacts): string {
  switch (name) {
    case 'lint':
      return 'check code style';
    case 'format':
      return 'format project files';
    case 'format:check':
      return 'check formatting without writing';
    case 'start':
      return facts.commands.includes('build')
        ? 'production entry; run build first'
        : 'production entry';
    case 'start:dev':
      return 'development loop; use this while editing';
    case 'start:debug':
      return 'development entry with the inspector';
    case 'db:generate':
    case 'db:migrate':
    case 'db:deploy':
      return 'schema migrations; data migrations use setu g migration and src/migrations/run.ts';
    case 'db:migrate:test':
      return 'migrate the test database; run before the tests and after each new migration';
    case 'client':
      return 'generate src/clientsdk/api.ts. Use --document for a named spec or --input to skip boot';
    case 'client:check':
      return 'read-only client drift gate';
    case 'dev': {
      const body = facts.commandBodies[name] ?? '';
      if (body.includes('wrangler dev'))
        return `development loop on workerd${facts.commands.includes('build') ? ' (builds first)' : ''}`;
      if (facts.devtool || body.includes('main.dev.ts'))
        return 'devtool entry; launcher credentials required';
      if (!facts.commands.includes('start:dev')) return '';
      // A project written by an earlier version runs this task without a watcher.
      return body.includes('--watch')
        ? 'the same development loop; prefer start:dev'
        : 'development entry that does not restart on server edits; prefer start:dev';
    }
    default:
      return '';
  }
}

/** `a`, `a and b`, `a, b and c`. */
function joinCommands(commands: readonly string[]): string {
  return commands.length < 2
    ? commands.join('')
    : `${commands.slice(0, -1).join(', ')} and ${commands.at(-1)}`;
}

/** Render one project deterministically from its gathered facts. */
export function renderBrief(facts: ProjectFacts, member = false): string {
  const modules = member ? '../../node_modules' : 'node_modules';
  const cli = cliInvocation(facts.runtime);
  const profile = workspaceProfile(facts.runtime);
  const sections = [introduction(facts.version, modules, true)];
  if (member) sections.push(renderMemberPointer());
  sections.push(
    '## Commands\n',
    ...(facts.runtime === 'deno'
      ? [
          '- `deno lint` — check code style',
          '- `deno fmt --check` — check formatting without writing',
        ]
      : []),
    ...facts.commands.map((name) => {
      const gloss = commandGloss(name, facts);
      return `- \`${profile.runScript(name)}\`${gloss === '' ? '' : ` — ${gloss}`}`;
    }),
    `- \`${cli} generate <schematic> <name>\``,
    `- \`${cli} add <name>\` — install, then follow its registration guidance.`,
    '\n## Schematics in this project\n',
    facts.schematics.map((name) => `\`${name}\``).join(', '),
    '\n## Rules\n',
    ...RULE_BLOCKS.filter((rule) => rule.applies(facts)).map(
      (rule, index) =>
        `${index + 1}. ${rule.text.replace('{{verify}}', joinCommands(verificationCommands(facts)))}${addFirst(facts, rule.importsFrom)}`,
    ),
  );
  // A correction importing a package this project neither declares nor can add
  // (`storage` on Workers) shows code it cannot use.
  const corrections = CORRECTIONS.filter(
    (entry) =>
      entry.applies(facts) &&
      (entry.importsFrom === undefined || canDeclare(facts, entry.importsFrom)),
  );
  if (corrections.length > 0) {
    sections.push(
      '\n## Corrections\n',
      ...corrections.map(
        (entry) =>
          `- Wrong: ${entry.wrong}. Right: \`${entry.right}\`${addFirst(facts, entry.importsFrom)}`,
      ),
    );
  }
  sections.push(
    '\n## Project map\n',
    '- `setu.config.ts` — Composition root; creates the app',
    `- \`${facts.runtime === 'cloudflare-workers' ? 'src/index.ts' : 'main.ts'}\` — Runtime entry`,
    ...(facts.devtool
      ? [
          "- `main.dev.ts` — devtool entry; needs the launcher's SETU_DEVTOOL_SESSION_ID and SETU_DEVTOOL_SESSION_KEY and exits 1 without them",
          '- `src/devtool/diagnostics.ts` — CLI-managed allowlist; change it with setu devtool',
        ]
      : []),
    ...facts.seams.map((path) => `- \`${path}/\` — Generated artifacts; CLI owns the barrel`),
    '- `test/` — Application tests',
    ...facts.directories.map((path) =>
      path === 'src/modules'
        ? `- \`${path}/\` — Feature modules; CLI owns each index.ts`
        : `- \`${path}/\` — Project code`,
    ),
    '\n## Installed packages\n',
  );
  for (const pkg of [...facts.installed].sort()) {
    if (!isAgentPackageName(pkg) || TOOLING_PACKAGES.has(pkg)) continue;
    const data = PACKAGE_DATA.get(pkg);
    sections.push(
      `- @setu-ts/${pkg} — ${data?.tokens.join(', ') || '—'}; ${data?.description ?? 'Read the installed package documentation'}; ${modules}/@setu-ts/${pkg}/AGENT_CARD.md`,
    );
  }
  const starter = STARTER_ARMS.find((entry) => facts.installed.has(entry.pkg));
  if (starter !== undefined) {
    sections.push(
      `\n## Provided by \`@setu-ts/${starter.pkg}\`: configure its option in setu.config.ts (\`setu add <name>\` edits that option where it supports the starter); never register a second instance.\n`,
      'A card’s _Add it_ line does not apply to these packages.\n',
    );
    for (const [pkg, arm] of starter.arms) sections.push(`- \`@setu-ts/${pkg}\` — \`${arm}\``);
  }
  sections.push(`\n## Not installed — run \`${cli} add <name>\` and install before use\n`);
  for (const [name, pkg] of notInstalledAddables(facts)) {
    // Name the npm package too: Rule 0's card path is `@setu-ts/<package>`, and an add name such
    // as `queue` is not one (`queue-plugin` is), so a bare add name sent agents to a missing card.
    sections.push(`- \`${name}\` (\`@setu-ts/${pkg}\`) — ${PACKAGE_DATA.get(pkg)!.description}`);
  }
  return checkedSection(sections.join('\n') + `\n\n${BRIEF_END}\n`);
}

/** Workspace roots carry layout facts with masked broker credentials. */
export function renderWorkspaceRoot(workspace: WorkspaceManifest, version: string): string {
  const profile = workspaceProfile(workspace.runtime);
  return checkedSection(
    [
      introduction(version),
      '## Commands\n',
      // The Deno runner starts each member's `start` task; the Node and Bun runners `start:dev`.
      `- \`${profile.runScript('dev')}\` — ${
        workspace.runtime === 'deno'
          ? "every member's `start` task (no file watching)"
          : "every member's `start:dev` loop"
      }, in dependency order`,
      `- \`${profile.testFromRoot}\` — every member's tests`,
      `- \`${profile.runScript('build')}\` — every member's image (\`setu workspace build\`)`,
      `- \`${profile.runScript('deploy')}\` — build, ship and roll out to Kubernetes; secrets in \`k8s/secrets/<member>/.env\``,
      `- \`cd apps/<member> && ${profile.runScript('start:dev')}\` — the member's development loop`,
      `- \`cd apps/<member> && ${profile.runScript('start')}\` — production entry`,
      '\n## Members\n',
      ...workspace.members.map(
        (m) =>
          `- ${displayValue(m.name)} — port: ${displayValue(m.port)}; dependsOn: ${m.dependsOn?.map(displayValue).join(', ') || '—'}; devtool port: ${displayValue(m.devtoolPort ?? '—')}; brief: apps/${displayValue(m.name)}/AGENTS.md`,
      ),
      `\nBroker: ${workspace.broker}; URL variable: ${getBroker(workspace.broker)?.connection?.variable ?? 'none'}. Endpoint override: ${displayValue(workspace.brokerUrl === undefined ? 'broker default' : maskUrlUserinfo(workspace.brokerUrl))}. gRPC members: ${
        workspace.members
          .filter((m) => m.rpc === 'grpc')
          .map((m) => displayValue(m.name))
          .join(', ') || 'none'
      }.`,
      'Read the member’s own AGENTS.md before working in it.',
      '',
      BRIEF_END,
      '',
    ].join('\n'),
  );
}
