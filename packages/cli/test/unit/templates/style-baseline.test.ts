import * as nodeFs from 'node:fs/promises';
/**
 * The byte identity of every existing template's output.
 *
 * `template-baseline.json` was captured by the NAMED script
 * `test/fixtures/capture-template-baseline.ts` BEFORE any template change in
 * M99e, refreshed for M101g's reviewed factory and smoke-test changes, and
 * M119c's reviewed Node test-runner flag and `swagger-ui-dist` pin, and
 * M119h's reviewed Workers test lane (V10-23), M118's reviewed manifest
 * check tasks and CLI devDependency, the REST performance fix's Pino logger
 * choice (config and runtime dependencies only), and M120's reviewed production
 * scripts, README sections, `.gitignore` line and new `Dockerfile`/`.dockerignore`, M120b's
 * reviewed build-secret mount on every Dockerfile install step, the controllers
 * redesign's flat start (every `setu.config.ts` and functional controllers barrel; the
 * functional greeting example moved from `src/modules/greeting/` to `src/controllers/` and
 * `src/services/`; no `src/modules/index.ts`), and M131a's reviewed local start scripts
 * loading `.env` through the runtime (Node `--env-file-if-exists=.env`, Deno
 * `--env-file=.env`, the `.env` comment), and its Node OpenTelemetry preload
 * (`instrumentation.mjs`, `--import` in the Node scripts and image) and masked
 * one-line start failure in `main.ts` — which change exactly `package.json`,
 * `deno.json`, `.env`, `main.ts`, `Dockerfile` and the new `instrumentation.mjs`; and
 * M131d's README link to the site instead of GitHub (X93-7), which changes only `README.md`;
 * M137b's `OpenApiPlugin({ errorSchema: 'rfc9457' })`, which changes only `setu.config.ts` (reversing
 * it reproduces every previous hash); M140a's body bounds, local ignore rules and Deno
 * cooldown/check pin; M143o's Workers toolchain pins (`wrangler ~4.153.0`,
 * `@cloudflare/workers-types ^5.20261023.1`), which change only the three Workers `package.json`
 * hashes; and the dependency-age cooldown's new root `.npmrc` (Node, Workers) and `bunfig.toml`
 * (Bun), which add files and change no existing hash; and the reply inbox's SQLite-backed
 * migration and the queue consumer's dead-letter note, which change the three Workers
 * `wrangler.toml` hashes (the microservice Workers `README.md` hash changes with the one-inbox
 * `Calling another Worker` guidance); and the Deno image's removal of the CLI pin, which
 * changes only the Deno `Dockerfile` hash (reversing it reproduces the previous one);
 * and the message handlers' own `src/messaging/index.ts` with its `setu.config.ts` lines in the
 * functional microservice projects, their two schematics in the class-based `src/ingress/index.ts`
 * header, the OpenTelemetry preload that resolves its hook from the project and skips worker
 * threads, and the Workers `wrangler` pin, compatibility settings and test secrets; and the
 * check in `test/support/server.ts` that refuses a database the tests do not own, which changes
 * only that file's hash on Node, Deno and Bun; and the README's setup steps after cloning,
 * which change only `README.md`:
 *
 *   node packages/cli/test/fixtures/capture-template-baseline.ts
 *
 * M118 updates only manifest hashes, verifying that reversing the new check
 * string and devDependency reproduces each previous hash. M120 likewise
 * verified, once and uncommitted, that reversing its script, README and
 * ignore changes (and dropping the two new files) reproduces every previous
 * hash before re-capturing. This test
 * re-renders every (host, runtime) pair the script captured — through the
 * same `resolveHost` + `projectFiles` path the `new` command uses — and
 * asserts the file set and every hash match. A refactor of a renderer's
 * inputs cannot otherwise tell "unchanged" from "consistently different", and
 * the four existing templates are published output (M76's precedent).
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { TARGET_RUNTIMES, type TargetRuntime } from '../../../src/constants.ts';
import { projectFiles, resolveHost } from '../../../src/templates/project-files.ts';
import type { TemplateHost } from '../../../src/templates/registry.ts';
import {
  BASELINE_HOSTS,
  BASELINE_NAME,
  BASELINE_PAIRS,
  baselineHash,
} from '../../fixtures/capture-template-baseline.ts';

const baseline = JSON.parse(
  await nodeFs.readFile(new URL('../../fixtures/template-baseline.json', import.meta.url), 'utf8'),
) as Record<string, Record<string, string>>;

/**
 * Renders one host for one runtime into the same `{ path: sha256 }` map the
 * capture script wrote, so the two are comparable field for field.
 *
 * @param host - The host to render
 * @param runtime - The runtime target to render for
 * @returns The per-file hash map
 */
async function render(host: TemplateHost, runtime: TargetRuntime): Promise<Record<string, string>> {
  const files = projectFiles(BASELINE_NAME, runtime, resolveHost(host, runtime));
  const hashes: Record<string, string> = {};
  for (const file of files) hashes[file.path] = await baselineHash(file.contents);
  return hashes;
}

describe('template output is byte-identical to the pre-refactor baseline', () => {
  // The pair list is asserted, not just iterated: the capture script and this
  // test share one enumeration, but a hand-edited fixture that dropped a pair
  // would otherwise shrink the gate silently.
  it('pins exactly the pairs the capture script enumerated', () => {
    const expected = [
      ...TARGET_RUNTIMES.map((runtime) => `rest/${runtime}`),
      ...TARGET_RUNTIMES.map((runtime) => `microservice/${runtime}`),
      ...TARGET_RUNTIMES.map((runtime) => `class-based/${runtime}`),
      'minimal/deno',
    ];
    expect(BASELINE_PAIRS.map(([host, runtime]) => `${host}/${runtime}`)).toEqual(expected);
    expect(Object.keys(baseline).sort()).toEqual([...expected].sort());
  });

  for (const [hostName, runtime] of BASELINE_PAIRS) {
    it(`reproduces ${hostName} on ${runtime}`, async () => {
      const host = BASELINE_HOSTS[hostName];
      if (host === undefined) throw new Error(`Unknown baseline host: ${hostName}`);
      expect(await render(host, runtime)).toEqual(baseline[`${hostName}/${runtime}`]);
    });
  }

  // The negative control, committed rather than observed once: if the fixture
  // could not see a wiring-order change, it would bless a refactor that
  // reordered the plugin list. Reorder two of the rest set's wirings and
  // assert the render no longer matches — the hashes are what makes this
  // discriminating.
  it('discriminates: a reordered wiring changes the hashes', async () => {
    const rest = BASELINE_HOSTS['rest'];
    if (rest === undefined) throw new Error('Unknown baseline host: rest');
    const [a, b, ...remainder] = rest.plugins;
    const reordered: TemplateHost = { ...rest, plugins: [b, a, ...remainder] };
    expect(await render(reordered, 'deno')).not.toEqual(baseline['rest/deno']);
  });
});
