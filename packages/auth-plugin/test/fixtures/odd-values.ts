/**
 * Values an application can supply by mistake where the plugin expects a user,
 * a name or a list of names. Suites iterate these tables, so a value added here
 * is tried at every entry.
 *
 * @module
 */

/** A user that cannot be used, and what the error says about it. */
export interface UnusableUser {
  readonly label: string;
  readonly user: unknown;
  readonly says: string;
}

const EMPTY_ID = 'it must be a non-empty string';

/** Everything `InvalidPrincipalError` is for. */
export const UNUSABLE_USERS: readonly UnusableUser[] = [
  { label: 'without an id', user: {}, says: `'id' is missing; ${EMPTY_ID}` },
  { label: 'with an empty id', user: { id: '' }, says: `'id' is an empty string; ${EMPTY_ID}` },
  { label: 'with a null id', user: { id: null }, says: `'id' is null; ${EMPTY_ID}` },
  { label: 'with a numeric id', user: { id: 42 }, says: "'id' is a number; use String(user.id)" },
  { label: 'with a bigint id', user: { id: 42n }, says: "'id' is a bigint; use String(user.id)" },
  { label: 'with a list as id', user: { id: ['u'] }, says: `'id' is an array; ${EMPTY_ID}` },
  ...(['roles', 'permissions', 'scopes'] as const).flatMap((member) => [
    {
      label: `with text ${member}`,
      user: { id: 'u', [member]: 'admin' },
      says: `'${member}' is a string; it must be an array of strings, like [name]`,
    },
    {
      label: `with null ${member}`,
      user: { id: 'u', [member]: null },
      says: `'${member}' is null; leave it out or use []`,
    },
    {
      label: `with a number in ${member}`,
      user: { id: 'u', [member]: ['a', 42] },
      says: `'${member}' contains a number; every entry must be a string`,
    },
    {
      label: `with a hole in ${member}`,
      user: { id: 'u', [member]: [undefined, 'a'] },
      says: `'${member}' contains missing; every entry must be a string`,
    },
  ]),
  {
    label: 'with text claims',
    user: { id: 'u', claims: 'x' },
    says: "'claims' is a string; it must be an object, or left out",
  },
  {
    label: 'with an actor that has no id',
    user: { id: 'u', actor: { id: 7 } },
    says: "'actor' has no usable id",
  },
];

/** Answers that are not an object at all. */
export const NOT_A_USER: readonly UnusableUser[] = [
  { label: 'text', user: 'alice', says: 'the user is a string' },
  { label: 'true', user: true, says: 'the user is a boolean' },
  { label: 'a number', user: 42, says: 'the user is a number' },
];

/** Values that are not a usable name. */
export const NOT_A_NAME: readonly (readonly [string, unknown])[] = [
  ['undefined', undefined],
  ['null', null],
  ['an empty string', ''],
  ['blanks', '  \t'],
  ['a number', 42],
  ['a list', ['admin']],
  ['an object', {}],
];

/** Values that are not a usable list of names. */
export const NOT_A_NAME_LIST: readonly (readonly [string, unknown])[] = [
  ['undefined', undefined],
  ['null', null],
  ['text', 'admin'],
  ['an empty list', []],
  ['a list with an empty string', ['admin', '']],
  ['a list with a number', [42]],
  // eslint-disable-next-line no-sparse-arrays -- a hole is one of the odd values
  ['a list with a hole', ['admin', ,]],
  ['an object', {}],
];
