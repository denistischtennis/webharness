# webharness systemd units

Three units run the host control plane: `webharness-gateway` (model gateway,
port 4320), `webharness-runtime` (workspace controller, private Unix socket),
and `webharness-api` (browser API, port 4310). PostgreSQL keeps running via
`docker compose` from the checkout's `compose.yml`.

## Layout the units expect

| Path                                               | Contents                                                                                                                       |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `/opt/webharness`                                  | The git checkout (working directory for all three services; `dist/`, `defaults/`, and `models.gateway.json` resolve from here) |
| `/opt/webharness/api`, `gateway`, `runtime`, `cli` | `dotnet publish` outputs                                                                                                       |
| `/opt/webharness/.env`                             | Operator environment (`chmod 600`), loaded by every unit                                                                       |
| `/opt/webharness/version.env`                      | `WH_BUILD_VERSION=<version>+<git-sha>`, written by `scripts/setup.sh` / `scripts/upgrade.sh`                                   |

`scripts/setup.sh` creates this layout; publish manually with:

```sh
dotnet publish backend/src/WebHarness.Api -c Release -o /opt/webharness/api
dotnet publish backend/src/WebHarness.ModelGateway -c Release -o /opt/webharness/gateway
dotnet publish backend/src/WebHarness.Runtime -c Release -o /opt/webharness/runtime
dotnet publish backend/src/WebHarness.Cli -c Release -o /opt/webharness/cli
```

## Install

```sh
sudo useradd --system --create-home --home-dir /opt/webharness-home webharness || true
sudo usermod -aG docker webharness
sudo cp deploy/systemd/webharness-*.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now webharness-gateway webharness-runtime webharness-api
curl -fsS http://127.0.0.1:${WH_API_PORT:-4310}/readyz
```

## sbx caveat (read this)

Docker Sandboxes (`sbx`) keeps per-user daemon state. If the runtime runs as
the `webharness` user, that user needs its own working `sbx` installation:
install `sbx` for it, run `sbx login` and `sbx policy init deny-all` as that
user, and build the template as that user. If that is impractical, run only
`webharness-runtime` as your operator account instead (change `User=`/
`Group=` in the unit and drop `SupplementaryGroups=` if the operator already
has Docker access); the API and gateway can stay on the service user.

## Operations

- Logs: `journalctl -u webharness-api -f` (and likewise for the other units).
  The units rate-limit burst logging (`LogRateLimitIntervalSec/Burst`); for
  retention caps copy `journald-webharness.conf.example` to
  `/etc/systemd/journald.conf.d/webharness.conf` and restart
  `systemd-journald`. Set `WH_LOG_FORMAT=json` in `.env` for structured JSON
  logs (with the per-request `RequestId` scope on every line); every API
  response also echoes the correlation id in `X-Request-Id`, and the runtime
  propagates it over the private socket so one browser action is traceable
  across processes. EF Core SQL logging is verbose at the default level —
  for quieter production logs set
  `Logging__LogLevel__Microsoft.EntityFrameworkCore=Warning` in `.env`.
- Liveness vs readiness: `/healthz` is a pure liveness probe; `/readyz`
  checks PostgreSQL, the runtime socket, and the gateway catalog and returns
  `503` with per-dependency detail when anything is down.
- Upgrades: `scripts/upgrade.sh` rebuilds, republishes, regenerates
  `version.env`, and restarts the units in gateway → runtime → API order.
- The API serves `dist/` from disk, so a browser-only rebuild takes effect on
  the next page load (the service worker is network-first); the UI warns when
  the served bundle's git SHA differs from the API's.
