/**
 * The framework packages that can register `ServiceDiscoveryPlugin` themselves,
 * derived from the repository's manifests: every package whose dependencies,
 * peer or optional dependencies name the plugin, then every package that
 * depends on one of those. A package that installs the plugin may register it;
 * listing one that does not only makes the check refuse more often.
 *
 * @module
 */
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { DISCOVERY_REGISTERING_PACKAGES } from '../../../src/workspace/rewire.ts';

const ROOT = fileURLToPath(new URL('../../../../../', import.meta.url));
const PLUGIN = '@setu-ts/service-discovery-plugin';

type Manifest = { readonly name: string } & Record<string, unknown>;

async function manifests(): Promise<Manifest[]> {
  const found: Manifest[] = [];
  for (const parent of ['packages', 'packages/starters']) {
    for (const name of await readdir(join(ROOT, parent))) {
      try {
        found.push(
          JSON.parse(await readFile(join(ROOT, parent, name, 'package.json'), 'utf8')) as Manifest,
        );
      } catch {
        // Not a package.
      }
    }
  }
  return found;
}

function installs(manifest: Manifest): readonly string[] {
  return ['dependencies', 'peerDependencies', 'optionalDependencies'].flatMap((field) => {
    const deps = manifest[field];
    return typeof deps === 'object' && deps !== null ? Object.keys(deps) : [];
  });
}

it('lists exactly the packages that install the plugin, and their dependents', async () => {
  const all = (await manifests()).filter(
    (manifest) => manifest.name !== PLUGIN && manifest.name !== '@setu-ts/cli',
  );
  const registering = new Set<string>([PLUGIN]);
  for (let grew = true; grew;) {
    grew = false;
    for (const manifest of all) {
      if (registering.has(manifest.name)) continue;
      if (installs(manifest).some((dep) => registering.has(dep))) {
        registering.add(manifest.name);
        grew = true;
      }
    }
  }
  registering.delete(PLUGIN);
  expect([...DISCOVERY_REGISTERING_PACKAGES]).toEqual([...registering].sort());
});
