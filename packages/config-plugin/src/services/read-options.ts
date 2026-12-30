/**
 * Reads the options `ConfigPlugin` and `loadConfig` receive, once, before any
 * source is touched.
 *
 * @module
 */
import { describeValueKind, optionChecks } from '@setu-ts/common';

import type { ConfigPluginOptions } from '../options.ts';
import type { ConfigSection } from '../sections/config-section.ts';

const checks = optionChecks('config-plugin');

/**
 * Checks a section declaration's members. The declaration itself is kept: it
 * is the key a validated section is later looked up by.
 *
 * @param name - The declaration's name, for the messages
 * @param definition - The declaration as given
 * @throws {TypeError} When a member has the wrong type
 * @since 0.15.0
 * @internal
 */
export function checkConfigSection(name: string, definition: ConfigSection<unknown>): void {
  checks.required.object(name, definition);
  // An empty prefix declares keys that carry none.
  if (definition.prefix !== '') checks.required.text(`${name}.prefix`, definition.prefix);
  checks.required.textList(`${name}.keys`, definition.keys);
  checks.required.func(`${name}.schema.parse`, definition.schema?.parse);
}

/**
 * Reads the configuration options. Every member is checked, the ones an
 * `instance` makes unused included; an absent member stays absent.
 *
 * @param options - The options as given
 * @returns The checked options
 * @throws {TypeError} When a member has the wrong type
 * @since 0.15.0
 * @internal
 */
export function readConfigOptions(options: ConfigPluginOptions | undefined): ConfigPluginOptions {
  checks.object('options', options);
  const path = options?.envFilePath;
  const envFilePath = Array.isArray(path)
    ? checks.textList('envFilePath', path)
    : checks.text('envFilePath', path as string | undefined);
  const envFileOptional = checks.boolean('envFileOptional', options?.envFileOptional);
  const expandVariables = readExpandVariables(options?.expandVariables);
  const validationSchema = options?.validationSchema;
  if (validationSchema !== undefined) {
    checks.required.func('validationSchema.parse', validationSchema?.parse);
  }
  const sections = readSections(options?.sections);
  const instance = checks.object('instance', options?.instance);
  const diagnostics = options?.diagnostics;
  return {
    ...(envFilePath === undefined ? {} : { envFilePath }),
    ...(envFileOptional === undefined ? {} : { envFileOptional }),
    ...(expandVariables === undefined ? {} : { expandVariables }),
    ...(validationSchema === undefined ? {} : { validationSchema }),
    ...(sections === undefined ? {} : { sections }),
    ...(instance === undefined ? {} : { instance }),
    // Its own compiler checks the diagnostics policy, with fixed messages.
    ...(diagnostics === undefined ? {} : { diagnostics }),
  };
}

function readExpandVariables(value: unknown): boolean | 'all' | undefined {
  if (value === undefined || typeof value === 'boolean' || value === 'all') {
    return value as boolean | 'all' | undefined;
  }
  throw new TypeError(
    `config-plugin: 'expandVariables' must be a boolean or 'all'; received ` +
      `${describeValueKind(value)}. Use true for file values only, 'all' for environment values too, or false to disable expansion.`,
  );
}

function readSections(
  value: ConfigPluginOptions['sections'],
): readonly ConfigSection<unknown>[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new TypeError(
      `config-plugin: 'sections' must be a list of sections; received ` +
        `${describeValueKind(value)}. For one section, use [section].`,
    );
  }
  const sections = Array.from(value as readonly ConfigSection<unknown>[]);
  sections.forEach((section, index) => checkConfigSection(`sections[${index}]`, section));
  return sections;
}
