/**
 * Reads the yes-or-no answer of an application's store.
 *
 * Internal: never exported from the package barrel.
 *
 * @module
 */

/**
 * A database client answers a write with a row count or a result object. Neither
 * says whether the row was written, so only a boolean is read as an answer.
 *
 * @param answer - What the store answered
 * @param method - The store method, as the application writes it
 * @returns The answer
 * @throws {TypeError} When the answer is not a boolean, naming the method and never the value
 */
export function storeAnswer(answer: unknown, method: string): boolean {
  if (typeof answer === 'boolean') return answer;
  throw new TypeError(
    `auth-plugin: ${method} must answer true or false. A database returns a row count: ` +
      'answer count === 1.',
  );
}
