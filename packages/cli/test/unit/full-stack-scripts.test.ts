/**
 * Scripts and typed-route output of the generated full-stack project.
 *
 * Asserts the rendered manifest text per runtime, standalone and as a
 * workspace member, and the example app that mirrors the template.
 *
 * @module
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { TargetRuntime } from '../../src/constants.ts';
import { projectFiles, resolveHost, type EntryPort } from '../../src/templates/project-files.ts';
import { FULL_STACK_TEMPLATE } from '../../src/templates/full-stack.ts';
import { REST_TEMPLATE } from '../../src/templates/rest.ts';
import { MICROSERVICE_TEMPLATE } from '../../src/templates/microservice.ts';
import type { TemplateDefinition } from '../../src/templates/registry.ts';

const MEMBER_PORT: EntryPort = {
  symbol: 'SERVICE_PORT',
  from: './src/discovery/services.ts',
  inspectPort: 5100,
};

function rendered(
  runtime: TargetRuntime,
  host: TemplateDefinition = FULL_STACK_TEMPLATE,
  port?: EntryPort,
) {
  return projectFiles('probe', runtime, resolveHost(host, runtime), port);
}

function contentsOf(files: ReturnType<typeof rendered>, path: string): string {
  const file = files.find((candidate) => candidate.path === path);
  if (file === undefined) throw new Error(`Rendered project emits no ${path}`);
  return file.contents;
}

function scriptsOf(
  files: ReturnType<typeof rendered>,
  runtime: TargetRuntime,
): Record<string, string> {
  const manifest = JSON.parse(
    contentsOf(files, runtime === 'deno' ? 'deno.json' : 'package.json'),
  ) as { scripts?: Record<string, string>; tasks?: Record<string, string> };
  const scripts = manifest.scripts ?? manifest.tasks;
  if (scripts === undefined) throw new Error('Rendered manifest carries no scripts or tasks');
  return scripts;
}

function tsconfigOf(files: ReturnType<typeof rendered>): {
  compilerOptions: Record<string, unknown>;
  include?: readonly string[];
} {
  return JSON.parse(contentsOf(files, 'tsconfig.json')) as {
    compilerOptions: Record<string, unknown>;
    include?: readonly string[];
  };
}

describe('full-stack development scripts', () => {
  it('watches dev.ts on Node, with watch as the first argument', () => {
    const scripts = scriptsOf(rendered('node'), 'node');
    expect(scripts['start:dev']).toBe(
      'tsx watch --import ./instrumentation.mjs --env-file-if-exists=.env --env-file-if-exists=.env.local dev.ts',
    );
    expect(scripts['start:dev']!.split(' ')[1]).toBe('watch');
    expect(scripts['start:debug']).toBe(
      'node --import ./instrumentation.mjs --env-file-if-exists=.env --env-file-if-exists=.env.local --inspect --import tsx dev.ts',
    );
  });

  it('watches dev.ts on Bun', () => {
    const scripts = scriptsOf(rendered('bun'), 'bun');
    expect(scripts['start:dev']).toBe('bun --watch run dev.ts');
    expect(scripts['start:debug']).toBe('bun --inspect dev.ts');
  });

  it('watches the Deno dev task, as start:dev already does', () => {
    const scripts = scriptsOf(rendered('deno'), 'deno');
    expect(scripts['start:dev']).toBe(
      'deno task install && deno run -A --watch --env-file=.env dev.ts',
    );
    expect(scripts['dev']).toBe('deno task install && deno run -A --watch dev.ts');
    expect(scripts['start:debug']).toBe(
      'deno task install && deno run -A --inspect --env-file=.env dev.ts',
    );
  });

  it('keeps the watch forms for workspace members and gives debug its own port', () => {
    const expected: Record<'node' | 'bun' | 'deno', string> = {
      node: 'tsx watch --import ./instrumentation.mjs --env-file-if-exists=.env --env-file-if-exists=.env.local dev.ts',
      bun: 'bun --watch run dev.ts',
      deno: 'deno task install && deno run -A --watch --env-file=.env dev.ts',
    };
    for (const runtime of ['node', 'bun', 'deno'] as const) {
      const scripts = scriptsOf(rendered(runtime, FULL_STACK_TEMPLATE, MEMBER_PORT), runtime);
      expect(scripts['start:dev'], runtime).toBe(expected[runtime]);
      expect(scripts['start:debug'], runtime).toContain('--inspect=127.0.0.1:5100');
    }
  });

  it('leaves the other templates’ development scripts watching their entry', () => {
    expect(scriptsOf(rendered('node', REST_TEMPLATE), 'node')['start:dev']).toBe(
      'tsx watch --import ./instrumentation.mjs --env-file-if-exists=.env --env-file-if-exists=.env.local main.ts',
    );
    expect(scriptsOf(rendered('bun', REST_TEMPLATE), 'bun')['start:dev']).toBe(
      'bun --watch main.ts',
    );
    const deno = scriptsOf(rendered('deno', REST_TEMPLATE), 'deno');
    expect(deno['start:dev']).toBe(
      'deno run --watch --allow-net --allow-env --allow-read --allow-sys --env-file=.env main.ts',
    );
    expect(deno['dev']).toBeUndefined();
  });

  it('gives Workers no development entry or start:dev script', () => {
    const files = rendered('cloudflare-workers');
    expect(files.some((file) => file.path === 'dev.ts')).toBe(false);
    const scripts = scriptsOf(files, 'cloudflare-workers');
    expect(scripts['start:dev']).toBeUndefined();
    expect(scripts['dev']).toBe('wrangler dev');
  });

  it('documents the restart boundary in the generated README', () => {
    const sentence =
      'An edit under `src/` or in `setu.config.ts` restarts the server, and records held in memory are lost. An edit under `app/` updates the page without a restart, except in a file `setu.config.ts` imports, such as `app/server/context-keys.server.ts`.';
    for (const runtime of ['node', 'bun', 'deno'] as const) {
      expect(contentsOf(rendered(runtime), 'README.md'), runtime).toContain(sentence);
      expect(
        contentsOf(rendered(runtime, FULL_STACK_TEMPLATE, MEMBER_PORT), 'README.md'),
        runtime,
      ).toContain(sentence);
    }
    expect(contentsOf(rendered('cloudflare-workers'), 'README.md')).not.toContain(sentence);
  });

  it('documents the generated route-type import form on every runtime', () => {
    const sentence =
      "Import a page's generated types as `import type { Route } from './+types/<file>.ts'`.";
    for (const runtime of ['node', 'bun', 'deno', 'cloudflare-workers'] as const) {
      expect(contentsOf(rendered(runtime), 'README.md'), runtime).toContain(sentence);
    }
  });

  it('lists /login as accepting any password, with the command that replaces it', () => {
    expect(contentsOf(rendered('node'), 'README.md')).toContain(
      '- `/login` — the sign-in form, which accepts any password until you run `setu add auth --sign-in` (not on Workers) or write a check in its action',
    );
  });
});

describe('full-stack typed route modules', () => {
  it('includes the generated route types in every rendered tsconfig', () => {
    for (const runtime of ['node', 'bun', 'deno', 'cloudflare-workers'] as const) {
      const tsconfig = tsconfigOf(rendered(runtime));
      expect(tsconfig.compilerOptions['rootDirs'], runtime).toEqual(['.', './.react-router/types']);
      expect(tsconfig.include, runtime).toEqual(['**/*', '.react-router/types/**/*']);
    }
  });

  it('puts rootDirs in the Deno manifest, which stays plain JSON', () => {
    const deno = JSON.parse(contentsOf(rendered('deno'), 'deno.json')) as {
      compilerOptions?: Record<string, unknown>;
      tasks: Record<string, string>;
    };
    expect(deno.compilerOptions?.['rootDirs']).toEqual(['.', './.react-router/types']);
    expect(deno.tasks['check:app']).toBe(
      'deno task install && react-router typegen && deno check src/**/*.ts && deno check --unstable-sloppy-imports app/**/*.ts app/**/*.tsx',
    );
  });

  it('runs typegen before every npm type check', () => {
    const node = scriptsOf(rendered('node'), 'node');
    expect(node['build']).toBe(
      'react-router typegen && react-router build && tsc --noEmit && setu build',
    );
    expect(node['check']).toBe(
      'react-router typegen && react-router build && tsc --noEmit && setu check',
    );
    const bun = scriptsOf(rendered('bun'), 'bun');
    expect(bun['build']).toBe('react-router typegen && react-router build');
    expect(bun['check']).toBe(
      'react-router typegen && react-router build && tsc --noEmit && setu check',
    );
    expect(scriptsOf(rendered('cloudflare-workers'), 'cloudflare-workers')['check']).toBe(
      'react-router typegen && npm run build && tsc --noEmit && setu check',
    );
  });

  it('leaves REST and microservice output without typegen or route-type roots', () => {
    for (const host of [REST_TEMPLATE, MICROSERVICE_TEMPLATE]) {
      for (const runtime of ['node', 'bun'] as const) {
        const files = rendered(runtime, host);
        const tsconfig = tsconfigOf(files);
        expect(tsconfig.include, `${host.name}/${runtime}`).toBeUndefined();
        expect(tsconfig.compilerOptions['rootDirs'], `${host.name}/${runtime}`).toBeUndefined();
        const scripts = scriptsOf(files, runtime);
        expect(JSON.stringify(scripts), `${host.name}/${runtime}`).not.toContain('typegen');
      }
    }
    const workers = scriptsOf(rendered('cloudflare-workers', REST_TEMPLATE), 'cloudflare-workers');
    expect(workers['check']).toBe('tsc --noEmit && setu check');
    expect(tsconfigOf(rendered('cloudflare-workers', REST_TEMPLATE)).include).toBeUndefined();
  });

  it('mirrors the typed-route setup in the example app', () => {
    const example = JSON.parse(
      readFileSync(new URL('../../../../apps/full-stack/package.json', import.meta.url), 'utf8'),
    ) as { scripts: Record<string, string> };
    expect(example.scripts['start:dev']).toBe(
      'tsx watch --import ./instrumentation.mjs --env-file-if-exists=.env --env-file-if-exists=.env.local dev.ts',
    );
    expect(example.scripts['start:debug']).toBe(
      'node --import ./instrumentation.mjs --env-file-if-exists=.env --env-file-if-exists=.env.local --inspect --import tsx dev.ts',
    );
    expect(example.scripts['build']).toBe(
      'react-router typegen && react-router build && tsc --noEmit && setu build',
    );
    expect(example.scripts['check']).toBe(
      'react-router typegen && react-router build && pnpm --workspace-root exec tsc -p apps/full-stack/tsconfig.json --noEmit',
    );
    const tsconfig = JSON.parse(
      readFileSync(new URL('../../../../apps/full-stack/tsconfig.json', import.meta.url), 'utf8'),
    ) as { compilerOptions: Record<string, unknown>; include: readonly string[] };
    expect(tsconfig.compilerOptions['rootDirs']).toEqual(['.', './.react-router/types']);
    expect(tsconfig.include).toContain('.react-router/types/**/*');
    expect(tsconfig.include).toContain('**/*.ts');
  });
});
