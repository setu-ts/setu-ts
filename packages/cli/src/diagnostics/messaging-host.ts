/**
 * Whether a project has messaging, and whether the CLI owns its messaging barrel.
 *
 * Read from the configuration as well as the manifest: a starter registers
 * messaging with no package of its own in the project, and on Workers the
 * `CloudflarePlugin` call serves it while an installed `messaging-plugin` cannot.
 *
 * @module
 */
import { MESSAGING_BARREL, MESSAGING_BARREL_MARKER } from '../seams/messaging.ts';
import { joinPath, type ICliFileSystem } from '../utils/file-writer.ts';
import { readBarrel } from './barrel-drift.ts';
import { ConfigParseTimeoutError, parseConfigAst, type ConfigAst } from './config-ast.ts';
import { composedElsewhere } from './wiring.ts';

/** The packages whose presence makes the configuration, not the manifest, decide. */
const CONFIGURED_SOURCES = ['microservice-starter', 'full-stack-starter', 'cloudflare-plugin'];

/** What the generators, the check and the agent brief need to know about messaging. */
export interface MessagingHost {
  /**
   * `served` when a broker is registered, `absent` when none is, and `unreadable`
   * when only the configuration can say and it cannot be read.
   */
  readonly state: 'served' | 'absent' | 'unreadable';
  /** Whether a starter registers it, on every runtime. */
  readonly starter: boolean;
  /**
   * What the Workers `messaging` option says about `rpc`, which a responder needs
   * there; undefined where the broker is not Cloudflare's.
   */
  readonly workersRpc?: 'set' | 'absent' | 'unknown';
  /** Whether `src/messaging/index.ts` is absent or starts with the CLI's marker line. */
  readonly ownsBarrel: boolean;
}

/** Whether the CLI may render the messaging barrel in this project. */
export function hasMessagingSeam(host: MessagingHost): boolean {
  return host.state === 'served' && host.ownsBarrel;
}

/**
 * Reads the messaging facts of one project.
 *
 * @param fs - The filesystem to read through
 * @param dir - The project directory
 * @param installed - The `@setu-ts` packages detected in the project
 * @param ast - The parsed configuration, or undefined when it cannot be read
 * @returns The facts
 */
export async function readMessagingHost(
  fs: ICliFileSystem,
  dir: string,
  installed: ReadonlySet<string>,
  ast: ConfigAst | undefined,
): Promise<MessagingHost> {
  const barrel = await readBarrel(fs, dir, joinPath(dir, MESSAGING_BARREL));
  const ownsBarrel =
    barrel.kind === 'absent' ||
    (barrel.kind === 'source' && barrel.source.startsWith(MESSAGING_BARREL_MARKER));
  if (ast?.starterOwnedPackages.has('messaging-plugin') === true)
    return { state: 'served', starter: true, ownsBarrel };
  if (ast?.cloudflareMessaging === true)
    return {
      state: 'served',
      starter: false,
      workersRpc: ast.cloudflareMessagingRpc,
      ownsBarrel,
    };
  const unread =
    ast === undefined || ast.undecidable !== undefined || composedElsewhere(ast) !== undefined;
  if (
    ast?.undecidable?.timeout !== undefined ||
    (unread && CONFIGURED_SOURCES.some((pkg) => installed.has(pkg)))
  )
    return { state: 'unreadable', starter: false, ownsBarrel };
  const served = ast?.workers !== true && installed.has('messaging-plugin');
  return { state: served ? 'served' : 'absent', starter: false, ownsBarrel };
}

/** Reads messaging facts, with a named timeout when the caller supplies a config path. */
export async function detectMessagingHost(
  fs: ICliFileSystem,
  dir: string,
  installed: ReadonlySet<string>,
  pathOnTimeout?: string,
): Promise<MessagingHost> {
  const read = await readBarrel(fs, dir, joinPath(dir, 'setu.config.ts'));
  const ast =
    read.kind === 'unreadable'
      ? undefined
      : await parseConfigAst(read.kind === 'source' ? read.source : '');
  const timeout = ast?.undecidable?.timeout;
  if (timeout !== undefined && pathOnTimeout !== undefined)
    throw new ConfigParseTimeoutError(timeout, pathOnTimeout);
  return await readMessagingHost(fs, dir, installed, ast);
}
