import type { IR2Bucket } from '../../../../src/index.ts';
import { R2Storage } from '../../../../src/storage/r2-storage.ts';

export default {
  async fetch(request: Request, env: { BUCKET: IR2Bucket }): Promise<Response> {
    const key = new URL(request.url).pathname.slice(1);
    const storage = new R2Storage(env.BUCKET, { prefix: 'stream-length/' });
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('abc'));
        controller.enqueue(encoder.encode('def'));
        controller.close();
      },
    });
    try {
      await storage.putStream(key, body, { contentLength: Number(key) });
    } catch {
      return Response.json({ stored: await storage.exists(key) }, { status: 400 });
    }
    const stored = await storage.get(key);
    if (stored === null) return new Response(null, { status: 404 });
    const copy = new ArrayBuffer(stored.byteLength);
    new Uint8Array(copy).set(stored);
    return new Response(copy);
  },
};
