/**
 * The call test `setu check` used before it parsed `setu.config.ts`, kept as the
 * parity oracle the parser-backed classifier is compared against.
 *
 * @module
 */
import { referenceMask } from '../../src/diagnostics/reference-mask.ts';
import { withoutImports } from '../../src/diagnostics/modules.ts';

/**
 * Tests a call in code outside import declarations, as the pre-parser check did.
 *
 * @param config - The config source
 * @param symbol - The called name
 * @returns Whether it is called, or undefined when the source cannot be classified
 */
export function calledOutsideImports(config: string, symbol: string): boolean | undefined {
  const code = withoutImports(referenceMask(config));
  // Identifier-aware boundaries: `\b` treats `$` as a non-word character, so it
  // neither matches before `$name` nor stops `$Name(` matching `Name(`.
  return code === undefined
    ? undefined
    : new RegExp(`(?<![\\w$])${symbol.replaceAll('$', () => '\\$')}\\s*\\(`).test(code);
}
