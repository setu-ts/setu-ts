import { describe, it, expect } from 'vitest';
import {
  CAPABILITIES,
  createCapabilityToken,
  httpStatusHintOf,
  AgentRunNotFoundError,
  AgentRunStateError,
  AgentRunApprovalError,
  AgentRunDefinitionError,
  AgentRunLeaseLostError,
  AgentRunStoreUnavailableError,
} from '../../src/index.ts';
import type { AgentRunRow } from '../../src/index.ts';

describe('agent run contracts', () => {
  it('uses a legal capability and masked status hints', () => {
    expect(createCapabilityToken(CAPABILITIES.AGENT_RUNS)).toBe('agent-runs');
    for (const [error, status] of [
      [new AgentRunNotFoundError(), 404],
      [new AgentRunStateError(), 409],
      [new AgentRunStateError(413), 413],
      [new AgentRunApprovalError(), 409],
      [new AgentRunApprovalError(403), 403],
      [new AgentRunStoreUnavailableError('secret', { cause: new Error('private') }), 503],
    ] as const) {
      expect(error.name).toBe(error.constructor.name);
      expect(httpStatusHintOf(error)?.status).toBe(status);
      expect(JSON.stringify(httpStatusHintOf(error))).not.toMatch(/secret|private/);
    }
    for (const error of [new AgentRunDefinitionError(), new AgentRunLeaseLostError()]) {
      expect(error.name).toBe(error.constructor.name);
      expect(httpStatusHintOf(error)).toBeUndefined();
    }
    expect(new AgentRunDefinitionError('configuration').message).toBe('configuration');
  });
  it('builds a row carrying its takeover count', () => {
    const run: AgentRunRow = {
      id: 'run',
      tenantId: 'tenant',
      principalId: 'user',
      definition: 'demo',
      version: '1',
      status: 'running',
      input: [],
      leaseOwner: '',
      leaseVersion: 0,
      leaseUntil: 0,
      entryCount: 0,
      approvalIds: [],
      chunkCount: 0,
      stepChunkStart: 0,
      toolTimeoutKey: '',
      toolTimeouts: 0,
      crashes: 2,
      cancelRequested: false,
      error: null,
      createdAt: 1,
      updatedAt: 1,
    };
    expect(run.crashes).toBe(2);
  });
});
