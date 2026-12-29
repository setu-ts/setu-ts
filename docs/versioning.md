# Versioning policy

Setu-TS is pre-1.0, and the version number says exactly what that means:

| Bump                         | What it carries                                                                                      |
| ---------------------------- | ---------------------------------------------------------------------------------------------------- |
| **Minor** — `0.15` → `0.16`  | New features. A breaking change only when a bug or a community request cannot be solved without one. |
| **Patch** — the third number | Fixes and additions only. Safe to take without reading anything.                                     |

`0.15.0` is planned as the last release with breaking changes of our own choosing. If a later one is
unavoidable, it comes in a minor, is listed in the [CHANGELOG](../CHANGELOG.md) and has a step in
the [upgrade guide](upgrading.md).

Under semver a `^0.14.1` range means `>=0.14.1 <0.15.0`, so a caret pin absorbs patches and stops at
the next minor, the only place a breaking change can come. That is the intended way to depend on
this project today.

<!-- version:history -->

From `0.9.0` the **patch is the normal release** and minors are occasional: a change that would
break a caller or an implementor ships behind its old behaviour first (a flag, an optional member, a
deprecation) and the removal waits for the next minor. Two gates hold the line — a milestone plan
must state what it breaks and which minor carries it, and `release:verify` refuses a patch whose
changelog carries a `BREAKING` entry.

<!-- version:history -->

Releases up to `v0.1.0-alpha.10` used a prerelease suffix instead. Dropping it is a change of label,
not of policy — `0.x` already grants exactly the same licence to break, and it drops the JSR
prerelease penalty that forced every install line to be pinned by hand.

**1.0 is the API freeze**, and its release gates are benchmarks, a security audit, and the Node/Bun
compatibility suites. Until then, read the CHANGELOG before a minor bump.
