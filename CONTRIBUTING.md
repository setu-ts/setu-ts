# Contributing to Setu-TS

Thank you for helping improve Setu-TS. The project is pre-1.0 and welcomes reports from applications
using it in production-like conditions, documentation improvements, focused bug fixes, and plugins
that use the published capability model.

Anyone can open an issue or start a discussion. Only repository collaborators can open pull
requests. Share proposed patches and ideas in an issue or discussion. A maintainer makes accepted
changes on a repository branch.

## Choose the right channel

| You have                              | Start here                                                                                                                                     |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| A question or setup concern           | The [Q&A discussion category](https://github.com/setu-ts/setu-ts/discussions/categories/q-a)                                                   |
| Adoption experience or beta feedback  | The [Beta feedback category](https://github.com/setu-ts/setu-ts/discussions/categories/beta-feedback)                                          |
| A feature or API idea                 | The [Ideas discussion category](https://github.com/setu-ts/setu-ts/discussions/categories/ideas)                                               |
| A reproducible defect                 | A [Bug Report](https://github.com/setu-ts/setu-ts/issues/new?template=bug-report.yml)                                                          |
| A runtime compatibility problem       | A [Compatibility Report](https://github.com/setu-ts/setu-ts/issues/new?template=compatibility-report.yml)                                      |
| A documentation problem or correction | A [Documentation issue](https://github.com/setu-ts/setu-ts/issues/new?template=documentation.yml)                                              |
| A proposed patch                      | The issue it fixes, or the [Ideas discussion category](https://github.com/setu-ts/setu-ts/discussions/categories/ideas) when there is no issue |
| A security vulnerability              | [SECURITY.md](SECURITY.md) — do not create a public issue or discussion                                                                        |
| Conduct concern                       | [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)                                                                                                       |

Search existing discussions and issues before opening a new one. Keep conversations constructive and
focused on the behaviour, documentation, or proposal at hand.

## From report to contribution

1. Discuss new APIs, plugins, behaviour changes, and non-trivial work before writing code. A
   maintainer will confirm whether the proposal fits the roadmap and identify the issue that owns
   it.
2. Open a focused issue with a reproducible problem or agreed acceptance criteria.
3. Share a proposed patch or suggested wording in the issue or discussion. Small documentation
   corrections can go straight into an issue if the expected wording is clear.
4. For an accepted change, a maintainer creates a repository branch from `develop` and opens a pull
   request against `develop`. The maintainer keeps the change scoped to the linked issue, adds any
   needed tests and documentation, and explains trade-offs in the pull request.

Opening a discussion or issue does not promise acceptance, implementation, review, or merge.
Maintainers decide the public API, architecture, and release scope.

## Pull-request validation

Before pushing, maintainers run the [local CI runner](docs/local-ci.md) (`ci:local`), or the shards
a change touches, on the repository branch. They run CodeRabbit through its CLI where required by
[CLAUDE.md](CLAUDE.md). GitHub CI on the pull request runs the full set of jobs and is the merge
gate.

For work performed in a repository branch, install Node 24 and pnpm 12.11.2, then run
`pnpm install --frozen-lockfile`. Deno is on `PATH` only where a Deno runtime is the subject:
`pnpm run test:deno-lane`, the `fmt`/`fmt:check` pair (which runs `deno fmt` over the five generated
SDK client fixtures), and the CLI's `--runtime deno` e2e suites that `pnpm test` runs. The relevant
checks are:

```bash
pnpm run fmt:check
pnpm run lint
pnpm run check
pnpm run test:tooling
pnpm test
pnpm test:coverage
pnpm run test:deno-lane
pnpm run test:tooling:coverage
```

Package tests and root tooling tests import from `vitest`; the root tests run in the `tooling`
Vitest member. Node coverage is measured per member with a 90% per-file branch/function/line bar; a
failed targeted run is authoritative. Select members with `pnpm test:coverage cli runtime` or
`pnpm run test:coverage:pkg cli runtime`; use the member basename or its workspace path. Running
without selections measures every member.

The local CI runner requires Linux and Docker.

Changes to a published package also require its documented coverage and publish checks. See
[AI_GUIDELINES.md](AI_GUIDELINES.md) for the complete engineering requirements that apply once a
maintainer has accepted implementation work.

## Contribution expectations

- Use a clear, minimal reproduction for defects; include the Setu-TS version, runtime, packages,
  expected behaviour, actual behaviour, and safe logs.
- Do not include credentials, access tokens, private endpoints, customer data, or vulnerability
  details in public reports.
- Preserve the framework's runtime independence and public-contract boundaries. Do not add an API,
  dependency, or plugin coupling without prior agreement.
- Write accessible, factual documentation and examples. Documentation corrections are valuable
  contributions.
- Follow the [Code of Conduct](CODE_OF_CONDUCT.md) in every project space.

## Maintainer triage

Maintainers use this order: acknowledge the report, reproduce or clarify it, decide its scope, and
then accept it, schedule it, or close it with a reason. Discussions that become actionable work are
converted into or linked to an issue, so that the decision and acceptance criteria remain visible.
