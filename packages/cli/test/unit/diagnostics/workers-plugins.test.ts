import { describe, expect, it } from 'vitest';
import { runCli } from '../../../src/cli.ts';
import { RUNTIME_RESTRICTIONS } from '../../../src/commands/add.ts';
import { parseConfigAst } from '../../../src/diagnostics/config-ast.ts';
import { workersPluginFindings, WORKERS_LIMITS } from '../../../src/diagnostics/workers-plugins.ts';
import { createFakeFs } from '../../fixtures/fake-fs.ts';

const config = (pkg: string, call: string): string =>
  `import { createApplication } from '@setu-ts/kernel';
import { ${call.slice(0, call.indexOf('('))} } from '@setu-ts/${pkg}';
const options = { store: 'redis' };
export function createApp(env: Record<string, unknown>, waitUntil?: unknown) {
  void waitUntil;
  return createApplication({ plugins: [${call}] });
}
`;

/** Calls that cannot work in a Worker. */
const REFUSED: readonly (readonly [pkg: string, call: string])[] = [
  ['queue-plugin', 'QueuePlugin()'],
  ['queue-plugin', "QueuePlugin({ adapter: 'rabbitmq' })"],
  ['scheduler-plugin', 'SchedulerPlugin({ jobs: [] })'],
  ['realtime-backplane-plugin', "RealtimeBackplanePlugin({ transport: 'redis' })"],
  ['static-plugin', "StaticPlugin({ root: './public' })"],
  ['cache-plugin', "CachePlugin({ store: 'redis' })"],
  ['storage-plugin', "StoragePlugin({ provider: 'local' })"],
  ['storage-plugin', 'StoragePlugin()'],
];

/** Calls that work there, or that the source does not settle. */
const ACCEPTED: readonly (readonly [pkg: string, call: string])[] = [
  ['cache-plugin', 'CachePlugin()'],
  ['cache-plugin', "CachePlugin({ store: 'memory' })"],
  ['cache-plugin', 'CachePlugin(options)'],
  ['storage-plugin', "StoragePlugin({ provider: 's3' })"],
  ['realtime-backplane-plugin', "RealtimeBackplanePlugin({ transport: 'messaging' })"],
  ['queue-plugin', "QueuePlugin({ adapter: 'custom' })"],
  ['auth-plugin', 'AuthPlugin({ jwt: {} })'],
];

const found = async (source: string, workers = true) =>
  workersPluginFindings({ ...(await parseConfigAst(source)), workers });

describe('plugins that cannot work in a Worker', () => {
  it.each(REFUSED)('reports %s: %s', async (pkg, call) => {
    expect(await found(config(pkg, call))).toEqual([
      expect.objectContaining({
        kind: 'plugin-unsupported',
        symbol: WORKERS_LIMITS.get(pkg)!.factory,
        line: 5,
      }),
    ]);
  });

  it.each(ACCEPTED)('leaves %s: %s', async (pkg, call) => {
    expect(await found(config(pkg, call))).toEqual([]);
  });

  it.each(REFUSED)('leaves %s on another runtime: %s', async (pkg, call) => {
    expect(await found(config(pkg, call), false)).toEqual([]);
  });

  it('covers every package setu add refuses on Workers', () => {
    const refused = [...RUNTIME_RESTRICTIONS]
      .filter(([, { runtimes }]) => !runtimes.includes('cloudflare-workers'))
      .map(([pkg]) => pkg);
    expect([...WORKERS_LIMITS.keys()]).toEqual(expect.arrayContaining(refused));
  });

  it('reports the plugin through setu check, and never asks for one that cannot work', async () => {
    const fs = createFakeFs({
      '/p/package.json': JSON.stringify({
        setu: { runtime: 'cloudflare-workers' },
        dependencies: {
          '@setu-ts/kernel': '*',
          '@setu-ts/queue-plugin': '*',
          '@setu-ts/scheduler-plugin': '*',
        },
      }),
      '/p/wrangler.toml': 'name = "p"\nmain = "src/index.ts"\n',
      '/p/src/index.ts': '',
      '/p/setu.config.ts': config('queue-plugin', 'QueuePlugin()'),
    });
    const out: string[] = [];
    await runCli(['check'], {
      fs,
      cwd: '/p',
      now: () => 0,
      log: (line) => out.push(line),
      error: (line) => out.push(line),
    });
    const text = out.join('\n');
    expect(text).toContain('setu.W011: QueuePlugin (line 5) cannot work on Cloudflare Workers');
    expect(text).toContain("Use CloudflarePlugin({ env, queue: { binding: 'JOBS' } })");
    expect(text).not.toContain('SchedulerPlugin');
  });
});
