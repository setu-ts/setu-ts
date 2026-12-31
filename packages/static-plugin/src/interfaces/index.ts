/**
 * Static file serving plugin interfaces.
 *
 * @module
 */

import type { HandlerResult, IFileSystem, IRequestContext } from '@setu-ts/common';

/**
 * Options for configuring the StaticPlugin.
 *
 * @since 0.1.0
 */
export type StaticPluginOptions = {
  /**
   * Required. The filesystem directory to serve files from.
   */
  root: string;

  /**
   * Filesystem for direct StaticFilesService construction. The plugin uses the runtime filesystem.
   */
  fs?: IFileSystem;

  /**
   * URL prefix for static routes (default: '/').
   */
  urlPrefix?: string;

  /**
   * Index file to serve when a directory is requested (default: 'index.html').
   * Set to empty string '' to disable index resolution.
   */
  index?: string;

  /**
   * Fallback file to serve for missing paths when Accept names text/html with
   * q > 0 (default: undefined). Used for SPA fallback.
   */
  fallback?: string;

  /**
   * Cache-Control header configuration (default: `public, max-age=0,
   * must-revalidate` for every file).
   * - A string is used verbatim for all responses.
   * - A function is awaited per request with the FULL leading-slash request
   *   path INCLUDING `urlPrefix` (`/assets/app-A9acsx54.js` for
   *   `urlPrefix: '/assets'`) — a cache policy is about the URL the client
   *   caches under, so the served path is the input, never the prefix-stripped
   *   server path and never the absolute filesystem path. A directory request
   *   delivers its resolved index path, and the path is never the `.br`/`.gz`
   *   sidecar's, so a per-path policy follows the URL the client caches under
   *   whichever encoding is negotiated. See `CacheControlOptions` for the full
   *   contract.
   */
  cacheControl?: string | ((requestPath: string) => string | Promise<string>);

  /**
   * The caller's own extension map, consulted before the built-in content-type
   * table. Keys are file extensions with or without the leading dot, any case
   * (`md` and `.MD` both match a `.md` path); values are Content-Type values
   * (`'text/plain; charset=utf-8'`). Checked when the plugin is created: every
   * key must be one extension, without `/` or an inner dot, and every value a
   * type/subtype with optional parameters, no control character and none above U+00FF. Only the record's own
   * keys are read, so a `constructor` extension finds nothing unless listed.
   * @since 0.15.0
   */
  contentTypes?: Readonly<Record<string, string>>;

  /**
   * Enable ETag generation (default: true).
   */
  etag?: boolean;

  /**
   * Enable Range request handling (default: true).
   */
  ranges?: boolean;

  /**
   * Enable precompressed sidecar negotiation (default: true).
   */
  compressed?: boolean;

  /**
   * Serve files whose path has a segment starting with a dot (default: false).
   * Such a path otherwise answers as if the file were missing. A `.well-known`
   * folder at the top of the served folder does not count.
   * @since 0.15.0
   */
  dotfiles?: boolean;

  /**
   * Maximum file size to read fully into memory (default: 1MB).
   * Files larger than this will use streaming when available. A value that
   * is not a finite, non-negative number (`NaN` from an unset variable) throws
   * a `RangeError` when creating the plugin or constructing the service.
   */
  maxBufferBytes?: number;
};

/**
 * Static files service interface.
 *
 * @since 0.1.0
 */
export interface IStaticFiles {
  /**
   * Serves the static file addressed by the request context, applying the same
   * conditional-request, Range, and encoding negotiation the mounted routes use
   * — this and the route handler are one implementation, so both honour the
   * plugin's configuration identically.
   *
   * Answers `404` rather than throwing when the path resolves to nothing, and
   * when the runtime provides no file system (edge platforms), since a missing
   * asset is a not-found and not an error.
   *
   * @param ctx - The request context
   * @returns The handler result for the resolved file
   * @since 0.1.0
   */
  serve(ctx: IRequestContext): Promise<HandlerResult>;
}

/** Standard capability bindings. @since 0.13.0 */
declare module '@setu-ts/common' {
  interface CapabilityServices {
    /** Bound plugin service. @since 0.13.0 */
    'static-files': IStaticFiles;
  }
}
