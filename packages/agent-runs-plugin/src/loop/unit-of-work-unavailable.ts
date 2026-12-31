import { AgentRunDefinitionError } from '@setu-ts/common';

/**
 * Reading `call.unitOfWork` for a tool that does not run in a transaction.
 * @internal
 */
export class UnitOfWorkUnavailableError extends AgentRunDefinitionError {
  /**
   * @param toolName - The tool whose call has no transaction scope
   * @param definitionName - The definition that does not name the tool
   */
  constructor(toolName: string, definitionName: string) {
    super(
      `agent-runs-plugin: tool '${toolName}' has no transaction. Add '${toolName}' to 'transactionalTools' of definition '${definitionName}' to use 'call.unitOfWork'.`,
    );
    // The base declares `name` as its own literal type, so set this class's
    // name on the instance instead of declaring a narrower property.
    Object.defineProperty(this, 'name', { value: 'UnitOfWorkUnavailableError' });
  }
}
