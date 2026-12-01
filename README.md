# webharness

[![Check](https://github.com/denistischtennis/webharness/actions/workflows/check.yml/badge.svg)](https://github.com/denistischtennis/webharness/actions/workflows/check.yml)

A self-hosted browser workspace for coding agents.

webharness gives Oh My Pi, OpenAI Codex, and Claude Code a shared web interface
without replacing their native sessions or history. Run it against one trusted
project on your machine, or operate persistent Docker workspaces for a trusted
team.

![webharness workspace with an agent conversation, tool activity, and file explorer](docs/images/webharness-workspace.png)

> [!IMPORTANT]
> webharness is designed for trusted users and trusted code. Accounts mode
> provides authentication and workspace separation, but containers share the
> host kernel and can be configured with powerful capabilities. It is not a
> hostile multi-tenant sandbox and should not be exposed directly to the public
> internet.

## What you get

- Streaming chat with thinking, tool calls, approvals, cancellation, and native
  history.
- Multiple named workspaces and sessions from one responsive desktop/mobile UI.
- Oh My Pi, OpenAI Codex, and Claude Code behind one capability-aware interface.
- File browsing and previews, Git status and diffs, and interactive workspace
  terminals.
- Text, image, PDF, and document attachments when the selected harness and model
  support them.
- Model/provider management with encrypted API keys, usage reporting, budgets,
  diagnostics, and audit history.
- Account-global Skills, MCP servers, and executable Tool packages.
- Per-workspace Dockerfiles with build logs, immutable image history, rollback,
  and a persistent `/home/node` volume.
- An installable app shell, browser notifications, and explicit idle shutdown.

## Supported agents

| Agent                                                         | Integration                 | Highlights                                                                                   |
| ------------------------------------------------------------- | --------------------------- | -------------------------------------------------------------------------------------------- |
| [Oh My Pi](https://omp.sh)                                    | Agent Client Protocol (ACP) | Live steering, native commands, model and effort controls, Skills, MCP, tasks, and subagents |
| [OpenAI Codex](https://github.com/openai/codex)               | Native App Server JSON-RPC  | Native threads, images, approvals, cancellation, `/compact`, and `/review`                   |
| [Claude Code](https://docs.anthropic.com/en/docs/claude-code) | Official Agent SDK          | Native sessions, text/images/PDFs, approvals, cancellation, commands, and model selection    |

The browser shows only features advertised by the active harness. Unsupported
controls are disabled instead of being simulated.

## Choose a mode

| Mode     | Best for                                          | Isolation and persistence                                                                                  |
| -------- | ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Local    | One person working in an existing trusted project | Runs the agent directly with your OS permissions; one native OMP conversation                              |
| Accounts | A trusted team or several persistent environments | Invite-only accounts; one Docker container and named volume per workspace; multiple harnesses and sessions |

Start with local mode if you want to evaluate the UI. Use accounts mode when
you need persistent workspaces, multiple users, provider management, or custom
workspace images.

## Quick start: local mode

### Requirements

- Linux or macOS with Unix-domain sockets.
- Node.js 24.
- The pnpm version pinned in `package.json` (Corepack installs it for you).
- [Oh My Pi](https://omp.sh) configured with a working model and available as
  `omp` on `PATH`.

Clone and build webharness:

```sh
git clone https://github.com/denistischtennis/webharness.git
cd webharness
corepack pnpm install --frozen-lockfile
corepack pnpm build
```

Start the runner in one terminal:

```sh
WH_WORKSPACE=/absolute/path/to/your/project corepack pnpm start:runner
```

Start the web API in a second terminal:

```sh
corepack pnpm start:api
```

Open <http://127.0.0.1:4310>.

For browser hot reload, also run `corepack pnpm dev` and open
<http://127.0.0.1:5173>. Local mode has no login; keep it on loopback and use it
only with a project and agent configuration you trust.

### Local configuration

| Variable       | Default              | Purpose                                                     |
| -------------- | -------------------- | ----------------------------------------------------------- |
| `WH_WORKSPACE` | Current directory    | Project directory exposed to the runner                     |
| `WH_OMP_BIN`   | `omp`                | OMP executable                                              |
| `WH_AGENT_DIR` | OMP default          | Optional isolated OMP agent/configuration directory         |
| `WH_STATE_DIR` | `.workspace-harness` | Shared API/runner state directory; must be private (`0700`) |
| `WH_API_HOST`  | `127.0.0.1`          | API bind address                                            |
| `WH_API_PORT`  | `4310`               | API port                                                    |
| `WH_MCP_FILE`  | unset                | Optional operator-owned ACP MCP configuration               |

To use the pinned OMP version without a global installation:

```sh
WH_WORKSPACE=/absolute/path/to/your/project \
  npm exec --yes --package=bun@1.4.5 \
  --package=@oh-my-pi/pi-coding-agent@19.2.1 \
  -c 'corepack pnpm start:runner'
```

## Self-host accounts mode

Accounts mode adds:

- invite-only Admin and Owner accounts;
- persistent Docker workspaces and multiple named sessions;
- OMP, Codex, and Claude Code workspace selection;
- a private model gateway for OpenAI-compatible and Anthropic providers;
- encrypted provider credentials, usage records, budgets, and diagnostics;
- global Skills, MCPs, Tools, and custom workspace images.

It requires Linux, Docker Engine with the Docker CLI, and PostgreSQL. The
included `compose.yml` starts PostgreSQL; the API, runtime, and model gateway run
as separate Node.js processes.

Follow the [accounts-mode deployment guide](docs/deployment.md) for the complete
setup, environment variables, first administrator invitation, upgrades, and
backups.

## Everyday use

### Workspaces and sessions

Each workspace owns one persistent environment and can contain several native
agent sessions. Creation shows measured progress through runtime, settings,
Skills, MCP, and Tool provisioning; the workspace opens only after those phases
are complete. Sessions can be renamed, stopped, archived, restored, deleted,
bookmarked, and opened in tabs. Deleting an active session stops its native turn
before removing history. Auto-stop pauses idle workspace containers without deleting
their named volumes or native history.

### Models and providers

Owners connect API keys or custom endpoints under **Settings → API Keys &
Providers**. OMP and Codex use OpenAI-compatible providers; Claude Code uses
Anthropic Messages providers. Provider keys are encrypted by the API and are
resolved only inside the private model gateway. Workspace containers receive a
scoped gateway credential, not the upstream provider key.

The checked-in `models.gateway.json` is an example catalog, not a promise that
every listed model or price is current. Review model IDs, capabilities, token
limits, and prices before deployment.

### Skills, MCP servers, and Tools

Accounts mode supports three trusted extension types:

- **Skills**: ZIP packages containing a root `SKILL.md`.
- **MCP servers**: ZIP packages containing a root `mcp.json` and executable
  server files.
- **Tools**: ZIP packages containing a root `tool.json`, declared commands, and
  an optional setup program.

Uploaded extensions execute inside workspaces and must be reviewed like any
other code. The public repository does not include proprietary Tool payloads or
licenses; supply only software you are licensed to use and redistribute.

### Custom workspace images

Open **Workspaces → Image** to extend the pinned webharness image with a custom
Dockerfile and optional ZIP build context. You can build without interrupting
the current container, activate a successful build, roll back to an earlier
digest, or reset to the operator-provided image.

The named `/home/node` volume survives image changes. Put OS packages and system
files in the Dockerfile; keep project files and durable agent state under
`/home/node`. Dockerfiles are trusted host-level build instructions.

## Security model

- The API binds to `127.0.0.1` by default.
- Local mode has no authentication and runs tools with the runner's OS
  permissions.
- Accounts mode authenticates browser requests and authorizes every workspace
  and session action.
- The API does not launch agents; a private runtime owns container lifecycle,
  and the runner inside each workspace owns harness processes and terminals.
- Native harness history remains authoritative. webharness does not maintain a
  second transcript database.
- Workspace containers share the host kernel. Broad capabilities, `/dev/net/tun`,
  custom Dockerfiles, or a mounted Docker socket can make a workspace equivalent
  to host administration.
- Do not use this architecture for mutually untrusted customers. Put the entire
  stack in a dedicated VM, or add a VM/microVM boundary per tenant.
- Named volumes are persistence, not backups.

See [Architecture](docs/architecture.md) for protocol, storage, authorization,
and lifecycle details.

## Development

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm format
corepack pnpm lint
corepack pnpm typecheck
corepack pnpm test
corepack pnpm build
corepack pnpm exec playwright install chromium
corepack pnpm test:e2e
```

CI uses deterministic loopback providers and does not require paid model
credentials. The Docker lifecycle test additionally needs a Linux Docker host:

```sh
WH_DOCKER_TEST=1 node --test tests/runtime-docker.test.ts
```

Before opening a large change, read [AGENTS.md](AGENTS.md) and
[Architecture](docs/architecture.md). Keep the browser, API, runtime, and runner
boundaries explicit; let each harness own its native session history.

## Documentation

- [Accounts-mode deployment](docs/deployment.md)
- [Architecture and protocol](docs/architecture.md)
- [Security policy](SECURITY.md)
- [Contributing](CONTRIBUTING.md)
- [Roadmap](docs/roadmap.md)
- [Repository rules](AGENTS.md)

## Project status

webharness is under active development and currently reports version `0.1.0`.
Configuration and internal APIs may change before a stable release. The project
is self-hosted; there is no official hosted service.

## License

No open-source license has been selected yet. Until a `LICENSE` file is added,
the repository is publicly readable but normal copyright restrictions still
apply.
