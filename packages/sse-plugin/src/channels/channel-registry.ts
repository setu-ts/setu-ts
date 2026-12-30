/**
 * Named-channel registry for the SSE hub.
 *
 * Manages `SseChannel` instances (get-or-create, remove from all, clear) and
 * the membership-based broadcast logic. Internal — not exported from `src/index.ts`.
 *
 * @module
 * @since 0.1.0
 */

import type { ISseConnection, SseChannel, SseMessage } from '@setu-ts/common';
import { describeValueKind } from '@setu-ts/common';
import { encodeSseMessage } from '../utils/sse-frame.ts';

/** The refusal for a channel name that is not a non-blank string. It never repeats the name. */
export function channelNameRefusal(name: unknown): string {
  return `sse-plugin: a channel name must be a non-blank string; received ${describeValueKind(name)}.`;
}

/**
 * Requires a channel name that is a non-blank string.
 *
 * @param name - The name a caller passed
 * @returns The name
 * @throws {TypeError} When the name is blank or not a string
 */
export function requireChannelName(name: string): string {
  if (typeof name !== 'string' || name.trim() === '') {
    throw new TypeError(channelNameRefusal(name));
  }
  return name;
}

/** Membership resolver used by registry-backed handles. */
interface IChannelMembership {
  members(): ReadonlySet<ISseConnection> | undefined;
  add(conn: ISseConnection): void;
  remove(conn: ISseConnection): void;
}

/**
 * Forwards a local publish to peers on other replicas.
 *
 * Supplied by a {@linkcode ChannelRegistry} that was given a backplane. A
 * channel built without one publishes purely in-process, which is the behavior
 * every application had before the backplane existed.
 *
 * @param name - The channel the message was published to
 * @param msg - The message, exactly as handed to `publish`
 * @since 0.2.0
 */
export type ChannelPublisher = (name: string, msg: SseMessage) => void;

/**
 * A named broadcast channel — maintains connection membership and publishes
 * messages to every open member, skipping closed ones.
 *
 * @since 0.1.0
 */
export class SseChannelImpl implements SseChannel {
  readonly #membership: IChannelMembership;
  readonly #name: string;
  readonly #publish: ChannelPublisher | undefined;
  readonly #publishClose: ((name: string) => void) | undefined;

  /**
   * @param name - The channel name, needed so a published message can name its
   *   channel on the wire
   * @param publish - Forwards publishes to other replicas. Omit for a channel
   *   that stays in-process.
   * @param membership - Internal registry membership resolver; omitted for a standalone channel
   * @param publishClose - Publishes the channel's close frame to the other
   *   replicas. Omit for a channel that stays in-process; its close then
   *   closes the members of this server only.
   */
  constructor(
    name = '',
    publish?: ChannelPublisher,
    membership?: IChannelMembership,
    publishClose?: (name: string) => void,
  ) {
    this.#name = name;
    this.#publish = publish;
    this.#publishClose = publishClose;
    const members = new Set<ISseConnection>();
    this.#membership = membership ?? {
      members: () => members,
      add: (conn): void => {
        members.add(conn);
      },
      remove: (conn): void => {
        members.delete(conn);
      },
    };
  }

  /** The channel name. */
  get name(): string {
    return this.#name;
  }

  get size(): number {
    return this.#membership.members()?.size ?? 0;
  }

  add(conn: ISseConnection): void {
    this.#membership.add(conn);
  }

  remove(conn: ISseConnection): void {
    this.#membership.remove(conn);
  }

  /**
   * The open members on this server, as a copy.
   *
   * @returns Every member whose {@linkcode ISseConnection.isOpen} is `true`
   * @since 0.15.0
   */
  members(): readonly ISseConnection[] {
    const members = this.#membership.members();
    if (members === undefined) return [];
    return [...members].filter((conn) => conn.isOpen);
  }

  /**
   * Closes the channel: the open members on this server first, then a close
   * frame so the other servers close their own members.
   *
   * @since 0.15.0
   */
  close(): void {
    this.closeLocal();
    this.#publishClose?.(this.#name);
  }

  /**
   * Closes every open member on this server, without publishing a close
   * frame. This is the delivery path for a close frame that ARRIVED from
   * another replica: re-publishing it would echo it around the cluster.
   *
   * @since 0.15.0
   */
  closeLocal(): void {
    // A copy: closing a member removes it from the channel while this runs.
    for (const conn of this.members()) {
      try {
        conn.close();
      } catch {
        // One member whose close throws must not keep the others open.
      }
    }
  }

  /**
   * Publishes a message to every open member of this channel.
   *
   * The message is encoded FIRST; an unencodable message throws `TypeError`
   * and neither the local delivery nor the backplane forward happens.
   *
   * @param msg - The message to broadcast
   * @throws {TypeError} If the message cannot be encoded; nothing is delivered or forwarded
   */
  publish(msg: SseMessage): void {
    // Encode first, so an unencodable message is refused before any delivery —
    // the local delivery path swallows a member's send failure per member, and
    // the backplane path would throw out of the publisher, so neither is a
    // reliable place to surface an invalid message.
    encodeSseMessage(msg);
    this.publishLocal(msg);
    // Published after local delivery so a transport error can never cost local
    // members their message.
    this.#publish?.(this.#name, msg);
  }

  /**
   * Delivers to this replica's own members only, without forwarding to the
   * backplane.
   *
   * This is the delivery path for a message that ARRIVED from another replica:
   * re-publishing it would echo it around the cluster forever. Applications
   * call {@linkcode SseChannelImpl.publish}; only the plugin's backplane
   * subscriber calls this.
   *
   * @param msg - The message to deliver
   * @since 0.2.0
   */
  publishLocal(msg: SseMessage): void {
    const members = this.#membership.members();
    if (members === undefined) return;
    for (const conn of members) {
      if (conn.isOpen) {
        try {
          conn.send(msg);
        } catch {
          // Silently skip a member whose send threw; it will be pruned on next cleanup.
        }
      }
    }
  }
}

/** Backpressure cap: when backlog exceeds this, send becomes a no-op after close. */
export const SSE_MAX_BACKLOG_BYTES: number = 1 * 1024 * 1024; // 1 MiB

/** High-water mark for the ReadableStream (bytes). */
export const SSE_HWM_BYTES: number = 64 * 1024; // 64 KiB

/**
 * Registry mapping channel names to {@linkcode SseChannelImpl} instances.
 *
 * @since 0.1.0
 */
export class ChannelRegistry {
  readonly #channels = new Map<string, { channel: SseChannelImpl; members: Set<ISseConnection> }>();
  #joined = new WeakMap<ISseConnection, Set<string>>();
  readonly #publish: ChannelPublisher | undefined;
  readonly #publishClose: ((name: string) => void) | undefined;

  /**
   * @param publish - Forwards every channel publish to other replicas. Omit for
   *   purely in-process channels, which is the behavior when no backplane
   *   capability is registered.
   * @param publishClose - Publishes a channel's close frame to other replicas.
   *   Omit for purely in-process channels, whose close has nothing to forward.
   */
  constructor(publish?: ChannelPublisher, publishClose?: (name: string) => void) {
    this.#publish = publish;
    this.#publishClose = publishClose;
  }

  /**
   * Returns a handle resolving current membership by name. Empty handles are
   * not retained by the registry and remain usable after reclamation.
   *
   * @param name - Channel name
   * @returns The named channel
   * @since 0.1.0
   */
  get(name: string): SseChannelImpl {
    requireChannelName(name);
    const existing = this.#channels.get(name);
    if (existing !== undefined) return existing.channel;
    const channel = new SseChannelImpl(
      name,
      this.#publish,
      {
        members: () => this.#channels.get(name)?.members,
        add: (conn) => this.#add(name, conn, channel),
        remove: (conn) => this.#remove(name, conn),
      },
      this.#publishClose,
    );
    return channel;
  }

  /**
   * Returns a channel with members, without creating an entry. Empty channels
   * are reclaimed when their last member leaves.
   *
   * @param name - Channel name
   * @returns The channel, or `undefined` when it has no members
   * @since 0.4.0
   */
  peek(name: string): SseChannelImpl | undefined {
    requireChannelName(name);
    return this.#channels.get(name)?.channel;
  }

  /**
   * Delivers a message that arrived from another replica to this replica's
   * local members.
   *
   * A channel is looked up but never CREATED here. A remote message naming a
   * channel nobody on this replica subscribes to has no local audience, and
   * creating one per arriving name would let a cluster-wide namespace grow this
   * replica's channel map without bound.
   *
   * @param name - The channel the message was addressed to
   * @param msg - The decoded message
   * @since 0.2.0
   */
  deliverRemote(name: string, msg: SseMessage): void {
    this.#channels.get(name)?.channel.publishLocal(msg);
  }

  /**
   * Closes a channel's members on this server, without publishing a close
   * frame — the delivery path for a close frame that arrived from another
   * replica. A channel is looked up but never created here, exactly as in
   * {@linkcode ChannelRegistry.deliverRemote}.
   *
   * @param name - The channel the close frame was addressed to
   * @since 0.15.0
   */
  closeLocal(name: string): void {
    this.#channels.get(name)?.channel.closeLocal();
  }

  /**
   * Whether a connection is a member of a channel, without creating the channel.
   *
   * @param name - Channel name
   * @param conn - The connection
   * @returns `true` when it is a member
   * @since 0.15.0
   */
  has(name: string, conn: ISseConnection): boolean {
    return this.#channels.get(name)?.members.has(conn) === true;
  }

  /** Total number of channels with members. */
  get size(): number {
    return this.#channels.size;
  }

  /**
   * Removes a connection from every channel's membership.
   *
   * @param conn - The connection to remove
   * @since 0.1.0
   */
  removeFromAll(conn: ISseConnection): void {
    const names = this.#joined.get(conn);
    if (names === undefined) return;
    for (const name of names) this.#remove(name, conn);
  }

  /** Clears all channels. */
  clear(): void {
    this.#channels.clear();
    this.#joined = new WeakMap();
  }

  #add(name: string, conn: ISseConnection, channel: SseChannelImpl): void {
    // Its close already ran, so nothing would ever take it out again.
    if (!conn.isOpen) return;
    let entry = this.#channels.get(name);
    if (entry === undefined) {
      entry = { channel, members: new Set() };
      this.#channels.set(name, entry);
    }
    entry.members.add(conn);
    let names = this.#joined.get(conn);
    if (names === undefined) {
      names = new Set();
      this.#joined.set(conn, names);
    }
    names.add(name);
  }

  #remove(name: string, conn: ISseConnection): void {
    const entry = this.#channels.get(name);
    if (entry === undefined) return;
    entry.members.delete(conn);
    if (entry.members.size === 0) this.#channels.delete(name);
    const names = this.#joined.get(conn);
    if (names === undefined) return;
    names.delete(name);
    if (names.size === 0) this.#joined.delete(conn);
  }
}
