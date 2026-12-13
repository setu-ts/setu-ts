import { projectFiles, resolveHost } from '../../src/templates/project-files.ts';
import { getTemplate } from '../../src/templates/registry.ts';
import { describe, expect, it } from 'vitest';
import { createFakeFs } from '../fixtures/fake-fs.ts';
import { detectPlugins, pluginsFromManifests } from '../../src/utils/plugin-detector.ts';

describe('detectPlugins', () => {
  it('reads comments, trailing commas, and deno.jsonc', async () => {
    const fs = createFakeFs({
      '/app/deno.jsonc': '{ "imports": { // plugin\n "@setu-ts/auth-plugin": "jsr:x", }, }',
    });
    expect([...(await detectPlugins(fs, '/app'))]).toEqual(['auth-plugin']);
  });
  it('reads the imports map of a Deno project', async () => {
    const fs = createFakeFs({
      '/app/deno.json': JSON.stringify({
        imports: {
          '@setu-ts/kernel': 'jsr:@setu-ts/kernel@^0.1.0-alpha.1',
          '@setu-ts/auth-plugin': 'jsr:@setu-ts/auth-plugin@^0.1.0-alpha.1',
          '@std/expect': 'jsr:@std/expect@^1',
        },
      }),
    });
    const plugins = await detectPlugins(fs, '/app');
    expect([...plugins].sort()).toEqual(['auth-plugin', 'kernel']);
  });

  it('reads dependencies and devDependencies of an npm project', async () => {
    const fs = createFakeFs({
      '/app/package.json': JSON.stringify({
        dependencies: { '@setu-ts/kernel': '*', hono: '^4' },
        devDependencies: { '@setu-ts/testing': '*' },
      }),
    });
    const plugins = await detectPlugins(fs, '/app');
    expect([...plugins].sort()).toEqual(['kernel', 'testing']);
  });

  it('falls back to package.json when deno.json has no scoped imports', async () => {
    const fs = createFakeFs({
      '/app/deno.json': JSON.stringify({ imports: { '@std/expect': 'jsr:@std/expect@^1' } }),
      '/app/package.json': JSON.stringify({
        dependencies: { '@setu-ts/cqrs-plugin': '*' },
      }),
    });
    expect([...(await detectPlugins(fs, '/app'))]).toEqual(['cqrs-plugin']);
  });

  it('returns an empty set when neither manifest exists', async () => {
    expect((await detectPlugins(createFakeFs(), '/app')).size).toBe(0);
  });

  it('returns an empty set for a malformed manifest without throwing', async () => {
    const fs = createFakeFs({ '/app/deno.json': '{ not json' });
    expect((await detectPlugins(fs, '/app')).size).toBe(0);
  });

  it('returns an empty set when a manifest parses to a non-object', async () => {
    const fs = createFakeFs({ '/app/deno.json': '"a string"' });
    expect((await detectPlugins(fs, '/app')).size).toBe(0);
  });

  it('tolerates a manifest with no imports or dependencies key', async () => {
    const fs = createFakeFs({
      '/app/deno.json': JSON.stringify({ tasks: {} }),
      '/app/package.json': JSON.stringify({ name: 'app' }),
    });
    expect((await detectPlugins(fs, '/app')).size).toBe(0);
  });

  it('ignores a non-object imports value', async () => {
    const fs = createFakeFs({ '/app/deno.json': JSON.stringify({ imports: 'nope' }) });
    expect((await detectPlugins(fs, '/app')).size).toBe(0);
  });

  it('ignores subpath and empty specifiers', async () => {
    const fs = createFakeFs({
      '/app/deno.json': JSON.stringify({
        imports: {
          '@setu-ts/runtime/worker': 'jsr:@setu-ts/runtime@^0.1.0-alpha.1/worker',
          '@setu-ts/': 'jsr:@setu-ts/',
          '@setu-ts/cache-plugin': 'jsr:@setu-ts/cache-plugin@^0.1.0-alpha.1',
        },
      }),
    });
    expect([...(await detectPlugins(fs, '/app'))]).toEqual(['cache-plugin']);
  });

  it('reads the same facts through the parsed manifests as through the filesystem', async () => {
    const cases: readonly {
      readonly deno?: Record<string, unknown>;
      readonly pkg?: Record<string, unknown>;
    }[] = [
      { deno: { imports: { '@setu-ts/health-plugin': 'jsr:x', '@std/expect': 'jsr:y' } } },
      { pkg: { dependencies: { '@setu-ts/metrics-plugin': '*' } } },
      {
        deno: { imports: { '@std/expect': 'jsr:y' } },
        pkg: { dependencies: { '@setu-ts/cqrs-plugin': '*' } },
      },
      {
        deno: {
          imports: {
            '@setu-ts/runtime/worker': 'jsr:x/worker',
            '@setu-ts/': 'jsr:y',
            '@setu-ts/cache-plugin': 'jsr:z',
          },
        },
      },
      {
        deno: { imports: { '@setu-ts/health-plugin': 'jsr:x' } },
        pkg: { dependencies: { '@setu-ts/metrics-plugin': '*' } },
      },
    ];
    for (const { deno, pkg } of cases) {
      const fs = createFakeFs({
        ...(deno === undefined ? {} : { '/app/deno.json': JSON.stringify(deno) }),
        ...(pkg === undefined ? {} : { '/app/package.json': JSON.stringify(pkg) }),
      });
      expect([...(await detectPlugins(fs, '/app'))].sort()).toEqual(
        [...pluginsFromManifests(deno, pkg)].sort(),
      );
    }
  });
});

it('M140b detects Workers plugins from the scaffold npm manifest alone', async () => {
  const files = projectFiles(
    'worker',
    'cloudflare-workers',
    resolveHost(getTemplate('microservice')!, 'cloudflare-workers'),
  );
  const fs = createFakeFs(
    Object.fromEntries(files.map((file) => [`/app/${file.path}`, file.contents])),
  );
  expect(fs.has('/app/deno.json')).toBe(false);
  const plugins = await detectPlugins(fs, '/app');
  for (const plugin of ['cloudflare-plugin', 'health-plugin', 'metrics-plugin'])
    expect(plugins.has(plugin)).toBe(true);
});
