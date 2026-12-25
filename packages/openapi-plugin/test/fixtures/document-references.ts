/** Checks on the references of a finished document, for tests over many schemas. */
import type { OpenApiDocument } from '../../src/index.ts';

const PREFIX = '#/components/schemas/';

/** Every `$ref` below `node`. */
function references(node: unknown): string[] {
  if (node === null || typeof node !== 'object') return [];
  return Object.entries(node).flatMap(([key, value]) =>
    key === '$ref' && typeof value === 'string' ? [value] : references(value),
  );
}

/**
 * What is wrong with a document's references: a bare `#`, one that names no
 * component, or a component that is only a reference back to itself.
 */
export function brokenReferences(document: OpenApiDocument): string[] {
  const components = document.components?.schemas ?? {};
  const problems = references(document).filter(
    (ref) => !ref.startsWith(PREFIX) || !(ref.slice(PREFIX.length) in components),
  );
  for (const name of Object.keys(components)) {
    const seen = new Set<string>();
    let current: string | undefined = name;
    while (current !== undefined && !seen.has(current)) {
      seen.add(current);
      const ref: string | undefined = components[current]?.$ref;
      current = ref?.slice(PREFIX.length);
    }
    if (current !== undefined) problems.push(`${name} refers to itself`);
  }
  return problems;
}
