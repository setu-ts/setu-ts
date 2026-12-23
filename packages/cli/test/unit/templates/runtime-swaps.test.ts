/**
 * The per-runtime plugin swap.
 *
 * Its whole job is to be scoped: a swap that leaked onto another target would
 * scaffold a project registering `CloudflarePlugin` on Node, where there is no
 * `env` to hand it. So the tests below pin both halves — that Workers changes,
 * and that nothing else does.
 */

import { describe, expect, it } from 'vitest';

import type { TargetRuntime } from '../../../src/constants.ts';
import { projectFiles, resolveHost } from '../../../src/templates/project-files.ts';
import type { TemplateHost } from '../../../src/templates/registry.ts';
import { MICROSERVICE_TEMPLATE } from '../../../src/templates/microservice.ts';
import { REST_TEMPLATE } from '../../../src/templates/rest.ts';

/** The bare package names a host registers on one runtime. */
function packagesOn(host: TemplateHost, runtime: TargetRuntime): readonly string[] {
  return resolveHost(host, runtime).plugins.map((wiring) => wiring.pkg);
}

/** One file's contents from a rendered project, or undefined. */
function fileAt(
  host: TemplateHost,
  runtime: TargetRuntime,
  path: string,
  projectName = 'proj',
): string | undefined {
  const resolved = resolveHost(host, runtime);
  return projectFiles(projectName, runtime, resolved).find((f) => f.path === path)?.contents;
}

describe('runtime swaps', () => {
  it('replaces the socket-bound brokers on Cloudflare Workers', () => {
    const workers = packagesOn(MICROSERVICE_TEMPLATE, 'cloudflare-workers');

    expect(workers).not.toContain('messaging-plugin');
    expect(workers).not.toContain('queue-plugin');
    expect(workers).toContain('cloudflare-plugin');
  });

  it('keeps every other plugin in the set, and its order', () => {
    const deno = packagesOn(MICROSERVICE_TEMPLATE, 'deno');
    const workers = packagesOn(MICROSERVICE_TEMPLATE, 'cloudflare-workers');

    const survivors = deno.filter(
      (pkg) => pkg !== 'messaging-plugin' && pkg !== 'queue-plugin' && pkg !== 'openapi-plugin',
    );
    // The swap appends, so the survivors keep their relative order and only the
    // replacement is new.
    expect(workers).toEqual([...survivors, 'openapi-plugin', 'cloudflare-plugin']);
  });

  it('leaves the other three runtimes byte-identical', () => {
    const deno = packagesOn(MICROSERVICE_TEMPLATE, 'deno');

    for (const runtime of ['node', 'bun'] as const) {
      expect(packagesOn(MICROSERVICE_TEMPLATE, runtime)).toEqual(deno);
    }
    expect(deno).toContain('messaging-plugin');
    expect(deno).toContain('queue-plugin');
    expect(deno).not.toContain('cloudflare-plugin');
  });

  it('leaves a template declaring no swap unchanged on every runtime', () => {
    const baseline = packagesOn(REST_TEMPLATE, 'deno');

    for (const runtime of ['node', 'bun'] as const) {
      expect(packagesOn(REST_TEMPLATE, runtime)).toEqual(baseline);
    }
  });

  it('emits the swap files only on the runtime that swapped', () => {
    expect(
      fileAt(MICROSERVICE_TEMPLATE, 'cloudflare-workers', 'src/reply-inbox-object.ts'),
    ).toContain('ReplyInboxObjectCore');
    expect(fileAt(MICROSERVICE_TEMPLATE, 'deno', 'src/reply-inbox-object.ts')).toBeUndefined();
  });

  it('appends the swap TOML to wrangler.toml, keeping the fixed header', () => {
    const wrangler = fileAt(MICROSERVICE_TEMPLATE, 'cloudflare-workers', 'wrangler.toml');

    expect(wrangler).toContain('compatibility_date');
    expect(wrangler).toContain('[[queues.producers]]');
    expect(wrangler).toContain('max_batch_timeout = 0');
    expect(wrangler).toContain('max_batch_size = 10');
    expect(wrangler).toContain('answer ten requests concurrently');
    expect(wrangler).toContain('max_retries = 3\ndead_letter_queue = "proj-jobs-dlq"');
    // The Workers Free plan refuses a new key-value-backed class, so the reply
    // inbox is created on the SQLite-backed flow; the class holds no storage, so
    // it runs on either.
    expect(wrangler).toContain('new_sqlite_classes = ["ReplyInboxObject"]');
    expect(wrangler).not.toContain('new_classes = ');
  });

  // Cloudflare invokes ONE `queue` export for every queue a Worker consumes, so
  // a project serving messaging AND background jobs must tell them apart. One
  // handler for both would feed the messaging broker its job batches — which it
  // cannot read, so it retries them until the queue dead-letters them.
  it('routes each consumed queue to its own handler', () => {
    const entry = fileAt(MICROSERVICE_TEMPLATE, 'cloudflare-workers', 'src/index.ts') ?? '';

    expect(entry).toContain('switch (payload.queue)');
    expect(entry).toContain("case 'proj-messages':");
    expect(entry).toContain('createMessagingHandler(app)(payload)');
    expect(entry).toContain("case 'proj-jobs':");
    expect(entry).toContain('createQueueHandler(app)(payload)');
    // One import line for the package, not one per symbol — two would not compile.
    expect(entry).toContain(
      "import { createMessagingHandler, createQueueHandler } from '@setu-ts/cloudflare-plugin';",
    );
  });

  it('throws for a queue it has no handler for, rather than guessing', () => {
    const entry = fileAt(MICROSERVICE_TEMPLATE, 'cloudflare-workers', 'src/index.ts') ?? '';

    // Falling through to the first route would hand one queue's batches to the
    // other's handler; silently acking them would discard the work.
    expect(entry).toContain('default:');
    expect(entry).toContain('No handler is registered for queue');
  });

  it('consumes every queue it produces to, dead-letter targets aside', () => {
    const wrangler = fileAt(MICROSERVICE_TEMPLATE, 'cloudflare-workers', 'wrangler.toml') ?? '';

    // A producer with no consumer accepts `IQueue.add()` and discards the job
    // once retention elapses — silently, which is the failure a queue exists to
    // prevent. The general shape, not an enumerated list: a FOURTH producer
    // without a consumer fails here too. A dead-letter target is the one
    // producer the platform's retry machinery consumes instead of a
    // `[[queues.consumers]]` stanza, so it is exempt by its `-dlq` name.
    const produced = [
      ...wrangler.matchAll(/\[\[queues\.producers\]\]\nbinding = "[^"]+"\nqueue = "([^"]+)"/g),
    ].map((match) => match[1]);
    const consumed = [...wrangler.matchAll(/\[\[queues\.consumers\]\]\nqueue = "([^"]+)"/g)].map(
      (match) => match[1],
    );
    const undelivered = produced.filter((queue) => !queue.endsWith('-dlq'));

    // The exemption is load-bearing: a DLQ really is produced here, and it
    // really has no consumer stanza of its own.
    expect(produced.some((queue) => queue.endsWith('-dlq'))).toBe(true);
    expect(produced).not.toEqual(undelivered);
    expect(undelivered.length).toBeGreaterThan(0);
    expect([...undelivered].sort()).toEqual([...consumed].sort());
  });

  it.each(['checkout', 'catalog'])('scopes the queues and deploy commands to %s', (name) => {
    const workerFile = (path: string) =>
      fileAt(MICROSERVICE_TEMPLATE, 'cloudflare-workers', path, name) ?? '';
    const wrangler = workerFile('wrangler.toml');
    const entry = workerFile('src/index.ts');
    const readme = workerFile('README.md').replaceAll(/\s+/g, ' ');
    expect(wrangler).toContain(`name = "${name}"`);

    for (const [binding, suffix] of [
      ['MESSAGES', 'messages'],
      ['JOBS', 'jobs'],
      ['JOBS_DLQ', 'jobs-dlq'],
    ]) {
      const queue = `${name}-${suffix}`;
      expect(wrangler).toContain(
        `[[queues.producers]]\nbinding = "${binding}"\nqueue = "${queue}"`,
      );
      expect(readme).toContain(`npx wrangler queues create ${queue}`);
      if (binding === 'JOBS_DLQ') {
        expect(wrangler).toContain(`dead_letter_queue = "${queue}"`);
        expect(wrangler).not.toContain(`[[queues.consumers]]\nqueue = "${queue}"`);
        expect(entry).not.toContain(`case '${queue}':`);
      } else {
        expect(wrangler).toContain(`[[queues.consumers]]\nqueue = "${queue}"`);
        expect(entry).toContain(`case '${queue}':`);
      }
    }

    expect(readme).toContain('## Calling another Worker');
    expect(readme).toContain("bindings.service('NAME').fetch(...)");
    expect(readme).toContain('Declare it in `[[services]]`');
    expect(readme).toContain('The static discovery map is for services outside Cloudflare.');
    expect(readme).toContain(
      "point this Worker's `MESSAGES` producer at the other Worker's `<other>-messages` queue",
    );
    // Both Workers calling each other must share ONE inbox: a binding per caller
    // would point each at the other's inbox.
    expect(readme).toContain('the Workers that call one another share ONE inbox');
    expect(readme).toContain(
      'one Worker owns the `ReplyInboxObject` class and its `[[migrations]]` entry, and every other Worker binds `REPLY_INBOX` with `script_name = "<owner>"` naming that Worker and declares no migration of its own',
    );
    expect(readme).not.toContain('set `script_name = "<caller>"`');
    expect(readme).not.toContain("responder's `REPLY_INBOX`");
    expect(readme).toContain('Deploy the bound Worker first.');
    expect(readme).not.toContain('Populate the discovery');
  });

  it('keeps the queue names within Cloudflare’s 63-character limit', () => {
    const wranglerFor = (name: string) =>
      fileAt(MICROSERVICE_TEMPLATE, 'cloudflare-workers', 'wrangler.toml', name);
    const name = 'a'.repeat(54);
    expect(wranglerFor(name)).toContain(`queue = "${name}-messages"`);
    expect(() => wranglerFor('a'.repeat(55))).toThrow('fit in 63 characters');
    expect(() => wranglerFor('bad.name')).toThrow('must use lowercase letters');
    expect(
      fileAt(REST_TEMPLATE, 'cloudflare-workers', 'wrangler.toml', 'a'.repeat(63)),
    ).toBeDefined();
  });

  it('registers the jobs dead-letter binding and gives waitUntil to the runtime', () => {
    const config = fileAt(MICROSERVICE_TEMPLATE, 'cloudflare-workers', 'setu.config.ts') ?? '';
    expect(config).toContain(
      'RuntimePlugin({ env, ...(waitUntil ? { waitUntil } : {}), maxBodyBytes: 1_048_576 })',
    );
    expect(config.match(/\.\.\.\(waitUntil \? /g)).toHaveLength(1);
    expect(config).toContain(
      "queue: { binding: 'JOBS', maxRetries: 3, deadLetterQueue: 'JOBS_DLQ' }",
    );
  });

  it('declares the queue export in the Workers entry, and nowhere else', () => {
    const entry = fileAt(MICROSERVICE_TEMPLATE, 'cloudflare-workers', 'src/index.ts');

    expect(entry).toContain('async queue(');
    // One boot, not two: a second application would carry its own broker and
    // its own dispatch table, and the subscriptions registered on one would be
    // invisible to the other.
    // M70l X9-8: every export claims its app through `withApplication` and the shared `acquire`
    // cache, which keeps only a SUCCESSFUL boot — one `boot(env)` definition,
    // one acquire/release implementation and two callback sites.
    expect(entry?.match(/const booted = acquire\(env\);/g)).toHaveLength(1);
    expect(entry?.match(/withApplication\(env, async \(app\) =>/g)).toHaveLength(2);
    expect(entry?.match(/async function boot/g)).toHaveLength(1);
    expect(entry).not.toContain('??=');

    // The REST template contributes no export, so its entry is unchanged.
    expect(fileAt(REST_TEMPLATE, 'cloudflare-workers', 'src/index.ts')).not.toContain('queue(');
  });

  it('declares cloudflare-plugin in the generated manifest on Workers', () => {
    const manifest = fileAt(MICROSERVICE_TEMPLATE, 'cloudflare-workers', 'package.json');

    // The renderer and the manifest writer are separate functions reading one
    // swapped plugin list; if they disagreed, the project would import a
    // package it never declared.
    expect(manifest).toContain('@setu-ts/cloudflare-plugin');
    expect(manifest).not.toContain('@setu-ts/messaging-plugin');
  });

  it('throws when a swap names a package the template does not register', () => {
    const broken: TemplateHost = {
      plugins: [{ pkg: 'runtime', symbol: 'RuntimePlugin' }],
      middleware: [],
      runtimeSwaps: {
        'cloudflare-workers': { removePackages: ['not-installed'], addPlugins: [] },
      },
    };

    // A defect in this repository's own template data, never something a user
    // can reach — and silently dropping it would leave a swap that no longer
    // removes what its author believed it did.
    expect(() => resolveHost(broken, 'cloudflare-workers')).toThrow('not-installed');
    expect(() => resolveHost(broken, 'deno')).not.toThrow();
  });
});
