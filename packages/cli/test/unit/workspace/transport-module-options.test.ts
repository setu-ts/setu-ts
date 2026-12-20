/**
 * The rendered transport module, imported for real: the options a member's
 * config passes must reach `GrpcPlugin`, whose factory validates them when it
 * is CALLED (M139b §3.12), so a bad option proves the option arrived — and the
 * good ones prove a member with no options still registers exactly the plugin.
 *
 * Each module is written to a temporary file INSIDE this package's test tree,
 * so `@setu-ts/grpc-plugin` (a devDependency of the CLI) and `@setu-ts/common`
 * resolve from the member's own `node_modules`, and removed afterwards.
 *
 * @module
 */
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { GrpcPlugin } from '@setu-ts/grpc-plugin';
import type { GrpcPluginOptions } from '@setu-ts/grpc-plugin';
import type { IPlugin } from '@setu-ts/common';
import {
  renderTransportModule,
  type TransportModuleInput,
} from '../../../src/workspace/transport-module.ts';
import { brokerSpec } from '../../../src/workspace/transport.ts';
import { rpcSpec } from '../../../src/workspace/rpc.ts';
import { workspaceProfile } from '../../../src/workspace/runtime-profile.ts';
import { strictlyCalledOutsideImports } from '../../../src/diagnostics/wiring.ts';

/** The rendered module's `transportPlugins`, as this test calls it. */
interface RenderedTransportModule {
  readonly transportPlugins: (options?: {
    readonly grpc?: Omit<GrpcPluginOptions, 'serve' | 'basePath'>;
  }) => readonly IPlugin[];
}

/**
 * Builds a module input with defaults for everything a case does not name.
 *
 * @param overrides - The fields the case sets
 * @returns The input
 */
function input(
  overrides: Partial<Omit<TransportModuleInput, 'broker' | 'rpc'>> & {
    readonly rpc?: 'http' | 'grpc';
  } = {},
): TransportModuleInput {
  const { rpc = 'http', ...rest } = overrides;
  return {
    broker: brokerSpec('memory', 'ioredis'),
    rpc: rpcSpec(rpc),
    host: 'plugin-list',
    profile: workspaceProfile('deno'),
    messaging: true,
    queue: true,
    member: 'orders',
    ...rest,
  };
}

/** The temporary module files written so far, removed after each test. */
const written: string[] = [];

afterEach(async () => {
  await Promise.all(written.splice(0).map((path) => rm(path, { force: true })));
});

/**
 * Renders a module, writes it beside this test so the plugin resolves from the
 * CLI member's `node_modules`, and imports it back.
 *
 * @param value - The module's inputs
 * @param name - The temporary file's basename
 * @returns The imported module
 */
async function renderModule(
  value: TransportModuleInput,
  name: string,
): Promise<RenderedTransportModule> {
  const path = join(import.meta.dirname, `${name}.fixture.ts`);
  await writeFile(path, renderTransportModule(value));
  written.push(path);
  return (await import(pathToFileURL(path).href)) as RenderedTransportModule;
}

describe('the rendered transport module, imported for real', () => {
  // A calling-only member with one target and a serving member, the two shapes
  // a workspace member's config meets. `GrpcPlugin` validates its options when
  // it is CALLED, so each refusal below names the option that reached it.
  const caller = () =>
    renderModule(input({ grpcTargets: ['billing'] }), 'transport-options-caller');
  const serving = () => renderModule(input({ rpc: 'grpc' }), 'transport-options-serving');
  // D15: a member that neither serves nor calls gRPC keeps the SAME call shape,
  // so a config that passes `{ grpc: … }` compiles — and is refused at start.
  const plain = () => renderModule(input(), 'transport-options-plain');

  it('passes the config plugin-wide clientInterceptors to GrpcPlugin', async () => {
    const module = await caller();
    // The factory validates the list it receives: a non-function element is
    // refused by name, so the throw proves the option reached `GrpcPlugin`.
    expect(() => module.transportPlugins({ grpc: { clientInterceptors: [42 as never] } })).toThrow(
      TypeError,
    );
    expect(() => module.transportPlugins({ grpc: { clientInterceptors: [42 as never] } })).toThrow(
      /clientInterceptors/,
    );
  });

  it('passes per-target client options to GrpcPlugin, extra targets included', async () => {
    const module = await caller();
    // The config's entry for the GENERATED target merges over the empty one:
    // its bad interceptors are refused under the target's own name.
    expect(() =>
      module.transportPlugins({ grpc: { clients: { billing: { interceptors: [42 as never] } } } }),
    ).toThrow(TypeError);
    expect(() =>
      module.transportPlugins({ grpc: { clients: { billing: { interceptors: [42 as never] } } } }),
    ).toThrow(/billing/);
    // A target the module never generated reaches `GrpcPlugin` too: its bad
    // deadline is refused under its own name.
    expect(() =>
      module.transportPlugins({ grpc: { clients: { inventory: { timeoutMs: -1 } } } }),
    ).toThrow(TypeError);
    expect(() =>
      module.transportPlugins({ grpc: { clients: { inventory: { timeoutMs: -1 } } } }),
    ).toThrow(/inventory/);
  });

  it('registers exactly one GrpcPlugin with no options and with valid ones', async () => {
    for (const [name, render] of [
      ['calling-only', caller],
      ['serving', serving],
    ] as const) {
      const module = await render();
      // No options at all: the generated call alone.
      expect(module.transportPlugins(), `${name}: no options`).toHaveLength(1);
      // Valid plugin-wide interceptors: merged over the generated options.
      expect(
        module.transportPlugins({ grpc: { clientInterceptors: [(next: unknown) => next] } }),
        `${name}: valid options`,
      ).toHaveLength(1);
      // …and the one plugin is the one `GrpcPlugin` names itself.
      for (const plugins of [
        module.transportPlugins(),
        module.transportPlugins({ grpc: { clientInterceptors: [(next: unknown) => next] } }),
      ]) {
        expect(plugins.map((plugin) => plugin.name)).toEqual([GrpcPlugin({}).name]);
      }
    }
  });

  it('keeps the generated serve: false in the source, and refuses an own serve first', async () => {
    const module = await caller();
    // Nothing on the returned plugin exposes `serve`, so the proof is two-fold:
    // the rendered text writes the generated `serve: false` AFTER the spread,
    // where no cast reaches it…
    const source = await readFile(
      join(import.meta.dirname, 'transport-options-caller.fixture.ts'),
      'utf8',
    );
    expect(source.indexOf('...options.grpc')).toBeGreaterThan(-1);
    expect(source.indexOf('serve: false')).toBeGreaterThan(source.indexOf('...options.grpc'));
    // …and an own `serve` — a key the option's type omits, which a pre-typed
    // `GrpcPluginOptions` value still carries — is refused by the generated
    // function before `GrpcPlugin` is ever called: the message names the key
    // and `setu.config.ts`, and the old cast can no longer move serving off
    // the root.
    expect(() => module.transportPlugins({ grpc: { serve: true } as never })).toThrow(TypeError);
    expect(() => module.transportPlugins({ grpc: { serve: true } as never })).toThrow(
      /grpc\.serve/,
    );
    expect(() => module.transportPlugins({ grpc: { serve: true } as never })).toThrow(
      /setu\.config\.ts/,
    );
  });

  it('refuses an own basePath on both gRPC shapes, and still takes clientInterceptors', async () => {
    for (const [name, render] of [
      ['calling-only', caller],
      ['serving', serving],
    ] as const) {
      const module = await render();
      // `basePath` is the other omitted key: a pre-typed value compiles, so
      // the generated function re-checks it with `Object.hasOwn` and refuses
      // at start, naming the key, the file to fix, and why.
      expect(() => module.transportPlugins({ grpc: { basePath: '/rpc' } as never })).toThrow(
        TypeError,
      );
      expect(
        () => module.transportPlugins({ grpc: { basePath: '/rpc' } as never }),
        `${name}: the key`,
      ).toThrow(/grpc\.basePath/);
      expect(
        () => module.transportPlugins({ grpc: { basePath: '/rpc' } as never }),
        `${name}: the file`,
      ).toThrow(/setu\.config\.ts/);
      expect(
        () => module.transportPlugins({ grpc: { basePath: '/rpc' } as never }),
        `${name}: the reason`,
      ).toThrow(/root path/);
      expect(
        () => module.transportPlugins({ grpc: { basePath: '/rpc' } as never }),
        `${name}: serving's owner`,
      ).toThrow(/owns serving/);
      // A key the type keeps is not refused: the merge still reaches `GrpcPlugin`.
      expect(
        () => module.transportPlugins({ grpc: { clientInterceptors: [(next: unknown) => next] } }),
        `${name}: clientInterceptors`,
      ).not.toThrow();
    }
  });

  it('refuses a grpc option on a member that neither serves nor calls gRPC', async () => {
    const module = await plain();
    // No options: the member registers no plugin, exactly as before D15.
    expect(module.transportPlugins()).toEqual([]);
    // A `grpc` option compiles against the loose type and throws at start:
    // the message names the option and the file the developer removes it from.
    expect(() => module.transportPlugins({ grpc: {} })).toThrow(TypeError);
    expect(() => module.transportPlugins({ grpc: {} })).toThrow(/grpc/);
    expect(() => module.transportPlugins({ grpc: {} })).toThrow(/setu\.config\.ts/);
    expect(() => module.transportPlugins({ grpc: { clientInterceptors: [] } })).toThrow(
      /does not use gRPC/,
    );
    // The refusal is the module's own, not `GrpcPlugin`'s: the fixture imports
    // no gRPC plugin at all, so a bad interceptor never reaches a factory.
    const source = await readFile(
      join(import.meta.dirname, 'transport-options-plain.fixture.ts'),
      'utf8',
    );
    expect(source).not.toContain("from '@setu-ts/grpc-plugin'");
    expect(source).toContain('if (options.grpc !== undefined)');
  });
});

describe('the config detector finds the call with an argument', () => {
  // `setu check` and `setu sync` find the module through
  // `strictlyCalledOutsideImports`, whose pattern is `transportPlugins\s*\(`:
  // a call WITH an argument matches, so a config that passes options is still
  // read as wiring the module.
  it('reads transportPlugins({ grpc: {} }) as a call', () => {
    expect(
      strictlyCalledOutsideImports('...transportPlugins({ grpc: {} }),\n', 'transportPlugins'),
    ).toBe(true);
  });

  it('reads a multi-line transportPlugins call with options as a call', () => {
    expect(
      strictlyCalledOutsideImports(
        [
          'const plugins = [',
          '  ...transportPlugins({',
          '    grpc: { clientInterceptors: [x] },',
          '  }),',
          '];',
          '',
        ].join('\n'),
        'transportPlugins',
      ),
    ).toBe(true);
  });
});
