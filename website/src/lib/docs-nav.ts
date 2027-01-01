/**
 * Information architecture for the docs section, one entry per rendered guide.
 *
 * Slugs are the `docs/<name>.md` file names (the glob loader's ids). Display titles are
 * fixed here so the sidebar is stable even where a guide's H1 is long; the page itself
 * still renders the guide's own H1 from the canonical file.
 */

export interface DocsNavItem {
  slug: string;
  label: string;
}

export interface DocsNavGroup {
  label: string;
  items: DocsNavItem[];
}

export const DOCS_NAV: DocsNavGroup[] = [
  {
    label: 'Getting started',
    items: [
      { slug: 'getting-started', label: 'Installation & first app' },
      { slug: 'tutorial', label: 'Build your first app' },
    ],
  },
  {
    label: 'Core concepts',
    items: [
      { slug: 'plugin-architecture', label: 'Plugin architecture' },
      { slug: 'programmatic-api', label: 'Programmatic API' },
      { slug: 'decorators', label: 'Decorators' },
      { slug: 'mvc', label: 'MVC pattern' },
      { slug: 'pages', label: 'Pages and actions' },
    ],
  },
  {
    label: 'Tooling',
    items: [
      { slug: 'cli', label: 'CLI — setu' },
      { slug: 'cli-scaffolding', label: 'CLI: scaffolding' },
      { slug: 'cli-generate', label: 'CLI: generating code' },
      { slug: 'cli-add', label: 'CLI: adding packages' },
      { slug: 'cli-workspaces', label: 'CLI: workspaces' },
      { slug: 'cli-check', label: 'CLI: wiring check' },
      { slug: 'cli-build', label: 'CLI: builds and clients' },
      { slug: 'cli-agents', label: 'CLI: agent briefs' },
      { slug: 'react-router-dev', label: 'React Router dev mode' },
    ],
  },
  {
    label: 'Plugin reference',
    items: [
      { slug: 'plugins', label: 'Plugin catalog' },
      { slug: 'custom-plugins', label: 'Custom plugins' },
      { slug: 'health-indicators', label: 'Health indicators' },
      { slug: 'problem-types', label: 'Database problem types' },
      { slug: 'database-transactions', label: 'Database: transactions' },
      { slug: 'database-backends', label: 'Database: backends' },
      { slug: 'database-errors-health', label: 'Database: errors and health' },
      { slug: 'database-stores', label: 'Database: stores for other plugins' },
      { slug: 'messaging-brokers', label: 'Messaging: brokers' },
      { slug: 'messaging-reliability', label: 'Messaging: outbox and inbox' },
      { slug: 'auth-sign-in', label: 'Auth: signing users in' },
      { slug: 'auth-tokens', label: 'Auth: tokens and resource servers' },
      { slug: 'auth-limits-events', label: 'Auth: limits and events' },
      { slug: 'team-management', label: 'Auth: teams and invitations' },
      { slug: 'mcp', label: 'Tools for AI agents (MCP)' },
      { slug: 'ai', label: 'AI calls and budgets' },
      { slug: 'durable-runs', label: 'Durable agent runs' },
      { slug: 'retrieval', label: 'Retrieval (vector search)' },
    ],
  },
  {
    label: 'Migrating',
    items: [
      { slug: 'migration-nestjs', label: 'From NestJS' },
      { slug: 'migration-fastify', label: 'From Fastify' },
      { slug: 'upgrading', label: 'Upgrading Setu-TS' },
      { slug: 'versioning', label: 'Versioning policy' },
      { slug: 'known-issues', label: 'Known issues' },
    ],
  },
  {
    label: 'Deploying',
    items: [
      { slug: 'runtime-deployment', label: 'Runtime deployment' },
      { slug: 'deployment', label: 'Docker & Kubernetes' },
      { slug: 'serverless', label: 'Lambda & Azure Functions' },
      { slug: 'telemetry-collector-fanout', label: 'Telemetry fan-out' },
      { slug: 'messaging-emulators', label: 'Messaging emulators' },
    ],
  },
];

/** Docs that must exist for the nav to be honest — validated by the docs page. */
export const NAV_SLUGS: ReadonlySet<string> = new Set(
  DOCS_NAV.flatMap((group) => group.items.map((item) => item.slug)),
);

/**
 * One plain sentence per rendered docs page, used as the entry description in
 * `llms.txt` (`website/scripts/llms.mjs`). Keys are the rendered slugs; the hub
 * (`docs/README.md`, rendered at `/docs/`) is keyed `readme`. The build fails when a
 * rendered page has no entry and when an entry names a page that is not rendered.
 *
 * @since 0.14.0
 */
export const DOCS_DESCRIPTIONS: Readonly<Record<string, string>> = {
  'cli-scaffolding':
    'Scaffolding a project with setu new: templates, runtimes, brokers, interactive prompts and the devtool.',
  'cli-generate':
    'setu generate: controllers, services, modules, jobs and realtime routes generated already wired.',
  'cli-add':
    'setu add: installing a Setu-TS package, choosing its backend, and what the command writes.',
  'cli-workspaces':
    'Monorepo workspaces: members, adoption, images, and building, testing and deploying every member.',
  'cli-check':
    'setu check and setu sync: the wiring check, its findings, and the files the CLI owns.',
  'cli-build':
    'setu build, the typed API client, generated route names, encrypted credentials and plugin-contributed commands.',
  'cli-agents':
    'setu agents: writing and checking the AGENTS.md brief a project gives coding agents.',
  'database-transactions':
    'Database transactions: isolation levels per backend, optimistic locking, nesting, data-change hooks and write stamps.',
  'database-backends':
    'The MongoDB, Cosmos DB and Bigtable backends, filtering, the memory adapter and DynamoDB pre-reads.',
  'database-errors-health':
    'What a refused write or query returns to the client, bounding a database call, health, readiness and migrations.',
  'database-stores':
    'Stores the database plugin provides to other plugins: tenancy, outbox, inbox, notifications, RBAC, and field encryption.',
  'messaging-brokers':
    "Each messaging broker's options and behaviour, fan-out, batch consumption, request-reply and custom brokers.",
  'messaging-reliability':
    'Versioned integration events, the transactional outbox, the consumer inbox and process managers.',
  'auth-sign-in':
    'Signing users in: sessions and outside providers, SAML, TOTP, passkeys, password reset and email verification.',
  'auth-tokens':
    'Tokens from an identity provider, resource-server checks, refresh tokens, and signed values and links.',
  'auth-limits-events':
    'Rate limiting, weighted quotas, authorization diagnostics, guards in OpenAPI and authentication events.',
  'team-management':
    'Team management as application code: members, invitations and custom roles over scoped RBAC, with the escalation check, owner rules and single-use invitation tokens.',
  readme: 'The documentation hub: where to start, the core concepts, and a link to every guide.',
  tutorial: 'Build a shared bookmark list on Node with SQLite, sign-in, and signed-in tests.',
  'getting-started':
    'From an empty directory to a running, tested application, then the plugins most applications add.',
  'plugin-architecture':
    'How the kernel provides the router, middleware pipeline, service registry and lifecycle, and every capability above it is a plugin.',
  'programmatic-api': 'Building an application entirely through code, without decorators.',
  decorators:
    'Optional decorators for a decorator-based experience; every capability stays reachable programmatically.',
  mvc: 'Server-rendered HTML as a capability: views are components named by reference, with no view resolver or views directory.',
  pages:
    'Full-stack pages: loaders read and actions write through the same request-bound module service, served by the kernel.',
  cli: 'The setu CLI: scaffolding projects, generating code that is already wired, and monorepo workspaces.',
  'react-router-dev':
    'Hot-reload development mode for full-stack projects built on the React Router plugin.',
  plugins: 'Every published plugin and package, organized by tier and capability.',
  'custom-plugins': 'How to build a custom plugin over the kernel contracts.',
  'health-indicators':
    'Every health indicator registration in the framework, classified by its status source, with the audit that keeps the table current.',
  'problem-types':
    'The Problem Details type URIs that distinguish refusals sharing one HTTP status.',
  mcp: 'Expose explicitly reviewed HTTP routes as tools for AI agents; every tool call re-enters the normal request pipeline.',
  ai: 'Model access with the AI SDK: providers, tool loops, structured output, UI streams, and tenant usage budgets.',
  'durable-runs':
    'Agent conversations that survive restarts, human approvals and reconnects, persisting one model call at a time.',
  retrieval:
    'Tenant-scoped vector retrieval where every call carries its tenant and an unsupported filter is refused, never ignored.',
  'migration-nestjs': 'Migrating a NestJS project to Setu-TS.',
  'migration-fastify': 'Migrating a Fastify project to Setu-TS.',
  upgrading: 'What each release requires changing in your project, version by version.',
  versioning:
    'What the pre-1.0 version number promises: minors break something only when it is unavoidable, patches are always safe.',
  'known-issues':
    'What is confirmed and open in the current release, each with who is affected and the way out.',
  'runtime-deployment':
    'Running the same application on Node.js, Deno, Bun, and Cloudflare Workers.',
  deployment:
    'Packaging as container images for Docker Compose and Kubernetes, plus the Workers path that ships none.',
  serverless:
    'Recipes for AWS Lambda and Azure Functions built on the web-standard request handler.',
  'telemetry-collector-fanout':
    'Sending one OTLP stream to several observability backends through an OpenTelemetry Collector.',
  'messaging-emulators':
    'Running the guarded messaging suites against local Pub/Sub and Service Bus emulators.',
  authorization:
    'The two authorization layers: synchronous roles and permissions, and policies that decide about a specific target.',
  'diagnostics-protocol':
    'The wire protocol between the local diagnostics connector and its native client — the specification the protocol fixtures pin.',
  'diagnostics-security-review':
    'The design security review behind the diagnostics protocol: assets, attackers, budgets and audit obligations.',
  examples:
    'The runnable example applications, each teaching one concept and proven by its own smoke run.',
  'how-it-fits-together':
    'The first-week map: when plugin work happens, where a service lives, and which test helper replaces it.',
  'local-ci':
    'Running the full local CI on Linux with Docker, and the jobs the standard gates do not cover.',
  localization:
    'Where message strings live, how a request gets its locale, and how the same text reaches pages and the browser.',
  'outbound-requests':
    'The guarded fetch for URLs a user supplied: what it refuses, why the check lives in the connection lookup, and how to pass it to any fetch seam.',
  webhooks:
    'Standard Webhooks both ways: verifying and de-duplicating deliveries you receive, and sending them through the outbox, a queue job per endpoint and the guarded fetch.',
};
