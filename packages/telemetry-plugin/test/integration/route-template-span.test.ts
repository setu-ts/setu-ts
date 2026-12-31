/**
 * Integration test — the exported request span is named by the matched route
 * template, not the raw request path (the OpenTelemetry HTTP semantic
 * conventions: `{method} {http.route}`, falling back to `{method}`).
 *
 * Boots a REAL kernel application with the real TelemetryPlugin middleware and
 * a recording fake TracerHost, so the rename runs through the real
 * `OtelSpan` → host delegation and the real kernel dispatch that sets
 * `ctx.route` inside `next()`.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import type { TelemetryContext } from '@setu-ts/common';
import { TELEMETRY_CONTEXT_OPAQUE } from '@setu-ts/common';
import { TelemetryPlugin } from '../../src/index.ts';
import type { TracerHost } from '../../src/index.ts';

/** One exported request span, as the middleware left it. */
interface RecordedRequestSpan {
  /** The name the span started with. */
  name: string;
  /** The name after the middleware's rename, if any. */
  finalName: string;
  attributes: Record<string, unknown>;
}

/** A TracerHost whose spans record their final name and attributes. */
function createRecordingHost(): { host: TracerHost; recorded: RecordedRequestSpan[] } {
  const recorded: RecordedRequestSpan[] = [];
  const host: TracerHost = {
    startSpan(name: string) {
      const entry: RecordedRequestSpan = { name, finalName: name, attributes: {} };
      recorded.push(entry);
      return {
        setAttribute(key: string, value: unknown) {
          entry.attributes[key] = value;
          return this;
        },
        setStatus(_status: unknown) {
          return this;
        },
        recordException(_error: Error) {
          return this;
        },
        end() {
          return this;
        },
        updateName(newName: string) {
          entry.finalName = newName;
          return this;
        },
      };
    },
    extractContext(_headers: Headers): TelemetryContext {
      return { _opaque: TELEMETRY_CONTEXT_OPAQUE };
    },
    injectContext(_context: TelemetryContext) {
      return {};
    },
    shutdown: async () => {},
    forceFlush: async () => {},
  };
  return { host, recorded };
}

describe('request span named by the route template (real kernel app)', () => {
  it('names the exported span and http.route by the matched template, not the raw path', async () => {
    const { host, recorded } = createRecordingHost();
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        TelemetryPlugin({
          serviceName: 'route-template-span',
          exporter: 'console',
          tracerProviderFactory: () => Promise.resolve(host),
        }),
      ],
    });
    app.router.group('/users', (router) => {
      router.get('/:id', {
        handler: (ctx) => ctx.response.text('ok'),
      });
    });
    try {
      await app.start();
      const response = await app.inject({ method: 'GET', url: 'http://localhost/users/42' });
      expect(response.statusCode).toBe(200);
    } finally {
      await app.stop();
    }

    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.name).toBe('GET');
    expect(recorded[0]!.finalName).toBe('GET /users/:id');
    expect(recorded[0]!.attributes['http.route']).toBe('/users/:id');
    // The raw path appears in neither the name nor http.route.
    expect(recorded[0]!.finalName).not.toContain('42');
    expect(recorded[0]!.attributes['http.route']).not.toBe('/users/42');
  });

  it('keeps the bare method name and sets no http.route for a 404', async () => {
    const { host, recorded } = createRecordingHost();
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        TelemetryPlugin({
          serviceName: 'route-template-404',
          exporter: 'console',
          tracerProviderFactory: () => Promise.resolve(host),
        }),
      ],
    });
    try {
      await app.start();
      const response = await app.inject({ method: 'GET', url: 'http://localhost/missing' });
      expect(response.statusCode).toBe(404);
    } finally {
      await app.stop();
    }

    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.finalName).toBe('GET');
    expect(recorded[0]!.attributes['http.route']).toBeUndefined();
  });
});

describe('excluded paths', () => {
  it('get no span, and every other path keeps its own', async () => {
    const { host, recorded } = createRecordingHost();
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        TelemetryPlugin({
          tracerProviderFactory: () => Promise.resolve(host),
          excludePaths: ['/ready', /^\/probe\//],
        }),
      ],
    });
    const paths = ['/ready', '/probe/db', '/orders'];
    for (const path of paths) app.router.get(path, (ctx) => ctx.response.text('ok'));
    await app.start();
    try {
      for (const url of paths) {
        expect((await app.inject({ method: 'GET', url })).body).toBe('ok');
      }
    } finally {
      await app.stop();
    }
    expect(recorded.map((span) => span.finalName)).toEqual(['GET /orders']);
  });
});
