import { describe, expect, it } from 'vitest';
import { K8S_DIR, workspaceK8sFiles } from '../../../src/workspace/k8s.ts';
import { WORKSPACE_VERSION, type WorkspaceManifest } from '../../../src/workspace/manifest.ts';
import { BROKERS, type BrokerName, brokerSpec } from '../../../src/workspace/transport.ts';

/**
 * Builds a manifest holding the given members.
 *
 * @param members - Name/port pairs
 * @param transport - The workspace's transport
 * @param name - The workspace's recorded project name
 * @returns The manifest
 */
function manifestOf(
  members: readonly { name: string; port: number }[],
  transport: BrokerName = 'memory',
  name = 'shop',
): WorkspaceManifest {
  return {
    version: WORKSPACE_VERSION,
    name,
    runtime: 'deno',
    basePort: 3000,
    broker: transport,
    members,
  };
}

/**
 * Renders the objects for a workspace and returns the manifest document.
 *
 * @param members - Name/port pairs
 * @param transport - The workspace's transport
 * @returns The contents of `k8s/members.yaml`
 */
function objectsFor(
  members: readonly { name: string; port: number }[],
  transport: BrokerName = 'memory',
): string {
  const files = workspaceK8sFiles(manifestOf(members, transport), brokerSpec(transport));
  const file = files.find((candidate) => candidate.path === `${K8S_DIR}/members.yaml`);
  expect(file).toBeDefined();
  return file?.contents ?? '';
}

describe('workspaceK8sFiles', () => {
  it('emits the objects and a README, both managed', () => {
    const files = workspaceK8sFiles(
      manifestOf([{ name: 'orders', port: 3000 }]),
      brokerSpec('memory'),
    );
    expect(files.map((f) => f.path)).toEqual([`${K8S_DIR}/members.yaml`, `${K8S_DIR}/README.md`]);
    for (const file of files) expect(file.managed).toBe(true);
  });

  // A memberless workspace has nothing to deploy, and an empty document that
  // `kubectl apply` accepts silently is worse than no file.
  it('emits nothing for a workspace with no members', () => {
    expect(workspaceK8sFiles(manifestOf([]), brokerSpec('memory'))).toEqual([]);
  });

  it('gives every member a Deployment and a Service on its allocated port', () => {
    const yaml = objectsFor([
      { name: 'orders', port: 3000 },
      { name: 'billing', port: 3001 },
    ]);
    expect(yaml).toContain('kind: Deployment');
    expect(yaml).toContain('kind: Service');
    expect(yaml).toContain('name: orders');
    expect(yaml).toContain('name: billing');
    expect(yaml).toContain('containerPort: 3000');
    expect(yaml).toContain('containerPort: 3001');
  });

  // M39's cluster finding: `runAsNonRoot` REFUSES an image whose user is a name —
  // "cannot verify user is non-root" — and Docker resolves it happily, so this
  // fails only once deployed.
  it('runs as a numeric non-root user', () => {
    const yaml = objectsFor([{ name: 'orders', port: 3000 }]);
    expect(yaml).toContain('runAsNonRoot: true');
    expect(yaml).toContain('runAsUser: 1000');
    expect(yaml).not.toContain('runAsUser: deno');
  });

  // M39's other cluster finding: an emptyDir over the module-cache directory MASKS
  // the cache baked in at build time, and every pod then re-resolves from the
  // network at startup — fatal in an air-gapped cluster.
  it('mounts only /tmp, never over the module cache', () => {
    const yaml = objectsFor([{ name: 'orders', port: 3000 }]);
    expect(yaml).toContain('mountPath: /tmp');
    expect(yaml).not.toContain('/deno-dir');
  });

  // An object whose namespace is left implicit applies into whichever one happens
  // to be current — which is how a RoleBinding ends up granting nothing.
  it('pins the namespace on every object', () => {
    const yaml = objectsFor([
      { name: 'orders', port: 3000 },
      { name: 'billing', port: 3001 },
    ]);
    const namespaces = yaml.match(/namespace: /g) ?? [];
    // Three objects per member, two members.
    expect(namespaces.length).toBe(6);
  });

  // A headless Service per member is what lets every pod become its own
  // instance: the SRV arm spreads a call across them.
  it('gives every member a headless <member>-pods Service on the named port', () => {
    const yaml = objectsFor([
      { name: 'orders', port: 3000 },
      { name: 'billing', port: 3001 },
    ]);
    for (const [name, port] of [
      ['orders', 3000],
      ['billing', 3001],
    ] as const) {
      const headless = yaml.split('---\n').find((doc) => doc.includes(`name: ${name}-pods`));
      expect(headless, name).toBeDefined();
      expect(headless).toContain('kind: Service');
      expect(headless).toContain('clusterIP: None');
      expect(headless).toContain(`app.kubernetes.io/name: ${name}-pods`);
      expect(headless).toContain(`app.kubernetes.io/name: ${name}\n`);
      expect(headless).toContain('- name: http');
      expect(headless).toContain(`port: ${port}`);
      expect(headless).toContain('namespace: ${NAMESPACE}');
    }
  });

  // The Deployment hands the member's config the two variables the SRV arm
  // reads, after the sibling hosts — and a member with no siblings gets them too.
  it('documents SRV pod dialing in-cluster and static hosts for Compose and local runs', () => {
    const files = workspaceK8sFiles(
      manifestOf([{ name: 'orders', port: 3000 }]),
      brokerSpec('memory'),
    );
    const yaml = files.find((file) => file.path === `${K8S_DIR}/members.yaml`)?.contents ?? '';
    const readme = files.find((file) => file.path === `${K8S_DIR}/README.md`)?.contents ?? '';
    expect(yaml).toContain('orders-pods');
    expect(readme).toContain('<member>-pods');
    for (const text of [yaml, readme]) {
      expect(text).toContain('SETU_DISCOVERY=dns');
      expect(text).toContain('SRV');
      expect(text).toContain('Compose and local runs');
      expect(text).not.toContain('Siblings dial the ClusterIP Service above');
      expect(text).not.toContain('**A discovery backend.**');
    }
  });

  it('sets SETU_DISCOVERY and POD_NAMESPACE after the sibling hosts', () => {
    const yaml = objectsFor([
      { name: 'orders', port: 3000 },
      { name: 'billing', port: 3001 },
    ]);
    for (const [name, sibling] of [
      ['orders', 'BILLING_HOST'],
      ['billing', 'ORDERS_HOST'],
    ] as const) {
      const deployment = yaml
        .split('---\n')
        .find((doc) => doc.includes(`kind: Deployment`) && doc.includes(`name: ${name}\n`));
      expect(deployment, name).toBeDefined();
      if (deployment === undefined) throw new Error(`${name}'s Deployment is missing`);
      expect(deployment).toContain(`- name: SETU_DISCOVERY\n              value: 'dns'`);
      expect(deployment).toContain('- name: POD_NAMESPACE');
      expect(deployment).toContain('fieldPath: metadata.namespace');
      const siblingHost = deployment.indexOf(sibling);
      const discovery = deployment.indexOf('- name: SETU_DISCOVERY');
      const namespace = deployment.indexOf('- name: POD_NAMESPACE');
      expect(siblingHost, name).toBeGreaterThan(-1);
      expect(discovery, name).toBeGreaterThanOrEqual(siblingHost);
      expect(namespace, name).toBeGreaterThan(discovery);
    }
  });

  it('sets the two discovery variables even when the member has no siblings', () => {
    const yaml = objectsFor([{ name: 'orders', port: 3000 }]);
    expect(yaml).toContain(`- name: SETU_DISCOVERY\n              value: 'dns'`);
    expect(yaml).toContain('- name: POD_NAMESPACE');
  });

  // Only real because the generated entry installs a SIGTERM handler.
  it('gives every pod a termination grace period', () => {
    expect(objectsFor([{ name: 'orders', port: 3000 }])).toContain(
      'terminationGracePeriodSeconds: 30',
    );
  });

  // `/live` and `/ready` exist only when the member declares health support — an
  // HTTP probe against a member without one would fail readiness forever, so the
  // generated probe is transport-agnostic.
  it('probes the socket rather than a health path it cannot guarantee', () => {
    const yaml = objectsFor([{ name: 'orders', port: 3000 }]);
    expect(yaml).toContain('tcpSocket:');
    // The DIRECTIVE, not the substring: the file names the upgrade in a comment,
    // so a bare check fails on its own explanation.
    expect(yaml).not.toMatch(/^\s+httpGet:/m);
    expect(yaml).toContain('httpGet: { path: /ready, port: http }');
  });

  // The same property the Compose stack needs, for the same reason: in a cluster a
  // sibling is its Service name, and the generated map's fallback is loopback.
  // Proven against a real kind cluster — `http://billing:8101/` answered 200, and
  // deleting the Service made the same request fail.
  it('gives every member its siblings host, by service name', () => {
    const yaml = objectsFor([
      { name: 'orders', port: 3000 },
      { name: 'billing', port: 3001 },
    ]);
    expect(yaml).toContain('- name: BILLING_HOST');
    expect(yaml).toContain("value: 'billing'");
    expect(yaml).toContain('- name: ORDERS_HOST');
  });

  // M122: the member's own variables reach the pod from its Secret, after the generated env so
  // the explicit entries keep precedence.
  it('reads every member Secret through envFrom, after the generated env', () => {
    const yaml = objectsFor(
      [
        { name: 'orders', port: 3000 },
        { name: 'portal', port: 3001 },
      ],
      'redis',
    );
    for (const name of ['orders', 'portal']) {
      expect(yaml).toContain(
        `          envFrom:\n            - configMapRef:\n                name: ${name}-transport\n            - secretRef:\n                name: ${name}-env\n                optional: true\n`,
      );
    }
    expect(yaml).not.toContain('- name: REDIS_URL');
    expect(yaml).toContain('`setu workspace deploy` builds this member and replaces this line');
  });

  it('gives every pod template an empty Secret-version slot for deploy to fill (re-audit N2)', () => {
    const yaml = objectsFor([
      { name: 'orders', port: 3000 },
      { name: 'portal', port: 3001 },
    ]);
    expect(yaml.match(/^ {8}setu-ts\.dev\/secret-version: ''$/gm)).toHaveLength(2);
    expect(yaml).toMatch(/template:\n {4}metadata:\n {6}annotations:\n/);
  });

  it('carries the transport connection variable too', () => {
    const yaml = objectsFor([{ name: 'orders', port: 3000 }], 'redis');
    expect(yaml).toContain("data:\n  REDIS_URL: 'redis://redis:6379'");
    expect(yaml).not.toContain('- name: REDIS_URL');
    expect(yaml).toContain(
      'kind: ConfigMap\nmetadata:\n  name: orders-transport\n  namespace: ${NAMESPACE}',
    );
  });

  it('names each member its own transport ConfigMap, so workspaces cannot share one (CodeRabbit #592)', () => {
    const yaml = objectsFor(
      [
        { name: 'orders', port: 3000 },
        { name: 'portal', port: 3001 },
      ],
      'redis',
    );
    expect(yaml.match(/^kind: ConfigMap$/gm)).toHaveLength(2);
    for (const name of ['orders', 'portal']) {
      expect(yaml).toContain(`kind: ConfigMap\nmetadata:\n  name: ${name}-transport\n`);
      // The ConfigMap is the document right before its member's Deployment.
      expect(yaml.indexOf(`name: ${name}-transport\n  namespace`)).toBeLessThan(
        yaml.indexOf(`kind: Deployment\nmetadata:\n  name: ${name}\n`),
      );
    }
    expect(yaml).not.toContain('setu-transport');
  });

  it('stamps sorted transport defaults, changing the pod template with the broker', () => {
    const members = [{ name: 'api', port: 3000 }];
    const redis = objectsFor(members, 'redis');
    const nats = objectsFor(members, 'nats');
    expect(redis).toContain("setu-ts.dev/transport-config: 'REDIS_URL=redis://redis:6379'");
    expect(nats).toContain('setu-ts.dev/transport-config:');
    expect(nats).not.toContain('REDIS_URL=');
    const memory = objectsFor(members);
    expect(memory).not.toContain('kind: ConfigMap');
    expect(memory).not.toContain('configMapRef:');
    expect(memory).not.toContain('setu-ts.dev/transport-config:');
    const broker = brokerSpec('redis');
    const custom = {
      ...broker,
      compose: { ...broker.compose!, memberEnv: { Z: "last's", A: 'first' } },
    };
    const yaml = workspaceK8sFiles(manifestOf(members), custom)[0]!.contents;
    expect(yaml).toContain("setu-ts.dev/transport-config: 'A=first,Z=last''s'");
    expect(yaml).toContain("  Z: 'last''s'");
  });

  // §3.16: the cluster has no emulator host, so no `<member>-transport`
  // ConfigMap may carry an emulator value. On develop this fails for `pubsub`
  // (its `PUBSUB_EMULATOR_HOST` entry) and `service-bus` (the emulator
  // connection string's `UseDevelopmentEmulator` and `SAS_KEY_VALUE`); the
  // Compose stack keeps setting every emulator value the local members need.
  it.each(BROKERS)('carries no emulator value in the %s transport ConfigMap', (broker) => {
    const yaml = objectsFor([{ name: 'orders', port: 3000 }], broker);
    expect(yaml).not.toContain('PUBSUB_EMULATOR_HOST');
    expect(yaml).not.toContain('UseDevelopmentEmulator');
    expect(yaml).not.toContain('SAS_KEY_VALUE');
  });

  // The fix removes the emulator values only: a broker whose defaults are real
  // cluster endpoints keeps its ConfigMap, exactly as before.
  it('keeps the non-emulator defaults in the ConfigMap, exactly as before', () => {
    const expected: Readonly<Record<string, string>> = {
      redis: "REDIS_URL: 'redis://redis:6379'",
      rabbitmq: "RABBITMQ_URL: 'amqp://rabbitmq:5672'",
      nats: "NATS_URL: 'nats://nats:4222'",
      kafka: "KAFKA_BROKERS: 'kafka:9094'",
    };
    for (const [broker, entry] of Object.entries(expected)) {
      const yaml = objectsFor([{ name: 'orders', port: 3000 }], broker as BrokerName);
      expect(yaml, broker).toContain(`data:\n  ${entry}`);
    }
    // The emulator arms render no ConfigMap document at all: with nothing left
    // in the map, a reference to it would point at an object that does not exist.
    for (const broker of ['pubsub', 'service-bus'] as const) {
      const yaml = objectsFor([{ name: 'orders', port: 3000 }], broker);
      expect(yaml, broker).not.toContain('kind: ConfigMap');
      expect(yaml, broker).not.toContain('configMapRef:');
    }
  });

  it('still lets Compose set every emulator value the local stack needs', () => {
    const envOf = (broker: BrokerName): Record<string, string> => {
      const backing = brokerSpec(broker).compose;
      return { ...(backing?.memberEnv ?? {}), ...(backing?.composeOnlyEnv ?? {}) };
    };
    expect(envOf('pubsub')['PUBSUB_EMULATOR_HOST']).toBe('pubsub:8085');
    const bus = envOf('service-bus');
    expect(bus['SERVICE_BUS_CONNECTION_STRING']).toContain('sb://servicebus;');
    expect(bus['SERVICE_BUS_CONNECTION_STRING']).toContain('UseDevelopmentEmulator=true');
    expect(bus['SERVICE_BUS_ADMIN_CONNECTION_STRING']).toContain('sb://servicebus:5300');
    expect(bus['SERVICE_BUS_ADMIN_CONNECTION_STRING']).toContain('UseDevelopmentEmulator=true');
  });

  it('explains start order and cached hand-applied tags', () => {
    const readme = workspaceK8sFiles(
      manifestOf([{ name: 'api', port: 3000 }]),
      brokerSpec('memory'),
    )[1]!.contents.replace(/\s+/g, ' ');
    expect(readme).toContain('Kubernetes has no start order between members.');
    expect(readme).toContain(
      'A member with probes stays out of its Service until it answers `/ready`',
    );
    expect(readme).toContain('Generated callers resolve a sibling per call');
    expect(readme).toContain(
      '`imagePullPolicy: IfNotPresent` reuses whatever image a node already holds',
    );
    expect(readme).toContain('After rebuilding, use a new tag.');
  });

  // A guessed Ingress silently routes nothing, and a broker for a cluster is a
  // managed service rather than the single dev container Compose runs — so both are
  // named as absent rather than emitted wrong.
  it('says what it deliberately leaves out', () => {
    const files = workspaceK8sFiles(
      manifestOf([{ name: 'orders', port: 3000 }], 'redis'),
      brokerSpec('redis'),
    );
    const readme = files.find((f) => f.path === `${K8S_DIR}/README.md`)?.contents ?? '';
    expect(readme).toContain('An Ingress');
    expect(readme).toContain('backing service');
    expect(readme).toContain('envsubst');
    expect(readme).toContain('workspace deploy --dry-run');
    expect(readme).toContain('k8s/secrets/<member>/.env');
    expect(readme).toContain('Sealed Secrets');
  });

  it('names both commands that record probe support, and its limit', () => {
    const files = workspaceK8sFiles(
      manifestOf([{ name: 'orders', port: 3000 }], 'memory'),
      brokerSpec('memory'),
    );
    const readme = files.find((f) => f.path === `${K8S_DIR}/README.md`)?.contents ?? '';
    expect(readme).toContain('`setu generate app` or `setu adopt`');
    expect(readme).toContain('DECLARED health support');
    expect(readme).toContain('a dependency, not proof');
  });

  it('sorts members so a reordered manifest is not a diff', () => {
    const yaml = objectsFor([
      { name: 'orders', port: 3000 },
      { name: 'billing', port: 3001 },
    ]);
    expect(yaml.indexOf('# billing')).toBeLessThan(yaml.indexOf('# orders'));
  });

  // The local tag is Compose's <project>-<service> default: the Deployment's
  // placeholder and the hand-build comment must name the SAME image, or
  // `docker compose build` and the comment's `docker build` tag different tags
  // and the node's cached image is the wrong one.
  it('tags the member image <project>-<member>:dev, in the placeholder and the hand-build comment', () => {
    const files = workspaceK8sFiles(
      manifestOf([{ name: 'orders', port: 3000 }], 'memory', 'my-app'),
      brokerSpec('memory'),
    );
    const yaml = files.find((file) => file.path === `${K8S_DIR}/members.yaml`)?.contents ?? '';
    expect(yaml).toContain('image: my-app-orders:dev');
    expect(yaml).toContain(
      'docker build -f docker/Dockerfile --build-arg MEMBER=orders -t my-app-orders:dev .',
    );
    expect(yaml).not.toMatch(/image: orders:dev/);
    expect(yaml).not.toMatch(/-t orders:dev/);
  });
});

// X2-7. Every generated Deployment used a TCP probe plus a comment telling the
// developer to switch to `httpGet` "once" the member registers HealthPlugin — a
// decision the generator already holds the answer to: `setu generate app` records
// it from the template and `setu adopt` from the project's own dependencies.
describe('deploy settings', () => {
  /** Renders the Deployment yaml for one member. */
  const render = (member: {
    name: string;
    port: number;
    healthProbes?: boolean;
    deploy?: {
      replicas?: number;
      resources?: { cpuRequest?: string; memoryRequest?: string; memoryLimit?: string };
      readiness?: { path?: string; initialDelaySeconds?: number; periodSeconds?: number };
      liveness?: { path?: string; initialDelaySeconds?: number; periodSeconds?: number };
    };
  }): string => {
    const files = workspaceK8sFiles(
      {
        version: WORKSPACE_VERSION,
        name: 'shop',
        runtime: 'deno',
        basePort: 3000,
        broker: 'memory',
        members: [member],
      },
      brokerSpec('memory'),
    );
    return files.find((file) => file.path.endsWith('members.yaml'))?.contents ?? '';
  };

  it('renders the shipped literals for a member with no deploy block', () => {
    const yaml = render({ name: 'orders', port: 3000 });
    // The literals plan §1 records: replicas 1, 50m / 128Mi / 512Mi, TCP probes at
    // 2 s/5 s and 10 s/10 s.
    expect(yaml).toContain('  replicas: 1\n');
    expect(yaml).toContain("              cpu: '50m'\n");
    expect(yaml).toContain("              memory: '128Mi'\n");
    expect(yaml).toContain("              memory: '512Mi'\n");
    expect(yaml).toContain('            initialDelaySeconds: 2\n');
    expect(yaml).toContain('            periodSeconds: 5\n');
    expect(yaml).toContain('            initialDelaySeconds: 10\n');
    expect(yaml).toContain('            periodSeconds: 10\n');

    // And the same literals for a member recorded with health support.
    const health = render({ name: 'orders', port: 3000, healthProbes: true });
    expect(health).toContain('  replicas: 1\n');
    expect(health).toContain('              path: /ready\n');
    expect(health).toContain('              path: /live\n');
    expect(health).toContain('            initialDelaySeconds: 2\n');
    expect(health).toContain('            periodSeconds: 5\n');
    expect(health).toContain('            initialDelaySeconds: 10\n');
    expect(health).toContain('            periodSeconds: 10\n');
  });

  it('renders exactly the same files when a member has an unknown deploy key', () => {
    const member = {
      name: 'orders',
      port: 3000,
      healthProbes: true,
      deploy: { replicas: 2 },
    };
    const withUnknown = { ...member, deploy: { ...member.deploy, replias: 3 } };
    const known: WorkspaceManifest = { ...manifestOf([]), members: [member] };
    const unknown: WorkspaceManifest = { ...manifestOf([]), members: [withUnknown] };
    expect(workspaceK8sFiles(unknown, brokerSpec('memory'))).toEqual(
      workspaceK8sFiles(known, brokerSpec('memory')),
    );
  });

  /** One probe's block of the rendered Deployment, from its key to the next sibling key. */
  const probe = (yaml: string, name: 'readinessProbe' | 'livenessProbe'): string => {
    const start = yaml.indexOf(`          ${name}:\n`);
    expect(start, name).toBeGreaterThanOrEqual(0);
    const rest = yaml.slice(start + `          ${name}:\n`.length);
    const next = /^ {10}\S/m.exec(rest);
    return rest.slice(0, next === null ? undefined : next.index);
  };

  it('renders each deploy field: replicas, resources, probe paths and delays', () => {
    const yaml = render({
      name: 'orders',
      port: 3000,
      healthProbes: true,
      deploy: {
        replicas: 2,
        resources: { cpuRequest: '500m', memoryRequest: '256Mi', memoryLimit: '1Gi' },
        readiness: { path: '/ready-check', initialDelaySeconds: 3, periodSeconds: 7 },
        liveness: { path: '/live-check', initialDelaySeconds: 12, periodSeconds: 14 },
      },
    });
    expect(yaml).toContain('  replicas: 2\n');
    expect(yaml).toContain("              cpu: '500m'\n");
    expect(yaml).toContain("              memory: '256Mi'\n");
    expect(yaml).toContain("              memory: '1Gi'\n");
    // Each probe's settings under its own key: swapping the blocks must fail.
    const readiness = probe(yaml, 'readinessProbe');
    const liveness = probe(yaml, 'livenessProbe');
    expect(readiness).toContain('              path: /ready-check\n');
    expect(readiness).toContain('            initialDelaySeconds: 3\n');
    expect(readiness).toContain('            periodSeconds: 7\n');
    expect(liveness).toContain('              path: /live-check\n');
    expect(liveness).toContain('            initialDelaySeconds: 12\n');
    expect(liveness).toContain('            periodSeconds: 14\n');
  });

  it('renders only the fields a member sets, keeping the defaults for the rest', () => {
    const yaml = render({
      name: 'orders',
      port: 3000,
      healthProbes: true,
      deploy: {
        replicas: 2,
        readiness: { path: '/ready-check' },
        liveness: { path: '/live-check' },
      },
    });
    expect(yaml).toContain('  replicas: 2\n');
    expect(yaml).toContain("              cpu: '50m'\n");
    expect(yaml).toContain("              memory: '128Mi'\n");
    expect(yaml).toContain("              memory: '512Mi'\n");
    expect(yaml).toContain('              path: /ready-check\n');
    expect(yaml).toContain('              path: /live-check\n');
    expect(yaml).toContain('            initialDelaySeconds: 2\n');
    expect(yaml).toContain('            periodSeconds: 5\n');
    expect(yaml).toContain('            initialDelaySeconds: 10\n');
    expect(yaml).toContain('            periodSeconds: 10\n');
  });

  it('renders a member’s replicas, resources and delays in the TCP arm too', () => {
    // A member with no declared health support gets TCP probes; the delay and
    // period fields are probes too, so they reach the TCP arm. There is no
    // path on a TCP probe.
    const yaml = render({
      name: 'orders',
      port: 3000,
      healthProbes: false,
      deploy: {
        replicas: 3,
        resources: { memoryLimit: '2Gi' },
        readiness: { initialDelaySeconds: 4, periodSeconds: 6 },
        liveness: { initialDelaySeconds: 11, periodSeconds: 13 },
      },
    });
    expect(yaml).toContain('  replicas: 3\n');
    expect(yaml).toContain("              memory: '2Gi'\n");
    const readiness = probe(yaml, 'readinessProbe');
    const liveness = probe(yaml, 'livenessProbe');
    expect(readiness).toContain('tcpSocket:');
    expect(readiness).toContain('            initialDelaySeconds: 4\n');
    expect(readiness).toContain('            periodSeconds: 6\n');
    expect(liveness).toContain('tcpSocket:');
    expect(liveness).toContain('            initialDelaySeconds: 11\n');
    expect(liveness).toContain('            periodSeconds: 13\n');
    expect(yaml).not.toContain('path: /live');
  });

  it('keeps the httpGet paths out of a member with no health support', () => {
    const yaml = render({
      name: 'orders',
      port: 3000,
      healthProbes: false,
      deploy: { readiness: { path: '/ready-check' } },
    });
    // The member serves no /ready, so the path is not carried into a TCP block —
    // the TCP probe has nowhere to put it.
    expect(yaml).not.toContain('path: /ready-check');
    expect(yaml).toContain('tcpSocket:');
  });
});

describe('probe selection', () => {
  /** Renders the deployment for one member. */
  const render = (member: { name: string; port: number; healthProbes?: boolean }): string => {
    const files = workspaceK8sFiles(
      {
        version: 1,
        name: 'shop',
        runtime: 'deno',
        basePort: 3000,
        broker: 'memory',
        members: [member],
      },
      brokerSpec('memory'),
    );
    return files.find((file) => file.path.endsWith('members.yaml'))?.contents ?? '';
  };

  /** The probe kind a rendered Deployment declares, read structurally. */
  const probeKinds = (yaml: string): readonly string[] =>
    [...yaml.matchAll(/(readiness|liveness)Probe:\n\s+(\w+):/g)].map((match) => match[2] ?? '');

  it('uses HTTP probes for a member recorded with health support', () => {
    const yaml = render({ name: 'orders', port: 3000, healthProbes: true });

    expect(probeKinds(yaml)).toEqual(['httpGet', 'httpGet']);
    expect(yaml).toContain('path: /ready');
    expect(yaml).toContain('path: /live');
  });

  it('keeps the TCP probe for a member with no declared health support', () => {
    // Pointing a probe at a 404 would make the member permanently unready, so
    // this arm is a real requirement rather than caution.
    const yaml = render({ name: 'orders', port: 3000, healthProbes: false });

    expect(probeKinds(yaml)).toEqual(['tcpSocket', 'tcpSocket']);
  });

  it('treats an ABSENT record as unknown, not as yes', () => {
    // A workspace created before M70h carries no such field. Falling back to the
    // TCP probe keeps those manifests working rather than pointing a probe at a
    // path the member may not serve.
    expect(probeKinds(render({ name: 'orders', port: 3000 }))).toEqual(['tcpSocket', 'tcpSocket']);
  });
});
