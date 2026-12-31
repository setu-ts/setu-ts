import { describe, it, expect, vi } from 'vitest';
import { z } from 'zod-v4';
import { mapResult, toolError } from '../../src/call/result-mapping.ts';
import { tool } from '../fixtures.ts';
const success = (text: string) => ({ content: [{ type: 'text', text }] });
const schema = z.object({ ok: z.boolean() });
const output = tool({ schema: { response: { 200: schema } } });
describe('result mapping table', () => {
  it.each([
    [
      'structured',
      200,
      'application/json',
      '{"ok":true}',
      true,
      { ...success('{"ok":true}'), structuredContent: { ok: true } },
    ],
    [
      'schema refusal',
      200,
      'application/json',
      '{"ok":"wrong"}',
      true,
      toolError(
        'The call succeeded with status 200, but not with the result this tool declares. Do not repeat it.',
      ),
    ],
    [
      'JSON',
      200,
      'application/json; charset=utf-8',
      '{ "ok": true }',
      false,
      success('{"ok":true}'),
    ],
    ['+json', 200, 'application/vendor+json', '{"ok":true}', false, success('{"ok":true}')],
    ['text', 200, 'text/plain', 'hello', false, success('hello')],
    ['empty', 204, '', '', false, success('')],
    [
      'binary',
      200,
      'image/png',
      'binary',
      false,
      toolError(
        'The call succeeded with status 200, but its result cannot be delivered. Do not repeat it.',
      ),
    ],
    [
      'redirect',
      302,
      'text/plain',
      'secret',
      false,
      toolError('The tool answered with a redirect, which is not followed.'),
    ],
    [
      'problem',
      422,
      'application/problem+json',
      '{"title":"Invalid","detail":"Fix it","errors":[{"field":"name","message":"Required","code":"x"}]}',
      false,
      toolError('Invalid: Fix it\nname: Required'),
    ],
    [
      'default error',
      400,
      'application/json',
      '{"error":"Bad","detail":"Invalid"}',
      false,
      toolError('Bad: Invalid'),
    ],
    ['no detail', 403, 'application/json', '{"title":"Forbidden"}', false, toolError('Forbidden')],
    [
      'bad error shape',
      404,
      'application/json',
      '{"message":"hidden"}',
      false,
      toolError('The request was refused (404).'),
    ],
    [
      'foreign errors',
      400,
      'application/json',
      '{"title":"Bad","errors":[null,{},7]}',
      false,
      toolError('Bad'),
    ],
    ['4xx text', 429, 'text/plain', 'private', false, toolError('The request was refused (429).')],
    [
      '4xx invalid JSON',
      400,
      'application/json',
      'invalid',
      false,
      toolError('The request was refused (400).'),
    ],
    [
      '5xx',
      500,
      'application/json',
      '{"title":"SECRET","stack":"STACK"}',
      false,
      toolError('The tool failed.'),
    ],
    [
      'invalid success JSON',
      200,
      'application/json',
      'invalid',
      false,
      toolError(
        'The call succeeded with status 200, but its result cannot be delivered. Do not repeat it.',
      ),
    ],
    [
      'array output',
      200,
      'application/json',
      '[]',
      true,
      toolError(
        'The call succeeded with status 200, but not with the result this tool declares. Do not repeat it.',
      ),
    ],
  ] as const)('%s', async (_name, status, type, body, hasSchema, expected) => {
    const response = new Response(status === 204 ? null : body, {
      status,
      headers: { 'content-type': type },
    });
    expect(
      await mapResult(response, hasSchema ? output : tool(), 1024, new AbortController().signal),
    ).toEqual(expected);
  });
  it.each([
    ['another 2xx', 201, 'application/json', '{"ok":true}', 201],
    ['empty body at the declared status', 200, 'application/json', '', 200],
    ['empty 204', 204, '', '', 204],
    ['text answer at the declared status', 200, 'text/plain', 'done', 200],
    ['list at the declared status', 200, 'application/json', '[1]', 200],
    ['result of another shape', 200, 'application/json', '{"ok":"wrong"}', 200],
  ] as const)(
    'says that a call with %s succeeded, and reports the status',
    async (_name, status, type, body, reported) => {
      const onUndeclared = vi.fn();
      const response = new Response(status === 204 ? null : body, {
        status,
        headers: { 'content-type': type },
      });
      expect(
        await mapResult(response, output, 1024, new AbortController().signal, onUndeclared),
      ).toEqual(
        toolError(
          `The call succeeded with status ${reported}, but not with the result this tool declares. Do not repeat it.`,
        ),
      );
      expect(onUndeclared).toHaveBeenCalledOnce();
      expect(onUndeclared).toHaveBeenCalledWith(reported);
    },
  );

  it('keeps declared, error and no-schema answers unchanged', async () => {
    const onUndeclared = vi.fn();
    const declared = new Response('{"ok":true}', {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
    expect(
      await mapResult(declared, output, 1024, new AbortController().signal, onUndeclared),
    ).toEqual({ ...success('{"ok":true}'), structuredContent: { ok: true } });
    const refused = new Response('{"title":"Forbidden"}', {
      status: 403,
      headers: { 'content-type': 'application/json' },
    });
    expect(
      await mapResult(refused, output, 1024, new AbortController().signal, onUndeclared),
    ).toEqual(toolError('Forbidden'));
    expect(onUndeclared).not.toHaveBeenCalled();
    const empty = new Response(null, { status: 204 });
    expect(await mapResult(empty, tool(), 1024, new AbortController().signal)).toEqual(success(''));
    const twoStatuses = tool({
      schema: {
        response: { 200: z.object({ ok: z.boolean() }), 201: z.object({ ok: z.boolean() }) },
      },
    });
    expect(twoStatuses.outputSchema).toBeUndefined();
    const created = new Response('{"ok":true}', {
      status: 201,
      headers: { 'content-type': 'application/json' },
    });
    expect(
      await mapResult(created, twoStatuses, 1024, new AbortController().signal, onUndeclared),
    ).toEqual(success('{"ok":true}'));
    expect(onUndeclared).not.toHaveBeenCalled();
  });

  it.each([
    [
      'structured',
      200,
      'application/json',
      '{"ok":true}',
      true,
      true,
      {
        content: [
          { type: 'text', text: '{"ok":true}' },
          {
            type: 'text',
            text: 'This is the stored answer of an earlier identical call. Nothing ran this time.',
          },
        ],
        structuredContent: { ok: true },
        _meta: { 'setu-ts.dev/replayed': true },
      },
    ],
    [
      'text',
      200,
      'text/plain',
      'hello',
      false,
      true,
      {
        content: [
          { type: 'text', text: 'hello' },
          {
            type: 'text',
            text: 'This is the stored answer of an earlier identical call. Nothing ran this time.',
          },
        ],
        _meta: { 'setu-ts.dev/replayed': true },
      },
    ],
    [
      'empty',
      204,
      '',
      '',
      false,
      true,
      {
        content: [
          { type: 'text', text: '' },
          {
            type: 'text',
            text: 'This is the stored answer of an earlier identical call. Nothing ran this time.',
          },
        ],
        _meta: { 'setu-ts.dev/replayed': true },
      },
    ],
  ] as const)(
    'marks a replayed %s answer with a note and _meta',
    async (_name, status, type, body, hasSchema, _replayed, expected) => {
      const headers: Record<string, string> = { 'Idempotent-Replayed': 'true' };
      if (type !== '') headers['content-type'] = type;
      const response = new Response(status === 204 ? null : body, { status, headers });
      expect(
        await mapResult(response, hasSchema ? output : tool(), 1024, new AbortController().signal),
      ).toEqual(expected);
    },
  );

  it.each(['True', '1', 'false'])('does not mark a replay for header value %s', async (value) => {
    const plain = new Response('hello', {
      status: 200,
      headers: { 'content-type': 'text/plain', 'Idempotent-Replayed': value },
    });
    expect(await mapResult(plain, tool(), 1024, new AbortController().signal)).toEqual(
      success('hello'),
    );
    const error = new Response('{"title":"Forbidden"}', {
      status: 403,
      headers: { 'content-type': 'application/json', 'Idempotent-Replayed': value },
    });
    expect(await mapResult(error, tool(), 1024, new AbortController().signal)).toEqual(
      toolError('Forbidden'),
    );
  });

  it.each([
    ['a refusal', 404, '{"title":"Not found"}', 'Not found'],
    ['a refusal without a title', 404, '{}', 'The request was refused (404).'],
    ['a failure', 504, '{}', 'The tool failed.'],
    ['a redirect', 302, '', 'The tool answered with a redirect, which is not followed.'],
    ['a refusal over the byte bound', 404, 'x'.repeat(1025), 'The tool result is too large.'],
    ['a refusal with broken JSON', 404, '{', 'The request was refused (404).'],
    [
      'a success whose result was not kept',
      200,
      '',
      'The call succeeded with status 200, but its result cannot be delivered. Do not repeat it.',
    ],
    [
      'an undeliverable success',
      200,
      '{',
      'The call succeeded with status 200, but its result cannot be delivered. Do not repeat it.',
    ],
  ])('says that %s was replayed', async (_name, status, body, text) => {
    const onOther = vi.fn();
    const response = new Response(body, {
      status,
      headers: { 'content-type': 'application/json', 'Idempotent-Replayed': 'true' },
    });
    const result = await mapResult(response, output, 1024, new AbortController().signal, onOther);
    expect(result).toEqual({
      isError: true,
      content: [
        { type: 'text', text },
        {
          type: 'text',
          text: 'This is the stored answer of an earlier identical call. Nothing ran this time.',
        },
      ],
      _meta: { 'setu-ts.dev/replayed': true },
    });
    expect(onOther).not.toHaveBeenCalled();
  });

  it('says that a refusal over the byte bound is too large', async () => {
    const refused = new Response('0123456789', { status: 400 });
    expect(await mapResult(refused, tool(), 9, new AbortController().signal)).toEqual(
      toolError('The tool result is too large.'),
    );
  });

  it('stops at the byte bound and cancels the stream', async () => {
    const cancel = vi.fn();
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(new Uint8Array(10));
      },
      cancel,
    });
    expect(await mapResult(new Response(stream), tool(), 9, new AbortController().signal)).toEqual(
      toolError(
        'The call succeeded with status 200, but its result cannot be delivered. Do not repeat it.',
      ),
    );
    expect(cancel).toHaveBeenCalledOnce();
  });
  it('accepts the exact bound and a body with no media type is undeliverable', async () => {
    expect(
      await mapResult(new Response(new Uint8Array([65])), tool(), 1, new AbortController().signal),
    ).toEqual(
      toolError(
        'The call succeeded with status 200, but its result cannot be delivered. Do not repeat it.',
      ),
    );
  });
});

it.each([false, true])(
  'cancels a pending read on abort and contains a rejecting cancel: %s',
  async (rejectCancel) => {
    const controller = new AbortController();
    const cancel = vi.fn(() =>
      rejectCancel ? Promise.reject(new Error('CANCEL SECRET')) : Promise.resolve(),
    );
    const response = new Response(new ReadableStream<Uint8Array>({ cancel }));
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    const pending = mapResult(response, tool(), 1024, controller.signal);
    controller.abort();
    await expect(pending).rejects.toBe(controller.signal.reason);
    expect(cancel).toHaveBeenCalledOnce();
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
    expect(response.body!.locked).toBe(false);
  },
);

it.each([false, true])('refuses a pre-aborted result with a body: %s', async (body) => {
  const controller = new AbortController();
  const cancel = vi.fn();
  const response = new Response(body ? new ReadableStream<Uint8Array>({ cancel }) : null);
  controller.abort();
  await expect(mapResult(response, tool(), 1024, controller.signal)).rejects.toBe(
    controller.signal.reason,
  );
  expect(cancel).toHaveBeenCalledTimes(body ? 1 : 0);
});

it('reads a fast stream fully and removes the abort listener', async () => {
  const controller = new AbortController();
  const cancel = vi.fn();
  const remove = vi.spyOn(controller.signal, 'removeEventListener');
  const response = new Response(
    new ReadableStream<Uint8Array>({
      start(stream) {
        stream.enqueue(new TextEncoder().encode('fast'));
        stream.close();
      },
      cancel,
    }),
    { headers: { 'content-type': 'text/plain' } },
  );
  expect(await mapResult(response, tool(), 1024, controller.signal)).toEqual(success('fast'));
  controller.abort();
  expect(cancel).not.toHaveBeenCalled();
  expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
});
