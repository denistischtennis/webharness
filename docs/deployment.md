# Accounts-mode deployment

Accounts mode runs four components:

```mermaid
flowchart LR
    Browser --> API[Web API]
    API --> DB[(PostgreSQL)]
    API --> Runtime[Private runtime socket]
    Runtime --> Workspace[Docker workspaces]
    Workspace --> Gateway[Private model gateway]
    Gateway --> DB
    Gateway --> Providers[Model providers]
```

Use it for trusted operators and collaborators. Workspace containers share the
host kernel and may receive broad capabilities. Do not treat this deployment as
a hostile multi-tenant security boundary.

## Requirements

- Linux with Docker Engine, the Docker CLI, and Compose v2.
- Node.js 24 and Corepack.
- PostgreSQL 17; `compose.yml` provides a suitable local instance.
- A host address that Docker workspaces can use to reach the model gateway.
- A process supervisor for long-running installations.

The API, runtime, and gateway run as host processes. PostgreSQL and each
workspace run in Docker.

## 1. Install and build

```sh
git clone https://github.com/denistischtennis/webharness.git
cd webharness
corepack pnpm install --frozen-lockfile
corepack pnpm build
docker build -t workspace-harness:local .
```

The resulting workspace image includes the pinned OMP, Codex, and Claude Code
clients plus browser and document-processing dependencies.

## 2. Start PostgreSQL

Create a private operator environment from the checked-in template:

```sh
cp .env.example .env
chmod 600 .env
```

Edit `.env` before sourcing it. At minimum, replace:

- `WH_POSTGRES_PASSWORD`
- `WH_GATEWAY_SECRET`
- `WH_CREDENTIAL_KEY`
- `WH_MODEL_GATEWAY_URL` when the example Docker gateway address is not correct
  for your host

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

OMP and Codex use OpenAI-compatible providers. Claude Code uses Anthropic
Messages providers.

## 4. Make the model gateway reachable

The gateway listens on port `4320`. Workspace containers cannot use host
loopback, so `WH_MODEL_GATEWAY_URL` must identify a host address reachable from
Docker networks. `http://172.17.0.1:4320` is common on default Linux Docker
installations, but it is not portable.

Verify the address on your host before starting workspaces. The gateway must
bind an address reachable from containers, usually:

```sh
export WH_MODEL_GATEWAY_HOST=0.0.0.0
```

Do not publish port `4320` to the internet. Restrict it with the host firewall
to local Docker networks. Workspace requests still require a scoped signed
credential, but the gateway is an internal service.

`WH_NETWORK=bridge` creates a separate bridge network for each workspace.
`WH_NETWORK=none` blocks workspace network access, including model requests.
You can also provide the name of an operator-created user-defined bridge.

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
corepack pnpm start:model-gateway
```

Terminal 2:

```sh
set -a; . ./.env; set +a
corepack pnpm start:runtime
```

Terminal 3:

```sh
set -a; . ./.env; set +a
corepack pnpm start:api
```

For a persistent installation, put these commands behind systemd or another
process supervisor. Keep the runtime socket private and start the API only after
the runtime is ready.

The default API address is <http://127.0.0.1:4310>. Set `WH_API_HOST=0.0.0.0`
only for a trusted LAN or a carefully configured same-origin deployment. The
application currently assumes plain same-origin HTTP and is not intended for
direct public-internet exposure.

## 6. Create the first administrator

With the same environment loaded:

```sh
corepack pnpm accounts:bootstrap admin
```

The command prints a one-time invitation code with an expiration time. Open the
web UI, select **Redeem invitation**, choose a password, and sign in. The first
administrator can invite Owner accounts from **Administration → Accounts**.

## 7. Create a workspace

1. Connect a provider under **Settings → API Keys & Providers**.
2. Select an account default model.
3. Create a workspace and choose OMP, Codex, or Claude Code.
4. Open its first session and send a prompt.

The first prompt starts a stopped workspace automatically. Auto-stop is enabled
for new workspaces and defaults to 30 idle minutes. A running turn, pending
approval, terminal, or active request prevents idle shutdown. Passive browser
event streams do not keep a workspace running and do not restart it after an
idle stop.

## Runtime permissions

The default runtime is intentionally powerful because coding agents may need
package installation, debugging, Chromium, TUN devices, or nested Docker:

| Variable                     | Default                                      | Effect                                     |
| ---------------------------- | -------------------------------------------- | ------------------------------------------ |
| `WH_WORKSPACE_USER`          | `0:0`                                        | Container process user                     |
| `WH_WORKSPACE_CAP_ADD`       | `ALL`                                        | Added Linux capabilities                   |
| `WH_WORKSPACE_DEVICES`       | `/dev/net/tun`                               | Host devices exposed to workspaces         |
| `WH_WORKSPACE_SECURITY_OPTS` | `no-new-privileges=true,apparmor=unconfined` | Container security options                 |
| `WH_WORKSPACE_SHM_MB`        | `1024`                                       | Shared memory for Chromium                 |
| `WH_WORKSPACE_EXTRA_MOUNTS`  | empty                                        | Additional operator-controlled bind mounts |

Do not mount `/var/run/docker.sock` unless every workspace owner is trusted as a
host administrator. A workspace with that socket can control the host Docker
daemon and can bypass a VPN or firewall configured only inside its own network
namespace.

If your installation does not need TUN, set `WH_WORKSPACE_DEVICES=`. Reduce
capabilities and change the user only after testing every required tool.

## Workspace VPN

Workspaces can tunnel their egress through OpenVPN without running the client
inside the workspace container. On the workspace card, enable **VPN** under
the ports field and paste an `.ovpn` client config plus the username/password
for `auth-user-pass`. On the next start the runtime creates a small VPN
sidecar (`wh-<uuid>-vpn`, same image with `vpn-ctl.sh` as entrypoint), copies
the config to its `/etc/wh-vpn/`, starts OpenVPN in it and attaches the
workspace via `--network container:<sidecar>`; the sidecar's published ports
are the workspace's configured port mappings.

The sidecar enforces the killswitch before dialing: its iptables `OUTPUT`
policy is set to DROP with accepts only for `lo`, `tun0`, established
connections, the resolved VPN endpoints, external DNS servers and the pinned
model-gateway address. Because the workspace itself has no `NET_ADMIN` while
attached (a reduced capability profile applies), agent code inside the
workspace cannot flush those rules or bypass the tunnel; if OpenVPN dies the
sidecar restarts it and new connections fail closed meanwhile. Disabling VPN
removes the sidecar on the next start and restores the standard workspace
configuration.

## Custom workspace images

Workspace owners can open **Workspaces → Image**, edit a Dockerfile based on the
pinned operator image, attach an optional ZIP context, and build an immutable
image digest. Builds do not replace the running container until explicitly
activated. Activation preserves the named `/home/node` volume and attempts to
restore the previous image if readiness fails.

Dockerfiles execute as trusted host-level Docker builds. Review them according
to the same trust model as direct host access.

## Updating webharness

Back up first, then:

```sh
git pull --ff-only
corepack pnpm install --frozen-lockfile
corepack pnpm build
docker build -t workspace-harness:local .
```

Reload `.env` so `WH_WORKSPACE_IMAGE` resolves to the new image digest, then
restart gateway, runtime, and API in that order. Existing workspace containers
are replaced on their next start when their selected image or runtime labels no
longer match. Their named `/home/node` volumes remain attached.

Always restart both API and runtime after an update that changes account or
workspace routes. Serving a new `dist/` with an old API process can produce a
new UI that receives `404 Not Found` from routes the old process does not know.

## Backups

Back up all three state domains:

1. **Operator state**: `WH_STATE_DIR`, including `accounts.sqlite`, uploaded
   Skills/MCPs/Tools, and custom image build sources.
2. **PostgreSQL**: provider metadata, encrypted credentials, workspace routing,
   budgets, and usage records. Use `pg_dump` with `DATABASE_URL`.
3. **Docker named volumes**: workspace files and native harness history under
   `/home/node`.

Stop writes or take consistent snapshots while backing up. Docker volumes are
persistence, not backups. Keep `WH_CREDENTIAL_KEY` with the backup; encrypted
provider keys cannot be recovered without it.

## Troubleshooting

### The UI shows `Not Found` for a new panel or action

The browser bundle and API process are on different versions. Rebuild with
`corepack pnpm build`, then restart API and runtime from the same checkout.

### A workspace cannot reach a model

Check that:

- the gateway is running;
- `WH_MODEL_GATEWAY_URL` is reachable from the workspace container;
- port `4320` is allowed from Docker networks;
- the provider is connected and has a compatible API format;
- `WH_NETWORK` is not `none`.

Do not use `127.0.0.1` or `localhost` as the gateway URL inside a workspace.

### The runtime rejects `WH_WORKSPACE_IMAGE`

The runtime accepts only a strict local immutable image ID. Refresh it after a
build:

```sh
export WH_WORKSPACE_IMAGE="$(docker image inspect --format '{{.Id}}' workspace-harness:local)"
```

### A workspace image build fails

Open the build log in **Workspaces → Image**. The current container is unchanged
when a build fails. ZIP contexts are bounded and must not contain absolute paths,
empty segments, `.` segments, or `..` traversal.

### Chromium crashes or reports insufficient shared memory

Keep `WH_WORKSPACE_SHM_MB` at `1024` or raise it. The workspace image wrappers
already add `--no-sandbox --disable-dev-shm-usage` because the container
capability model is incompatible with Chromium's setuid/user-namespace sandbox.
