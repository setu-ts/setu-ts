import { describe, expect, it } from 'vitest';
import { generateSchema, shadowsModuleShapes } from '../../../src/schematics/schema.ts';
import { deriveNames } from '../../../src/utils/names.ts';
import { options, gateOf } from './_shared.ts';

describe('schema schematic', () => {
  it('requires validation and creates a fresh shared shape', () => {
    expect(gateOf('schema')).toBe('validation-plugin');
    const [file] = generateSchema(deriveNames('price'), options(['validation-plugin']));
    expect(file?.path).toBe('src/shared/schemas/price.schemas.ts');
    expect(file?.contents).toContain("import { z } from 'zod'");
    expect(file?.contents).toContain('export const Price = z.strictObject({})');
    expect(file?.contents).toContain('export type Price = z.infer<typeof Price>');
    expect(file?.managed).toBeUndefined();
  });
  it('places a new subresource shape beside the module shapes', () => {
    const [file] = generateSchema(deriveNames('price'), { ...options(), targetModule: 'invoices' });
    expect(file?.path).toBe('src/modules/invoices/price.schemas.ts');
  });

  // The module's own shapes live in `<module>.schemas.ts`; a schema named for
  // the same concept in either direction — singular beside plural or plural
  // beside singular — would write a second file for one concept. The reverse
  // rows (schema plural beside module singular) drive the `plurals(schema)`
  // clause, which no case exercised before.
  it.each([
    ['orders', 'orders'],
    ['order', 'orders'],
    ['orders', 'order'],
    ['box', 'boxes'],
    ['category', 'categories'],
    ['categories', 'category'],
  ])('shadows the module shapes for schema %s beside module %s', (schema, module) => {
    expect(shadowsModuleShapes(schema, module)).toBe(true);
  });

  it.each([
    ['order-line', 'orders'],
    ['orders', 'inventory'],
    ['categories', 'categor'],
  ])('allows schema %s beside module %s', (schema, module) => {
    expect(shadowsModuleShapes(schema, module)).toBe(false);
  });
});
