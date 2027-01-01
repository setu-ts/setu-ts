/** Internal graph validation and direct resolver compilation. */
import type { ContainerToken, InjectEntry } from '@setu-ts/common';
import { CircularDetector } from './circular-detector.ts';
import { ContainerValidationError, tokenName } from './errors.ts';
import type { ValidationFinding } from './errors.ts';
import type { ExternalResolver } from './container.ts';
import type { ProviderEntry, ProviderRegistry } from './provider-registry.ts';

/**
 * Internal per-container storage, allocated lazily for scoped values.
 * @since 0.11.0
 */
export interface ResolutionScope {
  slots: unknown[] | undefined;
  /** Scope-registered instances, separate from the fixed root slot indexes. @since 0.11.0 */
  localInstances: Map<ProviderEntry, unknown> | undefined;
  readonly root: ResolutionScope;
  track(cleanup: () => void | Promise<void>, token: ContainerToken): void;
}

/**
 * Internal executable graph entry.
 * @since 0.11.0
 */
export interface CompiledEntry {
  readonly requiresScope: boolean;
  /** Whether resolution creates disposable transients outside singletons. @since 0.11.0 */
  readonly createsDisposableTransient: boolean;
  resolve(scope: ResolutionScope): unknown;
}

/** Unwraps only dependency markers, never identity tokens. */
function dependency(entry: InjectEntry): { token: ContainerToken; optional: boolean } {
  return typeof entry === 'object' && 'optional' in entry
    ? { token: entry.token, optional: entry.optional === true }
    : { token: entry, optional: false };
}

/**
 * Internal graph compiler; all validation precedes cache mutation.
 * @since 0.11.0
 */
export class Compiler {
  readonly #registry: ProviderRegistry;
  readonly #external: ExternalResolver | undefined;
  readonly #parent: Compiler | (() => Compiler) | undefined;
  #nextSlot = 0;
  readonly #compiled = new Map<ContainerToken, CompiledEntry>();
  readonly #entries = new Map<ProviderEntry, CompiledEntry>();

  /**
   * @param registry - Provider recipes visible to this owner
   *
   * @param external - Optional lazy singleton leaf resolver
   *
   * @param parent - Ancestor compiler, looked up lazily when scopes can register later
   *
   * @since 0.11.0
   */
  constructor(
    registry: ProviderRegistry,
    external?: ExternalResolver,
    parent?: Compiler | (() => Compiler),
  ) {
    this.#registry = registry;
    this.#external = external;
    this.#parent = parent;
  }

  /**
   * @param token - Token to inspect without instantiation
   *
   * @returns Whether a recipe or external leaf exists
   *
   * @since 0.11.0
   */
  has(token: ContainerToken): boolean {
    return (
      this.#registry.has(token) ||
      (typeof token === 'string' && (this.#external?.has(token) ?? false))
    );
  }

  /**
   * @returns Unchecked factory tokens for bootstrap logging
   * @since 0.11.0
   */
  opaqueTokens(): ContainerToken[] {
    return [...this.#registry.entries()]
      .filter(([, e]) => 'useFactory' in e.provider && e.provider.inject === undefined)
      .map(([t]) => t);
  }

  /**
   * @returns Nothing
   * @throws {ContainerValidationError} With the invalid dependency paths found; of
   *   overlapping cycles, one may be named only after another is fixed
   *
   * @since 0.11.0
   */
  compileAll(): void {
    const tokens = [...this.#registry.entries()].map(([token]) => token);
    this.#validate(tokens);
    for (const token of tokens) this.#build(token);
  }

  /**
   * @param token - Root of the subgraph to compile
   *
   * @returns The direct executable resolver
   * @throws {ContainerValidationError} For invalid dependencies
   *
   * @since 0.11.0
   */
  compile(token: ContainerToken): CompiledEntry {
    const cached = this.#compiled.get(token);
    if (cached !== undefined) return cached;
    const parent = this.#parentCompiler();
    if (parent !== undefined && parent.#registry.has(token)) return parent.compile(token);
    this.#validate([token]);
    return this.#build(token);
  }

  /** Finds a newly materialized ancestor without allocating registries on empty scopes. */
  #parentCompiler(): Compiler | undefined {
    return typeof this.#parent === 'function' ? this.#parent() : this.#parent;
  }

  #validate(tokens: readonly ContainerToken[]): void {
    const findings: ValidationFinding[] = [];
    // Checked entries, with the singletons that were seen to hold each one. A
    // shared dependency has one answer per holder, so walking it again would
    // double the work with every shared layer. Only a second cycle through an
    // entry already checked can go unnamed until the first is fixed.
    const walked = new Map<ProviderEntry, Set<ContainerToken | undefined>>();
    const keys: { kind: ValidationFinding['kind']; members: readonly unknown[] }[] = [];
    const add = (finding: ValidationFinding): void => {
      const path = finding.path;
      const members = (
        finding.kind === 'missing'
          ? path.slice(-2)
          : finding.kind === 'captive'
            ? [finding.token, path[path.length - 1]!]
            : [...new Set(path)]
      ).map((token) => this.#registry.get(token) ?? token);
      const duplicate = keys.some(
        (key) =>
          key.kind === finding.kind &&
          key.members.length === members.length &&
          (finding.kind === 'cycle'
            ? members.every((member) => key.members.includes(member))
            : members.every((member, index) => key.members[index] === member)),
      );
      if (!duplicate) {
        keys.push({ kind: finding.kind, members });
        findings.push(finding);
      }
    };
    for (const root of tokens) {
      const rootEntry = this.#registry.get(root);
      if (rootEntry !== undefined && walked.has(rootEntry)) continue;
      const detector = new CircularDetector();
      const walk = (
        token: ContainerToken,
        path: readonly ContainerToken[],
        captive: ContainerToken | undefined,
      ): void => {
        const next = [...path, token];
        try {
          detector.enter(token);
        } catch {
          const path = next.slice(next.indexOf(token));
          add({
            kind: 'cycle',
            token,
            path,
            labels: path.map((entryToken) => {
              const provider = this.#registry.get(entryToken)?.provider;
              return provider !== undefined &&
                'useClass' in provider &&
                provider.useClass.name !== ''
                ? `${tokenName(entryToken)} (${provider.useClass.name})`
                : tokenName(entryToken);
            }),
          });
          return;
        }
        try {
          const entry = this.#registry.get(token);
          if (entry === undefined) {
            if (!this.has(token)) add({ kind: 'missing', token, path: next });
            return;
          }
          if (walked.get(entry)?.has(captive) === true) return;
          if (captive !== undefined && entry.scope === 'scoped') {
            add({
              kind: 'captive',
              token: captive,
              path: next.slice(next.indexOf(captive)),
            });
          }
          const owner = entry.scope === 'singleton' ? token : captive;
          const provider = entry.provider;
          const injected = 'useValue' in provider ? [] : (provider.inject ?? []);
          for (const inject of injected) {
            const dep = dependency(inject);
            if (dep.optional && !this.has(dep.token)) continue;
            walk(dep.token, next, owner);
          }
          // Only now: a second name of this entry inside its own subtree is a cycle.
          const holders = walked.get(entry) ?? new Set();
          walked.set(entry, holders.add(captive));
        } finally {
          detector.leave();
        }
      };
      walk(root, [], undefined);
    }
    if (findings.length > 0) throw new ContainerValidationError(findings);
  }

  #build(token: ContainerToken): CompiledEntry {
    const cached = this.#compiled.get(token);
    if (cached !== undefined) return cached;
    const parent = this.#parentCompiler();
    if (parent !== undefined && parent.#registry.has(token)) return parent.compile(token);
    const entry = this.#registry.get(token);
    if (entry === undefined) {
      // Validation already established that this is an external string leaf.
      let created = false;
      let value: unknown;
      const external = this.#external as ExternalResolver;
      const result: CompiledEntry = {
        requiresScope: false,
        createsDisposableTransient: false,
        resolve: () => {
          if (!created) {
            value = external.resolve(token as string);
            created = true;
          }
          return value;
        },
      };
      this.#compiled.set(token, result);
      return result;
    }
    const alias = this.#entries.get(entry);
    if (alias !== undefined) {
      this.#compiled.set(token, alias);
      return alias;
    }
    const provider = entry.provider;
    const deps =
      'useValue' in provider
        ? []
        : (provider.inject ?? []).map((inject) => {
            const dep = dependency(inject);
            return dep.optional && !this.has(dep.token)
              ? {
                  requiresScope: false,
                  createsDisposableTransient: false,
                  resolve: () => undefined,
                }
              : this.#build(dep.token);
          });
    const create = (scope: ResolutionScope): unknown => {
      const args = deps.map((dep) => dep.resolve(scope)) as never[];
      const value =
        'useValue' in provider
          ? provider.useValue
          : 'useClass' in provider
            ? new provider.useClass(...args)
            : provider.useFactory(...args);
      if (entry.dispose !== undefined) {
        const dispose = entry.dispose;
        scope.track(() => dispose(value), token);
      }
      return value;
    };
    const slot = entry.scope === 'scoped' && this.#parent === undefined ? this.#nextSlot++ : -1;
    let created = false;
    let singleton: unknown;
    const result: CompiledEntry = {
      requiresScope: entry.scope === 'scoped' || deps.some((dep) => dep.requiresScope),
      createsDisposableTransient:
        entry.scope !== 'singleton' &&
        ((entry.scope === 'transient' && entry.dispose !== undefined) ||
          deps.some((dep) => dep.createsDisposableTransient)),
      resolve: (scope) => {
        if (entry.scope === 'singleton') {
          if (!created) {
            singleton = create(scope.root);
            created = true;
          }
          return singleton;
        }
        if (entry.scope === 'scoped') {
          if (slot === -1) {
            const instances = (scope.localInstances ??= new Map());
            if (!instances.has(entry)) instances.set(entry, create(scope));
            return instances.get(entry);
          }
          const slots = (scope.slots ??= []);
          if (!(slot in slots)) slots[slot] = create(scope);
          return slots[slot];
        }
        return create(scope);
      },
    };
    this.#compiled.set(token, result);
    this.#entries.set(entry, result);
    return result;
  }
}
