/**
 * The project-local modules `setu add agent-runs` writes: one example run
 * definition, and the Drizzle tables the runs are stored in on PostgreSQL.
 *
 * The definition is kept out of `setu.config.ts` for the reason
 * `templates/vector-store-module.ts` gives: a definition imports the
 * application's model provider, and `setu check` reads only a configuration
 * whose imports are framework packages and relative files.
 *
 * @module
 */

import type { GeneratedFile } from '../utils/file-writer.ts';
import type { TargetRuntime } from '../constants.ts';

/** The definition module's path, relative to the project root. */
export const AGENT_RUNS_MODULE_PATH = 'src/agent-runs.ts';

/** The definition module's exported factory, called once in the plugin's registration. */
export const AGENT_RUNS_FACTORY = 'agentRuns';

/** The tables module's path, relative to the project root. */
export const AGENT_RUN_TABLES_PATH = 'src/database/agent-run-tables.ts';

/** The tables module's exported map, by entity name. */
export const AGENT_RUN_TABLES = 'AGENT_RUN_TABLES';

/** The line that makes the tables part of the Drizzle schema. */
export const AGENT_RUN_TABLES_EXPORT = "export * from './agent-run-tables.ts';";

/**
 * The example definition's file.
 *
 * @param runtime - The project's runtime; a Worker has no timer for the sweep
 * @returns The generated `src/agent-runs.ts`
 */
export function agentRunsModuleFile(runtime: TargetRuntime): GeneratedFile {
  const sweep =
    runtime === 'cloudflare-workers'
      ? `    // A Worker has no timer: call \`sweep()\` from a Cron Trigger.
    sweepIntervalMs: 0,
`
      : '';
  return {
    path: AGENT_RUNS_MODULE_PATH,
    contents: `/**
 * The runs this application can start.
 *
 * Kept out of setu.config.ts so that file keeps only framework and relative
 * imports, which \`setu check\` can read. Import your model provider here.
 */
import { defineAgentRun } from '@setu-ts/agent-runs-plugin';
import type { AgentRunsPluginOptions } from '@setu-ts/agent-runs-plugin';
import { createDatabaseAgentRunStore } from '@setu-ts/database-plugin';

/** An example. Rename it, and give it your model, prompt and tools. */
const assistant = defineAgentRun({
  name: 'assistant',
  version: '1',
  model: () => {
    throw new Error('Choose a model for the assistant run in src/agent-runs.ts.');
  },
  maxOutputTokens: 1024,
});

/**
 * Builds the options of AgentRunsPlugin. DatabasePlugin must be registered first.
 *
 * @returns The store and the run definitions
 */
export function ${AGENT_RUNS_FACTORY}(): AgentRunsPluginOptions {
  return {
    store: createDatabaseAgentRunStore(),
    definitions: [assistant],
${sweep}  };
}
`,
  };
}

/**
 * The four tables agent runs are stored in, for Drizzle on PostgreSQL. They
 * match the DDL in the agent-runs-plugin README.
 *
 * @returns The generated `src/database/agent-run-tables.ts`
 */
export function agentRunTablesFile(): GeneratedFile {
  return { path: AGENT_RUN_TABLES_PATH, contents: TABLES };
}

const TABLES = `/**
 * The tables durable agent runs are stored in.
 *
 * Pass ${AGENT_RUN_TABLES} to DatabasePlugin's \`drizzleTables\`, beside your own tables.
 */
import { bigint, boolean, index, integer, jsonb, pgTable, text } from 'drizzle-orm/pg-core';

const num = (name: string) => bigint(name, { mode: 'number' });

/** One row per run. */
export const agentRuns = pgTable(
  'agent_runs',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    principalId: text('principal_id'),
    definition: text('definition').notNull(),
    version: text('version').notNull(),
    status: text('status').notNull(),
    input: jsonb('input').notNull(),
    leaseOwner: text('lease_owner').notNull(),
    leaseVersion: num('lease_version').notNull(),
    leaseUntil: num('lease_until').notNull(),
    entryCount: integer('entry_count').notNull(),
    approvalIds: jsonb('approval_ids').notNull(),
    chunkCount: integer('chunk_count').notNull(),
    stepChunkStart: integer('step_chunk_start').notNull(),
    toolTimeoutKey: text('tool_timeout_key').notNull(),
    toolTimeouts: integer('tool_timeouts').notNull(),
    crashes: integer('crashes').notNull(),
    cancelRequested: boolean('cancel_requested').notNull(),
    error: text('error'),
    createdAt: num('created_at').notNull(),
    updatedAt: num('updated_at').notNull(),
  },
  (table) => [
    index('agent_runs_status').on(table.status, table.leaseUntil, table.updatedAt),
    index('agent_runs_tenant_created').on(table.tenantId, table.createdAt, table.id),
  ],
);

/** The model and tool messages of a run. */
export const agentRunEntries = pgTable(
  'agent_run_entries',
  {
    id: text('id').primaryKey(),
    runId: text('run_id').notNull(),
    tenantId: text('tenant_id').notNull(),
    seq: integer('seq').notNull(),
    kind: text('kind').notNull(),
    messages: jsonb('messages').notNull(),
    finishReason: text('finish_reason'),
    usage: jsonb('usage'),
    toolCallId: text('tool_call_id'),
    stepChunkStart: integer('step_chunk_start'),
    leaseVersion: num('lease_version').notNull(),
  },
  (table) => [index('agent_run_entries_run').on(table.runId, table.seq)],
);

/** The stream a browser can resume. */
export const agentRunChunks = pgTable(
  'agent_run_chunks',
  {
    id: text('id').primaryKey(),
    runId: text('run_id').notNull(),
    tenantId: text('tenant_id').notNull(),
    seq: integer('seq').notNull(),
    chunks: jsonb('chunks').notNull(),
    leaseVersion: num('lease_version').notNull(),
  },
  (table) => [index('agent_run_chunks_run').on(table.runId, table.seq)],
);

/** The tool calls that wait for a person. */
export const agentRunApprovals = pgTable(
  'agent_run_approvals',
  {
    id: text('id').primaryKey(),
    runId: text('run_id').notNull(),
    tenantId: text('tenant_id').notNull(),
    seq: integer('seq').notNull(),
    toolCallId: text('tool_call_id').notNull(),
    toolName: text('tool_name').notNull(),
    input: jsonb('input'),
    status: text('status').notNull(),
    deadline: num('deadline').notNull(),
    decidedBy: text('decided_by'),
    decidedAt: num('decided_at'),
    reason: text('reason'),
    leaseVersion: num('lease_version').notNull(),
  },
  (table) => [
    index('agent_run_approvals_status').on(table.status, table.deadline),
    index('agent_run_approvals_run').on(table.runId, table.seq),
    index('agent_run_approvals_tenant_pending').on(
      table.tenantId,
      table.status,
      table.deadline,
      table.id,
    ),
  ],
);

/** Entity name to table, as the run store asks for them. */
export const ${AGENT_RUN_TABLES} = {
  AgentRun: agentRuns,
  AgentRunEntry: agentRunEntries,
  AgentRunChunks: agentRunChunks,
  AgentRunApproval: agentRunApprovals,
};
`;
