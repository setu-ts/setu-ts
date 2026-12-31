import type { IWebSocketConnection, RealtimeFrame } from '@setu-ts/common';

interface RoomClose {
  readonly code?: number;
  readonly reason?: string;
}

/**
 * Writes the close arguments for the other servers. A code that is not a whole
 * number becomes `1000`, as it does where a connection of this server closes.
 */
export function encodeRoomClose(code?: number, reason?: string): string {
  return JSON.stringify({
    code: code === undefined || Number.isInteger(code) ? code : 1000,
    reason,
  });
}

/** Reads the close arguments from a text frame. */
export function decodeRoomClose(frame: RealtimeFrame): RoomClose | undefined {
  if (frame.binary === true) return undefined;
  try {
    const value: unknown = JSON.parse(frame.data);
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
    const { code, reason } = value as Record<string, unknown>;
    if (code !== undefined && (typeof code !== 'number' || !Number.isInteger(code))) {
      return undefined;
    }
    if (reason !== undefined && typeof reason !== 'string') return undefined;
    return {
      ...(code === undefined ? {} : { code }),
      ...(reason === undefined ? {} : { reason }),
    };
  } catch {
    return undefined;
  }
}

/** Closes one member and lets its close handler remove it from the room. */
export function closeRoomMember(conn: IWebSocketConnection, code?: number, reason?: string): void {
  try {
    conn.close(code, reason);
  } catch {
    // One failed close must leave the remaining members reachable.
  }
}
