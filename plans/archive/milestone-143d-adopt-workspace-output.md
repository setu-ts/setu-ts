# Milestone 143d — `adopt` and Workspace Output (`@setu-ts/cli`)

> **Status:** Planning. Branch: `feat/m143d-adopt-workspace-output`. `develop` and `main` are
> protected — all work (implementation + fixes) stays on this one branch until it merges via a
> single PR. OD1–OD5 were decided by the maintainer on 2026-11-27 (§3.3, §3.5, §3.7, §3.8, §3.16);
> the rejected options stay for the record. Nothing is implemented until the maintainer says go.

## 0. Objective & scope

Sixteen `0.13.0` smoke rows, plus the CLI half of V13-24 that M143c handed over, in which a project
taken through `setu adopt`, or a workspace taken through `workspace build`/`workspace deploy`,
cannot build or run without a hand edit, or in which the generated workspace output says something
false. After this letter:

- an adopted member starts, builds into an image and lints;
- an adopted member reads its CLI-owned transport module;
- a Workers project is refused by `adopt` as it is by `new --workspace`;
- native gRPC clients reach a workspace member, and a gRPC caller resolves its target;
- Compose project names and local image tags carry the project's own name;
- the Service Bus stack is pinned and serves request-reply and health;
- per-member replica, resource and probe settings live in `setu.workspace.json` and survive
  regeneration;
- `workspace deploy` does not demand empty keys and exits 130 on Ctrl-C;
- every command that writes into a member refuses a symlinked member;
- `workspace broker nats` names each source line whose topic NATS would refuse.

This is the second CLI-lane letter (after M143b, #610). It edits only `packages/cli`, `apps/*` files
the CLI regenerates (`apps/*/.dockerignore`, `apps/grpc-workspace/**` generated files, and the four
hand-written `apps/grpc-workspace` files that name the `/grpc` mount, §3.5),
`scripts/check-deploy.ts` with its test, and the shared per-letter files (`CHANGELOG.md`,
`docs/upgrading.md`, the ROADMAP row, the `CLAUDE.md` status line). **Deliberate exception, as in
M143b:** in `docs/messaging-emulators.md` this letter edits only the Service Bus sentences V13-264
names as false ("supports no management operations", "RPC cannot be round-tripped", the probe
"cannot tell a running broker from a stopped one"), and in `docs/cli.md:829` and
`docs/examples.md:602` only the sentence naming the `/grpc` mount. The rest of `docs/` is M143n's.

- **In scope:** V13-121, V13-144, V13-16, V13-22, V12-111 (the remaining half), V13-153, V13-208,
  V13-264 (CLI and that doc page's Service Bus sentences), V13-45, V13-46, V13-125, V13-163,
  V13-164, V13-179, V13-180, V13-181, and the CLI half of V13-24. Also, by the maintainer's decision
  of 2026-11-27 (no register row): emulator endpoints no longer reach the Kubernetes
  `<member>-transport` ConfigMap (§3.16).
- **NOT this milestone:**
  - the `grpc-plugin` half of V13-24 (README), M143c (#618);
  - `setu check` learning to flag a gRPC client with no discovery (V12-111's "`setu check` passes"
    clause), which is M143g, the next CLI letter, named there as a hand-over;
  - floating tags on the other backing images (`redis:7`, `nats:2`, `rabbitmq:4-management`, the
    gcloud `:emulators` tag, `node:24-alpine`), which is V12-114's area, recorded in
    `PRODUCT-DEFECTS.md` and not a row;
  - the 5672 collision between the Service Bus emulator and RabbitMQ (`docs/messaging-emulators.md`
    :49-51), already documented and not a row;
  - the rest of `docs/messaging-emulators.md`, M143n;

## 1. Contracts verified from SOURCE (not names)

Paths are under `packages/cli/src` unless marked. Read on `origin/develop` at `eb64aaefe`.

| Reference                     | Source (file:line)                                                                                                                                                                     | Verified surface / fact                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ADOPTED_ENTRIES`             | `workspace/adopt.ts:44-60`                                                                                                                                                             | Moves manifests, entry files, `src/`, `app/`, `test/`. Omits `instrumentation.mjs`, `eslint.config.js`, `.prettierrc.json` and `.prettierignore`.                                                                                                                                                                                                                                                                                                  |
| Where members keep tooling    | `templates/project-files.ts:2468-2471`, `templates/npm-tooling.ts:96-110`, `workspace/root-files.ts:296-340`                                                                           | `generate app` gives each Node or Bun member those three tooling files, and each Node member `instrumentation.mjs`. The workspace root gets none of them. `instrumentation.mjs` is not `managed`.                                                                                                                                                                                                                                                  |
| Dockerfile preload copy       | `workspace/compose.ts:441-474`, `templates/telemetry-preload.ts:25`                                                                                                                    | `npmDockerfile` always copies `apps/${MEMBER}/instrumentation.mjs` on Node, and `CMD` imports it. The standalone Dockerfile comes from the same function (`project-files.ts:2285`).                                                                                                                                                                                                                                                                |
| Upgrade guide claim           | `docs/upgrading.md:927-929`                                                                                                                                                            | "A project generated earlier can add both by hand": the regenerated Dockerfile requires the file, so this is not optional (V13-121).                                                                                                                                                                                                                                                                                                               |
| `adopt` on Workers            | `commands/adopt.ts:260-269`, `:289-292`; `test/unit/adopt-command.test.ts:39-55`                                                                                                       | Workers is detected only to skip dev-port allocation. The test "L3 adopts Workers projects…" asserts exit 0.                                                                                                                                                                                                                                                                                                                                       |
| `new --workspace` on Workers  | `commands/new.ts:156-168`                                                                                                                                                              | Refused through `isWorkspaceRuntime`, with the reason that each Worker is its own deploy unit.                                                                                                                                                                                                                                                                                                                                                     |
| `adopt` broker                | `commands/adopt.ts:271-280`; `workspace/transport.ts:54`                                                                                                                               | The manifest records `DEFAULT_BROKER`, which is `'memory'`, deliberately: the code comment says rewriting the project's broker "would change how a running service talks".                                                                                                                                                                                                                                                                         |
| Transport-module call check   | `workspace/rewire.ts:221-270`, `:566-574`                                                                                                                                              | `missingCalls` lists the lines a config lacks. Every broker and RPC change refuses the whole plan when any affected member lacks one, writing nothing.                                                                                                                                                                                                                                                                                             |
| Config edits `add` makes      | `commands/add.ts:1505-1546` (`withTransportModuleImport`), `:1133-1140` (`withPluginWiring`)                                                                                           | Extends or adds one import of `./src/transport/index.ts`. A config it cannot classify returns `undefined`, and the caller prints guidance. This is the precedent for the CLI editing `setu.config.ts`.                                                                                                                                                                                                                                             |
| gRPC mount                    | `workspace/transport-module.ts:171`, `:181-191`, `:326`                                                                                                                                | `GRPC_MOUNT = '/grpc'` for both server and clients. The full-stack CSRF exclusion is `^/grpc(?:/\|$)`.                                                                                                                                                                                                                                                                                                                                             |
| Root `basePath`               | `packages/grpc-plugin/src/services/grpc-service.ts:138-170`, `:312-313`; `packages/grpc-plugin/README.md:184-186`                                                                      | The plugin's default is the root, and at the root `claims()` accepts only registered procedure paths, so ordinary routes are untouched.                                                                                                                                                                                                                                                                                                            |
| Form CSRF exclusion           | `packages/session-plugin/src/middleware/csrf-form-middleware.ts:88-94`; `packages/session-plugin/src/options.ts:72-82`                                                                 | Every non-ignored method is verified unless its path matches `exclude` (exact string or `RegExp.test`).                                                                                                                                                                                                                                                                                                                                            |
| Member proto package          | `workspace/rpc.ts:51`, `:109`                                                                                                                                                          | A gRPC member's proto package is `<member>.v1`.                                                                                                                                                                                                                                                                                                                                                                                                    |
| Caller without discovery      | `workspace/member-host.ts:89-121`; `packages/grpc-plugin/src/plugin/grpc-plugin.ts:112-120`; `packages/grpc-plugin/src/client/grpc-client-helper.ts:47-49`                             | `withDiscoveryMap` rewrites the discovery wiring only when the host has it. A name target with no discovery registered throws `TypeError`.                                                                                                                                                                                                                                                                                                         |
| Service shape                 | `workspace/k8s.ts:262-279`; `workspace/discovery-module.ts:114-127`; `k8s.ts:138-149`                                                                                                  | One ClusterIP Service per member, and no headless Service. The map lists `<NAME>_HOST` (default `127.0.0.1`) and the member port, and Kubernetes sets that host to the Service name.                                                                                                                                                                                                                                                               |
| `'dns'` discovery arm         | `packages/service-discovery-plugin/src/options.ts:115-152`                                                                                                                             | Two modes: `'srv'` takes ports from the records, and `'a'` needs a single `port`. Fields are `domainTemplate` (`{service}` replaced), `secure` and `watchIntervalMs`.                                                                                                                                                                                                                                                                              |
| Operating values              | `k8s.ts:201` (replicas 1), `:246-251` (50m / 128Mi / 512Mi), `:109-136` (readiness 2 s/5 s, liveness 10 s/10 s); `compose.ts:568-576` (5 s, 3 s, 10, 30 s)                             | Literals. `setu.workspace.json` has no field for any of them. `toMember` (`workspace/manifest.ts:414-490`) silently drops unknown keys, and `renderWorkspaceManifest` (`:760`) writes back only typed fields.                                                                                                                                                                                                                                      |
| Deploy apply                  | `commands/workspace-ops.ts:67`, `:576-604`, `:943`; `workspace/deploy-manifest.ts:46`, `:82-88`                                                                                        | Reads the managed `k8s/members.yaml`, swaps exactly one `image: <member>:dev` line per member, then runs `kubectl apply -f -`. There is no kustomize.                                                                                                                                                                                                                                                                                              |
| Compose name and tags         | `compose.ts:582`, `:672`; `templates/broker.ts:325-336`; `workspace/image-tag.ts:51-78`                                                                                                | Workspace `name: ${COMPOSE_PROJECT_NAME:-setu-workspace}`. Standalone has no `name:` (so `docker`, from the compose file's directory). Images are `<member>:dev`. Built deploy images are `<prefix><member>:<commit>`.                                                                                                                                                                                                                             |
| `.dockerignore` text          | `compose.ts:380-382`; callers `compose.ts:690` (workspace, managed) and `project-files.ts:2288` (standalone, unmanaged)                                                                | One text, "The build context is the workspace ROOT", for both kinds of project.                                                                                                                                                                                                                                                                                                                                                                    |
| README transport notice       | `commands/app.ts:935-949`; `workspace/root-files.ts:41-44`, `:124-133`                                                                                                                 | Markers `<!-- setu:transport -->`…`<!-- /setu:transport -->`. With one of them missing, the notice says "README.md has no transport section".                                                                                                                                                                                                                                                                                                      |
| Symlinked member              | `commands/agents.ts:82-106`, `:188-197`; `utils/logical-cwd.ts:25`; `main.ts:102,109`; `utils/file-writer.ts:282-324`; `commands/generate.ts:183,362,821`; `commands/add.ts:2300,2643` | Only `agents` refuses, through `logicalCwd`. `assertInsideProject` accepts a root that is itself a link. `generate` and `add` write with the member as root.                                                                                                                                                                                                                                                                                       |
| SIGINT                        | `main.ts:84-85`, `:113`; `commands/workspace.ts:395-402`; `commands/workspace-ops.ts:57-64`, `:321`; `utils/run-command.ts:19`, `:92`, `:111`; `constants.ts:38`                       | The signal reaches `runCli`, but `opsDeps` drops it. `runCommand` implements `signal` (passed to `spawn`, `:92`; Node then sends SIGTERM unless `killSignal` is set) but the workspace ops never supply it, and a child killed by a signal resolves to code 1, which becomes `EXIT_ERROR`.                                                                                                                                                         |
| Deploy secret keys            | `workspace/secrets.ts:72-91`; `commands/workspace-ops.ts:477`, `:503-530`; `commands/app.ts:787-789`; `workspace/operator-secrets.ts:35-45`; `templates/full-stack.ts:320-337`         | The required names are the keys of `.env.example` minus the generated environment. An absent key is refused and an empty value accepted. `generate app` seeds only `generated: 'secret'` names, so `TRUSTED_PROXIES=` and `TRUST_FORWARDED_HOST=` are never written.                                                                                                                                                                               |
| NATS subjects                 | `workspace/transport.ts:242`, `:333-344`; `workspace/rewire.ts:293-336`, `:576-587`; `packages/messaging-plugin/src/brokers/nats-broker.ts:199-210`, `:645`                            | The stream subjects are `app.>`, `rr.req.app.>` and `rr.inbox.>`. A broker switch scans only for the old connection variable. A publish outside the set is refused 503 at run time.                                                                                                                                                                                                                                                                |
| Service Bus stack             | `workspace/transport.ts:462-549`, `:214-216`, `:477-481`                                                                                                                               | Both images are `:latest`. Only 5672 is published. The config declares `orders.created` + `messaging-consumers`, with no `messaging.replies`. `adminConnectionString` is never rendered. The note says request-reply cannot round-trip.                                                                                                                                                                                                            |
| Service Bus broker            | `packages/messaging-plugin/src/brokers/service-bus-broker.ts:45`, `:569`, `:703`, `:753-760`, `:826`, `:859-863`                                                                       | The reply topic defaults to `messaging.replies`. One administration client creates reply subscriptions and runs `isHealthy`. `adminConnectionString` falls back to `connectionString`, and a failed subscription create is `ReplyInboxUnavailableError`.                                                                                                                                                                                           |
| `createOnly` files            | `utils/file-writer.ts:92-96`, `:355-374`; `workspace/rewire.ts:739`                                                                                                                    | Written only when absent, and documented as exclusive with `managed`. `rewire` maps container files to `{ ...file, managed: true }`.                                                                                                                                                                                                                                                                                                               |
| Transport ConfigMap           | `workspace/k8s.ts:60-77` (`transportEntries`); `workspace/transport.ts:459`, `:510-514`                                                                                                | Every `compose.memberEnv` entry also becomes a `<member>-transport` ConfigMap value in Kubernetes, including Pub/Sub's `PUBSUB_EMULATOR_HOST: pubsub:8085` and Service Bus's emulator connection string (`sb://servicebus`, `SAS_KEY_VALUE`, `UseDevelopmentEmulator=true`). A Secret can override a value but cannot unset a variable, so a deployed Pub/Sub member always points the SDK at a host that does not exist and skips authentication. |
| Dockerfile renderers' callers | `commands/app.ts:436`, `commands/workspace.ts:156`, `commands/add.ts:2919`, `commands/adopt.ts:343`, `commands/devtool.ts:707`, `workspace/rewire.ts:739`                              | All six call `workspaceContainerFiles`. `add` keeps only Compose and `.dockerignore` (`:2920`), `devtool` only the Dockerfile and `.dockerignore` (`:712`), and `sync` calls none.                                                                                                                                                                                                                                                                 |
| Deploy gate                   | `scripts/check-deploy.ts:18-23`, `:196-208`                                                                                                                                            | `--generated` builds a scaffolded project's own Dockerfile and serves it. `--workspace` scaffolds a workspace, runs its root test and deploys it to kind.                                                                                                                                                                                                                                                                                          |
| Scaffold gate                 | `packages/cli/test/e2e/scaffold-runs-e2e.test.ts` (2179 lines); `test/e2e/adopt-e2e.test.ts`, `workspace-e2e.test.ts`, `workspace-grpc-node-e2e.test.ts`                               | The rows that boot generated output.                                                                                                                                                                                                                                                                                                                                                                                                               |
| Emulator facts (outside)      | learn.microsoft.com "Test locally by using the Azure Service Bus emulator"; `Azure/azure-service-bus-emulator-installer` `docker-compose-default.yml`; MCR tags list                   | Ports 5672 and 5300 ("Management & Health-check APIs"). Administration uses `Endpoint=sb://localhost:5300;…`. Tags 1.0.1, 1.1.2, 2.0.0, 2.0.1 and `latest`. The docs use `mssql/server:2022-latest`. The docs say the administration client is "natively supported only in .NET"; the smoke run measured the JS client working (V13-264: RPC 3 of 3).                                                                                              |

## 2. Committed-doc conflicts — resolved here, shipped as named doc deliverables

| #   | Conflict                                                                                                                                                                    | Resolution (picked side)                                               | Doc deliverable (same PR)                                                                                                   |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| C1  | `docs/upgrading.md:927-929` says an older project "can add" `instrumentation.mjs`, while the regenerated Dockerfile requires it.                                            | Code: the CLI writes the file into a Node member that lacks it (§3.2). | The sentence is replaced: regenerating writes the file.                                                                     |
| C2  | `docs/messaging-emulators.md:102-112,124` and the generated note (`transport.ts:477-481`) say the emulator has no management operations; it serves them on 5300 (measured). | Measurement: the emulator serves administration on 5300.               | Those sentences, and the generated note, with the 5300 administration connection.                                           |
| C3  | The `grpc-plugin` README promises native clients reach the server, while workspace members mount at `/grpc` (V13-22).                                                       | README: members move to the root (§3.5).                               | `packages/cli/README.md` / generated README transport text where it names `/grpc`; the CHANGELOG M85 line is history, left. |
| C4  | `.dockerignore` says "workspace ROOT" in standalone projects.                                                                                                               | Code: the text is per kind of project.                                 | The five standalone `apps/*/.dockerignore` regenerate.                                                                      |

## 3. Design decisions

Each decision carries, where it sets a behaviour, a "compared with" line (sources in §3.19) and
"developer impact" (what a workspace upgrading to `0.14.0` hits, and its way out). There are no
existing users (maintainer rule), so no decision keeps an older scaffold's shape working; "impact"
is what a project generated by `0.13.0` sees after `0.14.0`'s commands run on it.

### 3.1 V13-144 — `adopt` moves the member's tooling files

- **Decision:** `ADOPTED_ENTRIES` gains `instrumentation.mjs`, `eslint.config.js`,
  `.prettierrc.json` and `.prettierignore`. An entry the project lacks is skipped, as today. After
  the move, the workspace root has none of them, which is the shape `new --workspace` +
  `generate app` produces (§1).
- **Compared with:** NestJS's monorepo conversion (`sub-app.factory.ts`) moves only `src`/`test` and
  keeps lint and format config at the root, because a Nest monorepo lints from the root. Setu
  members lint, format and start from their own directory (`generate app` gives each its own), so
  matching our sibling beats matching Nest. `nx import` moves nothing at the root and only warns.
  **Diverges from Nest, matches `generate app`.**
- **Developer impact:** an adopted member now lints and starts (it was `ERR_MODULE_NOT_FOUND`).
  Nobody loses anything: files that were at the root are now in the member.
- **Test home:** `test/unit/adopt-command.test.ts` (each of the four moves, an absent one is
  skipped); scaffold gate row "adopted Node rest member starts, lints and formats clean" in
  `scaffold-runs-e2e.test.ts` (adopt a fresh `setu new` project, run the member's `start`, request
  `/health`, run `lint` and `fmt:check`); `check:deploy --workspace` gains an adopted member built
  with `workspace build` (Docker).

### 3.2 V13-121 — a Node member always has the preload its Dockerfile copies

- **Decision:** `workspaceContainerFiles` (`workspace/compose.ts`) also emits
  `apps/<member>/instrumentation.mjs` for every Node member, as a `createOnly` file
  (`utils/file-writer.ts:92-96`, `:355-374`), with the template's contents. An existing file is left
  byte for byte. The commands that write the Dockerfile from it then carry the preload too:
  - `generate app` (`commands/app.ts:436`), `workspace ports --reallocate`
    (`commands/workspace.ts:156`, `managedFiles`), `adopt` (`commands/adopt.ts:343`) and a broker or
    RPC switch (`workspace/rewire.ts:739`) take every container file;
  - `devtool enable` keeps only the Dockerfile and `.dockerignore` (`commands/devtool.ts:712`), and
    its filter is widened to the preload;
  - `add` keeps only Compose and `.dockerignore` (`commands/add.ts:2920`) and writes no Dockerfile,
    so it is not a Dockerfile writer and is unchanged;
  - root `setu sync` (§3.8) reuses `managedFiles`, so it carries it too.

  `rewire.ts:739` maps every container file to `{ ...file, managed: true }`, and the two flags are
  documented as exclusive (`file-writer.ts:94-95`), so that map skips `createOnly` files and keeps
  them as they are. When the file was absent at planning, the command prints one line ("Wrote
  apps/x/instrumentation.mjs: the Dockerfile starts Node with it."). `adopt` lists it among its
  "created" lines, and a dry run lists it under "would write". The Dockerfile keeps its
  unconditional `COPY`.

- **Compared with:** no analogue. No surveyed CLI regenerates a Dockerfile over an existing member.
  The sibling is `rewire`'s create-only class (`rewire.ts:15`).
- **Developer impact:** a member made before 0.12, or an adopted project, builds after any of those
  commands. A member that deleted the file on purpose gets it back, with the line saying why. The
  managed Dockerfile's `CMD` imports it, so the file is required by design.
- **Test home:**
  - `test/unit/workspace/compose.test.ts`: a Node member gets the `createOnly` file; Bun and Deno
    members do not.
  - `test/unit/workspace/rewire.test.ts`: the map leaves the file `createOnly`, not `managed`.
  - The devtool command test: the widened filter.
  - `check:deploy --workspace`: delete the file from a second member, run `setu generate app` for a
    third member (which regenerates), then `workspace build` succeeds. `workspace build` alone
    writes nothing (`workspace-ops.ts:331-333`), so the regeneration step is what the row proves.

### 3.3 V13-153 — an adopted member reads its transport module (OD1 B, decided 2026-11-27 by the maintainer)

- **Problem:** `adopt` writes no `src/transport/index.ts` and does not edit `setu.config.ts`. So
  every later `workspace broker` and `rpc` refuses the whole workspace (`rewire.ts:566-574`), and
  `add messaging` in that member wires nothing (W006). The manifest records broker `memory`
  (`adopt.ts:279`), whatever the project uses.
- **What exists to build on.** Nothing in the CLI edits an existing `RuntimePlugin({…})` call, a
  plugins array or a `MessagingPlugin` argument. Generated configs get those calls from
  `member-host.ts:150-203` at render time. `withPluginWiring` (`add.ts:1133-1140`) only inserts a
  new provider call above the generated development-plugin anchor, and `withTransportModuleImport`
  (`add.ts:1505-1546`) only edits the import. The full-stack (app-factory) shape needs other edits
  again (`runtime: runtimeOptions()` and a `for … app.register` loop, `rewire.ts:228-256`).
- **Decision (OD1 B):** `adopt` writes the transport module for broker `memory` and the member's RPC
  style (`http`). It edits no source, and it prints the `missingCalls` lines (`rewire.ts:221-270`)
  once, under "Before a broker or RPC switch, add to apps/x/setu.config.ts:". The `rewire` refusal
  stops telling an adopted member to run `setu sync` to write the module (it now exists). After the
  printed edit, `workspace broker`, `workspace rpc` and `add messaging` work in that member. The
  project's own messaging options are not touched, so `adopt` still changes nothing about how the
  service talks (the code comment at `adopt.ts:274-278` stays true).
- **Rejected, A:** new source-editing machinery for `adopt`. Three classified edits on a plugin-list
  config (spread `runtimeOptions()` into `RuntimePlugin`, spread `transportPlugins()` into the
  array, and replace `MessagingPlugin`/`QueuePlugin` arguments that match a CLI-rendered arm,
  recording that broker), plus the two app-factory edits. Each refuses to an unclassifiable config,
  falling back to the lines. It needs its own config classifier, beside `add`'s.
- **Rejected, C:** B, and `rewire` skips (with a warning) members whose config does not call the
  module, instead of refusing. A switch then silently leaves that member on the old broker, which
  our rules refuse.
- **Compared with:** Nest's conversion rewrites only `nest-cli.json` and the tsconfigs it owns, and
  touches no source. `nx import` never edits source and warns. **B matches both.** Our own `adopt`
  rewrites `main.ts` and `dev.ts` only when they match a shape the CLI rendered
  (`adopt.ts:449-565`). A would extend that rule to `setu.config.ts`, whose shapes are not
  enumerable (every `setu add` changes them). C has no analogue.
- **Developer impact:** B: one printed edit of three to five lines before the first switch. An agent
  can apply it as written. A: no hand edit for a generated config, at the cost of new machinery. C:
  a switch can miss a member silently.
- **Test home (B):** `test/unit/adopt-command.test.ts` (the module is written; the lines are printed
  for a plugin-list config and for a full-stack config); `test/unit/workspace/rewire.test.ts` (the
  refusal for an adopted member no longer mentions `setu sync`). Scaffold gate: adopt a
  `--template microservice` project, apply the printed lines as a test step, then
  `workspace broker redis` exits 0, `add messaging` in the member wires (no W006), and the member
  boots and answers `/health`.

### 3.4 V13-208 — `adopt` refuses a Workers project

- **Decision:** settled by the ROADMAP outcome ("`adopt` refuses what `new --workspace` refuses").
  `adopt` runs the same `isWorkspaceRuntime` check after `detectTargetRuntime`, and exits 1 with
  `new.ts`'s reason reworded for adopt ("…cannot host a workspace: each Worker is its own deploy
  unit…; keep this project standalone."), writing nothing. The dev-port branch for Workers in
  `adopt.ts:289-292`, `:494` and `:626` becomes dead and is deleted. The test "L3 adopts Workers
  projects…" (`adopt-command.test.ts:39-55`) is replaced by the refusal test.
- **Compared with:** `nx import` and Nest refuse only a dirty or duplicate destination; neither
  hosts Workers. Our sibling `new --workspace` refuses. **Matches the sibling.**
- **Developer impact:** none for a working path: what `adopt` produced on Workers could not run
  (`start:dev` missing, Node Dockerfile). The project stays standalone.
- **Test home:** `adopt-command.test.ts` (refusal, exit 1, nothing written, `--dry-run` refuses the
  same); no scaffold row (nothing is generated).

### 3.5 V13-22 — workspace gRPC members serve at the root (OD2 A, decided 2026-11-27 by the maintainer)

- **Decision (row):** `GRPC_MOUNT` goes. The member's `GrpcPlugin` gets no `basePath` (the plugin's
  root default), and callers' clients get no `basePath`. Native clients (grpcurl, grpc-go) then
  reach procedures, reflection and health. This is safe for routes: at the root the plugin claims
  only registered procedure paths (§1). Every file that hard-codes the mount changes in the same PR:
  - `workspace/rpc.ts:96-97` (the comment "Mounted rather than root-owned…");
  - `packages/cli/test/e2e/workspace-grpc-node-e2e.test.ts:117`;
  - the hand-written example files `test/grpc-workspace-example.test.ts` lists as ADDED or
    MAY_DIFFER: `apps/grpc-workspace/apps/billing/test/billing.test.ts:6`,
    `apps/grpc-workspace/apps/orders/test/support/fake-billing.ts:16,36-37,72`,
    `apps/grpc-workspace/smoke.ts:99`, `apps/grpc-workspace/README.md:51`;
  - the two docs sentences naming the mount, `docs/cli.md:829` and `docs/examples.md:602`, under the
    same deliberate exception as §0.
- **The full-stack CSRF exclusion (OD2).** Without the `/grpc` prefix, `csrfExclusions()` must still
  exempt gRPC requests from form CSRF (every POST is verified, §1).
  - **Decision (OD2 A):** exempt the paths the member serves. That is one `RegExp` per package:
    - `^/<pkg>\.[A-Za-z_]\w*/[A-Za-z_]\w*$`, where `<pkg>` is the member's proto package
      `<member with - replaced by _>.v1` (`rpc.ts:109`), dots escaped;
    - `^/grpc\.health\.v1\.Health/[A-Za-z_]\w*$`;
    - `^/grpc\.reflection\.v1\.ServerReflection/[A-Za-z_]\w*$` (v1 only: the plugin serves no
      v1alpha).

    A package the developer adds later is not exempt, so its calls fail 403. The transport module's
    JSDoc says so, and how to add one. **As built (security audit F1, F4, F5):** every pattern is
    anchored at both ends. The exemption matches path shape, not a registered procedure, so an
    unserved `/<pkg>.v1.<Name>/<method>` path still reaches a matching page route without a token;
    the maintainer accepted that residual (covered by the default `SameSite=Lax` cookie), the
    generated JSDoc states it, and a content-type-aware exemption in `session-plugin` is the
    follow-up.

  - **Rejected, B:** exempt the gRPC path grammar in general
    (`^/[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+/[A-Za-z_]\w*$`). It covers added packages, and also exempts
    any page route shaped `/a.b/c`.
  - **Rejected, C:** keep `/grpc` on full-stack members only, and the root on plugin-list members.
    Native clients still cannot reach full-stack members, and the §4 BREAKING line then names
    plugin-list members only.
- **Compared with:** the gRPC HTTP/2 spec fixes `:path` as `/Service/Method` and calls overriding it
  "strongly discouraged". NestJS gRPC and ASP.NET Core `MapGrpcService` serve at the root. No
  surveyed framework co-serves gRPC beside form-CSRF pages on one port, so the exclusion choice has
  no analogue.
- **Developer impact:** a client hand-written against `http://host:port/grpc` must drop `/grpc`.
  Generated callers regenerate (`transport-module.ts` is CLI-owned). Under A, a second proto package
  on a full-stack member needs one added exclusion line.
- **Test home:** `test/unit/workspace/transport-module.test.ts` (no `basePath`; the A exclusions
  with an underscored member name); `test/grpc-workspace-example.test.ts` (regenerated example
  matches); scaffold gate:
  - a Node gRPC workspace member answers a raw HTTP/2 `application/grpc` call to
    `/grpc.health.v1.Health/Check` from the test (no tool needed), and `grpcurl … list` where
    grpcurl is installed;
  - a full-stack gRPC member answers a Connect call at the root without a CSRF token, while a form
    POST without one is still 403.

### 3.6 V12-111 — a gRPC caller gets the discovery its client needs

- **Decision:** when a member has gRPC targets (`grpcTargets` non-empty) and its host registers no
  `ServiceDiscoveryPlugin`, `withWorkspaceMember` adds one, wired to the generated map
  (`{ provider: 'static', services: SERVICE_ENDPOINTS }`), and the package. That is the same wiring
  a microservice member has (`member-host.ts:105-111`). The same holds when `rewire` gives a member
  targets (a sibling switched to gRPC by `workspace rpc`). There the config is user-owned, so a
  config without discovery is refused with the lines to add, through the existing `missingCalls`
  path (a new wanted line,
  `ServiceDiscoveryPlugin({ provider: 'static', services: SERVICE_ENDPOINTS })`, which is
  `ServiceDiscoveryPlugin(discoveryOptions())` under OD3 A). `missingCalls` today prints one import,
  from `TRANSPORT_SPECIFIER`, and checks only transport exports (`rewire.ts:226-269`), so it gains a
  separate import line per module (`@setu-ts/service-discovery-plugin`, the discovery module) and
  the full-stack form (the starter's discovery option, `templates/full-stack.ts:81`). The member
  manifest also gains `@setu-ts/service-discovery-plugin` through `rewire`'s class-2 merge
  (`rewire.ts:12-14`).
- **Compared with:** no analogue; no surveyed CLI generates inter-service clients. The sibling rule
  is `missingCalls`'s refusal.
- **Developer impact:** a rest or class-based member generated with `--depends-on <grpc member>`
  calls it (it TypeErrored). A hand-written config is told the one line to add.
- **Test home:** unit (`member-host` with targets and no discovery gets it; `rewire` refusal lists
  the line); the existing `workspace-grpc-node-e2e.test.ts` gains a rest caller with `--depends-on`
  that completes a call (the boot row).

### 3.7 V13-24 (CLI half) — gRPC calls spread over replicas in Kubernetes (OD3 A, decided 2026-11-27 by the maintainer)

- **Problem:** there is one HTTP/2 session per origin
  (`packages/grpc-plugin/src/client/grpc-client.ts:561-606`), and the deployed map lists one Service
  name, so every call lands on one pod. M143c §11 asked for "a headless Service beside the ClusterIP
  one, and the `dns` arm, mode `'a'`, over the headless name". The discovery plugin takes one
  provider per application (`options.ts:115-152`), so a member cannot use DNS for its gRPC siblings
  and the static map for the others.
- **Decision (OD3 A):** every member (not only gRPC ones) also gets a headless Service
  `<member>-pods` (`clusterIP: None`) with the named port `http` on the member's port. In
  Kubernetes, a member that uses discovery runs the `dns` arm in `'srv'` mode, with
  `domainTemplate: '_http._tcp.{service}-pods.<namespace>.svc.cluster.local'`, the namespace read
  from the downward API (`POD_NAMESPACE`). The cluster domain is `cluster.local`, written into the
  template, and the generated comment says where to change it. **This departs from M143c's
  hand-over** (its plan §11, archived on PR #618), which asked for mode `'a'` over a headless
  Service for gRPC members only. One discovery provider serves every sibling, so a gRPC-only
  headless name breaks HTTP siblings, and mode `'a'` takes one `port` for every name while members
  have different ports. `'srv'` on every member answers both. Each pod is then its own instance, so
  gRPC calls (one session per pod) and discovered HTTP calls both spread.
  - The choice of arm moves into the generated discovery module. It exports `discoveryOptions()`,
    which returns the static map unless `SETU_DISCOVERY=dns`, and `SETU_DISCOVERY` is set only in
    `k8s/members.yaml`.
  - Member configs call `ServiceDiscoveryPlugin(discoveryOptions())` in place of the literal
    `{ provider: 'static', services: SERVICE_ENDPOINTS }` (`member-host.ts:105-111`,
    `templates/full-stack.ts:81`). The call is checked by `missingCalls`, as in §3.6, and an adopted
    member gets the line per §3.3.
  - `SERVICE_ENDPOINTS` stays exported for Compose and the dev runner.
- **Rejected, B:** documentation only. The README and the generated `k8s/` comment state that gRPC
  calls stick to one pod and how to change it by hand. The row closes on its docs clause ("no doc or
  generated text states that consequence").
- **Compared with:** the Kubernetes blog "gRPC Load Balancing on Kubernetes without Tears" and the
  grpc.io guidance name a headless Service with client-side round-robin, or an L7 proxy. A matches
  the first. No surveyed CLI generates Kubernetes objects for gRPC; `helm create` makes one
  ClusterIP Service.
- **Developer impact:** A: a deployed workspace with more than one replica (§3.8) spreads calls.
  Member configs that `new` and `generate app` write from 0.14.0 call `discoveryOptions()`. A config
  written earlier is user-owned (`rewire.ts:15-19`) and is never rewritten, so its next broker or
  RPC switch refuses with the lines to add (§3.6); there are no existing users to migrate. Locally
  nothing changes. B: no behaviour change.
- **Test home (A):** `test/unit/workspace/k8s.test.ts` (a headless Service with a named port for
  every member; `SETU_DISCOVERY` and `POD_NAMESPACE` in the env);
  `test/unit/workspace/discovery-module.test.ts` (the choice by `SETU_DISCOVERY`);
  `check:deploy --workspace` deploys a gRPC member at 2 replicas and an HTTP member, and asserts
  that a caller's 20 gRPC calls reach both pods AND that a caller's discovered HTTP call to the HTTP
  sibling still succeeds (kind, Node). Bun and Deno SRV resolution is covered by unit tests only, as
  a stated limit (§8).

### 3.8 V13-16 — operating values come from `setu.workspace.json` (OD4 A, decided 2026-11-27 by the maintainer)

- **Decision (OD4 A):** each member may carry an optional `deploy` object in `setu.workspace.json`,
  read by both renderers. Absent fields keep today's values. The probe paths are fields too, so
  nobody has to hand-edit the managed file (whose header, `deploy-manifest.ts:4-5`, now says to edit
  `setu.workspace.json`):

  ```json
  {
    "deploy": {
      "replicas": 1,
      "resources": { "cpuRequest": "50m", "memoryRequest": "128Mi", "memoryLimit": "512Mi" },
      "readiness": { "path": "/ready", "initialDelaySeconds": 2, "periodSeconds": 5 },
      "liveness": { "path": "/live", "initialDelaySeconds": 10, "periodSeconds": 10 },
      "healthcheck": { "interval": "5s", "retries": 10, "startPeriod": "30s" }
    }
  }
  ```

  - **Parsing.** `toMember` (`manifest.ts:414-490`) returns `undefined` for any bad field today. The
    `deploy` parser instead returns a named error
    (`members[1].deploy.replicas must be a positive integer`), reported through a new
    `WorkspaceManifestProblem` kind (`invalid-deploy-setting`, carrying the field path) on
    `readWorkspaceManifest`'s `{ ok: false, problem }` (`manifest.ts:332-334`), with its branch in
    `manifestProblemDetail` (`:386`), so every command refuses with exit 1 and `setu check` prints
    it like the other kinds (`check.ts:101`). A manifest the renderer cannot honour is a broken
    deploy.
  - **Unknown keys.** An unknown key inside `deploy` is returned in a new `warnings` field on the
    read result's success arm. Only the commands that render deployment files print it
    (`generate app`, `setu sync` at the workspace root, `workspace build`/`deploy`), once per run: a
    typo that silently changes nothing is the defect.
  - **How an edit reaches `k8s/members.yaml`.** `workspace deploy` applies the file on disk
    (`workspace-ops.ts:67`, `:576-604`). So `setu sync` run at the workspace root gains a branch
    that regenerates the managed Compose, Kubernetes and Dockerfile files from the manifest, by
    reusing `managedFiles` (`commands/workspace.ts:135-159`), the set `ports --reallocate` already
    writes. Today root `sync` only loops over members (`forEachProject`, `check.ts:91-108`). And
    `workspace deploy` compares the on-disk `k8s/members.yaml` with the manifest's render (`build`
    reads no Compose file, so it checks nothing), and refuses on a difference with "k8s/members.yaml
    does not match setu.workspace.json; run `setu sync`". Applying stale sizing would silently
    ignore the setting.
  - The manifest renderer (`:760`) writes `deploy` back.

- **Rejected, B:** keep the literals and preserve hand edits in `k8s/members.yaml` across
  regeneration. That needs a YAML-aware merge, which the CLI has nowhere else.
- **Rejected, C:** a user-owned overlay file (kustomize) applied over the managed one. Deploy uses
  `kubectl apply -f -`, and kustomize would be new machinery.
- **Compared with:** `helm create` puts `replicaCount` and `resources` in `values.yaml`, a settings
  file read at render time, with `resources: {}`. Kamal keeps healthcheck and resource options in
  `config/deploy.yml`. Both are A's shape. Nx, Angular and Nest generate none.
- **Developer impact:** A: a member needing 2 GiB sets `memoryLimit` once, and `g app` keeps it (it
  used to be erased). A hand edit to `k8s/members.yaml` now makes deploy refuse with the way out,
  and the probe paths move into the manifest. Today's defaults are unchanged.
- **Test home (A):** `test/unit/workspace/manifest.test.ts` (round trip, the named refusal, the
  unknown-key warning); `test/unit/workspace/k8s.test.ts` and `compose.test.ts` (each field
  rendered); `test/unit/sync-command.test.ts` (root sync regenerates);
  `test/unit/commands/workspace-ops.test.ts` (drift refusal); `check:deploy --workspace` deploys a
  member with `replicas: 2` and `memoryLimit: 768Mi` and asserts both through `kubectl get`.

### 3.9 V13-45 — Compose names and local tags carry the project

- **Decision:**
  - **The name.** `setu.workspace.json` gains a top-level `name`, the workspace's slug: the root
    directory's basename, lower-cased to Compose's project-name grammar (`[a-z0-9][a-z0-9_-]*`).
    `setu-workspace` is the slug only when nothing remains. `new --workspace` and `adopt` record it.
    A manifest without it (made by `0.13.0`) reads as the root basename's slug: the reader derives
    it from the `dir` it already has (`manifest.ts:587`), so build, deploy and the regex all see a
    name, and the next command that writes the manifest records it. The renderers read it from the
    manifest, since `workspaceContainerFiles` and `workspaceK8sFiles` see only the manifest
    (`manifest.ts:227-267`). It is recorded rather than read from the directory at each run, so
    renaming the directory does not change image names. `workspace deploy`'s label
    (`workspace-ops.ts:681-693`) is left as it is.
  - **The workspace Compose file** renders `name: ${COMPOSE_PROJECT_NAME:-<name>}`.
  - **Local images** become `<name>-<member>:dev`, which is Compose's own `<project>-<service>`
    default. The same tag goes into the `k8s/members.yaml` placeholder, the `-t …:dev` comments in
    `k8s.ts` and `compose.ts`, and the `deploy-manifest.ts:82` regex, which is built from the
    manifest's `name`.
  - **Built deploy images** (`<prefix><member>:<commit>`) are unchanged, because a commit tag does
    not collide.
  - **The standalone file.** `brokerComposeFiles` (`templates/broker.ts:310`) takes the project name
    and renders `name:`. `add` still writes that file create-only (`add.ts:3012`), so an existing
    standalone `docker/compose.yaml` is left as it is, and `add` prints the one `name:` line to add.
- **Compared with:** Compose's own precedence (`-p`, `COMPOSE_PROJECT_NAME`, top-level `name:`, the
  compose file's directory) and its `<project>-<service>` image default. Kamal names images after
  the service. **Matches Compose's defaults.**
- **Developer impact:** after the files are regenerated, `docker compose up` starts under a new
  project name, so the old `setu-workspace` containers keep running until
  `docker compose -p setu-workspace down`. The upgrade guide says so.
- **Test home:** `test/unit/workspace/manifest.test.ts` (the slug grammar on edge names: spaces,
  upper case, leading punctuation, empty); `compose`, `k8s`, `deploy-manifest` and `broker` unit
  tests. The proof is `docker compose config`: two workspaces in sibling directories resolve
  distinct project names and image tags. It needs no boot, because the defect is naming, and the
  existing workspace boot rows cover the rest.

### 3.10 V13-46 — `.dockerignore` describes its own build context

- **Decision:** `renderDockerignore` takes the project kind. A standalone project says "The build
  context is this project's directory". The five standalone `apps/*/.dockerignore` files regenerate.
- **Test home:** unit (`compose.test.ts` per kind); no scaffold row needed (comment text only;
  generated-text test asserts it).

### 3.11 V13-125 — the README notice names the missing markers

- **Decision:** one function in `workspace/root-files.ts` owns the marker check and its notice, and
  all three copies call it: `commands/app.ts:935-949`, `commands/add.ts:2938`, and
  `workspace/rewire.ts:749-762`. When the markers are missing, the notice says which ones and where
  they go: "README.md has no `<!-- setu:transport -->` … `<!-- /setu:transport -->` markers around a
  transport section, so it was left as it is. Put the section below between those two lines:". The
  section is still printed. A `## Transport` heading without markers gets the same text; the heading
  is not guessed at.
- **Test home:** `test/unit/workspace/root-files.test.ts` (no markers, only the start marker, both
  present); one test drives `generate app`, `add` and a broker switch on the same README and asserts
  the same notice (one capability, one implementation).

### 3.12 V13-163 — commands that write into a member refuse a symlinked member

- **Decision:** the agents check (`agents.ts:82-106`) becomes one shared internal helper,
  `refuseSymlinkedMember` in `utils/symlinked-member.ts`. Every command that writes with a member as
  its root calls it before planning: `add`, `generate`, `sync`, `client` and `build`, and `agents`
  moves onto it. Each exits 1 with the agents message, reworded per command. `logicalCwd` is
  declared in each of those commands' deps interfaces. Today `cli.ts:313-325` passes the whole
  `deps` to `add`, `build`, `client` and `sync`, whose interfaces omit it, and gives `generate` an
  explicit object without it (`cli.ts:298-310`). Root `sync` already refuses a linked member
  (`check.ts:115-120`); the helper replaces that check, so there is one implementation. The helper
  refuses in two cases:
  - the logical working directory (`logicalCwd`), or `--dir`, reaches the member through a link
    inside a workspace;
  - the resolved member directory is listed in a workspace's `setu.workspace.json` while its real
    path lies outside that workspace (checked by walking up from the logical path).

  When `logicalCwd` is absent (the shell did not export `PWD`), and the command was run from inside
  the link's target, there is nothing to walk up from. That case is not detected, and the limit is
  stated in the helper's JSDoc.

- **Compared with:** git refuses with "beyond a symbolic link". Nx's Tree, Angular's devkit host and
  Thor follow links. **Matches git and our own `agents`.**
- **Developer impact:** a member that is a symlink must be replaced by the directory, as the message
  says.
- **Test home:** `test/unit/symlinked-member.test.ts` (both cases and the stated limit); one table
  test drives the five commands through a member link and through `--dir`, asserting exit 1 and
  nothing written.

### 3.13 V13-164 — Ctrl-C during `workspace build`/`deploy` exits 130

- **Decision:** `opsDeps` carries `deps.interrupt`. Every `runCommand` call in `workspace-ops.ts`
  passes it as `signal`, and the runner passes `killSignal: 'SIGINT'` to `spawn`, so an abort sends
  SIGINT, not SIGTERM. After each step the ops call `throwIfInterrupted`, and a child that ended by
  signal while the signal was aborted is reported as an interruption, not "failed (exit 1)". The
  command prints one line saying what had already happened ("Interrupted after building orders and
  billing; nothing was applied." / "Interrupted while applying; run `setu workspace deploy` again to
  finish."), and exits 130.
- **Compared with:** Nx exits 130 and re-raises the signal; `npm run` forwards it and exits 130;
  Turborepo exits 0 after a clean shutdown; `cargo run` takes the program's status. Our README
  documents 130, and every other command returns it. **Matches Nx, npm and our siblings.**
- **Developer impact:** CI scripts see 130 instead of 1. A deploy interrupted mid-apply is reported
  as such, and re-running it is safe (apply is idempotent).
- **Test home:** unit (`workspace-ops` with a fake runner that resolves after abort: exit 130, the
  message, no later step run); `test/e2e/sigint-scaffold.test.ts` pattern extended to
  `workspace build` with a slow fake `docker` on `PATH` (no Docker needed).

### 3.14 V13-179 — `workspace broker nats` warns about topics NATS will refuse

- **Decision:** when the target broker is NATS, the `rewire` scan reports string-literal topics
  outside `app.`. It looks only in messaging positions, in files that import
  `@setu-ts/messaging-plugin` or reference `CAPABILITIES.MESSAGING`: the first argument of
  `.publish(`, `.request(`, `.respond(` and `.subscribe(`, and a `topic:` property (which covers
  `defineIntegrationEvent({ topic })`, whose one argument is an options object,
  `packages/messaging-plugin/src/integration/definition.ts:84-90`). In-process event names
  (`IEventBus.subscribe`, `common/src/services/events.ts:82`) and other `subscribe(string)` APIs in
  files without those markers are not read.
  - Each hit is a **warning**, printed with the switch: "`<file>:<line>` publishes "orders.created",
    which the NATS stream (subjects app.>) refuses; rename it under app.". The switch goes ahead.
  - A topic built at run time is not guessed at.
  - The NATS note (`transport.ts:339-344`) is printed after every switch.

  A warning rather than the orphan refusal, because a text scan cannot type its receiver: refusing
  would block valid code, and "adjust and warn once" is the rule where nothing is lost.

- **Compared with:** no analogue (no surveyed CLI switches message brokers). NATS itself answers "no
  responders" for a subject no stream captures.
- **Developer impact:** the switch names each line that will fail at run time. Nothing is refused.
- **Test home:** `test/unit/workspace/rewire.test.ts` — a literal outside `app.` in a messaging file
  is warned, one inside is not, `IEventBus.subscribe('x')` in a file without the markers is not, and
  a variable topic is not.

### 3.15 V13-180 — `generate app` writes the declared empty keys deploy needs

- **Decision:** `operatorSecretFiles` also writes the template-declared variables (the
  `envVariables` table, e.g. `templates/full-stack.ts:320-337`) whose `develop` value is `''` and
  which are not `generated: 'secret'`. For the full-stack template those are `TRUSTED_PROXIES` and
  `TRUST_FORWARDED_HOST`. Each is written with an empty value, and a comment line above it taken
  from the variable's description. It covers no other example value: a localhost URL in
  `.env.example` never reaches a cluster Secret. An existing entry is never changed. The deploy
  check is unchanged, so an absent key is still refused.
- **Compared with:** Kamal's `.kamal/secrets` is written by the developer, and Rails credentials are
  generated empty. No surveyed tool demands a key it accepts empty. The sibling is
  `operatorSecretFiles` itself (create the file, append absent names).
- **Developer impact:** a fresh full-stack member deploys with no hand edit. An operator behind an
  ingress still sets `TRUSTED_PROXIES`, and the comment in the file says when.
- **Test home:** `test/unit/workspace/operator-secrets.test.ts` (empty declared keys written with
  comments; a non-empty example value not written; existing entries kept);
  `check:deploy --workspace` deploys its full-stack member without hand-seeding the two keys.

### 3.16 V13-181 and V13-264 — the Service Bus stack is pinned and serves request-reply (SQL image decided: OD5 A)

- **Decision:**
  - **The emulator image** is pinned to
    `mcr.microsoft.com/azure-messaging/servicebus-emulator:2.0.1`, the newest published version.
    Measured on 2026-11-27: its index digest (`sha256:5a96d893…`) is the one the he-sb `:latest`
    runs, which is the image V13-264 was measured on.
  - **The SQL sidecar (OD5, decided 2026-11-27 by the maintainer: A, "prove it").** It is
    `mcr.microsoft.com/mssql/server:2022-CU28-ubuntu-22.04`, the newest 2022 CU tag on MCR and the
    image Microsoft's current emulator page uses (`2022-latest`). The reason is that Azure SQL Edge
    is retired: "Azure SQL Edge is retired as of September 30, 2025."
    (learn.microsoft.com/en-us/azure/azure-sql-edge/overview, now archived; the lifecycle page
    learn.microsoft.com/en-us/lifecycle/products/azure-sql-edge gives 10/1/2025 6:59:59 AM PT). It
    is proved before the pin lands, on a throwaway pair (`m143d-sql`, `m143d-sb` on `m143d-sbnet`)
    that the coordinator creates. The proof is that the emulator starts on it, a message
    round-trips, and the administration client on 5300 creates and deletes a subscription on
    `messaging.replies`. **Proved 2026-11-27:** the emulator started on it in about 40 s. A
    raw-client probe passed 3 of 3 runs (`/health` 200; administration create, read and delete of a
    subscription on `messaging.replies` through 5301; a message round trip;
    `getNamespaceProperties`). The messaging-plugin emulator e2e passed 7 of 7 against the pair. A
    successful `ServiceBusBroker.request()` with `adminConnectionString` set is left to this
    letter's guarded CLI e2e. The record is in the session notes (`m143d-sb-proof/RECORD.md`) and
    goes in the PR.
  - **Port 5300.** Compose publishes `${SERVICE_BUS_ADMIN_PORT:-5300}:5300`.
  - **The reply topic.** The emulator config declares the `messaging.replies` topic, with no
    subscriptions. The broker creates its reply inboxes at run time through the administration
    endpoint.
  - **The administration connection, locally only.** `SERVICE_BUS_ADMIN_CONNECTION_STRING` is an
    emulator-class variable. It is written to the local dotenv as
    `Endpoint=sb://localhost:5300;…;UseDevelopmentEmulator=true;`, and to the Compose member
    `environment` as `sb://servicebus:5300`. That goes through a Compose-only map beside
    `compose.memberEnv` (`transport.ts:118-122`), because `memberEnv` also feeds the Kubernetes
    `<member>-transport` ConfigMap (`k8s.ts:73-77`), and the cluster has no `servicebus` host.
  - **No emulator endpoint reaches the cluster (maintainer, 2026-11-27).** The same Compose-only map
    holds every emulator value the arms set today: Pub/Sub's `PUBSUB_EMULATOR_HOST`
    (`transport.ts:459`) and Service Bus's emulator data connection string (`:510-514`), beside the
    new administration string. `transportEntries` (`k8s.ts:72-77`) reads only `memberEnv`, which
    keeps the non-emulator defaults (`REDIS_URL`, `RABBITMQ_URL`, `NATS_URL`, `KAFKA_BROKERS`), so
    the ConfigMap carries no emulator value. For `collectSecrets`, only the emulator-only names
    (`PUBSUB_EMULATOR_HOST` and the administration string) count as provided. The data connection
    names (`SERVICE_BUS_CONNECTION_STRING`, `PUBSUB_PROJECT_ID`) stay declared, so a deploy without
    them in the member's Secret is refused by name, which is what a real namespace needs.
  - **The rendered options** pass `adminConnectionString` only when the variable is set (a
    conditional spread, under `exactOptionalPropertyTypes`). There is no default in source, so a
    deployed member with only `SERVICE_BUS_CONNECTION_STRING` keeps the plugin's fallback to the
    data connection (`service-bus-broker.ts:826`).
  - **One more variable.** `TransportConnection` carries one `variable` today. M143b's
    `emulator?: { variable; localDefault }` field (§1 of M143b, Pub/Sub) becomes a list, so a
    connection can carry the Pub/Sub host and the Service Bus administration string through one
    mechanism, each entry with its own description (the row text is Pub/Sub's today,
    `templates/broker.ts:245`). Every emulator-class variable is local by definition, so
    `collectSecrets` counts their names as provided (`workspace-ops.ts:477`). Otherwise the
    `.env.example` row would make `workspace deploy` demand a value the cluster must not have
    (`secrets.ts:88`).
  - **The generated note** (`transport.ts:477-481`) becomes: "The emulator declares topics only from
    `docker/servicebus-config.json` …; the broker creates its reply subscriptions through the
    administration endpoint on 5300, which `SERVICE_BUS_ADMIN_CONNECTION_STRING` points at." The C2
    doc sentences say the same. They also say that without that variable, `request()` fails with
    `ReplyInboxUnavailableError`, which is what
    `messaging-plugin/test/e2e/service-bus-emulator.test.ts:237` asserts (that test is the Messaging
    lane's and is not changed).
- **Compared with:** Microsoft's own compose and docs use `:latest` with `pull_policy: always`.
  Docker's docs recommend pinning, and Rails pins backing images by major version. Our siblings pin
  exact versions (`apache/kafka:3.9.0`, `qdrant/qdrant:v1.20.0`). **Diverges from Microsoft; matches
  our siblings and Docker.** The administration connection on 5300 is Microsoft's documented form.
- **Developer impact:** `docker compose up` pulls SQL Server and orphans the old `sqledge` container
  (`--remove-orphans`), which the upgrade guide says. Request-reply and `/health` work locally, and
  a reply inbox no longer fails after 3.6 to 6.6 s. A deployed member is unchanged.
- **Test home:** `test/unit/workspace/transport.test.ts` (pins, ports, the replies topic, the note);
  `test/unit/workspace/k8s.test.ts`: a table over every broker arm asserting that no ConfigMap entry
  carries an emulator value, i.e. no `PUBSUB_EMULATOR_HOST`, no `UseDevelopmentEmulator`, no
  `SAS_KEY_VALUE` (it fails on `develop` for `pubsub` and `service-bus`), while Compose still sets
  them; `test/unit/commands/workspace-ops.test.ts`: a Pub/Sub member deploys without
  `PUBSUB_EMULATOR_HOST` in its Secret, and a Service Bus member without
  `SERVICE_BUS_CONNECTION_STRING` is refused by name; `check:deploy --workspace` deploys a `pubsub`
  workspace member and asserts, with `kubectl get configmap <m>-transport -o json` and
  `kubectl exec … env`, that the pod has no `PUBSUB_EMULATOR_HOST` (the pod need not be ready). It
  also runs the Service Bus half (kept by the maintainer, 2026-11-27): a `service-bus` member with
  no `SERVICE_BUS_CONNECTION_STRING` in `k8s/secrets/<m>/.env` is refused by name before anything is
  applied. With a placeholder value set, the applied `<m>-transport` ConfigMap carries no
  `UseDevelopmentEmulator`, no `SAS_KEY_VALUE` and no `sb://servicebus`, and the pod's environment
  takes the Secret's value; `test/unit/broker-flags.test.ts` and
  `test/unit/generated-guidance.test.ts` (dotenv rows, conditional spread); a guarded e2e in
  `test/e2e/broker-scaffold-e2e.test.ts`, run against the he-sb emulator
  (`SERVICE_BUS_CONNECTION_STRING` set): a scaffolded Service Bus project completes `request()`
  three times, and `/health` reads `reachable: true`. It skips in CI, which has no emulator. The
  local run is required, and its output goes in the PR's evidence.

### 3.17 Generated output and the scaffold-and-boot gate

Every decision that changes generated output (§3.1–§3.3, §3.5–§3.9, §3.15, §3.16) names a booted
row, in `scaffold-runs-e2e.test.ts` or in the deploy gate (`check:deploy --workspace`) where the
proof needs Docker or kind. §3.9's proof is `docker compose config` (naming only, stated there). The
§3.1 row runs over every template `adopt` accepts (`rest`, `microservice`, `full-stack`, the
template-less host and the class-based style), not only `rest`. The brief requires each new row to
fail on unfixed source first.

### 3.18 Design security review

Three decisions cross a trust boundary, so the milestone is **security-audited on the committed tree
before it merges**, by a freshly spawned agent, following `.roo/skills/security-audit/SKILL.md`. The
PR carries the audit record. The obligations the audit probes:

- **§3.5, form-CSRF exemption.** Only the member's own procedure, health and reflection paths are
  exempt. A form POST to every other path, including a page route with a dot in its first segment,
  is still 403 without a token. Positive control: a Connect call at the root passes.
- **§3.12, writing through links.** No command writes outside the workspace through a member link or
  `--dir`. Negative controls: the five commands with a link member.
- **§3.15 and §3.16, values in Secrets and environments.** Only empty declared keys reach the
  operator Secret file. No emulator endpoint or credential (`PUBSUB_EMULATOR_HOST`, `SAS_KEY_VALUE`,
  `UseDevelopmentEmulator`, the 5300 string) reaches the Kubernetes ConfigMap or `k8s/members.yaml`,
  for any broker arm. The admin string is not logged.
- **§3.13, interruption.** An interrupted deploy prints no Secret value, and leaves no Secret file
  half-written.

### 3.19 Compared with — sources

Primary sources, fetched 2026-11-27 (full notes and quotations in the session notes'
`m143d-framework-survey.md`):

- conversion: docs.nestjs.com/cli/monorepo and nest-cli `src/lib/sub-app/sub-app.factory.ts`; nx.dev
  "adding to an existing project" and Nx `packages/nx/src/command-line/import/import.ts`;
  angular.dev/reference/configs/file-structure;
- interruption: Nx `packages/nx/src/utils/exit-codes.ts` and `tasks-runner/run-outcome.ts`; npm
  `@npmcli/run-script` `lib/signal-manager.js` and `lib/run-script-pkg.js`; Turborepo
  `crates/turborepo-process/src/child/shutdown.rs` and
  `crates/turborepo/tests/graceful_shutdown_test.rs`; cargo
  `crates/cargo-util/src/process_builder.rs` (`exec_replace`);
- symlinks: git `pathspec.c`, `builtin/mv.c`, `builtin/update-index.c`, `apply.c`; Nx
  `packages/nx/src/generators/tree.ts`; Angular `packages/angular_devkit/core/node/host.ts`; Thor
  `lib/thor/actions/create_file.rb`;
- Compose and deploy: docs.docker.com/compose/how-tos/project-name and Compose `pkg/api/api.go`;
  kamal-deploy.org configuration (proxy, roles); `helm create`'s `values.yaml`;
- gRPC: github.com/grpc/grpc `doc/PROTOCOL-HTTP2.md`; connectrpc.com/docs/web/choosing-a-protocol;
  docs.nestjs.com/microservices/grpc; learn.microsoft.com/aspnet/core/grpc/aspnetcore;
  kubernetes.io/blog/2018/11/07/grpc-load-balancing-on-kubernetes-without-tears;
  grpc.io/blog/grpc-load-balancing;
- Service Bus:
  learn.microsoft.com/azure/service-bus-messaging/test-locally-with-service-bus-emulator;
  `Azure/azure-service-bus-emulator-installer` `Docker-Compose-Template/docker-compose-default.yml`
  and `docker-compose-standalone-emulator.yml`;
  mcr.microsoft.com/v2/azure-messaging/servicebus-emulator/tags/list;
- pinning: docs.docker.com/build/building/best-practices; Rails' generated Dockerfile and
  `database.rb` compose templates; create-t3-app's compose;
- NATS: docs.nats.io/learn/jetstream/publishing; ADR-22 (from search results, not opened).

Not verified: whether Connect's `baseUrl` accepts a path prefix (irrelevant after §3.5), how cargo
forwards Ctrl-C to rustc, and NATS's 503 status in ADR-22.

## 4. Exported surface — every symbol names its consumer

**Breaking for implementors:** none in TypeScript; no `src/index.ts` export of any package changes.
Generated-output breaks, listed under BREAKING in `CHANGELOG.md` and in `docs/upgrading.md`, ship in
minor `0.14.0`:

- workspace gRPC members move from `/grpc` to the root (§3.5);
- Compose project names and local image tags change (§3.9);
- `adopt` refuses Workers (§3.4);
- a hand edit to `k8s/members.yaml` makes deploy refuse, and the probe paths move into
  `setu.workspace.json` (§3.8);
- member configs call `discoveryOptions()` (§3.7);
- the Service Bus SQL sidecar changes image from the retired Azure SQL Edge (§3.16).
- the `<member>-transport` ConfigMap no longer carries emulator values (both halves kept by the
  maintainer, 2026-11-27; `CHANGELOG.md` BREAKING entry and a `docs/upgrading.md` note naming the
  Secret key to add), so a deployed Service Bus member needs `SERVICE_BUS_CONNECTION_STRING` in its
  Secret, and deploy refuses without it (§3.16).

| Exported symbol                             | Kind | Consumer / real code path that READS it                                                                                                                 |
| ------------------------------------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Nothing new from any package `src/index.ts` | —    | New symbols are internal to `packages/cli` (`refuseSymlinkedMember`, the manifest `deploy` and `name` fields); `discoveryOptions` is in GENERATED code. |

### 4.1 Options — every option names its consumer

| Option                                                        | Consumer                                                         | Behavior (per implementation)                                                                |
| ------------------------------------------------------------- | ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `setu.workspace.json` `name`                                  | `workspace/compose.ts`, `workspace/k8s.ts`, `deploy-manifest.ts` | Compose project default, image tag prefix, placeholder regex.                                |
| `setu.workspace.json` member `deploy.*` (OD4 A)               | `workspace/k8s.ts`, `workspace/compose.ts`                       | Absent field → today's literal; invalid → named refusal; unknown → one warning.              |
| `SETU_DISCOVERY` (generated env, OD3 A)                       | generated `src/discovery/services.ts`                            | `dns` → SRV arm over headless Services; anything else → static map.                          |
| `SERVICE_BUS_ADMIN_CONNECTION_STRING` (generated, local only) | rendered `MessagingPlugin` Service Bus options                   | Set → `adminConnectionString`; unset → omitted, the plugin falls back to `connectionString`. |
| `SERVICE_BUS_ADMIN_PORT` (Compose)                            | `docker/compose.yaml`                                            | Host port for 5300, default 5300.                                                            |

## 5. Implementation files

| File (under `packages/cli/src` unless marked)                                                                                                                               | Purpose                                                                                                  |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `packages/cli/src/index.ts`                                                                                                                                                 | Unchanged.                                                                                               |
| `workspace/adopt.ts`, `commands/adopt.ts`                                                                                                                                   | §3.1, §3.3, §3.4, §3.9 `name`.                                                                           |
| `workspace/compose.ts`                                                                                                                                                      | §3.2 preload, §3.8 healthcheck, §3.9 name and tags, §3.10 text, §3.16 Compose-only env.                  |
| `workspace/k8s.ts`, `workspace/deploy-manifest.ts`                                                                                                                          | §3.7 headless Services and env, §3.8 values, §3.9 placeholder, §3.16 no emulator value in the ConfigMap. |
| `workspace/manifest.ts`                                                                                                                                                     | §3.8 `deploy`, §3.9 `name`: types, parsing, errors, warnings, render.                                    |
| `workspace/transport-module.ts`, `workspace/member-host.ts`, `workspace/rewire.ts`, `workspace/rpc.ts`                                                                      | §3.5, §3.6, §3.7 config call, §3.11 shared notice, §3.14 scan.                                           |
| `workspace/discovery-module.ts`, `templates/full-stack.ts`                                                                                                                  | §3.7 `discoveryOptions()`.                                                                               |
| `workspace/transport.ts`, `templates/broker.ts`                                                                                                                             | §3.16; §3.9 standalone `name:`.                                                                          |
| `workspace/operator-secrets.ts`, `workspace/root-files.ts`, `commands/app.ts`                                                                                               | §3.15; §3.11.                                                                                            |
| `commands/workspace.ts`, `commands/workspace-ops.ts`, `utils/run-command.ts`                                                                                                | §3.13; §3.8 drift refusal.                                                                               |
| `utils/symlinked-member.ts` (new), `commands/agents.ts`, `commands/add.ts`, `commands/generate.ts`, `commands/sync.ts`, `commands/client.ts`, `commands/build.ts`, `cli.ts` | §3.12; §3.8 root `sync`; §3.9 `add`'s printed `name:` line; §3.11 `add`'s notice.                        |
| `templates/project-files.ts`                                                                                                                                                | §3.10 caller passes the kind.                                                                            |
| `apps/*/.dockerignore`, `apps/grpc-workspace/**` (regenerated files, plus the four hand-written files in §3.5)                                                              | §3.5, §3.7, §3.9, §3.10.                                                                                 |
| `scripts/check-deploy.ts` (including the `image: (billing                                                                                                                   | orders):dev`pattern at`:916`), `test/deploy-gate.test.ts`                                                | `--workspace`: adopted member, preload, replicas/limit, two-pod spread, no seeded keys. |
| `packages/cli/README.md`; `docs/messaging-emulators.md` (C2 sentences), `docs/cli.md:829`, `docs/examples.md:602`                                                           | §2; §3.5.                                                                                                |
| `CHANGELOG.md`, `docs/upgrading.md`, `ROADMAP.md`, `CLAUDE.md`                                                                                                              | Letter entries; C1.                                                                                      |

## 6. Test plan (every `src/` file mapped; per-file 90% bar)

| Test file                                                                                                                         | src covered                                                                                                     | Key assertions                                                                                                                                                                                                                                                |
| --------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `test/unit/adopt-command.test.ts`                                                                                                 | `commands/adopt.ts`, `workspace/adopt.ts`                                                                       | §3.1 moves; §3.3 module written and lines printed per host; §3.4 refusal replaces the L3 test; §3.9 `name`.                                                                                                                                                   |
| `test/unit/workspace/compose.test.ts`, `test/unit/dockerfile.test.ts`                                                             | `workspace/compose.ts`                                                                                          | §3.2 `createOnly` preload; §3.8 healthcheck; §3.9 names and tags; §3.10 text per kind; §3.16 Compose-only env.                                                                                                                                                |
| `test/unit/workspace/k8s.test.ts`, `test/unit/k8s-manifest.test.ts`, `test/unit/workspace/deploy-manifest.test.ts`                | `workspace/k8s.ts`, `workspace/deploy-manifest.ts`                                                              | §3.7 headless Services and env; §3.8 values; §3.9 placeholder and regex; §3.16 broker-arm table: no emulator value in any ConfigMap.                                                                                                                          |
| `test/unit/workspace/manifest.test.ts`                                                                                            | `workspace/manifest.ts`                                                                                         | `deploy` round trip, named refusal, warning; `name` slug grammar.                                                                                                                                                                                             |
| `test/unit/workspace/transport-module.test.ts`, `member-host.test.ts`, `rewire.test.ts`                                           | `transport-module.ts`, `member-host.ts`, `rewire.ts`, `rpc.ts`                                                  | §3.5 mount and exclusions; §3.6 discovery added, manifest gains the package, refusal line; §3.2 flag kept; §3.14 warnings.                                                                                                                                    |
| `test/unit/workspace/discovery-module.test.ts`                                                                                    | `workspace/discovery-module.ts`, `templates/full-stack.ts`                                                      | §3.7 choice by `SETU_DISCOVERY`.                                                                                                                                                                                                                              |
| `test/unit/workspace/transport.test.ts`, `test/unit/broker-flags.test.ts`, `test/unit/generated-guidance.test.ts`                 | `workspace/transport.ts`, `templates/broker.ts`                                                                 | §3.16 pins, ports, replies topic, dotenv rows, conditional spread, note; §3.9 standalone `name:`.                                                                                                                                                             |
| `test/unit/workspace/operator-secrets.test.ts`, `test/unit/workspace/root-files.test.ts`, `test/unit/app-command.test.ts`         | `operator-secrets.ts`, `root-files.ts`, `commands/app.ts`                                                       | §3.15; §3.11 three cases and the three entry points.                                                                                                                                                                                                          |
| `test/unit/commands/workspace-ops.test.ts`, `test/unit/utils/run-command.test.ts`                                                 | `workspace-ops.ts`, `workspace.ts`, `utils/run-command.ts`                                                      | §3.13 exit 130, message, no later step, child sent SIGINT; §3.8 drift refusal.                                                                                                                                                                                |
| `test/unit/symlinked-member.test.ts` (new), `test/unit/commands/agents.test.ts`, the add/generate/sync/client/build command tests | `utils/symlinked-member.ts`, `agents.ts`, `add.ts`, `generate.ts`, `sync.ts`, `client.ts`, `build.ts`, `cli.ts` | §3.12 table over the five commands.                                                                                                                                                                                                                           |
| `test/unit/sync-command.test.ts`                                                                                                  | `commands/sync.ts`                                                                                              | §3.8 root sync regenerates deployment files.                                                                                                                                                                                                                  |
| `test/unit/templates/project-files.test.ts`                                                                                       | `templates/project-files.ts`                                                                                    | §3.10 standalone `.dockerignore` text.                                                                                                                                                                                                                        |
| `test/grpc-workspace-example.test.ts`                                                                                             | `apps/grpc-workspace`                                                                                           | §3.5 regenerated example matches.                                                                                                                                                                                                                             |
| `test/e2e/scaffold-runs-e2e.test.ts`                                                                                              | generated output                                                                                                | §3.1 (every template), §3.3, §3.5 rows; each fails on `develop` source.                                                                                                                                                                                       |
| `test/e2e/workspace-grpc-node-e2e.test.ts`                                                                                        | generated output                                                                                                | §3.6 rest caller completes a call; §3.5 raw `application/grpc` health at the root.                                                                                                                                                                            |
| `test/e2e/sigint-scaffold.test.ts`                                                                                                | `workspace-ops.ts`                                                                                              | §3.13 with a slow fake `docker` on `PATH`.                                                                                                                                                                                                                    |
| `test/e2e/broker-scaffold-e2e.test.ts` (guarded)                                                                                  | generated output                                                                                                | §3.16 three `request()` round trips, `/health` reachable.                                                                                                                                                                                                     |
| `scripts/check-deploy.ts --workspace`, `test/deploy-gate.test.ts`                                                                 | generated deploy                                                                                                | §3.1/§3.2 adopted member builds; §3.7 both pods answer, HTTP sibling still resolves; §3.8 replicas, limit; §3.15; §3.16 Pub/Sub pod without `PUBSUB_EMULATOR_HOST`; Service Bus refused without its Secret key and its ConfigMap free of the emulator string. |

## 7. Verification gates

```bash
git branch --show-current   # MUST be feat/m143d-adopt-workspace-output
pnpm run check:plan
pnpm run fmt:check
pnpm run lint
pnpm run check
pnpm run test:tooling
/home/dkpaul91/.local/bin/setu-suite-queue pnpm test:coverage cli    # ANSI-stripped per-file table
/home/dkpaul91/.local/bin/setu-suite-queue pnpm run ci:local         # once, on the final commit
/home/dkpaul91/.local/bin/setu-suite-queue pnpm run check:deploy --workspace
pnpm run test:deno-lane
pnpm run release:publish --dry-run
pnpm run release:verify 0.13.0
```

Then the committed-tree security audit (§3.18) by a freshly spawned agent, on the commit the PR will
merge, after code review and docs-claims.

## 8. Risks & mitigations

- Moving gRPC members to the root changes every generated caller → `transport-module.ts` is
  CLI-owned and regenerated; `apps/grpc-workspace` and its hand-written files change in the same PR,
  and its example test and e2e are the proof.
- SQL Server 2022 CU28 with emulator 2.0.1 → proved on the throwaway pair before the pin lands; if
  the proof fails, the decision goes back to the maintainer.
- OD3 A's SRV lookups are proved on Node in kind only → Bun and Deno members are covered by unit
  tests of the rendered options. Their resolvers' SRV support is a stated limit in the PR, not a
  claim.
- OD4 A's drift refusal could fire on a formatter change to `k8s/members.yaml` → the comparison is
  made after the same formatting the writer applies.
- The NATS scan reads source as text → it warns and never refuses, and only in messaging files.

## 9. Out of scope

- The `grpc-plugin` README half of V13-24 (M143c, #618).
- `setu check` flagging a gRPC client without discovery (M143g, hand-over).
- Pinning the other backing images (V12-114, product defect).
- The rest of `docs/messaging-emulators.md` and every other `docs/` page (M143n).
- Proof on real Azure Service Bus or a real cloud cluster: closed against the emulator and kind.
