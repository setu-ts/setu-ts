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
import type {
  AgentRunRow,
  AgentRunListQuery,
  AgentRunListPage,
  AgentRunPendingQuery,
  AgentRunPendingPage,
  AgentRunList,
  AgentRunListOptions,
  AgentRunApprovalList,
  AgentRunApprovalListOptions,
  AgentRunPendingApproval,
  AgentRunApprovalView,
  AgentRunView,
  AgentRunSummary,
} from '../../src/index.ts';

describe('agent run contracts', () => {
  it('uses a legal capability and masked status hints', () => {
    expect(createCapabilityToken(CAPABILITIES.AGENT_RUNS)).toBe('agent-runs');
    for (const [error, status] of [
      [new AgentRunNotFoundError(), 404],
      [new AgentRunStateError(), 409],
      [new AgentRunStateError(400), 400],
      [new AgentRunStateError(413), 413],
      [new AgentRunApprovalError(), 409],
      [new AgentRunApprovalError(400), 400],
      [new AgentRunApprovalError(403), 403],
      [new AgentRunApprovalError(409, 'decided'), 409],
      [new AgentRunApprovalError(409, 'expired'), 409],
      [new AgentRunApprovalError(409, 'unknown'), 409],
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
  it('states the fixed refusal texts in message and detail', () => {
    const badInput =
      'The agent run input is not valid. Send a non-empty array of model messages, such as convertToModelMessages() returns.';
    const state = new AgentRunStateError(400);
    expect(state.message).toBe(badInput);
    expect(httpStatusHintOf(state)).toMatchObject({
      status: 400,
      title: 'Bad Request',
      detail: badInput,
    });
    expect(new AgentRunStateError().message).toBe('The agent run cannot accept this action.');
    expect(new AgentRunStateError(413).message).toBe('The agent run cannot accept this action.');
    const listOptions =
      'The list options are not valid: status, principalId, limit (1 to 100) or cursor.';
    const listError = new AgentRunStateError(400, 'list');
    expect(listError.message).toBe(listOptions);
    expect(httpStatusHintOf(listError)).toMatchObject({
      status: 400,
      title: 'Bad Request',
      detail: listOptions,
    });
    const badDecision =
      'A decision needs approved as true or false, and an optional reason as text of at most 1024 characters.';
    const decision = new AgentRunApprovalError(400);
    expect(decision.message).toBe(badDecision);
    expect(httpStatusHintOf(decision)).toMatchObject({
      status: 400,
      title: 'Bad Request',
      detail: badDecision,
    });
    for (const [reason, text] of [
      ['decided', 'The approval was already decided.'],
      ['expired', 'The deadline of the approval has passed.'],
      ['unknown', 'This run has no such approval.'],
    ] as const) {
      const error = new AgentRunApprovalError(409, reason);
      expect(error.message).toBe(text);
      expect(httpStatusHintOf(error)).toMatchObject({
        status: 409,
        title: 'Conflict',
        detail: text,
      });
    }
    expect(new AgentRunApprovalError().message).toBe('The approval cannot accept this decision.');
    expect(new AgentRunApprovalError(403).message).toBe(
      'The approval cannot accept this decision.',
    );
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
  it('states list and pending queries with optional filters and cursors', () => {
    const list: AgentRunListQuery = {
      tenantId: '',
      status: 'running',
      principalId: null,
      visibleTo: { principalId: 'user', definitions: ['demo'] },
      after: { createdAt: 10, id: 'run' },
      limit: 2,
    };
    const page: AgentRunListPage = { runs: [], next: { createdAt: 10, id: 'run' } };
    const pending: AgentRunPendingQuery = {
      tenantId: 'tenant',
      now: 5,
      after: { deadline: 4, id: 'approval' },
      limit: 1,
    };
    const pendingPage: AgentRunPendingPage = { approvals: [] };
    expect(list.principalId).toBeNull();
    expect(page.next).toEqual({ createdAt: 10, id: 'run' });
    expect(pending.after).toEqual({ deadline: 4, id: 'approval' });
    expect(pendingPage.approvals).toEqual([]);
    expect('next' in pendingPage).toBe(false);
  });
  it('states list and approval-list results with only the named fields', () => {
    const options: AgentRunListOptions = {
      status: 'waiting',
      principalId: null,
      limit: 10,
      cursor: '12.run',
    };
    const summary: AgentRunSummary = {
      id: 'run',
      definition: 'demo',
      version: '1',
      status: 'waiting',
      principalId: 'user',
      error: 'execution-failed',
      createdAt: 12,
      updatedAt: 13,
    };
    const list: AgentRunList = { runs: [summary], cursor: '12.run' };
    expect(options.principalId).toBeNull();
    expect(Object.keys(summary).sort()).toEqual([
      'createdAt',
      'definition',
      'error',
      'id',
      'principalId',
      'status',
      'updatedAt',
      'version',
    ]);
    expect(list.runs).toEqual([summary]);
    const approvalOptions: AgentRunApprovalListOptions = { limit: 5, cursor: '99.a' };
    const pending: AgentRunPendingApproval = {
      id: 'a',
      runId: 'run',
      toolCallId: 'c',
      toolName: 'act',
      input: {},
      status: 'pending',
      deadline: 99,
      definition: 'demo',
      principalId: 'user',
    };
    const approvals: AgentRunApprovalList = { approvals: [pending] };
    expect(approvalOptions.limit).toBe(5);
    expect(Object.keys(pending).sort()).toEqual([
      'deadline',
      'definition',
      'id',
      'input',
      'principalId',
      'runId',
      'status',
      'toolCallId',
      'toolName',
    ]);
    expect('cursor' in approvals).toBe(false);
  });
  it('states a get view with UI messages and approval views without run identity', () => {
    const view: AgentRunView = {
      id: 'run',
      status: 'waiting',
      definition: 'demo',
      version: '1',
      messages: [{ role: 'user', content: 'hi' }],
      pendingApprovals: [
        {
          id: 'a',
          runId: 'run',
          toolCallId: 'c',
          toolName: 'act',
          input: {},
          status: 'pending',
          deadline: 99,
        },
      ],
      uiMessages: [{ id: 'run:0', role: 'user', parts: [{ type: 'text', text: 'hi' }] }],
    };
    expect(Object.keys(view.pendingApprovals[0]!).sort()).toEqual([
      'deadline',
      'id',
      'input',
      'runId',
      'status',
      'toolCallId',
      'toolName',
    ]);
    const approval: AgentRunApprovalView = view.pendingApprovals[0]!;
    expect(approval).not.toHaveProperty('definition');
    expect(approval).not.toHaveProperty('principalId');
    expect(view.uiMessages[0]).toMatchObject({ id: 'run:0', role: 'user' });
  });
});
