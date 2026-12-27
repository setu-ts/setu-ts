/**
 * The checks of the options a document is built from, shared by the plugin,
 * the service and the generator, so all three refuse the same values.
 *
 * @module
 */
import { describeValueKind, optionChecks } from '@setu-ts/common';

import type { OpenApiDocumentDefinition } from './documents.ts';
import type { OpenApiGeneratorOptions } from './openapi-generator.ts';

/** The package's option checks. */
export const checks: ReturnType<typeof optionChecks> = optionChecks('openapi-plugin');

/** The members a named document shares with the whole document. */
type SharedOptions = Pick<
  OpenApiGeneratorOptions,
  'title' | 'version' | 'description' | 'servers' | 'securitySchemes' | 'security'
>;

/**
 * Checks a value written into the document or the page as text. Any string is
 * legal, line breaks and the empty string included.
 *
 * @param name - The option's name, for the message
 * @param value - The value as given
 * @throws {TypeError} When it is given and is not a string
 * @since 0.15.0
 * @internal
 */
export function checkString(name: string, value: unknown): void {
  if (value !== undefined) requireString(name, value);
}

/**
 * Checks a value written as text that must be given.
 *
 * @param name - The option's name, for the message
 * @param value - The value as given
 * @throws {TypeError} When it is not a string
 * @since 0.15.0
 * @internal
 */
export function requireString(name: string, value: unknown): void {
  if (typeof value === 'string') return;
  throw new TypeError(
    `openapi-plugin: '${name}' must be a string; received ${describeValueKind(value)}.`,
  );
}

/**
 * Checks a list of option objects, passing each one on under its indexed name.
 *
 * @param name - The option's name, for the message
 * @param value - The list as given
 * @param entry - Receives each entry with its indexed name
 * @throws {TypeError} When it is not a list, or an entry is not an object
 * @since 0.15.0
 * @internal
 */
export function checkObjects<T extends object>(
  name: string,
  value: readonly T[] | undefined,
  entry: (name: string, item: T) => void,
): void {
  if (value === undefined) return;
  if (!Array.isArray(value)) {
    throw new TypeError(
      `openapi-plugin: '${name}' must be a list of objects; received ` +
        `${describeValueKind(value)}. For one entry, use [value].`,
    );
  }
  Array.from(value as readonly T[]).forEach((item, index) => {
    entry(`${name}[${index}]`, checks.required.object(`${name}[${index}]`, item));
  });
}

function checkExternalDocs(name: string, docs: OpenApiGeneratorOptions['externalDocs']): void {
  if (checks.object(name, docs) === undefined) return;
  requireString(`${name}.url`, docs?.url);
  checkString(`${name}.description`, docs?.description);
}

function checkDeriveSecurity(name: string, derive: OpenApiGeneratorOptions['deriveSecurity']) {
  if (checks.object(name, derive) === undefined) return;
  checks.required.text(`${name}.scheme`, derive?.scheme);
  checks.boolean(`${name}.headerParameter`, derive?.headerParameter);
}

/** The members the whole document and a named one both have. */
function checkShared(prefix: string, options: SharedOptions): void {
  checkString(`${prefix}title`, options.title);
  checkString(`${prefix}version`, options.version);
  checkString(`${prefix}description`, options.description);
  checkObjects(`${prefix}servers`, options.servers, (name, server) => {
    requireString(`${name}.url`, server.url);
    checkString(`${name}.description`, server.description);
  });
  // An entry is written into the document as given, whatever it is.
  checks.object(`${prefix}securitySchemes`, options.securitySchemes);
  // `{}` is a legal requirement: it makes the listed schemes optional.
  checkObjects(`${prefix}security`, options.security, (name, requirement) => {
    for (const [scheme, scopes] of Object.entries(requirement)) {
      checks.required.textList(`${name}.${scheme}`, scopes);
    }
  });
}

/**
 * Checks the options one document is generated with.
 *
 * @param options - The options as given
 * @throws {TypeError} When an option has the wrong type
 * @since 0.15.0
 * @internal
 */
export function checkGeneratorOptions(options: OpenApiGeneratorOptions): void {
  checks.required.object('options', options);
  checkShared('', options);
  if (checks.object('contact', options.contact) !== undefined) {
    checkString('contact.name', options.contact?.name);
    checkString('contact.url', options.contact?.url);
    checkString('contact.email', options.contact?.email);
  }
  if (checks.object('license', options.license) !== undefined) {
    requireString('license.name', options.license?.name);
    checkString('license.identifier', options.license?.identifier);
    checkString('license.url', options.license?.url);
  }
  checkString('termsOfService', options.termsOfService);
  checkExternalDocs('externalDocs', options.externalDocs);
  checkObjects('tags', options.tags, (name, tag) => {
    requireString(`${name}.name`, tag.name);
    checkString(`${name}.description`, tag.description);
    checkExternalDocs(`${name}.externalDocs`, tag.externalDocs);
  });
  checkDeriveSecurity('deriveSecurity', options.deriveSecurity);
  checks.textList('exclude', options.exclude);
  checks.textList('excludeOwners', options.excludeOwners);
  checks.boolean('deriveRequestSchemas', options.deriveRequestSchemas);
  checks.boolean('deriveResponseStatus', options.deriveResponseStatus);
  checks.boolean('deriveErrorResponses', options.deriveErrorResponses);
  checks.func('onWarning', options.onWarning);
}

/**
 * Checks one named document's definition.
 *
 * @param document - The document's name
 * @param definition - The definition as given
 * @throws {TypeError} When a member has the wrong type
 * @since 0.15.0
 * @internal
 */
export function checkDocumentDefinition(
  document: string,
  definition: OpenApiDocumentDefinition,
): void {
  const prefix = `documents.${document}.`;
  checks.required.pathPatterns(`${prefix}prefixes`, definition.prefixes);
  checks.path(`${prefix}endpoint`, definition.endpoint);
  checks.text(`${prefix}apiVersion`, definition.apiVersion);
  checkShared(prefix, definition);
  if (definition.deriveSecurity !== false) {
    checkDeriveSecurity(`${prefix}deriveSecurity`, definition.deriveSecurity);
  }
}
