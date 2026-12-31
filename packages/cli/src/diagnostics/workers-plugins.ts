/** Plugins that cannot do their work inside a Cloudflare Worker. @module */
import type { ConfigAst } from './config-ast.ts';
import type { Finding } from './diagnose.ts';

/** What a plugin needs that a Worker lacks, and what serves the capability there. */
interface WorkersLimit {
  readonly factory: string;
  /**
   * The backends that cannot work, `undefined` standing for the default. Absent
   * when no form of the plugin works.
   */
  readonly refused?: readonly (string | undefined)[];
  readonly reason: string;
  readonly instead: string;
}

/** Keyed by the packages `setu add` refuses on Workers (`RUNTIME_RESTRICTIONS`). */
export const WORKERS_LIMITS: ReadonlyMap<string, WorkersLimit> = new Map([
  [
    'queue-plugin',
    {
      factory: 'QueuePlugin',
      refused: [undefined, 'memory', 'redis', 'rabbitmq'],
      reason: 'a job is lost with the isolate, and a Worker holds no broker connection',
      instead: "CloudflarePlugin({ env, queue: { binding: 'JOBS' } }) with a `queue` export",
    },
  ],
  [
    'scheduler-plugin',
    {
      factory: 'SchedulerPlugin',
      reason: 'a Worker has no long-lived timer',
      instead: 'WorkersCron with a `scheduled` export and [triggers] crons in wrangler.toml',
    },
  ],
  [
    'realtime-backplane-plugin',
    {
      factory: 'RealtimeBackplanePlugin',
      refused: [undefined, 'memory', 'redis'],
      reason:
        "an isolate's memory reaches no other isolate, and a Worker holds no Redis connection",
      instead: "CloudflarePlugin({ env, durableObject: { binding: 'REALTIME', topic: '…' } })",
    },
  ],
  [
    'static-plugin',
    {
      factory: 'StaticPlugin',
      reason: 'a Worker has no disk',
      instead: '[assets] in wrangler.toml',
    },
  ],
  [
    'cache-plugin',
    {
      factory: 'CachePlugin',
      refused: ['redis'],
      reason: 'a Worker holds no Redis connection',
      instead: "CloudflarePlugin({ env, cache: { binding: 'CACHE_KV' } })",
    },
  ],
  [
    'storage-plugin',
    {
      factory: 'StoragePlugin',
      refused: [undefined, 'memory', 'local'],
      reason: 'files kept in an isolate are lost with it, and a Worker has no disk',
      instead: "CloudflarePlugin({ env, storage: { binding: 'UPLOADS' } })",
    },
  ],
]);

/**
 * Finds the plugins a Workers configuration registers that cannot work there.
 * A call whose backend cannot be read is left alone.
 *
 * @param ast - The parsed `setu.config.ts`
 * @returns One finding per call
 */
export function workersPluginFindings(ast: ConfigAst): readonly Finding[] {
  if (!ast.workers || ast.undecidable !== undefined) return [];
  const findings: Finding[] = [];
  for (const call of ast.factoryCalls) {
    const limit = WORKERS_LIMITS.get(call.pkg);
    if (limit === undefined || call.discarded || limit.factory !== call.factory) continue;
    if (limit.refused !== undefined) {
      if (call.backend.kind === 'opaque') continue;
      const backend = call.backend.kind === 'literal' ? call.backend.value : undefined;
      if (!limit.refused.includes(backend)) continue;
    }
    findings.push({
      kind: 'plugin-unsupported',
      symbol: call.factory,
      line: call.line,
      reason: limit.reason,
      instead: limit.instead,
    });
  }
  return findings;
}
