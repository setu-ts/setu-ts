/**
 * Reads the yes-or-no answer of an application's store.
 *
 * Internal: never exported from the package barrel.
 *
 * @module
 */

/**
 * A database may answer with a row count, a result object or text such as `'f'`.
 * Each needs its own reading, which only the store knows, so nothing but a
 * boolean is read as an answer.
 *
 * @param answer - What the store answered
 * @param method - The store method and field, as the application writes it
 * @returns The answer
 * @throws {TypeError} When the answer is not a boolean, naming the method and never the value
 */
export function storeAnswer(answer: unknown, method: string): boolean {
  if (typeof answer === 'boolean') return answer;
  throw new TypeError(
    `auth-plugin: ${method} must be true or false, not a number, text or a database result. ` +
      'For a row count, answer count === 1.',
  );
}
