/**
 * The lower of two body limits, where an absent limit means "no limit". A
 * route's limit assigned a second time may only lower the bound, so a version
 * that changes during the request never widens what the body may be.
 *
 * @module
 */

/** What a refusal at a route's own limit names as the setting. */
export const ROUTE_LIMIT_NAME = "the route's maxBodyBytes";

/**
 * Returns the lower of two optional limits.
 *
 * @param current - The limit in force, or `undefined` for none
 * @param incoming - The limit now asked for, or `undefined` for none
 * @returns The lower limit, or `undefined` when neither is set
 */
export function lowerBound(
  current: number | undefined,
  incoming: number | undefined,
): number | undefined {
  if (current === undefined) return incoming;
  return incoming === undefined ? current : Math.min(current, incoming);
}
