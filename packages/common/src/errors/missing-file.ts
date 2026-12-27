function classify(error: unknown, unreachable: boolean): boolean {
  if (typeof error !== 'object' || error === null) return false;
  try {
    const { code, name } = error as { readonly code?: unknown; readonly name?: unknown };
    return (
      name === 'NotFound' ||
      code === 'ENOENT' ||
      code === 'ENOTDIR' ||
      (unreachable && (code === 'ENAMETOOLONG' || code === 'ELOOP' || code === 'EINVAL'))
    );
  } catch {
    return false;
  }
}

/** Identifies a missing file or directory component.
 * @param error - The filesystem failure
 * @returns Whether the requested file was missing
 * @since 0.15.0
 */
export function isMissingFileError(error: unknown): boolean {
  return classify(error, false);
}

/** Identifies a missing file or a path that cannot be resolved.
 * @param error - The filesystem failure
 * @returns Whether the requested path could not be reached
 * @since 0.15.0
 */
export function isUnreachablePathError(error: unknown): boolean {
  return classify(error, true);
}
