/** What keeps a workspace's own files true: ports, the drift check, and one database per member. */
import { describe, expect, it } from 'vitest';

import { createWorkspace } from '../fixtures/workspace-run.ts';

const MANIFEST = '/w/ws/setu.workspace.json';
const COMPOSE = '/w/ws/docker/compose.yaml';

describe('two members on one port', () => {
  it('are named by check, sync and generate app, which still run', async () => {
    const { run, edit } = await createWorkspace([]);
    await run(['generate', 'app', 'billing', '--template', 'rest']);
    await edit(MANIFEST, (text) => text.replace('"port": 3001', '"port": 3000'));
    const line =
      "warning: billing's port is 3000, the same as orders's port: they cannot run at the same time.";
    for (const args of [['check'], ['sync'], ['generate', 'app', 'stock']]) {
      const result = await run(args);
      expect([args[0], result.code]).toEqual([args[0], 0]);
      expect(result.err.split(line)).toHaveLength(2);
    }
  });

  it('says nothing while every port is its own', async () => {
    const { run } = await createWorkspace([]);
    expect((await run(['check'])).err).not.toContain('cannot run at the same time');
  });
});

describe('setu sync --check', () => {
  it('exits 0 on a new workspace, and writes nothing', async () => {
    const { fs, run } = await createWorkspace(['--broker', 'redis']);
    const before = fs.read(COMPOSE);
    const result = await run(['sync', '--check']);
    expect(result.err).not.toContain('out of date');
    expect(result.code).toBe(0);
    expect(fs.read(COMPOSE)).toBe(before);
  });

  it('exits 1 when a root file differs, leaves it, and passes again after sync', async () => {
    const { fs, run, edit } = await createWorkspace(['--broker', 'redis']);
    const changed = await edit(COMPOSE, (text) => `${text}# local change\n`);
    const drift = await run(['sync', '--check']);
    expect(drift.code).toBe(1);
    expect(drift.out).toContain(`would update ${COMPOSE}`);
    expect(drift.err).toContain('Run setu sync and commit the result.');
    expect(fs.read(COMPOSE)).toBe(changed);
    // A dry run is a preview, so the same drift is no failure there.
    expect((await run(['sync', '--dry-run'])).code).toBe(0);
    expect((await run(['sync'])).code).toBe(0);
    expect((await run(['sync', '--check'])).code).toBe(0);
  });

  it('exits 1 when a member barrel differs, from inside the member too', async () => {
    const { run, edit } = await createWorkspace([]);
    await edit('/w/ws/apps/orders/src/controllers/index.ts', () => 'export const X = 1;\n');
    expect((await run(['sync', '--check', '--dir', 'apps/orders'])).code).toBe(1);
    expect((await run(['sync', '--check'])).code).toBe(1);
  });

  it('does not count a Dockerfile the developer edited', async () => {
    const { run, edit } = await createWorkspace([]);
    await edit('/w/ws/docker/Dockerfile', (text) => `${text}# ours\n`);
    expect((await run(['sync', '--check'])).code).toBe(0);
  });
});

describe('the database of a workspace member', () => {
  const add = ['add', 'database', '--type', 'drizzle', '--dir', 'apps/orders'];

  it('runs beside the member in the workspace stack, and stays after a sync', async () => {
    const { fs, run } = await createWorkspace(['--broker', 'redis']);
    expect((await run(add)).code).toBe(0);
    const compose = fs.read(COMPOSE);
    expect(compose).toContain(
      "DATABASE_URL: 'postgresql://postgres:postgres@orders-postgres:5432/app'",
    );
    expect(compose).toContain('      orders-postgres:\n        condition: service_healthy');
    expect(compose).toContain('  orders-postgres:\n    image: postgres:16-alpine');
    expect(JSON.parse(fs.read(MANIFEST)).members[0].postgres).toBe(true);
    // The member's own address, used outside containers, stays.
    expect(fs.read('/w/ws/apps/orders/.env')).toContain('@127.0.0.1:5432/app');
    expect((await run(['sync'])).code).toBe(0);
    expect(fs.read(COMPOSE)).toBe(compose);
    expect((await run(add)).code).toBe(0);
    expect(fs.read(COMPOSE)).toBe(compose);
  });

  it('is left out for SQLite and for an address the developer chose', async () => {
    const sqlite = await createWorkspace([]);
    await sqlite.run([...add, '--dialect', 'sqlite']);
    expect(sqlite.fs.read(COMPOSE)).not.toContain('orders-postgres');
    const own = await createWorkspace([]);
    await own.edit(
      '/w/ws/apps/orders/.env',
      (text) => `${text}DATABASE_URL=postgresql://db.example.test/orders\n`,
    );
    expect((await own.run(add)).code).toBe(0);
    expect(own.fs.read(COMPOSE)).not.toContain('orders-postgres');
  });

  it('is left out when a dotenv file loaded earlier names another address', async () => {
    const { fs, run, edit } = await createWorkspace([]);
    await edit('/w/ws/apps/orders/setu.config.ts', (text) =>
      text.replace("envFilePath: '.env'", "envFilePath: ['.env.shared', '.env']"),
    );
    await fs.writeFile(
      '/w/ws/apps/orders/.env.shared',
      new TextEncoder().encode('DATABASE_URL=postgresql://db.example.test/orders\n'),
    );
    const added = await run(add);
    expect(added.code).toBe(0);
    expect(added.out).toContain('DATABASE_URL comes from .env.shared');
    expect(fs.read('/w/ws/apps/orders/setu.config.ts')).toContain('.env.shared');
    expect(fs.read(COMPOSE)).not.toContain('orders-postgres');
  });

  it('needs no advice when .env itself names the other address', async () => {
    const { fs, run, edit } = await createWorkspace([]);
    await edit('/w/ws/apps/orders/setu.config.ts', (text) =>
      text.replace("envFilePath: '.env'", "envFilePath: ['.env', '.env.local']"),
    );
    await edit(
      '/w/ws/apps/orders/.env',
      (text) => `${text}DATABASE_URL=postgresql://db.example.test/orders\n`,
    );
    const added = await run(add);
    expect(added.code).toBe(0);
    expect(added.out).not.toContain('DATABASE_URL comes from');
    expect(fs.read(COMPOSE)).not.toContain('orders-postgres');
  });

  it('and a member cannot share a name, whichever comes first', async () => {
    const { fs, run } = await createWorkspace([]);
    await run(add);
    const second = await run(['generate', 'app', 'orders-postgres']);
    expect(second.code).toBe(1);
    expect(second.err).toContain('The database of orders runs as the Compose service');
    const other = await createWorkspace([]);
    await other.run(['generate', 'app', 'orders-postgres']);
    const before = other.fs.read(MANIFEST);
    const refused = await other.run(add);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain('"orders-postgres", which is already a member\'s name');
    expect(other.fs.read(MANIFEST)).toBe(before);
    expect(fs.has('/w/ws/apps/orders-postgres/package.json')).toBe(false);
  });
});

describe('service discovery in a member that has none', () => {
  it('prints the call that reads the list the CLI keeps', async () => {
    const { run } = await createWorkspace([]);
    const { code, out } = await run(['add', 'service-discovery', '--dir', 'apps/orders']);
    expect(code).toBe(0);
    expect(out).toContain('Register ServiceDiscoveryPlugin(discoveryOptions()) in setu.config.ts.');
    expect(out).toContain("Import discoveryOptions from './src/discovery/services.ts' for it.");
  });

  it('is what the workspace README tells to run', async () => {
    const { fs } = await createWorkspace([]);
    expect(fs.read('/w/ws/README.md')).toContain('add service-discovery --dir apps/<name>');
  });
});

describe('a command the project refuses, whatever its wording', () => {
  it.each([
    [['generate', 'module', 'x']],
    [['build']],
    [['add', 'cache']],
    [['workspace', 'rpc', 'nosuch', 'grpc']],
    [['generate', 'app', 'stock', '--depends-on', 'nosuch']],
    [['generate', 'app', 'stock', '--runtime', 'deno']],
    [['devtool', 'enable']],
    [['generate', 'module', 'x', '--page', '--dir', 'apps/orders']],
  ])('%j exits 1', async (args) => {
    const { run } = await createWorkspace([]);
    expect((await run(args)).code).toBe(1);
  });

  it.each([
    [['generate', 'nosuch', 'x']],
    [['generate', 'module']],
    [['build', '--nosuch']],
    [['workspace', 'nosuch']],
    [['generate', 'app', 'stock', '--port', 'x']],
    [['generate', 'app', 'stock', '--runtime', 'nosuch']],
  ])('%j is wrong in every project and exits 2', async (args) => {
    const { run } = await createWorkspace([]);
    expect((await run(args)).code).toBe(2);
  });
});
