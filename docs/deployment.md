# Deployment

How to package a Setu-TS application as a container image and run it under Docker Compose or
Kubernetes, plus the Cloudflare Workers path, which is not a container at all. Start with
[Deploy a scaffolded project](#deploy-a-scaffolded-project): a project `setu new` generated is ready
to containerise without editing.

Everything here is exercised by `pnpm run check:deploy`, which builds the images for real,
re-renders the Kubernetes manifests from the chart, and — with `--cluster` — applies them to a live
[kind](https://kind.sigs.k8s.io/) cluster and serves a request through them.

## Contents

- [Deploy a scaffolded project](#deploy-a-scaffolded-project)
- [Deploy a workspace](#deploy-a-workspace)
- [Graceful shutdown](#graceful-shutdown)
- [Behind a reverse proxy](#behind-a-reverse-proxy)
  - [Compress pages at the proxy](#compress-pages-at-the-proxy)
- [Backup and restore](#backup-and-restore)
- [Cloudflare Workers](#cloudflare-workers)
- [Details: this repository's images and manifests](#details-this-repositorys-images-and-manifests)
  - [Container images](#container-images)
  - [Local development with Compose](#local-development-with-compose)
  - [Kubernetes](#kubernetes)
  - [Service discovery and RBAC](#service-discovery-and-rbac)
  - [The deployment gate](#the-deployment-gate)

## Deploy a scaffolded project

A project `setu new` generated is ready to containerise without editing. For a single Node, Bun or
Deno project:

```bash
npm install                         # Bun: bun install; Deno: deno install — writes the lockfile
docker build -t my-app .            # the generated Dockerfile at the project root
docker run --rm -p 3000:3000 my-app # PORT still selects the port at run time
```

A project with a generated secret passes it from the shell, because `**/.env` is excluded from the
image and the development value in `.env` is not copied in. A `full-stack` project has
`SESSION_SECRET`, and its generated README shows the command:
`docker run --rm -p 3000:3000 -e SESSION_SECRET my-app`. `setu add session` adds `SESSION_SECRET`
and `setu add auth` adds `JWT_SECRET`; those commands do not rewrite the README, so add `-e` for
each yourself. Set every such variable in the shell to a value of at least 32 characters first: a
name that is not set in the shell passes nothing, and the application refuses to start without its
secret.

The image installs from the project's lockfile, which `setu new` does not write: install once first
(`npm install`, `bun install` or `deno install`, which write `package-lock.json`, `bun.lock` or
`deno.lock`) and commit it.

The generated `Dockerfile` installs and builds inside the image, so no host build is needed: on Node
its build stage runs `npm ci` and `npm run build` (which type-checks, then `setu build` bundles the
service into `dist/`) and the image runs `dist/main.js`; a Bun image runs `bun run main.ts` and a
Deno image `deno run … main.ts`. Every runtime stage sets `ENV NODE_ENV=production`. The entry reads
`PORT` (default `3000`). Run the tests before building an image (`npm test`, `bun run test`, or
`deno task test` in a Deno project): DI graph validation happens at boot. A Workers project is not a
container at all — deploy it with `wrangler deploy` (see [Cloudflare Workers](#cloudflare-workers)).

In a workspace, `setu generate app` (and `setu adopt`) writes one parameterized image, a Compose
stack and Kubernetes objects for its members; see [Deploy a workspace](#deploy-a-workspace).

### A standalone project

A standalone non-Workers `setu new` emits a `Dockerfile` and `.dockerignore` beside the project, so
`docker build -t app .` and `docker run --rm -p 3000:3000 app` work without adding anything, except
that a generated secret is set in the shell and passed with `-e` (see
[Deploy a scaffolded project](#deploy-a-scaffolded-project)); the image installs and builds inside
its own build stage. A Workers project emits neither, because it is not a container. A standalone
template with `--broker` or `--queue` can additionally emit `docker/compose.yaml` for the selected
backing services; that does not supply a Kubernetes manifest. That file starts with `name: <slug>`,
the project's Compose name. When a developer-owned `docker/compose.yaml` shows no top-level `name:`
line (plain or quoted key), `setu add` prints
`shows no top-level name: line; unless it names its project another way, add this near the top` and
leaves the file in place. Use a workspace (`setu new --workspace`, then `setu generate app`) for
generated per-member deployment artifacts, or `setu adopt` to bring an existing project into a
workspace. For an independently maintained image, adapt the generated `Dockerfile`'s entrypoint and
dependency installation to your runtime.

## Deploy a workspace

A workspace created with `setu new --workspace` gets its own images and Kubernetes objects,
generated and regenerated for every member:

| Path                  | What it is                                                                                                                                                                                      |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `docker/Dockerfile`   | One parameterized image: `docker build -f docker/Dockerfile --build-arg MEMBER=orders -t <name>-orders:dev .`, where `<name>` is the workspace name in `setu.workspace.json`                    |
| `docker/compose.yaml` | Every member plus the transport's broker, each member on its allocated port                                                                                                                     |
| `k8s/members.yaml`    | A Deployment and two Services per member: the stable `<member>` Service and the headless `<member>-pods` Service, plus a `<member>-transport` ConfigMap when the broker has connection defaults |

Each member's optional `generatedSecrets` in `setu.workspace.json` records secret variable names
such as `SESSION_SECRET` and `JWT_SECRET`. `generate app` records a template's generated secrets;
`setu add auth` and `setu add session` append their names once and refresh Compose and the README's
transport section. Adoption records no generated secrets. Names must match `^[A-Z][A-Z0-9_]*$`;
malformed entries refuse the member, while absent or empty lists are omitted.

A member's optional `envFilePaths` records the custom dotenv paths that the generic `.env`/`.env.*`
rules do not cover. `generate app --dotenv`, `setu adopt`, `setu add` and `setu credentials init`
add to it, and the managed root `.dockerignore` lists each as `apps/<member>/<path>`; if you edited
that file, the command prints the line to add. So an image never copies the member's secrets. The
list only grows: a path stays listed after the config moves to another file, because the old file
may still hold a secret the CLI generated. Each path follows the `--dotenv` grammar: relative
segments of letters, digits, `.`, `_` and `-`, not ending in `.example`, which is the committed
example's name.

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

`deploy.dockerignore` (relative to the member's folder) and the manifest's top-level
`libsDockerignore` (relative to `libs/`) are lists of rules added to the root `.dockerignore`.
[What they refuse](./cli-workspaces.md).

An invalid known value refuses the whole manifest with `invalid-deploy-setting`, the exact field
path and its requirement. An unknown key, at any level, is ignored and kept in `setu.workspace.json`
until you fix or remove it, with one warning per unknown key, per run, from the commands that
rewrite or deploy workspace files: `setu sync`, `setu generate app`,
`setu workspace ports --reallocate`, `setu workspace broker`, `setu workspace rpc`,
`setu workspace build`, `setu workspace deploy`, `setu devtool enable`, and `setu add` when it
rewrites them; the renderers do not read it, and a known key with an invalid value still refuses.

The generated discovery module exports `discoveryOptions()`. It returns the static sibling map for
Compose and local runs, and the SRV arm over each `<member>-pods` headless Service when
`SETU_DISCOVERY=dns`; `POD_NAMESPACE` comes from the downward API. After changing the manifest, run
root `setu sync` to regenerate the managed Compose, Kubernetes and Dockerfile files.

Compose requires a separate shell value per member, overriding its development `.env`. For a member
named `web` with both secrets, export its required keys before starting the stack:

```bash
export WEB_SESSION_SECRET="$(openssl rand -hex 32)"
export WEB_JWT_SECRET="$(openssl rand -hex 32)"
docker compose -f docker/compose.yaml up --build
```

The member still reads `SESSION_SECRET` and `JWT_SECRET`. Shell names prefix the upper-cased member
name with hyphens changed to underscores, so `admin-web` uses `ADMIN_WEB_SESSION_SECRET`. Compose's
`:?` interpolation refuses to start until every required shell variable is set. The generated README
lists the exact export lines, including workspaces whose broker needs no Compose service.

Generate each value once and keep it, in a password manager or in a file Git ignores that you source
before starting. A new value on every start invalidates every session cookie and token the previous
one signed, which signs every user out.

```bash
docker compose -f docker/compose.yaml up --build
NAMESPACE=acme WORKSPACE=acme envsubst < k8s/members.yaml | kubectl apply -f -
```

The `kubectl apply` line alone fits a cluster already prepared. On a fresh cluster use
`setu workspace deploy`, which creates the namespace, applies the `<member>-env` Secret of every
member that declares secret names or has a values file, and fills in the images. To apply by hand,
first create the namespace (`kubectl create namespace acme`) and each member's Secret
(`kubectl -n acme create secret generic <member>-env --from-env-file=k8s/secrets/<member>/.env`),
and make the `<workspace>-<member>:dev` images available to the nodes. A file used this way must
hold plain `KEY=value` lines: `kubectl` keeps quotes and inline comments as part of a value and
refuses an `export` prefix, all of which deploy's parser accepts. The Secret reference is optional,
so a member without one starts with no secret values: a `config.getOrThrow` read during startup (the
generated `SESSION_SECRET`, for one) then stops it, and a read inside a handler fails that request.

The generated files carry the findings on this page rather than repeating the mistakes: the build
context is the workspace root, the base image tag is pinned, the user is numeric, the grace period
is real because the generated entry handles `SIGTERM`, and the start writes no lockfile — so the
generated manifest's own read-only root filesystem cannot crash it.

Probes follow the member's declared health support. A member whose record has `healthProbes` gets
`httpGet` on `/ready` (readiness) and `/live` (liveness); one without it keeps `tcpSocket`, because
an HTTP probe against a member that serves neither path would fail readiness forever. A record with
`metricsEndpoint` additionally carries the `prometheus.io/scrape`, `prometheus.io/port` and
`prometheus.io/path` annotations. `setu generate app --template <name>` records both flags, because
every named template registers `HealthPlugin` and `MetricsPlugin`; `setu adopt` records each from
the installed health or metrics plugin, or from a starter package, which registers both. To switch a
TCP member to HTTP probes, add `HealthPlugin` and `healthProbes: true` to its record. Set custom
probe paths in the member's `deploy.readiness` / `deploy.liveness` blocks, then run root
`setu sync`. Deploy applies `k8s/members.yaml` only when it matches the render of
`setu.workspace.json` after target formatting. Deno formatting-only quote changes are normalized; a
semantic edit is still refused with
``k8s/members.yaml does not match setu.workspace.json; run `setu sync` ``.

### Build, test and deploy from the root

<!-- version:history -->

Since 0.11.0 the CLI runs these across every member, reading `setu.workspace.json` each time:

```bash
npm test                                    # every member's tests (Deno: deno task --recursive test)
setu workspace build                        # one image per member, tagged with the commit
setu workspace deploy --dry-run             # every check and the plan; nothing changes
setu workspace deploy                       # build, ship, apply k8s/, wait for each rollout
```

`deploy` loads the images into a `kind-<cluster>` context's cluster, or pushes them to `--registry`
for any other context. It applies the namespace (`--namespace`, default the workspace directory
name), one Secret per member with secrets, and `k8s/members.yaml` with the namespace and each
member's image filled in, then waits for `kubectl rollout status` (`--timeout`, default `120s`).
Before building, deploy refuses a `k8s/members.yaml` that differs from the manifest's render; root
`setu sync` regenerates it.

Ctrl-C during `setu workspace build` or `setu workspace deploy` exits 130 with one line naming what
had happened: `Interrupted while building; nothing was applied.` when no image finished,
`Interrupted after building <members>; nothing was applied.` after at least one, or
``Interrupted while applying; run the same `setu workspace deploy` command again, with the same options, to finish.``
after the build. A deploy run without `--context` names the context it was applying to
(``Interrupted while applying to context <name>; … again with `--context=<name>` and the same options, to finish.``),
so the retry cannot land on another cluster if the current context changes. Every external command
the CLI runs (`docker`, `kubectl`, `kind`) is sent SIGINT when the run is interrupted.

For an authenticated image registry, pass `--pull-secret <name>` once per existing registry Secret
in that namespace. Deploy checks the namespace and Secret names before building, including under
`--dry-run`, and adds their names to each member's pod `imagePullSecrets` in the applied manifest.
It refuses missing Secrets with the `kubectl create secret docker-registry` recipe, and a Secret
whose type is not `kubernetes.io/dockerconfigjson` or `kubernetes.io/dockercfg`; it reads only the
type, and does not create registry Secrets or read their data. Another kubectl failure (credentials,
access) is quoted, with no recipe. Without the flag, a non-kind context prints a hint. The insertion
happens at deploy time, so regenerating workspace files does not lose the option.

**Member secrets.** A member's variables are the names its committed `.env.example` declares — a
full-stack member's `SESSION_SECRET` and `TRUSTED_PROXIES`, for instance — less those the generated
manifest already sets. Their values go in `k8s/secrets/<member>/.env`, which the root's `.env`
ignore rule and the generated `.dockerignore` keep out of git and out of every image. Deploy refuses
before building, naming every missing variable and every one that still holds a `test-only-` value
from `.env.test`, and refuses a values file git tracks. It applies each Secret with
`kubectl apply --server-side --force-conflicts` from stdin (it owns `<member>-env`, including one
first made by hand), values base64-encoded under `data:`: measured on kind, a client-side apply
stores every value in plaintext in the `last-applied-configuration` annotation, and `stringData`
under a server-side apply keeps keys the file has dropped. Each generated Deployment reads
`<member>-env` through `envFrom`, after its explicit `env:` entries, which keep precedence. When the
broker has connection defaults (`REDIS_URL`, for one), `envFrom` lists the generated
`<member>-transport` ConfigMap before the Secret, so a value in the Secret overrides the default; a
`setu-ts.dev/transport-config` annotation rolls members when the defaults change. `generate app` and
`setu add auth|session` append a random value for each newly generated secret name to
`k8s/secrets/<member>/.env`, keeping existing entries and refusing symbolic links; a file it creates
is owner-only (`0600`). envFrom is read when a container starts, so deploy writes each Secret's
`resourceVersion` into its member's pod-template annotation (`setu-ts.dev/secret-version`): a
changed Secret changes the template and Kubernetes rolls the member out — a rotation on a clean tree
keeps the tag and the manifest and would otherwise leave the old value live, and the annotation
keeps a re-run after a partial failure from losing the rollout. After the apply, deploy reads each
member's pod template back from the cluster and sets the annotation with `kubectl patch` wherever it
is not current — a `members.yaml` from before the annotation or an earlier deploy that failed
part-way — so the cluster's state, not the run's history, decides what rolls out. After the rollout
deploy reads each Secret's `resourceVersion` and pod-template stamp once more, and exits 1 instead
of reporting success when either is not what this run applied: a Secret another deploy rotated
meanwhile (run the deploy again), or a template something in the cluster rewrites (an admission
policy changing the annotation). That read needs the `get` verb on Secrets in the namespace, beside
what applying them needs. Before building, dry runs included, deploy asks `kubectl auth can-i get`
for each member Secret and refuses, naming the Secret, when the answer is no (or cannot be read), so
nothing is built or applied. On Secrets, deploy uses `create` and `patch` on each member Secret
(`<member>-env`, through server-side apply) and then `get` on it, and `get` alone on each
`--pull-secret` name. Narrowing the `get` rules limits reads through the Secrets API only: an
identity that can apply Deployments can still reach any Secret in the namespace through a pod.
Deploy reads the values files, `.env.example` and `k8s/members.yaml` only as regular files inside
the workspace, never through a symbolic link: a branch that replaced `k8s/secrets/<member>` with a
link could otherwise load any dotenv file on the host into a pod its code runs in.

A Pub/Sub or Service Bus member's committed `.env.example` also declares its broker's data
connection beside the emulator row — `PUBSUB_PROJECT_ID` or `SERVICE_BUS_CONNECTION_STRING` — so
deploy refuses an operator file missing that name, by name. The emulator rows themselves are
Compose-only, so they are never required in the Secret: the cluster has no emulator host, and a
deployed emulator member takes its data connection from the Secret, not from the generated Compose
defaults.

For production, keep the values in a secret manager —
[Sealed Secrets](https://github.com/bitnami-labs/sealed-secrets) or
[External Secrets](https://external-secrets.io/) — and have it create the same `<member>-env`
Secret; the Deployments read it unchanged. `setu workspace deploy` applies `<member>-env` for each
member with secrets: it needs `k8s/secrets/<member>/.env` with every declared name and applies the
Secret with `--force-conflicts`, taking over every key the local file also sets from the secret
manager. With a secret manager, do not run `setu workspace deploy` against that namespace; build and
push the images and apply `k8s/members.yaml` yourself. The generated Compose stack reads each
member's own `.env` through an optional `env_file`, so local values apply there too; the optional
form (`required: false`) needs Docker Compose 2.24.0 or later. Compose follows a symbolic link
there, so `setu check` refuses a linked member `.env`; it does not check `docker/compose.yaml`
itself, which a branch can edit to name any host file — review a branch's `docker/` changes before
running `docker compose up` on it.

A registry other than npm pins its tarball URLs in the lockfile: pass
`--build-arg NPM_CONFIG_REGISTRY=<url>` (and `--network host` for one on `localhost`), with its
token in the `NPMRC` build secret rather than in a build argument.

#### An authenticated registry

A non-kind context pushes every image, so it needs a registry and, for a private one, a pull Secret
in the target namespace. Create the namespace deploy uses — the workspace directory name unless
`--namespace` says otherwise; the commands below pass `--namespace acme` — and a
`kubernetes.io/dockerconfigjson` Secret in it:

```bash
kubectl create namespace acme
kubectl create secret generic registry-auth -n acme \
  --type kubernetes.io/dockerconfigjson \
  --from-file .dockerconfigjson=registry-auth.json
```

`registry-auth.json` is a Docker config file holding the registry's credentials inline (an `auths`
entry, not a `credsStore` or `credHelpers` reference, which the cluster cannot call). Keep it out of
the repository and readable only by you; passing `--docker-password` on the command line instead
leaves the token in your shell history and process list.

The CLI receives only each Secret's type, on `kubectl`'s output: it runs `kubectl get secret` with a
`jsonpath` filter, so `kubectl` itself fetches the Secret, and the deploy identity needs permission
to read Secrets in that namespace. Ask it to check everything and print the plan first:

```bash
setu workspace deploy --registry registry.example.com/acme --namespace acme \
  --pull-secret registry-auth --dry-run
```

Before building, it confirms the namespace exists (`kubectl get namespace … -o name`) and each named
Secret exists with type `kubernetes.io/dockerconfigjson` or `kubernetes.io/dockercfg`
(`kubectl get secret … -o jsonpath={.type}`); an Opaque Secret is refused, because it cannot
authenticate a pull. A missing namespace or Secret is refused with the `kubectl create` command to
run. The plan then includes `would use imagePullSecrets: registry-auth`. The pull Secret
authenticates the cluster's image pulls, not your Docker client, so log in with credentials that can
push before the real run, then run the same command without `--dry-run` to build, push and apply:

```bash
docker login registry.example.com
setu workspace deploy --registry registry.example.com/acme --namespace acme \
  --pull-secret registry-auth
```

- A name is a DNS-1123 subdomain (lowercase labels, at most 253 characters) and may be given once;
  pass `--pull-secret` once per Secret when a registry needs several.
- `k8s/members.yaml` must not already declare `imagePullSecrets`; deploy refuses it rather than
  merge. The names are inserted into each member's pod spec at deploy time, so regenerating the
  workspace files does not lose them.
- On a non-kind context without `--pull-secret`, deploy prints a hint; a public registry needs none.

For the full set of flags see
[`setu workspace build` and `setu workspace deploy`](./cli-workspaces.md#workspace-images-setu-workspace-build-and-setu-workspace-deploy).

### The default Node workspace image

`build` type-checks DI tokens; graph validation happens at boot, so run `npm test` before building
an image.

Generated Node services use a build stage with `npm ci` and `npm run build`; the latter type-checks
and runs the wiring gate before bundling. The runtime stage installs only production dependencies
and copies dist/ and the full-stack frontend build/. A standalone project has a root Dockerfile:

```sh
npm run build
npm start
docker build -t my-service .
```

A workspace member built by hand uses
`docker build -f docker/Dockerfile --build-arg MEMBER=orders -t <name>-orders:dev .`, where `<name>`
is the workspace name in `setu.workspace.json`: the tag Compose and `k8s/members.yaml` use.
`setu workspace build` tags `<member>:<tag>` instead (see [the CLI guide](./cli.md) for the default
tag). Shared libraries are bundled, their production dependencies stay external and are installed
with the member. A runtime import of a devDependency fails the build. `start:dev` and `start:debug`
run source; production start never rebuilds. Full-stack main.ts passes its compiled server module to
createApp so its location survives bundling. User import.meta.url paths move with the bundle:
resolve application data from process.cwd() or pass modules in explicitly.

Bun runs source with production dependencies on the pinned `oven/bun:1.4.0-alpine`, builds a
declared frontend script, then runs the member's `check` script, refuses to build without a
`bun.lock`, and copies the workspace's hoisted-linker bunfig.toml. Every runtime stage sets
`NODE_ENV=production`. Deno runs the member's `check` task after `build` in a separate `check`
stage, without the `npmrc` secret and without `main.dev.ts` (which the image excludes); the final
image copies nothing from that stage (it only bind-mounts the stage's marker for one no-op step, so
BuildKit runs the check), so nothing the check writes ships. Deno fetches a declared frontend's
locked dependencies with the `npmrc` secret into its global cache only
(`deno install --node-modules-dir=none`, so no lifecycle script runs, even one the project's
`deno.json` approves with `allowScripts`), then creates `node_modules` from that cache and builds in
a later step of its `frontend` stage without the secret, which is where approved scripts run (a
member without a frontend but with a `check` task caches main.ts and setu.config.ts's graph in that
same secret-mounted step). That step also copies the `npmrc`'s `registry` and `@scope:registry`
lines, and nothing else, for the later steps. Each value is read as Deno reads it and copied as
written, in double quotes so a `;` or `#` inside it survives; a URL that carries userinfo, a query
or a fragment is written back in normalized form without them. A value holding a `${NAME}` reference
is copied as written, but fails the build if, with its references removed, it still contains `@`,
`?` or a quoted `#` anywhere, a path segment such as `/@org/` included (an unquoted `#` or `;`
starts an `.npmrc` comment and is dropped first; with a reference present the value cannot be
parsed, so the characters are the rule), and any other value that is not a URL, fails the build, and
so does any value holding a double quote or a backslash. Keep a registry token in an `_authToken`
line, never in the registry URL's path: a path is kept, because Deno files a package under its
registry URL's host and path, so a step without the secret must resolve the same registries to find
the cache, and a token there is written into the build cache and the shipped image's `/deno-dir`.
The runtime dependencies are fetched the same way, in a `fetch` stage the image never ships; the
image's one install step bind-mounts that stage's cache, lockfile and registry settings, copies the
cache in, installs `node_modules` from it, verifies the lockfile and fixes ownership in one layer
(`node_modules` hard-links into the cache, and a hard link cannot reach a lower layer). The frontend
stage runs on `denoland/deno:debian-2.9.5` (Vite's native bundler binding has no musl build, so it
cannot run on the Alpine image), copies only `build/` into the Alpine image before caching main.ts,
then retains the frozen, scoped source run. When the root sets `nodeModulesDir: "auto"` (a workspace
with a full-stack member does), the image switches it to `"manual"` after installing: under `"auto"`
every start re-syncs `node_modules`, which a read-only root refuses. A full-stack socket server
serves its own client bundle from `build/client/assets`. Native bun build and deno compile are
optional custom packaging choices, not generated commands. Workers continues using Wrangler.

Both standalone and workspace ignore files exclude host node_modules, dist, build, coverage, git and
dotenv files, preserving .env.example, and every `.npmrc`. To use one in the image's install — a
private registry's token, or a setting such as `legacy-peer-deps` — pass it as a build secret. Every
generated install step (Node and Bun `npm ci` / `bun install`, Deno's frontend build and install)
already mounts the optional secret `npmrc` at `/root/.npmrc`, as npm's own Docker guide does:
`docker build --secret id=npmrc,src=.npmrc …`, or through the generated Compose file,
`NPMRC="$(cat .npmrc)" docker compose -f docker/compose.yaml up --build`. In CI, set `NPMRC` from
the CI's secret store rather than expanding it on a traced command line (`set -x` would print it).
The secret exists only for that step, so an `_authToken` or other `.npmrc` credential never reaches
a layer, the history or the cache; on Deno a token in a registry URL's path does (see above).
Without the secret the install runs as before. The mount needs BuildKit, Docker's default builder;
the deprecated legacy builder (`DOCKER_BUILDKIT=0`) refuses it, and Podman/Buildah document the same
`--secret` form. A Bun `bunfig.toml` is copied into the image, so it must name tokens through
environment variables. Images run as numeric UID 1000. The generated-deploy gate exercises the Deno
workspace (with a library under a root `nodeModulesDir: "auto"`), the Node workspace/library and
standalone images, and a Bun workspace member importing a library, read-only with no external
network. Full-stack images and the standalone Deno image have rendered shapes unit-tested; the gate
does not build them.

The generated workspace Dockerfile uses node:24-alpine, selects a member with ARG MEMBER and starts
with node --enable-source-maps dist/main.js from /srv/apps/${MEMBER}. Build with the workspace root
as context; the member directory alone omits shared libraries and root metadata.

### The Deno image is the member's only dependency source at runtime

The generated Deno image first removes the development-only pins (the diagnostics plugin,
`@setu-ts/testing` and the CLI) from the member and root import maps. It accepts comments and
trailing commas in `deno.json` or `deno.jsonc`, and a member may inherit imports from the root. This
changes only the copies inside the image. The parser is pinned to an exact `@std/jsonc` version and
runs through `deno run --no-config --no-lock` with read and write granted only to the member's and
the root's `deno.json`/`deno.jsonc`, in a temporary build cache removed in the same layer: it cannot
float to a newer release, touch any other file in the image, alter the project lockfile, or add
parser modules to the production cache.

The `fetch` stage then runs, with the registry secret mounted,
`deno cache --node-modules-dir=none main.ts && deno install --node-modules-dir=none && deno install --node-modules-dir=none --frozen && deno install --node-modules-dir=none --entrypoint main.ts && deno install --node-modules-dir=none --entrypoint main.ts --frozen`,
which fills only the global cache and runs no lifecycle script. The image's install step, without
the secret, copies that cache in and runs
`deno install --cached-only --frozen && deno install --cached-only --entrypoint main.ts --frozen`;
any script the project approves with `allowScripts` runs there, never beside the token. The full-map
install/frozen pair completes and verifies lazy broker npm edges; the entrypoint checks verify the
production entry too. The remaining import map is cached, including dependencies not reachable from
`main.ts`. The verified exclusions are the development-only pins above.

Deno can record a jsr package's npm edge list incompletely on a cold cache. An entrypoint-only
frozen install can pass while lazy `amqplib`/`ioredis` imports later fail at startup. Retaining the
full-map pair after removing the development pins prevents that failure. Runtime uses `--frozen` and
the lockfile completed during the image build without modifying it.

Refusing to write is also what closes the original read-only-root failure, where the first lazy
driver registration attempted to add an edge to `deno.lock`:

```
error: Failed writing lockfile
Caused by:
    Read-only file system (os error 30) (for '/srv/deno.lock')
```

`--no-lock` is not the remedy: it ignores the lockfile the build used and can choose a later npm
transitive version that the image did not cache when a lazy driver loads. That forces an npm fetch
at startup and fails in an air-gapped deployment. The same `deno install --frozen` is a useful
diagnostic outside a build, on any checkout whose lockfile may be stale: it exits non-zero instead
of changing it.

To refresh a stale `deno.lock`, run `deno install` without `--frozen` at the workspace root, commit
the new file, and rebuild the image.

For an existing generated workspace, regenerate the managed Dockerfile and `.dockerignore` with
`setu devtool enable <member>` or `setu workspace ports --reallocate`, then rebuild the image. New
member generation also refreshes these files. For a Dockerfile maintained by hand, keep the
following two build steps after `WORKDIR /srv/apps/${MEMBER}` (the generated image uses UID 1000).
They mount no `npmrc` secret; a Dockerfile that does should copy the generated one's `fetch` stage,
so that no install script runs beside the token:

```dockerfile
RUN printf '%s' 'import { parse } from "jsr:@std/jsonc@1.0.3"; for (const directory of [".", "/srv"]) { for (const name of ["deno.json", "deno.jsonc"]) { const path = directory + "/" + name; let source; try { source = Deno.readTextFileSync(path); } catch (error) { if (error instanceof Deno.errors.NotFound) continue; throw error; } const manifest = parse(source); if (manifest.imports) { delete manifest.imports["@setu-ts/diagnostics-plugin"]; delete manifest.imports["@setu-ts/testing"]; delete manifest.imports["@setu-ts/cli"]; delete manifest.imports["npm:@setu-ts/cli"]; } Deno.writeTextFileSync(path, JSON.stringify(manifest)); break; } }' | DENO_DIR=/srv/.setu-build-cache deno run --no-config --no-lock --no-prompt --allow-read=./deno.json,./deno.jsonc,/srv/deno.json,/srv/deno.jsonc --allow-write=./deno.json,./deno.jsonc,/srv/deno.json,/srv/deno.jsonc - && rm -rf /srv/.setu-build-cache
RUN deno cache main.ts && deno install && deno install --frozen && deno install --entrypoint main.ts && deno install --entrypoint main.ts --frozen && chown -R 1000:1000 /srv /deno-dir
```

Add `apps/*/main.dev.ts` to `.dockerignore` and keep `--frozen` on the start command.

Do not mount a volume over the image's `DENO_DIR` (the generated Deployment mounts only `/tmp` for
exactly this reason): measured, a cold cache fails identically with and without network egress,
because fetched packages have nowhere to persist under a read-only root. The cache baked into the
image IS the dependency source. The `--generated` gate installs a scaffold before building it, then
starts a real Redis-backed member under `--read-only` in a network-none namespace shared only with
its loopback broker. It proves both that a lazy driver uses the shipped lockfile and that the member
serves without external network access.

### Sibling addresses come from the environment

A member's generated discovery map reads each sibling's host from `<MEMBER>_HOST` and falls back to
`127.0.0.1`. Inside a container loopback is the container **itself**, so a fixed address would have
every service dial itself on its sibling's port. The generated Compose stack and Kubernetes objects
set those variables to the service names; a deployment you write by hand must do the same, or use a
real discovery provider (`consul`, `kubernetes`, `dns`) instead of the static map.

The same applies to the broker: every transport with a connection value reads it from a variable
(`REDIS_URL`, `KAFKA_BROKERS`, `PUBSUB_PROJECT_ID`, `SERVICE_BUS_CONNECTION_STRING`) with the local
address as the fallback.

### What is deliberately not generated

- **An Ingress.** Which controller, host and TLS issuer are cluster decisions; a guessed Ingress
  applies cleanly and routes nothing.
- **The broker, in Kubernetes.** For a cluster that is a managed service or a StatefulSet with
  storage, not the single dev container Compose runs.

## Graceful shutdown

**A project scaffolded by `setu new` now installs one for you**; anything older, and any entry you
wrote yourself, needs the handler below.

The default action for `SIGTERM` ends the process immediately: measured in a container,
`docker stop` returned in 144 ms with exit code 143, meaning `app.stop()` never ran. In that state
`terminationGracePeriodSeconds` is decorative, in-flight requests are cut, and every `onStopping`,
`onShutdown` and `onClose` hook — service-discovery deregistration, database and broker disconnects
— is skipped. A generated project reproduced that exactly until the CLI began emitting the listener.

The framework itself still does not install it: a library that grabs process signals has a side
effect at import time. The handler goes through `IRuntimeServices.onSignal`, which is absent where
no signal can be caught (Windows, Cloudflare Workers), so the same block runs on Node, Deno and Bun.

This is what a generated `main.ts` carries, and what to add to an entry you wrote. It is the Node
entry. The Bun and Deno entries exit without this wait for stdout, and the Deno entry also leaves
out the `console.log('Listening on …')` line, because Deno's own `serve` prints it:

```typescript
import { createApp } from './setu.config.ts';
import { createRuntimeServices } from '@setu-ts/runtime';
import { StartCancelledError } from '@setu-ts/kernel';
import { CAPABILITIES, describeError } from '@setu-ts/common';
import type { ILogger } from '@setu-ts/common';

// Built before the application, because the port is needed at start() and
// plugins do not register until then. Safe to hold alongside the application's
// own instance: runtime services are a stateless facade over platform globals.
const runtime = createRuntimeServices();

// On Node, exit() drops output still queued for a pipe, so give stdout up to 2 s to drain.
async function flushOutput(): Promise<void> {
  process.stdout.on('error', () => {});
  await Promise.race([
    new Promise<void>((resolve) => process.stdout.write('', () => resolve())),
    new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
  ]).catch(() => {});
}

// Report startup failures without dumping error properties that may carry secrets.
async function boot() {
  const app = await createApp();

  // Install before start() so a signal can cancel startup.
  let stopRequested = false;
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
    runtime.onSignal?.(signal, () => {
      if (stopRequested) return;
      stopRequested = true;
      const logger = app.services.has(CAPABILITIES.LOGGER)
        ? app.services.get<ILogger>(CAPABILITIES.LOGGER)
        : undefined;
      const stopping = app.stop();
      void stopping
        .then(async () => {
          // Let the startup catch report cancellation before exiting.
          await startup;
          await flushOutput();
          runtime.exit(0);
        })
        .catch(async (error: unknown) => {
          if (logger !== undefined) logger.error('Graceful shutdown failed', { error });
          else console.error(`Graceful shutdown failed: ${describeError(error)}`);
          await flushOutput();
          runtime.exit(1);
        });
    });
  }
  await app.start({ port: Number(runtime.env.PORT || '3000'), drainTimeoutMs: 10_000 });
  console.log(`Listening on http://localhost:${Number(runtime.env.PORT || '3000')}/`);
}

const startup = boot().catch(async (error: unknown) => {
  if (error instanceof StartCancelledError) {
    console.info('Startup cancelled by a stop signal.');
    return;
  }
  console.error(`Startup failed: ${describeError(error)}`);
  await flushOutput();
  return runtime.exit(1);
});
await startup;
```

With the handler in place the same container exits **0** rather than 143. Every example the
deployment gate builds carries it.

<!-- version:history -->

The response header `x-setu-unprocessed: shutdown` (`UNPROCESSED_HEADER` and `UNPROCESSED_SHUTDOWN`,
since 0.14.0) is reserved for the kernel's pre-pipeline shutdown answer. No request lifecycle hook,
middleware or handler ran; an error responder may format the answer. Its meaning is independent of
status (503 by default), and covers the Setu server, not work done by a proxy. Compare the value
exactly; other values are reserved. The kernel does not remove the header from other responses. An
application that sets it claims the request was not processed, and a client that honours the marker
may send that request again.

A client can use the exact marker as the server's claim that the request can be sent again within
its deadline. An ordinary application 503 has no such guarantee.

### How the pieces line up

1. The pod is removed from the Service's endpoints, and `preStop` starts.
2. `preStopSleepSeconds` (default 5, and 45 in a workspace with two or more members, whose callers
   cache DNS answers) elapses. This covers the delay before every node's kube-proxy notices —
   without it, traffic still arrives at a pod that is shutting down.
3. `SIGTERM` is delivered; your handler calls `app.stop()`.
4. `stop()` runs `onStopping` hooks **before** closing the socket, so a service deregisters while it
   can still be reached, then drains, then runs `onShutdown` and `onClose`. The queue, messaging and
   scheduler plugins first wait for the work they are running. Add up every wait your application
   can have:

   | Wait                                  | Option                                | Default   |
   | ------------------------------------- | ------------------------------------- | --------- |
   | running jobs                          | `QueuePlugin({ drainTimeoutMs })`     | 10,000 ms |
   | running message handlers              | `MessagingPlugin({ drainTimeoutMs })` | 5,000 ms  |
   | running scheduled jobs                | `SchedulerPlugin({ drainTimeoutMs })` | 5,000 ms  |
   | open HTTP requests                    | `app.start({ drainTimeoutMs })`       | 10,000 ms |
   | each stopping, shutdown or close hook | `app.start({ hookTimeoutMs })`        | 30,000 ms |

   The waits run one after another, and every named instance has its own. The manifests of a
   one-member workspace give 45 s: 5 s before the signal, 30 s for these four, and 10 s for the
   shutdown and close hooks. With two or more members they give 80 s: 45 s before the signal, and 35
   s after it. Several hooks reaching their 30 s limits in a row exceed the time after pre-stop. If
   a plugin's drain or `selfRegistration.drainDelayMs` is above 30 s, set `hookTimeoutMs` higher
   than it and raise the platform grace period to fit. On Node, up to 2 s of the hook time go to a
   slow log reader, which the generated entry waits for last. With more instances or longer waits,
   raise `terminationGracePeriodSeconds` or `stop_grace_period`. When RabbitMQ does not answer, the
   RabbitMQ queue adapter adds up to 10 s in its close hook for a connection it opened; count it
   under hooks. Other plugins can wait in their hooks too, and those waits add up. For example: a
   Kafka server that stops answering (cut at the 30 s hook limit), an OTLP collector that does not
   answer (up to 10 s for traces and 20 s for metrics; `OTEL_EXPORTER_OTLP_TIMEOUT` shortens both),
   a mail event listener or an authentication event listener that hangs (twice
   `events.drainTimeoutMs` or `signIn.events.drainTimeoutMs`, 10 s each by default), and a password
   reset whose account lookup or mail hangs (10 s).

5. If the process has not exited after `terminationGracePeriodSeconds` (45 or 80 in the generated
   manifests, as above; Kubernetes' own default is 30), it is killed.

Keep `preStopSleepSeconds` comfortably below `terminationGracePeriodSeconds`.

## Behind a reverse proxy

Node, Deno and Bun report the socket peer in `IRequest.ip`. Behind a proxy this is the proxy; read
`ctx.state.get(CLIENT_IP_STATE_KEY)` for the resolved client. Mapped IPv4 peers are normalized
(`::ffff:10.1.2.3` becomes `10.1.2.3`). Register IP security at its default priority 35:

```typescript
app.register(HttpSecurityPlugin({
  ipSecurity: { trustProxy: true, trustedProxies: ['10.0.0.5'] }, // your proxy's own address
  csrf: {},
}));
app.register(SessionPlugin({ secret, cookie: { secure: true } }));
```

List only the addresses of your own proxies. A wide range such as `10.0.0.0/8` also trusts every
other machine in that network to say who its client is. With `trustedProxies`, the walk starts at
the peer: an unlisted direct caller's forged headers cannot choose its client IP or public origin.
The header-only path is retained when no peer is available. IPv4 and IPv6 CIDRs are supported.
`proxyHops` and the leftmost default retain header-only selection and never check the peer; use
`trustedProxies` when proxy addresses are stable; only `trustedProxies` mode with a trusted socket
peer publishes a forwarded origin. Configure the proxy to overwrite `X-Forwarded-Proto` rather than
pass a client's copy through, and restrict direct access to the application where possible. Behind a
proxy, keep the session cookie's `secure: true` (the default): `'auto'` follows the request protocol
the proxy's forwarded headers publish, so it sets `Secure` only on traffic that arrives through the
proxy.

<!-- version:history -->

The public **host** is the `Host` header the proxy sent unless you set
`ipSecurity: { trustForwardedHost: true }` (since 0.13.0). Set it only when the proxy next to the
application writes `X-Forwarded-Host` itself; the rightmost entry is then read. A proxy that passes
a client's `X-Forwarded-Host` through would otherwise let the client choose the host of every
absolute URL the application builds, password-reset and sign-in links included, and nothing in the
request tells the two kinds of proxy apart.

| Proxy in front of the application                                           | `X-Forwarded-Host`                    | `trustForwardedHost` | Scaffold `TRUST_FORWARDED_HOST`     |
| --------------------------------------------------------------------------- | ------------------------------------- | -------------------- | ----------------------------------- |
| Cloudflare Tunnel (cloudflared)                                             | passes the client's copy through      | leave `false`        | empty or `false`                    |
| ingress-nginx, Compose with no proxy                                        | `Host` already carries the public one | leave `false`        | empty or `false`                    |
| nginx with `proxy_set_header Host $host` (no `X-Forwarded-Host`)            | passes the client's copy through      | leave `false`        | empty or `false`                    |
| nginx with `proxy_set_header X-Forwarded-Host $host` and a rewritten `Host` | overwritten by the proxy              | `true`               | `true` (requires `TRUSTED_PROXIES`) |
| a load balancer that rewrites `Host` and sets `X-Forwarded-Host`            | written by the proxy                  | `true`               | `true` (requires `TRUSTED_PROXIES`) |

Behind a chain of appending proxies the rightmost entry is the innermost proxy's view, for
`X-Forwarded-Proto` as well as `X-Forwarded-Host`: an outer proxy that terminates TLS and an inner
one that appends send `X-Forwarded-Proto: https, http`, which publishes `http`. Have the inner proxy
overwrite both headers with the values the outer one received (the public host, and the scheme the
browser used), or switch to `forwardedHeader: 'forwarded'`.

Every examined `X-Forwarded-For` or custom `ipHeader` entry must be an IP address; numeric ports are
stripped from IPv4 and bracketed IPv6 entries. An unbracketed IPv6 entry never carries a port. An
invalid entry stops resolution with `CLIENT_IP_STATE_KEY` set to `undefined`, never the socket peer,
and leaves the origin as the URL origin.

The default `forwardedHeader: 'x-forwarded'` uses `X-Forwarded-For`, the rightmost
`X-Forwarded-Proto`, and — only with `trustForwardedHost` — the rightmost `X-Forwarded-Host`. Choose
`forwardedHeader: 'forwarded'` when your proxy writes RFC 7239 `Forwarded`; this reads only that
family and conflicts with `ipHeader`. Its `proto` and `host` come from the selected client's
element. A malformed element is a boundary, not a void: the elements to its right were written by
later hops and are still read, while the walk stops at the boundary and never continues left of it.
An oversized field (over 8 KiB or 64 elements) is read from the right within those bounds instead of
voiding the field, so a trusted proxy that appends its element still resolves the client behind a
padded or malformed prefix. A trusted proxy that writes a comma inside a quoted value to the right
of malformed input loses that element to the boundary and resolves no client (fail closed). A direct
client keeps its own address, and a boundary with only trusted entries to its right yields no client
rather than the proxy's own address. Unknown and obfuscated hops cannot be returned as clients, and
a `proxyHops` header too short for the chain, or a chain of only trusted proxies, yields no client
in either family; with `trustedProxies`, so does a trusted proxy that sends no forwarding header.
Only `http`/`https` protocols, and DNS-name or bracketed-IPv6 hosts with an optional numeric port,
are accepted; missing or rejected components use the request URL.

IP security publishes one public origin, believed only when a trusted socket peer was walked and the
client came from the forwarded chain. `requestOriginOf(ctx)` and `publicRequestUrl(ctx)` from
`@setu-ts/common` expose it. Session `secure: 'auto'` sets `Secure` for that origin's HTTPS
protocol, including deletion; the default remains `true`. `'auto'` with `sameSite: 'none'` is
refused at construction because `SameSite=None` forces `Secure`. The React Router bridge passes the
public URL to loaders and actions. Without IP security these consumers use `ctx.request.url` — and
behind a TLS-terminating proxy that makes **every React Router action answer 400**, because React
Router's own origin check compares the browser's `https` origin with the internal `http` URL . A
`setu new --template full-stack` project reads `TRUST_FORWARDED_HOST` (empty/`false` by default;
`true` only for proxies that overwrite the host) and `TRUSTED_PROXIES` (a comma-separated list of
your proxies) and registers IP security from it. An empty list leaves IP security off, and an
invalid address or CIDR range is logged once on the first request when a logger is configured. Set
it to your proxies only — IPv4 or IPv6 addresses or CIDRs. Never `0.0.0.0/0`: it trusts every IPv4
client's forwarded headers, so any client could choose its own address and origin; `::/0` is just as
wrong: it trusts every IPv6 client; `::ffff:0:0/96`, the whole IPv4-mapped range, is just as wrong:
it trusts every IPv4 client.

`csrf: {}` implicitly trusts the URL origin, that published public origin, and, when the browser
sends `Sec-Fetch-Site: same-origin`, the validated leftmost `X-Forwarded-Proto`/`X-Forwarded-Host`
candidate (URL host when absent); that candidate is only compared with the browser's `Origin`, so it
does not need `trustForwardedHost`. The gate matters because scripts can set `X-Forwarded-*` on a
CORS request the server admits, and cannot set `Sec-Fetch-Site`. It grants no proxy trust to other
consumers. A request whose `Sec-Fetch-Site` is present and anything but `same-origin` is checked
against the URL origin and `trustedOrigins` only: a browser cannot send the target's real public
origin cross-site, and a trusted proxy that passes a client's `X-Forwarded-Host` through would
otherwise publish a host the attacker then matches. A request with `Sec-Fetch-Site: cross-site` and
neither `Origin` nor `Referer` is refused. Cross-site origins still fail; `trustedOrigins` adds
explicit application origins.

Cloudflare Workers and plain `adapter.fetch()` calls have no socket peer. On Workers use
`ipSecurity: { trustProxy: true, ipHeader: 'CF-Connecting-IP' }`; Cloudflare overwrites that header.
That header vouches for the client address only; the public origin comes from the request URL. Build
security-sensitive links, including password resets, from a configured base URL, rather than a
request-derived host.

### Compress pages at the proxy

On Node, Bun and Deno the full-stack build writes `.br` and `.gz` copies of its client files, and
the server sends them. Nothing compresses HTML pages, React Router's `.data` answers or JSON; do
that at the proxy or CDN.

```nginx
gzip on;
gzip_types application/json text/x-script;
```

`text/html` is always on in nginx. nginx leaves a response that already has a `Content-Encoding`
alone.

Do not compress a page that holds a secret beside text taken from the request, such as a search term
from the URL: an outsider who can choose that text and see the compressed size can work out the
secret. The session plugin's CSRF token is such a secret, because it stays the same for the whole
session. Turn compression off for a page that has both a form and such text.

## Backup and restore

Back up the database state your composition actually uses: application tables, the migration ledger,
and configured outbox, inbox, tier-C idempotency and audit tables. These stores are described in
[database migrations](./database-errors-health.md#migrations-and-readiness),
[outbox](./messaging-reliability.md#transactional-outbox),
[inbox](./messaging-reliability.md#consumer-inbox),
[tier C](../packages/idempotency-plugin/README.md#tier-c-the-work-and-its-record-commit-together),
and [audit row shape](../packages/audit-plugin/README.md#database-row-shape).

Database backups do not include Redis-backed sessions or caches, or broker queues. Use each
backend's own persistence and backup procedures; Setu-TS ships no backup tool. See the
[session stores](../packages/session-plugin/README.md),
[cache stores](../packages/cache-plugin/README.md), and
[broker backends](../packages/messaging-plugin/README.md).

After a restore, `/ready` detects missing applied migrations only when the application configures
`DatabasePlugin({ readiness: { migrations } })`; connection readiness alone does not verify the
schema ([migration readiness](./database-errors-health.md#migrations-and-readiness)). Restored
pending outbox rows can publish again: delivery is at least once, and only consumers using the inbox
whose markers survived the same restore can de-duplicate them
([outbox promise](./messaging-reliability.md#the-promise),
[inbox promise](./messaging-reliability.md#the-promise-1)). Tier-C idempotency records written after
the backup are lost, so a client or provider re-send can run that work again
([tier-C guarantee](../packages/idempotency-plugin/README.md#tier-c-the-work-and-its-record-commit-together)).
Restore related business rows and their delivery/idempotency records consistently, then check
readiness and reconcile external side effects before reopening traffic.

## Cloudflare Workers

A Worker is not a container. It has no `listen()`, so there is no image to build; it deploys with
Wrangler:

```bash
cd apps/cloudflare
npx wrangler deploy
```

Bindings (KV, R2, D1, Queues, Durable Objects) are declared in `wrangler.toml` and reach the
application through `CloudflarePlugin`. Nothing on this page — probes, graceful shutdown, RBAC, HPA
— applies; the platform handles all of it.

## Details: this repository's images and manifests

The sections below describe the images, Compose stack and Kubernetes chart that build and run the
examples under [`apps/`](../apps/), and the gate that keeps them working. Read them to adapt the
chart or to see what the generated files are measured against; a scaffolded project does not need
them.

### Container images

This section describes the images that build the examples in this repository.

Two Dockerfiles cover the server examples, selected with `--build-arg APP=<name>`. The examples that
need another image shape, such as `full-stack` (its frontend builds first) and `cloudflare`, are
listed with their reasons in `scripts/check-deploy.ts`:

| File                                                          | Base                            | Use it when                                                            |
| ------------------------------------------------------------- | ------------------------------- | ---------------------------------------------------------------------- |
| [`docker/Dockerfile`](../docker/Dockerfile)                   | `node:24-alpine`                | The general case. Ships Node and the app's production dependencies.    |
| [`docker/Dockerfile.compiled`](../docker/Dockerfile.compiled) | `gcr.io/distroless/cc-debian12` | You want no shell, no package manager and no interpreter in the image. |

```bash
# A server example under apps/
docker build -f docker/Dockerfile --build-arg APP=rest-api -t setu/rest-api:m39 .

# The single-binary variant
docker build -f docker/Dockerfile.compiled --build-arg APP=compiled-binary -t setu/compiled:m39 .
```

#### The build context must be the repository root

Note the trailing `.` above: the context is the repo root, not the application directory, and this
is a correctness requirement rather than a convention. An example is a member of the pnpm workspace:
it depends on `@setu-ts/*` as `workspace:^`, and only the root `pnpm-workspace.yaml` and
`pnpm-lock.yaml` let `pnpm install --frozen-lockfile --filter <app>...` link those members. The
build stage compiles the members the app needs with `tsc -b`, and `pnpm deploy --prod` copies the
app with each workspace dependency's packed `dist/`, so the runtime stage runs the built framework
rather than its source.

Building from source also means an image tracks your working tree rather than a published snapshot,
which is what you want during a version bump, when the pinned version is not on npm yet.

#### Dotenv files never reach an image

The generated workspace `.dockerignore` excludes `**/.env` and `**/.env.*`, so the committed
`.env.test` too, and keeps `!**/.env.example`; the root `.gitignore` ignores `.env`/`.env.*` and
keeps the example. The rules cover the default `.env` and any name beginning `.env.`. A custom
`--dotenv name` that does not match those patterns is recorded on the member's `envFilePaths` by
`setu generate app`, `setu adopt`, `setu add` and `setu credentials init`, and the managed
`.dockerignore` lists it by its path from the workspace root (for example `apps/billing/local.env`):
that file sits at the workspace root, and a pattern without a slash matches only there. Because the
file is regenerated from the record, the entry survives every later `generate app`.

`setu adopt` moves a configured single-segment dotenv pair into the member, where the member's
`envFilePath` reads it, and writes `apps/<member>/.gitignore` with `/<name>` for the moved dotenv
file (never its `.example`, which stays committed). The member rule matters because a root rule such
as `/.env` is anchored to the repository root and would stop matching after the move; a nested
`.gitignore` is anchored to its own directory, so the secret stays ignored. A moved name the generic
rules do not cover is recorded in the member's `envFilePaths`, so the root `.dockerignore` lists it.
The member's `.gitignore` also repeats the project's own `.gitignore` rules when one is anchored to
something that moved. A multi-segment `envFilePath` inside a folder that moves, such as `src/`, goes
with it, and the member's `.gitignore` names it. Any other is left at the root with the step
printed: move it by hand and add an ignore rule beside it, because a pattern containing a slash is
anchored to its directory and the root rule would stop matching after the move. When `envFilePath`
lists several files, or the CLI cannot read it, the step for those still at the root is printed too.

#### Pin the base image and pnpm

Both Dockerfiles use a `node:24` base and install the same pnpm version the root `package.json` pins
in `packageManager`. A floating tag makes a runtime upgrade arrive on an unrelated day.

#### Image size

The compiled variant is a Node
[single executable application](https://nodejs.org/api/single-executable-applications.html) (SEA):
the app is bundled with esbuild and injected into a copy of the `node` binary. It does **not**
produce a small image. Measured with `docker images`:

| Image                                          | Size   |
| ---------------------------------------------- | ------ |
| Node SEA → `distroless/cc` (`compiled-binary`) | 211 MB |
| `node:24-alpine` + `tsx` (`minimal`)           | 268 MB |
| `node:24-alpine` + `tsx` (`rest-api`)          | 289 MB |

The SEA embeds the whole Node runtime, so the win over the alpine image is modest, and it is about
4.7× the 44.9 MB the Deno-compiled image measured before the move to Node. Prefer the compiled
variant for its **reduced attack surface** — no shell, no package manager, nothing to exec — not for
size.

Because the binary embeds the Node it was built with, a Node security release reaches it only
through a rebuild: build again with `--pull` after every Node patch, or the deployed binary keeps
every flaw that release fixed.

`scratch` is not an option: the binary is dynamically linked against glibc (`libc`, `libstdc++`,
`libgcc_s` and three more), so it needs a base that provides them. `distroless/cc-debian12` is the
floor. For the same reason the SEA is built on the **Debian** Node image, not Alpine — an Alpine
builder copies a musl `node` binary, which will not run on a glibc base.

#### Ports are arguments, not `$PORT`

The examples read their port from `process.argv[2]`, defaulting to 3000, so the image passes it
positionally and Kubernetes overrides the container `args`. The image's `ENTRYPOINT` is
`node --import tsx` and its `CMD` is `main.ts 3000`, so the chart's `args` repeat the script name
before the port. There is no `PORT` environment variable.

### Local development with Compose

This section describes the Compose stack in this repository.

[`docker/compose.yaml`](../docker/compose.yaml) brings up an example with Redis:

```bash
docker compose -f docker/compose.yaml up --build             # realtime + redis
APP=rest-api docker compose -f docker/compose.yaml up --build # any other example
APP_PORT=13000 docker compose -f docker/compose.yaml up       # if 3000 is taken
```

The OpenTelemetry collector sits behind a **profile**, because the reference configuration
([`docker/otel-collector/collector-config.yaml`](../docker/otel-collector/collector-config.yaml),
owned by the telemetry fan-out guide) requires Datadog, New Relic and Azure credentials and would
crash-loop without them:

```bash
export DD_API_KEY=... NEW_RELIC_LICENSE_KEY=... APPLICATIONINSIGHTS_CONNECTION_STRING=...
docker compose -f docker/compose.yaml --profile telemetry up
```

It runs the **contrib** distribution; the `datadog` and `azuremonitor` exporters are not in the core
collector build. See [the fan-out guide](./telemetry-collector-fanout.md).

### Kubernetes

This section describes the chart and rendered manifests in this repository.

**Requires Kubernetes 1.30 or newer**, declared as `kubeVersion` in the chart so `helm install`
refuses an older cluster with a clear message rather than failing obscurely. The constraint comes
from `lifecycle.preStop.sleep`, which is beta and enabled by default only from 1.30: a 1.28 API
server rejects the Deployment outright (`unknown field "…lifecycle.preStop.sleep"`), and on 1.29 the
field parses while the action stays inert behind the `PodLifecycleSleepAction` gate — which would
silently remove the drain window. To run on an older cluster, set `preStopSleepSeconds` aside and
replace the `preStop` block with an `exec` sleep (note the distroless image has no shell).

The chart in [`k8s/chart/`](../k8s/chart) is the single authored source. The plain YAML in
[`k8s/manifests/`](../k8s/manifests) is **rendered from it** and committed, so you can read and
apply the objects without installing Helm:

```bash
kubectl create namespace setu
kubectl apply -f k8s/manifests/
```

Or install the chart directly, which is what you want for anything but a quick look:

```bash
helm install setu k8s/chart --namespace setu --create-namespace \
  --set image.repository=my-registry/my-app --set image.tag=1.0.0
```

The two never disagree: `pnpm run check:deploy --render` re-renders and fails on any difference, and
`pnpm run deploy:render` regenerates the committed copy.

Both directories are in `.prettierignore`, for different reasons. `k8s/chart/templates` is not valid
YAML before rendering — `{{ }}` and block conditionals — so a formatter cannot parse it at all.
`k8s/manifests` is a **generated artifact** compared byte-for-byte against `helm template` output;
formatting it would put the formatter and the render gate in a fight over the same file, each
undoing the other.

#### The manifests pin their namespace

Every rendered object carries `metadata.namespace: setu`. That is deliberate. The RoleBinding below
must name its ServiceAccount's namespace explicitly, so a namespace-agnostic render would produce a
binding that applies cleanly into any namespace and grants permission in exactly one. To target a
different namespace, re-render:

```bash
helm template setu k8s/chart -f k8s/render-values.yaml --namespace my-namespace --output-dir out
```

#### What the chart renders

| Object                  | Gated by                      | Notes                                                             |
| ----------------------- | ----------------------------- | ----------------------------------------------------------------- |
| Deployment              | always                        | Probes, graceful shutdown, security context, env projection.      |
| Service                 | always                        | Also the object Kubernetes generates EndpointSlices from.         |
| ServiceAccount          | `serviceAccount.create`       |                                                                   |
| Role + RoleBinding      | `serviceDiscovery.enabled`    | EndpointSlice read access; **off** by default.                    |
| ConfigMap               | `config` non-empty            | Projected with `envFrom`.                                         |
| Secret                  | `secrets` non-empty           | Projected with `envFrom`. Prefer a real secret manager.           |
| Ingress                 | `ingress.enabled`             | Off by default; no cloud-specific annotations shipped.            |
| HorizontalPodAutoscaler | `autoscaling.enabled`         | Needs metrics-server, or it reports `<unknown>` and never scales. |
| PodDisruptionBudget     | `podDisruptionBudget.enabled` | Voluntary disruption only.                                        |

#### Probe paths

`livenessProbe` and `readinessProbe` point at **`/live`** and **`/ready`** — the paths
`HealthPlugin` actually registers, alongside `/health`.

`/health/live` and `/health/ready` do **not** exist. They 404, and a 404 liveness probe makes the
kubelet restart a perfectly healthy pod forever. If you change `probes.live`/`probes.ready`, change
them to something your application serves.

This also means the application must register `HealthPlugin` at all. `apps/minimal` does not — it
imports only the kernel and runtime and serves a single `/` route — so a Deployment of it never
passes readiness. The committed manifests reference `apps/rest-api`, which reaches HealthPlugin
through `rest-starter`.

#### What the probes measure

Probe HTTP bodies default to status-only checks:
`{ status, timestamp, checks: { name: { status } } }`. They omit runtime version, hostname,
indicator data, and latency. Dashboards needing full data set `HealthPlugin({ details: true })` (a
starter uses `health: { details: true }`) and should protect those detailed endpoints. Programmatic
reports retain full data; probe HTTP status rules stay the same.

The three endpoints aggregate the registered indicators differently:

| Endpoint  | `200` when                                        | `503` when                                                   |
| --------- | ------------------------------------------------- | ------------------------------------------------------------ |
| `/live`   | the process responds at all                       | (never — liveness is always `200` while the process answers) |
| `/ready`  | **every** indicator included in readiness is `up` | any of those is `down` **or `degraded`**                     |
| `/health` | no indicator is `down`                            | any indicator is `down`                                      |

<!-- version:history -->

A `degraded` replica is therefore **withdrawn from its Service** by `/ready` while still answering
`/health` with `200` — it is impaired, not dead. Since 0.1.0-alpha.9 the gRPC health bridge agrees:
a `degraded` process reports `NOT_SERVING` on `grpc.health.v1.Health/Check` rather than `SERVING`,
so gRPC load balancers stop routing to it at the same moment Kubernetes does (before 0.1.0-alpha.9
the two faces disagreed).

<!-- version:history -->

Since 0.1.0-alpha.9 the plugin indicators for `messaging`, `realtime-backplane`, `storage`, `mail`,
`queue`, and `service-discovery` report **reachability** as well as lifecycle — a backend that is
configured but unreachable is `down`, not `up` — except the backplane, which stays `up` with
`data.reachable: false` because local delivery still works. The full classification of every
indicator in the framework is in [health-indicators.md](health-indicators.md).

#### Nothing in the request pipeline may refuse a probe

A probe reaches the process through the **same middleware pipeline** as ordinary traffic, so any
global middleware that can short-circuit can fail a probe — and a failed liveness probe is a
container restart, not a dropped request. The consequence is asymmetric: an overloaded replica that
answers `/live` keeps serving, while one that refuses it is killed and restarted straight back into
the same load.

Two first-party middlewares therefore exempt the operational paths **by default**, and both defaults
are the same six — `/live`, `/ready`, `/health`, `/metrics`, `/openapi.json`, `/docs`:

| Middleware                                  | Option    | Why it would otherwise refuse a probe                                                                              |
| ------------------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------ |
| `rateLimitMiddleware` (`auth-plugin`)       | `exclude` | An exhausted bucket answers `429` — including to the kubelet, which restarts a container whose only fault is load. |
| `tenantMiddleware` (`multi-tenancy-plugin`) | `exclude` | With `required: true` a probe carries no tenant header, so the replica never becomes ready.                        |

A caller-supplied list **replaces** those defaults rather than extending them, so spread the
exported constant to keep them:

```typescript
import { DEFAULT_RATE_LIMIT_EXCLUDED_PATHS, rateLimitMiddleware } from '@setu-ts/auth-plugin';

app.middleware.add(
  rateLimitMiddleware({
    windowMs: 60_000,
    max: 100,
    exclude: [...DEFAULT_RATE_LIMIT_EXCLUDED_PATHS, /^\/internal\//],
  }),
);
```

If you move the probes (`HealthPlugin({ endpoints })`) or add your own operational routes, add the
new paths to every exclusion list that governs them — and to the `livenessProbe`/`readinessProbe`
paths in the manifest, which must agree. Any other global middleware that can short-circuit — an IP
allowlist, a CSRF check, an auth guard added at the pipeline level — needs the same exemption; only
these two carry it by default.

#### Security context

The chart sets `runAsNonRoot: true`, `readOnlyRootFilesystem: true`, drops all capabilities, and
requires a **numeric** `runAsUser`. Numeric is not optional: with `runAsNonRoot`, Kubernetes refuses
an image whose user is a name, because it cannot verify a name is not root —

```
container has runAsNonRoot and image has non-numeric user (node), cannot verify user is non-root
```

— and Docker resolves the name happily, so this fails **only** under Kubernetes. Match the value to
your image:

| Image                        | `podSecurityContext.runAsUser` |
| ---------------------------- | ------------------------------ |
| `docker/Dockerfile`          | `1000` (the `node` user)       |
| `docker/Dockerfile.compiled` | `65532` (distroless `nonroot`) |

Because the root filesystem is read-only, `/tmp` is mounted as an `emptyDir`. Do **not** mount a
volume over `/srv`: the image holds the app and its installed dependencies there, and an empty
volume would hide them, so the container could not start.

### Service discovery and RBAC

`ServiceDiscoveryPlugin({ provider: 'kubernetes' })` reads EndpointSlices from the API server and
authenticates with the pod's projected ServiceAccount token. It therefore needs RBAC that nothing in
the framework can grant itself. Set `serviceDiscovery.enabled=true` and the chart renders:

```yaml
rules:
  - apiGroups: ['discovery.k8s.io']
    resources: ['endpointslices']
    verbs: ['get', 'list', 'watch']
```

Those verbs are what the provider actually issues: it LISTs
`/apis/discovery.k8s.io/v1/namespaces/{ns}/endpointslices` and re-LISTs on every watch event. The
Role is namespace-scoped because the provider takes a single `namespace` option and never reads
across namespaces.

The gate verifies this with `kubectl auth can-i` rather than by reading the YAML, because a wrong
apiGroup or a missing verb renders and applies perfectly cleanly and only fails at runtime.

It is **off by default**: an application that does not use the provider should not carry cluster
read permission. Leave it off and the Deployment also sets `automountServiceAccountToken: false`.

RBAC alone is not enough: the API server presents a cluster-internal CA that `fetch` rejects, and no
code change fixes that from inside the process. Point the runtime at the CA bundle Kubernetes mounts
into every pod at the fixed service-account path:

- Deno: `DENO_CERT=/var/run/secrets/kubernetes.io/serviceaccount/ca.crt`
- Node: `NODE_EXTRA_CA_CERTS=/var/run/secrets/kubernetes.io/serviceaccount/ca.crt`

A reader who gets the RBAC above right but omits the CA still fails — on a TLS error rather than a
`403`, which is easy to misread as a permissions problem. The readiness probe logs that cause once
at `warn` (`service-discovery-plugin: kubernetes`), so a pod that never becomes ready says why. The
`http` option is the alternative: supply your own `IDiscoveryHttp` over a TLS-configured client. The
full in-cluster setup, including token rotation, is documented in the
[service-discovery plugin](../packages/service-discovery-plugin/README.md#kubernetes-in-cluster-tls).

> **Scope.** These are the platform objects. Resolving a name to instances, load-balancing across
> them, watching for changes and ejecting outliers are the plugin's job, documented with the service
> discovery plugin.

### The deployment gate

```bash
pnpm run check:deploy               # render drift + image builds + compose + generated
pnpm run check:deploy --render      # just the manifest/chart drift check
pnpm run check:deploy --cluster     # real kind cluster: apply, roll out, serve, check RBAC
pnpm run check:deploy --generated   # scaffold a workspace, build ITS image, serve it air-gapped
pnpm run check:deploy --workspace   # scaffold a workspace, root test, setu workspace deploy to kind
pnpm run deploy:render              # regenerate k8s/manifests/ from the chart
```

`--cluster` creates a kind cluster, loads the locally built image, applies the **committed**
manifests, waits for the rollout (which only completes if the readiness probe passes), serves a
request through the Service, and asserts the ServiceAccount can list and watch EndpointSlices. Set
`KEEP_CLUSTER=1` to keep the cluster for debugging.

`--generated` covers the deployment a USER gets, which no other check built: it scaffolds a
workspace with the CLI into a temporary directory, builds the workspace's **generated** Dockerfile,
and runs the image under the posture the generated manifest sets — read-only root, one writable
`/tmp`, no network. It passes only when the member **serves** `/health`: a start that dies at import
and one that boots but cannot serve must both fail. Absent Docker it exits 77 like the rest.

When the required tooling is absent the gate exits **77**, the same "reported a skip" code the apps
gate uses, so a missing prerequisite can never be mistaken for a pass.

Each check is known to discriminate — every one of these was broken deliberately and observed
failing:

| Break                                            | What fails                                                                                   |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| Probe path → `/health/live`                      | Rollout never completes; ready replicas stay 0.                                              |
| Remove `COPY pnpm-lock.yaml` from the Dockerfile | `pnpm install --frozen-lockfile` refuses: `ERR_PNPM_FROZEN_LOCKFILE_WITH_OUTDATED_LOCKFILE`. |
| Restore `--no-lock` in the generated `CMD`       | The air-gapped `--generated` run dies fetching an uncached npm transitive dependency.        |
| Hand-edit a committed manifest                   | `--render` fails and names the file.                                                         |
| Drop `watch` from the discovery Role             | `kubectl auth can-i watch` answers `no`.                                                     |
| Point the Service selector at a missing label    | Endpoints go empty and the request is refused — while `kubectl apply` still succeeds.        |

The generated-image gate builds commented `deno.json`, `deno.jsonc`, and inherited-import layouts,
inspecting each image for the development entry and connector cache. It then boots a real Redis
broker under a read-only filesystem with no external network to verify lazy driver resolution and
`/health`.
