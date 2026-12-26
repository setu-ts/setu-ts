/**
 * The log line that says which broker the plugin connected to.
 *
 * @module
 */

/** The plugin options that say where a broker is; which exist depends on its kind. */
export interface ConnectionOptions {
  readonly url?: unknown;
  readonly brokers?: unknown;
  readonly client?: unknown;
}

/**
 * Reduces a broker address to scheme, host and port. User, password, path and
 * query are left out, because each of them can hold a credential. An address
 * whose password makes it unreadable as a URL is not shown at all.
 */
function publicAddress(address: string): string {
  const hasScheme = address.includes('://');
  try {
    const url = new URL(hasScheme ? address : `broker://${address}`);
    // An `@` after the host means part of the password was read as a path.
    if (url.host === '' || `${url.pathname}${url.search}${url.hash}`.includes('@')) {
      return '(address not shown)';
    }
    return hasScheme ? `${url.protocol}//${url.host}` : url.host;
  } catch {
    return '(address not shown)';
  }
}

/**
 * Builds the line logged after a successful connect.
 *
 * @param pluginName - The plugin instance's name
 * @param brokerType - The configured broker kind
 * @param options - The plugin options, of which only addresses are read
 * @returns The line, without any credential
 */
export function connectionLine(
  pluginName: string,
  brokerType: string,
  options: ConnectionOptions,
): string {
  const base = `${pluginName}: connected to ${brokerType}`;
  if (options.client !== undefined) return `${base} through the given client`;
  const configured = Array.isArray(options.brokers) ? options.brokers : [options.url];
  const addresses = configured
    .filter((address): address is string => typeof address === 'string' && address !== '')
    .map(publicAddress);
  return addresses.length === 0 ? base : `${base} at ${addresses.join(', ')}`;
}
