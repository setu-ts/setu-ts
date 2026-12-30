import { describe, expect, it } from 'vitest';
import { CloudflareRemoteHandlerError } from '../../../src/errors.ts';
import { encodeReplyEnvelope } from '../../../src/messaging/message-envelope.ts';
import { createRequestCorrelation } from '../../../src/messaging/request-correlation.ts';

describe('request reply correlation', () => {
  it('resolves only for a matching reply frame', async () => {
    const correlation = createRequestCorrelation<number>('corr-1');

    correlation.onReply('not json');
    correlation.onReply('{"kind":"other"}');
    correlation.onReply(JSON.stringify(encodeReplyEnvelope('corr-2', { ok: true, payload: 8 })));
    correlation.onReply(JSON.stringify(encodeReplyEnvelope('corr-1', { ok: true, payload: 3 })));
    correlation.onReply(JSON.stringify(encodeReplyEnvelope('corr-1', { ok: true, payload: 4 })));

    expect(await correlation.reply).toBe(3);
  });

  it('rejects with a remote-handler error when a matching responder fails', async () => {
    const correlation = createRequestCorrelation('corr-1');
    correlation.onReply(
      JSON.stringify(encodeReplyEnvelope('corr-1', { ok: false, error: 'bad input' })),
    );
    await expect(correlation.reply).rejects.toThrow(CloudflareRemoteHandlerError);
    await expect(correlation.reply).rejects.toThrow('bad input');
  });

  it('uses the fallback message when a failed reply has no error text', async () => {
    const correlation = createRequestCorrelation('corr-1');
    correlation.onReply('{"v":1,"kind":"rpc-reply","correlationId":"corr-1","ok":false}');
    await expect(correlation.reply).rejects.toThrow('unknown error');
  });

  it('keeps the failure when a reply arrives after cancellation', async () => {
    const correlation = createRequestCorrelation('corr-1');
    const dropped = new Error('inbox closed');
    correlation.reject(dropped);
    correlation.onReply(JSON.stringify(encodeReplyEnvelope('corr-1', { ok: true, payload: 3 })));
    await expect(correlation.reply).rejects.toBe(dropped);
  });
});
