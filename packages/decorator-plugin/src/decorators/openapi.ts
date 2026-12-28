/**
 * OpenAPI decorators — contribute OpenAPI specification metadata to routes.
 *
 * The metadata is stored for consumption by the OpenAPIPlugin; this plugin
 * does not call `ctx.openapi` directly.
 *
 * @module
 */

import '../metadata/symbol-metadata.ts';

import { describeValueKind, optionChecks } from '@setu-ts/common';
import type { RouteMediaTypeDocumentation, RouteResponseHeader } from '@setu-ts/common';
import { classOrMethodDecorator, methodDecorator } from '../metadata/context-bridge.ts';
import type {
  SetuClassOrMethodDecorator,
  SetuMethodDecorator,
} from '../metadata/context-bridge.ts';

const checks = optionChecks('decorator-plugin');

/**
 * Configuration for {@linkcode ApiOperation}.
 *
 * @since 0.1.0
 */
export interface ApiOperationConfig {
  /** Operation id. */
  readonly operationId?: string;
  /** Short summary. */
  readonly summary?: string;
  /** Longer description. */
  readonly description?: string;
  /** Marks the operation deprecated in OpenAPI when true. @since 0.13.0 */
  readonly deprecated?: boolean;
  /** Omits only this operation from OpenAPI when true; it stays served. @since 0.13.0 */
  readonly excludeFromDocument?: boolean;
  /**
   * Tags for this operation, listed after the controller's `@ApiTags`;
   * duplicates are listed once.
   * @since 0.14.0
   */
  readonly tags?: readonly string[];
}

/**
 * Configuration for {@linkcode ApiResponse}.
 *
 * @since 0.1.0
 */
export interface ApiResponseConfig {
  /** HTTP status code. */
  readonly status: number;
  /** Response description. */
  readonly description?: string;
  /** Response body schema. */
  readonly schema?: unknown;
  /**
   * Response headers keyed by header name, emitted as the OpenAPI response's
   * `headers` object (for example `Location` on a `201`).
   * @since 0.13.0
   */
  readonly headers?: Readonly<Record<string, RouteResponseHeader>>;
  /**
   * The response media types, keyed by media type, emitted as the OpenAPI
   * response's `content` object (for example `application/pdf` for a download
   * route). Each value is a `RouteMediaTypeDocumentation` (a `schema`).
   * @since 0.14.0
   */
  readonly content?: Readonly<Record<string, RouteMediaTypeDocumentation>>;
}

/**
 * Assigns OpenAPI tags to a controller or a route handler method. Applied to
 * the class, the tags are inherited by every route and listed first; applied
 * to a method, the tags follow the controller's and are added to that route.
 * Duplicates are listed once.
 *
 * @param tags - One or more tag names
 * @returns A class or method decorator
 * @since 0.1.0
 */
export function ApiTags(...tags: string[]): SetuClassOrMethodDecorator {
  checks.required.textList('tags', tags);
  return classOrMethodDecorator(
    (store, target) => {
      store.mergeController(target, { tags });
    },
    (store, target, handler) => {
      store.mutateMethod(target, handler, (meta) => {
        if (meta.openapi === undefined) {
          meta.openapi = {};
        }
        meta.openapi.tags = [...(meta.openapi.tags ?? []), ...tags];
      });
    },
  );
}

/**
 * Describes the OpenAPI operation for a route handler. Tags are appended to
 * any method-level tags and follow the controller's `@ApiTags`.
 *
 * @param config - Operation id, summary, description, deprecation, document exclusion and tags
 * @returns A method decorator
 * @since 0.1.0
 */
export function ApiOperation(config: ApiOperationConfig): SetuMethodDecorator {
  checks.required.object('config', config);
  // A blank id is refused by the OpenAPI plugin, with the route it belongs to.
  if (config.operationId !== undefined && typeof config.operationId !== 'string') {
    throw new TypeError(
      `decorator-plugin: 'operationId' must be a string; received ` +
        `${describeValueKind(config.operationId)}.`,
    );
  }
  checks.boolean('deprecated', config.deprecated);
  checks.boolean('excludeFromDocument', config.excludeFromDocument);
  checks.textList('tags', config.tags);
  return methodDecorator((store, target, handler) => {
    store.mutateMethod(target, handler, (meta) => {
      if (meta.openapi === undefined) {
        meta.openapi = {};
      }
      const oa = meta.openapi;
      if (config.operationId !== undefined) {
        oa.operationId = config.operationId;
      }
      if (config.summary !== undefined) {
        oa.summary = config.summary;
      }
      if (config.description !== undefined) {
        oa.description = config.description;
      }
      if (config.deprecated !== undefined) {
        oa.deprecated = config.deprecated;
      }
      if (config.excludeFromDocument !== undefined) {
        oa.excludeFromDocument = config.excludeFromDocument;
      }
      if (config.tags !== undefined) {
        oa.tags = [...(oa.tags ?? []), ...config.tags];
      }
    });
  });
}

/**
 * Documents a response status for a route handler. May be applied multiple
 * times to describe several responses.
 *
 * @param config - Status code, optional description, schema, headers and content
 * @returns A method decorator
 * @since 0.1.0
 */
export function ApiResponse(config: ApiResponseConfig): SetuMethodDecorator {
  checks.required.object('config', config);
  checks.required.number('status', config.status, { min: 100, max: 599, integer: true });
  checks.object('headers', config.headers);
  checks.object('content', config.content);
  return methodDecorator((store, target, handler) => {
    store.mutateMethod(target, handler, (meta) => {
      if (meta.openapi === undefined) {
        meta.openapi = {};
      }
      if (meta.openapi.responses === undefined) {
        meta.openapi.responses = {};
      }
      meta.openapi.responses[String(config.status)] = {
        ...(config.description !== undefined ? { description: config.description } : {}),
        ...(config.schema !== undefined ? { schema: config.schema } : {}),
        ...(config.headers !== undefined ? { headers: config.headers } : {}),
        ...(config.content !== undefined ? { content: config.content } : {}),
      };
    });
  });
}
