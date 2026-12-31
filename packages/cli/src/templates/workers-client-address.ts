/** Where a Workers project reads a visitor's address. @module */

/**
 * The `HttpSecurityPlugin` option every generated Workers project carries.
 * Cloudflare overwrites the header, so a visitor cannot choose it. Without the
 * option there is no address, and a rate limit counts all visitors as one.
 */
export const WORKERS_CLIENT_ADDRESS =
  "ipSecurity: { trustProxy: true, ipHeader: 'CF-Connecting-IP' }";
