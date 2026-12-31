/**
 * Tells which installed copy of this package decorated a class.
 *
 * Every copy uses the class's one metadata object, and each copy keeps its own
 * metadata store. A class decorator therefore marks the metadata object with
 * its copy's identity (`markCopy`), as does a copy that takes the pending writes of
 * a class's methods, and `DecoratorPlugin` refuses a class that another copy
 * marked. A method decorator does not mark: every copy can read its write.
 *
 * Internal: not exported from the package barrel.
 *
 * @module
 * @since 0.15.0
 */
import type { Constructor } from '@setu-ts/common';

import { className } from '../internal.ts';
import { constructorChain, ownCarrier, ownCopies, ownPending, THIS_COPY } from './pending.ts';

/**
 * The version text a refusal prints for one copy entry. The list is foreign
 * data — read defensively, so anything but a string prints `unknown version`.
 */
function foreignVersion(entry: unknown): string {
  if (typeof entry !== 'object' || entry === null) {
    return 'unknown version';
  }
  const version = (entry as { readonly version?: unknown }).version;
  return typeof version === 'string' ? version : 'unknown version';
}

/**
 * The refusal {@linkcode assertSameCopy} throws. Deliberately NOT exported
 * from the package barrel: no consumer can act on the type — only on the
 * message, which names the remedy.
 */
export class DecoratorCopyError extends Error {
  /** A stable `name`, so a `catch` can branch without string matching. */
  override readonly name = 'DecoratorCopyError';

  /**
   * @param owner - The class whose own metadata names another copy
   * @param target - The class the plugin was about to read
   * @param version - The other copy's version, as far as it can be read
   */
  constructor(owner: Constructor, target: Constructor, version: string) {
    const decorated =
      owner === target
        ? `Class '${className(owner)}'`
        : `Class '${className(owner)}', a base class of '${className(target)}',`;
    super(
      `${decorated} is decorated by another installed copy of @setu-ts/decorator-plugin ` +
        `(${version}), so this copy cannot read its decorators. ` +
        'Install one version of @setu-ts/decorator-plugin.',
    );
  }
}

/**
 * Refuses a class, or a base class of it, that another installed copy
 * decorated: its own copy list names another copy; or its pending writes are
 * taken and no copy says so, which is how a version before 0.15.0 leaves it.
 *
 * Such a version leaves no trace on a class that has class decorators only, and
 * no copy leaves one on a frozen metadata object.
 *
 * @param target - The class the plugin is about to read
 * @throws {DecoratorCopyError} When another installed copy decorated the class
 */
export function assertSameCopy(target: Constructor): void {
  for (const owner of constructorChain(target)) {
    const carrier = ownCarrier(owner);
    if (carrier === null) {
      continue;
    }
    const copies = ownCopies(carrier);
    if (copies !== null) {
      const foreign = copies.find((entry) => entry !== THIS_COPY);
      if (foreign !== undefined) {
        throw new DecoratorCopyError(owner, target, foreignVersion(foreign));
      }
      continue;
    }
    const pending = ownPending(carrier);
    if (pending?.length === 0 && Object.isExtensible(carrier)) {
      throw new DecoratorCopyError(owner, target, 'a version before 0.15.0');
    }
  }
}
