/**
 * Compose project names, and the host ports two Compose files share.
 *
 * Compose groups containers and volumes by project name, not by file. An adopted
 * project keeps its own `docker/compose.yaml` inside the member while the
 * workspace writes one at the root, so two files under one name would each treat
 * the other's containers as its own.
 *
 * @module
 */

import type { IFileSystem } from '@setu-ts/common';

import { MEMBERS_DIR, readWorkspaceManifest, workspaceProjectSlugOf } from './manifest.ts';

/**
 * The project name a Compose file states at its top level.
 *
 * @param text - The Compose file
 * @returns The name, a variable's default when it reads one, or undefined
 */
export function composeFileName(text: string): string | undefined {
  const line = text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .find((candidate) => /^(?:name|"name"|'name')[ \t]*:/.test(candidate));
  if (line === undefined) return undefined;
  const value = line
    .slice(line.indexOf(':') + 1)
    .replace(/[ \t]#.*$/, '')
    .trim()
    .replace(/^(["'])(.*)\1$/, '$2');
  const fallback = /^\$\{[A-Za-z_][A-Za-z0-9_]*:?-([^}]*)\}$/.exec(value);
  const name = fallback?.[1] ?? value;
  return name === '' ? undefined : name;
}

/**
 * The host ports a Compose file publishes, with each variable at its default.
 *
 * @param text - The Compose file
 * @returns The ports of its short-form `ports:` entries
 */
export function composeHostPorts(text: string): ReadonlySet<string> {
  const ports = new Set<string>();
  for (const line of text.split('\n')) {
    const entry =
      /^\s*-\s*["']?(?:\d+\.\d+\.\d+\.\d+:)?(?:\$\{[A-Za-z_][A-Za-z0-9_]*:?-(\d+)\}|(\d+)):\d+/.exec(
        line,
      );
    const port = entry?.[1] ?? entry?.[2];
    if (port !== undefined) ports.add(port);
  }
  return ports;
}

/**
 * The name a Compose file written into a project directory gets.
 *
 * The directory's own name, unless the directory is a workspace member whose
 * workspace already runs under that name.
 *
 * @param fs - The filesystem to read through
 * @param dir - The project directory (absolute)
 * @returns The Compose project name
 */
export async function projectComposeName(fs: IFileSystem, dir: string): Promise<string> {
  const own = workspaceProjectSlugOf(dir);
  const parts = dir.replace(/\/+$/, '').split('/');
  if (parts.at(-2) !== MEMBERS_DIR) return own;
  const root = parts.slice(0, -2).join('/') || '/';
  const workspace = await readWorkspaceManifest(fs, root);
  return workspace.ok && workspace.manifest.name === own
    ? `${workspace.manifest.name}-${own}`
    : own;
}
