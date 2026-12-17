# ADR 0005: Block Docker's embedded DNS resolver in VPN sidecars

Status: Accepted (Batch 1 follow-up hardening, 2026-12-17; DNS leak found
during the Batch 9-era VPN audit)

## Context

Container workspaces with the kill switch on still resolved names: apps
query Docker's embedded resolver (`127.0.0.11`, allowed via loopback), and
Docker forwards those queries to the host's upstream resolvers from outside
the workspace network namespace — in cleartext, past the sidecar firewall.
Queried names and timing leak to the LAN resolver even though all TCP egress
is dropped. The same path let a process inside a _tunneled_ workspace query
the embedded resolver explicitly and bypass the provider DNS that applies
only through the tunnel.

## Decision

- The VPN sidecar (`vpn-ctl.sh`) drops UDP+TCP port 53 to `127.0.0.11` in
  both modes, installed before the blanket loopback accept.
- Name resolution therefore fails closed unless a provider resolver is
  configured (tunneled: `WH_CONTAINER_VPN_DNS` or the profile's
  `dhcp-option DNS`, rewritten into the workspace by the runtime).
  With the kill switch on and no profile there is no resolver at all;
  the model gateway must be addressed by IP (runtime pinning already
  works in IPs).
- IPv6 egress is dropped in the sidecar (`ip6tables` OUTPUT DROP) and
  workspace networks are created with `--ipv6=false`, so the v4 firewall
  cannot be bypassed over IPv6 if daemon defaults ever change.

## Consequences

- Deployments relying on Docker embedded DNS for name resolution inside
  kill-switched container workspaces (e.g. a hostname gateway URL, or
  LAN hostnames via the host resolver) lose resolution and must switch to
  IP literals or a configured provider resolver. This is the intended
  fail-closed trade.
- Sandbox workspaces are unaffected: their resolver traffic is governed by
  the host proxy policy (only the gateway is reachable with the kill
  switch on and no profile), and tunneled sandboxes bind-mount the tunnel
  resolver after connecting.
