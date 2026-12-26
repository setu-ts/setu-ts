import { runCli } from '../../src/cli.ts';
import { createFakeFs } from './fake-fs.ts';

/**
 * Renders every scaffold and `setu add` output of the default Redis client (`ioredis`).
 *
 * `redis-develop-outputs.json` holds this function's result, so a change made for `node-redis`
 * cannot move the default output unseen. After a deliberate change, write the new result over that
 * file (`JSON.stringify(await redisDefaultOutputs(), null, 2)`) and review its diff.
 */
export async function redisDefaultOutputs(): Promise<Record<string, string>> {
  const outputs: Record<string, string> = {};
  for (const runtime of ['deno', 'node', 'bun']) {
    for (const flags of [
      ['--broker', 'redis'],
      ['--queue', 'redis'],
      ['--workspace', '--broker', 'redis'],
    ]) {
      const fs = createFakeFs();
      const run = (args: readonly string[]) =>
        runCli(args, {
          fs,
          cwd: '/work',
          now: () => 0,
          log: () => {},
          error: (line) => {
            throw new Error(line);
          },
        });
      const workspace = flags.includes('--workspace');
      await run([
        'new',
        'app',
        '--runtime',
        runtime,
        ...flags,
        ...(workspace ? [] : ['--template', 'microservice']),
      ]);
      if (workspace)
        await run(['generate', 'app', 'svc', '--template', 'microservice', '--dir', '/work/app']);
      const prefix = `${runtime}/${flags[0]}`;
      for (const path of new Set(fs.projectWrites)) outputs[`${prefix}${path}`] = fs.read(path);
    }
    for (const [plugin, flag] of [
      ['messaging', '--broker'],
      ['queue', '--queue'],
    ]) {
      const fs = createFakeFs();
      const run = (args: readonly string[]) =>
        runCli(args, {
          fs,
          cwd: '/work',
          now: () => 0,
          log: () => {},
          error: (line) => {
            throw new Error(line);
          },
        });
      await run(['new', 'app', '--runtime', runtime, '--template', 'rest']);
      await run(['add', plugin!, flag!, 'redis', '--dir', '/work/app']);
      for (const path of new Set(fs.projectWrites))
        outputs[`${runtime}/add-${plugin}${path}`] = fs.read(path);
    }
  }
  return outputs;
}
