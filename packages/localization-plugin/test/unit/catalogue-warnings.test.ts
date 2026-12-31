import { describe, expect, it } from 'vitest';
import { validateCatalogues, validateSupportedLocales } from '../../src/catalogue/validate.ts';
import { format } from '../../src/format/format.ts';

function warningsFor(catalogues: Record<string, unknown>): string[] {
  const warnings: string[] = [];
  const supported = validateSupportedLocales(Object.keys(catalogues));
  validateCatalogues(supported, catalogues, false, (message) => warnings.push(message));
  return warnings;
}

describe('catalogue warnings', () => {
  it('names a placeholder the default message does not have', () => {
    expect(
      warningsFor({
        en: { hello: 'Hello {name}', year: '{year}', bye: 'Bye {name}' },
        de: { hello: 'Hallo {nmae}', year: 'Jahr {year:plain}', bye: 'Tschüss' },
      }),
    ).toEqual([
      "localization-plugin: locale de uses placeholders the default locale's messages do not " +
        'have, so a visitor may see them as written: hello ({nmae}).',
    ]);
  });

  it('allows {count} where one side is a plural message', () => {
    const items = { one: 'one item', other: 'many items' };
    expect(
      warningsFor({
        en: { items, days: 'some days' },
        de: { items: '{count} Artikel', days: { one: '{count} Tag', other: '{count} Tage' } },
      }),
    ).toEqual([]);
  });

  it('names the plural forms a language uses and a message lacks', () => {
    const two = { one: 'a', other: 'b' };
    const [warning, ...rest] = warningsFor({
      en: { items: two },
      pl: { items: two },
      ar: { items: { ...two, zero: 'z', two: 't', few: 'f', many: 'm' } },
    });
    expect(warning).toContain('locale pl lacks plural forms its language uses');
    expect(warning).toContain('items (');
    for (const form of ['few', 'many']) expect(warning).toContain(form);
    expect(rest).toEqual([]);
  });

  it('is silent about forms used only for millions, and checks the default locale too', () => {
    const two = { one: 'a', other: 'b' };
    expect(warningsFor({ fr: { items: two }, es: { items: two }, ja: { items: two } })).toEqual([]);
    expect(warningsFor({ en: { items: { other: 'b' } } })).toEqual([
      expect.stringContaining('locale en lacks plural forms'),
    ]);
  });

  it('names ten keys and counts the rest', () => {
    const many = (text: string) =>
      Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`k${index}`, text]));
    const [warning] = warningsFor({ en: many('x'), de: many('{x}') });
    expect(warning).toContain('k9 ({x}) and 2 more.');
  });
});

describe('{name:plain}', () => {
  it('prints a number without grouping, in the digits of the language', () => {
    const values = { id: 1234567, year: 2026n, share: 1234.5, name: 'Ada', on: true };
    expect(format('Order {id:plain} of {year:plain}: {id}', values, 'en')).toBe(
      'Order 1234567 of 2026: 1,234,567',
    );
    expect(format('{share:plain} {name:plain} {on:plain}', values, 'de')).toBe('1234,5 Ada true');
    expect(format('{missing:plain} {id:other}', values, 'en')).toBe('{missing:plain} {id:other}');
  });
});
