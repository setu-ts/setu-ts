import type { IRequest, IResponse, WebSocketEventSink } from '@setu-ts/common';
import { isPromiseLike, upgradeIntentOf } from '@setu-ts/common';
import { ABNORMAL_CLOSURE } from './web-socket-transport.ts';

/** Settles a failed handshake without letting a callback change the refusal. */
export function refuseWebSocket(sink: WebSocketEventSink, reason: string): void {
  try {
    sink.onClose({ code: ABNORMAL_CLOSURE, reason });
  } catch {
    // The handshake has already failed.
  }
}

/** Tracks the transition from handshake to socket events. */
export function trackWebSocketUpgrade(sink: WebSocketEventSink): {
  readonly events: WebSocketEventSink;
  refuse(reason: string): boolean;
} {
  let state: 'pending' | 'open' | 'closed' = 'pending';
  const events: WebSocketEventSink = {
    onOpen(transport): void {
      if (state !== 'pending') return;
      state = 'open';
      sink.onOpen(transport);
    },
    onClose(event): void {
      if (state === 'closed') return;
      state = 'closed';
      sink.onClose(event);
    },
    onMessage(data): void {
      if (state === 'open') sink.onMessage(data);
    },
    ...(sink.onPong === undefined
      ? {}
      : {
          onPong(): void {
            if (state === 'open') sink.onPong?.();
          },
        }),
    onError(error): void {
      if (state !== 'closed') sink.onError(error);
    },
  };

  if ('maxMessageBytes' in sink) {
    Object.defineProperty(events, 'maxMessageBytes', { get: () => sink.maxMessageBytes });
  }

  return {
    events,
    refuse(reason): boolean {
      if (state !== 'pending') return false;
      refuseWebSocket(events, reason);
      return true;
    },
  };
}

function failUpgradeRequest(request: IRequest, error: unknown): never {
  const intent = upgradeIntentOf(request);
  if (intent !== undefined) refuseWebSocket(intent.sink, 'Handshake failed');
  throw error;
}

/** Releases an upgrade intent if its framework handler fails. */
export function finishUpgradeRequest<T>(
  request: IRequest,
  handler: (request: IRequest) => IResponse | Promise<IResponse>,
  finish: (response: IResponse) => T | Promise<T>,
): T | Promise<T> {
  let response: IResponse;
  try {
    const pending = handler(request);
    if (isPromiseLike(pending)) {
      return Promise.resolve(pending).then(finish, (error: unknown) =>
        failUpgradeRequest(request, error),
      );
    }
    response = pending;
  } catch (error) {
    return failUpgradeRequest(request, error);
  }
  return finish(response);
}
