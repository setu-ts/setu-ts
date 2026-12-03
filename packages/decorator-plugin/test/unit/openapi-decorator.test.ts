import { beforeEach, describe, expect, it } from 'vitest';

import { Controller } from '../../src/decorators/controller.ts';
import { Get } from '../../src/decorators/http.ts';
import { ApiOperation, ApiResponse, ApiTags } from '../../src/decorators/openapi.ts';
import { metadataStore } from '../../src/metadata/metadata-store.ts';

describe('OpenAPI decorators', () => {
  beforeEach(() => {
    metadataStore.clear();
  });

  it.each([true, false])('stores both document flags when %s', (flag) => {
    @Controller('/flags')
    class C {
      @Get('/')
      @ApiOperation({ deprecated: flag, excludeFromDocument: flag })
      list() {
        return [];
      }
    }
    expect(metadataStore.getRoutesFor(C)[0].openapi).toEqual({
      deprecated: flag,
      excludeFromDocument: flag,
    });
  });

  it('omits document flags when absent', () => {
    @Controller('/flags')
    class C {
      @Get('/')
      @ApiOperation({})
      list() {
        return [];
      }
    }
    expect(metadataStore.getRoutesFor(C)[0].openapi).toEqual({});
  });

  it('@ApiTags stores tags on the controller', () => {
    @Controller('/x')
    @ApiTags('users', 'admin')
    class C {
      @Get('/')
      list() {
        return [];
      }
    }
    expect(metadataStore.getController(C)?.tags).toEqual(['users', 'admin']);
  });

  it('@ApiOperation stores operation metadata on the route', () => {
    @Controller('/x')
    class C {
      @Get('/')
      @ApiOperation({ operationId: 'listUsers', summary: 'List users' })
      list() {
        return [];
      }
    }
    const oa = metadataStore.getRoutesFor(C)[0].openapi;
    expect(oa?.operationId).toBe('listUsers');
    expect(oa?.summary).toBe('List users');
  });

  it('@ApiResponse stores a response entry', () => {
    @Controller('/x')
    class C {
      @Get('/')
      @ApiResponse({ status: 200, description: 'ok' })
      list() {
        return [];
      }
    }
    const oa = metadataStore.getRoutesFor(C)[0].openapi;
    expect(oa?.responses?.['200']).toMatchObject({ description: 'ok' });
  });

  it('multiple @ApiResponse accumulate', () => {
    @Controller('/x')
    class C {
      @Get('/')
      @ApiResponse({ status: 200, description: 'ok' })
      @ApiResponse({ status: 404, description: 'missing' })
      list() {
        return [];
      }
    }
    const responses = metadataStore.getRoutesFor(C)[0].openapi?.responses ?? {};
    expect(Object.keys(responses).sort()).toEqual(['200', '404']);
  });

  it('@ApiResponse without description/schema stores an empty entry', () => {
    @Controller('/x')
    class C {
      @Get('/')
      @ApiResponse({ status: 204 })
      list() {
        return [];
      }
    }
    const responses = metadataStore.getRoutesFor(C)[0].openapi?.responses ?? {};
    expect(responses['204']).toEqual({});
  });

  it('@ApiOperation stores only description', () => {
    @Controller('/x')
    class C {
      @Get('/')
      @ApiOperation({ description: 'only description' })
      list() {
        return [];
      }
    }
    const oa = metadataStore.getRoutesFor(C)[0].openapi;
    expect(oa?.operationId).toBeUndefined();
    expect(oa?.summary).toBeUndefined();
    expect(oa?.description).toBe('only description');
  });

  it('@ApiOperation stores only summary', () => {
    @Controller('/x')
    class C {
      @Get('/')
      @ApiOperation({ summary: 'only summary' })
      list() {
        return [];
      }
    }
    const oa = metadataStore.getRoutesFor(C)[0].openapi;
    expect(oa?.summary).toBe('only summary');
  });

  it('@ApiResponse stores description and schema together', () => {
    @Controller('/x')
    class C {
      @Get('/')
      @ApiResponse({ status: 200, description: 'ok', schema: { type: 'object' } })
      list() {
        return [];
      }
    }
    const resp = metadataStore.getRoutesFor(C)[0].openapi?.responses?.['200'];
    expect(resp).toMatchObject({ description: 'ok', schema: { type: 'object' } });
  });

  it('@ApiResponse stores only schema', () => {
    @Controller('/x')
    class C {
      @Get('/')
      @ApiResponse({ status: 200, schema: { type: 'string' } })
      list() {
        return [];
      }
    }
    const resp = metadataStore.getRoutesFor(C)[0].openapi?.responses?.['200'];
    expect(resp).toMatchObject({ schema: { type: 'string' } });
  });
  it('@ApiResponse stores headers (M137b)', () => {
    const headers = { Location: { description: 'New item', required: true } };
    @Controller('/x')
    class C {
      @Get('/')
      @ApiResponse({ status: 201, headers })
      create() {
        return {};
      }
    }
    const resp = metadataStore.getRoutesFor(C)[0].openapi?.responses?.['201'];
    expect(resp).toEqual({ headers });
  });

  it('@ApiResponse stores content (M143l X3)', () => {
    const content = { 'application/pdf': {} };
    @Controller('/x')
    class C {
      @Get('/')
      @ApiResponse({ status: 200, content })
      list() {
        return [];
      }
    }
    const resp = metadataStore.getRoutesFor(C)[0].openapi?.responses?.['200'];
    expect(resp).toEqual({ content });
  });

  it('@ApiResponse omits the content key when absent (M143l X3)', () => {
    @Controller('/x')
    class C {
      @Get('/')
      @ApiResponse({ status: 200, description: 'ok' })
      list() {
        return [];
      }
    }
    const resp = metadataStore.getRoutesFor(C)[0].openapi?.responses?.['200'] as Record<
      string,
      unknown
    >;
    expect(resp.description).toBe('ok');
    expect('content' in resp).toBe(false);
  });
});
