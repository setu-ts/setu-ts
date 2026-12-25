/**
 * Worker A: the chat application, and the owner of the hub Durable Object
 * class that Worker B and the front Worker bind by `script_name`.
 *
 * @module
 */
import { DurableObject } from 'cloudflare:workers';
import { RealtimeBackplaneObjectCore } from '@setu-ts/cloudflare-plugin';
import type { IDurableObjectState, IDurableObjectWebSocket } from '@setu-ts/cloudflare-plugin';

export { default } from '../app.ts';

/** The topic's hub, with fixture-only routes that count its sockets and drop them. */
export class RealtimeHub extends DurableObject {
  readonly #core: RealtimeBackplaneObjectCore;

  constructor(ctx: unknown, env: unknown) {
    super(ctx, env);
    this.#core = new RealtimeBackplaneObjectCore(ctx as IDurableObjectState);
  }

  fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === '/count') {
      return Promise.resolve(new Response(String(this.ctx.getWebSockets().length)));
    }
    if (path === '/drop') {
      const sockets = this.ctx.getWebSockets() as { close(code: number): void }[];
      for (const socket of sockets) socket.close(1012);
      return Promise.resolve(new Response(String(sockets.length)));
    }
    return this.#core.fetch(request);
  }

  webSocketMessage(ws: IDurableObjectWebSocket, message: string | ArrayBuffer): void {
    this.#core.webSocketMessage(ws, message);
  }

  webSocketClose(ws: IDurableObjectWebSocket, code: number, reason: string): void {
    this.#core.webSocketClose(ws, code, reason);
  }

  webSocketError(ws: IDurableObjectWebSocket): void {
    this.#core.webSocketError(ws);
  }
}
