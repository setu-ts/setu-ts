/** Configuration failures for MCP construction and bootstrap. @module */

/** A malformed option or a route that cannot be exposed as a tool.
 * @since 0.12.0
 */
export class McpPluginConfigurationError extends Error {
  /**
   * @param message - The configuration refusal
   * @param options - Optional error options, such as the original cause
   * @since 0.15.0
   */
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'McpPluginConfigurationError';
  }
}

/** Internal argument refusal sentinel; never carries caller values.
 * @since 0.12.0
 */
export class UnusableArgumentError extends Error {
  /**
   * @param argument - The argument name for a known argument, omitted when the
   *   arguments as a whole cannot be used
   * @param expected - What a known argument must be; when omitted with an
   *   argument name, the name is one the tool does not have
   * @since 0.15.0
   */
  constructor(argument?: string, expected?: string) {
    super(
      argument === undefined
        ? 'The tool received arguments it cannot use: expected an object.'
        : expected === undefined
          ? `The tool has no argument ${JSON.stringify(argument.slice(0, 64))}.`
          : `The argument "${argument}" cannot be used: expected ${expected}.`,
    );
    this.name = 'UnusableArgumentError';
  }

  /**
   * Refusal for an argument the tool does not have.
   * @param name - The unknown argument name, cut to 64 characters
   * @returns The refusal
   * @since 0.15.0
   */
  static unknown(name: string): UnusableArgumentError {
    return new UnusableArgumentError(name);
  }
}
