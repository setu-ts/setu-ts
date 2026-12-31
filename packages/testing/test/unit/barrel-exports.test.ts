import { describe, expect, it } from 'vitest';
import {
  collectStream,
  createMockPlugin,
  createTestApp,
  createTestContext,
  fakeMailer,
  fakeNotifier,
  fakeQueue,
  FixtureManager,
  inject,
  MockResponse,
  MockServiceRegistry,
  overrideCapability,
  overrideProvider,
} from '../../src/index.ts';

// Type imports for assignability checks
import type {
  FakeMailEntry,
  FakeMailer,
  FakeNotifier,
  FakeQueue,
  FakeQueueEntry,
  IKernelApplication,
  InjectRequest,
  InjectResponse,
  MockPluginOptions,
  StreamingBody,
  TestAppFromApp,
  TestAppFromPlugins,
  TestAppOptions,
  TestContextOptions,
} from '../../src/index.ts';
import type {
  IKernelApplication as KernelIKernelApplication,
  InjectRequest as KernelInjectRequest,
  InjectResponse as KernelInjectResponse,
} from '@setu-ts/kernel';

describe('barrel exports', () => {
  it('every named export is defined', () => {
    expect(typeof createTestApp).toBe('function');
    expect(typeof overrideProvider).toBe('function');
    expect(typeof createMockPlugin).toBe('function');
    expect(typeof inject).toBe('function');
    expect(typeof createTestContext).toBe('function');
    expect(typeof MockServiceRegistry).toBe('function');
    expect(typeof MockResponse).toBe('function');
    expect(typeof FixtureManager).toBe('function');
    expect(typeof collectStream).toBe('function');
    expect(typeof overrideCapability).toBe('function');
    expect(typeof fakeMailer).toBe('function');
    expect(typeof fakeNotifier).toBe('function');
    expect(typeof fakeQueue).toBe('function');
  });

  it('re-exports the recording fake types from the barrel', () => {
    const mail: FakeMailer = fakeMailer();
    const queue: FakeQueue = fakeQueue();
    const notifier: FakeNotifier = fakeNotifier();

    expect(mail.sent).toEqual([]);
    expect(queue.added).toEqual([]);
    expect(notifier.sent).toEqual([]);

    const mailEntries: readonly FakeMailEntry[] = mail.sent;
    const queueEntries: readonly FakeQueueEntry[] = queue.added;
    expect([mailEntries, queueEntries]).toEqual([[], []]);
  });

  // Declared against the BARREL, not the concrete module: dropping a
  // re-export leaves every runtime assertion in this package green, because
  // every other test imports `../../src/<file>.ts` directly (the M56 class).
  it('re-exports the composition-root types from the barrel', () => {
    const fromPlugins: TestAppFromPlugins = { plugins: [], autoStart: true };
    const fromApp: TestAppFromApp = {
      app: null as unknown as IKernelApplication,
      without: ['database'],
      overrides: [],
    };
    // BOTH arms must satisfy the union: assigning only one leaves the test green
    // if the other is dropped from it.
    const asPluginsArm: TestAppOptions = fromPlugins;
    const asAppArm: TestAppOptions = fromApp;

    expect(fromPlugins.autoStart).toBe(true);
    expect(fromApp.without).toEqual(['database']);
    expect(asPluginsArm).toBe(fromPlugins);
    expect(asAppArm).toBe(fromApp);
  });

  // The exported option types are structural, so the meaningful assertion is
  // that a populated value round-trips with its fields intact. `expect(x)
  // .toBeDefined()` on a fresh object literal cannot fail and proves nothing.
  it('option types carry their declared fields', () => {
    const appOpts: TestAppOptions = { plugins: [], autoStart: false };
    expect(appOpts.plugins).toEqual([]);
    expect(appOpts.autoStart).toBe(false);

    const pluginOpts: MockPluginOptions = { name: 'test', service: {}, provides: 'tok' };
    expect(pluginOpts.name).toBe('test');
    expect(pluginOpts.provides).toBe('tok');

    const ctxOpts: TestContextOptions = { params: { id: '1' }, startTime: 5 };
    expect(ctxOpts.params).toEqual({ id: '1' });
    expect(ctxOpts.startTime).toBe(5);

    const body: StreamingBody = { chunks: [new Uint8Array([1])], text: 'x' };
    expect(body.chunks).toHaveLength(1);
    expect(body.text).toBe('x');
  });

  // The kernel re-exports must be the SAME types, not lookalikes. Assignability
  // in both directions is enforced by `pnpm run check` at compile time — these
  // bindings exist to make the type-checker prove it. There is no runtime
  // component to assert, so the test asserts the one runtime fact available:
  // the values flow through unchanged.
  it('kernel type re-exports are mutually assignable, not just structurally similar', () => {
    const toKernelReq = (val: InjectRequest): KernelInjectRequest => val;
    const fromKernelReq = (val: KernelInjectRequest): InjectRequest => val;
    const req: InjectRequest = { method: 'GET', url: '/x' };
    expect(fromKernelReq(toKernelReq(req))).toBe(req);

    const toKernelRes = (val: InjectResponse): KernelInjectResponse => val;
    const fromKernelRes = (val: KernelInjectResponse): InjectResponse => val;
    const res: InjectResponse = {
      statusCode: 200,
      headers: new Headers(),
      body: null,
      bytes: new Uint8Array(0),
      json: <T>(): T => ({}) as T,
    };
    expect(fromKernelRes(toKernelRes(res))).toBe(res);

    const toKernelApp = (val: IKernelApplication): KernelIKernelApplication => val;
    const fromKernelApp = (val: KernelIKernelApplication): IKernelApplication => val;
    expect(typeof toKernelApp).toBe('function');
    expect(typeof fromKernelApp).toBe('function');
  });
});
