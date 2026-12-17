# webharness

[![Check](https://github.com/denistischtennis/webharness/actions/workflows/check.yml/badge.svg)](https://github.com/denistischtennis/webharness/actions/workflows/check.yml)

A self-hosted browser workspace for coding agents.

webharness gives Oh My Pi and Grok Build a shared web interface without
replacing their native sessions or history. It operates persistent Docker
Sandboxes microVMs (the default) or plain Docker containers for a trusted team.

![webharness workspace with an agent conversation, tool activity, and file explorer](docs/images/webharness-workspace.png)

> [!IMPORTANT]
> webharness is designed for trusted users and trusted code. Accounts,
> authentication, and workspace separation are always enabled. Workspaces are
> Docker Sandboxes microVMs by default; container workspaces are explicit and
> share the host kernel. Both run agents with root. This is not a hostile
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
- Per-workspace OpenVPN egress with a fail-closed kill switch (host-enforced
  for container workspaces and for profile-less sandboxes).
- An installable app shell, browser notifications, and explicit idle shutdown.

Local Mode has been removed. The browser always talks to the authenticated
accounts API, and every workspace belongs to an account.

## Supported agents

| Agent                                               | Integration                 | Highlights                                                                                   |
| --------------------------------------------------- | --------------------------- | -------------------------------------------------------------------------------------------- |
| [Oh My Pi](https://omp.sh)                          | Agent Client Protocol (ACP) | Live steering, native commands, model and effort controls, Skills, MCP, tasks, and subagents |
| [Grok Build](https://github.com/xai-org/grok-build) | Agent Client Protocol (ACP) | Native sessions, approvals, cancellation, commands, and model/effort selection               |

The browser shows only features advertised by the active harness. Unsupported
controls are disabled instead of being simulated.

## How it runs

```text
React browser
    |  HTTP actions and SSE
    v
ASP.NET Core management API (.NET 10, EF Core, PostgreSQL)
    |  fixed routes over a private Unix socket
    v
ASP.NET Core runtime controller
    |  sbx exec / docker exec
    v
Workspace: TypeScript/Node 24 runner --- ACP stdio ---> Oh My Pi / Grok Build
                                                             |
                                                             +-- native harness history
                                                             +-- model requests
                                                                       |
                                                                       v
                                              private model gateway (ASP.NET Core)
```

The host-side backend is C# on .NET 10:

- `WebHarness.Api` is the authenticated management API.
- `WebHarness.ModelGateway` holds provider credentials and meters usage.
- `WebHarness.Runtime` owns workspace lifecycle and the runtime socket.
- `WebHarness.Cli` bootstraps administrators and imports legacy state.
- EF Core maps one PostgreSQL database for accounts, workspaces, sessions, VPN
  profiles, provider metadata, budgets, grants, and usage records.

The code that runs inside a workspace remains TypeScript on Node.js 24:

- the runner and its in-workspace bridge;
- the React browser client, which is built and served by the API;
- every project authored inside a workspace, which keeps its own language and
  toolchain.

C# is deliberately limited to the host control plane. It does not ship an agent
runtime into the workspace, and it does not replace the harnesses' native
protocols. The private model gateway sits outside the workspace and exposes only
scoped workspace models. The runtime, not the workspace runner, owns egress
policy, including the per-workspace VPN kill switch.

## Quick start

### Requirements

- Linux with Docker Engine, the Docker CLI, and Compose v2.
- Docker Sandboxes (`sbx`) with a Docker account for the default isolation.
- .NET SDK 10.0.405 (or a published .NET 10 runtime for deployments).
- Node.js 24 and the pnpm version pinned in `package.json` for the runner and
  browser build.
- PostgreSQL 17; `compose.yml` provides a suitable local instance.
- A host address that sandbox microVMs can use to reach the model gateway.

Clone, install, and build:

```sh
git clone https://github.com/denistischtennis/webharness.git
cd webharness
corepack pnpm install --frozen-lockfile
corepack pnpm build
dotnet build backend/WebHarness.slnx -c Release
docker build -t workspace-harness:local .
```

Prepare the Sandboxes template:

```sh
sbx login
sbx policy init deny-all
scripts/sbx-template.sh workspace-harness-sbx:local
```

Configure and start PostgreSQL:

```sh
cp .env.example .env
chmod 600 .env
# Edit .env: replace every change-me value and set WH_MODEL_GATEWAY_URL.
set -a; . ./.env; set +a
docker compose up -d postgres
```

Start the host services in order:

```sh
corepack pnpm host:gateway
corepack pnpm host:runtime
corepack pnpm host:api
```

The API applies EF Core migrations at startup and listens on
<http://127.0.0.1:4310> by default. Create the first administrator with the CLI
and redeem the printed invitation:

```sh
corepack pnpm host:cli create-admin admin
```

See the [deployment guide](docs/deployment.md) for the complete environment,
template, VPN, upgrade, backup, and troubleshooting instructions.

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
enable it per workspace. For container workspaces a VPN sidecar owns the
network namespace and drops all egress except the tunnel, the profile's
resolved `remote` endpoints, and the model gateway; the policy stays in
place if OpenVPN dies, so egress fails closed. For sandbox workspaces the
host proxy enforces gateway-only egress while the kill switch is on without
a profile; while tunneled it allows all destinations and the in-VM OpenVPN
routing keeps traffic in the tunnel (see the deployment guide for the
sbx caveat). TCP profiles on port 443 are
preferred. See [Workspace VPN](docs/deployment.md#workspace-vpn) for the UDP
limitation, resolver behavior, and kill-switch details.

### Models and providers

Owners connect API keys or custom endpoints under **Settings → API Keys &
Providers**. OMP and Grok Build use OpenAI-compatible providers. Provider keys
are encrypted by the API and are resolved only inside the private model gateway.
Workspace sandboxes receive a scoped gateway credential, not the upstream
provider key.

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

webharness supports three trusted extension types:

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
- The management API authenticates every browser request and authorizes every
  workspace and session action.
- The API does not launch agents; a private runtime owns workspace lifecycle,
  and the runner inside each workspace owns harness processes and terminals.
- Native harness history remains authoritative. webharness does not maintain a
  second transcript database.
- A sandbox workspace is a Docker Sandboxes microVM with root, a nested Docker
  engine, and a persistent disk. A container workspace shares the host kernel,
  has no nested Docker engine, and should be selected only when microVM
  isolation is unavailable.
- The host runtime owns lifecycle and enforces the egress policy, so VPN and
  model-gateway routing stay outside the workspace.
- Do not use this architecture for mutually untrusted customers. Put the entire
  stack in a dedicated VM, or add a stronger isolation boundary per tenant.
- Workspace disks and volumes are persistence, not backups.

See [Architecture](docs/architecture.md) for protocol, storage, authorization,
and lifecycle details.

## Development

Host backend:

```sh
export PATH="$HOME/.dotnet:$PATH"
dotnet build backend/WebHarness.slnx
dotnet test backend/tests/WebHarness.Tests
```

Browser and workspace runtime:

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

Playwright starts the built C# API and a throwaway PostgreSQL 17 container, so
run `dotnet build` first and keep Docker available. Set `WH_TEST_DATABASE_URL`
to use an existing PostgreSQL instance instead of starting a container; the
fixture creates and drops a uniquely named database inside it. The fixture also
requires the browser bundle in `dist/`, which `corepack pnpm build` produces.

CI uses deterministic loopback providers and does not require paid model
credentials. Integration tests for the C# backend use Testcontainers and a
throwaway PostgreSQL 17 instance.

Before opening a large change, read [AGENTS.md](AGENTS.md) and
[Architecture](docs/architecture.md). Keep the browser, API, runtime, and runner
boundaries explicit; let each harness own its native session history.

## Documentation

- [Deployment, template, migration, and workspace VPN](docs/deployment.md)
- [Architecture and protocol](docs/architecture.md)
- [Architecture decision records](docs/adr/README.md)
- [Refactor & hardening plan](docs/refactor-plan.md)
- [Release checklist](docs/release-checklist.md)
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
