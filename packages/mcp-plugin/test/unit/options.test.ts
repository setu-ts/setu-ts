import { describe, it, expect } from 'vitest';
import { resolveOptions } from '../../src/options.ts';
import type { McpPluginOptions } from '../../src/options.ts';
import { McpPluginConfigurationError } from '../../src/errors.ts';
import { VERSION } from '../../src/version.ts';
import { declaration } from '../fixtures.ts';
describe('MCP options', () => {
  it('resolves defaults and snapshots input', () => {
    const input = { tools: [declaration] };
    const options = resolveOptions(input);
    expect(options).toEqual({
      tools: [declaration],
      path: '/mcp',
      legacy: 'stateless',
      serverInfo: { name: 'setu-mcp', version: VERSION },
      allowedOrigins: [],
      maxResultBytes: 1048576,
      timeoutMs: 30000,
    });
    expect(Object.isFrozen(options)).toBe(true);
    expect(options.tools).not.toBe(input.tools);
  });
  it('consumes every explicit setting', () => {
    const options: McpPluginOptions = {
      tools: [declaration],
      path: '/tools',
      legacy: 'reject',
      serverInfo: { name: 'demo', version: '1' },
      instructions: 'Use safely',
      allowedOrigins: ['https://client.test'],
      maxResultBytes: 50,
      timeoutMs: 40000,
    };
    expect(resolveOptions(options)).toEqual(options);
  });
  it.each([
    null,
    { tools: null },
    { path: null },
    { serverInfo: null },
    { legacy: null },
    { maxResultBytes: null },
    { allowedOrigins: null },
    { path: 'mcp' },
    { path: '//evil' },
    { path: '/mcp/' },
    { path: '/mcp?x' },
    { path: '/bad path' },
    { allowedOrigins: 'bad' },
    { allowedOrigins: ['not a url'] },
    { allowedOrigins: ['https://client.test/'] },
    { allowedOrigins: ['ftp://client.test'] },
    { maxResultBytes: 0 },
    { maxResultBytes: -1 },
    { maxResultBytes: 1.1 },
    { maxResultBytes: Infinity },
    { maxResultBytes: NaN },
    { maxResultBytes: 64 * 1024 * 1024 + 1 },
    { legacy: 'auto' },
    { serverInfo: {} },
    { instructions: 1 },
  ])('refuses malformed options %j', (bad) => {
    const input = bad === null ? null : { tools: [declaration], ...bad };
    expect(() => resolveOptions(input as unknown as McpPluginOptions)).toThrow(
      McpPluginConfigurationError,
    );
  });

  it.each([
    ['a promise', Promise.resolve({})],
    ['a Map', new Map()],
    ['a buffer view', new Uint8Array(1)],
  ])('refuses %s as the options object', (_kind, options) => {
    expect(() => resolveOptions(options as unknown as McpPluginOptions)).toThrow(
      McpPluginConfigurationError,
    );
  });

  it('reads each origin once and freezes the checked copy into the result', () => {
    const reads: number[] = [];
    const origins: unknown[] = ['https://a.test', 'https://b.test'];
    for (const index of [0, 1]) {
      Object.defineProperty(origins, index, {
        // The value changes on a second read, so this shows each is read once.
        get: () => {
          reads.push(index);
          if (index === 0 && reads.length > 1) return 'https://z.test';
          return index === 0 ? 'https://a.test' : 'https://b.test';
        },
        enumerable: true,
        configurable: true,
      });
    }
    const resolved = resolveOptions({ tools: [declaration], allowedOrigins: origins as never });
    // Each index was read once, and the value used is the value checked.
    expect(reads).toEqual([0, 1]);
    expect(resolved.allowedOrigins).toEqual(['https://a.test', 'https://b.test']);
    expect(resolved.allowedOrigins).not.toBe(origins);
    expect(Object.isFrozen(resolved.allowedOrigins)).toBe(true);
  });
});

it('allows omitted and empty declarations so markers can supply tools at bootstrap', () => {
  expect(resolveOptions({}).tools).toEqual([]);
  expect(resolveOptions({ tools: [] }).tools).toEqual([]);
});

it('preserves the declared string server identity without imposing an extra name/version grammar', () => {
  expect(
    resolveOptions({ tools: [declaration], serverInfo: { name: '', version: '' } }).serverInfo,
  ).toEqual({ name: '', version: '' });
});

it('accepts maxResultBytes exactly at the 64 MiB cap', () => {
  const cap = 64 * 1024 * 1024;
  expect(resolveOptions({ tools: [declaration], maxResultBytes: cap }).maxResultBytes).toBe(cap);
});

it.each([0, -1, 1.5, 600001, NaN, Infinity, null, '30000'])('refuses timeoutMs %s', (timeoutMs) => {
  expect(() =>
    resolveOptions({ tools: [declaration], timeoutMs } as unknown as McpPluginOptions),
  ).toThrow(McpPluginConfigurationError);
});
it.each([1, 600000])('accepts timeoutMs at the boundary %i', (timeoutMs) => {
  expect(resolveOptions({ tools: [declaration], timeoutMs }).timeoutMs).toBe(timeoutMs);
});
