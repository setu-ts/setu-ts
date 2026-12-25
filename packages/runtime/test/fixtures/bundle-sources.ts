/**
 * Runs a fixture server from the workspace sources in a child process, for the
 * runtimes a Vitest file does not run on itself.
 *
 * @module
 */
import { spawnSync } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../../../../', import.meta.url));

/**
 * Bundles one fixture entry with `@setu-ts/*` taken from each package's `src`.
 *
 * @param entry - The fixture source file
 * @param outfile - Where the bundled module is written
 * @returns The build result
 */
export function bundleWithSources(entry: string, outfile: string): Promise<unknown> {
  return mkdir(resolve(root, '.tmp/runtime-edge-server'), { recursive: true }).then(() =>
    build({
      entryPoints: [entry],
      outfile,
      bundle: true,
      platform: 'node',
      format: 'esm',
      logLevel: 'silent',
      tsconfig: resolve(root, 'tsconfig.check.json'),
      plugins: [
        {
          name: 'source-workspace',
          setup(builder) {
            builder.onResolve({ filter: /^[^./]/ }, async (args) => {
              if (args.pluginData === 'resolve-external') return undefined;
              // The tsconfig's `paths` lead to each package's source.
              if (args.path.startsWith('@setu-ts/')) return undefined;
              if (args.path.startsWith('node:')) return { path: args.path, external: true };
              const dependency = await builder.resolve(args.path, {
                resolveDir: args.resolveDir,
                kind: args.kind,
                pluginData: 'resolve-external',
              });
              // An optional peer that is not installed stays a bare import; the
              // runtime's guarded loader reports it if it is ever reached.
              if (dependency.errors.length > 0) return { path: args.path, external: true };
              return { path: dependency.path, external: true };
            });
          },
        },
      ],
    }),
  );
}

/** Whether a binary runs here. */
export function installed(binary: string): boolean {
  return spawnSync(binary, ['--version'], { encoding: 'utf8' }).status === 0;
}
