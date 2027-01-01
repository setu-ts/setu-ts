import { describe, it, expect } from 'vitest';
import { jsonSchema } from 'ai';
import { definition } from '../fixtures/harness.ts';
import { defineAgentRun } from '../../src/index.ts';
describe('defineAgentRun', () => {
  it.each([0, -1, 1.5, NaN, Infinity])('rejects toolAttempts %s', (toolAttempts) => {
    expect(() => definition({ timeouts: { toolMs: 10, toolAttempts } })).toThrow();
  });
  it('freezes snapshots and supplies a step bound', () => {
    const d = definition({ compatibleVersions: ['0'], timeouts: { modelMs: 10, toolMs: 20 } });
    expect(d.maxSteps).toBe(20);
    expect(Object.isFrozen(d)).toBe(true);
    expect(Object.isFrozen(d.timeouts)).toBe(true);
    expect(Object.isFrozen(d.compatibleVersions)).toBe(true);
  });
  it('refuses hostile or dead configurations', () => {
    for (const value of [NaN, Infinity, -1, 0, 1.5, 1001])
      expect(() => definition({ maxSteps: value })).toThrow();
    for (const input of [
      { name: '' },
      { version: '' },
      { maxOutputTokens: 0 },
      { compatibleVersions: [''] },
      { system: 42 },
      { toolsContext: false },
      { timeouts: { modelMs: -1 } },
      { approval: { tools: { missing: true } } },
      { approval: { timeoutMs: Infinity, tools: {} } },
      { tools: { broken: {} } },
    ])
      expect(() => defineAgentRun({ ...definition(), ...input } as never)).toThrow();
    expect(() => defineAgentRun(null as never)).toThrow();
  });
  it.each([
    [null, 'null'],
    ['yes', 'a string'],
    [1, 'a number'],
    [{}, 'an object'],
  ] as const)('rejects needsApproval %s with its kind in the message', (needsApproval, kind) => {
    expect(() =>
      definition({
        tools: {
          act: {
            inputSchema: jsonSchema({}),
            execute: () => null,
            needsApproval,
          } as never,
        },
      }),
    ).toThrow(
      `agent-runs-plugin: 'tools.act.needsApproval' must be a boolean or a function; received ${kind}.`,
    );
  });
  it('keeps a needsApproval getter and binds a method to its class instance', () => {
    class GetterTool {
      inputSchema = jsonSchema({});
      get needsApproval(): boolean {
        return true;
      }
      execute = (): Promise<null> => Promise.resolve(null);
    }
    class MethodTool {
      inputSchema = jsonSchema({});
      flag = true;
      needsApproval(): boolean {
        return this.flag;
      }
      execute(): Promise<null> {
        return Promise.resolve(null);
      }
    }
    const getter = definition({ tools: { act: new GetterTool() as never } });
    expect(getter.tools?.act?.needsApproval).toBe(true);
    const method = definition({ tools: { act: new MethodTool() as never } });
    const decision = method.tools?.act?.needsApproval;
    expect(typeof decision).toBe('function');
    if (typeof decision === 'function')
      expect(decision({}, { toolCallId: 'c', messages: [], context: undefined } as never)).toBe(
        true,
      );
  });
  it('keeps a frozen copy of transactionalTools and treats an empty list as none', () => {
    const tools = { act: { inputSchema: jsonSchema({}), execute: () => null } };
    const d = definition({ tools, transactionalTools: ['act'] });
    expect(d.transactionalTools).toEqual(['act']);
    expect(Object.isFrozen(d.transactionalTools)).toBe(true);
    expect(definition({ tools, transactionalTools: [] }).transactionalTools).toBeUndefined();
  });
  it('refuses transactionalTools that are not own, unique tool names', () => {
    const tools = { act: { inputSchema: jsonSchema({}), execute: () => null } };
    expect(() => definition({ tools, transactionalTools: ['missing'] })).toThrow(
      `agent-runs-plugin: 'transactionalTools' names tool 'missing' that 'tools' does not define.`,
    );
    expect(() => definition({ transactionalTools: ['act'] })).toThrow("'transactionalTools'");
    expect(() => definition({ tools, transactionalTools: ['act', 'act'] })).toThrow(
      `agent-runs-plugin: 'transactionalTools' lists 'act' more than once.`,
    );
    expect(() => definition({ tools, transactionalTools: [42] as never })).toThrow(
      "'transactionalTools[0]' must be a non-empty string",
    );
    expect(() => definition({ tools, transactionalTools: [''] })).toThrow(
      "'transactionalTools[0]' must be a non-empty string",
    );
    expect(() => definition({ tools, transactionalTools: 'act' as never })).toThrow(
      "'transactionalTools'",
    );
  });
  it('omits an undefined needsApproval from the frozen copy', () => {
    const d = definition({
      tools: { act: { inputSchema: jsonSchema({}), execute: () => null } },
    });
    expect(Object.hasOwn(d.tools?.act ?? {}, 'needsApproval')).toBe(false);
  });
});
