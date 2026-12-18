# CLI: Workspaces

`setu new <name> --workspace` creates a repository that holds more than one deployable service. This
page covers adding members, the shared broker and RPC style, and building and deploying every
member's image.

## Monorepos

One repository, many deployable services. The root is an npm workspace by default (and under
`--runtime bun`) and a Deno workspace under `--runtime deno`; each member is a full project with its
own manifest and its own port.

```bash
setu new acme --workspace                          # the root, no member yet
setu new acme --workspace --port 4100              # base port for its members
setu new acme --workspace --broker redis           # the bus every member shares
setu new acme --workspace --runtime deno           # a Deno workspace instead of npm workspaces
cd acme
setu generate app orders --template microservice    # apps/orders
setu generate app billing --template microservice   # apps/billing
```

```
acme/
├── package.json            # "workspaces": ["apps/*"]   (deno.json on the Deno arm)
├── setu.workspace.json     # members, their ports and RPC styles, the broker, the runtime
├── scripts/dev.mjs         # the root `dev` runner: starts every member (dev.ts on Deno)
├── docker/                 # a Compose stack for the members
├── k8s/                    # members.yaml: a Deployment and two Services per member (`<member>` and `<member>-pods`), plus a `<member>-transport` ConfigMap when the broker has connection defaults
└── apps/
    ├── orders/
    └── billing/
```

The root declares its members by **glob** — `"workspaces": ["apps/*"]` in `package.json`, or
`"workspace": ["./apps/*"]` in a Deno root — so adding one rewrites no manifest and `npm install`
(or `deno install`) reaches every member. Framework pins live in each member's own manifest rather
than at the root, because plugin detection reads one directory's manifest and never walks up —
root-only pins would make every gated schematic refuse inside a member.

The run-all command is `npm run dev` (`bun run dev`, or `deno task dev` on a Deno root). Under
`--runtime deno` the root is a `deno.json` and the members are Deno projects. Everything else about
a workspace is the same. See [Node and Bun workspaces](../PUBLIC_API.md#node-and-bun-workspaces).

Ports come from `setu.workspace.json` and are allocated above the highest one in use, so adding a
name that sorts earlier cannot move a running service's port.

### Workspace name, member names and deploy settings

`WorkspaceManifest.name` records the Compose project name. A legacy manifest without it derives the
name from the root directory's basename, and the next write records it. Slugging lower-cases the
basename, drops characters outside lower-case ASCII letters, digits, `_` and `-`, drops leading and
trailing separators, preserves a single `_`, a double `__`, and hyphen runs, and collapses other
separator runs to `-`; `setu-workspace` is the fallback when nothing remains. A recorded name
outside the combined Compose/Docker grammar is refused rather than re-slugged.

`WorkspaceMember.name` is the member's directory under `apps/` and its service name. It must already
be its normalized kebab-case identifier and a safe path segment. A workspace member also may not end
in `-pods` and may be at most 58 characters, so its generated `<member>-pods` Service is a unique
Kubernetes DNS label.

Each member may carry a `deploy` object in `setu.workspace.json`. An absent field keeps its default.

| Field                                                            | Accepted value                                                                                                                                                                                                                                                                     | Default            |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ |
| `replicas`                                                       | A safe integer from 1 through 2147483647.                                                                                                                                                                                                                                          | `1`                |
| `resources.cpuRequest`                                           | A Kubernetes quantity in a narrow form: one to 19 digits, optionally a point and one to three decimals, then an optional suffix (`Ki` to `Ei`, `m`, `k`, `M`, `G`, `T`, `P`, `E`), with no exponent; zero, or a whole number of thousandths (at least `1m`), at most 2^63-1 cores. | `50m`              |
| `resources.memoryRequest`                                        | The same grammar; a whole number of bytes up to 2^63-1, at most the effective `resources.memoryLimit`.                                                                                                                                                                             | `128Mi`            |
| `resources.memoryLimit`                                          | The same grammar; a whole number of bytes up to 2^63-1, at least the effective `resources.memoryRequest`.                                                                                                                                                                          | `512Mi`            |
| `readiness.path` / `liveness.path`                               | A leading slash followed by letters, digits, `.`, `_`, `~`, `/` or `-`; read only where HTTP probes render (`healthProbes: true`); on any other member it is ignored, with a warning.                                                                                              | `/ready` / `/live` |
| `readiness.initialDelaySeconds` / `liveness.initialDelaySeconds` | An integer from 0 through 2147483647.                                                                                                                                                                                                                                              | `2` / `10`         |
| `readiness.periodSeconds` / `liveness.periodSeconds`             | An integer from 1 through 2147483647.                                                                                                                                                                                                                                              | `5` / `10`         |
| `healthcheck.interval` / `healthcheck.startPeriod`               | An integer immediately followed by `ms`, `s`, `m` or `h`, at most 2^63-1 nanoseconds (`2562047h`). Compose renders a healthcheck only for a member with `healthProbes: true`; on any other member `healthcheck` is ignored, with a warning.                                        | `5s` / `30s`       |
| `healthcheck.retries`                                            | An integer from 1 through 2147483647.                                                                                                                                                                                                                                              | `10`               |

An invalid known value refuses the whole manifest with `invalid-deploy-setting`, the exact field
path and its requirement. An unknown key, at any level, is ignored and kept in `setu.workspace.json`
until you fix or remove it, with one warning per unknown key, per run, from the commands that
rewrite or deploy workspace files: `setu sync`, `setu generate app`,
`setu workspace ports --reallocate`, `setu workspace broker`, `setu workspace rpc`,
`setu workspace build`, `setu workspace deploy`, `setu devtool enable`, and `setu add` when it
rewrites them; the renderers do not read it, and a known key with an invalid value still refuses.

The generated discovery module exports `discoveryOptions()`. It returns the static sibling map for
Compose and local runs, and the SRV arm over each `<member>-pods` headless Service when
`SETU_DISCOVERY=dns`; `POD_NAMESPACE` comes from the downward API.

### Broker and RPC style

Two choices decide how members talk, and they are recorded in different places:

- **The broker** is the bus every member publishes to and consumes from: `memory` (the default,
  which never leaves one process), `redis`, `rabbitmq`, `nats`, `kafka`, `pubsub` or `service-bus`.
  It is the workspace's, chosen with `setu new --workspace --broker <name>` (and
  `--broker-url <url>` for an endpoint other than the local default), because members can only meet
  on a bus they share. The job queue follows it wherever the queue supports that backend (`redis`,
  `rabbitmq`).
- **The RPC style** is how a member is called: `http`, or `grpc`, which co-serves Connect/gRPC at
  the root on the same port. It is the member's own, chosen with
  `setu generate app <name> --rpc grpc`, because an HTTP member and a gRPC member still reach each
  other over HTTP through the discovery map. The
  [grpc-workspace example](./examples.md#grpc-workspace) shows an HTTP member calling a gRPC one.

<!-- version:history -->

`--transport` and `--transport-url`, the 0.11.0 flags, no longer exist; both are refused with a
pointer to these flags.

Each member carries a CLI-owned `src/transport/index.ts`, regenerated from `setu.workspace.json`.
Its `setu.config.ts` calls it instead of holding literal options:
`RuntimePlugin({ ...runtimeOptions(), <its options> })` (`{ http2: true }` for a member that serves
gRPC, so Node callers reach it over HTTP/2), `MessagingPlugin(messagingOptions())`,
`...queueOptions()` inside `QueuePlugin`, and `...transportPlugins()` in the plugin list (a
full-stack member passes `runtime: runtimeOptions()`, `messagingOptions(config)` and
`queueOptions(config)` to its starter and registers `transportPlugins()` after it). The config's
calls are the same on every broker and style, so changing either regenerates the module and leaves
the config alone.

Per-client gRPC options go in the config, not the module, for the same reason: `setu sync` rewrites
the module, so an interceptor written into it would be lost on the next sync. While the member
serves gRPC or calls a gRPC target — and only then — `transportPlugins()` takes `{ grpc }`:
`GrpcPlugin` options without `serve`, merged over the generated ones, with `clients` merged per
target. The config passes them where sync never looks:
`...transportPlugins({ grpc: { clients: { billing: { interceptors: [log] } } } })`. `serve` is not
among them: `setu workspace rpc` owns whether a member serves gRPC. A member that neither serves nor
calls gRPC gets a zero-parameter `transportPlugins()`, so `setu workspace rpc` refuses to switch a
member off gRPC — or to take a caller's last gRPC target away — while anything it would leave behind
still passes options. The check reads the config's parse tree and fails closed: any
`transportPlugins` reference it cannot follow (an aliased binding kept in a `const`, a dynamic
import, a computed member), or a config it cannot parse, refuses as much as a call that passes
options does, and so does any other `src/**` file that mentions `transportPlugins` at all. The
refusal names the file and line and asks to remove the argument from the `transportPlugins()` call —
the config must keep reading its transport module. `--force` overrides these refusals. Existing
members get the parameter on their next `setu sync` when their wiring has it; calling
`GrpcPlugin(...)` a second time in the config still throws `Duplicate plugin name`, so this
parameter is the way.

```bash
setu workspace broker redis                     # every member, Dockerfile, Compose, k8s, README section
setu workspace broker redis --broker-url redis://cache:6379
setu workspace broker redis --redis-client node-redis
setu workspace rpc orders grpc                  # one member
setu workspace rpc orders http --dry-run        # print the plan, write nothing
```

`setu workspace broker nats` warns once per string literal whose topic NATS would refuse, in `src/`
and `setu.config.ts`, naming the file and line, then goes ahead. Only files that import
`@setu-ts/messaging-plugin` or name `CAPABILITIES.MESSAGING` are scanned, and only string literals
in them; a topic held in a constant or built at run time is not guessed at. An in-process event name
in a scanned file is read too.

<!-- version:history -->

A change rewrites the files the CLI owns — each affected member's module and the manifest, and for a
broker change also the Dockerfile, `.dockerignore`, the Compose stack, the Kubernetes objects, and
the README section between `<!-- setu:transport -->` markers — and merges the packages the new
choice loads into each member's manifest. It never removes a package or a file: packages a member's
transport module no longer uses, and files the old choice needed, are listed. The proto toolchain,
the node-redis helper and, on a broker change, each Node member's telemetry preload are written only
when absent. It never writes `setu.config.ts`: a config that does not call the module (one written
before 0.12.0, or edited by hand) is refused, nothing is written, and the lines to add are printed.
`setu sync` writes the module itself, so run it first.

A change that would leave code depending on what it removes is refused, naming each `file:line`:
leaving a broker while source still reads its variable (`REDIS_URL` for a cache added with
`setu add cache`, whose Compose service would disappear), or leaving gRPC while source still
resolves `CAPABILITIES.GRPC`, imports `@setu-ts/grpc-plugin`, or imports from `src/gen/`. `--force`
goes ahead and prints them as warnings. Inside a member, `setu add grpc` is the same operation as
`setu workspace rpc <member> grpc`, and `setu add messaging` / `setu add queue` call the module
rather than writing a literal.

Each member also records `inspectPort`, and a full-stack member records `vitePort`. Development
ports are allocated from `devBasePort`, or `basePort + 2000` when it is absent. Application,
devtool, inspector and Vite allocation all skip every port recorded in the manifest. All port fields
must be integers from 1 through 65535; set a lower `devBasePort` if the default range would exceed
that limit.

A member's `start:debug` binds its inspector at `127.0.0.1:<inspectPort>`. Full-stack `dev.ts`
imports `SERVICE_PORT` and `VITE_PORT` from discovery; standalone projects retain their environment
defaults. `ports --reallocate` discards old development ports before assigning new ones and updates
a debug script only when its old inspector token occurs exactly once. Otherwise it prints the token
to set and leaves that script unchanged. Adoption similarly replaces one bare `--inspect` token, and
rewrites a full-stack `dev.ts` only when it matches the standalone rendering.

### The discovery map

Every member carries a CLI-owned `src/discovery/services.ts`, regenerated for **all** members on
each `setu generate app`:

```typescript
/** The port this workspace member binds. */
export const SERVICE_PORT = 3000;

/** Every OTHER member of this workspace, by service name. */
export const SERVICE_ENDPOINTS = {
  // The generated file reads the BILLING_HOST environment variable first.
  billing: [{ host: '127.0.0.1', port: 3001 }],
};
```

Each sibling's host falls back to `127.0.0.1`, which is right only while every member runs on one
machine, so it is overridable per service through `<MEMBER>_HOST`. The generated Compose stack sets
those variables to the siblings' service names, because inside a container loopback is the container
itself.

`main.ts` binds `SERVICE_PORT` and `setu.config.ts` registers
`ServiceDiscoveryPlugin(discoveryOptions())`, which returns the `SERVICE_ENDPOINTS` map unless
`SETU_DISCOVERY=dns`, so the port a member binds and the port its siblings dial are one datum rather
than two that drift. The self-entry is excluded deliberately: a self-address invites a service to
route a request back into its own process.

This is the **local development** topology. A deployed one comes from a real provider arm —
`consul`, `kubernetes` or `dns` — not from this file. See
[`@setu-ts/service-discovery-plugin`](./plugins.md#setu-tsservice-discovery-plugin).

### Adopting an existing project

```bash
setu adopt --name orders --port 8101
```

Converts a generated single-service project into a workspace whose first member is that project. It
moves only the entries the CLI emits, so `.git`, CI configuration and the lockfile stay at the root;
records whether the project's dependencies declare health and metrics support; moves the configured
dotenv pair when its path is a single segment; and rewrites `main.ts` to bind the port the workspace
allocated it. A multi-segment `envFilePath` is left in place and the step to move it by hand is
printed.

Before either a dry run or a real run changes anything, `adopt` refuses a move/write overlap: a
planned write that would overwrite a file the conversion is about to move — it lists every collision
first. It exits 1, writing nothing, names the project's source file and its destination and says
`Move or rename the project's file, then run setu adopt again.`

Before the first move `adopt` also refuses a write target, manifest, runtime marker, config or
plugin manifest that it reads and cannot inspect, a malformed manifest, and move sources that are
not regular files; each names the file (`Failed to inspect existing files: <path> (<reason>)`) and
exits 1, where some of these exited 0 before. A planned write or move target, or a move source,
reached through any symbolic link inside the project is refused with its own message
(`<path> resolves to <real> through a symbolic link; Setu will not read or write through links inside a project. Replace the link with the files it points at, or remove it, then run this again.`);
that refusal already exited 1 before. Adopt moves files of any size: where the filesystem renames,
the journaled transaction undoes the move by renaming back — refusing and reporting it instead if
something now occupies the original path — and the bytes are never read: an unreadable file moves
too, because rename never reads it. Only a move across devices falls back to a copy, which needs a
readable file of at most 1 MiB, and a dry run cannot tell that a move crosses devices: it can print
`would move` for a file the real run then refuses and rolls back — keep such assets on the same
device as `apps/`.

On a Bun project, `adopt` writes the workspace's root `bunfig.toml`, replacing the one `setu new`
generated. It keeps one whose `[install]` table already has `linker = "hoisted"`, a finite positive
`minimumReleaseAge` and every `@setu-ts` package in `minimumReleaseAgeExcludes`, and otherwise
refuses before the first move, naming the first setting that is missing or wrong, or why the file
cannot be read as TOML.

### Refusals

`generate app` outside a workspace names `setu new <name> --workspace`. A duplicate member names the
directory it already has. A member's runtime is the workspace's, so `generate app --runtime` is
refused when it **disagrees** with the root rather than when it is not Deno — members share one
manifest and one lockfile, and the root is what installs them. `--template full-stack` takes the
workspace broker through its starter's `messaging` and `queue` options. A broker with no queue arm
leaves the queue in memory. Deno roots need `nodeModulesDir: "auto"` for the frontend build; the
command plans that setting when absent and refuses a conflicting existing value.

`new --workspace` refuses `--template` rather than ignoring it, and refuses
`--runtime cloudflare-workers` — each Worker is its own deploy unit with its own `wrangler.toml`, so
several in one repository are several deployments rather than members of one.

## Workspace images (`setu workspace build` and `setu workspace deploy`)

Both commands run from a workspace root and read `setu.workspace.json`; both accept `--dir <path>`
(the workspace root, default the current directory). `build` produces one image per member and never
pushes:

```bash
setu workspace build --tag <tag> --registry <prefix> --dry-run
```

- `--tag <tag>` — image tag; default the short commit, or `<commit>-dirty-<UTC time>` with changes.
- `--registry <prefix>` — name images `<prefix>/<member>:<tag>`.
- `--build-arg <KEY=VALUE>` — passed to every image, repeatable (for example
  `NPM_CONFIG_REGISTRY=<url>`).
- `--network <name>` — network for the build steps, such as `host` for a registry on localhost.
- `--dry-run` — print the builds, run nothing.

`deploy` builds, ships and applies, then waits for each rollout:

```bash
setu workspace deploy --context <name> --namespace <name> --registry <prefix> \
  --timeout 300s --pull-secret <name>
```

- `--context <name>` — kubectl context; default the current one.
- `--namespace <name>` — namespace to deploy into; default the workspace directory name.
- `--registry <prefix>` — push images there; required unless the context is `kind-<cluster>`.
- `--timeout <duration>` — rollout wait per member, such as `300s` or `5m`; default `120s`.
- `--pull-secret <name>` — an existing registry Secret in that namespace, repeatable.
- `--tag`, `--build-arg` and `--network` as for `build`.
- `--dry-run` — check everything and print the plan, change nothing.

Without `--pull-secret`, deploy applies the namespace itself. With it, deploy first checks that the
namespace and each Secret exist, refusing a missing one with the `kubectl` recipe, a Secret whose
type is neither `kubernetes.io/dockerconfigjson` nor `kubernetes.io/dockercfg`, and a
`k8s/members.yaml` that already declares `imagePullSecrets`. Every deploy, dry runs included, also
asks `kubectl auth can-i get` for each member Secret before building, because it reads each one back
after the rollout, and refuses naming the Secret when the answer is no. See
[An authenticated registry](./deployment.md#an-authenticated-registry) for the walkthrough.

### Building, testing and deploying every member

<!-- version:history -->

Since 0.11.0, a workspace root builds, tests and deploys every member from one place. The commands
read `setu.workspace.json` when they run, so a member added later is included without editing
anything.

```bash
setu workspace build                  # one image per member: <member>:<short commit>
setu workspace deploy --dry-run       # every check, and the plan, with nothing changed
setu workspace deploy                 # build, ship, apply k8s/, wait for each rollout
```

<!-- version:history -->

A workspace created with 0.11.0 or later also has root `build` and `deploy` scripts (Deno: tasks)
and, on npm and Bun, a root `test` script. It is the package manager's own recursion —
`npm run test --workspaces --if-present` or `bun run --filter '*' test` — so `npm test` runs every
member and library that has tests and fails if any fails. A Deno root has no `test` task: Deno's
recursion includes the root, so such a task would call itself without end. Run
`deno task --recursive test` from the root instead. An older root keeps its scripts; run the
commands above, or add the entries yourself.

`build` runs `docker build -f docker/Dockerfile --build-arg MEMBER=<member>` from the root for each
member, always passing the optional `NPMRC` build secret. `--tag` replaces the default tag (the
short commit; `<commit>-dirty-<UTC time>` with uncommitted changes, so each deploy of new edits
rolls out; or `build-<UTC timestamp>` outside git). `--registry <prefix>` names the images
`<prefix>/<member>:<tag>`; `build` itself never pushes. `--build-arg KEY=VALUE` (repeatable) and
`--network <name>` are passed to every build — for a registry other than npm, pass
`--build-arg NPM_CONFIG_REGISTRY=<url>`, and keep its token in `NPMRC`, never in a build argument.

`deploy` decides everything before it changes anything:

<!-- version:history -->

- **Secrets.** A member's variables are the names its committed `.env.example` declares, less those
  the generated manifest already sets (sibling hosts, the transport URL). Their values go in
  `k8s/secrets/<member>/.env`, read with the same parser as the app's `.env`. Deploy refuses, naming
  every missing variable, and refuses a values file that git tracks. Each member with values gets a
  `<member>-env` Secret, applied with `kubectl apply --server-side --force-conflicts` from stdin
  (deploy owns that Secret, so it takes over keys an earlier hand-made one set) with base64 `data:`
  — a client-side apply would store every value in plaintext in an annotation. Generated Deployments
  read it through `envFrom`; explicit `env:` entries still win. A broker's connection defaults are
  in a generated `<member>-transport` ConfigMap listed before the Secret, so a Secret value
  overrides them. `generate app` and `setu add auth|session` append a random value for each newly
  generated secret name to `k8s/secrets/<member>/.env`, keeping existing entries. Deploy writes each
  Secret's `resourceVersion` into its member's pod-template annotation
  (`setu-ts.dev/secret-version`), so a changed Secret rolls the member out even when the tag and
  manifest are unchanged, and a deploy re-run after failing part-way still does. Afterwards deploy
  reads each member's pod template back from the cluster and, when it does not carry the Secret's
  current version (a `members.yaml` from before the annotation or an earlier deploy that failed
  part-way), sets it with `kubectl patch`, which rolls the member out. After the rollout deploy
  reads each Secret's `resourceVersion` and pod-template stamp once more, and exits 1 instead of
  reporting success when either is not what this run applied: a Secret another deploy rotated
  meanwhile (run the deploy again), or a template something in the cluster rewrites (an admission
  policy changing the annotation). That read needs the `get` verb on Secrets in the namespace,
  beside what applying them needs. Before building, dry runs included, deploy asks
  `kubectl auth can-i get` for each member Secret and refuses, naming the Secret, when the answer is
  no (or cannot be read), so nothing is built or applied. On Secrets, deploy uses `create` and
  `patch` on each member Secret (`<member>-env`, through server-side apply) and then `get` on it,
  and `get` alone on each `--pull-secret` name. Narrowing the `get` rules limits reads through the
  Secrets API only: an identity that can apply Deployments can still reach any Secret in the
  namespace through a pod. `--force-conflicts` takes over keys another writer set in `<member>-env`;
  keys only that writer owns are left in place, so remove them by hand (or delete the Secret once)
  when moving an existing Secret to deploy. Compose follows a symbolic link at `apps/<member>/.env`,
  so `setu check` refuses one. That is the only part of Compose it checks: a branch can also edit
  `docker/compose.yaml` to name any host file, so review a branch's `docker/` changes before running
  `docker compose up` on it. Values files, `.env.example` and `k8s/members.yaml` are read only as
  regular files of at most 1 MiB inside the workspace — never through a symbolic link — and a values
  file is refused when git cannot confirm it is uncommitted (a missing `git` included; outside a
  repository there is nothing to commit). kubectl's message for a failed Secret apply is never
  printed, because it can quote the values.
- **Where images go.** The context is `--context` or the current one. A `kind-<cluster>` context
  loads each image into that cluster; any other context needs `--registry`, and the images are
  pushed there.
- **What is applied.** The namespace (`--namespace`, default the workspace directory name), the
  Secrets, then `k8s/members.yaml` with `${NAMESPACE}`, `${WORKSPACE}` and each member's `image:`
  line filled in. Before building, deploy refuses a file that differs from the manifest's render
  after target formatting; Deno formatting-only quote changes are normalized, but a semantic edit is
  still refused. Root `setu sync` regenerates it. A missing generated image line, an unknown
  placeholder, or a `members.yaml` written before 0.11.0 without `envFrom` makes the file differ
  from the manifest's render, so deploy refuses it because it does not match the manifest's render;
  run `setu sync`.
- **Waiting.** `kubectl rollout status` per member, `--timeout` in kubectl's form (`300s`, `5m`;
  default `120s`). A rollout that does not finish names the member and the commands to inspect it.

Exit codes are the CLI's own: `2` when the command line is wrong whatever the project — a usage
error, including `deploy` on a non-kind context without `--registry` — and `1` when the project
refuses the package or flag, or a tool fails. A tool that is not installed is named.
