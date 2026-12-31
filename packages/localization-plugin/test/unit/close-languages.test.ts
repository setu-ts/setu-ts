import { describe, expect, it } from 'vitest';
import { negotiateLocale } from '../../src/format/negotiate.ts';

describe('negotiateLocale with a close language', () => {
  it.each([
    [['en-GB'], ['de', 'en-US'], 'en-US'],
    [['pt'], ['en', 'pt-BR'], 'pt-BR'],
    [['fr-CH'], ['en', 'fr-FR'], 'fr-FR'],
    [['zh-TW'], ['en', 'zh-Hans', 'zh-Hant'], 'zh-Hant'],
    [['zh-HK'], ['en', 'zh-CN', 'zh-TW'], 'zh-TW'],
    [['zh-CN'], ['en', 'zh-Hant', 'zh-Hans'], 'zh-Hans'],
    [['zh-TW'], ['en', 'zh', 'zh-Hant'], 'zh-Hant'],
    [['sr-Latn'], ['en', 'sr', 'sr-Latn-RS'], 'sr-Latn-RS'],
    // Never simplified Chinese for a reader of traditional Chinese.
    [['zh-TW'], ['en', 'zh-CN'], undefined],
    // An exact or shorter tag wins over a neighbour.
    [['pt-PT'], ['pt-BR', 'pt'], 'pt'],
    [['en-GB'], ['en-US', 'en-GB'], 'en-GB'],
    // The visitor's order of languages counts before closeness.
    [['en-GB', 'de'], ['de', 'en-US'], 'en-US'],
    [['es', 'en-GB'], ['de', 'en-US'], 'en-US'],
    // Of several neighbours: the one named later, then the same region.
    [['es-AR', 'es-419', 'es'], ['es-ES', 'es-419'], 'es-419'],
    [['en-AU', 'fr', 'en-GB'], ['en-US', 'en-GB'], 'en-GB'],
    [['zh-Hant-HK'], ['zh-TW', 'zh-HK'], 'zh-HK'],
    [['en-AU', 'en_GB', 'x'.repeat(200)], ['en-US', 'en-GB'], 'en-US'],
    // Only one script of the language offered: as before.
    [['sr-Latn'], ['en', 'sr'], 'sr'],
    // No language named.
    [['und', 'und-TW'], ['en', 'zh-Hant'], undefined],
    [['nl'], ['en', 'de'], undefined],
  ])('%j among %j gives %s', (candidates, supported, expected) => {
    expect(negotiateLocale(candidates, supported)).toBe(expected);
  });

  it('skips a neighbour the visitor refused by name', () => {
    expect(negotiateLocale(['en-GB'], ['de', 'en-US'], ['en-US'])).toBeUndefined();
    expect(negotiateLocale(['en-GB'], ['de', 'en-US', 'en-AU'], ['en-US'])).toBe('en-AU');
    expect(negotiateLocale(['en-GB'], ['de', 'en-US'], ['*'])).toBe('en-US');
  });
});
