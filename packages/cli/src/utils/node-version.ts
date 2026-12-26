/** What both executables check at startup: the Node floor, the supported range and the working directory. @module */

/**
 * The Node engine range declared by both CLI executables.
 * @since 0.14.1
 */
export const SUPPORTED_NODE = '^22.23.4 || ^24.22.1 || >=26.12.1';

/**
 * Node startup floor. The OpenTelemetry JS 3.x packages installed by
 * `setu add telemetry` declare `engines.node >=22.15.0`.
 * @since 0.14.1
 */
export const HARD_FLOOR_NODE = '22.15.0';

/**
 * Checks the declared startup floor before command modules can be loaded.
 *
 * @param version - Host Node version without a leading v
 * @returns Whether the recognizable numeric version is below the floor
 * @since 0.14.1
 */
export function isNodeBelowFloor(version: string): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(version);
  if (match === null) return false;
  const actual = match.slice(1, 4).map(Number);
  const floor = HARD_FLOOR_NODE.split('.').map(Number);
  for (const index of [0, 1, 2]) {
    if (actual[index] !== floor[index]) return actual[index]! < floor[index]!;
  }
  return false;
}

/**
 * Selects the shared startup refusal before either executable loads command modules.
 *
 * @param versions - Host process versions; a Bun version bypasses the Node floor
 * @param isDeno - Whether this host is Deno
 * @returns The exact refusal below the floor, or no refusal for other hosts
 * @example
 * nodeFloorRefusal({ node: '22.15.0' }, false); // undefined
 * @since 0.14.1
 */
export function nodeFloorRefusal(
  versions: Readonly<Record<string, string | undefined>>,
  isDeno: boolean,
): string | undefined {
  const version = versions.node;
  if (versions.bun !== undefined || isDeno || version === undefined || !isNodeBelowFloor(version))
    return undefined;
  return `setu needs Node ${HARD_FLOOR_NODE} or newer; this is Node ${version}. Supported: ${SUPPORTED_NODE}.`;
}

/**
 * Checks that the working directory can be read, before command modules that
 * read it while they load.
 *
 * @param cwd - Reads the working directory, throwing when it is gone
 * @returns The refusal to print, or `undefined` when the directory can be read
 * @example
 * workingDirectoryRefusal(() => process.cwd()); // undefined
 * @since 0.15.0
 */
export function workingDirectoryRefusal(cwd: () => string): string | undefined {
  try {
    cwd();
    return undefined;
  } catch (cause) {
    return cause instanceof Error && 'code' in cause && cause.code === 'ENOENT'
      ? 'The current directory no longer exists; change to one that does and run setu again.'
      : `The current directory cannot be read: ${cause instanceof Error ? cause.message : String(cause)}`;
  }
}

/**
 * Tests a host version against the supported Node release lines.
 *
 * @param version - Node's three-component version, without a leading v
 * @returns Whether the version satisfies SUPPORTED_NODE
 * @since 0.14.1
 */
export function isSupportedNode(version: string): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (match === null) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  return SUPPORTED_NODE.split(' || ').some((range) => {
    const lower = /^(\^|>=)(\d+)\.(\d+)\.(\d+)$/.exec(range)!;
    const lowerMajor = Number(lower[2]);
    const lowerMinor = Number(lower[3]);
    const lowerPatch = Number(lower[4]);
    if (lower[1] === '^' && major !== lowerMajor) return false;
    return (
      major > lowerMajor ||
      (major === lowerMajor &&
        (minor > lowerMinor || (minor === lowerMinor && patch >= lowerPatch)))
    );
  });
}
