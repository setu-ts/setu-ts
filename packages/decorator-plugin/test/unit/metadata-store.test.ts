import { beforeEach, describe, expect, it } from 'vitest';
import type { Constructor, MiddlewareFunction } from '@setu-ts/common';

import {
  declaresController,
  getOwnMethods,
  metadataStore,
  MetadataStore,
} from '../../src/metadata/metadata-store.ts';
import { Post } from '../../src/decorators/http.ts';
import { ValidateBody, ValidateQuery } from '../../src/decorators/validation.ts';
import { CLASS_POSITION_KEY, defer, resolveMetadataSymbol } from '../../src/metadata/pending.ts';

const noop: MiddlewareFunction = () => {};

describe('MetadataStore', () => {
  let store: MetadataStore;

  beforeEach(() => {
    store = new MetadataStore();
  });

  describe('controller metadata', () => {
    it('stores and retrieves controller metadata', () => {
      class Ctrl {}
      store.mergeController(Ctrl, { path: '/users' });
      expect(store.hasController(Ctrl)).toBe(true);
      expect(store.getController(Ctrl)?.path).toBe('/users');
    });

    it('returns undefined for an unknown controller', () => {
      class Ctrl {}
      expect(store.getController(Ctrl)).toBeUndefined();
      expect(store.hasController(Ctrl)).toBe(false);
    });

    it('last path wins; array fields append on merge', () => {
      class Ctrl {}
      store.mergeController(Ctrl, { path: '/first', guards: [noop] });
      store.mergeController(Ctrl, { path: '/second', guards: [noop], interceptors: [noop] });
      const meta = store.getController(Ctrl);
      expect(meta?.path).toBe('/second');
      expect(meta?.guards).toHaveLength(2);
      expect(meta?.interceptors).toHaveLength(1);
    });

    it('stores version, roles, and permissions', () => {
      class Ctrl {}
      store.mergeController(Ctrl, {
        path: '/x',
        version: 'v1',
        roles: ['admin'],
        permissions: ['read'],
      });
      const meta = store.getController(Ctrl);
      expect(meta?.version).toBe('v1');
      expect(meta?.roles).toEqual(['admin']);
      expect(meta?.permissions).toEqual(['read']);
    });

    it('initializes arrays empty by default', () => {
      class Ctrl {}
      store.mergeController(Ctrl, { path: '/x' });
      const meta = store.getController(Ctrl);
      expect(meta?.middleware).toEqual([]);
      expect(meta?.guards).toEqual([]);
      expect(meta?.filters).toEqual([]);
      expect(meta?.tags).toEqual([]);
    });
  });

  describe('service metadata', () => {
    it('stores and retrieves service metadata', () => {
      class Svc {}
      store.mergeService(Svc, { scope: 'singleton', token: 'svc', inject: ['db'] });
      const meta = store.getService(Svc);
      expect(meta?.scope).toBe('singleton');
      expect(meta?.token).toBe('svc');
      expect(meta?.inject).toEqual(['db']);
      expect(store.hasService(Svc)).toBe(true);
    });

    it('returns undefined for an unknown service', () => {
      class Svc {}
      expect(store.getService(Svc)).toBeUndefined();
      expect(store.hasService(Svc)).toBe(false);
    });

    it('overwrites scalar fields on re-merge', () => {
      class Svc {}
      store.mergeService(Svc, { scope: 'singleton', token: 'a' });
      store.mergeService(Svc, { scope: 'transient' });
      const meta = store.getService(Svc);
      expect(meta?.scope).toBe('transient');
      expect(meta?.token).toBe('a');
    });
  });

  describe('route metadata', () => {
    it('materializes a route from a binding and params', () => {
      class Ctrl {}
      store.addRouteBinding(Ctrl, 'list', 'GET', '/');
      store.storeParam(Ctrl, 'list', { index: 0, type: 'query', name: 'q' });
      store.mutateMethod(Ctrl, 'list', (m) => {
        m.roles = ['admin'];
      });
      const routes = store.getRoutesFor(Ctrl);
      expect(routes).toHaveLength(1);
      expect(routes[0].method).toBe('GET');
      expect(routes[0].path).toBe('/');
      expect(routes[0].handler).toBe('list');
      expect(routes[0].params).toHaveLength(1);
      expect(routes[0].params[0]).toMatchObject({ index: 0, type: 'query', name: 'q' });
      expect(routes[0].roles).toEqual(['admin']);
    });

    it('produces one route per binding (multiple HTTP verbs)', () => {
      class Ctrl {}
      store.addRouteBinding(Ctrl, 'get', 'GET', '/:id');
      store.addRouteBinding(Ctrl, 'get', 'HEAD', '/:id');
      const routes = store.getRoutesFor(Ctrl);
      expect(routes).toHaveLength(2);
      expect(routes.map((r) => r.method).sort()).toEqual(['GET', 'HEAD']);
      expect(routes.every((r) => r.handler === 'get')).toBe(true);
    });

    it('shares params across bindings of the same method', () => {
      class Ctrl {}
      store.storeParam(Ctrl, 'get', { index: 0, type: 'param', name: 'id' });
      store.addRouteBinding(Ctrl, 'get', 'GET', '/:id');
      store.addRouteBinding(Ctrl, 'get', 'HEAD', '/:id');
      const routes = store.getRoutesFor(Ctrl);
      expect(routes[0].params).toHaveLength(1);
      expect(routes[1].params).toHaveLength(1);
    });

    it('exposes routes via the IMetadataStore getter', () => {
      class Ctrl {}
      store.addRouteBinding(Ctrl, 'list', 'GET', '/');
      const map = store.routes;
      expect(map.has(Ctrl)).toBe(true);
      expect(map.get(Ctrl)).toHaveLength(1);
    });

    it('returns empty for an unknown controller', () => {
      class Ctrl {}
      expect(store.getRoutesFor(Ctrl)).toEqual([]);
      expect(store.getMethods(Ctrl).size).toBe(0);
    });

    it('methods with no bindings produce no routes', () => {
      class Ctrl {}
      store.storeParam(Ctrl, 'orphan', { index: 0, type: 'body' });
      expect(store.getRoutesFor(Ctrl)).toEqual([]);
    });
  });

  describe('custom decorators', () => {
    it('records and returns custom decorator records', () => {
      class Ctrl {}
      store.addCustomDecorator({ name: 'cache:cacheable', metadata: { ttl: 60 }, target: Ctrl });
      store.addCustomDecorator({
        name: 'cache:cacheable',
        metadata: { ttl: 30 },
        target: Ctrl,
        propertyKey: 'list',
      });
      const records = store.getCustomDecorators();
      expect(records).toHaveLength(2);
      expect(records[0].metadata).toEqual({ ttl: 60 });
      expect(records[1].propertyKey).toBe('list');
    });
  });

  describe('clear', () => {
    it('empties all maps', () => {
      class Ctrl {}
      class Svc {}
      store.mergeController(Ctrl, { path: '/x' });
      store.mergeService(Svc, { token: 's' });
      store.addRouteBinding(Ctrl, 'list', 'GET', '/');
      store.addCustomDecorator({ name: 'n', metadata: {}, target: Ctrl });
      store.clear();
      expect(store.hasController(Ctrl)).toBe(false);
      expect(store.hasService(Svc)).toBe(false);
      expect(store.getRoutesFor(Ctrl)).toEqual([]);
      expect(store.getCustomDecorators()).toEqual([]);
    });
  });

  it('satisfies the IMetadataStore contract (controllers/services/routes maps)', () => {
    class Ctrl {}
    store.mergeController(Ctrl, { path: '/x' });
    expect(store.controllers.get(Ctrl)).toBeDefined();
    expect(store.services.get(Ctrl)).toBeUndefined();
    // A controller with no routes is absent from the derived routes map.
    expect(store.routes.get(Ctrl)).toBeUndefined();
    void (null as unknown as Constructor);
  });
});

describe('effective metadata', () => {
  it('takes the body encodings from the class that declares the body schema', () => {
    class Base {
      @Post('/')
      @ValidateBody('base', { forms: true })
      save(): void {}
      @Post('/kept')
      @ValidateBody('base', { forms: true })
      kept(): void {}
    }
    class Sub extends Base {
      @ValidateBody('own')
      override save(): void {}
      @ValidateQuery('query')
      override kept(): void {}
    }
    const routes = metadataStore.getRoutesFor(Sub);
    expect(routes.find((route) => route.handler === 'save')?.schema).toEqual({ body: 'own' });
    expect(routes.find((route) => route.handler === 'kept')?.schema).toEqual({
      body: 'base',
      bodyForms: true,
      query: 'query',
    });
  });

  it('combines controller entries independently of the closest path declaration', () => {
    const store = new MetadataStore();
    class Base {}
    class Inherited extends Base {}
    class Middle extends Base {}
    class Leaf extends Middle {}
    class RootPath extends Leaf {}
    const baseStep = () => {};
    const middleStep = () => {};
    const leafStep = () => {};
    store.mergeController(Base, {
      path: '/base',
      version: 'v1',
      tags: ['base', 'shared', 'base'],
      roles: ['base-role'],
      permissions: ['base-permission'],
      scopedRoles: { names: ['base-scoped-role'] },
      scopedPermissions: { names: ['base-scoped-permission'] },
      middleware: [baseStep],
      middlewareAfterIdempotency: [baseStep],
      guards: [baseStep],
      interceptors: [baseStep],
      filters: [baseStep],
    });
    store.mergeController(Middle, {
      version: 'v2',
      tags: ['shared', 'middle'],
      roles: ['middle-role'],
      scopedPermissions: { names: ['middle-scoped-permission'] },
      middleware: [middleStep],
      middlewareAfterIdempotency: [middleStep],
      guards: [middleStep],
      interceptors: [middleStep],
      filters: [middleStep],
    });
    store.mergeController(Leaf, {
      tags: ['leaf'],
      scopedRoles: { names: ['leaf-scoped-role'] },
      middleware: [leafStep],
      middlewareAfterIdempotency: [leafStep],
      guards: [leafStep],
      interceptors: [leafStep],
      filters: [leafStep],
    });
    store.mergeController(RootPath, { path: '' });

    expect(store.getController(Leaf)).toEqual({
      path: '/base',
      version: 'v2',
      tags: ['base', 'shared', 'middle', 'leaf'],
      roles: ['middle-role'],
      permissions: ['base-permission'],
      scopedRoles: { names: ['leaf-scoped-role'] },
      scopedPermissions: { names: ['middle-scoped-permission'] },
      middleware: [baseStep, middleStep, leafStep],
      middlewareAfterIdempotency: [baseStep, middleStep, leafStep],
      guards: [baseStep, middleStep, leafStep],
      interceptors: [baseStep, middleStep, leafStep],
      filters: [baseStep, middleStep, leafStep],
    });
    expect(store.getController(RootPath)?.path).toBe('');
    expect(store.getController(Inherited)?.tags).toEqual(['base', 'shared']);
    expect(store.controllers.get(Base)?.tags).toEqual(['base', 'shared', 'base']);
    expect(declaresController(store, Leaf)).toBe(false);
    expect(store.controllers.get(Leaf)).toMatchObject({
      path: '',
      tags: ['leaf'],
      guards: [leafStep],
    });
    expect(store.getController(Base)?.guards).toEqual([baseStep]);
  });

  it('combines method fields and replaces only the declarations supplied by the nearer class', () => {
    const store = new MetadataStore();
    class Base {}
    class Middle extends Base {}
    class Leaf extends Middle {}
    const baseStep = () => {};
    const middleStep = () => {};
    const baseView = () => 'base';
    const middleView = () => 'middle';
    const basePolicy = { policy: Base, ability: 'base' };
    const middlePolicy = { policy: Middle, ability: 'middle' };

    store.addRouteBinding(Base, 'read', 'GET', '/old');
    store.addRouteBinding(Base, 'read', 'HEAD', '/old');
    store.addRouteBinding(Base, 'kept', 'GET', '/kept');
    store.storeParam(Base, 'read', { type: 'query', name: 'base', index: 0 });
    store.storeParam(Base, 'read', { type: 'header', name: 'base', index: 1 });
    store.mutateMethod(Base, 'read', (meta) => {
      meta.guards.push(baseStep);
      meta.middleware.push(baseStep);
      meta.middlewareAfterIdempotency.push(baseStep);
      meta.interceptors.push(baseStep);
      meta.filters.push(baseStep);
      Object.assign(meta, {
        roles: ['base-role'],
        permissions: ['base-permission'],
        scopedRoles: { names: ['base-scoped-role'] },
        scopedPermissions: { names: ['base-scoped-permission'] },
        isPublic: true,
        view: baseView,
        httpCode: 202,
        name: 'base-name',
        redirect: { url: '/base', status: 301 },
        idempotent: { namespace: 'base' },
        mcpTool: { name: 'base' },
        schema: { body: 'base-body', query: 'base-query', bodyForms: true },
        openapi: { summary: 'base-summary', operationId: 'base-operation' },
        responseHeaders: [
          { name: 'X-Replace', value: 'base' },
          { name: 'X-Keep', value: 'base' },
        ],
        policies: [basePolicy],
        transactional: [{}],
        cacheable: [{}],
        cacheEvict: [{}],
        retryable: [{}],
      } satisfies Partial<typeof meta>);
    });
    store.addRouteBinding(Middle, 'newMethod', 'GET', '/new-method');
    store.addRouteBinding(Middle, 'read', 'POST', '/new');
    store.storeParam(Middle, 'read', { type: 'body', index: 0 });
    store.mutateMethod(Middle, 'read', (meta) => {
      meta.guards.push(middleStep);
      meta.middleware.push(middleStep);
      meta.middlewareAfterIdempotency.push(middleStep);
      meta.interceptors.push(middleStep);
      meta.filters.push(middleStep);
      Object.assign(meta, {
        roles: ['middle-role'],
        scopedPermissions: { names: ['middle-scoped-permission'] },
        isPublic: false,
        view: middleView,
        httpCode: 203,
        name: 'middle-name',
        redirect: { url: '/middle', status: 307 },
        idempotent: { required: false },
        mcpTool: { name: 'middle' },
        schema: { body: 'middle-body', bodyForms: false },
        openapi: { summary: 'middle-summary', deprecated: true },
        responseHeaders: [{ name: 'x-replace', value: 'middle' }],
        policies: [middlePolicy],
      } satisfies Partial<typeof meta>);
    });

    expect(store.getRoutesFor(Leaf).map(({ method, path }) => [method, path])).toEqual([
      ['POST', '/new'],
      ['GET', '/kept'],
      ['GET', '/new-method'],
    ]);
    expect(store.getMethods(Leaf).get('read')).toEqual({
      handler: 'read',
      bindings: [{ method: 'POST', path: '/new' }],
      params: [{ type: 'body', index: 0 }],
      guards: [baseStep, middleStep],
      middleware: [baseStep, middleStep],
      middlewareAfterIdempotency: [baseStep, middleStep],
      interceptors: [baseStep, middleStep],
      filters: [baseStep, middleStep],
      policies: [basePolicy, middlePolicy],
      roles: ['middle-role'],
      permissions: ['base-permission'],
      scopedRoles: { names: ['base-scoped-role'] },
      scopedPermissions: { names: ['middle-scoped-permission'] },
      isPublic: false,
      view: middleView,
      httpCode: 203,
      name: 'middle-name',
      redirect: { url: '/middle', status: 307 },
      idempotent: { required: false },
      mcpTool: { name: 'middle' },
      schema: { body: 'middle-body', query: 'base-query', bodyForms: false },
      openapi: { summary: 'middle-summary', operationId: 'base-operation', deprecated: true },
      responseHeaders: [
        { name: 'X-Keep', value: 'base' },
        { name: 'x-replace', value: 'middle' },
      ],
    });
    expect(getOwnMethods(store, Base).get('read')).toMatchObject({
      transactional: [{}],
      cacheable: [{}],
      cacheEvict: [{}],
      retryable: [{}],
    });
    expect(store.routes.get(Leaf)).toBeUndefined();
    expect(store.routes.get(Middle)?.map(({ path }) => path)).toEqual(['/new-method', '/new']);
  });

  it('keeps inherited optional indices with their token list and preserves explicit constructor arity', () => {
    const store = new MetadataStore();
    class Base {
      constructor(readonly base: string) {}
    }
    class Inherited extends Base {}
    class Middle extends Base {
      constructor(readonly middle: string) {
        super(middle);
      }
    }
    class Leaf extends Middle {}
    class Explicit extends Leaf {
      constructor(readonly explicit: string) {
        super(explicit);
      }
    }
    class NoDependencies extends Leaf {}
    store.mergeService(Base, { token: 'base', scope: 'scoped', inject: ['base', 'extra'] });
    store.mergeCtorOptional(Base, 0);
    store.mergeService(Middle, { scope: 'transient', inject: ['middle', 'extra'] });
    store.mergeCtorOptional(Middle, 1);
    store.mergeService(Leaf, { token: 'leaf' });
    store.mergeService(NoDependencies, { inject: [] });

    expect(store.getService(Inherited)).toEqual({ scope: 'scoped', inject: ['base', 'extra'] });
    expect(store.hasService(Inherited)).toBe(true);
    expect([...store.ctorOptional(Inherited)]).toEqual([0]);
    expect(store.getService(Leaf)).toEqual({
      token: 'leaf',
      scope: 'transient',
      inject: ['middle', 'extra'],
    });
    expect([...store.ctorOptional(Leaf)]).toEqual([1]);
    expect(store.getService(Explicit)).toEqual({ scope: 'transient' });
    expect([...store.ctorOptional(Explicit)]).toEqual([]);
    expect(store.getService(NoDependencies)).toEqual({ scope: 'transient', inject: [] });
    expect([...store.ctorOptional(NoDependencies)]).toEqual([]);
    expect(store.services.get(Leaf)).toEqual({ token: 'leaf' });
  });

  it('combines ingress behaviors and retains the nearest primary entries by method', () => {
    const store = new MetadataStore();
    class Base {}
    class Child extends Base {}
    class Leaf extends Child {}
    const baseIngress = { handle: () => {} };
    const ownIngress = { handle: () => {} };
    const basePipeline = { handle: () => 'base' };
    const ownPipeline = { handle: () => 'own' };
    const entries = [
      { kind: 'websocket-event', handler: 'events', event: 'first' },
      { kind: 'websocket-event', handler: 'events', event: 'second' },
      { kind: 'job-event', handler: 'complete', event: 'failed', method: true },
      { kind: 'event', handler: 'oldName', type: 'shared' },
      { kind: 'ingress-behaviors', handler: 'events', behaviors: [baseIngress] },
      { kind: 'pipeline-behaviors', handler: 'command', behaviors: [basePipeline] },
    ] as const;
    for (const entry of entries) store.addIngress(Base, entry);
    const replacements = [
      { kind: 'websocket-event', handler: 'events', event: 'third' },
      { kind: 'websocket-event', handler: 'events', event: 'fourth' },
      { kind: 'job-event', handler: 'complete', event: 'completed', method: true },
      { kind: 'event', handler: 'newName', type: 'shared' },
      { kind: 'ingress-behaviors', handler: 'events', behaviors: [ownIngress] },
      { kind: 'pipeline-behaviors', handler: 'command', behaviors: [ownPipeline] },
    ] as const;
    for (const entry of replacements) store.addIngress(Child, entry);

    expect(store.getIngress(Leaf)).toEqual([...entries.slice(3), ...replacements]);
    expect(store.getIngress(Base)).toEqual(entries);
  });

  it('uses the nearest gateway and gRPC definitions and merges handshake guards base first', () => {
    const store = new MetadataStore();
    class Base {}
    class Middle extends Base {}
    class Leaf extends Middle {}
    const baseGuard = () => true as const;
    const middleGuard = () => true as const;
    const baseGateway = {
      kind: 'gateway',
      path: '/base',
      options: { protocols: ['base'], guards: [baseGuard] },
    } as const;
    const baseGrpc = { kind: 'grpc-service', definition: { name: 'Base' } } as const;
    const middleGrpc = { kind: 'grpc-service', definition: { name: 'Middle' } } as const;
    store.addIngress(Base, baseGateway);
    store.addIngress(Base, baseGrpc);
    store.addIngress(Base, { kind: 'grpc-method', handler: 'run', localName: 'run' });
    store.addIngress(Middle, {
      kind: 'gateway',
      path: '/middle',
      options: { guards: [middleGuard] },
    });
    store.addIngress(Middle, middleGrpc);
    store.addIngress(Leaf, { kind: 'gateway', path: '/leaf', options: { heartbeat: false } });

    expect(store.getIngress(Leaf)).toEqual([
      { kind: 'grpc-method', handler: 'run', localName: 'run' },
      middleGrpc,
      {
        kind: 'gateway',
        path: '/leaf',
        options: { heartbeat: false, guards: [baseGuard, middleGuard] },
      },
    ]);
    expect(store.getIngress(Base)).toContainEqual(baseGateway);
  });

  it('unites policy abilities while keeping class-position and module records with their owners', () => {
    const store = new MetadataStore();
    class Base {}
    class Middle extends Base {}
    class Leaf extends Middle {}
    store.setPolicyName(Base, 'base');
    store.addPolicyAbility(Base, 'read', true);
    store.addPolicyAbility(Base, 'write', false);
    store.setPolicyName(Middle, 'middle');
    store.addPolicyAbility(Middle, 'read', false);
    store.addPolicyAbility(Leaf, 'list', true);
    store.mergeModule(Base, { controllers: [Leaf] });
    store.mutateMethod(Base, CLASS_POSITION_KEY, (meta) => {
      meta.isPublic = true;
    });

    expect(store.getPolicyClass(Leaf)).toEqual({
      name: 'middle',
      abilities: new Map([
        ['read', false],
        ['write', false],
        ['list', true],
      ]),
    });
    expect(store.getPolicyClass(Base)?.abilities.get('read')).toBe(true);
    expect(store.getModule(Leaf)).toBeUndefined();
    expect(store.getMethods(Leaf).has(CLASS_POSITION_KEY)).toBe(false);
    expect(getOwnMethods(store, Base).get(CLASS_POSITION_KEY)?.isPublic).toBe(true);
  });

  it.each([
    ['linked', true],
    ['separate', false],
  ])('drains %s carriers under their own class in either read order', (_label, linked) => {
    for (const baseFirst of [true, false]) {
      const store = new MetadataStore();
      class Base {}
      class Child extends Base {}
      class Sibling extends Base {}
      const key = resolveMetadataSymbol(Symbol);
      const parent = Object.create(null) as Record<PropertyKey, unknown>;
      const child = Object.create(linked ? parent : null) as Record<PropertyKey, unknown>;
      Object.defineProperty(Base, key, { value: parent });
      Object.defineProperty(Child, key, { value: child });
      defer(parent, (store, target) => store.addRouteBinding(target, 'base', 'GET', '/base'));
      defer(child, (store, target) => store.addRouteBinding(target, 'child', 'GET', '/child'));

      if (baseFirst) expect(store.getRoutesFor(Base).map(({ path }) => path)).toEqual(['/base']);
      expect(store.getRoutesFor(Child).map(({ path }) => path)).toEqual(['/base', '/child']);
      expect(store.getRoutesFor(Sibling).map(({ path }) => path)).toEqual(['/base']);
      expect(store.getRoutesFor(Base).map(({ path }) => path)).toEqual(['/base']);
      expect(store.routes.get(Child)?.map(({ path }) => path)).toEqual(['/child']);
      expect(store.routes.has(Sibling)).toBe(false);
    }
  });
});
