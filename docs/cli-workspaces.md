# CLI: Workspaces

`setu new <name> --workspace` creates a repository that holds more than one deployable service. Each
member is a full project with its own manifest and port; the workspace shares one broker, and builds
and deploys every member from the root.

## Quick reference

| Task                              | Command                                            |
| --------------------------------- | -------------------------------------------------- |
| Create a workspace                | `setu new acme --workspace`                        |
| Pick the shared broker            | `setu new acme --workspace --broker redis`         |
| Add a member                      | `setu generate app orders --template microservice` |
| Add a gRPC member                 | `setu generate app billing --rpc grpc`             |
| Run every member                  | `npm run dev` (`bun run dev`, `deno task dev`)     |
| Change the broker later           | `setu workspace broker redis`                      |
| Change one member's RPC style     | `setu workspace rpc orders grpc`                   |
| Turn a project into a workspace   | `setu adopt --name orders --port 8101`             |
| Build every member's image        | `setu workspace build`                             |
| Deploy every member to Kubernetes | `setu workspace deploy`                            |

## Monorepos

The root is an npm workspace by default (and under `--runtime bun`) and a Deno workspace under
`--runtime deno`.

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

- The root lists its members by glob (`apps/*`), so adding one rewrites no manifest and one install
  reaches every member.
- Ports come from `setu.workspace.json`. A new member gets a port above the highest in use, so no
  running service moves.
- Members find each other through a generated discovery map (below).

## Broker and RPC style

Two choices decide how members talk:

- **The broker** is the bus every member shares: `memory` (the default, which never leaves one
  process), `redis`, `rabbitmq`, `nats`, `kafka`, `pubsub` or `service-bus`. It is the workspace's,
  set with `setu new --workspace --broker <name>` (and `--broker-url <url>` for another endpoint).
  The job queue follows it where the queue supports that backend (`redis`, `rabbitmq`).
- **The RPC style** is how a member is called: `http`, or `grpc`, which co-serves Connect/gRPC at
  the root on the same port. It is the member's own, set with `setu generate app <name> --rpc grpc`.
  The [grpc-workspace example](./examples.md#grpc-workspace) shows an HTTP member calling a gRPC
  one.

Change either later:

```bash
setu workspace broker redis                     # every member, Dockerfile, Compose, k8s, README section
setu workspace broker redis --broker-url redis://cache:6379
setu workspace broker redis --redis-client node-redis
setu workspace rpc orders grpc                  # one member
setu workspace rpc orders http --dry-run        # print the plan, write nothing
```

- Each member's `setu.config.ts` calls a CLI-owned `src/transport/index.ts`, so a change rewrites
  that module and leaves your config alone.
- A change adds the packages the new choice needs. It never removes a package or a file; it lists
  the ones no longer used.
- A change that would leave code depending on what it removes is refused, naming each `file:line`.
  `--force` goes ahead and prints them as warnings.
- Per-client gRPC options (an interceptor, for example) go in the config, through
  `...transportPlugins({ grpc: { clients: { billing: { interceptors: [log] } } } })`.

## The discovery map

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

- `main.ts` binds `SERVICE_PORT`, and `setu.config.ts` registers
  `ServiceDiscoveryPlugin(discoveryOptions())`, so the port a member binds and the port its siblings
  dial are one value.
- A sibling's host defaults to `127.0.0.1` and is overridden by `<MEMBER>_HOST`; the Compose stack
  sets those to the siblings' service names.
- This is the local development topology. A deployed one comes from a real provider arm — `consul`,
  `kubernetes` or `dns` — see
  [`@setu-ts/service-discovery-plugin`](./plugins.md#setu-tsservice-discovery-plugin).

## Adopt an existing project

```bash
setu adopt --name orders --port 8101
```

This turns a generated single-service project into a workspace whose first member is that project.
It moves the service's own files into `apps/orders/` and rewrites `main.ts` to bind the port the
workspace allocated. `.git`, CI configuration and the lockfile stay at the root. The run ends by
listing what else it left there, and the lines to add to `setu.config.ts` so the member takes its
broker and discovery from the workspace.

### After a killed `setu adopt`

Ctrl+C puts everything back. After `kill -9` or a power cut the project can be half moved. Delete
`.setu-ts/write.lock/`, then run the same `setu adopt` command again. If it finishes, or says
`this IS a workspace`, you are done. If files were already moved, it refuses and names them, because
it does not resume the first run. Then start again in this order:

1. Copy the project folder to a safe place.
2. Move your own work back from `apps/<member>/`: ignored files such as `.env`, and every file you
   added or changed since your last commit.
   - If a file is at both places, keep the complete one with your content.
   - `adopt` may have moved fields such as `overrides` from your `package.json` to the root one.
     Copy them into yours before you replace that file.
3. Run `git ls-files --deleted | git checkout-index --stdin`. It restores the files that are missing
   and replaces none. Delete again what you had deleted or renamed.
4. Run `git status -uall`. Restore each changed file that holds no work of yours with
   `git restore <file>`. Delete `apps/<member>/` and the untracked files `adopt` added, for example
   in `docker/`, `k8s/` and `scripts/`. Keep your own files in those folders.
5. Run the same command again. Keep the copy until you have checked your work.

## Workspace images (`setu workspace build` and `setu workspace deploy`)

```bash
setu workspace build                  # one image per member: <member>:<short commit>
setu workspace deploy --dry-run       # every check, and the plan, with nothing changed
setu workspace deploy                 # build, ship, apply k8s/, wait for each rollout
```

Both run from the workspace root and read `setu.workspace.json` when they run, so a member added
later is included.

`build` makes one image per member and never pushes:

```bash
setu workspace build --tag <tag> --registry <prefix> --dry-run
```

| Option                    | What it does                                                                     |
| ------------------------- | -------------------------------------------------------------------------------- |
| `--tag <tag>`             | Image tag; default the short commit, or `<commit>-dirty-<UTC time>` with changes |
| `--registry <prefix>`     | Name images `<prefix>/<member>:<tag>`                                            |
| `--build-arg <KEY=VALUE>` | Pass to every image, repeatable (for example `NPM_CONFIG_REGISTRY=<url>`)        |
| `--network <name>`        | Network for the build steps, such as `host` for a registry on localhost          |
| `--dry-run`               | Print the builds, run nothing                                                    |

`deploy` builds, ships and applies, then waits for each rollout:

```bash
setu workspace deploy --context <name> --namespace <name> --registry <prefix> \
  --timeout 300s --pull-secret <name>
```

| Option                              | What it does                                                       |
| ----------------------------------- | ------------------------------------------------------------------ |
| `--context <name>`                  | kubectl context; default the current one                           |
| `--namespace <name>`                | Namespace to deploy into; default the workspace directory name     |
| `--registry <prefix>`               | Push images there; required unless the context is `kind-<cluster>` |
| `--timeout <duration>`              | Rollout wait per member, such as `300s` or `5m`; default `120s`    |
| `--pull-secret <name>`              | An existing registry Secret in that namespace, repeatable          |
| `--tag`, `--build-arg`, `--network` | As for `build`                                                     |
| `--dry-run`                         | Check everything and print the plan, change nothing                |

- Put each member's secret values in `k8s/secrets/<member>/.env` (never committed). Quote a value
  that contains `#`. Deploy refuses, naming every variable from the member's `.env.example` that has
  no value or still holds a `test-only-` value.
- A `kind-<cluster>` context loads images into that cluster; any other context needs `--registry`.
- After editing `setu.workspace.json`, run `setu sync` at the root: deploy refuses a
  `k8s/members.yaml` that does not match the manifest.
- See [An authenticated registry](./deployment.md#an-authenticated-registry) for a private registry
  walkthrough.

## Details

### Member names and the workspace name

- `cliVersion` names the CLI that last wrote the manifest. A CLI newer than the workspace's packages
  stops `generate app`, `workspace broker`, `workspace rpc` and `add`, and prints the command that
  runs the matching version.
- `postgres: true` on a member gives it a `<member>-postgres` service in the root Compose file.
  `setu add database` and `setu adopt` set it when the member uses the local PostgreSQL address the
  CLI wrote.
- Two members with one port are allowed, but `check`, `sync` and `generate app` warn about them.
- `WorkspaceManifest.name` records the Compose project name. A legacy manifest without it derives
  the name from the root directory's basename, and the next write records it. Slugging lower-cases
  the basename, drops characters outside lower-case ASCII letters, digits, `_` and `-`, drops
  leading and trailing separators, preserves a single `_`, a double `__`, and hyphen runs, and
  collapses other separator runs to `-`; `setu-workspace` is the fallback when nothing remains. A
  recorded name outside the combined Compose/Docker grammar is refused rather than re-slugged.
- `WorkspaceMember.name` is the member's directory under `apps/` and its service name. It must
  already be its normalized kebab-case identifier and a safe path segment, may not end in `-pods`,
  and may be at most 58 characters, so its generated `<member>-pods` Service is a unique Kubernetes
  DNS label.
- Framework pins live in each member's own manifest, not the root, because plugin detection reads
  one directory's manifest and never walks up. See
  [Node and Bun workspaces](../PUBLIC_API.md#node-and-bun-workspaces).

### Deploy settings

Each member may carry a `deploy` object in `setu.workspace.json`. An absent field keeps its default.

| Field                                                                      | Accepted value                                                                                                                                                                                                                                                                     | Default             |
| -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| `replicas`                                                                 | A safe integer from 1 through 2147483647.                                                                                                                                                                                                                                          | `1`                 |
| `resources.cpuRequest`                                                     | A Kubernetes quantity in a narrow form: one to 19 digits, optionally a point and one to three decimals, then an optional suffix (`Ki` to `Ei`, `m`, `k`, `M`, `G`, `T`, `P`, `E`), with no exponent; zero, or a whole number of thousandths (at least `1m`), at most 2^63-1 cores. | `50m`               |
| `resources.memoryRequest`                                                  | The same grammar; a whole number of bytes up to 2^63-1, at most the effective `resources.memoryLimit`.                                                                                                                                                                             | `128Mi`             |
| `resources.memoryLimit`                                                    | The same grammar; a whole number of bytes up to 2^63-1, at least the effective `resources.memoryRequest`.                                                                                                                                                                          | `512Mi`             |
| `readiness.path` / `liveness.path`                                         | A leading slash followed by letters, digits, `.`, `_`, `~`, `/` or `-`; read only where HTTP probes render (`healthProbes: true`); on any other member it is ignored, with a warning.                                                                                              | `/ready` / `/live`  |
| `readiness.initialDelaySeconds` / `liveness.initialDelaySeconds`           | An integer from 0 through 2147483647.                                                                                                                                                                                                                                              | `2` / `10`          |
| `readiness.periodSeconds` / `liveness.periodSeconds`                       | An integer from 1 through 2147483647.                                                                                                                                                                                                                                              | `5` / `10`          |
| `healthcheck.interval` / `healthcheck.timeout` / `healthcheck.startPeriod` | An integer immediately followed by `ms`, `s`, `m` or `h`, at most 2^63-1 nanoseconds (`2562047h`). Compose renders a healthcheck only for a member with `healthProbes: true`; on any other member `healthcheck` is ignored, with a warning.                                        | `5s` / `3s` / `30s` |
| `healthcheck.retries`                                                      | An integer from 1 through 2147483647.                                                                                                                                                                                                                                              | `10`                |

- `dockerignore` is a list of extra rules for the root `.dockerignore`, relative to the member's
  folder. `setu adopt` fills it from the project's own file, and `setu add database` adds SQLite
  files.
- `libsDockerignore` is the same kind of list for the root `libs/` folder, which every member's
  image copies. It sits at the top level of `setu.workspace.json`, beside `members`. Run `setu sync`
  after you change either list. Both refuse a `!` rule, a comment, a leading `/`, `..`, `.` and a
  rule over 4,096 characters; `**` is accepted and leaves the whole folder out.
- An invalid known value refuses the whole manifest with `invalid-deploy-setting`, the exact field
  path and its requirement.
- An unknown key, at any level, is ignored and kept in `setu.workspace.json` until you fix or remove
  it, with one warning per unknown key, per run, from the commands that rewrite or deploy workspace
  files: `setu sync`, `setu generate app`, `setu workspace ports --reallocate`,
  `setu workspace broker`, `setu workspace rpc`, `setu workspace build`, `setu workspace deploy`,
  `setu devtool enable`, and `setu add` when it rewrites them.
- The generated discovery module exports `discoveryOptions()`. It returns the static sibling map for
  Compose and local runs, and the SRV arm over each `<member>-pods` headless Service when
  `SETU_DISCOVERY=dns`; `POD_NAMESPACE` comes from the downward API.

### Ports

- Each member records `inspectPort`, and a full-stack member records `vitePort`. Development ports
  are allocated from `devBasePort`, or `basePort + 2000` when it is absent. Application, devtool,
  inspector and Vite allocation all skip every port recorded in the manifest. All port fields must
  be integers from 1 through 65535; set a lower `devBasePort` if the default range would exceed
  that.
- A member's `start:debug` binds its inspector at `127.0.0.1:<inspectPort>`. Full-stack `dev.ts`
  imports `SERVICE_PORT` and `VITE_PORT` from discovery, and listens on `DEV_HOST` or `127.0.0.1`.
- `ports --reallocate` discards old development ports before assigning new ones, and updates a debug
  script only when its old inspector token occurs exactly once; otherwise it prints the token to
  set.
- The discovery map excludes the member itself, so a service never routes a request back into its
  own process.

### The transport module

- A member's config calls `RuntimePlugin({ ...runtimeOptions(), <its options> })` (`{ http2: true }`
  for a member that serves gRPC, so Node callers reach it over HTTP/2),
  `MessagingPlugin(messagingOptions())`, `...queueOptions()` inside `QueuePlugin`, and
  `...transportPlugins()` in the plugin list. A full-stack member passes
  `runtime: runtimeOptions()`, `messagingOptions(config)` and `queueOptions(config)` to its starter
  and registers `transportPlugins()` after it.
- `transportPlugins()` takes `{ grpc }` on every member, so a config that passes options keeps
  compiling across a switch. On a member that serves or calls gRPC, the `grpc` entry holds
  `GrpcPlugin` options without `serve` or `basePath`, merged over the generated ones, with `clients`
  merged per target. The generated function refuses `serve` or `basePath` at start with a
  `TypeError` naming `setu.config.ts`, because `setu workspace rpc` owns whether a member serves
  gRPC.
- On a member that neither serves nor calls gRPC, a `grpc` option throws a `TypeError` at start,
  naming the member and `setu.config.ts`. A second `GrpcPlugin(...)` call in the config throws
  `Duplicate plugin name`, so this parameter is the way. Existing members get the parameter on their
  next `setu sync`.

### Changing the broker or RPC style

<!-- version:history -->

- A change rewrites the files the CLI owns — each affected member's module and the manifest, and for
  a broker change also the Dockerfile, `.dockerignore`, the Compose stack, the Kubernetes objects,
  and the README section between `<!-- setu:transport -->` markers.
- The proto toolchain, the node-redis helper and, on a broker change, each Node member's telemetry
  preload are written only when absent.
- It never writes `setu.config.ts`: a config that does not call the module (one written before
  0.12.0, or edited by hand) is refused, nothing is written, and the lines to add are printed.
  `setu sync` writes the module itself, so run it first.
- The refusal covers leaving a broker while source still reads its variable (`REDIS_URL` for a cache
  added with `setu add cache`), or leaving gRPC while source still resolves `CAPABILITIES.GRPC`,
  imports `@setu-ts/grpc-plugin`, or imports from `src/gen/`.
- `setu workspace broker nats` warns once per string literal whose topic NATS would refuse, in
  `src/` and `setu.config.ts`, naming the file and line, then goes ahead. Only files that import
  `@setu-ts/messaging-plugin` or name `CAPABILITIES.MESSAGING` are scanned, and only string literals
  in them; a topic held in a constant or built at run time is not guessed at. An in-process event
  name in a scanned file is read too.
- Inside a member, `setu add grpc` is the same operation as `setu workspace rpc <member> grpc`, and
  `setu add messaging` / `setu add queue` call the module rather than writing a literal.

<!-- version:history -->

- `--transport` and `--transport-url`, the 0.11.0 flags, no longer exist; both are refused with a
  pointer to these flags.

### Your own Dockerfile

The root `docker/Dockerfile` and `.dockerignore` start with a `setu:generated` line. After you edit
one, `setu sync` and `setu workspace broker` leave it as it is and print the lines it lacks. A
command that writes a member's custom dotenv file, such as `setu add auth`, stops until an edited
`.dockerignore` lists that file, and names the line to add.

### Adopting

A real run prints the notes below. `--dry-run` lists only the files, and what stays at the root.

- After Ctrl+C at the very end the exit code is `130`, but the conversion is complete: run
  `setu check`.
- What moves: source, tests, manifest and tool settings, plus `docker/`, `Dockerfile`,
  `.dockerignore`, `public/`, `.env.test`, `main.dev.ts`, the Drizzle and Prisma config and folders,
  `components.json` and the encrypted credentials file. A credentials file in a `.git`, `.setu-ts`
  or `node_modules` folder stays where it is, and so does a path that is itself a folder; the run
  says so. One inside a folder that moves, such as `src/`, goes with it.
- The workspace's broker is the one `MessagingPlugin` names in `setu.config.ts` (`QueuePlugin` when
  there is no messaging). When it cannot be read, or a workspace has no such broker, `memory` is
  recorded and the run says so. A capability on another backend, or a queue with another connection
  than the broker's, keeps its own options: its line is left out with the reason. A later broker or
  RPC change leaves that queue where it is.
- A broker address written in the config is recorded only when it is a plain host, port and path.
  With a user, a password or a query it is not copied into another file, and the run names the
  variable to set, or says which address the service uses.
- The project's own Compose file moves with it, and the workspace's own takes the name
  `<name>-workspace`, so the two stacks stay apart. A port both publish is named.
- The rules of the project's `.dockerignore` are recorded in the member's `deploy.dockerignore` and
  rendered into the root's file, because a member's image is built from the root. A `libs/` folder
  of the project's own stays at the root, so the rules that reach into it are also recorded in
  `libsDockerignore`. When a rule leaves nothing in the folder, as `libs`, `libs/*` or `libs/**/*`
  do, the run says that no image gets it.
- A `.dockerignore` with a `!` rule, a rule with `..`, a rule over 4,096 characters, more than 64
  KiB of rules for `libs/`, or a rule with a wildcard, a set or a backslash and pattern syntax that
  cannot be carried to another folder (a `^` outside a set; a set that is empty or holds a slash, a
  backslash or a class such as `[:alpha:]`; a backslash before a slash, a star, or a letter or digit
  other than `d`, `s` and `w`; a `|`, `{` or `}`) is refused before the first move. So is a `libs/`
  that is a link, when the project has rules of its own. The refusal names the line, the file or the
  folder.
- When `.gitignore` has a rule anchored to something that moves, such as `/prisma/dev.db`, the
  project's rules are repeated in `apps/<member>/.gitignore`. The root file is not changed.
- A file of yours at a path the workspace writes, such as one under `k8s/`, is refused before the
  first move.
- A member whose config imports nothing from its transport module, or still registers the empty
  service map, is reported by `setu check` as `setu.W009` until you make the printed changes.
- `adopt` records whether the project's dependencies declare health and metrics support, and moves
  the configured dotenv pair when its path is a single segment. A multi-segment `envFilePath` inside
  a folder that moves, such as `src/`, goes with it, and the member's `.gitignore` names it; remove
  that line when you commit the file on purpose. Any other is left in place and the step to move it
  by hand is printed. So is one in a `.git`, `.setu-ts` or `node_modules` folder, or with such a
  name, and the run says so.
- When `envFilePath` lists several files, or the CLI cannot read it, only a root `.env.test` and
  files inside a folder that moves go with the project. The step for the rest is printed, a nested
  `conf/.env.test` included.
- Before either a dry run or a real run changes anything, `adopt` refuses a move/write overlap: a
  planned write that would overwrite a file the conversion is about to move. It lists every
  collision first, exits 1, writing nothing, names the project's source file and its destination and
  says `Move or rename the project's file, then run setu adopt again.`
- Before the first move it also refuses a write target, manifest, runtime marker, config or plugin
  manifest it cannot inspect, a malformed manifest, and move sources that are not regular files;
  each names the file (`Failed to inspect existing files: <path> (<reason>)`) and exits 1.
- A planned write or move target, or a move source, reached through any symbolic link inside the
  project is refused
  (`<path> resolves to <real> through a symbolic link; Setu will not read or write through links inside a project. Replace the link with the files it points at, or remove it, then run this again.`).
- Adopt moves files of any size by renaming, and undoes a move by renaming back (refusing and
  reporting it if something now occupies the original path); the bytes are never read. Only a move
  across devices falls back to a copy, which needs a readable file of at most 1 MiB, and a dry run
  cannot tell that a move crosses devices — keep such assets on the same device as `apps/`.
- It replaces one bare `--inspect` token, and rewrites a full-stack `dev.ts` only when it matches
  the standalone rendering.
- On a Bun project, `adopt` writes the root `bunfig.toml`, replacing the one `setu new` generated.
  It keeps one whose `[install]` table already has `linker = "hoisted"`, a finite positive
  `minimumReleaseAge` and every `@setu-ts` package in `minimumReleaseAgeExcludes`, and otherwise
  refuses before the first move, naming the first setting that is missing or wrong.

### Refusals

- `generate app` outside a workspace names `setu new <name> --workspace`. A duplicate member names
  the directory it already has.
- `generate app --runtime` is refused when it disagrees with the root, because members share one
  manifest and one lockfile.
- `--template full-stack` takes the workspace broker through its starter's `messaging` and `queue`
  options. A broker with no queue arm leaves the queue in memory. Deno roots need
  `nodeModulesDir: "auto"` for the frontend build; the command plans it when absent and refuses a
  conflicting value.
- `new --workspace` refuses `--template` rather than ignoring it, and refuses
  `--runtime cloudflare-workers`, because each Worker is its own deploy unit with its own
  `wrangler.toml`.

### Root scripts

<!-- version:history -->

- Since 0.11.0, a workspace has root `build` and `deploy` scripts (Deno: tasks) and, on npm and Bun,
  a root `test` script: `npm run test --workspaces --if-present` or `bun run --filter '*' test`, so
  `npm test` runs every member and library that has tests and fails if any fails.
- A Deno root has no `test` task, because Deno's recursion includes the root and the task would call
  itself without end. Run `deno task --recursive test` from the root. An older root keeps its
  scripts; run the commands above, or add the entries yourself.

### What `build` runs

- `build` runs `docker build -f docker/Dockerfile --build-arg MEMBER=<member>` from the root for
  each member, always passing the optional `NPMRC` build secret. Outside git the default tag is
  `build-<UTC timestamp>`. For a registry other than npm, pass
  `--build-arg NPM_CONFIG_REGISTRY=<url>`, and keep its token in `NPMRC`, never in a build argument.

### What `deploy` checks and applies

`deploy` decides everything before it changes anything.

<!-- version:history -->

- **Secrets.** A member's variables are the names its committed `.env.example` declares, less those
  the generated manifest already sets (sibling hosts, the transport URL). Their values in
  `k8s/secrets/<member>/.env` are read with the same parser as the app's `.env`; a values file git
  tracks is refused. Each member with values gets a `<member>-env` Secret, applied with
  `kubectl apply --server-side --force-conflicts` from stdin with base64 `data:` (a client-side
  apply would store every value in plaintext in an annotation). Generated Deployments read it
  through `envFrom`; explicit `env:` entries still win.
- A broker's connection defaults are in a generated `<member>-transport` ConfigMap listed before the
  Secret, so a Secret value overrides them. `generate app` and `setu add auth|session` append a
  random value for each newly generated secret name to `k8s/secrets/<member>/.env`, keeping existing
  entries.
- **Rollouts on a Secret change.** Deploy writes each Secret's `resourceVersion` into its member's
  pod-template annotation (`setu-ts.dev/secret-version`), so a changed Secret rolls the member out
  even when the tag and manifest are unchanged. A pod template missing the current version is set
  with `kubectl patch`. After the rollout deploy reads each Secret's `resourceVersion` and stamp
  once more, and exits 1 when either is not what this run applied: a Secret another deploy rotated
  (run the deploy again), or a template something in the cluster rewrites.
- **Secret permissions.** Before building, dry runs included, deploy asks `kubectl auth can-i get`
  for each member Secret and refuses, naming the Secret, when the answer is no or cannot be read. It
  uses `create` and `patch` on each `<member>-env` Secret and then `get`, and `get` alone on each
  `--pull-secret` name. Narrowing `get` limits reads through the Secrets API only: an identity that
  can apply Deployments can still reach any Secret in the namespace through a pod.
- `--force-conflicts` takes over keys another writer set in `<member>-env`; keys only that writer
  owns stay, so remove them by hand (or delete the Secret once) when moving an existing Secret to
  deploy.
- Values files, `.env.example` and `k8s/members.yaml` are read only as regular files of at most 1
  MiB inside the workspace, never through a symbolic link. A values file is refused when git cannot
  confirm it is uncommitted (a missing `git` included). kubectl's message for a failed Secret apply
  is never printed, because it can quote the values.
- Compose follows a symbolic link at `apps/<member>/.env`, so `setu check` refuses one. A branch can
  also edit `docker/compose.yaml` to name any host file, so review a branch's `docker/` changes
  before running `docker compose up` on it.
- **Pull secrets.** Without `--pull-secret`, deploy applies the namespace itself. With it, deploy
  first checks that the namespace and each Secret exist, refusing a missing one with the `kubectl`
  recipe, a Secret whose type is neither `kubernetes.io/dockerconfigjson` nor
  `kubernetes.io/dockercfg`, and a `k8s/members.yaml` that already declares `imagePullSecrets`.
- **What is applied.** The namespace, the Secrets, then `k8s/members.yaml` with `${NAMESPACE}`,
  `${WORKSPACE}` and each member's `image:` line filled in. Deploy refuses a file that differs from
  the manifest's render after target formatting; Deno formatting-only quote changes are normalized,
  but a semantic edit is still refused. A missing generated image line, an unknown placeholder, or a
  `members.yaml` written before 0.11.0 without `envFrom` makes the file differ, so deploy refuses it
  because it does not match the manifest's render; run `setu sync`.
- **Waiting.** `kubectl rollout status` per member, with `--timeout` in kubectl's form. A rollout
  that does not finish names the member and the commands to inspect it.
- Exit codes are the CLI's own: `2` when the command line is wrong whatever the project — including
  `deploy` on a non-kind context without `--registry` — and `1` when the project refuses or a tool
  fails. A tool that is not installed is named.
