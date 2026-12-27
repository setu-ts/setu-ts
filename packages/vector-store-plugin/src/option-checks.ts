/**
 * The option readers of this package. Internal: not exported from the
 * package barrel.
 *
 * @module
 */
import { optionChecks } from '@setu-ts/common';

/** Reads the plugin's options. */
export const pluginChecks: ReturnType<typeof optionChecks> = optionChecks('VectorStorePlugin');
/** Reads the options of the memory adapter. */
export const memoryChecks: ReturnType<typeof optionChecks> = optionChecks('MemoryVectorStore');
/** Reads the options of the pgvector adapter. */
export const pgVectorChecks: ReturnType<typeof optionChecks> = optionChecks('PgVectorStore');
/** Reads the options of the Qdrant adapter. */
export const qdrantChecks: ReturnType<typeof optionChecks> = optionChecks('QdrantVectorStore');
