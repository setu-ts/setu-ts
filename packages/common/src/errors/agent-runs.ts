/** Value-free errors shared by run services and stores. @module */
import { withHttpStatusHint } from './status-hint.ts';

/** Missing or inaccessible run; deliberately indistinguishable. @since 0.12.0 */
export class AgentRunNotFoundError extends Error {
  /** Stable error class name. */
  override readonly name = 'AgentRunNotFoundError';
  constructor() {
    super('Agent run not found.');
    withHttpStatusHint(this, { status: 404, title: 'Not Found', detail: 'Agent run not found.' });
  }
}
/**
 * A run refuses an action: 409 for its current state, 413 for input over the
 * bound, 400 for input that is not a list of model messages, and 400 with
 * `'list'` for list options that are not valid. @since 0.12.0
 */
export class AgentRunStateError extends Error {
  /** Stable error class name. */
  override readonly name = 'AgentRunStateError';
  constructor(status: 400 | 409 | 413 = 409, kind?: 'list') {
    const text =
      kind === 'list'
        ? 'The list options are not valid: status, principalId, limit (1 to 100) or cursor.'
        : status === 400
          ? 'The agent run input is not valid. Send a non-empty array of model messages, such as convertToModelMessages() returns.'
          : 'The agent run cannot accept this action.';
    super(text);
    withHttpStatusHint(this, {
      status,
      title: status === 400 ? 'Bad Request' : status === 413 ? 'Content Too Large' : 'Conflict',
      detail: text,
    });
  }
}
/**
 * A decision is refused: 409 when the approval is decided, past its deadline or
 * not one of the run's, 403 when the caller may not decide, 400 for a decision
 * that is not well formed. The text says which. @since 0.12.0
 */
export class AgentRunApprovalError extends Error {
  /** Stable error class name. */
  override readonly name = 'AgentRunApprovalError';
  constructor(status: 400 | 403 | 409 = 409, reason?: 'decided' | 'expired' | 'unknown') {
    const text =
      status === 400
        ? 'A decision needs approved as true or false, and an optional reason as text of at most 1024 characters.'
        : status === 409 && reason === 'decided'
          ? 'The approval was already decided.'
          : status === 409 && reason === 'expired'
            ? 'The deadline of the approval has passed.'
            : status === 409 && reason === 'unknown'
              ? 'This run has no such approval.'
              : 'The approval cannot accept this decision.';
    super(text);
    withHttpStatusHint(this, {
      status,
      title: status === 400 ? 'Bad Request' : status === 403 ? 'Forbidden' : 'Conflict',
      detail: text,
    });
  }
}
/** Definition configuration error, never served verbatim. @since 0.12.0 */
export class AgentRunDefinitionError extends Error {
  /** Stable error class name. */
  override readonly name = 'AgentRunDefinitionError';
  constructor(message = 'Invalid agent run definition.') {
    super(message);
  }
}
/** Internal fencing failure; the holder must stop immediately. @since 0.12.0 */
export class AgentRunLeaseLostError extends Error {
  /** Stable error class name. */
  override readonly name = 'AgentRunLeaseLostError';
  constructor() {
    super('Agent run lease lost.');
  }
}
/** Store capability or availability failure with a masked 503 hint. @since 0.12.0 */
export class AgentRunStoreUnavailableError extends Error {
  /** Stable error class name. */
  override readonly name = 'AgentRunStoreUnavailableError';
  /** Value-free code naming why the store refused, e.g. `conditional-writes-unsupported`. */
  readonly reason: string;
  constructor(reason: string, options?: ErrorOptions) {
    super('Agent run store unavailable.', options);
    this.reason = reason;
    withHttpStatusHint(this, {
      status: 503,
      title: 'Service Unavailable',
      detail: 'The agent run store is unavailable.',
    });
  }
}
