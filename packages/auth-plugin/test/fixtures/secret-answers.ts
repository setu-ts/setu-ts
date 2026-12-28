/** Answers of a secrets manager that are not "no such secret". */
export const UNUSABLE_ANSWERS: readonly (readonly [string, () => Promise<string>])[] = [
  ['denied access', () => Promise.reject(new Error('access denied'))],
  // A client may reject with a plain value.
  ['a failure that is no error', () => Promise.reject('closed')],
  ['a timeout', () => Promise.reject(new DOMException('timed out', 'TimeoutError'))],
  [
    'an error thrown at once',
    () => {
      throw new Error('closed');
    },
  ],
  ['an empty text', () => Promise.resolve('')],
  ['nothing', () => Promise.resolve(undefined as unknown as string)],
];
