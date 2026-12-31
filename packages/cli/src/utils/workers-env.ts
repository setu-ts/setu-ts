/** What a Workers project declares for its `env`, for a boot outside `wrangler`. @module */
import { parseEnv, type IFileSystem } from '@setu-ts/common';
import { readBarrel } from '../diagnostics/barrel-drift.ts';
import { joinPath } from './file-writer.ts';

/** The names and values a Worker's `env` holds. */
export interface WorkersEnv {
  /** Binding names: KV, R2, D1, queues, services, Durable Objects and the rest. */
  readonly bindings: readonly string[];
  /** Text variables: `[vars]`, overridden by `.dev.vars` as `wrangler dev` does. */
  readonly variables: Readonly<Record<string, string>>;
}

/** A TOML line without its comment; a `#` inside a string stays. */
function withoutComment(line: string): string {
  return /^(?:"(?:\\.|[^"\\])*"|'[^']*'|[^#"'])*/.exec(line)?.[0] ?? '';
}

/** The text of a TOML string, or `undefined` for any other value. */
function tomlString(value: string): string | undefined {
  const text = value.trim();
  if (/^'[^']*'$/.test(text)) return text.slice(1, -1);
  if (!/^"(?:\\.|[^"\\])*"$/.test(text)) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === 'string' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Reads the names a `wrangler.toml` declares for the top-level environment.
 *
 * Only the forms `wrangler` documents are read: `binding = "NAME"` in any table
 * or inline table, `name = "NAME"` among the Durable Object bindings, and the
 * keys of `[vars]`. A named environment (`[env.<name>]`) is another deployment
 * and is left out.
 *
 * @param source - The file's text
 * @returns The binding names and the text variables
 */
export function readWranglerEnv(source: string): WorkersEnv {
  const bindings = new Set<string>();
  const variables: Record<string, string> = {};
  let table = '';
  let durableArray = false;
  for (const raw of source.split(/\r?\n/)) {
    const line = withoutComment(raw).trim();
    const header = /^\[\[?\s*([^\]]+?)\s*\]\]?$/.exec(line);
    if (header !== null) {
      table = header[1]!.replace(/\s*\.\s*/g, '.');
      durableArray = false;
      continue;
    }
    if (table === 'env' || table.startsWith('env.')) continue;
    for (const match of line.matchAll(/(?:^|[{,\s])binding\s*=\s*("[^"]*"|'[^']*')/g))
      bindings.add(match[1]!.slice(1, -1));
    // `[[durable_objects.bindings]]`, or `bindings = [{ name = "…", … }]` under `[durable_objects]`.
    if (table === 'durable_objects' && /^bindings\s*=/.test(line)) durableArray = true;
    if (table === '' && /^durable_objects(?:\.bindings)?\s*=/.test(line)) durableArray = true;
    if (table === 'durable_objects.bindings' || durableArray)
      for (const match of line.matchAll(/(?:^|[{,\s])name\s*=\s*("[^"]*"|'[^']*')/g))
        bindings.add(match[1]!.slice(1, -1));
    if (durableArray && line.endsWith(']')) durableArray = false;
    if (table === 'vars') {
      const pair = /^([A-Za-z0-9_-]+|"[^"]+")\s*=\s*(.+)$/.exec(line);
      const value = pair === null ? undefined : tomlString(pair[2]!);
      if (pair !== null && value !== undefined) variables[pair[1]!.replace(/^"|"$/g, '')] = value;
    }
  }
  bindings.delete('');
  return { bindings: [...bindings], variables };
}

/**
 * Reads what a project declares for its Worker's `env`.
 *
 * @param fs - The CLI's filesystem
 * @param dir - The project root (absolute)
 * @returns The declared names; empty for a project without `wrangler.toml`
 */
export async function readWorkersEnv(fs: IFileSystem, dir: string): Promise<WorkersEnv> {
  const config = await readBarrel(fs, dir, joinPath(dir, 'wrangler.toml'));
  if (config.kind !== 'source') return { bindings: [], variables: {} };
  const declared = readWranglerEnv(config.source);
  const local = await readBarrel(fs, dir, joinPath(dir, '.dev.vars'));
  if (local.kind !== 'source') return declared;
  try {
    return { ...declared, variables: { ...declared.variables, ...parseEnv(local.source) } };
  } catch {
    // wrangler reads a file this parser refuses; the names it declares stay unknown here.
    return declared;
  }
}
