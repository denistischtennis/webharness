# Deployment

webharness runs these components:

```mermaid
flowchart LR
    Browser --> API[Web API]
    API --> DB[(PostgreSQL)]
    API --> Runtime[Private runtime socket]
    Runtime --> Sandbox[Docker Sandboxes workspaces]
    Runtime --> Container[Docker container workspaces]
    Sandbox --> Gateway[Private model gateway]
    Container --> Gateway
    Gateway --> DB
    Gateway --> Providers[Model providers]
```

Use it for trusted operators and collaborators. Each workspace is either a
Docker Sandboxes microVM (the default) or a plain Docker container, chosen when
the workspace is created. A sandbox owns its filesystem, nested Docker engine,
agent processes, and native session history. A container owns its filesystem
and agent processes but shares the host kernel and has no nested Docker engine.
In both modes the host only creates, starts, stops, deletes, publishes ports,
and proxies the chat, file, and terminal routes through `sbx exec` or
`docker exec`. Do not expose the stack directly to the public internet.

## Requirements

- Linux with Docker Engine, the Docker CLI, and Compose v2.
- Docker Sandboxes (`sbx`) with a Docker account. Docker officially supports
  Ubuntu 24.04+; Debian 13 currently works in testing.
- For container workspaces, the runtime process must access the Docker socket.
  Add its OS user to the `docker` group or run the runtime as root; the socket
  is root-equivalent and larger than the API's trust boundary.
- .NET SDK 10.0.405, or the matching .NET 10 runtime for published binaries.
- Node.js 24 and Corepack for the workspace runner and browser build.
- PostgreSQL 17; `compose.yml` provides a suitable local instance.
- A host address that sandbox microVMs can use to reach the model gateway.
- A process supervisor for long-running installations.

The API, runtime, and gateway are C#/.NET 10 host processes. PostgreSQL runs in
Docker. Sandbox workspaces run in their own microVMs; container workspaces run
as Docker containers on the host. The runner and bridge inside each workspace
run TypeScript on Node.js 24, and workspace projects keep their own languages.

## 1. Install and build

```sh
git clone https://github.com/denistischtennis/webharness.git
cd webharness
corepack pnpm install --frozen-lockfile
corepack pnpm build
dotnet build backend/WebHarness.slnx -c Release
docker build -t workspace-harness:local .
```

The C# build produces the API, model gateway, runtime controller, and CLI. EF
Core migrations are applied automatically when those host services start; the
CLI also exposes an explicit `migrate` command.

`scripts/setup.sh` performs this whole section for a fresh checkout: it
verifies or installs Node 24 and the .NET 10 SDK, installs npm dependencies,
builds the browser bundle and the C# backend, builds the workspace image,
generates `.env` secrets when absent, stamps `version.env` with the build
identity, starts PostgreSQL, and optionally publishes the host services and
installs the [systemd units](#5-start-the-services). `scripts/upgrade.sh`
does the pull → rebuild → republish → ordered-restart cycle for an existing
installation.

The resulting workspace image provides the pinned OMP and Grok Build clients
plus Node and document-processing dependencies. The sandbox
template does not inherit the image's apt tooling: only the runner bundle, the
Node and Grok binaries, global `node_modules`, and CLI symlinks are copied, and
OpenVPN, `python3-dev`, IDA's X/GL/font runtime libraries, and the shared
libraries required by OMP's downloaded Chrome are installed. The copied CLI
symlinks include `npm`, `npx`, and `corepack`. The script also preloads the
pinned pnpm release into Corepack's cache for the workspace user while the
temporary template sandbox still has egress, so the runner's test, typecheck,
lint, and build actions work when the workspace later runs with egress closed.

Then prepare the Docker Sandboxes template. The runtime refuses to start
workspaces unless the global egress policy denies by default:

```sh
sbx login
sbx policy init deny-all
scripts/sbx-template.sh workspace-harness-sbx:local
```

The script starts from the official `shell` kit, which supplies the privileged
microVM runtime the workspace needs: full capabilities (including
`CAP_NET_ADMIN` for TUN), a running Docker engine, and persistent storage. It
copies the webharness runner bundle, the Node and Grok binaries, global
`node_modules`, and the npm-family CLI symlinks into the VM filesystem, preloads
the pinned pnpm release, installs OpenVPN, and snapshots the prepared template.
Rebuild the template after runner, image, or template-script changes; existing
sandboxes keep their own disk and are not migrated to a new template.

## 2. Start PostgreSQL

Create a private operator environment from the checked-in template:

```sh
cp .env.example .env
chmod 600 .env
```

`DATABASE_URL` is the single EF Core connection string. All account, workspace,
session, VPN, provider, budget, grant, and usage data lives in that PostgreSQL
database. `WH_STATE_DIR` holds uploaded Skills, MCPs, and Tools and the legacy
SQLite file used only by the one-time importer.

Edit `.env` before sourcing it. At minimum, replace:

- `WH_POSTGRES_PASSWORD`
- `WH_GATEWAY_SECRET`
- `WH_CREDENTIAL_KEY`
- `WH_MODEL_GATEWAY_URL` when the example host address is not correct for your
  installation

Generate independent secrets, for example:

```sh
openssl rand -hex 32
openssl rand -hex 32
openssl rand -hex 32
```

Do not reuse the PostgreSQL password, gateway signing secret, or credential
encryption key.

Load the environment and start PostgreSQL:

```sh
set -a
. ./.env
set +a
mkdir -p "$WH_STATE_DIR"
chmod 700 "$WH_STATE_DIR"
docker compose up -d postgres
```

`compose.yml` publishes PostgreSQL only on host loopback by default.

## 3. Review the model catalog

`models.gateway.json` is an example starter catalog. Review every provider and
model before deployment:

- upstream model ID;
- API format (`openai` or `anthropic`);
- context window and maximum output tokens;
- image-input capability;
- input and output prices.

The catalog contains no provider credentials. Owners connect their own keys in
**Settings → API Keys & Providers** after signing in.

OMP and Grok Build use OpenAI-compatible providers. The gateway also proxies
Anthropic Messages providers when one is configured.

Grok Build reads its models from the gateway catalog into a private
`$GROK_HOME/config.toml`; the runner strips proxy environment variables for the
Grok process so its request client reaches the gateway directly. The sandbox
network policy still enforces egress.

## 4. Make the model gateway reachable

The gateway listens on port `4320`. A sandbox microVM cannot use host loopback,
so `WH_MODEL_GATEWAY_URL` must identify a host address reachable from the
sandbox network. On a Docker bridge, `http://172.17.0.1:4320` is common, but with
`sbx` that address is the sandbox's own interface, not the host. Use a host LAN
address such as `http://192.168.1.247:4320` instead.

Verify the address on your host before starting workspaces. The gateway must
bind an address reachable from sandboxes, usually:

```sh
export WH_MODEL_GATEWAY_HOST=0.0.0.0
```

Do not publish port `4320` to the internet. Restrict it with the host firewall
to the sandbox networks. Workspace requests still require a scoped signed
credential, but the gateway is an internal service.

At creation the runtime injects `WH_MODEL_GATEWAY_URL` and a per-workspace
`WH_MODEL_GATEWAY_KEY` (`wh_<workspace>_<hmac-base64url>`) into the sandbox.
The harnesses talk only to that gateway. Provider credentials never enter the
sandbox; budgets, revocation, and provider credentials stay in the API and
gateway processes. `WH_MODEL_GATEWAY_URL` and `WH_GATEWAY_SECRET` must be
configured together.

## 5. Start the services

All three processes must receive the same environment. Start them in this
order:

1. model gateway;
2. private runtime;
3. web API.

For an initial foreground deployment, use three terminals and source `.env` in
each one.

Terminal 1:

```sh
set -a; . ./.env; set +a
corepack pnpm host:gateway
```

Terminal 2:

```sh
set -a; . ./.env; set +a
corepack pnpm host:runtime
```

Terminal 3:

```sh
set -a; . ./.env; set +a
corepack pnpm host:api
```

For production, publish the backend once and run the resulting binaries
instead of `dotnet run`:

```sh
dotnet publish backend/src/WebHarness.Api -c Release -o /opt/webharness/api
dotnet publish backend/src/WebHarness.ModelGateway -c Release -o /opt/webharness/gateway
dotnet publish backend/src/WebHarness.Runtime -c Release -o /opt/webharness/runtime
dotnet publish backend/src/WebHarness.Cli -c Release -o /opt/webharness/cli
```

The runtime validates the sandbox configuration at startup, including the
template reference, memory size, CPU count, VPN resolver, and the paired gateway
settings. It also refuses to run unless the global egress policy denies by
default, because that policy is the VPN kill switch. Container configuration is
validated when a container workspace is registered, including Docker daemon
reachability and the configured image. The runtime maps Docker daemon or
permission failures to `503` and other Docker command failures to `502`.

For a persistent installation, use the shipped systemd units
(`deploy/systemd/`; see its README for the `/opt/webharness` layout, the
service-user and `sbx` constraints, and install commands):
`webharness-gateway`, `webharness-runtime`, and `webharness-api` start in
that order and restart on failure. `scripts/setup.sh` publishes the binaries
to the paths the units execute and can install the units; keep the runtime
socket private and start the API only after the runtime is ready.

Liveness and readiness are separate probes: `GET /healthz` answers `ok`
whenever the process is up, while `GET /readyz` additionally checks
PostgreSQL, the runtime socket (API) and the loaded gateway catalog, returning
`503` with per-dependency detail when anything is down. Every host process
also serves `GET /version`; the API includes its own version and the browser
bundle's `dist/version.json` stamp in the portal payload, and the UI warns
when the two come from different git revisions. Configuration problems are
reported in one aggregated startup error listing every invalid variable.

The default API address is <http://127.0.0.1:4310>. Set `WH_API_HOST=0.0.0.0`
only for a trusted LAN or a carefully configured same-origin deployment. The
application currently assumes plain same-origin HTTP and is not intended for
direct public-internet exposure.

## 6. Create the first administrator

With the same environment loaded:

```sh
corepack pnpm host:cli create-admin admin
```

The command prints a one-time invitation code with an expiration time. Open the
web UI, select **Redeem invitation**, choose a password, and sign in. The first
administrator can invite Owner accounts from **Administration → Accounts**.

## 7. Create a workspace

1. Connect a provider under **Settings → API Keys & Providers**.
2. Optionally set the account-wide **Reasoning** default. All models from the
   connected providers are available in every conversation; OMP and Grok Build
   apply the default within each model's declared effort range, for example
   `max` selects `xhigh` on a model that tops out at `xhigh`.
3. Create a workspace, choose OMP or Grok Build, and select **Docker Sandbox**
   (the default) or **Docker container** as its isolation.
4. Open its first session, pick a model in the composer, and send a prompt.

The first prompt starts a stopped workspace automatically. Auto-stop is enabled
for new workspaces and defaults to 30 idle minutes. A running turn, pending
approval, terminal, or active request prevents idle shutdown. Passive browser
event streams do not keep a workspace running and do not restart it after an
idle stop.

## Sandbox runtime

| Variable                        | Default                       | Effect                                                                                                                     |
| ------------------------------- | ----------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `WH_SBX_TEMPLATE`               | `workspace-harness-sbx:local` | Prepared template image                                                                                                    |
| `WH_SBX_BIN`                    | `sbx`                         | CLI path                                                                                                                   |
| `WH_SBX_MEMORY`                 | `8g`                          | Memory limit per workspace VM                                                                                              |
| `WH_SBX_CPUS`                   | `0`                           | vCPUs per workspace; `0` uses the host default                                                                             |
| `WH_SBX_VPN_DNS`                | `10.98.0.1`                   | DNS server reachable through the VPN tunnel                                                                                |
| `WH_SBX_ALLOW_DEFAULT_EGRESS`   | unset                         | `1` skips host-side egress policy enforcement                                                                              |
| `WH_RUNTIME_REGISTRATIONS_FILE` | beside the runtime socket     | Workspace registration snapshot persisted by the runtime and reloaded at startup (`webharness-runtime-registrations.json`) |

The manager keeps egress control on the host. With the kill switch off, a
workspace gets a sandbox-scoped allow rule for `**`, because it is an ordinary
internet client. With the kill switch on and no VPN profile, the only allow rule
is the model gateway host (plus its resolved addresses); all other egress is
blocked. With the kill switch on and a profile, the sandbox-scoped rule allows
`**`: the sbx proxy intercepts connects by destination, so restricting a
tunneled workspace to the profile endpoints produced per-domain approval
prompts. In that mode the in-VM OpenVPN routing — not the host policy — keeps
traffic in the tunnel, which protects against accidental egress but not
against a root process inside the VM (it can stop OpenVPN or flush routes and
egress directly). See [Workspace VPN](#workspace-vpn); container workspaces
get the host-enforced variant. Disabling the kill switch swaps the rule back
to `**`. `WH_SBX_ALLOW_DEFAULT_EGRESS=1` skips these policy checks and is
only appropriate when network isolation is provided elsewhere.

Set `WH_GLOBAL_TOOLS_ROOT` when using global Tool packages: its per-account
archives are copied into `/opt/workspace-harness/tool-archives` when a workspace
starts. A stamp of file names, sizes, and nanosecond mtimes avoids recopying
unchanged archives while catching same-size edits.

## Container runtime

Container workspaces use the Docker Engine on the runtime host instead of a
Sandboxes microVM. The choice is stored per workspace and cannot be changed
without deleting and recreating it. The UI requires an explicit selection and
shows a warning because container isolation is weaker than a microVM.

| Variable                          | Default                   | Effect                                                   |
| --------------------------------- | ------------------------- | -------------------------------------------------------- |
| `WH_DOCKER_BIN`                   | `/usr/bin/docker`         | Docker CLI path                                          |
| `WH_CONTAINER_IMAGE`              | `workspace-harness:local` | Image for workspace containers and the VPN sidecar       |
| `WH_CONTAINER_USER`               | `0:0`                     | Container user; `uid` or `uid:gid`                       |
| `WH_CONTAINER_SHM_MB`             | `1024`                    | Shared-memory size in MiB                                |
| `WH_CONTAINER_MEMORY`             | unset                     | Optional memory limit, for example `8g`                  |
| `WH_CONTAINER_CPUS`               | unset                     | Optional CPU limit                                       |
| `WH_CONTAINER_PIDS_LIMIT`         | `4096`                    | Process limit                                            |
| `WH_CONTAINER_CAP_ADD`            | Docker defaults           | Overrides the capability list, comma-separated           |
| `WH_CONTAINER_DEVICES`            | unset                     | Extra devices, comma-separated                           |
| `WH_CONTAINER_SECURITY_OPTS`      | `no-new-privileges=true`  | Overrides Docker security options, comma-separated       |
| `WH_CONTAINER_VPN_DNS`            | profile `dhcp-option DNS` | Provider resolver reachable through the VPN tunnel       |
| `WH_CONTAINER_COMMAND_TIMEOUT_MS` | `120000`                  | Deadline for one Docker CLI command                      |
| `WH_VPN_LAN_SUBNETS`              | empty                     | Extra LAN CIDRs that stay reachable with the VPN enabled |

`WH_CONTAINER_CAP_ADD` replaces, rather than extends, the default capability
set (Docker's defaults plus `SYS_PTRACE`); include `SYS_PTRACE` explicitly when
debuggers must keep working. `NET_ADMIN`, `SYS_ADMIN`, and `ALL` are rejected.
Blank values fall back to the defaults, as do `WH_CONTAINER_SECURITY_OPTS`.

Each workspace gets a container named `wh-<id>`, a managed bridge network
`wh-<id>-net`, and a volume `wh-<id>-data` mounted at `/home/node`. The runtime
uses Docker's default capabilities plus `SYS_PTRACE`, rejects `NET_ADMIN`,
`SYS_ADMIN`, and `ALL`, and always applies `no-new-privileges=true`. The
container has no nested Docker engine, so images and services cannot be built
inside it. Published ports are forwarded from the host on `0.0.0.0`; do not
publish a port you would not expose on the host. Stop preserves the volume and
the runner's native session history; delete removes both the container and the
volume.

A sandbox has a working nested Docker engine and root access, so services and
images can be built inside it. A container workspace has no nested engine.
Custom per-workspace image builds and activation are not supported: sandbox
workspaces use the prepared template and container workspaces use
`WH_CONTAINER_IMAGE`. Existing workspaces adopt a rebuilt template/image via
the upgrade flow below instead of recreation. Rotating
`WH_GATEWAY_SECRET` does not require recreation either — see
[Rotating secrets](#rotating-secrets).

## Workspace environment upgrades and isolation migration

Existing workspaces can adopt a rebuilt template/image or switch isolation
type without losing files or native harness history, from **Workspaces →
Settings → Environment** (the dialog shows a dry-run plan first: current
environment, target, home-directory size, and the steps that will run).

- **Upgrade in place** rebuilds the environment from the operator’s current
  `WH_CONTAINER_IMAGE` or `WH_SBX_TEMPLATE`: containers are recreated against
  the same volume (a rebuilt sidecar follows automatically), sandboxes are
  exported, recreated from the new template, and re-imported. Publish the new
  image/template first — the runtime resolves it at upgrade time, no runtime
  restart needed for containers.
- **Isolation migration** (sandbox ↔ container) stops the workspace, exports
  `/home/node` as a gzipped tar, creates the target environment, imports the
  archive (sandbox imports are re-owned to the `agent` user, since container
  homes are root-owned), starts it, and verifies the runner responds before
  the stored isolation flips and the old environment is deleted. Ports, VPN
  attachment, sessions, and native history carry over.
- Failure handling is conservative: if any step before verification fails,
  the target environment is deleted, the original is kept (stopped), and the
  workspace is left in the `failed` provisioning state with the error shown.
  The old environment is deleted only after the new runner answers healthily.
- Very large homes make export/import slow: the copy runs inside the
  workspace command timeout (`WH_CONTAINER_COMMAND_TIMEOUT_MS` for Docker
  throwaway containers); raise it for multi-gigabyte homes. `scripts/smoke-runtime.sh --migrate`
  exercises the full round-trip against throwaway infrastructure.

## Workspace VPN

Workspaces can tunnel their egress through OpenVPN while the manager enforces
the kill switch on the host. Create a profile under **VPN** with a name, an
`.ovpn` client config, and the username/password for `auth-user-pass` when the
profile requires it, then attach it to one or more workspaces and enable it per
workspace. A profile must be detached from every workspace before deletion.

The `sbx` network proxy forwards TCP but not UDP. For sandbox workspaces the
runtime therefore converts UDP profiles to TCP, probes remote port 443 first,
and ignores `remote-random`; the profile's original remote ports stay as TCP
fallbacks. Container workspaces do not use that proxy and keep the profile's
transport. Prefer a provider profile that offers TCP on port 443 in either mode.

Tunneled container workspaces resolve names through the provider DNS declared
by `WH_CONTAINER_VPN_DNS` or the profile's `dhcp-option DNS`. The runtime
rewrites the workspace resolver to that address after start and the sidecar
permits only that resolver through the tunnel. If neither source declares a
resolver, name resolution fails closed: the sidecar blocks Docker's embedded
resolver (`127.0.0.11`) in both modes because Docker forwards its queries to
the host's upstream resolvers from outside the namespace, which would leak
queried names in cleartext past the killswitch. Configure
`WH_CONTAINER_VPN_DNS` when the provider does not publish it in the profile,
and use an IP-literal `WH_MODEL_GATEWAY_URL` (with the kill switch on and no
profile there is no working resolver for a gateway hostname).
The runtime's killswitch pins only IPv4 model-gateway addresses, so a tunneled
workspace with an IPv6-only gateway URL is rejected instead of leaking.

OpenVPN runs as root inside the sandbox microVM or the container VPN sidecar.
With the kill switch off, a workspace is allowed to reach `**` in both modes.
With the kill switch on and no profile, only the model gateway is allowed in
both modes: the sbx proxy rejects everything else for sandboxes, and the
container sidecar runs with an `OUTPUT DROP` policy (loopback, established
replies, configured LANs, and the pinned gateway only).

With a profile attached the modes diverge. For container workspaces the
sidecar — which owns the shared network namespace — installs its firewall
before OpenVPN dials (firewall-first), permits only the tunnel, the profile's
resolved `remote` endpoints, the pinned gateway, configured LANs, and the
provider resolver, and drops IPv6 egress (`ip6tables` OUTPUT DROP; the
workspace network is also created with `--ipv6=false`). If OpenVPN dies, the
rules persist and new connections fail closed; the workspace container has no
`NET_ADMIN` and a separate PID namespace, so agent code inside it cannot
flush the rules, kill OpenVPN, or route around the tunnel.

For sandbox workspaces the host rule allows `**` while tunneled (see
[Sandbox runtime](#sandbox-runtime) for why), so the in-VM OpenVPN routing is
the only thing keeping traffic in the tunnel. That stops accidental egress
from ordinary processes, but a root process inside the microVM can stop
OpenVPN or flush routes and egress directly, and if OpenVPN exits on its own
the direct route returns — treat the sandbox tunneled kill switch as routing
guidance under the trusted-code model, not as a boundary against root inside
the VM. Disabling the kill switch restores the `**` rule on the next start.

The manager resolves every `remote` host so `remote-random` works, and pins
them in the workspace's `/etc/hosts` so OpenVPN does not need DNS to dial out.
It pins the model gateway hostname there too when it resolves, and routes the
gateway through the pre-tunnel default gateway so OpenVPN's redirect does not
capture it. It also strips the `update-resolv-conf` hooks the base image does
not provide, and binds a resolver or sets the tunnel resolver after the tunnel
comes up. Prefer a TCP profile: Docker Sandboxes only forwards UDP after
`sbx settings set feature.udp-egress true` and a daemon restart. The manager
normalizes `user:password` credentials to the two-line `auth-user-pass` format.

For container workspaces with the kill switch on, the runtime starts a
separate `wh-<id>-vpn` sidecar with `NET_ADMIN` and `/dev/net/tun` (in
firewall-only mode when no profile is attached). The
workspace shares the sidecar's network namespace, so OpenVPN and the fail-closed
firewall apply to workspace traffic, while the workspace container itself never
receives those capabilities. The sidecar uses the same
`workspace-harness:local` image and is recreated when its
image, VPN profile, credentials, gateway pin, tunnel state, ports, or LAN
subnets change. Disabling the workspace VPN removes the sidecar and returns the
workspace to the managed bridge. Deleting the workspace removes the sidecar,
its network, and its volume.

## Workspace isolation

A sandbox workspace is a microVM, not a host-kernel container. Agent processes,
nested Docker, and the in-VM network namespace stay inside that VM. The host
runtime still owns lifecycle, published ports, and the egress policy, so network
access is gated outside the guest.

A container workspace shares the host kernel and therefore has a much smaller
isolation boundary. It runs as root with Docker's default capabilities plus
`SYS_PTRACE`, and a kernel or container-runtime escape would reach the host. Use
container workspaces only for trusted code when Docker Sandboxes is unavailable,
keep the default sandbox for untrusted or semi-trusted collaborators, and put
the entire stack in a dedicated host or VM.

Treat workspace contents as trusted code in both modes. Templates, images, VPN
profiles, global Tool archives, and workspace files execute with root inside the
workspace environment, and the operator prepares the template and image that
workspaces start from.

## Importing legacy account data

The previous Node backend kept accounts in `WH_STATE_DIR/accounts.sqlite`.
Import that file once after the PostgreSQL database exists and the old API is
stopped:

```sh
set -a; . ./.env; set +a
corepack pnpm host:cli migrate-legacy
# or: corepack pnpm host:cli migrate-legacy --sqlite /path/to/accounts.sqlite
```

The importer copies accounts, password hashes, workspaces, workspace sessions,
VPN profiles, harness settings, unexpired invitations and login sessions, and
audit entries. It is idempotent and keeps existing PostgreSQL rows, so a failed
or repeated cutover does not duplicate data. Legacy scrypt hashes remain valid;
each account is rehashed with PBKDF2 on its next successful sign-in. Review its
warnings before deleting the SQLite file.

## Updating webharness

Back up first, then:

```sh
git pull --ff-only
corepack pnpm install --frozen-lockfile
corepack pnpm build
dotnet build backend/WebHarness.slnx -c Release
docker build -t workspace-harness:local .
scripts/sbx-template.sh workspace-harness-sbx:local
```

Restart gateway, runtime, and API in that order. Existing workspaces keep their
own storage and continue on their current template or image until they are
upgraded in place (Settings → Environment) or recreated; they are not migrated
automatically. Rebuild the template after any change to the sandbox runner
bundle, and rebuild `workspace-harness:local` after any change used by
container workspaces.

Always restart both API and runtime after an update that changes account or
workspace routes. Serving a new `dist/` with an old API process can produce a
new UI that receives `404 Not Found` from routes the old process does not know.

## Rotating secrets

Two secrets protect stored credentials, and they rotate differently.

### Gateway signing secret (`WH_GATEWAY_SECRET`)

Workspace model credentials are HMACs of this secret. Rotating it does **not**
require recreating workspaces: during a rotation overlap the gateway accepts
keys signed with either secret, and the runtime injects only the current
secret into workspaces as they (re)start.

1. Set `WH_GATEWAY_SECRET_PREVIOUS` to the current value and
   `WH_GATEWAY_SECRET` to the new one (independent, ≥32 bytes, not a template
   value; the two must differ — startup fails fast otherwise).
2. Restart gateway, runtime, and API in that order.
3. Restart each workspace (or let it restart naturally) so it picks up a key
   signed with the new secret.
4. Verify model calls succeed, then remove `WH_GATEWAY_SECRET_PREVIOUS` and
   restart the gateway. Any workspace still presenting an old key fails model
   calls until it is restarted.

### Credential encryption key (`WH_CREDENTIAL_KEY`)

This key AES-GCM-seals provider API keys and VPN configs/auth at rest.
Rotation re-seals every value in one transaction:

1. Take a backup first (below). Stop the API and gateway (the runtime never
   decrypts these values and can stay up).
2. Set `WH_CREDENTIAL_KEY` to the new key and `WH_CREDENTIAL_KEY_PREVIOUS` to
   the currently configured key.
3. Run `corepack pnpm host:cli rotate-credential-key`. It prints how many
   provider credentials and VPN values were re-sealed. If any value does not
   open with the previous key the rotation aborts unchanged — re-save that
   credential through the UI/API (still sealed with the previous key) and
   retry.
4. Remove `WH_CREDENTIAL_KEY_PREVIOUS`, start the gateway and API with the new
   key, and verify a provider still connects. Keep the old key with your
   backups until the new key is proven; without it, sealed values from before
   the rotation are unrecoverable.

## Backups

Back up all three state domains with the shipped scripts:

```sh
scripts/backup.sh --output /path/to/backup-dir --workspaces
scripts/restore.sh --dir /path/to/backup-dir --workspaces
```

`backup.sh` writes a checksummed bundle: a PostgreSQL custom-format dump
(accounts, sessions, workspaces, VPN metadata, encrypted credentials,
budgets, usage), a tar of `WH_STATE_DIR` (global Skills/MCPs/Tools archives;
the legacy `accounts.sqlite` rides along until the import is verified), a
workspace inventory (`workspaces.tsv`), and — with `--workspaces` — a tar of
every workspace's `/home/node` (container volumes via a throwaway tar
container, sandbox homes via `sbx cp`). `restore.sh` verifies checksums,
refuses to overwrite a non-empty target database or state directory without
`--yes`, restores the dump and state tree, and optionally recreates volumes
and sandboxes from the workspace archives (existing ones are kept unless
`--yes`). Stop writes or take consistent snapshots while backing up;
workspace disks and volumes are persistence, not backups. Keep
`WH_CREDENTIAL_KEY` (in `.env`) with the backup — encrypted provider keys
cannot be recovered without it. Global asset archives are persisted through
`IFileStore` (`LocalFileStore` over `WH_STATE_DIR` today); moving them to
PostgreSQL `bytea` was considered and deferred — the filesystem layout plus
this scripted backup is proportionate for single-host deployments (see
Batch 10 in the refactor plan).

## Troubleshooting

### The UI shows `Not Found` for a new panel or action

The browser bundle and API process are on different versions. Rebuild with
`corepack pnpm build`, then restart API and runtime from the same checkout.

### The runtime refuses to start

Check that:

- `sbx login` has completed;
- the global policy denies by default (`sbx policy init deny-all`) or
  `WH_SBX_ALLOW_DEFAULT_EGRESS=1` is set deliberately;
- the template named by `WH_SBX_TEMPLATE` exists (rebuild it with
  `scripts/sbx-template.sh`);
- `WH_MODEL_GATEWAY_URL` and `WH_GATEWAY_SECRET` are set together;
- `WH_SBX_MEMORY` uses binary units such as `8g`, and `WH_SBX_CPUS` is a
  non-negative integer.

### A container workspace fails to start

Check that:

- the runtime process can reach `/var/run/docker.sock` (its user is in the
  `docker` group or it runs as root);
- `WH_CONTAINER_IMAGE` exists locally (`docker image inspect`);
- `WH_CONTAINER_CAP_ADD` does not contain `NET_ADMIN`, `SYS_ADMIN`, or `ALL`;
- the requested host port is free and not already reserved by another
  workspace.

### A workspace cannot reach a model

Check that:

- the gateway is running;
- `WH_MODEL_GATEWAY_URL` is reachable from the sandbox microVM;
- port `4320` is allowed from the sandbox network by the host firewall;
- a VPN-enabled workspace's policy includes the gateway host;
- the provider is connected and has a compatible API format.

Do not use `127.0.0.1` or `localhost` as the gateway URL inside a workspace.

### VPN traffic does not connect

Prefer a TCP profile. Docker Sandboxes forwards UDP only after
`sbx settings set feature.udp-egress true` and a daemon restart. Confirm that the
profile has at least one resolvable `remote`; the policy permits those VPN
remotes and the model gateway, including their resolved addresses.
