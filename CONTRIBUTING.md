# Contributing

## Releasing

1. Bump the versions in `package.json` and `server.json`, and add a CHANGELOG entry.
2. Run `pnpm release:check` and merge the changes.
3. Publish a GitHub release tagged `vX.Y.Z` as latest, not a draft or prerelease, and approve the `npm-release` environment.
4. After npm publish succeeds, the same workflow publishes `server.json` to the official MCP Registry with GitHub OIDC. No approval or secret is needed for that step.

Every release runs the deterministic checks: release tier and version alignment, typecheck, lint, tests, build, package contents and size, publint and ATTW, API diff, documentation coverage, and tarball smoke tests.

- **Patch:** no additional review.
- **Minor:** run one local headless AI review of the diff since the last tag before tagging.
- **Major:** run a deeper local AI review of code and docs, and write a Breaking changes section and a Migration or Upgrading section in the changelog (or include the major version's migration document in the package).

AI reviews are local and never run in CI.
