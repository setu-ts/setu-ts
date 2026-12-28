import { beforeEach, describe, expect, it } from 'vitest';
import { StaticFilesService } from '../../src/services/static-files-service.ts';
import type { IStaticFiles } from '../../src/interfaces/index.ts';

describe('StaticFilesService', () => {
  let service: IStaticFiles;

  beforeEach(() => {
    service = new StaticFilesService({ root: '/tmp/static' });
  });

  it('should create service with default options', () => {
    expect(service).toBeDefined();
  });

  it('should create service with custom options', () => {
    const custom = new StaticFilesService({
      root: '/tmp/static',
      urlPrefix: '/assets',
      index: 'index.html',
      etag: false,
      ranges: true,
      compressed: false,
    });
    expect(custom).toBeDefined();
  });

  it('should implement IStaticFiles.serve', () => {
    expect(typeof service.serve).toBe('function');
  });

  it('should return 404 rather than throw when no filesystem is available', async () => {
    const response = {
      statusCode: 200,
      status(statusCode: number) {
        this.statusCode = statusCode;
        return this;
      },
      body: undefined as unknown,
      json(body: unknown) {
        this.body = body;
      },
    };
    const result = service.serve({ response, state: new Map() } as never);
    expect(result).toBeInstanceOf(Promise);
    await result;
    expect(response.statusCode).toBe(404);
    expect(response.body).toEqual({ error: 'Not Found' });
  });

  it('should pass the real filesystem to the handler', () => {
    const fs = {
      stat: () => Promise.resolve({ isFile: true, isDirectory: false, size: 5 }),
      readFile: () => Promise.resolve(new Uint8Array([1, 2, 3, 4, 5])),
      realPath: () => Promise.resolve('/tmp/static/test.txt'),
      writeFile: () => Promise.resolve(),
      readdir: () => Promise.resolve([]),
      mkdir: () => Promise.resolve(),
      rm: () => Promise.resolve(),
    };

    const serviceWithFs = new StaticFilesService({ root: '/tmp/static', fs });
    expect(serviceWithFs).toBeDefined();
  });
});

it('delegates a missing file to the configured handler', async () => {
  const fs = {
    stat: () => Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' })),
    readFile: () => Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' })),
    readdir: () => Promise.resolve([]),
    mkdir: () => Promise.resolve(),
    rm: () => Promise.resolve(),
    writeFile: () => Promise.resolve(),
  };
  const service = new StaticFilesService({ root: '/static', fs });
  const response = {
    statusCode: 200,
    status(value: number) {
      this.statusCode = value;
      return this;
    },
    body: undefined as unknown,
    json(body: unknown) {
      this.body = body;
    },
  };
  await service.serve({
    state: new Map(),
    request: { path: '/missing.txt', method: 'GET', headers: new Headers() },
    response,
  } as never);
  expect(response.statusCode).toBe(404);
  expect(response.body).toEqual({ error: 'Not Found' });
});
