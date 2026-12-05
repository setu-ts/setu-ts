import { describe, expect, it } from 'vitest';
import { deriveNames } from '../../../src/utils/names.ts';
import { generatePolicy } from '../../../src/schematics/policy.ts';
import { getSchematic } from '../../../src/schematics/registry.ts';
import { hostSeamSpecs, scanSeamSpecs } from '../../../src/seams/registry.ts';
import { gateOf, options } from './_shared.ts';

describe('policy schematic', () => {
  const files = generatePolicy(deriveNames('rate-limit'), options());
  const [file] = files;

  it('emits exactly one file, at src/policies/rate-limit.policy.ts', () => {
    expect(files).toHaveLength(1);
    expect(file.path).toBe('src/policies/rate-limit.policy.ts');
  });

  it('is registered and ungated, so it works on a stock full-stack scaffold', () => {
    expect(getSchematic('policy')).toBeDefined();
    expect(gateOf('policy')).toBeUndefined();
    expect(getSchematic('policy')?.requiresPluginWhen).toBeUndefined();
  });

  it('exports the <camel>Policy factory typed as kernel middleware', () => {
    expect(file.contents).toContain("import type { MiddlewareFunction } from '@setu-ts/common';");
    expect(file.contents).toContain('export function rateLimitPolicy(): MiddlewareFunction');
  });

  it('lets every request through until the application writes its check', () => {
    expect(file.contents).toContain('return async (_ctx, next) => {\n    await next();\n  };');
  });

  it('shows the pagePolicies entry and the kernel-route use, and says it is not global', () => {
    expect(file.contents).toContain(
      "'routes/_app/orders._index': { on: 'action', middleware: [rateLimitPolicy()] },",
    );
    expect(file.contents).toContain('middleware: [rateLimitPolicy()],');
    expect(file.contents).toContain('use\n * `setu generate middleware`.');
  });

  it('is not a seam: no barrel lists src/policies/ and setu check asks for none', () => {
    const all = new Set(['react-router-plugin', 'decorator-plugin', 'queue-plugin']);
    for (const spec of [...scanSeamSpecs(all), ...hostSeamSpecs(all)])
      expect(spec.dir).not.toBe('src/policies');
  });
});
