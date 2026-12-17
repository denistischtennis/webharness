# Contributing to webharness

Thanks for helping improve webharness.

## Before you start

- Read [AGENTS.md](AGENTS.md) for repository rules.
- Read [Architecture](docs/architecture.md) before changing process ownership,
  authentication, session lifecycle, persistence, or browser/runtime contracts.
- Open an issue or discussion before a large architectural change.
- Never add provider credentials, prompts, tool output, user data, proprietary
  binaries, licenses, or generated workspace state to the repository.

## Development setup

Requirements:

- .NET SDK 10.0.405 for the host backend;
- Node.js 24, Corepack, and the pnpm version pinned in `package.json` for the
  browser and workspace runner;
- PostgreSQL 17 for API and gateway integration work (the test suite uses
  Testcontainers);
- Docker for runtime integration work;
- Chromium for browser tests.

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm build
dotnet build backend/WebHarness.slnx
```

Run the host services with the environment from `.env` loaded:

```sh
corepack pnpm host:gateway
corepack pnpm host:runtime
corepack pnpm host:api
```

The API opens on <http://127.0.0.1:4310> by default and applies EF Core
migrations at startup. Create an account with
`corepack pnpm host:cli create-admin <username>`.

Use the runner directly with a trusted test project when testing workspace
behavior:

```sh
WH_WORKSPACE=/absolute/path/to/project corepack pnpm start:runner
```

## Change guidelines

- Keep browser, API, runtime, and runner responsibilities separate.
- The browser imports public contracts only and never chooses a host command,
  executable path, workspace root, or sandbox option.
- Let OMP and Grok Build own their native session history. Do not add a
  second durable transcript or automatically replay uncertain prompts.
- Validate external input at process boundaries.
- Keep controls capability-driven; do not present unsupported actions.
- Treat Skills, MCP servers, Tools, and workspace code as trusted executable
  input.
- Update the README for user-visible or operational changes and
  `docs/architecture.md` for boundary or lifecycle changes.

## Checks

Run the narrow test while developing. Before submitting a change, run:

```sh
corepack pnpm format
corepack pnpm lint
corepack pnpm typecheck
corepack pnpm test
corepack pnpm build
dotnet build backend/WebHarness.slnx
dotnet test backend/tests/WebHarness.Tests
```

For browser-facing behavior:

```sh
corepack pnpm build
corepack pnpm exec playwright install chromium
corepack pnpm test:e2e
```

The browser suite starts the built C# API and a throwaway PostgreSQL 17
container, so run `dotnet build` first and keep Docker available. Set
`WH_TEST_DATABASE_URL` to use an existing PostgreSQL instance instead; each run
creates and drops a uniquely named database. The suite also requires the
browser bundle in `dist/`, which `corepack pnpm build` produces.

Tests use deterministic loopback providers. Do not call paid providers or
require personal credentials in CI.

## Pull requests

Include:

- the user-visible behavior or defect;
- the boundary or invariant affected;
- the exact checks run and their results;
- screenshots for visible desktop and mobile changes;
- migration, rollback, or compatibility notes when persistent state changes.

Keep pull requests focused. Do not mix unrelated formatting, dependency, or
cleanup changes with a behavioral change.
