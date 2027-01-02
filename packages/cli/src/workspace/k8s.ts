/**
 * The Kubernetes objects a generated workspace deploys with: a Deployment and two
 * Services per member — a ClusterIP one siblings dial, and a headless
 * `<member>-pods` one the SRV arm spreads a call across — plus a
 * `<member>-transport` ConfigMap per member when the transport has connection
 * defaults.
 *
 * M39 owns this repository's own chart; nothing produced objects for a user's
 * project, which is the half of that boundary this closes. It is deliberately raw
 * YAML rather than a chart: a generated workspace has a known, small object set,
 * and a chart would add a templating layer over values the CLI already knows —
 * M39's chart exists because it renders for many examples and many value sets.
 *
 * **Four details are M39's cluster findings, not preferences.** Each one passed a
 * Docker run and failed against a real cluster:
 *
 * - `runAsNonRoot` REFUSES a non-numeric image user (`cannot verify user is
 *   non-root`), so the image's numeric UID is repeated here.
 * - An `emptyDir` over the module cache directory MASKS the cache baked at build
 *   time, and every pod then re-resolves from the network at startup — fatal in an
 *   air-gapped cluster. Only `/tmp` is mounted.
 * - Every object PINS its namespace; leaving it implicit is how a RoleBinding
 *   ends up granting nothing while applying cleanly.
 * - `terminationGracePeriodSeconds` is only real because the generated entry
 *   installs a SIGTERM handler. Without one the container dies from the signal in
 *   milliseconds and the window is decorative.
 *
 * The probes follow DECLARED health support: a member whose manifest records
 * `healthProbes` gets `httpGet` on `/live` and `/ready`, and one that does not
 * keeps `tcpSocket`, because an HTTP probe against a member that serves neither
 * path would fail readiness forever. `setu generate app` records the flag from the
 * chosen template; `setu adopt` records it from the dependencies the existing
 * project already declares. A comment names the upgrade.
 *
 * @module
 */

import type { GeneratedFile } from '../utils/file-writer.ts';
import { hostVariable } from './discovery-module.ts';
import { envFromBlock, SECRET_VERSION_ANNOTATION } from './secrets.ts';
import { cliInvocation } from '../templates/project-files.ts';
import {
  DEFAULT_MEMORY_LIMIT,
  DEFAULT_MEMORY_REQUEST,
  type WorkspaceDeploySettings,
  type WorkspaceManifest,
} from './manifest.ts';
import type { BrokerSpec } from './transport.ts';
import { wrapProse } from '../utils/wrap-prose.ts';

/** Where the generated Kubernetes objects live, relative to the workspace root. */
export const K8S_DIR = 'k8s';

/**
 * The numeric uid the generated image runs as.
 *
 * Numeric, not `deno`: `runAsNonRoot` cannot verify a named user, and that fails
 * ONLY under Kubernetes — Docker resolves the name and runs it happily.
 */
const RUN_AS_USER = 1000;

/**
 * The seconds the generated `preStop` sleep waits. Matches this repository's
 * own chart default (`preStopSleepSeconds`), which M39 measured against a real
 * cluster.
 */
const PRE_STOP_SLEEP_SECONDS = 5;

const TERMINATION_GRACE_SECONDS = 45;

/**
 * The same two numbers for a member that others find through DNS. Callers can hold an old pod's
 * address for the cluster's DNS cache (30 s) plus their own (2 s), so it serves longer than that.
 */
const DNS_PRE_STOP_SLEEP_SECONDS = 45;
const DNS_TERMINATION_GRACE_SECONDS = 80;

/**
 * A member's transport-defaults ConfigMap, read before its Secret so a Secret value overrides a
 * broker endpoint. Named per member, like the `<member>-env` Secret: a fixed name would let two
 * workspaces deployed into one namespace overwrite each other's defaults.
 */
function transportConfigMapName(member: string): string {
  return `${member}-transport`;
}
const TRANSPORT_CONFIG_ANNOTATION = 'setu-ts.dev/transport-config';

/** Stable non-secret defaults also stamp the pod template so broker changes roll it out. */
function transportEntries(transport: BrokerSpec): readonly (readonly [string, string])[] {
  return Object.entries(transport.compose?.memberEnv ?? {}).sort(([left], [right]) =>
    left.localeCompare(right),
  );
}

/**
 * Renders the Deployment, the ClusterIP Service, and the headless `<member>-pods`
 * Service for one member.
 *
 * @param workspace - The workspace's recorded project name, which prefixes the image tag
 * @param name - The member's name, used for every object and selector
 * @param port - The port it binds
 * @param siblings - Every other member, whose host variables it carries
 * @param transport - The workspace's transport
 * @param healthProbes - Whether the member serves `/live` and `/ready`
 * @param metricsEndpoint - Whether the member serves `/metrics`
 * @param deploy - The member's recorded `deploy` block, rendered as sizing and, for a member
 * serving `/live` and `/ready`, as probe paths and delays
 * @returns Three YAML documents
 */
function memberObjects(
  workspace: string,
  name: string,
  port: number,
  siblings: readonly WorkspaceManifest['members'][number][],
  transport: BrokerSpec,
  healthProbes: boolean,
  metricsEndpoint: boolean,
  deploy?: WorkspaceDeploySettings,
): string {
  // X2-7: every generated Deployment used a TCP probe and a comment telling the
  // developer to switch to `httpGet` "once" the member registers HealthPlugin —
  // a decision the generator already holds the answer to, because the template
  // is an argument to `setu generate app` and the manifest is rendered per
  // member. An HTTP probe is the better signal: it waits for the plugins rather
  // than for the socket, so a member whose registration throws stops being
  // routed instead of being reported ready.
  //
  // A template-LESS member keeps the TCP probe with the comment, because it
  // genuinely serves neither path — pointing a probe at a 404 would make it
  // permanently unready.
  const availability = deploy?.readiness;
  const live = deploy?.liveness;
  const probeBlock = healthProbes
    ? `          readinessProbe:
            httpGet:
              path: ${availability?.path ?? '/ready'}
              port: http
            initialDelaySeconds: ${availability?.initialDelaySeconds ?? 2}
            periodSeconds: ${availability?.periodSeconds ?? 5}
          livenessProbe:
            httpGet:
              path: ${live?.path ?? '/live'}
              port: http
            initialDelaySeconds: ${live?.initialDelaySeconds ?? 10}
            periodSeconds: ${live?.periodSeconds ?? 10}`
    : `          # A TCP probe, not an HTTP one: this member declares no
          # @setu-ts/health-plugin, so it serves neither \`/live\` nor \`/ready\`.
          # Add the plugin and switch to \`httpGet: { path: /ready, port: http }\`
          # — it is the better signal, because it waits for the plugins rather
          # than for the socket.
          readinessProbe:
            tcpSocket:
              port: http
            initialDelaySeconds: ${availability?.initialDelaySeconds ?? 2}
            periodSeconds: ${availability?.periodSeconds ?? 5}
          livenessProbe:
            tcpSocket:
              port: http
            initialDelaySeconds: ${live?.initialDelaySeconds ?? 10}
            periodSeconds: ${live?.periodSeconds ?? 10}`;

  const env = Object.fromEntries(
    siblings.map((sibling) => [hostVariable(sibling.name), sibling.name]),
  );
  const defaults = transportEntries(transport);
  // The two variables the generated discovery module reads. They are always
  // rendered, siblings or not: SETU_DISCOVERY is what selects the SRV arm, and
  // the downward API hands POD_NAMESPACE to every member — a lone member's
  // Deployment is no different.
  const discoveryEnv = [
    `            - name: SETU_DISCOVERY
              value: 'dns'`,
    `            - name: POD_NAMESPACE
              valueFrom:
                fieldRef:
                  fieldPath: metadata.namespace`,
  ];
  const envEntries = [
    ...Object.entries(env).map(
      ([key, value]) => `            - name: ${key}\n              value: '${value}'`,
    ),
    ...discoveryEnv,
  ].join('\n');
  const envBlock = `
          env:
${envEntries}`;

  // X10-6: Prometheus discovery annotations, emitted ONLY for a member the
  // manifest records as serving /metrics. Annotating a member that serves no
  // such endpoint makes Prometheus report a permanently-down target — worse
  // than not discovering it. ABSENT (pre-M70l manifests) means unknown, and
  // unknown omits them, exactly like `healthProbes`.
  const metricsAnnotations = metricsEndpoint
    ? `
        prometheus.io/scrape: 'true'
        prometheus.io/port: '${port}'
        prometheus.io/path: '/metrics'`
    : '';
  // M122: the version of this member's Secret the pods were rolled out with. `setu workspace
  // deploy` writes it, so a changed Secret changes the pod template and Kubernetes rolls the
  // Deployment out by itself — also when a deploy is re-run after failing part-way.
  const annotationsBlock = `      annotations:
        # Set by \`setu workspace deploy\` to the ${name}-env Secret's resourceVersion.
        ${SECRET_VERSION_ANNOTATION}: ''${
          defaults.length === 0
            ? ''
            : `\n        ${TRANSPORT_CONFIG_ANNOTATION}: '${defaults
                .map(([key, value]) => `${key}=${value}`)
                .join(',')
                .replaceAll("'", "''")}'`
        }${metricsAnnotations}
`;

  // X10-4: the chart's preStop sleep (M39's cluster finding). Covers the gap
  // between the pod leaving the Service endpoints and every node's kube-proxy
  // noticing; SIGTERM is not sent until it returns. Without it a rolling deploy
  // drops in-flight requests to endpoints that no longer exist.
  const dnsDiscovered = siblings.length > 0;
  const lifecycleBlock = `          lifecycle:
            # Covers the gap between this pod leaving the Service endpoints and every
            # node's kube-proxy noticing. SIGTERM is not sent until this returns.${
              dnsDiscovered
                ? '\n            # It also outlasts the DNS caches (about 32 s) through which other members find this pod.'
                : ''
            }
            preStop:
              sleep:
                # Requires Kubernetes 1.30+ (native sleep action).
                seconds: ${dnsDiscovered ? DNS_PRE_STOP_SLEEP_SECONDS : PRE_STOP_SLEEP_SECONDS}`;

  return `# ${name}
apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${name}
  # Pinned, never implicit: an object whose namespace is left to the caller applies
  # cleanly into whichever one happens to be current.
  namespace: \${NAMESPACE}
  labels:
    app.kubernetes.io/name: ${name}
    app.kubernetes.io/part-of: \${WORKSPACE}
spec:
  replicas: ${deploy?.replicas ?? 1}
  selector:
    matchLabels:
      app.kubernetes.io/name: ${name}
  template:
    metadata:
${annotationsBlock}      labels:
        app.kubernetes.io/name: ${name}
        app.kubernetes.io/part-of: \${WORKSPACE}
    spec:
      # Only real because the generated entry installs a SIGTERM handler; without
      # one the container dies from the signal in milliseconds.
      terminationGracePeriodSeconds: ${dnsDiscovered ? DNS_TERMINATION_GRACE_SECONDS : TERMINATION_GRACE_SECONDS}
      securityContext:
        runAsNonRoot: true
        # NUMERIC. runAsNonRoot refuses an image whose user is a name —
        # "cannot verify user is non-root" — and that fails only here, never in
        # Docker.
        runAsUser: ${RUN_AS_USER}
        runAsGroup: ${RUN_AS_USER}
        fsGroup: ${RUN_AS_USER}
      containers:
        - name: ${name}
          # \`setu workspace deploy\` builds this member and replaces this line with
          # the image it built. By hand instead:
          #   docker build -f docker/Dockerfile --build-arg MEMBER=${name} -t ${workspace}-${name}:dev .
          # then push it to a registry this cluster can pull from and put that
          # reference here. :dev with IfNotPresent reuses the node's cached image;
          # use a new tag after rebuilding. Deploy tags with the commit for this reason.
          image: ${workspace}-${name}:dev
          imagePullPolicy: IfNotPresent
          ports:
            - name: http
              containerPort: ${port}
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities:
              drop: ['ALL']${envBlock}
          # The member's own variables (SESSION_SECRET, …): \`setu workspace deploy\`
          # applies this Secret from k8s/secrets/${name}/.env. The env: entries above
          # still win over it, so it cannot redirect a sibling host.
${envFromBlock(name, defaults.length === 0 ? undefined : transportConfigMapName(name))}
${probeBlock}
${lifecycleBlock}
          resources:
            requests:
              # Quoted: unquoted, YAML reads 123456789012345678.9 as a float and
              # rounds it before the cluster sees it. The grammar admits no quote.
              cpu: '${deploy?.resources?.cpuRequest ?? '50m'}'
              memory: '${deploy?.resources?.memoryRequest ?? DEFAULT_MEMORY_REQUEST}'
            limits:
              memory: '${deploy?.resources?.memoryLimit ?? DEFAULT_MEMORY_LIMIT}'
          volumeMounts:
            # Only /tmp. An emptyDir over the module-cache directory would MASK the
            # cache baked in at build time, and every pod would then re-resolve its
            # dependencies from the network at startup.
            - name: tmp
              mountPath: /tmp
      volumes:
        - name: tmp
          emptyDir: {}
---
apiVersion: v1
kind: Service
metadata:
  name: ${name}
  namespace: \${NAMESPACE}
  labels:
    app.kubernetes.io/name: ${name}
    app.kubernetes.io/part-of: \${WORKSPACE}
spec:
  # The stable Service name for hand-written clients and the static map's
  # \`<MEMBER>_HOST\` value in Compose and local runs. Generated cluster callers
  # set SETU_DISCOVERY=dns and dial the headless Service's SRV pod targets.
  selector:
    app.kubernetes.io/name: ${name}
  ports:
    - name: http
      port: ${port}
      targetPort: http
---
apiVersion: v1
kind: Service
metadata:
  # The SRV arm's name: with SETU_DISCOVERY=dns a caller's lookup on
  # \`_http._tcp.{service}-pods\` returns every pod of this member, and siblings
  # dial those pod targets. The static \`<MEMBER>_HOST\` map is for Compose and
  # local runs, where SETU_DISCOVERY is unset.
  name: ${name}-pods
  namespace: \${NAMESPACE}
  labels:
    app.kubernetes.io/name: ${name}-pods
    app.kubernetes.io/part-of: \${WORKSPACE}
spec:
  clusterIP: None
  selector:
    app.kubernetes.io/name: ${name}
  ports:
    - name: http
      port: ${port}
      targetPort: http
`;
}

/**
 * Builds the Kubernetes objects for a workspace.
 *
 * Regenerated for every member on each `generate app`, like the Compose stack and
 * for the same reason: the ports and the sibling names come from one manifest.
 *
 * @param manifest - The workspace as it will be after the current command
 * @param transport - The workspace's transport
 * @returns The files to write, relative to the workspace root
 */
export function workspaceK8sFiles(
  manifest: WorkspaceManifest,
  transport: BrokerSpec,
): readonly GeneratedFile[] {
  if (manifest.members.length === 0) return [];

  // Two-way, not three-way: member names are unique by construction (the command
  // refuses a duplicate), so an equal-names arm would be a branch no input can
  // reach.
  const members = [...manifest.members].sort((left, right) => (left.name < right.name ? -1 : 1));

  const defaults = transportEntries(transport);
  const data = defaults
    .map(([key, value]) => `  ${key}: '${value.replaceAll("'", "''")}'`)
    .join('\n');
  // Each member's own transport ConfigMap (when the broker has defaults) precedes its Deployment.
  const documents = members.flatMap((member) => [
    ...(defaults.length === 0
      ? []
      : [
          `apiVersion: v1
kind: ConfigMap
metadata:
  name: ${transportConfigMapName(member.name)}
  namespace: \${NAMESPACE}
  labels:
    app.kubernetes.io/part-of: \${WORKSPACE}
data:
${data}
`,
        ]),
    memberObjects(
      manifest.name,
      member.name,
      member.port,
      members.filter((other) => other.name !== member.name),
      transport,
      member.healthProbes === true,
      member.metricsEndpoint === true,
      member.deploy,
    ),
  ]);

  // Re-flowed rather than hand-wrapped: a workspace passes its own `deno fmt
  // --check`, which re-wraps a Markdown paragraph to the generated width, so a
  // literal wrapped to any other column fails (X2-4's class).
  const healthSupport = wrapProse(
    'Probes follow DECLARED health support. A member generated WITH a template, or adopted ' +
      'from a project that declares `@setu-ts/health-plugin` or a starter, is recorded in ' +
      '`setu.workspace.json` with `healthProbes: true` and gets `httpGet` probes on `/live` ' +
      'and `/ready`. A member with no such declaration keeps a `tcpSocket` probe, because ' +
      'pointing one at a 404 would make it permanently unready. The declaration is a ' +
      'dependency, not proof that the plugin is registered: if the config never registers ' +
      'it, register it, because no path makes a probe pass on a member that serves none. ' +
      'If it serves probes on custom paths, set the `readiness` and `liveness` paths in ' +
      "that member's `deploy` block in `setu.workspace.json` (`k8s/members.yaml` is " +
      'generated, and deploy refuses a hand-edited one). A path applies only to the ' +
      '`httpGet` probes: a member without `healthProbes: true` ignores it, with a warning.',
  );

  const readme = `# Kubernetes

Generated by \`setu generate app\` or \`setu adopt\` — one Deployment and two Services per member,
plus a \`<member>-transport\` ConfigMap per member holding broker defaults when the broker has connection defaults;
regenerated whenever a member is added, and by root \`setu sync\`, \`setu workspace ports --reallocate\`
and \`setu workspace broker\`.

## Deploy

\`\`\`bash
${cliInvocation(manifest.runtime)} workspace deploy --dry-run   # show the plan
${cliInvocation(manifest.runtime)} workspace deploy             # build, ship, apply, wait
\`\`\`

${wrapProse(
  "It builds every member's image, tags it with the current commit, loads it into a `kind-*` " +
    "context's cluster or pushes it to `--registry` for any other context, applies one Secret per " +
    'member with secrets, applies this file with the namespace and images filled in, and waits for every ' +
    'rollout. Flags: `--context`, `--namespace` (default: the workspace directory name), ' +
    '`--registry`, `--tag`, `--timeout` (default `120s`), `--build-arg`, `--network`, and `--pull-secret <name>` (repeatable; an existing registry Secret in the namespace).',
)}

${wrapProse(
  "**Secrets.** A member's variables are the names its committed `.env.example` declares; their " +
    `values go in \`${K8S_DIR}/secrets/<member>/.env\`, which git ignores and no image copies. ` +
    'Deploy refuses, naming every missing variable, before it builds anything, and sends the values ' +
    'to `kubectl` on stdin. Each Deployment reads its Secret, `<member>-env`, through `envFrom`, ' +
    'and its Secret version is stamped into the pod template, so a changed Secret rolls it out. ' +
    'A broker variable set there (`REDIS_URL`, for one) overrides the `<member>-transport` default, ' +
    'because the Secret is listed after the ConfigMap. ' +
    'For production, keep the values in a secret manager (Sealed Secrets, External Secrets) and ' +
    'create the same Secret from it, then apply the manifests by hand: `setu workspace deploy` ' +
    "applies a member's `<member>-env` from the local file with `--force-conflicts`, taking over " +
    'every key that file also sets.',
)}

${wrapProse(
  '**By hand.** First create the namespace and each `<member>-env` Secret ' +
    '(`kubectl -n <namespace> create secret generic <member>-env ' +
    `--from-env-file=${K8S_DIR}/secrets/<member>/.env\`, from plain \`KEY=value\` lines: kubectl ` +
    'keeps quotes and inline comments in a value and refuses `export`); deploy does both, for each ' +
    'member with secrets. ' +
    '`${NAMESPACE}` and `${WORKSPACE}` are placeholders, not shell variables: fill ' +
    'them in, or pipe the file through `envsubst`:',
)}

\`\`\`bash
NAMESPACE=acme WORKSPACE=acme envsubst < ${K8S_DIR}/members.yaml | kubectl apply -f -
\`\`\`

${wrapProse(
  'The hand-applied `:dev` tag with `imagePullPolicy: IfNotPresent` reuses whatever image a node ' +
    'already holds under that tag. After rebuilding, use a new tag. `setu workspace deploy` ' +
    'tags with the commit for this reason.',
)}

${wrapProse(
  'Kubernetes has no start order between members. A member with probes stays out of its ' +
    'Service until it answers `/ready`. Generated callers resolve a sibling per call, ' +
    'so a dependent started first does not fail at startup.',
)}

${healthSupport}

Members recorded with \`metricsEndpoint: true\` carry Prometheus discovery annotations —
\`prometheus.io/scrape: 'true'\`, \`prometheus.io/port: <the member's port>\`, and
\`prometheus.io/path: /metrics\` — so a Prometheus scraping the standard annotations finds every
member without static target config. Members without that record carry none, because annotating a
member that serves no \`/metrics\` would make Prometheus report a permanently-down target.

What this does NOT include, deliberately:

- **An Ingress.** Which controller, which host, and which TLS issuer are cluster decisions, and a
  guessed Ingress is one that silently routes nothing.
${wrapProse(
  `- **The transport's backing service.** ${
    transport.compose === undefined
      ? 'This workspace needs none.'
      : `A ${transport.name} for a cluster is a managed service or a StatefulSet with ` +
        `storage, not the single container the Compose stack runs for development.`
  }`,
  '  ',
)}
${wrapProse(
  '- **HTTP probes** for a member with no declared health support. A member recorded with ' +
    '`healthProbes` serves `/live` and `/ready`, so its probes are `httpGet`; one without keeps ' +
    'a `tcpSocket` probe, because pointing a probe at a 404 would make it permanently unready. ' +
    "A dependency does not prove registration, and custom paths belong to the member's " +
    '`deploy` block in `setu.workspace.json` — `k8s/members.yaml` is generated, and deploy ' +
    'refuses a hand-edited one.',
  '  ',
)}
- **A separate discovery backend.** In the cluster, siblings are found through the SRV records of
  each \`<member>-pods\` Service (\`SETU_DISCOVERY=dns\`), and discovered calls dial those pods. The
  static \`<MEMBER>_HOST\` map is what Compose and local runs use. For discovery beyond this
  workspace, use the plugin's \`kubernetes\` provider — it needs the RBAC documented in this
  repository's deployment guide.
`;

  return [
    {
      path: `${K8S_DIR}/members.yaml`,
      contents: documents.join('---\n'),
      managed: true,
    },
    { path: `${K8S_DIR}/README.md`, contents: readme, managed: true },
  ];
}
