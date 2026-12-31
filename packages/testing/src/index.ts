/**
 * @module @setu-ts/testing
 *
 * First-party testing utilities for the Setu-TS framework:
 * a test application factory, mock-plugin builder, request injector,
 * mock request context, service registry double, response builder,
 * fixture manager, and streaming-response reader.
 */

export { createTestApp } from './test-app.ts';
export type { TestAppFromApp, TestAppFromPlugins, TestAppOptions } from './test-app.ts';

export { overrideCapability } from './override-capability.ts';
export { overrideProvider } from './override-provider.ts';

export { createTestClock } from './test-clock.ts';
export type { TestClock } from './test-clock.ts';

export { createCookieJar } from './cookie-jar.ts';
export type { CookieJar } from './cookie-jar.ts';

export { createMockPlugin } from './mock-plugin.ts';
export type { MockPluginOptions } from './mock-plugin.ts';

export { collectStream, inject } from './inject.ts';
export type { StreamingBody } from './inject.ts';

export { createTestContext } from './mock-context.ts';
export type { TestContextOptions } from './mock-context.ts';
export { MockResponse } from './mock-context.ts';

export { MockServiceRegistry } from './mock-registry.ts';

export { FixtureManager } from './fixtures/fixture-manager.ts';

export { fakeMailer } from './fakes/mailer.ts';
export type { FakeMailEntry, FakeMailer } from './fakes/mailer.ts';
export { fakeQueue } from './fakes/queue.ts';
export type { FakeQueue, FakeQueueEntry } from './fakes/queue.ts';
export { fakeNotifier } from './fakes/notifier.ts';
export type { FakeNotifier } from './fakes/notifier.ts';

// Re-exports from @setu-ts/kernel for convenience
export type { IKernelApplication, InjectRequest, InjectResponse } from '@setu-ts/kernel';
