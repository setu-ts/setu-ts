/**
 * JWT-claim-based tenant resolver.
 *
 * @module
 */
import type { IRequest, ITenant, ITenantResolver } from '@setu-ts/common';
import { none, type Option, some } from '@setu-ts/common';
import type { ILogger } from '@setu-ts/common';
import type { JwtDecode, JwtResolverOptions } from '../interfaces/index.ts';
import { readJwtOptions } from '../option-values.ts';

/** The kind of a value a tenant claim must not be, without the value itself. */
function valueKind(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'string') return value === '' ? 'an empty string' : 'text';
  if (typeof value === 'number') return Number.isNaN(value) ? 'NaN' : 'a number';
  if (typeof value === 'object') return Array.isArray(value) ? 'a list' : 'an object';
  return `a ${typeof value}`;
}

/** The header whose requests a shared cache answers only when the response allows it. */
const AUTHORIZATION_HEADER = 'authorization';

/**
 * Resolves the tenant id from a claim in an unverified JWT payload.
 *
 * The claim names a tenant when it is a non-empty string, or a safe whole number
 * of at least 0 that is not negative zero (its decimal text becomes the
 * tenant id). A token without the claim resolves no tenant; any other claim
 * resolves none either and is logged once per
 * resolver and kind of value, never the value itself.
 *
 * **Security note:** This resolver uses **unverified** decode — tenant identity
 * is taken from an unsigned token claim. An application using this without
 * auth middleware must understand a client could spoof the tenant claim.
 *
 * @example
 * ```typescript
 * const resolver = new JwtResolver({ claim: 'tenant_id' });
 * const result = await resolver.resolve(request);
 * // => some({ id: 'acme' })  when payload has tenant_id='acme'
 * ```
 */
export class JwtResolver implements ITenantResolver {
  private readonly claimName: string;
  private readonly headerName: string;
  /**
   * The header the token is read from, when it is not `Authorization`.
   *
   * A shared cache stores the answer to a request carrying `Authorization` only
   * when the response allows it with `public`, `s-maxage` or `must-revalidate`.
   * `Vary` does not keep the tenants of such a response apart: its URL or host
   * has to name the tenant.
   *
   * @since 0.15.0
   */
  readonly varyHeaders?: readonly string[];

  /** The options object; its `decode` is called on it. */
  private readonly options: JwtResolverOptions & { readonly decode: JwtDecode };
  private readonly logger: ILogger | undefined;
  private readonly warned = new Set<string>();

  /**
   * @param options - The claim, the header name and the decode function;
   *   `decode` is awaited and called on this object
   * @param logger - Receives one `warn` per kind of malformed claim (since 0.15.0)
   * @throws {TypeError} When the claim is not clean text, the header name is not an HTTP
   *   header name, or `decode` is not a function
   */
  constructor(options: JwtResolverOptions & { readonly decode: JwtDecode }, logger?: ILogger) {
    const checked = readJwtOptions(options);
    this.claimName = checked?.claim ?? 'tenant_id';
    this.headerName = checked?.headerName ?? 'authorization';
    if (this.headerName.toLowerCase() !== AUTHORIZATION_HEADER) {
      this.varyHeaders = [this.headerName];
    }
    this.options = options;
    this.logger = logger;
  }

  /** One `warn` per resolver and kind of value; the value itself is never written. */
  private noTenant(kind: string, where: string): void {
    const message =
      "multi-tenancy-plugin: the 'jwt.decode' callback returned no tenant " +
      `${where}: a tenant claim is a non-empty string or a non-negative whole number; ` +
      `received ${kind}.`;
    if (this.warned.has(kind)) {
      this.logger?.debug(message);
      return;
    }
    this.warned.add(kind);
    this.logger?.warn(message);
  }

  /**
   * Resolve the tenant id from the configured JWT claim.
   */
  async resolve(request: IRequest): Promise<Option<ITenant>> {
    const rawHeader = request.headers.get(this.headerName);
    if (!rawHeader) return none();

    // Extract the token from "Bearer <token>" or use the raw header value.
    let token: string;
    if (rawHeader.startsWith('Bearer ') || rawHeader.startsWith('bearer ')) {
      token = rawHeader.slice(7);
    } else {
      token = rawHeader;
    }

    if (!token) return none();

    // The decode answer is awaited, so a decode that resolves works too.
    const payload: unknown = await this.options.decode(token);
    // No payload: the token is malformed, and no tenant is named.
    if (payload === null || payload === undefined) return none();

    if (typeof payload !== 'object' || Array.isArray(payload)) {
      this.noTenant(valueKind(payload), 'as the payload');
      return none();
    }
    // The payload is a non-array object here; its own properties are the claims.
    const record = payload as Readonly<Record<string, unknown>>;
    const claim: unknown = Object.hasOwn(record, this.claimName)
      ? record[this.claimName]
      : undefined;

    if (typeof claim === 'string' && claim !== '') {
      return some({ id: claim });
    }
    if (
      typeof claim === 'number' &&
      Number.isSafeInteger(claim) &&
      claim >= 0 &&
      !Object.is(claim, -0)
    ) {
      return some({ id: String(claim) });
    }
    // A token without the claim names no tenant; that is not a malformed claim.
    if (claim === undefined) return none();
    this.noTenant(valueKind(claim), `in the '${this.claimName}' claim`);
    return none();
  }
}
