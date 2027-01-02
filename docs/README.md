# Setu-TS Framework Documentation

Welcome to the Setu-TS framework documentation. This documentation hub provides a complete guide to
building production-ready applications with our plugin-first, runtime-independent framework.

## Quick Start

- [Build your first app](./tutorial.md) with a shared bookmark list, SQLite, sign-in, and tests.

- **Getting Started**: Learn how to set up your first Setu-TS application
  - [Installation & Setup](./getting-started.md)
  - [First Application](./getting-started.md#your-first-application)
  - [Running on Different Runtimes](./getting-started.md#running-on-different-runtimes)

## Core Concepts

- [How It Fits Together](./how-it-fits-together.md)
  - When plugins register and when a lookup misses
  - Service registry versus DI container
  - Which test helper replaces which service

- [Plugin Architecture](./plugin-architecture.md)
  - Understanding the plugin contract
  - Capability tokens and service registration
  - Middleware pipeline
  - Lifecycle hooks

- [Programmatic API](./programmatic-api.md)
  - Application creation and configuration
  - Router and route definitions
  - Request/response handling
  - Service registry

- [Decorators Guide](./decorators.md)
  - Optional decorator support
  - Controller and route decorators
  - Dependency injection
  - Custom decorators

- [Pages that write through actions](./pages.md)
  - Forms, refusals, uploads, downloads, streams and sign-out in a full-stack page
  - Testing a page the way the browser drives it

- [Authorization](./authorization.md)
  - Roles versus policies, and where attribute rules go
  - Route guards, `@RequirePolicy`, and checks inside a handler
  - The fixed evaluation rules

- [Team management](./team-management.md)
  - The recipe: members, invitations and roles an application defines over scoped RBAC
  - The rules that are yours to change: the escalation check, the owner fence, single-use
    invitations

- [Tools for AI agents (MCP)](./mcp.md)
  - Scoped route tools, retries, rate limits and per-principal archive quotas

- [AI calls with Setu-TS](./ai.md)
  - AI SDK streaming, tools, fallback and telemetry
  - Weighted quotas and transactional usage records

- [Localization](./localization.md)
  - Choosing how users pick a language
  - Catalogues and plural forms
  - Server views, React Router and browser clients
  - Caching localized responses

- [Webhooks](./webhooks.md)
  - Receiving: Standard Webhooks signatures, replay windows, tier-C de-duplication
  - Sending: outbox events, one queue job per endpoint, guarded delivery, retries and rotation

- [Outbound requests to user-supplied URLs](./outbound-requests.md)
  - The guarded fetch: why the check lives in the connection's own lookup
  - Options, refusal reasons, refused address ranges, and the runtimes

## Tooling

- [CLI Guide](./cli.md)
  - Each page opens with a quick-reference table and task sections; flag rules, refusals and
    internals are in its Details section
  - Scaffolding projects: templates, runtimes, and the functional/class-based choice
  - Adding packages: `setu add`, backends, secrets and Workers
  - Generating code: the schematics, modules, and where files go
  - Wiring checks, builds, typed clients and credentials, and agent briefs
  - Monorepo workspaces, brokers, service discovery and deployment

## Plugin Reference

- [Plugin Catalog](./plugins.md)
  - Complete list of all published plugins
  - Runtime compatibility matrix
  - Package links and API references

- [Durable agent runs](./durable-runs.md)
- [Database problem types and retry actions](./problem-types.md)
- [Retrieval (vector search)](./retrieval.md)
  - Tenant-scoped embedding storage and similarity search
  - pgvector, Qdrant, memory and Cloudflare Vectorize adapters
  - Filters, limits and re-ingestion

- [Custom Plugin Development](./custom-plugins.md)
  - Building your own plugins
  - Service registration patterns
  - Testing custom plugins

## Version Upgrades

- [Versioning policy](./versioning.md)
  - When a minor may break something; patches carry fixes and additions
  - What 1.0 freezes

- [Upgrading Setu-TS](./upgrading.md)
  - Reader-side steps, version by version
  - Removing `experimentalDecorators` from your own manifest
  - Adding required `IRepository` members to hand-written implementors

- [Known issues](./known-issues.md)
  - What is confirmed and open in the current release

## Migration Guides

- [Migrating from NestJS](./migration-nestjs.md)
  - Concept mapping
  - Code examples
  - Known differences

- [Migrating from Fastify](./migration-fastify.md)
  - Plugin patterns
  - Hook equivalents
  - Runtime model differences

## Examples

- [Runnable Examples](./examples.md)
  - Minimal application
  - REST API
  - CQRS pattern
  - Multi-tenancy
  - Microservices
  - And more...

## Deployment

- [Runtime Deployment](./runtime-deployment.md)
- [Deployment: Docker and Kubernetes](./deployment.md)
  - Node.js deployment
  - Deno deployment
  - Bun deployment
  - Cloudflare Workers deployment
  - Streaming and SSE
  - Runtime-specific resources
- [Serverless: AWS Lambda and Azure Functions](./serverless.md)
  - Lambda Web Functions, classic Lambda and Azure Functions recipes
  - Queue and timer handlers over a booted application

## API Reference

- [Generated API Documentation](./api/)
  - Full symbol-level reference
  - Generated from source with `deno doc`
  - Rebuild with `pnpm run docs:api`

## Additional Resources

- [Framework README](../README.md)
  - Project overview
  - Feature matrix
  - Quick links

- [Architecture Guide](../ARCHITECTURE.md)
  - System design
  - Package structure
  - Design decisions

- [Public API Reference](../PUBLIC_API.md)
  - Authoritative public contract
  - Breaking change policy

- [Changelog](../CHANGELOG.md)
  - Version history
  - Migration notes

## Contributing

See the [root README](../README.md) for contribution guidelines.
