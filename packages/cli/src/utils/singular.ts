/**
 * The singular form of a module name, for the names a generated module gives one record.
 *
 * A wrong guess only gives a generated type an odd name, so this keeps to the
 * common English plurals and leaves a word it does not know unchanged or
 * without its `s`.
 *
 * @module
 */
import { deriveNames, type DerivedNames } from './names.ts';

/** Plurals no ending rule reads correctly. */
const IRREGULAR: Readonly<Record<string, string>> = {
  aliases: 'alias',
  atlases: 'atlas',
  biases: 'bias',
  caches: 'cache',
  canvases: 'canvas',
  children: 'child',
  cookies: 'cookie',
  feet: 'foot',
  gases: 'gas',
  lenses: 'lens',
  men: 'man',
  mice: 'mouse',
  movies: 'movie',
  niches: 'niche',
  people: 'person',
  shoes: 'shoe',
  women: 'woman',
};

/** Words that end in `s` and are already singular, or have no singular. */
const UNCHANGED: ReadonlySet<string> = new Set([
  'alias',
  'atlas',
  'aws',
  'bias',
  'canvas',
  'chaos',
  'cosmos',
  'dns',
  'gas',
  'gps',
  'https',
  'lens',
  'news',
  'series',
  'sms',
  'species',
]);

function singularWord(word: string): string {
  const irregular = Object.hasOwn(IRREGULAR, word) ? IRREGULAR[word] : undefined;
  if (irregular !== undefined) return irregular;
  if (word.length < 4 || UNCHANGED.has(word) || /(?:[^s]|ss|us|is|ics)$/.test(word)) return word;
  if (/[^aeiou]ies$/.test(word) && word.length > 4) return `${word.slice(0, -3)}y`;
  // boxes, addresses, branches, dishes, heroes, statuses; but houses and causes keep their `e`.
  if (/(?:ss|x|ch|sh|o|[^aeo]us)es$/.test(word)) return word.slice(0, -2);
  return word.slice(0, -1);
}

/**
 * Names one record of a module: `orders` gives `Order`, `user-profiles` gives `UserProfile`.
 *
 * @param names - The module's own names
 * @returns The names of one record; the module's own when it is already singular
 */
export function recordNames(names: DerivedNames): DerivedNames {
  const words = names.kebab.split('-');
  const last = words.pop() ?? '';
  return deriveNames([...words, singularWord(last)].join('-'));
}
