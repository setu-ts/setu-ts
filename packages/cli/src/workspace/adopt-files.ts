/**
 * The files a conversion to a workspace writes.
 *
 * `setu adopt` plans from this list, and reads the record of a conversion that was cut off against
 * it, so the two cannot disagree.
 *
 * @module
 */

import type { IFileSystem } from '@setu-ts/common';
import { nodeRedisModuleFile } from '../templates/node-redis.ts';
import type { GeneratedFile } from '../utils/file-writer.ts';
import { joinPath } from '../utils/file-writer.ts';
import { memberIgnorePath } from './adopt.ts';
import { workspaceContainerFiles } from './compose.ts';
import { DISCOVERY_MODULE, renderDiscoveryModule } from './discovery-module.ts';
import { workspaceK8sFiles } from './k8s.ts';
import { MEMBERS_DIR, WORKSPACE_VERSION, type WorkspaceManifest } from './manifest.ts';
import { memberTransportModule } from './rewire.ts';
import { workspaceRootFiles } from './root-files.ts';
import { WORKSPACE_RUNTIMES, workspaceProfile } from './runtime-profile.ts';
import { BROKERS, brokerSpec } from './transport.ts';

/** What the written files depend on. */
export interface ConversionInput {
  /** The filesystem. */
  readonly fs: IFileSystem;
  /** The project directory (absolute). */
  readonly project: string;
  /** The workspace the project becomes, with its one member. */
  readonly manifest: WorkspaceManifest;
  /** The port the workspace counts from. */
  readonly basePort: number;
  /** The bare `@setu-ts` package names the project declares. */
  readonly plugins: ReadonlySet<string>;
  /** The files written because of what moved, such as the member's `.gitignore`. */
  readonly beside: readonly GeneratedFile[];
}

/**
 * Lists the files a conversion writes, before it leaves out the ones the project keeps.
 *
 * @param input - What the files depend on
 * @returns The files, relative to the project
 */
export async function conversionFiles(input: ConversionInput): Promise<readonly GeneratedFile[]> {
  const { manifest, plugins } = input;
  const member = manifest.members[0]!;
  const memberRoot = joinPath(MEMBERS_DIR, member.name);
  const profile = workspaceProfile(manifest.runtime);
  const transport = brokerSpec(manifest.broker, manifest.redisClient);
  // The generated transport module builds its node-redis clients through this helper. A project
  // that has one keeps its own.
  const helper =
    manifest.redisClient === 'node-redis' &&
    ['full-stack-starter', 'messaging-plugin', 'queue-plugin'].some((name) => plugins.has(name))
      ? [nodeRedisModuleFile()].map((file) => ({
          ...file,
          path: joinPath(memberRoot, file.path),
          createOnly: true,
        }))
      : [];
  return [
    ...workspaceRootFiles(member.name, input.basePort, transport, profile, manifest.brokerUrl),
    ...input.beside,
    {
      path: joinPath(memberRoot, DISCOVERY_MODULE),
      contents: renderDiscoveryModule(member, manifest.members, profile),
    },
    // The packages are passed in, because the member is not on disk yet to be read.
    await memberTransportModule(input.fs, input.project, manifest, member, plugins),
    ...helper,
    // The project's own ignore rules are recorded on the member and its Dockerfile has moved,
    // so the root's copies are written whatever is at those paths now.
    ...workspaceContainerFiles(manifest, transport, profile).map((file) =>
      file.keepEdited === true ? { ...file, keepEdited: false } : file,
    ),
    ...workspaceK8sFiles(manifest, transport),
  ];
}

/**
 * Lists every path a conversion can write for a member, whatever the project was.
 *
 * @param fs - The filesystem
 * @param project - The project directory (absolute)
 * @param name - The member's name
 * @returns The paths, relative to the project
 */
export async function conversionPaths(
  fs: IFileSystem,
  project: string,
  name: string,
): Promise<ReadonlySet<string>> {
  const paths = new Set<string>();
  const beside = [{ path: memberIgnorePath(joinPath(MEMBERS_DIR, name)), contents: '' }];
  for (const runtime of WORKSPACE_RUNTIMES) {
    for (const broker of BROKERS) {
      const files = await conversionFiles({
        fs,
        project,
        manifest: {
          version: WORKSPACE_VERSION,
          name,
          runtime,
          basePort: 3000,
          broker,
          redisClient: 'node-redis',
          members: [{ name, port: 3000 }],
        },
        basePort: 3000,
        plugins: new Set(['full-stack-starter']),
        beside,
      });
      for (const file of files) paths.add(file.path);
    }
  }
  return paths;
}
