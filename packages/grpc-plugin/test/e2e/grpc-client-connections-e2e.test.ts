/**
 * The connections of a gRPC client, over real sockets: a private certificate
 * authority and a client certificate, a connection that goes silent, and an
 * instance that refuses calls while another is free.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createSecureServer, createServer, type Http2Server } from 'node:http2';
import { connect, createServer as createTcpServer, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { GrpcClientOptions, GrpcServiceDefinition } from '@setu-ts/common';
import { GrpcClients, type GrpcClientDeps } from '../../src/client/grpc-client.ts';
import { loadConnectNode } from '../../src/client/connect-node-loader.ts';
import { loadConnectModule } from '../../src/transports/connect-loader.ts';
import { ECHO_DESCRIPTOR_BASE64 } from '../fixtures/echo-descriptors.ts';

const describeNode = describe.skipIf(typeof Deno !== 'undefined');
const runtime = await loadConnectModule();
const echo = runtime.getService(
  runtime.reviveDescriptorSet(ECHO_DESCRIPTOR_BASE64),
  'example.EchoService',
) as GrpcServiceDefinition;

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function clients(deps: Partial<GrpcClientDeps> = {}): GrpcClients {
  const all = new GrpcClients({
    runtime,
    loadNode: () => loadConnectNode(),
    discovery: () => undefined,
    telemetry: () => undefined,
    targets: {},
    ...deps,
  });
  cleanups.push(() => all.close());
  return all;
}
const call = (all: GrpcClients, target: string, options?: GrpcClientOptions) =>
  (
    all.client(echo, target, options) as {
      echo(request: { message: string }): Promise<{ response: string }>;
    }
  ).echo({ message: 'x' });

/** Answers every Connect call with an empty message. */
function answering(server: Http2Server): Http2Server {
  server.on('stream', (stream) => {
    stream.respond({ ':status': 200, 'content-type': 'application/proto' });
    stream.end();
  });
  return server;
}
async function listen(server: { listen: Http2Server['listen'] } & object): Promise<number> {
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return ((server as Http2Server).address() as AddressInfo).port;
}

const openssl = (() => {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

describeNode('certificates', () => {
  it.skipIf(!openssl)(
    'calls a server with a private authority, by address, with a client certificate',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'setu-grpc-tls-'));
      cleanups.push(() => rmSync(dir, { recursive: true }));
      const run = (...args: string[]) =>
        execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' });
      const key = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes'];
      run('req', '-x509', ...key, '-keyout', 'ca.key', '-out', 'ca.pem', '-subj', '/CN=test-ca');
      for (const name of ['server', 'client']) {
        run('req', ...key, '-keyout', `${name}.key`, '-out', `${name}.csr`, '-subj', `/CN=${name}`);
        writeFileSync(join(dir, `${name}.ext`), `subjectAltName=DNS:${name}.internal`);
        run(
          ...['x509', '-req', '-in', `${name}.csr`, '-CA', 'ca.pem', '-CAkey', 'ca.key'],
          ...['-CAcreateserial', '-out', `${name}.pem`, '-extfile', `${name}.ext`],
        );
      }
      const read = (name: string) => readFileSync(join(dir, name));
      const server = createSecureServer({
        ca: read('ca.pem'),
        cert: read('server.pem'),
        key: read('server.key'),
        requestCert: true,
        rejectUnauthorized: true,
      });
      server.on('sessionError', () => {});
      const port = await listen(answering(server));
      cleanups.push(() => new Promise((done) => server.close(done)));
      const target = `https://127.0.0.1:${port}`;
      const all = clients();
      const identity = { cert: read('client.pem'), key: read('client.key') };
      const trust = { ca: read('ca.pem').toString(), serverName: 'server.internal' };

      await expect(call(all, target, { tls: { ...trust, ...identity } })).resolves.toBeDefined();
      // Each part is needed.
      await expect(call(all, target)).rejects.toThrow();
      await expect(call(all, target, { tls: trust })).rejects.toThrow();
      await expect(call(all, target, { tls: { ca: trust.ca, ...identity } })).rejects.toThrow();
      expect(all.originCount).toBe(4);
      // The same content written again shares the connection.
      await call(all, target, { tls: { ...trust, ...identity } });
      expect(all.originCount).toBe(4);
    },
  );
});

describeNode('a connection that goes silent', () => {
  it('is replaced after a call without an answer, and a slow server keeps its own', async () => {
    let slow = false;
    const server = createServer();
    server.on('stream', (stream) => {
      if (slow) return;
      stream.respond({ ':status': 200, 'content-type': 'application/proto' });
      stream.end();
    });
    const port = await listen(server);
    cleanups.push(() => server.close());
    // A device between the two: it can stop passing data on without a word.
    const links: { client: Socket; server: Socket; silent: boolean }[] = [];
    const between = createTcpServer((client) => {
      const link = { client, server: connect(port, '127.0.0.1'), silent: false };
      links.push(link);
      for (const [from, to] of [
        [client, link.server],
        [link.server, client],
      ] as const) {
        from.on('data', (data) => link.silent || to.write(data));
        from.on('error', () => {});
        from.on('close', () => to.destroy());
      }
    });
    const target = `http://127.0.0.1:${await listen(between as never)}`;
    cleanups.push(() => {
      for (const link of links) link.client.destroy();
      between.close();
    });
    const all = clients();
    await call(all, target, { timeoutMs: 200 });

    // Slow, but alive: the PING is answered and the connection stays.
    slow = true;
    await expect(call(all, target, { timeoutMs: 200 })).rejects.toThrow();
    await new Promise((done) => setTimeout(done, 3300));
    slow = false;
    await call(all, target, { timeoutMs: 200 });
    expect(links).toHaveLength(1);

    links[0]!.silent = true;
    await expect(call(all, target, { timeoutMs: 200 })).rejects.toThrow();
    await new Promise((done) => setTimeout(done, 3300));
    await call(all, target, { timeoutMs: 1000 });
    expect(links).toHaveLength(2);
  }, 15_000);
});
