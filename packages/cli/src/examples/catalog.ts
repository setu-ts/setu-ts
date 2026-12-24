/** Examples that can run outside the repository on Node. */
export const EXAMPLES = [
  'minimal',
  'rest-api',
  'mcp-tools',
  'semantic-search',
  'durable-agent',
  'data-retention',
  'accounts',
  'background-jobs',
  'webhooks',
  'teams',
  'teams-class-based',
  'rest-api-decorators',
  'cqrs-decorators',
  'accounts-decorators',
  'background-jobs-decorators',
  'mcp-tools-decorators',
  'webhooks-decorators',
  'microservices-decorators',
  'database',
  'di-decorators',
  'cqrs',
  'multi-tenant',
  'static-site',
  'worker-pool',
  'graphql-demo',
  'grpc',
  'microservices',
  'realtime',
] as const;

/** One offered example directory. */
export type ExampleName = (typeof EXAMPLES)[number];

/**
 * Examples that read a `.env` at start and ship their development values in
 * `.env.example`: a downloaded copy needs the file copied into place before
 * `npm start`.
 */
export const EXAMPLES_NEEDING_ENV: ReadonlySet<ExampleName> = new Set([
  'teams',
  'teams-class-based',
  'webhooks',
  'webhooks-decorators',
]);

/**
 * Examples that are console demos: `npm start` runs them, prints and exits,
 * where every other example serves until stopped.
 */
export const CONSOLE_DEMO_EXAMPLES: ReadonlySet<ExampleName> = new Set([
  'cqrs',
  'cqrs-decorators',
  'microservices',
  'microservices-decorators',
]);

/** Repository-dependent examples and the supported way to start instead. */
export const EXCLUDED_EXAMPLES: Readonly<Record<string, string>> = {
  'ai-chat':
    'proves in-repository AI recipes against the new quota surface; use --template rest and follow the AI guide, or run it in the repository',
  'full-stack': 'uses repository scripts and package source; use --template full-stack',
  'compiled-binary':
    'uses repository build scripts; use --template rest or run it in the repository',
  cloudflare:
    'uses repository smoke/build scripts; use --runtime cloudflare-workers or run it in the repository',
  'realtime-clients':
    'imports repository SDK source and scripts; use --template rest or run it in the repository',
  'realtime-clients-decorators':
    'imports repository SDK source and scripts; use --template rest or run it in the repository',
  'plugin-development':
    'uses the repository test configuration; use --template rest or run it in the repository',
  'grpc-workspace':
    'is a multi-member workspace the CLI generates; use --workspace, then generate app billing --template microservice --rpc grpc for the member the others call',
};

/** Selects the nearest built-in template for download-failure guidance. */
export function exampleTemplate(example: ExampleName): string {
  return example === 'microservices' || example === 'microservices-decorators'
    ? 'microservice'
    : 'rest';
}
