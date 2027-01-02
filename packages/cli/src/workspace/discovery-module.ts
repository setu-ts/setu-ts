/**
 * The per-member discovery module — how a workspace member learns its siblings.
 *
 * This is M58's mechanism applied to a CROSS-FILE write: a module the CLI owns
 * outright, which the member's `setu.config.ts` and `main.ts` already import, so
 * adding a service registers it with its callers without editing anything the
 * developer wrote. Every member's copy is regenerated on every
 * `setu generate app`.
 *
 * The map is honest in a way M50b's would not have been. That milestone wired
 * `ServiceDiscoveryPlugin({ provider: 'static', services: {} })` into the
 * microservice template with a deliberately EMPTY map, because a sample entry
 * would name an instance at a dead port. Here the sibling exists in this same
 * repository and its port was allocated by the same command, so the entry
 * resolves to something that is actually there.
 *
 * A workspace member that uses discovery does not register the map's literal
 * options: it registers {@linkcode DISCOVERY_OPTIONS_EXPORT}(), which returns
 * the same static map unless the environment selects a DNS provider. The
 * selection is the environment variable, not the generated text — the Compose
 * stack and the dev runner leave it unset, a deployed member's Deployment sets
 * it, and the same module serves both.
 *
 * @module
 */

import { CONFIG_MODULE } from '../constants.ts';
import type { WorkspaceMember } from './manifest.ts';
import {
  stringLiteral,
  workspaceProfile,
  type WorkspaceRuntimeProfile,
} from './runtime-profile.ts';

/** The module's path, relative to a member's own root. */
export const DISCOVERY_MODULE = 'src/discovery/services.ts';

/** The specifier a member's own modules import {@linkcode DISCOVERY_MODULE} by. */
export const DISCOVERY_SPECIFIER: string = `./${DISCOVERY_MODULE}`;

/** The exported constant carrying the member's own port. */
export const SERVICE_PORT_EXPORT = 'SERVICE_PORT';

/** The exported constant carrying every sibling's address. */
export const SERVICE_ENDPOINTS_EXPORT = 'SERVICE_ENDPOINTS';

/** The exported function carrying the discovery options the config registers. */
export const DISCOVERY_OPTIONS_EXPORT = 'discoveryOptions';

/**
 * The host a generated endpoint falls back to.
 *
 * The members run on one machine during development, and that is the only
 * topology the CLI can know. A deployed topology comes from a real provider arm
 * (`consul`, `kubernetes`, `dns`), not from this file.
 */
const LOCAL_HOST = '127.0.0.1';

/**
 * Builds the environment variable that overrides one sibling's host.
 *
 * Needed because `127.0.0.1` is the wrong answer the moment members stop sharing
 * a machine — and the generated Compose stack is exactly that case. Each member
 * runs in its own container, where loopback is the container itself, so a map
 * naming `127.0.0.1` would have every service dial ITSELF on its sibling's port
 * and time out. The stack sets these variables to the siblings' service names.
 *
 * Same shape as a transport's connection value: an environment read with the
 * local address as its fallback, so `deno task dev` on one machine is unchanged.
 *
 * @param name - The sibling's member name
 * @returns The variable name
 */
export function hostVariable(name: string): string {
  return `${name.replace(/[^A-Za-z0-9]+/g, '_').toUpperCase()}_HOST`;
}

/**
 * Folds an environment read onto one line.
 *
 * The profile renders it wrapped for the deep indentation of a plugin argument in
 * `setu.config.ts`; here it sits inside a short object literal, where the wrap
 * would read as a stray blank column.
 *
 * @param expression - The rendered read
 * @returns The same expression on one line
 */
function collapse(expression: string): string {
  return expression.replace(/\s*\n\s*/g, ' ');
}

/**
 * Renders one member's discovery module.
 *
 * `SERVICE_ENDPOINTS` deliberately EXCLUDES the member itself: discovery is for
 * reaching other services, and a self-entry invites a service to route a
 * request back into its own process. Sibling keys are sorted, because the
 * caller's member order comes from a manifest a human may reorder, and an
 * unsorted map would turn a no-op regeneration into a diff.
 *
 * `SERVICE_ENDPOINTS` is exported for the Compose stack and the dev runner.
 * Everything that registers discovery in Kubernetes registers
 * {@linkcode DISCOVERY_OPTIONS_EXPORT}() instead: it returns the same static
 * map unless the environment selects a DNS provider, which is the one
 * decision per member, and it is the only text a deployed member needs to
 * differ.
 *
 * @param member - The member this module belongs to
 * @param all - Every member of the workspace, including `member`
 * @param profile - The workspace's runtime profile, which renders the environment reads
 * @returns The module contents
 */
export function renderDiscoveryModule(
  member: WorkspaceMember,
  all: readonly WorkspaceMember[],
  profile: WorkspaceRuntimeProfile = workspaceProfile('node'),
): string {
  // Plain `.sort()`, like every other determinism sort in this package
  // (`seamNames`, `readArtifactNames`, `readModuleNames`). `localeCompare`
  // would order by the collation of whatever locale the machine happens to run
  // under, which is the opposite of the property this sort exists for.
  const siblings = all
    .filter((other) => other.name !== member.name)
    .map((other) => other.name)
    .sort();

  const portOf = new Map(all.map((other) => [other.name, other.port]));
  const entries = siblings
    .map(
      (name) =>
        // A literal, not raw text: the name is read back from a manifest a
        // developer may edit, so a quote in it must not close the key.
        `  ${stringLiteral(name)}: [{\n` +
        // The profile's reader, not a literal `Deno.env.get`: one `process.env`
        // form on every runtime, so the module reads the same on Node, Bun and
        // Deno. Its own line breaks are for the deeper indentation of a plugin
        // argument, so they collapse here.
        `    host: ${collapse(profile.envRead(hostVariable(name), LOCAL_HOST))},\n` +
        `    port: ${portOf.get(name)},\n` +
        `  }],\n`,
    )
    .join('');

  const endpoints = entries === '' ? '{}' : `{\n${entries}}`;
  // A short cache, so a rolling restart does not leave callers with the addresses of old pods.
  const dnsCacheTtl = siblings.length === 0 ? '' : '      cacheTtlMs: 2000,\n';

  return `// Generated by \`setu generate app\`.
// The CLI owns this file and rewrites it whenever a workspace member is added,
// so edits here are lost — add them with the CLI.
//
// \`main.ts\` always consumes ${SERVICE_PORT_EXPORT}. \`${CONFIG_MODULE}\` registers
// \`ServiceDiscoveryPlugin\` with ${DISCOVERY_OPTIONS_EXPORT}() — the microservice and
// full-stack templates always do, and a rest or class-based member does once it
// calls a gRPC member:
//
//   import { ${DISCOVERY_OPTIONS_EXPORT} } from '${DISCOVERY_SPECIFIER}';
//   ServiceDiscoveryPlugin(${DISCOVERY_OPTIONS_EXPORT}())
//
// The arm is chosen by the environment, not by this file: with SETU_DISCOVERY unset
// the static map below — the values the Compose stack and the dev runner register —
// and with SETU_DISCOVERY=dns the SRV arm over the \`<member>-pods\` headless
// Services in k8s/members.yaml, with the namespace read from the downward API
// (POD_NAMESPACE). The template is written with the cluster domain (cluster.local)
// into it:
//
//   _http._tcp.{service}-pods.<namespace>.svc.cluster.local
//
// To change the cluster domain, edit the template and this comment.
//
// ${SERVICE_ENDPOINTS_EXPORT} stays exported for the Compose stack and the dev
// runner. Each sibling's host falls back to ${LOCAL_HOST} — right when every
// member runs on this machine, wrong the moment they do not, so it is overridable
// per service (\`<MEMBER>_HOST\`); the Compose stack sets those to the siblings'
// service names.
//
//   import { ${SERVICE_PORT_EXPORT} } from '${DISCOVERY_SPECIFIER}';
//   await app.start({ port: ${SERVICE_PORT_EXPORT} });

/** The port this workspace member binds. */
export const ${SERVICE_PORT_EXPORT} = ${member.port};${member.vitePort === undefined ? '' : `\n\n/** Vite's HMR port for this workspace member. */\nexport const VITE_PORT = ${member.vitePort};`}

/** Every OTHER member of this workspace, by service name. */
export const ${SERVICE_ENDPOINTS_EXPORT} = ${endpoints};

/** The options of the static provider, which a local member uses. */
interface StaticDiscovery {
  readonly provider: 'static';
  readonly services: typeof ${SERVICE_ENDPOINTS_EXPORT};
}

/** The options of the DNS provider, which a deployed member uses. */
interface DnsDiscovery {
  readonly provider: 'dns';
  readonly mode: 'srv';
  readonly domainTemplate: string;
  readonly cacheTtlMs?: number;
}

/**
 * The discovery options ${CONFIG_MODULE} registers.
 *
 * SETU_DISCOVERY is unset locally (Compose, the dev runner), and the returned
 * object is the same static map as before. A deployed member's Deployment sets
 * it to 'dns' and hands this function POD_NAMESPACE through the downward API;
 * the SRV arm spreads a call across every pod of the \`<member>-pods\` Service,
 * and the cluster domain (cluster.local) is written into the template — edit it
 * and this comment to change the deployment's domain.
 *
 * @returns The options object
 */
export function ${DISCOVERY_OPTIONS_EXPORT}(): StaticDiscovery | DnsDiscovery {
  if (${profile.envGet('SETU_DISCOVERY')} === 'dns') {
    const namespace = ${profile.envGet('POD_NAMESPACE')} ?? '';
    if (namespace === '') {
      throw new Error(
        'POD_NAMESPACE is unset or empty: the SRV arm reads it from the downward API (fieldRef: metadata.namespace) to build the domain template. Set it, or run where SETU_DISCOVERY is not "dns".',
      );
    }
    return {
      provider: 'dns',
      mode: 'srv',
${dnsCacheTtl}      domainTemplate: \`_http._tcp.{service}-pods.\${namespace}.svc.cluster.local\`,
    };
  }
  return { provider: 'static', services: ${SERVICE_ENDPOINTS_EXPORT} };
}
`;
}
