/**
 * `setu g module <name> --page` refuses names a plugin already serves.
 *
 * @module
 */
import { describe, expect, it, vi } from 'vitest';
import { runCli } from '../../src/cli.ts';
import { findNameConflict } from '../../src/utils/name-conflicts.ts';
import { findPluginPageClaim, PLUGIN_PAGE_SEGMENTS } from '../../src/utils/plugin-claims.ts';
import type { CommandRunner } from '../../src/utils/run-command.ts';
import { createFakeFs, createRecorder } from '../fixtures/fake-fs.ts';

function harness(plugins: readonly string[]) {
  const fs = createFakeFs({
    '/app/node_modules/.bin/react-router': '',
    '/app/package.json': JSON.stringify({
      dependencies: Object.fromEntries(plugins.map((p) => [`@setu-ts/${p}`, '^0.10.0'])),
    }),
  });
  const out = createRecorder();
  const err = createRecorder();
  const runner = vi.fn<CommandRunner>(() => Promise.resolve({ code: 0, stdout: '[]', stderr: '' }));
  return {
    fs,
    out,
    err,
    run: (args: readonly string[]) =>
      runCli(args, {
        fs,
        cwd: '/app',
        now: () => 0,
        log: out.sink,
        error: err.sink,
        runCommand: runner,
      }),
  };
}

const REFUSED: readonly (readonly [name: string, pkg: string])[] = [
  ['health', 'health-plugin'],
  ['live', 'health-plugin'],
  ['ready', 'health-plugin'],
  ['metrics', 'metrics-plugin'],
  ['docs', 'openapi-plugin'],
  ['graphql', 'graphql-plugin'],
  ['mcp', 'mcp-plugin'],
  ['assets', 'react-router-plugin'],
  ['api', 'react-router-plugin'],
];

describe('findPluginPageClaim', () => {
  it('lists every segment the gate expects', () => {
    expect(Object.fromEntries(PLUGIN_PAGE_SEGMENTS)).toEqual({
      'health-plugin': ['health', 'live', 'ready'],
      'metrics-plugin': ['metrics'],
      'openapi-plugin': ['docs', 'openapi.json'],
      'graphql-plugin': ['graphql'],
      'mcp-plugin': ['mcp'],
      'react-router-plugin': ['assets', '__manifest', '__vite', 'api'],
    });
  });

  it('reports an installed package and a starter that can register it', () => {
    expect(findPluginPageClaim('health', new Set(['health-plugin']))).toEqual({
      claimedBy: 'the installed plugin @setu-ts/health-plugin',
      remedy: 'generate the module without --page',
    });
    const starter = findPluginPageClaim('graphql', new Set(['rest-starter']));
    expect(starter?.claimedBy).toContain('@setu-ts/graphql-plugin');
    expect(starter?.claimedBy).toContain('createRestApp');
  });

  it('reports nothing when neither the package nor a starter is present', () => {
    expect(findPluginPageClaim('health', new Set(['react-router-plugin']))).toBeUndefined();
    expect(findPluginPageClaim('products2', new Set(['health-plugin']))).toBeUndefined();
  });
});

describe('findNameConflict for a module page', () => {
  it('refuses a segment only with a page, and only for a module', () => {
    expect(
      findNameConflict(
        'module',
        'openapi.json',
        new Set(['openapi-plugin']),
        {},
        [],
        undefined,
        true,
      )?.resource,
    ).toBe('the page path /openapi.json');
    expect(
      findNameConflict(
        'module',
        '__manifest',
        new Set(['react-router-plugin']),
        {},
        [],
        undefined,
        true,
      )?.claimedBy,
    ).toBe('the installed plugin @setu-ts/react-router-plugin');
    // Under a page router a module's routes are below /api, so the plugin's path stays free.
    expect(
      findNameConflict(
        'module',
        'health',
        new Set(['health-plugin', 'react-router-plugin']),
        {},
        [],
      ),
    ).toBeUndefined();
  });

  it.each(['module', 'controller'])('refuses a %s on a path a plugin serves', (schematic) => {
    expect(findNameConflict(schematic, 'health', new Set(['health-plugin']), {}, [])).toMatchObject(
      {
        claimedBy: 'the installed plugin @setu-ts/health-plugin',
        resource: 'the HTTP path /health',
      },
    );
  });
});

describe('setu g module --page refuses plugin paths', () => {
  for (const [name, pkg] of REFUSED) {
    it(`refuses ${name} with ${pkg} installed, writing nothing`, async () => {
      const h = harness(['react-router-plugin', pkg]);
      expect(await h.run(['g', 'module', name, '--page'])).toBe(1);
      expect(h.err.text()).toContain(`the page path /${name}`);
      expect(h.err.text()).toContain(`@setu-ts/${pkg}`);
      expect(h.err.text()).toContain('Choose a different name');
      expect(h.fs.projectWrites).toEqual([]);
    });
  }

  it('refuses on --dry-run too', async () => {
    const h = harness(['react-router-plugin', 'health-plugin']);
    expect(await h.run(['g', 'module', 'health', '--page', '--dry-run'])).toBe(1);
    expect(h.err.text()).toContain('the page path /health');
    expect(h.err.text()).toContain('@setu-ts/health-plugin');
    expect(h.fs.projectWrites).toEqual([]);
  });

  it('refuses when only a starter can register the owning plugin', async () => {
    const h = harness(['react-router-plugin', 'full-stack-starter']);
    expect(await h.run(['g', 'module', 'health', '--page'])).toBe(1);
    expect(h.err.text()).toContain('@setu-ts/health-plugin');
    expect(h.err.text()).toContain('createFullStackAppFromConfig');
    expect(h.fs.projectWrites).toEqual([]);
  });

  it('allows products2 beside a health plugin', async () => {
    const h = harness(['react-router-plugin', 'health-plugin']);
    expect(await h.run(['g', 'module', 'products2', '--page'])).toBe(0);
    expect(h.fs.has('/app/app/routes/_app/products2._index.tsx')).toBe(true);
  });

  it('allows health without --page', async () => {
    const h = harness(['react-router-plugin', 'health-plugin']);
    expect(await h.run(['g', 'module', 'health'])).toBe(0);
  });

  it('allows health when the owning package is absent', async () => {
    const h = harness(['react-router-plugin']);
    expect(await h.run(['g', 'module', 'health', '--page'])).toBe(0);
    expect(h.fs.has('/app/app/routes/_app/health._index.tsx')).toBe(true);
  });
});
