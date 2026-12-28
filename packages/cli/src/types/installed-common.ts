/** Checks that the project's `@setu-ts/common` has the interface the file fills. @module */
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { isMissingPath } from '../utils/filesystem-errors.ts';

/**
 * Reads the type declarations of the project's installed `@setu-ts/common`.
 *
 * @param root - Absolute project root
 * @returns The declarations, or `undefined` when the package is not installed
 */
export type CommonDeclarationsReader = (root: string) => Promise<string | undefined>;

/**
 * Looks in each `node_modules` from the project upwards, as TypeScript does.
 * Node's own `require` lookup also reads `NODE_PATH`, which package managers
 * set, and could answer with a copy the project does not have.
 */
export const readCommonDeclarations: CommonDeclarationsReader = async (root) => {
  for (let dir = root; ; dir = dirname(dir)) {
    try {
      return await readFile(join(dir, 'node_modules/@setu-ts/common/dist/index.d.ts'), 'utf8');
    } catch (cause) {
      if (!isMissingPath(cause)) throw cause;
    }
    if (dir === dirname(dir)) return undefined;
  }
};

/**
 * Explains why a generated file would check nothing in this project.
 *
 * An older `@setu-ts/common` has no `AppRoutes`, so the file would declare a new
 * interface that nothing reads, and every wrong name would still compile.
 *
 * @param root - Absolute project root
 * @param read - Reads the installed declarations
 * @returns The refusal, or `undefined` when the package has the interface
 */
export async function missingRouteTypes(
  root: string,
  read: CommonDeclarationsReader = readCommonDeclarations,
): Promise<string | undefined> {
  const declarations = await read(root);
  if (declarations === undefined) {
    return (
      '@setu-ts/common is not installed in this project, and the route names are checked through it. ' +
      'Run `setu add common` if the project does not depend on it yet, then install its packages.'
    );
  }
  return /\bAppRoutes\b/.test(declarations)
    ? undefined
    : 'The installed @setu-ts/common cannot check route names; update the @setu-ts packages.';
}
