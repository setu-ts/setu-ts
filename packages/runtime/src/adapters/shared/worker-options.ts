/**
 * Readers for the options `RuntimePlugin`, `createRuntimeServices` and
 * `createCloudflareRuntimeServices` share: the platform, the Workers `env`
 * record and the platform's `waitUntil`.
 *
 * @module
 */

import { optionChecks } from '@setu-ts/common';
import type { RuntimePlatform } from '@setu-ts/common';

import { detectRuntime } from '../../detector/runtime-detector.ts';

const checks = optionChecks('runtime');

/** The four platforms a runtime can name. */
const PLATFORMS = ['node', 'deno', 'bun', 'cloudflare-workers'] as const;

/**
 * Reads the platform option: one of the four platform names, or the detected
 * platform when the option is left out.
 *
 * @param value - The platform as given
 * @returns The platform to build for
 * @throws {TypeError} When the value is not one of the four names
 * @since 0.15.0
 */
export function readPlatform(value: RuntimePlatform | undefined): RuntimePlatform {
  return checks.oneOf('platform', value, PLATFORMS) ?? detectRuntime();
}

/**
 * Reads the Workers `env` record: the object the platform hands over,
 * whose keys are the binding names. Its variables reach `IRuntimeServices.env` as
 * text; its bindings do not.
 *
 * @param value - The record as given
 * @returns The checked record, or `undefined` when left out
 * @throws {TypeError} When the value is not an object
 * @since 0.15.0
 */
export function readWorkerEnv(
  value: object | undefined,
): Readonly<Record<string, unknown>> | undefined {
  return checks.object('env', value) as Readonly<Record<string, unknown>> | undefined;
}

/**
 * Reads the platform's `waitUntil`, which keeps work alive past the response.
 *
 * @param value - The function as given
 * @returns The checked function, or `undefined` when left out
 * @throws {TypeError} When the value is not a function
 * @since 0.15.0
 */
export function readWorkerWaitUntil(
  value: ((promise: Promise<unknown>) => void) | undefined,
): ((promise: Promise<unknown>) => void) | undefined {
  return checks.func('waitUntil', value);
}
