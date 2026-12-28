import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { connect, createServer as createTcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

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
} as const;
const kinds = ['keys', 'discovery', 'grants', 'probe', 'token'] as const;
const modes = ['reset', 'early'] as const;

interface ProviderCase {
  readonly firstHit: ReturnType<typeof Promise.withResolvers<void>>;
  readonly endpoint: string;
  readonly reply: object;
  hits: number;
}

const cases = new Map<string, ProviderCase>();
let providerUrl: string;
let port: number;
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

async function resetFirstRequest(path: string, authorization: string, firstHit: Promise<void>) {
  const socket = connect(port, host);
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
    const bundle = spawnSync(wrangler, ['deploy', '--dry-run', '--outdir', directory], {
      cwd: fixture,
      encoding: 'utf8',
      timeout: 18_000,
      env: {
        ...process.env,
        WRANGLER_LOG_PATH: join(directory, 'wrangler.log'),
        WRANGLER_SEND_METRICS: 'false',
      },
    });
    if (bundle.status !== 0)
      throw new Error(
        `wrangler bundle failed: ${bundle.error ?? ''}\n${bundle.stdout}\n${bundle.stderr}`,
      );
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
    (name = "fixture", worker = (
      modules = [(name = "index.js", esModule = embed "index.js")],
      compatibilityDate = "2026-12-07",
      compatibilityFlags = ["nodejs_compat"],
      globalOutbound = "net",
      bindings = [(name = "PROVIDER", text = "${providerUrl}")]
    )),
    (name = "net", network = (allow = ["public", "private", "local"]))
  ],
  sockets = [(name = "http", address = "${host}:${port}", http = (), service = "fixture")]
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
  }, 25_000);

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
      'serves a later request after a request ended early (%s)',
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
        if (mode === 'reset') {
          await resetFirstRequest(path, bearer, current.firstHit.promise);
        } else {
          const early = await request('?early');
          expect(early.status).toBe(202);
          expect(await early.text()).toBe('ended early');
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
});
