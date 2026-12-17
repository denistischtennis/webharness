# ADR 0001: Host control plane in C#, workspace/browser in TypeScript

Status: Accepted (2026-12; C# port landed before the refactor program)

## Context

The original host backend was TypeScript/Node, sharing a language with the
browser and the in-workspace runner. An audit of that backend produced a long
list of integrity findings concentrated in server-side code: billing
settlement races, non-transactional account mutations, credential handling
(CRLF-bearing secrets, redirect credential leaks), and schema evolution
without enforced migrations.

## Decision

- Browser and in-workspace runner stay TypeScript on Node 24. This was never
  really a choice: the browser only runs JS, the official ACP SDK is
  TypeScript, OMP itself is TypeScript/Bun, and browser↔runner share zod
  schemas plus `node-pty`/child-process ergonomics.
- The host control plane (management API, runtime controller, model gateway,
  CLI) is C# on .NET 10 with EF Core migrations on PostgreSQL. The deciding
  factors were compile-time correctness for auth/billing/crypto-sealing code,
  transactional invariants with advisory locks, typed DTO serialization, and
  single-binary publish for supervisor-managed deployment.
- The accepted cost is a second toolchain and a TS/C# contract surface. That
  cost is mitigated, not eliminated, by contract codegen (ADR 0004) and
  pinned versions on both sides (`global.json`, `packageManager`).

## Consequences

- Two build systems in CI and setup (`corepack pnpm`, `dotnet`); setup
  friction is real (see `scripts/setup.sh`, which provisions both).
- Contract drift is a permanent hazard class; tooling (codegen + equality
  assertions + serialization tests) is the control, not discipline.
- Revisit only if the operator team becomes TypeScript-only _and_ the
  control plane stops growing integrity-critical surface. Reverting the port
  without such a shift would be churn with negative expected value.
