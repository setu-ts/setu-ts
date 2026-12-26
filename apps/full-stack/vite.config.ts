import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { reactRouter } from '@react-router/dev/vite';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig, type Plugin } from 'vite';

/**
 * Vite builds the client bundle and the server build; it does NOT serve the
 * application. The framework owns the server, so `vite build` is a build step
 * and `setu`/`main.ts` is the runtime.
 *
 * `resolve.tsconfigPaths` is what makes the `~/*` and `~kernel/*` aliases work at build time;
 * the same alias is declared in tsconfig.json for the type-checker.
 */
// Framework packages stay external, resolved by the server runtime. Bundling
// would inline a second copy: context keys in app/server/context-keys.server.ts
// match by identity, so a loader must share the instance setu.config.ts holds.
export const frameworkPackages = ['@setu-ts/react-router-plugin', '@setu-ts/common'];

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

/** Copies a string literal starting at `start`, returning the index after it. */
function skipString(text: string, start: number): number {
  let i = start + 1;
  while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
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
      const end = text.indexOf('\n', i);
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
      while (/\s/.test(text[next] ?? '')) next += 1;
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

/**
 * Writes a `.br` and a `.gz` copy beside each text file of the client build. The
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
            !/\.(?:m?js|css|html|json|svg|txt|xml|webmanifest|wasm)$/.test(file.name)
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
            // A copy that came from `public/` stays as it is.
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

export default defineConfig({
  plugins: [tailwindcss(), reactRouter(), compressClientFiles()],
  // Imported only by components: without this the development server finds them
  // during the first page load and reloads it.
  optimizeDeps: { include: ['class-variance-authority', 'cn', 'radix-ui'] },
  resolve: { tsconfigPaths: true },
  // Declared per environment: React Router builds through Vite's Environment
  // API, and neither a top-level `ssr.external` nor
  // `environments.ssr.resolve.external` is applied to that build.
  environments: {
    ssr: {
      build: {
        rollupOptions: {
          external: (id) => isDeclared(frameworkPackages, id) || isDeclared(workspaceLibraries, id),
        },
      },
    },
  },
});
