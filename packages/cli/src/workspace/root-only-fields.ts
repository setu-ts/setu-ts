/**
 * The `package.json` fields npm and Bun read from the workspace root only.
 *
 * @module
 */

import type { TargetRuntime } from '../constants.ts';

/** The fields each package manager ignores in a member. */
const ROOT_ONLY_FIELDS: Readonly<Partial<Record<TargetRuntime, readonly string[]>>> = {
  node: ['overrides', 'allowScripts'],
  bun: ['overrides', 'resolutions', 'trustedDependencies'],
};

/** Where npm looks up a `$name` reference, in its order. */
const REFERENCE_FIELDS = [
  'devDependencies',
  'optionalDependencies',
  'dependencies',
  'peerDependencies',
];

/** Replaces each `$name` with the version the project declares for that package. */
function withoutReferences(value: unknown, manifest: Readonly<Record<string, unknown>>): unknown {
  if (typeof value === 'string' && value.startsWith('$')) {
    for (const field of REFERENCE_FIELDS) {
      const spec = (manifest[field] as Record<string, unknown> | undefined)?.[value.slice(1)];
      if (typeof spec === 'string') return spec;
    }
    return value;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, withoutReferences(entry, manifest)]),
  );
}

/** A project's manifest without the root's fields, and those fields. */
export interface RootOnlyFields {
  /** The fields the root manifest takes, in the project's order; empty when it has none. */
  readonly fields: Readonly<Record<string, unknown>>;
  /** What the member keeps. */
  readonly member: Readonly<Record<string, unknown>>;
}

/**
 * Splits off what only a workspace root's `package.json` may say.
 *
 * A `$name` version refers to a dependency of the manifest it stands in, so it is written out as
 * the version the project declares: the root does not have that dependency.
 *
 * @param manifest - The project's own `package.json`
 * @param runtime - The workspace's runtime
 * @returns The root's fields and the member's manifest without them
 */
export function splitRootOnlyFields(
  manifest: Readonly<Record<string, unknown>>,
  runtime: TargetRuntime,
): RootOnlyFields {
  const taken = ROOT_ONLY_FIELDS[runtime] ?? [];
  const entries = Object.entries(manifest);
  return {
    fields: Object.fromEntries(
      entries
        .filter(([key]) => taken.includes(key))
        .map(([key, value]) => [key, withoutReferences(value, manifest)]),
    ),
    member: Object.fromEntries(entries.filter(([key]) => !taken.includes(key))),
  };
}
