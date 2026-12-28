/**
 * The one check for a principal the application hands to the plugin.
 *
 * Every callback that answers "who is this" (a strategy, `toPrincipal`,
 * `refreshPrincipal`, `resolvePrincipal`, `local.verify`) and every method that
 * takes a principal goes through it, so a wrong shape is one named error at the
 * place it was made. Internal: never exported from the package barrel.
 *
 * @module
 */

import type { IPrincipal } from '@setu-ts/common';
import { describeValueKind } from '@setu-ts/common';
import { InvalidPrincipalError } from '../errors.ts';

/** The members of a principal that hold a list of names. */
const NAME_LISTS = ['roles', 'permissions', 'scopes'] as const;

/** Names what a value is, never the value itself. */
function kindOf(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return 'missing';
  if (value === '') return 'an empty string';
  if (Array.isArray(value)) return 'an array';
  if (typeof value === 'object' || typeof value === 'function') return describeValueKind(value);
  return `a ${typeof value}`;
}

/**
 * What is wrong with a principal, or `null` when it can be used.
 *
 * @param value - Any object
 * @returns The member at fault, what it is and what to write instead; never the value
 */
export function principalProblem(value: object): string | null {
  const candidate = value as Record<string, unknown>;
  const id = candidate.id;
  if (typeof id !== 'string' || id === '') {
    const remedy =
      typeof id === 'number' || typeof id === 'bigint'
        ? 'use String(user.id)'
        : 'it must be a non-empty string';
    return `'id' is ${kindOf(id)}; ${remedy}`;
  }
  for (const member of NAME_LISTS) {
    const names = candidate[member];
    if (names === undefined) continue;
    if (!Array.isArray(names)) {
      const remedy =
        names === null ? 'leave it out or use []' : 'it must be an array of strings, like [name]';
      return `'${member}' is ${kindOf(names)}; ${remedy}`;
    }
    const wrong = (names as readonly unknown[]).find((name) => typeof name !== 'string');
    if (wrong !== undefined || names.includes(undefined)) {
      return `'${member}' contains ${kindOf(wrong)}; every entry must be a string`;
    }
  }
  const claims = candidate.claims;
  if (
    claims !== undefined &&
    (typeof claims !== 'object' || claims === null || Array.isArray(claims))
  ) {
    return `'claims' is ${kindOf(claims)}; it must be an object, or left out`;
  }
  const actor = candidate.actor;
  if (actor !== undefined) {
    const actorId =
      typeof actor === 'object' && actor !== null ? (actor as { id?: unknown }).id : undefined;
    if (typeof actorId !== 'string' || actorId === '') {
      return `'actor' has no usable id; it must be { id, claims } with a non-empty string id, or left out`;
    }
  }
  return null;
}

/**
 * Checks what a callback answered.
 *
 * @param value - The answer: a principal, or `null` / `undefined` for "nobody"
 * @param source - The callback, as the application writes it (`apiKey.validate`)
 * @returns The same object, or `null` for "nobody"
 * @throws {InvalidPrincipalError} When it is neither a usable principal nor "nobody"
 */
export function checkedPrincipal(value: unknown, source: string): IPrincipal | null {
  if (value === null || value === undefined) return null;
  const problem =
    typeof value === 'object' ? principalProblem(value) : `the user is ${kindOf(value)}`;
  if (problem !== null) throw new InvalidPrincipalError(source, problem);
  return value as IPrincipal;
}

/**
 * A plain copy of a principal, for a place that stores it or uses it later.
 *
 * A plain object (this realm's `Object.prototype` or `null` as its prototype:
 * a JSON snapshot, a literal) keeps its own enumerable properties, as a spread
 * does. Anything else — a class instance, an ORM document, an object from
 * another realm — is read field by field, so getters work and its own
 * internals (`raw`, `_doc`, a password hash) never reach the request or the
 * session. `claims` is copied here too, so a throwing getter inside it fails
 * the read rather than a later merge.
 *
 * @param resolved - The principal to copy
 * @returns The copy
 */
export function snapshotPrincipal(resolved: IPrincipal): IPrincipal {
  const prototype: unknown = Object.getPrototypeOf(resolved);
  // A plain object is copied by the engine's own spread, which reads each own
  // enumerable property once (symbols included, a `__proto__` key kept as an
  // own property). A class instance contributes nothing but its fields.
  const copy: Record<PropertyKey, unknown> =
    prototype === Object.prototype || prototype === null ? { ...resolved } : {};
  // Each IPrincipal field comes from that copy, or — when it is not an own
  // enumerable property (a class getter, a non-enumerable getter) — is read
  // once from the object itself, so a getter cannot answer the check and
  // the request differently.
  const source = resolved as unknown as Record<PropertyKey, unknown>;
  const read = (key: keyof IPrincipal): unknown =>
    Object.hasOwn(copy, key) ? copy[key] : source[key];
  const roles = read('roles') as IPrincipal['roles'];
  const permissions = read('permissions') as IPrincipal['permissions'];
  const scopes = read('scopes') as IPrincipal['scopes'];
  const actor = read('actor') as IPrincipal['actor'];
  const readClaims = read('claims') as IPrincipal['claims'];
  const claims =
    typeof readClaims === 'object' && readClaims !== null && !Array.isArray(readClaims)
      ? { ...readClaims }
      : readClaims;
  return {
    ...copy,
    id: read('id') as string,
    ...(roles === undefined ? {} : { roles }),
    ...(permissions === undefined ? {} : { permissions }),
    ...(scopes === undefined ? {} : { scopes }),
    ...(actor === undefined ? {} : { actor }),
    ...(claims === undefined ? {} : { claims }),
  };
}

/**
 * {@linkcode checkedPrincipal} on a {@linkcode snapshotPrincipal | snapshot}, so
 * what was checked is exactly what is stored or used.
 *
 * @param value - The answer or argument: a principal, or `null` / `undefined`
 * @param source - The callback or method, as the application writes it
 * @returns The checked copy, or `null` for "nobody"
 * @throws {InvalidPrincipalError} When it is neither a usable principal nor "nobody"
 */
export function checkedSnapshot(value: unknown, source: string): IPrincipal | null {
  return checkedPrincipal(
    typeof value === 'object' && value !== null ? snapshotPrincipal(value as IPrincipal) : value,
    source,
  );
}

/**
 * The names a `roles` or `permissions` member really holds.
 *
 * For principals application middleware wrote to `ctx.request.user` itself,
 * which no callback check saw: text is not a list, so it holds nothing
 * (`includes` on it would match part of a name).
 *
 * @param value - The member as found
 * @returns The list, or an empty one
 */
export function heldNames(value: unknown): readonly string[] {
  return Array.isArray(value) ? (value as readonly string[]) : [];
}
