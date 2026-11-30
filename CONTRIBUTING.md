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

- Node.js 24;
- Corepack and the pnpm version pinned in `package.json`;
- Docker for accounts-mode and runtime integration work;
- Chromium for browser tests.

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm build
```

Run local mode with a trusted test project:

```sh
WH_WORKSPACE=/absolute/path/to/project corepack pnpm start:runner
corepack pnpm start:api
```

The API opens on <http://127.0.0.1:4310> by default.

## Change guidelines

- Keep browser, API, runtime, and runner responsibilities separate.
- The browser imports public contracts only and never chooses a host command,
  executable path, workspace root, or container option.
- Let OMP, Codex, and Claude Code own their native session history. Do not add a
  second durable transcript or automatically replay uncertain prompts.
- Validate external input at process boundaries.
- Keep controls capability-driven; do not present unsupported actions.
- Treat Skills, MCP servers, Tools, Dockerfiles, and workspace code as trusted
  executable input.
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
```

For browser-facing behavior:

```sh
corepack pnpm exec playwright install chromium
corepack pnpm test:e2e
```

The Docker lifecycle integration requires a Linux Docker host:

```sh
WH_DOCKER_TEST=1 node --test tests/runtime-docker.test.ts
```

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
