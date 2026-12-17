# ADR 0002: Tunneled sandbox workspaces allow `**` at the host proxy

Status: Accepted (inherited from the TypeScript runtime; documented during
the refactor program after code/docs disagreement was found)

## Context

For Docker Sandbox workspaces the host-side egress policy is enforced by the
`sbx` network proxy, which intercepts connects by destination. Restricting a
tunneled workspace's allow rule to the VPN `remote` endpoints plus the model
gateway caused per-domain approval prompts for ordinary internet traffic —
the proxy sees the pre-tunnel destinations, so an endpoint allowlist breaks
tunneled browsing. The runtime therefore allows `**` while a profile is
attached (see `SyncNetworkPolicyAsync`), and enforcement inside the VM is
OpenVPN's route redirection.

## Decision

- Kill switch on, no profile: host policy allows only the model gateway
  (fail-closed, verified live). This is the strong mode for sandboxes.
- Kill switch on, with profile: host policy allows `**`; in-VM OpenVPN
  routing keeps traffic in the tunnel. This protects against accidental
  egress from ordinary processes.
- Kill switch off: `**` by design (ordinary internet client).

## Consequences

- A **root process inside the VM can route around the tunnel** (stop OpenVPN,
  flush routes) and egress directly — the sandbox tunneled kill switch is
  routing guidance under the trusted-code model, not a boundary against
  root in the VM. Agents run as root in sandboxes by design, so this is
  accepted explicitly rather than discovered later.
- If OpenVPN exits on its own, routes revert and traffic leaks direct until
  it reconnects. The container sidecar (ADR 0005 territory) is the
  fail-closed alternative and is the recommendation when egress must be
  host-enforced against the workspace's own processes.
- Docs must never claim the tunneled sandbox policy is endpoint-restricted;
  deployment/architecture were corrected to match the code.
