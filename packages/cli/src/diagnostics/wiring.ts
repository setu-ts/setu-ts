import { CONFIGURED_PROVIDERS, ZERO_CONFIG_WIRINGS } from '../utils/plugin-wirings.ts';
/** Three-outcome config wiring inspection shared by the command renderers. @module */
import { maskSourceCode } from '../devtool/sources.ts';
import { referenceMask } from './reference-mask.ts';
import { hostSeamSpecs, scanSeamSpecs } from '../seams/registry.ts';
import { decoratorKeyFor, decoratorExportFor } from '../templates/seam.ts';
import {
  composingStarter,
  GATED_STARTER_ARMS,
  NAMED_INSTANCE_DEFAULTS,
  STARTER_ARM_FACTORIES,
  STARTER_ARMS,
} from '../utils/starter-arms.ts';
import type { Finding } from './diagnose.ts';
import { MESSAGE_HANDLERS_EXPORT, MESSAGING_BARREL } from '../seams/messaging.ts';
import type { ConfigAst } from './config-ast.ts';
import type { DelegatedCreateApp } from './delegated-create-app.ts';
import { withoutImports } from './modules.ts';
import { WORKERS_LIMITS } from './workers-plugins.ts';

/** Tests a value reference in code outside import declarations. */
export function referencedOutsideImports(config: string, symbol: string): boolean | undefined {
  const code = withoutImports(referenceMask(config));
  return code === undefined ? undefined : new RegExp(`\\b${symbol}\\b`).test(code);
}

/**
 * The same call test through the strict, audited lexer, for a decision that
 * leads to an automatic edit (`setu workspace broker|rpc`): the tolerant
 * reference mask may only decide what a read-only check reports (V12-32,
 * M139d audit F2).
 */
export function strictlyCalledOutsideImports(config: string, symbol: string): boolean | undefined {
  const code = withoutImports(maskSourceCode(config));
  const escaped = symbol.replaceAll('$', () => '\\$').replaceAll('.', () => '\\.');
  return code === undefined ? undefined : new RegExp(`(?<![\\w$])${escaped}\\s*\\(`).test(code);
}

/** The strict-lexer value-reference test, for a note an automatic edit prints. */
export function strictlyReferencedOutsideImports(
  config: string,
  symbol: string,
): boolean | undefined {
  const code = withoutImports(maskSourceCode(config));
  return code === undefined ? undefined : new RegExp(`\\b${symbol}\\b`).test(code);
}

/** Exports that register nothing until the configuration calls them. */
const CALLED_EXPORTS: ReadonlySet<string> = new Set(['registerModules', MESSAGE_HANDLERS_EXPORT]);

/** Wiring requires a value use outside imports; an export that is a function requires a call. */
export function classifyWiring(
  ast: ConfigAst,
  symbol: string,
): 'wired' | 'unwired' | 'unclassifiable' {
  if (ast.undecidable !== undefined) return 'unclassifiable';
  const names = [symbol, ...(ast.importLocals.get(symbol) ?? [])];
  const used = names.some((name) =>
    CALLED_EXPORTS.has(symbol) ? ast.calls.has(name) : ast.references.has(name),
  );
  return used ? 'wired' : 'unwired';
}

/** Builds the host's consumable barrel inventory, or generate's narrower legacy sites. */
export function wiringSites(
  installed: ReadonlySet<string>,
  generate: boolean,
  messaging = false,
): ReadonlyMap<string, { readonly symbols: readonly string[]; readonly site: string }> {
  const sites = new Map<string, { readonly symbols: readonly string[]; readonly site: string }>();
  for (const spec of generate
    ? scanSeamSpecs(installed, messaging)
    : hostSeamSpecs(installed, messaging)) {
    if (sites.has(spec.barrel)) continue;
    const key = decoratorKeyFor(spec);
    if (spec.barrel === MESSAGING_BARREL) {
      sites.set(spec.barrel, { symbols: spec.exports, site: 'plugins' });
      continue;
    }
    const symbol = decoratorExportFor(spec);
    if (generate && spec.barrel !== 'src/jobs/index.ts' && symbol === undefined) continue;
    sites.set(spec.barrel, {
      symbols: generate ? [symbol ?? 'QUEUE_PROCESSORS'] : spec.exports,
      site: key ?? (spec.barrel === 'src/jobs/index.ts' ? 'processors' : 'config'),
    });
  }
  if (!generate || !installed.has('decorator-plugin'))
    sites.set('src/modules/index.ts', {
      symbols: [installed.has('decorator-plugin') ? 'MODULES' : 'registerModules'],
      site: installed.has('decorator-plugin') ? 'modules' : 'registerModules',
    });
  return sites;
}

/** Installed providers whose presence calls for a registration check. */
export function installedProviderPackages(installed: ReadonlySet<string>): readonly string[] {
  return [...PROVIDER_FACTORIES.keys()]
    .filter((pkg) => pkg !== 'cloudflare-plugin' && installed.has(pkg))
    .map((pkg) => `@setu-ts/${pkg}`)
    .sort();
}

/** Every provider a config can register, with the factory that does it. */
const PROVIDER_FACTORIES: ReadonlyMap<string, { readonly symbol: string }> = new Map([
  ...ZERO_CONFIG_WIRINGS,
  ...CONFIGURED_PROVIDERS,
]);

/** The calls of a package's plugin factory; its helpers and middleware register nothing. */
function pluginCalls(ast: ConfigAst, pkg: string, symbol: string): ConfigAst['factoryCalls'] {
  return ast.factoryCalls.filter((call) => call.pkg === pkg && call.factory === symbol);
}

/** Whether something other than its own factory call registers a package here. */
function registeredForIt(ast: ConfigAst, pkg: string): boolean {
  // A workspace member's CLI-owned transport module registers `GrpcPlugin`, and
  // the config reaches it only through `...transportPlugins()` (M138).
  if (pkg === 'grpc-plugin') return ast.calls.has('transportPlugins');
  if (!ast.workers) return false;
  // A Workers config whose CloudflarePlugin call carries the messaging arm
  // serves messaging from Cloudflare Queues: an installed messaging-plugin
  // has nothing left to register there.
  if (pkg === 'messaging-plugin') return ast.cloudflareMessaging;
  // Nor is a plugin that cannot work on Workers ever asked for.
  return WORKERS_LIMITS.has(pkg);
}

/**
 * Whether this file itself registers an installed provider, apart from what a
 * starter registers. A call counts when its value is used.
 *
 * @param ast - The parsed configuration
 * @param pkg - The package's bare name
 * @returns True when it does
 */
export function registersProvider(ast: ConfigAst, pkg: string): boolean {
  const symbol = PROVIDER_FACTORIES.get(pkg)?.symbol;
  return (
    registeredForIt(ast, pkg) ||
    (symbol !== undefined && pluginCalls(ast, pkg, symbol).some((call) => !call.discarded))
  );
}

/** Makes one finding per unwired barrel, with a starter's decorators arm when applicable. */
export function wiringFinding(
  config: string,
  ast: ConfigAst,
  barrel: string,
  symbols: readonly string[],
  site: string,
): Finding | undefined {
  const missing = symbols.filter((symbol) => classifyWiring(ast, symbol) !== 'wired');
  if (missing.length === 0) return undefined;
  const starter = composingStarter(config)?.symbol;
  const unusedImports =
    ast.undecidable === undefined
      ? missing.filter((symbol) => ast.imports.has(symbol) && !ast.references.has(symbol))
      : [];
  return {
    kind: 'unwired',
    barrel,
    symbols: missing,
    site,
    outcome: classifyWiring(ast, missing[0]) === 'unclassifiable' ? 'unclassifiable' : 'unwired',
    ...(unusedImports.length === 0 ? {} : { unusedImports }),
    ...(starter === undefined ? {} : { starter }),
  };
}

/**
 * The other project module that composes the application, when the configuration does
 * not do it alone: a re-exported `createApp`, an alias of an import, or a function
 * returning what an imported call built. What such a configuration lacks may be there.
 */
export function composedElsewhere(ast: ConfigAst): DelegatedCreateApp | undefined {
  const reexported = ast.reexportedCreateApp;
  if (reexported === undefined) return ast.delegatedCreateApp;
  return {
    reason: `re-exported createApp from ${reexported.specifier}`,
    line: reexported.line,
    whole: true,
  };
}

/** Finds hand registrations that duplicate a plugin a starter already registers. */
export function duplicatePluginFindings(ast: ConfigAst): Finding[] {
  if (ast.undecidable !== undefined || composedElsewhere(ast)?.whole === true) return [];
  const starter = ast.starterCalls.length === 1 ? ast.starterCalls[0] : undefined;
  if (starter === undefined || !starter.optionsKnown) return [];
  const definition = STARTER_ARMS.find(({ symbol }) => symbol === starter.symbol);
  const findings: Finding[] = [];
  for (const call of ast.factoryCalls) {
    if (!call.registered) continue;
    const arm = definition?.arms.get(call.pkg);
    const fact = starter.arms.get(call.pkg);
    if (arm === undefined || fact === undefined) continue;
    // Only the factory the arm stands for: another export of the same package
    // (EventsMessagingBridge beside MessagingPlugin) is not a second instance.
    if (STARTER_ARM_FACTORIES.get(call.pkg) !== call.factory) continue;
    if (fact.state === 'off') continue;
    if (GATED_STARTER_ARMS.has(call.pkg) && fact.state !== 'set') continue;
    const defaultName = NAMED_INSTANCE_DEFAULTS.get(call.pkg);
    if (defaultName !== undefined) {
      if (call.name.kind === 'opaque' || fact.name.kind === 'opaque') continue;
      if (call.name.kind === 'literal' && call.name.value !== defaultName) continue;
      if (fact.name.kind === 'literal' && fact.name.value !== defaultName) continue;
    }
    findings.push({
      kind: 'plugin-registered-twice',
      pkg: call.pkg,
      symbol: call.factory,
      line: call.line,
      starter: starter.symbol,
      arm,
    });
  }
  return findings;
}

/**
 * Finds installed providers absent from this config's calls: every zero-config
 * provider, plus every provider `setu add` prints a registration for because it
 * needs options (`CONFIGURED_PROVIDERS`), which an installed package left
 * unregistered is just as likely to be.
 * A Worker can use the application runner alone, so `cloudflare-plugin` is
 * reported only when the config imports `CloudflarePlugin`.
 * Registration elsewhere can be silenced by id in the project's check config.
 * @since 0.13.0
 */
export function unregisteredPluginFindings(
  ast: ConfigAst,
  installed: ReadonlySet<string>,
): Finding[] {
  if (ast.undecidable !== undefined || composedElsewhere(ast) !== undefined) return [];
  const starter = ast.starterCalls.length === 1 ? ast.starterCalls[0] : undefined;
  const definition = STARTER_ARMS.find(({ symbol }) => symbol === starter?.symbol);
  const findings: Finding[] = [];
  for (const [pkg, { symbol }] of PROVIDER_FACTORIES) {
    if (registeredForIt(ast, pkg)) continue;
    if (!installed.has(pkg) || ast.starterOwnedPackages.has(pkg)) continue;
    const calls = pluginCalls(ast, pkg, symbol);
    if (calls.length === 0) {
      if (pkg === 'cloudflare-plugin' && !ast.imports.has(symbol)) continue;
      // Preserve the legacy direct-name rule for snippets without an import.
      if (!ast.calls.has(symbol)) findings.push({ kind: 'plugin-unregistered', pkg, symbol });
    } else if (calls.every((call) => call.discarded)) {
      findings.push({
        kind: 'plugin-unregistered',
        pkg,
        symbol,
        line: calls[0]!.line,
      });
    }
  }
  // A starter registers its gated arms only when they are set, so an installed
  // package whose arm is absent is as unregistered as an inline one with no call.
  // `auth-plugin` stays exempt here too: its quota helpers work without the plugin.
  for (const [pkg, fact] of starter?.arms ?? []) {
    const symbol = GATED_STARTER_ARMS.get(pkg);
    const arm = definition?.arms.get(pkg);
    if (
      symbol === undefined ||
      arm === undefined ||
      pkg === 'auth-plugin' ||
      !installed.has(pkg) ||
      fact.state === 'set' ||
      fact.state === 'unknown'
    )
      continue;
    const calls = pluginCalls(ast, pkg, symbol);
    if (calls.some((call) => !call.discarded)) continue;
    if (calls.length > 0) {
      findings.push({ kind: 'plugin-unregistered', pkg, symbol, line: calls[0]!.line });
      continue;
    }
    if (ast.calls.has(symbol)) continue;
    findings.push({
      kind: 'plugin-unregistered',
      pkg,
      symbol,
      starterArm: { arm, starter: starter!.symbol },
    });
  }
  return findings;
}
