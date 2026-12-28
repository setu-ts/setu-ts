/**
 * Whether a workspace member's configuration uses the modules the CLI writes
 * for it (setu.W009).
 *
 * `setu adopt` prints the lines a converted project needs and edits no source,
 * so without this check the gap disappears with the terminal's scrollback.
 *
 * @module
 */

import type { ICliFileSystem } from '../utils/file-writer.ts';
import { joinPath } from '../utils/file-writer.ts';
import { readBarrel } from '../diagnostics/barrel-drift.ts';
import {
  ConfigParseTimeoutError,
  loadConfigParser,
  parseConfigAst,
} from '../diagnostics/config-ast.ts';
import { composedElsewhere } from '../diagnostics/wiring.ts';
import { lexImportSpecifiers } from '../utils/import-specifiers.ts';
import { detectPlugins } from '../utils/plugin-detector.ts';
import { omittedCapabilities, readAdoptedConfig } from './adopt-config.ts';
import { MEMBERS_DIR, type WorkspaceManifest, type WorkspaceMember } from './manifest.ts';
import { missingModuleCalls } from './rewire.ts';
import { brokerSpec } from './transport.ts';

/** A member whose configuration leaves the CLI-owned modules unused (setu.W009). */
export interface MemberUnwiredFinding {
  readonly kind: 'member-unwired';
  readonly path: 'setu.config.ts';
  /** Whether nothing is imported from `src/transport/index.ts`. */
  readonly transport: boolean;
  /** Whether the template's empty static service map is still registered. */
  readonly discovery: boolean;
  /** The changes to make, as `setu adopt` prints them: lines to add, and comments naming what to replace. */
  readonly lines: readonly string[];
}

/** The transport module, however the import spells its extension or index. */
const TRANSPORT_IMPORT = /(?:^|\/)src\/transport(?:\/index(?:\.[cm]?[jt]s)?)?$/;

/**
 * Checks one member. A timeout reports an unreadable config. A config the
 * wiring analysis cannot classify, one that delegates `createApp`, and one
 * that composes no application leave the proposed lines unconfirmed.
 *
 * @param fs - The CLI's filesystem
 * @param dir - The member directory (absolute)
 * @param root - The workspace root (absolute)
 * @param manifest - The workspace manifest
 * @param member - The manifest's entry for the member
 * @returns The finding, or `undefined` when no missing line can be confirmed
 * @throws {ConfigParseTimeoutError} When the member config cannot be parsed in time
 */
export async function findUnwiredMember(
  fs: ICliFileSystem,
  dir: string,
  root: string,
  manifest: WorkspaceManifest,
  member: WorkspaceMember,
): Promise<MemberUnwiredFinding | undefined> {
  const path = joinPath(MEMBERS_DIR, member.name, 'setu.config.ts');
  const read = await readBarrel(fs, dir, joinPath(dir, 'setu.config.ts'));
  if (read.kind !== 'source') return undefined;
  const ast = await parseConfigAst(read.source);
  if (ast.undecidable?.timeout !== undefined)
    throw new ConfigParseTimeoutError(ast.undecidable.timeout, path);
  if (ast.undecidable !== undefined || composedElsewhere(ast) !== undefined) return undefined;
  if (!ast.calls.has('createApplication') && ast.starterCalls.length === 0) return undefined;
  const imports = lexImportSpecifiers(read.source);
  if (imports.kind !== 'ok') return undefined;

  const transport = !imports.spans.some(
    (span) => span.kind === 'static' && !span.typeOnly && TRANSPORT_IMPORT.test(span.value),
  );
  const discovery = ast.emptyStaticDiscovery;
  if (!transport && !discovery) return undefined;

  const parser = await loadConfigParser();
  const omitted = omittedCapabilities(
    parser,
    readAdoptedConfig(parser, read.source, path),
    await detectPlugins(fs, dir),
    brokerSpec(manifest.broker, manifest.redisClient),
    manifest.brokerUrl,
  );
  const lines = await missingModuleCalls(fs, root, manifest, member, {
    omitted,
    emptyStaticDiscovery: discovery,
  });
  return lines.length === 0
    ? undefined
    : { kind: 'member-unwired', path: 'setu.config.ts', transport, discovery, lines };
}
