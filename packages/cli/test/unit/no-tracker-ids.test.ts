/**
 * Nothing the CLI emits carries a tracker id.
 *
 * A milestone or audit ticket number means nothing to the developer who reads
 * a generated file; the comment must state the reason on its own. This renders
 * every template host the baseline enumerates (plus full-stack, whose starter
 * and dev entry are templates too) and every built-in schematic in each style,
 * and refuses any emitted file matching the tracker's id forms. Source comments
 * that are never emitted are out of scope.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { TARGET_RUNTIMES, type TargetRuntime } from '../../src/constants.ts';
import {
  getSchematic,
  listSchematics,
  type SchematicOptions,
} from '../../src/schematics/registry.ts';
import { deriveNames } from '../../src/utils/names.ts';
import { FULL_STACK_TEMPLATE } from '../../src/templates/full-stack.ts';
import { projectFiles, resolveHost } from '../../src/templates/project-files.ts';
import type { GeneratedFile } from '../../src/utils/file-writer.ts';
import {
  BASELINE_HOSTS,
  BASELINE_NAME,
  BASELINE_PAIRS,
} from '../fixtures/capture-template-baseline.ts';

/** A milestone or audit ticket id in the tracker's two forms. */
const TRACKER_ID = /\b(?:M\d{2,3}[a-z]?|[XV]\d{1,3}-\d+)\b/;

/** The emitted files whose contents carry a tracker id. */
function offenders(files: readonly GeneratedFile[]): readonly string[] {
  return files.filter((file) => TRACKER_ID.test(file.contents)).map((file) => file.path);
}

describe('template output', () => {
  for (const [hostName, runtime] of BASELINE_PAIRS) {
    it(`${hostName}/${runtime} emits no tracker id`, () => {
      const host = BASELINE_HOSTS[hostName];
      expect(host, hostName).toBeDefined();
      const files = projectFiles(BASELINE_NAME, runtime, resolveHost(host!, runtime));
      expect(offenders(files)).toEqual([]);
    });
  }
  for (const runtime of TARGET_RUNTIMES) {
    it(`full-stack/${runtime} emits no tracker id`, () => {
      const files = projectFiles(BASELINE_NAME, runtime, resolveHost(FULL_STACK_TEMPLATE, runtime));
      expect(offenders(files)).toEqual([]);
    });
  }
});

/** Every plugin a built-in schematic reads, so each renders its fullest shape. */
const GATE_PLUGINS: readonly string[] = [
  'common',
  'validation-plugin',
  'openapi-plugin',
  'auth-plugin',
  'health-plugin',
  'metrics-plugin',
  'cqrs-plugin',
  'events-plugin',
  'queue-plugin',
  'database-plugin',
  'websocket-plugin',
  'sse-plugin',
  'exceptions',
];

const STYLES: readonly (readonly [style: string, plugins: ReadonlySet<string>])[] = [
  ['functional', new Set(GATE_PLUGINS)],
  ['class-based', new Set([...GATE_PLUGINS, 'decorator-plugin', 'di-plugin'])],
  // The full-stack module shape is the functional style with react-router-plugin.
  ['full-stack', new Set([...GATE_PLUGINS, 'react-router-plugin'])],
  // Without queue-plugin, `g job` renders its standalone factory shape.
  ['functional without queue-plugin', new Set(GATE_PLUGINS.filter((p) => p !== 'queue-plugin'))],
];

function schematicOptions(runtime: TargetRuntime, plugins: ReadonlySet<string>): SchematicOptions {
  return {
    runtime,
    plugins,
    now: () => 0,
    modules: ['billing'],
    artifacts: {},
    migrations: [],
    ...(plugins.has('react-router-plugin') ? { page: true, api: true } : {}),
  };
}

describe('schematic output', () => {
  for (const { name } of listSchematics()) {
    for (const [style, plugins] of STYLES) {
      for (const runtime of TARGET_RUNTIMES) {
        it(`${name} (${style}, ${runtime}) emits no tracker id`, () => {
          const factory = getSchematic(name)!.factory;
          const files = factory(deriveNames('order-item'), schematicOptions(runtime, plugins));
          expect(offenders(files)).toEqual([]);
        });
      }
    }
  }
});
