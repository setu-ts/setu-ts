/** Searches the thrown object and up to four causes, stopping on cycles or unreadable properties. */
export function findErrorInChain(
  error: unknown,
  matches: (entry: Readonly<Record<string, unknown>>) => boolean,
): boolean {
  const seen = new Set<object>();
  let current = error;
  for (let depth = 0; depth < 5; depth++) {
    if (current === null || typeof current !== 'object' || seen.has(current)) break;
    seen.add(current);
    const entry = current as Record<string, unknown>;
    try {
      if (matches(entry)) return true;
      current = entry.cause;
    } catch {
      break;
    }
  }
  return false;
}
