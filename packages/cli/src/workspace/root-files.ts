/**
 * The workspace root — the files `setu new <name> --workspace` creates.
 *
 * Root metadata, a dev runner, and no member. The root registers no plugins and starts no server;
 * it exists so Deno sees one workspace and the CLI has somewhere to record its
 * members.
 *
 * @module
 */

import { cliCommand, cliInvocation } from '../templates/project-files.ts';
import { frameworkSpecifier } from '../templates/framework-specifier.ts';
import { siteUrl } from '../utils/repository-links.ts';
import type { GeneratedFile } from '../utils/file-writer.ts';
import {
  MEMBERS_DIR,
  renderWorkspaceManifest,
  workspaceProjectSlug,
  WORKSPACE_MANIFEST,
  WORKSPACE_VERSION,
} from './manifest.ts';
import { renderReleaseAgeNpmrc, rootManifestSettings } from '../templates/root-settings.ts';
import { PROTO_OUT_DIR } from './proto-toolchain.ts';
import { LIBS_GLOB, BUNFIG_FILE, BUN_WORKSPACE_CONFIG } from './library.ts';
import { workspaceProfile, type WorkspaceRuntimeProfile } from './runtime-profile.ts';
import { workspaceDevRunner } from './dev-runner.ts';
import { workspaceTestRunner } from './test-runner.ts';
import type { BrokerSpec } from './transport.ts';
import { wrapProse } from '../utils/wrap-prose.ts';
import { maskUrlUserinfo } from '@setu-ts/common';

/**
 * The member pattern the root `deno.json` declares.
 *
 * A GLOB, not a list. Measured against Deno 2.9: `deno task --recursive` runs
 * every member a glob matches, and a root whose glob matches nothing still runs
 * — so a member is added by creating a directory, and the root manifest is
 * written once and never rewritten. That is what keeps this milestone's promise
 * that no file the developer owns is ever edited.
 */
const MEMBER_GLOB = `./${MEMBERS_DIR}/*`;

/** The comments a workspace README's transport section sits between (M138). */
export const TRANSPORT_README_MARKERS = {
  start: '<!-- setu:transport -->',
  end: '<!-- /setu:transport -->',
} as const;

/**
 * The fallback the transport section shows: the broker's local default, or the
 * workspace override with any URL credentials masked and the masking stated,
 * so a reader does not copy the masked value as a working connection string.
 */
function fallbackShown(localDefault: string, brokerUrl: string | undefined): string {
  if (brokerUrl === undefined) return `\`${localDefault}\``;
  const shown = maskUrlUserinfo(brokerUrl);
  return shown === brokerUrl ? `\`${shown}\`` : `\`${shown}\` (credentials redacted)`;
}

/**
 * Renders the workspace README's transport section, between its markers.
 *
 * One renderer for `setu new --workspace` and `setu workspace broker`, which
 * replaces exactly the text between the markers when it changes the broker —
 * the rest of the README is the developer's.
 *
 * @param broker - The workspace broker
 * @param profile - The workspace's runtime, which names its commands
 * @param brokerUrl - The workspace's endpoint override, when it set one
 * @param secretVariables - Member-prefixed shell variables required by Compose
 * @returns The section, markers included
 */
export function renderTransportSection(
  broker: BrokerSpec,
  profile: WorkspaceRuntimeProfile,
  brokerUrl?: string,
  secretVariables: readonly string[] = [],
): string {
  // Blank lines around each marker: Markdown ends an HTML block at the first
  // blank line, and `deno fmt` inserts them otherwise.
  return `${TRANSPORT_README_MARKERS.start}

## Transport

${wrapProse(`Members that register \`MessagingPlugin\` or \`QueuePlugin\` share the **${broker.name}** broker — ${broker.description}.`)}${
    broker.connection === undefined
      ? ''
      : `

${wrapProse(
  `Each reads its connection value from \`${broker.connection.variable}\`, ` +
    `falling back to ${fallbackShown(broker.connection.localDefault, brokerUrl)} when that ` +
    `is unset. Both halves matter: \`${profile.runScript('dev')}\` on this machine needs ` +
    `the local address, and the generated Compose stack overrides the variable with the ` +
    `broker's service name, because two containers do not share a loopback interface.`,
)}

${wrapProse(
  'A member without these plugins (a `rest` member, for one) receives the variable but connects ' +
    'to nothing until `setu add messaging` (or `queue`) wires the generated options in.',
)}${broker.connection.note === undefined ? '' : `\n\n${wrapProse(broker.connection.note)}`}`
  }${
    broker.compose === undefined && secretVariables.length === 0
      ? ''
      : `

## Run the stack

\`\`\`bash
${secretVariables.map((variable) => `export ${variable}="$(openssl rand -hex 32)"\n`).join('')}docker compose -f docker/compose.yaml up --build
\`\`\`

${wrapProse(`That builds every member${broker.compose === undefined ? '.' : ` and starts the ${broker.name} service they share.`}${secretVariables.length === 0 ? '' : ' Compose refuses to start until every secret variable above is set; each member receives its own key instead of its development .env value. Generate each value once and keep it (a password manager, or a file Git ignores that you source before starting): a new value on every start signs every user out.'}`)}`
  }

${wrapProse(
  `The broker is a property of the whole workspace, recorded in \`${WORKSPACE_MANIFEST}\`, because ` +
    'members can only meet on a bus they share. Every service added later inherits it. How a ' +
    `service is called is its own choice: \`${cliInvocation(profile.runtime)} generate app <name> ` +
    '--rpc grpc` adds Connect/gRPC beside its HTTP routes.',
)}

${TRANSPORT_README_MARKERS.end}`;
}

/**
 * The result of replacing the CLI-owned README transport section: either the
 * updated contents, or the notice naming the markers that are missing.
 */
export type TransportSectionResult = { readonly contents: string } | { readonly notice: string };

/**
 * Replaces only the CLI-owned README transport section, preserving surrounding prose.
 *
 * When the markers are missing, the notice names which ones and what to paste —
 * "README.md has no `<!-- setu:transport -->` … `<!-- /setu:transport -->` markers
 * around a transport section, so it was left as it is. Paste the section below
 * where it belongs; …" — and the section, both markers included, is printed below it. A
 * `## Transport` heading without markers gets the same text; the heading is not
 * guessed at.
 *
 * @param readme - The README's current contents, when it exists
 * @param section - The section to write in place of the marker-delimited one
 * @returns The updated contents, or the notice to print
 */
export function replaceTransportSection(
  readme: string | undefined,
  section: string,
): TransportSectionResult {
  const start = readme?.indexOf(TRANSPORT_README_MARKERS.start) ?? -1;
  // The closing marker that counts is the first one AFTER the opening marker.
  const end =
    readme === undefined || start < 0
      ? -1
      : readme.indexOf(TRANSPORT_README_MARKERS.end, start + TRANSPORT_README_MARKERS.start.length);
  if (readme !== undefined && start >= 0 && end > start) {
    return {
      contents:
        readme.slice(0, start) + section + readme.slice(end + TRANSPORT_README_MARKERS.end.length),
    };
  }
  const open = `\`${TRANSPORT_README_MARKERS.start}\``;
  const close = `\`${TRANSPORT_README_MARKERS.end}\``;
  // The printed section carries both markers, so the instruction never asks for a
  // second pair around it: paste it whole, or let it replace a lone opening marker.
  const notice =
    start >= 0
      ? `README.md has no ${close} marker after its ${open} line, so it was left as it is. Replace that ${open} line and the old section text after it with the section below, which carries both markers:`
      : `README.md has no ${open} … ${close} markers around a transport section, so it was left as it is. Paste the section below where it belongs; it carries both markers, so later changes keep it current:`;
  return { notice: `${notice}\n${section}` };
}

/**
 * Builds the workspace root's file set.
 *
 * Framework packages are deliberately absent from the root import map: a
 * member's `deno.json` carries its own pins, because `setu generate` detects
 * installed plugins by reading ONE directory's manifest and never walks up — so
 * pins living only here would make every gated schematic refuse inside a member.
 * Members' import maps merge with the root's rather than replacing it, so
 * per-member pins are additive and two members may legitimately install
 * different plugin sets. An npm root makes one exception, in
 * `devDependencies`: the CLI its own `build` and `deploy` scripts run, which
 * only a member would otherwise declare.
 *
 * @param name - The workspace directory name, used in the README
 * @param basePort - The port the first member will bind
 * @param broker - The bus every member will meet on
 * @param profile - The workspace's runtime, which decides the root's shape
 * @param brokerUrl - An override for the broker's local address
 * @returns The files to create, relative to the workspace root
 */
export function workspaceRootFiles(
  name: string,
  basePort: number,
  broker: BrokerSpec,
  profile: WorkspaceRuntimeProfile = workspaceProfile('node'),
  brokerUrl?: string,
): readonly GeneratedFile[] {
  // BOTH globs at creation, so neither adding a service nor adding a library ever
  // rewrites this file: a glob matching nothing is valid under both toolchains
  // (measured), which is what makes writing them once correct.
  const globs = [MEMBER_GLOB, LIBS_GLOB];

  // Deno declares members under `workspace`, npm under `workspaces`, and Bun reads
  // npm's — so there are two shapes here, not three. The command that runs every
  // member differs per toolchain even where the shape does not, which is why it
  // comes from the profile rather than from this branch.
  const rootManifest =
    profile.manifestKind === 'deno'
      ? {
          path: 'deno.json',
          contents: `${JSON.stringify(
            {
              workspace: globs,
              // No `test` task: Deno's recursion includes the root, so a root `test` running it
              // would call itself without end (measured, M122). `deno task --recursive test`
              // from the root is the command, as the README says.
              tasks: {
                dev: profile.runAll,
                ...(profile.rootTestTask ? { test: profile.testAll } : {}),
                build: cliCommand(profile.runtime, 'workspace build'),
                deploy: cliCommand(profile.runtime, 'workspace deploy'),
              },
              // Root-only, and inherited by every member: a member declaring them
              // is redundant at best and refused at worst. The members' gRPC
              // output joins the fmt and lint excludes — it is neither
              // formattable nor lintable — and the root settings are where the
              // CLI keeps them, inherited by every member (`deno fmt --check`
              // and `deno lint` skip it under this glob).
              ...rootManifestSettings([`${MEMBERS_DIR}/*/${PROTO_OUT_DIR}`], {
                // The root's build and deploy tasks run a ranged `npm:`
                // specifier inline, which Deno's workspace resolution settles
                // to the members' exact pins — the root never resolves a bare
                // specifier through the import map, so the pins would be
                // unused here. A member keeps its own, and inherits only
                // these settings.
                cliImports: false,
              }),
              // So the Node `setu` CLI can import a member's `setu.config.ts`:
              // `deno install` links every member's npm packages, and each
              // library declaring a `package.json`, into this `node_modules`
              // (M111d §3.4).
              nodeModulesDir: 'auto',
            },
            null,
            2,
          )}\n`,
        }
      : {
          path: 'package.json',
          contents: `${JSON.stringify(
            {
              name,
              // A root that is never published and never installed as a package:
              // npm refuses to treat a manifest as a workspace root without it.
              private: true,
              // Globs relative to the root, without the `./` Deno's take — npm
              // matches them as written.
              workspaces: globs.map((glob) => glob.replace(/^\.\//, '')),
              scripts: {
                dev: profile.runAll,
                ...(profile.rootTestTask
                  ? { test: `${profile.runtime === 'bun' ? 'bun' : 'node'} scripts/test.mjs` }
                  : {}),
                build: cliCommand(profile.runtime, 'workspace build'),
                deploy: cliCommand(profile.runtime, 'workspace deploy'),
              },
              // Scarf (pulled in by a member's `swagger-ui-dist`) reads its
              // opt-out from the package.json at npm's INIT_CWD — this root —
              // and ignores a member's own setting (M113f audit R2-F6).
              scarfSettings: { enabled: false },
              // The `build` and `deploy` scripts run `setu`, so the root names the
              // CLI it runs: before the first member exists nothing else declares
              // it, and the script failed with `setu` not found. A Deno root runs
              // the CLI through a ranged `npm:` specifier instead.
              devDependencies: { '@setu-ts/cli': frameworkSpecifier('cli', 'npm') },
            },
            null,
            2,
          )}\n`,
        };

  const readme = `# ${name}

A [Setu-TS](${siteUrl('')}) workspace: one repository, many deployable services.

## Add a service

\`\`\`bash
${cliInvocation(profile.runtime)} generate app orders --template microservice
\`\`\`

Each service lives in \`${MEMBERS_DIR}/<name>/\`, binds a port the CLI allocates, and is listed in
\`src/discovery/services.ts\` of every other service. A service made with \`--template microservice\`
reads that list, so \`discovery.resolveUrl('orders')\` works there with no configuration. In any other
service, add it first:

\`\`\`bash
${cliInvocation(profile.runtime)} add service-discovery --dir ${MEMBERS_DIR}/<name>
\`\`\`

It prints the line to register in that service's \`setu.config.ts\`.

## Run every service

\`\`\`bash
${profile.install}
${profile.runScript('dev')}
\`\`\`

When a service needs another one during startup, declare it as it is added:

\`\`\`bash
${cliInvocation(profile.runtime)} generate app billing --template microservice --depends-on orders
\`\`\`

The generated dev runner starts prerequisites first and waits for each prerequisite's \`/ready\`
endpoint before it starts a dependent. Dependencies are explicit because a discovery map describes
where a service is, not whether this service must wait for it at startup.

## Ports

\`${WORKSPACE_MANIFEST}\` records the port each service binds. It is the source the generated
\`src/discovery/services.ts\` modules are rendered from; change a port there and the next
\`${cliInvocation(profile.runtime)} generate app\` rewrites them all.

${wrapProse(`If a local process occupies a port, the CLI skips it during allocation. To repair existing
assignments, stop the services and run \`${cliInvocation(profile.runtime)} workspace ports --reallocate\`; it rewrites the
manifest, maps, and deployment artifacts together. It assigns from the base port upward, so a
service still running holds its own port and is moved off it.`)}

${renderTransportSection(broker, profile, brokerUrl)}

## Test, build and deploy

\`\`\`bash
${profile.testFromRoot}     # every member's and library's tests
${profile.runScript('build')}    # one container image per member, tagged with the current commit
${profile.runScript('deploy')}   # build, ship to the cluster, apply k8s/, wait for every rollout
\`\`\`

${wrapProse(
  "Deploy loads the images into a `kind-*` context's cluster, or pushes them to `--registry` for any " +
    "other context. A member's variables are the names its `.env.example` declares; put their values " +
    'in `k8s/secrets/<member>/.env`, which git ignores and no image copies. See ' +
    '`k8s/README.md` for every flag, and run deploy with `--dry-run` to see the plan first.',
)}

## Build and start one member

\`\`\`bash
cd apps/orders
${profile.runtime === 'node' ? 'npm run build\nnpm start' : profile.runtime === 'bun' ? 'bun run start' : 'deno task start'}
\`\`\`

${wrapProse('Full-stack Bun members also run `bun run build`, and full-stack Deno members `deno task build`, before starting. Node builds inline shared libraries and keep npm dependencies external.')}
`;

  return [
    rootManifest,
    workspaceDevRunner(profile),
    ...(profile.manifestKind === 'npm' ? [workspaceTestRunner(profile)] : []),
    {
      path: WORKSPACE_MANIFEST,
      contents: renderWorkspaceManifest({
        version: WORKSPACE_VERSION,
        // Recorded, not re-derived at each run: the Compose project name and the
        // <name>-<member>:dev image tags must survive a rename of this directory.
        name: workspaceProjectSlug(name),
        runtime: profile.runtime,
        basePort,
        broker: broker.name,
        ...(broker.redisClient === undefined ? {} : { redisClient: broker.redisClient }),
        // Recorded only when it differs from the broker's own default, so the
        // manifest states a choice rather than restating a constant that already
        // lives in the CLI.
        ...(brokerUrl === undefined ? {} : { brokerUrl }),
        members: [],
      }),
    },
    { path: 'README.md', contents: readme },
    ...(profile.runtime === 'bun' ? [{ path: BUNFIG_FILE, contents: BUN_WORKSPACE_CONFIG }] : []),
    // A Node root carries the dependency-age cooldown: npm reads this ROOT file
    // when installing from a member directory, so every member inherits it. A
    // Bun root carries the same cooldown inside the bunfig.toml above, and a
    // Deno root inside its deno.json — no root needs both files.
    ...(profile.runtime === 'node' ? [{ path: '.npmrc', contents: renderReleaseAgeNpmrc() }] : []),
    {
      path: '.gitignore',
      contents:
        profile.manifestKind === 'deno'
          ? 'node_modules/\n/coverage/\napps/*/coverage/\nlibs/*/coverage/\n.setu-ts/write.lock/\napps/*/build/\n.react-router/\n.env\n.env.*\n!.env.example\nk8s/secrets/\n'
          : // Both locations: Bun installs into each MEMBER's node_modules as well as
            // the root, measured — an ignore listing only the root would commit them.
            // `.react-router/` is unanchored, so it covers a full-stack member's
            // typegen directory as well as the root's. The dotenv rules are
            // unanchored too, so they cover each member's own `.env`.
            'node_modules/\napps/*/node_modules/\nlibs/*/node_modules/\n' +
            '/coverage/\napps/*/coverage/\nlibs/*/coverage/\n.setu-ts/write.lock/\n' +
            'apps/*/dist/\napps/*/build/\n.react-router/\n.env\n.env.*\n!.env.example\n' +
            // Operator values for `setu workspace deploy`; each file is named `.env`, so the rule
            // above already covers it in an older root (M122).
            'k8s/secrets/\n',
    },
  ];
}
