/**
 * The name a project goes by among the services it exchanges messages with.
 *
 * @module
 */
import type { IFileSystem } from '@setu-ts/common';
import { workspaceMemberOf } from '../app-loader.ts';
import { readJsonManifest } from './manifest-reader.ts';

/** What a generated message handler needs from the project it is written into. */
export interface ServiceIdentity {
  /** The member's name, else the package's without its scope, else the folder's. */
  readonly name: string;
  /** The broker whose topics the operator creates, when the project uses one. */
  readonly broker?: 'pubsub' | 'service-bus';
}

/** Each broker that creates no topic, by the client package a project on it installs. */
const CLIENTS = [
  ['@google-cloud/pubsub', 'pubsub'],
  ['@azure/service-bus', 'service-bus'],
] as const;

/**
 * Reads a project's service name and the broker it is on.
 *
 * @param fs - The filesystem to read through
 * @param dir - The project directory
 * @param manifests - The project's readable manifests
 * @returns The identity
 */
export async function serviceIdentity(
  fs: IFileSystem,
  dir: string,
  manifests: readonly { readonly path: string }[],
): Promise<ServiceIdentity> {
  const found = await workspaceMemberOf(fs, dir);
  let name: string | undefined = found?.member.name;
  const packages = new Set<string>();
  for (const manifest of manifests) {
    const read = await readJsonManifest(fs, manifest.path);
    if (read.kind !== 'ok' || typeof read.value !== 'object' || read.value === null) continue;
    const record = read.value as Record<string, unknown>;
    if (name === undefined && typeof record['name'] === 'string') {
      const bare = record['name'].slice(record['name'].lastIndexOf('/') + 1);
      if (bare !== '') name = bare;
    }
    for (const field of ['imports', 'dependencies']) {
      const entries = record[field];
      if (typeof entries === 'object' && entries !== null)
        for (const key of Object.keys(entries)) packages.add(key);
    }
  }
  const shared = found?.manifest.broker;
  const broker = CLIENTS.find(([pkg, id]) =>
    shared === undefined ? packages.has(pkg) : shared === id,
  )?.[1];
  return {
    name:
      name ??
      dir
        .split(/[\\/]/)
        .filter((part) => part !== '')
        .at(-1) ??
      'app',
    ...(broker === undefined ? {} : { broker }),
  };
}
