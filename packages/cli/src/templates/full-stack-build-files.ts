/**
 * The frontend build files and manifest contributions of the `full-stack`
 * template.
 *
 * The React Router build runs on the Node/npm toolchain (Vite). Vite is an
 * application-level, build-time `devDependency`, never imported by a plugin and
 * never part of a published package's dependency graph. It is emitted into the
 * scaffolded project and stops there.
 *
 * @module
 */

import { runtimeEnvRead, withNullishEnvReads } from './env-fallback.ts';
import {
  firstSignalLines,
  flushWaitLine,
  NODE_FLUSH_BLOCK,
  stopRequestedLine,
  withoutFlushWait,
} from './entry-flush.ts';
import type { TargetRuntime } from '../constants.ts';
import type { EntryPort } from './project-files.ts';
import type { GeneratedFile } from '../utils/file-writer.ts';
import { escapeTerminalControls } from '../utils/names.ts';
import { TAILWIND_RANGE } from './ui-tokens.ts';
import { NPM_TOOLING_DEV_DEPENDENCIES } from './npm-tooling.ts';

/**
 * React Router major the emitted project is written against.
 *
 * Pinned to 8 because that is what the SSR plugin loads: it does
 * `await import('react-router')` to get `createRequestHandler`, and hands
 * it the server build this project's toolchain produced. A project built
 * against 7 would compile, install, and then hand a v7 build to a v8 runtime.
 */
const REACT_ROUTER_RANGE = '^8.0.0';

const reactRouterConfig = `import type { Config } from '@react-router/dev/config';

/**
 * React Router build configuration.
 *
 * \`ssr: true\` is what makes this a server-rendered app: the build emits
 * \`build/server/index.js\`, which \`setu.config.ts\` hands to the SSR plugin as
 * its \`serverBuildPath\`. Changing the output directory means changing that
 * option too.
 */
export default {
  appDirectory: 'app',
  ssr: true,
} satisfies Config;
`;

/**
 * The refusal a `SETU_SOURCE_MAPS` value the switch does not understand earns.
 * `setu build` prints it, and the generated `vite.config.ts` throws the same
 * words (its value JSON-escaped, the CLI's terminal-escaped), so a mistyped
 * value fails either build instead of silently shipping server maps.
 *
 * @param value - The raw environment value
 * @returns The full error message, value included
 */
export function sourceMapsRefusal(value: string): string {
  return `SETU_SOURCE_MAPS accepts only 'off' (or no value); got '${escapeTerminalControls(value)}'.`;
}

/** The plugin of `vite.config.ts` that writes compressed copies of the client files. */
const COMPRESS_CLIENT_FILES = `/**
 * Writes a \`.br\` and a \`.gz\` copy beside each text file of the client build. The
 * server sends the copy a browser accepts; it compresses nothing per request.
 */
function compressClientFiles(): Plugin {
  return {
    name: 'compress-client-files',
    apply: 'build',
    buildApp: {
      // After React Router has moved its last file into the client build.
      order: 'post',
      handler: (builder) => {
        const outDir = builder.environments.client?.config.build.outDir;
        if (outDir === undefined) return Promise.resolve();
        const files = readdirSync(resolve(builder.config.root, outDir), {
          recursive: true,
          withFileTypes: true,
        });
        for (const file of files) {
          if (
            !file.isFile() ||
            !/\\.(?:m?js|css|html|json|svg|txt|xml|webmanifest|wasm)$/.test(file.name)
          )
            continue;
          const path = join(file.parentPath, file.name);
          const contents = readFileSync(path);
          if (contents.length < 1024) continue;
          for (const [suffix, compress] of [
            ['.br', brotliCompressSync],
            ['.gz', gzipSync],
          ] as const) {
            const copy = compress(contents);
            // A copy that came from \`public/\` stays as it is.
            if (copy.length < contents.length && !existsSync(path + suffix)) {
              writeFileSync(path + suffix, copy);
            }
          }
        }
        return Promise.resolve();
      },
    },
  };
}

`;

/** The packages the copied components import, which Vite otherwise finds only on the first page. */
const OPTIMIZE_DEPS = `  // Imported only by components: without this the development server finds them
  // during the first page load and reloads it.
  optimizeDeps: { include: ['class-variance-authority', 'cn', 'radix-ui'] },
`;

/**
 * Renders `vite.config.ts` for a given set of framework packages.
 *
 * The externals list is derived from the packages the template declares rather
 * than written out again, so a package added to the template cannot be left out
 * of the build configuration and inlined as a second module instance whose
 * context keys would not match the entry's.
 *
 * @param frameworkPackages - Bare `@setu-ts` package names
 * @param selfServed - Whether the application itself serves the client files:
 * false on Workers, where the platform compresses them and there is no `dev.ts`
 * @returns The `vite.config.ts` contents
 */
function renderViteConfig(frameworkPackages: readonly string[], selfServed: boolean): string {
  const externals = frameworkPackages.map((pkg) => `\n  '@setu-ts/${pkg}',`).join('');

  return `${
    selfServed
      ? `import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { brotliCompressSync, gzipSync } from 'node:zlib';
`
      : `import { readdirSync, readFileSync } from 'node:fs';
`
  }import { reactRouter } from '@react-router/dev/vite';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig${selfServed ? ', type Plugin' : ''} } from 'vite';

/**
 * Vite builds the client bundle and the server build; it does NOT serve the
 * application. The framework owns the server, so \`vite build\` is a build step
 * and \`setu\`/\`main.ts\` is the runtime.
 *
 * \`resolve.tsconfigPaths\` is what makes the \`~/*\` and \`~kernel/*\` aliases work at build time;
 * the same alias is declared in tsconfig.json for the type-checker.
 */
// Framework packages stay external, resolved by the server runtime. Bundling
// would inline a second copy: context keys in app/server/context-keys.server.ts
// match by identity, so a loader must share the instance setu.config.ts holds.
export const frameworkPackages = [${externals}
];

// Workspace libraries are resolved by the server runtime, just like framework
// packages. Read each library's declared name: a custom scope is valid too.
export const workspaceLibraries: string[] = [];
try {
  const libraries = new URL('../../libs/', import.meta.url);
  for (const entry of readdirSync(libraries, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    try {
      const manifest = readLibraryManifest(new URL(entry.name + '/', libraries));
      if (typeof manifest?.name === 'string') workspaceLibraries.push(manifest.name);
    } catch {
      // A directory without a readable library manifest contributes no name.
    }
  }
} catch {
  // Standalone projects and workspaces without libraries have no externals here.
}

/**
 * Reads a library's manifest: deno.json, then deno.jsonc (Deno), then package.json (Node and
 * Bun), so a library is kept external on every runtime.
 */
function readLibraryManifest(directory: URL): { name?: unknown } | undefined {
  for (const file of ['deno.json', 'deno.jsonc', 'package.json']) {
    let text: string;
    try {
      text = readFileSync(new URL(file, directory), 'utf8');
    } catch {
      continue;
    }
    return JSON.parse(stripJsonc(text));
  }
  return undefined;
}

/**
 * Drops JSONC comments, then trailing commas, leaving string contents untouched.
 * Each pass is linear: a comma looks ahead only across the whitespace after it.
 */
function stripJsonc(text: string): string {
  return dropTrailingCommas(dropComments(text));
}

/** Copies a string literal starting at \`start\`, returning the index after it. */
function skipString(text: string, start: number): number {
  let i = start + 1;
  while (i < text.length && text[i] !== '"') i += text[i] === '\\\\' ? 2 : 1;
  return i + 1;
}

/** Removes line and block comments outside string literals. */
function dropComments(text: string): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    if (text[i] === '"') {
      const end = skipString(text, i);
      out += text.slice(i, end);
      i = end;
    } else if (text.startsWith('//', i)) {
      const end = text.indexOf('\\n', i);
      i = end < 0 ? text.length : end;
    } else if (text.startsWith('/*', i)) {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 2;
      out += ' ';
    } else {
      out += text[i];
      i += 1;
    }
  }
  return out;
}

/** Removes a comma followed only by whitespace and a closing bracket. */
function dropTrailingCommas(text: string): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    if (text[i] === '"') {
      const end = skipString(text, i);
      out += text.slice(i, end);
      i = end;
      continue;
    }
    if (text[i] === ',') {
      let next = i + 1;
      while (/\\s/.test(text[next] ?? '')) next += 1;
      if (text[next] === '}' || text[next] === ']') {
        i += 1;
        continue;
      }
    }
    out += text[i];
    i += 1;
  }
  return out;
}

// A declared package is external together with every exported subpath of it.
const isDeclared = (names: readonly string[], id: string): boolean =>
  names.some((name) => id === name || id.startsWith(name + '/'));

${selfServed ? COMPRESS_CLIENT_FILES : ''}export default defineConfig({
  plugins: [tailwindcss(), reactRouter()${selfServed ? ', compressClientFiles()' : ''}],
${selfServed ? OPTIMIZE_DEPS : ''}  resolve: { tsconfigPaths: true },
  // Declared per environment: React Router builds through Vite's Environment
  // API, and neither a top-level \`ssr.external\` nor
  // \`environments.ssr.resolve.external\` is applied to that build.
  environments: {
    ssr: {
      build: {
        // SETU_SOURCE_MAPS=off turns server source maps off; the client build
        // has none in every case. A map names files and lines but carries no
        // source text, so a stack trace stays readable without shipping code.
        // One switch with \`setu build\`: any other value is refused here too —
        // a runtime whose build never runs \`setu build\` (Bun, Deno, Workers) then
        // fails its own build instead of silently shipping maps. The refusal's
        // words are \`setu build\`'s, verbatim; the value is JSON-escaped.
        sourcemap: (() => {
          const value = process.env.SETU_SOURCE_MAPS;
          if (value !== undefined && value !== '' && value !== 'off') {
            const shown = JSON.stringify(value).slice(1, -1);
            throw new Error(\`SETU_SOURCE_MAPS accepts only 'off' (or no value); got '\${shown}'.\`);
          }
          return value !== 'off';
        })(),
        rollupOptions: {
          output: { sourcemapExcludeSources: true },
          external: (id) => isDeclared(frameworkPackages, id) || isDeclared(workspaceLibraries, id),
        },
      },
    },
  },
});
`;
}

/**
 * Build files emitted for every runtime target.
 *
 * The frontend build produces the same bundles whichever server runtime serves
 * them; only a build the application serves itself gets compressed copies.
 *
 * @param frameworkPackages - Bare `@setu-ts` package names the emitted
 * app imports, which the server build must treat as external
 * @param selfServed - Whether the application itself serves the client files
 * @returns The build files to emit
 */
export function buildFullStackBuildFiles(
  frameworkPackages: readonly string[],
  selfServed: boolean,
): readonly GeneratedFile[] {
  return [
    { path: 'react-router.config.ts', contents: reactRouterConfig },
    { path: 'vite.config.ts', contents: renderViteConfig(frameworkPackages, selfServed) },
  ];
}

/**
 * npm packages the frontend build needs, merged into the project's
 * `devDependencies`.
 *
 * These are build-time and app-level. No framework package appears here — those
 * are resolved from `deno.json` or from the `dependencies` the
 * project already declares.
 */
export const FULL_STACK_NPM_DEV_DEPENDENCIES: Readonly<Record<string, string>> = {
  '@react-router/dev': REACT_ROUTER_RANGE,
  '@react-router/fs-routes': REACT_ROUTER_RANGE,
  '@types/react': '^19.2.0',
  '@types/react-dom': '^19.2.0',
  // The tooling's pin, not a second opinion: `npm-tooling.ts` holds the whole
  // npm toolchain to one TypeScript line, and `~5.9.2` here overrode it on
  // EVERY npm target, because this list is merged after the tooling's. `@react-
  // router/dev@8` accepts TypeScript 6 (`^5.1.0 || ^6.0.0 || ^7.0.0`).
  typescript: NPM_TOOLING_DEV_DEPENDENCIES.typescript,
  vite: '^8.0.0',
  tailwindcss: TAILWIND_RANGE,
  '@tailwindcss/vite': TAILWIND_RANGE,
};

/**
 * npm packages the running application needs, merged into `dependencies`.
 *
 * `react-router` is imported by the server build the SSR plugin loads, so it is
 * a runtime dependency and not only a build-time one.
 */
export const FULL_STACK_NPM_DEPENDENCIES: Readonly<Record<string, string>> = {
  // shadcn's own class merger: current registry sources import `cn` from it.
  cn: '^0.5.0',
  // components.json declares the lucide icon library, and shadcn's Dialog,
  // DropdownMenu and Select import it (X85-1). Exact: read from `npm view` at
  // M130 implementation.
  'lucide-react': '1.67.0',
  'class-variance-authority': '^0.7.1',
  'radix-ui': '^1.8.1',
  'react-router': REACT_ROUTER_RANGE,
  react: '^19.2.0',
  'react-dom': '^19.2.0',
};

/**
 * `compilerOptions` the emitted TypeScript needs, merged into the project's
 * `tsconfig.json`.
 *
 * `paths` holds the `~/*` alias every emitted page module imports through, and
 * `~kernel/*`, the one spelling pages use to reach kernel types and tokens;
 * `allowImportingTsExtensions` is what lets those imports carry the `.ts`
 * extension that Deno requires, so ONE import style works under both
 * type-checkers.
 */
export const FULL_STACK_TSCONFIG_OPTIONS: Readonly<Record<string, unknown>> = {
  jsx: 'react-jsx',
  lib: ['DOM', 'DOM.Iterable', 'ES2022'],
  types: ['vite/client'],
  allowImportingTsExtensions: true,
  noEmit: true,
  // The generated route types live under `.react-router/types`, beside the
  // project's own roots; `rootDirs` lets a page import them as `./+types/…`.
  rootDirs: ['.', './.react-router/types'],
  paths: { '~/*': ['./app/*'], '~kernel/*': ['./src/*'] },
};

/**
 * Import-map entries the emitted TypeScript needs under Deno.
 *
 * The Deno counterpart of the `paths` alias above: without it, `deno check`
 * cannot resolve `~/lib/theme.ts` or `~kernel/modules/products/products.token.ts`. A trailing slash on both sides is
 * required — Deno maps prefixes, not globs.
 */
export const FULL_STACK_DENO_IMPORTS: Readonly<Record<string, string>> = {
  '~/': './app/',
  // Pages reach kernel types and token modules only through this alias, which
  // is what makes the boundary checkable (setu.E017, M130 §3.5).
  '~kernel/': './src/',
};

/**
 * `compilerOptions` the emitted `app/` tree needs under Deno.
 *
 * The Deno counterpart of {@linkcode FULL_STACK_TSCONFIG_OPTIONS}'s `jsx` entry.
 * Both are required and neither substitutes for the other: Vite reads
 * `tsconfig.json` and `deno check` reads `deno.json`, so a project carrying only
 * the first builds cleanly while every `.tsx` route fails to type-check with
 * `TS2686 'React' refers to a UMD global, but the current file is a module`.
 *
 * `lib` names the DOM because these modules render in a browser as well as on
 * the server; without it `deno check` rejects every DOM reference in a component.
 */
export const FULL_STACK_DENO_COMPILER_OPTIONS: Readonly<Record<string, unknown>> = {
  jsx: 'react-jsx',
  jsxImportSource: 'react',
  lib: ['deno.window', 'dom', 'dom.iterable', 'esnext'],
  // As in `tsconfig.json`: the generated route types live under
  // `.react-router/types`, so `deno check` resolves `./+types/…` imports.
  rootDirs: ['.', './.react-router/types'],
  // As in `tsconfig.json`: declares `import.meta.env`, which the login route reads.
  types: ['vite/client'],
};

/**
 * The task that type-checks the emitted `app/` tree and the generated seams.
 *
 * `deno check main.ts` reaches only what the entry statically imports, and the
 * route modules are loaded through the compiled server build — so without this
 * task nothing type-checks them at all. A glob rather than a file list, because
 * `app/routes.ts` resolves routes through `flatRoutes()` at build time and
 * statically imports none of them.
 *
 * `src/**` joined it in M70h. This template is a seam host now (X5-8), and
 * before that a generated artifact here was checked by NOTHING: `check:app`
 * globbed `app/` only, and `deno check main.ts setu.config.ts` never reached
 * `src/` because nothing imported it. A deliberate type error in a generated
 * service was clean under both.
 *
 * `react-router typegen` runs first, so the `./+types/…` imports a page may
 * make resolve against freshly generated types. Those files name `root.tsx` as
 * `root.js`, which Deno resolves only with `--unstable-sloppy-imports`. `src/`
 * is checked on its own without the flag: Deno runs it directly and refuses an
 * import without its extension, while Vite bundles `app/`.
 */
export const FULL_STACK_CHECK_TASK: Readonly<Record<string, string>> = {
  'check:app':
    'deno task install && react-router typegen && deno check src/**/*.ts && deno check --unstable-sloppy-imports app/**/*.ts app/**/*.tsx',
};

/**
 * The development entry a full-stack project carries on Deno, Node and Bun, run
 * by its start:dev script, and on Deno also by `dev`. One body for all three:
 * it reaches the runtime through `createRuntimeServices`, and `process` only for
 * the SIGTERM listener Vite adds.
 *
 * Runs Vite in-process, hands its server build to the SSR plugin through
 * `createApp`'s `ssr` parameter, and proxies Vite's client URLs (all under
 * `/__vite/`) through the application's port, so a route edit is served on the
 * next request with no restart. `viteDevExternals` keeps every `@setu-ts`
 * package and workspace library external, resolved by the server runtime, so a
 * route module and this entry share one module instance. Context keys from
 * `contextKeyFor()` match by identity; a second copy would read different keys.
 *
 * @param port - The member's discovery import; omitted for standalone environment defaults
 * @param targetRuntime - The runtime; Deno prints its own listening line
 * @param options - `publicFiles: false` leaves out the option that serves `public/`, for a
 *   project whose `createApp` does not accept it yet
 * @returns The full-stack development entry file
 * @since 0.12.0
 */
export function renderFullStackDevEntry(
  port?: EntryPort,
  targetRuntime: TargetRuntime = 'node',
  options: { readonly publicFiles?: boolean } = {},
): {
  readonly path: string;
  readonly contents: string;
} {
  // Only the Node render carries the stdout-drain wait: Deno and Bun output
  // stays byte-identical (entry-flush.ts).
  const flushWait = targetRuntime === 'node';
  return {
    path: 'dev.ts',
    contents: `import * as vite from 'vite';
import {
  createRequestHandler,
  matchRoutes,
  RouterContextProvider,
  type ServerBuild,
} from 'react-router';
import { CAPABILITIES, describeError, type ILogger, type IRuntimeServices } from '@setu-ts/common';
import { StartCancelledError } from '@setu-ts/kernel';
import { viteDevExternals } from '@setu-ts/react-router-plugin';
import { createRuntimeServices } from '@setu-ts/runtime';
import { createApp } from './setu.config.ts';
import { frameworkPackages, workspaceLibraries } from './vite.config.ts';${port === undefined ? '' : `\nimport { ${port.symbol}, VITE_PORT } from '${port.from}';`}

${flushWait ? NODE_FLUSH_BLOCK : ''}/**
 * Development server: React Router with hot module replacement.
 *
 * Vite serves the route modules and the client graph; the application still
 * owns the port, the plugins and every non-page route. Client URLs are
 * namespaced under \`/__vite/\` so one proxy route reaches Vite without
 * colliding with application routes. Production does not use this file: the
 * production entry runs the built output.
 */
const BASE = '/__vite/';
const runtime: IRuntimeServices = createRuntimeServices();
const port = ${port === undefined ? `Number(${runtimeEnvRead('PORT', '3000')})` : port.symbol};
const vitePort = ${port === undefined ? `Number(${runtimeEnvRead('VITE_PORT', '5173')})` : 'VITE_PORT'};
${LISTEN_ADDRESS}
// A file module always has a directory; the fallback only satisfies the type.
const root = import.meta.dirname ?? '.';

${OWN_LISTENERS}let server: vite.ViteDevServer | undefined;
let listening = false;
try {
  server = await vite.createServer({
    root,
    configFile: \`\${root}/vite.config.ts\`,
    base: BASE,
    // Vite's own port for the HMR socket on every runtime, never the app port:
    // the app-port upgrade failed on Node and Deno and reloaded the page on Bun.
    // An explicit host also makes strictPort refuse a second server: unhosted,
    // one bound IPv4 and the other IPv6, and both started.
    server: {
      host: '127.0.0.1',
      port: vitePort,
      strictPort: true,
      hmr: { host: 'localhost', port: vitePort, clientPort: vitePort },
    },
    plugins: [viteDevExternals({
      packages: [...frameworkPackages, ...workspaceLibraries],
      // Resolve with the runtime: routes share this entry's module and context-key identity.
      resolve: (specifier) => import.meta.resolve(specifier),
    })],
  });
  listening = true;
  await server.listen();
} catch (error: unknown) {
  await server?.close();
  if (listening) {
    console.error(
      \`Startup failed: Vite could not listen on \${vitePort} (VITE_PORT): \${describeError(error)}\`,
    );
    console.error('${port === undefined ? 'If the port is taken, choose another VITE_PORT in the environment.' : 'If the port is taken, choose another Vite port in setu.workspace.json.'}');
  } else console.error(\`Startup failed: \${describeError(error)}\`);
${flushWait ? flushWaitLine(2) : ''}  runtime.exit(1);
}

const viteServer = server;
${VITE_SIGNAL}
${HOST_RULE}// Re-read on every request, so an edited route is served without a restart.
const loadServerBuild = async (): Promise<ServerBuild> =>
  (await viteServer.ssrLoadModule('virtual:react-router/server-build')) as ServerBuild;

// Creation, route registration and start share one failure path: one masked
// line, Vite closed, exit 1 — as main.ts does. The default printer would dump a
// malformed REDIS_URL, password included, and leave Vite running.
async function boot() {
  const app = await createApp(undefined, undefined, {
    mode: 'development',
${options.publicFiles === false ? '' : PUBLIC_FILES_OPTION}    loadRequestHandler: (_path, mode) => {
      const handler = createRequestHandler(loadServerBuild, mode);
      return Promise.resolve({
        handler: (request, loadContext) => handler(request, loadContext as RouterContextProvider),
        // From the same react-router module as the handler: React Router checks
        // the context with instanceof.
        createLoadContext: () => new RouterContextProvider(),
        pageRoutes: { build: loadServerBuild, matchRoutes },
      });
    },
  });

${HOST_CHECK}  app.router.get(\`\${BASE}*\`, async (ctx) => {
    const url = new URL(ctx.request.url);
    const upstream = await fetch(\`http://localhost:\${vitePort}\${url.pathname}\${url.search}\`, {
      headers: ctx.request.headers,
    });
    ctx.response.status(upstream.status);
    for (const [key, value] of upstream.headers.entries()) {
      const lower = key.toLowerCase();
      if (lower !== 'content-encoding' && lower !== 'content-length') {
        ctx.response.appendHeader(key, value);
      }
    }
    return upstream.body === null ? ctx.response.text('') : ctx.response.stream(upstream.body);
  });

  // Installed before start(), so a stop signal can cancel a start that never
  // finishes. The logger is resolved at signal time: it exists only after
  // createApp(), and a project without LoggerPlugin has none.
${flushWait ? stopRequestedLine(2) : ''}  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
    runtime.onSignal?.(signal, () => {
${flushWait ? firstSignalLines(6) : ''}      const logger = app.services.has(CAPABILITIES.LOGGER)
        ? app.services.get<ILogger>(CAPABILITIES.LOGGER)
        : undefined;
      // Both are stopped even when one fails; any failure exits 1, like main.ts.
      void Promise.allSettled([app.stop(), viteServer.close()]).then(async (results) => {
        // Let the startup catch report cancellation before exiting.
        await startup;
        const failures = results.filter((result) => result.status === 'rejected');
        for (const failure of failures) {
          logger?.error('Graceful shutdown failed', { error: failure.reason });
        }
${flushWait ? flushWaitLine(8) : ''}        runtime.exit(failures.length === 0 ? 0 : 1);
      });
    });
  }

  await app.start({ port, hostname, drainTimeoutMs: 10_000 });
${targetRuntime === 'deno' ? '' : '  console.log(`Listening on http://localhost:${port}/`);\n'}  return app;
}

const startup = boot().catch(async (error: unknown) => {
  if (error instanceof StartCancelledError) {
    // A stop signal ended startup on purpose; the shutdown listener exits 0.
    console.info('Startup cancelled by a stop signal.');
    return;
  }
  console.error(\`Startup failed: \${describeError(error)}\`);
  await viteServer.close();
${flushWait ? flushWaitLine(2) : ''}  return runtime.exit(1);
});
await startup;
`,
  };
}

/** The line of `dev.ts` that chooses the address the development server listens on. */
const LISTEN_ADDRESS = `// This machine only. DEV_HOST=0.0.0.0 opens the port to a network you trust.
const hostname = ${runtimeEnvRead('DEV_HOST', '127.0.0.1')};
`;

/** The line of `dev.ts` that notes the SIGTERM listeners present before Vite adds its own. */
const OWN_LISTENERS = `const ownListeners = new Set(process.listeners('SIGTERM'));
`;

/** The lines of `dev.ts` that leave SIGTERM to its own stop listeners. */
const VITE_SIGNAL = `// Vite answers SIGTERM by exiting the process before the application has stopped.
// The stop listeners below close both. A SIGTERM listener that a Vite plugin adds
// while Vite starts is removed too.
for (const listener of process.listeners('SIGTERM')) {
  if (!ownListeners.has(listener)) process.off('SIGTERM', listener);
}
`;

/** The function of `dev.ts` that applies Vite's `server.allowedHosts` to a host name. */
const HOST_RULE = `// Allows what Vite allows on its own port: localhost, an IP address, or a name in
// server.allowedHosts (vite.config.ts), where '.example.test' covers subdomains.
function isAllowedHost(host: string): boolean {
  const allowed = viteServer.config.server.allowedHosts ?? [];
  if (allowed === true || host === 'localhost' || host.endsWith('.localhost')) return true;
  // A URL writes an IPv4 host as four numbers and an IPv6 host in brackets.
  if (host.startsWith('[') || /^\\d+(\\.\\d+){3}$/.test(host)) return true;
  return allowed.some((name) =>
    name.startsWith('.') ? host === name.slice(1) || host.endsWith(name) : host === name
  );
}

`;

/** The middleware of `dev.ts` that refuses other host names before anything else runs. */
const HOST_CHECK = `  app.middleware.add(
    (ctx, next) => {
      const host = new URL(ctx.request.url).hostname;
      if (isAllowedHost(host)) return next();
      ctx.response
        .status(403)
        .text(\`Host \${JSON.stringify(host)} is not in server.allowedHosts (vite.config.ts).\`);
      return Promise.resolve();
    },
    { priority: -1, name: 'development-hosts' },
  );

`;

/** Renders the start the way earlier releases wrote it, to recognise their files. */
function withEarlierStart(source: string): string {
  return [LISTEN_ADDRESS, OWN_LISTENERS, VITE_SIGNAL, HOST_RULE, HOST_CHECK]
    .reduce((text, part) => text.replace(part, ''), source)
    .replace('app.start({ port, hostname, ', 'app.start({ port, ');
}

/** The lines of `dev.ts` that make the development server answer for `public/`. */
const PUBLIC_FILES_OPTION = `    // public/ holds this directory, so its files are served as they are in production.
    assetsDir: './public/assets',
`;

/** Whether a `dev.ts` serves `public/`, as every render since this option does. */
export function servesPublicFiles(source: string): boolean {
  return source.includes("assetsDir: './public/assets'");
}

/** Removes the page-route source seam for recognition of entries rendered before it existed. */
function withoutPageRouteSource(source: string): string {
  return source
    .replace(
      "import {\n  createRequestHandler,\n  matchRoutes,\n  RouterContextProvider,\n  type ServerBuild,\n} from 'react-router';",
      "import { createRequestHandler, RouterContextProvider, type ServerBuild } from 'react-router';",
    )
    .replace('        pageRoutes: { build: loadServerBuild, matchRoutes },\n', '');
}

/**
 * Restores the Vite HMR comment exactly as every release before the tracker-id
 * cleanup wrote it, so a recognition-only variant matches the file those
 * releases left on disk. One replace, capturing each line's indentation so it
 * works for the current entry and the de-indented legacy layouts alike.
 */
function withLegacyViteComment(source: string): string {
  return source.replace(
    /( *)\/\/ the app-port upgrade failed on Node and Deno and reloaded the page on Bun\.\n( *)\/\/ An explicit host also makes strictPort refuse a second server: unhosted,\n( *)\/\/ one bound IPv4 and the other IPv6, and both started\./,
    '$1// the app-port upgrade failed on Node and Deno and reloaded the page on Bun\n$2// (X85-2, X85-3). An explicit host also makes strictPort refuse a second\n$3// server: unhosted, one bound IPv4 and the other IPv6, and both started.',
  );
}

/**
 * Restores the entry releases before this one wrote: the stop loop sat after
 * `boot()`, start took no drain bound, and the kernel's cancellation error was
 * not imported. 0.12.0's entry, the guarded layouts develop generated before
 * M140b, the pre-pageRoutes layout, and 0.13.0's own `dev.ts` all shipped that
 * shape.
 *
 * Every recognition variant is compared against a rendering of the current
 * entry with this applied — a shipped file never carries the loop the current
 * render installs, so the variant must not either.
 */
function withLegacyShutdown(source: string): string {
  return (
    source
      .replace("import { StartCancelledError } from '@setu-ts/kernel';\n", '')
      .replace(
        / {2}\/\/ Installed before start\(\)[\s\S]*?await app\.start\(\{ port, drainTimeoutMs: 10_000 \}\);/,
        '  await app.start({ port });',
      )
      // The rendered entry ends with the boot catch; a source without it is
      // returned unchanged.
      .replace(
        /const startup = boot\(\)\.catch\([\s\S]*$/,
        `const app = await boot().catch(async (error: unknown) => {
  console.error(\`Startup failed: \${describeError(error)}\`);
  await viteServer.close();
  return runtime.exit(1);
});

const logger = app.services.has(CAPABILITIES.LOGGER)
  ? app.services.get<ILogger>(CAPABILITIES.LOGGER)
  : undefined;

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  runtime.onSignal?.(signal, () => {
    // Both are stopped even when one fails; any failure exits 1, like main.ts.
    void Promise.allSettled([app.stop(), viteServer.close()]).then((results) => {
      const failures = results.filter((result) => result.status === 'rejected');
      for (const failure of failures) {
        logger?.error('Graceful shutdown failed', { error: failure.reason });
      }
      runtime.exit(failures.length === 0 ? 0 : 1);
    });
  });
}
`,
      )
  );
}

/**
 * Current and recognition-only standalone entries, for workspace adoption:
 * today's render, 0.14's, 0.12.0's, the pre-pageRoutes guarded layouts develop wrote
 * (nullish and logical-or port reads), 0.13.0's own current-layout file, and
 * the pre-branch develop shape. Each recognition variant carries the stop loop
 * AFTER `boot()`, the way every shipped file has it — {@linkcode
 * withLegacyShutdown} replaces the loop the current render installs.
 */
export function fullStackDevEntryVariants(
  runtime: TargetRuntime,
): readonly { path: string; contents: string }[] {
  // Every release before the public files were served wrote the entry without
  // them, and without the wait for stdout.
  const rendered = renderFullStackDevEntry(undefined, runtime, { publicFiles: false });
  const current = { ...rendered, contents: withEarlierStart(withoutFlushWait(rendered.contents)) };
  const start = current.contents.indexOf('let server: vite.ViteDevServer | undefined;');
  const end =
    current.contents.indexOf('const viteServer = server;') + 'const viteServer = server;'.length;
  const argsStart =
    current.contents.indexOf('await vite.createServer(', start) + 'await vite.createServer('.length;
  // The current options object sits one level deeper, inside the try block.
  const argsEnd = current.contents.indexOf('\n  });', argsStart) + '\n  }'.length;
  const args = current.contents.slice(argsStart, argsEnd).replace(/\n {2}/g, '\n');
  const legacy = withoutPageRouteSource(
    current.contents.slice(0, start) +
      `const viteServer = await vite.createServer(${args});\nawait viteServer.listen();` +
      current.contents.slice(end),
  )
    .replace(', type IRuntimeServices', '')
    .replace('const runtime: IRuntimeServices =', 'const runtime =')
    .replace('  console.log(`Listening on http://localhost:${port}/`);\n', '');
  // 0.12.0 wrote the nullish port reads M140b replaced, and so did the guarded
  // layout develop generated before M140b; both stay recognisable.
  const nullish: readonly (readonly [string, string])[] = [
    ['PORT', '3000'],
    ['VITE_PORT', '5173'],
  ];
  return [
    renderFullStackDevEntry(undefined, runtime),
    {
      path: current.path,
      contents: withLegacyViteComment(withNullishEnvReads(withLegacyShutdown(legacy), nullish)),
    },
    {
      path: current.path,
      contents: withLegacyViteComment(
        withNullishEnvReads(withLegacyShutdown(withoutPageRouteSource(current.contents)), nullish),
      ),
    },
    {
      // The pre-pageRoutes guarded layout with the logical-or reads M140b kept,
      // and the vite comment's X85 rewording — both shipped that way.
      path: current.path,
      contents: withLegacyViteComment(withLegacyShutdown(withoutPageRouteSource(current.contents))),
    },
    {
      // 0.13.0 wrote the current layout with the X85 vite comment, and the stop
      // loop after `boot()`; adopt must recognise that file too.
      path: current.path,
      contents: withLegacyViteComment(withLegacyShutdown(current.contents)),
    },
    {
      // The shape develop rendered before this branch: the current layout with
      // the vite comment as it reads today (the rewording post-dates it), and
      // the stop loop after `boot()`.
      path: current.path,
      contents: withLegacyShutdown(current.contents),
    },
    // 0.14.0 and 0.14.1 wrote this layout.
    current,
  ];
}
