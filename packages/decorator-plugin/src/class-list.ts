import { optionChecks } from '@setu-ts/common';
import type { Constructor } from '@setu-ts/common';

const checks = optionChecks('decorator-plugin');

/**
 * Reads a list of classes, as `DecoratorPlugin` and `@Module` receive them.
 *
 * @param name - The option's name, for the message
 * @param value - The list as given
 * @returns A copy of the list, or `undefined` when left out
 * @throws {TypeError} When it is not a list, or an entry is not a class
 * @since 0.15.0
 * @internal
 */
export function readClasses(
  name: string,
  value: readonly Constructor[] | undefined,
): readonly Constructor[] | undefined {
  // A class is a function with a construct signature, which the check cannot name.
  const classes = checks.functionList(
    name,
    value as readonly ((...args: never[]) => unknown)[] | undefined,
  ) as readonly Constructor[] | undefined;
  const wrong = classes?.findIndex((entry) => !isConstructible(entry)) ?? -1;
  if (wrong !== -1) {
    throw new TypeError(
      `decorator-plugin: '${name}[${wrong}]' must be a class; received a function that cannot be constructed`,
    );
  }
  return classes;
}

/** Whether `new` accepts the function. The function itself is not run. */
function isConstructible(entry: Constructor): boolean {
  try {
    Reflect.construct(Object, [], entry);
    return true;
  } catch {
    return false;
  }
}
