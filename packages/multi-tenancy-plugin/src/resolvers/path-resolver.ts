/**
 * Path-segment-based tenant resolver.
 *
 * @module
 */
import type { IRequest, ITenant, ITenantResolver } from '@setu-ts/common';
import { none, type Option, some } from '@setu-ts/common';
import type { PathResolverOptions } from '../interfaces/index.ts';
import { readPathOptions } from '../option-values.ts';

/**
 * Extracts the tenant id from the given path segments at the specified index.
 *
 * Returns the decoded segment when non-empty, otherwise `null`. A segment that
 * cannot be decoded yields `null`. This pure function allows every branch of
 * the extraction logic to be tested directly.
 *
 * @internal
 */
export function extractPathTenant(segments: string[], index: number): string | null {
  if (index < 0 || index >= segments.length) return null;
  const segment = segments[index];
  if (!segment) return null;
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

/**
 * Resolves the tenant id from a segment of `request.path`.
 */
export class PathResolver implements ITenantResolver {
  private readonly segmentIndex: number;

  /**
   * @param options - The segment index; refused unless it is a whole number of at least 0
   * @throws {RangeError} When the segment index is not a whole number of at least 0
   */
  constructor(options?: PathResolverOptions) {
    this.segmentIndex = readPathOptions(options).segment ?? 0;
  }

  /**
   * Resolve the tenant id from a segment of `request.path`.
   */
  resolve(request: IRequest): Promise<Option<ITenant>> {
    const parts = request.path.split('/').filter(Boolean);
    const tenantId = extractPathTenant(parts, this.segmentIndex);
    return Promise.resolve(tenantId === null ? none() : some({ id: tenantId }));
  }
}
