import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { connect, createServer as createTcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { projectFiles, resolveHost } from '../../../cli/src/templates/project-files.ts';
import { REST_TEMPLATE } from '../../../cli/src/templates/rest.ts';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = join(here, 'fixtures', 'workerd-shared-calls');
const wrangler = join(here, '..', '..', 'node_modules', '.bin', 'wrangler');
const hasWrangler =
  spawnSync(wrangler, ['--version'], { encoding: 'utf8', timeout: 5000 }).status === 0;
const skip = !hasWrangler && process.env['CI'] !== 'true';
const host = '127.0.0.1';
const endpoints = {
  keys: 'jwks',
  discovery: '.well-known/openid-configuration',
  grants: 'grants',
  probe: 'health',
  token: 'token',
  tenant: 'tenants',
} as const;
const kinds = ['keys', 'discovery', 'grants', 'probe', 'token', 'tenant'] as const;
const modes = ['first', 'second'] as const;
/** Whole Worker entries, each with a startup that calls the provider. */
const entries = ['generated', 'example'] as const;
const root = join(here, '..', '..', '..', '..');

interface ProviderCase {
  readonly firstHit: ReturnType<typeof Promise.withResolvers<void>>;
  readonly endpoint: string;
  readonly reply: object;
  hits: number;
  /** When set, the first reply is sent once this settles instead of never. */
  readonly release?: Promise<void>;
}

const cases = new Map<string, ProviderCase>();
let providerUrl: string;
let port: number;
const entryPorts = new Map<string, number>();
let workerd: ChildProcess | undefined;
let stopped: Promise<unknown> | undefined;
let directory: string | undefined;
let output = '';

const provider = createServer((request, response) => {
  const [, kind, mode, ...operation] = (request.url ?? '').split('/');
  const current = cases.get(`/${kind}/${mode}`);
  if (current !== undefined && operation[0] === 'reached') {
    void current.firstHit.promise.then(() => response.writeHead(204).end());
    return;
  }
  if (current === undefined || current.endpoint !== operation.join('/')) {
    response.writeHead(404).end();
    return;
  }
  request.resume();
  if (++current.hits === 1) {
    current.firstHit.resolve();
    // Hold the first provider reply open.
    void current.release?.then(() => response.writeHead(200).end('{}'));
    return;
  }
  response
    .writeHead(200, { 'Content-Type': 'application/json' })
    .end(JSON.stringify(current.reply));
});

async function listen(server: ReturnType<typeof createTcpServer>): Promise<number> {
  const listening = once(server, 'listening');
  server.listen(0, host);
  await listening;
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no TCP address');
  return address.port;
}

async function freePort(): Promise<number> {
  const server = createTcpServer();
  const available = await listen(server);
  const closed = once(server, 'close');
  server.close();
  await closed;
  return available;
}

async function issuerCredential(issuer: string) {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ]);
  const key = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const claims = { iss: issuer, aud: 'api', sub: 'u1', iat: now, exp: now + 3600 };
  const signingInput = `${encode({ alg: 'ES256', kid: 'test-key' })}.${encode(claims)}`;
  const signature = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    pair.privateKey,
    Buffer.from(signingInput),
  );
  return {
    jwk: { ...key, kid: 'test-key', use: 'sig', alg: 'ES256' },
    bearer: `Bearer ${signingInput}.${Buffer.from(signature).toString('base64url')}`,
  };
}

/** Bundles one Worker folder into `<directory>/<name>/index.js`. */
function bundle(cwd: string, outdir: string): void {
  const result = spawnSync(wrangler, ['deploy', '--dry-run', '--outdir', outdir], {
    cwd,
    encoding: 'utf8',
    timeout: 18_000,
    env: {
      ...process.env,
      WRANGLER_LOG_PATH: join(outdir, 'wrangler.log'),
      WRANGLER_SEND_METRICS: 'false',
    },
  });
  if (result.status !== 0)
    throw new Error(
      `wrangler bundle failed: ${result.error ?? ''}\n${result.stdout}\n${result.stderr}`,
    );
}

/** Writes a Worker entry beside an application whose startup calls the provider. */
async function writeEntry(name: (typeof entries)[number], folder: string): Promise<void> {
  await mkdir(join(folder, 'src'), { recursive: true });
  if (name === 'generated') {
    const files = projectFiles(
      'proj',
      'cloudflare-workers',
      resolveHost(REST_TEMPLATE, 'cloudflare-workers'),
    );
    const entry = files.find((file) => file.path === 'src/index.ts');
    if (entry === undefined) throw new Error('the template has no Worker entry');
    await writeFile(join(folder, 'src', 'index.ts'), entry.contents);
  } else {
    const example = join(root, 'apps', 'cloudflare');
    await cp(join(example, 'worker.ts'), join(folder, 'index.ts'));
    await cp(join(example, 'src', 'worker-handler.ts'), join(folder, 'src', 'worker-handler.ts'));
  }
  await writeFile(
    join(folder, 'setu.config.ts'),
    `export function createApp(env) {
  return {
    start: async () => { await (await fetch(env.PROVIDER + '/${name}/startup/boot')).text(); },
    stop: () => Promise.resolve(),
    fetch: () => Promise.resolve(new Response('ok')),
  };
}
`,
  );
  await writeFile(
    join(folder, 'wrangler.toml'),
    `name = "${name}"
main = "${name === 'generated' ? 'src/index.ts' : 'index.ts'}"
compatibility_date = "2026-12-07"
compatibility_flags = ["nodejs_compat"]

[alias]
"@setu-ts/common" = "${join(root, 'packages/common/src/index.ts')}"
"@setu-ts/common/body-stream" = "${join(root, 'packages/common/src/body-stream.ts')}"
"@setu-ts/common/response-cache" = "${join(root, 'packages/common/src/http/response-cache/index.ts')}"
"@setu-ts/common/retry-delay" = "${join(root, 'packages/common/src/services/retry-delay.ts')}"
"@setu-ts/common/trace-headers" = "${join(root, 'packages/common/src/trace-headers.ts')}"
"@setu-ts/cloudflare-plugin" = "${join(root, 'packages/cloudflare-plugin/src/index.ts')}"
`,
  );
}

async function openingRequest(
  path: string,
  authorization: string,
  firstHit: Promise<void>,
  target = port,
) {
  const socket = connect(target, host);
  try {
    await once(socket, 'connect');
    socket.write(
      `GET ${path} HTTP/1.1\r\nHost: ${host}\r\nAuthorization: ${authorization}\r\nConnection: close\r\n\r\n`,
    );
    await Promise.race([
      firstHit,
      once(socket, 'close', { signal: AbortSignal.timeout(2500) }).then(() => {
        throw new Error('connection closed before the provider received the request');
      }),
    ]);
    const closed = once(socket, 'close');
    socket.resetAndDestroy();
    await closed;
  } finally {
    socket.destroy();
  }
}

describe.skipIf(skip)('request-bound calls on workerd', () => {
  beforeAll(async () => {
    providerUrl = `http://${host}:${await listen(provider)}`;
    port = await freePort();
    directory = await mkdtemp(join(tmpdir(), 'workerd-shared-calls-'));
    bundle(fixture, directory);
    for (const name of entries) {
      await writeEntry(name, join(directory, `${name}-source`));
      bundle(join(directory, `${name}-source`), join(directory, name));
      entryPorts.set(name, await freePort());
    }
    const worker = (name: string, script: string) => `(name = "${name}", worker = (
      modules = [(name = "index.js", esModule = embed "${script}")],
      compatibilityDate = "2026-12-07",
      compatibilityFlags = ["nodejs_compat"],
      globalOutbound = "net",
      bindings = [(name = "PROVIDER", text = "${providerUrl}")]
    )),`;
    const socket = (name: string, at: number) =>
      `(name = "${name}", address = "${host}:${at}", http = (), service = "${name}"),`;
    const requireHere = createRequire(import.meta.url);
    const requireFromWrangler = createRequire(requireHere.resolve('wrangler/package.json'));
    const binary = join(
      dirname(requireFromWrangler.resolve('workerd/package.json')),
      'bin',
      'workerd',
    );
    const config = join(directory, 'local.capnp');
    await writeFile(
      config,
      `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
    ${worker('fixture', 'index.js')}
    ${entries.map((name) => worker(name, `${name}/index.js`)).join('\n    ')}
    (name = "net", network = (allow = ["public", "private", "local"]))
  ],
  sockets = [
    ${socket('fixture', port)}
    ${entries.map((name) => socket(name, entryPorts.get(name)!)).join('\n    ')}
  ]
);
`,
    );
    workerd = spawn(binary, ['serve', config], {
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    stopped = new Promise<void>((resolve) => workerd?.once('close', () => resolve()));
    workerd.on('error', (error) => {
      output += String(error);
    });
    workerd.stdout?.on('data', (chunk: Buffer) => {
      output += chunk.toString();
    });
    workerd.stderr?.on('data', (chunk: Buffer) => {
      output += chunk.toString();
    });

    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && workerd.exitCode === null) {
      const ready = await fetch(`http://${host}:${port}/ready`, {
        signal: AbortSignal.timeout(250),
      }).catch(() => undefined);
      if ((await ready?.text()) === 'ok') return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`workerd did not start:\n${output}`);
  }, 60_000);

  afterAll(async () => {
    if (workerd?.pid !== undefined) {
      try {
        process.kill(-workerd.pid, 'SIGTERM');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    }
    provider.closeAllConnections();
    await new Promise<void>((resolve) => provider.close(() => resolve()));
    await stopped;
    if (directory !== undefined) await rm(directory, { recursive: true, force: true });
  });

  describe.each(kinds)('%s', (kind) => {
    it.each(modes)(
      'serves a later request in case %s',
      async (mode) => {
        const path = `/${kind}/${mode}`;
        const issuer = providerUrl + path;
        const { jwk, bearer } = await issuerCredential(issuer);
        const replies = {
          keys: { keys: [jwk] },
          discovery: { issuer, jwks_uri: `${issuer}/jwks` },
          grants: {},
          probe: {},
          token: { access_token: 'test-token', expires_in: 3600 },
          tenant: {},
        };
        const current: ProviderCase = {
          endpoint: endpoints[kind],
          reply: replies[kind],
          hits: 0,
          firstHit: Promise.withResolvers<void>(),
        };
        cases.set(path, current);
        const request = (query = '') =>
          fetch(`http://${host}:${port}${path}${query}`, {
            headers: { authorization: bearer },
            signal: AbortSignal.timeout(2500),
          });
        if (mode === 'first') {
          await openingRequest(path, bearer, current.firstHit.promise);
        } else {
          const answered = await request('?answer');
          expect(answered.status).toBe(202);
          expect(await answered.text()).toBe('answered');
        }
        expect(current.hits).toBe(1);

        const response = await request();
        expect(response.status, output).toBe(200);
        expect(await response.text()).toBe('ok');
        expect(current.hits).toBe(2);
      },
      6000,
    );
  });

  it.each(entries)(
    'serves requests from the startup an earlier request began (%s entry)',
    async (name) => {
      const release = Promise.withResolvers<void>();
      const current: ProviderCase = {
        endpoint: 'boot',
        reply: {},
        hits: 0,
        firstHit: Promise.withResolvers<void>(),
        release: release.promise,
      };
      cases.set(`/${name}/startup`, current);
      const target = entryPorts.get(name)!;
      const request = () =>
        fetch(`http://${host}:${target}/`, { signal: AbortSignal.timeout(2500) });
      await openingRequest('/', '', current.firstHit.promise, target);

      const waiting = request();
      // Time for the request to arrive, so it waits for the startup.
      await delay(200);
      release.resolve();
      const served = await waiting;
      expect(served.status, output).toBe(200);
      expect(await served.text()).toBe('ok');
      expect((await request()).status).toBe(200);
      expect(current.hits).toBe(1);
    },
    8000,
  );
});
