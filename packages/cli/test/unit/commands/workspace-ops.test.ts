import { describe, expect, it } from 'vitest';

import { createFakeFs } from '../../fixtures/fake-fs.ts';
import { parseArgs } from '../../../src/args.ts';
import { runWorkspaceCommand } from '../../../src/commands/workspace.ts';
import type { CommandRunner, RunCommandResult } from '../../../src/utils/run-command.ts';
import { workspaceK8sFiles } from '../../../src/workspace/k8s.ts';
import {
  renderWorkspaceManifest,
  WORKSPACE_MANIFEST,
  WORKSPACE_VERSION,
  type WorkspaceManifest,
  type WorkspaceMember,
} from '../../../src/workspace/manifest.ts';
import { type BrokerName, brokerSpec } from '../../../src/workspace/transport.ts';

/** One recorded external command. */
interface ICall {
  readonly command: string;
  readonly args: readonly string[];
  readonly input?: string;
  readonly stream?: boolean;
  readonly env?: Readonly<Record<string, string>>;
  readonly unsetPrefixes?: readonly string[];
  readonly signal?: AbortSignal;
}

type Responder = (call: ICall) => Partial<RunCommandResult> | undefined;

const SECRET = 'not-a-real-secret-4f9a';

it('X87-5 validates repeated pull Secrets, preflights names only, and lists them in dry run', async () => {
  const h = harness();
  expect(
    await h.run([
      'deploy',
      '--dry-run',
      '--pull-secret',
      'registry',
      '--pull-secret',
      'backup.example',
    ]),
    h.err.join('\n'),
  ).toBe(0);
  for (const name of ['registry', 'backup.example'])
    expect(
      h.calls.some(
        (call) =>
          call.command === 'kubectl' &&
          call.args.join(' ').includes(`get secret ${name} -n ws -o jsonpath={.type}`),
      ),
    ).toBe(true);
  expect(h.out.join('\n')).toContain('would use imagePullSecrets: registry, backup.example');
  const repeated = harness();
  expect(await repeated.run(['deploy', '--pull-secret', 'a', '--pull-secret', 'a'])).toBe(2);
  expect(repeated.err.join('\n')).toContain('Each --pull-secret name may be given only once.');
  expect(repeated.calls).toEqual([]);
  const valueless = harness();
  expect(await valueless.run(['deploy', '--pull-secret', '--pull-secret', 'registry'])).toBe(2);
  expect(valueless.calls).toEqual([]);
  for (const value of ['BAD', 'a..b', '-bad', 'a'.repeat(64), 'a'.repeat(254)]) {
    const invalid = harness();
    expect(await invalid.run(['deploy', '--pull-secret', value])).toBe(2);
    expect(invalid.calls).toEqual([]);
  }
});

it('X87-5 refuses a Secret that is not an image-pull type, before building (CodeRabbit #560)', async () => {
  for (const type of ['Opaque', '']) {
    const h = harness({
      respond: (call) =>
        call.command === 'kubectl' && call.args.includes('jsonpath={.type}')
          ? { stdout: type }
          : undefined,
    });
    expect(await h.run(['deploy', '--dry-run', '--pull-secret', 'registry'])).toBe(1);
    expect(h.err.join('\n')).toContain(
      `Registry Secret registry has type ${type === '' ? '(none)' : type}; an image pull needs kubernetes.io/dockerconfigjson`,
    );
    // The name is taken, so the recipe creates a new one rather than the refused name.
    expect(h.err.join('\n')).toContain(
      'create one under a new name and pass that to --pull-secret',
    );
    expect(h.err.join('\n')).toContain('create secret docker-registry <new-name>');
    expect(h.err.join('\n')).not.toContain('create secret docker-registry registry');
    expect(h.calls.some((call) => call.command === 'docker')).toBe(false);
  }
  for (const type of ['kubernetes.io/dockerconfigjson', 'kubernetes.io/dockercfg']) {
    const h = harness({
      respond: (call) =>
        call.command === 'kubectl' && call.args.includes('jsonpath={.type}')
          ? { stdout: type }
          : undefined,
    });
    expect(
      await h.run(['deploy', '--dry-run', '--pull-secret', 'registry']),
      h.err.join('\n'),
    ).toBe(0);
  }
});

it.each([
  ['a single quote', "prod's", "prod's"],
  ['a backslash', 'x\\y', 'x\\y'],
  [
    'the fish escape that runs a command',
    "x\\'; touch PWNED; echo \\",
    "x\\'; touch PWNED; echo \\",
  ],
])(
  'prints a <context> placeholder, never a quoted word, for a context holding %s',
  async (_label, context, shown) => {
    const h = harness({
      respond: (call) =>
        call.command === 'kubectl' && call.args.includes('get') && call.args.includes('namespace')
          ? { code: 1, stderr: 'Error from server (NotFound): resource not found' }
          : undefined,
    });
    expect(
      await h.run([
        'deploy',
        '--dry-run',
        '--pull-secret',
        'registry',
        '--context',
        context,
        '--registry',
        'r.io/acme',
      ]),
    ).toBe(1);
    const err = h.err.join('\n');
    // No quoting reads a backslash or a quote the same way in POSIX shells and fish, so no
    // pasteable command carries the name; the operator puts it in by hand.
    expect(err).toContain('kubectl --context <context> create namespace ws');
    expect(err).toContain('Replace <context> with the kube context you deployed to');
    expect(err).not.toMatch(/kubectl --context '/);
    // The name appears on no line at all, so no pasted line (command or note) can carry it.
    expect(err).not.toContain(shown);
    // The note is not indented like a command in the block above it.
    expect(err).toMatch(/^Replace <context>/m);
  },
);

it('quotes a context zsh would expand in the printed setup commands', async () => {
  const h = harness({
    respond: (call) =>
      call.command === 'kubectl' && call.args.includes('get') && call.args.includes('namespace')
        ? { code: 1, stderr: 'Error from server (NotFound): resource not found' }
        : undefined,
  });
  expect(
    await h.run([
      'deploy',
      '--dry-run',
      '--pull-secret',
      'registry',
      '--context',
      '=prod',
      '--registry',
      'r.io/acme',
    ]),
  ).toBe(1);
  // zsh expands a leading `=word` to a path, so the context is single-quoted.
  expect(h.err.join('\n')).toContain("kubectl --context '=prod' create namespace ws");
});

it('X87-5 refuses missing namespace or registry Secret before building, with creation recipes', async () => {
  for (const missing of ['namespace', 'secret']) {
    const h = harness({
      respond: (call) =>
        call.command === 'kubectl' && call.args.includes('get') && call.args.includes(missing)
          ? { code: 1, stderr: 'Error from server (NotFound): resource not found' }
          : undefined,
    });
    // A context with a space: each printed command targets the context deploy checked, as one
    // word that sh, bash, zsh and fish all read alike, so following it cannot create the object
    // in another cluster.
    const context = 'prod cluster';
    const word = "'prod cluster'";
    expect(
      await h.run([
        'deploy',
        '--dry-run',
        '--pull-secret',
        'registry',
        '--context',
        context,
        '--registry',
        'r.io/acme',
      ]),
      h.err.join('\n'),
    ).toBe(1);
    expect(h.err.join('\n')).toContain(
      `kubectl --context ${word} create secret docker-registry registry -n ws`,
    );
    if (missing === 'namespace')
      expect(h.err.join('\n')).toContain(`kubectl --context ${word} create namespace ws`);
    expect(h.err.join('\n')).not.toMatch(/kubectl create /);
    expect(h.calls.some((call) => call.command === 'docker')).toBe(false);
  }
  const hint = harness();
  expect(
    await hint.run(['deploy', '--context', 'remote', '--registry', 'r.io/acme', '--dry-run']),
  ).toBe(0);
  expect(hint.out.join('\n')).toContain('pass --pull-secret <name>');
});

it.each(['namespace', 'secret'])(
  'M3 refuses non-NotFound kubectl %s failures with an escaped first line and no creation recipe',
  async (resource) => {
    for (const message of [
      'Error from server (Forbidden): forbidden\u001b[31m\nsecond line',
      'connection refused\u001b[31m\nsecond line',
    ]) {
      const h = harness({
        respond: (call) =>
          call.command === 'kubectl' && call.args.includes('get') && call.args.includes(resource)
            ? { code: 1, stderr: message }
            : undefined,
      });
      expect(await h.run(['deploy', '--dry-run', '--pull-secret', 'registry'])).toBe(1);
      const output = h.err.join('\n');
      expect(output).toContain(message.split('\u001b')[0]);
      expect(output).toContain('\\u001b[31m');
      expect(output).not.toContain('\u001b');
      expect(output).not.toContain('second line');
      expect(output).not.toContain('kubectl create');
      expect(h.calls.some((call) => call.command === 'docker')).toBe(false);
    }
  },
);

it.each(['namespace', 'secret'])(
  'M-b L-a quotes the real kubectl %s failure: credential plugins, warnings and empty output',
  async (resource) => {
    for (const [message, shown, hidden] of [
      [
        'getting credentials: exec: executable gke-gcloud-auth-plugin not found',
        'gke-gcloud-auth-plugin not found',
        'kubectl create',
      ],
      [
        'Warning: v1 Endpoints is deprecated\nerror: You must be logged in',
        'You must be logged in',
        'Warning:',
      ],
      ['', 'kubectl exited with code 1', 'kubectl create'],
    ] as const) {
      const h = harness({
        respond: (call) =>
          call.command === 'kubectl' && call.args.includes('get') && call.args.includes(resource)
            ? { code: 1, stderr: message }
            : undefined,
      });
      expect(await h.run(['deploy', '--dry-run', '--pull-secret', 'registry'])).toBe(1);
      const output = h.err.join('\n');
      expect(output).toContain(
        `Cannot check ${resource === 'namespace' ? 'namespace ws' : 'Secret registry'}: `,
      );
      expect(output).toContain(shown);
      expect(output).not.toContain(hidden);
      expect(output).not.toContain('kubectl create');
    }
  },
);

function manifestOf(
  members: readonly WorkspaceMember[],
  runtime: WorkspaceManifest['runtime'] = 'node',
  broker: BrokerName = 'redis',
): WorkspaceManifest {
  return {
    version: WORKSPACE_VERSION,
    name: 'ws',
    runtime,
    basePort: 3000,
    broker,
    members,
  };
}

/**
 * A workspace on disk plus a recording runner. Default responses: git reports commit `abc1234`
 * on a clean tree, the values file is untracked, the context is `kind-dev`, and everything else
 * succeeds.
 */
function harness(
  options: {
    readonly members?: readonly WorkspaceMember[];
    readonly runtime?: WorkspaceManifest['runtime'];
    readonly broker?: BrokerName;
    readonly files?: Readonly<Record<string, string>>;
    readonly omit?: readonly string[];
    readonly respond?: Responder;
    readonly runner?: false | CommandRunner;
    readonly root?: string;
    readonly interrupt?: AbortSignal;
  } = {},
) {
  const root = options.root ?? '/ws';
  const members = options.members ?? [
    { name: 'orders', port: 3000 },
    { name: 'portal', port: 3001 },
  ];
  const manifest = manifestOf(members, options.runtime, options.broker);
  const k8s = workspaceK8sFiles(manifest, brokerSpec(options.broker ?? 'redis'));
  const lockfile =
    options.runtime === 'deno'
      ? 'deno.lock'
      : options.runtime === 'bun'
        ? 'bun.lock'
        : 'package-lock.json';
  const files: Record<string, string> = {
    [`/ws/${WORKSPACE_MANIFEST}`]: renderWorkspaceManifest(manifest),
    [`/ws/${lockfile}`]: '{}',
    ...Object.fromEntries(k8s.map((file) => [`/ws/${file.path}`, file.contents])),
    ...Object.fromEntries(members.map((member) => [`/ws/apps/${member.name}/.setu-member`, ''])),
    '/ws/apps/portal/.env.example': '# comment\nTRUSTED_PROXIES=\nSESSION_SECRET=\nREDIS_URL=\n',
    '/ws/k8s/secrets/portal/.env': `TRUSTED_PROXIES=\nSESSION_SECRET="${SECRET}"\n`,
    ...options.files,
  };
  for (const path of options.omit ?? []) delete files[path];
  const fs = createFakeFs(
    Object.fromEntries(
      Object.entries(files).map(([path, contents]) => [
        path.replace(/^\/ws\//, `${root}/`),
        contents,
      ]),
    ),
  );
  const calls: ICall[] = [];
  /** Each Deployment's live pod-template `setu-ts.dev/secret-version`, across runs. */
  const cluster = new Map<string, string>();
  /** Each Secret's live resourceVersion: what the last server-side apply of it returned. */
  const secrets = new Map<string, string>();
  const out: string[] = [];
  const err: string[] = [];
  const recordCall = (
    command: string,
    args: readonly string[],
    opts: {
      readonly input?: string;
      readonly stream?: boolean;
      readonly env?: Readonly<Record<string, string>>;
      readonly unsetPrefixes?: readonly string[];
      readonly signal?: AbortSignal;
    },
  ): ICall => ({
    command,
    args,
    ...(opts.input === undefined ? {} : { input: opts.input }),
    ...(opts.stream === undefined ? {} : { stream: opts.stream }),
    ...(opts.env === undefined ? {} : { env: opts.env }),
    ...(opts.unsetPrefixes === undefined ? {} : { unsetPrefixes: opts.unsetPrefixes }),
    ...(opts.signal === undefined ? {} : { signal: opts.signal }),
  });
  const runner: CommandRunner = (command, args, opts) => {
    const call = recordCall(command, args, opts);
    calls.push(call);
    const custom = options.respond?.(call);
    if (custom === undefined || (custom.code ?? 0) === 0) {
      if (call.input?.includes('kind: Deployment') === true) {
        for (const doc of call.input.split(/^---$/m)) {
          const name = /^ {2}name: (\S+)$/m.exec(doc)?.[1];
          const slot = /^ {8}setu-ts\.dev\/secret-version: '([^']*)'$/m.exec(doc);
          if (doc.includes('kind: Deployment') && name !== undefined && slot !== null)
            cluster.set(name, slot[1]!);
        }
      }
      if (args.includes('patch')) {
        const member = args
          .find((arg) => arg.startsWith('deployment/'))!
          .slice('deployment/'.length);
        const body = JSON.parse(args[args.indexOf('-p') + 1]!) as {
          spec: { template: { metadata: { annotations: Record<string, string> } } };
        };
        cluster.set(member, body.spec.template.metadata.annotations['setu-ts.dev/secret-version']!);
      }
    }
    const fallback = (): Partial<RunCommandResult> => {
      const line = `${command} ${args.join(' ')}`;
      if (line === 'git rev-parse --short HEAD') return { stdout: 'abc1234\n' };
      if (line === 'git rev-parse --is-inside-work-tree') return { stdout: 'true\n' };
      if (line === 'git status --porcelain') return { stdout: '' };
      if (line.startsWith('git ls-files')) return { code: 1 };
      if (line === 'kubectl config current-context') return { stdout: 'kind-dev\n' };
      if (args.includes('can-i')) return { stdout: 'yes\n' };
      // A first deploy: no Secret yet, the apply creates resourceVersion 1, no Deployments.
      // An image-pull Secret's type: the pull-secret preflight reads nothing else.
      if (args.includes('jsonpath={.type}')) return { stdout: 'kubernetes.io/dockerconfigjson' };
      if (args.includes('get') && args.includes('secret')) return { stdout: '' };
      if (args.includes('--server-side')) return { stdout: '1' };
      if (args.includes('deployments')) return { stdout: '' };
      // Like the cluster: a Secret holds the version its last apply returned.
      const secret = args.find((arg) => arg.startsWith('secret/'));
      if (secret !== undefined && args.includes('jsonpath={.metadata.resourceVersion}'))
        return { stdout: secrets.get(secret.slice('secret/'.length)) ?? '' };
      // Like the cluster: each Deployment's pod-template annotation is what the last members.yaml
      // apply set in a slot, or what a later patch set; a document without the slot leaves it.
      if (args.includes('jsonpath={.spec.template.metadata.annotations}')) {
        const member = args
          .find((arg) => arg.startsWith('deployment/'))!
          .slice('deployment/'.length);
        const version = cluster.get(member);
        return {
          stdout:
            version === undefined ? '' : JSON.stringify({ 'setu-ts.dev/secret-version': version }),
        };
      }
      return {};
    };
    const result = custom ?? fallback();
    if (
      args.includes('--server-side') &&
      call.input?.includes('kind: Secret') === true &&
      (result.code ?? 0) === 0
    ) {
      const name = /^ {2}name: (\S+)$/m.exec(call.input)?.[1];
      if (name !== undefined) secrets.set(name, (result.stdout ?? '').trim());
    }
    return Promise.resolve({ code: 0, stdout: '', stderr: '', ...result });
  };
  const customRunner = options.runner;
  const runCommand: CommandRunner | undefined =
    customRunner === undefined
      ? runner
      : customRunner === false
        ? undefined
        : (command, args, opts) => {
            // A custom runner replaces the default entirely; the recording wrapper keeps
            // `h.calls` (and the signal it captures) complete either way.
            calls.push(recordCall(command, args, opts));
            return customRunner(command, args, opts);
          };
  return {
    fs,
    calls,
    out,
    err,
    line: (call: ICall) => `${call.command} ${call.args.join(' ')}`,
    run: (argv: readonly string[]) =>
      runWorkspaceCommand(parseArgs(argv), {
        fs,
        cwd: root,
        log: (m) => out.push(m),
        error: (m) => err.push(m),
        now: () => Date.UTC(2026, 9, 29, 7, 5, 9),
        ...(runCommand === undefined ? {} : { runCommand }),
        ...(options.interrupt === undefined ? {} : { interrupt: options.interrupt }),
      }),
  };
}

describe('setu workspace build', () => {
  it('builds every member from the root with the commit tag and the npmrc secret', async () => {
    const h = harness();
    expect(await h.run(['build'])).toBe(0);
    const builds = h.calls.filter((call) => call.command === 'docker');
    expect(builds.map(h.line)).toEqual([
      'docker build -f docker/Dockerfile --build-arg MEMBER=orders --secret id=npmrc,env=NPMRC -t orders:abc1234 .',
      'docker build -f docker/Dockerfile --build-arg MEMBER=portal --secret id=npmrc,env=NPMRC -t portal:abc1234 .',
    ]);
    expect(builds.every((call) => call.stream === true)).toBe(true);
    expect(h.out).toContain('  portal:abc1234');
  });

  it('prefixes a registry, dropping one trailing slash, and never pushes', async () => {
    for (const ok of ['localhost:5000', 'registry.example.com/team/sub-team', 'r.io/a_b']) {
      expect(await harness().run(['build', '--registry', ok, '--dry-run']), ok).toBe(0);
    }
    for (const registry of ['ghcr.io/acme', 'ghcr.io/acme/']) {
      const h = harness();
      expect(await h.run(['build', '--registry', registry, '--tag', 'v1'])).toBe(0);
      expect(h.calls.filter((c) => c.command === 'docker').map((c) => c.args.at(-2))).toEqual([
        'ghcr.io/acme/orders:v1',
        'ghcr.io/acme/portal:v1',
      ]);
      expect(h.calls.some((c) => c.args[0] === 'push')).toBe(false);
      // An explicit tag reads no git state.
      expect(h.calls.some((c) => c.command === 'git')).toBe(false);
    }
  });

  it('tags a dirty tree -dirty, and uses a UTC timestamp outside a repository', async () => {
    const dirty = harness({
      respond: (c) => (c.args[0] === 'status' ? { stdout: ' M main.ts\n' } : undefined),
    });
    expect(await dirty.run(['build'])).toBe(0);
    expect(dirty.calls.find((c) => c.command === 'docker')?.args.at(-2)).toBe(
      'orders:abc1234-dirty-20261029070509',
    );

    const norepo = harness({
      respond: (c) =>
        c.args[0] === 'rev-parse' ? { code: 128, stderr: 'not a git repository' } : undefined,
    });
    expect(await norepo.run(['build'])).toBe(0);
    expect(norepo.calls.find((c) => c.command === 'docker')?.args.at(-2)).toBe(
      'orders:build-20261029070509',
    );
  });

  it('stops at the first failing member and names it; a missing docker is named', async () => {
    const h = harness({
      respond: (c) =>
        c.command === 'docker' && c.args.includes('MEMBER=orders') ? { code: 2 } : undefined,
    });
    expect(await h.run(['build'])).toBe(1);
    expect(h.calls.filter((c) => c.command === 'docker')).toHaveLength(1);
    expect(h.err.join('\n')).toContain('Building orders failed (exit 2).');

    const missing = harness({
      respond: (c) => (c.command === 'docker' ? { code: 127 } : undefined),
    });
    expect(await missing.run(['build'])).toBe(1);
    expect(missing.err.join('\n')).toContain('docker is not installed or not on PATH');
  });

  it('forwards every --build-arg and --network to each build, in order', async () => {
    const h = harness();
    expect(
      await h.run([
        'build',
        '--build-arg',
        'NPM_CONFIG_REGISTRY=http://127.0.0.1:4873/',
        '--build-arg=EXTRA=1',
        '--network',
        'host',
      ]),
    ).toBe(0);
    const first = h.calls.find((c) => c.command === 'docker')!;
    expect(h.line(first)).toBe(
      'docker build -f docker/Dockerfile --build-arg NPM_CONFIG_REGISTRY=http://127.0.0.1:4873/ ' +
        '--build-arg EXTRA=1 --network host --build-arg MEMBER=orders ' +
        '--secret id=npmrc,env=NPMRC -t orders:abc1234 .',
    );
  });

  it('prints the builds on --dry-run and runs none', async () => {
    const h = harness();
    expect(await h.run(['build', '--dry-run'])).toBe(0);
    expect(h.calls.some((c) => c.command === 'docker')).toBe(false);
    expect(h.out.join('\n')).toContain('would run: docker build');
  });

  it('refuses a workspace it cannot build, before running anything', async () => {
    const lockless = harness({ omit: ['/ws/package-lock.json'] });
    expect(await lockless.run(['build'])).toBe(1);
    expect(lockless.err.join('\n')).toContain('package-lock.json is missing');
    expect(lockless.err.join('\n')).toContain('npm install');

    for (const [runtime, lockfile, install] of [
      ['deno', 'deno.lock', 'deno install'],
      ['bun', 'bun.lock', 'bun install'],
    ] as const) {
      const h = harness({ runtime, omit: [`/ws/${lockfile}`] });
      expect(await h.run(['build'])).toBe(1);
      expect(h.err.join('\n')).toContain(`${lockfile} is missing`);
      expect(h.err.join('\n')).toContain(install);
    }

    const empty = harness({ members: [] });
    expect(await empty.run(['build'])).toBe(1);
    expect(empty.err.join('\n')).toContain('has no members yet');

    const notWorkspace = harness({ omit: [`/ws/${WORKSPACE_MANIFEST}`] });
    expect(await notWorkspace.run(['build'])).toBe(1);
    expect(notWorkspace.err.join('\n')).toContain('not a Setu workspace');

    const vanished = harness({
      omit: ['/ws/apps/portal/.setu-member', '/ws/apps/portal/.env.example'],
    });
    expect(await vanished.run(['build'])).toBe(1);
    expect(vanished.err.join('\n')).toContain('apps/portal');

    // A name generate app never writes is refused when the manifest is read.
    const unwritable = harness({ members: [{ name: 'Orders_V2', port: 3000 }] });
    expect(await unwritable.run(['build'])).toBe(1);
    expect(unwritable.err.join('\n')).toContain('No usable setu.workspace.json in /ws.');
    expect(unwritable.err.join('\n')).toContain(
      'Its member "Orders_V2" is not a name `generate app` could write',
    );
    expect(unwritable.err.join('\n')).toContain('(for example to "orders-v2")');
    expect(unwritable.calls).toEqual([]);

    // A member whose <member>-pods Service would exceed 63 characters is refused
    // when the manifest is read, before the image check can run anything.
    const badName = harness({ members: [{ name: `a${'-b'.repeat(32)}`, port: 3000 }] });
    expect(await badName.run(['build'])).toBe(1);
    expect(badName.err.join('\n')).toContain('at most 58 characters');
    expect(badName.calls).toEqual([]);

    const hostless = harness({ runner: false });
    expect(await hostless.run(['build'])).toBe(1);
    expect(hostless.err.join('\n')).toContain('cannot run docker');
  });

  it('refuses usage errors with exit 2', async () => {
    for (const argv of [
      ['build', '--tag', 'a/b'],
      ['build', '--tag=-bad'],
      ['build', '--tag'],
      ['build', '--registry='],
      ['build', '--registry', 'ghcr.io/acme\nimage: evil'],
      ['build', '--registry', 'GHCR.io'],
      ['build', '--dir'],
      ['build', '--build-arg', 'NOEQUALS'],
      ['build', '--build-arg'],
      ['build', '--network'],
    ]) {
      const h = harness();
      expect(await h.run(argv), argv.join(' ')).toBe(2);
      expect(h.calls).toEqual([]);
    }
  });

  it('uses the epoch when the caller supplies no clock', async () => {
    const h = harness({
      respond: (c) => (c.args[0] === 'rev-parse' ? { code: 128 } : undefined),
    });
    const fs = h.fs;
    const calls: string[] = [];
    expect(
      await runWorkspaceCommand(parseArgs(['build']), {
        fs,
        cwd: '/ws',
        log: () => {},
        error: () => {},
        runCommand: (command, args) => {
          calls.push(`${command} ${args.join(' ')}`);
          return Promise.resolve({ code: command === 'git' ? 128 : 0, stdout: '', stderr: '' });
        },
      }),
    ).toBe(0);
    expect(calls).toContain(
      'docker build -f docker/Dockerfile --build-arg MEMBER=orders --secret id=npmrc,env=NPMRC -t orders:build-19700101000000 .',
    );
  });

  it('does not check the members.yaml render in build', async () => {
    // Build reads no deployment file, so it checks nothing: a hand edit to the
    // managed manifest does not block an image build.
    const h = harness({ files: { '/ws/k8s/members.yaml': 'stale by hand' } });
    expect(await h.run(['build', '--dry-run'])).toBe(0);
    expect(h.calls.some((c) => c.command === 'kubectl')).toBe(false);
  });

  it('prints its help', async () => {
    const h = harness();
    expect(await h.run(['build', '--help'])).toBe(0);
    expect(h.out[0]).toContain('workspace build');
  });
});

describe('setu workspace deploy', () => {
  it('builds, loads into kind, applies namespace, Secret and manifest, then waits', async () => {
    const h = harness();
    expect(await h.run(['deploy'])).toBe(0);
    const lines = h.calls.map(h.line);
    expect(lines).toEqual([
      'git rev-parse --short HEAD',
      'git status --porcelain',
      'kubectl config current-context',
      'git rev-parse --is-inside-work-tree',
      'git ls-files --error-unmatch k8s/secrets/portal/.env',
      // Before anything is built: the read after the rollout needs `get` on the Secret.
      'kubectl --context kind-dev auth can-i get secret/portal-env -n ws',
      expect.stringContaining('docker build'),
      expect.stringContaining('docker build'),
      'kind load docker-image orders:abc1234 --name dev',
      'kind load docker-image portal:abc1234 --name dev',
      'kubectl --context kind-dev apply -f -',
      'kubectl --context kind-dev apply --server-side --field-manager=setu --force-conflicts -o jsonpath={.metadata.resourceVersion} -f -',
      'kubectl --context kind-dev apply -f -',
      'kubectl --context kind-dev -n ws get deployment/portal -o jsonpath={.spec.template.metadata.annotations}',
      'kubectl --context kind-dev -n ws rollout status deployment/orders --timeout=120s',
      'kubectl --context kind-dev -n ws rollout status deployment/portal --timeout=120s',
      // Read back after the rollout: the cluster holds what this run applied.
      'kubectl --context kind-dev -n ws get secret/portal-env -o jsonpath={.metadata.resourceVersion}',
      'kubectl --context kind-dev -n ws get deployment/portal -o jsonpath={.spec.template.metadata.annotations}',
    ]);
    const [namespace, secret, members] = h.calls.filter((c) => c.input !== undefined);
    expect(namespace?.input).toContain('kind: Namespace\nmetadata:\n  name: ws\n');
    // The Secret carries base64 data only: no stringData, no value in the clear.
    expect(secret?.input).toContain('name: portal-env');
    expect(secret?.input).toContain(`SESSION_SECRET: ${btoa(SECRET)}`);
    expect(secret?.input).toContain("TRUSTED_PROXIES: ''\n");
    expect(secret?.input).not.toContain('stringData');
    expect(secret?.input).not.toContain(SECRET);
    // REDIS_URL is declared but the generated env sets it, so it is not demanded.
    expect(secret?.input).not.toContain('REDIS_URL');
    expect(members?.input).toContain('image: portal:abc1234');
    // The Secret's version is stamped into portal's pod template only (re-audit N2).
    expect(members?.input?.match(/setu-ts\.dev\/secret-version: '1'/g)).toHaveLength(1);
    expect(members?.input).toContain("setu-ts.dev/secret-version: ''");
    expect(members?.input).not.toContain('${NAMESPACE}');
    expect(members?.input).toContain('namespace: ws');
    // No value ever reaches an argument list or the output.
    for (const call of h.calls) expect(call.args.join(' ')).not.toContain(SECRET);
    expect([...h.out, ...h.err].join('\n')).not.toContain(SECRET);
    expect(h.out.join('\n')).toContain('applied Secret portal-env (2 key(s))');
  });

  it('pushes to a registry on any other context, and requires one there', async () => {
    const other = {
      respond: (c: ICall) => (c.args[1] === 'current-context' ? { stdout: 'prod\n' } : undefined),
    };
    const refused = harness(other);
    expect(await refused.run(['deploy'])).toBe(2);
    expect(refused.err.join('\n')).toContain('pass --registry <prefix>');
    expect(refused.calls.some((c) => c.command === 'docker')).toBe(false);

    const pushed = harness(other);
    expect(await pushed.run(['deploy', '--registry', 'ghcr.io/acme'])).toBe(0);
    const lines = pushed.calls.map(pushed.line);
    expect(lines).toContain('docker push ghcr.io/acme/orders:abc1234');
    expect(lines.some((line) => line.startsWith('kind'))).toBe(false);
    expect(lines).toContain('kubectl --context prod apply -f -');
  });

  it('names the secrets that an unquoted # cuts, without their values', async () => {
    const h = harness({
      files: {
        '/ws/k8s/secrets/portal/.env':
          `TRUSTED_PROXIES= # none\nSESSION_SECRET="${SECRET}"\n` +
          'EMPTY=#hunter2\nexport SHORT=ab#hunter3\nNOTE=ab # said\nQUOTED="a#b"\nTICK=`a#b`\n',
      },
    });
    expect(await h.run(['deploy'])).toBe(0);
    const said = h.out.filter((line) => line.includes('first #'));
    expect(said).toEqual([
      'k8s/secrets/portal/.env: EMPTY, SHORT end at the first #. Quote the value if the # belongs to it.',
    ]);
    expect(h.out.join('\n')).not.toContain('hunter');
  });

  it('honours --context, --namespace and --timeout everywhere', async () => {
    const h = harness();
    expect(
      await h.run(['deploy', '--context', 'kind-ci', '--namespace', 'shop', '--timeout', '5m']),
    ).toBe(0);
    const lines = h.calls.map(h.line);
    expect(lines).not.toContain('kubectl config current-context');
    expect(lines).toContain('kind load docker-image orders:abc1234 --name ci');
    expect(lines).toContain(
      'kubectl --context kind-ci -n shop rollout status deployment/portal --timeout=5m',
    );
    expect(h.calls.find((c) => c.input?.includes('kind: Secret') === true)?.input).toContain(
      'namespace: shop',
    );
  });

  it('sends an optional operator broker override to the Secret', async () => {
    const h = harness({
      files: {
        '/ws/k8s/secrets/portal/.env': `TRUSTED_PROXIES=\nSESSION_SECRET="${SECRET}"\nREDIS_URL=redis://operator:6379\n`,
      },
    });
    expect(await h.run(['deploy']), h.err.join('\n')).toBe(0);
    const secret = h.calls.find((call) => call.input?.includes('kind: Secret') === true);
    expect(secret?.input).toContain(`REDIS_URL: ${btoa('redis://operator:6379')}`);
  });

  // §3.16: the emulator-class variables are local by definition, so the
  // `.env.example` row for one never makes `workspace deploy` demand a value
  // the cluster must not have — while the data connection name stays declared.
  it('deploys a Pub/Sub member without PUBSUB_EMULATOR_HOST in its Secret', async () => {
    const h = harness({
      broker: 'pubsub',
      members: [{ name: 'orders', port: 3000 }],
      files: {
        '/ws/apps/orders/.env.example': '# comment\nPUBSUB_PROJECT_ID=\nPUBSUB_EMULATOR_HOST=\n',
        '/ws/k8s/secrets/orders/.env': 'PUBSUB_PROJECT_ID=setu-local\n',
      },
    });
    expect(await h.run(['deploy']), h.err.join('\n')).toBe(0);
    const secret = h.calls.find((call) => call.input?.includes('kind: Secret') === true);
    expect(secret?.input).toContain(`PUBSUB_PROJECT_ID: ${btoa('setu-local')}`);
    expect(secret?.input).not.toContain('PUBSUB_EMULATOR_HOST');
  });

  it('refuses a Service Bus member without SERVICE_BUS_CONNECTION_STRING, by name', async () => {
    const h = harness({
      broker: 'service-bus',
      members: [{ name: 'orders', port: 3000 }],
      files: {
        '/ws/apps/orders/.env.example':
          '# comment\nSERVICE_BUS_CONNECTION_STRING=\nSERVICE_BUS_ADMIN_CONNECTION_STRING=\n',
        '/ws/k8s/secrets/orders/.env':
          'SERVICE_BUS_ADMIN_CONNECTION_STRING=Endpoint=sb://namespace:5300;SharedAccessKeyName=Root;SharedAccessKey=redacted;\n',
      },
    });
    expect(await h.run(['deploy'])).toBe(1);
    expect(h.err.join('\n')).toContain(
      'orders needs SERVICE_BUS_CONNECTION_STRING in k8s/secrets/orders/.env.',
    );
    // The administration string alone is not enough, and nothing was applied.
    expect(h.err.join('\n')).not.toContain('needs SERVICE_BUS_ADMIN_CONNECTION_STRING');
    expect(h.calls.some((c) => c.command === 'docker' || c.input !== undefined)).toBe(false);
  });

  it.each([
    ['test-only-0123456789abcdef0123456789abcdef', 'a value on its own'],
    [`"${SECRET}, test-only-0123456789abcdef0123456789abcdef"`, 'one entry of a rotation'],
  ])('refuses a secret copied from the committed test file: %s (%s)', async (value) => {
    const h = harness({
      files: { '/ws/k8s/secrets/portal/.env': `TRUSTED_PROXIES=\nSESSION_SECRET=${value}\n` },
    });
    expect(await h.run(['deploy', '--tag', 'v1'])).toBe(1);
    const err = h.err.join('\n');
    expect(err).toContain(
      'k8s/secrets/portal/.env gives SESSION_SECRET a value from .env.test, which is committed',
    );
    expect(err).not.toContain('0123456789abcdef');
  });

  it('refuses before building when a declared value is missing, naming every one', async () => {
    const h = harness({
      files: { '/ws/k8s/secrets/portal/.env': 'TRUSTED_PROXIES=\n' },
    });
    expect(await h.run(['deploy'])).toBe(1);
    expect(h.err.join('\n')).toContain('portal needs SESSION_SECRET in k8s/secrets/portal/.env.');
    expect(h.calls.some((c) => c.command === 'docker' || c.input !== undefined)).toBe(false);

    const absent = harness({ omit: ['/ws/k8s/secrets/portal/.env'] });
    expect(await absent.run(['deploy'])).toBe(1);
    expect(absent.err.join('\n')).toContain(
      'portal needs TRUSTED_PROXIES, SESSION_SECRET in k8s/secrets/portal/.env (the file does not exist).',
    );
  });

  // §3.15: the declared empty keys (TRUSTED_PROXIES, TRUST_FORWARDED_HOST) are
  // written by `generate app` beside the generated secret, so a fresh full-stack
  // member deploys without a hand edit — and an absent one is still refused.
  it('deploys the declared empty keys the operator file carries, and refuses an absent one', async () => {
    const example = '# comment\nTRUSTED_PROXIES=\nTRUST_FORWARDED_HOST=\nSESSION_SECRET=\n';
    const h = harness({
      files: {
        '/ws/apps/portal/.env.example': example,
        '/ws/k8s/secrets/portal/.env': `TRUSTED_PROXIES=\nTRUST_FORWARDED_HOST=\nSESSION_SECRET="${SECRET}"\n`,
      },
    });
    expect(await h.run(['deploy']), h.err.join('\n')).toBe(0);
    const secret = h.calls.find((call) => call.input?.includes('kind: Secret') === true);
    // Empty values are real entries, rendered as empty strings.
    expect(secret?.input).toContain("TRUSTED_PROXIES: ''");
    expect(secret?.input).toContain("TRUST_FORWARDED_HOST: ''");

    const absent = harness({
      files: {
        '/ws/apps/portal/.env.example': example,
        '/ws/k8s/secrets/portal/.env': `TRUSTED_PROXIES=\nSESSION_SECRET="${SECRET}"\n`,
      },
    });
    expect(await absent.run(['deploy'])).toBe(1);
    expect(absent.err.join('\n')).toContain(
      'portal needs TRUST_FORWARDED_HOST in k8s/secrets/portal/.env.',
    );
  });

  it('refuses a tracked values file and a malformed one, without showing a value', async () => {
    const tracked = harness({
      respond: (c) => (c.args[0] === 'ls-files' ? { code: 0 } : undefined),
    });
    expect(await tracked.run(['deploy'])).toBe(1);
    expect(tracked.err.join('\n')).toContain('is tracked by git');

    const malformed = harness({
      files: { '/ws/k8s/secrets/portal/.env': `SESSION_SECRET="${SECRET}\n` },
    });
    expect(await malformed.run(['deploy'])).toBe(1);
    expect(malformed.err.join('\n')).toContain('k8s/secrets/portal/.env: Unterminated');
    expect(malformed.err.join('\n')).not.toContain(SECRET);

    const badExample = harness({ files: { '/ws/apps/portal/.env.example': 'NOEQUALS\n' } });
    expect(await badExample.run(['deploy'])).toBe(1);
    expect(badExample.err.join('\n')).toContain('apps/portal/.env.example: Malformed');
  });

  it('applies a Secret for a values file even when nothing is declared, and none without one', async () => {
    const h = harness({
      omit: ['/ws/apps/portal/.env.example', '/ws/k8s/secrets/portal/.env'],
      files: { '/ws/k8s/secrets/orders/.env': 'EXTRA=1\n' },
    });
    expect(await h.run(['deploy'])).toBe(0);
    const secrets = h.calls.filter((c) => c.input?.includes('kind: Secret') === true);
    expect(secrets.map((c) => /name: (\S+-env)/.exec(c.input!)?.[1])).toEqual(['orders-env']);
  });

  it('refuses a stale pre-M122 members.yaml, pointing at setu sync', async () => {
    // A pre-M122 file (no envFrom block) is drift now: the manifest renders it, so deploy
    // refuses to apply it rather than to carry a hand-built manifest into the cluster.
    const h = harness();
    const yaml = h.fs.read('/ws/k8s/members.yaml');
    const old = harness({
      files: { '/ws/k8s/members.yaml': yaml.replace(/ {10}envFrom:\n(?: {12,}.*\n){3}/g, '') },
    });
    expect(await old.run(['deploy'])).toBe(1);
    expect(old.err.join('\n')).toContain(
      'k8s/members.yaml does not match setu.workspace.json; run `setu sync`',
    );
    expect(old.calls.some((c) => c.command === 'docker')).toBe(false);
    expect(old.calls.some((c) => c.command === 'kubectl')).toBe(false);
  });

  it('takes a members.yaml with Windows line ends, which setu sync keeps', async () => {
    const yaml = harness().fs.read('/ws/k8s/members.yaml');
    const h = harness({ files: { '/ws/k8s/members.yaml': yaml.replaceAll('\n', '\r\n') } });
    expect(await h.run(['deploy']), h.err.join('\n')).toBe(0);
  });

  it('refuses a members.yaml edited by hand, pointing at setu sync', async () => {
    const h = harness();
    const yaml = h.fs.read('/ws/k8s/members.yaml');
    const edited = harness({
      files: {
        '/ws/k8s/members.yaml': yaml.replace('image: ws-orders:dev', 'image: ghcr.io/me/orders:7'),
      },
    });
    expect(await edited.run(['deploy'])).toBe(1);
    expect(edited.err.join('\n')).toContain(
      'k8s/members.yaml does not match setu.workspace.json; run `setu sync`',
    );

    const placeholder = harness({ files: { '/ws/k8s/members.yaml': `${yaml}# \${REGION}\n` } });
    expect(await placeholder.run(['deploy'])).toBe(1);
    expect(placeholder.err.join('\n')).toContain(
      'k8s/members.yaml does not match setu.workspace.json; run `setu sync`',
    );

    const missing = harness({ omit: ['/ws/k8s/members.yaml'] });
    expect(await missing.run(['deploy'])).toBe(1);
    expect(missing.err.join('\n')).toContain('k8s/members.yaml is missing');
  });

  it('reports a rollout that does not finish, with the commands to inspect it', async () => {
    const h = harness({
      respond: (c) => (c.args.includes('deployment/orders') ? { code: 1 } : undefined),
    });
    expect(await h.run(['deploy'])).toBe(1);
    const message = h.err.join('\n');
    expect(message).toContain('orders did not finish rolling out within 120s');
    expect(message).toContain('kubectl --context kind-dev -n ws logs deployment/orders');
    expect(
      h.calls.some((c) => c.args.includes('status') && c.args.includes('deployment/portal')),
    ).toBe(false);
  });

  it('reports failed ships and applies, redacting secret values from kubectl output', async () => {
    const ship = harness({ respond: (c) => (c.command === 'kind' ? { code: 1 } : undefined) });
    expect(await ship.run(['deploy'])).toBe(1);
    expect(ship.err.join('\n')).toContain('Shipping orders:abc1234 failed (exit 1).');

    // Overlapping and JSON-escaped forms defeated redaction (audit F3), so a Secret's stderr is
    // never shown at all.
    const apply = harness({
      files: { '/ws/k8s/secrets/portal/.env': `TRUSTED_PROXIES=not\nSESSION_SECRET="${SECRET}"\n` },
      respond: (c) =>
        c.args.includes('--server-side')
          ? {
              code: 1,
              stderr: `invalid "${SECRET}" ${JSON.stringify(SECRET)} ${btoa(SECRET)} not\n`,
            }
          : undefined,
    });
    expect(await apply.run(['deploy'])).toBe(1);
    const message = apply.err.join('\n');
    expect(message).toContain('Applying Secret portal-env (2 key(s)) failed (exit 1).');
    expect(message).toContain("kubectl's message is not shown for a Secret");
    expect(message).not.toContain(SECRET);
    expect(message).not.toContain(btoa(SECRET));
    expect(message).not.toContain('invalid');

    // Any other object's stderr is shown, so the operator can see why.
    const other = harness({
      respond: (c) =>
        c.input?.includes('kind: Namespace') === true
          ? { code: 1, stderr: 'forbidden: namespaces\n' }
          : undefined,
    });
    expect(await other.run(['deploy'])).toBe(1);
    expect(other.err.join('\n')).toContain('forbidden: namespaces');

    for (const failing of ['kind: Namespace', 'kind: Deployment']) {
      const h = harness({
        respond: (c) => (c.input?.includes(failing) === true ? { code: 1 } : undefined),
      });
      expect(await h.run(['deploy']), failing).toBe(1);
    }
  });

  it('reports a missing kubectl and an unset context', async () => {
    const missing = harness({
      respond: (c) => (c.command === 'kubectl' ? { code: 127 } : undefined),
    });
    expect(await missing.run(['deploy'])).toBe(1);
    expect(missing.err.join('\n')).toContain('kubectl is not installed or not on PATH');

    const unset = harness({
      respond: (c) => (c.args[1] === 'current-context' ? { code: 1, stdout: '' } : undefined),
    });
    expect(await unset.run(['deploy'])).toBe(1);
    expect(unset.err.join('\n')).toContain('Pass --context <name>');
  });

  it('rolls a member out through its stamped template, and only when the version changes (F1, N2)', async () => {
    let version = '42';
    const h = harness({
      respond: (c) => (c.args.includes('--server-side') ? { stdout: version } : undefined),
    });
    expect(await h.run(['deploy'])).toBe(0);
    const applied = h.calls.filter((c) => c.input?.includes('kind: Deployment') === true);
    expect(applied[0]?.input).toContain("setu-ts.dev/secret-version: '42'");
    // The stamp took effect, so nothing is patched or restarted.
    expect(h.calls.some((c) => c.args.includes('patch') || c.args.includes('restart'))).toBe(false);
    // A rotation changes the stamp the next apply writes; still no patch.
    version = '43';
    expect(await h.run(['deploy'])).toBe(0);
    const reapplied = h.calls.filter((c) => c.input?.includes('kind: Deployment') === true);
    expect(reapplied.at(-1)?.input).toContain("setu-ts.dev/secret-version: '43'");
    expect(h.calls.some((c) => c.args.includes('patch'))).toBe(false);
  });

  it('patches a template whose version is missing, and converges after a failed run (audit 5, A5-1)', async () => {
    // A template that lost its Secret version — the cluster state decides, never this run's
    // history — is patched to the current Secret version. A members.yaml with no slot is
    // drift now, so the file itself never exercises this path.
    let applyFailed = true;
    let versionLost = true;
    // The lost version stays lost until a patch sets it, as in the cluster.
    let patched = false;
    const h = harness({
      respond: (c) => {
        if (c.args.includes('patch')) patched = true;
        if (c.args.includes('--server-side')) return { stdout: '7' };
        if (applyFailed && c.input?.includes('kind: Deployment') === true)
          return { code: 1, stderr: 'denied\n' };
        if (
          versionLost &&
          !patched &&
          c.args.includes('jsonpath={.spec.template.metadata.annotations}')
        )
          return { stdout: '' };
        return undefined;
      },
    });
    // The members.yaml apply fails after the Secret was rotated: nothing is patched.
    expect(await h.run(['deploy'])).toBe(1);
    expect(h.calls.some((c) => c.args.includes('patch'))).toBe(false);
    // The re-run sees the template lacking the version and patches it — whatever this run saw.
    applyFailed = false;
    expect(await h.run(['deploy'])).toBe(0);
    const patches = h.calls.filter((c) => c.args.includes('patch'));
    expect(patches.map(h.line)).toEqual([
      'kubectl --context kind-dev -n ws patch deployment/portal --type=merge -p {"spec":{"template":{"metadata":{"annotations":{"setu-ts.dev/secret-version":"7"}}}}}',
    ]);
    expect(h.out.join('\n')).toContain(
      'rolled out deployment/portal: the applied pod template did not carry setu-ts.dev/secret-version as k8s/members.yaml sets it',
    );
    versionLost = false;
    // Current now: a third run patches nothing.
    expect(await h.run(['deploy'])).toBe(0);
    expect(h.calls.filter((c) => c.args.includes('patch'))).toHaveLength(1);
  });

  it('patches a stamped member whose applied template lost its version, saying why (A4-1, A5-2)', async () => {
    for (const answer of [
      JSON.stringify({ 'setu-ts.dev/secret-version': '0' }),
      '',
      'not json',
      JSON.stringify(['x']),
    ]) {
      // The applied template's answer holds until the patch rolls it, as in the cluster.
      let patched = false;
      const h = harness({
        respond: (c) => {
          if (c.args.includes('patch')) patched = true;
          return !patched && c.args.includes('jsonpath={.spec.template.metadata.annotations}')
            ? { stdout: answer }
            : undefined;
        },
      });
      expect(await h.run(['deploy']), answer).toBe(0);
      expect(
        h.calls.some((c) => c.args.includes('patch') && c.args.includes('deployment/portal')),
      ).toBe(true);
      expect(h.out.join('\n')).toContain(
        'rolled out deployment/portal: the applied pod template did not carry setu-ts.dev/secret-version as k8s/members.yaml sets it',
      );
      expect(h.out.join('\n')).not.toContain('its Secret changed');
    }
    // Only members with a Secret are read back.
    const ok = harness();
    expect(await ok.run(['deploy'])).toBe(0);
    expect(
      ok.calls
        .filter((c) => c.args.includes('jsonpath={.spec.template.metadata.annotations}'))
        .map((c) => c.args.find((a) => a.startsWith('deployment/'))),
    ).toEqual(['deployment/portal', 'deployment/portal']);
  });

  it('refuses before building a members.yaml slot it cannot fill (audit 6, A6-1)', async () => {
    const yaml = harness().fs.read('/ws/k8s/members.yaml');
    const twice = yaml.replace(
      /^( {8}setu-ts\.dev\/secret-version: ''\n)/gm,
      "$1        setu-ts.dev/secret-version: ''\n",
    );
    const h = harness({ files: { '/ws/k8s/members.yaml': twice } });
    expect(await h.run(['deploy'])).toBe(1);
    expect(h.err.join('\n')).toContain(
      'k8s/members.yaml does not match setu.workspace.json; run `setu sync`',
    );
    expect(h.calls.some((c) => c.command === 'docker' || c.input !== undefined)).toBe(false);
  });

  it('fails closed when the read-back or the patch fails', async () => {
    const read = harness({
      respond: (c) =>
        c.args.includes('jsonpath={.spec.template.metadata.annotations}')
          ? { code: 1, stderr: 'nope\n' }
          : undefined,
    });
    expect(await read.run(['deploy'])).toBe(1);
    expect(read.err.join('\n')).toContain('Reading deployment/portal failed (exit 1).');
    const patch = harness({
      respond: (c) => {
        if (c.args.includes('patch')) return { code: 1, stderr: 'nope\n' };
        if (c.args.includes('jsonpath={.spec.template.metadata.annotations}'))
          return { stdout: '' };
        return undefined;
      },
    });
    expect(await patch.run(['deploy'])).toBe(1);
    expect(patch.err.join('\n')).toContain('Rolling portal out for its Secret failed (exit 1).');
  });

  it('checks a values file against git failing closed (audit F2)', async () => {
    const notRepo = harness({
      respond: (c) =>
        c.args[1] === '--is-inside-work-tree'
          ? {
              code: 128,
              stderr: 'fatal: not a git repository (or any of the parent directories): .git\n',
            }
          : undefined,
    });
    expect(await notRepo.run(['deploy'])).toBe(0);
    expect(notRepo.calls.some((c) => c.args[0] === 'ls-files')).toBe(false);

    // Every git call that is read for its message runs in the C locale.
    const plain = harness();
    expect(await plain.run(['deploy'])).toBe(0);
    for (const call of plain.calls.filter(
      (c) => c.args[0] === 'ls-files' || c.args[1] === '--is-inside-work-tree',
    )) {
      // Inherited GIT_DIR, GIT_INDEX_FILE and the like would aim git at another repository.
      expect(call.unsetPrefixes).toEqual(['GIT_']);
      // Discovery crosses filesystems, so a workspace mounted inside a repository is found (A4-2).
      expect(call.env).toEqual({ LC_ALL: 'C', GIT_DISCOVERY_ACROSS_FILESYSTEM: '1' });
    }

    const noGit = harness({
      respond: (c) => (c.args[1] === '--is-inside-work-tree' ? { code: 127 } : undefined),
    });
    expect(await noGit.run(['deploy', '--tag', 'v1'])).toBe(1);
    expect(noGit.err.join('\n')).toContain('git is not installed or not on PATH');

    // Every other answer fails closed (re-audit N1): a repository git declines to read, an
    // unexpected exit, and `false` from inside a bare repository's directory.
    for (const [answer, message] of [
      [
        { code: 128, stderr: "fatal: detected dubious ownership in repository at '/ws'\n" },
        'git could not inspect this workspace (exit 128: fatal: detected dubious ownership',
      ],
      [
        { code: 129, stderr: 'usage: git rev-parse\n' },
        'git could not inspect this workspace (exit 129',
      ],
      [{ code: 0, stdout: 'false\n' }, 'git does not report a work tree here ("false")'],
      // Stopping at a mount point is not "no repository" (audit 4, A4-2).
      [
        {
          code: 128,
          stderr: 'fatal: not a git repository (or any parent up to mount point /ws)\n',
        },
        'git could not inspect this workspace (exit 128',
      ],
      // GIT_DIR's own failure names that directory, not the parent search (audit 3, L1).
      [
        { code: 128, stderr: "fatal: not a git repository: '/nonexistent'\n" },
        'git could not inspect this workspace (exit 128',
      ],
    ] as const) {
      const h = harness({
        respond: (c) => (c.args[1] === '--is-inside-work-tree' ? answer : undefined),
      });
      expect(await h.run(['deploy']), message).toBe(1);
      expect(h.err.join('\n')).toContain(message);
      expect(h.calls.some((c) => c.command === 'docker')).toBe(false);
    }

    const odd = harness({ respond: (c) => (c.args[0] === 'ls-files' ? { code: 128 } : undefined) });
    expect(await odd.run(['deploy'])).toBe(1);
    expect(odd.err.join('\n')).toContain(
      'git could not say whether k8s/secrets/portal/.env is committed (exit 128)',
    );
  });

  it('prints the whole plan on --dry-run, key names only, and changes nothing', async () => {
    const h = harness();
    expect(await h.run(['deploy', '--dry-run'])).toBe(0);
    // Read-only calls only: git, the context, and the `get`-permission question.
    expect(
      h.calls.every(
        (c) => c.command === 'git' || c.args[0] === 'config' || c.args.includes('can-i'),
      ),
    ).toBe(true);
    const text = h.out.join('\n');
    expect(text).toContain('Dry run: would deploy 2 member(s) to ws on kind-dev');
    expect(text).toContain('would run: kind load docker-image portal:abc1234 --name dev');
    expect(text).toContain('Secret portal-env with TRUSTED_PROXIES, SESSION_SECRET');
    expect(text).toContain('would wait: rollout of deployment/portal (timeout 120s)');
    expect(text).toContain(
      "would roll out: each member whose pod template does not carry its Secret's current version",
    );
    expect(text).not.toContain(SECRET);

    const pushed = harness({
      respond: (c) => (c.args[1] === 'current-context' ? { stdout: 'prod\n' } : undefined),
      files: { '/ws/k8s/secrets/orders/.env': '' },
    });
    expect(await pushed.run(['deploy', '--dry-run', '--registry', 'r.io'])).toBe(0);
    expect(pushed.out.join('\n')).toContain('would run: docker push r.io/orders:abc1234');
    expect(pushed.out.join('\n')).toContain('Secret orders-env with no keys');
  });

  it('refuses invalid deploy options with exit 2', async () => {
    for (const argv of [
      ['deploy', '--timeout', '120'],
      ['deploy', '--timeout', '0s'],
      ['deploy', '--namespace', 'Shop'],
      ['deploy', '--context'],
    ]) {
      const h = harness();
      expect(await h.run(argv), argv.join(' ')).toBe(2);
      expect(h.calls).toEqual([]);
    }
  });

  it('labels with the namespace when the directory name is not a label value', async () => {
    const h = harness({ root: '/my shop' });
    expect(await h.run(['deploy', '--namespace', 'shop'])).toBe(0);
    const members = h.calls.find((c) => c.input?.includes('kind: Deployment') === true)?.input;
    expect(members).toContain('app.kubernetes.io/part-of: shop');

    // And the directory name alone is refused as a namespace, naming --namespace.
    const unnamed = harness({ root: '/my shop' });
    expect(await unnamed.run(['deploy'])).toBe(2);
    expect(unnamed.err.join('\n')).toContain('Pass --namespace <name>');
  });

  it('refuses a members.yaml that does not match the manifest, before building', async () => {
    // The on-disk file is what deploy applies; a hand edit or a stale render must not
    // reach the cluster. The renderer output is compared after the same formatting
    // the writer applies, so a file this CLI wrote never drifts.
    const stale = workspaceK8sFiles(
      manifestOf([
        { name: 'orders', port: 3000 },
        { name: 'portal', port: 3001 },
      ]),
      brokerSpec('redis'),
    ).find((file) => file.path === 'k8s/members.yaml')!.contents;
    const h = harness({
      members: [
        { name: 'orders', port: 3000, deploy: { replicas: 2, resources: { memoryLimit: '2Gi' } } },
        { name: 'portal', port: 3001 },
      ],
      files: { '/ws/k8s/members.yaml': stale },
    });
    expect(await h.run(['deploy', '--dry-run'])).toBe(1);
    expect(h.err.join('\n')).toContain(
      'k8s/members.yaml does not match setu.workspace.json; run `setu sync`',
    );
    expect(h.calls.some((c) => c.command === 'docker')).toBe(false);
    expect(h.calls.some((c) => c.command === 'kubectl')).toBe(false);
  });

  it('deploys when the on-disk members.yaml matches the manifest render', async () => {
    // A freshly regenerated file never drifts: the comparison is after the same
    // formatting the writer applies.
    const h = harness({
      members: [
        { name: 'orders', port: 3000, deploy: { replicas: 2, resources: { cpuRequest: '500m' } } },
        { name: 'portal', port: 3001 },
      ],
    });
    expect(await h.run(['deploy', '--dry-run'])).toBe(0);
    expect(h.out.join('\n')).toContain('Dry run: would deploy 2 member(s)');
  });

  it('accepts Deno YAML after deno fmt changes only scalar quoting', async () => {
    const rendered = harness({ runtime: 'deno' }).fs.read('/ws/k8s/members.yaml');
    const denoFormatted = rendered
      .replace(/: '([^']*)'/g, ': "$1"')
      .replace(/\['([^']*)'\]/g, '["$1"]');
    expect(denoFormatted).not.toBe(rendered);
    const h = harness({ runtime: 'deno', files: { '/ws/k8s/members.yaml': denoFormatted } });
    expect(await h.run(['deploy', '--dry-run']), h.err.join('\n')).toBe(0);
    expect(h.out.join('\n')).toContain('Dry run: would deploy 2 member(s)');
  });

  it('describes an unparseable on-disk Deno members.yaml as the file being compared', async () => {
    const h = harness({ runtime: 'deno', files: { '/ws/k8s/members.yaml': 'broken: [' } });
    expect(await h.run(['deploy', '--dry-run'])).toBe(1);
    const errors = h.err.join('\n');
    expect(errors).toContain('Could not compare the on-disk k8s/members.yaml as written');
    expect(errors).toContain('Prettier could not parse it');
    expect(errors).not.toContain('Left k8s/members.yaml as rendered');
    expect(errors).toContain(
      'k8s/members.yaml does not match setu.workspace.json; run `setu sync`',
    );
    expect(h.calls.some((call) => call.command === 'docker')).toBe(false);
  });

  it('still refuses a semantic Deno members.yaml edit after formatting normalization', async () => {
    const rendered = harness({ runtime: 'deno' }).fs.read('/ws/k8s/members.yaml');
    const edited = rendered
      .replace(/: '([^']*)'/g, ': "$1"')
      .replace(/\['([^']*)'\]/g, '["$1"]')
      .replace('image: ws-orders:dev', 'image: ghcr.io/me/orders:7');
    const h = harness({ runtime: 'deno', files: { '/ws/k8s/members.yaml': edited } });
    expect(await h.run(['deploy', '--dry-run'])).toBe(1);
    expect(h.err.join('\n')).toContain(
      'k8s/members.yaml does not match setu.workspace.json; run `setu sync`',
    );
    expect(h.calls.some((call) => call.command === 'docker')).toBe(false);
  });

  it('warns about an unknown deploy key, once per run', async () => {
    // An unknown key is not a refusal: it is ignored and kept, and said once per
    // run, so a typo that changes nothing is never silent.
    const seeded = harness({
      files: {
        '/ws/setu.workspace.json': JSON.stringify({
          version: 2,
          name: 'ws',
          runtime: 'node',
          basePort: 3000,
          broker: 'redis',
          members: [
            { name: 'orders', port: 3000, deploy: { replias: 2 } },
            { name: 'portal', port: 3001 },
          ],
        }),
      },
    });
    expect(await seeded.run(['deploy', '--dry-run'])).toBe(0);
    expect(seeded.err.join('\n')).toContain(
      'warning: member "orders" has unknown deploy key "replias"; it is ignored and kept in setu.workspace.json until you fix or remove it',
    );
    expect(seeded.err.join('\n').split('warning:').length - 1).toBe(1);
  });

  it('prints its help', async () => {
    const h = harness();
    expect(await h.run(['deploy', '--help'])).toBe(0);
    expect(h.out[0]).toContain('workspace deploy');
  });
});

describe('setu workspace SIGINT (M143d step 08)', () => {
  it('interrupts a build mid-first-build: exit 130, what happened so far, no later step run', async () => {
    const controller = new AbortController();
    const h = harness({
      interrupt: controller.signal,
      // The interrupt reaches docker too, which exits as interrupted.
      respond: (call) => {
        if (call.command !== 'docker') return undefined;
        controller.abort();
        return { code: 130 };
      },
    });
    expect(await h.run(['build', '--tag', 'v1'])).toBe(130);
    expect(h.err.join('\n')).toContain('Interrupted while building; nothing was applied.');
    expect(h.calls.filter((c) => c.command === 'docker')).toHaveLength(1);
    expect(h.calls.filter((c) => c.command === 'kind')).toHaveLength(0);
  });

  it('counts a build that finished before the interrupt was seen', async () => {
    const controller = new AbortController();
    const h = harness({
      interrupt: controller.signal,
      // docker finished orders (exit 0) and the interrupt landed before its result was read.
      respond: (call) => {
        if (call.command === 'docker') controller.abort();
        return undefined;
      },
    });
    expect(await h.run(['build', '--tag', 'v1'])).toBe(130);
    expect(h.err.join('\n')).toContain('Interrupted after building orders; nothing was applied.');
    expect(h.calls.filter((c) => c.command === 'docker')).toHaveLength(1);
  });

  it('reports what it had built when an interruption arrives after the first build', async () => {
    const controller = new AbortController();
    let builds = 0;
    const h = harness({
      interrupt: controller.signal,
      respond: (call) => {
        if (call.command === 'docker') {
          builds += 1;
          // The interrupt reaches the running docker too, which exits as interrupted.
          if (builds === 2) {
            controller.abort();
            return { code: 130 };
          }
        }
        return undefined;
      },
    });
    expect(await h.run(['build', '--tag', 'v1'])).toBe(130);
    expect(h.err.join('\n')).toContain('Interrupted after building orders; nothing was applied.');
    expect(h.calls.filter((c) => c.command === 'docker')).toHaveLength(2);
  });

  it('prints the plan example: "Interrupted after building orders and billing"', async () => {
    const controller = new AbortController();
    let builds = 0;
    const h = harness({
      members: [
        { name: 'orders', port: 3000 },
        { name: 'billing', port: 3001 },
        { name: 'portal', port: 3002 },
      ],
      interrupt: controller.signal,
      respond: (call) => {
        if (call.command === 'docker') {
          builds += 1;
          // The interrupt reaches the running docker too, which exits as interrupted.
          if (builds === 3) {
            controller.abort();
            return { code: 130 };
          }
        }
        return undefined;
      },
    });
    expect(await h.run(['build', '--tag', 'v1'])).toBe(130);
    expect(h.err.join('\n')).toContain(
      'Interrupted after building orders and billing; nothing was applied.',
    );
    expect(h.calls.filter((c) => c.command === 'docker')).toHaveLength(3);
  });

  it("passes the caller's interruption signal to every external command", async () => {
    const controller = new AbortController();
    const h = harness({ interrupt: controller.signal });
    expect(await h.run(['build'])).toBe(0);
    expect(h.calls.length).toBeGreaterThan(0);
    for (const call of h.calls) expect(call.signal).toBe(controller.signal);
  });

  it('interrupts a deploy mid-build: exit 130, nothing applied, no ship or apply calls', async () => {
    const controller = new AbortController();
    const h = harness({
      interrupt: controller.signal,
      respond: (call) => {
        if (call.command !== 'docker') return undefined;
        controller.abort();
        return { code: 130 };
      },
    });
    expect(await h.run(['deploy', '--tag', 'v1'])).toBe(130);
    expect(h.err.join('\n')).toContain('Interrupted while building; nothing was applied.');
    expect(h.calls.some((c) => c.command === 'kind')).toBe(false);
    expect(h.calls.some((c) => c.input?.includes('kind: Secret') === true)).toBe(false);
  });

  // CodeRabbit cr-53b21f86: another deploy rotates a Secret between this run's apply and its
  // rollout; the template check saw this run's own version, so no pod rolled.
  it.each([
    ['the Secret', 'secret/'],
    ['the pod template', 'deployment/'],
  ])('refuses success when %s changed while the deploy ran', async (_what, prefix) => {
    let rolledOut = false;
    const h = harness({
      respond: (call) => {
        if (call.args.includes('rollout')) rolledOut = true;
        if (!rolledOut || !call.args.includes('get')) return undefined;
        if (prefix === 'secret/' && call.args.some((arg) => arg.startsWith('secret/')))
          return { stdout: '2' };
        if (
          prefix === 'deployment/' &&
          call.args.includes('jsonpath={.spec.template.metadata.annotations}')
        )
          return { stdout: JSON.stringify({ 'setu-ts.dev/secret-version': '2' }) };
        return undefined;
      },
    });
    expect(await h.run(['deploy', '--tag', 'v1'])).toBe(1);
    const err = h.err.join('\n');
    if (prefix === 'secret/') {
      expect(err).toContain('Secret portal-env changed while this deploy ran');
      expect(err).toContain('run the same `setu workspace deploy` command again');
    } else {
      // Not a race: a re-run would meet the same rewrite, so the message names the cause.
      expect(err).toContain(
        "deployment/portal's pod template does not carry setu-ts.dev/secret-version: 1 after this deploy set it",
      );
      expect(err).toContain('admission policy or a mutating webhook');
      expect(err).not.toContain('changed while this deploy ran');
    }
    expect(h.out.join('\n')).not.toContain('Deployed ');
  });

  it('names the annotation, not a race, when a patch never takes', async () => {
    // An admission policy strips the annotation: every read shows it missing, patch or not.
    const h = harness({
      respond: (c) =>
        c.args.includes('jsonpath={.spec.template.metadata.annotations}')
          ? { stdout: '' }
          : undefined,
    });
    expect(await h.run(['deploy', '--tag', 'v1'])).toBe(1);
    expect(h.calls.some((c) => c.args.includes('patch'))).toBe(true);
    expect(h.err.join('\n')).toContain('admission policy or a mutating webhook');
    expect(h.err.join('\n')).not.toContain('changed while this deploy ran');
  });

  it('reports success only after reading back every Secret at the version it applied', async () => {
    const h = harness();
    expect(await h.run(['deploy', '--tag', 'v1'])).toBe(0);
    const reads = h.calls.filter((c) => c.args.some((arg) => arg.startsWith('secret/')));
    expect(reads.length).toBeGreaterThan(0);
    expect(h.out.join('\n')).toContain('Deployed ');
  });

  it.each([
    ['the Secret', 'secret/'],
    ['the pod template', 'deployment/'],
  ])('reports a failed read of %s after the rollout', async (_what, prefix) => {
    let rolledOut = false;
    const h = harness({
      respond: (call) => {
        if (call.args.includes('rollout')) rolledOut = true;
        const read =
          call.args.includes('get') &&
          call.args.some((arg) => arg.startsWith(prefix)) &&
          (prefix === 'secret/' ||
            call.args.includes('jsonpath={.spec.template.metadata.annotations}'));
        return rolledOut && read ? { code: 1, stderr: 'forbidden' } : undefined;
      },
    });
    expect(await h.run(['deploy', '--tag', 'v1'])).toBe(1);
    expect(h.out.join('\n')).not.toContain('Deployed ');
    const err = h.err.join('\n');
    // The failed read is reported as one, never as a rotation.
    expect(err).toContain(
      prefix === 'secret/'
        ? 'Reading Secret portal-env failed (exit 1).\nforbidden'
        : 'Reading deployment/portal failed (exit 1).\nforbidden',
    );
    if (prefix === 'secret/') {
      expect(err).toContain('Everything before this read was applied.');
      expect(err).toContain(
        'If kubectl refused it (Forbidden), the deploy identity needs the `get` verb on Secrets in ws',
      );
    } else expect(err).not.toContain('`get` verb');
    expect(err).not.toContain('changed while');
    expect(err).not.toContain('does not carry');
  });

  it.each([
    ['no', 'this kubectl identity cannot `get` Secret portal-env in ws, and'],
    [
      'no - RBAC: clusterrole.rbac.authorization.k8s.io "x" not found',
      'this kubectl identity cannot `get` Secret portal-env in ws (RBAC: clusterrole.rbac.authorization.k8s.io "x" not found), and',
    ],
    ['', 'cannot check access to Secret portal-env in ws'],
  ])(
    'refuses before building when the identity cannot get the member Secret (%j)',
    async (answer, message) => {
      // A fresh harness per flag set: each run's own output is what is asserted.
      for (const flags of [[], ['--dry-run']]) {
        const h = harness({
          respond: (c) =>
            c.args.includes('can-i')
              ? {
                  code: 1,
                  stdout: answer === '' ? '' : `${answer}\n`,
                  stderr: answer === '' ? 'boom' : '',
                }
              : undefined,
        });
        expect(await h.run(['deploy', '--tag', 'v1', ...flags])).toBe(1);
        expect(h.err.join('\n'), flags.join(' ')).toContain(
          `Deploy refused; nothing was built or applied: ${message}`,
        );
        expect(h.calls.some((c) => c.command === 'docker' || c.command === 'kind')).toBe(false);
        expect(h.calls.some((c) => c.input !== undefined)).toBe(false);
      }
    },
  );

  it('interrupts a deploy at the namespace apply: exit 130, the applying line, no Secret applied', async () => {
    const controller = new AbortController();
    const h = harness({
      interrupt: controller.signal,
      respond: (call) => {
        if (call.input?.includes('kind: Namespace') === true) {
          controller.abort();
          return { code: 1 };
        }
        return undefined;
      },
    });
    expect(await h.run(['deploy', '--tag', 'v1'])).toBe(130);
    // The current context was resolved, so the retry line pins it.
    expect(h.err.join('\n')).toContain(
      'Interrupted while applying to context kind-dev; run the same `setu workspace deploy` command again with `--context=kind-dev` and the same options, to finish.',
    );
    expect(h.err.join('\n')).not.toContain('Applying Namespace ws failed');
    expect(h.calls.some((c) => c.input?.includes('kind: Namespace') === true)).toBe(true);
    expect(h.calls.some((c) => c.input?.includes('kind: Secret') === true)).toBe(false);
  });

  it('interrupts a deploy at the members.yaml apply: exit 130, no kubectl failure or rollout read', async () => {
    const controller = new AbortController();
    const h = harness({
      interrupt: controller.signal,
      respond: (call) => {
        if (call.input?.includes('kind: Deployment') === true) {
          controller.abort();
          return { code: 1 };
        }
        return undefined;
      },
    });
    // A context given on the command line is already pinned: the plain line.
    expect(await h.run(['deploy', '--tag', 'v1', '--context', 'kind-dev'])).toBe(130);
    expect(h.err.join('\n')).toContain(
      'Interrupted while applying; run the same `setu workspace deploy` command again, with the same options, to finish.',
    );
    expect(h.err.join('\n')).not.toContain('Applying k8s/members.yaml failed');
    expect(h.calls.some((c) => c.input?.includes('kind: Deployment') === true)).toBe(true);
    expect(
      h.calls.some((c) => c.args.includes('jsonpath={.spec.template.metadata.annotations}')),
    ).toBe(false);
  });

  it("still reports an ordinary build failure as exit 1, with today's message", async () => {
    const controller = new AbortController();
    const h = harness({
      interrupt: controller.signal,
      respond: (call) => (call.command === 'docker' ? { code: 2 } : undefined),
    });
    expect(await h.run(['build', '--tag', 'v1'])).toBe(1);
    expect(h.err.join('\n')).toContain('Building orders failed (exit 2).');
    expect(h.err.join('\n')).not.toContain('Interrupted');
    expect(h.calls.filter((c) => c.command === 'docker')).toHaveLength(1);
  });

  it("still reports an ordinary ship failure as exit 1, with today's message", async () => {
    const controller = new AbortController();
    const h = harness({
      interrupt: controller.signal,
      respond: (call) => (call.command === 'kind' ? { code: 1 } : undefined),
    });
    expect(await h.run(['deploy'])).toBe(1);
    expect(h.err.join('\n')).toContain('Shipping orders:abc1234 failed (exit 1).');
    expect(h.err.join('\n')).not.toContain('Interrupted');
    expect(h.calls.some((c) => c.input?.includes('kind: Secret') === true)).toBe(false);
  });
});
