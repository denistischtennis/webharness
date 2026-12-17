# ADR 0003: Persist runtime registrations to a snapshot file

Status: Accepted (Batch 4 of the refactor program, 2026-12-17)

## Context

The runtime controller kept every workspace registration (harness, isolation,
account, ports, VPN config/auth, auto-stop) in in-memory dictionaries,
duplicated across both drivers and the router. The API re-registers
workspaces on most operations, so a runtime restart usually healed itself —
but between restart and the first API pass, routing decisions (which backend
owns a workspace) had no source of truth and failed as "not registered".

## Decision

- One shared `WorkspaceRegistry` owns registrations for both drivers and the
  router (replacing five duplicated dictionaries).
- The registry persists its snapshot atomically (temp file + rename) beside
  the runtime socket whenever a registration _changes_ — unchanged
  re-registrations, the overwhelmingly common case, cost one record
  comparison and no I/O.
- At startup the runtime reloads the snapshot before listening
  (`WH_RUNTIME_REGISTRATIONS_FILE` overrides the path). A corrupt snapshot
  is logged and ignored: the API remains the source of truth and
  re-registration repopulates everything.

## Consequences

- A restarted runtime routes existing workspaces immediately; driver
  shutdown deliberately does not clear the snapshot (it is a recovery cache,
  not authoritative state). The API flips stored isolation in PostgreSQL
  only after migration verification (Batch 8), so the snapshot can briefly
  lead the database during a migration — the provisioning barrier in the
  API covers that window.
- The snapshot contains VPN config/auth in the decrypted form the runtime
  receives over the socket (the database holds them sealed; registrations
  arrive opened). The file is therefore created owner-only (0600, atomic
  temp-file-then-rename like credential writes elsewhere) beside the
  socket, and operators must treat it as credential-bearing state with the
  same backup discipline as `.env`.
