import { it, expect } from 'vitest';
import { z } from 'zod-v4';
import { ValidationPlugin } from '@setu-ts/validation-plugin';
import { appFor, rpc, rpcResult } from './app.ts';

function callResult(response: Awaited<ReturnType<typeof rpcResult>>): Record<string, unknown> {
  return response.result as Record<string, unknown>;
}

it('answers an undeclared 204 for a tool with a 200 output schema as an error', async () => {
  const app = await appFor(
    {},
    {
      handler: (ctx) => ctx.response.status(204).send(),
      schema: { response: { 200: z.object({ id: z.string() }) } },
    },
    [ValidationPlugin()],
  );
  try {
    const response = await rpc(app, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'read', arguments: { id: 'x' } },
    });
    expect(response.status).toBe(200);
    expect(callResult(await rpcResult(response))).toEqual({
      isError: true,
      content: [
        {
          type: 'text',
          text: 'The call succeeded with status 204, but not with the result this tool declares. Do not repeat it.',
        },
      ],
    });
  } finally {
    await app.stop();
  }
});

it('marks a replayed inner answer with a note and _meta', async () => {
  let calls = 0;
  const app = await appFor(
    {},
    {
      handler: (ctx) => {
        calls++;
        const response =
          calls > 1 ? ctx.response.header('Idempotent-Replayed', 'true') : ctx.response;
        return response.json({ id: ctx.params.id });
      },
    },
  );
  try {
    const body = {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'read', arguments: { id: 'x' } },
    };
    const first = callResult(await rpcResult(await rpc(app, body)));
    expect(first).toEqual({ content: [{ type: 'text', text: '{"id":"x"}' }] });
    const second = callResult(await rpcResult(await rpc(app, body)));
    expect(second).toEqual({
      content: [
        { type: 'text', text: '{"id":"x"}' },
        {
          type: 'text',
          text: 'This is the stored answer of an earlier identical call. Nothing ran this time.',
        },
      ],
      _meta: { 'setu-ts.dev/replayed': true },
    });
  } finally {
    await app.stop();
  }
});
