/**
 * The one baggage allowlist gate, shared by inbound HTTP and every consumer
 * hop, so both fail the same way.
 *
 * @module
 * @internal
 */

/**
 * Keeps only the entries whose key the allowlist accepts. A predicate is
 * application code and can throw; a throwing predicate fails closed to `{}`,
 * on HTTP and on every consumer path alike.
 *
 * @param allowlist - The compiled allowlist, or `undefined` when baggage is off
 * @param entries - The parsed or delivered baggage entries
 * @returns The accepted entries, or `{}` when baggage is off or the predicate throws
 * @internal
 */
export function filterBaggage(
  allowlist: ((key: string) => boolean) | undefined,
  entries: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> {
  if (allowlist === undefined) return {};
  try {
    const accepted: Record<string, string> = {};
    for (const [key, value] of Object.entries(entries)) {
      if (allowlist(key)) accepted[key] = value;
    }
    return accepted;
  } catch {
    return {};
  }
}
