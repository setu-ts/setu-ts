/**
 * Unit tests for the worker-pool error classes.
 */
import { describe, expect, it } from 'vitest';

import { httpStatusHintOf } from '@setu-ts/common';

import {
  WorkerPoolUnavailableError,
  WorkerQueueFullError,
  WorkerTaskError,
  WorkerTaskTimeoutError,
} from '../../src/errors.ts';

describe('WorkerPoolUnavailableError', () => {
  it('should default its message and set its name', () => {
    const error = new WorkerPoolUnavailableError();
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(WorkerPoolUnavailableError);
    expect(error.name).toBe('WorkerPoolUnavailableError');
    expect(error.message).toContain('not available');
  });

  it('should accept a custom message', () => {
    expect(new WorkerPoolUnavailableError('shut down').message).toBe('shut down');
  });
});

describe('WorkerTaskError', () => {
  it('should carry the task module and the remote error shape', () => {
    const error = new WorkerTaskError('file:///t.ts', {
      name: 'RangeError',
      message: 'nope',
      stack: 'RangeError: nope\n  at t.ts:1',
    });
    expect(error).toBeInstanceOf(WorkerTaskError);
    expect(error.name).toBe('WorkerTaskError');
    expect(error.taskModule).toBe('file:///t.ts');
    expect(error.remoteName).toBe('RangeError');
    expect(error.remoteStack).toContain('at t.ts:1');
    expect(error.message).toBe('Worker task failed (file:///t.ts): RangeError: nope');
  });

  it('should omit remoteStack when the remote shape has none', () => {
    const error = new WorkerTaskError('file:///t.ts', { name: 'Error', message: 'x' });
    expect(error.remoteStack).toBeUndefined();
  });
});

describe('WorkerTaskTimeoutError', () => {
  it('should carry the task module and elapsed timeout', () => {
    const error = new WorkerTaskTimeoutError('file:///t.ts', 5000);
    expect(error).toBeInstanceOf(WorkerTaskTimeoutError);
    expect(error.name).toBe('WorkerTaskTimeoutError');
    expect(error.taskModule).toBe('file:///t.ts');
    expect(error.timeoutMs).toBe(5000);
    expect(error.message).toBe('Worker task timed out after 5000ms (file:///t.ts)');
  });
});

describe('WorkerQueueFullError', () => {
  it('should carry the task module and queue bound', () => {
    const error = new WorkerQueueFullError('file:///t.ts', 10);
    expect(error).toBeInstanceOf(WorkerQueueFullError);
    expect(error.name).toBe('WorkerQueueFullError');
    expect(error.taskModule).toBe('file:///t.ts');
    expect(error.limit).toBe(10);
    expect(error.message).toBe('Worker pool queue is full (10 pending) for file:///t.ts');
  });
});

describe('what an uncaught pool error answers', () => {
  it('is 503 for a full pool and 504 for a task over its limit, without the module path', () => {
    const full = httpStatusHintOf(new WorkerQueueFullError('file:///home/app/t.ts', 10));
    const slow = httpStatusHintOf(new WorkerTaskTimeoutError('file:///home/app/t.ts', 50));
    expect(full).toMatchObject({ status: 503, title: 'Service Unavailable' });
    expect(slow).toMatchObject({ status: 504, title: 'Gateway Timeout' });
    expect(JSON.stringify([full, slow])).not.toContain('app');
  });
});

describe('what WorkerTaskError keeps of the remote error', () => {
  it('has the code and the chain of causes', () => {
    const error = new WorkerTaskError('file:///t.ts', {
      name: 'ImportError',
      message: 'could not read',
      code: 'E_IMPORT',
      cause: {
        name: 'SystemError',
        message: 'no such file',
        stack: 'SystemError: no such file\n    at task.ts:1',
        code: 'ENOENT',
        cause: { name: 'Error', message: 'root' },
      },
    });
    expect(error.remoteCode).toBe('E_IMPORT');
    const cause = error.cause as Error & { readonly code?: unknown };
    expect(cause).toBeInstanceOf(Error);
    expect([cause.name, cause.message, cause.code]).toEqual([
      'SystemError',
      'no such file',
      'ENOENT',
    ]);
    expect(cause.stack).toBe('SystemError: no such file\n    at task.ts:1');
    expect(cause.cause).toMatchObject({ name: 'Error', message: 'root' });
    expect(cause.cause).not.toHaveProperty('code');
  });

  it('has neither when the remote error had none', () => {
    const error = new WorkerTaskError('file:///t.ts', { name: 'Error', message: 'x' });
    expect(error.remoteCode).toBeUndefined();
    expect('cause' in error).toBe(false);
  });
});
