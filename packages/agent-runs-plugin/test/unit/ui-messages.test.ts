import { describe, it, expect } from 'vitest';
import { convertToModelMessages, jsonSchema, readUIMessageStream, validateUIMessages } from 'ai';
import type { UIMessage, UIMessageChunk } from 'ai';
import type {
  AgentRunApprovalRow,
  AgentRunEntryRow,
  AgentRunJson,
  AgentRunRow,
} from '@setu-ts/common';
import { uiMessages } from '../../src/log/ui-messages.ts';
import { harness, definition, fakeAi, MESSAGES } from '../fixtures/harness.ts';

function makeRun(
  input: readonly AgentRunJson[],
  status: AgentRunRow['status'] = 'completed',
): AgentRunRow {
  return {
    id: 'run',
    tenantId: 'tenant',
    principalId: 'user',
    definition: 'demo',
    version: '1',
    status,
    input,
    leaseOwner: '',
    leaseVersion: 0,
    leaseUntil: 0,
    entryCount: 0,
    approvalIds: [],
    chunkCount: 0,
    stepChunkStart: 0,
    toolTimeoutKey: '',
    toolTimeouts: 0,
    crashes: 0,
    cancelRequested: false,
    error: null,
    createdAt: 1,
    updatedAt: 1,
  };
}

function modelEntry(seq: number, messages: readonly AgentRunJson[]): AgentRunEntryRow {
  return {
    id: `run.${String(seq).padStart(12, '0')}`,
    runId: 'run',
    tenantId: 'tenant',
    seq,
    kind: 'model',
    messages,
    finishReason: 'stop',
    usage: {},
    toolCallId: null,
    stepChunkStart: null,
  };
}

function toolEntry(
  seq: number,
  toolCallId: string,
  toolName: string,
  output: AgentRunJson,
): AgentRunEntryRow {
  return {
    id: `run.${String(seq).padStart(12, '0')}`,
    runId: 'run',
    tenantId: 'tenant',
    seq,
    kind: 'tool',
    messages: [
      {
        role: 'tool',
        content: [{ type: 'tool-result', toolCallId, toolName, output }],
      },
    ],
    finishReason: null,
    usage: null,
    toolCallId,
    stepChunkStart: null,
  };
}

function approval(overrides: Partial<AgentRunApprovalRow> = {}): AgentRunApprovalRow {
  return {
    id: 'a1',
    runId: 'run',
    tenantId: 'tenant',
    seq: 0,
    toolCallId: 'c1',
    toolName: 'act',
    input: { x: 1 },
    status: 'pending',
    deadline: 99,
    decidedBy: null,
    decidedAt: null,
    reason: null,
    ...overrides,
  };
}

const userText: AgentRunJson = {
  role: 'user',
  content: [{ type: 'text', text: 'hi' }],
};
const textMessage = (text: string): AgentRunJson => ({
  role: 'assistant',
  content: [{ type: 'text', text }],
});
const toolCall = (toolCallId: string, toolName: string, input: AgentRunJson): AgentRunJson => ({
  role: 'assistant',
  content: [{ type: 'tool-call', toolCallId, toolName, input }],
});

interface Case {
  readonly name: string;
  readonly run: AgentRunRow;
  readonly entries: readonly AgentRunEntryRow[];
  readonly approvals: readonly AgentRunApprovalRow[];
  /** What `convertToModelMessages` returns for the UI messages. */
  readonly expected: readonly unknown[];
}

const cases: Case[] = [
  {
    name: 'text only',
    run: makeRun([userText]),
    entries: [modelEntry(0, [textMessage('hello')])],
    approvals: [],
    expected: [userText, textMessage('hello')],
  },
  {
    name: 'string content becomes parts',
    run: makeRun([{ role: 'user', content: 'hi' }]),
    entries: [modelEntry(0, [{ role: 'assistant', content: 'hello' }])],
    approvals: [],
    expected: [userText, textMessage('hello')],
  },
  {
    name: 'reasoning with provider metadata',
    run: makeRun([userText]),
    entries: [
      modelEntry(0, [
        {
          role: 'assistant',
          content: [
            {
              type: 'reasoning',
              text: 'think',
              providerOptions: { openai: { reasoning: 'x' } },
            },
            { type: 'text', text: 'done' },
          ],
        },
      ]),
    ],
    approvals: [],
    expected: [
      userText,
      {
        role: 'assistant',
        content: [
          {
            type: 'reasoning',
            text: 'think',
            providerOptions: { openai: { reasoning: 'x' } },
          },
          { type: 'text', text: 'done' },
        ],
      },
    ],
  },
  {
    name: 'one tool with a result',
    run: makeRun([userText]),
    entries: [
      modelEntry(0, [toolCall('c1', 'act', { x: 1 })]),
      toolEntry(1, 'c1', 'act', { type: 'json', value: { ok: true } }),
    ],
    approvals: [],
    expected: [
      userText,
      toolCall('c1', 'act', { x: 1 }),
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'c1',
            toolName: 'act',
            output: { type: 'json', value: { ok: true } },
          },
        ],
      },
    ],
  },
  {
    name: 'two tools group into one tool message',
    run: makeRun([userText]),
    entries: [
      modelEntry(0, [
        {
          role: 'assistant',
          content: [
            { type: 'tool-call', toolCallId: 'c1', toolName: 'act', input: { x: 1 } },
            { type: 'tool-call', toolCallId: 'c2', toolName: 'act', input: { x: 2 } },
          ],
        },
      ]),
      toolEntry(1, 'c1', 'act', { type: 'json', value: { a: 1 } }),
      toolEntry(2, 'c2', 'act', { type: 'json', value: { b: 2 } }),
    ],
    approvals: [],
    expected: [
      userText,
      {
        role: 'assistant',
        content: [
          { type: 'tool-call', toolCallId: 'c1', toolName: 'act', input: { x: 1 } },
          { type: 'tool-call', toolCallId: 'c2', toolName: 'act', input: { x: 2 } },
        ],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'c1',
            toolName: 'act',
            output: { type: 'json', value: { a: 1 } },
          },
          {
            type: 'tool-result',
            toolCallId: 'c2',
            toolName: 'act',
            output: { type: 'json', value: { b: 2 } },
          },
        ],
      },
    ],
  },
  {
    name: 'a tool error',
    run: makeRun([userText]),
    entries: [
      modelEntry(0, [toolCall('c1', 'act', { x: 1 })]),
      toolEntry(1, 'c1', 'act', { type: 'error-text', value: 'Agent tool failed.' }),
    ],
    approvals: [],
    expected: [
      userText,
      toolCall('c1', 'act', { x: 1 }),
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'c1',
            toolName: 'act',
            output: { type: 'error-text', value: 'Agent tool failed.' },
          },
        ],
      },
    ],
  },
  {
    name: 'a denied tool',
    run: makeRun([userText]),
    entries: [
      modelEntry(0, [toolCall('c1', 'act', { x: 1 })]),
      toolEntry(1, 'c1', 'act', { type: 'execution-denied', reason: 'no' }),
    ],
    approvals: [approval({ status: 'denied', decidedAt: 10, reason: 'no' })],
    expected: [
      userText,
      {
        role: 'assistant',
        content: [
          { type: 'tool-call', toolCallId: 'c1', toolName: 'act', input: { x: 1 } },
          { type: 'tool-approval-request', approvalId: 'a1', toolCallId: 'c1' },
        ],
      },
      {
        role: 'tool',
        content: [
          { type: 'tool-approval-response', approvalId: 'a1', approved: false, reason: 'no' },
          {
            type: 'tool-result',
            toolCallId: 'c1',
            toolName: 'act',
            output: { type: 'error-text', value: 'no' },
          },
        ],
      },
    ],
  },
  {
    name: 'waiting for a person',
    run: makeRun([userText], 'waiting'),
    entries: [modelEntry(0, [toolCall('c1', 'act', { x: 1 })])],
    approvals: [approval()],
    expected: [
      userText,
      {
        role: 'assistant',
        content: [
          { type: 'tool-call', toolCallId: 'c1', toolName: 'act', input: { x: 1 } },
          { type: 'tool-approval-request', approvalId: 'a1', toolCallId: 'c1' },
        ],
      },
    ],
  },
  {
    name: 'approved but not run yet',
    run: makeRun([userText], 'waiting'),
    entries: [modelEntry(0, [toolCall('c1', 'act', { x: 1 })])],
    approvals: [approval({ status: 'approved', decidedAt: 10 })],
    expected: [
      userText,
      {
        role: 'assistant',
        content: [
          { type: 'tool-call', toolCallId: 'c1', toolName: 'act', input: { x: 1 } },
          { type: 'tool-approval-request', approvalId: 'a1', toolCallId: 'c1' },
        ],
      },
      {
        role: 'tool',
        content: [{ type: 'tool-approval-response', approvalId: 'a1', approved: true }],
      },
    ],
  },
  {
    name: 'approved and run',
    run: makeRun([userText]),
    entries: [
      modelEntry(0, [toolCall('c1', 'act', { x: 1 })]),
      toolEntry(1, 'c1', 'act', { type: 'json', value: { ok: true } }),
    ],
    approvals: [approval({ status: 'approved', decidedAt: 10 })],
    expected: [
      userText,
      {
        role: 'assistant',
        content: [
          { type: 'tool-call', toolCallId: 'c1', toolName: 'act', input: { x: 1 } },
          { type: 'tool-approval-request', approvalId: 'a1', toolCallId: 'c1' },
        ],
      },
      {
        role: 'tool',
        content: [
          { type: 'tool-approval-response', approvalId: 'a1', approved: true },
          {
            type: 'tool-result',
            toolCallId: 'c1',
            toolName: 'act',
            output: { type: 'json', value: { ok: true } },
          },
        ],
      },
    ],
  },
  {
    name: 'a tool call with no result or approval',
    run: makeRun([userText], 'running'),
    entries: [modelEntry(0, [toolCall('c1', 'act', { x: 1 })])],
    approvals: [],
    expected: [userText, toolCall('c1', 'act', { x: 1 })],
  },
  {
    name: 'a provider-executed result inside the model entry',
    run: makeRun([userText]),
    entries: [
      modelEntry(0, [
        {
          role: 'assistant',
          content: [
            {
              type: 'tool-call',
              toolCallId: 'c1',
              toolName: 'act',
              input: { x: 1 },
              providerExecuted: true,
            },
          ],
        },
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: 'c1',
              toolName: 'act',
              output: { type: 'json', value: { ok: true } },
            },
          ],
        },
      ]),
    ],
    approvals: [],
    expected: [
      userText,
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'c1',
            toolName: 'act',
            input: { x: 1 },
            providerExecuted: true,
          },
          {
            type: 'tool-result',
            toolCallId: 'c1',
            toolName: 'act',
            output: { type: 'json', value: { ok: true } },
          },
        ],
      },
    ],
  },
  {
    name: 'two steps in one assistant message',
    run: makeRun([userText]),
    entries: [modelEntry(0, [textMessage('first')]), modelEntry(1, [textMessage('second')])],
    approvals: [],
    expected: [userText, textMessage('first'), textMessage('second')],
  },
  {
    name: 'no entries means no assistant message',
    run: makeRun([userText], 'running'),
    entries: [],
    approvals: [],
    expected: [userText],
  },
];

describe('uiMessages', () => {
  for (const testCase of cases) {
    it(`validates and converts back: ${testCase.name}`, async () => {
      const messages = uiMessages(testCase.run, testCase.entries, testCase.approvals);
      await expect(validateUIMessages({ messages })).resolves.toHaveLength(messages.length);
      const converted = await convertToModelMessages(messages as unknown as UIMessage[]);
      expect(converted).toEqual(testCase.expected);
    });
  }

  it('keeps the results and approvals of a call id that two steps use apart', () => {
    const messages = uiMessages(
      makeRun([userText], 'waiting'),
      [
        modelEntry(0, [toolCall('c1', 'act', { n: 1 })]),
        toolEntry(1, 'c1', 'act', { type: 'json', value: 'first' }),
        modelEntry(2, [toolCall('c1', 'act', { n: 2 })]),
        toolEntry(3, 'c1', 'act', { type: 'json', value: 'second' }),
        modelEntry(4, [toolCall('c1', 'act', { n: 3 })]),
      ],
      [approval({ seq: 4 })],
    );
    expect((messages[1] as unknown as { parts: unknown[] }).parts).toEqual([
      { type: 'step-start' },
      expect.objectContaining({ input: { n: 1 }, state: 'output-available', output: 'first' }),
      { type: 'step-start' },
      expect.objectContaining({ input: { n: 2 }, state: 'output-available', output: 'second' }),
      { type: 'step-start' },
      expect.objectContaining({ input: { n: 3 }, state: 'approval-requested' }),
    ]);
  });
  it('keeps input ids and step-start boundaries', () => {
    const messages = uiMessages(
      makeRun([userText, { role: 'assistant', content: 'earlier' }]),
      [modelEntry(0, [textMessage('first')]), modelEntry(1, [textMessage('second')])],
      [],
    );
    expect(messages).toHaveLength(3);
    expect(messages[0]).toMatchObject({ id: 'run:0', role: 'user' });
    expect(messages[1]).toMatchObject({ id: 'run:1', role: 'assistant' });
    expect(messages[2]).toMatchObject({ id: 'run', role: 'assistant' });
    const parts = (messages[2] as { parts: unknown[] }).parts;
    expect(parts).toEqual([
      { type: 'step-start' },
      { type: 'text', text: 'first', state: 'done' },
      { type: 'step-start' },
      { type: 'text', text: 'second', state: 'done' },
    ]);
  });

  it('turns input files and images into file parts', async () => {
    const run = makeRun([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'look' },
          {
            type: 'file',
            data: 'data:image/png;base64,AA==',
            mediaType: 'image/png',
            filename: 'a.png',
          },
          { type: 'image', image: 'https://example.test/b.png', mediaType: 'image/png' },
          { type: 'image', image: 'aGVsbG8=', mediaType: 'image/png' },
        ],
      },
    ]);
    const messages = uiMessages(run, [modelEntry(0, [textMessage('seen')])], []);
    expect(messages[0]).toMatchObject({
      id: 'run:0',
      parts: [
        { type: 'text', text: 'look' },
        {
          type: 'file',
          mediaType: 'image/png',
          filename: 'a.png',
          url: 'data:image/png;base64,AA==',
        },
        { type: 'file', mediaType: 'image/png', url: 'https://example.test/b.png' },
        { type: 'file', mediaType: 'image/png', url: 'data:image/png;base64,aGVsbG8=' },
      ],
    });
    await expect(validateUIMessages({ messages })).resolves.toHaveLength(2);
    const converted = await convertToModelMessages(messages as unknown as UIMessage[]);
    const file = (converted[0] as { content: { data: { url: URL } }[] }).content[1]!;
    expect(file.data.url.href).toBe('data:image/png;base64,AA==');
  });

  it('covers reasoning files, custom parts and the remaining result forms', async () => {
    const run = makeRun([
      {
        role: 'user',
        content: [
          { type: 'file', data: { type: 'text', text: 'hello' }, mediaType: 'text/plain' },
          { type: 'file', data: { type: 'data', data: 'AA==' }, mediaType: 'image/png' },
          {
            type: 'file',
            data: { type: 'url', url: 'https://example.test/x.png' },
            mediaType: 'image/png',
          },
          { type: 'image', image: 'https://example.test/y.png' },
        ],
      },
    ]);
    const messages = uiMessages(
      run,
      [
        modelEntry(0, [
          {
            role: 'assistant',
            content: [
              {
                type: 'reasoning-file',
                data: 'data:image/png;base64,AA==',
                mediaType: 'image/png',
              },
              {
                type: 'custom',
                kind: 'acme.widget',
                providerOptions: { acme: { v: 1 } },
              },
              { type: 'tool-call', toolCallId: 'c1', toolName: 'act', input: {} },
              { type: 'tool-call', toolCallId: 'c2', toolName: 'act', input: {} },
              { type: 'tool-call', toolCallId: 'c3', toolName: 'act', input: {} },
              { type: 'tool-call', toolCallId: 'c4', toolName: 'act', input: {} },
            ],
          },
        ]),
        toolEntry(1, 'c1', 'act', { type: 'error-json', value: { code: 1 } }),
        toolEntry(2, 'c2', 'act', { type: 'content', value: [{ type: 'text', text: 'x' }] }),
        toolEntry(3, 'c3', 'act', { type: 'execution-denied', reason: 'expired' }),
        toolEntry(4, 'c4', 'act', { type: 'json', value: { ok: true } }),
      ],
      [
        approval({
          id: 'a3',
          toolCallId: 'c3',
          status: 'expired',
          decidedAt: 10,
          reason: 'timed out',
        }),
        approval({ id: 'a4', toolCallId: 'c4', status: 'approved' }),
      ],
    );
    expect(messages[0]).toMatchObject({
      parts: [
        { type: 'file', mediaType: 'text/plain', url: 'data:text/plain,hello' },
        { type: 'file', mediaType: 'image/png', url: 'data:image/png;base64,AA==' },
        { type: 'file', mediaType: 'image/png', url: 'https://example.test/x.png' },
        { type: 'file', mediaType: 'image/*', url: 'https://example.test/y.png' },
      ],
    });
    expect((messages[1] as { parts: unknown[] }).parts).toEqual([
      { type: 'step-start' },
      { type: 'reasoning-file', mediaType: 'image/png', url: 'data:image/png;base64,AA==' },
      { type: 'custom', kind: 'acme.widget', providerMetadata: { acme: { v: 1 } } },
      {
        type: 'tool-act',
        toolCallId: 'c1',
        state: 'output-error',
        input: {},
        errorText: 'Agent tool failed.',
      },
      {
        type: 'tool-act',
        toolCallId: 'c2',
        state: 'output-available',
        input: {},
        output: [{ type: 'text', text: 'x' }],
      },
      {
        type: 'tool-act',
        toolCallId: 'c3',
        state: 'output-denied',
        input: {},
        approval: { id: 'a3', approved: false, reason: 'timed out' },
      },
      {
        type: 'tool-act',
        toolCallId: 'c4',
        state: 'output-available',
        input: {},
        output: { ok: true },
      },
    ]);
    await expect(validateUIMessages({ messages })).resolves.toHaveLength(2);
  });

  it('leaves out what has no UI form and names a missing media type', () => {
    const messages = uiMessages(
      makeRun([
        {
          role: 'user',
          content: [
            'no part',
            { type: 'unknown', text: 'x' },
            { type: 'file', mediaType: 'image/png', data: { type: 'reference', reference: 'r' } },
            { type: 'file', mediaType: 'image/png', data: { type: 'text' } },
            { type: 'file', mediaType: 'image/png' },
            { type: 'file', data: 'AA==' },
          ],
        },
        { role: 'user' },
      ]),
      [modelEntry(0, [toolCall('c1', 'act', { n: 1 })]), toolEntry(1, 'c1', 'act', { type: 'x' })],
      [],
    );
    expect(messages).toMatchObject([
      { parts: [{ mediaType: 'application/octet-stream' }] },
      { parts: [] },
      { parts: [{}, { state: 'output-available', output: null }] },
    ]);
    expect((messages[0] as { parts: unknown[] }).parts).toHaveLength(1);
  });

  it('states tool calls by result, approval and neither', () => {
    const waiting = uiMessages(
      makeRun([userText], 'waiting'),
      [modelEntry(0, [toolCall('c1', 'act', { x: 1 })])],
      [approval()],
    );
    expect((waiting[1] as { parts: unknown[] }).parts).toEqual([
      { type: 'step-start' },
      {
        type: 'tool-act',
        toolCallId: 'c1',
        state: 'approval-requested',
        input: { x: 1 },
        approval: { id: 'a1' },
      },
    ]);
    const plain = uiMessages(
      makeRun([userText], 'running'),
      [modelEntry(0, [toolCall('c1', 'act', { x: 1 })])],
      [],
    );
    expect((plain[1] as { parts: unknown[] }).parts).toEqual([
      { type: 'step-start' },
      { type: 'tool-act', toolCallId: 'c1', state: 'input-available', input: { x: 1 } },
    ]);
  });

  it('leaves no call open once the run has ended', () => {
    const call = { type: 'tool-act', toolCallId: 'c1', input: { x: 1 } };
    const unfinished = {
      ...call,
      state: 'output-error',
      errorText: 'The run ended before this tool finished.',
    };
    for (const [approvals, part] of [
      [[], unfinished],
      [[approval()], unfinished],
      [
        [approval({ status: 'approved', decidedAt: 10 })],
        { ...unfinished, approval: { id: 'a1', approved: true } },
      ],
      [
        [approval({ status: 'denied', decidedAt: 10 })],
        { ...call, state: 'output-denied', approval: { id: 'a1', approved: false } },
      ],
    ] as const)
      expect(
        uiMessages(
          makeRun([userText], 'cancelled'),
          [modelEntry(0, [toolCall('c1', 'act', { x: 1 })])],
          approvals,
        )[1],
      ).toMatchObject({ parts: [{ type: 'step-start' }, part] });
  });

  it('gives a refused input the fixed text of the stream, not the stored one', () => {
    const messages = uiMessages(
      makeRun([userText]),
      [
        modelEntry(0, [
          toolCall('c1', 'act', { x: 'secret' }),
          {
            role: 'tool',
            content: [
              {
                type: 'tool-result',
                toolCallId: 'c1',
                toolName: 'act',
                output: { type: 'error-text', value: 'Type validation failed: secret' },
              },
            ],
          },
        ]),
      ],
      [],
    );
    expect(messages[1]).toMatchObject({
      parts: [{}, { state: 'output-error', errorText: 'Agent model call failed.' }],
    });
  });
});

function stripUndefined(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripUndefined);
  if (value !== null && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value))
      if (entry !== undefined) result[key] = stripUndefined(entry);
    return result;
  }
  return value;
}

async function streamedParts(chunks: readonly UIMessageChunk[]): Promise<unknown[]> {
  const stream = new ReadableStream<UIMessageChunk>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
  let final: { parts?: unknown } | undefined;
  for await (const message of readUIMessageStream({ stream })) final = message;
  return (final?.parts ?? []) as unknown[];
}

describe('uiMessages against readUIMessageStream', () => {
  const start: UIMessageChunk = { type: 'start', messageId: 'run' };
  const cases: {
    name: string;
    chunks: UIMessageChunk[];
    entries: AgentRunEntryRow[];
    approvals: AgentRunApprovalRow[];
  }[] = [
    {
      name: 'text',
      chunks: [
        start,
        { type: 'start-step' },
        { type: 'text-start', id: 't' },
        { type: 'text-delta', id: 't', delta: 'hello' },
        { type: 'text-end', id: 't' },
        { type: 'finish-step' },
      ],
      entries: [modelEntry(0, [textMessage('hello')])],
      approvals: [],
    },
    {
      name: 'one tool',
      chunks: [
        start,
        { type: 'start-step' },
        { type: 'tool-input-start', toolCallId: 'c1', toolName: 'act' },
        { type: 'tool-input-available', toolCallId: 'c1', toolName: 'act', input: { x: 1 } },
        { type: 'tool-output-available', toolCallId: 'c1', output: { ok: true } },
        { type: 'finish-step' },
      ],
      entries: [
        modelEntry(0, [toolCall('c1', 'act', { x: 1 })]),
        toolEntry(1, 'c1', 'act', { type: 'json', value: { ok: true } }),
      ],
      approvals: [],
    },
    {
      name: 'waiting approval',
      chunks: [
        start,
        { type: 'start-step' },
        { type: 'tool-input-start', toolCallId: 'c1', toolName: 'act' },
        { type: 'tool-input-available', toolCallId: 'c1', toolName: 'act', input: { x: 1 } },
        { type: 'tool-approval-request', approvalId: 'a1', toolCallId: 'c1' },
        { type: 'finish-step' },
      ],
      entries: [modelEntry(0, [toolCall('c1', 'act', { x: 1 })])],
      approvals: [approval()],
    },
    {
      name: 'approved and run',
      chunks: [
        start,
        { type: 'start-step' },
        { type: 'tool-input-start', toolCallId: 'c1', toolName: 'act' },
        { type: 'tool-input-available', toolCallId: 'c1', toolName: 'act', input: { x: 1 } },
        { type: 'tool-approval-request', approvalId: 'a1', toolCallId: 'c1' },
        { type: 'tool-approval-response', approvalId: 'a1', approved: true },
        { type: 'tool-output-available', toolCallId: 'c1', output: { ok: true } },
        { type: 'finish-step' },
      ],
      entries: [
        modelEntry(0, [toolCall('c1', 'act', { x: 1 })]),
        toolEntry(1, 'c1', 'act', { type: 'json', value: { ok: true } }),
      ],
      approvals: [approval({ status: 'approved', decidedAt: 10 })],
    },
    {
      name: 'denied',
      chunks: [
        start,
        { type: 'start-step' },
        { type: 'tool-input-start', toolCallId: 'c1', toolName: 'act' },
        { type: 'tool-input-available', toolCallId: 'c1', toolName: 'act', input: { x: 1 } },
        { type: 'tool-approval-request', approvalId: 'a1', toolCallId: 'c1' },
        { type: 'tool-approval-response', approvalId: 'a1', approved: false, reason: 'no' },
        { type: 'tool-output-denied', toolCallId: 'c1' },
        { type: 'finish-step' },
      ],
      entries: [
        modelEntry(0, [toolCall('c1', 'act', { x: 1 })]),
        toolEntry(1, 'c1', 'act', { type: 'execution-denied', reason: 'no' }),
      ],
      approvals: [approval({ status: 'denied', decidedAt: 10, reason: 'no' })],
    },
  ];
  for (const testCase of cases) {
    it(`matches the streamed parts for ${testCase.name}`, async () => {
      const messages = uiMessages(
        makeRun(
          [userText],
          testCase.approvals.some((row) => row.status === 'pending') ? 'waiting' : 'completed',
        ),
        testCase.entries,
        testCase.approvals,
      );
      const parts = (messages.at(-1) as { parts: unknown }).parts;
      expect(stripUndefined(parts)).toEqual(stripUndefined(await streamedParts(testCase.chunks)));
    });
  }
});

describe('get returns uiMessages and approval views', () => {
  it('shows the text run as UI messages with no pending approvals', async () => {
    const h = await harness();
    try {
      const { runId } = await h.service.start(h.ctx(), 'demo', { messages: MESSAGES });
      await h.settle();
      const view = await h.service.get(h.ctx(), runId);
      expect(view.pendingApprovals).toEqual([]);
      expect(view.uiMessages).toEqual([
        { id: `${runId}:0`, role: 'user', parts: [{ type: 'text', text: 'hi' }] },
        {
          id: runId,
          role: 'assistant',
          parts: [{ type: 'step-start' }, { type: 'text', text: 'hello', state: 'done' }],
        },
      ]);
    } finally {
      await h.close();
    }
  });

  it('shows a waiting approval in the view shape and as approval-requested', async () => {
    const reply = {
      messages: [
        {
          role: 'assistant' as const,
          content: [{ type: 'tool-call' as const, toolCallId: 'c', toolName: 'act', input: {} }],
        },
      ],
      finishReason: 'tool-calls',
      usage: {},
    };
    const h = await harness(
      definition({
        tools: { act: { inputSchema: jsonSchema({}), execute: () => 'effect' } },
        approval: { tools: { act: true } },
      }),
      fakeAi([reply]),
    );
    try {
      const { runId } = await h.service.start(h.ctx(), 'demo', { messages: MESSAGES });
      await h.settle();
      expect((await h.store.get(runId))?.status).toBe('waiting');
      const view = await h.service.get(h.ctx(), runId);
      expect(view.pendingApprovals).toHaveLength(1);
      expect(view.pendingApprovals[0]).toMatchObject({
        runId,
        toolCallId: 'c',
        toolName: 'act',
        status: 'pending',
      });
      expect(view.pendingApprovals[0]).not.toHaveProperty('definition');
      expect(view.pendingApprovals[0]).not.toHaveProperty('principalId');
      const assistant = view.uiMessages.at(-1) as unknown as { parts: unknown[] };
      expect(assistant.parts[1]).toMatchObject({
        type: 'tool-act',
        toolCallId: 'c',
        state: 'approval-requested',
      });
      expect((assistant.parts[1] as { approval: unknown }).approval).toEqual({
        id: view.pendingApprovals[0]!.id,
      });
    } finally {
      await h.close();
    }
  });
});
