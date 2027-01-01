/**
 * The files a conversion to a workspace writes.
 *
 * @module
 */

import { parseEnv, type IFileSystem } from '@setu-ts/common';
import { nodeRedisModuleFile } from '../templates/node-redis.ts';
import type { GeneratedFile } from '../utils/file-writer.ts';
import { joinPath, readExistingText } from '../utils/file-writer.ts';
import { workspaceContainerFiles } from './compose.ts';
import { DISCOVERY_MODULE, renderDiscoveryModule } from './discovery-module.ts';
import { workspaceK8sFiles } from './k8s.ts';
import { MEMBERS_DIR, type WorkspaceManifest } from './manifest.ts';
import { memberTransportModule } from './rewire.ts';
import { operatorSecretsIgnore } from './operator-secrets.ts';
import { workspaceRootFiles } from './root-files.ts';
import { workspaceProfile } from './runtime-profile.ts';
import { secretValuesPath } from './secrets.ts';
import { brokerSpec } from './transport.ts';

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
 * The member's secrets file for `workspace deploy`: one commented entry per variable that the
 * project's `.env.example` leaves empty, so a deploy still refuses until each is given. It never
 * holds a value.
 *
 * @param input - What the files depend on
 * @returns The file, or none when the example is absent, unreadable or leaves nothing empty
 */
async function operatorSecretsFile(input: ConversionInput): Promise<readonly GeneratedFile[]> {
  let values: Readonly<Record<string, string>>;
  try {
    const example = await readExistingText(input.fs, joinPath(input.project, '.env.example'));
    values = parseEnv(example ?? '');
  } catch {
    // Deploy reads the same file and names the problem.
    return [];
  }
  const names = Object.keys(values).filter((name) => values[name] === '');
  if (names.length === 0) return [];
  return [
    {
      path: secretValuesPath(input.manifest.members[0]!.name),
      contents: [
        '# Remove the `#` of each line and give its value. Leave it empty only when empty is meant.\n',
        ...names.map((name) => `# ${name}=\n`),
      ].join(''),
      managed: true,
      secret: true,
    },
    // Without a root `.gitignore`, the conversion writes one that covers the folder.
    ...((await readExistingText(input.fs, joinPath(input.project, '.gitignore'))) === undefined
      ? []
      : await operatorSecretsIgnore(input.fs, input.project)),
  ];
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
    ...(await operatorSecretsFile(input)),
  ];
}
