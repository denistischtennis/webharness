# Architecture Decision Records

Short, immutable records of consequential design decisions. When a decision
changes, add a new ADR that supersedes the old one; never rewrite history.

| ADR                                                      | Title                                                              | Status   |
| -------------------------------------------------------- | ------------------------------------------------------------------ | -------- |
| [0001](0001-host-control-plane-in-csharp.md)             | Host control plane in C#, workspace/browser in TypeScript          | Accepted |
| [0002](0002-sbx-tunneled-egress-policy.md)               | Tunneled sandbox workspaces allow `**` at the host proxy           | Accepted |
| [0003](0003-runtime-registration-persistence.md)         | Persist runtime registrations to a snapshot file                   | Accepted |
| [0004](0004-contract-codegen.md)                         | Generate TS contract types from C# DTOs; keep zod hand-owned       | Accepted |
| [0005](0005-fail-closed-dns-for-container-workspaces.md) | Block Docker's embedded DNS resolver in VPN sidecars               | Accepted |
| [0006](0006-openapi-metadata-and-generated-types.md)     | Annotate endpoints with OpenAPI metadata; generate operation types | Accepted |
