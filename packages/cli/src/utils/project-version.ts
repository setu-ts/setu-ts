/**
 * Whether this CLI's packages fit a project.
 *
 * Framework packages of one project are released together, so a command that adds one writes its
 * own version. In a project on an older release line that is a mix nobody tested.
 *
 * @module
 */

import type { IFileSystem } from '@setu-ts/common';

import { PROGRAM_NAME } from '../constants.ts';
import { VERSION } from '../version.ts';
import { joinPath } from './file-writer.ts';
import { readJsonManifest } from './manifest-reader.ts';
import { escapeName } from './names.ts';
import { siteUrl } from './repository-links.ts';
import { detectTargetRuntime } from './runtime-detector.ts';

/** A release line as numbers: `[0, 14]` for 0.14.x and `[1]` for 1.x. */
type ReleaseLine = readonly number[];

/** The line of a version or range such as `^0.13.0` or `npm:@setu-ts/kernel@^0.13.0/sub`. */
function releaseLine(specifier: string): ReleaseLine | undefined {
  // Two ranges may fit either version, so neither says which one the project is on.
  if (specifier.includes('||')) return undefined;
  const [, major, minor] =
    /(?:^|@)[\^~=v]*(\d{1,9})(?:\.(\d{1,9}))?[^@]*$/.exec(specifier) ?? [];
  if (major === undefined) return undefined;
  return major === '0' ? [0, Number(minor ?? 0)] : [Number(major)];
}

/** Whether line `a` came out before line `b`. */
function isOlder(a: ReleaseLine, b: ReleaseLine): boolean {
  return a[0] === b[0] ? (a[1] ?? 0) < (b[1] ?? 0) : a[0]! < b[0]!;
}

/** The framework packages a directory's manifests declare, with their versions. */
async function frameworkPins(fs: IFileSystem, dir: string): Promise<[string, string][]> {
  const pins: [string, string][] = [];
  for (const name of ['deno.json', 'deno.jsonc', 'package.json']) {
    const read = await readJsonManifest(fs, joinPath(dir, name));
    if (read.kind !== 'ok' || typeof read.value !== 'object' || read.value === null) continue;
    for (const field of ['imports', 'dependencies', 'devDependencies']) {
      const entries = (read.value as Record<string, unknown>)[field];
      if (typeof entries !== 'object' || entries === null) continue;
      for (const [key, specifier] of Object.entries(entries)) {
        // The CLI is a tool beside the application: its own pin says nothing about the packages.
        if (!key.startsWith('@setu-ts/') || key.startsWith('@setu-ts/cli')) continue;
        if (typeof specifier === 'string') pins.push([key, specifier]);
      }
    }
  }
  return pins;
}

/**
 * Why this CLI may not add packages to a project: it is on a newer release line.
 *
 * A pin that names no version, such as `workspace:*`, says nothing and is passed over, and so is a
 * manifest that cannot be read: the command that needs it reports that itself.
 *
 * @param fs - The filesystem
 * @param dirs - The project, or a workspace root and its members
 * @param command - The command being run, without its arguments (`add`)
 * @returns The lines to print, or `undefined` when the versions fit
 */
export async function newerCliRefusal(
  fs: IFileSystem,
  dirs: readonly string[],
  command: string,
): Promise<readonly string[] | undefined> {
  const own = releaseLine(VERSION)!;
  let oldest: { readonly line: ReleaseLine; readonly pin: string } | undefined;
  for (const dir of dirs) {
    for (const [name, specifier] of await frameworkPins(fs, dir)) {
      const line = releaseLine(specifier);
      if (line === undefined || !isOlder(line, oldest?.line ?? own)) continue;
      oldest = { line, pin: `${name} ${specifier}` };
    }
  }
  if (oldest === undefined) return undefined;
  // The project's runtime decides how its own CLI is started; one that cannot be read uses npm.
  const runtime = await detectTargetRuntime(fs, dirs[0]!).catch(() => 'node');
  const runner =
    runtime === 'deno' ? 'deno run -A --no-lock npm:' : runtime === 'bun' ? 'bunx ' : 'npx ';
  return [
    `This project is on an older Setu-TS (${escapeName(oldest.pin)}) than this ${PROGRAM_NAME} (${VERSION}), and their packages do not fit together. Nothing was written.`,
    `Run the project's own version:  ${runner}@setu-ts/cli@${oldest.line.join('.')} ${command} …`,
    `Or upgrade the project first:   ${siteUrl('docs/upgrading/')}`,
  ];
}
