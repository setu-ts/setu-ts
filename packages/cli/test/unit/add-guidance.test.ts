/**
 * Tests for the guidance `setu add` prints beside a printed registration: the
 * Bigtable emulator endpoint and its readiness note, the DynamoDB readiness
 * note, the Drizzle and Prisma own-module notes, and the Workers rooms note
 * beside the websocket registration.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';

import { createFakeFs, createRecorder } from '../fixtures/fake-fs.ts';
import { runCli } from '../../src/cli.ts';

/** A project scaffolded into a fake filesystem, and a runner for it. */
async function project(runtime: 'node' | 'cloudflare-workers') {
  const fs = createFakeFs();
  const out = createRecorder();
  const err = createRecorder();
  const run = (argv: readonly string[], cwd = '/work/shop') =>
    runCli(argv, {
      fs,
      cwd,
      log: out.sink,
      error: err.sink,
      now: () => 0,
      secret: () => 's'.repeat(64),
      portAvailable: () => Promise.resolve(true),
    });
  expect(
    await run(['new', 'shop', '--template', 'rest', '--runtime', runtime, '--yes'], '/work'),
    err.text(),
  ).toBe(0);
  (out.lines as string[]).length = 0;
  return { fs, out, err, run };
}

describe('setu add database guidance', () => {
  it('prints the Bigtable registration with apiEndpoint, the emulator line and the readiness note', async () => {
    const p = await project('node');
    expect(await p.run(['add', 'database', '--type', 'bigtable']), p.err.text()).toBe(0);
    const text = p.out.text();
    expect(text).toContain(
      "In setu.config.ts: DatabasePlugin({ type: 'bigtable', options: { projectId, instance, apiEndpoint, tables: {} } })",
    );
    expect(text).toContain(
      "Set apiEndpoint from BIGTABLE_EMULATOR_HOST when it is set (127.0.0.1:8086 for cbtemulator); an endpoint turns the SDK's client-side metrics off, so a project on the emulator does not exit after 60 s on a host without Google credentials.",
    );
    expect(text).toContain(
      'With tables: {} empty, /ready has no probe: name readinessEntity or register the first entity.',
    );
    // The notes follow the registration they qualify.
    expect(text.indexOf('Set apiEndpoint from BIGTABLE_EMULATOR_HOST')).toBeGreaterThan(
      text.indexOf("In setu.config.ts: DatabasePlugin({ type: 'bigtable'"),
    );
  });

  it('prints the DynamoDB readiness note beside its registration', async () => {
    const p = await project('node');
    expect(await p.run(['add', 'database', '--type', 'dynamodb']), p.err.text()).toBe(0);
    const text = p.out.text();
    expect(text).toContain(
      "In setu.config.ts: DatabasePlugin({ type: 'dynamodb', options: { region, entities: {} } })",
    );
    expect(text).toContain(
      'With entities: {} empty, /ready has no probe: name readinessEntity or register the first entity.',
    );
    expect(text).not.toContain('BIGTABLE_EMULATOR_HOST');
  });

  it('prints the Drizzle own-module note beside its registration', async () => {
    const p = await project('node');
    expect(await p.run(['add', 'database', '--type', 'drizzle']), p.err.text()).toBe(0);
    const text = p.out.text();
    expect(text).toContain(
      '  Create the database client and drizzleInstance in a module of their own (for example src/database.ts) and import drizzleInstance into setu.config.ts: setu check cannot read a setu.config.ts that imports a database driver or client package, and warns (setu.W001).',
    );
  });

  it('prints the Prisma own-module note beside its registration', async () => {
    const p = await project('node');
    expect(await p.run(['add', 'database', '--type', 'prisma']), p.err.text()).toBe(0);
    const text = p.out.text();
    expect(text).toContain(
      '  Create prismaClient in a module of its own (for example src/database.ts) and import it into setu.config.ts: setu check cannot read a setu.config.ts that imports a database driver or client package, and warns (setu.W001).',
    );
  });

  it('prints neither note for an arm without an empty-collection readiness probe', async () => {
    const p = await project('node');
    expect(await p.run(['add', 'database', '--type', 'mongodb']), p.err.text()).toBe(0);
    const text = p.out.text();
    expect(text).toContain("In setu.config.ts: DatabasePlugin({ type: 'mongodb'");
    expect(text).not.toContain('readinessEntity');
    expect(text).not.toContain('BIGTABLE_EMULATOR_HOST');
    expect(text).not.toContain('/ready has no probe');
    expect(text).not.toContain('module of their own');
    expect(text).not.toContain('module of its own');
  });
});

describe('setu add websocket guidance', () => {
  it('names the Durable Object backplane a Workers room needs', async () => {
    const p = await project('cloudflare-workers');
    expect(await p.run(['add', 'websocket']), p.err.text()).toBe(0);
    expect(p.out.text()).toContain(
      "On Workers, a room needs the realtime backplane: register CloudflarePlugin({ env, durableObject: { binding: 'REALTIME', topic: '<topic>' } }) and export RealtimeBackplaneObject; without it ws.room() throws WebSocketRoomsUnavailableError, while single-socket routes keep working (cloudflare-plugin README, Durable Objects — realtime backplane).",
    );
  });

  it('refuses the static plugin on Workers, naming its static assets, and writes nothing', async () => {
    const p = await project('cloudflare-workers');
    const manifest = p.fs.read('/work/shop/package.json');
    const config = p.fs.read('/work/shop/setu.config.ts');
    expect(await p.run(['add', 'static'])).toBe(1);
    expect(p.err.text()).toContain(
      'Cannot add @setu-ts/static-plugin to a cloudflare-workers project: it reads files from disk',
    );
    expect(p.err.text()).toContain('static assets through [assets] in wrangler.toml');
    expect(p.fs.read('/work/shop/package.json')).toBe(manifest);
    expect(p.fs.read('/work/shop/setu.config.ts')).toBe(config);
  });

  it('prints no Workers rooms note on Node', async () => {
    const p = await project('node');
    expect(await p.run(['add', 'websocket']), p.err.text()).toBe(0);
    expect(p.out.text()).not.toContain('realtime backplane');
    expect(p.out.text()).not.toContain('WebSocketRoomsUnavailableError');
  });
});
