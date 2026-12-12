# webharness

[![Check](https://github.com/denistischtennis/webharness/actions/workflows/check.yml/badge.svg)](https://github.com/denistischtennis/webharness/actions/workflows/check.yml)

A self-hosted browser workspace for coding agents.

webharness gives Oh My Pi and Grok Build a shared web interface
without replacing their native sessions or history. Run it against one trusted
project on your machine, or operate persistent Docker Sandboxes microVMs (the
default) or plain Docker containers for a trusted team.

![webharness workspace with an agent conversation, tool activity, and file explorer](docs/images/webharness-workspace.png)

> [!IMPORTANT]
> webharness is designed for trusted users and trusted code. Accounts mode
> provides authentication and workspace separation. Workspaces are Docker
> Sandboxes microVMs by default; container workspaces are explicit and share
> the host kernel. Both modes run agents with root. This is not a hostile
> multi-tenant sandbox and should not be exposed directly to the public
> internet.

## What you get

- Streaming chat with thinking, tool calls, approvals, cancellation, and native
  history.
- Multiple named workspaces and sessions from one responsive desktop/mobile UI.
- Oh My Pi and Grok Build behind one capability-aware interface.
- File browsing and previews, Git status and diffs, and interactive workspace
  terminals.
- Text, image, PDF, and document attachments when the selected harness and model
  support them.
- Model/provider management with encrypted API keys, usage reporting, budgets,
  diagnostics, and audit history.
- Account-global Skills, MCP servers, and executable Tool packages.
- Docker Sandboxes microVM workspaces built from an operator-prepared template
  by default, with a persistent `/home/node` disk and host-side egress policy.
- Optional Docker container workspaces for trusted code when host-kernel
  isolation is acceptable; they use the same workspace image but have weaker
  isolation.
- Per-workspace OpenVPN egress with a host-enforced, fail-closed kill switch.
- An installable app shell, browser notifications, and explicit idle shutdown.

## Supported agents

| Agent                                               | Integration                 | Highlights                                                                                   |
| --------------------------------------------------- | --------------------------- | -------------------------------------------------------------------------------------------- |
| [Oh My Pi](https://omp.sh)                          | Agent Client Protocol (ACP) | Live steering, native commands, model and effort controls, Skills, MCP, tasks, and subagents |
| [Grok Build](https://github.com/xai-org/grok-build) | Agent Client Protocol (ACP) | Native sessions, approvals, cancellation, commands, and model/effort selection               |

The browser shows only features advertised by the active harness. Unsupported
controls are disabled instead of being simulated.

## Choose a mode

| Mode     | Best for                                          | Isolation and persistence                                                                                         |
| -------- | ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Local    | One person working in an existing trusted project | Runs the agent directly with your OS permissions; one native OMP conversation                                     |
| Accounts | A trusted team or several persistent environments | Invite-only accounts; one isolated environment and persistent disk per workspace; multiple harnesses and sessions |

Start with local mode if you want to evaluate the UI. Use accounts mode when
you need persistent workspaces, multiple users, or provider management.

### How it runs

The browser talks only to the web API. The API stores accounts, settings,
providers, budgets, and usage, and delegates workspace lifecycle to a private
runtime over a Unix socket. Each workspace stores an immutable isolation choice:
`sandbox` starts a Docker Sandboxes microVM from the operator-prepared template,
and `container` starts a plain Docker container from the workspace image. The
runtime proxies chat, file, and terminal traffic into either backend with
`sbx exec` or `docker exec`; the runner inside the workspace owns the native
agent processes. The image and template ship Node's `npm`, `npx`, and `corepack`
CLIs and a preloaded pinned pnpm cache, so the runner's test, typecheck, lint,
and build actions work without workspace egress. A private model gateway
outside the workspace holds provider credentials and exposes only scoped
workspace models. The host, not the workspace runner, owns egress policy —
including the per-workspace VPN kill switch.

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
- persistent Docker Sandboxes or container workspaces and multiple named
  sessions;
- per-workspace OpenVPN egress with a host-enforced kill switch;
- OMP and Grok Build workspace selection;
- a private model gateway for OpenAI-compatible and Anthropic providers;
- encrypted provider credentials, usage records, budgets, and diagnostics;
- global Skills, MCPs, and Tools.

It requires Linux, Docker Engine with the Docker CLI, Docker Sandboxes (`sbx`)
with a Docker account, and PostgreSQL. The included `compose.yml` starts
PostgreSQL; the API, runtime, and model gateway run as separate Node.js
processes. Container workspaces additionally require the runtime process to
access the Docker socket and the `workspace-harness:local` image.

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
before removing history. Auto-stop pauses idle workspace sandboxes without
deleting their disks or native history. Administrators can cap each owner's
workspace count under **Administration → Accounts**; the count includes existing
workspaces, an empty limit means unlimited, and lowering a limit never deletes
workspaces.

### Workspace VPN

Manage profiles under **VPN**: create one with a name, an `.ovpn` client config,
and optional `auth-user-pass` credentials, then attach it to workspaces and
enable it per workspace. The host runtime resolves the profile's `remote`
endpoints and admits only those plus the model gateway; the policy stays in
place if OpenVPN dies, so egress fails closed. TCP profiles on port 443 are
preferred. See [Workspace VPN](docs/deployment.md#workspace-vpn) for the UDP
limitation, resolver behavior, and kill-switch details.

### Models and providers

Owners connect API keys or custom endpoints under **Settings → API Keys &
Providers**. OMP and Grok Build use OpenAI-compatible providers. Provider keys are encrypted by the API and are
resolved only inside the private model gateway. Workspace sandboxes receive a
scoped gateway credential, not the upstream provider key.

**Settings → Reasoning Defaults** sets the account-wide effort default. There is
no account default model: every model from the connected providers appears in
the conversation composer, and each session keeps its own selection. Effort
levels are declared per model in the provider editor; the conversation composer
offers only the selected model's levels (plus the harness's native `auto`/`off`
values). OMP and Grok Build apply the account Reasoning default, clamping an
unsupported level to the closest declared effort — for example `max` selects
`xhigh` on a model that tops out at `xhigh`. Grok Build labels efforts with the
canonical values (`xhigh` instead of `Extra High Effort`), matching OMP and the
account setting.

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

## Security model

- The API binds to `127.0.0.1` by default.
- Local mode has no authentication and runs tools with the runner's OS
  permissions.
- Accounts mode authenticates browser requests and authorizes every workspace
  and session action.
- The API does not launch agents; a private runtime owns workspace lifecycle,
  and the runner inside each workspace owns harness processes and terminals.
- Native harness history remains authoritative. webharness does not maintain a
  second transcript database.
- A sandbox workspace is a Docker Sandboxes microVM with root, a nested Docker
  engine, and a persistent disk. A container workspace shares the host kernel,
  has no nested Docker engine, and should be selected only when microVM
  isolation is unavailable.
- The host runtime owns lifecycle and enforces the egress policy in both modes,
  so VPN and model-gateway routing stay outside the workspace.
- Do not use this architecture for mutually untrusted customers. Put the entire
  stack in a dedicated VM, or add a stronger isolation boundary per tenant.
- Workspace disks and volumes are persistence, not backups.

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
credentials.

Before opening a large change, read [AGENTS.md](AGENTS.md) and
[Architecture](docs/architecture.md). Keep the browser, API, runtime, and runner
boundaries explicit; let each harness own its native session history.

## Documentation

- [Accounts-mode deployment, template, and workspace VPN](docs/deployment.md)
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
