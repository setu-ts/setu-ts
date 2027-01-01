# @setu-ts/cli

The `setu` command-line tool: project scaffolding and plugin-aware code generation for the Setu-TS
framework. This page covers installing it and the commands at a glance; the
[CLI guide](https://setu-ts.dev/docs/cli/) on the website covers each command in full.

## Installation

`setu` is a Node program requiring Node 22.15.0 or newer; its supported range is
`^22.23.4 || ^24.22.1 || >=26.12.1`. Below Node 22.15.0 it refuses with exit `1`; at or above Node
22.15.0 but outside that range it prints a warning and continues. It is published to npm with a
`bin`. Run it without an install, install it globally, or start through `npm create`:

```bash
npx @setu-ts/cli new my-app
npm install --global @setu-ts/cli          # then: setu new my-app
npm create @setu-ts my-app                 # the same as setu new my-app
```

It loads a project's TypeScript — `setu.config.ts` for plugin commands, a custom schematic — through
`tsx`, resolving the project's own imports from its `node_modules`. When Deno runs the CLI in a
project with its own `deno.json` or `deno.jsonc`, Deno imports it directly. A Deno project sets
`nodeModulesDir: "auto"` so `deno install` creates that directory; run it once before
`setu <plugin-command>`.

## Quick start

```bash
setu new my-app --template rest
cd my-app && npm install && npm run start:dev
setu generate module orders
setu add database --type drizzle
setu check
```

## Commands

| Command                                                                                       | What it does                                                                             | Guide                                                                                |
| --------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `setu new <name>`                                                                             | Scaffold a project, or a monorepo root with `--workspace`                                | [Scaffolding projects](https://setu-ts.dev/docs/cli-scaffolding/)                    |
| `setu generate <schematic> <name>` (`setu g`)                                                 | Generate wired code: controllers, services, jobs, modules and more                       | [Generating code and modules](https://setu-ts.dev/docs/cli-generate/)                |
| `setu add <package>`                                                                          | Install a Setu-TS package and register it                                                | [Adding packages](https://setu-ts.dev/docs/cli-add/)                                 |
| `setu generate app <name>`, `setu adopt`, `setu workspace …`                                  | Add members, convert a project, build and deploy every member                            | [Workspaces](https://setu-ts.dev/docs/cli-workspaces/)                               |
| `setu check`, `setu sync`                                                                     | Find unregistered code; rewrite CLI-owned files                                          | [Wiring check](https://setu-ts.dev/docs/cli-check/)                                  |
| `setu build`, `setu client`, `setu types`, `setu credentials init` and `set`, `setu commands` | Production bundle, typed API client, route names, encrypted credentials, plugin commands | [Builds, clients and credentials](https://setu-ts.dev/docs/cli-build/)               |
| `setu agents`                                                                                 | Write or check the project's `AGENTS.md` brief                                           | [Agent briefs](https://setu-ts.dev/docs/cli-agents/)                                 |
| `setu devtool enable`                                                                         | Enable the local diagnostics connector                                                   | [Scaffolding projects](https://setu-ts.dev/docs/cli-scaffolding/#enable-the-devtool) |

Options, exit codes and what is not yet supported are on the
[CLI guide's overview](https://setu-ts.dev/docs/cli/#options).

## Programmatic use

```typescript
import { runCli } from '@setu-ts/cli';
import { createNodeRuntimeServices } from '@setu-ts/runtime';

const runtime = createNodeRuntimeServices();
const code = await runCli(['generate', 'service', 'billing'], {
  fs: runtime.fs!,
  cwd: process.cwd(),
  now: () => runtime.now(),
  log: console.log,
  error: console.error,
});
```

`runCli` returns an exit code and never exits the process. The dependency bundle has no default on
purpose: `src/main.ts` (`runMain` with `nodeProcess`) owns the process boundary, so every other path
stays testable.

## License

MIT

## Exports

### `@setu-ts/cli`

| Export             | Kind      |
| ------------------ | --------- |
| `deriveNames`      | function  |
| `detectPlugins`    | function  |
| `runCli`           | function  |
| `PROGRAM_NAME`     | const     |
| `CliDependencies`  | interface |
| `DerivedNames`     | interface |
| `GeneratedFile`    | interface |
| `PromptChoice`     | interface |
| `Prompter`         | interface |
| `SchematicOptions` | interface |
| `AppLoader`        | type      |
| `ModuleLoader`     | type      |
| `PromptSelection`  | type      |
| `Schematic`        | type      |
| `TemplateName`     | type      |

### `@setu-ts/cli/main`

| Export          | Kind      |
| --------------- | --------- |
| `emitInterrupt` | function  |
| `nodeProcess`   | function  |
| `nodeRuntime`   | function  |
| `runMain`       | function  |
| `MainProcess`   | interface |
| `MainRuntime`   | interface |

### `@setu-ts/cli/node-version`

| Export                    | Kind     |
| ------------------------- | -------- |
| `isNodeBelowFloor`        | function |
| `isSupportedNode`         | function |
| `nodeFloorRefusal`        | function |
| `workingDirectoryRefusal` | function |
| `HARD_FLOOR_NODE`         | const    |
| `SUPPORTED_NODE`          | const    |

Generated from the package barrel by `pnpm run docs:exports`; `pnpm run check:docs` fails when it
drifts.

## Full API

Every export and option is documented in
[PUBLIC_API.md](https://github.com/setu-ts/setu-ts/blob/main/PUBLIC_API.md#cli-setu-tscli).
